import { decodeNck, encodeNck, formatNck, nckItem, parseNck, NCK_VARIABLE_NAMES } from '../../../src/core/nck';
import { parseAddress, toNodes7Address } from '../../../src/core/address-parser';
import { S7ErrorCode } from '../../../src/utils/error-codes';

describe('NC variables', () => {
  describe('parseNck', () => {
    it('parses the raw form', () => {
      expect(parseNck('NCK:C1/SMA/2/1:LREAL')).toEqual({
        area: 'NCK', dbNumber: 0, dataType: 'LREAL', offset: 0, bitOffset: 0,
        nck: { area: 2, unit: 1, module: 0x74, column: 2, line: 1, lineCount: 1 },
      });
    });

    it('takes a module and column as numbers, a line range and a string length', () => {
      expect(parseNck('nck:c2/0x74/0x0A/1-3:lreal')).toMatchObject({
        dataType: 'LREAL', arrayLength: 3,
        nck: { area: 2, unit: 2, module: 0x74, column: 10, line: 1, lineCount: 3 },
      });
      expect(parseNck('NCK:N/M/18040/1:STRING32')).toMatchObject({
        dataType: 'STRING', stringLength: 32,
        nck: { area: 0, unit: 1, module: 0x1a, column: 18040, line: 1, lineCount: 1 },
      });
    });

    it('parses a variable by its Siemens name, with unit and line', () => {
      expect(parseNck('/Channel/State/actParts')).toMatchObject({
        dataType: 'LREAL', nck: { area: 2, unit: 1, module: 0x7f, column: 0x79, line: 1 },
      });
      expect(parseNck('/Channel/Spindle/actSpeed[u2, 3]')).toMatchObject({
        nck: { area: 2, unit: 2, module: 0x72, column: 2, line: 3 },
      });
      expect(parseNck('/Channel/Spindle/actSpeed[2]')).toMatchObject({ nck: { unit: 1, line: 2 } });
      expect(parseNck('NCK:/Bag/State/opMode')).toMatchObject({ dataType: 'WORD', nck: { area: 1, column: 3 } });
      // The running program is ProgramInfo/progName (SPARP); ProgramPointer/progName is in SPARPP
      expect(parseNck('/Channel/ProgramInfo/progName')).toMatchObject({
        dataType: 'STRING', stringLength: 32, nck: { area: 2, module: 0x7d, column: 3 },
      });
      expect(parseNck('/Channel/ProgramPointer/progName')).toMatchObject({
        dataType: 'STRING', stringLength: 32, nck: { area: 2, module: 0x7a, column: 5 },
      });
    });

    it('knows every name it lists', () => {
      for (const name of NCK_VARIABLE_NAMES) expect(parseNck(name)).not.toBeNull();
    });

    it('returns null for text that is not an NC variable', () => {
      expect(parseNck('DB1,REAL0')).toBeNull();
      expect(parseNck('MW10')).toBeNull();
      expect(parseNck('/some/path')).toBeNull();
    });

    it('rejects malformed NC variables with a reason', () => {
      const reason = (text: string): string => {
        try {
          parseNck(text);
        } catch (err) {
          expect((err as { code: string }).code).toBe(S7ErrorCode.INVALID_ADDRESS);
          return (err as Error).message;
        }
        return 'no error';
      };
      expect(reason('NCK:C1/XYZ/2/1:LREAL')).toMatch(/unknown module XYZ/);
      expect(reason('NCK:C1/SMA/2/1:DTL')).toMatch(/DTL is not an NC variable type/);
      expect(reason('NCK:C1/SMA/2/1:STRING')).toMatch(/needs its length/);
      expect(reason('NCK:C1/SMA/2/0:LREAL')).toMatch(/line is 1 to 65535/);
      expect(reason('NCK:C1/SMA/2/3-1:LREAL')).toMatch(/runs forward/);
      expect(reason('NCK:C40/SMA/2/1:LREAL')).toMatch(/unit is 0 to 31/);
      expect(reason('/Channel/State/noSuchThing')).toMatch(/unknown NC variable/);
    });
  });

  it('is part of parseAddress, and prints in the raw form', () => {
    const addr = parseAddress('/Channel/Spindle/actSpeed[u1,2]');
    expect(addr.area).toBe('NCK');
    expect(formatNck(addr)).toBe('NCK:C1/SSP/2/2:LREAL');
    expect(toNodes7Address(addr)).toBe('NCK:C1/SSP/2/2:LREAL');
    expect(formatNck(parseAddress('NCK:A3/0x99/7/1-2:WORD'))).toBe('NCK:A3/0x99/7/1-2:WORD');
  });

  it('builds the S7comm item: syntax 0x82, area and unit in one byte', () => {
    // Channel 1, column 2, line 1, module SMA (a capture from an 828D)
    expect(nckItem(parseNck('NCK:C1/SMA/2/1:LREAL')!.nck!).toString('hex')).toBe('1208824100020001' + '7401');
  });

  describe('values', () => {
    it('decodes little-endian, as the NCK sends them', () => {
      // A double from an 828D capture: 139.4
      expect(decodeNck(parseNck('NCK:C1/SMA/2/1:LREAL')!, Buffer.from('cdcccccccc6c6140', 'hex'))).toBeCloseTo(139.4);
      expect(decodeNck(parseNck('/Nck/State/numAlarms')!, Buffer.from('0500', 'hex'))).toBe(5);
      expect(decodeNck(parseNck('NCK:C1/S/1/1:DINT')!, Buffer.from('feffffff', 'hex'))).toBe(-2);
    });

    it('decodes the drive areas V and H big-endian', () => {
      expect(decodeNck(parseNck('NCK:V1/0x30/1/1:WORD')!, Buffer.from('0500', 'hex'))).toBe(0x0500);
      expect(decodeNck(parseNck('NCK:H1/0x30/1/1:WORD')!, Buffer.from('0005', 'hex'))).toBe(5);
    });

    it('decodes a string up to its first NUL', () => {
      const name = Buffer.alloc(32);
      name.write('/_N_MPF0');
      expect(decodeNck(parseNck('/Channel/ProgramInfo/progName')!, name)).toBe('/_N_MPF0');
      // An NCK may send a string shorter than its declared length
      expect(decodeNck(parseNck('/Channel/ProgramInfo/progName')!, Buffer.from('/_N_MPF0'))).toBe('/_N_MPF0');
      expect(() => decodeNck(parseNck('NCK:C1/SPARP/3/1-2:STRING32')!, Buffer.alloc(40))).toThrow('which needs 64');
    });

    it('decodes a line range as an array', () => {
      const data = Buffer.alloc(24);
      [1.5, -2, 3.25].forEach((v, i) => data.writeDoubleLE(v, i * 8));
      expect(decodeNck(parseNck('NCK:C1/SMA/2/1-3:LREAL')!, data)).toEqual([1.5, -2, 3.25]);
    });

    it('fails when the NCK sent too little', () => {
      expect(() => decodeNck(parseNck('NCK:C1/SMA/2/1:LREAL')!, Buffer.alloc(4))).toThrow(/sent 4 bytes .* needs 8/);
    });

    it('encodes little-endian, strings padded with NULs', () => {
      expect(encodeNck(parseNck('NCK:C1/SMA/2/1:LREAL')!, 139.4).toString('hex')).toBe('cdcccccccc6c6140');
      expect(encodeNck(parseNck('NCK:V1/0x30/1/1:WORD')!, 5).toString('hex')).toBe('0005');
      expect(encodeNck(parseNck('NCK:C1/SPARP/3/1:STRING4')!, 'AB').toString('hex')).toBe('41420000');
      expect(encodeNck(parseNck('NCK:C1/SMA/2/1-2:INT')!, [1, -1]).toString('hex')).toBe('0100ffff');
    });

    it('refuses a value that does not fit', () => {
      expect(() => encodeNck(parseNck('NCK:C1/SPARP/3/1:STRING4')!, 'ABCDE')).toThrow(/longer than the 4 characters/);
      expect(() => encodeNck(parseNck('NCK:C1/SMA/2/1-2:INT')!, [1])).toThrow(/needs an array of 2 values/);
    });
  });
});
