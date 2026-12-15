// The platform fee: 1% of every launch's dev buy and of every duel pot goes
// to the TwoDegens wallet. The fee comes out of the amount, never on top: devs
// pay exactly the dev buy they agreed, and a duel winner gets the pot minus 1%.
// Amounts are worked out in lamports so they always add up exactly.
//
// The launch transaction (lib/launch.js) and the duel payouts (lib/escrow.js)
// each carry this transfer, so it is paid on-chain with the rest.

import { decode } from './base58.js';

export const PLATFORM_WALLET = process.env.PLATFORM_WALLET || '9dkVbjEZxu66keuBJ3SSoL1EVSJ1XiqJqnCvvqpZce9z';
export const PLATFORM_FEE_BPS = 100; // 1%

function isAddress(address) {
  try {
    return decode(address).length === 32;
  } catch {
    return false;
  }
}
if (!isAddress(PLATFORM_WALLET)) throw new Error(`PLATFORM_WALLET is not a Solana address: ${PLATFORM_WALLET}`);

const LAMPORTS_PER_SOL = 1_000_000_000;
export const toLamports = (sol) => Math.round(sol * LAMPORTS_PER_SOL);
export const toSol = (lamports) => lamports / LAMPORTS_PER_SOL;

// The fee on an amount of SOL, rounded down to the lamport, and what is left.
export function takeFee(sol) {
  const total = toLamports(sol);
  const fee = Math.floor((total * PLATFORM_FEE_BPS) / 10_000);
  return { fee: toSol(fee), rest: toSol(total - fee) };
}

// What the browser needs to show the fee.
export const feeInfo = () => ({ wallet: PLATFORM_WALLET, bps: PLATFORM_FEE_BPS });
