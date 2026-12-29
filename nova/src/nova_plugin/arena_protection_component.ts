import * as t from 'io-ts';
import { Component } from 'nova_ecs/component';
import { BOUNDARY, wrappedDistSq } from 'nova_ecs/datatypes/position';
import { Entity } from 'nova_ecs/entity';
import { EntityMap } from 'nova_ecs/entity_map';
import { MultiplayerData, replicationPolicies } from 'nova_ecs/plugins/multiplayer_plugin';
import { Resource } from 'nova_ecs/resource';
import { sameResourceId } from '../common/resource_id';
import { BoardingNoticeComponent } from './boarding_notice';
import {
    ConquestBotComponent,
    estimateHullCombatTier,
    isArenaMode,
    isConquestMode,
    playerConquestFaction,
} from './conquest_config';
import { PlayerDeathComponent } from './damage_events';
import { DestructionStartedComponent } from './destruction_state';
import { parseLoggedShotEntityId } from './fire_sync';
import {
    HiredEscortComponent,
    OwnerComponent,
    SourceComponent,
    walkLivingFleetShips,
} from './fleet_lineage';
import { ArmorComponent, IonizationComponent, ShieldComponent } from './health_plugin';
import { GovtComponent } from './npc_components';
import { PlayerState, PlayerStateComponent } from './player_state';
import { ShipComponent } from './ship_component';
import { WeaponsStateComponent } from './weapons_state';

/** Fresh spawn / respawn protection grace period in Arena realms. */
export const ARENA_SPAWN_PROTECTION_MS = 45_000;
/** How long after an outside-orbit ship-to-ship hit the exact pair stays exempt if fleeing into orbit. */
export const ARENA_IN_COMBAT_TTL_MS = 10_000;
/** Safe-orbit perimeter radius around inhabited planets/stations where orbital sentries patrol & defend. */
export const ARENA_PORT_DEFENSE_ORBIT_RADIUS = 220;
/** Sentries strictly engage targets INSIDE their exact 220u orbital perimeter (never shoot outside). */
export const ARENA_PORT_DEFENSE_RANGE = ARENA_PORT_DEFENSE_ORBIT_RADIUS;
/** Perimeter boundary exported for AI/tests; leaving halts sentry fire while 15s hostility counts down. */
export const ARENA_PORT_DEFENSE_DISENGAGE_RADIUS = ARENA_PORT_DEFENSE_ORBIT_RADIUS;
/** Repeat offense window for escalating a warning + 1s EMP pulse into 15s live sentry defense. */
export const ARENA_PORT_WARNING_WINDOW_MS = 15_000;
/** Fixed, non-stacking duration for active hostile sentry defense & docking denial. */
export const ARENA_PORT_AGGRO_DURATION_MS = 15_000;
/** Cadence between heavy port defense battery shots (fast, reactive defense). */
export const ARENA_PORT_DEFENSE_FIRE_INTERVAL_MS = 500;
/** Damage per live port defense shot against shields (identical across all planets). */
export const ARENA_PORT_DEFENSE_DAMAGE_SHIELD = 180;
/** Damage per live port defense shot against armor (identical across all planets). */
export const ARENA_PORT_DEFENSE_DAMAGE_ARMOR = 140;
/** Strong non-lethal ionization pulse fired as the warning EMP disruptor. */
export const ARENA_PORT_EMP_IONIZATION = 90;
/** 1-second weapon stun applied by the sentries' warning EMP shot. */
export const ARENA_PORT_EMP_WEAPON_JAM_MS = 1_000;
/** Brief beat between an opening EMP disruptor and a first live defense shot (legacy export). */
export const ARENA_PORT_LIVE_FIRE_DELAY_AFTER_EMP_MS = 650;

export const ArenaProtectionCodec = t.intersection([
    t.type({
        spawnProtected: t.boolean,
        safeOrbit: t.boolean,
    }),
    t.partial({
        portAggroSec: t.number,
        portAggroPlanetIds: t.array(t.string),
        portAggroSecByPlanet: t.record(t.string, t.number),
        portWarnPlanetId: t.string,
        portWarnSec: t.number,
        weaponsJammedSec: t.number,
        portBeamPx: t.number,
        portBeamPy: t.number,
        portBeamPlanetId: t.string,
        portBeamEmp: t.boolean,
        portBeamSeq: t.number,
    }),
]);
export type ArenaProtectionStatus = t.TypeOf<typeof ArenaProtectionCodec>;

export const ArenaProtectionComponent =
    new Component<ArenaProtectionStatus>('ArenaProtectionComponent');
replicationPolicies.register(ArenaProtectionComponent, {
    codec: ArenaProtectionCodec,
    authority: 'server',
});

export interface PortWarningEntry {
    planetId: string;
    planetName: string;
    planetX: number;
    planetY: number;
    offenderUuid: string;
    warnedAt: number;
    expiresAt: number;
}

export interface PortAggroEntry {
    planetId: string;
    planetName: string;
    planetX: number;
    planetY: number;
    offenderUuid: string;
    expiresAt: number;
    lastFiredAt: number;
}

export interface PortHostilityAuthority {
    readonly retired?: boolean;
    readonly portHostilityResetEpoch?: number;
    activePortHostilePlanets?(nowWallMs?: number): Array<{ planetId: string; remainingMs: number }>;
    setPortHostilePlanets(
        entries: ReadonlyArray<{ readonly planetId: string; readonly remainingMs: number }>,
        nowWallMs?: number,
        scopedPlanetIds?: readonly string[],
    ): void;
}

export interface InhabitedPortRef {
    id: string;
    name: string;
    x: number;
    y: number;
    govt?: number;
}

export interface ArenaProtectionState {
    /** Explicit spawn/respawn timestamps set ONLY by markArenaShipSpawned (never auto-granted on undock/jump). */
    readonly spawnedAtByUuid: Map<string, number>;
    readonly protectionBrokenByUuid: Set<string>;
    /** Pairwise outside-orbit combat tags (`a|b` sorted -> timestamp) to prevent third-party ganking exploits. */
    readonly outsideCombatPairAt: Map<string, number>;
    readonly portWarningsByKey: Map<string, PortWarningEntry>;
    readonly portAggroByKey: Map<string, PortAggroEntry>;
    readonly portBeamSeqByUuid: Map<string, number>;
    /** Authoritative EMP weapon-jam expiry timestamps (ms) enforced on weapon fire. */
    readonly weaponsJammedUntilByUuid: Map<string, number>;
    /** Last observed `CombatAuthority.portHostilityResetEpoch` per live ship UUID. */
    readonly seenAuthorityResetEpochByUuid: Map<string, number>;
    /** Per-entity set of canonical port IDs already hydrated from `CombatAuthority` in this world. */
    readonly hydratedAuthorityPortsByUuid: Map<string, Set<string>>;
    /** Cached inhabited port positions populated each tick by ArenaProtectionTickSystem. */
    inhabitedPorts: InhabitedPortRef[];
}

export const ArenaProtectionStateResource =
    new Resource<ArenaProtectionState>('ArenaProtectionStateResource');

