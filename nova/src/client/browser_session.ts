import { isRight } from 'nova_ecs/either';
import type { EncodedEntity } from 'nova_ecs/plugins/serializer_plugin';
import { filter, firstValueFrom, map, Subscription, take, timeout } from 'rxjs';
import type { CommunicatorClient } from '../communication/CommunicatorClient';
import {
    getPersistentPlayerTokenForRealm,
    setActivePlayerRealm,
} from '../communication/player_identity';
import type { SocketChannelClient } from '../communication/SocketChannelClient';
import type { CompatibilityProfile } from '../nova_plugin/entity_budget';
import {
    PlayerData,
    PlayerSnapshotSummary,
    PlayerState,
} from '../nova_plugin/player_state';
import { normalizeRealmMode, RealmGameMode } from '../nova_plugin/realm';
import type { GameData } from './gamedata/GameData';
import { LoadCancelledError } from './load_cancellation';
import type { StartMenuSelection } from './start_menu';

const PLAYER_STATE_FETCH_TIMEOUT_MS = 5_000;
const HANDSHAKE_PLAYER_DATA_TIMEOUT_MS = 1_000;
const COMMUNICATOR_UUID_TIMEOUT_MS = 5_000;

/**
 * Decodes a server-sent `PlayerData` payload whether sent directly or wrapped
 * inside a main-room wire envelope `{ room, message }`.
 */
export function decodeServerPlayerDataMessage(message: unknown): PlayerData | undefined {
    const direct = PlayerData.decode(message);
    if (isRight(direct)) {
        return direct.right;
    }
    if (message && typeof message === 'object' && 'message' in message) {
        const wrapped = PlayerData.decode((message as { message: unknown }).message);
        if (isRight(wrapped)) {
            return wrapped.right;
        }
    }
    return undefined;
}

/**
 * Returns true if a deceased pilot has not yet been archived in the snapshot list.
 */
export function shouldArchiveDeathPilot(
    state: PlayerState,
    existingSnapshots: readonly PlayerSnapshotSummary[],
): boolean {
    if (state.diedAt === undefined) {
        return false;
    }
    return !existingSnapshots.some(snapshot =>
        snapshot.diedAt === state.diedAt
        && snapshot.pilotName === state.pilotName,
    );
}

/**
 * Reconstructs menu `PlayerData` after a failed or cancelled flight launch so
 * the Start Menu stays on the chosen realm and pilot without leaking metadata
 * across realms.
 */
export function buildRetryPlayerData(options: {
    previousData: PlayerData | undefined;
    selection: StartMenuSelection;
    uuid: string | undefined;
    localPilotId: string | undefined;
}): PlayerData {
    const { previousData, selection, uuid, localPilotId } = options;
    const sameRealm = Boolean(previousData?.playerState)
        && normalizeRealmMode(previousData?.playerState?.gameMode)
            === normalizeRealmMode(selection.playerState.gameMode);
    const retryPlayerData: PlayerData = {
        ...(sameRealm ? previousData : undefined),
        uuid: uuid ?? 'client',
        ...(localPilotId ? { pilotId: localPilotId } : {}),
        playerState: selection.playerState,
    };
    if (selection.ship !== undefined) {
        retryPlayerData.ship = selection.ship;
    } else {
        delete retryPlayerData.ship;
    }
    if (!sameRealm || !selection.continued) {
        delete retryPlayerData.savedAt;
        delete retryPlayerData.quarantine;
    }
    if (!sameRealm) {
        delete retryPlayerData.snapshots;
    }
    return retryPlayerData;
}

export interface ArchivePilotSnapshotRequest {
    state: PlayerState;
    ship?: EncodedEntity;
    replaceCurrent?: PlayerState;
    replaceShip?: EncodedEntity;
}

export interface BrowserSessionOptions {
    channel: SocketChannelClient;
    communicator: CommunicatorClient;
    gameData: GameData;
    onLocalPilotId?: (pilotId: string) => void;
}

/**
 * Manages client-server pilot identity, realm token switching, handshake
 * `PlayerData` reception, server settings fetches, and pilot snapshot HTTP APIs.
 */
export class BrowserSession {
    readonly playerDataPromise: Promise<PlayerData | undefined>;
    private _localPilotId: string | undefined;
    private readonly subscription: Subscription;

    constructor(private readonly options: BrowserSessionOptions) {
        const serverPlayerData$ = this.options.communicator.messages.pipe(
            filter(({ source }) => source === 'server'),
            map(({ message }) => decodeServerPlayerDataMessage(message)),
            filter((data): data is PlayerData => data !== undefined),
        );

        // Keep localPilotId synced whenever the server sends a PlayerData handshake
        // (including after switching realms and reconnecting with another realm token).
        this.subscription = serverPlayerData$.subscribe(data => {
            this.rememberLocalPilotId(data.pilotId);
        });

        // New servers send this after the normal communicator UUID handshake.
        // The timeout keeps clients compatible with older servers.
        this.playerDataPromise = firstValueFrom(serverPlayerData$.pipe(
            take(1),
            timeout({ first: HANDSHAKE_PLAYER_DATA_TIMEOUT_MS }),
        )).catch(() => undefined);
    }

    get localPilotId(): string | undefined {
        return this._localPilotId;
    }

    get playerToken(): string {
        return this.options.channel.playerToken;
    }

    get communicatorUuid(): string | undefined {
        return this.options.communicator.uuid;
    }

