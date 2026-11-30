import type { Database } from 'better-sqlite3';

export const HOUR_MS = 3_600_000;
export const RETAIN_CHECKPOINT_MS = 35 * 24 * HOUR_MS;

export interface EarnWindow { startMin: number; endMin: number; tz: string }
export interface EarnDevice { uuid: string; earned: number; earned_total: number }

const DEFAULT_TZ = 'Asia/Jakarta';
const fmtCache = new Map<string, Intl.DateTimeFormat>();

/** Minute-of-hour (0-59) of `ts` in the given IANA timezone. */
export function minuteInTz(ts: number, tz: string): number {
  let f = fmtCache.get(tz);
  if (!f) {
    try {
      f = new Intl.DateTimeFormat('en-US', { timeZone: tz, minute: 'numeric', hourCycle: 'h23' });
    } catch {
      // Invalid tz must never throw inside the poll transaction: fall back to the default zone.
      f = fmtCache.get(DEFAULT_TZ) ?? new Intl.DateTimeFormat('en-US', { timeZone: DEFAULT_TZ, minute: 'numeric', hourCycle: 'h23' });
      fmtCache.set(DEFAULT_TZ, f);
    }
    fmtCache.set(tz, f);
  }
  return Number(f.format(new Date(ts)));
}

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
  const min = minuteInTz(ts, win.tz);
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

export function lastCheckpointTs(db: Database): number | null {
  const r = db.prepare('SELECT MAX(ts) t FROM earn_checkpoints').get() as { t: number | null };
  return r.t ?? null;
}
