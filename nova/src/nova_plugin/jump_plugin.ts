import * as t from "io-ts";
import { GameDataInterface } from "novadatainterface/GameDataInterface";
import { SystemData } from "novadatainterface/SystemData";
import { Emit, Entities, GetEntity, UUID } from "nova_ecs/arg_types";
import { Component } from "nova_ecs/component";
import { Angle } from "nova_ecs/datatypes/angle";
import { BOUNDARY, Position } from "nova_ecs/datatypes/position";
import { Vector } from "nova_ecs/datatypes/vector";
import { Entity } from "nova_ecs/entity";
import { EcsEvent } from "nova_ecs/events";
import { Optional } from "nova_ecs/optional";
import { Plugin } from "nova_ecs/plugin";
import { DeltaResource } from "nova_ecs/plugins/delta_plugin";
import {
    MovementPhysics, MovementPhysicsComponent, MovementState, MovementStateComponent,
    MovementSystem, MovementType, RemoteMovementPresentationComponent,
} from "nova_ecs/plugins/movement_plugin";
import { MultiplayerData, replicationPolicies } from "nova_ecs/plugins/multiplayer_plugin";
import { Time, TimeResource, wallClockNow } from "nova_ecs/plugins/time_plugin";
import { Provide } from "nova_ecs/provide";
import { Resource } from "nova_ecs/resource";
import { System } from "nova_ecs/system";
import { assert, assertNever } from "../common/assert";
import {
    AURORAN_GOVT, CONQUEST_AURORA_SYSTEM, CONQUEST_CORRIDOR_LINKS,
    CONQUEST_FRONTIER_SYSTEM, CONQUEST_SOL_SYSTEM, CONQUEST_SYSTEM_POSITIONS,
    ConquestBotBrainComponent, ConquestBotComponent, ConquestBotTransferQueueResource,
    enqueueConquestBotTransfer, conquestLinksFor, getOrCreateConquestBotBrain,
    isArenaMode, isConquestPocketSystem, isFfaMegaMode, playerConquestFaction,
} from "./conquest_config";
import { ConquestMatchControllerResource } from "./conquest_match";
import { ControlStateEvent } from "./control_state_event";
import { AppliedDamageEvent, DisabledComponent } from "./damage_events";
import { DestructionStartedComponent } from "./destruction_state";
import { canJump, effectiveFuelCapacity, isVellosHullId, spendJumpFuel } from "./fuel";
import { GameDataResource } from "./game_data_resource";
import { ArmorComponent, ShieldComponent } from "./health_plugin";
import { LandingStateComponent } from "./landing_state";
import { NpcAIComponent, NpcDepartureComponent } from "./npc_components";
import { PlatformResource } from "./platform_plugin";
import { PlayerShipSelector } from "./player_ship_plugin";
import { advanceGameDate, PlayerState, PlayerStateComponent, setCargoCapacity } from "./player_state";
import { computeFleetCargoCapacitySync, trimExcessNonMissionCargo } from "./escort_terms";
import { OutfitsStateComponent } from "./outfit_plugin";
import { isFfaMegaRealmMode, RealmModeResource } from "./realm";
import { ControlPlayerShip, ControlStateResource } from "./ship_controller_plugin";
import { ShipComponent, ShipDataComponent, ShipPhysicsComponent } from "./ship_plugin";
import { SoundEvent } from "./sound_event";
import { SystemIdResource } from "./system_id_resource";
import { areSystemsSameOrVariants, variantIndexForCatalog, type SystemLookup } from "./system_variants";
import { resolveWingJumpTarget } from "./wing";
export { areSystemsSameOrVariants, type SystemLookup };

export type StorylineNpcDepartureRecorder = (
    gameData: GameDataInterface | undefined,
    entity: Entity,
    uuid: string,
    from: string,
    to: string,
    departurePosition: [number, number],
) => boolean;

export const StorylineNpcDepartureRecorderResource =
    new Resource<StorylineNpcDepartureRecorder>('StorylineNpcDepartureRecorderResource');

export const JUMP_SPOOL_MS = 1_200;
export const FAST_JUMP_SPOOL_MS = 350;
export const JUMP_MIN_SPOOL_AFTER_TURN_MS = 450;
export const JUMP_BRAKE_MS = 800;
export const PLAYER_JUMP_BRAKE_TIMEOUT_MS = 25_000;
export const JUMP_BRAKE_SPEED_THRESHOLD = 0.08;
export const JUMP_DEPARTURE_MS = 3_200;
export const FAST_JUMP_DEPARTURE_MS = 2_100;
export const JUMP_MIN_DEPARTURE_MS = 2_200;
export const FAST_JUMP_MIN_DEPARTURE_MS = 1_450;
export const JUMP_BAM_MS = JUMP_DEPARTURE_MS;
export const JUMP_ARRIVAL_MS = 900;
export const FAST_JUMP_ARRIVAL_MS = 450;
export const JUMP_ARRIVAL_RADIUS = 1_400;
export const JUMP_DEPARTURE_SPEED_MULTIPLIER = 3.5;
export const JUMP_DEPARTURE_PEAK_SPEED_MULTIPLIER = 100;
export const JUMP_ARRIVAL_SPEED_MULTIPLIER = 3;
export const JUMP_ARRIVAL_END_SPEED_MULTIPLIER = 1.0;
export const JUMP_MIN_DISTANCE = 1_000;
export const CONQUEST_JUMP_MIN_DISTANCE = 350;
/** Retail STR# 2002 string 41: distance refusal */
export const TOO_CLOSE_TO_CENTER_MESSAGE =
    "Can't initiate hyperspace jump - not yet far enough away from system center.";
/** Retail STR# 2002 string 28: destination refusal */
export const NO_DESTINATION_MESSAGE =
    "You have to select a destination before you can start a hyperspace jump.";
export const MEGA_JUMP_DISABLED_MESSAGE =
    "Hyperdrive locked in FFA Mega-System — explore planets & belts around the star!";
// Ships leave the radar/system view before vanishing.
export const SYSTEM_DEPARTURE_RADIUS = 7_000;
export const NPC_JUMP_TIMEOUT_MS = 30_000;
// Retail snd 130 is "Warp out": the bang as the arrival flash collapses.
export const JUMP_ARRIVAL_SOUND_ID = 'nova:130';

