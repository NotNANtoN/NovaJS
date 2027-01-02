import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Entity } from 'nova_ecs/entity';
import { EntityMap } from 'nova_ecs/entity_map';
import {
    MovementPhysics,
    MovementState,
    MovementStateComponent,
} from 'nova_ecs/plugins/movement_plugin';
import { Time } from 'nova_ecs/plugins/time_plugin';
import { GameDataInterface } from 'novadatainterface/GameDataInterface';
import { ShipData } from 'novadatainterface/ShipData';
import { v4 as uuid } from 'uuid';
import { bareResourceId, sameResourceId } from '../../common/resource_id';
import {
    addAllySeparationHazard,
    addExplosionHazard,
    addHeadingInterest,
    addHostileThreatHazard,
    addProjectileHazard,
    clearContextRings,
    headingFromVector,
    NAV_CONTEXT_STEERING_SCRATCH,
    resolveContextSteering,
} from '../ai_steering';
import {
    ARENA_PORT_DEFENSE_ORBIT_RADIUS,
    ArenaProtectionComponent,
    ArenaProtectionStatus,
    isPlanetHostileToStatus,
} from '../arena_protection_component';
import { computeShipPickupRadius } from '../asteroid_plugin';
import {
    ConquestCargoRarity,
    conquestCargoRarity,
    conquestCargoUnitPrice,
    conquestStationBonusPercent,
    evaluateConquestLandingAutoSell,
    evaluatePlanetaryCargoProvenance,
    planetaryHarvestYieldForPlanet,
} from '../conquest_cargo';
import {
    CONQUEST_BASE_MAGNET_RADIUS,
    CONQUEST_BOT_MEMORY_REENGAGE_RADIUS,
    CONQUEST_BOT_RAID_IDLE_MS,
    CONQUEST_ORE_ABANDON_COOLDOWN_MS,
    CONQUEST_ORE_CHASE_TIMEOUT_MS,
    CONQUEST_ORE_HOSTILE_GUARD_RADIUS,
    CONQUEST_ORE_SCATTER_DELAY_MS,
    CONQUEST_REPAIR_DWELL_MS,
    ConquestBotBrain,
    ConquestBotBrainComponent,
    ConquestBotCargoEntry,
    ConquestBotComponent,
    ConquestBotMode,
    ConquestBotPersonality,
    ConquestBotState,
    ConquestSectorOwner,
    cloneActiveBotPilotMemory,
    computeConquestTractorStats,
    computeRecentIncomingDps,
    conquestFactionFromGovt,
    conquestLinksFor,
    conquestNextHopToward,
    conquestRaidDestination,
    estimateHullCombatTier,
    evaluateShipCombatPower,
    evaluateShipCombatProfile,
    getOrCreateConquestBotBrain,
    hullTiersForBot,
    isBotRogue,
    isConquestMode,
    oppositeConquestSystem,
    pickConquestArchetype,
    pickConquestPersonality,
    playerConquestFaction,
    shouldBotRetreat,
} from '../conquest_config';
import {
    CONQUEST_SECTOR_CAPTURE_RADIUS,
    ConquestDockedBotState,
    ConquestMatchController,
    ConquestRuleset,
    isFfaRuleset,
} from '../conquest_match';
import { getMegaHubSpec } from '../mega_system_hubs';
import {
    MEGA_BOT_ROAM_RADIUS,
    MEGA_SAFE_RADIUS,
    MEGA_STAR_KEEPOUT_RADIUS,
    resolveMegaAnyStellarPosition,
} from '../mega_system_layout';
import {
    DisabledComponent,
    LastAttackerComponent,
    PlayerDeathComponent,
} from '../death_plugin';
import { DestructionStartedComponent } from '../destruction_state';
import { approachTarget } from '../flight_controller';
import { ArmorComponent, LANDED_REPAIR_RATE_PER_SEC, ShieldComponent } from '../health_plugin';
import {
    CONQUEST_JUMP_MIN_DISTANCE,
    distanceFromSystemOrigin,
    JumpStateComponent,
} from '../jump_plugin';
import {
    calculateLeadAimAngle,
    getEffectiveWeaponRange,
    getPrimaryForwardWeapon,
} from '../npc_fighter_ai';
import { ProvocationState } from '../npc_hostility';
import { OutfitsState } from '../outfit_plugin';
import {
    HARVEST_MAX_SPEED,
    HarvestBeamStateComponent,
    harvestIntervalMs,
    planetaryHarvestMaxRange,
    PlanetaryVeinReserveState,
} from '../planetary_harvest_plugin';
import {
    BOT_LANDING_DESCENT_DURATION_MS,
    LandingStateComponent,
} from '../planet_plugin';
import {
    disengageShip,
    initiateShipJump,
    setThrustHeading,
    steerTowardPoint,
} from '../ship_actions';
import { TargetComponent } from '../target_component';
import {
    applyConquestBotHullAndOutfitsSync,
    resolveBotShipData,
} from './bot_spawning';
import {
    getMacroWeightsForBot,
    getUnifiedBrainWeightsForBot,
    resolveBotAiModel,
    shouldUseRlMacro,
    shouldUseRlMiner,
} from './rl_bot_config';
import {
    buyBotUpgradesAtMegaHubHeuristic,
    buyBotUpgradesWithNeuralShopper,
    buyBotUpgradesWithUnifiedShopper,
    estimateNextMegaHubShipNetCost,
    stepRlMacroDecision,
    stepRlMinerControl,
    stepUnifiedBrainControl,
    syncBotLiveAmmoOnDock,
} from './rl_tactical_bridge';
import {
    computeBotTotalNetWorth,
    getUnifiedTeacherRecorder,
    packUnifiedFfaObservation,
    UnifiedTickFlatArrays,
} from './unified_ffa_brain';
import {
    CONQUEST_TACTICAL_REASSESS_MS,
    ConquestAsteroidsRows,
    ConquestBotsRows,
    ConquestOresRows,
    ConquestProjectilesRows,
    ConquestRuntimeState,
    ConquestShipsRows,
    ConquestSystemPlanet,
    ConquestTelemetryHook,
    conquestJumpAngle,
    ORIGIN_POSITION,
    StablePilotStoreLookup,
    upgradeCostForTier,
    wrappedAngleBetween,
    wrappedDelta,
    wrappedDistSq,
} from './runtime';
import {
    assessLocalForceBalanceInto,
    BotTacticalCache,
    botTacticalCache,
    buildFfaPlanetDangerTable,
    buildTacticalEngagementMaps,
    buildTacticalShipSummaries,
    dyingShipHazardsScratch,
    fillFfaPlanetDangerMap,
    tacticalShipScratch,
    electNewSquadLeader,
    rallySquadRetreat as rallySquadRetreatHelper,
    switchBotMode as switchBotModeHelper,
} from './tactical_assess';

const PROJECTILE_DODGE_CULL_DIST_SQ = 750 * 750;
const REPAIR_COMBAT_COOLDOWN_MS = 3_000;
const BOT_ESCAPE_JUMP_DISTANCE = CONQUEST_JUMP_MIN_DISTANCE + 70; // 420u
const BOT_RAID_JUMP_DISTANCE = CONQUEST_JUMP_MIN_DISTANCE + 170;  // 520u

const asteroidClaimsScratch = new Map<string, number>();
const planetByBareIdScratch = new Map<string, ConquestSystemPlanet>();

const OUTFIT_SHOPPING_PRIORITY: Readonly<Record<ConquestBotPersonality, readonly string[]>> = {
    upgrader: [
        'conquest:mining_tractor',
        'conquest:seismic_drill',
        'conquest:shield_overcharger',
        'conquest:hull_nanites',
        'conquest:hyperthrusters',
    ],
    curious: [
        'conquest:mining_tractor',
        'conquest:hyperthrusters',
        'conquest:seismic_drill',
        'conquest:shield_overcharger',
        'conquest:hull_nanites',
    ],
    raider: [
        'conquest:hyperthrusters',
        'conquest:shield_overcharger',
        'conquest:mining_tractor',
        'conquest:hull_nanites',
        'conquest:seismic_drill',
    ],
    guardian: [
        'conquest:shield_overcharger',
        'conquest:hull_nanites',
        'conquest:mining_tractor',
        'conquest:seismic_drill',
        'conquest:hyperthrusters',
    ],
    opportunist: [
        'conquest:hyperthrusters',
        'conquest:mining_tractor',
        'conquest:shield_overcharger',
        'conquest:hull_nanites',
        'conquest:seismic_drill',
    ],
};

function botCargoCapacity(shipData: ShipData | undefined, tier: number): number {
    return Math.max(12, shipData?.cargoCapacity ?? (20 + tier * 8));
}

function totalCarriedCargoTons(botState: ConquestBotState): number {
    const cargo = botState.carriedCargo;
    if (!cargo || cargo.length === 0) return 0;
    let total = 0;
    for (let i = 0; i < cargo.length; i++) {
        total += Math.max(0, Math.floor(cargo[i]!.tons));
    }
    return total;
}

function estimateCarriedCargoValue(botState: ConquestBotState): number {
    const cargo = botState.carriedCargo;
    if (!cargo || cargo.length === 0) return 0;
    let total = 0;
    for (let i = 0; i < cargo.length; i++) {
        const entry = cargo[i]!;
        total += Math.max(0, Math.floor(entry.tons)) * conquestCargoUnitPrice(entry.commodity);
    }
    return total;
}

function hasHighValueCargo(botState: ConquestBotState): boolean {
    const cargo = botState.carriedCargo;
    if (!cargo || cargo.length === 0) return false;
    let rareTons = 0;
    for (let i = 0; i < cargo.length; i++) {
        const entry = cargo[i]!;
        const rarity = conquestCargoRarity(entry.commodity);
        if (rarity === 'jackpot' && entry.tons >= 1) return true;
        if (rarity === 'rare') rareTons += entry.tons;
    }
    return rareTons >= 3;
}

const OPPORTUNISTIC_HIGH_VALUE_ORE_RADIUS = 750;
const ORE_FORWARD_CONE_COS = 0.34; // ~±70° off nose
const ORE_HOSTILE_GUARD_RADIUS_SQ =
    CONQUEST_ORE_HOSTILE_GUARD_RADIUS * CONQUEST_ORE_HOSTILE_GUARD_RADIUS;

export function oreRarityPriorityWeight(
    commodity: string,
    explicitRarity?: ConquestCargoRarity,
): number {
    const rarity = explicitRarity ?? conquestCargoRarity(commodity);
    switch (rarity) {
        case 'jackpot': return 10;
        case 'rare': return 5;
        case 'industrial': return 2;
        default: return 1;
    }
}

/**
 * Pre-extract active hostile ship coordinates once per bot tick so
 * `tractorScoopAndSelectBestOre` does O(1) numeric checks per ore instead of
 * re-evaluating faction/cloak/status tuple logic for every ore x ship pair.
 */
function collectHostileShipPositions(
    ships: ConquestShipsRows | undefined,
    botUuid: string | undefined,
    botFaction: number | undefined,
    isFfa: boolean,
    selfRogue: boolean,
    nowMs: number,
): Array<readonly [number, number]> {
    const out: Array<readonly [number, number]> = [];
    if (!ships || ships.length === 0) {
        return out;
    }
    for (let i = 0; i < ships.length; i++) {
        const row = ships[i]!;
        const otherUuid = row[0];
        const otherFleetOwner = row[8]?.owner ?? row[9]?.ownerUuid;
        if (otherUuid === botUuid || otherFleetOwner === botUuid) continue;
        if (
            row[6] // disabled
            || row[10] // destruction started
            || row[11] // player death
            || row[12]?.phase === 'departing'
            || row[12]?.phase === 'arriving'
            || (row[13]?.cloaked && (row[13].alpha ?? 1) < 0.5)
        ) {
            continue;
        }
        if (isFfa || selfRogue) {
            out.push([row[1].position.x, row[1].position.y]);
            continue;
        }
        const otherBot = row[7];
        const otherPlayer = row[5];
        const otherShip = row[2];
        const otherGovt = otherBot?.factionGovt ?? row[4]?.id;
        const otherRogue = isBotRogue(otherBot, nowMs);
        const isConqPlayer = Boolean(otherPlayer && isConquestMode(otherPlayer));
        const otherPlayerFaction = isConqPlayer
            ? playerConquestFaction(otherPlayer!, otherShip?.id)
            : undefined;
        const isHostile = otherRogue
            || (botFaction !== undefined && otherGovt !== undefined && otherGovt !== botFaction)
            || (botFaction !== undefined && isConqPlayer && otherPlayerFaction !== botFaction);
        if (isHostile) {
            out.push([row[1].position.x, row[1].position.y]);
        }
    }
    return out;
}

function isOreNearAnyHostile(
    oreX: number,
    oreY: number,
    hostilePositions: ReadonlyArray<readonly [number, number]>,
): boolean {
    for (let i = 0; i < hostilePositions.length; i++) {
        const [hx, hy] = hostilePositions[i]!;
        const dx = wrappedDelta(oreX, hx);
        const dy = wrappedDelta(oreY, hy);
        if (dx * dx + dy * dy <= ORE_HOSTILE_GUARD_RADIUS_SQ) {
            return true;
        }
    }
    return false;
}

export function findBestValuableOre(params: {
    ores: ConquestOresRows;
    entities: EntityMap;
    posX: number;
    posY: number;
    selfHeadingRad: number;
    nowMs: number;
    maxRadius: number;
    highValueOnly?: boolean;
    ignoredOreUuid?: string;
    ships?: ConquestShipsRows;
    botUuid?: string;
    botFaction?: number;
    isFfa?: boolean;
    selfRogue?: boolean;
}): { uuid: string; movement: MovementState; rarity: ConquestCargoRarity; score: number; distSq: number } | undefined {
    const {
        ores,
        entities,
        posX,
        posY,
        selfHeadingRad,
        nowMs,
        maxRadius,
        highValueOnly = false,
        ignoredOreUuid,
        ships,
        botUuid,
        botFaction,
        isFfa = false,
        selfRogue = false,
    } = params;
    const maxRadiusSq = maxRadius * maxRadius;
    const fwdX = Math.sin(selfHeadingRad);
    const fwdY = -Math.cos(selfHeadingRad);
    let bestUuid: string | undefined;
    let bestMov: MovementState | undefined;
    let bestRarity: ConquestCargoRarity = 'common';
    let bestScore = -Infinity;
    let bestDistSq = Infinity;
    let hostileCoords: ReadonlyArray<readonly [number, number]> | undefined;

    for (let oIdx = 0; oIdx < ores.length; oIdx++) {
        const [oreUuid, ore, oreMov] = ores[oIdx]!;
        if (oreUuid === ignoredOreUuid || !entities.has(oreUuid)) continue;
        if (Math.floor(ore.tons) < 1) continue;
        if (ore.spawnedAt !== undefined && nowMs - ore.spawnedAt < CONQUEST_ORE_SCATTER_DELAY_MS) {
            continue;
        }
        const rarity = ore.rarity ?? conquestCargoRarity(ore.commodity);
        if (highValueOnly && rarity !== 'rare' && rarity !== 'jackpot') {
            continue;
        }
        const dx = wrappedDelta(posX, oreMov.position.x);
        const dy = wrappedDelta(posY, oreMov.position.y);
        const distSq = dx * dx + dy * dy;
        if (distSq > maxRadiusSq) continue;
        if (hostileCoords === undefined) {
            hostileCoords = collectHostileShipPositions(
                ships,
                botUuid,
                botFaction,
                isFfa,
                selfRogue,
                nowMs,
            );
        }
        if (isOreNearAnyHostile(oreMov.position.x, oreMov.position.y, hostileCoords)) {
            continue;
        }

        const dist = Math.sqrt(distSq);
        const weight = oreRarityPriorityWeight(ore.commodity, rarity);
        const cosFwd = dist > 1e-4 ? (dx * fwdX + dy * fwdY) / dist : 1;
        const forwardMult = cosFwd >= ORE_FORWARD_CONE_COS ? 1.35 : 1.0;
        const score = (weight * forwardMult) / (dist + 90);
        if (score > bestScore) {
            bestScore = score;
            bestUuid = oreUuid;
            bestMov = oreMov;
            bestRarity = rarity;
            bestDistSq = distSq;
        }
    }

    if (!bestUuid || !bestMov) {
        return undefined;
    }
    return { uuid: bestUuid, movement: bestMov, rarity: bestRarity, score: bestScore, distSq: bestDistSq };
}

interface TractorScoopAndSelectOreParams {
    botEntity: Entity;
    botUuid: string;
    botState: ConquestBotState;
    brain: ConquestBotBrain;
    movement: MovementState;
    selfOutfits: OutfitsState | undefined;
    ores: ConquestOresRows;
    ships: ConquestShipsRows;
    entities: EntityMap;
    cargoCap: number;
    carriedTons: number;
    systemId: string;
    botIdForTelemetry: string;
    nowMs: number;
    deltaSec: number;
    isFfa: boolean;
    selfRogue: boolean;
    scanRadius: number;
    highValueOnly: boolean;
    telemetry?: ConquestTelemetryHook;
}

/**
 * Single-pass ore scoop, damped radial tractor pull, and priority-ranked ore
 * selection with precomputed nose forward vector, hostile-guard filtering,
 * and per-ore chase timeout so bots never loop on contested or unreachable chunks.
 */
