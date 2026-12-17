---
name: add-ecs-system
description: Workflow for adding or modifying a NovaECS System, AsyncSystem, Component, or Resource in NovaJS without introducing per-entity fanout bugs, ordering cycles, or world leaks.
---

# Add or Modify an ECS System

Follow this checklist whenever adding or editing a `System` or `AsyncSystem` in `nova/` or `nova_ecs/`.

## 1. Choose the Trigger & Entity Filter
- **Per-entity `StepEvent` system:** Put at least one required `Component` (not `Resource`, `Optional`, `Without`, or `Query`) in `args`.
- **Global / singleton `StepEvent` system:** Include `SingletonComponent` in `args` so it runs exactly once per step on `world.singletonEntity`.
- **Event-driven system:** Specify `events: [MyEvent]` explicitly; include `SingletonComponent` if the handler is global rather than per-entity.
- **Async work:** Use `AsyncSystem` or `ProvideAsync` for I/O or asset loading; never `await` inside a synchronous `System.step`.

## 2. Keep State Inside the World
- Never store per-world mutable state in module-level globals (server hosts multiple star-system worlds concurrently).
- Store shared state in a `Resource<T>` initialized by the plugin's `build(world)` method and cleaned up on world teardown if it holds timers, subscriptions, or GPU objects.

## 3. Declare Explicit Ordering
- Use `before`, `after`, `during`, or `Phase` markers whenever order matters (e.g., input → movement → collision → damage → display).
- Verify no circular dependency exists between markers.

## 4. Register & Test
- Register the system inside its `Plugin` (`nova/src/nova_plugin/` for simulation or `nova/src/display/` for client rendering).
- Keep browser/Pixi systems out of `nova/src/server/` and check `scripts/build.mjs` browser shims if adding server-only plugins imported by `nova_plugin`.
- Add a focused `*_test.ts` unit test stepping a real `World` and verifying execution count, component mutations, and cleanup.
- Run `bun run verify`.
