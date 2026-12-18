import { getDefaultMissionData, MissionData } from 'novadatainterface/MissionData';
import {
    CONQUEST_AURORA_PLANET,
    CONQUEST_AURORA_SYSTEM,
    CONQUEST_FRONTIER_SYSTEM,
    CONQUEST_SOL_PLANET,
    CONQUEST_SOL_SYSTEM,
    ConquestFaction,
    ConquestSectorOwner,
    conquestFactionFromGovt,
    conquestHomePlanetForFaction,
    conquestHomeSystemForFaction,
    playerConquestFaction,
} from './conquest_config';
import type { ActiveMission, PlayerState } from './player_state';

export const CONQUEST_CONTRACT_PREFIX = 'conquest:contract:';

export type ConquestContractKind = 'raiders' | 'ore' | 'frontier' | 'capital';

export interface ConquestContractMeta {
    kind: ConquestContractKind;
    faction: ConquestFaction;
    targetCount: number;
    warScoreReward: number;
    creditReward: number;
    unitLabel: string;
}

export interface ConquestContractOffer {
    mission: MissionData;
    meta: ConquestContractMeta;
    destinationPlanetId: string;
    destinationSystemId: string;
}

export interface ConquestContractCompletion {
    missionId: string;
    title: string;
    kind: ConquestContractKind;
    faction: ConquestFaction;
    creditReward: number;
    warScoreReward: number;
}

export type ConquestContractEvent =
    | { kind: 'kill'; victimTier: number; victimFaction: ConquestFaction }
    | { kind: 'ore'; tons: number }
    | { kind: 'capture'; systemId: string; newOwner: ConquestFaction };

export interface GenerateConquestContractsInput {
    currentSystemId: string;
    currentPlanetId: string;
    faction: ConquestFaction;
    activeMissions: readonly ActiveMission[];
    frontierOwner?: ConquestSectorOwner;
}

export function isConquestContractId(missionId: string | undefined): boolean {
    return Boolean(missionId && missionId.startsWith(CONQUEST_CONTRACT_PREFIX));
}

export function getConquestContractMeta(
    mission: Pick<ActiveMission, 'missionId' | 'missionData'> | undefined,
): ConquestContractMeta | undefined {
    if (!mission || !isConquestContractId(mission.missionId)) {
        return undefined;
    }
    const raw = (mission.missionData as { conquestContract?: ConquestContractMeta } | undefined)
        ?.conquestContract;
    if (!raw || typeof raw.kind !== 'string') {
        return undefined;
    }
    return raw;
}

function makeContractMissionData(params: {
    id: string;
    name: string;
    brief: string;
    quickBrief: string;
    compText: string;
    payVal: number;
    targetCount: number;
    meta: ConquestContractMeta;
}): MissionData & { conquestContract: ConquestContractMeta } {
    return {
        ...getDefaultMissionData(),
        id: params.id,
        name: params.name,
        briefText: params.brief,
        quickBrief: params.quickBrief,
        offerText: params.brief,
        compText: params.compText,
        payVal: params.payVal,
        canAbort: true,
        // Use shipCount / shipGoal / shipSyst=-6 ("any system") so acceptMission
        // resolves cleanly and initializes shipGoalProgress automatically!
        shipCount: params.targetCount,
        shipGoal: 0,
        shipSyst: -6,
        travelStel: -1,
        returnStel: -1,
        cargoType: -1,
        cargoQty: -1,
        conquestContract: params.meta,
    };
}

/**
 * Generates active War Contracts for Conquest spaceport Mission BBS boards.
 * Skips any contract kind the pilot already holds as an active mission.
 */
