#!/usr/bin/env node
// ChainMRR (by Float): serves the page (dist/) and the API, and runs wallet scans and Stripe syncs.
//
//   DATABASE_URL=postgres://localhost/float_revenue node server.mjs   -> http://localhost:4960
//
// API (JSON). "Owner" routes need the session cookie set by POST /api/session.
//   GET    /api/nonce                         -> { nonce, issued_at }
//   POST   /api/session { wallet, kind, message, signature }   Sign In With Solana; the wallet owns its listing
//   POST   /api/logout
//   GET    /api/me                            -> { wallet, email, company | null }        (owner view)
//   PUT    /api/company { name, email, url, what, show_payers } create or edit the listing (email stays private)
//   POST   /api/company/wallets { wallet, kind, message, signature }  add a revenue wallet (signed by that wallet;
//                                         the signed-in wallet itself needs no second signature)
//   POST   /api/company/wallets { wallet, address_only: true }  add a pasted address: counted, shown as unsigned
//   DELETE /api/company/wallets/:address
//   PUT    /api/company/stripe { key }         restricted key, stored encrypted
//   DELETE /api/company/stripe
//   POST   /api/company/publish { listed }
//   GET    /api/board                          -> listed companies, ranked
//   GET    /api/companies/:slug                -> one company's page (listed, or the owner's own)
//
// Env: PORT, BASE_PATH (default /chainMRR), DATABASE_URL, RPC_URL, SESSION_SECRET, KEY_SECRET, SIWS_DOMAINS, MINTS,
//      SCAN_MODE=fake / STRIPE_MODE=fake / ALLOW_STRIPE_TEST=1 (local only). See README.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';
import { migrate } from './scripts/migrate.mjs';
import { isAddress } from './lib/solana.mjs';
import { checkKey, verifyKey } from './lib/stripe.mjs';
import { seal } from './lib/crypto.mjs';
import { loadCompany, tick, newId } from './lib/sync.mjs';
import { REASONS } from './lib/metrics.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(HERE, 'dist');
const PORT = Number(process.env.PORT ?? 4960);
// The path the site lives under (justfloat.xyz/chainMRR, proxied by the website). Requests with or without it work.
const BASE_PATH = (process.env.BASE_PATH ?? '/chainMRR').replace(/\/$/, '');
const PROD = process.env.NODE_ENV === 'production';
const SECURE = PROD;
const SESSION_SECRET = process.env.SESSION_SECRET || (PROD ? null : crypto.randomBytes(32).toString('hex'));
if (!SESSION_SECRET) throw new Error('SESSION_SECRET is not set');
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set');

const sql = postgres(process.env.DATABASE_URL, { prepare: false, max: 5, onnotice: () => {} });
await migrate(sql);

// ---------- Sign In With Solana ----------
const SIWS_DOMAINS = new Set((process.env.SIWS_DOMAINS ?? `localhost:${PORT},localhost:5173`).split(',').map((d) => d.trim()).filter(Boolean));
const MESSAGE_HEADER = 'ChainMRR';
const nonces = new Map(); // nonce -> issued at (ms)
function newNonce() {
  const now = Date.now();
  for (const [k, t] of nonces) if (now - t > 10 * 60000) nonces.delete(k);
  const nonce = crypto.randomBytes(16).toString('hex');
  nonces.set(nonce, now);
  return { nonce, issued_at: new Date(now).toISOString() };
}
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function base58Decode(s) {
  let n = 0n;
  for (const ch of s) { const i = B58.indexOf(ch); if (i < 0) return Buffer.alloc(0); n = n * 58n + BigInt(i); }
  const hex = n.toString(16);
  const body = Buffer.from(hex.length % 2 ? '0' + hex : hex, 'hex');
  const zeros = s.match(/^1*/)[0].length;
  return Buffer.concat([Buffer.alloc(zeros), n === 0n ? Buffer.alloc(0) : body]);
}
// Checks a SIWS (or plain Float) message signed by `wallet`. Returns an error message, or null when valid.
function verifySignature(wallet, kind, message, signatureB64) {
  if (typeof message !== 'string' || typeof signatureB64 !== 'string') return 'missing signature';
  const lines = message.split('\n');
  let nonce, issuedAt;
  if (kind === 'siws') {
    const m = /^(\S+) wants you to sign in with your Solana account:$/.exec(lines[0] ?? '');
    if (!m || !SIWS_DOMAINS.has(m[1])) return 'sign-in message is not for this site';
    if (lines[1] !== wallet) return 'sign-in message is for another wallet';
    const field = (k) => lines.find((l) => l.startsWith(`${k}: `))?.slice(k.length + 2);
    nonce = field('Nonce'); issuedAt = field('Issued At');
  } else {
    if (lines[0] !== MESSAGE_HEADER || lines[1] !== `wallet: ${wallet}`) return 'message is not for this wallet';
    nonce = lines[2]?.replace(/^nonce: /, ''); issuedAt = lines[3]?.replace(/^issued_at: /, '');
  }
  const issued = nonces.get(nonce);
  if (issued === undefined) return 'unknown or already used nonce';
  if (Date.parse(issuedAt) !== issued) return 'message time does not match the nonce';
  const raw = base58Decode(wallet);
  if (raw.length !== 32) return 'wallet is not a 32-byte public key';
  const key = crypto.createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw]), format: 'der', type: 'spki' });
  if (!crypto.verify(null, Buffer.from(message, 'utf8'), key, Buffer.from(signatureB64, 'base64'))) return 'signature does not match the wallet';
  nonces.delete(nonce);
  return null;
}
// A wallet proof from the page: always a real signature.
function proved(b) {
  const wallet = String(b.wallet ?? '').trim();
  if (!isAddress(wallet)) return { error: 'Not a Solana wallet address' };
  const err = verifySignature(wallet, b.kind === 'siws' ? 'siws' : 'message', b.message, b.signature);
  return err ? { error: err } : { wallet, message: b.message, signature: b.signature };
}

