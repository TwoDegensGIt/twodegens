// Fills the feed by playing real launch rooms: two fresh wallets sign in,
// get matched, tick the same choices for every field and turn both keys. Every coin goes
// through the same rules as a real pair of devs.
//
//   npm start            (in one terminal)
//   npm run seed         (in another)
//
// Launches are saved in the database (data/twodegens.db). Delete it to start empty.

import WebSocket from 'ws';
import { signIn } from './signin.js';

const HTTP = process.env.SEED_URL || 'http://localhost:3000';
const WS = `${HTTP.replace(/^http/, 'ws')}/ws`;

const COINS = [
  { name: 'Moon Cats', ticker: 'MCAT', logo: 'a cat astronaut on the moon', pair: 'SOL', buy: 1, fees: 'split', bio: 'Cats that went to the moon and never came back.', x: '@mooncats', banner: 'cats floating in space' },
  { name: 'Frog Senate', ticker: 'FROGS', logo: 'a frog in a suit', pair: 'NVDAx', buy: 0.6, fees: 'holders', bio: 'The swamp votes. Every fee goes back to holders.', x: '@frogsenate', tg: 't.me/frogsenate' },
  { name: 'Ocean Pals', ticker: 'OPAL', logo: 'a happy dolphin in the ocean', pair: 'USDC', buy: 0.4, fees: 'The Ocean Cleanup', bio: 'Every trade cleans a little more ocean.', web: 'oceanpals.fun' },
  { name: 'Tesla Dog', ticker: 'TDOG', logo: 'a dog riding a rocket', pair: 'TSLAx', buy: 1, fees: 'split', mayhem: true },
  { name: 'Paws for Good', ticker: 'PAWS', logo: 'a puppy with a heart', pair: 'SOL', buy: 0.2, fees: 'Best Friends Animal Society', bio: 'Fees go to no-kill animal shelters.', x: '@pawsforgood' },
  { name: 'Byte Bandit', ticker: 'BYTE', logo: 'a robot thief with a mask', pair: 'wBTC', buy: 0.8, fees: 'split', tg: 't.me/bytebandit' },
  { name: 'Golden Goose', ticker: 'GOOSE', logo: 'a golden goose with a crown', pair: 'SPYx', buy: 0.5, fees: "St. Jude Children's Research Hospital", bio: 'A goose that lays gold for kids.', banner: 'golden eggs on a field' },
  { name: 'Pixel Penguin', ticker: 'PENG', logo: 'a penguin made of pixels on ice', pair: 'SOL', buy: 0.9, fees: 'split', x: '@pixelpenguin', web: 'pixelpenguin.xyz', tg: 't.me/pixelpenguin' },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function client() {
  const session = await signIn(HTTP);
  const ws = new WebSocket(WS);
  const inbox = [];
  const waiters = [];
  const c = {
    session,
    ws,
    inbox,
    you: null,
    send: (d) => ws.send(JSON.stringify(d)),
    next(pred, ms = 5000) {
      const found = inbox.find(pred);
      if (found) {
        inbox.splice(inbox.indexOf(found), 1);
        return Promise.resolve(found);
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timed out')), ms);
        waiters.push({ pred, resolve: (d) => { clearTimeout(timer); resolve(d); } });
      });
    },
  };
  ws.on('message', (raw) => {
    const d = JSON.parse(raw);
    const w = waiters.find((x) => x.pred(d));
    if (w) {
      waiters.splice(waiters.indexOf(w), 1);
      w.resolve(d);
    } else {
      inbox.push(d);
    }
  });
  await new Promise((r) => ws.once('open', r));
  c.send({ t: 'auth', token: session.token });
  await c.next((d) => d.t === 'authed');
  return c;
}

// Dev a puts something up (it comes with a's tick), then dev b ticks the
// same thing, which locks it.
async function agree(a, b, field, put) {
  b.inbox.length = 0;
  put();
  const p = await b.next((d) => d.t === 'picks' && d.picks[field]?.[a.you] && d.picks[field][a.you].key !== d.locked[field]);
  const want = p.picks[field][a.you];
  b.send({ t: 'pick', msgId: want.msg, index: want.i });
  await b.next((d) => d.t === 'picks' && d.locked[field] === want.key);
  await sleep(150);
}

const say = (c, text) => () => c.send({ t: 'msg', text, replyTo: null });

// Draw a set of logos (or banners) and pick one of them.
async function draw(c, asset, idea) {
  c.inbox.length = 0;
  c.send({ t: 'msg', text: `/${asset} ${idea}`, replyTo: null });
  const set = await c.next((d) => d.t === 'msg' && d.msg.kind === 'image' && (d.msg.asset ?? 'logo') === asset, 8000);
  return () => c.send({ t: 'pick', msgId: set.msg.id, index: Math.floor(Math.random() * set.msg.images.length) });
}

async function play(coin) {
  const a = await client();
  a.send({ t: 'find' });
  await a.next((d) => d.t === 'searching');
  const b = await client();
  b.send({ t: 'find' });
  const [ma, mb] = await Promise.all([a.next((d) => d.t === 'matched'), b.next((d) => d.t === 'matched')]);
  a.you = ma.you;
  b.you = mb.you;

  b.send({ t: 'msg', text: 'gm, what are we launching?', replyTo: null });
  await sleep(300);
  await agree(a, b, 'name', say(a, `/coin ${coin.name} $${coin.ticker}`));
  if (coin.bio) await agree(b, a, 'description', say(b, `/bio ${coin.bio}`));
  await agree(b, a, 'logo', await draw(b, 'logo', coin.logo));
  if (coin.banner) await agree(a, b, 'banner', await draw(a, 'banner', coin.banner));
  if (coin.web) await agree(a, b, 'website', say(a, `/website ${coin.web}`));
  if (coin.x) await agree(b, a, 'twitter', say(b, `/x ${coin.x}`));
  if (coin.tg) await agree(a, b, 'telegram', say(a, `/telegram ${coin.tg}`));

  const change = { pair: coin.pair, buy: coin.buy, fees: coin.fees, mayhem: coin.mayhem ? 'on' : 'off' };
  await agree(b, a, 'pair', () => b.send({ t: 'settings', change }));

  a.send({ t: 'key' });
  await sleep(400);
  b.send({ t: 'key' });
  const { launch } = await a.next((d) => d.t === 'launched');
  // Seeded chats are closed by both sides so they don't sit open forever.
  await sleep(300);
  a.send({ t: 'close' });
  await sleep(200);
  b.send({ t: 'close' });
  await sleep(300);
  a.ws.close();
  b.ws.close();
  return launch;
}

for (const coin of COINS) {
  try {
    const l = await play(coin);
    console.log(`launched $${l.ticker}  ${l.pairLabel}  ${l.buyLabel}  ${l.feesLabel}`);
  } catch (err) {
    console.log(`$${coin.ticker} failed: ${err.message}`);
  }
  await sleep(1200);
}
process.exit(0);
