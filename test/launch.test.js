// The launch transaction: the v1 wire format, the builder in lib/launch.js,
// and the local chain taking a launch signed by both devs. Offline: pump.fun's
// settings come from a saved copy of its mainnet accounts.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  buildTx, serializeTx, decodeTx, verifyTx, signWire, signTx, txId, resolveLookups, systemTransfers,
  transfer, computeUnitLimit, computeUnitPrice, loadedAccountsLimit, keypairFromSeed, MAX_V1_TX_BYTES,
} from '../lib/tx.js';
import { createLocalChain } from '../lib/localchain.js';
import { createRpc } from '../lib/rpc.js';
import { prepareLaunch, checkSigned, createPumpState, pumpFixture, launchAmounts } from '../lib/launch.js';
import { newMintKeypair } from '../lib/solana.js';

const PLATFORM = '9dkVbjEZxu66keuBJ3SSoL1EVSJ1XiqJqnCvvqpZce9z';
const PUMP = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';
const PUMP_FEES = 'pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ';
const kp = (n) => keypairFromSeed(Buffer.alloc(32, n));

test('a v1 transaction: config instead of budget instructions, signatures at the end', () => {
  const a = kp(1);
  const b = kp(2);
  const blockhash = kp(9).address;
  const tx = buildTx({
    payer: a.address,
    blockhash,
    version: 1,
    instructions: [computeUnitLimit(300_000), computeUnitPrice(100_000), loadedAccountsLimit(1 << 20), transfer(a.address, b.address, 5000), transfer(b.address, a.address, 7000)],
  });
  const wire = serializeTx(tx);
  assert.equal(wire[0], 0x81, 'v1 starts with 0x81, not a signature count');
  assert.equal(wire.length, tx.message.length + 2 * 64);
  const d = decodeTx(wire);
  assert.equal(d.version, 1);
  assert.deepEqual(d.config, { priorityFee: 30_000, unitLimit: 300_000, loadedBytes: 1 << 20, heapBytes: null });
  assert.equal(d.instructions.length, 2, 'the budget instructions became config');
  assert.deepEqual(systemTransfers(d), [
    { from: a.address, to: b.address, lamports: 5000 },
    { from: b.address, to: a.address, lamports: 7000 },
  ]);
  assert.equal(verifyTx(d), false);
  const signed = signWire(signWire(wire, b), a);
  assert.ok(verifyTx(decodeTx(signed)));
  assert.equal(signed.subarray(0, tx.message.length).compare(tx.message), 0, 'signing leaves the message alone');
});

test('a real mainnet v1 launch decodes, and its signatures check out', () => {
  const f = JSON.parse(readFileSync(new URL('./fixtures/mainnet-v1-tx.json', import.meta.url), 'utf8'));
  const d = decodeTx(Buffer.from(f.base64, 'base64'));
  assert.equal(d.version, 1);
  assert.equal(d.signers.length, 2);
  assert.ok(verifyTx(d));
  assert.equal(txId(d), f.signature);
  assert.ok(d.config.unitLimit > 0);
  // Re-encoding what we read gives the same bytes.
  assert.equal(serializeTx({ version: 1, message: d.message, signatures: d.signatures }).compare(Buffer.from(f.base64, 'base64')), 0);
});

test('a v0 transaction loads accounts from a lookup table', () => {
  const a = kp(1);
  const far = [kp(3).address, kp(4).address, kp(5).address];
  const table = kp(6).address;
  const tx = buildTx({
    payer: a.address,
    blockhash: kp(9).address,
    version: 0,
    lookupTables: [{ address: table, addresses: [kp(7).address, ...far] }],
    instructions: [transfer(a.address, far[0], 5000), { programId: kp(8).address, keys: far.map((pubkey, i) => ({ pubkey, isSigner: false, isWritable: i === 0 })), data: Buffer.from([1]) }],
  });
  const d = decodeTx(serializeTx(tx));
  assert.equal(d.version, 0);
  assert.deepEqual(d.keys, [a.address, '11111111111111111111111111111111', kp(8).address], 'only the payer and the programs are static');
  assert.deepEqual(d.lookups, [{ table, writable: [1], readonly: [2, 3] }]);
  const full = resolveLookups(d, new Map([[table, [kp(7).address, ...far]]]));
  assert.deepEqual(full.instructions[1].accounts, far);
  assert.ok(d.isWritable(3) && !d.isWritable(4));
  assert.throws(() => resolveLookups(d, new Map()), /not found/);
});

