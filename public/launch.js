// Room client for both rooms. The server decides everything; this file
// renders what it sends and passes along what you click or type.
//   /launch  agree on a coin with a random dev and launch it
//   /duel    Chat & Duel: chat with a stranger, and play 1v1 games for a stake
//            (game cards and the duel panel are in duel.js)
//
// /launch matches you with a random dev. Nothing is voted on: every choice
// (a card, a logo tile) can be ticked, and it locks when both devs tick it.
// Once the coin launches, the room becomes a chat at /chats/<id> that stays
// open until you both close it.

import { navSlot, requireWallet, socialLinks, SOCIAL_ICONS, logoImg, withLogo, pollUnread } from '/shell.js';
import { getSession, clearSession, shortAddress, getSigner, walletError, fromBase64, toBase64 } from '/wallet.js';
import { createDuel } from '/duel.js';

const $ = (id) => document.getElementById(id);

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

// The mode comes from the path; an open launched chat (/chats/<id>) is a launch room.
const MODE = document.body.dataset.mode;
const PEER = { launch: 'Co-dev', duel: 'Stranger' }[MODE];
const YOUR_PEER = { launch: 'Your co-dev', duel: 'The stranger' }[MODE];
document.title = { launch: 'Launch room', duel: 'Chat & Duel' }[MODE] + ' · TwoDegens';
const ADULT_KEY = 'twodevs.adult';

const state = {
  ws: null,
  config: null,
  you: null,
  them: null,
  endsAt: null,
  startedAt: null,
  phase: 'connecting', // connect | connecting | gate | searching | room | ended | gone
  messages: new Map(),
  draft: {},
  picks: {}, // field -> { A: {key, msg, i} | null, B: ... }
  locked: {}, // field -> key of the value both devs ticked
  settingsMsg: null, // the settings card the panel shows
  replyTo: null,
  keys: { A: false, B: false },
  keyDeadline: null,
  // The launch once both keys turn: { stage, signed, creator, deadline }
  launching: null,
  launchTx: null, // the transaction for this dev's wallet to sign
  walletBusy: false,
  launched: null,
  logosLeft: 10,
  skipArmed: false,
  skipTimer: null,
  typingUntil: 0,
  lastTypingSent: 0,
  drawing: { me: false, them: false },
  // Launched chats
  chatId: location.pathname.match(/^\/chats\/([\w-]+)$/)?.[1] ?? null,
  status: 'drafting', // drafting | launched | closed
  closedBy: { A: false, B: false },
  online: { A: true, B: true },
  devs: { A: null, B: null },
  market: null,
  history: [], // [time, market cap] samples for the chart
  tf: '24h',
  closeArmed: false,
};

const box = $('messages');
const input = $('input');
const touch = matchMedia('(hover: none)').matches;

// Timer and draft toggle live in the top nav.
const timerEl = el('div', 'timer', '--:--');
timerEl.id = 'timer';
const draftToggle = el('button', 'btn btn-ghost sm draft-toggle');
draftToggle.type = 'button';
draftToggle.append(document.createTextNode(MODE === 'duel' ? 'Score ' : 'Draft '), el('b', 'mono', MODE === 'duel' ? '0–0' : '0/6'));
navSlot().append(timerEl, draftToggle);

// The side panel for this mode: the coin draft, or the duel panel. Talk has none.
const sidePanel = () => $(MODE === 'duel' ? 'duelPanel' : 'panel');

const duelUI = createDuel({
  state,
  send,
  el,
  $,
  tickMarks,
  peer: PEER,
  yourPeer: YOUR_PEER,
  closePanel: () => $('duelPanel').classList.remove('open'),
});

// ---------- Connection ----------

function connect() {
  // The socket opens before sign-in too, so the draft panel gets its pairs
  // and charities; matching waits for the wallet.
  if (state.ws && state.ws.readyState <= WebSocket.OPEN) return;
  if (!getSession()) setPhase('connect');
  else if (!reconnecting()) setPhase('connecting');
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  state.ws = ws;
  ws.onopen = authenticate;
  ws.onmessage = (e) => handle(JSON.parse(e.data));
  ws.onclose = () => {
    if (state.ws !== ws) return;
    state.ws = null;
    if (state.phase === 'connect') setTimeout(connect, 2000);
    else if (reconnecting()) {
      // A launched chat outlives the connection: come back to it quietly.
      $('typing').textContent = 'Reconnecting…';
      setTimeout(connect, 1500);
    } else if (state.phase !== 'gone') showEnded('disconnected');
  };
}

// A chat already on screen reconnects in place instead of starting over.
function reconnecting() {
  return state.phase === 'room' && !!state.launched && !!state.chatId;
}

function authenticate() {
  const s = getSession();
  if (!s) return setPhase('connect');
  if (!reconnecting()) setPhase('connecting');
  send({ t: 'auth', token: s.token });
}

function send(data) {
  if (state.ws?.readyState === WebSocket.OPEN) state.ws.send(JSON.stringify(data));
}

function find() {
  resetRoom();
  // Duels are for adults: asked once, before the first match.
  if (MODE === 'duel' && !localStorage.getItem(ADULT_KEY)) return setPhase('gate');
  setPhase('searching');
  send({ t: 'find', mode: MODE });
}

$('ageYes').onclick = () => {
  localStorage.setItem(ADULT_KEY, String(Date.now()));
  find();
};

window.addEventListener('twodevs:session', (e) => {
  if (!e.detail) {
    send({ t: 'logout' });
    resetRoom();
    setPhase('connect');
  } else if (state.ws?.readyState === WebSocket.OPEN) {
    // Signed in, or switched wallets: the server ends any room the old wallet was in.
    resetRoom();
    authenticate();
  } else {
    connect();
  }
});

$('connectBtn').onclick = () => requireWallet().catch(() => {});

function handle(data) {
  switch (data.t) {
    case 'config':
      state.config = data.config;
      buildPanel();
      break;
    case 'authed':
      if (state.chatId) send({ t: 'open', id: state.chatId });
      else find();
      break;
    case 'chat':
      showChat(data.chat);
      break;
    case 'chatMissing':
      state.chatId = null;
      showEnded('missing');
      break;
    case 'presence':
      state.online = data.online;
      renderChatBar();
      break;
    case 'closed':
      state.status = data.status;
      state.closedBy = data.closedBy;
      renderChatBar();
      renderComposer();
      break;
    case 'market':
      setMarket(data.data);
      break;
    case 'authFailed':
    case 'needWallet':
      clearSession();
      break;
    case 'searching':
      setPhase('searching');
      break;
    case 'matched':
      resetRoom();
      state.you = data.you;
      state.them = data.you === 'A' ? 'B' : 'A';
      state.chatId = null; // the room only becomes a saved chat once it launches
      state.endsAt = data.endsAt ?? null;
      state.startedAt = data.startedAt ?? Date.now();
      state.logosLeft = data.logosLeft;
      state.bannersLeft = state.config?.bannersPerDev;
      $('logosLeft').textContent = state.logosLeft;
      setPhase('room');
      if (!touch) input.focus();
      break;
    case 'msg':
      addMessage(data.msg);
      break;
    case 'passport':
      window.dispatchEvent(new CustomEvent('td:passport',{detail:data}));
      break;
    case 'msgUpdate':
      duelUI.seen(data.msg);
      updateMessage(data.msg);
      if (data.msg.kind === 'round' || data.msg.kind === 'challenge') duelUI.renderPanel();
      break;
    case 'depositTx':
    case 'deposited':
      duelUI.onReply(data);
      break;
    case 'duel':
      duelUI.setState(data);
      draftToggle.querySelector('b').textContent = duelUI.score();
      refreshRounds();
      break;
    case 'draft':
      state.draft = data.draft;
      renderDraft();
      break;
    case 'picks':
      state.picks = data.picks;
      state.locked = data.locked;
      state.settingsMsg = data.settingsMsg;
      refreshPicks();
      break;
    case 'typing':
      state.typingUntil = Date.now() + 2500;
      renderTyping();
      break;
    case 'drawing':
      state.drawing[data.from === state.you ? 'me' : 'them'] = data.on ? data.asset || 'logo' : false;
      renderComposer();
      renderTyping();
      break;
    case 'logosLeft':
      state.logosLeft = data.left;
      $('logosLeft').textContent = data.left;
      renderComposer();
      renderDraft();
      break;
    case 'bannersLeft':
      state.bannersLeft = data.left;
      renderDraft();
      break;
    case 'keys':
      state.keys = data.keys;
      state.keyDeadline = data.deadline;
      renderKeys();
      break;
    case 'launching':
      state.launching = data.launch;
      if (!data.launch || data.launch.stage !== 'signing') state.launchTx = null;
      renderKeys();
      break;
    case 'launchTx':
      // Both keys are turned and the launch passed its test run: sign it.
      state.launchTx = data;
      renderKeys();
      signLaunch();
      break;
    case 'launched':
      state.launched = data.launch;
      state.status = 'launched';
      state.chatId = data.chatId;
      // Reloading now reopens this chat instead of matching someone new.
      history.replaceState(null, '', `/chats/${data.chatId}`);
      renderLaunched();
      renderChatBar();
      renderComposer();
      refreshPicks(); // cards and tiles stop taking taps
      break;
    case 'ended':
      if (!data.byYou) showEnded(data.reason, data.money);
      break;
  }
}

// ---------- Phases ----------

function setPhase(phase) {
  if (phase !== 'room') duelUI.dismissArena();
  state.phase = phase;
  const opening = !!state.chatId;
  $('connectScreen').classList.toggle('on', phase === 'connect');
  $('ageScreen').classList.toggle('on', phase === 'gate');
  $('searching').classList.toggle('on', phase === 'searching' || phase === 'connecting');
  const looking = {
    launch: ['Looking for another dev…', "You'll be matched with a random dev who also came to launch."],
    duel: ['Looking for a stranger…', "You'll be matched with a random person. Chat, or challenge them to a duel."],
  }[MODE];
  $('searchingTitle').textContent = opening ? 'Opening your chat…' : looking[0];
  $('searchingText').textContent = opening ? 'Loading the messages and your coin.' : looking[1];
  $('searchingCancel').textContent = opening ? 'All chats' : 'Cancel';
  $('searchingCancel').href = opening ? '/chats' : '/';
  $('ended').classList.toggle('on', phase === 'ended');
  timerEl.hidden = phase !== 'room';
  draftToggle.hidden = phase === 'connect' || phase === 'gate';
  renderComposer();
  renderChatBar();
  renderDraft();
  renderKeys();
  duelUI.renderPanel();
}