// The latest sign-in proof per wallet, kept so the signed-in wallet can be added as a revenue wallet without
// signing twice. Memory only: after a restart the wallet is added on its session (recorded as such).
const signIns = new Map();
setInterval(() => { for (const [w, v] of signIns) if (Date.now() - v.at > 3600000) signIns.delete(w); }, 600000).unref();

// ---------- session cookie: base64url({ wallet, exp }) + "." + HMAC ----------
const COOKIE = 'chainmrr';
const hmac = (s) => crypto.createHmac('sha256', SESSION_SECRET).update(s).digest('base64url');
const setSession = (wallet) => {
  const body = Buffer.from(JSON.stringify({ wallet, exp: Date.now() + 14 * 864e5 })).toString('base64url');
  return `${COOKIE}=${body}.${hmac(body)}; Path=${BASE_PATH || '/'}; HttpOnly; SameSite=Lax; Max-Age=${14 * 86400}${SECURE ? '; Secure' : ''}`;
};
const clearSession = () => `${COOKIE}=; Path=${BASE_PATH || '/'}; HttpOnly; SameSite=Lax; Max-Age=0${SECURE ? '; Secure' : ''}`;
function session(req) {
  const raw = (req.headers.cookie ?? '').split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
  const [body, sig] = (raw ?? '').split('.');
  if (!body || !sig) return null;
  const a = Buffer.from(hmac(body)), b = Buffer.from(sig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try { const s = JSON.parse(Buffer.from(body, 'base64url').toString()); return s.exp > Date.now() ? s : null; } catch { return null; }
}

// ---------- small helpers ----------
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.woff2': 'font/woff2' };
function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}
async function readJson(req) {
  let size = 0; const chunks = [];
  for await (const c of req) { size += c.length; if (size > 32_000) throw new Error('body too large'); chunks.push(c); }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
}
const hits = new Map();
function limited(req, key, max) {
  const ip = String(req.headers['x-vercel-forwarded-for'] ?? req.headers['x-forwarded-for'] ?? req.socket.remoteAddress ?? '').split(',')[0].trim();
  const k = `${key}|${ip}`, now = Date.now(), h = hits.get(k);
  if (!h || now - h.start > 10 * 60000) { hits.set(k, { start: now, n: 1 }); return false; }
  return ++h.n > max;
}
const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);
const cleanUrl = (v) => { const s = clean(v, 120).replace(/^https?:\/\//i, '').replace(/\/$/, ''); return /^[a-z0-9.-]+\.[a-z]{2,}(\/[\w./-]*)?$/i.test(s) ? s : ''; };
async function uniqueSlug(name, selfId) {
  const base = (name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'company').slice(0, 40);
  for (let i = 1; ; i++) {
    const slug = i === 1 ? base : `${base}-${i}`;
    const [taken] = await sql`SELECT id FROM companies WHERE slug = ${slug}`;
    if (!taken || taken.id === selfId) return slug;
  }
}

// ---------- views ----------
const iso = (d) => (d ? new Date(d).toISOString() : null);
function syncState(s) { return s ? { status: s.scan_status ?? s.sync_status, error: s.scan_error ?? s.sync_error ?? null, at: iso(s.last_scanned_at ?? s.last_synced_at) } : null; }

// Public view of a company page. Payer addresses and transactions only when the company shows them.
async function publicView(company) {
  const { wallets, stripe, metrics: m, scanning } = await loadCompany(sql, company);
  const latest = [...m.classified].sort((a, b) => b.at - a.at).slice(0, 10).map((t) => ({
    at: iso(t.at), usd: t.usd, counted: t.counted, reason: t.reason ? REASONS[t.reason] : null,
    from: company.show_payers ? t.counterparty : null, tx: company.show_payers ? t.tx_signature : null,
  }));
  const countedThisWindow = m.classified.filter((t) => t.counted && Date.now() - t.at.getTime() <= 30 * 864e5).length;
  return {
    slug: company.slug, name: company.name, url: company.url, what: company.what, show_payers: company.show_payers, listed: company.listed,
    scanning,
    revenue: m.revenue, onchain: m.onchain, stripe: m.stripe, previous: m.previous, recurring: m.recurring,
    payers: m.payers, top_payer_share: m.top_payer_share, months: m.months,
    sources: {
      wallets: wallets.map((w) => ({ address: w.address, signed: w.signed, ...syncState(w), truncated: w.truncated })),
      stripe: stripe ? { connected: true, ...syncState(stripe) } : null,
    },
    payments: latest, onchain_payments_30d: countedThisWindow,
  };
}

// Board numbers change at most with a scan, so a short cache keeps the page fast.
let boardCache = { at: 0, rows: null };
async function board() {
  if (boardCache.rows && Date.now() - boardCache.at < 60000) return boardCache.rows;
  const companies = await sql`SELECT * FROM companies WHERE listed ORDER BY created_at`;
  const rows = [];
  for (const c of companies) {
    const { wallets, stripe, metrics: m, scanning } = await loadCompany(sql, c);
    if (scanning && m.revenue === 0) continue; // first scan still running: nothing to rank yet
    rows.push({ slug: c.slug, name: c.name, what: c.what, revenue: m.revenue, onchain: m.onchain, stripe: m.stripe, previous: m.previous,
      payers: m.payers, top_payer_share: m.top_payer_share, months: m.months.map((x) => round2(x.onchain + x.stripe)),
      has_wallets: wallets.length > 0, unsigned: wallets.some((w) => !w.signed), has_stripe: !!stripe });
  }
  rows.sort((a, b) => b.revenue - a.revenue);
  boardCache = { at: Date.now(), rows };
  return rows;
}
const round2 = (v) => Math.round(v * 100) / 100;
const bust = () => { boardCache = { at: 0, rows: null }; };

async function ownerCompany(wallet) {
  const [c] = await sql`SELECT * FROM companies WHERE owner_wallet = ${wallet}`;
  return c ?? null;
}

// ---------- routes ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (BASE_PATH && (url.pathname === BASE_PATH || url.pathname.startsWith(`${BASE_PATH}/`))) url.pathname = url.pathname.slice(BASE_PATH.length) || '/';
  const p = url.pathname;
  try {
    if (p.startsWith('/api/')) {
      // Cross-site writes are refused: a state-changing request must come from this page.
      if (req.method !== 'GET' && req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site'])) return send(res, 403, { error: 'cross-site request' });

      if (req.method === 'GET' && p === '/api/nonce') {
        if (limited(req, 'nonce', 120)) return send(res, 429, { error: 'Too many requests. Try again in a few minutes.' });
        return send(res, 200, { ...newNonce(), header: MESSAGE_HEADER });
      }
      if (req.method === 'POST' && p === '/api/session') {
        if (limited(req, 'session', 30)) return send(res, 429, { error: 'Too many sign-ins. Try again in a few minutes.' });
        const pr = proved(await readJson(req));
        if (pr.error) return send(res, 401, { error: pr.error });
        signIns.set(pr.wallet, { message: pr.message, signature: pr.signature, at: Date.now() });
        return send(res, 200, { wallet: pr.wallet }, { 'set-cookie': setSession(pr.wallet) });
      }
      if (req.method === 'POST' && p === '/api/logout') return send(res, 200, {}, { 'set-cookie': clearSession() });
      if (req.method === 'GET' && p === '/api/board') return send(res, 200, { companies: await board() });
      const cm = p.match(/^\/api\/companies\/([a-z0-9-]{1,50})$/);
      if (req.method === 'GET' && cm) {
        const [c] = await sql`SELECT * FROM companies WHERE slug = ${cm[1]}`;
        const s = session(req);
        if (!c || (!c.listed && c.owner_wallet !== s?.wallet)) return send(res, 404, { error: 'not found' });
        return send(res, 200, await publicView(c));
      }

      // Owner routes
      const s = session(req);
      if (!s && req.method === 'GET' && p === '/api/me') return send(res, 200, { wallet: null, email: null, company: null });
      if (!s) return send(res, 401, { error: 'Sign in with your wallet first' });
      let company = await ownerCompany(s.wallet);

      if (req.method === 'GET' && p === '/api/me') {
        return send(res, 200, { wallet: s.wallet, email: company?.email ?? null, company: company ? await publicView(company) : null });
      }
      if (req.method === 'PUT' && p === '/api/company') {
        const b = await readJson(req);
        const name = clean(b.name, 60);
        if (!name) return send(res, 400, { error: 'Add your company name.' });
        const email = clean(b.email, 120).toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(email)) return send(res, 400, { error: 'Add a work email we can reach you at.' });
        const row = { name, email, url: cleanUrl(b.url) || null, what: clean(b.what, 60) || null, show_payers: b.show_payers !== false, updated_at: new Date() };
        if (company) {
          [company] = await sql`UPDATE companies SET ${sql({ ...row, slug: await uniqueSlug(name, company.id) })} WHERE id = ${company.id} RETURNING *`;
        } else {
          [company] = await sql`INSERT INTO companies ${sql({ ...row, id: newId('co'), slug: await uniqueSlug(name), owner_wallet: s.wallet })} RETURNING *`;
        }
        bust();
        return send(res, 200, await publicView(company));
      }
      if (!company) return send(res, 409, { error: 'Create your company first.' });

      if (req.method === 'POST' && p === '/api/company/wallets') {
        if (limited(req, 'wallet', 30)) return send(res, 429, { error: 'Too many tries. Wait a few minutes.' });
        const b = await readJson(req);
        // The wallet that signed in has already proved itself: it is added with its sign-in signature.
        const own = String(b.wallet ?? '').trim() === s.wallet && !b.signature;
        const typed = String(b.wallet ?? '').trim();
        const pasted = b.address_only === true && typed !== s.wallet;
        if (pasted && (!isAddress(typed) || base58Decode(typed).length !== 32)) return send(res, 400, { error: 'That is not a Solana wallet address.' });
        const pr = pasted ? { wallet: typed, message: null, signature: null } : own ? { wallet: s.wallet, ...(signIns.get(s.wallet) ?? { message: 'signed in as owner', signature: 'session' }) } : proved(b);
        if (pr.error) return send(res, 401, { error: pr.error });
        let [taken] = await sql`SELECT id, company_id, proof_signature FROM wallets WHERE address = ${pr.wallet}`;
        // A signature beats a pasted address: it verifies this company's own, or takes it off another listing.
        if (taken && !taken.proof_signature && pr.signature) {
          if (taken.company_id === company.id) {
            await sql`UPDATE wallets SET proof_message = ${pr.message}, proof_signature = ${pr.signature}, verified_at = now() WHERE id = ${taken.id}`;
          } else {
            await sql`DELETE FROM wallets WHERE id = ${taken.id} AND proof_signature IS NULL`; // its transfers go with it
            taken = undefined;
          }
        }
        if (taken && taken.company_id !== company.id) return send(res, 409, { error: 'That wallet is already on another listing.' });
        if (!taken) {
          const [{ n }] = await sql`SELECT count(*)::int AS n FROM wallets WHERE company_id = ${company.id}`;
          if (n >= 20) return send(res, 409, { error: 'Up to 20 wallets per company.' });
          await sql`INSERT INTO wallets ${sql({ id: newId('w'), company_id: company.id, address: pr.wallet, proof_message: pr.message, proof_signature: pr.signature })}`;
          kick();
        }
        bust();
        return send(res, 200, await publicView(company));
      }
      const wm = p.match(/^\/api\/company\/wallets\/([1-9A-HJ-NP-Za-km-z]{32,44})$/);
      if (req.method === 'DELETE' && wm) {
        await sql`DELETE FROM wallets WHERE company_id = ${company.id} AND address = ${wm[1]}`;
        bust();
        return send(res, 200, await publicView(company));
      }
      if (req.method === 'PUT' && p === '/api/company/stripe') {
        const key = String((await readJson(req)).key ?? '').trim();
        const err = checkKey(key);
        if (err) return send(res, 400, { error: err });
        let account;
        try { ({ account } = await verifyKey(key)); } catch (e) { return send(res, 400, { error: e.message }); }
        const row = { company_id: company.id, account_id: account, key_enc: seal(key), key_last4: key.slice(-4), sync_status: 'pending', sync_error: null, synced_through: null };
        await sql`INSERT INTO stripe_connections ${sql(row)} ON CONFLICT (company_id) DO UPDATE SET account_id = EXCLUDED.account_id, key_enc = EXCLUDED.key_enc, key_last4 = EXCLUDED.key_last4, sync_status = 'pending', sync_error = NULL, synced_through = NULL`;
        await sql`DELETE FROM stripe_charges WHERE company_id = ${company.id}`; // a new key may be another account
        kick(); bust();
        return send(res, 200, await publicView(company));
      }
      if (req.method === 'DELETE' && p === '/api/company/stripe') {
        await sql`DELETE FROM stripe_connections WHERE company_id = ${company.id}`;
        await sql`DELETE FROM stripe_charges WHERE company_id = ${company.id}`;
        bust();
        return send(res, 200, await publicView(company));
      }
      if (req.method === 'POST' && p === '/api/company/publish') {
        const listed = (await readJson(req)).listed !== false;
        if (listed) {
          const [{ n }] = await sql`SELECT (SELECT count(*) FROM wallets WHERE company_id = ${company.id}) + (SELECT count(*) FROM stripe_connections WHERE company_id = ${company.id}) AS n`;
          if (Number(n) === 0) return send(res, 409, { error: 'Connect a wallet or Stripe first.' });
        }
        [company] = await sql`UPDATE companies SET listed = ${listed}, updated_at = now() WHERE id = ${company.id} RETURNING *`;
        bust();
        return send(res, 200, await publicView(company));
      }
      return send(res, 404, { error: 'not found' });
    }

    // The page: dist/ files, and index.html for every other path (the page routes on the hash).
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'method not allowed' });
    const rel = path.normalize(p === '/' ? 'index.html' : p.slice(1));
    let file = path.join(PUBLIC_DIR, rel);
    if (!file.startsWith(PUBLIC_DIR) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(PUBLIC_DIR, 'index.html');
    if (!fs.existsSync(file)) return send(res, 404, { error: 'run `npm run build` first' });
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream', 'x-content-type-options': 'nosniff', 'cache-control': file.includes(`${path.sep}assets${path.sep}`) ? 'public, max-age=31536000, immutable' : 'no-cache' });
    fs.createReadStream(file).pipe(res);
  } catch (e) {
    if (e instanceof SyntaxError || e.message === 'body too large') return send(res, 400, { error: 'bad request' });
    console.error(`${req.method} ${p}: ${e.stack}`);
    send(res, 500, { error: 'Something went wrong.' });
  }
});

// ---------- background work ----------
let working = false, again = false;
async function work() {
  if (working) { again = true; return; }
  working = true;
  try {
    let did;
    do { again = false; did = await tick(sql, { info: (m) => console.log(m), warn: (m) => console.warn(m) }); if (did) bust(); } while (again || did);
  }
  catch (e) { console.error(`background work: ${e.message}`); }
  finally { working = false; }
}
const kick = () => setImmediate(work);
setInterval(work, 60000).unref();

server.listen(PORT, () => {
  console.log(`ChainMRR on http://localhost:${PORT}${BASE_PATH}`);
  console.log(`scans: ${process.env.SCAN_MODE === 'fake' ? 'fake' : process.env.RPC_URL ? 'RPC_URL' : 'public mainnet RPC (slow)'} · stripe: ${process.env.STRIPE_MODE === 'fake' ? 'fake' : 'live API'}`);
  kick();
});
