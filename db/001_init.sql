-- Float verified revenue: companies, the wallets and Stripe account they connect, and the raw money
-- facts read from them. Totals are computed from these facts at read time (lib/metrics.mjs), so a rule
-- change never needs a rescan.

CREATE TABLE IF NOT EXISTS companies (
  id            text PRIMARY KEY,
  slug          text NOT NULL UNIQUE,
  name          text NOT NULL,
  url           text,
  what          text,
  owner_wallet  text NOT NULL UNIQUE,           -- the wallet that signed in and created the listing
  show_payers   boolean NOT NULL DEFAULT true,  -- payer addresses and transactions public or not
  listed        boolean NOT NULL DEFAULT false, -- on the leaderboard (set by Publish)
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

-- Revenue wallets, each proved with a signed message. A wallet belongs to one company at a time.
CREATE TABLE IF NOT EXISTS wallets (
  id              text PRIMARY KEY,
  company_id      text NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  address         text NOT NULL UNIQUE,
  proof_message   text,
  proof_signature text,
  verified_at     timestamptz NOT NULL DEFAULT now(),
  cursors         jsonb NOT NULL DEFAULT '{}'::jsonb, -- token account -> newest signature read
  scan_status     text NOT NULL DEFAULT 'pending' CHECK (scan_status IN ('pending', 'running', 'done', 'failed')),
  scan_error      text,
  truncated       boolean NOT NULL DEFAULT false,     -- history longer than the scan cap
  last_scanned_at timestamptz
);
CREATE INDEX IF NOT EXISTS wallets_company_idx ON wallets (company_id);

-- Stablecoin transfers in to (direction 'in') or out of ('out') a company wallet, one row per clear transfer.
-- Outflows are kept only to spot round-trips; they never count as revenue.
CREATE TABLE IF NOT EXISTS transfers (
  id            bigserial PRIMARY KEY,
  company_id    text NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  wallet_id     text NOT NULL REFERENCES wallets(id) ON DELETE CASCADE,
  direction     text NOT NULL CHECK (direction IN ('in', 'out')),
  tx_signature  text NOT NULL,
  slot          bigint NOT NULL,
  at            timestamptz NOT NULL,
  mint          text NOT NULL,
  amount_raw    numeric(38, 0) NOT NULL CHECK (amount_raw > 0),
  usd           numeric(24, 6) NOT NULL,
  counterparty  text NOT NULL,                       -- the other side's owner wallet
  UNIQUE (wallet_id, tx_signature, direction, counterparty, mint)
);
CREATE INDEX IF NOT EXISTS transfers_company_idx ON transfers (company_id, direction, at);

-- One Stripe account per company, read with a restricted (read-only) key, stored encrypted.
CREATE TABLE IF NOT EXISTS stripe_connections (
  company_id     text PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
  account_id     text,
  key_enc        text NOT NULL,                      -- AES-256-GCM, see lib/crypto.mjs
  key_last4      text NOT NULL,
  sync_status    text NOT NULL DEFAULT 'pending' CHECK (sync_status IN ('pending', 'running', 'done', 'failed')),
  sync_error     text,
  synced_through timestamptz,                        -- charges created up to here are stored
  last_synced_at timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS stripe_charges (
  id            text PRIMARY KEY,                    -- Stripe charge id
  company_id    text NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  created       timestamptz NOT NULL,
  customer      text,                                -- customer id, else billing email, else null
  usd           numeric(24, 6) NOT NULL,             -- gross, in USD
  refunded_usd  numeric(24, 6) NOT NULL DEFAULT 0,
  method        text,                                -- payment_method_details.type, e.g. card, crypto
  disputed_lost boolean NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS stripe_charges_company_idx ON stripe_charges (company_id, created);
