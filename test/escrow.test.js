// The duel escrow against the local chain: real transactions, real
// signatures, exact balances. Run with: npm test

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { openDb } from '../lib/db.js';
import { createLocalChain } from '../lib/localchain.js';
import { createRpc } from '../lib/rpc.js';
import { createEscrow, payoutPlan } from '../lib/escrow.js';
import {
  keypairFromSeed, signWire, buildTx, signTx, serializeTx, transfer, decodeTx, verifyTx, systemTransfers,
  computeUnitLimit, computeUnitPrice, networkFee, RENT_EXEMPT_MINIMUM,
} from '../lib/tx.js';

const SOL = 1_000_000_000;
const STAKE = SOL / 10;
const DEPOSIT_FEE = networkFee({ signatures: 1, unitLimit: 5_000, microLamports: 100_000 });
const PAYOUT_FEE = networkFee({ signatures: 2, unitLimit: 5_000, microLamports: 100_000 });
const quiet = { log() {}, warn() {}, error() {} };
const wallet = () => keypairFromSeed(randomBytes(32));

function setup({ db = openDb(':memory:'), chain = createLocalChain({ blockMs: 60_000 }), secret = randomBytes(32).toString('hex'), platformFunded = true } = {}) {
  const platform = wallet();
  const events = [];
  const escrow = createEscrow({
    db, rpc: createRpc((m, p) => chain.handle(m, p)), secret, platform: platform.address, feeBps: 100, log: quiet, tickMs: 60_000,
    onChange: (id, kind, view) => events.push({ id, kind, view }),
  });
  chain.airdrop(escrow.gasAddress, SOL);
  if (platformFunded) chain.airdrop(platform.address, SOL);
  const a = wallet();
  const b = wallet();
  chain.airdrop(a.address, 10 * SOL);
  chain.airdrop(b.address, 10 * SOL);
  return { db, chain, escrow, platform, a, b, events, secret };
}

