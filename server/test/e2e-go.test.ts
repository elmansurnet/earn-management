import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { AddressInfo } from 'node:net';
import Database from 'better-sqlite3';
import { authenticator } from 'otplib';
import { WebSocket } from 'ws';
import { createServer, POLL_MS, TRACK_MS, FLUSH_MS, LIVE_MS, PURGE_MS, RETENTION_MS } from '../src/server.js';
import { hashPassword } from '../src/auth/password.js';
import { presetTimeoutS } from '../src/commands/presets.js';
import type { Config } from '../src/config.js';
import type { Overview } from '../src/api/types.js';
import { waitFor } from './helpers/fakeAgent.js';
import { freeSafePort } from './helpers/net.js';
import { AgentProxy, findBashDir, findGo, GoAgent, readQueueFile } from './helpers/goAgent.js';

/**
 * The REAL Go agent (agent/cmd/agent built with -tags fakecollect: deterministic samples, a
 * tailed events file instead of journald, harmless preset scripts) against the REAL server
 * (createServer, real HTTP + WebSocket), fake EarnApp dashboard and fake Telegram (fetch stub),
 * as in e2e.test.ts. Each agent talks to the server through an AgentProxy, which can cut the
 * link and decodes the server -> agent frames. Date is NOT faked here (the agent's clock is the
 * real one); only the server's own intervals are captured and invoked on demand.
 * Skipped when no Go toolchain is available.
 */

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const goBin = findGo(repoRoot);
const bashDir = findBashDir();
const noBash = 'no bash for the agent\'s `bash -lc` (Windows: install Git for Windows or set GIT_BASH_DIR)';
const SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
const ENROLL = 'e2e-go-enroll-token-123456';
const SERVER_INTERVALS = new Set([POLL_MS, TRACK_MS, FLUSH_MS, LIVE_MS, PURGE_MS, RETENTION_MS]);
const T = 60_000; // generous waits: this runs real processes on slow machines
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const realFetch = globalThis.fetch;
const realSetInterval = globalThis.setInterval;
let dir = '';
let bin = '';
let srv: ReturnType<typeof createServer> | undefined;
let port = 0;
let cookie = '';
let csrf = '';
let ro: Database.Database | undefined;
const serverLog: string[] = [];
const captured = new Map<number, (() => void)[]>();
const dash = new Map<string, { title: string; earned: number; uptime: number }>();
const proxies: AgentProxy[] = [];
const goAgents: GoAgent[] = [];

const UUID_A = 'sdk-node-goA0000000000001';
const UUID_B = 'sdk-node-goB0000000000002';
const BACKUP_LINK = {
  iface: 'wlan0', ssid: 'BACKUP-SSID', default_iface: 'wlan0', default_metric: 700, tether: false,
  wifiid: { profile: 'p1', primary_ssid: 'PRIMARY-SSID', backup_ssid: 'BACKUP-SSID', stb_id: null, backup_active: true, failover_active: false, reason: 'sinyal lemah', hold_until: null, paused: false },
};

