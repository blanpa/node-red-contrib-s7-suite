/* eslint-disable @typescript-eslint/no-explicit-any */
import { AddressInfo, createServer } from 'net';
import { S7commServer } from '../../../src/core/s7comm-server';
import { S7Memory, SERVER_AREA_DEFAULTS } from '../../../src/core/s7-memory';
import { S7commBackend } from '../../../src/backend/s7comm-backend';
import { isSnap7Available } from '../../../src/backend/backend-factory';
import { parseAddress } from '../../../src/core/address-parser';
import { S7ConnectionConfig } from '../../../src/types/s7-connection';

/**
 * Our S7comm server and client against implementations we didn't write: node-snap7's client and
 * server, and nodes7's client. They are how we know both sides speak the protocol as others do.
 */

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

const call = <T>(fn: (cb: (err: any, result?: T) => void) => void): Promise<T> =>
  new Promise<T>((resolve, reject) => fn((err, result) => (err ? reject(err) : resolve(result as T))));

const snap7 = isSnap7Available() ? require('node-snap7') : null;
const withSnap7 = snap7 ? describe : describe.skip;

describe('our S7comm server', () => {
  let server: S7commServer;
  let memory: S7Memory;
  let port: number;

  beforeEach(async () => {
    memory = new S7Memory({ dbs: [{ number: 1, size: 64 }, { number: 7, size: 600 }], ...SERVER_AREA_DEFAULTS });
    server = new S7commServer({ memory });
    port = await freePort();
    await server.listen('127.0.0.1', port);
  });

  afterEach(async () => {
    await server.close();
  });

  const db = (n: number): Buffer => {
    const at = memory.locate(0x84, n, 0, 1);
    if ('returnCode' in at) throw new Error(at.message);
    return at.buffer;
  };

  withSnap7('with node-snap7 as client', () => {
    let client: any;

    beforeEach(async () => {
      client = new snap7.S7Client();
      client.SetParam(client.RemotePort, port);
      await call((cb) => client.ConnectTo('127.0.0.1', 0, 2, cb));
    });

    afterEach(() => {
      client.Disconnect();
    });

    it('negotiates the PDU size snap7 asks for', () => {
      expect(client.PDULength()).toBe(480);
    });

    it('reads and writes a data block', async () => {
      db(1).writeFloatBE(23.5, 0);
      const data = await call<Buffer>((cb) => client.DBRead(1, 0, 4, cb));
      expect(data.readFloatBE(0)).toBe(23.5);
      await call((cb) => client.DBWrite(1, 8, 3, Buffer.from([7, 8, 9]), cb));
      expect([...db(1).subarray(8, 11)]).toEqual([7, 8, 9]);
    });

    it('reads more than a PDU of a data block, in the pieces snap7 makes', async () => {
      for (let i = 0; i < 600; i++) db(7)[i] = i % 251;
      const data = await call<Buffer>((cb) => client.DBRead(7, 0, 600, cb));
      expect(data.equals(db(7))).toBe(true);
    });

    it('reads and writes M, I, Q, counters and timers', async () => {
      await call((cb) => client.MBWrite(10, 2, Buffer.from([0x12, 0x34]), cb));
      expect([...(await call<Buffer>((cb) => client.MBRead(10, 2, cb)))]).toEqual([0x12, 0x34]);
      await call((cb) => client.EBWrite(0, 1, Buffer.from([0x81]), cb));
      expect([...(await call<Buffer>((cb) => client.EBRead(0, 1, cb)))]).toEqual([0x81]);
      await call((cb) => client.ABWrite(5, 1, Buffer.from([0x42]), cb));
      expect([...(await call<Buffer>((cb) => client.ABRead(5, 1, cb)))]).toEqual([0x42]);
      await call((cb) => client.CTWrite(3, 2, Buffer.from([0x00, 0x25, 0x00, 0x99]), cb));
      expect([...(await call<Buffer>((cb) => client.CTRead(3, 2, cb)))]).toEqual([0x00, 0x25, 0x00, 0x99]);
      await call((cb) => client.TMWrite(0, 1, Buffer.from([0x12, 0x34]), cb));
      expect([...(await call<Buffer>((cb) => client.TMRead(0, 1, cb)))]).toEqual([0x12, 0x34]);
    });

    it('writes and reads single bits', async () => {
      db(1)[20] = 0b1000_0001;
      await call((cb) => client.WriteArea(client.S7AreaDB, 1, 20 * 8 + 3, 1, client.S7WLBit, Buffer.from([1]), cb));
      await call((cb) => client.WriteArea(client.S7AreaDB, 1, 20 * 8 + 7, 1, client.S7WLBit, Buffer.from([0]), cb));
      expect(db(1)[20]).toBe(0b0000_1001);
      const bit = await call<Buffer>((cb) => client.ReadArea(client.S7AreaDB, 1, 20 * 8 + 3, 1, client.S7WLBit, cb));
      expect([...bit]).toEqual([1]);
    });

    it('answers several items in one request, odd lengths included', async () => {
      db(1).writeUInt8(0xab, 30);
      db(1).writeUInt16BE(0xcafe, 32);
      const results = await call<any[]>((cb) => client.ReadMultiVars([
        { Area: client.S7AreaDB, WordLen: client.S7WLByte, DBNumber: 1, Start: 30, Amount: 1 },
        { Area: client.S7AreaDB, WordLen: client.S7WLWord, DBNumber: 1, Start: 32, Amount: 1 },
        { Area: client.S7AreaDB, WordLen: client.S7WLByte, DBNumber: 99, Start: 0, Amount: 1 },
      ], cb));
      expect([...results[0].Data]).toEqual([0xab]);
      expect([...results[1].Data]).toEqual([0xca, 0xfe]);
      expect(results[2].Result).not.toBe(0);
    });

    it('refuses a data block it does not have and an address past the end', async () => {
      await expect(call((cb) => client.DBRead(2, 0, 1, cb))).rejects.toBeTruthy();
      await expect(call((cb) => client.DBRead(1, 60, 8, cb))).rejects.toBeTruthy();
      // The connection is still usable afterwards
      expect((await call<Buffer>((cb) => client.DBRead(1, 0, 1, cb))).length).toBe(1);
    });

    it('answers a status request with "not available" instead of leaving snap7 waiting', async () => {
      await expect(call((cb) => client.PlcStatus(cb))).rejects.toBeTruthy();
      expect((await call<Buffer>((cb) => client.DBRead(1, 0, 1, cb))).length).toBe(1);
    });
  });

  describe('with nodes7 as client', () => {
    let conn: any;

    beforeEach(async () => {
      const NodeS7 = require('nodes7');
      conn = new NodeS7({ silent: true });
      await new Promise<void>((resolve, reject) => conn.initiateConnection(
        { port, host: '127.0.0.1', rack: 0, slot: 2, debug: false },
        (err: unknown) => (err ? reject(err) : resolve()),
      ));
      conn.setTranslationCB((tag: string) => tag);
    });

    afterEach(async () => {
      await new Promise<void>((resolve) => conn.dropConnection(() => resolve()));
      // nodes7 arms a 3.5 s "timed reset" when the connection closes; it would keep Jest waiting
      clearTimeout(conn.resetTimeout);
    });

    it('reads typed values, bits included', async () => {
      db(1).writeFloatBE(-1.5, 0);
      db(1)[4] = 0b0000_0010;
      db(1).writeInt16BE(-1234, 6);
      conn.addItems(['DB1,REAL0', 'DB1,X4.1', 'DB1,INT6']);
      const values = await new Promise<Record<string, unknown>>((resolve, reject) => conn.readAllItems(
        (bad: boolean, v: Record<string, unknown>) => (bad ? reject(new Error(JSON.stringify(v))) : resolve(v)),
      ));
      expect(values).toEqual({ 'DB1,REAL0': -1.5, 'DB1,X4.1': true, 'DB1,INT6': -1234 });
    });

    it('writes typed values, bits included', async () => {
      await new Promise<void>((resolve, reject) => conn.writeItems(
        ['DB1,DINT10', 'DB1,X14.6'], [123456, true],
        (bad: boolean) => (bad ? reject(new Error('write failed')) : resolve()),
      ));
      expect(db(1).readInt32BE(10)).toBe(123456);
      expect(db(1)[14]).toBe(0b0100_0000);
    });
  });
});

