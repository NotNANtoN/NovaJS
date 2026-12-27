import { ShipData } from 'novadatainterface/ShipData';
import * as t from 'io-ts';
import { EmitNow, GetEntity, UUID } from 'nova_ecs/arg_types';
import { Component } from 'nova_ecs/component';
import { EcsEvent } from 'nova_ecs/events';
import { Optional } from 'nova_ecs/optional';
import { Plugin } from 'nova_ecs/plugin';
import { DeltaResource } from 'nova_ecs/plugins/delta_plugin';
import {
    MovementPhysics,
    MovementPhysicsComponent,
    MovementState,
    MovementStateComponent,
    MovementSystem,
    MovementType,
} from 'nova_ecs/plugins/movement_plugin';
import {
    MultiplayerData,
    replicationPolicies,
} from 'nova_ecs/plugins/multiplayer_plugin';
import { ProvideAsync } from 'nova_ecs/provide_async';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { System } from 'nova_ecs/system';
import {
    AppliedDamageEvent,
    DisabledComponent,
} from './death_plugin';
import { DestructionStartedComponent } from './destruction_state';
import { ArmorComponent } from './health_plugin';
import { cancelJumpFlight } from './jump_plugin';
import { AlienGuardianComponent } from './alien_guardian_component';
import { GameDataResource } from './game_data_resource';
import { OutfitsStateComponent } from './outfit_plugin';
import { Platform, PlatformResource } from './platform_plugin';
import { PlayerShipSelector } from './player_ship_plugin';
import {
    getShipMovementPhysics,
    ShipComponent,
    ShipDataComponent,
    ShipPhysicsComponent,
} from './ship_plugin';
import { WeaponsStateComponent } from './weapons_state';

/**
 * Retail's thresholds, from the Bible's shïp Flags: a ship "is disabled at
 * 10% armour instead of 33%" when 0x0010 is set. Retail data sets it on 141
 * of the 288 hulls, and they are the warships, so a freighter gives up while
 * a Fed Destroyer fights on.
 */
export const DISABLE_ARMOR_FRACTION = 0.33;
export const TOUGH_DISABLE_ARMOR_FRACTION = 0.10;
const TOUGH_HULL_FLAG = 0x0010;

/**
 * In Escape Velocity Nova, disabled ships bleed forward momentum over time,
 * decelerating to a manageable slow drift so players can match velocity
 * and board them.
 */
export const DISABLED_DECELERATION_PER_SEC = 0.20;
export const DISABLED_DRIFT_SPEED_FLOOR = 3.0;


export const ShipDisabledEvent = new EcsEvent<{ damager: string }>(
    'ShipDisabledEvent');

export function disableArmorFraction(
    ship: Pick<ShipData, 'flags'> | undefined,
): number {
    return (ship?.flags ?? 0) & TOUGH_HULL_FLAG
        ? TOUGH_DISABLE_ARMOR_FRACTION
        : DISABLE_ARMOR_FRACTION;
}

const DisabledLifecycleState = t.type({
    armorFraction: t.number,
    /**
     * Armour at the moment of disablement. Shields come back on a crippled
     * ship but the hull does not, so armour recharge is held to this ceiling
     * and only an outside repair can lift it.
     */
    armorCeiling: t.number,
});
export type DisabledLifecycleState =
    t.TypeOf<typeof DisabledLifecycleState>;
export const DisabledLifecycleComponent =
    new Component<DisabledLifecycleState>('DisabledLifecycleComponent');

export const RepairSystemOutfitComponent =
    new Component<{ enabled: boolean }>('RepairSystemOutfitComponent');
const RepairAttemptStateComponent =
    new Component<{ nextAttemptAt: number }>('RepairAttemptStateComponent');
const DisabledSavedPhysicsComponent =
    new Component<MovementPhysics>('DisabledSavedPhysicsComponent');

/** Local cadence for the Bible's deliberately non-specific "occasionally". */
export const REPAIR_ATTEMPT_INTERVAL_MS = 5_000;
export const REPAIR_ATTEMPT_CHANCE = 0.25;

