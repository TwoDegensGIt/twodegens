// TwoDegens server: serves the site, signs people in with their wallet, and
// pairs two random strangers in one of two rooms:
//   launch  agree on a pump.fun coin and launch it with two keys (lib/rules.js)
//   duel    Chat & Duel: chat, and play 1v1 games for a stake, provably fair (lib/duel.js)
// Each room has its own queue, so people only meet someone who came for the same thing.
// 1% of every launch's dev buy and every duel pot goes to the platform wallet (lib/fees.js).
// Duel stakes are held per round in an escrow address of its own and paid out
// with plain System Program transfers (lib/escrow.js). No program of our own.
//
// Devs agree by picking: a field locks when both pick the same value.
// A room that launches becomes a chat that stays open until both devs close
// it (lib/chats.js), with the coin's live market data alongside (lib/market.js).
//
// A launch is one pump.fun transaction both devs sign (lib/launch.js): when
// both keys turn, the server builds it and test-runs it, each wallet signs,
// and the server adds the mint's signature and sends it. The coin's details
// are served from /c/<id>, the URL its create instruction points at.
//
// Buyback and burn (lib/burn.js): the developer wallet's creator fees are
// claimed once they are worth $5, spent on our coin, and the tokens bought
// burned, in one transaction. Started and stopped from /burn (team wallets
// only) or `npm run burn`.

import './lib/env.js'; // .env first: the modules below read process.env as they load
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID, randomBytes } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import {
  ROOM_MINUTES, KEY_WINDOW_SECONDS, LOGOS_PER_DEV, LOGO_OPTIONS, BANNERS_PER_DEV, BANNER_OPTIONS, FIELDS,
  SETTINGS_FIELDS, DEFAULT_SETTINGS, validate, describe, missingFields, looksRisky, publicConfig, launchLogos,
  charityFor,
} from './lib/rules.js';
import { createLogoService, LogoError } from './lib/logo-api.js';
import { renderLogos, publishLogo } from './lib/logo-finish.js';
import { generateBanner, coinPng } from './lib/logo.js';
import { issueNonce, verifySignIn, readToken, isAddress } from './lib/auth.js';
import { newMintKeypair } from './lib/solana.js';
import { submitOnce, launchOutcome } from './lib/confirmation.js';
import { loadChats, saveChat, chatSnapshot, launchStore } from './lib/chats.js';
import * as market from './lib/market.js';
import * as duel from './lib/duel.js';
import { takeFee, toLamports, toSol, feeInfo, PLATFORM_WALLET, PLATFORM_FEE_BPS } from './lib/fees.js';
import { sharedDb } from './lib/db.js';
import { createPassport } from './lib/passport.js';
import { createRpc, RpcError } from './lib/rpc.js';
import { serializeTx, txId } from './lib/tx.js';
import { prepareLaunch, checkSigned, createPumpState, pumpFixture, launchError, LAUNCH_TX_VERSION } from './lib/launch.js';
import { createEscrow } from './lib/escrow.js';
import { createLocalChain } from './lib/localchain.js';
import { createBurner, createSolPrice, DEV_WALLET } from './lib/burn.js';

const PORT = Number(process.env.PORT || 3000);
const PUBLIC_DIR = fileURLToPath(new URL('./public/', import.meta.url));
const MARKET_ON = process.env.MARKET_DATA === 'on';
const MAX_MESSAGES = 1000;
// One room page for both rooms: it reads the room from the path.
const ROUTES = {
  '/': 'index.html',
  '/launch': 'launch.html',
  '/duel': 'launch.html',
  '/feed': 'feed.html',
  '/how': 'how.html',
  '/chats': 'chats.html',
  '/burn': 'burn.html',
};
const MODES = ['launch', 'duel'];
const MIME = {
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
};

const clients = new Set();
const queues = { launch: [], duel: [] };

// ---------- Chain and escrow ----------

// --chain=local (or CHAIN=local) runs on a local test chain in this process:
// test SOL, a test wallet in the browser, and every wallet that signs in
// gets 10 test SOL. Mainnet requires explicit CHAIN=mainnet and PLATFORM_WALLET.
const LOCAL_CHAIN = process.argv.includes('--chain=local') || process.env.CHAIN !== 'mainnet';
// The local chain starts with pump.fun's settings from mainnet, so launches
// can be built there (it doesn't run pump.fun itself: see lib/localchain.js).
const chain = LOCAL_CHAIN ? createLocalChain({ accounts: pumpFixture() }) : null;
const MAINNET_RPC = process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com';
const PRIORITY_FEE = Number(process.env.PRIORITY_FEE || 100_000); // micro-lamports per compute unit
const CHAIN_INFO = chain
  ? { id: 'solana:localnet', name: 'Local test chain', explorer: null, local: true }
  : { id: 'solana:mainnet', name: 'Solana', explorer: 'https://solscan.io', local: false };
if (!LOCAL_CHAIN && !process.env.PLATFORM_WALLET) throw Error('Set a platform address for mainnet');
const ESCROW_SECRET = process.env.ESCROW_SECRET || (chain ? randomBytes(32).toString('hex') : '');
const LOCAL_FUNDS = 10 * 1e9;

// Without ESCROW_SECRET there is no escrow, and every duel plays for fun.
let escrow = null;
// Escrow rounds still shown in a room: escrow id -> { room, msgId }.
const escrowRounds = new Map();
if (ESCROW_SECRET) {
  escrow = createEscrow({
    db: sharedDb(),
    rpc: createRpc(chain ? (method, params) => chain.handle(method, params) : process.env.ESCROW_RPC_URL || MAINNET_RPC),
    secret: ESCROW_SECRET,
    platform: PLATFORM_WALLET,
    feeBps: PLATFORM_FEE_BPS,
    microLamports: PRIORITY_FEE,
    onChange: (id, kind, view) => onEscrow(id, kind, view),
  });
  if (chain) {
    chain.airdrop(escrow.gasAddress, LOCAL_FUNDS);
    chain.airdrop(PLATFORM_WALLET, 1e9);
  }
  await escrow.start();
  console.log(`Duel escrow on ${CHAIN_INFO.name}. Gas wallet: ${escrow.gasAddress}`);
} else {
  console.log('No ESCROW_SECRET: duels play for fun only.');
}

// ---------- Launches ----------

const launchRpc = createRpc(chain ? (method, params) => chain.handle(method, params) : process.env.LAUNCH_RPC_URL || MAINNET_RPC, { timeoutMs: 20_000 });
const pumpState = createPumpState(launchRpc);
// Where this server can be reached: the coin's metadata URL starts with it,
// and is written on-chain for good. Required on mainnet.
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/+$/, '');
const publicUrl = () => PUBLIC_URL || `http://localhost:${server.address()?.port ?? PORT}`;
const LAUNCH_URL_OK = !!chain || /^https:\/\/(?!localhost|127\.)/.test(PUBLIC_URL);
if (!LAUNCH_URL_OK) console.log('No PUBLIC_URL (https): launching is off.');
// How long both wallets have to sign once the launch is built. A blockhash
// lasts about 60 seconds; this leaves time to send it.
const SIGN_SECONDS = 45;
// Launches being signed or sent: their metadata is served before they land.
const pendingMeta = new Map();

// ---------- Buyback and burn ----------

// The wallets that may open /burn and start or stop it.
const ADMIN_WALLETS = new Set(
  (process.env.ADMIN_WALLETS || '').split(',').map((a) => a.trim()).filter(isAddress),
);
const burner = createBurner({
  db: sharedDb(),
  rpc: createRpc(chain ? (method, params) => chain.handle(method, params) : process.env.BURN_RPC_URL || MAINNET_RPC, { timeoutMs: 20_000 }),
  owner: DEV_WALLET,
  secret: chain ? '' : process.env.DEV_WALLET_SECRET || '',
  mint: process.env.BURN_MINT || '',
  minUsd: Number(process.env.BURN_MIN_USD || 5),
  slippageBps: Number(process.env.BURN_SLIPPAGE_BPS || 200),
  checkMs: Number(process.env.BURN_CHECK_SECONDS || 60) * 1000,
  microLamports: PRIORITY_FEE,
  price: createSolPrice(),
  explorer: CHAIN_INFO.explorer,
});
// The key is in the burner now; nothing else needs it in the environment.
delete process.env.DEV_WALLET_SECRET;

async function burnApi(req, res) {
  const wallet = bearer(req);
  if (!wallet) return json(res, { error: 'Connect your wallet first.' }, 401);
  if (!ADMIN_WALLETS.has(wallet)) return json(res, { error: 'This page is for the TwoDegens team wallets.' }, 403);
  if (req.method !== 'POST') return json(res, burner.status());
  const body = await readJson(req);
  const by = `${wallet.slice(0, 4)}…${wallet.slice(-4)}`;
  try {
    if (body?.action === 'start') return json(res, burner.start(by));
    if (body?.action === 'stop') return json(res, burner.stop(by));
    if (body?.action === 'test') {
      const test = await burner.test();
      return json(res, { ...burner.status(), test });
    }
  } catch (err) {
    return json(res, { error: err.message }, 400);
  }
  return json(res, { error: 'Unknown action.' }, 400);
}

function topUpLocal(address) {
  if (chain && chain.balance(address) < LOCAL_FUNDS / 2) chain.airdrop(address, LOCAL_FUNDS - chain.balance(address));
}

// Launched coins, newest first. Kept in the database (lib/db.js).
const store = launchStore();
const passport = createPassport(sharedDb());
function passportEvent(room,kind,value) {
  try {
    const updates = passport[kind](room,value);
    for (const [seat,notice] of Object.entries(updates ?? {}))
      sendSeat(room,seat,{t:'passport',...notice});
  } catch (err) {
    console.warn('Passport update failed',err.code ?? 'unknown');
  }
}
const logoService = createLogoService({ db: sharedDb(), key: chain ? '' : process.env.OPENAI_API_KEY?.trim() });
delete process.env.OPENAI_API_KEY;
const launches = store.launches(500);

// Every room by id: rooms still drafting (in memory only) and launched chats
// (saved, loaded back here on start).
const rooms = new Map();
for (const saved of await loadChats()) {
  rooms.set(saved.id, {
    ...saved,
    mode: 'launch', // only launch rooms are ever saved
    picks: saved.picks ?? emptyPicks(),
    locked: saved.locked ?? {},
    conns: { A: new Set(), B: new Set() },
    keys: { A: null, B: null },
    keyDeadline: null,
    ended: false,
  });
}

function seatOf(room, wallet) {
  if (room.devs.A === wallet) return 'A';
  if (room.devs.B === wallet) return 'B';
  return null;
}

function bearer(req) {
  return readToken(String(req.headers.authorization || '').replace(/^Bearer\s+/i, ''));
}