export function generateConquestWarContracts(
    input: GenerateConquestContractsInput,
): ConquestContractOffer[] {
    const enemyName = input.faction === 'auroran' ? 'Federation' : 'Auroran';
    const factionName = input.faction === 'auroran' ? 'Auroran Empire' : 'Federation';
    const homeSystem = conquestHomeSystemForFaction(input.faction);
    const homePlanet = conquestHomePlanetForFaction(input.faction);
    const enemySystem = input.faction === 'auroran'
        ? CONQUEST_SOL_SYSTEM
        : CONQUEST_AURORA_SYSTEM;
    const activeKinds = new Set<ConquestContractKind>();
    for (const active of input.activeMissions) {
        if (active.state !== 'active') continue;
        const meta = getConquestContractMeta(active);
        if (meta) {
            activeKinds.add(meta.kind);
        }
    }

    const frontierHeldByUs = input.frontierOwner === input.faction;
    const definitions: Array<{
        kind: ConquestContractKind;
        name: string;
        brief: string;
        quickBrief: string;
        compText: string;
        targetCount: number;
        creditReward: number;
        warScoreReward: number;
        unitLabel: string;
        targetSystem: string;
        targetPlanet: string;
    }> = [
        {
            kind: 'raiders',
            name: `War Contract: Destroy 3 ${enemyName} Raiders`,
            brief: `${factionName} Fleet Command authorizes a strike bounty. Destroy 3 ${enemyName} warships anywhere in the Conquest corridor (Sol, Frontier, or Aurora). Payout triggers automatically on your 3rd kill or upon docking.`,
            quickBrief: `Destroy 3 ${enemyName} warships in the Conquest corridor (+45,000 cr, +40 War Score).`,
            compText: `Confirmed 3 ${enemyName} kills. Fleet Command wires 45,000 credits and +40 War Score to ${factionName}!`,
            targetCount: 3,
            creditReward: 45_000,
            warScoreReward: 40,
            unitLabel: `${enemyName} ships`,
            targetSystem: CONQUEST_FRONTIER_SYSTEM,
            targetPlanet: homePlanet,
        },
        {
            kind: 'ore',
            name: 'War Contract: Deliver 12t War Effort Ore',
            brief: `${factionName} shipyards need raw materials to sustain the frontline fleet. Mine asteroids or harvest planets and deliver/sell 12 tons of cargo at any spaceport (Frontier & cross-system deliveries pay +25% bonus credits!).`,
            quickBrief: 'Deliver and sell 12 tons of mined or harvested cargo at a spaceport (+35,000 cr, +30 War Score).',
            compText: `Ore delivery verified! Shipyards credit you 35,000 cr and add +30 War Score to ${factionName}.`,
            targetCount: 12,
            creditReward: 35_000,
            warScoreReward: 30,
            unitLabel: 'tons delivered',
            targetSystem: input.currentSystemId || homeSystem,
            targetPlanet: input.currentPlanetId || homePlanet,
        },
        {
            kind: 'frontier',
            name: frontierHeldByUs
                ? 'War Contract: Push the Enemy Frontline'
                : 'War Contract: Capture the Frontier Sector',
            brief: frontierHeldByUs
                ? `The Frontier is ours! Push forward and participate in capturing a contested or enemy orbital zone in the corridor to break ${enemyName} morale.`
                : `Hold orbital space around the Frontier Sector (Alpha Centauri) until it flips to ${factionName} control. Capturing the Frontier accelerates war score generation and deploys allied patrols!`,
            quickBrief: frontierHeldByUs
                ? 'Participate in capturing any sector for your faction (+60,000 cr, +60 War Score).'
                : 'Capture the Frontier Sector (Alpha Centauri) for your faction (+60,000 cr, +60 War Score).',
            compText: `Orbital superiority secured! ${factionName} awards 60,000 credits and +60 War Score.`,
            targetCount: 1,
            creditReward: 60_000,
            warScoreReward: 60,
            unitLabel: 'sector captured',
            targetSystem: frontierHeldByUs ? enemySystem : CONQUEST_FRONTIER_SYSTEM,
            targetPlanet: input.faction === 'auroran' ? CONQUEST_AURORA_PLANET : CONQUEST_SOL_PLANET,
        },
        {
            kind: 'capital',
            name: `War Contract: Sink an Enemy ${enemyName} Heavy Warship`,
            brief: `High-value target contract: destroy at least 1 heavy ${enemyName} warship (Tier 3+ Gunship, Frigate, Cruiser, Destroyer, or Carrier) to cripple their offensive.`,
            quickBrief: `Destroy 1 Tier 3+ ${enemyName} heavy warship (+85,000 cr, +75 War Score).`,
            compText: `Heavy warship neutralized! Fleet Command pays 85,000 cr and +75 War Score to ${factionName}.`,
            targetCount: 1,
            creditReward: 85_000,
            warScoreReward: 75,
            unitLabel: 'heavy warship',
            targetSystem: enemySystem,
            targetPlanet: homePlanet,
        },
    ];

    const offers: ConquestContractOffer[] = [];
    for (const def of definitions) {
        if (activeKinds.has(def.kind)) {
            continue;
        }
        const meta: ConquestContractMeta = {
            kind: def.kind,
            faction: input.faction,
            targetCount: def.targetCount,
            warScoreReward: def.warScoreReward,
            creditReward: def.creditReward,
            unitLabel: def.unitLabel,
        };
        const id = `${CONQUEST_CONTRACT_PREFIX}${def.kind}:${input.faction}`;
        const mission = makeContractMissionData({
            id,
            name: def.name,
            brief: def.brief,
            quickBrief: def.quickBrief,
            compText: def.compText,
            payVal: def.creditReward,
            targetCount: def.targetCount,
            meta,
        });
        offers.push({
            mission,
            meta,
            destinationPlanetId: def.targetPlanet,
            destinationSystemId: def.targetSystem,
        });
    }
    return offers;
}

