// A local Solana for development and tests (CHAIN=local). It speaks the same
// JSON-RPC as a real node for the calls the escrow and the launch make, takes
// real wire transactions (legacy, v0 and v1), checks real Ed25519 signatures
// and applies the System Program rules that matter for money: fees,
// balances, rent, blockhash expiry, all-or-nothing instructions. Nothing here
// touches a real network; its SOL is test SOL that only exists in this process.
//
// It does not run pump.fun or the token programs. Their instructions are
// taken as done and change nothing, so a launch here moves only the SOL the
// System Program moves (B's half to A, the 1% to the platform) and no coin
// exists afterwards. That is enough to try the two-key signing end to end;
// what pump.fun itself does is checked by simulating on mainnet instead.

import { createHash, randomBytes } from 'node:crypto';
import { encode } from './base58.js';
import {
  decodeTx, verifyTx, computeBudgetOf, SYSTEM_PROGRAM, COMPUTE_BUDGET_PROGRAM, LAMPORTS_PER_SIGNATURE, RENT_EXEMPT_MINIMUM,
} from './tx.js';

const BLOCKHASH_LIFETIME = 150; // blocks, as on mainnet

// Programs the launch calls that this chain doesn't run (see above).
const NOT_RUN = new Set([
  '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P', // pump
  'pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ', // pump fees
  'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA', // pump AMM
  'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', // SPL Token
  'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb', // Token-2022
  'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL', // Associated Token Account
]);

