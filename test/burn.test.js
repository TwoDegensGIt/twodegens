// Buyback and burn: the round's transaction, checked instruction by
// instruction, and the burner's switch, threshold and ledger, run on the
// local test chain. The coins are real mainnet accounts (public chain data,
// test/fixtures/burn-*.json), given a test creator whose key we hold.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { createLocalChain } from '../lib/localchain.js';
import { createRpc } from '../lib/rpc.js';
import { openDb } from '../lib/db.js';
import { pumpFixture } from '../lib/launch.js';
import { keypairFromSeed, decodeTx, serializeTx, RENT_EXEMPT_MINIMUM, SYSTEM_PROGRAM, COMPUTE_BUDGET_PROGRAM } from '../lib/tx.js';
import { encode, decode } from '../lib/base58.js';
import { pump, pk } from '../lib/pumpsdk.js';
import { parseSecret, readBurnState, prepareBurn, createBurner, roundOutcome, BurnError } from '../lib/burn.js';

const PUMP = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';
const PUMP_AMM = 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA';
const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EjFLC4LtDCjF7N6s2jGo';

// A wallet we hold the key of, as the private key export it would come from.
function wallet() {
  const seed = randomBytes(32);
  const keypair = keypairFromSeed(seed);
  return { ...keypair, secret: encode(Buffer.concat([seed, Buffer.from(decode(keypair.address))])) };
}

function replaceAll(buf, from, to) {
  const out = Buffer.from(buf);
  for (let i = out.indexOf(from); i >= 0; i = out.indexOf(from, i + to.length)) to.copy(out, i);
  return out;
}

// A fixture coin with `owner` as its creator, and as much waiting in the
// creator vaults as the test wants (lamports above rent).
function coin(name, owner, { vault = 0, ammVault = 0 } = {}) {
  const fx = JSON.parse(readFileSync(new URL(`./fixtures/burn-${name}.json`, import.meta.url), 'utf8'));
  const { sdk, swap, spl } = pump();
  const [oldO, newO] = [pk(fx.creator), pk(owner)];
  const authority = (o) => swap.coinCreatorVaultAuthorityPda(o);
  const swaps = [[oldO, newO], [authority(oldO), authority(newO)]];
  const at = (o) => ({
    vault: sdk.creatorVaultPda(o).toBase58(),
    ammVault: swap.coinCreatorVaultAtaPda(authority(o), spl.NATIVE_MINT, spl.TOKEN_PROGRAM_ID).toBase58(),
    wsol: spl.getAssociatedTokenAddressSync(spl.NATIVE_MINT, o, true).toBase58(),
  });
  const mintOwner = pk(fx.accounts[fx.mint].owner);
  const [was, now] = [at(oldO), at(newO)];
  const rename = new Map([
    [was.wsol, now.wsol],
    [spl.getAssociatedTokenAddressSync(pk(fx.mint), oldO, true, mintOwner).toBase58(), spl.getAssociatedTokenAddressSync(pk(fx.mint), newO, true, mintOwner).toBase58()],
  ]);
  const accounts = {};
  for (const [address, acc] of Object.entries(fx.accounts)) {
    if (address === was.vault || address === was.ammVault) continue;
    let data = Buffer.from(acc.data, 'base64');
    for (const [a, b] of swaps) data = replaceAll(data, a.toBuffer(), b.toBuffer());
    accounts[rename.get(address) ?? address] = { ...acc, data: data.toString('base64') };
  }
  if (vault) accounts[now.vault] = { owner: SYSTEM_PROGRAM, lamports: RENT_EXEMPT_MINIMUM + vault, data: '' };
  if (ammVault) {
    const data = Buffer.alloc(spl.AccountLayout.span);
    spl.AccountLayout.encode({
      mint: spl.NATIVE_MINT, owner: authority(newO), amount: BigInt(ammVault), delegateOption: 0, delegate: pk(SYSTEM_PROGRAM),
      state: 1, isNativeOption: 1, isNative: 2_039_280n, delegatedAmount: 0n, closeAuthorityOption: 0, closeAuthority: pk(SYSTEM_PROGRAM),
    }, data);
    accounts[now.ammVault] = { owner: TOKEN, lamports: 2_039_280 + ammVault, data: data.toString('base64') };
  }
  return { mint: fx.mint, accounts, mintProgram: mintOwner.toBase58() };
}

function chainWith(c, owner, lamports = 1e9) {
  const chain = createLocalChain({ accounts: { ...pumpFixture(), ...c.accounts } });
  chain.airdrop(owner, lamports);
  return { chain, rpc: createRpc((method, params) => chain.handle(method, params)) };
}

