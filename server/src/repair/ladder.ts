import type Database from 'better-sqlite3';
import type { Cause } from '../analytics/cause.js';
import type { Status } from '../status.js';

export type Preset = 'restart_earnapp' | 'reboot';
export type Outcome = 'started' | 'held' | 'skipped' | 'exhausted';
/** Who started the ladder (audited as auto_repair / manual_repair). */
export type RepairMode = 'auto' | 'manual';

export const WAIT_MS = 5 * 60_000;
export const COOLDOWN_MS = 10 * 60_000;
export const WINDOW_MS = 24 * 3_600_000;
export const MAX_ATTEMPTS = 3;

export interface RepairOpts {
  run: (station: string, preset: Preset, mode: RepairMode) => Promise<void>;
  now: () => number;
  isAuto: (station: string) => boolean;
  killSwitch: () => boolean;
  massOutage: () => boolean;
  /** Current derived status (null = unknown station). The reboot step runs only while it is disconnected/offline. */
  currentStatus: (station: string) => Status | null;
  db: Database.Database;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  notify?: (station: string, message: string) => void;
  log?: (msg: string) => void;
}

interface Active { cancelled: boolean; ac: AbortController; wake: () => void; done: Promise<void>; mode: RepairMode }

export class RepairController {
  private active = new Map<string, Active>();
  private sleep: (ms: number, signal?: AbortSignal) => Promise<void>;

  constructor(private o: RepairOpts) {
    this.sleep = o.sleep ?? ((ms, signal) => new Promise<void>((r) => {
      const t = setTimeout(r, ms);
      signal?.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true });
    }));
  }

  private log(msg: string): void {
    try { (this.o.log ?? ((m) => console.warn(m)))(msg); } catch { /* ignore */ }
  }
  private notify(station: string, msg: string): void {
    try { this.o.notify?.(station, msg); } catch { /* ignore */ }
  }

  private key(station: string): string { return `repair_attempts:${station}`; }

  /** "Budget exhausted" is told once per 24 h window per station, not on every disconnect. */
  private notifyExhausted(station: string): void {
    const k = `repair_exhausted_notified:${station}`;
    try {
      const row = this.o.db.prepare('SELECT value FROM settings WHERE key = ?').get(k) as { value: string } | undefined;
      const last = Number(row?.value);
      if (Number.isFinite(last) && this.o.now() - last < WINDOW_MS) return;
      this.o.db.prepare('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, String(this.o.now()));
    } catch (e) { this.log(`repair: exhausted marker failed for ${station}: ${(e as Error).message}`); }
    this.notify(station, `${station}: perbaikan otomatis habis (${MAX_ATTEMPTS}x dalam 24 jam), perlu cek manual`);
  }

  /** Attempt timestamps within the last 24 h (older entries pruned). */
  private attempts(station: string): number[] {
    const cutoff = this.o.now() - WINDOW_MS;
    try {
      const row = this.o.db.prepare('SELECT value FROM settings WHERE key = ?').get(this.key(station)) as { value: string } | undefined;
      const arr = row ? (JSON.parse(row.value) as unknown) : [];
      return Array.isArray(arr) ? arr.filter((x): x is number => typeof x === 'number' && x > cutoff) : [];
    } catch (e) {
      this.log(`repair: corrupt attempts for ${station}, treating as empty: ${(e as Error).message}`);
      return [];
    }
  }
  private recordAttempt(station: string, prior: number[]): void {
    const arr = [...prior, this.o.now()];
    try {
      this.o.db.prepare('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
        .run(this.key(station), JSON.stringify(arr));
    } catch (e) { this.log(`repair: persist failed for ${station}: ${(e as Error).message}`); }
  }

  async onDisconnected(station: string, cause: Cause): Promise<Outcome> {
    try {
      if (this.o.killSwitch()) return 'skipped';
      if (!this.o.isAuto(station)) return 'skipped';
      if (cause === 'link_down' || cause === 'dns_fail' || this.o.massOutage()) return 'held';
      if (this.active.has(station)) return 'skipped';
      const att = this.attempts(station);
      if (att.length >= MAX_ATTEMPTS) {
        this.notifyExhausted(station);
        return 'exhausted';
      }
      if (att.length && this.o.now() - Math.max(...att) < COOLDOWN_MS) return 'skipped';
      this.recordAttempt(station, att);
      await this.start(station, 'auto');
      return 'started';
    } catch (e) {
      this.log(`repair: onDisconnected failed for ${station}: ${(e as Error).message}`);
      return 'skipped';
    }
  }

  /** A deleted station: stop any ladder in progress and drop its attempt budget / exhausted marker. */
  forget(station: string): void {
    this.onRecovered(station);
    try {
      this.o.db.prepare('DELETE FROM settings WHERE key IN (?, ?)').run(this.key(station), `repair_exhausted_notified:${station}`);
    } catch (e) { this.log(`repair: forget failed for ${station}: ${(e as Error).message}`); }
  }

  onRecovered(station: string): void {
    const a = this.active.get(station);
    if (a) { a.cancelled = true; a.ac.abort(); a.wake(); }
  }

  /**
   * Manual repair runs the same ladder but deliberately ignores isAuto, the
   * cooldown, the attempt limit, the kill switch, and the held conditions
   * (the operator explicitly asked). It does not consume the auto attempt budget.
   * Resolves when the whole ladder has finished.
   */
  async manualRepair(station: string): Promise<void> {
    try {
      if (this.active.has(station)) return;
      await this.start(station, 'manual');
      await this.whenIdle(station);
    } catch (e) {
      this.log(`repair: manualRepair failed for ${station}: ${(e as Error).message}`);
    }
  }

  /** Resolves once any ladder in progress for the station has finished. */
  async whenIdle(station: string): Promise<void> {
    await this.active.get(station)?.done;
  }

  /** Runs the restart step, then continues the rest of the ladder in background. */
  private async start(station: string, mode: RepairMode): Promise<void> {
    let finish!: () => void;
    const a: Active = { cancelled: false, ac: new AbortController(), wake: () => {}, done: new Promise<void>((r) => { finish = r; }), mode };
    this.active.set(station, a);
    try {
      await this.step(station, 'restart_earnapp', mode);
    } catch (e) {
      this.active.delete(station);
      finish();
      throw e;
    }
    void this.rest(station, a).finally(() => {
      if (this.active.get(station) === a) this.active.delete(station);
      finish();
    });
  }

  private async step(station: string, preset: Preset, mode: RepairMode): Promise<void> {
    try { await this.o.run(station, preset, mode); } catch (e) {
      this.log(`repair: ${preset} failed for ${station}: ${(e as Error).message}`);
    }
  }

  private async rest(station: string, a: Active): Promise<void> {
    try {
      const cancelled = new Promise<void>((r) => { a.wake = r; });
      if (a.cancelled) return;
      await Promise.race([this.sleep(WAIT_MS, a.ac.signal), cancelled]);
      if (a.cancelled) return;
      // Recovery is only signalled on a bad->good transition; a station that was never bad (manual
      // "Perbaiki sekarang" on an earning/idle STB) or recovered unnoticed must not be rebooted.
      const status = this.o.currentStatus(station);
      if (status !== 'disconnected' && status !== 'offline') {
        this.log(`repair: ${station} is ${status ?? 'unknown'} after restart, reboot skipped`);
        return;
      }
      await this.step(station, 'reboot', a.mode);
      this.notify(station, `${station}: restart EarnApp dan reboot sudah dicoba tetapi belum pulih`);
    } catch (e) {
      this.log(`repair: ladder error for ${station}: ${(e as Error).message}`);
    }
  }
}
