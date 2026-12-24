import { Emit } from 'nova_ecs/arg_types';
import { Plugin } from 'nova_ecs/plugin';
import { Optional } from 'nova_ecs/optional';
import { KeyboardPlugin } from 'nova_ecs/plugins/keyboard_plugin';
import { MovementPhysicsComponent, MovementStateComponent, MovementSystem, MovementType } from 'nova_ecs/plugins/movement_plugin';
import { Resource } from 'nova_ecs/resource';
import { System } from 'nova_ecs/system';
import { SingletonComponent } from 'nova_ecs/world';
import { ControlAction } from './controls';
import { EcsControlEvent } from './controls_plugin';
import { ControlState, ControlStateEvent } from './control_state_event';
import { PlatformResource } from './platform_plugin';
import { PlayerShipPlugin, PlayerShipSelector } from './player_ship_plugin';
import { TargetComponent } from './target_component';
import { ArmorComponent } from './health_plugin';
import { DestructionStartedComponent } from './destruction_state';
import { LandingStateComponent } from './landing_state';


// A resource because the ship may change.
export const ControlStateResource =
    new Resource<ControlState>('ControlStateResource');

interface ControlTrackingState {
    /** Active physical key codes per ControlAction so releasing one key of a dual-bound action doesn't cancel the other. */
    activeKeys: Map<ControlAction, Set<string>>;
    /** Flight actions pressed since the last ControlPlayerShip step so fast 1-frame taps are never lost. */
    latchedFlightTaps: Set<ControlAction>;
}

const FLIGHT_LATCH_ACTIONS: ReadonlySet<ControlAction> = new Set<ControlAction>([
    'accelerate',
    'turnLeft',
    'turnRight',
    'reverse',
    'pointTo',
]);

const trackingByControlState = new WeakMap<ControlState, ControlTrackingState>();

function getTracking(controlState: ControlState): ControlTrackingState {
    let state = trackingByControlState.get(controlState);
    if (!state) {
        state = {
            activeKeys: new Map(),
            latchedFlightTaps: new Set(),
        };
        trackingByControlState.set(controlState, state);
    }
    return state;
}

export const UpdateControlState = new System({
    name: 'UpdateControlState',
    events: [EcsControlEvent],
    args: [EcsControlEvent, ControlStateResource,
        Emit, SingletonComponent] as const,
    step(event, controlState, emit) {
        const tracking = getTracking(controlState);
        // Avoid accidentally sending a 'start' or 'repeat' event that's
        // not actually happening.
        for (const [key, val] of controlState) {
            if (val) {
                controlState.set(key, true);
            }
        }

        for (const { action, state, code } of event) {
            if (state === false) {
                if (code) {
                    const held = tracking.activeKeys.get(action);
                    if (held) {
                        held.delete(code);
                        if (held.size > 0) {
                            // Another key bound to the same action is still physically held!
                            continue;
                        }
                        tracking.activeKeys.delete(action);
                    }
                } else {
                    tracking.activeKeys.delete(action);
                }
                controlState.set(action, false);
            } else {
                if (code) {
                    let held = tracking.activeKeys.get(action);
                    if (!held) {
                        held = new Set();
                        tracking.activeKeys.set(action, held);
                    }
                    held.add(code);
                }
                if (state === 'start' && FLIGHT_LATCH_ACTIONS.has(action)) {
                    tracking.latchedFlightTaps.add(action);
                }
                controlState.set(action, state);
            }
        }
        // Events are queued. Capture this edge now so a keyup processed later
        // in the same world step cannot rewrite an earlier keydown to `false`.
        emit(ControlStateEvent, new Map(controlState));
    }
});


// TODO: Move this to ship plugin?
export const ControlPlayerShip = new System({
    name: 'ControlPlayerShip',
    args: [ControlStateResource, MovementStateComponent,
        MovementPhysicsComponent, TargetComponent,
        Optional(DestructionStartedComponent), Optional(ArmorComponent),
        Optional(LandingStateComponent),
        PlayerShipSelector] as const,
    step(controlState, movementState, movementPhysics, { target },
        destructionStarted, armor, landingState) {
        const tracking = getTracking(controlState);
        const latched = tracking.latchedFlightTaps;
        const active = (action: ControlAction): boolean =>
            Boolean(controlState.get(action)) || latched.has(action);

        if (
            destructionStarted
            || (armor && armor.current <= 0)
            || landingState?.phase === 'descending'
        ) {
            latched.clear();
            movementState.accelerating = 0;
            movementState.turning = 0;
            movementState.turnTo = null;
            movementState.turnBack = false;
            return;
        }
        movementState.accelerating = active('accelerate') ? 1 : 0;
        movementState.turning =
            (active('turnLeft') ? -1 : 0) +
            (active('turnRight') ? 1 : 0);

        movementState.turnTo = null;
        if (active('pointTo') && target) {
            movementState.turnTo = target;
        }

        if (movementPhysics.movementType === MovementType.INERTIAL) {
            movementState.turnBack = active('reverse');
        } else if (movementPhysics.movementType === MovementType.INERTIALESS) {
            movementState.turnBack = false;
            if (active('reverse')) {
                movementState.accelerating += -1;
            }
        }
        latched.clear();
    },
    before: [MovementSystem]
});

export const ClearLatchedFlightTapsSystem = new System({
    name: 'ClearLatchedFlightTapsSystem',
    args: [ControlStateResource, SingletonComponent] as const,
    step(controlState) {
        getTracking(controlState).latchedFlightTaps.clear();
    },
    after: [ControlPlayerShip],
});

export const ShipController: Plugin = {
    name: 'ShipController',
    async build(world) {
        const platform = world.resources.get(PlatformResource);
        if (platform === 'browser') {
            await world.addPlugin(KeyboardPlugin);
            await world.addPlugin(PlayerShipPlugin);
            world.resources.set(ControlStateResource, new Map());
            world.addSystem(ControlPlayerShip);
            world.addSystem(ClearLatchedFlightTapsSystem);
            world.addSystem(UpdateControlState);
        }
    }
};
