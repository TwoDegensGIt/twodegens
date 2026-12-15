// Buyback and burn: the developer wallet's pump.fun creator fees, claimed
// once they are worth BURN_MIN_USD ($5), spent on our own coin, and every
// token bought burned. Each round is one transaction, so all of it happens
// or none of it does:
//   1. Claim. Newer trades leave the creator's cut on the coin's bonding
//      curve or PumpSwap pool, so those are swept into the creator vaults
//      first (pump.fun lets anyone do that). Then both vaults are collected:
//      pump's (SOL) and PumpSwap's (wSOL, for coins that have graduated).
//   2. Buy the coin with it: on its bonding curve, or on PumpSwap once it has
//      graduated. An exact number of tokens, for at most what was claimed.
//   3. Burn exactly that many tokens with the token program. Tokens the
//      wallet already held are never touched.
// The network fee and the wallet's token account (made once) come out of
// the claimed fees, so the wallet's own SOL is never spent. A buy is quoted
// a little under the budget, in case the price moves; what it doesn't use
// is carried over to the next round, so in the end every lamport claimed
// is spent on the coin.
//
// No program of our own: pump.fun's programs (built with its SDK) and the
// SPL token programs only. The developer wallet signs. Its key comes from
// DEV_WALLET_SECRET, stays in this process, and is never logged or sent.
//
// Start and stop: the running flag lives in the database, so it survives a
// restart, and the admin page (/burn) or `npm run burn` can flip it at any
// moment. A round already sent can't be called back; nothing new starts.

import { randomUUID } from 'node:crypto';
import { encode, decode } from './base58.js';
import {
  buildTx, signTx, serializeTx, txId, computeUnitLimit, computeUnitPrice, loadedAccountsLimit, keypairFromSeed,
  maxSizeFor, transfer, LAMPORTS_PER_SIGNATURE, MAX_TX_BYTES,
} from './tx.js';
import { isLanded } from './rpc.js';
import { atomic } from './db.js';
import { pump, pk, str, plain, fetchAccounts } from './pumpsdk.js';

export const DEV_WALLET = process.env.DEV_WALLET || '2iCyZGUxVgcfJPBj3kSjwwe5PX98RgZDxSomfnLk6umN';
const WSOL = 'So11111111111111111111111111111111111111112';

// The test run gets plenty of compute; the real round asks for what it used
// plus 25%.
const PROBE_UNITS = 1_000_000;
const unitsFor = (used) => Math.min(1_400_000, Math.ceil(used * 1.25));
const LOADED_BYTES = 64 * 1024 * 1024; // a v1 transaction must say (see lib/launch.js)
const RENT_GUESS = 2_100_000; // a token account, for the test run; the real figure comes from it
const MIN_SPEND = 1_000_000; // 0.001 SOL: less isn't worth a round

export class BurnError extends Error {}

const sol = (lamports) => (lamports / 1e9).toFixed(4).replace(/\.?0+$/, '');
const short = (a) => `${a.slice(0, 4)}…${a.slice(-4)}`;
const num = (bn) => (bn ? Number(bn.toString()) : 0);

// ---------- The key ----------

// DEV_WALLET_SECRET: the private key as Phantom, Solflare or Backpack export
// it (base58), or a solana-keygen file's JSON array. Errors never repeat it.
export function parseSecret(text) {
  const t = String(text ?? '').trim();
  let bytes;
  try {
    bytes = t.startsWith('[') ? Uint8Array.from(JSON.parse(t)) : decode(t);
  } catch {
    throw new BurnError("DEV_WALLET_SECRET isn't a private key this can read: paste the wallet's exported private key (base58), or a solana-keygen JSON array.");
  }
  if (bytes.length !== 64 && bytes.length !== 32) {
    throw new BurnError(`DEV_WALLET_SECRET should be 64 bytes (a private key), not ${bytes.length}.`);
  }
  const keypair = keypairFromSeed(Buffer.from(bytes.subarray(0, 32)));
  if (bytes.length === 64 && encode(bytes.subarray(32)) !== keypair.address) {
    throw new BurnError("DEV_WALLET_SECRET isn't a whole private key: its two halves don't match.");
  }
  return keypair;
}

// ---------- What there is to claim ----------

