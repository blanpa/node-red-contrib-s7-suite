import {
  areaNotSupported, parseAddress, rawAreaOnly, splitAddresses, toNodes7Address,
} from '../../../src/core/address-parser';
import { nextAddress } from '../../../src/core/next-address';
import { SimBackend } from '../../../src/backend/sim-backend';
import { S7ErrorCode } from '../../../src/utils/error-codes';

describe('PLC tag names and NC variables as addresses', () => {
  describe('tag names (Web API)', () => {
    it('parses a tag name as written in TIA Portal', () => {
      for (const name of ['"StartButton"', '"MyDB".speed', '"MyDB".motor.speed', '"My DB"."name with spaces"', '"MyDB".list[3]', '"MyDB".grid[1, 2].x']) {
        expect(parseAddress(name)).toEqual({ area: 'SYM', dbNumber: 0, dataType: 'VARIANT', offset: 0, bitOffset: 0, symbol: name });
      }
    });

    it('rejects a malformed tag name', () => {
      for (const name of ['"MyDB', '"MyDB".', '"MyDB"..x', '"MyDB".1x', '"MyDB"[a]']) {
        expect(() => parseAddress(name)).toThrow(expect.objectContaining({ code: S7ErrorCode.INVALID_ADDRESS }));
      }
    });

    it('keeps a quoted name and a bracketed index whole when splitting a list', () => {
      expect(splitAddresses('"My DB".value DB1,INT0; "Data".grid[1, 2] /Channel/Spindle/actSpeed[u1, 2]')).toEqual([
        '"My DB".value', 'DB1,INT0', '"Data".grid[1, 2]', '/Channel/Spindle/actSpeed[u1, 2]',
      ]);
    });

    it('prints back as the name', () => {
      expect(toNodes7Address(parseAddress('"MyDB".speed'))).toBe('"MyDB".speed');
    });
  });

  it('says which backend an address needs', () => {
    expect(areaNotSupported(parseAddress('"MyDB".speed'), 'snap7'))
      .toBe('"MyDB".speed is a PLC tag name, which only the Web API backend can read and write (not snap7)');
    expect(areaNotSupported(parseAddress('/Channel/State/actParts'), 'nodes7'))
      .toBe('NCK:C1/S/121/1:LREAL is a SINUMERIK NC variable, which only the sinumerik backend can read and write (not nodes7)');
    expect(areaNotSupported(parseAddress('DB1,INT0'), 'nodes7')).toBeUndefined();
  });

  it('says that the raw modes need an address', () => {
    expect(rawAreaOnly('SYM', 'buffer')).toBe('Mode "buffer" reads and writes PLC memory by address, which a PLC tag name isn\'t; use mode "single" or "object"');
    expect(rawAreaOnly('NCK', 'struct')).toMatch(/which an NC variable isn't/);
  });

  it('has no next address after a name', () => {
    expect(nextAddress('"MyDB".speed')).toBeNull();
    expect(nextAddress('/Channel/State/actParts')).toBeNull();
    expect(nextAddress('NCK:C1/SMA/2/1:LREAL')).toBeNull();
  });

  it('is refused by the simulator, with the reason', async () => {
    const sim = new SimBackend();
    await sim.connect({ host: 'sim', port: 102, rack: 0, slot: 1, plcType: 'S7-1500', backend: 'sim' });
    const [result] = await sim.read([{ name: 'x', address: parseAddress('"MyDB".speed') }]);
    expect(result).toMatchObject({ quality: 'bad', error: expect.stringMatching(/only the Web API backend/) });
    await expect(sim.write([{ name: 'x', address: parseAddress('/Nck/State/numAlarms'), value: 1 }]))
      .rejects.toThrow(/only the sinumerik backend/);
    await sim.disconnect();
  });
});
