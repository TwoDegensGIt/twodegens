// The pump.fun launch: one transaction that both devs sign, so the coin is
// made, bought and split in one go, or not at all. No program of our own:
// every instruction is a plain call to pump.fun's programs (built with its
// official SDK, @pump-fun/pump-sdk), the System Program or the SPL token
// programs.
//
// Dev A (the first to turn their key) is the coin's creator and pays the
// network fee; dev B is the partner. In order:
//   1. B sends A exactly half of what the launch costs in all: the dev buy,
//      the 1% platform fee, the rent for the new accounts and the network
//      fee. The amount is found by simulating the launch first.
//   2. A pays the 1% of the dev buy to the TwoDegens wallet.
//   3. create_v2 makes the coin with A as creator (mayhem mode and holder
//      rewards are set here, for good).
//   4. The creator fees: split 50/50 between A and B, or 100% to a charity's
//      donation account, with pump.fun's fee sharing. It is set inside the
//      same transaction, so the creator can't get there first and keep them,
//      and pump.fun lets the split be set only once.
//      "holders": the coin is made with holder rewards on instead.
//   5. The dev buy, all at once (both halves get the same price), then half
//      the tokens go to B.
//
// That is about 40 accounts: too many for a legacy or v0 transaction
// (1232 bytes), so it is a v1 transaction (SIMD-0385: 4096 bytes, 64
// accounts, live on mainnet since September 2026).
//
// Coins paired with SOL only, for now: a token pair needs the dev buy in
// that token, so each dev would have to hold it (see README, "Open decisions").

import { readFileSync } from 'node:fs';
import {
  buildTx, signTx, serializeTx, decodeTx, transfer, computeUnitLimit, computeUnitPrice, loadedAccountsLimit,
  keypairFromSeed, maxSizeFor, verifySignature, RENT_EXEMPT_MINIMUM,
} from './tx.js';
import { pump as libs, pk, plain } from './pumpsdk.js';

export const LAUNCH_TX_VERSION = 1;
// Compute: the test run gets plenty, then the real launch asks for what the
// test run used plus 25% (it varies a little run to run). On mainnet: holders
// ~220k, split ~360-410k, more with mayhem mode or a charity.
const PROBE_UNITS = 1_400_000;
const unitsFor = (used) => Math.min(PROBE_UNITS, Math.ceil(used * 1.25));
// The account data it may load (pump's programs, the token programs...).
// A v1 transaction must say; mainnet's own launches ask for 64 MiB.
export const LAUNCH_LOADED_BYTES = 64 * 1024 * 1024;
const TOKEN_DECIMALS = 6; // every pump.fun coin
const FEE_BPS = 100; // 1% of the dev buy to the platform

// What the dev buy comes to, in lamports. The 1% comes out of the buy,
// never on top of it.
export function launchAmounts(buySol) {
  const total = Math.round((Number(buySol) || 0) * 1e9);
  const fee = Math.floor((total * FEE_BPS) / 10_000);
  return { total, fee, curve: total - fee };
}

// ---------- pump.fun's on-chain settings ----------

// The two accounts every launch reads: pump's Global (fees, curve shape,
// who gets the protocol fee) and its FeeConfig. Cached for a minute.
export function pumpAddresses() {
  const { sdk } = libs();
  return { global: sdk.GLOBAL_PDA.toBase58(), feeConfig: sdk.PUMP_FEE_CONFIG_PDA.toBase58() };
}

export function decodePumpState(accounts) {
  const { sdk, web3 } = libs();
  const a = pumpAddresses();
  const info = (raw) => ({ data: Buffer.from(raw.data, 'base64'), owner: new web3.PublicKey(raw.owner), lamports: raw.lamports, executable: false });
  if (!accounts[a.global] || !accounts[a.feeConfig]) throw new Error("pump.fun's settings could not be read.");
  return {
    global: sdk.PUMP_SDK.decodeGlobal(info(accounts[a.global])),
    feeConfig: sdk.PUMP_SDK.decodeFeeConfig(info(accounts[a.feeConfig])),
  };
}

