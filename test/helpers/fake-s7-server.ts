import { AddressInfo, createServer, Server, Socket } from 'net';

/**
 * A minimal S7comm server for tests: accepts the COTP connect, agrees a PDU size, and answers
 * ReadVar/WriteVar for S7ANY items from in-memory areas. Other item syntaxes (NCK) go to
 * `onOtherItem`. Every request is recorded.
 */
export class FakeS7Server {
  private server: Server;
  private sockets: Socket[] = [];
  port = 0;
  /** key "area:db" (area as number, db 0 outside DBs) */
  memory = new Map<string, Buffer>();
  pduSize = 480;
  /** TSAP the server accepts; undefined accepts any */
  acceptRemoteTSAP?: number;
  /** Remote TSAPs asked for */
  connectTSAPs: Array<{ local: number; remote: number }> = [];
  /** Each connect request's COTP part, from its length byte */
  connectRequests: Buffer[] = [];
  /** Each S7comm job's parameter block */
  jobs: Buffer[] = [];
  /** Answer for an item that isn't S7ANY: return code, transport size, data */
  onOtherItem?: (spec: Buffer) => { returnCode: number; transportSize: number; data: Buffer };
  /** Called for a write item that isn't S7ANY; returns the return code */
  onOtherWrite?: (spec: Buffer, data: Buffer) => number;
  /** When set, the server sends nothing back for jobs */
  silent = false;
  /** Whole answers (S7comm PDUs, e.g. captured from a PLC) for the next ReadVar/WriteVar jobs, in turn */
  recorded: Buffer[] = [];
  /** Each job as sent, the whole S7comm PDU */
  jobPdus: Buffer[] = [];

  constructor() {
    this.server = createServer((socket) => {
      this.sockets.push(socket);
      let received = Buffer.alloc(0);
      socket.on('error', () => undefined);
      socket.on('data', (data) => {
        received = Buffer.concat([received, data]);
        while (received.length >= 4 && received.length >= received.readUInt16BE(2)) {
          const frame = received.subarray(0, received.readUInt16BE(2));
          received = received.subarray(frame.length);
          this.handle(socket, frame);
        }
      });
    });
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.port = (this.server.address() as AddressInfo).port;
  }

