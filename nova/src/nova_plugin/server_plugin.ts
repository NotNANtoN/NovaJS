import * as t from 'io-ts';
import { cloneValue, valuesEqual } from 'nova_ecs/patch';
import { wallClockNow } from 'nova_ecs/plugins/time_plugin';
import { Entities, GetEntity, GetWorld, UUID } from 'nova_ecs/arg_types';
import { Component } from 'nova_ecs/component';
import { CombatAuthority, CombatAuthorityComponent, bindCombatOwner, combatLedger,
    makePlayerDataWithCombatResources as makePlayerData, unbindCombatOwner } from './combat_resources';
import { ShipComponent } from './ship_plugin';
import { OutfitsStateComponent, outfitsStateFromRecord } from './outfit_plugin';
import { ServerEnergyTransferSystem } from './energy_transfer_plugin';
import { Entity } from "nova_ecs/entity";
import { EcsEvent } from 'nova_ecs/events';
import { Optional } from 'nova_ecs/optional';
import { Plugin } from "nova_ecs/plugin";
import {
    CommunicatorResource,
    multiplayer,
    MultiplayerData,
    MultiplayerPhase,
    replicationPolicies,
} from "nova_ecs/plugins/multiplayer_plugin";
import { DeltaResource } from 'nova_ecs/plugins/delta_plugin';
import { Query } from 'nova_ecs/query';
import { Resource } from 'nova_ecs/resource';
import { System } from 'nova_ecs/system';
import { SingletonComponent, World } from 'nova_ecs/world';
import { Subscription } from 'rxjs';
import { CommunicatorServer } from '../communication/CommunicatorServer';
import { GameDataResource } from "./game_data_resource";
import { createLogger } from '../util/logger';
import { redactPilotToken } from '../server/server_log_buffer';

const log = createLogger('ROOMS');
import { makeSystem } from './make_system';
import { MultiRoomResource, SystemComponent } from "./nova_plugin";
import {
    CompatibilityProfile,
    CompatibilityProfileResource,
} from './entity_budget';
import {
    PersistentPlayerState,
    PlayerState,
    PlayerData as PlayerDataCodec,
    PlayerRevisionConflictError,
    PlayerStateComponent,
    PlayerStorePort,
    PlayerStoreResource,
    toPersistentPlayerState,
} from './player_state';
import {
    summarizeSnapshots,
} from './player_data_projection';

import { SystemIdResource } from './system_id_resource';
import { variantIndexForCatalog } from './system_variants';
import { captureSystemNpcState } from './system_state_tracker';
import {
    CONQUEST_CORRIDOR_SYSTEMS,
    CONQUEST_SOL_SYSTEM,
    ConquestBotTransferQueue,
    ConquestBotTransferQueueResource,
    isConquestPocketSystem,
} from './conquest_config';
import {
    ArenaStateStoreResource,
    ConquestMatchController,
    ConquestMatchControllerResource,
    isFfaRuleset,
} from './conquest_match';
import { ServerReconciliationResource } from './server_reconciliation';
import {
    ARENA_REALM_MODES,
    ArenaRealmMode,
    isArenaRealmMode,
    parseRealmRoomId,
    RealmGameMode,
    RealmModeResource,
    realmRoomId,
} from './realm';
export { parseRealmRoomId, RealmModeResource, realmRoomId } from './realm';
export type { ArenaRealmMode, RealmGameMode } from './realm';

/** Keep Arena rooms alive for 1 hour after startup or after the last player leaves that realm. */
export const CONQUEST_IDLE_SHUTDOWN_MS = 60 * 60 * 1000;
export const ARENA_PERSIST_INTERVAL_MS = 30 * 1000;
export const ConquestIdleShutdownMsResource =
    new Resource<number>('ConquestIdleShutdownMsResource');
/** Optional list of Arena realms to boot & warm on server startup before players join. */
export const ArenaAutoWarmRealmsResource =
    new Resource<readonly ArenaRealmMode[]>('ArenaAutoWarmRealmsResource');
const ServerCleanupResource = new Resource<() => void>('ServerPluginCleanup');

export interface ArenaRealmControllerHandle {
    readonly realm: ArenaRealmMode;
    readonly controller: ConquestMatchController;
    readonly transferQueue: ConquestBotTransferQueue;
    resetBots(now?: number, alertMessage?: string): {
        realm: ArenaRealmMode;
        botResetGeneration: number;
    };
    resetMatch(now?: number, incrementMatchNumber?: boolean, alertMessage?: string): {
        realm: ArenaRealmMode;
        matchNumber: number;
        matchGeneration: number;
    };
    persistState?(now?: number): void;
}

export const ArenaRealmHandlesResource = new Resource<
    Record<ArenaRealmMode, ArenaRealmControllerHandle>
>('ArenaRealmHandlesResource');

// Kept exported here for compatibility with code that used the original
// server-plugin stub. The codec itself is browser-safe and lives with state.
export const PlayerData = PlayerDataCodec;
export type PlayerData = t.TypeOf<typeof PlayerDataCodec>;

export const RemovedPeerEvent = new EcsEvent<string>('RemovedPeerEvent');
const PlayerEntitiesQuery = new Query([
    MultiplayerData, UUID, Optional(PlayerStateComponent), Optional(CombatAuthorityComponent), GetEntity,
] as const);
const PlayerPersistenceEntitiesQuery = new Query([
    MultiplayerData, UUID, GetEntity, PlayerStateComponent,
] as const);

interface PlayerStatePersistenceRecord {
    readonly token: string;
    /**
     * Revision this session last wrote. Presenting it on the next save makes
     * the write conditional, so a session that has fallen behind - a pilot
     * reconnecting while the previous one still flushes - cannot overwrite
     * newer progress.
     */
    revision?: number;
    pending?: Promise<void>;
    queued?: PersistentPlayerState;
    conflicted?: boolean;
    onRevision?: (revision: number) => void;
    nextSnapshotAt?: number;
    observedState?: object;
}

export const PLAYER_SNAPSHOT_INTERVAL_MS = 250;

