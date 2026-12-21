import { createServer, Server } from 'https';
import { AddressInfo } from 'net';

/**
 * A self-signed certificate for 127.0.0.1, for tests only (valid for 100 years). Its SHA-256
 * fingerprint is CERT_FINGERPRINT.
 */
export const TEST_CERT = `-----BEGIN CERTIFICATE-----
MIIBejCCASCgAwIBAgIUdGr6L8Zm9U/WQOKebYrVhJ3MBHQwCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJbG9jYWxob3N0MCAXDTI2MTIyMDE5NDMwNFoYDzIxMjYxMTI2
MTk0MzA0WjAUMRIwEAYDVQQDDAlsb2NhbGhvc3QwWTATBgcqhkjOPQIBBggqhkjO
PQMBBwNCAAQcKUMD6aJacMgFl7obsbDEXs4bifH2jvegJePwUM9E48HwWkDfbbXR
4ZctoUiFbiq5UJ8uZerTKjyKYkmm0I76o04wTDAdBgNVHQ4EFgQUzcxFPwOSNyME
E7T59oYpBQyivF0wDwYDVR0TAQH/BAUwAwEB/zAaBgNVHREEEzARhwR/AAABggls
b2NhbGhvc3QwCgYIKoZIzj0EAwIDSAAwRQIgHD6LjvB8/Xy+nCqQrCoxwVujiYMv
vwedGpwrQVLcPCsCIQC8inunhV6M6RG+t1IwkeyNq77Q9nwTh+bYYBCw9ytTXA==
-----END CERTIFICATE-----
`;

const TEST_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgo7Dp67miJpdqP7LL
ItzBRyMLj8p5RO3/Hpc/Sj026NChRANCAAQcKUMD6aJacMgFl7obsbDEXs4bifH2
jvegJePwUM9E48HwWkDfbbXR4ZctoUiFbiq5UJ8uZerTKjyKYkmm0I76
-----END PRIVATE KEY-----
`;

export const CERT_FINGERPRINT = '7F:AD:39:CC:76:FA:65:20:2A:5D:C5:E3:FC:BD:5C:45:4F:D9:17:53:21:57:7A:14:4B:5E:A9:8A:35:E5:3C:B6';

interface Call { jsonrpc: string; id: number; method: string; params?: Record<string, unknown> }

/**
 * A PLC's Web API: POST /api/jsonrpc, single or bulk. A method's handler returns its result, or
 * { error } for a JSON-RPC error. Api.Login checks the users and hands out tokens; every other
 * method but Api.Ping and Api.Logout needs a valid X-Auth-Token, else it answers error 2 (as the PLC does).
 */
export class FakeWebApi {
  port = 0;
  users: Record<string, string> = { Anonymous: '' };
  handlers: Record<string, (params: Record<string, unknown>) => unknown> = {};
  calls: Call[] = [];
  tokens = new Set<string>();
  requests = 0;
  private server: Server | null = null;
  private nextToken = 1;

  async start(): Promise<void> {
    this.server = createServer({ cert: TEST_CERT, key: TEST_KEY }, (req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        this.requests++;
        if (req.method !== 'POST' || req.url !== '/api/jsonrpc') {
          res.writeHead(404).end();
          return;
        }
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Call | Call[];
        const token = req.headers['x-auth-token'] as string | undefined;
        const list = Array.isArray(body) ? body : [body];
        const answers = list.map((call) => this.answer(call, token));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(Array.isArray(body) ? answers : answers[0]));
      });
    });
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', () => resolve()));
    this.port = (this.server.address() as AddressInfo).port;
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }

  /** Ends every session, as the PLC does after two idle minutes */
  expireSessions(): void {
    this.tokens.clear();
  }

  /** Drops the open connections */
  dropConnections(): void {
    this.server?.closeAllConnections();
  }

  private answer(call: Call, token: string | undefined): Record<string, unknown> {
    this.calls.push(call);
    const reply = (r: unknown): Record<string, unknown> => ({ jsonrpc: '2.0', id: call.id, ...(r as object) });
    if (call.method === 'Api.Login') {
      const { user, password } = call.params as { user: string; password: string };
      if (this.users[user] !== password) return reply({ error: { code: 100, message: 'Login failed' } });
      const t = `token-${this.nextToken++}`;
      this.tokens.add(t);
      return reply({ result: { token: t } });
    }
    // As on the PLC: Ping and Logout need no session, and Logout always answers true
    if (call.method === 'Api.Ping') return reply({ result: 'ping-id' });
    if (call.method === 'Api.Logout') {
      if (token) this.tokens.delete(token);
      return reply({ result: true });
    }
    if (!token || !this.tokens.has(token)) return reply({ error: { code: 2, message: 'Permission denied' } });
    const handler = this.handlers[call.method];
    if (!handler) return reply({ error: { code: -32601, message: 'Method not found' } });
    const result = handler(call.params ?? {});
    if (result && typeof result === 'object' && 'error' in result) return reply(result);
    return reply({ result });
  }
}