async function until(escrow, pred, label) {
  for (let i = 0; i < 100; i++) {
    await escrow.tick();
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.fail(`timed out: ${label}`);
}

async function stakeIn(escrow, id, seat, kp) {
  const unsigned = Buffer.from(await escrow.depositTx(id, seat), 'base64');
  return escrow.submitDeposit(id, seat, signWire(unsigned, kp).toString('base64'));
}

async function fundedRound(s, stake = STAKE) {
  const id = randomUUID();
  const { address } = s.escrow.open({ id, room: 'r1', game: 'flip', stake, wallets: { A: s.a.address, B: s.b.address } });
  assert.equal(address, s.escrow.addressFor(id), 'the address comes from the secret and the round id');
  assert.equal((await stakeIn(s.escrow, id, 'A', s.a)).ok, true);
  assert.equal((await stakeIn(s.escrow, id, 'B', s.b)).ok, true);
  await until(s.escrow, () => s.events.some((e) => e.id === id && e.kind === 'funded'), 'funded');
  assert.equal(s.chain.balance(address), 2 * stake);
  return { id, address };
}

test('the payout plan: winner, fee, refunds, late and stray deposits', () => {
  const wallets = { A: 'A1', B: 'B1' };
  const base = { stake: STAKE, wallets, platform: 'P1', feeBps: 100 };
  const both = [{ signature: 's1', sender: 'A1', lamports: STAKE }, { signature: 's2', sender: 'B1', lamports: STAKE }];

  const won = payoutPlan({ ...base, deposits: both, outcome: { winner: 'B' } });
  assert.deepEqual(won.transfers, [{ to: 'B1', lamports: 198_000_000, why: 'winnings' }, { to: 'P1', lamports: 2_000_000, why: 'fee' }]);
  assert.deepEqual(won.deposits, ['s1', 's2']);

  const tie = payoutPlan({ ...base, deposits: both, outcome: { refund: 'tie' } });
  assert.deepEqual(tie.transfers.map((t) => [t.to, t.lamports]), [['A1', STAKE], ['B1', STAKE]]);

  // Only one stake arrived: a winner can't be paid, it goes back.
  const half = payoutPlan({ ...base, deposits: both.slice(0, 1), outcome: { winner: 'A' } });
  assert.deepEqual(half.transfers.map((t) => [t.to, t.lamports, t.why]), [['A1', STAKE, 'refund']]);

  // Extra from a player comes back to them alongside the winnings; a
  // stranger's real deposit goes back to them, their dust to the platform.
  const messy = payoutPlan({
    ...base,
    outcome: { winner: 'A' },
    deposits: [...both, { signature: 's3', sender: 'A1', lamports: 5 }, { signature: 's4', sender: 'X1', lamports: SOL }, { signature: 's5', sender: 'Y1', lamports: 1000 }],
  });
  assert.deepEqual(messy.transfers.map((t) => [t.to, t.lamports, t.why]), [
    ['A1', 198_000_005, 'winnings+refund'],
    ['P1', 2_001_000, 'fee+dust'],
    ['X1', SOL, 'refund'],
  ]);
  const total = (p) => p.transfers.reduce((s, t) => s + t.lamports, 0);
  assert.equal(total(messy), 2 * STAKE + 5 + SOL + 1000, 'every lamport is accounted for');

  // The smallest stake: a 0.0002 SOL fee, under the rent minimum on its own.
  const small = payoutPlan({ ...base, stake: SOL / 100, deposits: both.map((d) => ({ ...d, lamports: SOL / 100 })), outcome: { winner: 'A' } });
  assert.deepEqual(small.transfers.map((t) => t.lamports), [19_800_000, 200_000]);
  assert.ok(200_000 < RENT_EXEMPT_MINIMUM);

  // While the platform wallet is empty it can't be sent that little: the
  // fee rides with the winnings instead of sinking the payout.
  const waived = payoutPlan({ ...base, stake: SOL / 100, deposits: both.map((d) => ({ ...d, lamports: SOL / 100 })), outcome: { winner: 'A' }, platformMin: RENT_EXEMPT_MINIMUM });
  assert.deepEqual(waived.transfers, [{ to: 'A1', lamports: 20_000_000, why: 'winnings+waived fee' }]);
  assert.equal(waived.fee, 0);
  // A fee big enough to open the wallet goes to it as usual.
  const opens = payoutPlan({ ...base, deposits: both, outcome: { winner: 'B' }, platformMin: RENT_EXEMPT_MINIMUM });
  assert.deepEqual(opens.transfers.map((t) => [t.to, t.lamports]), [['B1', 198_000_000], ['P1', 2_000_000]]);
  // A stranger's dust on a refund goes back with a player's refund.
  const dusty = payoutPlan({ ...base, deposits: [...both, { signature: 's9', sender: 'Y1', lamports: 1000 }], outcome: { refund: 'tie' }, platformMin: RENT_EXEMPT_MINIMUM });
  assert.equal(dusty.transfers.length, 2);
  assert.equal(total(dusty), 2 * STAKE + 1000);
});

test('transactions: built, signed, read back and checked', () => {
  const a = wallet();
  const b = wallet();
  const tx = buildTx({ payer: a.address, blockhash: wallet().address, instructions: [computeUnitLimit(5000), computeUnitPrice(1), transfer(a.address, b.address, 42)] });
  const unsigned = serializeTx(tx);
  assert.equal(verifyTx(decodeTx(unsigned)), false, 'no signature yet');
  const signed = signWire(unsigned, a);
  const d = decodeTx(signed);
  assert.equal(verifyTx(d), true);
  assert.deepEqual(systemTransfers(d), [{ from: a.address, to: b.address, lamports: 42 }]);
  assert.deepEqual(d.header, { signers: 1, readonlySigners: 0, readonlyUnsigned: 2 });
  assert.equal(serializeTx(signTx(tx, a)).compare(signed), 0, 'signing in Node and on the wire agree');
  // A flipped byte in the message breaks the signature.
  signed[signed.length - 1] ^= 1;
  assert.equal(verifyTx(decodeTx(signed)), false);
});

test('a staked round: both stakes in, the winner paid the pot minus 1%, to the lamport', async () => {
  const s = setup();
  const { id, address } = await fundedRound(s);
  assert.deepEqual(s.escrow.view(id).deposits, { A: 'confirmed', B: 'confirmed' });

  assert.equal(s.escrow.finish(id, { winner: 'A' }), true);
  assert.equal(s.escrow.finish(id, { winner: 'B' }), false, 'a round is settled once');
  await until(s.escrow, () => s.escrow.view(id).settlement?.status === 'paid', 'paid');

  const view = s.escrow.view(id);
  assert.match(view.settlement.signature, /^[1-9A-HJ-NP-Za-km-z]{80,90}$/);
  assert.equal(s.chain.balance(address), 0, 'the escrow is emptied');
  assert.equal(s.chain.balance(s.a.address), 10 * SOL - STAKE - DEPOSIT_FEE + 198_000_000);
  assert.equal(s.chain.balance(s.b.address), 10 * SOL - STAKE - DEPOSIT_FEE);
  assert.equal(s.chain.balance(s.platform.address), SOL + 2_000_000);
  assert.equal(s.chain.balance(s.escrow.gasAddress), SOL - PAYOUT_FEE, 'the gas wallet pays the network fee');

  // Asking again changes nothing: the money already left.
  s.db.prepare("UPDATE escrow_rounds SET status = 'settling' WHERE id = ?").run(id);
  await until(s.escrow, () => s.escrow.view(id).settlement?.status === 'paid', 'settled again');
  assert.equal(s.chain.balance(s.a.address), 10 * SOL - STAKE - DEPOSIT_FEE + 198_000_000);
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM escrow_payouts WHERE round = ?').get(id).n, 1);
});

test('a tie, or a stake that never came, goes back in full', async () => {
  const s = setup();
  const tied = await fundedRound(s);
  s.escrow.finish(tied.id, { refund: 'tie' });
  await until(s.escrow, () => s.escrow.view(tied.id).settlement?.status === 'paid', 'tie refunded');
  assert.equal(s.chain.balance(s.a.address), 10 * SOL - DEPOSIT_FEE);
  assert.equal(s.chain.balance(s.b.address), 10 * SOL - DEPOSIT_FEE);
  assert.equal(s.chain.balance(s.platform.address), SOL, 'no fee on a tie');

  // Only A paid in before time ran out.
  const id = randomUUID();
  s.escrow.open({ id, room: 'r', game: 'dice', stake: STAKE, wallets: { A: s.a.address, B: s.b.address } });
  await stakeIn(s.escrow, id, 'A', s.a);
  await until(s.escrow, () => s.escrow.view(id).deposits.A === 'confirmed', 'A in');
  assert.equal(s.events.some((e) => e.id === id && e.kind === 'funded'), false);
  s.escrow.finish(id, { refund: 'unfunded' });
  await until(s.escrow, () => s.escrow.view(id).settlement?.status === 'paid', 'refunded');
  assert.equal(s.chain.balance(s.a.address), 10 * SOL - 2 * DEPOSIT_FEE);
  assert.equal(s.chain.balance(s.escrow.addressFor(id)), 0);

  // Nobody paid in: nothing to send.
  const empty = randomUUID();
  s.escrow.open({ id: empty, room: 'r', game: 'rps', stake: STAKE, wallets: { A: s.a.address, B: s.b.address } });
  s.escrow.finish(empty, { refund: 'unfunded' });
  await until(s.escrow, () => s.escrow.view(empty).settlement?.status === 'nothing', 'nothing');
});

test('deposits that are not the stake, not signed, or too old are refused', async () => {
  const s = setup();
  const id = randomUUID();
  const { address } = s.escrow.open({ id, room: 'r', game: 'flip', stake: STAKE, wallets: { A: s.a.address, B: s.b.address } });
  const issued = Buffer.from(await s.escrow.depositTx(id, 'A'), 'base64');
  const { blockhash } = decodeTx(issued);

  // Unsigned.
  assert.match((await s.escrow.submitDeposit(id, 'A', issued.toString('base64'))).error, /signature/);
  // Signed by someone else (B can't pay A's stake for A's seat).
  const other = buildTx({ payer: s.b.address, blockhash, instructions: [transfer(s.b.address, address, STAKE)] });
  assert.match((await s.escrow.submitDeposit(id, 'A', serializeTx(signTx(other, s.b)).toString('base64'))).error, /signature/);
  // Signed, but less than the stake.
  const cheap = buildTx({ payer: s.a.address, blockhash, instructions: [transfer(s.a.address, address, STAKE - 1)] });
  assert.match((await s.escrow.submitDeposit(id, 'A', serializeTx(signTx(cheap, s.a)).toString('base64'))).error, /doesn't move your stake/);
  // A wallet too empty for the stake: the node refuses it, nothing lands.
  const poor = wallet();
  s.chain.airdrop(poor.address, SOL / 1000);
  const id2 = randomUUID();
  s.escrow.open({ id: id2, room: 'r', game: 'flip', stake: STAKE, wallets: { A: poor.address, B: s.b.address } });
  assert.equal(await s.escrow.canAfford(poor.address, STAKE), false);
  const res = await stakeIn(s.escrow, id2, 'A', poor);
  assert.match(res.error, /enough SOL/);
  assert.equal(s.escrow.view(id2).deposits.A, 'failed');
  // Topped up, the retry (same block, so it must still be its own transaction) counts.
  s.chain.airdrop(poor.address, SOL);
  assert.equal((await stakeIn(s.escrow, id2, 'A', poor)).ok, true);
  await until(s.escrow, () => s.escrow.view(id2).deposits.A === 'confirmed', 'retry counts');
  // A blockhash this old can't land: refused, and the next try works.
  s.chain.advance(151);
  assert.match((await s.escrow.submitDeposit(id, 'A', signWire(issued, s.a).toString('base64'))).error, /expired/);
  assert.equal((await stakeIn(s.escrow, id, 'A', s.a)).ok, true);
  await until(s.escrow, () => s.escrow.view(id).deposits.A === 'confirmed', 'second try lands');
  assert.equal(s.chain.balance(address), STAKE, 'only the real stake arrived');
});

test('a wallet that sends the stake itself is checked on-chain before it counts', async () => {
  const s = setup();
  const id = randomUUID();
  const { address } = s.escrow.open({ id, room: 'r', game: 'flip', stake: STAKE, wallets: { A: s.a.address, B: s.b.address } });
  const rpc = createRpc((m, p) => s.chain.handle(m, p));

  // A sends the right stake through their own wallet and reports the signature.
  const good = signWire(Buffer.from(await s.escrow.depositTx(id, 'A'), 'base64'), s.a);
  const goodSig = await rpc.send(good.toString('base64'));
  assert.equal(s.escrow.reportDeposit(id, 'A', goodSig).ok, true);
  // B reports a transfer that went somewhere else.
  await s.escrow.depositTx(id, 'B');
  const { blockhash } = await rpc.latestBlockhash();
  const wrong = signTx(buildTx({ payer: s.b.address, blockhash, instructions: [transfer(s.b.address, wallet().address, STAKE)] }), s.b);
  const wrongSig = await rpc.send(serializeTx(wrong).toString('base64'));
  assert.equal(s.escrow.reportDeposit(id, 'B', wrongSig).ok, true);
  await until(s.escrow, () => s.escrow.view(id).deposits.B === 'failed', 'checked');
  assert.equal(s.escrow.view(id).deposits.A, 'confirmed');
  assert.equal(s.chain.balance(address), STAKE);
});

test('after a restart, rounds still in play are refunded', async () => {
  const chain = createLocalChain({ blockMs: 60_000 });
  const db = openDb(':memory:');
  const s = setup({ db, chain });
  const { id, address } = await fundedRound(s);
  s.escrow.stop();

  // Same database and secret: a new server process.
  const events = [];
  const again = createEscrow({
    db, rpc: createRpc((m, p) => chain.handle(m, p)), secret: s.secret, platform: s.platform.address, feeBps: 100, log: quiet, tickMs: 60_000,
    onChange: (rid, kind, view) => events.push({ id: rid, kind, view }),
  });
  await again.start();
  again.stop();
  await until(again, () => again.view(id).settlement?.status === 'paid', 'refunded after restart');
  assert.equal(chain.balance(address), 0);
  assert.equal(chain.balance(s.a.address), 10 * SOL - DEPOSIT_FEE);
  assert.equal(chain.balance(s.b.address), 10 * SOL - DEPOSIT_FEE);
  assert.equal(JSON.parse(db.prepare('SELECT outcome FROM escrow_rounds WHERE id = ?').get(id).outcome).refund, 'restart');
});

test('SOL that lands after the payout goes back to whoever sent it', async () => {
  const s = setup();
  const { id, address } = await fundedRound(s);
  s.escrow.finish(id, { winner: 'B' });
  await until(s.escrow, () => s.escrow.view(id).settlement?.status === 'paid', 'paid');

  // Someone sends 0.5 SOL straight to the old escrow address.
  const stranger = wallet();
  s.chain.airdrop(stranger.address, SOL);
  const rpc = createRpc((m, p) => s.chain.handle(m, p));
  const { blockhash } = await rpc.latestBlockhash();
  await rpc.send(serializeTx(signTx(buildTx({ payer: stranger.address, blockhash, instructions: [transfer(stranger.address, address, SOL / 2)] }), stranger)).toString('base64'));

  // Once no deposit we built can land, the address is checked and refunded.
  s.chain.advance(160);
  const status = () => s.db.prepare('SELECT status FROM escrow_rounds WHERE id = ?').get(id).status;
  await until(s.escrow, () => s.chain.balance(address) === 0 && status() === 'settled', 'late refund');
  assert.equal(s.chain.balance(stranger.address), SOL - 5000);
  assert.equal(s.chain.balance(s.b.address), 10 * SOL - STAKE - DEPOSIT_FEE + 198_000_000, 'the winner keeps their payout');
  const plans = s.db.prepare("SELECT plan FROM escrow_payouts WHERE round = ? AND status = 'confirmed'").all(id).map((p) => JSON.parse(p.plan));
  assert.equal(plans.length, 2);
  assert.deepEqual(plans[1].transfers.map((t) => [t.to, t.lamports, t.why]), [[stranger.address, SOL / 2, 'refund']]);
});

test('a payout that keeps failing is parked for a look, not lost', async () => {
  const s = setup();
  const { id, address } = await fundedRound(s);
  // An empty gas wallet can't pay the network fee.
  const gas = s.chain.balance(s.escrow.gasAddress);
  s.chain.airdrop(s.escrow.gasAddress, -gas);
  s.escrow.finish(id, { winner: 'A' });
  await s.escrow.tick();
  const tries = s.db.prepare("SELECT status FROM escrow_payouts WHERE round = ?").all(id);
  assert.deepEqual(tries.map((t) => t.status), ['failed']);
  assert.equal(s.chain.balance(address), 2 * STAKE, 'the stakes stay in the escrow');
  assert.equal(s.escrow.view(id).settlement.status, 'pending');
  // Refilled: the next try goes through (after its backoff).
  s.chain.airdrop(s.escrow.gasAddress, SOL);
  s.db.prepare('UPDATE escrow_payouts SET created_at = 0').run();
  await new Promise((r) => setTimeout(r, 2100));
  await until(s.escrow, () => s.escrow.view(id).settlement?.status === 'paid', 'paid after refill');
  assert.equal(s.chain.balance(address), 0);
});

test('an empty platform wallet: a 0.01 SOL round still pays out, the fee rides with the winnings', async () => {
  const s = setup({ platformFunded: false });
  const stake = SOL / 100;
  const { id, address } = await fundedRound(s, stake);
  const before = s.chain.balance(s.b.address);
  assert.equal(s.escrow.finish(id, { winner: 'B' }), true);
  await until(s.escrow, () => s.escrow.view(id).settlement?.status === 'paid', 'paid');
  assert.equal(s.chain.balance(address), 0, 'the escrow is emptied');
  assert.equal(s.chain.balance(s.b.address) - before, 2 * stake, 'the whole pot: 1% of it could not open the platform wallet');
  assert.equal(s.escrow.view(id).settlement.fee, 0);
  assert.equal(s.chain.balance(s.platform.address), 0);

  // Once a fee is big enough to open the wallet, it is paid as usual.
  const big = await fundedRound(s, SOL / 10);
  assert.equal(s.escrow.finish(big.id, { winner: 'A' }), true);
  await until(s.escrow, () => s.escrow.view(big.id).settlement?.status === 'paid', 'paid');
  assert.equal(s.chain.balance(s.platform.address), 2_000_000);
});

test('a stake is affordable only with the fee and the SOL a wallet has to keep', async () => {
  const s = setup();
  const poor = wallet();
  s.chain.airdrop(poor.address, STAKE + 10_000);
  assert.equal(await s.escrow.canAfford(poor.address, STAKE), false, 'paying would leave too little behind');
  s.chain.airdrop(poor.address, RENT_EXEMPT_MINIMUM);
  assert.equal(await s.escrow.canAfford(poor.address, STAKE), true);
});
