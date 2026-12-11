// Reads stablecoin transfers in to and out of a company wallet from Solana.
//
// Only clear transfers are kept, so a recorded row always means "this wallet got (or sent) this much from
// (or to) that one wallet":
//  - the transaction succeeded and the mint is an allowlisted stablecoin;
//  - no known DEX or AMM program ran in it (swaps and LP moves are not payments);
//  - money in: the wallet's balance of that mint went up, exactly one other owner's went down, and the wallet
//    lost no other token in the same transaction (that would be a trade, not a payment);
//  - money out: the mirror, used only to spot round-trips.
// Anything messier is skipped, never guessed.

import crypto from 'node:crypto';

export const RPC_URL = process.env.RPC_URL || 'https://api.mainnet-beta.solana.com';
const PUBLIC_RPC = !process.env.RPC_URL;

// mint -> { symbol, decimals }. USDC and USDT on mainnet unless MINTS is set ("mint:SYMBOL:decimals,...").
export const MINTS = new Map(
  (process.env.MINTS || 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v:USDC:6,Es9vMFrzaCERmJfrF4H2FYD4KCoNkY2c3VUd5LZbP6xV:USDT:6')
    .split(',').map((s) => s.trim().split(':')).map(([mint, symbol, d]) => [mint, { symbol, decimals: Number(d) }]),
);

const DEX = new Set([
  'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4', 'JUP4Fb2cqiRUcaTHdrPC8h2gNsA2ETXiPDD33WcGuJB',
  '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8', 'CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK',
  'CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C', 'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc',
  'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo', 'Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB',
  'PhoeNiXZ8ByJGLkxNfZRnkUfjvmuYqLR89jjFHGqdXY', '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P',
  'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA', 'cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG',
]);

// Transaction versions the decoder has been checked against (same as Wallet-credit's check).
const MAX_TX_VERSION = 1;

export const isAddress =(w) => typeof w === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(w);

// ---------- decoding (pure, unit-tested) ----------

// Net change per (owner, mint) in raw units, from the transaction's token balances.
export function tokenDeltas(tx) {
  const m = new Map();
  const add = (b, sign) => {
    const owner = b.owner ?? '?';
    const key = `${owner}|${b.mint}`;
    const cur = m.get(key) ?? { owner, mint: b.mint, delta: 0n };
    cur.delta += BigInt(sign) * BigInt(b.uiTokenAmount?.amount ?? '0');
    m.set(key, cur);
  };
  for (const b of tx.meta?.preTokenBalances ?? []) add(b, -1);
  for (const b of tx.meta?.postTokenBalances ?? []) add(b, +1);
  return [...m.values()].filter((d) => d.delta !== 0n);
}

function usesDex(tx) {
  const pid = (ix) => ix.programId ?? ix.programIdIndex;
  for (const ix of tx.transaction?.message?.instructions ?? []) if (DEX.has(pid(ix))) return true;
  for (const g of tx.meta?.innerInstructions ?? []) for (const ix of g.instructions) if (DEX.has(pid(ix))) return true;
  return false;
}

// The clear stablecoin transfers in this transaction that touch `owner`: [{ direction, mint, raw, counterparty }].
export function clearTransfers(tx, owner, mints = MINTS) {
  if (!tx?.meta || tx.meta.err !== null && tx.meta.err !== undefined) return [];
  if (usesDex(tx)) return [];
  const deltas = tokenDeltas(tx);
  const out = [];
  for (const mint of mints.keys()) {
    const ofMint = deltas.filter((d) => d.mint === mint);
    const mine = ofMint.find((d) => d.owner === owner);
    if (!mine) continue;
    const others = ofMint.filter((d) => d.owner !== owner && (mine.delta > 0n ? d.delta < 0n : d.delta > 0n));
    if (others.length !== 1) continue;
    const other = others[0];
    if (mine.delta > 0n) {
      // A payment in. If the wallet also gave up some token here, it was a trade.
      if (deltas.some((d) => d.owner === owner && d.delta < 0n && d.mint !== mint)) continue;
      const raw = mine.delta < -other.delta ? mine.delta : -other.delta;
      out.push({ direction: 'in', mint, raw, counterparty: other.owner });
    } else {
      const raw = -mine.delta < other.delta ? -mine.delta : other.delta;
      out.push({ direction: 'out', mint, raw, counterparty: other.owner });
    }
  }
  return out.filter((t) => t.raw > 0n && t.counterparty !== '?');
}

export function toUsd(raw, mint, mints = MINTS) {
  const d = mints.get(mint)?.decimals ?? 6;
  return Number(raw) / 10 ** d; // stablecoins count at $1
}

// ---------- RPC ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export async function rpc(method, params, url = RPC_URL) {
  for (let attempt = 0; attempt < 7; attempt++) {
    let res, j;
    try {
      res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(20000) });
    } catch { await sleep(1000 * 2 ** attempt); continue; }
    if (res.status === 401 || res.status === 402 || res.status === 403) throw new Error(`RPC refused ${method} (HTTP ${res.status}): check RPC_URL`);
    if (res.status === 429 || res.status >= 500) { await res.body?.cancel().catch(() => {}); await sleep(1000 * 2 ** attempt); continue; }
    try { j = await res.json(); } catch { await sleep(1000 * 2 ** attempt); continue; }
    if (j.error) {
      if (/rate|limit|too many/i.test(String(j.error.message)) || [-32004, -32005, -32014, -32016].includes(j.error.code)) { await sleep(1000 * 2 ** attempt); continue; }
      throw new Error(`${method}: ${j.error.message}`);
    }
    if (PUBLIC_RPC) await sleep(150);
    return j.result;
  }
  throw new Error(`${method}: the RPC kept failing; set RPC_URL to a paid RPC`);
}

