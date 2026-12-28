import * as t from 'io-ts';
import { ShipData } from 'novadatainterface/ShipData';
import { Emit, Entities, GetEntity, GetWorld, UUID } from 'nova_ecs/arg_types';
import { AsyncSystem } from 'nova_ecs/async_system';
import { Position } from 'nova_ecs/datatypes/position';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Component } from 'nova_ecs/component';
import { Entity } from 'nova_ecs/entity';
import { EntityMap } from 'nova_ecs/entity_map';
import { DeleteEvent } from 'nova_ecs/events';
import { assertArchetype } from 'nova_ecs/archetype';
import { Optional } from 'nova_ecs/optional';
import { Plugin } from 'nova_ecs/plugin';
import { Query } from 'nova_ecs/query';
import { Resource } from 'nova_ecs/resource';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import {
    MultiplayerData,
    replicationPolicies,
} from 'nova_ecs/plugins/multiplayer_plugin';
import {
    MovementPhysicsComponent,
    MovementState,
    MovementStateComponent,
    copyMovementState,
} from 'nova_ecs/plugins/movement_plugin';
import { System } from 'nova_ecs/system';
import { v4 as uuid } from 'uuid';
import { GameDataResource } from './game_data_resource';
import { InitiateJumpEvent, JumpStateComponent } from './jump_plugin';
import {
    addNpcAIPhases,
    ChooseRandomTargetComponent,
    CommandedEscortComponent,
    FollowAIPhase,
    GovtComponent,
    NpcAIComponent,
    ShootAllWeaponsAIPhase,
    WanderComponent,
} from './npc_components';
import { makeNpc } from './make_npc';
import { PlatformResource } from './platform_plugin';
import { TargetComponent } from './target_component';
import { DeltaResource } from 'nova_ecs/plugins/delta_plugin';
import { DeathEvent, DisabledComponent, LastAttackerComponent, PlayerDeathComponent } from './damage_events';
import {
    ARENA_PORT_DEFENSE_ORBIT_RADIUS,
    ArenaProtectionComponent,
    ArenaProtectionStateResource,
    findInhabitedPortWithinRadius,
    isArenaShipPairInOutsideCombat,
    isBlockedByArenaProtection,
    isHomePortDefenseExemption,
    resolveEffectiveAttackerTier,
    resolveEffectiveShipCombatTier,
} from './arena_protection_component';
import { wrappedDelta } from './ai_steering';
import { DestructionStartedComponent } from './destruction_state';
import {
    areSameFleet,
    HiredEscortComponent,
    HiredEscortData,
} from './fleet_lineage';
import { WeaponsStateComponent } from './weapons_state';
import { ConquestBotComponent, isArenaMode, isBotRogue, isConquestMode, isFfaMode, playerConquestFaction } from './conquest_config';
import { isArenaRealmMode, RealmModeResource } from './realm';
import { ControlStateEvent } from './control_state_event';
import { PlayerShipSelector } from './player_ship_plugin';
import { ShipComponent, ShipDataComponent, ShipPhysicsComponent } from './ship_plugin';
import { fnv1aPercent } from '../common/hash';
import { sameResourceId } from '../common/resource_id';
import { steerTowardPoint, stopShipControls, syncOutfitsStateComponent } from './ship_actions';
import {
    EscortContract,
    EscortContractData,
    PlayerStateComponent,
} from './player_state';
import { CombatAuthority, CombatAuthorityComponent } from './combat_resources';
import { ArmorComponent, IonizationComponent, ShieldComponent } from './health_plugin';
import { applyOutfitPhysics, OutfitsStateComponent } from './outfit_plugin';
import { PlanetComponent } from './planet_plugin';
import { Stat } from './stat';
import { ServerReconciliationResource } from './server_reconciliation';
import {
    applyEscortGradualRepair,
    cloneEscorts,
    computeFleetCargoCapacitySync,
    resolveEscortOutfitsRecord,
    shipBaseCargoCapacity,
    trimExcessNonMissionCargo,
} from './escort_terms';
import { OutfitData } from 'novadatainterface/OutfitData';

/**
 * The Bible's shïp/HireRandom definition is exact:
 * “The percent chance that a ship of this type will be available for hire in
 * the bar on a given day. A HireRandom of 0 means this ship will never be made
 * available for hire.”
 */
export interface EscortOfferSource {
    id: string;
    hireRandom: number;
}

export function isEscortOfferAvailable(
    hireRandom: number,
    sample: number,
): boolean {
    const chance = Math.max(0, Math.min(100, Math.floor(hireRandom)));
    return chance > 0 && Math.floor(sample) >= 0
        && Math.floor(sample) < chance;
}

/** Stable within a planet/day, different on the following retail day. */
export function availableEscortOffers<T extends EscortOfferSource>(
    ships: readonly T[],
    planetId: string,
    gameDate: number,
): T[] {
    return ships.filter(ship => isEscortOfferAvailable(
        ship.hireRandom,
        fnv1aPercent(`${planetId}:${Math.floor(gameDate)}:${ship.id}`),
    ));
}

export { EscortContractData };
export type { EscortContract };

export const EscortRosterData = t.type({
    contracts: t.array(EscortContractData),
});
export type EscortRoster = t.TypeOf<typeof EscortRosterData>;

export const EscortRosterComponent =
    new Component<EscortRoster>('EscortRosterComponent');

replicationPolicies.register(EscortRosterComponent, {
    codec: EscortRosterData,
    authority: 'server',
});
replicationPolicies.register(HiredEscortComponent, {
    codec: HiredEscortData,
    authority: 'server',
});

export interface EscortHireTerms extends EscortContract {
    hirePrice: number;
}

export type EscortHireResult = {
    hired: true;
    credits: number;
    roster: EscortRoster;
} | {
    hired: false;
    reason: 'insufficient-credits' | 'maximum-escorts' | 'already-hired';
    credits: number;
    roster: EscortRoster;
};

/**
 * Apply terms supplied by an authoritative caller. The Bible and retail data
 * expose the concepts of Hiring Price, Pay and a maximum, but neither source
 * contains their formulas; this function therefore has no guessed defaults.
 */
export function hireEscort(
    credits: number,
    roster: EscortRoster,
    terms: EscortHireTerms,
    maximumEscorts: number,
): EscortHireResult {
    if (roster.contracts.some(contract => contract.id === terms.id)) {
        return { hired: false, reason: 'already-hired', credits, roster };
    }
    if (roster.contracts.length >= Math.max(0, Math.floor(maximumEscorts))) {
        return { hired: false, reason: 'maximum-escorts', credits, roster };
    }
    const price = Math.max(0, Math.floor(terms.hirePrice));
    if (credits < price) {
        return { hired: false, reason: 'insufficient-credits', credits, roster };
    }
    return {
        hired: true,
        credits: credits - price,
        roster: {
            contracts: [...roster.contracts, {
                id: terms.id,
                shipId: terms.shipId,
                dailyPay: Math.max(0, Math.floor(terms.dailyPay)),
            }],
        },
    };
}

export function escortPayroll(roster: EscortRoster): number {
    return roster.contracts.reduce(
        (sum, contract) => sum + Math.max(0, Math.floor(contract.dailyPay)),
        0,
    );
}

export function dismissEscort(
    roster: EscortRoster,
    contractId: string,
): EscortRoster {
    return {
        contracts: roster.contracts.filter(contract =>
            contract.id !== contractId),
    };
}

export const EscortMode = t.union([
    t.literal('formation'),
    t.literal('attack'),
    t.literal('defend'),
    t.literal('hold'),
    t.literal('move'),
]);
export type EscortMode = t.TypeOf<typeof EscortMode>;

export const FormationShape = t.union([
    t.literal('wedge'),
    t.literal('line'),
    t.literal('column'),
    t.literal('diamond'),
]);
export type FormationShape = t.TypeOf<typeof FormationShape>;

export const PerEscortOrderData = t.intersection([
    t.type({
        mode: EscortMode,
    }),
    t.partial({
        targetUuid: t.string,
        waypoint: t.tuple([t.number, t.number]),
    }),
]);
export type PerEscortOrder = t.TypeOf<typeof PerEscortOrderData>;

export const EscortOrderData = t.intersection([
    t.type({
        mode: EscortMode,
        sequence: t.number,
    }),
    t.partial({
        targetUuid: t.string,
        waypoint: t.tuple([t.number, t.number]),
        formationShape: FormationShape,
        /** Optional per-escort RTS order overrides keyed by `contractId` (e.g. box-select + right-click). */
        overrides: t.record(t.string, PerEscortOrderData),
    }),
]);
export type EscortOrderData = t.TypeOf<typeof EscortOrderData>;

