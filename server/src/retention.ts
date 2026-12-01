import type { Database } from 'better-sqlite3';
import { RETAIN_CHECKPOINT_MS } from './analytics/earnings.js';

const HOUR_MS = 3_600_000;
export const RAW_KEEP_MS = 7 * 24 * HOUR_MS;
export const LONG_KEEP_MS = 365 * 24 * HOUR_MS;

/**
 * Hourly job (spec §7): raw samples older than 7 days are folded into `sample_rollups`
 * (one row per station and hour) and deleted; rollups, events, closed IP spans, closed
 * outages, audit, commands and dashboard snapshots are kept for one year.
 * The raw cutoff is hour-aligned, so every rolled-up hour is complete; a re-run is a no-op.
 * Averages ignore NULL readings; when an hour is merged twice the averages are weighted by `n`.
 */
export function rollupAndPrune(db: Database, now: number): void {
  const rawCutoff = Math.floor((now - RAW_KEEP_MS) / HOUR_MS) * HOUR_MS;
  const longCutoff = now - LONG_KEEP_MS;
  db.transaction(() => {
    db.prepare(`
      INSERT INTO sample_rollups(station_id, hour_ts, n, cpu_avg, cpu_max, temp_avg, temp_max, uptime_max, earnapp_active_n)
      SELECT station_id, (ts / ${HOUR_MS}) * ${HOUR_MS} AS h, COUNT(*), AVG(cpu_pct), MAX(cpu_pct), AVG(temp_c), MAX(temp_c),
             MAX(uptime_s), COALESCE(SUM(earnapp_active), 0)
      FROM samples WHERE ts < ? GROUP BY station_id, h
      ON CONFLICT(station_id, hour_ts) DO UPDATE SET
        cpu_avg = (COALESCE(cpu_avg * n, 0) + COALESCE(excluded.cpu_avg * excluded.n, 0)) / (n + excluded.n),
        temp_avg = (COALESCE(temp_avg * n, 0) + COALESCE(excluded.temp_avg * excluded.n, 0)) / (n + excluded.n),
        cpu_max = MAX(COALESCE(cpu_max, excluded.cpu_max), COALESCE(excluded.cpu_max, cpu_max)),
        temp_max = MAX(COALESCE(temp_max, excluded.temp_max), COALESCE(excluded.temp_max, temp_max)),
        uptime_max = MAX(COALESCE(uptime_max, excluded.uptime_max), COALESCE(excluded.uptime_max, uptime_max)),
        earnapp_active_n = earnapp_active_n + excluded.earnapp_active_n,
        n = n + excluded.n
    `).run(rawCutoff);
    db.prepare('DELETE FROM samples WHERE ts < ?').run(rawCutoff);

    db.prepare('DELETE FROM sample_rollups WHERE hour_ts < ?').run(longCutoff);
    db.prepare('DELETE FROM events WHERE ts < ?').run(longCutoff);
    db.prepare('DELETE FROM ip_history WHERE to_ts IS NOT NULL AND to_ts < ?').run(longCutoff);
    db.prepare('DELETE FROM outages WHERE to_ts IS NOT NULL AND to_ts < ?').run(longCutoff);
    db.prepare('DELETE FROM audit WHERE ts < ?').run(longCutoff);
    db.prepare('DELETE FROM command_results WHERE command_id IN (SELECT id FROM commands WHERE ts < ?)').run(longCutoff);
    db.prepare('DELETE FROM commands WHERE ts < ?').run(longCutoff);
    db.prepare('DELETE FROM link_history WHERE to_ts IS NOT NULL AND to_ts < ?').run(longCutoff);
    db.prepare('DELETE FROM earn_snapshots WHERE ts < ?').run(longCutoff);
    db.prepare('DELETE FROM earn_checkpoints WHERE hour_ts < ?').run(now - RETAIN_CHECKPOINT_MS);
    db.prepare('DELETE FROM earn_withdrawals WHERE ts < ?').run(now - RETAIN_CHECKPOINT_MS);
  })();
}
