# NovaJS Architecture

NovaJS is a TypeScript browser and Bun server engine for *Escape Velocity: Nova* that parses user-supplied retail data files and runs online multiplayer realms (**Story Co-op**, **FFA Mega System**, **FFA Arena**, and **Galactic Conquest**).

## 1. Package Map

| Package / Directory | Role |
| :--- | :--- |
| `nova/` | Main application: native `Bun.serve` HTTP + WebSocket server (`nova/server.ts`), browser client (`nova/src/browser.ts`), PixiJS renderer (`nova/src/display/`), spaceport UI (`nova/src/spaceport/`), shared gameplay plugins (`nova/src/nova_plugin/`), and server infrastructure (`nova/src/server/`). |
| `nova_ecs/` | Custom Entity Component System: `World`, `Entity`, `Component`, `Resource`, `Query`, `System`, `AsyncSystem`, zero-dependency plain-object structural diff/patch engine (`nova_ecs/patch.ts`), and multiplayer delta/replication plugins (`nova_ecs/plugins/`). |
| `novaparse/` | Retail EV Nova binary data parser (`.ndat` / Mac resource forks) turning raw resources (`shïp`, `wëap`, `oütf`, `spöb`, `sÿst`, `mïsn`, `gövt`, `düde`, `përs`, `jünk`, `rlëD`, `PICT`, `snd`, etc.) into typed game objects. |
| `novadatainterface/` | Pure TypeScript data contracts (`GameDataInterface`, `NovaDataInterface`, `ShipData`, `WeaponData`, `SystemData`, etc.) shared between `novaparse` and `nova`. |
| `resource_fork/` | Low-level Classic Mac resource fork and `.rez` reader plus the shared pure-JS MacRoman decoder (`decodeMacRoman`). |
| `scripts/` | Build (`build.mjs`), parallel test runner (`test.mjs`), invariant gate (`check_invariants.ts`), benchmarks (`bench_perf.*`), and live CDP/PvP probes. |
| `deploy/` | Linode cloud-init, systemd updater/backup timers, Caddy renderer, and shell tests (`deploy/tests/run.sh`). |

## 2. ECS & Simulation Architecture

Each active star system runs an independent `nova_ecs` `World` stepped at a fixed 60 Hz tick rate on the server (with bounded catch-up) and predicted/interpolated on the client:

- **Entities & Components:** Entities map `Component<T>` definitions to plain mutable JS objects (zero Immer proxies). `World.singletonEntity` holds `SingletonComponent` for global/per-frame systems.
- **Systems & Ordering:** `System` and `AsyncSystem` run on `StepEvent` (default) or explicit `EcsEvent` triggers, ordered topologically via `before`, `after`, `during`, and `Phase` markers. `AsyncSystem` clones mutable inputs via `nova_ecs/patch.ts`, diffs mutations via `diffValues`, and applies forward patches on the next world step.
- **Singleton Rule:** Any `StepEvent` system that only reads Resources, Events, or nested Queries **must** include `SingletonComponent` in `args`; an empty component filter matches every entity in the world and executes $N$ times per tick.
- **Spatial Indexing & Collisions:** `collisions_plugin.ts` uses zero-allocation flat `Float32Array` broadphase (`nova_ecs/spatial_kernels.ts`) with swept/SAT collision detection.
- **Server/Client Separation:** `nova/src/server/` must never import browser or rendering modules (`client/`, `display/`, `spaceport/`, `pixi.js`, `@pixi/sound`). Browser star-system worlds are assembled via `makeBrowserSystem` (`nova/src/nova_plugin/make_browser_system.ts`) and `ClientSystemPlugin` (`nova/src/nova_plugin/client_system_plugin.ts`), keeping server-only simulation plugins out of the client bundle; `scripts/build.mjs` bundles the browser entry with PixiJS and `@xmldom/xmldom` size optimizations.

## 3. Multiplayer Netcode & Authority

- **Transport:** WebSocket server (`SocketChannelServer` + `CommunicatorServer`) multiplexes per-system rooms through `MultiRoom`.
- **Replication:** `nova_ecs/plugins/delta_plugin.ts` tracks baseline snapshots and emits wire-compatible structural patches (`nova_ecs/patch.ts`). `nova_ecs/plugins/multiplayer_plugin.ts` coordinates the modular `nova_ecs/plugins/multiplayer/` stack (`types.ts`, `fast_codec.ts`, `interest.ts`, `policy.ts`, `delta_filters.ts`, `session.ts`, `inbound_states.ts`, `inbound_deltas.ts`, `inbound.ts`, `outbound_interest.ts`, `outbound.ts`) for dirty tracking, interest management, and explicit per-component authority policies.
- **Authority Split:**
  - **Server-authoritative:** Combat ledger (`combat_resources.ts`: shields, armor, ionization, fuel, ammo, credits), hull swaps, NPC simulation, stellar destruction, and persistence (`PlayerStore` with atomic rename writes and revision checks).
  - **Owner-authored:** Pilot flight inputs (`ControlState`), local prediction/reconciliation, and client-initiated state mutations validated against server policy (bits, missions, outfits, date, legal records, jumps).
