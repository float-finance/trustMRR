#!/usr/bin/env node
// Local development only: lists a few sample companies with made-up wallets and Stripe keys, so the board
// has rows. Run the server with SCAN_MODE=fake STRIPE_MODE=fake to fill them. Refuses a production database.
import crypto from 'node:crypto';
import postgres from 'postgres';
import { migrate } from './migrate.mjs';
import { seal } from '../lib/crypto.mjs';
import { newId } from '../lib/sync.mjs';

if (!process.env.DATABASE_URL) { console.error('Set DATABASE_URL'); process.exit(1); }
if (process.env.NODE_ENV === 'production' || !/localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL)) {
  console.error('seed is for a local database only'); process.exit(1);
}
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const addr = () => Array.from(crypto.randomBytes(44), (b) => B58[b % 58]).join('');

const SAMPLES = [
  ['Tidepool API', 'RPC and data API', 2, true], ['Kestrel Agents', 'AI support agents', 1, true],
  ['Mintgrid', 'Stablecoin payroll', 3, false], ['Quillstack', 'Docs hosting', 0, true],
  ['Orbweave', 'On-chain analytics', 1, true], ['Halyard Data', 'Indexing as a service', 1, false],
];

const sql = postgres(process.env.DATABASE_URL, { onnotice: () => {} });
await migrate(sql);
for (const [name, what, wallets, stripe] of SAMPLES) {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const [exists] = await sql`SELECT id FROM companies WHERE slug = ${slug}`;
  if (exists) continue;
  const id = newId('co');
  await sql`INSERT INTO companies ${sql({ id, slug, name, what, url: `${slug}.example`, owner_wallet: addr(), listed: true, show_payers: name !== 'Halyard Data' })}`;
  for (let i = 0; i < wallets; i++) await sql`INSERT INTO wallets ${sql({ id: newId('w'), company_id: id, address: addr(), proof_message: 'seed', proof_signature: 'seed' })}`;
  if (stripe) await sql`INSERT INTO stripe_connections ${sql({ company_id: id, key_enc: seal(`rk_test_seed${slug}`), key_last4: 'seed' })}`;
}
await sql.end();
console.log('seeded; start the server with SCAN_MODE=fake STRIPE_MODE=fake to fill them');