// The last message, as one line of text for the Chats list.
function previewText(m, seat) {
  const who = m.by === seat ? 'You' : 'Your co-dev';
  if (m.kind === 'image') {
    const n = imagesOf(m).length;
    return n > 1 ? `drew ${n} ${m.asset ?? 'logo'}s` : `drew a ${m.asset ?? 'logo'}`;
  }
  if (m.kind === 'offer') {
    const label = { settings: 'Launch settings', coin: 'Name & ticker' }[m.group] ?? FIELDS[Object.keys(m.values)[0]]?.label;
    return `${label}: ${Object.entries(m.values).map(([f, v]) => short(describe(f, v), 30)).join(' · ')}`;
  }
  if (m.kind === 'ca') return `CA: ${m.mint}`;
  if (m.kind === 'closing') return `${who} closed the chat.`;
  if (m.kind === 'reopened') return `${who} reopened the chat.`;
  if (m.kind === 'vote') return `${m.label}: ${m.display ?? ''}`;
  return String(m.text ?? '');
}

// One row of a dev's Chats page.
function chatSummary(room, seat) {
  const l = room.launch;
  const them = other(seat);
  const last = [...room.messages].reverse().find((m) => m.kind !== 'vote' || m.status !== 'open');
  return {
    id: room.id,
    status: room.status,
    closedByYou: !!room.closedBy[seat],
    closedByThem: !!room.closedBy[them],
    themOnline: room.conns[them].size > 0,
    name: l.name,
    ticker: l.ticker,
    logo: l.logo,
    mint: l.mint,
    pairLabel: l.pairLabel,
    ...launchLogos(l),
    launchedAt: room.launchedAt,
    closedAt: room.closedAt ?? null,
    lastAt: room.lastAt,
    last: last && {
      from: last.from === seat ? 'you' : last.from === them ? 'them' : 'bot',
      text: previewText(last, seat),
    },
    unread: room.messages.filter((m) => m.n > (room.read[seat] ?? 0) && m.from !== seat).length,
    market: MARKET_ON && l.mint ? market.peek(l.mint) : null,
  };
}

// ---------- HTTP ----------

function json(res, body, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

function readJson(req) {
  return new Promise((resolve) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 8192) req.destroy();
      else chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        resolve(null);
      }
    });
    req.on('error', () => resolve(null));
  });
}

const server = http.createServer(async (req, res) => {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url, 'http://local').pathname);
  } catch {
    res.writeHead(400).end();
    return;
  }
  if (pathname === '/api/stats') return json(res, { online: clients.size, launches: launches.length, here: hereNow() });
  if (pathname === '/api/chain') return json(res, { ...CHAIN_INFO, stakes: !!escrow?.available(), devWallet: !!chain });
  // The local test chain only: a wallet's test SOL, and the browser test wallet.
  if (pathname === '/api/dev/balance' || pathname === '/dev-wallet.js') {
    if (!chain) return json(res, { error: 'Not found' }, 404);
    if (pathname === '/api/dev/balance') {
      const address = new URL(req.url, 'http://local').searchParams.get('address');
      return isAddress(address) ? json(res, { address, lamports: chain.balance(address) }) : json(res, { error: 'Not an address' }, 400);
    }
  }
  if (pathname === '/api/burn') return burnApi(req, res);
  if (pathname === '/api/passport/guide') return json(res,passport.guide());
  if (pathname === '/api/passport') {
    const wallet=bearer(req);
    if (!wallet) return json(res,{error:'Connect your wallet first.'},401);
    if (req.method==='GET') return json(res,passport.view(wallet));
    if (req.method!=='POST') return json(res,{error:'Method not allowed'},405);
    const body=await readJson(req);
    if(body?.claim!==undefined){
      const updated=passport.claim(wallet,body.claim);
      return updated ? json(res,updated) : json(res,{error:'Complete this quest first.'},409);
    }
    const result=passport.choose(wallet,body?.country);
    return result ? json(res,result) : json(res,{error:'Unknown country'},400);
  }
  if (pathname === '/api/launches') return json(res, launches.slice(0, 100).map((l) => ({ ...l, ...launchLogos(l) })));
  // A coin's metadata, and its logo and banner: /c/<id>, /c/<id>/logo.png, /c/<id>/banner.png
  const meta = /^\/c\/([\w-]{1,16})(?:\/(logo|banner)(?:\.png)?)?$/.exec(pathname);
  if (meta) return serveMetadata(res, meta[1], meta[2] ?? null);

  // The signed-in dev's launched chats, newest activity first.
  if (pathname === '/api/chats') {
    const wallet = bearer(req);
    if (!wallet) return json(res, { error: 'Connect your wallet first.' }, 401);
    const mine = [...rooms.values()]
      .filter((r) => r.status !== 'drafting' && seatOf(r, wallet))
      .sort((a, b) => b.lastAt - a.lastAt);
    if (MARKET_ON) {
      // Fresh numbers if they come quickly; otherwise the last ones.
      const mints = mine.map((r) => r.launch.mint).filter(Boolean);
      await Promise.race([market.ensure(mints, 15_000), new Promise((r) => setTimeout(r, 1500))]);
    }
    return json(res, mine.map((r) => chatSummary(r, seatOf(r, wallet))));
  }

  // Live numbers for up to 50 coins: /api/market?mints=<ca>,<ca>
  if (pathname === '/api/market') {
    const mints = [...new Set(String(new URL(req.url, 'http://local').searchParams.get('mints') || '').split(','))]
      .filter(isAddress)
      .slice(0, 50);
    if (!MARKET_ON) return json(res, mints.map((mint) => ({ mint, found: false })));
    await market.ensure(mints, 10_000);
    return json(res, mints.map((mint) => market.peek(mint, { history: true }) ?? { mint, found: false }));
  }

  if (req.method === 'POST' && pathname === '/api/nonce') {
    const body = await readJson(req);
    const issued = issueNonce(body?.address);
    return issued ? json(res, issued) : json(res, { error: 'That is not a Solana address.' }, 400);
  }
  if (req.method === 'POST' && pathname === '/api/auth') {
    const body = await readJson(req);
    const session = verifySignIn(body?.nonce, body?.signature);
    if (session) topUpLocal(session.address);
    return session ? json(res, session) : json(res, { error: 'The signature could not be verified. Try again.' }, 401);
  }

  // The old Talk room is part of Chat & Duel now.
  if (pathname === '/talk') {
    res.writeHead(302, { location: '/duel' }).end();
    return;
  }
  const file = ROUTES[pathname] ?? (/^\/chats\/[\w-]+$/.test(pathname) ? 'launch.html' : pathname.slice(1));
  const full = normalize(join(PUBLIC_DIR, file));
  if (!full.startsWith(PUBLIC_DIR)) {
    res.writeHead(404).end('Not found');
    return;
  }
  try {
    const data = await readFile(full);
    res.writeHead(200, { 'content-type': MIME[extname(full)] || 'application/octet-stream', 'cache-control': 'no-cache' });
    res.end(data);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found');
  }
});

// ---------- Messaging helpers ----------

function send(client, data) {
  if (client?.ws.readyState === WebSocket.OPEN) client.ws.send(JSON.stringify(data));
}

// Every socket a dev has open on this room (a launched chat can be open in
// several tabs, or in none while the dev is away).
function sendSeat(room, seat, data) {
  for (const c of room.conns[seat]) send(c, data);
}

function broadcast(room, data) {
  sendSeat(room, 'A', data);
  sendSeat(room, 'B', data);
}

// Saves launched chats; drafting rooms live in memory only.
function touch(room) {
  if (room.status !== 'drafting') saveChat(room);
}

let privateId = 0;

function addMessage(room, msg) {
  const n = ++room.msgSeq;
  const full = { id: `m${n}`, n, ts: Date.now(), replyTo: null, ...msg };
  room.messages.push(full);
  if (room.messages.length > MAX_MESSAGES) room.messages.shift();
  room.lastAt = full.ts;
  // A dev looking at the chat has read it.
  for (const seat of ['A', 'B']) if (room.conns[seat].size) room.read[seat] = n;
  broadcast(room, { t: 'msg', msg: full });
  touch(room);
  return full;
}

function botSay(room, text, extra = {}) {
  return addMessage(room, { from: 'bot', kind: 'info', text, ...extra });
}

// A bot message only one dev sees (errors, help, pickers).
function privateBot(client, text, extra = {}) {
  send(client, {
    t: 'msg',
    msg: { id: `p${++privateId}`, ts: Date.now(), from: 'bot', kind: 'info', private: true, text, replyTo: null, ...extra },
  });
}

const other = (seat) => (seat === 'A' ? 'B' : 'A');

// ---------- Matching ----------

function find(client, mode = client.mode ?? 'launch') {
  if (client.room?.status === 'drafting') return;
  detach(client); // stepping away from a launched chat to meet someone new
  if (!client.wallet) return send(client, { t: 'needWallet' });
  leaveQueue(client);
  client.mode = mode;
  const queue = queues[mode].filter((c) => c.ws.readyState === WebSocket.OPEN && !c.room);
  // Never pair a wallet with itself (two tabs, same person).
  const index = queue.findIndex((c) => c.wallet !== client.wallet);
  const partner = index === -1 ? null : queue.splice(index, 1)[0];
  queues[mode] = queue;
  if (partner) {
    createRoom(partner, client, mode);
  } else {
    queue.push(client);
    send(client, { t: 'searching', mode });
  }
}

function leaveQueue(client) {
  for (const mode of MODES) queues[mode] = queues[mode].filter((c) => c !== client);
}

// How many people are in each mode right now: waiting, or in a live room.
function hereNow() {
  const here = Object.fromEntries(MODES.map((m) => [m, queues[m].length]));
  for (const r of rooms.values()) if (r.status === 'drafting') here[r.mode ?? 'launch'] += 2;
  return here;
}

const WELCOME = {
  duel:
    "You're talking to a random stranger. Say hi, and skip anytime.\n" +
    'Feeling lucky? Challenge them from the panel (coin flip, dice or rock paper scissors), or type /flip 0.05 heads, /dice 0.1 or /rps free. ' +
    'Every result is provably fair.\n' +
    'Never share your seed phrase or sign anything someone sends you.',
};

function emptyDraft() {
  return Object.fromEntries(Object.keys(FIELDS).map((k) => [k, null]));
}

