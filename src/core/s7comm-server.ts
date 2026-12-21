import { EventEmitter } from 'events';
import { createServer, Server, Socket } from 'net';
import {
  RC_ACCESS_DENIED, RC_OK, RC_OUT_OF_RANGE, RC_TYPE_INCONSISTENT, RC_TYPE_NOT_SUPPORTED, S7Memory,
} from './s7-memory';

/**
 * The server side of S7comm (ISO-on-TCP, RFC 1006): Node-RED answers like a PLC, so other PLCs
 * (with PUT and GET), HMIs and SCADA systems read and write its memory. It answers
 * connect requests with any TSAP, the PDU size negotiation, and ReadVar/WriteVar for S7ANY items
 * (and ReadVar for the DBREAD items WinCC sends an S7-400); other jobs and user data (SZL, clock)
 * are refused as a PLC refuses what it doesn't offer.
 */

const S7_PROTOCOL_ID = 0x32;
const ROSCTR_JOB = 0x01;
const ROSCTR_ACK = 0x02;
const ROSCTR_ACK_DATA = 0x03;
const ROSCTR_USERDATA = 0x07;
const FN_SETUP = 0xf0;
const FN_READ = 0x04;
const FN_WRITE = 0x05;

const AREA_DB = 0x84;
const AREA_C = 0x1c;
const AREA_T = 0x1d;

/** Transport size of a BIT item; its address is byte * 8 + bit */
const TS_BIT = 0x01;
/** Bytes per element of the other item transport sizes (BYTE, CHAR, WORD, INT, DWORD, DINT, REAL, DATE, TOD, TIME, S5TIME, DT, COUNTER, TIMER) */
const ELEMENT_SIZE: Record<number, number> = {
  0x02: 1, 0x03: 1, 0x04: 2, 0x05: 2, 0x06: 4, 0x07: 4, 0x08: 4, 0x09: 2, 0x0a: 4, 0x0b: 4, 0x0c: 2, 0x0f: 8, [AREA_C]: 2, [AREA_T]: 2,
};

/** Transport sizes of the data part: BIT, BYTE/WORD/DWORD and INTEGER give their length in bits, REAL and OCTET STRING in bytes */
const DTS_BIT = 0x03;
const DTS_BYTE = 0x04;
const DTS_INTEGER = 0x05;
const DTS_REAL = 0x07;
const DTS_OCTET = 0x09;
/**
 * The data transport size a PLC answers a read item with, by the item's transport size: an S7-300
 * answers REAL with REAL (seen answering WinCC), and so does snap7, which also answers INT and DINT
 * with INTEGER and CHAR with OCTET STRING. Everything else is BYTE/WORD/DWORD.
 */
const ANSWER_SIZE: Record<number, number> = {
  0x03: DTS_OCTET, 0x05: DTS_INTEGER, 0x07: DTS_INTEGER, 0x08: DTS_REAL, [AREA_C]: DTS_OCTET, [AREA_T]: DTS_OCTET,
};

/** Syntax ID of an item that reads several pieces of data blocks at once, as WinCC asks an S7-400 */
const SYNTAX_DBREAD = 0xb0;

/** TPDU size codes: 0x07 is 128 bytes, each one more doubles it; we take up to 1024 */
const TPDU_DEFAULT = 0x07;
const TPDU_MAX = 0x0a;

const MAX_PDU = 960;
const MIN_PDU = 64;
const MAX_PARALLEL_JOBS = 8;

export interface S7commServerOptions {
  memory: S7Memory;
  /** Refuse every write */
  readOnly?: boolean;
  /** The IP addresses that may connect; empty or unset for any */
  allowedClients?: string[];
  /** At most this many connections at a time; the next one is refused */
  maxClients?: number;
}

/** What a client wrote */
export interface RemoteWrite {
  /** "address:port" */
  client: string;
  /** S7comm area code */
  area: number;
  dbNumber: number;
  /** Byte address, or the number of the first counter or timer */
  start: number;
  length: number;
}

interface Session {
  socket: Socket;
  name: string;
  received: Buffer;
  /** Data units of a PDU still waiting for its last one */
  fragments: Buffer[];
  connected: boolean;
  /** Largest data unit the client takes, header included */
  tpduSize: number;
  pduSize: number;
}

/** Where an S7ANY item points: bytes from `start`, or one bit */
type Item = { area: number; dbNumber: number; start: number; length: number; bit?: number; answerSize: number } | { returnCode: number };

