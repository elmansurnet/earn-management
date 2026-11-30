import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/db/index.js';
import { recordEarnings, hourOf, lastCheckpointTs, minuteInTz, HOUR_MS } from '../src/analytics/earnings.js';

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
