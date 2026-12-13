import * as t from "io-ts";
import { SystemData } from "novadatainterface/SystemData";
import { Emit, Entities, GetEntity, UUID } from "nova_ecs/arg_types";
import { Component } from "nova_ecs/component";
import { Angle } from "nova_ecs/datatypes/angle";
import { BOUNDARY, Position } from "nova_ecs/datatypes/position";
import { Vector } from "nova_ecs/datatypes/vector";
import { Entity } from "nova_ecs/entity";
import { EcsEvent } from "nova_ecs/events";
import { Plugin } from "nova_ecs/plugin";
import { Optional } from "nova_ecs/optional";
import { DeltaResource } from "nova_ecs/plugins/delta_plugin";
import {
    MovementPhysicsComponent,
    MovementPhysics,
    MovementType,
    RemoteMovementPresentationComponent,
    MovementState,
    MovementStateComponent,
    MovementSystem,
} from "nova_ecs/plugins/movement_plugin";
import {
    MultiplayerData,
    replicationPolicies,
} from "nova_ecs/plugins/multiplayer_plugin";
import { Time, TimeResource, wallClockNow } from "nova_ecs/plugins/time_plugin";
import { Provide } from "nova_ecs/provide";
import { System } from "nova_ecs/system";
import { deImmerify } from "../util/deimmerify";
import { ControlStateEvent } from "./control_state_event";
import { GameDataResource } from "./game_data_resource";
import { ArmorComponent } from "./health_plugin";
import { PlayerShipSelector } from "./player_ship_plugin";
import { advanceGameDate, PlayerStateComponent } from "./player_state";
import { canJump, spendJumpFuel } from "./fuel";
import { ShipComponent, ShipDataComponent } from "./ship_plugin";
import { ControlPlayerShip } from "./ship_controller_plugin";
import { SoundEvent } from "./sound_event";
import { SystemIdResource } from "./system_id_resource";
import { NpcAIComponent, NpcDepartureComponent } from "./npc_components";
import { PlatformResource } from "./platform_plugin";
import { AppliedDamageEvent } from "./damage_events";
import { areSystemsSameOrVariants, variantIndexForCatalog, visibleJumpTarget, type SystemLookup } from "./system_variants";
import { resolveWingJumpTarget } from "./wing";
import {
    CONQUEST_POCKET_SYSTEMS,
    CONQUEST_SYSTEM_POSITIONS,
    ConquestBotComponent,
    enqueueConquestBotTransfer,
    isConquestMode,
    isConquestPocketSystem,
    oppositeConquestSystem,
} from './conquest_config';
import { recordStorylineNpcJumpDeparture } from './system_state_tracker';
export { areSystemsSameOrVariants, type SystemLookup };

export const JUMP_SPOOL_MS = 1_200;
export const JUMP_MIN_SPOOL_AFTER_TURN_MS = 450;
export const JUMP_BRAKE_MS = 800;
export const PLAYER_JUMP_BRAKE_TIMEOUT_MS = 25_000;
export const JUMP_BRAKE_SPEED_THRESHOLD = 0.08;
export const JUMP_DEPARTURE_MS = 3_200;
export const JUMP_MIN_DEPARTURE_MS = 2_200;
export const JUMP_BAM_MS = JUMP_DEPARTURE_MS;
export const JUMP_ARRIVAL_MS = 900;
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
// Ships leave the radar/system view before vanishing.
export const SYSTEM_DEPARTURE_RADIUS = 7_000;
export const NPC_JUMP_TIMEOUT_MS = 30_000;
// Retail snd 130 is "Warp out": the bang as the arrival flash collapses.
export const JUMP_ARRIVAL_SOUND_ID = 'nova:130';

/**
 * Consumes the pending arrival bang. It belongs at the end of the arrival
 * flash, and must sound only once even if the phase is evaluated again.
 */
export function takeArrivalSound(
    state: { arrivalSoundPending: boolean },
): string | undefined {
    if (!state.arrivalSoundPending) {
        return undefined;
    }
    state.arrivalSoundPending = false;
    return JUMP_ARRIVAL_SOUND_ID;
}

export interface InitiateJump {
    to: string /* system uuid */,
}
export const InitiateJumpEvent = new EcsEvent<InitiateJump>('InitiateJumpEvent');

/** Raised when a jump the pilot asked for cannot happen. */
export interface JumpRefusal {
    reason: 'fuel' | 'distance' | 'destination' | string;
}
export const JumpRefusedEvent =
    new EcsEvent<JumpRefusal>('JumpRefusedEvent');

const JumpRouteCodec = t.type({ route: t.array(t.string) });
export type JumpRoute = t.TypeOf<typeof JumpRouteCodec>;
export const JumpRouteComponent = new Component<JumpRoute>('JumpRouteComponent');
replicationPolicies.register(JumpRouteComponent, {
    codec: JumpRouteCodec,
    authority: 'owning-client',
});
const JumpRouteProvider = Provide({
    name: 'JumpRouteProvider',
    args: [PlayerShipSelector] as const,
    provided: JumpRouteComponent,
    factory() {
        return { route: [] };
    }
});

