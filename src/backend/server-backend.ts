import { IS7Backend } from './s7-backend.interface';
import { RawAreaBackend } from './raw-area-backend';
import { S7ConnectionConfig, S7ServerSettings } from '../types/s7-connection';
import { S7BlockInfo, S7BlockList, S7BlockType } from '../types/s7-browse';
import { S7Memory, SERVER_AREA_DEFAULTS } from '../core/s7-memory';
import { S7commServer } from '../core/s7comm-server';
import { S7Error, S7ErrorCode } from '../utils/error-codes';

/** A PLC or HMI that connected, went, or was turned away (with the reason) */
export type ClientEvent = { type: 'connected' | 'disconnected'; client: string } | { type: 'rejected'; client: string; reason: string };

const DEFAULT_SETTINGS: S7ServerSettings = {
  dbs: [{ number: 1, size: 1024 }], ...SERVER_AREA_DEFAULTS, readOnly: false, allowedClients: [],
};

/**
 * Node-RED as a PLC: an S7comm server on `host:port` (102 is the port PLCs and HMIs connect to)
 * whose memory the flow reads and writes with the usual nodes, and other PLCs (PUT/GET), HMIs and
 * SCADA systems over the network. "Connected" means listening. The memory starts zeroed and is kept
 * while the server restarts, not across a deploy or a restart of Node-RED.
 */
export class S7ServerBackend extends RawAreaBackend implements IS7Backend {
  protected readonly backendName = 'server';
  private memory: S7Memory | null = null;
  private server: S7commServer | null = null;
  private readonly writeListeners = new Set<(_: void) => void>();
  private readonly clientListeners = new Set<(event: ClientEvent) => void>();

  async connect(config: S7ConnectionConfig): Promise<void> {
    await this.disconnect();
    this.readOptions = { int64: config.int64As };
    const settings = config.server ?? DEFAULT_SETTINGS;
    this.memory ??= new S7Memory(settings);
    const server = new S7commServer({ memory: this.memory, readOnly: settings.readOnly, allowedClients: settings.allowedClients });
    // A listener that fails must not cost the PLC its connection: the server drops a client whose
    // request throws
    const each = <T>(listeners: Set<(arg: T) => void>, arg: T): void => {
      for (const listener of listeners) {
        try {
          listener(arg);
        } catch {
          // the listener's own business
        }
      }
    };
    server.on('write', () => each(this.writeListeners, undefined));
    const tell = (event: ClientEvent): void => each(this.clientListeners, event);
    server.on('clientConnected', (client: string) => tell({ type: 'connected', client }));
    server.on('clientDisconnected', (client: string) => tell({ type: 'disconnected', client }));
    server.on('clientRejected', (client: string, reason: string) => tell({ type: 'rejected', client, reason }));
    const host = config.host || '0.0.0.0';
    const port = config.port || 102;
    try {
      await server.listen(host, port);
    } catch (err) {
      throw new S7Error(S7ErrorCode.CONNECTION_FAILED, listenError(err as NodeJS.ErrnoException, host, port), err as Error);
    }
    this.server = server;
  }

  async disconnect(): Promise<void> {
    const server = this.server;
    this.server = null;
    await server?.close();
  }

  isConnected(): boolean {
    return this.server?.listening ?? false;
  }

  protected assertConnected(): void {
    if (!this.server || !this.memory) {
      throw new S7Error(S7ErrorCode.DISCONNECTED, 'The S7 server is not running');
    }
  }

  async readRawArea(area: number, dbNumber: number, start: number, length: number): Promise<Buffer> {
    this.assertConnected();
    const location = this.memory!.locate(area, dbNumber, start, length);
    if ('returnCode' in location) throw new S7Error(S7ErrorCode.READ_FAILED, location.message);
    return Buffer.from(location.buffer.subarray(location.offset, location.offset + length));
  }

  protected async writeRawArea(area: number, dbNumber: number, start: number, length: number, buffer: Buffer): Promise<void> {
    this.assertConnected();
    const location = this.memory!.locate(area, dbNumber, start, length);
    if ('returnCode' in location) throw new S7Error(S7ErrorCode.WRITE_FAILED, location.message);
    buffer.copy(location.buffer, location.offset, 0, length);
  }

  /** The PLCs and HMIs connected, as "address:port" */
  listClients(): string[] {
    return this.server?.clients() ?? [];
  }

  /** Calls `listener` after a connected PLC or HMI has written; returns the function that stops it */
  onRemoteWrite(listener: () => void): () => void {
    this.writeListeners.add(listener);
    return () => {
      this.writeListeners.delete(listener);
    };
  }

  /** Calls `listener` when a PLC or HMI connects, goes or is turned away; returns the function that stops it */
  onClientEvent(listener: (event: ClientEvent) => void): () => void {
    this.clientListeners.add(listener);
    return () => {
      this.clientListeners.delete(listener);
    };
  }

  async listBlocks(): Promise<S7BlockList> {
    this.assertConnected();
    return { OBCount: 0, DBCount: this.memory!.dbNumbers().length, SDBCount: 0, FCCount: 0, SFCCount: 0, FBCount: 0, SFBCount: 0 };
  }

  async listBlocksOfType(blockType: S7BlockType): Promise<number[]> {
    this.assertConnected();
    return blockType === 'DB' ? this.memory!.dbNumbers() : [];
  }

  async getBlockInfo(blockType: S7BlockType, blockNumber: number): Promise<S7BlockInfo> {
    this.assertConnected();
    const size = blockType === 'DB' ? this.memory!.dbSize(blockNumber) : undefined;
    if (size === undefined) {
      throw new S7Error(S7ErrorCode.BROWSE_FAILED, `${blockType}${blockNumber} does not exist on this server`);
    }
    return { blockType, blockNumber, sizeData: size, name: `DB${blockNumber}` };
  }

  async readSZL(_id: number, _index: number): Promise<Buffer> {
    throw new S7Error(S7ErrorCode.BROWSE_FAILED, 'The server backend has no SZL lists.');
  }
}

function listenError(err: NodeJS.ErrnoException, host: string, port: number): string {
  if (err.code === 'EACCES' && port < 1024) {
    return `Not allowed to listen on port ${port}: ports below 1024 need root rights on Linux. `
      + 'Allow it with "sudo setcap cap_net_bind_service=+ep $(which node)", '
      + 'or listen on a port such as 1102 and forward 102 to it (e.g. docker -p 102:1102 or an iptables redirect).';
  }
  if (err.code === 'EADDRINUSE') {
    return `Port ${port} on ${host} is already in use (another S7 server, or a second config node with the same port)`;
  }
  if (err.code === 'EADDRNOTAVAIL') {
    return `${host} is not an address of this machine; use 0.0.0.0 to listen on all of them`;
  }
  return `Cannot listen on ${host}:${port}: ${err.message}`;
}
