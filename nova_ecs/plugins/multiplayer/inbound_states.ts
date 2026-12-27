import { isLeft } from 'nova_ecs/either';
import { Entity } from '../../entity';
import { EntityMap } from '../../entity_map';
import { EcsEvent } from '../../events';
import { World } from '../../world';
import { DeltaMaker } from '../delta_plugin';
import { EncodedEntity, Serializer } from '../serializer_plugin';
import {
    MovementState,
    MovementStateComponent,
    queueRemoteMovementSnapshot,
    RemoteMovementPresentationComponent,
} from '../movement_plugin';
import {
    captureEntityClientIntents,
    policyFor,
    restoreEntityClientIntents,
} from './policy';
import {
    canApplyMovementInbound,
    mergeInboundState,
    sanitizeInboundEntity,
} from './delta_filters';
import {
    Message,
    MultiplayerData,
    NewOwnedEntityEvent,
    ReplicatedEntry,
} from './types';
import { MultiplayerSession } from './session';

export interface InboundMovementMeta {
    sourceTime: number | undefined;
    sequence: number | undefined;
    presentationTime: number;
}

export interface InboundMessageContext {
    readonly session: MultiplayerSession;
    readonly world: World;
    readonly source: string;
    readonly peerIsAdmin: boolean;
    readonly isAdmin: boolean;
    readonly localTime: number;
    readonly comms: {
        uuid: string;
        admins: Set<string>;
    };
    readonly entities: EntityMap;
    readonly entityMap: Map<string, ReplicatedEntry>;
    readonly deltaMaker: DeltaMaker;
    readonly serializer: Serializer;
    readonly emit: <T>(event: EcsEvent<T>, data: T, uuids?: string[]) => void;
    readonly movementMetadata: (source: string, uuid: string, message: Message) => InboundMovementMeta;
    readonly acceptMovement: (
        uuid: string,
        source: string,
        peerIsAdmin: boolean,
        sequence: number | undefined,
        sourceTime: number | undefined,
    ) => boolean;
    readonly recordRemoteGuidance: (
        entity: Entity,
        state: MovementState,
        source: string,
        sourceTime: number | undefined,
        sequence?: number,
    ) => void;
    readonly rememberOwnerMovement: (
        uuid: string,
        movementState: MovementState,
        source: string,
        owner: string,
        sourceTime: number | undefined,
    ) => void;
    readonly encodeReplicatedEntity: (entity: Entity, uuid: string, owner: string) => EncodedEntity;
}

