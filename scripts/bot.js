// Practice partners for testing alone: one bot per room, each signed in with
// its own wallet and waiting in that room's queue. They take every match.
//   launch  ticks whatever you tick, and turns its key right after yours
//   duel    Chat & Duel: chats back, accepts your challenges and plays its turn
//
//   npm start          (in one terminal)
//   npm run bot        (in another), then open /launch or /duel
//   npm run bot duel   only the Chat & Duel bot (or launch)

import WebSocket from 'ws';
import { createHash, randomBytes } from 'node:crypto';
import { newKeypair, signIn } from './signin.js';
import { signWire } from '../lib/tx.js';

const HTTP = process.env.BOT_URL || 'http://localhost:3000';
const WS = `${HTTP.replace(/^http/, 'ws')}/ws`;
const pick = (list) => list[Math.floor(Math.random() * list.length)];
const later = (fn, ms = 900) => setTimeout(fn, ms);
const hex = (n) => randomBytes(n).toString('hex');
const sha = (t) => createHash('sha256').update(t).digest('hex');

const LINES = {
  launch: ['gm', 'love it', 'ok send it', 'lfg', 'that logo goes hard', 'agreed, next'],
  duel: ['gl', 'lets go', 'run it back', 'ok one more', 'i feel lucky', 'where are you from?', 'gm gm', 'haha fair'],
};
const HELLO = {
  launch: "gm! I'm the practice bot. Whatever you tick, I tick.",
  duel: "gm! I'm the practice bot. Say anything, or challenge me from the panel: I accept everything.",
};

function bot(mode) {
  const keypair = newKeypair();
  let ws;
  let you = null;
  let them = null;
  let picks = {};
  let mirrorTimer = null;
  const throws = new Map();
  const staking = new Set(); // rounds the bot already asked to stake in
  const cheered = new Set();
  const send = (d) => ws?.readyState === WebSocket.OPEN && ws.send(JSON.stringify(d));
  const log = (...a) => console.log(`[${mode}]`, ...a);

  // Tick the same things the human ticked: a card, or a tile of a drawing.
  function mirror() {
    const sent = new Set();
    for (const field of Object.keys(picks)) {
      const human = picks[field]?.[them];
      if (!human || human.key === picks[field]?.[you]?.key) continue;
      const id = `${human.msg}:${human.i}`;
      if (sent.has(id)) continue;
      sent.add(id);
      send({ t: 'pick', msgId: human.msg, index: human.i });
    }
  }

  // Duels: accept the human's challenges, then play the bot's turn.
  function onDuel(d) {
    const m = d.msg ?? {};
    if (m.kind === 'challenge' && m.status === 'open' && m.from === them && d.t === 'msg') {
      later(() => send({ t: 'accept', msgId: m.id }), 1300);
    }
    // A staked round: sign the stake transaction the server builds, like a wallet would.
    if (d.t === 'depositTx' && d.tx) {
      send({ t: 'deposit', msgId: d.msgId, tx: signWire(Buffer.from(d.tx, 'base64'), keypair).toString('base64') });
      return;
    }
    if (d.t === 'deposited' && !d.ok) return log(`stake not taken: ${d.error}`);
    if (m.kind !== 'round') return;
    if (m.status === 'funding' && m.escrow?.deposits?.[you] === 'none' && !staking.has(m.id)) {
      staking.add(m.id);
      later(() => send({ t: 'depositTx', msgId: m.id }), 1200);
    }
    if (m.status === 'ready' && !m.ready[you] && !throws.has(m.id)) {
      throws.set(m.id, null);
      later(() => {
        // Seal first: sha256 of the seed, or of "move:salt".
        const t = m.game === 'rps' ? { move: pick(['rock', 'paper', 'scissors']), salt: hex(16) } : { seed: hex(32) };
        throws.set(m.id, t);
        send({ t: 'seal', msgId: m.id, hash: sha(t.seed ?? `${t.move}:${t.salt}`) });
      }, 1800);
    }
    const t = throws.get(m.id);
    if (m.status === 'reveal' && t && !t.revealed) {
      t.revealed = true;
      send(t.seed ? { t: 'reveal', msgId: m.id, seed: t.seed } : { t: 'reveal', msgId: m.id, move: t.move, salt: t.salt });
    }
    if (m.status === 'done' && d.t === 'msgUpdate' && !cheered.has(m.id)) {
      cheered.add(m.id); // the payout updates the card again; say gg once
      later(() => send({ t: 'msg', text: m.result.winner === you ? 'gg, run it back?' : m.result.winner ? 'gg, nice one' : 'tie lol' }), 1600);
    }
  }

  async function connect() {
    let session;
    try {
      session = await signIn(HTTP, keypair);
    } catch (err) {
      log(`sign-in failed (${err.message}), retrying in 2s`);
      return setTimeout(connect, 2000);
    }
    ws = new WebSocket(WS);
    ws.on('open', () => send({ t: 'auth', token: session.token }));
    ws.on('message', (raw) => {
      const d = JSON.parse(raw);
      if (d.t === 'authed') {
        log(`signed in as ${d.address}, waiting...`);
        send({ t: 'find', mode });
      }
      if (d.t === 'matched') {
        you = d.you;
        them = you === 'A' ? 'B' : 'A';
        picks = {};
        throws.clear();
        staking.clear();
        cheered.clear();
        log('matched');
        later(() => send({ t: 'msg', text: HELLO[mode] }));
      }
      if (mode === 'duel') onDuel(d);
      if (d.t === 'picks') {
        picks = d.picks;
        clearTimeout(mirrorTimer);
        mirrorTimer = later(mirror, 900);
      }
      if (d.t === 'msg' && d.msg.kind === 'text' && d.msg.from !== you && d.msg.from !== 'bot') {
        later(() => send({ t: 'msg', text: pick(LINES[mode]) }), 1400);
      }
      if (d.t === 'keys' && !d.keys[you] && Object.values(d.keys).some(Boolean)) {
        later(() => send({ t: 'key' }), 1500);
      }
      // Both keys turned: sign the bot's half of the launch, as a wallet does.
      if (d.t === 'launchTx' && d.tx) {
        log(`signing the launch as ${d.role}: pays ${(d.pays / 1e9).toFixed(4)} SOL`);
        later(() => {
          try {
            send({ t: 'launchSign', tx: signWire(Buffer.from(d.tx, 'base64'), keypair).toString('base64') });
          } catch (err) {
            send({ t: 'launchSign', error: err.message });
          }
        }, 800);
      }
      if (d.t === 'launching' && d.launch) log(`launch: ${d.launch.stage}`);
      if (d.t === 'launched') {
        // Launched chats stay open until both devs close them: the bot says bye,
        // closes its side, and goes back to the queue for the next dev.
        log(`launched $${d.launch.ticker}, CA ${d.launch.mint}`);
        later(() => send({ t: 'msg', text: "gg! The CA is above. I'm closing my side of the chat, close yours whenever you're done." }), 2500);
        later(() => send({ t: 'close' }), 3500);
        later(() => send({ t: 'find', mode }), 4500);
      }
      if (d.t === 'ended') {
        log('room ended:', d.reason);
        later(() => send({ t: 'find', mode }), 1000);
      }
    });
    ws.on('close', () => {
      log('disconnected, retrying in 2s');
      setTimeout(connect, 2000);
    });
    ws.on('error', () => {});
  }

  connect();
}

const only = process.argv[2];
for (const mode of ['launch', 'duel']) if (!only || only === mode) bot(mode);
