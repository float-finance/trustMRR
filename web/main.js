// The page: leaderboard (#board), company pages (#c-<slug>) and the owner's setup (#connect).
// Everything shown comes from the API; values are escaped before they join HTML.
import { wallet } from './wallet.js';

const $ = (s) => document.querySelector(s);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const short = (s) => (s ? `${s.slice(0, 4)}…${s.slice(-4)}` : '');
const money = (v) => (v >= 1e6 ? `$${(v / 1e6).toFixed(2)}M` : v >= 1e4 ? `$${Math.round(v / 1e3)}k` : v >= 1e3 ? `$${(v / 1e3).toFixed(1)}k` : `$${Math.round(v)}`);
const full = (v) => `$${Math.round(v).toLocaleString('en-US')}`;
const pct = (v) => `${Math.round(v * 100)}%`;
const day = (iso) => (iso ? new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : '');
const monthLabel = (ym) => { const [y, m] = ym.split('-').map(Number); const d = new Date(Date.UTC(y, m - 1, 1)); return d.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' }) + (m === 1 ? ` ${String(y).slice(2)}` : ''); };
const chg = (now, prev) => { if (!prev) return ''; const d = now / prev - 1; return `${d >= 0 ? '+' : ''}${(d * 100).toFixed(1)}%`; };

const BASE = import.meta.env.BASE_URL.replace(/\/$/, ''); // e.g. /chainMRR
async function api(path, opts = {}) {
  const res = await fetch(BASE + path, { ...opts, headers: { 'content-type': 'application/json', ...(opts.headers ?? {}) }, credentials: 'same-origin' });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(body.error ?? `HTTP ${res.status}`), { status: res.status });
  return body;
}

const SOL = '<svg class="ic on" viewBox="0 0 24 24" role="img" aria-label="On-chain"><title>On-chain</title><path d="M6.5 4.5h14l-3 3.5h-14zM3.5 10.25h14l3 3.5h-14zM6.5 16h14l-3 3.5h-14z" fill="currentColor"/></svg>';
const STR = '<svg class="ic st" viewBox="0 0 24 24" role="img" aria-label="Stripe"><title>Stripe</title><rect x="2" y="2" width="20" height="20" rx="5" fill="currentColor"/><path d="M14.7 9.3a5 5 0 0 0-2.5-.7c-.8 0-1.3.3-1.3.8 0 1.4 4.4.7 4.4 3.9 0 1.6-1.3 2.7-3.4 2.7a6 6 0 0 1-3-.8l.5-1.7c.8.5 1.7.8 2.5.8.9 0 1.4-.3 1.4-.9 0-1.5-4.4-.8-4.4-3.8 0-1.5 1.2-2.7 3.3-2.7 1 0 1.9.2 2.7.6z" fill="var(--bg)"/></svg>';
const LEGEND = `<div class="legend"><span>${SOL} On-chain</span><span>${STR} Stripe</span></div>`;
const EXPLORER = 'https://solscan.io';

function spark(months) {
  const m = Math.max(...months, 1);
  return `<svg class="spark" viewBox="0 0 110 28" preserveAspectRatio="none"><polyline fill="none" stroke="currentColor" stroke-width="1.5" vector-effect="non-scaling-stroke" points="${months.map((v, i) => `${(i * 10).toFixed(1)},${(26 - (v / m) * 24).toFixed(1)}`).join(' ')}"/></svg>`;
}
function split(c) {
  const t = c.revenue || 1;
  return `<div class="split" title="On-chain ${pct(c.onchain / t)}, Stripe ${pct(c.stripe / t)}"><i style="width:${(c.onchain / t) * 100}%;background:var(--chain)"></i><i style="width:${(c.stripe / t) * 100}%;background:var(--stripe)"></i></div>`;
}