export const EscortOrderComponent =
    new Component<EscortOrderData>('EscortOrderComponent');

export const EscortOrderNoticeComponent =
    new Component<{ text: string; sequence: number }>('EscortOrderNoticeComponent');

/** Client-local set of currently RTS-selected escort `contractId`s (e.g. via drag box-select). */
export const EscortSelectionComponent =
    new Component<{ contractIds: string[] }>('EscortSelectionComponent');

/** Server-local marker set when the WASM RL escort policy actively drives this escort on the current tick. */
export const EscortRlControlledComponent =
    new Component<boolean>('EscortRlControlledComponent');

/**
 * Attached to surviving escorts on flagship destruction so they break off
 * combat and burn toward the nearest safe hub to dock. If enemies destroy
 * them before they reach docking range, they are lost permanently.
 */
export const EscortRetreatData = t.intersection([
    t.type({
        ownerUuid: t.string,
        contractId: t.string,
        targetPlanetId: t.string,
        targetPlanetName: t.string,
        targetX: t.number,
        targetY: t.number,
        startedAt: t.number,
    }),
    t.partial({
        ownerToken: t.string,
    }),
]);
export type EscortRetreatData = t.TypeOf<typeof EscortRetreatData>;

export const EscortRetreatComponent =
    new Component<EscortRetreatData>('EscortRetreatComponent');

replicationPolicies.register(EscortRetreatComponent, {
    codec: EscortRetreatData,
    authority: 'server',
});

/** Per-world lookup keeping a retreating escort linked to its owner's CombatAuthority even if the owner relocates or lands. */
export const EscortRetreatAuthoritiesResource =
    new Resource<Map<string, CombatAuthority>>('EscortRetreatAuthoritiesResource');

export const ESCORT_RETREAT_DOCK_RADIUS = 150;
export const ESCORT_RETREAT_MAX_DURATION_MS = 300_000;

export interface SafeHubTarget {
    readonly id: string;
    readonly name: string;
    readonly x: number;
    readonly y: number;
}

export function findNearestSafeHubForEscort(
    x: number,
    y: number,
    entities: EntityMap,
    protectionState?: { readonly inhabitedPorts: ReadonlyArray<{ readonly id: string; readonly name?: string; readonly x: number; readonly y: number }> },
    owner?: Entity,
): SafeHubTarget | undefined {
    let best: SafeHubTarget | undefined;
    let bestDistSq = Infinity;
    if (protectionState && protectionState.inhabitedPorts.length > 0) {
        for (const port of protectionState.inhabitedPorts) {
            const dx = wrappedDelta(x, port.x);
            const dy = wrappedDelta(y, port.y);
            const dSq = dx * dx + dy * dy;
            if (dSq < bestDistSq) {
                bestDistSq = dSq;
                best = {
                    id: port.id,
                    name: port.name ?? port.id,
                    x: port.x,
                    y: port.y,
                };
            }
        }
    }
    if (!best) {
        for (const ent of entities.values()) {
            const planet = ent.components.get(PlanetComponent);
            if (!planet || planet.canLand === false || planet.inhabited === false) {
                continue;
            }
            const mov = ent.components.get(MovementStateComponent);
            if (!mov) continue;
            const dx = wrappedDelta(x, mov.position.x);
            const dy = wrappedDelta(y, mov.position.y);
            const dSq = dx * dx + dy * dy;
            if (dSq < bestDistSq) {
                bestDistSq = dSq;
                best = {
                    id: planet.id,
                    name: planet.name ?? planet.id,
                    x: mov.position.x,
                    y: mov.position.y,
                };
            }
        }
    }
    if (!best && owner) {
        const ps = owner.components.get(PlayerStateComponent);
        if (ps?.lastLandedPlanet && ps.lastLandedPosition) {
            best = {
                id: ps.lastLandedPlanet,
                name: ps.lastLandedPlanet,
                x: ps.lastLandedPosition[0],
                y: ps.lastLandedPosition[1],
            };
        }
    }
    return best;
}

/**
 * Snapshot a live escort entity's exact current health and outfit/ammo counts
 * into its persisted contract so docking/undocking or hub-retreat never grants
 * a free full heal or free ammo refill.
 */
export function snapshotLiveEscortStateIntoContract(
    escortEntity: Entity,
    contract: EscortContract,
): void {
    const shield = escortEntity.components.get(ShieldComponent);
    if (shield) {
        contract.shield = Math.max(0, Math.min(shield.max, shield.current));
        contract.maxShield = Math.max(0, shield.max);
    }
    const armor = escortEntity.components.get(ArmorComponent);
    if (armor) {
        contract.armor = Math.max(0, Math.min(armor.max, armor.current));
        contract.maxArmor = Math.max(0, armor.max);
    }
    const ion = escortEntity.components.get(IonizationComponent);
    if (ion) {
        contract.ionization = Math.max(0, ion.current);
    }
    const outfits = escortEntity.components.get(OutfitsStateComponent);
    if (outfits) {
        const rec: Record<string, number> = {};
        for (const [id, entry] of outfits) {
            if (entry.count > 0) {
                rec[id] = Math.floor(entry.count);
            }
        }
        contract.outfits = rec;
    }
}

function syncLiveEscortStateToOwner(
    escortEntity: Entity,
    escort: HiredEscortData,
    owner: Entity | undefined,
): void {
    if (!owner) return;
    const playerState = owner.components.get(PlayerStateComponent);
    const psContract = playerState?.escorts?.find(c => c.id === escort.contractId);
    if (psContract) {
        snapshotLiveEscortStateIntoContract(escortEntity, psContract);
    }
    const authority = owner.components.get(CombatAuthorityComponent);
    if (authority && !authority.retired) {
        const authContract = authority.state.escorts?.find(c => c.id === escort.contractId);
        if (authContract) {
            snapshotLiveEscortStateIntoContract(escortEntity, authContract);
        }
    }
}

/**
 * Order all surviving escorts of a destroyed flagship to immediately break off
 * combat and burn to the nearest safe hub to dock.
 */
export function initiateEscortRetreatForOwner(
    ownerUuid: string,
    ownerEntity: Entity | undefined,
    entities: EntityMap,
    protectionState?: { readonly inhabitedPorts: ReadonlyArray<{ readonly id: string; readonly name?: string; readonly x: number; readonly y: number }> },
    retreatAuthorities?: Map<string, CombatAuthority>,
    nowMs = Date.now(),
): number {
    const ownerAuth = ownerEntity?.components.get(CombatAuthorityComponent);
    const activeAuth = ownerAuth && !ownerAuth.retired ? ownerAuth : undefined;
    let retreatingCount = 0;
    let firstHubName: string | undefined;

    for (const [escortUuid, ent] of entities) {
        const hired = ent.components.get(HiredEscortComponent);
        if (!hired || hired.ownerUuid !== ownerUuid) {
            continue;
        }
        if (
            ent.components.has(EscortRetreatComponent)
            || ent.components.has(DestructionStartedComponent)
            || ent.components.get(DisabledComponent) === true
        ) {
            continue;
        }
        const mov = ent.components.get(MovementStateComponent);
        if (!mov) continue;
        const hub = findNearestSafeHubForEscort(
            mov.position.x,
            mov.position.y,
            entities,
            protectionState,
            ownerEntity,
        );
        if (!hub) continue;
        const targetComp = ent.components.get(TargetComponent);
        if (targetComp) {
            targetComp.target = undefined;
        }
        const weapons = ent.components.get(WeaponsStateComponent);
        if (weapons) {
            for (const st of weapons.values()) {
                st.firing = false;
            }
        }
        ent.components.delete(EscortRlControlledComponent);
        ent.components.delete(HoldPositionComponent);
        ent.components.set(EscortRetreatComponent, {
            ownerUuid,
            contractId: hired.contractId,
            targetPlanetId: hub.id,
            targetPlanetName: hub.name,
            targetX: hub.x,
            targetY: hub.y,
            startedAt: nowMs,
            ...(activeAuth ? { ownerToken: activeAuth.token } : {}),
        });
        if (activeAuth && retreatAuthorities) {
            retreatAuthorities.set(escortUuid, activeAuth);
        }
        if (!firstHubName) firstHubName = hub.name;
        retreatingCount++;
    }

    if (retreatingCount > 0 && ownerEntity) {
        const prevSeq = ownerEntity.components.get(EscortOrderNoticeComponent)?.sequence ?? 0;
        const hubLabel = firstHubName ?? 'nearest safe hub';
        ownerEntity.components.set(EscortOrderNoticeComponent, {
            text: retreatingCount === 1
                ? `Flagship lost — 1 surviving escort retreating to ${hubLabel}!`
                : `Flagship lost — ${retreatingCount} surviving escorts retreating to safe hubs!`,
            sequence: prevSeq + 1,
        });
    }
    return retreatingCount;
}

