import test from 'node:test';
import assert from 'node:assert/strict';
import { clearTransfers } from '../lib/solana.mjs';
import { classify, companyMetrics } from '../lib/metrics.mjs';
import { checkKey, chargeRow } from '../lib/stripe.mjs';
import { seal, open } from '../lib/crypto.mjs';

const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const SOLMINT = 'So11111111111111111111111111111111111111112';
const ME = 'Me1111111111111111111111111111111111111111';
const A = 'Aa1111111111111111111111111111111111111111';
const B = 'Bb1111111111111111111111111111111111111111';
const bal = (i, owner, mint, amount) => ({ accountIndex: i, owner, mint, uiTokenAmount: { amount: String(amount) } });
const tx = ({ pre, post, programs = ['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'], err = null }) => ({
  meta: { err, preTokenBalances: pre, postTokenBalances: post, innerInstructions: [] },
  transaction: { message: { instructions: programs.map((programId) => ({ programId })) } },
});

test('a plain USDC payment in is one clear transfer from the payer', () => {
  const t = tx({ pre: [bal(1, A, USDC, 50_000_000), bal(2, ME, USDC, 0)], post: [bal(1, A, USDC, 0), bal(2, ME, USDC, 50_000_000)] });
  assert.deepEqual(clearTransfers(t, ME), [{ direction: 'in', mint: USDC, raw: 50_000_000n, counterparty: A }]);
});

test('a payment out is recorded as out', () => {
  const t = tx({ pre: [bal(1, ME, USDC, 9_000_000), bal(2, B, USDC, 0)], post: [bal(1, ME, USDC, 0), bal(2, B, USDC, 9_000_000)] });
  assert.deepEqual(clearTransfers(t, ME), [{ direction: 'out', mint: USDC, raw: 9_000_000n, counterparty: B }]);
});

test('failed transactions, swaps and multi-sender payments are skipped', () => {
  const pay = { pre: [bal(1, A, USDC, 5), bal(2, ME, USDC, 0)], post: [bal(1, A, USDC, 0), bal(2, ME, USDC, 5)] };
  assert.deepEqual(clearTransfers(tx({ ...pay, err: { InstructionError: [0, 'x'] } }), ME), []);
  assert.deepEqual(clearTransfers(tx({ ...pay, programs: ['JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4'] }), ME), []);
  const two = tx({ pre: [bal(1, A, USDC, 5), bal(3, B, USDC, 5), bal(2, ME, USDC, 0)], post: [bal(1, A, USDC, 0), bal(3, B, USDC, 0), bal(2, ME, USDC, 10)] });
  assert.deepEqual(clearTransfers(two, ME), []);
});

test('USDC in while giving up another token is a trade, not a payment', () => {
  const t = tx({ pre: [bal(1, A, USDC, 5), bal(2, ME, USDC, 0), bal(4, ME, SOLMINT, 100)], post: [bal(1, A, USDC, 0), bal(2, ME, USDC, 5), bal(4, ME, SOLMINT, 0)] });
  assert.deepEqual(clearTransfers(t, ME), []);
});

const day = 864e5, now = Date.UTC(2026, 11, 10);
const inT = (usd, counterparty, daysAgo, sig = `s${usd}${counterparty}${daysAgo}`) => ({ usd, counterparty, at: new Date(now - daysAgo * day), tx_signature: sig });

test('own wallets, round-trips, dust and Stripe crypto duplicates are not counted', () => {
  const r = classify({
    ownWallets: new Set([ME, 'Other']),
    transfersIn: [inT(100, A, 2), inT(500, 'Other', 3), inT(400, B, 1), inT(0.3, 'Dust', 4), inT(250, 'C', 5)],
    transfersOut: [{ counterparty: B, at: new Date(now - 4 * day) }],
    charges: [{ id: 'ch1', method: 'crypto', usd: 250, created: new Date(now - 5 * day) }],
  });
  assert.deepEqual(r.map((x) => x.reason), [null, 'own_wallet', 'round_trip', 'under_1', 'in_stripe']);
});

test('a payment back from a wallet paid more than 7 days earlier counts', () => {
  const r = classify({ ownWallets: new Set(), transfersIn: [inT(400, B, 1)], transfersOut: [{ counterparty: B, at: new Date(now - 9 * day) }], charges: [] });
  assert.equal(r[0].counted, true);
});

test('metrics: 30-day revenue, payers, top share, recurring and MoM', () => {
  const charges = [
    { id: 'c1', customer: 'cus_1', usd: 100, refunded_usd: 20, method: 'card', disputed_lost: false, created: new Date(now - 3 * day) },
    { id: 'c2', customer: 'cus_2', usd: 50, refunded_usd: 0, method: 'card', disputed_lost: true, created: new Date(now - 3 * day) },
  ];
  const transfersIn = [inT(200, A, 1), inT(100, A, 40), inT(100, A, 70), inT(120, B, 10), inT(60, B, 45)];
  const m = companyMetrics({ ownWallets: new Set([ME]), transfersIn, transfersOut: [], charges, now });
  assert.equal(m.onchain, 320);
  assert.equal(m.stripe, 80); // refund taken off, lost dispute removed
  assert.equal(m.revenue, 400);
  assert.equal(m.previous, 160);
  assert.equal(m.payers, 3);
  assert.equal(m.top_payer_share, 0.5);
  assert.equal(m.recurring, 200); // only A paid in each of the three windows
  assert.equal(m.months.length, 12);
  assert.equal(m.months.at(-1).month, '2026-12');
});

test('Stripe: only restricted keys; test keys only when allowed', () => {
  assert.match(checkKey('sk_live_abcdefghijklmn'), /secret key/);
  assert.match(checkKey('nope'), /not a Stripe restricted key/);
  assert.equal(checkKey('rk_live_abcdefghijklmn'), null);
  delete process.env.ALLOW_STRIPE_TEST;
  assert.match(checkKey('rk_test_abcdefghijklmn'), /test-mode/);
});

test('Stripe charges: USD, refunds, non-USD settlement skipped, failed ignored', () => {
  const base = { id: 'ch_1', status: 'succeeded', paid: true, livemode: true, created: 1_800_000_000, customer: 'cus_9', amount: 10_000, amount_refunded: 2_500, currency: 'usd', payment_method_details: { type: 'card' } };
  assert.deepEqual(chargeRow(base), { id: 'ch_1', created: new Date(1_800_000_000_000), customer: 'cus_9', usd: 100, refunded_usd: 25, method: 'card', disputed_lost: false });
  assert.equal(chargeRow({ ...base, currency: 'eur', amount_refunded: 0, balance_transaction: { currency: 'usd', amount: 10_800 } }).usd, 108);
  assert.deepEqual(chargeRow({ ...base, currency: 'eur', balance_transaction: { currency: 'eur', amount: 10_000 } }), { skipped: true });
  assert.equal(chargeRow({ ...base, status: 'failed' }), null);
  assert.equal(chargeRow({ ...base, livemode: false }), null);
});

test('Stripe keys round-trip through encryption', () => {
  const s = seal('rk_live_secret123');
  assert.notEqual(s.includes('secret123'), true);
  assert.equal(open(s), 'rk_live_secret123');
});