// ---------- leaderboard ----------
let sort = 'rev', q = '';
async function board() {
  const { companies } = await api('/api/board');
  const total = companies.reduce((s, c) => s + c.revenue, 0);
  $('#app').innerHTML = `
  <section class="head" style="grid-template-columns:minmax(0,1fr)">
    <div><h1>Verified revenue of on-chain startups</h1>
    <p class="lead">Pulled from Solana wallets and Stripe. ${companies.length} startup${companies.length === 1 ? '' : 's'}, ${money(total)} in the last 30 days. <a href="#connect" style="white-space:nowrap">Add yours</a></p></div>
  </section>
  <div class="tools">
    <input id="q" type="search" placeholder="Search companies" aria-label="Search companies" value="${esc(q)}">
    <div class="seg" role="group" aria-label="Sort by">
      <button data-s="rev">Revenue</button><button data-s="growth">Growth</button><button data-s="payers">Payers</button>
    </div>
    ${LEGEND}
  </div>
  <div class="scroll"><table class="board"><thead><tr><th>#</th><th>Company</th><th class="num">30 days</th><th class="num">MoM</th><th class="split-c">Split</th><th class="num">Payers</th><th class="num">Top payer</th><th class="hide-m">12 months</th></tr></thead><tbody id="rows"></tbody></table></div>`;
  const ranked = companies.map((c, i) => ({ c, r: i + 1 }));
  const rows = () => {
    const k = { rev: (c) => c.revenue, growth: (c) => (c.previous ? c.revenue / c.previous : 0), payers: (c) => c.payers }[sort];
    document.querySelectorAll('.seg button').forEach((b) => b.classList.toggle('on', b.dataset.s === sort));
    const shown = ranked.filter((x) => x.c.name.toLowerCase().includes(q.toLowerCase())).sort((a, b) => k(b.c) - k(a.c));
    $('#rows').innerHTML = shown.length ? shown.map(({ c, r }) => `<tr class="row" data-go="${esc(c.slug)}" tabindex="0">
      <td class="rk">${r}</td><td class="co"><b>${esc(c.name)}<span class="src">${c.has_wallets ? SOL : ''}${c.has_stripe ? STR : ''}</span></b><small>${esc([c.what, c.unsigned ? 'unsigned wallet' : ''].filter(Boolean).join(' · '))}</small></td>
      <td class="num rev-c"><span class="rev">${money(c.revenue)}</span></td>
      <td class="num chg mom-c">${esc(chg(c.revenue, c.previous))}</td>
      <td class="split-c">${split(c)}</td><td class="num pay-c">${c.payers}</td>
      <td class="num top-c" style="${c.top_payer_share > 0.5 ? 'color:var(--warn)' : ''}">${pct(c.top_payer_share)}</td>
      <td class="hide-m">${spark(c.months)}</td></tr>`).join('')
      : `<tr><td colspan="8" class="empty">${companies.length ? `Nothing for “${esc(q)}”.` : 'No one is listed yet. <a href="#connect">Be first</a>.'}</td></tr>`;
  };
  rows();
  $('#q').addEventListener('input', (e) => { q = e.target.value; rows(); });
  document.querySelectorAll('.seg button').forEach((b) => b.addEventListener('click', () => { sort = b.dataset.s; rows(); }));
  const go = (e) => { const r = e.target.closest('[data-go]'); if (r && (e.type === 'click' || e.key === 'Enter')) location.hash = `c-${r.dataset.go}`; };
  $('#rows').addEventListener('click', go);
  $('#rows').addEventListener('keydown', go);
}