export function createPumpState(rpc, { ttlMs = 60_000 } = {}) {
  let cached = null;
  let at = 0;
  return async function pumpState() {
    if (cached && Date.now() - at < ttlMs) return cached;
    const a = pumpAddresses();
    const { value } = await rpc.call('getMultipleAccounts', [[a.global, a.feeConfig], { encoding: 'base64' }]);
    const accounts = {};
    [a.global, a.feeConfig].forEach((addr, i) => {
      if (value[i]) accounts[addr] = { owner: value[i].owner, lamports: value[i].lamports, data: value[i].data[0] };
    });
    cached = decodePumpState(accounts);
    at = Date.now();
    return cached;
  };
}

// The same two accounts as they were on mainnet (public chain data), for
// the local chain and tests.
export function pumpFixture() {
  return JSON.parse(readFileSync(new URL('../test/fixtures/pump-state.json', import.meta.url), 'utf8')).accounts;
}

// ---------- The transaction ----------

// Every instruction of the launch, in order. partnerPays is what B sends A.
async function instructions({ creator, partner, mint, meta, settings, charityConfigId, global, feeConfig, partnerPays, platform, amounts }) {
  const { sdk, spl, BN } = libs();
  const A = pk(creator);
  const B = pk(partner);
  const M = pk(mint);
  const { fee, curve } = amounts;
  const holderReward = settings.fees === 'holders';
  const mayhemMode = !!settings.mayhem;
  const out = [];

  if (partnerPays > 0) out.push(transfer(partner, creator, partnerPays));
  if (fee > 0) out.push(transfer(creator, platform, fee));

  out.push(plain(await sdk.PUMP_SDK.createV2Instruction({
    mint: M, name: meta.name, symbol: meta.symbol, uri: meta.uri, creator: A, user: A, mayhemMode, holderReward,
  })));

  // Who the curve pays creator fees to from here on.
  let curveCreator = A;
  if (holderReward) {
    curveCreator = sdk.holderRewardsPda(M);
  } else {
    let shareholders = [{ address: A, shareBps: 5000 }, { address: B, shareBps: 5000 }];
    if (settings.fees.startsWith('charity:')) {
      if (!charityConfigId) throw new Error("This charity can't take a coin's fees yet.");
      const configId = pk(charityConfigId);
      out.push(plain(await sdk.PUMP_SDK.createDonationFeePda({ coinCreator: A, mint: M, configId })));
      shareholders = [{ address: sdk.donationFeePda(M, configId), shareBps: 10_000 }];
    }
    out.push(
      plain(await sdk.PUMP_SDK.createFeeSharingConfig({ creator: A, mint: M, pool: null })),
      plain(await sdk.PUMP_SDK.updateFeeShares({
        authority: A, mint: M, currentShareholders: [A], newShareholders: shareholders, bondingCurveComplete: false,
      })),
    );
    curveCreator = sdk.feeSharingConfigPda(M);
  }

  let tokens = 0n;
  if (curve > 0) {
    const amount = sdk.getBuyTokenAmountFromSolAmount({
      global, feeConfig, mintSupply: null, bondingCurve: null, amount: new BN(curve), quoteMint: spl.NATIVE_MINT,
    });
    tokens = BigInt(amount.toString());
    const tokenProgram = spl.TOKEN_2022_PROGRAM_ID;
    const ataA = spl.getAssociatedTokenAddressSync(M, A, true, tokenProgram);
    const ataB = spl.getAssociatedTokenAddressSync(M, B, true, tokenProgram);
    out.push(
      plain(spl.createAssociatedTokenAccountIdempotentInstruction(A, ataA, A, M, tokenProgram)),
      plain(await sdk.PUMP_SDK.getBuyInstructionRaw({
        user: A,
        mint: M,
        creator: curveCreator,
        amount,
        // The most it may cost: the curve is brand new, so the price can't
        // move before this buy. 1% covers rounding in the estimate.
        solAmount: new BN(curve).muln(101).divn(100),
        feeRecipient: sdk.getFeeRecipient(global, mayhemMode),
        tokenProgram,
      })),
      plain(spl.createAssociatedTokenAccountIdempotentInstruction(A, ataB, B, M, tokenProgram)),
      plain(spl.createTransferCheckedInstruction(ataA, M, ataB, A, tokens / 2n, TOKEN_DECIMALS, [], tokenProgram)),
    );
  }
  return { list: out, tokens };
}

