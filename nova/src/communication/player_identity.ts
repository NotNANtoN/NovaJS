import { v4 as uuid } from 'uuid';

export type PlayerIdentityRealm = 'story' | 'ffa_mega' | 'ffa' | 'conquest';

export const PLAYER_TOKEN_STORAGE_KEY = 'nova.playerToken';
export const FFA_MEGA_PLAYER_TOKEN_STORAGE_KEY = 'nova.ffaMegaPlayerToken';
export const FFA_PLAYER_TOKEN_STORAGE_KEY = 'nova.ffaPlayerToken';
export const CONQUEST_PLAYER_TOKEN_STORAGE_KEY = 'nova.conquestPlayerToken';
export const GAME_MODE_STORAGE_KEY = 'novaGameMode';

export function normalizePlayerIdentityRealm(
    value: unknown,
): PlayerIdentityRealm {
    if (value === 'conquest' || value === 'ffa' || value === 'ffa_mega') {
        return value;
    }
    return 'story';
}

export function playerTokenStorageKeyForRealm(
    realm: PlayerIdentityRealm = 'story',
): string {
    if (realm === 'conquest') {
        return CONQUEST_PLAYER_TOKEN_STORAGE_KEY;
    }
    if (realm === 'ffa_mega') {
        return FFA_MEGA_PLAYER_TOKEN_STORAGE_KEY;
    }
    if (realm === 'ffa') {
        return FFA_PLAYER_TOKEN_STORAGE_KEY;
    }
    return PLAYER_TOKEN_STORAGE_KEY;
}

export function getActivePlayerRealm(
    storage?: Pick<Storage, 'getItem'>,
): PlayerIdentityRealm {
    const browserStorage = storage ?? (
        typeof localStorage === 'undefined' ? undefined : localStorage);
    try {
        return normalizePlayerIdentityRealm(
            browserStorage?.getItem(GAME_MODE_STORAGE_KEY),
        );
    } catch {
        return 'story';
    }
}

export function setActivePlayerRealm(
    realm: PlayerIdentityRealm,
    storage?: Pick<Storage, 'setItem'>,
): void {
    const browserStorage = storage ?? (
        typeof localStorage === 'undefined' ? undefined : localStorage);
    try {
        browserStorage?.setItem(
            GAME_MODE_STORAGE_KEY,
            normalizePlayerIdentityRealm(realm),
        );
    } catch {
        // Ignore storage quota / privacy mode errors
    }
}

const memoryTokens: Partial<Record<PlayerIdentityRealm, string>> = {};

function getOrCreateMemoryToken(realm: PlayerIdentityRealm): string {
    let token = memoryTokens[realm];
    if (!token) {
        token = uuid();
        memoryTokens[realm] = token;
    }
    return token;
}

/**
 * Returns the stable persistent identity token for the specified realm
 * (`story` keeps `nova.playerToken`, `conquest` uses `nova.conquestPlayerToken`)
 * so Story Co-op and Galactic Conquest pilot saves stay completely isolated.
 * When browser storage is unavailable or throws (e.g. private browsing),
 * falls back to a stable per-realm in-memory token so WebSocket and HTTP
 * requests in the same session still agree.
 */
export function getPersistentPlayerTokenForRealm(
    realm: PlayerIdentityRealm,
    storage?: Pick<Storage, 'getItem' | 'setItem'>,
): string {
    const browserStorage = storage ?? (
        typeof localStorage === 'undefined' ? undefined : localStorage);
    const key = playerTokenStorageKeyForRealm(realm);
    if (!browserStorage) {
        return getOrCreateMemoryToken(realm);
    }
    try {
        const existing = browserStorage.getItem(key);
        if (existing) {
            return existing;
        }
        const token = getOrCreateMemoryToken(realm);
        browserStorage.setItem(key, token);
        return token;
    } catch {
        return getOrCreateMemoryToken(realm);
    }
}

/**
 * Returns the stable identity for this browser profile in the currently active
 * realm. Storage failures (private browsing and disabled storage are common
 * examples) degrade to a stable per-realm in-memory token rather than
 * preventing a game from starting.
 */
export function getPersistentPlayerToken(
    storage?: Pick<Storage, 'getItem' | 'setItem'>,
    realm?: PlayerIdentityRealm,
): string {
    const resolvedRealm = realm ?? getActivePlayerRealm(storage);
    return getPersistentPlayerTokenForRealm(resolvedRealm, storage);
}

