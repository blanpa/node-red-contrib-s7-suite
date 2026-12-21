import * as https from 'https';
import * as tls from 'tls';
import { Duplex } from 'stream';
import { S7Error, S7ErrorCode } from '../utils/error-codes';

/**
 * A JSON-RPC 2.0 client for the SIMATIC S7-1500 / S7-1200 Web API (POST https://<plc>/api/jsonrpc).
 * It logs in with Api.Login and sends the token as X-Auth-Token. Several calls can go in one
 * request (a JSON array); each gets its own result or error.
 *
 * A PLC's certificate is usually its own (self-signed). It is trusted if its SHA-256 fingerprint
 * is the one configured; without one, it must be signed by a CA the server trusts. The fingerprint
 * is checked before anything is sent, so the password never goes to another server.
 */

export interface WebApiOptions {
  host: string;
  port: number;
  user: string;
  password: string;
  /** SHA-256 fingerprint of the certificate to trust (hex, with or without colons) */
  fingerprint?: string;
  connectTimeout: number;
  requestTimeout: number;
}

export interface RpcCall {
  method: string;
  params?: Record<string, unknown>;
}

export interface RpcResult {
  result?: unknown;
  error?: { code: number; message: string };
}

/** Web API error codes (Siemens Web server manual, Web API; ApiErrorCode of Siemens' .NET client) */
const RPC_ERRORS: Record<number, string> = {
  1: 'internal error',
  2: 'permission denied',
  3: 'system is busy',
  4: 'no resources',
  5: 'system is read-only',
  6: 'not accepted',
  7: 'partner PLC not accessible',
  100: 'login failed',
  101: 'already authenticated',
  102: 'password expired',
  103: 'new password does not follow the policy',
  104: 'new password matches the old one',
  105: 'infrastructure error (UMC server)',
  200: 'address does not exist',
  201: 'invalid address',
  202: 'not a structure',
  203: 'invalid array index',
  204: 'unsupported address',
  205: 'address is read-only',
  900: 'invalid timestamp',
  901: 'timestamp out of range',
  902: 'invalid time rule',
  903: 'invalid UTC offset',
  [-32600]: 'invalid request',
  [-32601]: 'method not found',
  [-32602]: 'invalid params',
  [-32700]: 'parse error',
};

export const PERMISSION_DENIED = 2;

/**
 * A session ends after 120 s without a call. Permission denied sooner than this after the token
 * last worked means the user lacks the right, not that the session ended.
 */
const SESSION_SURELY_ALIVE_MS = 100_000;

/** "Invalid address (201)" style text for an error */
export function describeRpcError(error: { code: number; message?: string }): string {
  return `${RPC_ERRORS[error.code] ?? error.message ?? 'error'} (${error.code})`;
}

const normalizeFingerprint = (fp: string): string => fp.replace(/[^0-9a-f]/gi, '').toUpperCase();

/** As OpenSSL and browsers show it: AB:CD:... */
const formatFingerprint = (fp: string): string => normalizeFingerprint(fp).replace(/(..)(?!$)/g, '$1:');

/** TLS errors that mean the certificate isn't trusted, as opposed to a network problem */
const CERT_ERRORS = /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ALTNAME|UNABLE_TO_GET_ISSUER/;

/**
 * An agent that trusts exactly one certificate, by fingerprint. Node's http client waits for the
 * socket from createConnection, so the request goes out only after the check.
 */
class PinnedAgent extends https.Agent {
  constructor(private readonly fingerprint: string, options: https.AgentOptions) {
    super(options);
  }

  createConnection(
    options: https.RequestOptions,
    callback?: (err: Error | null, stream: Duplex) => void,
  ): Duplex | null | undefined {
    // No session from the agent's cache: a resumed session may not show the certificate
    const socket = tls.connect({ ...(options as tls.ConnectionOptions), rejectUnauthorized: false, session: undefined });
    const fail = (err: Error): void => callback?.(err, undefined as never);
    socket.once('error', fail);
    socket.once('secureConnect', () => {
      socket.removeListener('error', fail);
      const presented = socket.getPeerCertificate().fingerprint256 ?? '';
      if (normalizeFingerprint(presented) !== normalizeFingerprint(this.fingerprint)) {
        socket.destroy();
        fail(new S7Error(
          S7ErrorCode.CONNECTION_FAILED,
          `The PLC's certificate has fingerprint ${formatFingerprint(presented)}, not the one configured. `
          + 'If the PLC got a new certificate, enter the new fingerprint.',
        ));
        return;
      }
      callback?.(null, socket);
    });
    // The request waits for the callback, so nothing is sent before the check
    return undefined;
  }
}

export class WebApiClient {
  private agent: https.Agent;
  private token: string | null = null;
  private nextId = 1;
  /** When the token last worked: at login, or a request without permission denied */
  private tokenWorked = 0;

  constructor(private readonly options: WebApiOptions) {
    const agentOptions: https.AgentOptions = { keepAlive: true, maxSockets: 1, maxCachedSessions: 0 };
    this.agent = options.fingerprint
      ? new PinnedAgent(options.fingerprint, agentOptions)
      : new https.Agent(agentOptions);
  }

  get loggedIn(): boolean {
    return this.token !== null;
  }

