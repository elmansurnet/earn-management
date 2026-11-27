# Cadence of `earned` changes (idle threshold)

No measured data is recorded here yet. The poller stores one row per mapped device
every 5 minutes in `earn_snapshots(uuid, ts, earned, uptime_ms, ips_json)`. After it
has run for a few days on real data, measure how often `earned` actually changes.

## Query (sqlite3)

Gap between consecutive changes of `earned` per device (ms):

```sql
WITH s AS (
  SELECT uuid, ts, earned,
         LAG(earned) OVER (PARTITION BY uuid ORDER BY ts) AS prev
  FROM earn_snapshots
), ch AS (
  SELECT uuid, ts,
         ts - LAG(ts) OVER (PARTITION BY uuid ORDER BY ts) AS gap_ms
  FROM s WHERE prev IS NULL OR earned <> prev
)
SELECT uuid, COUNT(*) AS changes, MIN(gap_ms)/60000.0 AS min_gap_min,
       AVG(gap_ms)/60000.0 AS avg_gap_min, MAX(gap_ms)/60000.0 AS max_gap_min
FROM ch WHERE gap_ms IS NOT NULL GROUP BY uuid;
```

Note `earned` may reset (new payout period); ignore negative deltas when analysing.

## Setting the threshold

Pick an idle threshold comfortably above the typical (e.g. 95th percentile) gap between
changes for healthy devices, so a device is only flagged idle when `earned` has not moved
for longer than that. Store it in the `settings` table (the key name is defined by the
idle-detection task; the value is minutes):

```sql
INSERT INTO settings(key, value) VALUES ('<idle_threshold_key>', '<minutes>')
ON CONFLICT(key) DO UPDATE SET value = excluded.value;
```