const flightPersistence = new WeakMap<object, PlayerStatePersistenceRecord>();
function flightRecordFor(token: string, authority: { storeRevision?: number } | undefined,
    previous?: PlayerStatePersistenceRecord): PlayerStatePersistenceRecord {
    if (!authority) return previous?.token === token ? previous : { token };
    let record = flightPersistence.get(authority);
    if (!record) {
        record = { token, revision: authority.storeRevision,
            onRevision: revision => { authority.storeRevision = Math.max(authority.storeRevision ?? 0, revision); } };
        flightPersistence.set(authority, record);
    }
    return record;
}

/**
 * Re-synchronizes a pilot's flight persistence record after an authoritative
 * server whole-state write (such as `startNewRound` or `restoreSnapshot`) so
 * subsequent flight saves continue cleanly instead of tripping `conflicted`.
 */
export function syncFlightRecordRevision(
    authority: { storeRevision?: number } | undefined,
    revision: number | undefined,
): void {
    if (!authority || revision === undefined) return;
    authority.storeRevision = Math.max(authority.storeRevision ?? 0, revision);
    const record = flightPersistence.get(authority);
    if (!record) return;
    if (record.revision === undefined || revision > record.revision) {
        record.revision = revision;
        record.conflicted = false;
        record.observedState = undefined;
        record.nextSnapshotAt = undefined;
        record.queued = undefined;
    }
}

/**
 * Persists a pilot's state, dropping the write when the store has already
 * moved past the revision this session last saw. Returns the revision to
 * remember for the next write.
 */
async function saveConditionally(
    playerStore: PlayerStorePort,
    token: string,
    state: PersistentPlayerState,
    expectedRevision: number | undefined,
): Promise<number | undefined> {
    try {
        const saved = await (playerStore.saveFlightState
            ? playerStore.saveFlightState(token, state, expectedRevision)
            : playerStore.save(token, state, undefined, expectedRevision));
        return typeof saved === 'number' ? saved : undefined;
    } catch (error) {
        if (error instanceof PlayerRevisionConflictError) {
            console.warn(`Dropped a stale save for ${redactPilotToken(token)}: `
                + `${error.message}`);
            return error.actual;
        }
        throw error;
    }
}

function queueFlightSave(store: PlayerStorePort, record: PlayerStatePersistenceRecord,
    state: PersistentPlayerState): Promise<void> {
    record.queued = state;
    if (record.pending) return record.pending;
    const drain = async () => {
        while (record.queued && !record.conflicted) {
            const next = record.queued;
            record.queued = undefined;
            try {
                const revision = await store.saveFlightState!(record.token, next, record.revision);
                if (typeof revision === 'number') {
                    record.revision = revision;
                    record.onRevision?.(revision);
                }
            } catch (error) {
                if (!(error instanceof PlayerRevisionConflictError)) throw error;
                if (record.revision !== undefined && record.revision >= error.actual) {
                    // An authoritative server reset already re-synced this record
                    // past the stale in-flight write; continue draining newer snapshots.
                    continue;
                }
                // Only combat revisions are rebased by the store. Do not adopt
                // another session's whole-state revision and overwrite it later.
                record.conflicted = true;
                console.warn(`Dropped stale flight session for ${redactPilotToken(record.token)}: ${error.message}`);
            }
        }
    };
    record.pending = drain().finally(() => { record.pending = undefined; });
    return record.pending;
}

export const PlayerStateSnapshots = new Resource<
    Map<string, PlayerStatePersistenceRecord>
>(
    'PlayerStateSnapshots');

const LeavingPeerTokens = new Resource<Map<string, string>>(
    'LeavingPeerTokens');
const RoomPeerTokens = new Resource<Map<string, string>>(
    'RoomPeerTokens');

/**
 * Synchronously captures, queues persistence, flushes, and removes entities
 * owned by a disconnecting peer in a system world. Safe to call both from
 * pre-leave hooks / `peers.leave` and from `ManageClientsSystem` (idempotent).
 */
export function captureAndFlushDisconnectedPeer(
    world: World,
    removedPeer: string,
): void {
    const playerStore = world.resources.get(PlayerStoreResource) as PlayerStorePort | undefined;
    const systemId = world.resources.get(SystemIdResource);
    const snapshots = world.resources.get(PlayerStateSnapshots);
    const gameData = world.resources.get(GameDataResource);
    const leavingPeerTokens = world.resources.get(LeavingPeerTokens);
    const roomPeerTokens = world.resources.get(RoomPeerTokens);

    for (const [uuid, entity] of [...world.entities]) {
        const multiplayerData = entity.components.get(MultiplayerData);
        if (!multiplayerData || multiplayerData.owner !== removedPeer) {
            continue;
        }
        const state = entity.components.get(PlayerStateComponent);
        const authority = entity.components.get(CombatAuthorityComponent);
        authority?.capture(entity);
        const playerJumpingTo = state?.currentSystem && systemId && state.currentSystem !== systemId
            ? state.currentSystem
            : undefined;
        if (playerJumpingTo && gameData && systemId) {
            captureSystemNpcState(
                gameData,
                world,
                systemId,
                0,
                wallClockNow(),
                playerJumpingTo,
            );
        }
        const token = playerStore?.getTokenForPeer(removedPeer)
            ?? leavingPeerTokens?.get(removedPeer)
            ?? roomPeerTokens?.get(removedPeer)
            ?? snapshots?.get(uuid)?.token;
        if (playerStore && token && state && (!playerStore.saveCombatResources || authority && !authority.retired)) {
            // PlayerStore copies the state before retaining it.
            const persistedState = toPersistentPlayerState(state);
            if (!persistedState.currentSystem && systemId) {
                persistedState.currentSystem = systemId;
            }
            const record = snapshots?.get(uuid);
            // The success and conflict paths both flush from the same
            // promise callback, so a disconnect still reaches disk in
            // the same turn it used to.
            const expected = record?.token === token ? record.revision : authority?.storeRevision;
            const flightRecord = flightRecordFor(token, authority, record);
            void (playerStore.saveFlightState
                ? queueFlightSave(playerStore, flightRecord, persistedState)
                : playerStore.save(token, persistedState, undefined, expected))
                .then(
                    () => playerStore.flush(),
                    error => {
                        if (error instanceof
                            PlayerRevisionConflictError) {
                            console.warn(
                                `Dropped a stale disconnect save for `
                                + `${redactPilotToken(token)}: ${error.message}`);
                            return playerStore.flush();
                        }
                        throw error;
                    })
                .catch(error => console.error(
                    'Failed to flush player state on disconnect', error));
        } else if (playerStore && token) {
            void playerStore.flush().catch(error => console.error(
                'Failed to flush player state on disconnect', error));
        }
        snapshots?.delete(uuid);
        world.entities.delete(uuid);
    }
    leavingPeerTokens?.delete(removedPeer);
    roomPeerTokens?.delete(removedPeer);
}

