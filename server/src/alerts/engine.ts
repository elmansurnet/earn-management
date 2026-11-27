import type { Status } from '../status.js';
import type { Cause } from '../analytics/cause.js';

export interface AlertOpts {
  send: (text: string) => Promise<void>;
  windowMs: number;
  groupMin: number;
  now: () => number;
}

type Kind = 'problem' | 'recovery' | 'backup' | 'backup_back';
interface Item { station: string; kind: Kind; status?: Status; cause?: Cause; ssid?: string | null; ts: number }
interface Msg { text: string; items: Item[]; onSent?: () => void }

const SESSION_REPEAT_MS = 6 * 3_600_000;
const MAX_NAMES = 10;

export class AlertEngine {
  private state = new Map<string, Status>();
  private pending: Item[] = [];
  private sessionPending = false;
  private lastSession: number | null = null;
  private summaries: string[] = [];
  private linkState = new Set<string>();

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
   * Backup Wi-Fi notices (informational): entering `backup_wifi` is reported once (deduped), leaving
   * it reports the return to the main path. Same debounce/grouping as problems; a return before the
   * switch was sent cancels both silently. Any mode other than backup_wifi counts as "back".
   */
  reportLink(station: string, mode: string, ssid?: string | null): void {
    if (mode === 'backup_wifi') {
      if (this.linkState.has(station)) return;
      this.linkState.add(station);
      this.pending = this.pending.filter((i) => !(i.station === station && (i.kind === 'backup' || i.kind === 'backup_back')));
      this.pending.push({ station, kind: 'backup', ssid, ts: this.o.now() });
      return;
    }
    if (!this.linkState.delete(station)) return;
    const unsent = this.pending.findIndex((i) => i.station === station && i.kind === 'backup');
    if (unsent >= 0) { this.pending.splice(unsent, 1); return; }
    this.pending.push({ station, kind: 'backup_back', ts: this.o.now() });
  }

  sessionExpired(): void {
    const t = this.o.now();
    if (this.sessionPending) return;
    if (this.lastSession !== null && t - this.lastSession < SESSION_REPEAT_MS) return;
    this.sessionPending = true;
  }

  async flush(): Promise<void> {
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

  async dailySummary(d: { earnedToday: number; online: number; total: number }): Promise<void> {
    this.summaries.push(`Ringkasan harian: pendapatan hari ini ${d.earnedToday}, ${d.online} dari ${d.total} STB online.`);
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
    for (const kind of ['problem', 'recovery', 'backup', 'backup_back'] as const) {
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
    }
  }

  private singleText(i: Item): string {
    if (i.kind === 'recovery') return `STB ${i.station} pulih`;
    if (i.kind === 'backup') return `STB ${i.station} pindah ke Wi-Fi backup${i.ssid ? ` (${i.ssid})` : ''}`;
    if (i.kind === 'backup_back') return `STB ${i.station} kembali ke jalur utama`;
    return `STB ${i.station} bermasalah: ${i.status}, penyebab: ${i.cause ?? 'unknown'}`;
  }
}