export function createArenaProtectionState(): ArenaProtectionState {
    return {
        spawnedAtByUuid: new Map(),
        protectionBrokenByUuid: new Set(),
        outsideCombatPairAt: new Map(),
        portWarningsByKey: new Map(),
        portAggroByKey: new Map(),
        portBeamSeqByUuid: new Map(),
        weaponsJammedUntilByUuid: new Map(),
        seenAuthorityResetEpochByUuid: new Map(),
        hydratedAuthorityPortsByUuid: new Map(),
        inhabitedPorts: [],
    };
}

function aggroKey(planetId: string, offenderUuid: string): string {
    return `${planetId}:${offenderUuid}`;
}

function pairKey(a: string, b: string): string {
    return a < b ? `${a}|${b}` : `${b}|${a}`;
}

/**
 * Resolves the direct firing ship UUID/Entity behind a damager ID without
 * walking up hired-escort / bay-fighter ownership chains. Used so port defense
 * can EMP-jam and return fire directly at an offending escort or bay fighter
 * in addition to holding its flagship owner accountable.
 */
export function resolveDirectShooterShipEntity(
    damagerId: string | undefined,
    entities: EntityMap,
    sourceComp: Component<string>,
    ownerComp: Component<{ owner: string }>,
): { uuid: string; entity: Entity } | undefined {
    if (!damagerId) {
        return undefined;
    }
    const damagerEnt = entities.get(damagerId);
    const sourceId = damagerEnt?.components.get(sourceComp);
    const ownerId = damagerEnt?.components.get(ownerComp)?.owner;
    const parsedSource = parseLoggedShotEntityId(damagerId)?.source;

    for (const candidate of [sourceId, ownerId, parsedSource, damagerId]) {
        if (!candidate) continue;
        const ent = entities.get(candidate);
        if (ent && ent.components.has(ShipComponent)) {
            return { uuid: candidate, entity: ent };
        }
    }
    return undefined;
}

/**
 * Resolves the authoritative ship UUID/Entity behind a damager ID:
 * - Unwraps projectile `SourceComponent` and falls back to `OwnerComponent.owner`
 *   when the parent projectile expired (submunitions!).
 * - Attributes bay-launched fighter shots to their living owning Carrier so
 *   fighters cannot bypass Tier 2+ protection or deflect port defense fire.
 */
export function resolveAttackerShipEntity(
    damagerId: string | undefined,
    entities: EntityMap,
    sourceComp: Component<string>,
    ownerComp: Component<{ owner: string }>,
): { uuid: string; entity: Entity } | undefined {
    const direct = resolveDirectShooterShipEntity(damagerId, entities, sourceComp, ownerComp);
    if (!direct) {
        return undefined;
    }
    // Bay-launched fighters and hired escorts -> attribute to the top-level living
    // owning flagship/Carrier so kills credit the owner and respect tier/spawn protection.
    return walkLivingFleetShips(direct.uuid, direct.entity, entities);
}

/**
 * Resolves combat tier for protection checks, failing closed (Tier 2+) for
 * unmapped retail hulls that aren't cheap Shuttle-class ships so unknown ships
 * can never bypass newbie protection or gain permanent Shuttle immunity.
 */
export function resolveEffectiveShipCombatTier(
    shipEntity: Entity | undefined,
    shipId: string | undefined,
    botTier?: number,
): number {
    const mapped = estimateHullCombatTier(shipId, botTier);
    if (mapped > 0 || !shipId || shipId === 'nova:128') {
        return mapped;
    }
    if (shipEntity) {
        // Check durable ship stats via components without importing ShipDataComponent cycles.
        const shieldMax = (shipEntity.components as unknown as Map<{ name: string }, { max?: number }>);
        let maxHp = 0;
        for (const [comp, val] of shieldMax) {
            if (comp.name === 'Shield' || comp.name === 'Armor') {
                maxHp += Math.max(0, val?.max ?? 0);
            }
        }
        if (maxHp >= 300) {
            return 2;
        }
    }
    return 0;
}

export function countNonMissionCargoTons(
    playerState: Pick<PlayerState, 'holds'> | undefined,
): number {
    if (!playerState?.holds?.length) {
        return 0;
    }
    let total = 0;
    for (let i = 0; i < playerState.holds.length; i++) {
        const hold = playerState.holds[i]!;
        if (!hold.isMissionCargo && Number.isFinite(hold.tons) && hold.tons > 0) {
            total += hold.tons;
        }
    }
    return total;
}

export function clearEntityPortHostility(
    state: ArenaProtectionState | undefined,
    uuid: string,
): void {
    if (!state) return;
    state.weaponsJammedUntilByUuid.delete(uuid);
    state.hydratedAuthorityPortsByUuid.delete(uuid);
    for (const [key, entry] of state.portAggroByKey) {
        if (entry.offenderUuid === uuid) {
            state.portAggroByKey.delete(key);
        }
    }
    for (const [key, entry] of state.portWarningsByKey) {
        if (entry.offenderUuid === uuid) {
            state.portWarningsByKey.delete(key);
        }
    }
}

export function markArenaShipSpawned(
    state: ArenaProtectionState | undefined,
    uuid: string,
    nowMs: number,
    authorityResetEpoch?: number,
): void {
    if (!state) return;
    state.spawnedAtByUuid.set(uuid, nowMs);
    state.protectionBrokenByUuid.delete(uuid);
    clearEntityPortHostility(state, uuid);
    if (authorityResetEpoch !== undefined) {
        state.seenAuthorityResetEpochByUuid.set(uuid, authorityResetEpoch);
    }
    for (const k of state.outsideCombatPairAt.keys()) {
        if (k.startsWith(`${uuid}|`) || k.endsWith(`|${uuid}`)) {
            state.outsideCombatPairAt.delete(k);
        }
    }
}

export function hasPendingPortStateForUuid(
    state: ArenaProtectionState,
    uuid: string,
): boolean {
    for (const entry of state.portAggroByKey.values()) {
        if (entry.offenderUuid === uuid) return true;
    }
    for (const entry of state.portWarningsByKey.values()) {
        if (entry.offenderUuid === uuid) return true;
    }
    return false;
}

export function clearArenaShipProtectionTracking(
    state: ArenaProtectionState | undefined,
    uuid: string,
): void {
    if (!state) return;
    state.spawnedAtByUuid.delete(uuid);
    state.protectionBrokenByUuid.delete(uuid);
    state.portBeamSeqByUuid.delete(uuid);
    state.weaponsJammedUntilByUuid.delete(uuid);
    state.hydratedAuthorityPortsByUuid.delete(uuid);
    if (!hasPendingPortStateForUuid(state, uuid)) {
        state.seenAuthorityResetEpochByUuid.delete(uuid);
    }
    for (const k of state.outsideCombatPairAt.keys()) {
        if (k.startsWith(`${uuid}|`) || k.endsWith(`|${uuid}`)) {
            state.outsideCombatPairAt.delete(k);
        }
    }
    // Intentionally keep active portAggroByKey / portWarningsByKey until expiresAt
    // so disconnecting or docking at the same planet cannot dodge active port defense.
}

