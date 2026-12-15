// Duel room UI: challenge cards, round cards, the duel panel. The server
// runs the rounds (lib/duel.js) and holds stakes in escrow (lib/escrow.js);
// this file shows them, has the wallet sign this player's stake, seals and
// reveals their seed or throw, and checks every result in the browser.

import { getSigner, walletError, fromBase64, toBase64, base58 } from '/wallet.js';
import { moveArt } from './throw-hands.js';
import { createArena } from './arena.js';

const GAMES = {
  flip: { label: 'Coin flip', verb: 'Flip', blurb: 'Call heads or tails' },
  dice: { label: 'Dice', verb: 'Roll', blurb: 'Both roll 1-100, higher wins' },
  rps: { label: 'Rock paper scissors', verb: 'Throw', blurb: 'Throws stay sealed till both are in' },
};
const ICONS = { flip: 'gold', dice: 'dice', rps: 'scissors' };
const MOVES = ['rock', 'paper', 'scissors'];
const DEFAULT_STAKES = [0, 0.01, 0.05, 0.1, 0.25, 0.5, 1];
const PREFS_KEY = 'twodevs.duel';

const other = (seat) => (seat === 'A' ? 'B' : 'A');
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const sol = (n) => `${Math.round(n * 10000) / 10000} SOL`;
const signed = (n) => (n > 0 ? `+${sol(n)}` : n < 0 ? `−${sol(-n)}` : '±0 SOL');
const short = (h) => (h ? `${h.slice(0, 6)}…${h.slice(-4)}` : '');

function randomHex(bytes = 32) {
  const a = crypto.getRandomValues(new Uint8Array(bytes));
  return [...a].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// SHA-256 as hex. Web Crypto where the page is secure; a plain version
// otherwise (a phone opening the dev server over the LAN, say).
export async function sha256(text) {
  const data = new TextEncoder().encode(text);
  if (crypto.subtle) {
    const buf = await crypto.subtle.digest('SHA-256', data);
    return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  return sha256Plain(data);
}

function sha256Plain(bytes) {
  const K = [];
  const H = [];
  const frac = (x) => ((x - Math.floor(x)) * 2 ** 32) >>> 0;
  for (let n = 2, found = 0; found < 64; n++) {
    if ([...Array(n - 2)].some((_, i) => n % (i + 2) === 0)) continue;
    if (found < 8) H.push(frac(n ** (1 / 2)));
    K.push(frac(n ** (1 / 3)));
    found++;
  }
  const len = bytes.length;
  const padded = new Uint8Array(((len + 9 + 63) >> 6) << 6);
  padded.set(bytes);
  padded[len] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 4, len * 8);
  view.setUint32(padded.length - 8, Math.floor((len * 8) / 2 ** 32));
  const rotr = (x, n) => (x >>> n) | (x << (32 - n));
  const w = new Uint32Array(64);
  for (let o = 0; o < padded.length; o += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(o + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      const t1 = (h + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i]) >>> 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      [h, g, f, e, d, c, b, a] = [g, f, e, (d + t1) >>> 0, c, b, a, (t1 + t2) >>> 0];
    }
    [a, b, c, d, e, f, g, h].forEach((v, i) => { H[i] = (H[i] + v) >>> 0; });
  }
  return H.map((v) => v.toString(16).padStart(8, '0')).join('');
}

