// Logo generation.
//
// Right now this draws a placeholder logo (an SVG built from the prompt) so
// the whole flow works with no API key. To use a real image model, replace
// the body of generateLogo() with a call to your provider and return
// { src: <https or data URL>, prompt }. Run the prompt and the result through
// a moderation check there: no real people, no brand logos, no NSFW.
//
// The chat shows the SVG. pump.fun and the explorers get a PNG drawn from
// the same numbers (coinPng): pump.fun copies a coin's image into its own
// store and takes JPG, PNG, GIF or WebP, never SVG, and no server there has
// an emoji font. The emoji pictures are in lib/emoji (Noto Color Emoji).

import { readFileSync } from 'node:fs';
import { decodePng } from './png.js';
import { createSurface, hsl, radial, mix, fill, circle, ring, polygon, picture, toPng } from './raster.js';

const KEYWORDS = [
  [/cat|kitty|meow/, '🐱'], [/dog|doge|pup|shib|inu/, '🐶'], [/frog|pepe/, '🐸'],
  [/moon|lunar/, '🌙'], [/rocket|launch|space/, '🚀'], [/fire|burn|hot/, '🔥'],
  [/money|cash|rich|dollar/, '💰'], [/diamond|gem/, '💎'], [/king|crown|royal/, '👑'],
  [/ape|monkey/, '🦍'], [/bear/, '🐻'], [/bull/, '🐂'], [/pig|hog/, '🐷'],
  [/penguin/, '🐧'], [/fish|whale|ocean|sea/, '🐋'], [/duck/, '🦆'], [/robot|ai|bot/, '🤖'],
  [/ghost|spooky/, '👻'], [/alien|ufo/, '👽'], [/skull|dead/, '💀'], [/pizza/, '🍕'],
  [/banana/, '🍌'], [/coffee/, '☕'], [/beer/, '🍺'], [/brain|smart|big brain/, '🧠'],
  [/key|keys/, '🔑'], [/two|duo|pair|couple/, '👯'], [/sun/, '☀️'], [/star/, '⭐'],
  [/heart|love/, '💖'], [/clown|honk/, '🤡'], [/goblin|troll/, '👺'], [/hamster/, '🐹'],
  [/unicorn/, '🦄'], [/dragon/, '🐉'], [/snail|slow/, '🐌'], [/chicken|chick/, '🐔'],
];
const FALLBACK = ['🪙', '🎲', '🧃', '🛸', '🍄', '🌵', '🧿', '🎈', '🪐', '🍀'];
// Every emoji a logo can have: each needs its picture in lib/emoji.
export const EMOJI = [...new Set([...KEYWORDS.map(([, e]) => e), ...FALLBACK])];

function hash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function rng(seed) {
  let s = seed || 1;
  return () => {
    s ^= s << 13; s ^= s >>> 17; s ^= s << 5;
    return ((s >>> 0) % 10000) / 10000;
  };
}

function pickEmoji(prompt, rand) {
  const lower = prompt.toLowerCase();
  const hit = KEYWORDS.find(([re]) => re.test(lower));
  return hit ? hit[1] : FALLBACK[Math.floor(rand() * FALLBACK.length)];
}

const EMOJI_FONT = "'Segoe UI Emoji','Apple Color Emoji','Noto Color Emoji',sans-serif";
const round = (v, places) => Number(v.toFixed(places));

