// What counts as revenue, and the numbers on a company's page. Pure functions: the database rows go in,
// the page's numbers come out, so a rule change applies to every company at once with no rescan.
//
// Rules (from the v1 spec; Float does not judge where outside money comes from):
//  - own_wallet: money in from another wallet this company has verified is an internal move.
//  - round_trip: money in from a wallet this company paid in the 7 days before is the same money coming back.
//  - under_1: transfers under $1 don't count, so dust doesn't inflate the payer count.
//  - in_stripe: a Stripe crypto payment that also landed in a connected wallet is counted once, as Stripe.
// Stripe: succeeded charges in USD, minus refunds; a lost dispute removes the charge.

const DAY = 864e5;
export const WINDOW_DAYS = 30;
const ROUND_TRIP_DAYS = 7;
const MIN_USD = 1;

export function classify({ ownWallets, transfersIn, transfersOut, charges }) {
  const outsBy = new Map();
  for (const o of transfersOut) {
    const list = outsBy.get(o.counterparty) ?? [];
    list.push(o.at.getTime());
    outsBy.set(o.counterparty, list);
  }
  const cryptoCharges = charges.filter((c) => c.method === 'crypto').map((c) => ({ ...c, used: false }));
  return transfersIn.map((t) => {
    const at = t.at.getTime();
    let reason = null;
    if (ownWallets.has(t.counterparty)) reason = 'own_wallet';
    else if (t.usd < MIN_USD) reason = 'under_1';
    else if ((outsBy.get(t.counterparty) ?? []).some((o) => o <= at && at - o <= ROUND_TRIP_DAYS * DAY)) reason = 'round_trip';
    else {
      const match = cryptoCharges.find((c) => !c.used && Math.abs(c.usd - t.usd) <= Math.max(0.01, c.usd * 0.01) && Math.abs(c.created.getTime() - at) <= 2 * DAY);
      if (match) { match.used = true; reason = 'in_stripe'; }
    }
    return { ...t, counted: reason === null, reason };
  });
}

export const REASONS = { own_wallet: 'own wallet', round_trip: 'round-trip', under_1: 'under $1', in_stripe: 'counted in Stripe' };

const net = (c) => (c.disputed_lost ? 0 : Math.max(0, c.usd - c.refunded_usd));

// Every counted dollar as { payer, usd, at, source }.
function entries(classified, charges) {
  const out = [];
  for (const t of classified) if (t.counted) out.push({ payer: `w:${t.counterparty}`, usd: t.usd, at: t.at.getTime(), source: 'onchain' });
  for (const c of charges) {
    const v = net(c);
    if (v > 0) out.push({ payer: `s:${c.customer ?? c.id}`, usd: v, at: c.created.getTime(), source: 'stripe' });
  }
  return out;
}

const round = (v) => Math.round(v * 100) / 100;

/** The page's numbers. now: ms. Returns totals for the last 30 days, the 30 before, and 12 calendar months. */
export function companyMetrics({ ownWallets, transfersIn, transfersOut, charges, now = Date.now() }) {
  const classified = classify({ ownWallets, transfersIn, transfersOut, charges });
  const all = entries(classified, charges);
  const win = (k) => all.filter((e) => e.at > now - (k + 1) * WINDOW_DAYS * DAY && e.at <= now - k * WINDOW_DAYS * DAY);
  const w0 = win(0), w1 = win(1), w2 = win(2);
  const sum = (xs, src) => round(xs.filter((e) => !src || e.source === src).reduce((s, e) => s + e.usd, 0));

  const byPayer = new Map();
  for (const e of w0) byPayer.set(e.payer, (byPayer.get(e.payer) ?? 0) + e.usd);
  const revenue = sum(w0);
  const top = byPayer.size ? Math.max(...byPayer.values()) : 0;
  const p1 = new Set(w1.map((e) => e.payer)), p2 = new Set(w2.map((e) => e.payer));
  const recurring = round([...byPayer].filter(([p]) => p1.has(p) && p2.has(p)).reduce((s, [, v]) => s + v, 0));

  const d = new Date(now);
  const months = Array.from({ length: 12 }, (_, i) => {
    const start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 11 + i, 1);
    const end = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 10 + i, 1);
    const inMonth = all.filter((e) => e.at >= start && e.at < end);
    return { month: new Date(start).toISOString().slice(0, 7), onchain: sum(inMonth, 'onchain'), stripe: sum(inMonth, 'stripe') };
  });

  return {
    revenue,
    onchain: sum(w0, 'onchain'),
    stripe: sum(w0, 'stripe'),
    previous: sum(w1),
    recurring,
    payers: byPayer.size,
    top_payer_share: revenue ? Math.round((top / revenue) * 1000) / 1000 : 0,
    months,
    classified,
  };
}
