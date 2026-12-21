import { S7ConnectionConfig } from '../types/s7-connection';
import { S7ReadItem, S7ReadResult, S7WriteItem } from '../types/s7-address';
import { S7BlockInfo, S7BlockList, S7BlockType, TagInfo } from '../types/s7-browse';
import { CpuInfo, DiagnosticEntry, OperatingMode } from '../types/s7-cpu';

/** Interface for S7 PLC communication backends. */
export interface IS7Backend {
  /** Connects to the PLC using the provided configuration. */
  connect(config: S7ConnectionConfig): Promise<void>;
  /** Disconnects from the PLC. */
  disconnect(): Promise<void>;
  /**
   * Returns whether the backend is currently connected. Should turn false as soon as the
   * backend knows the link is gone, not only after disconnect().
   */
  isConnected(): boolean;
  /**
   * Optional cheap round trip used while idle to confirm the PLC still answers. Rejects with a
   * DISCONNECTED S7Error when the link is gone.
   */
  ping?(): Promise<void>;
  /** Reads values for the specified S7 items. */
  read(items: S7ReadItem[]): Promise<S7ReadResult[]>;
  /** Writes values for the specified S7 items. */
  write(items: S7WriteItem[]): Promise<void>;
  /** Reads raw bytes from a PLC memory area. */
  readRawArea(area: number, dbNumber: number, start: number, length: number): Promise<Buffer>;
  /** Lists all blocks on the PLC grouped by type. */
  listBlocks(): Promise<S7BlockList>;
  /** Lists block numbers for a given block type. */
  listBlocksOfType(blockType: S7BlockType): Promise<number[]>;
  /** Returns detailed info for a specific block. */
  getBlockInfo(blockType: S7BlockType, blockNumber: number): Promise<S7BlockInfo>;
  /** Reads System Status List (SZL) data from the PLC. */
  readSZL(id: number, index: number): Promise<Buffer>;
  /** Starts the PLC (hot start). */
  plcStart?(): Promise<void>;
  /** Stops the PLC. */
  plcStop?(): Promise<void>;
  /** Cold starts the PLC. */
  plcColdStart?(): Promise<void>;
  /** Reads the CPU's operating mode. */
  getOperatingMode?(): Promise<OperatingMode>;
  /** Reads the CPU's identity (order code, firmware, module and serial number, ...). */
  readCpuInfo?(): Promise<CpuInfo>;
  /** Reads the PLC clock. */
  readClock?(): Promise<Date>;
  /** Sets the PLC clock. */
  writeClock?(time: Date): Promise<void>;
  /** Reads the CPU's diagnostic buffer, newest entry first. */
  readDiagBuffer?(): Promise<DiagnosticEntry[]>;
  /** Uploads a whole block (header, body and footer), as a backup that can be downloaded again. */
  uploadBlock?(blockType: S7BlockType, blockNumber: number): Promise<Buffer>;
  /** Lists PLC tags by name: those under `parent` (the top level without), with `deep` all below it. */
  browseTags?(parent?: string, deep?: boolean): Promise<TagInfo[]>;
  /** server: calls `listener` after a connected PLC or HMI has written; returns the function that stops it. */
  onRemoteWrite?(listener: () => void): () => void;
}
