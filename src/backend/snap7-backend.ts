import { IS7Backend } from './s7-backend.interface';
import { S7ConnectionConfig } from '../types/s7-connection';
import { S7BlockInfo, S7BlockList, S7BlockType } from '../types/s7-browse';
import { CpuInfo, DiagnosticEntry, OperatingMode } from '../types/s7-cpu';
import { parseDiagBuffer, SZL_DIAG_BUFFER } from '../core/diag-buffer';
import { RawAreaBackend } from './raw-area-backend';
import { S7Error, S7ErrorCode, describeError, describeRawRequest } from '../utils/error-codes';

const BLOCK_TYPE_MAP: Record<S7BlockType, number> = {
  OB: 0x38,
  DB: 0x41,
  SDB: 0x42,
  FC: 0x43,
  SFC: 0x44,
  FB: 0x45,
  SFB: 0x46,
};

/**
 * snap7 error codes carry the TCP and ISO layer errors in the low 20 bits (e.g. 0x92746 =
 * ISO send error + connection reset). PLC-level errors such as "Address out of range"
 * (0x00900000) leave them clear. snap7's own Connected() stays true after a reset, so this is
 * how we tell a lost link from a bad request.
 */
const LINK_ERROR_MASK = 0x000fffff;

/** Room for the largest block FullUpload can return; node-snap7 hands back only what was uploaded. */
const UPLOAD_BUFFER_SIZE = 1024 * 1024;

/** node-snap7's PlcStatus values */
const CPU_STATUS: Record<number, OperatingMode> = { 0x08: 'run', 0x04: 'stop' };

/** node-snap7 pads its strings with NULs and spaces */
const clean = (v: unknown): string | undefined => {
  if (typeof v !== 'string') return undefined;
  const text = v.replace(/\0/g, '').trim();
  return text === '' ? undefined : text;
};

export class Snap7Backend extends RawAreaBackend implements IS7Backend {
  private client: any = null; // eslint-disable-line @typescript-eslint/no-explicit-any
  private connected = false;
  protected readonly backendName = 'snap7';

  async connect(config: S7ConnectionConfig): Promise<void> {
    this.readOptions = { int64: config.int64As };
    // snap7 never reconnects on its own; drop the old client before making a new one
    await this.disconnect();

    let snap7: any; // eslint-disable-line @typescript-eslint/no-explicit-any
    try {
      snap7 = require('node-snap7');
    } catch {
      throw new S7Error(
        S7ErrorCode.BACKEND_NOT_AVAILABLE,
        'node-snap7 is not installed. Install it with: npm install node-snap7',
      );
    }

    this.client = new snap7.S7Client();

    // snap7 connects to 102 unless told otherwise; ConnectTo/SetConnectionParams take no port
    if (config.port) {
      this.client.SetParam(this.client.RemotePort, config.port);
    }

    if (config.connectionTimeout) {
      this.client.SetParam(this.client.PingTimeout, config.connectionTimeout);
    }

    await new Promise<void>((resolve, reject) => {
      if (config.localTSAP !== undefined && config.remoteTSAP !== undefined) {
        this.client.SetConnectionParams(
          config.host,
          config.localTSAP,
          config.remoteTSAP,
        );
        this.client.Connect((err: Error | undefined) => {
          if (err) {
            reject(new S7Error(S7ErrorCode.CONNECTION_FAILED, `snap7 connection failed: ${this.describeError(err)}`, err));
          } else {
            this.connected = true;
            resolve();
          }
        });
      } else {
        this.client.ConnectTo(config.host, config.rack, config.slot, (err: Error | undefined) => {
          if (err) {
            reject(new S7Error(S7ErrorCode.CONNECTION_FAILED, `snap7 connection failed: ${this.describeError(err)}`, err));
          } else {
            this.connected = true;
            resolve();
          }
        });
      }
    });

    if (config.password) {
      await new Promise<void>((resolve, reject) => {
        this.client.SetSessionPassword(config.password, (err: Error | undefined) => {
          if (err) {
            reject(new S7Error(S7ErrorCode.CONNECTION_FAILED, `SetSessionPassword failed: ${this.describeError(err)}`, err));
          } else {
            resolve();
          }
        });
      });
    }
  }

  async disconnect(): Promise<void> {
    if (this.client) {
      try {
        try {
          this.client.ClearSessionPassword();
        } catch {
          // ignore clear password errors
        }
        this.client.Disconnect();
      } catch {
        // ignore disconnect errors
      } finally {
        this.connected = false;
        this.client = null;
      }
    }
  }

  isConnected(): boolean {
    return this.connected;
  }

  protected assertConnected(): void {
    if (!this.client || !this.connected) {
      throw new S7Error(S7ErrorCode.DISCONNECTED, 'Not connected');
    }
  }