// The numbers behind a picture ride inside its SVG, so the PNG can be drawn
// from them later, the same picture.
const svgUrl = (svg) => `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
const specTag = (spec) => `<metadata id="twodegens">${JSON.stringify(spec).replace(/&/g, '&amp;').replace(/</g, '&lt;')}</metadata>`;

function specOf(src) {
  const m = /^data:image\/svg\+xml;base64,(.+)$/s.exec(String(src ?? ''));
  if (!m) return null;
  const tag = /<metadata id="twodegens">([^<]*)<\/metadata>/.exec(Buffer.from(m[1], 'base64').toString('utf8'));
  if (!tag) return null;
  try {
    return JSON.parse(tag[1].replace(/&lt;/g, '<').replace(/&amp;/g, '&'));
  } catch {
    return null;
  }
}

export async function generateLogo(prompt) {
  const rand = rng(hash(prompt + Math.random()));
  const hue = Math.floor(rand() * 360);
  const hue2 = (hue + 40 + Math.floor(rand() * 80)) % 360;
  const emoji = pickEmoji(prompt, rand);
  const rays = Array.from({ length: 12 }, (_, i) => round((i / 12) * Math.PI * 2 + rand() * 0.2, 4));
  const dots = Array.from({ length: 14 }, () => ({
    x: round(40 + rand() * 432, 1), y: round(40 + rand() * 432, 1), r: round(3 + rand() * 7, 1), o: round(0.15 + rand() * 0.35, 2),
  }));
  const tilt = Math.floor(rand() * 24) - 12;
  return { src: svgUrl(logoSvg({ kind: 'logo', hue, hue2, emoji, rays, dots, tilt })), prompt, placeholder: true };
}

// A ray: a thin slice from the centre out past the edge.
const ray = (a) => [[256, 256], [256 + Math.cos(a) * 300, 256 + Math.sin(a) * 300], [256 + Math.cos(a + 0.18) * 300, 256 + Math.sin(a + 0.18) * 300]];

function logoSvg(spec) {
  const { hue, hue2, emoji, rays, dots, tilt } = spec;
  const paths = rays.map((a) => {
    const [, [x1, y1], [x2, y2]] = ray(a);
    return `<path d="M256 256 L${x1.toFixed(1)} ${y1.toFixed(1)} L${x2.toFixed(1)} ${y2.toFixed(1)} Z" fill="white" opacity="0.07"/>`;
  }).join('');
  const circles = dots.map((d) => `<circle cx="${d.x}" cy="${d.y}" r="${d.r}" fill="white" opacity="${d.o}"/>`).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512">
${specTag(spec)}
<defs>
<radialGradient id="g" cx="35%" cy="30%" r="80%">
<stop offset="0%" stop-color="hsl(${hue} 85% 62%)"/>
<stop offset="100%" stop-color="hsl(${hue2} 70% 28%)"/>
</radialGradient>
<radialGradient id="b" cx="40%" cy="35%" r="70%">
<stop offset="0%" stop-color="hsl(${hue2} 90% 88%)"/>
<stop offset="100%" stop-color="hsl(${hue} 70% 55%)"/>
</radialGradient>
</defs>
<rect width="512" height="512" fill="url(#g)"/>
${paths}${circles}
<circle cx="256" cy="262" r="150" fill="black" opacity="0.18"/>
<circle cx="256" cy="250" r="150" fill="url(#b)" stroke="white" stroke-opacity="0.6" stroke-width="8"/>
<text x="256" y="300" font-size="170" text-anchor="middle" transform="rotate(${tilt} 256 250)" font-family="${EMOJI_FONT}">${emoji}</text>
</svg>`;
}

// Coin banner, 3:1 like pump.fun's. Same swap-in point as generateLogo().
export async function generateBanner(prompt) {
  const rand = rng(hash(`${prompt}banner${Math.random()}`));
  const hue = Math.floor(rand() * 360);
  const hue2 = (hue + 50 + Math.floor(rand() * 90)) % 360;
  const emoji = pickEmoji(prompt, rand);
  const stripes = Array.from({ length: 9 }, (_, i) => ({ x: round(-200 + i * 220 + rand() * 60, 1), o: round(0.04 + rand() * 0.06, 2) }));
  const sprinkles = Array.from({ length: 14 }, () => ({
    x: Math.round(60 + rand() * 1380), y: Math.round(60 + rand() * 380), size: Math.round(40 + rand() * 70),
    rot: Math.floor(rand() * 60) - 30, o: round(0.25 + rand() * 0.35, 2),
  }));
  return { src: svgUrl(bannerSvg({ kind: 'banner', hue, hue2, emoji, stripes, sprinkles })), prompt, placeholder: true };
}

const stripe = (x) => [[x, 500], [x + 260, 0], [x + 330, 0], [x + 70, 500]];

