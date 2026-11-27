import { describe, it, expect, afterEach } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { ManualCookieProvider, ChromeCdpProvider, SessionExpiredError } from '../src/earnapp/session.js';
import { FETCH_BAD_PORTS, listenOnSafePort } from './helpers/net.js';

const DEV = (n: number) => ({ uuid: `sdk-node-${n}`, title: `d${n}`, rate: 1, earned: 0.1, earned_total: 2, country: 'ID', ips: ['1.1.1.1'], uptime: 10, total_uptime: 20 });
let server: http.Server;
let lastReq: http.IncomingMessage | undefined;

async function start(handler: (req: http.IncomingMessage, res: http.ServerResponse) => void): Promise<string> {
  server = http.createServer((req, res) => { lastReq = req; handler(req, res); });
  const port = await listenOnSafePort(server);
  return `http://127.0.0.1:${port}`;
}
afterEach(() => new Promise<void>((r) => (server ? server.close(() => r()) : r())));

describe('ManualCookieProvider', () => {
  it('sends Cookie and returns devices', async () => {
    const base = await start((_q, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify([DEV(1), DEV(2)])); });
    const p = new ManualCookieProvider(() => 'auth=abc', base);
    const devs = await p.fetchDevices();
    expect(devs).toHaveLength(2);
    expect(lastReq!.headers.cookie).toBe('auth=abc');
    expect(lastReq!.url).toBe('/dashboard/api/devices?appid=earnapp&version=1.694.28');
    expect(await p.health()).toBe('valid');
  });
  it.each([401, 403])('%i -> expired', async (code) => {
    const base = await start((_q, res) => { res.statusCode = code; res.end('no'); });
    const p = new ManualCookieProvider(() => 'a=b', base);
    expect(await p.health()).toBe('expired');
    await expect(p.fetchDevices()).rejects.toBeInstanceOf(SessionExpiredError);
  });
  it('redirect to login -> expired', async () => {
    const base = await start((_q, res) => { res.statusCode = 302; res.setHeader('location', '/login'); res.end(); });
    expect(await new ManualCookieProvider(() => 'a=b', base).health()).toBe('expired');
  });
  it('HTML body -> expired', async () => {
    const base = await start((_q, res) => { res.setHeader('content-type', 'text/html'); res.end('<html>login</html>'); });
    expect(await new ManualCookieProvider(() => 'a=b', base).health()).toBe('expired');
  });
  it('500 -> error', async () => {
    const base = await start((_q, res) => { res.statusCode = 500; res.end('x'); });
    expect(await new ManualCookieProvider(() => 'a=b', base).health()).toBe('error');
  });
  it('network error -> error', async () => {
    expect(await new ManualCookieProvider(() => 'a=b', 'http://127.0.0.1:1').health()).toBe('error');
  });
  it('no cookie -> expired without calling server', async () => {
    const p = new ManualCookieProvider(() => null, 'http://127.0.0.1:1');
    expect(await p.health()).toBe('expired');
    await expect(p.fetchDevices()).rejects.toBeInstanceOf(SessionExpiredError);
  });
  it('never leaks cookie in errors', async () => {
    const base = await start((_q, res) => { res.statusCode = 401; res.end(); });
    const p = new ManualCookieProvider(() => 'topsecret=1', base);
    const err = await p.fetchDevices().catch((e) => e);
    expect(String(err.message)).not.toContain('topsecret');
  });
});

function fakePage(result: { status: number; body?: unknown } | Error, url = 'https://earnapp.com/dashboard') {
  const calls: unknown[] = [];
  const disposed = { n: 0 };
  return {
    calls,
    disposed,
    handle: {
      dispose: async () => { disposed.n++; },
      page: {
        url: () => url,
      evaluate: async (_fn: unknown, arg: unknown) => { calls.push(arg); if (result instanceof Error) throw result; return result; },
      },
    },
  };
}