// Builds the launch, unsigned. Simulates it once to find what it costs in
// all, then splits that cost exactly in half. Throws an Error with a
// message for the devs when it can't work (not enough SOL, for example).
//   rpc: lib/rpc.js; pumpState: from createPumpState
//   creator, partner: wallet addresses (A and B); mint: { address, secretKey }
//   meta: { name, symbol, uri }; settings: { pair, buy, fees, mayhem }
export async function prepareLaunch({
  rpc, pumpState, creator, partner, mint, meta, settings, charityConfigId = null, platform, microLamports = 100_000, log = console,
}) {
  if (settings.pair !== 'SOL') throw new Error('Only SOL pairs can launch for now. Pick SOL as the pair.');
  if (creator === partner) throw new Error('The two devs need two different wallets.');
  const { global, feeConfig } = await pumpState();
  let amounts = launchAmounts(settings.buy);
  // A wallet that holds nothing can't be sent less than the rent minimum.
  // Until the TwoDegens wallet holds some SOL, a small launch skips the 1%
  // (all of the buy goes into the coin) rather than fail.
  if (amounts.fee > 0 && amounts.fee < RENT_EXEMPT_MINIMUM && (await isEmpty(rpc, platform))) {
    log.warn?.(`launch: the platform wallet ${platform} is empty and can't take a ${amounts.fee}-lamport fee, so this launch skips it. Send that wallet 0.001 SOL.`);
    amounts = { total: amounts.total, fee: 0, curve: amounts.total };
  }
  const compile = async (partnerPays, blockhash, units) => {
    const { list, tokens } = await instructions({
      creator, partner, mint: mint.address, meta, settings, charityConfigId, global, feeConfig, partnerPays, platform, amounts,
    });
    const budget = [computeUnitLimit(units), computeUnitPrice(microLamports), loadedAccountsLimit(LAUNCH_LOADED_BYTES)];
    const tx = buildTx({ payer: creator, instructions: [...budget, ...list], blockhash, version: LAUNCH_TX_VERSION });
    return { tx, tokens };
  };

  // A first guess: half the buy (a lamport at least, so B signs the test
  // run as they sign the launch: each signature is part of the fee). The
  // simulation says what A really pays.
  const guess = Math.max(1, Math.floor(amounts.total / 2));
  const latest = await rpc.latestBlockhash();
  const first = await compile(guess, latest.blockhash, PROBE_UNITS);
  const before = await rpc.balance(creator);
  const sim = await rpc.simulate(serializeTx(first.tx).toString('base64'), { accounts: [creator, partner] });
  if (sim.err) throw new Error(launchError(sim, { creator, partner, platform, keys: decodeTx(serializeTx(first.tx)).keys }));
  const units = unitsFor(sim.unitsConsumed || PROBE_UNITS);
  // The priority fee follows the compute asked for: the real launch asks
  // for less than the test run, so it pays this much less.
  const priorityCut = Math.ceil((PROBE_UNITS * microLamports) / 1e6) - Math.ceil((units * microLamports) / 1e6);
  // A's balance before and after the run, both from the run itself when
  // the node reports them, so SOL coming or going in A's wallet meanwhile
  // (another trade, say) can't tilt the split.
  const own = Number.isSafeInteger(sim.preBalances?.[0]) && Number.isSafeInteger(sim.postBalances?.[0]);
  const creatorBefore = own ? sim.preBalances[0] : before;
  const creatorAfter = own ? sim.postBalances[0] : (sim.accounts?.[0]?.lamports ?? 0);
  // All the launch takes, before B chips in.
  const cost = creatorBefore - creatorAfter + guess - priorityCut;
  const partnerPays = Math.ceil(cost / 2);

  const { tx, tokens } = await compile(partnerPays, latest.blockhash, units);
  const size = serializeTx(tx).length;
  if (size > maxSizeFor(LAUNCH_TX_VERSION)) throw new Error(`The launch came out too big (${size} bytes).`);
  // The mint's own signature can go on now: it only signs this message.
  const mintKey = keypairFromSeed(Buffer.from(mint.secretKey).subarray(0, 32));
  if (mintKey.address !== mint.address) throw new Error('The mint key does not match its address.');
  signTx(tx, mintKey);

  return {
    tx,
    lastValid: latest.lastValidBlockHeight,
    units: { used: sim.unitsConsumed ?? null, limit: units },
    summary: {
      total: amounts.total, // the dev buy, lamports
      fee: amounts.fee, // the 1% to TwoDegens
      cost, // everything: the buy, the 1%, rent and the network fee
      creatorPays: cost - partnerPays,
      partnerPays,
      tokens: tokens.toString(), // raw units, 6 decimals
      tokensEach: (tokens / 2n).toString(),
    },
  };
}

