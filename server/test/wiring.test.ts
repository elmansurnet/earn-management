import { describe, it, expect, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db/index.js';
import { SettingsService } from '../src/api/settings.js';
import { dailySummaryData, SwitchingProvider, serialize, msUntilNextLocal, StatusTracker, makeRepairRun, telegramSender } from '../src/wiring.js';
import type { SessionProvider } from '../src/earnapp/session.js';
import { RepairController } from '../src/repair/ladder.js';
import { createServer } from '../src/server.js';
import { loadStationStates } from '../src/api/stationState.js';
import { WebSocket } from 'ws';
import type { AddressInfo } from 'node:net';
import type { Cmd, CmdResult } from '../src/protocol.js';

const KEY = 'wiring-test-secret-0123456789abcd';

describe('SwitchingProvider', () => {
  it('follows the session_provider setting without restart (hot swap)', async () => {
    const db = openDb(':memory:');
    const settings = new SettingsService(db, KEY);
    const manual: SessionProvider = { fetchDevices: async () => [], health: async () => 'valid' };
    const cdpCalls: string[] = [];
    const mkCdp = (url: string): SessionProvider => ({ fetchDevices: async () => { cdpCalls.push(url); return []; }, health: async () => 'valid' });
    const manualSpy = vi.spyOn(manual, 'fetchDevices');
    const p = new SwitchingProvider(settings, { manual: () => manual, cdp: mkCdp });
    await p.fetchDevices();
    expect(manualSpy).toHaveBeenCalledTimes(1);
    settings.update({ session_provider: 'chrome-cdp', cdp_url: 'http://a:9222' });
    await p.fetchDevices();
    expect(cdpCalls).toEqual(['http://a:9222']);
    settings.update({ cdp_url: 'http://b:9222' });
    await p.fetchDevices();
    expect(cdpCalls).toEqual(['http://a:9222', 'http://b:9222']);
    db.close();
  });
});

describe('final review minor: default cdp_url', () => {
  it('without a cdp_url setting the CDP provider targets http://127.0.0.1:9222 (server runs on the host)', async () => {
    const db = openDb(':memory:');
    const settings = new SettingsService(db, KEY);
    settings.update({ session_provider: 'chrome-cdp' });
    const urls: string[] = [];
    const p = new SwitchingProvider(settings, { manual: () => ({ fetchDevices: async () => [], health: async () => 'valid' }), cdp: (u) => { urls.push(u); return { fetchDevices: async () => [], health: async () => 'valid' }; } });
    await p.fetchDevices();
    expect(urls).toEqual(['http://127.0.0.1:9222']);
    db.close();
  });
});

describe('daily summary reports the completed 07:15-07:15 day', () => {
  const kpis = { kpis: { online: 40, total: 45 } };
  // 08:00 WIB on 2026-12-01 = 01:00 UTC; boundaries: 2026-11-30 00:15 UTC -> 2026-12-01 00:15 UTC
  const now = Date.UTC(2026, 11, 1, 1, 0);
  const setup = () => {
    const db = openDb(':memory:');
    db.prepare("INSERT INTO stations(name, earnapp_uuid, token_hash) VALUES ('S1','u1','h')").run();
    const cp = db.prepare('INSERT INTO earn_checkpoints(uuid, hour_ts, ts, earned, earned_total) VALUES (?,?,?,?,?)');
    const add = (ts: number, total: number) => cp.run('u1', Math.floor(ts / 3_600_000) * 3_600_000, ts, 0, total);
    add(Date.UTC(2026, 10, 29, 23, 25), 10);   // before previous boundary (baseline)
    add(Date.UTC(2026, 10, 30, 12, 25), 10.7); // withdraw-safe: totals only grow
    add(Date.UTC(2026, 10, 30, 23, 25), 11.5);   // last before latest boundary
    add(Date.UTC(2026, 11, 1, 0, 20), 99);     // 07:20 today: must NOT count
    return { db, settings: new SettingsService(db, 'test-app-secret-0123456789abcdef') };
  };
  it('labels the range and uses earnedBetween (07:20 checkpoint excluded)', () => {
    const { db, settings } = setup();
    expect(dailySummaryData(db, settings, kpis, now)).toEqual({ earnedYesterday: 1.5, dayStart: '07:15', online: 40, total: 45 });
  });
  it('includes every uuid in a station history (reinstall mid-day) and counts a shared uuid once', () => {
    const { db, settings } = setup();
    const cp = db.prepare('INSERT INTO earn_checkpoints(uuid, hour_ts, ts, earned, earned_total) VALUES (?,?,?,?,?)');
    const add = (u: string, ts: number, total: number) => cp.run(u, Math.floor(ts / 3_600_000) * 3_600_000, ts, 0, total);
    // S1 was reinstalled: old uuid u0 earned 2 in the day, current uuid u1 earned 1.5 (from setup)
    add('u0', Date.UTC(2026, 10, 29, 23, 25), 5);
    add('u0', Date.UTC(2026, 10, 30, 23, 25), 7);
    const s1 = (db.prepare("SELECT id FROM stations WHERE name='S1'").get() as { id: number }).id;
    db.prepare('INSERT INTO station_uuid_history(station_id, uuid, from_ts, to_ts) VALUES (?,?,?,?)').run(s1, 'u0', 1, 2);
    // legacy duplicate: S2 also maps to u1, which must not be counted twice
    db.prepare("INSERT INTO stations(name, earnapp_uuid, token_hash) VALUES ('S2','u1','h')").run();
    expect(dailySummaryData(db, settings, kpis, now).earnedYesterday).toBe(3.5);
  });
  it('invalid stored tz / window never reach the poller: safe defaults', () => {
    const { db, settings } = setup();
    db.prepare("INSERT INTO settings(key,value) VALUES ('tz','Mars/X'),('earn_window_start_min','40'),('earn_window_end_min','10')").run();
    expect(settings.tz()).toBe('Asia/Jakarta');
    expect(settings.earnWindow()).toEqual({ startMin: 20, endMin: 30 });
    expect(settings.idleCycles()).toBe(3);
    expect(() => dailySummaryData(db, settings, kpis, now)).not.toThrow();
  });
  it('respects a custom day_start', () => {
    const { db, settings } = setup();
    settings.update({ day_start: '06:00' });
    expect(dailySummaryData(db, settings, kpis, now).dayStart).toBe('06:00');
  });
});

describe('telegramSender', () => {
  it('uses the current token/chat from settings on every send; no-op when unset', async () => {
    const db = openDb(':memory:');
    const settings = new SettingsService(db, KEY);
    const calls: { url: string; body: string }[] = [];
    const send = telegramSender(settings, async (url, init) => { calls.push({ url, body: init.body }); return { status: 200 }; });
    await send('a');
    expect(calls).toHaveLength(0);
    settings.update({ telegram_token: 'T1', telegram_chat_id: '7' });
    await send('b');
    settings.update({ telegram_token: 'T2' });
    await send('c');
    expect(calls.map((c) => c.url)).toEqual(['https://api.telegram.org/botT1/sendMessage', 'https://api.telegram.org/botT2/sendMessage']);
    expect(JSON.parse(calls[0]!.body)).toEqual({ chat_id: '7', text: 'b' });
    db.close();
  });
});

describe('serialize', () => {
  it('never runs two calls at once and runs them in order', async () => {
    let active = 0, maxActive = 0;
    const order: number[] = [];
    const run = serialize();
    const job = (i: number) => async () => {
      active++; maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 5));
      order.push(i); active--;
    };
    await Promise.all([run(job(1)), run(job(2)), run(async () => { throw new Error('x'); }).catch(() => {}), run(job(3))]);
    expect(maxActive).toBe(1);
    expect(order).toEqual([1, 2, 3]);
  });
});