export function breakArenaProtection(
    state: ArenaProtectionState | undefined,
    uuid: string,
): void {
    if (!state) return;
    state.protectionBrokenByUuid.add(uuid);
}

export function isArenaShipPairInOutsideCombat(
    state: ArenaProtectionState | undefined,
    a: string,
    b: string,
    nowMs: number,
): boolean {
    if (!state) return false;
    const last = state.outsideCombatPairAt.get(pairKey(a, b));
    return last !== undefined && nowMs >= last && (nowMs - last) < ARENA_IN_COMBAT_TTL_MS;
}

export function isArenaShipProtected(
    state: ArenaProtectionState | undefined,
    uuid: string,
    shipId: string | undefined,
    kills: number,
    nonMissionCargoTons: number,
    nowMs: number,
    botTier?: number,
    shipEntity?: Entity,
): boolean {
    if (!state || state.protectionBrokenByUuid.has(uuid)) {
        return false;
    }
    const spawnedAt = state.spawnedAtByUuid.get(uuid);
    if (spawnedAt !== undefined && nowMs >= spawnedAt && (nowMs - spawnedAt) < ARENA_SPAWN_PROTECTION_MS) {
        return true;
    }
    const tier = resolveEffectiveShipCombatTier(shipEntity, shipId, botTier);
    return tier === 0 && kills <= 0 && nonMissionCargoTons <= 0;
}

export function isBlockedByArenaProtection(
    attackerTier: number,
    targetProtected: boolean,
): boolean {
    return targetProtected && attackerTier >= 2;
}

export function isHomePortDefenseExemption(
    port: InhabitedPortRef | undefined,
    opts?: { isConquestFactionWar?: boolean; attackerGovt?: number; victimGovt?: number },
): boolean {
    return Boolean(
        port
        && opts?.isConquestFactionWar
        && port.govt !== undefined
        && opts.attackerGovt !== undefined
        && opts.victimGovt !== undefined
        && opts.attackerGovt === port.govt
        && opts.victimGovt !== port.govt,
    );
}

/**
 * Inside an inhabited port's safe-orbit aura (`ARENA_PORT_DEFENSE_ORBIT_RADIUS`),
 * spawn-protected ships and peaceful Tier 0 Shuttles (even if carrying starter ore)
 * cannot take ship-to-ship damage from ANY tier — unless they broke protection by
 * shooting first, were already fighting this attacker outside orbit, or are enemy
 * faction invaders attacked by the port's own faction defenders in Team Conquest.
 */
export function isBlockedBySafeOrbitProtection(params: {
    state: ArenaProtectionState;
    attackerUuid: string;
    victimUuid: string;
    victimPort: InhabitedPortRef | undefined;
    victimWasProtected: boolean;
    victimTier: number;
    nowMs: number;
    victimIsHuman?: boolean;
    opts?: { isConquestFactionWar?: boolean; attackerGovt?: number; victimGovt?: number };
}): boolean {
    const {
        state,
        attackerUuid,
        victimUuid,
        victimPort,
        victimWasProtected,
        victimTier,
        nowMs,
        victimIsHuman = true,
        opts,
    } = params;
    if (!victimPort || !victimIsHuman) {
        return false;
    }
    if (state.protectionBrokenByUuid.has(victimUuid)) {
        return false;
    }
    if (isHomePortDefenseExemption(victimPort, opts)) {
        return false;
    }
    if (victimWasProtected) {
        return true;
    }
    return victimTier === 0
        && !isArenaShipPairInOutsideCombat(state, attackerUuid, victimUuid, nowMs);
}

/**
 * Resolves the effective combat tier for an attacker, taking the max of the
 * attacker's own tier and any living parent Carrier / flagship tier along the
 * full fleet lineage (e.g. bay fighter -> hired Carrier escort -> player flagship)
 * so Tier 1 bay fighters of a Tier 7 Carrier match `DamageSystem`'s parent-attributed
 * tier check.
 */
export function resolveEffectiveAttackerTier(
    entities: EntityMap,
    attackerEntity: Entity | undefined,
): number {
    if (!attackerEntity) {
        return 0;
    }
    let bestTier = 0;
    walkLivingFleetShips(attackerEntity.uuid, attackerEntity, entities, (_uuid, shipEnt) => {
        const tier = resolveEffectiveShipCombatTier(
            shipEnt,
            shipEnt.components.get(ShipComponent)?.id,
            shipEnt.components.get(ConquestBotComponent)?.tier,
        );
        if (tier > bestTier) {
            bestTier = tier;
        }
    });
    return bestTier;
}

/**
 * Shared launch-time lock guard used by both `fireFromEntityDetailed` (AI/local)
 * and `fireFromPose` (human player server-authoritative fire).
 */
export function stripProtectedTargetForAttacker(
    target: string | undefined,
    entities: EntityMap,
    attackerEntity: Entity,
    isPointDefense: boolean,
): string | undefined {
    if (!target || isPointDefense) {
        return target;
    }
    const targetEnt = entities.get(target);
    const prot = targetEnt?.components.get(ArenaProtectionComponent);
    if (!prot?.spawnProtected) {
        return target;
    }
    if (prot.safeOrbit) {
        return undefined;
    }
    const shooterTier = resolveEffectiveAttackerTier(entities, attackerEntity);
    return isBlockedByArenaProtection(shooterTier, true) ? undefined : target;
}

export function isShipProtectedByEntity(
    state: ArenaProtectionState | undefined,
    entity: Entity | undefined,
    uuid: string,
    nowMs: number,
): boolean {
    if (!state || !entity || state.protectionBrokenByUuid.has(uuid)) {
        return false;
    }
    // Newbie / spawn damage immunity is strictly for human players, never AI bots.
    const playerState = entity.components.get(PlayerStateComponent);
    if (!playerState || !isArenaMode(playerState)) {
        return false;
    }
    const shipId = entity.components.get(ShipComponent)?.id;
    const kills = playerState.kills ?? 0;
    const cargoTons = countNonMissionCargoTons(playerState);
    return isArenaShipProtected(state, uuid, shipId, kills, cargoTons, nowMs, undefined, entity);
}

export function clearPortAggroOnDock(
    state: ArenaProtectionState | undefined,
    uuid: string,
    dockedPlanetId: string,
): void {
    if (!state) return;
    state.weaponsJammedUntilByUuid.delete(uuid);
    for (const [key, entry] of state.portAggroByKey) {
        if (entry.offenderUuid === uuid && !sameResourceId(entry.planetId, dockedPlanetId)) {
            state.portAggroByKey.delete(key);
        }
    }
    for (const [key, entry] of state.portWarningsByKey) {
        if (entry.offenderUuid === uuid && !sameResourceId(entry.planetId, dockedPlanetId)) {
            state.portWarningsByKey.delete(key);
        }
    }
}

export function activePortAggroPlanetIds(
    state: ArenaProtectionState | undefined,
    uuid: string,
    nowMs: number,
): string[] {
    if (!state) return [];
    const ids: string[] = [];
    for (const entry of state.portAggroByKey.values()) {
        if (entry.offenderUuid === uuid && entry.expiresAt > nowMs) {
            if (!ids.includes(entry.planetId)) {
                ids.push(entry.planetId);
            }
        }
    }
    ids.sort();
    return ids;
}

