// End to end through the HTTP API: sign in with a real ed25519 signature, create a listing, add wallets,
// connect Stripe, let the background scan run (fake chain and fake Stripe), publish, read the board.
// Needs a local Postgres: TEST_DATABASE_URL (default postgres://localhost/float_revenue_test).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import postgres from 'postgres';

const DB = process.env.TEST_DATABASE_URL ?? 'postgres://localhost/float_revenue_test';
const PORT = 4969;
const BASE = `http://localhost:${PORT}`;

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function b58(buf) {
  let n = BigInt(`0x${buf.toString('hex')}`), s = '';
  while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; }
  for (const b of buf) { if (b) break; s = `1${s}`; }
  return s;
}
function keypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(12);
  return { address: b58(raw), privateKey };
}

let server, cookie = '';
async function call(path, { method = 'GET', body, auth = true } = {}) {
  const res = await fetch(BASE + path, { method, headers: { 'content-type': 'application/json', ...(auth && cookie ? { cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const set = res.headers.get('set-cookie');
  if (set && auth) cookie = set.split(';')[0];
  return { status: res.status, body: await res.json() };
}
async function proof(kp) {
  const { body: n } = await call('/api/nonce');
  const message = [n.header, `wallet: ${kp.address}`, `nonce: ${n.nonce}`, `issued_at: ${n.issued_at}`, 'This proves you own this wallet. It moves no funds.'].join('\n');
  const signature = crypto.sign(null, Buffer.from(message), kp.privateKey).toString('base64');
  return { wallet: kp.address, kind: 'message', message, signature };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test.before(async () => {
  const sql = postgres(DB, { onnotice: () => {} });
  await sql`DROP TABLE IF EXISTS stripe_charges, stripe_connections, transfers, wallets, companies CASCADE`;
  await sql.end();
  server = spawn(process.execPath, ['server.mjs'], {
    env: { ...process.env, PORT: String(PORT), DATABASE_URL: DB, SCAN_MODE: 'fake', STRIPE_MODE: 'fake', ALLOW_STRIPE_TEST: '1', DEV_LOGIN: '', NODE_ENV: 'test' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  server.stdout.on('data', (d) => { log += d; });
  server.stderr.on('data', (d) => { log += d; });
  for (let i = 0; i < 50 && !log.includes('on http://'); i++) await sleep(100);
  if (!log.includes('on http://')) throw new Error(`server did not start:\n${log}`);
});
test.after(() => server?.kill());

test('a company goes from sign-in to the leaderboard', async () => {
  const owner = keypair(), second = keypair();

  assert.equal((await call('/api/me')).body.wallet, null);
  assert.equal((await call('/chainMRR/api/me')).body.wallet, null, 'also answers under its public path');
  assert.equal((await call('/api/company', { method: 'PUT', body: { name: 'x' } })).status, 401);
  const forged = await proof(owner);
  assert.equal((await call('/api/session', { method: 'POST', body: { ...forged, wallet: second.address } })).status, 401, 'a signature for another wallet is refused');
  const good = await proof(owner);
  const s = await call('/api/session', { method: 'POST', body: good });
  assert.equal(s.status, 200);
  const replay = await call('/api/session', { method: 'POST', body: good, auth: false });
  assert.equal(replay.status, 401, 'a used nonce cannot sign in twice');

  assert.equal((await call('/api/company/publish', { method: 'POST', body: {} })).status, 409);
  assert.equal((await call('/api/company', { method: 'PUT', body: { name: 'Acme Payments' } })).status, 400, 'email is required');
  const c = await call('/api/company', { method: 'PUT', body: { name: 'Acme Payments', email: 'Founder@Acme.com', what: 'Payroll', url: 'https://acme.com/', show_payers: true } });
  assert.equal(c.status, 200);
  assert.equal(c.body.slug, 'acme-payments');
  assert.equal(c.body.url, 'acme.com');

  assert.equal((await call('/api/company/publish', { method: 'POST', body: {} })).status, 409, 'nothing connected yet');
  // The signed-in wallet is added without signing again; any other wallet must sign.
  assert.equal((await call('/api/company/wallets', { method: 'POST', body: { wallet: owner.address } })).status, 200);
  assert.equal((await call('/api/company/wallets', { method: 'POST', body: { wallet: second.address } })).status, 401);
  assert.equal((await call('/api/company/wallets', { method: 'POST', body: await proof(second) })).status, 200);
  assert.equal((await call('/api/company/stripe', { method: 'PUT', body: { key: 'sk_live_abcdefghijklmnop' } })).status, 400, 'secret keys refused');
  assert.equal((await call('/api/company/stripe', { method: 'PUT', body: { key: 'rk_test_abcdefghijklmnop' } })).status, 200);

  let page;
  for (let i = 0; i < 60; i++) {
    page = (await call('/api/companies/acme-payments')).body;
    if (!page.scanning) break;
    await sleep(250);
  }
  assert.equal(page.scanning, false);
  assert.ok(page.onchain > 0, 'on-chain revenue counted');
  assert.ok(page.stripe > 0, 'Stripe revenue counted');
  assert.equal(Math.round((page.onchain + page.stripe) * 100), Math.round(page.revenue * 100));
  assert.ok(page.payers > 0);
  assert.equal(page.months.length, 12);
  assert.equal(page.sources.wallets.length, 2);
  assert.ok(page.payments.some((p) => p.reason === 'round-trip'), 'the fake round-trip is caught');
  assert.ok(page.payments.every((p) => p.from && p.tx), 'payers shown');

  assert.equal((await call('/api/me')).body.email, 'founder@acme.com');
  assert.ok(!JSON.stringify(page).includes('founder@'), 'email never on the public page');
  assert.equal((await call('/api/companies/acme-payments', { auth: false })).status, 404, 'not public before publishing');
  assert.equal((await call('/api/board')).body.companies.length, 0);
  assert.equal((await call('/api/company/publish', { method: 'POST', body: { listed: true } })).status, 200);
  const board = (await call('/api/board')).body.companies;
  assert.equal(board.length, 1);
  assert.equal(board[0].slug, 'acme-payments');
  assert.equal(board[0].has_stripe, true);

  await call('/api/company', { method: 'PUT', body: { name: 'Acme Payments', email: 'founder@acme.com', show_payers: false } });
  const hidden = (await call('/api/companies/acme-payments', { auth: false })).body;
  assert.ok(hidden.payments.every((p) => p.from === null && p.tx === null), 'payers hidden when the company hides them');

  // Another owner can't take a wallet that's already listed.
  const other = keypair();
  cookie = '';
  await call('/api/session', { method: 'POST', body: await proof(other) });
  await call('/api/company', { method: 'PUT', body: { name: 'Acme Payments', email: 'other@example.com' } });
  assert.equal((await call('/api/me')).body.company.slug, 'acme-payments-2');
  assert.equal((await call('/api/company/wallets', { method: 'POST', body: await proof(second) })).status, 409);

  // Pasted addresses: accepted unsigned, can't take a signed wallet, and lose to a signature.
  const add = (wallet) => call('/api/company/wallets', { method: 'POST', body: { wallet, address_only: true } });
  const treasury = keypair(), otherCookie = cookie;
  assert.equal((await add('not-an-address')).status, 400);
  assert.equal((await add('z'.repeat(44))).status, 400, 'right letters, wrong length');
  assert.equal((await add(second.address)).status, 409, 'a pasted address cannot take a signed wallet');
  const added = await add(treasury.address);
  assert.equal(added.status, 200);
  assert.equal(added.body.sources.wallets.find((w) => w.address === treasury.address).signed, false);
  assert.equal((await add(other.address)).body.sources.wallets.find((w) => w.address === other.address).signed, true, 'the signed-in wallet counts as signed');
  await call('/api/company/publish', { method: 'POST', body: { listed: true } });
  let row;
  for (let i = 0; i < 40 && !row; i++) { row = (await call('/api/board')).body.companies.find((x) => x.slug === 'acme-payments-2'); if (!row) await sleep(250); }
  assert.equal(row.unsigned, true, 'the board says so');

  const real = keypair();
  cookie = '';
  await call('/api/session', { method: 'POST', body: await proof(real) });
  await call('/api/company', { method: 'PUT', body: { name: 'Real Owner', email: 'real@example.com' } });
  assert.equal((await add(treasury.address)).status, 409, 'pasting does not move it');
  const claimed = await call('/api/company/wallets', { method: 'POST', body: await proof(treasury) });
  assert.equal(claimed.body.sources.wallets.find((w) => w.address === treasury.address).signed, true, 'signing claims it');
  const mine = keypair();
  await add(mine.address);
  const verified = await call('/api/company/wallets', { method: 'POST', body: await proof(mine) });
  assert.equal(verified.body.sources.wallets.find((w) => w.address === mine.address).signed, true, 'signing later verifies it');
  cookie = otherCookie;
  assert.ok(!(await call('/api/me')).body.company.sources.wallets.some((w) => w.address === treasury.address), 'and it leaves the other listing');
});
