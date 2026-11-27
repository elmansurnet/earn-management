import type { Database } from 'better-sqlite3';
import type { Bus } from '../bus.js';
import { SessionExpiredError, type SessionProvider } from './session.js';

export class Poller {
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private db: Database,
    private provider: SessionProvider,
    private bus: Bus,
    private opts: { intervalMs: number },
    private now: () => number = Date.now,
  ) {}

  private setStatus(status: 'valid' | 'expired' | 'error', ts: number): void {
    const up = this.db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
    this.db.transaction(() => {
      up.run('earnapp_session_status', status);
      up.run('earnapp_session_checked_at', String(ts));
    })();
  }

  async pollOnce(): Promise<void> {
    const ts = this.now();
    let devices;
    try {
      devices = await this.provider.fetchDevices();
    } catch (e) {
      this.setStatus(e instanceof SessionExpiredError ? 'expired' : 'error', ts);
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
