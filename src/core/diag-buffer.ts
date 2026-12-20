import { DiagnosticEntry } from '../types/s7-cpu';
import { readValue } from './data-converter';

/** SZL-ID of the diagnostic buffer. Index 0 returns every entry, newest first. */
export const SZL_DIAG_BUFFER = 0x00a0;

/** Each diagnostic buffer entry: event ID (2 bytes), information (10 bytes), DATE_AND_TIME (8 bytes). */
const ENTRY_LENGTH = 20;

/**
 * Decodes the diagnostic buffer as snap7's ReadSZL returns it: a 4-byte partial list header
 * (record length and count, which snap7 has already turned to host byte order) followed by the
 * records. The count is taken from the data, not the header, so the byte order doesn't matter.
 * The time stamps are the CPU clock, read as the server's local time like a DT address.
 */
export function parseDiagBuffer(szl: Buffer): DiagnosticEntry[] {
  const entries: DiagnosticEntry[] = [];
  for (let at = 4; at + ENTRY_LENGTH <= szl.length; at += ENTRY_LENGTH) {
    const id = szl.readUInt16BE(at);
    entries.push({
      id,
      idHex: `16#${id.toString(16).toUpperCase().padStart(4, '0')}`,
      eventClass: id >> 12,
      time: diagTime(szl, at + 12),
      info: szl.subarray(at + 2, at + 12).toString('hex'),
    });
  }
  return entries;
}

/** A DATE_AND_TIME stamp, or null when it isn't a real date (an empty entry has zeros). */
function diagTime(buffer: Buffer, offset: number): Date | null {
  const month = buffer.readUInt8(offset + 1);
  const day = buffer.readUInt8(offset + 2);
  if (month === 0 || day === 0) return null;
  const time = readValue(buffer, offset, 'DT') as Date;
  return Number.isNaN(time.getTime()) ? null : time;
}