// The composer: open while drafting or in an open chat, read-only once closed.
function renderComposer() {
  const live = state.phase === 'room' && state.status !== 'closed';
  input.disabled = !live;
  input.placeholder = state.status === 'closed' ? 'This chat is closed' : 'Say something… (/help)';
  $('logoBtn').disabled = !live || !state.logosLeft || !!state.drawing.me;
  $('logoBtn').title = state.logosLeft + ' logo choices left in this room';
  if ((!live || state.launched) && $('logoStudio').open) $('logoStudio').close();
  $('logoBtn').hidden = MODE !== 'launch' || !!state.launched; // the logo is set for good
  $('duelBtn').hidden = MODE !== 'duel';
  $('duelBtn').disabled = !live;
  // A launched chat is closed from the chat bar, never skipped.
  $('skipBtn').hidden = !!state.launched;
  $('skipBtn').disabled = state.phase !== 'room';
}

// Where this player's SOL is when a duel room closes mid-payout or mid-round.
function moneyText(money) {
  if (!money) return '';
  const amount = solText(Math.round(money.sol * 1e9));
  if (money.kind === 'win') return `Your ${amount} win is on its way to your wallet.`;
  if (money.kind === 'tie') return `The last round was a tie: your ${amount} stake is on its way back to your wallet.`;
  return `The round in play was called off: your ${amount} stake is on its way back to your wallet.`;
}

function showEnded(reason, money = null) {
  const texts = {
    timeout: ['Time is up', 'The room self-destructed before both keys were turned.'],
    skipped: [`${YOUR_PEER} skipped`, 'No hard feelings. Find someone new.'],
    left: [`${YOUR_PEER} left`, 'They closed the room.'],
    disconnected: ['Connection lost', 'Lost the connection to the server.'],
    missing: ['Chat not found', "This chat doesn't exist, or it belongs to two other devs."],
  };
  const [title, text] = texts[reason] || ['The room closed', ''];
  $('endedTitle').textContent = title;
  $('endedText').textContent = [text, moneyText(money)].filter(Boolean).join(' ');
  const toChats = reason === 'missing';
  $('endedLink').textContent = toChats ? 'Your chats' : MODE === 'launch' ? 'Open the feed' : 'Home';
  $('endedLink').href = toChats ? '/chats' : MODE === 'launch' ? '/feed' : '/';
  $('againBtn').textContent = { launch: 'Find a new co-dev', duel: 'Find someone new' }[MODE];
  setPhase('ended');
}

function resetRoom() {
  resetShortcut();
  box.replaceChildren();
  state.messages.clear();
  state.draft = {};
  state.picks = {};
  state.locked = {};
  state.settingsMsg = null;
  state.replyTo = null;
  state.keys = { A: false, B: false };
  state.keyDeadline = null;
  state.launching = null;
  state.launchTx = null;
  state.launched = null;
  state.drawing = { me: false, them: false };
  state.typingUntil = 0;
  state.endsAt = null;
  state.startedAt = null;
  state.status = 'drafting';
  state.closedBy = { A: false, B: false };
  state.online = { A: true, B: true };
  state.market = null;
  state.history = [];
  closeMenu();
  clearReply();
  disarmSkip();
  disarmClose();
  duelUI.reset();
  draftToggle.querySelector('b').textContent = MODE === 'duel' ? '0–0' : '0/6';
  $('coinCard').classList.remove('on');
  renderDraft();
  renderKeys();
  renderTyping();
  renderChatBar();
  renderComposer();
}

// Opening a saved chat: everything at once, from the server's snapshot.
function showChat(c) {
  resetRoom();
  state.chatId = c.id;
  state.you = c.you;
  state.them = c.you === 'A' ? 'B' : 'A';
  state.status = c.status;
  state.closedBy = c.closedBy;
  state.online = c.online;
  state.draft = c.draft;
  state.picks = c.picks ?? {};
  state.locked = c.locked ?? {};
  state.settingsMsg = c.settingsMsg ?? null;
  state.launched = c.launch;
  state.logosLeft = c.logosLeft;
  state.bannersLeft = c.bannersLeft;
  $('logosLeft').textContent = c.logosLeft;
  setPhase('room');
  const frag = document.createDocumentFragment();
  for (const m of c.messages) {
    state.messages.set(m.id, m);
    frag.append(renderMessage(m));
  }
  box.replaceChildren(frag);
  box.scrollTop = box.scrollHeight;
  state.history = c.market?.history ?? [];
  renderLaunched();
  if (c.market) setMarket(c.market);
  renderChatBar();
  renderComposer();
  $('typing').textContent = '';
  pollUnread(); // this chat now counts as read
}

// ---------- Messages ----------

function snippet(m) {
  if (!m) return 'a message';
  if (m.kind === 'image') return `${m.asset ?? 'logo'}s: ${m.text}`;
  if (m.kind === 'offer') return GROUP_TITLES[m.group] ?? 'a card';
  if (m.kind === 'challenge') return 'a challenge';
  if (m.kind === 'round') return `round ${m.no}`;
  return m.text.length > 70 ? `${m.text.slice(0, 70)}…` : m.text;
}

function botTag(headline = '') {
  const tag = el('div', 'bot-tag');
  const img = el('img');
  img.src = '/logo.svg#header';
  img.alt = '';
  const identity = el('div', 'bot-identity');
  const name = el('div', 'bot-name', 'TwoDegens');
  name.append(el('span', 'bot-badge', 'Bot'));
  identity.append(name);
  if (headline) identity.append(el('strong', 'bot-headline', headline));
  tag.append(img, identity);
  return tag;
}

function botIcon(id) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS(svg.namespaceURI, 'use');
  use.setAttribute('href', '/room-icons.svg#' + id);
  svg.setAttribute('aria-hidden', 'true');
  svg.append(use);
  return svg;
}

let pendingShortcut = null;
function resetShortcut() {
  if (pendingShortcut) pendingShortcut.hint.textContent = pendingShortcut.prompt;
  pendingShortcut = null;
}

// Shortcuts only draft a command. Never submit it or overwrite a message in progress.
function welcomeCard() {
  const duel = MODE === 'duel';
  const card = el('div', 'bot bot-welcome');
  card.append(botTag(duel ? 'You matched with a stranger' : 'You matched with a co-dev'));
  const intro = duel
    ? 'Say hi or challenge them to a game. You can skip anytime. Your browser checks each result.'
    : `You have ${state.config.roomMinutes} minutes to build a coin together. Each choice locks when you both tick it.`;
  card.append(el('p', 'bot-intro', intro));
  const shortcuts = duel
    ? [['gold', 'Coin flip', '/flip free heads'], ['dice', 'Dice', '/dice free'], ['scissors', 'Rock paper scissors', '/rps free']]
    : [['keys', 'Name & ticker', '/coin '], ['pencil', 'Draw logos', '/logo '], ['manual', 'All commands', '/help']];
  const actions = el('div', 'bot-shortcuts');
  const prompt = duel
    ? 'Pick a free game to draft a challenge.'
    : 'Pick a command to add it to your message.';
  const hint = el('p', 'bot-hint', prompt);
  hint.setAttribute('role', 'status');
  for (const [icon, label, command] of shortcuts) {
    const button = el('button', 'bot-shortcut');
    button.type = 'button';
    button.title = 'Insert ' + command.trim();
    button.append(botIcon(icon), el('span', null, label), el('code', null, command.split(' ')[0]));
    button.onclick = () => {
      if (!drafting() || input.disabled) return;
      if (command === '/logo ') return openStudio();
      if (input.value.trim() && input.value !== pendingShortcut?.command) {
        hint.textContent = 'Finish or clear your current message first.';
        pendingShortcut = { hint, prompt };
      } else {
        input.value = command;
        pendingShortcut = { hint, prompt, command };
        if (command === '/coin ') hint.textContent = 'Add a name and ticker, for example /coin Moon Dog $MDOG.';
        else if (command === '/logo ') hint.textContent = `Describe your idea to get ${state.config.logoOptions} logos to choose from.`;
        else hint.textContent = duel ? 'Press Send to challenge them for free.' : 'Press Send to see the full command list.';
      }
      input.focus();
    };
    actions.append(button);
  }
  const safety = el('div', 'bot-safety');
  safety.append(botIcon('guard'), el('span', null, 'Never share your seed phrase or sign anything a stranger sends you.'));
  card.append(hint, actions, safety);
  return card;
}

function botCopy(text) {
  const copy = el('div', 'bot-copy');
  for (const line of text.split('\n')) {
    const paragraph = el('p');
    for (const part of line.split(/(\/[a-z]+\b)/gi)) {
      paragraph.append(/^\/[a-z]+$/i.test(part) ? el('code', null, part) : document.createTextNode(part));
    }
    copy.append(paragraph);
  }
  return copy;
}

const COPY_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h8"/></g></svg>';
const CHECK_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" d="M5 12.5l4.5 4.5L19 7.5"/></svg>';

const links = (mint) => ({
  pump: `https://pump.fun/coin/${mint}`,
  solscan: `https://solscan.io/token/${mint}`,
  dex: `https://dexscreener.com/solana/${mint}`,
});

// Copies text and flips the icon to a check for a moment.
function copyText(text, iconEl, labelEl = null) {
  navigator.clipboard?.writeText(text).catch(() => {});
  iconEl.innerHTML = CHECK_ICON;
  if (labelEl) labelEl.textContent = 'Copied';
  clearTimeout(iconEl._t);
  iconEl._t = setTimeout(() => {
    iconEl.innerHTML = COPY_ICON;
    if (labelEl) labelEl.textContent = 'Copy';
  }, 1400);
}

function extLink(text, href) {
  const a = el('a', null, text);
  a.href = href;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  return a;
}