export function usesFastDriftJump(
    physics?: Pick<MovementPhysics, 'movementType'>,
    shipId?: string,
): boolean {
    return physics?.movementType === MovementType.INERTIALESS || isVellosHullId(shipId);
}

export interface InitiateJump { to: string /* system uuid */; }
export const InitiateJumpEvent = new EcsEvent<InitiateJump>('InitiateJumpEvent');

export type JumpRefusalReason = 'fuel' | 'distance' | 'destination' | 'invalid-hop' | 'damage' | 'mega_disabled';
/** Raised when a jump the pilot asked for cannot happen. */
export interface JumpRefusal { reason: JumpRefusalReason; }
export const JumpRefusedEvent = new EcsEvent<JumpRefusal>('JumpRefusedEvent');

const JumpRouteCodec = t.type({ route: t.array(t.string) });
export type JumpRoute = t.TypeOf<typeof JumpRouteCodec>;
export const JumpRouteComponent = new Component<JumpRoute>('JumpRouteComponent');
replicationPolicies.register(JumpRouteComponent, { codec: JumpRouteCodec, authority: 'owning-client' });
const JumpRouteProvider = Provide({
    name: 'JumpRouteProvider',
    args: [PlayerShipSelector] as const,
    provided: JumpRouteComponent,
    factory: () => ({ route: [] }),
});

const JumpStateBase = t.intersection([
    t.type({
        from: t.string, to: t.string, phaseStartedAt: t.number,
        transitionAt: t.number, requiresAdjacency: t.boolean,
    }),
    t.partial({ createdAt: t.number, fastJump: t.boolean }),
]);

const BrakingJumpStateCodec = t.intersection([
    JumpStateBase,
    t.type({ phase: t.literal('braking') }),
    t.partial({ spoolSoundStarted: t.boolean, stoppedAt: t.number }),
]);
const SpoolingJumpStateCodec = t.intersection([JumpStateBase, t.type({ phase: t.literal('spooling') })]);
const DepartingJumpStateCodec = t.intersection([JumpStateBase, t.type({ phase: t.literal('departing') })]);
const ArrivingJumpStateCodec = t.intersection([
    JumpStateBase,
    t.type({ phase: t.literal('arriving'), arrivalSoundPending: t.boolean }),
]);

const JumpStateCodec = t.union([
    BrakingJumpStateCodec, SpoolingJumpStateCodec, DepartingJumpStateCodec, ArrivingJumpStateCodec,
]);

export type BrakingJumpState = t.TypeOf<typeof BrakingJumpStateCodec>;
export type SpoolingJumpState = t.TypeOf<typeof SpoolingJumpStateCodec>;
export type DepartingJumpState = t.TypeOf<typeof DepartingJumpStateCodec>;
export type ArrivingJumpState = t.TypeOf<typeof ArrivingJumpStateCodec>;
export type JumpState = t.TypeOf<typeof JumpStateCodec>;

export const JumpStateComponent = new Component<JumpState>('JumpStateComponent');
replicationPolicies.register(JumpStateComponent, { codec: JumpStateCodec, authority: 'owning-client' });

interface JumpDamageWatchState {
    jumpKey: string;
    lastObservedHp: number;
}
const jumpDamageWatchByEntity = new WeakMap<Entity, JumpDamageWatchState>();

/** Consumes the pending arrival bang once at the end of the arrival flash. */
export function takeArrivalSound(state: Pick<ArrivingJumpState, 'arrivalSoundPending'>): string | undefined {
    if (!state.arrivalSoundPending) return undefined;
    state.arrivalSoundPending = false;
    return JUMP_ARRIVAL_SOUND_ID;
}

export type JumpTransition = 'none' | 'begin-spooling' | 'begin-departure' | 'transfer' | 'finish-arrival';

export function pendingJumpTransition(state: Pick<JumpState, 'phase' | 'transitionAt'>, now: number): JumpTransition {
    if (now < state.transitionAt) return 'none';
    switch (state.phase) {
        case 'braking': return 'begin-spooling';
        case 'spooling': return 'begin-departure';
        case 'departing': return 'transfer';
        case 'arriving': return 'finish-arrival';
        default: return assertNever(state.phase, 'Unknown jump phase');
    }
}

export interface FinishJump { entity: Entity; uuid: string; from: string; to: string; }
export const FinishJumpEvent = new EcsEvent<FinishJump>('FinishJumpEvent');

export interface JumpArrivalGeometry { position: Position; velocity: Vector; rotation: Angle; }

/**
 * Enter on the side facing the source and travel toward the destination
 * system's center. Preserves lateral offset when `departurePosition` is given.
 */
export function calculateJumpArrival(
    source: readonly [number, number],
    destination: readonly [number, number],
    radius = JUMP_ARRIVAL_RADIUS,
    speed = 80,
    departurePosition?: { x: number; y: number } | readonly [number, number],
): JumpArrivalGeometry {
    const delta = new Vector(destination[0] - source[0], destination[1] - source[1]);
    const direction = delta.lengthSquared > 0 ? delta.normalize() : new Vector(0, -1);
    const safeRadius = Math.max(0, radius);
    let offset = direction.scale(-safeRadius);
    if (departurePosition && safeRadius > 0) {
        const [depX, depY] = 'x' in departurePosition
            ? [departurePosition.x, departurePosition.y] : departurePosition;
        const perp = new Vector(-direction.y, direction.x);
        const maxLateral = safeRadius * 0.85;
        const lateral = Math.max(-maxLateral, Math.min(maxLateral, depX * perp.x + depY * perp.y));
        const longitudinal = -Math.sqrt(Math.max(0, safeRadius * safeRadius - lateral * lateral));
        offset = direction.scale(longitudinal).add(perp.scale(lateral));
    }
    return {
        position: new Position(offset.x, offset.y),
        velocity: direction.scale(Math.max(0, speed)),
        rotation: direction.angle,
    };
}

function sameSystemOrVariant(a: string, b: string, systems?: SystemLookup): boolean {
    if (a === b || a.replace(/^.*:/, '') === b.replace(/^.*:/, '')) return true;
    return Boolean(systems && areSystemsSameOrVariants(a, b, systems));
}