withSnap7('our S7comm client against node-snap7\'s server', () => {
  let server: any;
  let port: number;
  let backend: S7commBackend;
  const dbData = Buffer.alloc(1000);

  // One snap7 server for all of these tests: with a new one per test (started and stopped), the
  // Jest worker crashed (SIGSEGV) or hung in a later test file
  beforeAll(async () => {
    port = await freePort();
    server = new snap7.S7Server();
    server.SetParam(server.LocalPort, port);
    expect(server.StartTo('127.0.0.1')).toBe(true);
  });

  afterAll(() => {
    server.Stop();
  });

  beforeEach(async () => {
    for (let i = 0; i < dbData.length; i++) dbData[i] = i % 253;
    server.UnregisterArea(server.srvAreaDB, 3);
    server.UnregisterArea(server.srvAreaMK, 0);
    server.RegisterArea(server.srvAreaDB, 3, dbData);
    server.RegisterArea(server.srvAreaMK, Buffer.alloc(64));
    backend = new S7commBackend();
    const config: S7ConnectionConfig = {
      host: '127.0.0.1', port, rack: 0, slot: 2, plcType: 'S7-300', backend: 's7comm', connectionTimeout: 2000, requestTimeout: 2000,
    };
    await backend.connect(config);
  });

  afterEach(async () => {
    await backend.disconnect();
  });

  const item = (address: string) => ({ name: address, address: parseAddress(address) });

  it('reads typed values and a block larger than the PDU', async () => {
    const [byte, word] = await backend.read([item('DB3,BYTE5'), item('DB3,WORD10')]);
    expect(byte.value).toBe(5);
    expect(word.value).toBe((10 << 8) | 11);
    const all = await backend.readRawArea(0x84, 3, 0, 1000);
    expect(all.equals(dbData)).toBe(true);
  });

  it('writes values snap7 reads back', async () => {
    await backend.write([{ ...item('DB3,REAL100'), value: 2.25 }, { ...item('MW2'), value: 0xbeef }, { ...item('M4.3'), value: true }]);
    expect(server.GetArea(server.srvAreaDB, 3).readFloatBE(100)).toBe(2.25);
    const mk = server.GetArea(server.srvAreaMK, 0);
    expect(mk.readUInt16BE(2)).toBe(0xbeef);
    expect(mk[4]).toBe(0b1000);
  });

  it('keeps its health check quiet', async () => {
    await expect(backend.ping()).resolves.toBeUndefined();
  });
});
