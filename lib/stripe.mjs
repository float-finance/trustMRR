// Reads a company's Stripe charges with a restricted, read-only key. Never writes to Stripe.
//
// Counted: succeeded charges, in USD, minus refunds; a dispute the company lost removes the whole charge.
// A charge settled in another currency is skipped (v1 is USD only) and counted in `skipped`.
// Test-mode keys are refused unless ALLOW_STRIPE_TEST=1 (local development).

import crypto from 'node:crypto';

const API = (process.env.STRIPE_API ?? 'https://api.stripe.com').replace(/\/$/, '');
const allowTest = () => process.env.ALLOW_STRIPE_TEST === '1';

// A restricted key is rk_live_… (or rk_test_… locally). Secret keys (sk_…) can move money: refused.
export function checkKey(key) {
  if (typeof key !== 'string' || !/^rk_(live|test)_[A-Za-z0-9]{10,}$/.test(key.trim())) {
    return /^sk_/.test(key ?? '') ? 'That is a secret key. Create a restricted key with read access instead.' : 'That is not a Stripe restricted key (rk_live_…).';
  }
  if (key.startsWith('rk_test_') && !allowTest()) return 'That is a test-mode key. Use a live restricted key.';
  return null;
}

async function get(key, pathAndQuery) {
  const res = await fetch(`${API}${pathAndQuery}`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(20000) });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(j.error?.message ?? `Stripe HTTP ${res.status}`), { status: res.status });
  return j;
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

// The connected account's id, when the key may read it (a restricted key may not; that is fine).
export async function accountId(key) {
  if (process.env.STRIPE_MODE === 'fake') return 'acct_fake' + crypto.createHash('sha256').update(key).digest('hex').slice(0, 10);
  try { return (await get(key, '/v1/account')).id ?? null; } catch (e) {
    if (e.status === 401) throw new Error('Stripe did not accept that key.');
    return null;
  }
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

/** Charges created at or after sinceMs. Returns { charges, lostDisputes: Set<chargeId>, skipped }. */
export async function syncCharges(key, sinceMs) {
  if (process.env.STRIPE_MODE === 'fake') return fakeCharges(key, sinceMs);
  const charges = [];
  let skipped = 0;
  for await (const c of list(key, 'charges', { 'created[gte]': String(Math.floor(sinceMs / 1000)), 'expand[]': 'data.balance_transaction' })) {
    const row = chargeRow(c);
    if (row?.skipped) skipped++;
    else if (row) charges.push(row);
  }
  const lostDisputes = new Set();
  try {
    for await (const d of list(key, 'disputes', { 'created[gte]': String(Math.floor(sinceMs / 1000)) })) {
      if (d.status === 'lost') lostDisputes.add(typeof d.charge === 'string' ? d.charge : d.charge?.id);
    }
  } catch (e) {
    if (e.status !== 403) throw e; // a key without dispute access still works; lost disputes just aren't seen
  }
  return { charges, lostDisputes, skipped };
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
