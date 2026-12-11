// Reads a company's Stripe charges with a restricted, read-only key. Never writes to Stripe.
//
// Counted: succeeded charges, in USD, minus refunds; a dispute the company lost removes the whole charge.
// A charge settled in another currency is skipped (v1 is USD only) and counted in `skipped`.
// Test-mode keys are refused unless ALLOW_STRIPE_TEST=1 (local development).

import crypto from 'node:crypto';

const api = () => (process.env.STRIPE_API ?? 'https://api.stripe.com').replace(/\/$/, '');
const allowTest = () => process.env.ALLOW_STRIPE_TEST === '1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A restricted key is rk_live_… (or rk_test_… locally). Secret keys (sk_…) can move money: refused.
export function checkKey(key) {
  if (typeof key !== 'string' || !/^rk_(live|test)_[A-Za-z0-9]{10,}$/.test(key.trim())) {
    return /^sk_/.test(key ?? '') ? 'That is a secret key. Create a restricted key with read access instead.' : 'That is not a Stripe restricted key (rk_live_…).';
  }
  if (key.startsWith('rk_test_') && !allowTest()) return 'That is a test-mode key. Use a live restricted key.';
  return null;
}

// GET with retries: Stripe rate limits (429) and its own errors (5xx) are retried with backoff.
// A key that lacks a permission gets 403 (some Stripe errors say 401 with "permission"): status 403 here.
async function get(key, pathAndQuery, tries = 5) {
  for (let attempt = 1; ; attempt++) {
    let res, j;
    try {
      res = await fetch(`${api()}${pathAndQuery}`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(20000) });
      j = await res.json().catch(() => ({}));
    } catch (e) {
      if (attempt >= tries) throw new Error(`Stripe did not respond (${e.message})`);
      await sleep(500 * 2 ** attempt);
      continue;
    }
    if (res.ok) return j;
    if ((res.status === 429 || res.status >= 500) && attempt < tries) {
      const wait = Number(res.headers.get('retry-after')) * 1000 || 500 * 2 ** attempt;
      await sleep(Math.min(wait, 30000));
      continue;
    }
    const msg = j.error?.message ?? `Stripe HTTP ${res.status}`;
    const status = res.status === 401 && /permission/i.test(msg) ? 403 : res.status;
    throw Object.assign(new Error(msg), { status });
  }
}

async function* list(key, resource, params) {
  let after;
  for (;;) {
    const q = new URLSearchParams({ limit: '100', ...params, ...(after ? { starting_after: after } : {}) });
    const page = await get(key, `/v1/${resource}?${q}`);
    for (const x of page.data ?? []) yield x;
    if (!page.has_more || !page.data?.length) return;
    after = page.data.at(-1).id;
  }
}

/**
 * Checks a key against Stripe before it is saved: it must be accepted and able to read charges.
 * Returns { account } (null when the key may not read the account, which is fine). Throws a message for the founder.
 */
export async function verifyKey(key) {
  if (process.env.STRIPE_MODE === 'fake') return { account: 'acct_fake' + crypto.createHash('sha256').update(key).digest('hex').slice(0, 10) };
  try {
    await get(key, '/v1/charges?limit=1');
  } catch (e) {
    if (e.status === 401) throw new Error('Stripe did not accept that key. Check you copied all of it.');
    if (e.status === 403) throw new Error('That key cannot read charges. In Stripe, give it Read access to Charges.');
    throw new Error(`Could not reach Stripe: ${e.message}`);
  }
  let account = null;
  try { account = (await get(key, '/v1/account', 2)).id ?? null; } catch { /* a restricted key often may not read the account */ }
  return { account };
}

export function chargeRow(c) {
  if (c.status !== 'succeeded' || c.paid === false) return null;
  if (!c.livemode && !allowTest()) return null;
  const bt = typeof c.balance_transaction === 'object' ? c.balance_transaction : null;
  let usd;
  if (c.currency === 'usd') usd = c.amount / 100;
  else if (bt?.currency === 'usd') usd = bt.amount / 100;
  else return { skipped: true };
  const refundedShare = c.amount ? (c.amount_refunded ?? 0) / c.amount : 0;
  return {
    id: c.id,
    created: new Date(c.created * 1000),
    customer: (typeof c.customer === 'string' ? c.customer : c.customer?.id) ?? c.billing_details?.email ?? null,
    usd,
    refunded_usd: Math.round(usd * refundedShare * 100) / 100,
    method: c.payment_method_details?.type ?? null,
    disputed_lost: false,
  };
}

