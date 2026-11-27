import { randomUUID } from 'node:crypto';
import type { Cmd, CmdResult } from '../protocol.js';
import { isPreset } from './presets.js';
import type { Audit } from '../audit.js';

export const MAX_OUTPUT_BYTES = 65536;
const DEFAULT_CONCURRENCY = 10;
const DEFAULT_TIMEOUT_S = 30;
const DEFAULT_GRACE_MS = 2000;

export class ConfirmationError extends Error {
  constructor(public readonly expected: number) {
    super(`confirmation required: type the target count (${expected})`);
    this.name = 'ConfirmationError';
  }
}

export interface DispatchSpec { kind: 'preset' | 'shell'; name?: string; script?: string }
export interface DispatchOpts {
  concurrency?: number; timeoutS?: number; confirm?: number;
  /** Extra wait beyond timeoutS before giving up on a silent agent (the agent enforces timeoutS itself). */
  graceMs?: number;
}
export interface DispatchDeps {
  send: (station: string, cmd: Cmd) => Promise<CmdResult>;
  audit: (a: Audit) => void;
}
export interface DispatchItem { station: string; result: CmdResult | { error: string } }

/** Truncate to at most MAX_OUTPUT_BYTES total (no marker), never splitting a UTF-8 sequence. */
export function truncateOutput(s: string): string {
  const buf = Buffer.from(s);
  if (buf.length <= MAX_OUTPUT_BYTES) return s;
  let end = MAX_OUTPUT_BYTES;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--; // back up to a character boundary
  return buf.subarray(0, end).toString();
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

/**
 * Validation, confirmation and auditing happen eagerly (the call itself throws), so the
 * HTTP layer can map ConfirmationError to 409 before streaming anything. Rejected attempts
 * are audited as 'command_rejected'; accepted ones as exactly one 'command' entry.
 */
export function dispatch(
  targets: string[], spec: DispatchSpec, opts: DispatchOpts, deps: DispatchDeps,
): AsyncIterable<DispatchItem> {
  const command = spec.kind === 'preset' ? spec.name : spec.script;
  const reject = (err: Error): never => {
    deps.audit({ action: 'command_rejected', detail: { targets: targets.length, kind: spec.kind, command, reason: err.message } });
    throw err;
  };
  if (spec.kind !== 'preset' && spec.kind !== 'shell') reject(new Error('invalid command kind'));
  if (spec.kind === 'preset' && !isPreset(spec.name)) reject(new Error(`unknown preset: ${String(spec.name)}`));
  if (spec.kind === 'shell' && (typeof spec.script !== 'string' || !spec.script.trim())) reject(new Error('empty script'));
  if (targets.length > 1 && opts.confirm !== targets.length) reject(new ConfirmationError(targets.length));
  deps.audit({ action: 'command', detail: { targets: targets.length, kind: spec.kind, command } });

  const timeoutS = opts.timeoutS ?? DEFAULT_TIMEOUT_S;
  const concurrency = Math.max(1, opts.concurrency ?? DEFAULT_CONCURRENCY);
  const waitMs = timeoutS * 1000 + (opts.graceMs ?? DEFAULT_GRACE_MS);

  async function runOne(station: string): Promise<DispatchItem> {
    const cmd: Cmd = {
      t: 'cmd', id: randomUUID(), kind: spec.kind, timeout_s: timeoutS,
      ...(spec.kind === 'preset' ? { name: spec.name } : { script: spec.script }),
    };
    try {
      const r = await withTimeout(deps.send(station, cmd), waitMs);
      return { station, result: { ...r, stdout: truncateOutput(r.stdout), stderr: truncateOutput(r.stderr) } };
    } catch (e) {
      return { station, result: { error: e instanceof Error ? e.message : String(e) } };
    }
  }

  return (async function* () {
    let next = 0;
    const running = new Map<number, Promise<[number, DispatchItem]>>();
    const launch = () => {
      const i = next++;
      running.set(i, runOne(targets[i]!).then((r) => [i, r]));
    };
    while (next < targets.length && running.size < concurrency) launch();
    while (running.size > 0) {
      const [i, item] = await Promise.race(running.values());
      running.delete(i);
      if (next < targets.length) launch();
      yield item;
    }
  })();
}
