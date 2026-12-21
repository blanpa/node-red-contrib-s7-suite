import { TcpLink } from './tcp-link';
import { S7Error, S7ErrorCode, describeRawRequest } from '../utils/error-codes';
import { S7Routing } from '../types/s7-connection';

/**
 * A small S7comm client (ISO-on-TCP, RFC 1006) for what nodes7 and snap7 can't send: S7 routing
 * to a CPU in another subnet, and SINUMERIK NCK variables, whose request items use their own
 * address syntax. It also reads and writes the ordinary memory areas.
 *
 * Layers: TPKT (RFC 1006) > COTP (ISO 8073 class 0) > S7comm. One request at a time; the
 * connection manager queues them.
 */

const TPKT_HEADER = 4;
const COTP_DT = Buffer.from([0x02, 0xf0, 0x80]); // length 2, DT, last data unit
const S7_PROTOCOL_ID = 0x32;
const ROSCTR_JOB = 0x01;
const ROSCTR_ACK_DATA = 0x03;
const FN_SETUP = 0xf0;
const FN_READ = 0x04;
const FN_WRITE = 0x05;

/** Item return codes (S7comm "return code" per item) */
const RETURN_CODES: Record<number, string> = {
  0x01: 'hardware fault',
  0x03: 'access to the object not allowed',
  0x05: 'invalid address',
  0x06: 'data type not supported',
  0x07: 'data type inconsistent',
  0x0a: 'object does not exist',
};

/** Transport sizes in a response item; those counted in bits need their length divided by 8 */
const TS_BIT = 0x03;
const TS_BYTE_WORD_DWORD = 0x04;
const TS_INTEGER = 0x05;

export interface S7commOptions {
  host: string;
  port: number;
  /** With routing: the high byte is the connection type, the low byte the rack and slot of the CPU we connect to */
  localTSAP: number;
  /** Not sent with routing: the routing parameters take its place */
  remoteTSAP: number;
  connectTimeout: number;
  requestTimeout: number;
  /** The PDU size to ask for; the PLC may agree to less. */
  pduSize?: number;
  /** Reach a CPU in another S7 subnet through the CPU or CP at `host` */
  routing?: S7Routing;
}

/** One answered read item */
export interface ReadItemResult {
  /** 0xff for success, otherwise an S7comm return code */
  returnCode: number;
  transportSize: number;
  data: Buffer;
}

/** The text for a failed item's return code */
export function describeReturnCode(code: number): string {
  return `${RETURN_CODES[code] ?? 'error'} (0x${code.toString(16).padStart(2, '0')})`;
}

/**
 * The S7ANY item for `length` bytes of an area from `start` (byte address, or the first counter or
 * timer). Counters and timers are counted in elements of two bytes.
 */
export function anyItem(area: number, dbNumber: number, start: number, length: number): Buffer {
  const countedInElements = area === 0x1c || area === 0x1d;
  const item = Buffer.alloc(12);
  item[0] = 0x12; // variable specification
  item[1] = 0x0a; // length of what follows
  item[2] = 0x10; // syntax ID: S7ANY
  item[3] = countedInElements ? area : 0x02; // transport size: counter/timer, else BYTE
  item.writeUInt16BE(countedInElements ? Math.ceil(length / 2) : length, 4);
  item.writeUInt16BE(area === 0x84 ? dbNumber : 0, 6);
  item[8] = area;
  const address = countedInElements ? start : start * 8; // bit address for byte areas
  item[9] = (address >> 16) & 0xff;
  item.writeUInt16BE(address & 0xffff, 10);
  return item;
}

export class S7commClient {
  private readonly link: TcpLink;
  private pduRef = 0;
  /** Negotiated with the PLC on connect */
  pduSize = 240;
  private requestTimeout = 3000;

  constructor(name = 'S7comm') {
    this.link = new TcpLink(name);
  }

  get connected(): boolean {
    return this.link.connected;
  }

