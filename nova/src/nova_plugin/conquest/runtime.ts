import { ArgsToData, GetEntity, UUID } from 'nova_ecs/arg_types';
import { Angle } from 'nova_ecs/datatypes/angle';
import { BOUNDARY, Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Optional } from 'nova_ecs/optional';
import { ArenaProtectionComponent } from '../arena_protection';
import {
    MovementPhysicsComponent,
    MovementState,
    MovementStateComponent,
} from 'nova_ecs/plugins/movement_plugin';
import { MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { Query } from 'nova_ecs/query';
import { Resource } from 'nova_ecs/resource';
import { AsteroidComponent, OreComponent } from '../asteroid_plugin';
import { CloakStateComponent } from '../cloaking_plugin';
import { HitboxHullComponent, Hull } from '../collisions_plugin';
import { DisabledComponent, PlayerDeathComponent } from '../death_plugin';
import { DestructionStartedComponent } from '../destruction_state';
import { HiredEscortComponent } from '../escort_plugin';
import { OwnerComponent, SourceComponent } from '../fire_weapon_plugin';
import { ArmorComponent, ShieldComponent } from '../health_plugin';
import { JumpStateComponent } from '../jump_plugin';
import { GovtComponent } from '../npc_components';
import { OutfitsStateComponent } from '../outfit_plugin';
import { PlanetComponent, PlanetDataComponent, PlanetType } from '../planet_plugin';
import { PlayerStateComponent } from '../player_state';
import { ProjectileComponent } from '../projectile_data';
import { ShipComponent, ShipDataComponent } from '../ship_plugin';
import { TargetComponent } from '../target_component';
import { WeaponsStateComponent } from '../weapons_state';
import {
    ALL_CONQUEST_UPGRADE_HULLS,
    AURORAN_GARRISON_TIERS,
    AURORAN_GOVT,
    CONQUEST_AURORA_PLANET,
    CONQUEST_AURORA_SYSTEM,
    CONQUEST_BOT_OUTFIT_IDS,
    CONQUEST_BOT_UPGRADE_BASE_COST,
    CONQUEST_SOL_PLANET,
    CONQUEST_SYSTEM_LABELS,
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
    Optional(ShipDataComponent),
    Optional(OutfitsStateComponent),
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
    Optional(PlanetDataComponent),
    Optional(HitboxHullComponent),
] as const, 'ConquestPlanets');

export const ConquestProjectilesQuery = new Query([
    UUID,
    MovementStateComponent,
    ProjectileComponent,
    Optional(SourceComponent),
    Optional(OwnerComponent),
] as const, 'ConquestProjectiles');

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
    Optional(ShipDataComponent),
    Optional(WeaponsStateComponent),
    Optional(OutfitsStateComponent),
    Optional(MovementPhysicsComponent),
    Optional(ArenaProtectionComponent),
] as const, 'ConquestShips');

/**
 * Optional non-invasive telemetry hook used by the headless simulation test
 * harness (unset in production, zero overhead when absent).
 */
export interface ConquestTelemetryHook {
    onOreScooped?(systemId: string, botId: string, commodity: string, tons: number): void;
    onPlanetHarvested?(systemId: string, botId: string, planetId: string, commodity: string, tons: number): void;
    onCargoSold?(
        systemId: string,
        botId: string,
        planetId: string,
        tons: number,
        credits: number,
        crossPlanet: boolean,
        crossSystem: boolean,
    ): void;
    onBotDocked?(
        systemId: string,
        botId: string,
        planetId: string,
        healthRatio: number,
        reason: string,
        now: number,
    ): void;
    onBotUndocked?(
        systemId: string,
        botId: string,
        planetId: string,
        dwellMs: number,
        startHealthRatio: number,
        endHealthRatio: number,
        escapeJump: boolean,
        now: number,
        hullUpgraded?: boolean,
    ): void;
    onHullUpgraded?(
        systemId: string,
        botId: string,
        fromTier: number,
        toTier: number,
        shipId: string,
    ): void;
    onOutfitPurchased?(
        systemId: string,
        botId: string,
        outfitId: string,
        price: number,
    ): void;
    onAttackInitiated?(
        systemId: string,
        botId: string,
        attackerRating: number,
        targetRating: number,
        targetHealthRatio: number,
        targetDist: number,
    ): void;
    onFleeInitiated?(
        systemId: string,
        botId: string,
        selfRating: number,
        threatRating: number,
        healthRatio: number,
        reason: string,
    ): void;
    onJumpArrived?(
        fromSystem: string,
        toSystem: string,
        botId: string,
        arrivalMode: string,
    ): void;
}