export function isValidNextHop(
    currentSystem: Pick<SystemData, 'id' | 'links'> | undefined,
    nextSystem: string | undefined,
    systems?: SystemLookup,
    conquestMode = false,
): nextSystem is string {
    if (!currentSystem?.links || !nextSystem) return false;
    if (conquestMode && currentSystem.id
        && isConquestPocketSystem(currentSystem.id)
        && conquestLinksFor(currentSystem.id).includes(nextSystem)) {
        return true;
    }
    return currentSystem.links.some(link => sameSystemOrVariant(String(link), nextSystem, systems));
}

export function consumeCompletedHop(
    route: readonly string[], completedDestination: string, systems?: SystemLookup,
): string[] {
    return route[0] && sameSystemOrVariant(route[0], completedDestination, systems)
        ? route.slice(1) : [...route];
}

export function isCurrentRouteHop(
    route: readonly string[], destination: string, systems?: SystemLookup,
): boolean {
    return Boolean(route[0] && destination && sameSystemOrVariant(route[0], destination, systems));
}

export function routeChangeCancelsJump(
    state: Pick<JumpState, 'phase' | 'requiresAdjacency' | 'to'>,
    route: readonly string[],
    systems?: SystemLookup,
): boolean {
    return state.phase !== 'arriving' && state.requiresAdjacency && !isCurrentRouteHop(route, state.to, systems);
}

export function restartJumpArrival(entity: Entity, now = wallClockNow()): void {
    const state = entity.components.get(JumpStateComponent);
    if (!state || state.phase !== 'arriving') return;
    const arrivalDuration = state.fastJump ? FAST_JUMP_ARRIVAL_MS : JUMP_ARRIVAL_MS;
    state.phaseStartedAt = now;
    state.transitionAt = now + arrivalDuration;
    entity.components.delete(RemoteMovementPresentationComponent);
}

export function jumpFlightSpeed(
    phase: JumpState['phase'],
    elapsedMs: number,
    maxVelocity: number,
    fastJump = false,
): number {
    const safeMax = Math.max(0, maxVelocity);
    switch (phase) {
        case 'braking': return 0;
        case 'spooling': {
            const spoolMs = fastJump ? FAST_JUMP_SPOOL_MS : JUMP_SPOOL_MS;
            const p = Math.max(0, Math.min(1, elapsedMs / spoolMs));
            return safeMax * JUMP_DEPARTURE_SPEED_MULTIPLIER * p * p * p;
        }
        case 'departing': {
            const depMs = fastJump ? FAST_JUMP_DEPARTURE_MS : JUMP_DEPARTURE_MS;
            const p = Math.max(0, Math.min(1, elapsedMs / depMs));
            return safeMax * (JUMP_DEPARTURE_SPEED_MULTIPLIER
                + (JUMP_DEPARTURE_PEAK_SPEED_MULTIPLIER - JUMP_DEPARTURE_SPEED_MULTIPLIER) * Math.pow(p, 1.8));
        }
        case 'arriving': {
            // Smoothly bleed the arrival boost down to an ordinary controllable speed.
            const arrivalMs = fastJump ? FAST_JUMP_ARRIVAL_MS : JUMP_ARRIVAL_MS;
            const p = Math.max(0, Math.min(1, elapsedMs / arrivalMs));
            const eased = p * p * (3 - 2 * p);
            return safeMax * (JUMP_ARRIVAL_SPEED_MULTIPLIER
                + (JUMP_ARRIVAL_END_SPEED_MULTIPLIER - JUMP_ARRIVAL_SPEED_MULTIPLIER) * eased);
        }
        default: return assertNever(phase, 'Unknown jump phase');
    }
}

export function applyJumpFlightMovement(movement: MovementState, direction: Vector, speed: number,
    deltaSeconds: number, showThrust: boolean, snapRotation: boolean): void {
    const alignment = snapRotation ? 1 : Math.max(0, Math.min(1, movement.rotation.getUnitVector().dot(direction)));
    const appliedSpeed = Math.max(0, speed) * alignment;
    const velocity = direction.scale(appliedSpeed);
    // MovementSystem already integrated at normal capped velocity; correct it to jump-flight velocity.
    movement.position = movement.position.addScaledInPlace(
        velocity.subtract(movement.velocity), Math.max(0, deltaSeconds)) as Position;
    movement.velocity = velocity;
    if (snapRotation) movement.rotation = direction.angle;
    movement.turning = 0;
    movement.turnBack = false;
    movement.turnTo = direction.angle;
    movement.accelerating = showThrust ? 1 : 0;
    movement.targetSpeed = appliedSpeed;
}

/**
 * Bleeds jump-arrival velocity down cleanly while letting the player immediately
 * reorient their ship (zero rotation lock on arrival). Inertialess ships carve
 * directly along their new heading as they turn out of hyperspace.
 */
function applyControllableArrivalMovement(
    movement: MovementState,
    entryDirection: Vector,
    arrivalSpeed: number,
    deltaSeconds: number,
    movementType?: MovementType,
): void {
    const clampedSpeed = Math.max(0, arrivalSpeed);
    const travelDir = movementType === MovementType.INERTIALESS
        ? movement.rotation.getUnitVector()
        : entryDirection;
    const targetSpeed = movementType === MovementType.INERTIALESS && movement.accelerating < 0
        ? Math.min(clampedSpeed, movement.velocity.length * 0.85)
        : clampedSpeed;
    const velocity = travelDir.scale(targetSpeed);
    movement.position = movement.position.addScaledInPlace(
        velocity.subtract(movement.velocity), Math.max(0, deltaSeconds)) as Position;
    movement.velocity = velocity;
    movement.targetSpeed = targetSpeed;
}

function wrappedAxisDistance(a: number, b: number): number {
    const direct = Math.abs(a - b);
    return Math.min(direct, BOUNDARY * 2 - direct);
}

export function distanceFromSystemOrigin(position: Position): number {
    return Math.hypot(wrappedAxisDistance(position.x, 0), wrappedAxisDistance(position.y, 0));
}