export function outfitRepairSucceeds(sample: number): boolean {
    return sample < REPAIR_ATTEMPT_CHANCE;
}

export const RepairSystemOutfitProvider = ProvideAsync({
    name: 'RepairSystemOutfitProvider',
    provided: RepairSystemOutfitComponent,
    update: [OutfitsStateComponent],
    args: [OutfitsStateComponent, GameDataResource] as const,
    async factory(outfits, gameData) {
        for (const [id, state] of outfits) {
            if (state.count <= 0) {
                continue;
            }
            const outfit = await gameData.data.Outfit.get(id);
            if (outfit.repairSystem) {
                return { enabled: true };
            }
        }
        return { enabled: false };
    },
});

replicationPolicies.register(DisabledLifecycleComponent, {
    codec: DisabledLifecycleState,
    authority: 'server',
});

function ownsSimulation(
    platform: Platform,
    multiplayer: { owner: string } | undefined,
): boolean {
    if (!multiplayer) {
        return true;
    }
    return !(platform === 'node' && multiplayer.owner !== 'server'
        || platform === 'browser' && multiplayer.owner === 'server');
}

function restoreDisabledPhysics(
    entity: Parameters<typeof cancelJumpFlight>[0],
    physics?: MovementPhysics,
): void {
    const saved = entity.components.get(DisabledSavedPhysicsComponent);
    if (!saved) {
        return;
    }
    entity.components.delete(DisabledSavedPhysicsComponent);
    const shipPhysics = entity.components.get(ShipPhysicsComponent);
    const restored = shipPhysics
        ? getShipMovementPhysics(shipPhysics, entity.components.has(PlayerShipSelector))
        : saved;
    if (physics) {
        physics.acceleration = restored.acceleration;
        physics.maxVelocity = restored.maxVelocity;
        physics.movementType = restored.movementType;
        physics.turnRate = restored.turnRate;
    } else {
        entity.components.set(MovementPhysicsComponent, { ...restored });
    }
}

function suppressMovementAndWeapons(
    entity: Parameters<typeof cancelJumpFlight>[0],
    movement: MovementState,
    physics: MovementPhysics,
    weapons: Map<string, {
        count: number,
        firing: boolean,
        target?: string,
    }> | undefined,
): void {
    movement.accelerating = 0;
    movement.turning = 0;
    movement.turnBack = false;
    movement.turnTo = null;
    movement.targetSpeed = movement.velocity.length;

    // Save the ship's real MovementPhysics once before overriding it for
    // inertial drift, and subscribe to DisabledComponent deletion so repairing
    // or server-replicated recovery restores full propulsion & turning immediately.
    if (!entity.components.has(DisabledSavedPhysicsComponent)) {
        entity.components.set(DisabledSavedPhysicsComponent, {
            acceleration: physics.acceleration,
            maxVelocity: physics.maxVelocity,
            movementType: physics.movementType,
            turnRate: physics.turnRate,
        });
        const subscription = entity.components.events.delete.subscribe(deleted => {
            for (const [component] of deleted) {
                if (component === DisabledComponent) {
                    subscription.unsubscribe();
                    restoreDisabledPhysics(
                        entity,
                        entity.components.get(MovementPhysicsComponent),
                    );
                    break;
                }
            }
        });
    }

    // Inertialess ships normally bend their velocity toward their heading
    // even at zero throttle. Disabled hulls must preserve their velocity, so
    // their remaining simulation is inertial with no steering authority.
    physics.acceleration = 0;
    physics.turnRate = 0;
    physics.movementType = MovementType.INERTIAL;
    cancelJumpFlight(entity, movement);

    for (const weapon of weapons?.values() ?? []) {
        weapon.firing = false;
        weapon.target = undefined;
    }
}

