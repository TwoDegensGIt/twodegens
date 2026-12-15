// Shared chrome for every page: top nav, mobile tab bar, theme toggle,
// wallet button, wallet picker and wallet menu.

import { listWallets, onWalletsChange, getSession, signIn, clearSession, shortAddress } from './wallet.js';

// The TwoDegens X profile.
export const X_URL = 'https://x.com/twodegensX';

const ICONS = {
  x: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"/></svg>',
  sun: '<svg viewBox="0 0 24 24" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></g></svg>',
  moon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>',
  launch: '<svg viewBox="0 0 24 24" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="7" r="3.5"/><path d="M8 10.5V21M8 16h3M8 19.5h2.5"/><circle cx="16" cy="7" r="3.5"/><path d="M16 10.5V21M16 16h-3M16 19.5h-2.5"/></g></svg>',
  feed: '<svg viewBox="0 0 24 24" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="3" y="4" width="18" height="5" rx="1.5"/><rect x="3" y="15" width="18" height="5" rx="1.5"/></g></svg>',
  chats: '<svg viewBox="0 0 24 24" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M4 5h11a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H9l-4 3.5V15H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z"/><path d="M17 9h3a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2h-1v2.5L16 19h-4"/></g></svg>',
  home: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M3.5 10.5 12 4l8.5 6.5V20a1 1 0 0 1-1 1h-5v-6h-5v6h-5a1 1 0 0 1-1-1z"/></svg>',
  how: '<svg viewBox="0 0 24 24" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5v.5"/></g></svg>',
  close: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M6 6l12 12M18 6L6 18"/></svg>',
  copy: '<svg viewBox="0 0 24 24" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h8"/></g></svg>',
  out: '<svg viewBox="0 0 24 24" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 4h4a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-4M10 16l-4-4 4-4M6 12h10"/></g></svg>',
};

export const SOCIAL_ICONS = {
  website: '<svg viewBox="0 0 24 24" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.6 3.8 5.6 3.8 9s-1.3 6.4-3.8 9c-2.5-2.6-3.8-5.6-3.8-9S9.5 5.6 12 3z"/></g></svg>',
  twitter: ICONS.x,
  telegram: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M21.4 4.1 2.9 11.3c-1.3.5-1.2 1.3-.2 1.6l4.7 1.5 1.8 5.6c.2.6.4.8.9.8.4 0 .6-.2.9-.4l2.3-2.2 4.7 3.5c.9.5 1.5.2 1.7-.8l3.1-14.6c.3-1.3-.5-1.9-1.4-1.6zM8.6 14l9.3-5.9c.4-.3.8-.1.5.2l-7.7 7-.3 3.2-1.8-4.5z"/></svg>',
};

// Icon links for a coin's website, X and Telegram (https links only).
// A pair or charity logo. kind: 'round' (tokens) or 'tile' (charities).
// If the file is missing the image just removes itself.
export function logoImg(src, kind = 'round', size = 18) {
  const img = document.createElement('img');
  img.className = `logo-img ${kind}`;
  img.alt = '';
  img.width = img.height = size;
  img.decoding = 'async';
  img.onerror = () => img.remove();
  if (src) img.src = src;
  return img;
}

// Text with a logo in front of it.
export function withLogo(text, src, kind) {
  const span = document.createElement('span');
  span.className = 'with-logo';
  if (src) span.append(logoImg(src, kind));
  const t = document.createElement('span');
  t.className = 't';
  t.textContent = text;
  span.append(t);
  return span;
}

export function socialLinks(coin, { stop = false } = {}) {
  const box = document.createElement('div');
  box.className = 'socials';
  for (const [field, label] of [['website', 'Website'], ['twitter', 'X'], ['telegram', 'Telegram']]) {
    const url = coin?.[field];
    if (typeof url !== 'string' || !url.startsWith('https://')) continue;
    const a = document.createElement('a');
    a.className = 'social';
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer nofollow';
    a.title = `${label}: ${url.replace(/^https:\/\//, '')}`;
    a.setAttribute('aria-label', a.title);
    a.innerHTML = SOCIAL_ICONS[field];
    if (stop) a.addEventListener('click', (e) => e.stopPropagation());
    box.append(a);
  }
  return box;
}