export function activePortWarning(
    state: ArenaProtectionState | undefined,
    uuid: string,
    nowMs: number,
): PortWarningEntry | undefined {
    if (!state) return undefined;
    let best: PortWarningEntry | undefined;
    for (const entry of state.portWarningsByKey.values()) {
        if (entry.offenderUuid === uuid && entry.expiresAt > nowMs) {
            if (!best || entry.expiresAt > best.expiresAt) {
                best = entry;
            }
        }
    }
    return best;
}

export function isPlanetHostileToStatus(
    status: ArenaProtectionStatus | undefined,
    planetId: string | undefined,
): boolean {
    if (!planetId || !status?.portAggroPlanetIds?.length) {
        return false;
    }
    for (let i = 0; i < status.portAggroPlanetIds.length; i++) {
        if (sameResourceId(status.portAggroPlanetIds[i]!, planetId)) {
            return true;
        }
    }
    return false;
}

export function isPlanetWarningStatus(
    status: ArenaProtectionStatus | undefined,
    planetId: string | undefined,
): boolean {
    if (!planetId || !status?.portWarnPlanetId) {
        return false;
    }
    return sameResourceId(status.portWarnPlanetId, planetId);
}

/**
 * Reconciles persistent token-scoped `CombatAuthority` hostility into the live
 * world's `ArenaProtectionState` before firing/syncing:
 * 1. If the authority's `portHostilityResetEpoch` advanced since last observed
 *    for `uuid` (e.g., pilot docked at another peaceful planet, died, or had a
 *    round reset), prunes stale per-world aggro/warnings not hostile in `authority`.
 * 2. Hydrates any active `authority` hostility matching a live port in `ports`
 *    whose port ID is not yet in `hydratedAuthorityPortsByUuid.get(uuid)`.
 *    Because hydration is tracked per `(uuid, planetId)`, planets streamed in
 *    asynchronously across multiple ticks by `MakePlanetsSystem` hydrate on the
 *    exact tick they appear, while naturally sim-time-expired entries are never
 *    resurrected.
 */
export function hydrateAuthorityPortHostility(
    state: ArenaProtectionState | undefined,
    uuid: string,
    authority: PortHostilityAuthority | undefined,
    ports: readonly InhabitedPortRef[],
    nowMs: number,
    nowWallMs = Date.now(),
): void {
    if (!state || !authority || authority.retired || !authority.activePortHostilePlanets) {
        return;
    }
    const authEpoch = authority.portHostilityResetEpoch ?? 0;
    const prevEpoch = state.seenAuthorityResetEpochByUuid.get(uuid);
    const epochChanged = prevEpoch !== undefined && prevEpoch !== authEpoch;
    const authHostiles = authority.activePortHostilePlanets(nowWallMs);

    if (epochChanged) {
        const hydrated = state.hydratedAuthorityPortsByUuid.get(uuid);
        for (const [key, entry] of state.portAggroByKey) {
            if (
                entry.offenderUuid === uuid
                && !authHostiles.some(h => sameResourceId(h.planetId, entry.planetId))
            ) {
                state.portAggroByKey.delete(key);
                hydrated?.delete(entry.planetId);
            }
        }
        for (const [key, entry] of state.portWarningsByKey) {
            if (
                entry.offenderUuid === uuid
                && !authHostiles.some(h => sameResourceId(h.planetId, entry.planetId))
            ) {
                state.portWarningsByKey.delete(key);
            }
        }
    }
    state.seenAuthorityResetEpochByUuid.set(uuid, authEpoch);

    if (authHostiles.length === 0 || ports.length === 0) {
        return;
    }

    let hydrated = state.hydratedAuthorityPortsByUuid.get(uuid);
    for (let i = 0; i < authHostiles.length; i++) {
        const hostile = authHostiles[i]!;
        if (hostile.remainingMs <= 0) continue;
        let matchedPort: InhabitedPortRef | undefined;
        for (let p = 0; p < ports.length; p++) {
            const candidate = ports[p]!;
            if (sameResourceId(candidate.id, hostile.planetId)) {
                matchedPort = candidate;
                break;
            }
        }
        if (!matchedPort) {
            continue;
        }
        if (hydrated?.has(matchedPort.id)) {
            continue;
        }
        if (!hydrated) {
            hydrated = new Set<string>();
            state.hydratedAuthorityPortsByUuid.set(uuid, hydrated);
        }
        hydrated.add(matchedPort.id);

        const key = aggroKey(matchedPort.id, uuid);
        const existing = state.portAggroByKey.get(key);
        if (!existing || existing.expiresAt <= nowMs) {
            state.portAggroByKey.set(key, {
                planetId: matchedPort.id,
                planetName: matchedPort.name,
                planetX: matchedPort.x,
                planetY: matchedPort.y,
                offenderUuid: uuid,
                expiresAt: nowMs + hostile.remainingMs,
                lastFiredAt: nowMs - ARENA_PORT_DEFENSE_FIRE_INTERVAL_MS,
            });
            state.portWarningsByKey.delete(key);
        }
    }
}

export function syncPortHostilityToAuthority(
    state: ArenaProtectionState | undefined,
    uuid: string,
    authority: PortHostilityAuthority | undefined,
    nowMs: number,
    nowWallMs = Date.now(),
    scopedPlanetIds?: readonly string[],
): void {
    if (!authority || authority.retired) {
        return;
    }
    const effectiveScope = scopedPlanetIds
        ?? (state ? state.inhabitedPorts.map(p => p.id) : undefined);
    if (!state) {
        authority.setPortHostilePlanets([], nowWallMs, effectiveScope);
        return;
    }
    const entries: Array<{ planetId: string; remainingMs: number }> = [];
    for (const entry of state.portAggroByKey.values()) {
        if (entry.offenderUuid === uuid && entry.expiresAt > nowMs) {
            entries.push({
                planetId: entry.planetId,
                remainingMs: entry.expiresAt - nowMs,
            });
        }
    }
    authority.setPortHostilePlanets(entries, nowWallMs, effectiveScope);

    // Keep hydratedAuthorityPortsByUuid in sync once expired in-scope entries are cleared from authority.
    const hydrated = state.hydratedAuthorityPortsByUuid.get(uuid);
    if (hydrated && hydrated.size > 0) {
        for (const hydratedId of [...hydrated]) {
            const inScope = !effectiveScope
                || effectiveScope.some(sid => sameResourceId(sid, hydratedId));
            if (inScope && !entries.some(e => sameResourceId(e.planetId, hydratedId))) {
                hydrated.delete(hydratedId);
            }
        }
        if (hydrated.size === 0) {
            state.hydratedAuthorityPortsByUuid.delete(uuid);
        }
    }
}

