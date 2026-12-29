# `nova/src/server/` — Scoped Agent Rules

- **Strict import boundary:** Production files under `nova/src/server/` must never import `client/`, `display/`, `spaceport/`, `pixi.js`, or `@pixi/sound` (enforced by `bun run check:invariants`).
- **Persistence safety (`player_store.ts`):** All writes to `players.sqlite` must use WAL-mode SQLite transactions (`bun:sqlite`), validate against `StoredPlayerCodec`, honor optimistic `revision` conflict checks, and preserve quarantined records without overwriting them.
- **Debug menu gating (`debug_routes.ts`):** `/debug/*` routes and `debug:*` resources must stay completely disabled (`404` / withheld) unless `NOVA_DEBUG_TOKEN` (env wins over `server.json`) is set. Compare tokens with `debugTokenMatches` (constant-time SHA-256 + `timingSafeEqual`), redact tokens from access logs, and audit-log every action with `[DEBUG]`.
- **Server-owned mutations:** Any mutation to hull, fuel, ammo, credits, health, or stellar destruction must update the server combat ledger (`combat_resources.ts`) and `PlayerState` consistently.
- **Caching & rate limits (`setupRoutes.ts`, `http_limiter.ts`):** Preserve `browser_bundle.js?v=<mtime>` cache-busting on `index.html`, immutable caching only for version-stable binaries, and fail-closed validation on invalid HTTP limiter env values.
