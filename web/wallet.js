// The Solana wallet adapter, mounted as a small React island. The rest of the page is plain JS, so this
// file exposes the adapter as `wallet` (open the picker, sign in, disconnect) plus a change listener.
//
// wallets: [] means "every wallet that implements the Wallet Standard" (Phantom, Solflare, Backpack and
// the rest), found in the browser. On Android Chrome the adapter also adds Mobile Wallet Adapter, which
// hands off to the installed wallet app.
import { createElement as h, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { ConnectionProvider, WalletProvider, useWallet } from '@solana/wallet-adapter-react';
import { WalletModalProvider, useWalletModal } from '@solana/wallet-adapter-react-ui';
import { WalletReadyState } from '@solana/wallet-adapter-base';
import '@solana/wallet-adapter-react-ui/styles.css';

// No RPC calls are made from the browser; the endpoint only tells Mobile Wallet Adapter which cluster this is.
const ENDPOINT = 'https://api.mainnet-beta.solana.com';

const listeners = new Set();
let api = null; // filled in by Bridge once React has mounted
const ready = new Promise((resolve) => { listeners.add(function first() { listeners.delete(first); resolve(); }); });

function Bridge() {
  const w = useWallet();
  const { setVisible } = useWalletModal();
  const address = w.publicKey?.toBase58() ?? '';
  api = {
    address,
    walletName: w.wallet?.adapter.name ?? '',
    detected: w.wallets.some((x) => x.readyState === WalletReadyState.Installed || x.readyState === WalletReadyState.Loadable),
    canSignIn: !!w.signIn,
    open: () => setVisible(true),
    disconnect: () => w.disconnect().catch(() => {}),
    // Prefer Sign In With Solana: the wallet shows a proper sign-in screen and the message names this site,
    // so a signature can't be replayed from somewhere else. Fall back to a plain signed message.
    async prove({ nonce, issued_at, fallbackMessage }) {
      if (w.signIn) {
        const out = await w.signIn({ domain: location.host, address, statement: 'Sign in to Float verified revenue. This proves you own this wallet. It moves no funds.', uri: location.origin + location.pathname, version: '1', chainId: 'mainnet', nonce, issuedAt: issued_at });
        if (out.account.address !== address) throw new Error('The wallet signed with a different account.');
        return { kind: 'siws', message: new TextDecoder().decode(out.signedMessage), signature: out.signature };
      }
      if (!w.signMessage) throw new Error('This wallet cannot sign messages.');
      return { kind: 'message', message: fallbackMessage, signature: await w.signMessage(new TextEncoder().encode(fallbackMessage)) };
    },
  };
  useEffect(() => { for (const f of [...listeners]) f(api); }, [address, w.connecting, w.wallets.length, !!w.signIn]);
  return null;
}

export const wallet = {
  get state() { return api; },
  onChange(f) { listeners.add(f); if (api) f(api); return () => listeners.delete(f); },
  ready,
};

const mount = document.createElement('div');
document.body.appendChild(mount);
createRoot(mount).render(
  h(ConnectionProvider, { endpoint: ENDPOINT },
    h(WalletProvider, { wallets: [], autoConnect: true, onError: (e) => console.warn('wallet:', e.message) },
      h(WalletModalProvider, null, h(Bridge)))),
);
