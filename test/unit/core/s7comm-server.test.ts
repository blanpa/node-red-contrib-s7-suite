import { AddressInfo, createServer, Socket } from 'net';
import { normalizeAddress, RemoteWrite, S7commServer, S7commServerOptions } from '../../../src/core/s7comm-server';
import { S7Memory, SERVER_AREA_DEFAULTS } from '../../../src/core/s7-memory';
import { anyItem, S7commClient } from '../../../src/core/s7comm-client';
import { WINCC_S300_READ, WINCC_S300_WRITE_BIT, WINCC_S400_DBREAD } from '../../helpers/captured-s7';

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

const tpkt = (payload: Buffer): Buffer => {
  const head = Buffer.from([0x03, 0x00, 0x00, 0x00]);
  head.writeUInt16BE(payload.length + 4, 2);
  return Buffer.concat([head, payload]);
};

/** COTP CR with these TSAPs and, unless null, a TPDU size code */
const cr = (local = 0x0100, remote = 0x0102, tpdu: number | null = 0x0a): Buffer => {
  const params = [0xc1, 0x02, local >> 8, local & 0xff, 0xc2, 0x02, remote >> 8, remote & 0xff, ...(tpdu === null ? [] : [0xc0, 0x01, tpdu])];
  return Buffer.from([6 + params.length, 0xe0, 0x00, 0x00, 0x12, 0x34, 0x00, ...params]);
};

/** An S7comm PDU: job or user data header, then parameters and data */
const pdu = (rosctr: number, ref: number, params: Buffer, data = Buffer.alloc(0)): Buffer => {
  const head = Buffer.alloc(10);
  head[0] = 0x32;
  head[1] = rosctr;
  head.writeUInt16BE(ref, 4);
  head.writeUInt16BE(params.length, 6);
  head.writeUInt16BE(data.length, 8);
  return Buffer.concat([head, params, data]);
};

const dt = (payload: Buffer, last = true): Buffer => Buffer.concat([Buffer.from([0x02, 0xf0, last ? 0x80 : 0x00]), payload]);

const setup = (pduSize: number): Buffer => {
  const params = Buffer.alloc(8);
  params[0] = 0xf0;
  params.writeUInt16BE(1, 2);
  params.writeUInt16BE(1, 4);
  params.writeUInt16BE(pduSize, 6);
  return pdu(0x01, 1, params);
};

/** A client that sends frames as we build them and collects the TPKT frames that come back */
class RawClient {
  readonly frames: Buffer[] = [];
  closed = false;
  private received = Buffer.alloc(0);
  private wake: (() => void) | null = null;

  private constructor(private readonly socket: Socket) {
    socket.on('data', (data) => {
      this.received = Buffer.concat([this.received, data]);
      while (this.received.length >= 4 && this.received.length >= this.received.readUInt16BE(2)) {
        this.frames.push(this.received.subarray(0, this.received.readUInt16BE(2)));
        this.received = this.received.subarray(this.received.readUInt16BE(2));
      }
      this.wake?.();
    });
    socket.on('close', () => {
      this.closed = true;
      this.wake?.();
    });
    socket.on('error', () => undefined);
  }

  static async open(port: number): Promise<RawClient> {
    const socket = new Socket();
    await new Promise<void>((resolve) => socket.connect(port, '127.0.0.1', resolve));
    return new RawClient(socket);
  }

  send(cotp: Buffer): void {
    this.socket.write(tpkt(cotp));
  }

  sendRaw(bytes: Buffer): void {
    this.socket.write(bytes);
  }

  /** Waits until `n` frames have come, or the connection closes */
  async frameCount(n: number): Promise<Buffer[]> {
    while (this.frames.length < n && !this.closed) {
      await new Promise<void>((resolve) => {
        this.wake = resolve;
        setTimeout(resolve, 1000);
      });
    }
    return this.frames;
  }

  async whenClosed(): Promise<void> {
    while (!this.closed) await this.frameCount(this.frames.length + 1);
  }

