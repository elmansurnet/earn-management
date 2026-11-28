import { describe, it, expect, beforeAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { authenticator } from 'otplib';
import { WebSocket } from 'ws';
import { createServer } from '../src/server.js';
import { openDb } from '../src/db/index.js';
import { hashPassword } from '../src/auth/password.js';
import type { Config } from '../src/config.js';

const SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
let HASH = '';
beforeAll(async () => { HASH = await hashPassword('pw'); });

const cfg = (dbPath: string): Config => ({
  passwordHash: HASH, totpSecret: SECRET, appSecret: 'server-test-secret-0123456789', dbPath,
  port: 0, host: '127.0.0.1', cookieSecure: false, trustProxy: false, trustProxyHops: 1, webDist: null, loginAllowlist: [],
});
const until = async (fn: () => boolean | Promise<boolean>, ms = 3000) => {
  const end = Date.now() + ms;
  while (!(await fn())) {
    if (Date.now() > end) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 20));
  }
};

/** Raw upgrade request; resolves with the HTTP status line (or 'closed'), then destroys the socket. */
function probe(port: number, path: string, cookie?: string): Promise<string> {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1', () => {
      s.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n`
        + `Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n${cookie ? `Cookie: ${cookie}\r\n` : ''}\r\n`);
    });
    let buf = '';
    let settled = false;
    const done = (v: string) => { if (settled) return; settled = true; s.destroy(); resolve(v); };
    s.on('data', (d) => { buf += d.toString(); if (buf.includes('\r\n')) done(buf.split('\r\n')[0]!); });
    s.on('close', () => done(buf ? buf.split('\r\n')[0]! : 'closed'));
    s.on('error', () => done('closed'));
    setTimeout(() => done(buf ? buf.split('\r\n')[0]! : 'no-response'), 1500);
  });
}

async function loginCookie(srv: ReturnType<typeof createServer>): Promise<string> {
  const r = await srv.app.inject({ method: 'POST', url: '/api/login', payload: { password: 'pw', totp: authenticator.generate(SECRET) } });
  return `sid=${r.cookies.find((c) => c.name === 'sid')!.value}`;
}

describe('fix round 2: upgrade routing uses the raw path; unclaimed upgrades get 404', () => {
  it('odd upgrade paths are answered (never left open), no connections linger, shutdown is fast', async () => {
    const srv = createServer(cfg(':memory:'), { logger: false, log: () => {} });
    await srv.listen();
    const port = (srv.app.server.address() as AddressInfo).port;
    const cookie = await loginCookie(srv);
    for (const p of ['/x/../agent', '/./agent', '/agent/', '/nope', '//live', '/%6Cive', '/./live', '/live/../live']) {
      expect(await probe(port, p), p).toMatch(/^HTTP\/1\.1 (401|404)/);
      expect(await probe(port, p, cookie), `${p} with session`).toMatch(/^HTTP\/1\.1 404/);
    }
    expect(await probe(port, '/live', cookie)).toMatch(/^HTTP\/1\.1 101/); // the canonical path still upgrades
    const count = () => new Promise<number>((r) => srv.app.server.getConnections((_e, n) => r(n)));
    await until(async () => (await count()) === 0);
    // Shutdown must not wait for lingering connections (which would hang until the test times
    // out); the bound is generous so a loaded machine does not fail it.
    const t0 = Date.now();
    await srv.shutdown();
    expect(Date.now() - t0).toBeLessThan(20_000);
  }, 60_000);
});

describe('fix round 2: shutdown with an open terminal', () => {
  it('awaits socket close handlers before closing the DB: no uncaught exception, terminal_close audited', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ea-srv-'));
    const dbPath = join(dir, 't.db');
    const errors: unknown[] = [];
    const onErr = (e: unknown) => { errors.push(e); };
    process.on('uncaughtException', onErr);
    try {
      const pre = openDb(dbPath);
      pre.prepare("INSERT INTO settings(key,value) VALUES('enroll_token', ?)").run(`sha256:${createHash('sha256').update('enroll-token-123456').digest('hex')}`);
      pre.close();
      const srv = createServer(cfg(dbPath), { logger: false, log: () => {} });
      await srv.listen();
      const port = (srv.app.server.address() as AddressInfo).port;
      const agent = new WebSocket(`ws://127.0.0.1:${port}/agent`);
      const agentMsgs: string[] = [];
      agent.on('message', (d) => agentMsgs.push(d.toString()));
      agent.on('error', () => {});
      await new Promise((r) => agent.on('open', r));
      agent.send(JSON.stringify({ t: 'hello', station: 'stb-01', token: 'enroll-token-123456', earnapp_uuid: null, agent_version: '1' }));
      const cookie = await loginCookie(srv);
      await new Promise((r) => setTimeout(r, 300)); // hello processed -> station enrolled and connected
      const term = new WebSocket(`ws://127.0.0.1:${port}/terminal/stb-01`, { headers: { cookie } });
      term.on('error', () => {});
      await new Promise((r) => term.on('open', r));
      await until(() => agentMsgs.some((m) => m.includes('pty_open')));
      await srv.shutdown();
      await new Promise((r) => setTimeout(r, 100));
      expect(errors).toEqual([]);
      const db = openDb(dbPath);
      const actions = (db.prepare('SELECT action FROM audit').all() as { action: string }[]).map((r) => r.action);
      db.close();
      expect(actions).toContain('terminal_open');
      expect(actions).toContain('terminal_close');
    } finally {
      process.off('uncaughtException', onErr);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
