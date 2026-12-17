import { isLeft } from 'nova_ecs/either';
import { Entity } from '../../entity';
import { World } from '../../world';
import { EntityDelta } from '../delta_plugin';
import { EncodedEntity, Serializer } from '../serializer_plugin';
import {
    applyMovementStateDelta,
    copyMovementState,
    MOVEMENT_ANGLE_QUANTUM,
    MOVEMENT_POSITION_QUANTUM,
    MOVEMENT_VELOCITY_QUANTUM,
    MovementState,
    MovementStateComponent,
    MovementStateDelta,
    quantizeMovementState,
    RemoteMovementPresentationComponent,
} from '../movement_plugin';
import { MultiplayerData } from './types';
import {
    canApplyComponentRemoval,
    canApplyComponentUpdate,
    canApplyInbound,
    canSendFullState,
    canSendOutbound,
    encodeComponentSnapshot,
    filterEncodedEntity,
    filterEntityDelta,
    findEntityComponentByName,
    hasComponentNamed,
    isOwnerToServer,
    mergeContext,
    policyFor,
    ReplicationMergeContext,
    replicationPolicies,
} from './policy';

export function roundQuantum(value: number, quantum: number): number {
    if (!Number.isFinite(value)) {
        return value;
    }
    const rounded = Math.round(value / quantum) * quantum;
    return Object.is(rounded, -0) ? 0 : rounded;
}

export function quantizeEncodedMovement(value: unknown): unknown {
    if (typeof value === 'object' && value !== null) {
        const raw = value as Record<string, any>;
        const pos = raw.position;
        const vel = raw.velocity;
        const rot = raw.rotation;
        if (
            typeof pos === 'object' && pos !== null
            && typeof pos.x === 'number' && typeof pos.y === 'number'
            && typeof vel === 'object' && vel !== null
            && typeof vel.x === 'number' && typeof vel.y === 'number'
            && typeof rot === 'object' && rot !== null
            && typeof rot.angle === 'number'
            && typeof raw.turning === 'number'
            && typeof raw.turnBack === 'boolean'
            && typeof raw.accelerating === 'number'
        ) {
            const out: Record<string, unknown> = {
                position: {
                    x: roundQuantum(pos.x, 0.25),
                    y: roundQuantum(pos.y, 0.25),
                },
                velocity: {
                    x: roundQuantum(vel.x, 0.1),
                    y: roundQuantum(vel.y, 0.1),
                },
                rotation: {
                    angle: roundQuantum(rot.angle, 0.001),
                },
                turning: raw.turning,
                turnBack: raw.turnBack,
                accelerating: raw.accelerating,
            };
            if ('turnTo' in raw && raw.turnTo !== undefined) {
                const tt = raw.turnTo;
                if (tt !== null && typeof tt === 'object' && typeof tt.angle === 'number') {
                    out.turnTo = { angle: roundQuantum(tt.angle, 0.001) };
                } else if (tt === null || typeof tt === 'string') {
                    out.turnTo = tt;
                } else {
                    const decoded = MovementState.decode(value);
                    return isLeft(decoded)
                        ? value
                        : MovementState.encode(quantizeMovementState(decoded.right));
                }
            }
            if ('targetSpeed' in raw && raw.targetSpeed !== undefined) {
                if (typeof raw.targetSpeed === 'number') {
                    out.targetSpeed = roundQuantum(raw.targetSpeed, 0.1);
                } else {
                    const decoded = MovementState.decode(value);
                    return isLeft(decoded)
                        ? value
                        : MovementState.encode(quantizeMovementState(decoded.right));
                }
            }
            return out;
        }
    }
    const decoded = MovementState.decode(value);
    return isLeft(decoded)
        ? value
        : MovementState.encode(quantizeMovementState(decoded.right));
}

/**
 * Whether the server forwards an accepted owner change of this component to
 * observers verbatim. Owner-authored state (`owning-client`, and plain
 * `entity-owner` components) must be relayed now that clients talk only to
 * the server. Components with a merge policy or snapshot relay are excluded:
 * the server's merged result, not the owner's raw edit, is what observers
 * should see.
 */
export function relaysOwnerEditVerbatim(componentName: string): boolean {
    const policy = policyFor(componentName);
    if (policy.relay === false || policy.relayOwnerChanges
        || policy.merge !== undefined) {
        return false;
    }
    return policy.authority === 'owning-client'
        || policy.authority === 'entity-owner';
}

