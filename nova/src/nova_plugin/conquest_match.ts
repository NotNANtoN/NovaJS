import * as t from 'io-ts';
import { Component } from 'nova_ecs/component';
import { excludeFromStateHash, replicationPolicies } from 'nova_ecs/plugins/multiplayer_plugin';
import { Resource } from 'nova_ecs/resource';
import type { Entity } from 'nova_ecs/entity';
import {
    CONQUEST_AURORA_SYSTEM,
    CONQUEST_CORRIDOR_SYSTEMS,
    CONQUEST_FRONTIER_SYSTEM,
    CONQUEST_SOL_SYSTEM,
    CONQUEST_SYSTEM_LABELS,
    ConquestFaction,
    ConquestFactionCodec,
    ConquestSectorOwner,
    ConquestSectorOwnerCodec,
} from './conquest_config';

export const CONQUEST_STATE_ENTITY_UUID = 'conquest-match-state';
export const CONQUEST_TARGET_SCORE = 1_000;
export const CONQUEST_SECTOR_CAPTURE_RADIUS = 650;
export const CONQUEST_CAPTURE_RATE_PER_SHIP_PER_SEC = 8;
export const CONQUEST_MAX_CAPTURE_RATE_PER_SEC = 24;
export const CONQUEST_TICKETS_PER_SEC_PER_SECTOR = 3;
export const CONQUEST_KILL_WAR_SCORE = 15;
export const CONQUEST_HEAVY_KILL_BONUS_SCORE = 10;
export const CONQUEST_CAPTURE_WAR_SCORE = 100;
export const CONQUEST_CAPTURE_TEAM_CREDIT_BONUS = 25_000;
export const CONQUEST_VICTORY_RESET_DELAY_MS = 18_000;
export const CONQUEST_STATE_BROADCAST_INTERVAL_MS = 250;
const MAX_SCOREBOARD_PILOTS = 12;

export const ConquestSectorStateCodec = t.type({
    systemId: t.string,
    name: t.string,
    owner: ConquestSectorOwnerCodec,
    /** -100 = full Auroran control, 0 = neutral, +100 = full Federation control */
    captureProgress: t.number,
    /** Positive = Federation pushing, Negative = Auroran pushing, 0 = idle/contested */
    capturingRate: t.number,
    contested: t.boolean,
    fedShipsInZone: t.number,
    aurShipsInZone: t.number,
});
export type ConquestSectorState = t.TypeOf<typeof ConquestSectorStateCodec>;

export const ConquestPilotStatCodec = t.type({
    id: t.string,
    name: t.string,
    faction: ConquestFactionCodec,
    kills: t.number,
    captures: t.number,
    bountyEarned: t.number,
    tier: t.number,
    systemId: t.string,
    isBot: t.boolean,
});
export type ConquestPilotStat = t.TypeOf<typeof ConquestPilotStatCodec>;

export const ConquestWorldStateCodec = t.intersection([
    t.type({
        matchNumber: t.number,
        status: t.union([t.literal('active'), t.literal('victory')]),
        targetScore: t.number,
        federationScore: t.number,
        auroranScore: t.number,
        sectors: t.array(ConquestSectorStateCodec),
        topPilots: t.array(ConquestPilotStatCodec),
        updatedAt: t.number,
    }),
    t.partial({
        winner: ConquestFactionCodec,
        victoryReason: t.string,
        resetAt: t.number,
        lastAlert: t.string,
        lastAlertAt: t.number,
    }),
]);
export type ConquestWorldState = t.TypeOf<typeof ConquestWorldStateCodec>;

export const ConquestWorldStateComponent =
    new Component<ConquestWorldState>('ConquestWorldStateComponent');

replicationPolicies.register(ConquestWorldStateComponent, {
    codec: ConquestWorldStateCodec,
    authority: 'server',
});
excludeFromStateHash(ConquestWorldStateComponent.name);

export interface ConquestMatchOptions {
    targetScore?: number;
    resetDelayMs?: number;
}

export interface SectorCaptureStepResult {
    flippedTo?: ConquestFaction;
    previousOwner: ConquestSectorOwner;
    neutralized: boolean;
}

export interface MatchTickResult {
    ticketTicked: boolean;
    victoryTriggered?: ConquestFaction;
    matchReset: boolean;
}

