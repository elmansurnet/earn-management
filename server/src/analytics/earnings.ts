import type { Database } from 'better-sqlite3';
import { minuteOfHourInTz } from './dayBoundary.js';
import type { Delta } from './ipStats.js';

export const HOUR_MS = 3_600_000;
export const RETAIN_CHECKPOINT_MS = 35 * 24 * HOUR_MS;

export interface EarnWindow { startMin: number; endMin: number; tz: string }
export interface EarnDevice { uuid: string; earned: number; earned_total: number }

export function hourOf(ts: number): number {
  return Math.floor(ts / HOUR_MS) * HOUR_MS;
}

/**
 * Called by the poller after the snapshots of this poll were stored (same transaction).
 * - Withdraw: `earned` dropped versus the previous snapshot while `earned_total` did not drop.
 * - Checkpoint: first successful poll of the hour whose minute (in tz) lies in [startMin, endMin].
 */
export function recordEarnings(db: Database, devices: EarnDevice[], ts: number, win: EarnWindow): void {
  const prev = db.prepare(
    'SELECT earned, earned_total FROM earn_snapshots WHERE uuid = ? AND ts < ? AND earned_total IS NOT NULL ORDER BY ts DESC LIMIT 1');
  const insW = db.prepare(
    'INSERT INTO earn_withdrawals(uuid, ts, earned_before, earned_after, earned_total) VALUES (?,?,?,?,?)');
  const insC = db.prepare(
    'INSERT OR IGNORE INTO earn_checkpoints(uuid, hour_ts, ts, earned, earned_total) VALUES (?,?,?,?,?)');
  const min = minuteOfHourInTz(ts, win.tz);
  const inWindow = min >= win.startMin && min <= win.endMin;
  const hour = hourOf(ts);
  for (const d of devices) {
    const p = prev.get(d.uuid, ts) as { earned: number; earned_total: number } | undefined;
    if (p && d.earned < p.earned && d.earned_total >= p.earned_total) {
      insW.run(d.uuid, ts, p.earned, d.earned, d.earned_total);
    }
    if (inWindow) insC.run(d.uuid, hour, ts, d.earned, d.earned_total);
  }
}

/**
 * Idle (spec §4.3): the `cycles` most recent hourly checkpoint intervals (consecutive hours only)
 * all show no increase in earned_total, summed over the station's uuids per hour. A missing hour
 * breaks the run; fewer than cycles+1 consecutive checkpoints, or a newest checkpoint older than
 * 2 hours, means not idle.
 */
export function isIdle(db: Database, uuids: string[], cycles: number, now: number): boolean {
  if (uuids.length === 0 || cycles < 1) return false;
  const rows = db.prepare(
    `SELECT hour_ts h, MAX(ts) t, SUM(earned_total) s FROM earn_checkpoints
     WHERE uuid IN (${uuids.map(() => '?').join(',')}) AND earned_total IS NOT NULL
     GROUP BY hour_ts ORDER BY hour_ts DESC LIMIT ?`).all(...uuids, cycles + 1) as { h: number; t: number; s: number }[];
  if (rows.length < cycles + 1) return false;
  if (now - rows[0]!.t > 2 * HOUR_MS) return false;
  for (let i = 0; i < cycles; i++) {
    if (rows[i]!.h - rows[i + 1]!.h !== HOUR_MS) return false;
    if (rows[i]!.s > rows[i + 1]!.s) return false;
  }
  return true;
}

export function lastCheckpointTs(db: Database): number | null {
  const r = db.prepare('SELECT MAX(ts) t FROM earn_checkpoints').get() as { t: number | null };
  return r.t ?? null;
}

type Cp = { ts: number; earned_total: number };

/** Latest checkpoint ts < boundary, or the device's earliest checkpoint when none precedes it. */
function baselineOf(db: Database, uuid: string, boundary: number): Cp | undefined {
  return (db.prepare('SELECT ts, earned_total FROM earn_checkpoints WHERE uuid = ? AND ts < ? AND earned_total IS NOT NULL ORDER BY hour_ts DESC LIMIT 1').get(uuid, boundary)
    ?? db.prepare('SELECT ts, earned_total FROM earn_checkpoints WHERE uuid = ? AND earned_total IS NOT NULL ORDER BY hour_ts ASC LIMIT 1').get(uuid)) as Cp | undefined;
}

