import { Resource } from 'nova_ecs/resource';

export type RealmGameMode = 'story' | 'conquest';

export const DEFAULT_REALM_MODE: RealmGameMode = 'story';

export const ALL_REALM_MODES: readonly RealmGameMode[] = [
    'story',
    'conquest',
];

export const RealmModeResource = new Resource<RealmGameMode>('RealmModeResource');

export function normalizeRealmMode(mode?: unknown): RealmGameMode {
    if (mode === 'story' || mode === 'conquest') {
        return mode;
    }
    return DEFAULT_REALM_MODE;
}

/**
 * Partition MultiRoom room IDs by game mode realm so Story and Conquest pilots
 * never share the same ECS system world.
 *
 * When `gameMode` is omitted or empty, returns the raw `systemId` for backward
 * compatibility with legacy callers and tests.
 */
export function realmRoomId(
    gameMode: string | undefined,
    systemId: string,
): string {
    if (!gameMode) {
        return systemId;
    }
    const mode = normalizeRealmMode(gameMode);
    const prefix = `${mode}:`;
    if (systemId.startsWith(prefix)) {
        return systemId;
    }
    const parsed = parseRealmRoomId(systemId);
    return `${prefix}${parsed.systemId}`;
}

export function parseRealmRoomId(
    roomId: string,
): { gameMode?: RealmGameMode; systemId: string } {
    for (const mode of ALL_REALM_MODES) {
        const prefix = `${mode}:`;
        if (roomId.startsWith(prefix)) {
            return {
                gameMode: mode,
                systemId: roomId.slice(prefix.length),
            };
        }
    }
    if (roomId.startsWith('sandbox:')) {
        return {
            gameMode: DEFAULT_REALM_MODE,
            systemId: roomId.slice('sandbox:'.length),
        };
    }
    return { systemId: roomId };
}
