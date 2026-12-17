import { Resource } from 'nova_ecs/resource';
import { resourceId, sameResourceId } from '../common/resource_id';
import { hasMissionBit, type PlayerState, setMissionBit } from './player_state';

export interface RevisionCommitter {
    readonly retired: boolean;
    readonly balance: { revision: number };
    commit(): void;
}

export type StellarChange =
    | { id: string; destroyed: true; regenAt?: number }
    | { id: string; destroyed: false };

type PendingBit = { value: boolean; revision?: number };
type PendingStellar =
    | { destroyed: true; regenAt?: number; revision?: number }
    | { destroyed: false; revision?: number };

function commitRevision(authority: RevisionCommitter | undefined): number | undefined {
    if (!authority || authority.retired) return undefined;
    authority.commit();
    return authority.balance.revision;
}

function getOrCreateMap<K, V>(outer: Map<string, Map<K, V>>, owner: string): Map<K, V> {
    let inner = outer.get(owner);
    if (!inner) { inner = new Map(); outer.set(owner, inner); }
    return inner;
}

function isAcknowledged(revision: number | undefined, remoteRevision: number | undefined,
    matchesFallback: () => boolean): boolean {
    return revision !== undefined ? (remoteRevision ?? -1) >= revision : matchesFallback();
}

/** Copy with overrides, keeping the non-enumerable freeSpace getter. */
export function withPlayerStateOverrides(state: PlayerState, overrides: Partial<PlayerState>): PlayerState {
    const copy = { ...state, ...overrides } as PlayerState;
    const freeSpace = Object.getOwnPropertyDescriptor(state, 'freeSpace');
    if (freeSpace?.get) Object.defineProperty(copy, 'freeSpace', freeSpace);
    return copy;
}

function stellarMatches(destroyedStellars: readonly string[],
    stellarRegen: Readonly<Record<string, number>> | undefined, id: string, entry: PendingStellar): boolean {
    const destroyed = destroyedStellars.some(stellar => sameResourceId(stellar, id));
    if (destroyed !== entry.destroyed) return false;
    if (!entry.destroyed) return true;
    const regenKey = Object.keys(stellarRegen ?? {}).find(key => sameResourceId(key, id));
    return (regenKey === undefined ? undefined : stellarRegen![regenKey]) === entry.regenAt;
}

type MissionEntry = PlayerState['activeMissions'][number];
type ShipGoalProgress = NonNullable<MissionEntry['shipGoalProgress']>;

function missionEntryKey(entry: MissionEntry): string {
    return entry.missionUuid ?? `${entry.missionId}:${entry.acceptedDate ?? 0}`;
}

function progressEquals(a: ShipGoalProgress | undefined, b: ShipGoalProgress | undefined): boolean {
    if (a === b) return true;
    if (!a || !b) return false;
    return a.goal === b.goal && a.total === b.total
        && a.destroyed === b.destroyed && a.disabled === b.disabled
        && a.boarded === b.boarded && a.observed === b.observed && a.lost === b.lost
        && a.completed === b.completed && a.shipDoneApplied === b.shipDoneApplied;
}

function mergeShipGoalProgress(owner: ShipGoalProgress | undefined,
    server: ShipGoalProgress | undefined): ShipGoalProgress | undefined {
    if (!server) return owner;
    if (!owner) return server;
    if (server.goal !== owner.goal || server.total !== owner.total) return owner;
    return {
        ...owner,
        destroyed: Math.max(owner.destroyed, server.destroyed),
        disabled: Math.max(owner.disabled, server.disabled),
        boarded: Math.max(owner.boarded, server.boarded),
        observed: Math.max(owner.observed, server.observed),
        lost: Math.max(owner.lost, server.lost),
        completed: owner.completed || server.completed,
        shipDoneApplied: owner.shipDoneApplied || server.shipDoneApplied,
    };
}

/**
 * Per-server / per-world store for mission bits and stellar destructions the
 * server authored that the owning client has not yet acknowledged.
 */
