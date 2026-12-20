import { IS7Backend } from './s7-backend.interface';
import { RawAreaBackend } from './raw-area-backend';
import { S7ConnectionConfig } from '../types/s7-connection';
import { S7ReadItem, S7ReadResult, S7WriteItem } from '../types/s7-address';
import { S7BlockInfo, S7BlockList, S7BlockType } from '../types/s7-browse';
import { describeReturnCode, S7commClient } from '../core/s7comm-client';
import { decodeNck, encodeNck, formatNck, nckItem, nckValueSize, parseNck } from '../core/nck';
import { S7Error, S7ErrorCode } from '../utils/error-codes';

/** S7comm reads at most this many items in one request */
const MAX_ITEMS_PER_REQUEST = 20;

/** A variable every NCK has, read to check the link while idle */
const PING_VARIABLE = parseNck('/Nck/State/numAlarms')!;

/**
 * SINUMERIK 840D sl / 840D powerline / 828D: NC variables (area NCK) over our own S7comm client,
 * since nodes7 and snap7 can't send their request items. Memory areas (DB, M, I, Q) work too, for
 * a connection to the PLC part.
 *
 * The NCK is its own S7comm partner: on an 840D sl it is rack 0, slot 4 (the PLC is slot 2), on
 * an 840D powerline behind an MPI gateway slot 3, on an 828D local TSAP 0x0400 and remote 0x0D04.
 */
export class SinumerikBackend extends RawAreaBackend implements IS7Backend {
  protected readonly backendName = 'sinumerik';
  private client: S7commClient | null = null;

  async connect(config: S7ConnectionConfig): Promise<void> {
    await this.disconnect();
    this.readOptions = { int64: config.int64As };
    const byTsap = config.localTSAP !== undefined && config.remoteTSAP !== undefined;
    const client = new S7commClient('SINUMERIK');
    await client.connect({
      host: config.host,
      port: config.port || 102,
      // As snap7 does for rack and slot: a PG connection, 0x01 in the high byte
      localTSAP: byTsap ? config.localTSAP! : 0x0100,
      remoteTSAP: byTsap ? config.remoteTSAP! : 0x0100 | ((config.rack * 0x20 + config.slot) & 0xff),
      connectTimeout: config.connectionTimeout ?? 5000,
      requestTimeout: config.requestTimeout ?? 3000,
    });
    this.client = client;
  }

  async disconnect(): Promise<void> {
    this.client?.close();
    this.client = null;
  }

  isConnected(): boolean {
    return this.client !== null && this.client.connected;
  }

  protected assertConnected(): void {
    if (!this.client || !this.client.connected) {
      throw new S7Error(S7ErrorCode.DISCONNECTED, 'Not connected');
    }
  }

  /** Reads the NCK's alarm count: a link that is gone fails with DISCONNECTED */
  async ping(): Promise<void> {
    this.assertConnected();
    await this.client!.readItems([nckItem(PING_VARIABLE.nck!)]);
  }

  async read(items: S7ReadItem[]): Promise<S7ReadResult[]> {
    this.assertConnected();
    const results: S7ReadResult[] = new Array(items.length);

    const memory = items.map((item, i) => ({ item, i })).filter(({ item }) => item.address.area !== 'NCK');
    const memoryResults = await super.read(memory.map(({ item }) => item));
    memory.forEach(({ i }, k) => { results[i] = memoryResults[k]; });

    const nck = items.map((item, i) => ({ item, i })).filter(({ item }) => item.address.area === 'NCK');
    for (const batch of this.batches(nck.map(({ item }) => item))) {
      const answers = await this.client!.readItems(batch.map((item) => nckItem(item.address.nck!)));
      batch.forEach((item, k) => {
        const index = nck.find(({ item: it }) => it === item)!.i;
        results[index] = this.toResult(item, answers[k]);
      });
    }
    return results;
  }

  async write(items: S7WriteItem[]): Promise<void> {
    this.assertConnected();
    // In order, one at a time, so a later item can't be overtaken by an earlier one
    for (const item of items) {
      if (item.address.area !== 'NCK') {
        await super.write([item]);
        continue;
      }
      const data = encodeNck(item.address, item.value);
      const [code] = await this.client!.writeItems([{ spec: nckItem(item.address.nck!), transportSize: 0x09, data }]);
      if (code !== 0xff) {
        throw new S7Error(S7ErrorCode.WRITE_FAILED, `Writing ${formatNck(item.address)} failed: ${describeReturnCode(code)}`);
      }
    }
  }

  async readRawArea(area: number, dbNumber: number, start: number, length: number): Promise<Buffer> {
    this.assertConnected();
    return this.client!.readArea(area, dbNumber, start, length);
  }

  protected async writeRawArea(area: number, dbNumber: number, start: number, _length: number, buffer: Buffer): Promise<void> {
    this.assertConnected();
    await this.client!.writeArea(area, dbNumber, start, buffer);
  }

  async listBlocks(): Promise<S7BlockList> {
    throw new S7Error(S7ErrorCode.BROWSE_FAILED, 'The sinumerik backend does not list blocks.');
  }

  async listBlocksOfType(_blockType: S7BlockType): Promise<number[]> {
    throw new S7Error(S7ErrorCode.BROWSE_FAILED, 'The sinumerik backend does not list blocks.');
  }

  async getBlockInfo(_blockType: S7BlockType, _blockNumber: number): Promise<S7BlockInfo> {
    throw new S7Error(S7ErrorCode.BROWSE_FAILED, 'The sinumerik backend does not read block info.');
  }

  async readSZL(_id: number, _index: number): Promise<Buffer> {
    throw new S7Error(S7ErrorCode.BROWSE_FAILED, 'The sinumerik backend does not read SZL lists.');
  }

  private toResult(item: S7ReadItem, answer: { returnCode: number; data: Buffer }): S7ReadResult {
    const base = { name: item.name, address: item.address, timestamp: Date.now() };
    if (answer.returnCode !== 0xff) {
      return { ...base, value: null, quality: 'bad', error: `${formatNck(item.address)}: ${describeReturnCode(answer.returnCode)}` };
    }
    try {
      return { ...base, value: decodeNck(item.address, answer.data, this.readOptions), quality: 'good' };
    } catch (err) {
      return { ...base, value: null, quality: 'bad', error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** Splits NCK reads into requests that fit the PDU, request and answer alike */
  private batches(items: S7ReadItem[]): S7ReadItem[][] {
    const pdu = this.client!.pduSize;
    const batches: S7ReadItem[][] = [];
    let batch: S7ReadItem[] = [];
    let request = 12; // S7 header + function + item count
    let answer = 14; // S7 ack header + function + item count
    for (const item of items) {
      const size = nckValueSize(item.address) * (item.address.arrayLength ?? 1);
      const itemAnswer = 4 + size + (size % 2);
      if (batch.length > 0 && (batch.length >= MAX_ITEMS_PER_REQUEST || request + 10 > pdu || answer + itemAnswer > pdu)) {
        batches.push(batch);
        batch = [];
        request = 12;
        answer = 14;
      }
      batch.push(item);
      request += 10;
      answer += itemAnswer;
    }
    if (batch.length > 0) batches.push(batch);
    return batches;
  }
}