const JumpStateCodec = t.intersection([
    t.type({
        from: t.string,
        to: t.string,
        phase: t.union([
            t.literal('braking'),
            t.literal('spooling'),
            t.literal('departing'),
            t.literal('arriving'),
        ]),
        phaseStartedAt: t.number,
        transitionAt: t.number,
        requiresAdjacency: t.boolean,
        arrivalSoundPending: t.boolean,
    }),
    t.partial({
        createdAt: t.number,
        spoolSoundStarted: t.boolean,
        stoppedAt: t.number,
    }),
]);
export type JumpState = t.TypeOf<typeof JumpStateCodec>;
export const JumpStateComponent = new Component<JumpState>(
    'JumpStateComponent');
replicationPolicies.register(JumpStateComponent, {
    codec: JumpStateCodec,
    authority: 'owning-client',
});

export type JumpTransition =
    | 'none'
    | 'begin-spooling'
    | 'begin-departure'
    | 'transfer'
    | 'finish-arrival';

export function pendingJumpTransition(
    state: Pick<JumpState, 'phase' | 'transitionAt'>,
    now: number,
): JumpTransition {
    if (now < state.transitionAt) {
        return 'none';
    }
    switch (state.phase) {
        case 'braking':
            return 'begin-spooling';
        case 'spooling':
            return 'begin-departure';
        case 'departing':
            return 'transfer';
        case 'arriving':
            return 'finish-arrival';
    }
}

export interface FinishJump {
    entity: Entity,
    uuid: string,
    from: string,
    to: string,
}
export const FinishJumpEvent = new EcsEvent<FinishJump>('FinishJumpEvent');

export interface JumpArrivalGeometry {
    position: Position;
    velocity: Vector;
    rotation: Angle;
}

/**
 * Enter on the side facing the source and travel toward the destination
 * system's center. Thus a destination east of the source enters from its west.
 *
 * When `departurePosition` is provided, the ship's lateral offset perpendicular
 * to the jump vector is preserved along the arrival circle so jumping from a
 * lower/upper point in System A arrives at a corresponding lower/upper point
 * in System B instead of a single campable coordinate.
 */
export function calculateJumpArrival(
    source: readonly [number, number],
    destination: readonly [number, number],
    radius = JUMP_ARRIVAL_RADIUS,
    speed = 80,
    departurePosition?: { x: number; y: number } | readonly [number, number],
): JumpArrivalGeometry {
    const delta = new Vector(
        destination[0] - source[0],
        destination[1] - source[1],
    );
    const direction = delta.lengthSquared > 0
        ? delta.normalize()
        : new Vector(0, -1);
    const safeRadius = Math.max(0, radius);
    let offset = direction.scale(-safeRadius);
    if (departurePosition && safeRadius > 0) {
        const depX = Array.isArray(departurePosition)
            ? departurePosition[0]
            : (departurePosition as { x: number }).x;
        const depY = Array.isArray(departurePosition)
            ? departurePosition[1]
            : (departurePosition as { y: number }).y;
        const perp = new Vector(-direction.y, direction.x);
        const rawLateral = depX * perp.x + depY * perp.y;
        const maxLateral = safeRadius * 0.85;
        const lateral = Math.max(-maxLateral, Math.min(maxLateral, rawLateral));
        const longitudinal = -Math.sqrt(
            Math.max(0, safeRadius * safeRadius - lateral * lateral),
        );
        offset = direction.scale(longitudinal).add(perp.scale(lateral));
    }
    return {
        position: new Position(offset.x, offset.y),
        velocity: direction.scale(Math.max(0, speed)),
        rotation: direction.angle,
    };
}

export function isValidNextHop(
    currentSystem: Pick<SystemData, 'id' | 'links'> | undefined,
    nextSystem: string | undefined,
    systems?: SystemLookup,
    conquestMode = false,
): nextSystem is string {
    if (!currentSystem?.links || !nextSystem) {
        return false;
    }
    if (conquestMode && currentSystem.id
        && isConquestPocketSystem(currentSystem.id)
        && oppositeConquestSystem(currentSystem.id) === nextSystem) {
        return true;
    }
    const targetBare = String(nextSystem).replace(/^.*:/, '');
    return currentSystem.links.some(link => {
        const linkStr = String(link);
        if (linkStr === nextSystem || linkStr.replace(/^.*:/, '') === targetBare) {
            return true;
        }
        if (systems && areSystemsSameOrVariants(linkStr, nextSystem, systems)) {
            return true;
        }
        return false;
    });
}