// The CA, posted the moment the coin launches.
function renderCa(m) {
  const card = el('div', 'bot launched ca-msg');
  card.append(botTag(), el('div', 'ca-title', m.text));
  const btn = el('button', 'ca-big');
  btn.type = 'button';
  btn.title = 'Copy the contract address';
  const icon = el('span', 'ca-ico');
  icon.innerHTML = COPY_ICON;
  const label = el('span', 'ca-lbl', 'Copy');
  btn.append(el('code', null, m.mint), icon, label);
  btn.onclick = () => copyText(m.mint, icon, label);
  const l = links(m.mint);
  const row = el('div', 'ca-links');
  row.append(extLink('pump.fun ↗', l.pump), extLink('Solscan ↗', l.solscan), extLink('DEX Screener ↗', l.dex));
  card.append(btn, row);
  return card;
}

function renderBot(m) {
  if (m.kind === 'ca') return renderCa(m);
  if (m.kind === 'welcome' && drafting() && state.config) return welcomeCard();
  if (m.kind === 'locked') {
    // A small line, not a card: the card or tile above already turned green.
    const line = el('div', 'lock-line');
    line.innerHTML = CHECK_ICON;
    line.append(el('span', null, m.text));
    return line;
  }
  const extra = ['ready', 'launched', 'closed', 'closing', 'reopened'].includes(m.kind) ? ` ${m.kind}` : '';
  const card = el('div', `bot${m.private ? ' private' : ''}${extra}`);
  let text = m.text;
  if (m.kind === 'closing') {
    text = m.by === state.you
      ? 'You closed the chat. It closes for good when your co-dev closes it too.'
      : 'Your co-dev closed the chat. It closes for good when you close it too.';
  } else if (m.kind === 'reopened') {
    text = m.by === state.you ? 'You kept the chat open.' : 'Your co-dev kept the chat open.';
  }
  card.append(botTag(), botCopy(text));
  if (m.kind === 'picker') {
    const picker = el('div', 'picker');
    for (const field of m.options) {
      const btn = el('button', 'chip-btn', USE_LABELS[field] ?? field);
      btn.type = 'button';
      btn.onclick = () => {
        send({ t: 'use', msgId: m.forMsg, field });
        picker.querySelectorAll('button').forEach((b) => { b.disabled = true; });
      };
      picker.append(btn);
    }
    card.append(picker);
  }
  return card;
}

// Votes are gone; chats from before picks still show theirs.
function voter(name, v) {
  const span = el('span', 'voter', name);
  span.append(el('i', v === true ? 'y' : v === false ? 'n' : '', v === true ? '✓' : v === false ? '✗' : '…'));
  return span;
}

function renderVote(m) {
  const card = el('div', 'vote closed');
  card.append(botTag(), el('div', 'by', `${m.proposer === state.you ? 'You' : 'Your co-dev'} proposed the ${m.label.toLowerCase()}.`));
  const body = el('div', 'vote-body');
  if (m.image) {
    const img = el('img', m.field === 'banner' ? 'wide' : null);
    img.src = m.image;
    img.alt = `Proposed ${m.field}`;
    body.append(img);
  }
  const txt = el('div');
  txt.append(el('div', 'vote-label', m.label), el('div', 'vote-value', m.image ? `This ${m.field}` : m.display));
  body.append(txt);
  const voters = el('div', 'voters');
  voters.append(voter('You', m.votes[state.you]), voter('Co-dev', m.votes[state.them]));
  const result = { passed: '✓ Both agreed.', rejected: '✗ No deal.', expired: 'Expired.' }[m.status] ?? '';
  card.append(body, voters, el('div', `vote-result ${m.status}`, result));
  return card;
}

// ---------- Picks: two ticks ----------

const USE_LABELS = { name: 'Name', ticker: 'Ticker', description: 'Bio', website: 'Website', twitter: 'X', telegram: 'Telegram' };
const GROUP_TITLES = { settings: 'Launch settings', coin: 'Name & ticker' };
const imagesOf = (m) => m.images ?? (m.image ? [m.image] : []);
const seatPick = (field, seat) => state.picks?.[field]?.[seat] ?? null;
const fieldLabel = (f) => state.config?.fields[f]?.label ?? f;
// Taps only count while the coin is being drafted.
const drafting = () => state.phase === 'room' && !state.launched;

// Who ticked a set of values ({field: key}), and whether they are locked.
function ticks(keys) {
  const fields = Object.keys(keys);
  const has = (seat) => fields.every((f) => seatPick(f, seat)?.key === keys[f]);
  return { me: has(state.you), them: has(state.them), locked: fields.every((f) => state.locked?.[f] === keys[f]) };
}

// The value behind a pick: a card's value, or one image of a drawing.
function pickedValue(field, p) {
  const m = p && state.messages.get(p.msg);
  if (!m) return null;
  return m.kind === 'image' ? imagesOf(m)[p.i] ?? null : m.values?.[field] ?? null;
}

const sendPick = (p) => send({ t: 'pick', msgId: p.msg, index: p.i });

// "✓ You  ○ Co-dev"
function tickMarks(t) {
  const wrap = el('span', 'ticks');
  for (const [who, on] of [['You', t.me], [PEER, t.them]]) {
    const mark = el('span', `tk${on ? ' on' : ''}`);
    const dot = el('i');
    dot.innerHTML = CHECK_ICON;
    mark.append(dot, document.createTextNode(who));
    wrap.append(mark);
  }
  wrap.title = `${t.me ? 'You ticked it' : "You haven't ticked it"} · ${YOUR_PEER.toLowerCase()} ${t.them ? 'ticked it' : "hasn't"}`;
  return wrap;
}

function offerBody(m) {
  const body = el('div', 'of-body');
  const v = m.values;
  if (m.group === 'settings') {
    const dl = el('dl', 'of-set');
    for (const f of state.config?.settingsFields ?? []) {
      const text = describe(f, v[f]);
      const logo = valueLogo(f, v[f]);
      const dd = el('dd');
      dd.append(logo ? withLogo(text, logo.src, logo.kind) : document.createTextNode(text));
      dl.append(el('dt', null, f === 'mayhem' ? 'Mayhem' : fieldLabel(f)), dd);
    }
    body.append(dl);
    return body;
  }
  if (v.name || v.ticker) {
    const line = el('div', 'of-coin');
    if (v.name) line.append(el('b', null, v.name));
    if (v.ticker) line.append(el('span', 'tick', `$${v.ticker}`));
    body.append(line);
  }
  if (v.description) body.append(el('p', 'of-desc', v.description));
  for (const f of ['website', 'twitter', 'telegram']) {
    if (!v[f]) continue;
    const row = el('div', 'of-link');
    const ico = el('span', 'social-ico');
    ico.innerHTML = SOCIAL_ICONS[f];
    row.append(ico, el('span', null, describe(f, v[f])));
    body.append(row);
  }
  return body;
}

// A choice on the table: what it is, who ticked it, and an Agree button.
function renderOffer(m) {
  const t = ticks(m.keys);
  const fields = Object.keys(m.values);
  const live = drafting();
  // Something else got locked instead, and nobody wants this one now.
  const passed = !t.locked && !t.me && !t.them && fields.every((f) => state.locked?.[f]);
  const card = el('div', `offer${t.locked ? ' locked' : ''}${passed || (!live && !t.locked) ? ' stale' : ''}`);
  const head = el('div', 'of-head');
  head.append(el('span', 'of-title', GROUP_TITLES[m.group] ?? fieldLabel(fields[0])), tickMarks(t));
  card.append(head, offerBody(m));

  const foot = el('div', 'of-foot');
  const by = m.from === 'bot' ? 'Starting values' : m.from === state.you ? 'You put this up' : 'Your co-dev put this up';
  foot.append(el('span', 'of-by', by));
  if (m.group === 'settings' && live) {
    const change = el('button', 'btn btn-ghost sm', 'Change');
    change.type = 'button';
    change.onclick = openSettings;
    foot.append(change);
  }
  if (t.locked) foot.append(el('span', 'of-state ok', 'Locked'));
  else if (!live) foot.append(el('span', 'of-state', 'Not used'));
  else if (t.me) foot.append(el('span', 'of-state', t.them ? '' : 'Waiting for your co-dev'));
  else {
    const btn = el('button', 'btn btn-primary sm', t.them ? 'Agree' : 'Tick');
    btn.type = 'button';
    btn.onclick = () => {
      btn.disabled = true;
      send({ t: 'pick', msgId: m.id });
    };
    foot.append(btn);
  }
  card.append(foot);
  return card;
}

// A drawing: a few logos (or banners) side by side. Tap one to pick it.
function imageSet(m) {
  const asset = m.asset ?? 'logo';
  const imgs = imagesOf(m);
  const node = el('div', `bubble image set ${asset}${imgs.length > 1 ? ' multi' : ''}`);
  const grid = el('div', 'pick-grid');
  imgs.forEach((src, i) => {
    const tile = el('button', 'pick-tile');
    tile.type = 'button';
    tile.dataset.i = i;
    const img = el('img');
    img.src = src;
    img.alt = `${asset === 'banner' ? 'Banner' : 'Logo'} ${i + 1}: ${m.text}`;
    const marks = el('span', 'marks');
    marks.append(el('i', 'mk me', 'You'), el('i', 'mk them', 'Co-dev'));
    const lock = el('span', 'tile-lock');
    lock.innerHTML = CHECK_ICON;
    tile.append(img, marks, lock);
    tile.onclick = () => drafting() && send({ t: 'pick', msgId: m.id, index: i });
    grid.append(tile);
  });
  if (asset === 'logo' && imgs.length===2) grid.classList.add('last-pair');
  node.append(grid, el('div', 'caption', m.source ? m.source+' · '+m.text : m.text), el('div', 'set-hint'));
  paintSet(node, m);
  return node;
}

