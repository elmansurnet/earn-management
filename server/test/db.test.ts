import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db/index.js';

describe('openDb', () => {
  it('creates all tables', () => {
    const db = openDb(':memory:');
    const names = (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((r) => r.name);
    for (const t of ['stations','samples','events','ip_history','earn_snapshots','outages','commands','command_results','audit','settings'])
      expect(names).toContain(t);
    db.close();
  });
  it('uses WAL on file db', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ea-'));
    const db = openDb(join(dir, 't.db'));
    expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  it('enforces unique station name', () => {
    const db = openDb(':memory:');
    const ins = db.prepare("INSERT INTO stations(name, token_hash) VALUES ('a','h')");
    ins.run();
    expect(() => ins.run()).toThrow(/UNIQUE/);
    db.close();
  });
});