- **Opt-in Debug Menu:** Server-gated via `NOVA_DEBUG_TOKEN` (`nova/src/server/debug_routes.ts`). Disabled by default (`404` and `debug:*` assets withheld). Debug resource IDs must never use numeric suffixes (`debug:<digits>`) because `sameResourceId` compares the suffix and would alias `nova:<digits>`.

## 4. Realms

`MultiRoom` partitions star-system worlds by game-mode prefix (`realmRoomId` in `nova/src/nova_plugin/realm.ts`) so pilots in different modes never collide:

- **Story Co-op (`story`):** Online EV Nova campaign using retail missions, NCB expressions/effects, governments, bar/spaceport services (including live spaceport bar chat in `nova/src/server/planet_bar_chat.ts`), co-op escort wings (`nova/src/nova_plugin/wing.ts`), and persistent pilots saved in `PlayerStore`.
- **FFA Mega System (`ffa_mega`):** Giant single-system Sol arena orchestrated by `nova/src/nova_plugin/mega_system_plugin.ts`, `nova/src/nova_plugin/mega_system_hubs.ts` (7 Sol Faction Hubs & Frontier Outposts), `nova/src/nova_plugin/arena_protection.ts` (3-state orbital sentry defense, EMP weapon stun, and per-port hostile landing denial), `nova/src/nova_plugin/planetary_harvest_plugin.ts` (planetary resource extraction with live vein reserves), `nova/src/nova_plugin/conquest_market.ts` & `conquest_cargo.ts` (Sol provenance economy and per-planet Hangar vaults/discounts), Unified Pure-BitNet RL bots (`unified_ffa_brain.ts`, `bitnet_simd_wasm.ts`), and live arena state persistence via `nova/src/server/arena_state_store.ts`.
- **Galactic Conquest (`conquest`) & FFA Arena (`ffa`):** Fast-paced territory-control, PvP, and bot-filled progression modes built on the same retail ship/weapon/system engine with sector capture, contracts, mining, and conquest upgrades (`nova/objects/Outfit/conquest%3A*.json`). Orchestrated by `nova/src/nova_plugin/conquest_mode.ts` across modular subsystems under `nova/src/nova_plugin/conquest/` (`runtime.ts`, `bot_spawning.ts`, `tactical_assess.ts`, `tactical_ai.ts`, `match_loop.ts`, `salvage.ts`), backed by `nova/src/server/arena_state_store.ts`.

## 5. Retail Data Pipeline

EV Nova data files are copyrighted and **never committed** to this repository.

1. Operators place legally obtained `Nova Files` and `Plug-ins` under `nova/Nova_Data/` (converting `.rez` archives via `tools/rez2ndat.py` if needed).
2. `nova/server.ts` spawns a worker (`nova/src/server/parsing/nova_parse_worker.ts`) running `novaparse` over `Nova_Data/`, layered with local overrides (`FilesystemData` reading `nova/objects/`) via `GameDataAggregator`.
3. `setupRoutes.ts` serves parsed JSON metadata (revalidated) and binary sprites/audio (immutable), with dynamic cache-busting (`browser_bundle.js?v=<mtime>`) on `index.html`, lossless WebP conversion, and configurable HTTP rate/byte limits (`http_limiter.ts`).

## 6. Verification & Guardrails

Run the full verification gate before committing or opening a PR:

```bash
bun run verify
```

`bun run verify` executes in sequence:
1. `bun run typecheck` (`tsc --noEmit` — strict, blocking, zero errors)
2. `bun run lint` (`oxlint --config .oxlintrc.json`)
3. `bun run check:invariants` (`scripts/check_invariants.ts` — checks all 7 repo invariants, including `no-immer` and the browser import boundary)
4. `bun run build` (`scripts/build.mjs` — esbuild browser bundle, parse worker, server)
5. `bun run test` (`scripts/test.mjs` — parallel Jasmine test suite across all active `*_test.ts` files)

Additional checks: `bun run check:deadcode` (Knip dead-code audit) and `deploy/tests/run.sh` (deployment script tests).