  /** Logs in; a wrong user or password is a CONNECTION_FAILED error */
  async login(): Promise<void> {
    this.token = null;
    const [answer] = await this.send([{
      method: 'Api.Login',
      params: { user: this.options.user, password: this.options.password },
    }], this.options.connectTimeout);
    if (answer.error) {
      const hint = answer.error.code === 100
        ? ' (check the user and password; after several failed logins the PLC refuses logins for a while)'
        : '';
      throw new S7Error(S7ErrorCode.CONNECTION_FAILED, `Web API login as "${this.options.user}" failed: ${describeRpcError(answer.error)}${hint}`);
    }
    const token = (answer.result as { token?: unknown } | undefined)?.token;
    if (typeof token !== 'string') throw new S7Error(S7ErrorCode.CONNECTION_FAILED, 'Web API login returned no token');
    this.token = token;
    this.tokenWorked = Date.now();
  }

  /** Logs out (best effort) and closes the connection */
  async close(): Promise<void> {
    if (this.token) {
      await this.send([{ method: 'Api.Logout' }], 1000).catch(() => undefined);
    }
    this.token = null;
    this.agent.destroy();
  }

  /**
   * Sends calls in one request, logged in. A session the PLC has ended (after 120 s without a
   * call) shows as permission denied, as a missing right does. Only when the session may have
   * ended does it log out, log in again and resend once: logging in on every denied call would
   * use up the PLC's sessions (and, up to FW V3.0, fill its diagnostic buffer).
   */
  async call(calls: RpcCall[]): Promise<RpcResult[]> {
    if (!this.token) throw new S7Error(S7ErrorCode.DISCONNECTED, 'Not logged in to the Web API');
    let answers = await this.send(calls, this.options.requestTimeout);
    const denied = (list: RpcResult[]): boolean => list.some((a) => a.error?.code === PERMISSION_DENIED);
    if (denied(answers) && Date.now() - this.tokenWorked >= SESSION_SURELY_ALIVE_MS) {
      await this.send([{ method: 'Api.Logout' }], 1000).catch(() => undefined);
      await this.login();
      answers = await this.send(calls, this.options.requestTimeout);
    }
    if (!denied(answers)) this.tokenWorked = Date.now();
    return answers;
  }

  /** Sends one call and returns its result, or throws its error with `code` */
  async callOne(call: RpcCall, code: S7ErrorCode): Promise<unknown> {
    const [answer] = await this.call([call]);
    if (answer.error) throw new S7Error(code, `${call.method} failed: ${describeRpcError(answer.error)}`);
    return answer.result;
  }

  private send(calls: RpcCall[], timeoutMs: number): Promise<RpcResult[]> {
    const ids = calls.map(() => this.nextId++);
    const body = JSON.stringify(calls.map((c, i) => ({
      jsonrpc: '2.0', id: ids[i], method: c.method, ...(c.params && { params: c.params }),
    })));
    const { host, port } = this.options;

    return new Promise<RpcResult[]>((resolve, reject) => {
      const req = https.request({
        host,
        port,
        method: 'POST',
        path: '/api/jsonrpc',
        agent: this.agent,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          ...(this.token && { 'X-Auth-Token': this.token }),
        },
      }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('error', (err) => reject(this.networkError(err)));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode !== 200) {
            reject(new S7Error(S7ErrorCode.READ_FAILED, `Web API answered HTTP ${res.statusCode}${text ? `: ${text.slice(0, 200)}` : ''}`));
            return;
          }
          let parsed: unknown;
          try {
            parsed = JSON.parse(text);
          } catch {
            reject(new S7Error(S7ErrorCode.READ_FAILED, 'Web API answered with something that is not JSON'));
            return;
          }
          const list = (Array.isArray(parsed) ? parsed : [parsed]) as Array<RpcResult & { id?: number }>;
          // Answers to a bulk request may come in any order
          resolve(ids.map((id, i) => list.find((a) => a.id === id) ?? (list.length === calls.length ? list[i] : {
            error: { code: -1, message: 'no answer for this call' },
          })));
        });
      });
      req.setTimeout(timeoutMs, () => {
        req.destroy(new S7Error(S7ErrorCode.REQUEST_TIMEOUT, `Web API: no answer within ${timeoutMs} ms`));
      });
      req.on('error', (err) => {
        if (err instanceof S7Error) {
          reject(err);
        } else if (CERT_ERRORS.test((err as NodeJS.ErrnoException).code ?? '') || CERT_ERRORS.test(err.message)) {
          this.untrusted(err).then(reject, reject);
        } else {
          reject(this.networkError(err));
        }
      });
      req.end(body);
    });
  }

  /** The certificate isn't trusted: say so, with its fingerprint, so it can be trusted on purpose */
  private async untrusted(err: Error): Promise<S7Error> {
    const fingerprint = await new Promise<string>((resolve) => {
      const socket = tls.connect({ host: this.options.host, port: this.options.port, rejectUnauthorized: false }, () => {
        resolve(socket.getPeerCertificate().fingerprint256 ?? '');
        socket.destroy();
      });
      socket.on('error', () => resolve(''));
      socket.setTimeout(this.options.connectTimeout, () => {
        socket.destroy();
        resolve('');
      });
    });
    const how = fingerprint
      ? ` If it is the PLC's own certificate, enter its fingerprint ${formatFingerprint(fingerprint)} as the connection's Certificate fingerprint to trust it.`
      : '';
    return new S7Error(S7ErrorCode.CONNECTION_FAILED, `The PLC's certificate is not trusted (${err.message}).${how}`, err);
  }

  private networkError(err: Error): S7Error {
    return new S7Error(
      this.token ? S7ErrorCode.DISCONNECTED : S7ErrorCode.CONNECTION_FAILED,
      `Web API: cannot reach ${this.options.host}:${this.options.port}: ${err.message}`,
      err,
    );
  }
}
