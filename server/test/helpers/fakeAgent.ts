import { WebSocket } from 'ws';

export interface SampleOpts {
  ts?: number; cpu_pct?: number; temp_c?: number | null; uptime_s?: number; local_ip?: string;
  public_ip?: string | null; earnapp_active?: boolean; earnapp_since_s?: number | null;
  link?: unknown;
}

/** Deterministic polling helper: real short sleeps, bounded by a monotonic clock (Date may be faked). */
export async function waitFor(fn: () => boolean | Promise<boolean>, ms = 5000, what = 'condition'): Promise<void> {
  const end = performance.now() + ms;
  while (!(await fn())) {
    if (performance.now() > end) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** A simulated STB agent speaking the agent protocol over a real WebSocket. */
export class FakeAgent {
  ws!: WebSocket;
  /** Every JSON message received from the server (cmd, pty_*). */
  received: Record<string, unknown>[] = [];
  /** When set, every received cmd is answered with this exit code. */
  autoReply: number | null = null;
  /** Default sample fields, sent on every sample() call. */
  sampleDefaults: SampleOpts = {};

  constructor(private port: number, readonly station: string, private token: string, private uuid: string | null) {}

  get cmds(): Record<string, unknown>[] { return this.received.filter((m) => m.t === 'cmd'); }

  async connect(): Promise<void> {
    this.ws = new WebSocket(`ws://127.0.0.1:${this.port}/agent`);
    this.ws.on('error', () => {});
    this.ws.on('message', (d) => {
      const m = JSON.parse(d.toString()) as Record<string, unknown>;
      if (m.t === 'enrolled') { this.token = String(m.token); return; } // per-station token from now on
      this.received.push(m);
      if (m.t === 'cmd' && this.autoReply !== null) this.replyCmd(String(m.id), this.autoReply);
    });
    await new Promise<void>((res, rej) => { this.ws.once('open', () => res()); this.ws.once('error', rej); });
    this.send({ t: 'hello', station: this.station, token: this.token, earnapp_uuid: this.uuid, agent_version: 'e2e' });
    await this.sync();
  }

  send(msg: object): void { this.ws.send(JSON.stringify(msg)); }

  sample(o: SampleOpts = {}): void {
    const s = { ...this.sampleDefaults, ...o };
    this.send({
      t: 'sample', ts: s.ts ?? Date.now(), cpu_pct: s.cpu_pct ?? 10, temp_c: s.temp_c ?? 40, uptime_s: s.uptime_s ?? 5000,
      local_ip: s.local_ip ?? '192.168.1.10', public_ip: s.public_ip ?? null,
      earnapp_active: s.earnapp_active ?? true, earnapp_since_s: s.earnapp_since_s ?? 3600,
      ...(s.link === undefined ? {} : { link: s.link }),
    });
  }

  event(kind: string, detail = '', ts = Date.now()): void { this.send({ t: 'event', ts, kind, detail }); }

  replyCmd(id: string, exit_code: number): void {
    this.send({ t: 'cmd_result', id, exit_code, stdout: exit_code === 0 ? 'ok' : '', stderr: exit_code === 0 ? '' : 'failed', timed_out: false });
  }

  /** Resolves once the server has processed everything sent so far (ping/pong is handled in frame order). */
  sync(): Promise<void> {
    return new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('sync timeout')), 3000);
      this.ws.once('pong', () => { clearTimeout(t); res(); });
      this.ws.ping();
    });
  }

  async close(): Promise<void> {
    if (this.ws.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((res) => { this.ws.once('close', () => res()); this.ws.close(); });
  }
}