export function applyJumpBrakingControls(movement: MovementState, maxVelocity: number,
    targetDirection?: Vector, movementType: MovementType = MovementType.INERTIAL): void {
    // Inertialess ships bleed speed directly instead of spinning 180° to retro-thrust.
    if (movementType === MovementType.INERTIALESS) {
        movement.accelerating = -1;
        movement.targetSpeed = 0;
        movement.velocity = new Vector(0, 0);
        movement.turning = 0;
        movement.turnBack = false;
        movement.turnTo = targetDirection ? targetDirection.angle : null;
        return;
    }
    const brakeSpeed = Math.max(0, maxVelocity) * JUMP_BRAKE_SPEED_THRESHOLD;
    if (movement.velocity.length <= brakeSpeed) {
        movement.accelerating = 0;
        if (movement.velocity.lengthSquared > 0) movement.velocity = new Vector(0, 0);
        if (movement.targetSpeed !== undefined) movement.targetSpeed = 0;
        movement.turning = 0;
        movement.turnBack = false;
        movement.turnTo = targetDirection ? targetDirection.angle : null;
        return;
    }
    movement.turning = 0;
    movement.turnTo = null;
    movement.turnBack = true;
    const reverse = movement.velocity.normalize(-1);
    movement.accelerating = Math.max(0, movement.rotation.getUnitVector().dot(reverse));
}

/** Mutates a JumpState (plain object or Immer draft) cleanly into another union variant. */
function setJumpPhase(state: JumpState, next: JumpState): void {
    const record = state as Record<string, unknown>;
    delete record.stoppedAt;
    delete record.spoolSoundStarted;
    delete record.arrivalSoundPending;
    Object.assign(record, next);
}

function baseJumpFields(state: JumpState, phaseStartedAt: number, transitionAt: number) {
    return {
        from: state.from, to: state.to, phaseStartedAt, transitionAt,
        requiresAdjacency: state.requiresAdjacency,
        ...(state.createdAt !== undefined ? { createdAt: state.createdAt } : {}),
        ...(state.fastJump !== undefined ? { fastJump: state.fastJump } : {}),
    };
}

export function advanceJumpFlight(
    state: JumpState,
    movement: MovementState,
    physics: Pick<MovementPhysics, 'maxVelocity'> & Partial<Pick<MovementPhysics, 'movementType'>>,
    time: Pick<Time, 'time' | 'delta_s'>,
    direction: Vector,
    onBeginDeparture?: () => void,
    onBeginSpooling?: () => void,
    allowArrivalControl = false,
): JumpTransition {
    const fastJump = Boolean(state.fastJump);
    switch (state.phase) {
        case 'braking': {
            const stopped = movement.velocity.length <= Math.max(0, physics.maxVelocity) * JUMP_BRAKE_SPEED_THRESHOLD;
            if (stopped && state.stoppedAt === undefined) state.stoppedAt = time.time;
            const timedOut = pendingJumpTransition(state, time.time) === 'begin-spooling';
            if ((stopped || timedOut) && onBeginSpooling && !state.spoolSoundStarted) {
                state.spoolSoundStarted = true;
                onBeginSpooling();
            }
            const aligned = movement.rotation.getUnitVector().dot(direction) >= 0.975;
            if (!((stopped && (aligned || !state.requiresAdjacency)) || timedOut)) return 'none';
            const turnElapsedMs = state.requiresAdjacency && state.stoppedAt !== undefined
                ? Math.max(0, time.time - state.stoppedAt) : 0;
            const remainingSpoolMs = turnElapsedMs > 0
                ? Math.max(JUMP_MIN_SPOOL_AFTER_TURN_MS, JUMP_SPOOL_MS - turnElapsedMs) : JUMP_SPOOL_MS;
            setJumpPhase(state, { ...baseJumpFields(state, time.time, time.time + remainingSpoolMs), phase: 'spooling' });
            applyJumpFlightMovement(movement, direction, 0, time.delta_s, false, true);
            return 'none';
        }
        case 'spooling': {
            if (pendingJumpTransition(state, time.time) === 'begin-departure') {
                const depMs = fastJump ? FAST_JUMP_DEPARTURE_MS : JUMP_BAM_MS;
                setJumpPhase(state, { ...baseJumpFields(state, time.time, time.time + depMs), phase: 'departing' });
                onBeginDeparture?.();
            }
            const activePhase = (state as JumpState).phase;
            const baseSpeed = jumpFlightSpeed(
                activePhase,
                time.time - state.phaseStartedAt,
                physics.maxVelocity,
                fastJump,
            );
            // Fast-jumping / hyperspace-drifting ships keep their forward speed into the jump
            // instead of slamming to a halt before accelerating into hyperspace.
            const appliedSpeed = fastJump && activePhase === 'spooling'
                ? Math.max(baseSpeed, Math.max(0, movement.velocity.dot(direction)))
                : baseSpeed;
            applyJumpFlightMovement(
                movement, direction, appliedSpeed,
                time.delta_s, activePhase === 'departing' || fastJump, true);
            return 'none';
        }
        case 'departing':
            applyJumpFlightMovement(
                movement, direction,
                jumpFlightSpeed('departing', time.time - state.phaseStartedAt, physics.maxVelocity, fastJump),
                time.delta_s, true, true);
            return pendingJumpTransition(state, time.time);
        case 'arriving': {
            const arrivalSpeed = jumpFlightSpeed(
                'arriving',
                time.time - state.phaseStartedAt,
                physics.maxVelocity,
                fastJump,
            );
            if (allowArrivalControl) {
                applyControllableArrivalMovement(
                    movement, direction, arrivalSpeed, time.delta_s, physics.movementType);
            } else {
                applyJumpFlightMovement(
                    movement, direction, arrivalSpeed, time.delta_s, false, true);
            }
            return pendingJumpTransition(state, time.time);
        }
        default:
            return assertNever(state, 'Unknown jump phase');
    }
}

export function cancelJumpFlight(entity: Entity, movement: MovementState, physics?: MovementPhysics): void {
    entity.components.delete(JumpStateComponent);
    entity.components.delete(RemoteMovementPresentationComponent);
    entity.components.delete(NpcDepartureComponent);
    jumpDamageWatchByEntity.delete(entity);
    movement.accelerating = 0;
    movement.turning = 0;
    movement.turnBack = false;
    movement.turnTo = null;
    const phys = physics ?? entity.components.get(MovementPhysicsComponent);
    if (phys && phys.maxVelocity > 0 && movement.velocity.length > phys.maxVelocity) {
        movement.velocity = movement.velocity.normalize().scale(phys.maxVelocity);
    }
    if (movement.targetSpeed !== undefined) {
        movement.targetSpeed = phys && phys.maxVelocity > 0
            ? Math.min(movement.targetSpeed, phys.maxVelocity, movement.velocity.length)
            : Math.min(movement.targetSpeed, movement.velocity.length);
    }
}