async function http(method: string, path: string, body?: unknown): Promise<{ status: number; text: string }> {
  const headers: Record<string, string> = { cookie };
  if (method !== 'GET') headers['x-csrf-token'] = csrf;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await realFetch(`http://127.0.0.1:${port}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, text: await res.text() };
}
const overview = async () => JSON.parse((await http('GET', '/api/overview')).text) as Overview;
const row = async (name: string) => (await overview()).stations.find((s) => s.name === name);
const putSettings = async (patch: object) => { expect((await http('PUT', '/api/settings', patch)).status).toBe(200); };
const db = () => ro!;
const stationRow = (name: string) => db().prepare('SELECT id, token_hash h FROM stations WHERE name=?').get(name) as { id: number; h: string } | undefined;
const snapCount = () => (db().prepare('SELECT count(*) c FROM earn_snapshots').get() as { c: number }).c;
const sampleCount = (name: string, from = 0, to = Number.MAX_SAFE_INTEGER) => (db().prepare(
  'SELECT count(*) c FROM samples WHERE station_id=(SELECT id FROM stations WHERE name=?) AND ts>? AND ts<?').get(name, from, to) as { c: number }).c;
const eventsOf = (name: string, kind: string) => db().prepare(
  'SELECT ts, detail FROM events WHERE station_id=(SELECT id FROM stations WHERE name=?) AND kind=? ORDER BY id').all(name, kind) as { ts: number; detail: string }[];
const outagesOf = (name: string) => db().prepare(
  'SELECT o.cause, o.kind, o.to_ts t FROM outages o JOIN stations s ON s.id=o.station_id WHERE s.name=? ORDER BY o.from_ts').all(name) as { cause: string | null; kind: string | null; t: number | null }[];
const commandRows = () => db().prepare('SELECT id, kind, body, source, targets_json FROM commands ORDER BY ts').all() as { id: string; kind: string; body: string | null; source: string | null; targets_json: string }[];

/** One dashboard poll (the captured 5-minute interval); waits until its snapshots are stored. */
async function poll(): Promise<void> {
  await sleep(5); // snapshots are keyed by (uuid, ts ms)
  const before = snapCount();
  for (const fn of captured.get(POLL_MS) ?? []) fn();
  await waitFor(() => snapCount() > before, 10_000, 'poll snapshots');
}
const setUptime = (uuid: string, title: string, uptime: number) => {
  const d = dash.get(uuid);
  if (d) d.uptime = uptime; else dash.set(uuid, { title, earned: 1, uptime });
};
/** Run one command through POST /api/commands; returns the NDJSON result line. */
async function command(station: string, spec: object): Promise<{ exit_code: number; stdout: string; stderr: string; timed_out: boolean }> {
  const r = await http('POST', '/api/commands', { targets: [station], spec });
  expect(r.status).toBe(200);
  const lines = r.text.trim().split('\n').map((l) => JSON.parse(l) as { station?: string; result?: { exit_code: number; stdout: string; stderr: string; timed_out: boolean } })
    .filter((l) => l.station === station);
  expect(lines).toHaveLength(1);
  return lines[0]!.result!;
}
/** A raw agent hello; resolves with the close code the server answers (or 'open' after 1.5 s). */
function rawHello(station: string, token: string): Promise<number | 'open'> {
  return new Promise((res) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/agent`);
    const t = setTimeout(() => { ws.terminate(); res('open'); }, 1500);
    ws.on('error', () => {});
    ws.on('open', () => ws.send(JSON.stringify({ t: 'hello', station, token, earnapp_uuid: null, agent_version: 'raw' })));
    ws.on('close', (code) => { clearTimeout(t); res(code); });
  });
}
async function newGoAgent(station: string): Promise<{ agent: GoAgent; proxy: AgentProxy }> {
  const proxy = new AgentProxy(() => port);
  await proxy.listen();
  proxies.push(proxy);
  const agent = new GoAgent({ bin, dir, station, proxy, bashDir });
  goAgents.push(agent);
  return { agent, proxy };
}
const why = (a: GoAgent) => `\n--- agent ${a.station} output ---\n${a.output.slice(-4000)}`;

