#!/usr/bin/env node
// Applies every db/*.sql file in name order. Each file is idempotent (CREATE ... IF NOT EXISTS).
//   DATABASE_URL=postgres://localhost/float_revenue npm run migrate
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';

export async function migrate(sql) {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'db');
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    await sql.unsafe(fs.readFileSync(path.join(dir, f), 'utf8'));
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  if (!process.env.DATABASE_URL) { console.error('Set DATABASE_URL'); process.exit(1); }
  const sql = postgres(process.env.DATABASE_URL, { onnotice: () => {} });
  await migrate(sql);
  await sql.end();
  console.log('migrated');
}
