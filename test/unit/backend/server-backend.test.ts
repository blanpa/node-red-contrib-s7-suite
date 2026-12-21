import { AddressInfo, createServer } from 'net';
import { ClientEvent, S7ServerBackend } from '../../../src/backend/server-backend';
import { S7commServer } from '../../../src/core/s7comm-server';
import { S7commClient } from '../../../src/core/s7comm-client';
import { parseAddress } from '../../../src/core/address-parser';
import { SERVER_AREA_DEFAULTS } from '../../../src/core/s7-memory';
import { S7ConnectionConfig, S7ServerSettings } from '../../../src/types/s7-connection';
import { S7ErrorCode } from '../../../src/utils/error-codes';
import { until } from '../../helpers/until';

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

describe('S7ServerBackend', () => {
  let backend: S7ServerBackend;
  let config: S7ConnectionConfig;
  const clients: S7commClient[] = [];

  const settings = (patch: Partial<S7ServerSettings> = {}): S7ServerSettings => ({
    dbs: [{ number: 1, size: 64 }, { number: 2, size: 16 }], ...SERVER_AREA_DEFAULTS, readOnly: false, allowedClients: [], ...patch,
  });
  const item = (address: string) => ({ name: address, address: parseAddress(address) });
  const client = async (): Promise<S7commClient> => {
    const c = new S7commClient('test');
    clients.push(c);
    await c.connect({ host: '127.0.0.1', port: config.port, localTSAP: 0x0100, remoteTSAP: 0x0102, connectTimeout: 1000, requestTimeout: 1000 });
    return c;
  };

  beforeEach(async () => {
    backend = new S7ServerBackend();
    config = {
      host: '127.0.0.1', port: await freePort(), rack: 0, slot: 0, plcType: 'S7-300', backend: 'server', server: settings(),
    };
  });

  afterEach(async () => {
    for (const c of clients.splice(0)) c.close();
    await backend.disconnect();
    jest.restoreAllMocks();
  });

  it('is "connected" while it listens', async () => {
    expect(backend.isConnected()).toBe(false);
    await expect(backend.read([item('DB1,BYTE0')])).rejects.toMatchObject({ code: S7ErrorCode.DISCONNECTED });
    await backend.connect(config);
    expect(backend.isConnected()).toBe(true);
    await backend.disconnect();
    expect(backend.isConnected()).toBe(false);
  });

  it('shares one memory between the flow and the clients', async () => {
    await backend.connect(config);
    await backend.write([{ ...item('DB1,REAL0'), value: 12.5 }, { ...item('MW10'), value: 0x1234 }]);
    const c = await client();
    expect((await c.readArea(0x84, 1, 0, 4)).readFloatBE(0)).toBe(12.5);
    expect((await c.readArea(0x83, 0, 10, 2)).readUInt16BE(0)).toBe(0x1234);
    await c.writeArea(0x84, 2, 4, Buffer.from([0x00, 0x00, 0x01, 0x00]));
    const [read] = await backend.read([item('DB2,DINT4')]);
    expect(read).toMatchObject({ value: 256, quality: 'good' });
  });

  it('tells its listeners when a client has written, until they stop', async () => {
    await backend.connect(config);
    const heard = jest.fn();
    const stop = backend.onRemoteWrite(heard);
    const c = await client();
    await c.writeArea(0x84, 1, 0, Buffer.from([1]));
    expect(heard).toHaveBeenCalledTimes(1);
    await backend.write([{ ...item('DB1,BYTE1'), value: 2 }]); // the flow's own writes don't count
    stop();
    await c.writeArea(0x84, 1, 0, Buffer.from([1]));
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it('keeps the client connected when a listener fails', async () => {
    await backend.connect(config);
    backend.onRemoteWrite(() => { throw new Error('listener failed'); });
    const heard = jest.fn();
    backend.onRemoteWrite(heard);
    const c = await client();
    await c.writeArea(0x84, 1, 0, Buffer.from([1]));
    expect(heard).toHaveBeenCalledTimes(1);
    expect(c.connected).toBe(true);
    expect([...(await c.readArea(0x84, 1, 0, 1))]).toEqual([1]);
  });

  it('keeps its memory when the server restarts', async () => {
    await backend.connect(config);
    await backend.write([{ ...item('DB1,INT2'), value: 99 }]);
    await backend.disconnect();
    await backend.connect(config);
    expect((await backend.read([item('DB1,INT2')]))[0].value).toBe(99);
  });

  it('names the data blocks it has when one is missing', async () => {
    await backend.connect(config);
    const [read] = await backend.read([item('DB5,INT0')]);
    expect(read).toMatchObject({ quality: 'bad', error: 'DB5 does not exist on this server (it has DB1, DB2)' });
    await expect(backend.write([{ ...item('DB1,REAL62'), value: 1 }])).rejects
      .toThrow('4 bytes at DB1 offset 62 is out of range: DB1 has 64 bytes on this server');
  });

  it('lets clients only read when read only, the flow still writes', async () => {
    await backend.connect({ ...config, server: settings({ readOnly: true }) });
    await backend.write([{ ...item('DB1,BYTE0'), value: 7 }]);
    const c = await client();
    await expect(c.writeArea(0x84, 1, 0, Buffer.from([1]))).rejects.toThrow(/not allowed/);
    expect([...(await c.readArea(0x84, 1, 0, 1))]).toEqual([7]);
  });

  it('lists its clients and tells who came, went and was turned away', async () => {
    const events: ClientEvent[] = [];
    backend.onClientEvent((e) => events.push(e));
    await backend.connect({ ...config, server: settings({ allowedClients: ['127.0.0.1'] }) });
    const c = await client();
    expect(backend.listClients()).toEqual([expect.stringMatching(/^127\.0\.0\.1:\d+$/)]);
    c.close();
    await until(() => backend.listClients().length === 0);
    expect(events.map((e) => e.type)).toEqual(['connected', 'disconnected']);
    await backend.connect({ ...config, server: settings({ allowedClients: ['10.0.0.9'] }) });
    await expect(client()).rejects.toBeTruthy();
    expect(events[2]).toEqual({ type: 'rejected', client: expect.stringMatching(/^127\.0\.0\.1:/), reason: '127.0.0.1 is not one of the allowed clients' });
  });

  it('offers DB1 of 1024 bytes when it has no settings', async () => {
    await backend.connect({ ...config, server: undefined });
    expect(await backend.listBlocksOfType('DB')).toEqual([1]);
    expect((await backend.getBlockInfo('DB', 1)).sizeData).toBe(1024);
  });

  it('lists its data blocks for browsing, and has no SZL', async () => {
    await backend.connect(config);
    expect(await backend.listBlocks()).toMatchObject({ DBCount: 2, OBCount: 0, FCCount: 0 });
    expect(await backend.listBlocksOfType('DB')).toEqual([1, 2]);
    expect(await backend.listBlocksOfType('FC')).toEqual([]);
    expect(await backend.getBlockInfo('DB', 2)).toEqual({ blockType: 'DB', blockNumber: 2, sizeData: 16, name: 'DB2' });
    await expect(backend.getBlockInfo('DB', 3)).rejects.toThrow('DB3 does not exist on this server');
    await expect(backend.readSZL(0x11, 0)).rejects.toMatchObject({ code: S7ErrorCode.BROWSE_FAILED });
  });

  it('says when its port is taken', async () => {
    await backend.connect(config);
    const second = new S7ServerBackend();
    await expect(second.connect(config)).rejects.toMatchObject({
      code: S7ErrorCode.CONNECTION_FAILED,
      message: expect.stringMatching(/Port \d+ on 127\.0\.0\.1 is already in use/),
    });
  });

  it('explains how to get port 102 without root, and an address that is not this machine\'s', async () => {
    const fail = (code: string) => jest.spyOn(S7commServer.prototype, 'listen')
      .mockRejectedValueOnce(Object.assign(new Error(code), { code }));
    fail('EACCES');
    await expect(backend.connect({ ...config, port: 102 })).rejects.toThrow(/ports below 1024 need root rights.*setcap cap_net_bind_service.*1102/);
    fail('EADDRNOTAVAIL');
    await expect(backend.connect({ ...config, host: '10.9.9.9' })).rejects.toThrow('10.9.9.9 is not an address of this machine; use 0.0.0.0 to listen on all of them');
    fail('EOTHER');
    await expect(backend.connect(config)).rejects.toThrow(/Cannot listen on 127\.0\.0\.1:\d+: EOTHER/);
  });
});