// Marks who picked which tile, and says what happens next.
function paintSet(node, m) {
  if (!node) return;
  const field = m.asset ?? 'logo';
  const mine = seatPick(field, state.you)?.key;
  const theirs = seatPick(field, state.them)?.key;
  const locked = state.locked?.[field];
  const here = { mine: false, theirs: false, locked: false };
  node.querySelectorAll('.pick-tile').forEach((tile) => {
    const key = `img:${m.id}:${tile.dataset.i}`;
    tile.classList.toggle('me', mine === key);
    tile.classList.toggle('them', theirs === key);
    tile.classList.toggle('locked', locked === key);
    tile.disabled = !drafting();
    here.mine ||= mine === key;
    here.theirs ||= theirs === key;
    here.locked ||= locked === key;
  });
  let hint = '';
  if (here.locked) hint = `Locked as the ${field}`;
  else if (!drafting()) hint = '';
  else if (here.theirs && theirs !== mine) hint = 'Your co-dev picked one. Tap it to agree, or pick another.';
  else if (here.mine) hint = theirs ? `Your co-dev picked a different ${field}.` : 'Waiting for your co-dev to pick.';
  else hint = `Tap the ${field} you like. It locks when you both pick it.`;
  const h = node.querySelector('.set-hint');
  h.textContent = hint;
  h.hidden = !hint;
  h.classList.toggle('ok', here.locked);
}

// One-tap chips for a name, ticker or link spotted in a message.
function chipText(v) {
  if (v.name && v.ticker) return `${v.name} · $${v.ticker}`;
  if (v.ticker) return `Ticker $${v.ticker}`;
  if (v.name) return `Name “${v.name}”`;
  const f = Object.keys(v)[0];
  return `${USE_LABELS[f]} ${describe(f, v[f])}`;
}

function renderChips(m) {
  const row = el('div', 'sug-chips');
  m.suggest.forEach((s, i) => {
    const chip = el('button', 'sug-chip');
    chip.type = 'button';
    chip.dataset.i = i;
    chip.title = 'Put it on the table with your tick';
    chip.append(el('span', 'plus', '+'), el('span', 't', chipText(s.values)));
    chip.onclick = () => {
      chip.disabled = true;
      send({ t: 'use', msgId: m.id, suggestion: i });
    };
    row.append(chip);
  });
  return row;
}

function paintChips(node, m) {
  const row = node.querySelector('.sug-chips');
  if (!row) return;
  row.querySelectorAll('.sug-chip').forEach((chip) => {
    const t = ticks(m.suggest[chip.dataset.i].keys);
    chip.hidden = !drafting() || t.locked;
    chip.classList.toggle('done', t.me);
    chip.disabled = t.me;
    chip.querySelector('.plus').textContent = t.me ? '✓' : '+';
  });
  row.hidden = ![...row.children].some((c) => !c.hidden);
}

// After any pick: repaint cards, tiles and chips in place, then the panel.
function refreshPicks() {
  for (const node of box.querySelectorAll('.msg[data-kind]')) {
    const m = state.messages.get(node.dataset.id);
    if (!m) continue;
    if (m.kind === 'offer') node.replaceChildren(renderOffer(m));
    else if (m.kind === 'image') paintSet(node.querySelector('.set'), m);
    else if (m.kind === 'text') {
      paintChips(node, m);
      const use = node.querySelector('.use-btn');
      if (use) use.hidden = !drafting();
    }
  }
  renderDraft();
}

// ---------- Message menu: Reply, Use as… ----------

const menu = el('div', 'msg-menu');
menu.setAttribute('role', 'menu');
menu.hidden = true;
document.body.append(menu);

function openMenu(m, anchor, { reply = false } = {}) {
  const items = [];
  if (reply) items.push(['Reply', () => setReply(m)]);
  if (drafting() && m.kind === 'text') {
    for (const f of m.uses ?? []) items.push([`Use as ${USE_LABELS[f].toLowerCase().replace(/^x$/, 'X')}`, () => send({ t: 'use', msgId: m.id, field: f })]);
  }
  if (!items.length) return;
  if (items.length === 1 && reply) return items[0][1]();
  menu.replaceChildren(...items.map(([text, fn]) => {
    const b = el('button', null, text);
    b.type = 'button';
    b.setAttribute('role', 'menuitem');
    b.onclick = () => {
      closeMenu();
      fn();
    };
    return b;
  }));
  menu.hidden = false;
  const r = anchor.getBoundingClientRect();
  const left = Math.min(Math.max(8, r.left), innerWidth - menu.offsetWidth - 8);
  let top = r.bottom + 6;
  if (top + menu.offsetHeight > innerHeight - 8) top = r.top - menu.offsetHeight - 6;
  menu.style.left = `${left}px`;
  menu.style.top = `${Math.max(8, top)}px`;
}

function closeMenu() {
  menu.hidden = true;
}

document.addEventListener('click', (e) => {
  if (!menu.hidden && !menu.contains(e.target)) closeMenu();
}, true);
box.addEventListener('scroll', closeMenu, { passive: true });

function jumpTo(id) {
  const node = box.querySelector(`[data-id="${id}"]`);
  if (!node) return;
  node.scrollIntoView({ block: 'center', behavior: 'smooth' });
  node.classList.remove('flash');
  void node.offsetWidth;
  node.classList.add('flash');
}

// Reply, and "Use as…" while drafting. Shown on hover; phones tap the message.
function msgActions(m) {
  const bar = el('div', 'msg-actions');
  const reply = el('button', null, 'Reply');
  reply.type = 'button';
  reply.onclick = () => setReply(m);
  bar.append(reply);
  if (m.uses?.length) {
    const use = el('button', 'use-btn', 'Use as…');
    use.type = 'button';
    use.hidden = !drafting();
    use.onclick = () => openMenu(m, use);
    bar.append(use);
  }
  return bar;
}

function renderMessage(m) {
  const isBot = m.from === 'bot';
  const mine = m.from === state.you;
  const card = m.kind === 'offer' || m.kind === 'challenge' || m.kind === 'round';
  const wrap = el('div', `msg ${isBot || card ? 'center' : mine ? 'me' : 'them'}`);
  wrap.dataset.id = m.id;
  wrap.dataset.kind = m.kind;

  if (m.kind === 'challenge' || m.kind === 'round') {
    wrap.append(duelUI.render(m));
    return wrap;
  }
  if (m.kind === 'offer') {
    wrap.append(renderOffer(m));
    return wrap;
  }
  if (isBot) {
    wrap.append(m.kind === 'vote' ? renderVote(m) : renderBot(m));
    return wrap;
  }

  wrap.append(el('div', 'who', mine ? 'You' : PEER));
  if (m.replyTo) {
    const q = el('div', 'quote', `↪ ${snippet(state.messages.get(m.replyTo))}`);
    q.style.cursor = 'pointer';
    q.onclick = () => jumpTo(m.replyTo);
    wrap.append(q);
  }

  if (m.kind === 'image') {
    const set = imageSet(m);
    wrap.append(set, msgActions(m));
    if (touch) set.querySelector('.caption').addEventListener('click', () => setReply(m));
    return wrap;
  }

  const bubble = el('div', `bubble${m.kind === 'command' ? ' command' : ''}`);
  bubble.textContent = m.text;
  wrap.append(bubble);
  if (m.warn) wrap.append(el('div', 'warn-line', '⚠ Links and wallet addresses can be scams. Only sign in the launch panel.'));
  if (m.suggest?.length) {
    wrap.append(renderChips(m));
    paintChips(wrap, m);
  }
  if (m.kind !== 'command') {
    wrap.append(msgActions(m));
    if (touch) bubble.addEventListener('click', () => openMenu(m, bubble, { reply: true }));
  }
  return wrap;
}

function addMessage(m) {
  if (state.phase !== 'room' && !m.private) return;
  const near = box.scrollHeight - box.scrollTop - box.clientHeight < 160;
  state.messages.set(m.id, m);
  box.append(renderMessage(m));
  if (near || m.from === state.you || m.from === 'bot') box.scrollTop = box.scrollHeight;
  if (m.from === state.them) state.typingUntil = 0;
  renderTyping();
  // A new card or drawing can change what the panel offers to agree to.
  if (m.kind === 'offer' || m.kind === 'image') renderDraft();
  if (m.kind === 'round' || m.kind === 'challenge') {
    duelUI.seen(m);
    duelUI.renderPanel();
  }
}

function updateMessage(m) {
  state.messages.set(m.id, m);
  box.querySelector(`[data-id="${m.id}"]`)?.replaceWith(renderMessage(m));
  if (m.kind === 'offer') renderDraft();
}

// ---------- Reply + composer ----------

function setReply(m) {
  state.replyTo = m;
  $('replyText').textContent = snippet(m);
  $('replybar').classList.add('on');
  input.focus();
}

function clearReply() {
  state.replyTo = null;
  $('replybar').classList.remove('on');
}

$('replyCancel').onclick = clearReply;

$('composer').addEventListener('submit', (e) => {
  e.preventDefault();
  resetShortcut();
  const text = input.value.trim();
  if (!text || state.phase !== 'room') return;
  send({ t: 'msg', text, replyTo: state.replyTo?.id ?? null });
  input.value = '';
  clearReply();
});

input.addEventListener('input', () => {
  resetShortcut();
  const now = Date.now();
  if (input.value && !input.value.startsWith('/') && now - state.lastTypingSent > 1500) {
    state.lastTypingSent = now;
    send({ t: 'typing' });
  }
});

function openStudio() {
  if (!drafting() || state.drawing.me || !state.logosLeft) return;
  const count = Math.min(state.config.logoOptions, state.logosLeft);
  $('studioLeft').textContent = state.logosLeft+' / '+state.config.logosPerDev+' left';
  $('studioForm').hidden = !state.config.customLogos;
  $('studioRemix').hidden = ![...state.messages.values()].some(m => m.source && m.asset === 'logo');
  $('studioDraw').textContent = 'Create '+count+' styles';
  $('studioNote').textContent = 'Each set uses '+count+' of your choices. Pick the same tile as your co-dev to lock your logo.';
  $('studioIdea').value = input.value.startsWith('/logo ') ? input.value.slice(6,206) : '';
  $('logoStudio').showModal();
}
function studioSend(text) {
  $('logoStudio').close();
  if (!drafting() || !state.logosLeft || state.drawing.me) return;
  send({t:'msg',text,replyTo:null});
  if (input.value.startsWith('/logo ')) input.value='';
}
for (const [name,icon] of Object.entries({planet:'orbit',dice:'dice',keys:'keys',trophy:'trophy',wallet:'purse',clock:'watch',shield:'guard',chart:'chart'})) {
  const button=el('button','');
  button.type='button';
  button.append(botIcon(icon),document.createTextNode(name));
  button.onclick=()=>studioSend('/sticker '+name);
  $('studioStickers').append(button);
}
$('studioForm').onsubmit = e => {
  e.preventDefault();
  const idea=$('studioIdea').value.trim();
  if (idea) studioSend('/logo '+idea);
};
$('studioClose').onclick=()=>$('logoStudio').close();
$('studioRemix').onclick=()=>studioSend('/remix');
$('logoBtn').onclick=openStudio;

