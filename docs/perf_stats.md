# Performance Stats (Development Servers Only)

Development servers collect compact, anonymous client performance summaries so
real-world frame drops, stalls, and scaling regressions can be inspected without
reproducing them manually.

Adapted from `mattsoulanille/NovaJS` (MIT).

## Production Hard-Off

When `NODE_ENV=production`:

- **No route or sink:** `installPerfStats` creates no sink, creates no files or
  directories, writes nothing to stdout, and mounts an explicit `404` handler
  for `POST /perf_stats` (ignoring `NOVA_PERF_STATS`).
- **No client sampler:** The server injects
  `<meta name="nova-perf-stats" content="off">` into `index.html`. The client
  fails closed unless that tag is explicitly `"on"`, so no ticker hooks,
  `PerformanceObserver`, interval timers, or network sends are installed.

## Privacy

Zero PII is collected or stored:

- Random per-page-load session UUID (`sid`).
- Frame-time stats (`p50`/`p95`/`p99`/`max`, histogram, stalls > 100 ms / 1 s).
- Main-thread split per frame (`ticker`, `world.step()`, PIXI render, other).
- Entity counts (`ships`, `projectiles`, `missiles`, `beams`, `explosions`,
  `asteroids`, `planets`, `entities`, and on-screen subsets), 4x/sec.
- Phase durations (`spaceMs`, `landedMs`, `transitMs`, `hiddenMs`) and game-data
  `system` ID (e.g. `nova:130`).
- Optional Chromium `longtask` and `performance.memory` JS heap summaries.
- Build commit, browser user agent, GPU/WebGL renderer string, DPR, canvas size,
  `hardwareConcurrency`, and `deviceMemoryGB`.

No pilot name, chat, IP address, request headers, player position, save data, or
auth tokens are stored.

## Environment Variables (Dev Only)

| Variable | Values | Default |
| :--- | :--- | :--- |
| `NODE_ENV` | `production` hard-disables everything | unset (dev) |
| `NOVA_PERF_STATS` | `file`, `stdout`, `both`, `off` (`""`/`0`/`false`) | `file` when unset |
| `NOVA_PERF_STATS_DIR` | Directory for `<YYYY-MM-DD>.jsonl` | `<repo>/perf_stats` |

File output is gitignored (`perf_stats/`), rejects symlinks (`O_NOFOLLOW`),
bounds pending queued writes (256 entries / 2 MB), and enforces **per-process**
byte caps of 256 MB/day and 1 GB lifetime. The route is mounted before any
global JSON body parser and enforces a 16 KB body limit, strict `io-ts`
exact-type validation (stripping unknown keys), and token-bucket rate limits
(global burst 100 / 20 req/s; per-IP burst 12 / 1 req per 2 s; per-session
burst 6 / 1 req per 4 s).

## Client Cadence & Opt-Out

- Flushes every ~12 s when any of the window was spent in space, every ~30 s
  when all landed/in transit, on system change (if window >= 3 s), and via
  `sendBeacon` on `visibilitychange` (hidden) or `pagehide`.
- To opt out in a browser on a dev server:

```js
localStorage.setItem('nova_perf_stats_enabled', '0');
// or at runtime:
window.novaPerfStats?.setEnabled(false);
```

## Report CLI

Works under either `node` or `bun`:

```bash
bun scripts/perf_stats_report.mjs                   # reads perf_stats/*.jsonl
bun scripts/perf_stats_report.mjs a.jsonl b.json    # specific files
bun scripts/perf_stats_report.mjs --stalls 30       # show more stalls
bun scripts/perf_stats_report.mjs --json            # JSON output
```