export function owningClientDelta(
    entityDelta: EntityDelta,
    entity: Entity,
    serializer: Serializer,
): EntityDelta | undefined {
    let componentStates: Map<string, unknown> | undefined;
    if (entityDelta.componentStates) {
        for (const [name, value] of entityDelta.componentStates) {
            if (relaysOwnerEditVerbatim(name)) {
                (componentStates ??= new Map()).set(name, value);
            }
        }
    }
    let componentDeltas: Map<string, unknown> | undefined;
    if (entityDelta.componentDeltas) {
        for (const [name, value] of entityDelta.componentDeltas) {
            if (relaysOwnerEditVerbatim(name)) {
                (componentDeltas ??= new Map()).set(name, value);
            }
        }
    }
    let removeComponents: Set<string> | undefined;
    if (entityDelta.removeComponents) {
        for (const name of entityDelta.removeComponents) {
            if (relaysOwnerEditVerbatim(name)) {
                (removeComponents ??= new Set()).add(name);
            }
        }
    }

    const maybeRelaySnapshot = (componentName: string) => {
        if (!policyFor(componentName).relayOwnerChanges) {
            return;
        }
        const component = serializer.componentsByName.get(componentName);
        if (!component || !entity.components.has(component)) {
            return;
        }
        const encoded = encodeComponentSnapshot(
            serializer,
            component,
            entity.components.get(component),
        );
        if (encoded === undefined) {
            return;
        }
        (componentStates ??= new Map()).set(componentName, encoded);
    };
    if (entityDelta.componentStates) {
        for (const componentName of entityDelta.componentStates.keys()) {
            maybeRelaySnapshot(componentName);
        }
    }
    if (entityDelta.componentDeltas) {
        for (const componentName of entityDelta.componentDeltas.keys()) {
            if (!entityDelta.componentStates?.has(componentName)) {
                maybeRelaySnapshot(componentName);
            }
        }
    }
    if (!componentStates && !componentDeltas && !removeComponents) {
        return undefined;
    }
    const filtered: EntityDelta = {};
    if (componentStates) filtered.componentStates = componentStates;
    if (componentDeltas) filtered.componentDeltas = componentDeltas;
    if (removeComponents) filtered.removeComponents = removeComponents;
    return filtered;
}

export function mergeEntityDeltas(
    first: EntityDelta,
    second: EntityDelta,
): EntityDelta {
    const merged: EntityDelta = {};
    if (first.componentStates || second.componentStates) {
        const componentStates = new Map<string, unknown>(first.componentStates);
        if (second.componentStates) {
            for (const [k, v] of second.componentStates) {
                componentStates.set(k, v);
            }
        }
        if (componentStates.size > 0) {
            merged.componentStates = componentStates;
        }
    }
    if (first.componentDeltas || second.componentDeltas) {
        const componentDeltas = new Map<string, unknown>(first.componentDeltas);
        if (second.componentDeltas) {
            for (const [k, v] of second.componentDeltas) {
                componentDeltas.set(k, v);
            }
        }
        if (componentDeltas.size > 0) {
            merged.componentDeltas = componentDeltas;
        }
    }
    if (first.removeComponents || second.removeComponents) {
        const removeComponents = new Set<string>(first.removeComponents);
        if (second.removeComponents) {
            for (const k of second.removeComponents) {
                removeComponents.add(k);
            }
        }
        if (removeComponents.size > 0) {
            merged.removeComponents = removeComponents;
        }
    }
    return merged;
}

export function containsMovementState(entityDelta: EntityDelta): boolean {
    return entityDelta.componentStates?.has(MovementStateComponent.name)
        || entityDelta.componentDeltas?.has(MovementStateComponent.name)
        || false;
}

export function canApplyMovementInbound(
    source: string,
    peerIsAdmin: boolean,
    localIsAdmin: boolean,
    localUuid: string,
    owner: string,
): boolean {
    if (peerIsAdmin) {
        // The local owner remains authoritative for its own presentation.
        return owner !== localUuid;
    }
    // Client movement is accepted by the server, not directly by observers.
    return localIsAdmin && source === owner;
}

export function separateMovementSnapshot(
    entityDelta: EntityDelta,
    entity: Entity,
): {
    delta: EntityDelta | undefined;
    movement: MovementState | undefined;
} {
    const encodedMovement = entityDelta.componentStates
        ?.get(MovementStateComponent.name)
        ?? entityDelta.componentDeltas?.get(MovementStateComponent.name);
    let movement: MovementState | undefined;
    if (encodedMovement !== undefined) {
        const decodedState = MovementState.decode(encodedMovement);
        if (!isLeft(decodedState)) {
            movement = decodedState.right;
        } else {
            const decodedDelta = MovementStateDelta.decode(encodedMovement);
            const base = entity.components
                .get(RemoteMovementPresentationComponent)
                ?.snapshots.at(-1)?.state
                ?? entity.components.get(MovementStateComponent);
            if (!isLeft(decodedDelta) && base) {
                movement = copyMovementState(base);
                applyMovementStateDelta(movement, decodedDelta.right);
            }
        }
    }

    return {
        delta: withoutMovement(entityDelta),
        movement,
    };
}

