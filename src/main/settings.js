'use strict';
/**
 * App settings in settings.json under the app's data folder. The API key is encrypted with the operating system's
 * key store (Electron safeStorage) and never written in plain text when encryption is available.
 */
const fs = require('node:fs');
const path = require('node:path');

const DEFAULTS = {
  gatewayURL: 'https://exyle.ai/v1',
  workspace: '',
  control: 'always', // off | ask | always: "Don't ask" by default; a saved choice is kept
  model: 'deepseek-v4.1-flash-abliterated', // DEFAULT_MODEL: exyle, exyle-open, or a model exyle lists by name (the Model menu)
  agent: 'build', // the mode menu: chat | build (Code) | debug | plan | loop
  showBrowser: false, // show the browser window while the agent uses it
  projects: [], // folders opened as projects, newest first (places.js)
  places: 0, // 1 once places.adoptOldDefault has run
  voiceConsent: '', // 'voice-v2' once the 18+ voice notice was accepted in the app ('voice-v1': the older notice)
  voiceShowExa: false, // "Show Exa" in a call: her 3D character above the call's bar (voice-panel.js), off by default
  // Let a phone or another computer signed in to the same account control this app through exyle.ai (remote-link.js).
  // On unless the person switched it off.
  remote: true,
  skillsOff: [], // skill names the agent is not offered (skills.js)
  skillFolders: [], // a project's skill folders the person said to use, found by the main process (skills.js)
  // "Send error counts to exyle": how tool calls end, as counts only (error-counts.js). OFF by default.
  errorCounts: false,
  // Settings > Connectors (connectors.js): the person's own MCP servers, changed only through the connectors calls.
  connectors: [],
  // A connector's pictures become a picture-reading model's description for models that read none (mcp-bridge.js).
  describePictures: true,
  // Settings > General (desk-extras.js): Windows notices while Exyle is not in front, the window's chime, and the
  // Quick Ask key ('' = off, else one of desk-extras QUICK_KEYS).
  notifyDone: true,
  notifyAsk: true,
  chime: 'default', // default | soft | off
  quickAsk: '',
  // Start the app when the person signs in to the computer (index.js applyLoginItem); on unless switched off.
  // At sign-in the window opens minimized and updates first if one is waiting.
  startAtLogin: true,
};

/** Settings of the retired developer mode (own model server): removed from the file when it is read. */
const RETIRED = ['developer', 'devBaseURL', 'devModels', 'devModel', 'devImages', 'devKeyEnc', 'devKeyPlain'];
const AGENTS = ['chat', 'build', 'debug', 'plan', 'loop'];
/** The Model menu's first choice: DeepSeek V4.1 Flash 1214, where exyle lists it. */
const DEFAULT_MODEL = 'deepseek-v4.1-flash-abliterated';

class Settings {
  constructor({ dir, safeStorage }) {
    this.file = path.join(dir, 'settings.json');
    this.safe = safeStorage;
    fs.mkdirSync(dir, { recursive: true });
    this.data = { ...DEFAULTS };
    try {
      Object.assign(this.data, JSON.parse(fs.readFileSync(this.file, 'utf8')));
    } catch {}
    if (RETIRED.some((k) => k in this.data)) {
      for (const k of RETIRED) delete this.data[k];
      this.save();
    }
    this.fixAddress();
    // Remote control is on by default. Until the person flips it themselves (remoteChosen), it is on: the file of
    // an older version always held remote: false, picked or not, so that false is not taken as a choice.
    if (this.data.remoteChosen !== true) this.data.remote = true;
    // Once, when the Model menu came: the old saved choice (exyle) gives way to the new first choice.
    if (this.data.modelMenu !== 1) {
      this.data.model = DEFAULT_MODEL;
      this.data.modelMenu = 1;
      this.save();
    }
  }

  save() {
    fs.writeFileSync(this.file, JSON.stringify(this.data, null, 2));
  }

  /** Everything except the key, safe to hand to the window. */
  public() {
    const { apiKeyEnc, apiKeyPlain, ...rest } = this.data;
    return { ...rest, hasApiKey: Boolean(apiKeyEnc || apiKeyPlain), catalog: this.catalog() };
  }