export async function flushOnlinePilotsForShutdown(
    rootWorld: World | undefined,
    playerStore: PlayerStorePort,
): Promise<void> {
    if (!rootWorld) {
        return;
    }
    const savePromises: Array<Promise<unknown>> = [];
    for (const roomEntity of rootWorld.entities.values()) {
        const room = roomEntity.components.get(SystemComponent);
        if (!room) continue;
        const snapshots = room.resources.get(PlayerStateSnapshots);
        const systemId = room.resources.get(SystemIdResource);
        for (const [uuid, entity] of room.entities) {
            const owner = entity.components.get(MultiplayerData)?.owner;
            const state = entity.components.get(PlayerStateComponent);
            if (!owner || owner === 'server' || !state) continue;
            const token = playerStore.getTokenForPeer(owner) ?? snapshots?.get(uuid)?.token;
            if (!token) continue;
            const authority = entity.components.get(CombatAuthorityComponent);
            // Never overwrite persisted records with unvalidated pre-authority arrival state.
            if (playerStore.saveCombatResources && (!authority || authority.retired)) {
                continue;
            }
            authority?.capture(entity);
            const persisted = toPersistentPlayerState(authority ? authority.state : state);
            if (!persisted.currentSystem && systemId) {
                persisted.currentSystem = systemId;
            }
            const record = snapshots?.get(uuid);
            const expected = record?.token === token ? record.revision : authority?.storeRevision;
            if (playerStore.saveFlightState) {
                const flightRecord = flightRecordFor(token, authority, record);
                savePromises.push(
                    queueFlightSave(playerStore, flightRecord, persisted).catch(error => {
                        log.warn(`Skipped live pilot flush during shutdown:`, error);
                    }),
                );
            } else {
                savePromises.push(
                    saveConditionally(playerStore, token, persisted, expected).catch(error => {
                        log.warn(`Skipped live pilot flush during shutdown:`, error);
                    }),
                );
            }
        }
    }
    await Promise.all(savePromises);
}

export const ManageClientsSystem = new System({
    name: 'ManageClients',
    events: [RemovedPeerEvent],
    args: [RemovedPeerEvent, PlayerEntitiesQuery, Entities, SingletonComponent,
        PlayerStoreResource, SystemIdResource, PlayerStateSnapshots,
        Optional(GameDataResource), GetWorld, Optional(LeavingPeerTokens)] as const,
    step: (removedPeer, _multiplayerEntities, _entities, _singleton,
        _playerStore, _systemId, _snapshots, _gameData, world, _leavingPeerTokens) => {
        captureAndFlushDisconnectedPeer(world, removedPeer);
    }
});

const LeaveSubscription = new Resource<Subscription>('LeaveSubscription');
const CombatInitializing = new Component<boolean>('CombatInitializing');
replicationPolicies.register(CombatInitializing, { codec: t.boolean, authority: 'local-only' });
const CombatInitRetryAt = new Component<number>('CombatInitRetryAt');
replicationPolicies.register(CombatInitRetryAt, { codec: t.number, authority: 'local-only' });
export const COMBAT_INIT_RETRY_BACKOFF_MS = 1_000;