function renderTyping() {
  let text = '';
  if (state.drawing.them) text = `Your co-dev is drawing ${state.drawing.them}s…`;
  else if (state.drawing.me) text = `Drawing your ${state.drawing.me}s…`;
  else if (state.typingUntil > Date.now()) text = `${YOUR_PEER} is typing…`;
  $('typing').textContent = state.phase === 'room' ? text : '';
}

// ---------- Skip ----------

function disarmSkip() {
  state.skipArmed = false;
  clearTimeout(state.skipTimer);
  const btn = $('skipBtn');
  btn.classList.remove('confirm');
  btn.firstChild.textContent = 'Skip';
  $('leavebar').classList.remove('on');
}

// A staked round still being played, by its stake per player (0 if none).
const stakeInPlay = () => (MODE === 'duel' && state.phase === 'room' ? duelUI.stakeInPlay() : 0);

function pressSkip() {
  if (state.phase !== 'room' || state.launched) return;
  if (!state.skipArmed) {
    state.skipArmed = true;
    const btn = $('skipBtn');
    btn.classList.add('confirm');
    btn.firstChild.textContent = 'Sure?';
    // Leaving mid-round calls the round off: say what happens to the money.
    const stake = stakeInPlay();
    if (stake) {
      $('leavebar').textContent = `A ${solText(Math.round(stake * 1e9))} round is in play. Leaving calls it off, and both stakes go back.`;
      $('leavebar').classList.add('on');
    }
    state.skipTimer = setTimeout(disarmSkip, stake ? 6000 : 2500);
    return;
  }
  disarmSkip();
  resetRoom();
  setPhase('searching');
  send({ t: 'skip' });
}

$('skipBtn').onclick = pressSkip;

// Closing the tab or leaving the page mid-round calls the round off: the
// browser asks first.
window.addEventListener('beforeunload', (e) => {
  if (!stakeInPlay()) return;
  e.preventDefault();
  e.returnValue = '';
});

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || document.querySelector('dialog[open]')) return;
  if (!menu.hidden) return closeMenu();
  if (sidePanel().classList.contains('open')) return sidePanel().classList.remove('open');
  if (state.replyTo) return clearReply();
  pressSkip();
});

$('againBtn').onclick = () => {
  if (location.pathname !== `/${MODE}`) history.replaceState(null, '', `/${MODE}`);
  state.chatId = null;
  if (state.ws?.readyState === WebSocket.OPEN) find();
  else connect();
};

// Meet someone new. The launched chat stays open in Chats.
$('newRoomBtn').onclick = () => {
  history.replaceState(null, '', '/launch');
  state.chatId = null;
  send({ t: 'leave' });
  find();
};

// ---------- Chat bar (launched chats) ----------

function disarmClose() {
  state.closeArmed = false;
  clearTimeout(state.closeTimer);
}

function renderChatBar() {
  const bar = $('chatBar');
  const on = state.phase === 'room' && !!state.launched;
  bar.hidden = !on;
  if (!on) return;
  const devs = state.launched.devs ?? [];
  const them = devs[state.them === 'A' ? 0 : 1];
  const online = state.online[state.them];
  $('cbPresence').className = `presence${online ? ' on' : ''}`;
  $('cbPresence').title = online ? 'Online' : 'Away';
  $('cbWho').textContent = `Co-dev ${shortAddress(them)} · ${online ? 'online' : 'away'}`;
  const mine = state.closedBy[state.you];
  const theirs = state.closedBy[state.them];
  let text = 'Open until you both close it';
  if (state.status === 'closed') text = 'Closed · read-only';
  else if (mine) text = 'You closed it · waiting for your co-dev';
  else if (theirs) text = 'Your co-dev closed it';
  $('cbState').textContent = text;
  bar.classList.toggle('closing', state.status !== 'closed' && (mine || theirs));
  const btn = $('cbClose');
  btn.hidden = state.status === 'closed';
  btn.classList.toggle('confirm', state.closeArmed);
  btn.textContent = mine ? 'Keep open' : state.closeArmed ? 'Sure? Close it' : 'Close chat';
}

$('cbClose').onclick = () => {
  if (state.closedBy[state.you]) {
    send({ t: 'reopen' });
    return;
  }
  if (!state.closeArmed) {
    state.closeArmed = true;
    state.closeTimer = setTimeout(() => {
      disarmClose();
      renderChatBar();
    }, 2500);
    renderChatBar();
    return;
  }
  disarmClose();
  send({ t: 'close' });
  renderChatBar();
};

// Leaving the page must free the other dev right away. Browsers can keep a
// page alive in the back/forward cache with its socket still open, so close
// it by hand, and start fresh if that cached page is shown again.
addEventListener('pagehide', () => {
  state.phase = 'gone';
  const ws = state.ws;
  state.ws = null;
  ws?.close();
});
addEventListener('pageshow', (e) => {
  if (e.persisted) location.reload();
});

// ---------- Draft panel ----------

const fmt = (n) => String(Math.round(n * 100) / 100);

function pairById(id) {
  return state.config?.pairs.find((p) => p.id === id) ?? null;
}

// The logo that goes with an agreed value: a token for the pair, a charity for fees.
function valueLogo(field, v) {
  if (field === 'pair') return pairById(v) && { src: pairById(v).logo, kind: 'round' };
  if (field === 'fees') return charityById(v) && { src: charityById(v).logo, kind: 'tile' };
  return null;
}

function charityById(v) {
  return state.config?.charities.find((c) => `charity:${c.id}` === v || c.id === v) ?? null;
}

