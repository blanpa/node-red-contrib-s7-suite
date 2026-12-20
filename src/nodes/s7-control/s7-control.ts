import { NodeAPI, Node, NodeDef, NodeMessage } from 'node-red';
import { S7ConfigNode } from '../s7-config/s7-config-types';
import { createStatusUpdater } from '../shared/status-helper';
import { handleConnectionAction } from '../shared/connection-action';
import { s7Details } from '../shared/msg-details';
import { IS7Backend } from '../../backend/s7-backend.interface';
import { S7BlockType } from '../../types/s7-browse';

/** A block upload can take many round trips on a slow link (an MPI gateway, say) */
const UPLOAD_TIMEOUT_MS = 60000;

const BLOCK_TYPES: readonly S7BlockType[] = ['OB', 'DB', 'SDB', 'FC', 'SFC', 'FB', 'SFB'];

interface S7ControlNodeDef extends NodeDef {
  server: string;
  action: string;
  /** The block to upload, e.g. "DB1" or "FC10" */
  block?: string;
}

interface ActionContext {
  backend: IS7Backend;
  msg: Record<string, unknown>;
  config: S7ControlNodeDef;
}

interface ControlAction {
  /** The backend method it needs, for the "not supported" message */
  method: keyof IS7Backend;
  /** What it does, for messages */
  label: string;
  timeoutMs?: number;
  /** Runs the action; returns the fields added to msg.payload, or a whole new msg.payload */
  run(ctx: ActionContext): Promise<{ fields?: Record<string, unknown>; payload?: unknown; extra?: Record<string, unknown> }>;
}

/** Parses "DB1", "fc 10" or "OB1" into a block type and number. */
function parseBlock(text: unknown): { type: S7BlockType; number: number } {
  const m = /^\s*(OB|DB|SDB|FC|SFC|FB|SFB)\s*(\d+)\s*$/i.exec(String(text ?? ''));
  if (!m) {
    throw new Error(`Upload needs a block such as DB1, FC10 or OB1 in the node or msg.block (got ${JSON.stringify(text ?? '')})`);
  }
  const type = m[1].toUpperCase() as S7BlockType;
  if (!BLOCK_TYPES.includes(type)) throw new Error(`Unknown block type ${m[1]}`);
  return { type, number: parseInt(m[2], 10) };
}

/** msg.time as a Date: a Date, milliseconds since 1970 or an ISO string. Missing means now. */
function timeFrom(value: unknown): Date {
  if (value === undefined || value === null || value === '') return new Date();
  const time = value instanceof Date ? value : new Date(typeof value === 'number' ? value : String(value));
  if (Number.isNaN(time.getTime())) {
    throw new Error(`msg.time must be a Date, milliseconds since 1970 or an ISO date string (got ${JSON.stringify(value)})`);
  }
  return time;
}

const ACTIONS: Record<string, ControlAction> = {
  start: {
    method: 'plcStart', label: 'Start',
    run: async ({ backend }) => { await backend.plcStart!(); return {}; },
  },
  stop: {
    method: 'plcStop', label: 'Stop',
    run: async ({ backend }) => { await backend.plcStop!(); return {}; },
  },
  coldstart: {
    method: 'plcColdStart', label: 'Cold start',
    run: async ({ backend }) => { await backend.plcColdStart!(); return {}; },
  },
  mode: {
    method: 'getOperatingMode', label: 'Reading the operating mode',
    run: async ({ backend }) => ({ fields: { mode: await backend.getOperatingMode!() } }),
  },
  info: {
    method: 'readCpuInfo', label: 'Reading the CPU info',
    run: async ({ backend }) => ({ fields: { ...(await backend.readCpuInfo!()) } }),
  },
  readclock: {
    method: 'readClock', label: 'Reading the clock',
    run: async ({ backend }) => ({ fields: { time: await backend.readClock!() } }),
  },
  setclock: {
    method: 'writeClock', label: 'Setting the clock',
    run: async ({ backend, msg }) => {
      const time = timeFrom(msg.time);
      await backend.writeClock!(time);
      return { fields: { time } };
    },
  },
  diagbuffer: {
    method: 'readDiagBuffer', label: 'Reading the diagnostic buffer',
    run: async ({ backend }) => ({ fields: { entries: await backend.readDiagBuffer!() } }),
  },
  upload: {
    method: 'uploadBlock', label: 'Uploading a block', timeoutMs: UPLOAD_TIMEOUT_MS,
    run: async ({ backend, msg, config }) => {
      const block = parseBlock(msg.block !== undefined && msg.block !== '' ? msg.block : config.block);
      const data = await backend.uploadBlock!(block.type, block.number);
      // The block itself is the payload, ready for a file node; msg.block names it
      return { payload: data, extra: { block: `${block.type}${block.number}` } };
    },
  },
};
// reset is the old name for a cold start
ACTIONS.reset = ACTIONS.coldstart;

export = function (RED: NodeAPI): void {
  function S7ControlNodeConstructor(this: Node, config: S7ControlNodeDef): void {
    RED.nodes.createNode(this, config);

    const serverNode = RED.nodes.getNode(config.server) as S7ConfigNode | null;
    if (!serverNode) {
      this.status({ fill: 'red', shape: 'ring', text: 'no config' });
      return;
    }

    serverNode.registerChildNode(this);

    const updateStatus = createStatusUpdater(this);

    serverNode.connectionManager.on('stateChanged', updateStatus);
    updateStatus({ newState: serverNode.connectionManager.getState() });

    this.on('input', async (msg: NodeMessage, _send, done) => {
      const send = _send || ((m: NodeMessage) => this.send(m));
      const started = Date.now();

      // msg.action (with Dynamic control on) acts on the connection and does no PLC I/O
      if (await handleConnectionAction(serverNode, msg, send, done)) return;

      try {
        // A string payload names the action; anything else (an inject's timestamp) uses the node's
        const fromMsg = typeof msg.payload === 'string' && msg.payload.trim() !== '' ? msg.payload : undefined;
        const name = (fromMsg ?? config.action ?? 'stop').trim().toLowerCase();
        const action = ACTIONS[name];
        if (!action) {
          done(new Error(`Unknown action: ${name}. Use ${Object.keys(ACTIONS).join(', ')}.`));
          return;
        }

        const backend = serverNode.connectionManager.getBackend();
        if (typeof backend[action.method] !== 'function') {
          const backendName = serverNode.s7Config?.backend ?? 'current';
          done(new Error(`${action.label} isn't supported by the ${backendName} backend.`));
          return;
        }

        const ctx: ActionContext = { backend, msg: msg as Record<string, unknown>, config };
        const result = await serverNode.connectionManager.execute(() => action.run(ctx), action.timeoutMs);

        const out: Record<string, unknown> = {
          ...msg,
          ...result.extra,
          payload: 'payload' in result ? result.payload : { action: name, success: true, ...result.fields },
          // Replaces any msg.s7 from an earlier S7 node, which would describe that node's work
          s7: s7Details(serverNode, 'control', started),
        };
        send(out as NodeMessage);
        done();
      } catch (err) {
        done(err instanceof Error ? err : new Error(String(err)));
      }
    });

    this.on('close', () => {
      if (serverNode) {
        serverNode.deregisterChildNode(this);
        serverNode.connectionManager.removeListener('stateChanged', updateStatus);
      }
    });
  }

  RED.nodes.registerType('s7-control', S7ControlNodeConstructor);
};
