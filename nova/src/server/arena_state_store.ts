import * as crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as t from 'io-ts';
import { isRight } from 'nova_ecs/either';
import {
    ARENA_STATE_SCHEMA_VERSION,
    ArenaStateStorePort,
    ConquestRuleset,
    PersistedArenaRealmState,
    PersistedArenaRealmStateCodec,
} from '../nova_plugin/conquest_match';

const ARENA_DATA_DIRECTORY = 'NovaJS-data';
const ARENA_DATA_FILE = 'arena_state.json';
const SAVE_DEBOUNCE_MS = 2_000;

const PersistedArenaStoreFileCodec = t.type({
    schemaVersion: t.literal(ARENA_STATE_SCHEMA_VERSION),
    realms: t.partial({
        conquest: PersistedArenaRealmStateCodec,
        ffa: PersistedArenaRealmStateCodec,
        ffa_mega: PersistedArenaRealmStateCodec,
    }),
});

type PersistedArenaStoreFile = t.TypeOf<typeof PersistedArenaStoreFileCodec>;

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

/**
 * Atomic JSON persistence for Arena realm state (persistent FFA bot rosters,
 * tiers, credits, outfits, cargo, and leaderboards). Uses write-temp + rename(2)
 * alongside `players.json` so FFA worlds survive idle hibernation, restarts,
 * and Docker redeploys without losing bot progression.
 */
export class ArenaStateStore implements ArenaStateStorePort {
    readonly filePath: string;
    readonly ready: Promise<void>;
    private readonly realms = new Map<ConquestRuleset, PersistedArenaRealmState>();
    private saveTimer?: NodeJS.Timeout;
    private writePromise: Promise<void> = Promise.resolve();
    private dirty = false;

    constructor(filePath = defaultArenaStatePath()) {
        this.filePath = path.resolve(filePath);
        this.ready = this.load();
    }

    private async load(): Promise<void> {
        try {
            const raw = await fs.readFile(this.filePath, 'utf8');
            const parsed: unknown = JSON.parse(raw);
            const decoded = PersistedArenaStoreFileCodec.decode(parsed);
            if (!isRight(decoded)) {
                console.warn(`[ARENA STORE] Ignoring malformed arena state file at ${this.filePath}`);
                return;
            }
            const realms = decoded.right.realms;
            for (const key of ['conquest', 'ffa', 'ffa_mega'] as const) {
                const entry = realms[key];
                if (entry) {
                    this.realms.set(key, entry);
                }
            }
        } catch (error) {
            const code = (error as NodeJS.ErrnoException | undefined)?.code;
            if (code !== 'ENOENT') {
                console.warn(`[ARENA STORE] Could not read ${this.filePath}; starting fresh:`, error);
            }
        }
    }

    getRealm(realm: ConquestRuleset): PersistedArenaRealmState | undefined {
        const entry = this.realms.get(realm);
        return entry ? structuredClone(entry) : undefined;
    }

    saveRealm(realm: ConquestRuleset, state: PersistedArenaRealmState): void {
        this.realms.set(realm, structuredClone(state));
        this.dirty = true;
        this.scheduleSave();
    }

    private scheduleSave(): void {
        if (this.saveTimer !== undefined) {
            return;
        }
        this.saveTimer = setTimeout(() => {
            this.saveTimer = undefined;
            void this.writeNow();
        }, SAVE_DEBOUNCE_MS);
        this.saveTimer.unref?.();
    }

    private serialize(): PersistedArenaStoreFile {
        const realms: PersistedArenaStoreFile['realms'] = {};
        for (const [realm, state] of this.realms) {
            realms[realm] = state;
        }
        return {
            schemaVersion: ARENA_STATE_SCHEMA_VERSION,
            realms,
        };
    }

    private writeNow(): Promise<void> {
        if (!this.dirty) {
            return this.writePromise;
        }
        this.dirty = false;
        const payload = JSON.stringify(this.serialize());
        const dir = path.dirname(this.filePath);
        const tempPath = `${this.filePath}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
        this.writePromise = this.writePromise.then(async () => {
            await fs.mkdir(dir, { recursive: true });
            await fs.writeFile(tempPath, payload, 'utf8');
            await fs.rename(tempPath, this.filePath);
        }).catch(async error => {
            console.error(`[ARENA STORE] Failed writing ${this.filePath}:`, error);
            await fs.unlink(tempPath).catch(() => {});
        });
        return this.writePromise;
    }

    async flush(): Promise<void> {
        if (this.saveTimer !== undefined) {
            clearTimeout(this.saveTimer);
            this.saveTimer = undefined;
        }
        await this.ready;
        await this.writeNow();
        await this.writePromise;
    }
}
