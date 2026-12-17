---
name: live-browser-playtest
description: Workflow for running a live browser playtest or headless Chrome CDP probe against a local NovaJS server to verify rendering, UI, controls, and multiplayer flows.
---

# Live Browser Playtest

Use this workflow when validating UI, PixiJS rendering, input handling, spaceport flows, or end-to-end multiplayer behavior.

## 1. Build & Start a Local Server
- Build first: `bun run build`.
- Start the server on an isolated port with HTTP rate limiting disabled so rapid probes are not throttled:
  ```bash
  NOVA_PORT=8099 NOVA_HTTP_LIMIT_ENABLED=false node dist/server.js
  ```
- Optional debug menu for rapid state setup: add `NOVA_DEBUG_TOKEN=local-dev-debug-token` and open `http://127.0.0.1:8099/?debug=local-dev-debug-token`.

## 2. Run Automated CDP Probes (Headless Chrome)
- `scripts/cdp.mjs` provides `launchChrome`, `openPage`, `evaluate`, `waitFor`, `keyDown`, and `keyUp` with SwiftShader WebGL enabled for headless PixiJS.
- Override Chrome path with `NOVA_CHROME=/path/to/chrome` if Chrome/Chromium is installed in a non-default location.
- Existing reusable probes:
  - `node scripts/probe_pvp.mjs` — multi-client PvP combat verification
  - `node scripts/netcode_bandwidth.mjs` — WebSocket bandwidth measurement
  - `node scripts/lag_proxy.mjs` — artificial latency/jitter proxy for reconciliation tests

## 3. What to Check
- Zero uncaught `Runtime.exceptionThrown` or `console.error` messages on page load, menu transitions, launch, flight, landing, and spaceport dialogs.
- Verify WebSocket connects cleanly and stays open during system jumps and respawn.
- Stop the temporary local server and clean up any temporary pilot data when finished.
