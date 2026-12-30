import * as t from 'io-ts';
import { Component } from '../../component';
import { Entity } from '../../entity';
import { World } from '../../world';
import { EntityDelta } from '../delta_plugin';
import { EncodedEntity, Serializer } from '../serializer_plugin';
import {
    MovementState,
    MovementStateComponent,
    RemoteMovementPresentationComponent,
} from '../movement_plugin';
import {
    FNV_OFFSET_BASIS,
    hashCharCode,
    hashRawStringInto,
    hashStableValueInto,
    quantizeEncodedMovement,
    UNHASHED_COMPONENTS,
} from './types';

/**
 * Gameplay authority contract
 *
 * - An owning client authors its ship's MovementState. The server consumes
 *   that state for gameplay and relays the exact movement delta to observers;
 *   it never sends its separately integrated copy back as a correction.
 * - The server authors NPC movement, projectiles, damage, spawns/despawns,
 *   mission state, and other gameplay outcomes.
 * - Non-owning clients buffer authoritative movement snapshots and present
 *   them through RemoteMovementPresentationSystem; MovementSystem does not
 *   simulate those entities.
 * - Client weapon intent (`WeaponsState.firing`) still travels to the server;
 *   applying server weapon state must preserve pending local input.
 *
 * `entity-owner` remains the legacy transport default because several mixed
 * state components carry client intent as well as server results. Gameplay
 * systems, not that transport default, remain authoritative for those results.
 */
export type ComponentAuthority =
    | 'entity-owner'
    | 'server'
    | 'owning-client'
    | 'local-only';

export interface ReplicationMergeContext {
    readonly source: string;
    readonly peerIsAdmin: boolean;
    readonly localUuid: string;
    readonly localIsAdmin: boolean;
    readonly owner: string;
    readonly localEntity?: Entity;
    readonly world?: World;
}

export interface ReplicationPeerContext {
    readonly owner: string;
    readonly recipient: string;
    readonly sourceEntity?: Entity;
    readonly recipientEntity?: Entity;
}

export interface ReplicationPolicy<T = unknown, Intent = unknown> {
    readonly codec: t.Type<T, unknown, unknown>;
    readonly authority: ComponentAuthority;
    readonly merge?: (
        local: T,
        remote: T,
        context: ReplicationMergeContext,
    ) => T;
    /**
     * Optional inbound validator for freshly added components (when no local
     * component exists yet on the receiving entity, so `merge` does not run).
     */
    readonly sanitizeInbound?: (
        remote: T,
        context: ReplicationMergeContext,
    ) => T;
    readonly captureClientIntent?: (value: T) => Intent | undefined;
    readonly restoreClientIntent?: (value: T, intent: Intent) => void;
    readonly projectStateForPeer?: (
        encodedValue: unknown,
        context: ReplicationPeerContext,
    ) => unknown;
    readonly filterDeltaForPeer?: (
        encodedDelta: unknown,
        context: ReplicationPeerContext,
    ) => unknown | undefined;
    readonly acceptInitialOwnerState?: boolean;
    readonly allowOwnerRemoval?: boolean;
    readonly preserveOwnerLocalDelta?: boolean;
    readonly relayOwnerChanges?: boolean;
    readonly relay?: boolean;
}

export class ReplicationPolicyRegistry {
    private readonly policies = new Map<string, ReplicationPolicy<any, any>>();
    private readonly components = new Map<string, Component<any>>();
    private cachedIntentEntries: Array<readonly [string, ReplicationPolicy<any, any>]> | undefined;

    register<T, Intent = unknown>(
        component: Component<T>,
        policy: ReplicationPolicy<T, Intent>,
    ): this {
        this.components.set(component.name, component);
        return this.registerName(component.name, policy);
    }

    registerName<T, Intent = unknown>(
        componentName: string,
        policy: ReplicationPolicy<T, Intent>,
    ): this {
        this.policies.set(componentName, policy);
        this.cachedIntentEntries = undefined;
        return this;
    }

    get(componentName: string): ReplicationPolicy | undefined {
        return this.policies.get(componentName);
    }

    getComponent(componentName: string): Component<unknown> | undefined {
        return this.components.get(componentName);
    }

    entriesWithIntent(): ReadonlyArray<readonly [string, ReplicationPolicy<any, any>]> {
        if (this.cachedIntentEntries === undefined) {
            const out: Array<readonly [string, ReplicationPolicy<any, any>]> = [];
            for (const entry of this.policies.entries()) {
                const policy = entry[1];
                if (policy.captureClientIntent !== undefined
                    && policy.restoreClientIntent !== undefined) {
                    out.push(entry);
                }
            }
            this.cachedIntentEntries = out;
        }
        return this.cachedIntentEntries;
    }
}