// The round's instructions, with their program and data.
const instructionsOf = (tx) =>
  decodeTx(serializeTx(tx)).instructions.map((ix) => ({ program: ix.programId, data: Buffer.from(ix.data), accounts: ix.accounts }));
const u64 = (data, at) => data.readBigUInt64LE(at);

test('parseSecret reads exported keys and never repeats one in an error', () => {
  const w = wallet();
  assert.equal(parseSecret(w.secret).address, w.address);
  const bytes = [...decode(w.secret)];
  assert.equal(parseSecret(JSON.stringify(bytes)).address, w.address); // solana-keygen file
  const other = wallet();
  const mixed = encode(Buffer.concat([Buffer.from(decode(w.secret)).subarray(0, 32), Buffer.from(decode(other.address))]));
  for (const bad of [mixed, 'not a key!', '[1,2,3]', '']) {
    assert.throws(() => parseSecret(bad), (err) => err instanceof BurnError && (!bad || !err.message.includes(bad)));
  }
});

test('a curve round claims, buys and burns exactly what it buys', async () => {
  const me = wallet();
  const c = coin('curve', me.address, { vault: 50_000_000 });
  const { chain, rpc } = chainWith(c, me.address);
  const st = await readBurnState(rpc, { owner: me.address, mint: c.mint });
  assert.equal(st.phase, 'curve');
  assert.equal(st.feesToUs, true);
  assert.equal(st.claim.total, 50_000_000);

  const p = await prepareBurn({ rpc, state: st, carry: 1_000_000, slippageBps: 200, microLamports: 100_000 });
  assert.equal(p.version, 'legacy');
  // Paid out of the fees: the network fee (and a token account, if one is made).
  assert.equal(p.fee, 5000 + Math.ceil((p.units.limit * 100_000) / 1e6));
  assert.equal(p.budget, 50_000_000 + 1_000_000 - p.fee - p.rent);

  const ixs = instructionsOf(p.tx);
  const programs = ixs.map((i) => i.program);
  assert.deepEqual(programs.slice(0, 2), [COMPUTE_BUDGET_PROGRAM, COMPUTE_BUDGET_PROGRAM]);
  const buy = ixs[p.buyIndex];
  assert.equal(buy.program, PUMP);
  const burn = ixs.at(-1);
  assert.equal(burn.program, c.mintProgram);
  assert.equal(burn.data[0], 15); // BurnChecked
  // The burn is exactly the buy, and the buy can't spend more than the budget.
  assert.equal(u64(buy.data, 8), p.tokens);
  assert.equal(u64(burn.data, 1), p.tokens);
  assert.equal(Number(u64(buy.data, 16)), p.budget);
  assert.ok(p.tokens > 0n);
  // The vault is collected before the buy; nothing moves the wallet's own SOL.
  assert.ok(programs.indexOf(PUMP) < p.buyIndex);
  assert.ok(!programs.includes(SYSTEM_PROGRAM));
  chain.close?.();
});

test('a PumpSwap round keeps the claimed wSOL wrapped for the buy, then unwraps the rest', async () => {
  const me = wallet();
  const c = coin('amm', me.address, { vault: 30_000_000, ammVault: 70_000_000 });
  const { rpc } = chainWith(c, me.address);
  const st = await readBurnState(rpc, { owner: me.address, mint: c.mint });
  assert.equal(st.phase, 'amm');
  assert.ok(st.claim.poolBucket > 0, 'the fixture pool holds unswept creator fees');
  assert.equal(st.claim.total, 30_000_000 + 70_000_000 + st.claim.poolBucket);

  const p = await prepareBurn({ rpc, state: st, slippageBps: 200 });
  const ixs = instructionsOf(p.tx);
  const buy = ixs[p.buyIndex];
  assert.equal(buy.program, PUMP_AMM);
  assert.equal(u64(buy.data, 8), p.tokens); // base out
  assert.equal(Number(u64(buy.data, 16)), p.budget); // max quote in
  const burn = ixs.find((i) => i.program === c.mintProgram && i.data[0] === 15);
  assert.equal(u64(burn.data, 1), p.tokens);
  // wSOL: closed once, at the very end, after the buy and the burn.
  const closes = ixs.map((i, n) => (i.program === TOKEN && i.data[0] === 9 ? n : -1)).filter((n) => n >= 0);
  assert.deepEqual(closes, [ixs.length - 1]);
  assert.ok(ixs.indexOf(burn) > p.buyIndex);
  // Only the part of the budget that came in as SOL gets wrapped.
  const wrap = ixs.find((i) => i.program === SYSTEM_PROGRAM);
  const wrapped = wrap ? Number(u64(wrap.data, 4)) : 0;
  assert.equal(wrapped, p.budget - 70_000_000 - st.claim.poolBucket - st.wsolAmount);
});