describe('ChromeCdpProvider', () => {
  it('fetches inside page and returns devices', async () => {
    const f = fakePage({ status: 200, body: [DEV(1), DEV(2)] });
    const p = new ChromeCdpProvider('http://localhost:9222', async () => f.handle);
    expect(await p.fetchDevices()).toHaveLength(2);
    expect(f.calls[0]).toBe('/dashboard/api/devices?appid=earnapp&version=1.694.28');
    expect(await p.health()).toBe('valid');
  });
  it('login page url -> expired', async () => {
    const f = fakePage({ status: 200, body: [] }, 'https://accounts.google.com/signin');
    const p = new ChromeCdpProvider('x', async () => f.handle);
    expect(await p.health()).toBe('expired');
    await expect(p.fetchDevices()).rejects.toBeInstanceOf(SessionExpiredError);
  });
  it('401 -> expired', async () => {
    const p = new ChromeCdpProvider('x', async () => fakePage({ status: 401 }).handle);
    expect(await p.health()).toBe('expired');
  });
  it('500 -> error', async () => {
    const p = new ChromeCdpProvider('x', async () => fakePage({ status: 500 }).handle);
    expect(await p.health()).toBe('error');
  });
  it('factory failure -> error', async () => {
    const p = new ChromeCdpProvider('x', async () => { throw new Error('no chrome'); });
    expect(await p.health()).toBe('error');
  });
  it('dispose called on success and on error', async () => {
    const ok = fakePage({ status: 200, body: [DEV(1)] });
    await new ChromeCdpProvider('x', async () => ok.handle).fetchDevices();
    expect(ok.disposed.n).toBe(1);
    const bad = fakePage(new Error('boom'));
    await expect(new ChromeCdpProvider('x', async () => bad.handle).fetchDevices()).rejects.toThrow('boom');
    expect(bad.disposed.n).toBe(1);
    const exp = fakePage({ status: 401 });
    await expect(new ChromeCdpProvider('x', async () => exp.handle).fetchDevices()).rejects.toBeInstanceOf(SessionExpiredError);
    expect(exp.disposed.n).toBe(1);
  });
  it('hung factory -> timeout error, not expired', async () => {
    const p = new ChromeCdpProvider('x', () => new Promise(() => {}), { timeoutMs: 50 });
    const err = await p.fetchDevices().catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(SessionExpiredError);
    expect(await p.health()).toBe('error');
  });
  it.each([[[{}]], [[null]], [{ devices: [] }]])('invalid payload %j -> error', async (body) => {
    const f = fakePage({ status: 200, body });
    const p = new ChromeCdpProvider('x', async () => f.handle);
    await expect(p.fetchDevices()).rejects.toThrow('unexpected dashboard payload');
    expect(await p.health()).toBe('error');
  });
});

describe('ManualCookieProvider robustness', () => {
  it('stalled server -> timeout error, health error', async () => {
    const base = await start(() => { /* never respond */ });
    const p = new ManualCookieProvider(() => 'a=b', base, { timeoutMs: 100 });
    const err = await p.fetchDevices().catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(SessionExpiredError);
    expect(await p.health()).toBe('error');
    server.closeAllConnections();
  });
  it.each([[[{}]], [[null]], [{ devices: [] }]])('invalid payload %j -> error', async (body) => {
    const base = await start((_q, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); });
    const p = new ManualCookieProvider(() => 'a=b', base);
    await expect(p.fetchDevices()).rejects.toThrow('unexpected dashboard payload');
    expect(await p.health()).toBe('error');
  });
});

describe('final review minor: fetch-safe ephemeral ports', () => {
  it('listenOnSafePort never returns a port fetch refuses', async () => {
    server = http.createServer();
    const port = await listenOnSafePort(server);
    expect(FETCH_BAD_PORTS.has(port)).toBe(false);
    expect((server.address() as AddressInfo).port).toBe(port);
  });
});

describe('final review minor: one bad device does not fail the poll', () => {
  it('invalid devices are skipped (counted, logged once), valid ones kept', async () => {
    const bad = { ...DEV(2), earned: null, title: null };
    const base = await start((_q, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify([DEV(1), bad, DEV(3)])); });
    const logs: string[] = [];
    const p = new ManualCookieProvider(() => 'a=b', base, { log: (m) => logs.push(m) });
    expect((await p.fetchDevices()).map((d) => d.uuid)).toEqual(['sdk-node-1', 'sdk-node-3']);
    expect(p.skippedDevices).toBe(1);
    await p.fetchDevices();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/1 .*skipped/);
  });
  it('a non-array or all-invalid payload is still an error', async () => {
    const base = await start((_q, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify([{ uuid: 1 }])); });
    await expect(new ManualCookieProvider(() => 'a=b', base, { log: () => {} }).fetchDevices()).rejects.toThrow(/unexpected dashboard payload/);
  });
});
