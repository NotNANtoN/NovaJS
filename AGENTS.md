# NovaJS — Agent Guide

NovaJS is a TypeScript browser + Bun server engine for *Escape Velocity: Nova* that parses user-supplied retail data files and runs online multiplayer realms: **Story Co-op** (persistent retail EV Nova campaign), **FFA Mega System** (giant single-system Sol arena with planetary harvesting and safe-zone PvP), and **Galactic Conquest** (diep.io-style territory control and progression).

## Hard Constraints

- **Repo & branch:** `NotNANtoN/NovaJS`, default branch `main`.
- **No retail assets or secrets:** Never commit EV Nova files (`Nova Files`, `Plug-ins`, `Nova_Data/`, extracted resources) or tokens (`NOVA_DEBUG_TOKEN`, Linode keys).
- **Authoritative boundaries:** Server-owned combat/economy/world state (`combat_resources`, hull, credits, stellar destruction, `PlayerStore`) must stay server-authoritative; client-authored state is validated on sync.
- **Documentation:** Architecture lives in `docs/architecture.md`; Linode deployment in `docs/DEPLOY.md`. Scoped rules live in `nova_ecs/AGENTS.md`, `nova/src/server/AGENTS.md`, and `novaparse/AGENTS.md`. Workflows live in `.agents/skills/`.
- **RL & Perf Research Diary:** After every RL training run, ablation, or engine-performance benchmark, append a concise bullet-point entry (config, key numbers, takeaway) to `tools/rl_dogfight/RESEARCH_DIARY.md`.

## Package Map

| Path | Responsibility |
| :--- | :--- |
| `nova/` | Native `Bun.serve` HTTP + WebSocket server (`server.ts`), browser client (`src/browser.ts`), PixiJS renderer (`src/display/`), spaceport UI (`src/spaceport/`), shared gameplay plugins (`src/nova_plugin/`), server infra (`src/server/`). |
| `nova_ecs/` | Custom ECS (`World`, `Entity`, `Component`, `Resource`, `Query`, `System`, `AsyncSystem`) and multiplayer delta/replication plugins. |
| `novaparse/` | Retail EV Nova binary resource parser (`.ndat` / Mac resource forks). |
| `novadatainterface/` | Pure TypeScript data contracts shared between `novaparse` and `nova`. |
| `resource_fork/` | Low-level Mac resource fork / `.rez` reader and shared pure-JS `decodeMacRoman`. |
| `scripts/` | Build (`build.mjs`), parallel test runner (`test.mjs`), invariant checker (`check_invariants.ts`), perf/PvP probes. |

## Verification

Run the single canonical verification gate before committing or opening a PR:

```bash
bun run verify
```

(`typecheck` → `lint` → `check:invariants` → `build` → `test`). Use `bun run check:deadcode` for Knip audits and `deploy/tests/run.sh` when editing `deploy/`.

## 7 Non-Negotiable Invariants

Enforced automatically by `bun run check:invariants` (`scripts/check_invariants.ts`):

1. **Singleton Step Systems:** Every `StepEvent` `System` / `AsyncSystem` without an entity component filter **must** include `SingletonComponent` in `args` (empty filter runs $N$ times per tick).
2. **Server Import Boundary:** `nova/src/server/` must never import `client/`, `display/`, `spaceport/`, `pixi.js`, or `@pixi/sound`.
3. **No Numeric Debug IDs:** Never add `debug:<digits>` in `nova/objects/` (`sameResourceId` compares the suffix and aliases `nova:<digits>`).
4. **Pure-JS MacRoman:** Never call `new TextDecoder('macintosh')` (unsupported in Bun); import `decodeMacRoman` from `resource_fork`.
5. **No Type Suppressions:** Never use `@ts-ignore`, `@ts-expect-error`, or `@ts-nocheck` in production TypeScript.
6. **No Immer:** Never import `immer` in production TypeScript; mutate plain JS objects directly and use `nova_ecs/patch.ts` for cloning, diffing, and patching.
7. **Browser Import Boundary:** Client/browser modules (`browser.ts`, `client_system_plugin.ts`, `display/`, `spaceport/`) must never statically import server-only AI or RL weight modules (`npc_plugin`, `npc_fighter_ai`, `conquest/dogfight_mlp`, `conquest/miner_mlp`, `conquest/macro_policy_mlp`).
