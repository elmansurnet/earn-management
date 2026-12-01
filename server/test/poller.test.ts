import { describe, it, expect, beforeEach, vi } from 'vitest';
import { openDb } from '../src/db/index.js';
import { Bus } from '../src/bus.js';
import { Poller } from '../src/earnapp/poller.js';
import { SessionExpiredError, type EarnappDevice, type SessionProvider } from '../src/earnapp/session.js';

const dev = (i: number): EarnappDevice => ({ uuid: `u${i}`, title: `dev${i}`, rate: 0, earned: i / 10, earned_total: i, country: 'ID', ips: [`9.9.9.${i}`], uptime: 1000 * i, total_uptime: 1 });
let db: ReturnType<typeof openDb>;
let bus: Bus;
const get = (k: string) => (db.prepare('SELECT value FROM settings WHERE key=?').get(k) as any)?.value;
const prov = (fn: () => Promise<EarnappDevice[]>): SessionProvider => ({ fetchDevices: fn, health: async () => 'valid' });

beforeEach(() => {
  db = openDb(':memory:');
  bus = new Bus();
  for (let i = 0; i < 45; i++) db.prepare('INSERT INTO stations(name, earnapp_uuid, token_hash) VALUES (?,?,?)').run(`stb-${i}`, `u${i}`, 'h');
  db.prepare('INSERT INTO stations(name, earnapp_uuid, token_hash) VALUES (?,?,?)').run('noid', null, 'h');
});

describe('Poller', () => {
  it('stores earned_total in snapshots', async () => {
    const p = new Poller(db, prov(async () => [dev(3)]), bus, { intervalMs: 1000 }, () => 5000);
    await p.pollOnce();
    expect((db.prepare("SELECT earned_total t FROM earn_snapshots WHERE uuid='u3'").get() as any).t).toBe(3);
  });

  it('snapshots only mapped devices and reports unmapped', async () => {
    const devices = Array.from({ length: 56 }, (_, i) => dev(i));
    const p = new Poller(db, prov(async () => devices), bus, { intervalMs: 1000 }, () => 5000);
    const polls: any[] = [];
    bus.on('poll', (e) => polls.push(e));
    await p.pollOnce();
    const rows = db.prepare('SELECT * FROM earn_snapshots').all() as any[];
    expect(rows).toHaveLength(45);
    expect(rows[0].ts).toBe(5000);
    expect(JSON.parse(rows.find((r) => r.uuid === 'u3').ips_json)).toEqual(['9.9.9.3']);
    expect(rows.find((r) => r.uuid === 'u3').uptime_ms).toBe(3000);
    expect(polls).toHaveLength(1);
    expect(polls[0].mapped).toBe(45);
    expect(polls[0].unmapped).toBe(11);
    expect(polls[0].unmappedTitles).toHaveLength(11);
    expect(polls[0].unmappedTitles).toContain('dev50');
    expect(db.prepare('SELECT COUNT(*) n FROM events').get()).toEqual({ n: 0 });
    expect(get('earnapp_session_status')).toBe('valid');
    expect(get('earnapp_session_checked_at')).toBe('5000');
  });
  it('after a uuid change the old uuid is unmapped (no snapshot) while its history stays readable', async () => {
    db.prepare('INSERT INTO earn_snapshots(uuid, ts, earned, earned_total) VALUES (?,?,?,?)').run('u3', 1000, 0.3, 3);
    db.prepare("UPDATE stations SET earnapp_uuid='sdk-node-n3' WHERE name='stb-3'").run();
    const nu: EarnappDevice = { ...dev(3), uuid: 'sdk-node-n3', title: 'new3' };
    const p = new Poller(db, prov(async () => [dev(3), nu]), bus, { intervalMs: 1000 }, () => 5000);
    const polls: any[] = [];
    bus.on('poll', (e) => polls.push(e));
    await p.pollOnce();
    expect(polls[0]).toMatchObject({ mapped: 1, unmapped: 1, unmappedTitles: ['dev3'] });
    expect(db.prepare("SELECT ts FROM earn_snapshots WHERE uuid='u3'").all()).toEqual([{ ts: 1000 }]);
    expect(db.prepare("SELECT 1 FROM earn_snapshots WHERE uuid='sdk-node-n3'").all()).toHaveLength(1);
  });
  it('SessionExpiredError stores expired, no snapshot, no throw', async () => {
    const p = new Poller(db, prov(async () => { throw new SessionExpiredError(); }), bus, { intervalMs: 1000 }, () => 7);
    await expect(p.pollOnce()).resolves.toBeUndefined();
    expect(get('earnapp_session_status')).toBe('expired');
    expect(get('earnapp_session_checked_at')).toBe('7');
    expect(db.prepare('SELECT COUNT(*) n FROM earn_snapshots').get()).toEqual({ n: 0 });
  });
  it('other errors store error and do not throw', async () => {
    const p = new Poller(db, prov(async () => { throw new Error('boom'); }), bus, { intervalMs: 1000 });
    await expect(p.pollOnce()).resolves.toBeUndefined();
    expect(get('earnapp_session_status')).toBe('error');
    expect(db.prepare('SELECT COUNT(*) n FROM earn_snapshots').get()).toEqual({ n: 0 });
  });
  it('start polls immediately and on interval; stop halts', async () => {
    vi.useFakeTimers();
    try {
      const fn = vi.fn(async () => [dev(1)]);
      const p = new Poller(db, prov(fn), bus, { intervalMs: 1000 });
      p.start();
      await vi.advanceTimersByTimeAsync(2500);
      expect(fn.mock.calls.length).toBe(3);
      p.stop();
      await vi.advanceTimersByTimeAsync(5000);
      expect(fn.mock.calls.length).toBe(3);
    } finally { vi.useRealTimers(); }
  });
});