/**
 * Charges created at or after sinceMs, plus older charges that were refunded since sinceMs or whose dispute
 * was lost (disputes are read back to disputesSinceMs: they can stay open for months).
 * Returns { charges, lostDisputes: Set<chargeId>, skipped, noBalance }.
 * Without Balance read access, non-USD charges can't be converted: they are skipped and noBalance is true.
 */
export async function syncCharges(key, sinceMs, disputesSinceMs = sinceMs) {
  if (process.env.STRIPE_MODE === 'fake') return fakeCharges(key, sinceMs);
  const secs = (ms) => String(Math.floor(ms / 1000));
  let expand = true, noBalance = false, skipped = 0;
  const byId = new Map();
  const take = (c) => {
    const row = chargeRow(c);
    if (row?.skipped) skipped++;
    else if (row) byId.set(row.id, row);
  };
  const readCharges = async () => {
    byId.clear(); skipped = 0;
    for await (const c of list(key, 'charges', { 'created[gte]': secs(sinceMs), ...(expand ? { 'expand[]': 'data.balance_transaction' } : {}) })) take(c);
  };
  try { await readCharges(); } catch (e) {
    if (e.status !== 403) throw e;
    expand = false; noBalance = true; // no Balance access: read charges plainly, USD ones still count
    await readCharges();
  }

  // Older charges touched since: refunds (created when they happen) and lost disputes.
  const older = new Set();
  try {
    for await (const r of list(key, 'refunds', { 'created[gte]': secs(sinceMs) })) {
      const id = typeof r.charge === 'string' ? r.charge : r.charge?.id;
      if (id && !byId.has(id)) older.add(id);
    }
  } catch (e) { if (e.status !== 403) throw e; }
  const lostDisputes = new Set();
  try {
    for await (const d of list(key, 'disputes', { 'created[gte]': secs(Math.min(disputesSinceMs, sinceMs)) })) {
      if (d.status !== 'lost') continue;
      const id = typeof d.charge === 'string' ? d.charge : d.charge?.id;
      lostDisputes.add(id);
      if (id && !byId.has(id)) older.add(id);
    }
  } catch (e) {
    if (e.status !== 403) throw e; // a key without dispute access still works; lost disputes just aren't seen
  }
  for (const id of older) {
    try { take(await get(key, `/v1/charges/${encodeURIComponent(id)}${expand ? '?expand[]=balance_transaction' : ''}`)); }
    catch (e) { if (e.status !== 404) throw e; }
  }
  return { charges: [...byId.values()], lostDisputes, skipped, noBalance };
}

// Local development: 12 months of card charges from a few hundred customers, a few refunded.
function fakeCharges(key, sinceMs) {
  let s = crypto.createHash('sha256').update(key).digest().readUInt32BE(0) || 1;
  const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
  const customers = Array.from({ length: 40 + Math.floor(rnd() * 200) }, (_, i) => `cus_fake${s % 9973}_${i}`);
  const base = 800 + rnd() * 9000, growth = 0.01 + rnd() * 0.08, now = Date.now();
  const charges = [];
  for (let m = 11; m >= 0; m--) {
    const month = base * Math.pow(1 + growth, 11 - m);
    const n = Math.max(3, Math.round(customers.length * (0.3 + rnd() * 0.3)));
    for (let k = 0; k < n; k++) {
      const usd = Math.round((month / n) * (0.5 + rnd()) * 100) / 100;
      const created = new Date(now - m * 30 * 864e5 - rnd() * 29 * 864e5);
      if (created.getTime() < sinceMs) continue;
      charges.push({ id: `ch_fake_${charges.length}_${s}`, created, customer: customers[Math.floor(rnd() * customers.length)], usd, refunded_usd: rnd() < 0.03 ? usd : 0, method: 'card', disputed_lost: false });
    }
  }
  return { charges, lostDisputes: new Set(), skipped: 0 };
}