function tractorScoopAndSelectBestOre(
    params: TractorScoopAndSelectOreParams,
): { uuid: string; movement: MovementState; distSq: number } | undefined {
    const {
        botEntity,
        botUuid,
        botState,
        brain,
        movement,
        selfOutfits,
        ores,
        ships,
        entities,
        cargoCap,
        carriedTons,
        systemId,
        botIdForTelemetry,
        nowMs,
        deltaSec,
        isFfa,
        selfRogue,
        scanRadius,
        highValueOnly,
        telemetry,
    } = params;

    if (carriedTons >= cargoCap || ores.length === 0) {
        delete brain.oreChaseUuid;
        delete brain.oreChaseStartedAt;
        return undefined;
    }

    if (brain.ignoredOreUntil !== undefined && nowMs >= brain.ignoredOreUntil) {
        delete brain.ignoredOreUuid;
        delete brain.ignoredOreUntil;
    }
    const ignoredOreUuid = brain.ignoredOreUuid;

    const posX = movement.position.x;
    const posY = movement.position.y;
    const fwdX = Math.sin(movement.rotation.angle);
    const fwdY = -Math.cos(movement.rotation.angle);
    const tractorCount = Math.max(
        selfOutfits?.get('conquest:mining_tractor')?.count ?? 0,
        botState.ownedOutfits?.['conquest:mining_tractor'] ?? 0,
    );
    const tractorStats = computeConquestTractorStats(tractorCount);
    const pickupRadius = computeShipPickupRadius(botEntity);
    const pickupRadiusSq = pickupRadius * pickupRadius;
    const magnetRadius = Math.max(
        pickupRadius + 20,
        tractorStats.radius,
        CONQUEST_BASE_MAGNET_RADIUS + botState.tier * 12,
    );
    const magnetRadiusSq = magnetRadius * magnetRadius;
    const maxRadiusSq = scanRadius * scanRadius;
    const dtOre = Math.min(0.05, Math.max(0.008, deltaSec || 0.016));
    let cachedHostilePositions: Array<readonly [number, number]> | undefined;

    let currentCarried = carriedTons;
    let scoopedAny = false;
    let bestUuid: string | undefined;
    let bestMov: MovementState | undefined;
    let bestScore = -Infinity;
    let bestDistSq = Infinity;

    for (let oIdx = 0; oIdx < ores.length; oIdx++) {
        const [oreUuid, ore, oreMov] = ores[oIdx]!;
        if (!entities.has(oreUuid)) continue;
        if (Math.floor(ore.tons) < 1) continue;
        if (ore.spawnedAt !== undefined && nowMs - ore.spawnedAt < CONQUEST_ORE_SCATTER_DELAY_MS) {
            continue;
        }
        const toShipX = wrappedDelta(oreMov.position.x, posX);
        const toShipY = wrappedDelta(oreMov.position.y, posY);
        const distSq = toShipX * toShipX + toShipY * toShipY;

        if (distSq <= pickupRadiusSq && currentCarried < cargoCap) {
            const scooped = addBotCargo(
                botState,
                ore.commodity,
                ore.tons,
                cargoCap,
                ore.originPlanetId,
                ore.originSystemId ?? systemId,
            );
            if (scooped > 0) {
                currentCarried += scooped;
                scoopedAny = true;
                telemetry?.onOreScooped?.(
                    systemId,
                    botIdForTelemetry,
                    ore.commodity,
                    scooped,
                );
                if (scooped >= ore.tons) {
                    entities.delete(oreUuid);
                } else {
                    ore.tons -= scooped;
                }
            }
            continue;
        }

        const rarity = ore.rarity ?? conquestCargoRarity(ore.commodity);
        const passesValueFilter = !highValueOnly || rarity === 'rare' || rarity === 'jackpot';

        if (distSq <= magnetRadiusSq && distSq > 1e-4 && passesValueFilter && currentCarried < cargoCap) {
            const dist = Math.sqrt(distSq);
            const dirX = toShipX / dist;
            const dirY = toShipY / dist;
            const span = Math.max(1, magnetRadius - pickupRadius);
            const closeness = 1 - Math.max(0, Math.min(1, (dist - pickupRadius) / span));
            const radialAccel = tractorStats.accel * (1 + closeness * 2.2);
            const relVx = oreMov.velocity.x - movement.velocity.x;
            const relVy = oreMov.velocity.y - movement.velocity.y;
            const radialSpeed = relVx * dirX + relVy * dirY;
            const tangX = relVx - dirX * radialSpeed;
            const tangY = relVy - dirY * radialSpeed;
            const tangDamp = Math.min(0.45, (0.08 + closeness * 0.28) * (dtOre / 0.016));
            const nextRelX = relVx - tangX * tangDamp + dirX * (radialAccel * dtOre);
            const nextRelY = relVy - tangY * tangDamp + dirY * (radialAccel * dtOre);
            const maxRelSpeed = 240;
            const nextRelLen = Math.hypot(nextRelX, nextRelY);
            const scale = nextRelLen > maxRelSpeed ? maxRelSpeed / nextRelLen : 1;
            oreMov.velocity = new Vector(
                movement.velocity.x + nextRelX * scale,
                movement.velocity.y + nextRelY * scale,
            );
        }

        if (
            !passesValueFilter
            || currentCarried >= cargoCap
            || oreUuid === ignoredOreUuid
            || distSq > maxRadiusSq
        ) {
            continue;
        }
        if (cachedHostilePositions === undefined) {
            cachedHostilePositions = collectHostileShipPositions(
                ships,
                botUuid,
                botState.factionGovt,
                isFfa,
                selfRogue,
                nowMs,
            );
        }
        if (isOreNearAnyHostile(oreMov.position.x, oreMov.position.y, cachedHostilePositions)) {
            continue;
        }

        const dist = Math.sqrt(distSq);
        const weight = oreRarityPriorityWeight(ore.commodity, rarity);
        // Vector from ship to ore is (-toShipX, -toShipY)
        const cosFwd = dist > 1e-4 ? ((-toShipX) * fwdX + (-toShipY) * fwdY) / dist : 1;
        const forwardMult = cosFwd >= ORE_FORWARD_CONE_COS ? 1.35 : 1.0;
        const score = (weight * forwardMult) / (dist + 90);
        if (score > bestScore) {
            bestScore = score;
            bestUuid = oreUuid;
            bestMov = oreMov;
            bestDistSq = distSq;
        }
    }

    if (scoopedAny || !bestUuid || !bestMov || currentCarried >= cargoCap) {
        delete brain.oreChaseUuid;
        delete brain.oreChaseStartedAt;
        if (!bestUuid || !bestMov || currentCarried >= cargoCap) {
            return undefined;
        }
    }

    if (brain.oreChaseUuid === bestUuid) {
        const startedAt = brain.oreChaseStartedAt ?? nowMs;
        if (nowMs >= startedAt && (nowMs - startedAt) >= CONQUEST_ORE_CHASE_TIMEOUT_MS) {
            brain.ignoredOreUuid = bestUuid;
            brain.ignoredOreUntil = nowMs + CONQUEST_ORE_ABANDON_COOLDOWN_MS;
            delete brain.oreChaseUuid;
            delete brain.oreChaseStartedAt;
            return undefined;
        }
    } else {
        brain.oreChaseUuid = bestUuid;
        brain.oreChaseStartedAt = nowMs;
    }

    return { uuid: bestUuid, movement: bestMov, distSq: bestDistSq };
}

function steerBotTowardOrePickup(params: {
    botEntity: Entity;
    botUuid: string;
    botState: ConquestBotState;
    movement: MovementState;
    physics: MovementPhysics;
    shipData: ShipData | undefined;
    targetComp: { target?: string };
    weapons: import('../weapons_state').WeaponsState | undefined;
    projectiles: ConquestProjectilesRows;
    ships: ConquestShipsRows;
    runtime: ConquestRuntimeState;
    entities: EntityMap;
    nowMs: number;
    isFfa: boolean;
    isMega: boolean;
    selfRating: number;
    oreMov: MovementState;
}): void {
    clearBotHarvestBeam(params.botEntity, params.botUuid, params.runtime);
    disengageShip(params.targetComp, params.weapons);
    steerBotWithContextEvasion({
        botUuid: params.botUuid,
        botState: params.botState,
        movement: params.movement,
        physics: params.physics,
        shipData: params.shipData,
        projectiles: params.projectiles,
        ships: params.ships,
        runtime: params.runtime,
        entities: params.entities,
        nowMs: params.nowMs,
        isFfa: params.isFfa,
        isMega: params.isMega,
        selfRating: params.selfRating,
        desiredHeadingRad: headingFromVector(
            wrappedDelta(params.movement.position.x, params.oreMov.position.x),
            wrappedDelta(params.movement.position.y, params.oreMov.position.y),
        ),
        targetPos: params.oreMov.position,
        targetVel: params.oreMov.velocity,
        fullThrust: true,
        evadeHostiles: true,
        hostileAvoidRadius: 500,
    });
}

function addBotCargo(
    botState: ConquestBotState,
    commodity: string,
    tons: number,
    capacity: number,
    originPlanetId?: string,
    originSystemId?: string,
): number {
    const freeSpace = Math.max(0, capacity - totalCarriedCargoTons(botState));
    const added = Math.min(freeSpace, Math.max(0, Math.floor(tons)));
    if (added <= 0) return 0;
    const cargo: ConquestBotCargoEntry[] = botState.carriedCargo ?? [];
    const existing = cargo.find(c =>
        c.commodity === commodity
        && c.originPlanetId === originPlanetId
        && c.originSystemId === originSystemId,
    );
    if (existing) {
        existing.tons += added;
    } else {
        cargo.push({
            commodity,
            tons: added,
            ...(originPlanetId !== undefined ? { originPlanetId } : {}),
            ...(originSystemId !== undefined ? { originSystemId } : {}),
        });
    }
    botState.carriedCargo = cargo;
    return added;
}

function countOwnedConquestOutfits(botState: ConquestBotState): number {
    const owned = botState.ownedOutfits;
    if (!owned) return 0;
    let total = 0;
    for (const key in owned) {
        const count = owned[key];
        if (count !== undefined && count > 0) total += count;
    }
    return total;
}

function nextDesiredOutfit(
    botState: ConquestBotState,
    gameData: GameDataInterface,
): { id: string; price: number } | undefined {
    const personality = botState.personality ?? 'curious';
    const order = OUTFIT_SHOPPING_PRIORITY[personality] ?? OUTFIT_SHOPPING_PRIORITY.curious;
    const owned = botState.ownedOutfits ?? {};
    for (let i = 0; i < order.length; i++) {
        const id = order[i]!;
        const outfitData = gameData.data.Outfit.getCached?.(id);
        if (!outfitData || outfitData.id !== id) continue;
        const maxAllowed = Math.max(1, outfitData.max || 1);
        const curCount = owned[id] ?? 0;
        if (curCount >= maxAllowed) continue;
        // Prefer owning at least 1 of each priority outfit before stacking duplicates
        if (curCount > 0 && countOwnedConquestOutfits(botState) < 3) continue;
        const price = Math.max(1_000, outfitData.price || 25_000);
        return { id, price };
    }
    return undefined;
}

function nextPurchaseCost(
    botState: ConquestBotState,
    tiers: readonly string[],
    gameData: GameDataInterface,
    hullCostOverride?: number,
): number {
    const canUpgradeHull = hullCostOverride !== undefined
        ? Number.isFinite(hullCostOverride)
        : (botState.tier + 1 < tiers.length);
    const hullCost = hullCostOverride !== undefined
        ? hullCostOverride
        : (canUpgradeHull ? upgradeCostForTier(botState.tier) : Infinity);
    if (botState.tier === 0) {
        return hullCost;
    }
    const desiredOutfit = nextDesiredOutfit(botState, gameData);
    if (desiredOutfit && countOwnedConquestOutfits(botState) < Math.min(4, botState.tier)) {
        return Math.min(hullCost, desiredOutfit.price);
    }
    return canUpgradeHull ? hullCost : (desiredOutfit?.price ?? Infinity);
}

function buyBotUpgradesAtDock(params: {
    botState: ConquestBotState;
    tiers: readonly string[];
    gameData: GameDataInterface;
    systemId: string;
    botId: string;
    maxPurchases?: number;
    telemetry?: ConquestTelemetryHook;
}): { hullUpgraded: boolean; outfitsBought: number } {
    const { botState, tiers, gameData, systemId, botId, maxPurchases = 4, telemetry } = params;
    let hullUpgraded = false;
    let outfitsBought = 0;

    // Allow buying multiple affordable upgrades on a single dock visit (bounded loop)
    for (let iter = 0; iter < maxPurchases; iter++) {
        const canUpgradeHull = botState.tier + 1 < tiers.length;
        const hullCost = canUpgradeHull ? upgradeCostForTier(botState.tier) : Infinity;
        const ownedCount = countOwnedConquestOutfits(botState);
        const desiredOutfit = botState.tier >= 1 ? nextDesiredOutfit(botState, gameData) : undefined;

        // Tier 0 always upgrades hull first (get out of the Shuttle!).
        // At Tier 1+, interleave Conquest outfits with hull tiers so bots actively equip
        // mining_tractor / seismic_drill / hyperthrusters / shield_overcharger / hull_nanites.
        const preferOutfitNow = Boolean(
            desiredOutfit
            && botState.gatheredCredits >= desiredOutfit.price
            && (
                !canUpgradeHull
                || (botState.tier >= 1 && ownedCount < Math.min(3, botState.tier))
                || (
                    (botState.personality === 'upgrader' || botState.personality === 'curious')
                    && botState.tier >= 1
                    && desiredOutfit.id === 'conquest:mining_tractor'
                )
            ),
        );

        if (preferOutfitNow && desiredOutfit) {
            botState.gatheredCredits -= desiredOutfit.price;
            const nextOwned = { ...(botState.ownedOutfits ?? {}) };
            nextOwned[desiredOutfit.id] = (nextOwned[desiredOutfit.id] ?? 0) + 1;
            botState.ownedOutfits = nextOwned;
            outfitsBought++;
            telemetry?.onOutfitPurchased?.(systemId, botId, desiredOutfit.id, desiredOutfit.price);
            continue;
        }

        if (canUpgradeHull && botState.gatheredCredits >= hullCost) {
            const fromTier = botState.tier;
            botState.gatheredCredits -= hullCost;
            botState.tier += 1;
            hullUpgraded = true;
            const nextShipData = resolveBotShipData(
                gameData,
                botState.factionGovt,
                botState.tier,
                botState.archetype,
                botState.shipId,
            );
            telemetry?.onHullUpgraded?.(
                systemId,
                botId,
                fromTier,
                botState.tier,
                nextShipData?.id ?? tiers[botState.tier] ?? 'nova:128',
            );
            continue;
        }

        if (desiredOutfit && botState.gatheredCredits >= desiredOutfit.price) {
            botState.gatheredCredits -= desiredOutfit.price;
            const nextOwned = { ...(botState.ownedOutfits ?? {}) };
            nextOwned[desiredOutfit.id] = (nextOwned[desiredOutfit.id] ?? 0) + 1;
            botState.ownedOutfits = nextOwned;
            outfitsBought++;
            telemetry?.onOutfitPurchased?.(systemId, botId, desiredOutfit.id, desiredOutfit.price);
            continue;
        }
        break;
    }

    return { hullUpgraded, outfitsBought };
}

function isPlanetSafeForBot(
    planet: ConquestSystemPlanet,
    tactical: BotTacticalCache,
    selfRating: number,
): boolean {
    const danger = tactical.planetDangerMap?.get(planet.id) ?? 0;
    return danger <= selfRating * 1.05;
}

function sellableCargoTonsAtPlanet(
    botState: ConquestBotState,
    planetId: string,
): number {
    const cargo = botState.carriedCargo;
    if (!cargo || cargo.length === 0) return 0;
    let sellable = 0;
    for (let i = 0; i < cargo.length; i++) {
        const entry = cargo[i]!;
        if (entry.tons <= 0) continue;
        if (!entry.originPlanetId || !sameResourceId(entry.originPlanetId, planetId)) {
            sellable += entry.tons;
        }
    }
    return sellable;
}

function isBotShelteredFromExtractionBody(
    posX: number,
    posY: number,
    bodyPos: { x: number; y: number },
    systemPlanets: readonly ConquestSystemPlanet[],
): boolean {
    const safeSq = ARENA_PORT_DEFENSE_ORBIT_RADIUS * ARENA_PORT_DEFENSE_ORBIT_RADIUS;
    for (let i = 0; i < systemPlanets.length; i++) {
        const port = systemPlanets[i]!;
        if (!port.isStation && !port.inhabited) continue;
        if (wrappedDistSq(posX, posY, port.position.x, port.position.y) <= safeSq) {
            if (wrappedDistSq(port.position.x, port.position.y, bodyPos.x, bodyPos.y) > safeSq) {
                return true;
            }
        }
    }
    return false;
}

function resolveSystemPlanetOrigin(
    originPlanetId: string,
    systemPlanets: readonly ConquestSystemPlanet[],
    isMega: boolean,
): { position?: readonly [number, number]; name?: string } {
    for (let i = 0; i < systemPlanets.length; i++) {
        const sp = systemPlanets[i]!;
        if (sameResourceId(sp.id, originPlanetId)) {
            return { position: [sp.position.x, sp.position.y], name: sp.name };
        }
    }
    return {
        position: isMega ? resolveMegaAnyStellarPosition(originPlanetId) : undefined,
    };
}

function hasLocalOversupplyCargoForPlanet(
    botState: ConquestBotState,
    planet: ConquestSystemPlanet,
    systemPlanets: readonly ConquestSystemPlanet[],
    isMega: boolean,
): boolean {
    if (!isMega) return false;
    const cargo = botState.carriedCargo;
    if (!cargo || cargo.length === 0) return false;
    for (let i = 0; i < cargo.length; i++) {
        const entry = cargo[i]!;
        if (entry.tons <= 0 || !entry.originPlanetId) continue;
        if (sameResourceId(entry.originPlanetId, planet.id)) continue;
        const origin = resolveSystemPlanetOrigin(entry.originPlanetId, systemPlanets, isMega);
        const provenance = evaluatePlanetaryCargoProvenance({
            originPlanetId: entry.originPlanetId,
            originPlanetName: origin.name,
            landedPlanetId: planet.id,
            landedPlanetName: planet.name,
            isMegaSystem: isMega,
            originPosition: origin.position,
            landedPosition: [planet.position.x, planet.position.y],
        });
        if (provenance.isLocalOversupply) {
            return true;
        }
    }
    return false;
}

function pickBestSafePlanet(params: {
    systemPlanets: readonly ConquestSystemPlanet[];
    posX: number;
    posY: number;
    tactical: BotTacticalCache;
    selfRating: number;
    avoidPlanetId?: string;
    requireSellableForBot?: ConquestBotState;
    preferDifferentFromOrigin?: boolean;
    forHarvest?: boolean;
    isMega?: boolean;
    marketMultiplierForPlanet?: (planetId: string, commodity: string) => number;
    selfProtection?: ArenaProtectionStatus;
}): ConquestSystemPlanet | undefined {
    const {
        systemPlanets,
        posX,
        posY,
        tactical,
        selfRating,
        avoidPlanetId,
        requireSellableForBot,
        forHarvest = false,
        isMega = false,
        selfProtection,
    } = params;

    let best: ConquestSystemPlanet | undefined;
    let bestScore = -Infinity;
    const stationBonusPct = conquestStationBonusPercent(isMega);

    for (let i = 0; i < systemPlanets.length; i++) {
        const planet = systemPlanets[i]!;
        if (forHarvest) {
            // Only uninhabited non-station extraction sites can be orbit-harvested.
            if (planet.isStation || planet.inhabited) continue;
        } else {
            if (!planet.canLand || !planet.inhabited) continue;
            if (isPlanetHostileToStatus(selfProtection, planet.id)) continue;
        }

        if (requireSellableForBot && totalCarriedCargoTons(requireSellableForBot) > 0) {
            const sellable = sellableCargoTonsAtPlanet(requireSellableForBot, planet.id);
            if (sellable <= 0) {
                continue;
            }
        }

        const danger = tactical.planetDangerMap?.get(planet.id) ?? 0;
        if (danger > selfRating * 1.05) {
            continue;
        }

        const dist = Math.sqrt(wrappedDistSq(posX, posY, planet.position.x, planet.position.y));
        let score = 2_000 / (dist + 250) - (danger / Math.max(1, selfRating)) * 2.5;
        if (avoidPlanetId && sameResourceId(planet.id, avoidPlanetId)) {
            score -= 6.0;
        }
        if (requireSellableForBot) {
            const sellable = sellableCargoTonsAtPlanet(requireSellableForBot, planet.id);
            score += Math.min(4.0, sellable * 0.2);
            if (sellable > 0 && requireSellableForBot.carriedCargo) {
                let weightedExpected = 0;
                let weightedBase = 0;
                for (const entry of requireSellableForBot.carriedCargo) {
                    if (entry.tons <= 0) continue;
                    if (entry.originPlanetId && sameResourceId(entry.originPlanetId, planet.id)) continue;
                    const baseValue = entry.tons * conquestCargoUnitPrice(entry.commodity);
                    let provenanceMult = 1;
                    let isLocalOversupply = false;
                    if (isMega && entry.originPlanetId) {
                        const origin = resolveSystemPlanetOrigin(entry.originPlanetId, systemPlanets, isMega);
                        const provenance = evaluatePlanetaryCargoProvenance({
                            originPlanetId: entry.originPlanetId,
                            originPlanetName: origin.name,
                            landedPlanetId: planet.id,
                            landedPlanetName: planet.name,
                            isMegaSystem: true,
                            originPosition: origin.position,
                            landedPosition: [planet.position.x, planet.position.y],
                        });
                        provenanceMult = provenance.multiplier;
                        isLocalOversupply = provenance.isLocalOversupply;
                    }
                    const stationMult = (!isLocalOversupply && planet.isStation)
                        ? (1 + stationBonusPct / 100)
                        : 1;
                    const mktMult = isLocalOversupply
                        ? 1
                        : (params.marketMultiplierForPlanet
                            ? params.marketMultiplierForPlanet(planet.id, entry.commodity)
                            : 1);
                    weightedExpected += baseValue * provenanceMult * stationMult * mktMult;
                    weightedBase += baseValue;
                }
                if (weightedBase > 0) {
                    const avgEffMult = weightedExpected / weightedBase;
                    score += (avgEffMult - 1) * 10.0;
                }
            }
        }
        if (score > bestScore) {
            bestScore = score;
            best = planet;
        }
    }
    return best;
}