  async stop(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  /** Drops every client connection */
  dropClients(): void {
    for (const s of this.sockets) s.destroy();
    this.sockets = [];
  }

  area(area: number, db: number, size: number): Buffer {
    const key = `${area}:${db}`;
    let buf = this.memory.get(key);
    if (!buf) {
      buf = Buffer.alloc(size);
      this.memory.set(key, buf);
    }
    return buf;
  }

  private handle(socket: Socket, frame: Buffer): void {
    const cotpType = frame[5];
    if (cotpType === 0xe0) {
      // Connect request: parameters from byte 11 of the frame
      let local = 0;
      let remote = 0;
      for (let at = 11; at + 2 <= frame.length;) {
        const code = frame[at];
        const len = frame[at + 1];
        if (code === 0xc1) local = frame.readUInt16BE(at + 2);
        if (code === 0xc2) remote = frame.readUInt16BE(at + 2);
        at += 2 + len;
      }
      this.connectTSAPs.push({ local, remote });
      this.connectRequests.push(Buffer.from(frame.subarray(4)));
      if (this.acceptRemoteTSAP !== undefined && remote !== this.acceptRemoteTSAP) {
        // Disconnect request
        socket.write(tpkt(Buffer.from([0x06, 0x80, 0x00, 0x01, 0x00, 0x00, 0x00])));
        return;
      }
      socket.write(tpkt(Buffer.from([0x11, 0xd0, 0x00, 0x01, 0x00, 0x01, 0x00, 0xc0, 0x01, 0x0a,
        0xc1, 0x02, local >> 8, local & 0xff, 0xc2, 0x02, remote >> 8, remote & 0xff])));
      return;
    }
    if (this.silent) return;
    const s7 = frame.subarray(7);
    const ref = s7.readUInt16BE(4);
    const paramLength = s7.readUInt16BE(6);
    const dataLength = s7.readUInt16BE(8);
    const params = s7.subarray(10, 10 + paramLength);
    const data = s7.subarray(10 + paramLength, 10 + paramLength + dataLength);
    this.jobs.push(Buffer.from(params));
    this.jobPdus.push(Buffer.from(s7));
    const fn = params[0];
    const recorded = fn !== 0xf0 ? this.recorded.shift() : undefined;
    if (recorded) {
      const answer = Buffer.from(recorded);
      answer.writeUInt16BE(ref, 4);
      socket.write(tpkt(Buffer.concat([Buffer.from([0x02, 0xf0, 0x80]), answer])));
      return;
    }
    if (fn === 0xf0) {
      const answer = Buffer.from(params);
      answer.writeUInt16BE(Math.min(this.pduSize, params.readUInt16BE(6)), 6);
      socket.write(this.ack(ref, answer, Buffer.alloc(0)));
    } else if (fn === 0x04) {
      socket.write(this.ack(ref, params.subarray(0, 2), this.read(params)));
    } else if (fn === 0x05) {
      socket.write(this.ack(ref, params.subarray(0, 2), this.write(params, data)));
    }
  }

  private items(params: Buffer): Buffer[] {
    const items: Buffer[] = [];
    for (let at = 2, i = 0; i < params[1]; i++) {
      const len = params[at + 1] + 2;
      items.push(params.subarray(at, at + len));
      at += len;
    }
    return items;
  }

  private read(params: Buffer): Buffer {
    const parts: Buffer[] = [];
    const items = this.items(params);
    items.forEach((spec, i) => {
      let answer: { returnCode: number; transportSize: number; data: Buffer };
      if (spec[2] === 0x10) {
        const { area, db, start, length, counted } = any(spec);
        const mem = this.memory.get(`${area}:${db}`);
        answer = !mem || start + length > mem.length
          ? { returnCode: 0x0a, transportSize: 0, data: Buffer.alloc(0) }
          : { returnCode: 0xff, transportSize: counted ? 0x09 : 0x04, data: mem.subarray(start, start + length) };
      } else if (this.onOtherItem) {
        answer = this.onOtherItem(spec);
      } else {
        answer = { returnCode: 0x05, transportSize: 0, data: Buffer.alloc(0) };
      }
      const header = Buffer.alloc(4);
      header[0] = answer.returnCode;
      header[1] = answer.transportSize;
      const inBits = answer.transportSize === 0x04 || answer.transportSize === 0x05;
      header.writeUInt16BE(inBits ? answer.data.length * 8 : answer.data.length, 2);
      parts.push(header, answer.data);
      if (answer.data.length % 2 === 1 && i < items.length - 1) parts.push(Buffer.alloc(1));
    });
    return Buffer.concat(parts);
  }

  private write(params: Buffer, data: Buffer): Buffer {
    const codes: number[] = [];
    let at = 0;
    const items = this.items(params);
    items.forEach((spec) => {
      const ts = data[at + 1];
      let len = data.readUInt16BE(at + 2);
      if (ts === 0x04 || ts === 0x05) len /= 8;
      const value = data.subarray(at + 4, at + 4 + len);
      at += 4 + len + (len % 2);
      if (spec[2] === 0x10) {
        const { area, db, start } = any(spec);
        const mem = this.memory.get(`${area}:${db}`);
        if (!mem || start + value.length > mem.length) {
          codes.push(0x0a);
        } else {
          value.copy(mem, start);
          codes.push(0xff);
        }
      } else {
        codes.push(this.onOtherWrite ? this.onOtherWrite(spec, Buffer.from(value)) : 0x05);
      }
    });
    return Buffer.from(codes);
  }

  private ack(ref: number, params: Buffer, data: Buffer): Buffer {
    const header = Buffer.alloc(12);
    header[0] = 0x32;
    header[1] = 0x03;
    header.writeUInt16BE(ref, 4);
    header.writeUInt16BE(params.length, 6);
    header.writeUInt16BE(data.length, 8);
    return tpkt(Buffer.concat([Buffer.from([0x02, 0xf0, 0x80]), header, params, data]));
  }
}

/** Decodes an S7ANY item into bytes of memory */
function any(spec: Buffer): { area: number; db: number; start: number; length: number; counted: boolean } {
  const area = spec[8];
  const counted = area === 0x1c || area === 0x1d;
  const count = spec.readUInt16BE(4);
  const address = (spec[9] << 16) | spec.readUInt16BE(10);
  return {
    area,
    db: area === 0x84 ? spec.readUInt16BE(6) : 0,
    start: counted ? address * 2 : address >> 3,
    length: counted ? count * 2 : count,
    counted,
  };
}

function tpkt(payload: Buffer): Buffer {
  const header = Buffer.from([0x03, 0x00, 0x00, 0x00]);
  header.writeUInt16BE(payload.length + 4, 2);
  return Buffer.concat([header, payload]);
}
