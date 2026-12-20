import { AddressInfo, createServer, Server, Socket } from 'net';
import { FetchWriteBackend } from '../../../src/backend/fetchwrite-backend';
import { parseAddress } from '../../../src/core/address-parser';
import { S7ConnectionConfig } from '../../../src/types/s7-connection';
import { S7ErrorCode } from '../../../src/utils/error-codes';

/**
 * A CP with a FETCH PASSIVE and a WRITE PASSIVE connection, each on its own port. Memory by ORG ID
 * and DB number; DBs, counters and timers are counted in words, as on the wire.
 */
class FakeCp {
  memory = new Map<string, Buffer>();
  requests: Buffer[] = [];
  fetchPort = 0;
  writePort = 0;
  private servers: Server[] = [];
  private sockets: Socket[] = [];

  async start(): Promise<void> {
    this.fetchPort = await this.listen(0x05);
    this.writePort = await this.listen(0x03);
  }

  async stop(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    await Promise.all(this.servers.map((s) => new Promise<void>((r) => s.close(() => r()))));
  }

  dropClients(): void {
    for (const s of this.sockets) s.destroy();
  }

  area(org: number, db: number, size: number): Buffer {
    const buf = Buffer.alloc(size);
    this.memory.set(`${org}:${db}`, buf);
    return buf;
  }

  private listen(op: number): Promise<number> {
    const server = createServer((socket) => {
      this.sockets.push(socket);
      socket.on('error', () => undefined);
      let received = Buffer.alloc(0);
      socket.on('data', (data) => {
        received = Buffer.concat([received, data]);
        while (received.length >= 16) {
          const org = received[8];
          const words = org === 1 || org === 6 || org === 7;
          const length = received.readUInt16BE(12) * (words ? 2 : 1);
          const total = 16 + (received[5] === 0x03 ? length : 0);
          if (received.length < total) return;
          const request = received.subarray(0, total);
          received = received.subarray(total);
          this.requests.push(Buffer.from(request));
          socket.write(this.answer(op, request));
        }
      });
    });
    this.servers.push(server);
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
  }

  private answer(op: number, request: Buffer): Buffer {
    const ack = Buffer.alloc(16);
    ack.write('S5', 0, 'latin1');
    ack[2] = 0x10; ack[3] = 0x01; ack[4] = 0x03;
    ack[5] = op + 1;
    ack[6] = 0x0f; ack[7] = 0x03; ack[9] = 0xff; ack[10] = 0x07;
    const org = request[8];
    const words = org === 1 || org === 6 || org === 7;
    const unit = words ? 2 : 1;
    const mem = this.memory.get(`${org}:${org === 1 ? request[9] : 0}`);
    const start = request.readUInt16BE(10) * unit;
    const length = request.readUInt16BE(12) * unit;
    if (request[5] !== op) {
      ack[8] = 0x06;
      return ack;
    }
    if (!mem) {
      ack[8] = 0x02;
      return ack;
    }
    if (start + length > mem.length) {
      ack[8] = 0x03;
      return ack;
    }
    if (op === 0x05) return Buffer.concat([ack, mem.subarray(start, start + length)]);
    request.subarray(16).copy(mem, start);
    return ack;
  }
}

