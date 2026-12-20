import { S7Address, S7AreaType, S7DataType } from '../types';
import { S7Error, S7ErrorCode } from '../utils/error-codes';
import { formatNck, parseNck } from './nck';

const NODES7_REGEX =
  /^(DB)(\d+),(BOOL|X|BYTE|WORD|DWORD|INT|DINT|REAL|LREAL|CHAR|STRING|USINT|UINT|UDINT|LINT|ULINT|DATE|TIME|TIME_OF_DAY|DATE_AND_TIME|DTLZ|DTL|DTZ|DT|S5TIME|KG|WSTRING)(\d+)(?:\.(\d+))?(?:\.(\d+))?$/i;

const IEC_REGEX =
  /^(DB)(\d+)\.(DBX|DBB|DBW|DBD)(\d+)(?:\.(\d))?$/i;

const AREA_REGEX =
  /^([MIQCT])(X|B|W|D)?(\d+)(?:\.(\d+))?(?:\.(\d+))?$/i;

const IEC_TYPE_MAP: Record<string, S7DataType> = {
  DBX: 'BOOL',
  DBB: 'BYTE',
  DBW: 'WORD',
  DBD: 'DWORD',
};

const AREA_SIZE_TYPE_MAP: Record<string, S7DataType> = {
  X: 'BOOL',
  B: 'BYTE',
  W: 'WORD',
  D: 'DWORD',
};

// A PLC tag by name, as the Web API takes it: "MyDB".Static_1, "Motor".axis[2]."pos", "MotorSpeed"
const SYMBOL_REGEX = /^"[^"]+"(?:\.(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*)|\[\s*-?\d+(?:\s*,\s*-?\d+)*\s*\])*$/;

const AREA_LETTER_MAP: Record<string, S7AreaType> = {
  M: 'M',
  I: 'I',
  Q: 'Q',
  C: 'C',
  T: 'T',
};

/**
 * Splits a whitespace- or semicolon-delimited string into individual S7 address strings. A PLC
 * tag name in quotes ("My DB".value) and an index in brackets ([u1, 2]) are kept whole.
 */
