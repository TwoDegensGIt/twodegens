// The buyback-and-burn admin page: what the burner is doing, its rounds, and
// Start / Stop / Test run. The server only answers the developer and
// platform wallets (ADMIN_WALLETS).

import { requireWallet } from '/shell.js';
import { getSession, clearSession, shortAddress } from '/wallet.js';

const $ = (id) => document.getElementById(id);
const REFRESH_MS = 5000;
let status = null;
let acting = false;

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

const sol = (lamports) => {
  if (lamports === null || lamports === undefined) return '—';
  const v = lamports / 1e9;
  return `${v >= 100 ? v.toFixed(1) : v >= 1 ? v.toFixed(3) : v.toFixed(4)} SOL`;
};
const usd = (v) => (v === null || v === undefined ? '—' : `$${v.toFixed(2)}`);
function tokens(raw, decimals = 6) {
  const v = Number(BigInt(raw ?? '0') / 10n ** BigInt(Math.max(0, decimals - 2))) / 100;
  const [d, s] = v >= 1e9 ? [1e9, 'B'] : v >= 1e6 ? [1e6, 'M'] : v >= 1e3 ? [1e3, 'K'] : [1, ''];
  return `${(v / d).toFixed(v / d >= 100 || !s ? 0 : 2)}${s}`;
}
function ago(t) {
  if (!t) return '';
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

async function api(method = 'GET', body = null) {
  const s = getSession();
  const res = await fetch('/api/burn', {
    method,
    headers: { authorization: `Bearer ${s?.token ?? ''}`, ...(body && { 'content-type': 'application/json' }) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) clearSession();
  if (!res.ok) throw Object.assign(new Error(data.error || `Error ${res.status}`), { status: res.status });
  return data;
}

function show(which) {
  for (const id of ['body', 'connect', 'denied']) $(id).hidden = id !== which;
  $('actions').hidden = which !== 'body';
  $('state').hidden = which !== 'body';
}

function link(text, href) {
  if (!href) return el('span', null, text);
  const a = el('a', null, text);
  a.href = href;
  a.target = '_blank';
  a.rel = 'noopener';
  return a;
}

function render() {
  const s = status;
  if (!s) return;
  show('body');
  const busy = s.busy === 'sending' ? 'Sending a round…' : s.busy === 'confirming' ? 'Waiting for a round to land…' : s.busy === 'checking' ? 'Checking…' : null;
  $('state').textContent = s.running ? 'Running' : 'Stopped';
  $('state').className = `burn-state ${s.running ? 'on' : 'off'}`;
  $('toggleBtn').textContent = s.running ? 'Stop' : 'Start';
  $('toggleBtn').className = `btn ${s.running ? 'btn-outline burn-stop' : 'btn-primary'}`;
  $('toggleBtn').disabled = acting || (!s.running && !!s.problem);
  $('testBtn').disabled = acting || !!s.busy || !s.mint;

  $('problem').hidden = !s.problem;
  $('problem').textContent = s.problem ?? '';
  const note = busy ?? s.last?.note;
  $('note').hidden = !note;
  $('note').textContent = note ? `${note}${s.last?.at && !busy ? ` · ${ago(s.last.at)}` : ''}` : '';

  const last = s.last;
  $('waiting').textContent = last?.usd !== null && last?.usd !== undefined ? usd(last.usd) : last ? sol(last.claimable) : '—';
  $('bar').style.width = `${Math.min(100, last?.usd ? (last.usd / s.minUsd) * 100 : 0)}%`;
  $('waitingSub').textContent = last
    ? `${sol(last.claimable)} of creator fees · burns at ${usd(s.minUsd)}${last.solUsd ? ` · SOL ${usd(last.solUsd)}` : ''}`
    : `Burns at ${usd(s.minUsd)}. Not checked yet.`;
  const decimals = s.recent.find((r) => r.decimals)?.decimals ?? 6;
  $('burned').textContent = s.totals.rounds ? tokens(s.totals.tokens, decimals) : '0';
  $('burnedSub').textContent = `tokens, in ${s.totals.rounds} round${s.totals.rounds === 1 ? '' : 's'}`;
  $('spent').textContent = sol(s.totals.spent);
  $('spentSub').textContent = `${sol(s.totals.claimed)} claimed · ${sol(s.carry)} carried to the next round`;

  const setup = $('setup');
  setup.replaceChildren();
  const row = (k, v) => {
    const dd = el('dd');
    dd.append(v);
    setup.append(el('dt', null, k), dd);
  };
  const explorer = (kind, a) => (a ? `https://solscan.io/${kind}/${a}` : null);
  row('Developer wallet', link(shortAddress(s.owner), explorer('account', s.owner)));
  row('Coin', s.mint ? link(shortAddress(s.mint), explorer('token', s.mint)) : el('span', 'burn-missing', 'Not set (BURN_MINT)'));
  row('Private key', el('span', s.keyLoaded ? null : 'burn-missing', s.keyLoaded ? 'Loaded' : 'Missing (DEV_WALLET_SECRET)'));
  row('Burns when fees reach', el('span', null, usd(s.minUsd)));
  row('Checks every', el('span', null, `${s.checkSeconds}s`));
  if (s.changed) row(s.changed.running ? 'Started' : 'Stopped', el('span', null, `${ago(s.changed.at)} by ${s.changed.by}`));

  const list = $('rounds');
  list.replaceChildren(...s.recent.map((r) => {
    const item = el('div', 'burn-round');
    item.setAttribute('role', 'listitem');
    item.append(
      el('span', `burn-status ${r.status}`, { confirmed: 'Burned', sent: 'Sending', failed: 'Failed', expired: 'Expired' }[r.status] ?? r.status),
      el('span', 'burn-what', r.status === 'confirmed'
        ? `${tokens(r.tokens, r.decimals)} tokens for ${sol(r.spent)}`
        : r.error ?? `${tokens(r.tokens, r.decimals)} tokens, up to ${sol(r.budget)}`),
      el('span', 'burn-when', ago(r.at)),
      r.url ? link('Solscan', r.url) : el('span'),
    );
    return item;
  }));
  $('noRounds').hidden = s.recent.length > 0;
}

async function load() {
  if (!getSession()) {
    show('connect');
    return;
  }
  if (document.hidden && status) return;
  try {
    status = await api();
    render();
  } catch (err) {
    if (err.status === 401) show('connect');
    else if (err.status === 403) {
      $('deniedText').textContent = err.message;
      show('denied');
    }
  }
}

async function act(action) {
  acting = true;
  render();
  try {
    status = await api('POST', { action });
  } catch (err) {
    status = { ...status, last: { ...(status?.last ?? {}), note: err.message, at: Date.now() } };
  } finally {
    acting = false;
    render();
  }
}

$('toggleBtn').onclick = () => act(status?.running ? 'stop' : 'start');
$('testBtn').onclick = () => act('test');
$('connectBtn').onclick = () => requireWallet().catch(() => {});
window.addEventListener('twodevs:session', () => {
  status = null;
  load();
});
load();
setInterval(load, REFRESH_MS);
