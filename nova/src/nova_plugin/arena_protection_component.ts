import * as t from 'io-ts';
import { Component } from 'nova_ecs/component';
import { Entity } from 'nova_ecs/entity';
import { EntityMap } from 'nova_ecs/entity_map';
import { replicationPolicies } from 'nova_ecs/plugins/multiplayer_plugin';
import { Resource } from 'nova_ecs/resource';
import { BoardingNoticeComponent } from './boarding_notice';
import {
    ConquestBotComponent,
    estimateHullCombatTier,
    isArenaMode,
} from './conquest_config';
import { parseLoggedShotEntityId } from './fire_sync';
import { IonizationComponent } from './health_plugin';
import { PlayerState, PlayerStateComponent } from './player_state';
import { ShipComponent } from './ship_component';

/** Fresh spawn / respawn protection grace period in Arena realms. */
export const ARENA_SPAWN_PROTECTION_MS = 45_000;
/** How long after an outside-orbit ship-to-ship hit the exact pair stays exempt if fleeing into orbit. */
export const ARENA_IN_COMBAT_TTL_MS = 10_000;
/** Safe-orbit radius around inhabited planets/stations where attacking peaceful ships triggers port security. */
export const ARENA_PORT_DEFENSE_ORBIT_RADIUS = 220;
/** Heavy long-range EV Nova-style defense battery engagement range. */
export const ARENA_PORT_DEFENSE_RANGE = 300;
/** Distance beyond which active port defense aggro disengages and clears. */
export const ARENA_PORT_DEFENSE_DISENGAGE_RADIUS = 380;
/** Repeat offense window for escalating a warning + EMP pulse into live defense fire. */
export const ARENA_PORT_WARNING_WINDOW_MS = 20_000;
/** Fixed, non-stacking duration for active port defense battery fire. */
export const ARENA_PORT_AGGRO_DURATION_MS = 15_000;
/** Cadence between heavy port defense battery shots. */
export const ARENA_PORT_DEFENSE_FIRE_INTERVAL_MS = 1_200;
/** Damage per live port defense shot against shields. */
export const ARENA_PORT_DEFENSE_DAMAGE_SHIELD = 140;
/** Damage per live port defense shot against armor. */
export const ARENA_PORT_DEFENSE_DAMAGE_ARMOR = 110;
/** Non-lethal ionization pulse fired as a first-offense warning. */
export const ARENA_PORT_EMP_IONIZATION = 65;

