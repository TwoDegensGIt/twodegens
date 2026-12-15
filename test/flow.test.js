// End-to-end test: starts the server, connects two devs, and plays a whole
// launch room through the WebSocket protocol. Run with: npm test

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { decodePng, pngSize } from '../lib/png.js';
import { newKeypair, signIn } from '../scripts/signin.js';
import { createHash, randomBytes } from 'node:crypto';
import { luck } from '../lib/duel.js';
import { decodeTx, systemTransfers, signWire } from '../lib/tx.js';

const PLATFORM = '9dkVbjEZxu66keuBJ3SSoL1EVSJ1XiqJqnCvvqpZce9z';
// The one wallet allowed on /burn in these tests.
const TEAM = newKeypair();

let PORT;
let server;
const dataDir = mkdtempSync(join(tmpdir(), 'twodevs-test-'));
const base = () => `http://localhost:${PORT}`;

// Launches and chats go to a temp folder so tests never touch data/, and no
// live market lookups leave the machine.
const serverEnv = () => ({
  ...process.env,
  PORT: '0',
  DB_FILE: join(dataDir, 'twodegens.db'),
  DATA_FILE: join(dataDir, 'none.json'),
  CHATS_DIR: join(dataDir, 'none'),
  SESSION_SECRET: 'test-secret',
  MARKET_DATA: 'off',
  CHAIN: 'local', // test SOL on an in-process chain; nothing leaves the machine
  ENV_FILE: 'off', // never a real .env (it may hold the developer wallet's key)
  DEV_WALLET_SECRET: '',
  BURN_MINT: '',
  ADMIN_WALLETS: TEAM.address,
});

// PORT=0 lets the OS pick a free port; the server prints the one it got.
async function startServer() {
  const proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', fileURLToPath(new URL('../server.js', import.meta.url))], {
    env: serverEnv(),
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const port = await new Promise((resolve, reject) => {
    proc.stdout.on('data', (d) => {
      const m = String(d).match(/localhost:(\d+)/);
      if (m) resolve(Number(m[1]));
    });
    proc.on('exit', (code) => reject(new Error(`server exited with ${code}`)));
  });
  return { proc, port };
}

before(async () => {
  ({ proc: server, port: PORT } = await startServer());
});

