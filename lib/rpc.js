// The handful of Solana JSON-RPC calls the escrow makes. Talks to a URL
// (a real RPC node) or, in development, straight to the local chain
// (lib/localchain.js) with no network in between.

export class RpcError extends Error {
  constructor(method, error) {
    super(error?.message || `RPC ${method} failed`);
    this.code = error?.code;
    this.data = error?.data;
  }
}

export function createRpc(target, { timeoutMs = 10_000, commitment = 'confirmed' } = {}) {
  const call =
    typeof target === 'function'
      ? async (method, params) => {
          try {
            return structuredClone(await target(method, params));
          } catch (err) {
            throw new RpcError(method, err);
          }
        }
      : async (method, params) => {
          const res = await fetch(target, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
            signal: AbortSignal.timeout(timeoutMs),
          });
          if (!res.ok) throw new RpcError(method, { message: `RPC ${method} returned ${res.status}` });
          const body = await res.json();
          if (body.error) throw new RpcError(method, body.error);
          return body.result;
        };

  return {
    call,
    async latestBlockhash() {
      return (await call('getLatestBlockhash', [{ commitment }])).value;
    },
    blockHeight: () => call('getBlockHeight', [{ commitment }]),
    async balance(address) {
      return (await call('getBalance', [address, { commitment }])).value;
    },
    // Preflight on: a transaction that would fail is refused here, and
    // never lands or costs a fee.
    send: (base64) => call('sendTransaction', [base64, { encoding: 'base64', preflightCommitment: commitment, maxRetries: 5 }]),
    // A dry run: nothing lands and nothing is paid. Signatures aren't
    // checked, so it works before anyone has signed. accounts: addresses
    // whose state after the run should come back.
    async simulate(base64, { accounts = [] } = {}) {
      const { value } = await call('simulateTransaction', [base64, {
        encoding: 'base64',
        commitment,
        sigVerify: false,
        replaceRecentBlockhash: false,
        ...(accounts.length && { accounts: { addresses: accounts, encoding: 'base64' } }),
      }]);
      return value;
    },
    async statuses(signatures) {
      const out = [];
      for (let i = 0; i < signatures.length; i += 256) {
        const { value } = await call('getSignatureStatuses', [signatures.slice(i, i + 256), { searchTransactionHistory: true }]);
        out.push(...value);
      }
      return out;
    },
    transaction: (signature) =>
      call('getTransaction', [signature, { encoding: 'jsonParsed', commitment, maxSupportedTransactionVersion: 1 }]),
    signaturesFor: (address, limit = 100) => call('getSignaturesForAddress', [address, { limit, commitment }]),
  };
}

export const isLanded = (status) => !!status && ['confirmed', 'finalized'].includes(status.confirmationStatus);

// Turns an RPC error from sending a transaction into something a player can act on.
export function friendlySendError(err) {
  const text = `${err?.message ?? ''} ${JSON.stringify(err?.data?.err ?? '')}`;
  if (/no record of a prior credit|insufficient (funds|lamports)|Custom":1\b|InsufficientFundsForFee/i.test(text)) {
    return "Your wallet doesn't have enough SOL for this stake and the network fee.";
  }
  if (/blockhash not found|BlockhashNotFound|expired/i.test(text)) return 'That took too long and expired. Try again.';
  if (/signature verification/i.test(text)) return "The wallet's signature didn't check out. Try again.";
  if (/AlreadyProcessed/i.test(text)) return 'That deposit was already sent.';
  return "The network didn't take the deposit. Try again.";
}