function describe(field, v) {
  const cfg = state.config;
  if (v === null || v === undefined) return null;
  switch (field) {
    case 'ticker': return `$${v}`;
    case 'pair': return cfg.pairs.find((p) => p.id === v)?.label ?? v;
    case 'buy': return v === 0 ? 'No dev buy' : `${fmt(v)} SOL (${fmt(v / 2)} each)`;
    case 'fees': return v === 'split' ? 'Split 50/50' : v === 'holders' ? 'To holders' : charityById(v)?.name ?? v;
    case 'website':
    case 'twitter':
    case 'telegram': return String(v).replace(/^https?:\/\//, '').replace(/\/$/, '');
    case 'mayhem': return v ? 'On' : 'Off';
    case 'logo':
    case 'banner': return 'Locked';
    default: return v;
  }
}

function buildPanel() {
  const cfg = state.config;

  const pairs = $('pairs');
  pairs.replaceChildren();
  for (const group of [...new Set(cfg.pairs.map((p) => p.group))]) {
    pairs.append(el('div', 'pair-group', group));
    const row = el('div', 'pair-chips');
    row.setAttribute('role', 'group');
    row.setAttribute('aria-label', group);
    for (const p of cfg.pairs.filter((x) => x.group === group)) {
      const chip = el('button', 'chip-btn pair-chip');
      chip.append(logoImg(p.logo, 'round', 22), document.createTextNode(p.label));
      chip.type = 'button';
      chip.title = p.soon ? `${p.name}: coming soon` : p.name;
      chip.dataset.pair = p.id;
      if (p.soon) {
        chip.classList.add('soon');
        chip.append(el('span', 'soon-tag', 'soon'));
      }
      chip.onclick = () => changeSetting('pair', p.label);
      row.append(chip);
    }
    pairs.append(row);
  }

  $('buyRange').max = cfg.maxDevBuy;
  renderBuyOut();
  renderDraft();
}

// ---------- Launch settings ----------

// The settings card the panel shows: the one last changed or ticked.
function settingsCard() {
  const m = state.messages.get(state.settingsMsg);
  if (m?.kind === 'offer') return m;
  return [...state.messages.values()].reverse().find((x) => x.kind === 'offer' && x.group === 'settings') ?? null;
}

function shownSettings() {
  const card = settingsCard();
  if (card) return card.values;
  const d = state.draft;
  return { pair: d.pair, buy: d.buy ?? state.config?.maxDevBuy ?? 1, fees: d.fees, mayhem: !!d.mayhem };
}

// Any change makes (or edits) a settings card with your tick on it.
function changeSetting(field, value) {
  if (!drafting()) return;
  send({ t: 'propose', field, value: String(value) });
}

// On phones the panel is a drawer: open it at the settings.
function openSettings() {
  $('panel').classList.add('open');
  $('settingsBlock').scrollIntoView({ block: 'start', behavior: 'smooth' });
}

$('mayhemBtn').onclick = () => changeSetting('mayhem', shownSettings().mayhem ? 'off' : 'on');

function renderSettings() {
  const cfg = state.config;
  const v = shownSettings();
  const card = settingsCard();
  const live = drafting();

  document.querySelectorAll('[data-pair]').forEach((c) => {
    const selected = c.dataset.pair === v.pair;
    c.classList.toggle('on', selected);
    c.setAttribute('aria-pressed', String(selected));
  });
  if (!buyDragging) {
    $('buyRange').value = v.buy ?? cfg.maxDevBuy;
    renderBuyOut();
  }
  $('feeSplit').classList.toggle('on', v.fees === 'split');
  $('feeHolders').classList.toggle('on', v.fees === 'holders');
  const charity = charityById(v.fees);
  $('charityBtn').hidden = !state.config?.charities?.length;
  $('charityBtn').classList.toggle('on', !!charity);
  $('charityBtnText').textContent = charity ? charity.name : 'Choose a charity';
  $('charityBtnLogo').hidden = !charity;
  if (charity) $('charityBtnLogo').src = charity.logo;
  document.querySelector('#charityBtn .cb-heart').style.display = charity ? 'none' : '';
  $('mayhemBtn').classList.toggle('on', !!v.mayhem);
  $('mayhemBtn').setAttribute('aria-checked', String(!!v.mayhem));
  document.querySelectorAll('#pairs button, #feeSplit, #feeHolders, #charityBtn, #buyRange, #mayhemBtn')
    .forEach((n) => { n.disabled = !live || n.classList.contains('soon'); });

  const t = card ? ticks(card.keys) : { me: false, them: false, locked: false };
  $('setBy').textContent = t.locked ? 'locked'
    : !card || card.from === 'bot' ? 'starting values'
      : card.from === state.you ? 'your change' : "your co-dev's change";
  $('settingsBlock').classList.toggle('locked', t.locked);

  // What is locked right now, when the card shown is a newer idea.
  const lockedNow = cfg.settingsFields.every((f) => state.draft[f] !== null && state.draft[f] !== undefined);
  $('setLocked').hidden = !lockedNow || t.locked;
  if (lockedNow && !t.locked) {
    $('setLocked').textContent = `Locked until you both tick this: ${describe('pair', state.draft.pair)} · ${describe('buy', state.draft.buy)} · ${describe('fees', state.draft.fees)} · Mayhem ${state.draft.mayhem ? 'on' : 'off'}`;
  }

  const bar = $('setTicks');
  bar.replaceChildren(tickMarks(t));
  if (t.locked) bar.append(el('span', 'of-state ok', 'Locked'));
  else if (t.me) bar.append(el('span', 'of-state', 'Waiting for your co-dev'));
  else if (card && live) {
    const btn = el('button', 'btn btn-primary sm', t.them ? 'Agree' : 'Tick');
    btn.type = 'button';
    btn.onclick = () => {
      btn.disabled = true;
      send({ t: 'pick', msgId: card.id });
    };
    bar.append(btn);
  }
}

// ---------- Charity picker ----------

const charityPick = { cause: 'All', selected: null };
const CHECK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" d="M5 12.5l4.5 4.5L19 7.5"/></svg>';

function initials(name) {
  return name.replace(/[^A-Za-z0-9 ]/g, ' ').split(/\s+/).filter((w) => w && w.toLowerCase() !== 'the').slice(0, 2).map((w) => w[0].toUpperCase()).join('');
}

function causeHue(cause) {
  return (Math.max(0, state.config.causes.indexOf(cause)) * 47 + 140) % 360;
}

function openCharities() {
  if (!state.config || !drafting()) return;
  charityPick.selected = charityById(shownSettings().fees)?.id ?? null;
  charityPick.cause = 'All';
  $('charitySearch').value = '';
  renderCauseTabs();
  renderCharities();
  $('charityModal').showModal();
  if (!touch) $('charitySearch').focus();
  $('charityList').querySelector('.on')?.scrollIntoView({ block: 'center' });
}

function renderCauseTabs() {
  $('causeTabs').replaceChildren(...['All', ...state.config.causes].map((cause) => {
    const b = el('button', `tab${cause === charityPick.cause ? ' on' : ''}`, cause);
    b.type = 'button';
    b.onclick = () => {
      charityPick.cause = cause;
      renderCauseTabs();
      renderCharities();
    };
    return b;
  }));
}

function renderCharities() {
  const q = $('charitySearch').value.trim().toLowerCase();
  const list = state.config.charities.filter((c) =>
    (charityPick.cause === 'All' || c.cause === charityPick.cause) &&
    (!q || `${c.name} ${c.cause} ${c.blurb}`.toLowerCase().includes(q)));
  const rows = list.map((c) => {
    const on = c.id === charityPick.selected;
    const row = el('button', `charity-row${on ? ' on' : ''}`);
    row.type = 'button';
    row.setAttribute('role', 'option');
    row.setAttribute('aria-selected', String(on));
    const avatar = el('span', 'c-avatar');
    const img = logoImg(c.logo, 'tile', 38);
    img.loading = 'lazy';
    img.onerror = () => {
      img.remove();
      avatar.textContent = initials(c.name);
      avatar.classList.add('fallback');
      avatar.style.setProperty('--h', causeHue(c.cause));
    };
    avatar.append(img);
    const text = el('span', 'c-text');
    text.append(el('b', null, c.name), el('span', 'c-meta', `${c.cause} · ${c.blurb}`));
    const check = el('span', 'c-check');
    check.innerHTML = CHECK;
    row.append(avatar, text, check);
    row.onclick = () => {
      charityPick.selected = c.id;
      $('charityList').querySelectorAll('.charity-row').forEach((r) => {
        r.classList.toggle('on', r === row);
        r.setAttribute('aria-selected', String(r === row));
      });
      renderCharityFoot();
    };
    row.ondblclick = proposeCharity;
    return row;
  });
  if (!rows.length) rows.push(el('p', 'c-empty', 'No charity matches. Try another word or cause.'));
  $('charityList').replaceChildren(...rows);
  $('charityCount').textContent = `${list.length} ${list.length === 1 ? 'charity' : 'charities'}`;
  renderCharityFoot();
}

function renderCharityFoot() {
  const c = charityById(charityPick.selected);
  const current = c && shownSettings().fees === `charity:${c.id}`;
  $('charityPropose').disabled = !c || current || !drafting();
  $('charityPropose').textContent = current ? 'Already in the settings' : 'Use this charity';
}

function proposeCharity() {
  const c = charityById(charityPick.selected);
  if (!c || $('charityPropose').disabled) return;
  changeSetting('fees', c.name);
  $('charityModal').close();
}

$('charityBtn').onclick = openCharities;
$('charitySearch').addEventListener('input', renderCharities);
$('charityPropose').onclick = proposeCharity;
$('charityClose').onclick = () => $('charityModal').close();
$('charityModal').addEventListener('click', (e) => {
  if (e.target === $('charityModal')) $('charityModal').close();
});

let buyDragging = false;

function renderBuyOut() {
  const range = $('buyRange');
  const v = Number(range.value);
  range.style.setProperty('--buy-progress', `${range.max > 0 ? 100 * v / range.max : 0}%`);
  $('buyOut').replaceChildren(
    document.createTextNode(v === 0 ? 'No dev buy ' : `${fmt(v)} SOL total `),
    el('small', null, v === 0 ? '' : `· you pay ${fmt(v / 2)}, your co-dev pays ${fmt(v / 2)}`),
  );
}

// The slider only sends when let go, so dragging doesn't stack up cards.
$('buyRange').addEventListener('input', () => {
  buyDragging = true;
  renderBuyOut();
});
$('buyRange').addEventListener('change', () => {
  buyDragging = false;
  changeSetting('buy', $('buyRange').value);
});
$('feeSplit').onclick = () => changeSetting('fees', 'split');
$('feeHolders').onclick = () => changeSetting('fees', 'holders');
draftToggle.onclick = () => sidePanel().classList.toggle('open');
$('duelClose').onclick = () => $('duelPanel').classList.remove('open');

// The Challenge button: the panel's challenge form (a drawer on phones).
$('duelBtn').onclick = () => {
  const panel = $('duelPanel');
  panel.classList.add('open');
  const block = $('challengeBlock');
  block.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  block.classList.remove('flash');
  void block.offsetWidth;
  block.classList.add('flash');
};

// Rematch buttons only show on the latest round, while nothing is in play.
function refreshRounds() {
  for (const node of box.querySelectorAll('.msg[data-kind="round"], .msg[data-kind="challenge"]')) {
    const m = state.messages.get(node.dataset.id);
    if (m) node.replaceChildren(duelUI.render(m));
  }
}
$('panelClose').onclick = () => $('panel').classList.remove('open');

// ---------- The coin's fields: two dots each ----------

const COIN_FIELDS = ['name', 'ticker', 'description', 'logo', 'banner', 'website', 'twitter', 'telegram'];
const PLACEHOLDERS = {
  name: 'Moon Cats',
  ticker: '$MCAT',
  description: 'A line or two about the coin',
  website: 'moonfrogs.xyz',
  twitter: '@handle or x.com link',
  telegram: 't.me/group',
};
const PENCIL = '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M4 20h4L19 9l-4-4L4 16v4zM13.5 6.5l4 4"/></svg>';

function startDraw(asset) {
  $('panel').classList.remove('open');
  if (asset === 'logo') return openStudio();
  input.value = `/${asset} `;
  input.focus();
}

function thumb(src, field) {
  const img = el('img', `thumb ${field}`);
  img.src = src;
  img.alt = '';
  return img;
}

// One row: You and Co-dev dots, the locked value, a way to add one, and
// anything one of you picked that isn't locked yet.
function fieldRow(f) {
  const cfg = state.config;
  const value = state.draft[f];
  const set = value !== null && value !== undefined;
  const lockedKey = state.locked?.[f] ?? null;
  const mine = seatPick(f, state.you);
  const theirs = seatPick(f, state.them);
  const image = f === 'logo' || f === 'banner';
  const live = drafting();

  const li = el('li', `f-row${set ? ' set' : ''}${cfg.fields[f].required ? '' : ' opt'}`);
  li.dataset.field = f;
  const dots = el('span', 'dots');
  dots.title = 'You · Co-dev';
  for (const p of [mine, theirs]) dots.append(el('i', p && p.key === lockedKey ? 'on' : p ? 'pick' : ''));
  const v = el('span', 'v');
  if (set) v.append(image ? thumb(value, f) : document.createTextNode(describe(f, value)));
  else v.textContent = cfg.fields[f].required ? 'Not agreed' : 'Optional';
  li.append(dots, el('span', 'k', cfg.fields[f].label), v);

  if (live) {
    const act = el('button', `f-act${image ? ' draw' : ''}`);
    act.type = 'button';
    if (image) {
      act.textContent = 'Draw';
      if (f === 'logo') act.disabled = !state.logosLeft || !!state.drawing.me;
      act.title = `Draw ${f === 'logo' ? cfg.logoOptions : cfg.bannerOptions} ${f}s to pick from`;
      act.onclick = () => startDraw(f);
    } else {
      act.innerHTML = PENCIL;
      act.title = `Put a ${cfg.fields[f].label.toLowerCase()} on the table`;
      act.setAttribute('aria-label', act.title);
      act.onclick = () => editField(li, f);
    }
    li.append(act);
  }

  const pending = theirs && theirs.key !== lockedKey && theirs.key !== mine?.key ? ['them', theirs]
    : mine && mine.key !== lockedKey && mine.key !== theirs?.key ? ['me', mine] : null;
  if (pending && live) {
    const [who, p] = pending;
    const picked = pickedValue(f, p);
    const row = el('div', 'f-pend');
    row.append(el('span', 'who', who === 'them' ? 'Co-dev wants' : 'You want'));
    if (picked !== null) row.append(image ? thumb(picked, f) : el('span', 'pv', describe(f, picked)));
    if (who === 'them') {
      const agree = el('button', 'btn btn-primary xs', 'Agree');
      agree.type = 'button';
      agree.onclick = () => {
        agree.disabled = true;
        sendPick(p);
      };
      row.append(agree);
    } else {
      row.append(el('span', 'wait', 'waiting'));
    }
    li.append(row);
    li.classList.add('pending');
  }
  return li;
}

// Type a value straight into the panel: it goes up as a card with your tick.
function editField(li, f) {
  const field = el('input', 'f-input');
  field.maxLength = f === 'description' ? 500 : 200;
  field.placeholder = PLACEHOLDERS[f] ?? '';
  field.setAttribute('aria-label', state.config.fields[f].label);
  li.querySelector('.v').replaceChildren(field);
  li.classList.add('editing');
  li.querySelector('.f-act').hidden = true;
  field.focus();
  field.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const text = field.value.trim();
      if (text) send({ t: 'propose', field: f, value: text });
      field.blur();
    } else if (e.key === 'Escape') {
      e.stopPropagation();
      field.blur();
    }
  });
  field.addEventListener('blur', () => {
    li.classList.remove('editing');
    renderFields(true);
  }, { once: true });
}

