import type { Database } from 'better-sqlite3';

export interface Audit { action: string; detail: unknown }

/** Append one row to the audit table. Callers must not put secrets in `detail`. */
export function writeAudit(db: Database, a: Audit): void {
  if (!db.open) return; // late close handlers during shutdown must not throw
  db.prepare('INSERT INTO audit(ts, action, detail_json) VALUES (?,?,?)')
    .run(Date.now(), a.action, JSON.stringify(a.detail ?? null));
}