const rents = new Map();
async function rentFor(rpc, bytes) {
  if (!rents.has(bytes)) rents.set(bytes, await rpc.call('getMinimumBalanceForRentExemption', [bytes]));
  return rents.get(bytes);
}

// Everything a round needs, read from chain in two calls.
export async function readBurnState(rpc, { owner, mint }) {
  const { sdk, swap, spl } = pump();
  const O = pk(owner);
  const M = pk(mint);
  const SOL = spl.NATIVE_MINT;
  const TOKEN = spl.TOKEN_PROGRAM_ID;
  const keys = {
    curve: sdk.bondingCurvePda(M),
    pool: sdk.canonicalPumpPoolPda(M),
    vault: sdk.creatorVaultPda(O), // pump: SOL
    ammAuthority: swap.coinCreatorVaultAuthorityPda(O),
    wsol: spl.getAssociatedTokenAddressSync(SOL, O, true, TOKEN),
  };
  keys.ammVault = swap.coinCreatorVaultAtaPda(keys.ammAuthority, SOL, TOKEN); // PumpSwap: wSOL
  const [mintAcc, curveAcc, poolAcc, vaultAcc, ammVaultAcc, wsolAcc, globalAcc, feeAcc, ammGlobalAcc, ammFeeAcc] =
    await fetchAccounts(rpc, [
      M, keys.curve, keys.pool, keys.vault, keys.ammVault, keys.wsol,
      sdk.GLOBAL_PDA, sdk.PUMP_FEE_CONFIG_PDA, swap.GLOBAL_CONFIG_PDA, swap.PUMP_AMM_FEE_CONFIG_PDA,
    ]);
  if (!mintAcc) throw new BurnError(`No coin at ${short(mint)} on-chain. Check BURN_MINT.`);
  const tokenProgram = mintAcc.owner;
  if (!tokenProgram.equals(spl.TOKEN_PROGRAM_ID) && !tokenProgram.equals(spl.TOKEN_2022_PROGRAM_ID)) {
    throw new BurnError(`${short(mint)} isn't a token mint. Check BURN_MINT.`);
  }
  const mintInfo = spl.unpackMint(M, mintAcc, tokenProgram);
  const curve = curveAcc ? sdk.PUMP_SDK.decodeBondingCurve(curveAcc) : null;
  const pool = poolAcc ? swap.PUMP_AMM_SDK.decodePool(poolAcc) : null;
  const phase = curve && !curve.complete ? 'curve' : pool ? 'amm' : null;
  if (!phase) throw new BurnError(`${short(mint)} has no pump.fun bonding curve or PumpSwap pool.`);
  const quoteMint = phase === 'curve' ? curve.quoteMint : pool.quoteMint;
  if (quoteMint && !quoteMint.equals(SOL) && !quoteMint.equals(pk('11111111111111111111111111111111'))) {
    throw new BurnError('Only coins paired with SOL can be bought back.');
  }
  const feesTo = phase === 'curve' ? curve.creator : pool.coinCreator;

  const ownerAta = spl.getAssociatedTokenAddressSync(M, O, true, tokenProgram);
  const [ataAcc, baseAcc, quoteAcc] = await fetchAccounts(rpc, [
    ownerAta, ...(phase === 'amm' ? [pool.poolBaseTokenAccount, pool.poolQuoteTokenAccount] : []),
  ]);
  const tokenAmount = (key, acc, program) => (acc ? BigInt(spl.unpackAccount(key, acc, program).amount) : 0n);
  const vaultRent = vaultAcc ? await rentFor(rpc, vaultAcc.data.length) : 0;
  const claim = {
    vault: vaultAcc ? Math.max(0, vaultAcc.lamports - vaultRent) : 0,
    curveBucket: curve && curve.creator.equals(O) ? num(curve.creatorFee) : 0,
    ammVault: Number(tokenAmount(keys.ammVault, ammVaultAcc, TOKEN)),
    poolBucket: pool && pool.coinCreator.equals(O) ? num(pool.creatorFees) : 0,
  };
  claim.total = claim.vault + claim.curveBucket + claim.ammVault + claim.poolBucket;

  return {
    owner: str(owner), mint: str(mint), O, M, keys, phase, tokenProgram, mintInfo,
    baseMintRaw: spl.MintLayout.decode(mintAcc.data.subarray(0, spl.MintLayout.span)),
    curve, pool, poolAcc, ammVaultAcc, wsolAcc, ataAcc, ownerAta,
    wsolAmount: Number(tokenAmount(keys.wsol, wsolAcc, TOKEN)),
    heldTokens: tokenAmount(ownerAta, ataAcc, tokenProgram),
    poolBase: baseAcc ? new (pump().BN)(spl.unpackAccount(pool.poolBaseTokenAccount, baseAcc, tokenProgram).amount.toString()) : null,
    poolQuote: quoteAcc ? new (pump().BN)(spl.unpackAccount(pool.poolQuoteTokenAccount, quoteAcc, TOKEN).amount.toString()) : null,
    global: globalAcc && sdk.PUMP_SDK.decodeGlobal(globalAcc),
    feeConfig: feeAcc && sdk.PUMP_SDK.decodeFeeConfig(feeAcc),
    ammGlobal: ammGlobalAcc && swap.PUMP_AMM_SDK.decodeGlobalConfig(ammGlobalAcc),
    ammFee: ammFeeAcc && swap.PUMP_AMM_SDK.decodeFeeConfig(ammFeeAcc),
    claim,
    feesTo: str(feesTo),
    feesToUs: feesTo.equals(O),
  };
}

