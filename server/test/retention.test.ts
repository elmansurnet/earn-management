import { describe, it, expect } from 'vitest';
import { openDb } from '../src/db/index.js';
import { rollupAndPrune } from '../src/retention.js';

const H = 3_600_000;
const D = 24 * H;
const NOW = Date.UTC(2026, 10, 27, 12, 30); // 12:30 UTC

function setup() {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO stations(id, name, token_hash) VALUES (1,'a','h'),(2,'b','h')").run();
  const ins = db.prepare('INSERT INTO samples(station_id, ts, cpu_pct, temp_c, uptime_s, local_ip, public_ip, earnapp_active, earnapp_since_s) VALUES (?,?,?,?,?,?,?,?,?)');
  return { db, ins };
}

describe('rollupAndPrune', () => {
  it('prunes samples older than 7 days, keeps 6-day-old ones, writes hourly rollups', () => {
    const { db, ins } = setup();
    const h8 = Math.floor((NOW - 8 * D) / H) * H; // an hour 8 days ago
    // station 1: 3 samples in hour h8, 2 samples in hour h8+1h
    ins.run(1, h8 + 1000, 10, 40, 100, 'l', 'p', 1, 5);
    ins.run(1, h8 + 2000, 20, 50, 115, 'l', 'p', 1, 5);
    ins.run(1, h8 + 3000, 30, null, 130, 'l', 'p', 0, 5);
    ins.run(1, h8 + H + 10, 50, 60, 200, 'l', 'p', 1, 5);
    ins.run(1, h8 + H + 20, 70, 62, 215, 'l', 'p', 1, 5);
    // station 2: 1 sample in hour h8
    ins.run(2, h8 + 500, 5, 30, 10, 'l', 'p', 1, 5);
    // kept: 6 days old
    ins.run(1, NOW - 6 * D, 1, 1, 1, 'l', 'p', 1, 5);
    ins.run(2, NOW - 6 * D, 1, 1, 1, 'l', 'p', 1, 5);

    rollupAndPrune(db, NOW);

    const left = db.prepare('SELECT station_id, ts FROM samples ORDER BY station_id').all();
    expect(left).toEqual([{ station_id: 1, ts: NOW - 6 * D }, { station_id: 2, ts: NOW - 6 * D }]);
    const r = db.prepare('SELECT station_id, hour_ts, n, cpu_avg, cpu_max, temp_avg, temp_max, uptime_max, earnapp_active_n FROM sample_rollups ORDER BY station_id, hour_ts').all();
    expect(r).toEqual([
      { station_id: 1, hour_ts: h8, n: 3, cpu_avg: 20, cpu_max: 30, temp_avg: 45, temp_max: 50, uptime_max: 130, earnapp_active_n: 2 },
      { station_id: 1, hour_ts: h8 + H, n: 2, cpu_avg: 60, cpu_max: 70, temp_avg: 61, temp_max: 62, uptime_max: 215, earnapp_active_n: 2 },
      { station_id: 2, hour_ts: h8, n: 1, cpu_avg: 5, cpu_max: 5, temp_avg: 30, temp_max: 30, uptime_max: 10, earnapp_active_n: 1 },
    ]);
  });

  it('only rolls up whole hours, is idempotent, and keeps the hour containing the cutoff', () => {
    const { db, ins } = setup();
    const cutoffHour = Math.floor((NOW - 7 * D) / H) * H;
    ins.run(1, cutoffHour + 10, 10, 10, 1, 'l', 'p', 1, 5); // same hour as the 7-day mark: kept for now
    ins.run(1, cutoffHour - 10, 10, 10, 1, 'l', 'p', 1, 5); // previous hour: rolled up
    rollupAndPrune(db, NOW);
    rollupAndPrune(db, NOW);
    expect(db.prepare('SELECT COUNT(*) c FROM samples').get()).toEqual({ c: 1 });
    expect(db.prepare('SELECT hour_ts, n FROM sample_rollups').all()).toEqual([{ hour_ts: cutoffHour - H, n: 1 }]);
    rollupAndPrune(db, NOW + H);
    expect(db.prepare('SELECT COUNT(*) c FROM samples').get()).toEqual({ c: 0 });
    expect(db.prepare('SELECT hour_ts, n FROM sample_rollups ORDER BY hour_ts').all()).toEqual([
      { hour_ts: cutoffHour - H, n: 1 }, { hour_ts: cutoffHour, n: 1 },
    ]);
  });

  it('drops rollups, events, closed IP spans, closed outages, audit and commands older than 1 year', () => {
    const { db } = setup();
    const old = NOW - 366 * D, recent = NOW - 300 * D;
    db.prepare('INSERT INTO sample_rollups(station_id, hour_ts, n) VALUES (1,?,1),(1,?,1)').run(old, recent);
    db.prepare("INSERT INTO events(station_id, ts, kind) VALUES (1,?,'reboot'),(1,?,'reboot')").run(old, recent);
    db.prepare("INSERT INTO ip_history(station_id, ip, from_ts, to_ts) VALUES (1,'a',?,?),(1,'b',?,NULL),(1,'c',?,?)").run(old, old + 1, old, old, recent);
    db.prepare('INSERT INTO outages(station_id, from_ts, to_ts) VALUES (1,?,?),(1,?,NULL),(1,?,?)').run(old, old + 1, old, recent, recent + 1);
    db.prepare("INSERT INTO audit(ts, action) VALUES (?,'x'),(?,'y')").run(old, recent);
    db.prepare("INSERT INTO commands(id, ts, target_count, kind) VALUES ('o',?,1,'shell'),('r',?,1,'shell')").run(old, recent);
    db.prepare("INSERT INTO command_results(command_id, station_id, exit_code) VALUES ('o',1,0),('r',1,0)").run();
    db.prepare("INSERT INTO earn_snapshots(uuid, ts, earned) VALUES ('u',?,1),('u',?,2)").run(old, recent);
    rollupAndPrune(db, NOW);
    const count = (t: string) => (db.prepare(`SELECT COUNT(*) c FROM ${t}`).get() as { c: number }).c;
    expect(count('sample_rollups')).toBe(1);
    expect(count('events')).toBe(1);
    expect(db.prepare('SELECT ip FROM ip_history ORDER BY ip').all()).toEqual([{ ip: 'b' }, { ip: 'c' }]);
    expect(count('outages')).toBe(2);
    expect(count('audit')).toBe(1);
    expect(db.prepare('SELECT id FROM commands').all()).toEqual([{ id: 'r' }]);
    expect(count('command_results')).toBe(1);
    expect(count('earn_snapshots')).toBe(1);
  });
});

