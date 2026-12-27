import * as crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import * as t from 'io-ts';
import {
    clonePlanetHangar,
    clonePlayerState,
    createInitialPlayerState,
    PersistentPlayerStateCodec,
    PlayerSnapshot,
    PlayerSnapshotCodec,
    toPersistentPlayerState,
} from '../nova_plugin/player_state';
import { PlayerRevisionConflictError } from '../nova_plugin/player_state';
import type {
    PersistentPlayerState,
    PilotDirectoryEntry,
    PlayerQuarantine,
    PlayerStorePort,
} from '../nova_plugin/player_state';
import {
    CURRENT_PLAYER_RECORD_SCHEMA_VERSION,
    migratePlayerRecord,
} from '../nova_plugin/player_state_migrations';

import { CombatResources, CombatResourcesCodec, copyCombatResources } from '../nova_plugin/combat_resources';
export { PlayerRevisionConflictError };
import { EncodedEntity } from 'nova_ecs/plugins/serializer_plugin';
import { isArenaMode } from '../nova_plugin/conquest_config';
import { trimExcessNonMissionCargo } from '../nova_plugin/escort_terms';
import { ALL_REALM_MODES, normalizeRealmMode, type RealmGameMode } from '../nova_plugin/realm';

const PLAYER_DATA_DIRECTORY = 'NovaJS-data';
const PLAYER_DATA_FILE = 'players.json';
const PLAYER_SAVE_DEBOUNCE_MS = 1_500;
export const MAX_PLAYER_SNAPSHOTS = 10;

/**
 * Deterministic, non-secret public pilot identifier derived from a pilot's
 * secret persistent auth token via SHA-256. Safe to expose in public endpoints
 * like `/api/galaxy/pilots`.
 */
export function publicPilotId(token: string): string {
    return crypto.createHash('sha256')
        .update(`novajs-pilot:${token}`)
        .digest('hex')
        .slice(0, 16);
}

export interface StoredPlayer extends PersistentPlayerState {
    schemaVersion: typeof CURRENT_PLAYER_RECORD_SCHEMA_VERSION;
    savedAt?: number;
    ship?: EncodedEntity;
    snapshots: PlayerSnapshot[];
    /**
     * Incremented on every accepted write. A writer that saw an older
     * revision is refusing to be the one that overwrites newer progress.
     */
    revision?: number;
}



const StoredPlayerCodec = t.intersection([
    PersistentPlayerStateCodec,
    t.type({
        schemaVersion: t.literal(CURRENT_PLAYER_RECORD_SCHEMA_VERSION),
        snapshots: t.array(PlayerSnapshotCodec),
    }),
    t.partial({
        savedAt: t.number,
        ship: EncodedEntity,
        revision: t.number,
    }),
]);

function defaultPlayerDataPath() {
    const configured = process.env.NOVA_PLAYER_DATA
        ?? path.join(os.homedir(), PLAYER_DATA_DIRECTORY, PLAYER_DATA_FILE);
    return configured.startsWith('~/')
        ? path.join(os.homedir(), configured.slice(2))
        : path.resolve(configured);
}

function initialPlayerState(
    state: PersistentPlayerState = createInitialPlayerState(),
): StoredPlayer {
    return {
        ...state,
        schemaVersion: CURRENT_PLAYER_RECORD_SCHEMA_VERSION,
        snapshots: [],
    };
}

/**
 * Builds the state for a brand-new pilot, e.g. from the default chär
 * resource. Game data is parsed after the store is created, so the server
 * installs this later with setStartingStateFactory.
 */
export type StartingStateFactory =
    () => PersistentPlayerState | Promise<PersistentPlayerState>;

function cloneEncodedEntity(ship: EncodedEntity): EncodedEntity {
    return structuredClone(ship);
}

export function extractEncodedShipId(ship: EncodedEntity): string | undefined {
    for (const [name, value] of ship.components) {
        if ((name === 'Ship' || name === 'ShipComponent')
            && value && typeof value === 'object'
            && 'id' in value && typeof (value as { id?: unknown }).id === 'string') {
            return (value as { id: string }).id;
        }
    }
    return undefined;
}

function cloneSnapshot(snapshot: PlayerSnapshot): PlayerSnapshot {
    return {
        ...snapshot,
        state: clonePlayerState(snapshot.state),
        ...(snapshot.ship === undefined
            ? {}
            : { ship: cloneEncodedEntity(snapshot.ship) }),
    };
}

