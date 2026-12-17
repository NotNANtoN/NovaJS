# `nova_ecs/` — Scoped Agent Rules

- **Singleton filter:** Every `StepEvent` `System` or `AsyncSystem` that only reads Resources, Events, or nested Queries **must** include `SingletonComponent` in `args`; an empty component set matches every entity in the `World`.
- **Stateless systems:** Systems must not store mutable per-world state in module-level variables; store shared state in `Resource`s and per-entity state in `Component`s so multiple `World` instances (realms/tests) stay isolated.
- **Query & cache invalidation:** Any change to `Entity.components`, `Query`, `QueryCache`, or `ArgModifier` must preserve cached `StepEvent` query correctness (including `stepExcludeComponent` / `Provide` / `ProvideAsync`).
- **Plain-object replication & zero Immer:** Components are plain mutable JS objects — never import `immer` or use proxy drafts (enforced by `bun run check:invariants`). `AsyncSystem`, `delta_plugin.ts`, and `multiplayer/` (`nova_ecs/plugins/multiplayer/*`, re-exported via `multiplayer_plugin.ts`) use `nova_ecs/patch.ts` (`cloneValue`, `valuesEqual`, `diffValues`, `applyPatches`) and must remain primitive-safe and deterministic across serialization boundaries.
- **No game-specific imports:** `nova_ecs/` is a standalone ECS package and must never import from `nova/`, `novaparse/`, or `novadatainterface/`.
