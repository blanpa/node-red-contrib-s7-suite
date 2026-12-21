import { Int64Mode, NckAddress, S7Address, S7DataType } from '../types/s7-address';
import { readValue, writeValue } from './data-converter';
import { S7Error, S7ErrorCode } from '../utils/error-codes';

/**
 * SINUMERIK NCK variables over S7comm. A read or write item uses syntax ID 0x82 and addresses a
 * variable by area and unit, module, column and line:
 *
 *   12 08 82 [area << 5 | unit] [column, 2 bytes] [line, 2 bytes] [module] [line count]
 *
 * The NCK answers in little-endian byte order, except the drive areas V and H, which are
 * big-endian. Strings are ASCII, padded with NULs to their declared length, with no S7 header.
 *
 * Sources: the Wireshark S7comm dissector (item layout, areas, module numbers) and public NCK
 * drivers with captures from real controls (byte order, the variables in NAMED_VARIABLES).
 */

const AREA_LETTERS = 'NBCATVHM';

/** Module (block) numbers by name, for the ones in common use; any other can be given as a number */
const MODULES: Record<string, number> = {
  Y: 0x10, FU: 0x12, FA: 0x13, TO: 0x14, RP: 0x15, SE: 0x16, SGUD: 0x17, LUD: 0x18, TC: 0x19, M: 0x1a,
  WAL: 0x1c, DIAG: 0x1e, FE: 0x20, TD: 0x21, TS: 0x22, TG: 0x23, TU: 0x24, TV: 0x26, TM: 0x27, TP: 0x28,
  MGUD: 0x2d, UGUD: 0x2e, PA: 0x35, FB: 0x41, PUD: 0x43, AUXFU: 0x55, SEGA: 0x70, SEMA: 0x71, SSP: 0x72,
  SGA: 0x73, SMA: 0x74, SALAL: 0x75, SALAP: 0x76, SALA: 0x77, SSYNAC: 0x78, SPARPF: 0x79, SPARPP: 0x7a,
  SNCF: 0x7b, SPARP: 0x7d, SINF: 0x7e, S: 0x7f,
};

/** The NC variable types we can read and write, with their size in bytes */
const NCK_TYPES: Partial<Record<S7DataType, number>> = {
  BOOL: 1, BYTE: 1, WORD: 2, INT: 2, DWORD: 4, DINT: 4, REAL: 4, LREAL: 8, LINT: 8, ULINT: 8, STRING: 0,
};

interface NamedVariable {
  area: number;
  module: number;
  column: number;
  dataType: S7DataType;
  stringLength?: number;
}

const v = (area: string, module: number, column: number, dataType: S7DataType, stringLength?: number): NamedVariable =>
  ({ area: AREA_LETTERS.indexOf(area), module, column, dataType, stringLength });

/**
 * NC variables that can be given by their Siemens name (as in the NC variable lists and the
 * NC-Var-Selector). Others are given as NCK:area/module/column/line:type. Keys are lower case.
 */
const NAMED_VARIABLES: Record<string, NamedVariable> = {
  '/Bag/State/opMode': v('B', 0x7f, 0x0003, 'WORD'),
  '/Channel/State/chanStatus': v('C', 0x7f, 0x000b, 'WORD'),
  '/Channel/State/progStatus': v('C', 0x7f, 0x000d, 'WORD'),
  '/Channel/State/feedRateIpoOvr': v('C', 0x7f, 0x0003, 'LREAL'),
  '/Channel/State/rapFeedRateOvr': v('C', 0x7f, 0x0004, 'LREAL'),
  '/Channel/State/actTNumber': v('C', 0x7f, 0x0017, 'WORD'),
  '/Channel/State/reqParts': v('C', 0x7f, 0x0077, 'LREAL'),
  '/Channel/State/totalParts': v('C', 0x7f, 0x0078, 'LREAL'),
  '/Channel/State/actParts': v('C', 0x7f, 0x0079, 'LREAL'),
  '/Channel/State/actProgNetTime': v('C', 0x7f, 0x0129, 'LREAL'),
  '/Channel/Spindle/actSpeed': v('C', 0x72, 0x0002, 'LREAL'),
  '/Channel/Spindle/speedOvr': v('C', 0x72, 0x0004, 'LREAL'),
  '/Channel/Spindle/turnState': v('C', 0x72, 0x0009, 'WORD'),
  '/Channel/ProgramInfo/progName': v('C', 0x7d, 0x0003, 'STRING', 32),
  '/Channel/ProgramPointer/progName': v('C', 0x7a, 0x0005, 'STRING', 32),
  '/Channel/ProgramInfo/msg': v('C', 0x7d, 0x0001, 'STRING', 128),
  '/Channel/ProgramInfo/workPandProgName': v('C', 0x7d, 0x0010, 'STRING', 160),
  '/Channel/ProgramInfo/selectedWorkPProg': v('C', 0x7d, 0x0023, 'STRING', 160),
  '/Channel/Configuration/numMachAxes': v('C', 0x10, 0x0003, 'WORD'),
  '/Nck/State/numAlarms': v('N', 0x7f, 0x0007, 'WORD'),
  '/Nck/Configuration/nckType': v('N', 0x10, 0x001f, 'WORD'),
  '/Nck/Configuration/nckVersion': v('N', 0x10, 0x0020, 'LREAL'),
};

