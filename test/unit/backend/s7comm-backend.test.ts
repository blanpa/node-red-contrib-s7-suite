import { S7commBackend } from '../../../src/backend/s7comm-backend';
import { connectRequest } from '../../../src/core/s7comm-client';
import { parseAddress } from '../../../src/core/address-parser';
import { S7ConnectionConfig } from '../../../src/types/s7-connection';
import { S7ErrorCode } from '../../../src/utils/error-codes';
import { FakeS7Server } from '../../helpers/fake-s7-server';
import { until } from '../../helpers/until';

describe('S7commBackend', () => {
  let server: FakeS7Server;
  let backend: S7commBackend;
  let config: S7ConnectionConfig;

  const item = (address: string) => ({ name: address, address: parseAddress(address) });

  beforeEach(async () => {
    server = new FakeS7Server();
    await server.start();
    backend = new S7commBackend();
    config = {
      host: '127.0.0.1', port: server.port, rack: 0, slot: 2, plcType: 'S7-300', backend: 's7comm',
      connectionTimeout: 1000, requestTimeout: 1000,
    };
  });

  afterEach(async () => {
    await backend.disconnect();
    await server.stop();
  });

  it('connects by rack and slot as a PG, and reads and writes typed values', async () => {
    await backend.connect(config);
    expect(server.connectTSAPs).toEqual([{ local: 0x0100, remote: 0x0102 }]);
    server.area(0x84, 5, 8).writeInt16BE(-7, 2);
    const [value] = await backend.read([item('DB5,INT2')]);
    expect(value).toMatchObject({ value: -7, quality: 'good' });
    await backend.write([{ ...item('DB5,X4.2'), value: true }]);
    expect(server.area(0x84, 5, 8)[4]).toBe(0b100);
  });

  it('connects with the TSAPs when both are set', async () => {
    await backend.connect({ ...config, localTSAP: 0x1000, remoteTSAP: 0x2001 });
    expect(server.connectTSAPs).toEqual([{ local: 0x1000, remote: 0x2001 }]);
  });

  it('routes: the gateway\'s rack and slot go in the local TSAP, the target in the routing block', async () => {
    const routing = { subnetId: [0x0152, 0x0013] as [number, number], address: [4], rack: 0, slot: 2 };
    await backend.connect({ ...config, rack: 0, slot: 3, routing });
    expect(server.connectRequests[0].equals(connectRequest(0x0103, 0x0103, routing))).toBe(true);
  });

  it('checks the link by reading MB0, whatever the PLC answers', async () => {
    await backend.connect(config);
    await expect(backend.ping()).resolves.toBeUndefined(); // the fake has no M area: refused, but answered
    server.dropClients();
    await until(() => !backend.isConnected());
    await expect(backend.ping()).rejects.toMatchObject({ code: S7ErrorCode.DISCONNECTED });
  });

  it('says it does not list blocks or read SZL lists', async () => {
    await backend.connect(config);
    await expect(backend.listBlocks()).rejects.toThrow('The s7comm backend does not list blocks.');
    await expect(backend.listBlocksOfType('DB')).rejects.toMatchObject({ code: S7ErrorCode.BROWSE_FAILED });
    await expect(backend.getBlockInfo('DB', 1)).rejects.toThrow('The s7comm backend does not read block info.');
    await expect(backend.readSZL(0x11, 0)).rejects.toThrow('The s7comm backend does not read SZL lists.');
  });

  it('names a PLC tag as something only the Web API reads', async () => {
    await backend.connect(config);
    const [result] = await backend.read([item('"MyDB".speed')]);
    expect(result.error).toMatch(/only the Web API backend can read and write \(not s7comm\)/);
  });
});