// Redo the server's maths. Returns true when everything adds up.
async function check(m) {
  const f = m.fair;
  const r = m.result;
  if (!f || !r) return false;
  const sealOf = (seat) => (m.game === 'rps' ? sha256(`${f.moves[seat]}:${f.salts[seat]}`) : sha256(f.seeds[seat]));
  if (m.game === 'rps') {
    for (const seat of ['A', 'B']) if ((await sha256(`${f.moves[seat]}:${f.salts[seat]}`)) !== m.sealed[seat]) return false;
    const beats = { rock: 'scissors', paper: 'rock', scissors: 'paper' };
    const w = f.moves.A === f.moves.B ? null : beats[f.moves.A] === f.moves.B ? 'A' : 'B';
    return w === (r.winner ?? null);
  }
  if ((await sha256(f.serverSeed)) !== m.commit) return false;
  // Each seed was sealed before either was shown.
  for (const seat of ['A', 'B']) if ((await sealOf(seat)) !== m.sealed[seat]) return false;
  const hash = await sha256(`${f.serverSeed}:${f.seeds.A}:${f.seeds.B}`);
  if (hash !== r.hash) return false;
  if (m.game === 'flip') {
    const face = parseInt(hash.slice(0, 8), 16) % 2 === 0 ? 'heads' : 'tails';
    return face === r.face && r.winner === (face === m.call ? m.challenger : other(m.challenger));
  }
  const a = (parseInt(hash.slice(0, 8), 16) % 100) + 1;
  const b = (parseInt(hash.slice(8, 16), 16) % 100) + 1;
  return a === r.rolls.A && b === r.rolls.B && (r.winner ?? null) === (a === b ? null : a > b ? 'A' : 'B');
}

