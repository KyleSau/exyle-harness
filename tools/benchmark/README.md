# Exyle desktop benchmark on Windows

See [the 0.1.13 optimization results](RESULTS.md) for the follow-up comparison. The original baseline follows.

**Keep the current shell for now.** With Exyle 0.1.12 signed in and idle, the app processes used 133 MiB of
507 MiB of private resident memory. That includes the UI, GPU process, main-process logic and Chromium services.
Even removing all four would fall short of a 30% reduction if the agent and tools stayed the same. A replacement
still needs a UI and host. An empty window using the same Electron version consumed 67 MiB on this PC.

## Measurements on 18 December 2026

The installed x64 release reported Exyle 0.1.12, Electron 45.7.0 and Chrome 156.0.8078.129. It shipped with
OpenCode 1.19.6. The PC ran Windows 11 Home build 26300 on an Intel Core i7-14700KF with 32 GiB of RAM.
The benchmark used the installed app for all Exyle measurements. The source checkout at the time was older.

Each cell below is the median of three runs in MiB of private working set. The last column is the median of
the highest observed whole-tree samples in each phase. Medians are computed independently, so columns may
not add up exactly.

| Scenario | App | OpenCode | Tool processes | Total | App share | Sampled peak |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Empty Electron window | 67 | 0 | 0 | 67 | 100% | 67 |
| Signed out | 113 | 0 | 0 | 113 | 100% | 116 |
| Chat, before first message | 133 | 234 | 142 | 507 | 26.4% | 510 |
| Chat, streaming | 156 | 438 | 142 | 739 | 21.2% | 832 |
| Chat, 3–9 seconds after reply | 169 | 425 | 142 | 736 | 23.1% | 750 |
| Empty project, before first message | 135 | 228 | 142 | 508 | 26.5% | 510 |
| Project, streaming | 161 | 439 | 142 | 745 | 21.5% | 849 |
| Project, 3–9 seconds after reply | 174 | 425 | 142 | 744 | 23.4% | 753 |

Chat idle totals ranged from 497 to 514 MiB. Of the 133 MiB in the app, the main process used about 41 MiB,
the renderer 43 MiB, the GPU process 41 MiB and the utility process 8 MiB. Summing full working sets
instead would report about 1,313 MiB for the whole tree because it can count shared pages repeatedly. Private
working set excludes all shared pages and dedicated GPU memory. Neither figure equals exact incremental system RAM.

| Scenario | Window loaded | Engine ready | Send to first text |
| --- | ---: | ---: | ---: |
| Empty Electron window | 205 ms | — | — |
| Signed out | 462 ms | — | — |
| Chat | 501 ms | 1,909 ms | 693 ms |
| Project | 521 ms | 1,936 ms | 936 ms |

Window load and engine readiness are elapsed times from the same launch and overlap. The first is the
offscreen renderer's load event. The second is the app's ready status after the engine answers its health
check. The reply timer starts separately at send and ends when the first text appears in the DOM. The local
gateway starts streaming immediately. In chat, the median time to reach the local gateway was 661 ms,
followed by 31 ms until the DOM check detected the reply. In the project those times were 796 ms and
37 ms. Each segment is summarized separately, and the DOM poll has 50 ms resolution.
The measurements exclude remote inference and network latency.
They follow an exploratory pass with the OS file cache already in use. In the first exploratory chat launch,
load took 1,514 ms and readiness took 3,319 ms. These are fresh profiles, with no attempt to flush OS caches.
One of the separate animation trials took 7,603 ms to report engine readiness despite loading its window
in 1,066 ms. Three trials per scenario are too few to establish tail latency.

## What to optimize

- Changing the JavaScript runtime alone made little difference. In isolated trials the same five installed
  workers and their helpers used 141.1 MiB under Electron's Node mode and 136.8 MiB under standalone
  Node 22.22.0. The 4.3 MiB difference is under 1% of the full chat idle total. Both returned the same
  tool counts. Median time to list the tools was 725 ms and 744 ms respectively.
- OpenCode accounted for most of the increase during the first reply. The short observation after the reply
  cannot establish a leak. Measure memory over several turns and a longer idle period before changing its lifecycle.
- The Playwright server took about 51 MiB and the computer-control worker plus its PowerShell host took about
  46 MiB before any tool was used. Test starting heavy helpers on demand, then time the first actual tool call.
  These are resident costs, not guaranteed savings.
- For idle CPU, check the animated empty screen first. In a separate three-run comparison, median app CPU
  was 12.0% of one logical CPU with animation on, 1.0% with motion paused and 14.7% after restoring it. The
  initial rate varied from 0.8% to 17.6%. The `still` class pauses CSS animations as well as the visible
  matrix canvas. This is evidence for reducing idle motion, with no measurable memory benefit from pausing it.
- Disk usage is a separate tradeoff. The installation totaled 856.9 MiB. Electron's executable, adjacent runtime
  files and locales occupied 357.5 MiB (41.7%). The engine directory took 207.2 MiB and the dictation model
  240.2 MiB. These are unpacked sizes. Changing the shell would still require a way to run the JavaScript tools.

## Reproduce

Use Windows with English Process performance counters, Windows PowerShell 5.1 and Node 22 or newer.
The default binary is the per-user installation under `%LOCALAPPDATA%\Programs\exyle`. Set `EXYLE_TEST_APP`
to another compatible installed Exyle executable if needed. The empty window uses Electron from
`desktop/node_modules`. Check that its version matches the installed app in each result's `info.userAgent`.

From the repository root, run the following commands. The runner prints its output directory under
`scratch`. The report accepts multiple directories.

```powershell
node desktop/tools/benchmark/run.js 3 blank signed-out chat project effects tools-electron tools-node
$results = Get-ChildItem scratch -Directory -Filter 'benchmark-*' | Sort-Object Name -Descending | Select-Object -First 1
node desktop/tools/benchmark/report.js $results.FullName
node --test desktop/test/benchmark.test.js
```

- Each launch gets a new temporary profile and empty working directory. The app's self-test mode shows a
  1320 × 860 window offscreen. Remote control, updates and notifications are disabled. The System panel stays
  open. A fake account and loopback HTTP gateway exercise real OpenCode and the bundled tools with no paid calls.
- Signed-in runs settle for 6.5 seconds after readiness, then measure idle for 6 seconds. A fixed response
  streams in 120 chunks spaced about 50 ms apart. The chat request offered 25 tools and the project request
  offered 158. No tool was invoked. There is no microphone, live browsing, large repository or multi-agent workload.
- The sampler uses Windows process counters about every 500 ms. It follows the spawned PID and classifies
  OpenCode descendants as tools, including the five workers named `Exyle.exe`. Short-lived monitor helpers
  outside the engine are in `other` and the total. CPU is elapsed process CPU time for the persistent app
  processes divided by elapsed wall time, where 100% means one logical CPU. The sampler itself is outside the tree.
- The effects trial uses the same empty chat with animation running, frozen via the renderer's `still` class,
  then restored. The runtime trials initialize and list tools from the same five installed MCP scripts without
  starting OpenCode. Their totals exclude the Node test driver. Their load marker means all five tool lists arrived.
- The optional `soak` mode sends two more messages in the same chat, waits one minute after the last reply,
  then samples six seconds of idle memory. It uses the same model fixture and verifies the third reply.
- For first-use latency, run `node tools/benchmark/first-call.js <control-exe> <optimized-exe>` from the desktop
  directory. This separate check lists windows without saving their contents and opens a headless browser
  with a new empty profile. It takes three samples per build and tool.
