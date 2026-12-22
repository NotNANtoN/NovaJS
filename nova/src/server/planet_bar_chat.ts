export interface BarPilotPresence {
    readonly pilotId: string;
    readonly pilotName: string;
    readonly shipId: string;
    readonly lastSeenAt: number;
}

export interface BarChatMessage {
    readonly id: number;
    readonly pilotId: string;
    readonly pilotName: string;
    readonly text: string;
    readonly sentAt: number;
}

export interface BarRoomSnapshot {
    readonly planetId: string;
    readonly gameMode: string;
    readonly pilotsInPort: readonly BarPilotPresence[];
    readonly messages: readonly BarChatMessage[];
}

export const BAR_PRESENCE_TTL_MS = 20_000;
export const BAR_MAX_MESSAGES_PER_ROOM = 40;
export const BAR_MAX_MESSAGE_LENGTH = 200;
export const BAR_MIN_POST_INTERVAL_MS = 500;
export const BAR_MAX_ROOMS = 128;

interface InternalBarRoom {
    readonly presence: Map<string, BarPilotPresence>;
    readonly messages: BarChatMessage[];
    lastActiveAt: number;
}

export function sanitizeBarChatText(raw: unknown): string {
    if (typeof raw !== 'string') return '';
    // Strip ASCII control characters and collapse runs of whitespace into single spaces.
    let out = '';
    for (let i = 0; i < raw.length; i++) {
        const code = raw.charCodeAt(i);
        if (code < 0x20 || code === 0x7f) {
            out += ' ';
        } else {
            out += raw[i];
        }
    }
    return out.replace(/\s+/g, ' ').trim().slice(0, BAR_MAX_MESSAGE_LENGTH);
}

export function sanitizeBarPilotName(raw: unknown): string {
    const cleaned = sanitizeBarChatText(raw).slice(0, 32);
    return cleaned || 'Pilot';
}

function roomKey(gameMode: string, planetId: string): string {
    return `${gameMode}\0${planetId}`;
}

/**
 * In-memory, per-(realm, planet) Spaceport Bar presence & chat store.
 * Bounded by room count, message ring buffer, and presence TTL so it stays
 * constant-memory on the single-vCPU production server.
 */
export class PlanetBarChatStore {
    private readonly rooms = new Map<string, InternalBarRoom>();
    private readonly lastPostByPilot = new Map<string, number>();
    private nextMessageId = 1;

    private getOrCreateRoom(gameMode: string, planetId: string, now: number): InternalBarRoom {
        const key = roomKey(gameMode, planetId);
        let room = this.rooms.get(key);
        if (!room) {
            if (this.rooms.size >= BAR_MAX_ROOMS) {
                this.evictOldestRoom();
            }
            room = { presence: new Map(), messages: [], lastActiveAt: now };
            this.rooms.set(key, room);
        }
        room.lastActiveAt = now;
        return room;
    }

    private evictOldestRoom(): void {
        let oldestKey: string | undefined;
        let oldestAt = Infinity;
        for (const [key, room] of this.rooms) {
            if (room.lastActiveAt < oldestAt) {
                oldestAt = room.lastActiveAt;
                oldestKey = key;
            }
        }
        if (oldestKey !== undefined) {
            this.rooms.delete(oldestKey);
        }
    }

    private prunePresence(room: InternalBarRoom, now: number): void {
        for (const [pilotId, entry] of room.presence) {
            if (now - entry.lastSeenAt > BAR_PRESENCE_TTL_MS) {
                room.presence.delete(pilotId);
            }
        }
    }

    private pruneRateLimitMap(now: number): void {
        if (this.lastPostByPilot.size <= 256) return;
        for (const [pilotId, sentAt] of this.lastPostByPilot) {
            if (now - sentAt > 60_000) {
                this.lastPostByPilot.delete(pilotId);
            }
        }
    }

    heartbeat(
        gameMode: string,
        planetId: string,
        pilot: { pilotId: string; pilotName: string; shipId: string },
        now = Date.now(),
    ): BarRoomSnapshot {
        const room = this.getOrCreateRoom(gameMode, planetId, now);
        this.prunePresence(room, now);
        room.presence.set(pilot.pilotId, {
            pilotId: pilot.pilotId,
            pilotName: sanitizeBarPilotName(pilot.pilotName),
            shipId: pilot.shipId,
            lastSeenAt: now,
        });
        return this.snapshotRoom(gameMode, planetId, room);
    }

    leave(gameMode: string, planetId: string, pilotId: string, now = Date.now()): void {
        const room = this.rooms.get(roomKey(gameMode, planetId));
        if (!room) return;
        room.presence.delete(pilotId);
        this.prunePresence(room, now);
    }

    snapshot(gameMode: string, planetId: string, now = Date.now()): BarRoomSnapshot {
        const room = this.rooms.get(roomKey(gameMode, planetId));
        if (!room) {
            return {
                planetId,
                gameMode,
                pilotsInPort: [],
                messages: [],
            };
        }
        this.prunePresence(room, now);
        return this.snapshotRoom(gameMode, planetId, room);
    }

    postMessage(
        gameMode: string,
        planetId: string,
        pilot: { pilotId: string; pilotName: string; shipId: string },
        rawText: unknown,
        now = Date.now(),
    ):
        | { readonly ok: true; readonly message: BarChatMessage; readonly snapshot: BarRoomSnapshot }
        | { readonly ok: false; readonly status: 400 | 429; readonly error: string } {
        const text = sanitizeBarChatText(rawText);
        if (!text) {
            return { ok: false, status: 400, error: 'Message cannot be empty' };
        }
        const lastSent = this.lastPostByPilot.get(pilot.pilotId);
        if (lastSent !== undefined && now - lastSent < BAR_MIN_POST_INTERVAL_MS) {
            return { ok: false, status: 429, error: 'Please wait a moment before sending another message' };
        }
        this.pruneRateLimitMap(now);
        this.lastPostByPilot.set(pilot.pilotId, now);

        const room = this.getOrCreateRoom(gameMode, planetId, now);
        this.prunePresence(room, now);
        const pilotName = sanitizeBarPilotName(pilot.pilotName);
        room.presence.set(pilot.pilotId, {
            pilotId: pilot.pilotId,
            pilotName,
            shipId: pilot.shipId,
            lastSeenAt: now,
        });

        const message: BarChatMessage = {
            id: this.nextMessageId++,
            pilotId: pilot.pilotId,
            pilotName,
            text,
            sentAt: now,
        };
        room.messages.push(message);
        if (room.messages.length > BAR_MAX_MESSAGES_PER_ROOM) {
            room.messages.splice(0, room.messages.length - BAR_MAX_MESSAGES_PER_ROOM);
        }
        return {
            ok: true,
            message,
            snapshot: this.snapshotRoom(gameMode, planetId, room),
        };
    }

    private snapshotRoom(gameMode: string, planetId: string, room: InternalBarRoom): BarRoomSnapshot {
        const pilotsInPort = [...room.presence.values()].sort((a, b) =>
            a.pilotName.localeCompare(b.pilotName) || a.pilotId.localeCompare(b.pilotId));
        return {
            planetId,
            gameMode,
            pilotsInPort,
            messages: room.messages.slice(),
        };
    }
}