after(async () => {
  if (server && server.exitCode === null) {
    const gone = new Promise((r) => server.once('exit', r));
    server.kill();
    await gone;
  }
  // Windows keeps the database locked a moment after the process exits.
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

// A signed-in dev: connects, proves its wallet, and waits for "authed".
async function dev({ signedIn = true, session } = {}) {
  const d = socket();
  await d.open();
  if (signedIn) {
    d.session = session ?? (await signIn(base()));
    d.send({ t: 'auth', token: d.session.token });
    await d.next((x) => x.t === 'authed');
  }
  return d;
}

// A scripted client: records everything the server sends, can wait for a message.
function socket() {
  const ws = new WebSocket(`ws://localhost:${PORT}/ws`);
  const inbox = [];
  const waiters = [];
  ws.on('message', (raw) => {
    const data = JSON.parse(raw);
    inbox.push(data);
    for (const w of [...waiters]) {
      if (w.pred(data)) {
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve(data);
      }
    }
  });
  return {
    ws,
    inbox,
    open: () => (ws.readyState === WebSocket.OPEN ? Promise.resolve() : new Promise((r) => ws.once('open', r))),
    send: (d) => ws.send(JSON.stringify(d)),
    say: (text, replyTo = null) => ws.send(JSON.stringify({ t: 'msg', text, replyTo })),
    next(pred, ms = 3000) {
      const found = inbox.find(pred);
      if (found) {
        inbox.splice(inbox.indexOf(found), 1);
        return Promise.resolve(found);
      }
      const where = new Error('timed out waiting for message');
      return new Promise((resolve, reject) => {
        const w = { pred, resolve: (d) => { clearTimeout(timer); inbox.splice(inbox.indexOf(d), 1); resolve(d); } };
        const timer = setTimeout(() => {
          waiters.splice(waiters.indexOf(w), 1);
          reject(where);
        }, ms);
        waiters.push(w);
      });
    },
  };
}

const isMsg = (pred) => (d) => d.t === 'msg' && pred(d.msg);

// What a dev's wallet does with the launch: checks it is a v1 transaction
// for them, signs it, hands it back.
async function signLaunch(d) {
  const msg = await d.next((x) => x.t === 'launchTx', 5000);
  assert.equal(msg.version, 1);
  const signed = signWire(Buffer.from(msg.tx, 'base64'), d.session.keypair);
  d.send({ t: 'launchSign', tx: signed.toString('base64') });
  return msg;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function pair(mode) {
  await sleep(150); // let closed sockets from the previous test leave the queue
  const a = await dev();
  a.send({ t: 'find', mode });
  await a.next((d) => d.t === 'searching');
  const b = await dev();
  b.send({ t: 'find', mode });
  const ma = await a.next((d) => d.t === 'matched');
  const mb = await b.next((d) => d.t === 'matched');
  return { a, b, seatA: ma.you, seatB: mb.you };
}

const picks = (pred) => (d) => d.t === 'picks' && pred(d);

test('Passport uses wallet authentication and counts two-way room messages once', async () => {
  const {a,b}=await pair('duel');
  try {
    const api=(client,country)=>fetch(base()+'/api/passport',{
      method:country===undefined?'GET':'POST',
      headers:{authorization:'Bearer '+client.session.token,'content-type':'application/json'},
      body:country===undefined?undefined:JSON.stringify({country}),
    });
    assert.equal((await fetch(base()+'/api/passport')).status,401);
    assert.equal((await api(a,'XX')).status,400);
    assert.equal((await api(a,'MX')).status,200);
    for(let i=0;i<5;i++){a.say('hey '+i);b.say('hi '+i)}
    await b.next(m=>m.t==='passport' && m.flag==='MX');
    const mine=await (await api(a)).json();
    const theirs=await (await api(b)).json();
    assert.equal(mine.chats,1);
    assert.equal(mine.sent,5);
    assert.deepEqual(mine.flags,{});
    assert.ok(theirs.flags.MX);
    assert.equal(theirs.country,'');
  } finally {a.ws.close();b.ws.close()}
});

test('logo choices are 4 + 4 + 2 per dev and independent of paid availability', async () => {
  const {a,b} = await pair();
  try {
    a.say('/logo a frog');
    await a.next(isMsg(m=>m.private && /unavailable/.test(m.text)));
    for(const [command,count,left] of [['/sticker dice',4,6],['/remix',4,2],['/remix',2,0]]) {
      a.say(command);
      await a.next(d=>d.t==='logosLeft' && d.left===left);
      const {msg}=await b.next(isMsg(m=>m.kind==='image'));
      assert.equal(new Set(msg.images).size,count);
    }
    a.say('/remix');
    await a.next(isMsg(m=>m.private && /all 10/.test(m.text)));
    b.say('/sticker planet');
    await b.next(d=>d.t==='logosLeft' && d.left===6);
    await b.next(isMsg(m=>m.kind==='image' && m.text==='planet'));
  } finally { a.ws.close(); b.ws.close(); }
});

test('two devs tick the same choices and launch with two keys', async () => {
  const { a, b, seatA, seatB } = await pair();
  assert.equal(seatA, 'A');

  // The launch settings start filled in, on a card nobody has ticked yet.
  const settings = (await a.next(isMsg((m) => m.kind === 'offer' && m.group === 'settings'))).msg;
  assert.equal(settings.from, 'bot');
  assert.deepEqual(settings.values, { pair: 'SOL', buy: 1, fees: 'split', mayhem: false });

  // A quoted name gets a chip. Using it puts a card up, ticked by whoever used it.
  a.say('what about "Moon Cats"');
  const pitch = (await b.next(isMsg((m) => m.kind === 'text' && m.from === seatA))).msg;
  assert.deepEqual(pitch.suggest.map((s) => s.values), [{ name: 'Moon Cats' }]);
  assert.deepEqual(pitch.uses, ['name', 'ticker', 'description']);
  b.send({ t: 'use', msgId: pitch.id, suggestion: 0 });
  const nameCard = (await a.next(isMsg((m) => m.kind === 'offer' && m.values.name))).msg;
  assert.equal(nameCard.from, seatB);
  assert.equal(nameCard.replyTo, pitch.id);
  let p = await a.next(picks((d) => d.picks.name[seatB]));
  assert.equal(p.picks.name[seatA], null);
  assert.equal(p.locked.name, undefined);

  // The other dev's tick locks it: no vote, no Yes/No.
  a.send({ t: 'pick', msgId: nameCard.id });
  await b.next(picks((d) => d.locked.name === nameCard.keys.name));
  let draft = (await b.next((d) => d.t === 'draft' && d.draft.name)).draft;
  assert.equal(draft.name, 'Moon Cats');
  await b.next(isMsg((m) => m.kind === 'locked' && /Moon Cats/.test(m.text)));

  // Different picks lock nothing.
  b.say('ticker MCAT?');
  const tick = (await a.next(isMsg((m) => m.text === 'ticker MCAT?'))).msg;
  assert.deepEqual(tick.suggest[0].values, { ticker: 'MCAT' });
  a.send({ t: 'use', msgId: tick.id, field: 'ticker' });
  const mcat = (await b.next(isMsg((m) => m.kind === 'offer' && m.values.ticker === 'MCAT'))).msg;
  b.say('/ticker MEOW');
  const meow = (await a.next(isMsg((m) => m.kind === 'offer' && m.values.ticker === 'MEOW'))).msg;
  p = await a.next(picks((d) => d.picks.ticker[seatB]?.msg === meow.id));
  assert.equal(p.picks.ticker[seatA].msg, mcat.id);
  assert.equal(p.locked.ticker, undefined);
  // Putting up what's already on the table ticks that card instead of adding one.
  b.say('/ticker $mcat');
  p = await a.next(picks((d) => d.locked.ticker));
  assert.equal(p.picks.ticker[seatB].msg, mcat.id);
  draft = (await a.next((d) => d.t === 'draft' && d.draft.ticker)).draft;
  assert.equal(draft.ticker, 'MCAT');

  // A bio straight from a command.
  a.say('/bio cats that went to the moon and never came back');
  const bio = (await b.next(isMsg((m) => m.kind === 'offer' && m.values.description))).msg;
  b.send({ t: 'pick', msgId: bio.id });
  await a.next(picks((d) => d.locked.description));

  // One drawing gives four logos to pick from. Tapping your pick again takes it back.
  b.say('/sticker planet');
  const img = (await a.next(isMsg((m) => m.kind === 'image'))).msg;
  assert.equal(img.images.length, 4);
  assert.match(img.images[0], /^data:image\/png;base64,/);
  a.send({ t: 'pick', msgId: img.id, index: 2 });
  await a.next(picks((d) => d.picks.logo[seatA]?.i === 2));
  b.send({ t: 'pick', msgId: img.id, index: 1 });
  p = await a.next(picks((d) => d.picks.logo[seatB]?.i === 1));
  assert.equal(p.picks.logo[seatA].i, 2);
  assert.equal(p.locked.logo, undefined);
  a.send({ t: 'pick', msgId: img.id, index: 2 });
  await a.next(picks((d) => d.picks.logo[seatA] === null && d.picks.logo[seatB]?.i === 1));
  a.send({ t: 'pick', msgId: img.id, index: 1 });
  p = await a.next(picks((d) => d.locked.logo));
  assert.equal(p.locked.logo, `img:${img.id}:1`);
  draft = (await a.next((d) => d.t === 'draft' && d.draft.logo)).draft;
  assert.equal(draft.logo, img.images[1]);

  // Links: each chip knows which social it is. A wrong X link is refused.
  await sleep(1500); // let the chat spam limit refill, like a dev typing
  b.say('/x evil.com/login');
  await b.next(isMsg((m) => m.private && /x\.com link/.test(m.text)));
  a.say('site is mooncats.fun and x.com/mooncats');
  const link = (await b.next(isMsg((m) => m.text?.startsWith('site is')))).msg;
  assert.equal(link.warn, true);
  assert.deepEqual(link.uses, ['twitter', 'website']);
  assert.deepEqual(link.suggest.map((s) => s.values), [{ website: 'https://mooncats.fun/' }, { twitter: 'https://x.com/mooncats' }]);
  b.send({ t: 'use', msgId: link.id, suggestion: 1 });
  const xCard = (await a.next(isMsg((m) => m.kind === 'offer' && m.values.twitter))).msg;
  a.send({ t: 'pick', msgId: xCard.id });
  await a.next(picks((d) => d.locked.twitter));
  b.send({ t: 'use', msgId: link.id, field: 'website' });
  const site = (await a.next(isMsg((m) => m.kind === 'offer' && m.values.website))).msg;
  a.send({ t: 'pick', msgId: site.id });
  await a.next(picks((d) => d.locked.website));

  // Banners: two per drawing, picked the same way.
  a.say('/banner cats floating in space');
  const banner = (await b.next(isMsg((m) => m.kind === 'image' && m.asset === 'banner'))).msg;
  assert.equal(banner.images.length, 2);
  a.send({ t: 'pick', msgId: banner.id, index: 0 });
  b.send({ t: 'pick', msgId: banner.id, index: 0 });
  await a.next(picks((d) => d.locked.banner));

  // Settings: the dev buy is capped at 1 SOL.
  await sleep(1500);
  a.send({ t: 'propose', field: 'buy', value: '1.5' });
  await a.next(isMsg((m) => m.private && /1 SOL at most/.test(m.text)));
  // A change makes a new settings card with only that dev's tick.
  // Token pairs are shown, but only SOL pairs launch for now.
  a.send({ t: 'settings', change: { pair: 'NVDAx' } });
  await a.next(isMsg((m) => m.private && /NVDAx pairs are coming soon/.test(m.text)));
  a.send({ t: 'settings', change: { buy: 0.8, pair: 'SOL' } });
  const set = (await b.next(isMsg((m) => m.kind === 'offer' && m.group === 'settings' && m.from === seatA))).msg;
  assert.deepEqual(set.values, { pair: 'SOL', buy: 0.8, fees: 'split', mayhem: false });
  // A second change right after edits that card instead of adding another.
  a.send({ t: 'propose', field: 'fees', value: 'The Ocean Cleanup' });
  const edited = (await b.next((d) => d.t === 'msgUpdate' && d.msg.id === set.id)).msg;
  assert.equal(edited.values.fees, 'charity:the-ocean-cleanup');

  // Keys stay locked until every required field is agreed.
  a.send({ t: 'key' });
  await a.next(isMsg((m) => m.private && /Still to agree on: Pair, Dev buy, Fees/.test(m.text)));
  b.send({ t: 'pick', msgId: set.id });
  await a.next(isMsg((m) => m.kind === 'locked' && /Launch settings/.test(m.text)));
  await a.next(isMsg((m) => m.kind === 'ready'));

  // One key is not enough; the second key builds the launch.
  a.send({ t: 'key' });
  const keys = await b.next((d) => d.t === 'keys' && d.keys.A && !d.keys.B);
  assert.ok(keys.deadline > Date.now());
  b.send({ t: 'key' });
  await a.next((d) => d.t === 'launching' && d.launch?.stage === 'building');

  // Both wallets get the same transaction; the first key's dev is the creator.
  const [forA, forB] = await Promise.all([signLaunch(a), signLaunch(b)]);
  assert.equal(forA.tx, forB.tx);
  assert.equal(forA.role, 'creator');
  assert.equal(forB.role, 'partner');
  // Each pays exactly half of what the launch costs, to the lamport.
  assert.ok(Math.abs(forA.pays - forB.pays) <= 1);
  const d = decodeTx(Buffer.from(forA.tx, 'base64'));
  assert.equal(d.version, 1);
  assert.deepEqual(d.signers.slice(0, 2).sort(), [a.session.address, b.session.address].sort());
  assert.deepEqual(systemTransfers(d), [
    { from: b.session.address, to: a.session.address, lamports: forB.pays },
    { from: a.session.address, to: PLATFORM, lamports: 8_000_000 }, // 1% of 0.8 SOL
  ]);
  const programs = new Set(d.instructions.map((ix) => ix.programId));
  assert.ok(programs.has('6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P'), 'pump.fun makes the coin');
  assert.ok(programs.has('pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ'), 'pump.fun fee sharing sends the fees to the charity');

  const { launch } = await a.next((d) => d.t === 'launched', 8000);
  assert.equal(launch.ticker, 'MCAT');
  assert.equal(launch.pair, 'SOL');
  assert.equal(launch.creator, a.session.address);
  assert.match(launch.signature, /^[1-9A-HJ-NP-Za-km-z]{80,90}$/);
  assert.equal(launch.buy, 0.8);
  assert.equal(launch.buyLabel, '0.8 SOL total (0.4 SOL each)');
  assert.deepEqual(launch.platformFee, { wallet: PLATFORM, bps: 100, sol: 0.008 }, '1% of the dev buy goes to the platform');
  assert.equal(launch.fees, 'charity:the-ocean-cleanup');
  assert.equal(launch.feesLabel, '100% to charity: The Ocean Cleanup');
  assert.equal(launch.description, 'cats that went to the moon and never came back');
  assert.equal(launch.twitter, 'https://x.com/mooncats');
  assert.equal(launch.website, 'https://mooncats.fun/');
  assert.equal(launch.telegram, null);
  assert.match(launch.banner, /^data:image\/svg\+xml;base64,/);
  assert.equal(launch.mayhem, false);
  assert.deepEqual([...launch.devs].sort(), [a.session.address, b.session.address].sort());
  // The CA: a fresh mint address, posted in the chat right away.
  assert.match(launch.mint, /^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
  const ca = await a.next((d) => d.t === 'msg' && d.msg.kind === 'ca');
  assert.equal(ca.msg.mint, launch.mint);

  // The launch shows on the public feed.
  const feed = await fetch(`${base()}/api/launches`).then((r) => r.json());
  assert.equal(feed[0].ticker, 'MCAT');

  // pump.fun reads the coin's details from its metadata URL.
  const meta = await fetch(`${base()}/c/${launch.id}`).then((r) => r.json());
  assert.equal(meta.name, 'Moon Cats');
  assert.equal(meta.symbol, 'MCAT');
  assert.equal(meta.image, `${base()}/c/${launch.id}/logo.png`);
  // The selected tile stays small in chat and is exported locally at 1000px.
  const logo = await fetch(meta.image);
  assert.equal(logo.headers.get('content-type'), 'image/png');
  const png = Buffer.from(await logo.arrayBuffer());
  assert.deepEqual(pngSize(png), { width: 1000, height: 1000 });
  assert.equal(launch.logo, img.images[1]);
  assert.deepEqual(pngSize(Buffer.from(launch.logo.split(',')[1], 'base64')), {width:320,height:320});
  const { pixels } = decodePng(png);
  const at = (x, y) => [...pixels.subarray((y * 1000 + x) * 4, (y * 1000 + x) * 4 + 3)].join();
  assert.notEqual(at(500, 480), at(20, 20), 'more than a flat fill');

  a.ws.close();
  b.ws.close();
});

test('devs must sign in with a wallet before matching', async () => {
  const x = await dev({ signedIn: false });
  x.send({ t: 'find' });
  await x.next((d) => d.t === 'needWallet');
  x.send({ t: 'auth', token: 'not-a-real-token' });
  await x.next((d) => d.t === 'authFailed');
  x.ws.close();
});

test('a signature from another key is refused, and nonces are single-use', async () => {
  const post = (path, body) =>
    fetch(`${base()}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const me = newKeypair();
  const thief = newKeypair();
  const { nonce, message } = await post('/api/nonce', { address: me.address }).then((r) => r.json());
  const forged = sign(null, Buffer.from(message), thief.privateKey).toString('base64');
  assert.equal((await post('/api/auth', { nonce, signature: forged })).status, 401);
  // The nonce was used up by the failed try, so even a real signature fails now.
  const real = sign(null, Buffer.from(message), me.privateKey).toString('base64');
  assert.equal((await post('/api/auth', { nonce, signature: real })).status, 401);
  assert.equal((await post('/api/nonce', { address: 'not an address' })).status, 400);
});

test('the buyback-and-burn page answers team wallets only, and will not start half set up', async () => {
  const call = (session, body) => fetch(`${base()}/api/burn`, {
    method: body ? 'POST' : 'GET',
    headers: { ...(session && { authorization: `Bearer ${session.token}` }), 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  assert.equal((await call(null)).status, 401);
  assert.equal((await call(await signIn(base()))).status, 403);
  const team = await signIn(base(), TEAM);
  const res = await call(team);
  assert.equal(res.status, 200);
  const status = await res.json();
  assert.equal(status.running, false);
  assert.match(status.problem, /BURN_MINT/);
  assert.equal('secret' in status || JSON.stringify(status).includes('privateKey'), false);
  const start = await call(team, { action: 'start' });
  assert.equal(start.status, 400);
  assert.match((await start.json()).error, /BURN_MINT/);
  const stop = await call(team, { action: 'stop' });
  assert.equal((await stop.json()).running, false);
  const page = await fetch(`${base()}/burn`);
  assert.equal(page.status, 200);
});

test('a wallet is never matched with itself', async () => {
  await sleep(150);
  const session = await signIn(base());
  const a = await dev({ session });
  a.send({ t: 'find' });
  await a.next((d) => d.t === 'searching');
  const b = await dev({ session });
  b.send({ t: 'find' });
  await b.next((d) => d.t === 'searching');
  await sleep(150);
  assert.ok(!a.inbox.some((d) => d.t === 'matched'));
  // A different wallet gets matched with the first one in line.
  const c = await dev();
  c.send({ t: 'find' });
  await c.next((d) => d.t === 'matched');
  await a.next((d) => d.t === 'matched');
  assert.ok(!b.inbox.some((d) => d.t === 'matched'));
  for (const x of [a, b, c]) x.ws.close();
});

test('skip ends the room for the other dev and requeues the skipper', async () => {
  const { a, b } = await pair();
  b.send({ t: 'skip' });
  const ended = await a.next((d) => d.t === 'ended');
  assert.equal(ended.reason, 'skipped');
  assert.equal(ended.byYou, false);
  await b.next((d) => d.t === 'searching');
  a.ws.close();
  b.ws.close();
});

test('links and wallet addresses get a scam warning', async () => {
  const { a, b } = await pair();
  a.say('send 1 sol to 7jHGjfwer6d7eMjvPuHJdxpRxsQk7TDZ7BxVyHEFpump');
  const m = (await b.next(isMsg((x) => x.kind === 'text'))).msg;
  assert.equal(m.warn, true);
  a.say('gm');
  await sleep(50);
  const gm = (await b.next(isMsg((x) => x.text === 'gm'))).msg;
  assert.equal(gm.warn, false);
  a.ws.close();
  b.ws.close();
});

// Agree on just the required fields and turn both keys.
async function launchQuick() {
  const { a, b, seatA, seatB } = await pair();
  const settings = (await b.next(isMsg((m) => m.kind === 'offer' && m.group === 'settings'))).msg;
  a.say('/coin Chat Test $CHAT');
  const coin = (await b.next(isMsg((m) => m.kind === 'offer' && m.group === 'coin'))).msg;
  assert.deepEqual(coin.values, { name: 'Chat Test', ticker: 'CHAT' });
  b.send({ t: 'pick', msgId: coin.id });
  a.say('/sticker dice');
  const img = (await b.next(isMsg((m) => m.kind === 'image'), 8000)).msg;
  a.send({ t: 'pick', msgId: img.id, index: 0 });
  b.send({ t: 'pick', msgId: img.id, index: 0 });
  a.send({ t: 'pick', msgId: settings.id });
  b.send({ t: 'pick', msgId: settings.id });
  await a.next(isMsg((m) => m.kind === 'ready'));
  a.send({ t: 'key' });
  b.send({ t: 'key' });
  await Promise.all([signLaunch(a), signLaunch(b)]);
  const { launch, chatId } = await a.next((d) => d.t === 'launched', 8000);
  return { a, b, seatA, seatB, launch, chatId };
}

const chatsOf = (session, port = PORT) =>
  fetch(`http://localhost:${port}/api/chats`, { headers: { authorization: `Bearer ${session.token}` } }).then((r) => r.json());

test('a launched chat stays open until both devs close it, and is kept', async () => {
  const { a, b, seatA, seatB, launch, chatId } = await launchQuick();
  assert.ok(chatId);

  // Leaving no longer ends it: the other dev only sees them go away.
  a.ws.close();
  await b.next((d) => d.t === 'presence' && !d.online[seatA] && d.online[seatB]);
  assert.ok(!b.inbox.some((d) => d.t === 'ended'));

  // It's in Chats, and opens again from another tab.
  const [row] = await chatsOf(a.session);
  assert.equal(row.id, chatId);
  assert.equal(row.status, 'launched');
  assert.equal(row.ticker, 'CHAT');
  assert.equal(row.mint, launch.mint);
  assert.equal(row.closedByYou, false);
  const a2 = await dev({ session: a.session });
  a2.send({ t: 'open', id: chatId });
  const { chat } = await a2.next((d) => d.t === 'chat');
  assert.equal(chat.you, seatA);
  assert.equal(chat.launch.mint, launch.mint);
  assert.ok(chat.messages.some((m) => m.kind === 'ca' && m.mint === launch.mint));
  await b.next((d) => d.t === 'presence' && d.online.A && d.online.B);

  // Nobody else can open it, or list it.
  const c = await dev();
  c.send({ t: 'open', id: chatId });
  await c.next((d) => d.t === 'chatMissing');
  assert.deepEqual(await chatsOf(c.session), []);
  assert.equal((await fetch(`${base()}/api/chats`)).status, 401);

  b.say('wagmi');
  await a2.next(isMsg((m) => m.text === 'wagmi'));

  // One dev closing it is not enough: it stays open for both.
  a2.send({ t: 'close' });
  const half = await b.next((d) => d.t === 'closed');
  assert.equal(half.status, 'launched');
  assert.equal(half.closedBy[seatA], true);
  await b.next(isMsg((m) => m.kind === 'closing' && m.by === seatA));
  b.say('still here');
  await a2.next(isMsg((m) => m.text === 'still here'));

  // Both closed: read-only from now on.
  b.send({ t: 'close' });
  await a2.next((d) => d.t === 'closed' && d.status === 'closed');
  await sleep(600); // spam limit
  a2.say('hello?');
  await a2.next(isMsg((m) => m.private && /closed/.test(m.text)));
  const [closed] = await chatsOf(b.session);
  assert.equal(closed.status, 'closed');
  assert.ok(closed.closedAt);

  // Saved to disk: a restarted server still has it.
  await sleep(700);
  const second = await startServer();
  try {
    const [kept] = await chatsOf(b.session, second.port);
    assert.equal(kept.id, chatId);
    assert.equal(kept.status, 'closed');
    assert.equal(kept.mint, launch.mint);
  } finally {
    second.proc.kill();
  }
  for (const d of [a2, b, c]) d.ws.close();
});

// ---------- Talk and duel rooms ----------

const hex = (n = 16) => randomBytes(n).toString('hex');
const sha = (t) => createHash('sha256').update(t).digest('hex');
const update = (id, pred = () => true) => (d) => d.t === 'msgUpdate' && d.msg.id === id && pred(d.msg);
const SOL = 1_000_000_000;
const DEPOSIT_FEE = 5500; // 5000 per signature + the priority fee
const balance = async (address) => (await (await fetch(`${base()}/api/dev/balance?address=${address}`)).json()).lamports;
async function until(check, ms = 5000) {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error('timed out');
    await sleep(25);
  }
}

// What a wallet does: fetch the stake transaction, check it, sign it, hand it back.
async function stakeIn(p, round) {
  p.send({ t: 'depositTx', msgId: round.id });
  const { tx, error } = await p.next((d) => d.t === 'depositTx' && d.msgId === round.id);
  assert.equal(error, undefined);
  assert.deepEqual(systemTransfers(decodeTx(Buffer.from(tx, 'base64'))), [
    { from: p.session.address, to: round.escrow.address, lamports: Math.round(round.stake * SOL) },
  ]);
  p.send({ t: 'deposit', msgId: round.id, tx: signWire(Buffer.from(tx, 'base64'), p.session.keypair).toString('base64') });
  const res = await p.next((d) => d.t === 'deposited' && d.msgId === round.id);
  assert.equal(res.ok, true, res.error);
}

test('each room has its own queue, and Chat & Duel is a plain chat with duels', async () => {
  await sleep(150);
  const launcher = await dev();
  launcher.send({ t: 'find', mode: 'launch' });
  await launcher.next((d) => d.t === 'searching');
  const a = await dev();
  a.send({ t: 'find', mode: 'duel' });
  assert.equal((await a.next((d) => d.t === 'searching')).mode, 'duel');
  const b = await dev();
  b.send({ t: 'find', mode: 'duel' });
  const ma = await a.next((d) => d.t === 'matched');
  assert.equal(ma.mode, 'duel');
  assert.equal(ma.endsAt, undefined, 'Chat & Duel rooms have no clock');
  await b.next((d) => d.t === 'matched');
  assert.ok(!launcher.inbox.some((d) => d.t === 'matched'), 'the launcher is still waiting for a dev');

  await a.next(isMsg((m) => m.kind === 'welcome' && /stranger/.test(m.text)));
  b.say('call it "Moon Cats"? ticker MCAT?');
  const said = (await a.next(isMsg((m) => m.kind === 'text'))).msg;
  assert.equal(said.uses, undefined, 'no coin suggestions outside launch rooms');
  assert.equal(said.suggest, undefined);
  b.say('/logo a frog');
  await b.next(isMsg((m) => m.private && /Unknown command \/logo/.test(m.text)));
  b.send({ t: 'key' });
  b.send({ t: 'propose', group: 'coin', values: { name: 'Moon Cats', ticker: 'MCAT' } });
  await sleep(150);
  assert.ok(!a.inbox.some((d) => d.t === 'keys' || (d.t === 'msg' && d.msg.kind === 'offer')), 'launch actions do nothing here');

  const stats = await (await fetch(`${base()}/api/stats`)).json();
  assert.deepEqual(stats.here, { launch: 1, duel: 2 });
  const old = await fetch(`${base()}/talk`, { redirect: 'manual' });
  assert.equal(old.status, 302);
  assert.equal(old.headers.get('location'), '/duel');
  b.send({ t: 'skip' });
  assert.equal((await a.next((d) => d.t === 'ended')).reason, 'skipped');
  for (const c of [launcher, a, b]) c.ws.close();
});

test('a staked coin flip: stakes into escrow, sealed seeds, the winner paid on-chain', async () => {
  const { a, b, seatA, seatB } = await pair('duel');
  await a.next(isMsg((m) => m.kind === 'welcome'));
  const { config } = a.inbox.find((d) => d.t === 'config');
  assert.deepEqual(config.platform, { wallet: PLATFORM, bps: 100 });
  assert.equal(config.chain.local, true);
  assert.deepEqual(config.duel.stakes, [0, 0.01, 0.05, 0.1, 0.25, 0.5, 1]);

  a.send({ t: 'challenge', game: 'flip', stake: 2, call: 'heads' });
  await a.next(isMsg((m) => m.private && /most you can stake is 1 SOL/.test(m.text)));
  a.send({ t: 'challenge', game: 'flip', stake: 0.07 });
  await a.next(isMsg((m) => m.private && /Pick a stake/.test(m.text)));

  a.send({ t: 'challenge', game: 'flip', stake: 0.1, call: 'tails' });
  const ch = (await b.next(isMsg((m) => m.kind === 'challenge'))).msg;
  assert.deepEqual([ch.game, ch.stake, ch.call, ch.from], ['flip', 0.1, 'tails', seatA]);
  a.send({ t: 'accept', msgId: ch.id });
  await a.next(isMsg((m) => m.private && /other player has to accept/.test(m.text)));

  b.send({ t: 'accept', msgId: ch.id });
  const round = (await a.next(isMsg((m) => m.kind === 'round'))).msg;
  assert.equal(round.status, 'funding', 'a staked round waits for both stakes');
  assert.match(round.commit, /^[0-9a-f]{64}$/);
  assert.equal(round.fair, null, 'the server seed stays hidden until the end');
  assert.deepEqual(round.escrow.deposits, { A: 'none', B: 'none' });
  b.send({ t: 'challenge', game: 'dice', stake: 0 });
  await b.next(isMsg((m) => m.private && /Finish this round/.test(m.text)));
  // Nothing can be played before the stakes are in.
  a.send({ t: 'seal', msgId: round.id, hash: sha(hex()) });

  await stakeIn(a, round);
  await stakeIn(b, round);
  const ready = (await a.next(update(round.id, (m) => m.status === 'ready'))).msg;
  assert.deepEqual(ready.escrow.deposits, { A: 'confirmed', B: 'confirmed' });
  assert.deepEqual(ready.sealed, { A: null, B: null });
  assert.equal(await balance(round.escrow.address), 0.2 * SOL);

  // Each seed is sealed before either is shown.
  const seeds = { [seatA]: hex(32), [seatB]: hex(32) };
  a.send({ t: 'seal', msgId: round.id, hash: sha(seeds[seatA]) });
  const half = (await b.next(update(round.id, (m) => m.ready[seatA]))).msg;
  assert.deepEqual(half.ready, { [seatA]: true, [seatB]: false });
  assert.ok(!JSON.stringify(half).includes(seeds[seatA]), 'the seed itself is not shown');
  b.send({ t: 'seal', msgId: round.id, hash: sha(seeds[seatB]) });
  await a.next(update(round.id, (m) => m.status === 'reveal'));
  b.send({ t: 'reveal', msgId: round.id, seed: hex(32) });
  await b.next(isMsg((m) => m.private && /doesn't match/.test(m.text)));
  a.send({ t: 'reveal', msgId: round.id, seed: seeds[seatA] });
  b.send({ t: 'reveal', msgId: round.id, seed: seeds[seatB] });
  const done = (await a.next(update(round.id, (m) => m.status === 'done'))).msg;

  // Anyone can redo the maths: the seeds match their seals and the commit, and the result follows.
  assert.equal(sha(done.fair.serverSeed), round.commit);
  assert.deepEqual(done.fair.seeds, seeds);
  for (const seat of ['A', 'B']) assert.equal(sha(done.fair.seeds[seat]), done.sealed[seat]);
  const again = luck('flip', done.fair.serverSeed, done.fair.seeds, 'tails', seatA);
  assert.equal(done.result.face, again.face);
  assert.equal(done.result.winner, again.winner);
  assert.equal(done.result.winner, done.result.face === 'tails' ? seatA : seatB);

  const state = await a.next((d) => d.t === 'duel' && d.played === 1);
  const w = done.result.winner;
  const l = w === 'A' ? 'B' : 'A';
  // The winner gets the 0.2 SOL pot minus the 1% platform fee.
  assert.deepEqual([done.result.pot, done.result.fee, done.result.payout], [0.2, 0.002, 0.198]);
  assert.equal(state.score[w], 1);
  assert.equal(state.net[w], 0.098);
  assert.equal(state.net[l], -0.1);
  assert.equal(state.active, null);

  // And it is paid on-chain, out of the escrow, to the lamport.
  const paid = (await a.next(update(round.id, (m) => m.escrow.settlement?.status === 'paid'))).msg;
  const wallets = { [seatA]: a.session.address, [seatB]: b.session.address };
  assert.deepEqual(paid.escrow.settlement.transfers.map((t) => [t.to, t.lamports]), [[wallets[w], 198_000_000], [PLATFORM, 2_000_000]]);
  assert.match(paid.escrow.settlement.signature, /^[1-9A-HJ-NP-Za-km-z]{80,90}$/);
  assert.equal(await balance(round.escrow.address), 0);
  assert.equal(await balance(wallets[w]), 10 * SOL - 0.1 * SOL - DEPOSIT_FEE + 198_000_000);
  assert.equal(await balance(wallets[l]), 10 * SOL - 0.1 * SOL - DEPOSIT_FEE);
  a.ws.close();
  b.ws.close();
});

test('a stake comes back when the other player leaves or never pays in', async () => {
  const { a, b, seatA } = await pair('duel');
  a.send({ t: 'challenge', game: 'dice', stake: 0.05 });
  const ch = (await b.next(isMsg((m) => m.kind === 'challenge'))).msg;
  b.send({ t: 'accept', msgId: ch.id });
  const round = (await a.next(isMsg((m) => m.kind === 'round'))).msg;
  await stakeIn(a, round);
  await a.next(update(round.id, (m) => m.escrow.deposits[seatA] === 'confirmed'));
  const before = await balance(a.session.address);
  assert.equal(await balance(round.escrow.address), 0.05 * SOL);

  // B skips before paying in: the round is off and A's stake goes back by itself.
  b.send({ t: 'skip' });
  const ended = await a.next((d) => d.t === 'ended');
  assert.deepEqual(ended.money, { kind: 'back', sol: 0.05 }, 'A is told the stake is on its way back');
  await until(async () => (await balance(round.escrow.address)) === 0);
  assert.equal(await balance(a.session.address), before + 0.05 * SOL, 'the whole stake, the gas wallet pays the fee');
  a.ws.close();
  b.ws.close();
});

// ---------- Leaving or stalling a staked round ----------
// Nobody can know a result before both reveals are in, so leaving or holding
// back can't dodge a loss: the round is called off and both stakes go back.
// Once a result is in, the winner is paid whoever is still there.

// Two players, a staked round, both stakes in escrow, nobody has played yet.
// Every raw message each one gets is kept, to check nothing leaks early.
async function stakedRound(game = 'flip', stake = 0.1) {
  const { a, b, seatA, seatB } = await pair('duel');
  for (const p of [a, b]) {
    p.raw = [];
    p.ws.on('message', (m) => p.raw.push(String(m)));
  }
  a.send({ t: 'challenge', game, stake, ...(game === 'flip' && { call: 'heads' }) });
  const ch = (await b.next(isMsg((m) => m.kind === 'challenge'))).msg;
  b.send({ t: 'accept', msgId: ch.id });
  const round = (await a.next(isMsg((m) => m.kind === 'round'))).msg;
  await stakeIn(a, round);
  await stakeIn(b, round);
  await a.next(update(round.id, (m) => m.status === 'ready'), 5000);
  const wallets = { [seatA]: a.session.address, [seatB]: b.session.address };
  const before = { [seatA]: await balance(wallets[seatA]), [seatB]: await balance(wallets[seatB]) };
  return { a, b, seatA, seatB, round, id: round.id, wallets, before, stake };
}
async function bothSeal(s, seeds) {
  s.a.send({ t: 'seal', msgId: s.id, hash: sha(seeds[s.seatA]) });
  s.b.send({ t: 'seal', msgId: s.id, hash: sha(seeds[s.seatB]) });
  await s.a.next(update(s.id, (m) => m.status === 'reveal'));
  await s.b.next(update(s.id, (m) => m.status === 'reveal'));
}
// The escrow is emptied and each player is up by what they should be.
async function settled(s, gains) {
  await until(async () => (await balance(s.round.escrow.address)) === 0, 10_000);
  for (const seat of ['A', 'B']) assert.equal((await balance(s.wallets[seat])) - s.before[seat], gains[seat], `seat ${seat}`);
}
const bothBack = (s) => ({ A: s.stake * SOL, B: s.stake * SOL });

test('leaving after both stakes are in, before anyone plays: both go back, and the one who stays is told', async () => {
  const s = await stakedRound();
  s.b.ws.close();
  const ended = await s.a.next((d) => d.t === 'ended');
  assert.equal(ended.reason, 'left');
  assert.deepEqual(ended.money, { kind: 'back', sol: 0.1 });
  await settled(s, bothBack(s));
  s.a.ws.close();
});

test('one player pressed Flip, the other skips: both stakes go back', async () => {
  const s = await stakedRound();
  s.a.send({ t: 'seal', msgId: s.id, hash: sha(hex(32)) });
  await s.b.next(update(s.id, (m) => m.ready[s.seatA]));
  s.b.send({ t: 'skip' });
  const ended = await s.a.next((d) => d.t === 'ended');
  assert.deepEqual([ended.reason, ended.money], ['skipped', { kind: 'back', sol: 0.1 }]);
  await settled(s, bothBack(s));
  s.a.ws.close();
  s.b.ws.close(); // a skipper goes back in the queue
});

test('both sealed, one revealed, the other leaves: called off, both stakes back, and no seed was shown early', async () => {
  const s = await stakedRound();
  const seeds = { [s.seatA]: hex(32), [s.seatB]: hex(32) };
  await bothSeal(s, seeds);
  s.a.send({ t: 'reveal', msgId: s.id, seed: seeds[s.seatA] });
  await sleep(200);
  assert.ok(!s.b.raw.join('').includes(seeds[s.seatA]), 'a revealed seed is not passed on before both are in');
  s.b.ws.close();
  const off = (await s.a.next(update(s.id, (m) => m.status === 'expired'))).msg;
  assert.equal(off.reason, 'left');
  assert.equal(off.result, null, 'nobody wins a round that was called off');
  assert.deepEqual((await s.a.next((d) => d.t === 'ended')).money, { kind: 'back', sol: 0.1 });
  await settled(s, bothBack(s));
  s.a.ws.close();
});

test('both sealed, nobody revealed yet, one leaves: called off, both stakes back', async () => {
  const s = await stakedRound('dice', 0.05);
  await bothSeal(s, { [s.seatA]: hex(32), [s.seatB]: hex(32) });
  s.a.ws.close();
  assert.equal((await s.b.next(update(s.id, (m) => m.status === 'expired'))).msg.reason, 'left');
  await settled(s, bothBack(s));
  s.b.ws.close();
});

test('a seed that never comes in (a paused page, a dropped line) calls the round off after 15 s', async () => {
  const s = await stakedRound();
  const seeds = { [s.seatA]: hex(32), [s.seatB]: hex(32) };
  await bothSeal(s, seeds);
  s.a.send({ t: 'reveal', msgId: s.id, seed: seeds[s.seatA] });
  const off = (await s.a.next(update(s.id, (m) => m.status === 'expired'), 20_000)).msg;
  assert.equal(off.reason, 'unrevealed');
  assert.equal(off.result, null);
  await s.a.next(update(s.id, (m) => m.escrow.settlement?.status === 'paid'), 10_000);
  await settled(s, bothBack(s));
  // The room goes on: the next round can start.
  const state = await s.b.next((d) => d.t === 'duel' && d.active === null);
  assert.equal(state.played, 0);
  s.a.ws.close();
  s.b.ws.close();
});

test('the result is in and the loser leaves at once: the winner is still paid', async () => {
  const s = await stakedRound();
  const seeds = { [s.seatA]: hex(32), [s.seatB]: hex(32) };
  await bothSeal(s, seeds);
  s.a.send({ t: 'reveal', msgId: s.id, seed: seeds[s.seatA] });
  s.b.send({ t: 'reveal', msgId: s.id, seed: seeds[s.seatB] });
  const done = (await s.a.next(update(s.id, (m) => m.status === 'done'))).msg;
  const w = done.result.winner;
  const [winner, loser] = w === s.seatA ? [s.a, s.b] : [s.b, s.a];
  loser.ws.close();
  const ended = await winner.next((d) => d.t === 'ended');
  // Told the win is on its way, unless it was already paid by then.
  if (ended.money) assert.deepEqual(ended.money, { kind: 'win', sol: 0.198 });
  await settled(s, { [w]: 198_000_000, [w === 'A' ? 'B' : 'A']: 0 });
  winner.ws.close();
});

test('rock paper scissors: a throw is never shown before both are revealed, and leaving calls the round off', async () => {
  const s = await stakedRound('rps');
  const salts = { [s.seatA]: hex(16), [s.seatB]: hex(16) };
  s.a.send({ t: 'seal', msgId: s.id, hash: sha(`rock:${salts[s.seatA]}`) });
  s.b.send({ t: 'seal', msgId: s.id, hash: sha(`paper:${salts[s.seatB]}`) });
  await s.b.next(update(s.id, (m) => m.status === 'reveal'));
  s.a.send({ t: 'reveal', msgId: s.id, move: 'rock', salt: salts[s.seatA] });
  await sleep(200);
  const seen = s.b.raw.join('');
  assert.ok(!seen.includes(salts[s.seatA]) && !seen.includes('"rock"'), "B can't see A's throw");
  s.b.ws.close();
  assert.equal((await s.a.next(update(s.id, (m) => m.status === 'expired'))).msg.reason, 'left');
  await settled(s, bothBack(s));
  s.a.ws.close();
});

test('rock paper scissors seals both throws before showing them', async () => {
  const { a, b, seatA, seatB } = await pair('duel');
  // Typed challenges work too, and a counter-offer replaces the open one.
  a.say('/dice 0.05');
  const first = (await b.next(isMsg((m) => m.kind === 'challenge'))).msg;
  b.say('/rps free');
  await a.next(update(first.id, (m) => m.status === 'replaced'));
  const ch = (await a.next(isMsg((m) => m.kind === 'challenge' && m.game === 'rps'))).msg;
  assert.equal(ch.stake, 0);
  a.send({ t: 'accept', msgId: ch.id });
  const round = (await b.next(isMsg((m) => m.kind === 'round'))).msg;

  const throws = { [seatA]: { move: 'rock', salt: hex() }, [seatB]: { move: 'scissors', salt: hex() } };
  a.send({ t: 'seal', msgId: round.id, hash: sha(`rock:${throws[seatA].salt}`) });
  const sealed = (await b.next(update(round.id))).msg;
  assert.equal(sealed.sealed[seatA].length, 64);
  assert.ok(!JSON.stringify(sealed).includes('rock'), 'the move itself is not shown');
  b.send({ t: 'seal', msgId: round.id, hash: sha(`scissors:${throws[seatB].salt}`) });
  await a.next(update(round.id, (m) => m.status === 'reveal'));

  // A reveal that doesn't match the sealed throw is refused.
  b.send({ t: 'reveal', msgId: round.id, move: 'paper', salt: throws[seatB].salt });
  await b.next(isMsg((m) => m.private && /doesn't match/.test(m.text)));
  a.send({ t: 'reveal', msgId: round.id, ...throws[seatA] });
  b.send({ t: 'reveal', msgId: round.id, ...throws[seatB] });
  const done = (await a.next(update(round.id, (m) => m.status === 'done'))).msg;
  assert.deepEqual(done.result.moves, { [seatA]: 'rock', [seatB]: 'scissors' });
  assert.equal(done.result.winner, seatA);
  const state = await b.next((d) => d.t === 'duel' && d.played === 1);
  assert.equal(state.net[seatA], 0, 'free rounds move no stake');
  assert.equal(state.score[seatA], 1);
  a.ws.close();
  b.ws.close();
});