describe('msUntilNextLocal', () => {
  it('returns the delay to the next given local hour', () => {
    const d = new Date(2026, 10, 27, 7, 30, 0, 0);
    expect(msUntilNextLocal(8, d.getTime())).toBe(30 * 60_000);
    const e = new Date(2026, 10, 27, 8, 0, 0, 0);
    expect(msUntilNextLocal(8, e.getTime())).toBe(24 * 3_600_000);
    const f = new Date(2026, 10, 27, 9, 0, 0, 0);
    expect(msUntilNextLocal(8, f.getTime())).toBe(23 * 3_600_000);
  });
});

describe('makeRepairRun', () => {
  it('dispatches the preset to one station and throws on error results', async () => {
    const sent: Cmd[] = [];
    const ok = makeRepairRun({ send: async (_s, cmd) => { sent.push(cmd); return { t: 'cmd_result', id: cmd.id, exit_code: 0, stdout: '', stderr: '', timed_out: false } as CmdResult; }, audit: () => {} });
    await ok('stb-1', 'restart_earnapp');
    expect(sent[0]).toMatchObject({ kind: 'preset', name: 'restart_earnapp' });
    const bad = makeRepairRun({ send: async () => { throw new Error('station offline'); }, audit: () => {} });
    await expect(bad('stb-1', 'reboot')).rejects.toThrow(/station offline/);
    const nonzero = makeRepairRun({ send: async (_s, cmd) => ({ t: 'cmd_result', id: cmd.id, exit_code: 3, stdout: '', stderr: 'boom', timed_out: false }), audit: () => {} });
    await expect(nonzero('stb-1', 'reboot')).rejects.toThrow(/exit 3/);
  });
});

