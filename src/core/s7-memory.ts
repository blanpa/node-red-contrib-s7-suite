import { S7ServerSettings } from '../types/s7-connection';

/** S7comm area codes */
const AREA_DB = 0x84;
const AREA_C = 0x1c;
const AREA_T = 0x1d;

/** S7comm item return codes */
export const RC_OK = 0xff;
export const RC_ACCESS_DENIED = 0x03;
export const RC_OUT_OF_RANGE = 0x05;
export const RC_TYPE_NOT_SUPPORTED = 0x06;
export const RC_TYPE_INCONSISTENT = 0x07;
export const RC_NOT_AVAILABLE = 0x0a;

const AREA_NAMES: Record<number, string> = { 0x81: 'I', 0x82: 'Q', 0x83: 'M', [AREA_C]: 'C', [AREA_T]: 'T' };

/** Defaults for areas the memory setting leaves out: bytes of M, I and Q, counters and timers */
export const SERVER_AREA_DEFAULTS = { m: 1024, i: 1024, q: 1024, c: 256, t: 256 };

/** All areas together may not be larger than this, so a typo can't take the memory of Node-RED */
const MAX_TOTAL_BYTES = 16 * 1024 * 1024;

/** Where a request lands in memory, or why it can't */
export type Location = { buffer: Buffer; offset: number } | { returnCode: number; message: string };

/**
 * The memory the server backend offers: data blocks and the areas M, I, Q, C and T. Counters and
 * timers are addressed by number and have two bytes each; the other areas by byte.
 */
export class S7Memory {
  private readonly areas = new Map<number, Buffer>();
  private readonly dbs = new Map<number, Buffer>();

  constructor(settings: Pick<S7ServerSettings, 'dbs' | 'm' | 'i' | 'q' | 'c' | 't'>) {
    for (const { number, size } of settings.dbs) this.dbs.set(number, Buffer.alloc(size));
    const sizes: Array<[number, number]> = [
      [0x83, settings.m], [0x81, settings.i], [0x82, settings.q], [AREA_C, settings.c * 2], [AREA_T, settings.t * 2],
    ];
    for (const [area, size] of sizes) if (size > 0) this.areas.set(area, Buffer.alloc(size));
  }

  /** The data blocks, by number */
  dbNumbers(): number[] {
    return [...this.dbs.keys()].sort((a, b) => a - b);
  }

  dbSize(number: number): number | undefined {
    return this.dbs.get(number)?.length;
  }

  /**
   * Finds `length` bytes from `start`: a byte address, or for counters and timers the number of
   * the first one.
   */
  locate(area: number, dbNumber: number, start: number, length: number): Location {
    const counted = area === AREA_C || area === AREA_T;
    const buffer = area === AREA_DB ? this.dbs.get(dbNumber) : this.areas.get(area);
    if (!buffer) {
      if (area !== AREA_DB) {
        const name = AREA_NAMES[area];
        return {
          returnCode: RC_NOT_AVAILABLE,
          message: name ? `This server has no ${name} area` : `This server has no area 0x${area.toString(16).padStart(2, '0')}`,
        };
      }
      const dbs = this.dbNumbers();
      return {
        returnCode: RC_NOT_AVAILABLE,
        message: `DB${dbNumber} does not exist on this server (${dbs.length > 0 ? `it has ${dbs.map((n) => `DB${n}`).join(', ')}` : 'it has no data blocks'})`,
      };
    }
    const offset = counted ? start * 2 : start;
    if (start < 0 || length < 0 || offset + length > buffer.length) {
      const where = area === AREA_DB ? `DB${dbNumber}` : AREA_NAMES[area];
      return {
        returnCode: RC_OUT_OF_RANGE,
        message: counted
          ? `${where}${start}${length > 2 ? ` to ${where}${start + Math.ceil(length / 2) - 1}` : ''} is out of range: this server has ${buffer.length / 2} ${area === AREA_C ? 'counters' : 'timers'} (${where}0 to ${where}${buffer.length / 2 - 1})`
          : `${length} byte${length === 1 ? '' : 's'} at ${where} offset ${start} is out of range: ${where} has ${buffer.length} bytes on this server`,
      };
    }
    return { buffer, offset };
  }
}

/**
 * Reads the memory setting: data blocks as "DB1:256" (number and size in bytes), and optionally
 * "M:2048", "I:512", "Q:512" (bytes) and "C:64", "T:64" (how many), separated by commas, spaces
 * or new lines. Areas left out get SERVER_AREA_DEFAULTS.
 */
export function parseServerMemory(text: string): { settings: Pick<S7ServerSettings, 'dbs' | 'm' | 'i' | 'q' | 'c' | 't'> } | { error: string } {
  const settings = { dbs: [] as Array<{ number: number; size: number }>, ...SERVER_AREA_DEFAULTS };
  const seen = new Set<string>();
  for (const entry of text.split(/[\s,;]+/).filter((e) => e !== '')) {
    const match = /^(DB\s*(\d+)|[MIQCTEA])\s*[:=]\s*(\d+)$/i.exec(entry);
    if (!match) {
      return { error: `"${entry}" is not a memory entry (expected e.g. DB1:256, M:1024 or C:64)` };
    }
    const size = Number(match[3]);
    if (match[2] !== undefined) {
      const number = Number(match[2]);
      if (number < 1 || number > 65535) return { error: `"${entry}": data blocks are DB1 to DB65535` };
      if (size < 1 || size > 65535) return { error: `"${entry}": a data block has 1 to 65535 bytes` };
      if (seen.has(`DB${number}`)) return { error: `DB${number} is listed twice` };
      seen.add(`DB${number}`);
      settings.dbs.push({ number, size });
      continue;
    }
    // E and A are the German names of I and Q
    const area = ({ E: 'I', A: 'Q' } as Record<string, string>)[match[1].toUpperCase()] ?? match[1].toUpperCase();
    if (seen.has(area)) return { error: `${area} is listed twice` };
    seen.add(area);
    if (size > 65535) return { error: `"${entry}": at most 65535 ${area === 'C' || area === 'T' ? 'of them' : 'bytes'}` };
    settings[area.toLowerCase() as 'm' | 'i' | 'q' | 'c' | 't'] = size;
  }
  const total = settings.dbs.reduce((sum, db) => sum + db.size, 0) + settings.m + settings.i + settings.q + 2 * (settings.c + settings.t);
  if (total > MAX_TOTAL_BYTES) {
    return { error: `${total} bytes in all is more than this server offers (${MAX_TOTAL_BYTES} bytes)` };
  }
  settings.dbs.sort((a, b) => a.number - b.number);
  return { settings };
}