export const InitializeCombatResourcesSystem = new System({
    name: 'InitializeCombatResources',
    args: [PlayerStateComponent, MultiplayerData, GetEntity, UUID, GetWorld,
        PlayerStoreResource, GameDataResource] as const,
    before: [MultiplayerPhase, ServerEnergyTransferSystem],
    step: (_state, multiplayerData, entity, uuid, world, store, gameData) => {
        if (multiplayerData.owner === 'server') return;
        const authority = entity.components.get(CombatAuthorityComponent);
        if (authority) {
            authority.syncPendingHealth(entity);
            authority.capture(entity, false);
            return;
        }
        const token = store.getTokenForPeer(multiplayerData.owner);
        if (!token || entity.components.has(CombatInitializing)) return;
        const retryAt = entity.components.get(CombatInitRetryAt);
        if (retryAt !== undefined && wallClockNow() < retryAt) return;
        world.resources.get(RoomPeerTokens)?.set(multiplayerData.owner, token);
        entity.components.set(CombatInitializing, true);
        const arrivalState = toPersistentPlayerState(_state) as PlayerState;
        const owner = multiplayerData.owner;
        const roomSystem = world.resources.get(SystemIdResource);
        const live = roomSystem && variantIndexForCatalog(gameData.data.System)
            ?.visibleVariant(roomSystem, arrivalState.missionBits);
        if (roomSystem && live && live !== roomSystem) {
            // Storyline copies must never be entered while hidden (see
            // system_variants.ts). This names the pilot so it can be traced.
            console.warn(`[VARIANT] Pilot ${redactPilotToken(token)} entered hidden copy `
                + `${roomSystem}; the live copy for their bits is ${live}.`);
        }
        const applyAuthority = (auth: CombatAuthority, target: Entity): boolean => {
            if (auth.retired) return false;
            auth.applyLandedRepairOnReconnect();
            auth.clearLandingState();
            const currentSysId = world.resources.get(SystemIdResource) ?? arrivalState.currentSystem;
            if (currentSysId) {
                auth.system = currentSysId;
                auth.state.currentSystem = currentSysId;
            }
            bindCombatOwner(owner, auth);
            // Room handoffs can carry an unsent final jump debit. Consume that
            // against a server-issued basis, never against a proposed balance.
            const debit = auth.acceptOwnerFuel(arrivalState);
            if (debit > 0) {
                auth.balance.fuel = Math.max(0, auth.balance.fuel - debit);
                auth.commit();
            }
            const hull = gameData.data.Ship.getCached?.(auth.balance.shipId);
            if (hull && target.components.get(ShipComponent)?.id !== hull.id) {
                target.components.set(ShipComponent, { id: hull.id });
                target.components.set(OutfitsStateComponent, outfitsStateFromRecord(hull.outfits));
            }
            target.components.set(CombatAuthorityComponent, auth);
            auth.project(target);
            auth.armPendingHealthProjection(target);
            auth.capture(target);
            return true;
        };
        const syncAuth = combatLedger(store, gameData).getSync(token);
        if (syncAuth) {
            let attached = false;
            try {
                attached = applyAuthority(syncAuth, entity);
            } finally {
                entity.components.delete(CombatInitializing);
                if (attached) {
                    entity.components.delete(CombatInitRetryAt);
                } else {
                    entity.components.set(CombatInitRetryAt, wallClockNow() + COMBAT_INIT_RETRY_BACKOFF_MS);
                }
            }
            return;
        }
        void (async () => {
            let attached = false;
            try {
                const resolvedAuthority = await combatLedger(store, gameData).get(
                    token,
                    world.resources.get(RealmModeResource),
                );
                if (resolvedAuthority.retired) return;
                const hull = await gameData.data.Ship.get(resolvedAuthority.balance.shipId);
                const current = world.entities.get(uuid);
                if (current !== entity || current.components.get(MultiplayerData)?.owner !== owner
                    || current.components.has(CombatAuthorityComponent)) {
                    attached = Boolean(current === entity && current.components.has(CombatAuthorityComponent));
                    return;
                }
                const state = current.components.get(PlayerStateComponent);
                if (!state) return;
                const roomComm = world.resources.get(CommunicatorResource);
                if (roomComm && !roomComm.peers.current.value.has(owner)) return;
                bindCombatOwner(owner, resolvedAuthority);
                resolvedAuthority.applyLandedRepairOnReconnect();
                resolvedAuthority.clearLandingState();
                const currentSysId = world.resources.get(SystemIdResource) ?? arrivalState.currentSystem;
                if (currentSysId) {
                    resolvedAuthority.system = currentSysId;
                    resolvedAuthority.state.currentSystem = currentSysId;
                }
                // Room handoffs can carry an unsent final jump debit. Consume that
                // against a server-issued basis, never against a proposed balance.
                const debit = resolvedAuthority.acceptOwnerFuel(arrivalState);
                if (debit > 0) {
                    resolvedAuthority.balance.fuel = Math.max(0, resolvedAuthority.balance.fuel - debit);
                    resolvedAuthority.commit();
                }
                if (current.components.get(ShipComponent)?.id !== hull.id) {
                    current.components.set(ShipComponent, { id: hull.id });
                    current.components.set(OutfitsStateComponent, outfitsStateFromRecord(hull.outfits));
                }
                current.components.set(CombatAuthorityComponent, resolvedAuthority);
                resolvedAuthority.project(current);
                resolvedAuthority.armPendingHealthProjection(current);
                resolvedAuthority.capture(current);
                attached = true;
            } catch (error) {
                console.error('Combat initialization failed; scheduling retry', error);
            } finally {
                entity.components.delete(CombatInitializing);
                if (world.entities.get(uuid) === entity) {
                    if (attached) {
                        entity.components.delete(CombatInitRetryAt);
                    } else if (!entity.components.has(CombatAuthorityComponent)) {
                        entity.components.set(CombatInitRetryAt, wallClockNow() + COMBAT_INIT_RETRY_BACKOFF_MS);
                    }
                }
            }
        })();
    },
});

export const PersistPlayerStateSystem = new System({
    name: 'PersistPlayerState',
    args: [
        PlayerPersistenceEntitiesQuery,
        PlayerStoreResource,
        PlayerStateSnapshots,
        DeltaResource,
        SingletonComponent,
    ] as const,
    // Multiplayer consumes DeltaMaker's dirty bit while creating outbound
    // deltas. Inspect persistence before that phase so a player mutation is
    // observed without stealing the delta from replication.
    before: [MultiplayerPhase],
    after: [InitializeCombatResourcesSystem, ServerEnergyTransferSystem],
    step: (players, playerStore, snapshots, deltaMaker, _singleton) => {
        for (const [multiplayerData, uuid, entity, state] of players) {
            const token = playerStore.getTokenForPeer(multiplayerData.owner);
            if (!token || playerStore.saveCombatResources
                && !entity.components.has(CombatAuthorityComponent)) {
                continue;
            }

            const authority = entity.components.get(CombatAuthorityComponent);
            if (authority?.retired) continue;
            authority?.capture(entity, false);
            const previous = snapshots.get(uuid);
            if (playerStore.saveFlightState) {
                const record = flightRecordFor(token, authority, previous);
                snapshots.set(uuid, record);
                // This record survives room transfers; room simulation clocks
                // can differ, so throttle persistence against monotonic wall time.
                const now = wallClockNow();
                if (record.nextSnapshotAt !== undefined && now < record.nextSnapshotAt) continue;
                record.nextSnapshotAt = now + PLAYER_SNAPSHOT_INTERVAL_MS;
                // Replication can consume dirty patches between saves. Compare
                // against the last persisted snapshot so an already-replicated
                // in-place mutation still reaches persistence.
                if (record.observedState !== undefined
                    && valuesEqual(record.observedState, state)
                    && !deltaMaker.isComponentDirty(entity, PlayerStateComponent as any)) continue;
                record.observedState = cloneValue(state);
                const persistedState = toPersistentPlayerState(state);
                void queueFlightSave(playerStore, record, persistedState).catch(error => {
                    record.observedState = undefined;
                    console.error('Failed to save player state', error);
                });
                continue;
            }
            if (previous?.token === token
                && !deltaMaker.isComponentDirty(
                    entity, PlayerStateComponent as any)) {
                continue;
            }

            // Snapshot before yielding: multiplayer may mutate or replace this
            // PlayerState before PlayerStore.save reaches its first await.
            const persistedState = toPersistentPlayerState(state);
            const expected = previous?.token === token
                ? previous.revision : authority?.storeRevision;
            snapshots.set(uuid, { token, revision: previous?.revision });
            void saveConditionally(
                playerStore, token, persistedState, expected)
                .then(revision => {
                    const current = snapshots.get(uuid);
                    if (current?.token === token) {
                        snapshots.set(uuid, { token, revision });
                    }
                })
                .catch(error =>
                    console.error('Failed to save player state', error));
        }
    },
});

