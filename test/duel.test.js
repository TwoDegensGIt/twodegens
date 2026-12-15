import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { luck, rps, parseStake, validateChallenge, sealOf } from '../lib/duel.js';
import { takeFee, toLamports, PLATFORM_WALLET, PLATFORM_FEE_BPS } from '../lib/fees.js';
import { STAKES } from '../lib/duel.js';

const sha = (t) => createHash('sha256').update(t).digest('hex');

test('stakes are free or one of the listed amounts, never over 1 SOL', () => {
  assert.equal(parseStake('free').value, 0);
  assert.equal(parseStake(undefined).value, 0);
  assert.equal(parseStake('0.1 sol').value, 0.1);
  assert.equal(parseStake(0.25).value, 0.25);
  assert.equal(parseStake('1').value, 1);
  assert.equal(parseStake('1.5').ok, false);
  assert.equal(parseStake('0.07').ok, false);
  assert.equal(parseStake('-1').ok, false);
  assert.equal(parseStake('lots').ok, false);
});

test('a challenge needs a known game, and a coin flip needs a side', () => {
  assert.deepEqual(validateChallenge({ game: 'flip', stake: '0.05', call: 'Tails' }).value, { game: 'flip', stake: 0.05, call: 'tails' });
  assert.deepEqual(validateChallenge({ game: 'dice' }).value, { game: 'dice', stake: 0, call: null });
  assert.equal(validateChallenge({ game: 'poker' }).ok, false);
  assert.equal(validateChallenge({ game: 'flip', call: 'edge' }).ok, false);
});

test('flips and dice follow from the hash of the three seeds', () => {
  const seeds = { A: 'aa'.repeat(16), B: 'bb'.repeat(16) };
  const server = 'cc'.repeat(32);
  const hash = sha(`${server}:${seeds.A}:${seeds.B}`);
  const n = parseInt(hash.slice(0, 8), 16);

  const flip = luck('flip', server, seeds, 'heads', 'B');
  assert.equal(flip.hash, hash);
  assert.equal(flip.face, n % 2 === 0 ? 'heads' : 'tails');
  assert.equal(flip.winner, flip.face === 'heads' ? 'B' : 'A');

  const dice = luck('dice', server, seeds, null, 'A');
  assert.equal(dice.rolls.A, (n % 100) + 1);
  assert.equal(dice.rolls.B, (parseInt(hash.slice(8, 16), 16) % 100) + 1);
  assert.ok(dice.rolls.A >= 1 && dice.rolls.A <= 100);
  assert.equal(dice.winner, dice.rolls.A === dice.rolls.B ? null : dice.rolls.A > dice.rolls.B ? 'A' : 'B');
});

test('changing any seed changes the outcome hash', () => {
  const seeds = { A: '01'.repeat(16), B: '02'.repeat(16) };
  const a = luck('flip', 'ff'.repeat(32), seeds, 'heads', 'A').hash;
  const b = luck('flip', 'ff'.repeat(32), { ...seeds, B: '03'.repeat(16) }, 'heads', 'A').hash;
  assert.notEqual(a, b);
});

test('rock paper scissors: each move beats one, ties go back', () => {
  assert.equal(rps({ A: 'rock', B: 'scissors' }).winner, 'A');
  assert.equal(rps({ A: 'rock', B: 'paper' }).winner, 'B');
  assert.equal(rps({ A: 'scissors', B: 'paper' }).winner, 'A');
  assert.equal(rps({ A: 'paper', B: 'paper' }).winner, null);
  assert.equal(sealOf('rock', 'ab'), sha('rock:ab'));
});

test('1% of every pot and dev buy goes to the platform wallet, to the lamport', () => {
  assert.equal(PLATFORM_WALLET, '9dkVbjEZxu66keuBJ3SSoL1EVSJ1XiqJqnCvvqpZce9z');
  assert.equal(PLATFORM_FEE_BPS, 100);
  assert.deepEqual(takeFee(0.2), { fee: 0.002, rest: 0.198 });
  assert.deepEqual(takeFee(0.02), { fee: 0.0002, rest: 0.0198 });
  assert.deepEqual(takeFee(1), { fee: 0.01, rest: 0.99 });
  assert.deepEqual(takeFee(0), { fee: 0, rest: 0 });
  // Fee and payout always add back up to the whole pot.
  for (const stake of STAKES) {
    const { fee, rest } = takeFee(stake * 2);
    assert.equal(toLamports(fee) + toLamports(rest), toLamports(stake * 2));
  }
});
