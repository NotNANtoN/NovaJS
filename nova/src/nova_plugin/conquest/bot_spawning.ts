import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Entity } from 'nova_ecs/entity';
import { EntityMap } from 'nova_ecs/entity_map';
import {
    MovementPhysicsComponent,
    MovementStateComponent,
} from 'nova_ecs/plugins/movement_plugin';
import { MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { Time } from 'nova_ecs/plugins/time_plugin';
import { GameDataInterface } from 'novadatainterface/GameDataInterface';
import { OutfitData } from 'novadatainterface/OutfitData';
import { ShipData } from 'novadatainterface/ShipData';
import { v4 as uuid } from 'uuid';
import { BoardingNoticeComponent } from '../boarding_notice';
import { DefaultMap } from '../../common/DefaultMap';
import { sameResourceId } from '../../common/resource_id';
import { DestructionStartedComponent } from '../destruction_state';
import { EntityBudget, reserveEntity } from '../entity_budget';
import { ArmorComponent, IonizationComponent, ShieldComponent } from '../health_plugin';
import {
    calculateJumpArrival,
    JUMP_ARRIVAL_MS,
    JUMP_ARRIVAL_RADIUS,
    JUMP_ARRIVAL_SPEED_MULTIPLIER,
    JumpStateComponent,
} from '../jump_plugin';
import {
    ChooseRandomTargetComponent,
    GovtComponent,
    NpcCombatRoleComponent,
} from '../npc_components';
import { makeNpc, WanderComponent } from '../npc_plugin';
import {
    applyOutfitPhysics,
    OutfitsState,
    OutfitsStateComponent,
} from '../outfit_plugin';
import type { PlanetaryVeinReserveState } from '../planetary_harvest_plugin';
import {
    LANDING_ASCENT_DURATION_MS,
    LandingStateComponent,
} from '../planet_plugin';
import {
    getShipMovementPhysics,
    markShipOutfitsHull,
    ShipComponent,
    ShipDataComponent,
    ShipPhysicsComponent,
} from '../ship_plugin';
import { Stat } from '../stat';
import { WeaponsComponent } from '../fire_weapon_plugin';
import { WeaponsStateComponent, WeaponState } from '../weapons_state';
import {
    AURORAN_GOVT,
    AURORAN_UPGRADE_TIERS,
    CONQUEST_AURORA_SYSTEM,
    CONQUEST_PLANET_DANGER_RADIUS,
    CONQUEST_SOL_SYSTEM,
    CONQUEST_SYSTEM_LABELS,
    CONQUEST_SYSTEM_POSITIONS,
    ConquestBotArchetype,
    ConquestBotBrain,
    ConquestBotBrainComponent,
    ConquestBotComponent,
    ConquestBotState,
    ConquestBotTransferQueue,
    ConquestSectorOwner,
    cloneActiveBotPilotMemory,
    conquestLinksFor,
    drainConquestBotTransfers,
    enqueueConquestBotTransfer,
    estimateHullCombatTier,
    evaluateShipCombatProfile,
    FEDERATION_GOVT,
    FEDERATION_UPGRADE_TIERS,
    hullTiersForBot,
    isArenaMode,
    isConquestPocketSystem,
    pickConquestArchetype,
    pickConquestPersonality,
    pickUniqueConquestCallsign,
} from '../conquest_config';
import {
    ConquestMatchController,
    isFfaRuleset,
    resolveConquestMatchController,
} from '../conquest_match';
import {
    doctrineHomePlanetId,
    getMegaHubSpec,
    resolveMegaBotDoctrine,
} from '../mega_system_hubs';
import { megaSystemPlanetOrbitPosition } from '../mega_system_layout';
import { AlienGuardianComponent } from '../mega_system_plugin';
import { evalDockUndockPolicy, SCRATCH_DOCK_OBS } from './macro_policy_mlp';
import {
    getMacroWeightsForBot,
    getUnifiedBrainWeightsForBot,
    resolveBotAiModel,
    shouldUseRlMacro,
} from './rl_bot_config';
import {
    evalUnifiedDockUndock,
    getOrCreateUnifiedBotCache,
    getUnifiedBrainHook,
    resetUnifiedBotCache,
} from './unified_ffa_brain';
import {
    ConquestBotsRows,
    ConquestPlayersRows,
    ConquestRuntimeState,
    ConquestShipsRows,
    ConquestSystemPlanet,
    ConquestTelemetryHook,
    wrappedDelta,
} from './runtime';

const pendingOutfitWarmGen = new WeakMap<Entity, number>();
const pendingOutfitWarmHull = new WeakMap<Entity, string>();

/** Radius around an inhabited hub within which a hostile T2+ warship counts as camping spawns. */
const ANTI_CAMP_SPAWN_RADIUS = 950;

export function computePlanetCamperThreatMap(
    systemPlanets: readonly ConquestSystemPlanet[],
    ships: ConquestShipsRows,
): Map<string, number> {
    const threatByPlanet = new Map<string, number>();
    const radiusSq = ANTI_CAMP_SPAWN_RADIUS * ANTI_CAMP_SPAWN_RADIUS;
    for (let i = 0; i < ships.length; i++) {
        const row = ships[i]!;
        if (row[6] || row[10] || row[11]) continue; // disabled / dying
        const otherBot = row[7];
        const tier = estimateHullCombatTier(row[2]?.id, otherBot?.tier);
        if (tier < 2) continue;
        const mov = row[1];
        for (let p = 0; p < systemPlanets.length; p++) {
            const planet = systemPlanets[p]!;
            if (!planet.canLand) continue;
            const dx = wrappedDelta(planet.position.x, mov.position.x);
            const dy = wrappedDelta(planet.position.y, mov.position.y);
            const dSq = dx * dx + dy * dy;
            if (dSq > radiusSq) continue;
            const dist = Math.max(220, Math.sqrt(dSq));
            const weight = (tier * 1_000) / dist;
            threatByPlanet.set(planet.id, (threatByPlanet.get(planet.id) ?? 0) + weight);
        }
    }
    return threatByPlanet;
}

export function selectBotLaunchPlanet(
    systemPlanets: readonly ConquestSystemPlanet[],
    options: {
        readonly isFfa: boolean;
        readonly isMega: boolean;
        readonly indexSeed: number;
        readonly factionGovt?: number;
        readonly botId?: string;
        readonly planetCamperThreat?: ReadonlyMap<string, number>;
    },
): ConquestSystemPlanet {
    const ffaLaunchPlanets = systemPlanets.filter(p => p.canLand);
    const launchPool = ffaLaunchPlanets.length > 0 ? ffaLaunchPlanets : systemPlanets;
    const threatOf = (planet: ConquestSystemPlanet): number =>
        options.planetCamperThreat?.get(planet.id) ?? 0;

    const pickSafeAlternativeIfCamped = (preferred: ConquestSystemPlanet): ConquestSystemPlanet => {
        if (!options.planetCamperThreat || threatOf(preferred) <= 0 || launchPool.length <= 1) {
            return preferred;
        }
        const safeMajor = launchPool.filter(p =>
            p.id !== preferred.id
            && p.inhabited
            && threatOf(p) <= 0
            && Boolean(getMegaHubSpec(p.id)?.isMajorHub),
        );
        if (safeMajor.length > 0) {
            return safeMajor[Math.abs(options.indexSeed) % safeMajor.length]!;
        }
        const safeAny = launchPool.filter(p => p.id !== preferred.id && threatOf(p) <= 0);
        if (safeAny.length > 0) {
            return safeAny[Math.abs(options.indexSeed) % safeAny.length]!;
        }
        let safest = preferred;
        let lowestThreat = threatOf(preferred);
        for (const p of launchPool) {
            const t = threatOf(p);
            if (t < lowestThreat) {
                lowestThreat = t;
                safest = p;
            }
        }
        return safest;
    };

    if (options.isMega && launchPool.length > 0) {
        const doctrine = resolveMegaBotDoctrine(options.botId);
        if (doctrine) {
            const homeId = doctrineHomePlanetId(doctrine);
            const doctrineHome = launchPool.find(p => {
                const hub = getMegaHubSpec(p.id);
                return hub ? hub.planetId === homeId : sameResourceId(p.id, homeId);
            });
            if (doctrineHome) {
                return pickSafeAlternativeIfCamped(doctrineHome);
            }
        }
        if (options.factionGovt !== undefined) {
            const preferred = options.factionGovt === AURORAN_GOVT
                ? launchPool.find(p =>
                    sameResourceId(p.id, 'nova:158') || sameResourceId(p.id, 'conquest:sol_mars'))
                : options.factionGovt === FEDERATION_GOVT
                    ? launchPool.find(p => sameResourceId(p.id, 'nova:128'))
                    : undefined;
            if (preferred) {
                return pickSafeAlternativeIfCamped(preferred);
            }
        }
    }
    const fallback = options.isFfa && launchPool.length > 1
        ? launchPool[options.indexSeed % launchPool.length]!
        : (launchPool[0] ?? {
            id: 'origin',
            name: 'Origin',
            position: options.isMega
                ? new Position(...megaSystemPlanetOrbitPosition(0))
                : new Position(0, 0),
            radius: 80,
            canLand: true,
            isStation: false,
            inhabited: true,
        });
    return pickSafeAlternativeIfCamped(fallback);
}

export function resolveBotShipData(
    gameData: GameDataInterface,
    factionGovt: number,
    tier: number,
    archetype?: ConquestBotArchetype,
    explicitShipId?: string,
): ShipData | undefined {
    if (explicitShipId) {
        const explicit = gameData.data.Ship.getCached(explicitShipId);
        if (explicit) {
            return explicit;
        }
        void gameData.data.Ship.get(explicitShipId).catch(() => {});
    }
    const branchTiers = hullTiersForBot(factionGovt, archetype);
    const clampedTier = Math.max(0, Math.min(branchTiers.length - 1, tier));
    const primaryId = branchTiers[clampedTier];
    const primary = gameData.data.Ship.getCached(primaryId);
    if (primary) {
        return primary;
    }
    void gameData.data.Ship.get(primaryId).catch(() => {});

    const fallbackTiers = factionGovt === AURORAN_GOVT
        ? AURORAN_UPGRADE_TIERS
        : FEDERATION_UPGRADE_TIERS;
    const fallbackId = fallbackTiers[Math.min(fallbackTiers.length - 1, clampedTier)];
    if (fallbackId && fallbackId !== primaryId) {
        const fallback = gameData.data.Ship.getCached(fallbackId);
        if (fallback) {
            return fallback;
        }
        void gameData.data.Ship.get(fallbackId).catch(() => {});
    }
    // Final fallback for minimal unit test fixtures that only populate a few ships
    for (const candidateId of fallbackTiers) {
        const cached = gameData.data.Ship.getCached(candidateId);
        if (cached) {
            return cached;
        }
    }
    return undefined;
}

/**
 * Synchronously applies hull data + persisted Conquest `ownedOutfits` onto a
 * bot entity, rebuilding `ShipPhysicsComponent`, `MovementPhysicsComponent`,
 * `OutfitsStateComponent`, `WeaponsStateComponent`, `ShieldComponent`,
 * `ArmorComponent`, and `IonizationComponent` immediately with zero
 * stale-weapon window on spawn, hull upgrade, or planet undock.
 */
export function applyConquestBotHullAndOutfitsSync(
    entity: Entity,
    shipData: ShipData,
    ownedOutfits: Readonly<Record<string, number>> | undefined,
    gameData: GameDataInterface,
    options?: {
        name?: string;
        setShipComponent?: boolean;
        shieldRatio?: number;
        armorRatio?: number;
        restoreHealth?: boolean;
        preserveFiring?: boolean;
        soldStockOutfits?: Readonly<Record<string, number>>;
        ammoOverrides?: Readonly<Record<string, number>>;
    },
): void {
    const gen = (pendingOutfitWarmGen.get(entity) ?? 0) + 1;
    pendingOutfitWarmGen.set(entity, gen);

    if (options?.name !== undefined) {
        entity.name = options.name;
    }
    // Mark ShipOutfitsHullComponent BEFORE mutating ShipComponent/ShipDataComponent
    // so ShipOutfitsProvider never clobbers our merged stock + ownedOutfits!
    markShipOutfitsHull(entity, shipData.id);
    if (options?.setShipComponent) {
        entity.components.set(ShipComponent, { id: shipData.id });
    }

    const soldStock = options?.soldStockOutfits;
    const mergedOutfits: OutfitsState = new Map();
    for (const [id, count] of Object.entries(shipData.outfits ?? {})) {
        const net = Math.max(0, count - (soldStock?.[id] ?? 0));
        if (net > 0) {
            mergedOutfits.set(id, { count: net });
        }
    }
    if (ownedOutfits) {
        for (const [id, count] of Object.entries(ownedOutfits)) {
            if (count > 0) {
                const prev = mergedOutfits.get(id)?.count ?? 0;
                mergedOutfits.set(id, { count: prev + count });
            }
        }
    }
    // Real live ammo persistence: preserve depleted missile/torpedo/chaingun ammo across dock/undock
    // until refilled at a hub that actually stocks that ammo (e.g. Europa for Polaris torpedoes)!
    if (options?.ammoOverrides) {
        for (const [aid, cnt] of Object.entries(options.ammoOverrides)) {
            const clean = Math.max(0, Math.floor(cnt));
            if (clean > 0) {
                mergedOutfits.set(aid, { count: clean });
            } else {
                mergedOutfits.delete(aid);
            }
        }
    }

    const existingWeapons = options?.preserveFiring
        ? entity.components.get(WeaponsStateComponent)
        : undefined;
    const cachedOutfitPairs: Array<readonly [OutfitData, number]> = [];
    const weaponsState = new DefaultMap<string, WeaponState>(() => ({
        count: 0,
        firing: false,
    }));
    const missingOutfitIds: string[] = [];

    for (const [id, { count: rawCount }] of mergedOutfits) {
        const outfitData = gameData.data.Outfit.getCached?.(id);
        if (!outfitData) {
            missingOutfitIds.push(id);
            continue;
        }
        const stockCount = shipData.outfits?.[id] ?? 0;
        const maxAllowed = outfitData.max > 0 ? Math.max(stockCount, outfitData.max) : rawCount;
        const count = Math.min(rawCount, maxAllowed);
        if (count !== rawCount) {
            mergedOutfits.set(id, { count });
        }
        cachedOutfitPairs.push([outfitData, count] as const);
        if (outfitData.weapons) {
            for (const [weaponId, wCount] of Object.entries(outfitData.weapons)) {
                const entry = weaponsState.get(weaponId);
                entry.count += wCount * count;
                if (existingWeapons) {
                    const prev = existingWeapons.get(weaponId);
                    if (prev) {
                        entry.firing = prev.firing;
                        entry.target = prev.target;
                    }
                }
                if (!gameData.data.Weapon.getCached?.(weaponId)) {
                    void gameData.data.Weapon.get?.(weaponId)?.catch(() => {});
                }
            }
        }
    }

    const effectivePhysics = cachedOutfitPairs.length > 0
        ? applyOutfitPhysics(shipData.physics, cachedOutfitPairs)
        : { ...shipData.physics };

    entity.components
        .set(ShipDataComponent, shipData)
        .set(ShipPhysicsComponent, effectivePhysics)
        .set(MovementPhysicsComponent, getShipMovementPhysics(effectivePhysics, false))
        .set(OutfitsStateComponent, mergedOutfits);

    if (weaponsState.size > 0 || missingOutfitIds.length === 0) {
        entity.components.set(WeaponsStateComponent, weaponsState);
        const weaponsLocal = entity.components.get(WeaponsComponent);
        if (weaponsLocal) {
            for (const wId of [...weaponsLocal.keys()]) {
                if (!weaponsState.has(wId)) {
                    weaponsLocal.delete(wId);
                }
            }
        }
    }

    const existingShield = entity.components.get(ShieldComponent);
    const existingArmor = entity.components.get(ArmorComponent);
    const existingIon = entity.components.get(IonizationComponent);

    const targetShieldRatio = options?.shieldRatio !== undefined
        ? Math.max(0.05, Math.min(1, options.shieldRatio))
        : (options?.restoreHealth || !existingShield
            ? 1
            : (existingShield.max > 0 ? existingShield.current / existingShield.max : 1));
    const targetArmorRatio = options?.armorRatio !== undefined
        ? Math.max(0.05, Math.min(1, options.armorRatio))
        : (options?.restoreHealth || !existingArmor
            ? 1
            : (existingArmor.max > 0 ? existingArmor.current / existingArmor.max : 1));

    const nextShieldCurrent = Math.round(effectivePhysics.shield * targetShieldRatio * 100) / 100;
    const nextArmorCurrent = Math.round(effectivePhysics.armor * targetArmorRatio * 100) / 100;

    if (existingShield) {
        existingShield.max = effectivePhysics.shield;
        existingShield.current = Math.min(effectivePhysics.shield, nextShieldCurrent);
        existingShield.recharge = effectivePhysics.shieldRecharge;
    } else if (options?.restoreHealth || options?.shieldRatio !== undefined || cachedOutfitPairs.length > 0) {
        entity.components.set(ShieldComponent, new Stat({
            current: nextShieldCurrent,
            max: effectivePhysics.shield,
            min: 0,
            recharge: effectivePhysics.shieldRecharge,
        }));
    }

    if (existingArmor) {
        existingArmor.max = effectivePhysics.armor;
        existingArmor.current = Math.min(effectivePhysics.armor, nextArmorCurrent);
        existingArmor.recharge = effectivePhysics.armorRecharge;
    } else if (options?.restoreHealth || options?.armorRatio !== undefined || cachedOutfitPairs.length > 0) {
        entity.components.set(ArmorComponent, new Stat({
            current: nextArmorCurrent,
            max: effectivePhysics.armor,
            min: 0,
            recharge: effectivePhysics.armorRecharge,
        }));
    }

    if (existingIon) {
        existingIon.max = effectivePhysics.ionization;
        existingIon.current = Math.min(effectivePhysics.ionization, existingIon.current);
        existingIon.recharge = -effectivePhysics.deionize;
    }

    // On a cold outfit cache, warm only the missing outfits once per (entity, hull)
    // and re-apply cleanly only if the entity is still alive on the exact same hull/gen!
    if (missingOutfitIds.length > 0 && pendingOutfitWarmHull.get(entity) !== shipData.id) {
        pendingOutfitWarmHull.set(entity, shipData.id);
        const ownedSnapshot = ownedOutfits ? { ...ownedOutfits } : undefined;
        void Promise.all(
            missingOutfitIds.map(id => gameData.data.Outfit.get?.(id)?.catch(() => undefined)),
        ).then(() => {
            if (pendingOutfitWarmHull.get(entity) === shipData.id) {
                pendingOutfitWarmHull.delete(entity);
            }
            if (
                pendingOutfitWarmGen.get(entity) !== gen
                || entity.components.has(DestructionStartedComponent)
                || entity.components.get(ShipComponent)?.id !== shipData.id
                || !missingOutfitIds.some(id => Boolean(gameData.data.Outfit.getCached?.(id)))
            ) {
                return;
            }
            applyConquestBotHullAndOutfitsSync(entity, shipData, ownedSnapshot, gameData, {
                setShipComponent: false,
                restoreHealth: false,
                preserveFiring: true,
            });
        }).catch(() => {
            if (pendingOutfitWarmHull.get(entity) === shipData.id) {
                pendingOutfitWarmHull.delete(entity);
            }
        });
    }
}

export function spawnConquestBotEntity(
    gameData: GameDataInterface,
    budget: EntityBudget,
    botState: ConquestBotState,
    position: Position,
    rotation = new Angle(Math.random() * 2 * Math.PI),
    velocity = new Vector(0, 0),
    arrivingFrom?: { from: string; to: string; now: number },
    healthRatios?: { shieldRatio?: number; armorRatio?: number },
    initialBrain?: ConquestBotBrain,
): Entity | undefined {
    if (!botState.archetype) {
        botState.archetype = pickConquestArchetype(botState.callsign);
    }
    if (!botState.personality) {
        botState.personality = pickConquestPersonality(
            botState.botId ?? botState.callsign,
            botState.archetype,
        );
    }
    const tiers = hullTiersForBot(botState.factionGovt, botState.archetype);
    const clampedTier = botState.shipId
        ? Math.max(0, Math.min(8, botState.tier))
        : Math.max(0, Math.min(tiers.length - 1, botState.tier));
    botState.tier = clampedTier;
    const shipData = resolveBotShipData(
        gameData,
        botState.factionGovt,
        clampedTier,
        botState.archetype,
        botState.shipId,
    );
    if (!shipData) {
        return undefined;
    }
    const bot = makeNpc(shipData);
    if (!reserveEntity(budget, bot, 'ship')) {
        return undefined;
    }
    // ConquestBotLifecycleSystem manages targeting and flight; prevent
    // ChooseRandomTargetAI and WanderAI from overriding targets or headings.
    bot.components.delete(ChooseRandomTargetComponent);
    bot.components.delete(WanderComponent);

    const mov = bot.components.get(MovementStateComponent);
    if (mov) {
        mov.position = position;
        mov.rotation = rotation;
        mov.velocity = velocity;
    }
    applyConquestBotHullAndOutfitsSync(bot, shipData, botState.ownedOutfits, gameData, {
        name: `${botState.callsign} (${shipData.name})`,
        restoreHealth: !healthRatios,
        shieldRatio: healthRatios?.shieldRatio,
        armorRatio: healthRatios?.armorRatio,
        soldStockOutfits: botState.soldStockOutfits,
        ammoOverrides: botState.ammoOverrides,
    });
    bot.components
        .set(GovtComponent, { id: botState.factionGovt })
        .set(NpcCombatRoleComponent, 'military')
        .set(ConquestBotComponent, botState)
        .set(ConquestBotBrainComponent, initialBrain ? { ...initialBrain } : {})
        .set(MultiplayerData, { owner: 'server' });

    if (arrivingFrom) {
        bot.components.set(JumpStateComponent, {
            from: arrivingFrom.from,
            to: arrivingFrom.to,
            phase: 'arriving',
            phaseStartedAt: arrivingFrom.now,
            transitionAt: arrivingFrom.now + JUMP_ARRIVAL_MS,
            requiresAdjacency: false,
            arrivalSoundPending: false,
            createdAt: arrivingFrom.now,
        });
    }
    return bot;
}

function chooseSafeLaunchBearing(
    planetX: number,
    planetY: number,
    ships: ConquestShipsRows,
    factionGovt: number,
    isFfa: boolean,
    gameData: GameDataInterface,
): { bearing: number; maxHostileRatingNearPlanet: number } {
    let threatSumX = 0;
    let threatSumY = 0;
    let maxHostileRatingNearPlanet = 0;
    const radiusSq = CONQUEST_PLANET_DANGER_RADIUS * CONQUEST_PLANET_DANGER_RADIUS;

    for (let i = 0; i < ships.length; i++) {
        const row = ships[i]!;
        if (row[6] || row[10] || row[11]) continue; // disabled/dying
        const otherBot = row[7];
        const otherGovt = otherBot?.factionGovt ?? row[4]?.id;
        const isHostile = isFfa
            || (otherGovt !== undefined && otherGovt !== factionGovt);
        if (!isHostile) continue;
        const mov = row[1];
        const dx = wrappedDelta(planetX, mov.position.x);
        const dy = wrappedDelta(planetY, mov.position.y);
        const dSq = dx * dx + dy * dy;
        if (dSq > radiusSq) continue;
        const profile = evaluateShipCombatProfile({
            shipId: row[2]?.id,
            botTier: otherBot?.tier,
            shipData: row[16],
            shield: row[14],
            armor: row[15],
            weapons: row[17],
            outfits: row[18],
            ownedOutfits: otherBot?.ownedOutfits,
            movementPhysics: row[19],
            gameData,
        });
        if (profile.combatRating > maxHostileRatingNearPlanet) {
            maxHostileRatingNearPlanet = profile.combatRating;
        }
        const dist = Math.max(1, Math.sqrt(dSq));
        const weight = profile.combatRating / dist;
        threatSumX += (dx / dist) * weight;
        threatSumY += (dy / dist) * weight;
    }

    if (threatSumX * threatSumX + threatSumY * threatSumY > 1e-6) {
        // Launch directly opposite the weighted hostile direction!
        return {
            bearing: Math.atan2(-threatSumX, threatSumY),
            maxHostileRatingNearPlanet,
        };
    }
    return {
        bearing: Math.random() * 2 * Math.PI,
        maxHostileRatingNearPlanet,
    };
}

export interface ConquestBotSpawningParams {
    gameData: GameDataInterface;
    systemId: string;
    time: Time;
    entities: EntityMap;
    budget: EntityBudget;
    players: ConquestPlayersRows;
    bots: ConquestBotsRows;
    ships: ConquestShipsRows;
    runtime: ConquestRuntimeState;
    matchControllerResource: ConquestMatchController | undefined;
    transferQueue: ConquestBotTransferQueue | undefined;
    matchStartedAt: number;
    matchElapsedMs: number;
    systemPlanets: ConquestSystemPlanet[];
    telemetry?: ConquestTelemetryHook;
    veinReserves?: PlanetaryVeinReserveState;
}

export interface ConquestBotSpawningResult {
    sectorOwner: ConquestSectorOwner;
    resetPurged: boolean;
}

export function stepConquestBotSpawning(params: ConquestBotSpawningParams): ConquestBotSpawningResult {
    const {
        gameData,
        systemId,
        time,
        entities,
        budget,
        players,
        bots,
        ships,
        runtime,
        matchControllerResource,
        transferQueue,
        systemPlanets,
        telemetry,
        veinReserves,
    } = params;

    const matchController = resolveConquestMatchController(matchControllerResource);
    const ruleset = matchController.getRuleset();
    const currentGeneration = matchController.getMatchGeneration();
    const currentBotResetGeneration = matchController.getBotResetGeneration();
    const isFfa = isFfaRuleset(ruleset);
    const isMega = ruleset === 'ffa_mega';

    // 0a. Match or bot-reset sync: when the match controller advances to a new
    // match generation or admin bot-reset generation, cleanly purge stale bots
    // across all 3 live rooms so the fresh roster relaunches cleanly from planets.
    const matchResetDetected = runtime.lastMatchGeneration !== undefined
        && runtime.lastMatchGeneration !== currentGeneration;
    const botResetDetected = runtime.lastBotResetGeneration !== undefined
        && runtime.lastBotResetGeneration !== currentBotResetGeneration;
    if (matchResetDetected || botResetDetected) {
        for (const [entUuid, ent] of [...entities]) {
            if (ent.components.has(ConquestBotComponent)) {
                entities.delete(entUuid);
            }
        }
        runtime.lastEnemySeenByBot.clear();
        runtime.botHarvestAccumMsByBot.clear();
        runtime.friendlyFireByPair.clear();
        runtime.shipCombatRatingByUuid.clear();
        runtime.shipRatingsUpdatedAt = undefined;
        drainConquestBotTransfers(systemId, transferQueue);
        runtime.lastMatchGeneration = currentGeneration;
        runtime.lastBotResetGeneration = currentBotResetGeneration;
        if (matchResetDetected) {
            runtime.matchStartedAt = time.time;
            veinReserves?.clear();
        }
        return {
            sectorOwner: matchController.getSectorOwner(systemId),
            resetPurged: true,
        };
    }
    runtime.lastMatchGeneration = currentGeneration;
    runtime.lastBotResetGeneration = currentBotResetGeneration;

    // 0b. Purge any retail ambient NPCs (traders, shuttles, cargo drones)
    // that spawned before the Arena player's state arrived (preserve Alien Guardians).
    for (const [
        shipUuid,
        ,
        ,
        multiplayer,
        ,
        playerState,
        ,
        conquestBot,
        ownerComp,
        escortComp,
    ] of ships) {
        if (
            multiplayer.owner === 'server'
            && !playerState
            && !conquestBot
            && !ownerComp
            && !escortComp
            && !entities.get(shipUuid)?.components.has(AlienGuardianComponent)
        ) {
            entities.delete(shipUuid);
        }
    }

    const sectorOwner = matchController.getSectorOwner(systemId);

    // 1. Materialize any persistent Arena bots that physically hyperjumped
    // into this system from an adjacent corridor system!
    const incomingTransfers = drainConquestBotTransfers(systemId, transferQueue);
    if (incomingTransfers.length > 0) {
        const usedCallsigns = new Set<string>();
        for (let i = 0; i < bots.length; i++) {
            usedCallsigns.add(bots[i]![1].callsign);
        }
        const MAX_TRANSFER_SPAWN_RETRIES = 5;
        const retryOrKill = (transfer: typeof incomingTransfers[number]): void => {
            const nextRetries = (transfer.retries ?? 0) + 1;
            if (nextRetries <= MAX_TRANSFER_SPAWN_RETRIES) {
                enqueueConquestBotTransfer({
                    ...transfer,
                    retries: nextRetries,
                }, transferQueue);
            } else {
                matchController.markBotDied(transfer.botState.botId, time.time);
            }
        };

        for (const transfer of incomingTransfers) {
            if (
                (transfer.matchGeneration !== undefined
                    && transfer.matchGeneration !== currentGeneration)
                || (transfer.botResetGeneration !== undefined
                    && transfer.botResetGeneration !== currentBotResetGeneration)
            ) {
                continue;
            }
            const sourcePos = CONQUEST_SYSTEM_POSITIONS[transfer.from] ?? [-65, 0];
            const destPos = CONQUEST_SYSTEM_POSITIONS[systemId] ?? [65, 0];
            const arrival = calculateJumpArrival(
                sourcePos,
                destPos,
                JUMP_ARRIVAL_RADIUS,
                320 * JUMP_ARRIVAL_SPEED_MULTIPLIER,
                new Position(
                    transfer.departurePosition[0],
                    transfer.departurePosition[1],
                ),
            );
            try {
                const callsign = usedCallsigns.has(transfer.botState.callsign)
                    ? pickUniqueConquestCallsign(transfer.botState.factionGovt, usedCallsigns)
                    : transfer.botState.callsign;
                const archetype = transfer.botState.archetype ?? pickConquestArchetype(callsign);
                const personality = transfer.botState.personality
                    ?? pickConquestPersonality(transfer.botState.botId ?? callsign, archetype);
                // Preserve the bot's intended arrival mode across hyperspace!
                const preservedMode = transfer.botState.mode === 'jump_escape'
                    ? 'gather'
                    : transfer.botState.mode;
                const state: ConquestBotState = {
                    ...transfer.botState,
                    callsign,
                    archetype,
                    personality,
                    mode: preservedMode,
                    lastModeSwitchAt: time.time,
                };
                usedCallsigns.add(state.callsign);
                state.aiModel = resolveBotAiModel(undefined, state.botId, ruleset);
                const bot = spawnConquestBotEntity(
                    gameData,
                    budget,
                    state,
                    arrival.position,
                    arrival.rotation,
                    arrival.velocity,
                    { from: transfer.from, to: systemId, now: time.time },
                );
                if (bot) {
                    const entityId = uuid();
                    entities.set(entityId, bot);
                    matchController.markBotArrived(
                        state.botId,
                        systemId,
                        entityId,
                        state.tier,
                        state.gatheredCredits,
                        state.ownedOutfits,
                    );
                    telemetry?.onJumpArrived?.(
                        transfer.from,
                        systemId,
                        state.botId ?? entityId,
                        state.mode,
                    );
                    // Notify players in the system when a hostile warship jumps in
                    const fromLabel = CONQUEST_SYSTEM_LABELS[transfer.from] ?? 'Frontier';
                    const factionLabel = state.factionGovt === AURORAN_GOVT ? 'Auroran' : 'Federation';
                    for (const [playerUuid, pState] of players) {
                        if (!isArenaMode(pState)) {
                            continue;
                        }
                        if (isFfa) {
                            entities.get(playerUuid)?.components.set(BoardingNoticeComponent, {
                                text: `ALERT: Incoming contender ${callsign} [T${state.tier + 1}] jumping in from ${fromLabel}!`,
                            });
                            continue;
                        }
                        const playerIsAuroran = pState.conquestFaction === 'auroran';
                        const isHostileArrival = playerIsAuroran
                            ? state.factionGovt !== AURORAN_GOVT
                            : state.factionGovt === AURORAN_GOVT;
                        if (isHostileArrival) {
                            entities.get(playerUuid)?.components.set(BoardingNoticeComponent, {
                                text: `ALERT: Incoming ${factionLabel} pilot ${callsign} jumping in from ${fromLabel}!`,
                            });
                        }
                    }
                } else {
                    retryOrKill(transfer);
                }
            } catch {
                retryOrKill(transfer);
            }
        }
    }

    // 2. Advance gradual landed repairs (LANDED_REPAIR_RATE_PER_SEC = 0.25/s)
    // and relaunch docked roster bots once elapsed dwell & repair complete
    // (or when the RL Dock-Wait policy chooses to undock in ffa_mega!).
    const dtSeconds = time.delta_s > 0 ? Math.min(1, time.delta_s) : 0.016;
    const readyToUndock = matchController.stepDockedBotRepairs(
        systemId,
        dtSeconds,
        isMega
            ? (rosterBot) => {
                const docked = rosterBot.docked;
                if (!docked) return false;
                const unifiedWeights = getUnifiedBrainWeightsForBot(undefined, rosterBot.botId, ruleset);
                if (!unifiedWeights && !shouldUseRlMacro(undefined, rosterBot.botId, ruleset)) {
                    return docked.shieldRatio >= 0.98 && docked.armorRatio >= 0.98;
                }
                // Hard upper bound so no docked RL bot ever camps indefinitely
                if (docked.dockedElapsedMs >= 18_000) {
                    return true;
                }
                const nextShip = resolveBotShipData(
                    gameData,
                    rosterBot.factionGovt,
                    docked.botState.tier,
                    rosterBot.archetype,
                    docked.botState.shipId ?? rosterBot.shipId,
                );
                const selfProfile = evaluateShipCombatProfile({
                    shipId: nextShip?.id,
                    botTier: docked.botState.tier,
                    shipData: nextShip,
                    ownedOutfits: docked.botState.ownedOutfits,
                    gameData,
                });
                const px = docked.planetPos[0];
                const py = docked.planetPos[1];
                let maxHostileRating = 0;
                let nearestDist = 1_400;
                let nearbyCount = 0;
                let hostileMovingAway = 0;
                for (let sIdx = 0; sIdx < ships.length; sIdx++) {
                    const row = ships[sIdx]!;
                    if (row[6] || row[10] || row[11]) continue;
                    const mov = row[1];
                    const dx = wrappedDelta(px, mov.position.x);
                    const dy = wrappedDelta(py, mov.position.y);
                    const d = Math.hypot(dx, dy);
                    if (d > 1_400) continue;
                    const oBot = row[7];
                    const oProf = evaluateShipCombatProfile({
                        shipId: row[2]?.id,
                        botTier: oBot?.tier,
                        shipData: row[16],
                        shield: row[14],
                        armor: row[15],
                        weapons: row[17],
                        outfits: row[18],
                        ownedOutfits: oBot?.ownedOutfits,
                        movementPhysics: row[19],
                        gameData,
                    });
                    if (oProf.combatRating > maxHostileRating) maxHostileRating = oProf.combatRating;
                    if (d <= 850) nearbyCount++;
                    if (d < nearestDist) {
                        nearestDist = d;
                        const radVel = d > 1 ? (mov.velocity.x * dx + mov.velocity.y * dy) / d : 0;
                        hostileMovingAway = radVel > 20 ? 1 : 0;
                    }
                }
                const shR = Math.max(0, Math.min(1, docked.shieldRatio));
                const arR = Math.max(0, Math.min(1, docked.armorRatio));
                SCRATCH_DOCK_OBS[0] = shR;
                SCRATCH_DOCK_OBS[1] = arR;
                SCRATCH_DOCK_OBS[2] = Math.min(shR, arR);
                SCRATCH_DOCK_OBS[3] = Math.min(1, docked.dockedElapsedMs / 15_000);
                SCRATCH_DOCK_OBS[4] = maxHostileRating > 0
                    ? Math.max(-1, Math.min(1, Math.log2(maxHostileRating / Math.max(1, selfProfile.combatRating)) * 0.5))
                    : -1;
                SCRATCH_DOCK_OBS[5] = Math.min(1, nearestDist / 1_400);
                SCRATCH_DOCK_OBS[6] = Math.min(1, nearbyCount / 4);
                SCRATCH_DOCK_OBS[7] = hostileMovingAway;
                SCRATCH_DOCK_OBS[8] = Math.min(1, docked.botState.tier / 7);
                SCRATCH_DOCK_OBS[9] = docked.startHealthRatio < 0.72 ? 1 : 0;
                if (SCRATCH_DOCK_OBS.length >= 12) {
                    SCRATCH_DOCK_OBS[10] = hostileMovingAway > 0.5 ? -0.5 : (maxHostileRating > 0 ? 0.5 : 0);
                    SCRATCH_DOCK_OBS[11] = Math.max(0, Math.min(1, 1 - (time.time % 180_000) / 180_000));
                }
                if (unifiedWeights) {
                    const uCache = getOrCreateUnifiedBotCache(rosterBot.botId);
                    const uProb = evalUnifiedDockUndock(SCRATCH_DOCK_OBS, uCache.gruHidden, unifiedWeights);
                    const hook = getUnifiedBrainHook();
                    if (hook?.onDockDecision) {
                        return hook.onDockDecision(rosterBot.botId, uCache.gruHidden, SCRATCH_DOCK_OBS, uProb);
                    }
                    return uProb >= 0.5;
                }
                const prob = evalDockUndockPolicy(
                    SCRATCH_DOCK_OBS,
                    getMacroWeightsForBot(undefined, rosterBot.botId, ruleset),
                    rosterBot.botId,
                );
                return prob >= 0.5;
            }
            : undefined,
    );
    for (let i = 0; i < readyToUndock.length; i++) {
        const rosterBot = readyToUndock[i]!;
        const docked = rosterBot.docked;
        if (!docked) continue;

        const { bearing, maxHostileRatingNearPlanet } = chooseSafeLaunchBearing(
            docked.planetPos[0],
            docked.planetPos[1],
            ships,
            rosterBot.factionGovt,
            isFfa,
            gameData,
        );
        const launchOffset = Math.max(24, docked.planetRadius * 0.45);
        const launchPos = new Position(
            docked.planetPos[0] + Math.sin(bearing) * launchOffset,
            docked.planetPos[1] - Math.cos(bearing) * launchOffset,
        );
        const launchRotation = new Angle(bearing);
        const launchVelocity = new Vector(
            Math.sin(bearing) * 65,
            -Math.cos(bearing) * 65,
        );

        const nextShipData = resolveBotShipData(
            gameData,
            rosterBot.factionGovt,
            docked.botState.tier,
            rosterBot.archetype,
            docked.botState.shipId ?? rosterBot.shipId,
        );
        const selfProfile = evaluateShipCombatProfile({
            shipId: nextShipData?.id,
            botTier: docked.botState.tier,
            shipData: nextShipData,
            ownedOutfits: docked.botState.ownedOutfits,
            gameData,
        });
        // Match the flee threshold (1.20x) so equal-tier peers don't panic-jump on every undock.
        const planetHot = maxHostileRatingNearPlanet > selfProfile.combatRating * 1.20;
        const links = conquestLinksFor(systemId, ruleset);
        const hasOtherSafePlanet = systemPlanets.some(p => p.canLand && p.id !== docked.planetId);
        const shouldEscapeJump = Boolean(
            (docked.escapeAfterUndock || planetHot)
            && links.length > 0
            && (docked.preferredJumpSystem || planetHot || !hasOtherSafePlanet),
        );

        const launchState: ConquestBotState = {
            ...docked.botState,
            mode: shouldEscapeJump ? 'jump_escape' : docked.nextMode,
            lastModeSwitchAt: time.time,
            upgradePending: false,
        };
        delete launchState.repairingUntil;

        const preservedMemory = cloneActiveBotPilotMemory(docked.memoryByPilotKey, time.time);
        const launchBrain: ConquestBotBrain = {
            avoidPlanetId: docked.planetId,
            avoidPlanetUntil: time.time + 22_000,
            // Post-undock cooldown so a freshly launched bot flies out
            // instead of immediately sinking back into the same landing pad.
            landingRetryAfter: time.time + (docked.postUndockCooldownMs ?? 10_000),
            ...(preservedMemory ? { memoryByPilotKey: preservedMemory } : {}),
        };
        if (shouldEscapeJump) {
            const dest = docked.preferredJumpSystem
                ?? links[Math.abs(rosterBot.botId.charCodeAt(rosterBot.botId.length - 1)) % links.length];
            launchBrain.jumpDestination = dest;
            launchBrain.jumpArrivalMode = (launchState.carriedCargo?.length ?? 0) > 0
                ? 'haul'
                : 'gather';
        }

        try {
            const bot = spawnConquestBotEntity(
                gameData,
                budget,
                launchState,
                launchPos,
                launchRotation,
                launchVelocity,
                undefined,
                { shieldRatio: docked.shieldRatio, armorRatio: docked.armorRatio },
                launchBrain,
            );
            if (bot) {
                bot.components.set(LandingStateComponent, {
                    phase: 'ascending' as const,
                    planetId: docked.planetId,
                    planetUuid: `planet ${docked.planetId}`,
                    planetX: docked.planetPos[0],
                    planetY: docked.planetPos[1],
                    startX: docked.planetPos[0],
                    startY: docked.planetPos[1],
                    startedAt: time.time,
                    elapsedMs: 0,
                    durationMs: LANDING_ASCENT_DURATION_MS,
                });
                const entityId = uuid();
                entities.set(entityId, bot);
                matchController.markBotSpawned(
                    rosterBot.botId,
                    systemId,
                    entityId,
                    nextShipData?.id,
                );
                telemetry?.onBotUndocked?.(
                    systemId,
                    rosterBot.botId,
                    docked.planetId,
                    docked.dockedElapsedMs,
                    docked.startHealthRatio,
                    (docked.shieldRatio + docked.armorRatio) * 0.5,
                    launchState.mode === 'jump_escape',
                    time.time,
                    docked.hullUpgraded,
                );
            }
        } catch {
            // Keep docked until next tick if entity budget is momentarily full
        }
    }

    // 3. Self-heal roster entries whose entity vanished from THIS system without DeathEvent,
    // and advance clock-skew-immune transfer timeout timers strictly for bots heading to `systemId`.
    // Docked bots (`rosterBot.docked`) are legitimately off-map repairing on a planet!
    matchController.stepTransferTimeouts(systemId, dtSeconds, time.time);
    for (const rosterBot of matchController.rosterValues()) {
        if (rosterBot.docked || rosterBot.currentSystem !== systemId) {
            continue;
        }
        if (
            rosterBot.spawnedInWorld
            && rosterBot.entityUuid
            && !entities.has(rosterBot.entityUuid)
        ) {
            matchController.markBotDied(rosterBot.botId, time.time);
        }
    }

    // 4. Persistent Lobby-Roster Resume & Home-Planet Launch (Zero random mid-space pop-ups!):
    // Step timers for both hibernated/restored bots (`pendingResume`) in ANY Arena
    // system and freshly respawning dead bots in their home system.
    matchController.stepRosterRespawns(systemId, dtSeconds);

    const planetCamperThreat = isMega
        ? computePlanetCamperThreatMap(systemPlanets, ships)
        : undefined;

    const launchPlanetMetaFor = (
        indexSeed: number,
        factionGovt?: number,
        botId?: string,
    ): ConquestSystemPlanet =>
        selectBotLaunchPlanet(systemPlanets, {
            isFfa,
            isMega,
            indexSeed,
            factionGovt,
            botId,
            planetCamperThreat,
        });

    const computePlanetLaunchPose = (
        planetMeta: ConquestSystemPlanet,
        indexSeed: number,
        factionGovt?: number,
    ) => {
        const launchPlanet = planetMeta.position;
        let launchBearing = isFfa
            ? ((indexSeed * (2 * Math.PI / 6)) + (Math.random() - 0.5) * 0.45 + 2 * Math.PI) % (2 * Math.PI)
            : Math.random() * 2 * Math.PI;
        if (isFfa && factionGovt !== undefined) {
            const safe = chooseSafeLaunchBearing(
                launchPlanet.x,
                launchPlanet.y,
                ships,
                factionGovt,
                isFfa,
                gameData,
            );
            if (safe.maxHostileRatingNearPlanet > 0) {
                launchBearing = safe.bearing;
            }
        }
        const spawnRadius = isFfa ? (180 + Math.random() * 140) : 0;
        const pos = new Position(
            launchPlanet.x + Math.sin(launchBearing) * spawnRadius,
            launchPlanet.y - Math.cos(launchBearing) * spawnRadius,
        );
        const launchRotation = new Angle(launchBearing);
        const launchVelocity = new Vector(
            Math.sin(launchBearing) * 45,
            -Math.cos(launchBearing) * 45,
        );
        return { launchPlanet, pos, launchRotation, launchVelocity };
    };

    // 4a. Resume hibernated / disk-restored bots with their persisted tier,
    // hull, credits, outfits, and carried cargo!
    const resumedBot = matchController.claimDueResumeLaunch(systemId, time.time);
    if (resumedBot) {
        const launchPlanetMeta = launchPlanetMetaFor(bots.length, resumedBot.factionGovt, resumedBot.botId);
        const { launchPlanet, pos, launchRotation, launchVelocity } =
            computePlanetLaunchPose(launchPlanetMeta, bots.length, resumedBot.factionGovt);
        try {
            const carriedCargo = resumedBot.carriedCargo?.map(c => ({ ...c }));
            const resumedAiModel = resolveBotAiModel(undefined, resumedBot.botId, ruleset);
            resumedBot.aiModel = resumedAiModel;
            const bot = spawnConquestBotEntity(
                gameData,
                budget,
                {
                    botId: resumedBot.botId,
                    callsign: resumedBot.callsign,
                    archetype: resumedBot.archetype,
                    personality: resumedBot.personality,
                    aiModel: resumedAiModel,
                    mode: (carriedCargo && carriedCargo.length > 0) ? 'haul' : 'gather',
                    factionGovt: resumedBot.factionGovt,
                    homeSystem: resumedBot.homeSystem,
                    tier: resumedBot.tier,
                    gatheredCredits: resumedBot.gatheredCredits,
                    ...(resumedBot.shipId ? { shipId: resumedBot.shipId } : {}),
                    ...(resumedBot.ownedOutfits
                        ? { ownedOutfits: { ...resumedBot.ownedOutfits } }
                        : {}),
                    ...(resumedBot.soldStockOutfits
                        ? { soldStockOutfits: { ...resumedBot.soldStockOutfits } }
                        : {}),
                    ...(resumedBot.ammoOverrides
                        ? { ammoOverrides: { ...resumedBot.ammoOverrides } }
                        : {}),
                    ...(carriedCargo && carriedCargo.length > 0 ? { carriedCargo } : {}),
                    lastModeSwitchAt: time.time,
                    upgradePending: false,
                },
                pos,
                launchRotation,
                launchVelocity,
            );
            if (bot) {
                bot.components.set(LandingStateComponent, {
                    phase: 'ascending' as const,
                    planetId: launchPlanetMeta.id,
                    planetUuid: launchPlanetMeta.uuid ?? `planet ${launchPlanetMeta.id}`,
                    planetX: launchPlanet.x,
                    planetY: launchPlanet.y,
                    startX: pos.x,
                    startY: pos.y,
                    startedAt: time.time,
                    elapsedMs: 0,
                    durationMs: LANDING_ASCENT_DURATION_MS,
                });
                const entityId = uuid();
                entities.set(entityId, bot);
                matchController.markBotSpawned(
                    resumedBot.botId,
                    systemId,
                    entityId,
                    bot.components.get(ShipComponent)?.id,
                );
            } else {
                resumedBot.alive = false;
                resumedBot.spawnedInWorld = false;
                resumedBot.pendingResume = true;
            }
        } catch {
            resumedBot.alive = false;
            resumedBot.spawnedInWorld = false;
            resumedBot.pendingResume = true;
        }
    }

    // 4b. Fresh Tier-0 launch from home planet for dead/new bots.
    const isLaunchSystem = isFfa
        ? isConquestPocketSystem(systemId)
        : (systemId === CONQUEST_SOL_SYSTEM || systemId === CONQUEST_AURORA_SYSTEM);
    if (isLaunchSystem && !resumedBot) {
        const dueBot = matchController.claimDueHomeLaunch(systemId, time.time);
        if (dueBot) {
            const launchPlanetMeta = launchPlanetMetaFor(bots.length, dueBot.factionGovt, dueBot.botId);
            const { launchPlanet, pos, launchRotation, launchVelocity } =
                computePlanetLaunchPose(launchPlanetMeta, bots.length, dueBot.factionGovt);
            try {
                const dueAiModel = resolveBotAiModel(undefined, dueBot.botId, ruleset);
                dueBot.aiModel = dueAiModel;
                resetUnifiedBotCache(dueBot.botId);
                const bot = spawnConquestBotEntity(
                    gameData,
                    budget,
                    {
                        botId: dueBot.botId,
                        callsign: dueBot.callsign,
                        archetype: dueBot.archetype,
                        personality: dueBot.personality,
                        aiModel: dueAiModel,
                        mode: 'gather',
                        factionGovt: dueBot.factionGovt,
                        homeSystem: dueBot.homeSystem,
                        tier: dueBot.tier,
                        gatheredCredits: dueBot.gatheredCredits,
                        ...(dueBot.shipId ? { shipId: dueBot.shipId } : {}),
                        ...(dueBot.ownedOutfits
                            ? { ownedOutfits: { ...dueBot.ownedOutfits } }
                            : {}),
                        ...(dueBot.soldStockOutfits
                            ? { soldStockOutfits: { ...dueBot.soldStockOutfits } }
                            : {}),
                        ...(dueBot.ammoOverrides
                            ? { ammoOverrides: { ...dueBot.ammoOverrides } }
                            : {}),
                        lastModeSwitchAt: time.time,
                        upgradePending: false,
                    },
                    pos,
                    launchRotation,
                    launchVelocity,
                );
                if (bot) {
                    bot.components.set(LandingStateComponent, {
                        phase: 'ascending' as const,
                        planetId: launchPlanetMeta.id,
                        planetUuid: launchPlanetMeta.uuid ?? `planet ${launchPlanetMeta.id}`,
                        planetX: launchPlanet.x,
                        planetY: launchPlanet.y,
                        startX: pos.x,
                        startY: pos.y,
                        startedAt: time.time,
                        elapsedMs: 0,
                        durationMs: LANDING_ASCENT_DURATION_MS,
                    });
                    const entityId = uuid();
                    entities.set(entityId, bot);
                    matchController.markBotSpawned(
                        dueBot.botId,
                        systemId,
                        entityId,
                        bot.components.get(ShipComponent)?.id,
                    );
                } else {
                    // Revert claim so the bot can launch once ship assets finish warming
                    dueBot.alive = false;
                    dueBot.spawnedInWorld = false;
                }
            } catch {
                dueBot.alive = false;
                dueBot.spawnedInWorld = false;
            }
        }
    }

    return { sectorOwner, resetPurged: false };
}
