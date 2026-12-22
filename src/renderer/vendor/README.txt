Third-party code served by exyle.ai
===================================

These files are copies of open-source libraries, stored here because the site's pages only run scripts
served from exyle.ai itself. They are used by the voice companion (/js/avatar.js) and loaded only when
the companion is shown.

livliv-0.7.2/       LivLiv Player 0.7.2 (npm @livliv-dev/player), Apache License 2.0.
                    Copyright 2026 LivLiv. See livliv-0.7.2/LICENSE.txt and livliv-0.7.2/NOTICE.txt.
                    Files: dist/body.js, dist/vrm.js, dist/voice.js and the chunks they import.
                    src/runtime/zh-table.ts (chunks/zh-table-*.js) is under the Unicode License V3, as NOTICE.txt says.

three-0.186.0/      three.js 0.186.0 (npm three), MIT License. See three-0.186.0/LICENSE.txt.
                    Files: build/three.module.js, build/three.core.js,
                    examples/jsm/loaders/GLTFLoader.js (as jsm/loaders/),
                    examples/jsm/utils/BufferGeometryUtils.js and SkeletonUtils.js (as jsm/utils/).

three-vrm-3.5.5/    @pixiv/three-vrm 3.5.5, MIT License, (c) pixiv Inc. See three-vrm-3.5.5/LICENSE.txt.
                    File: lib/three-vrm.module.min.js.

xterm-6.1.0-beta.291/
                    xterm.js 6.1.0-beta.291 (npm @xterm/xterm, upstream commit 699f5537), MIT License.
                    (c) The xterm.js authors, SourceLair Private Company and Christopher Jeffrey.
                    See xterm-6.1.0-beta.291/LICENSE.txt. Files: lib/xterm.js and css/xterm.css (as xterm.js and
                    xterm.css). Used by the desktop app's terminal (terminal.js), loaded the first time one opens.
                    Copied 16 Dec 2026 from the package as installed with Cursor, which ships this version.

Changes made here
-----------------
Only import paths were changed (and one comment removed, in xterm.js), so that the files load each other
from this folder instead of by package name (the site has no bundler and allows no scripts from other sites).
Each changed file starts with a comment saying so:
  livliv-0.7.2/vrm.js                       `three`, `three/examples/jsm/loaders/GLTFLoader.js` and
                                            `@pixiv/three-vrm` -> /vendor/... paths
  three-vrm-3.5.5/three-vrm.module.min.js   "three" -> ../three-0.186.0/three.module.js
  three-0.186.0/jsm/loaders/GLTFLoader.js,
  three-0.186.0/jsm/utils/*.js              'three' -> ../../three.module.js
  xterm-6.1.0-beta.291/xterm.js             the source-map comment at the end (it named a server of the copy it
                                            came from) was removed
Nothing else in any file was changed.

The others were downloaded 15 Dec 2026 from https://registry.npmjs.org (the packages' published tarballs).