export function filterOutboundDelta(
    entityDelta: EntityDelta,
    localUuid: string,
    isAdmin: boolean,
    owner: string,
): EntityDelta | undefined {
    let componentStates: Map<string, unknown> | undefined;
    if (entityDelta.componentStates) {
        for (const [name, value] of entityDelta.componentStates) {
            if (canSendOutbound(name, localUuid, isAdmin, owner)) {
                (componentStates ??= new Map()).set(
                    name,
                    name === MovementStateComponent.name
                        ? quantizeEncodedMovement(value)
                        : value,
                );
            }
        }
    }
    let componentDeltas: Map<string, unknown> | undefined;
    if (entityDelta.componentDeltas) {
        for (const [name, value] of entityDelta.componentDeltas) {
            if (canSendOutbound(name, localUuid, isAdmin, owner)) {
                (componentDeltas ??= new Map()).set(name, value);
            }
        }
    }
    let removeComponents: Set<string> | undefined;
    if (entityDelta.removeComponents) {
        for (const name of entityDelta.removeComponents) {
            if (canSendOutbound(name, localUuid, isAdmin, owner)) {
                (removeComponents ??= new Set()).add(name);
            }
        }
    }
    if (!componentStates && !componentDeltas && !removeComponents) {
        return undefined;
    }
    const filtered: EntityDelta = {};
    if (componentStates) filtered.componentStates = componentStates;
    if (componentDeltas) filtered.componentDeltas = componentDeltas;
    if (removeComponents) filtered.removeComponents = removeComponents;
    return filtered;
}

export function sanitizeInboundEntity(
    entity: Entity,
    source: string,
    peerIsAdmin: boolean,
    localUuid: string,
    localIsAdmin: boolean,
    hasExistingEntity: boolean,
): Entity {
    const owner = entity.components.get(MultiplayerData)?.owner ?? '';
    for (const component of [...entity.components.keys()]) {
        if (!canApplyInbound(
            component.name, source, peerIsAdmin, localUuid, owner)) {
            // An owning-client component is retained on first creation: there
            // is no local state to preserve yet. local-only and server-owned
            // components still follow their policy on every full-state path
            // unless explicit initial owner state is accepted.
            if (policyFor(component.name).authority !== 'owning-client'
                && !(!hasExistingEntity && policyFor(component.name).acceptInitialOwnerState === true)) {
                entity.components.delete(component);
            }
        } else if (!hasExistingEntity
            && isOwnerToServer(mergeContext(
                source, peerIsAdmin, localUuid, localIsAdmin, owner))
            && policyFor(component.name).acceptInitialOwnerState === false) {
            entity.components.delete(component);
        }
    }
    return entity;
}

export function mergeInboundState(
    localEntity: Entity,
    remoteEntity: Entity,
    source: string,
    peerIsAdmin: boolean,
    localUuid: string,
    localIsAdmin: boolean,
    serializer?: Serializer,
    world?: World,
): Entity {
    const owner = localEntity.components.get(MultiplayerData)?.owner
        ?? remoteEntity.components.get(MultiplayerData)?.owner
        ?? '';
    const context = mergeContext(
        source, peerIsAdmin, localUuid, localIsAdmin, owner, localEntity, world);
    for (const [component, data] of remoteEntity.components) {
        if (canApplyInbound(
            component.name, source, peerIsAdmin, localUuid, owner)) {
            const policy = policyFor(component.name);
            const localData = localEntity.components.get(component);
            const merged = localData !== undefined && policy.merge
                ? policy.merge(localData, data, context)
                : data;
            if (localData !== undefined && Object.is(localData, merged)) {
                continue;
            }
            localEntity.components.set(component, merged);
        }
    }
    for (const component of [...localEntity.components.keys()]) {
        if (!remoteEntity.components.has(component)
            && (!serializer || serializer.componentTypes.has(component))
            && canApplyComponentRemoval(component.name, context)) {
            localEntity.components.delete(component);
        }
    }
    return localEntity;
}

export function withoutMovement(entityDelta: EntityDelta): EntityDelta | undefined {
    const states = entityDelta.componentStates;
    const deltas = entityDelta.componentDeltas;
    const removes = entityDelta.removeComponents;
    const hasStateMove = states?.has(MovementStateComponent.name) ?? false;
    const hasDeltaMove = deltas?.has(MovementStateComponent.name) ?? false;
    if (!hasStateMove && !hasDeltaMove) {
        return entityDelta;
    }
    let componentStates: Map<string, unknown> | undefined;
    if (states) {
        if (!hasStateMove) {
            if (states.size > 0) componentStates = states;
        } else if (states.size > 1) {
            componentStates = new Map(states);
            componentStates.delete(MovementStateComponent.name);
        }
    }
    let componentDeltas: Map<string, unknown> | undefined;
    if (deltas) {
        if (!hasDeltaMove) {
            if (deltas.size > 0) componentDeltas = deltas;
        } else if (deltas.size > 1) {
            componentDeltas = new Map(deltas);
            componentDeltas.delete(MovementStateComponent.name);
        }
    }
    const removeComponents = removes && removes.size > 0 ? removes : undefined;
    if (!componentStates && !componentDeltas && !removeComponents) {
        return undefined;
    }
    const filtered: EntityDelta = {};
    if (componentStates) filtered.componentStates = componentStates;
    if (componentDeltas) filtered.componentDeltas = componentDeltas;
    if (removeComponents) filtered.removeComponents = removeComponents;
    return filtered;
}