export function createInitialConquestSectors(): ConquestSectorState[] {
    return CONQUEST_CORRIDOR_SYSTEMS.map(systemId => {
        const isSol = systemId === CONQUEST_SOL_SYSTEM;
        const isAurora = systemId === CONQUEST_AURORA_SYSTEM;
        return {
            systemId,
            name: CONQUEST_SYSTEM_LABELS[systemId] ?? systemId,
            owner: isSol ? 'federation' : isAurora ? 'auroran' : 'neutral',
            captureProgress: isSol ? 100 : isAurora ? -100 : 0,
            capturingRate: 0,
            contested: false,
            fedShipsInZone: 0,
            aurShipsInZone: 0,
        };
    });
}

export function createInitialConquestWorldState(
    now = 0,
    options: ConquestMatchOptions = {},
    matchNumber = 1,
): ConquestWorldState {
    return {
        matchNumber,
        status: 'active',
        targetScore: options.targetScore ?? CONQUEST_TARGET_SCORE,
        federationScore: 0,
        auroranScore: 0,
        sectors: createInitialConquestSectors(),
        topPilots: [],
        updatedAt: now,
    };
}

export function cloneConquestWorldState(state: ConquestWorldState): ConquestWorldState {
    return {
        ...state,
        sectors: state.sectors.map(s => ({ ...s })),
        topPilots: state.topPilots.map(p => ({ ...p })),
    };
}

/**
 * Pure orbital sector capture step.
 * - Equal forces in-zone stalemate (`contested = true`, rate = 0).
 * - Outnumbering faction pushes `captureProgress` toward +100 (Federation) or -100 (Auroran).
 * - Crossing 0 neutralizes an enemy-held sector; reaching ±100 flips ownership!
 */
export function advanceSectorCapture(
    sector: ConquestSectorState,
    fedShipsInZone: number,
    aurShipsInZone: number,
    dtSeconds: number,
): SectorCaptureStepResult {
    const previousOwner = sector.owner;
    const cleanFed = Math.max(0, Math.floor(fedShipsInZone));
    const cleanAur = Math.max(0, Math.floor(aurShipsInZone));
    const cleanDt = Math.max(0, Math.min(2, dtSeconds));

    sector.fedShipsInZone = cleanFed;
    sector.aurShipsInZone = cleanAur;
    sector.contested = cleanFed > 0 && cleanAur > 0;

    const advantage = cleanFed - cleanAur;
    if (advantage === 0) {
        sector.capturingRate = 0;
        return { previousOwner, neutralized: false };
    }

    const rawRate = advantage * CONQUEST_CAPTURE_RATE_PER_SHIP_PER_SEC;
    const clampedRate = Math.max(
        -CONQUEST_MAX_CAPTURE_RATE_PER_SEC,
        Math.min(CONQUEST_MAX_CAPTURE_RATE_PER_SEC, rawRate),
    );
    sector.capturingRate = clampedRate;

    const nextProgress = Math.max(
        -100,
        Math.min(100, sector.captureProgress + clampedRate * cleanDt),
    );
    sector.captureProgress = nextProgress;

    let flippedTo: ConquestFaction | undefined;
    let neutralized = false;

    if (nextProgress >= 100 && sector.owner !== 'federation') {
        sector.owner = 'federation';
        sector.captureProgress = 100;
        flippedTo = 'federation';
    } else if (nextProgress <= -100 && sector.owner !== 'auroran') {
        sector.owner = 'auroran';
        sector.captureProgress = -100;
        flippedTo = 'auroran';
    } else if (sector.owner === 'federation' && nextProgress <= 0) {
        sector.owner = 'neutral';
        neutralized = true;
    } else if (sector.owner === 'auroran' && nextProgress >= 0) {
        sector.owner = 'neutral';
        neutralized = true;
    }

    return { flippedTo, previousOwner, neutralized };
}