function clonePlayer(player: StoredPlayer): StoredPlayer {
    return {
        ...player,
        ...clonePlayerState(player),
        ...(player.ship === undefined
            ? {}
            : { ship: cloneEncodedEntity(player.ship) }),
        snapshots: player.snapshots.map(cloneSnapshot),
    };
}

function normalizePlayer(
    player: t.TypeOf<typeof StoredPlayerCodec>,
): StoredPlayer {
    const state = toPersistentPlayerState(player);
    return {
        ...state,
        schemaVersion: CURRENT_PLAYER_RECORD_SCHEMA_VERSION,
        ...(player.savedAt === undefined ? {} : { savedAt: player.savedAt }),
        ...(player.ship === undefined
            ? {}
            : { ship: cloneEncodedEntity(player.ship) }),
        snapshots: (player.snapshots ?? []).map(cloneSnapshot),
        ...(player.revision === undefined
            ? {}
            : { revision: player.revision }),
    };
}

export class PlayerRecordQuarantinedError extends Error {
    constructor(readonly token: string) {
        super(`Player record '${publicPilotId(token)}' is quarantined`);
    }
}

export class PlayerDataFileQuarantinedError extends Error {
    constructor(readonly filePath: string) {
        super(`Player data file '${filePath}' is quarantined`);
    }
}

/**
 * Debounced JSON persistence for player state.
 *
 * The file is replaced with rename(2) after every debounce window. The
 * in-memory map is keyed by the client-provided persistent token; transport
 * peer IDs are tracked separately and are never written as player identity.
 */
function cloneInstalledOutfitsRecord(
    record: Readonly<Record<string, number>> | undefined,
): Record<string, number> {
    const out: Record<string, number> = {};
    if (!record) return out;
    for (const [id, raw] of Object.entries(record)) {
        if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) {
            out[id] = raw;
        }
    }
    return out;
}

export class PlayerStore implements PlayerStorePort {
    readonly filePath: string;
    readonly ready: Promise<void>;
    private players = new Map<string, StoredPlayer>();
    // A flight save may rebase over combat-only revisions, never another
    // whole-state writer (reconnect, snapshot restore, or pilot replacement).
    private lastWholeStateRevision = new Map<string, number>();
    private lastServerHoldsRevision = new Map<string, number>();
    private quarantinedPlayers = new Map<string, unknown>();
    private peerTokens = new Map<string, string>();
    private saveTimer?: NodeJS.Timeout;
    private writePromise: Promise<void> = Promise.resolve();
    private dirty = false;
    private fileQuarantined = false;
    private snapshotSequence = 0;

    constructor(filePath = defaultPlayerDataPath(),
        private startingStateFactory?: StartingStateFactory) {
        this.filePath = path.resolve(filePath);
        this.ready = this.load();
    }

    setStartingStateFactory(factory: StartingStateFactory | undefined): void {
        this.startingStateFactory = factory;
    }

    /** A detached new-pilot state; never fails, falling back to defaults. */
    async startingState(): Promise<PersistentPlayerState> {
        if (this.startingStateFactory) {
            try {
                return toPersistentPlayerState(await this.startingStateFactory());
            } catch (error) {
                console.error('New pilot factory failed; using defaults', error);
            }
        }
        return toPersistentPlayerState(createInitialPlayerState());
    }

    private async load() {
        await fs.mkdir(path.dirname(this.filePath), { recursive: true });
        let serialized: string;
        try {
            serialized = await fs.readFile(this.filePath, 'utf8');
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
                throw error;
            }
            await this.writeFile();
            return;
        }

