// Finds the Solana wallets installed in this browser, signs the dev in, and
// asks the wallet to sign transactions (a duel stake). Uses the Wallet
// Standard (Phantom, Solflare, Backpack and most others register this way),
// with a fallback for older injected wallets, which can sign in only.

const wallets = new Map();
const listeners = new Set();
const SESSION_KEY = 'twodevs.session';
// Which chain transactions are for, from the server (/api/chain).
let chain = 'solana:mainnet';

function changed() {
  for (const fn of listeners) fn();
}

export function onWalletsChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function listWallets() {
  return [...wallets.values()];
}

function addStandardWallet(w) {
  const isSolana = (w.chains || []).some((c) => c.startsWith('solana:'));
  const f = w.features || {};
  if (!isSolana || !f['standard:connect'] || !f['solana:signMessage'] || wallets.has(w.name)) return;
  wallets.set(w.name, {
    name: w.name,
    icon: w.icon,
    async connect() {
      const result = await f['standard:connect'].connect();
      const account = result?.accounts?.[0] ?? w.accounts?.[0];
      if (!account) throw new Error('The wallet did not share an account.');
      const signTx = f['solana:signTransaction'];
      const signAndSend = f['solana:signAndSendTransaction'];
      return {
        address: account.address,
        // Which transaction versions it says it can sign ('legacy', 0, 1).
        versions: signTx?.supportedTransactionVersions ?? ['legacy'],
        async sign(bytes) {
          const [out] = await f['solana:signMessage'].signMessage({ account, message: bytes });
          return out.signature;
        },
        // Signs a transaction and hands it back; the server sends it.
        signTransaction: signTx
          ? async (transaction) => {
              const [out] = await signTx.signTransaction({ account, transaction, chain });
              return out.signedTransaction;
            }
          : null,
        // For wallets that only sign-and-send: returns the signature.
        signAndSend: signAndSend
          ? async (transaction) => {
              const [out] = await signAndSend.signAndSendTransaction({ account, transaction, chain });
              return out.signature;
            }
          : null,
        async disconnect() {
          await f['standard:disconnect']?.disconnect();
        },
      };
    },
  });
  changed();
}

const registry = Object.freeze({
  register(...list) {
    list.forEach(addStandardWallet);
    return () => {};
  },
});

window.addEventListener('wallet-standard:register-wallet', (e) => {
  try {
    e.detail(registry);
  } catch {
    /* a broken wallet should not break the page */
  }
});
try {
  window.dispatchEvent(new CustomEvent('wallet-standard:app-ready', { detail: registry }));
} catch {
  /* ignore */
}

// Older wallets that only inject window.solana.
setTimeout(() => {
  const p = window.phantom?.solana || window.solflare || window.solana;
  if (!p?.connect || !p?.signMessage) return;
  const name = p.isPhantom ? 'Phantom' : p.isSolflare ? 'Solflare' : 'Solana wallet';
  if (wallets.has(name)) return;
  wallets.set(name, {
    name,
    icon: null,
    async connect() {
      const res = await p.connect();
      const address = (res?.publicKey || p.publicKey).toString();
      return {
        address,
        async sign(bytes) {
          const out = await p.signMessage(bytes, 'utf8');
          return out.signature || out;
        },
        async disconnect() {
          await p.disconnect?.();
        },
      };
    },
  });
  changed();
}, 400);

// ---------- Session ----------

export function getSession() {
  try {
    const s = JSON.parse(localStorage.getItem(SESSION_KEY));
    return s?.address && s?.token ? s : null;
  } catch {
    return null;
  }
}

function setSession(session) {
  if (session) localStorage.setItem(SESSION_KEY, JSON.stringify(session));
  else localStorage.removeItem(SESSION_KEY);
  window.dispatchEvent(new CustomEvent('twodevs:session', { detail: session }));
}

export function clearSession() {
  setSession(null);
}

async function post(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Something went wrong. Try again.');
  return data;
}

export function fromBase64(text) {
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}

export function toBase64(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

// Connect, sign the one-time message, and store the session.
export async function signIn(wallet) {
  const conn = await wallet.connect();
  const { nonce, message } = await post('/api/nonce', { address: conn.address });
  const signature = await conn.sign(new TextEncoder().encode(message));
  const session = await post('/api/auth', { nonce, signature: toBase64(new Uint8Array(signature)) });
  setSession({ ...session, wallet: wallet.name });
  return session;
}

export function shortAddress(a) {
  return a ? `${a.slice(0, 4)}…${a.slice(-4)}` : '';
}

// The signed-in wallet, ready to sign a transaction. Reconnects to it (most
// wallets don't ask again once the site is trusted) and makes sure it is
// still the same account.
export async function getSigner() {
  const session = getSession();
  if (!session) throw new Error('Connect your wallet first.');
  const wallet = wallets.get(session.wallet) ?? listWallets()[0];
  if (!wallet) throw new Error('Your wallet extension isn\'t showing up. Open it, then try again.');
  const conn = await wallet.connect();
  if (conn.address !== session.address) {
    throw new Error(`${wallet.name} is on ${shortAddress(conn.address)}. Switch it to ${shortAddress(session.address)}, the wallet you signed in with.`);
  }
  if (!conn.signTransaction && !conn.signAndSend) throw new Error(`${wallet.name} can't sign transactions here. Try Phantom, Solflare or Backpack.`);
  return conn;
}

// What the wallet said, in words a player can act on.
export function walletError(err) {
  const text = String(err?.message ?? err ?? '');
  if (/reject|denied|declin|cancel|closed/i.test(text) || err?.code === 4001) return 'You cancelled it in your wallet.';
  return text || 'Your wallet ran into a problem. Try again.';
}

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export function base58(bytes) {
  let n = 0n;
  for (const b of bytes) n = n * 256n + BigInt(b);
  let out = '';
  while (n > 0n) {
    out = B58[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    out = `1${out}`;
  }
  return out;
}

// The chain the server runs on, and on a local test chain, a test wallet.
fetch('/api/chain')
  .then((r) => r.json())
  .then((info) => {
    chain = info.id ?? chain;
    if (info.devWallet) import('/dev-wallet.js').catch(() => {});
  })
  .catch(() => {});
