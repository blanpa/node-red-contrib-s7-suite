import { IS7Backend } from './s7-backend.interface';
import { RawAreaBackend } from './raw-area-backend';
import { S7ConnectionConfig } from '../types/s7-connection';
import { S7BlockInfo, S7BlockList, S7BlockType } from '../types/s7-browse';
import { FrameLength, TcpLink } from '../core/tcp-link';
import { S7Error, S7ErrorCode, describeRawRequest } from '../utils/error-codes';

/**
 * FETCH/WRITE (the "S5 protocol"), as SIMATIC S5 CPs (CP 1430 TCP), S7 CPs (CP 343-1, CP 443-1,
 * CP 1543-1) and S5 Ethernet gateways offer it: a 16-byte header, then the data, over plain TCP.
 *
 * The CP waits on two connections: one configured FETCH PASSIVE (port), one WRITE PASSIVE
 * (writePort). DBs are addressed in data words (S5 addressing; on an S7 CP untick "S7 addressing
 * mode"), DB numbers go up to 255, counters and timers are one word per cell. Data is big-endian,
 * as in the PLC.
 */

const HEADER = 16;
const OP_WRITE = 0x03;
const OP_WRITE_ACK = 0x04;
const OP_FETCH = 0x05;
const OP_FETCH_ACK = 0x06;

/** ORG IDs by snap7 area code */
const ORG_ID: Record<number, number> = { 0x84: 0x01, 0x83: 0x02, 0x81: 0x03, 0x82: 0x04, 0x1c: 0x06, 0x1d: 0x07 };

/** Bytes per request; well inside what CPs and gateways take (a DB is at most 2048 words anyway) */
const CHUNK = 512;

/** Error numbers in an ack (S7 CPs use 2, 3 and 6; the rest are from the CP 1430) */
const ERRORS: Record<number, string> = {
  0x01: 'wrong type',
  0x02: 'area or block does not exist',
  0x03: 'area or block too small',
  0x04: 'timeout',
  0x05: 'status word error',
  0x06: 'no valid ORG ID',
  0x07: 'no free buffer',
  0x08: 'no free transport connection',
  0x09: 'remote error',
  0x0a: 'connection error',
  0x0b: 'handshake error',
  0x0c: 'trigger error',
  0x0d: 'aborted after reset',
  0x0e: 'job with boot function',
  0x0f: 'job does not exist',
};

/** How an area is counted on the wire: DBs, counters and timers in words, the rest in bytes */
const inWords = (area: number): boolean => area === 0x84 || area === 0x1c || area === 0x1d;
const isCell = (area: number): boolean => area === 0x1c || area === 0x1d;

function header(op: number, area: number, dbNumber: number, start: number, length: number): Buffer {
  const h = Buffer.alloc(HEADER);
  h.write('S5', 0, 'latin1');
  h[2] = 0x10; // header length
  h[3] = 0x01; // ID op-code
  h[4] = 0x03; // op-code length
  h[5] = op;
  h[6] = 0x03; // ORG block
  h[7] = 0x08; // its length
  h[8] = ORG_ID[area];
  h[9] = area === 0x84 ? dbNumber : 0;
  h.writeUInt16BE(start, 10);
  h.writeUInt16BE(length, 12);
  h[14] = 0xff; // empty block
  h[15] = 0x02;
  return h;
}

/** An ack is 16 bytes; a FETCH ack without an error is followed by the data */
function ackLength(expectedOp: number, dataBytes: number): FrameLength {
  return (received) => {
    if (received.length < HEADER) return 0;
    if (received[0] !== 0x53 || received[1] !== 0x35 || received[5] !== expectedOp) {
      throw new S7Error(S7ErrorCode.READ_FAILED, 'Malformed answer: not a FETCH/WRITE acknowledgement');
    }
    return received[8] === 0 ? HEADER + dataBytes : HEADER;
  };
}

export class FetchWriteBackend extends RawAreaBackend implements IS7Backend {
  protected readonly backendName = 'fetchwrite';
  private fetchLink: TcpLink | null = null;
  private writeLink: TcpLink | null = null;
  private requestTimeout = 3000;

  async connect(config: S7ConnectionConfig): Promise<void> {
    await this.disconnect();
    this.readOptions = { int64: config.int64As };
    this.requestTimeout = config.requestTimeout ?? 3000;
    const timeout = config.connectionTimeout ?? 5000;
    const fetch = new TcpLink('FETCH');
    await fetch.connect(config.host, config.port, timeout);
    let write: TcpLink | null = null;
    if (config.writePort) {
      write = new TcpLink('WRITE');
      try {
        await write.connect(config.host, config.writePort, timeout);
      } catch (err) {
        fetch.close();
        throw err;
      }
    }
    this.fetchLink = fetch;
    this.writeLink = write;
  }

  async disconnect(): Promise<void> {
    this.fetchLink?.close();
    this.writeLink?.close();
    this.fetchLink = null;
    this.writeLink = null;
  }

  isConnected(): boolean {
    return this.fetchLink !== null && this.fetchLink.connected && (this.writeLink === null || this.writeLink.connected);
  }

  protected assertConnected(): void {
    if (!this.isConnected()) throw new S7Error(S7ErrorCode.DISCONNECTED, 'Not connected');
  }

