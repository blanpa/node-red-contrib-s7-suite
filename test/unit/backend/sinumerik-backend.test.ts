import { SinumerikBackend } from '../../../src/backend/sinumerik-backend';
import { parseAddress } from '../../../src/core/address-parser';
import { S7ConnectionConfig } from '../../../src/types/s7-connection';
import { S7ErrorCode } from '../../../src/utils/error-codes';
import { FakeS7Server } from '../../helpers/fake-s7-server';

/** An NCK for the fake server: NC variables by "area/unit/module/column/line" */
function nck(server: FakeS7Server, values: Record<string, Buffer>, written: Array<{ key: string; data: Buffer }> = []): void {
  const key = (spec: Buffer): string =>
    `${spec[3] >> 5}/${spec[3] & 0x1f}/${spec[8]}/${spec.readUInt16BE(4)}/${spec.readUInt16BE(6)}`;
  server.onOtherItem = (spec) => {
    const value = values[key(spec)];
    if (!value) return { returnCode: 0x0a, transportSize: 0, data: Buffer.alloc(0) };
    // A line count above 1 gets that many lines
    const lines = spec[9];
    return { returnCode: 0xff, transportSize: 0x09, data: Buffer.concat(Array(lines).fill(value)) };
  };
  server.onOtherWrite = (spec, data) => {
    written.push({ key: key(spec), data });
    return 0xff;
  };
}

describe('SinumerikBackend', () => {
  let server: FakeS7Server;
  let backend: SinumerikBackend;
  let config: S7ConnectionConfig;

  const item = (address: string, i = 0) => ({ name: `item_${i}`, address: parseAddress(address) });

  beforeEach(async () => {
    server = new FakeS7Server();
    await server.start();
    backend = new SinumerikBackend();
    config = {
      host: '127.0.0.1', port: server.port, rack: 0, slot: 4, plcType: 'SINUMERIK', backend: 'sinumerik',
      connectionTimeout: 1000, requestTimeout: 1000,
    };
  });

  afterEach(async () => {
    await backend.disconnect();
    await server.stop();
  });

  it('connects to the NCK by rack and slot (remote TSAP 0x0104), or by TSAPs', async () => {
    await backend.connect(config);
    expect(backend.isConnected()).toBe(true);
    await backend.connect({ ...config, localTSAP: 0x0400, remoteTSAP: 0x0d04 });
    expect(server.connectTSAPs).toEqual([{ local: 0x0100, remote: 0x0104 }, { local: 0x0400, remote: 0x0d04 }]);
  });

  it('reads NC variables, decoding little-endian', async () => {
    const pos = Buffer.alloc(8);
    pos.writeDoubleLE(139.4);
    nck(server, {
      '2/1/116/2/1': pos, // NCK:C1/SMA/2/1
      '0/1/127/7/1': Buffer.from([5, 0]), // numAlarms
    });
    await backend.connect(config);
    const results = await backend.read([item('NCK:C1/SMA/2/1:LREAL', 0), item('/Nck/State/numAlarms', 1)]);
    expect(results.map((r) => [r.name, r.value, r.quality])).toEqual([['item_0', 139.4, 'good'], ['item_1', 5, 'good']]);
    // Both in one request
    expect(server.jobs.filter((j) => j[0] === 0x04)).toHaveLength(1);
  });

  it('reports a variable the NCK refuses as bad, the rest good', async () => {
    nck(server, { '0/1/127/7/1': Buffer.from([2, 0]) });
    await backend.connect(config);
    const results = await backend.read([item('NCK:C1/SMA/2/9:LREAL'), item('/Nck/State/numAlarms', 1)]);
    expect(results[0]).toMatchObject({ quality: 'bad', value: null, error: 'NCK:C1/SMA/2/9:LREAL: object does not exist (0x0a)' });
    expect(results[1]).toMatchObject({ quality: 'good', value: 2 });
  });

  it('reads NC variables and memory areas together, in the order asked', async () => {
    nck(server, { '0/1/127/7/1': Buffer.from([3, 0]) });
    server.area(0x84, 1, 8).writeInt16BE(-7, 2);
    await backend.connect(config);
    const results = await backend.read([item('DB1,INT2', 0), item('/Nck/State/numAlarms', 1), item('DB1,INT2', 2)]);
    expect(results.map((r) => r.value)).toEqual([-7, 3, -7]);
  });

  it('splits many NC reads into requests that fit the PDU', async () => {
    server.pduSize = 240;
    const values: Record<string, Buffer> = {};
    for (let line = 1; line <= 30; line++) values[`2/1/116/2/${line}`] = Buffer.alloc(8, line);
    nck(server, values);
    await backend.connect(config);
    const items = Array.from({ length: 30 }, (_, i) => item(`NCK:C1/SMA/2/${i + 1}:LREAL`, i));
    const results = await backend.read(items);
    expect(results.every((r) => r.quality === 'good')).toBe(true);
    expect(server.jobs.filter((j) => j[0] === 0x04).length).toBeGreaterThan(1);
  });

  it('writes an NC variable little-endian, with transport size octet string', async () => {
    const written: Array<{ key: string; data: Buffer }> = [];
    nck(server, {}, written);
    await backend.connect(config);
    await backend.write([{ ...item('NCK:C1/SMA/2/1:LREAL'), value: 139.4 }]);
    expect(written).toEqual([{ key: '2/1/116/2/1', data: Buffer.from('cdcccccccc6c6140', 'hex') }]);
  });

  it('reports a write the NCK refuses', async () => {
    await backend.connect(config);
    server.onOtherWrite = () => 0x03;
    await expect(backend.write([{ ...item('NCK:C1/SMA/2/1:LREAL'), value: 1 }]))
      .rejects.toThrow('Writing NCK:C1/SMA/2/1:LREAL failed: access to the object not allowed (0x03)');
  });

  it('pings by reading the alarm count, and fails with DISCONNECTED once the link is gone', async () => {
    nck(server, { '0/1/127/7/1': Buffer.from([0, 0]) });
    await backend.connect(config);
    await backend.ping();
    server.dropClients();
    await new Promise((r) => setTimeout(r, 20));
    expect(backend.isConnected()).toBe(false);
    await expect(backend.ping()).rejects.toMatchObject({ code: S7ErrorCode.DISCONNECTED });
  });

  it('refuses a tag name, which is for the Web API backend', async () => {
    await backend.connect(config);
    const [result] = await backend.read([item('"MyDB".value')]);
    expect(result.error).toBe('"MyDB".value is a PLC tag name, which only the Web API backend can read and write (not sinumerik)');
  });
});