export function arenaProtectionStatusEqual(
    a: ArenaProtectionStatus | undefined,
    b: ArenaProtectionStatus,
): boolean {
    if (!a) return false;
    if (
        a.spawnProtected !== b.spawnProtected
        || a.safeOrbit !== b.safeOrbit
        || a.portAggroSec !== b.portAggroSec
        || a.portWarnPlanetId !== b.portWarnPlanetId
        || a.portWarnSec !== b.portWarnSec
        || a.weaponsJammedSec !== b.weaponsJammedSec
        || a.portBeamPx !== b.portBeamPx
        || a.portBeamPy !== b.portBeamPy
        || a.portBeamPlanetId !== b.portBeamPlanetId
        || a.portBeamEmp !== b.portBeamEmp
        || a.portBeamSeq !== b.portBeamSeq
    ) {
        return false;
    }
    const aIds = a.portAggroPlanetIds;
    const bIds = b.portAggroPlanetIds;
    if ((aIds?.length ?? 0) !== (bIds?.length ?? 0)) {
        return false;
    }
    if (aIds && bIds) {
        for (let i = 0; i < aIds.length; i++) {
            if (aIds[i] !== bIds[i]) {
                return false;
            }
        }
    }
    const aMap = a.portAggroSecByPlanet;
    const bMap = b.portAggroSecByPlanet;
    const aKeys = aMap ? Object.keys(aMap) : [];
    const bKeys = bMap ? Object.keys(bMap) : [];
    if (aKeys.length !== bKeys.length) {
        return false;
    }
    for (let i = 0; i < aKeys.length; i++) {
        const k = aKeys[i]!;
        if (aMap![k] !== bMap?.[k]) {
            return false;
        }
    }
    return true;
}

export function activePortAggroSecByPlanet(
    state: ArenaProtectionState | undefined,
    uuid: string,
    nowMs: number,
): Record<string, number> | undefined {
    if (!state) return undefined;
    let map: Record<string, number> | undefined;
    for (const entry of state.portAggroByKey.values()) {
        if (entry.offenderUuid !== uuid || entry.expiresAt <= nowMs) {
            continue;
        }
        const sec = Math.max(1, Math.ceil((entry.expiresAt - nowMs) / 1_000));
        if (!map) map = {};
        const prev = map[entry.planetId] ?? 0;
        if (sec > prev) {
            map[entry.planetId] = sec;
        }
    }
    return map;
}

export function portHostileRemainingSec(
    status: ArenaProtectionStatus | undefined,
    planetId: string | undefined,
): number {
    if (!status || !planetId) return 0;
    const perPort = status.portAggroSecByPlanet;
    if (perPort) {
        if (perPort[planetId] !== undefined && perPort[planetId]! > 0) {
            return perPort[planetId]!;
        }
        for (const [id, sec] of Object.entries(perPort)) {
            if (sec > 0 && sameResourceId(id, planetId)) {
                return sec;
            }
        }
    }
    if (
        status.portAggroPlanetIds?.some(id => sameResourceId(id, planetId))
        && status.portAggroSec
        && status.portAggroSec > 0
    ) {
        return status.portAggroSec;
    }
    return 0;
}

export function portWarningRemainingSec(
    status: ArenaProtectionStatus | undefined,
    planetId: string | undefined,
): number {
    if (!status || !planetId || !status.portWarnPlanetId || !status.portWarnSec || status.portWarnSec <= 0) {
        return 0;
    }
    return sameResourceId(status.portWarnPlanetId, planetId) ? status.portWarnSec : 0;
}

export function buildArenaProtectionStatus(
    state: ArenaProtectionState,
    uuid: string,
    nowMs: number,
    base: {
        spawnProtected: boolean;
        safeOrbit: boolean;
        prev?: ArenaProtectionStatus;
        beam?: { px: number; py: number; planetId: string; emp: boolean; seq: number };
    },
): ArenaProtectionStatus {
    const aggroMs = activePortAggroRemainingMs(state, uuid, nowMs);
    const portAggroSec = aggroMs > 0 ? Math.ceil(aggroMs / 1_000) : undefined;
    const aggroIds = activePortAggroPlanetIds(state, uuid, nowMs);
    const portAggroSecByPlanet = activePortAggroSecByPlanet(state, uuid, nowMs);
    const warn = activePortWarning(state, uuid, nowMs);
    const portWarnPlanetId = warn?.planetId;
    const portWarnSec = warn ? Math.max(1, Math.ceil((warn.expiresAt - nowMs) / 1_000)) : undefined;
    const jamMs = activeWeaponsJammedRemainingMs(state, uuid, nowMs);
    const weaponsJammedSec = jamMs > 0 ? Math.ceil(jamMs / 1_000) : undefined;
    const beam = base.beam ?? (
        base.prev?.portBeamSeq !== undefined
            ? {
                px: base.prev.portBeamPx,
                py: base.prev.portBeamPy,
                planetId: base.prev.portBeamPlanetId,
                emp: base.prev.portBeamEmp,
                seq: base.prev.portBeamSeq,
            }
            : undefined
    );
    return {
        spawnProtected: base.spawnProtected,
        safeOrbit: base.safeOrbit,
        ...(portAggroSec !== undefined ? { portAggroSec } : {}),
        ...(aggroIds.length > 0 ? { portAggroPlanetIds: aggroIds } : {}),
        ...(portAggroSecByPlanet ? { portAggroSecByPlanet } : {}),
        ...(portWarnPlanetId !== undefined ? { portWarnPlanetId, portWarnSec } : {}),
        ...(weaponsJammedSec !== undefined ? { weaponsJammedSec } : {}),
        ...(beam?.seq !== undefined ? {
            ...(beam.px !== undefined ? { portBeamPx: beam.px } : {}),
            ...(beam.py !== undefined ? { portBeamPy: beam.py } : {}),
            ...(beam.planetId !== undefined ? { portBeamPlanetId: beam.planetId } : {}),
            ...(beam.emp !== undefined ? { portBeamEmp: beam.emp } : {}),
            portBeamSeq: beam.seq,
        } : {}),
    };
}

export function activeWeaponsJammedRemainingMs(
    state: ArenaProtectionState | undefined,
    uuid: string,
    nowMs: number,
): number {
    if (!state) return 0;
    const until = state.weaponsJammedUntilByUuid.get(uuid);
    if (until === undefined || until <= nowMs) {
        return 0;
    }
    return until - nowMs;
}

/**
 * True when an attacker's weapons are temporarily disrupted by a port defense
 * EMP pulse. On `'node'`, enforces authoritative `state.weaponsJammedUntilByUuid`;
 * on `'browser'`, reads replicated `ArenaProtectionComponent.weaponsJammedSec`
 * (ignoring the browser's empty `ArenaProtectionStateResource`).
 */
export function isShipWeaponsJammed(
    state: ArenaProtectionState | undefined,
    entity: Entity | undefined,
    uuid: string,
    nowMs: number,
    platform?: 'node' | 'browser',
): boolean {
    if (platform === 'browser') {
        return (entity?.components.get(ArenaProtectionComponent)?.weaponsJammedSec ?? 0) > 0;
    }
    if (platform === 'node') {
        return activeWeaponsJammedRemainingMs(state, uuid, nowMs) > 0;
    }
    if (state) {
        return activeWeaponsJammedRemainingMs(state, uuid, nowMs) > 0;
    }
    return (entity?.components.get(ArenaProtectionComponent)?.weaponsJammedSec ?? 0) > 0;
}

