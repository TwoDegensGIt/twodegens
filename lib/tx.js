// Solana transactions without an SDK: build, sign, serialize and read the
// wire format, in all three versions. Instructions can come from anywhere
// (the escrow's own System Program transfers, or pump.fun's SDK); this file
// only lays them out and signs. No program of our own is involved anywhere.
//
// Legacy: shortvec(#signatures) + 64-byte signatures + message
//   message = header[3] + shortvec(#keys) + 32-byte keys + 32-byte blockhash
//           + shortvec(#instructions) + each: programIdIndex, shortvec(#accounts),
//             account indexes, shortvec(#data), data
// v0: the same, with 0x80 before the header and, after the instructions,
//   address lookup tables: shortvec(#tables) + each: 32-byte table,
//   shortvec(#writable) + indexes, shortvec(#readonly) + indexes. Accounts
//   loaded from tables are numbered after the static keys: every table's
//   writable ones first, then the read-only ones. Max 1232 bytes.
// v1 (SIMD-0385): message first, signatures at the end, no shortvecs:
//   0x81 + header[3] + u32 config mask + 32-byte blockhash + u8 #instructions
//   + u8 #addresses + addresses + 4-byte config values (in bit order)
//   + per instruction (u8 program, u8 #accounts, u16 #data)
//   + per instruction (account indexes, data) + 64-byte signatures.
//   Config bits 0-1: priority fee in lamports (u64), bit 2: compute unit
//   limit, bit 3: loaded account data limit, bit 4: heap size (u32 each).
//   No lookup tables; 64 accounts and 4096 bytes at most.
// Keys are ordered: writable signers (fee payer first), read-only signers,
// writable non-signers, read-only non-signers.

import { createPrivateKey, createPublicKey, createHmac, sign, verify } from 'node:crypto';
import { encode, decode } from './base58.js';

export const SYSTEM_PROGRAM = '11111111111111111111111111111111';
export const COMPUTE_BUDGET_PROGRAM = 'ComputeBudget111111111111111111111111111111';
export const LOOKUP_TABLE_PROGRAM = 'AddressLookupTab1e1111111111111111111111111';
export const LAMPORTS_PER_SIGNATURE = 5000;
// A data-less account holding fewer lamports than this can't exist.
export const RENT_EXEMPT_MINIMUM = 890_880;
// Largest transaction on the wire: legacy and v0, and v1.
export const MAX_TX_BYTES = 1232;
export const MAX_V1_TX_BYTES = 4096;

// ---------- Keys ----------

const PKCS8_ED25519 = Buffer.from('302e020100300506032b657004220420', 'hex');
const SPKI_ED25519 = Buffer.from('302a300506032b6570032100', 'hex');

// A keypair from a 32-byte seed, as Solana's Keypair.fromSeed does.
export function keypairFromSeed(seed) {
  if (seed.length !== 32) throw new Error('A seed is 32 bytes');
  const privateKey = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, seed]), format: 'der', type: 'pkcs8' });
  const raw = Buffer.from(createPublicKey(privateKey).export({ format: 'jwk' }).x, 'base64url');
  return { address: encode(raw), privateKey };
}

// A keypair that always comes out the same for this secret and label.
export function deriveKeypair(secret, label) {
  return keypairFromSeed(createHmac('sha256', secret).update(`twodegens:${label}`).digest());
}

const publicKeys = new Map();
function publicKeyOf(address) {
  let key = publicKeys.get(address);
  if (!key) {
    const raw = Buffer.from(decode(address));
    if (raw.length !== 32) throw new Error('An address is 32 bytes');
    key = createPublicKey({ key: Buffer.concat([SPKI_ED25519, raw]), format: 'der', type: 'spki' });
    if (publicKeys.size > 5000) publicKeys.clear();
    publicKeys.set(address, key);
  }
  return key;
}

export function verifySignature(address, message, signature) {
  try {
    return verify(null, message, publicKeyOf(address), signature);
  } catch {
    return false;
  }
}

// ---------- Instructions ----------
// { programId, keys: [{ pubkey, isSigner, isWritable }], data: Buffer }

export function transfer(from, to, lamports) {
  if (!Number.isSafeInteger(lamports) || lamports <= 0) throw new Error(`Bad transfer amount ${lamports}`);
  const data = Buffer.alloc(12);
  data.writeUInt32LE(2, 0); // SystemInstruction::Transfer
  data.writeBigUInt64LE(BigInt(lamports), 4);
  return {
    programId: SYSTEM_PROGRAM,
    keys: [
      { pubkey: from, isSigner: true, isWritable: true },
      { pubkey: to, isSigner: false, isWritable: true },
    ],
    data,
  };
}

