import { Database, type Statement } from 'bun:sqlite';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as t from 'io-ts';
import { isRight } from 'nova_ecs/either';
import {
    ARENA_STATE_SCHEMA_VERSION,
    ArenaStateStorePort,
    ConquestRuleset,
    ConquestRulesetCodec,
    PersistedArenaRealmState,
    PersistedArenaRealmStateCodec,
} from '../nova_plugin/conquest_match';
import {
    checkpointAndCloseDatabase,
    openWalSqliteDatabase,
    resolveSqliteStorePaths,
} from './sqlite_store_util';

const ARENA_DATA_DIRECTORY = 'NovaJS-data';
const ARENA_DATA_FILE = 'arena_state.json';
const ARENA_STORE_SCHEMA_VERSION = '1';
const SAVE_DEBOUNCE_MS = 2_000;

const PersistedArenaStoreFileCodec = t.type({
    schemaVersion: t.literal(ARENA_STATE_SCHEMA_VERSION),
    realms: t.partial({
        conquest: PersistedArenaRealmStateCodec,
        ffa: PersistedArenaRealmStateCodec,
        ffa_mega: PersistedArenaRealmStateCodec,
    }),
});

export function defaultArenaStatePath(playerDataPath?: string): string {
    const configured = process.env.NOVA_ARENA_DATA;
    if (configured) {
        return configured.startsWith('~/')
            ? path.join(os.homedir(), configured.slice(2))
            : path.resolve(configured);
    }
    if (playerDataPath) {
        return path.join(path.dirname(path.resolve(playerDataPath)), ARENA_DATA_FILE);
    }
    const configuredPlayer = process.env.NOVA_PLAYER_DATA;
    if (configuredPlayer) {
        const resolvedPlayer = configuredPlayer.startsWith('~/')
            ? path.join(os.homedir(), configuredPlayer.slice(2))
            : path.resolve(configuredPlayer);
        return path.join(path.dirname(resolvedPlayer), ARENA_DATA_FILE);
    }
    return path.join(os.homedir(), ARENA_DATA_DIRECTORY, ARENA_DATA_FILE);
}

function initializeArenaSchema(db: Database): void {
    db.exec(`
        CREATE TABLE IF NOT EXISTS store_meta (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS arena_realms (
            realm TEXT PRIMARY KEY,
            schema_version INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            payload_json TEXT NOT NULL
        );
    `);
    db.run(
        'INSERT OR IGNORE INTO store_meta (key, value) VALUES (?, ?)',
        'schema_version',
        ARENA_STORE_SCHEMA_VERSION,
    );
}

function bindArenaRealmUpsert(
    stmt: Statement,
    realm: ConquestRuleset,
    state: PersistedArenaRealmState,
): void {
    const updatedAt = Number.isFinite(state.savedAt) ? Math.trunc(state.savedAt) : Date.now();
    stmt.run(
        realm,
        state.schemaVersion,
        updatedAt,
        JSON.stringify(state),
    );
}

/**
 * SQLite WAL-backed persistence for Arena realm state (persistent FFA bot
 * rosters, tiers, credits, outfits, cargo, and leaderboards). Stores one row
 * per realm alongside `players.sqlite` so FFA worlds survive idle hibernation,
 * restarts, and Docker redeploys without whole-file rewrites or lost progress.
 */
export class ArenaStateStore implements ArenaStateStorePort {
    readonly filePath: string;
    readonly dbPath: string;
    readonly ready: Promise<void>;
    private readonly legacyJsonPath?: string;
    private db?: Database;
    private upsertRealmStmt?: Statement;
    private readonly realms = new Map<ConquestRuleset, PersistedArenaRealmState>();
    private readonly dirtyRealms = new Set<ConquestRuleset>();
    private saveTimer?: NodeJS.Timeout;
    private writePromise: Promise<void> = Promise.resolve();
    private closed = false;