// The checks the server makes on what a dev's wallet hands back: the very
// message we built, signed by that dev. Returns their signature.
export function checkSigned(tx, wireBase64, address) {
  const d = decodeTx(Buffer.from(wireBase64, 'base64'));
  if (!d.message.equals(tx.message)) throw new Error('Your wallet changed the transaction. Try again.');
  const i = tx.signers.indexOf(address);
  if (i < 0) throw new Error('This launch is not yours to sign.');
  const sig = d.signatures[i];
  if (!sig || !verifySignature(address, tx.message, sig)) throw new Error("Your wallet's signature didn't check out. Try again.");
  return Buffer.from(sig);
}

// Why a simulated launch failed, in words the devs can act on. keys: the
// transaction's accounts, in order (errors about an account give its place).
export function launchError(sim, { creator, partner, platform, keys = [] } = {}) {
  const err = sim.err;
  const logs = (sim.logs ?? []).join('\n');
  const text = `${JSON.stringify(err)} ${logs}`;
  const idx = err?.InstructionError?.[0];
  const code = err?.InstructionError?.[1]?.Custom;
  const POOR_PARTNER = "Your co-dev's wallet doesn't have enough SOL for their half.";
  const POOR_CREATOR = "The creator's wallet doesn't have enough SOL for the launch.";
  // A wallet would be left with a little SOL, but less than every account
  // has to keep. The error says which account.
  const short = err?.InsufficientFundsForRent?.account_index;
  if (short !== undefined) {
    const who = keys[short];
    if (who && who === partner) return `${POOR_PARTNER} A wallet has to keep a little SOL after it pays.`;
    if (who && who === platform) return "The TwoDegens wallet can't take the 1% fee yet.";
    return POOR_CREATOR;
  }
  if (/InsufficientFundsForFee|InvalidAccountForFee/.test(text)) return "The creator's wallet can't pay the network fee.";
  if (/insufficient lamports|insufficient funds|Custom":1\}|ResultWithNegativeLamports/i.test(text)) {
    // Instruction 0 is B's transfer to A; anything after is A spending.
    return idx === 0 ? POOR_PARTNER : POOR_CREATOR;
  }
  // pump.fun's own limits (its error codes).
  if (code === 6043) return 'The name is too long for pump.fun.';
  if (code === 6044) return 'The ticker is too long for pump.fun.';
  if (code === 6045) return "The coin's link is too long for pump.fun.";
  if (/AccountNotFound/.test(text)) return "The creator's wallet is empty.";
  if (/already in use/i.test(text)) return 'That mint is taken. Turn your keys again.';
  if (/ComputationalBudgetExceeded|exceeded CUs/i.test(text)) return 'The launch needs more compute than a transaction can have.';
  if (/MaxLoadedAccountsDataSizeExceeded/.test(text)) return 'The launch loads more data than a transaction can.';
  return `pump.fun refused the launch in a test run${idx !== undefined ? ` (step ${idx + 1})` : ''}. Nothing was sent.`;
}

// True only when the wallet surely holds nothing.
async function isEmpty(rpc, address) {
  try {
    return (await rpc.balance(address)) === 0;
  } catch {
    return false; // can't tell: the test run will say
  }
}
