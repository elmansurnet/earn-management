import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { authenticator } from 'otplib';
import { WebSocket } from 'ws';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { openDb } from '../src/db/index.js';
import { Bus } from '../src/bus.js';
import { buildApp, listRoutes, type AppDeps } from '../src/api/routes.js';
import { buildOverview, buildStationDetail, OVERVIEW_SNAPSHOT_SQL } from '../src/api/overview.js';
import { createHash } from 'node:crypto';
import { SettingsService } from '../src/api/settings.js';
import { setStationUuid } from '../src/earnapp/uuidHistory.js';
import { dayStartTs } from '../src/analytics/dayBoundary.js';
import { LiveHub } from '../src/api/live.js';
import { SessionStore } from '../src/auth/session.js';
import { LoginLimiter } from '../src/auth/limiter.js';
import { hashPassword } from '../src/auth/password.js';
import { PRESET_LABELS, PRESETS } from '../src/commands/presets.js';
import type { PtyStream } from '../src/commands/breakglass.js';
import type { Cmd, CmdResult } from '../src/protocol.js';
import type { Overview, StationDetail, SettingsView } from '../src/api/types.js';

const SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
const APP_SECRET = 'test-app-secret-0123456789abcdef';
const H = 3_600_000;
let HASH = '';
beforeAll(async () => { HASH = await hashPassword('pw'); });

const name = (i: number) => `stb-${String(i).padStart(2, '0')}`;

function seed(db: ReturnType<typeof openDb>, now: number): void {
  const st = db.prepare('INSERT INTO stations(name, earnapp_uuid, token_hash, group_name, auto_repair) VALUES (?,?,?,?,?)');
  const sm = db.prepare('INSERT INTO samples(station_id, ts, cpu_pct, temp_c, uptime_s, local_ip, public_ip, earnapp_active, earnapp_since_s) VALUES (?,?,?,?,?,?,?,?,?)');
  const sn = db.prepare('INSERT INTO earn_snapshots(uuid, ts, earned, uptime_ms, ips_json, earned_total) VALUES (?,?,?,?,?,?)');
  const cps = db.prepare('INSERT INTO earn_checkpoints(uuid, hour_ts, ts, earned, earned_total) VALUES (?,?,?,?,?)');
  const ip = db.prepare('INSERT INTO ip_history(station_id, ip, from_ts, to_ts) VALUES (?,?,?,NULL)');
  for (let i = 1; i <= 45; i++) {
    const id = Number(st.run(name(i), `u-${i}`, 'h', i <= 10 ? 'rumah' : null, i === 1 ? 1 : 0).lastInsertRowid);
    const pub = i <= 2 ? '1.1.1.1' : `10.0.0.${i}`;
    const lastTs = i === 4 ? now - 10 * 60_000 : now - 5_000; // stb-04 offline
    sm.run(id, lastTs - 15_000, 10, 40, 1000, `192.168.1.${i}`, pub, 1, 100);
    sm.run(id, lastTs, 12.5, 41, 1015, `192.168.1.${i}`, pub, i === 3 ? 0 : 1, 100); // stb-03 disconnected
    sn.run(`u-${i}`, now - 23 * H, 1, 5000, '[]', 1);
    sn.run(`u-${i}`, now - H, 1.5, 6000, '[]', 1.5);
    cps.run(`u-${i}`, Math.floor((now - 23 * H) / H) * H, now - 23 * H, 1, 1);
    cps.run(`u-${i}`, Math.floor((now - H) / H) * H, now - H, 1.5, 1.5);
    ip.run(id, pub, now - 8 * 24 * H);
  }
  sn.run('ghost', now - H, 9, 1, '[]', 9); // dashboard device with no station mapping
  db.prepare("INSERT INTO outages(station_id, from_ts, to_ts, cause, evidence_json, kind) VALUES (3, ?, NULL, 'oom', '[]', 'disconnected')").run(now - 20 * 60_000);
  const up = db.prepare('INSERT INTO settings(key,value) VALUES(?,?)');
  up.run('earnapp_session_status', 'valid');
  up.run('earnapp_session_checked_at', String(now - 60_000));
}

interface Ctx { app: FastifyInstance; db: ReturnType<typeof openDb>; deps: AppDeps; sent: { station: string; msg: any }[] }
let current: Ctx | null = null;

function setup(over: Partial<AppDeps> = {}): Ctx {
  const db = openDb(':memory:');
  const now = Date.now();
  seed(db, now);
  const sent: { station: string; msg: any }[] = [];
  const deps: AppDeps = {
    db,
    bus: new Bus(),
    settings: new SettingsService(db, APP_SECRET),
    sessions: new SessionStore(),
    limiter: new LoginLimiter(5, 900_000),
    auth: { passwordHash: HASH, totpSecret: SECRET },
    send: async (station: string, cmd: Cmd): Promise<CmdResult> => ({ t: 'cmd_result', id: cmd.id, exit_code: 0, stdout: `out ${station}`, stderr: '', timed_out: false }),
    stationSend: (station, msg) => { sent.push({ station, msg }); return true; },
    repair: { manualRepair: vi.fn(async () => {}) },
    live: new LiveHub(),
    state: { unmapped: 1, repair: new Map([[name(3), 'held' as const]]) },
    ...over,
  };
  const app = buildApp(deps);
  current = { app, db, deps, sent };
  return current;
}

afterEach(async () => {
  if (current) { await current.app.close(); current.db.close(); current = null; }
});

async function login(app: FastifyInstance, headers: Record<string, string> = {}) {
  const r = await app.inject({ method: 'POST', url: '/api/login', headers, payload: { password: 'pw', totp: authenticator.generate(SECRET) } });
  expect(r.statusCode).toBe(200);
  const c = r.cookies.find((x) => x.name === 'sid')!;
  return { cookie: `sid=${c.value}`, csrf: (r.json() as { csrf: string }).csrf, res: r, raw: c };
}

