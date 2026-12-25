import { GameDataInterface } from "novadatainterface/GameDataInterface";
import { Entities, GetWorld } from "nova_ecs/arg_types";
import { AsyncSystem } from "nova_ecs/async_system";
import { Plugin } from "nova_ecs/plugin";
import { DeltaPlugin } from "nova_ecs/plugins/delta_plugin";
import { MovementPlugin } from "nova_ecs/plugins/movement_plugin";
import { MultiplayerData } from "nova_ecs/plugins/multiplayer_plugin";
import { TimePlugin } from "nova_ecs/plugins/time_plugin";
import { Resource } from "nova_ecs/resource";
import { SingletonComponent, World } from "nova_ecs/world";
import { AnimationPlugin } from "./animation_plugin";
import { AssistancePlugin } from "./assistance_plugin";
import { AsteroidPlugin } from "./asteroid_plugin";
import { BayPlugin } from "./bay_plugin";
import { BeamPlugin } from "./beam_plugin";
import { BlastPlugin } from "./blast_plugin";
import { BoardingPlugin } from "./boarding_plugin";
import { CloakingPlugin } from "./cloaking_plugin";
import {
    CombatTelemetryResource,
    createCombatTelemetryState,
} from "./combat_telemetry";
import { CollisionsPlugin } from "./collisions_plugin";
import { ControlsPlugin } from "./controls_plugin";
import { CreateTimePlugin } from "./create_time";
import { DeathPlugin } from "./death_plugin";
import { DisabledPlugin } from "./disabled_plugin";
import { DominationPlugin } from "./domination_plugin";
import { EnergyTransferPlugin } from "./energy_transfer_plugin";
import {
    CompatibilityProfile,
    createEntityBudget,
    EntityBudgetPlugin,
    EntityBudgetResource,
} from "./entity_budget";
import { EscortPlugin } from "./escort_plugin";
import { FireWeaponPlugin } from "./fire_weapon_plugin";
import { GameDataResource } from "./game_data_resource";
import { HealthPlugin } from "./health_plugin";
import { IonizedPlugin } from "./ionization_plugin";
import { JettisonPlugin } from "./jettison_plugin";
import { JumpPlugin } from "./jump_plugin";
import { LegalRecordPlugin } from "./legal_record_plugin";
import { makePlanet } from "./make_planet";
import { ArenaProtectionPlugin } from "./arena_protection";
import { MegaSystemPlugin } from "./mega_system_plugin";
import { MissionPlugin } from "./mission_plugin";
import { MissionShipsPlugin } from "./mission_ship_plugin";
import { OutfitPlugin } from "./outfit_plugin";
import { PlanetPlugin } from "./planet_plugin";
import { PlanetaryHarvestPlugin } from "./planetary_harvest_plugin";
import { PlatformPlugin } from "./platform_plugin";
import { PlayerStatePlugin } from "./player_state";
import { ProjectilePlugin } from "./projectile_plugin";
import { ReturnToQueuePlugin } from "./return_to_queue_plugin";
import { ShipController } from "./ship_controller_plugin";
import { ShipPlugin } from "./ship_plugin";
import { StellarDamagePlugin } from "./stellar_damage_plugin";
import { SurrenderPlugin } from "./surrender_plugin";
import { SystemIdResource } from "./system_id_resource";
import { TargetPlugin } from "./target_plugin";
import { WeaponPlugin } from "./weapon_plugin";

import { Optional } from "nova_ecs/optional";
import { isWormholeOrHypergateStellar } from "./conquest_cargo";
import { applyMegaHubPlanetOverrides } from "./mega_system_hubs";
import {
    canonicalMegaStellarKey,
    MEGA_DWARF_PLANET_IDS,
    MEGA_SOL_MOON_IDS,
    MEGA_SOL_PLANET_IDS,
} from "./mega_system_layout";
import { isFfaMegaRealmMode, RealmModeResource } from "./realm";

export const AddedPlanetsResource = new Resource<{ val: boolean }>('AddedPlanetsResource');