export function computeUnitLimit(units) {
  const data = Buffer.alloc(5);
  data[0] = 2; // SetComputeUnitLimit
  data.writeUInt32LE(units, 1);
  return { programId: COMPUTE_BUDGET_PROGRAM, keys: [], data };
}

// The most account data the transaction may load, in bytes. A v1
// transaction that leaves it unset gets a small default.
export function loadedAccountsLimit(bytes) {
  const data = Buffer.alloc(5);
  data[0] = 4; // SetLoadedAccountsDataSizeLimit
  data.writeUInt32LE(bytes, 1);
  return { programId: COMPUTE_BUDGET_PROGRAM, keys: [], data };
}

export function computeUnitPrice(microLamports) {
  const data = Buffer.alloc(9);
  data[0] = 3; // SetComputeUnitPrice
  data.writeBigUInt64LE(BigInt(microLamports), 1);
  return { programId: COMPUTE_BUDGET_PROGRAM, keys: [], data };
}

// What a transaction pays the network, in lamports.
export function networkFee({ signatures, unitLimit, microLamports }) {
  return signatures * LAMPORTS_PER_SIGNATURE + Math.ceil((unitLimit * microLamports) / 1_000_000);
}

// ---------- Encoding ----------

function shortvec(n) {
  const out = [];
  do {
    let b = n & 0x7f;
    n >>= 7;
    if (n) b |= 0x80;
    out.push(b);
  } while (n);
  return out;
}

function readShortvec(buf, at) {
  let n = 0;
  let shift = 0;
  for (;;) {
    if (at >= buf.length) throw new Error('Truncated transaction');
    const b = buf[at++];
    n |= (b & 0x7f) << shift;
    if (!(b & 0x80)) return [n, at];
    shift += 7;
    if (shift > 14) throw new Error('Bad length in transaction');
  }
}

// The compute budget instructions in a list, read back as numbers.
export function computeBudgetOf(instructions) {
  let unitLimit = null;
  let microLamports = 0;
  let loadedBytes = null;
  for (const ix of instructions) {
    if (ix.programId !== COMPUTE_BUDGET_PROGRAM) continue;
    if (ix.data[0] === 2) unitLimit = ix.data.readUInt32LE(1);
    if (ix.data[0] === 3) microLamports = Number(ix.data.readBigUInt64LE(1));
    if (ix.data[0] === 4) loadedBytes = ix.data.readUInt32LE(1);
  }
  return { unitLimit, microLamports, loadedBytes };
}