function createRoom(a, b, mode = 'launch') {
  if (mode !== 'launch') return createLiveRoom(a, b, mode);
  const ms = ROOM_MINUTES * 60_000;
  const room = {
    id: randomUUID(),
    mode,
    devs: { A: a.wallet, B: b.wallet },
    conns: { A: new Set([a]), B: new Set([b]) },
    msgSeq: 0,
    messages: [],
    draft: emptyDraft(),
    picks: emptyPicks(),
    locked: {}, // field -> key of the value both devs picked
    settingsMsg: null, // the settings card the panel shows
    logos: { A: 0, B: 0 },
    banners: { A: 0, B: 0 },
    keys: { A: null, B: null },
    keyTimer: null,
    keyDeadline: null,
    status: 'drafting', // drafting -> launched -> closed (once both devs close it)
    launch: null,
    closedBy: { A: null, B: null },
    read: { A: 0, B: 0 },
    readyAnnounced: false,
    createdAt: Date.now(),
    lastAt: Date.now(),
    endsAt: Date.now() + ms,
    ended: false,
  };
  rooms.set(room.id, room);
  room.timer = setTimeout(() => endRoom(room, 'timeout'), ms);
  for (const seat of ['A', 'B']) {
    const c = [...room.conns[seat]][0];
    c.room = room;
    c.seat = seat;
    send(c, { t: 'matched', mode, you: seat, chatId: room.id, endsAt: room.endsAt, startedAt: room.createdAt, logosLeft: LOGOS_PER_DEV });
  }
  botSay(
    room,
    `You're matched with another dev. You have ${ROOM_MINUTES} minutes to agree on a coin.\n` +
      'No votes: tap a choice to tick it. It locks when you both tick the same one.\n' +
      `Each dev has ${LOGOS_PER_DEV} logo choices. ${logoService.enabled() ? 'Use /logo <idea> for custom art. Only the idea goes to OpenAI.' : 'Use /sticker planet for built-in art.'} Name it with /coin Moon Dog $MDOG, or use any message as the name or ticker. /help lists everything.`,
    { kind: 'welcome' },
  );
  // The launch settings start filled in: both devs tick them, or change them.
  const settings = addMessage(room, { from: 'bot', kind: 'offer', group: 'settings', values: { ...DEFAULT_SETTINGS }, keys: keysOf(DEFAULT_SETTINGS) });
  room.settingsMsg = settings.id;
  broadcast(room, picksState(room));
}

// A Chat & Duel room: no clock, no coin. It lasts until one of you leaves.
function createLiveRoom(a, b, mode) {
  const room = {
    id: randomUUID(),
    mode,
    devs: { A: a.wallet, B: b.wallet },
    conns: { A: new Set([a]), B: new Set([b]) },
    msgSeq: 0,
    messages: [],
    status: 'drafting', // live, in memory only
    read: { A: 0, B: 0 },
    closedBy: { A: null, B: null },
    keys: { A: null, B: null },
    createdAt: Date.now(),
    lastAt: Date.now(),
    ended: false,
    ...(mode === 'duel' && { duel: emptyDuel() }),
  };
  rooms.set(room.id, room);
  for (const seat of ['A', 'B']) {
    const c = [...room.conns[seat]][0];
    c.room = room;
    c.seat = seat;
    send(c, { t: 'matched', mode, you: seat, startedAt: room.createdAt });
  }
  botSay(room, WELCOME[mode], { kind: 'welcome' });
  if (mode === 'duel') broadcast(room, duelState(room));
}

// Ends a room that has not launched. Launched chats never end this way.
function endRoom(room, reason, by = null) {
  if (room.ended || room.status !== 'drafting') return;
  const p = room.launching;
  if (p && reason === 'timeout' && p.stage !== 'building' && p.stage !== 'signing') {
    // Time is up mid-send: wait for the launch to land or fail first.
    room.timer = setTimeout(() => endRoom(room, 'timeout'), 5000);
    return;
  }
  if (p && (p.stage === 'building' || p.stage === 'signing')) {
    clearTimeout(p.timer);
    room.launching = null;
    pendingMeta.delete(p.record.id);
  }
  // A duel in play is called off first, and any stakes go back.
  if (room.duel) abandonRound(room);
  const money = room.duel ? moneyOnTheWay(room) : {};
  room.ended = true;
  rooms.delete(room.id);
  clearTimeout(room.timer);
  clearTimeout(room.keyTimer);
  clearTimeout(room.duel?.timer);
  for (const seat of ['A', 'B']) {
    for (const c of room.conns[seat]) {
      c.room = null;
      c.seat = null;
      send(c, { t: 'ended', reason, byYou: c === by, money: money[seat] ?? null });
    }
    room.conns[seat].clear();
  }
}

// ---------- Launched chats ----------

function presence(room) {
  broadcast(room, { t: 'presence', online: { A: room.conns.A.size > 0, B: room.conns.B.size > 0 } });
}

// This socket stops looking at its room. A drafting room ends (the other dev
// is freed right away); a launched chat stays open for later.
function detach(client) {
  const room = client.room;
  if (!room) return;
  if (room.status === 'drafting') return endRoom(room, 'left', client);
  room.conns[client.seat]?.delete(client);
  client.room = null;
  client.seat = null;
  presence(room);
}

function closedState(room) {
  return { t: 'closed', status: room.status, closedBy: { A: !!room.closedBy.A, B: !!room.closedBy.B } };
}

// Everything a socket needs to show a launched chat it opens.
function snapshot(room, seat) {
  return {
    id: room.id,
    you: seat,
    status: room.status,
    messages: room.messages,
    draft: room.draft,
    picks: room.picks,
    locked: room.locked,
    settingsMsg: room.settingsMsg,
    launch: room.launch,
    closedBy: { A: !!room.closedBy.A, B: !!room.closedBy.B },
    online: { A: room.conns.A.size > 0, B: room.conns.B.size > 0 },
    logosLeft: LOGOS_PER_DEV - (room.logos[seat] ?? 0),
    bannersLeft: BANNERS_PER_DEV - (room.banners[seat] ?? 0),
    market: MARKET_ON && room.launch?.mint ? market.peek(room.launch.mint, { history: true }) : null,
  };
}

function openChat(client, id) {
  const room = typeof id === 'string' ? rooms.get(id) : null;
  const seat = room && room.status !== 'drafting' ? seatOf(room, client.wallet) : null;
  if (!seat) return send(client, { t: 'chatMissing' });
  leaveQueue(client);
  if (client.room !== room) detach(client);
  client.room = room;
  client.seat = seat;
  room.conns[seat].add(client);
  room.read[seat] = room.msgSeq;
  touch(room);
  send(client, { t: 'chat', chat: snapshot(room, seat) });
  presence(room);
  pushMarket(room, client);
}

function closeChat(client, room) {
  if (room.status !== 'launched' || room.closedBy[client.seat]) return;
  room.closedBy[client.seat] = Date.now();
  if (room.closedBy[other(client.seat)]) {
    room.status = 'closed';
    room.closedAt = Date.now();
    botSay(room, 'Both devs closed the chat. It stays in Chats, read-only.', { kind: 'closed' });
  } else {
    botSay(room, '', { kind: 'closing', by: client.seat });
  }
  broadcast(room, closedState(room));
  touch(room);
}

function reopenChat(client, room) {
  if (room.status !== 'launched' || !room.closedBy[client.seat]) return;
  room.closedBy[client.seat] = null;
  botSay(room, '', { kind: 'reopened', by: client.seat });
  broadcast(room, closedState(room));
  touch(room);
}

// ---------- Live market data ----------

async function pushMarket(room, only = null) {
  const mint = room.launch?.mint;
  if (!MARKET_ON || !mint) return;
  await market.ensure([mint]);
  const data = market.peek(mint);
  if (!data) return;
  if (only) send(only, { t: 'market', data });
  else broadcast(room, { t: 'market', data });
}

// Every few seconds, fresh numbers for every coin someone has open.
let marketBusy = false;
setInterval(async () => {
  if (!MARKET_ON || marketBusy) return;
  const watched = [...rooms.values()].filter((r) => r.launch?.mint && (r.conns.A.size || r.conns.B.size));
  if (!watched.length) return;
  marketBusy = true;
  try {
    await market.ensure([...new Set(watched.map((r) => r.launch.mint))]);
    for (const r of watched) {
      const data = market.peek(r.launch.mint);
      if (data) broadcast(r, { t: 'market', data });
    }
  } finally {
    marketBusy = false;
  }
}, market.MARKET_REFRESH_MS).unref();

// ---------- Picks: two ticks ----------
//
// Nothing is voted on. Every choice on the table, a card a dev put up or one
// tile of a drawing, can be picked. Each dev holds one pick per field, and a
// field locks the moment both picks hold the same value. Picking something
// else later changes the field only once both devs pick that too.

const keyOf = (value) => `v:${JSON.stringify(value)}`;
const keysOf = (values) => Object.fromEntries(Object.entries(values).map(([f, v]) => [f, keyOf(v)]));
const imagesOf = (m) => m.images ?? (m.image ? [m.image] : []);
// What a chat message can be used as.
const USE_FIELDS = ['name', 'ticker', 'description', 'website', 'twitter', 'telegram'];

function emptyPicks() {
  return Object.fromEntries(Object.keys(FIELDS).map((k) => [k, { A: null, B: null }]));
}

function picksState(room) {
  return { t: 'picks', picks: room.picks, locked: room.locked, settingsMsg: room.settingsMsg };
}

function groupOf(fields) {
  if (fields.length > 1 && fields.every((f) => SETTINGS_FIELDS.includes(f))) return 'settings';
  if (fields.length === 2 && fields.includes('name') && fields.includes('ticker')) return 'coin';
  return null;
}

// The value behind a pick: a card's value, or one image of a drawing.
function pickValue(room, field, p) {
  const m = room.messages.find((x) => x.id === p.msg);
  if (!m) return undefined;
  return m.kind === 'image' ? imagesOf(m)[p.i] : m.values?.[field];
}

const short = (text, n = 40) => (String(text).length > n ? `${String(text).slice(0, n - 1)}…` : String(text));

function lockedText(room, fields) {
  const settings = fields.filter((f) => SETTINGS_FIELDS.includes(f));
  const grouped = settings.length > 1;
  const parts = fields
    .filter((f) => !grouped || !settings.includes(f))
    .map((f) => (f === 'logo' || f === 'banner' ? FIELDS[f].label : `${FIELDS[f].label} ${short(describe(f, room.draft[f]))}`));
  if (grouped) parts.push('Launch settings');
  return `Locked: ${parts.join(' · ')}`;
}

// Sets one dev's picks, then locks every field where both picks now match.
function applyPicks(room, seat, entries) {
  for (const [field, p] of entries) room.picks[field][seat] = p;
  const changed = [];
  for (const [field] of entries) {
    const { A, B } = room.picks[field];
    if (!A || !B || A.key !== B.key || room.locked[field] === A.key) continue;
    const value = pickValue(room, field, A);
    if (value === undefined) continue;
    room.draft[field] = value;
    room.locked[field] = A.key;
    changed.push(field);
  }
  broadcast(room, picksState(room));
  if (!changed.length) return;
  broadcast(room, { t: 'draft', draft: room.draft });
  botSay(room, lockedText(room, changed), { kind: 'locked', fields: changed });
  if (room.keys.A || room.keys.B) resetKeys(room, 'The draft changed, so the keys were reset.');
  if (!missingFields(room.draft).length && !room.readyAnnounced) {
    room.readyAnnounced = true;
    botSay(room, `Everything is agreed. Both devs: turn your key within ${KEY_WINDOW_SECONDS} seconds of each other to launch.`, { kind: 'ready' });
  }
}

