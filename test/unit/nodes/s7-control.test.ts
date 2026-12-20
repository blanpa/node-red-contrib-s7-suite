import { EventEmitter } from 'events';
import { ConnectionManager } from '../../../src/core/connection-manager';
import { MockBackend } from '../../helpers/mock-backend';

import s7ControlModule = require('../../../src/nodes/s7-control/s7-control');

describe('s7-control node', () => {
  let registeredType: string;
  let constructorFn: Function;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let mockBackend: MockBackend & Record<string, any>;
  let connManager: ConnectionManager;

  const mockRED = {
    nodes: {
      createNode: jest.fn(),
      registerType: jest.fn((type: string, constructor: Function) => {
        registeredType = type;
        constructorFn = constructor;
      }),
      getNode: jest.fn(),
    },
  };

  function createServerNode() {
    mockBackend = new MockBackend();
    connManager = new ConnectionManager(mockBackend, {
      host: '192.168.1.100', port: 102, rack: 0, slot: 1, plcType: 'S7-1200', backend: 'snap7',
    });
    return {
      name: 'PLC 1', connectionManager: connManager, s7Config: { backend: 'nodes7' },
      registerChildNode: jest.fn(), deregisterChildNode: jest.fn(),
    };
  }

  function createNodeContext() {
    return Object.assign(new EventEmitter(), { status: jest.fn(), send: jest.fn(), error: jest.fn() });
  }

  async function run(msg: Record<string, unknown>, action = 'stop') {
    const node = createNodeContext();
    constructorFn.call(node, { id: 'ctl1', type: 's7-control', server: 'config1', action });
    const send = jest.fn();
    const done = jest.fn();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (node as any).listeners('input')[0](msg, send, done);
    return { send, done };
  }

  beforeEach(async () => {
    jest.clearAllMocks();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    s7ControlModule(mockRED as any);
    mockRED.nodes.getNode.mockReturnValue(createServerNode());
    await connManager.connect();
  });

  afterEach(async () => {
    await connManager.disconnect();
  });

  it('registers the s7-control type', () => {
    expect(registeredType).toBe('s7-control');
  });

  it('runs the configured command and sets msg.s7, replacing one from an earlier S7 node', async () => {
    mockBackend.plcStop = jest.fn().mockResolvedValue(undefined);
    const { send, done } = await run({ _msgid: '1', s7: { op: 'read', address: 'DB1,INT0' } });
    expect(mockBackend.plcStop).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith({
      _msgid: '1',
      payload: { action: 'stop', success: true },
      s7: { op: 'control', server: 'PLC 1', timestamp: expect.any(Number), durationMs: expect.any(Number) },
    });
    expect(done).toHaveBeenCalledWith();
  });

  it('takes the command from msg.payload', async () => {
    mockBackend.plcStart = jest.fn().mockResolvedValue(undefined);
    const { send } = await run({ _msgid: '1', payload: 'start' });
    expect(mockBackend.plcStart).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].payload).toEqual({ action: 'start', success: true });
  });

  it('refuses when the backend has no CPU control, and sends nothing', async () => {
    const { send, done } = await run({ _msgid: '1' });
    expect(send).not.toHaveBeenCalled();
    expect(done.mock.calls[0][0].message).toBe("Stop isn't supported by the nodes7 backend.");
  });

  it('refuses an unknown command', async () => {
    const { send, done } = await run({ _msgid: '1', payload: 'explode' });
    expect(send).not.toHaveBeenCalled();
    expect(done.mock.calls[0][0].message).toMatch(/^Unknown action: explode/);
  });

  it('reports a command the PLC refuses, and sends nothing', async () => {
    mockBackend.plcStop = jest.fn().mockRejectedValue(new Error('PlcStop failed: CPU : Cannot stop PLC'));
    const { send, done } = await run({ _msgid: '1' });
    expect(send).not.toHaveBeenCalled();
    expect(done.mock.calls[0][0].message).toBe('PlcStop failed: CPU : Cannot stop PLC');
  });

  it('runs the configured action when msg.payload is not a string (an inject timestamp)', async () => {
    mockBackend.plcStop = jest.fn().mockResolvedValue(undefined);
    const { send, done } = await run({ _msgid: '1', payload: 1791100000000 });
    expect(mockBackend.plcStop).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].payload).toEqual({ action: 'stop', success: true });
    expect(done).toHaveBeenCalledWith();
  });

  it('fails while disconnected instead of sending the command', async () => {
    mockBackend.plcStop = jest.fn().mockResolvedValue(undefined);
    await connManager.disconnect();
    const { send, done } = await run({ _msgid: '1' });
    expect(mockBackend.plcStop).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(done.mock.calls[0][0].message).toBe('Not connected');
  });

  it('reads the operating mode', async () => {
    mockBackend.getOperatingMode = jest.fn().mockResolvedValue('run');
    const { send } = await run({ _msgid: '1' }, 'mode');
    expect(send.mock.calls[0][0].payload).toEqual({ action: 'mode', success: true, mode: 'run' });
  });

  it('reads the CPU info', async () => {
    mockBackend.readCpuInfo = jest.fn().mockResolvedValue({ orderCode: '6ES7 315-2EH14-0AB0', firmware: 'V3.2.6' });
    const { send } = await run({ _msgid: '1', payload: 'info' });
    expect(send.mock.calls[0][0].payload).toEqual({
      action: 'info', success: true, orderCode: '6ES7 315-2EH14-0AB0', firmware: 'V3.2.6',
    });
  });

  it('reads the clock', async () => {
    const time = new Date('2026-12-20T10:00:00Z');
    mockBackend.readClock = jest.fn().mockResolvedValue(time);
    const { send } = await run({ _msgid: '1' }, 'readclock');
    expect(send.mock.calls[0][0].payload).toEqual({ action: 'readclock', success: true, time });
  });

  it('sets the clock to msg.time', async () => {
    mockBackend.writeClock = jest.fn().mockResolvedValue(undefined);
    const { send } = await run({ _msgid: '1', time: '2026-12-20T10:00:00Z' }, 'setclock');
    const time = new Date('2026-12-20T10:00:00Z');
    expect(mockBackend.writeClock).toHaveBeenCalledWith(time);
    expect(send.mock.calls[0][0].payload).toEqual({ action: 'setclock', success: true, time });
  });

  it('sets the clock to now without msg.time', async () => {
    mockBackend.writeClock = jest.fn().mockResolvedValue(undefined);
    const before = Date.now();
    await run({ _msgid: '1' }, 'setclock');
    const set = (mockBackend.writeClock as jest.Mock).mock.calls[0][0] as Date;
    expect(set.getTime()).toBeGreaterThanOrEqual(before);
    expect(set.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it('refuses a msg.time that is not a date', async () => {
    mockBackend.writeClock = jest.fn().mockResolvedValue(undefined);
    const { done } = await run({ _msgid: '1', time: 'soon' }, 'setclock');
    expect(mockBackend.writeClock).not.toHaveBeenCalled();
    expect(done.mock.calls[0][0].message).toMatch(/^msg.time must be a Date/);
  });

  it('reads the diagnostic buffer', async () => {
    const entries = [{ id: 0x4302, idHex: '16#4302', eventClass: 4, time: null, info: '00' }];
    mockBackend.readDiagBuffer = jest.fn().mockResolvedValue(entries);
    const { send } = await run({ _msgid: '1' }, 'diagbuffer');
    expect(send.mock.calls[0][0].payload).toEqual({ action: 'diagbuffer', success: true, entries });
  });

  it('uploads the node\'s block as the payload, naming it in msg.block', async () => {
    const data = Buffer.from([0x70, 0x70, 0x01]);
    mockBackend.uploadBlock = jest.fn().mockResolvedValue(data);
    const node = createNodeContext();
    constructorFn.call(node, { id: 'ctl1', type: 's7-control', server: 'config1', action: 'upload', block: 'fc 10' });
    const send = jest.fn();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (node as any).listeners('input')[0]({ _msgid: '1' }, send, jest.fn());
    expect(mockBackend.uploadBlock).toHaveBeenCalledWith('FC', 10);
    expect(send.mock.calls[0][0].payload).toBe(data);
    expect(send.mock.calls[0][0].block).toBe('FC10');
  });

  it('takes the block to upload from msg.block', async () => {
    mockBackend.uploadBlock = jest.fn().mockResolvedValue(Buffer.alloc(0));
    await run({ _msgid: '1', block: 'DB7' }, 'upload');
    expect(mockBackend.uploadBlock).toHaveBeenCalledWith('DB', 7);
  });

  it('refuses an upload without a block', async () => {
    mockBackend.uploadBlock = jest.fn();
    const { done } = await run({ _msgid: '1' }, 'upload');
    expect(mockBackend.uploadBlock).not.toHaveBeenCalled();
    expect(done.mock.calls[0][0].message).toMatch(/^Upload needs a block such as DB1/);
  });
});
