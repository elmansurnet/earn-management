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