// Puts a choice on the table as a card, ticked by the dev who put it there.
// If the same choice is already on the table, that card is ticked instead.
// While a launch is being signed and sent, the draft can't change: both
// wallets are signing exactly this coin.
function draftFrozen(client, room) {
  if (!room.launching) return false;
  privateBot(client, 'The launch is being signed, so the draft is locked until it lands or is called off.');
  return true;
}

function validateChoice(field, value) {
  const result = validate(field, value);
  if (!chain && field === 'fees' && result.ok && result.value.startsWith('charity:') && !charityFor(result.value)?.donateConfigId)
    return { ok: false, error: 'Charity routing is unavailable. Choose split or holders.' };
  return result;
}

function offer(client, room, raw, { replyTo = null } = {}) {
  if (room.status !== 'drafting') return privateBot(client, 'This coin is already launched.');
  if (draftFrozen(client, room)) return;
  const values = {};
  for (const [field, v] of Object.entries(raw)) {
    const r = validateChoice(field, v);
    if (!r.ok) return privateBot(client, r.error);
    values[field] = r.value;
  }
  const fields = Object.keys(values);
  const keys = keysOf(values);
  const same = room.messages.findLast((m) =>
    m.kind === 'offer' && Object.keys(m.keys).length === fields.length && fields.every((f) => m.keys[f] === keys[f]));
  if (same && fields.every((f) => room.picks[f][client.seat]?.key === keys[f])) {
    return privateBot(client, fields.every((f) => room.locked[f] === keys[f]) ? "That's already locked in." : 'That is already on the table with your tick.');
  }
  const group = groupOf(fields);
  const card = same ?? addMessage(room, { from: client.seat, kind: 'offer', group, values, keys, replyTo });
  if (group === 'settings') room.settingsMsg = card.id;
  applyPicks(room, client.seat, fields.map((f) => [f, { key: keys[f], msg: card.id, i: null }]));
  return card;
}

function currentSettings(room) {
  const m = room.messages.find((x) => x.id === room.settingsMsg);
  return m?.values ? { ...m.values } : { ...DEFAULT_SETTINGS };
}

// A change to the launch settings becomes a new settings card, ticked by the
// dev who made it. Changes in a row edit that dev's own card, as long as it is
// still the last message and the co-dev hasn't ticked it.
function changeSettings(client, room, change) {
  if (room.status !== 'drafting') return privateBot(client, 'This coin is already launched.');
  if (draftFrozen(client, room)) return;
  const next = currentSettings(room);
  for (const [f, v] of Object.entries(change)) {
    if (!SETTINGS_FIELDS.includes(f)) continue;
    const r = validateChoice(f, v);
    if (!r.ok) return privateBot(client, r.error);
    next[f] = r.value;
  }
  const keys = keysOf(next);
  const last = room.messages.at(-1);
  const editable = last && last.id === room.settingsMsg && last.from === client.seat &&
    !SETTINGS_FIELDS.some((f) => room.picks[f][other(client.seat)]?.msg === last.id);
  const elsewhere = room.messages.some((m) => m !== last && m.kind === 'offer' && SETTINGS_FIELDS.every((f) => m.keys?.[f] === keys[f]));
  if (!editable || elsewhere) return offer(client, room, next);
  last.values = next;
  last.keys = keys;
  broadcast(room, { t: 'msgUpdate', msg: last });
  touch(room);
  applyPicks(room, client.seat, SETTINGS_FIELDS.map((f) => [f, { key: keys[f], msg: last.id, i: null }]));
}

// A tap on a card's Agree, or on one tile of a drawing. Tapping the tile you
// already picked takes the pick back, unless it is locked.
function pick(client, room, msgId, index) {
  if (room.status !== 'drafting' || draftFrozen(client, room)) return;
  const seat = client.seat;
  const m = room.messages.find((x) => x.id === msgId);
  if (m?.kind === 'image') {
    const field = m.asset ?? 'logo';
    const i = Number(index);
    if (!Number.isInteger(i) || i < 0 || i >= imagesOf(m).length) return;
    const key = `img:${m.id}:${i}`;
    if (room.picks[field][seat]?.key === key) {
      if (room.locked[field] === key) return;
      room.picks[field][seat] = null;
      return broadcast(room, picksState(room));
    }
    return applyPicks(room, seat, [[field, { key, msg: m.id, i }]]);
  }
  if (m?.kind === 'offer') {
    if (m.group === 'settings') room.settingsMsg = m.id;
    applyPicks(room, seat, Object.keys(m.keys).map((f) => [f, { key: m.keys[f], msg: m.id, i: null }]));
  }
}

// ---------- Using chat messages ----------

