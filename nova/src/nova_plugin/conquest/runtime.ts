import { ArgsToData, GetEntity, UUID } from 'nova_ecs/arg_types';
import { Angle } from 'nova_ecs/datatypes/angle';
import { BOUNDARY, Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Optional } from 'nova_ecs/optional';
import {
    MovementPhysicsComponent,
    MovementStateComponent,
} from 'nova_ecs/plugins/movement_plugin';
import { MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { Query } from 'nova_ecs/query';
import { Resource } from 'nova_ecs/resource';
import { AsteroidComponent, OreComponent } from '../asteroid_plugin';
import { CloakStateComponent } from '../cloaking_plugin';
import { DisabledComponent, PlayerDeathComponent } from '../death_plugin';
import { DestructionStartedComponent } from '../destruction_state';
import { HiredEscortComponent } from '../escort_plugin';
import { OwnerComponent } from '../fire_weapon_plugin';
import { ArmorComponent, ShieldComponent } from '../health_plugin';
import { JumpStateComponent } from '../jump_plugin';
import { GovtComponent } from '../npc_components';
import { PlanetComponent } from '../planet_plugin';
import { PlayerStateComponent } from '../player_state';
import { ShipComponent } from '../ship_plugin';
import { TargetComponent } from '../target_component';
import { WeaponsStateComponent } from '../weapons_state';
import {
    ALL_CONQUEST_UPGRADE_HULLS,
    AURORAN_GARRISON_TIERS,
    AURORAN_GOVT,
    CONQUEST_BOT_UPGRADE_BASE_COST,
    CONQUEST_SYSTEM_POSITIONS,
    ConquestBotArchetype,
    ConquestBotComponent,
    FEDERATION_GARRISON_TIERS,
    hullTiersForBot,
} from '../conquest_config';

export const ConquestPlayersQuery = new Query([
    UUID,
    PlayerStateComponent,
    MovementStateComponent,
] as const, 'ConquestPlayers');

export const ConquestBotsQuery = new Query([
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

export const ConquestAsteroidsQuery = new Query([
    UUID,
    MovementStateComponent,
    AsteroidComponent,
] as const, 'ConquestAsteroids');

export const ConquestOresQuery = new Query([
    UUID,
    OreComponent,
    MovementStateComponent,
] as const, 'ConquestOres');

export const ConquestPlanetsQuery = new Query([
    UUID,
    MovementStateComponent,
    PlanetComponent,
] as const, 'ConquestPlanets');

export const ConquestShipsQuery = new Query([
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

/**
 * Resolve a stable human leaderboard ID from MultiplayerData.owner + PlayerStore
 * (publicPilotId -> owner peer -> shipUuid fallback) so ship hull swaps or shared
 * pilot names never duplicate or hide a player's leaderboard entry.
 */
export function resolveStableArenaPilotId(
    owner: string | undefined,
    fallbackShipUuid: string,
    playerStore?: {
        getTokenForPeer(peerId: string): string | undefined;
        getPublicPilotId?(token: string): string;
    },
): string {
    if (owner && owner !== 'server') {
        const token = playerStore?.getTokenForPeer(owner);
        if (token) {
            const publicId = playerStore?.getPublicPilotId?.(token);
            if (publicId) {
                return publicId;
            }
        }
        return owner;
    }
    return fallbackShipUuid;
}

export function upgradeCostForTier(tier: number): number {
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
export interface FriendlyFireAccumulator {
    damage: number;
    hits: number;
    lastAt: number;
}

export interface ConquestRuntimeState {
    nextBotSpawnAt?: number;
    nextRivalRaidWaveAt?: number;
    matchStartedAt?: number;
    lastMatchGeneration?: number;
    lastBotResetGeneration?: number;
    lastEnemySeenByBot: Map<string, number>;
    miningCreditAccumByBot: Map<string, number>;
    friendlyFireByPair: Map<string, FriendlyFireAccumulator>;
    lastStateBroadcast?: { at: number; version: number };
    lastPilotSyncAt?: number;
}

export const ConquestRuntimeResource =
    new Resource<ConquestRuntimeState>('ConquestRuntimeResource');

export function createConquestRuntimeState(): ConquestRuntimeState {
    return {
        lastEnemySeenByBot: new Map(),
        miningCreditAccumByBot: new Map(),
        friendlyFireByPair: new Map(),
    };
}

export const CONQUEST_RIVAL_RAID_WAVE_INTERVAL_MS = 32_000;
export const CONQUEST_FRONTIER_WAVE_INTERVAL_MS = 18_000;
const warmedGameDataSets = new WeakSet<object>();

export function resetConquestRuntimeState(runtime?: ConquestRuntimeState): void {
    if (!runtime) {
        return;
    }
    runtime.nextBotSpawnAt = undefined;
    runtime.nextRivalRaidWaveAt = undefined;
    runtime.matchStartedAt = undefined;
    runtime.lastMatchGeneration = undefined;
    runtime.lastBotResetGeneration = undefined;
    runtime.lastEnemySeenByBot.clear();
    runtime.miningCreditAccumByBot.clear();
    runtime.friendlyFireByPair.clear();
    runtime.lastStateBroadcast = undefined;
    runtime.lastPilotSyncAt = undefined;
}

export function warmConquestHulls(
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

export const ORIGIN_POSITION = new Position(0, 0);
export const ZERO_VECTOR = new Vector(0, 0);
const WORLD_PERIOD = BOUNDARY * 2;
export const CONQUEST_TACTICAL_REASSESS_MS = 125; // ~8 Hz tactical reassessment (steering/aim stay 60 Hz)

export function wrappedDelta(from: number, to: number): number {
    let d = to - from;
    if (d >= BOUNDARY) d -= WORLD_PERIOD;
    else if (d < -BOUNDARY) d += WORLD_PERIOD;
    return d;
}

export function wrappedDistSq(ax: number, ay: number, bx: number, by: number): number {
    const dx = wrappedDelta(ax, bx);
    const dy = wrappedDelta(ay, by);
    return dx * dx + dy * dy;
}

export function wrappedAngleBetween(fromX: number, fromY: number, toX: number, toY: number): Angle {
    const dx = wrappedDelta(fromX, toX);
    const dy = wrappedDelta(fromY, toY);
    return new Angle(Math.atan2(dx, -dy));
}

export function conquestJumpAngle(sourceSystem: string, destSystem: string): Angle {
    const sourcePos = CONQUEST_SYSTEM_POSITIONS[sourceSystem] ?? [-45, 0];
    const destPos = CONQUEST_SYSTEM_POSITIONS[destSystem] ?? [45, 0];
    return new Angle(Math.atan2(destPos[0] - sourcePos[0], -(destPos[1] - sourcePos[1])));
}


const planetPositionsScratch: Position[] = [];
const allPlanetPositionsScratch: Position[] = [];
const cachedSystemPlanets = new WeakMap<object, Map<string, Position[]>>();
const fallbackOriginPlanets: Position[] = [ORIGIN_POSITION];

export function resolveConquestSystemPlanets(
    gameData: import('novadatainterface/GameDataInterface').GameDataInterface,
    systemId: string,
    livePlanets: ReadonlyArray<readonly [string, import('nova_ecs/plugins/movement_plugin').MovementState, import('../planet_plugin').PlanetType]>,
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


export type ConquestPlayersRows = ArgsToData<[typeof ConquestPlayersQuery]>[0];
export type ConquestBotsRows = ArgsToData<[typeof ConquestBotsQuery]>[0];
export type ConquestAsteroidsRows = ArgsToData<[typeof ConquestAsteroidsQuery]>[0];
export type ConquestOresRows = ArgsToData<[typeof ConquestOresQuery]>[0];
export type ConquestPlanetsRows = ArgsToData<[typeof ConquestPlanetsQuery]>[0];
export type ConquestShipsRows = ArgsToData<[typeof ConquestShipsQuery]>[0];
