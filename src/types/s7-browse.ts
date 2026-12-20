export type S7BlockType = 'OB' | 'DB' | 'SDB' | 'FC' | 'SFC' | 'FB' | 'SFB';

export interface S7BlockList {
  OBCount: number;
  DBCount: number;
  SDBCount: number;
  FCCount: number;
  SFCCount: number;
  FBCount: number;
  SFBCount: number;
}

export interface S7BlockInfo {
  blockType: S7BlockType;
  blockNumber: number;
  sizeData: number;
  author?: string;
  family?: string;
  name?: string;
  version?: string;
  date?: string;
}

/** A PLC tag found by browsing (Web API) */
export interface TagInfo {
  /** The name to read and write it by, e.g. "MyDB".motor.speed */
  name: string;
  /** The tag's type as the PLC names it, e.g. Real, Struct, DTL */
  dataType: string;
  /** Whether it has members to browse (a block or structure) */
  hasChildren: boolean;
  readOnly: boolean;
  /** For an array: first index and element count of each dimension */
  array?: Array<{ start: number; count: number }>;
}

export type BrowseScope = 'DB' | 'M' | 'I' | 'Q' | 'C' | 'T';

export interface BrowseOptions {
  scope: BrowseScope[];
  maxDbNumber?: number;
  onProgress?: (progress: BrowseProgress) => void;
}

export interface BrowseProgress {
  phase: string;
  current: number;
  total: number;
  percent: number;
}

export interface BrowseResult {
  cpuInfo?: Record<string, unknown>;
  blocks: S7BlockInfo[];
  areas: AreaInfo[];
  addresses?: Array<{ address: string; type: string; value: unknown }>;
  /** The PLC's tags by name, from a backend that has them (Web API) */
  tags?: TagInfo[];
}

export interface AreaInfo {
  area: string;
  size: number;
}
