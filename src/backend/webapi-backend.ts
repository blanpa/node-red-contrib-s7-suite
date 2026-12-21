import { IS7Backend } from './s7-backend.interface';
import { S7ConnectionConfig } from '../types/s7-connection';
import { S7ReadItem, S7ReadResult, S7WriteItem } from '../types/s7-address';
import { S7BlockInfo, S7BlockList, S7BlockType, TagInfo } from '../types/s7-browse';
import { DiagnosticEntry, OperatingMode } from '../types/s7-cpu';
import { describeRpcError, RpcCall, RpcResult, WebApiClient } from '../core/webapi-client';
import { S7Error, S7ErrorCode } from '../utils/error-codes';

/** Calls per request: well under the 64 KB request limit of older firmware */
const CALLS_PER_REQUEST = 50;

/** Above this, browse() stops descending, so a huge program can't stall the queue */
const MAX_BROWSE_TAGS = 5000;

interface BrowseEntry {
  name: string;
  datatype?: string;
  has_children?: boolean;
  read_only?: boolean;
  array_dimensions?: Array<{ start_index: number; count: number }>;
}

const SIMPLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

interface DiagBufferResult {
  entries?: Array<{
    timestamp?: string; status?: string; event?: { textlist_id?: number; text_id?: number };
    short_text?: string; long_text?: string; help_text?: string;
  }>;
  /** Entries in the buffer; without `count` the CPU sends 50 of them */
  count_current?: number;
  /** "invalid" when the project has no texts in the language asked for */
  language?: string;
}

/**
 * The S7-1500 (FW V2.8 and later) and S7-1200 G2 Web API: JSON-RPC over HTTPS. It reads and writes
 * PLC tags by name, optimized blocks included, which S7comm (PUT/GET) can't reach. The tags must
 * be "Accessible from HMI/OPC UA/Web API" (and their DB "accessible from Web server"), and the user
 * needs the rights for what it does (read tags, write tags, change the operating mode, ...) in the
 * CPU's user management.
 *
 * Values come as the Web API gives them: 64-bit integers as decimal strings, DATE_AND_TIME and
 * S5TIME as objects. DTL and structures are refused whole; their members are read one by one.
 */
export class WebApiBackend implements IS7Backend {
  private client: WebApiClient | null = null;
  private lost = false;
  /** The language of the diagnostic texts: English, unless the project has no English texts */
  private textLanguage = 'en-US';

  async connect(config: S7ConnectionConfig): Promise<void> {
    await this.disconnect();
    const client = new WebApiClient({
      host: config.host,
      port: config.port || 443,
      user: config.user || 'Anonymous',
      password: config.password ?? '',
      fingerprint: config.tlsFingerprint || undefined,
      connectTimeout: config.connectionTimeout ?? 5000,
      requestTimeout: config.requestTimeout ?? 3000,
    });
    try {
      await client.login();
    } catch (err) {
      await client.close();
      throw err;
    }
    this.client = client;
    this.lost = false;
  }

  async disconnect(): Promise<void> {
    const client = this.client;
    this.client = null;
    await client?.close();
  }

  isConnected(): boolean {
    return this.client !== null && !this.lost;
  }

  async ping(): Promise<void> {
    await this.rpc([{ method: 'Api.Ping' }]);
  }

  async read(items: S7ReadItem[]): Promise<S7ReadResult[]> {
    const results: S7ReadResult[] = new Array(items.length);
    const tags: Array<{ item: S7ReadItem; index: number }> = [];
    items.forEach((item, index) => {
      if (item.address.area === 'SYM') {
        tags.push({ item, index });
      } else {
        results[index] = {
          name: item.name, address: item.address, value: null, quality: 'bad', timestamp: Date.now(),
          error: notATag(item.address.symbol ?? item.name),
        };
      }
    });

    for (let i = 0; i < tags.length; i += CALLS_PER_REQUEST) {
      const batch = tags.slice(i, i + CALLS_PER_REQUEST);
      const answers = await this.rpc(batch.map(({ item }) => ({
        method: 'PlcProgram.Read', params: { var: item.address.symbol!, mode: 'simple' },
      })));
      batch.forEach(({ item, index }, k) => {
        const answer = answers[k];
        const base = { name: item.name, address: item.address, timestamp: Date.now() };
        results[index] = answer.error
          ? { ...base, value: null, quality: 'bad', error: `${item.address.symbol}: ${describeRpcError(answer.error)}` }
          : { ...base, value: unwrap(answer.result), quality: 'good' };
      });
    }
    return results;
  }