export interface EffectiveEscortOrder {
    readonly mode: EscortMode;
    readonly targetUuid?: string;
    readonly waypoint?: readonly [number, number];
    readonly formationShape: FormationShape;
}

export function resolveEffectiveEscortOrder(
    order: EscortOrderData | undefined,
    contractId: string,
): EffectiveEscortOrder {
    const formationShape: FormationShape = order?.formationShape ?? 'wedge';
    const ov = order?.overrides?.[contractId];
    if (ov) {
        return {
            mode: ov.mode,
            targetUuid: ov.targetUuid,
            waypoint: ov.waypoint,
            formationShape,
        };
    }
    return {
        mode: order?.mode ?? 'defend',
        targetUuid: order?.targetUuid,
        waypoint: order?.waypoint,
        formationShape,
    };
}

/**
 * Produce the next `EscortOrderData` applying `perOrder` only to `contractIds`
 * (or to the entire fleet when `contractIds` is empty).
 */
export function applyPerEscortOrderOverrides(
    current: EscortOrderData | undefined,
    contractIds: readonly string[],
    perOrder: PerEscortOrder,
    formationShape?: FormationShape,
): EscortOrderData {
    const sequence = (current?.sequence ?? 0) + 1;
    const shape = formationShape ?? current?.formationShape;
    if (contractIds.length === 0) {
        return {
            mode: perOrder.mode,
            sequence,
            ...(perOrder.targetUuid ? { targetUuid: perOrder.targetUuid } : {}),
            ...(perOrder.waypoint ? { waypoint: perOrder.waypoint } : {}),
            ...(shape ? { formationShape: shape } : {}),
        };
    }
    const nextOverrides: Record<string, PerEscortOrder> = {
        ...(current?.overrides ?? {}),
    };
    for (const cid of contractIds) {
        nextOverrides[cid] = {
            mode: perOrder.mode,
            ...(perOrder.targetUuid ? { targetUuid: perOrder.targetUuid } : {}),
            ...(perOrder.waypoint ? { waypoint: perOrder.waypoint } : {}),
        };
    }
    return {
        mode: current?.mode ?? 'defend',
        sequence,
        ...(current?.targetUuid ? { targetUuid: current.targetUuid } : {}),
        ...(current?.waypoint ? { waypoint: current.waypoint } : {}),
        ...(shape ? { formationShape: shape } : {}),
        overrides: nextOverrides,
    };
}

replicationPolicies.register(EscortOrderComponent, {
    codec: EscortOrderData,
    authority: 'owning-client',
});

export { HiredEscortComponent };

export interface FormationSlotOffset {
    lateral: number;      // positive = starboard (right), negative = port (left)
    longitudinal: number; // positive = ahead, negative = astern (trailing)
}

/**
 * Tactical V-formation slot offsets for naval escort wings.
 * Slot 0: Port wing trailing (-120, -90)
 * Slot 1: Starboard wing trailing (+120, -90)
 * Slot 2: Port outer wing (-180, -150)
 * Slot 3: Starboard outer wing (+180, -150)
 */
/**
 * Compute slot offsets for naval escort formations:
 * - wedge: Classical V-formation trailing the flagship
 * - line: Line abreast (wall) expanding laterally along the beam
 * - column: Single file trail directly astern
 * - diamond: 360-degree perimeter defense around the flagship
 */
export function formationSlotOffset(
    slot: number,
    shape: FormationShape = 'wedge',
): FormationSlotOffset {
    const s = Math.max(0, Math.floor(slot));
    switch (shape) {
        case 'wedge': {
            const rank = Math.floor(s / 2) + 1;
            const side = s % 2 === 0 ? -1 : 1;
            const lateral = side * (60 + rank * 60);
            const longitudinal = -(30 + rank * 60);
            return { lateral, longitudinal };
        }
        case 'line': {
            const rank = Math.floor(s / 2) + 1;
            const side = s % 2 === 0 ? -1 : 1;
            const lateral = side * (rank * 120);
            const longitudinal = -(10 + rank * 10);
            return { lateral, longitudinal };
        }
        case 'column': {
            const rank = s + 1;
            const lateral = 0;
            const longitudinal = -(20 + rank * 100);
            return { lateral, longitudinal };
        }
        case 'diamond': {
            const diamondPresets: FormationSlotOffset[] = [
                { lateral: -140, longitudinal: 0 },
                { lateral: 140, longitudinal: 0 },
                { lateral: 0, longitudinal: 130 },
                { lateral: 0, longitudinal: -140 },
            ];
            if (s < diamondPresets.length) {
                return diamondPresets[s]!;
            }
            const extra = s - 4;
            const side = extra % 2 === 0 ? -1 : 1;
            const rank = Math.floor(extra / 2) + 1;
            return { lateral: side * (140 + rank * 60), longitudinal: -(100 + rank * 50) };
        }
    }
}

export function tacticalFormationSlot(slot: number): FormationSlotOffset {
    return formationSlotOffset(slot, 'wedge');
}

/**
 * Compute the world-space target position for an escort slot, oriented
 * according to the flagship's heading and selected formation shape.
 * In Nova's coordinate system, heading 0 is pointing up (0, -1),
 * and starboard (right) is (1, 0).
 */
export function worldFormationPosition(
    flagshipPosition: Position,
    flagshipRotation: { angle: number },
    slot: number,
    shape: FormationShape = 'wedge',
): Position {
    const { lateral, longitudinal } = formationSlotOffset(slot, shape);
    const theta = flagshipRotation.angle;
    const forwardX = Math.sin(theta);
    const forwardY = -Math.cos(theta);
    const rightX = Math.cos(theta);
    const rightY = Math.sin(theta);

    const worldX = flagshipPosition.x + longitudinal * forwardX + lateral * rightX;
    const worldY = flagshipPosition.y + longitudinal * forwardY + lateral * rightY;
    return new Position(worldX, worldY);
}

/**
 * Construct an authoritative escort through the same makeNpc path as retail
 * traffic. The Bible says InherentAI is “what AI the ship uses when it's
 * escorting the player”; makeNpc already derives its profile from that field.
 */
export function makeHiredEscort(
    shipData: ShipData,
    ownerUuid: string,
    contractId: string,
    slot: number,
    ownerMovement: MovementState,
    shape: FormationShape = 'wedge',
    contract?: EscortContract,
    loadedOutfits?: ReadonlyArray<readonly [OutfitData, number]>,
) {
    const escort = makeNpc(shipData);
    escort.components.set(ShipDataComponent, shipData);
    const outfitsRecord = contract
        ? resolveEscortOutfitsRecord(contract, shipData)
        : shipData.outfits;
    syncOutfitsStateComponent(escort, outfitsRecord);
    const effectivePhysics = loadedOutfits && loadedOutfits.length > 0
        ? applyOutfitPhysics(shipData.physics, loadedOutfits as Array<readonly [OutfitData, number]>)
        : shipData.physics;
    escort.components.set(ShipPhysicsComponent, effectivePhysics);
    const maxShield = Math.max(0, effectivePhysics.shield);
    const maxArmor = Math.max(0, effectivePhysics.armor);
    const startShield = contract?.shield !== undefined && Number.isFinite(contract.shield)
        ? Math.max(0, Math.min(maxShield, contract.shield))
        : maxShield;
    const startArmor = contract?.armor !== undefined && Number.isFinite(contract.armor)
        ? Math.max(1, Math.min(maxArmor, contract.armor))
        : maxArmor;
    const startIon = contract?.ionization !== undefined && Number.isFinite(contract.ionization)
        ? Math.max(0, Math.min(effectivePhysics.ionization, contract.ionization))
        : 0;
    escort.components.set(ShieldComponent, new Stat({
        current: startShield,
        max: maxShield,
        min: 0,
        recharge: effectivePhysics.shieldRecharge,
    }));
    escort.components.set(ArmorComponent, new Stat({
        current: startArmor,
        max: maxArmor,
        min: 0,
        recharge: effectivePhysics.armorRecharge,
    }));
    escort.components.set(IonizationComponent, new Stat({
        current: startIon,
        max: effectivePhysics.ionization,
        min: 0,
        recharge: -effectivePhysics.deionize,
    }));
    escort.components.set(HiredEscortComponent, {
        ownerUuid,
        contractId,
        slot,
    });
    escort.components.set(MultiplayerData, { owner: 'server' });
    escort.components.set(TargetComponent, { target: undefined });
    escort.components.set(CommandedEscortComponent, undefined);
    escort.components.delete(ChooseRandomTargetComponent);
    escort.components.delete(WanderComponent);
    const movement = copyMovementState(ownerMovement);
    movement.position = worldFormationPosition(
        ownerMovement.position,
        ownerMovement.rotation,
        slot,
        shape,
    );
    escort.components.set(MovementStateComponent, movement);
    assertArchetype(escort, [
        HiredEscortComponent,
        TargetComponent,
        MovementStateComponent,
        ShipComponent,
    ], 'HiredEscort');
    return escort;
}

