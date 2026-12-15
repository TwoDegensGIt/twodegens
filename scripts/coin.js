// Run node scripts/coin.js after changing the brand mark. Inline the artwork
// because browsers block external SVG references inside standalone images.
import { readFileSync, writeFileSync } from 'node:fs';

const dir = new URL('../public/', import.meta.url);
const logo = readFileSync(new URL('logo.svg', dir), 'utf8');
const defs = logo.match(/<defs>([\s\S]+?)<\/defs>/)[1].replace(/<style>[\s\S]*?<\/style>/, '');
const mark = logo.split(/<rect class="tile"[^>]*\/>/)[1].split('</svg>')[0];
const coin = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 320" width="320" height="320">
  <!-- Generated from logo.svg by scripts/coin.js -->
  <defs>${defs}
    <linearGradient id="rim" x2="0.4" y2="1">
      <stop stop-color="#fff8ab"/><stop offset=".38" stop-color="#ffdc55"/>
      <stop offset=".7" stop-color="#ffb424"/><stop offset="1" stop-color="#ff9022"/>
    </linearGradient>
    <linearGradient id="gold" x2=".35" y2="1">
      <stop stop-color="#ffad20"/><stop offset=".5" stop-color="#ffcf41"/><stop offset="1" stop-color="#ffe880"/>
    </linearGradient>
    <clipPath id="field"><circle cx="160" cy="160" r="119"/></clipPath>
  </defs>
  <circle cx="160" cy="160" r="155" fill="url(#rim)" stroke="#100f29" stroke-width="9"/>
  <circle cx="160" cy="160" r="143" fill="none" stroke="#cf6919" stroke-width="8" stroke-dasharray="4 12" opacity=".7"/>
  <circle cx="160" cy="160" r="127" fill="#eb861f" stroke="#612813" stroke-width="4"/>
  <circle cx="160" cy="164" r="120" fill="url(#gold)" stroke="#ffec88" stroke-width="4"/>
  <g clip-path="url(#field)" opacity=".27" fill="#fffad2">
    <path d="M-20 260L154 15h57L39 260ZM66 260L238 15h20L86 260Z"/>
  </g>
  <g transform="translate(48 48) scale(.875)">${mark}</g>
  <path d="M40 89A139 139 0 0 1 144 22M167 22l17 2M253 263l12-12" fill="none" stroke="#fffde2" stroke-width="9" stroke-linecap="round"/>
</svg>`;
writeFileSync(new URL('twod-coin.svg', dir), coin);
