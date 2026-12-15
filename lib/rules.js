// The launch rules for TwoDegens. The server enforces all of this; the
// browser only displays what the server sends it.
//
// The fields mirror what a pump.fun launch takes: the SDK's createV2
// instruction (name, symbol, metadata uri, quote mint, mayhem mode, holder
// rewards) plus the metadata pump.fun stores behind the uri (description,
// image, banner, website, X, Telegram).

import { CHARITIES, CAUSES, findCharity } from './charities.js';

export { CHARITIES, CAUSES };

// How long two devs have to agree on everything and turn their keys.
export const ROOM_MINUTES = Number(process.env.ROOM_MINUTES || 10);

// Both keys must be turned within this window. On mainnet this matches a
// Solana blockhash lifetime: both devs sign the same launch transaction.
export const KEY_WINDOW_SECONDS = 60;

// Drawings each dev gets per room. Every drawing gives a few options to
// pick from, so a dev sees 12 logos and 4 banners at most.
export const LOGOS_PER_DEV = 3;
export const LOGO_OPTIONS = 4;
export const BANNERS_PER_DEV = 2;
export const BANNER_OPTIONS = 2;

// Dev buy: at most 1 SOL in total, always paid half by each dev,
// so neither of them can hold a big share of the supply.
export const MAX_DEV_BUY_SOL = 1;

// pump.fun "Custom Pairs" (live since Sept 2026) lets a coin trade against
// more than SOL. Keep this list in sync with what pump.fun offers today.
// mint is the quote mint passed to create_v2; decimals turn the curve's raw
// reserves into amounts. wBTC is Portal's (3NZ9...), the one live pump.fun
// curves are quoted in. Logos are the token icons from Jupiter's verified list.
// Pairs a coin can launch with today. A token pair needs the dev buy paid
// in that token, which each dev would have to hold (lib/launch.js).
export const LAUNCHABLE_PAIRS = ['SOL'];

