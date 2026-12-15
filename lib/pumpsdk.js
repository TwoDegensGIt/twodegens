// pump.fun's official SDK (@pump-fun/pump-sdk), and the Solana libraries it
// takes its inputs in, for the launch (lib/launch.js) and the buyback and
// burn (lib/burn.js). Only its builders, decoders and price math are used:
// it never sends anything. Transactions are laid out and signed by lib/tx.js.

import { createRequire } from 'node:module';

let L = null;
// Loaded on first use. web3.js, spl-token and bn.js are the SDK's own
// dependencies, loaded from where it loads them, so they are the very copies
// it checks its inputs against.
export function pump() {
  if (!L) {
    const ours = createRequire(import.meta.url);
    const sdkRequire = createRequire(ours.resolve('@pump-fun/pump-sdk'));
    L = {
      sdk: ours('@pump-fun/pump-sdk'), // the bonding curve (pump)
      swap: ours('@pump-fun/pump-sdk/swap'), // PumpSwap, where coins go once they graduate (pump-amm)
      web3: sdkRequire('@solana/web3.js'),
      spl: sdkRequire('@solana/spl-token'),
      BN: sdkRequire('bn.js'),
    };
  }
  return L;
}

export const pk = (a) => new (pump().web3.PublicKey)(a);
export const str = (k) => (typeof k === 'string' ? k : k.toBase58());

// An SDK instruction in the shape lib/tx.js builds transactions from.
export const plain = (ix) => ({
  programId: str(ix.programId),
  keys: ix.keys.map((k) => ({ pubkey: str(k.pubkey), isSigner: k.isSigner, isWritable: k.isWritable })),
  data: Buffer.from(ix.data),
});

// An account as the RPC returns it (base64), as the SDK's decoders take it.
export function accountInfo(raw) {
  if (!raw) return null;
  return {
    data: Buffer.from(Array.isArray(raw.data) ? raw.data[0] : raw.data, 'base64'),
    owner: pk(raw.owner),
    lamports: raw.lamports,
    executable: !!raw.executable,
  };
}

// Many accounts in one call, in order; a missing one is null.
export async function fetchAccounts(rpc, addresses) {
  const out = [];
  for (let i = 0; i < addresses.length; i += 100) {
    const slice = addresses.slice(i, i + 100).map(str);
    const { value } = await rpc.call('getMultipleAccounts', [slice, { encoding: 'base64' }]);
    out.push(...value.map(accountInfo));
  }
  return out;
}
