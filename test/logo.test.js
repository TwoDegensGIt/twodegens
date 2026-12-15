// The coin pictures: the SVG the devs see in the chat, and the PNG drawn
// from the same numbers for pump.fun and the explorers.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateLogo, generateBanner, coinPng, EMOJI, hasPicture, LOGO_PX } from '../lib/logo.js';
import { encodePng, decodePng, pngSize } from '../lib/png.js';

test('PNGs go out and come back the same, RGB and RGBA', () => {
  for (const channels of [3, 4]) {
    const width = 7;
    const height = 5;
    const pixels = Uint8Array.from({ length: width * height * channels }, (_, i) => (i * 37 + (i >> 3) * 11) & 0xff);
    const back = decodePng(encodePng({ width, height, channels, pixels }));
    assert.equal(back.width, width);
    assert.equal(back.height, height);
    for (let p = 0; p < width * height; p++) {
      for (let c = 0; c < 3; c++) assert.equal(back.pixels[p * 4 + c], pixels[p * channels + c]);
      assert.equal(back.pixels[p * 4 + 3], channels === 4 ? pixels[p * 4 + 3] : 255);
    }
  }
  assert.throws(() => decodePng(Buffer.from('not a png at all, not even close')), /Not a PNG/);
});

test('every emoji a logo can have has its picture', () => {
  assert.ok(EMOJI.length >= 40);
  assert.deepEqual(EMOJI.filter((e) => !hasPicture(e)), []);
});

test('a logo and a banner come out as PNGs of the same picture', async () => {
  const logo = await generateLogo('a frog in a space helmet');
  assert.match(logo.src, /^data:image\/svg\+xml;base64,/);
  const svg = Buffer.from(logo.src.split(',')[1], 'base64').toString();
  assert.match(svg, /🐸/);
  const png = coinPng(logo.src);
  assert.deepEqual(pngSize(png), { width: LOGO_PX, height: LOGO_PX });
  const { pixels } = decodePng(png);
  const at = (x, y) => [...pixels.subarray((y * LOGO_PX + x) * 4, (y * LOGO_PX + x) * 4 + 3)];
  // The frog is green where the middle of the disc is.
  const [r, g, b] = at(500, 470);
  assert.ok(g > r && g > b, `green in the middle, got ${[r, g, b]}`);

  const banner = coinPng((await generateBanner('neon cats')).src);
  assert.deepEqual(pngSize(banner), { width: 1500, height: 500 });

  // Anything not drawn here is left alone.
  assert.equal(coinPng('data:image/png;base64,AAAA'), null);
  assert.equal(coinPng('https://example.com/logo.png'), null);
});