  async connect(options: S7commOptions): Promise<void> {
    this.requestTimeout = options.requestTimeout;
    await this.link.connect(options.host, options.port, options.connectTimeout);
    try {
      await this.cotpConnect(options, options.connectTimeout);
      await this.setupCommunication(options.pduSize ?? 960, options.connectTimeout);
    } catch (err) {
      this.link.close();
      if (err instanceof S7Error && err.code !== S7ErrorCode.REQUEST_TIMEOUT) {
        throw new S7Error(S7ErrorCode.CONNECTION_FAILED, err.message, err);
      }
      throw err;
    }
  }

  close(): void {
    this.link.close();
  }

  /**
   * Reads items in one request. Each spec is a complete item (variable specification byte, its
   * length and the address). The caller keeps the request and the answer within the PDU size.
   */
  async readItems(specs: Buffer[]): Promise<ReadItemResult[]> {
    const params = Buffer.concat([Buffer.from([FN_READ, specs.length]), ...specs]);
    const { data } = await this.exchange(params, Buffer.alloc(0));
    const results: ReadItemResult[] = [];
    let at = 0;
    for (let i = 0; i < specs.length; i++) {
      if (at + 4 > data.length) throw this.malformed('read answer is shorter than its items');
      const returnCode = data[at];
      const transportSize = data[at + 1];
      let length = data.readUInt16BE(at + 2);
      if (transportSize === TS_BIT || transportSize === TS_BYTE_WORD_DWORD || transportSize === TS_INTEGER) {
        length = transportSize === TS_BIT ? Math.ceil(length / 8) : length / 8;
      }
      at += 4;
      const value = returnCode === 0xff ? data.subarray(at, at + length) : Buffer.alloc(0);
      if (returnCode === 0xff && value.length < length) throw this.malformed('read answer is shorter than its data');
      results.push({ returnCode, transportSize, data: Buffer.from(value) });
      if (returnCode === 0xff) at += length + (length % 2 === 1 && i < specs.length - 1 ? 1 : 0);
    }
    return results;
  }

  /**
   * Writes items in one request: each spec with the transport size and bytes of its value.
   * Resolves with each item's return code (0xff for success).
   */
  async writeItems(items: Array<{ spec: Buffer; transportSize: number; data: Buffer }>): Promise<number[]> {
    const params = Buffer.concat([Buffer.from([FN_WRITE, items.length]), ...items.map((i) => i.spec)]);
    const parts: Buffer[] = [];
    items.forEach((item, i) => {
      const header = Buffer.alloc(4);
      header[0] = 0x00;
      header[1] = item.transportSize;
      // BYTE/WORD/DWORD and integers give their length in bits, everything else in bytes
      const inBits = item.transportSize === TS_BYTE_WORD_DWORD || item.transportSize === TS_INTEGER;
      header.writeUInt16BE(inBits ? item.data.length * 8 : item.data.length, 2);
      parts.push(header, item.data);
      if (item.data.length % 2 === 1 && i < items.length - 1) parts.push(Buffer.alloc(1));
    });
    const { data } = await this.exchange(params, Buffer.concat(parts));
    if (data.length < items.length) throw this.malformed('write answer is shorter than its items');
    return [...data.subarray(0, items.length)];
  }

  /** Reads `length` bytes of a memory area, in as many requests as the PDU size needs. */
  async readArea(area: number, dbNumber: number, start: number, length: number): Promise<Buffer> {
    const counted = area === 0x1c || area === 0x1d;
    // Answer: 12 header + 2 error + 2 parameters + 4 item header
    const chunk = Math.max(2, (this.pduSize - 20) & ~1);
    const parts: Buffer[] = [];
    for (let done = 0; done < length;) {
      const n = Math.min(chunk, length - done);
      const [result] = await this.readItems([anyItem(area, dbNumber, counted ? start + done / 2 : start + done, n)]);
      if (result.returnCode !== 0xff) {
        throw new S7Error(
          S7ErrorCode.READ_FAILED,
          `Read failed: ${describeReturnCode(result.returnCode)} (${describeRawRequest(area, dbNumber, start + done, n)})`,
        );
      }
      parts.push(result.data.subarray(0, n));
      done += n;
    }
    return Buffer.concat(parts);
  }