  async write(items: S7WriteItem[]): Promise<void> {
    for (const item of items) {
      if (item.address.area !== 'SYM') {
        throw new S7Error(S7ErrorCode.WRITE_FAILED, notATag(item.name));
      }
    }
    for (let i = 0; i < items.length; i += CALLS_PER_REQUEST) {
      const batch = items.slice(i, i + CALLS_PER_REQUEST);
      const answers = await this.rpc(batch.map((item) => ({
        method: 'PlcProgram.Write', params: { var: item.address.symbol!, value: toJson(item.value), mode: 'simple' },
      })));
      const failed = batch
        .map((item, k) => ({ item, error: answers[k].error }))
        .filter(({ error }) => error);
      if (failed.length > 0) {
        throw new S7Error(
          S7ErrorCode.WRITE_FAILED,
          `Writing failed: ${failed.map(({ item, error }) => `${item.address.symbol}: ${describeRpcError(error!)}`).join('; ')}`,
        );
      }
    }
  }

  async readRawArea(): Promise<Buffer> {
    throw new S7Error(S7ErrorCode.READ_FAILED, 'The Web API reads PLC tags by name, not memory areas by address');
  }

  async listBlocks(): Promise<S7BlockList> {
    throw new S7Error(S7ErrorCode.BROWSE_FAILED, 'The Web API does not list blocks; browse its tags instead.');
  }

  async listBlocksOfType(_blockType: S7BlockType): Promise<number[]> {
    throw new S7Error(S7ErrorCode.BROWSE_FAILED, 'The Web API does not list blocks; browse its tags instead.');
  }

  async getBlockInfo(_blockType: S7BlockType, _blockNumber: number): Promise<S7BlockInfo> {
    throw new S7Error(S7ErrorCode.BROWSE_FAILED, 'The Web API does not read block info.');
  }

  async readSZL(_id: number, _index: number): Promise<Buffer> {
    throw new S7Error(S7ErrorCode.BROWSE_FAILED, 'The Web API does not read SZL lists.');
  }

  async plcStart(): Promise<void> {
    await this.one({ method: 'Plc.RequestChangeOperatingMode', params: { mode: 'run' } }, S7ErrorCode.WRITE_FAILED);
  }

  async plcStop(): Promise<void> {
    await this.one({ method: 'Plc.RequestChangeOperatingMode', params: { mode: 'stop' } }, S7ErrorCode.WRITE_FAILED);
  }

  async getOperatingMode(): Promise<OperatingMode> {
    const mode = await this.one({ method: 'Plc.ReadOperatingMode' }, S7ErrorCode.READ_FAILED);
    return typeof mode === 'string' ? mode.toLowerCase() : 'unknown';
  }

  async readClock(): Promise<Date> {
    const result = await this.one({ method: 'Plc.ReadSystemTime' }, S7ErrorCode.READ_FAILED) as { timestamp?: string };
    const time = new Date(String(result?.timestamp));
    if (Number.isNaN(time.getTime())) {
      throw new S7Error(S7ErrorCode.READ_FAILED, `Plc.ReadSystemTime returned no valid time: ${JSON.stringify(result)}`);
    }
    return time;
  }

  async writeClock(time: Date): Promise<void> {
    await this.one({ method: 'Plc.SetSystemTime', params: { timestamp: time.toISOString() } }, S7ErrorCode.WRITE_FAILED);
  }

  async readDiagBuffer(): Promise<DiagnosticEntry[]> {
    let result = await this.diagBuffer();
    if (result.language === 'invalid') {
      // The texts came as placeholders ("#253, 17"): ask in a language of the project
      const language = await this.projectLanguage();
      if (language) {
        this.textLanguage = language;
        result = await this.diagBuffer();
      }
    }
    // Without a count the CPU sends 50 entries
    if ((result.count_current ?? 0) > (result.entries?.length ?? 0)) result = await this.diagBuffer(result.count_current);
    return (result.entries ?? []).map((e) => {
      const time = e.timestamp ? new Date(e.timestamp) : null;
      return {
        time: time && !Number.isNaN(time.getTime()) ? time : null,
        text: e.short_text,
        longText: e.long_text || undefined,
        helpText: e.help_text || undefined,
        status: e.status,
        textlistId: e.event?.textlist_id,
        textId: e.event?.text_id,
      };
    });
  }

