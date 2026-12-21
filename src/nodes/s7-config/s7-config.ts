import { NodeAPI, Node, NodeDef } from 'node-red';
import { isIP, isIPv4 } from 'net';
import { ConnectionManager } from '../../core/connection-manager';
import { createBackend, isSnap7Available } from '../../backend/backend-factory';
import { PlcType, BackendType, PLC_DEFAULT_SLOTS, S7Routing, S7ServerSettings } from '../../types/s7-connection';
import { S7ConfigNode } from './s7-config-types';
import { readValue } from '../../core/data-converter';
import { parseAddress } from '../../core/address-parser';
import { AREA_CODE_MAP, Int64Mode } from '../../types/s7-address';
import { parseCfg } from '../../core/cfg-parser';
import { parseTiaXml } from '../../core/tia-xml-parser';
import { nextAddress, nextSchemaField } from '../../core/next-address';
import { NCK_VARIABLE_NAMES } from '../../core/nck';
import { S7ReadItem } from '../../types/s7-address';
import { formatSubnetId } from '../../core/s7comm-client';
import { parseServerMemory, SERVER_AREA_DEFAULTS } from '../../core/s7-memory';
import { S7ServerBackend } from '../../backend/server-backend';

interface S7ConfigNodeDef extends NodeDef {
  host: string;
  port: number;
  rack: number;
  slot: number;
  plcType: PlcType;
  backend: BackendType;
  localTSAP?: string;
  remoteTSAP?: string;
  connectionTimeout: number;
  requestTimeout: number;
  reconnectInterval: number;
  maxReconnectInterval: number;
  debug?: boolean;
  // TypedInput type per field: 'num'/'str' (the default, also when absent) or 'env'
  hostType?: 'str' | 'env';
  localTSAPType?: 'str' | 'env';
  remoteTSAPType?: 'str' | 'env';
  portType?: 'num' | 'env';
  rackType?: 'num' | 'env';
  slotType?: 'num' | 'env';
  connectionTimeoutType?: 'num' | 'env';
  requestTimeoutType?: 'num' | 'env';
  reconnectIntervalType?: 'num' | 'env';
  maxReconnectIntervalType?: 'num' | 'env';
  int64As?: Int64Mode;
  /** FETCH/WRITE: port of the CP's WRITE connection; empty for read-only */
  writePort?: number | string;
  /** Web API: SHA-256 fingerprint of the PLC's certificate */
  tlsFingerprint?: string;
  /** s7comm, sinumerik: S7 subnet ID of the routing target ("0152-0013"); empty for no routing */
  routingSubnet?: string;
  /** Its MPI/PROFIBUS address or IP address */
  routingAddress?: string;
  routingRack?: number | string;
  routingSlot?: number | string;
  /** server: data blocks and area sizes, e.g. "DB1:1024 DB2:256 M:2048" */
  serverMemory?: string;
  serverReadOnly?: boolean;
  /** server: IP addresses that may connect, empty for any */
  serverAllowedClients?: string;
  // Absent on config nodes saved before these settings existed: auto connect on, dynamic off
  autoConnect?: boolean;
  allowDynamic?: boolean;
}

type StringField = 'host' | 'localTSAP' | 'remoteTSAP';
type NumericField = 'port' | 'rack' | 'slot' | 'connectionTimeout' | 'requestTimeout' | 'reconnectInterval' | 'maxReconnectInterval';