function resolveJumpSystemCoords(
    fromId: string, toId: string,
    systems: { getCached?: (id: string) => SystemData | undefined; get?: (id: string) => Promise<SystemData> },
    useConquestCoords: boolean,
) {
    const source = systems.getCached?.(fromId);
    const destination = systems.getCached?.(toId);
    if (!source) void systems.get?.(fromId);
    if (!destination) void systems.get?.(toId);
    if (!source || !destination) return { source, destination, coords: undefined };
    const sourcePos = (useConquestCoords && CONQUEST_SYSTEM_POSITIONS[fromId]) || source.position;
    const destPos = (useConquestCoords && CONQUEST_SYSTEM_POSITIONS[toId]) || destination.position;
    return {
        source, destination,
        coords: { sourcePos, destPos, delta: new Vector(destPos[0] - sourcePos[0], destPos[1] - sourcePos[1]) },
    };
}

/**
 * Picks a valid single-hop Conquest corridor destination when a pilot presses
 * Jump (`J`) without an explicit route plotted:
 * - From Sol (`nova:130`) or Aurora (`nova:315`) -> Frontier (`nova:129`)
 * - From Frontier (`nova:129`) -> rival faction's home system
 * - Fallback: first connected corridor link in `CONQUEST_CORRIDOR_LINKS`
 */
export function conquestQuickJumpDestination(
    systemId: string,
    playerState?: Pick<PlayerState, 'conquestFaction' | 'shipId' | 'lastLandedPlanet' | 'lastLandedSystem'>,
    shipId?: string,
): string | undefined {
    if (systemId === CONQUEST_SOL_SYSTEM || systemId === CONQUEST_AURORA_SYSTEM) {
        return CONQUEST_FRONTIER_SYSTEM;
    }
    if (systemId === CONQUEST_FRONTIER_SYSTEM) {
        const factionGovt = playerConquestFaction(playerState, shipId);
        return factionGovt === AURORAN_GOVT
            ? CONQUEST_SOL_SYSTEM
            : CONQUEST_AURORA_SYSTEM;
    }
    return CONQUEST_CORRIDOR_LINKS[systemId]?.[0];
}

function tryInitiatePlayerJump(params: {
    emit: (event: EcsEvent<any>, data: any, targets?: string[]) => void;
    uuid: string;
    systemId: string;
    jumpRoute: JumpRoute;
    gameData: GameDataInterface;
    entity: Entity;
    time: Pick<Time, 'time'>;
    playerState?: PlayerState;
    shipData?: { id?: string; fuelCapacity?: number };
    movement?: MovementState;
    physics?: Pick<MovementPhysics, 'movementType'>;
    entities: ReadonlyMap<string, Entity>;
    realmMode?: import('./realm').RealmGameMode;
    emitRefusalOnFailure: boolean;
}): boolean {
    const {
        emit, uuid, systemId, jumpRoute, gameData, entity, time,
        playerState, shipData, movement, physics, entities, realmMode,
        emitRefusalOnFailure,
    } = params;
    const refuse = (reason: JumpRefusalReason) => {
        if (!emitRefusalOnFailure) return;
        emit(JumpRefusedEvent, { reason });
        emit(SoundEvent, { id: 'nova:153' });
    };

    if (isFfaMegaMode(playerState) || isFfaMegaRealmMode(realmMode)) {
        jumpRoute.route = [];
        refuse('mega_disabled');
        return false;
    }
    if (
        entity.components.get(DisabledComponent) === true
        || entity.components.has(LandingStateComponent)
        || entity.components.has(DestructionStartedComponent)
    ) {
        return false;
    }

    const conquest = isArenaMode(playerState);
    const shipId = shipData?.id ?? entity.components.get(ShipComponent)?.id;
    let nextSystem = jumpRoute.route[0];
    if (!nextSystem && conquest) {
        const quickTarget = conquestQuickJumpDestination(systemId, playerState, shipId);
        if (quickTarget) {
            nextSystem = quickTarget;
            jumpRoute.route = [quickTarget];
        }
    }
    if (!nextSystem) { refuse('destination'); return false; }
    // A hull with no tank at all is not fuel limited.
    if (playerState
        && effectiveFuelCapacity(shipData, entity.components.get(ShipPhysicsComponent), shipId) > 0
        && !canJump(playerState.fuel ?? 0)) {
        refuse('fuel'); return false;
    }
    const minJumpDist = conquest ? CONQUEST_JUMP_MIN_DISTANCE : JUMP_MIN_DISTANCE;
    if (movement && distanceFromSystemOrigin(movement.position) < minJumpDist) {
        refuse('distance'); return false;
    }
    const currentSystem = gameData.data.System.getCached(systemId);
    if (!currentSystem) {
        void gameData.data.System.get(systemId);
        refuse('destination');
        return false;
    }
    // Never arrive in a hidden storyline clone; prefer a wingmate's active variant.
    const visibleTarget = resolveWingJumpTarget(
        nextSystem, currentSystem.links, playerState, entities, gameData.data.System,
        peer => peer.components.get(JumpStateComponent)?.to);
    if (visibleTarget !== nextSystem) {
        jumpRoute.route = [visibleTarget, ...jumpRoute.route.slice(1)];
        nextSystem = visibleTarget;
    }
    if (!isValidNextHop(currentSystem, nextSystem, gameData.data.System, conquest)) {
        console.warn(`[JUMP REFUSED] Not a valid next hop. Current system: ${systemId} (${currentSystem.name ?? 'unknown'}), links: [${currentSystem.links.join(', ')}], nextSystem: ${nextSystem}`);
        jumpRoute.route = [];
        refuse('invalid-hop');
        return false;
    }
    const fastJump = usesFastDriftJump(physics, shipId);
    const initialState: JumpState = fastJump
        ? createFastSpoolingJumpState(systemId, nextSystem, time.time, true)
        : createBrakingJumpState(systemId, nextSystem, time.time, true, PLAYER_JUMP_BRAKE_TIMEOUT_MS);
    entity.components.set(JumpStateComponent, initialState);
    entity.components.delete(RemoteMovementPresentationComponent);
    const soundTable = (gameData.data as { Sound?: { get?: (id: string) => Promise<unknown> } }).Sound;
    void soundTable?.get?.('nova:128')?.catch?.(() => {});
    void soundTable?.get?.('nova:130')?.catch?.(() => {});
    if (fastJump) {
        emit(SoundEvent, { id: 'nova:128' });
    }
    emit(InitiateJumpEvent, { to: nextSystem }, [uuid]);
    return true;
}