  get(name) {
    return this.data[name];
  }

  set(patch) {
    if ('remote' in patch && (patch.remote === true) !== (this.data.remote === true)) this.data.remoteChosen = true;
    for (const k of Object.keys(DEFAULTS)) if (k in patch) this.data[k] = patch[k];
    if ('apiKey' in patch) this.setApiKey(patch.apiKey);
    this.fixAddress();
    if (!AGENTS.includes(this.data.agent)) this.data.agent = 'build';
    this.data.remote = this.data.remote === true;
    this.data.errorCounts = this.data.errorCounts === true;
    this.data.voiceShowExa = this.data.voiceShowExa === true;
    this.data.notifyDone = this.data.notifyDone !== false;
    this.data.notifyAsk = this.data.notifyAsk !== false;
    if (!['default', 'soft', 'off'].includes(this.data.chime)) this.data.chime = 'default';
    if (!['', 'Alt+Space', 'Control+Space', 'Control+Shift+Space', 'Control+Alt+Space'].includes(this.data.quickAsk)) this.data.quickAsk = '';
    this.data.startAtLogin = this.data.startAtLogin !== false;
    this.data.model = /^[\w.:\/@+-]{1,120}$/.test(String(this.data.model || '')) ? String(this.data.model) : DEFAULT_MODEL;
    this.save();
  }

  /** This computer's id for remote control: made once, kept, never set from the window. */
  deviceId() {
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(String(this.data.remoteId || ''))) {
      this.data.remoteId = 'pc_' + require('node:crypto').randomBytes(12).toString('base64url');
      this.save();
    }
    return this.data.remoteId;
  }

  setApiKey(key) {
    this.setSecret('apiKey', key);
  }

  /** Keys are kept encrypted with the system's key store when it has one: `${name}Enc`, else `${name}Plain`. */
  setSecret(name, key) {
    delete this.data[`${name}Enc`];
    delete this.data[`${name}Plain`];
    if (!key) return;
    if (this.safe && this.safe.isEncryptionAvailable()) this.data[`${name}Enc`] = this.safe.encryptString(String(key)).toString('base64');
    else this.data[`${name}Plain`] = String(key);
  }

  secret(name) {
    if (this.data[`${name}Enc`] && this.safe) {
      try {
        return this.safe.decryptString(Buffer.from(this.data[`${name}Enc`], 'base64'));
      } catch {
        return '';
      }
    }
    return this.data[`${name}Plain`] || '';
  }

  /** A blank or broken server address (developer mode could leave one) is exyle's own, so the app can always connect. */
  fixAddress() {
    let ok = false;
    try {
      ok = /^https?:$/.test(new URL(String(this.data.gatewayURL || '')).protocol);
    } catch {}
    if (!ok) {
      this.data.gatewayURL = DEFAULTS.gatewayURL;
      this.save();
    }
  }

  /**
   * The models exyle lists by name (GET /v1/models), as last read from the gateway: [{ id, name, images, needsPlan,
   * price }]. Kept so the menu and the engine have them when the gateway can't be reached at start. Only the main
   * process writes it (setCatalog), with what the gateway said.
   */
  catalog() {
    return Array.isArray(this.data.catalog) ? this.data.catalog.filter((m) => m && typeof m.id === 'string') : [];
  }

  setCatalog(list) {
    this.data.catalog = list;
    this.save();
  }

  /**
   * The settings files and folders the person has said yes to (main/folder-check.js). Not one of the settings the
   * window can write: only the main process adds to it, with what it found itself.
   */
  trusted() {
    return Array.isArray(this.data.trusted) ? this.data.trusted.filter((p) => typeof p === 'string') : [];
  }

  trust(paths) {
    this.data.trusted = [...new Set([...this.trusted(), ...paths.map(String)])].slice(-500);
    this.save();
  }

  apiKey() {
    return this.secret('apiKey');
  }
}

module.exports = { Settings, DEFAULTS, AGENTS, RETIRED, DEFAULT_MODEL };
