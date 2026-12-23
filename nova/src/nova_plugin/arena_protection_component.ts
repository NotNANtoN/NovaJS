import * as t from 'io-ts';
import { Component } from 'nova_ecs/component';
import { Entity } from 'nova_ecs/entity';
import { replicationPolicies } from 'nova_ecs/plugins/multiplayer_plugin';
import { Resource } from 'nova_ecs/resource';
import { BoardingNoticeComponent } from './boarding_notice';
import {
    ConquestBotComponent,
    estimateHullCombatTier,
    isArenaMode,
} from './conquest_config';
import { IonizationComponent } from './health_plugin';
import { PlayerState, PlayerStateComponent } from './player_state';
import { ShipComponent } from './ship_component';

/** Fresh spawn / respawn protection grace period in Arena realms. */
export const ARENA_SPAWN_PROTECTION_MS = 45_000;
/** How long after dealing or taking ship-to-ship damage a ship stays flagged in-combat. */
export const ARENA_IN_COMBAT_TTL_MS = 10_000;
/** Safe-orbit radius around inhabited planets/stations where attacking peaceful ships triggers port security. */
export const ARENA_PORT_DEFENSE_ORBIT_RADIUS = 650;
/** Heavy long-range EV Nova-style defense battery engagement range. */
export const ARENA_PORT_DEFENSE_RANGE = 750;
/** Distance beyond which active port defense aggro disengages and clears. */
export const ARENA_PORT_DEFENSE_DISENGAGE_RADIUS = 900;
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
}

export interface ArenaProtectionState {
    readonly spawnedAtByUuid: Map<string, number>;
    readonly protectionBrokenByUuid: Set<string>;
    readonly lastShipCombatAtByUuid: Map<string, number>;
    readonly portWarningsByKey: Map<string, number>;
    readonly portAggroByKey: Map<string, PortAggroEntry>;
    readonly portBeamSeqByUuid: Map<string, number>;
    readonly lastDockedPlanetByUuid: Map<string, string>;
    /** Cached inhabited port positions populated each tick by ArenaProtectionTickSystem. */
    inhabitedPorts: InhabitedPortRef[];
}

export const ArenaProtectionStateResource =
    new Resource<ArenaProtectionState>('ArenaProtectionStateResource');

export function createArenaProtectionState(): ArenaProtectionState {
    return {
        spawnedAtByUuid: new Map(),
        protectionBrokenByUuid: new Set(),
        lastShipCombatAtByUuid: new Map(),
        portWarningsByKey: new Map(),
        portAggroByKey: new Map(),
        portBeamSeqByUuid: new Map(),
        lastDockedPlanetByUuid: new Map(),
        inhabitedPorts: [],
    };
}

function aggroKey(planetId: string, offenderUuid: string): string {
    return `${planetId}:${offenderUuid}`;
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
    state.lastShipCombatAtByUuid.delete(uuid);
}

export function clearArenaShipProtectionTracking(
    state: ArenaProtectionState | undefined,
    uuid: string,
): void {
    if (!state) return;
    state.spawnedAtByUuid.delete(uuid);
    state.protectionBrokenByUuid.delete(uuid);
    state.lastShipCombatAtByUuid.delete(uuid);
    state.portBeamSeqByUuid.delete(uuid);
    state.lastDockedPlanetByUuid.delete(uuid);
    for (const [k, entry] of state.portAggroByKey) {
        if (entry.offenderUuid === uuid) {
            state.portAggroByKey.delete(k);
        }
    }
    for (const k of state.portWarningsByKey.keys()) {
        if (k.endsWith(`:${uuid}`)) {
            state.portWarningsByKey.delete(k);
        }
    }
}

export function breakArenaProtection(
    state: ArenaProtectionState | undefined,
    uuid: string,
): void {
    if (!state) return;
    state.protectionBrokenByUuid.add(uuid);
}

export function isArenaShipInCombat(
    state: ArenaProtectionState | undefined,
    uuid: string,
    nowMs: number,
): boolean {
    if (!state) return false;
    const last = state.lastShipCombatAtByUuid.get(uuid);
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
): boolean {
    if (!state || state.protectionBrokenByUuid.has(uuid)) {
        return false;
    }
    const spawnedAt = state.spawnedAtByUuid.get(uuid);
    if (spawnedAt !== undefined && nowMs >= spawnedAt && (nowMs - spawnedAt) < ARENA_SPAWN_PROTECTION_MS) {
        return true;
    }
    const tier = estimateHullCombatTier(shipId, botTier);
    return tier === 0 && kills <= 0 && nonMissionCargoTons <= 0;
}

export function isBlockedByArenaProtection(
    attackerTier: number,
    targetProtected: boolean,
): boolean {
    return targetProtected && attackerTier >= 2;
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
    return isArenaShipProtected(state, uuid, shipId, kills, cargoTons, nowMs, bot?.tier);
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
): PortDefenseOutcome {
    const port = findInhabitedPortWithinRadius(
        ports,
        victimX,
        victimY,
        ARENA_PORT_DEFENSE_ORBIT_RADIUS,
    );
    if (!port) {
        // Fight happened outside safe orbit: tag both ships so fleeing inside 650u
        // never turns a pursuing opponent into a stray-missile trap.
        state.lastShipCombatAtByUuid.set(attackerUuid, nowMs);
        state.lastShipCombatAtByUuid.set(victimUuid, nowMs);
        return { kind: 'none' };
    }

    const victimAlreadyInOutsideCombat = isArenaShipInCombat(state, victimUuid, nowMs);
    if (victimAlreadyInOutsideCombat) {
        // Keep the existing outside-combat chase exempt while active.
        state.lastShipCombatAtByUuid.set(attackerUuid, nowMs);
        state.lastShipCombatAtByUuid.set(victimUuid, nowMs);
        return { kind: 'none' };
    }

    const key = aggroKey(port.id, attackerUuid);
    const existing = state.portAggroByKey.get(key);
    if (existing && existing.expiresAt > nowMs) {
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
            text: `${outcome.port.name.toUpperCase()} DEFENSE BATTERY LOCKED — Leave orbit past 900u!`,
        });
    }
}
