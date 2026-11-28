import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { delimiter, join } from 'node:path';

/**
 * Helpers for test/e2e-go.test.ts: the REAL Go agent (built with -tags fakecollect) as a child
 * process, behind a TCP proxy that can cut the link and that decodes every server -> agent
 * WebSocket frame (cmd frames with their timeout_s, enrolled, close codes such as 4401).
 */

/** The Go toolchain: the repo-local .tools copy first, else `go` on PATH; null when missing. */
export function findGo(repoRoot: string): string | null {
  const exe = process.platform === 'win32' ? 'go.exe' : 'go';
  const local = join(repoRoot, '.tools', 'go-extract', 'go', 'bin', exe);
  if (existsSync(local)) return local;
  const r = spawnSync('go', ['version'], { stdio: 'ignore', timeout: 30_000 });
  return r.status === 0 ? 'go' : null;
}

/**
 * Directory of a real bash for the agent's RunShell/RunPreset (`bash -lc`). On Windows only Git
 * Bash qualifies (System32\bash.exe is WSL and would run the scripts in a different OS); null when
 * none is found (command scenarios are then skipped with an explicit message).
 */
export function findBashDir(): string | null {
  if (process.platform !== 'win32') {
    for (const d of ['/bin', '/usr/bin']) if (existsSync(join(d, 'bash'))) return d;
    return null;
  }
  const cands = [
    process.env.GIT_BASH_DIR,
    join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'bin'),
    'C:\\laragon\\bin\\git\\bin',
  ].filter((d): d is string => !!d);
  for (const d of cands) if (existsSync(join(d, 'bash.exe'))) return d;
  return null;
}

export interface ServerFrame { conn: number; opcode: number; json?: Record<string, unknown>; closeCode?: number }

/** TCP proxy agent -> server. `cut()` drops every connection and refuses new ones until `resume()`. */
export class AgentProxy {
  private srv = net.createServer((s) => this.onConn(s));
  private live = new Set<net.Socket>();
  port = 0;
  online = true;
  /** TCP connections accepted (including refused ones while cut). */
  accepted = 0;
  /** Every server -> agent frame, in order. */
  frames: ServerFrame[] = [];

  constructor(private target: () => number) {}

  async listen(): Promise<void> {
    await new Promise<void>((r) => this.srv.listen(0, '127.0.0.1', r));
    this.port = (this.srv.address() as net.AddressInfo).port;
  }

  cmds(): Record<string, unknown>[] { return this.frames.filter((f) => f.json?.t === 'cmd').map((f) => f.json!); }
  closeCodes(): number[] { return this.frames.filter((f) => f.closeCode !== undefined).map((f) => f.closeCode!); }

  cut(): void {
    this.online = false;
    for (const s of this.live) s.destroy();
  }
  resume(): void { this.online = true; }

  async close(): Promise<void> {
    this.cut();
    await new Promise<void>((r) => this.srv.close(() => r()));
  }

  private onConn(sock: net.Socket): void {
    const conn = ++this.accepted;
    if (!this.online) { sock.destroy(); return; }
    const up = net.connect(this.target(), '127.0.0.1');
    this.live.add(sock);
    this.live.add(up);
    const end = () => { sock.destroy(); up.destroy(); this.live.delete(sock); this.live.delete(up); };
    sock.on('error', end).on('close', end);
    up.on('error', end).on('close', end);
    sock.pipe(up);
    up.pipe(sock);
    let buf = Buffer.alloc(0);
    let headers = true;
    up.on('data', (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      if (headers) {
        const i = buf.indexOf('\r\n\r\n');
        if (i < 0) return;
        buf = buf.subarray(i + 4);
        headers = false;
      }
      for (;;) {
        if (buf.length < 2) return;
        const opcode = buf[0]! & 0x0f;
        let len = buf[1]! & 0x7f;
        let off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
        if (buf[1]! & 0x80) off += 4; // the server never masks; tolerated anyway
        if (buf.length < off + len) return;
        const payload = buf.subarray(off, off + len);
        buf = buf.subarray(off + len);
        const f: ServerFrame = { conn, opcode };
        if (opcode === 1) { try { f.json = JSON.parse(payload.toString()) as Record<string, unknown>; } catch { /* not JSON */ } }
        if (opcode === 8 && payload.length >= 2) f.closeCode = payload.readUInt16BE(0);
        this.frames.push(f);
      }
    });
  }
}