test('a coin whose fees go to another wallet is refused', async () => {
  const me = wallet();
  const someoneElse = wallet();
  const c = coin('curve', someoneElse.address, { vault: 50_000_000 });
  const { rpc } = chainWith(c, me.address);
  const st = await readBurnState(rpc, { owner: me.address, mint: c.mint });
  assert.equal(st.feesToUs, false);
  await assert.rejects(prepareBurn({ rpc, state: st }), /not the developer wallet/);
});

test('the burner: off until started, waits for the threshold, sends, records, stops', async () => {
  const me = wallet();
  const c = coin('curve', me.address, { vault: 40_000_000 }); // 0.04 SOL
  const { rpc } = chainWith(c, me.address);
  const db = openDb(':memory:');
  let solUsd = 100; // 0.04 SOL = $4
  const make = (extra = {}) => createBurner({
    db, rpc, owner: me.address, secret: me.secret, mint: c.mint, minUsd: 5, price: async () => solUsd, explorer: null, log: () => {}, ...extra,
  });
  const burner = make();
  let s = burner.status();
  assert.equal(s.running, false);
  assert.equal(s.problem, null);
  assert.equal(s.keyLoaded, true);

  // Below $5: nothing is sent.
  burner.start('test');
  let r = await burner.round();
  assert.equal(r.ok, false);
  assert.match(r.note, /\$4\.00 so far/);
  assert.equal(burner.status().recent.length, 0);

  // At $8 it claims, buys and burns.
  solUsd = 200;
  r = await burner.round();
  assert.equal(r.ok, true, r.note);
  s = burner.status();
  assert.equal(s.recent.length, 1);
  assert.equal(s.recent[0].status, 'confirmed');
  assert.equal(s.recent[0].tokens, r.summary.tokens);
  assert.equal(s.totals.rounds, 1);

  // Stopped: it can still check, but sends nothing.
  burner.stop('test');
  r = await burner.round();
  assert.equal(r.ok, false);
  assert.equal(burner.status().recent.length, 1);

  // The switch is in the database: a new burner (a restart) sees it.
  assert.equal(make().status().running, false);
  burner.start('test');
  assert.equal(make().status().running, true);
});

test('the burner refuses to start with a missing or wrong key, but a test run needs none', async () => {
  const me = wallet();
  const c = coin('curve', me.address, { vault: 40_000_000 });
  const { rpc } = chainWith(c, me.address);
  const base = { db: openDb(':memory:'), rpc, owner: me.address, mint: c.mint, price: async () => 200, explorer: null, log: () => {} };

  const wrong = createBurner({ ...base, secret: wallet().secret });
  assert.match(wrong.status().problem, /key of .* not the developer wallet/);
  assert.throws(() => wrong.start('test'), BurnError);
  assert.equal(wrong.status().running, false);

  const keyless = createBurner({ ...base, secret: '' });
  assert.match(keyless.status().problem, /DEV_WALLET_SECRET/);
  const t = await keyless.test();
  assert.equal(t.ok, true, t.note);
  assert.equal(t.dryRun, true);
  assert.equal(keyless.status().recent.length, 0); // a test run sends nothing

  const noMint = createBurner({ ...base, mint: '', secret: me.secret });
  assert.match(noMint.status().problem, /BURN_MINT/);
});

test('roundOutcome reads what a confirmed round claimed and spent', () => {
  // 0.1 SOL claimed into the wallet, 0.097 spent by the buy, a 0.002 token
  // account made, 0.000025 network fee: the wallet ends 0.000975 up.
  const owner = 'Own111111111111111111111111111111111111111';
  const wsol = 'Wso111111111111111111111111111111111111111';
  const ata = 'Ata111111111111111111111111111111111111111';
  const tx = {
    transaction: { message: { accountKeys: [{ pubkey: owner }, { pubkey: wsol }, { pubkey: ata }] } },
    meta: {
      fee: 25_000,
      preBalances: [10_000_000, 0, 0],
      postBalances: [10_975_000, 0, 2_000_000],
      innerInstructions: [
        { index: 1, instructions: [{ program: 'system', parsed: { type: 'transfer', info: { source: 'Vault', destination: owner, lamports: 100_000_000 } } }] },
        { index: 2, instructions: [
          { program: 'system', parsed: { type: 'transfer', info: { source: owner, destination: 'Curve', lamports: 96_000_000 } } },
          { program: 'system', parsed: { type: 'transfer', info: { source: owner, destination: 'FeeRecipient', lamports: 1_000_000 } } },
        ] },
      ],
    },
  };
  const out = roundOutcome(tx, { owner, wsol, ownerAta: ata, buyIndex: 2 });
  assert.deepEqual(out, { kept: 975_000, spent: 97_000_000, fee: 25_000, rent: 2_000_000, claimed: 100_000_000 });
});
