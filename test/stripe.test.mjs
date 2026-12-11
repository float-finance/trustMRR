// The Stripe reader against a mock Stripe API: key checks, missing permissions, rate limits,
// and refunds / lost disputes on charges older than the sync window.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { verifyKey, syncCharges } from '../lib/stripe.mjs';

const now = Math.floor(Date.now() / 1000);
const DAY = 86400;
const charge = (id, amount, currency, daysAgo, extra = {}) => ({
  id, object: 'charge', status: 'succeeded', paid: true, livemode: true, created: now - daysAgo * DAY,
  amount, amount_refunded: 0, currency, customer: `cus_${id}`, payment_method_details: { type: 'card' },
  balance_transaction: `txn_${id}`, ...extra,
});

let mock = {};
const seen = [];
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  seen.push(`${url.pathname}${url.searchParams.has('expand[]') ? ' +expand' : ''}`);
  const key = req.headers.authorization?.replace('Bearer ', '');
  const reply = (status, body, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(body)); };
  const r = mock.handle?.(url, key);
  if (r) return reply(...r);
  reply(404, { error: { message: 'No such resource' } });
});

test.before(async () => {
  await new Promise((r) => server.listen(0, r));
  process.env.STRIPE_API = `http://localhost:${server.address().port}`;
  delete process.env.STRIPE_MODE;
  delete process.env.ALLOW_STRIPE_TEST;
});
test.after(() => server.close());

const noPermission = [403, { error: { type: 'invalid_request_error', message: 'The provided key does not have the required permissions for this endpoint.' } }];

test('a key Stripe rejects, or one that cannot read charges, is refused when pasted', async () => {
  mock.handle = (url, key) => {
    if (key === 'rk_live_bad') return [401, { error: { message: 'Invalid API Key provided' } }];
    if (key === 'rk_live_nocharges' && url.pathname === '/v1/charges') return noPermission;
    if (url.pathname === '/v1/charges') return [200, { data: [], has_more: false }];
    if (url.pathname === '/v1/account') return noPermission;
  };
  await assert.rejects(verifyKey('rk_live_bad'), /did not accept/);
  await assert.rejects(verifyKey('rk_live_nocharges'), /cannot read charges/);
  assert.deepEqual(await verifyKey('rk_live_good'), { account: null });
});

test('without Balance access, USD charges still count and non-USD ones are skipped', async () => {
  seen.length = 0;
  mock.handle = (url) => {
    if (url.pathname === '/v1/charges') {
      if (url.searchParams.has('expand[]')) return noPermission;
      return [200, { data: [charge('ch_usd', 5000, 'usd', 3), charge('ch_eur', 4000, 'eur', 4)], has_more: false }];
    }
    if (url.pathname === '/v1/refunds' || url.pathname === '/v1/disputes') return [200, { data: [], has_more: false }];
  };
  const r = await syncCharges('rk_live_x', Date.now() - 30 * DAY * 1000);
  assert.equal(r.noBalance, true);
  assert.deepEqual(r.charges.map((c) => [c.id, c.usd]), [['ch_usd', 50]]);
  assert.equal(r.skipped, 1);
  assert.deepEqual(seen.slice(0, 2), ['/v1/charges +expand', '/v1/charges']);
});

test('with Balance access, a non-USD charge counts at its USD settlement', async () => {
  mock.handle = (url) => {
    if (url.pathname === '/v1/charges') return [200, { data: [charge('ch_eur', 4000, 'eur', 4, { balance_transaction: { currency: 'usd', amount: 4300 } })], has_more: false }];
    if (url.pathname === '/v1/refunds' || url.pathname === '/v1/disputes') return [200, { data: [], has_more: false }];
  };
  const r = await syncCharges('rk_live_x', Date.now() - 30 * DAY * 1000);
  assert.equal(r.noBalance, false);
  assert.deepEqual(r.charges.map((c) => [c.id, c.usd]), [['ch_eur', 43]]);
});

test('a rate limit is waited out, not a failed sync', async () => {
  let hits = 0;
  mock.handle = (url) => {
    if (url.pathname === '/v1/charges' && hits++ === 0) return [429, { error: { message: 'Too many requests' } }, { 'retry-after': '1' }];
    if (url.pathname === '/v1/charges') return [200, { data: [charge('ch_1', 1000, 'usd', 1)], has_more: false }];
    if (url.pathname === '/v1/refunds' || url.pathname === '/v1/disputes') return [200, { data: [], has_more: false }];
  };
  const r = await syncCharges('rk_live_x', Date.now() - 30 * DAY * 1000);
  assert.equal(r.charges.length, 1);
  assert.equal(hits, 2);
});

test('refunds and lost disputes on charges older than the window are picked up', async () => {
  const old = charge('ch_old', 10000, 'usd', 200, { amount_refunded: 10000 });
  const disputed = charge('ch_disputed', 7000, 'usd', 150);
  mock.handle = (url) => {
    if (url.pathname === '/v1/charges') return [200, { data: [charge('ch_new', 2000, 'usd', 5)], has_more: false }];
    if (url.pathname === '/v1/refunds') return [200, { data: [{ id: 're_1', charge: 'ch_old', created: now - 2 * DAY }], has_more: false }];
    if (url.pathname === '/v1/disputes') return [200, { data: [{ id: 'dp_1', charge: 'ch_disputed', status: 'lost' }, { id: 'dp_2', charge: 'ch_new', status: 'won' }], has_more: false }];
    if (url.pathname === '/v1/charges/ch_old') return [200, old];
    if (url.pathname === '/v1/charges/ch_disputed') return [200, disputed];
  };
  const r = await syncCharges('rk_live_x', Date.now() - 60 * DAY * 1000, Date.now() - 400 * DAY * 1000);
  const byId = Object.fromEntries(r.charges.map((c) => [c.id, c]));
  assert.equal(byId.ch_old.refunded_usd, 100);
  assert.ok(byId.ch_disputed);
  assert.deepEqual([...r.lostDisputes], ['ch_disputed']);
});
