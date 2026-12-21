import { parseServerMemory, S7Memory, SERVER_AREA_DEFAULTS } from '../../../src/core/s7-memory';

describe('parseServerMemory', () => {
  const settings = (text: string) => {
    const result = parseServerMemory(text);
    if ('error' in result) throw new Error(result.error);
    return result.settings;
  };
  const error = (text: string) => {
    const result = parseServerMemory(text);
    return 'error' in result ? result.error : null;
  };

  it('reads data blocks and area sizes in any order and separation', () => {
    expect(settings('DB10:1024, db1=256;M:2048\nC:8')).toEqual({
      ...SERVER_AREA_DEFAULTS, dbs: [{ number: 1, size: 256 }, { number: 10, size: 1024 }], m: 2048, c: 8,
    });
  });

  it('takes the German names of inputs and outputs', () => {
    expect(settings('E:16 A:32')).toMatchObject({ i: 16, q: 32 });
  });

  it('gives no data blocks and the default areas for an empty setting', () => {
    expect(settings('  ')).toEqual({ ...SERVER_AREA_DEFAULTS, dbs: [] });
  });

  it('turns off an area set to 0', () => {
    const memory = new S7Memory(settings('M:0'));
    expect(memory.locate(0x83, 0, 0, 1)).toEqual({ returnCode: 0x0a, message: 'This server has no M area' });
  });

  it('says what is wrong with a bad entry', () => {
    expect(error('DB1')).toBe('"DB1" is not a memory entry (expected e.g. DB1:256, M:1024 or C:64)');
    expect(error('X:5')).toMatch(/"X:5" is not a memory entry/);
    expect(error('DB0:10')).toBe('"DB0:10": data blocks are DB1 to DB65535');
    expect(error('DB1:0')).toBe('"DB1:0": a data block has 1 to 65535 bytes');
    expect(error('DB1:70000')).toBe('"DB1:70000": a data block has 1 to 65535 bytes');
    expect(error('DB1:10 DB1:20')).toBe('DB1 is listed twice');
    expect(error('M:1 M:2')).toBe('M is listed twice');
    expect(error('E:1 I:2')).toBe('I is listed twice');
    expect(error('C:70000')).toBe('"C:70000": at most 65535 of them');
  });

  it('refuses more memory than the server offers', () => {
    const text = Array.from({ length: 300 }, (_, i) => `DB${i + 1}:65535`).join(' ');
    expect(error(text)).toMatch(/bytes in all is more than this server offers/);
  });
});

describe('S7Memory', () => {
  const memory = new S7Memory({ dbs: [{ number: 1, size: 10 }, { number: 3, size: 4 }], m: 8, i: 2, q: 2, c: 4, t: 2 });

  it('finds bytes of a data block and of the areas', () => {
    const at = memory.locate(0x84, 3, 1, 3);
    expect('buffer' in at && at.buffer.length === 4 && at.offset === 1).toBe(true);
    const m = memory.locate(0x83, 0, 7, 1);
    expect('buffer' in m && m.offset === 7).toBe(true);
  });

  it('addresses counters and timers by number, two bytes each', () => {
    const at = memory.locate(0x1c, 0, 3, 2);
    expect('buffer' in at && at.offset === 6).toBe(true);
    expect(memory.locate(0x1c, 0, 3, 4)).toEqual({
      returnCode: 0x05, message: 'C3 to C4 is out of range: this server has 4 counters (C0 to C3)',
    });
    expect(memory.locate(0x1d, 0, 2, 2)).toEqual({
      returnCode: 0x05, message: 'T2 is out of range: this server has 2 timers (T0 to T1)',
    });
  });

  it('names the data blocks it has when one is missing', () => {
    expect(memory.locate(0x84, 2, 0, 1)).toEqual({ returnCode: 0x0a, message: 'DB2 does not exist on this server (it has DB1, DB3)' });
    expect(new S7Memory({ dbs: [], m: 0, i: 0, q: 0, c: 0, t: 0 }).locate(0x84, 1, 0, 1))
      .toEqual({ returnCode: 0x0a, message: 'DB1 does not exist on this server (it has no data blocks)' });
  });

  it('refuses bytes past the end and areas it does not have', () => {
    expect(memory.locate(0x84, 1, 8, 4)).toEqual({
      returnCode: 0x05, message: '4 bytes at DB1 offset 8 is out of range: DB1 has 10 bytes on this server',
    });
    expect(memory.locate(0x80, 0, 0, 1)).toEqual({ returnCode: 0x0a, message: 'This server has no area 0x80' });
  });

  it('lists its data blocks', () => {
    expect(memory.dbNumbers()).toEqual([1, 3]);
    expect(memory.dbSize(3)).toBe(4);
    expect(memory.dbSize(2)).toBeUndefined();
  });
});