// ---------- The transaction ----------

const isClose = (ix) => ix.programId === pump().spl.TOKEN_PROGRAM_ID.toBase58() && ix.data[0] === 9;

// Claim, buy, burn: every instruction in order. budget: the most the buy
// may spend; spend: what it is quoted for.
async function roundInstructions(st, { budget, spend }) {
  const { sdk, swap, spl, BN } = pump();
  const { O, M, keys, claim, phase, tokenProgram } = st;
  const SOL = spl.NATIVE_MINT;
  const TOKEN = spl.TOKEN_PROGRAM_ID;
  const out = [];

  // 1. Claim.
  if (claim.curveBucket > 0) {
    out.push(plain(await sdk.PUMP_SDK.sweepCreatorFeeInstruction({ payer: O, mint: M, creator: O, quoteMint: SOL, quoteTokenProgram: TOKEN })));
  }
  if (claim.poolBucket > 0) {
    out.push(plain(await sdk.PUMP_SDK.sweepPoolCreatorFeeInstruction({ payer: O, mint: M, coinCreator: O, quoteMint: SOL, quoteTokenProgram: TOKEN })));
  }
  if (claim.vault + claim.curveBucket > 0) {
    out.push(plain(await sdk.PUMP_SDK.offlinePumpProgram.methods.collectCreatorFee().accountsPartial({ creator: O }).instruction()));
  }
  const ammClaim = claim.ammVault + claim.poolBucket;
  let wsolMade = false;
  if (ammClaim > 0) {
    const list = (await swap.PUMP_AMM_SDK.collectCoinCreatorFee({
      coinCreator: O, quoteMint: SOL, quoteTokenProgram: TOKEN,
      coinCreatorVaultAuthority: keys.ammAuthority, coinCreatorVaultAta: keys.ammVault, coinCreatorTokenAccount: keys.wsol,
      coinCreatorVaultAtaAccountInfo: st.ammVaultAcc, coinCreatorTokenAccountInfo: st.wsolAcc,
    }, O)).map(plain);
    // On PumpSwap the buy pays in wSOL: keep it wrapped until the end.
    if (phase === 'amm' && isClose(list.at(-1))) list.pop();
    wsolMade = true;
    out.push(...list);
  }

  // 2. Buy.
  if (!st.ataAcc) out.push(plain(spl.createAssociatedTokenAccountIdempotentInstruction(O, st.ownerAta, O, M, tokenProgram)));
  let tokens;
  let buyIndex;
  if (phase === 'curve') {
    const amount = sdk.getBuyTokenAmountFromSolAmount({
      global: st.global, feeConfig: st.feeConfig, mintSupply: new BN(st.mintInfo.supply.toString()),
      bondingCurve: st.curve, amount: new BN(spend), quoteMint: SOL,
    });
    tokens = BigInt(amount.toString());
    buyIndex = out.length;
    out.push(plain(await sdk.PUMP_SDK.getBuyInstructionRaw({
      user: O, mint: M, creator: st.curve.creator, amount, solAmount: new BN(budget),
      feeRecipient: sdk.getFeeRecipient(st.global, st.curve.isMayhemMode), tokenProgram,
    })));
  } else {
    if (!wsolMade && !st.wsolAcc) out.push(plain(spl.createAssociatedTokenAccountIdempotentInstruction(O, keys.wsol, O, SOL, TOKEN)));
    const wrap = budget - ammClaim - st.wsolAmount;
    if (wrap > 0) out.push(transfer(st.owner, keys.wsol.toBase58(), wrap), plain(spl.createSyncNativeInstruction(keys.wsol)));
    const pool = st.pool;
    const quote = swap.buyQuoteInput({
      quote: new BN(spend), slippage: 0, baseReserve: st.poolBase, quoteReserve: st.poolQuote,
      virtualQuoteReserves: pool.virtualQuoteReserves, globalConfig: st.ammGlobal, baseMintAccount: st.baseMintRaw,
      baseMint: M, coinCreator: pool.coinCreator, creator: pool.creator, feeConfig: st.ammFee, quoteMint: SOL,
      isMayhemMode: pool.isMayhemMode, creatorFeeBps: pool.creatorFeeBps, quoteTransferFee: null, tradeV2: false,
    });
    tokens = BigInt(quote.base.toString());
    const state = {
      globalConfig: st.ammGlobal, feeConfig: st.ammFee, poolKey: keys.pool, poolAccountInfo: st.poolAcc, pool,
      poolBaseAmount: st.poolBase, poolQuoteAmount: st.poolQuote, baseTokenProgram: tokenProgram, quoteTokenProgram: TOKEN,
      baseMint: M, baseMintAccount: st.baseMintRaw, user: O, userBaseTokenAccount: st.ownerAta, userQuoteTokenAccount: keys.wsol,
      userBaseAccountInfo: st.ataAcc, userQuoteAccountInfo: st.wsolAcc, quoteTransferFee: null,
    };
    // Only PumpSwap's own instructions: the wSOL around them is set up here.
    const amm = (await swap.PUMP_AMM_SDK.buyInstructions(state, quote.base, new BN(budget)))
      .filter((ix) => ix.programId.equals(sdk.PUMP_AMM_PROGRAM_ID))
      .map(plain);
    buyIndex = out.length + amm.length - 1; // the buy comes last (after any pool upkeep)
    out.push(...amm);
  }
  if (tokens <= 0n) throw new BurnError('Too little to buy a single token.');

  // 3. Burn exactly what was bought.
  out.push(plain(spl.createBurnCheckedInstruction(st.ownerAta, M, O, tokens, st.mintInfo.decimals, [], tokenProgram)));
  // Unwrap whatever wSOL the buy didn't use.
  if (phase === 'amm') out.push(plain(spl.createCloseAccountInstruction(keys.wsol, O, O, [], TOKEN)));
  return { list: out, tokens, buyIndex };
}

