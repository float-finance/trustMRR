# ChainMRR

By Float. A public leaderboard of on-chain startups' revenue, read from their Solana wallets and Stripe.

- **Sign in with Solana.** The first wallet that signs in owns the listing.
- **Wallets.** Connect a wallet and sign, or paste an address. Pasted addresses count but are publicly marked unsigned; a signature from that wallet verifies it, or moves it to the signer's listing. We read 12 months of USDC/USDT history, then keep it current daily.
- **Stripe.** Paste a *restricted* key with read access to Charges, Disputes and Balance (Balance is only needed for non-USD charges). Secret keys (`sk_`) are refused. The key is stored encrypted (AES-256-GCM, `KEY_SECRET`).
- **What counts:** stablecoins in from outside wallets, plus Stripe charges net of refunds and lost disputes.
- **What doesn't:** transfers between the company's own wallets, round-trips (money sent to the same wallet in the 7 days before), payments under $1, and Stripe crypto charges already seen on-chain. Float does not judge where outside money comes from.

Numbers are computed when a page is read, from stored transfers and charges (`lib/metrics.mjs`).

## Run locally

```bash
createdb float_revenue && createdb float_revenue_test
npm install
npm run build
DATABASE_URL=postgres://localhost/float_revenue npm run seed   # sample companies (local only)
DATABASE_URL=postgres://localhost/float_revenue SCAN_MODE=fake STRIPE_MODE=fake ALLOW_STRIPE_TEST=1 npm start
```

Open http://localhost:4960/chainMRR (the path is `BASE_PATH`; live, justfloat.xyz/chainMRR is proxied here by the website). Signing in needs a Solana wallet app (Phantom, Backpack…) in the browser. `npm run dev` runs Vite with hot reload and forwards `/api` to the server.

## Tests

```bash
npm test
```

Unit tests cover the transfer decoder, revenue rules, metrics, Stripe parsing and key encryption. `test/api.test.mjs` runs the whole flow (sign in with a real ed25519 signature → company → wallets → Stripe → scan → publish → board) against `float_revenue_test`.

## Share image

`web/public/og.png` (1200×630) is a screenshot of `design/og.html`. After editing it, open it in headless Chrome with `--window-size=1200,630 --screenshot=web/public/og.png`.

## Layout

| File | What it does |
|---|---|
| `server.mjs` | HTTP server: API, sign-in, static page, background jobs |
| `lib/solana.mjs` | Reads wallet history over RPC and keeps only clear transfers |
| `lib/stripe.mjs` | Checks keys, reads charges and lost disputes |
| `lib/metrics.mjs` | Revenue rules and page numbers |
| `lib/sync.mjs` | Scans and Stripe syncs that are due |
| `lib/crypto.mjs` | Encrypts Stripe keys |
| `db/*.sql` | Schema, applied on start |
| `web/` | The page (built to `dist/`) |

See `.env.example` for configuration.
