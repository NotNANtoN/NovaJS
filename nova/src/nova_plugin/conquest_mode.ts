import { Entities, GetEntity, UUID } from 'nova_ecs/arg_types';
import { AsyncSystem } from 'nova_ecs/async_system';
import { Angle } from 'nova_ecs/datatypes/angle';
import { BOUNDARY, Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Entity } from 'nova_ecs/entity';
import { DeleteEvent } from 'nova_ecs/events';
import { Optional } from 'nova_ecs/optional';
import { Plugin } from 'nova_ecs/plugin';
import { DeltaResource } from 'nova_ecs/plugins/delta_plugin';
import {
    MovementPhysicsComponent,
    MovementStateComponent,
} from 'nova_ecs/plugins/movement_plugin';
import { MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { Query } from 'nova_ecs/query';
import { Resource } from 'nova_ecs/resource';
import { System } from 'nova_ecs/system';
import { SingletonComponent } from 'nova_ecs/world';
import { v4 as uuid } from 'uuid';
import { AsteroidComponent, enforceOreEntityCap, makeOre, OreComponent } from './asteroid_plugin';
import { BoardingNoticeComponent } from './boarding_notice';
import { DeathEvent, DisabledComponent, LastAttackerComponent, PlayerDeathComponent } from './death_plugin';
import { DestructionStartedComponent } from './destruction_state';
import { CloakStateComponent } from './cloaking_plugin';
import { EntityBudgetResource, reserveEntity } from './entity_budget';
import { HiredEscortComponent } from './escort_plugin';
import { OwnerComponent } from './fire_weapon_plugin';
import { approachTarget } from './flight_controller';
import { GameDataResource } from './game_data_resource';
import { ArmorComponent, ShieldComponent } from './health_plugin';
import {
    calculateJumpArrival,
    distanceFromSystemOrigin,
    JUMP_ARRIVAL_MS,
    JUMP_ARRIVAL_RADIUS,
    JUMP_ARRIVAL_SPEED_MULTIPLIER,
    JumpStateComponent,
} from './jump_plugin';
import {
    ChooseRandomTargetComponent,
    GovtComponent,
    NpcCombatRoleComponent,
} from './npc_components';
import {
    FollowAI,
    getEffectiveWeaponRange,
    makeNpc,
    ShootAllWeaponsAI,
    WanderComponent,
} from './npc_plugin';
import {
    isPersonallyProvoked,
    isProvoked,
    ProvocationResource,
    recordProvocation,
} from './npc_hostility';
import { PlanetComponent } from './planet_plugin';
import { PlatformResource } from './platform_plugin';
import { PlayerStateComponent } from './player_state';
import {
    applyShipHullData,
    disengageShip,
    initiateShipJump,
    setThrustHeading,
    steerTowardPoint,
    syncOutfitsStateComponent,
} from './ship_actions';
import {
    ShipComponent,
    ShipDataComponent,
    ShipPhysicsComponent,
} from './ship_plugin';
import { CombatAuthorityComponent } from './combat_resources';
import { SystemIdResource } from './system_id_resource';
import { TargetComponent } from './target_component';
import { WeaponsStateComponent } from './weapons_state';

import {
    ALL_CONQUEST_UPGRADE_HULLS,
    AURORAN_GARRISON_TIERS,
    AURORAN_GOVT,
    AURORAN_UPGRADE_TIERS,
    CONQUEST_AURORA_SYSTEM,
    CONQUEST_BASE_MAGNET_RADIUS,
    CONQUEST_BOT_GATHER_CREDIT_RATE_PER_SEC,
    CONQUEST_BOT_RAID_IDLE_MS,
    CONQUEST_BOT_SPAWN_INTERVAL_MS,
    CONQUEST_BOT_UPGRADE_BASE_COST,
    CONQUEST_EARLY_PEACE_DURATION_MS,
    CONQUEST_FRONTIER_SYSTEM,
    CONQUEST_MAGNET_ACCEL,
    CONQUEST_ORE_SCATTER_DELAY_MS,
    CONQUEST_SOL_SYSTEM,
    CONQUEST_SYSTEM_LABELS,
    CONQUEST_SYSTEM_POSITIONS,
    CONQUEST_TACTICAL_AWARENESS_RADIUS,
    CONQUEST_TACTICAL_REASSESS_INTERVAL_MS,
    ConquestBotArchetype,
    ConquestBotComponent,
    ConquestBotState,
    ConquestBotStateCodec,
    ConquestBotTransferQueueResource,
    ConquestFaction,
    conquestFactionFromGovt,
    conquestGovtFromFaction,
    conquestNextHopToward,
    conquestOreCreditValue,
    conquestRaidDestination,
    drainConquestBotTransfers,
    estimateHullCombatTier,
    evaluateShipCombatPower,
    FEDERATION_GARRISON_TIERS,
    FEDERATION_GOVT,
    FEDERATION_UPGRADE_TIERS,
    hullTiersForBot,
    isConquestMode,
    isConquestPocketSystem,
    MAX_CONQUEST_BOTS_PER_SYSTEM,
    oppositeConquestSystem,
    pickConquestArchetype,
    pickUniqueConquestCallsign,
    playerConquestFaction,
    scoreEnemyTargetUtility,
    shouldBotRetreat,
} from './conquest_config';
import { RealmModeResource } from './realm';
import {
    CONQUEST_CAPTURE_TEAM_CREDIT_BONUS,
    CONQUEST_SECTOR_CAPTURE_RADIUS,
    CONQUEST_STATE_BROADCAST_INTERVAL_MS,
    CONQUEST_STATE_ENTITY_UUID,
    ConquestMatchControllerResource,
    ConquestWorldStateCodec,
    ConquestWorldStateComponent,
    resolveConquestMatchController,
} from './conquest_match';
import { advanceConquestContracts } from './conquest_contracts';
export * from './conquest_config';
export * from './conquest_match';
export * from './conquest_contracts';

const ConquestPlayersQuery = new Query([
    UUID,
    PlayerStateComponent,
    MovementStateComponent,
] as const, 'ConquestPlayers');

const ConquestBotsQuery = new Query([
    UUID,
    ConquestBotComponent,
    MovementStateComponent,
    Optional(MovementPhysicsComponent),
    ShipComponent,
    TargetComponent,
    Optional(WeaponsStateComponent),
    Optional(DisabledComponent),
    Optional(ShieldComponent),
    Optional(ArmorComponent),
    GetEntity,
] as const, 'ConquestBots');

const ConquestAsteroidsQuery = new Query([
    UUID,
    MovementStateComponent,
    AsteroidComponent,
] as const, 'ConquestAsteroids');

const ConquestOresQuery = new Query([
    UUID,
    OreComponent,
    MovementStateComponent,
] as const, 'ConquestOres');

const ConquestPlanetsQuery = new Query([
    UUID,
    MovementStateComponent,
    PlanetComponent,
] as const, 'ConquestPlanets');

const ConquestShipsQuery = new Query([
    UUID,
    MovementStateComponent,
    ShipComponent,
    MultiplayerData,
    Optional(GovtComponent),
    Optional(PlayerStateComponent),
    Optional(DisabledComponent),
    Optional(ConquestBotComponent),
    Optional(OwnerComponent),
    Optional(HiredEscortComponent),
    Optional(DestructionStartedComponent),
    Optional(PlayerDeathComponent),
    Optional(JumpStateComponent),
    Optional(CloakStateComponent),
    Optional(ShieldComponent),
    Optional(ArmorComponent),
] as const, 'ConquestShips');

function upgradeCostForTier(tier: number): number {
    return CONQUEST_BOT_UPGRADE_BASE_COST * (tier + 1);
}

export function hullTiersForGovt(
    govt: number,
    archetype?: ConquestBotArchetype,
): readonly string[] {
    return hullTiersForBot(govt, archetype);
}

export function garrisonTiersForGovt(govt: number): readonly number[] {
    return govt === AURORAN_GOVT
        ? AURORAN_GARRISON_TIERS
        : FEDERATION_GARRISON_TIERS;
}
export interface ConquestRuntimeState {
    nextBotSpawnAt?: number;
    nextRivalRaidWaveAt?: number;
    matchStartedAt?: number;
    lastEnemySeenByBot: Map<string, number>;
    miningCreditAccumByBot: Map<string, number>;
    lastStateBroadcast?: { at: number; version: number };
    lastPilotSyncAt?: number;
}

export const ConquestRuntimeResource =
    new Resource<ConquestRuntimeState>('ConquestRuntimeResource');

export function createConquestRuntimeState(): ConquestRuntimeState {
    return {
        lastEnemySeenByBot: new Map(),
        miningCreditAccumByBot: new Map(),
    };
}

const CONQUEST_RIVAL_RAID_WAVE_INTERVAL_MS = 32_000;
const CONQUEST_FRONTIER_WAVE_INTERVAL_MS = 18_000;
const warmedGameDataSets = new WeakSet<object>();

export function resetConquestRuntimeState(runtime?: ConquestRuntimeState): void {
    if (!runtime) {
        return;
    }
    runtime.nextBotSpawnAt = undefined;
    runtime.nextRivalRaidWaveAt = undefined;
    runtime.matchStartedAt = undefined;
    runtime.lastEnemySeenByBot.clear();
    runtime.miningCreditAccumByBot.clear();
    runtime.lastStateBroadcast = undefined;
    runtime.lastPilotSyncAt = undefined;
}

function warmConquestHulls(
    gameData: import('novadatainterface/GameDataInterface').GameDataInterface,
    systemId?: string,
): void {
    if (systemId) {
        const sys = gameData.data.System.getCached?.(systemId);
        if (!sys) {
            void gameData.data.System.get?.(systemId)?.then(loaded => {
                for (const pid of loaded?.planets ?? []) {
                    void gameData.data.Planet.get?.(pid)?.catch(() => {});
                }
            })?.catch(() => {});
        } else {
            for (const pid of sys.planets ?? []) {
                if (!gameData.data.Planet.getCached?.(pid)) {
                    void gameData.data.Planet.get?.(pid)?.catch(() => {});
                }
            }
        }
    }
    if (warmedGameDataSets.has(gameData)) {
        return;
    }
    warmedGameDataSets.add(gameData);
    for (const id of ALL_CONQUEST_UPGRADE_HULLS) {
        void gameData.data.Ship.get(id).catch(() => {});
    }
}

const ORIGIN_POSITION = new Position(0, 0);
const ZERO_VECTOR = new Vector(0, 0);
const WORLD_PERIOD = BOUNDARY * 2;
const CONQUEST_TACTICAL_REASSESS_MS = 125; // ~8 Hz tactical reassessment (steering/aim stay 60 Hz)

function wrappedDelta(from: number, to: number): number {
    let d = to - from;
    if (d >= BOUNDARY) d -= WORLD_PERIOD;
    else if (d < -BOUNDARY) d += WORLD_PERIOD;
    return d;
}

function wrappedDistSq(ax: number, ay: number, bx: number, by: number): number {
    const dx = wrappedDelta(ax, bx);
    const dy = wrappedDelta(ay, by);
    return dx * dx + dy * dy;
}

function wrappedAngleBetween(fromX: number, fromY: number, toX: number, toY: number): Angle {
    const dx = wrappedDelta(fromX, toX);
    const dy = wrappedDelta(fromY, toY);
    return new Angle(Math.atan2(dx, -dy));
}

function conquestJumpAngle(sourceSystem: string, destSystem: string): Angle {
    const sourcePos = CONQUEST_SYSTEM_POSITIONS[sourceSystem] ?? [-45, 0];
    const destPos = CONQUEST_SYSTEM_POSITIONS[destSystem] ?? [45, 0];
    return new Angle(Math.atan2(destPos[0] - sourcePos[0], -(destPos[1] - sourcePos[1])));
}

interface BotTacticalCache {
    friendlyPower: number;
    enemyPower: number;
    maxEnemyTier: number;
    bestEnemyUuid: string | undefined;
    closestEnemyUuid: string | undefined;
    closestEnemyDistSq: number;
    retreatRecommended: boolean;
    assessedAt: number;
    lastAttacker: string | undefined;
    provocationSig: number;
    shipCount: number;
}

interface TacticalShipSummary {
    uuid: string;
    x: number;
    y: number;
    govtId: number | undefined;
    isPlayer: boolean;
    isConquestPlayer: boolean;
    playerFaction: number | undefined;
    hpRatio: number;
    tier: number;
    power: number;
}

const botTacticalCache = new WeakMap<Entity, BotTacticalCache>();
const tacticalShipScratch: TacticalShipSummary[] = [];
const planetPositionsScratch: Position[] = [];
const allPlanetPositionsScratch: Position[] = [];
const cachedSystemPlanets = new WeakMap<object, Map<string, Position[]>>();
const fallbackOriginPlanets: Position[] = [ORIGIN_POSITION];

function resolveConquestSystemPlanets(
    gameData: import('novadatainterface/GameDataInterface').GameDataInterface,
    systemId: string,
    livePlanets: ReadonlyArray<readonly [string, import('nova_ecs/plugins/movement_plugin').MovementState, import('./planet_plugin').PlanetType]>,
): Position[] {
    planetPositionsScratch.length = 0;
    allPlanetPositionsScratch.length = 0;
    for (let i = 0; i < livePlanets.length; i++) {
        const entry = livePlanets[i];
        const pos = entry[1].position;
        allPlanetPositionsScratch.push(pos);
        const planet = entry[2];
        if (planet.inhabited !== false && planet.canLand !== false) {
            planetPositionsScratch.push(pos);
        }
    }
    if (planetPositionsScratch.length > 0) {
        return planetPositionsScratch;
    }
    if (allPlanetPositionsScratch.length > 0) {
        return allPlanetPositionsScratch;
    }
    let perGameData = cachedSystemPlanets.get(gameData);
    if (!perGameData) {
        perGameData = new Map();
        cachedSystemPlanets.set(gameData, perGameData);
    }
    const existing = perGameData.get(systemId);
    if (existing) {
        return existing;
    }
    const sys = gameData.data.System.getCached?.(systemId);
    const cachedPositions: Position[] = [];
    for (const pid of sys?.planets ?? []) {
        const planet = gameData.data.Planet.getCached?.(pid);
        if (planet?.position) {
            cachedPositions.push(new Position(planet.position[0], planet.position[1]));
        }
    }
    if (cachedPositions.length > 0) {
        perGameData.set(systemId, cachedPositions);
        return cachedPositions;
    }
    // Fallback to homeworld center (Sol / Earth at [0, 0])
    return fallbackOriginPlanets;
}

function resolveBotShipData(
    gameData: import('novadatainterface/GameDataInterface').GameDataInterface,
    factionGovt: number,
    tier: number,
    archetype?: ConquestBotArchetype,
): import('novadatainterface/ShipData').ShipData | undefined {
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

function spawnConquestBotEntity(
    gameData: import('novadatainterface/GameDataInterface').GameDataInterface,
    budget: import('./entity_budget').EntityBudget,
    botState: ConquestBotState,
    position: Position,
    rotation = new Angle(Math.random() * 2 * Math.PI),
    velocity = new Vector(0, 0),
    arrivingFrom?: { from: string; to: string; now: number },
): Entity | undefined {
    if (!botState.archetype) {
        botState.archetype = pickConquestArchetype(botState.callsign);
    }
    const tiers = hullTiersForBot(botState.factionGovt, botState.archetype);
    const clampedTier = Math.max(0, Math.min(tiers.length - 1, botState.tier));
    botState.tier = clampedTier;
    const shipData = resolveBotShipData(
        gameData,
        botState.factionGovt,
        clampedTier,
        botState.archetype,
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
    applyShipHullData(bot, shipData, {
        name: `${botState.callsign} (${shipData.name})`,
    });
    bot.components
        .set(GovtComponent, { id: botState.factionGovt })
        .set(NpcCombatRoleComponent, 'military')
        .set(ConquestBotComponent, botState)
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

const ConquestBotLifecycleSystem = new System({
    name: 'ConquestBotLifecycle',
    after: [FollowAI, ShootAllWeaponsAI],
    args: [
        SingletonComponent,
        GameDataResource,
        SystemIdResource,
        PlatformResource,
        TimeResource,
        Entities,
        EntityBudgetResource,
        ConquestPlayersQuery,
        ConquestBotsQuery,
        ConquestAsteroidsQuery,
        ConquestOresQuery,
        ConquestShipsQuery,
        ConquestPlanetsQuery,
        Optional(ProvocationResource),
        Optional(RealmModeResource),
        ConquestRuntimeResource,
        Optional(ConquestMatchControllerResource),
        Optional(ConquestBotTransferQueueResource),
    ] as const,
    step(
        _singleton,
        gameData,
        systemId,
        platform,
        time,
        entities,
        budget,
        players,
        bots,
        asteroids,
        ores,
        ships,
        planets,
        provocations,
        systemGameMode,
        runtime,
        matchControllerResource,
        transferQueue,
    ) {
        if (platform !== 'node' || !isConquestPocketSystem(systemId)) {
            return;
        }
        // Realm isolation: never touch Story rooms.
        if (systemGameMode !== undefined && systemGameMode !== 'conquest') {
            return;
        }
        const hasConquestPlayer = players.some(([, state]) =>
            isConquestMode(state));
        if (!hasConquestPlayer) {
            runtime.matchStartedAt = undefined;
            runtime.nextBotSpawnAt = undefined;
            runtime.nextRivalRaidWaveAt = undefined;
            return;
        }
        if (runtime.matchStartedAt === undefined || time.time < runtime.matchStartedAt) {
            runtime.matchStartedAt = time.time;
        }
        const matchStartedAt = runtime.matchStartedAt;
        const matchElapsedMs = Math.max(0, time.time - matchStartedAt);

        warmConquestHulls(gameData, systemId);
        const systemPlanets = resolveConquestSystemPlanets(gameData, systemId, planets);

        // 0. Purge any retail ambient NPCs (traders, shuttles, cargo drones)
        // that spawned before the Conquest player's state arrived.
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
            ) {
                entities.delete(shipUuid);
            }
        }

        const usedCallsigns = new Set<string>(
            bots.map(([, b]) => b.callsign),
        );
        const matchController = resolveConquestMatchController(matchControllerResource);
        const isFrontier = systemId === CONQUEST_FRONTIER_SYSTEM;
        const sectorOwner = matchController.getSectorOwner(systemId);
        const homeGovt: number | undefined = isFrontier
            ? (sectorOwner === 'federation'
                ? FEDERATION_GOVT
                : sectorOwner === 'auroran'
                    ? AURORAN_GOVT
                    : undefined)
            : (systemId === CONQUEST_AURORA_SYSTEM ? AURORAN_GOVT : FEDERATION_GOVT);
        const rivalGovt = homeGovt === AURORAN_GOVT
            ? FEDERATION_GOVT
            : AURORAN_GOVT;
        const corridorInboundSystem = isFrontier
            ? undefined
            : (conquestNextHopToward(
                systemId,
                oppositeConquestSystem(systemId) ?? CONQUEST_FRONTIER_SYSTEM,
            ) ?? oppositeConquestSystem(systemId));

        // 1. Materialize any Conquest bots that hyperjumped into this system
        // from an adjacent corridor system!
        const incomingTransfers = drainConquestBotTransfers(systemId, transferQueue);
        for (const transfer of incomingTransfers) {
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
                const returnedHome = transfer.botState.homeSystem === systemId
                    && transfer.botState.mode === 'retreat';
                const state: ConquestBotState = {
                    ...transfer.botState,
                    callsign,
                    archetype: transfer.botState.archetype ?? pickConquestArchetype(callsign),
                    mode: returnedHome ? 'retreat' : 'attack',
                    lastModeSwitchAt: time.time,
                };
                usedCallsigns.add(state.callsign);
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
                    entities.set(uuid(), bot);
                }
            } catch {
                // Ignore missing ship resource in minimal test fixtures
            }
        }

        // 2. Fair Match Start & Progression:
        // Every home faction pilot launches from Sol/Earth or Aurora at Tier 0
        // in a Shuttle (`nova:128`) with 0 credits and progresses upward by
        // mining asteroids, scooping salvage, and upgrading along their archetype branch.
        // In an owned Frontier sector, allied defense patrols also launch from the outpost.
        const rawNextSpawnAt = runtime.nextBotSpawnAt ?? 0;
        const nextSpawnAt = time.time < rawNextSpawnAt - CONQUEST_BOT_SPAWN_INTERVAL_MS * 2
            ? 0
            : rawNextSpawnAt;
        const homeBotsCount = homeGovt !== undefined
            ? bots.filter(([, b]) => b.factionGovt === homeGovt).length
            : 0;
        const maxHomeBots = isFrontier ? 4 : MAX_CONQUEST_BOTS_PER_SYSTEM - 1;

        if (
            homeGovt !== undefined
            && bots.length < MAX_CONQUEST_BOTS_PER_SYSTEM
            && homeBotsCount < maxHomeBots
            && (homeBotsCount === 0 || time.time >= nextSpawnAt)
        ) {
            runtime.nextBotSpawnAt = time.time + CONQUEST_BOT_SPAWN_INTERVAL_MS;
            const callsign = pickUniqueConquestCallsign(homeGovt, usedCallsigns);
            usedCallsigns.add(callsign);
            const archetype = pickConquestArchetype(callsign);
            const launchPlanet = systemPlanets[
                Math.floor(Math.random() * systemPlanets.length)
            ] ?? new Position(0, 0);
            const launchBearing = Math.random() * 2 * Math.PI;
            const pos = new Position(launchPlanet.x, launchPlanet.y);
            const launchRotation = new Angle(launchBearing);
            const launchVelocity = new Vector(
                Math.sin(launchBearing) * 45,
                -Math.cos(launchBearing) * 45,
            );
            try {
                const bot = spawnConquestBotEntity(
                    gameData,
                    budget,
                    {
                        callsign,
                        archetype,
                        mode: isFrontier ? 'attack' : 'gather',
                        factionGovt: homeGovt,
                        homeSystem: homeGovt === AURORAN_GOVT
                            ? CONQUEST_AURORA_SYSTEM
                            : CONQUEST_SOL_SYSTEM,
                        tier: isFrontier ? 1 : 0,
                        gatheredCredits: 0,
                        lastModeSwitchAt: time.time,
                        upgradePending: false,
                    },
                    pos,
                    launchRotation,
                    launchVelocity,
                );
                if (bot) {
                    entities.set(uuid(), bot);
                }
            } catch {
                // Ignore missing ship resource in minimal test fixtures
            }
        }

        // 3. Progression-Scaled Cross-System Raid / Frontier Contestation Waves
        const waveIntervalMs = isFrontier
            ? CONQUEST_FRONTIER_WAVE_INTERVAL_MS
            : CONQUEST_RIVAL_RAID_WAVE_INTERVAL_MS;
        const earlyPeaceMs = isFrontier ? 6_000 : CONQUEST_EARLY_PEACE_DURATION_MS;
        const nextRaidAt = runtime.nextRivalRaidWaveAt
            ?? (matchStartedAt + earlyPeaceMs);
        if (runtime.nextRivalRaidWaveAt === undefined) {
            runtime.nextRivalRaidWaveAt = nextRaidAt;
        }

        // In Frontier, spawn waves for whichever faction has fewer ships present
        // so the contested sector stays an active tug-of-war!
        let raidGovt = rivalGovt;
        let raidOriginSystem = corridorInboundSystem;
        let activeRaidersForWave = bots.filter(([, b]) => b.factionGovt === rivalGovt).length;
        if (isFrontier) {
            const fedCount = bots.filter(([, b]) => b.factionGovt === FEDERATION_GOVT).length;
            const aurCount = bots.filter(([, b]) => b.factionGovt === AURORAN_GOVT).length;
            if (fedCount <= aurCount) {
                raidGovt = FEDERATION_GOVT;
                raidOriginSystem = CONQUEST_SOL_SYSTEM;
                activeRaidersForWave = fedCount;
            } else {
                raidGovt = AURORAN_GOVT;
                raidOriginSystem = CONQUEST_AURORA_SYSTEM;
                activeRaidersForWave = aurCount;
            }
        }

        if (
            raidOriginSystem
            && matchElapsedMs >= earlyPeaceMs
            && activeRaidersForWave < (isFrontier ? 4 : 3)
            && bots.length < MAX_CONQUEST_BOTS_PER_SYSTEM + 2
            && time.time >= nextRaidAt
        ) {
            runtime.nextRivalRaidWaveAt = time.time + waveIntervalMs;
            const progressionSteps = Math.floor(
                Math.max(0, matchElapsedMs - earlyPeaceMs) / 45_000,
            );
            const maxEarnedTier = Math.max(1, Math.min(4, 1 + progressionSteps));
            const groupSize = maxEarnedTier >= 2 && Math.random() < 0.55
                ? (Math.random() < 0.65 ? 2 : 3)
                : 1;
            const squadId = groupSize > 1 ? uuid() : undefined;
            const sourcePos = CONQUEST_SYSTEM_POSITIONS[raidOriginSystem] ?? [65, 0];
            const destPos = CONQUEST_SYSTEM_POSITIONS[systemId] ?? [-65, 0];
            const baseLateralY = (Math.random() - 0.5) * 700;
            let leaderUuid: string | undefined;

            for (let i = 0; i < groupSize; i++) {
                const callsign = pickUniqueConquestCallsign(raidGovt, usedCallsigns);
                usedCallsigns.add(callsign);
                const archetype = pickConquestArchetype(callsign);
                const rivalBranch = hullTiersForBot(raidGovt, archetype);
                const baseTier = Math.min(rivalBranch.length - 1, maxEarnedTier);
                const tier = i === 0
                    ? baseTier
                    : Math.max(1, baseTier - (Math.random() < 0.5 ? 1 : 0));
                const lateralOffset = baseLateralY + (i - (groupSize - 1) / 2) * 110;
                const arrival = calculateJumpArrival(
                    sourcePos,
                    destPos,
                    JUMP_ARRIVAL_RADIUS,
                    320 * JUMP_ARRIVAL_SPEED_MULTIPLIER,
                    new Position(0, lateralOffset),
                );
                const raiderHome = raidGovt === AURORAN_GOVT
                    ? CONQUEST_AURORA_SYSTEM
                    : CONQUEST_SOL_SYSTEM;
                try {
                    const memberUuid = uuid();
                    if (i === 0) {
                        leaderUuid = memberUuid;
                    }
                    const bot = spawnConquestBotEntity(
                        gameData,
                        budget,
                        {
                            callsign,
                            archetype,
                            mode: 'attack',
                            factionGovt: raidGovt,
                            homeSystem: raiderHome,
                            tier,
                            gatheredCredits: 0,
                            lastModeSwitchAt: time.time,
                            upgradePending: false,
                            squadId,
                            squadLeaderUuid: leaderUuid,
                        },
                        arrival.position,
                        arrival.rotation,
                        arrival.velocity,
                        { from: raidOriginSystem, to: systemId, now: time.time },
                    );
                    if (bot) {
                        entities.set(memberUuid, bot);
                        if (i === 0) {
                            const factionLabel = raidGovt === AURORAN_GOVT ? 'Auroran' : 'Federation';
                            const waveDesc = groupSize > 1
                                ? `${factionLabel} Strike Group (${callsign} + ${groupSize - 1} wing)`
                                : `${factionLabel} Raider ${callsign}`;
                            const fromLabel = CONQUEST_SYSTEM_LABELS[raidOriginSystem] ?? 'Frontier';
                            for (const [playerUuid, pState] of players) {
                                if (isConquestMode(pState)) {
                                    entities.get(playerUuid)?.components.set(BoardingNoticeComponent, {
                                        text: `⚠️ Incoming ${waveDesc} jumping in from ${fromLabel}!`,
                                    });
                                }
                            }
                        }
                    }
                } catch {
                    break;
                }
            }
        }

        const awarenessRadiusSq =
            CONQUEST_TACTICAL_AWARENESS_RADIUS * CONQUEST_TACTICAL_AWARENESS_RADIUS;
        let shipSummariesBuilt = false;
        const ensureShipSummaries = () => {
            if (shipSummariesBuilt) return;
            shipSummariesBuilt = true;
            let count = 0;
            for (let i = 0; i < ships.length; i++) {
                const row = ships[i];
                const candidateDisabled = row[6];
                const candidateDestruction = row[10];
                const candidatePlayerDeath = row[11];
                const candidateJump = row[12];
                const candidateCloak = row[13];
                if (
                    candidateDisabled
                    || candidateDestruction
                    || candidatePlayerDeath
                    || candidateJump?.phase === 'departing'
                    || candidateJump?.phase === 'arriving'
                    || (candidateCloak?.cloaked && (candidateCloak.alpha ?? 1) < 0.5)
                ) {
                    continue;
                }
                const candidateUuid = row[0];
                const candidateMov = row[1];
                const candidateShip = row[2];
                const candidateGovt = row[4];
                const candidatePlayer = row[5];
                const candidateBot = row[7];
                const candidateShield = row[14];
                const candidateArmor = row[15];

                const candMaxHp = (candidateShield?.max ?? 0) + (candidateArmor?.max ?? 0);
                const candCurHp = (candidateShield?.current ?? 0) + (candidateArmor?.current ?? 0);
                const candHpRatio = candMaxHp > 0 ? candCurHp / candMaxHp : 1;
                const candTier = estimateHullCombatTier(candidateShip?.id, candidateBot?.tier);
                const candPower = evaluateShipCombatPower(candTier, candHpRatio, candMaxHp);
                const isConqPlayer = Boolean(candidatePlayer && isConquestMode(candidatePlayer));
                const playerFaction = isConqPlayer
                    ? playerConquestFaction(candidatePlayer!, candidateShip?.id)
                    : undefined;

                let entry = tacticalShipScratch[count];
                if (!entry) {
                    entry = {
                        uuid: candidateUuid,
                        x: candidateMov.position.x,
                        y: candidateMov.position.y,
                        govtId: candidateBot?.factionGovt ?? candidateGovt?.id,
                        isPlayer: Boolean(candidatePlayer),
                        isConquestPlayer: isConqPlayer,
                        playerFaction,
                        hpRatio: candHpRatio,
                        tier: candTier,
                        power: candPower,
                    };
                    tacticalShipScratch[count] = entry;
                } else {
                    entry.uuid = candidateUuid;
                    entry.x = candidateMov.position.x;
                    entry.y = candidateMov.position.y;
                    entry.govtId = candidateBot?.factionGovt ?? candidateGovt?.id;
                    entry.isPlayer = Boolean(candidatePlayer);
                    entry.isConquestPlayer = isConqPlayer;
                    entry.playerFaction = playerFaction;
                    entry.hpRatio = candHpRatio;
                    entry.tier = candTier;
                    entry.power = candPower;
                }
                count++;
            }
            tacticalShipScratch.length = count;
        };

        const assessLocalForceBalanceInto = (
            out: BotTacticalCache,
            botUuid: string,
            botState: ConquestBotState,
            posX: number,
            posY: number,
            botEntity: Entity,
            selfEffectiveTier: number,
            selfPower: number,
            squadLeaderTargetUuid: string | undefined,
        ) => {
            ensureShipSummaries();
            out.friendlyPower = selfPower;
            out.enemyPower = 0;
            out.maxEnemyTier = 0;
            out.bestEnemyUuid = undefined;
            out.closestEnemyUuid = undefined;
            out.closestEnemyDistSq = Infinity;

            let bestUtility = -Infinity;
            const lastAttacker = botEntity.components.get(LastAttackerComponent);
            const botFaction = botState.factionGovt;
            const notInHomeSystem = systemId !== botState.homeSystem;

            for (let i = 0; i < tacticalShipScratch.length; i++) {
                const cand = tacticalShipScratch[i];
                const candidateUuid = cand.uuid;
                if (candidateUuid === botUuid) {
                    continue;
                }
                const candGovtId = cand.govtId;
                const isEnemyNpc = candGovtId !== undefined
                    && candGovtId !== botFaction
                    && (candGovtId === FEDERATION_GOVT
                        || candGovtId === AURORAN_GOVT
                        || candGovtId === 130);
                let isEnemyPlayer = false;
                if (cand.isPlayer) {
                    const provoked = provocations
                        ? (
                            isPersonallyProvoked(provocations, botUuid, candidateUuid)
                            || isProvoked(
                                provocations,
                                botFaction,
                                candidateUuid,
                                (a, b) => (a === b ? 'ally' : 'enemy'),
                            )
                        )
                        : lastAttacker === candidateUuid;
                    isEnemyPlayer = provoked
                        || (cand.isConquestPlayer && (cand.playerFaction !== botFaction || notInHomeSystem));
                }
                const isEnemy = isEnemyNpc || isEnemyPlayer;
                const isAlly = !isEnemy && (
                    candGovtId === botFaction
                    || (cand.isConquestPlayer && cand.playerFaction === botFaction)
                );
                if (!isEnemy && !isAlly) {
                    continue;
                }

                const dx = cand.x - posX;
                const dy = cand.y - posY;
                const dSq = dx * dx + dy * dy;

                if (isAlly) {
                    if (dSq <= awarenessRadiusSq) {
                        out.friendlyPower += cand.power;
                    }
                    continue;
                }

                if (dSq < out.closestEnemyDistSq) {
                    out.closestEnemyDistSq = dSq;
                    out.closestEnemyUuid = candidateUuid;
                }
                if (dSq <= awarenessRadiusSq) {
                    out.enemyPower += cand.power;
                    if (cand.tier > out.maxEnemyTier) {
                        out.maxEnemyTier = cand.tier;
                    }
                }

                const utility = scoreEnemyTargetUtility({
                    distance: Math.sqrt(dSq),
                    selfTier: selfEffectiveTier,
                    targetTier: cand.tier,
                    targetHealthRatio: cand.hpRatio,
                    isSquadTarget: candidateUuid === squadLeaderTargetUuid,
                    isLastAttacker: candidateUuid === lastAttacker,
                });
                if (utility > bestUtility) {
                    bestUtility = utility;
                    out.bestEnemyUuid = candidateUuid;
                }
            }
        };

        const rallySquadRetreat = (leaderUuid: string, squadId: string | undefined) => {
            if (!squadId) return;
            for (const [allyUuid, allyState, , , , allyTarget, , allyDisabled] of bots) {
                if (allyUuid !== leaderUuid && !allyDisabled
                    && allyState.squadId === squadId && allyState.mode !== 'retreat') {
                    allyState.mode = 'retreat';
                    allyState.lastModeSwitchAt = time.time;
                    allyTarget.target = undefined;
                }
            }
        };

        const switchBotMode = (
            state: ConquestBotState,
            mode: ConquestBotState['mode'],
            clearSquad = false,
        ) => {
            state.mode = mode;
            state.lastModeSwitchAt = time.time;
            if (clearSquad) {
                delete state.squadId;
                delete state.squadLeaderUuid;
            }
        };

        // 4. Drive Conquest Tactical Utility AI state machine
        // ('gather' -> shipyard upgrade -> 'attack' / 'raid' <-> 'retreat')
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
            ] = bots[botIdx];
            if (disabled || botEntity.components.has(JumpStateComponent)) {
                continue;
            }
            if (!botState.archetype) {
                botState.archetype = pickConquestArchetype(botState.callsign);
            }
            const tiers = hullTiersForBot(botState.factionGovt, botState.archetype);

            const selfMaxHp = (selfShield?.max ?? 0) + (selfArmor?.max ?? 0);
            const selfCurHp = (selfShield?.current ?? 0) + (selfArmor?.current ?? 0);
            const selfHealthRatio = selfMaxHp > 0 ? selfCurHp / selfMaxHp : 1;
            const selfEffectiveTier = estimateHullCombatTier(shipComp.id, botState.tier);
            const selfPower = evaluateShipCombatPower(selfEffectiveTier, selfHealthRatio, selfMaxHp);

            let tactical = botTacticalCache.get(botEntity);
            const curLastAttacker = botEntity.components.get(LastAttackerComponent);
            const curProvocationSig = provocations
                ? ((provocations.attackersByVictimGovernment.get(botState.factionGovt)?.size ?? 0) * 1024
                    + (provocations.personalAttackersByVictim.get(botUuid)?.size ?? 0) * 32
                    + provocations.lastProvocationAt.size)
                : 0;
            const cachedEnemyInvalid = tactical?.bestEnemyUuid !== undefined && (() => {
                const e = entities.get(tactical!.bestEnemyUuid!);
                return !e
                    || e.components.get(DisabledComponent) === true
                    || e.components.has(DestructionStartedComponent)
                    || e.components.has(PlayerDeathComponent);
            })();
            // Reassess immediately on first sight, provocation/attacker change, or target loss; otherwise stagger at ~8 Hz
            const needsReassess = !tactical
                || cachedEnemyInvalid
                || tactical.lastAttacker !== curLastAttacker
                || tactical.provocationSig !== curProvocationSig
                || tactical.shipCount !== ships.length
                || time.time < tactical.assessedAt
                || (time.time - tactical.assessedAt) >= CONQUEST_TACTICAL_REASSESS_MS;
            const firstAssess = !tactical;
            if (!tactical) {
                tactical = {
                    friendlyPower: selfPower,
                    enemyPower: 0,
                    maxEnemyTier: 0,
                    bestEnemyUuid: undefined,
                    closestEnemyUuid: undefined,
                    closestEnemyDistSq: Infinity,
                    retreatRecommended: false,
                    assessedAt: time.time,
                    lastAttacker: curLastAttacker,
                    provocationSig: curProvocationSig,
                    shipCount: ships.length,
                };
                botTacticalCache.set(botEntity, tactical);
            }
            if (needsReassess) {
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
                );
                tactical.retreatRecommended = shouldBotRetreat({
                    selfTier: selfEffectiveTier,
                    selfHealthRatio,
                    friendlyPower: tactical.friendlyPower,
                    enemyPower: tactical.enemyPower,
                    maxEnemyTier: tactical.maxEnemyTier,
                    isGarrison: botState.garrison,
                });
                tactical.lastAttacker = curLastAttacker;
                tactical.provocationSig = curProvocationSig;
                tactical.shipCount = ships.length;
                tactical.assessedAt = firstAssess
                    ? time.time - ((botIdx * 16) % CONQUEST_TACTICAL_REASSESS_MS)
                    : time.time;
            }
            const retreatRecommended = tactical.retreatRecommended;

            const raidDestSystem = conquestRaidDestination(systemId, botState.factionGovt);
            const retreatHopSystem = conquestNextHopToward(systemId, botState.homeSystem)
                ?? oppositeConquestSystem(systemId);

            const posX = movement.position.x;
            const posY = movement.position.y;
            let closestPlanet = systemPlanets[0] ?? ORIGIN_POSITION;
            let closestPlanetDistSq = wrappedDistSq(posX, posY, closestPlanet.x, closestPlanet.y);
            for (let pIdx = 1; pIdx < systemPlanets.length; pIdx++) {
                const candidatePlanet = systemPlanets[pIdx]!;
                const dSq = wrappedDistSq(posX, posY, candidatePlanet.x, candidatePlanet.y);
                if (dSq < closestPlanetDistSq) {
                    closestPlanetDistSq = dSq;
                    closestPlanet = candidatePlanet;
                }
            }

            switch (botState.mode) {
                case 'retreat': {
                    disengageShip(targetComp, weapons);
                    const inHomeSystem = systemId === botState.homeSystem;
                    if (!inHomeSystem && retreatHopSystem) {
                        // Outmatched in enemy territory: rally squad to retreat and hyperjump back toward home!
                        if (botState.squadLeaderUuid === botUuid) {
                            rallySquadRetreat(botUuid, botState.squadId);
                        }
                        if (distanceFromSystemOrigin(movement.position) < 950) {
                            setThrustHeading(movement, conquestJumpAngle(systemId, retreatHopSystem));
                        } else {
                            initiateShipJump(botEntity, systemId, retreatHopSystem, time.time);
                        }
                        break;
                    }

                    // In home system: fall back to Sol/Earth or Aurora for planetary cover and repairs!
                    if (closestPlanetDistSq > 150 * 150) {
                        steerTowardPoint(movement, closestPlanet, physics, { fullThrust: true });
                        break;
                    }

                    // Docked at home planet: restore shields, armor, and missile/ammo outfits
                    if (selfShield) selfShield.current = selfShield.max;
                    if (selfArmor) selfArmor.current = selfArmor.max;
                    const currentShipData = botEntity.components.get(ShipDataComponent);
                    if (currentShipData?.outfits) {
                        syncOutfitsStateComponent(botEntity, currentShipData.outfits);
                    }
                    const canAffordUpgrade = botState.gatheredCredits >= upgradeCostForTier(botState.tier);
                    if (canAffordUpgrade || tactical.closestEnemyDistSq > 850 * 850 || !retreatRecommended) {
                        switchBotMode(botState, 'gather', true);
                    } else {
                        // Hold tight defensive orbit around homeworld while superior threat is nearby
                        setThrustHeading(movement, movement.position.angle.add(Math.PI * 0.5));
                    }
                    break;
                }

                case 'gather': {
                    // 1. Check if ready to upgrade hull first: return to nearest planet shipyard
                    const cost = upgradeCostForTier(botState.tier);
                    if (botState.gatheredCredits >= cost) {
                        botState.upgradePending = true;
                        if (closestPlanetDistSq > 150 * 150) {
                            disengageShip(targetComp, weapons);
                            steerTowardPoint(movement, closestPlanet, physics, { fullThrust: true });
                            break;
                        }

                        botState.upgradePending = false;
                        botState.gatheredCredits -= cost;
                        movement.position = new Position(closestPlanet.x, closestPlanet.y);
                        const launchBearing = Math.random() * 2 * Math.PI;
                        movement.rotation = new Angle(launchBearing);
                        movement.velocity = new Vector(
                            Math.sin(launchBearing) * 45,
                            -Math.cos(launchBearing) * 45,
                        );
                        if (botState.tier + 1 < tiers.length) {
                            botState.tier += 1;
                            const nextShipData = resolveBotShipData(
                                gameData,
                                botState.factionGovt,
                                botState.tier,
                                botState.archetype,
                            );
                            if (nextShipData) {
                                shipComp.id = nextShipData.id;
                                applyShipHullData(botEntity, nextShipData, {
                                    name: `${botState.callsign} (${nextShipData.name})`,
                                    setShipComponent: true,
                                    restoreHealth: true,
                                });
                            }
                        }

                        targetComp.target = undefined;
                        const newEffectiveTier = estimateHullCombatTier(shipComp.id, botState.tier);
                        const outmatchedAfterUpgrade = shouldBotRetreat({
                            selfTier: newEffectiveTier,
                            selfHealthRatio: 1,
                            friendlyPower: tactical.friendlyPower + 2,
                            enemyPower: tactical.enemyPower,
                            maxEnemyTier: tactical.maxEnemyTier,
                            isGarrison: botState.garrison,
                        });

                        if (tactical.bestEnemyUuid && !outmatchedAfterUpgrade) {
                            switchBotMode(botState, 'attack');
                            targetComp.target = tactical.bestEnemyUuid;
                        } else if (
                            raidDestSystem && botState.tier >= 2
                            && !tactical.bestEnemyUuid && Math.random() < 0.65
                        ) {
                            // Upgraded to Tier 2+: organize a cross-system strike raid (solo or squad)!
                            switchBotMode(botState, 'raid', true);
                            if (Math.random() < 0.7) {
                                const newSquadId = uuid();
                                botState.squadId = newSquadId;
                                botState.squadLeaderUuid = botUuid;
                                let recruited = 0;
                                for (const [allyUuid, allyState, , , , allyTarget, , allyDisabled, , , allyEnt] of bots) {
                                    if (
                                        allyUuid === botUuid || allyDisabled || allyState.garrison
                                        || allyState.factionGovt !== botState.factionGovt
                                        || allyState.tier < 1 || allyState.mode === 'retreat'
                                        || allyEnt.components.has(JumpStateComponent)
                                    ) {
                                        continue;
                                    }
                                    switchBotMode(allyState, 'raid');
                                    allyState.squadId = newSquadId;
                                    allyState.squadLeaderUuid = botUuid;
                                    allyTarget.target = undefined;
                                    if (++recruited >= 2) break;
                                }
                            }
                        } else {
                            switchBotMode(botState, botState.tier >= 2 ? 'attack' : 'gather');
                        }
                        break;
                    }

                    // 2. Tactical threat evaluation while mining
                    if (tactical.closestEnemyDistSq <= 1_600 * 1_600 && tactical.bestEnemyUuid) {
                        if (retreatRecommended) {
                            if (closestPlanetDistSq > 150 * 150) {
                                switchBotMode(botState, 'retreat');
                                targetComp.target = undefined;
                                break;
                            }
                        } else {
                            switchBotMode(botState, 'attack');
                            targetComp.target = tactical.bestEnemyUuid;
                            break;
                        }
                    }

                    // 3. Physically pull and scoop nearby floating Ore / Salvage packages!
                    let nearestOreMov: import('nova_ecs/plugins/movement_plugin').MovementState | undefined;
                    let nearestOreDistSq = 550 * 550;
                    const magnetRadius = CONQUEST_BASE_MAGNET_RADIUS + botState.tier * 20;
                    const magnetRadiusSq = magnetRadius * magnetRadius;
                    for (let oIdx = 0; oIdx < ores.length; oIdx++) {
                        const [oreUuid, ore, oreMov] = ores[oIdx];
                        if (!entities.has(oreUuid)) continue;
                        if (ore.spawnedAt !== undefined && time.time - ore.spawnedAt < CONQUEST_ORE_SCATTER_DELAY_MS) {
                            continue;
                        }
                        const dx = wrappedDelta(oreMov.position.x, posX);
                        const dy = wrappedDelta(oreMov.position.y, posY);
                        const distSq = dx * dx + dy * dy;
                        if (distSq <= 34 * 34) {
                            botState.gatheredCredits += conquestOreCreditValue(
                                ore.commodity, ore.tons, botState.tier >= 2);
                            entities.delete(oreUuid);
                            continue;
                        }
                        if (distSq <= magnetRadiusSq && distSq > 0) {
                            const pullScale = (CONQUEST_MAGNET_ACCEL * 0.016) / Math.sqrt(distSq);
                            oreMov.velocity = new Vector(
                                oreMov.velocity.x + dx * pullScale,
                                oreMov.velocity.y + dy * pullScale,
                            );
                        }
                        if (distSq < nearestOreDistSq) {
                            nearestOreDistSq = distSq;
                            nearestOreMov = oreMov;
                        }
                    }

                    if (nearestOreMov && physics) {
                        disengageShip(targetComp, weapons);
                        steerTowardPoint(movement, nearestOreMov.position, physics, {
                            velocity: nearestOreMov.velocity,
                            fullThrust: true,
                        });
                        break;
                    }
                    // Find closest asteroid to mine
                    let closestRockUuid: string | undefined;
                    let closestRockMov: import('nova_ecs/plugins/movement_plugin').MovementState | undefined;
                    let closestRockDistSq = Infinity;
                    for (let aIdx = 0; aIdx < asteroids.length; aIdx++) {
                        const [rockUuid, rockMov] = asteroids[aIdx];
                        const dSq = wrappedDistSq(posX, posY, rockMov.position.x, rockMov.position.y);
                        if (dSq < closestRockDistSq) {
                            closestRockDistSq = dSq;
                            closestRockUuid = rockUuid;
                            closestRockMov = rockMov;
                        }
                    }

                    if (closestRockUuid && closestRockMov) {
                        if (targetComp.target !== closestRockUuid) {
                            targetComp.target = closestRockUuid;
                        }
                        const rdx = wrappedDelta(posX, closestRockMov.position.x);
                        const rdy = wrappedDelta(posY, closestRockMov.position.y);
                        const dist = Math.sqrt(rdx * rdx + rdy * rdy);
                        const toRockAngle = new Angle(Math.atan2(rdx, -rdy));
                        const effRange = getEffectiveWeaponRange(weapons, gameData) ?? 200;
                        const miningStandoff = Math.min(130, Math.max(85, effRange * 0.58));
                        if (physics) {
                            const cmd = approachTarget(movement, closestRockMov, physics, {
                                standoff: miningStandoff,
                            });
                            movement.turnTo = dist <= Math.max(260, effRange * 1.3)
                                ? toRockAngle
                                : (cmd.turnTo ?? toRockAngle);
                            movement.accelerating = dist > miningStandoff + 25 ? cmd.accelerating : 0;
                            movement.turnBack = cmd.turnBack;
                        }
                        const noseAngleDiff = Math.abs(movement.rotation.distanceTo(toRockAngle).angle);
                        const canMine = dist <= Math.max(220, effRange * 1.1) && noseAngleDiff <= 0.38;
                        if (canMine) {
                            const nextAccum = (runtime.miningCreditAccumByBot.get(botUuid) ?? 0)
                                + CONQUEST_BOT_GATHER_CREDIT_RATE_PER_SEC * (time.delta_s || 0.016);
                            const payout = nextAccum >= 2_500 ? Math.floor(nextAccum) : 0;
                            if (payout > 0) botState.gatheredCredits += payout;
                            runtime.miningCreditAccumByBot.set(botUuid, nextAccum - payout);
                        }
                        if (weapons) {
                            for (const [wId, w] of weapons) {
                                const wData = gameData.data.Weapon.getCached(wId);
                                const isTurret = wData && 'guidance' in wData
                                    && (wData.guidance === 'turret' || wData.guidance === 'beamTurret');
                                const usesAmmo = Boolean(
                                    wData && wData.ammoType !== 'unlimited' && wData.ammoType[0] !== 'energy');
                                if (w.target !== closestRockUuid) w.target = closestRockUuid;
                                const nextFiring = !usesAmmo && (
                                    canMine || Boolean(isTurret && dist <= Math.max(240, effRange * 1.1)));
                                if (w.firing !== nextFiring) w.firing = nextFiring;
                            }
                        }
                    }
                    break;
                }

                case 'raid': {
                    if (retreatRecommended && systemId === botState.homeSystem) {
                        switchBotMode(botState, 'retreat');
                        targetComp.target = undefined;
                        break;
                    }
                    const raidHeading = raidDestSystem ? conquestJumpAngle(systemId, raidDestSystem) : undefined;
                    if (!raidDestSystem || !raidHeading) {
                        botState.mode = 'attack';
                        break;
                    }
                    disengageShip(targetComp, weapons);

                    const leaderEnt = (
                        botState.squadId && botState.squadLeaderUuid && botState.squadLeaderUuid !== botUuid
                    ) ? entities.get(botState.squadLeaderUuid) : undefined;

                    if (leaderEnt) {
                        if (leaderEnt.components.has(JumpStateComponent)
                            || distanceFromSystemOrigin(movement.position) >= 950) {
                            initiateShipJump(botEntity, systemId, raidDestSystem, time.time);
                            break;
                        }
                        const leaderMov = leaderEnt.components.get(MovementStateComponent);
                        if (leaderMov && physics) {
                            steerTowardPoint(movement, leaderMov.position, physics, {
                                velocity: leaderMov.velocity,
                                standoff: 110,
                                fullThrust: true,
                                fallbackHeading: raidHeading,
                            });
                            break;
                        }
                    }

                    // Solo raider or Squad Leader: fly along raidHeading until >= 980 units from origin
                    if (distanceFromSystemOrigin(movement.position) < 980) {
                        setThrustHeading(movement, raidHeading);
                    } else {
                        initiateShipJump(botEntity, systemId, raidDestSystem, time.time);
                        if (botState.squadId) {
                            for (const [allyUuid, allyState, , , , , , allyDisabled, , , allyEnt] of bots) {
                                if (allyUuid !== botUuid && !allyDisabled
                                    && allyState.squadId === botState.squadId
                                    && !allyEnt.components.has(JumpStateComponent)) {
                                    initiateShipJump(allyEnt, systemId, raidDestSystem, time.time);
                                }
                            }
                        }
                    }
                    break;
                }

                case 'attack': {
                    if (retreatRecommended) {
                        switchBotMode(botState, 'retreat');
                        targetComp.target = undefined;
                        if (botState.squadLeaderUuid === botUuid) {
                            rallySquadRetreat(botUuid, botState.squadId);
                        }
                        break;
                    }

                    const chosenEnemy = tactical.bestEnemyUuid ?? tactical.closestEnemyUuid;
                    if (chosenEnemy) {
                        if (targetComp.target !== chosenEnemy) targetComp.target = chosenEnemy;
                        runtime.lastEnemySeenByBot.set(botUuid, time.time);
                        break;
                    }

                    // Clear any disabled or dead target immediately so bots never hover around a hulk.
                    disengageShip(targetComp, weapons);
                    const botFaction = conquestFactionFromGovt(botState.factionGovt);
                    const sectorUnclaimedOrEnemy = sectorOwner !== botFaction;
                    const idleElapsed = time.time - (runtime.lastEnemySeenByBot.get(botUuid) ?? botState.lastModeSwitchAt);
                    if (
                        !botState.garrison
                        && !sectorUnclaimedOrEnemy
                        && idleElapsed >= CONQUEST_BOT_RAID_IDLE_MS
                    ) {
                        // Sector is already secured by our faction: push forward or mine
                        const inHomeSystem = systemId === botState.homeSystem;
                        const shouldRaid = Boolean(
                            raidDestSystem && (!inHomeSystem || (botState.tier >= 2 && Math.random() < 0.45)),
                        );
                        switchBotMode(botState, shouldRaid ? 'raid' : 'gather', !shouldRaid);
                        runtime.lastEnemySeenByBot.set(botUuid, time.time);
                    } else {
                        // Active orbital patrol around the sector's primary stellar/capture zone
                        const patrolCenter = systemPlanets[0] ?? ORIGIN_POSITION;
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
        }
    },
});

