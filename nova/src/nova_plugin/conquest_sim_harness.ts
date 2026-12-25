import { getDefaultAsteroidData } from 'novadatainterface/AsteroidData';
import { MockGameData } from 'novadatainterface/MockGameData';
import { getDefaultOutfitData, OutfitData } from 'novadatainterface/OutfitData';
import { getDefaultPlanetData, PlanetData } from 'novadatainterface/PlanetData';
import { getDefaultShipData, ShipData } from 'novadatainterface/ShipData';
import { getDefaultSpriteSheetData } from 'novadatainterface/SpriteSheetData';
import { getDefaultSystemData, SystemData } from 'novadatainterface/SystemData';
import {
    getDefaultProjectileWeaponData,
    ProjectileWeaponData,
} from 'novadatainterface/WeaponData';
import { AsyncSystemResource } from 'nova_ecs/async_system';
import { GetEntity, UUID } from 'nova_ecs/arg_types';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Entity } from 'nova_ecs/entity';
import { DeleteEvent } from 'nova_ecs/events';
import { Optional } from 'nova_ecs/optional';
import { DeltaPlugin } from 'nova_ecs/plugins/delta_plugin';
import {
    MovementPlugin,
    MovementStateComponent,
} from 'nova_ecs/plugins/movement_plugin';
import { MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { TimePlugin, TimeResource } from 'nova_ecs/plugins/time_plugin';
import { System } from 'nova_ecs/system';
import { World } from 'nova_ecs/world';
import { v4 as uuid } from 'uuid';
import { AnimationComponent, AnimationPlugin } from './animation_plugin';
import { ArenaProtectionPlugin } from './arena_protection';
import {
    AsteroidComponent,
    AsteroidPlugin,
    makeAsteroid,
} from './asteroid_plugin';
import { AsteroidSpawnPlugin } from './asteroid_spawn_plugin';
import { BayPlugin } from './bay_plugin';
import { BeamPlugin } from './beam_plugin';
import { BlastPlugin } from './blast_plugin';
import { CloakingPlugin } from './cloaking_plugin';
import { isWormholeOrHypergateStellar } from './conquest_cargo';
import {
    CollisionsPlugin,
    CollisionSystem,
    CompositeHull,
    HitboxHullComponent,
    satPolygonFromConvexHull,
} from './collisions_plugin';
import {
    ALL_CONQUEST_UPGRADE_HULLS,
    CONQUEST_AURORA_PLANET,
    CONQUEST_AURORA_SYSTEM,
    CONQUEST_CORRIDOR_LINKS,
    CONQUEST_CORRIDOR_SYSTEMS,
    CONQUEST_FRONTIER_SYSTEM,
    CONQUEST_SOL_PLANET,
    CONQUEST_SOL_SYSTEM,
    CONQUEST_SYSTEM_LABELS,
    CONQUEST_SYSTEM_POSITIONS,
    ConquestBotComponent,
    ConquestBotTransferQueue,
    ConquestBotTransferQueueResource,
    estimateHullCombatTier,
} from './conquest_config';
import {
    ConquestMatchController,
    ConquestMatchControllerResource,
    ConquestRuleset,
} from './conquest_match';
import {
    ConquestModePlugin,
    ConquestTelemetryHook,
    ConquestTelemetryHookResource,
} from './conquest_mode';
import { CreateTimePlugin } from './create_time';
import { DeathEvent, DeathPlugin, LastAttackerComponent } from './death_plugin';
import {
    createEntityBudget,
    EntityBudgetPlugin,
    EntityBudgetResource,
} from './entity_budget';
import { FireWeaponPlugin } from './fire_weapon_plugin';
import { GameDataResource } from './game_data_resource';
import { ArmorComponent, HealthPlugin } from './health_plugin';
import { JumpPlugin } from './jump_plugin';
import { makePlanet } from './make_planet';
import { applyMegaHubPlanetOverrides } from './mega_system_hubs';
import {
    canonicalMegaStellarKey,
    MEGA_DWARF_PLANET_IDS,
    MEGA_SOL_MOON_IDS,
    MEGA_SOL_PLANET_IDS,
} from './mega_system_layout';
import { MegaSystemPlugin } from './mega_system_plugin';
import { NpcPlugin } from './npc_plugin';
import { OutfitPlugin } from './outfit_plugin';
import { PlanetPlugin } from './planet_plugin';
import { PlanetaryHarvestPlugin } from './planetary_harvest_plugin';
import { PlatformPlugin, PlatformResource } from './platform_plugin';
import { PlayerStatePlugin } from './player_state';
import { ProjectilePlugin } from './projectile_plugin';
import { RealmModeResource } from './realm';
import { ReturnToQueuePlugin } from './return_to_queue_plugin';
import { ShipComponent, ShipPlugin } from './ship_plugin';
import { SystemIdResource } from './system_id_resource';
import { TargetPlugin } from './target_plugin';
import { WeaponPlugin } from './weapon_plugin';

function makeBoxHull(halfSize: number): [number, number][][] {
    return [[
        [-halfSize, -halfSize],
        [halfSize, -halfSize],
        [halfSize, halfSize],
        [-halfSize, halfSize],
    ]];
}

function putMock<T>(
    gettable: { map: Map<string, T>; gotten: Record<string, T> },
    id: string,
    value: T,
): void {
    gettable.map.set(id, value);
    gettable.gotten[id] = value;
}

export interface SimAttackInitiationRecord {
    systemId: string;
    botId: string;
    attackerRating: number;
    targetRating: number;
    ratio: number;
    targetHealthRatio: number;
    targetDist: number;
}

export interface SimFleeInitiationRecord {
    systemId: string;
    botId: string;
    selfRating: number;
    threatRating: number;
    healthRatio: number;
    reason: string;
}

export interface SimUndockRecord {
    systemId: string;
    botId: string;
    planetId: string;
    dwellMs: number;
    startHealthRatio: number;
    endHealthRatio: number;
    escapeJump: boolean;
    now: number;
}

export interface ConquestSimTelemetry {
    asteroidsDestroyedByBots: number;
    oreChunksScooped: number;
    oreTonsScooped: number;
    planetHarvestEvents: number;
    planetHarvestTons: number;
    harvestedPlanetIds: Set<string>;
    cargoSalesCount: number;
    cargoTonsSold: number;
    crossPlanetSalesCount: number;
    crossSystemSalesCount: number;
    totalCreditsFromSales: number;
    hullUpgradesCount: number;
    maxTierReached: number;
    outfitsPurchasedCount: number;
    outfitsById: Map<string, number>;
    dockCount: number;
    undockCount: number;
    undockRecords: SimUndockRecord[];
    damagedDockDwellsMs: number[];
    escapeJumpsAfterUndock: number;
    attackInitiations: SimAttackInitiationRecord[];
    fleeInitiations: SimFleeInitiationRecord[];
    jumpsCompleted: number;
    jumpsByRoute: Map<string, number>;
    systemsVisitedByBots: Map<string, Set<string>>;
    shipKills: number;
    botDeaths: number;
    botsPerSystemSamples: Array<Record<string, number>>;
}

export function createConquestSimTelemetry(): ConquestSimTelemetry {
    return {
        asteroidsDestroyedByBots: 0,
        oreChunksScooped: 0,
        oreTonsScooped: 0,
        planetHarvestEvents: 0,
        planetHarvestTons: 0,
        harvestedPlanetIds: new Set(),
        cargoSalesCount: 0,
        cargoTonsSold: 0,
        crossPlanetSalesCount: 0,
        crossSystemSalesCount: 0,
        totalCreditsFromSales: 0,
        hullUpgradesCount: 0,
        maxTierReached: 0,
        outfitsPurchasedCount: 0,
        outfitsById: new Map(),
        dockCount: 0,
        undockCount: 0,
        undockRecords: [],
        damagedDockDwellsMs: [],
        escapeJumpsAfterUndock: 0,
        attackInitiations: [],
        fleeInitiations: [],
        jumpsCompleted: 0,
        jumpsByRoute: new Map(),
        systemsVisitedByBots: new Map(),
        shipKills: 0,
        botDeaths: 0,
        botsPerSystemSamples: [],
    };
}

export const SIM_PLANETS = {
    solEarth: { id: CONQUEST_SOL_PLANET, name: 'Earth', pos: [0, 0] as [number, number], inhabited: true, flags: 0x0001 },
    solMars: { id: 'nova:1281', name: 'Mars', pos: [1_120, -680] as [number, number], inhabited: true, flags: 0x0001 },
    solLuna: { id: 'nova:1282', name: 'Luna', pos: [-1_050, 640] as [number, number], inhabited: false, flags: 0x0021 },
    frontierAlpha: { id: 'nova:1291', name: 'Frontier Alpha', pos: [-780, -520] as [number, number], inhabited: false, flags: 0x0021 },
    frontierBeta: { id: 'nova:1292', name: 'Frontier Beta', pos: [820, 560] as [number, number], inhabited: true, flags: 0x0001 },
    auroraPrime: { id: CONQUEST_AURORA_PLANET, name: 'Aurora Prime', pos: [0, 0] as [number, number], inhabited: true, flags: 0x0001 },
    auroraStation: { id: 'nova:3821', name: 'Outer Station', pos: [1_080, 660] as [number, number], inhabited: true, flags: 0x0011 },
} as const;

/**
 * Builds a complete, pre-warmed headless MockGameData for the 3-system
 * Conquest/FFA corridor (`Sol <-> Frontier <-> Aurora`) with realistic
 * multi-tier hulls, weapons, hitboxes, asteroids, planets, and Conquest outfits.
 */
export function buildConquestSimGameData(): MockGameData {
    const gameData = new MockGameData();

    const spriteSpecs: Array<[string, number]> = [
        ['sim:ship-small', 18],
        ['sim:ship-med', 24],
        ['sim:ship-heavy', 32],
        ['sim:asteroid', 24],
        ['sim:shot', 6],
        ['sim:planet', 70],
    ];
    for (const [id, halfSize] of spriteSpecs) {
        putMock(gameData.data.SpriteSheet, id, {
            ...getDefaultSpriteSheetData(),
            id,
            hulls: [makeBoxHull(halfSize)],
        });
    }

    const makeWeapon = (spec: {
        id: string;
        name: string;
        reload: number;
        shotDuration: number;
        speed: number;
        shieldDmg: number;
        armorDmg: number;
        guidance?: ProjectileWeaponData['guidance'];
        fireGroup?: ProjectileWeaponData['fireGroup'];
    }): ProjectileWeaponData => ({
        ...getDefaultProjectileWeaponData(),
        id: spec.id,
        name: spec.name,
        fireGroup: spec.fireGroup ?? 'primary',
        ammoType: 'unlimited',
        reload: spec.reload,
        shotDuration: spec.shotDuration,
        shotSpeed: spec.speed,
        accuracy: 0,
        guidance: spec.guidance ?? 'unguided',
        exitType: spec.guidance === 'turret' ? 'turret' : 'gun',
        vulnerableTo: [],
        damage: {
            shield: spec.shieldDmg,
            armor: spec.armorDmg,
            ionization: 0,
            ionizationColor: 0,
            passThroughShield: 0,
            knockback: 0,
        },
        physics: {
            ...getDefaultProjectileWeaponData().physics,
            speed: spec.speed,
        },
        animation: {
            ...getDefaultProjectileWeaponData().animation,
            images: {
                baseImage: {
                    ...getDefaultProjectileWeaponData().animation.images.baseImage,
                    id: 'sim:shot',
                },
            },
        },
    });

    const weaponsList: ProjectileWeaponData[] = [
        makeWeapon({ id: 'sim:w_light_blaster', name: 'Light Blaster', reload: 180, shotDuration: 950, speed: 820, shieldDmg: 14, armorDmg: 12 }),
        makeWeapon({ id: 'sim:w_med_blaster', name: 'Medium Blaster', reload: 160, shotDuration: 1050, speed: 860, shieldDmg: 22, armorDmg: 18 }),
        makeWeapon({ id: 'sim:w_light_turret', name: 'Light Blaster Turret', reload: 220, shotDuration: 1000, speed: 820, shieldDmg: 16, armorDmg: 14, guidance: 'turret' }),
        makeWeapon({ id: 'sim:w_heavy_blaster', name: 'Heavy Blaster', reload: 150, shotDuration: 1150, speed: 900, shieldDmg: 34, armorDmg: 28 }),
        makeWeapon({ id: 'sim:w_med_turret', name: 'Medium Turret', reload: 180, shotDuration: 1150, speed: 860, shieldDmg: 28, armorDmg: 24, guidance: 'turret' }),
        makeWeapon({ id: 'sim:w_railgun', name: 'Railgun', reload: 200, shotDuration: 1250, speed: 1020, shieldDmg: 52, armorDmg: 48 }),
        makeWeapon({ id: 'sim:w_heavy_turret', name: 'Heavy Turret', reload: 160, shotDuration: 1250, speed: 900, shieldDmg: 46, armorDmg: 42, guidance: 'turret' }),
        makeWeapon({ id: 'sim:w_capital_battery', name: 'Capital Battery', reload: 140, shotDuration: 1350, speed: 940, shieldDmg: 68, armorDmg: 64, guidance: 'turret' }),
    ];
    for (const w of weaponsList) {
        putMock(gameData.data.Weapon, w.id, w);
    }

    const weaponOutfits: OutfitData[] = weaponsList.map(w => ({
        ...getDefaultOutfitData(),
        id: `sim:o_${w.id.slice(6)}`,
        name: w.name,
        weapons: { [w.id]: 1 },
    }));
    for (const o of weaponOutfits) {
        putMock(gameData.data.Outfit, o.id, o);
    }

    // Conquest shop outfits matching nova/objects/Outfit/conquest*.json
    const conquestOutfits: OutfitData[] = [
        {
            ...getDefaultOutfitData(),
            id: 'conquest:mining_tractor',
            name: 'Magnetic Ore Attractor',
            price: 25_000,
            max: 1,
            cargoScoop: true,
            physics: { freeMass: 3 },
        },
        {
            ...getDefaultOutfitData(),
            id: 'conquest:seismic_drill',
            name: 'Seismic Mining Capacitor',
            price: 30_000,
            max: 3,
            physics: { freeMass: 3 },
        },
        {
            ...getDefaultOutfitData(),
            id: 'conquest:hyperthrusters',
            name: 'Overdrive Thruster Pack',
            price: 35_000,
            max: 3,
            physics: { freeMass: 4, speed: 22, acceleration: 35, turnRate: 0.45 },
        },
        {
            ...getDefaultOutfitData(),
            id: 'conquest:hull_nanites',
            name: 'Nano-Armor Plating',
            price: 40_000,
            max: 2,
            repairSystem: true,
            physics: { freeMass: 5, armor: 220, armorRecharge: 8 },
        },
        {
            ...getDefaultOutfitData(),
            id: 'conquest:shield_overcharger',
            name: 'Aegis Shield Matrix',
            price: 45_000,
            max: 2,
            physics: { freeMass: 5, shield: 250, shieldRecharge: 16 },
        },
        {
            ...getDefaultOutfitData(),
            id: 'conquest:deep_space_scanner',
            name: 'Deep-Space Tactical Scanner',
            price: 45_000,
            max: 1,
            physics: { freeMass: 2 },
        },
    ];
    for (const o of conquestOutfits) {
        putMock(gameData.data.Outfit, o.id, o);
    }

    // Multi-tier hulls for every hull ID in ALL_CONQUEST_UPGRADE_HULLS
    const loadoutByTier: ReadonlyArray<Record<string, number>> = [
        { 'sim:o_light_blaster': 1 },                                           // Tier 0
        { 'sim:o_med_blaster': 1 },                                             // Tier 1
        { 'sim:o_med_blaster': 2, 'sim:o_light_turret': 1 },                    // Tier 2
        { 'sim:o_heavy_blaster': 2, 'sim:o_med_turret': 1 },                    // Tier 3
        { 'sim:o_railgun': 2, 'sim:o_med_turret': 2 },                          // Tier 4
        { 'sim:o_railgun': 2, 'sim:o_heavy_turret': 2 },                        // Tier 5
        { 'sim:o_heavy_turret': 3, 'sim:o_capital_battery': 1 },                // Tier 6
        { 'sim:o_capital_battery': 3 },                                         // Tier 7
    ];

    for (const shipId of ALL_CONQUEST_UPGRADE_HULLS) {
        const tier = Math.min(7, Math.max(0, estimateHullCombatTier(shipId)));
        const shield = 55 + tier * 110 + tier * tier * 35;
        const armor = 45 + tier * 85 + tier * tier * 28;
        const speed = Math.max(230, 345 - tier * 14 + (tier === 1 || tier === 2 ? 35 : 0));
        const accel = Math.max(160, 290 - tier * 16);
        const turnRate = Math.max(1.5, 3.4 - tier * 0.22);
        const mass = 30 + tier * 85 + tier * tier * 35;
        const cargoCapacity = 24 + tier * 6;
        const cost = 20_000 + tier * 35_000 + tier * tier * 18_000;
        const spriteId = tier >= 5 ? 'sim:ship-heavy' : tier >= 2 ? 'sim:ship-med' : 'sim:ship-small';

        const shipData: ShipData = {
            ...getDefaultShipData(),
            id: shipId,
            name: `T${tier} Hull ${shipId}`,
            cost,
            cargoCapacity,
            fuelCapacity: 400,
            deathDelay: 0.05,
            inherentAI: 3,
            outfits: { ...loadoutByTier[tier]! },
            physics: {
                ...getDefaultShipData().physics,
                shield,
                shieldRecharge: 2 + tier * 2.5,
                armor,
                armorRecharge: 0,
                energy: 500 + tier * 200,
                energyRecharge: 100 + tier * 40,
                speed,
                acceleration: accel,
                turnRate,
                mass,
                freeCargo: cargoCapacity,
            },
            animation: {
                ...getDefaultShipData().animation,
                images: {
                    baseImage: {
                        ...getDefaultShipData().animation.images.baseImage,
                        id: spriteId,
                    },
                },
            },
        };
        putMock(gameData.data.Ship, shipId, shipData);
    }

    // Asteroids (realistic strength so Tier 0 blasters shatter them in ~3–4 hits)
    const asteroidSpecs = [
        { id: 'nova:140', name: 'Silicate Rock', yieldCommodity: 'Refined Metal', strength: 36, quantity: 6 },
        { id: 'nova:141', name: 'Crystal Vein', yieldCommodity: 'Rare Crystals', strength: 42, quantity: 5 },
    ];
    for (const aSpec of asteroidSpecs) {
        putMock(gameData.data.Asteroid, aSpec.id, {
            ...getDefaultAsteroidData(),
            id: aSpec.id,
            name: aSpec.name,
            strength: aSpec.strength,
            yield: { commodity: aSpec.yieldCommodity, quantity: aSpec.quantity },
            animation: {
                ...getDefaultAsteroidData().animation,
                images: {
                    baseImage: {
                        ...getDefaultAsteroidData().animation.images.baseImage,
                        id: 'sim:asteroid',
                    },
                },
            },
            yieldAnimation: {
                ...getDefaultAsteroidData().yieldAnimation,
                images: {
                    baseImage: {
                        ...getDefaultAsteroidData().yieldAnimation.images.baseImage,
                        id: 'sim:shot',
                    },
                },
            },
        });
    }

    // Planets across Sol (3), Frontier (2), Aurora (2)
    const planetList = Object.values(SIM_PLANETS);
    for (const p of planetList) {
        const planetData: PlanetData = {
            ...getDefaultPlanetData(),
            id: p.id,
            name: p.name,
            inhabited: p.inhabited,
            flags: p.flags,
            position: p.pos,
            landingDesc: `Welcome to ${p.name}.`,
            animation: {
                ...getDefaultPlanetData().animation,
                images: {
                    baseImage: {
                        ...getDefaultPlanetData().animation.images.baseImage,
                        id: 'sim:planet',
                    },
                },
            },
        };
        putMock(gameData.data.Planet, p.id, planetData);
    }

    const systemPlanetIds: Record<string, string[]> = {
        [CONQUEST_SOL_SYSTEM]: [SIM_PLANETS.solEarth.id, SIM_PLANETS.solMars.id, SIM_PLANETS.solLuna.id],
        [CONQUEST_FRONTIER_SYSTEM]: [SIM_PLANETS.frontierAlpha.id, SIM_PLANETS.frontierBeta.id],
        [CONQUEST_AURORA_SYSTEM]: [SIM_PLANETS.auroraPrime.id, SIM_PLANETS.auroraStation.id],
    };

    for (const sysId of CONQUEST_CORRIDOR_SYSTEMS) {
        const sysData: SystemData = {
            ...getDefaultSystemData(),
            id: sysId,
            name: CONQUEST_SYSTEM_LABELS[sysId] ?? sysId,
            position: [...(CONQUEST_SYSTEM_POSITIONS[sysId] ?? [0, 0])] as [number, number],
            links: [...(CONQUEST_CORRIDOR_LINKS[sysId] ?? [])],
            planets: systemPlanetIds[sysId] ?? [],
            asteroidDensity: 8,
        };
        putMock(gameData.data.System, sysId, sysData);
    }

    return gameData;
}

export interface HeadlessConquestSimOptions {
    ruleset: ConquestRuleset;
    /** Number of seeded drifting asteroids per system (default 12). */
    initialAsteroidsPerSystem?: number;
    /** Fixed step size in ms (default 50ms = 20 Hz). */
    stepMs?: number;
    /** Whether to disable AsteroidSpawnPlugin auto-spawning (default false). */
    disableAutoAsteroids?: boolean;
    /** Optional starting timestamp (default 10_000). */
    startTimeMs?: number;
    /** Optional preloaded GameData (e.g., real retail EV Nova data cache). */
    gameData?: MockGameData;
    /** Enable real ArenaProtectionPlugin (port defense batteries & safe-orbit aura; default true for ffa_mega). */
    enableArenaProtection?: boolean;
}

export interface HeadlessConquestSim {
    readonly gameData: MockGameData;
    readonly matchController: ConquestMatchController;
    readonly transferQueue: ConquestBotTransferQueue;
    readonly worlds: ReadonlyMap<string, World>;
    readonly telemetry: ConquestSimTelemetry;
    readonly stepMs: number;
    nowMs: number;
    step(ticks: number): Promise<void>;
    stepSeconds(seconds: number): Promise<void>;
    flushAsync(): Promise<void>;
    getWorld(systemId: string): World;
    getLiveBots(systemId?: string): Array<{ systemId: string; uuid: string; entity: Entity }>;
    seedBeltAsteroids(systemId: string, count: number, radiusMin?: number, radiusMax?: number): void;
}

function makeSimSyncHitboxSystem(systemId: string): System {
    return new System({
        name: `SimSyncHitbox_${systemId}`,
        before: [CollisionSystem],
        args: [
            AnimationComponent,
            Optional(HitboxHullComponent),
            GameDataResource,
            GetEntity,
        ] as const,
        step(animation, existingHull, gameData, entity) {
            if (existingHull) return;
            const spriteId = animation.images.baseImage.id;
            const spriteSheet = gameData.data.SpriteSheet.getCached(spriteId);
            const frame0 = spriteSheet?.hulls[0];
            if (!frame0) return;
            entity.components.set(
                HitboxHullComponent,
                new CompositeHull(frame0.map(satPolygonFromConvexHull)),
            );
        },
    });
}

function makeSimDeathTelemetrySystem(
    systemId: string,
    telemetry: ConquestSimTelemetry,
): System {
    return new System({
        name: `SimDeathTelemetry_${systemId}`,
        events: [DeathEvent],
        args: [
            UUID,
            Optional(ShipComponent),
            Optional(ConquestBotComponent),
            Optional(LastAttackerComponent),
        ] as const,
        step(_entUuid, ship, bot, lastAttacker) {
            if (ship) {
                if (bot) {
                    telemetry.botDeaths++;
                }
                if (lastAttacker) {
                    telemetry.shipKills++;
                }
            }
        },
    });
}

function makeSimAsteroidDestroyedSystem(
    systemId: string,
    telemetry: ConquestSimTelemetry,
): System {
    return new System({
        name: `SimAsteroidDestroyedTelemetry_${systemId}`,
        events: [DeleteEvent],
        args: [AsteroidComponent, ArmorComponent] as const,
        step(_asteroid, armor) {
            if (armor.current <= 0) {
                telemetry.asteroidsDestroyedByBots++;
            }
        },
    });
}

export async function createHeadlessConquestSim(
    options: HeadlessConquestSimOptions,
): Promise<HeadlessConquestSim> {
    const stepMs = options.stepMs ?? 50;
    const startTimeMs = options.startTimeMs ?? 10_000;
    const initialAsteroids = options.initialAsteroidsPerSystem ?? 12;

    const gameData = options.gameData ?? buildConquestSimGameData();
    const matchController = new ConquestMatchController(
        { ruleset: options.ruleset, targetScore: 5_000 },
        startTimeMs,
    );
    const transferQueue = new ConquestBotTransferQueue();
    const telemetry = createConquestSimTelemetry();

    const recordBotSystem = (botId: string, systemId: string) => {
        let visited = telemetry.systemsVisitedByBots.get(botId);
        if (!visited) {
            visited = new Set();
            telemetry.systemsVisitedByBots.set(botId, visited);
        }
        visited.add(systemId);
    };

    const hook: ConquestTelemetryHook = {
        onOreScooped(_sysId, _botId, _commodity, tons) {
            telemetry.oreChunksScooped++;
            telemetry.oreTonsScooped += tons;
        },
        onPlanetHarvested(sysId, botId, planetId, _commodity, tons) {
            telemetry.planetHarvestEvents++;
            telemetry.planetHarvestTons += tons;
            telemetry.harvestedPlanetIds.add(planetId);
            recordBotSystem(botId, sysId);
        },
        onCargoSold(sysId, botId, _planetId, tons, credits, crossPlanet, crossSystem) {
            telemetry.cargoSalesCount++;
            telemetry.cargoTonsSold += tons;
            telemetry.totalCreditsFromSales += credits;
            if (crossPlanet) telemetry.crossPlanetSalesCount++;
            if (crossSystem) telemetry.crossSystemSalesCount++;
            recordBotSystem(botId, sysId);
        },
        onBotDocked(sysId, botId) {
            telemetry.dockCount++;
            recordBotSystem(botId, sysId);
        },
        onBotUndocked(sysId, botId, planetId, dwellMs, startHealthRatio, endHealthRatio, escapeJump, now, hullUpgraded) {
            telemetry.undockCount++;
            telemetry.undockRecords.push({
                systemId: sysId,
                botId,
                planetId,
                dwellMs,
                startHealthRatio,
                endHealthRatio,
                escapeJump,
                now,
            });
            if (startHealthRatio < 0.70 && !hullUpgraded) {
                telemetry.damagedDockDwellsMs.push(dwellMs);
            }
            if (escapeJump) {
                telemetry.escapeJumpsAfterUndock++;
            }
            recordBotSystem(botId, sysId);
        },
        onHullUpgraded(_sysId, _botId, _fromTier, toTier) {
            telemetry.hullUpgradesCount++;
            if (toTier > telemetry.maxTierReached) {
                telemetry.maxTierReached = toTier;
            }
        },
        onOutfitPurchased(_sysId, _botId, outfitId) {
            telemetry.outfitsPurchasedCount++;
            telemetry.outfitsById.set(outfitId, (telemetry.outfitsById.get(outfitId) ?? 0) + 1);
        },
        onAttackInitiated(sysId, botId, attackerRating, targetRating, targetHealthRatio, targetDist) {
            telemetry.attackInitiations.push({
                systemId: sysId,
                botId,
                attackerRating,
                targetRating,
                ratio: attackerRating / Math.max(1, targetRating),
                targetHealthRatio,
                targetDist,
            });
            recordBotSystem(botId, sysId);
        },
        onFleeInitiated(sysId, botId, selfRating, threatRating, healthRatio, reason) {
            telemetry.fleeInitiations.push({
                systemId: sysId,
                botId,
                selfRating,
                threatRating,
                healthRatio,
                reason,
            });
            recordBotSystem(botId, sysId);
        },
        onJumpArrived(fromSystem, toSystem, botId) {
            telemetry.jumpsCompleted++;
            const routeKey = `${fromSystem}->${toSystem}`;
            telemetry.jumpsByRoute.set(routeKey, (telemetry.jumpsByRoute.get(routeKey) ?? 0) + 1);
            recordBotSystem(botId, fromSystem);
            recordBotSystem(botId, toSystem);
        },
    };

    const worlds = new Map<string, World>();

    const seedBeltAsteroids = (
        world: World,
        count: number,
        radiusMin = 280,
        radiusMax = 950,
    ) => {
        for (let i = 0; i < count; i++) {
            const angle = (i / Math.max(1, count)) * Math.PI * 2 + 0.25;
            const r = radiusMin + ((i * 197) % Math.max(1, radiusMax - radiusMin));
            const pos = new Position(Math.cos(angle) * r, Math.sin(angle) * r);
            // Gentle tangential drift so bots must genuinely lead their shots!
            const driftSpeed = 24 + (i % 4) * 9;
            const vel = new Vector(-Math.sin(angle) * driftSpeed, Math.cos(angle) * driftSpeed);
            const rockId = i % 3 === 0 ? 'nova:141' : 'nova:140';
            const rock = makeAsteroid(rockId, pos, vel);
            rock.components.set(MultiplayerData, { owner: 'server' });
            world.entities.set(uuid(), rock);
        }
    };

    const simSystems: readonly string[] = options.ruleset === 'ffa_mega'
        ? [CONQUEST_SOL_SYSTEM]
        : CONQUEST_CORRIDOR_SYSTEMS;

    for (const sysId of simSystems) {
        const world = new World(`sim-${options.ruleset}-${sysId}`);
        world.resources.set(GameDataResource, gameData);
        world.resources.set(SystemIdResource, sysId);
        world.resources.set(PlatformResource, 'node');
        world.resources.set(RealmModeResource, options.ruleset);
        world.resources.set(EntityBudgetResource, createEntityBudget('modern'));
        world.resources.set(ConquestMatchControllerResource, matchController);
        world.resources.set(ConquestBotTransferQueueResource, transferQueue);
        world.resources.set(ConquestTelemetryHookResource, hook);

        const plugins = [
            TimePlugin,
            CreateTimePlugin,
            EntityBudgetPlugin,
            ReturnToQueuePlugin,
            PlatformPlugin,
            DeltaPlugin,
            ShipPlugin,
            AnimationPlugin,
            PlanetPlugin,
            MegaSystemPlugin,
            ...(options.enableArenaProtection ? [ArenaProtectionPlugin] : []),
            MovementPlugin,
            DeathPlugin,
            FireWeaponPlugin,
            ProjectilePlugin,
            WeaponPlugin,
            OutfitPlugin,
            PlayerStatePlugin,
            CollisionsPlugin,
            HealthPlugin,
            TargetPlugin,
            BeamPlugin,
            BayPlugin,
            CloakingPlugin,
            JumpPlugin,
            NpcPlugin,
            AsteroidPlugin,
            ...(options.disableAutoAsteroids ? [] : [AsteroidSpawnPlugin]),
            PlanetaryHarvestPlugin,
            BlastPlugin,
            ConquestModePlugin,
        ];
        for (const plugin of plugins) {
            world.addPlugin(plugin);
        }
        world.addSystem(makeSimSyncHitboxSystem(sysId));
        world.addSystem(makeSimDeathTelemetrySystem(sysId, telemetry));
        world.addSystem(makeSimAsteroidDestroyedSystem(sysId, telemetry));

        const time = world.resources.get(TimeResource)!;
        time.fixedDelta_ms = stepMs;
        time.time = startTimeMs;

        // Materialize all planets synchronously so Tick 0 has full planet metadata
        // (matching live MakePlanetsSystem: Sol Faction Hub overrides + custom Sol planets/moons/dwarfs!)
        const isMega = options.ruleset === 'ffa_mega';
        const sysData = gameData.data.System.getCached(sysId)!;
        const spawnedIds = new Set<string>();
        const spawnedKeys = new Set<string>();
        for (const planetId of sysData.planets) {
            const rawPlanetData = gameData.data.Planet.getCached(planetId);
            if (!rawPlanetData) continue;
            if (isMega && isWormholeOrHypergateStellar(rawPlanetData)) continue;
            const planetData = isMega ? applyMegaHubPlanetOverrides(rawPlanetData) : rawPlanetData;
            const planetEnt = makePlanet(planetData);
            planetEnt.components.set(MultiplayerData, { owner: 'server' });
            world.entities.set(`planet ${planetId}`, planetEnt);
            spawnedIds.add(planetId);
            const cKey = isMega ? canonicalMegaStellarKey(planetId, planetData.name) : undefined;
            if (cKey) spawnedKeys.add(cKey);
        }
        if (isMega) {
            const customIds = [
                ...MEGA_DWARF_PLANET_IDS,
                ...MEGA_SOL_PLANET_IDS,
                ...MEGA_SOL_MOON_IDS,
            ];
            for (const customId of customIds) {
                if (spawnedIds.has(customId)) continue;
                const rawCustom = gameData.data.Planet.getCached(customId);
                if (!rawCustom || rawCustom.id !== customId) continue;
                const cKey = canonicalMegaStellarKey(customId, rawCustom.name);
                if (cKey && spawnedKeys.has(cKey)) continue;
                const customData = applyMegaHubPlanetOverrides(rawCustom);
                const customEnt = makePlanet(customData);
                customEnt.components.set(MultiplayerData, { owner: 'server' });
                world.entities.set(`planet ${customId}`, customEnt);
                spawnedIds.add(customId);
                if (cKey) spawnedKeys.add(cKey);
            }
        }

        if (initialAsteroids > 0) {
            if (options.ruleset === 'ffa_mega') {
                seedBeltAsteroids(world, initialAsteroids, 780, 3_600);
            } else {
                seedBeltAsteroids(world, initialAsteroids);
            }
        }

        worlds.set(sysId, world);
    }

    const flushAsync = async (): Promise<void> => {
        for (const world of worlds.values()) {
            const asyncData = world.resources.get(AsyncSystemResource);
            if (asyncData) {
                await asyncData.done;
            }
        }
    };

    const sim: HeadlessConquestSim = {
        gameData,
        matchController,
        transferQueue,
        worlds,
        telemetry,
        stepMs,
        nowMs: startTimeMs,

        async flushAsync() {
            await flushAsync();
        },

        getWorld(systemId: string): World {
            const w = worlds.get(systemId);
            if (!w) throw new Error(`Unknown sim system ${systemId}`);
            return w;
        },

        seedBeltAsteroids(systemId: string, count: number, radiusMin = 280, radiusMax = 950) {
            seedBeltAsteroids(sim.getWorld(systemId), count, radiusMin, radiusMax);
        },

        getLiveBots(systemId?: string) {
            const out: Array<{ systemId: string; uuid: string; entity: Entity }> = [];
            const targetSystems = systemId ? [systemId] : [...simSystems];
            for (const sysId of targetSystems) {
                const w = worlds.get(sysId);
                if (!w) continue;
                for (const [entUuid, ent] of w.entities) {
                    if (ent.components.has(ConquestBotComponent)) {
                        out.push({ systemId: sysId, uuid: entUuid, entity: ent });
                    }
                }
            }
            return out;
        },

        async step(ticks: number): Promise<void> {
            const worldEntries = [...worlds.entries()];
            const prevDone = worldEntries.map(([, w]) => w.resources.get(AsyncSystemResource)?.done);
            const pending: Promise<void>[] = [];

            for (let t = 0; t < ticks; t++) {
                sim.nowMs += stepMs;
                pending.length = 0;
                for (let wIdx = 0; wIdx < worldEntries.length; wIdx++) {
                    const [, w] = worldEntries[wIdx]!;
                    const timeRes = w.resources.get(TimeResource)!;
                    timeRes.time = sim.nowMs;
                    timeRes.delta_ms = stepMs;
                    timeRes.delta_s = stepMs / 1_000;
                    w.step();
                    const asyncData = w.resources.get(AsyncSystemResource);
                    if (asyncData && asyncData.done !== prevDone[wIdx]) {
                        prevDone[wIdx] = asyncData.done;
                        pending.push(asyncData.done);
                    }
                    // Record bots-per-system distribution every 5 simulated seconds
                    if (sim.nowMs % 5_000 === 0 && wIdx === worldEntries.length - 1) {
                        const sample: Record<string, number> = {};
                        for (const sId of simSystems) {
                            let count = 0;
                            for (const ent of worlds.get(sId)!.entities.values()) {
                                const bot = ent.components.get(ConquestBotComponent);
                                if (bot) {
                                    count++;
                                    if (bot.botId) recordBotSystem(bot.botId, sId);
                                }
                            }
                            sample[sId] = count;
                        }
                        telemetry.botsPerSystemSamples.push(sample);
                    }
                }
                if (pending.length === 1) {
                    await pending[0];
                } else if (pending.length > 1) {
                    await Promise.all(pending);
                }
            }
        },

        async stepSeconds(seconds: number): Promise<void> {
            const ticks = Math.max(1, Math.round((seconds * 1_000) / stepMs));
            await sim.step(ticks);
        },
    };

    // Initial hydration step so planets/asteroids get HitboxHullComponent immediately
    await sim.step(1);
    await flushAsync();
    return sim;
}