export const PAIRS = [
  { id: 'SOL', label: 'SOL', name: 'Solana', group: 'Crypto', mint: 'So11111111111111111111111111111111111111112', decimals: 9 },
  { id: 'USDC', label: 'USDC', name: 'USD Coin', group: 'Crypto', mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', decimals: 6 },
  { id: 'WBTC', label: 'wBTC', name: 'Wrapped Bitcoin', group: 'Crypto', mint: '3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh', decimals: 8 },
  { id: 'WETH', label: 'wETH', name: 'Wrapped Ether', group: 'Crypto', mint: '7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs', decimals: 8 },
  { id: 'NVDAX', label: 'NVDAx', name: 'NVIDIA xStock', group: 'Stocks', mint: 'Xsc9qvGR1efVDFGLrVsmkzv3qi45LTBjeUKSPmx9qEh', decimals: 8 },
  { id: 'TSLAX', label: 'TSLAx', name: 'Tesla xStock', group: 'Stocks', mint: 'XsDoVfqeBukxuZHWhdvWHBhgEHjGNst4MLodqsJHzoB', decimals: 8 },
  { id: 'AAPLX', label: 'AAPLx', name: 'Apple xStock', group: 'Stocks', mint: 'XsbEhLAtcf6HdfpFZ5xEMdqW8nfAvcsP5bdudRLJzJp', decimals: 8 },
  { id: 'SPYX', label: 'SPYx', name: 'S&P 500 xStock', group: 'Stocks', mint: 'XsoCS1TfEyfFhfvj8EtZ528L3CaKBDBRqRapnBbDF2W', decimals: 8 },
].map((p) => ({ ...p, logo: `/logos/pairs/${p.id.toLowerCase()}.png`, soon: !LAUNCHABLE_PAIRS.includes(p.id) }));

// Every decision the two devs can agree on, in the order the panel lists them.
// Optional fields launch empty (mayhem mode launches off) if nobody proposes them.
// Nothing is voted on: a field locks when both devs pick the same value.
export const FIELDS = {
  name: { label: 'Name', required: true },
  ticker: { label: 'Ticker', required: true },
  description: { label: 'Description', required: false },
  logo: { label: 'Logo', required: true },
  banner: { label: 'Banner', required: false },
  website: { label: 'Website', required: false },
  twitter: { label: 'X', required: false },
  telegram: { label: 'Telegram', required: false },
  pair: { label: 'Pair', required: true },
  buy: { label: 'Dev buy', required: true },
  fees: { label: 'Fees', required: true },
  mayhem: { label: 'Mayhem mode', required: false },
};

// Words a name, ticker or description may not contain. Extend before launch:
// slurs, real people's names, brand names people impersonate.
const BLOCKED = ['seed phrase', 'airdrop claim', 'official'];

const URL_RE = /(https?:\/\/|www\.)\S+|\b[\w-]+\.(com|io|xyz|fun|app|net|org|gg|me|so|co)\b/i;
const ADDRESS_RE = /\b[1-9A-HJ-NP-Za-km-z]{32,44}\b/;

// Chat messages with links or wallet addresses get a scam warning.
export function looksRisky(text) {
  return URL_RE.test(text) || ADDRESS_RE.test(text);
}

function blocked(text) {
  const lower = text.toLowerCase();
  return BLOCKED.find((w) => lower.includes(w));
}

const fail = (error) => ({ ok: false, error });

// Parse something a dev typed as a link: "moon.cat" -> https://moon.cat/
function parseUrl(text) {
  const raw = String(text || '').trim();
  if (!raw || /\s/.test(raw) || raw.length > 200) return null;
  try {
    const url = new URL(/^[a-z]+:\/\//i.test(raw) ? raw : `https://${raw}`);
    if (!['https:', 'http:'].includes(url.protocol)) return null;
    if (url.username || url.password || !url.hostname.includes('.')) return null;
    return url;
  } catch {
    return null;
  }
}

const X_HOSTS = ['x.com', 'www.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com', 'mobile.x.com'];
const TG_HOSTS = ['t.me', 'www.t.me', 'telegram.me', 'www.telegram.me'];

// Turn raw input into a valid value for a field, or explain why not.
export function validate(field, raw) {
  const text = typeof raw === 'string' ? raw.trim() : raw;
  switch (field) {
    case 'name': {
      if (!text) return fail('The name is empty.');
      // pump.fun counts bytes, not letters: an accent takes 2, an emoji 4.
      if (new TextEncoder().encode(text).length > 32) {
        return fail('That name is too long for pump.fun: 32 letters at most, and an accent or emoji counts as 2 to 4.');
      }
      if (URL_RE.test(text)) return fail('Names cannot contain links.');
      if (blocked(text)) return fail('That name is not allowed.');
      return { ok: true, value: text };
    }
    case 'ticker': {
      const t = String(text || '').replace(/^\$/, '').toUpperCase();
      if (!/^[A-Z0-9]{1,10}$/.test(t)) return fail('Tickers are 1-10 letters or numbers, like $MOON.');
      if (blocked(t)) return fail('That ticker is not allowed.');
      return { ok: true, value: t };
    }
    case 'description': {
      if (!text) return fail('The description is empty.');
      if (text.length > 500) return fail('Descriptions can be 500 characters at most.');
      if (URL_RE.test(text)) return fail('Put links in Website, X or Telegram, not the description.');
      if (blocked(text)) return fail('That description is not allowed.');
      return { ok: true, value: text };
    }
    case 'website': {
      const url = parseUrl(text);
      if (!url) return fail('That is not a website link. Try: /website moonfrogs.xyz');
      if (X_HOSTS.includes(url.hostname) || TG_HOSTS.includes(url.hostname)) {
        return fail('That is an X or Telegram link: use /x or /telegram for it.');
      }
      return { ok: true, value: url.href };
    }
    case 'twitter': {
      const handle = String(text || '').match(/^@?([A-Za-z0-9_]{1,15})$/);
      if (handle) return { ok: true, value: `https://x.com/${handle[1]}` };
      const url = parseUrl(text);
      if (!url || !X_HOSTS.includes(url.hostname) || url.pathname.length < 2) {
        return fail('X takes an @handle or an x.com link, like /x @moonfrogs');
      }
      return { ok: true, value: `https://x.com${url.pathname.replace(/\/$/, '')}` };
    }
    case 'telegram': {
      const handle = String(text || '').match(/^@?([A-Za-z0-9_]{5,32})$/);
      if (handle) return { ok: true, value: `https://t.me/${handle[1]}` };
      const url = parseUrl(text);
      if (!url || !TG_HOSTS.includes(url.hostname) || url.pathname.length < 2) {
        return fail('Telegram takes a t.me link or @group, like /telegram t.me/moonfrogs');
      }
      return { ok: true, value: `https://t.me${url.pathname.replace(/\/$/, '')}` };
    }
    case 'mayhem': {
      const lower = String(text ?? '').toLowerCase();
      if (/^(on|yes|true|1|enable|enabled)$/.test(lower)) return { ok: true, value: true };
      if (/^(off|no|false|0|disable|disabled)$/.test(lower)) return { ok: true, value: false };
      return fail('Mayhem mode is on or off: /mayhem on');
    }
    case 'pair': {
      const wanted = String(text || '').replace(/^\$/, '').toUpperCase();
      const pair = PAIRS.find((p) => p.id === wanted || p.label.toUpperCase() === wanted);
      if (!pair) return fail(`Pick a pair: ${PAIRS.map((p) => p.label).join(', ')}.`);
      if (pair.soon) return fail(`${pair.label} pairs are coming soon. For now, coins launch paired with SOL.`);
      return { ok: true, value: pair.id };
    }
    case 'buy': {
      if (!['number', 'string'].includes(typeof text)) return fail('Enter a SOL amount.');
      const match = String(text).match(/^((?:0|1)(?:\.\d{1,2})?|\.\d{1,2})(?:\s*sol)?$/i);
      if (!match) return fail('Enter 0 to 1 SOL with up to two decimal places.');
      const n = Number(match[1]);
      if (!Number.isFinite(n) || n < 0) return fail('The dev buy is a number of SOL, like 0.6.');
      if (n > MAX_DEV_BUY_SOL) return fail(`The dev buy is ${MAX_DEV_BUY_SOL} SOL at most, split between you.`);
      return { ok: true, value: Math.round(n * 100) / 100 };
    }
    case 'fees': {
      const lower = String(text || '').toLowerCase().trim();
      if (/^(split|50\/50|both|us|devs)$|\bsplit\b/.test(lower)) return { ok: true, value: 'split' };
      if (/^(holders?|to holders|community)$/.test(lower)) return { ok: true, value: 'holders' };
      const charity = findCharity(text);
      if (charity) return { ok: true, value: `charity:${charity.id}` };
      return fail('Fees go to "split" (50/50 to you both), "holders", or a charity. Open the charity list in the Fees box.');
    }
    default:
      return fail('Unknown decision.');
  }
}

export function charityFor(value) {
  return typeof value === 'string' && value.startsWith('charity:') ? findCharity(value) : null;
}

// Human-readable version of a field's value, for the chat and the draft panel.
export function describe(field, value) {
  switch (field) {
    case 'ticker':
      return `$${value}`;
    case 'pair':
      return PAIRS.find((p) => p.id === value)?.label ?? value;
    case 'buy':
      return value === 0
        ? 'No dev buy'
        : `${value} SOL total (${(value / 2).toFixed(2).replace(/0$/, '')} SOL each)`;
    case 'fees': {
      if (value === 'split') return 'Split 50/50 between the two devs';
      if (value === 'holders') return 'All creator fees to holders';
      const c = charityFor(value);
      return c ? `100% to charity: ${c.name}` : value;
    }
    case 'website':
    case 'twitter':
    case 'telegram':
      return String(value).replace(/^https?:\/\//, '').replace(/\/$/, '');
    case 'mayhem':
      return value ? 'On' : 'Off';
    case 'logo':
      return 'This logo';
    case 'banner':
      return 'This banner';
    default:
      return String(value);
  }
}

// Pair, dev buy, fees and mayhem are agreed together, as one settings card
// that starts with these values.
export const SETTINGS_FIELDS = ['pair', 'buy', 'fees', 'mayhem'];
export const DEFAULT_SETTINGS = { pair: 'SOL', buy: MAX_DEV_BUY_SOL, fees: 'split', mayhem: false };

export function missingFields(draft) {
  return Object.entries(FIELDS)
    .filter(([key, f]) => f.required && (draft[key] === null || draft[key] === undefined))
    .map(([key]) => key);
}

// What the browser needs to render pickers and limits.
// Logos for a launch record, looked up now so older records get them too.
export function launchLogos(l) {
  return {
    pairLogo: PAIRS.find((p) => p.id === l.pair)?.logo ?? null,
    charityLogo: charityFor(l.fees)?.logo ?? null,
  };
}

export function publicConfig(local = false) {
  return {
    roomMinutes: ROOM_MINUTES,
    keyWindowSeconds: KEY_WINDOW_SECONDS,
    logosPerDev: LOGOS_PER_DEV,
    bannersPerDev: BANNERS_PER_DEV,
    logoOptions: LOGO_OPTIONS,
    bannerOptions: BANNER_OPTIONS,
    settingsFields: SETTINGS_FIELDS,
    maxDevBuy: MAX_DEV_BUY_SOL,
    pairs: PAIRS,
    causes: CAUSES,
    charities: CHARITIES.filter(c => local || c.donateConfigId).map(({ id, name, cause, blurb, logo }) => ({ id, name, cause, blurb, logo })),
    fields: FIELDS,
  };
}