/**
 * Server-authoritative Galactic Conquest match coordinator:
 * - Evaluates orbital sector capture around each corridor sector's primary stellar
 * - Awards team-wide capture credits, spawns allied defense patrols on flip,
 *   and advances active Capture War Contracts
 * - Advances war score tickets, checks Victory conditions & schedules auto-reset
 * - Replicates `ConquestWorldStateComponent` to connected Conquest clients
 */
const ConquestMatchSystem = new System({
    name: 'ConquestMatch',
    args: [
        SingletonComponent,
        GameDataResource,
        SystemIdResource,
        PlatformResource,
        TimeResource,
        Entities,
        EntityBudgetResource,
        ConquestPlayersQuery,
        ConquestShipsQuery,
        ConquestPlanetsQuery,
        Optional(RealmModeResource),
        ConquestRuntimeResource,
        Optional(ConquestMatchControllerResource),
    ] as const,
    step(
        _singleton,
        gameData,
        systemId,
        platform,
        time,
        entities,
        budget,
        players,
        ships,
        planets,
        systemGameMode,
        runtime,
        matchControllerResource,
    ) {
        if (platform !== 'node' || !isConquestPocketSystem(systemId)) {
            return;
        }
        if (systemGameMode !== undefined && systemGameMode !== 'conquest') {
            return;
        }
        const conquestPlayers = players.filter(([, state]) => isConquestMode(state));
        if (conquestPlayers.length === 0) {
            return;
        }

        const controller = resolveConquestMatchController(matchControllerResource);
        const systemPlanets = resolveConquestSystemPlanets(gameData, systemId, planets);
        const captureCenter = systemPlanets[0] ?? new Position(0, 0);
        const captureRadiusSq = CONQUEST_SECTOR_CAPTURE_RADIUS * CONQUEST_SECTOR_CAPTURE_RADIUS;

        // 1. Periodically sync live player & bot roster metadata into match scoreboard
        const lastSyncAt = runtime.lastPilotSyncAt ?? -Infinity;
        const shouldSyncPilots = time.time < lastSyncAt || (time.time - lastSyncAt) >= 500;
        if (shouldSyncPilots) {
            runtime.lastPilotSyncAt = time.time;
        }

        let fedInZone = 0;
        let aurInZone = 0;
        const capturingPilotIds: { federation: string[]; auroran: string[] } = {
            federation: [],
            auroran: [],
        };

        for (const [
            shipUuid,
            mov,
            shipComp,
            ,
            ,
            playerState,
            disabled,
            conquestBot,
            ,
            ,
            destruction,
            playerDeath,
            jump,
            cloak,
        ] of ships) {
            if (
                disabled
                || destruction
                || playerDeath
                || jump?.phase === 'departing'
                || jump?.phase === 'arriving'
                || (cloak?.cloaked && (cloak.alpha ?? 1) < 0.5)
            ) {
                continue;
            }
            let faction: ConquestFaction | undefined;
            if (playerState && isConquestMode(playerState)) {
                faction = conquestFactionFromGovt(playerConquestFaction(playerState, shipComp?.id));
                if (shouldSyncPilots) {
                    controller.upsertPilot({
                        id: shipUuid,
                        name: playerState.pilotName || 'Captain',
                        faction,
                        tier: estimateHullCombatTier(shipComp?.id),
                        systemId,
                        isBot: false,
                    });
                }
            } else if (conquestBot) {
                faction = conquestFactionFromGovt(conquestBot.factionGovt);
                if (shouldSyncPilots) {
                    controller.upsertPilot({
                        id: shipUuid,
                        name: conquestBot.callsign,
                        faction,
                        tier: estimateHullCombatTier(shipComp?.id, conquestBot.tier),
                        systemId,
                        isBot: true,
                    });
                }
            }
            if (!faction) {
                continue;
            }
            const dx = mov.position.x - captureCenter.x;
            const dy = mov.position.y - captureCenter.y;
            if (dx * dx + dy * dy <= captureRadiusSq) {
                if (faction === 'federation') {
                    fedInZone++;
                    capturingPilotIds.federation.push(shipUuid);
                } else {
                    aurInZone++;
                    capturingPilotIds.auroran.push(shipUuid);
                }
            }
        }

        // 2. Advance Orbital Sector Capture
        const dtSeconds = time.delta_s > 0 ? time.delta_s : 0.016;
        const captureResult = controller.stepSectorCapture({
            systemId,
            fedShipsInZone: fedInZone,
            aurShipsInZone: aurInZone,
            capturingPilotIds,
            dtSeconds,
            now: time.time,
        });

        let forceBroadcast = false;

        if (captureResult.flippedTo) {
            forceBroadcast = true;
            const winnerFaction = captureResult.flippedTo;
            const winnerGovt = conquestGovtFromFaction(winnerFaction);
            const factionLabel = winnerFaction === 'federation' ? 'Federation' : 'Auroran Empire';
            const sectorLabel = CONQUEST_SYSTEM_LABELS[systemId] ?? systemId;

            // Pay team-wide credit bonus + advance Capture War Contracts
            for (const [playerUuid, pState] of conquestPlayers) {
                const playerEnt = entities.get(playerUuid);
                if (!playerEnt) continue;
                const pFaction = conquestFactionFromGovt(playerConquestFaction(pState));
                if (pFaction === winnerFaction) {
                    pState.credits = Math.max(0, (pState.credits ?? 0) + CONQUEST_CAPTURE_TEAM_CREDIT_BONUS);
                    const contractCompletions = advanceConquestContracts(
                        pState,
                        { kind: 'capture', systemId, newOwner: winnerFaction },
                        true,
                    );
                    for (const completed of contractCompletions) {
                        controller.addWarScore(completed.faction, completed.warScoreReward, time.time);
                    }
                    const authority = playerEnt.components.get(CombatAuthorityComponent);
                    if (authority && !authority.retired) {
                        authority.state.credits = pState.credits;
                        authority.commit();
                        authority.project(playerEnt);
                    }
                    const extraContract = contractCompletions.length > 0
                        ? ` + Contract (+${contractCompletions[0]!.creditReward.toLocaleString()} cr)`
                        : '';
                    playerEnt.components.set(BoardingNoticeComponent, {
                        text: `🚩 ${sectorLabel} captured by ${factionLabel}! +${CONQUEST_CAPTURE_TEAM_CREDIT_BONUS.toLocaleString()} cr team bonus${extraContract}`,
                    });
                } else {
                    playerEnt.components.set(BoardingNoticeComponent, {
                        text: `⚠️ ${factionLabel} seized orbital control of ${sectorLabel}!`,
                    });
                }
            }

            // Spawn 2 allied defense patrol warships at the newly captured sector
            const usedCallsigns = new Set<string>();
            for (const ent of entities.values()) {
                const b = ent.components.get(ConquestBotComponent);
                if (b) usedCallsigns.add(b.callsign);
            }
            for (let i = 0; i < 2; i++) {
                const callsign = pickUniqueConquestCallsign(winnerGovt, usedCallsigns);
                usedCallsigns.add(callsign);
                const archetype = pickConquestArchetype(callsign);
                const bearing = (i * Math.PI) + Math.random() * 0.6;
                const spawnPos = new Position(
                    captureCenter.x + Math.cos(bearing) * 90,
                    captureCenter.y + Math.sin(bearing) * 90,
                );
                try {
                    const patrol = spawnConquestBotEntity(
                        gameData,
                        budget,
                        {
                            callsign,
                            archetype,
                            mode: 'attack',
                            factionGovt: winnerGovt,
                            homeSystem: winnerFaction === 'auroran'
                                ? CONQUEST_AURORA_SYSTEM
                                : CONQUEST_SOL_SYSTEM,
                            tier: 2,
                            gatheredCredits: 0,
                            lastModeSwitchAt: time.time,
                            upgradePending: false,
                        },
                        spawnPos,
                        new Angle(bearing),
                        new Vector(Math.cos(bearing) * 55, Math.sin(bearing) * 55),
                    );
                    if (patrol) {
                        entities.set(uuid(), patrol);
                    }
                } catch {
                    break;
                }
            }
        }

        // 3. Tick global war tickets, Victory trigger & Auto-Reset loop
        const matchTick = controller.tickMatch(time.time);
        if (matchTick.victoryTriggered) {
            forceBroadcast = true;
            const winnerLabel = matchTick.victoryTriggered === 'federation'
                ? 'FEDERATION VICTORY'
                : 'AURORAN EMPIRE VICTORY';
            const reason = controller.getState().victoryReason ?? '';
            for (const [playerUuid] of conquestPlayers) {
                entities.get(playerUuid)?.components.set(BoardingNoticeComponent, {
                    text: `🏆 ${winnerLabel}! ${reason}`,
                });
            }
        } else if (matchTick.matchReset) {
            forceBroadcast = true;
            const matchNum = controller.getState().matchNumber;
            runtime.matchStartedAt = time.time;
            runtime.nextRivalRaidWaveAt = undefined;
            for (const [playerUuid] of conquestPlayers) {
                entities.get(playerUuid)?.components.set(BoardingNoticeComponent, {
                    text: `⚔️ Galactic Conquest Match #${matchNum} started — contest the Frontier!`,
                });
            }
        }

        // 4. Replicate server-authoritative ConquestWorldStateComponent to clients
        const version = controller.getVersion();
        const prevBroadcast = runtime.lastStateBroadcast;
        const stateEnt = entities.get(CONQUEST_STATE_ENTITY_UUID);
        const broadcastDue = !stateEnt
            || forceBroadcast
            || !prevBroadcast
            || time.time < prevBroadcast.at
            || (
                prevBroadcast.version !== version
                && (time.time - prevBroadcast.at) >= CONQUEST_STATE_BROADCAST_INTERVAL_MS
            );

        if (broadcastDue) {
            const snapshot = controller.toReplicatedSnapshot();
            if (stateEnt) {
                stateEnt.components.set(ConquestWorldStateComponent, snapshot);
            } else {
                const created = new Entity('ConquestMatchState')
                    .addComponent(MultiplayerData, { owner: 'server' })
                    .addComponent(ConquestWorldStateComponent, snapshot);
                entities.set(CONQUEST_STATE_ENTITY_UUID, created);
            }
            runtime.lastStateBroadcast = { at: time.time, version };
        }
    },
});

