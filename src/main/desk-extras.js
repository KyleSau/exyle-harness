'use strict';
/**
 * Settings > General:
 *  - Notifications: a Windows notice when a task finishes or needs the person's OK, only while Exyle is not in front.
 *    Clicking it brings Exyle up on that task. The chime is played by the window (renderer/notify.js).
 *  - Quick Ask: a key that brings Exyle up from anywhere on a new chat, off until the person picks one.
 */

const QUICK_KEYS = ['Alt+Space', 'Control+Space', 'Control+Shift+Space', 'Control+Alt+Space'];
const KINDS = { done: 'notifyDone', error: 'notifyDone', ask: 'notifyAsk' };

const clip = (s, n) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** What a notice says: { title, body } from what the window sent. */
function noticeText({ kind, title, detail } = {}) {
  const task = clip(title, 80) || 'Task';
  if (kind === 'ask') return { title: 'Exyle needs your OK', body: clip(`${task}: ${detail || 'a step is waiting for you'}`, 200) };
  if (kind === 'error') return { title: 'Task stopped', body: clip(`${task}: ${detail || 'it ran into an error'}`, 200) };
  return { title: 'Task finished', body: task };
}

function registerExtras({ app, ipcMain, globalShortcut, Notification, settings, send, getWin, icon, test = false }) {
  const shown = new Set(); // notices kept from being collected before they are clicked
  let quickKey = '';

  function bringUp() {
    const win = getWin();
    if (!win || win.isDestroyed()) return null;
    if (win.isMinimized()) win.restore();
    if (!win.isVisible()) win.show();
    win.focus();
    return win;
  }

  ipcMain.handle('notify:show', (_e, o = {}) => {
    const setting = KINDS[o.kind];
    if (!setting || settings.get(setting) === false) return false;
    const win = getWin();
    if (!win || win.isDestroyed() || (win.isFocused() && win.isVisible() && !win.isMinimized())) return false;
    if (o.kind === 'ask') win.flashFrame(true);
    if (!Notification || !Notification.isSupported()) return true; // the chime and the taskbar flash still tell
    const n = new Notification({ ...noticeText(o), silent: true, ...(icon ? { icon } : {}) });
    const sid = /^[\w-]{1,100}$/.test(String(o.sessionId || '')) ? String(o.sessionId) : '';
    n.on('click', () => {
      shown.delete(n);
      if (bringUp() && sid) send('notify:open', sid);
    });
    n.on('close', () => shown.delete(n));
    shown.add(n);
    n.show();
    return true;
  });

  /** Try a new shortcut before giving up the working one or saving any other preferences. */
  function applyQuickAsk(want = settings.get('quickAsk') || '') {
    if (want === quickKey) return '';
    if (want !== '' && !QUICK_KEYS.includes(want)) return 'That key is not offered.';
    if (want && !test) {
      let ok = false;
      try {
        ok = globalShortcut.register(want, () => {
          if (bringUp()) send('quick-ask');
        });
      } catch {}
      if (!ok) return `${want.replace('Control', 'Ctrl')} is taken by another program. Pick another key.`;
    }
    if (quickKey && !test) globalShortcut.unregister(quickKey);
    quickKey = want;
    return '';
  }

  ipcMain.handle('quickask:apply', () => {
    const error = applyQuickAsk();
    return { key: quickKey, error };
  });
  app.on('will-quit', () => {
    try {
      globalShortcut.unregisterAll();
    } catch {}
  });
  return { applyQuickAsk, bringUp };
}

module.exports = { registerExtras, noticeText, QUICK_KEYS };
