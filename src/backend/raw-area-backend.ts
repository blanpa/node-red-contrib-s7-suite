import { S7ReadItem, S7ReadResult, S7WriteItem, AREA_CODE_MAP } from '../types/s7-address';
import { addressByteLength, readAddressValue, ReadOptions, stringWrite, writeAddressValue } from '../core/data-converter';
import { S7Error, S7ErrorCode } from '../utils/error-codes';
import { areaNotSupported } from '../core/address-parser';

/**
 * Reads and writes typed addresses for a backend that moves raw bytes of a memory area (DB, M,
 * I, Q, C, T): snap7, FETCH/WRITE and our own S7comm client. Each item is read as the bytes it
 * covers and converted here, so every such backend treats types, bits and strings the same way.
 */
export abstract class RawAreaBackend {
  protected readOptions: ReadOptions = {};

  /** The backend's name, for messages */
  protected abstract readonly backendName: string;

  /** Reads `length` bytes of an area (snap7 area code, e.g. 0x84 for a DB). */
  abstract readRawArea(area: number, dbNumber: number, start: number, length: number): Promise<Buffer>;

  /** Writes bytes to an area. */
  protected abstract writeRawArea(area: number, dbNumber: number, start: number, length: number, buffer: Buffer): Promise<void>;

  /** Throws a DISCONNECTED S7Error unless a request can be sent. */
  protected abstract assertConnected(): void;

  async read(items: S7ReadItem[]): Promise<S7ReadResult[]> {
    this.assertConnected();

    const results: S7ReadResult[] = [];

    for (const item of items) {
      try {
        const addr = item.address;
        const areaCode = AREA_CODE_MAP[addr.area];
        if (areaCode === undefined) {
          throw new S7Error(S7ErrorCode.READ_FAILED, areaNotSupported(addr, this.backendName) ?? `Unsupported area: ${addr.area}`);
        }
        const buffer = await this.readRawArea(areaCode, addr.dbNumber, addr.offset, addressByteLength(addr));
        const value = readAddressValue(buffer, 0, addr, this.readOptions);

        results.push({
          name: item.name,
          address: addr,
          value,
          quality: 'good',
          timestamp: Date.now(),
        });
      } catch (err) {
        // A lost link fails the whole read so the connection manager can reconnect;
        // anything else is reported against this item only.
        if (err instanceof S7Error && err.code === S7ErrorCode.DISCONNECTED) {
          throw err;
        }
        results.push({
          name: item.name,
          address: item.address,
          value: null,
          quality: 'bad',
          timestamp: Date.now(),
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return results;
  }

  async write(items: S7WriteItem[]): Promise<void> {
    this.assertConnected();

    for (const item of items) {
      const addr = item.address;
      const areaCode = AREA_CODE_MAP[addr.area];
      if (areaCode === undefined) {
        throw new S7Error(S7ErrorCode.WRITE_FAILED, areaNotSupported(addr, this.backendName) ?? `Unsupported area: ${addr.area}`);
      }
      const len = addressByteLength(addr);

      if (addr.dataType === 'BOOL') {
        // Read-modify-write for booleans, so the other bits in those bytes are kept
        const buf = await this.readRawArea(areaCode, addr.dbNumber, addr.offset, len);
        writeAddressValue(buf, 0, addr, item.value);
        await this.writeRawArea(areaCode, addr.dbNumber, addr.offset, len, buf);
      } else if (addr.dataType === 'STRING' || addr.dataType === 'WSTRING') {
        // Size the write from the string's header in the PLC, so nothing past the string is touched
        const header = await this.readRawArea(areaCode, addr.dbNumber, addr.offset, addr.dataType === 'WSTRING' ? 4 : 2);
        const where = `${addr.area === 'DB' ? `DB${addr.dbNumber}` : addr.area} offset ${addr.offset}`;
        const { start, bytes } = stringWrite(addr.dataType, item.value, header, addr.stringLength, where);
        await this.writeRawArea(areaCode, addr.dbNumber, addr.offset + start, bytes.length, bytes);
      } else {
        const buf = Buffer.alloc(len);
        writeAddressValue(buf, 0, addr, item.value);
        await this.writeRawArea(areaCode, addr.dbNumber, addr.offset, len, buf);
      }
    }
  }
}