const SpawnHiredEscorts = new AsyncSystem({
    name: 'SpawnHiredEscorts',
    args: [
        EscortRosterComponent,
        MovementStateComponent,
        MultiplayerData,
        GameDataResource,
        GetWorld,
        GetEntity,
        PlatformResource,
    ] as const,
    exclusive: true,
    canSkipStep(roster, _movement, multiplayer, _gameData, _world, owner, platform) {
        return platform !== 'node'
            || multiplayer.owner === 'server'
            || roster.contracts.length === 0
            || owner.components.has(PlayerDeathComponent)
            || owner.components.has(DestructionStartedComponent);
    },
    async step(
        roster,
        movement,
        multiplayer,
        gameData,
        world,
        owner,
        platform,
    ) {
        if (
            platform !== 'node'
            || multiplayer.owner === 'server'
            || owner.components.has(PlayerDeathComponent)
            || owner.components.has(DestructionStartedComponent)
        ) {
            return;
        }
        for (const entity of world.entities.values()) {
            const hired = entity.components.get(HiredEscortComponent);
            if (hired && roster.contracts.some(c => c.id === hired.contractId)) {
                hired.ownerUuid = owner.uuid;
            }
        }
        const existing = new Set([...world.entities.values()]
            .map(entity => entity.components.get(HiredEscortComponent))
            .filter((entry): entry is HiredEscortData => entry !== undefined)
            .map(entry => entry.contractId));
        const playerState = owner.components.get(PlayerStateComponent);
        const authority = owner.components.get(CombatAuthorityComponent);
        const ownerPlanetId = playerState?.lastLandedPlanet;

        for (let slot = 0; slot < roster.contracts.length; slot++) {
            const rosterContract = roster.contracts[slot]!;
            if (existing.has(rosterContract.id)) {
                continue;
            }
            const authContract = authority && !authority.retired
                ? authority.state.escorts?.find(c => c.id === rosterContract.id)
                : undefined;
            const psContract = playerState?.escorts?.find(c => c.id === rosterContract.id);
            const contract = authContract ?? psContract ?? rosterContract;

            // If this escort safely retreated to a DIFFERENT safe hub, it stays docked
            // there instead of teleporting across the system.
            if (
                contract.dockedAtPlanetId
                && ownerPlanetId
                && !sameResourceId(contract.dockedAtPlanetId, ownerPlanetId)
            ) {
                continue;
            }

            const ship = await gameData.data.Ship.get(contract.shipId);
            const outfitsRec = resolveEscortOutfitsRecord(contract, ship);
            const loadedOutfits: Array<readonly [OutfitData, number]> = [];
            for (const [outfitId, count] of Object.entries(outfitsRec)) {
                if (count <= 0) continue;
                try {
                    const outfitData = await gameData.data.Outfit.get(outfitId);
                    loadedOutfits.push([outfitData, count]);
                } catch {
                    // Ignore unknown/legacy outfit IDs gracefully
                }
            }
            if (
                !world.entities.has(owner.uuid)
                || owner.components.has(PlayerDeathComponent)
                || owner.components.has(DestructionStartedComponent)
            ) {
                return;
            }
            let alreadyInWorld = false;
            for (const ent of world.entities.values()) {
                if (ent.components.get(HiredEscortComponent)?.contractId === contract.id) {
                    alreadyInWorld = true;
                    break;
                }
            }
            if (alreadyInWorld) {
                continue;
            }

            // If launching from a safe hub where this escort was docked, credit only
            // the gradual repair earned while docked (never a free instant full heal).
            if (contract.dockedAtPlanetId) {
                const effPhys = loadedOutfits.length > 0
                    ? applyOutfitPhysics(ship.physics, loadedOutfits)
                    : ship.physics;
                const elapsedSec = contract.dockedAtMs !== undefined
                    ? Math.max(0, (Date.now() - contract.dockedAtMs) / 1000)
                    : 0;
                applyEscortGradualRepair(contract, effPhys.shield, effPhys.armor, elapsedSec);
                delete contract.dockedAtPlanetId;
                delete contract.dockedAtMs;
                if (psContract && psContract !== contract) {
                    psContract.shield = contract.shield;
                    psContract.armor = contract.armor;
                    psContract.ionization = contract.ionization;
                    psContract.maxShield = contract.maxShield;
                    psContract.maxArmor = contract.maxArmor;
                    delete psContract.dockedAtPlanetId;
                    delete psContract.dockedAtMs;
                }
                delete rosterContract.dockedAtPlanetId;
                delete rosterContract.dockedAtMs;
            }

            const ownerOrder = owner.components.get(EscortOrderComponent);
            world.entities.set(uuid(), makeHiredEscort(
                ship,
                owner.uuid,
                contract.id,
                slot,
                movement,
                ownerOrder?.formationShape ?? 'wedge',
                contract,
                loadedOutfits,
            ));
        }
    },
});

export const PlayerEscortCommandInputSystem = new System({
    name: 'PlayerEscortCommandInputSystem',
    events: [ControlStateEvent],
    args: [
        ControlStateEvent,
        TargetComponent,
        Optional(EscortOrderComponent),
        Optional(EscortSelectionComponent),
        GetEntity,
        PlatformResource,
        PlayerShipSelector,
    ] as const,
    step(controlState, target, currentOrder, selection, entity, platform) {
        if (platform !== 'browser') {
            return;
        }
        let mode: EscortMode | undefined;
        let noticeText: string | undefined;
        let shape: FormationShape | undefined = currentOrder?.formationShape;
        const selectedIds = selection?.contractIds ?? [];
        const prefix = selectedIds.length > 0
            ? `Escorts (${selectedIds.length})`
            : 'Escorts';

        const SHAPES: FormationShape[] = ['wedge', 'line', 'column', 'diamond'];
        const SHAPE_NAMES: Record<FormationShape, string> = {
            wedge: 'Wedge (V) formation',
            line: 'Line Abreast (Wall) formation',
            column: 'Column (Trail) formation',
            diamond: 'Diamond (Box) formation',
        };

        if (controlState.get('attack') === 'start') {
            mode = 'attack';
            noticeText = target.target
                ? `${prefix}: Focus fire on target`
                : `${prefix}: Attacking hostiles`;
        } else if (controlState.get('defend') === 'start' || controlState.get('escorts') === 'start') {
            mode = 'defend';
            noticeText = `${prefix}: Defending flagship`;
        } else if (controlState.get('holdPosition') === 'start') {
            mode = 'hold';
            noticeText = `${prefix}: Holding position (weapons hold)`;
        } else if (controlState.get('formation') === 'start') {
            mode = 'formation';
            if (currentOrder?.mode === 'formation' && selectedIds.length === 0) {
                const current = shape ?? 'wedge';
                const nextIndex = (SHAPES.indexOf(current) + 1) % SHAPES.length;
                shape = SHAPES[nextIndex]!;
            } else {
                shape = shape ?? 'wedge';
            }
            noticeText = `${prefix}: ${SHAPE_NAMES[shape]}`;
        }

        if (mode) {
            const nextOrder = applyPerEscortOrderOverrides(
                currentOrder,
                selectedIds,
                {
                    mode,
                    ...(mode === 'attack' && target.target ? { targetUuid: target.target } : {}),
                },
                shape,
            );
            entity.components.set(EscortOrderComponent, nextOrder);
            entity.components.set(EscortOrderNoticeComponent, {
                text: noticeText ?? '',
                sequence: nextOrder.sequence,
            });
        }
    },
});

