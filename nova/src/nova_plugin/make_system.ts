import { GameDataInterface } from "novadatainterface/GameDataInterface";
import { FIXED_TIME_STEP_MS, TimeResource } from "nova_ecs/plugins/time_plugin";
import { AsteroidSpawnPlugin } from "./asteroid_spawn_plugin";
import { combatLedger } from "./combat_resources";
import { CompatibilityProfile } from "./entity_budget";
import { NpcSpawnPlugin } from "./npc_spawn_plugin";
import {
    PlayerStorePort,
    PlayerStoreResource,
} from "./player_state";
import { ServerReconciliationResource } from "./server_reconciliation";
import { createBaseSystemWorld } from "./shared_system_plugins";
import { SystemPlugin } from "./system_plugin";

export function makeSystem(
    systemId: string,
    gameData: GameDataInterface,
    playerStore?: PlayerStorePort,
    compatibilityProfile: CompatibilityProfile = 'modern',
) {
    const world = createBaseSystemWorld(systemId, gameData, compatibilityProfile);
    if (playerStore !== undefined) {
        world.resources.set(PlayerStoreResource, playerStore);
        world.resources.set(
            ServerReconciliationResource,
            combatLedger(playerStore, gameData).reconciliation,
        );
    }
    world.addPlugin(SystemPlugin);
    if (playerStore !== undefined) {
        const time = world.resources.get(TimeResource);
        if (time) {
            // Do not let server wall-clock jitter alter gameplay rates.
            time.fixedDelta_ms = FIXED_TIME_STEP_MS;
        }
        // NPC and asteroid populations are authoritative on the server.
        // Browser-created system worlds must not independently generate them.
        world.addPlugin(NpcSpawnPlugin);
        world.addPlugin(AsteroidSpawnPlugin);
    }

    return world;
}
