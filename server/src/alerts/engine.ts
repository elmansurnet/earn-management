import type { Status } from '../status.js';
import type { Cause } from '../analytics/cause.js';

export interface AlertOpts {
  send: (text: string) => Promise<void>;
  windowMs: number;
  groupMin: number;
  now: () => number;
  /** Whether link (Wi-Fi backup) notices may be sent (setting notify_backup_wifi); default on. */
  linkNotify?: () => boolean;
}

type Kind = 'problem' | 'recovery' | 'backup' | 'backup_back' | 'link_change';
const LINK_KINDS: ReadonlySet<Kind> = new Set(['backup', 'backup_back', 'link_change']);
interface Item { station: string; kind: Kind; status?: Status; cause?: Cause; ssid?: string | null; mode?: string; ts: number }
interface Msg { text: string; items: Item[]; onSent?: () => void }

const SESSION_REPEAT_MS = 6 * 3_600_000;
const MAX_NAMES = 10;

export class AlertEngine {
  private state = new Map<string, Status>();
  private pending: Item[] = [];
  private sessionPending = false;
  private lastSession: number | null = null;
  private summaries: string[] = [];
  /** Stations currently on backup_wifi -> whether that switch was (or is queued to be) announced. */
  private linkState = new Map<string, boolean>();

  constructor(private readonly o: AlertOpts) {}

  report(station: string, status: Status | 'ok', cause?: Cause): void {
    if (status === 'ok') {
      if (!this.state.has(station)) return;
      this.state.delete(station);
      const unsent = this.pending.findIndex((i) => i.station === station && i.kind === 'problem');
      if (unsent >= 0) { this.pending.splice(unsent, 1); return; }
      this.pending.push({ station, kind: 'recovery', ts: this.o.now() });
      return;
    }
    if (status !== 'disconnected' && status !== 'offline') return;
    if (this.state.get(station) === status) return;
    this.state.set(station, status);
    this.pending = this.pending.filter((i) => i.station !== station || (i.kind !== 'problem' && i.kind !== 'recovery'));
    this.pending.push({ station, kind: 'problem', status, cause, ts: this.o.now() });
  }

  /**
   * Backup Wi-Fi notices (informational). State is ALWAYS tracked; only sending is gated by
   * `linkNotify` (queued link notices are dropped while it is off, so after re-enabling only new
   * transitions notify). Entering `backup_wifi` is reported once (deduped). Leaving it: to
   * primary/wired -> "kembali ke jalur utama"; to failover/tether -> "mode jaringan berubah: <mode>";
   * to unknown -> nothing. A leave is only reported when the switch itself was announced, and a
   * leave before the switch was sent cancels both silently. Same debounce/grouping as problems.
   */
  reportLink(station: string, mode: string, ssid?: string | null): void {
    const enabled = this.linkEnabled();
    const dropQueued = () => {
      this.pending = this.pending.filter((i) => !(i.station === station && LINK_KINDS.has(i.kind)));
    };
    if (mode === 'backup_wifi') {
      if (this.linkState.has(station)) return;
      this.linkState.set(station, enabled);
      dropQueued();
      if (enabled) this.pending.push({ station, kind: 'backup', ssid, ts: this.o.now() });
      return;
    }
    if (!this.linkState.has(station)) return;
    const announced = this.linkState.get(station)!;
    this.linkState.delete(station);
    const unsent = this.pending.findIndex((i) => i.station === station && i.kind === 'backup');
    if (unsent >= 0) { this.pending.splice(unsent, 1); return; }
    if (!enabled || !announced) return;
    if (mode === 'primary' || mode === 'wired') this.pending.push({ station, kind: 'backup_back', ts: this.o.now() });
    else if (mode === 'failover' || mode === 'tether') this.pending.push({ station, kind: 'link_change', mode, ts: this.o.now() });
  }

  private linkEnabled(): boolean {
    return this.o.linkNotify ? this.o.linkNotify() : true;
  }

  sessionExpired(): void {
    const t = this.o.now();
    if (this.sessionPending) return;
    if (this.lastSession !== null && t - this.lastSession < SESSION_REPEAT_MS) return;
    this.sessionPending = true;
  }

  async flush(): Promise<void> {
    if (!this.linkEnabled() && this.pending.some((i) => LINK_KINDS.has(i.kind))) {
      for (const i of this.pending) if (i.kind === 'backup' && this.linkState.has(i.station)) this.linkState.set(i.station, false);
      this.pending = this.pending.filter((i) => !LINK_KINDS.has(i.kind));
    }
    for (const m of this.build()) {
      try {
        await this.o.send(m.text);
      } catch {
        return; // keep queued; retry next flush
      }
      m.onSent?.();
      this.pending = this.pending.filter((i) => !m.items.includes(i));
    }
  }

  async dailySummary(d: { earnedYesterday: number; dayStart: string; online: number; total: number }): Promise<void> {
    this.summaries.push(`Ringkasan harian: Pendapatan kemarin (${d.dayStart}–${d.dayStart}) ${d.earnedYesterday}, ${d.online} dari ${d.total} STB online.`);
    await this.flush();
  }

  private build(): Msg[] {
    const out: Msg[] = [];
    if (this.sessionPending) {
      out.push({ text: 'Sesi EarnApp kedaluwarsa, silakan login ulang.', items: [], onSent: () => { this.sessionPending = false; this.lastSession = this.o.now(); } });
    }
    for (const text of this.summaries) {
      out.push({ text, items: [], onSent: () => { const i = this.summaries.indexOf(text); if (i >= 0) this.summaries.splice(i, 1); } });
    }
    const now = this.o.now();
    for (const kind of ['problem', 'recovery', 'backup', 'backup_back', 'link_change'] as const) {
      const all = this.pending.filter((i) => i.kind === kind);
      if (all.length >= this.o.groupMin) {
        out.push({ text: this.groupText(kind, all), items: all });
        continue;
      }
      for (const i of all) {
        if (now - i.ts >= this.o.windowMs) out.push({ text: this.singleText(i), items: [i] });
      }
    }
    return out;
  }

  private groupText(kind: Kind, items: Item[]): string {
    const names = items.map((i) => i.station);
    const shown = names.slice(0, MAX_NAMES).join(', ');
    const rest = names.length > MAX_NAMES ? ` dan ${names.length - MAX_NAMES} lainnya` : '';
    switch (kind) {
      case 'problem': return `${names.length} STB bermasalah: ${shown}${rest}`;
      case 'recovery': return `${names.length} STB pulih: ${shown}${rest}`;
      case 'backup': return `${names.length} STB pindah ke Wi-Fi backup: ${shown}${rest}`;
      case 'backup_back': return `${names.length} STB kembali ke jalur utama: ${shown}${rest}`;
      case 'link_change': {
        const withMode = items.slice(0, MAX_NAMES).map((i) => `${i.station} (${i.mode})`).join(', ');
        return `${names.length} STB mode jaringan berubah: ${withMode}${rest}`;
      }
    }
  }

  private singleText(i: Item): string {
    if (i.kind === 'recovery') return `STB ${i.station} pulih`;
    if (i.kind === 'backup') return `STB ${i.station} pindah ke Wi-Fi backup${i.ssid ? ` (${i.ssid})` : ''}`;
    if (i.kind === 'backup_back') return `STB ${i.station} kembali ke jalur utama`;
    if (i.kind === 'link_change') return `STB ${i.station} mode jaringan berubah: ${i.mode}`;
    return `STB ${i.station} bermasalah: ${i.status}, penyebab: ${i.cause ?? 'unknown'}`;
  }
}
