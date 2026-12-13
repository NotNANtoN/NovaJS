import { Emit, UUID } from "nova_ecs/arg_types";
import { Component } from "nova_ecs/component";
import { Position } from "nova_ecs/datatypes/position";
import { DeleteEvent, EcsEvent } from "nova_ecs/events";
import { Optional } from "nova_ecs/optional";
import { Plugin } from "nova_ecs/plugin";
import { DeltaResource } from "nova_ecs/plugins/delta_plugin";
import { MovementStateComponent } from "nova_ecs/plugins/movement_plugin";
import { replicationPolicies } from "nova_ecs/plugins/multiplayer_plugin";
import { Provide } from "nova_ecs/provide";
import { Query } from "nova_ecs/query";
import { System } from "nova_ecs/system";
import { assert, assertNever } from "../common/assert";
import { AsteroidComponent } from "./asteroid_plugin";
import { CloakStateComponent } from "./cloaking_plugin";
import { ControlStateEvent } from "./control_state_event";
import { OwnerComponent } from "./fire_weapon_plugin";
import { PlayerShipSelector } from "./player_ship_plugin";
import { ShipComponent } from "./ship_plugin";
import { Target, TargetComponent } from "./target_component";

const TargetIndexComponent = new Component<{ index: number }>('TargetIndexComponent');
const TargetIndexProvider = Provide({
    name: 'TargetIndexProvider',
    provided: TargetIndexComponent,
    args: [TargetComponent] as const,
    factory: () => ({ index: -1 }),
});

export const CycleTargetEvent = new EcsEvent<Target>('CycleTargetEvent');

const TargetsQuery = new Query([
    UUID, MovementStateComponent, Optional(OwnerComponent), ShipComponent, Optional(CloakStateComponent),
] as const);
const AsteroidTargetsQuery = new Query([UUID, MovementStateComponent, AsteroidComponent] as const);

type TargetAction = 'nearest' | 'next';

function findNearestIndex(
    origin: Position,
    entries: readonly (readonly [string, { position: Position }, ...unknown[]])[],
): { uuid: string; index: number } | undefined {
    let best: { uuid: string; index: number } | undefined;
    let bestDistSq = Infinity;
    for (let i = 0; i < entries.length; i++) {
        const [uuid, { position }] = entries[i];
        const distSq = position.subtract(origin).lengthSquared;
        if (distSq < bestDistSq) {
            bestDistSq = distSq;
            best = { uuid, index: i };
        }
    }
    return best;
}

export const ChooseTargetSystem = new System({
    name: 'ChooseTarget',
    events: [ControlStateEvent],
    args: [
        ControlStateEvent, TargetComponent, TargetIndexComponent, UUID,
        TargetsQuery, AsteroidTargetsQuery, Emit, MovementStateComponent, PlayerShipSelector,
    ] as const,
    step(controlState, target, index, uuid, ships, asteroids, emit, movementState) {
        const action: TargetAction | undefined =
            controlState.get('nearestTarget') === 'start' ? 'nearest'
                : controlState.get('nextTarget') === 'start' ? 'next' : undefined;
        if (!action) return;

        const validShips = ships.filter(([otherUuid, , owner, , cloak]) =>
            otherUuid !== uuid && owner?.owner !== uuid && !(cloak?.cloaked && cloak.alpha < 0.5));

        switch (action) {
            case 'nearest': {
                const nearestShip = findNearestIndex(movementState.position, validShips);
                // Fall back to the nearest asteroid when no targetable ship is in system.
                const nearestAsteroid = nearestShip ? undefined : findNearestIndex(movementState.position, asteroids);
                index.index = nearestShip ? nearestShip.index
                    : nearestAsteroid ? validShips.length + nearestAsteroid.index : -1;
                target.target = nearestShip?.uuid ?? nearestAsteroid?.uuid;
                emit(CycleTargetEvent, target);
                return;
            }
            case 'next': {
                const candidates = [
                    ...validShips.map(([otherUuid]) => otherUuid),
                    ...asteroids.map(([asteroidUuid]) => asteroidUuid),
                ];
                const nextPos = (target.target ? candidates.indexOf(target.target) : -1) + 1;
                index.index = nextPos < candidates.length ? nextPos : -1;
                target.target = candidates[nextPos];
                emit(CycleTargetEvent, target);
                return;
            }
            default:
                assertNever(action, 'Unknown target selection action');
        }
    },
});

export const TargetRemovedEvent = new EcsEvent<string>('TargetRemovedEvent');
const TargetRemovedSystem = new System({
    name: 'TargetRemovedSystem',
    events: [DeleteEvent],
    args: [UUID, new Query([TargetComponent, UUID] as const), Emit] as const,
    step(uuid, withTarget, emit) {
        const targetRemoved: string[] = [];
        for (const [target, targeterUuid] of withTarget) {
            if (target.target === uuid) {
                target.target = undefined;
                targetRemoved.push(targeterUuid);
            }
        }
        if (targetRemoved.length > 0) emit(TargetRemovedEvent, uuid, targetRemoved);
    },
});

replicationPolicies.register(TargetComponent, { codec: Target, authority: 'entity-owner' });

export const TargetPlugin: Plugin = {
    name: 'TargetPlugin',
    build(world) {
        const deltaMaker = world.resources.get(DeltaResource);
        assert(deltaMaker, 'Expected delta maker resource to exist');
        deltaMaker.addComponent(TargetComponent, {
            componentType: Target,
            snapshotValue: d => ({ target: d.target }),
            isSnapshotDirty: (a, b) => a.target !== b.target,
            getDelta: (a, b) => {
                if (a.target === b.target) return undefined;
                if (b.target === undefined) {
                    return [{ op: 'replace' as const, path: ['target'], value: undefined }];
                }
                return [{ op: 'replace' as const, path: ['target'], value: b.target }];
            },
        });
        world.addComponent(TargetComponent);
        world.addSystem(TargetIndexProvider);
        world.addSystem(ChooseTargetSystem);
        world.addSystem(TargetRemovedSystem);
    },
};