  async readRawArea(area: number, dbNumber: number, start: number, length: number): Promise<Buffer> {
    this.assertConnected();
    this.checkArea(area, dbNumber, S7ErrorCode.READ_FAILED);
    if (!inWords(area)) return this.fetchRange(area, dbNumber, start, length);
    // A range in words that covers the bytes asked for; counters and timers are numbered cells
    const firstWord = isCell(area) ? start : Math.floor(start / 2);
    const lastWord = isCell(area) ? start + Math.ceil(length / 2) : Math.ceil((start + length) / 2);
    const words = await this.fetchRange(area, dbNumber, firstWord, lastWord - firstWord);
    const skip = isCell(area) ? 0 : start - firstWord * 2;
    return words.subarray(skip, skip + length);
  }

  protected async writeRawArea(area: number, dbNumber: number, start: number, length: number, buffer: Buffer): Promise<void> {
    this.assertConnected();
    this.checkArea(area, dbNumber, S7ErrorCode.WRITE_FAILED);
    if (!this.writeLink) {
      throw new S7Error(S7ErrorCode.WRITE_FAILED, 'This FETCH/WRITE connection has no Write port, so it can only read');
    }
    const data = buffer.subarray(0, length);
    if (!inWords(area) || isCell(area)) {
      await this.writeRange(area, dbNumber, start, data);
      return;
    }
    // A DB is written in whole words: keep the bytes on either side of an odd start or end
    const firstWord = Math.floor(start / 2);
    const lastWord = Math.ceil((start + length) / 2);
    let words: Buffer;
    if (start % 2 === 0 && length % 2 === 0) {
      words = data;
    } else {
      words = Buffer.from(await this.fetchRange(area, dbNumber, firstWord, lastWord - firstWord));
      data.copy(words, start - firstWord * 2);
    }
    await this.writeRange(area, dbNumber, firstWord, words);
  }

  async listBlocks(): Promise<S7BlockList> {
    throw new S7Error(S7ErrorCode.BROWSE_FAILED, 'FETCH/WRITE has no block listing.');
  }

  async listBlocksOfType(_blockType: S7BlockType): Promise<number[]> {
    throw new S7Error(S7ErrorCode.BROWSE_FAILED, 'FETCH/WRITE has no block listing.');
  }

  async getBlockInfo(_blockType: S7BlockType, _blockNumber: number): Promise<S7BlockInfo> {
    throw new S7Error(S7ErrorCode.BROWSE_FAILED, 'FETCH/WRITE has no block info.');
  }

  async readSZL(_id: number, _index: number): Promise<Buffer> {
    throw new S7Error(S7ErrorCode.BROWSE_FAILED, 'FETCH/WRITE has no SZL lists.');
  }

  private checkArea(area: number, dbNumber: number, code: S7ErrorCode): void {
    if (ORG_ID[area] === undefined) {
      throw new S7Error(code, `FETCH/WRITE can't reach area 0x${area.toString(16)}`);
    }
    if (area === 0x84 && (dbNumber < 1 || dbNumber > 255)) {
      throw new S7Error(code, `FETCH/WRITE reaches DB1 to DB255, not DB${dbNumber}`);
    }
  }

  /** Fetches `count` units (words or bytes, as the area counts) from `start`, in chunks */
  private async fetchRange(area: number, dbNumber: number, start: number, count: number): Promise<Buffer> {
    const unit = inWords(area) ? 2 : 1;
    // Counters and timers: one cell per request, as S7 CPs require
    const perRequest = isCell(area) ? 1 : CHUNK / unit;
    const parts: Buffer[] = [];
    for (let done = 0; done < count;) {
      const n = Math.min(perRequest, count - done);
      this.checkStart(start + done, S7ErrorCode.READ_FAILED);
      const answer = await this.fetchLink!.request(
        header(OP_FETCH, area, dbNumber, start + done, n), ackLength(OP_FETCH_ACK, n * unit), this.requestTimeout,
      );
      this.checkAck(answer, 'FETCH', area, dbNumber, start + done, n * unit, S7ErrorCode.READ_FAILED);
      parts.push(Buffer.from(answer.subarray(HEADER, HEADER + n * unit)));
      done += n;
    }
    return Buffer.concat(parts);
  }

  /** Writes `data` from `start` (in the area's units), in chunks */
  private async writeRange(area: number, dbNumber: number, start: number, data: Buffer): Promise<void> {
    const unit = inWords(area) ? 2 : 1;
    const perRequest = isCell(area) ? 2 : CHUNK;
    for (let done = 0; done < data.length;) {
      const bytes = data.subarray(done, done + perRequest);
      const at = start + done / unit;
      this.checkStart(at, S7ErrorCode.WRITE_FAILED);
      const answer = await this.writeLink!.request(
        Buffer.concat([header(OP_WRITE, area, dbNumber, at, bytes.length / unit), bytes]),
        ackLength(OP_WRITE_ACK, 0),
        this.requestTimeout,
      );
      this.checkAck(answer, 'WRITE', area, dbNumber, at, bytes.length, S7ErrorCode.WRITE_FAILED);
      done += bytes.length;
    }
  }

  private checkStart(start: number, code: S7ErrorCode): void {
    if (start > 0xffff) throw new S7Error(code, `FETCH/WRITE start address ${start} is past 65535`);
  }

  private checkAck(
    answer: Buffer, op: string, area: number, dbNumber: number, start: number, bytes: number, code: S7ErrorCode,
  ): void {
    const error = answer[8];
    if (error !== 0) {
      const unit = inWords(area) ? (isCell(area) ? 'cell' : 'word') : 'byte';
      throw new S7Error(
        code,
        `${op} failed: ${ERRORS[error] ?? 'error'} (0x${error.toString(16).padStart(2, '0')}) `
        + `(${describeRawRequest(area, dbNumber, start, bytes).replace('offset', `${unit}`)})`,
      );
    }
  }
}
