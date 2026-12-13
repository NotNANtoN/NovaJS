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
import { PlayerDeathComponent } from './damage_events';
import { DestructionStartedComponent } from './destruction_state';
import { approachTarget, FlightCommand } from './flight_controller';
import { ArmorComponent, ShieldComponent } from './health_plugin';
import { createBrakingJumpState, JumpStateComponent } from './jump_plugin';
import { OutfitsStateComponent, outfitsStateFromRecord } from './outfit_plugin';
import {
    getShipMovementPhysics,
    ShipComponent,
    ShipDataComponent,
    ShipPhysicsComponent,
} from './ship_plugin';
import { WeaponsState } from './weapons_state';

const ZERO_VELOCITY = new Vector(0, 0);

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
        stopTurnWhenIdle?: boolean;
    },
): void {
    movement.turnTo = command.turnTo ?? options?.fallbackTurnTo ?? null;
    movement.accelerating = options?.fullThrust ? 1 : command.accelerating;
    movement.turnBack = options?.fullThrust ? false : command.turnBack;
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
    const directHeading = targetPosition.subtract(movement.position).angle;
    if (!physics) {
        setThrustHeading(movement, directHeading);
        return;
    }
    const cmd = approachTarget(
        movement,
        { position: targetPosition, velocity: options?.velocity ?? ZERO_VELOCITY },
        physics,
        { standoff: options?.standoff ?? 0, tolerance: options?.tolerance },
    );
    const fallbackTurnTo = options?.fallbackHeading !== undefined
        ? options.fallbackHeading
        : (options?.fullThrust ? directHeading : null);
    applyFlightCommand(movement, cmd, {
        fallbackTurnTo,
        fullThrust: options?.fullThrust,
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
): void {
    entity.components.set(
        JumpStateComponent,
        createBrakingJumpState(from, to, now, requiresAdjacency),
    );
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