const ConquestBotRuntimeCleanupSystem = new System({
    name: 'ConquestBotRuntimeCleanup',
    events: [DeleteEvent],
    args: [ConquestBotComponent, UUID, ConquestRuntimeResource] as const,
    step(_bot, botUuid, runtime) {
        runtime.lastEnemySeenByBot.delete(botUuid);
        runtime.miningCreditAccumByBot.delete(botUuid);
    },
});

/**
 * When any ship is destroyed in a Conquest pocket system, drop floating Salvage
 * Ore chunks proportional to the ship's hull cost so kills reward nearby
 * fighters directly via their auto-collector, record war score & scoreboard
 * stats, and advance active Kill War Contracts!
 */
const ConquestSalvageDropSystem = new System({
    name: 'ConquestSalvageDrop',
    events: [DeathEvent],
    args: [
        ShipComponent,
        Optional(ShipDataComponent),
        Optional(ConquestBotComponent),
        Optional(PlayerStateComponent),
        Optional(LastAttackerComponent),
        MovementStateComponent,
        Entities,
        PlatformResource,
        SystemIdResource,
        EntityBudgetResource,
        ConquestPlayersQuery,
        Optional(TimeResource),
        Optional(RealmModeResource),
        Optional(ConquestMatchControllerResource),
    ] as const,
    step(
        shipComp,
        shipData,
        victimBot,
        victimPlayer,
        lastAttackerUuid,
        movement,
        entities,
        platform,
        systemId,
        budget,
        players,
        time,
        systemGameMode,
        matchControllerResource,
    ) {
        if (platform !== 'node' || !isConquestPocketSystem(systemId)) {
            return;
        }
        if (systemGameMode !== undefined && systemGameMode !== 'conquest') {
            return;
        }
        const hasConquestPlayer = players.some(([, state]) => isConquestMode(state));
        if (!hasConquestPlayer) {
            return;
        }
        const cost = shipData?.cost ?? 30_000;
        const bounty = Math.max(4_500, Math.round(cost * 0.35));
        const victimTier = estimateHullCombatTier(shipComp?.id, victimBot?.tier);
        const victimFaction: ConquestFaction | undefined = victimBot
            ? conquestFactionFromGovt(victimBot.factionGovt)
            : (victimPlayer && isConquestMode(victimPlayer)
                ? conquestFactionFromGovt(playerConquestFaction(victimPlayer, shipComp?.id))
                : undefined);
        const now = time?.time ?? 0;
        const matchController = resolveConquestMatchController(matchControllerResource);

        // Award direct Combat Kill Bounty, War Score & Contract progress to the killer
        if (lastAttackerUuid) {
            const killerEnt = entities.get(lastAttackerUuid);
            const killerPlayer = killerEnt?.components.get(PlayerStateComponent);
            const killerBot = killerEnt?.components.get(ConquestBotComponent);
            const killerShipId = killerEnt?.components.get(ShipComponent)?.id;

            if (killerEnt && killerPlayer && isConquestMode(killerPlayer)) {
                const killerFaction = conquestFactionFromGovt(
                    playerConquestFaction(killerPlayer, killerShipId),
                );
                const isFriendlyFire = victimFaction !== undefined && victimFaction === killerFaction;

                killerPlayer.credits = Math.max(0, (killerPlayer.credits ?? 0) + bounty);
                killerPlayer.kills = (killerPlayer.kills ?? 0) + 1;

                let warPoints = 0;
                let contractNotice = '';
                if (!isFriendlyFire) {
                    warPoints = matchController.recordKill({
                        killerId: lastAttackerUuid,
                        killerName: killerPlayer.pilotName || 'Captain',
                        killerFaction,
                        killerTier: estimateHullCombatTier(killerShipId),
                        systemId,
                        isBot: false,
                        victimTier,
                        bounty,
                        now,
                    });
                    const enemyFaction: ConquestFaction = victimFaction
                        ?? (killerFaction === 'federation' ? 'auroran' : 'federation');
                    const completed = advanceConquestContracts(
                        killerPlayer,
                        { kind: 'kill', victimTier, victimFaction: enemyFaction },
                        true,
                    );
                    for (const c of completed) {
                        matchController.addWarScore(c.faction, c.warScoreReward, now);
                    }
                    if (completed.length > 0) {
                        contractNotice = ` • 🏆 ${completed[0]!.title} (+${completed[0]!.creditReward.toLocaleString()} cr)`;
                    }
                }

                const authority = killerEnt.components.get(CombatAuthorityComponent);
                if (authority && !authority.retired) {
                    authority.state.credits = killerPlayer.credits;
                    authority.commit();
                    authority.project(killerEnt);
                }
                const victimLabel = victimBot?.callsign
                    ? `${victimBot.callsign} (${shipData?.name ?? 'Warship'})`
                    : (victimPlayer?.pilotName
                        ? `CMDR ${victimPlayer.pilotName} (${shipData?.name ?? 'Warship'})`
                        : (shipData?.name ?? 'Enemy Ship'));
                const warScoreTag = warPoints > 0 ? ` • +${warPoints} War Score` : '';
                killerEnt.components.set(BoardingNoticeComponent, {
                    text: `💥 Destroyed ${victimLabel} — +${bounty.toLocaleString()} cr bounty${warScoreTag}${contractNotice}`,
                });
            } else if (killerBot) {
                killerBot.gatheredCredits += bounty;
                const killerFaction = conquestFactionFromGovt(killerBot.factionGovt);
                if (victimFaction === undefined || victimFaction !== killerFaction) {
                    matchController.recordKill({
                        killerId: lastAttackerUuid,
                        killerName: killerBot.callsign,
                        killerFaction,
                        killerTier: estimateHullCombatTier(killerShipId, killerBot.tier),
                        systemId,
                        isBot: true,
                        victimTier,
                        bounty,
                        now,
                    });
                }
            }
        }

        const totalTons = Math.max(3, Math.min(24, Math.round(cost / 12_000)));
        const chunks = Math.min(3, totalTons);
        const tonsPerChunk = Math.max(1, Math.floor(totalTons / chunks));
        enforceOreEntityCap(entities, chunks);
        for (let i = 0; i < chunks; i++) {
            const origin = new Position(
                movement.position.x + (Math.random() - 0.5) * 30,
                movement.position.y + (Math.random() - 0.5) * 30,
            );
            const salvage = makeOre('nova:140', 'Salvage Core', tonsPerChunk, origin, undefined, time?.time);
            if (!reserveEntity(budget, salvage, 'asteroid')) {
                break;
            }
            salvage.components.set(MultiplayerData, { owner: 'server' });
            entities.set(uuid(), salvage);
        }
    },
});