describe("earn_checkpoints retention", () => {
  it("deletes checkpoints older than 35 days", () => {
    const db = openDb(":memory:");
    const ins = db.prepare("INSERT INTO earn_checkpoints(uuid, hour_ts, ts, earned, earned_total) VALUES (?,?,?,?,?)");
    ins.run("u", NOW - 36 * D, NOW - 36 * D, 1, 1);
    ins.run("u", NOW - 34 * D, NOW - 34 * D, 1, 1);
    rollupAndPrune(db, NOW);
    expect(db.prepare("SELECT hour_ts FROM earn_checkpoints").all()).toEqual([{ hour_ts: NOW - 34 * D }]);
  });
});

describe("earn_withdrawals retention", () => {
  it("deletes withdrawals older than 35 days, keeps recent", () => {
    const db = openDb(":memory:");
    const ins = db.prepare("INSERT INTO earn_withdrawals(uuid, ts, earned_before, earned_after, earned_total) VALUES (?,?,?,?,?)");
    ins.run("u", NOW - 36 * D, 1, 0, 1);
    ins.run("u", NOW - 34 * D, 1, 0, 1);
    rollupAndPrune(db, NOW);
    expect(db.prepare("SELECT ts FROM earn_withdrawals").all()).toEqual([{ ts: NOW - 34 * D }]);
  });
});
