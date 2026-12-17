import { Entity } from 'nova_ecs/entity';
import { LastAttackerComponent } from '../death_plugin';
import {
    isPersonallyProvoked,
    isProvoked,
    ProvocationState,
} from '../npc_hostility';
import {
    AURORAN_GOVT,
    CONQUEST_TACTICAL_AWARENESS_RADIUS,
    ConquestBotState,
    estimateHullCombatTier,
    evaluateShipCombatPower,
    FEDERATION_GOVT,
    isConquestMode,
    playerConquestFaction,
    scoreEnemyTargetUtility,
} from '../conquest_config';
import { ConquestBotsRows, ConquestShipsRows } from './runtime';

export interface BotTacticalCache {
    friendlyPower: number;
    enemyPower: number;
    maxEnemyTier: number;
    bestEnemyUuid: string | undefined;
    closestEnemyUuid: string | undefined;
    closestEnemyDistSq: number;
    retreatRecommended: boolean;
    assessedAt: number;
    lastAttacker: string | undefined;
    provocationSig: number;
    shipCount: number;
}

export interface TacticalShipSummary {
    uuid: string;
    x: number;
    y: number;
    govtId: number | undefined;
    isPlayer: boolean;
    isConquestPlayer: boolean;
    playerFaction: number | undefined;
    hpRatio: number;
    tier: number;
    power: number;
}

export const botTacticalCache = new WeakMap<Entity, BotTacticalCache>();
export const tacticalShipScratch: TacticalShipSummary[] = [];

export function buildTacticalShipSummaries(ships: ConquestShipsRows): void {
    let count = 0;
    for (let i = 0; i < ships.length; i++) {
        const row = ships[i];
        const candidateDisabled = row[6];
        const candidateDestruction = row[10];
        const candidatePlayerDeath = row[11];
        const candidateJump = row[12];
        const candidateCloak = row[13];
        if (
            candidateDisabled
            || candidateDestruction
            || candidatePlayerDeath
            || candidateJump?.phase === 'departing'
            || candidateJump?.phase === 'arriving'
            || (candidateCloak?.cloaked && (candidateCloak.alpha ?? 1) < 0.5)
        ) {
            continue;
        }
        const candidateUuid = row[0];
        const candidateMov = row[1];
        const candidateShip = row[2];
        const candidateGovt = row[4];
        const candidatePlayer = row[5];
        const candidateBot = row[7];
        const candidateShield = row[14];
        const candidateArmor = row[15];

        const candMaxHp = (candidateShield?.max ?? 0) + (candidateArmor?.max ?? 0);
        const candCurHp = (candidateShield?.current ?? 0) + (candidateArmor?.current ?? 0);
        const candHpRatio = candMaxHp > 0 ? candCurHp / candMaxHp : 1;
        const candTier = estimateHullCombatTier(candidateShip?.id, candidateBot?.tier);
        const candPower = evaluateShipCombatPower(candTier, candHpRatio, candMaxHp);
        const isConqPlayer = Boolean(candidatePlayer && isConquestMode(candidatePlayer));
        const playerFaction = isConqPlayer
            ? playerConquestFaction(candidatePlayer!, candidateShip?.id)
            : undefined;

        let entry = tacticalShipScratch[count];
        if (!entry) {
            entry = {
                uuid: candidateUuid,
                x: candidateMov.position.x,
                y: candidateMov.position.y,
                govtId: candidateBot?.factionGovt ?? candidateGovt?.id,
                isPlayer: Boolean(candidatePlayer),
                isConquestPlayer: isConqPlayer,
                playerFaction,
                hpRatio: candHpRatio,
                tier: candTier,
                power: candPower,
            };
            tacticalShipScratch[count] = entry;
        } else {
            entry.uuid = candidateUuid;
            entry.x = candidateMov.position.x;
            entry.y = candidateMov.position.y;
            entry.govtId = candidateBot?.factionGovt ?? candidateGovt?.id;
            entry.isPlayer = Boolean(candidatePlayer);
            entry.isConquestPlayer = isConqPlayer;
            entry.playerFaction = playerFaction;
            entry.hpRatio = candHpRatio;
            entry.tier = candTier;
            entry.power = candPower;
        }
        count++;
    }
    tacticalShipScratch.length = count;
}