const LINK_RE = /(?:https?:\/\/)?(?:www\.)?[\w-]+(?:\.[\w-]+)+(?:\/[^\s]*)?/gi;
const isX = (s) => /^(?:https?:\/\/)?(?:www\.|mobile\.)?(?:x|twitter)\.com\//i.test(s);
const isTg = (s) => /^(?:https?:\/\/)?(?:www\.)?(?:t|telegram)\.me\//i.test(s);
// "moon.fun" is a link; "0.5" and "e.g" are not.
const realLink = (s) => /^(?:https?:\/\/)?(?:[\w-]+\.)+[a-z]{2,}(?:[/?#]|$)/i.test(s);
const linksIn = (text) => [...new Set(text.match(LINK_RE) ?? [])].filter(realLink);

// Pull the useful part out of a chat message: "ticker MCAT?" -> "MCAT".
function extract(field, text) {
  const links = linksIn(text);
  if (field === 'twitter') return links.find(isX) ?? text.match(/@\w{1,15}/)?.[0] ?? text;
  if (field === 'telegram') return links.find(isTg) ?? text;
  if (field === 'website') return links.find((l) => !isX(l) && !isTg(l)) ?? text;
  if (field === 'ticker') {
    const m = text.match(/\$([A-Za-z0-9]{1,10})\b/) || text.match(/\b([A-Z0-9]{2,10})\b/);
    return m ? m[1] : text;
  }
  if (field === 'name') {
    const q = text.match(/["“]([^"”]{1,32})["”]/);
    return q ? q[1] : text;
  }
  return text;
}

// What "Use as…" offers for a message: socials for links, the rest otherwise.
function useOptions(text) {
  const links = linksIn(text);
  if (!links.length) return ['name', 'ticker', 'description'];
  return [
    links.some(isX) && 'twitter',
    links.some(isTg) && 'telegram',
    links.some((l) => !isX(l) && !isTg(l)) && 'website',
  ].filter(Boolean);
}

// Choices spotted in a chat message, shown as one-tap chips under it:
// "Moon Dog $MDOG", "ticker MCAT?", "\"Moon Cats\"", links.
function suggestions(text) {
  const out = [];
  const add = (raw) => {
    const values = {};
    for (const [f, v] of Object.entries(raw)) {
      const r = validateChoice(f, v);
      if (!r.ok) return;
      values[f] = r.value;
    }
    out.push({ values, keys: keysOf(values) });
  };
  for (const link of linksIn(text)) add({ [isX(link) ? 'twitter' : isTg(link) ? 'telegram' : 'website']: link });
  const ticker = text.match(/\$([A-Za-z][A-Za-z0-9]{0,9})\b/)?.[1] ??
    text.match(/\bticker\s*(?:is|:|=)?\s*\$?([A-Za-z0-9]{1,10})\b/i)?.[1];
  const quoted = text.match(/["“]([^"”]{1,32})["”]/)?.[1];
  const titled = ticker && text.match(new RegExp(`([A-Z][\\w']*(?:\\s+[A-Z][\\w']*){0,3})\\s*[,:(-]?\\s*\\$${ticker}\\b`))?.[1];
  const name = quoted ?? titled;
  if (name && ticker) add({ name, ticker });
  else if (ticker) add({ ticker });
  else if (name) add({ name });
  return out.slice(0, 3);
}

// "Use as…" on a chat message, or one of the chips under it.
function use(client, room, msgId, field, suggestion) {
  if (room.status !== 'drafting' || draftFrozen(client, room)) return;
  const target = room.messages.find((m) => m.id === msgId);
  if (!target || target.kind !== 'text' || target.from === 'bot') return;
  const chip = Number.isInteger(suggestion) ? target.suggest?.[suggestion] : null;
  if (chip) return offer(client, room, chip.values, { replyTo: target.id });
  if (!USE_FIELDS.includes(field)) return;
  offer(client, room, { [field]: extract(field, target.text) }, { replyTo: target.id });
}

// /agree is no longer needed. Replying to a card with it ticks the card;
// replying to a message asks what to use it as.
function agree(client, room, target) {
  if (target?.kind === 'offer') return pick(client, room, target.id);
  if (target?.kind === 'text' && target.from !== 'bot') {
    return privateBot(client, 'Use it as what?', { kind: 'picker', forMsg: target.id, options: useOptions(target.text) });
  }
  privateBot(client, 'No /agree needed: tap Agree on a card, or tap the logo you like. A choice locks when you both pick it.');
}

// ---------- Commands ----------

const HELP = [
  'Tap a choice to tick it. It locks when you both tick the same one.',
  '/logo <idea>: one custom illustration in up to four styles. 10 choices per dev per room. Up to 3 custom requests per wallet in 24 hours.',
  '/remix: new styles for the latest illustration, without another AI request.',
  '/sticker planet: built-in art. Try planet, dice, keys, trophy, shield, wallet, clock or chart.',
  `/banner <idea>: draw ${BANNER_OPTIONS} banners (${BANNERS_PER_DEV} drawings each, optional)`,
  '/coin Moon Dog $MDOG: name and ticker in one go',
  '/name, /ticker, /bio <text>: put one on the table',
  '/website, /x, /telegram <link>: socials (optional)',
  '/pair SOL, /buy 0.6, /fees split or holders, /mayhem on: change the launch settings',
  'Any message can be the name, ticker or bio: hover it and press Use, or tap it on a phone.',
].join('\n');

// Command -> field. Several spellings per field.
const DIRECT = {
  '/name': 'name',
  '/ticker': 'ticker',
  '/description': 'description',
  '/desc': 'description',
  '/bio': 'description',
  '/lore': 'description',
  '/website': 'website',
  '/site': 'website',
  '/web': 'website',
  '/x': 'twitter',
  '/twitter': 'twitter',
  '/telegram': 'telegram',
  '/tg': 'telegram',
  '/pair': 'pair',
  '/buy': 'buy',
  '/fees': 'fees',
  '/mayhem': 'mayhem',
};

const EXAMPLES = {
  buy: '0.6',
  pair: 'SOL',
  fees: 'split',
  website: 'moonfrogs.xyz',
  twitter: '@moonfrogs',
  telegram: 't.me/moonfrogs',
  mayhem: 'on',
};

const DRAW = {

  banner: { make: generateBanner, limit: BANNERS_PER_DEV, options: BANNER_OPTIONS, count: 'banners', example: '/banner neon swamp at night' },
};

const stickers = new Map(Object.entries({
  planet:'orbit',dice:'dice',keys:'keys',trophy:'trophy',shield:'guard',wallet:'purse',clock:'watch',chart:'chart',
}));
let rendering = 0;
async function drawLogo(client,room,cmd,idea) {
  if (room.status !== 'drafting' || room.ended || draftFrozen(client,room)) return;
  const seat = client.seat;
  const used = room.logos[seat];
  const count = Math.min(LOGO_OPTIONS, LOGOS_PER_DEV-used);
  if (count <= 0) return privateBot(client,'You’ve used all 10 logos. Pick a design in chat.');
  if (client.drawing) return privateBot(client,'Your previous drawing is still in progress.');
  if (cmd === '/logo' && (!idea || idea.length>200 || looksRisky(idea)))
    return privateBot(client,'Describe one subject in 200 characters or fewer. Leave out links and addresses.');
  if (cmd === '/remix' && !room.art) return privateBot(client,'Create a logo first, then remix it.');
  const stock = stickers.get(idea.toLowerCase());
  if (cmd === '/sticker' && !stock)
    return privateBot(client,'Choose /sticker followed by planet, dice, keys, trophy, shield, wallet, clock or chart.');
  if (rendering >= 3) return privateBot(client,'The studio is busy. Please try again shortly.');
  const active = () => client.room === room && client.seat === seat && !room.ended && !room.launching && room.status === 'drafting';
  const left = () => send(client,{ t:'logosLeft',left:LOGOS_PER_DEV-room.logos[seat] });
  client.drawing = true;
  rendering++;
  room.logos[seat]+=count;
  left();
  broadcast(room,{t:'drawing',from:seat,on:true,asset:'logo'});
  let delivered=false;
  try {
    let art;
    if (cmd === '/remix') art=room.art;
    else if (cmd === '/sticker') {
      art={bytes:await readFile(new URL('./lib/stickers/'+stock+'.png',import.meta.url)),idea,source:'Sticker'};
    } else {
      art={bytes:await logoService.generate(idea,client.wallet,active),idea,source:'Custom'};
    }
    if (!active()) return;
    const start = cmd === '/remix' ? (art.next ?? 0) : used;
    art.next=(start+count)%LOGOS_PER_DEV;
    const images=await renderLogos(art.bytes,start,count);
    if (!active()) return;
    room.art=art;
    addMessage(room,{from:seat,kind:'image',asset:'logo',images,text:art.idea,source:cmd==='/remix'?'Remix':art.source});
    delivered=true;
  } catch (err) {
    if(active()) privateBot(client,err instanceof LogoError ? err.message : 'Could not finish that logo. Try /sticker planet.');
  } finally {
    rendering--;
    client.drawing=false;
    if (!delivered) {
      room.logos[seat]-=count;
      if(client.room===room)left();
    }
    if(!room.ended) broadcast(room,{t:'drawing',from:seat,on:false,asset:'logo'});
  }
}

// Banners stay local and do not use the logo budget.
async function draw(client, room, asset, prompt) {
  const { make, limit, options, count, example } = DRAW[asset];
  const seat = client.seat;
  if (room.status !== 'drafting') return privateBot(client, `The coin is launched, so its ${asset} is set for good.`);
  if (!prompt) return privateBot(client, `Describe it: ${example}`);
  if (prompt.length > 200) return privateBot(client, `Keep the ${asset} idea under 200 characters.`);
  if (room[count][seat] >= limit) return privateBot(client, `You've used all ${limit} of your ${asset} drawings.`);
  if (client.drawing) return privateBot(client, 'Still drawing your last one...');

  const left = () => send(client, { t: asset === 'logo' ? 'logosLeft' : 'bannersLeft', left: limit - room[count][seat] });
  room[count][seat]++;
  client.drawing = true;
  left();
  broadcast(room, { t: 'drawing', from: seat, on: true, asset });
  try {
    const imgs = await Promise.all(Array.from({ length: options }, () => make(prompt)));
    if (client.room !== room || room.ended) return;
    addMessage(room, { from: seat, kind: 'image', asset, images: imgs.map((x) => x.src), text: prompt, placeholder: imgs.some((x) => x.placeholder) });
  } catch (err) {
    console.error(`${asset} failed`, err);
    room[count][seat]--;
    left();
    privateBot(client, `The ${asset} could not be drawn. Try again.`);
  } finally {
    client.drawing = false;
    if (!room.ended) broadcast(room, { t: 'drawing', from: seat, on: false, asset });
  }
}

// Spam limit: bursts of 6 messages, refilling 2 per second.
const BURST = 6;
const REFILL_PER_SEC = 2;

function allow(client) {
  const now = Date.now();
  client.tokens = Math.min(BURST, client.tokens + ((now - client.lastMsg) / 1000) * REFILL_PER_SEC);
  client.lastMsg = now;
  if (client.tokens < 1) {
    privateBot(client, 'Slow down a little, that was not sent.');
    return false;
  }
  client.tokens -= 1;
  return true;
}

function onChat(client, room, data) {
  if (!allow(client)) return;
  const text = String(data.text ?? '').slice(0, 500).trim();
  if (!text) return;
  const target = typeof data.replyTo === 'string' ? room.messages.find((m) => m.id === data.replyTo) ?? null : null;

  if (text.startsWith('/') && room.mode === 'duel') return duelCommand(client, room, text, target);
  if (text.startsWith('/')) {
    const cmd = text.split(/\s+/)[0].toLowerCase();
    const arg = text.slice(cmd.length).trim();
    if (cmd === '/help') return privateBot(client, HELP);
    if (cmd === '/agree') return agree(client, room, target);
    if (['/logo','/sticker','/remix'].includes(cmd)) return drawLogo(client, room, cmd, arg);
    if (cmd === '/banner') return draw(client, room, 'banner', arg);
    if (cmd === '/coin') {
      // "/coin Moon Dog $MDOG": the ticker is last, with a $ or in capitals.
      const m = arg.match(/^(.+?)[\s,]+(?:\$([A-Za-z0-9]{1,10})|([A-Z0-9]{1,10}))$/);
      if (!m) return privateBot(client, 'Name, then ticker: /coin Moon Dog $MDOG');
      return offer(client, room, { name: m[1].trim(), ticker: m[2] ?? m[3] }, { replyTo: target?.id ?? null });
    }
    const field = DIRECT[cmd];
    if (field) {
      if (!arg) return privateBot(client, `Add a value, like ${cmd} ${EXAMPLES[field] ?? '...'}`);
      if (SETTINGS_FIELDS.includes(field)) return changeSettings(client, room, { [field]: arg });
      return offer(client, room, { [field]: arg }, { replyTo: target?.id ?? null });
    }
    return privateBot(client, `Unknown command ${cmd}. Type /help.`);
  }

  // While drafting, a message says what it can be used as, and carries chips
  // for any name, ticker or link spotted in it.
  const drafting = room.status === 'drafting' && room.mode === 'launch';
  const chips = drafting ? suggestions(text) : [];
  addMessage(room, {
    from: client.seat,
    kind: 'text',
    text,
    replyTo: target?.id ?? null,
    warn: looksRisky(text),
    ...(drafting && { uses: useOptions(text) }),
    ...(chips.length && { suggest: chips }),
  });
  passportEvent(room,'message',client.seat);
}

// ---------- Keys and launch ----------

function keyState(room) {
  return { t: 'keys', keys: { A: !!room.keys.A, B: !!room.keys.B }, deadline: room.keyDeadline };
}

function resetKeys(room, reason) {
  clearTimeout(room.keyTimer);
  room.keys = { A: null, B: null };
  room.keyDeadline = null;
  broadcast(room, keyState(room));
  if (reason) botSay(room, reason);
}

function turnKey(client, room) {
  if (room.status !== 'drafting' || room.launching) return;
  const missing = missingFields(room.draft);
  if (missing.length) return privateBot(client, `Still to agree on: ${missing.map((f) => FIELDS[f].label).join(', ')}.`);
  const blocked = launchBlocker(room.draft);
  if (blocked) return privateBot(client, blocked);
  if (room.keys[client.seat]) return;

  room.keys[client.seat] = Date.now();
  if (room.keys[other(client.seat)]) return startLaunch(room);

  room.keyDeadline = Date.now() + KEY_WINDOW_SECONDS * 1000;
  room.keyTimer = setTimeout(() => resetKeys(room, 'The second key was not turned in time. Keys reset.'), KEY_WINDOW_SECONDS * 1000);
  broadcast(room, keyState(room));
}

// What stops this draft from launching on this server, if anything.
function launchBlocker(d) {
  if (d.pair !== 'SOL') return `Only SOL pairs can launch for now. Pick SOL as the pair (/pair SOL).`;
  if (!LAUNCH_URL_OK) return "Launching is off on this server: it has no PUBLIC_URL to host the coin's details at.";
  const charity = charityFor(d.fees);
  if (charity && !charity.donateConfigId && !chain) return `${charity.name} isn't set up to take a coin's fees yet. Pick split or holders.`;
  return null;
}

// Where the launch stands, for both devs: building, signing (who has),
// sending, confirming. null once it is over.
function launchState(room) {
  const p = room.launching;
  return {
    t: 'launching',
    launch: p
      ? { stage: p.stage, signed: { ...p.signed }, creator: p.creatorSeat, deadline: p.deadline ?? null, signature: p.signature ?? null }
      : null,
  };
}

function abortLaunch(room, reason) {
  const p = room.launching;
  if (!p) return;
  clearTimeout(p.timer);
  room.launching = null;
  pendingMeta.delete(p.record.id);
  broadcast(room, launchState(room));
  resetKeys(room, reason);
}

// Both keys are turned: build the transaction and test-run it, then both
// wallets sign it (lib/launch.js).
async function startLaunch(room) {
  clearTimeout(room.keyTimer);
  room.keyDeadline = null;
  // The first key turned makes the coin's creator.
  const creatorSeat = room.keys.A <= room.keys.B ? 'A' : 'B';
  const partnerSeat = other(creatorSeat);
  const d = room.draft;
  const mint = newMintKeypair();
  const record = launchRecord(room, mint.address, creatorSeat);
  const p = { stage: 'building', creatorSeat, record, mint, signed: { A: false, B: false } };
  room.launching = p;
  broadcast(room, keyState(room));
  broadcast(room, launchState(room));
  // pump.fun reads the coin's details from its URL as soon as it exists.
  pendingMeta.set(record.id, record);

  let built;
  try {
    const charity = charityFor(d.fees);
    built = await prepareLaunch({
      rpc: launchRpc,
      pumpState,
      creator: room.devs[creatorSeat],
      partner: room.devs[partnerSeat],
      mint,
      meta: { name: d.name, symbol: d.ticker, uri: metadataUrl(record.id) },
      settings: { pair: d.pair, buy: d.buy ?? 0, fees: d.fees, mayhem: !!d.mayhem },
      // The local chain doesn't run pump.fun, so any config id does there.
      charityConfigId: charity ? (charity.donateConfigId ?? (chain ? PLATFORM_WALLET : null)) : null,
      platform: PLATFORM_WALLET,
      microLamports: PRIORITY_FEE,
    });
  } catch (err) {
    if (room.launching !== p) return;
    console.error('launch build failed:', err.message);
    return abortLaunch(room, `The launch can't go ahead: ${launchMessage(err)} Nothing was sent. Keys reset.`);
  }
  if (room.launching !== p) return; // someone left meanwhile

  Object.assign(p, {
    stage: 'signing',
    tx: built.tx,
    lastValid: built.lastValid,
    summary: built.summary,
    deadline: Date.now() + SIGN_SECONDS * 1000,
  });
  record.creator = room.devs[creatorSeat];
  record.cost = built.summary;
  record.platformFee.sol = toSol(built.summary.fee);
  p.timer = setTimeout(() => {
    const late = ['A', 'B'].filter((s) => !p.signed[s]);
    const who = late.length === 2 ? 'Neither wallet' : late[0] === creatorSeat ? "The creator's wallet" : "The partner's wallet";
    abortLaunch(room, `${who} signed in time. Nothing was sent. Keys reset.`);
  }, SIGN_SECONDS * 1000);
  const wire = serializeTx(built.tx).toString('base64');
  for (const seat of ['A', 'B']) {
    const creator = seat === creatorSeat;
    sendSeat(room, seat, {
      t: 'launchTx',
      tx: wire,
      version: LAUNCH_TX_VERSION,
      role: creator ? 'creator' : 'partner',
      pays: creator ? built.summary.creatorPays : built.summary.partnerPays,
      tokens: built.summary.tokensEach,
      fee: built.summary.fee,
      deadline: p.deadline,
    });
  }
  broadcast(room, launchState(room));
}

// A dev's wallet hands back the transaction, signed (or says it can't).
function signLaunch(client, room, m) {
  const p = room.launching;
  if (!p || p.stage !== 'signing' || p.signed[client.seat]) return;
  if (m.error) {
    const why = String(m.error).slice(0, 200);
    return abortLaunch(room, `${client.seat === p.creatorSeat ? "The creator's" : "The partner's"} wallet couldn't sign: ${why} Keys reset.`);
  }
  let signature;
  try {
    signature = checkSigned(p.tx, String(m.tx ?? ''), room.devs[client.seat]);
  } catch (err) {
    return privateBot(client, err.message);
  }
  p.tx.signatures[p.tx.signers.indexOf(room.devs[client.seat])] = signature;
  p.signed[client.seat] = true;
  broadcast(room, launchState(room));
  if (p.signed.A && p.signed.B) sendLaunch(room, p);
}

async function sendLaunch(room, p) {
  clearTimeout(p.timer);
  p.stage = 'sending';
  p.signature = txId(p.tx);
  p.record.signature = p.signature;
  // Saved before it goes out, so a restart can find out what became of it.
  try {
    store.addLaunchTx({ id: p.record.id, room: room.id, mint: p.record.mint, signature: p.signature,
      lastValid: p.lastValid, record: p.record, snapshot: chatSnapshot(room) });
  } catch (err) {
    console.error('Could not persist pending launch', err.message);
    return abortLaunch(room, 'Could not save this launch. Nothing was sent.');
  }
  broadcast(room, launchState(room));
  const outcome = await submitOnce(launchRpc, serializeTx(p.tx).toString('base64'));
  if (outcome.rejected) {
    store.setLaunchTx(p.record.id, 'failed', 'Preflight rejected');
    return abortLaunch(room, launchMessage(outcome.rejected) + ' Preflight rejected. Keys reset.');
  }
  p.stage = 'confirming';
  if (outcome.uncertain) botSay(room, 'Waiting for network confirmation. Do not retry this launch.');
  broadcast(room, launchState(room));
  const result = await watchLaunch(p.signature, p.lastValid);
  if (result.status === 'confirmed') return finishLaunch(room, p.record);
  store.setLaunchTx(p.record.id, result.status, result.error ?? null);
  if (room.launching !== p) return;
  abortLaunch(
    room,
    result.status === 'expired'
      ? 'The transaction expired without confirmation. Check your wallet history before retrying.'
      : 'The launch failed on-chain. Only the network fee was spent. Keys reset.',
  );
}

// Waits for a launch to land, fail, or expire.
async function watchLaunch(signature, lastValid) {
  for (;;) {
    await new Promise((r) => setTimeout(r, chain ? 300 : 1500));
    try {
      const result = await launchOutcome(launchRpc, signature, lastValid);
      if (result) return result;
    } catch (err) {
      console.error('launch status check failed:', err.message);
    }
  }
}

// The launch record: the coin's details, as the feed shows them and as
// pump.fun reads them from its metadata URL.
function launchRecord(room, mint, creatorSeat) {
  const d = room.draft;
  return {
    id: randomUUID().slice(0, 8),
    name: d.name,
    ticker: d.ticker,
    description: d.description ?? null,
    logo: d.logo,
    banner: d.banner ?? null,
    website: d.website ?? null,
    twitter: d.twitter ?? null,
    telegram: d.telegram ?? null,
    mayhem: d.mayhem ?? false,
    pair: d.pair,
    pairLabel: describe('pair', d.pair),
    buy: d.buy,
    buyLabel: describe('buy', d.buy),
    fees: d.fees,
    feesLabel: describe('fees', d.fees),
    // 1% of the dev buy goes to the platform wallet; the rest buys the coin.
    platformFee: { ...feeInfo(), sol: takeFee(d.buy ?? 0).fee },
    devs: [room.devs.A, room.devs.B],
    creator: room.devs[creatorSeat],
    mint,
    chain: CHAIN_INFO.id,
    at: Date.now(),
  };
}

// Persist all three records before exposing success to either participant.
function finishLaunch(room, record) {
  const now = Date.now();
  const chat = chatSnapshot(room);
  const additions = [
    { kind: 'ca', text: '$' + record.ticker + " is live. Here's the CA:", mint: record.mint, ticker: record.ticker },
    { kind: 'launched', text: "You're not strangers anymore. This chat stays open until you both close it: find it any time in Chats." },
  ].map((msg, i) => {
    const n = room.msgSeq + i + 1;
    return { id: 'm' + n, n, ts: now, replyTo: null, from: 'bot', ...msg };
  });
  const seq = room.msgSeq + additions.length;
  const read = { ...room.read };
  for (const seat of ['A','B']) if (!room.ended && room.conns[seat].size) read[seat] = seq;
  record.at = now;
  Object.assign(chat, { status: 'launched', launch: record, launchedAt: now, lastAt: now,
    messages: [...room.messages, ...additions].slice(-MAX_MESSAGES), msgSeq: seq, read });
  try {
    store.confirmLaunch(record, chat);
  } catch (err) {
    console.error('Launch confirmed, retrying database commit', record.id, err.message);
    setTimeout(() => finishLaunch(room, record), 5000);
    return;
  }
  clearTimeout(room.launching?.timer);
  clearTimeout(room.keyTimer);
  clearTimeout(room.timer);
  delete room.art;
  Object.assign(room, chat, { launching: null, keyDeadline: null });
  if (room.ended) {
    for (const seat of ['A', 'B']) room.conns[seat].clear();
    room.ended = false;
  }
  rooms.set(room.id, room);
  pendingMeta.delete(record.id);
  const index = launches.findIndex(item => item.id === record.id);
  if (index >= 0) launches.splice(index, 1);
  launches.unshift(record);
  if (launches.length > 500) launches.length = 500;
  broadcast(room, keyState(room));
  broadcast(room, launchState(room));
  broadcast(room, { t: 'launched', launch: record, chatId: room.id });
  for (const msg of additions) broadcast(room, { t: 'msg', msg });
  pushMarket(room);
}

async function recoverLaunch(row) {
  pendingMeta.set(row.id, row.record);
  const result = row.status === 'confirmed' ? row : await watchLaunch(row.signature, row.lastValid);
  if (result.status !== 'confirmed') {
    store.setLaunchTx(row.id, result.status, result.error ?? null);
    pendingMeta.delete(row.id);
    return;
  }
  const existing = rooms.get(row.room);
  if (existing?.launch?.id === row.id) {
    store.confirmLaunch(existing.launch, chatSnapshot(existing));
    if (!launches.some(l => l.id === row.id)) launches.unshift(existing.launch);
    pendingMeta.delete(row.id);
    return;
  }
  const record = store.launch(row.id) ?? row.record;
  if (record.cost) record.platformFee.sol = toSol(record.cost.fee);
  const room = {
    id: row.room, devs: { A: record.devs[0], B: record.devs[1] }, draft: emptyDraft(),
    read: { A: 0, B: 0 }, closedBy: { A: null, B: null }, msgSeq: 0, messages: [],
    logos: { A: 0, B: 0 }, banners: { A: 0, B: 0 }, createdAt: row.createdAt,
    picks: emptyPicks(), locked: {}, ...row.snapshot, mode: 'launch',
    conns: { A: new Set(), B: new Set() }, keys: { A: null, B: null }, ended: false,
  };
  finishLaunch(room, record);
}

function resumeLaunches() {
  for (const row of store.openLaunchTxs()) recoverLaunch(row).catch(err => console.error('Launch recovery failed', row.id, err.message));
}

function launchMessage(err) {
  const text = String(err?.message ?? err ?? '');
  if (err instanceof RpcError) {
    const sim = { err: err.data?.err, logs: err.data?.logs ?? [] };
    if (sim.err) return launchError(sim, {});
    if (/blockhash not found|expired/i.test(text)) return 'it took too long and expired.';
    return 'the network refused it.';
  }
  return text || 'something went wrong.';
}

// ---------- Coin metadata ----------

// pump.fun reads a coin's details (name, image, links) from the URL in its
// create transaction, for good. Served from here, at a short address.
function metadataUrl(id) {
  return `${publicUrl()}/c/${id}`;
}

function coinMetadata(record) {
  return {
    name: record.name,
    symbol: record.ticker,
    description: record.description ?? '',
    image: `${metadataUrl(record.id)}/logo.png`,
    ...(record.banner && { banner: `${metadataUrl(record.id)}/banner.png` }),
    showName: true,
    createdOn: publicUrl(),
    ...(record.twitter && { twitter: record.twitter }),
    ...(record.telegram && { telegram: record.telegram }),
    ...(record.website && { website: record.website }),
  };
}

// The PNGs pump.fun and the explorers get (lib/logo.js draws them from the
// SVG the devs picked). Kept for the coins asked about most lately.
const coinImages = new Map();
function coinImage(id, part, src) {
  const key = `${id}/${part}`;
  let png = coinImages.get(key);
  if (png === undefined) {
    try {
      png = part === 'logo' && src?.startsWith('data:image/png;base64,')
        ? publishLogo(fromDataUrl(src).body).catch(() => { coinImages.delete(key); return null; })
        : coinPng(src);
    } catch (err) {
      console.error(`coin image ${key}:`, err.message);
      png = null;
    }
  }
  coinImages.delete(key);
  coinImages.set(key, png);
  if (coinImages.size > 64) coinImages.delete(coinImages.keys().next().value);
  return png;
}

// A data: URL (the logos are drawn as SVG for now) as bytes and a type.
function fromDataUrl(url) {
  const m = /^data:([\w/+.-]+)(;base64)?,(.*)$/s.exec(String(url ?? ''));
  if (!m) return null;
  const body = m[2] ? Buffer.from(m[3], 'base64') : Buffer.from(decodeURIComponent(m[3]), 'utf8');
  return { type: m[1], body };
}

async function serveMetadata(res, id, part) {
  const record = pendingMeta.get(id) ?? store.launch(id);
  if (!record) return json(res, { error: 'Not found' }, 404);
  if (!part) {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'public, max-age=300', 'access-control-allow-origin': '*' });
    return res.end(JSON.stringify(coinMetadata(record)));
  }
  const src = part === 'logo' ? record.logo : record.banner;
  const headers = { 'cache-control': 'public, max-age=86400', 'access-control-allow-origin': '*' };
  const png = await coinImage(record.id, part, src);
  if (png) {
    res.writeHead(200, { ...headers, 'content-type': 'image/png', 'content-length': png.length });
    return res.end(png);
  }
  // A picture from elsewhere (an image model's, say): as it came.
  const img = fromDataUrl(src);
  if (!img) return json(res, { error: 'Not found' }, 404);
  res.writeHead(200, { ...headers, 'content-type': img.type });
  res.end(img.body);
}

// ---------- Duels ----------

const LAUNCH_ONLY = new Set(['pick', 'use', 'propose', 'settings', 'key', 'launchSign', 'close', 'reopen']);

function emptyDuel() {
  return {
    score: { A: 0, B: 0 }, net: { A: 0, B: 0 }, played: 0, open: null, active: null, secret: null, timer: null,
    escrowOf: new Map(), // round message id -> escrow round id (staked rounds)
    busy: false,
  };
}

function duelState(room) {
  const d = room.duel;
  return { t: 'duel', score: d.score, net: d.net, played: d.played, open: d.open, active: d.active };
}

const findMsg = (room, id) => room.messages.find((m) => m.id === id) ?? null;

function update(room, msg) {
  broadcast(room, { t: 'msgUpdate', msg });
}

const stakesOn = () => !!escrow?.available();
const PAUSED = 'Staked duels are paused right now. Play this one for fun.';
const tooPoor = (stake) => `You need ${stake} SOL in your wallet for this stake, plus 0.001 SOL for the network fee and what a wallet has to keep.`;

// A new challenge takes the place of any open one, from either player: that
// is how a counter-offer works.
async function challenge(client, room, raw, replyTo = null) {
  const r = duel.validateChallenge(raw);
  if (!r.ok) return privateBot(client, r.error);
  const d = room.duel;
  if (d.active) return privateBot(client, 'Finish this round first.');
  if (r.value.stake) {
    if (!stakesOn()) return privateBot(client, PAUSED);
    if (!(await escrow.canAfford(client.wallet, toLamports(r.value.stake)))) return privateBot(client, tooPoor(r.value.stake));
    if (room.ended || client.room !== room || d.active) return;
  }
  const open = d.open && findMsg(room, d.open);
  if (open?.status === 'open') {
    open.status = 'replaced';
    update(room, open);
  }
  const msg = addMessage(room, { from: client.seat, kind: 'challenge', ...r.value, status: 'open', round: null, replyTo });
  d.open = msg.id;
  broadcast(room, duelState(room));
}

function cancelChallenge(client, room, id) {
  const ch = findMsg(room, id);
  if (ch?.kind !== 'challenge' || ch.status !== 'open' || ch.from !== client.seat) return;
  ch.status = 'cancelled';
  room.duel.open = null;
  update(room, ch);
  broadcast(room, duelState(room));
}

// The other player accepts: the server's seed is locked in, and a staked
// round first waits for both stakes to land in its escrow.
async function accept(client, room, id) {
  const d = room.duel;
  const ch = findMsg(room, id);
  if (ch?.kind !== 'challenge' || ch.status !== 'open') return;
  if (ch.from === client.seat) return privateBot(client, 'The other player has to accept your challenge.');
  if (d.active || d.busy) return privateBot(client, 'Finish this round first.');
  const staked = ch.stake > 0;
  if (staked) {
    if (!stakesOn()) return privateBot(client, PAUSED);
    d.busy = true;
    const ok = await escrow.canAfford(client.wallet, toLamports(ch.stake));
    d.busy = false;
    if (!ok) return privateBot(client, tooPoor(ch.stake));
    if (room.ended || ch.status !== 'open' || d.active) return;
  }
  const serverSeed = duel.newSeed();
  d.secret = { serverSeed, reveals: {} };
  const escrowId = staked ? randomUUID() : null;
  if (staked) escrow.open({ id: escrowId, room: room.id, game: ch.game, stake: toLamports(ch.stake), wallets: room.devs });
  const wait = (staked ? duel.DEPOSIT_SECONDS : duel.ROUND_SECONDS) * 1000;
  const round = addMessage(room, {
    from: 'bot',
    kind: 'round',
    no: d.played + 1,
    game: ch.game,
    stake: ch.stake,
    call: ch.call,
    challenger: ch.from,
    challenge: ch.id,
    commit: ch.game === 'rps' ? null : duel.sha256(serverSeed),
    status: staked ? 'funding' : 'ready', // funding -> ready -> reveal -> done | expired
    ready: { A: false, B: false },
    sealed: { A: null, B: null },
    deadline: Date.now() + wait,
    escrow: staked ? escrow.view(escrowId) : null,
    result: null,
    fair: null,
  });
  if (staked) {
    d.escrowOf.set(round.id, escrowId);
    escrowRounds.set(escrowId, { room, msgId: round.id });
  }
  ch.status = 'accepted';
  ch.round = round.id;
  d.open = null;
  d.active = round.id;
  update(room, ch);
  clearTimeout(d.timer);
  d.timer = setTimeout(() => expire(room, round), wait);
  broadcast(room, duelState(room));
}

function activeRound(room, id) {
  const round = findMsg(room, id);
  return round?.kind === 'round' && round.id === room.duel.active ? round : null;
}

// ---------- Stakes in escrow ----------

// The escrow moved on: a deposit landed, both did, or the payout went out.
function onEscrow(id, kind, view) {
  const link = escrowRounds.get(id);
  if (!link) return;
  const { room } = link;
  const round = findMsg(room, link.msgId);
  if (!round) return escrowRounds.delete(id);
  round.escrow = view;
  if (round.result?.winner && Number.isSafeInteger(view.settlement?.fee)) {
    const result = round.result;
    const payout = toLamports(result.pot) - view.settlement.fee;
    const delta = payout - toLamports(result.payout);
    result.fee = toSol(view.settlement.fee);
    result.payout = toSol(payout);
    room.duel.net[result.winner] = toSol(toLamports(room.duel.net[result.winner]) + delta);
    if (delta && !room.ended) broadcast(room, duelState(room));
  }
  if (kind === 'funded' && round.status === 'funding' && !room.ended && room.duel.active === round.id) {
    // Both stakes are in: the round starts now.
    round.status = 'ready';
    round.deadline = Date.now() + duel.ROUND_SECONDS * 1000;
    clearTimeout(room.duel.timer);
    room.duel.timer = setTimeout(() => expire(room, round), duel.ROUND_SECONDS * 1000);
  }
  if (!room.ended) update(room, round);
  if (view?.settlement && view.settlement.status !== 'pending') escrowRounds.delete(id);
}

// The unsigned transaction that moves this player's stake into escrow.
async function depositTx(client, room, id) {
  const round = activeRound(room, id);
  const escrowId = round && room.duel.escrowOf.get(round.id);
  if (!escrowId || round.status !== 'funding') return send(client, { t: 'depositTx', msgId: id, error: 'This round is no longer taking stakes.' });
  try {
    send(client, { t: 'depositTx', msgId: id, tx: await escrow.depositTx(escrowId, client.seat) });
  } catch (err) {
    send(client, { t: 'depositTx', msgId: id, error: err instanceof RpcError ? "Couldn't reach the network. Try again." : err.message });
  }
}

// The player signed it (or their wallet sent it and gave us the signature).
async function deposit(client, room, id, data) {
  const round = activeRound(room, id);
  const escrowId = round && room.duel.escrowOf.get(round.id);
  if (!escrowId || round.status !== 'funding') return send(client, { t: 'deposited', msgId: id, ok: false, error: 'This round is no longer taking stakes.' });
  const res = data.signature
    ? escrow.reportDeposit(escrowId, client.seat, String(data.signature))
    : await escrow.submitDeposit(escrowId, client.seat, String(data.tx || '').slice(0, 4000));
  send(client, { t: 'deposited', msgId: id, ...res });
}

function settleEscrow(room, round, outcome) {
  const escrowId = room.duel.escrowOf.get(round.id);
  if (!escrowId) return;
  escrow.finish(escrowId, outcome);
  round.escrow = escrow.view(escrowId);
}

// ---------- Playing ----------

// Every game starts with a sealed commitment: sha256(seed) for a flip or a
// roll, sha256("move:salt") for a throw. Nothing is shown until both are in.
function seal(client, room, id, hash) {
  const round = activeRound(room, id);
  if (!round || round.status !== 'ready' || round.sealed[client.seat]) return;
  if (!duel.isHash(hash)) return;
  round.sealed[client.seat] = hash;
  round.ready[client.seat] = true;
  if (round.sealed.A && round.sealed.B) {
    round.status = 'reveal';
    round.deadline = Date.now() + duel.REVEAL_SECONDS * 1000;
    clearTimeout(room.duel.timer);
    room.duel.timer = setTimeout(() => expire(room, round), duel.REVEAL_SECONDS * 1000);
  }
  update(room, round);
}

function reveal(client, room, id, data) {
  const round = activeRound(room, id);
  if (!round || round.status !== 'reveal' || room.duel.secret.reveals[client.seat]) return;
  let value;
  if (round.game === 'rps') {
    const move = String(data.move || '');
    const salt = String(data.salt || '');
    if (!duel.MOVES.includes(move) || !duel.isSeed(salt)) return;
    if (duel.sealOf(move, salt) !== round.sealed[client.seat]) return privateBot(client, "That throw doesn't match the one you sealed.");
    value = { move, salt };
  } else {
    const seed = String(data.seed || '');
    if (!duel.isSeed(seed)) return;
    if (duel.sha256(seed) !== round.sealed[client.seat]) return privateBot(client, "That seed doesn't match the one you sealed.");
    value = { seed };
  }
  const r = room.duel.secret.reveals;
  r[client.seat] = value;
  if (r.A && r.B) finish(room, round);
}

function finish(room, round) {
  const d = room.duel;
  const s = d.secret;
  clearTimeout(d.timer);
  let result;
  if (round.game === 'rps') {
    const moves = { A: s.reveals.A.move, B: s.reveals.B.move };
    result = { ...duel.rps(moves), moves };
  } else {
    result = duel.luck(round.game, s.serverSeed, { A: s.reveals.A.seed, B: s.reveals.B.seed }, round.call, round.challenger);
  }
  round.status = 'done';
  round.result = result;
  // Everything needed to check the result, shown only now.
  round.fair = round.game === 'rps'
    ? { salts: { A: s.reveals.A.salt, B: s.reveals.B.salt }, moves: { A: s.reveals.A.move, B: s.reveals.B.move } }
    : { serverSeed: s.serverSeed, seeds: { A: s.reveals.A.seed, B: s.reveals.B.seed } };
  // The pot goes to the winner minus the 1% platform fee (lib/fees.js); a
  // tie gives both stakes back with no fee. The escrow pays it out on-chain.
  if (result.winner) {
    const loser = other(result.winner);
    d.score[result.winner] += 1;
    if (round.stake) {
      const { fee, rest } = takeFee(round.stake * 2);
      result.pot = round.stake * 2;
      result.fee = fee;
      result.payout = rest;
      d.net[result.winner] = toSol(toLamports(d.net[result.winner]) + toLamports(rest) - toLamports(round.stake));
      d.net[loser] = toSol(toLamports(d.net[loser]) - toLamports(round.stake));
    }
  }
  settleEscrow(room, round, result.winner ? { winner: result.winner } : { refund: 'tie' });
  d.played += 1;
  passportEvent(room,'round',round);
  d.active = null;
  d.secret = null;
  update(room, round);
  broadcast(room, duelState(room));
}

// The round is off: nobody wins, and any stakes go back.
function callOff(room, round, reason) {
  const d = room.duel;
  clearTimeout(d.timer);
  round.status = 'expired';
  round.reason = reason;
  settleEscrow(room, round, { refund: reason });
  d.active = null;
  d.secret = null;
  update(room, round);
  broadcast(room, duelState(room));
}

// Time ran out: the round is off and any stakes go back. That includes a
// seed or throw sealed but not revealed in time. Holding one back can't help
// anyone (nobody is shown the other's until both are in), so nobody loses a
// stake because a phone paused the page or a connection dropped.
function expire(room, round) {
  if (room.ended || room.duel.active !== round.id) return;
  const reason = { funding: 'unfunded', reveal: 'unrevealed' }[round.status] ?? 'expired';
  callOff(room, round, reason);
}

// Someone left mid-round, or the room closed: the round is off and any stakes
// go back. Nobody can know a result before it is final, so leaving can't dodge
// a loss, and once it is final the escrow pays the winner whoever is still here.
function abandonRound(room) {
  const d = room.duel;
  const round = d?.active && findMsg(room, d.active);
  if (round) callOff(room, round, 'left');
}

// Where a player's SOL is when their room closes: the stake of a round just
// called off on its way back, or the last round's win still being paid out.
function moneyOnTheWay(room) {
  const round = room.messages.findLast((m) => m.kind === 'round' && m.stake > 0);
  const status = round?.escrow?.settlement?.status;
  if (status !== 'pending' && status !== 'stuck') return {};
  const out = {};
  for (const seat of ['A', 'B']) {
    if (round.status === 'done' && round.result?.winner) {
      if (round.result.winner === seat) out[seat] = { kind: 'win', sol: round.result.payout };
    } else if (round.status === 'done') {
      out[seat] = { kind: 'tie', sol: round.stake };
    } else if (['confirmed', 'pending'].includes(round.escrow.deposits?.[seat])) {
      out[seat] = { kind: 'back', sol: round.stake };
    }
  }
  return out;
}

// /flip 0.1 heads, /dice 0.05, /rps free. Words can come in any order.
function duelCommand(client, room, text, target) {
  const [cmd, ...words] = text.toLowerCase().split(/\s+/);
  if (cmd === '/help') {
    return privateBot(client, [
      'Challenge from the panel, or type one of these. The stake is per player; the winner gets the pot minus a 1% fee.',
      '/flip 0.1 heads: coin flip, you call the side',
      '/dice 0.05: you both roll 1 to 100, higher wins',
      '/rps free: rock paper scissors',
      stakesOn() ? `Stakes: free, or ${duel.STAKES.slice(1).join(', ')} SOL. Both stakes go into the round's own escrow before it starts.` : 'Staked duels are paused right now: every game plays for fun.',
    ].join('\n'));
  }
  const game = { '/flip': 'flip', '/coinflip': 'flip', '/coin': 'flip', '/dice': 'dice', '/roll': 'dice', '/rps': 'rps' }[cmd];
  if (!game) return privateBot(client, `Unknown command ${cmd}. Type /help.`);
  const call = words.find((w) => duel.SIDES.includes(w)) ?? (game === 'flip' ? 'heads' : null);
  const stake = words.find((w) => !duel.SIDES.includes(w) && w !== 'sol') ?? 0;
  return challenge(client, room, { game, stake, call }, target?.id ?? null);
}

// Returns true when the message was a duel action.
function onDuel(client, room, data) {
  const id = String(data.msgId || '');
  switch (data.t) {
    case 'challenge':
      if (allow(client)) challenge(client, room, data);
      return true;
    case 'cancel':
      cancelChallenge(client, room, id);
      return true;
    case 'accept':
      accept(client, room, id);
      return true;
    case 'seal':
      seal(client, room, id, String(data.hash || ''));
      return true;
    case 'reveal':
      reveal(client, room, id, data);
      return true;
    case 'depositTx':
      if (allow(client)) depositTx(client, room, id);
      return true;
    case 'deposit':
      deposit(client, room, id, data);
      return true;
    default:
      return false;
  }
}

// ---------- WebSocket ----------

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 16 * 1024 });