export const ConquestModePlugin: Plugin = {
    name: 'ConquestModePlugin',
    build(world) {
        world.resources.set(ConquestRuntimeResource, createConquestRuntimeState());
        const deltaMaker = world.resources.get(DeltaResource);
        if (deltaMaker) {
            deltaMaker.addComponent(ConquestBotComponent, {
                componentType: ConquestBotStateCodec,
            });
            deltaMaker.addComponent(ConquestWorldStateComponent, {
                componentType: ConquestWorldStateCodec,
            });
        }
        world.addComponent(ConquestBotComponent);
        world.addComponent(ConquestWorldStateComponent);
        world.addSystem(ConquestBotLifecycleSystem);
        world.addSystem(ConquestMatchSystem);
        world.addSystem(ConquestBotRuntimeCleanupSystem);
        world.addSystem(ConquestSalvageDropSystem);
        world.addSystem(VellosFuelRegenSystem);
    },
    remove(world) {
        resetConquestRuntimeState(world.resources.get(ConquestRuntimeResource));
        world.removeSystem(VellosFuelRegenSystem);
        world.removeSystem(ConquestSalvageDropSystem);
        world.removeSystem(ConquestBotRuntimeCleanupSystem);
        world.removeSystem(ConquestMatchSystem);
        world.removeSystem(ConquestBotLifecycleSystem);
        world.resources.delete(ConquestRuntimeResource);
    },
};

