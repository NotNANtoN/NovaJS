# NovaJS

A TypeScript browser and Node.js engine for *Escape Velocity: Nova* (originally created by Ambrosia Software and ATMOS).

> **This fork** ([NotNANtoN/NovaJS](https://github.com/NotNANtoN/NovaJS), forked from [mattsoulanille/NovaJS](https://github.com/mattsoulanille/NovaJS)) runs EV Nova retail data online with two multiplayer realms — **Story Co-op** and **Galactic Conquest** — backed by a modernized Bun/Node 24/esbuild toolchain and strict automated verification.

> **Copyright and assets:** This repository contains **no** EV Nova data or artwork. EV Nova is copyrighted by Ambrosia Software / ATMOS. Supply your own legally obtained retail files locally; never commit or redistribute extracted retail assets.

## Game Modes

- **Story Co-op:** Persistent online EV Nova campaign featuring retail start menu, planets, spaceport services (Mission Computer, Bar, Commodity Exchange, Outfitter, Shipyard), NCB evaluation/effects, escorts, faction hostility, and shared star systems.
- **Galactic Conquest:** Fast-paced multiplayer territory-control mode on top of the EV Nova flight and combat engine with sector capture, contracts, mining, and conquest upgrades.

## Controls

- **Arrow keys:** Turn, accelerate, reverse
- **Spacebar:** Fire primary weapon
- **Left Shift:** Fire secondary weapon (`W` cycles secondary weapon)
- **L:** Land on selected planet (or hail/dock when stationary over it)
- **Tab / R:** Cycle target / target nearest ship
- **Hold A:** Point toward current target
- **M / J:** Open starmap to plot a route / initiate hyperjump
- **Arrow keys in Outfitter / Shipyard:** Scroll item lists

## Getting Started

### Prerequisites

- [Node.js](https://nodejs.org/) 24+ and [Bun](https://bun.sh) (`1.4.3`)
- Legally obtained EV Nova data files (`Nova Files` and `Plug-ins`)

### Install and Run

```bash
git clone https://github.com/NotNANtoN/NovaJS.git
cd NovaJS
bun install
```

Place your `Nova Files` and `Plug-ins` directories in `nova/Nova_Data/` (`.ndat` or Mac resource-fork format). If your copy ships Windows/1.1.x `.rez` files, convert them first:

```bash
python3 tools/rez2ndat.py "path/to/Nova Files" "nova/Nova_Data/Nova Files"
```

Build and start the server:

```bash
bun run dev          # builds dist/ and runs node dist/server.js
```

The server listens on port `8000` by default (override with `NOVA_PORT=8001 bun run dev` or `nova/settings/server.json`).

## Scripts & Quality Gates

The single canonical verification command is:

```bash
bun run verify
```

It runs:

1. `bun run typecheck` — `tsc --noEmit` (strict, blocking, 0 errors)
2. `bun run lint` — `oxlint --config .oxlintrc.json`
3. `bun run check:invariants` — `bun scripts/check_invariants.ts` (enforces ECS singleton, server boundary, debug ID, MacRoman decoder, and TS-suppression invariants)
4. `bun run build` — `bun scripts/build.mjs` (esbuild browser bundle, parse worker, server bundle)
5. `bun run test` — `bun scripts/test.mjs` (runs all 235 active `*_test.ts` files in parallel; 3 environment-specific tests are explicitly skipped)

Other useful commands:

- `bun run check` — `bun run build && bun run test`
- `bun run check:deadcode` — Knip dead-code and dependency audit
- `bun run test -- <filter>` — run matching test files only
- `deploy/tests/run.sh` — deployment shell script tests

### Git Hooks

`bun install` runs `node scripts/install-git-hooks.mjs` to install `.githooks/pre-commit` (`git diff --cached --check`, `bun run lint`, `bun run check:invariants`) and `.githooks/pre-push` (`bun run typecheck`, `bun run lint`, `bun run check:invariants`, `bun run check`). GitHub Actions (`.github/workflows/quality.yml` and `.github/workflows/deploy.yml`) enforces typecheck, lint, invariants, security audit, and tests on `main` and pull requests.

## Project Structure

See [`docs/architecture.md`](docs/architecture.md) for the full architecture overview and [`docs/DEPLOY.md`](docs/DEPLOY.md) for Linode production deployment.

- `nova/` — server, browser client, PixiJS display, spaceport UI, and gameplay plugins
- `nova_ecs/` — Entity Component System and multiplayer replication plugins
- `novaparse/` — EV Nova binary resource parser
- `novadatainterface/` — shared typed game-data contracts
- `resource_fork/` — Classic Mac resource fork / `.rez` reader and pure-JS MacRoman decoder
- `nova_wasm/` — Rust/WebAssembly geometry/collision helpers (prebuilt under `nova_wasm/pkg/`)
- `tools/` — standalone utilities (`rez2ndat.py`, `dump_resource.py`)

## Credits

Original NovaJS engine and architecture by [Matt Soulanille](https://github.com/mattsoulanille). *Escape Velocity: Nova* is © Ambrosia Software / ATMOS.
