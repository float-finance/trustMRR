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

async function api(path, opts = {}) {
  const res = await fetch(path, { ...opts, headers: { 'content-type': 'application/json', ...(opts.headers ?? {}) }, credentials: 'same-origin' });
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
  <div class="scroll"><table class="stack"><thead><tr><th>#</th><th>Company</th><th class="num">30 days</th><th class="num">MoM</th><th>Split</th><th class="num">Payers</th><th class="num">Top payer</th><th class="hide-m">12 months</th></tr></thead><tbody id="rows"></tbody></table></div>`;
  const ranked = companies.map((c, i) => ({ c, r: i + 1 }));
  const rows = () => {
    const k = { rev: (c) => c.revenue, growth: (c) => (c.previous ? c.revenue / c.previous : 0), payers: (c) => c.payers }[sort];
    document.querySelectorAll('.seg button').forEach((b) => b.classList.toggle('on', b.dataset.s === sort));
    const shown = ranked.filter((x) => x.c.name.toLowerCase().includes(q.toLowerCase())).sort((a, b) => k(b.c) - k(a.c));
    $('#rows').innerHTML = shown.length ? shown.map(({ c, r }) => `<tr class="row" data-go="${esc(c.slug)}" tabindex="0">
      <td class="rk">${r}</td><td class="co"><b>${esc(c.name)}<span class="src">${c.has_wallets ? SOL : ''}${c.has_stripe ? STR : ''}</span></b><small>${esc(c.what ?? '')}</small></td>
      <td class="num" data-l="30 days"><span class="rev">${money(c.revenue)}</span></td>
      <td class="num chg" data-l="MoM">${esc(chg(c.revenue, c.previous))}</td>
      <td data-l="Split">${split(c)}</td><td class="num" data-l="Payers">${c.payers}</td>
      <td class="num" data-l="Top payer" style="${c.top_payer_share > 0.5 ? 'color:var(--warn)' : ''}">${pct(c.top_payer_share)}</td>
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
  const items = c.sources.wallets.map((w) => `<li><span>${SOL} <span class="mono">${esc(short(w.address))}</span></span>${when(w)}</li>`);
  if (c.sources.stripe) items.push(`<li><span>${STR} Stripe</span>${when(c.sources.stripe)}</li>`);
  return `<ul class="cov">${items.join('') || '<li><small>Nothing connected.</small></li>'}</ul>`;
}
async function company(slug) {
  const c = await api(`/api/companies/${encodeURIComponent(slug)}`);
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
    g += `<text x="${L + 11 * bw + bw / 2}" y="${y(tots[11]) - 7}" text-anchor="end" style="fill:var(--ink);font-weight:600">${money(tots[11])}</text>`;
    s.innerHTML = g;
  };
  ro = new ResizeObserver(draw);
  ro.observe(s);
}

// ---------- owner setup ----------
let me = null, devLogin = false, msg = '';
async function signedProof(addr) {
  const n = await api('/api/nonce');
  const fallbackMessage = [n.header, `wallet: ${addr}`, `nonce: ${n.nonce}`, `issued_at: ${n.issued_at}`, 'This proves you own this wallet. It moves no funds.'].join('\n');
  const p = await wallet.state.prove({ nonce: n.nonce, issued_at: n.issued_at, fallbackMessage });
  const sig = p.signature instanceof Uint8Array ? btoa(String.fromCharCode(...p.signature)) : p.signature;
  return { wallet: addr, kind: p.kind, message: p.message, signature: sig };
}
async function connect() {
  devLogin = (await api('/api/nonce')).dev_login;
  me = await api('/api/me');
  if (!me.wallet) me = null;
  const w = wallet.state;
  if (!me) {
    $('#app').innerHTML = `<section class="head" style="grid-template-columns:minmax(0,1fr)"><div><h1>Get on the board.</h1>
      <p class="lead">Sign in with the wallet you get paid into. We do the counting.</p></div></section>
      <div class="steps"><div class="step"><h3>${SOL} Sign in</h3><p>${w?.address ? `Connected: <span class="mono">${esc(short(w.address))}</span>` : 'Connect a Solana wallet. Signing moves no funds.'}</p>
      <div class="row2"><button class="btn" id="signin">${w?.address ? 'Sign in' : 'Connect wallet'}</button>${w?.address ? '<button class="link" id="switch">Use another wallet</button>' : ''}</div>
      ${devLogin ? '<label for="dw">Dev sign-in (DEV_LOGIN)</label><div class="row2"><input class="in mono" id="dw" placeholder="Any Solana address" style="max-width:420px"><button class="btn ghost" id="dsign">Sign in</button></div>' : ''}
      <div class="err" id="err" role="status">${esc(msg)}</div></div></div>`;
    $('#signin').onclick = async () => {
      if (!wallet.state?.address) return wallet.state?.open();
      try { await api('/api/session', { method: 'POST', body: JSON.stringify(await signedProof(wallet.state.address)) }); msg = ''; connect(); }
      catch (e) { $('#err').textContent = e.message; }
    };
    $('#switch')?.addEventListener('click', async () => { await wallet.state.disconnect(); wallet.state?.open(); });
    $('#dsign')?.addEventListener('click', async () => {
      try { await api('/api/session', { method: 'POST', body: JSON.stringify({ wallet: $('#dw').value.trim(), dev: true }) }); connect(); }
      catch (e) { $('#err').textContent = e.message; }
    });
    return;
  }
  const c = me.company;
  const walletRows = (c?.sources.wallets ?? []).map((x) => `<li><span>${SOL} <span class="mono">${esc(short(x.address))}</span></span><span class="row2"><small class="${x.status === 'failed' ? 'late' : 'muted'}">${x.status === 'done' ? `Read ${day(x.at)}` : x.status === 'failed' ? `Failed: ${esc(x.error)}` : 'Reading history…'}</small><button class="link" data-rm="${esc(x.address)}">Remove</button></span></li>`).join('');
  const st = c?.sources.stripe;
  const canAdd = w?.address && !(c?.sources.wallets ?? []).some((x) => x.address === w.address);
  $('#app').innerHTML = `<section class="head" style="grid-template-columns:minmax(0,1fr)"><div><h1>${c ? esc(c.name) : 'Get on the board.'}</h1>
    <p class="lead">Signed in as <span class="mono">${esc(short(me.wallet))}</span>. <button class="link" id="out">Sign out</button>${c ? ` · <a href="#c-${esc(c.slug)}">View page</a>` : ''}</p></div></section>
  <div class="steps">
    <div class="step ${c ? 'done' : ''}"><h3>1. Company</h3>
      <label for="fn">Name</label><input class="in" id="fn" value="${esc(c?.name ?? '')}" placeholder="Acme Payments" maxlength="60">
      <label for="fw">What it does</label><input class="in" id="fw" value="${esc(c?.what ?? '')}" placeholder="Stablecoin payroll" maxlength="60">
      <label for="fu">Website</label><input class="in" id="fu" value="${esc(c?.url ?? '')}" placeholder="acme.com" maxlength="120">
      <label class="chk"><input type="checkbox" id="fp" ${c?.show_payers === false ? '' : 'checked'}> Show who paid</label>
      <button class="btn" id="save">${c ? 'Save' : 'Continue'}</button></div>
    ${c ? `
    <div class="step ${c.sources.wallets.length ? 'done' : ''}"><h3>${SOL} 2. Wallets</h3><p>Sign once per wallet. To add another, switch accounts in your wallet and sign again.</p>
      <div class="row2">${w?.address ? `<button class="btn" id="addw" ${canAdd ? '' : 'disabled'}>${canAdd ? `Add ${esc(short(w.address))}` : 'Connected wallet added'}</button><button class="link" id="switch">Switch wallet</button>` : '<button class="btn" id="conn">Connect wallet</button>'}</div>
      ${devLogin ? '<div class="row2" style="margin-top:10px"><input class="in mono" id="dwa" placeholder="Dev: any Solana address" style="max-width:420px"><button class="btn ghost" id="dadd" style="margin-top:0">Add</button></div>' : ''}
      <ul class="list">${walletRows}</ul></div>
    <div class="step ${st ? 'done' : ''}"><h3>${STR} 3. Stripe</h3><p>Optional. In Stripe, go to Developers → API keys → Create restricted key. Give it Read on Charges, Disputes and Balance, nothing else, then paste it here. We can't move money with it.</p>
      ${st ? `<ul class="list"><li><span>Connected</span><span class="row2"><small class="${st.status === 'failed' ? 'late' : 'muted'}">${st.status === 'done' ? `Read ${day(st.at)}` : st.status === 'failed' ? `Failed: ${esc(st.error)}` : 'Reading charges…'}</small><button class="link" id="rmstripe">Disconnect</button></span></li></ul>`
        : '<label for="fk">Restricted key</label><input class="in mono" id="fk" placeholder="rk_live_…" autocomplete="off" spellcheck="false"><button class="btn ghost" id="savestripe">Connect Stripe</button>'}</div>
    <div class="step ${c.listed ? 'done' : ''}"><h3>4. Publish</h3><p>${c.listed ? 'You are on the board.' : 'Totals are always public once you publish.'}</p>
      <button class="btn ${c.listed ? 'ghost' : ''}" id="pub">${c.listed ? 'Take off the board' : 'Publish'}</button></div>` : ''}
    <div class="err" id="err" role="status">${esc(msg)}</div>
  </div>`;
  msg = '';
  const fail = (e) => { $('#err').textContent = e.message; };
  const act = (fn) => async () => { try { await fn(); connect(); } catch (e) { fail(e); } };
  $('#out').onclick = act(() => api('/api/logout', { method: 'POST' }));
  $('#save').onclick = act(() => api('/api/company', { method: 'PUT', body: JSON.stringify({ name: $('#fn').value, what: $('#fw').value, url: $('#fu').value, show_payers: $('#fp').checked }) }));
  if (!c) return;
  $('#conn')?.addEventListener('click', () => wallet.state?.open());
  $('#switch')?.addEventListener('click', async () => { await wallet.state.disconnect(); wallet.state?.open(); });
  $('#addw')?.addEventListener('click', act(async () => api('/api/company/wallets', { method: 'POST', body: JSON.stringify(await signedProof(wallet.state.address)) })));
  $('#dadd')?.addEventListener('click', act(() => api('/api/company/wallets', { method: 'POST', body: JSON.stringify({ wallet: $('#dwa').value.trim(), dev: true }) })));
  document.querySelectorAll('[data-rm]').forEach((b) => b.addEventListener('click', act(() => api(`/api/company/wallets/${b.dataset.rm}`, { method: 'DELETE' }))));
  $('#savestripe')?.addEventListener('click', act(() => api('/api/company/stripe', { method: 'PUT', body: JSON.stringify({ key: $('#fk').value }) })));
  $('#rmstripe')?.addEventListener('click', act(() => api('/api/company/stripe', { method: 'DELETE' })));
  $('#pub').onclick = act(() => api('/api/company/publish', { method: 'POST', body: JSON.stringify({ listed: !c.listed }) }));
  // While history is being read, refresh the statuses.
  if (c.scanning) setTimeout(() => { if (location.hash === '#connect' && !document.activeElement?.matches('input')) connect(); }, 6000);
}

// ---------- routing ----------
async function route() {
  const h = location.hash.slice(1);
  if (ro) { ro.disconnect(); ro = null; }
  $('#nb').classList.toggle('on', h !== 'connect');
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
