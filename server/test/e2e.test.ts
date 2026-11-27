import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import Database from 'better-sqlite3';
import { authenticator } from 'otplib';
import { WebSocket } from 'ws';
import { createServer, POLL_MS, TRACK_MS, FLUSH_MS, LIVE_MS, PURGE_MS, RETENTION_MS } from '../src/server.js';
import { hashPassword } from '../src/auth/password.js';
import type { Config } from '../src/config.js';
import type { Overview, StationDetail } from '../src/api/types.js';
import { FakeAgent, waitFor } from './helpers/fakeAgent.js';
import { freeSafePort } from './helpers/net.js';

/**
 * End-to-end in one process: real createServer() on an ephemeral port, real HTTP and WebSocket
 * traffic, simulated STB agents, fake EarnApp dashboard (global fetch stub) and fake Telegram.
 * Wall-clock-driven pieces are driven deterministically: Date is faked (and advanced by hand) and
 * the server's own setInterval callbacks (poll 5 min, evaluate+alert flush 30 s) are captured and
 * invoked on demand. WebSocket I/O and polling helpers use real (unfaked) timers.
 */

const SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
const ENROLL = 'e2e-enroll-token-123456';
const MIN = 60_000;
const SERVER_INTERVALS = new Set([POLL_MS, TRACK_MS, FLUSH_MS, LIVE_MS, PURGE_MS, RETENTION_MS]);
const unrecognised: number[] = [];

const realFetch = globalThis.fetch;
const realSetInterval = globalThis.setInterval;

let dir = '';
let srv: ReturnType<typeof createServer>;
let port = 0;
let cookie = '';
let csrf = '';
let ro: Database.Database;
const agents: FakeAgent[] = [];
const captured = new Map<number, (() => void)[]>();
/** Fake EarnApp dashboard: uuid -> device state. `earned` grows by 0.5 on every poll. */
const dash = new Map<string, { title: string; earned: number; uptime: number }>();
const telegram: string[] = [];
const msgsFor = (name: string) => telegram.filter((t) => t.includes(name));