// Builds a round, unsigned. Test-runs it once (nothing sent, nothing paid)
// to find its compute and the token account's rent, and to check that it
// burns exactly what it buys. carry: SOL left over from earlier rounds.
export async function prepareBurn({ rpc, state: st, carry = 0, slippageBps = 200, microLamports = 100_000 }) {
  if (!st.feesToUs) throw new BurnError(`pump.fun pays this coin's creator fees to ${short(st.feesTo)}, not the developer wallet.`);
  const latest = await rpc.latestBlockhash();
  const build = async (units, rent) => {
    const fee = LAMPORTS_PER_SIGNATURE + Math.ceil((units * microLamports) / 1e6);
    const budget = st.claim.total + carry - fee - rent;
    if (budget < MIN_SPEND) {
      throw new BurnError(`Not enough to buy with yet: ${sol(st.claim.total + carry)} SOL waiting, and ${sol(fee + rent)} SOL of it would go to the network fee${rent ? ' and the token account' : ''}.`);
    }
    const spend = Math.floor((budget * (10_000 - slippageBps)) / 10_000);
    const { list, tokens, buyIndex } = await roundInstructions(st, { budget, spend });
    const head = [computeUnitLimit(units), computeUnitPrice(microLamports)];
    let tx = buildTx({ payer: st.owner, instructions: [...head, ...list], blockhash: latest.blockhash });
    let version = 'legacy';
    if (serializeTx(tx).length > MAX_TX_BYTES) {
      // Too big for a legacy transaction: v1 (the compute settings become
      // part of its header, so the instructions move up by two).
      version = 1;
      tx = buildTx({ payer: st.owner, instructions: [...head, loadedAccountsLimit(LOADED_BYTES), ...list], blockhash: latest.blockhash, version });
    }
    const size = serializeTx(tx).length;
    if (size > maxSizeFor(version)) throw new BurnError(`The round came out too big (${size} bytes).`);
    return { tx, fee, rent, budget, spend, tokens, version, size, buyIndex: version === 1 ? buyIndex : buyIndex + head.length };
  };

  const probe = await build(PROBE_UNITS, st.ataAcc ? 0 : RENT_GUESS);
  const watch = [st.owner, st.keys.wsol.toBase58(), st.ownerAta.toBase58()];
  const sim = await rpc.simulate(serializeTx(probe.tx).toString('base64'), { accounts: watch });
  if (sim.err) throw new BurnError(burnError(sim));
  // Bought and burned: the wallet holds the same number of tokens after.
  // (The local test chain runs no token program, so it has no data to check.)
  const after = sim.accounts?.[2];
  if (after?.data?.[0] && after.owner === st.tokenProgram.toBase58()) {
    const { spl } = pump();
    const held = spl.unpackAccount(st.ownerAta, { data: Buffer.from(after.data[0], 'base64'), owner: st.tokenProgram, lamports: after.lamports, executable: false }, st.tokenProgram).amount;
    if (BigInt(held) !== st.heldTokens) throw new BurnError("The test run didn't burn exactly what it bought. Nothing was sent.");
  }
  const rent = st.ataAcc ? 0 : after?.lamports ?? RENT_GUESS;
  const units = unitsFor(sim.unitsConsumed || PROBE_UNITS);
  const round = await build(units, rent);
  return {
    ...round,
    lastValid: latest.lastValidBlockHeight,
    units: { used: sim.unitsConsumed ?? null, limit: units },
    phase: st.phase,
    claimed: st.claim.total,
    carry,
  };
}