describe('final review I2: repair audit', () => {
  it('makeRepairRun audits each dispatch as auto_repair / manual_repair with the station and preset', async () => {
    const audit = vi.fn();
    const run = makeRepairRun({ send: async (_s, cmd) => ({ t: 'cmd_result', id: cmd.id, exit_code: 0, stdout: '', stderr: '', timed_out: false }), audit });
    await run('stb-1', 'restart_earnapp', 'auto');
    await run('stb-2', 'reboot', 'manual');
    expect(audit.mock.calls.map((c) => [c[0].action, c[0].detail.targets, c[0].detail.command])).toEqual([
      ['auto_repair', ['stb-1'], 'restart_earnapp'], ['manual_repair', ['stb-2'], 'reboot'],
    ]);
    expect(audit.mock.calls[0][0].detail.command_id).toEqual(expect.any(String));
  });

  it('StatusTracker audits the auto-repair decision with station, cause and outcome', async () => {
    const db = openDb(':memory:');
    const settings = new SettingsService(db, KEY);
    let now = 10_000_000_000;
    db.prepare("INSERT INTO stations(name, earnapp_uuid, token_hash) VALUES ('s1','u1','h')").run();
    const sample = (active: boolean) => db.prepare('INSERT OR REPLACE INTO samples(station_id, ts, cpu_pct, temp_c, uptime_s, local_ip, public_ip, earnapp_active, earnapp_since_s) VALUES (1,?,1,1,100,?,?,?,1)').run(now, 'l', 'p', active ? 1 : 0);
    const audit = vi.fn();
    const tracker = new StatusTracker({
      db, settings, alerts: { report: () => {}, sessionExpired: () => {} }, repair: { onDisconnected: async () => 'held', onRecovered: () => {} },
      live: { broadcast: () => {} }, state: { unmapped: 0, repair: new Map() }, now: () => now, audit,
    });
    sample(true);
    await tracker.evaluate();
    now += 15_000; sample(false);
    await tracker.evaluate();
    expect(audit).toHaveBeenCalledWith({ action: 'auto_repair', detail: { station: 's1', cause: 'unknown', outcome: 'held' } });
    db.close();
  });
});

