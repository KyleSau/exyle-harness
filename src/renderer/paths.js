'use strict';
/*
 * How the window writes a file's path: from the working folder down when the file is inside it
 * (pages\welcome.html), and in full when it is anywhere else, so that a change outside the folder is plain to see.
 * Windows paths are compared without case and with either slash.
 */
(function () {
  function inFolder(file, folder) {
    const f = String(file || '');
    const base = String(folder || '').replace(/[\\/]+$/, '');
    if (!base) return f;
    const windows = /^[A-Za-z]:[\\/]|^\\\\/.test(base);
    const norm = (s) => (windows ? s.replace(/\//g, '\\').toLowerCase() : s);
    const head = norm(base) + (windows ? '\\' : '/');
    return norm(f).startsWith(head) && f.length > head.length ? f.slice(head.length) : f;
  }

  window.exylePaths = { inFolder };
})();