/** Records of the agent's disk queue ([len u32 BE][crc32 u32 BE][payload]) as parsed JSON. */
export function readQueueFile(path: string): Record<string, unknown>[] {
  if (!existsSync(path)) return [];
  const b = readFileSync(path);
  const out: Record<string, unknown>[] = [];
  for (let off = 0; off + 8 <= b.length;) {
    const n = b.readUInt32BE(off);
    if (off + 8 + n > b.length) break;
    out.push(JSON.parse(b.subarray(off + 8, off + 8 + n).toString()) as Record<string, unknown>);
    off += 8 + n;
  }
  return out;
}

export interface GoAgentOpts { bin: string; dir: string; station: string; proxy: AgentProxy; bashDir: string | null }

/** One Go agent process (restartable) with its own env file, state file, queue and events file. */
export class GoAgent {
  proc: ChildProcess | null = null;
  /** Combined stdout/stderr of every run (kept for failure messages, never printed). */
  output = '';
  readonly envFile: string;
  readonly statePath: string;
  readonly queuePath: string;
  readonly eventsFile: string;
  private exited: Promise<void> = Promise.resolve();

  constructor(private o: GoAgentOpts) {
    this.envFile = join(o.dir, `${o.station}.env`);
    this.statePath = join(o.dir, `${o.station}.state`);
    this.queuePath = join(o.dir, `${o.station}.queue`);
    this.eventsFile = join(o.dir, `${o.station}.events`);
    writeFileSync(this.eventsFile, '');
  }

  get station(): string { return this.o.station; }

  start(token: string, fake: Record<string, string> = {}): void {
    if (this.proc) throw new Error(`${this.o.station} already running`);
    writeFileSync(this.envFile, `SERVER_URL=ws://127.0.0.1:${this.o.proxy.port}/agent\nTOKEN=${token}\nSTATION=${this.o.station}\n`);
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v === undefined || k.startsWith('FAKE_') || ['TOKEN', 'SERVER_URL', 'STATION'].includes(k)) continue;
      env[k] = v;
    }
    const pathKey = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
    if (this.o.bashDir) env[pathKey] = `${this.o.bashDir}${delimiter}${env[pathKey] ?? ''}`;
    Object.assign(env, { FAKE_STDIN_STOP: '1', FAKE_EVENTS_FILE: this.eventsFile, FAKE_SAMPLE_EVERY_MS: '300', FAKE_BACKOFF_MS: '300' }, fake);
    const p = spawn(this.o.bin, ['-env', this.envFile, '-state', this.statePath, '-queue', this.queuePath], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc = p;
    p.stdout!.on('data', (d) => { this.output += d; });
    p.stderr!.on('data', (d) => { this.output += d; });
    p.stdin!.on('error', () => {});
    this.exited = new Promise<void>((r) => p.once('exit', () => { this.proc = null; r(); }));
  }

  /** Clean shutdown (stdin EOF: the fake build cancels its context; the queue is flushed), else kill. */
  async stop(ms = 20_000): Promise<void> {
    const p = this.proc;
    if (!p) return;
    p.stdin!.end();
    const t = setTimeout(() => p.kill(), ms);
    await this.exited;
    clearTimeout(t);
  }

  kill(): void { this.proc?.kill(); }

  /** Append one `journalctl -o json` entry; the fake journal feeds it to the real classifier. */
  journal(entry: Record<string, string>): void { appendFileSync(this.eventsFile, `${JSON.stringify(entry)}\n`); }
}