export = function (RED: NodeAPI): void {
  function S7ConfigNodeConstructor(this: S7ConfigNode, config: S7ConfigNodeDef): void {
    RED.nodes.createNode(this, config);

    const childNodes = new Set<Node>();

    this.registerChildNode = (node: Node): void => {
      childNodes.add(node);
    };

    this.deregisterChildNode = (node: Node): void => {
      childNodes.delete(node);
    };

    const plcType = config.plcType || 'S7-1200';

    // Node-RED's editor returns <input type="number"> values as strings,
    // so coerce every numeric field before validation/use.
    const toNum = (v: unknown, fallback: number): number => {
      if (v === undefined || v === null || v === '') return fallback;
      const n = typeof v === 'number' ? v : Number(v);
      return Number.isFinite(n) ? n : fallback;
    };
    // Any of these fields can come from an environment variable (TypedInput type 'env'). Unlike
    // a typed-in value, an unset or unusable variable is reported rather than replaced by the
    // default, so a typo can't silently connect to the wrong host, port or slot.
    const fieldErrors: string[] = [];
    const fromEnv = (name: StringField | NumericField): string | undefined => {
      const varName = String(config[name] ?? '').trim();
      const raw = varName ? RED.util.evaluateNodeProperty(varName, 'env', this, {}) : undefined;
      if (raw === undefined || raw === null || String(raw).trim() === '') {
        fieldErrors.push(`${name}: environment variable "${varName}" is not set`);
        return undefined;
      }
      return String(raw).trim();
    };
    const strField = (name: StringField): string | undefined =>
      config[`${name}Type`] === 'env' ? fromEnv(name) : config[name];
    const numField = (name: NumericField, fallback: number): number => {
      if (config[`${name}Type`] !== 'env') return toNum(config[name], fallback);
      const raw = fromEnv(name);
      if (raw === undefined) return fallback;
      const n = Number(raw);
      if (!Number.isFinite(n)) {
        fieldErrors.push(`${name}: environment variable "${String(config[name]).trim()}" is "${raw}", not a number`);
        return fallback;
      }
      return n;
    };
    // TSAPs are hex. Text that isn't a TSAP is an error, not a silently wrong number:
    // parseInt("01.00", 16) would have given 1.
    const tsapField = (name: 'localTSAP' | 'remoteTSAP'): number | undefined => {
      const text = String(strField(name) ?? '').trim();
      if (text === '') return undefined;
      const value = parseTsap(text);
      if (value === null) {
        fieldErrors.push(`${name}: "${text}" is not a TSAP (expected hex such as 0x0100, 0100 or 01.00)`);
        return undefined;
      }
      return value;
    };

    this.autoConnect = config.autoConnect !== false;
    this.allowDynamic = config.allowDynamic === true;

    const slot = config.slotType !== 'env'
      && (config.slot === undefined || config.slot === null || (config.slot as unknown) === '')
      ? PLC_DEFAULT_SLOTS[plcType]
      : numField('slot', PLC_DEFAULT_SLOTS[plcType]);

    const backendType: BackendType = config.backend || 'nodes7';
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const credentials = ((this as any).credentials ?? {}) as { user?: string; password?: string };
    const writePort = backendType === 'fetchwrite' ? toNum(config.writePort, NaN) : NaN;

    // S7 routing (our own S7comm client only): a subnet ID switches it on
    const routingField = (): S7Routing | undefined => {
      const subnetText = String(config.routingSubnet ?? '').trim();
      if (subnetText === '') return undefined;
      const subnetId = parseSubnetId(subnetText);
      if (!subnetId) {
        fieldErrors.push(`routing subnet ID: "${subnetText}" is not an S7 subnet ID (expected two hex numbers as STEP 7 shows them, such as 0152-0013)`);
      }
      const addressText = String(config.routingAddress ?? '').trim();
      const address = parseRoutingAddress(addressText);
      if (!address) {
        fieldErrors.push(`routing target: "${addressText}" is neither an MPI/PROFIBUS address (0 to 126) nor an IPv4 address`);
      }
      const rack = toNum(config.routingRack, 0);
      const slot = toNum(config.routingSlot, 2);
      if (!Number.isInteger(rack) || rack < 0 || rack > 7) fieldErrors.push(`routing rack: ${rack} (expected 0-7)`);
      if (!Number.isInteger(slot) || slot < 0 || slot > 31) fieldErrors.push(`routing slot: ${slot} (expected 0-31)`);
      if (String(config.localTSAP ?? '').trim() !== '' || String(config.remoteTSAP ?? '').trim() !== '') {
        fieldErrors.push('routing: leave the TSAPs empty; a routed connection is addressed by subnet ID, target address, rack and slot');
      }
      return subnetId && address ? { subnetId, address, rack, slot } : undefined;
    };

    // What the server backend offers, and to whom
    const serverField = (): S7ServerSettings => {
      const memory = parseServerMemory(config.serverMemory ?? 'DB1:1024');
      if ('error' in memory) fieldErrors.push(`memory: ${memory.error}`);
      const allowedClients = String(config.serverAllowedClients ?? '').split(/[\s,;]+/).filter((c) => c !== '');
      for (const client of allowedClients) {
        if (isIP(client) === 0) fieldErrors.push(`allowed clients: "${client}" is not an IP address`);
      }
      return {
        // A bad memory setting is reported above and keeps the server from starting
        ...('settings' in memory ? memory.settings : { dbs: [], ...SERVER_AREA_DEFAULTS }),
        readOnly: config.serverReadOnly === true,
        allowedClients,
      };
    };

    this.s7Config = {
      // The server listens on every address of this machine unless told one
      host: strField('host') || (backendType === 'server' ? '0.0.0.0' : '192.168.0.1'),
      port: numField('port', DEFAULT_PORTS[backendType] ?? 102),
      rack: numField('rack', 0),
      slot,
      plcType,
      backend: backendType,
      localTSAP: tsapField('localTSAP'),
      remoteTSAP: tsapField('remoteTSAP'),
      password: credentials.password || undefined,
      ...(Number.isFinite(writePort) && { writePort }),
      ...((backendType === 's7comm' || backendType === 'sinumerik') && { routing: routingField() }),
      ...(backendType === 'server' && { server: serverField() }),
      ...(backendType === 'webapi' && {
        user: credentials.user?.trim() || 'Anonymous',
        tlsFingerprint: String(config.tlsFingerprint ?? '').trim() || undefined,
      }),
      connectionTimeout: numField('connectionTimeout', 5000),
      requestTimeout: numField('requestTimeout', 3000),
      reconnectInterval: numField('reconnectInterval', 1000),
      maxReconnectInterval: numField('maxReconnectInterval', 30000),
      debug: config.debug === true,
      int64As: config.int64As === 'bigint' || config.int64As === 'string' ? config.int64As : 'number',
      // Without auto connect, a failed connect or a lost link waits for the next connect action
      autoReconnect: this.autoConnect,
    };

    const validationError = fieldErrors.length > 0 ? fieldErrors.join('; ') : validateConfig(this.s7Config);
    this.configError = validationError;
    if (validationError) {
      this.error(`Invalid S7 config: ${validationError}`);
    }

    const backend = createBackend(this.s7Config.backend);
    this.connectionManager = new ConnectionManager(backend, this.s7Config);

    this.connectionManager.on('stateChanged', ({ newState }) => {
      this.log(`Connection state: ${newState}`);
      if (newState === 'error' || newState === 'disconnected') {
        this.warn(`Connection ${newState}: ${this.s7Config.host}:${this.s7Config.port}`);
      } else if (newState === 'connected') {
        this.log(backend instanceof S7ServerBackend
          ? `S7 server listening on ${this.s7Config.host}:${this.s7Config.port}`
          : `Connected to PLC at ${this.s7Config.host}:${this.s7Config.port}${this.s7Config.routing
            ? `, routed to ${this.s7Config.routing.address.join('.')} in subnet ${formatSubnetId(this.s7Config.routing.subnetId)}`
            : ''}`);
      }
    });

    // The server backend's clients, in the log: a refused one is how a wrong allow list shows
    const stopClientLog = backend instanceof S7ServerBackend
      ? backend.onClientEvent((event) => {
        if (event.type === 'rejected') this.warn(`S7 server refused ${event.client}: ${event.reason}`);
        else this.log(`S7 server: ${event.client} ${event.type}`);
      })
      : undefined;

    this.getStatus = () => ({
      id: this.id,
      name: this.name || null,
      ...this.connectionManager.getStatus(),
      backend: this.s7Config.backend,
      host: this.s7Config.host,
      port: this.s7Config.port,
      rack: this.s7Config.rack,
      slot: this.s7Config.slot,
      plcType: this.s7Config.plcType,
      autoConnect: this.autoConnect,
      allowDynamic: this.allowDynamic,
      configError: this.configError,
      ...(backend instanceof S7ServerBackend && { clients: backend.listClients() }),
    });

    // Without auto connect the connection stays down until a flow sends msg.action "connect"
    if (!validationError && this.autoConnect) {
      this.connectionManager.connect().catch((err: Error) => {
        this.error(`Failed to connect to ${this.s7Config.host}:${this.s7Config.port}: ${err.message}`);
      });
    }

    this.on('close', (done: () => void) => {
      stopClientLog?.();
      this.connectionManager.disconnect().then(done).catch(done);
    });
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  RED.nodes.registerType('s7-config', S7ConfigNodeConstructor as any, {
    credentials: {
      // Web API login; the password is also snap7's session password
      user: { type: 'text' },
      password: { type: 'password' },
    },
  });

  RED.httpAdmin.get('/s7-suite/snap7-available', RED.auth.needsPermission('s7.read'), (_req, res) => {
    res.json({ available: isSnap7Available() });
  });

  RED.httpAdmin.get('/s7-suite/plc-defaults', RED.auth.needsPermission('s7.read'), (_req, res) => {
    res.json(PLC_DEFAULT_SLOTS);
  });

  // The editor seeds a new address row with the address after the previous row's. The address
  // syntax and type sizes live here, not in the editor; '' when there is no sensible guess.
  RED.httpAdmin.get('/s7-suite/next-address', RED.auth.needsPermission('s7.read'), (req, res) => {
    const after = typeof req.query.after === 'string' ? req.query.after : '';
    res.json({ address: nextAddress(after) ?? '' });
  });

  // The same for a struct schema row: the next field of the previous row's type (and string
  // length), at the next free offset or bit. {} when there is no sensible guess.
  RED.httpAdmin.get('/s7-suite/next-field', RED.auth.needsPermission('s7.read'), (req, res) => {
    const q = req.query as Record<string, unknown>;
    const num = (v: unknown): number | undefined => (typeof v === 'string' && v.trim() !== '' ? Number(v) : undefined);
    const offset = num(q.offset);
    const next = offset === undefined ? null : nextSchemaField({
      type: typeof q.type === 'string' ? q.type : '',
      offset,
      bit: num(q.bit),
      length: num(q.length),
    });
    res.json(next ?? {});
  });

  RED.httpAdmin.post('/s7-suite/cfg-import', RED.auth.needsPermission('s7.write'), (req, res) => {
    const body = req.body as { content?: unknown } | undefined;
    const content = body && typeof body.content === 'string' ? body.content : null;
    if (!content) {
      res.status(400).json({ error: 'Expected JSON body with string "content" field' });
      return;
    }
    try {
      const parsed = parseCfg(content);
      res.json(parsed);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  RED.httpAdmin.post('/s7-suite/tia-xml-import', RED.auth.needsPermission('s7.write'), (req, res) => {
    const body = req.body as { content?: unknown } | undefined;
    const content = body && typeof body.content === 'string' ? body.content : null;
    if (!content) {
      res.status(400).json({ error: 'Expected JSON body with string "content" field' });
      return;
    }
    try {
      const parsed = parseTiaXml(content);
      res.json(parsed);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  RED.httpAdmin.get('/s7-suite/connection-state/:id', RED.auth.needsPermission('s7.read'), (req, res) => {
    const configNode = RED.nodes.getNode(String(req.params.id)) as S7ConfigNode | null;
    if (!configNode) {
      res.json({ state: 'unknown' });
      return;
    }
    // The same report msg.action "status" sends, so the two can't drift apart
    res.json(configNode.getStatus());
  });

  // Browse endpoint: returns address list from connected PLC
  RED.httpAdmin.get('/s7-suite/browse/:id', RED.auth.needsPermission('s7.read'), async (req, res) => {
    const configNode = RED.nodes.getNode(String(req.params.id)) as S7ConfigNode | null;
    if (!configNode) {
      res.status(404).json({ error: 'Config node not found' });
      return;
    }

    if (configNode.connectionManager.getState() !== 'connected') {
      res.status(503).json({ error: 'Not connected to PLC' });
      return;
    }

    try {
      const backend = configNode.connectionManager.getBackend();
      // snap7 and the server list their data blocks; the others are probed
      const listsBlocks = configNode.s7Config.backend === 'snap7' || configNode.s7Config.backend === 'server';
      const addresses: Array<{ address: string; type: string; size: number; info?: string; value?: unknown }> = [];

      // A backend that names its tags lists them, with their values
      if (backend.browseTags) {
        const tags = await configNode.connectionManager.execute((b) => b.browseTags!(undefined, true), BROWSE_TAGS_TIMEOUT_MS);
        const leaves = tags.filter((t) => !t.hasChildren || t.array).slice(0, MAX_BROWSE_VALUES);
        const values = await readValues(configNode, leaves.map((t) => t.name));
        for (const tag of tags) {
          addresses.push({
            address: tag.name,
            type: tag.dataType,
            size: 0,
            ...(tag.readOnly && { info: 'read-only' }),
            ...(values.has(tag.name) && { value: values.get(tag.name) }),
          });
        }
        res.json({ addresses });
        return;
      }

      // NC variables known by name
      if (configNode.s7Config.backend === 'sinumerik') {
        const values = await readValues(configNode, NCK_VARIABLE_NAMES);
        for (const name of NCK_VARIABLE_NAMES) {
          const parsed = parseAddress(name);
          addresses.push({
            address: name,
            type: parsed.dataType + (parsed.stringLength ? String(parsed.stringLength) : ''),
            size: 0,
            info: 'NC variable',
            ...(values.has(name) && { value: values.get(name) }),
          });
        }
      }

      // Track area buffers for value reading: key = "area:dbNumber", value = { areaCode, dbNumber, size }
      const areaBufferInfo: Array<{ areaCode: number; dbNumber: number; size: number }> = [];

      // Browse DBs
      if (listsBlocks) {
        try {
          const dbNumbers = await backend.listBlocksOfType('DB');
          for (const dbNum of dbNumbers) {
            try {
              const info = await backend.getBlockInfo('DB', dbNum);
              addDbAddresses(addresses, dbNum, info.sizeData);
              areaBufferInfo.push({ areaCode: 0x84, dbNumber: dbNum, size: info.sizeData });
            } catch { /* skip */ }
          }
        } catch { /* skip */ }
      } else {
        // Probe-based: test DB1..DB20
        const maxDb = 20;
        for (let db = 1; db <= maxDb; db++) {
          try {
            await configNode.connectionManager.readRawArea(0x84, db, 0, 1);
            // DB exists - find size
            let size = 1;
            for (const testSize of [1000, 500, 200, 100, 50, 20, 10, 4, 2]) {
              try {
                await configNode.connectionManager.readRawArea(0x84, db, testSize - 1, 1);
                size = testSize;
                break;
              } catch { /* too large */ }
            }
            addDbAddresses(addresses, db, size);
            areaBufferInfo.push({ areaCode: 0x84, dbNumber: db, size });
          } catch { /* DB doesn't exist */ }
        }
      }

      // Probe Merker
      let merkerSize = 0;
      try {
        await configNode.connectionManager.readRawArea(0x83, 0, 0, 1);
        merkerSize = 32;
        for (let i = 0; i < 32; i++) {
          addresses.push({ address: `MB${i}`, type: 'BYTE', size: 1, info: 'Merker' });
        }
        for (let i = 0; i < 16; i++) {
          addresses.push({ address: `MW${i * 2}`, type: 'WORD', size: 2, info: 'Merker' });
        }
        for (let i = 0; i < 256; i++) {
          addresses.push({ address: `M${Math.floor(i / 8)}.${i % 8}`, type: 'BOOL', size: 0, info: 'Merker' });
          if (i >= 63) break; // limit
        }
      } catch { /* no merker access */ }
      if (merkerSize > 0) {
        areaBufferInfo.push({ areaCode: 0x83, dbNumber: 0, size: merkerSize });
      }

      // Probe Inputs
      let inputSize = 0;
      try {
        await configNode.connectionManager.readRawArea(0x81, 0, 0, 1);
        inputSize = 8;
        for (let i = 0; i < 8; i++) {
          addresses.push({ address: `IB${i}`, type: 'BYTE', size: 1, info: 'Input' });
        }
        for (let i = 0; i < 64; i++) {
          addresses.push({ address: `I${Math.floor(i / 8)}.${i % 8}`, type: 'BOOL', size: 0, info: 'Input' });
        }
      } catch { /* no input access */ }
      if (inputSize > 0) {
        areaBufferInfo.push({ areaCode: 0x81, dbNumber: 0, size: inputSize });
      }

      // Probe Outputs
      let outputSize = 0;
      try {
        await configNode.connectionManager.readRawArea(0x82, 0, 0, 1);
        outputSize = 8;
        for (let i = 0; i < 8; i++) {
          addresses.push({ address: `QB${i}`, type: 'BYTE', size: 1, info: 'Output' });
        }
        for (let i = 0; i < 64; i++) {
          addresses.push({ address: `Q${Math.floor(i / 8)}.${i % 8}`, type: 'BOOL', size: 0, info: 'Output' });
        }
      } catch { /* no output access */ }
      if (outputSize > 0) {
        areaBufferInfo.push({ areaCode: 0x82, dbNumber: 0, size: outputSize });
      }

      // Read current values from PLC
      try {
        // Read all area buffers once
        const areaCodeToKey = (areaCode: number, dbNumber: number): string => `${areaCode}:${dbNumber}`;
        const bufferCache = new Map<string, Buffer>();

        for (const info of areaBufferInfo) {
          const key = areaCodeToKey(info.areaCode, info.dbNumber);
          try {
            const buf = await configNode.connectionManager.readRawArea(info.areaCode, info.dbNumber, 0, info.size);
            bufferCache.set(key, buf);
          } catch { /* skip - buffer won't be available for this area */ }
        }

        // Extract values for each address
        for (const entry of addresses) {
          try {
            const parsed = parseAddress(entry.address);
            const areaCode = AREA_CODE_MAP[parsed.area];
            if (areaCode === undefined) continue;
            const dbNum = parsed.area === 'DB' ? parsed.dbNumber : 0;
            const key = areaCodeToKey(areaCode, dbNum);
            const buf = bufferCache.get(key);
            if (!buf) continue;
            entry.value = readValue(buf, parsed.offset, parsed.dataType, parsed.bitOffset);
          } catch { /* skip individual address */ }
        }
      } catch { /* value reading failed - addresses still returned without values */ }

      res.json({ addresses });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });
};

const BROWSE_TAGS_TIMEOUT_MS = 30000;
const MAX_BROWSE_VALUES = 500;

/** Reads named items in one go; those that fail are left out */
async function readValues(configNode: S7ConfigNode, names: string[]): Promise<Map<string, unknown>> {
  const values = new Map<string, unknown>();
  if (names.length === 0) return values;
  const items: S7ReadItem[] = names.map((name) => ({ name, address: parseAddress(name) }));
  try {
    const results = await configNode.connectionManager.execute((b) => b.read(items), BROWSE_TAGS_TIMEOUT_MS);
    for (const r of results) if (r.quality === 'good') values.set(r.name, r.value);
  } catch { /* the list still shows, without values */ }
  return values;
}

/**
 * Parses a TSAP written in hex: "0x0100", "0100" or "100", or the dotted form LOGO! Soft
 * Comfort and TIA Portal show ("01.00", high byte then low byte). Returns null for anything else.
 */
function parseTsap(text: string): number | null {
  const dotted = /^([0-9a-f]{1,2})\.([0-9a-f]{1,2})$/i.exec(text);
  if (dotted) return (parseInt(dotted[1], 16) << 8) | parseInt(dotted[2], 16);
  const hex = /^(?:0x)?([0-9a-f]{1,4})$/i.exec(text);
  return hex ? parseInt(hex[1], 16) : null;
}

/** The port each backend's protocol listens on, when none is set */
/** "0152-0013" (STEP 7's form), also "0152 0013", "01520013" or with 0x */
function parseSubnetId(text: string): [number, number] | null {
  const pair = /^(?:0x)?([0-9a-f]{1,4})\s*[-:.\s]\s*(?:0x)?([0-9a-f]{1,4})$/i.exec(text);
  if (pair) return [parseInt(pair[1], 16), parseInt(pair[2], 16)];
  const joined = /^(?:0x)?([0-9a-f]{4})([0-9a-f]{4})$/i.exec(text);
  return joined ? [parseInt(joined[1], 16), parseInt(joined[2], 16)] : null;
}

/** An MPI/PROFIBUS address (one byte) or an IPv4 address (four) */
function parseRoutingAddress(text: string): number[] | null {
  if (/^\d{1,3}$/.test(text)) {
    const n = Number(text);
    return n <= 126 ? [n] : null;
  }
  return isIPv4(text) ? text.split('.').map(Number) : null;
}

const DEFAULT_PORTS: Partial<Record<BackendType, number>> = { webapi: 443, fetchwrite: 2000 };

function validateConfig(cfg: {
  host: string;
  port: number;
  writePort?: number;
  tlsFingerprint?: string;
  rack: number;
  slot: number;
  localTSAP?: number;
  remoteTSAP?: number;
  connectionTimeout?: number;
  requestTimeout?: number;
  reconnectInterval?: number;
  maxReconnectInterval?: number;
}): string | null {
  if (!cfg.host || typeof cfg.host !== 'string' || cfg.host.trim() === '') {
    return 'host is required';
  }
  if (!Number.isInteger(cfg.port) || cfg.port < 1 || cfg.port > 65535) {
    return `invalid port: ${cfg.port}`;
  }
  if (cfg.writePort !== undefined && (!Number.isInteger(cfg.writePort) || cfg.writePort < 1 || cfg.writePort > 65535)) {
    return `invalid write port: ${cfg.writePort}`;
  }
  if (cfg.tlsFingerprint !== undefined && cfg.tlsFingerprint.replace(/[\s:]/g, '').search(/^[0-9a-f]{64}$/i) !== 0) {
    return 'invalid certificate fingerprint (expected the SHA-256 fingerprint: 64 hex digits, colons allowed)';
  }
  if (!Number.isInteger(cfg.rack) || cfg.rack < 0 || cfg.rack > 7) {
    return `invalid rack: ${cfg.rack} (expected 0-7)`;
  }
  if (!Number.isInteger(cfg.slot) || cfg.slot < 0 || cfg.slot > 31) {
    return `invalid slot: ${cfg.slot} (expected 0-31)`;
  }
  if (cfg.localTSAP !== undefined && (Number.isNaN(cfg.localTSAP) || cfg.localTSAP < 0 || cfg.localTSAP > 0xffff)) {
    return `invalid localTSAP`;
  }
  if (cfg.remoteTSAP !== undefined && (Number.isNaN(cfg.remoteTSAP) || cfg.remoteTSAP < 0 || cfg.remoteTSAP > 0xffff)) {
    return `invalid remoteTSAP`;
  }
  for (const name of ['connectionTimeout', 'requestTimeout', 'reconnectInterval', 'maxReconnectInterval'] as const) {
    const ms = cfg[name];
    if (ms !== undefined && (!Number.isInteger(ms) || ms < 1)) {
      return `invalid ${name}: ${ms} (expected a whole number of ms, 1 or more)`;
    }
  }
  return null;
}

function addDbAddresses(
  addresses: Array<{ address: string; type: string; size: number; info?: string; value?: unknown }>,
  dbNum: number,
  dbSize: number,
): void {
  const info = `DB${dbNum} (${dbSize} bytes)`;

  // Generate common typed addresses for the DB
  for (let offset = 0; offset + 4 <= dbSize; offset += 4) {
    addresses.push({ address: `DB${dbNum},REAL${offset}`, type: 'REAL', size: 4, info });
  }
  for (let offset = 0; offset + 4 <= dbSize; offset += 4) {
    addresses.push({ address: `DB${dbNum},DINT${offset}`, type: 'DINT', size: 4, info });
  }
  for (let offset = 0; offset + 2 <= dbSize; offset += 2) {
    addresses.push({ address: `DB${dbNum},INT${offset}`, type: 'INT', size: 2, info });
  }
  for (let offset = 0; offset + 2 <= dbSize; offset += 2) {
    addresses.push({ address: `DB${dbNum},WORD${offset}`, type: 'WORD', size: 2, info });
  }
  for (let offset = 0; offset < dbSize; offset++) {
    addresses.push({ address: `DB${dbNum},BYTE${offset}`, type: 'BYTE', size: 1, info });
  }
  for (let offset = 0; offset < Math.min(dbSize, 32); offset++) {
    for (let bit = 0; bit < 8; bit++) {
      addresses.push({ address: `DB${dbNum},BOOL${offset}.${bit}`, type: 'BOOL', size: 0, info });
    }
  }
}
