import type { Database } from 'better-sqlite3';
import type { CmdResult } from '../protocol.js';

/** Output returned by the history API per stream (the full 64 KB stays in the DB). */
export const HISTORY_OUTPUT_BYTES = 16_384;

export interface CommandSummary {
  id: string; ts: number; kind: string; body: string | null; source: string | null;
  targets: string[]; done: number; failed: number;
}
export interface CommandResultRow {
  station: string; ts: number | null; exitCode: number | null; stdout: string; stderr: string;
  timedOut: boolean; error: string | null; truncated: boolean;
}
export interface CommandDetail extends CommandSummary { results: CommandResultRow[] }

function cut(s: string): { s: string; cut: boolean } {
  const b = Buffer.from(s);
  if (b.length <= HISTORY_OUTPUT_BYTES) return { s, cut: false };
  let end = HISTORY_OUTPUT_BYTES;
  while (end > 0 && (b[end]! & 0xc0) === 0x80) end--;
  return { s: b.subarray(0, end).toString(), cut: true };
}

const parseTargets = (j: string | null): string[] => {
  try { const v = JSON.parse(j ?? '[]') as unknown; return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []; } catch { return []; }
};

/**
 * Command history (spec §6.8: which STB, what, result, when). Written by the dispatcher itself,
 * so results are kept even when the HTTP stream that started the command is gone.
 */
export class CommandStore {
  constructor(private db: Database, private now: () => number = Date.now) {}

  start(c: { id: string; targets: string[]; kind: string; body: string | null; source: string }): void {
    this.db.prepare('INSERT INTO commands(id, ts, target_count, kind, body, targets_json, source) VALUES (?,?,?,?,?,?,?)')
      .run(c.id, this.now(), c.targets.length, c.kind, c.body, JSON.stringify(c.targets), c.source);
  }

  result(id: string, station: string, r: CmdResult | { error: string }): void {
    if (!this.db.open) return;
    const ins = this.db.prepare(`INSERT OR REPLACE INTO command_results(command_id, station_id, exit_code, stdout, stderr, timed_out, ts, error)
      SELECT ?, id, ?, ?, ?, ?, ?, ? FROM stations WHERE name=?`);
    if ('error' in r) ins.run(id, null, '', '', 0, this.now(), r.error, station);
    else ins.run(id, r.exit_code, r.stdout, r.stderr, r.timed_out ? 1 : 0, this.now(), null, station);
  }

  private summaries(where: string, ...args: unknown[]): CommandSummary[] {
    const rows = this.db.prepare(`SELECT c.id, c.ts, c.kind, c.body, c.source, c.targets_json t,
        (SELECT COUNT(*) FROM command_results r WHERE r.command_id=c.id) done,
        (SELECT COUNT(*) FROM command_results r WHERE r.command_id=c.id AND (r.error IS NOT NULL OR r.exit_code IS NULL OR r.exit_code<>0)) failed
      FROM commands c ${where}`)
      .all(...args) as { id: string; ts: number; kind: string; body: string | null; source: string | null; t: string | null; done: number; failed: number }[];
    return rows.map((r) => ({ id: r.id, ts: r.ts, kind: r.kind, body: r.body, source: r.source, targets: parseTargets(r.t), done: r.done, failed: r.failed }));
  }

  /** Newest first; `before` = ts cursor (exclusive). */
  list(limit: number, before: number | undefined): CommandSummary[] {
    return this.summaries('WHERE c.ts < ? ORDER BY c.ts DESC, c.rowid DESC LIMIT ?', before ?? Number.MAX_SAFE_INTEGER, limit);
  }

  get(id: string): CommandDetail | null {
    const c = this.summaries('WHERE c.id = ?', id)[0];
    if (!c) return null;
    const rows = this.db.prepare(`SELECT s.name, r.ts, r.exit_code, r.stdout, r.stderr, r.timed_out, r.error
      FROM command_results r JOIN stations s ON s.id=r.station_id WHERE r.command_id=? ORDER BY s.name`).all(id) as
      { name: string; ts: number | null; exit_code: number | null; stdout: string | null; stderr: string | null; timed_out: number; error: string | null }[];
    return {
      ...c,
      results: rows.map((r) => {
        const o = cut(r.stdout ?? ''), e = cut(r.stderr ?? '');
        return { station: r.name, ts: r.ts, exitCode: r.exit_code, stdout: o.s, stderr: e.s, timedOut: r.timed_out === 1, error: r.error, truncated: o.cut || e.cut };
      }),
    };
  }
}
