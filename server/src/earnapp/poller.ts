import type { Database } from 'better-sqlite3';
import type { Bus } from '../bus.js';
import { loadStationStates } from '../api/stationState.js';
import { recordTransition } from '../analytics/outages.js';
import { SessionExpiredError, type SessionProvider } from './session.js';

export class Poller {
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private db: Database,
    private provider: SessionProvider,
    private bus: Bus,
    /** graceUntil: before this time offline is not recorded (server just started, agents reconnecting). */
    private opts: { intervalMs: number; graceUntil?: number },
    private now: () => number = Date.now,
    private log: (msg: string, err: unknown) => void = (m, e) => console.error(m, e instanceof Error ? e.message : e),
  ) {}

  private setStatus(status: 'valid' | 'expired' | 'error', ts: number): void {
    const up = this.db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
    this.db.transaction(() => {
      up.run('earnapp_session_status', status);
      up.run('earnapp_session_checked_at', String(ts));
    })();
  }

  /** Same derivation as the StatusTracker (loadStationStates), so both always agree on the status. */
  private updateOutages(now: number, fresh: boolean): void {
    const v = (this.db.prepare("SELECT value v FROM settings WHERE key='idle_threshold_min'").get() as { v: string } | undefined)?.v;
    const idleMin = Number(v);
    const idleThresholdMs = (Number.isFinite(idleMin) && idleMin > 0 ? idleMin : 90) * 60_000;
    for (const s of loadStationStates(this.db, now, idleThresholdMs, fresh)) {
      if (!s.uuid || !s.last) continue;
      if (s.status === 'offline' && this.opts.graceUntil !== undefined && now < this.opts.graceUntil) continue;
      try {
        recordTransition(this.db, s.id, s.status, now, s.uptimeResets, s.fromTs, !fresh);
      } catch (e) {
        this.log(`outage tracking failed for station ${s.id}`, e);
      }
    }
  }

  private safeOutages(ts: number, fresh: boolean): void {
    try { this.db.transaction(() => this.updateOutages(ts, fresh))(); } catch (e) { this.log('outage tracking failed', e); }
  }

  async pollOnce(): Promise<void> {
    const ts = this.now();
    let devices;
    try {
      devices = await this.provider.fetchDevices();
    } catch (e) {
      this.setStatus(e instanceof SessionExpiredError ? 'expired' : 'error', ts);
      this.safeOutages(ts, false);
      return;
    }
    const mapped = new Set(
      (this.db.prepare('SELECT earnapp_uuid u FROM stations WHERE earnapp_uuid IS NOT NULL').all() as { u: string }[]).map((r) => r.u),
    );
    const ins = this.db.prepare(
      'INSERT OR REPLACE INTO earn_snapshots(uuid, ts, earned, uptime_ms, ips_json) VALUES (?,?,?,?,?)');
    const unmappedTitles: string[] = [];
    let n = 0;
    this.db.transaction(() => {
      for (const d of devices) {
        if (!mapped.has(d.uuid)) { unmappedTitles.push(d.title); continue; }
        ins.run(d.uuid, ts, d.earned, d.uptime, JSON.stringify(d.ips));
        n++;
      }
      this.setStatus('valid', ts);
    })();
    this.safeOutages(ts, true);
    this.bus.emit('poll', { ts, mapped: n, unmapped: unmappedTitles.length, unmappedTitles });
  }

  private tick(): void {
    if (this.running) return;
    this.running = true;
    this.pollOnce().catch(() => {}).finally(() => { this.running = false; });
  }

  start(): void {
    if (this.timer) return;
    this.tick();
    this.timer = setInterval(() => this.tick(), this.opts.intervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
