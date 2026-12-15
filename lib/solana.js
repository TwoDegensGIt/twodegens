// Just enough Solana for TwoDegens: new mint addresses, program-derived
// addresses, and reading pump.fun bonding curves over JSON-RPC. No SDK
// needed to read; the account layouts follow @pump-fun/pump-sdk (state.ts).

import { createHash, generateKeyPairSync } from 'node:crypto';
import { encode, decode } from './base58.js';

export const RPC_URL = process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com';
export const PUMP_PROGRAM_ID = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';

// ---------- Keys ----------

// A fresh mint keypair. The address is the coin's CA; the secret key has to
// co-sign create_v2, so it lives in memory only and is never saved.
export function newMintKeypair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const pub = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url');
  const seed = Buffer.from(privateKey.export({ format: 'jwk' }).d, 'base64url');
  return { address: encode(pub), secretKey: Buffer.concat([seed, pub]) };
}

// ---------- Program-derived addresses ----------

// Ed25519 point decompression, to tell whether 32 bytes are a public key
// (on the curve) or a valid PDA (off it).
const P = 2n ** 255n - 19n;
const D = (-121665n * inv(121666n)) % P;

function mod(a) {
  const r = a % P;
  return r < 0n ? r + P : r;
}
function pow(b, e) {
  let r = 1n;
  b = mod(b);
  while (e > 0n) {
    if (e & 1n) r = (r * b) % P;
    b = (b * b) % P;
    e >>= 1n;
  }
  return r;
}
function inv(a) {
  return pow(a, P - 2n);
}

export function isOnCurve(bytes) {
  const b = Buffer.from(bytes);
  b[31] &= 0x7f;
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(b[i]);
  if (y >= P) return false;
  const y2 = mod(y * y);
  const u = mod(y2 - 1n);
  const v = mod(D * y2 + 1n);
  // x = u v^3 (u v^7)^((p-5)/8) is a square root of u/v if v x^2 = +-u
  // (for -u, x * sqrt(-1) is). Otherwise there is no point with this y.
  const v3 = mod(v * v * v);
  const x = mod(u * v3 * pow(u * v3 * v3 * v, (P - 5n) / 8n));
  const vx2 = mod(v * x * x);
  return vx2 === u || vx2 === mod(-u);
}

export function findProgramAddress(seeds, programId) {
  const program = Buffer.from(decode(programId));
  for (let bump = 255; bump >= 0; bump--) {
    const hash = createHash('sha256');
    for (const s of seeds) hash.update(typeof s === 'string' ? Buffer.from(s, 'utf8') : Buffer.from(s));
    hash.update(Buffer.from([bump])).update(program).update('ProgramDerivedAddress');
    const out = hash.digest();
    if (!isOnCurve(out)) return encode(out);
  }
  throw new Error('No program address found');
}

// Seeds from the SDK's pda.ts.
export const bondingCurvePda = (mint) => findProgramAddress(['bonding-curve', decode(mint)], PUMP_PROGRAM_ID);
export const globalPda = () => findProgramAddress(['global'], PUMP_PROGRAM_ID);

// ---------- RPC ----------

async function rpc(method, params) {
  const res = await fetch(RPC_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`RPC ${method} ${res.status}`);
  const body = await res.json();
  if (body.error) throw new Error(`RPC ${method}: ${body.error.message}`);
  return body.result;
}

// Raw account data for up to 100 addresses; null where there is no account.
export async function getAccounts(addresses) {
  const result = await rpc('getMultipleAccounts', [addresses, { encoding: 'base64', commitment: 'confirmed' }]);
  return result.value.map((a) => (a ? { owner: a.owner, data: Buffer.from(a.data[0], 'base64') } : null));
}

export const WSOL_MINT = 'So11111111111111111111111111111111111111112';

// BondingCurve, in the SDK's field order. Newer curve versions only append
// fields, so these offsets hold on every curve; a curve too short to have a
// quote mint is quoted in SOL.
export function decodeBondingCurve(data) {
  if (!data || data.length < 81) return null;
  const u64 = (o) => data.readBigUInt64LE(o);
  const quoteMint = data.length >= 115 ? encode(data.subarray(83, 115)) : WSOL_MINT;
  return {
    virtualTokenReserves: u64(8),
    virtualQuoteReserves: u64(16),
    realTokenReserves: u64(24),
    realQuoteReserves: u64(32),
    tokenTotalSupply: u64(40),
    complete: data[48] === 1,
    creator: encode(data.subarray(49, 81)),
    isMayhemMode: data.length > 81 && data[81] === 1,
    quoteMint: quoteMint === '11111111111111111111111111111111' ? WSOL_MINT : quoteMint,
  };
}

// Global.initialRealTokenReserves: what the curve sells before it migrates.
export function decodeGlobalInitialRealTokenReserves(data) {
  // discriminator 8, initialized 1, authority 32, feeRecipient 32,
  // initialVirtualTokenReserves 8, initialVirtualQuoteReserves 8.
  if (!data || data.length < 97) return null;
  return data.readBigUInt64LE(89);
}