function pickCommittedJumpDestination(
    systemId: string,
    botState: ConquestBotState,
    brain: ConquestBotBrain,
    botIdx: number,
    isFfa: boolean,
    preferHome: boolean,
    ignoreExisting = false,
    ruleset?: ConquestRuleset,
): string | undefined {
    const links = conquestLinksFor(systemId, ruleset);
    if (links.length === 0) return undefined;

    if (!ignoreExisting && brain.jumpDestination && links.includes(brain.jumpDestination)) {
        return brain.jumpDestination;
    }

    let chosen: string | undefined;
    if (preferHome && !isFfa) {
        chosen = conquestNextHopToward(systemId, botState.homeSystem)
            ?? oppositeConquestSystem(systemId)
            ?? links[0];
    } else if (!isFfa) {
        chosen = conquestRaidDestination(systemId, botState.factionGovt) ?? links[0];
    } else {
        // Stable deterministic choice per bot (does NOT flip every 15s!)
        const seed = botState.botId
            ? botState.botId.charCodeAt(botState.botId.length - 1) + botState.tier
            : botIdx + botState.tier;
        chosen = links[Math.abs(seed) % links.length];
    }
    const resolved = chosen && links.includes(chosen) ? chosen : links[0];
    if (!ignoreExisting) {
        brain.jumpDestination = resolved;
    }
    return resolved;
}

function steerBotWithContextEvasion(params: {
    botUuid: string;
    botState: ConquestBotState;
    movement: MovementState;
    physics: MovementPhysics | undefined;
    shipData: ShipData | undefined;
    projectiles: ConquestProjectilesRows;
    ships: ConquestShipsRows;
    runtime: ConquestRuntimeState;
    entities: EntityMap;
    nowMs: number;
    isFfa: boolean;
    isMega: boolean;
    selfRating: number;
    desiredHeadingRad: number;
    targetPos?: Position;
    targetVel?: Vector;
    standoff?: number;
    fullThrust?: boolean;
    evadeHostiles: boolean;
    hostileAvoidRadius?: number;
    pureHeading?: boolean;
}): void {
    const {
        botUuid,
        botState,
        movement,
        physics,
        shipData,
        projectiles,
        ships,
        runtime,
        entities,
        nowMs,
        isFfa,
        isMega,
        selfRating,
        desiredHeadingRad,
        targetPos,
        targetVel,
        standoff,
        fullThrust,
        evadeHostiles,
        hostileAvoidRadius = 620,
        pureHeading = false,
    } = params;

    const selfX = movement.position.x;
    const selfY = movement.position.y;
    const selfVx = movement.velocity.x;
    const selfVy = movement.velocity.y;
    const shipMass = shipData?.physics.mass ?? 100;
    const shipRadius = Math.min(60, Math.max(18, Math.sqrt(Math.max(1, shipMass)) * 1.4));

    const { interest, danger, result } = NAV_CONTEXT_STEERING_SCRATCH;
    clearContextRings(interest, danger);
    addHeadingInterest(interest, desiredHeadingRad, 1.0, 1.5);

    let hazardFound = false;

    if (isMega) {
        if (addHostileThreatHazard(
            interest, danger,
            selfX, selfY,
            0, 0,
            MEGA_STAR_KEEPOUT_RADIUS,
            2.2,
        )) {
            hazardFound = true;
        }
        const distFromOrigin = Math.hypot(selfX, selfY);
        if (distFromOrigin > MEGA_BOT_ROAM_RADIUS) {
            const inwardRad = Math.atan2(-selfX, selfY);
            addHeadingInterest(interest, inwardRad, 1.8, 1.4);
            hazardFound = true;
        }
    }

    // 1. Incoming hostile projectile dodging
    for (let i = 0; i < projectiles.length; i++) {
        const row = projectiles[i]!;
        const projMov = row[1];
        const pdx = wrappedDelta(selfX, projMov.position.x);
        const pdy = wrappedDelta(selfY, projMov.position.y);
        if (pdx * pdx + pdy * pdy > PROJECTILE_DODGE_CULL_DIST_SQ) {
            continue;
        }
        const projSource = row[3];
        const projOwner = row[4]?.owner;
        if (projSource === botUuid || projOwner === botUuid) {
            continue;
        }
        if (!isFfa && projSource) {
            const srcEnt = entities.get(projSource);
            const srcBot = srcEnt?.components.get(ConquestBotComponent);
            if (srcBot && srcBot.factionGovt === botState.factionGovt && !isBotRogue(srcBot, nowMs)) {
                continue;
            }
        }
        if (addProjectileHazard(
            interest, danger,
            selfX, selfY, selfVx, selfVy, shipRadius,
            projMov.position.x, projMov.position.y,
            projMov.velocity.x, projMov.velocity.y,
        )) {
            hazardFound = true;
        }
    }

    // 2. Live 60 Hz ship separation (< 95u), explosion avoidance, and hostile threat repulsion
    // directly over `ships` using cached ~8 Hz ratings (ZERO 60 Hz profile/summary rebuilds!)
    const botFaction = botState.factionGovt;
    const cachedRatings = runtime.shipCombatRatingByUuid;
    for (let i = 0; i < ships.length; i++) {
        const row = ships[i]!;
        const otherUuid = row[0];
        if (otherUuid === botUuid) continue;
        const otherMov = row[1];
        const otherX = otherMov.position.x;
        const otherY = otherMov.position.y;

        if (row[10]) {
            // Dying/exploding ship hazard avoidance
            const otherShipData = row[16];
            const mass = otherShipData?.physics.mass ?? 200;
            const avoidRadius = otherShipData?.largeExplosion || mass >= 800 ? 380 : 260;
            if (addExplosionHazard(interest, danger, selfX, selfY, otherX, otherY, avoidRadius)) {
                hazardFound = true;
            }
            continue;
        }
        if (
            row[6] // disabled
            || row[11] // player death
            || row[12]?.phase === 'departing'
            || row[12]?.phase === 'arriving'
            || (row[13]?.cloaked && (row[13].alpha ?? 1) < 0.5)
        ) {
            continue;
        }

        if (addAllySeparationHazard(interest, danger, selfX, selfY, otherX, otherY, 95)) {
            hazardFound = true;
        }
        if (!evadeHostiles) continue;
        // Own bay fighters / hired escorts are never hostile threats in FFA or Conquest!
        if ((row[8]?.owner ?? row[9]?.ownerUuid) === botUuid) continue;

        const otherBot = row[7];
        const otherPlayer = row[5];
        const otherShip = row[2];
        const otherGovt = otherBot?.factionGovt ?? row[4]?.id;
        const otherRogue = !isFfa && isBotRogue(otherBot, nowMs);
        const isConqPlayer = Boolean(otherPlayer && isConquestMode(otherPlayer));
        const otherPlayerFaction = isConqPlayer
            ? playerConquestFaction(otherPlayer!, otherShip?.id)
            : undefined;
        const isHostile = isFfa
            || otherRogue
            || (otherGovt !== undefined && otherGovt !== botFaction)
            || (isConqPlayer && otherPlayerFaction !== botFaction);
        if (!isHostile) continue;

        let otherRating = cachedRatings.get(otherUuid);
        if (otherRating === undefined) {
            const otherTier = estimateHullCombatTier(otherShip?.id, otherBot?.tier);
            otherRating = evaluateShipCombatPower(otherTier, 1) * 35;
        }
        const threatScale = otherRating > selfRating * 1.15 ? 1.25 : 0.85;
        if (
            otherRating > selfRating * 0.85
            || botState.mode === 'retreat'
            || botState.mode === 'jump_escape'
        ) {
            if (addHostileThreatHazard(
                interest, danger,
                selfX, selfY,
                otherX, otherY,
                hostileAvoidRadius,
                threatScale,
            )) {
                hazardFound = true;
            }
        }
    }

    if (hazardFound || pureHeading || !targetPos) {
        resolveContextSteering(interest, danger, movement.rotation.angle, result);
        if (result.maxDanger >= 0.22 || pureHeading || !targetPos) {
            setThrustHeading(movement, new Angle(result.headingRad), result.throttle);
            return;
        }
    }

    steerTowardPoint(movement, targetPos, physics, {
        velocity: targetVel,
        standoff,
        fullThrust,
    });
}

function clearBotHarvestBeam(
    botEntity: Entity,
    botUuid: string,
    runtime: ConquestRuntimeState,
): void {
    runtime.botHarvestAccumMsByBot.delete(botUuid);
    if (botEntity.components.has(HarvestBeamStateComponent)) {
        botEntity.components.delete(HarvestBeamStateComponent);
    }
}

export interface ConquestTacticalAIParams {
    gameData: GameDataInterface;
    systemId: string;
    time: Time;
    entities: EntityMap;
    bots: ConquestBotsRows;
    asteroids: ConquestAsteroidsRows;
    ores: ConquestOresRows;
    projectiles: ConquestProjectilesRows;
    ships: ConquestShipsRows;
    provocations: ProvocationState | undefined;
    runtime: ConquestRuntimeState;
    systemPlanets: ConquestSystemPlanet[];
    sectorOwner: ConquestSectorOwner;
    matchController?: ConquestMatchController;
    telemetry?: ConquestTelemetryHook;
    playerStore?: StablePilotStoreLookup;
    veinReserves?: PlanetaryVeinReserveState;
}

// Static Sol provenance cache keyed by `${originPlanetId}|${landedPlanetId}` (~196 static pairs max)
const megaProvenancePairCache = new Map<string, { multiplier: number; isLocalOversupply: boolean }>();

// Reusable tick-level pre-unpacked flat arrays for `packUnifiedFfaObservation` (1x/tick instead of 16x/tick!)
const TICK_FLAT_SCRATCH: UnifiedTickFlatArrays = {
    projLen: 0,
    projX: new Float64Array(256),
    projY: new Float64Array(256),
    projVx: new Float64Array(256),
    projVy: new Float64Array(256),
    projSource: new Array(256),
    projOwner: new Array(256),
    astLen: 0,
    astX: new Float64Array(128),
    astY: new Float64Array(128),
    astVx: new Float64Array(128),
    astVy: new Float64Array(128),
    astHp: new Float32Array(128),
    astFlags: new Uint8Array(128),
    astUuid: new Array(128),
    oreLen: 0,
    oreX: new Float64Array(256),
    oreY: new Float64Array(256),
    oreVx: new Float64Array(256),
    oreVy: new Float64Array(256),
    oreValW: new Float32Array(256),
    oreReady: new Uint8Array(256),
    plVeinHealth: new Float32Array(64),
    plVeinLen: 0,
};

function ensureTickFlatCap(tf: UnifiedTickFlatArrays, pLen: number, aLen: number, oLen: number, plLen: number): void {
    if (pLen > tf.projX.length) {
        const cap = Math.max(pLen, tf.projX.length * 2);
        tf.projX = new Float64Array(cap);
        tf.projY = new Float64Array(cap);
        tf.projVx = new Float64Array(cap);
        tf.projVy = new Float64Array(cap);
        tf.projSource = new Array(cap);
        tf.projOwner = new Array(cap);
    }
    if (aLen > tf.astX.length) {
        const cap = Math.max(aLen, tf.astX.length * 2);
        tf.astX = new Float64Array(cap);
        tf.astY = new Float64Array(cap);
        tf.astVx = new Float64Array(cap);
        tf.astVy = new Float64Array(cap);
        tf.astHp = new Float32Array(cap);
        tf.astFlags = new Uint8Array(cap);
        tf.astUuid = new Array(cap);
    }
    if (oLen > tf.oreX.length) {
        const cap = Math.max(oLen, tf.oreX.length * 2);
        tf.oreX = new Float64Array(cap);
        tf.oreY = new Float64Array(cap);
        tf.oreVx = new Float64Array(cap);
        tf.oreVy = new Float64Array(cap);
        tf.oreValW = new Float32Array(cap);
        tf.oreReady = new Uint8Array(cap);
    }
    if (plLen > tf.plVeinHealth.length) {
        tf.plVeinHealth = new Float32Array(Math.max(plLen, tf.plVeinHealth.length * 2));
    }
}