/** What a read item gets: its data and the transport size to answer with, or a return code */
type ItemAnswer = { transportSize: number; value: Buffer } | { returnCode: number };

/** A frame that can't be S7comm: the connection is dropped */
class ProtocolError extends Error {}

/**
 * Events: 'clientConnected' (name), 'clientDisconnected' (name), 'clientRejected' (name, reason)
 * and 'write' (RemoteWrite), after a client's write has changed memory.
 */
export class S7commServer extends EventEmitter {
  private server: Server | null = null;
  private readonly sessions = new Set<Session>();
  private readonly allowed: Set<string>;

  constructor(private readonly options: S7commServerOptions) {
    super();
    this.allowed = new Set((options.allowedClients ?? []).map(normalizeAddress));
  }

  get listening(): boolean {
    return this.server?.listening ?? false;
  }

  /** The connected clients, as "address:port" */
  clients(): string[] {
    return [...this.sessions].map((s) => s.name);
  }

  listen(host: string, port: number): Promise<void> {
    if (this.server) return Promise.reject(new Error('The server is already listening'));
    const server = createServer((socket) => this.accept(socket));
    this.server = server;
    return new Promise<void>((resolve, reject) => {
      server.once('error', (err) => {
        this.server = null;
        reject(err);
      });
      server.listen(port, host, () => {
        server.removeAllListeners('error');
        // Once listening, an error closes the server: `listening` turns false and the connection
        // manager's health check starts it again
        server.on('error', () => undefined);
        resolve();
      });
    });
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = null;
    for (const session of this.sessions) session.socket.destroy();
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private accept(socket: Socket): void {
    const address = normalizeAddress(socket.remoteAddress ?? '');
    const name = `${address}:${socket.remotePort}`;
    const refuse = (reason: string): void => {
      socket.destroy();
      this.emit('clientRejected', name, reason);
    };
    if (this.allowed.size > 0 && !this.allowed.has(address)) {
      refuse(`${address} is not one of the allowed clients`);
      return;
    }
    if (this.sessions.size >= (this.options.maxClients ?? 32)) {
      refuse(`already ${this.sessions.size} clients connected`);
      return;
    }
    const session: Session = {
      socket, name, received: Buffer.alloc(0), fragments: [], connected: false, tpduSize: 128 << (TPDU_DEFAULT - 7), pduSize: 240,
    };
    this.sessions.add(session);
    socket.setNoDelay(true);
    // PLC connections can sit idle for long; keepalive notices a partner that has gone
    socket.setKeepAlive(true, 30000);
    socket.on('data', (data) => this.onData(session, data));
    socket.on('error', () => undefined);
    socket.on('close', () => {
      this.sessions.delete(session);
      this.emit('clientDisconnected', name);
    });
    this.emit('clientConnected', name);
  }

  private onData(session: Session, data: Buffer): void {
    session.received = session.received.length === 0 ? data : Buffer.concat([session.received, data]);
    try {
      while (session.received.length >= 4) {
        if (session.received[0] !== 0x03) throw new ProtocolError('not a TPKT frame');
        const length = session.received.readUInt16BE(2);
        if (length < 7) throw new ProtocolError('TPKT frame too short');
        if (session.received.length < length) break;
        const frame = session.received.subarray(0, length);
        session.received = session.received.subarray(length);
        this.onFrame(session, frame);
      }
    } catch {
      session.socket.destroy();
    }
  }

  private onFrame(session: Session, frame: Buffer): void {
    const headerLength = frame[4];
    if (5 + headerLength > frame.length) throw new ProtocolError('COTP header longer than its frame');
    switch (frame[5] & 0xf0) {
      case 0xe0: // CR: connect request
        this.confirmConnect(session, frame.subarray(4, 5 + headerLength));
        return;
      case 0xf0: { // DT: data
        if (!session.connected || headerLength < 2) throw new ProtocolError('data before the connect request');
        session.fragments.push(frame.subarray(5 + headerLength));
        if ((frame[6] & 0x80) === 0) {
          if (session.fragments.reduce((n, f) => n + f.length, 0) > 0xffff) throw new ProtocolError('PDU too long');
          return;
        }
        const pdu = Buffer.concat(session.fragments);
        session.fragments = [];
        this.onPdu(session, pdu);
        return;
      }
      case 0x80: // DR: disconnect request
        session.socket.end();
        return;
      default:
        throw new ProtocolError('unexpected COTP type');
    }
  }

  /** Answers a CR with a CC that repeats its TSAPs and agrees a TPDU size */
  private confirmConnect(session: Session, cr: Buffer): void {
    if (cr.length < 7) throw new ProtocolError('connect request too short');
    let tpdu = TPDU_DEFAULT;
    const echoed: Buffer[] = [];
    for (let at = 7; at < cr.length;) {
      if (at + 2 > cr.length || at + 2 + cr[at + 1] > cr.length) throw new ProtocolError('connect request parameter too long');
      const param = cr.subarray(at, at + 2 + cr[at + 1]);
      if (param[0] === 0xc0 && param.length === 3) tpdu = Math.min(Math.max(param[2], TPDU_DEFAULT), TPDU_MAX);
      else echoed.push(param);
      at += param.length;
    }
    const params = Buffer.concat([Buffer.from([0xc0, 0x01, tpdu]), ...echoed]);
    const cc = Buffer.concat([
      Buffer.from([6 + params.length, 0xd0, cr[4], cr[5], 0x00, 0x01, 0x00]),
      params,
    ]);
    session.connected = true;
    session.tpduSize = 128 << (tpdu - 7);
    session.socket.write(tpkt(cc));
  }

  private onPdu(session: Session, pdu: Buffer): void {
    if (pdu.length < 10 || pdu[0] !== S7_PROTOCOL_ID) throw new ProtocolError('not S7comm');
    const rosctr = pdu[1];
    const ref = pdu.readUInt16BE(4);
    const paramLength = pdu.readUInt16BE(6);
    const dataLength = pdu.readUInt16BE(8);
    if (10 + paramLength + dataLength > pdu.length) throw new ProtocolError('S7comm PDU shorter than its header says');
    const params = pdu.subarray(10, 10 + paramLength);
    const data = pdu.subarray(10 + paramLength, 10 + paramLength + dataLength);

    if (rosctr === ROSCTR_USERDATA) {
      this.refuseUserData(session, ref, params);
      return;
    }
    if (rosctr !== ROSCTR_JOB || params.length < 1) return;
    switch (params[0]) {
      case FN_SETUP:
        this.setupCommunication(session, ref, params);
        return;
      case FN_READ:
        this.read(session, ref, params);
        return;
      case FN_WRITE:
        this.write(session, ref, params, data);
        return;
      default:
        // "Function not implemented", as a CPU answers a job it doesn't offer
        this.send(session, header(ROSCTR_ACK, ref, 0, 0, 0x81, 0x04));
    }
  }

  private setupCommunication(session: Session, ref: number, params: Buffer): void {
    if (params.length < 8) throw new ProtocolError('setup communication too short');
    session.pduSize = Math.max(MIN_PDU, Math.min(params.readUInt16BE(6), MAX_PDU));
    const answer = Buffer.alloc(8);
    answer[0] = FN_SETUP;
    answer.writeUInt16BE(Math.max(1, Math.min(params.readUInt16BE(2), MAX_PARALLEL_JOBS)), 2);
    answer.writeUInt16BE(Math.max(1, Math.min(params.readUInt16BE(4), MAX_PARALLEL_JOBS)), 4);
    answer.writeUInt16BE(session.pduSize, 6);
    this.send(session, Buffer.concat([header(ROSCTR_ACK_DATA, ref, answer.length, 0), answer]));
  }

  private read(session: Session, ref: number, params: Buffer): void {
    const parts: Buffer[] = [];
    const specs = itemSpecs(params);
    specs.forEach((spec, i) => {
      const answer = spec[2] === SYNTAX_DBREAD ? this.readDbPieces(spec) : this.readItem(parseItem(spec));
      if ('returnCode' in answer) {
        parts.push(Buffer.from([answer.returnCode, 0x00, 0x00, 0x00]));
        return;
      }
      const { transportSize, value } = answer;
      const head = Buffer.alloc(4);
      head[0] = RC_OK;
      head[1] = transportSize;
      const inBits = transportSize === DTS_BYTE || transportSize === DTS_INTEGER;
      head.writeUInt16BE(transportSize === DTS_BIT ? 1 : inBits ? value.length * 8 : value.length, 2);
      parts.push(head, value);
      if (value.length % 2 === 1 && i < specs.length - 1) parts.push(Buffer.alloc(1));
    });
    const data = Buffer.concat(parts);
    const answerParams = Buffer.from([FN_READ, specs.length]);
    if (12 + answerParams.length + data.length > session.pduSize) {
      // The answer would not fit the PDU size agreed on: the client asked for too much at once
      this.send(session, header(ROSCTR_ACK_DATA, ref, 0, 0, 0x85, 0x00));
      return;
    }
    this.send(session, Buffer.concat([header(ROSCTR_ACK_DATA, ref, answerParams.length, data.length), answerParams, data]));
  }

  private readItem(item: Item): ItemAnswer {
    if ('returnCode' in item) return item;
    const location = this.options.memory.locate(item.area, item.dbNumber, item.start, item.length);
    if ('returnCode' in location) return location;
    const value = item.bit !== undefined
      ? Buffer.from([(location.buffer[location.offset] >> item.bit) & 1])
      : Buffer.from(location.buffer.subarray(location.offset, location.offset + item.length));
    return { transportSize: item.answerSize, value };
  }

  /**
   * A DBREAD item: 0x12, its length, 0xB0, the number of pieces, then per piece the number of bytes
   * (1 byte), the DB (2) and the start byte (2). An S7-400 answers with one OCTET STRING: per piece
   * a return code byte and its bytes, without padding. A piece we can't serve fails the item.
   */
  private readDbPieces(spec: Buffer): ItemAnswer {
    const count = spec[3];
    if (count === undefined || count === 0 || spec.length !== 4 + count * 5 || spec[1] !== spec.length - 2) {
      return { returnCode: RC_OUT_OF_RANGE };
    }
    const parts: Buffer[] = [];
    for (let at = 4; at < spec.length; at += 5) {
      const length = spec[at];
      if (length === 0) return { returnCode: RC_OUT_OF_RANGE };
      const location = this.options.memory.locate(AREA_DB, spec.readUInt16BE(at + 1), spec.readUInt16BE(at + 3), length);
      if ('returnCode' in location) return location;
      parts.push(Buffer.from([RC_OK]), location.buffer.subarray(location.offset, location.offset + length));
    }
    return { transportSize: DTS_OCTET, value: Buffer.concat(parts) };
  }

  private write(session: Session, ref: number, params: Buffer, data: Buffer): void {
    const specs = itemSpecs(params);
    const codes: number[] = [];
    let at = 0;
    specs.forEach((spec, i) => {
      if (at + 4 > data.length) throw new ProtocolError('write data shorter than its items');
      const transportSize = data[at + 1];
      const length = data.readUInt16BE(at + 2);
      const bytes = transportSize === DTS_BIT ? Math.ceil(length / 8)
        : transportSize === DTS_BYTE || transportSize === DTS_INTEGER ? length >> 3
          : length;
      at += 4;
      if (at + bytes > data.length) throw new ProtocolError('write data shorter than its items');
      const value = data.subarray(at, at + bytes);
      at += bytes + (bytes % 2 === 1 && i < specs.length - 1 ? 1 : 0);
      codes.push(this.writeItem(session, parseItem(spec), value));
    });
    const answerParams = Buffer.from([FN_WRITE, specs.length]);
    this.send(session, Buffer.concat([header(ROSCTR_ACK_DATA, ref, answerParams.length, codes.length), answerParams, Buffer.from(codes)]));
  }

  private writeItem(session: Session, item: Item, value: Buffer): number {
    if ('returnCode' in item) return item.returnCode;
    if (this.options.readOnly) return RC_ACCESS_DENIED;
    if (value.length !== (item.bit !== undefined ? 1 : item.length)) return RC_TYPE_INCONSISTENT;
    const location = this.options.memory.locate(item.area, item.dbNumber, item.start, item.length);
    if ('returnCode' in location) return location.returnCode;
    if (item.bit !== undefined) {
      const mask = 1 << item.bit;
      location.buffer[location.offset] = (value[0] & 1) ? location.buffer[location.offset] | mask : location.buffer[location.offset] & ~mask;
    } else {
      value.copy(location.buffer, location.offset);
    }
    const write: RemoteWrite = { client: session.name, area: item.area, dbNumber: item.dbNumber, start: item.start, length: item.length };
    this.emit('write', write);
    return RC_OK;
  }

  /** Answers user data (SZL, clock, block functions, ...) with "not available" */
  private refuseUserData(session: Session, ref: number, params: Buffer): void {
    if (params.length < 8) throw new ProtocolError('user data too short');
    const answerParams = Buffer.from([
      0x00, 0x01, 0x12, 0x08, 0x12, // parameter head, 8 bytes follow, response
      0x80 | (params[5] & 0x0f), // response, same function group
      params[6], params[7], // subfunction, sequence number
      0x00, 0x00, // data unit reference, last data unit
      0xd4, 0x01, // error: not available
    ]);
    const answerData = Buffer.from([0x0a, 0x00, 0x00, 0x00]); // object does not exist, no data
    const head = Buffer.alloc(10);
    head[0] = S7_PROTOCOL_ID;
    head[1] = ROSCTR_USERDATA;
    head.writeUInt16BE(ref, 4);
    head.writeUInt16BE(answerParams.length, 6);
    head.writeUInt16BE(answerData.length, 8);
    this.send(session, Buffer.concat([head, answerParams, answerData]));
  }

  /** Sends a PDU in as many data units as the client's TPDU size needs */
  private send(session: Session, pdu: Buffer): void {
    const chunk = session.tpduSize - 3;
    for (let at = 0; at < pdu.length; at += chunk) {
      const last = at + chunk >= pdu.length;
      session.socket.write(tpkt(Buffer.concat([Buffer.from([0x02, 0xf0, last ? 0x80 : 0x00]), pdu.subarray(at, at + chunk)])));
    }
  }
}

/** The items of a ReadVar or WriteVar request: each its variable specification, length byte and address */
function itemSpecs(params: Buffer): Buffer[] {
  if (params.length < 2) throw new ProtocolError('request without an item count');
  const specs: Buffer[] = [];
  let at = 2;
  for (let i = 0; i < params[1]; i++) {
    if (at + 2 > params.length || at + 2 + params[at + 1] > params.length) throw new ProtocolError('item longer than its request');
    specs.push(params.subarray(at, at + 2 + params[at + 1]));
    at += 2 + params[at + 1];
  }
  return specs;
}

/** Where an S7ANY item points, or the return code for one we can't serve */
function parseItem(spec: Buffer): Item {
  if (spec.length !== 12 || spec[0] !== 0x12 || spec[1] !== 0x0a || spec[2] !== 0x10) return { returnCode: RC_OUT_OF_RANGE };
  const transportSize = spec[3];
  const count = spec.readUInt16BE(4);
  const dbNumber = spec.readUInt16BE(6);
  const area = spec[8];
  const address = (spec[9] << 16) | spec.readUInt16BE(10);
  const counted = area === AREA_C || area === AREA_T;
  if (count === 0) return { returnCode: RC_OUT_OF_RANGE };
  if (transportSize === TS_BIT) {
    if (counted) return { returnCode: RC_TYPE_NOT_SUPPORTED };
    if (count !== 1) return { returnCode: RC_OUT_OF_RANGE };
    return { area, dbNumber, start: address >> 3, length: 1, bit: address & 0x07, answerSize: DTS_BIT };
  }
  const size = ELEMENT_SIZE[transportSize];
  if (size === undefined) return { returnCode: RC_TYPE_NOT_SUPPORTED };
  // Counters and timers are addressed by number, the other areas by bit address of a whole byte
  if (counted) return { area, dbNumber, start: address, length: count * size, answerSize: DTS_OCTET };
  if ((address & 0x07) !== 0) return { returnCode: RC_OUT_OF_RANGE };
  return { area, dbNumber, start: address >> 3, length: count * size, answerSize: ANSWER_SIZE[transportSize] ?? DTS_BYTE };
}

/** The 10-byte header of a job and user data, or 12 bytes with the error class and code of an ack */
function header(rosctr: number, ref: number, paramLength: number, dataLength: number, errorClass = 0, errorCode = 0): Buffer {
  const withError = rosctr === ROSCTR_ACK || rosctr === ROSCTR_ACK_DATA;
  const head = Buffer.alloc(withError ? 12 : 10);
  head[0] = S7_PROTOCOL_ID;
  head[1] = rosctr;
  head.writeUInt16BE(ref, 4);
  head.writeUInt16BE(paramLength, 6);
  head.writeUInt16BE(dataLength, 8);
  if (withError) {
    head[10] = errorClass;
    head[11] = errorCode;
  }
  return head;
}

function tpkt(payload: Buffer): Buffer {
  const head = Buffer.from([0x03, 0x00, 0x00, 0x00]);
  head.writeUInt16BE(payload.length + 4, 2);
  return Buffer.concat([head, payload]);
}

/** "::ffff:192.168.0.10" (an IPv4 client of a dual-stack server) is 192.168.0.10 */
export function normalizeAddress(address: string): string {
  const text = address.trim().toLowerCase();
  return text.startsWith('::ffff:') && text.includes('.') ? text.slice(7) : text;
}