    constructor(filePath = defaultArenaStatePath()) {
        const resolved = resolveSqliteStorePaths(filePath);
        this.filePath = resolved.filePath;
        this.dbPath = resolved.dbPath;
        this.legacyJsonPath = resolved.legacyJsonPath;
        this.ready = this.load();
    }

    private async load(): Promise<void> {
        let db: Database;
        try {
            db = await openWalSqliteDatabase(this.dbPath);
            initializeArenaSchema(db);
        } catch (error) {
            console.warn(`[ARENA STORE] Could not open ${this.dbPath}; starting fresh:`, error);
            return;
        }
        this.db = db;
        this.upsertRealmStmt = db.prepare(`
            INSERT INTO arena_realms (
                realm, schema_version, updated_at, payload_json
            ) VALUES (?, ?, ?, ?)
            ON CONFLICT(realm) DO UPDATE SET
                schema_version = excluded.schema_version,
                updated_at = excluded.updated_at,
                payload_json = excluded.payload_json
        `);

        const realmCount = db
            .query<{ count: number }>('SELECT COUNT(*) AS count FROM arena_realms')
            .get()?.count ?? 0;
        const migratedMarker = db
            .query<{ value: string }>('SELECT value FROM store_meta WHERE key = ?')
            .get('legacy_json_migrated_at');

        if (realmCount === 0 && !migratedMarker && this.legacyJsonPath) {
            const migrated = await this.migrateLegacyJson(db, this.legacyJsonPath);
            if (migrated) {
                return;
            }
        }

        const rows = db
            .query<{ realm: string; payload_json: string }>(
                'SELECT realm, payload_json FROM arena_realms',
            )
            .all();
        for (const row of rows) {
            const decodedRealm = ConquestRulesetCodec.decode(row.realm);
            if (!isRight(decodedRealm)) {
                console.warn(`[ARENA STORE] Ignoring unknown realm '${row.realm}' in ${this.dbPath}`);
                continue;
            }
            let parsed: unknown;
            try {
                parsed = JSON.parse(row.payload_json) as unknown;
            } catch {
                console.warn(`[ARENA STORE] Ignoring malformed JSON for realm '${row.realm}' in ${this.dbPath}`);
                continue;
            }
            const decoded = PersistedArenaRealmStateCodec.decode(parsed);
            if (!isRight(decoded)) {
                console.warn(`[ARENA STORE] Ignoring malformed arena state for realm '${row.realm}' in ${this.dbPath}`);
                continue;
            }
            if (!this.dirtyRealms.has(decodedRealm.right)) {
                this.realms.set(decodedRealm.right, decoded.right);
            }
        }
    }

    private async migrateLegacyJson(db: Database, legacyJsonPath: string): Promise<boolean> {
        let raw: string;
        try {
            raw = await fs.readFile(legacyJsonPath, 'utf8');
        } catch (error) {
            const code = (error as NodeJS.ErrnoException | undefined)?.code;
            if (code !== 'ENOENT') {
                console.warn(`[ARENA STORE] Could not read ${legacyJsonPath}; starting fresh:`, error);
            }
            return false;
        }
        if (raw.trim().length === 0) {
            return false;
        }

        let parsed: unknown;
        try {
            parsed = JSON.parse(raw) as unknown;
        } catch (error) {
            console.warn(`[ARENA STORE] Could not read ${legacyJsonPath}; starting fresh:`, error);
            return false;
        }
        const decoded = PersistedArenaStoreFileCodec.decode(parsed);
        if (!isRight(decoded)) {
            console.warn(`[ARENA STORE] Ignoring malformed arena state file at ${legacyJsonPath}`);
            return false;
        }

        const realmsToMigrate: Array<[ConquestRuleset, PersistedArenaRealmState]> = [];
        for (const key of ['conquest', 'ffa', 'ffa_mega'] as const) {
            const entry = decoded.right.realms[key];
            if (entry) {
                realmsToMigrate.push([key, entry]);
            }
        }

        const upsertStmt = this.upsertRealmStmt!;
        const upsertMetaStmt = db.prepare(
            'INSERT OR REPLACE INTO store_meta (key, value) VALUES (?, ?)',
        );
        const migratedAt = Date.now();
        const migrateTx = db.transaction(() => {
            for (const [realm, state] of realmsToMigrate) {
                bindArenaRealmUpsert(upsertStmt, realm, state);
            }
            upsertMetaStmt.run('legacy_json_migrated_at', String(migratedAt));
            upsertMetaStmt.run('legacy_json_source', legacyJsonPath);
        });
        migrateTx();

        for (const [realm, state] of realmsToMigrate) {
            if (!this.dirtyRealms.has(realm)) {
                this.realms.set(realm, state);
            }
        }

        const archivePath = `${legacyJsonPath}.migrated.${migratedAt}`;
        await fs.rename(legacyJsonPath, archivePath).catch(error => {
            console.warn(
                `[ARENA STORE] Migrated '${legacyJsonPath}' into '${this.dbPath}', `
                + `but could not archive legacy JSON to '${archivePath}':`,
                error,
            );
        });
        return true;
    }