wss.on('connection', (ws) => {
  const client = { ws, wallet: null, room: null, seat: null, mode: 'launch', lastMsg: Date.now(), tokens: BURST, lastTyping: 0, drawing: false, alive: true };
  clients.add(client);
  send(client, {
    t: 'config',
    config: {
      ...publicConfig(!!chain),
      customLogos: logoService.enabled(),
      duel: { stakes: stakesOn() ? duel.STAKES : [0], roundSeconds: duel.ROUND_SECONDS, depositSeconds: duel.DEPOSIT_SECONDS },
      platform: feeInfo(),
      chain: CHAIN_INFO,
    },
  });

  ws.on('pong', () => { client.alive = true; });
  ws.on('message', (raw) => {
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      return;
    }
    const room = client.room;
    switch (data?.t) {
      case 'auth': {
        const wallet = readToken(data.token);
        if (!wallet) return send(client, { t: 'authFailed' });
        if (client.room && client.wallet !== wallet) detach(client);
        client.wallet = wallet;
        topUpLocal(wallet); // the local test chain starts empty on every restart
        return send(client, { t: 'authed', address: wallet });
      }
      case 'logout':
        leaveQueue(client);
        detach(client);
        client.wallet = null;
        return;
      case 'find':
        return find(client, MODES.includes(data.mode) ? data.mode : 'launch');
      case 'skip':
        // Skipping a launched chat just steps away from it; it stays open.
        if (room?.status === 'drafting') endRoom(room, 'skipped', client);
        else detach(client);
        return find(client);
      case 'leave':
        leaveQueue(client);
        detach(client);
        return;
      case 'open':
        if (!client.wallet) return send(client, { t: 'needWallet' });
        return openChat(client, data.id);
    }
    if (!room) return;
    if (LAUNCH_ONLY.has(data.t) && room.mode !== 'launch') return;
    if (room.mode === 'duel' && onDuel(client, room, data)) return;
    switch (data.t) {
      case 'close':
        return closeChat(client, room);
      case 'reopen':
        return reopenChat(client, room);
      case 'msg':
        if (room.status === 'closed') return privateBot(client, 'This chat is closed. It stays here to read.');
        return onChat(client, room, data);
      case 'pick':
        return pick(client, room, String(data.msgId || ''), data.index);
      case 'use':
        if (!allow(client)) return;
        return use(client, room, String(data.msgId || ''), String(data.field || ''), Number.isInteger(data.suggestion) ? data.suggestion : null);
      case 'propose': {
        // From the panel: one field typed in, or one setting changed.
        const field = String(data.field || '');
        const value = String(data.value ?? '').slice(0, 500);
        if (!allow(client)) return;
        if (SETTINGS_FIELDS.includes(field)) return changeSettings(client, room, { [field]: value });
        if (USE_FIELDS.includes(field)) return offer(client, room, { [field]: value });
        return;
      }
      case 'settings': {
        // Several settings at once, from a script or the panel.
        const change = data.change && typeof data.change === 'object' ? data.change : {};
        const clean = Object.fromEntries(Object.entries(change)
          .filter(([k, v]) => SETTINGS_FIELDS.includes(k) && ['string', 'number', 'boolean'].includes(typeof v))
          .map(([k, v]) => [k, typeof v === 'string' ? v.slice(0, 200) : v]));
        if (!allow(client)) return;
        return changeSettings(client, room, clean);
      }
      case 'key':
        return turnKey(client, room);
      case 'launchSign':
        return signLaunch(client, room, data);
      case 'typing': {
        const now = Date.now();
        if (now - client.lastTyping < 1500) return;
        client.lastTyping = now;
        if (room.status === 'closed') return;
        return sendSeat(room, other(client.seat), { t: 'typing' });
      }
    }
  });
  ws.on('close', () => {
    clients.delete(client);
    leaveQueue(client);
    detach(client);
  });
});

// Drop connections that stopped answering pings.
setInterval(() => {
  for (const c of clients) {
    if (!c.alive) {
      c.ws.terminate();
      continue;
    }
    c.alive = false;
    c.ws.ping();
  }
}, 30_000).unref();

server.listen(PORT, '127.0.0.1', () => {
  console.log(`TwoDegens running on http://localhost:${server.address().port}`);
});
resumeLaunches();
burner.boot();

// Hosts stop the old server with SIGTERM on every redeploy. Stop cleanly, so
// it isn't counted as a crash: every move is already in the database, and
// the next boot picks up where this one stopped.
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, () => {
    console.log(`${signal}: shutting down.`);
    burner.close();
    escrow?.stop();
    for (const ws of wss.clients) ws.close(1012, 'Server restarting');
    server.close();
    setTimeout(() => process.exit(0), 1500).unref();
  });
}
