# Exyle desktop performance on Windows

**The optimized Electron build used 121 MiB less private RAM in an idle chat and 194 MiB less while streaming.**
One minute after three replies the difference was still 172 MiB. Loading a tool on demand adds latency to the
first use, particularly for Windows automation.

## Results

The control and optimized builds both use the desktop 0.1.13 release at `e72cc76` with Electron 45.7.0,
OpenCode 1.19.6, Playwright MCP 0.0.87 and the same bundled dictation model. The original installed
0.1.12 measurements were 507 MiB idle and 739 MiB streaming in chat. The new control is within 2 MiB of both.

| Private working set | Control | Optimized | Saved | Reduction |
| --- | ---: | ---: | ---: | ---: |
| Chat, idle | 507.7 MiB | 386.4 MiB | 121.3 MiB | 23.9% |
| Chat, streaming | 737.2 MiB | 542.8 MiB | 194.4 MiB | 26.4% |
| Chat, shortly after reply | 734.6 MiB | 552.9 MiB | 181.7 MiB | 24.7% |
| Empty project, idle | 517.1 MiB | 395.2 MiB | 121.9 MiB | 23.6% |
| Project, streaming | 748.7 MiB | 554.8 MiB | 193.9 MiB | 25.9% |
| Project, shortly after reply | 749.4 MiB | 563.7 MiB | 185.7 MiB | 24.8% |
| Chat, 60–66 seconds after the third reply (one run per build) | 690.6 MiB | 518.7 MiB | 171.9 MiB | 24.9% |

### Where the savings came from

| Chat process group | Idle control → optimized | Streaming control → optimized |
| --- | ---: | ---: |
| Electron and app code | 132.9 → 122.3 MiB | 157.2 → 139.3 MiB |
| OpenCode | 234.1 → 198.8 MiB | 436.8 → 332.3 MiB |
| Tool processes and helpers | 142.7 → 66.7 MiB | 142.8 → 66.7 MiB |

- OpenCode now returns a 35-byte health response during startup instead of an approximately 480 KB API
  description. On Windows, the engine uses a 512 MiB RAM estimate for garbage collection when the caller
  has no explicit override. This is a runtime tuning hint. The engine can still grow on larger tasks.
  The integrated terminal restores automatic sizing. Recheck the hint when upgrading OpenCode or Bun.
- Tool discovery no longer starts the PowerShell host or loads the Playwright CLI. The browser wrapper
  serves the pinned discovery response and starts the real CLI on first use. A different Playwright version
  or custom Playwright configuration uses live discovery. Run `node test/browser-discovery.js` when upgrading.
  All chat runs offered 25 tools and project runs offered 158.
- Decorative rain pauses on blur and after three seconds of inactivity. Input resumes it. The task trace
  has a separate frame budget. Median idle CPU for the persistent app processes fell from 6.7% to 1.4%
  of one logical processor in chat and from 9.3% to 1.5% in a project. The window ran offscreen and unfocused,
  so the CPU measurement represents the blur path. Timer and focus behavior were also unit tested.

### Latency and tradeoffs

| Median elapsed time | Control | Optimized |
| --- | ---: | ---: |
| Chat window loaded | 311 ms | 528 ms |
| Chat engine ready from launch | 2,526 ms | 1,570 ms |
| Chat send to first text | 965 ms | 837 ms |
| Project window loaded | 439 ms | 395 ms |
| Project engine ready from launch | 2,037 ms | 1,149 ms |
| Project send to first text | 1,239 ms | 1,005 ms |

Window load varied considerably. The optimized chat window took 327–1,243 ms to load. Readiness uses
the health endpoint and may precede tool initialization. Avoid assuming a uniform launch or response speedup.

In a separate test of the packaged workers, medians across three runs per build were as follows. First and
second calls start after discovery. Spawn through first call includes discovery. Each column has its own median.

| Tool | Discovery | First call | Second call | Spawn through first call |
| --- | ---: | ---: | ---: | ---: |
| List open windows | 553 → 69 ms | 373 → 950 ms | 292 → 309 ms | 977 → 1,019 ms |
| List headless browser tabs | 287 → 73 ms | 566 → 597 ms | 4 → 4 ms | 853 → 668 ms |

### Method and limits

18 December 2026, Windows 11 Home, Intel i7-14700KF, 32 GiB. Each main comparison uses three fresh profiles
per build and the median of per-run medians. Separate medians need not add up. The extra three-turn test
used one profile per build. See the [benchmark instructions](README.md) for sampling phases and commands.
The real local agent received deterministic streamed text from a loopback gateway. The benchmark did not
exercise a large project, live inference or sustained tool use. Other tests overlapped some runs, so timings
and CPU observations have more uncertainty than the memory comparison. One invalid control project run
included an older process after Windows reused its parent's PID. It was replaced after the sampler began
checking process start times. The measurements exclude that invalid run.

The desktop suite passed 324 tests with three live screen and input tests skipped. The extended benchmark
checks, packaged renderer and streaming self-tests, and 12 packaged tool latency trials also passed.
