import { parseDiagBuffer } from '../../../src/core/diag-buffer';

/** A diagnostic buffer as snap7 returns it: 4-byte header in host byte order, then 20-byte records. */
function szl(records: Array<{ id: number; info?: string; time?: string }>): Buffer {
  const buf = Buffer.alloc(4 + records.length * 20);
  buf.writeUInt16LE(20, 0);
  buf.writeUInt16LE(records.length, 2);
  records.forEach((r, i) => {
    const at = 4 + i * 20;
    buf.writeUInt16BE(r.id, at);
    if (r.info) Buffer.from(r.info, 'hex').copy(buf, at + 2);
    if (r.time) Buffer.from(r.time, 'hex').copy(buf, at + 12);
  });
  return buf;
}

describe('parseDiagBuffer', () => {
  it('decodes each entry: ID, class, information bytes and time stamp', () => {
    const entries = parseDiagBuffer(szl([
      // 2026-12-20 10:30:15.123, weekday 1
      { id: 0x4302, info: 'ff684400000000000000', time: '2612201030151231' },
      { id: 0x3942, time: '2612200959590007' },
    ]));
    expect(entries).toHaveLength(2);
    expect(entries[0]).toEqual({
      id: 0x4302,
      idHex: '16#4302',
      eventClass: 4,
      time: new Date(2026, 11, 20, 10, 30, 15, 123),
      info: 'ff684400000000000000',
    });
    expect(entries[1]).toMatchObject({ id: 0x3942, idHex: '16#3942', eventClass: 3 });
  });

  it('gives a null time for an entry without a date', () => {
    expect(parseDiagBuffer(szl([{ id: 0x1381 }]))[0].time).toBeNull();
  });

  it('ignores a trailing partial record and an empty list', () => {
    expect(parseDiagBuffer(Buffer.concat([szl([{ id: 0x4302 }]), Buffer.alloc(7)]))).toHaveLength(1);
    expect(parseDiagBuffer(Buffer.alloc(4))).toEqual([]);
    expect(parseDiagBuffer(Buffer.alloc(0))).toEqual([]);
  });
});
