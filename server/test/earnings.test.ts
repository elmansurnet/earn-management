import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/db/index.js';
import { recordEarnings, hourOf, lastCheckpointTs, HOUR_MS, earnedSince, earnedBetween, hourlyDeltas, recentWithdrawals, isIdle } from '../src/analytics/earnings.js';
import { minuteOfHourInTz as minuteInTz } from '../src/analytics/dayBoundary.js';

const win = { startMin: 20, endMin: 30, tz: 'Asia/Jakarta' };
// Jakarta = UTC+7, so UTC minute == local minute
const at = (h: number, m: number) => Date.UTC(2026, 10, 27, h, m);
const d = (earned: number, earned_total: number) => [{ uuid: 'u1', earned, earned_total }];

describe('recordEarnings', () => {
  it('minuteInTz and hourOf', () => {
    expect(minuteInTz(at(3, 25), 'Asia/Jakarta')).toBe(25);
    expect(hourOf(at(3, 25))).toBe(at(3, 0));
    expect(HOUR_MS).toBe(3_600_000);
  });

  it('writes one checkpoint per hour inside the window, first wins', () => {
    const db = openDb(':memory:');
    recordEarnings(db, d(1, 5), at(3, 25), win);
    recordEarnings(db, d(2, 6), at(3, 28), win);
    recordEarnings(db, d(3, 7), at(4, 40), win);
    const rows = db.prepare('SELECT * FROM earn_checkpoints').all() as any[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ uuid: 'u1', hour_ts: at(3, 0), ts: at(3, 25), earned: 1, earned_total: 5 });
    expect(lastCheckpointTs(db)).toBe(at(3, 25));
  });

  it('invalid tz falls back to Asia/Jakarta instead of throwing', () => {
    expect(minuteInTz(at(3, 25), 'Not/AZone')).toBe(25);
    const db = openDb(':memory:');
    expect(() => recordEarnings(db, d(1, 5), at(3, 25), { ...win, tz: 'Not/AZone' })).not.toThrow();
    expect(db.prepare('SELECT COUNT(*) n FROM earn_checkpoints').get()).toEqual({ n: 1 });
  });

  it('lastCheckpointTs is null when empty', () => {
    expect(lastCheckpointTs(openDb(':memory:'))).toBeNull();
  });

  it('detects withdraw: earned down, earned_total up', () => {
    const db = openDb(':memory:');
    db.prepare('INSERT INTO earn_snapshots(uuid, ts, earned, earned_total) VALUES (?,?,?,?)').run('u1', at(3, 0), 0.259, 0.543);
    recordEarnings(db, d(0.119, 0.953), at(3, 5), win);
    const w = db.prepare('SELECT * FROM earn_withdrawals').all() as any[];
    expect(w).toHaveLength(1);
    expect(w[0]).toMatchObject({ uuid: 'u1', ts: at(3, 5), earned_before: 0.259, earned_after: 0.119, earned_total: 0.953 });
  });

  it('does not record when earned_total also drops', () => {
    const db = openDb(':memory:');
    db.prepare('INSERT INTO earn_snapshots(uuid, ts, earned, earned_total) VALUES (?,?,?,?)').run('u1', at(3, 0), 0.259, 0.953);
    recordEarnings(db, d(0.119, 0.543), at(3, 5), win);
    expect(db.prepare('SELECT COUNT(*) n FROM earn_withdrawals').get()).toEqual({ n: 0 });
  });
});

