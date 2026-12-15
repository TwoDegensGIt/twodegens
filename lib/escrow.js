// Duel stakes, held per round in an escrow address of its own. There is no
// on-chain program anywhere: every move is a plain System Program transfer.
//
//  1. A staked challenge is accepted. The round gets a fresh escrow address,
//     derived from ESCROW_SECRET and the round id, so no key is ever stored.
//  2. Each player gets a transaction that moves their stake into it. They sign
//     it in their wallet; the server checks it and sends it.
//  3. The round only starts once both deposits are confirmed on-chain. If they
//     aren't in time, whatever arrived goes back.
//  4. When the round ends, one transaction empties the escrow: the pot minus
//     the platform fee to the winner and the fee to the platform wallet, or
//     each stake back after a tie or a call-off. A gas wallet (also derived
//     from ESCROW_SECRET) pays the network fee, so every amount is exact.
//
// Why money can't get lost or paid twice:
//  - Every deposit and payout is written to the database before it is sent,
//    so a restart picks up where it stopped. Rounds still being played are
//    refunded; finished ones are paid.
//  - A payout moves the escrow's whole balance, worked out from the deposits
//    found on-chain. A second payout of the same money can't succeed: the
//    first one emptied the account.
//  - Once no deposit we built can land any more, the address is checked one
//    last time, and anything that arrived late goes back to whoever sent it.

import { encode } from './base58.js';
import {
  deriveKeypair, buildTx, signTx, serializeTx, txId, decodeTx, verifyTx, systemTransfers, transfer,
  computeUnitLimit, computeUnitPrice, RENT_EXEMPT_MINIMUM,
} from './tx.js';
import { RpcError, isLanded, friendlySendError } from './rpc.js';

const TICK_MS = 1000;
// A transfer costs 150 compute units and each budget instruction 150, so a
// payout with a few transfers stays far under this.
const UNIT_LIMIT = 5_000;
// The gas wallet needs this much to take new staked rounds (0.002 SOL pays
// a few hundred payouts and keeps it above the rent minimum).
const MIN_GAS = 2_000_000;
const MAX_PAYOUT_FAILURES = 6;
const MISMATCH_LIMIT_MS = 60_000;
const MAX_TRANSFERS = 10;

// Who gets what out of an escrow. Pure, so it can be tested on its own.
//   deposits: [{ signature, sender, lamports }] found in the escrow
//   outcome:  { winner: 'A' | 'B' } or { refund: reason }
//   platformMin: the least the platform wallet can be sent (the rent
//     minimum while it holds nothing, else 0)
export function payoutPlan({ deposits, stake, wallets, outcome, platform, feeBps, platformMin = 0 }) {
  const credit = new Map();
  for (const d of deposits) credit.set(d.sender, (credit.get(d.sender) ?? 0) + d.lamports);
  const out = new Map();
  const pay = (to, lamports, why) => {
    if (lamports <= 0) return;
    const t = out.get(to) ?? { to, lamports: 0, why: [] };
    t.lamports += lamports;
    if (!t.why.includes(why)) t.why.push(why);
    out.set(to, t);
  };
  let fee = 0;
  const winner = outcome?.winner ? wallets[outcome.winner] : null;
  const loser = outcome?.winner ? wallets[outcome.winner === 'A' ? 'B' : 'A'] : null;
  if (winner && loser && winner !== loser && (credit.get(winner) ?? 0) >= stake && (credit.get(loser) ?? 0) >= stake) {
    credit.set(winner, credit.get(winner) - stake);
    credit.set(loser, credit.get(loser) - stake);
    const pot = stake * 2;
    fee = Math.floor((pot * feeBps) / 10_000);
    pay(winner, pot - fee, 'winnings');
    pay(platform, fee, 'fee');
  }
  // Anything else goes back to whoever sent it. Players first; a stranger's
  // dust (too small to exist as an account) or one past the transaction's
  // room goes to the platform instead of blocking the payout.
  const isPlayer = (a) => a === wallets.A || a === wallets.B;
  const rest = [...credit].filter(([, left]) => left > 0).sort(([a], [b]) => isPlayer(b) - isPlayer(a));
  for (const [sender, left] of rest) {
    const room = out.has(sender) || out.size < MAX_TRANSFERS - 1;
    if (isPlayer(sender) || (left >= RENT_EXEMPT_MINIMUM && room)) pay(sender, left, 'refund');
    else pay(platform, left, 'dust');
  }
  // An empty platform wallet can't be sent less than the rent minimum, and
  // that transfer would sink the whole payout. Until the wallet holds some
  // SOL, its share rides along with the biggest other payout instead.
  const cut = out.get(platform);
  const others = [...out.values()].filter((t) => t.to !== platform);
  if (cut && cut.lamports < platformMin && others.length) {
    const biggest = others.reduce((a, b) => (b.lamports > a.lamports ? b : a));
    biggest.lamports += cut.lamports;
    biggest.why.push('waived fee');
    out.delete(platform);
    fee = 0;
  }
  return {
    transfers: [...out.values()].map((t) => ({ to: t.to, lamports: t.lamports, why: t.why.join('+') })),
    deposits: [...new Set(deposits.map((d) => d.signature))],
    fee,
  };
}