const tick = (ms: number) => {
  const fns = captured.get(ms);
  if (!fns?.length) throw new Error(`no captured server interval of ${ms} ms (server timers drifted?)`);
  for (const fn of fns) fn();
};
const advance = (ms: number) => { vi.setSystemTime(Date.now() + ms); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function http(method: string, path: string, body?: unknown, auth = true): Promise<{ status: number; text: string }> {
  const headers: Record<string, string> = {};
  if (auth) { headers.cookie = cookie; if (method !== 'GET') headers['x-csrf-token'] = csrf; }
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await realFetch(`http://127.0.0.1:${port}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, text: await res.text() };
}
const getJson = async <T>(path: string): Promise<T> => JSON.parse((await http('GET', path)).text) as T;
const overview = () => getJson<Overview>('/api/overview');
const row = async (name: string) => (await overview()).stations.find((s) => s.name === name);
const putSettings = async (patch: object) => { expect((await http('PUT', '/api/settings', patch)).status).toBe(200); };
const snapCount = () => (ro.prepare('SELECT count(*) c FROM earn_snapshots').get() as { c: number }).c;
const outagesOf = (name: string) => ro.prepare(
  'SELECT o.cause, o.kind, o.from_ts f, o.to_ts t FROM outages o JOIN stations s ON s.id=o.station_id WHERE s.name=? ORDER BY o.from_ts').all(name) as
  { cause: string | null; kind: string | null; f: number; t: number | null }[];

/** Every live agent sends a fresh sample and the server has processed it. */
async function sampleAll(): Promise<void> {
  for (const a of agents) a.sample();
  await Promise.all(agents.map((a) => a.sync()));
}
/** One dashboard poll (the captured 5-minute interval) and wait until its snapshots are stored. */
async function poll(): Promise<void> {
  advance(1000); // snapshots are keyed by (uuid, ts)
  const before = snapCount();
  tick(POLL_MS);
  await waitFor(() => snapCount() > before, 5000, 'poll snapshots');
}
async function newAgent(name: string, uuid: string, ip: string | null): Promise<FakeAgent> {
  const a = new FakeAgent(port, name, ENROLL, uuid);
  a.sampleDefaults = { public_ip: ip };
  await a.connect();
  agents.push(a);
  return a;
}
const setDash = (uuid: string, title: string, uptime: number) => {
  const d = dash.get(uuid);
  if (d) d.uptime = uptime; else dash.set(uuid, { title, earned: 1, uptime });
};

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  dir = mkdtempSync(join(tmpdir(), 'ea-e2e-'));
  const dbPath = join(dir, 'e2e.db');
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith('https://earnapp.com/')) {
      const list = [...dash].map(([uuid, d]) => {
        d.earned += 0.5;
        return { uuid, title: d.title, rate: 1, earned: d.earned, earned_total: d.earned, country: 'ID', ips: ['1.1.1.1'], uptime: d.uptime, total_uptime: 1 };
      });
      return new Response(JSON.stringify(list), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.startsWith('https://api.telegram.org/')) {
      telegram.push((JSON.parse(String(init?.body)) as { text: string }).text);
      return new Response('{}', { status: 200 });
    }
    throw new Error(`unexpected outbound request in e2e: ${url}`); // 127.0.0.1 traffic uses realFetch directly
  });
  const cfg: Config = {
    passwordHash: await hashPassword('pw'), totpSecret: SECRET, appSecret: 'e2e-test-secret-0123456789abcdef', dbPath,
    port: await freeSafePort(), host: '127.0.0.1', cookieSecure: false, trustProxy: false, trustProxyHops: 1, webDist: null, loginAllowlist: [],
  };
  const spy = vi.spyOn(globalThis, 'setInterval').mockImplementation(((fn: () => void, ms?: number, ...args: unknown[]) => {
    if (typeof ms === 'number' && SERVER_INTERVALS.has(ms)) {
      captured.set(ms, [...(captured.get(ms) ?? []), fn]);
      return realSetInterval(() => {}, 2 ** 30); // clearable by the server; never fires
    }
    if (typeof ms === 'number') unrecognised.push(ms);
    return realSetInterval(fn, ms, ...args);
  }) as typeof setInterval);
  srv = createServer(cfg, { logger: false, log: () => {} });
  await srv.listen();
  spy.mockRestore();
  expect(unrecognised).toEqual([]);
  expect(captured.get(POLL_MS)).toHaveLength(1); // poller
  expect(captured.get(TRACK_MS)!.length).toBeGreaterThanOrEqual(2); // evaluate + alert flush
  port = (srv.app.server.address() as AddressInfo).port;
  ro = new Database(dbPath, { readonly: true });

  const login = await realFetch(`http://127.0.0.1:${port}/api/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'pw', totp: authenticator.generate(SECRET) }),
  });
  expect(login.status).toBe(200);
  cookie = login.headers.get('set-cookie')!.split(';')[0]!;
  csrf = ((await login.json()) as { csrf: string }).csrf;
  await putSettings({ enroll_token: ENROLL, earnapp_cookie: 'session=fake', telegram_token: 'TOKEN', telegram_chat_id: '42' });
});