// Every token account the wallet holds for an allowlisted mint (payments land there, not on the wallet itself).
// Listed by token program and filtered here: some RPCs refuse the per-mint filter for valid mints.
const TOKEN_PROGRAMS = ['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'];
async function tokenAccounts(owner, call) {
  const out = [];
  for (const programId of TOKEN_PROGRAMS) {
    const r = await call('getTokenAccountsByOwner', [owner, { programId }, { encoding: 'jsonParsed' }]);
    for (const a of r?.value ?? []) if (MINTS.has(a.account?.data?.parsed?.info?.mint)) out.push(a.pubkey);
  }
  return out;
}

// Signatures for an address, newest first, stopping at the cursor (already read), the window start, or the cap.
async function signaturesSince(address, { until, sinceMs, max }, call) {
  const out = [];
  let before;
  for (;;) {
    const page = await call('getSignaturesForAddress', [address, { limit: 1000, ...(before ? { before } : {}), ...(until ? { until } : {}) }]);
    if (!page?.length) return { sigs: out, truncated: false };
    for (const s of page) {
      if (s.blockTime && s.blockTime * 1000 < sinceMs) return { sigs: out, truncated: false };
      if (out.length >= max) return { sigs: out, truncated: true };
      out.push(s);
    }
    if (page.length < 1000) return { sigs: out, truncated: false };
    before = page.at(-1).signature;
  }
}

/**
 * Reads new transfers for one wallet. cursors: { address: newest signature already read }.
 * Returns { transfers: [{ direction, mint, raw, usd, counterparty, signature, slot, at }], cursors, truncated }.
 */
export async function scanWallet(owner, { cursors = {}, sinceMs, maxSignatures = 20000, call = rpc } = {}) {
  if (process.env.SCAN_MODE === 'fake') return fakeScan(owner, cursors, sinceMs);
  const addresses = [owner, ...(await tokenAccounts(owner, call))];
  const next = { ...cursors };
  const seen = new Map(); // signature -> blockTime
  let truncated = false;
  for (const address of addresses) {
    const { sigs, truncated: t } = await signaturesSince(address, { until: cursors[address], sinceMs, max: maxSignatures }, call);
    truncated ||= t;
    if (sigs[0]) next[address] = sigs[0].signature;
    for (const s of sigs) if (!s.err) seen.set(s.signature, s.blockTime);
  }
  const transfers = [];
  const list = [...seen.keys()];
  let i = 0, unreadable = 0;
  const worker = async () => {
    while (i < list.length) {
      const signature = list[i++];
      let tx;
      try {
        tx = await call('getTransaction', [signature, { encoding: 'jsonParsed', maxSupportedTransactionVersion: MAX_TX_VERSION, commitment: 'finalized' }]);
      } catch (e) {
        if (/RPC refused|kept failing/.test(e.message)) throw e; // the RPC itself is down: stop, retry the scan later
        unreadable++; // one odd transaction is skipped, not the end of the scan
        continue;
      }
      if (!tx?.blockTime) continue;
      for (const t of clearTransfers(tx, owner)) {
        transfers.push({ ...t, usd: toUsd(t.raw, t.mint), signature, slot: tx.slot, at: new Date(tx.blockTime * 1000) });
      }
    }
  };
  await Promise.all(Array.from({ length: PUBLIC_RPC ? 1 : 6 }, worker));
  return { transfers, cursors: next, truncated, unreadable };
}

// ---------- fake mode (local development: SCAN_MODE=fake) ----------
// Deterministic per wallet: 12 months of payments from a few dozen payers, plus one round-trip and some dust,
// so every rule has something to act on. Runs once per wallet (a second scan finds nothing new).
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function fakeScan(owner, cursors, sinceMs) {
  if (cursors.fake) return { transfers: [], cursors, truncated: false };
  let s = crypto.createHash('sha256').update(owner).digest().readUInt32BE(0) || 1;
  const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
  const addr = () => Array.from({ length: 44 }, () => B58[Math.floor(rnd() * 58)]).join('');
  const [usdc] = MINTS.keys();
  const payers = Array.from({ length: 12 + Math.floor(rnd() * 40) }, addr);
  const base = 1500 + rnd() * 15000, growth = 0.02 + rnd() * 0.1, now = Date.now();
  const transfers = [];
  const push = (direction, usd, counterparty, at) => {
    const raw = BigInt(Math.round(usd * 1e6));
    transfers.push({ direction, mint: usdc, raw, usd: Number(raw) / 1e6, counterparty, signature: addr() + addr().slice(0, 44), slot: 300000000 + transfers.length, at: new Date(at) });
  };
  for (let m = 11; m >= 0; m--) {
    const month = base * Math.pow(1 + growth, 11 - m);
    const active = payers.filter(() => rnd() > 0.25);
    for (const p of active) push('in', (month / active.length) * (0.5 + rnd()), p, now - m * 30 * 864e5 - rnd() * 29 * 864e5);
  }
  const loop = addr();
  push('out', 4000, loop, now - 5 * 864e5);
  push('in', 4000, loop, now - 3 * 864e5);
  for (let k = 0; k < 6; k++) push('in', 0.01 + rnd() * 0.5, addr(), now - rnd() * 25 * 864e5);
  return { transfers: transfers.filter((t) => t.at.getTime() >= sinceMs), cursors: { ...cursors, fake: 'done' }, truncated: false };
}