// Why a test run failed, in words that say what to do.
export function burnError(sim) {
  const logs = (sim.logs ?? []).join('\n');
  const text = `${JSON.stringify(sim.err)} ${logs}`;
  const idx = sim.err?.InstructionError?.[0];
  if (/InsufficientFundsForFee|AccountNotFound|InsufficientFundsForRent/.test(text)) {
    return 'The developer wallet needs a little SOL of its own (0.01 is plenty): the network fee is paid up front, then taken back out of the fees.';
  }
  if (/TooMuchSolRequired|ExceededSlippage|slippage/i.test(text)) return 'The price moved during the test run. It tries again next round.';
  if (/CreatorFeesNotSwept/.test(text)) return 'New fees came in while the round was being built. It tries again next round.';
  if (/ComputationalBudgetExceeded|exceeded CUs/i.test(text)) return 'The round needs more compute than a transaction can have.';
  if (/insufficient lamports|insufficient funds/i.test(text)) return "The claimed fees didn't cover the buy. It tries again next round.";
  return `pump.fun refused the test run${idx !== undefined ? ` (step ${idx + 1})` : ''}. Nothing was sent.`;
}

// What a confirmed round really did, from its transaction: the change in
// the wallet's SOL (and wSOL), and what the buy paid out.
export function roundOutcome(tx, { owner, wsol, ownerAta, buyIndex }) {
  const keys = tx.transaction.message.accountKeys.map((k) => (typeof k === 'string' ? k : k.pubkey));
  const delta = (address) => {
    const i = keys.indexOf(address);
    return i < 0 ? 0 : tx.meta.postBalances[i] - tx.meta.preBalances[i];
  };
  const kept = delta(owner) + delta(wsol); // lamports the wallet holds more (or less) after
  let spent = 0;
  for (const inner of tx.meta.innerInstructions ?? []) {
    if (inner.index !== buyIndex) continue;
    for (const ix of inner.instructions) {
      const info = ix.parsed?.info;
      if (!info) continue;
      if (ix.program === 'system' && ix.parsed.type === 'transfer' && info.source === owner) spent += Number(info.lamports);
      if (ix.program?.startsWith('spl-token') && /^transfer/.test(ix.parsed.type) && info.source === wsol) {
        spent += Number(info.tokenAmount?.amount ?? info.amount ?? 0);
      }
    }
  }
  const fee = tx.meta.fee ?? 0;
  const rent = Math.max(0, delta(ownerAta));
  // Everything that came in = what is left + what went out.
  return { kept, spent, fee, rent, claimed: kept + spent + fee + rent };
}

