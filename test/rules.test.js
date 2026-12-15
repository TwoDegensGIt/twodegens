// Unit tests for the field rules in lib/rules.js. Run with: npm test

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validate, describe, missingFields, CHARITIES } from '../lib/rules.js';

const ok = (field, raw) => {
  const r = validate(field, raw);
  assert.ok(r.ok, `${field} ${JSON.stringify(raw)} should pass: ${r.error}`);
  return r.value;
};
const bad = (field, raw) => assert.equal(validate(field, raw).ok, false, `${field} ${JSON.stringify(raw)} should fail`);

test('X takes handles and x.com or twitter.com links only', () => {
  assert.equal(ok('twitter', '@moonfrogs'), 'https://x.com/moonfrogs');
  assert.equal(ok('twitter', 'moonfrogs'), 'https://x.com/moonfrogs');
  assert.equal(ok('twitter', 'https://twitter.com/moonfrogs/'), 'https://x.com/moonfrogs');
  assert.equal(ok('twitter', 'x.com/i/communities/123'), 'https://x.com/i/communities/123');
  bad('twitter', 'evil.com/moonfrogs');
  bad('twitter', 'https://x.com/');
  bad('twitter', 'https://x.com.evil.io/a');
});

test('Telegram takes t.me links and @groups only', () => {
  assert.equal(ok('telegram', 't.me/moonfrogs'), 'https://t.me/moonfrogs');
  assert.equal(ok('telegram', '@moonfrogs'), 'https://t.me/moonfrogs');
  assert.equal(ok('telegram', 'https://telegram.me/moonfrogs'), 'https://t.me/moonfrogs');
  bad('telegram', 'https://t.me.evil.io/x');
  bad('telegram', 'discord.gg/abc');
});

test('websites must be real http(s) links, not X or Telegram', () => {
  assert.equal(ok('website', 'moonfrogs.xyz'), 'https://moonfrogs.xyz/');
  assert.equal(ok('website', 'https://moonfrogs.xyz/about'), 'https://moonfrogs.xyz/about');
  bad('website', 'javascript:alert(1)');
  bad('website', 'data:text/html,hi');
  bad('website', 'https://user:pass@moonfrogs.xyz');
  bad('website', 'not a link');
  bad('website', 'x.com/moonfrogs');
  bad('website', 't.me/moonfrogs');
});

test('descriptions keep links out and stay under 500 characters', () => {
  assert.equal(ok('description', 'frogs with lasers'), 'frogs with lasers');
  bad('description', 'buy at frogs.xyz');
  bad('description', 'x'.repeat(501));
});

test('fees go to the devs, the holders, or a charity from the list', () => {
  assert.equal(ok('fees', 'split'), 'split');
  assert.equal(ok('fees', 'Split 50/50'), 'split');
  assert.equal(ok('fees', 'holders'), 'holders');
  assert.equal(ok('fees', 'st jude'), 'charity:st-jude-children-s-research-hospital');
  assert.equal(ok('fees', 'charity: water'), 'charity:charity-water');
  assert.equal(describe('fees', 'holders'), 'All creator fees to holders');
  bad('fees', 'my cousin');
  // Every charity can be picked by its exact name and by its id.
  for (const c of CHARITIES) {
    assert.equal(ok('fees', c.name), `charity:${c.id}`);
    assert.equal(ok('fees', `charity:${c.id}`), `charity:${c.id}`);
  }
});

test('mayhem mode is on or off, and optional fields never block the launch', () => {
  assert.equal(ok('mayhem', 'on'), true);
  assert.equal(ok('mayhem', 'off'), false);
  bad('mayhem', 'maybe');
  const draft = { name: 'A', ticker: 'A', logo: 'x', pair: 'SOL', buy: 0, fees: 'split' };
  assert.deepEqual(missingFields(draft), []);
});

test('names fit pump.fun: 32 bytes, so an accent counts 2 and an emoji 4', () => {
  assert.equal(validate('name', 'A'.repeat(32)).ok, true);
  assert.equal(validate('name', 'A'.repeat(33)).ok, false);
  assert.equal(validate('name', '🐸'.repeat(8)).ok, true, '8 frogs are 32 bytes');
  assert.equal(validate('name', `${'🐸'.repeat(8)}!`).ok, false);
  // 32 characters as JavaScript counts them, but 43 bytes: pump.fun refuses it.
  const unicode = 'Ünïcödé Frog Kingdom 🐸🐸🐸 Moon!';
  assert.ok(unicode.length <= 33);
  assert.match(validate('name', unicode).error, /too long for pump\.fun/);
});
