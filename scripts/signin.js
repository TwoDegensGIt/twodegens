// Signs in a throwaway Solana keypair, the same way a browser wallet does:
// ask for a nonce, sign the message with Ed25519, trade it for a session token.
// Used by the practice bot, the seed script and the tests.

import { generateKeyPairSync, sign } from 'node:crypto';
import { encode } from '../lib/base58.js';

export function newKeypair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url');
  return { address: encode(raw), privateKey };
}

async function post(base, path, body) {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`${path}: ${data.error || res.status}`);
  return data;
}

// base is the HTTP origin, e.g. http://localhost:3000
export async function signIn(base, keypair = newKeypair()) {
  const { nonce, message } = await post(base, '/api/nonce', { address: keypair.address });
  const signature = sign(null, Buffer.from(message), keypair.privateKey).toString('base64');
  const { token, address } = await post(base, '/api/auth', { nonce, signature });
  return { address, token, keypair };
}