describe('StatusTracker', () => {
  function setup(n: number) {
    const db = openDb(':memory:');
    const settings = new SettingsService(db, KEY);
    let now = 10_000_000_000;
    const st = db.prepare("INSERT INTO stations(name, earnapp_uuid, token_hash) VALUES (?,?,'h')");
    for (let i = 1; i <= n; i++) st.run(`s${i}`, `u${i}`);
    const sample = (id: number, active: boolean) => db.prepare('INSERT OR REPLACE INTO samples(station_id, ts, cpu_pct, temp_c, uptime_s, local_ip, public_ip, earnapp_active, earnapp_since_s) VALUES (?,?,1,1,100,?,?,?,1)')
      .run(id, now, 'l', `p${id}`, active ? 1 : 0);
    const report = vi.fn();
    const sessionExpired = vi.fn();
    const onDisconnected = vi.fn(async () => 'held' as const);
    const onRecovered = vi.fn();
    const broadcast = vi.fn();
    const state = { unmapped: 0, repair: new Map() };
    const tracker = new StatusTracker({
      db, settings, alerts: { report, sessionExpired }, repair: { onDisconnected, onRecovered }, live: { broadcast }, state, now: () => now,
    });
    return { db, settings, tracker, sample, report, sessionExpired, onDisconnected, onRecovered, broadcast, state, advance: (ms: number) => { now += ms; }, now: () => now };
  }

  it('reports transitions to alerts, repair and the live feed', async () => {
    const t = setup(2);
    t.sample(1, true); t.sample(2, true);
    await t.tracker.evaluate();
    expect(t.report).not.toHaveBeenCalled(); // healthy at startup: nothing to report
    t.db.prepare("INSERT INTO events(station_id, ts, kind, detail) VALUES (2, ?, 'oom', '')").run(t.now() - 1000);
    t.advance(15_000);
    t.sample(1, true); t.sample(2, false);
    await t.tracker.evaluate();
    expect(t.report).toHaveBeenCalledWith('s2', 'disconnected', 'oom');
    expect(t.onDisconnected).toHaveBeenCalledWith('s2', 'oom');
    expect(t.state.repair.get('s2')).toBe('held');
    expect(t.broadcast).toHaveBeenCalledWith(expect.objectContaining({ type: 'status_change', station: 's2', from: 'earning', to: 'disconnected', cause: 'oom' }));
    t.advance(15_000);
    t.sample(1, true); t.sample(2, true);
    await t.tracker.evaluate();
    expect(t.report).toHaveBeenLastCalledWith('s2', 'ok');
    expect(t.onRecovered).toHaveBeenCalledWith('s2');
    expect(t.state.repair.has('s2')).toBe(false);
    t.advance(120_000); // no samples -> offline; repair is not attempted for offline stations
    await t.tracker.evaluate();
    expect(t.report).toHaveBeenCalledWith('s1', 'offline', expect.anything());
    expect(t.onDisconnected).toHaveBeenCalledTimes(1);
  });

  it('calls sessionExpired when the poller marked the session expired', async () => {
    const t = setup(1);
    t.sample(1, true);
    t.db.prepare("INSERT INTO settings(key,value) VALUES('earnapp_session_status','expired')").run();
    await t.tracker.evaluate();
    expect(t.sessionExpired).toHaveBeenCalledTimes(1);
  });

  it('massOutage: >= 5 stations went bad with link_down/dns_fail within 2 minutes', async () => {
    const t = setup(6);
    for (let i = 1; i <= 6; i++) t.sample(i, true);
    await t.tracker.evaluate();
    t.advance(15_000);
    for (let i = 1; i <= 4; i++) t.db.prepare("INSERT INTO events(station_id, ts, kind, detail) VALUES (?, ?, 'link_down', '')").run(i, t.now() - 1000);
    for (let i = 1; i <= 6; i++) t.sample(i, i > 4);
    await t.tracker.evaluate();
    expect(t.tracker.massOutage()).toBe(false);
    t.db.prepare("INSERT INTO events(station_id, ts, kind, detail) VALUES (5, ?, 'dns_fail', '')").run(t.now() - 1000);
    t.advance(15_000);
    for (let i = 1; i <= 6; i++) t.sample(i, i > 5);
    await t.tracker.evaluate();
    expect(t.tracker.massOutage()).toBe(true);
    t.advance(121_000);
    for (let i = 1; i <= 6; i++) t.sample(i, i > 5);
    await t.tracker.evaluate();
    expect(t.tracker.massOutage()).toBe(false);
  });
});