afterAll(async () => {
  for (const a of agents) a.ws?.terminate();
  ro?.close();
  await srv?.shutdown();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe('e2e with simulated agents (spec 6.1-6.8)', () => {
  let a1: FakeAgent, a2: FakeAgent;

  it('(a) two enrolled agents show up as earning in /api/overview', async () => {
    setDash('u-1', 'STB-01', 1000);
    setDash('u-2', 'STB-02', 1000);
    a1 = await newAgent('STB-01', 'u-1', '203.0.113.1');
    a2 = await newAgent('STB-02', 'u-2', '203.0.113.2');
    await sampleAll();
    await poll();
    await poll();
    await waitFor(async () => (await overview()).stations.filter((s) => s.status === 'earning').length === 2, 5000, 'both earning');
    const o = await overview();
    expect(o.stations.map((s) => s.name)).toEqual(['STB-01', 'STB-02']);
    expect(o.stations.every((s) => s.status === 'earning')).toBe(true);
    expect(o.sharedIps).toEqual([]);
    expect(o.session.status).toBe('valid');
  });

  it('(b) dns_fail + uptime 0 twice: disconnected, outage cause dns_fail, ONE Telegram message, repair held (no cmd)', async () => {
    await putSettings({ stations: [{ name: 'STB-01', auto_repair: true }] }); // auto repair on so "held" is a real decision
    a1.event('dns_fail', 'resolver down');
    a1.sample();
    await a1.sync();
    setDash('u-1', 'STB-01', 0);
    await poll();
    expect((await row('STB-01'))!.status).toBe('earning'); // one zero poll is not enough
    await poll();
    await waitFor(async () => (await row('STB-01'))?.status === 'disconnected', 5000, 'STB-01 disconnected');
    expect((await row('STB-01'))!.cause).toBe('dns_fail');
    await waitFor(async () => (await overview()).attention.find((x) => x.name === 'STB-01')?.repair.state === 'held', 5000, 'repair held');
    const outs = outagesOf('STB-01');
    expect(outs).toHaveLength(1);
    expect(outs[0]).toMatchObject({ cause: 'dns_fail', kind: 'disconnected', t: null });
    await a1.sync();
    expect(a1.cmds).toEqual([]);

    advance(3 * MIN); // past the 2 min alert grouping window
    await sampleAll();
    tick(TRACK_MS);
    await waitFor(() => msgsFor('STB-01').length === 1, 5000, 'one telegram message');
    expect(msgsFor('STB-01')[0]).toContain('dns_fail');
    tick(TRACK_MS);
    await sleep(100);
    expect(msgsFor('STB-01')).toHaveLength(1);
    expect(a1.cmds).toEqual([]);
  });

  it('(c) earnapp_stop with auto repair: restart_earnapp reaches the agent; cmd_result 0 + uptime > 0 closes the outage and alerts recovery', async () => {
    // Agent recovers first.
    setDash('u-1', 'STB-01', 5000);
    await sampleAll();
    await poll();
    await waitFor(async () => (await row('STB-01'))?.status === 'earning', 5000, 'STB-01 recovered');
    expect(outagesOf('STB-01')[0]!.t).not.toBeNull();
    advance(12 * MIN); // also moves the dns_fail event out of the 10 min diagnosis window
    await sampleAll();
    tick(TRACK_MS);
    await waitFor(() => msgsFor('STB-01').length === 2, 5000, 'first recovery message');
    expect(msgsFor('STB-01')[1]).toContain('pulih');

    // New outage, cause earnapp_stop, auto repair enabled via the API.
    await putSettings({ stations: [{ name: 'STB-01', auto_repair: true }] });
    a1.event('earnapp_stop', 'service stopped');
    a1.sample();
    await a1.sync();
    setDash('u-1', 'STB-01', 0);
    await poll();
    await poll();
    await waitFor(() => a1.cmds.length === 1, 5000, 'restart_earnapp cmd');
    expect(a1.cmds[0]).toMatchObject({ t: 'cmd', kind: 'preset', name: 'restart_earnapp' });
    expect((await row('STB-01'))!.status).toBe('disconnected');
    expect(outagesOf('STB-01')[1]).toMatchObject({ cause: 'earnapp_stopped', t: null });

    advance(3 * MIN);
    await sampleAll();
    tick(TRACK_MS);
    await waitFor(() => msgsFor('STB-01').length === 3, 5000, 'problem message');
    expect(msgsFor('STB-01')[2]).toContain('earnapp_stopped');

    a1.replyCmd(String(a1.cmds[0]!.id), 0);
    await a1.sync();
    await waitFor(async () => (await overview()).attention.find((x) => x.name === 'STB-01')?.repair.state === 'started', 5000, 'repair started');
    setDash('u-1', 'STB-01', 7000);
    await sampleAll();
    await poll();
    await waitFor(async () => (await row('STB-01'))?.status === 'earning', 5000, 'STB-01 earning again');
    expect(outagesOf('STB-01')[1]!.t).not.toBeNull();
    advance(3 * MIN);
    await sampleAll();
    tick(TRACK_MS);
    await waitFor(() => msgsFor('STB-01').length === 4, 5000, 'recovery message');
    expect(msgsFor('STB-01')[3]).toContain('pulih');
    tick(TRACK_MS);
    await a1.sync();
    await sleep(100);
    expect(a1.cmds).toHaveLength(1); // the ladder was cancelled by the recovery: no reboot
  });

  it('(d) same public_ip on both agents: sharedIps lists both, rows flagged sharedIp', async () => {
    const ip = '198.51.100.7';
    a1.sample({ public_ip: ip });
    a2.sample({ public_ip: ip });
    await Promise.all([a1.sync(), a2.sync()]);
    const o = await overview();
    expect(o.sharedIps).toEqual([{ ip, stations: ['STB-01', 'STB-02'] }]);
    expect(o.stations.filter((s) => s.sharedIp).map((s) => s.name)).toEqual(['STB-01', 'STB-02']);
    expect(o.kpis.sharedIpCount).toBe(1);
    a1.sampleDefaults = { public_ip: ip };
    a2.sampleDefaults = { public_ip: ip };
  });

  it('(e) agent 2 reconnects and flushes 3 buffered samples: all stored with their own ts, in order', async () => {
    await a2.close();
    const base = Date.now();
    const buffered = [{ ts: base - 777, cpu: 11 }, { ts: base - 555, cpu: 22 }, { ts: base - 333, cpu: 33 }];
    await a2.connect();
    for (const b of buffered) a2.sample({ ts: b.ts, cpu_pct: b.cpu });
    await a2.sync();
    const detail = await getJson<StationDetail>('/api/stations/STB-02');
    const mine = detail.samples.filter((s) => buffered.some((b) => b.ts === s.ts));
    expect(mine.map((s) => [s.ts, s.cpuPct])).toEqual(buffered.map((b) => [b.ts, b.cpu]));
    const inserted = ro.prepare("SELECT ts FROM samples WHERE station_id=(SELECT id FROM stations WHERE name='STB-02') AND cpu_pct IN (11,22,33) ORDER BY rowid").all() as { ts: number }[];
    expect(inserted.map((r) => r.ts)).toEqual(buffered.map((b) => b.ts));
    await sampleAll();
  });

  it('(f) bulk command: without confirm 409 and nothing sent; confirm:2 streams 2 NDJSON lines', async () => {
    a1.autoReply = 0;
    a2.autoReply = 0;
    const n1 = a1.cmds.length, n2 = a2.cmds.length;
    const body = { targets: ['STB-01', 'STB-02'], spec: { kind: 'shell', script: 'uptime' } };
    const denied = await http('POST', '/api/commands', body);
    expect(denied.status).toBe(409);
    await Promise.all([a1.sync(), a2.sync()]);
    expect(a1.cmds).toHaveLength(n1);
    expect(a2.cmds).toHaveLength(n2);

    const ok = await http('POST', '/api/commands', { ...body, confirm: 2 });
    expect(ok.status).toBe(200);
    const lines = ok.text.trim().split('\n').map((l) => JSON.parse(l) as { station: string; result: { exit_code: number } });
    expect(lines).toHaveLength(2);
    expect(lines.map((l) => l.station).sort()).toEqual(['STB-01', 'STB-02']);
    expect(lines.every((l) => l.result.exit_code === 0)).toBe(true);
    for (const [a, n] of [[a1, n1], [a2, n2]] as const) {
      expect(a.cmds).toHaveLength(n + 1);
      expect(a.cmds[n]).toMatchObject({ t: 'cmd', kind: 'shell', script: 'uptime' });
    }
    a1.autoReply = null;
    a2.autoReply = null;
  });

  it('(g) mass outage: 5 link_down + 1 repairable earnapp_stop station: ONE grouped message, the repairable one is held by the mass-outage rule only', async () => {
    await putSettings({ auto_repair_global: true }); // repair would run if it were not held
    const extra: FakeAgent[] = [];
    for (let i = 3; i <= 8; i++) {
      const name = `STB-0${i}`;
      setDash(`u-${i}`, name, 0);
      extra.push(await newAgent(name, `u-${i}`, `203.0.113.${i}`));
    }
    setDash('u-1', 'STB-01', 7000);
    for (const a of extra.slice(0, 5)) a.event('link_down', 'carrier lost');
    extra[5]!.event('earnapp_stop', 'service stopped'); // cause earnapp_stopped: repairable unless massOutage() says otherwise
    await sampleAll();
    const before = telegram.length;
    const cmdsBefore = agents.map((a) => a.cmds.length);
    await poll();
    await poll();
    await waitFor(async () => {
      const att = (await overview()).attention;
      return att.length === 6 && att.every((x) => x.repair.state === 'held');
    }, 5000, 'six stations held');
    const att = (await overview()).attention;
    expect(att.find((x) => x.name === 'STB-08')!.cause).toBe('earnapp_stopped');
    expect(att.filter((x) => x.cause === 'link_down')).toHaveLength(5);
    tick(TRACK_MS);
    await waitFor(() => telegram.length > before, 5000, 'grouped message');
    tick(TRACK_MS);
    await sleep(100);
    const fresh = telegram.slice(before);
    expect(fresh).toHaveLength(1);
    expect(fresh[0]).toMatch(/^6 STB bermasalah:/);
    for (const a of extra) expect(fresh[0]).toContain(a.station);
    await Promise.all(agents.map((a) => a.sync()));
    expect(agents.map((a) => a.cmds.length)).toEqual(cmdsBefore);
    for (const a of extra) expect(a.cmds).toEqual([]);

    // Everything recovers; the 2 min mass-outage window then expires.
    for (let i = 3; i <= 8; i++) setDash(`u-${i}`, `STB-0${i}`, 7000);
    await sampleAll();
    await poll();
    await waitFor(async () => (await overview()).attention.length === 0, 5000, 'all six recovered');
    advance(3 * MIN);
    await sampleAll();
    tick(TRACK_MS);
    await waitFor(() => telegram.length > before + 1, 5000, 'grouped recovery message');
  });

  it('(g-control) only 4 link_down stations: below the threshold, the repairable earnapp_stop station gets restart_earnapp', async () => {
    const extra: FakeAgent[] = [];
    for (let i = 9; i <= 13; i++) {
      const name = i < 13 ? `STB-${i < 10 ? '0' : ''}${i}` : 'STB-13';
      setDash(`u-${i}`, name, 0);
      extra.push(await newAgent(name, `u-${i}`, `203.0.113.${i}`));
    }
    for (const a of extra.slice(0, 4)) a.event('link_down', 'carrier lost');
    const repairable = extra[4]!;
    repairable.event('earnapp_stop', 'service stopped');
    await sampleAll();
    await poll();
    await poll();
    await waitFor(() => repairable.cmds.length === 1, 5000, 'restart_earnapp for the repairable station');
    expect(repairable.cmds[0]).toMatchObject({ t: 'cmd', kind: 'preset', name: 'restart_earnapp' });
    await waitFor(async () => {
      const att = (await overview()).attention;
      return att.length === 5 && att.filter((x) => x.cause === 'link_down').every((x) => x.repair.state === 'held');
    }, 5000, 'link_down stations held');
    for (const a of extra.slice(0, 4)) expect(a.cmds).toEqual([]);

    // Clean up: finish the repair and recover everything so no ladder timer outlives the test.
    repairable.replyCmd(String(repairable.cmds[0]!.id), 0);
    await repairable.sync();
    await waitFor(async () => (await overview()).attention.find((x) => x.name === 'STB-13')?.repair.state === 'started', 5000, 'repair started');
    for (let i = 9; i <= 13; i++) setDash(`u-${i}`, `STB-${i}`, 7000);
    await sampleAll();
    await poll();
    await waitFor(async () => (await overview()).attention.length === 0, 5000, 'all recovered');
  });

  it('(i) site-wide outage: all agents drop, dashboard shows uptime 0 meanwhile, agents reconnect and replay link_down: NO repair, one grouped alert', async () => {
    await putSettings({ auto_repair_global: true }); // every station would be repaired if not held
    const n = agents.length;
    expect(n).toBeGreaterThanOrEqual(10);
    advance(11 * MIN); // earlier scenarios' events leave the 10 min diagnosis window
    await sampleAll();
    await poll();
    tick(TRACK_MS);
    await waitFor(async () => (await overview()).attention.length === 0, 5000, 'all healthy before the outage');
    const before = telegram.length;
    const cmdsBefore = agents.map((a) => a.cmds.length);
    const t0 = Date.now();
    // The wifi.id link drops: every agent loses the server at once.
    await Promise.all(agents.map((a) => a.close()));
    for (const d of dash.values()) d.uptime = 0; // the VPS still reaches EarnApp: every device shows uptime 0
    advance(90_000);
    tick(TRACK_MS);
    await waitFor(async () => (await overview()).stations.every((s) => s.status === 'offline'), 5000, 'all offline');
    for (let i = 0; i < 3; i++) { await poll(); advance(5 * MIN); }
    tick(TRACK_MS);

    // The link returns: agents reconnect and replay what they buffered (link_down + samples, own ts).
    for (const a of agents) {
      await a.connect();
      a.event('link_down', 'carrier lost', t0 + 2000);
      for (const dt of [15_000, 5 * MIN, 10 * MIN]) a.sample({ ts: t0 + dt });
    }
    await sampleAll();
    tick(TRACK_MS);
    await poll(); // EarnApp is still reconnecting: one more uptime 0 poll right after the link returns
    await sampleAll();
    tick(TRACK_MS);
    for (const d of dash.values()) d.uptime = 9000;
    await poll();
    await sampleAll();
    await waitFor(async () => (await overview()).attention.length === 0, 5000, 'all recovered');
    advance(3 * MIN);
    await sampleAll();
    tick(TRACK_MS);
    await sleep(200);
    await Promise.all(agents.map((a) => a.sync()));

    expect(agents.map((a) => a.cmds.length)).toEqual(cmdsBefore); // no restart_earnapp / reboot anywhere
    const fresh = telegram.slice(before);
    const problems = fresh.filter((t) => t.includes('bermasalah'));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(new RegExp(`^${n} STB bermasalah:`));
    expect(fresh.filter((t) => /^STB .* bermasalah/.test(t))).toEqual([]); // no individual problem messages
    // Cause re-diagnosed from the replayed events: link_down, not unknown.
    for (const a of agents) expect(outagesOf(a.station).at(-1)).toMatchObject({ cause: 'link_down', kind: 'offline' });
  });

  it('(j) wifi backup: informational only (still earning, no outage, no repair); one Telegram message; return -> recovery message', async () => {
    advance(11 * MIN);
    await sampleAll();
    tick(TRACK_MS);
    await waitFor(async () => (await overview()).attention.length === 0, 5000, 'healthy before the backup scenario');
    const cmdsBefore = agents.map((a) => a.cmds.length);
    const outagesBefore = outagesOf('STB-01').length;
    const before = telegram.length;
    const wifiid = { profile: 'p', primary_ssid: 'PRIMARY', backup_ssid: 'BACKUP', stb_id: null, backup_active: true, failover_active: false, reason: 'weak', hold_until: null, paused: false };
    const lk = (backup: boolean) => ({ iface: 'wlan0', ssid: backup ? 'BACKUP' : 'PRIMARY', default_iface: 'wlan0', default_metric: backup ? 700 : 100, tether: false, wifiid: { ...wifiid, backup_active: backup } });
    a1.sample({ link: lk(false) });
    await a1.sync();
    a1.sample({ link: lk(true) });
    await a1.sync();
    const o = await overview();
    expect(o.stations.find((s) => s.name === 'STB-01')).toMatchObject({ linkMode: 'backup_wifi', linkSsid: 'BACKUP', status: 'earning' });
    expect(o.kpis.backupCount).toBe(1);
    expect(o.warnings).toEqual([expect.objectContaining({ name: 'STB-01', kind: 'backup_wifi', ssid: 'BACKUP' })]);
    expect(o.attention).toEqual([]);

    advance(3 * MIN);
    await sampleAll(); // others send no link; STB-01 keeps its default sample (no link): mode untouched
    a1.sample({ link: lk(true) });
    await a1.sync();
    tick(TRACK_MS);
    await waitFor(() => telegram.slice(before).some((t) => t.includes('Wi-Fi backup')), 5000, 'backup message');
    tick(TRACK_MS);
    await sleep(100);
    const msgs = telegram.slice(before).filter((t) => t.includes('Wi-Fi backup'));
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toContain('STB-01');

    a1.sample({ link: lk(false) });
    await a1.sync();
    advance(3 * MIN);
    await sampleAll();
    a1.sample({ link: lk(false) });
    await a1.sync();
    tick(TRACK_MS);
    await waitFor(() => telegram.slice(before).some((t) => t.includes('kembali ke jalur utama')), 5000, 'recovery message');
    expect((await row('STB-01'))).toMatchObject({ linkMode: 'primary', status: 'earning' });
    expect(outagesOf('STB-01')).toHaveLength(outagesBefore);
    expect(agents.map((a) => a.cmds.length)).toEqual(cmdsBefore);
  });

  it('(h) security smoke: unauthenticated API and /live are refused; encoded path does not bypass', async () => {
    expect((await http('GET', '/api/overview', undefined, false)).status).toBe(401);
    expect((await http('GET', '/%61pi/overview', undefined, false)).status).not.toBe(200);
    const outcome = await new Promise<string>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/live`);
      ws.on('open', () => { ws.terminate(); resolve('opened'); });
      ws.on('unexpected-response', (_req, res) => { resolve(`http ${res.statusCode}`); res.destroy(); });
      ws.on('error', () => resolve('error'));
    });
    expect(outcome).toBe('http 401');
  });
});
