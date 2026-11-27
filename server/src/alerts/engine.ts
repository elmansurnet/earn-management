import type { Status } from '../status.js';
import type { Cause } from '../analytics/cause.js';

export interface AlertOpts {
  send: (text: string) => Promise<void>;
  windowMs: number;
  groupMin: number;
  now: () => number;
}

interface Item { station: string; kind: 'problem' | 'recovery'; status?: Status; cause?: Cause; ts: number }
interface Msg { text: string; items: Item[]; onSent?: () => void }

const SESSION_REPEAT_MS = 6 * 3_600_000;
const MAX_NAMES = 10;

export class AlertEngine {
  private state = new Map<string, Status>();
  private pending: Item[] = [];
  private sessionPending = false;
  private lastSession: number | null = null;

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
    this.pending = this.pending.filter((i) => !(i.station === station && i.kind === 'problem'));
    this.pending.push({ station, kind: 'problem', status, cause, ts: this.o.now() });
  }

  sessionExpired(): void {
    const t = this.o.now();
    if (this.sessionPending) return;
    if (this.lastSession !== null && t - this.lastSession < SESSION_REPEAT_MS) return;
    this.lastSession = t;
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
    await this.o.send(`Ringkasan harian: pendapatan hari ini ${d.earnedToday}, ${d.online} dari ${d.total} STB online.`);
  }

  private build(): Msg[] {
    const out: Msg[] = [];
    if (this.sessionPending) {
      out.push({ text: 'Sesi EarnApp kedaluwarsa, silakan login ulang.', items: [], onSent: () => { this.sessionPending = false; } });
    }
    const cutoff = this.o.now() - this.o.windowMs;
    for (const kind of ['problem', 'recovery'] as const) {
      const all = this.pending.filter((i) => i.kind === kind);
      const recent = all.filter((i) => i.ts >= cutoff);
      const grouped = recent.length >= this.o.groupMin;
      const single = grouped ? all.filter((i) => i.ts < cutoff) : all;
      if (grouped) out.push({ text: this.groupText(kind, recent), items: recent });
      for (const i of single) out.push({ text: this.singleText(i), items: [i] });
    }
    return out;
  }

  private groupText(kind: 'problem' | 'recovery', items: Item[]): string {
    const names = items.map((i) => i.station);
    const shown = names.slice(0, MAX_NAMES).join(', ');
    const rest = names.length > MAX_NAMES ? ` dan ${names.length - MAX_NAMES} lainnya` : '';
    return kind === 'problem'
      ? `${names.length} STB bermasalah: ${shown}${rest}`
      : `${names.length} STB pulih: ${shown}${rest}`;
  }

  private singleText(i: Item): string {
    if (i.kind === 'recovery') return `STB ${i.station} pulih`;
    return `STB ${i.station} bermasalah: ${i.status}, penyebab: ${i.cause ?? 'unknown'}`;
  }
}
