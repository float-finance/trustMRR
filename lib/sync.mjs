// Background work: scan wallets, sync Stripe, and load a company's numbers from the database.
import crypto from 'node:crypto';
import { scanWallet } from './solana.mjs';
import { syncCharges } from './stripe.mjs';
import { open } from './crypto.mjs';
import { companyMetrics } from './metrics.mjs';

const DAY = 864e5;
export const LOOKBACK_DAYS = 400; // 12 months on the chart, plus the windows before it
const RESYNC_HOURS = Number(process.env.RESYNC_HOURS ?? 24);
const RETRY_MINUTES = Number(process.env.RETRY_MINUTES ?? 30);

export const newId = (p) => `${p}_${crypto.randomBytes(9).toString('base64url')}`;

export async function scanOne(sql, walletId, log = console) {
  const [w] = await sql`UPDATE wallets SET scan_status = 'running' WHERE id = ${walletId} AND scan_status <> 'running' RETURNING *`;
  if (!w) return;
  try {
    const { transfers, cursors, truncated } = await scanWallet(w.address, { cursors: w.cursors, sinceMs: Date.now() - LOOKBACK_DAYS * DAY });
    await sql.begin(async (tx) => {
      for (const t of transfers) {
        await tx`INSERT INTO transfers ${tx({ company_id: w.company_id, wallet_id: w.id, direction: t.direction, tx_signature: t.signature, slot: t.slot, at: t.at, mint: t.mint, amount_raw: t.raw.toString(), usd: t.usd, counterparty: t.counterparty })}
          ON CONFLICT DO NOTHING`;
      }
      await tx`UPDATE wallets SET scan_status = 'done', scan_error = NULL, cursors = ${tx.json(cursors)}, truncated = ${w.truncated || truncated}, last_scanned_at = now() WHERE id = ${w.id}`;
    });
    log.info?.(`scanned ${w.address.slice(0, 6)}…: ${transfers.length} transfers`);
  } catch (e) {
    await sql`UPDATE wallets SET scan_status = 'failed', scan_error = ${String(e.message).slice(0, 300)}, last_scanned_at = now() WHERE id = ${w.id}`;
    log.warn?.(`scan of ${w.address.slice(0, 6)}… failed: ${e.message}`);
  }
}

export async function syncStripeOne(sql, companyId, log = console) {
  const [c] = await sql`UPDATE stripe_connections SET sync_status = 'running' WHERE company_id = ${companyId} AND sync_status <> 'running' RETURNING *`;
  if (!c) return;
  try {
    // Re-read the last 60 days every time, plus older charges refunded or lost in a dispute since.
    const since = c.synced_through ? Math.min(c.synced_through.getTime() - 60 * DAY, Date.now()) : Date.now() - LOOKBACK_DAYS * DAY;
    const started = new Date();
    const { charges, lostDisputes } = await syncCharges(open(c.key_enc), since, Date.now() - LOOKBACK_DAYS * DAY);
    await sql.begin(async (tx) => {
      for (const ch of charges) {
        const row = { ...ch, company_id: companyId, disputed_lost: lostDisputes.has(ch.id) };
        await tx`INSERT INTO stripe_charges ${tx(row)}
          ON CONFLICT (id) DO UPDATE SET usd = EXCLUDED.usd, refunded_usd = EXCLUDED.refunded_usd, disputed_lost = EXCLUDED.disputed_lost, customer = EXCLUDED.customer`;
      }
      await tx`UPDATE stripe_connections SET sync_status = 'done', sync_error = NULL, synced_through = ${started}, last_synced_at = now() WHERE company_id = ${companyId}`;
    });
    log.info?.(`stripe ${companyId}: ${charges.length} charges`);
  } catch (e) {
    await sql`UPDATE stripe_connections SET sync_status = 'failed', sync_error = ${String(e.message).slice(0, 300)}, last_synced_at = now() WHERE company_id = ${companyId}`;
    log.warn?.(`stripe sync ${companyId} failed: ${e.message}`);
  }
}

// One pass of due work: new or stale wallets and Stripe accounts, oldest first, one at a time.
export async function tick(sql, log = console) {
  const wallets = await sql`SELECT id FROM wallets
    WHERE scan_status = 'pending'
       OR (scan_status = 'done' AND last_scanned_at < now() - make_interval(hours => ${RESYNC_HOURS}))
       OR (scan_status = 'failed' AND last_scanned_at < now() - make_interval(mins => ${RETRY_MINUTES}))
       OR (scan_status = 'running' AND last_scanned_at IS NOT NULL AND last_scanned_at < now() - interval '2 hours')
    ORDER BY last_scanned_at NULLS FIRST LIMIT 5`;
  for (const w of wallets) {
    await sql`UPDATE wallets SET scan_status = 'pending' WHERE id = ${w.id} AND scan_status = 'running'`;
    await scanOne(sql, w.id, log);
  }
  const stripes = await sql`SELECT company_id FROM stripe_connections
    WHERE sync_status = 'pending'
       OR (sync_status = 'done' AND last_synced_at < now() - make_interval(hours => ${RESYNC_HOURS}))
       OR (sync_status = 'failed' AND last_synced_at < now() - make_interval(mins => ${RETRY_MINUTES}))
    ORDER BY last_synced_at NULLS FIRST LIMIT 5`;
  for (const s of stripes) await syncStripeOne(sql, s.company_id, log);
  return wallets.length + stripes.length;
}

// Everything a company page needs, from the stored facts.
export async function loadCompany(sql, company, now = Date.now()) {
  const wallets = await sql`SELECT id, address, proof_signature IS NOT NULL AS signed, scan_status, scan_error, truncated, last_scanned_at FROM wallets WHERE company_id = ${company.id} ORDER BY verified_at`;
  const [stripe] = await sql`SELECT account_id, key_last4, sync_status, sync_error, last_synced_at FROM stripe_connections WHERE company_id = ${company.id}`;
  const since = new Date(now - LOOKBACK_DAYS * DAY);
  const rows = await sql`SELECT direction, tx_signature, at, usd::float8 AS usd, counterparty FROM transfers WHERE company_id = ${company.id} AND at >= ${since} ORDER BY at`;
  const charges = await sql`SELECT id, created, customer, usd::float8 AS usd, refunded_usd::float8 AS refunded_usd, method, disputed_lost FROM stripe_charges WHERE company_id = ${company.id} AND created >= ${since}`;
  const m = companyMetrics({
    ownWallets: new Set(wallets.map((w) => w.address)),
    transfersIn: rows.filter((r) => r.direction === 'in'),
    transfersOut: rows.filter((r) => r.direction === 'out'),
    charges,
    now,
  });
  const scanning = wallets.some((w) => w.scan_status === 'pending' || w.scan_status === 'running' || !w.last_scanned_at)
    || (stripe && (stripe.sync_status === 'pending' || stripe.sync_status === 'running'));
  return { wallets, stripe: stripe ?? null, metrics: m, scanning };
}