// The nav: the two rooms, then the rest. Phones get a tab bar with Home,
// where the two rooms are, instead.
const PAGES = [
  { href: '/launch', id: 'launch', label: 'Launch' },
  { href: '/duel', id: 'duel', label: 'Chat &amp; Duel' },
  { href: '/feed', id: 'feed', label: 'Feed', icon: 'feed' },
  { href: '/chats', id: 'chats', label: 'Chats', icon: 'chats' },
  { href: '/how', id: 'how', label: 'How it works', icon: 'how' },
];
const TABS = [{ href: '/', id: 'home', label: 'Home', icon: 'home' }, ...PAGES.filter((p) => p.icon)];

const INSTALL = [
  { name: 'Phantom', url: 'https://phantom.com/' },
  { name: 'Solflare', url: 'https://solflare.com/' },
  { name: 'Backpack', url: 'https://backpack.app/' },
];

const page = document.body.dataset.page;
// The room page serves all three modes; an open chat (/chats/<id>) belongs under Chats.
const current = location.pathname.startsWith('/chats') ? 'chats' : page === 'launch' ? document.body.dataset.mode : page;
const $ = (id) => document.getElementById(id);

// ---------- Nav ----------

const nav = $('nav');
nav.className = 'nav';
nav.innerHTML = `
  <a class="brand" href="/" aria-label="TwoDegens home"><img src="/logo.svg#header" alt=""><span>Two<span>Degens</span></span></a>
  <nav class="nav-links" aria-label="Main">
    ${PAGES.map((p) => `<a href="${p.href}"${p.id === current ? ' class="on" aria-current="page"' : ''}>${p.id === 'how' ? 'How<span class="wide-only">\u00a0it works</span>' : p.label}${p.id === 'chats' ? '<span class="nav-badge" data-unread hidden></span>' : ''}</a>`).join('')}
  </nav>
  <div class="nav-slot" id="navSlot"></div>
  <div class="nav-right">
    <button id="passportBtn" type="button" aria-label="Passport" title="Passport"><img src="/passport.svg" alt=""><span>Passport</span></button>
    <a class="icon-btn" href="${X_URL}" target="_blank" rel="noopener" aria-label="TwoDegens on X">${ICONS.x}</a>
    <button class="icon-btn" id="themeBtn" type="button"></button>
    <div class="wallet-wrap">
      <button class="btn btn-primary" id="walletBtn" type="button"></button>
      <div class="menu" id="walletMenu" hidden>
        <div class="menu-head" id="menuAddress"></div>
        <button type="button" id="copyAddress">${ICONS.copy}<span>Copy address</span></button>
        <button type="button" id="disconnect">${ICONS.out}<span>Disconnect</span></button>
      </div>
    </div>
  </div>`;

if (page !== 'launch') {
  const tabbar = document.createElement('nav');
  tabbar.className = 'tabbar';
  tabbar.setAttribute('aria-label', 'Main');
  tabbar.innerHTML = TABS.map(
    (p) => `<a href="${p.href}"${p.id === current ? ' class="on" aria-current="page"' : ''}>${ICONS[p.icon]}<span>${p.id === 'how' ? 'How' : p.label}</span>${p.id === 'chats' ? '<i class="nav-badge" data-unread hidden></i>' : ''}</a>`,
  ).join('');
  document.body.append(tabbar);
}

export function navSlot() {
  return $('navSlot');
}
const passportModule=()=>import('/passport.js');
$('passportBtn').onclick=async()=> (await passportModule()).openPassport(requireWallet);
window.addEventListener('td:passport',async e=>(await passportModule()).notifyPassport(e.detail));