export function stepConquestTacticalAI(params: ConquestTacticalAIParams): void {
    const {
        gameData,
        systemId,
        time,
        entities,
        bots,
        asteroids,
        ores,
        projectiles,
        ships,
        provocations,
        runtime,
        systemPlanets,
        sectorOwner,
        matchController,
        telemetry,
        playerStore,
        veinReserves,
    } = params;

    const ruleset = matchController?.getRuleset();
    const isFfa = isFfaRuleset(ruleset);
    const isMega = ruleset === 'ffa_mega';

    let shipSummariesBuilt = false;
    const ensureShipSummaries = () => {
        if (shipSummariesBuilt) return;
        shipSummariesBuilt = true;
        buildTacticalShipSummaries(ships, time.time, gameData, runtime, playerStore);
        buildTacticalEngagementMaps(bots, time.time, isFfa);
        if (isFfa) {
            buildFfaPlanetDangerTable(systemPlanets);
        }
    };

    planetByBareIdScratch.clear();
    let hasMegaHubCatalog = false;
    const defaultPlatMultByPlanetId = new Map<string, number>();
    for (let pIdx = 0; pIdx < systemPlanets.length; pIdx++) {
        const sp = systemPlanets[pIdx]!;
        planetByBareIdScratch.set(bareResourceId(sp.id), sp);
        if (sp.inhabited) {
            if (isMega && !hasMegaHubCatalog && getMegaHubSpec(sp.id) !== undefined) {
                hasMegaHubCatalog = true;
            }
            if (matchController) {
                defaultPlatMultByPlanetId.set(
                    sp.id,
                    matchController.getMarketMultiplier(sp.id, 'Platinum', time.time),
                );
            }
        }
    }

    // Hoisted reusable market multiplier callbacks (zero per-bot closure alloc!)
    const rawMarketMultiplierForPlanet = matchController
        ? (planetId: string, commodity: string): number => (
            commodity === 'Platinum'
                ? (defaultPlatMultByPlanetId.get(planetId) ?? matchController.getMarketMultiplier(planetId, commodity, time.time))
                : matchController.getMarketMultiplier(planetId, commodity, time.time)
        )
        : undefined;
    let activeMarketBotState: ConquestBotState | undefined;
    let tickFlatBuilt = false;
    const ensureTickFlat = (): UnifiedTickFlatArrays => {
        if (tickFlatBuilt) return TICK_FLAT_SCRATCH;
        tickFlatBuilt = true;
        const pLen = projectiles.length;
        const aLen = asteroids.length;
        const oRawLen = ores.length;
        const plLen = systemPlanets.length;
        ensureTickFlatCap(TICK_FLAT_SCRATCH, pLen, aLen, oRawLen, plLen);

        TICK_FLAT_SCRATCH.projLen = pLen;
        for (let i = 0; i < pLen; i++) {
            const row = projectiles[i]!;
            const pm = row[1];
            TICK_FLAT_SCRATCH.projX[i] = pm.position.x;
            TICK_FLAT_SCRATCH.projY[i] = pm.position.y;
            TICK_FLAT_SCRATCH.projVx[i] = pm.velocity.x;
            TICK_FLAT_SCRATCH.projVy[i] = pm.velocity.y;
            TICK_FLAT_SCRATCH.projSource[i] = row[3];
            TICK_FLAT_SCRATCH.projOwner[i] = row[4]?.owner;
        }

        TICK_FLAT_SCRATCH.astLen = aLen;
        for (let i = 0; i < aLen; i++) {
            const row = asteroids[i]!;
            const aUuid = row[0];
            const am = row[1];
            const aa = row[2];
            TICK_FLAT_SCRATCH.astUuid[i] = aUuid;
            TICK_FLAT_SCRATCH.astX[i] = am.position.x;
            TICK_FLAT_SCRATCH.astY[i] = am.position.y;
            TICK_FLAT_SCRATCH.astVx[i] = am.velocity.x;
            TICK_FLAT_SCRATCH.astVy[i] = am.velocity.y;
            const aArm = entities.get(aUuid)?.components.get(ArmorComponent);
            const hp = aArm && aArm.max > 0 ? aArm.current / aArm.max : 1;
            TICK_FLAT_SCRATCH.astHp[i] = hp < 0 ? 0 : hp > 1 ? 1 : hp;
            TICK_FLAT_SCRATCH.astFlags[i] = (aa.isComet ? 1 : 0) | (aa.isSwarm ? 2 : 0);
        }

        let oOut = 0;
        for (let i = 0; i < oRawLen; i++) {
            const row = ores[i]!;
            const oUuid = row[0];
            const ore = row[1];
            if (!entities.has(oUuid) || Math.floor(ore.tons) < 1) continue;
            const om = row[2];
            const price = conquestCargoUnitPrice(ore.commodity);
            TICK_FLAT_SCRATCH.oreX[oOut] = om.position.x;
            TICK_FLAT_SCRATCH.oreY[oOut] = om.position.y;
            TICK_FLAT_SCRATCH.oreVx[oOut] = om.velocity.x;
            TICK_FLAT_SCRATCH.oreVy[oOut] = om.velocity.y;
            TICK_FLAT_SCRATCH.oreValW[oOut] = price >= 8_000 ? 10 : price >= 4_000 ? 5 : price >= 1_800 ? 2 : 1;
            TICK_FLAT_SCRATCH.oreReady[oOut] = (ore.spawnedAt === undefined || (time.time - ore.spawnedAt) >= CONQUEST_ORE_SCATTER_DELAY_MS) ? 1 : 0;
            oOut++;
        }
        TICK_FLAT_SCRATCH.oreLen = oOut;

        TICK_FLAT_SCRATCH.plVeinLen = plLen;
        for (let i = 0; i < plLen; i++) {
            const pl = systemPlanets[i]!;
            if (pl.inhabited || pl.isStation) {
                TICK_FLAT_SCRATCH.plVeinHealth[i] = 1.0;
            } else {
                const vs = veinReserves?.getVeinStatus(pl.id, time.time);
                TICK_FLAT_SCRATCH.plVeinHealth[i] = !vs ? 1.0 : vs.veinState === 'rich' ? 1.0 : vs.veinState === 'strained' ? 0.4 : 0.0;
            }
        }
        return TICK_FLAT_SCRATCH;
    };

    const provenanceMarketMultiplierForPlanet = (planetId: string, commodity: string): number => {
        const mktMult = rawMarketMultiplierForPlanet
            ? rawMarketMultiplierForPlanet(planetId, commodity)
            : 1;
        if (!isMega) {
            return mktMult;
        }
        const cargo = activeMarketBotState?.carriedCargo;
        if (!cargo || cargo.length === 0) {
            return mktMult;
        }
        let matchedTons = 0;
        let weightedMult = 0;
        for (let ci = 0; ci < cargo.length; ci++) {
            const entry = cargo[ci]!;
            if (entry.tons <= 0 || entry.commodity !== commodity) continue;
            if (entry.originPlanetId && sameResourceId(entry.originPlanetId, planetId)) continue;
            if (!entry.originPlanetId) {
                matchedTons += entry.tons;
                weightedMult += entry.tons * mktMult;
                continue;
            }
            const pairKey = `${entry.originPlanetId}|${planetId}`;
            let prov = megaProvenancePairCache.get(pairKey);
            if (!prov) {
                const landedPlanet = planetByBareIdScratch.get(bareResourceId(planetId));
                const landedPos: readonly [number, number] | undefined = landedPlanet
                    ? [landedPlanet.position.x, landedPlanet.position.y]
                    : resolveMegaAnyStellarPosition(planetId);
                const origSp = planetByBareIdScratch.get(bareResourceId(entry.originPlanetId));
                const originPos = origSp
                    ? ([origSp.position.x, origSp.position.y] as const)
                    : resolveMegaAnyStellarPosition(entry.originPlanetId);
                const evaluated = evaluatePlanetaryCargoProvenance({
                    originPlanetId: entry.originPlanetId,
                    originPlanetName: origSp?.name,
                    landedPlanetId: planetId,
                    landedPlanetName: landedPlanet?.name,
                    isMegaSystem: true,
                    originPosition: originPos,
                    landedPosition: landedPos,
                });
                prov = { multiplier: evaluated.multiplier, isLocalOversupply: evaluated.isLocalOversupply };
                if (megaProvenancePairCache.size > 1024) megaProvenancePairCache.clear();
                megaProvenancePairCache.set(pairKey, prov);
            }
            const effMult = prov.isLocalOversupply ? prov.multiplier : prov.multiplier * mktMult;
            matchedTons += entry.tons;
            weightedMult += entry.tons * effMult;
        }
        return matchedTons > 0 ? weightedMult / matchedTons : mktMult;
    };

    const rallySquadRetreat = (leaderUuid: string, squadId: string | undefined) => {
        if (isFfa) return;
        rallySquadRetreatHelper(bots, leaderUuid, squadId, time.time);
    };

    const switchBotMode = (
        state: ConquestBotState,
        mode: ConquestBotMode,
        clearSquad = false,
        brain?: ConquestBotBrain,
    ) => {
        switchBotModeHelper(state, mode, time.time, clearSquad, brain);
    };

    asteroidClaimsScratch.clear();

    // Drive Conquest Strategic Tactical AI state machine
    // ('gather' / 'harvest' -> 'haul' -> real planet dock & sell/upgrade/heal -> 'attack' / 'raid' / 'retreat' / 'jump_escape')
    for (let botIdx = 0; botIdx < bots.length; botIdx++) {
        const [
            botUuid,
            botState,
            movement,
            physics,
            shipComp,
            targetComp,
            weapons,
            disabled,
            selfShield,
            selfArmor,
            botEntity,
            selfShipData,
            selfOutfits,
        ] = bots[botIdx]!;

        if (!entities.has(botUuid)) {
            continue;
        }
        const isDying = botEntity.components.has(DestructionStartedComponent)
            || (selfArmor !== undefined && selfArmor.current <= 0);
        if (disabled || isDying || botEntity.components.has(JumpStateComponent)) {
            clearBotHarvestBeam(botEntity, botUuid, runtime);
            if (botEntity.components.has(LandingStateComponent)) {
                botEntity.components.delete(LandingStateComponent);
                delete botEntity.components.get(ConquestBotBrainComponent)?.pendingDockReason;
            }
            if (disabled || isDying) {
                disengageShip(targetComp, weapons);
            }
            continue;
        }
        const activeLanding = botEntity.components.get(LandingStateComponent);
        if (activeLanding?.phase === 'descending' && activeLanding.elapsedMs < activeLanding.durationMs) {
            clearBotHarvestBeam(botEntity, botUuid, runtime);
            disengageShip(targetComp, weapons);
            continue;
        }

        const brain = getOrCreateConquestBotBrain(botEntity);

        if (!botState.archetype) {
            botState.archetype = pickConquestArchetype(botState.callsign);
        }
        if (!botState.personality) {
            botState.personality = pickConquestPersonality(
                botState.botId ?? botState.callsign,
                botState.archetype,
            );
        }
        if (botState.rogueUntil !== undefined && time.time >= botState.rogueUntil) {
            delete botState.rogueUntil;
            disengageShip(targetComp, weapons);
            const expiredCache = botTacticalCache.get(botEntity);
            if (expiredCache) {
                expiredCache.assessedAt = -Infinity;
            }
        }
        if (brain.avoidPlanetUntil !== undefined && time.time >= brain.avoidPlanetUntil) {
            delete brain.avoidPlanetId;
            delete brain.avoidPlanetUntil;
        }

        // Squad leader succession: promote highest-tier surviving loyal squadmate
        if (
            botState.squadId
            && botState.squadLeaderUuid
            && botState.squadLeaderUuid !== botUuid
        ) {
            const leaderEnt = entities.get(botState.squadLeaderUuid);
            const leaderBot = leaderEnt?.components.get(ConquestBotComponent);
            const leaderInvalid = !leaderEnt
                || leaderEnt.components.get(DisabledComponent) === true
                || leaderEnt.components.has(DestructionStartedComponent)
                || isBotRogue(leaderBot, time.time);
            if (leaderInvalid) {
                electNewSquadLeader(bots, botState.squadId, time.time);
            }
        }

        const tiers = hullTiersForBot(botState.factionGovt, botState.archetype);
        const personality = botState.personality;
        const selfRogue = isBotRogue(botState, time.time);
        const inEnemyHomeSystem = !isFfa && systemId === oppositeConquestSystem(botState.homeSystem);

        const selfMaxHp = (selfShield?.max ?? 0) + (selfArmor?.max ?? 0);
        const selfCurHp = (selfShield?.current ?? 0) + (selfArmor?.current ?? 0);
        const recentIncomingDps = computeRecentIncomingDps(brain, time.time);
        const lastAttackerAgeMs = brain.lastAttackerAt !== undefined
            ? Math.max(0, time.time - brain.lastAttackerAt)
            : undefined;

        let tactical = botTacticalCache.get(botEntity);
        const curLastAttacker = brain.lastAttackerUuid ?? botEntity.components.get(LastAttackerComponent);
        const curProvocationSig = provocations
            ? ((provocations.attackersByVictimGovernment.get(botState.factionGovt)?.size ?? 0) * 1024
                + (provocations.personalAttackersByVictim.get(botUuid)?.size ?? 0) * 32
                + provocations.lastProvocationAt.size)
            : 0;
        let cachedEnemyInvalid = false;
        if (tactical?.bestWinnableTargetUuid !== undefined) {
            const cachedEnemyEnt = entities.get(tactical.bestWinnableTargetUuid);
            // Disabled ships stay valid targets so bots can finish them off for the bounty
            // (reassessment at 5 Hz smoothly switches to a live threat if one arrives).
            cachedEnemyInvalid = !cachedEnemyEnt
                || cachedEnemyEnt.components.has(DestructionStartedComponent)
                || cachedEnemyEnt.components.has(PlayerDeathComponent);
        }
        const tookDamageSinceAssess = tactical?.lastObservedHp !== undefined
            && selfCurHp < tactical.lastObservedHp - 0.01;
        const hullChanged = tactical !== undefined
            && (tactical.selfProfileShipId !== shipComp.id || tactical.selfProfileTier !== botState.tier);
        const needsReassess = !tactical
            || !tactical.selfProfile
            || hullChanged
            || cachedEnemyInvalid
            || tookDamageSinceAssess
            || tactical.lastAttacker !== curLastAttacker
            || tactical.provocationSig !== curProvocationSig
            || tactical.shipCount !== ships.length
            || time.time < tactical.assessedAt
            || (time.time - tactical.assessedAt) >= CONQUEST_TACTICAL_REASSESS_MS;
        const firstAssess = !tactical;

        // Recompute full weapon/outfit combat profile only on ~8 Hz reassess (or hull/damage change);
        // between reassessments cheaply update live HP ratio on the cached profile!
        let selfProfile = tactical?.selfProfile;
        if (!selfProfile || needsReassess) {
            selfProfile = evaluateShipCombatProfile({
                shipId: shipComp.id,
                botTier: botState.tier,
                shipData: selfShipData,
                shield: selfShield,
                armor: selfArmor,
                weapons,
                outfits: selfOutfits,
                ownedOutfits: botState.ownedOutfits,
                movementPhysics: physics,
                gameData,
            });
        } else if (selfMaxHp > 0) {
            selfProfile.effectiveHp = selfCurHp;
            selfProfile.maxHp = selfMaxHp;
            selfProfile.healthRatio = Math.max(0, Math.min(1, selfCurHp / selfMaxHp));
        }
        const selfHealthRatio = selfMaxHp > 0 ? selfCurHp / selfMaxHp : selfProfile.healthRatio;
        const selfEffectiveTier = selfProfile.tier;
        const selfPower = evaluateShipCombatPower(selfEffectiveTier, selfHealthRatio, selfMaxHp);

        if (!tactical) {
            tactical = {
                friendlyPower: selfPower,
                enemyPower: 0,
                maxEnemyTier: 0,
                directThreatPower: 0,
                maxDirectThreatTier: -1,
                bestEnemyUuid: undefined,
                closestEnemyUuid: undefined,
                closestEnemyDistSq: Infinity,
                retreatRecommended: false,
                assessedAt: time.time,
                lastAttacker: curLastAttacker,
                provocationSig: curProvocationSig,
                shipCount: ships.length,
                lastObservedHp: selfCurHp,
                selfProfile,
                selfProfileShipId: shipComp.id,
                selfProfileTier: botState.tier,
                selfRating: selfProfile.combatRating,
                selfDps: selfProfile.estimatedDps,
                selfEffectiveHp: selfProfile.effectiveHp,
                selfHealthRatio,
                localAllyRating: selfProfile.combatRating,
                strongestThreatRating: 0,
                strongestThreatDist: Infinity,
                strongestThreatClosing: false,
                strongestImmediateThreatRating: 0,
                strongestImmediateThreatDist: Infinity,
                strongestImmediateThreatClosing: false,
                planetDangerMap: new Map(),
            };
            botTacticalCache.set(botEntity, tactical);
        } else {
            if (tookDamageSinceAssess) {
                tactical.lastDamagedAt = time.time;
                if (botState.repairingUntil !== undefined) {
                    delete botState.repairingUntil;
                }
            }
            tactical.lastObservedHp = selfCurHp;
            tactical.selfProfile = selfProfile;
            tactical.selfProfileShipId = shipComp.id;
            tactical.selfProfileTier = botState.tier;
            tactical.selfHealthRatio = selfHealthRatio;
        }

        if (needsReassess) {
            ensureShipSummaries();
            const isFfaUnifiedBot = isMega && Boolean(getUnifiedBrainWeightsForBot(botEntity, botState.botId, ruleset));
            if (isFfaUnifiedBot && isFfa) {
                // Unified RL bots consume planetDangerMap & selfProfile directly; skip unused heuristic
                // force-balance/target-utility/retreat loops while keeping planetDangerMap bit-identical!
                if (!tactical.planetDangerMap) {
                    tactical.planetDangerMap = new Map();
                }
                fillFfaPlanetDangerMap(tactical.planetDangerMap, botUuid, systemPlanets);
                tactical.selfRating = selfProfile.combatRating;
                tactical.selfDps = selfProfile.estimatedDps;
                tactical.selfEffectiveHp = selfProfile.effectiveHp;
                tactical.selfHealthRatio = selfHealthRatio;
                tactical.retreatRecommended = false;
            } else {
                const squadLeaderTargetUuid = (
                    botState.squadLeaderUuid
                    && botState.squadLeaderUuid !== botUuid
                )
                    ? entities.get(botState.squadLeaderUuid)?.components.get(TargetComponent)?.target
                    : undefined;
                assessLocalForceBalanceInto(
                    tactical,
                    botUuid,
                    botState,
                    movement.position.x,
                    movement.position.y,
                    botEntity,
                    selfEffectiveTier,
                    selfPower,
                    squadLeaderTargetUuid,
                    systemId,
                    provocations,
                    time.time,
                    isFfa,
                    selfProfile,
                    systemPlanets,
                    movement.rotation.angle,
                );
                tactical.retreatRecommended = shouldBotRetreat({
                    selfTier: selfEffectiveTier,
                    selfHealthRatio,
                    friendlyPower: tactical.friendlyPower,
                    enemyPower: tactical.enemyPower,
                    maxEnemyTier: tactical.maxEnemyTier,
                    isGarrison: botState.garrison,
                    personality,
                    isFfa,
                    directThreatPower: tactical.directThreatPower,
                    maxDirectThreatTier: tactical.maxDirectThreatTier,
                    selfRating: selfProfile.combatRating,
                    localAllyRating: tactical.localAllyRating,
                    strongestThreatRating: tactical.strongestThreatRating,
                    strongestThreatDist: tactical.strongestThreatDist,
                    strongestThreatClosing: tactical.strongestThreatClosing,
                    strongestImmediateThreatRating: tactical.strongestImmediateThreatRating,
                    strongestImmediateThreatDist: tactical.strongestImmediateThreatDist,
                    strongestImmediateThreatClosing: tactical.strongestImmediateThreatClosing,
                    recentIncomingDps,
                    selfEffectiveHp: selfProfile.effectiveHp,
                    lastAttackerRating: brain.lastAttackerRating,
                    lastAttackerAgeMs,
                    extraThreatKeepoutDist: tactical.rememberedDangerExtraKeepout,
                });
            }
            tactical.lastAttacker = curLastAttacker;
            tactical.provocationSig = curProvocationSig;
            tactical.shipCount = ships.length;
            tactical.assessedAt = firstAssess
                ? time.time - ((botIdx * 16) % CONQUEST_TACTICAL_REASSESS_MS)
                : time.time;
            if (botState.botId) {
                matchController?.syncRosterBotProgress(
                    botState.botId,
                    systemId,
                    botState.tier,
                    botState.gatheredCredits,
                    botUuid,
                    botState.ownedOutfits,
                    shipComp.id,
                    botState.carriedCargo,
                );
            }
        }

        const inRetreatCooldown = tactical.retreatCooldownUntil !== undefined
            && time.time < tactical.retreatCooldownUntil
            && selfHealthRatio >= 0.40
            && !(lastAttackerAgeMs !== undefined && lastAttackerAgeMs < 3_000
                && (brain.lastAttackerRating ?? 0) > selfProfile.combatRating * 1.15);
        const retreatRecommended = tactical.retreatRecommended && !inRetreatCooldown;

        const posX = movement.position.x;
        const posY = movement.position.y;
        const fallbackPlanet: ConquestSystemPlanet = systemPlanets.find(p => p.canLand && p.inhabited)
            ?? systemPlanets[0]
            ?? {
                id: 'origin',
                name: 'Homeworld',
                position: ORIGIN_POSITION,
                radius: 80,
                canLand: true,
                isStation: false,
                inhabited: true,
            };

        let closestPlanet = fallbackPlanet;
        let closestPlanetDistSq = wrappedDistSq(
            posX, posY, closestPlanet.position.x, closestPlanet.position.y,
        );
        const preferLandable = closestPlanet.canLand && closestPlanet.inhabited;
        for (let pIdx = 0; pIdx < systemPlanets.length; pIdx++) {
            const candidatePlanet = systemPlanets[pIdx]!;
            if (preferLandable && (!candidatePlanet.canLand || !candidatePlanet.inhabited)) {
                continue;
            }
            const dSq = wrappedDistSq(posX, posY, candidatePlanet.position.x, candidatePlanet.position.y);
            if (dSq < closestPlanetDistSq) {
                closestPlanetDistSq = dSq;
                closestPlanet = candidatePlanet;
            }
        }

        const selfProtection = botEntity.components.get(ArenaProtectionComponent);
        const botIdForTelemetry = botState.botId ?? botUuid;
        const cargoCap = botCargoCapacity(selfShipData, botState.tier);
        const carriedTons = totalCarriedCargoTons(botState);
        const cargoFillRatio = cargoCap > 0 ? carriedTons / cargoCap : 0;
        const nextHullUpgradeCost = hasMegaHubCatalog
            ? estimateNextMegaHubShipNetCost(gameData, selfShipData, botState.ownedOutfits, botState.botId)
            : (botState.tier + 1 < tiers.length ? upgradeCostForTier(botState.tier) : Infinity);
        const minUpgradeCost = nextPurchaseCost(
            botState,
            tiers,
            gameData,
            hasMegaHubCatalog ? nextHullUpgradeCost : undefined,
        );
        const estimatedCargoCredits = estimateCarriedCargoValue(botState);

        // Helper: trigger retreat cleanly with telemetry and squad rally
        const enterRetreat = (reason: string) => {
            clearBotHarvestBeam(botEntity, botUuid, runtime);
            disengageShip(targetComp, weapons);
            if (botState.mode !== 'retreat') {
                telemetry?.onFleeInitiated?.(
                    systemId,
                    botIdForTelemetry,
                    selfProfile.combatRating,
                    Math.max(
                        tactical!.strongestImmediateThreatRating ?? 0,
                        tactical!.strongestThreatRating ?? 0,
                        brain.lastAttackerRating ?? 0,
                    ),
                    selfHealthRatio,
                    reason,
                );
                // Remember if we were harassed at a hot/camped planet so we route to a DIFFERENT safe one!
                const closestDanger = tactical!.planetDangerMap?.get(closestPlanet.id) ?? 0;
                if (closestPlanetDistSq <= 450 * 450 && closestDanger > selfProfile.combatRating * 0.85) {
                    brain.avoidPlanetId = closestPlanet.id;
                    brain.avoidPlanetUntil = time.time + 22_000;
                }
                switchBotMode(botState, 'retreat', false, brain);
            }
            if (botState.squadLeaderUuid === botUuid) {
                rallySquadRetreat(botUuid, botState.squadId);
            }
        };

        // Helper: execute real planet docking (auto-sell cargo, buy outfits & hull upgrades,
        // and enter gradual LANDED_REPAIR_RATE_PER_SEC repair state for roster bots).
        const performBotDocking = (planet: ConquestSystemPlanet, reason: string): boolean => {
            // Never dock on unlandable/uninhabited bodies or the rival faction's homeworld in Team Conquest!
            if (!planet.canLand || !planet.inhabited || inEnemyHomeSystem) {
                return false;
            }
            clearBotHarvestBeam(botEntity, botUuid, runtime);
            disengageShip(targetComp, weapons);

            // 1. Origin-aware landing auto-sell (enforcing originPlanetId !== planet.id!)
            const priorCargo = botState.carriedCargo ?? [];
            if (priorCargo.length > 0) {
                const holds = priorCargo.map(h => ({
                    commodity: h.commodity,
                    tons: h.tons,
                    isMissionCargo: false,
                    ...(h.originPlanetId !== undefined ? { originPlanetId: h.originPlanetId } : {}),
                    ...(h.originSystemId !== undefined ? { originSystemId: h.originSystemId } : {}),
                }));
                const hadCrossPlanet = holds.some(h =>
                    h.originPlanetId !== undefined && !sameResourceId(h.originPlanetId, planet.id));
                const hadCrossSystem = holds.some(h =>
                    h.originSystemId !== undefined && !sameResourceId(h.originSystemId, systemId));
                if (matchController) {
                    for (const sp of systemPlanets) {
                        if (sp.inhabited) matchController.registerMarketPort(sp.id);
                    }
                }
                const sold = evaluateConquestLandingAutoSell({
                    holds,
                    landedPlanetId: planet.id,
                    landedPlanetName: planet.name,
                    landedSystemId: systemId,
                    landedSystemPlanets: systemPlanets.map(p => p.id),
                    faction: isFfa ? undefined : conquestFactionFromGovt(botState.factionGovt),
                    landedIsStation: planet.isStation,
                    landedInhabited: planet.inhabited,
                    isMegaSystem: isMega,
                    landedPosition: [planet.position.x, planet.position.y],
                    resolveOriginPosition: isMega
                        ? (oid) => resolveSystemPlanetOrigin(oid, systemPlanets, true).position
                        : undefined,
                    resolveOriginName: isMega
                        ? (oid) => resolveSystemPlanetOrigin(oid, systemPlanets, true).name
                        : undefined,
                    marketMultiplierForCommodity: matchController
                        ? (commodity) => matchController.getMarketMultiplier(planet.id, commodity, time.time)
                        : undefined,
                });
                if (sold.report.totalCredits > 0) {
                    botState.gatheredCredits += sold.report.totalCredits;
                    if (matchController) {
                        const competing = systemPlanets
                            .filter(p => p.inhabited && !sameResourceId(p.id, planet.id))
                            .map(p => p.id);
                        for (const item of sold.report.soldItems) {
                            if (item.provenanceTier === 'local_oversupply') {
                                continue;
                            }
                            matchController.recordMarketDelivery(
                                planet.id,
                                item.commodity,
                                item.tons,
                                time.time,
                                competing,
                            );
                        }
                    }
                    telemetry?.onCargoSold?.(
                        systemId,
                        botIdForTelemetry,
                        planet.id,
                        sold.report.totalTonsSold,
                        sold.report.totalCredits,
                        hadCrossPlanet,
                        hadCrossSystem,
                    );
                }
                botState.carriedCargo = sold.remainingHolds.map(h => ({
                    commodity: h.commodity,
                    tons: h.tons,
                    ...(h.originPlanetId !== undefined ? { originPlanetId: h.originPlanetId } : {}),
                    ...(h.originSystemId !== undefined ? { originSystemId: h.originSystemId } : {}),
                }));
            }

            // 2. Sync real depleted flight ammo back to botState before shopping/refilling in ffa_mega,
            // then buy Conquest/Sol-Hub outfits, sells & hull upgrades
            if (isMega) {
                syncBotLiveAmmoOnDock(botState, selfOutfits, selfShipData, gameData);
            }
            const rosterBot = botState.botId
                ? matchController?.getRosterBot(botState.botId)
                : undefined;
            const unifiedShopWeights = isMega
                ? getUnifiedBrainWeightsForBot(botEntity, botState.botId, ruleset)
                : undefined;
            const useRlShopper = !unifiedShopWeights
                && isMega
                && shouldUseRlMacro(botEntity, botState.botId, ruleset);
            const elapsedMin = Math.max(0.5, time.time / 60_000);
            const liveCreditsPerMinNorm = Math.max(0.05, Math.min(1,
                (botState.gatheredCredits + 50_000) / elapsedMin / 150_000,
            ));
            const { hullUpgraded, outfitsBought } = unifiedShopWeights
                ? buyBotUpgradesWithUnifiedShopper({
                    botState,
                    tiers,
                    gameData,
                    systemId,
                    botId: botIdForTelemetry,
                    selfShipData,
                    selfProfile,
                    cargoCap,
                    planet,
                    isMega,
                    maxPurchases: rosterBot ? 8 : 1,
                    matchTimeRemainingNorm: 0.5,
                    creditsPerMinNorm: liveCreditsPerMinNorm,
                    weights: unifiedShopWeights,
                    telemetry,
                })
                : useRlShopper
                ? buyBotUpgradesWithNeuralShopper({
                    botState,
                    tiers,
                    gameData,
                    systemId,
                    botId: botIdForTelemetry,
                    selfShipData,
                    selfProfile,
                    cargoCap,
                    planet,
                    isMega,
                    maxPurchases: rosterBot ? 4 : 1,
                    weights: getMacroWeightsForBot(botEntity, botState.botId, ruleset),
                    telemetry,
                })
                : (isMega && getMegaHubSpec(planet.id))
                ? buyBotUpgradesAtMegaHubHeuristic({
                    botState,
                    gameData,
                    systemId,
                    botId: botIdForTelemetry,
                    planet,
                    isMega: true,
                    maxPurchases: rosterBot ? 4 : 1,
                    telemetry,
                })
                : buyBotUpgradesAtDock({
                    botState,
                    tiers,
                    gameData,
                    systemId,
                    botId: botIdForTelemetry,
                    maxPurchases: rosterBot ? 4 : 1,
                    telemetry,
                });
            botState.upgradePending = false;
            const postDockShip = resolveBotShipData(
                gameData,
                botState.factionGovt,
                botState.tier,
                botState.archetype,
                botState.shipId,
            );
            const postDockHullCost = hasMegaHubCatalog
                ? estimateNextMegaHubShipNetCost(gameData, postDockShip, botState.ownedOutfits, botState.botId)
                : (botState.tier + 1 < tiers.length ? upgradeCostForTier(botState.tier) : Infinity);
            const postDockMinCost = nextPurchaseCost(
                botState,
                tiers,
                gameData,
                hasMegaHubCatalog ? postDockHullCost : undefined,
            );
            const shopperDeferredUpgrade = !hullUpgraded
                && outfitsBought === 0
                && Number.isFinite(postDockMinCost)
                && botState.gatheredCredits >= postDockMinCost;

            const nextShipData = resolveBotShipData(
                gameData,
                botState.factionGovt,
                botState.tier,
                botState.archetype,
                botState.shipId,
            );

            // 3. Roster bots physically dock off-map, heal gradually at LANDED_REPAIR_RATE_PER_SEC,
            // and relaunch via stepConquestBotSpawning with upgraded hull/outfits and fast departure!
            if (rosterBot && matchController) {
                const curShieldRatio = hullUpgraded
                    ? 1
                    : (selfShield && selfShield.max > 0 ? selfShield.current / selfShield.max : 1);
                const curArmorRatio = hullUpgraded
                    ? 1
                    : (selfArmor && selfArmor.max > 0 ? selfArmor.current / selfArmor.max : 1);
                const startRatio = Math.min(curShieldRatio, curArmorRatio);
                const planetDanger = tactical!.planetDangerMap?.get(planet.id) ?? 0;
                const wasEscaping = reason === 'retreat'
                    || startRatio < 0.72
                    || planetDanger > selfProfile.combatRating * 0.90;

                const hasUnsellableOriginCargo = totalCarriedCargoTons(botState) > 0;
                const links = conquestLinksFor(systemId, ruleset);
                let preferredJumpSystem: string | undefined;
                if (wasEscaping || hasUnsellableOriginCargo) {
                    preferredJumpSystem = pickCommittedJumpDestination(
                        systemId,
                        botState,
                        brain,
                        botIdx,
                        isFfa,
                        false,
                        true,
                        ruleset,
                    );
                }

                // Decide post-undock strategic mode (avoiding camping the same planet!)
                const botFaction = conquestFactionFromGovt(botState.factionGovt);
                const raidMinTier = personality === 'curious'
                    ? 1
                    : personality === 'upgrader'
                        ? 3
                        : 2;
                const raidChance = personality === 'raider'
                    ? 0.75
                    : personality === 'curious'
                        ? 0.65
                        : personality === 'guardian'
                            ? (sectorOwner !== botFaction ? 0.50 : 0.20)
                            : personality === 'upgrader'
                                ? 0.35
                                : 0.55;

                let nextMode: ConquestBotMode = 'gather';
                if (hasUnsellableOriginCargo && preferredJumpSystem) {
                    nextMode = 'haul';
                } else if (wasEscaping) {
                    // Escape to another system if hot or single-planet; otherwise relocate to another planet!
                    const otherSafePlanet = pickBestSafePlanet({
                        systemPlanets,
                        posX: planet.position.x,
                        posY: planet.position.y,
                        tactical: tactical!,
                        selfRating: selfProfile.combatRating,
                        avoidPlanetId: planet.id,
                        selfProtection,
                    });
                    nextMode = otherSafePlanet && !sameResourceId(otherSafePlanet.id, planet.id)
                        ? 'harvest'
                        : (preferredJumpSystem ? 'jump_escape' : 'gather');
                } else if (
                    botState.tier >= raidMinTier
                    && links.length > 0
                    && Math.random() < raidChance
                ) {
                    nextMode = 'raid';
                } else if (
                    botState.tier >= 2
                    && tactical!.bestWinnableTargetUuid
                    && !retreatRecommended
                ) {
                    nextMode = 'attack';
                } else {
                    // Alternate between asteroid mining and planetary harvesting across planets!
                    const hasOtherPlanet = systemPlanets.some(p => p.canLand && !sameResourceId(p.id, planet.id));
                    const preferHarvest = hasOtherPlanet && (
                        asteroids.length < 3
                        || personality === 'upgrader'
                        || personality === 'curious'
                        || (botState.tier % 2 === 1)
                    );
                    nextMode = preferHarvest ? 'harvest' : 'gather';
                }

                const dockedSnapshot: ConquestBotState = {
                    ...botState,
                    mode: nextMode,
                    lastModeSwitchAt: time.time,
                    upgradePending: false,
                };
                delete dockedSnapshot.repairingUntil;

                const dockedState: ConquestDockedBotState = {
                    planetId: planet.id,
                    planetName: planet.name,
                    planetPos: [planet.position.x, planet.position.y],
                    planetRadius: planet.radius,
                    systemId,
                    dockedAt: time.time,
                    dockedElapsedMs: 0,
                    hullUpgraded,
                    startHealthRatio: selfHealthRatio,
                    shieldRatio: curShieldRatio,
                    armorRatio: curArmorRatio,
                    // Do NOT force an escape jump when `nextMode === 'harvest'` chose another safe planet!
                    escapeAfterUndock: nextMode === 'jump_escape' || hasUnsellableOriginCargo,
                    nextMode,
                    preferredJumpSystem,
                    postUndockCooldownMs: shopperDeferredUpgrade ? 25_000 : 10_000,
                    botState: dockedSnapshot,
                    memoryByPilotKey: cloneActiveBotPilotMemory(brain.memoryByPilotKey, time.time),
                };
                const dockedOk = matchController.dockRosterBot(
                    rosterBot.botId,
                    botUuid,
                    dockedState,
                    nextShipData?.id,
                );
                if (dockedOk) {
                    telemetry?.onBotDocked?.(
                        systemId,
                        rosterBot.botId,
                        planet.id,
                        selfHealthRatio,
                        reason,
                        time.time,
                    );
                    entities.delete(botUuid);
                    return true;
                }
                return false;
            }

            // 4. Standalone / non-roster test entity fallback: apply hull/outfits in place!
            if (nextShipData && (hullUpgraded || botState.ownedOutfits || botState.soldStockOutfits || botState.ammoOverrides)) {
                shipComp.id = nextShipData.id;
                applyConquestBotHullAndOutfitsSync(
                    botEntity,
                    nextShipData,
                    botState.ownedOutfits,
                    gameData,
                    {
                        name: `${botState.callsign} (${nextShipData.name})`,
                        setShipComponent: true,
                        restoreHealth: hullUpgraded,
                        soldStockOutfits: botState.soldStockOutfits,
                        ammoOverrides: botState.ammoOverrides,
                    },
                );
                tactical!.lastObservedHp =
                    (botEntity.components.get(ShieldComponent)?.current ?? 0)
                    + (botEntity.components.get(ArmorComponent)?.current ?? 0);
                tactical!.selfProfile = undefined;
            }
            movement.position = new Position(planet.position.x, planet.position.y);
            const launchBearing = Math.random() * 2 * Math.PI;
            movement.rotation = new Angle(launchBearing);
            movement.velocity = new Vector(
                Math.sin(launchBearing) * 45,
                -Math.cos(launchBearing) * 45,
            );
            brain.avoidPlanetId = planet.id;
            brain.avoidPlanetUntil = time.time + 15_000;
            const canUpgradeAgain = Number.isFinite(postDockHullCost)
                && botState.gatheredCredits >= postDockHullCost;
            if (canUpgradeAgain) {
                switchBotMode(botState, 'gather', false, brain);
            } else if (tactical!.bestWinnableTargetUuid && !retreatRecommended) {
                switchBotMode(botState, 'attack', false, brain);
                targetComp.target = tactical!.bestWinnableTargetUuid;
            } else {
                switchBotMode(botState, 'gather', false, brain);
            }
            return false;
        };

        const landingOnCooldown = brain.landingRetryAfter !== undefined
            && time.time < brain.landingRetryAfter;

        // Initiate an organic 800ms landing descent animation for roster bots
        // (interruptible by combat damage via CancelLandingOnDamageSystem).
        const beginBotDocking = (planet: ConquestSystemPlanet, reason: string): boolean => {
            if (
                !planet.canLand
                || inEnemyHomeSystem
                || landingOnCooldown
                || activeLanding?.phase === 'ascending'
                || isPlanetHostileToStatus(botEntity.components.get(ArenaProtectionComponent), planet.id)
            ) {
                return false;
            }
            const rosterBot = botState.botId
                ? matchController?.getRosterBot(botState.botId)
                : undefined;
            if (rosterBot && matchController) {
                clearBotHarvestBeam(botEntity, botUuid, runtime);
                disengageShip(targetComp, weapons);
                brain.pendingDockReason = reason;
                botEntity.components.set(LandingStateComponent, {
                    phase: 'descending' as const,
                    planetId: planet.id,
                    planetUuid: planet.uuid ?? `planet ${planet.id}`,
                    planetX: planet.position.x,
                    planetY: planet.position.y,
                    startX: movement.position.x,
                    startY: movement.position.y,
                    startedAt: time.time,
                    elapsedMs: 0,
                    durationMs: BOT_LANDING_DESCENT_DURATION_MS,
                });
                return true;
            }
            return performBotDocking(planet, reason);
        };

        // Finalize docking once an uninterrupted bot landing descent finishes.
        if (activeLanding?.phase === 'descending' && activeLanding.elapsedMs >= activeLanding.durationMs) {
            const dockPlanet = systemPlanets.find(p => sameResourceId(p.id, activeLanding.planetId))
                ?? closestPlanet;
            const dockReason = brain.pendingDockReason ?? 'trade_dock';
            delete brain.pendingDockReason;
            botEntity.components.delete(LandingStateComponent);
            if (!isPlanetHostileToStatus(botEntity.components.get(ArenaProtectionComponent), dockPlanet.id)) {
                performBotDocking(dockPlanet, dockReason);
            }
            continue;
        }

        // Helper: attempt hyperjump with jump-cancel anti-loop evasion backoff!
        const executeJumpToward = (
            destSystem: string,
            arrivalMode: ConquestBotMode,
            minDist: number,
            isEscaping: boolean,
        ) => {
            clearBotHarvestBeam(botEntity, botUuid, runtime);
            if (targetComp.target !== undefined) targetComp.target = undefined;
            brain.jumpDestination = destSystem;
            brain.jumpArrivalMode = arrivalMode;

            const retryBlocked = brain.jumpRetryAfter !== undefined
                && time.time < brain.jumpRetryAfter;
            const distFromOrigin = distanceFromSystemOrigin(movement.position);
            const jumpHeading = conquestJumpAngle(systemId, destSystem);

            if (retryBlocked || distFromOrigin < minDist) {
                // Boost away from threats/origin with Context Steering evasion — NEVER sit still!
                steerBotWithContextEvasion({
                    botUuid,
                    botState,
                    movement,
                    physics,
                    shipData: selfShipData,
                    projectiles,
                    ships,
                    runtime,
                    entities,
                    nowMs: time.time,
                    isFfa,
                    isMega,
                    selfRating: selfProfile.combatRating,
                    desiredHeadingRad: jumpHeading.angle,
                    evadeHostiles: isEscaping || retreatRecommended,
                    hostileAvoidRadius: isEscaping ? 780 : 560,
                    pureHeading: true,
                });
                return;
            }
            initiateShipJump(botEntity, systemId, destSystem, time.time, false, isMega ? 'ffa_mega' : undefined);
        };

        if (isMega) {
            const resolvedModel = resolveBotAiModel(botEntity, botState.botId, ruleset);
            if (botState.aiModel !== resolvedModel) {
                botState.aiModel = resolvedModel;
            }
            const rb = botState.botId ? matchController?.getRosterBot(botState.botId) : undefined;
            if (rb && rb.aiModel !== resolvedModel) {
                rb.aiModel = resolvedModel;
            }
        }

        activeMarketBotState = botState;

        // Unified End-to-End Zero-STE Pure-BitNet Brain (`unified_ffa_w1a1_v1`)
        // Directly drives flight, weapons, docking, and harvesting in one shared trunk!
        const unifiedWeights = isMega
            ? getUnifiedBrainWeightsForBot(botEntity, botState.botId, ruleset)
            : undefined;
        if (unifiedWeights) {
            // 1) Physical magnetic tractor pull & cargo ore pickup (identical to legacy bots)
            tractorScoopAndSelectBestOre({
                botEntity,
                botUuid,
                botState,
                brain,
                movement,
                selfOutfits,
                ores,
                ships,
                entities,
                cargoCap,
                carriedTons,
                systemId,
                botIdForTelemetry,
                nowMs: time.time,
                deltaSec: time.delta_s,
                isFfa,
                selfRogue,
                scanRadius: 450,
                highValueOnly: false,
                telemetry,
            });
            const curCarriedTons = totalCarriedCargoTons(botState);
            const curEstCargoCredits = estimateCarriedCargoValue(botState);

            const nextHullCost = nextHullUpgradeCost;
            const uRes = stepUnifiedBrainControl({
                botEntity,
                botUuid,
                botKey: botIdForTelemetry,
                botState,
                brain,
                movement,
                physics,
                weapons,
                selfOutfits,
                selfProfile,
                selfShield,
                selfArmor,
                targetComp,
                tactical,
                projectiles,
                asteroids,
                ores,
                systemPlanets,
                cargoCap,
                carriedTons: curCarriedTons,
                estimatedCargoCredits: curEstCargoCredits,
                nextHullCost,
                minOutfitCost: minUpgradeCost,
                ffaRankNorm: 0.5,
                nowMs: time.time,
                marketMultiplierForPlanet: provenanceMarketMultiplierForPlanet,
                veinReserves,
                selfShipData,
                entities,
                gameData,
                weights: unifiedWeights,
                tickFlat: ensureTickFlat(),
                ensureShipSummaries,
            });
            const vxNow = movement.velocity.x;
            const vyNow = movement.velocity.y;
            const speed = Math.sqrt(vxNow * vxNow + vyNow * vyNow);
            let didHarvestOrLand = false;
            if (uRes.wantLandOrHarvest) {
                // 2) Try docking at any in-range inhabited landable planet (exact same dockRadius = radius + 75 as legacy bots)
                if (!landingOnCooldown) {
                    let dockPlanet: ConquestSystemPlanet | undefined;
                    for (let pi = 0; pi < systemPlanets.length; pi++) {
                        const pl = systemPlanets[pi]!;
                        if (!pl.canLand || !pl.inhabited) continue;
                        const landR = pl.radius + 75;
                        if (wrappedDistSq(posX, posY, pl.position.x, pl.position.y) <= landR * landR) {
                            dockPlanet = pl;
                            break;
                        }
                    }
                    if (dockPlanet && beginBotDocking(dockPlanet, curCarriedTons > 0 ? 'trade_dock' : 'unified_dock')) {
                        didHarvestOrLand = true;
                    }
                }
                // 3) Otherwise try orbital harvesting if near an uninhabited harvest planet
                if (!didHarvestOrLand && curCarriedTons < cargoCap && speed < HARVEST_MAX_SPEED) {
                    const underFire = tactical.lastDamagedAt !== undefined
                        && (time.time - tactical.lastDamagedAt) < 1_500;
                    if (!underFire) {
                        let harvPlanet: ConquestSystemPlanet | undefined;
                        for (let pi = 0; pi < systemPlanets.length; pi++) {
                            const pl = systemPlanets[pi]!;
                            if (pl.isStation || pl.inhabited) continue;
                            if (isBotShelteredFromExtractionBody(posX, posY, pl.position, systemPlanets)) {
                                continue;
                            }
                            const maxR = planetaryHarvestMaxRange(pl.radius);
                            if (wrappedDistSq(posX, posY, pl.position.x, pl.position.y) <= maxR * maxR) {
                                harvPlanet = pl;
                                break;
                            }
                        }
                        if (harvPlanet) {
                            const spec = planetaryHarvestYieldForPlanet(
                                harvPlanet.id,
                                systemId,
                                harvPlanet.name,
                                harvPlanet.inhabited,
                            );
                            const existingBeam = botEntity.components.get(HarvestBeamStateComponent);
                            let veinStatus = veinReserves?.getVeinStatus(harvPlanet.id, time.time);
                            let interval = harvestIntervalMs(selfOutfits, veinStatus?.intervalMultiplier ?? 1);
                            const dtMs = Math.min(100, Math.max(0, time.delta_ms || 16));
                            const switchedHarvPlanet = Boolean(
                                existingBeam?.active && !sameResourceId(existingBeam.planetId, harvPlanet.id),
                            );
                            let accum = (switchedHarvPlanet ? 0 : (runtime.botHarvestAccumMsByBot.get(botUuid) ?? 0)) + dtMs;
                            let extracted = 0;
                            while (accum >= interval && totalCarriedCargoTons(botState) < cargoCap) {
                                accum -= interval;
                                const added = addBotCargo(
                                    botState,
                                    spec.name,
                                    1,
                                    cargoCap,
                                    harvPlanet.id,
                                    systemId,
                                );
                                if (added <= 0) break;
                                extracted += added;
                                if (veinReserves) {
                                    veinStatus = veinReserves.consume(harvPlanet.id, added, time.time);
                                    interval = harvestIntervalMs(selfOutfits, veinStatus.intervalMultiplier);
                                }
                            }
                            runtime.botHarvestAccumMsByBot.set(botUuid, accum);
                            if (extracted > 0) {
                                telemetry?.onPlanetHarvested?.(
                                    systemId,
                                    botIdForTelemetry,
                                    harvPlanet.id,
                                    spec.name,
                                    extracted,
                                );
                            }
                            const progress = Math.min(1, Math.max(0, Math.round((accum / interval) * 20) / 20));
                            const veinState = veinStatus?.veinState ?? 'rich';
                            const planetUuid = harvPlanet.uuid ?? `planet ${harvPlanet.id}`;
                            if (
                                !existingBeam
                                || !existingBeam.active
                                || existingBeam.planetId !== harvPlanet.id
                                || existingBeam.progress !== progress
                                || existingBeam.veinState !== veinState
                            ) {
                                botEntity.components.set(HarvestBeamStateComponent, {
                                    active: true,
                                    planetId: harvPlanet.id,
                                    planetUuid,
                                    commodity: spec.name,
                                    rarity: spec.rarity,
                                    progress,
                                    veinState,
                                });
                            }
                            didHarvestOrLand = true;
                        }
                    }
                }
            }
            if (!didHarvestOrLand) {
                clearBotHarvestBeam(botEntity, botUuid, runtime);
            }
            continue;
        }

        // Optional Phase-0 teacher demo recorder (unset in production -> zero overhead)
        const teacherRec = isMega ? getUnifiedTeacherRecorder() : undefined;
        if (teacherRec) {
            ensureShipSummaries();
            const nextHullCost = isMega
                ? estimateNextMegaHubShipNetCost(gameData, selfShipData, botState.ownedOutfits, botState.botId)
                : (botState.tier + 1 < tiers.length ? upgradeCostForTier(botState.tier) : Infinity);
            const shR = selfShield && selfShield.max > 0 ? selfShield.current / selfShield.max : 1;
            const arR = selfArmor && selfArmor.max > 0 ? selfArmor.current / selfArmor.max : 1;
            const packed = packUnifiedFfaObservation({
                botEntity,
                botUuid,
                botState,
                brain,
                movement,
                physics,
                weapons,
                outfits: selfOutfits,
                selfProfile,
                selfShieldRatio: shR,
                selfArmorRatio: arR,
                cargoCap,
                carriedTons,
                estimatedCargoCredits,
                nextHullCost,
                minOutfitCost: minUpgradeCost,
                nowMs: time.time,
                ffaRankNorm: 0.5,
                hostileShips: tacticalShipScratch,
                projectiles,
                asteroids,
                ores,
                systemPlanets,
                planetDangerMap: tactical.planetDangerMap,
                marketMultiplierForPlanet: provenanceMarketMultiplierForPlanet,
                dyingHazards: dyingShipHazardsScratch,
                currentTargetUuid: targetComp.target,
                entities,
                gameData,
            });
            const isLandingNow = Boolean(botEntity.components.get(LandingStateComponent)?.phase === 'descending');
            const isHarvNow = Boolean(botEntity.components.get(HarvestBeamStateComponent)?.active);
            teacherRec({
                botId: botIdForTelemetry,
                botUuid,
                nowMs: time.time,
                obs: packed.obs,
                movement,
                physics,
                weapons,
                gameData,
                isLanding: isLandingNow,
                isHarvesting: isHarvNow,
                totalNetWorth: computeBotTotalNetWorth(botState, estimatedCargoCredits),
                mode: botState.mode,
            });
        }

        const useRlMacro = isMega && shouldUseRlMacro(botEntity, botState.botId, ruleset);
        const useRlMiner = isMega && shouldUseRlMiner(botEntity, botState.botId, ruleset);

        // In ffa_mega RL mode, let Head A (Macro-Strategist MLP, 2 Hz staggered) choose
        // strategic mode (mine safe vs rich inner-ring, scoop loot, orbit-harvest, dock,
        // attack weak target, or retreat) — keeping a hard critical-HP survival floor!
        let rlMacroActive = false;
        if (useRlMacro && botState.mode !== 'jump_escape') {
            if (selfHealthRatio < 0.25 && botState.mode !== 'retreat') {
                enterRetreat('low_hp');
            } else {
                rlMacroActive = stepRlMacroDecision({
                    botEntity,
                    botUuid,
                    botState,
                    brain,
                    movement,
                    tactical,
                    selfProfile,
                    selfShield,
                    selfArmor,
                    selfOutfits,
                    asteroids,
                    ores,
                    systemPlanets,
                    cargoCap,
                    carriedTons,
                    estimatedCargoCredits,
                    minUpgradeCost,
                    nowMs: time.time,
                    targetComp,
                    weapons,
                    systemId,
                    botIdForTelemetry,
                    macroWeights: getMacroWeightsForBot(botEntity, botState.botId, ruleset),
                    telemetry,
                    marketMultiplierForPlanet: provenanceMarketMultiplierForPlanet,
                    switchBotMode,
                    clearHarvestBeam: () => clearBotHarvestBeam(botEntity, botUuid, runtime),
                    enterRetreat,
                    ensureShipSummaries,
                });
            }
        }

        // Global strategic threat override: if hurt or threatened by a stronger ship
        // while in any non-retreat / non-jump_escape mode, immediately flee!
        if (
            !rlMacroActive
            && retreatRecommended
            && botState.mode !== 'retreat'
            && botState.mode !== 'jump_escape'
        ) {
            enterRetreat(selfHealthRatio < 0.45 ? 'low_hp' : 'stronger_threat');
        }

        const effectiveAttackerRating = isFfa
            ? selfProfile.combatRating
            : selfProfile.combatRating
                + Math.max(0, (tactical.localAllyRating ?? selfProfile.combatRating) - selfProfile.combatRating) * 0.65;

        // Rogue opportunist/traitor immediately switches to attack if spotting a winnable target
        if (
            !isFfa
            && selfRogue
            && !retreatRecommended
            && botState.mode !== 'retreat'
            && botState.mode !== 'jump_escape'
            && botState.mode !== 'attack'
            && tactical.bestWinnableTargetUuid
        ) {
            clearBotHarvestBeam(botEntity, botUuid, runtime);
            switchBotMode(botState, 'attack', true, brain);
            targetComp.target = tactical.bestWinnableTargetUuid;
            telemetry?.onAttackInitiated?.(
                systemId,
                botIdForTelemetry,
                effectiveAttackerRating,
                tactical.bestWinnableTargetRating ?? 0,
                tactical.bestWinnableTargetHpRatio ?? 1,
                tactical.bestWinnableTargetDist ?? 0,
            );
        }

        const freeCargoSpace = Math.max(0, cargoCap - carriedTons);
        const hasStrongerThreatNearby =
            (tactical.strongestImmediateThreatRating ?? 0) > selfProfile.combatRating * 1.1
            || (
                (tactical.strongestThreatRating ?? 0) > selfProfile.combatRating * 1.1
                && (tactical.strongestThreatDist ?? Infinity) <= 1_100
            );

        switch (botState.mode) {
            case 'jump_escape': {
                const dest = pickCommittedJumpDestination(systemId, botState, brain, botIdx, isFfa, false, false, ruleset);
                if (!dest) {
                    switchBotMode(botState, 'gather', true, brain);
                    break;
                }
                executeJumpToward(dest, brain.jumpArrivalMode ?? 'gather', BOT_ESCAPE_JUMP_DISTANCE, true);
                break;
            }

            case 'retreat': {
                clearBotHarvestBeam(botEntity, botUuid, runtime);
                if (targetComp.target !== undefined) targetComp.target = undefined;

                const canDockInCurrentSystem = !inEnemyHomeSystem && (isFfa || systemId === botState.homeSystem);
                const safePlanet = canDockInCurrentSystem
                    ? pickBestSafePlanet({
                        systemPlanets,
                        posX,
                        posY,
                        tactical,
                        selfRating: selfProfile.combatRating,
                        avoidPlanetId: brain.avoidPlanetId,
                        selfProtection,
                    })
                    : undefined;

                // If in enemy territory (Team Conquest) OR all local planets are hot/camped OR
                // healthy enough and harassed out of a system dominated by stronger predators -> jump out!
                const shouldJumpOut = !safePlanet
                    || inEnemyHomeSystem
                    || (!isFfa && systemId !== botState.homeSystem)
                    || (
                        selfHealthRatio >= 0.70
                        && brain.avoidPlanetId !== undefined
                        && sameResourceId(safePlanet.id, brain.avoidPlanetId)
                    );

                if (shouldJumpOut) {
                    const escapeDest = pickCommittedJumpDestination(
                        systemId,
                        botState,
                        brain,
                        botIdx,
                        isFfa,
                        !isFfa,
                        false,
                        ruleset,
                    );
                    if (escapeDest) {
                        if (botState.squadLeaderUuid === botUuid) {
                            rallySquadRetreat(botUuid, botState.squadId);
                        }
                        executeJumpToward(
                            escapeDest,
                            !isFfa && escapeDest === botState.homeSystem ? 'retreat' : 'gather',
                            BOT_ESCAPE_JUMP_DISTANCE,
                            true,
                        );
                        break;
                    }
                }

                // Route to the safest landable planet in-system to dock & heal gradually!
                const destPlanet = safePlanet ?? (
                    canDockInCurrentSystem
                    && closestPlanet.canLand
                    && !isPlanetHostileToStatus(selfProtection, closestPlanet.id)
                        ? closestPlanet
                        : undefined
                );
                if (!destPlanet) {
                    // No landable/friendly planet and no jump link: evade defensively away from threats!
                    steerBotWithContextEvasion({
                        botUuid,
                        botState,
                        movement,
                        physics,
                        shipData: selfShipData,
                        projectiles,
                        ships,
                        runtime,
                        entities,
                        nowMs: time.time,
                        isFfa,
                        isMega,
                        selfRating: selfProfile.combatRating,
                        desiredHeadingRad: movement.rotation.angle,
                        evadeHostiles: true,
                        hostileAvoidRadius: 720,
                        pureHeading: true,
                    });
                    break;
                }
                brain.retreatPlanetId = destPlanet.id;
                const destDistSq = wrappedDistSq(posX, posY, destPlanet.position.x, destPlanet.position.y);
                const dockRadius = destPlanet.radius + 75;
                const underFire = tactical.lastDamagedAt !== undefined
                    && (time.time - tactical.lastDamagedAt) < REPAIR_COMBAT_COOLDOWN_MS;

                if (destDistSq > dockRadius * dockRadius) {
                    delete botState.repairingUntil;
                    const toPlanetRad = headingFromVector(
                        wrappedDelta(posX, destPlanet.position.x),
                        wrappedDelta(posY, destPlanet.position.y),
                    );
                    steerBotWithContextEvasion({
                        botUuid,
                        botState,
                        movement,
                        physics,
                        shipData: selfShipData,
                        projectiles,
                        ships,
                        runtime,
                        entities,
                        nowMs: time.time,
                        isFfa,
                        isMega,
                        selfRating: selfProfile.combatRating,
                        desiredHeadingRad: toPlanetRad,
                        targetPos: destPlanet.position,
                        fullThrust: true,
                        evadeHostiles: true,
                        hostileAvoidRadius: 720,
                    });
                    break;
                }

                // Inside planet perimeter:
                // Never heal or vanish into dock while actively taking fire (< 3.0s cooldown)
                // or recovering from a damage-interrupted landing descent!
                if (underFire || landingOnCooldown) {
                    delete botState.repairingUntil;
                    // If being shot right on top of a planet by a stronger enemy, boost out & escape!
                    const nearestStrongRating = Math.max(
                        tactical.strongestImmediateThreatRating ?? 0,
                        tactical.strongestThreatRating ?? 0,
                    );
                    const nearestStrongDist = Math.min(
                        tactical.strongestImmediateThreatDist ?? Infinity,
                        tactical.strongestThreatDist ?? Infinity,
                    );
                    const strongPursuerNearby = nearestStrongRating > selfProfile.combatRating * 1.15
                        && nearestStrongDist < 600;
                    if (strongPursuerNearby && (conquestLinksFor(systemId, ruleset).length > 0 || systemPlanets.length > 1) && isFfa) {
                        brain.avoidPlanetId = destPlanet.id;
                        brain.avoidPlanetUntil = time.time + 20_000;
                        const otherSafe = pickBestSafePlanet({
                            systemPlanets,
                            posX,
                            posY,
                            tactical,
                            selfRating: selfProfile.combatRating,
                            avoidPlanetId: destPlanet.id,
                            selfProtection,
                        });
                        if (otherSafe && !sameResourceId(otherSafe.id, destPlanet.id)) {
                            brain.retreatPlanetId = otherSafe.id;
                        }
                    }
                    // Evade defensively around the planet while waiting out hitstun
                    const relX = wrappedDelta(destPlanet.position.x, posX);
                    const relY = wrappedDelta(destPlanet.position.y, posY);
                    const orbitRad = (relX * relX + relY * relY) > 1
                        ? Math.atan2(relX, -relY) + Math.PI * 0.5
                        : Math.PI * 0.5;
                    steerBotWithContextEvasion({
                        botUuid,
                        botState,
                        movement,
                        physics,
                        shipData: selfShipData,
                        projectiles,
                        ships,
                        runtime,
                        entities,
                        nowMs: time.time,
                        isFfa,
                        isMega,
                        selfRating: selfProfile.combatRating,
                        desiredHeadingRad: orbitRad,
                        evadeHostiles: true,
                        hostileAvoidRadius: 650,
                        pureHeading: true,
                    });
                    break;
                }

                // Out of combat at a safe planet -> initiate interruptible landing descent for gradual repair!
                if (botState.botId && matchController?.getRosterBot(botState.botId)) {
                    beginBotDocking(destPlanet, 'retreat');
                    break;
                }

                // Standalone / non-roster entity gradual orbital repair fallback
                if (botState.repairingUntil === undefined) {
                    botState.repairingUntil = time.time + CONQUEST_REPAIR_DWELL_MS;
                }
                const dtRepair = time.delta_s > 0 ? Math.min(1, time.delta_s) : 0.016;
                const rampFraction = LANDED_REPAIR_RATE_PER_SEC * dtRepair;
                if (selfShield && selfShield.current < selfShield.max) {
                    selfShield.current = Math.min(
                        selfShield.max,
                        selfShield.current + selfShield.max * rampFraction,
                    );
                }
                if (selfArmor && selfArmor.current < selfArmor.max) {
                    selfArmor.current = Math.min(
                        selfArmor.max,
                        selfArmor.current + selfArmor.max * rampFraction,
                    );
                }
                tactical.lastObservedHp = (selfShield?.current ?? 0) + (selfArmor?.current ?? 0);

                const dwellComplete = time.time >= botState.repairingUntil;
                const nextHealthRatio = selfMaxHp > 0
                    ? ((selfShield?.current ?? 0) + (selfArmor?.current ?? 0)) / selfMaxHp
                    : 1;
                if (dwellComplete && nextHealthRatio >= 0.95) {
                    if (selfShield) selfShield.current = selfShield.max;
                    if (selfArmor) selfArmor.current = selfArmor.max;
                    tactical.lastObservedHp = (selfShield?.current ?? 0) + (selfArmor?.current ?? 0);
                    delete botState.repairingUntil;
                    tactical.retreatCooldownUntil = time.time + 5_000;
                    switchBotMode(botState, 'gather', true, brain);
                    break;
                }
                steerTowardPoint(movement, destPlanet.position, physics, { standoff: 60 });
                break;
            }

            case 'haul': {
                clearBotHarvestBeam(botEntity, botUuid, runtime);
                disengageShip(targetComp, weapons);

                // If nothing left to sell AND cannot afford any remaining hull/outfit upgrade (or on post-undock cooldown), resume gathering
                if (
                    carriedTons <= 0
                    && (!Number.isFinite(minUpgradeCost)
                        || botState.gatheredCredits < minUpgradeCost
                        || landingOnCooldown)
                ) {
                    switchBotMode(botState, 'gather', true, brain);
                    break;
                }

                // Never dock/trade on the rival faction's homeworld in Team Conquest — jump out toward home!
                let destPlanet: ConquestSystemPlanet | undefined;
                if (!inEnemyHomeSystem) {
                    destPlanet = brain.haulPlanetId
                        ? systemPlanets.find(p => p.canLand && sameResourceId(p.id, brain.haulPlanetId!))
                        : undefined;
                    if (
                        destPlanet
                        && (
                            !isPlanetSafeForBot(destPlanet, tactical, selfProfile.combatRating)
                            || isPlanetHostileToStatus(selfProtection, destPlanet.id)
                            || (carriedTons > 0 && sellableCargoTonsAtPlanet(botState, destPlanet.id) <= 0)
                            || (isMega && carriedTons > 0 && hasLocalOversupplyCargoForPlanet(botState, destPlanet, systemPlanets, true))
                        )
                    ) {
                        destPlanet = undefined;
                    }
                    if (!destPlanet) {
                        destPlanet = pickBestSafePlanet({
                            systemPlanets,
                            posX,
                            posY,
                            tactical,
                            selfRating: selfProfile.combatRating,
                            avoidPlanetId: carriedTons <= 0 ? brain.avoidPlanetId : undefined,
                            requireSellableForBot: carriedTons > 0 ? botState : undefined,
                            isMega,
                            marketMultiplierForPlanet: rawMarketMultiplierForPlanet,
                            selfProtection,
                        });
                    }
                }

                if (!destPlanet) {
                    // In enemy homeworld, or no safe/valid destination planet in this system
                    // (e.g. single-planet system holding origin-planet cargo) -> jump cross-system!
                    const tradeJumpDest = pickCommittedJumpDestination(
                        systemId,
                        botState,
                        brain,
                        botIdx,
                        isFfa,
                        inEnemyHomeSystem,
                        false,
                        ruleset,
                    );
                    if (tradeJumpDest) {
                        executeJumpToward(tradeJumpDest, 'haul', BOT_ESCAPE_JUMP_DISTANCE, inEnemyHomeSystem);
                        break;
                    }
                    if (inEnemyHomeSystem || !closestPlanet.canLand) {
                        switchBotMode(botState, 'gather', true, brain);
                        break;
                    }
                    // No adjacent corridor links available: fall back to closest landable friendly planet
                    destPlanet = closestPlanet;
                }

                brain.haulPlanetId = destPlanet.id;
                const destDistSq = wrappedDistSq(posX, posY, destPlanet.position.x, destPlanet.position.y);
                const dockRadius = destPlanet.radius + 75;
                if (destDistSq <= dockRadius * dockRadius && !landingOnCooldown) {
                    beginBotDocking(destPlanet, carriedTons > 0 ? 'trade_dock' : 'upgrade_dock');
                    break;
                }

                const toDestRad = headingFromVector(
                    wrappedDelta(posX, destPlanet.position.x),
                    wrappedDelta(posY, destPlanet.position.y),
                );
                steerBotWithContextEvasion({
                    botUuid,
                    botState,
                    movement,
                    physics,
                    shipData: selfShipData,
                    projectiles,
                    ships,
                    runtime,
                    entities,
                    nowMs: time.time,
                    isFfa,
                    isMega,
                    selfRating: selfProfile.combatRating,
                    desiredHeadingRad: toDestRad,
                    targetPos: destPlanet.position,
                    fullThrust: destDistSq > (dockRadius + 140) * (dockRadius + 140),
                    evadeHostiles: true,
                    hostileAvoidRadius: 560,
                });
                break;
            }

            case 'harvest': {
                disengageShip(targetComp, weapons);

                // Never orbit-harvest rival homeworld planets in Team Conquest!
                if (inEnemyHomeSystem) {
                    clearBotHarvestBeam(botEntity, botUuid, runtime);
                    switchBotMode(botState, carriedTons > 0 ? 'haul' : 'gather', false, brain);
                    break;
                }

                // Ready to haul & sell (cargo >= 70% full, rare/jackpot loot, or enough for upgrade)?
                const harvestCanCreditUpgrade = !landingOnCooldown
                    && Number.isFinite(minUpgradeCost)
                    && botState.gatheredCredits >= minUpgradeCost;
                if (
                    cargoFillRatio >= 0.70
                    || hasHighValueCargo(botState)
                    || harvestCanCreditUpgrade
                    || (carriedTons > 0 && botState.gatheredCredits + estimatedCargoCredits >= minUpgradeCost)
                ) {
                    clearBotHarvestBeam(botEntity, botUuid, runtime);
                    botState.upgradePending = Number.isFinite(nextHullUpgradeCost)
                        && botState.gatheredCredits >= nextHullUpgradeCost;
                    switchBotMode(botState, 'haul', false, brain);
                    break;
                }

                // Opportunistic winnable engagement while harvesting (Tier 2+ non-upgraders,
                // or any Tier 1+ bot recognizing a remembered grudge target within 1,200u!)
                const harvestGrudgeEngage = Boolean(
                    tactical.bestWinnableTargetHasGrudge
                    && selfEffectiveTier >= 1
                    && (tactical.bestWinnableTargetDist ?? Infinity) <= CONQUEST_BOT_MEMORY_REENGAGE_RADIUS,
                );
                const harvestDisabledBounty = Boolean(
                    tactical.bestWinnableTargetIsDisabled
                    && selfEffectiveTier >= 1
                    && (tactical.bestWinnableTargetDist ?? Infinity) <= 700,
                );
                if (
                    tactical.bestWinnableTargetUuid
                    && (
                        harvestGrudgeEngage
                        || harvestDisabledBounty
                        || (
                            selfEffectiveTier >= 2
                            && personality !== 'upgrader'
                            && (tactical.bestWinnableTargetDist ?? Infinity) <= 700
                        )
                    )
                ) {
                    clearBotHarvestBeam(botEntity, botUuid, runtime);
                    switchBotMode(botState, 'attack', false, brain);
                    targetComp.target = tactical.bestWinnableTargetUuid;
                    telemetry?.onAttackInitiated?.(
                        systemId,
                        botIdForTelemetry,
                        effectiveAttackerRating,
                        tactical.bestWinnableTargetRating ?? 0,
                        tactical.bestWinnableTargetHpRatio ?? 1,
                        tactical.bestWinnableTargetDist ?? 0,
                    );
                    break;
                }

                // Opportunistically swoop in for nearby rare/jackpot loot drops when safe
                if (freeCargoSpace > 0 && !retreatRecommended && !hasStrongerThreatNearby && physics) {
                    const valuableOre = tractorScoopAndSelectBestOre({
                        botEntity,
                        botUuid,
                        botState,
                        brain,
                        movement,
                        selfOutfits,
                        ores,
                        ships,
                        entities,
                        cargoCap,
                        carriedTons,
                        systemId,
                        botIdForTelemetry,
                        nowMs: time.time,
                        deltaSec: time.delta_s,
                        isFfa,
                        selfRogue,
                        scanRadius: OPPORTUNISTIC_HIGH_VALUE_ORE_RADIUS,
                        highValueOnly: true,
                        telemetry,
                    });
                    if (valuableOre) {
                        steerBotTowardOrePickup({
                            botEntity,
                            botUuid,
                            botState,
                            movement,
                            physics,
                            shipData: selfShipData,
                            targetComp,
                            weapons,
                            projectiles,
                            ships,
                            runtime,
                            entities,
                            nowMs: time.time,
                            isFfa,
                            isMega,
                            selfRating: selfProfile.combatRating,
                            oreMov: valuableOre.movement,
                        });
                        break;
                    }
                }

                // Choose a safe uninhabited non-station extraction site to orbit-harvest
                let harvestPlanet = brain.harvestPlanetId
                    ? systemPlanets.find(p => !p.isStation && !p.inhabited && sameResourceId(p.id, brain.harvestPlanetId!))
                    : undefined;
                if (
                    harvestPlanet
                    && !isPlanetSafeForBot(harvestPlanet, tactical, selfProfile.combatRating)
                ) {
                    harvestPlanet = undefined;
                }
                if (!harvestPlanet) {
                    harvestPlanet = pickBestSafePlanet({
                        systemPlanets,
                        posX,
                        posY,
                        tactical,
                        selfRating: selfProfile.combatRating,
                        avoidPlanetId: brain.avoidPlanetId,
                        forHarvest: true,
                    });
                }
                if (!harvestPlanet) {
                    clearBotHarvestBeam(botEntity, botUuid, runtime);
                    switchBotMode(botState, 'gather', false, brain);
                    break;
                }

                brain.harvestPlanetId = harvestPlanet.id;
                const pdx = wrappedDelta(posX, harvestPlanet.position.x);
                const pdy = wrappedDelta(posY, harvestPlanet.position.y);
                const dist = Math.hypot(pdx, pdy);
                const orbitStandoff = Math.max(135, Math.min(185, harvestPlanet.radius + 75));
                const maxHarvestRange = planetaryHarvestMaxRange(harvestPlanet.radius);
                const speed = Math.hypot(movement.velocity.x, movement.velocity.y);
                const underFire = tactical.lastDamagedAt !== undefined
                    && (time.time - tactical.lastDamagedAt) < 1_500;
                const shelteredFromBody = isBotShelteredFromExtractionBody(
                    posX,
                    posY,
                    harvestPlanet.position,
                    systemPlanets,
                );

                // Approach & station-keep smoothly inside orbital harvest range
                steerBotWithContextEvasion({
                    botUuid,
                    botState,
                    movement,
                    physics,
                    shipData: selfShipData,
                    projectiles,
                    ships,
                    runtime,
                    entities,
                    nowMs: time.time,
                    isFfa,
                    isMega,
                    selfRating: selfProfile.combatRating,
                    desiredHeadingRad: headingFromVector(pdx, pdy),
                    targetPos: harvestPlanet.position,
                    standoff: orbitStandoff,
                    fullThrust: dist > maxHarvestRange + 80,
                    evadeHostiles: true,
                    hostileAvoidRadius: 520,
                });

                if (dist <= maxHarvestRange && speed < HARVEST_MAX_SPEED && !underFire && !shelteredFromBody) {
                    const spec = planetaryHarvestYieldForPlanet(
                        harvestPlanet.id,
                        systemId,
                        harvestPlanet.name,
                        harvestPlanet.inhabited,
                    );
                    const existingBeam = botEntity.components.get(HarvestBeamStateComponent);
                    const effectiveOutfits: OutfitsState | undefined = selfOutfits;
                    let veinStatus = veinReserves?.getVeinStatus(harvestPlanet.id, time.time);
                    let interval = harvestIntervalMs(effectiveOutfits, veinStatus?.intervalMultiplier ?? 1);
                    const dtMs = Math.min(100, Math.max(0, time.delta_ms || 16));
                    const switchedHarvestPlanet = Boolean(
                        existingBeam?.active && !sameResourceId(existingBeam.planetId, harvestPlanet.id),
                    );
                    let accum = (switchedHarvestPlanet ? 0 : (runtime.botHarvestAccumMsByBot.get(botUuid) ?? 0)) + dtMs;
                    let extracted = 0;

                    while (accum >= interval && totalCarriedCargoTons(botState) < cargoCap) {
                        accum -= interval;
                        const added = addBotCargo(
                            botState,
                            spec.name,
                            1,
                            cargoCap,
                            harvestPlanet.id,
                            systemId,
                        );
                        if (added <= 0) break;
                        extracted += added;
                        if (veinReserves) {
                            veinStatus = veinReserves.consume(harvestPlanet.id, added, time.time);
                            interval = harvestIntervalMs(effectiveOutfits, veinStatus.intervalMultiplier);
                        }
                    }
                    runtime.botHarvestAccumMsByBot.set(botUuid, accum);
                    if (extracted > 0) {
                        telemetry?.onPlanetHarvested?.(
                            systemId,
                            botIdForTelemetry,
                            harvestPlanet.id,
                            spec.name,
                            extracted,
                        );
                    }
                    const progress = Math.min(1, Math.max(0, Math.round((accum / interval) * 20) / 20));
                    const veinState = veinStatus?.veinState ?? 'rich';
                    const planetUuid = harvestPlanet.uuid ?? `planet ${harvestPlanet.id}`;
                    if (
                        !existingBeam
                        || !existingBeam.active
                        || existingBeam.planetId !== harvestPlanet.id
                        || existingBeam.progress !== progress
                        || existingBeam.veinState !== veinState
                    ) {
                        botEntity.components.set(HarvestBeamStateComponent, {
                            active: true,
                            planetId: harvestPlanet.id,
                            planetUuid,
                            commodity: spec.name,
                            rarity: spec.rarity,
                            progress,
                            veinState,
                        });
                    }
                } else {
                    clearBotHarvestBeam(botEntity, botUuid, runtime);
                }
                break;
            }

            case 'gather': {
                clearBotHarvestBeam(botEntity, botUuid, runtime);

                // 1. Check if ready to upgrade hull or sell cargo at a planet!
                const canAffordHull = !landingOnCooldown
                    && Number.isFinite(nextHullUpgradeCost)
                    && botState.gatheredCredits >= nextHullUpgradeCost;
                const canAffordPurchase = !landingOnCooldown
                    && Number.isFinite(minUpgradeCost)
                    && botState.gatheredCredits >= minUpgradeCost;
                const shouldDockAndTrade = canAffordHull
                    || canAffordPurchase
                    || cargoFillRatio >= 0.70
                    || hasHighValueCargo(botState)
                    || (carriedTons > 0 && botState.gatheredCredits + estimatedCargoCredits >= minUpgradeCost);

                if (shouldDockAndTrade) {
                    if (canAffordHull) {
                        botState.upgradePending = true;
                    }
                    if (inEnemyHomeSystem) {
                        // Never dock on rival homeworld — route back via 'haul' cross-system jump!
                        switchBotMode(botState, 'haul', false, brain);
                        break;
                    }
                    const dockTarget = pickBestSafePlanet({
                        systemPlanets,
                        posX,
                        posY,
                        tactical,
                        selfRating: selfProfile.combatRating,
                        avoidPlanetId: carriedTons <= 0 ? brain.avoidPlanetId : undefined,
                        requireSellableForBot: carriedTons > 0 ? botState : undefined,
                        isMega,
                        marketMultiplierForPlanet: rawMarketMultiplierForPlanet,
                        selfProtection,
                    });
                    // Direct dock check if already right on the planet (keeps single-step upgrade test crisp!)
                    if (
                        dockTarget
                        && !landingOnCooldown
                        && wrappedDistSq(posX, posY, dockTarget.position.x, dockTarget.position.y)
                            <= (dockTarget.radius + 75) * (dockTarget.radius + 75)
                    ) {
                        beginBotDocking(dockTarget, canAffordHull ? 'upgrade_dock' : 'trade_dock');
                        break;
                    }
                    // Route via 'haul' for multi-planet / cross-system delivery!
                    if (carriedTons > 0 || !canAffordHull) {
                        switchBotMode(botState, 'haul', false, brain);
                        break;
                    }
                    // Pure credit hull upgrade flight back to safe landable planet
                    const upgradePlanet = dockTarget ?? (closestPlanet.canLand ? closestPlanet : undefined);
                    if (!upgradePlanet) {
                        switchBotMode(botState, 'haul', false, brain);
                        break;
                    }
                    disengageShip(targetComp, weapons);
                    steerBotWithContextEvasion({
                        botUuid,
                        botState,
                        movement,
                        physics,
                        shipData: selfShipData,
                        projectiles,
                        ships,
                        runtime,
                        entities,
                        nowMs: time.time,
                        isFfa,
                        isMega,
                        selfRating: selfProfile.combatRating,
                        desiredHeadingRad: headingFromVector(
                            wrappedDelta(posX, upgradePlanet.position.x),
                            wrappedDelta(posY, upgradePlanet.position.y),
                        ),
                        targetPos: upgradePlanet.position,
                        fullThrust: true,
                        evadeHostiles: true,
                        hostileAvoidRadius: 560,
                    });
                    break;
                }

                // 2. Strength-gated opportunistic attack (NEVER suicide into stronger ships,
                // and Tier 0 Shuttles stay focused on gathering/upgrading!)
                const sightRadius = personality === 'upgrader' ? 1_100 : 1_450;
                const gatherGrudgeEngage = Boolean(
                    tactical.bestWinnableTargetHasGrudge
                    && selfEffectiveTier >= 1
                    && (tactical.bestWinnableTargetDist ?? Infinity) <= CONQUEST_BOT_MEMORY_REENGAGE_RADIUS,
                );
                const gatherDisabledBounty = Boolean(
                    tactical.bestWinnableTargetIsDisabled
                    && selfEffectiveTier >= 1
                    && (tactical.bestWinnableTargetDist ?? Infinity) <= 750,
                );
                if (
                    !rlMacroActive
                    && tactical.bestWinnableTargetUuid
                    && (
                        gatherGrudgeEngage
                        || gatherDisabledBounty
                        || (
                            !tactical.bestWinnableTargetIsDisabled
                            && (tactical.bestWinnableTargetDist ?? Infinity) <= sightRadius
                            && (
                                selfEffectiveTier >= 1
                                || (tactical.bestWinnableTargetHpRatio ?? 1) < 0.35
                            )
                            && (
                                personality !== 'upgrader'
                                || selfEffectiveTier >= 3
                                || (tactical.bestWinnableTargetDist ?? Infinity) <= 600
                            )
                        )
                    )
                ) {
                    switchBotMode(botState, 'attack', false, brain);
                    targetComp.target = tactical.bestWinnableTargetUuid;
                    telemetry?.onAttackInitiated?.(
                        systemId,
                        botIdForTelemetry,
                        effectiveAttackerRating,
                        tactical.bestWinnableTargetRating ?? 0,
                        tactical.bestWinnableTargetHpRatio ?? 1,
                        tactical.bestWinnableTargetDist ?? 0,
                    );
                    break;
                }

                // 3. Physically pull (damped tractor field) and scoop nearby floating Ore / Salvage
                // into `carriedCargo`, prioritizing high-value rare/jackpot drops & forward arc!
                const oreScanRadius = brain.rlGatherPreference === 'scoop'
                    ? 1_200
                    : Math.max(
                        OPPORTUNISTIC_HIGH_VALUE_ORE_RADIUS,
                        personality === 'curious' ? 950 : 620,
                    );
                const bestOre = tractorScoopAndSelectBestOre({
                    botEntity,
                    botUuid,
                    botState,
                    brain,
                    movement,
                    selfOutfits,
                    ores,
                    ships,
                    entities,
                    cargoCap,
                    carriedTons,
                    systemId,
                    botIdForTelemetry,
                    nowMs: time.time,
                    deltaSec: time.delta_s,
                    isFfa,
                    selfRogue,
                    scanRadius: oreScanRadius,
                    highValueOnly: false,
                    telemetry,
                });
                if (bestOre && physics && !useRlMiner) {
                    steerBotTowardOrePickup({
                        botEntity,
                        botUuid,
                        botState,
                        movement,
                        physics,
                        shipData: selfShipData,
                        targetComp,
                        weapons,
                        projectiles,
                        ships,
                        runtime,
                        entities,
                        nowMs: time.time,
                        isFfa,
                        isMega,
                        selfRating: selfProfile.combatRating,
                        oreMov: bestOre.movement,
                    });
                    break;
                }

                // 4. Switch to planetary orbital harvesting if asteroids are scarce, OR
                // for upgrader/curious personalities with a safe landable planet available!
                const shouldOrbitHarvestInstead = !rlMacroActive && !inEnemyHomeSystem && (
                    asteroids.length < 3
                    || (
                        systemPlanets.length >= 2
                        && carriedTons === 0
                        && (personality === 'upgrader' || personality === 'curious')
                        && (time.time - botState.lastModeSwitchAt) > 1_500
                        && ((botIdx + botState.tier) % 2 === 1)
                    )
                );
                if (shouldOrbitHarvestInstead) {
                    const harvestCandidate = pickBestSafePlanet({
                        systemPlanets,
                        posX,
                        posY,
                        tactical,
                        selfRating: selfProfile.combatRating,
                        avoidPlanetId: brain.avoidPlanetId,
                        forHarvest: true,
                    });
                    if (harvestCandidate) {
                        brain.harvestPlanetId = harvestCandidate.id;
                        switchBotMode(botState, 'harvest', false, brain);
                        break;
                    }
                }

                // 5. Find best deconflicted asteroid to mine (spread bots across different rocks;
                // when RL Macro selects 'rich', bias toward higher-value inner/mid-ring asteroids!)
                let closestRockUuid: string | undefined;
                let closestRockMov: MovementState | undefined;
                let bestRockScore = Infinity;
                const preferRichInner = brain.rlGatherPreference === 'rich';
                for (let aIdx = 0; aIdx < asteroids.length; aIdx++) {
                    const [rockUuid, rockMov] = asteroids[aIdx]!;
                    const d = Math.sqrt(wrappedDistSq(posX, posY, rockMov.position.x, rockMov.position.y));
                    const claimCount = asteroidClaimsScratch.get(rockUuid) ?? 0;
                    const ringBias = preferRichInner
                        ? Math.hypot(rockMov.position.x, rockMov.position.y) * 0.35
                        : 0;
                    const penalizedDist = d + claimCount * 480 + ringBias;
                    if (penalizedDist < bestRockScore) {
                        bestRockScore = penalizedDist;
                        closestRockUuid = rockUuid;
                        closestRockMov = rockMov;
                    }
                }

                // RL Brain 2 (Micro-Miner & Ore Scooper, 20 Hz staggered): seamlessly mines
                // drifting asteroids and swoops onto ejected ores with pure-JS Float32Array MLP!
                if (useRlMiner && physics && (bestOre || (closestRockUuid && closestRockMov))) {
                    if (closestRockUuid) {
                        asteroidClaimsScratch.set(
                            closestRockUuid,
                            (asteroidClaimsScratch.get(closestRockUuid) ?? 0) + 1,
                        );
                        if (targetComp.target !== closestRockUuid) {
                            targetComp.target = closestRockUuid;
                        }
                    }
                    ensureShipSummaries();
                    const handledByRlMiner = stepRlMinerControl({
                        botEntity,
                        botUuid,
                        botState,
                        movement,
                        physics,
                        weapons,
                        selfOutfits,
                        selfProfile,
                        gameData,
                        entities,
                        asteroidUuid: closestRockUuid,
                        asteroidMov: closestRockMov,
                        asteroids,
                        ores,
                        cargoCap,
                        carriedTons,
                        nowMs: time.time,
                    });
                    if (handledByRlMiner) {
                        break;
                    }
                    // Fallback to heuristic ore pickup if miner weights aren't loaded yet
                    if (bestOre) {
                        steerBotTowardOrePickup({
                            botEntity,
                            botUuid,
                            botState,
                            movement,
                            physics,
                            shipData: selfShipData,
                            targetComp,
                            weapons,
                            projectiles,
                            ships,
                            runtime,
                            entities,
                            nowMs: time.time,
                            isFfa,
                            isMega,
                            selfRating: selfProfile.combatRating,
                            oreMov: bestOre.movement,
                        });
                        break;
                    }
                }

                if (closestRockUuid && closestRockMov) {
                    asteroidClaimsScratch.set(
                        closestRockUuid,
                        (asteroidClaimsScratch.get(closestRockUuid) ?? 0) + 1,
                    );
                    if (targetComp.target !== closestRockUuid) {
                        targetComp.target = closestRockUuid;
                    }
                    const rdx = wrappedDelta(posX, closestRockMov.position.x);
                    const rdy = wrappedDelta(posY, closestRockMov.position.y);
                    const dist = Math.hypot(rdx, rdy);
                    const primaryWeapon = getPrimaryForwardWeapon(weapons, gameData);
                    const leadAngle = calculateLeadAimAngle(
                        movement.position,
                        movement.velocity,
                        closestRockMov.position,
                        closestRockMov.velocity,
                        primaryWeapon,
                    );
                    const effRange = getEffectiveWeaponRange(weapons, gameData) ?? 260;
                    const miningStandoff = Math.min(180, Math.max(95, effRange * 0.55));
                    const relSpeed = Math.hypot(
                        movement.velocity.x - closestRockMov.velocity.x,
                        movement.velocity.y - closestRockMov.velocity.y,
                    );
                    const inFiringEnvelope = dist <= Math.max(250, effRange * 0.92);

                    if (physics) {
                        // Velocity-matched approach: do NOT clobber approachTarget braking while closing fast!
                        const needsApproachOrBrake = !inFiringEnvelope
                            || dist > miningStandoff + 65
                            || relSpeed > 85;
                        if (needsApproachOrBrake) {
                            const cmd = approachTarget(movement, closestRockMov, physics, {
                                standoff: miningStandoff,
                            });
                            steerBotWithContextEvasion({
                                botUuid,
                                botState,
                                movement,
                                physics,
                                shipData: selfShipData,
                                projectiles,
                                ships,
                                runtime,
                                entities,
                                nowMs: time.time,
                                isFfa,
                                isMega,
                                selfRating: selfProfile.combatRating,
                                desiredHeadingRad: cmd.turnTo ? cmd.turnTo.angle : leadAngle.angle,
                                targetPos: closestRockMov.position,
                                targetVel: closestRockMov.velocity,
                                standoff: miningStandoff,
                                fullThrust: dist > miningStandoff + 140,
                                evadeHostiles: true,
                                hostileAvoidRadius: 500,
                            });
                        } else {
                            // Matched velocity inside firing envelope: aim nose cleanly on leadAngle!
                            movement.turnTo = leadAngle;
                            movement.turnBack = false;
                            movement.accelerating = 0;
                        }
                    }

                    const noseAngleDiff = Math.abs(movement.rotation.distanceTo(leadAngle).angle);
                    const inFfaSentryZone = isFfa && Boolean(selfProtection?.safeOrbit);
                    const canFireForward = !inFfaSentryZone && inFiringEnvelope && noseAngleDiff <= 0.24;
                    if (weapons) {
                        for (const [wId, w] of weapons) {
                            const wData = gameData.data.Weapon.getCached(wId);
                            const isTurret = wData && 'guidance' in wData
                                && (wData.guidance === 'turret' || wData.guidance === 'beamTurret');
                            const usesAmmo = Boolean(
                                wData && wData.ammoType !== 'unlimited' && wData.ammoType[0] !== 'energy',
                            );
                            if (w.target !== closestRockUuid) w.target = closestRockUuid;
                            const nextFiring = !inFfaSentryZone && !usesAmmo && (
                                canFireForward
                                || Boolean(isTurret && dist <= Math.max(260, effRange * 0.95))
                            );
                            if (w.firing !== nextFiring) w.firing = nextFiring;
                        }
                    }
                } else {
                    // No asteroids: ONLY switch to 'harvest' when a safe non-station planet exists
                    // (eliminates 0-harvestable-planet gather <-> harvest thrashing!).
                    const fallbackHarvest = !inEnemyHomeSystem
                        ? pickBestSafePlanet({
                            systemPlanets,
                            posX,
                            posY,
                            tactical,
                            selfRating: selfProfile.combatRating,
                            avoidPlanetId: brain.avoidPlanetId,
                            forHarvest: true,
                        })
                        : undefined;
                    if (fallbackHarvest) {
                        brain.harvestPlanetId = fallbackHarvest.id;
                        switchBotMode(botState, 'harvest', false, brain);
                    } else {
                        const relocateDest = pickCommittedJumpDestination(
                            systemId,
                            botState,
                            brain,
                            botIdx,
                            isFfa,
                            inEnemyHomeSystem,
                            false,
                            ruleset,
                        );
                        if (relocateDest && (time.time - botState.lastModeSwitchAt) >= 2_500) {
                            executeJumpToward(relocateDest, 'gather', BOT_ESCAPE_JUMP_DISTANCE, false);
                        } else {
                            // Patrol smoothly around system center until asteroids spawn or jump window opens
                            const patrolCenter = fallbackPlanet.position;
                            const relX = wrappedDelta(patrolCenter.x, posX);
                            const relY = wrappedDelta(patrolCenter.y, posY);
                            const distSqFromCenter = relX * relX + relY * relY;
                            const heading = distSqFromCenter > 520 * 520
                                ? wrappedAngleBetween(posX, posY, patrolCenter.x, patrolCenter.y)
                                : new Angle(Math.atan2(relX, -relY) + Math.PI * 0.5);
                            setThrustHeading(movement, heading);
                        }
                    }
                }
                break;
            }

            case 'raid': {
                clearBotHarvestBeam(botEntity, botUuid, runtime);
                if (
                    freeCargoSpace > 0
                    && !retreatRecommended
                    && !hasStrongerThreatNearby
                    && !botState.squadId
                    && physics
                ) {
                    const valuableOre = tractorScoopAndSelectBestOre({
                        botEntity,
                        botUuid,
                        botState,
                        brain,
                        movement,
                        selfOutfits,
                        ores,
                        ships,
                        entities,
                        cargoCap,
                        carriedTons,
                        systemId,
                        botIdForTelemetry,
                        nowMs: time.time,
                        deltaSec: time.delta_s,
                        isFfa,
                        selfRogue,
                        scanRadius: OPPORTUNISTIC_HIGH_VALUE_ORE_RADIUS,
                        highValueOnly: true,
                        telemetry,
                    });
                    if (valuableOre) {
                        steerBotTowardOrePickup({
                            botEntity,
                            botUuid,
                            botState,
                            movement,
                            physics,
                            shipData: selfShipData,
                            targetComp,
                            weapons,
                            projectiles,
                            ships,
                            runtime,
                            entities,
                            nowMs: time.time,
                            isFfa,
                            isMega,
                            selfRating: selfProfile.combatRating,
                            oreMov: valuableOre.movement,
                        });
                        break;
                    }
                }
                const raidDestSystem = pickCommittedJumpDestination(
                    systemId,
                    botState,
                    brain,
                    botIdx,
                    isFfa,
                    false,
                    false,
                    ruleset,
                );
                if (!raidDestSystem) {
                    switchBotMode(botState, 'gather', true, brain);
                    break;
                }
                if (targetComp.target !== undefined) targetComp.target = undefined;

                const leaderEnt = (
                    botState.squadId && botState.squadLeaderUuid && botState.squadLeaderUuid !== botUuid
                ) ? entities.get(botState.squadLeaderUuid) : undefined;
                const retryBlocked = brain.jumpRetryAfter !== undefined
                    && time.time < brain.jumpRetryAfter;

                if (leaderEnt) {
                    if (
                        !retryBlocked
                        && (
                            leaderEnt.components.has(JumpStateComponent)
                            || distanceFromSystemOrigin(movement.position) >= BOT_RAID_JUMP_DISTANCE
                        )
                    ) {
                        brain.jumpDestination = raidDestSystem;
                        brain.jumpArrivalMode = isFfa ? 'gather' : 'attack';
                        initiateShipJump(botEntity, systemId, raidDestSystem, time.time, false, isMega ? 'ffa_mega' : undefined);
                        break;
                    }
                    const leaderMov = leaderEnt.components.get(MovementStateComponent);
                    if (leaderMov && physics) {
                        steerBotWithContextEvasion({
                            botUuid,
                            botState,
                            movement,
                            physics,
                            shipData: selfShipData,
                            projectiles,
                            ships,
                            runtime,
                            entities,
                            nowMs: time.time,
                            isFfa,
                            isMega,
                            selfRating: selfProfile.combatRating,
                            desiredHeadingRad: headingFromVector(
                                wrappedDelta(posX, leaderMov.position.x),
                                wrappedDelta(posY, leaderMov.position.y),
                            ),
                            targetPos: leaderMov.position,
                            targetVel: leaderMov.velocity,
                            standoff: 110,
                            fullThrust: true,
                            evadeHostiles: false,
                        });
                        break;
                    }
                }

                // Solo raider or Squad Leader: clear origin with Context Steering, then jump!
                const arrivalMode: ConquestBotMode = isFfa
                    ? (botState.tier >= 2 ? 'attack' : 'gather')
                    : 'attack';
                if (retryBlocked || distanceFromSystemOrigin(movement.position) < BOT_RAID_JUMP_DISTANCE) {
                    executeJumpToward(raidDestSystem, arrivalMode, BOT_RAID_JUMP_DISTANCE, false);
                } else {
                    brain.jumpDestination = raidDestSystem;
                    brain.jumpArrivalMode = arrivalMode;
                    initiateShipJump(botEntity, systemId, raidDestSystem, time.time, false, isMega ? 'ffa_mega' : undefined);
                    if (botState.squadId) {
                        for (const [allyUuid, allyState, , , , , , allyDisabled, , , allyEnt] of bots) {
                            if (
                                allyUuid !== botUuid
                                && !allyDisabled
                                && !allyEnt.components.has(DestructionStartedComponent)
                                && allyState.squadId === botState.squadId
                                && !allyEnt.components.has(JumpStateComponent)
                            ) {
                                const allyBrain = getOrCreateConquestBotBrain(allyEnt);
                                allyBrain.jumpDestination = raidDestSystem;
                                allyBrain.jumpArrivalMode = arrivalMode;
                                initiateShipJump(allyEnt, systemId, raidDestSystem, time.time, false, isMega ? 'ffa_mega' : undefined);
                            }
                        }
                    }
                }
                break;
            }

            case 'attack': {
                clearBotHarvestBeam(botEntity, botUuid, runtime);

                // Strict strength-gated targeting: ONLY attack `bestWinnableTargetUuid`!
                const chosenEnemy = tactical.bestWinnableTargetUuid;
                const chosenEnemyDist = tactical.bestWinnableTargetDist ?? Infinity;
                const inCloseDuel = Boolean(chosenEnemy && chosenEnemyDist < 750 && !retreatRecommended);

                // Cash in bounties / cargo to climb hull tiers & buy outfits when affordable,
                // but finish active close-range dogfights instead of abruptly disengaging mid-duel!
                const canAffordNextHull = !landingOnCooldown
                    && Number.isFinite(nextHullUpgradeCost)
                    && botState.gatheredCredits >= nextHullUpgradeCost;
                const canAffordAnyPurchase = !landingOnCooldown
                    && Number.isFinite(minUpgradeCost)
                    && botState.gatheredCredits >= minUpgradeCost;
                if (
                    (!inCloseDuel && (canAffordNextHull || (isFfa && canAffordAnyPurchase)))
                    || (canAffordNextHull && chosenEnemyDist > 650)
                ) {
                    botState.upgradePending = canAffordNextHull;
                    switchBotMode(botState, 'haul', true, brain);
                    disengageShip(targetComp, weapons);
                    break;
                }

                const canScavengeWhileAttacking = !chosenEnemy || chosenEnemyDist > 900;
                if (
                    canScavengeWhileAttacking
                    && freeCargoSpace > 0
                    && !retreatRecommended
                    && !hasStrongerThreatNearby
                    && physics
                ) {
                    const attackOreScanRadius = chosenEnemy
                        ? Math.min(OPPORTUNISTIC_HIGH_VALUE_ORE_RADIUS, Math.max(0, chosenEnemyDist - 1))
                        : OPPORTUNISTIC_HIGH_VALUE_ORE_RADIUS;
                    const valuableOre = tractorScoopAndSelectBestOre({
                        botEntity,
                        botUuid,
                        botState,
                        brain,
                        movement,
                        selfOutfits,
                        ores,
                        ships,
                        entities,
                        cargoCap,
                        carriedTons,
                        systemId,
                        botIdForTelemetry,
                        nowMs: time.time,
                        deltaSec: time.delta_s,
                        isFfa,
                        selfRogue,
                        scanRadius: attackOreScanRadius,
                        highValueOnly: true,
                        telemetry,
                    });
                    if (valuableOre && (!chosenEnemy || valuableOre.distSq < chosenEnemyDist * chosenEnemyDist)) {
                        steerBotTowardOrePickup({
                            botEntity,
                            botUuid,
                            botState,
                            movement,
                            physics,
                            shipData: selfShipData,
                            targetComp,
                            weapons,
                            projectiles,
                            ships,
                            runtime,
                            entities,
                            nowMs: time.time,
                            isFfa,
                            isMega,
                            selfRating: selfProfile.combatRating,
                            oreMov: valuableOre.movement,
                        });
                        break;
                    }
                }
                if (chosenEnemy) {
                    if (targetComp.target !== chosenEnemy) {
                        targetComp.target = chosenEnemy;
                        telemetry?.onAttackInitiated?.(
                            systemId,
                            botIdForTelemetry,
                            effectiveAttackerRating,
                            tactical.bestWinnableTargetRating ?? 0,
                            tactical.bestWinnableTargetHpRatio ?? 1,
                            tactical.bestWinnableTargetDist ?? 0,
                        );
                    }
                    runtime.lastEnemySeenByBot.set(botUuid, time.time);
                    break;
                }

                // No winnable enemy in pursuit range -> disengage cleanly!
                disengageShip(targetComp, weapons);
                const botFaction = conquestFactionFromGovt(botState.factionGovt);
                const sectorUnclaimedOrEnemy = !isFfa && sectorOwner !== botFaction;
                const idleElapsed = time.time - (runtime.lastEnemySeenByBot.get(botUuid) ?? botState.lastModeSwitchAt);

                if (
                    !botState.garrison
                    && !sectorUnclaimedOrEnemy
                    && idleElapsed >= CONQUEST_BOT_RAID_IDLE_MS
                ) {
                    const inHomeSystem = systemId === botState.homeSystem;
                    const links = conquestLinksFor(systemId, ruleset);
                    const canRaidForward = links.length > 0 && (isFfa || personality !== 'guardian');
                    const raidProbability = personality === 'raider'
                        ? 0.75
                        : personality === 'curious'
                            ? 0.65
                            : personality === 'upgrader'
                                ? 0.30
                                : 0.45;
                    const minTierForRaid = personality === 'curious' ? 1 : (personality === 'upgrader' ? 3 : 2);
                    const shouldRaid = isFfa
                        ? (canRaidForward && botState.tier >= minTierForRaid
                            && (botState.tier + 1 >= tiers.length || Math.random() < raidProbability))
                        : (canRaidForward
                            && (!inHomeSystem || (botState.tier >= minTierForRaid && Math.random() < raidProbability)));

                    if (shouldRaid) {
                        switchBotMode(botState, 'raid', false, brain);
                        // In Team Conquest, organize small strike squads when raiding forward
                        if (!isFfa && !botState.squadId && Math.random() < 0.70) {
                            const newSquadId = uuid();
                            botState.squadId = newSquadId;
                            botState.squadLeaderUuid = botUuid;
                            let recruited = 0;
                            for (const [allyUuid, allyState, , , , allyTarget, , allyDisabled, , , allyEnt] of bots) {
                                if (
                                    allyUuid === botUuid || allyDisabled || allyState.garrison
                                    || allyEnt.components.has(DestructionStartedComponent)
                                    || allyState.factionGovt !== botState.factionGovt
                                    || isBotRogue(allyState, time.time)
                                    || allyState.personality === 'guardian'
                                    || (allyState.personality === 'upgrader' && allyState.tier < 3)
                                    || allyState.tier < 1
                                    || allyState.mode === 'retreat'
                                    || allyState.mode === 'jump_escape'
                                    || allyState.mode === 'haul'
                                    || allyEnt.components.has(JumpStateComponent)
                                ) {
                                    continue;
                                }
                                switchBotMode(allyState, 'raid', false, getOrCreateConquestBotBrain(allyEnt));
                                allyState.squadId = newSquadId;
                                allyState.squadLeaderUuid = botUuid;
                                allyTarget.target = undefined;
                                if (++recruited >= 2) break;
                            }
                        }
                    } else {
                        const preferHarvest = !inEnemyHomeSystem
                            && systemPlanets.some(p => !p.isStation && !p.inhabited)
                            && systemPlanets.length >= 2
                            && (personality === 'upgrader' || personality === 'curious');
                        switchBotMode(botState, preferHarvest ? 'harvest' : 'gather', true, brain);
                    }
                    runtime.lastEnemySeenByBot.set(botUuid, time.time);
                } else {
                    // Active orbital patrol around sector primary planet / capture zone
                    const patrolCenter = fallbackPlanet.position;
                    const relX = wrappedDelta(patrolCenter.x, posX);
                    const relY = wrappedDelta(patrolCenter.y, posY);
                    const distSqFromCenter = relX * relX + relY * relY;
                    const maxOrbit = sectorUnclaimedOrEnemy
                        ? Math.min(420, CONQUEST_SECTOR_CAPTURE_RADIUS - 120)
                        : 520;
                    const heading = distSqFromCenter > maxOrbit * maxOrbit
                        ? wrappedAngleBetween(posX, posY, patrolCenter.x, patrolCenter.y)
                        : distSqFromCenter < 180 * 180
                            ? (distSqFromCenter > 0 ? new Angle(Math.atan2(relX, -relY)) : movement.rotation)
                            : new Angle(Math.atan2(relX, -relY) + Math.PI * 0.5);
                    setThrustHeading(movement, heading);
                }
                break;
            }
        }

        // In FFA Mega-System, smoothly peel away from the central star corona
        // and curve back inward before approaching Deep-Space Guardian territory.
        if (isMega && !botEntity.components.has(LandingStateComponent)) {
            const curX = movement.position.x;
            const curY = movement.position.y;
            const distFromOriginSq = curX * curX + curY * curY;
            if (distFromOriginSq < MEGA_STAR_KEEPOUT_RADIUS * MEGA_STAR_KEEPOUT_RADIUS) {
                if (botState.mode === 'attack') {
                    disengageShip(targetComp, weapons);
                    switchBotMode(botState, 'gather', true, brain);
                }
                const outwardRad = distFromOriginSq > 1
                    ? Math.atan2(curX, -curY)
                    : Math.PI * 0.5;
                const desiredHeading = new Angle(outwardRad + 0.35);
                const nose = movement.rotation.getUnitVector();
                const want = desiredHeading.getUnitVector();
                const aligned = (nose.x * want.x + nose.y * want.y) > 0.35;
                setThrustHeading(movement, desiredHeading, aligned ? 1.0 : 0);
            } else {
                const distFromOrigin = Math.sqrt(distFromOriginSq);
                const outwardSpeed = distFromOrigin > 1
                    ? (curX * movement.velocity.x + curY * movement.velocity.y) / distFromOrigin
                    : 0;
                const projectedDist = distFromOrigin + Math.max(0, outwardSpeed) * 3.5;
                if (distFromOrigin > MEGA_BOT_ROAM_RADIUS || projectedDist > MEGA_SAFE_RADIUS) {
                    if (botState.mode === 'attack') {
                        disengageShip(targetComp, weapons);
                        switchBotMode(botState, 'gather', true, brain);
                    }
                    steerTowardPoint(movement, new Position(0, 0), physics, {
                        fullThrust: true,
                    });
                }
            }
        }
    }
}