// ---------- company page ----------
let ro;
function sourcesLine(c) {
  const w = c.sources.wallets.length, parts = [];
  if (w) parts.push(`<span>${SOL}${w} wallet${w > 1 ? 's' : ''}${c.show_payers ? '' : ' · payers private'}</span>`);
  if (c.sources.stripe) parts.push(`<span>${STR}Stripe</span>`);
  return `<div class="srcs">${parts.join('')}</div>`;
}
function connected(c) {
  const when = (s) => (s.status === 'failed' ? `<small class="late">Sync failed</small>` : s.status !== 'done' ? '<small>Syncing</small>'
    : `<small class="${Date.now() - Date.parse(s.at) > 7 * 864e5 ? 'late' : ''}">Synced ${day(s.at)}</small>`);
  const items = c.sources.wallets.map((w) => `<li><span>${SOL} <span class="mono">${esc(short(w.address))}</span>${w.signed ? '' : ' <small title="Added by address. Its owner has not signed.">unsigned</small>'}</span>${when(w)}</li>`);
  if (c.sources.stripe) items.push(`<li><span>${STR} Stripe</span>${when(c.sources.stripe)}</li>`);
  return `<ul class="cov">${items.join('') || '<li><small>Nothing connected.</small></li>'}</ul>`;
}
async function company(slug) {
  const c = await api(`/api/companies/${encodeURIComponent(slug)}`);
  if (location.hash === `#c-${slug}`) document.title = `${c.name} revenue · ChainMRR`;
  const head = `<a class="back" href="#board">← Leaderboard</a>
    <section class="chead"><div><h1>${esc(c.name)}</h1><div class="chg">${esc([c.what, c.url].filter(Boolean).join(' · '))}</div>${sourcesLine(c)}</div></section>`;
  if (c.scanning && c.revenue === 0) {
    $('#app').innerHTML = `${head}<div class="banner"><b>Reading 12 months of history.</b> This page fills in within a few minutes.</div>
      <div class="cols"><div><h2>Connected</h2>${connected(c)}</div><div><h2>What counts</h2><p class="lead" style="margin:0">Money in from outside wallets, and Stripe charges net of refunds. Not your own transfers, round-trips or anything under $1.</p></div></div>`;
    setTimeout(() => { if (location.hash === `#c-${slug}`) route(); }, 8000);
    return;
  }
  $('#app').innerHTML = `${head}
  ${c.listed ? '' : '<div class="banner" style="margin-bottom:20px">Only you can see this page until you publish it.</div>'}
  <section class="big">
    <div class="figure"><small class="chg">Last 30 days</small><b>${full(c.revenue)}</b><div class="chg">${c.previous ? `${esc(chg(c.revenue, c.previous))} month on month` : 'First month'}</div>
      <div class="stats">
        <div><span>${SOL} On-chain</span><strong>${full(c.onchain)}</strong></div>
        <div><span>${STR} Stripe</span><strong>${full(c.stripe)}</strong></div>
        <div><span title="From payers who also paid in each of the two months before">Recurring</span><strong>${full(c.recurring)}</strong></div>
        <div><span>Payers</span><strong>${c.payers}</strong></div>
        <div><span>Top payer</span><strong style="${c.top_payer_share > 0.5 ? 'color:var(--warn)' : ''}">${pct(c.top_payer_share)}</strong></div>
      </div></div>
    <div><div style="display:flex;justify-content:flex-end;margin:0 0 8px">${LEGEND}</div><div class="fig"><svg id="cs" role="img" aria-label="Monthly revenue for the last 12 months, by source"></svg></div></div>
  </section>
  <section class="cols">
    <div><h2>Connected</h2>${connected(c)}</div>
    <div><h2>Payments</h2>
      ${c.show_payers ? '' : '<p class="note" style="margin:0 0 10px">Payers kept private by the company.</p>'}
      ${c.payments.length ? `<div class="scroll"><table class="stack"><thead><tr><th>Date</th><th class="num">Amount</th><th>From</th><th>Transaction</th><th>Status</th></tr></thead><tbody>
      ${c.payments.map((e) => `<tr class="${e.counted ? '' : 'ex'}"><td data-l="Date">${day(e.at)}</td><td class="num" data-l="Amount">${e.usd < 1 ? `$${e.usd.toFixed(2)}` : full(e.usd)}</td>
        <td data-l="From" class="${e.from ? 'mono' : 'why'}">${e.from ? `<a href="${EXPLORER}/account/${esc(e.from)}" target="_blank" rel="noopener">${esc(short(e.from))}</a>` : 'Hidden'}</td>
        <td data-l="Transaction" class="${e.tx ? 'mono' : 'why'}">${e.tx ? `<a href="${EXPLORER}/tx/${esc(e.tx)}" target="_blank" rel="noopener">${esc(short(e.tx))}</a>` : 'Hidden'}</td>
        <td data-l="Status">${e.counted ? 'Counted' : `<span class="why">Not counted: ${esc(e.reason)}</span>`}</td></tr>`).join('')}
      </tbody></table></div><p class="note">Latest on-chain payments. ${c.onchain_payments_30d} counted in the last 30 days.</p>` : '<p class="muted">No on-chain payments yet.</p>'}
    </div>
  </section>`;
  const s = $('#cs');
  const draw = () => {
    const W = s.clientWidth, H = s.clientHeight;
    if (!W || !H) return;
    const L = 48, R = 8, T = 22, B = 26, iw = W - L - R, ih = H - T - B;
    const tots = c.months.map((m) => m.onchain + m.stripe);
    const raw = Math.max(...tots, 1);
    const mag = Math.pow(10, Math.floor(Math.log10(raw)));
    const top = Math.ceil(raw / mag / 2) * mag * 2;
    const y = (v) => T + ih - (v / top) * ih, bw = iw / 12, gap = Math.max(3, bw * 0.28);
    let g = '';
    for (let k = 0; k <= 4; k++) {
      const v = (top * k) / 4;
      g += `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" stroke="var(--line)"/>` + (k % 2 === 0 || W >= 520 ? `<text x="${L - 8}" y="${y(v) + 4}" text-anchor="end">${money(v)}</text>` : '');
    }
    c.months.forEach((m, i) => {
      const x = L + i * bw + gap / 2, w = bw - gap;
      g += `<rect x="${x}" y="${y(m.onchain)}" width="${w}" height="${T + ih - y(m.onchain)}" fill="var(--chain)"/><rect x="${x}" y="${y(m.onchain + m.stripe)}" width="${w}" height="${y(m.onchain) - y(m.onchain + m.stripe)}" fill="var(--stripe)"/>`;
      if (W >= 520 || i % 2 === 1) g += `<text x="${x + w / 2}" y="${H - 6}" text-anchor="middle">${monthLabel(m.month)}</text>`;
    });
    g += `<text x="${W - R - gap / 2}" y="${Math.min(y(tots[10]), y(tots[11])) - 7}" text-anchor="end" style="fill:var(--ink);font-weight:600">${money(tots[11])}</text>`;
    s.innerHTML = g;
  };
  ro = new ResizeObserver(draw);
  ro.observe(s);
}