  private async diagBuffer(count?: number): Promise<DiagBufferResult> {
    const params = { language: this.textLanguage, ...(count !== undefined && { count }) };
    return (await this.one({ method: 'DiagnosticBuffer.Browse', params }, S7ErrorCode.READ_FAILED) ?? {}) as DiagBufferResult;
  }

  /** The project's active text language (Project.ReadLanguages), if the CPU tells */
  private async projectLanguage(): Promise<string | undefined> {
    try {
      const result = await this.one({ method: 'Project.ReadLanguages' }, S7ErrorCode.READ_FAILED) as {
        languages?: Array<{ language?: string; active?: boolean }>;
      };
      const languages = result?.languages ?? [];
      return (languages.find((l) => l.active) ?? languages[0])?.language;
    } catch (err) {
      if (err instanceof S7Error && err.code === S7ErrorCode.READ_FAILED) return undefined;
      throw err;
    }
  }

  /**
   * The PLC's tags: the blocks and tags at the top with no parent, else the parent's members, and
   * with `deep` their members too (at most 5000 in all). Each has the name to read it by. A member
   * the CPU won't browse (some technology object tags) is listed without its members.
   */
  async browseTags(parent?: string, deep = false): Promise<TagInfo[]> {
    const tags: TagInfo[] = [];
    const visit = async (path: string | undefined): Promise<void> => {
      const entries = await this.one({
        method: 'PlcProgram.Browse', params: { mode: 'children', ...(path !== undefined && { var: path }) },
      }, S7ErrorCode.BROWSE_FAILED) as BrowseEntry[];
      for (const entry of entries ?? []) {
        if (tags.length >= MAX_BROWSE_TAGS) return;
        const name = tagPath(path, entry.name);
        const dims = entry.array_dimensions;
        tags.push({
          name,
          dataType: entry.datatype ?? '',
          hasChildren: entry.has_children === true,
          readOnly: entry.read_only === true,
          ...(dims && dims.length > 0 && { array: dims.map((d) => ({ start: d.start_index, count: d.count })) }),
        });
        // An array's members are its elements: read the array whole instead
        if (deep && entry.has_children && !(dims && dims.length > 0)) {
          await visit(name).catch((err: unknown) => {
            if (!(err instanceof S7Error && err.code === S7ErrorCode.BROWSE_FAILED)) throw err;
          });
        }
      }
    };
    await visit(parent);
    return tags;
  }

  /** Sends calls; a broken link marks the backend disconnected, so the connection is rebuilt */
  private async rpc(calls: RpcCall[]): Promise<RpcResult[]> {
    if (!this.client || this.lost) throw new S7Error(S7ErrorCode.DISCONNECTED, 'Not connected');
    try {
      return await this.client.call(calls);
    } catch (err) {
      if (err instanceof S7Error && (err.code === S7ErrorCode.DISCONNECTED || err.code === S7ErrorCode.CONNECTION_FAILED)) {
        this.lost = true;
        throw new S7Error(S7ErrorCode.DISCONNECTED, err.message, err);
      }
      throw err;
    }
  }

  private async one(call: RpcCall, code: S7ErrorCode): Promise<unknown> {
    const [answer] = await this.rpc([call]);
    if (answer.error) throw new S7Error(code, `${call.method} failed: ${describeRpcError(answer.error)}`);
    return answer.result;
  }
}

function notATag(what: string): string {
  return `The Web API reads and writes PLC tags by name (e.g. "MyDB".value), not addresses like ${what}`;
}

/** Some firmware answers PlcProgram.Read with { value }, the rest with the value itself */
function unwrap(result: unknown): unknown {
  if (result !== null && typeof result === 'object' && !Array.isArray(result)) {
    const keys = Object.keys(result);
    if (keys.length === 1 && keys[0] === 'value') return (result as { value: unknown }).value;
  }
  return result;
}

/** 64-bit integers go as decimal strings, so no digit is lost on the way */
function toJson(value: unknown): unknown {
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) return value.map(toJson);
  return value;
}

/** A member's name to read it by: "DB".member, quoted where the name needs it */
function tagPath(parent: string | undefined, name: string): string {
  if (parent === undefined) return `"${name}"`;
  return SIMPLE_NAME.test(name) ? `${parent}.${name}` : `${parent}."${name}"`;
}
