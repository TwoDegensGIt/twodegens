// Chats: every chat from a coin you launched, open and closed, with the
// coin's live numbers. Opening one goes to /chats/<id>.

import { requireWallet, fetchChats, setUnread, logoImg } from '/shell.js';
import { getSession, shortAddress } from '/wallet.js';

const $ = (id) => document.getElementById(id);
const REFRESH_MS = 6000;

let chats = null;
let tab = 'open';

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function usd(v) {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const abs = Math.abs(v);
  const [d, s] = abs >= 1e9 ? [1e9, 'B'] : abs >= 1e6 ? [1e6, 'M'] : abs >= 1e3 ? [1e3, 'K'] : [1, ''];
  const n = v / d;
  return `$${!s ? Math.round(n * 100) / 100 : n >= 100 ? Math.round(n) : n.toFixed(n >= 10 ? 1 : 2)}${s}`;
}

function pct(v) {
  if (v === null || v === undefined || !Number.isFinite(v)) return '';
  const a = Math.abs(v);
  return `${v >= 0 ? '+' : '−'}${a >= 100 ? Math.round(a).toLocaleString('en-US') : a.toFixed(1)}%`;
}

function ago(t) {
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (s < 60) return 'now';
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

// Where the chat stands, from your side.
function statusChip(c) {
  if (c.status === 'closed') return el('span', 'chip closed', 'Closed');
  if (c.closedByThem && !c.closedByYou) return el('span', 'chip warn', 'Co-dev closed it');
  if (c.closedByYou) return el('span', 'chip muted', 'You closed it');
  return el('span', 'chip open', 'Open');
}

function row(c) {
  const a = el('a', `chat-row${c.unread && c.status !== 'closed' ? ' unread' : ''}`);
  a.href = `/chats/${c.id}`;
  a.setAttribute('role', 'listitem');

  const pic = el('span', 'cr-pic');
  const img = el('img');
  img.src = c.logo;
  img.alt = '';
  pic.append(img);
  if (c.status !== 'closed') {
    const dot = el('i', `presence${c.themOnline ? ' on' : ''}`);
    dot.title = c.themOnline ? 'Your co-dev is here' : 'Your co-dev is away';
    pic.append(dot);
  }

  const main = el('span', 'cr-main');
  const top = el('span', 'cr-top');
  top.append(el('b', 'cr-name', c.name), el('span', 'tick', `$${c.ticker}`), statusChip(c));
  const who = c.last?.from === 'you' ? 'You: ' : c.last?.from === 'them' ? 'Co-dev: ' : '';
  const last = el('span', 'cr-last', c.last ? `${who}${c.last.text}` : 'No messages');
  const meta = el('span', 'cr-meta');
  const pair = el('span', 'with-logo');
  if (c.pairLogo) pair.append(logoImg(c.pairLogo, 'round', 14));
  pair.append(el('span', 't', c.pairLabel));
  const when = ago(c.launchedAt);
  meta.append(pair, el('span', 'cr-ca', `CA ${shortAddress(c.mint)}`), el('span', null, `launched ${when === 'now' ? 'just now' : `${when} ago`}`));
  main.append(top, last, meta);

  const side = el('span', 'cr-side');
  const m = c.market;
  const change = m?.stats?.['24h']?.change;
  const mc = el('span', 'cr-mc');
  mc.append(el('b', null, usd(m?.mcap)));
  if (change !== null && change !== undefined) mc.append(el('span', `chg ${change >= 0 ? 'up' : 'down'}`, pct(change)));
  const curve = el('span', 'cr-curve');
  const progress = m?.graduated ? 1 : m?.curve?.progress ?? 0;
  const bar = el('span', 'curve-bar mini');
  const fill = el('i');
  fill.style.width = `${progress * 100}%`;
  bar.append(fill);
  curve.append(bar, el('span', null, !m?.found ? 'No trades yet' : m.graduated ? 'Migrated' : `${(progress * 100).toFixed(progress < 0.1 ? 1 : 0)}% curve`));
  const time = el('span', 'cr-time');
  time.append(document.createTextNode(ago(c.lastAt)));
  if (c.unread && c.status !== 'closed') time.append(el('span', 'nav-badge', c.unread > 99 ? '99+' : String(c.unread)));
  side.append(mc, curve, time);

  a.append(pic, main, side);
  return a;
}

function render() {
  const signedIn = !!getSession();
  $('connect').hidden = signedIn;
  $('tabs').hidden = !signedIn;
  if (!signedIn) {
    $('list').replaceChildren();
    $('empty').hidden = true;
    return;
  }
  if (!chats) return; // first load still running
  const open = chats.filter((c) => c.status !== 'closed');
  const closed = chats.filter((c) => c.status === 'closed');
  $('openCount').textContent = open.length || '';
  $('closedCount').textContent = closed.length || '';
  document.querySelectorAll('#tabs .tab').forEach((b) => b.classList.toggle('on', b.dataset.tab === tab));
  const shown = tab === 'open' ? open : closed;
  $('list').replaceChildren(...shown.map(row));
  $('empty').hidden = shown.length > 0;
  $('emptyTitle').textContent = tab === 'open' ? 'No open chats' : 'No closed chats';
  $('emptyText').textContent = tab === 'open'
    ? 'Launch a coin with another dev and your chat with them lands here.'
    : 'Chats you and your co-dev both closed stay here to read.';
  setUnread(chats);
}

async function load() {
  if (!getSession() || document.hidden) return render();
  try {
    chats = await fetchChats();
  } catch {
    /* keep showing the last list */
  }
  render();
}

$('tabs').addEventListener('click', (e) => {
  const b = e.target.closest('[data-tab]');
  if (!b) return;
  tab = b.dataset.tab;
  render();
});
$('connectBtn').onclick = () => requireWallet().catch(() => {});
window.addEventListener('twodevs:session', () => {
  chats = null;
  load();
});
document.addEventListener('visibilitychange', load);
setInterval(load, REFRESH_MS);
load();