  /** Connects (CR) and agrees a PDU size, then forgets those answers */
  async handshake(pduSize = 480, tpdu: number | null = 0x0a): Promise<void> {
    this.send(cr(0x0100, 0x0102, tpdu));
    this.send(dt(setup(pduSize)));
    await this.frameCount(2);
    this.frames.length = 0;
  }

  close(): void {
    this.socket.destroy();
  }
}

/** The S7comm PDU in a DT frame */
const s7Of = (frame: Buffer): Buffer => frame.subarray(7);

describe('S7commServer', () => {
  let memory: S7Memory;
  let server: S7commServer;
  let port: number;
  const clients: Array<S7commClient | RawClient> = [];

  const start = async (options: Partial<S7commServerOptions> = {}): Promise<void> => {
    server = new S7commServer({ memory, ...options });
    port = await freePort();
    await server.listen('127.0.0.1', port);
  };

  const client = async (remoteTSAP = 0x0102, pduSize?: number): Promise<S7commClient> => {
    const c = new S7commClient('test');
    clients.push(c);
    await c.connect({ host: '127.0.0.1', port, localTSAP: 0x0100, remoteTSAP, connectTimeout: 1000, requestTimeout: 1000, pduSize });
    return c;
  };

  const raw = async (): Promise<RawClient> => {
    const c = await RawClient.open(port);
    clients.push(c);
    return c;
  };

  const db1 = (): Buffer => {
    const at = memory.locate(0x84, 1, 0, 1);
    if ('returnCode' in at) throw new Error(at.message);
    return at.buffer;
  };

  beforeEach(() => {
    memory = new S7Memory({ dbs: [{ number: 1, size: 512 }], ...SERVER_AREA_DEFAULTS });
  });

  afterEach(async () => {
    for (const c of clients.splice(0)) c.close();
    await server?.close();
  });

  it('accepts any TSAP and agrees the smaller PDU size', async () => {
    await start();
    expect((await client(0x1234, 240)).pduSize).toBe(240);
    expect((await client(0x0302, 2000)).pduSize).toBe(960);
  });

  it('answers the connect request with its TSAPs, a TPDU size and the client\'s reference', async () => {
    await start();
    const c = await raw();
    c.send(cr(0x0100, 0x0302, 0x09));
    const [cc] = await c.frameCount(1);
    const cotp = cc.subarray(4);
    expect(cotp[1]).toBe(0xd0);
    expect([...cotp.subarray(2, 4)]).toEqual([0x12, 0x34]);
    expect([...cotp.subarray(7)]).toEqual([0xc0, 0x01, 0x09, 0xc1, 0x02, 0x01, 0x00, 0xc2, 0x02, 0x03, 0x02]);
    expect(cotp[0]).toBe(cotp.length - 1);
  });

  it('splits an answer into the data units the client takes', async () => {
    await start();
    for (let i = 0; i < 200; i++) db1()[i] = i;
    const c = await raw();
    await c.handshake(480, 0x07); // 128-byte data units
    c.send(dt(pdu(0x01, 2, Buffer.concat([Buffer.from([0x04, 0x01]), anyItem(0x84, 1, 0, 200)]))));
    const frames = await c.frameCount(2);
    expect(frames.length).toBeGreaterThan(1);
    expect(frames.every((f) => f.length <= 4 + 128)).toBe(true);
    expect(frames.slice(0, -1).every((f) => f[6] === 0x00)).toBe(true);
    expect(frames[frames.length - 1][6]).toBe(0x80);
    const answer = Buffer.concat(frames.map(s7Of));
    expect(answer[1]).toBe(0x03);
    const data = answer.subarray(12 + 2);
    expect([data[0], data[1], data.readUInt16BE(2)]).toEqual([0xff, 0x04, 200 * 8]);
    expect(data.subarray(4).equals(db1().subarray(0, 200))).toBe(true);
  });

  it('puts together a request sent in several data units', async () => {
    await start();
    db1()[5] = 0x77;
    const c = await raw();
    await c.handshake();
    const request = pdu(0x01, 3, Buffer.concat([Buffer.from([0x04, 0x01]), anyItem(0x84, 1, 5, 1)]));
    c.send(dt(request.subarray(0, 9), false));
    c.send(dt(request.subarray(9)));
    const [answer] = await c.frameCount(1);
    expect(s7Of(answer).readUInt16BE(4)).toBe(3);
    expect(s7Of(answer)[12 + 2 + 4]).toBe(0x77);
  });

  it('serves bytes, counters and single bits', async () => {
    await start();
    const c = await client();
    await c.writeArea(0x84, 1, 10, Buffer.from([1, 2, 3]));
    expect([...db1().subarray(10, 13)]).toEqual([1, 2, 3]);
    await c.writeArea(0x1c, 0, 2, Buffer.from([0x00, 0x42]));
    expect([...(await c.readArea(0x1c, 0, 2, 2))]).toEqual([0x00, 0x42]);
    // A BIT item: transport size 1, address byte * 8 + bit
    const bit = Buffer.from(anyItem(0x84, 1, 0, 1));
    bit[3] = 0x01;
    bit.writeUInt16BE(20 * 8 + 5, 10);
    expect(await c.writeItems([{ spec: bit, transportSize: 0x03, data: Buffer.from([1]) }])).toEqual([0xff]);
    expect(db1()[20]).toBe(0b0010_0000);
    const [read] = await c.readItems([bit]);
    expect([read.returnCode, read.transportSize, ...read.data]).toEqual([0xff, 0x03, 1]);
  });

  it('answers each item with the transport size a PLC answers it with', async () => {
    await start();
    const c = await client();
    const item = (transportSize: number, count: number): Buffer => {
      const b = Buffer.from(anyItem(0x84, 1, 0, count));
      b[3] = transportSize;
      return b;
    };
    // REAL, INT, DINT, CHAR, WORD: an S7-300 answers WinCC's REAL with REAL, length in bytes
    const results = await c.readItems([item(0x08, 1), item(0x05, 2), item(0x07, 1), item(0x03, 3), item(0x04, 1)]);
    expect(results.map((r) => [r.returnCode, r.transportSize, r.data.length])).toEqual([
      [0xff, 0x07, 4], [0xff, 0x05, 4], [0xff, 0x05, 4], [0xff, 0x09, 3], [0xff, 0x04, 2],
    ]);
  });

  describe('answering like the real PLC in captured exchanges', () => {
    const put = (area: number, db: number, at: number, bytes: number[]): void => {
      const where = memory.locate(area, db, at, bytes.length);
      if ('returnCode' in where) throw new Error(where.message);
      Buffer.from(bytes).copy(where.buffer, where.offset);
    };
    /** Sends a captured request and returns our answer, as hex */
    const answer = async (request: string): Promise<string> => {
      const c = await raw();
      await c.handshake();
      c.send(dt(Buffer.from(request, 'hex')));
      const [frame] = await c.frameCount(1);
      return s7Of(frame).toString('hex');
    };

    it('answers WinCC\'s read as the S7-300 did, byte for byte', async () => {
      await start();
      // What the S7-300 had there
      put(0x84, 1, 0, [0xba, 0xbe, 0x01, 0x00, 0xfe, 0xad, 0xbe, 0xef, 0xaa, 0xbb, 0xcc, 0xdd]);
      put(0x83, 0, 1, [0x03]);
      put(0x1d, 0, 0, [0x21, 0x25]);
      put(0x1c, 0, 0, [0x00, 0x13]);
      expect(await answer(WINCC_S300_READ.request)).toBe(WINCC_S300_READ.answer);
    });

    it('answers WinCC\'s bit write as the S7-300 did', async () => {
      await start();
      put(0x83, 0, 1, [0xff]);
      expect(await answer(WINCC_S300_WRITE_BIT.request)).toBe(WINCC_S300_WRITE_BIT.answer);
      // WinCC reset M1.0
      const m = memory.locate(0x83, 0, 1, 1);
      expect('buffer' in m && m.buffer[m.offset]).toBe(0xfe);
    });

    it('answers WinCC\'s DBREAD item as the S7-400 did', async () => {
      memory = new S7Memory({ dbs: [{ number: 74, size: 110 }, { number: 76, size: 408 }, { number: 81, size: 62 }], ...SERVER_AREA_DEFAULTS });
      await start();
      put(0x84, 74, 108, [0x04, 0x0a]);
      put(0x84, 76, 404, [0x05, 0x44, 0x05, 0x3e]);
      put(0x84, 81, 60, [0x04, 0x0a]);
      expect(await answer(WINCC_S400_DBREAD.request)).toBe(WINCC_S400_DBREAD.answer);
    });

    it('fails a DBREAD item with a piece it cannot serve', async () => {
      memory = new S7Memory({ dbs: [{ number: 74, size: 110 }, { number: 76, size: 408 }], ...SERVER_AREA_DEFAULTS });
      await start();
      const c = await client();
      const dbRead = Buffer.from(WINCC_S400_DBREAD.request, 'hex').subarray(12);
      const tooFew = Buffer.from(dbRead);
      tooFew[3] = 4; // says four pieces, has three
      // DB81 is missing
      expect((await c.readItems([dbRead, tooFew])).map((r) => r.returnCode)).toEqual([0x0a, 0x05]);
    });
  });

  it('refuses items it cannot serve, each with its return code', async () => {
    await start();
    const c = await client();
    const item = (patch: (b: Buffer) => void): Buffer => {
      const b = Buffer.from(anyItem(0x84, 1, 0, 2));
      patch(b);
      return b;
    };
    const nck = Buffer.from([0x12, 0x08, 0x82, 0x41, 0x00, 0x01, 0x00, 0x01, 0x1a, 0x01]);
    const results = await c.readItems([
      item((b) => b.writeUInt16BE(9, 6)), // DB9
      item((b) => b.writeUInt16BE(600 * 8, 10)), // past the end
      item((b) => { b[3] = 0x20; }), // no such transport size
      item((b) => b.writeUInt16BE(3, 10)), // a WORD that doesn't start on a byte
      item((b) => b.writeUInt16BE(0, 4)), // no elements
      nck,
    ]);
    expect(results.map((r) => r.returnCode)).toEqual([0x0a, 0x05, 0x06, 0x05, 0x05, 0x05]);
    const counterBit = Buffer.from(anyItem(0x1c, 0, 0, 2));
    counterBit[3] = 0x01;
    expect((await c.readItems([counterBit]))[0].returnCode).toBe(0x06);
    expect(await c.writeItems([{ spec: anyItem(0x84, 1, 0, 4), transportSize: 0x04, data: Buffer.from([1, 2]) }])).toEqual([0x07]);
  });

  it('refuses a read whose answer would not fit the PDU', async () => {
    await start();
    const c = await client(0x0102, 240);
    await expect(c.readItems([anyItem(0x84, 1, 0, 200), anyItem(0x84, 1, 200, 200)])).rejects.toThrow(/error class 0x85/);
    expect((await c.readArea(0x84, 1, 0, 2)).length).toBe(2);
  });

  it('refuses writes when read only, and reads still work', async () => {
    await start({ readOnly: true });
    db1()[0] = 9;
    const c = await client();
    await expect(c.writeArea(0x84, 1, 0, Buffer.from([1]))).rejects.toThrow(/access to the object not allowed \(0x03\)/);
    expect(db1()[0]).toBe(9);
    expect([...(await c.readArea(0x84, 1, 0, 1))]).toEqual([9]);
  });

  it('tells what a client wrote, after it is in memory', async () => {
    await start();
    const writes: Array<RemoteWrite & { value: number }> = [];
    server.on('write', (w: RemoteWrite) => writes.push({ ...w, value: db1()[w.start] }));
    const c = await client();
    await c.writeArea(0x84, 1, 4, Buffer.from([0x55, 0x66]));
    expect(writes).toEqual([{ client: expect.stringMatching(/^127\.0\.0\.1:\d+$/), area: 0x84, dbNumber: 1, start: 4, length: 2, value: 0x55 }]);
  });

  it('turns away clients that are not on the allowed list', async () => {
    await start({ allowedClients: ['10.1.2.3'] });
    const rejected: string[] = [];
    server.on('clientRejected', (name: string, reason: string) => rejected.push(`${name}: ${reason}`));
    await expect(client()).rejects.toBeTruthy();
    expect(rejected).toEqual([expect.stringMatching(/^127\.0\.0\.1:\d+: 127\.0\.0\.1 is not one of the allowed clients$/)]);
    await server.close();
    await start({ allowedClients: ['::ffff:127.0.0.1'] });
    await expect(client()).resolves.toBeTruthy();
  });

  it('turns away a client past the most it takes', async () => {
    await start({ maxClients: 1 });
    await client();
    await expect(client()).rejects.toBeTruthy();
  });

  it('lists its clients and forgets one that goes', async () => {
    await start();
    const c = await client();
    expect(server.clients()).toEqual([expect.stringMatching(/^127\.0\.0\.1:\d+$/)]);
    const gone = new Promise((resolve) => server.once('clientDisconnected', resolve));
    c.close();
    await gone;
    expect(server.clients()).toEqual([]);
  });

  it('answers a job it does not offer with "function not implemented"', async () => {
    await start();
    const c = await raw();
    await c.handshake();
    c.send(dt(pdu(0x01, 7, Buffer.from([0x28, 0, 0, 0, 0, 0, 0, 0xfd, 0, 0, 0]))));
    const [answer] = await c.frameCount(1);
    const s7 = s7Of(answer);
    expect([s7[1], s7.readUInt16BE(4), s7[10], s7[11]]).toEqual([0x02, 7, 0x81, 0x04]);
  });

  it('answers user data (an SZL read) with "not available"', async () => {
    await start();
    const c = await raw();
    await c.handshake();
    c.send(dt(pdu(0x07, 8, Buffer.from([0x00, 0x01, 0x12, 0x04, 0x11, 0x44, 0x01, 0x00]), Buffer.from([0xff, 0x09, 0x00, 0x04, 0x04, 0x24, 0x00, 0x00]))));
    const [answer] = await c.frameCount(1);
    const s7 = s7Of(answer);
    expect([s7[1], s7.readUInt16BE(4)]).toEqual([0x07, 8]);
    const params = s7.subarray(10, 10 + s7.readUInt16BE(6));
    expect([...params]).toEqual([0x00, 0x01, 0x12, 0x08, 0x12, 0x84, 0x01, 0x00, 0x00, 0x00, 0xd4, 0x01]);
    expect(s7[10 + params.length]).toBe(0x0a);
  });

  it('drops a connection that does not speak S7comm, and keeps serving others', async () => {
    await start();
    const garbage = await raw();
    garbage.sendRaw(Buffer.from('GET / HTTP/1.1\r\n\r\n'));
    await garbage.whenClosed();
    const early = await raw();
    early.send(dt(setup(240))); // data before the connect request
    await early.whenClosed();
    expect((await client()).connected).toBe(true);
  });

  it('closes when the client asks to disconnect', async () => {
    await start();
    const c = await raw();
    await c.handshake();
    c.send(Buffer.from([0x06, 0x80, 0x00, 0x01, 0x00, 0x00, 0x00]));
    await c.whenClosed();
    expect(c.closed).toBe(true);
  });

  it('uses 128-byte data units when the client names no size', async () => {
    await start();
    const c = await raw();
    c.send(cr(0x0100, 0x0102, null));
    const [cc] = await c.frameCount(1);
    expect([...cc.subarray(4 + 7, 4 + 10)]).toEqual([0xc0, 0x01, 0x07]);
  });

  it('refuses to listen twice', async () => {
    await start();
    await expect(server.listen('127.0.0.1', port)).rejects.toThrow(/already listening/);
    expect(server.listening).toBe(true);
  });

  it('treats an IPv4 client of a dual-stack socket as its IPv4 address', () => {
    expect(normalizeAddress('::ffff:192.168.0.10')).toBe('192.168.0.10');
    expect(normalizeAddress(' FE80::1 ')).toBe('fe80::1');
  });
});