describe('migration 008 on existing v7 db', () => {
  it('converts idle_threshold_min to idle_cycles and adds columns', () => {
    const dir = join(dirname(fileURLToPath(import.meta.url)), '../src/db/migrations');
    const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
    const f = join(tmpdir(), `mig7-${process.pid}.sqlite`);
    const raw = new Database(f);
    files.slice(0, 7).forEach((n) => raw.exec(readFileSync(join(dir, n), 'utf8')));
    raw.pragma('user_version = 7');
    raw.prepare("INSERT INTO earn_snapshots(uuid, ts, earned, uptime_ms, ips_json) VALUES ('u',1,0.5,10,'[]')").run();
    raw.prepare("INSERT INTO settings(key,value) VALUES ('idle_threshold_min','90')").run();
    raw.close();
    const db = openDb(f);
    expect((db.prepare("SELECT value v FROM settings WHERE key='idle_cycles'").get() as any).v).toBe('2');
    expect(db.prepare("SELECT 1 x FROM settings WHERE key='idle_threshold_min'").get()).toBeUndefined();
    expect(db.prepare('SELECT earned, earned_total FROM earn_snapshots').get()).toEqual({ earned: 0.5, earned_total: null });
    db.close();
    for (const s of ['', '-wal', '-shm']) rmSync(f + s, { force: true });

    const raw2 = new Database(':memory:');
    files.slice(0, 7).forEach((n) => raw2.exec(readFileSync(join(dir, n), 'utf8')));
    raw2.prepare("INSERT INTO settings(key,value) VALUES ('idle_threshold_min','150')").run();
    raw2.exec(readFileSync(join(dir, files[7]), 'utf8'));
    expect((raw2.prepare("SELECT value v FROM settings WHERE key='idle_cycles'").get() as any).v).toBe('3');
    raw2.close();
  });
});

describe('checkpoint-based earnings', () => {
  const H = HOUR_MS;
  const cp = (db: any, uuid: string, ts: number, earned: number, total: number) =>
    db.prepare('INSERT INTO earn_checkpoints(uuid, hour_ts, ts, earned, earned_total) VALUES (?,?,?,?,?)').run(uuid, hourOf(ts), ts, earned, total);
  const T0 = Date.UTC(2026, 10, 27, 0, 25);

  it('earnedSince uses earned_total delta so a withdraw does not hide earning', () => {
    const db = openDb(':memory:');
    cp(db, 'u1', T0, 0.259, 0.543);
    cp(db, 'u1', T0 + H, 0.119, 0.953); // withdraw + earning in one hour
    expect(earnedSince(db, ['u1'], T0 + 30 * 60_000)).toBeCloseTo(0.41, 6);
  });

  it('device without a baseline before the boundary uses its earliest checkpoint (not lifetime)', () => {
    const db = openDb(':memory:');
    cp(db, 'u1', T0 + H, 1, 100);
    cp(db, 'u1', T0 + 2 * H, 1.2, 100.2);
    expect(earnedSince(db, ['u1'], T0)).toBeCloseTo(0.2, 6);
    expect(earnedSince(db, ['nobody'], T0)).toBe(0);
  });

  it('earnedSince sums devices; baseline is the last checkpoint before the boundary', () => {
    const db = openDb(':memory:');
    cp(db, 'a', T0, 0, 10); cp(db, 'a', T0 + H, 0, 11); cp(db, 'a', T0 + 2 * H, 0, 13);
    cp(db, 'b', T0, 0, 5); cp(db, 'b', T0 + 2 * H, 0, 6);
    expect(earnedSince(db, ['a', 'b'], T0 + H + 1)).toBeCloseTo(3, 6);
  });

  it('earnedBetween ignores checkpoints after toTs and handles a withdraw inside the range', () => {
    const db = openDb(':memory:');
    cp(db, 'u1', T0, 0.5, 10);
    cp(db, 'u1', T0 + H, 0.0, 10.5); // withdraw: earned dropped, total up
    cp(db, 'u1', T0 + 2 * H, 0.3, 10.8);
    cp(db, 'u1', T0 + 3 * H, 0.9, 11.4); // after toTs
    expect(earnedBetween(db, ['u1'], T0 + 1, T0 + 2 * H + 1)).toBeCloseTo(0.8, 6);
  });

  it('hourlyDeltas: consecutive checkpoints, positive only; legacy pairs only without earned_total', () => {
    const db = openDb(':memory:');
    cp(db, 'u1', T0, 0, 1); cp(db, 'u1', T0 + H, 0, 1.5); cp(db, 'u1', T0 + 2 * H, 0, 1.5);
    const sn = db.prepare('INSERT INTO earn_snapshots(uuid, ts, earned, earned_total) VALUES (?,?,?,?)');
    sn.run('old', T0, 1, null); sn.run('old', T0 + 1000, 1.25, null);
    sn.run('mix', T0, 1, null); sn.run('mix', T0 + 1000, 2, 7);
    const d = hourlyDeltas(db, T0 - 1);
    expect(d).toContainEqual({ uuid: 'u1', from: T0, to: T0 + H, delta: 0.5 });
    expect(d.filter((x) => x.uuid === 'u1')).toHaveLength(1);
    expect(d).toContainEqual({ uuid: 'old', from: T0, to: T0 + 1000, delta: 0.25 });
    expect(d.find((x) => x.uuid === 'mix')).toBeUndefined();
  });

  it('recentWithdrawals lists mapped station names', () => {
    const db = openDb(':memory:');
    db.prepare("INSERT INTO stations(name, earnapp_uuid, token_hash) VALUES ('STB-1','u1','h')").run();
    db.prepare('INSERT INTO earn_withdrawals(uuid, ts, earned_before, earned_after, earned_total) VALUES (?,?,?,?,?)').run('u1', T0, 0.259, 0.119, 0.953);
    expect(recentWithdrawals(db, T0 - 1)).toEqual([{ name: 'STB-1', ts: T0, before: 0.259, after: 0.119 }]);
    expect(recentWithdrawals(db, T0 + 1)).toEqual([]);
  });
});

