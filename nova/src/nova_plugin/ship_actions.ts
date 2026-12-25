import { ShipData } from 'novadatainterface/ShipData';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Entity } from 'nova_ecs/entity';
import {
    MovementPhysics,
    MovementPhysicsComponent,
    MovementState,
} from 'nova_ecs/plugins/movement_plugin';
import { DisabledComponent, PlayerDeathComponent } from './damage_events';
import { DestructionStartedComponent } from './destruction_state';
import { isFfaMegaMode } from './conquest_config';
import { approachTarget, FlightCommand, headingError, stoppingDistance } from './flight_controller';
import { wrappedDelta } from './ai_steering';
import { ArmorComponent, ShieldComponent } from './health_plugin';
import { createBrakingJumpState, JumpStateComponent } from './jump_plugin';
import { LandingStateComponent } from './landing_state';
import { OutfitsStateComponent, outfitsStateFromRecord } from './outfit_plugin';
import { PlayerStateComponent } from './player_state';
import { isFfaMegaRealmMode, RealmGameMode } from './realm';
import {
    getShipMovementPhysics,
    ShipComponent,
    ShipDataComponent,
    ShipPhysicsComponent,
} from './ship_plugin';
import { WeaponsState } from './weapons_state';

const ZERO_VELOCITY = new Vector(0, 0);
const FULL_THRUST_MAX_ALIGNMENT_ERROR = Math.PI / 3;

/** Stop firing on every weapon (and optionally clear their tracked targets). */
export function stopAllWeapons(
    weapons: WeaponsState | undefined,
    clearTarget = false,
): void {
    if (!weapons) return;
    for (const weapon of weapons.values()) {
        if (weapon.firing) weapon.firing = false;
        if (clearTarget && weapon.target !== undefined) weapon.target = undefined;
    }
}

/** Clear a ship's active combat target and cease all weapon fire. */
export function disengageShip(
    target: { target?: string },
    weapons: WeaponsState | undefined,
): void {
    if (target.target !== undefined) target.target = undefined;
    stopAllWeapons(weapons);
}

/** Apply a FlightCommand onto a MovementState with an optional fallback heading. */
export function applyFlightCommand(
    movement: MovementState,
    command: FlightCommand,
    options?: {
        fallbackTurnTo?: Angle | null;
        fullThrust?: boolean;
        braking?: boolean;
        stopTurnWhenIdle?: boolean;
    },
): void {
    const turnTo = command.turnTo ?? options?.fallbackTurnTo ?? null;
    movement.turnTo = turnTo;
    const misaligned = turnTo instanceof Angle
        && Math.abs(headingError(movement.rotation, turnTo)) > FULL_THRUST_MAX_ALIGNMENT_ERROR;
    if (options?.fullThrust) {
        // Never force accelerating = 1 while nose is misaligned (> pi/3) or
        // while braking / settled near a destination/ore/planet.
        const isBrakingOrSettled = command.turnBack
            || command.turnTo === null
            || options.braking === true;
        movement.accelerating = misaligned
            ? 0
            : (isBrakingOrSettled ? command.accelerating : 1);
        movement.turnBack = command.turnBack;
    } else {
        movement.accelerating = command.accelerating;
        movement.turnBack = command.turnBack;
    }
    if (options?.stopTurnWhenIdle && movement.turnTo === null && !movement.turnBack) {
        movement.turning = 0;
    }
}

/** Point nose along `heading` and apply throttle without reverse-braking. */
export function setThrustHeading(
    movement: MovementState,
    heading: Angle,
    accelerating = 1,
): void {
    movement.turnTo = heading;
    movement.accelerating = accelerating;
    movement.turnBack = false;
}

/** Zero forward thrust and steering intent (optionally holding reverse-brake). */
export function stopShipControls(
    movement: MovementState,
    turnBack = false,
): void {
    movement.accelerating = 0;
    movement.turnTo = null;
    movement.turnBack = turnBack;
}

/**
 * Steer a ship toward a point (or moving target body). Uses `approachTarget`
 * when physics are available, or aims directly at the point otherwise.
 */