export const replicationPolicies = new ReplicationPolicyRegistry();
replicationPolicies.register(MovementStateComponent, {
    codec: MovementState,
    authority: 'owning-client',
});
replicationPolicies.register(RemoteMovementPresentationComponent, {
    codec: t.any,
    authority: 'local-only',
});

/**
 * Predicates (registered by game code) under which the server discards
 * inbound owner-authored `MovementState` deltas and `inputs` (for example,
 * while waiting for an owning client to acknowledge a server-authored
 * respawn teleport so stale pre-respawn wreck poses are neither applied
 * nor relayed to observers).
 */
const ownerMovementHolds: Array<
    (entity: Entity, timeMs: number, incomingDelta?: EntityDelta) => boolean
> = [];

export function holdOwnerMovementWhen(
    predicate: (entity: Entity, timeMs: number, incomingDelta?: EntityDelta) => boolean,
): void {
    ownerMovementHolds.push(predicate);
}

export function ownerMovementHeld(
    entity: Entity,
    timeMs: number,
    incomingDelta?: EntityDelta,
): boolean {
    return ownerMovementHolds.some(predicate => predicate(entity, timeMs, incomingDelta));
}

export function findEntityComponentByName(
    entity: Entity,
    componentName: string,
): Component<unknown> | undefined {
    const registered = replicationPolicies.getComponent(componentName);
    if (registered && entity.components.has(registered)) {
        return registered;
    }
    for (const component of entity.components.keys()) {
        if (component.name === componentName) {
            return component;
        }
    }
    return undefined;
}

export function captureEntityClientIntents(
    entity: Entity,
): Map<string, unknown> | undefined {
    let captured: Map<string, unknown> | undefined;
    for (const [componentName, policy] of replicationPolicies.entriesWithIntent()) {
        const component = findEntityComponentByName(entity, componentName);
        if (!component) {
            continue;
        }
        const value = entity.components.get(component);
        if (value === undefined) {
            continue;
        }
        const intent = policy.captureClientIntent!(value);
        if (intent !== undefined) {
            captured ??= new Map();
            captured.set(componentName, intent);
        }
    }
    return captured;
}

export function restoreEntityClientIntents(
    entity: Entity,
    intents: Map<string, unknown> | undefined,
): boolean {
    if (!intents) {
        return false;
    }
    let allRestored = true;
    for (const [componentName, intent] of intents) {
        const policy = replicationPolicies.get(componentName);
        const component = findEntityComponentByName(entity, componentName);
        if (!policy?.restoreClientIntent || !component) {
            allRestored = false;
            continue;
        }
        const value = entity.components.get(component);
        if (value === undefined) {
            allRestored = false;
            continue;
        }
        policy.restoreClientIntent(value, intent);
    }
    return allRestored;
}

const DEFAULT_REPLICATION_POLICY: ReplicationPolicy = {
    codec: t.unknown,
    authority: 'entity-owner',
};

export function policyFor(componentName: string): ReplicationPolicy {
    // Components without a special policy retain the historical
    // entity-owner replication behavior.
    return replicationPolicies.get(componentName) ?? DEFAULT_REPLICATION_POLICY;
}

export function canApplyInbound(
    componentName: string,
    source: string,
    peerIsAdmin: boolean,
    localUuid: string,
    owner: string,
): boolean {
    switch (policyFor(componentName).authority) {
        case 'local-only':
            return false;
        case 'server':
            return peerIsAdmin;
        case 'owning-client':
            return !(peerIsAdmin && owner === localUuid);
        case 'entity-owner':
            return peerIsAdmin || source === owner;
    }
}

export function canSendOutbound(
    componentName: string,
    localUuid: string,
    isAdmin: boolean,
    owner: string,
): boolean {
    switch (policyFor(componentName).authority) {
        case 'local-only':
            return false;
        case 'server':
            return isAdmin;
        case 'owning-client':
            // The server relays owning-client deltas explicitly. It must not
            // manufacture a second MovementState stream from its simulation.
            return owner === localUuid;
        case 'entity-owner':
            return isAdmin || owner === localUuid;
    }
}

export function canSendFullState(
    componentName: string,
    localUuid: string,
    isAdmin: boolean,
    owner: string,
): boolean {
    if (policyFor(componentName).authority === 'owning-client' && isAdmin) {
        if (policyFor(componentName).relay === false) {
            return false;
        }
        // A newly joining observer still needs the latest complete movement
        // basis. The owning client preserves its existing local copy.
        return true;
    }
    return canSendOutbound(componentName, localUuid, isAdmin, owner);
}