describe('FetchWriteBackend', () => {
  let cp: FakeCp;
  let backend: FetchWriteBackend;
  let config: S7ConnectionConfig;
  const item = (address: string, value?: unknown) => ({ name: 'x', address: parseAddress(address), value });

  beforeEach(async () => {
    cp = new FakeCp();
    await cp.start();
    backend = new FetchWriteBackend();
    config = {
      host: '127.0.0.1', port: cp.fetchPort, writePort: cp.writePort, rack: 0, slot: 0,
      plcType: 'S5', backend: 'fetchwrite', connectionTimeout: 1000, requestTimeout: 1000,
    };
  });

  afterEach(async () => {
    await backend.disconnect();
    await cp.stop();
  });

  it('sends the 16-byte FETCH header, addressing a DB in words', async () => {
    cp.area(0x01, 10, 32).writeInt16BE(1234, 6);
    await backend.connect(config);
    const [result] = await backend.read([item('DB10,INT6')]);
    expect(result).toMatchObject({ quality: 'good', value: 1234 });
    expect(cp.requests[0].toString('hex')).toBe('5335100103050308' + '01' + '0a' + '0003' + '0001' + 'ff02');
  });

  it('reads an odd byte of a DB from the word around it', async () => {
    const db = cp.area(0x01, 1, 8);
    db[3] = 0x5a;
    await backend.connect(config);
    expect((await backend.read([item('DB1,BYTE3')]))[0].value).toBe(0x5a);
    expect(cp.requests[0].readUInt16BE(10)).toBe(1); // word 1 holds bytes 2 and 3
  });

  it('reads flags, inputs and outputs in bytes', async () => {
    cp.area(0x02, 0, 16)[5] = 0x81;
    cp.area(0x03, 0, 8)[1] = 0x02;
    cp.area(0x04, 0, 8)[0] = 0xff;
    await backend.connect(config);
    const values = (await backend.read([item('MB5'), item('I1.1'), item('QB0')])).map((r) => r.value);
    expect(values).toEqual([0x81, true, 0xff]);
    expect(cp.requests[0][8]).toBe(0x02);
    expect(cp.requests[0].readUInt16BE(10)).toBe(5);
  });

  it('writes on the WRITE connection, keeping the other byte of a word', async () => {
    const db = cp.area(0x01, 2, 8);
    db[4] = 0x11;
    db[5] = 0x22;
    await backend.connect(config);
    await backend.write([item('DB2,BYTE5', 0x99)]);
    expect([...db.subarray(4, 6)]).toEqual([0x11, 0x99]);
    const writes = cp.requests.filter((r) => r[5] === 0x03);
    expect(writes).toHaveLength(1);
    expect(writes[0].readUInt16BE(10)).toBe(2); // word 2
  });

  it('writes a bit without touching the others', async () => {
    const m = cp.area(0x02, 0, 4);
    m[2] = 0x01;
    await backend.connect(config);
    await backend.write([item('M2.7', true)]);
    expect(m[2]).toBe(0x81);
  });

  it('reads and writes the S5 floating point format KG', async () => {
    const db = cp.area(0x01, 3, 8);
    Buffer.from('02500000', 'hex').copy(db, 0); // 0.625 * 2^2 = 2.5
    await backend.connect(config);
    expect((await backend.read([item('DB3,KG0')]))[0].value).toBe(2.5);
    await backend.write([item('DB3,KG4', -3)]);
    expect((await backend.read([item('DB3,KG4')]))[0].value).toBe(-3);
  });

  it('reports the CP\'s error number for an item, keeping the others', async () => {
    cp.area(0x01, 1, 4);
    await backend.connect(config);
    const results = await backend.read([item('DB9,INT0'), item('DB1,INT8'), item('DB1,INT0')]);
    expect(results[0].error).toBe('FETCH failed: area or block does not exist (0x02) (2 bytes at DB9 word 0)');
    expect(results[1].error).toMatch(/area or block too small \(0x03\)/);
    expect(results[2].quality).toBe('good');
  });

  it('refuses DB numbers above 255 and writes without a write port', async () => {
    await backend.connect({ ...config, writePort: undefined });
    expect((await backend.read([item('DB256,INT0')]))[0].error).toBe('FETCH/WRITE reaches DB1 to DB255, not DB256');
    await expect(backend.write([item('MB0', 1)])).rejects.toThrow('This FETCH/WRITE connection has no Write port, so it can only read');
  });

  it('splits a large read into chunks', async () => {
    const db = cp.area(0x01, 4, 2000);
    for (let i = 0; i < 2000; i++) db[i] = i & 0xff;
    await backend.connect(config);
    expect((await backend.readRawArea(0x84, 4, 1, 1500)).equals(db.subarray(1, 1501))).toBe(true);
    expect(cp.requests.length).toBeGreaterThan(2);
  });

  it('notices a lost connection', async () => {
    cp.area(0x02, 0, 4);
    await backend.connect(config);
    expect(backend.isConnected()).toBe(true);
    cp.dropClients();
    await new Promise((r) => setTimeout(r, 20));
    expect(backend.isConnected()).toBe(false);
    await expect(backend.read([item('MB0')])).rejects.toMatchObject({ code: S7ErrorCode.DISCONNECTED });
  });
});
