import { randomUUID } from 'node:crypto';
import type { Cmd, CmdResult } from '../protocol.js';
import { isPreset, presetTimeoutS } from './presets.js';
import type { Audit } from '../audit.js';
import type { CommandStore } from './store.js';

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
  /** `timeoutS`: shell scripts only; a preset always uses its own PRESETS timeoutS. */
  concurrency?: number; timeoutS?: number; confirm?: number;
  /** Extra wait beyond timeoutS before giving up on a silent agent (the agent enforces timeoutS itself). */
  graceMs?: number;
  /** Audit action (and history `source`) for an accepted run: 'command' (default), 'auto_repair', 'manual_repair'. */
  auditAction?: string;
}
export interface DispatchDeps {
  send: (station: string, cmd: Cmd) => Promise<CmdResult>;
  audit: (a: Audit) => void;
  /** Command history; results are written here as they arrive, independent of the consumer. */
  store?: CommandStore;
}
export interface DispatchItem { station: string; result: CmdResult | { error: string } }
/** A started run: iterate for results in completion order; `done` settles once every target has finished. */
export interface DispatchRun extends AsyncIterable<DispatchItem> { id: string; done: Promise<void> }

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
 * are audited as 'command_rejected'; accepted ones as exactly one entry (action
 * `opts.auditAction`, default 'command') naming every target and the command id.
 * The run starts immediately and is independent of its consumer: results are persisted to
 * `deps.store` as they arrive even if nobody iterates (e.g. the HTTP client disconnected).
 */
export function dispatch(
  targets: string[], spec: DispatchSpec, opts: DispatchOpts, deps: DispatchDeps,
): DispatchRun {
  const command = spec.kind === 'preset' ? spec.name : spec.script;
  const reject = (err: Error): never => {
    deps.audit({ action: 'command_rejected', detail: { targets, count: targets.length, kind: spec.kind, command, reason: err.message } });
    throw err;
  };
  if (spec.kind !== 'preset' && spec.kind !== 'shell') reject(new Error('invalid command kind'));
  if (spec.kind === 'preset' && !isPreset(spec.name)) reject(new Error(`unknown preset: ${String(spec.name)}`));
  if (spec.kind === 'shell' && (typeof spec.script !== 'string' || !spec.script.trim())) reject(new Error('empty script'));
  if (targets.length > 1 && opts.confirm !== targets.length) reject(new ConfirmationError(targets.length));
  const id = randomUUID();
  const action = opts.auditAction ?? 'command';
  deps.audit({ action, detail: { command_id: id, targets, count: targets.length, kind: spec.kind, command } });
  deps.store?.start({ id, targets, kind: spec.kind, body: command ?? null, source: action });

  // A preset's own timeout is authoritative (the agent ignores timeout_s for presets); the
  // request-supplied value applies to shell scripts only.
  const timeoutS = spec.kind === 'preset' ? presetTimeoutS(spec.name)! : opts.timeoutS ?? DEFAULT_TIMEOUT_S;
  const concurrency = Math.max(1, opts.concurrency ?? DEFAULT_CONCURRENCY);
  const waitMs = timeoutS * 1000 + (opts.graceMs ?? DEFAULT_GRACE_MS);

  async function runOne(station: string): Promise<DispatchItem> {
    const cmd: Cmd = {
      t: 'cmd', id: randomUUID(), kind: spec.kind, timeout_s: timeoutS,
      ...(spec.kind === 'preset' ? { name: spec.name } : { script: spec.script }),
    };
    let item: DispatchItem;
    try {
      const r = await withTimeout(deps.send(station, cmd), waitMs);
      item = { station, result: { ...r, stdout: truncateOutput(r.stdout), stderr: truncateOutput(r.stderr) } };
    } catch (e) {
      item = { station, result: { error: e instanceof Error ? e.message : String(e) } };
    }
    try { deps.store?.result(id, station, item.result); } catch { /* history is best effort; the result still streams */ }
    return item;
  }

  // Background pool: results queue up for the consumer, who may also never come.
  const queue: DispatchItem[] = [];
  let wake: (() => void) | null = null;
  let finished = false;
  const done = (async () => {
    let next = 0;
    const worker = async () => {
      while (next < targets.length) {
        const item = await runOne(targets[next++]!);
        queue.push(item);
        wake?.();
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, worker));
  })().finally(() => { finished = true; wake?.(); });

  return {
    id,
    done,
    async *[Symbol.asyncIterator]() {
      for (;;) {
        if (queue.length) { yield queue.shift()!; continue; }
        if (finished) return;
        await new Promise<void>((r) => { wake = r; });
        wake = null;
      }
    },
  };
}