// A message: who signs, in what order, and its bytes.
//   version 'legacy' (default), 0 (with lookupTables: [{ address, addresses }])
//   or 1 (compute budget instructions become the message's config).
export function compileMessage({ payer, instructions, blockhash, version = 'legacy', lookupTables = [] }) {
  let config = null;
  if (version === 1) {
    const { unitLimit, microLamports, loadedBytes } = computeBudgetOf(instructions);
    config = {
      unitLimit,
      loadedBytes,
      priorityFee: unitLimit === null ? 0 : Math.ceil((unitLimit * microLamports) / 1_000_000),
    };
    instructions = instructions.filter((ix) => ix.programId !== COMPUTE_BUDGET_PROGRAM);
  }

  const metas = new Map();
  const add = (pubkey, isSigner, isWritable, invoked = false) => {
    const m = metas.get(pubkey) ?? { isSigner: false, isWritable: false, invoked: false };
    m.isSigner ||= isSigner;
    m.isWritable ||= isWritable;
    m.invoked ||= invoked;
    metas.set(pubkey, m);
  };
  add(payer, true, true);
  for (const ix of instructions) for (const k of ix.keys) add(k.pubkey, k.isSigner, k.isWritable);
  for (const ix of instructions) add(ix.programId, false, false, true);

  // v0: an account that isn't a signer or a program being called can come
  // from a lookup table instead, as a 1-byte index instead of 32 bytes.
  const tables = version === 0 ? lookupTables.map((t) => ({ address: t.address, at: new Map(t.addresses.map((a, i) => [a, i])), writable: [], readonly: [] })) : [];
  const loaded = new Set();
  for (const [key, m] of metas) {
    if (m.isSigner || m.invoked || key === payer) continue;
    const table = tables.find((t) => t.at.has(key) && t.at.get(key) < 256);
    if (!table) continue;
    (m.isWritable ? table.writable : table.readonly).push(key);
    loaded.add(key);
  }

  const rank = ([key, m]) => (key === payer ? -1 : (m.isSigner ? 0 : 2) + (m.isWritable ? 0 : 1));
  const ordered = [...metas.entries()].filter(([k]) => !loaded.has(k)).sort((a, b) => rank(a) - rank(b)); // stable sort
  const keys = ordered.map(([k]) => k);
  const used = tables.filter((t) => t.writable.length || t.readonly.length);
  const all = [...keys, ...used.flatMap((t) => t.writable), ...used.flatMap((t) => t.readonly)];
  if (all.length > (version === 1 ? 64 : 256)) throw new Error('Too many accounts');
  const index = new Map(all.map((k, i) => [k, i]));
  const signers = ordered.filter(([, m]) => m.isSigner);
  const header = [
    signers.length,
    signers.filter(([, m]) => !m.isWritable).length,
    ordered.filter(([, m]) => !m.isSigner && !m.isWritable).length,
  ];
  const accountsOf = (ix) => Buffer.from(ix.keys.map((k) => index.get(k.pubkey)));

  if (version === 1) {
    if (instructions.length > 64) throw new Error('Too many instructions');
    let mask = 0;
    const values = [];
    if (config.priorityFee > 0) {
      mask |= 0b11;
      const fee = Buffer.alloc(8);
      fee.writeBigUInt64LE(BigInt(config.priorityFee));
      values.push(fee);
    }
    if (config.unitLimit !== null) {
      mask |= 0b100;
      const limit = Buffer.alloc(4);
      limit.writeUInt32LE(config.unitLimit);
      values.push(limit);
    }
    if (config.loadedBytes !== null) {
      mask |= 0b1000;
      const limit = Buffer.alloc(4);
      limit.writeUInt32LE(config.loadedBytes);
      values.push(limit);
    }
    const top = Buffer.alloc(4 + 4 + 32 + 2);
    top[0] = 0x81;
    Buffer.from(header).copy(top, 1);
    top.writeUInt32LE(mask, 4);
    Buffer.from(decode32(blockhash)).copy(top, 8);
    top[40] = instructions.length;
    top[41] = keys.length;
    const heads = Buffer.alloc(instructions.length * 4);
    instructions.forEach((ix, i) => {
      if (ix.keys.length > 255 || ix.data.length > 0xffff) throw new Error('Instruction too large');
      heads[i * 4] = index.get(ix.programId);
      heads[i * 4 + 1] = ix.keys.length;
      heads.writeUInt16LE(ix.data.length, i * 4 + 2);
    });
    const parts = [top, ...keys.map((k) => Buffer.from(decode32(k))), ...values, heads];
    for (const ix of instructions) parts.push(accountsOf(ix), Buffer.from(ix.data));
    return { bytes: Buffer.concat(parts), signers: keys.slice(0, header[0]), version };
  }

  const parts = [];
  if (version === 0) parts.push(Buffer.from([0x80]));
  parts.push(Buffer.from(header), Buffer.from(shortvec(keys.length)));
  for (const k of keys) parts.push(Buffer.from(decode32(k)));
  parts.push(Buffer.from(decode32(blockhash)), Buffer.from(shortvec(instructions.length)));
  for (const ix of instructions) {
    parts.push(
      Buffer.from([index.get(ix.programId)]),
      Buffer.from(shortvec(ix.keys.length)),
      accountsOf(ix),
      Buffer.from(shortvec(ix.data.length)),
      Buffer.from(ix.data),
    );
  }
  if (version === 0) {
    parts.push(Buffer.from(shortvec(used.length)));
    for (const t of used) {
      parts.push(
        Buffer.from(decode32(t.address)),
        Buffer.from(shortvec(t.writable.length)),
        Buffer.from(t.writable.map((k) => t.at.get(k))),
        Buffer.from(shortvec(t.readonly.length)),
        Buffer.from(t.readonly.map((k) => t.at.get(k))),
      );
    }
  }
  return { bytes: Buffer.concat(parts), signers: keys.slice(0, header[0]), version };
}

function decode32(address) {
  const raw = decode(address);
  if (raw.length !== 32) throw new Error(`Not a 32-byte key: ${address}`);
  return raw;
}

