// Wallet sign-in. The server hands out a one-time message, the wallet signs
// it (no transaction, no fee), the server checks the Ed25519 signature and
// returns a session token the browser keeps.

import { createHmac, createPublicKey, randomBytes, timingSafeEqual, verify } from 'node:crypto';
import { decode } from './base58.js';

// Set SESSION_SECRET in production so sessions survive restarts.
const SECRET = process.env.SESSION_SECRET || randomBytes(32).toString('hex');
const NONCE_TTL = 5 * 60_000;
const SESSION_TTL = 7 * 24 * 3600_000;

const nonces = new Map();

export function isAddress(address) {
  try {
    return typeof address === 'string' && address.length >= 32 && address.length <= 44 && decode(address).length === 32;
  } catch {
    return false;
  }
}

function signInMessage(address, nonce) {
  return [
    'TwoDegens',
    '',
    'Sign in with your Solana wallet to match with strangers.',
    'This does not send a transaction or cost anything.',
    '',
    `Wallet: ${address}`,
    `Nonce: ${nonce}`,
  ].join('\n');
}

export function issueNonce(address) {
  if (!isAddress(address)) return null;
  const now = Date.now();
  for (const [k, v] of nonces) if (v.exp < now) nonces.delete(k);
  const nonce = randomBytes(16).toString('hex');
  const message = signInMessage(address, nonce);
  nonces.set(nonce, { address, message, exp: now + NONCE_TTL });
  return { nonce, message };
}

const mac = (data) => createHmac('sha256', SECRET).update(data).digest('base64url');

function issueToken(address) {
  const body = `${address}.${Date.now() + SESSION_TTL}`;
  return { address, token: `${body}.${mac(body)}` };
}

// Returns { address, token } if the signature is valid, otherwise null.
export function verifySignIn(nonce, signatureBase64) {
  const entry = nonces.get(nonce);
  nonces.delete(nonce);
  if (!entry || entry.exp < Date.now()) return null;
  const signature = Buffer.from(String(signatureBase64 || ''), 'base64');
  if (signature.length !== 64) return null;
  const key = createPublicKey({
    key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(decode(entry.address)).toString('base64url') },
    format: 'jwk',
  });
  return verify(null, Buffer.from(entry.message, 'utf8'), key, signature) ? issueToken(entry.address) : null;
}

// Returns the wallet address for a valid, unexpired token, otherwise null.
export function readToken(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [address, exp, given] = parts;
  const expected = mac(`${address}.${exp}`);
  if (given.length !== expected.length || !timingSafeEqual(Buffer.from(given), Buffer.from(expected))) return null;
  if (Number(exp) < Date.now() || !isAddress(address)) return null;
  return address;
}
