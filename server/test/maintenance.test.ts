import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { authenticator } from 'otplib';
import type { FastifyInstance } from 'fastify';
import { openDb } from '../src/db/index.js';
import { Bus } from '../src/bus.js';
import { buildApp, STATION_CHILD_TABLES, type AppDeps } from '../src/api/routes.js';
import { SettingsService } from '../src/api/settings.js';
import { LiveHub } from '../src/api/live.js';
import { SessionStore } from '../src/auth/session.js';
import { LoginLimiter } from '../src/auth/limiter.js';
import { hashPassword } from '../src/auth/password.js';
import { StatusTracker } from '../src/wiring.js';
import { buildOverview } from '../src/api/overview.js';
import { RepairController } from '../src/repair/ladder.js';
import type { Cmd, CmdResult } from '../src/protocol.js';

const SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
const APP_SECRET = 'test-app-secret-0123456789abcdef';
let HASH = '';
beforeAll(async () => { HASH = await hashPassword('pw'); });

let current: { app: FastifyInstance; db: ReturnType<typeof openDb> } | null = null;
afterEach(async () => { if (current) { await current.app.close(); current.db.close(); current = null; } });

function setup() {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO stations(name, earnapp_uuid, token_hash) VALUES ('s1','u1','h')").run();
  const deps: AppDeps = {
    db, bus: new Bus(), settings: new SettingsService(db, APP_SECRET), sessions: new SessionStore(),
    limiter: new LoginLimiter(5, 900_000), auth: { passwordHash: HASH, totpSecret: SECRET },
    send: async (_s: string, cmd: Cmd): Promise<CmdResult> => ({ t: 'cmd_result', id: cmd.id, exit_code: 0, stdout: '', stderr: '', timed_out: false }),
    stationSend: () => true, repair: { manualRepair: vi.fn(async () => {}) }, live: new LiveHub(),
    state: { unmapped: 0, repair: new Map() },
  };
  const app = buildApp(deps);
  current = { app, db };
  return { app, db, deps };
}

async function login(app: FastifyInstance) {
  const r = await app.inject({ method: 'POST', url: '/api/login', payload: { password: 'pw', totp: authenticator.generate(SECRET) } });
  const c = r.cookies.find((x) => x.name === 'sid')!;
  return { cookie: `sid=${c.value}`, csrf: (r.json() as { csrf: string }).csrf };
}
const until = (db: ReturnType<typeof openDb>) => (db.prepare("SELECT maintenance_until m FROM stations WHERE name='s1'").get() as { m: number | null }).m;