const ServerSystemPlugin: Plugin = {
    name: 'ServerSystemPlugin',
    build(world) {
        const communicator = world.resources.get(CommunicatorResource);
        if (!communicator) {
            throw new Error('Expected CommunicatorResource to exist');
        }
        world.resources.set(PlayerStateSnapshots, new Map());
        const leavingPeerTokens = new Map<string, string>();
        world.resources.set(LeavingPeerTokens, leavingPeerTokens);
        const roomPeerTokens = new Map<string, string>();
        world.resources.set(RoomPeerTokens, roomPeerTokens);
        const roomPlayerStore = world.resources.get(PlayerStoreResource) as
            PlayerStorePort | undefined;
        for (const peer of communicator.peers.current.value) {
            const token = roomPlayerStore?.getTokenForPeer(peer);
            if (token) {
                roomPeerTokens.set(peer, token);
            }
        }
        world.addComponent(CombatAuthorityComponent);
        world.addComponent(CombatInitializing);
        world.addComponent(CombatInitRetryAt);
        world.addSystem(InitializeCombatResourcesSystem);
        world.addSystem(ManageClientsSystem);
        world.addSystem(PersistPlayerStateSystem);
        const subscription = communicator.peers.leave.subscribe(peer => {
            log.info(`Peer ${peer} left room`);
            const token = roomPeerTokens.get(peer)
                ?? roomPlayerStore?.getTokenForPeer(peer);
            roomPeerTokens.delete(peer);
            if (token) {
                leavingPeerTokens.set(peer, token);
            }
            // Capture and flush synchronously before the room can be closed
            // (e.g. when the last peer disconnects before another world.step()).
            captureAndFlushDisconnectedPeer(world, peer);
            world.emit(RemovedPeerEvent, peer);
        });
        subscription.add(communicator.peers.join.subscribe(peer => {
            const token = roomPlayerStore?.getTokenForPeer(peer);
            if (token) {
                roomPeerTokens.set(peer, token);
            }
        }));
        world.resources.set(LeaveSubscription, subscription);
    },
    remove(world) {
        world.resources.get(LeaveSubscription)?.unsubscribe();
        world.resources.get(LeavingPeerTokens)?.clear();
        world.resources.get(RoomPeerTokens)?.clear();
    }
}

