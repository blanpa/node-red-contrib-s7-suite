import { AddressInfo, createServer, Server, Socket } from 'net';
import { TcpLink } from '../../../src/core/tcp-link';
import { S7Error, S7ErrorCode } from '../../../src/utils/error-codes';

/** Answers of a fixed length: the first byte of the request says how many bytes to answer with. */
const fixed = (n: number) => (received: Buffer): number => (received.length >= n ? n : 0);

describe('TcpLink', () => {
  let server: Server;
  let port: number;
  let sockets: Socket[];
  let onRequest: (socket: Socket, data: Buffer) => void;

  beforeEach(async () => {
    sockets = [];
    onRequest = (socket, data) => socket.write(data);
    server = createServer((socket) => {
      sockets.push(socket);
      socket.on('data', (data) => onRequest(socket, data));
      socket.on('error', () => undefined);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    for (const s of sockets) s.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('sends a request and resolves with the answer', async () => {
    const link = new TcpLink('test');
    await link.connect('127.0.0.1', port, 1000);
    expect(link.connected).toBe(true);
    const answer = await link.request(Buffer.from([1, 2, 3]), fixed(3), 1000);
    expect([...answer]).toEqual([1, 2, 3]);
    link.close();
    expect(link.connected).toBe(false);
  });

  it('puts together an answer that arrives in pieces', async () => {
    onRequest = (socket) => {
      socket.write(Buffer.from([9]));
      setTimeout(() => socket.write(Buffer.from([8, 7])), 10);
    };
    const link = new TcpLink('test');
    await link.connect('127.0.0.1', port, 1000);
    expect([...await link.request(Buffer.from([0]), fixed(3), 1000)]).toEqual([9, 8, 7]);
    link.close();
  });

  it('fails a connect that is refused', async () => {
    const link = new TcpLink('test');
    const closed = await new Promise<number>((resolve) => {
      const s = createServer();
      s.listen(0, '127.0.0.1', () => {
        const p = (s.address() as AddressInfo).port;
        s.close(() => resolve(p));
      });
    });
    await expect(link.connect('127.0.0.1', closed, 1000)).rejects.toMatchObject({ code: S7ErrorCode.CONNECTION_FAILED });
    expect(link.connected).toBe(false);
  });

  it('times out a request and drops the link, so a late answer cannot be mistaken for the next', async () => {
    onRequest = () => undefined;
    const link = new TcpLink('test');
    await link.connect('127.0.0.1', port, 1000);
    await expect(link.request(Buffer.from([1]), fixed(1), 50)).rejects.toMatchObject({ code: S7ErrorCode.REQUEST_TIMEOUT });
    expect(link.connected).toBe(false);
  });

  it('fails the waiting request with DISCONNECTED when the other side closes', async () => {
    onRequest = (socket) => socket.destroy();
    const link = new TcpLink('test');
    await link.connect('127.0.0.1', port, 1000);
    const err = await link.request(Buffer.from([1]), fixed(1), 1000).catch((e) => e);
    expect(err).toBeInstanceOf(S7Error);
    expect(err.code).toBe(S7ErrorCode.DISCONNECTED);
    expect(link.connected).toBe(false);
  });

  it('refuses a request while not connected', async () => {
    const link = new TcpLink('test');
    await expect(link.request(Buffer.from([1]), fixed(1), 100)).rejects.toMatchObject({ code: S7ErrorCode.DISCONNECTED });
  });

  it('fails the request when the answer cannot be framed', async () => {
    const link = new TcpLink('test');
    await link.connect('127.0.0.1', port, 1000);
    const bad = (): number => { throw new Error('not an answer'); };
    await expect(link.request(Buffer.from([1]), bad, 1000)).rejects.toThrow('not an answer');
    expect(link.connected).toBe(false);
  });
});