  /** Writes bytes to a memory area, in as many requests as the PDU size needs. */
  async writeArea(area: number, dbNumber: number, start: number, data: Buffer): Promise<void> {
    const counted = area === 0x1c || area === 0x1d;
    // Request: 12 header + 2 parameters + 12 item + 4 data header
    const chunk = Math.max(2, (this.pduSize - 30) & ~1);
    for (let done = 0; done < data.length;) {
      const n = Math.min(chunk, data.length - done);
      const [code] = await this.writeItems([{
        spec: anyItem(area, dbNumber, counted ? start + done / 2 : start + done, n),
        transportSize: counted ? 0x09 : TS_BYTE_WORD_DWORD,
        data: data.subarray(done, done + n),
      }]);
      if (code !== 0xff) {
        throw new S7Error(
          S7ErrorCode.WRITE_FAILED,
          `Write failed: ${describeReturnCode(code)} (${describeRawRequest(area, dbNumber, start + done, n)})`,
        );
      }
      done += n;
    }
  }

  private async cotpConnect(options: S7commOptions, timeoutMs: number): Promise<void> {
    const { localTSAP, remoteTSAP, routing } = options;
    const answer = await this.link.request(tpkt(connectRequest(localTSAP, remoteTSAP, routing)), tpktLength, timeoutMs);
    // TPKT, then the COTP header's length and its type: 0xD0 is CC, connect confirm
    if (answer.length < 6 || (answer[5] & 0xf0) !== 0xd0) {
      throw new S7Error(
        S7ErrorCode.CONNECTION_FAILED,
        routing
          ? `The PLC refused the routed connection (check the subnet ID ${formatSubnetId(routing.subnetId)}, `
            + `the target address ${routing.address.join('.')} and its rack ${routing.rack} / slot ${routing.slot}, `
            + 'and that the gateway\'s hardware configuration with both networks is downloaded)'
          : `The PLC refused the connection (check rack/slot or the TSAPs: local 0x${hex4(localTSAP)}, remote 0x${hex4(remoteTSAP)})`,
      );
    }
  }

  private async setupCommunication(pduSize: number, timeoutMs: number): Promise<void> {
    const params = Buffer.alloc(8);
    params[0] = FN_SETUP;
    params.writeUInt16BE(1, 2); // max parallel jobs, calling
    params.writeUInt16BE(1, 4); // max parallel jobs, called
    params.writeUInt16BE(pduSize, 6);
    const { params: answer } = await this.exchange(params, Buffer.alloc(0), timeoutMs);
    if (answer.length < 8 || answer[0] !== FN_SETUP) throw this.malformed('setup communication answer');
    this.pduSize = answer.readUInt16BE(6);
  }

  /** Sends one S7comm job and returns the parameters and data of its ack. */
  private async exchange(params: Buffer, data: Buffer, timeoutMs = this.requestTimeout): Promise<{ params: Buffer; data: Buffer }> {
    const ref = this.pduRef = (this.pduRef + 1) & 0xffff;
    const header = Buffer.alloc(10);
    header[0] = S7_PROTOCOL_ID;
    header[1] = ROSCTR_JOB;
    header.writeUInt16BE(ref, 4);
    header.writeUInt16BE(params.length, 6);
    header.writeUInt16BE(data.length, 8);
    const failure = params[0] === FN_WRITE ? S7ErrorCode.WRITE_FAILED : S7ErrorCode.READ_FAILED;
    if (10 + params.length + data.length > this.pduSize && params[0] !== FN_SETUP) {
      throw new S7Error(failure, `Request of ${10 + params.length + data.length} bytes is larger than the PDU size ${this.pduSize}`);
    }
    const answer = await this.link.request(tpkt(Buffer.concat([COTP_DT, header, params, data])), tpktLength, timeoutMs);

    const s7 = answer.subarray(TPKT_HEADER + 3);
    if (s7.length < 12 || s7[0] !== S7_PROTOCOL_ID) throw this.malformed('not an S7comm answer');
    if (s7[1] !== ROSCTR_ACK_DATA && s7[1] !== 0x02) throw this.malformed(`unexpected message type 0x${s7[1].toString(16)}`);
    const errorClass = s7[10];
    const errorCode = s7[11];
    if (errorClass !== 0 || errorCode !== 0) {
      throw new S7Error(
        failure,
        `The PLC rejected the request: error class 0x${errorClass.toString(16).padStart(2, '0')}, code 0x${errorCode.toString(16).padStart(2, '0')}`,
      );
    }
    const paramLength = s7.readUInt16BE(6);
    const dataLength = s7.readUInt16BE(8);
    const answerParams = s7.subarray(12, 12 + paramLength);
    const answerData = s7.subarray(12 + paramLength, 12 + paramLength + dataLength);
    return { params: answerParams, data: answerData };
  }