export function consumeCompletedHop(
    route: readonly string[],
    completedDestination: string,
    systems?: SystemLookup,
): string[] {
    const targetBare = completedDestination.replace(/^.*:/, '');
    if (route[0] && (
        route[0] === completedDestination
        || route[0].replace(/^.*:/, '') === targetBare
        || (systems && areSystemsSameOrVariants(route[0], completedDestination, systems))
    )) {
        return route.slice(1);
    }
    return [...route];
}

export function isCurrentRouteHop(
    route: readonly string[],
    destination: string,
    systems?: SystemLookup,
): boolean {
    if (!route[0] || !destination) return false;
    const destBare = destination.replace(/^.*:/, '');
    return route[0] === destination
        || route[0].replace(/^.*:/, '') === destBare
        || Boolean(systems && areSystemsSameOrVariants(route[0], destination, systems));
}

export function routeChangeCancelsJump(
    state: Pick<JumpState, 'phase' | 'requiresAdjacency' | 'to'>,
    route: readonly string[],
    systems?: SystemLookup,
): boolean {
    return state.phase !== 'arriving'
        && state.requiresAdjacency
        && !isCurrentRouteHop(route, state.to, systems);
}

export function restartJumpArrival(
    entity: Entity,
    now = wallClockNow(),
): void {
    const state = entity.components.get(JumpStateComponent);
    if (!state || state.phase !== 'arriving') {
        return;
    }
    state.phaseStartedAt = now;
    state.transitionAt = now + JUMP_ARRIVAL_MS;
    entity.components.delete(RemoteMovementPresentationComponent);
}

export function jumpFlightSpeed(
    phase: JumpState['phase'],
    elapsedMs: number,
    maxVelocity: number,
): number {
    const safeMax = Math.max(0, maxVelocity);
    if (phase === 'braking') {
        return 0;
    }
    if (phase === 'departing') {
        const progress = Math.max(0, Math.min(1, elapsedMs / JUMP_DEPARTURE_MS));
        const eased = Math.pow(progress, 1.8);
        return safeMax * (
            JUMP_DEPARTURE_SPEED_MULTIPLIER
            + (JUMP_DEPARTURE_PEAK_SPEED_MULTIPLIER - JUMP_DEPARTURE_SPEED_MULTIPLIER) * eased
        );
    }
    const duration = phase === 'spooling'
        ? JUMP_SPOOL_MS : JUMP_ARRIVAL_MS;
    const progress = Math.max(0, Math.min(1, elapsedMs / duration));
    if (phase === 'spooling') {
        const eased = progress * progress * progress;
        return safeMax * JUMP_DEPARTURE_SPEED_MULTIPLIER * eased;
    }
    // Smoothly bleed the arrival boost down to an ordinary controllable speed.
    const eased = progress * progress * (3 - 2 * progress);
    return safeMax * (
        JUMP_ARRIVAL_SPEED_MULTIPLIER
        + (JUMP_ARRIVAL_END_SPEED_MULTIPLIER
            - JUMP_ARRIVAL_SPEED_MULTIPLIER) * eased
    );
}

export function applyJumpFlightMovement(
    movement: MovementState,
    direction: Vector,
    speed: number,
    deltaSeconds: number,
    showThrust: boolean,
    snapRotation: boolean,
): void {
    const alignment = snapRotation
        ? 1
        : Math.max(0, Math.min(
            1,
            movement.rotation.getUnitVector().dot(direction),
        ));
    const appliedSpeed = Math.max(0, speed) * alignment;
    const velocity = direction.scale(appliedSpeed);
    // MovementSystem has already integrated this frame at its normal capped
    // velocity. Correct that integration to the bounded jump-flight velocity,
    // then publish the same velocity as authoritative world state.
    const correction = velocity.subtract(movement.velocity);
    movement.position = movement.position.addScaledInPlace(
        correction,
        Math.max(0, deltaSeconds),
    ) as Position;
    movement.velocity = velocity;
    if (snapRotation) {
        movement.rotation = direction.angle;
    }
    movement.turning = 0;
    movement.turnBack = false;
    movement.turnTo = direction.angle;
    movement.accelerating = showThrust ? 1 : 0;
    movement.targetSpeed = appliedSpeed;
}

function wrappedAxisDistance(a: number, b: number): number {
    const direct = Math.abs(a - b);
    return Math.min(direct, BOUNDARY * 2 - direct);
}

export function distanceFromSystemOrigin(position: Position): number {
    return Math.hypot(
        wrappedAxisDistance(position.x, 0),
        wrappedAxisDistance(position.y, 0),
    );
}