  /** node-snap7 passes a numeric error code; ErrorText() gives e.g. "CPU : Address out of range". */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private describeError(err: unknown, client: any = this.client): string {
    if (typeof err === 'number' && client) {
      return String(client.ErrorText(err)).trim();
    }
    return describeError(err);
  }

  /**
   * DISCONNECTED (and mark the link down) for TCP/ISO errors, otherwise the given code. `client` is
   * the one the request was sent on: an error from a client a reconnect has since replaced (its
   * socket is gone) says nothing about the current link, so it keeps the given code and leaves the
   * link alone. Otherwise the new connection would be marked down and refuse every request.
   */
  private codeFor(client: unknown, err: unknown, fallback: S7ErrorCode): S7ErrorCode {
    if (client !== this.client) return fallback;
    if (typeof err === 'number' && (err & LINK_ERROR_MASK) !== 0) {
      this.connected = false;
      return S7ErrorCode.DISCONNECTED;
    }
    return fallback;
  }

  /**
   * Runs one node-snap7 call on the current client. A failure becomes an S7Error with `code`, or
   * DISCONNECTED for a lost link (see codeFor), with `label` and snap7's text as the message.
   */
  private call<T>(
    label: string,
    code: S7ErrorCode,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    invoke: (client: any, callback: (err: unknown, result?: T) => void) => void,
  ): Promise<T> {
    if (!this.client || !this.connected) {
      return Promise.reject(new S7Error(S7ErrorCode.DISCONNECTED, 'Not connected'));
    }
    const client = this.client;
    return new Promise<T>((resolve, reject) => {
      invoke(client, (err, result) => {
        if (err) {
          reject(new S7Error(this.codeFor(client, err, code), `${label} failed: ${this.describeError(err, client)}`, err as Error));
        } else {
          resolve(result as T);
        }
      });
    });
  }

  /** Asks the CPU for its run/stop status: a small request that needs no valid address. */
  async ping(): Promise<void> {
    if (!this.client || !this.connected) {
      throw new S7Error(S7ErrorCode.DISCONNECTED, 'Not connected');
    }
    const client = this.client;
    return new Promise<void>((resolve, reject) => {
      client.PlcStatus((err: unknown) => {
        if (err) {
          reject(new S7Error(this.codeFor(client, err, S7ErrorCode.READ_FAILED), `snap7 status check failed: ${this.describeError(err, client)}`));
        } else {
          resolve();
        }
      });
    });
  }

  async readRawArea(area: number, dbNumber: number, start: number, length: number): Promise<Buffer> {
    if (!this.client || !this.connected) {
      throw new S7Error(S7ErrorCode.DISCONNECTED, 'Not connected');
    }

    const client = this.client;
    return new Promise<Buffer>((resolve, reject) => {
      client.ReadArea(area, dbNumber, start, length, 0x02 /* S7WLByte */, (err: Error | undefined, data: Buffer) => {
        if (err) {
          reject(new S7Error(
            this.codeFor(client, err, S7ErrorCode.READ_FAILED),
            `snap7 read failed: ${this.describeError(err, client)} (${describeRawRequest(area, dbNumber, start, length)})`,
            err,
          ));
        } else {
          resolve(data);
        }
      });
    });
  }

  protected async writeRawArea(area: number, dbNumber: number, start: number, length: number, buffer: Buffer): Promise<void> {
    // A STRING or BOOL write reads first, so the link can drop before we get here
    if (!this.client || !this.connected) {
      throw new S7Error(S7ErrorCode.DISCONNECTED, 'Not connected');
    }

    const client = this.client;
    return new Promise<void>((resolve, reject) => {
      client.WriteArea(area, dbNumber, start, length, 0x02, buffer, (err: Error | undefined) => {
        if (err) {
          reject(new S7Error(
            this.codeFor(client, err, S7ErrorCode.WRITE_FAILED),
            `snap7 write failed: ${this.describeError(err, client)} (${describeRawRequest(area, dbNumber, start, length)})`,
            err,
          ));
        } else {
          resolve();
        }
      });
    });
  }

  async listBlocks(): Promise<S7BlockList> {
    return this.call<S7BlockList>('ListBlocks', S7ErrorCode.BROWSE_FAILED, (c, cb) => c.ListBlocks(cb));
  }

  async listBlocksOfType(blockType: S7BlockType): Promise<number[]> {
    const typeCode = BLOCK_TYPE_MAP[blockType];
    return this.call<number[]>('ListBlocksOfType', S7ErrorCode.BROWSE_FAILED, (c, cb) => c.ListBlocksOfType(typeCode, cb));
  }

