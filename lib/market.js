// Live market data for launched coins.
//
// Price, market cap, liquidity, holders and trade stats come from Jupiter's
// token API (it indexes pump.fun coins within seconds of their first trade).
// Bonding curve progress comes straight from the coin's bonding curve
// account on Solana. Lookups are batched (up to 100 coins per request) and
// cached, so many viewers of one coin cost one lookup every few seconds.

import {
  getAccounts, bondingCurvePda, globalPda, decodeBondingCurve, decodeGlobalInitialRealTokenReserves,
} from './solana.js';
import { PAIRS } from './rules.js';

const JUPITER_URL = process.env.JUPITER_TOKENS_URL || 'https://lite-api.jup.ag/tokens/v2/search';
export const MARKET_REFRESH_MS = 5000;
const HISTORY_POINTS = 360; // market cap samples kept per coin, for the chart
const BATCH = 100;

// Global.initialRealTokenReserves (793.1M tokens): what a curve sells before
// it migrates. Read from chain once an hour.
let initialRealTokenReserves = 793_100_000_000_000n;
let globalReadAt = 0;

const cache = new Map(); // mint -> { data, at, history, done }
const pending = new Set();
const inflight = new Set();
let running = null;
let pauseUntil = 0;

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function stats(s) {
  if (!s) return null;
  const buyVolume = num(s.buyVolume) ?? 0;
  const sellVolume = num(s.sellVolume) ?? 0;
  return {
    change: num(s.priceChange),
    volume: buyVolume + sellVolume,
    buyVolume,
    sellVolume,
    buys: num(s.numBuys) ?? 0,
    sells: num(s.numSells) ?? 0,
    traders: num(s.numTraders),
  };
}

function curveInfo(curve) {
  if (!curve) return null;
  const sold = initialRealTokenReserves - curve.realTokenReserves;
  const progress = curve.complete ? 1 : Math.min(1, Math.max(0, Number(sold) / Number(initialRealTokenReserves)));
  const pair = PAIRS.find((p) => p.mint === curve.quoteMint);
  return {
    progress,
    complete: curve.complete,
    quote: pair?.label ?? null,
    quoteInCurve: pair ? Number(curve.realQuoteReserves) / 10 ** pair.decimals : null,
    mayhem: curve.isMayhemMode,
  };
}

function build(mint, token, curve, prev) {
  const graduated = !!token?.graduatedPool || !!curve?.complete;
  return {
    mint,
    found: !!(token || curve),
    price: num(token?.usdPrice),
    mcap: num(token?.mcap),
    fdv: num(token?.fdv),
    liquidity: num(token?.liquidity),
    holders: num(token?.holderCount),
    stats: token
      ? { '5m': stats(token.stats5m), '1h': stats(token.stats1h), '6h': stats(token.stats6h), '24h': stats(token.stats24h) }
      : null,
    topHolders: num(token?.audit?.topHoldersPercentage),
    mintAuthorityOff: token?.audit?.mintAuthorityDisabled ?? null,
    freezeAuthorityOff: token?.audit?.freezeAuthorityDisabled ?? null,
    // A finished curve stops being read; keep the last reading.
    curve: curveInfo(curve) ?? prev?.curve ?? null,
    graduated,
    pool: token?.graduatedPool ?? null,
    graduatedAt: token?.graduatedAt ?? null,
    firstTradeAt: token?.firstPool?.createdAt ?? null,
    updatedAt: Date.now(),
  };
}

async function fetchJupiter(mints) {
  const res = await fetch(`${JUPITER_URL}?query=${mints.join(',')}`, { signal: AbortSignal.timeout(8000) });
  if (res.status === 429) throw Object.assign(new Error('Jupiter rate limit'), { pause: 15_000 });
  if (!res.ok) throw new Error(`Jupiter ${res.status}`);
  const list = await res.json();
  return new Map((Array.isArray(list) ? list : []).filter((t) => mints.includes(t?.id)).map((t) => [t.id, t]));
}

async function fetchCurves(mints) {
  const readGlobal = Date.now() - globalReadAt > 3600_000;
  // Curves that already migrated never change again.
  const live = mints.filter((m) => !cache.get(m)?.done);
  const addresses = [...(readGlobal ? [globalPda()] : []), ...live.map(bondingCurvePda)];
  if (!addresses.length) return new Map();
  const accounts = await getAccounts(addresses);
  if (readGlobal) {
    const value = decodeGlobalInitialRealTokenReserves(accounts.shift()?.data);
    if (value) initialRealTokenReserves = value;
    globalReadAt = Date.now();
  }
  return new Map(live.map((m, i) => [m, decodeBondingCurve(accounts[i]?.data)]));
}

async function refreshBatch(mints) {
  const [tokens, curves] = await Promise.allSettled([fetchJupiter(mints), fetchCurves(mints)]);
  for (const r of [tokens, curves]) {
    if (r.status === 'rejected') {
      if (r.reason?.pause) pauseUntil = Date.now() + r.reason.pause;
      console.error('market:', r.reason?.message ?? r.reason);
    }
  }
  const now = Date.now();
  for (const mint of mints) {
    const entry = cache.get(mint) ?? { history: [] };
    const token = tokens.status === 'fulfilled' ? tokens.value.get(mint) : undefined;
    const curve = curves.status === 'fulfilled' ? curves.value.get(mint) : undefined;
    // A failed source keeps its last reading instead of blanking the panel.
    if (tokens.status === 'rejected' && curves.status === 'rejected' && entry.data) {
      entry.at = now;
      cache.set(mint, entry);
      continue;
    }
    const data = build(mint, token, curve ?? null, entry.data);
    if (data.mcap !== null) {
      entry.history.push([now, data.mcap]);
      if (entry.history.length > HISTORY_POINTS) entry.history.shift();
    }
    entry.data = data;
    entry.at = now;
    entry.done = !!data.curve?.complete;
    cache.set(mint, entry);
  }
}

const isStale = (mint, maxAge) => {
  const e = cache.get(mint);
  return !e || Date.now() - e.at >= maxAge;
};

// Refreshes whatever is older than maxAge, in batches, one batch at a time.
// Resolves once every coin asked for has been read (or the read failed).
export async function ensure(mints, maxAge = MARKET_REFRESH_MS - 500) {
  for (const m of mints) if (!inflight.has(m) && isStale(m, maxAge)) pending.add(m);
  while (pending.size || (running && mints.some((m) => inflight.has(m)))) {
    if (running) {
      await running;
      continue;
    }
    if (Date.now() < pauseUntil) {
      pending.clear();
      return;
    }
    const batch = [...pending].slice(0, BATCH);
    for (const m of batch) {
      pending.delete(m);
      inflight.add(m);
    }
    running = refreshBatch(batch)
      .catch((err) => console.error('market:', err))
      .finally(() => {
        for (const m of batch) inflight.delete(m);
        running = null;
      });
    await running;
  }
}

// The last reading, with the market cap samples taken so far.
export function peek(mint, { history = false } = {}) {
  const e = cache.get(mint);
  if (!e?.data) return null;
  return history ? { ...e.data, history: e.history } : e.data;
}