// An unsigned transaction, ready for signatures.
export function buildTx({ payer, instructions, blockhash, version = 'legacy', lookupTables = [] }) {
  const { bytes, signers } = compileMessage({ payer, instructions, blockhash, version, lookupTables });
  return { message: bytes, signers, signatures: signers.map(() => null), version };
}

// The size the transaction will have once signed.
export const txSize = (tx) => serializeTx(tx).length;
export const maxSizeFor = (version) => (version === 1 ? MAX_V1_TX_BYTES : MAX_TX_BYTES);

export function signTx(tx, ...keypairs) {
  for (const kp of keypairs) {
    const i = tx.signers.indexOf(kp.address);
    if (i < 0) throw new Error(`${kp.address} does not sign this transaction`);
    tx.signatures[i] = sign(null, tx.message, kp.privateKey);
  }
  return tx;
}

export function serializeTx(tx) {
  const sigs = tx.signatures.map((s) => s ?? Buffer.alloc(64));
  if (tx.version === 1) return Buffer.concat([tx.message, ...sigs]);
  return Buffer.concat([Buffer.from(shortvec(sigs.length)), ...sigs, tx.message]);
}

// A transaction's id is its first signature.
export const txId = (tx) => encode(tx.signatures[0]);

// Reads a wire transaction: legacy, v0 or v1. Accounts that come from
// address lookup tables are not known here and show as null until
// resolveLookups fills them in.
export function decodeTx(bytes) {
  const buf = Buffer.from(bytes);
  if (buf[0] === 0x81) return decodeV1(buf);
  let [n, at] = readShortvec(buf, 0);
  const signatures = [];
  for (let i = 0; i < n; i++, at += 64) signatures.push(buf.subarray(at, at + 64));
  const message = buf.subarray(at);
  let o = 0;
  let version = 'legacy';
  if (message[0] & 0x80) {
    version = message[0] & 0x7f;
    if (version !== 0) throw new Error(`Unsupported transaction version ${version}`);
    o = 1;
  }
  const header = { signers: message[o], readonlySigners: message[o + 1], readonlyUnsigned: message[o + 2] };
  o += 3;
  let count;
  [count, o] = readShortvec(message, o);
  const keys = [];
  for (let i = 0; i < count; i++, o += 32) keys.push(encode(message.subarray(o, o + 32)));
  const blockhash = encode(message.subarray(o, o + 32));
  o += 32;
  [count, o] = readShortvec(message, o);
  const instructions = [];
  for (let i = 0; i < count; i++) {
    const programIndex = message[o++];
    let len;
    [len, o] = readShortvec(message, o);
    const accounts = [...message.subarray(o, o + len)];
    o += len;
    [len, o] = readShortvec(message, o);
    const data = message.subarray(o, o + len);
    o += len;
    instructions.push({ programIndex, accounts, data });
  }
  const lookups = [];
  if (version === 0) {
    [count, o] = readShortvec(message, o);
    for (let i = 0; i < count; i++) {
      const table = encode(message.subarray(o, o + 32));
      o += 32;
      let len;
      [len, o] = readShortvec(message, o);
      const writable = [...message.subarray(o, o + len)];
      o += len;
      [len, o] = readShortvec(message, o);
      const readonly = [...message.subarray(o, o + len)];
      o += len;
      lookups.push({ table, writable, readonly });
    }
  }
  if (o !== message.length) throw new Error(o > message.length ? 'Truncated transaction' : 'Extra bytes after the transaction');
  if (signatures.length !== header.signers) throw new Error('Signature count does not match the message');
  return finish({ version, signatures, message, header, keys, blockhash, instructions, lookups, config: null });
}