export class ServerReconciliationStore {
    private readonly serverMissionBits = new Map<string, Map<number, PendingBit>>();
    private readonly serverStellars = new Map<string, Map<string, PendingStellar>>();
    private readonly playerStateEchoes = new Set<string>();

    /** True once after an owner write had server mission progress merged in. */
    takePlayerStateEcho(owner: string): boolean {
        return this.playerStateEchoes.delete(owner);
    }

    /** Clear pending server-authored reconciliation state (for one owner, or all). */
    clear(owner?: string): void {
        if (owner === undefined) {
            this.serverMissionBits.clear();
            this.serverStellars.clear();
            this.playerStateEchoes.clear();
            return;
        }
        this.serverMissionBits.delete(owner);
        this.serverStellars.delete(owner);
        this.playerStateEchoes.delete(owner);
    }

    /**
     * Remember server-authored mission bit changes until the owner has seen them.
     * With a combat authority the change is stamped with a fresh ledger revision;
     * without an authority (tests, legacy stores) echoing the value acknowledges it.
     */
    recordServerMissionBits(owner: string, authority: RevisionCommitter | undefined,
        changes: Iterable<readonly [number, boolean]>): void {
        const list = [...changes];
        if (list.length === 0) return;
        const revision = commitRevision(authority);
        const pending = getOrCreateMap(this.serverMissionBits, owner);
        for (const [bit, value] of list) pending.set(bit, { value, revision });
    }

    /**
     * Remember a server-authored stellar destruction (or regeneration) until the
     * owner has seen it: a stale full PlayerState from the owner must not
     * resurrect a stellar it destroyed or drop its regeneration date.
     */
    recordServerStellarChanges(owner: string, authority: RevisionCommitter | undefined,
        changes: Iterable<StellarChange>): void {
        const list = [...changes];
        if (list.length === 0) return;
        const revision = commitRevision(authority);
        const pending = getOrCreateMap(this.serverStellars, owner);
        for (const change of list) {
            pending.set(resourceId(change.id), change.destroyed
                ? { destroyed: true, regenAt: change.regenAt, revision }
                : { destroyed: false, revision });
        }
    }

    /** A server-recorded destruction the owner has not acknowledged yet. */
    hasPendingServerDestruction(owner: string, planetId: string): boolean {
        for (const [id, entry] of this.serverStellars.get(owner) ?? []) {
            if (entry.destroyed && sameResourceId(id, planetId)) return true;
        }
        return false;
    }

    private mergeServerStellars(merged: PlayerState, owner: string,
        remoteRevision: number | undefined): Pick<PlayerState, 'destroyedStellars' | 'stellarRegen'> | undefined {
        const pending = this.serverStellars.get(owner);
        if (!pending) return undefined;
        let destroyedStellars = merged.destroyedStellars;
        let stellarRegen = merged.stellarRegen;
        let changed = false;
        for (const [id, entry] of pending) {
            if (isAcknowledged(entry.revision, remoteRevision, () =>
                stellarMatches(merged.destroyedStellars, merged.stellarRegen, id, entry))) {
                pending.delete(id);
                continue;
            }
            if (stellarMatches(destroyedStellars, stellarRegen, id, entry)) continue;
            changed = true;
            destroyedStellars = destroyedStellars.filter(stellar => !sameResourceId(stellar, id));
            const schedule = Object.fromEntries(
                Object.entries(stellarRegen ?? {}).filter(([key]) => !sameResourceId(key, id)));
            if (entry.destroyed) {
                destroyedStellars = [...destroyedStellars, id];
                if (entry.regenAt !== undefined) schedule[id] = entry.regenAt;
            }
            stellarRegen = schedule;
        }
        if (pending.size === 0) this.serverStellars.delete(owner);
        return changed ? { destroyedStellars, stellarRegen } : undefined;
    }

