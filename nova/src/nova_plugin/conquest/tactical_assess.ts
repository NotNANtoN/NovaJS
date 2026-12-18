import { Entity } from 'nova_ecs/entity';
import { LastAttackerComponent } from '../death_plugin';
import { DestructionStartedComponent } from '../destruction_state';
import {
    isPersonallyProvoked,
    isProvoked,
    ProvocationState,
} from '../npc_hostility';
import {
    AURORAN_GOVT,
    CONQUEST_ROGUE_DURATION_MS,
    CONQUEST_TACTICAL_AWARENESS_RADIUS,
    ConquestBotState,
    estimateHullCombatTier,
    evaluateShipCombatPower,
    FEDERATION_GOVT,
    isArenaMode,
    isBotRogue,
    isConquestMode,
    playerConquestFaction,
    scoreEnemyTargetUtility,
} from '../conquest_config';
import { TargetComponent } from '../target_component';
import { ConquestBotsRows, ConquestShipsRows, wrappedDelta } from './runtime';

export interface BotTacticalCache {
    friendlyPower: number;
    enemyPower: number;
    maxEnemyTier: number;
    directThreatPower?: number;
    maxDirectThreatTier?: number;
    bestEnemyUuid: string | undefined;
    closestEnemyUuid: string | undefined;
    closestEnemyDistSq: number;
    retreatRecommended: boolean;
    assessedAt: number;
    lastAttacker: string | undefined;
    provocationSig: number;
    shipCount: number;
    lastObservedHp?: number;
    lastDamagedAt?: number;
    retreatCooldownUntil?: number;
}

export interface TacticalShipSummary {
    uuid: string;
    x: number;
    y: number;
    govtId: number | undefined;
    isPlayer: boolean;
    isConquestPlayer: boolean;
    isArenaPlayer: boolean;
    playerFaction: number | undefined;
    hpRatio: number;
    tier: number;
    power: number;
    isRogue: boolean;
}

export const botTacticalCache = new WeakMap<Entity, BotTacticalCache>();
export const tacticalShipScratch: TacticalShipSummary[] = [];

/** Preallocated maps for zero-alloc anti-dogpile and escort threat awareness. */
const fedAttackerCountsScratch = new Map<string, number>();
const aurAttackerCountsScratch = new Map<string, number>();
const ffaAttackerCountsScratch = new Map<string, number>();
const botTargetByUuidScratch = new Map<string, string>();
const fedThreatenedByScratch = new Set<string>();
const aurThreatenedByScratch = new Set<string>();

export function buildTacticalShipSummaries(
    ships: ConquestShipsRows,
    nowMs = 0,
): void {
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
        const isArenaPl = Boolean(candidatePlayer && isArenaMode(candidatePlayer));
        const playerFaction = isConqPlayer
            ? playerConquestFaction(candidatePlayer!, candidateShip?.id)
            : undefined;
        const candRogue = isBotRogue(candidateBot, nowMs);

        let entry = tacticalShipScratch[count];
        if (!entry) {
            entry = {
                uuid: candidateUuid,
                x: candidateMov.position.x,
                y: candidateMov.position.y,
                govtId: candidateBot?.factionGovt ?? candidateGovt?.id,
                isPlayer: Boolean(candidatePlayer),
                isConquestPlayer: isConqPlayer,
                isArenaPlayer: isArenaPl,
                playerFaction,
                hpRatio: candHpRatio,
                tier: candTier,
                power: candPower,
                isRogue: candRogue,
            };
            tacticalShipScratch[count] = entry;
        } else {
            entry.uuid = candidateUuid;
            entry.x = candidateMov.position.x;
            entry.y = candidateMov.position.y;
            entry.govtId = candidateBot?.factionGovt ?? candidateGovt?.id;
            entry.isPlayer = Boolean(candidatePlayer);
            entry.isConquestPlayer = isConqPlayer;
            entry.isArenaPlayer = isArenaPl;
            entry.playerFaction = playerFaction;
            entry.hpRatio = candHpRatio;
            entry.tier = candTier;
            entry.power = candPower;
            entry.isRogue = candRogue;
        }
        count++;
    }
    tacticalShipScratch.length = count;
}

/**
 * Populate per-faction (or global FFA) attacker saturation counts (for anti-dogpile
 * spreading) and enemy-threatening-ally sets (for guardian escort targeting).
 */