export function activePortAggroRemainingMs(
    state: ArenaProtectionState | undefined,
    uuid: string,
    nowMs: number,
): number {
    if (!state) return 0;
    let maxRemaining = 0;
    for (const entry of state.portAggroByKey.values()) {
        if (entry.offenderUuid === uuid && entry.expiresAt > nowMs) {
            const rem = entry.expiresAt - nowMs;
            if (rem > maxRemaining) {
                maxRemaining = rem;
            }
        }
    }
    return maxRemaining;
}

export function findInhabitedPortWithinRadius(
    ports: readonly InhabitedPortRef[],
    x: number,
    y: number,
    radius: number,
): InhabitedPortRef | undefined {
    const rSq = radius * radius;
    let best: InhabitedPortRef | undefined;
    let bestDistSq = rSq;
    for (let i = 0; i < ports.length; i++) {
        const port = ports[i]!;
        const dSq = wrappedDistSq(x, y, port.x, port.y);
        if (dSq <= bestDistSq) {
            bestDistSq = dSq;
            best = port;
        }
    }
    return best;
}

export interface BeamDischargeSegment {
    readonly startX: number;
    readonly startY: number;
    readonly endX: number;
    readonly endY: number;
}

/**
 * Finds the closest inhabited port whose `radius` perimeter intersects the
 * directed beam segment `(start -> end)`, handling toroidal wrapping across
 * `±BOUNDARY` by unwrapping each port relative to `start`.
 */
export function findInhabitedPortIntersectingSegment(
    ports: readonly InhabitedPortRef[],
    segment: BeamDischargeSegment,
    radius: number,
): InhabitedPortRef | undefined {
    const { startX, startY, endX, endY } = segment;
    if (
        !Number.isFinite(startX)
        || !Number.isFinite(startY)
        || !Number.isFinite(endX)
        || !Number.isFinite(endY)
    ) {
        return undefined;
    }
    const dx = endX - startX;
    const dy = endY - startY;
    const lenSq = dx * dx + dy * dy;
    const rSq = radius * radius;
    const span = BOUNDARY * 2;
    let best: InhabitedPortRef | undefined;
    let bestDistSq = rSq;
    for (let i = 0; i < ports.length; i++) {
        const port = ports[i]!;
        let px = port.x - startX;
        if (px > BOUNDARY) px -= span;
        else if (px < -BOUNDARY) px += span;
        let py = port.y - startY;
        if (py > BOUNDARY) py -= span;
        else if (py < -BOUNDARY) py += span;
        const t = lenSq > 1e-9
            ? Math.max(0, Math.min(1, (px * dx + py * dy) / lenSq))
            : 0;
        const cx = t * dx;
        const cy = t * dy;
        const distSq = (px - cx) * (px - cx) + (py - cy) * (py - cy);
        if (distSq <= bestDistSq) {
            bestDistSq = distSq;
            best = port;
        }
    }
    return best;
}

export type PortDefenseOutcome =
    | { kind: 'none' }
    | { kind: 'warning_emp'; port: InhabitedPortRef }
    | { kind: 'aggro'; port: InhabitedPortRef; newlyTriggered: boolean; interruptWithEmp: boolean };

export function evaluatePortDefenseOnWeaponDischarge(
    state: ArenaProtectionState,
    shooterUuid: string,
    shooterX: number,
    shooterY: number,
    nowMs: number,
    ports: readonly InhabitedPortRef[] = state.inhabitedPorts,
    opts?: {
        isConquestFactionWar?: boolean;
        shooterGovt?: number;
        targetUuid?: string;
        targetProtected?: boolean;
        pairShooterUuid?: string;
        beamSegment?: BeamDischargeSegment;
    },
): PortDefenseOutcome {
    const port = findInhabitedPortWithinRadius(
        ports,
        shooterX,
        shooterY,
        ARENA_PORT_DEFENSE_ORBIT_RADIUS,
    ) ?? (
        opts?.beamSegment
            ? findInhabitedPortIntersectingSegment(
                ports,
                opts.beamSegment,
                ARENA_PORT_DEFENSE_ORBIT_RADIUS,
            )
            : undefined
    );
    if (!port) {
        return { kind: 'none' };
    }
    if (
        opts?.isConquestFactionWar
        && port.govt !== undefined
        && opts.shooterGovt !== undefined
        && opts.shooterGovt === port.govt
    ) {
        return { kind: 'none' };
    }
    if (
        opts?.targetUuid
        && !opts.targetProtected
        && (
            isArenaShipPairInOutsideCombat(state, shooterUuid, opts.targetUuid, nowMs)
            || (opts.pairShooterUuid !== undefined
                && isArenaShipPairInOutsideCombat(state, opts.pairShooterUuid, opts.targetUuid, nowMs))
        )
    ) {
        return { kind: 'none' };
    }

    const key = aggroKey(port.id, shooterUuid);
    const existingAggro = state.portAggroByKey.get(key);
    if (existingAggro && existingAggro.expiresAt > nowMs) {
        return { kind: 'aggro', port, newlyTriggered: false, interruptWithEmp: false };
    }

    const existingWarn = state.portWarningsByKey.get(key);
    if (existingWarn && existingWarn.expiresAt > nowMs) {
        if (nowMs >= existingWarn.warnedAt && (nowMs - existingWarn.warnedAt) < ARENA_PORT_EMP_WEAPON_JAM_MS) {
            return { kind: 'none' };
        }
        state.portAggroByKey.set(key, {
            planetId: port.id,
            planetName: port.name,
            planetX: port.x,
            planetY: port.y,
            offenderUuid: shooterUuid,
            expiresAt: nowMs + ARENA_PORT_AGGRO_DURATION_MS,
            lastFiredAt: nowMs - ARENA_PORT_DEFENSE_FIRE_INTERVAL_MS,
        });
        state.portWarningsByKey.delete(key);
        return { kind: 'aggro', port, newlyTriggered: true, interruptWithEmp: false };
    }

    state.portWarningsByKey.set(key, {
        planetId: port.id,
        planetName: port.name,
        planetX: port.x,
        planetY: port.y,
        offenderUuid: shooterUuid,
        warnedAt: nowMs,
        expiresAt: nowMs + ARENA_PORT_WARNING_WINDOW_MS,
    });
    return { kind: 'warning_emp', port };
}

