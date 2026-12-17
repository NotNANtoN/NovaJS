---
name: multiplayer-state-change
description: Workflow for changing replicated ECS components, combat ledger fields, persisted PlayerState, or client/server protocol behavior in NovaJS.
---

# Multiplayer State Change

Follow this checklist whenever modifying replicated components, combat/economy state, or `PlayerStore` persistence.

## 1. Classify Ownership First
- **Server-authoritative:** Combat resources (shields, armor, ionization, fuel, ammo), credits, hull swaps, NPC simulation, stellar destruction, and `PlayerStore` saves. Clients must request mutations or accept server reconciliation — never trust raw client overwrites.
- **Owner-authored:** Flight controls (`ControlState`), client-side prediction, and owner-authored progression fields validated by server replication policy.

## 2. Wire Replication & Serialization
- Register or update component codecs in `nova_ecs/plugins/serializer_plugin.ts` and replication policy in `nova_ecs/plugins/multiplayer_plugin.ts` / `nova/src/nova_plugin/server_plugin.ts`.
- Keep replicated data primitive-safe (plain JSON/codec values, no class instances or circular refs) and preserve dirty tracking so unchanged components are not re-serialized every tick.
- Respect realm isolation (`realmRoomId` in `nova/src/nova_plugin/realm.ts`) so Story Co-op and Galactic Conquest worlds never leak state across realms.

## 3. Update Persistence & Migrations (if persisted)
- Update `PersistentPlayerStateCodec` (`nova/src/nova_plugin/player_state.ts`) and `StoredPlayerCodec` (`nova/src/server/player_store.ts`).
- If changing stored record shape, add a backwards-compatible migration in `nova/src/nova_plugin/player_state_migrations.ts` and test legacy record loading.
- If the field is editable via debug tools, update `nova/src/server/debug_routes.ts` and `nova/src/client/debug_client.ts` consistently.

## 4. Test & Verify
- Add or update multiplayer replication tests (`multiplayer_plugin_test.ts`, `remote_combat_test.ts`, `server_plugin_test.ts`, `player_store_test.ts`).
- Run `bun run verify`. For latency-sensitive or multi-client flows, also run `scripts/probe_pvp.mjs` or `scripts/netcode_bandwidth.mjs`.