describe('maintenance routes', () => {
  it('POST defaults to 60 minutes, audits maintenance_start, shows in overview row', async () => {
    const { app, db, deps } = setup();
    const { cookie, csrf } = await login(app);
    const t0 = Date.now();
    const r = await app.inject({ method: 'POST', url: '/api/stations/s1/maintenance', headers: { cookie, 'x-csrf-token': csrf }, payload: {} });
    expect(r.statusCode).toBe(200);
    const m = (r.json() as { maintenanceUntil: number }).maintenanceUntil;
    expect(m).toBeGreaterThanOrEqual(t0 + 60 * 60_000);
    expect(m).toBeLessThan(Date.now() + 60 * 60_000 + 1);
    expect(until(db)).toBe(m);
    expect(deps.settings.inMaintenance('s1')).toBe(true);
    const a = db.prepare("SELECT detail_json d FROM audit WHERE action='maintenance_start'").all() as { d: string }[];
    expect(a.map((x) => JSON.parse(x.d))).toEqual([{ station: 's1', minutes: 60, until: m }]);
    const row = buildOverview(db, deps.settings, deps.state, Date.now()).stations.find((s) => s.name === 's1')!;
    expect(row.maintenanceUntil).toBe(m);
  });

  it('accepts 15 and 720, rejects 14 and 721 and non-integers with 400', async () => {
    const { app, db } = setup();
    const { cookie, csrf } = await login(app);
    const h = { cookie, 'x-csrf-token': csrf };
    for (const minutes of [14, 721, 30.5, 'x']) {
      expect((await app.inject({ method: 'POST', url: '/api/stations/s1/maintenance', headers: h, payload: { minutes } })).statusCode).toBe(400);
    }
    expect(until(db)).toBeNull();
    const t0 = Date.now();
    const r = await app.inject({ method: 'POST', url: '/api/stations/s1/maintenance', headers: h, payload: { minutes: 15 } });
    expect(r.statusCode).toBe(200);
    expect((r.json() as { maintenanceUntil: number }).maintenanceUntil).toBeLessThan(t0 + 15 * 60_000 + 5_000);
    expect((await app.inject({ method: 'POST', url: '/api/stations/s1/maintenance', headers: h, payload: { minutes: 720 } })).statusCode).toBe(200);
  });

  it('needs session and csrf; unknown station -> 404', async () => {
    const { app, db } = setup();
    expect((await app.inject({ method: 'POST', url: '/api/stations/s1/maintenance', payload: {} })).statusCode).toBe(401);
    const { cookie, csrf } = await login(app);
    expect((await app.inject({ method: 'POST', url: '/api/stations/s1/maintenance', headers: { cookie }, payload: {} })).statusCode).toBe(403);
    expect((await app.inject({ method: 'DELETE', url: '/api/stations/s1/maintenance', headers: { cookie } })).statusCode).toBe(403);
    expect(until(db)).toBeNull();
    const h = { cookie, 'x-csrf-token': csrf };
    expect((await app.inject({ method: 'POST', url: '/api/stations/nope/maintenance', headers: h, payload: {} })).statusCode).toBe(404);
    expect((await app.inject({ method: 'DELETE', url: '/api/stations/nope/maintenance', headers: h })).statusCode).toBe(404);
  });

  it('DELETE ends maintenance (204) and audits maintenance_end', async () => {
    const { app, db, deps } = setup();
    const { cookie, csrf } = await login(app);
    const h = { cookie, 'x-csrf-token': csrf };
    await app.inject({ method: 'POST', url: '/api/stations/s1/maintenance', headers: h, payload: {} });
    const r = await app.inject({ method: 'DELETE', url: '/api/stations/s1/maintenance', headers: h });
    expect(r.statusCode).toBe(204);
    expect(until(db)).toBeNull();
    expect(deps.settings.inMaintenance('s1')).toBe(false);
    const a = db.prepare("SELECT detail_json d FROM audit WHERE action='maintenance_end'").all() as { d: string }[];
    expect(a.map((x) => JSON.parse(x.d))).toEqual([{ station: 's1' }]);
  });
});

describe('SettingsService maintenance gate', () => {
  it('isAutoRepair is false during maintenance (manualRepair ignores it) and true again after', async () => {
    const db = openDb(':memory:');
    db.prepare("INSERT INTO stations(name, token_hash, auto_repair, maintenance_until) VALUES ('s1','h',1,?)").run(Date.now() + 60_000);
    const settings = new SettingsService(db, APP_SECRET);
    expect(settings.inMaintenance('s1')).toBe(true);
    expect(settings.inMaintenance('s1', Date.now() + 61_000)).toBe(false);
    expect(settings.inMaintenance('nope')).toBe(false);
    expect(settings.isAutoRepair('s1')).toBe(false);
    const run = vi.fn(async () => {});
    const rc = new RepairController({
      db, now: Date.now, run, isAuto: (s: string) => settings.isAutoRepair(s), killSwitch: () => false, massOutage: () => false,
      sleep: async () => {},
    } as never);
    await rc.manualRepair('s1');
    expect(run).toHaveBeenCalled();
    expect(await rc.onDisconnected('s1', 'unknown')).toBe('skipped');
    db.prepare("UPDATE stations SET maintenance_until=NULL WHERE name='s1'").run();
    expect(settings.isAutoRepair('s1')).toBe(true);
    db.close();
  });
});

