// Offline checks for lib/solana.js: addresses must match what pump.fun's
// program derives on mainnet, or the panel would read the wrong accounts.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decode, encode } from '../lib/base58.js';
import {
  newMintKeypair, isOnCurve, globalPda, bondingCurvePda, decodeBondingCurve, WSOL_MINT,
} from '../lib/solana.js';

test('PDAs match the pump.fun accounts on mainnet', () => {
  assert.equal(globalPda(), '4wTV1YmiEkRvAtNtsSGPtUrqRYQMe5SKy2uB4Jjaxnjf');
  // A graduated pump.fun coin and its bonding curve account.
  assert.equal(bondingCurvePda('7jHGjfwer6d7eMjvPuHJdxpRxsQk7TDZ7BxVyHEFpump'), '7MGA7X5irivK4gTJVNbHwrSS31jYtRwC8ybW6Q2utTAd');
  assert.equal(isOnCurve(decode(globalPda())), false);
});

test('a new mint is a real Ed25519 address with its 64-byte secret key', () => {
  const { address, secretKey } = newMintKeypair();
  const pub = decode(address);
  assert.equal(pub.length, 32);
  assert.equal(isOnCurve(pub), true);
  assert.equal(secretKey.length, 64);
  assert.deepEqual([...secretKey.subarray(32)], [...pub]);
  assert.notEqual(newMintKeypair().address, address);
});

test('bonding curves decode in the SDK field order', () => {
  const quote = decode('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
  const creator = decode('4wTV1YmiEkRvAtNtsSGPtUrqRYQMe5SKy2uB4Jjaxnjf');
  const data = Buffer.alloc(151);
  [1073000000000000n, 30000000000n, 400000000000000n, 5000000n, 1000000000000000n]
    .forEach((v, i) => data.writeBigUInt64LE(v, 8 + i * 8));
  data[48] = 0;
  Buffer.from(creator).copy(data, 49);
  data[81] = 1; // mayhem
  Buffer.from(quote).copy(data, 83);
  const c = decodeBondingCurve(data);
  assert.equal(c.realTokenReserves, 400000000000000n);
  assert.equal(c.realQuoteReserves, 5000000n);
  assert.equal(c.complete, false);
  assert.equal(c.creator, encode(creator));
  assert.equal(c.isMayhemMode, true);
  assert.equal(c.quoteMint, 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');

  // Curves written before quote mints existed are quoted in SOL.
  const old = decodeBondingCurve(data.subarray(0, 81));
  assert.equal(old.quoteMint, WSOL_MINT);
  assert.equal(decodeBondingCurve(Buffer.alloc(40)), null);
});