export function applyJumpBrakingControls(
    movement: MovementState,
    maxVelocity: number,
    targetDirection?: Vector,
    movementType: MovementType = MovementType.INERTIAL,
): void {
    // Inertialess ships (such as Vell-os Dart, Arrow, and Javelin) do not
    // turn 180 degrees to retro-thrust: in inertialess physics, positive
    // `accelerating` increases `targetSpeed` and `velocity` rotates with the
    // nose, which would make `turnBack` spin forever at full speed! Instead,
    // an inertialess ship bleeds speed immediately and turns straight toward
    // the jump vector.
    if (movementType === MovementType.INERTIALESS) {
        movement.accelerating = -1;
        movement.targetSpeed = 0;
        movement.velocity = new Vector(0, 0);
        movement.turning = 0;
        movement.turnBack = false;
        movement.turnTo = targetDirection ? targetDirection.angle : null;
        return;
    }
    const brakeSpeed = Math.max(0, maxVelocity)
        * JUMP_BRAKE_SPEED_THRESHOLD;
    if (movement.velocity.length <= brakeSpeed) {
        movement.accelerating = 0;
        if (movement.velocity.lengthSquared > 0) {
            movement.velocity = new Vector(0, 0);
        }
        if (movement.targetSpeed !== undefined) {
            movement.targetSpeed = 0;
        }
        movement.turning = 0;
        movement.turnBack = false;
        movement.turnTo = targetDirection ? targetDirection.angle : null;
        return;
    }
    movement.turning = 0;
    movement.turnTo = null;
    movement.turnBack = true;
    const reverse = movement.velocity.normalize(-1);
    movement.accelerating = Math.max(
        0,
        movement.rotation.getUnitVector().dot(reverse),
    );
}

export function advanceJumpFlight(
    state: JumpState,
    movement: MovementState,
    physics: Pick<MovementPhysics, 'maxVelocity'>,
    time: Pick<Time, 'time' | 'delta_s'>,
    direction: Vector,
    onBeginDeparture?: () => void,
    onBeginSpooling?: () => void,
): JumpTransition {
    if (state.phase === 'braking') {
        const brakeSpeed = Math.max(0, physics.maxVelocity)
            * JUMP_BRAKE_SPEED_THRESHOLD;
        const stopped = movement.velocity.length <= brakeSpeed;
        if (stopped && state.stoppedAt === undefined) {
            state.stoppedAt = time.time;
        }
        const timedOut = pendingJumpTransition(state, time.time) === 'begin-spooling';
        if ((stopped || timedOut) && onBeginSpooling && !state.spoolSoundStarted) {
            state.spoolSoundStarted = true;
            onBeginSpooling();
        }
        const alignment = movement.rotation.getUnitVector().dot(direction);
        const aligned = alignment >= 0.975;
        const brakeComplete = (stopped && (aligned || !state.requiresAdjacency)) || timedOut;
        if (!brakeComplete) {
            return 'none';
        }
        const turnElapsedMs = state.requiresAdjacency && state.stoppedAt !== undefined
            ? Math.max(0, time.time - state.stoppedAt)
            : 0;
        const remainingSpoolMs = turnElapsedMs > 0
            ? Math.max(JUMP_MIN_SPOOL_AFTER_TURN_MS, JUMP_SPOOL_MS - turnElapsedMs)
            : JUMP_SPOOL_MS;
        state.phase = 'spooling';
        state.phaseStartedAt = time.time;
        state.transitionAt = time.time + remainingSpoolMs;
    }

    if (state.phase === 'spooling') {
        if (pendingJumpTransition(state, time.time)
            === 'begin-departure') {
            state.phase = 'departing';
            state.phaseStartedAt = time.time;
            state.transitionAt = time.time + JUMP_BAM_MS;
            onBeginDeparture?.();
        }
        applyJumpFlightMovement(
            movement,
            direction,
            jumpFlightSpeed(
                state.phase,
                time.time - state.phaseStartedAt,
                physics.maxVelocity,
            ),
            time.delta_s,
            state.phase === 'departing',
            true,
        );
        return 'none';
    }

    if (state.phase === 'departing') {
        applyJumpFlightMovement(
            movement,
            direction,
            jumpFlightSpeed(
                state.phase,
                time.time - state.phaseStartedAt,
                physics.maxVelocity,
            ),
            time.delta_s,
            true,
            true,
        );
        return pendingJumpTransition(state, time.time);
    }

    applyJumpFlightMovement(
        movement,
        direction,
        jumpFlightSpeed(
            state.phase,
            time.time - state.phaseStartedAt,
            physics.maxVelocity,
        ),
        time.delta_s,
        false,
        true,
    );
    return pendingJumpTransition(state, time.time);
}