describe('isIdle', () => {
  const cp = (db: any, uuid: string, h: number, total: number | null) =>
    db.prepare('INSERT INTO earn_checkpoints(uuid, hour_ts, ts, earned, earned_total) VALUES (?,?,?,?,?)').run(uuid, at(h, 0), at(h, 25), 0, total);
  const seed = (totals: number[], startH = 1, uuid = 'u1') => {
    const db = openDb(':memory:');
    totals.forEach((t, i) => cp(db, uuid, startH + i, t));
    return db;
  };
  const now = at(4, 40);

  it('idle: 4 flat checkpoints, cycles=3', () => {
    expect(isIdle(seed([1, 1, 1, 1]), ['u1'], 3, now)).toBe(true);
  });
  it('not idle: only 3 checkpoints (2 intervals)', () => {
    expect(isIdle(seed([1, 1, 1], 2), ['u1'], 3, now)).toBe(false);
  });
  it('not idle: increase in last hour', () => {
    expect(isIdle(seed([1, 1, 1, 1.5]), ['u1'], 3, now)).toBe(false);
  });
  it('not idle: missing hour breaks the run', () => {
    const db = openDb(':memory:');
    for (const h of [1, 2, 4, 5]) cp(db, 'u1', h, 1);
    expect(isIdle(db, ['u1'], 3, at(5, 40))).toBe(false);
  });
  it('not idle: newest checkpoint older than 2 hours', () => {
    expect(isIdle(seed([1, 1, 1, 1]), ['u1'], 3, at(4, 25) + 2 * HOUR_MS + 1)).toBe(false);
  });
  it('sums totals across uuids per hour', () => {
    const db = seed([1, 1, 1, 1]);
    [2, 2, 2, 2.5].forEach((t, i) => cp(db, 'u2', 1 + i, t));
    expect(isIdle(db, ['u1', 'u2'], 3, now)).toBe(false);
    expect(isIdle(db, ['u1'], 3, now)).toBe(true);
  });
  it('not idle without checkpoints', () => {
    expect(isIdle(openDb(':memory:'), ['u1'], 3, now)).toBe(false);
    expect(isIdle(openDb(':memory:'), [], 3, now)).toBe(false);
  });
});