  private malformed(what: string): S7Error {
    return new S7Error(S7ErrorCode.READ_FAILED, `Malformed answer from the PLC: ${what}`);
  }
}

/**
 * The COTP connect request (CR). Without routing the TSAPs are two bytes each. With routing both
 * are 28-byte blocks, as libnodave sends them: the source names the connection type and the rack
 * and slot of the CPU we connect to; the destination adds the target's subnet ID and address.
 */
export function connectRequest(localTSAP: number, remoteTSAP: number, routing?: S7Routing): Buffer {
  const header = [
    0xe0, // CR: connect request
    0x00, 0x00, // destination reference
    0x00, 0x01, // source reference
    0x00, // class 0
  ];
  if (!routing) {
    return Buffer.from([
      0x11, // length of the rest of the COTP header
      ...header,
      0xc0, 0x01, 0x0a, // TPDU size 1024
      0xc1, 0x02, (localTSAP >> 8) & 0xff, localTSAP & 0xff,
      0xc2, 0x02, (remoteTSAP >> 8) & 0xff, remoteTSAP & 0xff,
    ]);
  }
  const source = Buffer.alloc(28);
  source[0] = 0x01; // one block
  source[3] = 0x02; // no subnet ID, no address, 2 bytes of connection type and rack/slot
  source[26] = (localTSAP >> 8) & 0xff;
  source[27] = localTSAP & 0xff;
  const destination = Buffer.alloc(28);
  destination[0] = 0x01;
  destination[1] = 0x06; // subnet ID: 6 bytes
  destination[2] = routing.address.length;
  destination[3] = 0x02;
  destination.writeUInt16BE(routing.subnetId[0], 4);
  destination.writeUInt16BE(0, 6); // reserved
  destination.writeUInt16BE(routing.subnetId[1], 8);
  Buffer.from(routing.address).copy(destination, 10); // room for 16 bytes
  destination[26] = 0x01; // PG connection
  destination[27] = ((routing.rack & 0x07) << 5) | (routing.slot & 0x1f);
  const params = Buffer.concat([
    Buffer.from([0xc1, source.length]), source,
    Buffer.from([0xc2, destination.length]), destination,
    Buffer.from([0xc0, 0x01, 0x0a]), // TPDU size 1024
  ]);
  return Buffer.concat([Buffer.from([header.length + params.length, ...header]), params]);
}

/** "0152-0013", as STEP 7 shows an S7 subnet ID */
export function formatSubnetId(id: [number, number]): string {
  return `${hex4(id[0])}-${hex4(id[1])}`.toUpperCase();
}

function tpkt(payload: Buffer): Buffer {
  const header = Buffer.from([0x03, 0x00, 0x00, 0x00]);
  header.writeUInt16BE(payload.length + TPKT_HEADER, 2);
  return Buffer.concat([header, payload]);
}

/** A TPKT frame's length is in its header */
function tpktLength(received: Buffer): number {
  if (received.length < TPKT_HEADER) return 0;
  if (received[0] !== 0x03) throw new S7Error(S7ErrorCode.READ_FAILED, 'Malformed answer from the PLC: not a TPKT frame');
  return received.readUInt16BE(2);
}

function hex4(n: number): string {
  return n.toString(16).padStart(4, '0');
}