        let raw: unknown;
        try {
            raw = JSON.parse(serialized) as unknown;
        } catch {
            this.fileQuarantined = true;
            console.error(`Quarantining invalid player data file `
                + `'${this.filePath}'`);
            return;
        }
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            this.fileQuarantined = true;
            console.error(`Quarantining invalid player data file `
                + `'${this.filePath}'`);
            return;
        }

        for (const [token, value] of Object.entries(raw)) {
            const pilotRef = publicPilotId(token);
            const migration = migratePlayerRecord(value);
            if (migration.kind === 'future') {
                console.error(`Quarantining player record '${pilotRef}': `
                    + `schema version ${migration.version} is newer than `
                    + `${CURRENT_PLAYER_RECORD_SCHEMA_VERSION}`);
                this.quarantinedPlayers.set(token, value);
                continue;
            }
            if (migration.kind === 'invalid-version'
                || !migration.value
                || typeof migration.value !== 'object'
                || Array.isArray(migration.value)) {
                console.warn(`Quarantining invalid player record '${pilotRef}'`);
                this.quarantinedPlayers.set(token, value);
                continue;
            }
            const migrated = migration.value as Record<string, unknown>;
            const snapshots: PlayerSnapshot[] = [];
            if (Array.isArray(migrated.snapshots)) {
                for (const [index, snapshot] of
                    migrated.snapshots.entries()) {
                    const decodedSnapshot =
                        PlayerSnapshotCodec.decode(snapshot);
                    if (decodedSnapshot._tag === 'Right') {
                        snapshots.push(cloneSnapshot(decodedSnapshot.right));
                    } else {
                        console.warn(`Dropping invalid snapshot ${index} `
                            + `from player record '${pilotRef}'`);
                    }
                }
            }
            const decoded = StoredPlayerCodec.decode({
                ...migrated,
                snapshots: Array.isArray(migrated.snapshots)
                    ? snapshots
                    : migrated.snapshots,
            });
            if (decoded._tag === 'Right') {
                this.players.set(token, normalizePlayer(decoded.right));
            } else {
                console.warn(`Quarantining invalid player record '${pilotRef}'`);
                this.quarantinedPlayers.set(token, value);
            }
        }
    }

    async get(token: string): Promise<StoredPlayer | undefined> {
        await this.ready;
        const player = this.players.get(token);
        return player ? clonePlayer(player) : undefined;
    }

    async getOrCreate(token: string): Promise<StoredPlayer> {
        await this.ready;
        this.assertWritable(token);
        if (!this.players.has(token)) {
            const starting = await this.startingState();
            this.assertWritable(token);
            if (!this.players.has(token)) {
                this.players.set(token, initialPlayerState(starting));
                this.scheduleSave();
            }
        }
        let player = this.players.get(token);
        if (!player) {
            player = initialPlayerState();
            this.players.set(token, player);
            this.scheduleSave();
        }
        return clonePlayer(player);
    }

    /**
     * Persists a pilot's state. Pass `expectedRevision` to make the write
     * conditional: it is rejected if another writer has saved since that
     * revision was read.
     */
    save(token: string, state: PersistentPlayerState, ship?: EncodedEntity,
        expectedRevision?: number): Promise<number> {
        return this.saveState(token, state, ship, expectedRevision, false);
    }

    saveFlightState(token: string, state: PersistentPlayerState,
        expectedRevision?: number): Promise<number> {
        return this.saveState(token, state, undefined, expectedRevision, true);
    }

    private async saveState(token: string, state: PersistentPlayerState,
        ship: EncodedEntity | undefined, expectedRevision: number | undefined,
        rebaseCombat: boolean): Promise<number> {
        const persistedState = toPersistentPlayerState(state);
        await this.ready;
        this.assertWritable(token);
        const previous = this.players.get(token);
        const revision = previous?.revision ?? 0;
        if (expectedRevision !== undefined && expectedRevision !== revision) {
            const onlyCombatWrites = expectedRevision < revision
                && expectedRevision >= (this.lastWholeStateRevision.get(token) ?? revision);
            if (!rebaseCombat || !onlyCombatWrites) {
                throw new PlayerRevisionConflictError(expectedRevision, revision);
            }
        }
        if (rebaseCombat && previous?.combatResources
            && persistedState.combatResources?.revision !== previous.combatResources.revision) {
            // The pending flight snapshot predates an authoritative spend or
            // escort mutation. Keep mission progress, not stale balances.
            persistedState.credits = previous.credits;
            if (previous.escorts !== undefined) {
                persistedState.escorts = previous.escorts.map(e => ({ ...e }));
                persistedState.cargoCapacity = previous.cargoCapacity;
            }
            const holdsRev = this.lastServerHoldsRevision.get(token);
            const incomingRev = persistedState.combatResources?.revision ?? -1;
            if (holdsRev !== undefined && incomingRev < holdsRev) {
                persistedState.holds = previous.holds.map(hold => ({ ...hold }));
            } else if (previous.escorts !== undefined) {
                persistedState.holds = trimExcessNonMissionCargo(
                    persistedState.holds,
                    persistedState.cargoCapacity,
                ).holds;
            }
        }
        // Whole-state saves are a legacy client projection, not authority to
        // mint ammo/fuel, switch realms, or erase a ledger established by the server.
        if (previous !== undefined) {
            persistedState.gameMode = normalizeRealmMode(previous.gameMode);
        }
        if (previous?.combatResources) {
            persistedState.combatResources = copyCombatResources(previous.combatResources);
            persistedState.fuel = previous.combatResources.fuel;
            persistedState.shipId = previous.combatResources.shipId;
            if (isArenaMode(previous)) {
                persistedState.credits = previous.credits;
                persistedState.kills = previous.kills;
                persistedState.holds = previous.holds.map(hold => ({ ...hold }));
                persistedState.cargoCapacity = previous.cargoCapacity;
                persistedState.gameDate = previous.gameDate;
                if (previous.escorts !== undefined) {
                    persistedState.escorts = previous.escorts.map(e => ({ ...e }));
                } else {
                    delete persistedState.escorts;
                }
                if (previous.installedOutfits !== undefined) {
                    persistedState.installedOutfits = cloneInstalledOutfitsRecord(previous.installedOutfits);
                } else {
                    delete persistedState.installedOutfits;
                }
            }
            if (previous.planetHangar !== undefined) {
                persistedState.planetHangar = clonePlanetHangar(previous.planetHangar);
            } else {
                delete persistedState.planetHangar;
            }
        } else {
            delete persistedState.combatResources;
        }
        const next = revision + 1;
        this.players.set(token, {
            ...persistedState,
            schemaVersion: CURRENT_PLAYER_RECORD_SCHEMA_VERSION,
            savedAt: Date.now(),
            snapshots: previous?.snapshots.map(cloneSnapshot) ?? [],
            ...(ship === undefined ? { ship: previous?.ship } : { ship }),
            revision: next,
        });
        this.lastWholeStateRevision.set(token, next);
        this.scheduleSave();
        return next;
    }

    async startNewPilot(
        token: string,
        metadata: Pick<PersistentPlayerState, 'pilotName' | 'shipName' | 'gender'> & Partial<Pick<PersistentPlayerState, 'gameMode' | 'conquestFaction'>>,
    ): Promise<void> {
        await this.ready;
        this.assertWritable(token);
        const starting = await this.startingState();
        this.assertWritable(token);
        const previous = this.players.get(token);
        this.players.set(token, {
            ...initialPlayerState(starting),
            pilotName: metadata.pilotName,
            shipName: metadata.shipName,
            gender: metadata.gender,
            ...(metadata.gameMode ? { gameMode: metadata.gameMode } : {}),
            ...(metadata.conquestFaction ? { conquestFaction: metadata.conquestFaction } : {}),
            snapshots: previous?.snapshots.map(cloneSnapshot) ?? [],
            revision: (previous?.revision ?? 0) + 1,
        });
        this.lastWholeStateRevision.set(token, (previous?.revision ?? 0) + 1);
        this.lastServerHoldsRevision.delete(token);
        this.scheduleSave();
    }

    async listAllPlayers(): Promise<Array<{ token: string; state: StoredPlayer }>> {
        await this.ready;
        const entries: Array<{ token: string; state: StoredPlayer }> = [];
        for (const [token, player] of this.players) {
            entries.push({ token, state: clonePlayer(player) });
        }
        return entries;
    }

    /**
     * Authoritative admin round-reset write for a single pilot. Replaces the
     * pilot's state, combat resources, and clears any cached ship entity while
     * bumping the whole-state revision so stale flight snapshots cannot overwrite it.
     */
    async resetPilotForRound(
        token: string,
        state: PersistentPlayerState,
        balance: CombatResources,
    ): Promise<number> {
        await this.ready;
        this.assertWritable(token);
        const persisted = toPersistentPlayerState(state);
        const previous = this.players.get(token);
        const nextRevision = (previous?.revision ?? 0) + 1;
        persisted.combatResources = copyCombatResources(balance);
        persisted.fuel = balance.fuel;
        persisted.shipId = balance.shipId;
        delete persisted.planetHangar;
        this.players.set(token, {
            ...persisted,
            schemaVersion: CURRENT_PLAYER_RECORD_SCHEMA_VERSION,
            savedAt: Date.now(),
            snapshots: previous?.snapshots.map(cloneSnapshot) ?? [],
            revision: nextRevision,
        });
        this.lastWholeStateRevision.set(token, nextRevision);
        this.lastServerHoldsRevision.delete(token);
        this.scheduleSave();
        return nextRevision;
    }

    saveCombatResources(
        token: string,
        balance: CombatResources,
        credits?: number,
        holds?: PersistentPlayerState['holds'],
        planetHangar?: PersistentPlayerState['planetHangar'],
        gameMode?: PersistentPlayerState['gameMode'],
        escorts?: PersistentPlayerState['escorts'],
        cargoCapacity?: number,
        gameDate?: number,
        installedOutfits?: Record<string, number>,
        kills?: number,
    ): number {
        this.assertWritable(token);
        if (!CombatResourcesCodec.is(balance)) throw new Error('Invalid combat balances');
        if (credits !== undefined && (!Number.isFinite(credits) || credits < 0)) {
            throw new Error('Invalid combat transaction credits');
        }
        const existing = this.players.get(token);
        const player = existing ?? initialPlayerState();
        if (!existing && gameMode !== undefined) {
            player.gameMode = normalizeRealmMode(gameMode);
        }
        if (!this.lastWholeStateRevision.has(token)) {
            this.lastWholeStateRevision.set(token, player.revision ?? 0);
        }
        player.revision = (player.revision ?? 0) + 1;
        if (credits !== undefined) player.credits = credits;
        if (holds !== undefined) {
            player.holds = holds.map(hold => ({
                commodity: hold.commodity,
                tons: hold.tons,
                isMissionCargo: hold.isMissionCargo,
                ...(hold.originPlanetId !== undefined
                    ? { originPlanetId: hold.originPlanetId }
                    : {}),
                ...(hold.originSystemId !== undefined
                    ? { originSystemId: hold.originSystemId }
                    : {}),
            }));
            this.lastServerHoldsRevision.set(token, balance.revision);
        }
        if (escorts !== undefined) {
            player.escorts = escorts.map(contract => ({
                id: contract.id,
                shipId: contract.shipId,
                dailyPay: Math.max(0, Math.floor(contract.dailyPay)),
            }));
        }
        if (cargoCapacity !== undefined && Number.isFinite(cargoCapacity) && cargoCapacity >= 0) {
            player.cargoCapacity = Math.floor(cargoCapacity);
        }
        if (gameDate !== undefined && Number.isSafeInteger(gameDate)) {
            player.gameDate = gameDate;
        }
        if (installedOutfits !== undefined) {
            player.installedOutfits = cloneInstalledOutfitsRecord(installedOutfits);
        }
        if (kills !== undefined && Number.isFinite(kills) && kills >= 0) {
            player.kills = Math.floor(kills);
        }
        if (planetHangar !== undefined) {
            const cleanHangar = clonePlanetHangar(planetHangar);
            if (Object.keys(cleanHangar).length > 0) {
                player.planetHangar = cleanHangar;
            } else {
                delete player.planetHangar;
            }
        }
        player.combatResources = copyCombatResources(balance);
        player.fuel = balance.fuel;
        player.shipId = balance.shipId;
        this.players.set(token, player);
        this.scheduleSave();
        return player.revision;
    }

    /** The revision a writer must present to save over the current state. */
    async revision(token: string): Promise<number> {
        await this.ready;
        return this.players.get(token)?.revision ?? 0;
    }

    /**
     * Retain a complete pilot-state snapshot. Saving first means a snapshot
     * taken during landing is also the state returned by Continue.
     */
    async snapshot(
        token: string,
        state: PersistentPlayerState,
        ship?: EncodedEntity,
        reason: PlayerSnapshot['reason'] = 'landing',
    ): Promise<PlayerSnapshot> {
        const persistedState = toPersistentPlayerState(state);
        await this.save(token, persistedState, ship);
        const player = this.players.get(token);
        if (!player) {
            throw new Error(`Missing player ${publicPilotId(token)} after saving snapshot`);
        }
        const createdAt = Date.now();
        const snapshot: PlayerSnapshot = {
            id: `${createdAt}-${++this.snapshotSequence}`,
            createdAt,
            reason,
            state: clonePlayerState(persistedState),
            ...(ship === undefined
                ? {}
                : { ship: cloneEncodedEntity(ship) }),
        };
        player.snapshots = [
            ...player.snapshots,
            snapshot,
        ].slice(-MAX_PLAYER_SNAPSHOTS);
        this.scheduleSave();
        return cloneSnapshot(snapshot);
    }

    /**
     * Add a snapshot without updating the active pilot save. Used when the
     * menu archives one pilot before selecting another.
     */
    async archiveSnapshot(
        token: string,
        state: PersistentPlayerState,
        ship?: EncodedEntity,
        reason: PlayerSnapshot['reason'] = 'manual',
    ): Promise<PlayerSnapshot> {
        await this.ready;
        this.assertWritable(token);
        await this.getOrCreate(token);
        const persistedState = toPersistentPlayerState(state);
        const player = this.players.get(token);
        if (!player) {
            throw new Error(`Missing player ${publicPilotId(token)} after creating record`);
        }
        const createdAt = Date.now();
        const snapshot: PlayerSnapshot = {
            id: `${createdAt}-${++this.snapshotSequence}`,
            createdAt,
            reason,
            state: clonePlayerState(persistedState),
            ...(ship === undefined
                ? {}
                : { ship: cloneEncodedEntity(ship) }),
        };
        player.snapshots = [
            ...player.snapshots,
            snapshot,
        ].slice(-MAX_PLAYER_SNAPSHOTS);
        this.scheduleSave();
        return cloneSnapshot(snapshot);
    }

    getPublicPilotId(token: string): string {
        return publicPilotId(token);
    }

    async getSnapshots(token: string): Promise<PlayerSnapshot[]> {
        await this.ready;
        return (this.players.get(token)?.snapshots ?? []).map(cloneSnapshot);
    }

    /**
     * Restore state while retaining the snapshot history, so a mistaken
     * restore can itself be undone from a later snapshot.
     */
    async restoreSnapshot(
        token: string,
        snapshotId: string,
    ): Promise<StoredPlayer | undefined> {
        await this.ready;
        const player = this.players.get(token);
        const snapshot = player?.snapshots.find(
            candidate => candidate.id === snapshotId);
        if (!player || !snapshot) {
            return undefined;
        }
        const restored = clonePlayerState(snapshot.state);
        let restoredShip: EncodedEntity | undefined = snapshot.ship === undefined
            ? undefined
            : cloneEncodedEntity(snapshot.ship);
        // Snapshot rollback remains a legacy pilot feature, not a combat/economy
        // refill or ship/credit duplication vector. Never restore an uploaded
        // balance, credits, Arena cargo, or mismatched hull over the ledger.
        if (player.combatResources) {
            restored.combatResources = copyCombatResources(player.combatResources);
            restored.fuel = player.combatResources.fuel;
            restored.shipId = player.combatResources.shipId;
            restored.credits = player.credits;
            restored.gameMode = player.gameMode;
            restored.cargoCapacity = player.cargoCapacity;
            if (player.escorts !== undefined) {
                restored.escorts = player.escorts.map(contract => ({ ...contract }));
            } else {
                delete restored.escorts;
            }
            if (isArenaMode(player) || isArenaMode(restored)) {
                restored.holds = player.holds.map(hold => ({ ...hold }));
                restored.gameDate = player.gameDate;
                restored.kills = player.kills;
                if (player.installedOutfits !== undefined) {
                    restored.installedOutfits = cloneInstalledOutfitsRecord(player.installedOutfits);
                } else {
                    delete restored.installedOutfits;
                }
            } else {
                restored.holds = trimExcessNonMissionCargo(
                    restored.holds,
                    restored.cargoCapacity,
                ).holds;
            }
            if (player.planetHangar !== undefined) {
                restored.planetHangar = clonePlanetHangar(player.planetHangar);
            } else {
                delete restored.planetHangar;
            }
            if (restoredShip !== undefined) {
                const shipHullId = extractEncodedShipId(restoredShip);
                if (
                    (shipHullId !== undefined && shipHullId !== player.combatResources.shipId)
                    || (shipHullId === undefined && snapshot.state.shipId !== player.combatResources.shipId)
                ) {
                    restoredShip = undefined;
                }
            }
        } else {
            if (isArenaMode(player) || isArenaMode(restored)) {
                restored.credits = player.credits;
                restored.holds = player.holds.map(hold => ({ ...hold }));
                restored.cargoCapacity = player.cargoCapacity;
                restored.escorts = (player.escorts ?? []).map(contract => ({ ...contract }));
            }
            delete restored.combatResources;
        }
        delete restored.diedAt;
        this.players.set(token, {
            ...restored,
            schemaVersion: CURRENT_PLAYER_RECORD_SCHEMA_VERSION,
            savedAt: Date.now(),
            // A restore is a write. Advancing the revision makes a session
            // holding the pre-restore value fail instead of overwriting it.
            revision: (player.revision ?? 0) + 1,
            snapshots: player.snapshots.map(cloneSnapshot),
            // A snapshot taken before ships were stored has none. Keeping the
            // newer ship would pair it with an older pilot's state, so the
            // hull is rebuilt from the restored shipId instead.
            ...(restoredShip === undefined
                ? {}
                : { ship: restoredShip }),
        });
        this.lastWholeStateRevision.set(token, (player.revision ?? 0) + 1);
        this.scheduleSave();
        return clonePlayer(this.players.get(token)!);
    }

    async getAllPilotsSummary(gameMode?: string): Promise<Array<PilotDirectoryEntry & {
        gameMode: RealmGameMode;
    }>> {
        await this.ready;
        const filterMode = gameMode && (ALL_REALM_MODES as readonly string[]).includes(gameMode)
            ? normalizeRealmMode(gameMode)
            : undefined;
        const onlineTokens = new Set(this.peerTokens.values());
        const entries = [];
        for (const [token, player] of this.players) {
            const pilotMode = normalizeRealmMode(player.gameMode);
            if (filterMode && pilotMode !== filterMode) {
                continue;
            }
            entries.push({
                pilotId: publicPilotId(token),
                pilotName: player.pilotName || 'Unknown Pilot',
                shipName: player.shipName || 'Vessel',
                shipId: player.shipId || 'nova:128',
                currentSystem: player.currentSystem || 'nova:130',
                lastLandedPlanet: player.lastLandedPlanet,
                lastLandedSystem: player.lastLandedSystem,
                kills: player.kills ?? 0,
                credits: player.credits ?? 0,
                savedAt: player.savedAt,
                isOnline: onlineTokens.has(token),
                gameMode: pilotMode,
                wingId: player.wingId,
            });
        }
        return entries;
    }

    bindPeer(peerId: string, token: string) {
        this.peerTokens.set(peerId, token);
    }

    unbindPeer(peerId: string) {
        this.peerTokens.delete(peerId);
    }

    getTokenForPeer(peerId: string) {
        return this.peerTokens.get(peerId);
    }

    private scheduleSave() {
        this.dirty = true;
        if (this.saveTimer !== undefined) {
            return;
        }
        this.saveTimer = setTimeout(() => {
            this.saveTimer = undefined;
            void this.flush().catch(error => {
                console.error(`Failed to save player data to ${this.filePath}`, error);
            });
        }, PLAYER_SAVE_DEBOUNCE_MS);
    }

    async flush() {
        await this.ready;
        while (true) {
            if (this.saveTimer !== undefined) {
                clearTimeout(this.saveTimer);
                this.saveTimer = undefined;
            }
            if (!this.dirty) {
                await this.writePromise;
                if (!this.dirty) {
                    return;
                }
                continue;
            }
            this.dirty = false;
            const write = this.writePromise.then(() => this.writeFile());
            this.writePromise = write.catch(() => {
                this.dirty = true;
            });
            await write;
        }
    }

    private async writeFile() {
        if (this.fileQuarantined) {
            throw new PlayerDataFileQuarantinedError(this.filePath);
        }
        await fs.mkdir(path.dirname(this.filePath), { recursive: true });
        const records: Record<string, unknown> =
            Object.fromEntries(this.quarantinedPlayers);
        for (const [token, player] of this.players) {
            records[token] = player;
        }
        const contents = JSON.stringify(records) + '\n';
        const temporaryPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
        let renamed = false;
        try {
            await fs.writeFile(temporaryPath, contents, {
                encoding: 'utf8',
                mode: 0o600,
            });
            await fs.rename(temporaryPath, this.filePath);
            renamed = true;
        } finally {
            if (!renamed) {
                await fs.rm(temporaryPath, { force: true }).catch(() => {
                    // Cleanup must not replace the persistence failure.
                });
            }
        }
    }

    async quarantine(token: string): Promise<PlayerQuarantine> {
        await this.ready;
        if (this.fileQuarantined) {
            return 'file';
        }
        return this.quarantinedPlayers.has(token) ? 'record' : 'none';
    }

    private assertWritable(token: string) {
        if (this.fileQuarantined) {
            throw new PlayerDataFileQuarantinedError(this.filePath);
        }
        if (this.quarantinedPlayers.has(token)) {
            throw new PlayerRecordQuarantinedError(token);
        }
    }
}