export function steerTowardPoint(
    movement: MovementState,
    targetPosition: Position,
    physics: MovementPhysics | undefined,
    options?: {
        velocity?: Vector;
        standoff?: number;
        tolerance?: number;
        fullThrust?: boolean;
        fallbackHeading?: Angle | null;
        stopTurnWhenIdle?: boolean;
    },
): void {
    const dx = wrappedDelta(movement.position.x, targetPosition.x);
    const dy = wrappedDelta(movement.position.y, targetPosition.y);
    const distance = Math.hypot(dx, dy);
    const directHeading = new Angle(Math.atan2(dx, -dy));
    if (!physics) {
        const misaligned = Math.abs(headingError(movement.rotation, directHeading))
            > FULL_THRUST_MAX_ALIGNMENT_ERROR;
        setThrustHeading(movement, directHeading, misaligned ? 0 : 1);
        return;
    }
    const standoff = options?.standoff ?? 0;
    const cmd = approachTarget(
        movement,
        { position: targetPosition, velocity: options?.velocity ?? ZERO_VELOCITY },
        physics,
        { standoff, tolerance: options?.tolerance },
    );
    const isReversingToBrake = cmd.turnTo !== null
        && Math.abs(headingError(directHeading, cmd.turnTo)) > Math.PI * 0.5;
    const brakeHorizon = standoff + Math.max(
        180,
        stoppingDistance(movement.velocity.length, physics.acceleration) * 1.4,
    );
    const isNearDestinationBraking = isReversingToBrake
        || (cmd.accelerating === 0 && distance <= brakeHorizon);
    const fallbackTurnTo = options?.fallbackHeading !== undefined
        ? options.fallbackHeading
        : (options?.fullThrust && !isNearDestinationBraking ? directHeading : null);
    applyFlightCommand(movement, cmd, {
        fallbackTurnTo,
        fullThrust: options?.fullThrust,
        braking: isNearDestinationBraking,
        stopTurnWhenIdle: options?.stopTurnWhenIdle,
    });
}

/** Place an entity into the braking phase of a hyperjump to `to`. */
export function initiateShipJump(
    entity: Entity,
    from: string,
    to: string,
    now: number,
    requiresAdjacency = false,
    realmMode?: RealmGameMode,
): boolean {
    if (
        !to
        || to === from
        || isFfaMegaRealmMode(realmMode)
        || isFfaMegaMode(entity.components.get(PlayerStateComponent))
        || entity.components.get(DisabledComponent) === true
        || entity.components.has(LandingStateComponent)
        || entity.components.has(DestructionStartedComponent)
    ) {
        return false;
    }
    entity.components.set(
        JumpStateComponent,
        createBrakingJumpState(from, to, now, requiresAdjacency),
    );
    return true;
}

/** Replace an entity's OutfitsStateComponent from a stock `{ [id]: count }` record. */
export function syncOutfitsStateComponent(
    entity: Entity,
    outfits: Readonly<Record<string, number>> | undefined,
): void {
    entity.components.set(OutfitsStateComponent, outfitsStateFromRecord(outfits));
}

/**
 * Apply hull data (ship id, physics, movement physics, stock outfits, and
 * optionally full shields/armor) to a ship entity.
 */
export function applyShipHullData(
    entity: Entity,
    shipData: ShipData,
    options?: {
        name?: string;
        restoreHealth?: boolean;
        setShipComponent?: boolean;
    },
): void {
    if (options?.name !== undefined) {
        entity.name = options.name;
    }
    if (options?.setShipComponent) {
        entity.components.set(ShipComponent, { id: shipData.id });
    }
    entity.components
        .set(ShipDataComponent, shipData)
        .set(ShipPhysicsComponent, { ...shipData.physics })
        .set(MovementPhysicsComponent, getShipMovementPhysics(shipData.physics, false));
    syncOutfitsStateComponent(entity, shipData.outfits);

    if (options?.restoreHealth) {
        const shield = entity.components.get(ShieldComponent);
        if (shield) {
            shield.max = shipData.physics.shield;
            shield.current = shipData.physics.shield;
        }
        const armor = entity.components.get(ArmorComponent);
        if (armor) {
            armor.max = shipData.physics.armor;
            armor.current = shipData.physics.armor;
        }
    }
}

/** True when an entity no longer exists, is dying, or is departing hyperspace. */
export function isTargetInactive(entity: Entity | undefined): boolean {
    return !entity
        || entity.components.has(DestructionStartedComponent)
        || entity.components.has(PlayerDeathComponent)
        || entity.components.get(JumpStateComponent)?.phase === 'departing';
}