/**
 * The flagship an escort answers to. SpawnHiredEscorts re-points escorts at
 * their owner's current entity (for example after a system change). An
 * escort must never adopt some other player's ship in the meantime.
 */
function escortOwner(escort: HiredEscortData, entities: EntityMap): Entity | undefined {
    const owner = entities.get(escort.ownerUuid);
    const contracts = owner?.components.get(EscortRosterComponent)?.contracts
        ?? owner?.components.get(PlayerStateComponent)?.escorts;
    return contracts?.some(contract => contract.id === escort.contractId)
        ? owner : undefined;
}

export const HoldPositionComponent =
    new Component<{ x: number, y: number }>('EscortHoldPosition');

export const FollowEscortOwner = new System({
    name: 'FollowEscortOwner',
    // After the generic combat AI, so an escort's orders have the last word
    // on where it flies.
    after: [FollowAIPhase],
    args: [
        HiredEscortComponent,
        MovementStateComponent,
        MovementPhysicsComponent,
        Entities,
        GetEntity,
        UUID,
        Optional(TargetComponent),
        Optional(JumpStateComponent),
        Optional(HoldPositionComponent),
        Optional(EscortRetreatComponent),
        Optional(ArenaProtectionStateResource),
        Optional(EscortRetreatAuthoritiesResource),
        Optional(TimeResource),
        Optional(ServerReconciliationResource),
        MultiplayerData,
        PlatformResource,
    ] as const,
    step(escort, movement, physics, entities, entity, escortUuid, combatTarget, jumpState,
        hold, retreat, protectionState, retreatAuthorities, time, reconciliation, multiplayer, platform) {
        if (platform !== 'node' || multiplayer.owner !== 'server' || jumpState) {
            return;
        }
        const owner = escortOwner(escort, entities);
        // If flagship just entered destruction/death, trigger realistic retreat to nearest safe hub!
        if (
            !retreat
            && owner
            && (owner.components.has(PlayerDeathComponent) || owner.components.has(DestructionStartedComponent))
        ) {
            initiateEscortRetreatForOwner(
                escort.ownerUuid,
                owner,
                entities,
                protectionState,
                retreatAuthorities,
                time?.time ?? Date.now(),
            );
            retreat = entity.components.get(EscortRetreatComponent);
        }
        if (retreat) {
            const rlDrivingRetreat = entity.components.has(EscortRlControlledComponent);
            if (!rlDrivingRetreat) {
                // Coast is clear (or RL disabled): break off combat and burn straight for the nearest safe hub!
                if (combatTarget) {
                    combatTarget.target = undefined;
                }
                const weapons = entity.components.get(WeaponsStateComponent);
                if (weapons) {
                    for (const st of weapons.values()) {
                        st.firing = false;
                    }
                }
            }
            if (hold) {
                entity.components.delete(HoldPositionComponent);
            }
            const distToHub = Math.hypot(
                wrappedDelta(movement.position.x, retreat.targetX),
                wrappedDelta(movement.position.y, retreat.targetY),
            );
            const nowSim = time?.time ?? Date.now();
            const timedOut = nowSim - retreat.startedAt >= ESCORT_RETREAT_MAX_DURATION_MS;
            if (distToHub <= ESCORT_RETREAT_DOCK_RADIUS || timedOut) {
                entity.components.delete(EscortRlControlledComponent);
                // Surviving escort reached the safe hub! Persist its exact surviving HP & outfits
                // and mark it docked at that hub's Fleet Hangar.
                const dockWallMs = Date.now();
                const storedAuth = retreatAuthorities?.get(escortUuid);
                const liveOwner = owner ?? entities.get(retreat.ownerUuid);
                const liveAuth = liveOwner?.components.get(CombatAuthorityComponent);
                const authority = (liveAuth && !liveAuth.retired ? liveAuth : undefined)
                    ?? (storedAuth && !storedAuth.retired ? storedAuth : undefined);
                const shipLabel = entity.components.get(ShipDataComponent)?.name ?? 'Escort';

                if (liveOwner) {
                    const ps = liveOwner.components.get(PlayerStateComponent);
                    const psContract = ps?.escorts?.find(c => c.id === escort.contractId);
                    if (psContract) {
                        snapshotLiveEscortStateIntoContract(entity, psContract);
                        psContract.dockedAtPlanetId = retreat.targetPlanetId;
                        psContract.dockedAtMs = dockWallMs;
                        liveOwner.components.set(PlayerStateComponent, ps!);
                    }
                    const prevSeq = liveOwner.components.get(EscortOrderNoticeComponent)?.sequence ?? 0;
                    liveOwner.components.set(EscortOrderNoticeComponent, {
                        text: `${shipLabel} survived retreat and docked at ${retreat.targetPlanetName}.`,
                        sequence: prevSeq + 1,
                    });
                }
                if (authority) {
                    const authContract = authority.state.escorts?.find(c => c.id === escort.contractId);
                    if (authContract) {
                        snapshotLiveEscortStateIntoContract(entity, authContract);
                        authContract.dockedAtPlanetId = retreat.targetPlanetId;
                        authContract.dockedAtMs = dockWallMs;
                        authority.escortsRevision = authority.balance.revision + 1;
                        authority.commit();
                        const ownerPeer = liveOwner?.components.get(MultiplayerData)?.owner;
                        if (ownerPeer && ownerPeer !== 'server') {
                            reconciliation?.requestPlayerStateEcho(ownerPeer);
                        }
                        if (liveOwner) {
                            authority.project(liveOwner);
                        }
                    }
                }
                retreatAuthorities?.delete(escortUuid);
                entities.delete(escortUuid);
                return;
            }
            if (!rlDrivingRetreat) {
                steerTowardPoint(
                    movement,
                    new Position(retreat.targetX, retreat.targetY),
                    physics,
                    { tolerance: 25, stopTurnWhenIdle: false },
                );
            }
            return;
        }
        // Keep live escort shield/armor/outfits mirrored onto owner authority in memory
        // so landing never grants a free dock-undock full heal or free ammo refill.
        syncLiveEscortStateToOwner(entity, escort, owner);

        const ownerOrder = owner?.components.get(EscortOrderComponent);
        const effOrder = resolveEffectiveEscortOrder(ownerOrder, escort.contractId);
        if (effOrder.mode !== 'hold' && hold) {
            entity.components.delete(HoldPositionComponent);
        }
        if (!owner) {
            stopShipControls(movement);
            return;
        }
        if (effOrder.mode === 'hold') {
            // Keep station where the order was given and hold all weapons silent (V command).
            const station = hold ?? {
                x: movement.position.x, y: movement.position.y,
            };
            if (!hold) {
                entity.components.set(HoldPositionComponent, station);
            }
            const weapons = entity.components.get(WeaponsStateComponent);
            if (weapons) {
                for (const st of weapons.values()) {
                    st.firing = false;
                }
            }
            steerTowardPoint(movement, new Position(station.x, station.y), physics, {
                tolerance: 15,
                stopTurnWhenIdle: true,
            });
            return;
        }
        if (entity.components.get(EscortRlControlledComponent) === true) {
            // Server-only WASM RL Escort AI owns flight & weapon controls on this tick.
            return;
        }
        if (effOrder.mode === 'move' && effOrder.waypoint) {
            steerTowardPoint(
                movement,
                new Position(effOrder.waypoint[0], effOrder.waypoint[1]),
                physics,
                { tolerance: 24, stopTurnWhenIdle: true },
            );
            return;
        }
        if (combatTarget?.target) {
            // In 'defend' mode, if the escort has drifted too far from the
            // flagship, break off and fly back to the player's side!
            const selfDist = distanceBetween(entity, owner);
            if (effOrder.mode !== 'attack' && Number.isFinite(selfDist) && selfDist > ESCORT_MAX_SELF_DISTANCE_FROM_OWNER) {
                combatTarget.target = undefined;
            } else {
                // FollowAI flies the attack run.
                return;
            }
        }
        const ownerMovement = owner.components.get(MovementStateComponent);
        if (!ownerMovement) {
            movement.accelerating = 0;
            movement.turnTo = null;
            return;
        }

        const slotPosition = worldFormationPosition(
            ownerMovement.position,
            ownerMovement.rotation,
            escort.slot,
            effOrder.formationShape,
        );
        steerTowardPoint(movement, slotPosition, physics, {
            velocity: ownerMovement.velocity,
            tolerance: 20,
            fallbackHeading: ownerMovement.rotation
                ? new Angle(ownerMovement.rotation.angle) : null,
        });
    },
});