export function cancelJumpFlight(
    entity: Entity,
    movement: MovementState,
    physics?: MovementPhysics,
): void {
    entity.components.delete(JumpStateComponent);
    entity.components.delete(RemoteMovementPresentationComponent);
    entity.components.delete(NpcDepartureComponent);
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

const PlayerJumpControl = new System({
    name: 'PlayerJumpControl',
    events: [ControlStateEvent],
    args: [ControlStateEvent, Emit, UUID, SystemIdResource, JumpRouteComponent,
        Optional(JumpStateComponent), Optional(ArmorComponent),
        GameDataResource, GetEntity, TimeResource,
        Optional(PlayerStateComponent), Optional(ShipDataComponent),
        PlayerShipSelector, Optional(MovementStateComponent), Entities] as const,
    step(controlState, emit, uuid, systemId, jumpRoute, jumpState, armor,
        gameData, entity, time, playerState, shipData, _playerShip, movement, entities) {
        if (controlState.get('hyperjump') !== 'start'
            || armor && armor.current <= 0) {
            return;
        }
        if (jumpState) {
            if (jumpState.phase === 'braking') {
                if (movement) {
                    cancelJumpFlight(entity, movement);
                } else {
                    entity.components.delete(JumpStateComponent);
                }
                emit(SoundEvent, { id: 'nova:128', stop: true });
            }
            return;
        }
        let nextSystem = jumpRoute.route[0];
        if (!nextSystem && isConquestMode(playerState)) {
            const conquestOpposite = oppositeConquestSystem(systemId);
            if (conquestOpposite) {
                nextSystem = conquestOpposite;
                jumpRoute.route = [conquestOpposite];
            }
        }
        if (!nextSystem) {
            emit(JumpRefusedEvent, { reason: 'destination' });
            emit(SoundEvent, { id: 'nova:153' });
            return;
        }
        // A hull with no tank at all is not fuel limited; only refuse when
        // the ship has a tank and it cannot pay for the jump.
        if (playerState && (shipData?.fuelCapacity ?? 0) > 0
            && !canJump(playerState.fuel ?? 0)) {
            emit(JumpRefusedEvent, { reason: 'fuel' });
            emit(SoundEvent, { id: 'nova:153' });
            return;
        }
        const minJumpDist = isConquestMode(playerState)
            ? CONQUEST_JUMP_MIN_DISTANCE
            : JUMP_MIN_DISTANCE;
        if (movement && distanceFromSystemOrigin(movement.position) < minJumpDist) {
            emit(JumpRefusedEvent, { reason: 'distance' });
            emit(SoundEvent, { id: 'nova:153' });
            return;
        }
        const currentSystem = gameData.data.System.getCached(systemId);
        if (!currentSystem) {
            void gameData.data.System.get(systemId);
            emit(JumpRefusedEvent, { reason: 'destination' });
            emit(SoundEvent, { id: 'nova:153' });
            return;
        }
        // Never arrive in a hidden storyline clone of the destination, and
        // prefer a wingmate's active system variant when jumping together.
        const visibleTarget = resolveWingJumpTarget(
            nextSystem,
            currentSystem.links,
            playerState,
            entities,
            gameData.data.System,
            peer => peer.components.get(JumpStateComponent)?.to,
        );
        if (visibleTarget !== nextSystem) {
            jumpRoute.route = [visibleTarget, ...jumpRoute.route.slice(1)];
            nextSystem = visibleTarget;
        }
        if (!isValidNextHop(currentSystem, nextSystem, gameData.data.System, isConquestMode(playerState))) {
            console.warn(`[JUMP REFUSED] Not a valid next hop. Current system: ${systemId} (${currentSystem.name ?? 'unknown'}), links: [${currentSystem.links.join(', ')}], nextSystem: ${nextSystem}`);
            jumpRoute.route = [];
            emit(JumpRefusedEvent, { reason: 'invalid-hop' });
            emit(SoundEvent, { id: 'nova:153' });
            return;
        }
        const state: JumpState = {
            from: systemId,
            to: nextSystem,
            phase: 'braking',
            phaseStartedAt: time.time,
            transitionAt: time.time + PLAYER_JUMP_BRAKE_TIMEOUT_MS,
            requiresAdjacency: true,
            arrivalSoundPending: false,
            createdAt: time.time,
        };
        entity.components.set(JumpStateComponent, state);
        entity.components.delete(RemoteMovementPresentationComponent);
        const soundTable = (gameData.data as { Sound?: { get?: (id: string) => Promise<unknown> } }).Sound;
        void soundTable?.get?.('nova:128')?.catch?.(() => {});
        void soundTable?.get?.('nova:130')?.catch?.(() => {});
        emit(InitiateJumpEvent, { to: nextSystem }, [entity]);
    }
});

const InitiateJumpSystem = new System({
    name: 'InitiateJumpSystem',
    events: [InitiateJumpEvent],
    args: [
        InitiateJumpEvent,
        ShipComponent,
        Optional(JumpStateComponent),
        Optional(ArmorComponent),
        SystemIdResource,
        TimeResource,
        GetEntity,
        Emit,
    ] as const,
    step({ to }, _ship, jumpState, armor, from, time, entity, emit) {
        if (jumpState || to === from || armor && armor.current <= 0) {
            return;
        }
        const state: JumpState = {
            from,
            to,
            phase: 'braking',
            phaseStartedAt: time.time,
            transitionAt: time.time + JUMP_BRAKE_MS,
            requiresAdjacency: false,
            arrivalSoundPending: false,
            createdAt: time.time,
        };
        entity.components.set(JumpStateComponent, state);
        entity.components.delete(RemoteMovementPresentationComponent);
    },
});

const JumpBrakeControlSystem = new System({
    name: 'JumpBrakeControlSystem',
    after: [ControlPlayerShip],
    before: [MovementSystem],
    args: [
        JumpStateComponent,
        MovementStateComponent,
        MovementPhysicsComponent,
        Optional(GameDataResource),
        Optional(PlayerStateComponent),
        Optional(ConquestBotComponent),
    ] as const,
    step(state, movement, physics, gameData, playerState, conquestBot) {
        if (state.phase === 'braking') {
            let direction: Vector | undefined;
            if (gameData) {
                const source = gameData.data.System.getCached(state.from);
                const destination = gameData.data.System.getCached(state.to);
                const useConquestCoords = isConquestMode(playerState) || Boolean(conquestBot);
                const sourcePos = useConquestCoords && CONQUEST_SYSTEM_POSITIONS[state.from]
                    ? CONQUEST_SYSTEM_POSITIONS[state.from]
                    : source?.position;
                const destPos = useConquestCoords && CONQUEST_SYSTEM_POSITIONS[state.to]
                    ? CONQUEST_SYSTEM_POSITIONS[state.to]
                    : destination?.position;
                if (sourcePos && destPos) {
                    const dx = destPos[0] - sourcePos[0];
                    const dy = destPos[1] - sourcePos[1];
                    const lenSq = dx * dx + dy * dy;
                    if (lenSq > 0) {
                        const invLen = 1 / Math.sqrt(lenSq);
                        direction = new Vector(dx * invLen, dy * invLen);
                    }
                }
            }
            applyJumpBrakingControls(
                movement,
                physics.maxVelocity,
                direction,
                physics.movementType,
            );
        }
    },
});

export const JumpLifecycleSystem = new System({
    name: 'JumpLifecycleSystem',
    after: [ControlPlayerShip, MovementSystem],
    args: [
        JumpStateComponent,
        MovementStateComponent,
        MovementPhysicsComponent,
        JumpRouteComponent,
        TimeResource,
        GameDataResource,
        Entities,
        GetEntity,
        UUID,
        Emit,
        Optional(PlayerStateComponent),
        Optional(ArmorComponent),
        PlayerShipSelector,
    ] as const,
    step(state, movement, physics, route, time, gameData, entities, entity,
        uuid, emit, playerState, armor) {
        if (armor && armor.current <= 0) {
            cancelJumpFlight(entity, movement, physics);
            return;
        }

        let source = gameData.data.System.getCached(state.from);
        let destination = gameData.data.System.getCached(state.to);
        if (!source && typeof gameData.data.System.get === 'function') {
            void gameData.data.System.get(state.from);
        }
        if (!destination && typeof gameData.data.System.get === 'function') {
            void gameData.data.System.get(state.to);
        }
        if (routeChangeCancelsJump(state, route.route, gameData.data.System)) {
            // An explicit route change before departure cancels the old jump
            // without discarding the newly selected route.
            cancelJumpFlight(entity, movement, physics);
            emit(SoundEvent, { id: 'nova:128', stop: true });
            return;
        }
        if (source && state.requiresAdjacency
            && !isValidNextHop(source, state.to, gameData.data.System, isConquestMode(playerState))) {
            cancelJumpFlight(entity, movement, physics);
            route.route = [];
            emit(SoundEvent, { id: 'nova:128', stop: true });
            emit(SoundEvent, { id: 'nova:153' });
            return;
        }
        if (!source || !destination) {
            // Destination or source is currently being loaded; keep braking or spooling
            if (state.phase === 'departing') {
                return;
            }
            const brakeHeading = movement.rotation.getUnitVector();
            const fallbackTransition = advanceJumpFlight(
                state,
                movement,
                physics,
                time,
                brakeHeading,
                undefined,
                () => emit(SoundEvent, { id: 'nova:128' }),
            );
            if (fallbackTransition === 'finish-arrival') {
                const arrivalSound = takeArrivalSound(state);
                if (arrivalSound) {
                    emit(SoundEvent, { id: arrivalSound });
                }
                movement.turnTo = null;
                entity.components.delete(JumpStateComponent);
            }
            return;
        }

        const sourcePos = isConquestMode(playerState)
            && CONQUEST_SYSTEM_POSITIONS[state.from]
            ? CONQUEST_SYSTEM_POSITIONS[state.from]
            : source.position;
        const destPos = isConquestMode(playerState)
            && CONQUEST_SYSTEM_POSITIONS[state.to]
            ? CONQUEST_SYSTEM_POSITIONS[state.to]
            : destination.position;
        const ddx = destPos[0] - sourcePos[0];
        const ddy = destPos[1] - sourcePos[1];
        const dLenSq = ddx * ddx + ddy * ddy;
        const travelDirection = dLenSq > 0
            ? new Vector(ddx / Math.sqrt(dLenSq), ddy / Math.sqrt(dLenSq))
            : new Vector(0, -1);

        const transition = advanceJumpFlight(
            state,
            movement,
            physics,
            time,
            travelDirection,
            undefined,
            () => emit(SoundEvent, { id: 'nova:128' }),
        );
        if (state.phase === 'braking' || state.phase === 'spooling') {
            return;
        }

        if (state.phase === 'departing') {
            const hasLeftSystem = distanceFromSystemOrigin(movement.position)
                >= SYSTEM_DEPARTURE_RADIUS;
            const elapsed = time.time - state.phaseStartedAt;
            const canTransfer = (hasLeftSystem && elapsed >= JUMP_MIN_DEPARTURE_MS)
                || elapsed >= JUMP_DEPARTURE_MS
                || transition === 'transfer';
            if (!canTransfer) {
                return;
            }

            route.route = consumeCompletedHop(route.route, state.to, gameData.data.System);
            // Last line of defence for every kind of jump (player, hypergate,
            // mission "move to system"): arrive in the copy of the destination
            // that exists for the pilot's bits, never in a hidden one.
            if (playerState) {
                const liveTarget = variantIndexForCatalog(gameData.data.System)
                    ?.visibleVariant(state.to, playerState.missionBits);
                if (liveTarget && liveTarget !== state.to) {
                    state.to = liveTarget;
                    destination = gameData.data.System.getCached(liveTarget) ?? destination;
                }
            }
            if (playerState) {
                if (state.requiresAdjacency) {
                    // Hypergates and mission jumps move the ship without
                    // spending the pilot's own fuel.
                    playerState.fuel = spendJumpFuel(playerState.fuel ?? 0);
                }
                advanceGameDate(playerState);
                playerState.currentSystem = state.to;
                if (!playerState.exploredSystems.includes(state.to)) {
                    playerState.exploredSystems.push(state.to);
                }
            }
            const arrival = calculateJumpArrival(
                sourcePos,
                destPos,
                JUMP_ARRIVAL_RADIUS,
                physics.maxVelocity * JUMP_ARRIVAL_SPEED_MULTIPLIER,
                movement.position,
            );
            movement.position = arrival.position ? new Position(arrival.position.x, arrival.position.y) : movement.position;
            movement.velocity = arrival.velocity ? new Vector(arrival.velocity.x, arrival.velocity.y) : movement.velocity;
            movement.rotation = arrival.rotation ? new Angle(arrival.rotation.angle) : movement.rotation;
            movement.turnTo = arrival.rotation ? new Angle(arrival.rotation.angle) : null;
            movement.accelerating = 0;
            state.phase = 'arriving';
            state.phaseStartedAt = time.time;
            state.transitionAt = time.time + JUMP_ARRIVAL_MS;
            state.arrivalSoundPending = true;
            entity.components.delete(RemoteMovementPresentationComponent);

            entities.delete(uuid);
            deImmerify(entity);
            emit(FinishJumpEvent, {
                entity,
                uuid,
                from: state.from,
                to: state.to,
            });
            return;
        }

        if (transition === 'finish-arrival') {
            const arrivalSound = takeArrivalSound(state);
            if (arrivalSound) {
                emit(SoundEvent, { id: arrivalSound });
            }
            movement.turnTo = null;
            entity.components.delete(JumpStateComponent);
        }
    },
});

export const NpcJumpLifecycleSystem = new System({
    name: 'NpcJumpLifecycleSystem',
    after: [MovementSystem],
    args: [
        JumpStateComponent,
        MovementStateComponent,
        MovementPhysicsComponent,
        NpcAIComponent,
        MultiplayerData,
        PlatformResource,
        Entities,
        UUID,
        GetEntity,
        TimeResource,
        Optional(GameDataResource),
    ] as const,
    step(state, movement, physics, _npc, multiplayer, platform, entities,
        uuid, entity, time, gameData) {
        if (entity.components.has(PlayerShipSelector)) {
            return;
        }
        if (platform !== 'node' || multiplayer.owner !== 'server') {
            return;
        }
        let direction: Vector;
        if (state.phase === 'arriving') {
            direction = movement.rotation.getUnitVector();
        } else {
            let source = gameData?.data.System.getCached?.(state.from);
            let destination = gameData?.data.System.getCached?.(state.to);
            if (!source && typeof gameData?.data.System?.get === 'function') {
                void gameData.data.System.get(state.from);
            }
            if (!destination && typeof gameData?.data.System?.get === 'function') {
                void gameData.data.System.get(state.to);
            }
            if (source && destination) {
                const isConquestBot = entity.components.has(ConquestBotComponent);
                const sourcePos = isConquestBot && CONQUEST_SYSTEM_POSITIONS[state.from]
                    ? CONQUEST_SYSTEM_POSITIONS[state.from]
                    : source.position;
                const destPos = isConquestBot && CONQUEST_SYSTEM_POSITIONS[state.to]
                    ? CONQUEST_SYSTEM_POSITIONS[state.to]
                    : destination.position;
                const delta = new Vector(
                    destPos[0] - sourcePos[0],
                    destPos[1] - sourcePos[1],
                );
                direction = delta.lengthSquared > 0
                    ? delta.normalize()
                    : (movement.position.lengthSquared > 0
                        ? movement.position.normalize()
                        : movement.rotation.getUnitVector());
            } else {
                direction = movement.position.lengthSquared > 0
                    ? movement.position.normalize()
                    : movement.rotation.getUnitVector();
            }
        }
        const transition = advanceJumpFlight(
            state, movement, physics, time, direction);

        if (state.phase === 'arriving') {
            if (transition === 'finish-arrival') {
                movement.turnTo = null;
                entity.components.delete(JumpStateComponent);
            }
            return;
        }

        if (state.phase !== 'departing') {
            return;
        }
        const createdAt = state.createdAt ?? state.phaseStartedAt;
        const timedOut = time.time - createdAt >= NPC_JUMP_TIMEOUT_MS;
        if (distanceFromSystemOrigin(movement.position)
            > SYSTEM_DEPARTURE_RADIUS || timedOut) {
            const conquestBot = entity.components.get(ConquestBotComponent);
            if (conquestBot && state.from && state.to && state.from !== state.to) {
                enqueueConquestBotTransfer({
                    from: state.from,
                    to: state.to,
                    departurePosition: [movement.position.x, movement.position.y],
                    botState: {
                        ...conquestBot,
                        mode: conquestBot.mode === 'retreat' ? 'retreat' : 'attack',
                    },
                });
            } else if (state.from && state.to && state.from !== state.to) {
                recordStorylineNpcJumpDeparture(
                    gameData,
                    entity,
                    uuid,
                    state.from,
                    state.to,
                    [movement.position.x, movement.position.y],
                );
            }
            entities.delete(uuid);
        }
    },
});

// For a single system to emit jump events.
export const CancelJumpOnDamageSystem = new System({
    name: 'CancelJumpOnDamageSystem',
    events: [AppliedDamageEvent],
    args: [
        AppliedDamageEvent,
        JumpStateComponent,
        MovementStateComponent,
        GetEntity,
        Emit,
        Optional(MovementPhysicsComponent),
    ] as const,
    step(damage, jumpState, movement, entity, emit, physics) {
        if (damage.shield + damage.armor <= 0) {
            return;
        }
        if (jumpState.phase === 'braking'
            || jumpState.phase === 'spooling'
            || jumpState.phase === 'departing') {
            cancelJumpFlight(entity, movement, physics);
            emit(JumpRefusedEvent, { reason: 'damage' });
            emit(SoundEvent, { id: 'nova:128', stop: true });
            emit(SoundEvent, { id: 'nova:130', stop: true });
        }
    },
});

export const JumpPlugin: Plugin = {
    name: 'JumpPlugin',
    build(world) {
        const deltaMaker = world.resources.get(DeltaResource);
        if (!deltaMaker) {
            throw new Error('Expected delta maker resource to exist');
        }
        world.addComponent(JumpRouteComponent);
        world.addComponent(JumpStateComponent);
        deltaMaker.addComponent(JumpRouteComponent, {
            componentType: JumpRouteCodec,
        });
        deltaMaker.addComponent(JumpStateComponent, {
            componentType: JumpStateCodec,
        });
        world.addSystem(InitiateJumpSystem);
        world.addSystem(PlayerJumpControl);
        world.addSystem(JumpBrakeControlSystem);
        world.addSystem(JumpLifecycleSystem);
        world.addSystem(NpcJumpLifecycleSystem);
        world.addSystem(JumpRouteProvider);
        world.addSystem(CancelJumpOnDamageSystem);
    }
};

// // Pass jump events between systems.
// // TODO: Support changing set of systems.
// export const WorldJumpPlugin: Plugin = {
//     name: 'WorldJumpPlugin',
//     build(world) {
//         const systems = world.resources.get(SystemsResource);
//         if (!systems) {
//             throw new Error('World must have systems resource');
//         }

//         for (const [, system] of systems) {
//             system.events.get(FinishJumpEvent).subscribe(
//                 ({ entity, to, uuid }) => {
//                     const destination = systems.get(to) ?? system;
//                     destination.entities.set(uuid, entity);
//                 });
//         }
//     }
// }