describe('Poller outages', () => {
  it('mapped station with dashboard uptime [0,0] gets exactly one outage', async () => {
    const sid = (db.prepare("SELECT id FROM stations WHERE name='stb-1'").get() as any).id;
    db.prepare('INSERT INTO samples(station_id, ts, uptime_s, earnapp_active) VALUES (?,?,?,1)').run(sid, 99_000, 500);
    db.prepare('INSERT INTO earn_snapshots(uuid, ts, earned, uptime_ms) VALUES (?,?,?,?)').run('u1', 50_000, 0.1, 0);
    let t = 100_000;
    const p = new Poller(db, prov(async () => [{ ...dev(1), uptime: 0 }]), bus, { intervalMs: 1000 }, () => t);
    await p.pollOnce();
    t = 110_000;
    db.prepare('INSERT INTO samples(station_id, ts, uptime_s, earnapp_active) VALUES (?,?,?,1)').run(sid, 109_000, 510);
    await p.pollOnce();
    const o = db.prepare('SELECT * FROM outages WHERE station_id=?').all(sid) as any[];
    expect(o).toHaveLength(1);
    expect(o[0]).toMatchObject({ from_ts: 100_000, to_ts: null, cause: 'unknown' });
  });
});

describe('Poller outages fixes', () => {
  const sid = (n: number) => (db.prepare('SELECT id FROM stations WHERE name=?').get(`stb-${n}`) as any).id;
  const samp = (n: number, ts: number, up = 500) =>
    db.prepare('INSERT INTO samples(station_id, ts, uptime_s, earnapp_active) VALUES (?,?,?,1)').run(sid(n), ts, up);
  const outs = (n: number) => db.prepare('SELECT * FROM outages WHERE station_id=?').all(sid(n)) as any[];

  it('never-sampled stations get no outage', async () => {
    await new Poller(db, prov(async () => [dev(1)]), bus, { intervalMs: 1000 }, () => 100_000).pollOnce();
    expect(db.prepare('SELECT COUNT(*) n FROM outages').get()).toEqual({ n: 0 });
  });
  it('outage tracking continues when the fetch fails', async () => {
    samp(1, 10_000); samp(2, 10_000);
    await new Poller(db, prov(async () => { throw new SessionExpiredError(); }), bus, { intervalMs: 1000 }, () => 500_000).pollOnce();
    expect(outs(1)).toHaveLength(1);
    samp(1, 499_000, 600);
    await new Poller(db, prov(async () => { throw new SessionExpiredError(); }), bus, { intervalMs: 1000 }, () => 500_000).pollOnce();
    expect(outs(1)[0].to_ts).toBe(500_000);
  });
  it('failure path does not derive disconnected from stale dashboard data', async () => {
    samp(1, 99_000);
    db.prepare('INSERT INTO earn_snapshots(uuid, ts, earned, uptime_ms) VALUES (?,?,?,?)').run('u1', 90_000, 1, 0);
    db.prepare('INSERT INTO earn_snapshots(uuid, ts, earned, uptime_ms) VALUES (?,?,?,?)').run('u1', 80_000, 1, 0);
    await new Poller(db, prov(async () => { throw new Error('x'); }), bus, { intervalMs: 1000 }, () => 100_000).pollOnce();
    expect(outs(1)).toHaveLength(0);
  });
  it('one failing station does not block others or the poll event', async () => {
    samp(1, 10_000); samp(2, 10_000); samp(3, 10_000);
    db.exec(`CREATE TRIGGER boom BEFORE INSERT ON outages WHEN NEW.station_id=${sid(2)} BEGIN SELECT RAISE(ABORT,'boom'); END`);
    const logs: string[] = [];
    const polls: any[] = [];
    bus.on('poll', (e) => polls.push(e));
    await new Poller(db, prov(async () => [dev(1)]), bus, { intervalMs: 1000 }, () => 500_000, (m) => logs.push(m)).pollOnce();
    expect(outs(1)).toHaveLength(1);
    expect(outs(2)).toHaveLength(0);
    expect(outs(3)).toHaveLength(1);
    expect(logs).toHaveLength(1);
    expect(polls).toHaveLength(1);
  });
  it('offline outage starts at lastSample+60s and uses that anchor for the window', async () => {
    const last = 1_000_000, now = last + 8 * 60_000, from = last + 60_000;
    samp(1, last);
    const ev = db.prepare('INSERT INTO events(station_id, ts, kind, detail) VALUES (?,?,?,?)');
    ev.run(sid(1), from - 11 * 60_000, 'link_down', '');
    ev.run(sid(1), from - 5 * 60_000, 'dns_fail', '');
    await new Poller(db, prov(async () => [dev(1)]), bus, { intervalMs: 1000 }, () => now).pollOnce();
    const o = outs(1)[0];
    expect(o.from_ts).toBe(from);
    expect(o.cause).toBe('dns_fail');
    expect(JSON.parse(o.evidence_json)).toHaveLength(1);
  });
  it('reboot cause is assigned on recovery when uptime dropped', async () => {
    samp(1, 10_000, 5000);
    const p = (t: number) => new Poller(db, prov(async () => [dev(1)]), bus, { intervalMs: 1000 }, () => t);
    await p(500_000).pollOnce();
    expect(outs(1)[0].cause).toBe('unknown');
    samp(1, 499_000, 20);
    await p(500_000).pollOnce();
    expect(outs(1)[0]).toMatchObject({ cause: 'reboot', to_ts: 500_000 });
  });
});