export const MakePlanetsSystem = new AsyncSystem({
    name: 'MakePlanetsSystem',
    args: [GameDataResource, SystemIdResource, Entities, GetWorld,
        AddedPlanetsResource, SingletonComponent, Optional(RealmModeResource)] as const,
    exclusive: true,
    async step(gameData, systemId, entities, world, addedPlanets, _singleton, realmMode) {
        if (addedPlanets.val) {
            world.removeSystem(MakePlanetsSystem);
            return;
        }
        const isMega = isFfaMegaRealmMode(realmMode);
        const systemData = await gameData.data.System.get(systemId);
        const ids = isMega ? await gameData.ids?.catch?.(() => undefined) : undefined;
        const megaOverrideOpts = isMega
            ? {
                availablePictIds: ids?.PictImage ? new Set(ids.PictImage) : undefined,
                availableSpriteIds: ids?.SpriteSheet ? new Set(ids.SpriteSheet) : undefined,
            }
            : undefined;
        const spawnedIds = new Set<string>();
        const spawnedKeys = new Set<string>();
        for (const planetId of systemData.planets) {
            const rawPlanetData = await gameData.data.Planet.get(planetId);
            if (isMega && isWormholeOrHypergateStellar(rawPlanetData)) {
                continue;
            }
            const planetData = isMega
                ? applyMegaHubPlanetOverrides(rawPlanetData, megaOverrideOpts)
                : rawPlanetData;
            const planet = makePlanet(planetData);
            planet.components.set(MultiplayerData, { owner: 'server' });
            entities.set(`planet ${planetId}`, planet);
            spawnedIds.add(planetId);
            const canonicalKey = canonicalMegaStellarKey(planetId, planetData.name);
            if (canonicalKey) {
                spawnedKeys.add(canonicalKey);
            }
        }
        if (isMega) {
            for (const customId of [...MEGA_SOL_PLANET_IDS, ...MEGA_DWARF_PLANET_IDS, ...MEGA_SOL_MOON_IDS]) {
                if (spawnedIds.has(customId)) {
                    continue;
                }
                try {
                    const rawCustomData = await gameData.data.Planet.get(customId);
                    const canonicalKey = canonicalMegaStellarKey(customId, rawCustomData.name);
                    if (canonicalKey && spawnedKeys.has(canonicalKey)) {
                        // Retail Sol already includes this planet or moon alias (e.g. Mars, Europa, Moon/Luna) — avoid duplicates!
                        continue;
                    }
                    const customData = applyMegaHubPlanetOverrides(rawCustomData, megaOverrideOpts);
                    const customPlanet = makePlanet(customData);
                    customPlanet.components.set(MultiplayerData, { owner: 'server' });
                    entities.set(`planet ${customId}`, customPlanet);
                    spawnedIds.add(customId);
                    if (canonicalKey) {
                        spawnedKeys.add(canonicalKey);
                    }
                } catch {
                    // Mock / custom datasets without custom Sol planet assets skip gracefully.
                }
            }
        }
        addedPlanets.val = true;
    },
});

/**
 * Shared base world initialization used by both server (`makeSystem`) and
 * browser (`makeBrowserSystem`) star-system worlds so setup never drifts.
 */
export function createBaseSystemWorld(
    systemId: string,
    gameData: GameDataInterface,
    compatibilityProfile: CompatibilityProfile = 'modern',
): World {
    const world = new World(systemId);
    world.resources.set(AddedPlanetsResource, { val: false });
    world.resources.set(GameDataResource, gameData);
    world.resources.set(SystemIdResource, systemId);
    world.resources.set(
        EntityBudgetResource, createEntityBudget(compatibilityProfile));
    world.resources.set(CombatTelemetryResource, createCombatTelemetryState());
    world.addSystem(MakePlanetsSystem);
    return world;
}

/**
 * Core gameplay plugins common to both server `SystemPlugin` and browser
 * `ClientSystemPlugin` (installed before server-only NPC AI/traffic plugins).
 */
export const SHARED_CORE_SYSTEM_PLUGINS: readonly Plugin[] = [
    TimePlugin,
    CreateTimePlugin,
    EntityBudgetPlugin,
    ReturnToQueuePlugin,
    PlatformPlugin,
    DeltaPlugin,
    ShipPlugin,
    AnimationPlugin,
    ControlsPlugin,
    ShipController,
    PlanetPlugin,
    MegaSystemPlugin,
    ArenaProtectionPlugin,
    MovementPlugin,
    DeathPlugin,
    StellarDamagePlugin,
    FireWeaponPlugin,
    ProjectilePlugin,
    WeaponPlugin,
    OutfitPlugin,
    PlayerStatePlugin,
    CollisionsPlugin,
    HealthPlugin,
    TargetPlugin,
    MissionPlugin,
    BeamPlugin,
    BayPlugin,
    JumpPlugin,
    MissionShipsPlugin,
];

/**
 * Gameplay interaction plugins common to both server `SystemPlugin` and browser
 * `ClientSystemPlugin` (installed after server-only NPC plugins on the server).
 */
export const SHARED_INTERACTION_SYSTEM_PLUGINS: readonly Plugin[] = [
    DisabledPlugin,
    BoardingPlugin,
    EnergyTransferPlugin,
    AssistancePlugin,
    SurrenderPlugin,
    DominationPlugin,
    EscortPlugin,
    AsteroidPlugin,
    PlanetaryHarvestPlugin,
    LegalRecordPlugin,
    IonizedPlugin,
    BlastPlugin,
    JettisonPlugin,
    CloakingPlugin,
];

export function addSystemPlugins(world: World, plugins: readonly Plugin[]): void {
    for (const plugin of plugins) {
        world.addPlugin(plugin);
    }
}
