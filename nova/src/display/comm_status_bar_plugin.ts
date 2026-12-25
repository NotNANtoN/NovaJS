import { EcsEvent } from 'nova_ecs/events';
import { Resource } from 'nova_ecs/resource';

/** Emitted to toggle the `[F2]` Arena Standings dialog from HUD controls. */
export const ToggleScoreboardEvent = new EcsEvent<void>('ToggleScoreboardEvent');

/** Emitted to toggle the `[F1]` Flight Controls dialog from HUD controls. */
export const ToggleFlightGuideEvent = new EcsEvent<void>('ToggleFlightGuideEvent');

export type CommStatusPriority = 'hazard' | 'harvest' | 'notice' | 'broadcast';

export interface CommHazardEntry {
    readonly text: string;
    readonly color: number;
    readonly rank: number;
}

export interface CommHarvestEntry {
    readonly text: string;
    /** Normalized 0..1 progress while actively harvesting; undefined for orbit prompts. */
    readonly progress?: number;
    readonly color: number;
}

export interface CommNoticeEntry {
    readonly text: string;
    readonly color: number;
    readonly expiresAt: number;
}

export interface CommBroadcastEntry {
    readonly text: string;
    readonly color: number;
    readonly rank: number;
}

export interface ResolvedCommLine {
    readonly priority: CommStatusPriority;
    readonly text: string;
    readonly color: number;
    readonly progress?: number;
}

export const COMM_COLOR_HAZARD = 0xe05858;
export const COMM_COLOR_WARNING = 0xe8df7a;
export const COMM_COLOR_HARVEST = 0xe8df7a;
export const COMM_COLOR_NOTICE = 0xffffff;
export const COMM_COLOR_BROADCAST = 0xd4d4d8;

/**
 * Shared ECS state backing the unified EV Nova bottom phosphor status line.
 * Every flight alert surface writes into its own priority channel so critical
 * hazards, planetary harvesting, landing/flight notices, and arena broadcasts
 * never stack into colliding DOM banners.
 */
export class CommStatusBarState {
    private readonly hazards = new Map<string, CommHazardEntry>();
    private harvest?: CommHarvestEntry;
    private notice?: CommNoticeEntry;
    private readonly broadcasts = new Map<string, CommBroadcastEntry>();

    setHazard(key: string, text: string | undefined, color = COMM_COLOR_HAZARD, rank = 1): void {
        const trimmed = text?.trim();
        if (!trimmed) {
            this.hazards.delete(key);
            return;
        }
        this.hazards.set(key, { text: trimmed, color, rank });
    }

    setHarvest(entry: CommHarvestEntry | undefined): void {
        if (!entry || !entry.text.trim()) {
            this.harvest = undefined;
            return;
        }
        this.harvest = {
            text: entry.text.trim(),
            progress: entry.progress !== undefined
                ? Math.max(0, Math.min(1, entry.progress))
                : undefined,
            color: entry.color,
        };
    }

    showNotice(
        text: string,
        now: number,
        durationMs = 3_500,
        color = COMM_COLOR_NOTICE,
    ): void {
        const trimmed = text.trim();
        if (!trimmed) {
            this.notice = undefined;
            return;
        }
        this.notice = {
            text: trimmed,
            color,
            expiresAt: now + Math.max(250, durationMs),
        };
    }

    clearNotice(): void {
        this.notice = undefined;
    }

    setBroadcast(
        key: string,
        text: string | undefined,
        color = COMM_COLOR_BROADCAST,
        rank = 1,
    ): void {
        const trimmed = text?.trim();
        if (!trimmed) {
            this.broadcasts.delete(key);
            return;
        }
        this.broadcasts.set(key, { text: trimmed, color, rank });
    }

    expire(now: number): void {
        if (this.notice && now >= this.notice.expiresAt) {
            this.notice = undefined;
        }
    }

    resolve(now: number): ResolvedCommLine | undefined {
        this.expire(now);

        // Priority 1: Critical hazards (missile lock, solar corona, perimeter breach)
        let topHazard: CommHazardEntry | undefined;
        for (const entry of this.hazards.values()) {
            if (!topHazard || entry.rank > topHazard.rank) {
                topHazard = entry;
            }
        }
        if (topHazard) {
            return {
                priority: 'hazard',
                text: topHazard.text,
                color: topHazard.color,
            };
        }

        // Priority 2: Active planetary harvest / orbital harvest prompt
        if (this.harvest) {
            return {
                priority: 'harvest',
                text: this.harvest.text,
                color: this.harvest.color,
                progress: this.harvest.progress,
            };
        }

        // Priority 3: Landing / jump / boarding / safe-orbit / F1 hint notices
        if (this.notice) {
            return {
                priority: 'notice',
                text: this.notice.text,
                color: this.notice.color,
            };
        }

        // Priority 4: Arena broadcasts & sector capture status
        let topBroadcast: CommBroadcastEntry | undefined;
        for (const entry of this.broadcasts.values()) {
            if (!topBroadcast || entry.rank > topBroadcast.rank) {
                topBroadcast = entry;
            }
        }
        if (topBroadcast) {
            return {
                priority: 'broadcast',
                text: topBroadcast.text,
                color: topBroadcast.color,
            };
        }

        return undefined;
    }

    clearAll(): void {
        this.hazards.clear();
        this.harvest = undefined;
        this.notice = undefined;
        this.broadcasts.clear();
    }
}

export const CommStatusBarResource =
    new Resource<CommStatusBarState>('CommStatusBarResource');

export function resolvePrimaryCommLine(
    state: CommStatusBarState | undefined,
    now: number,
): ResolvedCommLine | undefined {
    return state?.resolve(now);
}