/**
 * How far from the flagship a defending escort will pursue an attacker
 * before giving up and returning to formation.
 */
export const ESCORT_DEFEND_LEASH = 600;
export const ESCORT_MAX_SELF_DISTANCE_FROM_OWNER = 420;
const ESCORT_DEFENSE_SCAN_INTERVAL_MS = 200;

const EscortDefenseScanResource =
    new Resource<Map<string, number>>('EscortDefenseScanResource');

const EscortDefenseCandidatesQuery = new Query([
    UUID,
    MovementStateComponent,
    TargetComponent,
    GetEntity,
] as const, 'EscortDefenseCandidates');

function distanceBetween(a: Entity | undefined, b: Entity | undefined): number {
    const pa = a?.components.get(MovementStateComponent)?.position;
    const pb = b?.components.get(MovementStateComponent)?.position;
    if (!pa || !pb) {
        return Infinity;
    }
    return Math.hypot(wrappedDelta(pa.x, pb.x), wrappedDelta(pa.y, pb.y));
}

function resolveConquestEntityFaction(
    ent: Entity | undefined,
    entities: EntityMap,
): number | undefined {
    if (!ent) {
        return undefined;
    }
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
        const escortOwnerEnt = entities.get(hired.ownerUuid);
        if (escortOwnerEnt && escortOwnerEnt !== ent) {
            return resolveConquestEntityFaction(escortOwnerEnt, entities);
        }
    }
    return ent.components.get(GovtComponent)?.id;
}

export const EscortDefenseSystem = new System({
    name: 'EscortDefenseSystem',
    before: [FollowAIPhase, ShootAllWeaponsAIPhase],
    args: [
        HiredEscortComponent,
        TargetComponent,
        Entities,
        MultiplayerData,
        PlatformResource,
        UUID,
        EscortDefenseCandidatesQuery,
        Optional(EscortDefenseScanResource),
        Optional(TimeResource),
        Optional(ArenaProtectionStateResource),
        Optional(RealmModeResource),
    ] as const,
    step(
        escort,
        target,
        entities,
        multiplayer,
        platform,
        escortUuid,
        defenseCandidates,
        lastScanByEscort,
        time,
        protectionState,
        realmMode,
    ) {
        if (platform !== 'node' || multiplayer.owner !== 'server') {
            return;
        }
        const owner = escortOwner(escort, entities);
        if (!owner) {
            target.target = undefined;
            return;
        }
        const order = owner.components.get(EscortOrderComponent);
        const effOrder = resolveEffectiveEscortOrder(order, escort.contractId);
        const mode = effOrder.mode;

        if (mode === 'hold' || mode === 'formation' || mode === 'move') {
            target.target = undefined;
            return;
        }

        const now = time?.time ?? 0;
        const escortEntity = entities.get(escortUuid);
        if (escortEntity?.components.has(EscortRetreatComponent)) {
            target.target = undefined;
            return;
        }
        const ownerPlayer = owner.components.get(PlayerStateComponent);
        const ownerConquestFaction = ownerPlayer && isConquestMode(ownerPlayer)
            ? playerConquestFaction(ownerPlayer, owner.components.get(ShipComponent)?.id)
            : undefined;
        const effectiveFleetTier = Math.max(
            resolveEffectiveAttackerTier(entities, escortEntity),
            resolveEffectiveAttackerTier(entities, owner),
        );
        const isOwnFleet = (candidateUuid: string): boolean =>
            candidateUuid === escort.ownerUuid
            || areSameFleet(escort.ownerUuid, candidateUuid, entities)
            || areSameFleet(escortUuid, candidateUuid, entities);
        const isSameConquestTeam = (ent: Entity | undefined): boolean => {
            if (ownerConquestFaction === undefined || !ent) {
                return false;
            }
            const bot = ent.components.get(ConquestBotComponent);
            if (bot && isBotRogue(bot, now)) {
                return false;
            }
            const targetFaction = resolveConquestEntityFaction(ent, entities);
            return targetFaction !== undefined && targetFaction === ownerConquestFaction;
        };
        const isArenaProtectedTarget = (ent: Entity | undefined): boolean => {
            const prot = ent?.components.get(ArenaProtectionComponent);
            if (!prot) {
                return false;
            }
            if (prot.spawnProtected && (prot.safeOrbit || isBlockedByArenaProtection(effectiveFleetTier, true))) {
                return true;
            }
            if (prot.safeOrbit && ent?.components.has(PlayerStateComponent)) {
                const tgtTier = resolveEffectiveShipCombatTier(
                    ent,
                    ent?.components.get(ShipComponent)?.id,
                    ent?.components.get(ConquestBotComponent)?.tier,
                );
                if (tgtTier === 0) {
                    return true;
                }
            }
            return false;
        };
        const inArenaContext = isArenaRealmMode(realmMode)
            || isArenaMode(ownerPlayer)
            || owner.components.has(ConquestBotComponent)
            || Boolean(escortEntity?.components.get(ArenaProtectionComponent));
        const isSafeZoneHoldFireTarget = (candidateUuid: string, ent: Entity | undefined): boolean => {
            if (!ent) {
                return false;
            }
            const prot = ent.components.get(ArenaProtectionComponent);
            if (!inArenaContext && !prot) {
                return false;
            }
            const mov = ent.components.get(MovementStateComponent);
            const port = protectionState && mov
                ? findInhabitedPortWithinRadius(
                    protectionState.inhabitedPorts,
                    mov.position.x,
                    mov.position.y,
                    ARENA_PORT_DEFENSE_ORBIT_RADIUS,
                )
                : undefined;
            if (!prot?.safeOrbit && !port) {
                return false;
            }
            // Team Conquest home-port defenders may fire on invaders in their own port orbit.
            if (ownerConquestFaction !== undefined && port) {
                const targetFaction = resolveConquestEntityFaction(ent, entities);
                if (isHomePortDefenseExemption(port, {
                    isConquestFactionWar: true,
                    attackerGovt: ownerConquestFaction,
                    victimGovt: targetFaction,
                })) {
                    return false;
                }
            }
            // Allow finishing a fight that started outside safe orbit (strictly matches
            // evaluatePortDefenseOnShipAttack; never bypass via ttl-less LastAttackerComponent).
            if (
                isArenaShipPairInOutsideCombat(protectionState, escort.ownerUuid, candidateUuid, now)
                || isArenaShipPairInOutsideCombat(protectionState, escortUuid, candidateUuid, now)
            ) {
                return false;
            }
            return true;
        };
        const isDisabledOrDying = (ent: Entity | undefined) =>
            !ent
            || ent.components.get(DisabledComponent) === true
            || ent.components.has(DestructionStartedComponent);

        if (mode === 'attack') {
            // Focus fire on the ordered target, however far it runs. If no target
            // was specified (or it is gone/disabled), proactively intercept anyone
            // attacking the flagship or the nearest hostile threat within 1,200u!
            const attackTarget = effOrder.targetUuid;
            const attackEnt = attackTarget ? entities.get(attackTarget) : undefined;
            if (
                attackTarget
                && attackEnt
                && !isOwnFleet(attackTarget)
                && !isSameConquestTeam(attackEnt)
                && !isDisabledOrDying(attackEnt)
                && !isArenaProtectedTarget(attackEnt)
                && !isSafeZoneHoldFireTarget(attackTarget, attackEnt)
            ) {
                target.target = attackTarget;
                return;
            }
            const aggroAttacker = owner.components.get(LastAttackerComponent);
            const aggroEnt = aggroAttacker ? entities.get(aggroAttacker) : undefined;
            if (
                aggroAttacker
                && aggroEnt
                && !isOwnFleet(aggroAttacker)
                && !isSameConquestTeam(aggroEnt)
                && !isDisabledOrDying(aggroEnt)
                && !isArenaProtectedTarget(aggroEnt)
                && !isSafeZoneHoldFireTarget(aggroAttacker, aggroEnt)
            ) {
                target.target = aggroAttacker;
                return;
            }
            let bestHostile: string | undefined;
            let bestDist = 1_200;
            for (let i = 0; i < defenseCandidates.length; i++) {
                const [candUuid, , , candEnt] = defenseCandidates[i]!;
                if (
                    isOwnFleet(candUuid)
                    || (!candEnt.components.has(ShipComponent)
                        && !candEnt.components.has(NpcAIComponent)
                        && !candEnt.components.has(PlayerStateComponent))
                    || isSameConquestTeam(candEnt)
                    || isDisabledOrDying(candEnt)
                    || isArenaProtectedTarget(candEnt)
                    || isSafeZoneHoldFireTarget(candUuid, candEnt)
                ) {
                    continue;
                }
                const d = distanceBetween(candEnt, owner);
                if (d < bestDist) {
                    bestDist = d;
                    bestHostile = candUuid;
                }
            }
            if (bestHostile) {
                target.target = bestHostile;
                return;
            }
        }

        // Defend: stay close to the flagship! If this escort itself is too far
        // from the flagship, drop combat target so FollowEscortOwner flies it
        // straight back to the player.
        const selfDist = distanceBetween(escortEntity, owner);
        if (Number.isFinite(selfDist) && selfDist > ESCORT_MAX_SELF_DISTANCE_FROM_OWNER) {
            target.target = undefined;
            return;
        }

        const current = target.target;
        const currentEnt = current ? entities.get(current) : undefined;
        if (
            current && (
                !currentEnt
                || isOwnFleet(current)
                || isSameConquestTeam(currentEnt)
                || isDisabledOrDying(currentEnt)
                || isArenaProtectedTarget(currentEnt)
                || isSafeZoneHoldFireTarget(current, currentEnt)
                || distanceBetween(currentEnt, owner) > ESCORT_DEFEND_LEASH
            )
        ) {
            target.target = undefined;
        }
        if (target.target) {
            return;
        }

        // If the flagship has a valid hostile/attacked target within leash, assist immediately!
        const ownerTargetUuid = owner.components.get(TargetComponent)?.target;
        const ownerTargetEnt = ownerTargetUuid ? entities.get(ownerTargetUuid) : undefined;
        const ownerWeapons = owner.components.get(WeaponsStateComponent);
        let ownerIsFiring = false;
        if (ownerWeapons) {
            for (const w of ownerWeapons.values()) {
                if (w.firing) {
                    ownerIsFiring = true;
                    break;
                }
            }
        }
        if (
            ownerTargetUuid
            && ownerTargetEnt
            && ownerTargetEnt.components.has(ShipComponent)
            && !isOwnFleet(ownerTargetUuid)
            && !isSameConquestTeam(ownerTargetEnt)
            && !isDisabledOrDying(ownerTargetEnt)
            && !isArenaProtectedTarget(ownerTargetEnt)
            && !isSafeZoneHoldFireTarget(ownerTargetUuid, ownerTargetEnt)
            && distanceBetween(ownerTargetEnt, owner) <= ESCORT_DEFEND_LEASH
        ) {
            const attackedByOwner = ownerTargetEnt.components.get(LastAttackerComponent) === escort.ownerUuid;
            const targetFaction = resolveConquestEntityFaction(ownerTargetEnt, entities);
            const conquestHostile = Boolean(
                isFfaMode(ownerPlayer)
                || (ownerConquestFaction !== undefined
                    && targetFaction !== ownerConquestFaction),
            );
            if (attackedByOwner || ownerIsFiring || conquestHostile) {
                target.target = ownerTargetUuid;
                return;
            }
        }

        // Immediate check against whoever last damaged the flagship (catches untargeted human attackers too).
        const ownerLastAttacker = owner.components.get(LastAttackerComponent);
        if (ownerLastAttacker && !isOwnFleet(ownerLastAttacker)) {
            const lastAttackerEnt = entities.get(ownerLastAttacker);
            if (
                lastAttackerEnt
                && (lastAttackerEnt.components.has(ShipComponent)
                    || lastAttackerEnt.components.has(NpcAIComponent)
                    || lastAttackerEnt.components.has(PlayerStateComponent))
                && !isSameConquestTeam(lastAttackerEnt)
                && !isDisabledOrDying(lastAttackerEnt)
                && !isArenaProtectedTarget(lastAttackerEnt)
                && !isSafeZoneHoldFireTarget(ownerLastAttacker, lastAttackerEnt)
                && distanceBetween(lastAttackerEnt, owner) <= ESCORT_DEFEND_LEASH
            ) {
                target.target = ownerLastAttacker;
                return;
            }
        }

        if (lastScanByEscort) {
            const lastAt = lastScanByEscort.get(escortUuid);
            if (lastAt !== undefined && now >= lastAt && now - lastAt < ESCORT_DEFENSE_SCAN_INTERVAL_MS) {
                return;
            }
            lastScanByEscort.set(escortUuid, now);
        }

        let attackerUuid: string | undefined;
        let attackerDistance = ESCORT_DEFEND_LEASH;
        for (let i = 0; i < defenseCandidates.length; i++) {
            const [entityUuid, , entityTargetComp, entity] = defenseCandidates[i]!;
            if (
                isOwnFleet(entityUuid)
                || (!entity.components.has(ShipComponent)
                    && !entity.components.has(NpcAIComponent)
                    && !entity.components.has(PlayerStateComponent))
                || isSameConquestTeam(entity)
                || isDisabledOrDying(entity)
                || isArenaProtectedTarget(entity)
                || isSafeZoneHoldFireTarget(entityUuid, entity)
            ) {
                continue;
            }
            const entityTarget = entityTargetComp.target;
            const attackedByOwner = entity.components.get(LastAttackerComponent) === escort.ownerUuid;
            if (
                entityTarget !== escort.ownerUuid
                && entityTarget !== escortUuid
                && !(entityTarget && isOwnFleet(entityTarget))
                && !attackedByOwner
            ) {
                continue;
            }
            const distance = distanceBetween(entity, owner);
            if (distance <= attackerDistance) {
                attackerDistance = distance;
                attackerUuid = entityUuid;
            }
        }
        target.target = attackerUuid;
    },
});