// ---------- SOL price ----------

// SOL in dollars, from Jupiter (the same API the market data uses). Cached a
// minute; a price older than 10 minutes is no price.
export function createSolPrice({ url = process.env.JUPITER_TOKENS_URL || 'https://lite-api.jup.ag/tokens/v2/search' } = {}) {
  let cached = null;
  let at = 0;
  return async function solUsd() {
    if (cached && Date.now() - at < 60_000) return cached;
    try {
      const res = await fetch(`${url}?query=${WSOL}`, { signal: AbortSignal.timeout(8000) });
      const list = await res.json();
      const token = (Array.isArray(list) ? list : []).find((t) => t.id === WSOL);
      if (token && Number.isFinite(token.usdPrice) && token.usdPrice > 0) {
        cached = token.usdPrice;
        at = Date.now();
      }
    } catch {
      /* keep the last one */
    }
    return cached && Date.now() - at < 600_000 ? cached : null;
  };
}

// ---------- The burner ----------

export function createBurner({
  db, rpc, owner = DEV_WALLET, secret = '', mint = '', minUsd = 5, slippageBps = 200, microLamports = 100_000,
  checkMs = 60_000, pollMs = 5000, price = createSolPrice(), explorer = 'https://solscan.io', log = (m) => console.log(`[burn] ${m}`),
}) {
  const q = {
    get: db.prepare('SELECT value FROM settings WHERE key = ?'),
    set: db.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'),
    add: db.prepare(`INSERT INTO burns (id, mint, signature, last_valid, status, phase, claimed, budget, tokens, carry_before, sol_usd, record, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'sent', ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    done: db.prepare('UPDATE burns SET status = ?, claimed = ?, spent = ?, carry_after = ?, error = NULL, updated_at = ? WHERE id = ? AND status = \'sent\''),
    fail: db.prepare('UPDATE burns SET status = ?, error = ?, updated_at = ? WHERE id = ? AND status = \'sent\''),
    open: db.prepare("SELECT * FROM burns WHERE status = 'sent' ORDER BY created_at"),
    recent: db.prepare('SELECT * FROM burns ORDER BY created_at DESC LIMIT ?'),
    totals: db.prepare("SELECT COUNT(*) AS rounds, COALESCE(SUM(claimed), 0) AS claimed, COALESCE(SUM(spent), 0) AS spent FROM burns WHERE status = 'confirmed' AND mint = ?"),
    tokens: db.prepare("SELECT tokens FROM burns WHERE status = 'confirmed' AND mint = ?"),
  };
  const setting = (key, fallback = null) => q.get.get(key)?.value ?? fallback;
  const save = (key, value) => q.set.run(key, String(value), Date.now());
  const carry = () => Number(setting('burn.carry', '0')) || 0;

  // What stops it from running at all, in words for the admin page.
  let keypair = null;
  let problem = null;
  if (!mint) problem = 'Set BURN_MINT to our coin\'s address (its CA).';
  else if (!secret) problem = "Put the developer wallet's private key in .env as DEV_WALLET_SECRET.";
  else {
    try {
      keypair = parseSecret(secret);
      if (keypair.address !== owner) {
        problem = `DEV_WALLET_SECRET is the key of ${short(keypair.address)}, not the developer wallet ${short(owner)}.`;
        keypair = null;
      }
    } catch (err) {
      problem = err.message;
    }
  }

  let busy = null; // 'checking' | 'sending' | 'confirming'
  let last = null; // the latest check: { at, claimable, usd, solUsd, phase, note }
  let lastAt = 0;
  let timer = null;

  const running = () => setting('burn.running', '0') === '1';
  const note = (text, extra = {}) => {
    last = { ...(last ?? {}), ...extra, at: Date.now(), note: text };
  };

  function view(row) {
    const record = JSON.parse(row.record || '{}');
    return {
      id: row.id, signature: row.signature, status: row.status, phase: row.phase, at: row.created_at,
      claimed: row.claimed, budget: row.budget, spent: row.spent, tokens: row.tokens, decimals: record.decimals ?? 6,
      solUsd: row.sol_usd, error: row.error, url: explorer ? `${explorer}/tx/${row.signature}` : null,
    };
  }

  function status() {
    const totals = mint ? q.totals.get(mint) : { rounds: 0, claimed: 0, spent: 0 };
    const tokens = mint ? q.tokens.all(mint).reduce((sum, r) => sum + BigInt(r.tokens), 0n) : 0n;
    return {
      owner, mint: mint || null, minUsd, slippageBps, checkSeconds: Math.round(checkMs / 1000),
      running: running(), problem, keyLoaded: !!keypair, busy, last, carry: carry(),
      changed: JSON.parse(setting('burn.changed', 'null')),
      totals: { rounds: totals.rounds, claimed: totals.claimed, spent: totals.spent, tokens: tokens.toString() },
      recent: q.recent.all(20).map(view),
    };
  }

  function setRunning(on, by = 'unknown') {
    if (on && problem) throw new BurnError(problem);
    save('burn.running', on ? '1' : '0');
    save('burn.changed', JSON.stringify({ running: on, by, at: Date.now() }));
    if (on) lastAt = 0; // check straight away
    log(`${on ? 'started' : 'stopped'} by ${by}`);
    return status();
  }

  // Rounds sent but not yet known to have landed (also after a restart).
  async function settleOpen() {
    for (const row of q.open.all()) await settle(row);
    return q.open.all().length;
  }

  async function settle(row, { waitMs = 0 } = {}) {
    const until = Date.now() + waitMs;
    for (;;) {
      const [st] = await rpc.statuses([row.signature]);
      if (st?.err) {
        q.fail.run('failed', JSON.stringify(st.err), Date.now(), row.id);
        log(`round ${row.id} failed on-chain: ${JSON.stringify(st.err)}`);
        return 'failed';
      }
      if (isLanded(st)) {
        const tx = await rpc.transaction(row.signature);
        if (tx?.meta) {
          const record = JSON.parse(row.record);
          const out = roundOutcome(tx, record);
          const carryAfter = Math.max(0, row.carry_before + out.kept);
          atomic(db, () => {
            q.done.run('confirmed', out.claimed, out.spent, carryAfter, Date.now(), row.id);
            save('burn.carry', carryAfter);
          });
          log(`burned ${row.tokens} raw units for ${sol(out.spent)} SOL (claimed ${sol(out.claimed)}): ${row.signature}`);
          return 'confirmed';
        }
      } else if (!st && (await rpc.blockHeight()) > row.last_valid) {
        // Past its blockhash and never seen: it can't land any more.
        q.fail.run('expired', 'It never landed. Nothing was spent.', Date.now(), row.id);
        log(`round ${row.id} expired`);
        return 'expired';
      }
      if (Date.now() >= until) return 'sent';
      await new Promise((r) => setTimeout(r, 2000));
    }
  }

  // One check: claim, buy and burn if the fees are worth minUsd. With
  // dryRun, it builds and test-runs the round but sends nothing (it works
  // without the key: a test run needs no signature).
  async function round({ dryRun = false } = {}) {
    if (busy) return { ok: false, note: 'A round is already under way.' };
    if (!mint) return { ok: false, note: problem };
    busy = 'checking';
    try {
      if (!dryRun && (await settleOpen()) > 0) {
        note('Waiting for the last round to land.');
        return { ok: false, note: last.note };
      }
      const st = await readBurnState(rpc, { owner, mint });
      const solUsd = await price();
      const usd = solUsd ? (st.claim.total / 1e9) * solUsd : null;
      last = { at: Date.now(), claimable: st.claim.total, usd, solUsd, phase: st.phase, note: null };
      if (!st.feesToUs) {
        note(`pump.fun pays this coin's creator fees to ${short(st.feesTo)}, not the developer wallet.`);
        return { ok: false, note: last.note };
      }
      if (!solUsd) {
        note('No SOL price right now. Trying again soon.');
        if (!dryRun) return { ok: false, note: last.note };
      } else if (usd < minUsd && !dryRun) {
        note(`Waiting for $${minUsd.toFixed(2)} in fees: $${usd.toFixed(2)} so far.`);
        return { ok: false, note: last.note };
      }
      const startCarry = carry();
      const p = await prepareBurn({ rpc, state: st, carry: startCarry, slippageBps, microLamports });
      const summary = {
        phase: p.phase, claimed: p.claimed, carry: p.carry, fee: p.fee, rent: p.rent, budget: p.budget,
        tokens: p.tokens.toString(), decimals: st.mintInfo.decimals, units: p.units, size: p.size, version: p.version,
      };
      if (dryRun) {
        const worth = usd === null ? 'no SOL price' : usd >= minUsd ? 'enough to burn now' : `not enough yet ($${usd.toFixed(2)} of $${minUsd.toFixed(2)})`;
        note(`Test run passed: would spend ${sol(p.budget)} SOL and burn what it buys. Fees waiting: ${worth}. Nothing was sent.`);
        return { ok: true, dryRun: true, summary, note: last.note };
      }
      // Stopped while this was being built: send nothing.
      if (!running()) {
        note('Stopped.');
        return { ok: false, note: last.note };
      }
      if (!keypair) throw new BurnError(problem ?? 'No key.');
      signTx(p.tx, keypair);
      const signature = txId(p.tx);
      const id = randomUUID().slice(0, 8);
      // Written down before it is sent: a restart finds out how it ended.
      q.add.run(id, mint, signature, p.lastValid, p.phase, p.claimed, p.budget, p.tokens.toString(), startCarry, solUsd,
        JSON.stringify({ owner, wsol: st.keys.wsol.toBase58(), ownerAta: st.ownerAta.toBase58(), buyIndex: p.buyIndex, decimals: st.mintInfo.decimals }),
        Date.now(), Date.now());
      busy = 'sending';
      try {
        await rpc.send(serializeTx(p.tx).toString('base64'));
      } catch (err) {
        // Refused before it ran (preflight): it never lands. Otherwise
        // (a timeout, say) it may still land, and settle() finds out.
        if (err?.data?.err || /simulation failed|preflight/i.test(err?.message ?? '')) {
          q.fail.run('failed', err.message, Date.now(), id);
          throw new BurnError(`The RPC refused the round: ${err.message}`);
        }
      }
      busy = 'confirming';
      note(`Sent: claiming ${sol(p.claimed)} SOL, buying and burning.`);
      const outcome = await settle(q.open.all().find((r) => r.id === id), { waitMs: 90_000 });
      note(outcome === 'confirmed' ? 'Burned. Waiting for the next $' + minUsd.toFixed(2) + '.' : `Last round ${outcome}.`);
      return { ok: outcome === 'confirmed', outcome, signature, summary, note: last.note };
    } catch (err) {
      const message = err instanceof BurnError ? err.message : `Something went wrong: ${err.message}`;
      if (!(err instanceof BurnError)) log(err.stack ?? err.message);
      note(message);
      return { ok: false, note: message };
    } finally {
      busy = null;
      lastAt = Date.now();
    }
  }

  async function poll() {
    if (busy) return;
    try {
      if (running() && !problem && Date.now() - lastAt >= checkMs) await round();
      else if (q.open.all().length) {
        busy = 'confirming';
        try {
          await settleOpen();
        } finally {
          busy = null;
        }
      }
    } catch (err) {
      log(err.message);
    }
  }

  return {
    status,
    start: (by) => setRunning(true, by),
    stop: (by) => setRunning(false, by),
    test: () => round({ dryRun: true }),
    round,
    poll,
    // Starts the loop. It only claims while running is on, but it always
    // finishes off rounds a restart left in flight.
    boot() {
      if (problem && mint) log(problem);
      timer ??= setInterval(poll, pollMs);
      timer.unref?.();
      poll();
    },
    close() {
      clearInterval(timer);
      timer = null;
    },
  };
}