// ---------- Theme ----------

function renderTheme() {
  const dark = document.documentElement.dataset.theme !== 'light';
  const btn = $('themeBtn');
  btn.innerHTML = dark ? ICONS.sun : ICONS.moon;
  btn.setAttribute('aria-label', dark ? 'Switch to light mode' : 'Switch to dark mode');
}

$('themeBtn').onclick = () => {
  const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
  document.documentElement.dataset.theme = next;
  localStorage.setItem('twodevs.theme', next);
  renderTheme();
};
renderTheme();

// ---------- Wallet button + menu ----------

function hue(address) {
  let h = 0;
  for (const c of address) h = (h * 31 + c.charCodeAt(0)) % 360;
  return h;
}

function renderWalletButton() {
  const s = getSession();
  const btn = $('walletBtn');
  btn.replaceChildren();
  if (s) {
    btn.className = 'btn btn-wallet';
    const dot = document.createElement('span');
    dot.className = 'avatar';
    dot.style.background = `linear-gradient(135deg, hsl(${hue(s.address)} 80% 60%), hsl(${(hue(s.address) + 90) % 360} 80% 45%))`;
    const label = document.createElement('span');
    label.textContent = shortAddress(s.address);
    btn.append(dot, label);
    btn.setAttribute('aria-label', `Wallet ${s.address}`);
    $('menuAddress').textContent = shortAddress(s.address);
  } else {
    btn.className = 'btn btn-primary';
    btn.textContent = 'Connect wallet';
    btn.removeAttribute('aria-label');
    $('walletMenu').hidden = true;
  }
}

$('walletBtn').onclick = (e) => {
  e.stopPropagation();
  if (getSession()) $('walletMenu').hidden = !$('walletMenu').hidden;
  else openWalletModal();
};

$('copyAddress').onclick = async () => {
  const s = getSession();
  if (!s) return;
  try {
    await navigator.clipboard.writeText(s.address);
    $('copyAddress').querySelector('span').textContent = 'Copied';
    setTimeout(() => { $('copyAddress').querySelector('span').textContent = 'Copy address'; }, 1200);
  } catch {
    /* clipboard blocked */
  }
};

$('disconnect').onclick = () => {
  $('walletMenu').hidden = true;
  clearSession();
};

document.addEventListener('click', (e) => {
  if (!e.target.closest('.wallet-wrap')) $('walletMenu').hidden = true;
});

window.addEventListener('twodevs:session', renderWalletButton);
window.addEventListener('storage', (e) => {
  if (e.key === 'twodevs.session') window.dispatchEvent(new CustomEvent('twodevs:session', { detail: getSession() }));
});
renderWalletButton();

// ---------- Wallet picker ----------

const modal = document.createElement('dialog');
modal.className = 'modal wallet-modal';
modal.setAttribute('aria-labelledby', 'walletTitle');
modal.innerHTML = `
  <div class="modal-head">
    <h2 id="walletTitle"><svg class="sticker" aria-hidden="true"><use href="/room-icons.svg#purse"/></svg>Connect a wallet</h2>
    <button class="icon-btn" type="button" id="modalClose" aria-label="Close">${ICONS.close}</button>
  </div>
  <p class="modal-sub">Choose a Solana wallet and sign a message to verify ownership. No transaction or fee.</p>
  <div class="wallet-list" id="walletList"></div>
  <p class="modal-status" id="walletStatus" role="status"></p>`;
document.body.append(modal);

let pending = [];
let busy = false;

function setStatus(text, error = false) {
  const el = $('walletStatus');
  el.textContent = text;
  el.classList.toggle('error', error);
}

