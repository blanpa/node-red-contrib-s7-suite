import { anyItem, S7commClient } from '../../../src/core/s7comm-client';
import { S7ErrorCode } from '../../../src/utils/error-codes';
import { FakeS7Server } from '../../helpers/fake-s7-server';

describe('S7commClient', () => {
  let server: FakeS7Server;
  let client: S7commClient;

  const connect = (remoteTSAP = 0x0102) => client.connect({
    host: '127.0.0.1', port: server.port, localTSAP: 0x0100, remoteTSAP, connectTimeout: 1000, requestTimeout: 1000,
  });

  beforeEach(async () => {
    server = new FakeS7Server();
    await server.start();
    client = new S7commClient();
  });

  afterEach(async () => {
    client.close();
    await server.stop();
  });

  it('connects with the TSAPs and takes the PDU size the PLC agrees to', async () => {
    server.pduSize = 240;
    await connect(0x0103);
    expect(client.connected).toBe(true);
    expect(server.connectTSAPs).toEqual([{ local: 0x0100, remote: 0x0103 }]);
    expect(client.pduSize).toBe(240);
  });

  it('fails the connect when the PLC refuses the TSAP', async () => {
    server.acceptRemoteTSAP = 0x0102;
    const err = await connect(0x0103).catch((e) => e);
    expect(err.code).toBe(S7ErrorCode.CONNECTION_FAILED);
    expect(err.message).toMatch(/refused the connection.*remote 0x0103/);
    expect(client.connected).toBe(false);
  });

  it('builds S7ANY items for bytes and for counters', () => {
    expect([...anyItem(0x84, 5, 10, 4)]).toEqual([0x12, 0x0a, 0x10, 0x02, 0x00, 0x04, 0x00, 0x05, 0x84, 0x00, 0x00, 0x50]);
    expect([...anyItem(0x1c, 0, 3, 4)]).toEqual([0x12, 0x0a, 0x10, 0x1c, 0x00, 0x02, 0x00, 0x00, 0x1c, 0x00, 0x00, 0x03]);
  });

  it('reads and writes a DB', async () => {
    const db = server.area(0x84, 1, 16);
    db.writeFloatBE(23.5, 4);
    await connect();
    expect((await client.readArea(0x84, 1, 4, 4)).readFloatBE(0)).toBe(23.5);
    await client.writeArea(0x84, 1, 8, Buffer.from([1, 2, 3]));
    expect([...db.subarray(8, 11)]).toEqual([1, 2, 3]);
  });

  it('splits a read larger than the PDU into several requests', async () => {
    server.pduSize = 240;
    const db = server.area(0x84, 2, 1000);
    for (let i = 0; i < 1000; i++) db[i] = i & 0xff;
    await connect();
    const data = await client.readArea(0x84, 2, 0, 1000);
    expect(data.equals(db)).toBe(true);
    expect(server.jobs.filter((j) => j[0] === 0x04).length).toBeGreaterThan(4);
  });

  it('splits a write larger than the PDU', async () => {
    server.pduSize = 240;
    const db = server.area(0x84, 3, 600);
    await connect();
    const data = Buffer.alloc(600, 7);
    await client.writeArea(0x84, 3, 0, data);
    expect(db.equals(data)).toBe(true);
  });

  it('reports an item the PLC rejects with its return code', async () => {
    await connect();
    await expect(client.readArea(0x84, 9, 0, 2)).rejects.toThrow('Read failed: object does not exist (0x0a) (2 bytes at DB9 offset 0)');
    await expect(client.writeArea(0x84, 9, 0, Buffer.from([1]))).rejects.toMatchObject({ code: S7ErrorCode.WRITE_FAILED });
  });

  it('reads several items in one request, padding odd lengths between them', async () => {
    const m = server.area(0x83, 0, 8);
    m[0] = 0xaa;
    m[4] = 0x12;
    m[5] = 0x34;
    await connect();
    const results = await client.readItems([anyItem(0x83, 0, 0, 1), anyItem(0x83, 0, 4, 2)]);
    expect(results.map((r) => [...r.data])).toEqual([[0xaa], [0x12, 0x34]]);
  });

  it('fails a request that gets no answer, with a timeout', async () => {
    await connect();
    server.silent = true;
    await expect(client.readArea(0x83, 0, 0, 1)).rejects.toMatchObject({ code: S7ErrorCode.REQUEST_TIMEOUT });
  });

  it('reports a dropped connection as DISCONNECTED', async () => {
    server.area(0x83, 0, 8);
    await connect();
    server.silent = true;
    const pending = client.readArea(0x83, 0, 0, 1);
    setTimeout(() => server.dropClients(), 20);
    await expect(pending).rejects.toMatchObject({ code: S7ErrorCode.DISCONNECTED });
    expect(client.connected).toBe(false);
  });
});
