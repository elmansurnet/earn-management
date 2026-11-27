// Copies src/db/migrations/*.sql next to the compiled db module: <outDir>/db/migrations.
// Usage: node scripts/copy-migrations.mjs [outDir=dist]
import { cpSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const out = resolve(process.argv[2] ?? join(root, 'dist'));
const src = join(root, 'src', 'db', 'migrations');
const dest = join(out, 'db', 'migrations');
mkdirSync(dest, { recursive: true });
const files = readdirSync(src).filter((f) => f.endsWith('.sql'));
for (const f of files) cpSync(join(src, f), join(dest, f));
console.log(`copied ${files.length} migration(s) to ${dest}`);