// ---------- get listed / manage the listing ----------
// One form: company details, then "Prove your revenue" (connectors), then Publish. Publishing asks the
// connected wallet to sign once: that signature signs in, and that wallet owns the listing and is its
// first revenue wallet. After that the same page manages the listing.
let me = null;
const draft = { name: '', email: '', url: '', what: '', show_payers: true, key: '', addr: '', addrs: [] };
const field = (id, label, value, attrs = '', hint = '') => `<label for="${id}">${label}</label><input class="in" id="${id}" value="${esc(value)}" ${attrs}>${hint ? `<small class="hint">${hint}</small>` : ''}`;
const KEY_HINT = 'Read-only key. In Stripe: Developers → API keys → Create restricted key.<br>Set to <b>Read</b>: Charges, Refunds, Disputes, Balance. Everything else: None.';

const looksLikeAddress = (v) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(v);
const addAddress = (a) => api('/api/company/wallets', { method: 'POST', body: JSON.stringify({ wallet: a, address_only: true }) });
async function signedProof(addr) {
  const n = await api('/api/nonce');
  const fallbackMessage = [n.header, `wallet: ${addr}`, `nonce: ${n.nonce}`, `issued_at: ${n.issued_at}`, 'This proves you own this wallet. It moves no funds.'].join('\n');
  const p = await wallet.state.prove({ nonce: n.nonce, issued_at: n.issued_at, fallbackMessage });
  const sig = p.signature instanceof Uint8Array ? btoa(String.fromCharCode(...p.signature)) : p.signature;
  return { wallet: addr, kind: p.kind, message: p.message, signature: sig };
}
function statusText(s, what) {
  return s.status === 'done' ? `Read ${day(s.at)}` : s.status === 'failed' ? `Failed: ${esc(s.error)}` : `Reading ${what}…`;
}