    rememberLocalPilotId(pilotId: string | undefined): void {
        if (!pilotId) return;
        this._localPilotId = pilotId;
        this.options.onLocalPilotId?.(pilotId);
    }

    activateRealmToken(realm: RealmGameMode | undefined): string {
        const normalized = normalizeRealmMode(realm);
        setActivePlayerRealm(normalized);
        const token = getPersistentPlayerTokenForRealm(normalized);
        if (this.options.channel.setPlayerToken(token)) {
            this.options.communicator.uuid = undefined;
            this._localPilotId = undefined;
        }
        return token;
    }

    async loadCompatibilityProfile(): Promise<CompatibilityProfile> {
        try {
            const settings = await this.options.gameData.getSettings('game.json');
            if (settings && typeof settings === 'object'
                && 'compatibilityProfile' in settings
                && ((settings as { compatibilityProfile?: unknown })
                    .compatibilityProfile === 'classic')) {
                return 'classic';
            }
        } catch {
            // Older servers do not have game.json; modern is the safe default.
        }
        return 'modern';
    }

    async loadControlSettings(): Promise<unknown> {
        try {
            return await this.options.gameData.getSettings('controls.json');
        } catch {
            return undefined;
        }
    }

    async loadPersistedPlayerData(
        token: string = this.options.channel.playerToken,
    ): Promise<PlayerData | undefined> {
        const controller = typeof AbortController !== 'undefined'
            ? new AbortController() : undefined;
        const timer = controller
            ? setTimeout(() => controller.abort(), PLAYER_STATE_FETCH_TIMEOUT_MS)
            : undefined;
        try {
            const response = await fetch(
                `/player/state?token=${encodeURIComponent(token)}`,
                controller ? { signal: controller.signal } : undefined,
            );
            if (!response.ok) {
                return undefined;
            }
            const decoded = PlayerData.decode(await response.json() as unknown);
            if (isRight(decoded)) {
                this.rememberLocalPilotId(decoded.right.pilotId);
                return decoded.right;
            }
            return undefined;
        } catch {
            return undefined;
        } finally {
            if (timer !== undefined) clearTimeout(timer);
        }
    }

    async switchRealmSession(
        realm: RealmGameMode,
    ): Promise<PlayerData | undefined> {
        const token = this.activateRealmToken(realm);
        return this.loadPersistedPlayerData(token);
    }

    async waitForCommunicatorUuid(
        timeoutMs: number = COMMUNICATOR_UUID_TIMEOUT_MS,
        signal?: AbortSignal,
    ): Promise<void> {
        const deadline = Date.now() + timeoutMs;
        while (!this.options.communicator.uuid && Date.now() < deadline) {
            if (signal?.aborted) {
                throw new LoadCancelledError();
            }
            await new Promise(resolve => setTimeout(resolve, 10));
        }
        if (signal?.aborted) {
            throw new LoadCancelledError();
        }
        if (!this.options.communicator.uuid) {
            throw new Error('Communicator handshake did not complete');
        }
    }

    async loadSnapshotSummaries(): Promise<PlayerSnapshotSummary[]> {
        try {
            const response = await fetch(
                `/player/snapshots?token=${encodeURIComponent(this.options.channel.playerToken)}`,
            );
            if (!response.ok) {
                return [];
            }
            const raw = await response.json() as unknown;
            if (!Array.isArray(raw)) {
                return [];
            }
            return raw
                .map(value => PlayerSnapshotSummary.decode(value))
                .filter(isRight)
                .map(decoded => decoded.right);
        } catch {
            return [];
        }
    }

    async archivePilotSnapshot(
        request: ArchivePilotSnapshotRequest,
    ): Promise<PlayerSnapshotSummary[] | undefined> {
        try {
            const response = await fetch('/player/snapshots', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    token: this.options.channel.playerToken,
                    state: request.state,
                    ...(request.ship === undefined
                        ? {}
                        : { ship: request.ship }),
                    ...(request.replaceCurrent === undefined
                        ? {}
                        : { replaceCurrent: request.replaceCurrent }),
                    ...(request.replaceShip === undefined
                        ? {}
                        : { replaceShip: request.replaceShip }),
                    reason: 'manual',
                }),
            });
            if (!response.ok) {
                return undefined;
            }
            const raw = await response.json() as unknown;
            if (!Array.isArray(raw)) {
                return undefined;
            }
            return raw
                .map(value => PlayerSnapshotSummary.decode(value))
                .filter(isRight)
                .map(decoded => decoded.right);
        } catch {
            return undefined;
        }
    }

    async archiveDeathPilotIfNeeded(
        state: PlayerState,
        ship?: EncodedEntity,
    ): Promise<PlayerSnapshotSummary[] | undefined> {
        if (state.diedAt === undefined) {
            return undefined;
        }
        const existing = await this.loadSnapshotSummaries();
        if (!shouldArchiveDeathPilot(state, existing)) {
            return existing;
        }
        return this.archivePilotSnapshot({ state, ship });
    }

    async restoreSnapshot(snapshotId: string): Promise<PlayerData | undefined> {
        const response = await fetch(
            `/player/snapshots/${encodeURIComponent(snapshotId)}/restore`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ token: this.options.channel.playerToken }),
            },
        );
        if (!response.ok) {
            return undefined;
        }
        const decoded = PlayerData.decode(await response.json() as unknown);
        if (isRight(decoded)) {
            this.rememberLocalPilotId(decoded.right.pilotId);
            return decoded.right;
        }
        return undefined;
    }

    dispose(): void {
        this.subscription.unsubscribe();
    }
}