    getRealm(realm: ConquestRuleset): PersistedArenaRealmState | undefined {
        const entry = this.realms.get(realm);
        return entry ? structuredClone(entry) : undefined;
    }

    saveRealm(realm: ConquestRuleset, state: PersistedArenaRealmState): void {
        this.realms.set(realm, structuredClone(state));
        this.dirtyRealms.add(realm);
        this.scheduleSave();
    }

    private scheduleSave(): void {
        if (this.saveTimer !== undefined || this.closed) {
            return;
        }
        this.saveTimer = setTimeout(() => {
            this.saveTimer = undefined;
            void this.flush().catch(error => {
                console.error(`[ARENA STORE] Failed writing ${this.dbPath}:`, error);
            });
        }, SAVE_DEBOUNCE_MS);
        this.saveTimer.unref?.();
    }

    private writeBatch(realmsToUpsert: ConquestRuleset[]): void {
        if (this.closed || !this.db || !this.upsertRealmStmt) {
            return;
        }
        const upsertStmt = this.upsertRealmStmt;
        const commitBatch = this.db.transaction(() => {
            for (const realm of realmsToUpsert) {
                const state = this.realms.get(realm);
                if (state) {
                    bindArenaRealmUpsert(upsertStmt, realm, state);
                }
            }
        });
        commitBatch();
    }

    async flush(): Promise<void> {
        await this.ready;
        while (true) {
            if (this.saveTimer !== undefined) {
                clearTimeout(this.saveTimer);
                this.saveTimer = undefined;
            }
            if (this.dirtyRealms.size === 0) {
                await this.writePromise;
                if (this.dirtyRealms.size === 0) {
                    return;
                }
                continue;
            }
            const realmsToUpsert = [...this.dirtyRealms];
            this.dirtyRealms.clear();
            const write = this.writePromise.then(() => {
                this.writeBatch(realmsToUpsert);
            });
            this.writePromise = write.catch(error => {
                console.error(`[ARENA STORE] Failed writing ${this.dbPath}:`, error);
                for (const realm of realmsToUpsert) {
                    this.dirtyRealms.add(realm);
                }
            });
            await write;
        }
    }

    async close(): Promise<void> {
        if (this.closed) {
            return;
        }
        if (this.saveTimer !== undefined) {
            clearTimeout(this.saveTimer);
            this.saveTimer = undefined;
        }
        try {
            await this.ready;
            if (this.dirtyRealms.size > 0) {
                await this.flush();
            } else {
                await this.writePromise;
            }
        } finally {
            this.closed = true;
            const db = this.db;
            this.db = undefined;
            this.upsertRealmStmt = undefined;
            if (db) {
                checkpointAndCloseDatabase(db);
            }
        }
    }
}
