// One SQLite file for everything that has to survive a restart: launched
// coins, launch transactions in flight, launched chats, and the duel escrow
// ledger (lib/escrow.js). Uses
// Node's built-in SQLite, so there is nothing to install or run.
//
// The ledger is written before anything is sent on-chain, with full fsync,
// so a crash at any point leaves a record of what was in flight.

import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
export const DB_FILE = process.env.DB_FILE || here('../data/twodegens.db');
// Where launches and chats were kept before the database; imported once.
const LEGACY_LAUNCHES = process.env.DATA_FILE || here('../data/launches.json');
const LEGACY_CHATS = process.env.CHATS_DIR || here('../data/chats/');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS launches (
  id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  body TEXT NOT NULL
);
-- Every launch transaction, written before it is sent: if the server
-- stops while one is in flight, the next start finds out whether it landed.
CREATE TABLE IF NOT EXISTS launch_txs (
  id TEXT PRIMARY KEY,                  -- the launch's id (also in its metadata URL)
  room TEXT NOT NULL,
  mint TEXT NOT NULL,
  signature TEXT NOT NULL UNIQUE,
  last_valid INTEGER NOT NULL,          -- it can't land after this block height
  status TEXT NOT NULL,                 -- sent | confirmed | failed | expired
  error TEXT,
  record TEXT NOT NULL,                 -- the launch record (JSON)
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS launch_txs_status ON launch_txs(status);
-- Small settings that must survive a restart: the burner's on/off switch
-- and the SOL it carries over between rounds (lib/burn.js).
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
-- Every buyback-and-burn round, written before it is sent.
CREATE TABLE IF NOT EXISTS burns (
  id TEXT PRIMARY KEY,
  mint TEXT NOT NULL,                   -- the coin bought and burned
  signature TEXT NOT NULL UNIQUE,
  last_valid INTEGER NOT NULL,          -- it can't land after this block height
  status TEXT NOT NULL,                 -- sent | confirmed | failed | expired
  phase TEXT NOT NULL,                  -- curve | amm: where it was bought
  claimed INTEGER NOT NULL,             -- lamports of creator fees (as read; the real figure once confirmed)
  budget INTEGER NOT NULL,              -- the most the buy could spend
  spent INTEGER,                        -- what the buy spent, once confirmed
  tokens TEXT NOT NULL,                 -- raw token units bought and burned
  carry_before INTEGER NOT NULL,        -- SOL carried in from earlier rounds
  carry_after INTEGER,                  -- and carried on to the next
  sol_usd REAL,
  record TEXT NOT NULL,                 -- what settling it needs (JSON)
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS burns_status ON burns(status);
CREATE TABLE IF NOT EXISTS chats (
  id TEXT PRIMARY KEY,
  updated_at INTEGER NOT NULL,
  body TEXT NOT NULL
);

-- One row per staked duel round. The escrow address is derived from
-- ESCROW_SECRET and the round id, so no private key is ever stored.
CREATE TABLE IF NOT EXISTS escrow_rounds (
  id TEXT PRIMARY KEY,
  room TEXT NOT NULL,
  game TEXT NOT NULL,
  stake INTEGER NOT NULL,               -- lamports, per player
  escrow TEXT NOT NULL UNIQUE,
  wallet_a TEXT NOT NULL,
  wallet_b TEXT NOT NULL,
  status TEXT NOT NULL,                 -- funding | live | settling | settled | stuck
  outcome TEXT,                         -- JSON: {"winner":"A"} or {"refund":"tie"}
  funding_last_valid INTEGER NOT NULL DEFAULT 0, -- no deposit tx we built can land after this block height
  swept INTEGER NOT NULL DEFAULT 0,     -- 1 once the late check after settling is done
  note TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS escrow_rounds_status ON escrow_rounds(status);

-- Deposits sent into a round's escrow, and what became of them.
CREATE TABLE IF NOT EXISTS escrow_deposits (
  signature TEXT PRIMARY KEY,
  round TEXT NOT NULL REFERENCES escrow_rounds(id),
  seat TEXT NOT NULL,
  sender TEXT NOT NULL,
  lamports INTEGER NOT NULL,
  checked INTEGER NOT NULL,             -- 1 when we read the signed bytes ourselves
  last_valid INTEGER NOT NULL,
  status TEXT NOT NULL,                 -- sent | confirmed | failed
  error TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS escrow_deposits_round ON escrow_deposits(round);

-- Every payout transaction, written before it is sent.
CREATE TABLE IF NOT EXISTS escrow_payouts (
  signature TEXT PRIMARY KEY,
  round TEXT NOT NULL REFERENCES escrow_rounds(id),
  plan TEXT NOT NULL,                   -- JSON {transfers:[{to,lamports,why}], deposits:[signature]}
  last_valid INTEGER NOT NULL,
  status TEXT NOT NULL,                 -- sent | confirmed | failed | expired
  error TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS escrow_payouts_round ON escrow_payouts(round);
`;

export function openDb(file = DB_FILE) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  db.exec('CREATE TABLE IF NOT EXISTS launch_snapshots (id TEXT PRIMARY KEY, body TEXT NOT NULL)');
  return db;
}

// Runs fn inside one transaction: all of it is saved, or none of it.
export function atomic(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

// ---------- Launches and chats ----------

export function createStore(db) {
  const q = {
    launches: db.prepare('SELECT body FROM launches ORDER BY created_at DESC LIMIT ?'),
    countLaunches: db.prepare('SELECT COUNT(*) AS n FROM launches'),
    addLaunch: db.prepare('INSERT OR REPLACE INTO launches (id, created_at, body) VALUES (?, ?, ?)'),
    chats: db.prepare('SELECT body FROM chats'),
    countChats: db.prepare('SELECT COUNT(*) AS n FROM chats'),
    saveChat: db.prepare('INSERT OR REPLACE INTO chats (id, updated_at, body) VALUES (?, ?, ?)'),
    addLaunchTx: db.prepare(`INSERT INTO launch_txs (id, room, mint, signature, last_valid, status, record, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'sent', ?, ?, ?)`),
    setLaunchTx: db.prepare('UPDATE launch_txs SET status = ?, error = ?, updated_at = ? WHERE id = ?'),
    snapshot: db.prepare('INSERT INTO launch_snapshots VALUES (?, ?)'),
    clearSnapshot: db.prepare('DELETE FROM launch_snapshots WHERE id = ?'),
    openLaunchTxs: db.prepare(`SELECT t.*, s.body AS snapshot FROM launch_txs t
      LEFT JOIN launch_snapshots s ON s.id=t.id
      WHERE t.status='sent' OR (t.status='confirmed' AND
        (NOT EXISTS (SELECT 1 FROM launches WHERE id=t.id) OR NOT EXISTS (SELECT 1 FROM chats WHERE id=t.room)))
      ORDER BY t.created_at`),
    launchTx: db.prepare('SELECT * FROM launch_txs WHERE id = ?'),
    launch: db.prepare('SELECT body FROM launches WHERE id = ?'),
  };

  // The JSON files from before the database, if this is its first start.
  if (q.countLaunches.get().n === 0) {
    try {
      const old = JSON.parse(readFileSync(LEGACY_LAUNCHES, 'utf8'));
      atomic(db, () => {
        for (const l of old) if (l?.id) q.addLaunch.run(l.id, l.at ?? Date.now(), JSON.stringify(l));
      });
    } catch {
      /* none to import */
    }
  }
  if (q.countChats.get().n === 0) {
    try {
      const files = readdirSync(LEGACY_CHATS).filter((f) => /^[\w-]+\.json$/.test(f));
      atomic(db, () => {
        for (const f of files) {
          try {
            const chat = JSON.parse(readFileSync(join(LEGACY_CHATS, f), 'utf8'));
            if (chat?.id) q.saveChat.run(chat.id, chat.lastAt ?? Date.now(), JSON.stringify(chat));
          } catch {
            /* skip a damaged file */
          }
        }
      });
    } catch {
      /* none to import */
    }
  }

  return {
    launches: (limit = 500) => q.launches.all(limit).map((r) => JSON.parse(r.body)),
    countLaunches: () => q.countLaunches.get().n,
    addLaunch: (l) => q.addLaunch.run(l.id, l.at ?? Date.now(), JSON.stringify(l)),
    chats: () => q.chats.all().map((r) => JSON.parse(r.body)),
    saveChat: (chat) => q.saveChat.run(chat.id, chat.lastAt ?? Date.now(), JSON.stringify(chat)),
    launch: (id) => {
      const row = q.launch.get(id);
      return row ? JSON.parse(row.body) : null;
    },
    // Launch transactions: saved as 'sent' before they go out.
    addLaunchTx: ({ id, room, mint, signature, lastValid, record, snapshot }) => atomic(db, () => {
      const now = Date.now();
      q.addLaunchTx.run(id, room, mint, signature, lastValid, JSON.stringify(record), now, now);
      if (snapshot) q.snapshot.run(id, JSON.stringify(snapshot));
    }),
    confirmLaunch: (record, chat) => atomic(db, () => {
      q.addLaunch.run(record.id, record.at, JSON.stringify(record));
      q.saveChat.run(chat.id, chat.lastAt, JSON.stringify(chat));
      if (!q.setLaunchTx.run('confirmed', null, Date.now(), record.id).changes) throw Error('Missing launch transaction');
      q.clearSnapshot.run(record.id);
    }),
    setLaunchTx: (id, status, error = null) => atomic(db, () => {
      q.setLaunchTx.run(status, error, Date.now(), id);
      if (status === 'expired' || status === 'failed') q.clearSnapshot.run(id);
    }),
    openLaunchTxs: () => q.openLaunchTxs.all().map(launchRow),
    launchTx: (id) => {
      const row = q.launchTx.get(id);
      return row ? launchRow(row) : null;
    },
  };
}

const launchRow = (r) => ({
  snapshot: r.snapshot ? JSON.parse(r.snapshot) : null,
  id: r.id, room: r.room, mint: r.mint, signature: r.signature, lastValid: r.last_valid,
  status: r.status, error: r.error, record: JSON.parse(r.record), createdAt: r.created_at,
});

let shared = null;
// The database the server uses, opened on first use.
export function sharedDb() {
  shared ??= openDb();
  return shared;
}
