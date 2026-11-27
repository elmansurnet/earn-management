import { describe, it, expect, afterEach } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { ManualCookieProvider, ChromeCdpProvider, SessionExpiredError } from '../src/earnapp/session.js';

const DEV = (n: number) => ({ uuid: `sdk-node-${n}`, title: `d${n}`, rate: 1, earned: 0.1, earned_total: 2, country: 'ID', ips: ['1.1.1.1'], uptime: 10, total_uptime: 20 });
let server: http.Server;
let lastReq: http.IncomingMessage | undefined;

async function start(handler: (req: http.IncomingMessage, res: http.ServerResponse) => void): Promise<string> {
  server = http.createServer((req, res) => { lastReq = req; handler(req, res); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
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

function fakePage(result: { status: number; body?: unknown }, url = 'https://earnapp.com/dashboard') {
  const calls: unknown[] = [];
  return {
    calls,
    page: {
      url: () => url,
      evaluate: async (_fn: unknown, arg: unknown) => { calls.push(arg); return result; },
    },
  };
}

describe('ChromeCdpProvider', () => {
  it('fetches inside page and returns devices', async () => {
    const f = fakePage({ status: 200, body: [DEV(1), DEV(2)] });
    const p = new ChromeCdpProvider('http://localhost:9222', async () => f.page);
    expect(await p.fetchDevices()).toHaveLength(2);
    expect(f.calls[0]).toBe('/dashboard/api/devices?appid=earnapp&version=1.694.28');
    expect(await p.health()).toBe('valid');
  });
  it('login page url -> expired', async () => {
    const f = fakePage({ status: 200, body: [] }, 'https://accounts.google.com/signin');
    const p = new ChromeCdpProvider('x', async () => f.page);
    expect(await p.health()).toBe('expired');
    await expect(p.fetchDevices()).rejects.toBeInstanceOf(SessionExpiredError);
  });
  it('401 -> expired', async () => {
    const p = new ChromeCdpProvider('x', async () => fakePage({ status: 401 }).page);
    expect(await p.health()).toBe('expired');
  });
  it('500 -> error', async () => {
    const p = new ChromeCdpProvider('x', async () => fakePage({ status: 500 }).page);
    expect(await p.health()).toBe('error');
  });
  it('factory failure -> error', async () => {
    const p = new ChromeCdpProvider('x', async () => { throw new Error('no chrome'); });
    expect(await p.health()).toBe('error');
  });
});