export function checkConquestVictory(
    state: ConquestWorldState,
): { winner: ConquestFaction; reason: string } | undefined {
    if (state.status !== 'active') {
        return undefined;
    }
    if (state.federationScore >= state.targetScore) {
        return {
            winner: 'federation',
            reason: `Federation reached ${state.targetScore.toLocaleString()} War Score!`,
        };
    }
    if (state.auroranScore >= state.targetScore) {
        return {
            winner: 'auroran',
            reason: `Auroran Empire reached ${state.targetScore.toLocaleString()} War Score!`,
        };
    }
    if (state.sectors.length > 0) {
        const allFed = state.sectors.every(s => s.owner === 'federation');
        if (allFed) {
            return {
                winner: 'federation',
                reason: 'Total Sector Domination — Federation controls the entire corridor!',
            };
        }
        const allAur = state.sectors.every(s => s.owner === 'auroran');
        if (allAur) {
            return {
                winner: 'auroran',
                reason: 'Total Sector Domination — Auroran Empire controls the entire corridor!',
            };
        }
    }
    return undefined;
}

export function conquestSectorOwnerMap(
    state: Pick<ConquestWorldState, 'sectors'> | undefined,
): Record<string, ConquestSectorOwner> {
    const owners: Record<string, ConquestSectorOwner> = {};
    if (!state) {
        return owners;
    }
    for (const sector of state.sectors) {
        owners[sector.systemId] = sector.owner;
    }
    return owners;
}

export function findConquestWorldState(
    entities: ReadonlyMap<string, Entity> | Iterable<Entity> | Iterable<readonly [string, Entity]>,
): ConquestWorldState | undefined {
    if ('get' in entities && typeof entities.get === 'function') {
        const direct = entities.get(CONQUEST_STATE_ENTITY_UUID)
            ?.components.get(ConquestWorldStateComponent);
        if (direct) {
            return direct;
        }
        if ('values' in entities && typeof entities.values === 'function') {
            for (const entity of entities.values()) {
                const state = entity.components.get(ConquestWorldStateComponent);
                if (state) {
                    return state;
                }
            }
            return undefined;
        }
    }
    for (const item of entities as Iterable<Entity | readonly [string, Entity]>) {
        const entity = Array.isArray(item) ? item[1] : (item as Entity);
        const state = entity.components.get(ConquestWorldStateComponent);
        if (state) {
            return state;
        }
    }
    return undefined;
}

/**
 * Shared server-authoritative Conquest match controller spanning all 3 corridor
 * rooms (`Sol`, `Frontier`, `Aurora`) in the Node process.
 */
export class ConquestMatchController {
    private state: ConquestWorldState;
    private readonly pilotStats = new Map<string, ConquestPilotStat>();
    private readonly resetDelayMs: number;
    private readonly targetScore: number;
    private lastTicketTickAt?: number;
    private version = 1;

    constructor(options: ConquestMatchOptions = {}, now = 0) {
        this.targetScore = options.targetScore ?? CONQUEST_TARGET_SCORE;
        this.resetDelayMs = options.resetDelayMs ?? CONQUEST_VICTORY_RESET_DELAY_MS;
        this.state = createInitialConquestWorldState(now, {
            targetScore: this.targetScore,
            resetDelayMs: this.resetDelayMs,
        });
    }

    getState(): ConquestWorldState {
        return this.state;
    }

    getVersion(): number {
        return this.version;
    }

    getSector(systemId: string): ConquestSectorState | undefined {
        return this.state.sectors.find(s => s.systemId === systemId);
    }

    getSectorOwner(systemId: string): ConquestSectorOwner {
        return this.getSector(systemId)?.owner ?? 'neutral';
    }

    resetMatch(now: number, incrementMatchNumber = true): ConquestWorldState {
        const nextMatch = incrementMatchNumber ? this.state.matchNumber + 1 : 1;
        this.pilotStats.clear();
        this.lastTicketTickAt = now;
        this.state = createInitialConquestWorldState(
            now,
            { targetScore: this.targetScore, resetDelayMs: this.resetDelayMs },
            nextMatch,
        );
        if (incrementMatchNumber) {
            this.state.lastAlert = `⚔️ Match #${nextMatch} begun — contest the Frontier Sector!`;
            this.state.lastAlertAt = now;
        }
        this.version++;
        return this.state;
    }

    setAlert(text: string, now: number): void {
        this.state.lastAlert = text;
        this.state.lastAlertAt = now;
        this.state.updatedAt = now;
        this.version++;
    }

