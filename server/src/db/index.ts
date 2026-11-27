import Database from 'better-sqlite3';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), 'migrations');

export function openDb(path: string): Database.Database {
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  const files = readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort();
  const current = db.pragma('user_version', { simple: true }) as number;
  files.forEach((f, i) => {
    const version = i + 1;
    if (version <= current) return;
    db.transaction(() => {
      db.exec(readFileSync(join(migrationsDir, f), 'utf8'));
      db.pragma(`user_version = ${version}`);
    })();
  });
  return db;
}
