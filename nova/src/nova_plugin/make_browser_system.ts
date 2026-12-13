import { GameDataInterface } from "novadatainterface/GameDataInterface";
import { Entities, GetWorld } from "nova_ecs/arg_types";
import { AsyncSystem } from "nova_ecs/async_system";
import { MultiplayerData } from "nova_ecs/plugins/multiplayer_plugin";
import { Resource } from "nova_ecs/resource";
import { SingletonComponent, World } from "nova_ecs/world";
import { ClientSystemPlugin } from "./client_system_plugin";
import {
    CompatibilityProfile,
    createEntityBudget,
    EntityBudgetResource,
} from "./entity_budget";
import { GameDataResource } from "./game_data_resource";
import { makePlanet } from "./make_planet";
import { SystemIdResource } from "./system_id_resource";

const AddedPlanetsResource = new Resource<{ val: boolean }>("AddedPlanetsResource");

const MakeBrowserPlanetsSystem = new AsyncSystem({
    name: "MakePlanetsSystem",
    args: [GameDataResource, SystemIdResource, Entities, GetWorld,
        AddedPlanetsResource, SingletonComponent] as const,
    exclusive: true,
    async step(gameData, systemId, entities, world, addedPlanets) {
        if (addedPlanets.val) {
            world.removeSystem(MakeBrowserPlanetsSystem);
            return;
        }
        const systemData = await gameData.data.System.get(systemId);
        for (const planetId of systemData.planets) {
            const planetData = await gameData.data.Planet.get(planetId);
            const planet = makePlanet(planetData);
            planet.components.set(MultiplayerData, { owner: "server" });
            entities.set(`planet ${planetId}`, planet);
        }
        addedPlanets.val = true;
    },
});

/**
 * Browser-only system world builder that avoids pulling server-only
 * `NpcSpawnPlugin`, `AsteroidSpawnPlugin`, and server AI systems into
 * `browser_bundle.js`.
 */
export function makeBrowserSystem(
    systemId: string,
    gameData: GameDataInterface,
    compatibilityProfile: CompatibilityProfile = "modern",
): World {
    const world = new World(systemId);
    world.resources.set(AddedPlanetsResource, { val: false });
    world.resources.set(GameDataResource, gameData);
    world.resources.set(SystemIdResource, systemId);
    world.resources.set(
        EntityBudgetResource, createEntityBudget(compatibilityProfile));
    world.addSystem(MakeBrowserPlanetsSystem);
    world.addPlugin(ClientSystemPlugin);
    return world;
}