/**
 * Advances active Conquest War Contracts for a player on a gameplay event
 * (enemy kill, ore scooped, or sector captured). When `autoClaim` is true
 * (default on server), completed contracts immediately remove themselves from
 * `state.activeMissions` and return completions so the server awards credits
 * and faction war score cleanly!
 */
export function advanceConquestContracts(
    state: PlayerState,
    event: ConquestContractEvent,
    autoClaim = true,
): ConquestContractCompletion[] {
    if (!state.activeMissions || state.activeMissions.length === 0) {
        return [];
    }
    const playerFaction = conquestFactionFromGovt(playerConquestFaction(state));
    const completed: ConquestContractCompletion[] = [];

    for (let i = state.activeMissions.length - 1; i >= 0; i--) {
        const entry = state.activeMissions[i]!;
        if (entry.state !== 'active') continue;
        const meta = getConquestContractMeta(entry);
        if (!meta) continue;

        let delta = 0;
        if (event.kind === 'kill') {
            if (event.victimFaction === playerFaction) {
                continue;
            }
            if (meta.kind === 'raiders') {
                delta = 1;
            } else if (meta.kind === 'capital' && event.victimTier >= 3) {
                delta = 1;
            }
        } else if (event.kind === 'ore' && meta.kind === 'ore') {
            delta = Math.max(1, Math.floor(event.tons));
        } else if (event.kind === 'capture' && meta.kind === 'frontier') {
            if (event.newOwner === playerFaction) {
                delta = 1;
            }
        }

        if (delta <= 0) {
            continue;
        }

        if (!entry.shipGoalProgress) {
            entry.shipGoalProgress = {
                goal: 0,
                total: meta.targetCount,
                destroyed: 0,
                disabled: 0,
                boarded: 0,
                observed: 0,
                lost: 0,
                completed: false,
                shipDoneApplied: false,
            };
        }
        entry.shipGoalProgress.destroyed = Math.min(
            entry.shipGoalProgress.total,
            entry.shipGoalProgress.destroyed + delta,
        );
        if (entry.shipGoalProgress.destroyed >= entry.shipGoalProgress.total) {
            entry.shipGoalProgress.completed = true;
            completed.push({
                missionId: entry.missionId,
                title: (entry.missionData as { name?: string } | undefined)?.name ?? 'War Contract',
                kind: meta.kind,
                faction: playerFaction,
                creditReward: meta.creditReward,
                warScoreReward: meta.warScoreReward,
            });
            if (autoClaim) {
                state.credits = Math.max(0, (state.credits ?? 0) + meta.creditReward);
                state.activeMissions.splice(i, 1);
            }
        }
    }

    return completed;
}

/**
 * Claims any completed-but-unpaid Conquest War Contracts when a player lands
 * at a Conquest spaceport.
 */
export function claimCompletedConquestContracts(
    state: PlayerState,
): {
    claimed: ConquestContractCompletion[];
    totalCredits: number;
    totalWarScore: number;
} {
    const claimed: ConquestContractCompletion[] = [];
    let totalCredits = 0;
    let totalWarScore = 0;
    if (!state.activeMissions || state.activeMissions.length === 0) {
        return { claimed, totalCredits, totalWarScore };
    }
    const playerFaction = conquestFactionFromGovt(playerConquestFaction(state));
    for (let i = state.activeMissions.length - 1; i >= 0; i--) {
        const entry = state.activeMissions[i]!;
        if (entry.state !== 'active') continue;
        const meta = getConquestContractMeta(entry);
        if (!meta || !entry.shipGoalProgress?.completed) continue;
        claimed.push({
            missionId: entry.missionId,
            title: (entry.missionData as { name?: string } | undefined)?.name ?? 'War Contract',
            kind: meta.kind,
            faction: playerFaction,
            creditReward: meta.creditReward,
            warScoreReward: meta.warScoreReward,
        });
        totalCredits += meta.creditReward;
        totalWarScore += meta.warScoreReward;
        state.credits = Math.max(0, (state.credits ?? 0) + meta.creditReward);
        state.activeMissions.splice(i, 1);
    }
    return { claimed, totalCredits, totalWarScore };
}

export function formatConquestContractProgress(
    entry: Pick<ActiveMission, 'missionId' | 'missionData' | 'shipGoalProgress'>,
): string | undefined {
    const meta = getConquestContractMeta(entry);
    if (!meta) {
        return undefined;
    }
    const done = entry.shipGoalProgress?.destroyed ?? 0;
    const total = entry.shipGoalProgress?.total ?? meta.targetCount;
    const shortName = meta.kind === 'raiders'
        ? 'Raiders'
        : meta.kind === 'ore'
            ? 'Ore Quota'
            : meta.kind === 'frontier'
                ? 'Sector Capture'
                : 'Heavy Kill';
    return `${shortName}: ${done}/${total} ${meta.unitLabel}`;
}
