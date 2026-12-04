#!/usr/bin/env node
// Applies db/migrations/*.sql in order, each once (tracked in sv2_migrations).
import fs from 'node:fs';
import path from 'node:path';
import { sql, closeDb, ROOT } from '../lib/db.mjs';

await sql`CREATE TABLE IF NOT EXISTS sv2_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`;
const dir = path.join(ROOT, 'db/migrations');
const done = new Set((await sql`SELECT name FROM sv2_migrations`).map(r => r.name));
for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.sql')).sort()) {
  if (done.has(f)) continue;
  await sql.begin(async tx => {
    await tx.unsafe(fs.readFileSync(path.join(dir, f), 'utf8'));
    await tx`INSERT INTO sv2_migrations (name) VALUES (${f})`;
  });
  console.log('applied', f);
}
await closeDb();