describe('final review C1: site-wide outage', () => {
  function station(n: number) {
    const t = (() => {
      const db = openDb(':memory:');
      const settings = new SettingsService(db, KEY);
      db.prepare("INSERT INTO settings(key,value) VALUES('earnapp_session_status','valid')").run();
      return { db, settings };
    })();
    let now = 10_000_000_000;
    const ins = t.db.prepare("INSERT INTO stations(name, earnapp_uuid, token_hash) VALUES (?,?,'h')");
    for (let i = 1; i <= n; i++) ins.run(`s${i}`, `u${i}`);
    const sample = (id: number, active = true) => t.db.prepare('INSERT OR REPLACE INTO samples(station_id, ts, cpu_pct, temp_c, uptime_s, local_ip, public_ip, earnapp_active, earnapp_since_s) VALUES (?,?,1,1,100,?,?,?,1)')
      .run(id, now, 'l', `p${id}`, active ? 1 : 0);
    const snap = (id: number, uptime: number) => t.db.prepare('INSERT OR REPLACE INTO earn_snapshots(uuid, ts, earned, uptime_ms, ips_json) VALUES (?,?,?,?,?)').run(`u${id}`, now, now / 1e9, uptime, '[]');
    const onDisconnected = vi.fn(async () => 'started' as const);
    const tracker = new StatusTracker({
      ...t, alerts: { report: () => {}, sessionExpired: () => {} }, repair: { onDisconnected, onRecovered: () => {} },
      live: { broadcast: () => {} }, state: { unmapped: 0, repair: new Map() }, now: () => now,
    });
    const statusOf = (id: number) => loadStationStates(t.db, now, 90 * 60_000, true).find((s) => s.id === id)!.status;
    return { ...t, tracker, sample, snap, onDisconnected, statusOf, advance: (ms: number) => { now += ms; }, now: () => now };
  }

  it('(a) dashboard zeros taken while the station was offline are not evidence for disconnected', async () => {
    const t = station(1);
    t.sample(1); t.snap(1, 5000);
    await t.tracker.evaluate();
    t.advance(120_000); // no samples: offline
    await t.tracker.evaluate();
    expect(t.statusOf(1)).toBe('offline');
    t.snap(1, 0); t.advance(300_000); t.snap(1, 0); // VPS keeps polling during the outage
    t.advance(30_000);
    t.sample(1); // link back
    await t.tracker.evaluate();
    expect(t.statusOf(1)).toBe('earning');
    expect(t.onDisconnected).not.toHaveBeenCalled();
    t.advance(300_000); t.snap(1, 0); t.sample(1); // one zero after the reconnect: not enough
    await t.tracker.evaluate();
    expect(t.statusOf(1)).toBe('earning');
    t.advance(300_000); t.snap(1, 0); t.sample(1); // second zero after the reconnect: disconnected
    await t.tracker.evaluate();
    expect(t.statusOf(1)).toBe('disconnected');
    expect(t.onDisconnected).toHaveBeenCalledTimes(1);
  });

  it('(b) the open outage cause is re-diagnosed when buffered agent events arrive', async () => {
    const t = station(1);
    t.sample(1); t.snap(1, 5000);
    await t.tracker.evaluate();
    const lastTs = t.now();
    t.advance(120_000);
    await t.tracker.evaluate();
    const cause = () => t.db.prepare('SELECT cause, evidence_json e FROM outages WHERE to_ts IS NULL').get() as { cause: string; e: string };
    expect(cause().cause).toBe('unknown');
    t.db.prepare("INSERT INTO events(station_id, ts, kind, detail) VALUES (1, ?, 'link_down', '')").run(lastTs + 5000); // replayed after reconnect
    t.advance(30_000);
    await t.tracker.evaluate();
    expect(cause().cause).toBe('link_down');
    expect(JSON.parse(cause().e)).toEqual([{ ts: lastTs + 5000, kind: 'link_down' }]);
  });

  it('(c) massOutage: >= 5 stations went offline within 2 minutes, whatever the cause', async () => {
    const t = station(6);
    for (let i = 1; i <= 6; i++) t.sample(i);
    await t.tracker.evaluate();
    t.advance(90_000);
    t.sample(6);
    await t.tracker.evaluate(); // s1..s5 offline, cause unknown
    expect(t.tracker.massOutage()).toBe(true);
    t.advance(121_000);
    t.sample(6);
    await t.tracker.evaluate();
    expect(t.tracker.massOutage()).toBe(false);
    for (let i = 1; i <= 5; i++) t.sample(i, false); // all come back with EarnApp down: offline -> disconnected
    await t.tracker.evaluate();
    expect(t.tracker.massOutage()).toBe(true);
  });
});