export function mergeContext(
    source: string,
    peerIsAdmin: boolean,
    localUuid: string,
    localIsAdmin: boolean,
    owner: string,
    localEntity?: Entity,
    world?: World,
): ReplicationMergeContext {
    return { source, peerIsAdmin, localUuid, localIsAdmin, owner, localEntity, world };
}

export function isOwnerToServer(context: ReplicationMergeContext): boolean {
    return context.localIsAdmin
        && !context.peerIsAdmin
        && context.source === context.owner;
}

export function hasComponentNamed(entity: Entity, componentName: string): boolean {
    const registered = replicationPolicies.getComponent(componentName);
    if (registered && entity.components.has(registered)) {
        return true;
    }
    for (const component of entity.components.keys()) {
        if (component.name === componentName) {
            return true;
        }
    }
    return false;
}

export function encodeComponentSnapshot(
    serializer: Serializer,
    component: Component<unknown>,
    data: unknown,
): unknown {
    const componentType = serializer.componentTypes.get(component);
    if (!componentType) {
        return;
    }
    return componentType.encode(data);
}

export function canApplyComponentUpdate(
    componentName: string,
    entity: Entity,
    context: ReplicationMergeContext,
): boolean {
    const policy = policyFor(componentName);
    if (!canApplyInbound(
        componentName,
        context.source,
        context.peerIsAdmin,
        context.localUuid,
        context.owner,
    )) {
        if (!hasComponentNamed(entity, componentName)
            && isOwnerToServer(context)
            && policy.acceptInitialOwnerState === true) {
            return true;
        }
        return false;
    }
    return !(isOwnerToServer(context)
        && policy.acceptInitialOwnerState === false
        && !hasComponentNamed(entity, componentName));
}

export function canApplyComponentRemoval(
    componentName: string,
    context: ReplicationMergeContext,
): boolean {
    return canApplyInbound(
        componentName,
        context.source,
        context.peerIsAdmin,
        context.localUuid,
        context.owner,
    ) && !(isOwnerToServer(context)
        && policyFor(componentName).allowOwnerRemoval === false);
}