const PlayerJumpControl = new System({
    name: 'PlayerJumpControl',
    events: [ControlStateEvent],
    args: [
        ControlStateEvent, Emit, UUID, SystemIdResource, JumpRouteComponent,
        Optional(JumpStateComponent), Optional(ArmorComponent), GameDataResource,
        GetEntity, TimeResource, Optional(PlayerStateComponent), Optional(ShipDataComponent),
        PlayerShipSelector, Optional(MovementStateComponent), Optional(MovementPhysicsComponent),
        Entities, Optional(RealmModeResource),
    ] as const,
    step(controlState, emit, uuid, systemId, jumpRoute, jumpState, armor,
        gameData, entity, time, playerState, shipData, _playerShip, movement, physics, entities, realmMode) {
        if (controlState.get('hyperjump') !== 'start' || (armor && armor.current <= 0)) return;
        if (jumpState) {
            if (jumpState.phase === 'braking') {
                if (movement) cancelJumpFlight(entity, movement, physics);
                else entity.components.delete(JumpStateComponent);
                emit(SoundEvent, { id: 'nova:128', stop: true });
            }
            return;
        }
        tryInitiatePlayerJump({
            emit,
            uuid,
            systemId,
            jumpRoute,
            gameData,
            entity,
            time,
            playerState,
            shipData,
            movement,
            physics,
            entities,
            realmMode,
            emitRefusalOnFailure: true,
        });
    },
});

export function createBrakingJumpState(
    from: string,
    to: string,
    now: number,
    requiresAdjacency = false,
    brakeMs = JUMP_BRAKE_MS,
): BrakingJumpState {
    return {
        from,
        to,
        phase: 'braking',
        phaseStartedAt: now,
        transitionAt: now + brakeMs,
        requiresAdjacency,
        createdAt: now,
    };
}

export function createFastSpoolingJumpState(
    from: string,
    to: string,
    now: number,
    requiresAdjacency = false,
    spoolMs = FAST_JUMP_SPOOL_MS,
): SpoolingJumpState {
    return {
        from,
        to,
        phase: 'spooling',
        phaseStartedAt: now,
        transitionAt: now + spoolMs,
        requiresAdjacency,
        createdAt: now,
        fastJump: true,
    };
}

const InitiateJumpSystem = new System({
    name: 'InitiateJumpSystem',
    events: [InitiateJumpEvent],
    args: [
        InitiateJumpEvent, ShipComponent, Optional(JumpStateComponent),
        Optional(ArmorComponent), SystemIdResource, TimeResource, GetEntity,
        Optional(RealmModeResource), Optional(PlayerStateComponent),
    ] as const,
    step({ to }, _ship, jumpState, armor, from, time, entity, realmMode, playerState) {
        if (
            isFfaMegaRealmMode(realmMode)
            || isFfaMegaMode(playerState)
            || jumpState
            || to === from
            || entity.components.get(DisabledComponent) === true
            || entity.components.has(LandingStateComponent)
            || entity.components.has(DestructionStartedComponent)
            || (armor && armor.current <= 0)
        ) {
            return;
        }
        entity.components.set(JumpStateComponent, createBrakingJumpState(from, to, time.time));
        entity.components.delete(RemoteMovementPresentationComponent);
    },
});

const JumpBrakeControlSystem = new System({
    name: 'JumpBrakeControlSystem',
    after: [ControlPlayerShip],
    before: [MovementSystem],
    args: [
        JumpStateComponent, MovementStateComponent, MovementPhysicsComponent,
        Optional(GameDataResource), Optional(PlayerStateComponent), Optional(ConquestBotComponent),
    ] as const,
    step(state, movement, physics, gameData, playerState, conquestBot) {
        if (state.phase !== 'braking') return;
        let direction: Vector | undefined;
        if (gameData) {
            const { coords } = resolveJumpSystemCoords(
                state.from, state.to, gameData.data.System, isArenaMode(playerState) || Boolean(conquestBot));
            if (coords && coords.delta.lengthSquared > 0) direction = coords.delta.normalize();
        }
        applyJumpBrakingControls(movement, physics.maxVelocity, direction, physics.movementType);
    },
});