async function connect() {
  me = await api('/api/me');
  const c = me.company;
  if (c) { draft.name = c.name; draft.url = c.url ?? ''; draft.what = c.what ?? ''; draft.show_payers = c.show_payers; draft.email = me.email ?? ''; }
  const addr = wallet.state?.address;

  // Solana card: connect a wallet, or paste an address (counted, but shown as unsigned)
  const paste = `<label for="fa">Or paste a wallet address</label><div class="paste"><input class="in mono" id="fa" value="${esc(draft.addr)}" placeholder="Solana address" autocomplete="off" autocapitalize="off" spellcheck="false"><button class="btn ghost" id="adda" type="button">Add</button></div>
    <small class="hint">Shows as unsigned until that wallet signs.</small>`;
  let sol;
  if (!c) {
    sol = addr
      ? `<p class="ok">Connected <span class="mono">${esc(short(addr))}</span> · <button class="link" id="switch">Change</button></p>`
      : '<button class="btn ghost" id="conn">Connect wallet</button>';
    if (draft.addrs.length) sol += `<ul class="list">${draft.addrs.map((a) => `<li><span class="mono">${esc(short(a))}</span><span class="row2"><small class="muted">Unsigned</small><button class="link" type="button" data-drop="${esc(a)}">Remove</button></span></li>`).join('')}</ul>`;
  } else {
    const rows = c.sources.wallets.map((x) => `<li><span><span class="mono">${esc(short(x.address))}</span>${x.signed ? '' : ' <small class="muted">unsigned</small>'}</span><span class="row2"><small class="${x.status === 'failed' ? 'late' : 'muted'}">${statusText(x, 'history')}</small><button class="link" data-rm="${esc(x.address)}">Remove</button></span></li>`).join('');
    const mine = c.sources.wallets.find((x) => x.address === addr);
    const canAdd = addr && !mine?.signed;
    sol = `<ul class="list">${rows}</ul>
      ${addr ? (canAdd ? `<button class="btn ghost" id="addw">${mine ? 'Sign for' : 'Add'} ${esc(short(addr))}</button>` : '<p class="hint">To add another wallet, switch accounts in your wallet app.</p>') : '<button class="btn ghost" id="conn">Connect a wallet</button>'}`;
  }
  sol += paste;

  // Stripe card
  const st = c?.sources.stripe;
  const stripe = st
    ? `<ul class="list"><li><span>Connected</span><span class="row2"><small class="${st.status === 'failed' ? 'late' : 'muted'}">${statusText(st, 'charges')}</small><button class="link" id="rmstripe">Disconnect</button></span></li></ul>`
    : `<input class="in mono" id="fk" value="${esc(draft.key)}" placeholder="rk_live_…" autocomplete="off" spellcheck="false"><small class="hint">${KEY_HINT}</small>${c ? '<button class="btn ghost" id="savestripe">Connect Stripe</button>' : ''}`;

  $('#app').innerHTML = `<section class="head" style="grid-template-columns:minmax(0,1fr)"><div>
    <h1>${c ? esc(c.name) : 'Get on the board.'}</h1>
    <p class="lead">${c ? `Signed in as <span class="mono">${esc(short(me.wallet))}</span> · <button class="link" id="out">Sign out</button> · <a href="#c-${esc(c.slug)}">View page</a>`
      : 'Tell us who you are, connect where you get paid, publish.'}</p></div></section>
  <form class="steps" id="form" novalidate>
    <div class="step"><h3>Your company</h3>
      ${field('fn', 'Company name', draft.name, 'maxlength="60" required placeholder="Acme Payments"')}
      ${field('fe', 'Work email', draft.email, 'type="email" maxlength="120" required placeholder="you@acme.com" autocomplete="email"', 'Private. Only so we can reach you.')}
      ${field('fu', 'Website', draft.url, 'maxlength="120" placeholder="acme.com"')}
      ${field('fw', 'What it does', draft.what, 'maxlength="60" placeholder="Stablecoin payroll"')}
      <label class="chk"><input type="checkbox" id="fp" ${draft.show_payers ? 'checked' : ''}> Show who paid on our page</label>
      ${c ? '<button class="btn ghost" id="save" type="button">Save details</button>' : ''}
    </div>
    <div class="step"><h3>Prove your revenue</h3><p>Connect where you get paid. We only read: nothing here can move money.</p>
      <div class="conns">
        <div class="conn ${c?.sources.wallets.length || addr ? 'on' : ''}"><h4>${SOL} Solana wallet</h4><p>USDC and USDT paid into your wallet.</p>${sol}</div>
        <div class="conn ${st ? 'on' : ''}"><h4>${STR} Stripe <span class="muted">· optional</span></h4><p>Card payments, minus refunds.</p>${stripe}</div>
        <div class="conn soon"><h4>More soon</h4><p>Other chains and payment tools.</p></div>
      </div>
    </div>
    <div class="publish">
      ${c ? `<p class="hint">${c.listed ? 'You are on the board.' : 'Saved. Only you can see it until you publish.'}</p><button class="btn ${c.listed ? 'ghost' : ''}" id="pub" type="button">${c.listed ? 'Take off the board' : 'Publish'}</button>`
        : '<p class="hint">Your wallet signs once. It moves no funds. That wallet owns this listing.</p><div class="row2"><button class="btn" id="go" type="submit">Publish</button><button class="btn ghost" id="later" type="button">Save without publishing</button></div>'}
      <div class="err" id="err" role="status"></div>
    </div>
  </form>`;

  const fail = (e) => { $('#err').textContent = e.message; };
  const bind = (id, k, prop = 'value') => $(`#${id}`)?.addEventListener('input', (e) => { draft[k] = e.target[prop]; });
  bind('fn', 'name'); bind('fe', 'email'); bind('fu', 'url'); bind('fw', 'what'); bind('fk', 'key'); bind('fa', 'addr');
  $('#fp').addEventListener('change', (e) => { draft.show_payers = e.target.checked; });
  const details = () => ({ name: draft.name, email: draft.email, url: draft.url, what: draft.what, show_payers: draft.show_payers });
  const act = (fn) => async (e) => { e?.preventDefault(); try { await fn(); await connect(); } catch (err) { fail(err); } };

  $('#conn')?.addEventListener('click', (e) => { e.preventDefault(); wallet.state?.open(); });
  $('#switch')?.addEventListener('click', async (e) => { e.preventDefault(); await wallet.state.disconnect(); wallet.state?.open(); });

  const addPasted = async () => {
    const a = draft.addr.trim();
    if (!looksLikeAddress(a)) throw new Error('That is not a Solana wallet address.');
    if (c) await addAddress(a);
    else if (a !== addr && !draft.addrs.includes(a)) draft.addrs.push(a);
    draft.addr = '';
  };
  $('#adda').addEventListener('click', act(addPasted));
  $('#fa').addEventListener('keydown', (e) => { if (e.key === 'Enter') act(addPasted)(e); });
  document.querySelectorAll('[data-drop]').forEach((b) => b.addEventListener('click', act(async () => { draft.addrs = draft.addrs.filter((a) => a !== b.dataset.drop); })));

  if (!c) {
    const submit = async (listed) => {
      const btn = $(listed ? '#go' : '#later'), label = btn.textContent;
      const busy = (on) => { $('#go').disabled = $('#later').disabled = on; };
      if (!draft.name.trim()) return fail(new Error('Add your company name.'));
      if (!/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(draft.email.trim())) return fail(new Error('Add a work email we can reach you at.'));
      const owner = addr;
      if (!owner) return fail(new Error('Connect a wallet to sign for this listing. A pasted address can’t sign.'));
      if (draft.addr.trim()) { try { await addPasted(); } catch (err) { return fail(err); } }
      busy(true); btn.textContent = 'Check your wallet…';
      try {
        if (me.wallet !== owner) await api('/api/session', { method: 'POST', body: JSON.stringify(await signedProof(owner)) });
        btn.textContent = listed ? 'Publishing…' : 'Saving…';
        const co = await api('/api/company', { method: 'PUT', body: JSON.stringify(details()) });
        await api('/api/company/wallets', { method: 'POST', body: JSON.stringify({ wallet: owner }) });
        const failed = [];
        for (const a of draft.addrs) await addAddress(a).catch((err) => failed.push(`${short(a)}: ${err.message}`));
        draft.addrs = [];
        if (failed.length) { await connect(); return fail(new Error(`Not added. ${failed.join(' ')} Your listing is saved but not published yet.`)); }
        if (draft.key.trim()) {
          try { await api('/api/company/stripe', { method: 'PUT', body: JSON.stringify({ key: draft.key.trim() }) }); }
          catch (err) { await connect(); return fail(new Error(`Stripe: ${err.message} Your details are saved. Fix the key, then press Connect Stripe.`)); }
        }
        draft.key = '';
        if (!listed) { await connect(); return scrollTo(0, 0); }
        await api('/api/company/publish', { method: 'POST', body: JSON.stringify({ listed: true }) });
        location.hash = `c-${co.slug}`;
      } catch (err) { if (btn.isConnected) { busy(false); btn.textContent = label; } fail(err); }
    };
    $('#form').addEventListener('submit', (e) => { e.preventDefault(); submit(true); });
    $('#later').addEventListener('click', () => submit(false));
    return;
  }
  $('#out').onclick = act(() => api('/api/logout', { method: 'POST' }));
  $('#save').onclick = act(() => api('/api/company', { method: 'PUT', body: JSON.stringify(details()) }));
  $('#addw')?.addEventListener('click', act(async () => api('/api/company/wallets', { method: 'POST', body: JSON.stringify(await signedProof(wallet.state.address)) })));
  document.querySelectorAll('[data-rm]').forEach((b) => b.addEventListener('click', act(() => api(`/api/company/wallets/${b.dataset.rm}`, { method: 'DELETE' }))));
  $('#savestripe')?.addEventListener('click', act(async () => { await api('/api/company/stripe', { method: 'PUT', body: JSON.stringify({ key: draft.key.trim() }) }); draft.key = ''; }));
  $('#rmstripe')?.addEventListener('click', act(() => api('/api/company/stripe', { method: 'DELETE' })));
  $('#pub').onclick = act(() => api('/api/company/publish', { method: 'POST', body: JSON.stringify({ listed: !c.listed }) }));
  if (c.scanning) setTimeout(() => { if (location.hash === '#connect' && !document.activeElement?.matches('input')) connect(); }, 6000);
}

// ---------- routing ----------
const SITE_TITLE = document.title;
async function route() {
  const h = location.hash.slice(1);
  if (ro) { ro.disconnect(); ro = null; }
  $('#nb').classList.toggle('on', h !== 'connect');
  $('#nc').classList.toggle('on', h === 'connect');
  document.title = h === 'connect' ? 'Get listed · ChainMRR' : SITE_TITLE;
  try {
    if (h === 'connect') await connect();
    else if (h.startsWith('c-')) await company(h.slice(2));
    else await board();
  } catch (e) {
    $('#app').innerHTML = `<p class="err" style="padding:40px 0">${e.status === 404 ? 'That page does not exist.' : esc(e.message)} <a href="#board">Back to the leaderboard</a></p>`;
  }
}
let lastAddress;
wallet.onChange((s) => { if (location.hash === '#connect' && s.address !== lastAddress) { lastAddress = s.address; connect(); } });
addEventListener('hashchange', () => { route(); scrollTo(0, 0); });
route();