describe('final review I9: server restart', () => {
  function restarted(n: number, startedAt: number) {
    const db = openDb(':memory:');
    const settings = new SettingsService(db, KEY);
    let now = startedAt;
    const ins = db.prepare("INSERT INTO stations(name, earnapp_uuid, token_hash) VALUES (?,?,'h')");
    for (let i = 1; i <= n; i++) ins.run(`s${i}`, `u${i}`);
    const sample = (id: number, active = true) => db.prepare('INSERT OR REPLACE INTO samples(station_id, ts, cpu_pct, temp_c, uptime_s, local_ip, public_ip, earnapp_active, earnapp_since_s) VALUES (?,?,1,1,100,?,?,?,1)')
      .run(id, now, 'l', `p${id}`, active ? 1 : 0);
    const report = vi.fn();
    const onDisconnected = vi.fn(async () => 'started' as const);
    const mkTracker = () => new StatusTracker({
      db, settings, alerts: { report, sessionExpired: () => {} }, repair: { onDisconnected, onRecovered: () => {} },
      live: { broadcast: () => {} }, state: { unmapped: 0, repair: new Map() }, now: () => now, startedAt,
    });
    const outages = () => db.prepare('SELECT station_id s, kind, to_ts t FROM outages').all();
    return { db, sample, report, onDisconnected, mkTracker, outages, set: (t: number) => { now = t; } };
  }
  const T = 10_000_000_000;

  it('agents reconnecting within 45 s of a restart: no outage rows, no alerts', async () => {
    const r = restarted(3, T);
    r.set(T - 50_000);
    for (let i = 1; i <= 3; i++) r.sample(i); // last samples before the restart
    const tracker = r.mkTracker();
    r.set(T + 15_000); // 65 s since the last sample: looks offline, but agents are still backing off
    await tracker.evaluate();
    r.set(T + 40_000);
    for (let i = 1; i <= 3; i++) r.sample(i);
    r.set(T + 45_000);
    await tracker.evaluate();
    r.set(T + 100_000);
    for (let i = 1; i <= 2; i++) r.sample(i); // s3 never comes back
    await tracker.evaluate();
    expect(r.report).not.toHaveBeenCalledWith('s1', expect.anything(), expect.anything());
    expect(r.report).not.toHaveBeenCalledWith('s2', expect.anything(), expect.anything());
    r.set(T + 160_000);
    for (let i = 1; i <= 2; i++) r.sample(i);
    await tracker.evaluate(); // grace over: s3 really is offline now
    expect(r.outages()).toEqual([{ s: 3, kind: 'offline', t: null }]);
    expect(r.report.mock.calls.map((c) => c[0])).toEqual(['s3']);
  });

  it('an outage already open before the restart: no duplicate alert, no repair re-fire', async () => {
    const r = restarted(1, T);
    r.db.prepare("INSERT INTO outages(station_id, from_ts, to_ts, cause, evidence_json, kind) VALUES (1, ?, NULL, 'earnapp_stopped', '[]', 'disconnected')").run(T - 600_000);
    r.set(T - 5_000);
    r.sample(1, false);
    const tracker = r.mkTracker();
    r.set(T + 10_000);
    r.sample(1, false);
    await tracker.evaluate();
    r.set(T + 120_000);
    r.sample(1, false);
    await tracker.evaluate();
    expect(r.report).not.toHaveBeenCalled();
    expect(r.onDisconnected).not.toHaveBeenCalled();
    expect(tracker.massOutage()).toBe(false);
  });
});

describe('SettingsService.isAutoRepair', () => {
  it('global, group or per-station flag enables auto repair', () => {
    const db = openDb(':memory:');
    db.prepare("INSERT INTO stations(name, token_hash, group_name, auto_repair) VALUES ('a','h','g1',0),('b','h','g2',1),('c','h',NULL,0)").run();
    const s = new SettingsService(db, KEY);
    expect(['a', 'b', 'c'].map((n) => s.isAutoRepair(n))).toEqual([false, true, false]);
    s.update({ auto_repair_groups: ['g1'] });
    expect(['a', 'b', 'c'].map((n) => s.isAutoRepair(n))).toEqual([true, true, false]);
    s.update({ auto_repair_global: true });
    expect(s.isAutoRepair('c')).toBe(true);
    expect(s.killSwitch()).toBe(false);
    s.update({ auto_repair_kill_switch: true });
    expect(s.killSwitch()).toBe(true);
    db.close();
  });
});

