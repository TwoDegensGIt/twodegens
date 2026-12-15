// A test wallet for the local test chain (npm run dev:local). The server only
// serves this file when it runs that chain, so it never exists next to real
// SOL. It keeps an Ed25519 key in this browser and registers like any Solana
// wallet, so signing in and putting in a stake work end to end on test SOL.

const KEY = 'twodevs.testwallet';
const CHAINS = ['solana:localnet'];
const ICON =
  'data:image/svg+xml;base64,' +
  btoa('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#f5a524"/><path d="M9 11h14v12H9z" fill="none" stroke="#000" stroke-width="2.4" stroke-linejoin="round"/><path d="M12 11V8h8v3" fill="none" stroke="#000" stroke-width="2.4"/><circle cx="16" cy="17" r="2.2"/></svg>');

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function base58(bytes) {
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
const fromB64url = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

let key = null;
async function keypair() {
  if (key) return key;
  let jwk = JSON.parse(localStorage.getItem(KEY) || 'null');
  if (!jwk) {
    const made = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
    jwk = await crypto.subtle.exportKey('jwk', made.privateKey);
    localStorage.setItem(KEY, JSON.stringify(jwk));
  }
  const privateKey = await crypto.subtle.importKey('jwk', jwk, { name: 'Ed25519' }, false, ['sign']);
  const publicKey = fromB64url(jwk.x);
  key = { privateKey, publicKey, address: base58(publicKey) };
  return key;
}

const signBytes = async (bytes) => new Uint8Array(await crypto.subtle.sign('Ed25519', (await keypair()).privateKey, bytes));

function readLength(bytes, at) {
  let n = 0;
  let shift = 0;
  for (;;) {
    const b = bytes[at++];
    n |= (b & 0x7f) << shift;
    if (!(b & 0x80)) return [n, at];
    shift += 7;
  }
}

// Where the message, its signers and the signature slots are, for legacy,
// v0 and v1 (SIMD-0385: message first, signatures at the end) transactions.
function layout(bytes) {
  if (bytes[0] === 0x81) {
    const signers = bytes[1];
    const sigsAt = bytes.length - signers * 64;
    return { message: bytes.subarray(0, sigsAt), signers, keysAt: 42, keysIn: bytes, sigsAt };
  }
  const [count, start] = readLength(bytes, 0);
  const message = bytes.subarray(start + count * 64);
  const o = message[0] & 0x80 ? 1 : 0;
  const [, keysAt] = readLength(message, o + 3);
  return { message, signers: message[o], keysAt, keysIn: message, sigsAt: start };
}

// Adds this wallet's signature in its slot, as a real wallet does.
async function signTransaction(transaction) {
  const { address, publicKey } = await keypair();
  const bytes = Uint8Array.from(transaction);
  const { message, signers, keysAt, keysIn, sigsAt } = layout(bytes);
  for (let i = 0; i < signers; i++) {
    const k = keysIn.subarray(keysAt + i * 32, keysAt + (i + 1) * 32);
    if (k.every((b, j) => b === publicKey[j])) {
      bytes.set(await signBytes(message), sigsAt + i * 64);
      return bytes;
    }
  }
  throw new Error(`This transaction isn't for ${address}.`);
}

async function account() {
  const { address, publicKey } = await keypair();
  return { address, publicKey, chains: CHAINS, features: ['solana:signMessage', 'solana:signTransaction'] };
}

const wallet = {
  version: '1.0.0',
  name: 'Test wallet',
  icon: ICON,
  chains: CHAINS,
  accounts: [],
  features: {
    'standard:connect': {
      version: '1.0.0',
      async connect() {
        wallet.accounts = [await account()];
        return { accounts: wallet.accounts };
      },
    },
    'standard:disconnect': { version: '1.0.0', async disconnect() {} },
    'standard:events': { version: '1.0.0', on: () => () => {} },
    'solana:signMessage': {
      version: '1.0.0',
      signMessage: (...inputs) => Promise.all(inputs.map(async ({ message }) => ({ signedMessage: message, signature: await signBytes(message) }))),
    },
    'solana:signTransaction': {
      version: '1.0.0',
      supportedTransactionVersions: ['legacy', 0, 1],
      signTransaction: (...inputs) => Promise.all(inputs.map(async ({ transaction }) => ({ signedTransaction: await signTransaction(transaction) }))),
    },
  },
};

// Ed25519 in Web Crypto is needed; without it, no test wallet.
crypto.subtle
  .generateKey({ name: 'Ed25519' }, false, ['sign'])
  .then(() => window.dispatchEvent(new CustomEvent('wallet-standard:register-wallet', { detail: ({ register }) => register(wallet) })))
  .catch(() => console.warn('This browser has no Ed25519 in Web Crypto, so the test wallet is off.'));
