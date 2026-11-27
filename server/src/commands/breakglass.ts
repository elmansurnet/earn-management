import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';

export interface PtyStream {
  write(d: Buffer): void;
  resize(cols: number, rows: number): void;
  close(): void;
  onData(cb: (d: Buffer) => void): void;
  onExit(cb: (code: number | null) => void): void;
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
  return {
    write: (d) => { child.stdin?.write(d); },
    resize: () => { /* no TTY: nothing to resize */ },
    close: () => { child.kill(); },
    onData: (cb) => {
      child.stdout?.on('data', (b: Buffer) => cb(Buffer.from(b)));
      child.stderr?.on('data', (b: Buffer) => cb(Buffer.from(b)));
    },
    onExit: (cb) => { child.on('exit', (code) => cb(code)); },
  };
}
