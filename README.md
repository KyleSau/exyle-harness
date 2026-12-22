# Exyle harness

The Exyle desktop agent: an Electron app that runs a coding agent on your own computer. It reads and edits files, runs
commands, drives a browser, and can split a big task across several agents at once. Windows, macOS and Linux.

![A swarm at work: one card per agent, with what it is doing now](docs/swarm-board.png)

This is the source of version 0.1.14 plus the newer swarm mode described below.

## Run it

You need Node.js 22 or later.

```
npm install
npm start
```

The app signs in to [exyle.ai](https://exyle.ai), which serves the models. The server itself is not in this
repository. The address is `gatewayURL` in `settings.json`, in the app's data folder. Swarm needs a paid plan there.

New installs work without asking first. To be asked, choose **Ask first** or **Read only** beside the message box.

Dictation does not work from this copy yet. It needs `src/dictation/runtime/transformers.web.min.js`, a file from the
npm package `@huggingface/transformers` 4.3.2 that is still to be added. `src/dictation/runtime/SOURCES.txt` says how it
is made. Everything else works without it.

## Swarm

Turn on **Swarm** beside the message box and say what you want done. A lead agent splits the work into parts. Agents
work on the parts at the same time, each on its own files. A check then reads the combined work and runs the tests, and
a summary goes into the chat.

Agents do the work, not only plan it. Each one has files, commands, web search and the page reader. The lead also gives
a part the browser, the apps on your computer (Windows) or pictures and video when it needs them. There is one browser
and one mouse, so one agent at a time uses each and the others go on meanwhile. A swarm follows your approval setting,
in a chat as in a folder; a chat's swarm keeps its files in a folder of its own. In Read only and Plan it only looks
things up. Agents are told to leave signing in, making accounts, CAPTCHAs, codes and payments to you, and to list those
steps under "Needs you".

While it runs you can:

- **See what each agent is doing.** Its card shows the current step and how long it has taken, its latest words, its
  to-do list, the files it changed with line counts, and its tokens.
- **Switch views.** Board shows the cards, Timeline shows who worked when, and Graph shows what waits for what.
- **Talk to it.** Send a message to one agent or to all of them. A working agent reads it before its next step. While
  the plan waits for you, a message changes the plan.
- **Try a part again.** A failed part goes on where it stopped, and so do the parts that waited for it.

When the agents finish, the lead reads their reports and adds parts for anything missing, unfinished or only described, at most twice.

![The same swarm as a timeline](docs/swarm-timeline.png)

The engine is `src/main/swarm.js`. The viewer is `src/renderer/swarm-view.js` and `swarm-board.js`. To see the viewer
without an account, open `test/swarm-view-demo/index.html?scene=running` in a browser.

## Reading web pages

`src/main/vendor/superbot-tools` holds the web tools: search, fetch, crawl and site map, with no npm dependencies. The
page reader (`src/scrape`) turns a page into clean Markdown and opens a real browser when a page needs one.

We measured it on Firecrawl's public `scrape-content-dataset-v1`, scored by F1 (higher is better):

| Test | This reader | Firecrawl |
| --- | ---: | ---: |
| Same saved HTML, 146 pages not used for tuning | **0.675** | 0.633 (open source, default settings) |
| Live pages, 100 not used for tuning | 0.534 | **0.607** (hosted service) |
| Of those, the 87 that let both readers in | 0.604 | 0.610 (hosted service) |

So it extracts text better than Firecrawl's open-source parser. The hosted service still does better on live pages, because
11 of the 100 sites refused this reader and 3 refused Firecrawl. Where both got in, the two are level. Both read the live
pages at the same time on 22 December 2026, before the latest small fixes to this reader. No Firecrawl code is used here.

## Layout

| Folder | What is in it |
| --- | --- |
| `src/main` | The main process: the agent engine, swarm, tools, settings, updates |
| `src/renderer` | The window |
| `src/dictation` | Speech to text on your computer |
| `test` | Unit tests, and self-tests that open the real window |
| `tools` | Scripts that prepare an installer, and a benchmark |

The agent engine is [OpenCode](https://github.com/anomalyco/opencode), installed by npm.

## Tests

```
npm test
node test/run-swarm-engine.js
node test/run-swarm-selftest.js
node test/swarm-view-demo/run-shots.js out --checks
```

The last three run a swarm on the real engine, in the real window, and check the viewer. They use a stand-in model
server, so they need no account and cost nothing. Tests that need the private server are not included.

## Build an installer

`npm run dist` builds one for the system it runs on. Builds are not signed. An installed copy looks for updates at
exyle.ai; change `publish` in `electron-builder.yml` if you ship your own.

## Licence

[MIT](LICENSE). Bundled libraries keep their own licences, listed in [THIRD_PARTY.md](THIRD_PARTY.md). The Exyle name
and logo are not included.
