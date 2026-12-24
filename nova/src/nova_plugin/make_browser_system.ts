import { GameDataInterface } from "novadatainterface/GameDataInterface";
import { InitialHeldKeysResource } from "nova_ecs/plugins/keyboard_plugin";
import { World } from "nova_ecs/world";
import { ClientSystemPlugin } from "./client_system_plugin";
import { CompatibilityProfile } from "./entity_budget";
import { createBaseSystemWorld } from "./shared_system_plugins";

/**
 * Browser-only system world builder that avoids pulling server-only
 * `NpcSpawnPlugin`, `AsteroidSpawnPlugin`, and server AI systems into
 * `browser_bundle.js`.
 */
export function makeBrowserSystem(
    systemId: string,
    gameData: GameDataInterface,
    compatibilityProfile: CompatibilityProfile = "modern",
    initialHeldKeys?: readonly KeyboardEvent[],
): World {
    const world = createBaseSystemWorld(systemId, gameData, compatibilityProfile);
    if (initialHeldKeys && initialHeldKeys.length > 0) {
        world.resources.set(InitialHeldKeysResource, [...initialHeldKeys]);
    }
    world.addPlugin(ClientSystemPlugin);
    return world;
}