export function buildTacticalEngagementMaps(
    bots: ConquestBotsRows,
    nowMs = 0,
    isFfa = false,
): void {
    fedAttackerCountsScratch.clear();
    aurAttackerCountsScratch.clear();
    ffaAttackerCountsScratch.clear();
    botTargetByUuidScratch.clear();
    fedThreatenedByScratch.clear();
    aurThreatenedByScratch.clear();

    for (let i = 0; i < bots.length; i++) {
        const [botUuid, botState, , , , targetComp, , disabled, , , botEnt] = bots[i];
        if (disabled) continue;
        if (!isFfa) {
            const lastAttacker = botEnt.components.get(LastAttackerComponent);
            if (lastAttacker) {
                if (botState.factionGovt === FEDERATION_GOVT) {
                    fedThreatenedByScratch.add(lastAttacker);
                } else if (botState.factionGovt === AURORAN_GOVT) {
                    aurThreatenedByScratch.add(lastAttacker);
                }
            }
            if (isBotRogue(botState, nowMs)) continue;
        }
        const locked = targetComp.target;
        if (!locked || locked === botUuid) continue;
        botTargetByUuidScratch.set(botUuid, locked);
        if (isFfa) {
            ffaAttackerCountsScratch.set(locked, (ffaAttackerCountsScratch.get(locked) ?? 0) + 1);
            continue;
        }
        const counts = botState.factionGovt === AURORAN_GOVT
            ? aurAttackerCountsScratch
            : fedAttackerCountsScratch;
        counts.set(locked, (counts.get(locked) ?? 0) + 1);
    }
}

const AWARENESS_RADIUS_SQ =
    CONQUEST_TACTICAL_AWARENESS_RADIUS * CONQUEST_TACTICAL_AWARENESS_RADIUS;
const OPPORTUNIST_TEMPTATION_RADIUS_SQ = 650 * 650;
const FFA_DIRECT_THREAT_RADIUS_SQ = 650 * 650;
const FFA_DIRECT_ATTACKER_RADIUS_SQ = 1_100 * 1_100;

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
    _systemId: string,
    provocations: ProvocationState | undefined,
    nowMs = 0,
    isFfa = false,
): void {
    out.friendlyPower = selfPower;
    out.enemyPower = 0;
    out.maxEnemyTier = 0;
    out.directThreatPower = 0;
    out.maxDirectThreatTier = -1;
    out.bestEnemyUuid = undefined;
    out.closestEnemyUuid = undefined;
    out.closestEnemyDistSq = Infinity;

    let bestUtility = -Infinity;
    const lastAttacker = botEntity.components.get(LastAttackerComponent);
    const currentTargetUuid = botEntity.components.get(TargetComponent)?.target;
    const botFaction = botState.factionGovt;
    let selfRogue = !isFfa && isBotRogue(botState, nowMs);

    // Opportunist temptation check: in Team Conquest, if spotting a crippled
    // high-value ALLY nearby with few healthy allies watching, turn rogue!
    if (!isFfa && !selfRogue && botState.personality === 'opportunist') {
        let healthyAlliesNearby = 0;
        let hasCrippledJackpot = false;
        for (let i = 0; i < tacticalShipScratch.length; i++) {
            const cand = tacticalShipScratch[i];
            if (cand.uuid === botUuid) continue;
            const dx = wrappedDelta(posX, cand.x);
            const dy = wrappedDelta(posY, cand.y);
            const dSq = dx * dx + dy * dy;
            if (dSq > OPPORTUNIST_TEMPTATION_RADIUS_SQ) continue;
            const isAllyCand = !cand.isRogue && (
                cand.govtId === botFaction
                || (cand.isConquestPlayer && cand.playerFaction === botFaction)
            );
            if (!isAllyCand) continue;
            if (cand.tier >= 3 && cand.hpRatio < 0.28) {
                hasCrippledJackpot = true;
            } else if (cand.hpRatio >= 0.5) {
                healthyAlliesNearby++;
            }
        }
        if (hasCrippledJackpot && healthyAlliesNearby <= 1) {
            botState.rogueUntil = nowMs + CONQUEST_ROGUE_DURATION_MS;
            selfRogue = true;
        }
    }

    const attackerCounts = isFfa
        ? ffaAttackerCountsScratch
        : (botFaction === AURORAN_GOVT
            ? aurAttackerCountsScratch
            : fedAttackerCountsScratch);
    const threatenedBy = isFfa
        ? undefined
        : (botFaction === AURORAN_GOVT
            ? aurThreatenedByScratch
            : fedThreatenedByScratch);

    for (let i = 0; i < tacticalShipScratch.length; i++) {
        const cand = tacticalShipScratch[i];
        const candidateUuid = cand.uuid;
        if (candidateUuid === botUuid) {
            continue;
        }
        const candGovtId = cand.govtId;
        const isRogueTraitor = !isFfa && cand.isRogue;

        let isEnemy = false;
        let isAlly = false;

        if (isFfa) {
            // Endless FFA Arena: every other live ship (bot or player) is an
            // independent contender!
            isEnemy = true;
        } else if (selfRogue) {
            // A rogue opportunist or punished traitor treats all nearby ships as fair game.
            isEnemy = true;
        } else if (isRogueTraitor) {
            // Any rogue/friendly-fire offender is immediately hostile to ALL nearby ships!
            isEnemy = true;
        } else {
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
                    || (cand.isConquestPlayer && cand.playerFaction !== botFaction);
            }
            isEnemy = isEnemyNpc || isEnemyPlayer;
            isAlly = !isEnemy && (
                candGovtId === botFaction
                || (cand.isConquestPlayer && cand.playerFaction === botFaction)
            );
        }

        if (!isEnemy && !isAlly) {
            continue;
        }

        const dx = wrappedDelta(posX, cand.x);
        const dy = wrappedDelta(posY, cand.y);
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
        const isDirectAttacker = candidateUuid === lastAttacker
            || botTargetByUuidScratch.get(candidateUuid) === botUuid;
        if (
            dSq <= FFA_DIRECT_THREAT_RADIUS_SQ
            || (isDirectAttacker && dSq <= FFA_DIRECT_ATTACKER_RADIUS_SQ)
        ) {
            out.directThreatPower += cand.power;
            if (cand.tier > out.maxDirectThreatTier) {
                out.maxDirectThreatTier = cand.tier;
            }
        }

        const rawAttackerCount = attackerCounts.get(candidateUuid) ?? 0;
        const alreadyTargetedByCount = currentTargetUuid === candidateUuid
            ? Math.max(0, rawAttackerCount - 1)
            : rawAttackerCount;

        const utility = scoreEnemyTargetUtility({
            distance: Math.sqrt(dSq),
            selfTier: selfEffectiveTier,
            targetTier: cand.tier,
            targetHealthRatio: cand.hpRatio,
            isSquadTarget: candidateUuid === squadLeaderTargetUuid,
            isLastAttacker: candidateUuid === lastAttacker,
            isCurrentTarget: candidateUuid === currentTargetUuid,
            alreadyTargetedByCount,
            targetPower: cand.power,
            isRogueTraitor,
            isThreateningAlly: threatenedBy?.has(candidateUuid) ?? false,
            personality: botState.personality,
        });
        if (utility > bestUtility) {
            bestUtility = utility;
            out.bestEnemyUuid = candidateUuid;
        }
    }
}