function bannerSvg(spec) {
  const { hue, hue2, emoji, stripes, sprinkles } = spec;
  const paths = stripes.map(({ x, o }) => {
    const [[a, b], [c, d], [e, f], [g, h]] = stripe(x).map(([px, py]) => [px.toFixed(0), py]);
    return `<path d="M${a} ${b} L${c} ${d} L${e} ${f} L${g} ${h} Z" fill="white" opacity="${o}"/>`;
  }).join('');
  const texts = sprinkles.map((p) =>
    `<text x="${p.x}" y="${p.y}" font-size="${p.size}" opacity="${p.o}" transform="rotate(${p.rot} ${p.x} ${p.y})" text-anchor="middle" font-family="${EMOJI_FONT}">${emoji}</text>`,
  ).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1500 500" width="1500" height="500">
${specTag(spec)}
<defs>
<linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
<stop offset="0%" stop-color="hsl(${hue} 80% 55%)"/>
<stop offset="100%" stop-color="hsl(${hue2} 75% 25%)"/>
</linearGradient>
</defs>
<rect width="1500" height="500" fill="url(#g)"/>
${paths}${texts}
<text x="750" y="330" font-size="230" text-anchor="middle" font-family="${EMOJI_FONT}">${emoji}</text>
</svg>`;
}

// ---------- The PNGs ----------

const EMOJI_DIR = new URL('./emoji/', import.meta.url);
let metrics = null;
// The last few pictures used, decoded (each, with its scaled copies, takes
// about 2 MB).
const pictures = new Map();
const PICTURES_KEPT = 6;

// An emoji's picture and where its ink sits (lib/emoji/metrics.json).
function emojiPicture(emoji) {
  metrics ??= JSON.parse(readFileSync(new URL('metrics.json', EMOJI_DIR), 'utf8'));
  const name = [...emoji].map((ch) => ch.codePointAt(0).toString(16)).join('-');
  if (!metrics[name]) return null;
  const img = pictures.get(name) ?? decodePng(readFileSync(new URL(`${name}.png`, EMOJI_DIR)));
  pictures.delete(name);
  pictures.set(name, img);
  if (pictures.size > PICTURES_KEPT) pictures.delete(pictures.keys().next().value);
  return { img, ink: metrics[name] };
}

export const hasPicture = (emoji) => emojiPicture(emoji) !== null;

// An emoji set as SVG text: anchored at its middle and baseline (x, y),
// `size` its font size, turned about `about`.
function glyph(s, emoji, { x, y, size, angle = 0, about = [x, y], opacity = 1 }) {
  const p = emojiPicture(emoji);
  if (!p) return;
  const { ink } = p;
  const mx = x + (ink.x + ink.w / 2) * size;
  const my = y + (ink.y + ink.h / 2) * size;
  const t = (angle * Math.PI) / 180;
  const [ax, ay] = about;
  const cx = ax + (mx - ax) * Math.cos(t) - (my - ay) * Math.sin(t);
  const cy = ay + (mx - ax) * Math.sin(t) + (my - ay) * Math.cos(t);
  picture(s, { img: p.img, cx, cy, w: ink.w * size, h: ink.h * size, angle, opacity });
}

const WHITE = [255, 255, 255];
const BLACK = [0, 0, 0];

// pump.fun asks for 1000x1000 or more.
export const LOGO_PX = 1000;

function logoPng(spec, size = LOGO_PX) {
  const k = size / 512;
  const s = createSurface(size, size);
  fill(s, radial({ cx: 0.35 * size, cy: 0.3 * size, r: 0.8 * size, from: hsl(spec.hue, 85, 62), to: hsl(spec.hue2, 70, 28) }));
  for (const a of spec.rays) polygon(s, { points: ray(a).map(([x, y]) => [x * k, y * k]), paint: WHITE, opacity: 0.07 });
  for (const d of spec.dots) circle(s, { cx: d.x * k, cy: d.y * k, r: d.r * k, paint: WHITE, opacity: d.o });
  circle(s, { cx: 256 * k, cy: 262 * k, r: 150 * k, paint: BLACK, opacity: 0.18 });
  // The disc's gradient spans the disc's own box: 106 to 406 across, 100 to 400 down.
  const disc = radial({ cx: (106 + 0.4 * 300) * k, cy: (100 + 0.35 * 300) * k, r: 0.7 * 300 * k, from: hsl(spec.hue2, 90, 88), to: hsl(spec.hue, 70, 55) });
  circle(s, { cx: 256 * k, cy: 250 * k, r: 150 * k, paint: disc });
  ring(s, { cx: 256 * k, cy: 250 * k, r: 150 * k, width: 8 * k, paint: WHITE, opacity: 0.6 });
  glyph(s, spec.emoji, { x: 256 * k, y: 300 * k, size: 170 * k, angle: spec.tilt, about: [256 * k, 250 * k] });
  return toPng(s);
}

function bannerPng(spec) {
  const W = 1500;
  const H = 500;
  const s = createSurface(W, H);
  const from = hsl(spec.hue, 80, 55);
  const to = hsl(spec.hue2, 75, 25);
  // SVG's x1=0 y1=0 x2=1 y2=1, measured in the banner's own box.
  fill(s, (x, y) => mix(from, to, Math.min(1, Math.max(0, (x / W + y / H) / 2))));
  for (const { x, o } of spec.stripes) polygon(s, { points: stripe(x), paint: WHITE, opacity: o });
  for (const p of spec.sprinkles) glyph(s, spec.emoji, { x: p.x, y: p.y, size: p.size, angle: p.rot, opacity: p.o });
  glyph(s, spec.emoji, { x: 750, y: 330, size: 230 });
  return toPng(s);
}

// The PNG of a logo or banner made here, or null for any other picture.
export function coinPng(src) {
  const spec = specOf(src);
  if (spec?.kind === 'logo') return logoPng(spec);
  if (spec?.kind === 'banner') return bannerPng(spec);
  return null;
}