describe('Poller stale-dashboard handling', () => {
  it('failed fetch never closes an open disconnected outage; next good poll closes it', async () => {
    const sid = (db.prepare("SELECT id FROM stations WHERE name='stb-1'").get() as any).id;
    const samp = (ts: number) => db.prepare('INSERT INTO samples(station_id, ts, uptime_s, earnapp_active) VALUES (?,?,500,1)').run(sid, ts);
    samp(99_000);
    db.prepare('INSERT INTO earn_snapshots(uuid, ts, earned, uptime_ms) VALUES (?,?,?,?)').run('u1', 50_000, 1, 0);
    let t = 100_000;
    let fail = false;
    const p = new Poller(db, prov(async () => { if (fail) throw new SessionExpiredError(); return [{ ...dev(1), uptime: 0 }]; }), bus, { intervalMs: 1000 }, () => t);
    await p.pollOnce();
    const before = db.prepare('SELECT * FROM outages WHERE station_id=?').all(sid) as any[];
    expect(before).toHaveLength(1);
    fail = true; t = 110_000; samp(109_000);
    await p.pollOnce();
    expect(db.prepare('SELECT * FROM outages WHERE station_id=?').all(sid)).toEqual(before);
    fail = false; t = 120_000; samp(119_000);
    await new Poller(db, prov(async () => [{ ...dev(1), uptime: 5000 }]), bus, { intervalMs: 1000 }, () => t).pollOnce();
    const after = db.prepare('SELECT * FROM outages WHERE station_id=?').all(sid) as any[];
    expect(after).toHaveLength(1);
    expect(after[0].to_ts).toBe(120_000);
  });
});

describe('final review I9: poller startup grace', () => {
  it('does not record offline outages before graceUntil', async () => {
    db.prepare('INSERT INTO samples(station_id, ts, cpu_pct, temp_c, uptime_s, local_ip, public_ip, earnapp_active, earnapp_since_s) VALUES (1, 1000, 1,1,100,?,?,1,1)').run('l', 'p');
    let now = 100_000;
    const p = new Poller(db, prov(async () => [dev(0)]), bus, { intervalMs: 1000, graceUntil: 150_000 }, () => now);
    await p.pollOnce();
    expect(db.prepare('SELECT COUNT(*) n FROM outages').get()).toEqual({ n: 0 });
    now = 200_000;
    await p.pollOnce();
    expect(db.prepare('SELECT kind FROM outages').all()).toEqual([{ kind: 'offline' }]);
  });
});