/**
 * If a strike squad's leader dies or leaves the system, promote the highest-tier
 * surviving, loyal squadmate so the squad stays coordinated instead of fracturing.
 */
export function electNewSquadLeader(
    bots: ConquestBotsRows,
    squadId: string,
    now = 0,
): string | undefined {
    let bestUuid: string | undefined;
    let bestTier = -1;
    for (let i = 0; i < bots.length; i++) {
        const [allyUuid, allyState, , , , , , allyDisabled, , , allyEnt] = bots[i];
        if (
            allyDisabled
            || allyState.squadId !== squadId
            || allyEnt.components.has(DestructionStartedComponent)
            || isBotRogue(allyState, now)
        ) {
            continue;
        }
        if (allyState.tier > bestTier) {
            bestTier = allyState.tier;
            bestUuid = allyUuid;
        }
    }
    if (bestUuid) {
        for (let i = 0; i < bots.length; i++) {
            const [, allyState, , , , , , allyDisabled, , , allyEnt] = bots[i];
            if (
                !allyDisabled
                && allyState.squadId === squadId
                && !allyEnt.components.has(DestructionStartedComponent)
                && !isBotRogue(allyState, now)
            ) {
                allyState.squadLeaderUuid = bestUuid;
            }
        }
    }
    return bestUuid;
}

export function rallySquadRetreat(
    bots: ConquestBotsRows,
    leaderUuid: string,
    squadId: string | undefined,
    now: number,
): void {
    if (!squadId) return;
    for (const [allyUuid, allyState, , , , allyTarget, , allyDisabled, , , allyEnt] of bots) {
        if (
            allyUuid !== leaderUuid
            && !allyDisabled
            && !allyEnt.components.has(DestructionStartedComponent)
            && !isBotRogue(allyState, now)
            && allyState.squadId === squadId
            && allyState.mode !== 'retreat'
        ) {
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
    if (mode !== 'retreat') {
        delete state.repairingUntil;
    }
    if (clearSquad) {
        delete state.squadId;
        delete state.squadLeaderUuid;
    }
}