function renderFields(force = false) {
  const list = $('fields');
  // Never wipe out what a dev is typing.
  if (!force && list.querySelector('.editing')) return;
  list.replaceChildren(...COIN_FIELDS.map(fieldRow));
}

function renderDraft() {
  const cfg = state.config;
  if (!cfg || MODE !== 'launch') return;
  const d = state.draft;

  const logo = $('pvLogo');
  if (d.logo) {
    const img = el('img');
    img.src = d.logo;
    img.alt = 'Coin logo';
    logo.replaceChildren(img);
    logo.classList.add('set');
  } else {
    logo.replaceChildren(document.createTextNode('No logo yet'));
    logo.classList.remove('set');
  }
  $('pvName').textContent = d.name ?? 'Unnamed coin';
  $('pvName').classList.toggle('unset', !d.name);
  $('pvTicker').textContent = d.ticker ? `$${d.ticker}` : '$???';
  $('pvDesc').textContent = d.description ?? 'No description yet.';
  $('pvDesc').classList.toggle('unset', !d.description);
  $('pvBanner').hidden = !d.banner;
  if (d.banner) $('pvBanner').src = d.banner;
  const socials = socialLinks(d);
  socials.id = 'pvSocials';
  $('pvSocials').replaceWith(socials);

  renderFields();
  renderSettings();

  const required = Object.entries(cfg.fields).filter(([, f]) => f.required).map(([k]) => k);
  const agreed = required.filter((k) => d[k] !== null && d[k] !== undefined).length;
  $('draftCount').textContent = `${agreed}/${required.length} agreed`;
  draftToggle.querySelector('b').textContent = `${agreed}/${required.length}`;

  $('panel').classList.toggle('is-launched', !!state.launched);
  $('panelTitle').textContent = state.launched ? 'Your coin' : 'Coin draft';
  $('draftCount').hidden = !!state.launched;
  renderToggle();
  if (!drafting() && $('charityModal').open) $('charityModal').close();
  renderKeys();
}

function missing() {
  const cfg = state.config;
  if (!cfg) return [];
  return Object.entries(cfg.fields)
    .filter(([k, f]) => f.required && (state.draft[k] === null || state.draft[k] === undefined))
    .map(([, f]) => f.label);
}

// What one launch costs this dev, in words.
const solText = (lamports) => `${(lamports / 1e9).toFixed(9).replace(/0+$/, '').replace(/\.$/, '')} SOL`;
function tokenText(raw) {
  const n = Number(BigInt(raw ?? 0) / 1000n) / 1000; // 6 decimals
  return n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : Math.round(n).toLocaleString();
}

// The launch transaction goes to this dev's wallet. Whatever the wallet
// says, the server hears it: a launch can't wait on one wallet for long.
async function signLaunch() {
  const job = state.launchTx;
  if (!job || state.walletBusy) return;
  state.walletBusy = true;
  renderKeys();
  let signer = null;
  try {
    signer = await getSigner();
    if (!signer.signTransaction) {
      throw new Error("This wallet can only sign and send by itself, and a launch needs both of you to sign one transaction. Try Backpack, Phantom or Solflare.");
    }
    const signed = await signer.signTransaction(fromBase64(job.tx));
    if (state.launchTx === job) send({ t: 'launchSign', tx: toBase64(signed) });
  } catch (err) {
    let why = walletError(err);
    // A launch is a v1 transaction (it's too big for the older kinds).
    if (signer?.signTransaction && !signer.versions?.includes(1) && !/cancelled/.test(why)) {
      why = "This wallet did not advertise v1 signing. Check for an update or try another wallet that supports v1.";
    }
    if (state.launchTx === job) send({ t: 'launchSign', error: why });
  } finally {
    state.walletBusy = false;
    if (state.launchTx === job) state.launchTx = null;
    renderKeys();
  }
}

function renderKeys() {
  const me = state.keys[state.you];
  const them = state.keys[state.them];
  $('keyMe').classList.toggle('on', !!me);
  $('keyThem').classList.toggle('on', !!them);
  const todo = missing();
  const btn = $('keyBtn');
  const l = state.launching;
  if (l && !state.launched) {
    const left = l.deadline ? Math.max(0, Math.ceil((l.deadline - Date.now()) / 1000)) : null;
    const job = state.launchTx;
    const iSigned = !!l.signed?.[state.you];
    btn.disabled = true;
    btn.textContent = 'Launching…';
    let note;
    if (l.stage === 'building') note = 'Both keys turned. Building the launch and test-running it…';
    else if (l.stage === 'signing' && !iSigned) {
      const role = job?.role === 'creator' ? "You're the coin's creator (first key). " : '';
      note = state.walletBusy
        ? `${role}Sign the launch in your wallet: you pay ${job ? solText(job.pays) : 'half'} and get ${job ? tokenText(job.tokens) : 'half the'} tokens. ${job ? "Total platform fee: " + solText(job.fee ?? 0) + ". " : ""}${left ?? ''}s left.`
        : `Waiting for your wallet… ${left ?? ''}s left.`;
    } else if (l.stage === 'signing') note = `Signed. Waiting for your co-dev's wallet… ${left ?? ''}s left.`;
    else if (l.stage === 'sending') note = 'Both signed. Sending the launch…';
    else note = 'Checking the transaction on Solana. Do not retry while confirmation is pending.';
    $('keyNote').textContent = note;
    return;
  }
  btn.disabled = state.phase !== 'room' || !!state.launched || todo.length > 0 || !!me;
  btn.textContent = me ? 'Key turned' : 'Turn my key';

  const secs = state.keyDeadline ? Math.max(0, Math.ceil((state.keyDeadline - Date.now()) / 1000)) : null;
  const bps = state.config?.platform?.bps ?? 100;
  const half = state.draft.buy
    ? ` You each pay ${fmt(state.draft.buy / 2)} SOL plus half the rent and network fee; up to ${bps / 100}% of the dev buy goes to TwoDegens.`
    : '';
  let note;
  if (state.phase !== 'room') note = 'Unlocks when everything is agreed.';
  else if (todo.length) note = `Still to agree on: ${todo.join(', ')}.`;
  else if (me && !them) note = `Waiting for your co-dev's key… ${secs ?? ''}s`;
  else if (them && !me) note = `Your co-dev turned their key. Turn yours: ${secs ?? ''}s left.`;
  else note = `Both keys within 60 seconds launches the coin: your wallets then sign it together.${half}`;
  $('keyNote').textContent = note;
}

$('keyBtn').onclick = () => send({ t: 'key' });

// ---------- Your coin (after launch) ----------

// The nav button opens the panel on phones: the draft count, then the coin's market cap.
function renderToggle() {
  const l = state.launched;
  draftToggle.firstChild.textContent = l ? `$${l.ticker} ` : 'Draft ';
  if (l) draftToggle.querySelector('b').textContent = usd(state.market?.mcap);
}

function renderLaunched() {
  const l = state.launched;
  if (!l) return;
  $('ccLogo').src = l.logo;
  $('ccName').textContent = l.name;
  $('ccTicker').textContent = `$${l.ticker}`;
  $('ccBanner').hidden = !l.banner;
  if (l.banner) $('ccBanner').src = l.banner;
  $('coinCard').classList.toggle('has-banner', !!l.banner);
  $('ccDesc').hidden = !l.description;
  $('ccDesc').textContent = l.description ?? '';
  const socials = socialLinks(l);
  socials.id = 'ccSocials';
  $('ccSocials').replaceWith(socials);

  $('ccCaText').textContent = l.mint ? `${l.mint.slice(0, 6)}…${l.mint.slice(-6)}` : 'Not set';
  $('ccCaCopy').innerHTML = COPY_ICON;
  $('ccCa').disabled = !l.mint;
  const href = l.mint ? links(l.mint) : null;
  for (const [id, key] of [['ccPump', 'pump'], ['ccSolscan', 'solscan'], ['ccDex', 'dex']]) {
    if (href) $(id).href = href[key];
    else $(id).removeAttribute('href');
  }

  $('ccPair').replaceChildren(withLogo(l.pairLabel, pairById(l.pair)?.logo, 'round'));
  $('ccBuy').textContent = l.buyLabel;
  $('ccFees').replaceChildren(withLogo(describe('fees', l.fees), charityById(l.fees)?.logo, 'tile'));
  $('ccFees').title = l.feesLabel;
  $('ccMayhem').textContent = l.mayhem ? 'On for 24h' : 'Off';
  const devs = l.devs ?? [];
  const seats = state.you === 'B' ? ['B', 'A'] : ['A', 'B'];
  $('ccDevs').replaceChildren(...seats.map((seat) => {
    const wallet = devs[seat === 'A' ? 0 : 1];
    const a = extLink(`${seat === state.you ? 'You' : 'Co-dev'} ${shortAddress(wallet)}`, `https://solscan.io/account/${wallet}`);
    a.className = 'dev-chip';
    return a;
  }));
  $('coinCard').classList.add('on');
  renderTf();
  renderMarket();
  $('panel').scrollTop = 0;
  renderDraft();
}