class ChainError extends Error {
  constructor(code, message, data) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

export function createLocalChain({ blockMs = 400, accounts: seeded = {} } = {}) {
  const balances = new Map();
  // Accounts with data, read-only here: { address: { owner, lamports, data (base64) } }.
  const stored = new Map(Object.entries(seeded));
  const txs = new Map(); // signature -> record
  const history = new Map(); // address -> [signature], oldest first
  const hashes = new Map(); // blockhash -> height it was made at
  const salt = randomBytes(8).toString('hex');
  let height = 1_000;
  const slot = () => height + 50_000;
  const hashAt = (h) => encode(createHash('sha256').update(`${salt}:${h}`).digest());

  function nextBlock() {
    height += 1;
    hashes.set(hashAt(height), height);
    hashes.delete(hashAt(height - BLOCKHASH_LIFETIME - 10));
  }
  hashes.set(hashAt(height), height);
  const ticker = setInterval(nextBlock, blockMs);
  ticker.unref?.();

  const balance = (a) => balances.get(a) ?? 0;

  function note(address, signature) {
    if (!history.has(address)) history.set(address, []);
    history.get(address).push(signature);
  }

  // Runs a transaction against a copy of the balances. Returns the fee, the
  // balances after, and the error if an instruction failed.
  function execute(d) {
    let fee;
    if (d.version === 1) {
      // v1 says its priority fee in lamports, and has no budget instructions.
      fee = d.signers.length * LAMPORTS_PER_SIGNATURE + d.config.priorityFee;
    } else {
      let { unitLimit, microLamports } = computeBudgetOf(d.instructions);
      const work = d.instructions.filter((ix) => ix.programId !== COMPUTE_BUDGET_PROGRAM).length;
      unitLimit ??= Math.min(1_400_000, 200_000 * work);
      fee = d.signers.length * LAMPORTS_PER_SIGNATURE + Math.ceil((unitLimit * microLamports) / 1_000_000);
    }
    const payer = d.keys[0];
    if (balance(payer) === 0) throw new ChainError(-32002, 'Transaction simulation failed: Attempt to debit an account but found no record of a prior credit.', { err: 'AccountNotFound' });
    if (balance(payer) < fee) throw new ChainError(-32002, 'Transaction simulation failed: Insufficient funds for fee', { err: 'InsufficientFundsForFee' });

    const after = new Map([[payer, balance(payer) - fee]]);
    const get = (a) => (after.has(a) ? after.get(a) : balance(a));
    const feeOnly = new Map(after);
    const signers = new Set(d.signers);
    let err = null;
    for (const [i, ix] of d.instructions.entries()) {
      if (ix.programId === COMPUTE_BUDGET_PROGRAM || NOT_RUN.has(ix.programId)) continue;
      if (ix.programId !== SYSTEM_PROGRAM) {
        err = { InstructionError: [i, 'UnsupportedProgramId'] };
        break;
      }
      if (ix.data.length !== 12 || ix.data.readUInt32LE(0) !== 2) {
        err = { InstructionError: [i, 'InvalidInstructionData'] };
        break;
      }
      const [from, to] = ix.accounts;
      const lamports = Number(ix.data.readBigUInt64LE(4));
      if (!signers.has(from)) {
        err = { InstructionError: [i, 'MissingRequiredSignature'] };
        break;
      }
      if (!d.isWritable(ix.accountIndexes[0]) || !d.isWritable(ix.accountIndexes[1])) {
        err = { InstructionError: [i, 'ReadonlyLamportChange'] };
        break;
      }
      if (get(from) < lamports) {
        err = { InstructionError: [i, { Custom: 1 }] }; // SystemError::ResultWithNegativeLamports
        break;
      }
      after.set(from, get(from) - lamports);
      after.set(to, get(to) + lamports);
    }
    if (!err) {
      // An account left with some lamports, but fewer than rent needs, is refused.
      for (const [a, v] of after) {
        if (v > 0 && v < RENT_EXEMPT_MINIMUM && v !== balance(a)) {
          err = { InsufficientFundsForRent: { account_index: d.keys.indexOf(a) } };
          break;
        }
      }
    }
    return { fee, err, after: err ? feeOnly : after };
  }

  function sendTransaction([base64, opts = {}]) {
    let d;
    try {
      d = decodeTx(Buffer.from(base64, 'base64'));
    } catch (e) {
      throw new ChainError(-32602, `invalid transaction: ${e.message}`);
    }
    const signature = encode(d.signatures[0]);
    if (!verifyTx(d)) throw new ChainError(-32003, 'Transaction signature verification failure');
    const made = hashes.get(d.blockhash);
    if (made === undefined || height > made + BLOCKHASH_LIFETIME) {
      if (opts.skipPreflight) return signature; // dropped: it will never land
      throw new ChainError(-32002, 'Transaction simulation failed: Blockhash not found', { err: 'BlockhashNotFound' });
    }
    if (txs.has(signature)) {
      if (opts.skipPreflight) return signature;
      throw new ChainError(-32002, 'Transaction simulation failed: This transaction has already been processed', { err: 'AlreadyProcessed' });
    }
    const pre = d.keys.map(balance);
    const { fee, err, after } = execute(d);
    if (err && !opts.skipPreflight) {
      throw new ChainError(-32002, `Transaction simulation failed: Error processing Instruction: ${JSON.stringify(err)}`, { err });
    }
    for (const [a, v] of after) balances.set(a, v);
    txs.set(signature, { slot: slot(), blockTime: Math.floor(Date.now() / 1000), err, fee, d, pre, post: d.keys.map(balance) });
    for (const k of d.keys) if (k !== SYSTEM_PROGRAM && k !== COMPUTE_BUDGET_PROGRAM) note(k, signature);
    return signature;
  }

  // A dry run, as a node does with sigVerify off: nothing is kept.
  function simulateTransaction([base64, opts = {}]) {
    let d;
    try {
      d = decodeTx(Buffer.from(base64, 'base64'));
    } catch (e) {
      throw new ChainError(-32602, `invalid transaction: ${e.message}`);
    }
    if (opts.sigVerify && !verifyTx(d)) throw new ChainError(-32003, 'Transaction signature verification failure');
    const made = hashes.get(d.blockhash);
    const fresh = made !== undefined && height <= made + BLOCKHASH_LIFETIME;
    let run;
    try {
      run = fresh || opts.replaceRecentBlockhash ? execute(d) : { err: 'BlockhashNotFound', after: new Map() };
    } catch (e) {
      run = { err: e.data?.err ?? 'AccountNotFound', after: new Map() };
    }
    const post = (a) => (run.after.has(a) ? run.after.get(a) : balance(a));
    const wanted = opts.accounts?.addresses ?? [];
    return {
      context: { slot: slot() },
      value: {
        err: run.err,
        logs: [],
        unitsConsumed: 0,
        // Every account of the transaction, in order, as a node reports them.
        preBalances: d.keys.map((a) => balance(a)),
        postBalances: d.keys.map(post),
        accounts: wanted.length ? wanted.map((a) => ({ lamports: post(a), owner: SYSTEM_PROGRAM, data: ['', 'base64'], executable: false })) : null,
      },
    };
  }

  function accountInfo(address) {
    const s = stored.get(address);
    if (s) return { lamports: s.lamports, owner: s.owner, data: [s.data, 'base64'], executable: false, rentEpoch: 0 };
    const lamports = balance(address);
    return lamports ? { lamports, owner: SYSTEM_PROGRAM, data: ['', 'base64'], executable: false, rentEpoch: 0 } : null;
  }

  function parsed(ix) {
    if (ix.programId === SYSTEM_PROGRAM && ix.data.length === 12 && ix.data.readUInt32LE(0) === 2) {
      return {
        program: 'system',
        programId: SYSTEM_PROGRAM,
        parsed: { type: 'transfer', info: { source: ix.accounts[0], destination: ix.accounts[1], lamports: Number(ix.data.readBigUInt64LE(4)) } },
        stackHeight: null,
      };
    }
    return { programId: ix.programId, accounts: ix.accounts, data: encode(ix.data), stackHeight: null };
  }

  const methods = {
    getLatestBlockhash: () => ({ context: { slot: slot() }, value: { blockhash: hashAt(height), lastValidBlockHeight: height + BLOCKHASH_LIFETIME } }),
    getBlockHeight: () => height,
    getSlot: () => slot(),
    getBalance: ([address]) => ({ context: { slot: slot() }, value: balance(address) }),
    getMinimumBalanceForRentExemption: () => RENT_EXEMPT_MINIMUM,
    sendTransaction,
    simulateTransaction,
    getAccountInfo: ([address]) => ({ context: { slot: slot() }, value: accountInfo(address) }),
    getMultipleAccounts: ([addresses]) => ({ context: { slot: slot() }, value: addresses.map(accountInfo) }),
    getSignatureStatuses: ([signatures]) => ({
      context: { slot: slot() },
      value: signatures.map((s) => {
        const t = txs.get(s);
        return t ? { slot: t.slot, confirmations: null, err: t.err, status: t.err ? { Err: t.err } : { Ok: null }, confirmationStatus: 'finalized' } : null;
      }),
    }),
    getTransaction: ([signature]) => {
      const t = txs.get(signature);
      if (!t) return null;
      return {
        slot: t.slot,
        blockTime: t.blockTime,
        version: t.d.version,
        meta: { err: t.err, fee: t.fee, preBalances: t.pre, postBalances: t.post, innerInstructions: [], logMessages: [] },
        transaction: {
          signatures: t.d.signatures.map((s) => encode(s)),
          message: {
            accountKeys: t.d.keys.map((pubkey, i) => ({ pubkey, signer: i < t.d.header.signers, writable: t.d.isWritable(i), source: 'transaction' })),
            recentBlockhash: t.d.blockhash,
            instructions: t.d.instructions.map(parsed),
          },
        },
      };
    },
    getSignaturesForAddress: ([address, opts = {}]) =>
      (history.get(address) ?? [])
        .slice(-(opts.limit ?? 1000))
        .reverse()
        .map((signature) => {
          const t = txs.get(signature);
          return { signature, slot: t.slot, err: t.err, memo: null, blockTime: t.blockTime, confirmationStatus: 'finalized' };
        }),
    requestAirdrop: ([address, lamports]) => {
      airdrop(address, lamports);
      return encode(randomBytes(64));
    },
  };

  function airdrop(address, lamports) {
    balances.set(address, balance(address) + lamports);
  }

  return {
    // The JSON-RPC entry point: (method, params) -> result, or throws {code, message, data}.
    async handle(method, params = []) {
      const fn = methods[method];
      if (!fn) throw new ChainError(-32601, `Method not found: ${method}`);
      return fn(params);
    },
    airdrop,
    balance,
    height: () => height,
    // Moves time on by n blocks (tests use this to expire blockhashes).
    advance(n = 1) {
      for (let i = 0; i < n; i++) nextBlock();
    },
    stop: () => clearInterval(ticker),
  };
}