export const DisableOnDamageSystem = new System({
    name: 'DisableOnDamageSystem',
    events: [AppliedDamageEvent],
    args: [
        AppliedDamageEvent,
        GetEntity,
        ArmorComponent,
        ShipComponent,
        Optional(ShipDataComponent),
        MovementStateComponent,
        MovementPhysicsComponent,
        Optional(WeaponsStateComponent),
        Optional(MultiplayerData),
        PlatformResource,
        Optional(DisabledComponent),
        Optional(DisabledLifecycleComponent),
        Optional(DestructionStartedComponent),
        EmitNow,
        UUID,
    ] as const,
    step(damage, entity, armor, _ship, shipData, movement, physics, weapons,
        multiplayer, platform, disabled, lifecycle, destructionStarted,
        emitNow, uuid) {
        if (platform !== 'node' || disabled || lifecycle
            || destructionStarted || entity.components.has(AlienGuardianComponent)
            || damage.armor <= 0 || armor.max <= 0
            || armor.current <= 0) {
            return;
        }

        const threshold = armor.max * disableArmorFraction(shipData);
        const previousArmor = armor.current + damage.armor;
        if (previousArmor > threshold && armor.current <= threshold) {
            entity.components.set(DisabledComponent, true);
            entity.components.set(DisabledLifecycleComponent, {
                armorFraction: armor.current / armor.max,
                armorCeiling: armor.current,
            });
            if (ownsSimulation(platform, multiplayer)) {
                suppressMovementAndWeapons(
                    entity, movement, physics, weapons);
            }
            emitNow(ShipDisabledEvent, { damager: damage.damager }, [uuid]);
        }
    },
});

export const DisabledSuppressionSystem = new System({
    name: 'DisabledSuppressionSystem',
    args: [
        DisabledComponent,
        GetEntity,
        MovementStateComponent,
        MovementPhysicsComponent,
        Optional(WeaponsStateComponent),
        Optional(MultiplayerData),
        PlatformResource,
        Optional(ArmorComponent),
        Optional(DestructionStartedComponent),
    ] as const,
    step(disabled, entity, movement, physics, weapons, multiplayer, platform,
        armor, destructionStarted) {
        if (!disabled || destructionStarted || armor && armor.current <= 0
            || !ownsSimulation(platform, multiplayer)) {
            return;
        }
        suppressMovementAndWeapons(entity, movement, physics, weapons);
    },
});

/**
 * Replicated player disablement can arrive between frames without a local
 * damage event. Suppressing once before integration prevents one last input
 * frame, while the ordinary late pass also clears AI intent written after
 * movement.
 */
export const DisabledPreMovementSystem = new System({
    name: 'DisabledPreMovementSystem',
    before: [MovementSystem],
    args: [
        DisabledComponent,
        GetEntity,
        MovementStateComponent,
        MovementPhysicsComponent,
        Optional(WeaponsStateComponent),
        Optional(MultiplayerData),
        PlatformResource,
        Optional(ArmorComponent),
        Optional(DestructionStartedComponent),
        Optional(TimeResource),
    ] as const,
    step(disabled, entity, movement, physics, weapons, multiplayer, platform,
        armor, destructionStarted, time) {
        if (!disabled || destructionStarted || armor && armor.current <= 0
            || !ownsSimulation(platform, multiplayer)) {
            return;
        }
        suppressMovementAndWeapons(entity, movement, physics, weapons);
        if (time && time.delta_s > 0 && movement.velocity.length > 0) {
            const currentSpeed = movement.velocity.length;
            if (currentSpeed > DISABLED_DRIFT_SPEED_FLOOR) {
                const decay = Math.max(0, 1 - DISABLED_DECELERATION_PER_SEC * time.delta_s);
                const newSpeed = Math.max(DISABLED_DRIFT_SPEED_FLOOR, currentSpeed * decay);
                movement.velocity = movement.velocity.normalize(newSpeed);
            }
            movement.targetSpeed = movement.velocity.length;
        }
    },
});

/**
 * EV Nova Bible, oütf ModType 49: "repair system — will occasionally repair
 * the ship when it's disabled". The data format does not publish a cadence,
 * so attempts are deliberately infrequent and isolated behind exported,
 * testable policy constants.
 */
