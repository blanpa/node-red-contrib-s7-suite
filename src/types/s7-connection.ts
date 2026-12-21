import { Int64Mode } from './s7-address';

export type PlcType =
  'S7-200' | 'S7-200 SMART' | 'S7-300' | 'S7-400' | 'S7-1200' | 'S7-1500' | 'LOGO' | 'SINUMERIK' | 'S5';

export type BackendType = 'nodes7' | 'snap7' | 's7comm' | 'sim' | 'sinumerik' | 'fetchwrite' | 'webapi' | 'server';

export type ConnectionState =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'error';

export interface S7ConnectionConfig {
  host: string;
  port: number;
  rack: number;
  slot: number;
  plcType: PlcType;
  backend: BackendType;
  localTSAP?: number;
  remoteTSAP?: number;
  password?: string;
  connectionTimeout?: number;
  requestTimeout?: number;
  reconnectInterval?: number;
  maxReconnectInterval?: number;
  /**
   * How often (ms) to check the link while connected and idle, so a lost PLC is noticed without
   * waiting for the next request. Defaults to 2000; 0 disables the check.
   */
  healthCheckInterval?: number;
  /**
   * When true, enables verbose backend protocol logging (nodes7 trace output).
   * Defaults to false so normal poll/read traffic is not logged to stdout.
   */
  debug?: boolean;
  /** How LINT and ULINT values are returned. Defaults to 'number'. */
  int64As?: Int64Mode;
  /**
   * When false, a failed connect or a lost link is not retried: the connection stays down until
   * connect() is called again. Defaults to true.
   */
  autoReconnect?: boolean;
  /** FETCH/WRITE: the port of the CP's WRITE connection (port is its FETCH connection). Unset, writes are refused. */
  writePort?: number;
  /** Web API: the user to log in as. "Anonymous" ("Everybody" before FW V3.1) for the anonymous user. */
  user?: string;
  /**
   * Web API: the SHA-256 fingerprint of the certificate to trust, for a PLC with its own
   * (self-signed) certificate. Unset, the certificate must be signed by a CA the server trusts.
   */
  tlsFingerprint?: string;
  /** s7comm and sinumerik: reach a CPU in another S7 subnet through the CPU or CP at `host` (rack and slot are that CPU's) */
  routing?: S7Routing;
  /** server: what Node-RED offers to the PLCs and HMIs that connect to it (`host` and `port` are where it listens) */
  server?: S7ServerSettings;
}

/**
 * S7 routing: the CPU or CP we connect to passes the connection on to a CPU in another S7 subnet
 * (MPI, PROFIBUS or another Ethernet), as STEP 7 does for "PG routing". The gateway needs the
 * networks in its downloaded hardware configuration, so it knows the way.
 */
export interface S7Routing {
  /** The target subnet's S7 subnet ID as STEP 7 shows it: "0152-0013" is [0x0152, 0x0013] */
  subnetId: [number, number];
  /** The target's address in that subnet: one byte (MPI or PROFIBUS address) or the four bytes of an IP address */
  address: number[];
  /** Rack and slot of the target CPU */
  rack: number;
  slot: number;
}

/** The memory and access rules of the server backend */
export interface S7ServerSettings {
  /** Data blocks and their sizes in bytes */
  dbs: Array<{ number: number; size: number }>;
  /** Sizes of the bit memory, inputs and outputs in bytes, and the number of counters and timers */
  m: number;
  i: number;
  q: number;
  c: number;
  t: number;
  /** Connected PLCs and HMIs may read but not write */
  readOnly: boolean;
  /** The IP addresses that may connect; empty for any */
  allowedClients: string[];
}

/** The connection's state and its most recent error, for msg.action "status". */
export interface ConnectionStatus {
  state: ConnectionState;
  /** When the connection entered its current state (ms since 1970). */
  since: number;
  /** The most recent connect failure or lost link, kept after the connection recovers. */
  lastError: string | null;
  /** When lastError happened (ms since 1970). */
  lastErrorAt: number | null;
}

export const PLC_DEFAULT_SLOTS: Record<PlcType, number> = {
  'S7-200': 1,
  'S7-200 SMART': 1,
  'S7-300': 2,
  'S7-400': 3,
  'S7-1200': 1,
  'S7-1500': 1,
  'LOGO': 1,
  // The NCK of an 840D sl; its PLC part is slot 2, an 840D powerline's NCK slot 3
  'SINUMERIK': 4,
  // No rack or slot over FETCH/WRITE
  'S5': 0,
};
