import {
    getPersistentPlayerToken,
    normalizePlayerIdentityRealm,
} from '../communication/player_identity';
import { normalizeRealmMode, RealmGameMode } from '../nova_plugin/realm';

export interface BarPilotPresenceDto {
    readonly pilotId: string;
    readonly pilotName: string;
    readonly shipId: string;
    readonly lastSeenAt: number;
}

export interface BarChatMessageDto {
    readonly id: number;
    readonly pilotId: string;
    readonly pilotName: string;
    readonly text: string;
    readonly sentAt: number;
}

export interface BarChatSnapshotDto {
    readonly planetId: string;
    readonly gameMode: string;
    readonly pilotsInPort: readonly BarPilotPresenceDto[];
    readonly messages: readonly BarChatMessageDto[];
}

function resolveToken(gameMode: RealmGameMode): string | undefined {
    try {
        const realm = normalizePlayerIdentityRealm(gameMode);
        const token = getPersistentPlayerToken(undefined, realm);
        return token || undefined;
    } catch {
        return undefined;
    }
}

export async function fetchBarChatSnapshot(
    planetId: string,
    rawGameMode: string | undefined,
    heartbeat = true,
): Promise<BarChatSnapshotDto | undefined> {
    if (typeof fetch !== 'function') return undefined;
    const gameMode = normalizeRealmMode(rawGameMode);
    try {
        const params = new URLSearchParams({ planetId, gameMode });
        const token = heartbeat ? resolveToken(gameMode) : undefined;
        const headers: Record<string, string> = {};
        if (token) {
            headers['X-Nova-Player-Token'] = token;
        }
        const res = await fetch(`/api/bar/chat?${params.toString()}`, {
            method: 'GET',
            headers,
        });
        if (!res.ok) return undefined;
        return await res.json() as BarChatSnapshotDto;
    } catch {
        return undefined;
    }
}

export async function postBarChatMessage(
    planetId: string,
    rawGameMode: string | undefined,
    text: string,
): Promise<
    | { readonly ok: true; readonly snapshot: BarChatSnapshotDto }
    | { readonly ok: false; readonly error: string }
> {
    if (typeof fetch !== 'function') {
        return { ok: false, error: 'Chat unavailable offline' };
    }
    const gameMode = normalizeRealmMode(rawGameMode);
    const token = resolveToken(gameMode);
    if (!token) {
        return { ok: false, error: 'Missing pilot session' };
    }
    try {
        const res = await fetch('/api/bar/chat', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token, planetId, gameMode, text }),
        });
        if (!res.ok) {
            const msg = await res.text().catch(() => '');
            return { ok: false, error: msg || `Unable to send (${res.status})` };
        }
        const payload = await res.json() as { snapshot?: BarChatSnapshotDto };
        if (!payload.snapshot) {
            return { ok: false, error: 'Malformed server response' };
        }
        return { ok: true, snapshot: payload.snapshot };
    } catch {
        return { ok: false, error: 'Network error' };
    }
}

export async function notifyBarLeave(
    planetId: string,
    rawGameMode: string | undefined,
): Promise<void> {
    if (typeof fetch !== 'function') return;
    const gameMode = normalizeRealmMode(rawGameMode);
    const token = resolveToken(gameMode);
    if (!token) return;
    try {
        await fetch('/api/bar/leave', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token, planetId, gameMode }),
        });
    } catch {
        // Best-effort cleanup; server presence TTL expires stale entries automatically.
    }
}
