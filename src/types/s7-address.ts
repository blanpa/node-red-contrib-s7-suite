export type S7DataType =
  | 'BOOL'
  | 'BYTE'
  | 'WORD'
  | 'DWORD'
  | 'INT'
  | 'DINT'
  | 'REAL'
  | 'LREAL'
  | 'CHAR'
  | 'STRING'
  | 'USINT'
  | 'UINT'
  | 'UDINT'
  | 'LINT'
  | 'ULINT'
  | 'DATE'
  | 'TIME'
  | 'TIME_OF_DAY'
  | 'DATE_AND_TIME'
  | 'DT'
  | 'DTZ'
  | 'DTL'
  | 'DTLZ'
  | 'S5TIME'
  // S5 floating point (4 bytes), for S5 PLCs over FETCH/WRITE
  | 'KG'
  | 'WSTRING'
  // A PLC tag by name (area SYM): its type is whatever the PLC says
  | 'VARIANT';

/**
 * How LINT and ULINT values are returned: a JS number (exact only up to 2^53), a BigInt, or a
 * decimal string. BigInt is exact but can't go through JSON.stringify (MQTT, HTTP, the JSON node).
 */
export type Int64Mode = 'number' | 'bigint' | 'string';

/**
 * DB, M, I, Q, C and T are memory areas. NCK is a SINUMERIK NC variable (sinumerik backend) and
 * SYM a PLC tag by name (Web API backend); neither has an area code.
 */
export type S7AreaType = 'DB' | 'M' | 'I' | 'Q' | 'C' | 'T' | 'NCK' | 'SYM';

/** Snap7 area codes for each S7 memory area */
export const AREA_CODE_MAP: Partial<Record<S7AreaType, number>> = {
  DB: 0x84,
  M: 0x83,
  I: 0x81,
  Q: 0x82,
  C: 0x1c,
  T: 0x1d,
};

/** A SINUMERIK NC variable, as the S7comm item addresses it (see core/nck.ts) */
export interface NckAddress {
  /** 0 N (NCK), 1 B (mode group), 2 C (channel), 3 A (axis), 4 T (tool), 5 V (feed drive), 6 H (main drive), 7 M (MMC) */
  area: number;
  unit: number;
  module: number;
  column: number;
  /** The first line, from 1 */
  line: number;
  lineCount: number;
}

export interface S7Address {
  area: S7AreaType;
  dbNumber: number;
  dataType: S7DataType;
  offset: number;
  bitOffset: number;
  arrayLength?: number;
  stringLength?: number;
  /** area SYM: the tag name, e.g. "Motor".speed */
  symbol?: string;
  /** area NCK: the NC variable */
  nck?: NckAddress;
}

export interface S7StructField {
  name: string;
  type: S7DataType;
  offset: number;
  bit?: number;
  length?: number; // for STRING
}

export interface S7ReadItem {
  name: string;
  address: S7Address;
  nodes7Address?: string;
}

export interface S7WriteItem {
  name: string;
  address: S7Address;
  nodes7Address?: string;
  value: unknown;
}

export interface S7ReadResult {
  name: string;
  address: S7Address;
  value: unknown;
  quality: 'good' | 'bad';
  timestamp: number;
  error?: string;
}