export function createEscrow({
  db, rpc, secret, platform, feeBps, microLamports = 100_000, onChange = () => {}, log = console, tickMs = TICK_MS,
}) {
  if (!secret || String(secret).length < 32) throw new Error('ESCROW_SECRET must be at least 32 characters');
  const gas = deriveKeypair(secret, 'gas');
  const keyFor = (id) => deriveKeypair(secret, `escrow:${id}`);

  const q = {
    round: db.prepare('SELECT * FROM escrow_rounds WHERE id = ?'),
    insertRound: db.prepare(`INSERT INTO escrow_rounds (id, room, game, stake, escrow, wallet_a, wallet_b, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'funding', ?, ?)`),
    bumpFunding: db.prepare('UPDATE escrow_rounds SET funding_last_valid = MAX(funding_last_valid, ?), updated_at = ? WHERE id = ?'),
    setStatus: db.prepare('UPDATE escrow_rounds SET status = ?, updated_at = ? WHERE id = ?'),
    setOutcome: db.prepare("UPDATE escrow_rounds SET status = 'settling', outcome = ?, updated_at = ? WHERE id = ?"),
    setStuck: db.prepare("UPDATE escrow_rounds SET status = 'stuck', note = ?, updated_at = ? WHERE id = ?"),
    setSwept: db.prepare('UPDATE escrow_rounds SET swept = 1, updated_at = ? WHERE id = ?'),
    reopen: db.prepare("UPDATE escrow_rounds SET status = 'settling', updated_at = ? WHERE id = ?"),
    withStatus: db.prepare('SELECT * FROM escrow_rounds WHERE status = ? ORDER BY created_at'),
    unswept: db.prepare("SELECT * FROM escrow_rounds WHERE status = 'settled' AND swept = 0 ORDER BY created_at"),
    deposits: db.prepare('SELECT * FROM escrow_deposits WHERE round = ? ORDER BY created_at'),
    deposit: db.prepare('SELECT * FROM escrow_deposits WHERE signature = ?'),
    pendingDeposits: db.prepare("SELECT d.*, r.escrow FROM escrow_deposits d JOIN escrow_rounds r ON r.id = d.round WHERE d.status = 'sent'"),
    insertDeposit: db.prepare(`INSERT OR IGNORE INTO escrow_deposits (signature, round, seat, sender, lamports, checked, last_valid, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'sent', ?)`),
    depositStatus: db.prepare('UPDATE escrow_deposits SET status = ?, error = ? WHERE signature = ?'),
    payouts: db.prepare('SELECT * FROM escrow_payouts WHERE round = ? ORDER BY created_at'),
    insertPayout: db.prepare(`INSERT INTO escrow_payouts (signature, round, plan, last_valid, status, created_at)
      VALUES (?, ?, ?, ?, 'sent', ?)`),
    payoutStatus: db.prepare('UPDATE escrow_payouts SET status = ?, error = ? WHERE signature = ?'),
  };

  const issued = new Map(); // `${round}:${seat}` -> { blockhash, lastValid } of the deposit we last built
  const mismatchSince = new Map();
  const failures = new Map(); // round -> { count, retryAt }
  let gasBalance = null;
  let timer = null;
  let running = false;
  let again = false;

  const now = () => Date.now();
  const walletOf = (r, seat) => (seat === 'A' ? r.wallet_a : r.wallet_b);

  function seatState(id, seat) {
    const mine = q.deposits.all(id).filter((d) => d.seat === seat);
    if (mine.some((d) => d.status === 'confirmed')) return 'confirmed';
    if (mine.some((d) => d.status === 'sent')) return 'pending';
    return mine.length ? 'failed' : 'none';
  }

  function view(id) {
    const r = q.round.get(id);
    if (!r) return null;
    const deps = q.deposits.all(id);
    const payouts = q.payouts.all(id);
    const paid = payouts.filter((p) => p.status === 'confirmed');
    const primary = paid[0] ?? payouts.find(p => p.status === 'sent');
    const sig = (seat) => deps.find((d) => d.seat === seat && d.status === 'confirmed')?.signature ?? null;
    const settlement = {
      funding: null,
      live: null,
      settling: { status: 'pending', fee: primary ? JSON.parse(primary.plan).fee : null },
      stuck: { status: 'stuck' },
      settled: {
        status: paid.length ? 'paid' : 'nothing',
        signature: paid[0]?.signature ?? null,
        fee: paid[0] ? JSON.parse(paid[0].plan).fee : null,
        transfers: paid[0] ? JSON.parse(paid[0].plan).transfers : [],
      },
    }[r.status];
    return {
      address: r.escrow,
      deposits: { A: seatState(id, 'A'), B: seatState(id, 'B') },
      signatures: { A: sig('A'), B: sig('B') },
      settlement,
    };
  }

  function changed(id, kind) {
    try {
      onChange(id, kind, view(id));
    } catch (err) {
      log.error('escrow onChange failed', err);
    }
  }

  // ---------- Funding ----------

  function open({ id, room, game, stake, wallets }) {
    if (!Number.isSafeInteger(stake) || stake <= 0) throw new Error('A staked round needs a stake');
    const address = keyFor(id).address;
    q.insertRound.run(id, room, game, stake, address, wallets.A, wallets.B, now(), now());
    return { address };
  }

  // The transaction that moves this seat's stake into the escrow, unsigned.
  async function depositTx(id, seat) {
    const r = q.round.get(id);
    if (r?.status !== 'funding') throw new Error('This round is no longer taking stakes.');
    if (['pending', 'confirmed'].includes(seatState(id, seat))) throw new Error('Your stake is already in.');
    const wallet = walletOf(r, seat);
    const { blockhash, lastValidBlockHeight } = await rpc.latestBlockhash();
    // A retry in the same block would otherwise be the very same transaction,
    // with the same signature: one micro-lamport more makes each try its own.
    const tries = q.deposits.all(id).filter((d) => d.seat === seat).length;
    const tx = buildTx({
      payer: wallet,
      blockhash,
      instructions: [computeUnitLimit(UNIT_LIMIT), computeUnitPrice(microLamports + tries), transfer(wallet, r.escrow, r.stake)],
    });
    issued.set(`${id}:${seat}`, { blockhash, lastValid: lastValidBlockHeight });
    q.bumpFunding.run(lastValidBlockHeight, now(), id);
    return serializeTx(tx).toString('base64');
  }

  // The player signed it: check it is the stake going into this escrow,
  // from their wallet, then send it.
  async function submitDeposit(id, seat, base64) {
    const r = q.round.get(id);
    if (r?.status !== 'funding') return { ok: false, error: 'This round is no longer taking stakes.' };
    if (['pending', 'confirmed'].includes(seatState(id, seat))) return { ok: false, error: 'Your stake is already in.' };
    const wallet = walletOf(r, seat);
    let d;
    try {
      d = decodeTx(Buffer.from(String(base64), 'base64'));
    } catch {
      return { ok: false, error: "That isn't a transaction." };
    }
    const mine = issued.get(`${id}:${seat}`);
    if (!mine || d.blockhash !== mine.blockhash) return { ok: false, error: 'That stake request expired. Try again.' };
    if (d.keys[0] !== wallet || !verifyTx(d)) return { ok: false, error: "The wallet's signature didn't check out. Try again." };
    const into = systemTransfers(d).filter((t) => t.to === r.escrow);
    if (into.length !== 1 || into[0].from !== wallet || into[0].lamports !== r.stake) {
      return { ok: false, error: "That transaction doesn't move your stake into this round." };
    }
    const signature = encode(d.signatures[0]);
    q.insertDeposit.run(signature, id, seat, wallet, r.stake, 1, mine.lastValid, now());
    changed(id, 'deposit');
    try {
      await rpc.send(Buffer.from(String(base64), 'base64').toString('base64'));
    } catch (err) {
      // The node refused it (a JSON-RPC error): it never went out and can't
      // land. Anything else (a timeout) is unknown, so we keep watching it.
      if (err instanceof RpcError && err.code !== undefined) {
        const error = friendlySendError(err);
        q.depositStatus.run('failed', error, signature);
        changed(id, 'deposit');
        return { ok: false, error };
      }
      log.warn?.('deposit send: no answer, watching it', signature, err.message);
    }
    kick();
    return { ok: true, signature };
  }

  // For wallets that can only sign-and-send: the player tells us the
  // signature, and we read what it did once it lands.
  function reportDeposit(id, seat, signature) {
    const r = q.round.get(id);
    if (r?.status !== 'funding') return { ok: false, error: 'This round is no longer taking stakes.' };
    if (typeof signature !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{80,90}$/.test(signature)) return { ok: false, error: 'That is not a transaction signature.' };
    if (['pending', 'confirmed'].includes(seatState(id, seat))) return { ok: false, error: 'Your stake is already in.' };
    const mine = issued.get(`${id}:${seat}`);
    if (!mine) return { ok: false, error: 'That stake request expired. Try again.' };
    if (q.deposit.get(signature)) return { ok: false, error: 'That deposit was already counted.' };
    q.insertDeposit.run(signature, id, seat, walletOf(r, seat), r.stake, 0, mine.lastValid, now());
    changed(id, 'deposit');
    kick();
    return { ok: true, signature };
  }

  // Every System transfer a landed transaction made, including ones made by
  // programs it called.
  function transfersIn(t) {
    const top = t?.transaction?.message?.instructions ?? [];
    const inner = (t?.meta?.innerInstructions ?? []).flatMap((x) => x.instructions);
    return [...top, ...inner]
      .filter((ix) => ix.program === 'system' && ['transfer', 'transferWithSeed'].includes(ix.parsed?.type))
      .map((ix) => ({ from: ix.parsed.info.source, to: ix.parsed.info.destination, lamports: Number(ix.parsed.info.lamports) }));
  }

  async function checkDeposits() {
    const pending = q.pendingDeposits.all();
    if (!pending.length) return;
    const statuses = await rpc.statuses(pending.map((p) => p.signature));
    let height = null;
    for (const [i, dep] of pending.entries()) {
      const s = statuses[i];
      let next = null;
      let error = null;
      if (s?.err) {
        next = 'failed';
        error = 'It failed on-chain.';
      } else if (isLanded(s)) {
        next = 'confirmed';
        if (!dep.checked) {
          const sent = transfersIn(await rpc.transaction(dep.signature))
            .filter((t) => t.from === dep.sender && t.to === dep.escrow)
            .reduce((sum, t) => sum + t.lamports, 0);
          if (sent !== dep.lamports) {
            next = 'failed';
            error = "It didn't move the stake into this round.";
          }
        }
      } else {
        height ??= await rpc.blockHeight();
        if (height > dep.last_valid) {
          next = 'failed';
          error = 'It expired before it landed.';
        }
      }
      if (!next) continue;
      q.depositStatus.run(next, error, dep.signature);
      changed(dep.round, 'deposit');
      const r = q.round.get(dep.round);
      if (next === 'confirmed' && r.status === 'funding' && seatState(r.id, 'A') === 'confirmed' && seatState(r.id, 'B') === 'confirmed') {
        q.setStatus.run('live', now(), r.id);
        changed(r.id, 'funded');
      }
    }
  }

  // ---------- Settling ----------

  // The round is over: pay it out by its outcome, or refund it.
  function finish(id, outcome) {
    const r = q.round.get(id);
    if (!r || !['funding', 'live'].includes(r.status)) return false;
    q.setOutcome.run(JSON.stringify(outcome), now(), id);
    changed(id, 'settling');
    kick();
    return true;
  }

  // Deposits that landed in the escrow, read from the chain.
  async function scan(r) {
    const out = [];
    for (const s of await rpc.signaturesFor(r.escrow, 1000)) {
      if (s.err) continue;
      const known = q.deposit.get(s.signature);
      if (known?.status === 'confirmed' && known.checked) {
        out.push({ signature: s.signature, sender: known.sender, lamports: known.lamports });
        continue;
      }
      const t = await rpc.transaction(s.signature);
      if (!t || t.meta?.err) continue;
      for (const x of transfersIn(t)) {
        if (x.to === r.escrow && x.from !== r.escrow) out.push({ signature: s.signature, sender: x.from, lamports: x.lamports });
      }
    }
    return out;
  }

  function stuck(r, why) {
    q.setStuck.run(why, now(), r.id);
    log.error(`escrow round ${r.id} (${r.escrow}) needs a look: ${why}`);
    changed(r.id, 'stuck');
  }

  function failed(r, why) {
    const f = failures.get(r.id) ?? { count: 0 };
    f.count += 1;
    f.retryAt = now() + Math.min(60_000, 1000 * 2 ** f.count);
    failures.set(r.id, f);
    log.warn?.(`escrow payout for ${r.id} failed (${f.count}): ${why}`);
    if (f.count >= MAX_PAYOUT_FAILURES) stuck(r, `Payout failed ${f.count} times. Last error: ${why}`);
  }

  async function checkPayout(r, p) {
    const [s] = await rpc.statuses([p.signature]);
    if (s?.err) {
      q.payoutStatus.run('failed', JSON.stringify(s.err), p.signature);
      return failed(r, JSON.stringify(s.err));
    }
    if (isLanded(s)) {
      q.payoutStatus.run('confirmed', null, p.signature);
      failures.delete(r.id);
      q.setStatus.run('settled', now(), r.id);
      return changed(r.id, 'settled');
    }
    // Not seen yet. Once its blockhash is too old it can never land, and a
    // new payout is safe to build.
    if ((await rpc.blockHeight()) > p.last_valid) q.payoutStatus.run('expired', null, p.signature);
  }

  async function settle(r) {
    const deps = q.deposits.all(r.id);
    if (deps.some((d) => d.status === 'sent')) return; // wait until each one lands or expires
    const pays = q.payouts.all(r.id);
    const inFlight = pays.find((p) => p.status === 'sent');
    if (inFlight) return checkPayout(r, inFlight);
    if (now() < (failures.get(r.id)?.retryAt ?? 0)) return;

    const counted = new Set(pays.filter((p) => p.status === 'confirmed').flatMap((p) => JSON.parse(p.plan).deposits));
    const [balance, found, platformBalance] = await Promise.all([
      rpc.balance(r.escrow),
      scan(r),
      rpc.balance(platform).catch(() => null), // can't tell: send it the fee as usual
    ]);
    const fresh = found.filter((d) => !counted.has(d.signature));
    if (balance === 0 && !fresh.length) {
      q.setStatus.run('settled', now(), r.id);
      return changed(r.id, 'settled');
    }
    // After the first payout, anything new arrived late and goes back.
    const outcome = counted.size ? { refund: 'late' } : JSON.parse(r.outcome);
    const plan = payoutPlan({
      deposits: fresh, stake: r.stake, wallets: { A: r.wallet_a, B: r.wallet_b }, outcome, platform, feeBps,
      platformMin: platformBalance === 0 ? RENT_EXEMPT_MINIMUM : 0,
    });
    const total = plan.transfers.reduce((sum, t) => sum + t.lamports, 0);
    if (total !== balance) {
      // The balance and the deposits found don't agree yet (one RPC node a
      // step behind another): wait for them to line up.
      if (!mismatchSince.has(r.id)) mismatchSince.set(r.id, now());
      if (now() - mismatchSince.get(r.id) > MISMATCH_LIMIT_MS) stuck(r, `Escrow holds ${balance} lamports but the deposits found add up to ${total}.`);
      return;
    }
    mismatchSince.delete(r.id);

    const { blockhash, lastValidBlockHeight } = await rpc.latestBlockhash();
    const tx = signTx(
      buildTx({
        payer: gas.address,
        blockhash,
        instructions: [
          computeUnitLimit(UNIT_LIMIT),
          computeUnitPrice(microLamports + pays.length), // each try its own transaction
          ...plan.transfers.map((t) => transfer(r.escrow, t.to, t.lamports)),
        ],
      }),
      gas,
      keyFor(r.id),
    );
    const signature = txId(tx);
    // Written down before it goes out.
    q.insertPayout.run(signature, r.id, JSON.stringify(plan), lastValidBlockHeight, now());
    changed(r.id, 'planned');
    try {
      await rpc.send(serializeTx(tx).toString('base64'));
    } catch (err) {
      if (err instanceof RpcError && err.code !== undefined) {
        q.payoutStatus.run('failed', err.message, signature);
        failed(r, err.message);
      } else {
        log.warn?.('payout send: no answer, watching it', signature, err.message);
      }
    }
  }

  // Once no deposit we built can land any more, check the address one last time.
  async function sweep() {
    const rounds = q.unswept.all();
    if (!rounds.length) return;
    const height = await rpc.blockHeight();
    for (const r of rounds) {
      if (height <= r.funding_last_valid) continue;
      if ((await rpc.balance(r.escrow)) > 0) {
        q.reopen.run(now(), r.id);
        changed(r.id, 'settling');
      } else {
        q.setSwept.run(now(), r.id);
      }
    }
  }

  async function tick() {
    if (running) {
      again = true;
      return;
    }
    running = true;
    try {
      await checkDeposits();
      for (const r of q.withStatus.all('settling')) {
        try {
          await settle(r);
        } catch (err) {
          log.warn?.(`escrow settle ${r.id}: ${err.message}`);
        }
      }
      await sweep();
    } catch (err) {
      log.warn?.(`escrow tick: ${err.message}`);
    } finally {
      running = false;
      if (again) {
        again = false;
        setImmediate(tick);
      }
    }
  }

  function kick() {
    setImmediate(tick);
  }

  async function refreshGas() {
    try {
      gasBalance = await rpc.balance(gas.address);
    } catch (err) {
      log.warn?.(`escrow: could not read the gas wallet: ${err.message}`);
    }
  }

  return {
    gasAddress: gas.address,
    addressFor: (id) => keyFor(id).address,
    // New staked rounds need a gas wallet that can pay for their payouts.
    available: () => gasBalance !== null && gasBalance >= MIN_GAS,
    // The stake, the network fee, and the little SOL a wallet has to keep
    // after it pays (a payment that leaves less than that fails).
    async canAfford(address, stake) {
      try {
        return (await rpc.balance(address)) >= stake + 10_000 + RENT_EXEMPT_MINIMUM;
      } catch {
        return true; // can't tell: the deposit itself will say
      }
    },
    open,
    depositTx,
    submitDeposit,
    reportDeposit,
    finish,
    view,
    tick,
    async start() {
      await refreshGas();
      if (!this.available()) log.warn?.(`escrow: fund the gas wallet ${gas.address} with at least 0.01 SOL; staked duels are paused until then`);
      try {
        if ((await rpc.balance(platform)) === 0) log.warn?.(`escrow: the platform wallet ${platform} is empty; small duels skip their 1% fee until it holds 0.001 SOL`);
      } catch {
        /* checked again on the first payout */
      }
      // Rounds a restart interrupted can't be finished: their stakes go back.
      for (const status of ['funding', 'live']) for (const r of q.withStatus.all(status)) finish(r.id, { refund: 'restart' });
      timer = setInterval(tick, tickMs);
      setInterval(refreshGas, 60_000).unref?.();
      timer.unref?.();
      kick();
    },
    stop() {
      clearInterval(timer);
    },
  };
}