const AWARENESS_RADIUS_SQ =
    CONQUEST_TACTICAL_AWARENESS_RADIUS * CONQUEST_TACTICAL_AWARENESS_RADIUS;

export function assessLocalForceBalanceInto(
    out: BotTacticalCache,
    botUuid: string,
    botState: ConquestBotState,
    posX: number,
    posY: number,
    botEntity: Entity,
    selfEffectiveTier: number,
    selfPower: number,
    squadLeaderTargetUuid: string | undefined,
    systemId: string,
    provocations: ProvocationState | undefined,
): void {
    out.friendlyPower = selfPower;
    out.enemyPower = 0;
    out.maxEnemyTier = 0;
    out.bestEnemyUuid = undefined;
    out.closestEnemyUuid = undefined;
    out.closestEnemyDistSq = Infinity;

    let bestUtility = -Infinity;
    const lastAttacker = botEntity.components.get(LastAttackerComponent);
    const botFaction = botState.factionGovt;
    const notInHomeSystem = systemId !== botState.homeSystem;

    for (let i = 0; i < tacticalShipScratch.length; i++) {
        const cand = tacticalShipScratch[i];
        const candidateUuid = cand.uuid;
        if (candidateUuid === botUuid) {
            continue;
        }
        const candGovtId = cand.govtId;
        const isEnemyNpc = candGovtId !== undefined
            && candGovtId !== botFaction
            && (candGovtId === FEDERATION_GOVT
                || candGovtId === AURORAN_GOVT
                || candGovtId === 130);
        let isEnemyPlayer = false;
        if (cand.isPlayer) {
            const provoked = provocations
                ? (
                    isPersonallyProvoked(provocations, botUuid, candidateUuid)
                    || isProvoked(
                        provocations,
                        botFaction,
                        candidateUuid,
                        (a, b) => (a === b ? 'ally' : 'enemy'),
                    )
                )
                : lastAttacker === candidateUuid;
            isEnemyPlayer = provoked
                || (cand.isConquestPlayer && (cand.playerFaction !== botFaction || notInHomeSystem));
        }
        const isEnemy = isEnemyNpc || isEnemyPlayer;
        const isAlly = !isEnemy && (
            candGovtId === botFaction
            || (cand.isConquestPlayer && cand.playerFaction === botFaction)
        );
        if (!isEnemy && !isAlly) {
            continue;
        }

        const dx = cand.x - posX;
        const dy = cand.y - posY;
        const dSq = dx * dx + dy * dy;

        if (isAlly) {
            if (dSq <= AWARENESS_RADIUS_SQ) {
                out.friendlyPower += cand.power;
            }
            continue;
        }

        if (dSq < out.closestEnemyDistSq) {
            out.closestEnemyDistSq = dSq;
            out.closestEnemyUuid = candidateUuid;
        }
        if (dSq <= AWARENESS_RADIUS_SQ) {
            out.enemyPower += cand.power;
            if (cand.tier > out.maxEnemyTier) {
                out.maxEnemyTier = cand.tier;
            }
        }

        const utility = scoreEnemyTargetUtility({
            distance: Math.sqrt(dSq),
            selfTier: selfEffectiveTier,
            targetTier: cand.tier,
            targetHealthRatio: cand.hpRatio,
            isSquadTarget: candidateUuid === squadLeaderTargetUuid,
            isLastAttacker: candidateUuid === lastAttacker,
        });
        if (utility > bestUtility) {
            bestUtility = utility;
            out.bestEnemyUuid = candidateUuid;
        }
    }
}

export function rallySquadRetreat(
    bots: ConquestBotsRows,
    leaderUuid: string,
    squadId: string | undefined,
    now: number,
): void {
    if (!squadId) return;
    for (const [allyUuid, allyState, , , , allyTarget, , allyDisabled] of bots) {
        if (allyUuid !== leaderUuid && !allyDisabled
            && allyState.squadId === squadId && allyState.mode !== 'retreat') {
            allyState.mode = 'retreat';
            allyState.lastModeSwitchAt = now;
            allyTarget.target = undefined;
        }
    }
}

export function switchBotMode(
    state: ConquestBotState,
    mode: ConquestBotState['mode'],
    now: number,
    clearSquad = false,
): void {
    state.mode = mode;
    state.lastModeSwitchAt = now;
    if (clearSquad) {
        delete state.squadId;
        delete state.squadLeaderUuid;
    }
}