export const JumpLifecycleSystem = new System({
    name: 'JumpLifecycleSystem',
    after: [ControlPlayerShip, MovementSystem],
    args: [
        JumpStateComponent, MovementStateComponent, MovementPhysicsComponent, JumpRouteComponent,
        TimeResource, GameDataResource, Entities, GetEntity, UUID, Emit,
        Optional(PlayerStateComponent), Optional(ArmorComponent), PlayerShipSelector,
        Optional(ControlStateResource), Optional(ShipDataComponent), Optional(RealmModeResource),
        Optional(SystemIdResource), Optional(PlatformResource),
    ] as const,
    step(state, movement, physics, route, time, gameData, entities, entity, uuid, emit,
        playerState, armor, _playerShip, controlState, shipData, realmMode, currentSystemId,
        platform) {
        if (
            (armor && armor.current <= 0)
            || entity.components.get(DisabledComponent) === true
            || entity.components.has(DestructionStartedComponent)
        ) {
            cancelJumpFlight(entity, movement, physics);
            emit(SoundEvent, { id: 'nova:128', stop: true });
            return;
        }
        // Client-side damage detection from server-replicated health deltas
        // (mirrors planet_plugin LandingStateComponent cancellation, since
        // AppliedDamageEvent is server-only for replicated ships).
        const shield = entity.components.get(ShieldComponent);
        if (platform === 'browser' && state.phase !== 'arriving' && (shield || armor)) {
            const currentHp = (shield?.current ?? 0) + (armor?.current ?? 0);
            const jumpKey = `${state.from}->${state.to}:${state.createdAt ?? state.phaseStartedAt}`;
            const watch = jumpDamageWatchByEntity.get(entity);
            if (watch && watch.jumpKey === jumpKey && currentHp < watch.lastObservedHp - 0.01) {
                cancelJumpFlight(entity, movement, physics);
                emit(JumpRefusedEvent, { reason: 'damage' as const });
                emit(SoundEvent, { id: 'nova:128', stop: true });
                emit(SoundEvent, { id: 'nova:130', stop: true });
                emit(SoundEvent, { id: 'nova:153' });
                return;
            }
            jumpDamageWatchByEntity.set(entity, { jumpKey, lastObservedHp: currentHp });
        } else if (state.phase === 'arriving') {
            jumpDamageWatchByEntity.delete(entity);
        }
        const conquest = isArenaMode(playerState);
        const { source, destination, coords } = resolveJumpSystemCoords(
            state.from, state.to, gameData.data.System, conquest);
        if (routeChangeCancelsJump(state, route.route, gameData.data.System)) {
            // An explicit route change before departure cancels the old jump without clearing the new route.
            cancelJumpFlight(entity, movement, physics);
            emit(SoundEvent, { id: 'nova:128', stop: true });
            return;
        }
        if (source && state.requiresAdjacency && !isValidNextHop(source, state.to, gameData.data.System, conquest)) {
            cancelJumpFlight(entity, movement, physics);
            route.route = [];
            emit(SoundEvent, { id: 'nova:128', stop: true });
            emit(SoundEvent, { id: 'nova:153' });
            return;
        }
        const onSpooling = () => emit(SoundEvent, { id: 'nova:128' });
        const finishArrivalAndMaybeChain = (arrivingState: ArrivingJumpState) => {
            const arrivalSound = takeArrivalSound(arrivingState);
            if (arrivalSound) emit(SoundEvent, { id: arrivalSound });
            movement.turnTo = null;
            entity.components.delete(JumpStateComponent);
            // Hold-J chain jump: if the pilot is still holding hyperjump with
            // remaining plotted hops, launch directly into the next hop cleanly!
            const activeSystemId = currentSystemId ?? arrivingState.to;
            if (controlState?.get('hyperjump') && route.route.length > 0 && activeSystemId) {
                tryInitiatePlayerJump({
                    emit,
                    uuid,
                    systemId: activeSystemId,
                    jumpRoute: route,
                    gameData,
                    entity,
                    time,
                    playerState,
                    shipData,
                    movement,
                    physics,
                    entities,
                    realmMode,
                    emitRefusalOnFailure: false,
                });
            }
        };

        if (!coords || !source || !destination) {
            if (state.phase === 'departing') return;
            const fallbackTransition = advanceJumpFlight(
                state, movement, physics, time, movement.rotation.getUnitVector(),
                undefined, onSpooling, true);
            if (fallbackTransition === 'finish-arrival' && state.phase === 'arriving') {
                finishArrivalAndMaybeChain(state);
            }
            return;
        }

        const travelDirection = coords.delta.lengthSquared > 0 ? coords.delta.normalize() : new Vector(0, -1);
        const transition = advanceJumpFlight(
            state, movement, physics, time, travelDirection, undefined, onSpooling, true);

        switch (state.phase) {
            case 'braking':
            case 'spooling':
                return;
            case 'departing': {
                const hasLeftSystem = distanceFromSystemOrigin(movement.position) >= SYSTEM_DEPARTURE_RADIUS;
                const elapsed = time.time - state.phaseStartedAt;
                const minDepMs = state.fastJump ? FAST_JUMP_MIN_DEPARTURE_MS : JUMP_MIN_DEPARTURE_MS;
                const maxDepMs = state.fastJump ? FAST_JUMP_DEPARTURE_MS : JUMP_DEPARTURE_MS;
                const canTransfer = (hasLeftSystem && elapsed >= minDepMs)
                    || elapsed >= maxDepMs || transition === 'transfer';
                if (!canTransfer) return;

                route.route = consumeCompletedHop(route.route, state.to, gameData.data.System);
                if (playerState) {
                    const liveTarget = variantIndexForCatalog(gameData.data.System)
                        ?.visibleVariant(state.to, playerState.missionBits);
                    if (liveTarget && liveTarget !== state.to) state.to = liveTarget;
                    if (state.requiresAdjacency) {
                        // Hypergates and mission jumps move the ship without spending fuel.
                        playerState.fuel = spendJumpFuel(playerState.fuel ?? 0);
                    }
                    if (isArenaMode(playerState)) {
                        // Arena gameDate and escort roster are server-authoritative;
                        // never run client-side escort payroll on jump.
                        if (!playerState.combatResources) {
                            playerState.gameDate += 1;
                        }
                    } else {
                        const beforeEscorts = playerState.escorts?.length ?? 0;
                        advanceGameDate(playerState);
                        if ((playerState.escorts?.length ?? 0) !== beforeEscorts) {
                            const hull = shipData ?? gameData.data.Ship.getCached?.(playerState.shipId);
                            if (hull) {
                                const outfits = entity.components.get(OutfitsStateComponent);
                                const outfitEntries = outfits
                                    ? [...outfits.entries()].map(([oid, v]) => [oid, v.count] as const)
                                    : Object.entries(hull.outfits);
                                const computed = computeFleetCargoCapacitySync(
                                    hull,
                                    outfitEntries,
                                    playerState.escorts,
                                    id => gameData.data.Outfit.getCached?.(id),
                                    id => gameData.data.Ship.getCached?.(id),
                                );
                                if (computed.complete) {
                                    setCargoCapacity(playerState, computed.total);
                                    const trimmed = trimExcessNonMissionCargo(playerState.holds, computed.total);
                                    if (trimmed.trimmedTons > 0) {
                                        playerState.holds = trimmed.holds;
                                    }
                                }
                            }
                        }
                    }
                    playerState.currentSystem = state.to;
                    if (!playerState.exploredSystems.includes(state.to)) playerState.exploredSystems.push(state.to);
                }
                const arrival = calculateJumpArrival(
                    coords.sourcePos, coords.destPos, JUMP_ARRIVAL_RADIUS,
                    physics.maxVelocity * JUMP_ARRIVAL_SPEED_MULTIPLIER, movement.position);
                movement.position = new Position(arrival.position.x, arrival.position.y);
                movement.velocity = new Vector(arrival.velocity.x, arrival.velocity.y);
                movement.rotation = new Angle(arrival.rotation.angle);
                movement.turnTo = null;
                movement.accelerating = 0;
                const { from, to } = state;
                const arrivalDuration = state.fastJump ? FAST_JUMP_ARRIVAL_MS : JUMP_ARRIVAL_MS;
                setJumpPhase(state, {
                    ...baseJumpFields(state, time.time, time.time + arrivalDuration),
                    phase: 'arriving', arrivalSoundPending: true,
                });
                entity.components.delete(RemoteMovementPresentationComponent);
                entities.delete(uuid);
                emit(FinishJumpEvent, { entity, uuid, from, to });
                return;
            }
            case 'arriving': {
                if (transition !== 'finish-arrival') return;
                finishArrivalAndMaybeChain(state);
                return;
            }
            default:
                assertNever(state, 'Unknown jump phase');
        }
    },
});