describe('build: migrations are copied next to the compiled db module', () => {
  it('scripts/copy-migrations.mjs copies every .sql file', () => {
    const out = mkdtempSync(join(tmpdir(), 'ea-build-'));
    try {
      execFileSync(process.execPath, ['scripts/copy-migrations.mjs', out]);
      const src = readdirSync('src/db/migrations').filter((f) => f.endsWith('.sql')).sort();
      expect(src.length).toBeGreaterThanOrEqual(4);
      expect(readdirSync(join(out, 'db', 'migrations')).sort()).toEqual(src);
    } finally { rmSync(out, { recursive: true, force: true }); }
  });
});

describe('fix round 1: StatusTracker records all transitions before repairing', () => {
  it('a non-link station processed before 5 link_down/dns_fail stations is held, not repaired', async () => {
    const db = openDb(':memory:');
    const settings = new SettingsService(db, KEY);
    let now = 10_000_000_000;
    const ins = db.prepare("INSERT INTO stations(name, earnapp_uuid, token_hash) VALUES (?,?,'h')");
    for (let i = 1; i <= 6; i++) ins.run(`s${i}`, `u${i}`); // s1 sorts first
    const sample = (id: number, active: boolean) => db.prepare('INSERT OR REPLACE INTO samples(station_id, ts, cpu_pct, temp_c, uptime_s, local_ip, public_ip, earnapp_active, earnapp_since_s) VALUES (?,?,1,1,100,?,?,?,1)')
      .run(id, now, 'l', `p${id}`, active ? 1 : 0);
    const run = vi.fn(async () => {});
    let tracker!: StatusTracker;
    const repair = new RepairController({ run, now: () => now, isAuto: () => true, killSwitch: () => false, massOutage: () => tracker.massOutage(), currentStatus: () => 'disconnected', db, log: () => {} });
    const state = { unmapped: 0, repair: new Map() };
    tracker = new StatusTracker({ db, settings, alerts: { report: () => {}, sessionExpired: () => {} }, repair, live: { broadcast: () => {} }, state, now: () => now });
    for (let i = 1; i <= 6; i++) sample(i, true);
    await tracker.evaluate();
    now += 15_000;
    db.prepare("INSERT INTO events(station_id, ts, kind, detail) VALUES (1, ?, 'earnapp_stop', '')").run(now - 1000);
    for (let i = 2; i <= 6; i++) db.prepare('INSERT INTO events(station_id, ts, kind, detail) VALUES (?, ?, ?, \'\')').run(i, now - 1000, i % 2 ? 'dns_fail' : 'link_down');
    for (let i = 1; i <= 6; i++) sample(i, false);
    await tracker.evaluate();
    expect(run).not.toHaveBeenCalled();
    expect([...state.repair.entries()].sort()).toEqual([1, 2, 3, 4, 5, 6].map((i) => [`s${i}`, 'held']));
    db.close();
  });
});

describe('fix round 1: graceful shutdown', () => {
  it('resolves (does not hang) while a WebSocket client is connected', async () => {
    const srv = createServer({
      passwordHash: 'scrypt$16384$8$1$aa$bb', totpSecret: 'JBSWY3DPEHPK3PXP', appSecret: KEY, dbPath: ':memory:',
      port: 0, host: '127.0.0.1', cookieSecure: false, trustProxy: false, trustProxyHops: 1, webDist: null, loginAllowlist: [],
    }, { logger: false, log: () => {} });
    await srv.listen();
    const port = (srv.app.server.address() as AddressInfo).port;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/agent`); // connected, never says hello
    await new Promise((r) => ws.on('open', r));
    const closed = new Promise((r) => ws.on('close', r));
    // Without terminating upgraded sockets shutdown never resolves; generous bound for loaded machines.
    const t0 = Date.now();
    await srv.shutdown();
    expect(Date.now() - t0).toBeLessThan(20_000);
    await closed;
  }, 60_000);
});