$('ccCa').onclick = () => state.launched?.mint && copyText(state.launched.mint, $('ccCaCopy'));

$('tfTabs').addEventListener('click', (e) => {
  const tf = e.target.closest('[data-tf]')?.dataset.tf;
  if (!tf) return;
  state.tf = tf;
  renderTf();
  renderMarket();
});

function renderTf() {
  $('tfTabs').querySelectorAll('[data-tf]').forEach((b) => {
    b.classList.toggle('on', b.dataset.tf === state.tf);
    b.setAttribute('aria-selected', String(b.dataset.tf === state.tf));
  });
}

function setMarket(m) {
  if (!m || (state.launched && m.mint !== state.launched.mint)) return;
  state.market = m;
  const last = state.history.at(-1);
  if (m.mcap !== null && m.mcap !== undefined && (!last || m.updatedAt > last[0])) {
    state.history.push([m.updatedAt, m.mcap]);
    if (state.history.length > 360) state.history.shift();
  }
  renderMarket();
}

// Money in the pump.fun style: $25.2K, $4.61M.
function usd(v) {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const abs = Math.abs(v);
  const [d, s] = abs >= 1e9 ? [1e9, 'B'] : abs >= 1e6 ? [1e6, 'M'] : abs >= 1e3 ? [1e3, 'K'] : [1, ''];
  const n = v / d;
  return `$${n >= 100 || !s ? Math.round(n * (s ? 1 : 100)) / (s ? 1 : 100) : n.toFixed(n >= 10 ? 1 : 2)}${s}`;
}

// Tiny prices with the zero count in subscript: $0.0₄2517.
function price(v) {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  if (v >= 1) return `$${v.toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
  if (v >= 0.001) return `$${v.toPrecision(3)}`;
  const m = v.toFixed(20).match(/^0\.(0+)(\d{4})/);
  if (!m) return '$0';
  const sub = [...String(m[1].length)].map((c) => '₀₁₂₃₄₅₆₇₈₉'[c]).join('');
  return `$0.0${sub}${m[2]}`;
}

const count = (v) => (v === null || v === undefined ? '—' : v.toLocaleString('en-US'));

function pct(v) {
  if (v === null || v === undefined || !Number.isFinite(v)) return '';
  const a = Math.abs(v);
  return `${v >= 0 ? '+' : '−'}${a >= 100 ? Math.round(a).toLocaleString('en-US') : a.toFixed(1)}%`;
}

function ago(t) {
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

function renderMarket() {
  const l = state.launched;
  if (!l) return;
  const m = state.market;
  const found = !!m?.found;
  const st = m?.stats?.[state.tf] ?? null;

  const status = $('ccStatus');
  status.className = `cc-status ${!found ? 'wait' : m.graduated ? 'grad' : 'live'}`;
  status.lastChild.textContent = !found ? 'Waiting' : m.graduated ? 'Migrated' : 'Live';
  status.title = !found ? 'No trades on-chain yet' : m.graduated ? 'Trading on PumpSwap' : 'Trading on the bonding curve';

  $('mcValue').textContent = usd(m?.mcap);
  const chg = $('mcChange');
  chg.textContent = st?.change !== null && st?.change !== undefined ? `${pct(st.change)} ${state.tf}` : '';
  chg.className = `chg${st?.change > 0 ? ' up' : st?.change < 0 ? ' down' : ''}`;
  $('mcPrice').textContent = `Price ${price(m?.price)}`;
  drawSpark();

  const curve = m?.curve;
  const progress = m?.graduated ? 1 : curve?.progress ?? 0;
  const shown = progress * 100;
  $('curvePct').textContent = `${shown === 0 || shown === 100 ? shown : shown < 0.1 ? '<0.1' : shown.toFixed(1)}%`;
  $('curveFill').style.width = `${shown}%`;
  $('curveBox').classList.toggle('done', progress >= 1);
  let note = 'Fills as people buy. At 100% the coin migrates to PumpSwap.';
  if (m?.graduated) note = `Migrated to PumpSwap${m.graduatedAt ? ` ${ago(Date.parse(m.graduatedAt))} ago` : ''}.`;
  else if (curve?.quoteInCurve !== null && curve?.quoteInCurve !== undefined) {
    const q = curve.quoteInCurve;
    note = `${q >= 100 ? Math.round(q).toLocaleString('en-US') : q.toPrecision(3)} ${curve.quote} in the curve. Migrates to PumpSwap at 100%.`;
  }
  $('curveNote').textContent = note;

  $('stVol').textContent = st ? usd(st.volume) : '—';
  $('stLiq').textContent = usd(m?.liquidity);
  $('stHolders').textContent = count(m?.holders);
  $('stTraders').textContent = count(st?.traders);
  $('stBuys').textContent = count(st?.buys ?? 0);
  $('stSells').textContent = count(st?.sells ?? 0);
  const total = (st?.buyVolume ?? 0) + (st?.sellVolume ?? 0);
  $('flowBuy').style.width = `${total ? (st.buyVolume / total) * 100 : 50}%`;
  $('flowBuy').parentElement.classList.toggle('empty', !total);
  $('stBuyVol').textContent = st ? usd(st.buyVolume) : '';
  $('stSellVol').textContent = st ? usd(st.sellVolume) : '';

  $('ccTop').textContent = m?.topHolders !== null && m?.topHolders !== undefined ? `${m.topHolders.toFixed(1)}% of supply` : '—';
  $('ccAuth').textContent = m?.mintAuthorityOff === null || m?.mintAuthorityOff === undefined
    ? '—'
    : m.mintAuthorityOff && m.freezeAuthorityOff ? 'Both revoked' : 'Not revoked';
  $('ccAuth').className = m?.mintAuthorityOff && m?.freezeAuthorityOff ? 'ok' : '';
  renderClock();
  renderToggle();
}

// The market cap since this chat was opened, as a small area chart.
function drawSpark() {
  const pts = state.history;
  const svg = $('spark');
  const W = 300;
  const H = 70;
  $('spark').closest('.mc-box').classList.toggle('flat', pts.length < 2);
  if (pts.length < 2) {
    $('sparkLine').setAttribute('d', `M0 ${H / 2} L${W} ${H / 2}`);
    $('sparkArea').setAttribute('d', '');
    svg.className.baseVal = 'spark flat';
    $('sparkNote').textContent = state.market?.found ? 'The chart fills in while this chat is open' : 'No trades yet';
    return;
  }
  const t0 = pts[0][0];
  const t1 = pts.at(-1)[0];
  const vs = pts.map((p) => p[1]);
  const lo = Math.min(...vs);
  const hi = Math.max(...vs);
  const pad = (hi - lo) * 0.12 || hi * 0.01 || 1;
  const x = (t) => ((t - t0) / (t1 - t0 || 1)) * W;
  const y = (v) => H - ((v - (lo - pad)) / (hi - lo + pad * 2)) * H;
  const line = pts.map(([t, v], i) => `${i ? 'L' : 'M'}${x(t).toFixed(1)} ${y(v).toFixed(1)}`).join(' ');
  $('sparkLine').setAttribute('d', line);
  $('sparkArea').setAttribute('d', `${line} L${W} ${H} L0 ${H} Z`);
  svg.className.baseVal = `spark ${vs.at(-1) >= vs[0] ? 'up' : 'down'}`;
  $('sparkNote').textContent = `Last ${ago(t0)}`;
}

// Ages that tick: "launched 3m ago", "updated 4s ago".
function renderClock() {
  const l = state.launched;
  if (!l) return;
  $('ccAge').textContent = `${ago(l.at)} ago`;
  const m = state.market;
  $('ccUpdated').textContent = m?.updatedAt
    ? `Live data from Jupiter and the bonding curve · updated ${ago(m.updatedAt)} ago`
    : 'Live data from Jupiter and the bonding curve';
}

// ---------- Timer ----------

let clockTick = 0;
setInterval(() => {
  if (state.phase === 'room' && state.launched) {
    timerEl.textContent = state.status === 'closed' ? 'Closed' : 'Launched';
    timerEl.className = `timer done${state.status === 'closed' ? ' off' : ''}`;
    if (++clockTick % 4 === 0) renderClock();
  } else if (state.phase === 'room' && state.endsAt) {
    const left = Math.max(0, state.endsAt - Date.now());
    const m = Math.floor(left / 60000);
    const s = Math.floor((left % 60000) / 1000);
    timerEl.textContent = `${m}:${String(s).padStart(2, '0')}`;
    timerEl.className = `timer${left < 60000 ? ' low' : ''}`;
  } else if (state.phase === 'room' && state.startedAt) {
    // Talk and duel rooms have no deadline: the clock counts up.
    const gone = Math.max(0, Date.now() - state.startedAt);
    const m = Math.floor(gone / 60000);
    const s = Math.floor((gone % 60000) / 1000);
    timerEl.textContent = `${m}:${String(s).padStart(2, '0')}`;
    timerEl.className = 'timer up';
  } else {
    timerEl.textContent = '--:--';
    timerEl.className = 'timer';
  }
  if (state.keyDeadline || state.launching?.deadline) renderKeys();
  if (MODE === 'duel') duelUI.tick();
  renderTyping();
}, 250);

connect();