const EscortDefenseCleanupSystem = new System({
    name: 'EscortDefenseCleanup',
    events: [DeleteEvent],
    args: [HiredEscortComponent, UUID, EscortDefenseScanResource, Optional(EscortRetreatAuthoritiesResource)] as const,
    step(_escort, escortUuid, lastScanByEscort, retreatAuthorities) {
        lastScanByEscort.delete(escortUuid);
        retreatAuthorities?.delete(escortUuid);
    },
});

export const HandleEscortDestruction = new System({
    name: 'HandleEscortDestruction',
    events: [DeathEvent],
    args: [
        HiredEscortComponent,
        DeathEvent,
        Entities,
        UUID,
        PlatformResource,
        Optional(ShipDataComponent),
        Optional(GameDataResource),
        Optional(ServerReconciliationResource),
        Optional(EscortRetreatComponent),
        Optional(EscortRetreatAuthoritiesResource),
    ] as const,
    step(escort, _death, entities, escortUuid, platform, escortShipData, gameData, reconciliation, retreat, retreatAuthorities) {
        if (platform !== 'node') {
            return;
        }
        const owner = entities.get(escort.ownerUuid);
        const storedAuth = retreatAuthorities?.get(escortUuid);
        retreatAuthorities?.delete(escortUuid);
        const liveAuth = owner?.components.get(CombatAuthorityComponent);
        const authority = (liveAuth && !liveAuth.retired ? liveAuth : undefined)
            ?? (storedAuth && !storedAuth.retired ? storedAuth : undefined);
        const shipLabel = escortShipData?.name ?? 'Escort';

        if (!owner && !authority) {
            return;
        }

        const playerState = owner?.components.get(PlayerStateComponent);
        let removedFromState = false;
        if (playerState && playerState.escorts) {
            const beforeLen = playerState.escorts.length;
            playerState.escorts = playerState.escorts.filter(
                contract => contract.id !== escort.contractId,
            );
            removedFromState = playerState.escorts.length !== beforeLen;
        }

        const authBeforeLen = authority?.state.escorts?.length ?? 0;
        const authNextEscorts = authority?.state.escorts
            ? authority.state.escorts.filter(contract => contract.id !== escort.contractId)
            : undefined;
        const removedFromAuthority = Boolean(authNextEscorts && authNextEscorts.length !== authBeforeLen);

        if (removedFromState || removedFromAuthority) {
            const targetState = playerState ?? authority?.state;
            const remainingEscorts = playerState?.escorts ?? authNextEscorts ?? [];
            const ownerShipData = owner?.components.get(ShipDataComponent)
                ?? (targetState ? gameData?.data.Ship.getCached?.(targetState.shipId) : undefined);
            const ownerOutfits = owner?.components.get(OutfitsStateComponent);
            let nextCap: number;
            if (ownerShipData) {
                const outfitEntries = (authority && !authority.retired && isArenaMode(authority.state))
                    ? authority.authoritativeOutfitEntries()
                    : (ownerOutfits
                        ? [...ownerOutfits.entries()].map(([id, v]) => [id, v.count] as const)
                        : Object.entries(ownerShipData.outfits));
                const computed = computeFleetCargoCapacitySync(
                    ownerShipData,
                    outfitEntries,
                    remainingEscorts,
                    id => {
                        const cached = gameData?.data.Outfit.getCached?.(id);
                        if (!cached && gameData) {
                            void gameData.data.Outfit.get(id).catch(() => {});
                        }
                        return cached;
                    },
                    id => {
                        const cached = gameData?.data.Ship.getCached?.(id);
                        if (!cached && gameData) {
                            void gameData.data.Ship.get(id).catch(() => {});
                        }
                        return cached;
                    },
                );
                if (computed.complete) {
                    nextCap = computed.total;
                } else {
                    nextCap = Math.max(
                        0,
                        Math.floor(targetState?.cargoCapacity ?? 0) - shipBaseCargoCapacity(escortShipData),
                    );
                }
            } else {
                nextCap = Math.max(
                    0,
                    Math.floor(targetState?.cargoCapacity ?? 0) - shipBaseCargoCapacity(escortShipData),
                );
            }
            const trimmed = trimExcessNonMissionCargo(targetState?.holds ?? [], nextCap);
            if (playerState) {
                playerState.cargoCapacity = nextCap;
                if (trimmed.trimmedTons > 0) {
                    playerState.holds = trimmed.holds;
                }
                owner!.components.set(PlayerStateComponent, playerState);
            }
            const ownerPeer = owner?.components.get(MultiplayerData)?.owner;
            if (authority && !authority.retired) {
                authority.state.escorts = cloneEscorts(remainingEscorts);
                authority.state.cargoCapacity = nextCap;
                if (trimmed.trimmedTons > 0) {
                    authority.state.holds = trimmed.holds;
                    authority.holdsRevision = authority.balance.revision + 1;
                }
                authority.escortsRevision = authority.balance.revision + 1;
                authority.commit();
                if (ownerPeer && ownerPeer !== 'server') {
                    if (trimmed.trimmedTons > 0) {
                        reconciliation?.recordServerHolds(
                            ownerPeer,
                            authority,
                            trimmed.holds,
                            authority.balance.revision,
                        );
                    }
                    reconciliation?.requestPlayerStateEcho(ownerPeer);
                }
                if (owner) {
                    authority.project(owner);
                }
            } else if (ownerPeer && ownerPeer !== 'server') {
                reconciliation?.requestPlayerStateEcho(ownerPeer);
            }
            if (owner) {
                const prevSeq = owner.components.get(EscortOrderNoticeComponent)?.sequence ?? 0;
                owner.components.set(EscortOrderNoticeComponent, {
                    text: retreat
                        ? `${shipLabel} was destroyed while retreating to ${retreat.targetPlanetName}!`
                        : `${shipLabel} was destroyed in combat!`,
                    sequence: prevSeq + 1,
                });
            }
        }
        const roster = owner?.components.get(EscortRosterComponent);
        if (roster && owner) {
            owner.components.set(EscortRosterComponent, {
                contracts: roster.contracts.filter(
                    contract => contract.id !== escort.contractId,
                ),
            });
        }
    },
});