const VELLOS_FUEL_REGEN_PER_SEC: Readonly<Record<string, number>> = {
    'nova:173': 90,
    'nova:381': 90,
    'nova:174': 180,
    'nova:382': 180,
    'nova:175': 800,
    'nova:383': 800,
};

/**
 * Regenerates jump/weapon energy (`playerState.fuel`) for Vell-os psychic ships
 * and ships with positive `energyRecharge` so fuel-powered psychic beams and
 * hyperspace jumps work continuously in flight.
 */
const VellosFuelRegenSystem = new System({
    name: 'VellosFuelRegen',
    args: [
        PlayerStateComponent,
        ShipComponent,
        Optional(ShipDataComponent),
        Optional(ShipPhysicsComponent),
        TimeResource,
        GetEntity,
    ] as const,
    step(playerState, ship, shipData, shipPhysics, time, entity) {
        const vellosRegen = VELLOS_FUEL_REGEN_PER_SEC[ship.id];
        const rawEnergyRecharge = shipPhysics?.energyRecharge ?? 0;
        const finiteEnergyRecharge = Number.isFinite(rawEnergyRecharge) ? rawEnergyRecharge : 0;
        const regenPerSec = vellosRegen !== undefined
            ? Math.max(vellosRegen, finiteEnergyRecharge)
            : finiteEnergyRecharge;
        if (regenPerSec <= 0) {
            return;
        }
        const maxFuel = Math.max(
            shipData?.fuelCapacity ?? 0,
            shipPhysics?.energy ?? 0,
            vellosRegen !== undefined ? 1_000 : 0,
        );
        const currentFuel = playerState.fuel ?? 0;
        if (currentFuel >= maxFuel) {
            return;
        }
        const nextFuel = Math.min(
            maxFuel,
            currentFuel + regenPerSec * (time.delta_s || 0.016),
        );
        playerState.fuel = nextFuel;
        if (playerState.combatResources) {
            playerState.combatResources.fuel = nextFuel;
        }
        const authority = entity.components.get(CombatAuthorityComponent);
        if (authority && !authority.retired) {
            authority.regenFuel(nextFuel);
        }
    },
});
