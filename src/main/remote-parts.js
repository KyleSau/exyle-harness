'use strict';
/**
 * What a request from a phone (exyle.ai/remote) or from another computer may carry into this computer's engine
 * (remote-link.js, index.js). Each route takes only the fields the phone page (web/public/js/remote.js) and the app's
 * window (app.js) send, each of the kind they send:
 *
 *   POST /session                             { title, linked }
 *   PATCH /session/:id                        { title }
 *   DELETE /session/:id                       nothing
 *   POST /session/:id/prompt_async, /message  { parts, model, agent }
 *   POST /session/:id/command                 { command, arguments, model, agent, parts }, with no words after it
 *   POST /session/:id/revert                  { messageID }
 *   POST /session/:id/abort, /unrevert        nothing
 *   POST /permission/:id/reply                { reply: once, always or reject }
 *
 * Anything else that changes something is refused. The engine takes more fields on these routes (tools, permission,
 * system and others), and some of them turn approvals off for a task: from a phone that would let the agent change
 * files or run commands with nobody asked, even in Read only. The agent is one of the Mode menu's (chat, build, plan).
 *
 * Parts are text, and files sent along as data: addresses (text, or a PNG, JPEG or WebP picture), with no other
 * fields. Never a file: or any other address: the engine reads a file part's address itself, so a path would put a
 * file of this computer into the task without anyone here choosing it, and the answer goes back to whoever sent it.
 * A command's words go through the engine's own expansions before any approval (!`...` runs a program, @path reads a
 * file), so from a phone or another computer a command runs as it is, with nothing after its name.
 *
 * The window's own requests are not checked here: its attachments are paths, and only the window may send those.
 */
const MIME = /^(text\/plain|image\/(png|jpeg|webp))$/;
const MAX_PARTS = 21; // the text and up to 20 files
const MODES = new Set(['chat', 'build', 'plan']);
const REPLIES = new Set(['once', 'always', 'reject']);

function refuse(message) {
  return Object.assign(new Error(`Not allowed: ${message}`), { status: 403 });
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const text = (max) => (v) => typeof v === 'string' && v.length <= max;
const model = (v) => isObject(v) && Object.keys(v).every((k) => k === 'providerID' || k === 'modelID') && text(100)(v.providerID) && text(300)(v.modelID);
const agent = (v) => MODES.has(v);
const list = (v) => Array.isArray(v);

/** The body, refused when it holds a field `fields` does not name or a value that fails that field's check. */
function only(body, fields, what) {
  const b = body === undefined || body === null ? {} : body;
  if (!isObject(b)) throw refuse(`${what} needs its fields.`);
  for (const key of Object.keys(b)) {
    if (!Object.hasOwn(fields, key)) throw refuse(`${what} from a phone or another computer cannot carry "${key.slice(0, 24)}".`);
    if (!fields[key](b[key])) throw refuse(`${what} from a phone or another computer: "${key.slice(0, 24)}" is not what the app sends.`);
  }
  return b;
}

/** Text parts ({type, text}) where `withText`, and file parts ({type, mime, url, filename}) with a data: address. */
function checkParts(parts, { withText, min }) {
  if (!Array.isArray(parts) || parts.length < min || parts.length > MAX_PARTS) throw refuse('a message needs text or files (at most 20).');
  for (const part of parts) {
    const type = isObject(part) ? part.type : '';
    if (type === 'text' && withText) {
      if (typeof part.text !== 'string') throw refuse('a text part needs text.');
      only(part, { type: () => true, text: () => true }, 'A text part');
      continue;
    }
    if (type === 'file') {
      const m = /^data:([\w.+-]+\/[\w.+-]+)(;[^,]*)?,/.exec(typeof part.url === 'string' ? part.url : '');
      if (!m || !MIME.test(m[1]) || part.mime !== m[1]) {
        throw refuse('files sent from a phone or another computer come with the message, as text or a PNG, JPEG or WebP picture, never as a path on this computer.');
      }
      only(part, { type: () => true, mime: () => true, url: () => true, filename: text(255) }, 'A file');
      continue;
    }
    throw refuse(`a message sent from a phone or another computer cannot carry "${String(type).slice(0, 24)}" parts.`);
  }
}

function checkSend(body) {
  const b = only(body, { parts: list, model, agent }, 'A message');
  checkParts(b.parts, { withText: true, min: 1 });
}

function checkCommand(body) {
  const b = only(body, { command: (v) => typeof v === 'string' && /^\w[\w.:/-]{0,99}$/.test(v), arguments: text(4000), model: text(400), agent, parts: list }, 'A command');
  if (typeof b.command !== 'string') throw refuse('a command needs its name.');
  if (b.arguments && b.arguments.trim()) {
    throw refuse('from a phone or another computer a command runs as it is, with nothing after its name. Send the words as a message instead.');
  }
  if (b.parts !== undefined) checkParts(b.parts, { withText: false, min: 0 });
}

const ROUTES = [
  [/^POST \/session$/, (b) => only(b, { title: text(500), linked: (v) => v === false || text(200)(v) }, 'A new task')],
  [/^PATCH \/session\/ses_[\w-]+$/, (b) => only(b, { title: text(500) }, 'Renaming a task')],
  [/^DELETE \/session\/ses_[\w-]+$/, (b) => only(b, {}, 'Deleting a task')],
  [/^POST \/session\/ses_[\w-]+\/(prompt_async|message)$/, checkSend],
  [/^POST \/session\/ses_[\w-]+\/command$/, checkCommand],
  [/^POST \/session\/ses_[\w-]+\/revert$/, (b) => only(b, { messageID: (v) => typeof v === 'string' && /^msg_[\w-]{1,200}$/.test(v) }, 'Undo')],
  [/^POST \/session\/ses_[\w-]+\/(abort|unrevert)$/, (b) => only(b, {}, 'Stop or redo')],
  [/^POST \/permission\/per_[\w-]+\/reply$/, (b) => only(b, { reply: (v) => REPLIES.has(v) }, 'An answer to an approval')],
];

/**
 * Throws (status 403) when a request from a phone or another computer would change something in a way the phone page
 * and the app never ask for. Reading (GET) is left to the window's allow-list (index.js).
 */
function checkRemoteParts(method, p, body) {
  if (method === 'GET') return;
  const route = `${method} ${p}`;
  const hit = ROUTES.find(([re]) => re.test(route));
  if (!hit) throw refuse(`${String(method).slice(0, 8)} ${String(p).slice(0, 80)} from a phone or another computer.`);
  hit[1](body);
}

module.exports = { checkRemoteParts };