export function createDuel({ state, send, el, $, tickMarks, peer, yourPeer, closePanel }) {
  const d = { score: { A: 0, B: 0 }, net: { A: 0, B: 0 }, played: 0, open: null, active: null };
  const throws = new Map(); // round id -> { seed } or { move, salt }, and whether it was revealed
  const funding = new Map(); // round id -> { busy: 'wallet' | 'sending' | null, error }
  const asks = new Map(); // round id -> the stake transaction we're waiting for
  const watching = new Set(); // rounds seen before they finished
  const live = new Set(); // rounds that just finished on screen: animate once
  const checks = new Map(); // round id -> Promise<boolean>
  let prefs = { game: 'flip', call: 'heads', stake: 0 };
  try {
    prefs = { ...prefs, ...JSON.parse(localStorage.getItem(PREFS_KEY)) };
  } catch {}

  const stakes = () => state.config?.duel?.stakes ?? DEFAULT_STAKES;
  const me = () => state.you;
  const them = () => state.them;
  const inRoom = () => state.phase === 'room';
  const sideOf = (m, seat) => (m.challenger === seat ? m.call : m.call === 'heads' ? 'tails' : 'heads');
  const termsText = (stake) => (stake ? `${sol(stake)} each · pot ${sol(stake * 2)}` : 'For fun, no stake');
  // The winner gets the pot minus the platform fee (1%), worked out in lamports like the server.
  const feeBps = () => state.config?.platform?.bps ?? 100;
  const payout = (stake) => {
    const pot = Math.round(stake * 2 * 1e9);
    return (pot - Math.floor((pot * feeBps()) / 10000)) / 1e9;
  };
  const feePct = () => `${feeBps() / 100}%`;
  const arena = createArena({ el, me, them, peer, sideOf, sol, games: GAMES, closePanel });

  function verified(m) {
    if (!checks.has(m.id)) checks.set(m.id, check(m).catch(() => false));
    return checks.get(m.id);
  }

  function icon(game, cls = 'dg-ico') {
    const span = el('span', cls);
    span.innerHTML = '<svg class="sticker" aria-hidden="true"><use href="/room-icons.svg#' + ICONS[game] + '"/></svg>';
    return span;
  }

  // An address or transaction, linked to the explorer when there is one.
  function chainLink(kind, id, text) {
    const base = state.config?.chain?.explorer;
    const a = el(base ? 'a' : 'span', 'mono', text ?? short(id));
    if (base) {
      a.href = `${base}/${kind}/${id}`;
      a.target = '_blank';
      a.rel = 'noopener';
    }
    a.title = id;
    return a;
  }

  function btn(text, cls, onclick) {
    const b = el('button', `btn ${cls}`, text);
    b.type = 'button';
    b.onclick = onclick;
    return b;
  }

  // ---------- Challenge card ----------

  function renderChallenge(m) {
    const mine = m.from === me();
    const accepted = m.status === 'accepted';
    const card = el('div', `duel-card challenge${['replaced', 'cancelled'].includes(m.status) ? ' stale' : ''}${accepted ? ' locked' : ''}`);
    const head = el('div', 'of-head');
    head.append(el('span', 'of-title', 'Challenge'), tickMarks({ me: mine || accepted, them: !mine || accepted }));

    const body = el('div', 'dg-body');
    const game = el('div', 'dg-game');
    game.append(icon(m.game), el('b', null, GAMES[m.game].label));
    body.append(game, el('div', 'dg-terms', termsText(m.stake)));
    if (m.game === 'flip') {
      body.append(el('div', 'dg-call', mine ? `You call ${cap(m.call)}` : `They call ${cap(m.call)}, you get ${cap(sideOf(m, me()))}`));
    }

    const foot = el('div', 'of-foot');
    foot.append(el('span', 'of-by', mine ? 'You challenged' : `${yourPeer} challenged you`));
    if (m.status === 'open' && inRoom()) {
      if (mine) {
        foot.append(el('span', 'of-state', 'Waiting'), btn('Cancel', 'btn-ghost sm', () => send({ t: 'cancel', msgId: m.id })));
      } else {
        foot.append(btn(m.stake ? `Accept · ${sol(m.stake)}` : 'Accept', 'btn-primary sm', (e) => {
          e.currentTarget.disabled = true;
          send({ t: 'accept', msgId: m.id });
        }));
      }
    } else {
      const label = { accepted: 'Accepted', replaced: 'Replaced', cancelled: 'Cancelled', open: 'Not played' }[m.status];
      foot.append(el('span', `of-state${accepted ? ' ok' : ''}`, label));
    }
    card.append(head, body, foot);
    return card;
  }

  // ---------- Round card ----------

  function coin(m, isLive) {
    const c = el('div', 'flip-coin');
    const face = m.result?.face;
    if (face) c.classList.add(`show-${face}`, ...(isLive ? ['spin'] : []));
    const heads = el('i', 'face heads');
    heads.innerHTML = '<svg class="sticker" aria-hidden="true"><use href="/room-icons.svg#gold"/></svg>';
    const tails = el('i', 'face tails');
    tails.innerHTML = '<svg class="sticker" aria-hidden="true"><use href="/room-icons.svg#silver"/></svg>';
    c.append(heads, tails);
    c.setAttribute('role', 'img');
    c.setAttribute('aria-label', face ? cap(face) : 'Coin flip');
    return c;
  }

  function die(label, value, win, isLive) {
    const box = el('div', `die${win ? ' win' : ''}`);
    const b = el('b', null, value ?? '?');
    box.append(b, el('span', null, label));
    if (isLive && value) {
      // A short tumble before the real number lands.
      const started = Date.now();
      const spin = setInterval(() => {
        if (Date.now() - started > 900) {
          clearInterval(spin);
          b.textContent = value;
          box.classList.add('landed');
        } else {
          b.textContent = 1 + Math.floor(Math.random() * 100);
        }
      }, 60);
    }
    return box;
  }

  function hand(label, move, state_, win) {
    const box = el('div', `hand${win ? ' win' : ''}${state_ ? ` ${state_}` : ''}`);
    const icon = moveArt(move || 'hidden');
    const title = move ? cap(move) : state_ === 'sealed' ? 'Sealed' : 'Choosing';
    box.append(icon, el('span', null, label), el('strong', null, title));
    return box;
  }

  function resultText(m) {
    const r = m.result;
    const pot = m.stake ? ` ${m.escrow?.settlement?.status === "paid" ? "" : "≈ "}${sol(r.payout ?? payout(m.stake))}` : '';
    if (!r.winner) return m.stake ? 'Tie · stakes back' : 'Tie';
    const won = r.winner === me();
    return won ? `You win${pot}` : `${peer} wins${pot}`;
  }

  function stage(m, isLive) {
    const s = el('div', 'dg-stage');
    const r = m.result;
    if (m.game === 'flip') {
      s.append(coin(m, isLive));
      if (r?.face) s.append(el('strong', 'flip-label', cap(r.face)));
      const sides = el('div', 'dg-sides');
      sides.append(el('span', null, `You: ${cap(sideOf(m, me()))}`), el('span', null, `${peer}: ${cap(sideOf(m, them()))}`));
      s.append(sides);
    } else if (m.game === 'dice') {
      s.append(die('You', r?.rolls?.[me()], r?.winner === me(), isLive), el('span', 'dg-vs', 'vs'), die(peer, r?.rolls?.[them()], r?.winner === them(), isLive));
    } else {
      const myMove = m.fair?.moves?.[me()] ?? throws.get(m.id)?.move ?? null;
      const theirMove = m.fair?.moves?.[them()] ?? null;
      s.append(
        hand('You', myMove, m.sealed?.[me()] && !m.fair ? 'mine' : '', r?.winner === me()),
        el('span', 'dg-vs', 'vs'),
        hand(peer, theirMove, m.sealed?.[them()] && !m.fair ? 'sealed' : '', r?.winner === them()),
      );
    }
    return s;
  }

  function readyPills(m) {
    const row = el('div', 'dg-ready');
    for (const [label, seat] of [['You', me()], [peer, them()]]) {
      const on = m.ready?.[seat];
      const pill = el('span', `tk${on ? ' on' : ''}`);
      const dot = el('i');
      dot.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
      pill.append(dot, document.createTextNode(label));
      row.append(pill);
    }
    return row;
  }

  function countdown(m) {
    const c = el('span', 'dg-clock');
    c.dataset.deadline = m.deadline;
    c.textContent = clockText(m.deadline);
    return c;
  }

  const clockText = (deadline) => `${Math.max(0, Math.ceil((deadline - Date.now()) / 1000))}s`;

  async function sealSeed(m, button) {
    button.disabled = true;
    const seed = randomHex(32);
    throws.set(m.id, { seed, revealed: false });
    send({ t: 'seal', msgId: m.id, hash: await sha256(seed) });
  }

  async function throwMove(m, move, buttons) {
    buttons.forEach((b) => { b.disabled = true; });
    const salt = randomHex(16);
    throws.set(m.id, { move, salt, revealed: false });
    send({ t: 'seal', msgId: m.id, hash: await sha256(`${move}:${salt}`) });
  }

  function actions(m) {
    const box = el('div', 'dg-actions');
    if (!inRoom()) return box;
    if (m.status === 'ready') {
      const mine = m.ready?.[me()];
      if (m.game === 'rps' && !mine) {
        const row = el('div', 'moves');
        const buttons = MOVES.map(move => {
          const b = el('button', 'move');
          b.type = 'button';
          b.dataset.move = move;
          b.append(moveArt(move), el('span', null, cap(move)));
          b.onclick = () => throwMove(m, move, buttons);
          return b;
        });
        row.append(...buttons);
        box.append(row);
      } else if (!mine) {
        box.append(btn(GAMES[m.game].verb, 'btn-primary dg-go', (e) => sealSeed(m, e.currentTarget)));
      } else {
        box.append(el('span', 'dg-wait', `Sealed. Waiting for ${yourPeer.toLowerCase()}…`));
      }
      const meta = el('div', 'dg-meta');
      meta.append(readyPills(m), countdown(m));
      box.append(meta);
    } else if (m.status === 'reveal') {
      box.append(el('span', 'dg-wait', `Both ${m.game === 'rps' ? 'throws' : 'seeds'} are sealed. Revealing…`));
    }
    return box;
  }

  function fairBox(m) {
    const det = el('details', 'fair');
    const sum = el('summary', 'fair-sum checking', 'Checking the result…');
    det.append(sum);
    const dl = el('dl');
    const row = (k, v) => dl.append(el('dt', null, k), el('dd', 'mono', v ?? '—'));
    const f = m.fair;
    if (m.game === 'rps') {
      for (const [label, seat] of [['You', me()], [peer, them()]]) {
        row(`${label}: sealed`, m.sealed?.[seat]);
        row(`${label}: throw + salt`, f.moves?.[seat] ? `${f.moves[seat]} : ${f.salts[seat]}` : 'not revealed');
      }
      if (m.result?.fee) row(`TwoDegens fee (${feePct()} of the pot)`, sol(m.result.fee));
      dl.append(el('dd', 'rule', 'Sealed = sha256("move:salt"). Each throw was sealed before either was shown.'));
    } else {
      row('Commit (shown first)', m.commit);
      row('Server seed', f.serverSeed);
      row('Your seal', m.sealed?.[me()]);
      row('Your seed', f.seeds?.[me()]);
      row(`${peer}'s seal`, m.sealed?.[them()]);
      row(`${peer}'s seed`, f.seeds?.[them()]);
      row('Result hash', m.result?.hash);
      if (m.result?.fee) row(`TwoDegens fee (${feePct()} of the pot)`, sol(m.result.fee));
      dl.append(el('dd', 'rule', m.game === 'flip'
        ? 'Seal = sha256(seed), sent before either seed was shown. hash = sha256("server:seedA:seedB"). First 8 hex digits even = heads, odd = tails.'
        : 'Seal = sha256(seed), sent before either seed was shown. hash = sha256("server:seedA:seedB"). Hex 0-7 for player A, 8-15 for B, each % 100 + 1.'));
    }
    if (m.escrow) {
      dl.append(el('dt', null, 'Escrow'), el('dd', null));
      dl.lastChild.append(chainLink('account', m.escrow.address, m.escrow.address));
      if (m.escrow.settlement?.signature) {
        dl.append(el('dt', null, 'Payout'), el('dd', null));
        dl.lastChild.append(chainLink('tx', m.escrow.settlement.signature, m.escrow.settlement.signature));
      }
    }
    det.append(dl);
    verified(m).then((ok) => {
      sum.classList.remove('checking');
      sum.classList.toggle('ok', ok);
      sum.classList.toggle('bad', !ok);
      sum.textContent = ok ? 'Fair: checked in your browser' : "Doesn't add up: this result failed the check";
    });
    return det;
  }

  function isLatest(m) {
    const rounds = [...state.messages.values()].filter((x) => x.kind === 'round');
    return rounds.at(-1)?.id === m.id;
  }

  function rematch(m) {
    send({ t: 'challenge', game: m.game, stake: m.stake, call: m.game === 'flip' ? sideOf(m, me()) : undefined });
  }

  // ---------- Stakes ----------

  const STAKE_STATE = { none: 'not in yet', failed: 'not in yet', pending: 'confirming', confirmed: 'in' };
  const OFF = {
    unfunded: (m) => (m.stake ? "The stakes didn't both come in, so the round is off. Anything put in goes back." : 'Time ran out.'),
    left: (m) => (m.stake ? 'Someone left, so the round is off. Stakes go back.' : 'Someone left, so the round is off.'),
    expired: (m) => (m.stake ? "Time ran out before you both played, so the round is off. Stakes go back." : 'Time ran out.'),
    // A sealed seed or throw that never came: a paused page, a dropped connection.
    unrevealed: (m) => `${m.game === 'rps' ? 'A throw' : 'A seed'} didn't come in time, so the round is off.${m.stake ? ' Stakes go back.' : ''}`,
  };

  function stakePills(m) {
    const row = el('div', 'dg-ready');
    for (const [label, seat] of [['You', me()], [peer, them()]]) {
      const st = m.escrow?.deposits?.[seat] ?? 'none';
      const pill = el('span', `tk${st === 'confirmed' ? ' on' : st === 'pending' ? ' wait' : ''}`);
      const dot = el('i');
      dot.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
      pill.append(dot, document.createTextNode(`${label}: ${STAKE_STATE[st]}`));
      row.append(pill);
    }
    return row;
  }

  // Before a staked round starts: each player puts their stake in escrow.
  function fundBox(m) {
    const box = el('div', 'dg-actions dg-fund');
    const mine = m.escrow?.deposits?.[me()] ?? 'none';
    const f = funding.get(m.id) ?? {};
    if (inRoom()) {
      if (mine === 'confirmed') box.append(el('span', 'dg-wait', `Your ${sol(m.stake)} is in. Waiting for ${yourPeer.toLowerCase()}…`));
      else if (mine === 'pending' || f.busy === 'sending') box.append(el('span', 'dg-wait', 'Sending your stake. It takes a few seconds…'));
      else {
        const b = btn(f.busy === 'wallet' ? 'Check your wallet…' : `Put in ${sol(m.stake)}`, 'btn-primary dg-go', () => putIn(m));
        b.disabled = f.busy === 'wallet';
        box.append(b);
      }
      if (f.error) box.append(el('div', 'dg-err', f.error));
    }
    const meta = el('div', 'dg-meta');
    meta.append(stakePills(m), countdown(m));
    const where = el('div', 'dg-escrow');
    where.append(document.createTextNode("Both stakes go into this round's own escrow, "), chainLink('account', m.escrow.address), document.createTextNode(', and it starts when both are in.'));
    box.append(meta, where);
    return box;
  }

  function settlementLine(m) {
    if (!m.escrow) return null;
    const s = m.escrow.settlement;
    const won = !!m.result?.winner;
    const line = el('div', 'dg-paid');
    if (!s || s.status === 'pending') line.append(el('span', 'dg-wait', won ? 'Paying out from escrow…' : 'Sending stakes back from escrow…'));
    else if (s.status === 'paid') {
      line.classList.add('ok');
      line.append(document.createTextNode(won ? 'Paid out on-chain · ' : 'Stakes sent back on-chain · '), chainLink('tx', s.signature, 'view transaction'));
    } else if (s.status === 'nothing') line.append(document.createTextNode('No stake came in, so nothing to send back.'));
    else line.append(document.createTextNode('Settlement needs review. Keep the escrow address and contact support.'));
    return line;
  }

  function redraw(id) {
    const m = state.messages.get(id);
    const node = document.querySelector(`.msg[data-id="${id}"]`);
    if (m && node) node.replaceChildren(renderRound(m));
  }

  // The server builds the stake transaction; the wallet signs it.
  function askTx(id) {
    return new Promise((resolve, reject) => {
      const ask = { resolve, reject };
      asks.set(id, ask);
      send({ t: 'depositTx', msgId: id });
      setTimeout(() => {
        if (asks.get(id) !== ask) return;
        asks.delete(id);
        reject(new Error("The server didn't answer. Try again."));
      }, 15_000);
    });
  }

  async function putIn(m) {
    const f = { busy: 'wallet', error: null };
    funding.set(m.id, f);
    redraw(m.id);
    try {
      const signer = await getSigner();
      const tx = fromBase64(await askTx(m.id));
      if (signer.signTransaction) {
        send({ t: 'deposit', msgId: m.id, tx: toBase64(await signer.signTransaction(tx)) });
      } else {
        send({ t: 'deposit', msgId: m.id, signature: base58(await signer.signAndSend(tx)) });
      }
      f.busy = 'sending';
    } catch (err) {
      f.busy = null;
      f.error = walletError(err);
    }
    redraw(m.id);
  }

  function renderRound(m) {
    const isLive = live.has(m.id);
    const card = el('div', `duel-card round ${m.game} ${m.status}${isLive ? ' live' : ''}`);
    const head = el('div', 'of-head');
    head.append(el('span', 'of-title', `Round ${m.no} · ${GAMES[m.game].label}`), el('span', `dg-pot${m.stake ? '' : ' free'}`, m.stake ? `Pot ${sol(m.stake * 2)}` : 'For fun'));
    card.append(head, stage(m, isLive));

    if (m.status === 'done') {
      const won = m.result.winner === me();
      card.append(el('div', `dg-result${won ? ' won' : m.result.winner ? ' lost' : ' tie'}`, resultText(m)));
    } else if (m.status === 'expired') {
      card.append(el('div', 'dg-result tie', (OFF[m.reason] ?? OFF.expired)(m)));
    }
    if (m.status === 'funding') card.append(fundBox(m));
    else card.append(actions(m));
    const paid = ['done', 'expired'].includes(m.status) && settlementLine(m);
    if (paid) card.append(paid);

    const foot = el('div', 'of-foot');
    if (m.status === 'done') {
      foot.append(fairBox(m));
      if (inRoom() && isLatest(m) && !d.active && !d.open) foot.append(btn('Rematch', 'btn-ghost sm', () => rematch(m)));
    } else if (m.commit && m.status !== 'expired') {
      const lock = el('span', 'of-by mono', `Seed locked: ${short(m.commit)}`);
      lock.title = `sha256 of the server's seed: ${m.commit}`;
      foot.append(lock);
    }
    if (foot.childNodes.length) card.append(foot);
    // Mount only after the message is in the room. Updates reuse the same stage.
    if (inRoom()) queueMicrotask(() => {
      if (card.isConnected && inRoom()) arena.update(m, card, verified);
    });
    return card;
  }

  // ---------- Panel ----------

  function chips(container, items, current, onPick) {
    container.replaceChildren(...items.map(([value, label]) => {
      const b = el('button', `chip-btn${value === current ? ' on' : ''}`, label);
      b.type = 'button';
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', String(value === current));
      b.onclick = () => onPick(value);
      return b;
    }));
  }

  function savePrefs() {
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
    } catch {}
  }

  function renderPanel() {
    if (!stakes().includes(prefs.stake)) prefs.stake = 0;
    $('gamePick').replaceChildren(...Object.entries(GAMES).map(([id, g]) => {
      const b = el('button', `game-opt${prefs.game === id ? ' on' : ''}`);
      b.type = 'button';
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', String(prefs.game === id));
      const t = el('span', 'go-t');
      t.append(el('b', null, g.label), el('small', null, g.blurb));
      b.append(icon(id, 'go-ico'), t);
      b.onclick = () => {
        prefs.game = id;
        savePrefs();
        renderPanel();
      };
      return b;
    }));
    $('callPart').hidden = prefs.game !== 'flip';
    chips($('callPick'), [['heads', 'Heads'], ['tails', 'Tails']], prefs.call, (v) => {
      prefs.call = v;
      savePrefs();
      renderPanel();
    });
    chips($('stakePick'), stakes().map((s) => [s, s ? `${s}` : 'Free']), prefs.stake, (v) => {
      prefs.stake = v;
      savePrefs();
      renderPanel();
    });

    const open = d.open && state.messages.get(d.open);
    const counter = open?.status === 'open' && open.from === them();
    const send_ = $('challengeSend');
    send_.textContent = `${counter ? 'Counter-offer' : 'Challenge'} · ${prefs.stake ? `${sol(prefs.stake)} each` : 'for fun'}`;
    send_.disabled = !inRoom() || !!d.active;
    $('challengeFor').textContent = counter ? 'replaces theirs' : '';
    $('challengeNote').textContent = d.active
      ? 'Finish this round first.'
      : prefs.stake
        ? `Winner gets at least ${sol(payout(prefs.stake))} (fee up to ${feePct()}). Both stakes go into escrow first; ${yourPeer.toLowerCase()} has to accept.`
        : stakes().length > 1
          ? `Plays for fun. ${yourPeer} has to accept.`
          : `Staked duels are paused right now, so this plays for fun. ${yourPeer} has to accept.`;

    $('scoreMe').textContent = d.score[me()] ?? 0;
    $('scoreThem').textContent = d.score[them()] ?? 0;
    const netMe = d.net[me()] ?? 0;
    const netThem = d.net[them()] ?? 0;
    $('netMe').textContent = signed(netMe);
    $('netThem').textContent = signed(netThem);
    $('netMe').className = netMe > 0 ? 'up' : netMe < 0 ? 'down' : '';
    $('netThem').className = netThem > 0 ? 'up' : netThem < 0 ? 'down' : '';
    $('duelRounds').textContent = d.played ? `${d.played} round${d.played === 1 ? '' : 's'}` : 'No rounds yet';
    renderHistory();
  }

  function renderHistory() {
    const rounds = [...state.messages.values()].filter((m) => m.kind === 'round' && ['done', 'expired'].includes(m.status)).reverse().slice(0, 12);
    const list = $('duelHistory');
    if (!rounds.length) {
      list.replaceChildren(el('li', 'empty', 'Your rounds show up here.'));
      return;
    }
    list.replaceChildren(...rounds.map((m) => {
      const li = el('li');
      const r = m.result;
      let what = GAMES[m.game].label;
      if (r?.face) what += ` · ${cap(r.face)}`;
      if (r?.rolls) what += ` · ${r.rolls[me()]} vs ${r.rolls[them()]}`;
      if (r?.moves) what += ` · ${r.moves[me()] ?? '?'} vs ${r.moves[them()] ?? '?'}`;
      const delta = !r?.winner ? 0 : r.winner === me() ? (r.payout ?? payout(m.stake)) - m.stake : -m.stake;
      const out = m.status === 'expired' ? 'Expired' : !r.winner ? 'Tie' : r.winner === me() ? 'Won' : 'Lost';
      li.append(el('span', 'h-no', `R${m.no}`), el('span', 'h-what', what), el('span', `h-out ${out.toLowerCase()}`, m.stake && delta ? signed(delta) : out));
      li.onclick = () => document.querySelector(`[data-id="${m.id}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
      return li;
    }));
  }

  $('challengeSend').onclick = () => {
    send({ t: 'challenge', game: prefs.game, stake: prefs.stake, call: prefs.game === 'flip' ? prefs.call : undefined });
    closePanel();
  };

  return {
    dismissArena: arena.reset,
    render(m) {
      if (m.kind === 'challenge') return renderChallenge(m);
      if (m.kind === 'round') return renderRound(m);
      return null;
    },
    // A message arrived or changed: note rounds in play, and reveal a sealed
    // throw as soon as the server asks for it.
    seen(m) {
      if (m.kind !== 'round') return;
      if (m.status === 'done' && watching.has(m.id)) {
        watching.delete(m.id);
        // Animate the result; cards redrawn in the next moment animate too.
        live.add(m.id);
        setTimeout(() => live.delete(m.id), 2500);
      } else if (m.status === 'ready' || m.status === 'reveal') {
        watching.add(m.id);
      }
      const t = throws.get(m.id);
      if (m.status === 'reveal' && t && !t.revealed) {
        t.revealed = true;
        send(t.seed ? { t: 'reveal', msgId: m.id, seed: t.seed } : { t: 'reveal', msgId: m.id, move: t.move, salt: t.salt });
      }
      if (m.status !== 'funding') funding.delete(m.id);
    },
    // Replies about a stake: the transaction to sign, or whether it went out.
    onReply(data) {
      if (data.t === 'depositTx') {
        const ask = asks.get(data.msgId);
        if (!ask) return;
        asks.delete(data.msgId);
        if (data.error) ask.reject(new Error(data.error));
        else ask.resolve(data.tx);
        return;
      }
      const f = funding.get(data.msgId);
      if (!f) return;
      f.busy = data.ok ? 'sending' : null;
      f.error = data.ok ? null : data.error;
      redraw(data.msgId);
    },
    setState(data) {
      Object.assign(d, { score: data.score, net: data.net, played: data.played, open: data.open, active: data.active });
      renderPanel();
    },
    score: () => `${d.score[me()] ?? 0}–${d.score[them()] ?? 0}`,
    // The stake of a round still in play (0 if none): leaving calls it off.
    stakeInPlay() {
      const m = d.active && state.messages.get(d.active);
      return m?.kind === 'round' && ['funding', 'ready', 'reveal'].includes(m.status) ? m.stake : 0;
    },
    reset() {
      arena.reset();
      Object.assign(d, { score: { A: 0, B: 0 }, net: { A: 0, B: 0 }, played: 0, open: null, active: null });
      throws.clear();
      funding.clear();
      asks.clear();
      watching.clear();
      live.clear();
      checks.clear();
      renderPanel();
    },
    renderPanel,
    // Called a few times a second: the round countdown.
    tick() {
      document.querySelectorAll('.dg-clock').forEach((c) => { c.textContent = clockText(Number(c.dataset.deadline)); });
    },
  };
}