    addWarScore(faction: ConquestFaction, points: number, now: number): void {
        if (this.state.status !== 'active' || points <= 0) {
            return;
        }
        if (faction === 'federation') {
            this.state.federationScore = Math.min(
                this.state.targetScore,
                Math.round(this.state.federationScore + points),
            );
        } else {
            this.state.auroranScore = Math.min(
                this.state.targetScore,
                Math.round(this.state.auroranScore + points),
            );
        }
        this.state.updatedAt = now;
        this.evaluateVictory(now);
        this.version++;
    }

    upsertPilot(pilot: {
        id: string;
        name: string;
        faction: ConquestFaction;
        tier: number;
        systemId: string;
        isBot: boolean;
    }): ConquestPilotStat {
        let entry = this.pilotStats.get(pilot.id);
        if (!entry) {
            entry = {
                id: pilot.id,
                name: pilot.name,
                faction: pilot.faction,
                kills: 0,
                captures: 0,
                bountyEarned: 0,
                tier: pilot.tier,
                systemId: pilot.systemId,
                isBot: pilot.isBot,
            };
            this.pilotStats.set(pilot.id, entry);
        } else {
            entry.name = pilot.name;
            entry.faction = pilot.faction;
            entry.tier = pilot.tier;
            entry.systemId = pilot.systemId;
            entry.isBot = pilot.isBot;
        }
        return entry;
    }

    recordKill(params: {
        killerId: string;
        killerName: string;
        killerFaction: ConquestFaction;
        killerTier: number;
        systemId: string;
        isBot: boolean;
        victimTier: number;
        bounty: number;
        now: number;
    }): number {
        const stat = this.upsertPilot({
            id: params.killerId,
            name: params.killerName,
            faction: params.killerFaction,
            tier: params.killerTier,
            systemId: params.systemId,
            isBot: params.isBot,
        });
        stat.kills += 1;
        stat.bountyEarned += Math.max(0, Math.round(params.bounty));

        const warPoints = CONQUEST_KILL_WAR_SCORE
            + (params.victimTier >= 3 ? CONQUEST_HEAVY_KILL_BONUS_SCORE : 0);
        this.addWarScore(params.killerFaction, warPoints, params.now);
        this.refreshTopPilots();
        return warPoints;
    }

    stepSectorCapture(params: {
        systemId: string;
        fedShipsInZone: number;
        aurShipsInZone: number;
        capturingPilotIds: { federation: readonly string[]; auroran: readonly string[] };
        dtSeconds: number;
        now: number;
    }): SectorCaptureStepResult {
        const sector = this.getSector(params.systemId);
        if (!sector || this.state.status !== 'active') {
            return {
                previousOwner: sector?.owner ?? 'neutral',
                neutralized: false,
            };
        }
        const prevRounded = Math.round(sector.captureProgress);
        const prevFed = sector.fedShipsInZone;
        const prevAur = sector.aurShipsInZone;

        const result = advanceSectorCapture(
            sector,
            params.fedShipsInZone,
            params.aurShipsInZone,
            params.dtSeconds,
        );

        if (result.flippedTo) {
            const label = result.flippedTo === 'federation' ? 'Federation' : 'Auroran Empire';
            const sectorLabel = sector.name;
            for (const pid of params.capturingPilotIds[result.flippedTo]) {
                const stat = this.pilotStats.get(pid);
                if (stat) {
                    stat.captures += 1;
                }
            }
            this.state.lastAlert = `🚩 ${label} captured ${sectorLabel}! (+${CONQUEST_CAPTURE_WAR_SCORE} War Score)`;
            this.state.lastAlertAt = params.now;
            this.addWarScore(result.flippedTo, CONQUEST_CAPTURE_WAR_SCORE, params.now);
            this.refreshTopPilots();
        } else if (result.neutralized) {
            this.state.lastAlert = `⚠️ ${sector.name} Sector neutralized — now contested!`;
            this.state.lastAlertAt = params.now;
            this.state.updatedAt = params.now;
            this.version++;
        } else if (
            Math.round(sector.captureProgress) !== prevRounded
            || sector.fedShipsInZone !== prevFed
            || sector.aurShipsInZone !== prevAur
        ) {
            this.state.updatedAt = params.now;
            this.version++;
        }

        return result;
    }