    /**
     * Special-ship goal progress is recorded by the server, while the owner keeps
     * authoring the rest of its PlayerState and may send a complete copy taken
     * before the server's write. Goal counters are monotonic, so keep the larger
     * of each; a mission the server failed cannot be revived by a stale write.
     * Entries the owner removed (completed/aborted on landing) stay removed.
     */
    mergeServerMissionProgress(local: PlayerState, merged: PlayerState,
        owner: string, remoteRevision: number | undefined): PlayerState {
        const localEntries = new Map(
            (local.activeMissions ?? []).map(entry => [missionEntryKey(entry), entry] as const));
        let activeMissions = merged.activeMissions;
        (activeMissions ?? []).forEach((entry, index) => {
            const server = localEntries.get(missionEntryKey(entry));
            if (!server) return;
            const failed = server.state === 'failed' && entry.state === 'active';
            const progress = mergeShipGoalProgress(entry.shipGoalProgress, server.shipGoalProgress);
            if (!failed && progressEquals(progress, entry.shipGoalProgress)) return;
            if (activeMissions === merged.activeMissions) activeMissions = [...activeMissions];
            activeMissions[index] = {
                ...entry,
                ...(failed ? { state: 'failed' as const } : {}),
                ...(progress ? { shipGoalProgress: progress } : {}),
            };
        });

        let missionBits = merged.missionBits;
        const pending = this.serverMissionBits.get(owner);
        if (pending) {
            for (const [bit, { value, revision }] of pending) {
                if (isAcknowledged(revision, remoteRevision, () => hasMissionBit(missionBits, bit) === value)) {
                    pending.delete(bit);
                    continue;
                }
                if (hasMissionBit(missionBits, bit) !== value) {
                    if (missionBits === merged.missionBits) missionBits = [...missionBits];
                    setMissionBit(missionBits, bit, value);
                }
            }
            if (pending.size === 0) this.serverMissionBits.delete(owner);
        }

        const stellars = this.mergeServerStellars(merged, owner, remoteRevision);
        if (activeMissions === merged.activeMissions && missionBits === merged.missionBits && !stellars) {
            return merged;
        }
        // The merged value becomes the replication baseline without being sent,
        // so the owner would keep its stale copy. Ask the server to echo it.
        this.playerStateEchoes.add(owner);
        return withPlayerStateOverrides(merged, { activeMissions, missionBits, ...stellars });
    }
}

export const ServerReconciliationResource =
    new Resource<ServerReconciliationStore>('ServerReconciliationResource');

const defaultReconciliationStore = new ServerReconciliationStore();

/** True once after an owner write had server mission progress merged in. */
export function takePlayerStateEcho(
    owner: string,
    store: ServerReconciliationStore = defaultReconciliationStore,
): boolean {
    return store.takePlayerStateEcho(owner);
}

/** Clear pending server-authored reconciliation state (for one owner, or all). */
export function clearServerReconciliation(
    owner?: string,
    store: ServerReconciliationStore = defaultReconciliationStore,
): void {
    store.clear(owner);
}

export function recordServerMissionBits(
    owner: string,
    authority: RevisionCommitter | undefined,
    changes: Iterable<readonly [number, boolean]>,
    store: ServerReconciliationStore = defaultReconciliationStore,
): void {
    store.recordServerMissionBits(owner, authority, changes);
}

export function recordServerStellarChanges(
    owner: string,
    authority: RevisionCommitter | undefined,
    changes: Iterable<StellarChange>,
    store: ServerReconciliationStore = defaultReconciliationStore,
): void {
    store.recordServerStellarChanges(owner, authority, changes);
}

/** A server-recorded destruction the owner has not acknowledged yet. */
export function hasPendingServerDestruction(
    owner: string,
    planetId: string,
    store: ServerReconciliationStore = defaultReconciliationStore,
): boolean {
    return store.hasPendingServerDestruction(owner, planetId);
}

export function mergeServerMissionProgress(
    local: PlayerState,
    merged: PlayerState,
    owner: string,
    remoteRevision: number | undefined,
    store: ServerReconciliationStore = defaultReconciliationStore,
): PlayerState {
    return store.mergeServerMissionProgress(local, merged, owner, remoteRevision);
}
