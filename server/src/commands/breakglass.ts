import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';

export interface PtyStream {
  write(d: Buffer): void;
  resize(cols: number, rows: number): void;
  close(): void;
  onData(cb: (d: Buffer) => void): void;
  /** Fires once when the process ends (code) or fails (error, e.g. tailscale missing). */
  onExit(cb: (code: number | null, error?: Error) => void): void;
}

const STATION_RE = /^[A-Za-z0-9._-]{1,64}$/;
type SpawnFn = (cmd: string, args: string[], opts: { stdio: 'pipe' }) => ChildProcess;

/**
 * Break-glass shell: `tailscale ssh root@<station>` on the server.
 * NOTE: this uses plain stdio pipes, not a real TTY (no job control, no resize, line-oriented
 * prompts). A real PTY would need node-pty (native dep) or wrapping in `script`; deliberately
 * not added here. The station name is validated strictly; it is passed as a single argv
 * element (no shell), so it cannot inject options or commands.
 */
export function openBreakGlass(station: string, spawnImpl: SpawnFn = nodeSpawn as SpawnFn): PtyStream {
  if (!STATION_RE.test(station)) throw new Error('invalid station name');
  const child = spawnImpl('tailscale', ['ssh', `root@${station}`], { stdio: 'pipe' });
  const exitCbs: Array<(code: number | null, error?: Error) => void> = [];
  let ended = false;
  let endArgs: [number | null, Error?] | null = null;
  const end = (code: number | null, err?: Error) => {
    if (ended) return;
    ended = true;
    endArgs = [code, err];
    for (const cb of exitCbs) (err ? cb(code, err) : cb(code));
  };
  child.on('error', (e) => end(null, e)); // e.g. ENOENT when tailscale is not installed
  child.stdin?.on('error', () => { /* EPIPE after the child exited; 'close' reports the end */ });
  child.stdout?.on('error', () => {});
  child.stderr?.on('error', () => {});
  child.on('close', (code) => end(code)); // 'close' fires after stdio is drained
  return {
    write: (d) => { if (!ended) child.stdin?.write(d); },
    resize: () => { /* no TTY: nothing to resize */ },
    close: () => { child.kill(); },
    onData: (cb) => {
      child.stdout?.on('data', (b: Buffer) => cb(Buffer.from(b)));
      child.stderr?.on('data', (b: Buffer) => cb(Buffer.from(b)));
    },
    onExit: (cb) => {
      if (endArgs) (endArgs[1] ? cb(endArgs[0], endArgs[1]) : cb(endArgs[0]));
      else exitCbs.push(cb);
    },
  };
}