export function filterEntityDelta(
    entityDelta: EntityDelta,
    entity: Entity,
    source: string,
    peerIsAdmin: boolean,
    localUuid: string,
    localIsAdmin: boolean,
    owner: string,
): EntityDelta | undefined {
    const context = mergeContext(
        source, peerIsAdmin, localUuid, localIsAdmin, owner);
    let componentStates: Map<string, unknown> | undefined;
    if (entityDelta.componentStates) {
        for (const [name, value] of entityDelta.componentStates) {
            if (canApplyComponentUpdate(name, entity, context)) {
                (componentStates ??= new Map()).set(name, value);
            }
        }
    }
    let componentDeltas: Map<string, unknown> | undefined;
    if (entityDelta.componentDeltas) {
        for (const [name, value] of entityDelta.componentDeltas) {
            if (canApplyComponentUpdate(name, entity, context)) {
                (componentDeltas ??= new Map()).set(name, value);
            }
        }
    }
    let removeComponents: Set<string> | undefined;
    if (entityDelta.removeComponents) {
        for (const name of entityDelta.removeComponents) {
            if (canApplyComponentRemoval(name, context)) {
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

export function filterEncodedEntity(
    encodedEntity: EncodedEntity,
    localUuid: string,
    isAdmin: boolean,
    owner: string,
): EncodedEntity {
    return {
        ...encodedEntity,
        components: encodedEntity.components
            .filter(([name]) =>
                canSendFullState(name, localUuid, isAdmin, owner))
            .map(([name, value]) => [
                name,
                name === MovementStateComponent.name
                    ? quantizeEncodedMovement(value)
                    : value,
            ] as [string, unknown]),
    };
}

export function projectEncodedEntityForPeer(
    encodedEntity: EncodedEntity,
    owner: string,
    recipient: string,
    sourceEntity: Entity | undefined,
    recipientEntity: Entity | undefined,
): EncodedEntity {
    if (recipient === owner) {
        return encodedEntity;
    }
    let changed = false;
    const context: ReplicationPeerContext = { owner, recipient, sourceEntity, recipientEntity };
    const components: Array<[string, unknown]> = [];
    for (let i = 0; i < encodedEntity.components.length; i++) {
        const [name, value] = encodedEntity.components[i];
        const project = policyFor(name).projectStateForPeer;
        if (!project) {
            components.push([name, value]);
            continue;
        }
        const projected = project(value, context);
        if (projected !== value) {
            changed = true;
        }
        if (projected !== undefined) {
            components.push([name, projected]);
        }
    }
    return changed ? { ...encodedEntity, components } : encodedEntity;
}

export function projectEntityDeltaForPeer(
    entityDelta: EntityDelta,
    owner: string,
    recipient: string,
    sourceEntity: Entity | undefined,
    recipientEntity: Entity | undefined,
): EntityDelta | undefined {
    if (recipient === owner) {
        return entityDelta;
    }
    const context: ReplicationPeerContext = { owner, recipient, sourceEntity, recipientEntity };
    let changed = false;

    let componentStates = entityDelta.componentStates;
    if (componentStates && componentStates.size > 0) {
        for (const [name, value] of componentStates) {
            const project = policyFor(name).projectStateForPeer;
            if (!project) continue;
            const projected = project(value, context);
            if (projected !== value) {
                if (componentStates === entityDelta.componentStates) {
                    componentStates = new Map(componentStates);
                }
                changed = true;
                if (projected === undefined) {
                    componentStates.delete(name);
                } else {
                    componentStates.set(name, projected);
                }
            }
        }
    }

    let componentDeltas = entityDelta.componentDeltas;
    if (componentDeltas && componentDeltas.size > 0) {
        for (const [name, value] of componentDeltas) {
            const filterDelta = policyFor(name).filterDeltaForPeer;
            if (!filterDelta) continue;
            const filtered = filterDelta(value, context);
            if (filtered !== value) {
                if (componentDeltas === entityDelta.componentDeltas) {
                    componentDeltas = new Map(componentDeltas);
                }
                changed = true;
                if (filtered === undefined) {
                    componentDeltas.delete(name);
                } else {
                    componentDeltas.set(name, filtered);
                }
            }
        }
    }

    if (!changed) {
        return entityDelta;
    }
    const result: EntityDelta = {};
    if (componentStates && componentStates.size > 0) {
        result.componentStates = componentStates;
    }
    if (componentDeltas && componentDeltas.size > 0) {
        result.componentDeltas = componentDeltas;
    }
    if (entityDelta.removeComponents && entityDelta.removeComponents.size > 0) {
        result.removeComponents = entityDelta.removeComponents;
    }
    return Object.keys(result).length > 0 ? result : undefined;
}


/**
 * Hash of the server-authored replicated state of `entity`, computed the
 * same way on the server and on a non-owning client. Components that the
 * receiver does not accept from the server (owner-authored state it
 * keeps locally, local-only presentation) and the movement stream are
 * excluded, so only genuine divergence triggers a resync.
 */
export function replicatedStateHash(serializer: Serializer, entity: Entity,
    owner: string, receiver: string): number | undefined {
        const names: string[] = [];
        const hashes: number[] = [];
        for (const [component, data] of entity.components) {
            const name = component.name;
            if (name === MovementStateComponent.name
                || UNHASHED_COMPONENTS.has(name)) {
                continue;
            }
            const policy = policyFor(name);
            if (policy.authority === 'local-only'
                || policy.authority === 'owning-client'
                || policy.merge !== undefined
                || !canApplyInbound(name, 'server', true, receiver, owner)) {
                continue;
            }
            const componentType = serializer.componentTypes.get(component);
            if (!componentType) {
                continue;
            }
            try {
                const compHash = hashStableValueInto(
                    FNV_OFFSET_BASIS,
                    componentType.encode(data),
                ) >>> 0;
                names.push(name);
                hashes.push(compHash);
            } catch {
                return undefined;
            }
        }
        const n = names.length;
        // Insertion sort small array (typically 5-15 components) in place.
        for (let i = 1; i < n; i++) {
            const keyName = names[i];
            const keyHash = hashes[i];
            let j = i - 1;
            while (j >= 0 && names[j] > keyName) {
                names[j + 1] = names[j];
                hashes[j + 1] = hashes[j];
                j--;
            }
            names[j + 1] = keyName;
            hashes[j + 1] = keyHash;
        }
        let total = FNV_OFFSET_BASIS;
        for (let i = 0; i < n; i++) {
            if (i > 0) total = hashCharCode(total, 124 /* | */);
            total = hashRawStringInto(total, names[i]);
            total = hashCharCode(total, 61 /* = */);
            const h = hashes[i];
            total = hashCharCode(total, h & 0xff);
            total = hashCharCode(total, (h >>> 8) & 0xff);
            total = hashCharCode(total, (h >>> 16) & 0xff);
            total = hashCharCode(total, (h >>> 24) & 0xff);
        }
        return total >>> 0;
    }