export const ArenaProtectionCodec = t.intersection([
    t.type({
        spawnProtected: t.boolean,
        safeOrbit: t.boolean,
    }),
    t.partial({
        portAggroSec: t.number,
        portBeamPx: t.number,
        portBeamPy: t.number,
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

export interface PortAggroEntry {
    planetId: string;
    planetName: string;
    planetX: number;
    planetY: number;
    offenderUuid: string;
    expiresAt: number;
    lastFiredAt: number;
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
    readonly portWarningsByKey: Map<string, number>;
    readonly portAggroByKey: Map<string, PortAggroEntry>;
    readonly portBeamSeqByUuid: Map<string, number>;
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
    if (!damagerId) {
        return undefined;
    }
    const damagerEnt = entities.get(damagerId);
    const sourceId = damagerEnt?.components.get(sourceComp);
    const ownerId = damagerEnt?.components.get(ownerComp)?.owner;
    const parsedSource = parseLoggedShotEntityId(damagerId)?.source;

    let shipUuid: string | undefined;
    let shipEnt: Entity | undefined;

    for (const candidate of [sourceId, ownerId, parsedSource, damagerId]) {
        if (!candidate) continue;
        const ent = entities.get(candidate);
        if (ent && ent.components.has(ShipComponent)) {
            shipUuid = candidate;
            shipEnt = ent;
            break;
        }
    }
    if (!shipUuid || !shipEnt) {
        return undefined;
    }
    // Bay-launched fighter -> attribute to owning parent Carrier if alive in world.
    const parentOwner = shipEnt.components.get(ownerComp)?.owner;
    if (parentOwner && parentOwner !== shipUuid) {
        const parentEnt = entities.get(parentOwner);
        if (parentEnt && parentEnt.components.has(ShipComponent)) {
            return { uuid: parentOwner, entity: parentEnt };
        }
    }
    return { uuid: shipUuid, entity: shipEnt };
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

export function markArenaShipSpawned(
    state: ArenaProtectionState | undefined,
    uuid: string,
    nowMs: number,
): void {
    if (!state) return;
    state.spawnedAtByUuid.set(uuid, nowMs);
    state.protectionBrokenByUuid.delete(uuid);
    for (const k of state.outsideCombatPairAt.keys()) {
        if (k.startsWith(`${uuid}|`) || k.endsWith(`|${uuid}`)) {
            state.outsideCombatPairAt.delete(k);
        }
    }
}

export function clearArenaShipProtectionTracking(
    state: ArenaProtectionState | undefined,
    uuid: string,
): void {
    if (!state) return;
    state.spawnedAtByUuid.delete(uuid);
    state.protectionBrokenByUuid.delete(uuid);
    state.portBeamSeqByUuid.delete(uuid);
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
    if (!targetEnt?.components.get(ArenaProtectionComponent)?.spawnProtected) {
        return target;
    }
    const shooterTier = resolveEffectiveShipCombatTier(
        attackerEntity,
        attackerEntity.components.get(ShipComponent)?.id,
        attackerEntity.components.get(ConquestBotComponent)?.tier,
    );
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
    const playerState = entity.components.get(PlayerStateComponent);
    const bot = entity.components.get(ConquestBotComponent);
    if (!isArenaMode(playerState) && !bot) {
        return false;
    }
    const shipId = entity.components.get(ShipComponent)?.id;
    const kills = playerState ? (playerState.kills ?? 0) : 0;
    const cargoTons = playerState
        ? countNonMissionCargoTons(playerState)
        : (bot?.carriedCargo?.reduce((sum: number, c: { tons: number }) => sum + Math.max(0, c.tons), 0) ?? 0);
    return isArenaShipProtected(state, uuid, shipId, kills, cargoTons, nowMs, bot?.tier, entity);
}

export function clearPortAggroOnDock(
    state: ArenaProtectionState | undefined,
    uuid: string,
    dockedPlanetId: string,
): void {
    if (!state) return;
    for (const [key, entry] of state.portAggroByKey) {
        if (entry.offenderUuid === uuid && entry.planetId !== dockedPlanetId) {
            state.portAggroByKey.delete(key);
        }
    }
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
        const dx = x - port.x;
        const dy = y - port.y;
        const dSq = dx * dx + dy * dy;
        if (dSq <= bestDistSq) {
            bestDistSq = dSq;
            best = port;
        }
    }
    return best;
}

export type PortDefenseOutcome =
    | { kind: 'none' }
    | { kind: 'warning_emp'; port: InhabitedPortRef }
    | { kind: 'aggro'; port: InhabitedPortRef; newlyTriggered: boolean };

export function evaluatePortDefenseOnShipAttack(
    state: ArenaProtectionState,
    attackerUuid: string,
    victimUuid: string,
    victimX: number,
    victimY: number,
    victimWasProtected: boolean,
    nowMs: number,
    ports: readonly InhabitedPortRef[] = state.inhabitedPorts,
    opts?: { isConquestFactionWar?: boolean; attackerGovt?: number; victimGovt?: number },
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
    if (
        opts?.isConquestFactionWar
        && port.govt !== undefined
        && opts.attackerGovt !== undefined
        && opts.victimGovt !== undefined
        && opts.attackerGovt === port.govt
        && opts.victimGovt !== port.govt
    ) {
        return { kind: 'none' };
    }

    // Never allow outside-combat tags to exempt attacks against spawn-protected Shuttles.
    if (!victimWasProtected && isArenaShipPairInOutsideCombat(state, attackerUuid, victimUuid, nowMs)) {
        state.outsideCombatPairAt.set(pairKey(attackerUuid, victimUuid), nowMs);
        return { kind: 'none' };
    }

    const key = aggroKey(port.id, attackerUuid);
    const existing = state.portAggroByKey.get(key);
    if (existing && existing.expiresAt > nowMs) {
        // Non-stacking rule: never extend an active 15s timer.
        return { kind: 'aggro', port, newlyTriggered: false };
    }

    const warnedAt = state.portWarningsByKey.get(key);
    const repeatOffense = warnedAt !== undefined
        && nowMs >= warnedAt
        && (nowMs - warnedAt) <= ARENA_PORT_WARNING_WINDOW_MS;

    if (victimWasProtected || repeatOffense) {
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
        return { kind: 'aggro', port, newlyTriggered: true };
    }

    state.portWarningsByKey.set(key, nowMs);
    return { kind: 'warning_emp', port };
}

export function applyPortDefenseResponseToWorld(
    state: ArenaProtectionState,
    outcome: PortDefenseOutcome,
    attackerUuid: string,
    attackerEntity: Entity | undefined,
): void {
    if (outcome.kind === 'none' || !attackerEntity) {
        return;
    }
    const nextSeq = (state.portBeamSeqByUuid.get(attackerUuid) ?? 0) + 1;
    state.portBeamSeqByUuid.set(attackerUuid, nextSeq);

    const prevStatus = attackerEntity.components.get(ArenaProtectionComponent);
    if (outcome.kind === 'warning_emp') {
        const ion = attackerEntity.components.get(IonizationComponent);
        if (ion) {
            ion.current = Math.min(ion.max > 0 ? ion.max : 100, ion.current + ARENA_PORT_EMP_IONIZATION);
        }
        attackerEntity.components.set(BoardingNoticeComponent, {
            text: `${outcome.port.name.toUpperCase()} SECURITY: Hold fire in safe orbit! Repeat offense authorizes heavy defense.`,
        });
        attackerEntity.components.set(ArenaProtectionComponent, {
            spawnProtected: false,
            safeOrbit: prevStatus?.safeOrbit ?? false,
            ...(prevStatus?.portAggroSec !== undefined ? { portAggroSec: prevStatus.portAggroSec } : {}),
            portBeamPx: outcome.port.x,
            portBeamPy: outcome.port.y,
            portBeamEmp: true,
            portBeamSeq: nextSeq,
        });
        return;
    }

    if (outcome.newlyTriggered) {
        attackerEntity.components.set(BoardingNoticeComponent, {
            text: `${outcome.port.name.toUpperCase()} DEFENSE BATTERY LOCKED — Leave orbit past ${ARENA_PORT_DEFENSE_DISENGAGE_RADIUS}u!`,
        });
    }
}