export const DisabledOutfitRepairSystem = new System({
    name: 'DisabledOutfitRepairSystem',
    args: [
        DisabledComponent,
        ArmorComponent,
        RepairSystemOutfitComponent,
        GetEntity,
        TimeResource,
        PlatformResource,
        Optional(RepairAttemptStateComponent),
        Optional(DestructionStartedComponent),
    ] as const,
    step(disabled, armor, repairSystem, entity, time, platform, attempt,
        destructionStarted) {
        if (!disabled || !repairSystem.enabled || platform !== 'node'
            || destructionStarted || armor.max <= 0 || armor.current <= 0) {
            return;
        }
        if (!attempt) {
            entity.components.set(RepairAttemptStateComponent, {
                nextAttemptAt: time.time + REPAIR_ATTEMPT_INTERVAL_MS,
            });
            return;
        }
        if (time.time < attempt.nextAttemptAt) {
            return;
        }
        attempt.nextAttemptAt = time.time + REPAIR_ATTEMPT_INTERVAL_MS;
        if (outfitRepairSucceeds(Math.random())) {
            armor.current = armor.max;
            entity.components.delete(RepairAttemptStateComponent);
        }
    },
});

/**
 * Hold the hull where the disabling blow left it, and hand control back only
 * once something has restored it completely.
 *
 * A crippled ship's shields come back but its hull does not, so armour
 * recharge is clamped to the ceiling recorded at disablement. That leaves a
 * full hull as an unambiguous signal that somebody repaired the ship — a
 * mechanic answering a distress call, or the fresh hull a respawn provides,
 * which is also what clears the flag that used to survive death and leave the
 * pilot unable to move.
 */
export const DisabledRecoverySystem = new System({
    name: 'DisabledRecoverySystem',
    after: [DisabledOutfitRepairSystem],
    args: [
        DisabledComponent,
        GetEntity,
        ArmorComponent,
        Optional(DisabledLifecycleComponent),
        PlatformResource,
        Optional(DestructionStartedComponent),
    ] as const,
    step(disabled, entity, armor, lifecycle, platform, destructionStarted) {
        if (!disabled || destructionStarted || platform !== 'node'
            || armor.max <= 0) {
            return;
        }
        if (armor.current >= armor.max) {
            entity.components.delete(DisabledComponent);
            entity.components.delete(DisabledLifecycleComponent);
            entity.components.delete(RepairAttemptStateComponent);
            restoreDisabledPhysics(entity, entity.components.get(MovementPhysicsComponent));
            return;
        }
        if (lifecycle && armor.current > lifecycle.armorCeiling) {
            armor.current = lifecycle.armorCeiling;
        }
    },
});

export const DisabledPlugin: Plugin = {
    name: 'DisabledPlugin',
    build(world) {
        const deltaMaker = world.resources.get(DeltaResource);
        if (!deltaMaker) {
            throw new Error('Expected delta maker resource to exist');
        }
        world.addComponent(DisabledLifecycleComponent);
        deltaMaker.addComponent(DisabledLifecycleComponent, {
            componentType: DisabledLifecycleState,
        });
        world.addSystem(DisableOnDamageSystem);
        world.addSystem(DisabledPreMovementSystem);
        world.addSystem(DisabledSuppressionSystem);
        if (world.resources.get(GameDataResource)) {
            world.addSystem(RepairSystemOutfitProvider);
        }
        world.addSystem(DisabledOutfitRepairSystem);
        world.addSystem(DisabledRecoverySystem);
    },
    remove(world) {
        world.removeSystem(DisableOnDamageSystem);
        world.removeSystem(DisabledPreMovementSystem);
        world.removeSystem(DisabledSuppressionSystem);
        world.removeSystem(RepairSystemOutfitProvider);
        world.removeSystem(DisabledOutfitRepairSystem);
        world.removeSystem(DisabledRecoverySystem);
    },
};

export { DisabledComponent };