/** The names parseNck understands, as Siemens writes them, for the editor and the docs */
export const NCK_VARIABLE_NAMES = Object.keys(NAMED_VARIABLES);

/** Names are matched without regard to case */
const BY_LOWER_CASE_NAME = new Map(Object.entries(NAMED_VARIABLES).map(([name, variable]) => [name.toLowerCase(), variable]));

// NCK:C1/SMA/2/1:LREAL, NCK:C1/0x74/0x2/1-3:LREAL, NCK:N/M/18040/1:STRING32
const RAW_FORM = /^NCK:([NBCATVHM])(\d*)\/([A-Z]+|0x[0-9A-F]+|\d+)\/(0x[0-9A-F]+|\d+)\/(\d+)(?:-(\d+))?:([A-Z]+?)(\d*)$/i;
// /Channel/State/actParts, /Channel/Spindle/actSpeed[u1,2], /Channel/Spindle/actSpeed[2]
const NAMED_FORM = /^(?:NCK:)?(\/[A-Za-z]+(?:\/[A-Za-z]+)+)(?:\[\s*(?:u(\d+)\s*(?:,\s*(\d+))?|(\d+))\s*\])?$/;

const num = (text: string): number => (/^0x/i.test(text) ? parseInt(text, 16) : parseInt(text, 10));