export const NpcJumpLifecycleSystem = new System({
    name: 'NpcJumpLifecycleSystem',
    after: [MovementSystem],
    args: [
        JumpStateComponent, MovementStateComponent, MovementPhysicsComponent, NpcAIComponent,
        MultiplayerData, PlatformResource, Entities, UUID, GetEntity, TimeResource, Optional(GameDataResource),
        Optional(StorylineNpcDepartureRecorderResource),
        Optional(ConquestBotTransferQueueResource),
        Optional(ConquestMatchControllerResource),
        Optional(RealmModeResource),
    ] as const,
    step(state, movement, physics, _npc, multiplayer, platform, entities, uuid, entity, time, gameData, recordDeparture, transferQueue, matchController, realmMode) {
        if (entity.components.has(PlayerShipSelector) || platform !== 'node' || multiplayer.owner !== 'server') return;
        if (
            isFfaMegaRealmMode(realmMode)
            || matchController?.getRuleset() === 'ffa_mega'
            || entity.components.get(DisabledComponent) === true
            || entity.components.has(DestructionStartedComponent)
            || (entity.components.get(ArmorComponent)?.current ?? 1) <= 0
        ) {
            cancelJumpFlight(entity, movement, physics);
            return;
        }
        const fallbackDirection = movement.position.lengthSquared > 0
            ? movement.position.normalize() : movement.rotation.getUnitVector();
        let direction = state.phase === 'arriving' ? movement.rotation.getUnitVector() : fallbackDirection;
        if (state.phase !== 'arriving' && gameData) {
            const { coords } = resolveJumpSystemCoords(
                state.from, state.to, gameData.data.System, entity.components.has(ConquestBotComponent));
            if (coords && coords.delta.lengthSquared > 0) direction = coords.delta.normalize();
        }
        const transition = advanceJumpFlight(state, movement, physics, time, direction);

        switch (state.phase) {
            case 'braking':
            case 'spooling':
                return;
            case 'arriving':
                if (transition === 'finish-arrival') {
                    movement.turnTo = null;
                    entity.components.delete(JumpStateComponent);
                }
                return;
            case 'departing': {
                const timedOut = time.time - (state.createdAt ?? state.phaseStartedAt) >= NPC_JUMP_TIMEOUT_MS;
                if (distanceFromSystemOrigin(movement.position) <= SYSTEM_DEPARTURE_RADIUS && !timedOut) return;
                if (state.from && state.to && state.from !== state.to) {
                    const conquestBot = entity.components.get(ConquestBotComponent);
                    const departurePosition: [number, number] = [movement.position.x, movement.position.y];
                    if (conquestBot) {
                        matchController?.markBotTransferred(
                            conquestBot.botId,
                            state.to,
                            conquestBot.tier,
                            conquestBot.gatheredCredits,
                            time.time,
                        );
                        const brain = entity.components.get(ConquestBotBrainComponent);
                        const arrivalMode = brain?.jumpArrivalMode
                            ?? (conquestBot.mode === 'retreat'
                                ? 'retreat'
                                : conquestBot.mode === 'haul'
                                    ? 'haul'
                                    : conquestBot.mode === 'jump_escape'
                                        ? 'gather'
                                        : 'attack');
                        const transferredState = {
                            ...conquestBot,
                            mode: arrivalMode,
                        };
                        enqueueConquestBotTransfer({
                            from: state.from,
                            to: state.to,
                            departurePosition,
                            matchGeneration: matchController?.getMatchGeneration(),
                            botResetGeneration: matchController?.getBotResetGeneration(),
                            botState: transferredState,
                        }, transferQueue);
                    } else {
                        recordDeparture?.(gameData, entity, uuid, state.from, state.to, departurePosition);
                    }
                }
                entities.delete(uuid);
                return;
            }
            default:
                assertNever(state, 'Unknown jump phase');
        }
    },
});

export const CancelJumpOnDamageSystem = new System({
    name: 'CancelJumpOnDamageSystem',
    events: [AppliedDamageEvent],
    args: [
        AppliedDamageEvent, JumpStateComponent, MovementStateComponent,
        GetEntity, Emit, Optional(MovementPhysicsComponent),
        Optional(ConquestBotComponent), Optional(TimeResource),
    ] as const,
    step(damage, jumpState, movement, entity, emit, physics, conquestBot, time) {
        if (damage.shield + damage.armor <= 0) return;
        switch (jumpState.phase) {
            case 'braking':
            case 'spooling':
            case 'departing':
                cancelJumpFlight(entity, movement, physics);
                if (conquestBot) {
                    getOrCreateConquestBotBrain(entity).jumpRetryAfter = (time?.time ?? 0) + 2_500;
                }
                emit(JumpRefusedEvent, { reason: 'damage' as const });
                if (entity.components.has(PlayerShipSelector)) {
                    emit(SoundEvent, { id: 'nova:128', stop: true });
                    emit(SoundEvent, { id: 'nova:130', stop: true });
                }
                return;
            case 'arriving':
                return;
            default:
                assertNever(jumpState, 'Unknown jump phase');
        }
    },
});

export const JumpPlugin: Plugin = {
    name: 'JumpPlugin',
    build(world) {
        const deltaMaker = world.resources.get(DeltaResource);
        assert(deltaMaker, 'Expected delta maker resource to exist');
        world.addComponent(JumpRouteComponent);
        world.addComponent(JumpStateComponent);
        deltaMaker.addComponent(JumpRouteComponent, { componentType: JumpRouteCodec });
        deltaMaker.addComponent(JumpStateComponent, { componentType: JumpStateCodec });
        world.addSystem(InitiateJumpSystem);
        world.addSystem(PlayerJumpControl);
        world.addSystem(JumpBrakeControlSystem);
        world.addSystem(JumpLifecycleSystem);
        world.addSystem(NpcJumpLifecycleSystem);
        world.addSystem(JumpRouteProvider);
        world.addSystem(CancelJumpOnDamageSystem);
    },
};