export function splitAddresses(input: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quoted = false;
  let depth = 0;
  for (const ch of input) {
    if (ch === '"') quoted = !quoted;
    else if (!quoted && ch === '[') depth++;
    else if (!quoted && ch === ']') depth = Math.max(0, depth - 1);
    if (!quoted && depth === 0 && (/\s/.test(ch) || ch === ';')) {
      if (current) tokens.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  if (current) tokens.push(current);

  // A nodes7 address written with a space after its comma ("DB1, REAL0") is one address
  const partial = (t: string): boolean => /^DB\d+,/i.test(t) && !/^DB\d+,\w+\d+/i.test(t);
  const results: string[] = [];
  for (const token of tokens) {
    const last = results.length - 1;
    if (last >= 0 && partial(results[last]) && results[last].endsWith(',')) {
      results[last] += token;
    } else if (last >= 0 && partial(results[last]) && !partial(token) && !/^DB\d+[,.]/i.test(token)) {
      results[last] += token;
    } else {
      results.push(token);
    }
  }
  // An unfinished "DB1," at the end is passed on without its comma, to be reported by the parser
  return results.map((r) => r.replace(/^(DB\d+),$/i, '$1'));
}

/**
 * Parses an S7 address string into a structured S7Address object.
 * Supports nodes7-style (DB1,REAL0), IEC-style (DB1.DBD0), and area-style (MW4, I0.1), a PLC tag
 * by name ("MyDB".value, for the Web API backend) and a SINUMERIK NC variable
 * (/Channel/State/actParts or NCK:C1/SMA/2/1:LREAL, for the sinumerik backend).
 * @throws S7Error with INVALID_ADDRESS code for unparsable or invalid addresses
 */
export function parseAddress(input: string): S7Address {
  const trimmed = input.trim();

  if (trimmed.startsWith('"')) {
    if (!SYMBOL_REGEX.test(trimmed)) {
      throw new S7Error(S7ErrorCode.INVALID_ADDRESS, `Cannot parse PLC tag name: ${trimmed} (e.g. "MyDB".value or "MotorSpeed")`);
    }
    return { area: 'SYM', dbNumber: 0, dataType: 'VARIANT', offset: 0, bitOffset: 0, symbol: trimmed };
  }
  const nck = parseNck(trimmed);
  if (nck) return nck;

  let result = tryParseNodes7Style(trimmed);
  if (!result) result = tryParseIECStyle(trimmed);
  if (!result) result = tryParseAreaStyle(trimmed);

  if (!result) {
    throw new S7Error(S7ErrorCode.INVALID_ADDRESS, `Cannot parse address: "${input}"`);
  }

  validateAddress(result, input);
  return result;
}

function validateAddress(addr: S7Address, raw: string): void {
  if (addr.offset < 0) {
    throw new S7Error(S7ErrorCode.INVALID_ADDRESS, `Negative offset in address: "${raw}"`);
  }
  if (addr.area === 'DB' && addr.dbNumber < 1) {
    throw new S7Error(S7ErrorCode.INVALID_ADDRESS, `DB number must be >= 1 in address: "${raw}"`);
  }
  if (addr.dataType === 'BOOL' && (addr.bitOffset < 0 || addr.bitOffset > 7)) {
    throw new S7Error(S7ErrorCode.INVALID_ADDRESS, `Bit offset must be 0-7 for BOOL in address: "${raw}"`);
  }
  if (addr.arrayLength !== undefined && addr.arrayLength < 1) {
    throw new S7Error(S7ErrorCode.INVALID_ADDRESS, `Array length must be 1 or more in address: "${raw}"`);
  }
  if (addr.stringLength !== undefined) {
    const max = addr.dataType === 'WSTRING' ? 16382 : 254;
    if (addr.stringLength < 1 || addr.stringLength > max) {
      throw new S7Error(S7ErrorCode.INVALID_ADDRESS, `${addr.dataType} length must be 1-${max} in address: "${raw}"`);
    }
  }
}

/**
 * Works out what the numbers after the offset mean. For a bit the first is the bit offset and
 * the second a count of consecutive bits (DB1,X10.3.8). For any other type a single number is
 * the array length, as in nodes7 (DB1,BYTE10.4), and the longer DB1,BYTE10.0.4 form means the same.
 */
function bitAndCount(
  isBit: boolean, first: string | undefined, second: string | undefined, raw: string,
): { bitOffset: number; arrayLength: number | undefined } {
  const a = first !== undefined ? parseInt(first, 10) : undefined;
  const b = second !== undefined ? parseInt(second, 10) : undefined;
  if (isBit) {
    return { bitOffset: a ?? 0, arrayLength: b };
  }
  if (b === undefined) {
    return { bitOffset: 0, arrayLength: a };
  }
  if (a !== 0) {
    throw new S7Error(S7ErrorCode.INVALID_ADDRESS, `Bit offset ${a} is only valid for a BOOL in address: "${raw}"`);
  }
  return { bitOffset: 0, arrayLength: b };
}

function tryParseNodes7Style(input: string): S7Address | null {
  const match = input.match(NODES7_REGEX);
  if (!match) return null;

  const dbNumber = parseInt(match[2], 10);
  const typeToken = match[3].toUpperCase();
  // X is nodes7's own name for a bit (DB1,X0.0)
  const dataType = (typeToken === 'X' ? 'BOOL' : typeToken) as S7DataType;
  const offset = parseInt(match[4], 10);

  // For a string the suffix is its maximum length, as in nodes7: DB1,STRING50.20 is a STRING[20]
  if (dataType === 'STRING' || dataType === 'WSTRING') {
    const lengthText = match[6] ?? match[5];
    const result: S7Address = { area: 'DB', dbNumber, dataType, offset, bitOffset: 0 };
    if (lengthText !== undefined) result.stringLength = parseInt(lengthText, 10);
    return result;
  }

  const { bitOffset, arrayLength } = bitAndCount(dataType === 'BOOL', match[5], match[6], input);

  return {
    area: 'DB',
    dbNumber,
    dataType,
    offset,
    bitOffset,
    arrayLength,
  };
}

function tryParseIECStyle(input: string): S7Address | null {
  const match = input.match(IEC_REGEX);
  if (!match) return null;

  const dbNumber = parseInt(match[2], 10);
  const iecType = match[3].toUpperCase();
  const dataType = IEC_TYPE_MAP[iecType];
  if (!dataType) return null;

  const offset = parseInt(match[4], 10);
  const bitOffset = match[5] !== undefined ? parseInt(match[5], 10) : 0;

  return {
    area: 'DB',
    dbNumber,
    dataType,
    offset,
    bitOffset,
  };
}

function tryParseAreaStyle(input: string): S7Address | null {
  const match = input.match(AREA_REGEX);
  if (!match) return null;

  const areaLetter = match[1].toUpperCase();
  const area = AREA_LETTER_MAP[areaLetter];
  if (!area) return null;

  const sizeLetter = match[2]?.toUpperCase();
  const offset = parseInt(match[3], 10);

  let dataType: S7DataType;
  if (sizeLetter) {
    dataType = AREA_SIZE_TYPE_MAP[sizeLetter] || 'BYTE';
  } else if (match[4] !== undefined) {
    dataType = 'BOOL';
  } else {
    dataType = 'BYTE';
  }

  // S7 counters/timers are 16-bit values; default to WORD when no size letter is given
  if ((area === 'C' || area === 'T') && !sizeLetter && match[4] === undefined) {
    dataType = 'WORD';
  }

  const { bitOffset, arrayLength } = bitAndCount(dataType === 'BOOL', match[4], match[5], input);

  return {
    area,
    dbNumber: 0,
    dataType,
    offset,
    bitOffset,
    arrayLength,
  };
}

/**
 * Why a backend that reads memory areas can't handle an address, or undefined if it can. A tag
 * name or an NC variable needs the backend that speaks its protocol.
 */
export function areaNotSupported(addr: S7Address, backend: string): string | undefined {
  if (addr.area === 'SYM') {
    return `${addr.symbol} is a PLC tag name, which only the Web API backend can read and write (not ${backend})`;
  }
  if (addr.area === 'NCK') {
    return `${formatNck(addr)} is a SINUMERIK NC variable, which only the sinumerik backend can read and write (not ${backend})`;
  }
  return undefined;
}

/** Why a mode that moves raw memory (buffer, bits, struct) can't take an address in this area */
export function rawAreaOnly(area: S7AreaType, mode: string): string {
  if (area === 'SYM' || area === 'NCK') {
    const what = area === 'SYM' ? 'a PLC tag name' : 'an NC variable';
    return `Mode "${mode}" reads and writes PLC memory by address, which ${what} isn't; use mode "single" or "object"`;
  }
  return `Unsupported area: ${area}`;
}

/**
 * Converts a structured S7Address object back into a nodes7-compatible address string. A tag name
 * or an NC variable has no nodes7 form; it is given in its own (the nodes7 backend refuses it).
 */
export function toNodes7Address(addr: S7Address): string {
  if (addr.area === 'SYM') return addr.symbol ?? '';
  if (addr.area === 'NCK') return formatNck(addr);
  if (addr.area === 'DB') {
    // nodes7 only recognises X for a DB bit; it ignores an item typed BOOL
    const typeToken = addr.dataType === 'BOOL' ? 'X' : addr.dataType;
    let result = `DB${addr.dbNumber},${typeToken}${addr.offset}`;
    if (addr.dataType === 'BOOL') {
      result += `.${addr.bitOffset}`;
    }
    if (addr.stringLength !== undefined && (addr.dataType === 'STRING' || addr.dataType === 'WSTRING')) {
      result += `.${addr.stringLength}`;
    }
    if (addr.arrayLength !== undefined) {
      result += `.${addr.arrayLength}`;
    }
    return result;
  }

  const prefix = addr.area;
  if (addr.dataType === 'BOOL') {
    const bit = `${prefix}${addr.offset}.${addr.bitOffset}`;
    return addr.arrayLength !== undefined ? `${bit}.${addr.arrayLength}` : bit;
  }

  const sizeMap: Partial<Record<S7DataType, string>> = {
    BYTE: 'B',
    WORD: 'W',
    DWORD: 'D',
    INT: 'W',
    DINT: 'D',
    REAL: 'D',
    KG: 'D',
  };
  const sizeLetter = sizeMap[addr.dataType] || 'B';
  let result = `${prefix}${sizeLetter}${addr.offset}`;
  if (addr.arrayLength !== undefined) {
    result += `.${addr.arrayLength}`;
  }
  return result;
}