// A launch on the local chain, with pump.fun's settings from mainnet.
function setup({ platformFunded = true } = {}) {
  const chain = createLocalChain({ blockMs: 50, accounts: pumpFixture() });
  const rpc = createRpc((m, p) => chain.handle(m, p));
  const a = kp(11);
  const b = kp(12);
  chain.airdrop(a.address, 5e9);
  chain.airdrop(b.address, 5e9);
  if (platformFunded) chain.airdrop(PLATFORM, 1e9);
  return { chain, rpc, a, b, pumpState: createPumpState(rpc) };
}

const launchWith = (s, settings, extra = {}) =>
  prepareLaunch({
    rpc: s.rpc,
    pumpState: s.pumpState,
    creator: s.a.address,
    partner: s.b.address,
    mint: newMintKeypair(),
    meta: { name: 'Moon Cats', symbol: 'MCAT', uri: 'https://twodegens.example/c/abcd1234' },
    settings: { pair: 'SOL', buy: 1, fees: 'split', mayhem: false, ...settings },
    platform: PLATFORM,
    ...extra,
  });

test('the launch: one v1 transaction, the 1% to the platform, each dev half', async () => {
  const s = setup();
  try {
    const out = await launchWith(s, { buy: 1, fees: 'split' });
    const wire = serializeTx(out.tx);
    assert.ok(wire.length <= MAX_V1_TX_BYTES);
    const d = decodeTx(wire);
    assert.equal(d.version, 1);
    assert.ok(d.keys.length <= 64);
    assert.equal(d.signers[0], s.a.address, 'the creator pays the network fee');
    assert.ok(d.signers.includes(s.b.address));
    assert.equal(d.signers.length, 3, 'both devs and the mint sign');
    assert.ok(d.signatures[2].some((x) => x !== 0), 'the mint has signed already');
    assert.equal(launchAmounts(1).fee, 10_000_000);
    assert.deepEqual(systemTransfers(d), [
      { from: s.b.address, to: s.a.address, lamports: out.summary.partnerPays },
      { from: s.a.address, to: PLATFORM, lamports: 10_000_000 },
    ]);
    const programs = d.instructions.map((ix) => ix.programId);
    assert.ok(programs.includes(PUMP));
    assert.equal(programs.filter((p) => p === PUMP_FEES).length, 2, 'fee sharing: config, then the 50/50 split');
    assert.ok(Math.abs(out.summary.creatorPays - out.summary.partnerPays) <= 1);
    assert.equal(BigInt(out.summary.tokensEach) * 2n <= BigInt(out.summary.tokens), true);
    assert.ok(BigInt(out.summary.tokens) > 30_000_000_000_000n, 'about 3.4% of the supply for 0.99 SOL');

    // Each wallet signs; the server checks the signature and the message.
    const fromA = signWire(wire, s.a).toString('base64');
    const fromB = signWire(wire, s.b).toString('base64');
    const tx = out.tx;
    tx.signatures[0] = checkSigned(tx, fromA, s.a.address);
    tx.signatures[1] = checkSigned(tx, fromB, s.b.address);
    assert.throws(() => checkSigned(tx, fromA, s.b.address), /didn't check out/);
    const tampered = Buffer.from(fromB, 'base64');
    tampered[tampered.length - 200] ^= 1; // a byte of the message
    assert.throws(() => checkSigned(tx, tampered.toString('base64'), s.b.address), /changed the transaction/);

    // The local chain takes it: B's half to A, the 1% to the platform.
    const before = { a: s.chain.balance(s.a.address), b: s.chain.balance(s.b.address), p: s.chain.balance(PLATFORM) };
    const sig = await s.rpc.send(serializeTx(tx).toString('base64'));
    assert.equal(sig, txId(tx));
    assert.equal(s.chain.balance(PLATFORM) - before.p, 10_000_000);
    assert.equal(before.b - s.chain.balance(s.b.address), out.summary.partnerPays);
    const fee = 3 * 5000 + d.config.priorityFee;
    assert.equal(s.chain.balance(s.a.address) - before.a, out.summary.partnerPays - 10_000_000 - fee);
  } finally {
    s.chain.stop();
  }
});

test('holders and charity launches, and what stops a launch', async () => {
  const s = setup();
  try {
    const holders = decodeTx(serializeTx((await launchWith(s, { fees: 'holders', mayhem: true })).tx));
    assert.ok(!holders.instructions.some((ix) => ix.programId === PUMP_FEES), 'holder rewards are set at create, no fee sharing');

    const charity = decodeTx(serializeTx((await launchWith(s, { fees: 'charity:the-ocean-cleanup' }, { charityConfigId: kp(20).address })).tx));
    assert.equal(charity.instructions.filter((ix) => ix.programId === PUMP_FEES).length, 3, 'donation account, config, 100% to it');

    await assert.rejects(launchWith(s, { fees: 'charity:the-ocean-cleanup' }), /can't take a coin's fees yet/);
    await assert.rejects(launchWith(s, { pair: 'USDC' }), /Only SOL pairs/);

    // No dev buy: the coin is made, and they still split what it costs.
    const free = await launchWith(s, { buy: 0 });
    const d = decodeTx(serializeTx(free.tx));
    assert.deepEqual(systemTransfers(d).map((t) => t.from), [s.b.address]);
    assert.equal(free.summary.tokens, '0');

    // B can't afford their half: refused before anyone signs.
    const broke = kp(13);
    s.chain.airdrop(broke.address, 1e6);
    await assert.rejects(
      prepareLaunch({ rpc: s.rpc, pumpState: s.pumpState, creator: s.a.address, partner: broke.address, mint: newMintKeypair(), meta: { name: 'X', symbol: 'X', uri: 'https://x.example/c/1' }, settings: { pair: 'SOL', buy: 1, fees: 'split', mayhem: false }, platform: PLATFORM }),
      /co-dev's wallet doesn't have enough SOL/,
    );
  } finally {
    s.chain.stop();
  }
});

// Both devs sign, then the local chain takes it. Returns what each wallet spent.
async function land(s, out) {
  const wire = serializeTx(out.tx);
  out.tx.signatures[0] = checkSigned(out.tx, signWire(wire, s.a).toString('base64'), s.a.address);
  out.tx.signatures[1] = checkSigned(out.tx, signWire(wire, s.b).toString('base64'), s.b.address);
  const before = { a: s.chain.balance(s.a.address), b: s.chain.balance(s.b.address), p: s.chain.balance(PLATFORM) };
  await s.rpc.send(serializeTx(out.tx).toString('base64'));
  return {
    a: before.a - s.chain.balance(s.a.address), // A's own SOL: B's half came in and went out again
    b: before.b - s.chain.balance(s.b.address),
    platform: s.chain.balance(PLATFORM) - before.p,
  };
}

test('an empty platform wallet: a small launch skips the 1% instead of failing', async () => {
  const s = setup({ platformFunded: false });
  try {
    // 1% of 0.01 SOL is under the rent minimum: an empty wallet can't take it.
    const small = await launchWith(s, { buy: 0.01 });
    assert.equal(small.summary.fee, 0);
    assert.deepEqual(systemTransfers(decodeTx(serializeTx(small.tx))).map((t) => t.to), [s.a.address], "only B's half moves");
    const spent = await land(s, small);
    assert.equal(spent.platform, 0);
    assert.equal(spent.a + spent.b, small.summary.cost, 'the summary is what the launch took');

    // 1% of 0.1 SOL is enough to open the wallet: it is paid as usual.
    const big = await launchWith(s, { buy: 0.1 });
    assert.equal(big.summary.fee, 1_000_000);
    assert.equal((await land(s, big)).platform, 1_000_000);
  } finally {
    s.chain.stop();
  }
});

test("the split comes from the test run itself: SOL moving in A's wallet meanwhile can't tilt it", async () => {
  const s = setup();
  try {
    const plain = await launchWith(s, { buy: 0.5 });
    // A trade lands in A's wallet between the balance check and the test run.
    const busy = { ...s.rpc, balance: async (address) => (await s.rpc.balance(address)) + (address === s.a.address ? 29_000_000 : 0) };
    const skewed = await launchWith(s, { buy: 0.5 }, { rpc: busy });
    assert.equal(skewed.summary.cost, plain.summary.cost);
    const spent = await land(s, skewed);
    assert.equal(spent.b, skewed.summary.partnerPays);
    assert.ok(Math.abs(spent.a - spent.b) <= 1, `A ${spent.a} and B ${spent.b} pay the same`);

    // No dev buy: B signs the test run too, so the fee counts every signature.
    const free = await launchWith(s, { buy: 0 });
    const freeSpent = await land(s, free);
    assert.equal(freeSpent.a + freeSpent.b, free.summary.cost);
    assert.ok(Math.abs(freeSpent.a - freeSpent.b) <= 1);
  } finally {
    s.chain.stop();
  }
});
