# Third-party software

The MIT licence in [LICENSE](LICENSE) covers Exyle's own code. These parts keep their own licences.

## In this repository

| Part | Where | Licence |
| --- | --- | --- |
| LivLiv Player 0.7.2 | `src/renderer/vendor/livliv-0.7.2` | Apache-2.0, with Unicode-3.0 data (see its NOTICE.txt) |
| three.js 0.186.0 | `src/renderer/vendor/three-0.186.0` | MIT |
| @pixiv/three-vrm 3.5.5 | `src/renderer/vendor/three-vrm-3.5.5` | MIT |
| xterm.js 6.1.0-beta.291 | `src/renderer/vendor/xterm-6.1.0-beta.291` | MIT |
| PDF.js 6.5.438 | `src/main/vendor/pdfjs-6.5.438` | Apache-2.0 |
| Transformers.js 4.3.2 | `src/dictation/runtime` | Apache-2.0 (two import paths changed, see SOURCES.txt) |
| ONNX Runtime Web 1.31.1 | `src/dictation/runtime` | MIT |
| DM Sans | `src/renderer/sans.woff2` | SIL Open Font License 1.1 (`src/renderer/OFL.txt`) |

The licence text of each is in its folder.

## Installed by npm

Electron (MIT), electron-updater and electron-builder (MIT), OpenCode (`opencode-ai`, MIT) and Playwright MCP
(`@playwright/mcp`, Apache-2.0).

## Fetched when an installer is built

ripgrep (MIT or Unlicense) and the Whisper small speech model (`onnx-community/whisper-small`, Apache-2.0).

## Names

The Exyle name and logo are not covered by the MIT licence. Please give a changed version its own name.