export const ConquestTelemetryHookResource =
    new Resource<ConquestTelemetryHook>('ConquestTelemetryHookResource');

export type StablePilotStoreLookup = {
    getTokenForPeer(peerId: string): string | undefined;
    getPublicPilotId?(token: string): string;
};

/**
 * Resolve a stable human leaderboard ID from MultiplayerData.owner + PlayerStore
 * (publicPilotId -> owner peer -> shipUuid fallback) so ship hull swaps or shared
 * pilot names never duplicate or hide a player's leaderboard entry.
 */
export function resolveStableArenaPilotId(
    owner: string | undefined,
    fallbackShipUuid: string,
    playerStore?: StablePilotStoreLookup,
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

/**
 * Stable, unique per-pilot identity across landing/undocking and entity re-insertion:
 * - Bots use `botId`.
 * - Human players use `player:${resolveStableArenaPilotId(owner, uuid, playerStore)}`
 *   (never non-unique `pilotName`, preventing cross-player collisions on `"Captain"`).
 * - Other NPCs fall back to `uuid`.
 */
export function resolvePilotKeyFromParts(
    botId: string | undefined,
    isPlayer: boolean,
    owner: string | undefined,
    uuid: string,
    playerStore?: StablePilotStoreLookup,
): string {
    if (botId) {
        return botId;
    }
    if (isPlayer) {
        return `player:${resolveStableArenaPilotId(owner, uuid, playerStore)}`;
    }
    return uuid;
}

export function resolveShipPilotKey(
    entity: import('nova_ecs/entity').Entity,
    uuid: string,
    playerStore?: StablePilotStoreLookup,
): string {
    const bot = entity.components.get(ConquestBotComponent);
    const isPlayer = entity.components.has(PlayerStateComponent);
    const owner = entity.components.get(MultiplayerData)?.owner;
    return resolvePilotKeyFromParts(bot?.botId, isPlayer, owner, uuid, playerStore);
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
    botHarvestAccumMsByBot: Map<string, number>;
    friendlyFireByPair: Map<string, FriendlyFireAccumulator>;
    shipCombatRatingByUuid: Map<string, number>;
    shipRatingsUpdatedAt?: number;
    lastStateBroadcast?: { at: number; version: number };
    lastPilotSyncAt?: number;
}

export const ConquestRuntimeResource =
    new Resource<ConquestRuntimeState>('ConquestRuntimeResource');

export function createConquestRuntimeState(): ConquestRuntimeState {
    return {
        lastEnemySeenByBot: new Map(),
        botHarvestAccumMsByBot: new Map(),
        friendlyFireByPair: new Map(),
        shipCombatRatingByUuid: new Map(),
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
    runtime.botHarvestAccumMsByBot.clear();
    runtime.friendlyFireByPair.clear();
    runtime.shipCombatRatingByUuid.clear();
    runtime.shipRatingsUpdatedAt = undefined;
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
    const warmOutfitAndWeapons = (outfitId: string) => {
        void gameData.data.Outfit.get?.(outfitId)?.then(outfit => {
            if (!outfit?.weapons) return;
            for (const weaponId of Object.keys(outfit.weapons)) {
                void gameData.data.Weapon.get?.(weaponId)?.catch(() => {});
            }
        })?.catch(() => {});
    };
    for (const id of ALL_CONQUEST_UPGRADE_HULLS) {
        void gameData.data.Ship.get(id).then(ship => {
            if (!ship?.outfits) return;
            for (const outfitId of Object.keys(ship.outfits)) {
                warmOutfitAndWeapons(outfitId);
            }
        }).catch(() => {});
    }
    for (const outfitId of CONQUEST_BOT_OUTFIT_IDS) {
        warmOutfitAndWeapons(outfitId);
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

export interface ConquestSystemPlanet {
    readonly uuid?: string;
    readonly id: string;
    readonly name: string;
    readonly position: Position;
    readonly radius: number;
    readonly canLand: boolean;
    readonly isStation: boolean;
    readonly inhabited: boolean;
}

function planetRadiusFromHull(hull?: Hull): number {
    if (hull) {
        const bbox = hull.bbox;
        const halfW = (bbox.maxX - bbox.minX) * 0.5;
        const halfH = (bbox.maxY - bbox.minY) * 0.5;
        if (
            Number.isFinite(halfW)
            && Number.isFinite(halfH)
            && halfW >= 0
            && halfH >= 0
            && (halfW > 0 || halfH > 0)
        ) {
            return Math.max(40, Math.min(220, Math.round((halfW + halfH) * 0.5)));
        }
    }
    return 80;
}

const cachedSystemPlanets = new WeakMap<object, Map<string, ConquestSystemPlanet[]>>();

function fallbackOriginPlanetForSystem(systemId: string): ConquestSystemPlanet {
    return {
        id: systemId === CONQUEST_AURORA_SYSTEM ? CONQUEST_AURORA_PLANET : CONQUEST_SOL_PLANET,
        name: CONQUEST_SYSTEM_LABELS[systemId] ?? 'Homeworld',
        position: ORIGIN_POSITION,
        radius: 80,
        canLand: true,
        isStation: false,
        inhabited: true,
    };
}

export type ConquestPlanetRowInput = readonly [
    string,
    MovementState,
    PlanetType,
    { name?: string; flags?: number; inhabited?: boolean } | undefined,
    Hull | undefined,
] | readonly [string, MovementState, PlanetType];

export function resolveConquestSystemPlanets(
    gameData: import('novadatainterface/GameDataInterface').GameDataInterface,
    systemId: string,
    livePlanets: ReadonlyArray<ConquestPlanetRowInput>,
): ConquestSystemPlanet[] {
    if (livePlanets.length > 0) {
        const liveList: ConquestSystemPlanet[] = new Array(livePlanets.length);
        for (let i = 0; i < livePlanets.length; i++) {
            const entry = livePlanets[i]!;
            const entityUuid = entry[0];
            const pos = entry[1].position;
            const planet = entry[2];
            const planetData = entry.length > 3 ? entry[3] : undefined;
            const hull = entry.length > 4 ? entry[4] : undefined;
            const flags = planet.flags ?? planetData?.flags;
            const name = planet.name ?? planetData?.name ?? planet.id;
            const inhabited = planet.inhabited !== false
                && planetData?.inhabited !== false
                && (flags === undefined || (flags & 0x0020) === 0);
            const isStation = flags !== undefined
                ? (flags & 0x0010) !== 0
                : /\b(station|depot|orbital|starport)\b/i.test(name);
            const canLand = inhabited && planet.canLand !== false;
            liveList[i] = {
                uuid: entityUuid,
                id: planet.id,
                name,
                position: pos,
                radius: planetRadiusFromHull(hull),
                canLand,
                isStation,
                inhabited,
            };
        }
        return liveList;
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
    const cachedList: ConquestSystemPlanet[] = [];
    for (const pid of sys?.planets ?? []) {
        const planet = gameData.data.Planet.getCached?.(pid);
        if (planet?.position) {
            const flags = planet.flags;
            const inhabited = planet.inhabited !== false
                && (flags === undefined || (flags & 0x0020) === 0);
            const isStation = flags !== undefined
                ? (flags & 0x0010) !== 0
                : /\b(station|depot|orbital|starport)\b/i.test(planet.name || '');
            cachedList.push({
                id: planet.id,
                name: planet.name || planet.id,
                position: new Position(planet.position[0], planet.position[1]),
                radius: 80,
                canLand: inhabited && planet.canLand !== false,
                isStation,
                inhabited,
            });
        }
    }
    if (cachedList.length > 0) {
        perGameData.set(systemId, cachedList);
        return cachedList;
    }
    return [fallbackOriginPlanetForSystem(systemId)];
}

/** Backward-compatible helper returning only planet positions. */
export function resolveConquestSystemPlanetPositions(
    gameData: import('novadatainterface/GameDataInterface').GameDataInterface,
    systemId: string,
    livePlanets: ReadonlyArray<ConquestPlanetRowInput>,
): Position[] {
    return resolveConquestSystemPlanets(gameData, systemId, livePlanets).map(p => p.position);
}

export type ConquestPlayersRows = ArgsToData<[typeof ConquestPlayersQuery]>[0];
export type ConquestBotsRows = ArgsToData<[typeof ConquestBotsQuery]>[0];
export type ConquestAsteroidsRows = ArgsToData<[typeof ConquestAsteroidsQuery]>[0];
export type ConquestOresRows = ArgsToData<[typeof ConquestOresQuery]>[0];
export type ConquestPlanetsRows = ArgsToData<[typeof ConquestPlanetsQuery]>[0];
export type ConquestProjectilesRows = ArgsToData<[typeof ConquestProjectilesQuery]>[0];
export type ConquestShipsRows = ArgsToData<[typeof ConquestShipsQuery]>[0];