/** Latest checkpoint with ts < before (or the newest overall when `before` is omitted). */
function latestOf(db: Database, uuid: string, before?: number): Cp | undefined {
  return (before === undefined
    ? db.prepare('SELECT ts, earned_total FROM earn_checkpoints WHERE uuid = ? AND earned_total IS NOT NULL ORDER BY hour_ts DESC LIMIT 1').get(uuid)
    : db.prepare('SELECT ts, earned_total FROM earn_checkpoints WHERE uuid = ? AND ts < ? AND earned_total IS NOT NULL ORDER BY hour_ts DESC LIMIT 1').get(uuid, before)) as Cp | undefined;
}

/** Earning since `fromTs`: newest total minus the baseline checkpoint (see baselineOf). Withdrawals never count (earned_total only grows). */
export function earnedSince(db: Database, uuids: string[], fromTs: number): number {
  let sum = 0;
  for (const u of uuids) {
    const last = latestOf(db, u);
    const base = baselineOf(db, u, fromTs);
    if (last && base) sum += Math.max(0, last.earned_total - base.earned_total);
  }
  return sum;
}

/** Earning of the completed range: total at the last checkpoint before `toTs` minus the baseline for `fromTs`. */
export function earnedBetween(db: Database, uuids: string[], fromTs: number, toTs: number): number {
  let sum = 0;
  for (const u of uuids) {
    const end = latestOf(db, u, toTs);
    const base = baselineOf(db, u, fromTs);
    if (end && base) sum += Math.max(0, end.earned_total - base.earned_total);
  }
  return sum;
}

/** Snapshots from before `earned_total` existed (idx_earn_snapshots_ts); only same-kind pairs are compared. */
export const LEGACY_SNAPSHOT_SQL = 'SELECT uuid, ts, earned FROM earn_snapshots WHERE ts >= ? AND earned_total IS NULL';

/** Positive increases between consecutive checkpoints per device since `sinceTs`, plus legacy snapshot pairs lacking `earned_total`. */
export function hourlyDeltas(db: Database, sinceTs: number): Delta[] {
  const out: Delta[] = [];
  const cps = db.prepare('SELECT uuid, ts, earned_total t FROM earn_checkpoints WHERE ts >= ? AND earned_total IS NOT NULL ORDER BY uuid, hour_ts').all(sinceTs) as
    { uuid: string; ts: number; t: number }[];
  for (let i = 1; i < cps.length; i++) {
    const a = cps[i - 1]!, b = cps[i]!;
    if (a.uuid !== b.uuid) continue;
    const d = b.t - a.t;
    if (d > 0) out.push({ uuid: b.uuid, from: a.ts, to: b.ts, delta: d });
  }
  const snaps = db.prepare(LEGACY_SNAPSHOT_SQL).all(sinceTs) as { uuid: string; ts: number; earned: number | null }[];
  snaps.sort((a, b) => (a.uuid < b.uuid ? -1 : a.uuid > b.uuid ? 1 : a.ts - b.ts));
  for (let i = 1; i < snaps.length; i++) {
    const a = snaps[i - 1]!, b = snaps[i]!;
    if (a.uuid !== b.uuid || a.earned == null || b.earned == null) continue;
    const d = b.earned - a.earned;
    if (d > 0) out.push({ uuid: b.uuid, from: a.ts, to: b.ts, delta: d });
  }
  return out;
}

export function recentWithdrawals(db: Database, sinceTs: number): { name: string; ts: number; before: number; after: number }[] {
  return db.prepare(`SELECT s.name name, w.ts ts, w.earned_before before, w.earned_after after FROM earn_withdrawals w
    JOIN stations s ON s.earnapp_uuid = w.uuid WHERE w.ts >= ? ORDER BY w.ts DESC LIMIT 200`).all(sinceTs) as
    { name: string; ts: number; before: number; after: number }[];
}
