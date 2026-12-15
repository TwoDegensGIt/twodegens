// Duels: two random players, one game, one stake each. The winner takes the
// pot. Stakes sit in an escrow address of the round's own until it ends
// (lib/escrow.js), and every result can be checked by both players:
//
// Coin flip and dice use a seed from the server and one from each player.
// The server shows sha256(serverSeed) before anyone plays, so it can't change
// its seed afterwards. Each player then seals their own seed the same way,
// sha256(seed), and the seeds are only revealed once both are sealed. So
// nobody, the server included, can pick a seed after seeing another one.
// A seed revealed to the server isn't passed on until both are in, so holding
// one back can't tell anyone the result: a round where a seed doesn't come in
// time (a phone paused the page, a connection dropped) is called off and the
// stakes go back. When the round ends the server seed is shown and anyone can
// redo the maths:
//
//   hash = sha256(`${serverSeed}:${seedA}:${seedB}`)            (hex)
//   flip: first 8 hex digits as a number, even = heads, odd = tails
//   dice: digits 0-7 for player A, 8-15 for player B, each % 100 + 1
//
// Rock paper scissors needs no luck, only a fair reveal: each player sends
// sha256(`${move}:${salt}`) first, and the moves are only shown once both
// are revealed, so nobody can wait and counter.
//
// The browser checks all of this itself (public/duel.js) and says so.

import { createHash, randomBytes } from 'node:crypto';

export const GAMES = {
  flip: { label: 'Coin flip', verb: 'Flip' },
  dice: { label: 'Dice duel', verb: 'Roll' },
  rps: { label: 'Rock paper scissors', verb: 'Throw' },
};
export const SIDES = ['heads', 'tails'];
export const MOVES = ['rock', 'paper', 'scissors'];
// Stake per player, in SOL. The pot is twice the stake. 0 plays for fun.
export const STAKES = [0, 0.01, 0.05, 0.1, 0.25, 0.5, 1];
export const MAX_STAKE_SOL = 1;
// Both players have this long to press Flip / Roll / Throw once the round
// starts. Then each browser reveals its sealed seed or throw by itself; one
// that hasn't within REVEAL_SECONDS calls the round off.
export const ROUND_SECONDS = 60;
export const REVEAL_SECONDS = 15;
// A staked round first waits this long for both stakes to land in escrow.
export const DEPOSIT_SECONDS = 90;

export const sha256 = (text) => createHash('sha256').update(text).digest('hex');
export const newSeed = () => randomBytes(32).toString('hex');
const HEX = /^[0-9a-f]{16,128}$/;
export const isSeed = (s) => typeof s === 'string' && HEX.test(s);
export const isHash = (s) => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);

// "0.1", "0.1 sol", 0.1, "free" -> 0.1. Only the listed stakes are allowed.
export function parseStake(raw) {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: 0 };
  const text = String(raw).trim().toLowerCase().replace(/\s*sol$/, '');
  if (text === 'free' || text === '0') return { ok: true, value: 0 };
  const n = Number(text);
  if (!Number.isFinite(n) || n < 0) return { ok: false, error: `Stake is a number of SOL: ${STAKES.slice(1).join(', ')}, or free.` };
  if (n > MAX_STAKE_SOL) return { ok: false, error: `The most you can stake is ${MAX_STAKE_SOL} SOL a round.` };
  const value = STAKES.find((s) => Math.abs(s - n) < 1e-9);
  if (value === undefined) return { ok: false, error: `Pick a stake: ${STAKES.slice(1).join(', ')} SOL, or free.` };
  return { ok: true, value };
}

// A challenge as typed or sent from the panel: { game, stake, call }.
export function validateChallenge(raw) {
  const game = String(raw?.game ?? '').toLowerCase();
  if (!GAMES[game]) return { ok: false, error: 'Pick a game: coin flip, dice or rock paper scissors.' };
  const stake = parseStake(raw?.stake);
  if (!stake.ok) return stake;
  let call = null;
  if (game === 'flip') {
    call = String(raw?.call ?? 'heads').toLowerCase();
    if (!SIDES.includes(call)) return { ok: false, error: 'Call heads or tails.' };
  }
  return { ok: true, value: { game, stake: stake.value, call } };
}

export const fmtSol = (n) => `${Math.round(n * 1000) / 1000} SOL`;
export const stakeText = (stake) => (stake ? `${fmtSol(stake)} each` : 'For fun');

export function challengeText({ game, stake, call }) {
  return `${GAMES[game].label}${call ? ` (calls ${call})` : ''} · ${stakeText(stake)}`;
}

// Who wins a coin flip or a dice duel, from the seeds.
export function luck(game, serverSeed, seeds, call, challenger) {
  const hash = sha256(`${serverSeed}:${seeds.A}:${seeds.B}`);
  if (game === 'flip') {
    const face = parseInt(hash.slice(0, 8), 16) % 2 === 0 ? 'heads' : 'tails';
    const winner = face === call ? challenger : challenger === 'A' ? 'B' : 'A';
    return { hash, face, winner };
  }
  const rolls = { A: (parseInt(hash.slice(0, 8), 16) % 100) + 1, B: (parseInt(hash.slice(8, 16), 16) % 100) + 1 };
  const winner = rolls.A === rolls.B ? null : rolls.A > rolls.B ? 'A' : 'B';
  return { hash, rolls, winner };
}

const BEATS = { rock: 'scissors', paper: 'rock', scissors: 'paper' };

export function rps(moves) {
  if (moves.A === moves.B) return { winner: null };
  return { winner: BEATS[moves.A] === moves.B ? 'A' : 'B' };
}

export const sealOf = (move, salt) => sha256(`${move}:${salt}`);