describe.skipIf(!goBin)('e2e: real Go agent <-> real server', () => {
  let A: GoAgent, pA: AgentProxy;
  let B: GoAgent, pB: AgentProxy;
  let C: GoAgent, pC: AgentProxy;
  const tStart = Date.now();

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'ea-e2e-go-'));
    bin = join(dir, process.platform === 'win32' ? 'agent.exe' : 'agent');
    const gopath = join(repoRoot, '.tools', 'gopath');
    await promisify(execFile)(goBin!, ['build', '-tags', 'fakecollect', '-o', bin, './cmd/agent'], {
      cwd: join(repoRoot, 'agent'), timeout: 600_000, windowsHide: true,
      env: { ...process.env, GOTOOLCHAIN: 'local', GOFLAGS: '-mod=readonly', ...(existsSync(gopath) ? { GOPATH: gopath } : {}) },
    });

    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith('https://earnapp.com/')) {
        const list = [...dash].map(([uuid, d]) => {
          d.earned += 0.5;
          return { uuid, title: d.title, rate: 1, earned: d.earned, earned_total: d.earned, country: 'ID', ips: ['1.1.1.1'], uptime: d.uptime, total_uptime: 1 };
        });
        return new Response(JSON.stringify(list), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.startsWith('https://api.telegram.org/')) return new Response('{}', { status: 200 });
      throw new Error(`unexpected outbound request in e2e-go: ${url}`);
    });
    const dbPath = join(dir, 'e2e-go.db');
    const cfg: Config = {
      passwordHash: await hashPassword('pw'), totpSecret: SECRET, appSecret: 'e2e-go-test-secret-0123456789abcd', dbPath,
      port: await freeSafePort(), host: '127.0.0.1', cookieSecure: false, trustProxy: false, trustProxyHops: 1, webDist: null, loginAllowlist: [],
    };
    const spy = vi.spyOn(globalThis, 'setInterval').mockImplementation(((fn: () => void, ms?: number, ...args: unknown[]) => {
      if (typeof ms === 'number' && SERVER_INTERVALS.has(ms)) {
        captured.set(ms, [...(captured.get(ms) ?? []), fn]);
        return realSetInterval(() => {}, 2 ** 30); // clearable by the server; never fires
      }
      return realSetInterval(fn, ms, ...args);
    }) as typeof setInterval);
    srv = createServer(cfg, { logger: false, log: (m: string) => { serverLog.push(m); } });
    await srv.listen();
    spy.mockRestore();
    expect(captured.get(POLL_MS)).toHaveLength(1);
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

    ({ agent: A, proxy: pA } = await newGoAgent('STB-GO-01'));
    ({ agent: B, proxy: pB } = await newGoAgent('STB-GO-02'));
    ({ agent: C, proxy: pC } = await newGoAgent('STB-GO-BAD'));
  }, 900_000);

  afterAll(async () => {
    for (const a of goAgents) a.kill();
    await Promise.all(goAgents.map((a) => a.stop(5000)));
    await Promise.all(proxies.map((p) => p.close()));
    ro?.close();
    await srv?.shutdown();
    vi.unstubAllGlobals();
    if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }, 60_000);

  it('(a) hello + enroll: earning in /api/overview, per-STB token saved; restart authenticates with the saved token, the enroll token is refused (4401)', async () => {
    setUptime(UUID_A, 'STB-GO-01', 1000);
    A.start(ENROLL, { FAKE_EARNAPP_UUID: UUID_A });
    await waitFor(() => pA.frames.some((f) => f.json?.t === 'enrolled'), T, `enrolled frame${why(A)}`);
    await waitFor(() => existsSync(A.statePath) && sampleCount('STB-GO-01') >= 2, T, `state file + samples${why(A)}`);
    const tok = readFileSync(A.statePath, 'utf8').trim();
    expect(tok).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(tok).toBe(pA.frames.find((f) => f.json?.t === 'enrolled')!.json!.token);
    expect(stationRow('STB-GO-01')!.h).toBe(sha256(tok)); // only the hash is stored
    expect(db().prepare('SELECT earnapp_uuid u FROM stations WHERE name=?').get('STB-GO-01')).toEqual({ u: UUID_A });
    await poll();
    await poll();
    await waitFor(async () => (await row('STB-GO-01'))?.status === 'earning', T, 'STB-GO-01 earning');

    // The shared enroll token no longer authenticates the enrolled station.
    expect(await rawHello('STB-GO-01', ENROLL)).toBe(4401);
    expect(stationRow('STB-GO-01')!.h).toBe(sha256(tok));

    // Restart with a WRONG TOKEN in the env file: the saved per-STB token is used, no re-enroll.
    await A.stop();
    const restartAt = Date.now();
    const connsBefore = pA.accepted;
    A.start('wrong-token-in-env-file-0000', { FAKE_EARNAPP_UUID: UUID_A, FAKE_LINK_JSON: JSON.stringify(BACKUP_LINK) });
    await waitFor(() => sampleCount('STB-GO-01', restartAt) >= 2, T, `samples after restart${why(A)}`);
    expect(pA.accepted).toBeGreaterThan(connsBefore);
    expect(pA.frames.filter((f) => f.json?.t === 'enrolled')).toHaveLength(1);
    expect(pA.closeCodes()).toEqual([]);
    expect(stationRow('STB-GO-01')!.h).toBe(sha256(tok));
    expect(readFileSync(A.statePath, 'utf8').trim()).toBe(tok);
  }, 300_000);

  it('(b) link with backup flags: linkMode backup_wifi + warning, still earning, no outage, no repair', async () => {
    await waitFor(async () => (await row('STB-GO-01'))?.linkMode === 'backup_wifi', T, `backup_wifi${why(A)}`);
    const o = await overview();
    expect(o.stations.find((s) => s.name === 'STB-GO-01')).toMatchObject({ linkMode: 'backup_wifi', linkSsid: 'BACKUP-SSID', status: 'earning' });
    expect(o.warnings).toEqual([expect.objectContaining({ name: 'STB-GO-01', kind: 'backup_wifi', ssid: 'BACKUP-SSID', reason: 'sinyal lemah' })]);
    expect(o.attention).toEqual([]);
    expect(outagesOf('STB-GO-01')).toEqual([]);
    expect(pA.cmds()).toEqual([]);
    expect(commandRows()).toEqual([]);
  }, 120_000);

  it('(c1) dns_fail event + uptime 0 twice: disconnected, cause dns_fail, repair HELD (no command at all)', async () => {
    await putSettings({ stations: [{ name: 'STB-GO-01', auto_repair: true }] }); // so "held" is a real decision
    A.journal({ MESSAGE: 'dial tcp: lookup earnapp.com on 127.0.0.53:53: no such host', _SYSTEMD_UNIT: 'earnapp.service' });
    await waitFor(() => eventsOf('STB-GO-01', 'dns_fail').length === 1, T, `dns_fail event stored${why(A)}`);
    expect(Math.abs(eventsOf('STB-GO-01', 'dns_fail')[0]!.ts - Date.now())).toBeLessThan(60_000);
    setUptime(UUID_A, 'STB-GO-01', 0);
    await poll();
    await poll();
    await waitFor(async () => (await row('STB-GO-01'))?.status === 'disconnected', T, 'STB-GO-01 disconnected');
    expect((await row('STB-GO-01'))!.cause).toBe('dns_fail');
    await waitFor(async () => (await overview()).attention.find((x) => x.name === 'STB-GO-01')?.repair.state === 'held', T, 'repair held');
    expect(outagesOf('STB-GO-01')).toEqual([{ cause: 'dns_fail', kind: 'disconnected', t: null }]);
    await sleep(1000);
    expect(pA.cmds()).toEqual([]); // nothing reached the agent
    expect(commandRows()).toEqual([]); // nothing was even dispatched

    setUptime(UUID_A, 'STB-GO-01', 5000);
    await poll();
    await waitFor(async () => (await row('STB-GO-01'))?.status === 'earning', T, 'STB-GO-01 recovered');
    expect(outagesOf('STB-GO-01')[0]!.t).not.toBeNull();
  }, 300_000);

  it('(c2) earnapp_stop + auto repair: a restart_earnapp preset is SENT to the agent and recorded (harmless in the fake build)', async () => {
    setUptime(UUID_B, 'STB-GO-02', 1000);
    B.start(ENROLL, { FAKE_EARNAPP_UUID: UUID_B, FAKE_PUBLIC_IP: '203.0.113.8' });
    await waitFor(() => sampleCount('STB-GO-02') >= 2, T, `STB-GO-02 samples${why(B)}`);
    await poll();
    await poll();
    await waitFor(async () => (await row('STB-GO-02'))?.status === 'earning', T, 'STB-GO-02 earning');
    await putSettings({ stations: [{ name: 'STB-GO-02', auto_repair: true }] });
    B.journal({ MESSAGE: 'earnapp.service: Deactivated successfully.', SYSLOG_IDENTIFIER: 'systemd', _SYSTEMD_UNIT: 'init.scope' });
    // The agent holds an earnapp_stop for 10 s (it may belong to a restart) before reporting it.
    await waitFor(() => eventsOf('STB-GO-02', 'earnapp_stop').length === 1, T, `earnapp_stop event stored${why(B)}`);
    setUptime(UUID_B, 'STB-GO-02', 0);
    await poll();
    await poll();
    await waitFor(() => pB.cmds().length === 1, T, `restart_earnapp sent${why(B)}`);
    expect(pB.cmds()[0]).toMatchObject({ t: 'cmd', kind: 'preset', name: 'restart_earnapp', timeout_s: presetTimeoutS('restart_earnapp') });
    expect(commandRows()).toEqual([expect.objectContaining({ kind: 'preset', body: 'restart_earnapp', source: 'auto_repair', targets_json: JSON.stringify(['STB-GO-02']) })]);
    expect(outagesOf('STB-GO-02')).toEqual([{ cause: 'earnapp_stopped', kind: 'disconnected', t: null }]);
    expect(pA.cmds()).toEqual([]);
    if (bashDir) {
      const id = commandRows()[0]!.id;
      await waitFor(() => !!db().prepare('SELECT 1 FROM command_results WHERE command_id=?').get(id), T, `restart_earnapp result${why(B)}`);
      expect(db().prepare('SELECT exit_code e, stdout s FROM command_results WHERE command_id=?').get(id)).toEqual({ e: 0, s: 'fake restart_earnapp ok\n' });
      await waitFor(async () => (await overview()).attention.find((x) => x.name === 'STB-GO-02')?.repair.state === 'started', T, 'repair started');
    }
    // Recover so the ladder is cancelled (no reboot step later).
    setUptime(UUID_B, 'STB-GO-02', 7000);
    await poll();
    await waitFor(async () => (await row('STB-GO-02'))?.status === 'earning', T, 'STB-GO-02 recovered');
    await B.stop();
  }, 300_000);

  it.skipIf(!bashDir)('(d) command round trip: preset status, shell echo, long preset wifi_qc runs with its own timeout_s', async () => {
    const st = await command('STB-GO-01', { kind: 'preset', name: 'status' });
    expect(st).toMatchObject({ exit_code: 0, timed_out: false });
    expect(st.stdout).toContain('== fake status');
    const sh = await command('STB-GO-01', { kind: 'shell', script: 'echo hello-from-agent' });
    expect(sh).toMatchObject({ exit_code: 0, stdout: 'hello-from-agent\n', timed_out: false });
    const qc = await command('STB-GO-01', { kind: 'preset', name: 'wifi_qc' });
    expect(qc).toMatchObject({ exit_code: 0, stdout: 'done\n', timed_out: false });
    const sent = pA.cmds();
    expect(sent.map((c) => [c.kind, c.name ?? c.script, c.timeout_s])).toEqual([
      ['preset', 'status', 60],
      ['shell', 'echo hello-from-agent', 30], // the request default applies to shell scripts only
      ['preset', 'wifi_qc', presetTimeoutS('wifi_qc')],
    ]);
    expect(presetTimeoutS('wifi_qc')).toBe(120);
  }, 300_000);

  it('(e) offline buffering: samples and events taken while the link is cut arrive in order after it returns, with their own ts', async () => {
    pA.cut();
    const cutAt = Date.now();
    await sleep(800);
    A.journal({ MESSAGE: 'device (wlan0): state change: ip-config -> activated (reason \'none\')', _SYSTEMD_UNIT: 'NetworkManager.service' });
    await sleep(1700);
    const resumeAt = Date.now();
    expect(sampleCount('STB-GO-01', cutAt + 100)).toBe(0); // nothing got through while cut
    expect(eventsOf('STB-GO-01', 'link_up')).toEqual([]);
    pA.resume();
    await waitFor(() => sampleCount('STB-GO-01', cutAt + 100, resumeAt) >= 3 && eventsOf('STB-GO-01', 'link_up').length === 1, T, `backlog flushed${why(A)}`);
    const rows = db().prepare("SELECT ts FROM samples WHERE station_id=(SELECT id FROM stations WHERE name='STB-GO-01') AND ts>? AND ts<? ORDER BY rowid")
      .all(cutAt + 100, resumeAt) as { ts: number }[];
    const ts = rows.map((r) => r.ts);
    expect(ts).toEqual([...ts].sort((x, y) => x - y)); // inserted oldest first
    for (let i = 1; i < ts.length; i++) expect(ts[i]! - ts[i - 1]!).toBeGreaterThanOrEqual(150); // own sample times, ~300 ms apart
    const ev = eventsOf('STB-GO-01', 'link_up')[0]!;
    expect(ev.ts).toBeGreaterThan(cutAt);
    expect(ev.ts).toBeLessThan(resumeAt);
    await waitFor(async () => (await row('STB-GO-01'))?.status === 'earning', T, 'still earning');
  }, 120_000);

  it('(f) rejection safety: a wrong token without a state file is refused with 4401 and the queued backlog is kept', async () => {
    const startAt = Date.now();
    C.start('definitely-wrong-token-000000');
    await waitFor(() => pC.closeCodes().filter((c) => c === 4401).length >= 3, T, `three 4401 refusals${why(C)}`);
    await C.stop();
    expect(pC.closeCodes().every((c) => c === 4401)).toBe(true);
    expect(stationRow('STB-GO-BAD')).toBeUndefined();
    expect(existsSync(C.statePath)).toBe(false);
    const q = readQueueFile(C.queuePath).filter((m) => m.t === 'sample');
    expect(q.length).toBeGreaterThanOrEqual(3);
    const qts = q.map((m) => m.ts as number);
    expect(qts).toEqual([...qts].sort((x, y) => x - y));
    expect(qts[0]! - startAt).toBeLessThan(10_000); // the very first sample is still there
    expect(q[0]).toMatchObject({ cpu_pct: 12, temp_c: 48, earnapp_active: true, public_ip: '203.0.113.7' });
  }, 180_000);

  it.skipIf(process.platform !== 'linux')('(g) terminal: a PTY round trip through /terminal/<station> (Linux only: the agent PTY is a stub elsewhere)', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/terminal/STB-GO-01?cols=80&rows=24`, { headers: { cookie } });
    let out = '';
    ws.on('message', (d) => { out += d.toString(); });
    await new Promise<void>((res, rej) => { ws.once('open', () => res()); ws.once('error', rej); });
    ws.send(JSON.stringify({ t: 'data', data: 'echo pty-$((6*7))\n' }));
    await waitFor(() => out.includes('pty-42'), T, `pty output (got ${JSON.stringify(out.slice(-200))})`);
    ws.send(JSON.stringify({ t: 'data', data: 'exit\n' }));
    await new Promise<void>((res) => ws.once('close', () => res()));
  }, 120_000);

  it.skipIf(process.platform === 'linux')('(g-stub) terminal on a non-Linux agent: pty_open is answered with an explanation + pty_close through the browser socket', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/terminal/STB-GO-01?cols=80&rows=24`, { headers: { cookie } });
    let out = '';
    ws.on('message', (d) => { out += d.toString(); });
    const closed = new Promise<number>((res) => ws.once('close', (code) => res(code)));
    expect(await closed).toBe(1000);
    expect(out).toContain('terminal tidak dapat dibuka');
    expect(out).toContain('sesi terminal selesai');
  }, 120_000);

  it('(h) ts units: the agent sends epoch ms (stored samples are within 60 s of now, no seconds conversion)', async () => {
    const last = db().prepare("SELECT ts FROM samples WHERE station_id=(SELECT id FROM stations WHERE name='STB-GO-01') ORDER BY ts DESC LIMIT 1").get() as { ts: number };
    expect(Math.abs(last.ts - Date.now())).toBeLessThan(60_000);
    const range = db().prepare('SELECT min(ts) lo, max(ts) hi, count(*) n FROM samples').get() as { lo: number; hi: number; n: number };
    expect(range.n).toBeGreaterThan(10);
    expect(range.lo).toBeGreaterThanOrEqual(tStart - 1000);
    expect(range.hi).toBeLessThanOrEqual(Date.now() + 1000);
    expect(serverLog.filter((m) => m.includes('ts in seconds'))).toEqual([]);
  }, 60_000);
});