export const ServerPlugin: Plugin = {
    name: 'Server',
    async build(world) {
        const communicator = world.resources.get(CommunicatorResource);
        if (!communicator) {
            throw new Error('CommunicatorResource must exist');
        }
        const gameData = world.resources.get(GameDataResource);
        if (!gameData) {
            throw new Error('GameDataResource must exist');
        }
        const multiRoom = world.resources.get(MultiRoomResource);
        if (!multiRoom) {
            throw new Error('MultiRoomResource must exist');
        }
        const playerStore = world.resources.get(PlayerStoreResource) as
            PlayerStorePort | undefined;
        if (!playerStore) {
            throw new Error('PlayerStoreResource must exist');
        }
        await playerStore.ready;
        const ledger = combatLedger(playerStore, gameData);
        await ledger.ready;
        const compatibilityProfile = world.resources.get(
            CompatibilityProfileResource) as CompatibilityProfile | undefined;

        const serverCommunicator = communicator as CommunicatorServer;
        communicator.peers.join.subscribe(peer => {
            const token = serverCommunicator.getPlayerToken(peer)
                ?? `legacy:${peer}`;
            playerStore.bindPeer(peer, token);
            const pilotId = playerStore.getPublicPilotId?.(token);
            void Promise.all([
                playerStore.get(token),
                playerStore.getSnapshots(token),
                playerStore.quarantine?.(token)
                    ?? Promise.resolve('none' as const),
            ]).then(([state, snapshots, quarantine]) => {
                const data = state
                    ? makePlayerData(peer, {
                        pilotId,
                        state,
                        savedAt: state.savedAt,
                        ship: state.ship,
                        snapshots,
                        quarantine,
                    })
                    : quarantine !== 'none'
                        ? makePlayerData(peer, { pilotId, quarantine })
                        : {
                            uuid: peer,
                            ...(pilotId === undefined ? {} : { pilotId }),
                            snapshots: summarizeSnapshots(snapshots),
                        };
                communicator.sendMessage(PlayerData.encode(data), peer);
            });
        });

        communicator.peers.leave.subscribe(peer => {
            playerStore.unbindPeer?.(peer);
            const bound = ledger.owners.get(peer);
            if (bound) {
                unbindCombatOwner(peer, bound);
            }
            ledger.reconciliation.clear(peer);
        });

        const validSystems = new Set((await gameData.ids).System);
        if (validSystems.size > 0) {
            multiRoom.setCanJoinRoom?.((room: string, peer?: string) => {
                if (room === 'main room') return true;
                const parsed = parseRealmRoomId(room);
                if (!validSystems.has(parsed.systemId)) {
                    log.warn(`Ignoring room join from peer ${peer ?? 'unknown'} for unknown system room "${room}" (parsed systemId="${parsed.systemId}")`);
                    return false;
                }
                return true;
            });
        }
        const attachedRooms = new Set<string>();
        const roomPeerSubscriptions = new Map<string, Subscription>();
        const roomLifecycleChains = new Map<string, Promise<void>>();
        const serverReconciliation = ledger.reconciliation;

        interface ArenaRealmRuntime {
            readonly realm: ArenaRealmMode;
            readonly controller: ConquestMatchController;
            readonly transferQueue: ConquestBotTransferQueue;
            readonly roomCommunicators: Map<string, ReturnType<typeof multiRoom.join>>;
            readonly roomUpdaters: Map<string, (forceAction?: 'spawn' | 'teardown') => void>;
            idleTimer: ReturnType<typeof setTimeout> | undefined;
            activated: boolean;
        }

        const arenaStateStore = world.resources.get(ArenaStateStoreResource);
        if (arenaStateStore) {
            await arenaStateStore.ready;
        }

        const createArenaRuntime = (realm: ArenaRealmMode): ArenaRealmRuntime => {
            const controller = realm === 'conquest'
                ? (world.resources.get(ConquestMatchControllerResource)
                    ?? new ConquestMatchController({ ruleset: 'conquest' }))
                : new ConquestMatchController({ ruleset: realm });
            if (arenaStateStore && isFfaRuleset(realm)) {
                const saved = arenaStateStore.getRealm(realm);
                if (saved && controller.restorePersistentState(saved, wallClockNow())) {
                    const maxTier = controller.getRoster().reduce((m, b) => Math.max(m, b.tier), 0);
                    const liveBots = controller.getRoster().filter(b => b.pendingResume || b.alive).length;
                    log.info(
                        `Restored persistent ${realm} world from disk `
                        + `(Round #${controller.getState().matchNumber}, `
                        + `${liveBots}/${controller.getRoster().length} active bots, max Tier ${maxTier + 1})`,
                    );
                }
            }
            const transferQueue = realm === 'conquest'
                ? (world.resources.get(ConquestBotTransferQueueResource)
                    ?? new ConquestBotTransferQueue())
                : new ConquestBotTransferQueue();
            return {
                realm,
                controller,
                transferQueue,
                roomCommunicators: new Map(),
                roomUpdaters: new Map(),
                idleTimer: undefined,
                activated: false,
            };
        };

        const arenaRuntimes: Record<ArenaRealmMode, ArenaRealmRuntime> = {
            conquest: createArenaRuntime('conquest'),
            ffa: createArenaRuntime('ffa'),
            ffa_mega: createArenaRuntime('ffa_mega'),
        };
        for (const realm of ARENA_REALM_MODES) {
            ledger.setArenaMatchController(realm, arenaRuntimes[realm].controller);
        }

        const persistArenaRuntime = (runtime: ArenaRealmRuntime, now = wallClockNow()): void => {
            if (!arenaStateStore || !isFfaRuleset(runtime.realm)) {
                return;
            }
            arenaStateStore.saveRealm(
                runtime.realm,
                runtime.controller.exportPersistentState(now),
            );
        };

        const makeArenaHandle = (realm: ArenaRealmMode): ArenaRealmControllerHandle => ({
            realm,
            controller: arenaRuntimes[realm].controller,
            transferQueue: arenaRuntimes[realm].transferQueue,
            resetBots: (now = wallClockNow(), alertMessage?: string) => {
                arenaRuntimes[realm].transferQueue.clear();
                arenaRuntimes[realm].controller.resetBots(now, alertMessage);
                persistArenaRuntime(arenaRuntimes[realm], now);
                return {
                    realm,
                    botResetGeneration: arenaRuntimes[realm].controller.getBotResetGeneration(),
                };
            },
            resetMatch: (now = wallClockNow(), incrementMatchNumber = true, alertMessage?: string) => {
                arenaRuntimes[realm].transferQueue.clear();
                arenaRuntimes[realm].controller.resetMatch(now, incrementMatchNumber, alertMessage);
                persistArenaRuntime(arenaRuntimes[realm], now);
                return {
                    realm,
                    matchNumber: arenaRuntimes[realm].controller.getState().matchNumber,
                    matchGeneration: arenaRuntimes[realm].controller.getMatchGeneration(),
                };
            },
            persistState: (now = wallClockNow()) => {
                persistArenaRuntime(arenaRuntimes[realm], now);
            },
        });

        const arenaHandles: Record<ArenaRealmMode, ArenaRealmControllerHandle> = {
            conquest: makeArenaHandle('conquest'),
            ffa: makeArenaHandle('ffa'),
            ffa_mega: makeArenaHandle('ffa_mega'),
        };
        world.resources.set(ArenaRealmHandlesResource, arenaHandles);

        const persistentArenaRealmFor = (
            systemId: string,
            realmMode?: RealmGameMode,
        ): ArenaRealmMode | undefined => {
            if (!isArenaRealmMode(realmMode)) {
                return undefined;
            }
            if (realmMode === 'ffa_mega') {
                return systemId === CONQUEST_SOL_SYSTEM ? 'ffa_mega' : undefined;
            }
            return isConquestPocketSystem(systemId) ? realmMode : undefined;
        };

        const hasAnyArenaPeer = (runtime: ArenaRealmRuntime): boolean => {
            for (const roomComm of runtime.roomCommunicators.values()) {
                for (const peer of roomComm.peers.current.value) {
                    if (!roomComm.servers.value.has(peer)) {
                        return true;
                    }
                }
            }
            return false;
        };

        const cancelArenaIdleShutdown = (runtime: ArenaRealmRuntime): void => {
            if (runtime.idleTimer !== undefined) {
                clearTimeout(runtime.idleTimer);
                runtime.idleTimer = undefined;
            }
        };

        const scheduleArenaIdleShutdown = (runtime: ArenaRealmRuntime): void => {
            if (runtime.idleTimer !== undefined || !runtime.activated) {
                return;
            }
            const idleMs = world.resources.get(ConquestIdleShutdownMsResource)
                ?? CONQUEST_IDLE_SHUTDOWN_MS;
            runtime.idleTimer = setTimeout(() => {
                runtime.idleTimer = undefined;
                if (hasAnyArenaPeer(runtime)) {
                    return;
                }
                runtime.activated = false;
                const now = wallClockNow();
                runtime.transferQueue.clear();
                if (isFfaRuleset(runtime.realm)) {
                    // Endless FFA worlds hibernate cleanly without wiping bot tiers,
                    // outfits, credits, cargo, or leaderboard — only explicit admin
                    // actions reset an FFA round.
                    runtime.controller.hibernate(now);
                    persistArenaRuntime(runtime, now);
                    void arenaStateStore?.flush();
                    log.info(
                        `${runtime.realm} idle timeout expired with no active players; `
                        + `hibernated persistent ${runtime.realm} rooms (bot progress preserved)`,
                    );
                } else {
                    log.info(`${runtime.realm} idle timeout expired with no active players; shutting down persistent ${runtime.realm} rooms`);
                    runtime.controller.resetMatch(now, false);
                }
                for (const updater of runtime.roomUpdaters.values()) {
                    updater('teardown');
                }
            }, Math.max(0, idleMs));
            (runtime.idleTimer as { unref?: () => void }).unref?.();
        };

        const detachSystemRoom = (
            roomId: string,
            arenaRuntime?: ArenaRealmRuntime,
        ): void => {
            roomPeerSubscriptions.get(roomId)?.unsubscribe();
            roomPeerSubscriptions.delete(roomId);
            attachedRooms.delete(roomId);
            if (arenaRuntime) {
                arenaRuntime.roomCommunicators.delete(roomId);
                arenaRuntime.roomUpdaters.delete(roomId);
            }
            multiRoom.leave(roomId);
        };

        const closeSystemRoom = async (
            roomId: string,
            systemRoom?: ReturnType<typeof multiRoom.join>,
            arenaRuntime?: ArenaRealmRuntime,
        ): Promise<void> => {
            if (world.entities.has(roomId)) {
                log.info(`Closing empty system room: ${roomId}`);
                const systemEntity = world.entities.get(roomId);
                world.entities.delete(roomId);
                const system = systemEntity?.components.get(SystemComponent);
                if (system) {
                    try {
                        await system.removeAllPlugins();
                    } catch (e) {
                        log.warn(`Error cleaning up plugins for empty system ${roomId}:`, e);
                    }
                }
            }
            // Only detach room subscriptions and MultiRoom membership if no
            // new peer arrived while plugins were tearing down.
            detachSystemRoomIfStillEmpty(roomId, systemRoom, arenaRuntime);
        };

        const detachSystemRoomIfStillEmpty = (
            roomId: string,
            systemRoom?: ReturnType<typeof multiRoom.join>,
            arenaRuntime?: ArenaRealmRuntime,
        ) => {
            const roomEmpty = !systemRoom || [...systemRoom.peers.current.value]
                .every(v => systemRoom.servers.value.has(v));
            const arenaInactive = !arenaRuntime
                || (!arenaRuntime.activated && !hasAnyArenaPeer(arenaRuntime));
            if (roomEmpty && arenaInactive) {
                detachSystemRoom(roomId, arenaRuntime);
            }
        };

        const attachSystemRoom = (
            roomId: string,
            systemId: string,
            realmMode?: RealmGameMode,
            initialForceSpawn = false,
        ) => {
            const persistentRealm = persistentArenaRealmFor(systemId, realmMode);
            const arenaRuntime = persistentRealm ? arenaRuntimes[persistentRealm] : undefined;
            if (attachedRooms.has(roomId)) {
                if (initialForceSpawn && arenaRuntime) {
                    arenaRuntime.roomUpdaters.get(roomId)?.('spawn');
                }
                return;
            }
            attachedRooms.add(roomId);
            const systemRoom = multiRoom.join(roomId);
            if (arenaRuntime) {
                arenaRuntime.roomCommunicators.set(roomId, systemRoom);
            }

            const enqueueRoomUpdate = (forceAction?: 'spawn' | 'teardown') => {
                const previous = roomLifecycleChains.get(roomId) ?? Promise.resolve();
                const next = previous.then(async () => {
                    if (arenaRuntime) {
                        if (forceAction === 'teardown') {
                            if (!hasAnyArenaPeer(arenaRuntime)) {
                                await closeSystemRoom(roomId, systemRoom, arenaRuntime);
                            }
                            return;
                        }
                        const anyArenaPeer = hasAnyArenaPeer(arenaRuntime);
                        if (anyArenaPeer) {
                            arenaRuntime.activated = true;
                            cancelArenaIdleShutdown(arenaRuntime);
                        } else if (arenaRuntime.activated) {
                            scheduleArenaIdleShutdown(arenaRuntime);
                        }

                        const shouldKeepAlive = forceAction === 'spawn'
                            || anyArenaPeer
                            || arenaRuntime.activated;
                        if (!shouldKeepAlive) {
                            await closeSystemRoom(roomId, systemRoom, arenaRuntime);
                            return;
                        }
                        if (!world.entities.has(roomId)) {
                            const system = makeSystem(
                                systemId,
                                gameData,
                                playerStore,
                                compatibilityProfile ?? 'modern',
                            );
                            system.resources.set(
                                ConquestMatchControllerResource,
                                arenaRuntime.controller,
                            );
                            system.resources.set(
                                ConquestBotTransferQueueResource,
                                arenaRuntime.transferQueue,
                            );
                            system.resources.set(
                                ServerReconciliationResource,
                                serverReconciliation,
                            );
                            system.resources.set(RealmModeResource, arenaRuntime.realm);

                            log.info(`Spawned persistent ${arenaRuntime.realm} room: ${roomId}`);
                            await system.addPlugin(multiplayer(
                                systemRoom,
                                message => `System ${roomId}: ${message}`,
                                { beforePeerLeave: (peer, w) => captureAndFlushDisconnectedPeer(w, peer) },
                            ));
                            await system.addPlugin(ServerSystemPlugin);
                            if (!arenaRuntime.activated && !hasAnyArenaPeer(arenaRuntime)) {
                                await system.removeAllPlugins();
                                detachSystemRoomIfStillEmpty(roomId, systemRoom, arenaRuntime);
                                return;
                            }
                            world.entities.set(roomId, new Entity()
                                .addComponent(SystemComponent, system));
                            system.step();
                        }
                        return;
                    }

                    const currentPeers = systemRoom.peers.current.value;
                    // Delete non-Arena systems that have no (non-server) peers.
                    const empty = [...currentPeers].every(v => systemRoom.servers.value.has(v));
                    if (empty) {
                        await closeSystemRoom(roomId, systemRoom);
                    } else {
                        // Create the system if it doesn't exist yet.
                        if (!world.entities.has(roomId)) {
                            const system = makeSystem(
                                systemId,
                                gameData,
                                playerStore,
                                compatibilityProfile ?? 'modern',
                            );
                            system.resources.set(
                                ConquestMatchControllerResource,
                                arenaRuntimes.conquest.controller,
                            );
                            system.resources.set(
                                ConquestBotTransferQueueResource,
                                arenaRuntimes.conquest.transferQueue,
                            );
                            system.resources.set(
                                ServerReconciliationResource,
                                serverReconciliation,
                            );
                            if (realmMode) {
                                system.resources.set(RealmModeResource, realmMode);
                            }

                            log.info(`Spawned system room: ${roomId}`);
                            await system.addPlugin(multiplayer(
                                systemRoom,
                                message => `System ${roomId}: ${message}`,
                                { beforePeerLeave: (peer, w) => captureAndFlushDisconnectedPeer(w, peer) },
                            ));
                            await system.addPlugin(ServerSystemPlugin);
                            // Re-check emptiness after async plugin build in case the peer
                            // already disconnected while the room was initializing.
                            const stillEmpty = [...systemRoom.peers.current.value]
                                .every(v => systemRoom.servers.value.has(v));
                            if (stillEmpty) {
                                await system.removeAllPlugins();
                                detachSystemRoomIfStillEmpty(roomId, systemRoom);
                                return;
                            }
                            world.entities.set(roomId, new Entity()
                                .addComponent(SystemComponent, system));
                            // Kick off MakePlanetsSystem immediately so the room's planets
                            // are populated before answering the first requestState.
                            system.step();
                        }
                    }
                }).catch(e => {
                    log.warn(`Room lifecycle error for ${roomId}:`, e);
                }).finally(() => {
                    if (roomLifecycleChains.get(roomId) === next && !attachedRooms.has(roomId)) {
                        roomLifecycleChains.delete(roomId);
                    }
                });
                roomLifecycleChains.set(roomId, next);
            };

            if (arenaRuntime) {
                arenaRuntime.roomUpdaters.set(roomId, enqueueRoomUpdate);
            }

            roomPeerSubscriptions.set(
                roomId,
                systemRoom.peers.current.subscribe(() => {
                    enqueueRoomUpdate();
                }),
            );
            if (initialForceSpawn && arenaRuntime) {
                enqueueRoomUpdate('spawn');
            }
        };

        const ensureAllArenaRoomsAlive = (realm: ArenaRealmMode) => {
            const runtime = arenaRuntimes[realm];
            runtime.activated = true;
            cancelArenaIdleShutdown(runtime);
            const targetSystems = realm === 'ffa_mega'
                ? [CONQUEST_SOL_SYSTEM]
                : CONQUEST_CORRIDOR_SYSTEMS;
            for (const sysId of targetSystems) {
                if (!validSystems.has(sysId)) {
                    continue;
                }
                const targetRoomId = realmRoomId(realm, sysId);
                attachSystemRoom(targetRoomId, sysId, realm, true);
            }
        };

        const persistTimer = arenaStateStore
            ? setInterval(() => {
                const now = wallClockNow();
                for (const realm of ARENA_REALM_MODES) {
                    const runtime = arenaRuntimes[realm];
                    if (isFfaRuleset(realm) && runtime.activated) {
                        persistArenaRuntime(runtime, now);
                    }
                }
            }, ARENA_PERSIST_INTERVAL_MS)
            : undefined;
        (persistTimer as { unref?: () => void } | undefined)?.unref?.();

        world.resources.set(ServerCleanupResource, () => {
            if (persistTimer !== undefined) {
                clearInterval(persistTimer);
            }
            for (const sub of roomPeerSubscriptions.values()) {
                sub.unsubscribe();
            }
            roomPeerSubscriptions.clear();
            attachedRooms.clear();
            roomLifecycleChains.clear();
            const now = wallClockNow();
            for (const realm of ARENA_REALM_MODES) {
                cancelArenaIdleShutdown(arenaRuntimes[realm]);
                if (isFfaRuleset(realm) && arenaRuntimes[realm].activated) {
                    persistArenaRuntime(arenaRuntimes[realm], now);
                }
            }
        });

        multiRoom.roomJoined.subscribe(({ room, peer }) => {
            if (room === 'main room' || peer === communicator.uuid || communicator.servers.value.has(peer)) {
                return;
            }
            const parsed = parseRealmRoomId(room);
            if (!validSystems.has(parsed.systemId)) {
                log.warn(`Ignoring room join from peer ${peer} for unknown system room "${room}" (parsed systemId="${parsed.systemId}")`);
                return;
            }
            const persistentRealm = persistentArenaRealmFor(parsed.systemId, parsed.gameMode);
            if (persistentRealm) {
                ensureAllArenaRoomsAlive(persistentRealm);
                return;
            }
            attachSystemRoom(room, parsed.systemId, parsed.gameMode);
        });

        // Auto-warm configured Arena realms (e.g. ffa_mega on production boot) so
        // bots populate and upgrade immediately, then hibernate cleanly with all
        // progress saved on disk if no human connects during the warm-up window.
        const autoWarmRealms = world.resources.get(ArenaAutoWarmRealmsResource) ?? [];
        for (const realm of autoWarmRealms) {
            if (!isArenaRealmMode(realm)) {
                continue;
            }
            ensureAllArenaRoomsAlive(realm);
            if (!hasAnyArenaPeer(arenaRuntimes[realm])) {
                scheduleArenaIdleShutdown(arenaRuntimes[realm]);
            }
            log.info(`Auto-warming persistent ${realm} world on server startup`);
        }
    },
    remove(world) {
        world.resources.get(ServerCleanupResource)?.();
        world.resources.delete(ServerCleanupResource);
        world.resources.delete(ArenaRealmHandlesResource);
    },
}