    tickMatch(now: number): MatchTickResult {
        if (this.state.status === 'victory') {
            if (this.state.resetAt !== undefined && now >= this.state.resetAt) {
                this.resetMatch(now, true);
                return { ticketTicked: false, matchReset: true };
            }
            return { ticketTicked: false, matchReset: false };
        }

        // Guard against clock rewinds across independent worlds/tests
        if (this.lastTicketTickAt === undefined || now < this.lastTicketTickAt) {
            this.lastTicketTickAt = now;
            return { ticketTicked: false, matchReset: false };
        }

        const elapsedMs = now - this.lastTicketTickAt;
        if (elapsedMs < 1_000) {
            return { ticketTicked: false, matchReset: false };
        }

        const wholeSeconds = Math.min(10, Math.floor(elapsedMs / 1_000));
        this.lastTicketTickAt += wholeSeconds * 1_000;

        let fedHeld = 0;
        let aurHeld = 0;
        for (const sector of this.state.sectors) {
            if (sector.owner === 'federation') fedHeld++;
            else if (sector.owner === 'auroran') aurHeld++;
        }

        if (fedHeld > 0) {
            this.state.federationScore = Math.min(
                this.state.targetScore,
                this.state.federationScore + fedHeld * CONQUEST_TICKETS_PER_SEC_PER_SECTOR * wholeSeconds,
            );
        }
        if (aurHeld > 0) {
            this.state.auroranScore = Math.min(
                this.state.targetScore,
                this.state.auroranScore + aurHeld * CONQUEST_TICKETS_PER_SEC_PER_SECTOR * wholeSeconds,
            );
        }

        this.state.updatedAt = now;
        this.refreshTopPilots();
        const victoryTriggered = this.evaluateVictory(now);
        this.version++;

        return {
            ticketTicked: true,
            victoryTriggered,
            matchReset: false,
        };
    }

    private evaluateVictory(now: number): ConquestFaction | undefined {
        const result = checkConquestVictory(this.state);
        if (!result) {
            return undefined;
        }
        this.state.status = 'victory';
        this.state.winner = result.winner;
        this.state.victoryReason = result.reason;
        this.state.resetAt = now + this.resetDelayMs;
        this.state.lastAlert = `🏆 VICTORY: ${result.reason}`;
        this.state.lastAlertAt = now;
        this.state.updatedAt = now;
        this.refreshTopPilots();
        return result.winner;
    }

    refreshTopPilots(): void {
        const sorted = [...this.pilotStats.values()].sort((a, b) => {
            const scoreA = a.kills * 100 + a.captures * 250 + Math.floor(a.bountyEarned / 1000);
            const scoreB = b.kills * 100 + b.captures * 250 + Math.floor(b.bountyEarned / 1000);
            if (scoreB !== scoreA) return scoreB - scoreA;
            if (a.isBot !== b.isBot) return a.isBot ? 1 : -1;
            return a.name.localeCompare(b.name);
        });
        this.state.topPilots = sorted.slice(0, MAX_SCOREBOARD_PILOTS).map(p => ({ ...p }));
    }

    toReplicatedSnapshot(): ConquestWorldState {
        return {
            ...this.state,
            sectors: this.state.sectors.map(s => ({
                ...s,
                captureProgress: Math.round(s.captureProgress),
                capturingRate: Math.round(s.capturingRate * 10) / 10,
            })),
            topPilots: this.state.topPilots.map(p => ({ ...p })),
        };
    }
}

export const ConquestMatchControllerResource =
    new Resource<ConquestMatchController>('ConquestMatchControllerResource');

let defaultMatchController = new ConquestMatchController();

export function getConquestMatchController(): ConquestMatchController {
    return defaultMatchController;
}

export function resolveConquestMatchController(
    controller?: ConquestMatchController,
): ConquestMatchController {
    return controller ?? defaultMatchController;
}

export function resetDefaultConquestMatchController(
    options: ConquestMatchOptions = {},
    now = 0,
): ConquestMatchController {
    defaultMatchController = new ConquestMatchController(options, now);
    return defaultMatchController;
}

export function isFrontierSystem(systemId: string | undefined): boolean {
    return systemId === CONQUEST_FRONTIER_SYSTEM;
}
