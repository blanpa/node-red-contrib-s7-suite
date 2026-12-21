import { anyItem, connectRequest, formatSubnetId, S7commClient } from '../../../src/core/s7comm-client';
import { S7Routing } from '../../../src/types/s7-connection';
import { S7ErrorCode } from '../../../src/utils/error-codes';
import { FakeS7Server } from '../../helpers/fake-s7-server';
import { capturedItems, LIBNODAVE_S300_WRITE, WINCC_S300_READ, WINCC_S400_DBREAD } from '../../helpers/captured-s7';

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

  describe('with answers captured from real PLCs', () => {
    // From the PDU's parameter length on: the reference differs
    const sent = (): Buffer => server.jobPdus[server.jobPdus.length - 1].subarray(6);
    const asCaptured = (request: string): Buffer => Buffer.from(request, 'hex').subarray(6);

    it('reads what an S7-300 answered WinCC: REAL, bits, DWORD, WORD, a timer and a counter', async () => {
      server.recorded = [Buffer.from(WINCC_S300_READ.answer, 'hex')];
      await connect();
      const results = await client.readItems(capturedItems(WINCC_S300_READ.request));
      expect(sent()).toEqual(asCaptured(WINCC_S300_READ.request));
      expect(results.map((r) => [r.returnCode, r.transportSize, r.data.toString('hex')])).toEqual([
        [0xff, 0x07, 'aabbccdd'], [0xff, 0x03, '01'], [0xff, 0x07, 'aabbccdd'], [0xff, 0x04, 'feadbeef'],
        [0xff, 0x04, 'babe'], [0xff, 0x03, '01'], [0xff, 0x03, '01'], [0xff, 0x09, '2125'], [0xff, 0x09, '0013'],
      ]);
    });

    it('reads what an S7-400 answered a DBREAD item', async () => {
      server.recorded = [Buffer.from(WINCC_S400_DBREAD.answer, 'hex')];
      await connect();
      const [result] = await client.readItems(capturedItems(WINCC_S400_DBREAD.request));
      expect([result.returnCode, result.transportSize, result.data.toString('hex')]).toEqual([0xff, 0x09, 'ff040aff0544053eff040a']);
    });

    it('writes byte for byte as libnodave does', async () => {
      server.recorded = [Buffer.from(LIBNODAVE_S300_WRITE.answer, 'hex')];
      await connect();
      const [spec] = capturedItems(LIBNODAVE_S300_WRITE.request);
      expect(await client.writeItems([{ spec, transportSize: 0x04, data: Buffer.from([0x00, 0x00, 0x01, 0x03]) }])).toEqual([0xff]);
      expect(sent()).toEqual(asCaptured(LIBNODAVE_S300_WRITE.request));
    });
  });

  describe('S7 routing', () => {
    const routing: S7Routing = { subnetId: [0x0152, 0x0013], address: [2], rack: 0, slot: 2 };

    it('keeps the plain connect request without routing', () => {
      expect([...connectRequest(0x0100, 0x0102)]).toEqual([
        0x11, 0xe0, 0x00, 0x00, 0x00, 0x01, 0x00, 0xc0, 0x01, 0x0a, 0xc1, 0x02, 0x01, 0x00, 0xc2, 0x02, 0x01, 0x02,
      ]);
    });

    it('sends the routed connect request as libnodave does', () => {
      const cr = connectRequest(0x0103, 0x0103, routing);
      expect(cr.length).toBe(70);
      expect(cr[0]).toBe(69); // 6 fixed bytes + 30 + 30 + 3
      expect([...cr.subarray(1, 7)]).toEqual([0xe0, 0x00, 0x00, 0x00, 0x01, 0x00]);
      // Source: one block, no subnet ID, no address, then connection type and rack/slot of the gateway
      expect([...cr.subarray(7, 13)]).toEqual([0xc1, 28, 1, 0, 0, 2]);
      expect([...cr.subarray(13, 35)]).toEqual(new Array(22).fill(0));
      expect([...cr.subarray(35, 37)]).toEqual([0x01, 0x03]);
      // Destination: subnet ID 0152-0000-0013, MPI address 2 in a 16-byte field, PG connection to rack 0 slot 2
      expect([...cr.subarray(37, 49)]).toEqual([0xc2, 28, 1, 6, 1, 2, 0x01, 0x52, 0x00, 0x00, 0x00, 0x13]);
      expect(cr[49]).toBe(2);
      expect([...cr.subarray(50, 65)]).toEqual(new Array(15).fill(0));
      expect([...cr.subarray(65, 70)]).toEqual([0x01, 0x02, 0xc0, 0x01, 0x0a]);
    });

    it('puts an IP address target in four bytes, and the target rack in the top bits', () => {
      const cr = connectRequest(0x0100, 0x0100, { subnetId: [0x1234, 0xabcd], address: [192, 168, 2, 10], rack: 1, slot: 3 });
      expect(cr[41]).toBe(4);
      expect([...cr.subarray(43, 49)]).toEqual([0x12, 0x34, 0x00, 0x00, 0xab, 0xcd]);
      expect([...cr.subarray(49, 53)]).toEqual([192, 168, 2, 10]);
      expect(cr[66]).toBe((1 << 5) | 3);
    });

    it('connects through the gateway with the routed request', async () => {
      await client.connect({
        host: '127.0.0.1', port: server.port, localTSAP: 0x0102, remoteTSAP: 0x0102, connectTimeout: 1000, requestTimeout: 1000, routing,
      });
      expect(server.connectRequests[0].equals(connectRequest(0x0102, 0x0102, routing))).toBe(true);
      server.area(0x84, 1, 4).writeUInt16BE(0x1234, 0);
      expect((await client.readArea(0x84, 1, 0, 2)).readUInt16BE(0)).toBe(0x1234);
    });

    it('names the routing settings when the gateway refuses', async () => {
      server.acceptRemoteTSAP = 0x0102;
      const err = await client.connect({
        host: '127.0.0.1', port: server.port, localTSAP: 0x0102, remoteTSAP: 0x0102, connectTimeout: 1000, requestTimeout: 1000, routing,
      }).catch((e) => e);
      expect(err.code).toBe(S7ErrorCode.CONNECTION_FAILED);
      expect(err.message).toMatch(/refused the routed connection.*subnet ID 0152-0013.*target address 2.*rack 0 \/ slot 2/);
    });

    it('formats subnet IDs as STEP 7 shows them', () => {
      expect(formatSubnetId([0x152, 0x13])).toBe('0152-0013');
      expect(formatSubnetId([0xabcd, 0x1])).toBe('ABCD-0001');
    });
  });
});