export function evaluatePortDefenseOnShipAttack(
    state: ArenaProtectionState,
    attackerUuid: string,
    victimUuid: string,
    victimX: number,
    victimY: number,
    victimWasProtected: boolean,
    nowMs: number,
    ports: readonly InhabitedPortRef[] = state.inhabitedPorts,
    opts?: {
        isConquestFactionWar?: boolean;
        attackerGovt?: number;
        victimGovt?: number;
        pairAttackerUuid?: string;
        damagerCreatedAt?: number;
    },
): PortDefenseOutcome {
    const port = findInhabitedPortWithinRadius(
        ports,
        victimX,
        victimY,
        ARENA_PORT_DEFENSE_ORBIT_RADIUS,
    );
    if (!port) {
        // Fight started outside safe orbit: tag THIS exact pair only so fleeing into orbit
        // never creates a stray-missile trap — while third-party gankers remain punishable!
        state.outsideCombatPairAt.set(pairKey(attackerUuid, victimUuid), nowMs);
        return { kind: 'none' };
    }

    // In team Conquest mode, faction allies defending their own port against an enemy
    // faction invader are never punished by their own port battery.
    if (isHomePortDefenseExemption(port, opts)) {
        return { kind: 'none' };
    }

    // Never allow outside-combat tags to exempt attacks against spawn-protected Shuttles.
    const inOutsideCombat = isArenaShipPairInOutsideCombat(state, attackerUuid, victimUuid, nowMs)
        || (opts?.pairAttackerUuid !== undefined
            && isArenaShipPairInOutsideCombat(state, opts.pairAttackerUuid, victimUuid, nowMs));
    if (!victimWasProtected && inOutsideCombat) {
        state.outsideCombatPairAt.set(pairKey(attackerUuid, victimUuid), nowMs);
        return { kind: 'none' };
    }

    const key = aggroKey(port.id, attackerUuid);
    const existing = state.portAggroByKey.get(key);
    if (existing && existing.expiresAt > nowMs) {
        // Non-stacking rule: never extend an active 15s timer.
        return { kind: 'aggro', port, newlyTriggered: false, interruptWithEmp: false };
    }

    const existingWarn = state.portWarningsByKey.get(key);
    if (existingWarn && existingWarn.expiresAt > nowMs) {
        // Honor both the 1s EMP stun grace window AND projectile CreateTime so a single
        // already-in-flight shot/missile from the warned salvo never double-escalates on hit.
        if (
            (nowMs >= existingWarn.warnedAt && (nowMs - existingWarn.warnedAt) < ARENA_PORT_EMP_WEAPON_JAM_MS)
            || (opts?.damagerCreatedAt !== undefined && opts.damagerCreatedAt <= existingWarn.warnedAt)
        ) {
            return { kind: 'none' };
        }
        state.portAggroByKey.set(key, {
            planetId: port.id,
            planetName: port.name,
            planetX: port.x,
            planetY: port.y,
            offenderUuid: attackerUuid,
            expiresAt: nowMs + ARENA_PORT_AGGRO_DURATION_MS,
            lastFiredAt: nowMs - ARENA_PORT_DEFENSE_FIRE_INTERVAL_MS,
        });
        state.portWarningsByKey.delete(key);
        return { kind: 'aggro', port, newlyTriggered: true, interruptWithEmp: false };
    }

    state.portWarningsByKey.set(key, {
        planetId: port.id,
        planetName: port.name,
        planetX: port.x,
        planetY: port.y,
        offenderUuid: attackerUuid,
        warnedAt: nowMs,
        expiresAt: nowMs + ARENA_PORT_WARNING_WINDOW_MS,
    });
    return { kind: 'warning_emp', port };
}

export interface PortDefenseShotCallbacks {
    onAppliedDamage?(info: {
        offenderUuid: string;
        planetId: string;
        shield: number;
        armor: number;
    }): void;
    onZeroArmor?(info: {
        offenderUuid: string;
        planetId: string;
    }): void;
}

/**
 * Fires a single authoritative heavy port defense battery beam at `offender`,
 * updating shield/armor, `ArenaProtectionComponent` beam fields, and `entry.lastFiredAt`.
 * Shared by both instant on-hit reaction and periodic `ArenaProtectionTickSystem` cadence.
 */
export function firePortDefenseBatteryShot(
    state: ArenaProtectionState,
    entry: PortAggroEntry,
    offender: Entity,
    nowMs: number,
    callbacks?: PortDefenseShotCallbacks,
): boolean {
    if (
        offender.components.has(DestructionStartedComponent)
        || offender.components.has(PlayerDeathComponent)
    ) {
        return false;
    }
    if (nowMs - entry.lastFiredAt < ARENA_PORT_DEFENSE_FIRE_INTERVAL_MS) {
        return false;
    }
    entry.lastFiredAt = nowMs;
    const nextSeq = (state.portBeamSeqByUuid.get(entry.offenderUuid) ?? 0) + 1;
    state.portBeamSeqByUuid.set(entry.offenderUuid, nextSeq);

    const shield = offender.components.get(ShieldComponent);
    const armor = offender.components.get(ArmorComponent);
    let appliedShield = 0;
    let appliedArmor = 0;
    let remaining = 0;
    if (shield && shield.current > 0) {
        const prev = shield.current;
        shield.current = Math.max(0, shield.current - ARENA_PORT_DEFENSE_DAMAGE_SHIELD);
        appliedShield = prev - shield.current;
        const overflow = Math.max(0, ARENA_PORT_DEFENSE_DAMAGE_SHIELD - prev);
        remaining = overflow > 0 ? overflow / ARENA_PORT_DEFENSE_DAMAGE_SHIELD : 0;
    } else {
        remaining = 1;
    }
    if (armor && remaining > 0) {
        const prev = armor.current;
        armor.current = Math.max(0, armor.current - ARENA_PORT_DEFENSE_DAMAGE_ARMOR * remaining);
        appliedArmor = prev - armor.current;
        if (prev > 0 && armor.current === 0) {
            callbacks?.onZeroArmor?.({
                offenderUuid: entry.offenderUuid,
                planetId: entry.planetId,
            });
        }
    }
    if (appliedShield > 0 || appliedArmor > 0) {
        callbacks?.onAppliedDamage?.({
            offenderUuid: entry.offenderUuid,
            planetId: entry.planetId,
            shield: appliedShield,
            armor: appliedArmor,
        });
    }
    const prevStatus = offender.components.get(ArenaProtectionComponent);
    offender.components.set(
        ArenaProtectionComponent,
        buildArenaProtectionStatus(state, entry.offenderUuid, nowMs, {
            spawnProtected: prevStatus?.spawnProtected ?? false,
            safeOrbit: prevStatus?.safeOrbit ?? false,
            prev: prevStatus,
            beam: {
                px: entry.planetX,
                py: entry.planetY,
                planetId: entry.planetId,
                emp: false,
                seq: nextSeq,
            },
        }),
    );
    return true;
}

