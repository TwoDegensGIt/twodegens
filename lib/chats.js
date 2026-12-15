// Launched chats. A room that launches a coin becomes a chat that stays open
// until both devs close it, and stays readable in Chats after that. Each chat
// is one row in the database (lib/db.js), rewritten shortly after a change.

import { sharedDb, createStore } from './db.js';

const SAVE_DELAY_MS = 400;

// What a chat keeps. Picks are kept so the cards in the chat still show who
// picked what; keys and timers end with the launch.
const SAVED = [
  'id', 'devs', 'msgSeq', 'messages', 'draft', 'picks', 'locked', 'settingsMsg', 'status', 'launch',
  'closedBy', 'read', 'logos', 'banners', 'createdAt', 'launchedAt', 'closedAt', 'lastAt',
];

let store = null;
const db = () => (store ??= createStore(sharedDb()));

export async function loadChats() {
  return db().chats().filter((chat) => chat?.id && chat.devs?.A && chat.devs?.B);
}

const timers = new Map();
export const chatSnapshot = room => Object.fromEntries(SAVED.map(k => [k, room[k] ?? null]));

export function saveChat(room) {
  if (timers.has(room.id)) return;
  timers.set(
    room.id,
    setTimeout(() => {
      timers.delete(room.id);
      try {
        db().saveChat(chatSnapshot(room));
      } catch (err) {
        console.error('could not save chat', room.id, err.message);
      }
    }, SAVE_DELAY_MS),
  );
}

// Launched coins live in the same database.
export function launchStore() {
  return db();
}
