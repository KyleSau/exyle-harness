'use strict';
/**
 * What was said in voice calls, kept with the chat it happened in, so a call stays part of the conversation and
 * shows again when the chat is opened later. Words only: the sound of a call is never saved.
 *
 * One JSON file per chat (the engine session the call was in): <userData>/voice-log/<session id>.json, a list of
 * turns in the order they were said:
 *   { id, call, kind: 'call', at, seconds? }   the call itself: when it started, how long it ran (once it ended)
 *   { id, call, kind: 'you', at, text }        the person's words
 *   { id, call, kind: 'exa', at, text }        Exa's words
 *   { id, call, kind: 'media', at, media }     a picture or video made during the call (a file in <userData>/media)
 * The window adds and changes turns one at a time (put: a turn with a known id replaces it, as when Exa is cut off
 * and her line is corrected). Everything the window sends is checked here; a list is capped in turns and bytes.
 * When a chat is deleted (by the engine, or a linked account's chat: watch(), wired in index.js), its file goes too,
 * and stays gone: a call still going on in it writes nothing more for it.
 */
const fs = require('node:fs');
const path = require('node:path');
const { NAME } = require('./media-mcp');

const SID = /^ses_[\w-]{4,80}$/;
const ID = /^v[a-z0-9]{6,40}$/;
const KINDS = new Set(['call', 'you', 'exa', 'media']);
const MAX_TURNS = 3000;
const MAX_TEXT = 4000;
const MAX_BYTES = 1_500_000;
// When a turn may have happened: from 2020 to a day from now (a clock a little ahead is no reason to lose words).
const EARLIEST = Date.UTC(2020, 0, 1);

/** A turn as it may be kept (only the fields above, each checked), or null. */
function clean(turn, now = Date.now()) {
  if (!turn || typeof turn !== 'object') return null;
  const { id, call, kind, at } = turn;
  // Strings only: a list such as ['v1234567'] would pass the pattern as text and then never match its own id.
  if (typeof id !== 'string' || typeof call !== 'string' || !ID.test(id) || !ID.test(call) || !KINDS.has(kind)) return null;
  if (typeof at !== 'number' || !Number.isFinite(at) || at < EARLIEST || at > now + 86_400_000) return null;
  const out = { id, call, kind, at: Math.round(at) };
  if (kind === 'you' || kind === 'exa') {
    const text = typeof turn.text === 'string' ? turn.text.trim().slice(0, MAX_TEXT) : '';
    if (!text) return null;
    out.text = text;
  } else if (kind === 'media') {
    if (typeof turn.media !== 'string' || !NAME.test(turn.media)) return null;
    out.media = turn.media;
  } else if (turn.seconds !== undefined && turn.seconds !== null) {
    if (!Number.isInteger(turn.seconds) || turn.seconds < 0 || turn.seconds > 86_400) return null;
    out.seconds = turn.seconds;
  }
  return out;
}

class VoiceLog {
  constructor({ dir }) {
    this.dir = dir;
    this.gone = new Set(); // chats deleted while this app runs: a call still on in one writes nothing more for it
  }

  file(sid) {
    return typeof sid === 'string' && SID.test(sid) ? path.join(this.dir, `${sid}.json`) : null;
  }

  /** The chat's turns, oldest first; [] for a chat with none (or a name that is not a chat's). */
  read(sid) {
    const file = this.file(sid);
    if (!file) return [];
    let list;
    try {
      list = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return [];
    }
    return Array.isArray(list) ? list.slice(0, MAX_TURNS).map((t) => clean(t)).filter(Boolean) : [];
  }

  /** Adds a turn, or replaces the one with its id. false when the turn or chat is not valid or the list is full. */
  put(sid, turn) {
    const file = this.file(sid);
    const t = clean(turn);
    if (!file || !t || this.gone.has(sid)) return false;
    const list = this.read(sid);
    const i = list.findIndex((x) => x.id === t.id);
    if (i >= 0) {
      if (list[i].call !== t.call || list[i].kind !== t.kind) return false; // an id names one turn for good
      list[i] = t;
    } else {
      if (list.length >= MAX_TURNS) return false;
      list.push(t);
    }
    const json = JSON.stringify(list);
    if (Buffer.byteLength(json) > MAX_BYTES) return false;
    fs.mkdirSync(this.dir, { recursive: true });
    // Written aside and moved into place, so a crash mid-write never leaves half a file.
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, json);
    try {
      fs.renameSync(tmp, file);
    } catch {
      fs.writeFileSync(file, json); // the file was held open elsewhere for a moment (Windows): write it in place
      fs.rmSync(tmp, { force: true });
    }
    return true;
  }

  /** Forgets a chat's calls (the chat was deleted), for good: later turns of a call still on in it are refused. */
  remove(sid) {
    const file = this.file(sid);
    if (!file) return;
    this.gone.add(sid);
    try {
      fs.rmSync(file, { force: true });
    } catch {} // held open for a moment (Windows): never let it break the event that told of the deletion
  }

  /** A deleted chat's calls go with it: the engine's chats and linked accounts' chats (their 'event' emitters). */
  watch(...sources) {
    const forget = (ev) => {
      if (ev && ev.type === 'session.deleted' && ev.properties && ev.properties.info) this.remove(ev.properties.info.id);
    };
    for (const s of sources) if (s && typeof s.on === 'function') s.on('event', forget);
  }
}

module.exports = { VoiceLog, clean, MAX_TURNS, MAX_TEXT, MAX_BYTES };