/** Parses an NC variable address, or returns null if the text isn't one. Throws for one that is malformed. */
export function parseNck(text: string): S7Address | null {
  const raw = RAW_FORM.exec(text);
  if (raw) {
    const area = AREA_LETTERS.indexOf(raw[1].toUpperCase());
    const unit = raw[2] === '' ? 1 : parseInt(raw[2], 10);
    const moduleText = raw[3].toUpperCase();
    const module = /^(0X[0-9A-F]+|\d+)$/.test(moduleText) ? num(raw[3]) : MODULES[moduleText];
    if (module === undefined) {
      throw invalid(text, `unknown module ${raw[3]} (give it as a number, e.g. 0x74)`);
    }
    const column = num(raw[4]);
    const line = parseInt(raw[5], 10);
    const lastLine = raw[6] !== undefined ? parseInt(raw[6], 10) : line;
    const dataType = raw[7].toUpperCase() as S7DataType;
    const stringLength = raw[8] !== '' ? parseInt(raw[8], 10) : undefined;
    return build(text, { area, unit, module, column, line, lineCount: lastLine - line + 1 }, dataType, stringLength);
  }

  const named = NAMED_FORM.exec(text);
  if (named) {
    const variable = BY_LOWER_CASE_NAME.get(named[1].toLowerCase());
    if (!variable) {
      if (!/^NCK:/i.test(text) && !/^\/(Nck|Bag|Channel|Axis|Tool|Drive|Hmi)\//i.test(text)) return null;
      throw invalid(text, `unknown NC variable ${named[1]}; give it as NCK:area/module/column/line:type, e.g. NCK:C1/SMA/2/1:LREAL`);
    }
    const unit = named[2] !== undefined ? parseInt(named[2], 10) : 1;
    const line = named[3] !== undefined ? parseInt(named[3], 10) : named[4] !== undefined ? parseInt(named[4], 10) : 1;
    return build(text, {
      area: variable.area, unit, module: variable.module, column: variable.column, line, lineCount: 1,
    }, variable.dataType, variable.stringLength);
  }
  return null;
}

function build(text: string, nck: NckAddress, dataType: S7DataType, stringLength?: number): S7Address {
  if (!(dataType in NCK_TYPES)) {
    throw invalid(text, `${dataType} is not an NC variable type (use ${Object.keys(NCK_TYPES).join(', ')})`);
  }
  if (dataType === 'STRING' && !stringLength) throw invalid(text, 'a STRING needs its length, e.g. STRING32');
  if (dataType !== 'STRING' && stringLength !== undefined) throw invalid(text, `only a STRING takes a length`);
  if (nck.unit > 31) throw invalid(text, 'the unit is 0 to 31');
  if (nck.module > 0xff) throw invalid(text, 'the module is 0 to 255');
  if (nck.column > 0xffff) throw invalid(text, 'the column is 0 to 65535');
  if (nck.line < 1 || nck.line > 0xffff) throw invalid(text, 'the line is 1 to 65535');
  if (nck.lineCount < 1 || nck.lineCount > 0xff) throw invalid(text, 'a line range runs forward, at most 255 lines');
  return {
    area: 'NCK',
    dbNumber: 0,
    dataType,
    offset: 0,
    bitOffset: 0,
    ...(nck.lineCount > 1 && { arrayLength: nck.lineCount }),
    ...(stringLength !== undefined && { stringLength }),
    nck,
  };
}

function invalid(text: string, why: string): S7Error {
  return new S7Error(S7ErrorCode.INVALID_ADDRESS, `Invalid NC variable "${text}": ${why}`);
}

/** The address as text, in the raw form, e.g. NCK:C1/SMA/2/1:LREAL */
export function formatNck(addr: S7Address): string {
  const n = addr.nck!;
  const lines = n.lineCount > 1 ? `${n.line}-${n.line + n.lineCount - 1}` : `${n.line}`;
  const module = Object.keys(MODULES).find((k) => MODULES[k] === n.module) ?? `0x${n.module.toString(16)}`;
  return `NCK:${AREA_LETTERS[n.area]}${n.unit}/${module}/${n.column}/${lines}:${addr.dataType}${addr.stringLength ?? ''}`;
}

/** The S7comm request item for an NC variable */
export function nckItem(n: NckAddress): Buffer {
  const item = Buffer.alloc(10);
  item[0] = 0x12;
  item[1] = 0x08;
  item[2] = 0x82;
  item[3] = ((n.area & 0x07) << 5) | (n.unit & 0x1f);
  item.writeUInt16BE(n.column, 4);
  item.writeUInt16BE(n.line, 6);
  item[8] = n.module;
  item[9] = n.lineCount;
  return item;
}

/** Bytes per line of an NC variable */
export function nckValueSize(addr: S7Address): number {
  return addr.dataType === 'STRING' ? addr.stringLength ?? 0 : NCK_TYPES[addr.dataType] ?? 0;
}

/** The drive areas V and H answer big-endian; everything else in the NCK little-endian */
const isBigEndian = (n: NckAddress): boolean => n.area === 5 || n.area === 6;

/** Decodes what the NCK sent for a variable: one value, or an array for a line range. */
export function decodeNck(addr: S7Address, data: Buffer, options: { int64?: Int64Mode } = {}): unknown {
  const size = nckValueSize(addr);
  const count = addr.arrayLength ?? 1;
  // A single string may come shorter than its declared length; a line range must be complete
  const shortString = addr.dataType === 'STRING' && count === 1;
  if (data.length < size * count && !shortString) {
    throw new S7Error(S7ErrorCode.READ_FAILED, `The NCK sent ${data.length} bytes for ${formatNck(addr)}, which needs ${size * count}`);
  }
  const values: unknown[] = [];
  for (let i = 0; i < count; i++) {
    const bytes = data.subarray(i * size, (i + 1) * size);
    if (addr.dataType === 'STRING') {
      const end = bytes.indexOf(0);
      values.push(bytes.toString('latin1', 0, end === -1 ? bytes.length : end));
    } else {
      // data-converter reads big-endian
      const big = isBigEndian(addr.nck!) ? bytes : Buffer.from(bytes).reverse();
      values.push(readValue(big, 0, addr.dataType, 0, options));
    }
  }
  return addr.arrayLength === undefined ? values[0] : values;
}

/** Encodes a value (an array of them for a line range) as the NCK expects it. */
export function encodeNck(addr: S7Address, value: unknown): Buffer {
  const size = nckValueSize(addr);
  const count = addr.arrayLength ?? 1;
  let values: unknown[];
  if (addr.arrayLength === undefined) {
    values = [value];
  } else {
    if (!Array.isArray(value) || value.length !== count) {
      throw new S7Error(S7ErrorCode.WRITE_FAILED, `${formatNck(addr)} needs an array of ${count} values`);
    }
    values = value;
  }
  const out = Buffer.alloc(size * count);
  values.forEach((v, i) => {
    const at = i * size;
    if (addr.dataType === 'STRING') {
      const text = String(v);
      if (text.length > size) {
        throw new S7Error(S7ErrorCode.WRITE_FAILED, `"${text}" is longer than the ${size} characters of ${formatNck(addr)}`);
      }
      out.write(text, at, 'latin1');
    } else {
      const big = Buffer.alloc(size);
      writeValue(big, 0, addr.dataType, v, 0);
      (isBigEndian(addr.nck!) ? big : big.reverse()).copy(out, at);
    }
  });
  return out;
}