function decodeV1(buf) {
  if (buf.length < 42) throw new Error('Truncated transaction');
  const header = { signers: buf[1], readonlySigners: buf[2], readonlyUnsigned: buf[3] };
  const mask = buf.readUInt32LE(4);
  if (mask & ~0b11111) throw new Error('Unknown transaction config');
  if ((mask & 1) !== (mask & 2) >> 1) throw new Error('Bad priority fee config');
  const blockhash = encode(buf.subarray(8, 40));
  const nIx = buf[40];
  const nKeys = buf[41];
  let o = 42;
  const keys = [];
  for (let i = 0; i < nKeys; i++, o += 32) keys.push(encode(buf.subarray(o, o + 32)));
  const config = { priorityFee: 0, unitLimit: null, loadedBytes: null, heapBytes: null };
  if (mask & 1) {
    config.priorityFee = Number(buf.readBigUInt64LE(o));
    o += 8;
  }
  if (mask & 4) {
    config.unitLimit = buf.readUInt32LE(o);
    o += 4;
  }
  if (mask & 8) {
    config.loadedBytes = buf.readUInt32LE(o);
    o += 4;
  }
  if (mask & 16) {
    config.heapBytes = buf.readUInt32LE(o);
    o += 4;
  }
  const heads = [];
  for (let i = 0; i < nIx; i++, o += 4) heads.push({ programIndex: buf[o], n: buf[o + 1], len: buf.readUInt16LE(o + 2) });
  const instructions = heads.map((h) => {
    const accounts = [...buf.subarray(o, o + h.n)];
    o += h.n;
    const data = buf.subarray(o, o + h.len);
    o += h.len;
    return { programIndex: h.programIndex, accounts, data };
  });
  const message = buf.subarray(0, o);
  const signatures = [];
  for (let i = 0; i < header.signers; i++, o += 64) signatures.push(buf.subarray(o, o + 64));
  if (o !== buf.length) throw new Error(o > buf.length ? 'Truncated transaction' : 'Extra bytes after the transaction');
  return finish({ version: 1, signatures, message, header, keys, blockhash, instructions, lookups: [], config });
}

function finish({ version, signatures, message, header, keys, blockhash, instructions, lookups, config }) {
  const loadedWritable = lookups.reduce((n, l) => n + l.writable.length, 0);
  const at_ = (i) => keys[i] ?? null;
  const writable = (i) => {
    if (i < header.signers) return i < header.signers - header.readonlySigners;
    if (i < keys.length) return i < keys.length - header.readonlyUnsigned;
    return i < keys.length + loadedWritable;
  };
  return {
    version,
    signatures,
    message,
    header,
    keys,
    blockhash,
    lookups,
    config,
    signers: keys.slice(0, header.signers),
    isWritable: writable,
    instructions: instructions.map((ix) => ({
      programId: at_(ix.programIndex),
      accounts: ix.accounts.map(at_),
      accountIndexes: ix.accounts,
      data: ix.data,
    })),
  };
}

// Fills in the accounts a v0 transaction loads from lookup tables.
// tables: Map(table address -> its addresses). Throws on a missing table or index.
export function resolveLookups(decoded, tables) {
  if (!decoded.lookups.length) return decoded;
  const pick = (kind) =>
    decoded.lookups.flatMap((l) => {
      const list = tables.get(l.table);
      if (!list) throw new Error(`Address lookup table ${l.table} not found`);
      return l[kind].map((i) => {
        if (i >= list.length) throw new Error(`Index ${i} is past the end of lookup table ${l.table}`);
        return list[i];
      });
    });
  const all = [...decoded.keys, ...pick('writable'), ...pick('readonly')];
  return {
    ...decoded,
    allKeys: all,
    // Programs called are always static keys, so only the accounts change.
    instructions: decoded.instructions.map((ix) => ({ ...ix, accounts: ix.accountIndexes.map((i) => all[i] ?? null) })),
  };
}

// Every signature present and valid for its signer.
export function verifyTx(decoded) {
  return decoded.signers.every((signer, i) => {
    const sig = decoded.signatures[i];
    return sig && sig.some((b) => b !== 0) && verifySignature(signer, decoded.message, sig);
  });
}

// The System Program transfers a transaction makes, in order.
export function systemTransfers(decoded) {
  return decoded.instructions
    .filter((ix) => ix.programId === SYSTEM_PROGRAM && ix.data.length === 12 && ix.data.readUInt32LE(0) === 2)
    .map((ix) => ({ from: ix.accounts[0], to: ix.accounts[1], lamports: Number(ix.data.readBigUInt64LE(4)) }));
}

// Adds one signature to wire bytes (what a wallet does). Used by the bot and tests.
export function signWire(bytes, keypair) {
  const decoded = decodeTx(bytes);
  const i = decoded.signers.indexOf(keypair.address);
  if (i < 0) throw new Error('This key does not sign this transaction');
  const out = Buffer.from(bytes);
  const start = decoded.version === 1 ? decoded.message.length : readShortvec(out, 0)[1];
  sign(null, decoded.message, keypair.privateKey).copy(out, start + i * 64);
  return out;
}

// A signature from wire bytes, for the signer at this address (or null).
export function signatureOf(decoded, address) {
  const i = decoded.signers.indexOf(address);
  const sig = i < 0 ? null : decoded.signatures[i];
  return sig && sig.some((b) => b !== 0) ? Buffer.from(sig) : null;
}
