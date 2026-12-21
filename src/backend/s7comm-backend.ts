import { IS7Backend } from './s7-backend.interface';
import { RawAreaBackend } from './raw-area-backend';
import { S7ConnectionConfig } from '../types/s7-connection';
import { S7BlockInfo, S7BlockList, S7BlockType } from '../types/s7-browse';
import { anyItem, S7commClient } from '../core/s7comm-client';
import { S7Error, S7ErrorCode } from '../utils/error-codes';

/**
 * Reads and writes the memory areas (DB, M, I, Q, C, T) of an S7-300/400/1200/1500 over our own
 * S7comm client, without a native module. Unlike snap7 and nodes7 it can route: with
 * `config.routing` the CPU or CP at `host` passes the connection on to a CPU in another S7 subnet,
 * such as an MPI or PROFIBUS CPU behind it.
 */
export class S7commBackend extends RawAreaBackend implements IS7Backend {
  protected readonly backendName: string = 's7comm';
  /** Labels the connection's errors */
  protected readonly linkName: string = 'S7comm';
  protected client: S7commClient | null = null;

  async connect(config: S7ConnectionConfig): Promise<void> {
    await this.disconnect();
    this.readOptions = { int64: config.int64As };
    const byTsap = config.localTSAP !== undefined && config.remoteTSAP !== undefined;
    const rackSlot = (config.rack * 0x20 + config.slot) & 0xff;
    const client = new S7commClient(this.linkName);
    await client.connect({
      host: config.host,
      port: config.port || 102,
      // As snap7 does for rack and slot: a PG connection, 0x01 in the high byte. Routed, the rack
      // and slot of the CPU we connect to go in the local TSAP, as libnodave sends them.
      localTSAP: byTsap ? config.localTSAP! : config.routing ? 0x0100 | rackSlot : 0x0100,
      remoteTSAP: byTsap ? config.remoteTSAP! : 0x0100 | rackSlot,
      connectTimeout: config.connectionTimeout ?? 5000,
      requestTimeout: config.requestTimeout ?? 3000,
      routing: config.routing,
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

  /** Reads MB0. Any answer, even a refusal, shows the link is up; a lost one fails with DISCONNECTED */
  async ping(): Promise<void> {
    this.assertConnected();
    await this.client!.readItems([anyItem(0x83, 0, 0, 1)]);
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
    throw this.noBrowse('list blocks');
  }

  async listBlocksOfType(_blockType: S7BlockType): Promise<number[]> {
    throw this.noBrowse('list blocks');
  }

  async getBlockInfo(_blockType: S7BlockType, _blockNumber: number): Promise<S7BlockInfo> {
    throw this.noBrowse('read block info');
  }

  async readSZL(_id: number, _index: number): Promise<Buffer> {
    throw this.noBrowse('read SZL lists');
  }

  private noBrowse(what: string): S7Error {
    return new S7Error(S7ErrorCode.BROWSE_FAILED, `The ${this.backendName} backend does not ${what}.`);
  }
}