export function applyInboundEntityStates(ctx: InboundMessageContext, message: Message): void {
    const {
        session,
        world,
        source,
        peerIsAdmin,
        isAdmin,
        localTime,
        comms,
        entities,
        entityMap,
        deltaMaker,
        serializer,
        emit,
        movementMetadata,
        acceptMovement,
        recordRemoteGuidance,
        rememberOwnerMovement,
        encodeReplicatedEntity,
    } = ctx;
    const {
        warn,
        networkTiming,
        fullStateRequests,
        added,
        removed,
        relayedStates,
        deferredOwnerClientIntent,
        clearMovementLifecycle,
        movementTimestamp,
        markMovement,
    } = session;

                // Remove entities
                for (const uuid of message.remove ?? []) {
                    const existing = entityMap.get(uuid);
                    if (!existing) {
                        // Never replicated into this client's interest window,
                        // or already gone locally.
                        continue;
                    }
                    if (existing.data.owner === source || peerIsAdmin) {
                        const removedEntity = existing.entity;
                        if (removedEntity) {
                            deltaMaker.untrack(removedEntity);
                        }
                        entities.delete(uuid);
                        for (const [peer, uuids] of fullStateRequests) {
                            uuids.delete(uuid);
                            if (uuids.size === 0) {
                                fullStateRequests.delete(peer);
                            }
                        }
                        added.delete(uuid);
                        removed.add(uuid);
                        entityMap.delete(uuid);
                        relayedStates.delete(uuid);
                        deferredOwnerClientIntent.delete(uuid);
                        clearMovementLifecycle(uuid);
                    } else {
                        warn(`'${source}' tried to remove ${uuid}`);
                    }
                }

                // Add new entities
                const hasRemoteAdmin = !isAdmin && [...comms.admins].some(
                    admin => admin !== comms.uuid
                        && session.communicator.peers.current.value.has(admin),
                );
                if (!isAdmin && !peerIsAdmin && hasRemoteAdmin && message.state && message.state.size > 0) {
                    warn(`Non-admin '${source}' tried to send entity state to client '${comms.uuid}'`);
                } else {
                for (const [uuid, encodedEntity] of message.state ?? []) {
                    const maybeEntity = serializer.decode(encodedEntity);
                    if (isLeft(maybeEntity)) {
                        warn(`Failed to decode entity: ${maybeEntity.left}`);
                        continue;
                    }
                    const decodedEntity = maybeEntity.right;
                    const existingEntry = entityMap.get(uuid);
                    if (existingEntry
                        && existingEntry.data.owner !== source
                        && !peerIsAdmin) {
                        warn(`'${source}' tried to replace existing entity '${uuid}'`);
                        continue;
                    }
                    const decodedOwnerBeforeSanitize = decodedEntity.components
                        .get(MultiplayerData)?.owner ?? '';
                    if (!peerIsAdmin && decodedOwnerBeforeSanitize !== source) {
                        warn(`'${source}' tried to send state for entity '${uuid}' owned by '${decodedOwnerBeforeSanitize}'`);
                        continue;
                    }
                    if (!existingEntry) {
                        clearMovementLifecycle(uuid);
                    }
                    if (!existingEntry
                        && isAdmin
                        && !peerIsAdmin
                        && decodedOwnerBeforeSanitize === source) {
                        const initialClientIntents =
                            captureEntityClientIntents(decodedEntity);
                        if (initialClientIntents) {
                            deferredOwnerClientIntent.set(
                                uuid, initialClientIntents);
                        }
                    }
                    sanitizeInboundEntity(
                        decodedEntity,
                        source,
                        peerIsAdmin,
                        comms.uuid,
                        isAdmin,
                        existingEntry !== undefined,
                        world,
                    );
                    const decodedOwner = decodedEntity.components
                        .get(MultiplayerData)?.owner ?? '';
                    const decodedMovement = decodedEntity.components
                        .get(MovementStateComponent);
                    const movementCanApply = decodedMovement !== undefined
                        && canApplyMovementInbound(
                            source,
                            peerIsAdmin,
                            isAdmin,
                            comms.uuid!,
                            decodedOwner,
                        );
                    const movement = decodedMovement
                        ? movementMetadata(source, uuid, message)
                        : undefined;
                    const movementAccepted = movementCanApply
                        && movement !== undefined
                        && acceptMovement(
                            uuid,
                            source,
                            peerIsAdmin,
                            movement.sequence,
                            movement.sourceTime,
                        );
                    if (decodedMovement && (!movementCanApply
                        || !movementAccepted)) {
                        // Preserve an existing authoritative basis while
                        // dropping stale or out-of-path movement updates.
                        const existingMovement = existingEntry?.entity
                            .components.get(MovementStateComponent);
                        const presentationMovement = existingEntry?.entity
                            .components.get(RemoteMovementPresentationComponent)
                            ?.snapshots.at(-1)?.state;
                        if (existingMovement ?? presentationMovement) {
                            decodedEntity.components.set(
                                MovementStateComponent,
                                existingMovement ?? presentationMovement!,
                            );
                        } else if (!(peerIsAdmin
                            && decodedOwner === comms.uuid
                            && existingEntry === undefined)) {
                            // A first server state may be the only basis for
                            // a local owner that is still being restored.
                            decodedEntity.components.delete(
                                MovementStateComponent);
                        }
                    }
                    const remoteMovement = peerIsAdmin
                        && decodedOwner !== comms.uuid
                        && movementCanApply
                        && decodedMovement !== undefined;
                    const preserveClientState: boolean = peerIsAdmin
                        && existingEntry?.data.owner === comms.uuid;
                    const preserveRemotePresentation = remoteMovement
                        && existingEntry !== undefined;
                    const preservePolicyState = existingEntry !== undefined
                        && [
                            ...existingEntry.entity.components.keys(),
                            ...decodedEntity.components.keys(),
                        ].some(component =>
                            policyFor(component.name).merge !== undefined);
                    if (preserveRemotePresentation) {
                        // Keep the interpolated presentation state. The
                        // authoritative state is queued below instead of being
                        // installed as a delayed visible position.
                        const existingMovement = existingEntry!.entity
                            .components.get(MovementStateComponent);
                        if (existingMovement) {
                            decodedEntity.components.set(
                                MovementStateComponent, existingMovement);
                        }
                    }
                    const preserveExistingEntity = preserveClientState
                        || preserveRemotePresentation
                        || preservePolicyState;
                    let entity: Entity;
                    if (preserveExistingEntity) {
                        entity = existingEntry!.entity;
                        const localClientIntents = preserveClientState
                            ? captureEntityClientIntents(entity)
                            : undefined;
                        deltaMaker.applyRemoteUpdate(entity, () => {
                            mergeInboundState(
                                entity,
                                decodedEntity,
                                source,
                                peerIsAdmin,
                                comms.uuid!,
                                isAdmin,
                                serializer,
                                world,
                            );
                        });
                        // The merge policy handles full states. Reapply the
                        // live intent after DeltaMaker replays any pending
                        // local deltas, too.
                        restoreEntityClientIntents(entity, localClientIntents);
                    } else {
                        entity = decodedEntity;
                    }
                    if (remoteMovement && decodedMovement
                        && movementAccepted && movement) {
                        let presentation = entity.components
                            .get(RemoteMovementPresentationComponent);
                        if (!presentation) {
                            presentation = { snapshots: [] };
                            entity.components.set(
                                RemoteMovementPresentationComponent,
                                presentation,
                            );
                        }
                        recordRemoteGuidance(entity, decodedMovement, source, movement.sourceTime, movement.sequence);
                        presentation.clock = networkTiming.clock(source);
                        queueRemoteMovementSnapshot(
                            presentation,
                            decodedMovement,
                            movement.sourceTime ?? localTime - networkTiming.clock(source).offset,
                            movement.sequence,
                        );
                    }
                    if (decodedMovement && movementAccepted) {
                        rememberOwnerMovement(
                            uuid, decodedMovement, source, decodedOwner, movement?.sourceTime);
                    }

                    const multiplayerData = entity.components.get(MultiplayerData);
                    if (!multiplayerData) {
                        warn(`New entity '${uuid}' missing MultiplayerData`);
                        continue;
                    }
                    if (!preserveExistingEntity) {
                        deltaMaker.untrack(
                            entityMap.get(uuid)?.entity ?? entity,
                        );
                        entities.set(uuid, entity);
                    }
                    added.set(uuid, multiplayerData.owner);
                    removed.delete(uuid);

                    // Add the newly added entity to the entityMap so we don't
                    // accidentally request its state in `apply deltas`.
                    const handle = entities.get(uuid)!;
                    entityMap.set(uuid, { entity: handle, data: multiplayerData });

                    if (isAdmin && !peerIsAdmin
                        && multiplayerData.owner === source) {
                        // Forward the authoritative basis for a newly seen
                        // client-owned entity. Its movement metadata is
                        // restamped below just like a delta relay.
                        relayedStates.set(uuid, encodeReplicatedEntity(
                            entity, uuid, multiplayerData.owner));
                        if (entity.components.has(MovementStateComponent)) {
                            markMovement(uuid, movementTimestamp(uuid, localTime));
                        }
                    }

                    // If the new entity is owned by us, emit that fact.
                    if (multiplayerData.owner === comms.uuid) {
                        emit(NewOwnedEntityEvent, uuid);
                    }
                }
                }
}