  async getBlockInfo(blockType: S7BlockType, blockNumber: number): Promise<S7BlockInfo> {
    const typeCode = BLOCK_TYPE_MAP[blockType];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const info = await this.call<any>('GetBlockInfo', S7ErrorCode.BROWSE_FAILED, (c, cb) => c.GetAgBlockInfo(typeCode, blockNumber, cb));
    return {
      blockType,
      blockNumber,
      sizeData: info.MC7Size ?? info.SizeData ?? 0,
      author: info.Author,
      family: info.Family,
      name: info.Header,
      version: info.Version ? `${(info.Version >> 4) & 0xf}.${info.Version & 0xf}` : undefined,
      date: info.CodeDate,
    };
  }

  async plcStart(): Promise<void> {
    await this.call('PlcHotStart', S7ErrorCode.CONTROL_FAILED, (c, cb) => c.PlcHotStart(cb));
  }

  async plcStop(): Promise<void> {
    await this.call('PlcStop', S7ErrorCode.CONTROL_FAILED, (c, cb) => c.PlcStop(cb));
  }

  async plcColdStart(): Promise<void> {
    await this.call('PlcColdStart', S7ErrorCode.CONTROL_FAILED, (c, cb) => c.PlcColdStart(cb));
  }

  async readSZL(id: number, index: number): Promise<Buffer> {
    return this.call<Buffer>('ReadSZL', S7ErrorCode.BROWSE_FAILED, (c, cb) => c.ReadSZL(id, index, cb));
  }

  async getOperatingMode(): Promise<OperatingMode> {
    const status = await this.call<number>('PlcStatus', S7ErrorCode.READ_FAILED, (c, cb) => c.PlcStatus(cb));
    return CPU_STATUS[status] ?? 'unknown';
  }

  /**
   * Order code, firmware, module and serial number, protection and mode. S7-1200 and S7-1500 answer
   * only some of these over PUT/GET; what they refuse is left out. Fails only when nothing could
   * be read, or the link is lost.
   */
  async readCpuInfo(): Promise<CpuInfo> {
    const info: CpuInfo = {};
    const errors: unknown[] = [];
    const attempt = async (read: () => Promise<void>): Promise<void> => {
      try {
        await read();
      } catch (err) {
        if (err instanceof S7Error && err.code === S7ErrorCode.DISCONNECTED) throw err;
        errors.push(err);
      }
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    type Any = any;
    await attempt(async () => {
      const oc = await this.call<Any>('GetOrderCode', S7ErrorCode.READ_FAILED, (c, cb) => c.GetOrderCode(cb));
      info.orderCode = clean(oc?.Code);
      if (oc && oc.V1 !== undefined) info.firmware = `V${oc.V1}.${oc.V2}.${oc.V3}`;
    });
    await attempt(async () => {
      const ci = await this.call<Any>('GetCpuInfo', S7ErrorCode.READ_FAILED, (c, cb) => c.GetCpuInfo(cb));
      info.moduleTypeName = clean(ci?.ModuleTypeName);
      info.moduleName = clean(ci?.ModuleName);
      info.serialNumber = clean(ci?.SerialNumber);
      info.plantName = clean(ci?.ASName);
      info.copyright = clean(ci?.Copyright);
    });
    await attempt(async () => {
      info.protection = await this.call<Record<string, number>>('GetProtection', S7ErrorCode.READ_FAILED, (c, cb) => c.GetProtection(cb));
    });
    await attempt(async () => {
      info.mode = await this.getOperatingMode();
    });
    if (errors.length === 4) throw errors[0];
    // Drop what the CPU didn't fill in
    for (const key of Object.keys(info)) {
      if (info[key] === undefined) delete info[key];
    }
    return info;
  }

  /** node-snap7 reads the clock as the server's local time, like a DT address. */
  async readClock(): Promise<Date> {
    return this.call<Date>('GetPlcDateTime', S7ErrorCode.READ_FAILED, (c, cb) => c.GetPlcDateTime(cb));
  }

  /** node-snap7 sets the clock to `time` in the server's local time. */
  async writeClock(time: Date): Promise<void> {
    await this.call('SetPlcDateTime', S7ErrorCode.WRITE_FAILED, (c, cb) => c.SetPlcDateTime(time, cb));
  }

  async readDiagBuffer(): Promise<DiagnosticEntry[]> {
    const szl = await this.call<Buffer>('Reading the diagnostic buffer', S7ErrorCode.READ_FAILED, (c, cb) => c.ReadSZL(SZL_DIAG_BUFFER, 0, cb));
    return parseDiagBuffer(szl);
  }

  async uploadBlock(blockType: S7BlockType, blockNumber: number): Promise<Buffer> {
    const typeCode = BLOCK_TYPE_MAP[blockType];
    return this.call<Buffer>(
      `Uploading ${blockType}${blockNumber}`,
      S7ErrorCode.READ_FAILED,
      (c, cb) => c.FullUpload(typeCode, blockNumber, UPLOAD_BUFFER_SIZE, cb),
    );
  }
}
