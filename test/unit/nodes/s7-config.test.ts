import { EventEmitter } from 'events';
import { ConnectionManager } from '../../../src/core/connection-manager';
import { MockBackend } from '../../helpers/mock-backend';

// Mock the backend-factory module
jest.mock('../../../src/backend/backend-factory', () => ({
  createBackend: jest.fn(() => new MockBackend()),
  isSnap7Available: jest.fn(() => false),
}));

import { createBackend } from '../../../src/backend/backend-factory';

// Import the node module (it exports a function that takes RED)
import s7ConfigModule = require('../../../src/nodes/s7-config/s7-config');

describe('s7-config node', () => {
  let registeredType: string;
  let constructorFn: Function;
  let httpGetHandlers: Record<string, Function>;
  let httpPostHandlers: Record<string, Function>;

  // Mock RED API
  const mockRED = {
    nodes: {
      createNode: jest.fn(),
      registerType: jest.fn((type: string, constructor: Function) => {
        registeredType = type;
        constructorFn = constructor;
      }),
      getNode: jest.fn(),
    },
    httpAdmin: {
      // Endpoints are registered as (path, needsPermission-middleware, handler);
      // the handler is always the last argument.
      get: jest.fn((path: string, ...args: Function[]) => {
        httpGetHandlers[path] = args[args.length - 1];
      }),
      post: jest.fn((path: string, ...args: Function[]) => {
        httpPostHandlers[path] = args[args.length - 1];
      }),
    },
    auth: {
      needsPermission: jest.fn(() => (_req: unknown, _res: unknown, next: () => void) => next()),
    },
    util: {
      // Node-RED resolves 'env' from flow/global env vars, then the process environment
      evaluateNodeProperty: jest.fn((value: string, type: string) => (type === 'env' ? process.env[value] : value)),
    },
  };

  beforeEach(() => {
    jest.clearAllMocks();
    httpGetHandlers = {};
    httpPostHandlers = {};
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    s7ConfigModule(mockRED as any);
  });

  it('registers the s7-config type', () => {
    expect(registeredType).toBe('s7-config');
    expect(mockRED.nodes.registerType).toHaveBeenCalledWith('s7-config', expect.any(Function), { credentials: { user: { type: 'text' }, password: { type: 'password' } } });
  });

  it('registers HTTP admin endpoints with permission middleware', () => {
    expect(mockRED.httpAdmin.get).toHaveBeenCalledWith('/s7-suite/snap7-available', expect.any(Function), expect.any(Function));
    expect(mockRED.httpAdmin.get).toHaveBeenCalledWith('/s7-suite/plc-defaults', expect.any(Function), expect.any(Function));
    expect(mockRED.httpAdmin.get).toHaveBeenCalledWith('/s7-suite/connection-state/:id', expect.any(Function), expect.any(Function));
    expect(mockRED.httpAdmin.get).toHaveBeenCalledWith('/s7-suite/browse/:id', expect.any(Function), expect.any(Function));
    expect(mockRED.httpAdmin.post).toHaveBeenCalledWith('/s7-suite/cfg-import', expect.any(Function), expect.any(Function));
    expect(mockRED.auth.needsPermission).toHaveBeenCalledWith('s7.read');
    expect(mockRED.auth.needsPermission).toHaveBeenCalledWith('s7.write');
  });

  describe('/s7-suite/cfg-import', () => {
    function invoke(body: unknown): { status: number; payload: unknown } {
      const handler = httpPostHandlers['/s7-suite/cfg-import'];
      let status = 200;
      let payload: unknown = null;
      const req = { body };
      const res = {
        status(code: number) { status = code; return this; },
        json(p: unknown) { payload = p; return this; },
      };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      handler(req as any, res as any);
      return { status, payload };
    }

    it('returns 400 when no content is provided', () => {
      const { status, payload } = invoke({});
      expect(status).toBe(400);
      expect((payload as { error: string }).error).toMatch(/content/);
    });

    it('parses a minimal cfg snippet into tags', () => {
      const cfg = [
        'STATION S7300 , "Demo"',
        'DPSUBSYSTEM 1, DPADDRESS 10, SLOT 7, "75x-430 8DI/24V DC", "8DE"',
        'LOCAL_IN_ADDRESSES ',
        '  ADDRESS  0, 0, 1, 0, 2, 0',
        'SYMBOL  I , 3, "NA_INT", "Not-Aus"',
      ].join('\n');
      const { status, payload } = invoke({ content: cfg });
      expect(status).toBe(200);
      const result = payload as { station: { name: string }; tags: Array<{ address: string; name: string }> };
      expect(result.station.name).toBe('Demo');
      expect(result.tags).toHaveLength(1);
      expect(result.tags[0]).toMatchObject({ address: 'I0.3', name: 'NA_INT' });
    });
  });

  describe('constructor', () => {
    it('creates a config node with default values', () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const nodeContext: any = Object.assign(new EventEmitter(), {
        log: jest.fn(),
        error: jest.fn(),
        status: jest.fn(),
      });

      constructorFn.call(nodeContext, {
        id: 'config1',
        type: 's7-config',
        name: 'test',
        host: '192.168.1.100',
        port: 102,
        rack: 0,
        slot: 1,
        plcType: 'S7-1200',
        backend: 'nodes7',
        connectionTimeout: 5000,
        requestTimeout: 3000,
        reconnectInterval: 1000,
        maxReconnectInterval: 30000,
      });

      expect(mockRED.nodes.createNode).toHaveBeenCalledWith(nodeContext, expect.any(Object));
      expect(nodeContext.s7Config).toBeDefined();
      expect(nodeContext.s7Config.host).toBe('192.168.1.100');
      expect(nodeContext.s7Config.port).toBe(102);
      expect(nodeContext.s7Config.rack).toBe(0);
      expect(nodeContext.s7Config.slot).toBe(1);
      expect(nodeContext.s7Config.plcType).toBe('S7-1200');
      expect(nodeContext.connectionManager).toBeInstanceOf(ConnectionManager);
    });

    it('applies defaults for missing config values', () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const nodeContext: any = Object.assign(new EventEmitter(), {
        log: jest.fn(),
        error: jest.fn(),
        status: jest.fn(),
      });

      constructorFn.call(nodeContext, {
        id: 'config2',
        type: 's7-config',
        name: 'test',
      });

      expect(nodeContext.s7Config.host).toBe('192.168.0.1');
      expect(nodeContext.s7Config.port).toBe(102);
      expect(nodeContext.s7Config.backend).toBe('nodes7');
    });

    describe('backend settings', () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const build = (config: Record<string, unknown>, credentials?: Record<string, string>): any => {
        const node = Object.assign(new EventEmitter(), {
          log: jest.fn(), warn: jest.fn(), error: jest.fn(), status: jest.fn(), credentials,
        });
        constructorFn.call(node, { id: 'cfgBackend', type: 's7-config', host: '10.0.0.1', autoConnect: false, ...config });
        return node;
      };

      it('defaults the port to the protocol\'s: 443 for the Web API, 2000 for FETCH/WRITE', () => {
        expect(build({ backend: 'webapi' }).s7Config.port).toBe(443);
        expect(build({ backend: 'fetchwrite' }).s7Config.port).toBe(2000);
        expect(build({ backend: 'sinumerik' }).s7Config.port).toBe(102);
        expect(build({ backend: 'webapi', port: 8443 }).s7Config.port).toBe(8443);
      });

      it('passes the FETCH/WRITE write port, only to that backend', () => {
        expect(build({ backend: 'fetchwrite', writePort: '2001' }).s7Config.writePort).toBe(2001);
        expect(build({ backend: 'fetchwrite', writePort: '' }).s7Config.writePort).toBeUndefined();
        expect(build({ backend: 'nodes7', writePort: '2001' }).s7Config.writePort).toBeUndefined();
        const bad = build({ backend: 'fetchwrite', writePort: '70000' });
        expect(bad.configError).toBe('invalid write port: 70000');
      });

      it('logs in to the Web API as Anonymous unless a user is set', () => {
        expect(build({ backend: 'webapi' }).s7Config).toMatchObject({ user: 'Anonymous', password: undefined });
        expect(build({ backend: 'webapi' }, { user: ' op ', password: 'pw' }).s7Config).toMatchObject({ user: 'op', password: 'pw' });
        expect(build({ backend: 'snap7' }, { user: 'op', password: 'pw' }).s7Config.user).toBeUndefined();
      });

      it('checks the certificate fingerprint', () => {
        const fp = 'AB:'.repeat(31) + 'AB';
        expect(build({ backend: 'webapi', tlsFingerprint: ` ${fp} ` }).s7Config.tlsFingerprint).toBe(fp);
        expect(build({ backend: 'webapi', tlsFingerprint: '' }).s7Config.tlsFingerprint).toBeUndefined();
        expect(build({ backend: 'webapi', tlsFingerprint: 'AB:CD' }).configError).toMatch(/invalid certificate fingerprint/);
      });

      it('sets the usual slot for the new PLC types', () => {
        expect(build({ plcType: 'SINUMERIK' }).s7Config.slot).toBe(4);
        expect(build({ plcType: 'S7-200 SMART' }).s7Config.slot).toBe(1);
      });

      describe('S7 routing', () => {
        const routed = (patch: Record<string, unknown> = {}) =>
          build({ backend: 's7comm', routingSubnet: '0152-0013', routingAddress: '2', routingRack: '0', routingSlot: '2', ...patch });

        it('routes when a subnet ID is set, with the target address, rack and slot', () => {
          expect(routed().s7Config.routing).toEqual({ subnetId: [0x0152, 0x0013], address: [2], rack: 0, slot: 2 });
          expect(routed({ routingAddress: '192.168.2.10', routingSlot: '3' }).s7Config.routing)
            .toEqual({ subnetId: [0x0152, 0x0013], address: [192, 168, 2, 10], rack: 0, slot: 3 });
          expect(routed().configError).toBeNull();
        });

        it('takes the subnet ID in the forms people write it', () => {
          for (const text of ['0152-0013', '0152 0013', '01520013', '0x0152:0x0013', '152-13']) {
            expect(routed({ routingSubnet: text }).s7Config.routing.subnetId).toEqual([0x0152, 0x0013]);
          }
        });

        it('defaults the target to rack 0, slot 2 (an S7-300)', () => {
          expect(build({ backend: 's7comm', routingSubnet: '0001-0002', routingAddress: '5' }).s7Config.routing)
            .toMatchObject({ rack: 0, slot: 2 });
        });

        it('does not route without a subnet ID, or on a backend that cannot', () => {
          expect(build({ backend: 's7comm', routingAddress: '2' }).s7Config.routing).toBeUndefined();
          expect(routed({ backend: 'snap7' }).s7Config.routing).toBeUndefined();
          expect(routed({ backend: 'sinumerik' }).s7Config.routing).toMatchObject({ address: [2] });
        });

        it('says what is wrong with the routing settings', () => {
          expect(routed({ routingSubnet: '0152' }).configError).toMatch(/routing subnet ID: "0152" is not an S7 subnet ID/);
          expect(routed({ routingAddress: '127' }).configError).toMatch(/routing target: "127" is neither an MPI\/PROFIBUS address \(0 to 126\) nor an IPv4 address/);
          expect(routed({ routingAddress: '' }).configError).toMatch(/routing target: ""/);
          expect(routed({ routingRack: '8' }).configError).toMatch(/routing rack: 8 \(expected 0-7\)/);
          expect(routed({ routingSlot: '32' }).configError).toMatch(/routing slot: 32 \(expected 0-31\)/);
          expect(routed({ localTSAP: '0100', remoteTSAP: '0102' }).configError).toMatch(/routing: leave the TSAPs empty/);
        });
      });

      describe('S7 server', () => {
        it('listens on every address unless told one, and passes memory and access settings', () => {
          const node = build({
            backend: 'server', host: '', serverMemory: 'DB1:100 DB5:20 M:64', serverReadOnly: true, serverAllowedClients: '192.168.0.10, fe80::1',
          });
          expect(node.s7Config.host).toBe('0.0.0.0');
          expect(node.s7Config.port).toBe(102);
          expect(node.s7Config.server).toEqual({
            dbs: [{ number: 1, size: 100 }, { number: 5, size: 20 }], m: 64, i: 1024, q: 1024, c: 256, t: 256,
            readOnly: true, allowedClients: ['192.168.0.10', 'fe80::1'],
          });
          expect(node.configError).toBeNull();
        });

        it('offers DB1 of 1024 bytes on a config node saved before the setting existed', () => {
          expect(build({ backend: 'server' }).s7Config.server).toMatchObject({ dbs: [{ number: 1, size: 1024 }], readOnly: false, allowedClients: [] });
        });

        it('says what is wrong with the memory or the allowed clients', () => {
          expect(build({ backend: 'server', serverMemory: 'DB1:0' }).configError).toBe('memory: "DB1:0": a data block has 1 to 65535 bytes');
          expect(build({ backend: 'server', serverAllowedClients: 'plc1' }).configError).toBe('allowed clients: "plc1" is not an IP address');
        });

        it('has no server settings on the other backends', () => {
          expect(build({ backend: 'nodes7', serverMemory: 'DB1:10' }).s7Config.server).toBeUndefined();
        });
      });
    });

    describe('with the S7 server backend', () => {
      it('logs its clients and lists them in the status', async () => {
        const { S7ServerBackend } = jest.requireActual('../../../src/backend/server-backend');
        const { S7commClient } = jest.requireActual('../../../src/core/s7comm-client');
        const { createServer } = jest.requireActual('net');
        const probe = createServer();
        await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
        const port = probe.address().port;
        await new Promise<void>((r) => probe.close(() => r()));

        (createBackend as jest.Mock).mockReturnValueOnce(new S7ServerBackend());
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const node: any = Object.assign(new EventEmitter(), { log: jest.fn(), warn: jest.fn(), error: jest.fn(), status: jest.fn() });
        constructorFn.call(node, {
          id: 'cfgServer', type: 's7-config', backend: 'server', host: '127.0.0.1', port, serverAllowedClients: '127.0.0.1',
        });
        while (node.connectionManager.getState() !== 'connected') await new Promise((r) => setTimeout(r, 5));
        expect(node.log).toHaveBeenCalledWith(`S7 server listening on 127.0.0.1:${port}`);

        const client = new S7commClient('test');
        await client.connect({ host: '127.0.0.1', port, localTSAP: 0x0100, remoteTSAP: 0x0102, connectTimeout: 1000, requestTimeout: 1000 });
        expect(node.getStatus().clients).toEqual([expect.stringMatching(/^127\.0\.0\.1:\d+$/)]);
        expect(node.log).toHaveBeenCalledWith(expect.stringMatching(/^S7 server: 127\.0\.0\.1:\d+ connected$/));
        client.close();

        await new Promise<void>((resolve) => node.listeners('close')[0](resolve));
        expect(node.connectionManager.getState()).toBe('disconnected');
      });

      it('has no client list on the other backends', () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const node: any = Object.assign(new EventEmitter(), { log: jest.fn(), warn: jest.fn(), error: jest.fn(), status: jest.fn() });
        constructorFn.call(node, { id: 'cfgPlain', type: 's7-config', host: '10.0.0.1', autoConnect: false });
        expect(node.getStatus()).not.toHaveProperty('clients');
      });
    });

    describe('auto connect and dynamic control', () => {
      const makeNode = () => Object.assign(new EventEmitter(), { log: jest.fn(), warn: jest.fn(), error: jest.fn(), status: jest.fn() });
      const base = { id: 'cfgAuto', type: 's7-config', host: '192.168.1.100', port: 102, rack: 0, slot: 1, plcType: 'S7-1200', backend: 'nodes7' };
      const lastBackend = (): MockBackend => {
        const results = (createBackend as jest.Mock).mock.results;
        return results[results.length - 1].value as MockBackend;
      };
      const tick = () => new Promise((r) => setImmediate(r));

      it('connects on deploy by default, including config nodes saved before the setting existed', async () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const node: any = makeNode();
        constructorFn.call(node, base);
        await tick();
        expect(lastBackend().connectCalls).toHaveLength(1);
        expect(node.autoConnect).toBe(true);
        expect(node.allowDynamic).toBe(false);
        expect(node.s7Config.autoReconnect).toBe(true);
        await node.connectionManager.disconnect();
      });

      it('stays disconnected with auto connect off, and turns off retrying', async () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const node: any = makeNode();
        constructorFn.call(node, { ...base, autoConnect: false, allowDynamic: true });
        await tick();
        expect(lastBackend().connectCalls).toHaveLength(0);
        expect(node.connectionManager.getState()).toBe('disconnected');
        expect(node.s7Config.autoReconnect).toBe(false);
        expect(node.allowDynamic).toBe(true);
      });

      it('reports the connection state and settings', async () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const node: any = makeNode();
        node.id = 'cfgAuto';
        node.name = 'Line 1';
        constructorFn.call(node, base);
        await tick();
        expect(node.getStatus()).toEqual({
          id: 'cfgAuto', name: 'Line 1', state: 'connected', since: expect.any(Number),
          lastError: null, lastErrorAt: null, backend: 'nodes7', host: '192.168.1.100', port: 102,
          rack: 0, slot: 1, plcType: 'S7-1200', autoConnect: true, allowDynamic: false, configError: null,
        });
        await node.connectionManager.disconnect();
      });

      it('keeps the config error for the report', () => {
        delete process.env.S7_TEST_MISSING;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const node: any = makeNode();
        constructorFn.call(node, { ...base, host: 'S7_TEST_MISSING', hostType: 'env', autoConnect: false });
        expect(node.configError).toMatch(/S7_TEST_MISSING/);
        expect(node.getStatus().configError).toBe(node.configError);
      });
    });

    describe('numeric fields from environment variables', () => {
      const makeNode = () => Object.assign(new EventEmitter(), { log: jest.fn(), warn: jest.fn(), error: jest.fn(), status: jest.fn() });
      const base = { id: 'cfgEnv', type: 's7-config', name: 'env', host: '192.168.1.100', plcType: 'S7-300', backend: 'nodes7' };

      beforeEach(() => {
        process.env.S7_TEST_PORT = '10102';
        process.env.S7_TEST_SLOT = '3';
        process.env.S7_TEST_TIMEOUT = '7000';
        process.env.S7_TEST_BAD = 'abc';
        delete process.env.S7_TEST_MISSING;
      });

      afterEach(() => {
        delete process.env.S7_TEST_PORT;
        delete process.env.S7_TEST_SLOT;
        delete process.env.S7_TEST_TIMEOUT;
        delete process.env.S7_TEST_BAD;
      });

      it('reads env-typed fields from the environment', () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const node: any = makeNode();
        constructorFn.call(node, {
          ...base,
          port: 'S7_TEST_PORT', portType: 'env',
          rack: 0, rackType: 'num',
          slot: 'S7_TEST_SLOT', slotType: 'env',
          requestTimeout: 'S7_TEST_TIMEOUT', requestTimeoutType: 'env',
        });

        expect(node.s7Config.port).toBe(10102);
        expect(node.s7Config.rack).toBe(0);
        // env slot wins over the S7-300 default slot (2)
        expect(node.s7Config.slot).toBe(3);
        expect(node.s7Config.requestTimeout).toBe(7000);
        expect(node.error).not.toHaveBeenCalled();
        node.emit('close', () => undefined);
      });

      it('reports an unset variable instead of falling back to the default', async () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const node: any = makeNode();
        (createBackend as jest.Mock).mockClear();
        constructorFn.call(node, { ...base, port: 'S7_TEST_MISSING', portType: 'env', rack: 0, slot: 2 });
        await new Promise((resolve) => setTimeout(resolve, 10));

        expect(node.error).toHaveBeenCalledWith(
          'Invalid S7 config: port: environment variable "S7_TEST_MISSING" is not set',
        );
        expect(node.connectionManager.getState()).toBe('disconnected');
      });

      it('reads host and TSAPs from the environment (TSAP still parsed as hex)', () => {
        process.env.S7_TEST_HOST = '10.1.2.3';
        process.env.S7_TEST_LTSAP = '0x0100';
        try {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const node: any = makeNode();
          constructorFn.call(node, {
            ...base, port: 102, rack: 0, slot: 2,
            host: 'S7_TEST_HOST', hostType: 'env',
            localTSAP: 'S7_TEST_LTSAP', localTSAPType: 'env',
            remoteTSAP: '0x0200', remoteTSAPType: 'str',
          });

          expect(node.s7Config.host).toBe('10.1.2.3');
          expect(node.s7Config.localTSAP).toBe(0x0100);
          expect(node.s7Config.remoteTSAP).toBe(0x0200);
          expect(node.error).not.toHaveBeenCalled();
          node.emit('close', () => undefined);
        } finally {
          delete process.env.S7_TEST_HOST;
          delete process.env.S7_TEST_LTSAP;
        }
      });

      it('reports an unset host variable', () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const node: any = makeNode();
        constructorFn.call(node, { ...base, host: 'S7_TEST_MISSING', hostType: 'env', port: 102, rack: 0, slot: 2 });

        expect(node.error).toHaveBeenCalledWith(
          'Invalid S7 config: host: environment variable "S7_TEST_MISSING" is not set',
        );
      });

      it('reports a variable that is not a number', () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const node: any = makeNode();
        constructorFn.call(node, { ...base, port: 102, rack: 'S7_TEST_BAD', rackType: 'env', slot: 2 });

        expect(node.error).toHaveBeenCalledWith(
          'Invalid S7 config: rack: environment variable "S7_TEST_BAD" is "abc", not a number',
        );
      });

      it('rejects a negative timeout, including one from an environment variable', () => {
        process.env.S7_TEST_NEG = '-5';
        try {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const node: any = makeNode();
          constructorFn.call(node, { ...base, port: 102, rack: 0, slot: 2, requestTimeout: 'S7_TEST_NEG', requestTimeoutType: 'env' });

          expect(node.error).toHaveBeenCalledWith(
            'Invalid S7 config: invalid requestTimeout: -5 (expected a whole number of ms, 1 or more)',
          );
        } finally {
          delete process.env.S7_TEST_NEG;
        }
      });

      describe('TSAP parsing', () => {
        it.each([
          ['0x0100', 0x0100], ['0100', 0x0100], ['100', 0x0100], ['01.00', 0x0100],
          ['02.00', 0x0200], ['1000', 0x1000], ['0X4D57', 0x4d57], ['4d.57', 0x4d57],
        ])('reads %s as 0x%s', (text, expected) => {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const node: any = makeNode();
          constructorFn.call(node, { ...base, port: 102, rack: 0, slot: 2, localTSAP: text, remoteTSAP: '0200' });

          expect(node.s7Config.localTSAP).toBe(expected);
          expect(node.error).not.toHaveBeenCalled();
          node.emit('close', () => undefined);
        });

        it.each(['01.00.00', 'xyz', '0x12345', '1.2.3', '256.1'])('reports "%s" as not a TSAP', (text) => {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const node: any = makeNode();
          constructorFn.call(node, { ...base, port: 102, rack: 0, slot: 2, localTSAP: text, remoteTSAP: '0200' });

          expect(node.error).toHaveBeenCalledWith(
            `Invalid S7 config: localTSAP: "${text}" is not a TSAP (expected hex such as 0x0100, 0100 or 01.00)`,
          );
        });

        it('parses a dotted TSAP from an environment variable', () => {
          process.env.S7_TEST_RTSAP = '02.00';
          try {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const node: any = makeNode();
            constructorFn.call(node, {
              ...base, port: 102, rack: 0, slot: 2, localTSAP: '0100', remoteTSAP: 'S7_TEST_RTSAP', remoteTSAPType: 'env',
            });

            expect(node.s7Config.remoteTSAP).toBe(0x0200);
            node.emit('close', () => undefined);
          } finally {
            delete process.env.S7_TEST_RTSAP;
          }
        });
      });

      it('treats fields without a type as numbers, as before', () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const node: any = makeNode();
        constructorFn.call(node, { ...base, port: '1102', rack: '0', slot: '2' });

        expect(node.s7Config.port).toBe(1102);
        expect(node.s7Config.slot).toBe(2);
        expect(mockRED.util.evaluateNodeProperty).not.toHaveBeenCalled();
        node.emit('close', () => undefined);
      });
    });

    it('calls connect on initialization', async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const nodeContext: any = Object.assign(new EventEmitter(), {
        log: jest.fn(),
        error: jest.fn(),
        status: jest.fn(),
      });

      constructorFn.call(nodeContext, {
        id: 'config3',
        type: 's7-config',
        name: 'test',
        host: '192.168.1.100',
        port: 102,
        rack: 0,
        slot: 1,
        plcType: 'S7-1200',
        backend: 'nodes7',
      });

      // ConnectionManager.connect is called, wait for it
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(createBackend).toHaveBeenCalledWith('nodes7');
    });

    it('logs state changes', async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const nodeContext: any = Object.assign(new EventEmitter(), {
        log: jest.fn(),
        error: jest.fn(),
        status: jest.fn(),
      });

      constructorFn.call(nodeContext, {
        id: 'config4',
        type: 's7-config',
        name: 'test',
        host: '192.168.1.100',
        port: 102,
        rack: 0,
        slot: 1,
        plcType: 'S7-1200',
        backend: 'nodes7',
      });

      // Wait for async connect
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(nodeContext.log).toHaveBeenCalled();
    });

    it('handles close event by disconnecting', async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const nodeContext: any = Object.assign(new EventEmitter(), {
        log: jest.fn(),
        error: jest.fn(),
        status: jest.fn(),
      });

      constructorFn.call(nodeContext, {
        id: 'config5',
        type: 's7-config',
        name: 'test',
        host: '192.168.1.100',
        port: 102,
        rack: 0,
        slot: 1,
        plcType: 'S7-1200',
        backend: 'nodes7',
      });

      await new Promise(resolve => setTimeout(resolve, 10));

      const disconnectSpy = jest.spyOn(nodeContext.connectionManager, 'disconnect');
      const done = jest.fn();
      nodeContext.emit('close', done);

      await new Promise(resolve => setTimeout(resolve, 10));
      expect(disconnectSpy).toHaveBeenCalled();
    });

    it('coerces numeric values delivered as strings by the editor (issue #12)', () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const nodeContext: any = Object.assign(new EventEmitter(), {
        log: jest.fn(),
        error: jest.fn(),
        status: jest.fn(),
      });

      // After editing the config node in the Node-RED editor, all
      // <input type="number"> fields arrive as strings.
      constructorFn.call(nodeContext, {
        id: 'config-str',
        type: 's7-config',
        name: 'test',
        host: '192.168.1.100',
        port: '102',
        rack: '0',
        slot: '2',
        plcType: 'S7-300',
        backend: 'nodes7',
        connectionTimeout: '5000',
        requestTimeout: '3000',
        reconnectInterval: '1000',
        maxReconnectInterval: '30000',
      });

      expect(nodeContext.error).not.toHaveBeenCalledWith(
        expect.stringContaining('Invalid S7 config'),
      );
      expect(nodeContext.s7Config.port).toBe(102);
      expect(nodeContext.s7Config.rack).toBe(0);
      expect(nodeContext.s7Config.slot).toBe(2);
      expect(nodeContext.s7Config.connectionTimeout).toBe(5000);
      expect(nodeContext.s7Config.requestTimeout).toBe(3000);
      expect(nodeContext.s7Config.reconnectInterval).toBe(1000);
      expect(nodeContext.s7Config.maxReconnectInterval).toBe(30000);
    });

    it('falls back to the PLC default slot when slot is an empty string', () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const nodeContext: any = Object.assign(new EventEmitter(), {
        log: jest.fn(),
        error: jest.fn(),
        status: jest.fn(),
      });

      constructorFn.call(nodeContext, {
        id: 'config-empty-slot',
        type: 's7-config',
        name: 'test',
        host: '192.168.1.100',
        port: '102',
        rack: '0',
        slot: '',
        plcType: 'S7-400',
        backend: 'nodes7',
      });

      expect(nodeContext.error).not.toHaveBeenCalledWith(
        expect.stringContaining('Invalid S7 config'),
      );
      expect(nodeContext.s7Config.slot).toBe(3); // S7-400 default
    });

    it('parses TSAP values from hex strings', () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const nodeContext: any = Object.assign(new EventEmitter(), {
        log: jest.fn(),
        error: jest.fn(),
        status: jest.fn(),
      });

      constructorFn.call(nodeContext, {
        id: 'config6',
        type: 's7-config',
        name: 'test',
        host: '192.168.1.100',
        port: 102,
        rack: 0,
        slot: 1,
        plcType: 'LOGO',
        backend: 'nodes7',
        localTSAP: '0100',
        remoteTSAP: '0200',
      });

      expect(nodeContext.s7Config.localTSAP).toBe(0x0100);
      expect(nodeContext.s7Config.remoteTSAP).toBe(0x0200);
    });
  });

  describe('HTTP admin endpoints', () => {
    it('/s7-suite/snap7-available returns availability', () => {
      const handler = httpGetHandlers['/s7-suite/snap7-available'];
      const res = { json: jest.fn() };
      handler({}, res);
      expect(res.json).toHaveBeenCalledWith({ available: false });
    });

    it('/s7-suite/plc-defaults returns default slots', () => {
      const handler = httpGetHandlers['/s7-suite/plc-defaults'];
      const res = { json: jest.fn() };
      handler({}, res);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
        'S7-1200': 1,
        'S7-300': 2,
        'S7-400': 3,
      }));
    });

    it('/s7-suite/connection-state/:id returns unknown for missing node', () => {
      const handler = httpGetHandlers['/s7-suite/connection-state/:id'];
      mockRED.nodes.getNode.mockReturnValue(null);
      const res = { json: jest.fn() };
      handler({ params: { id: 'nonexistent' } }, res);
      expect(res.json).toHaveBeenCalledWith({ state: 'unknown' });
    });

    it('/s7-suite/connection-state/:id returns the connection report for a valid node', () => {
      const handler = httpGetHandlers['/s7-suite/connection-state/:id'];
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const configNode: any = Object.assign(new EventEmitter(), { log: jest.fn(), warn: jest.fn(), error: jest.fn() });
      constructorFn.call(configNode, {
        id: 'config1', type: 's7-config', host: '192.168.1.100', port: 102, rack: 0, slot: 1,
        plcType: 'S7-1200', backend: 'nodes7', autoConnect: false,
      });
      mockRED.nodes.getNode.mockReturnValue(configNode);
      const res = { json: jest.fn() };
      handler({ params: { id: 'config1' } }, res);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
        state: 'disconnected', host: '192.168.1.100', port: 102, autoConnect: false, allowDynamic: false,
      }));
    });

    it('/s7-suite/next-address suggests the address after the given one', () => {
      const handler = httpGetHandlers['/s7-suite/next-address'];
      const res = { json: jest.fn() };
      handler({ query: { after: 'DB1,REAL0' } }, res);
      expect(res.json).toHaveBeenLastCalledWith({ address: 'DB1,REAL4' });
      handler({ query: { after: 'not an address' } }, res);
      expect(res.json).toHaveBeenLastCalledWith({ address: '' });
      handler({ query: {} }, res);
      expect(res.json).toHaveBeenLastCalledWith({ address: '' });
    });

    it('/s7-suite/next-field suggests the schema field after the given one', () => {
      const handler = httpGetHandlers['/s7-suite/next-field'];
      const res = { json: jest.fn() };
      // The editor sends every input as text, empty when unset
      handler({ query: { type: 'STRING', offset: '2', bit: '', length: '10' } }, res);
      expect(res.json).toHaveBeenLastCalledWith({ type: 'STRING', offset: 14, length: 10 });
      handler({ query: { type: 'BOOL', offset: '6', bit: '7', length: '' } }, res);
      expect(res.json).toHaveBeenLastCalledWith({ type: 'BOOL', offset: 7, bit: 0 });
      handler({ query: { type: 'REAL', offset: '' } }, res);
      expect(res.json).toHaveBeenLastCalledWith({});
      handler({ query: { type: 'REAL', offset: 'abc' } }, res);
      expect(res.json).toHaveBeenLastCalledWith({});
    });

    it('/s7-suite/browse/:id returns 404 for missing node', async () => {
      const handler = httpGetHandlers['/s7-suite/browse/:id'];
      mockRED.nodes.getNode.mockReturnValue(null);
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      await handler({ params: { id: 'nonexistent' } }, res);
      expect(res.status).toHaveBeenCalledWith(404);
    });

    it('/s7-suite/browse/:id returns 503 when not connected', async () => {
      const handler = httpGetHandlers['/s7-suite/browse/:id'];
      const mockBackend = new MockBackend();
      const connMgr = new ConnectionManager(mockBackend, {
        host: '192.168.1.100', port: 102, rack: 0, slot: 1,
        plcType: 'S7-1200' as const, backend: 'nodes7' as const,
      });
      mockRED.nodes.getNode.mockReturnValue({
        connectionManager: connMgr,
        s7Config: { backend: 'nodes7' },
      });
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      await handler({ params: { id: 'config1' } }, res);
      expect(res.status).toHaveBeenCalledWith(503);
    });

    describe('browse endpoint when connected', () => {
      let handler: Function;
      let mockBackend: MockBackend;
      let connMgr: ConnectionManager;

      beforeEach(async () => {
        handler = httpGetHandlers['/s7-suite/browse/:id'];
        mockBackend = new MockBackend();
        connMgr = new ConnectionManager(mockBackend, {
          host: '192.168.1.100', port: 102, rack: 0, slot: 1,
          plcType: 'S7-1200' as const, backend: 'nodes7' as const,
          requestTimeout: 3000,
        });
        await connMgr.connect();
      });

      afterEach(async () => {
        await connMgr.disconnect();
      });

      it('lists tags by name, with values, from a backend that has them (Web API)', async () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (mockBackend as any).browseTags = jest.fn(async () => [
          { name: '"Data"', dataType: 'DB', hasChildren: true, readOnly: false },
          { name: '"Data".speed', dataType: 'Real', hasChildren: false, readOnly: false },
          { name: '"Data".id', dataType: 'Int', hasChildren: false, readOnly: true },
        ]);
        mockBackend.readValues = { '"Data".speed': 12.5, '"Data".id': 3 };
        mockRED.nodes.getNode.mockReturnValue({ connectionManager: connMgr, s7Config: { backend: 'webapi' } });

        const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
        await handler({ params: { id: 'config1' } }, res);

        expect(res.json).toHaveBeenCalledWith({
          addresses: [
            { address: '"Data"', type: 'DB', size: 0 },
            { address: '"Data".speed', type: 'Real', size: 0, value: 12.5 },
            { address: '"Data".id', type: 'Int', size: 0, info: 'read-only', value: 3 },
          ],
        });
        // Only the tags that hold a value are read, in one request
        expect(mockBackend.readCalls).toHaveLength(1);
        expect(mockBackend.readCalls[0].map((i) => i.name)).toEqual(['"Data".speed', '"Data".id']);
        expect(mockBackend.rawReadCalls).toHaveLength(0);
      });

      it('lists the named NC variables for the sinumerik backend', async () => {
        mockBackend.readValues = { '/Channel/State/actParts': 41 };
        mockRED.nodes.getNode.mockReturnValue({ connectionManager: connMgr, s7Config: { backend: 'sinumerik' } });

        const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
        await handler({ params: { id: 'config1' } }, res);

        const addresses = res.json.mock.calls[0][0].addresses;
        expect(addresses).toContainEqual({ address: '/Channel/State/actParts', type: 'LREAL', size: 0, info: 'NC variable', value: 41 });
        expect(addresses).toContainEqual(expect.objectContaining({ address: '/Channel/ProgramPointer/progName', type: 'STRING32' }));
      });

      it('browses with snap7 backend using listBlocksOfType and getBlockInfo', async () => {
        mockBackend.blockNumbers['DB'] = [1];
        mockBackend.blockInfos.set('DB:1', {
          blockType: 'DB',
          blockNumber: 1,
          sizeData: 4,
        });
        // Raw area data for DB1 (area 0x84, dbNumber 1)
        const dbBuf = Buffer.alloc(4);
        dbBuf.writeFloatBE(3.14, 0);
        mockBackend.rawAreaData.set('132:1:0:4', dbBuf);
        // Merker area fails (no access)
        // Inputs area fails (no access)
        // Outputs area fails (no access)

        mockRED.nodes.getNode.mockReturnValue({
          connectionManager: connMgr,
          s7Config: { backend: 'snap7' },
        });

        const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
        await handler({ params: { id: 'config1' } }, res);

        expect(res.json).toHaveBeenCalled();
        const result = res.json.mock.calls[0][0];
        expect(result.addresses).toBeDefined();
        expect(result.addresses.length).toBeGreaterThan(0);
        // DB1 with 4 bytes should have REAL, DINT, INT, WORD, BYTE, BOOL addresses
        const db1Addresses = result.addresses.filter((a: any) => a.address.startsWith('DB1,'));
        expect(db1Addresses.length).toBeGreaterThan(0);
        expect(db1Addresses.some((a: any) => a.type === 'REAL')).toBe(true);
        expect(db1Addresses.some((a: any) => a.type === 'BYTE')).toBe(true);
      });

      it('browses with nodes7 backend using probe-based approach', async () => {
        // DB1 exists: area 0x84 (132), dbNumber 1
        const dbBuf = Buffer.alloc(4);
        dbBuf.writeInt16BE(42, 0);
        mockBackend.rawAreaData.set('132:1:0:4', dbBuf);

        // Merker area: area 0x83 (131), dbNumber 0
        const merkerBuf = Buffer.alloc(32);
        merkerBuf.writeUInt8(0xFF, 0);
        mockBackend.rawAreaData.set('131:0:0:32', merkerBuf);

        // Input area: area 0x81 (129), dbNumber 0
        const inputBuf = Buffer.alloc(8);
        inputBuf.writeUInt8(0xAA, 0);
        mockBackend.rawAreaData.set('129:0:0:8', inputBuf);

        // Output area: area 0x82 (130), dbNumber 0
        const outputBuf = Buffer.alloc(8);
        outputBuf.writeUInt8(0x55, 0);
        mockBackend.rawAreaData.set('130:0:0:8', outputBuf);

        mockRED.nodes.getNode.mockReturnValue({
          connectionManager: connMgr,
          s7Config: { backend: 'nodes7' },
        });

        const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
        await handler({ params: { id: 'config1' } }, res);

        expect(res.json).toHaveBeenCalled();
        const result = res.json.mock.calls[0][0];
        expect(result.addresses).toBeDefined();
        expect(result.addresses.length).toBeGreaterThan(0);

        // Should have DB addresses
        const dbAddresses = result.addresses.filter((a: any) => a.address.startsWith('DB1,'));
        expect(dbAddresses.length).toBeGreaterThan(0);

        // Should have Merker addresses
        const merkerAddresses = result.addresses.filter((a: any) => a.info === 'Merker');
        expect(merkerAddresses.length).toBeGreaterThan(0);
        expect(merkerAddresses.some((a: any) => a.address.startsWith('MB'))).toBe(true);
        expect(merkerAddresses.some((a: any) => a.address.startsWith('MW'))).toBe(true);
        expect(merkerAddresses.some((a: any) => a.address.startsWith('M') && a.type === 'BOOL')).toBe(true);

        // Should have Input addresses
        const inputAddresses = result.addresses.filter((a: any) => a.info === 'Input');
        expect(inputAddresses.length).toBeGreaterThan(0);
        expect(inputAddresses.some((a: any) => a.address.startsWith('IB'))).toBe(true);

        // Should have Output addresses
        const outputAddresses = result.addresses.filter((a: any) => a.info === 'Output');
        expect(outputAddresses.length).toBeGreaterThan(0);
        expect(outputAddresses.some((a: any) => a.address.startsWith('QB'))).toBe(true);
      });

      it('browses with nodes7 and reads current values from PLC', async () => {
        // DB1 with 4 bytes containing a REAL value
        const dbBuf = Buffer.alloc(4);
        dbBuf.writeFloatBE(1.5, 0);
        mockBackend.rawAreaData.set('132:1:0:4', dbBuf);

        mockRED.nodes.getNode.mockReturnValue({
          connectionManager: connMgr,
          s7Config: { backend: 'nodes7' },
        });

        const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
        await handler({ params: { id: 'config1' } }, res);

        const result = res.json.mock.calls[0][0];
        // Find the REAL address and check its value was read
        const realAddr = result.addresses.find((a: any) => a.address === 'DB1,REAL0');
        expect(realAddr).toBeDefined();
        expect(realAddr.value).toBeCloseTo(1.5, 1);
      });

      it('browse returns 500 when an unexpected error occurs', async () => {
        // Make getBackend throw an error to hit the catch block on line 240
        const failConnMgr = new ConnectionManager(mockBackend, {
          host: '192.168.1.100', port: 102, rack: 0, slot: 1,
          plcType: 'S7-1200' as const, backend: 'nodes7' as const,
        });
        await failConnMgr.connect();

        // Override getBackend to throw
        jest.spyOn(failConnMgr, 'getBackend').mockImplementation(() => {
          throw new Error('Unexpected backend error');
        });

        mockRED.nodes.getNode.mockReturnValue({
          connectionManager: failConnMgr,
          s7Config: { backend: 'nodes7' },
        });

        const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
        await handler({ params: { id: 'config1' } }, res);

        expect(res.status).toHaveBeenCalledWith(500);
        expect(res.json).toHaveBeenCalledWith({ error: 'Unexpected backend error' });

        await failConnMgr.disconnect();
      });

      it('browse returns 500 with stringified error for non-Error throws', async () => {
        const failConnMgr = new ConnectionManager(mockBackend, {
          host: '192.168.1.100', port: 102, rack: 0, slot: 1,
          plcType: 'S7-1200' as const, backend: 'nodes7' as const,
        });
        await failConnMgr.connect();

        jest.spyOn(failConnMgr, 'getBackend').mockImplementation(() => {
          throw 'string error';  // eslint-disable-line no-throw-literal
        });

        mockRED.nodes.getNode.mockReturnValue({
          connectionManager: failConnMgr,
          s7Config: { backend: 'nodes7' },
        });

        const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
        await handler({ params: { id: 'config1' } }, res);

        expect(res.status).toHaveBeenCalledWith(500);
        expect(res.json).toHaveBeenCalledWith({ error: 'string error' });

        await failConnMgr.disconnect();
      });
    });
  });

  describe('registerChildNode / deregisterChildNode', () => {
    it('registers and deregisters child nodes', () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const nodeContext: any = Object.assign(new EventEmitter(), {
        log: jest.fn(),
        error: jest.fn(),
        warn: jest.fn(),
        status: jest.fn(),
      });

      constructorFn.call(nodeContext, {
        id: 'config-child-test',
        type: 's7-config',
        name: 'test',
        host: '192.168.1.100',
        port: 102,
        rack: 0,
        slot: 1,
        plcType: 'S7-1200',
        backend: 'nodes7',
      });

      expect(nodeContext.registerChildNode).toBeDefined();
      expect(nodeContext.deregisterChildNode).toBeDefined();

      // Should not throw when registering/deregistering
      const childNode = { id: 'child1' } as any;
      nodeContext.registerChildNode(childNode);
      nodeContext.deregisterChildNode(childNode);
      // Deregistering again should not throw
      nodeContext.deregisterChildNode(childNode);
    });
  });

  describe('connect failure', () => {
    it('logs error when connect fails', async () => {
      // Make the mock backend fail on connect
      (createBackend as jest.Mock).mockReturnValueOnce((() => {
        const mb = new MockBackend();
        mb.shouldFailConnect = true;
        return mb;
      })());

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const nodeContext: any = Object.assign(new EventEmitter(), {
        log: jest.fn(),
        error: jest.fn(),
        warn: jest.fn(),
        status: jest.fn(),
      });

      constructorFn.call(nodeContext, {
        id: 'config-fail',
        type: 's7-config',
        name: 'test',
        host: '192.168.1.100',
        port: 102,
        rack: 0,
        slot: 1,
        plcType: 'S7-1200',
        backend: 'nodes7',
      });

      // Wait for the async connect rejection to be handled
      await new Promise(resolve => setTimeout(resolve, 50));

      expect(nodeContext.error).toHaveBeenCalledWith(
        expect.stringContaining('Connection failed'),
      );

      // The failed connect schedules retries; close the node so the retry timer doesn't keep
      // the test process alive
      await new Promise((resolve) => nodeContext.emit('close', resolve));
    });
  });
});