function applyPortEmpDisruptor(
    state: ArenaProtectionState,
    port: InhabitedPortRef,
    attackerUuid: string,
    attackerEntity: Entity,
    nowMs: number | undefined,
): void {
    const nextSeq = (state.portBeamSeqByUuid.get(attackerUuid) ?? 0) + 1;
    state.portBeamSeqByUuid.set(attackerUuid, nextSeq);

    const ion = attackerEntity.components.get(IonizationComponent);
    if (ion && ion.max > 0) {
        ion.current = Math.min(ion.max, ion.current + ARENA_PORT_EMP_IONIZATION);
    }
    if (nowMs !== undefined) {
        const nextJamUntil = nowMs + ARENA_PORT_EMP_WEAPON_JAM_MS;
        const prevJamUntil = state.weaponsJammedUntilByUuid.get(attackerUuid) ?? 0;
        if (nextJamUntil > prevJamUntil) {
            state.weaponsJammedUntilByUuid.set(attackerUuid, nextJamUntil);
        }
    }
    // Cut server-owned NPC/bot active weapon bursts immediately without mutating client-owned WeaponsStateComponent.
    const owner = attackerEntity.components.get(MultiplayerData)?.owner;
    if (owner === undefined || owner === 'server') {
        const weapons = attackerEntity.components.get(WeaponsStateComponent);
        if (weapons) {
            for (const w of weapons.values()) {
                if (w.firing) {
                    w.firing = false;
                }
            }
        }
    }
    const prevStatus = attackerEntity.components.get(ArenaProtectionComponent);
    const effectiveNow = nowMs ?? 0;
    const spawnProtected = state.protectionBrokenByUuid.has(attackerUuid)
        ? false
        : (prevStatus?.spawnProtected ?? false);
    attackerEntity.components.set(
        ArenaProtectionComponent,
        buildArenaProtectionStatus(state, attackerUuid, effectiveNow, {
            spawnProtected,
            safeOrbit: prevStatus?.safeOrbit ?? true,
            prev: prevStatus,
            beam: {
                px: port.x,
                py: port.y,
                planetId: port.id,
                emp: true,
                seq: nextSeq,
            },
        }),
    );
}

export function applyPortDefenseResponseToWorld(
    state: ArenaProtectionState,
    outcome: PortDefenseOutcome,
    attackerUuid: string,
    attackerEntity: Entity | undefined,
    nowMs?: number,
    attackerPos?: { x: number; y: number },
    callbacks?: PortDefenseShotCallbacks,
    authority?: PortHostilityAuthority,
): void {
    if (
        outcome.kind === 'none'
        || !attackerEntity
        || attackerEntity.components.has(DestructionStartedComponent)
        || attackerEntity.components.has(PlayerDeathComponent)
    ) {
        return;
    }
    const distSq = attackerPos
        ? wrappedDistSq(attackerPos.x, attackerPos.y, outcome.port.x, outcome.port.y)
        : 0;
    const inSentryPerimeter = distSq <= ARENA_PORT_DEFENSE_RANGE * ARENA_PORT_DEFENSE_RANGE;
    const effectiveNow = nowMs ?? 0;
    const effectiveSpawnProtected = (prev: ArenaProtectionStatus | undefined) =>
        state.protectionBrokenByUuid.has(attackerUuid) ? false : (prev?.spawnProtected ?? false);

    if (outcome.kind === 'warning_emp') {
        if (inSentryPerimeter) {
            applyPortEmpDisruptor(state, outcome.port, attackerUuid, attackerEntity, nowMs);
            attackerEntity.components.set(BoardingNoticeComponent, {
                text: `${outcome.port.name.toUpperCase()} SECURITY: Warning EMP — weapons stunned 1s! Repeat offense triggers 15s hostile defense.`,
            });
        } else {
            const prevStatus = attackerEntity.components.get(ArenaProtectionComponent);
            attackerEntity.components.set(
                ArenaProtectionComponent,
                buildArenaProtectionStatus(state, attackerUuid, effectiveNow, {
                    spawnProtected: effectiveSpawnProtected(prevStatus),
                    safeOrbit: prevStatus?.safeOrbit ?? false,
                    prev: prevStatus,
                }),
            );
            attackerEntity.components.set(BoardingNoticeComponent, {
                text: `${outcome.port.name.toUpperCase()} SECURITY: Weapons fire into safe orbit logged — cease fire or face 15s hostility!`,
            });
        }
        return;
    }

    syncPortHostilityToAuthority(state, attackerUuid, authority, effectiveNow);

    if (outcome.newlyTriggered) {
        attackerEntity.components.set(BoardingNoticeComponent, {
            text: inSentryPerimeter
                ? `${outcome.port.name.toUpperCase()} DEFENSE HOSTILE (15s) — Docking denied! Leave sentry perimeter!`
                : `${outcome.port.name.toUpperCase()} DEFENSE HOSTILE (15s) — Docking denied! Sentries will fire on entry!`,
        });
    }

    // Fire immediately on the exact tick aggro triggers if offender is INSIDE the 220u sentry perimeter.
    // Sentries never shoot outside 220u, but red hostility & docking denial stay replicated immediately.
    let fired = false;
    if (nowMs !== undefined && inSentryPerimeter) {
        const entry = state.portAggroByKey.get(aggroKey(outcome.port.id, attackerUuid));
        if (entry && entry.expiresAt > nowMs) {
            fired = firePortDefenseBatteryShot(state, entry, attackerEntity, nowMs, callbacks);
        }
    }
    if (!fired) {
        const prevStatus = attackerEntity.components.get(ArenaProtectionComponent);
        attackerEntity.components.set(
            ArenaProtectionComponent,
            buildArenaProtectionStatus(state, attackerUuid, effectiveNow, {
                spawnProtected: effectiveSpawnProtected(prevStatus),
                safeOrbit: prevStatus?.safeOrbit ?? inSentryPerimeter,
                prev: prevStatus,
            }),
        );
    }
}

/**
 * Resolves the Team Conquest government/faction ID for a ship, escort, or bay
 * fighter by following fleet-ownership links (`HiredEscortComponent`,
 * `SourceComponent`, `OwnerComponent`) back to the controlling player or bot.
 */
export function resolveConquestEntityFaction(
    ent: Entity | undefined,
    entities: EntityMap,
    visited?: Set<Entity>,
): number | undefined {
    if (!ent) {
        return undefined;
    }
    const seen = visited ?? new Set<Entity>();
    if (seen.has(ent)) {
        return ent.components.get(GovtComponent)?.id;
    }
    seen.add(ent);

    const bot = ent.components.get(ConquestBotComponent);
    if (bot) {
        return bot.factionGovt;
    }
    const player = ent.components.get(PlayerStateComponent);
    if (player && isConquestMode(player)) {
        return playerConquestFaction(player, ent.components.get(ShipComponent)?.id);
    }
    const hired = ent.components.get(HiredEscortComponent);
    if (hired) {
        const ownerEnt = entities.get(hired.ownerUuid);
        if (ownerEnt && ownerEnt !== ent) {
            const ownerFaction = resolveConquestEntityFaction(ownerEnt, entities, seen);
            if (ownerFaction !== undefined) {
                return ownerFaction;
            }
        }
    }
    const sourceUuid = ent.components.get(SourceComponent);
    if (sourceUuid) {
        const sourceEnt = entities.get(sourceUuid);
        if (sourceEnt && sourceEnt !== ent) {
            const sourceFaction = resolveConquestEntityFaction(sourceEnt, entities, seen);
            if (sourceFaction !== undefined) {
                return sourceFaction;
            }
        }
    }
    const ownerUuid = ent.components.get(OwnerComponent)?.owner;
    if (ownerUuid) {
        const ownerEnt = entities.get(ownerUuid);
        if (ownerEnt && ownerEnt !== ent) {
            const ownerFaction = resolveConquestEntityFaction(ownerEnt, entities, seen);
            if (ownerFaction !== undefined) {
                return ownerFaction;
            }
        }
    }
    return ent.components.get(GovtComponent)?.id;
}