export const RemoveDismissedEscorts = new System({
    name: 'RemoveDismissedEscorts',
    args: [
        HiredEscortComponent,
        Entities,
        UUID,
        Optional(EscortRetreatComponent),
        PlatformResource,
    ] as const,
    step(escort, entities, escortUuid, retreat, platform) {
        if (platform !== 'node') {
            return;
        }
        // Retreating escorts must stay alive in space until they reach their
        // safe hub or get destroyed by enemies — even if the flagship relocated or landed!
        if (retreat) {
            return;
        }
        const roster = entities.get(escort.ownerUuid)
            ?.components.get(EscortRosterComponent);
        if (!roster || !roster.contracts.some(contract =>
            contract.id === escort.contractId)) {
            entities.delete(escortUuid);
        }
    },
});

export const HiredEscortJumpRelaySystem = new System({
    name: 'HiredEscortJumpRelay',
    events: [InitiateJumpEvent],
    args: [
        InitiateJumpEvent,
        UUID,
        Entities,
        Emit,
        PlatformResource,
    ] as const,
    step({ to }, leaderUuid, entities, emit, platform) {
        if (platform !== 'node') {
            return;
        }
        for (const [escortUuid, escort] of entities) {
            const hired = escort.components.get(HiredEscortComponent);
            if (!hired || hired.ownerUuid !== leaderUuid) {
                continue;
            }
            emit(InitiateJumpEvent, { to }, [escortUuid]);
        }
    },
});


/**
 * Mirror the saved contracts onto the roster component.
 *
 * The persisted state is the single authority: it is what reaches disk, what
 * pays the wing each day, and what drops an escort the pilot can no longer
 * afford. The component exists so the client can see the roster, so it is
 * only ever written in this direction.
 */
export const SyncEscortRoster = new System({
    name: 'SyncEscortRoster',
    args: [
        GetEntity,
        PlayerStateComponent,
        Optional(EscortRosterComponent),
        PlatformResource,
        MultiplayerData,
    ] as const,
    step(entity, playerState, roster, platform, multiplayer) {
        if (platform !== 'node' || multiplayer.owner === 'server') {
            return;
        }
        const saved = playerState.escorts ?? [];
        if (roster && sameContracts(roster.contracts, saved)) {
            return;
        }
        entity.components.set(EscortRosterComponent, {
            contracts: cloneEscorts(saved),
        });
    },
});

function sameContracts(
    a: readonly EscortContract[],
    b: readonly EscortContract[],
): boolean {
    return a.length === b.length && a.every((contract, index) =>
        contract.id === b[index].id
        && contract.shipId === b[index].shipId
        && contract.dailyPay === b[index].dailyPay
        && contract.owned === b[index].owned
        && contract.shipName === b[index].shipName
        && contract.dockedAtPlanetId === b[index].dockedAtPlanetId);
}

export const EscortPlugin: Plugin = {
    name: 'EscortPlugin',
    build(world) {
        world.addComponent(EscortRosterComponent);
        addNpcAIPhases(world);
        world.addComponent(HiredEscortComponent);
        world.addComponent(EscortOrderComponent);
        world.addComponent(EscortOrderNoticeComponent);
        world.addComponent(HoldPositionComponent);
        world.addComponent(EscortRetreatComponent);
        const deltaMaker = world.resources.get(DeltaResource);
        if (!deltaMaker) {
            throw new Error('Expected delta maker resource to exist');
        }
        deltaMaker.addComponent(EscortRosterComponent, {
            componentType: EscortRosterData,
        });
        deltaMaker.addComponent(HiredEscortComponent, {
            componentType: HiredEscortData,
        });
        deltaMaker.addComponent(EscortOrderComponent, {
            componentType: EscortOrderData,
        });
        deltaMaker.addComponent(EscortRetreatComponent, {
            componentType: EscortRetreatData,
        });
        world.resources.set(EscortDefenseScanResource, new Map());
        world.resources.set(EscortRetreatAuthoritiesResource, new Map());
        world.addSystem(SyncEscortRoster);
        world.addSystem(PlayerEscortCommandInputSystem);
        world.addSystem(SpawnHiredEscorts);
        world.addSystem(FollowEscortOwner);
        world.addSystem(EscortDefenseSystem);
        world.addSystem(EscortDefenseCleanupSystem);
        world.addSystem(HiredEscortJumpRelaySystem);
        world.addSystem(HandleEscortDestruction);
        world.addSystem(RemoveDismissedEscorts);
    },
    remove(world) {
        world.removeSystem(SyncEscortRoster);
        world.removeSystem(PlayerEscortCommandInputSystem);
        world.removeSystem(SpawnHiredEscorts);
        world.removeSystem(FollowEscortOwner);
        world.removeSystem(EscortDefenseSystem);
        world.removeSystem(EscortDefenseCleanupSystem);
        world.removeSystem(HiredEscortJumpRelaySystem);
        world.removeSystem(HandleEscortDestruction);
        world.removeSystem(RemoveDismissedEscorts);
        world.resources.delete(EscortDefenseScanResource);
        world.resources.delete(EscortRetreatAuthoritiesResource);
    },
};
