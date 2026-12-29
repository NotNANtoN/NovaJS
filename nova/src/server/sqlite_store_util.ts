import { Database } from 'bun:sqlite';
import { promises as fs } from 'node:fs';
import path from 'node:path';

export interface ResolvedSqliteStorePaths {
    /** Original configured path preserved for backwards compatibility. */
    filePath: string;
    /** SQLite database file path. */
    dbPath: string;
    /** Legacy JSON path eligible for one-time startup migration when present. */
    legacyJsonPath?: string;
}

/**
 * Resolves a configured store path to its SQLite database path while remaining
 * backwards-compatible with existing `.json` paths (e.g. `players.json` ->
 * sibling `players.sqlite` in the same directory).
 */
export function resolveSqliteStorePaths(configuredPath: string): ResolvedSqliteStorePaths {
    const resolved = path.resolve(configuredPath);
    if (/\.(?:sqlite3?|db)$/i.test(resolved)) {
        return {
            filePath: resolved,
            dbPath: resolved,
        };
    }
    if (/\.json$/i.test(resolved)) {
        return {
            filePath: resolved,
            dbPath: `${resolved.slice(0, -5)}.sqlite`,
            legacyJsonPath: resolved,
        };
    }
    return {
        filePath: resolved,
        dbPath: `${resolved}.sqlite`,
    };
}

/**
 * Detects SQLite file corruption / non-database errors surfaced by `bun:sqlite`.
 */
export function isSqliteCorruptionError(error: unknown): boolean {
    if (!error || typeof error !== 'object') {
        return /not a database|malformed|corrupt|SQLITE_CORRUPT|SQLITE_NOTADB/i.test(String(error));
    }
    const code = (error as { code?: unknown }).code;
    if (code === 'SQLITE_CORRUPT' || code === 'SQLITE_NOTADB') {
        return true;
    }
    const message = error instanceof Error ? error.message : String(error);
    return /not a database|malformed|corrupt|SQLITE_CORRUPT|SQLITE_NOTADB/i.test(message);
}

/**
 * Opens (or creates) a SQLite database in WAL mode with crash-safe, concurrent
 * server pragmas and private `0600` file permissions.
 */
export async function openWalSqliteDatabase(dbPath: string): Promise<Database> {
    await fs.mkdir(path.dirname(dbPath), { recursive: true });
    const db = new Database(dbPath, { create: true });
    try {
        await fs.chmod(dbPath, 0o600).catch(() => {});
        db.run('PRAGMA journal_mode = WAL;');
        db.run('PRAGMA synchronous = NORMAL;');
        db.run('PRAGMA busy_timeout = 5000;');
        db.run('PRAGMA foreign_keys = ON;');
        return db;
    } catch (error) {
        try {
            db.close(false);
        } catch {}
        throw error;
    }
}

/**
 * Checkpoints the WAL (truncating it cleanly) and closes the database handle
 * with `throwOnError = true` so statement/lifecycle leaks are surfaced clearly.
 */
export function checkpointAndCloseDatabase(db: Database, label = 'sqlite'): void {
    try {
        db.run('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch (error) {
        console.warn(`[SQLITE] Failed to checkpoint WAL for ${label}:`, error);
    }
    try {
        db.close(true);
    } catch (error) {
        console.warn(`[SQLITE] Failed to close database ${label}:`, error);
    }
}
