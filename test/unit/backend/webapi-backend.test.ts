import { WebApiBackend } from '../../../src/backend/webapi-backend';
import { parseAddress } from '../../../src/core/address-parser';
import { S7ConnectionConfig } from '../../../src/types/s7-connection';
import { S7ErrorCode } from '../../../src/utils/error-codes';
import { CERT_FINGERPRINT, FakeWebApi } from '../../helpers/fake-webapi';

describe('WebApiBackend', () => {
  let plc: FakeWebApi;
  let backend: WebApiBackend;
  let config: S7ConnectionConfig;
  const tag = (name: string, value?: unknown) => ({ name, address: parseAddress(name), value });

  beforeEach(async () => {
    plc = new FakeWebApi();
    await plc.start();
    backend = new WebApiBackend();
    config = {
      host: '127.0.0.1', port: plc.port, rack: 0, slot: 1, plcType: 'S7-1500', backend: 'webapi',
      tlsFingerprint: CERT_FINGERPRINT, connectionTimeout: 2000, requestTimeout: 2000,
    };
  });

  afterEach(async () => {
    await backend.disconnect();
    await plc.stop();
  });

  describe('connecting', () => {
    it('logs in as Anonymous by default, trusting the certificate by its fingerprint', async () => {
      await backend.connect(config);
      expect(backend.isConnected()).toBe(true);
      expect(plc.calls[0]).toMatchObject({ method: 'Api.Login', params: { user: 'Anonymous', password: '' } });
    });

    it('logs in as the configured user', async () => {
      plc.users = { op: 'secret' };
      await backend.connect({ ...config, user: 'op', password: 'secret' });
      expect(backend.isConnected()).toBe(true);
    });

    it('takes the fingerprint in any case, with or without colons', async () => {
      await backend.connect({ ...config, tlsFingerprint: CERT_FINGERPRINT.replace(/:/g, '').toLowerCase() });
      expect(backend.isConnected()).toBe(true);
    });

    it('explains a failed login', async () => {
      plc.users = { op: 'secret' };
      await expect(backend.connect({ ...config, user: 'op', password: 'wrong' }))
        .rejects.toThrow(/Web API login as "op" failed: login failed \(100\) \(check the user and password/);
      expect(backend.isConnected()).toBe(false);
    });

    it('refuses a certificate with another fingerprint before sending the password', async () => {
      const wrong = 'AA:'.repeat(31) + 'AA';
      await expect(backend.connect({ ...config, tlsFingerprint: wrong }))
        .rejects.toThrow(`The PLC's certificate has fingerprint ${CERT_FINGERPRINT}, not the one configured`);
      expect(plc.requests).toBe(0);
    });

    it('without a fingerprint, refuses the self-signed certificate and names its fingerprint', async () => {
      await expect(backend.connect({ ...config, tlsFingerprint: undefined }))
        .rejects.toThrow(`enter its fingerprint ${CERT_FINGERPRINT} as the connection's Certificate fingerprint`);
      expect(plc.requests).toBe(0);
    });

    it('fails with CONNECTION_FAILED when nothing listens', async () => {
      await plc.stop();
      await expect(backend.connect(config)).rejects.toMatchObject({ code: S7ErrorCode.CONNECTION_FAILED });
    });
  });

  describe('reading and writing tags', () => {
    beforeEach(async () => {
      const memory: Record<string, unknown> = { '"Data".speed': 12.5, '"Data".count': 7, '"Data"."big value"': '9007199254740993' };
      plc.handlers['PlcProgram.Read'] = ({ var: name }) =>
        name as string in memory ? memory[name as string] : { error: { code: 200, message: 'Address does not exist' } };
      plc.handlers['PlcProgram.Write'] = ({ var: name, value }) => {
        if (name === '"Data".locked') return { error: { code: 205, message: 'Read only' } };
        memory[name as string] = value;
        return true;
      };
      await backend.connect(config);
    });

    it('reads tags by name in one request, unknown ones bad', async () => {
      const before = plc.requests;
      const results = await backend.read([tag('"Data".speed'), tag('"Data".nope'), tag('"Data".count')]);
      expect(results.map((r) => [r.value, r.quality])).toEqual([[12.5, 'good'], [null, 'bad'], [7, 'good']]);
      expect(results[1].error).toBe('"Data".nope: address does not exist (200)');
      expect(plc.requests - before).toBe(1);
      expect(plc.calls.at(-1)).toMatchObject({ method: 'PlcProgram.Read', params: { var: '"Data".count', mode: 'simple' } });
    });

    it('unwraps a result given as { value }', async () => {
      plc.handlers['PlcProgram.Read'] = () => ({ value: 3 });
      expect((await backend.read([tag('"Data".speed')]))[0].value).toBe(3);
    });

    it('refuses an address, which the Web API cannot reach', async () => {
      const [result] = await backend.read([{ name: 'x', address: parseAddress('DB1,INT0') }]);
      expect(result.error).toMatch(/reads and writes PLC tags by name/);
      await expect(backend.write([{ name: 'DB1,INT0', address: parseAddress('DB1,INT0'), value: 1 }])).rejects.toThrow(/by name/);
    });

    it('writes tags, a bigint as a decimal string', async () => {
      await backend.write([tag('"Data".speed', 99.5), tag('"Data"."big value"', 9007199254740993n)]);
      const writes = plc.calls.filter((c) => c.method === 'PlcProgram.Write');
      expect(writes.map((c) => c.params)).toEqual([
        { var: '"Data".speed', value: 99.5, mode: 'simple' },
        { var: '"Data"."big value"', value: '9007199254740993', mode: 'simple' },
      ]);
    });

    it('reports which writes the PLC refused', async () => {
      await expect(backend.write([tag('"Data".speed', 1), tag('"Data".locked', 2)]))
        .rejects.toThrow('Writing failed: "Data".locked: address is read-only (205)');
    });

    it('logs out and in again once the PLC has ended the session', async () => {
      plc.expireSessions();
      // The session ends after 120 s without a call
      const later = Date.now() + 121_000;
      jest.spyOn(Date, 'now').mockReturnValue(later);
      try {
        const [result] = await backend.read([tag('"Data".speed')]);
        expect(result.value).toBe(12.5);
      } finally {
        jest.restoreAllMocks();
      }
      expect(plc.calls.map((c) => c.method)).toEqual(['Api.Login', 'PlcProgram.Read', 'Api.Logout', 'Api.Login', 'PlcProgram.Read']);
    });

    it('takes permission denied soon after the session worked as a missing right, without logging in again', async () => {
      // The user may log in but not read tags: as the PLC answers then, with a valid session
      plc.handlers['PlcProgram.Read'] = () => ({ error: { code: 2, message: 'Permission denied' } });
      for (let poll = 0; poll < 3; poll++) {
        const [result] = await backend.read([tag('"Data".speed')]);
        expect(result.error).toBe('"Data".speed: permission denied (2)');
      }
      expect(plc.calls.filter((c) => c.method === 'Api.Login')).toHaveLength(1);
      expect(plc.tokens.size).toBe(1);
    });

    it('pings with the session, and notices a PLC that is gone', async () => {
      await backend.ping();
      await plc.stop();
      await expect(backend.ping()).rejects.toMatchObject({ code: S7ErrorCode.DISCONNECTED });
      expect(backend.isConnected()).toBe(false);
    });
  });

  describe('CPU functions', () => {
    beforeEach(() => backend.connect(config));

    it('reads and changes the operating mode', async () => {
      plc.handlers['Plc.ReadOperatingMode'] = () => 'run';
      plc.handlers['Plc.RequestChangeOperatingMode'] = () => true;
      expect(await backend.getOperatingMode()).toBe('run');
      await backend.plcStop();
      await backend.plcStart();
      expect(plc.calls.filter((c) => c.method === 'Plc.RequestChangeOperatingMode').map((c) => c.params))
        .toEqual([{ mode: 'stop' }, { mode: 'run' }]);
    });

    it('reads and sets the clock', async () => {
      plc.handlers['Plc.ReadSystemTime'] = () => ({ timestamp: '2026-12-20T10:15:00.123456789Z' });
      plc.handlers['Plc.SetSystemTime'] = () => true;
      expect((await backend.readClock()).toISOString()).toBe('2026-12-20T10:15:00.123Z');
      await backend.writeClock(new Date('2026-01-02T03:04:05.000Z'));
      expect(plc.calls.at(-1)).toMatchObject({ method: 'Plc.SetSystemTime', params: { timestamp: '2026-01-02T03:04:05.000Z' } });
    });

    it('reads the diagnostic buffer with its texts', async () => {
      plc.handlers['DiagnosticBuffer.Browse'] = () => ({
        entries: [{
          timestamp: '2026-12-20T09:00:00Z', status: 'incoming', event: { textlist_id: 1, text_id: 2 },
          short_text: 'Operating mode changed', long_text: 'RUN to STOP', help_text: '',
        }],
        count_current: 1, count_max: 3200, language: 'en-US',
      });
      expect(await backend.readDiagBuffer()).toEqual([{
        time: new Date('2026-12-20T09:00:00Z'), text: 'Operating mode changed', longText: 'RUN to STOP',
        helpText: undefined, status: 'incoming', textlistId: 1, textId: 2,
      }]);
    });

    it('reads every entry of the diagnostic buffer, not the 50 the CPU sends by default', async () => {
      const entry = (i: number) => ({ timestamp: '2026-12-20T09:00:00Z', status: 'incoming', short_text: `entry ${i}` });
      plc.handlers['DiagnosticBuffer.Browse'] = ({ count }) => {
        const n = Math.min(typeof count === 'number' ? count : 50, 120);
        return { entries: Array.from({ length: n }, (_, i) => entry(i)), count_current: 120, language: 'en-US' };
      };
      expect(await backend.readDiagBuffer()).toHaveLength(120);
      expect(plc.calls.filter((c) => c.method === 'DiagnosticBuffer.Browse').map((c) => c.params))
        .toEqual([{ language: 'en-US' }, { language: 'en-US', count: 120 }]);
    });

    it('asks in the project\'s language when it has no English texts', async () => {
      plc.handlers['Project.ReadLanguages'] = () => ({ languages: [{ language: 'de-DE', active: true }, { language: 'fr-FR', active: false }] });
      plc.handlers['DiagnosticBuffer.Browse'] = ({ language }) => (language === 'de-DE'
        ? { entries: [{ status: 'incoming', short_text: 'Betriebszustandswechsel' }], count_current: 1, language: 'de-DE' }
        : { entries: [{ status: 'incoming', short_text: '#253, 17' }], count_current: 1, language: 'invalid' });
      expect((await backend.readDiagBuffer()).map((e) => e.text)).toEqual(['Betriebszustandswechsel']);
      // and keeps that language
      await backend.readDiagBuffer();
      expect(plc.calls.filter((c) => c.method === 'Project.ReadLanguages')).toHaveLength(1);
    });

    it('explains a function the firmware or the user lacks', async () => {
      await expect(backend.readClock()).rejects.toThrow('Plc.ReadSystemTime failed: method not found (-32601)');
    });

    it('browses tags, naming each as it is read', async () => {
      plc.handlers['PlcProgram.Browse'] = ({ var: name }) => {
        // As the PLC names the types
        if (name === undefined) {
          return [
            { name: 'Data', datatype: 'datablock', has_children: true },
            { name: 'Axis', datatype: 'datablock', has_children: true },
            { name: 'Start', datatype: 'bool' },
          ];
        }
        if (name === '"Data"') {
          return [
            { name: 'speed', datatype: 'real' },
            { name: 'big value', datatype: 'lint', read_only: true },
            { name: 'list', datatype: 'int', has_children: true, array_dimensions: [{ start_index: 0, count: 10 }] },
          ];
        }
        // A technology object the CPU won't browse
        return { error: { code: 204, message: 'Unsupported address' } };
      };
      expect((await backend.browseTags()).map((t) => t.name)).toEqual(['"Data"', '"Axis"', '"Start"']);
      expect(await backend.browseTags(undefined, true)).toEqual([
        { name: '"Data"', dataType: 'datablock', hasChildren: true, readOnly: false },
        { name: '"Data".speed', dataType: 'real', hasChildren: false, readOnly: false },
        { name: '"Data"."big value"', dataType: 'lint', hasChildren: false, readOnly: true },
        { name: '"Data".list', dataType: 'int', hasChildren: true, readOnly: false, array: [{ start: 0, count: 10 }] },
        { name: '"Axis"', dataType: 'datablock', hasChildren: true, readOnly: false },
        { name: '"Start"', dataType: 'bool', hasChildren: false, readOnly: false },
      ]);
      await expect(backend.browseTags('"Axis"')).rejects.toThrow('PlcProgram.Browse failed: unsupported address (204)');
    });
  });
});
