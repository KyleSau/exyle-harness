'use strict';
/**
 * Runs when electron-builder has put an app together and before it is wrapped as an installer.
 *
 * Every system: stops the build unless the app carries the agent engine and its search program (ripgrep). Windows
 * 0.1.1 was built with `npm run dist`, which then skipped tools/prepare-search.js, and shipped without
 * engine/bin/rg.exe: on a computer with no `rg` of its own, the engine then downloaded ripgrep from GitHub at the
 * first task. Nothing on the build computer showed it, because that computer had another rg on its search path.
 *
 * macOS only: gives the app a local ("ad-hoc") signature. A Mac with an Apple processor refuses to start any
 * program that carries no signature at all. This is not an Apple Developer ID: Gatekeeper still stops the app the
 * first time, until the person allows it in System Settings. Signing with a Developer ID and Apple's notarization
 * need the owner's Apple account.
 */
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

/** Throws unless the packed app holds engine/opencode and engine/bin/rg (with .exe on Windows). */
function checkEngine(context) {
  const mac = context.electronPlatformName === 'darwin';
  const exe = context.electronPlatformName === 'win32' ? '.exe' : '';
  const resources = mac
    ? path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, 'Contents', 'Resources')
    : path.join(context.appOutDir, 'resources');
  const missing = [path.join('engine', `opencode${exe}`), path.join('engine', 'bin', `rg${exe}`)]
    .filter((rel) => !fs.existsSync(path.join(resources, rel)));
  if (missing.length) {
    throw new Error(`The app is missing ${missing.join(' and ')}. Run tools/prepare-engine.js and then tools/prepare-search.js before building.`);
  }
}

exports.default = async function afterPack(context) {
  checkEngine(context);
  if (context.electronPlatformName !== 'darwin') return;
  const app = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'inherit' });
  // Fails the build if anything inside is left unsigned or the seal does not hold.
  execFileSync('codesign', ['--verify', '--deep', '--strict', '--verbose=2', app], { stdio: 'inherit' });
};