describe('StatusTracker during maintenance', () => {
  function mk() {
    const db = openDb(':memory:');
    const settings = new SettingsService(db, APP_SECRET);
    let now = 10_000_000_000;
    db.prepare("INSERT INTO settings(key,value) VALUES('earnapp_session_status','valid')").run(); // fresh dashboard: outages may close
    db.prepare("INSERT INTO stations(name, earnapp_uuid, token_hash) VALUES ('s1','u1','h')").run();
    const sample = (active: boolean) => db.prepare('INSERT OR REPLACE INTO samples(station_id, ts, cpu_pct, temp_c, uptime_s, local_ip, public_ip, earnapp_active, earnapp_since_s) VALUES (1,?,1,1,100,?,?,?,1)')
      .run(now, 'l', 'p', active ? 1 : 0);
    const report = vi.fn(), onDisconnected = vi.fn(async () => 'started' as const), onRecovered = vi.fn(), broadcast = vi.fn();
    const tracker = new StatusTracker({
      db, settings, alerts: { report, sessionExpired: vi.fn() }, repair: { onDisconnected, onRecovered }, live: { broadcast },
      state: { unmapped: 0, repair: new Map() }, now: () => now,
    });
    const setMaint = (v: number | null) => db.prepare("UPDATE stations SET maintenance_until=? WHERE name='s1'").run(v);
    return { db, settings, tracker, sample, report, onDisconnected, onRecovered, broadcast, setMaint, advance: (ms: number) => { now += ms; }, now: () => now };
  }
  const openOutages = (db: ReturnType<typeof openDb>) => (db.prepare('SELECT COUNT(*) c FROM outages WHERE to_ts IS NULL').get() as { c: number }).c;

  it('suppresses alert + auto repair but records the outage and broadcasts; fires once on expiry', async () => {
    const t = mk();
    t.sample(true); await t.tracker.evaluate();
    t.setMaint(t.now() + 10 * 60_000);
    t.advance(15_000); t.sample(false); await t.tracker.evaluate();
    expect(t.report).not.toHaveBeenCalled();
    expect(t.onDisconnected).not.toHaveBeenCalled();
    expect(openOutages(t.db)).toBe(1);
    expect(t.broadcast).toHaveBeenCalledWith(expect.objectContaining({ type: 'status_change', station: 's1', to: 'disconnected' }));
    t.advance(60_000); t.sample(false); await t.tracker.evaluate();
    expect(t.report).not.toHaveBeenCalled();
    t.advance(10 * 60_000); t.sample(false); await t.tracker.evaluate(); // expired, still disconnected
    expect(t.report).toHaveBeenCalledTimes(1);
    expect(t.report).toHaveBeenCalledWith('s1', 'disconnected', expect.anything());
    expect(t.onDisconnected).toHaveBeenCalledTimes(1);
    t.advance(15_000); t.sample(false); await t.tracker.evaluate();
    expect(t.report).toHaveBeenCalledTimes(1);
    expect(t.onDisconnected).toHaveBeenCalledTimes(1);
  });

  const dropStation = (db: ReturnType<typeof openDb>) => {
    for (const t of STATION_CHILD_TABLES) db.prepare(`DELETE FROM ${t} WHERE station_id=1`).run();
    db.prepare('DELETE FROM stations WHERE id=1').run();
  };

  it('U6 fix: a station deleted while bad in maintenance gets no alert and no repair; tracker forgets it on its own', async () => {
    const t = mk();
    t.sample(true); await t.tracker.evaluate();
    t.setMaint(t.now() + 3_600_000);
    t.advance(15_000); t.sample(false); await t.tracker.evaluate();
    expect(t.tracker.tracks('s1')).toBe(true);
    dropStation(t.db); // deleted without the station_deleted signal: evaluate must not treat it as "maintenance ended"
    t.advance(15_000); await t.tracker.evaluate();
    t.advance(15_000); await t.tracker.evaluate();
    expect(t.report).not.toHaveBeenCalled();
    expect(t.onDisconnected).not.toHaveBeenCalled();
    expect(t.tracker.tracks('s1')).toBe(false);
  });

  it('U6 fix: forget(name) (station_deleted) drops prev, suppressed and the repair outcome at once', async () => {
    const t = mk();
    const state = { unmapped: 0, repair: new Map([['s1', 'held' as const]]) };
    const tracker = new StatusTracker({
      db: t.db, settings: t.settings, alerts: { report: t.report, sessionExpired: vi.fn() }, repair: { onDisconnected: t.onDisconnected, onRecovered: t.onRecovered },
      live: { broadcast: t.broadcast }, state, now: t.now,
    });
    t.sample(true); await tracker.evaluate();
    t.setMaint(t.now() + 3_600_000);
    t.advance(15_000); t.sample(false); await tracker.evaluate();
    expect(tracker.tracks('s1')).toBe(true);
    tracker.forget('s1');
    expect(tracker.tracks('s1')).toBe(false);
    expect(state.repair.has('s1')).toBe(false);
    dropStation(t.db);
    t.advance(15_000); await tracker.evaluate();
    expect(t.report).not.toHaveBeenCalled();
    expect(t.onDisconnected).not.toHaveBeenCalled();
  });

  it('DELETE (maintenance_until cleared) while still bad fires alert + repair exactly once', async () => {
    const t = mk();
    t.sample(true); await t.tracker.evaluate();
    t.setMaint(t.now() + 3_600_000);
    t.advance(15_000); t.sample(false); await t.tracker.evaluate();
    t.setMaint(null);
    t.advance(15_000); t.sample(false); await t.tracker.evaluate();
    t.advance(15_000); t.sample(false); await t.tracker.evaluate();
    expect(t.report).toHaveBeenCalledTimes(1);
    expect(t.onDisconnected).toHaveBeenCalledTimes(1);
  });

  it('recovery inside maintenance sends neither the suppressed bad alert nor the ok alert', async () => {
    const t = mk();
    t.sample(true); await t.tracker.evaluate();
    t.setMaint(t.now() + 3_600_000);
    t.advance(15_000); t.sample(false); await t.tracker.evaluate();
    t.advance(15_000); t.sample(true); await t.tracker.evaluate();
    expect(t.report).not.toHaveBeenCalled();
    expect(t.onRecovered).toHaveBeenCalledWith('s1'); // an in-flight ladder is still cancelled
    expect(openOutages(t.db)).toBe(0);
    t.setMaint(null);
    t.advance(15_000); t.sample(true); await t.tracker.evaluate();
    expect(t.report).not.toHaveBeenCalled();
  });

  it('recovery after maintenance expired for a suppressed episode still sends no ok alert', async () => {
    const t = mk();
    t.sample(true); await t.tracker.evaluate();
    t.setMaint(t.now() + 60_000);
    t.advance(15_000); t.sample(false); await t.tracker.evaluate();
    t.advance(120_000); t.sample(true); await t.tracker.evaluate(); // recovered, maintenance expired meanwhile
    expect(t.report).not.toHaveBeenCalled();
  });

  it('an episode alerted before maintenance still gets its ok alert', async () => {
    const t = mk();
    t.sample(true); await t.tracker.evaluate();
    t.advance(15_000); t.sample(false); await t.tracker.evaluate();
    expect(t.report).toHaveBeenCalledTimes(1);
    t.setMaint(t.now() + 3_600_000);
    t.advance(15_000); t.sample(true); await t.tracker.evaluate();
    expect(t.report).toHaveBeenLastCalledWith('s1', 'ok');
  });
});
