import { Database, type Statement } from 'bun:sqlite';
import * as crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import * as t from 'io-ts';
import {
    checkpointAndCloseDatabase,
    isSqliteCorruptionError,
    openWalSqliteDatabase,
    resolveSqliteStorePaths,
} from './sqlite_store_util';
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
const PLAYER_STORE_SCHEMA_VERSION = '1';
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
 * SQLite WAL-backed persistence for player state with a hot in-memory cache
 * and debounced dirty-key row-level transactions.
 *
 * The in-memory map is keyed by the client-provided persistent token; transport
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

type DecodedPlayerRecordResult =
    | { kind: 'valid'; player: StoredPlayer }
    | { kind: 'quarantined'; reason: 'future-schema' | 'invalid-record'; raw: unknown };

function decodeStoredPlayerRecord(token: string, value: unknown): DecodedPlayerRecordResult {
    const pilotRef = publicPilotId(token);
    const migration = migratePlayerRecord(value);
    if (migration.kind === 'future') {
        console.error(`Quarantining player record '${pilotRef}': `
            + `schema version ${migration.version} is newer than `
            + `${CURRENT_PLAYER_RECORD_SCHEMA_VERSION}`);
        return { kind: 'quarantined', reason: 'future-schema', raw: value };
    }
    if (migration.kind === 'invalid-version'
        || !migration.value
        || typeof migration.value !== 'object'
        || Array.isArray(migration.value)) {
        console.warn(`Quarantining invalid player record '${pilotRef}'`);
        return { kind: 'quarantined', reason: 'invalid-record', raw: value };
    }
    const migrated = migration.value as Record<string, unknown>;
    const snapshots: PlayerSnapshot[] = [];
    if (Array.isArray(migrated.snapshots)) {
        for (const [index, snapshot] of migrated.snapshots.entries()) {
            const decodedSnapshot = PlayerSnapshotCodec.decode(snapshot);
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
        return { kind: 'valid', player: normalizePlayer(decoded.right) };
    }
    console.warn(`Quarantining invalid player record '${pilotRef}'`);
    return { kind: 'quarantined', reason: 'invalid-record', raw: value };
}

function toSafeInteger(value: number | undefined): number {
    if (value === undefined || !Number.isFinite(value)) {
        return 0;
    }
    return Math.trunc(value);
}

function initializePlayerSchema(db: Database): void {
    db.exec(`
        CREATE TABLE IF NOT EXISTS store_meta (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS players (
            token TEXT PRIMARY KEY,
            pilot_name TEXT NOT NULL,
            public_id TEXT NOT NULL,
            realm_mode TEXT NOT NULL,
            credits INTEGER NOT NULL,
            kills INTEGER NOT NULL,
            schema_version INTEGER NOT NULL,
            revision INTEGER NOT NULL,
            saved_at INTEGER NOT NULL,
            payload_json TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_players_realm_credits
            ON players (realm_mode, credits DESC);

        CREATE INDEX IF NOT EXISTS idx_players_public_id
            ON players (public_id);

        CREATE TABLE IF NOT EXISTS quarantined_players (
            token TEXT PRIMARY KEY,
            raw_json TEXT NOT NULL,
            reason TEXT NOT NULL,
            quarantined_at INTEGER NOT NULL
        );
    `);
    db.run(
        'INSERT OR IGNORE INTO store_meta (key, value) VALUES (?, ?)',
        'schema_version',
        PLAYER_STORE_SCHEMA_VERSION,
    );
}

export interface IndexedPilotLeaderboardRow {
    readonly pilotId: string;
    readonly pilotName: string;
    readonly gameMode: RealmGameMode;
    readonly credits: number;
    readonly kills: number;
    readonly savedAt: number;
}

function bindPlayerUpsert(
    stmt: Statement,
    token: string,
    player: StoredPlayer,
    publicId: string,
): void {
    stmt.run(
        token,
        player.pilotName || 'Unknown Pilot',
        publicId,
        normalizeRealmMode(player.gameMode),
        toSafeInteger(player.credits),
        toSafeInteger(player.kills),
        player.schemaVersion,
        toSafeInteger(player.revision),
        toSafeInteger(player.savedAt),
        JSON.stringify(player),
    );
}

export class PlayerStore implements PlayerStorePort {
    readonly filePath: string;
    readonly dbPath: string;
    readonly ready: Promise<void>;
    private readonly legacyJsonPath?: string;
    private db?: Database;
    private upsertPlayerStmt?: Statement;
    private selectTopByRealmStmt?: Statement;
    private selectTopAllStmt?: Statement;
    private commitBatchTx?: { immediate(tokens: string[]): void };
    private players = new Map<string, StoredPlayer>();
    private tokensByRealm = new Map<RealmGameMode, Set<string>>();
    private publicIdByToken = new Map<string, string>();
    // A flight save may rebase over combat-only revisions, never another
    // whole-state writer (reconnect, snapshot restore, or pilot replacement).
    private lastWholeStateRevision = new Map<string, number>();
    private lastServerHoldsRevision = new Map<string, number>();
    private quarantinedPlayers = new Map<string, unknown>();
    private peerTokens = new Map<string, string>();
    private dirtyTokens = new Set<string>();
    private saveTimer?: NodeJS.Timeout;
    private writePromise: Promise<void> = Promise.resolve();
    private closePromise?: Promise<void>;
    private fileQuarantined = false;
    private closed = false;
    private snapshotSequence = 0;

    constructor(filePath = defaultPlayerDataPath(),
        private startingStateFactory?: StartingStateFactory) {
        const resolved = resolveSqliteStorePaths(filePath);
        this.filePath = resolved.filePath;
        this.dbPath = resolved.dbPath;
        this.legacyJsonPath = resolved.legacyJsonPath;
        this.ready = this.load();
    }

    private publicIdFor(token: string): string {
        let cached = this.publicIdByToken.get(token);
        if (cached === undefined) {
            cached = publicPilotId(token);
            this.publicIdByToken.set(token, cached);
        }
        return cached;
    }

    private setCachedPlayer(token: string, player: StoredPlayer): void {
        const previous = this.players.get(token);
        const nextMode = normalizeRealmMode(player.gameMode);
        if (previous !== undefined) {
            const prevMode = normalizeRealmMode(previous.gameMode);
            if (prevMode !== nextMode) {
                this.tokensByRealm.get(prevMode)?.delete(token);
            }
        }
        this.players.set(token, player);
        let realmSet = this.tokensByRealm.get(nextMode);
        if (!realmSet) {
            realmSet = new Set();
            this.tokensByRealm.set(nextMode, realmSet);
        }
        realmSet.add(token);
    }

    private deleteCachedPlayer(token: string): void {
        const previous = this.players.get(token);
        if (previous !== undefined) {
            this.tokensByRealm.get(normalizeRealmMode(previous.gameMode))?.delete(token);
            this.players.delete(token);
        }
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

    private async readLegacyJsonFile(legacyJsonPath: string): Promise<
        | { kind: 'missing-or-empty' }
        | { kind: 'malformed' }
        | { kind: 'valid'; records: Record<string, unknown> }
    > {
        let serialized: string;
        try {
            serialized = await fs.readFile(legacyJsonPath, 'utf8');
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
                return { kind: 'missing-or-empty' };
            }
            throw error;
        }
        if (serialized.trim().length === 0) {
            return { kind: 'missing-or-empty' };
        }
        let raw: unknown;
        try {
            raw = JSON.parse(serialized) as unknown;
        } catch {
            return { kind: 'malformed' };
        }
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            return { kind: 'malformed' };
        }
        return { kind: 'valid', records: raw as Record<string, unknown> };
    }

    private async load() {
        // Validate any legacy JSON file BEFORE creating a brand-new SQLite file,
        // so a malformed players.json is quarantined cleanly without leaving an
        // empty players.sqlite shadowing it on disk.
        let preReadLegacyRecords: Record<string, unknown> | undefined;
        if (this.legacyJsonPath) {
            const dbExists = await fs.access(this.dbPath).then(() => true, () => false);
            if (!dbExists) {
                const preflight = await this.readLegacyJsonFile(this.legacyJsonPath);
                if (preflight.kind === 'malformed') {
                    this.fileQuarantined = true;
                    console.error(`Quarantining invalid player data file `
                        + `'${this.filePath}'`);
                    return;
                }
                if (preflight.kind === 'valid') {
                    preReadLegacyRecords = preflight.records;
                }
            }
        }

        let db: Database | undefined;
        try {
            db = await openWalSqliteDatabase(this.dbPath);
            if (this.closed) {
                checkpointAndCloseDatabase(db, this.dbPath);
                return;
            }
            initializePlayerSchema(db);
            const upsertPlayerStmt = db.query(`
                INSERT INTO players (
                    token, pilot_name, public_id, realm_mode, credits, kills,
                    schema_version, revision, saved_at, payload_json
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(token) DO UPDATE SET
                    pilot_name = excluded.pilot_name,
                    public_id = excluded.public_id,
                    realm_mode = excluded.realm_mode,
                    credits = excluded.credits,
                    kills = excluded.kills,
                    schema_version = excluded.schema_version,
                    revision = excluded.revision,
                    saved_at = excluded.saved_at,
                    payload_json = excluded.payload_json
            `);
            this.db = db;
            this.upsertPlayerStmt = upsertPlayerStmt;
            this.selectTopByRealmStmt = db.query(`
                SELECT public_id, pilot_name, realm_mode, credits, kills, saved_at
                FROM players
                WHERE realm_mode = ?
                ORDER BY credits DESC, kills DESC, saved_at DESC
                LIMIT ?
            `);
            this.selectTopAllStmt = db.query(`
                SELECT public_id, pilot_name, realm_mode, credits, kills, saved_at
                FROM players
                ORDER BY credits DESC, kills DESC, saved_at DESC
                LIMIT ?
            `);
            this.commitBatchTx = db.transaction((tokensToUpsert: string[]) => {
                for (let i = 0; i < tokensToUpsert.length; i++) {
                    const token = tokensToUpsert[i]!;
                    const player = this.players.get(token);
                    if (player) {
                        bindPlayerUpsert(upsertPlayerStmt, token, player, this.publicIdFor(token));
                    }
                }
            });

            const playerCount = db
                .query<{ count: number }>('SELECT COUNT(*) AS count FROM players')
                .get()?.count ?? 0;
            const quarantinedCount = db
                .query<{ count: number }>('SELECT COUNT(*) AS count FROM quarantined_players')
                .get()?.count ?? 0;
            const migratedMarker = db
                .query<{ value: string }>('SELECT value FROM store_meta WHERE key = ?')
                .get('legacy_json_migrated_at');

            if (playerCount === 0 && quarantinedCount === 0 && !migratedMarker && this.legacyJsonPath) {
                const migrated = await this.migrateLegacyJson(
                    db,
                    upsertPlayerStmt,
                    this.legacyJsonPath,
                    preReadLegacyRecords,
                );
                if (migrated || this.fileQuarantined) {
                    return;
                }
            }

            const rows = db
                .query<{ token: string; payload_json: string }>(
                    'SELECT token, payload_json FROM players',
                )
                .all();
            for (const row of rows) {
                let parsed: unknown;
                try {
                    parsed = JSON.parse(row.payload_json) as unknown;
                } catch {
                    console.warn(`Quarantining invalid player record '${publicPilotId(row.token)}'`);
                    this.quarantinedPlayers.set(row.token, row.payload_json);
                    continue;
                }
                const decoded = decodeStoredPlayerRecord(row.token, parsed);
                if (decoded.kind === 'valid') {
                    if (!this.dirtyTokens.has(row.token)) {
                        this.setCachedPlayer(row.token, decoded.player);
                    }
                } else {
                    this.quarantinedPlayers.set(row.token, decoded.raw);
                }
            }

            const quarantinedRows = db
                .query<{ token: string; raw_json: string }>(
                    'SELECT token, raw_json FROM quarantined_players',
                )
                .all();
            const promotedEntries: Array<[string, StoredPlayer]> = [];
            for (const row of quarantinedRows) {
                let parsed: unknown = row.raw_json;
                let parsedOk = false;
                try {
                    parsed = JSON.parse(row.raw_json) as unknown;
                    parsedOk = true;
                } catch {
                    // Keep raw string when stored quarantine payload is not valid JSON.
                }
                if (parsedOk && !this.players.has(row.token)) {
                    const rechecked = decodeStoredPlayerRecord(row.token, parsed);
                    if (rechecked.kind === 'valid') {
                        promotedEntries.push([row.token, rechecked.player]);
                        continue;
                    }
                }
                this.quarantinedPlayers.set(row.token, parsed);
            }

            if (promotedEntries.length > 0) {
                const deleteQuarantinedStmt = db.query(
                    'DELETE FROM quarantined_players WHERE token = ?',
                );
                const promoteTx = db.transaction(() => {
                    for (const [token, player] of promotedEntries) {
                        bindPlayerUpsert(upsertPlayerStmt, token, player, this.publicIdFor(token));
                        deleteQuarantinedStmt.run(token);
                    }
                });
                promoteTx.immediate();
                for (const [token, player] of promotedEntries) {
                    this.quarantinedPlayers.delete(token);
                    if (!this.dirtyTokens.has(token)) {
                        this.setCachedPlayer(token, player);
                    }
                }
            }
        } catch (error) {
            if (isSqliteCorruptionError(error)) {
                this.db = undefined;
                this.upsertPlayerStmt = undefined;
                this.selectTopByRealmStmt = undefined;
                this.selectTopAllStmt = undefined;
                this.commitBatchTx = undefined;
                if (db) {
                    try {
                        db.close(false);
                    } catch {}
                }
                for (const token of [...this.players.keys()]) {
                    if (!this.dirtyTokens.has(token)) {
                        this.deleteCachedPlayer(token);
                    }
                }
                this.quarantinedPlayers.clear();
                this.fileQuarantined = true;
                console.error(`Quarantining invalid player database '${this.dbPath}'`, error);
                return;
            }
            this.db = undefined;
            this.upsertPlayerStmt = undefined;
            this.selectTopByRealmStmt = undefined;
            this.selectTopAllStmt = undefined;
            this.commitBatchTx = undefined;
            if (db) {
                try {
                    db.close(false);
                } catch {}
            }
            throw error;
        }
    }

    private async migrateLegacyJson(
        db: Database,
        upsertStmt: Statement,
        legacyJsonPath: string,
        preReadRecords?: Record<string, unknown>,
    ): Promise<boolean> {
        let records = preReadRecords;
        if (!records) {
            const loaded = await this.readLegacyJsonFile(legacyJsonPath);
            if (loaded.kind === 'missing-or-empty') {
                return false;
            }
            if (loaded.kind === 'malformed') {
                this.fileQuarantined = true;
                console.error(`Quarantining invalid player data file `
                    + `'${this.filePath}'`);
                return false;
            }
            records = loaded.records;
        }

        const validEntries: Array<[string, StoredPlayer]> = [];
        const quarantinedEntries: Array<{
            token: string;
            reason: 'future-schema' | 'invalid-record';
            raw: unknown;
        }> = [];

        for (const [token, value] of Object.entries(records)) {
            const decoded = decodeStoredPlayerRecord(token, value);
            if (decoded.kind === 'valid') {
                validEntries.push([token, decoded.player]);
            } else {
                quarantinedEntries.push({
                    token,
                    reason: decoded.reason,
                    raw: decoded.raw,
                });
            }
        }

        const upsertQuarantinedStmt = db.query(`
            INSERT OR REPLACE INTO quarantined_players (
                token, raw_json, reason, quarantined_at
            ) VALUES (?, ?, ?, ?)
        `);
        const upsertMetaStmt = db.query(
            'INSERT OR REPLACE INTO store_meta (key, value) VALUES (?, ?)',
        );
        const migratedAt = Date.now();
        const migrateTx = db.transaction(() => {
            for (const [token, player] of validEntries) {
                bindPlayerUpsert(upsertStmt, token, player, this.publicIdFor(token));
            }
            for (const entry of quarantinedEntries) {
                upsertQuarantinedStmt.run(
                    entry.token,
                    JSON.stringify(entry.raw),
                    entry.reason,
                    migratedAt,
                );
            }
            upsertMetaStmt.run('legacy_json_migrated_at', String(migratedAt));
            upsertMetaStmt.run('legacy_json_source', legacyJsonPath);
        });
        migrateTx.immediate();
        db.run('PRAGMA wal_checkpoint(TRUNCATE);');

        for (const [token, player] of validEntries) {
            if (!this.dirtyTokens.has(token)) {
                this.setCachedPlayer(token, player);
            }
        }
        for (const entry of quarantinedEntries) {
            this.quarantinedPlayers.set(entry.token, entry.raw);
        }

        const archivePath = `${legacyJsonPath}.migrated.${migratedAt}`;
        await fs.rename(legacyJsonPath, archivePath).catch(error => {
            console.warn(
                `Migrated legacy player store '${legacyJsonPath}' into '${this.dbPath}', `
                + `but could not archive legacy JSON to '${archivePath}':`,
                error,
            );
        });
        return true;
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
                this.setCachedPlayer(token, initialPlayerState(starting));
                this.markDirty(token);
            }
        }
        let player = this.players.get(token);
        if (!player) {
            player = initialPlayerState();
            this.setCachedPlayer(token, player);
            this.markDirty(token);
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
        // Snapshots inside PlayerStore are immutable once created and cloned on
        // external reads (get / getSnapshots / restoreSnapshot); shallow-copying
        // the array avoids up to 10x structuredClone(ship) per 250ms flight save.
        this.setCachedPlayer(token, {
            ...persistedState,
            schemaVersion: CURRENT_PLAYER_RECORD_SCHEMA_VERSION,
            savedAt: Date.now(),
            snapshots: previous ? previous.snapshots.slice() : [],
            ...(ship === undefined ? { ship: previous?.ship } : { ship }),
            revision: next,
        });
        this.lastWholeStateRevision.set(token, next);
        this.markDirty(token);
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
        this.setCachedPlayer(token, {
            ...initialPlayerState(starting),
            pilotName: metadata.pilotName,
            shipName: metadata.shipName,
            gender: metadata.gender,
            ...(metadata.gameMode ? { gameMode: metadata.gameMode } : {}),
            ...(metadata.conquestFaction ? { conquestFaction: metadata.conquestFaction } : {}),
            snapshots: previous ? previous.snapshots.slice() : [],
            revision: (previous?.revision ?? 0) + 1,
        });
        this.lastWholeStateRevision.set(token, (previous?.revision ?? 0) + 1);
        this.lastServerHoldsRevision.delete(token);
        this.markDirty(token);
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
        this.setCachedPlayer(token, {
            ...persisted,
            schemaVersion: CURRENT_PLAYER_RECORD_SCHEMA_VERSION,
            savedAt: Date.now(),
            snapshots: previous ? previous.snapshots.slice() : [],
            revision: nextRevision,
        });
        this.lastWholeStateRevision.set(token, nextRevision);
        this.lastServerHoldsRevision.delete(token);
        this.markDirty(token);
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
        this.setCachedPlayer(token, player);
        this.markDirty(token);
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
        this.markDirty(token);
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
        this.markDirty(token);
        return cloneSnapshot(snapshot);
    }

    getPublicPilotId(token: string): string {
        return this.publicIdFor(token);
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
        this.setCachedPlayer(token, {
            ...restored,
            schemaVersion: CURRENT_PLAYER_RECORD_SCHEMA_VERSION,
            savedAt: Date.now(),
            // A restore is a write. Advancing the revision makes a session
            // holding the pre-restore value fail instead of overwriting it.
            revision: (player.revision ?? 0) + 1,
            snapshots: player.snapshots.slice(),
            // A snapshot taken before ships were stored has none. Keeping the
            // newer ship would pair it with an older pilot's state, so the
            // hull is rebuilt from the restored shipId instead.
            ...(restoredShip === undefined
                ? {}
                : { ship: restoredShip }),
        });
        this.lastWholeStateRevision.set(token, (player.revision ?? 0) + 1);
        this.markDirty(token);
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
        const entries: Array<PilotDirectoryEntry & { gameMode: RealmGameMode }> = [];
        const tokensToVisit: Iterable<string> = filterMode
            ? (this.tokensByRealm.get(filterMode) ?? [])
            : this.players.keys();

        for (const token of tokensToVisit) {
            const player = this.players.get(token);
            if (!player) continue;
            const pilotMode = normalizeRealmMode(player.gameMode);
            entries.push({
                pilotId: this.publicIdFor(token),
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
        entries.sort((a, b) =>
            (b.credits - a.credits)
            || (b.kills - a.kills)
            || ((b.savedAt ?? 0) - (a.savedAt ?? 0))
            || a.pilotId.localeCompare(b.pilotId),
        );
        return entries;
    }

    /**
     * Indexed SQLite query backed by `idx_players_realm_credits` for top-N
     * realm leaderboard reads directly from persisted storage.
     */
    async getTopPilotsFromDb(
        gameMode?: string,
        limit = 100,
    ): Promise<IndexedPilotLeaderboardRow[]> {
        await this.ready;
        if (this.closed || !this.db) {
            return [];
        }
        const safeLimit = Math.max(1, Math.min(1_000, Math.floor(limit)));
        const filterMode = gameMode && (ALL_REALM_MODES as readonly string[]).includes(gameMode)
            ? normalizeRealmMode(gameMode)
            : undefined;
        const rows = (filterMode
            ? this.selectTopByRealmStmt?.all(filterMode, safeLimit)
            : this.selectTopAllStmt?.all(safeLimit)) as Array<{
                public_id: string;
                pilot_name: string;
                realm_mode: string;
                credits: number;
                kills: number;
                saved_at: number;
            }> | undefined;
        if (!rows) {
            return [];
        }
        return rows.map(row => ({
            pilotId: row.public_id,
            pilotName: row.pilot_name,
            gameMode: normalizeRealmMode(row.realm_mode),
            credits: row.credits,
            kills: row.kills,
            savedAt: row.saved_at,
        }));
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

    private markDirty(token: string) {
        this.dirtyTokens.add(token);
        this.scheduleSave();
    }

    private scheduleSave() {
        if (this.saveTimer !== undefined || this.closed || this.fileQuarantined) {
            return;
        }
        this.saveTimer = setTimeout(() => {
            this.saveTimer = undefined;
            void this.flush().catch(error => {
                console.error(`Failed to save player data to ${this.dbPath}`, error);
            });
        }, PLAYER_SAVE_DEBOUNCE_MS);
        this.saveTimer.unref?.();
    }

    async flush() {
        await this.ready;
        while (true) {
            if (this.saveTimer !== undefined) {
                clearTimeout(this.saveTimer);
                this.saveTimer = undefined;
            }
            if (this.dirtyTokens.size === 0) {
                await this.writePromise;
                if (this.dirtyTokens.size === 0) {
                    return;
                }
                continue;
            }
            const tokensToUpsert = [...this.dirtyTokens];
            this.dirtyTokens.clear();
            const write = this.writePromise.then(() =>
                this.writeBatch(tokensToUpsert));
            this.writePromise = write.catch(() => {
                for (const token of tokensToUpsert) {
                    this.dirtyTokens.add(token);
                }
                if (!this.closed && !this.fileQuarantined) {
                    this.scheduleSave();
                }
            });
            await write;
        }
    }

    private async writeBatch(tokensToUpsert: string[]) {
        if (this.fileQuarantined) {
            throw new PlayerDataFileQuarantinedError(this.filePath);
        }
        if (this.closed || !this.db || !this.commitBatchTx) {
            throw new Error(`PlayerStore '${this.dbPath}' is closed`);
        }
        this.commitBatchTx.immediate(tokensToUpsert);
    }

    close(): Promise<void> {
        if (!this.closePromise) {
            this.closePromise = this.performClose();
        }
        return this.closePromise;
    }

    private async performClose(): Promise<void> {
        if (this.closed) {
            return;
        }
        if (this.saveTimer !== undefined) {
            clearTimeout(this.saveTimer);
            this.saveTimer = undefined;
        }
        try {
            await this.ready;
            if (!this.fileQuarantined && this.dirtyTokens.size > 0) {
                await this.flush();
            } else {
                await this.writePromise;
            }
        } finally {
            this.forceClose();
        }
    }

    /**
     * Immediately stops debounce timers and checkpoints/closes any open SQLite
     * handle without awaiting a stalled `ready` or `flush`. Used as a bounded
     * shutdown fallback after `SHUTDOWN_TIMEOUT_MS`.
     */
    forceClose(): void {
        if (this.saveTimer !== undefined) {
            clearTimeout(this.saveTimer);
            this.saveTimer = undefined;
        }
        this.closed = true;
        const db = this.db;
        this.db = undefined;
        this.upsertPlayerStmt = undefined;
        this.selectTopByRealmStmt = undefined;
        this.selectTopAllStmt = undefined;
        this.commitBatchTx = undefined;
        if (db) {
            checkpointAndCloseDatabase(db, this.dbPath);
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