describe('auth', () => {
  it('GET /api/overview without session -> 401', async () => {
    const { app } = setup();
    const r = await app.inject({ method: 'GET', url: '/api/overview' });
    expect(r.statusCode).toBe(401);
    const bad = await app.inject({ method: 'GET', url: '/api/overview', headers: { cookie: 'sid=deadbeef' } });
    expect(bad.statusCode).toBe(401);
  });

  it('wrong password -> 401; after 5 failures from one IP -> 429 even with right credentials', async () => {
    const { app, db } = setup();
    for (let i = 0; i < 5; i++) {
      const r = await app.inject({ method: 'POST', url: '/api/login', payload: { password: 'nope', totp: authenticator.generate(SECRET) } });
      expect(r.statusCode).toBe(401);
    }
    const r = await app.inject({ method: 'POST', url: '/api/login', payload: { password: 'pw', totp: authenticator.generate(SECRET) } });
    expect(r.statusCode).toBe(429);
    const audits = db.prepare("SELECT COUNT(*) c FROM audit WHERE action='login_failed'").get() as { c: number };
    expect(audits.c).toBe(5);
  });

  it('wrong TOTP -> 401; malformed body -> 400', async () => {
    const { app } = setup();
    const code = authenticator.generate(SECRET);
    const wrong = String((Number(code) + 1) % 1_000_000).padStart(6, '0');
    expect((await app.inject({ method: 'POST', url: '/api/login', payload: { password: 'pw', totp: wrong } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/login', payload: { password: 1 } })).statusCode).toBe(400);
  });

  it('success sets an HttpOnly SameSite=Strict cookie and returns csrf; session works', async () => {
    const { app } = setup();
    const { cookie, csrf, raw } = await login(app);
    expect(raw.httpOnly).toBe(true);
    expect(raw.sameSite).toBe('Strict');
    expect(raw.path).toBe('/');
    expect(raw.secure).toBeFalsy();
    expect(raw.maxAge).toBe(12 * 3600);
    expect(csrf).toMatch(/^[0-9a-f]{64}$/);
    const me = await app.inject({ method: 'GET', url: '/api/me', headers: { cookie } });
    expect(me.json()).toEqual({ csrf });
  });

  it('a TOTP code cannot be replayed', async () => {
    const { app } = setup();
    const totp = authenticator.generate(SECRET);
    expect((await app.inject({ method: 'POST', url: '/api/login', payload: { password: 'pw', totp } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/api/login', payload: { password: 'pw', totp } })).statusCode).toBe(401);
  });

  it('cookie is Secure with COOKIE_SECURE, or behind https when trustProxy is on', async () => {
    const a = setup({ cookieSecure: true });
    expect((await login(a.app)).raw.secure).toBe(true);
    await a.app.close(); a.db.close(); current = null;
    const b = setup({ trustProxy: true });
    expect((await login(b.app, { 'x-forwarded-proto': 'https' })).raw.secure).toBe(true);
    await b.app.close(); b.db.close(); current = null;
    const c = setup({ trustProxy: false });
    expect((await login(c.app, { 'x-forwarded-proto': 'https' })).raw.secure).toBeFalsy();
  });

  it('logout destroys the session', async () => {
    const { app } = setup();
    const { cookie, csrf } = await login(app);
    expect((await app.inject({ method: 'POST', url: '/api/logout', headers: { cookie, 'x-csrf-token': csrf } })).statusCode).toBe(204);
    expect((await app.inject({ method: 'GET', url: '/api/overview', headers: { cookie } })).statusCode).toBe(401);
  });
});

describe('overview + station detail', () => {
  it('returns the 45 mapped stations only, with kpis, attention, ip ranking and shared IPs', async () => {
    const now0 = Date.now();
    const { app } = setup();
    const { cookie } = await login(app);
    const r = await app.inject({ method: 'GET', url: '/api/overview', headers: { cookie } });
    expect(r.statusCode).toBe(200);
    const o = r.json() as Overview;
    expect(o.stations).toHaveLength(45);
    expect(o.stations.map((s) => s.name)).not.toContain('ghost');
    expect(o.unmapped).toBe(1);
    expect(o.kpis.total).toBe(45);
    expect(o.kpis.online).toBe(44);
    expect(o.kpis.earnedToday).toBeGreaterThanOrEqual(0);
    expect(o.dayStart).toBeLessThanOrEqual(Date.now());
    expect(o.lastEarnUpdate).toBeGreaterThan(now0 - 2 * H);
    expect(o.withdrawals).toEqual([]);
    expect(o.kpis.sharedIpCount).toBe(1);
    expect(o.session).toMatchObject({ status: 'valid' });
    const s1 = o.stations.find((s) => s.name === 'stb-01')!;
    expect(s1).toMatchObject({ status: 'earning', cpuPct: 12.5, tempC: 41, uptimeS: 1015, earnappUptimeMs: 6000, localIp: '192.168.1.1', publicIp: '1.1.1.1', sharedIp: true, autoRepair: true, group: 'rumah' });
    expect(s1.earned24h).toBeCloseTo(0.5);
    expect(o.stations.find((s) => s.name === 'stb-03')).toMatchObject({ status: 'disconnected', cause: 'oom' });
    expect(o.stations.find((s) => s.name === 'stb-04')!.status).toBe('offline');
    expect(o.attention.map((a) => a.name).sort()).toEqual(['stb-03', 'stb-04']);
    const a3 = o.attention.find((a) => a.name === 'stb-03')!;
    expect(a3).toMatchObject({ status: 'disconnected', cause: 'oom', repair: { auto: false, state: 'held' } });
    expect(a3.durationMs).toBeGreaterThanOrEqual(20 * 60_000);
    expect(o.sharedIps).toEqual([{ ip: '1.1.1.1', stations: ['stb-01', 'stb-02'] }]);
    expect(o.ipRanking[0]).toMatchObject({ ip: '1.1.1.1' });
    expect(o.ipRanking[0]!.earned7d).toBeCloseTo(1.0);
  });

  it('GET /api/stations/:name returns samples, ip history and outages; unknown -> 404', async () => {
    const { app } = setup();
    const { cookie } = await login(app);
    const r = await app.inject({ method: 'GET', url: '/api/stations/stb-03', headers: { cookie } });
    expect(r.statusCode).toBe(200);
    const d = r.json() as StationDetail;
    expect(d.station.name).toBe('stb-03');
    expect(d.samples).toHaveLength(2);
    expect(d.ipHistory).toEqual([expect.objectContaining({ ip: '10.0.0.3', to: null })]);
    expect(d.outages).toEqual([expect.objectContaining({ cause: 'oom', to: null, kind: 'disconnected' })]);
    expect((await app.inject({ method: 'GET', url: '/api/stations/nope', headers: { cookie } })).statusCode).toBe(404);
  });

  it('GET /api/presets returns {labels, presets}; GET /api/audit lists entries', async () => {
    const { app } = setup();
    const { cookie } = await login(app);
    expect((await app.inject({ method: 'GET', url: '/api/presets', headers: { cookie } })).json()).toEqual({ labels: PRESET_LABELS, presets: PRESETS });
    const a = (await app.inject({ method: 'GET', url: '/api/audit?limit=10', headers: { cookie } })).json() as { action: string }[];
    expect(a.map((x) => x.action)).toContain('login');
  });
});

describe('commands', () => {
  const body = { targets: ['stb-01', 'stb-02', 'stb-05'], spec: { kind: 'preset', name: 'status' }, timeoutS: 5 };

  it('mutations without or with a wrong x-csrf-token -> 403', async () => {
    const { app } = setup();
    const { cookie, csrf } = await login(app);
    expect((await app.inject({ method: 'POST', url: '/api/commands', headers: { cookie }, payload: { ...body, confirm: 3 } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/commands', headers: { cookie, 'x-csrf-token': csrf.slice(1) + 'a' }, payload: { ...body, confirm: 3 } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'PUT', url: '/api/settings', headers: { cookie }, payload: { idle_cycles: 5 } })).statusCode).toBe(403);
  });

  it('3 targets without confirm -> 409; invalid input -> 400', async () => {
    const { app } = setup();
    const { cookie, csrf } = await login(app);
    const h = { cookie, 'x-csrf-token': csrf };
    const r = await app.inject({ method: 'POST', url: '/api/commands', headers: h, payload: body });
    expect(r.statusCode).toBe(409);
    expect(r.json()).toMatchObject({ expected: 3 });
    expect((await app.inject({ method: 'POST', url: '/api/commands', headers: h, payload: { ...body, spec: { kind: 'preset', name: 'rm_rf' }, confirm: 3 } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/commands', headers: h, payload: { targets: [], spec: body.spec } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/commands', headers: h, payload: { targets: ['nope'], spec: body.spec } })).statusCode).toBe(400);
  });

  it('streams one NDJSON line per target and records the command', async () => {
    const { app, db } = setup();
    const { cookie, csrf } = await login(app);
    const r = await app.inject({ method: 'POST', url: '/api/commands', headers: { cookie, 'x-csrf-token': csrf }, payload: { ...body, confirm: 3 } });
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toMatch(/application\/x-ndjson/);
    const lines = r.body.trim().split('\n').map((l) => JSON.parse(l));
    expect(lines).toHaveLength(3);
    expect(lines.map((l) => l.station).sort()).toEqual(body.targets);
    expect(lines[0].result).toMatchObject({ exit_code: 0 });
    expect(db.prepare("SELECT COUNT(*) c FROM audit WHERE action='command'").get()).toEqual({ c: 1 });
    expect(db.prepare('SELECT target_count, kind, body FROM commands').get()).toEqual({ target_count: 3, kind: 'preset', body: 'status' });
    expect(db.prepare('SELECT COUNT(*) c FROM command_results').get()).toEqual({ c: 3 });
  });

  it('final review I2: audit names the targets and command_id; GET /api/commands[/:id] returns per-station results', async () => {
    const { app, db } = setup({
      send: async (station: string, cmd: Cmd): Promise<CmdResult> => {
        if (station === 'stb-05') throw new Error('station offline');
        return { t: 'cmd_result', id: cmd.id, exit_code: station === 'stb-02' ? 3 : 0, stdout: 'x'.repeat(40_000), stderr: '', timed_out: false };
      },
    });
    const { cookie, csrf } = await login(app);
    const r = await app.inject({ method: 'POST', url: '/api/commands', headers: { cookie, 'x-csrf-token': csrf }, payload: { ...body, confirm: 3 } });
    expect(r.statusCode).toBe(200);
    const id = r.headers['x-command-id'] as string;
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    const a = JSON.parse((db.prepare("SELECT detail_json d FROM audit WHERE action='command'").get() as { d: string }).d);
    expect(a).toMatchObject({ command_id: id, targets: body.targets, count: 3, kind: 'preset', command: 'status' });
    const list = (await app.inject({ method: 'GET', url: '/api/commands?limit=5', headers: { cookie } })).json() as any[];
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id, kind: 'preset', body: 'status', source: 'command', targets: body.targets, done: 3, failed: 2 });
    const d = (await app.inject({ method: 'GET', url: `/api/commands/${id}`, headers: { cookie } })).json() as any;
    expect(d.results.map((x: any) => [x.station, x.exitCode, x.error])).toEqual([['stb-01', 0, null], ['stb-02', 3, null], ['stb-05', null, 'station offline']]);
    expect(d.results[0].stdout.length).toBe(16_384); // truncated in the API view
    expect(d.results[0].truncated).toBe(true);
    expect((await app.inject({ method: 'GET', url: '/api/commands/nope', headers: { cookie } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/api/commands', headers: {} })).statusCode).toBe(401);
  });

  it('POST /api/repair starts manual repair per target -> 202', async () => {
    const { app, deps, db } = setup();
    const { cookie, csrf } = await login(app);
    const denied = await app.inject({ method: 'POST', url: '/api/repair', headers: { cookie, 'x-csrf-token': csrf }, payload: { targets: ['stb-03', 'stb-04'] } });
    expect(denied.statusCode).toBe(409); // final review minor: same confirm rule as /api/commands
    expect(denied.json()).toMatchObject({ expected: 2 });
    expect((await app.inject({ method: 'POST', url: '/api/repair', headers: { cookie, 'x-csrf-token': csrf }, payload: { targets: ['stb-03', 'stb-04'], confirm: 3 } })).statusCode).toBe(409);
    expect(deps.repair.manualRepair).not.toHaveBeenCalled();
    expect((await app.inject({ method: 'POST', url: '/api/repair', headers: { cookie, 'x-csrf-token': csrf }, payload: { targets: ['stb-03'] } })).statusCode).toBe(202);
    const r = await app.inject({ method: 'POST', url: '/api/repair', headers: { cookie, 'x-csrf-token': csrf }, payload: { targets: ['stb-03', 'stb-04'], confirm: 2 } });
    expect(r.statusCode).toBe(202);
    expect(deps.repair.manualRepair).toHaveBeenCalledTimes(3);
    expect(db.prepare("SELECT COUNT(*) c FROM audit WHERE action='manual_repair'").get()).toEqual({ c: 2 });
    expect(db.prepare("SELECT COUNT(*) c FROM audit WHERE action='manual_repair_rejected'").get()).toEqual({ c: 2 });
    expect((await app.inject({ method: 'POST', url: '/api/repair', headers: { cookie, 'x-csrf-token': csrf }, payload: { targets: ['nope'] } })).statusCode).toBe(400);
  });
});

describe('final review I1: re-enroll', () => {
  it('POST /api/stations/:name/reenroll needs csrf, clears token_hash, is audited; unknown -> 404', async () => {
    const { app, db } = setup();
    const { cookie, csrf } = await login(app);
    const url = '/api/stations/stb-02/reenroll';
    expect((await app.inject({ method: 'POST', url, headers: { cookie } })).statusCode).toBe(403);
    expect((db.prepare("SELECT token_hash h FROM stations WHERE name='stb-02'").get() as { h: string }).h).toBe('h');
    const r = await app.inject({ method: 'POST', url, headers: { cookie, 'x-csrf-token': csrf } });
    expect(r.statusCode).toBe(200);
    expect((db.prepare("SELECT token_hash h FROM stations WHERE name='stb-02'").get() as { h: string }).h).toBe('');
    expect((db.prepare("SELECT token_hash h FROM stations WHERE name='stb-03'").get() as { h: string }).h).toBe('h');
    const a = db.prepare("SELECT detail_json d FROM audit WHERE action='station_reenroll'").all() as { d: string }[];
    expect(a.map((x) => JSON.parse(x.d))).toEqual([{ station: 'stb-02' }]);
    expect((await app.inject({ method: 'POST', url: '/api/stations/nope/reenroll', headers: { cookie, 'x-csrf-token': csrf } })).statusCode).toBe(404);
  });
});

describe('settings', () => {
  it('cookie and telegram token are write-only; GET shows *_set flags and never the values', async () => {
    const { app, db, deps } = setup();
    const { cookie, csrf } = await login(app);
    const h = { cookie, 'x-csrf-token': csrf };
    const before = (await app.inject({ method: 'GET', url: '/api/settings', headers: { cookie } })).json() as SettingsView;
    expect(before).toMatchObject({ cookie_set: false, telegram_token_set: false, idle_cycles: 3, day_start: '07:15', tz: 'Asia/Jakarta', earn_window_start_min: 20, earn_window_end_min: 30, session_provider: 'manual-cookie', auto_repair_global: false, auto_repair_kill_switch: false });
    const SECRET_COOKIE = 'oauth-refresh-token=SUPERSECRETCOOKIEVALUE';
    const put = await app.inject({ method: 'PUT', url: '/api/settings', headers: h, payload: {
      earnapp_cookie: SECRET_COOKIE, telegram_token: '123:BOTTOKENVALUE', telegram_chat_id: '42',
      idle_cycles: 5, day_start: '06:30', tz: 'Asia/Kolkata', earn_window_start_min: 10, earn_window_end_min: 40, auto_repair_global: true, session_provider: 'chrome-cdp', cdp_url: 'http://chrome:9222',
      stations: [{ name: 'stb-05', auto_repair: true, group_name: 'gudang' }],
    } });
    expect(put.statusCode).toBe(200);
    expect(put.body).not.toContain('SUPERSECRETCOOKIEVALUE');
    const g = await app.inject({ method: 'GET', url: '/api/settings', headers: { cookie } });
    expect(g.body).not.toContain('SUPERSECRETCOOKIEVALUE');
    expect(g.body).not.toContain('BOTTOKENVALUE');
    expect(g.json()).toMatchObject({ cookie_set: true, telegram_token_set: true, telegram_chat_id: '42', idle_cycles: 5, day_start: '06:30', tz: 'Asia/Kolkata', earn_window_start_min: 10, earn_window_end_min: 40, auto_repair_global: true, session_provider: 'chrome-cdp', cdp_url: 'http://chrome:9222' });
    expect((g.json() as SettingsView).stations.find((s) => s.name === 'stb-05')).toEqual({ name: 'stb-05', auto_repair: true, group_name: 'gudang' });
    const stored = (db.prepare("SELECT value FROM settings WHERE key='earnapp_cookie'").get() as { value: string }).value;
    expect(stored).not.toContain('SUPERSECRET');
    expect(deps.settings.cookie()).toBe(SECRET_COOKIE);
    const audit = JSON.stringify(db.prepare("SELECT detail_json FROM audit WHERE action='settings'").all());
    expect(audit).not.toContain('SUPERSECRET');
    expect(audit).toContain('earnapp_cookie');
  });

  it('rejects invalid settings with 400', async () => {
    const { app } = setup();
    const { cookie, csrf } = await login(app);
    const h = { cookie, 'x-csrf-token': csrf };
    for (const payload of [{ idle_cycles: 0 }, { idle_cycles: 25 }, { idle_threshold_min: 60 }, { tz: 'Mars/X' }, { day_start: '7:5' }, { earn_window_start_min: 30, earn_window_end_min: 30 }, { earn_window_start_min: 30, earn_window_end_min: 34 }, { earn_window_start_min: 45 }, { session_provider: 'x' }, { bogus: 1 }, { stations: [{ name: 'nope', auto_repair: true }] }]) {
      expect((await app.inject({ method: 'PUT', url: '/api/settings', headers: h, payload })).statusCode).toBe(400);
    }
  });
});

describe('overview earning (checkpoints, day boundary)', () => {
  it('earnedToday counts a uuid shared by two stations once', async () => {
    const { app, db } = setup();
    const { cookie } = await login(app);
    db.prepare('DELETE FROM earn_checkpoints').run();
    const boundary = dayStartTs(Date.now(), '07:15', 'Asia/Jakarta');
    const cp = db.prepare('INSERT INTO earn_checkpoints(uuid, hour_ts, ts, earned, earned_total) VALUES (?,?,?,?,?)');
    cp.run('u-1', 1, boundary - H, 0, 5);
    cp.run('u-1', 2, boundary + H, 0, 6);
    db.prepare("UPDATE stations SET earnapp_uuid='u-1'").run(); // every station shares u-1
    const o = (await app.inject({ method: 'GET', url: '/api/overview', headers: { cookie } })).json() as Overview;
    expect(o.kpis.earnedToday).toBeCloseTo(1, 6);
  });
  it('earnedToday counts only since the 07:15 WIB boundary; withdraw is listed, not negative', async () => {
    const { app, db } = setup();
    const { cookie } = await login(app);
    db.prepare('DELETE FROM earn_checkpoints').run();
    const now = Date.now();
    const boundary = dayStartTs(now, '07:15', 'Asia/Jakarta');
    const cp = db.prepare('INSERT INTO earn_checkpoints(uuid, hour_ts, ts, earned, earned_total) VALUES (?,?,?,?,?)');
    cp.run('u-1', 1, boundary - 2 * H, 0.2, 5);   // baseline before boundary
    cp.run('u-1', 2, boundary + H, 0.1, 5.75);   // withdrew in between, earned_total still grows
    cp.run('u-2', 1, boundary - H, 0, 3);
    cp.run('u-2', 2, boundary + 2 * H, 0, 3.25);
    db.prepare('INSERT INTO earn_withdrawals(uuid, ts, earned_before, earned_after, earned_total) VALUES (?,?,?,?,?)').run('u-1', now - H, 0.9, 0.1, 5.75);
    const o = (await app.inject({ method: 'GET', url: '/api/overview', headers: { cookie } })).json() as Overview;
    expect(o.dayStart).toBe(boundary);
    expect(o.dayStartLabel).toBe('07:15 WIB');
    expect(o.kpis.earnedToday).toBeCloseTo(1, 6);
    expect(o.lastEarnUpdate).toBe(boundary + 2 * H);
    expect(o.withdrawals).toEqual([{ name: 'stb-01', ts: now - H, before: 0.9, after: 0.1 }]);
  });

  it('idle after 4 consecutive flat checkpoints (3 cycles); a single flat cycle stays earning', async () => {
    const { app, db } = setup();
    const { cookie } = await login(app);
    db.prepare('DELETE FROM earn_checkpoints').run();
    const now = Date.now();
    const cp = db.prepare('INSERT INTO earn_checkpoints(uuid, hour_ts, ts, earned, earned_total) VALUES (?,?,?,?,?)');
    const h0 = Math.floor(now / H) * H;
    for (let k = 0; k < 4; k++) cp.run('u-1', h0 - k * H, now - 1000 - k * H, 0.1, 2); // flat
    for (let k = 0; k < 2; k++) cp.run('u-2', h0 - k * H, now - 1000 - k * H, 0.1, 2); // one flat cycle only
    const o = (await app.inject({ method: 'GET', url: '/api/overview', headers: { cookie } })).json() as Overview;
    expect(o.stations.find((s) => s.name === 'stb-01')!.status).toBe('idle');
    expect(o.stations.find((s) => s.name === 'stb-02')!.status).toBe('earning');
  });
});

describe('overview with uuid history', () => {
  it('station earning sums all its uuids; old uuid on the dashboard is unmapped (no alert); isIdle sees only the current uuid', async () => {
    const { app, db } = setup();
    const { cookie } = await login(app);
    const now = Date.now();
    // stb-01 reinstalled: u-1 (old: +0.5 in 24h from seed) -> u-new
    expect(setStationUuid(db, 1, 'sdk-node-new', now - 3 * H)).toBe(true);
    const cp = db.prepare('INSERT INTO earn_checkpoints(uuid, hour_ts, ts, earned, earned_total) VALUES (?,?,?,?,?)');
    cp.run('sdk-node-new', Math.floor((now - 2 * H) / H) * H, now - 2 * H, 0.1, 2);
    cp.run('sdk-node-new', Math.floor((now - 1 * H) / H) * H, now - H + 1000, 0.35, 2.25);
    const o = (await app.inject({ method: 'GET', url: '/api/overview', headers: { cookie } })).json() as Overview;
    const row = o.stations.find((s) => s.name === 'stb-01')!;
    expect(row.earned24h).toBeCloseTo(0.5 + 0.25, 6);
    expect(row.status).not.toBe('idle');
  });
});

describe('websockets', () => {
  async function listen(app: FastifyInstance): Promise<string> {
    await app.listen({ port: 0, host: '127.0.0.1' });
    return `ws://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  }
  function rejected(url: string, headers: Record<string, string> = {}): Promise<number> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url, { headers });
      ws.on('unexpected-response', (_req, res) => { resolve(res.statusCode ?? 0); ws.terminate(); });
      ws.on('open', () => { ws.close(); reject(new Error('upgrade was accepted')); });
      ws.on('error', () => {});
    });
  }
  function open(url: string, cookie: string): Promise<{ ws: WebSocket; frames: (string | Buffer)[]; closed: Promise<void> }> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url, { headers: { cookie } });
      const frames: (string | Buffer)[] = [];
      const closed = new Promise<void>((r) => ws.on('close', () => r()));
      ws.on('message', (d, isBinary) => frames.push(isBinary ? (d as Buffer) : d.toString()));
      ws.on('open', () => resolve({ ws, frames, closed }));
      ws.on('unexpected-response', (_q, res) => reject(new Error(`status ${res.statusCode}`)));
    });
  }
  const until = async (fn: () => boolean) => { for (let i = 0; i < 200 && !fn(); i++) await new Promise((r) => setTimeout(r, 10)); };

  it('unauthenticated upgrades to /terminal, /breakglass and /live are rejected with 401; foreign Origin with 403', async () => {
    const { app } = setup();
    const base = await listen(app);
    expect(await rejected(`${base}/terminal/stb-01`)).toBe(401);
    expect(await rejected(`${base}/breakglass/stb-01`)).toBe(401);
    expect(await rejected(`${base}/live`)).toBe(401);
    const { cookie } = await login(app);
    expect(await rejected(`${base}/live`, { cookie, origin: 'https://evil.example' })).toBe(403);
    expect(await rejected(`${base}/nope`, { cookie })).toBe(404);
  });

  it('/live pushes an overview on connect and relays broadcasts', async () => {
    const { app, deps } = setup();
    const base = await listen(app);
    const { cookie } = await login(app);
    const c = await open(`${base}/live`, cookie);
    await until(() => c.frames.length > 0);
    const first = JSON.parse(c.frames[0] as string);
    expect(first.type).toBe('overview');
    expect(first.data.stations).toHaveLength(45);
    deps.live.broadcast({ type: 'status_change', station: 'stb-01', from: 'earning', to: 'offline', ts: 1 });
    await until(() => c.frames.length > 1);
    expect(JSON.parse(c.frames[1] as string)).toMatchObject({ type: 'status_change', station: 'stb-01' });
    c.ws.close();
  });

  it('/terminal/:station bridges to the agent PTY', async () => {
    const ctx = setup();
    const base = await listen(ctx.app);
    const { cookie } = await login(ctx.app);
    const c = await open(`${base}/terminal/stb-01?cols=100&rows=30`, cookie);
    await until(() => ctx.sent.length > 0);
    const openMsg = ctx.sent[0]!;
    expect(openMsg).toMatchObject({ station: 'stb-01', msg: { t: 'pty_open', cols: 100, rows: 30 } });
    const sid = openMsg.msg.sid as string;
    c.ws.send(Buffer.from('ls\n'));
    c.ws.send(JSON.stringify({ t: 'resize', cols: 120, rows: 40 }));
    await until(() => ctx.sent.length >= 3);
    expect(ctx.sent[1]!.msg).toEqual({ t: 'pty_data', sid, data: Buffer.from('ls\n').toString('base64') });
    expect(ctx.sent[2]!.msg).toEqual({ t: 'pty_resize', sid, cols: 120, rows: 40 });
    ctx.deps.bus.emit('pty_data', 1, { t: 'pty_data', sid, data: Buffer.from('hello').toString('base64') });
    await until(() => c.frames.length > 0);
    expect(Buffer.from(c.frames[0] as Buffer).toString()).toBe('hello');
    c.ws.close();
    await until(() => ctx.sent.some((s) => s.msg.t === 'pty_close'));
    expect(ctx.sent.at(-1)!.msg).toEqual({ t: 'pty_close', sid });
  });

  it('fix wave S2: an agent pty_close ends the browser terminal (final text frame, close 1000); foreign closes are ignored', async () => {
    const ctx = setup();
    const base = await listen(ctx.app);
    const { cookie } = await login(ctx.app);
    const c = await open(`${base}/terminal/stb-01`, cookie);
    let code = 0;
    c.ws.on('close', (cc) => { code = cc; });
    await until(() => ctx.sent.length > 0);
    const sid = ctx.sent[0]!.msg.sid as string;
    ctx.deps.bus.emit('pty_close', 2, { t: 'pty_close', sid }); // another station: ignored
    ctx.deps.bus.emit('pty_close', 1, { t: 'pty_close', sid: 'other' }); // another session: ignored
    await new Promise((r) => setTimeout(r, 100));
    expect(c.ws.readyState).toBe(WebSocket.OPEN);
    ctx.deps.bus.emit('pty_close', 1, { t: 'pty_close', sid });
    await c.closed;
    expect(code).toBe(1000);
    expect(c.frames.at(-1)).toBe('sesi terminal selesai');
    expect(ctx.deps.bus.listenerCount('pty_data')).toBe(0);
    expect(ctx.deps.bus.listenerCount('pty_close')).toBe(0);
    // the agent already ended the session: the server does not send pty_close back
    expect(ctx.sent.filter((s) => s.msg.t === 'pty_close')).toHaveLength(0);
  });

  it('/breakglass/:station forwards onExit errors as a text frame, then closes', async () => {
    const fake = (): PtyStream => ({
      write: () => {}, resize: () => {}, close: () => {}, onData: () => {},
      onExit: (cb) => { setTimeout(() => cb(null, new Error('spawn tailscale ENOENT')), 20); },
    });
    const { app } = setup({ openBreakGlass: fake });
    const base = await listen(app);
    const { cookie } = await login(app);
    const c = await open(`${base}/breakglass/stb-01`, cookie);
    await c.closed;
    expect(c.frames).toContain('tailscale not available: spawn tailscale ENOENT');
  });
});

describe('fix round 1: auth is decided by the matched route, not the raw URL', () => {
  const odd = [
    ['GET', '/%61pi/overview'], ['POST', '/%61pi/commands'], ['PUT', '/%61pi/settings'], ['GET', '//api/overview'],
    ['GET', '/api/../api/overview'], ['GET', '/API/overview'], ['GET', '/api%2Foverview'], ['GET', '/./api/overview'],
    ['GET', '/api/overview/'], ['GET', '/%2561pi/overview'], ['GET', '/api/stations/%2e%2e'], ['GET', '/api//overview'],
  ] as const;
  const payload = { targets: ['stb-01', 'stb-02'], spec: { kind: 'shell', script: 'id' }, confirm: 2, earnapp_cookie: 'X' };

  it('odd paths without a session are 401 or 404, never 200, and run nothing', async () => {
    const send = vi.fn(async () => { throw new Error('must not run'); });
    const { app, deps } = setup({ send });
    for (const [method, url] of odd) {
      const r = await app.inject({ method, url, payload: method === 'GET' ? undefined : payload });
      expect([401, 404], `${method} ${url} -> ${r.statusCode}`).toContain(r.statusCode);
    }
    expect(send).not.toHaveBeenCalled();
    expect(deps.settings.cookie()).toBeNull();
  });

  it('with a session, odd paths behave like the canonical route (incl. CSRF) or 404 consistently', async () => {
    const send = vi.fn(async (_s: string, cmd: Cmd): Promise<CmdResult> => ({ t: 'cmd_result', id: cmd.id, exit_code: 0, stdout: '', stderr: '', timed_out: false }));
    const { app, deps } = setup({ send });
    const { cookie, csrf } = await login(app);
    for (const [method, url] of odd) {
      const noCsrf = await app.inject({ method, url, headers: { cookie }, payload: method === 'GET' ? undefined : payload });
      if (method !== 'GET') expect([403, 404], `${method} ${url}`).toContain(noCsrf.statusCode);
      else expect([200, 404], `${method} ${url}`).toContain(noCsrf.statusCode);
    }
    expect(send).not.toHaveBeenCalled();
    expect(deps.settings.cookie()).toBeNull();
    const ok = await app.inject({ method: 'GET', url: '/%61pi/overview', headers: { cookie, 'x-csrf-token': csrf } });
    expect(ok.statusCode).toBe(200); // decoded to /api/overview: same route, same guard
  });

  it('every registered route except the listed public ones answers 401 without a session', async () => {
    const { app } = setup();
    await app.ready();
    const PUBLIC = new Set(['POST /api/login']);
    const routes = listRoutes(app);
    expect(routes.length).toBeGreaterThanOrEqual(12);
    for (const { method, url } of routes) {
      if (PUBLIC.has(`${method} ${url}`)) continue;
      const path = url.replace(/:(\w+)/g, 'stb-01').replace('*', 'x');
      const r = await app.inject({ method: method as 'GET', url: path, payload: method === 'GET' || method === 'HEAD' ? undefined : {} });
      expect(r.statusCode, `${method} ${url}`).toBe(401);
    }
  });
});

describe('fix round 1: login limiter behind a proxy', () => {
  const fail = (app: FastifyInstance, xff: string) => app.inject({
    method: 'POST', url: '/api/login', headers: { 'x-forwarded-for': xff }, payload: { password: 'nope', totp: '000000' },
  });

  it('with 1 trusted hop, keys on the entry appended by the proxy; rotating the spoofed left-most entry does not help', async () => {
    const { app } = setup({ trustProxy: 1 });
    for (let i = 0; i < 5; i++) expect((await fail(app, `6.6.6.${i}, 1.2.3.4`)).statusCode).toBe(401);
    expect((await fail(app, '7.7.7.7, 1.2.3.4')).statusCode).toBe(429);
    expect((await fail(app, '6.6.6.6, 5.5.5.5')).statusCode).toBe(401); // a different real client
  });

  it('a global failure cap across all IPs returns 429', async () => {
    const { app } = setup({ trustProxy: 1, globalLimiter: new LoginLimiter(3, 900_000) });
    for (let i = 0; i < 3; i++) expect((await fail(app, `9.9.9.${i}`)).statusCode).toBe(401);
    expect((await fail(app, '8.8.8.8')).statusCode).toBe(429);
    const ok = await app.inject({ method: 'POST', url: '/api/login', headers: { 'x-forwarded-for': '8.8.4.4' }, payload: { password: 'pw', totp: authenticator.generate(SECRET) } });
    expect(ok.statusCode).toBe(429);
  });
});

describe('fix round 1: enroll token and /live session', () => {
  it('PUT enroll_token stores only its sha256', async () => {
    const { app, db } = setup();
    const { cookie, csrf } = await login(app);
    const r = await app.inject({ method: 'PUT', url: '/api/settings', headers: { cookie, 'x-csrf-token': csrf }, payload: { enroll_token: 'enroll-secret-0123456789' } });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ enroll_token_set: true });
    expect(r.body).not.toContain('enroll-secret');
    expect(db.prepare("SELECT value FROM settings WHERE key='enroll_token'").get())
      .toEqual({ value: 'sha256:' + createHash('sha256').update('enroll-secret-0123456789').digest('hex') });
  });

  it('/live is closed with 4401 on the next broadcast after logout', async () => {
    const { app, deps } = setup();
    await app.listen({ port: 0, host: '127.0.0.1' });
    const base = `ws://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    const { cookie, csrf } = await login(app);
    const ws = new WebSocket(`${base}/live`, { headers: { cookie } });
    const code = new Promise<number>((r) => ws.on('close', (c) => r(c)));
    await new Promise((r) => ws.on('open', r));
    expect((await app.inject({ method: 'POST', url: '/api/logout', headers: { cookie, 'x-csrf-token': csrf } })).statusCode).toBe(204);
    deps.live.broadcast({ type: 'status_change', station: 'stb-01', from: null, to: 'offline', ts: 1 });
    expect(await code).toBe(4401);
  });
});

describe('fix round 1: websocket odd paths', () => {
  it('encoded / doubled / trailing-slash / case variants never upgrade without a session', async () => {
    const { app } = setup();
    await app.listen({ port: 0, host: '127.0.0.1' });
    const base = `ws://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    const status = (p: string) => new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(base + p);
      ws.on('unexpected-response', (_q, res) => { resolve(res.statusCode ?? 0); ws.terminate(); });
      ws.on('open', () => { ws.close(); reject(new Error(`upgrade accepted: ${p}`)); });
      ws.on('error', () => {});
    });
    for (const p of ['/%6Cive', '//live', '/live/', '/LIVE', '/terminal/stb-01/', '/terminal/%2e%2e', '/terminal/stb-01%2F..', '/breakglass//stb-01', '/./live']) {
      expect([401, 404], p).toContain(await status(p));
    }
  });
});

describe('fix round 2: login allowlist', () => {
  it('allowlisted client IPs are exempt from the global cap only', async () => {
    const { app } = setup({ trustProxy: 1, globalLimiter: new LoginLimiter(3, 900_000), loginAllowlist: ['100.64.0.0/10'] });
    const attempt = (ip: string, password = 'nope') => app.inject({
      method: 'POST', url: '/api/login', headers: { 'x-forwarded-for': ip }, payload: { password, totp: authenticator.generate(SECRET) },
    });
    for (let i = 0; i < 3; i++) expect((await attempt(`9.9.9.${i}`)).statusCode).toBe(401);
    expect((await attempt('8.8.8.8')).statusCode).toBe(429); // global cap hit
    for (let i = 0; i < 5; i++) expect((await attempt('100.64.1.2')).statusCode).toBe(401); // not blocked by the global cap
    expect((await attempt('100.64.1.2', 'pw')).statusCode).toBe(429); // still per-IP capped
    expect((await attempt('100.100.0.1', 'pw')).statusCode).toBe(200);
  });
});

describe('final review I5: earn_snapshots ts index, bounded queries', () => {
  it('overview snapshot query uses idx_earn_snapshots_ts and stays fast with 200k snapshot rows', async () => {
    const db = openDb(':memory:');
    const now = Date.now();
    const st = db.prepare("INSERT INTO stations(name, earnapp_uuid, token_hash) VALUES (?,?,'h')");
    for (let i = 1; i <= 45; i++) st.run(name(i), `u-${i}`);
    const sn = db.prepare('INSERT INTO earn_snapshots(uuid, ts, earned, uptime_ms, ips_json) VALUES (?,?,?,?,?)');
    db.transaction(() => {
      for (let k = 0; k < 4445; k++) for (let i = 1; i <= 45; i++) sn.run(`u-${i}`, now - (4445 - k) * 5 * 60_000 * 1.6, k / 100, 1000, '[]');
    })();
    expect((db.prepare('SELECT COUNT(*) c FROM earn_snapshots').get() as { c: number }).c).toBeGreaterThanOrEqual(200_000);
    const plan = (db.prepare(`EXPLAIN QUERY PLAN ${OVERVIEW_SNAPSHOT_SQL}`).all(now - 7 * 24 * H) as { detail: string }[]).map((r) => r.detail).join(' | ');
    expect(plan).toMatch(/idx_earn_snapshots_ts/);
    const settings = new SettingsService(db, APP_SECRET);
    // The EXPLAIN QUERY PLAN assertion above is the real guard; the time bounds only catch a
    // pathological regression (full scans per station) and are generous for loaded machines.
    const t0 = performance.now();
    const o = buildOverview(db, settings, { unmapped: 0, repair: new Map() }, now);
    expect(performance.now() - t0).toBeLessThan(15_000);
    expect(o.stations).toHaveLength(45);
    const t1 = performance.now();
    const d = buildStationDetail(db, settings, { unmapped: 0, repair: new Map() }, name(1), now)!;
    expect(performance.now() - t1).toBeLessThan(5_000);
    expect(d.station.earned24h).toBe(o.stations[0]!.earned24h);
    db.close();
  }, 120_000);
});

describe('final review I6: NDJSON through nginx / Cloudflare', () => {
  it('sends X-Accel-Buffering: no and heartbeat lines while waiting; timeoutS is capped at 600', async () => {
    const { app } = setup({
      heartbeatMs: 30,
      send: async (station: string, cmd: Cmd): Promise<CmdResult> => {
        await new Promise((r) => setTimeout(r, 150));
        return { t: 'cmd_result', id: cmd.id, exit_code: 0, stdout: station, stderr: '', timed_out: false };
      },
    });
    const { cookie, csrf } = await login(app);
    const h = { cookie, 'x-csrf-token': csrf };
    const r = await app.inject({ method: 'POST', url: '/api/commands', headers: h, payload: { targets: ['stb-01'], spec: { kind: 'preset', name: 'status' } } });
    expect(r.statusCode).toBe(200);
    expect(r.headers['x-accel-buffering']).toBe('no');
    const lines = r.body.trim().split('\n').map((l) => JSON.parse(l));
    expect(lines.filter((l) => l.heartbeat === true).length).toBeGreaterThanOrEqual(1);
    expect(lines.filter((l) => l.station)).toEqual([expect.objectContaining({ station: 'stb-01' })]);
    expect((await app.inject({ method: 'POST', url: '/api/commands', headers: h, payload: { targets: ['stb-01'], spec: { kind: 'preset', name: 'status' }, timeoutS: 601 } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/commands', headers: h, payload: { targets: ['stb-01'], spec: { kind: 'preset', name: 'status' }, timeoutS: 600 } })).statusCode).toBe(200);
  });
});

describe('link mode (task 19)', () => {
  const link = (o: object = {}) => JSON.stringify({ iface: 'wlan0', ssid: 'BACKUP', default_iface: 'wlan0', default_metric: 700, tether: false,
    wifiid: { profile: 'p', primary_ssid: 'PRIMARY', backup_ssid: 'BACKUP', stb_id: null, backup_active: true, failover_active: false, reason: 'weak', hold_until: null, paused: false }, ...o });
  const putLink = (db: ReturnType<typeof openDb>, id: number, ts: number, mode: string, json: string, since = ts - 60_000) =>
    db.prepare('INSERT INTO station_link(station_id, ts, mode, ssid, primary_ssid, backup_ssid, default_iface, reason, since_ts, link_json) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(id, ts, mode, mode === 'backup_wifi' ? 'BACKUP' : 'PRIMARY', 'PRIMARY', 'BACKUP', 'wlan0', 'weak', since, json);

  it('overview marks backup stations (linkMode, kpi, warnings) and leaves stations without link data alone', () => {
    const { db, deps } = setup();
    const now = Date.now();
    putLink(db, 5, now - 5_000, 'backup_wifi', link());
    putLink(db, 6, now - 5_000, 'primary', link({ ssid: 'PRIMARY', wifiid: null }));
    const o = buildOverview(db, deps.settings, deps.state, now);
    const r5 = o.stations.find((s) => s.name === 'stb-05')!;
    expect(r5).toMatchObject({ linkMode: 'backup_wifi', linkSsid: 'BACKUP', linkSince: now - 5_000 - 60_000, status: 'earning' });
    expect(o.stations.find((s) => s.name === 'stb-06')!.linkMode).toBe('primary');
    expect(o.stations.find((s) => s.name === 'stb-07')!).toMatchObject({ linkMode: 'unknown', linkSsid: null, linkSince: null });
    expect(o.kpis.backupCount).toBe(1);
    expect(o.warnings).toEqual([{ name: 'stb-05', kind: 'backup_wifi', since: now - 5_000 - 60_000, ssid: 'BACKUP', reason: 'weak' }]);
    expect(o.attention.map((a) => a.name)).not.toContain('stb-05');
  });

  it('link data older than 5 minutes is unknown (stale / offline station is not shown as backup)', () => {
    const { db, deps } = setup();
    const now = Date.now();
    putLink(db, 4, now - 10 * 60_000, 'backup_wifi', link()); // stb-04 is offline
    putLink(db, 5, now - 6 * 60_000, 'backup_wifi', link());
    const o = buildOverview(db, deps.settings, deps.state, now);
    expect(o.stations.find((s) => s.name === 'stb-04')!.linkMode).toBe('unknown');
    expect(o.stations.find((s) => s.name === 'stb-05')!.linkMode).toBe('unknown');
    expect(o.kpis.backupCount).toBe(0);
    expect(o.warnings).toEqual([]);
  });

  it('failover is a warning but not counted as backup; detail carries linkHistory', () => {
    const { db, deps } = setup();
    const now = Date.now();
    putLink(db, 8, now - 1_000, 'failover', link({ ssid: 'PRIMARY' }));
    db.prepare('INSERT INTO link_history(station_id, from_ts, to_ts, mode, ssid, reason) VALUES (8, ?, NULL, ?, ?, ?)').run(now - 60_000, 'failover', 'PRIMARY', 'weak');
    const o = buildOverview(db, deps.settings, deps.state, now);
    expect(o.kpis.backupCount).toBe(0);
    expect(o.warnings).toEqual([expect.objectContaining({ name: 'stb-08', kind: 'failover' })]);
    const d = buildStationDetail(db, deps.settings, deps.state, 'stb-08', now)!;
    expect(d.linkHistory).toEqual([{ from: now - 60_000, to: null, mode: 'failover', ssid: 'PRIMARY', reason: 'weak' }]);
    expect(d.station.linkMode).toBe('failover');
  });

  it('fix wave S6: detail carries the primary/backup SSID from station_link (null without link data)', async () => {
    const { db, deps, app } = setup();
    const now = Date.now();
    putLink(db, 8, now - 10 * 60_000, 'backup_wifi', link()); // stale mode, but the configured SSIDs are still shown
    const d = buildStationDetail(db, deps.settings, deps.state, 'stb-08', now)!;
    expect(d).toMatchObject({ primarySsid: 'PRIMARY', backupSsid: 'BACKUP' });
    expect(buildStationDetail(db, deps.settings, deps.state, 'stb-09', now)!).toMatchObject({ primarySsid: null, backupSsid: null });
    const { cookie } = await login(app);
    const r = (await app.inject({ method: 'GET', url: '/api/stations/stb-08', headers: { cookie } })).json();
    expect(r).toMatchObject({ primarySsid: 'PRIMARY', backupSsid: 'BACKUP' });
  });

  it('notify_backup_wifi defaults to true and is settable via /api/settings', async () => {
    const { app } = setup();
    const { cookie, csrf } = await login(app);
    expect(((await app.inject({ method: 'GET', url: '/api/settings', headers: { cookie } })).json() as SettingsView).notify_backup_wifi).toBe(true);
    const put = await app.inject({ method: 'PUT', url: '/api/settings', headers: { cookie, 'x-csrf-token': csrf }, payload: { notify_backup_wifi: false } });
    expect((put.json() as SettingsView).notify_backup_wifi).toBe(false);
    expect((await app.inject({ method: 'PUT', url: '/api/settings', headers: { cookie, 'x-csrf-token': csrf }, payload: { notify_backup_wifi: 'no' } })).statusCode).toBe(400);
  });

  it('high-danger preset needs confirm === targets.length even for one target (409), then runs', async () => {
    const { app, db } = setup();
    const { cookie, csrf } = await login(app);
    const h = { cookie, 'x-csrf-token': csrf };
    const base = { targets: ['stb-01'], spec: { kind: 'preset', name: 'bk_switch' }, timeoutS: 5 };
    const no = await app.inject({ method: 'POST', url: '/api/commands', headers: h, payload: base });
    expect(no.statusCode).toBe(409);
    expect(no.json()).toMatchObject({ expected: 1 });
    expect((await app.inject({ method: 'POST', url: '/api/commands', headers: h, payload: { ...base, confirm: 2 } })).statusCode).toBe(409);
    expect(db.prepare("SELECT COUNT(*) c FROM audit WHERE action='command_rejected'").get()).toEqual({ c: 2 });
    expect((await app.inject({ method: 'POST', url: '/api/commands', headers: h, payload: { ...base, confirm: 1 } })).statusCode).toBe(200);
    // non-high single target still needs no confirm
    expect((await app.inject({ method: 'POST', url: '/api/commands', headers: h, payload: { ...base, spec: { kind: 'preset', name: 'status' } } })).statusCode).toBe(200);
  });
});
