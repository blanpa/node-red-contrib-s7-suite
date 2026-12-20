import { Socket } from 'net';
import { S7Error, S7ErrorCode } from '../utils/error-codes';

/**
 * Says how long the first complete answer in `received` is: its length in bytes, or 0 while more
 * is needed. It sees everything received since the request was sent.
 */
export type FrameLength = (received: Buffer) => number;

interface Pending {
  frameLength: FrameLength;
  resolve: (frame: Buffer) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * One TCP connection that sends a request and waits for its answer, one at a time, for the
 * protocols we speak ourselves (FETCH/WRITE, S7comm). The connection manager queues requests, so
 * there is never more than one in flight. A lost connection fails the request waiting on it with
 * DISCONNECTED and turns `connected` false, which the connection manager's health check notices.
 */
export class TcpLink {
  private socket: Socket | null = null;
  private received: Buffer = Buffer.alloc(0);
  private pending: Pending | null = null;

  /** `name` labels errors, e.g. "FETCH/WRITE" */
  constructor(private readonly name: string) {}

  get connected(): boolean {
    return this.socket !== null && !this.socket.destroyed;
  }

  connect(host: string, port: number, timeoutMs: number): Promise<void> {
    this.close();
    const socket = new Socket();
    this.socket = socket;
    this.received = Buffer.alloc(0);
    socket.setNoDelay(true);

    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new S7Error(S7ErrorCode.CONNECTION_TIMEOUT, `${this.name}: no answer from ${host}:${port} within ${timeoutMs} ms`));
      }, timeoutMs);
      socket.once('connect', () => {
        clearTimeout(timer);
        resolve();
      });
      socket.once('error', (err) => {
        clearTimeout(timer);
        reject(new S7Error(S7ErrorCode.CONNECTION_FAILED, `${this.name}: cannot connect to ${host}:${port}: ${err.message}`, err));
      });
      socket.on('data', (data) => this.onData(socket, data));
      socket.on('close', () => this.onClose(socket));
      // After the connect, an error is followed by 'close', which fails what is waiting
      socket.on('error', () => undefined);
      socket.connect(port, host);
    });
  }

  /** Sends `data` and resolves with the answer, as long as `frameLength` says it is. */
  request(data: Buffer, frameLength: FrameLength, timeoutMs: number): Promise<Buffer> {
    const socket = this.socket;
    if (!socket || socket.destroyed) {
      return Promise.reject(new S7Error(S7ErrorCode.DISCONNECTED, `${this.name}: not connected`));
    }
    if (this.pending) {
      return Promise.reject(new S7Error(S7ErrorCode.READ_FAILED, `${this.name}: a request is already waiting for its answer`));
    }
    return new Promise<Buffer>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending = null;
        // An answer that arrives after this would be taken for the next request's: drop the link
        this.close();
        reject(new S7Error(S7ErrorCode.REQUEST_TIMEOUT, `${this.name}: no answer within ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending = { frameLength, resolve, reject, timer };
      this.received = Buffer.alloc(0);
      socket.write(data);
    });
  }

  close(): void {
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      socket.removeAllListeners('data');
      socket.destroy();
      this.onClose(socket);
    }
  }

  private onData(socket: Socket, data: Buffer): void {
    if (socket !== this.socket) return;
    this.received = this.received.length === 0 ? data : Buffer.concat([this.received, data]);
    const pending = this.pending;
    if (!pending) return; // nothing asked for it: an answer to a request that timed out
    let length: number;
    try {
      length = pending.frameLength(this.received);
    } catch (err) {
      this.finish(pending);
      pending.reject(err instanceof Error ? err : new Error(String(err)));
      this.close();
      return;
    }
    if (length > 0 && this.received.length >= length) {
      const frame = this.received.subarray(0, length);
      this.received = this.received.subarray(length);
      this.finish(pending);
      pending.resolve(frame);
    }
  }

  private onClose(socket: Socket): void {
    if (this.socket === socket) this.socket = null;
    const pending = this.pending;
    if (pending) {
      this.finish(pending);
      pending.reject(new S7Error(S7ErrorCode.DISCONNECTED, `${this.name}: connection closed by the other side`));
    }
  }

  private finish(pending: Pending): void {
    clearTimeout(pending.timer);
    if (this.pending === pending) this.pending = null;
  }
}