function walletRow(tag, name, icon, note) {
  const row = document.createElement(tag);
  row.className = 'wallet-row';
  const img = document.createElement(icon ? 'img' : 'span');
  img.className = 'wallet-icon';
  if (icon) {
    img.src = icon;
    img.alt = '';
  } else {
    img.textContent = name[0];
  }
  const label = document.createElement('span');
  label.className = 'wallet-name';
  label.textContent = name;
  const tagEl = document.createElement('span');
  tagEl.className = 'wallet-note';
  tagEl.textContent = note;
  row.append(img, label, tagEl);
  return row;
}

function renderWalletList() {
  const list = $('walletList');
  list.replaceChildren();
  const found = listWallets();
  if (!found.length) {
    const empty = document.createElement('p');
    empty.className = 'no-wallet';
    empty.textContent = 'No Solana wallet found in this browser. Install one, then come back:';
    list.append(empty);
    for (const w of INSTALL) {
      const row = walletRow('a', w.name, null, 'Install');
      row.href = w.url;
      row.target = '_blank';
      row.rel = 'noopener';
      list.append(row);
    }
    return;
  }
  for (const w of found) {
    const row = walletRow('button', w.name, w.icon, 'Detected');
    row.type = 'button';
    row.onclick = () => connectWith(w);
    list.append(row);
  }
}

async function connectWith(w) {
  if (busy) return;
  busy = true;
  modal.querySelectorAll('.wallet-row').forEach((r) => { r.disabled = true; });
  setStatus(`Check ${w.name} to approve and sign in…`);
  try {
    const session = await signIn(w);
    setStatus('');
    modal.close();
    pending.forEach((p) => p.resolve(session));
    pending = [];
  } catch (err) {
    const rejected = /reject|denied|cancel/i.test(String(err?.message || err));
    setStatus(rejected ? 'You rejected the request in your wallet.' : err?.message || 'Could not connect. Try again.', true);
  } finally {
    busy = false;
    modal.querySelectorAll('.wallet-row').forEach((r) => { r.disabled = false; });
  }
}

export function openWalletModal() {
  setStatus('');
  renderWalletList();
  if (!modal.open) modal.showModal();
}

$('modalClose').onclick = () => modal.close();
modal.addEventListener('click', (e) => {
  if (e.target === modal) modal.close();
});
modal.addEventListener('close', () => {
  if (getSession()) return;
  pending.forEach((p) => p.reject(new Error('closed')));
  pending = [];
});
onWalletsChange(() => {
  if (modal.open && !busy) renderWalletList();
});

// Resolves with the session, asking the dev to connect first if needed.
export function requireWallet() {
  const s = getSession();
  if (s) return Promise.resolve(s);
  return new Promise((resolve, reject) => {
    pending.push({ resolve, reject });
    openWalletModal();
  });
}

// ---------- Unread chats badge ----------

// Your launched chats, from the server. Shared with the Chats page.
export async function fetchChats() {
  const s = getSession();
  if (!s) return null;
  const res = await fetch('/api/chats', { headers: { authorization: `Bearer ${s.token}` } });
  if (res.status === 401) {
    clearSession(); // the server no longer knows this session
    return null;
  }
  if (!res.ok) throw new Error(`chats ${res.status}`);
  return res.json();
}

export function setUnread(list) {
  const n = (list ?? []).filter((c) => c.status !== 'closed').reduce((sum, c) => sum + c.unread, 0);
  document.querySelectorAll('[data-unread]').forEach((b) => {
    b.hidden = !n;
    b.textContent = n > 99 ? '99+' : String(n);
  });
}

// Also called by the room once it has opened a chat (opening marks it read).
export async function pollUnread() {
  if (page === 'chats' || document.hidden || !getSession()) return; // the Chats page keeps it current itself
  try {
    setUnread(await fetchChats());
  } catch {
    /* offline: keep the last count */
  }
}
pollUnread();
setInterval(pollUnread, 20_000);
document.addEventListener('visibilitychange', pollUnread);
window.addEventListener('twodevs:session', (e) => (e.detail ? pollUnread() : setUnread([])));
