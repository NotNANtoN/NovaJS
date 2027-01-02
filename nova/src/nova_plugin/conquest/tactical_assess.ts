import { Entity } from 'nova_ecs/entity';
import { GameDataInterface } from 'novadatainterface/GameDataInterface';
import { LastAttackerComponent } from '../death_plugin';
import { DestructionStartedComponent } from '../destruction_state';
import {
    isPersonallyProvoked,
    isProvoked,
    ProvocationState,
} from '../npc_hostility';
import {
    AURORAN_GOVT,
    CONQUEST_BOT_GRUDGE_ENGAGE_TTL_MS,
    CONQUEST_BOT_MEMORY_REENGAGE_RADIUS,
    CONQUEST_LOCAL_ALLY_RADIUS,
    CONQUEST_MAX_PURSUIT_RANGE,
    CONQUEST_PLANET_DANGER_RADIUS,
    CONQUEST_ROGUE_DURATION_MS,
    CONQUEST_TACTICAL_AWARENESS_RADIUS,
    CONQUEST_THREAT_AWARENESS_RADIUS,
    ConquestBotBrain,
    ConquestBotBrainComponent,
    ConquestBotState,
    estimateHullCombatTier,
    evaluateShipCombatPower,
    evaluateShipCombatProfile,
    FEDERATION_GOVT,
    getOrCreateConquestBotBrain,
    isArenaMode,
    isBotRogue,
    isConquestMode,
    isTargetWinnableForBot,
    personalityThreatKeepoutDist,
    playerConquestFaction,
    pruneBotPilotMemory,
    scoreEnemyTargetUtility,
    ShipCombatProfile,
    upsertBotPilotMemory,
} from '../conquest_config';
import { TargetComponent } from '../target_component';
import {
    ConquestBotsRows,
    ConquestRuntimeState,
    ConquestShipsRows,
    ConquestSystemPlanet,
    resolvePilotKeyFromParts,
    StablePilotStoreLookup,
    wrappedDelta,
} from './runtime';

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
    // Physics-grounded surrounding-ship awareness (cached at ~8 Hz)
    selfProfile?: ShipCombatProfile;
    selfProfileShipId?: string;
    selfProfileTier?: number;
    selfRating?: number;
    selfDps?: number;
    selfEffectiveHp?: number;
    selfHealthRatio?: number;
    localAllyRating?: number;
    strongestThreatRating?: number;
    strongestThreatUuid?: string;
    strongestThreatDist?: number;
    strongestThreatClosing?: boolean;
    strongestImmediateThreatRating?: number;
    strongestImmediateThreatDist?: number;
    strongestImmediateThreatClosing?: boolean;
    rememberedDangerExtraKeepout?: number;
    bestWinnableTargetUuid?: string;
    bestWinnableTargetRating?: number;
    bestWinnableTargetDist?: number;
    bestWinnableTargetHpRatio?: number;
    bestWinnableTargetHasGrudge?: boolean;
    bestWinnableTargetIsDisabled?: boolean;
    planetDangerMap?: Map<string, number>;
}

export interface TacticalShipSummary {
    uuid: string;
    pilotKey: string;
    x: number;
    y: number;
    vx: number;
    vy: number;
    rotationRad: number;
    govtId: number | undefined;
    isPlayer: boolean;
    isConquestPlayer: boolean;
    isArenaPlayer: boolean;
    playerFaction: number | undefined;
    hpRatio: number;
    effectiveHp: number;
    maxHp: number;
    dps: number;
    speed: number;
    tier: number;
    power: number;
    combatRating: number;
    isRogue: boolean;
    spawnProtected: boolean;
    safeOrbit: boolean;
    isDisabled: boolean;
    cloakAlpha: number;
    ownerUuid: string | undefined;
}

export interface DyingShipHazard {
    x: number;
    y: number;
    avoidRadius: number;
}

export const botTacticalCache = new WeakMap<Entity, BotTacticalCache>();
export const tacticalShipScratch: TacticalShipSummary[] = [];
export const dyingShipHazardsScratch: DyingShipHazard[] = [];

/** Preallocated maps for zero-alloc anti-dogpile, escort threat, and planet defense awareness. */
const fedAttackerCountsScratch = new Map<string, number>();
const aurAttackerCountsScratch = new Map<string, number>();
const ffaAttackerCountsScratch = new Map<string, number>();
const botTargetByUuidScratch = new Map<string, string>();
const fedThreatenedByScratch = new Set<string>();
const aurThreatenedByScratch = new Set<string>();
const planetAllyDefenseScratch = new Map<string, number>();

interface FfaPlanetTop2 {
    planetId: string;
    top1Rating: number;
    top1Root: string;
    top2Rating: number;
    top2Root: string;
}

const ffaPlanetDangerScratch: FfaPlanetTop2[] = [];
let ffaPlanetDangerValid = false;

/**
 * Exact O(ships * planets) precomputation of the top-2 distinct fleet roots
 * within `CONQUEST_PLANET_DANGER_RADIUS` of each planet in FFA mode.
 * For any bot `botUuid`, its exact hostile planet danger is `top1Rating` if
 * `top1Root !== botUuid`, else `top2Rating` (16x less work than per-bot loops).
 */
export function buildFfaPlanetDangerTable(
    systemPlanets: readonly ConquestSystemPlanet[] | undefined,
): void {
    ffaPlanetDangerValid = false;
    if (!systemPlanets || systemPlanets.length === 0) {
        ffaPlanetDangerScratch.length = 0;
        return;
    }
    const pLen = systemPlanets.length;
    for (let pIdx = 0; pIdx < pLen; pIdx++) {
        const pl = systemPlanets[pIdx]!;
        let entry = ffaPlanetDangerScratch[pIdx];
        if (!entry) {
            entry = {
                planetId: pl.id,
                top1Rating: 0,
                top1Root: '',
                top2Rating: 0,
                top2Root: '',
            };
            ffaPlanetDangerScratch[pIdx] = entry;
        } else {
            entry.planetId = pl.id;
            entry.top1Rating = 0;
            entry.top1Root = '';
            entry.top2Rating = 0;
            entry.top2Root = '';
        }
        const px = pl.position.x;
        const py = pl.position.y;
        for (let i = 0; i < tacticalShipScratch.length; i++) {
            const cand = tacticalShipScratch[i]!;
            if (cand.isDisabled) continue;
            const pdx = wrappedDelta(px, cand.x);
            const pdy = wrappedDelta(py, cand.y);
            if (pdx * pdx + pdy * pdy > PLANET_DANGER_RADIUS_SQ) continue;
            const root = cand.ownerUuid ?? cand.uuid;
            const r = cand.combatRating;
            if (root === entry.top1Root) {
                if (r > entry.top1Rating) entry.top1Rating = r;
            } else if (r > entry.top1Rating) {
                entry.top2Rating = entry.top1Rating;
                entry.top2Root = entry.top1Root;
                entry.top1Rating = r;
                entry.top1Root = root;
            } else if (root === entry.top2Root) {
                if (r > entry.top2Rating) entry.top2Rating = r;
            } else if (r > entry.top2Rating) {
                entry.top2Rating = r;
                entry.top2Root = root;
            }
        }
    }
    ffaPlanetDangerScratch.length = pLen;
    ffaPlanetDangerValid = true;
}

export function fillFfaPlanetDangerMap(
    outMap: Map<string, number>,
    botUuid: string,
    systemPlanets: readonly ConquestSystemPlanet[] | undefined,
): void {
    outMap.clear();
    if (!systemPlanets || systemPlanets.length === 0) return;
    if (ffaPlanetDangerValid && ffaPlanetDangerScratch.length === systemPlanets.length) {
        for (let pIdx = 0; pIdx < ffaPlanetDangerScratch.length; pIdx++) {
            const e = ffaPlanetDangerScratch[pIdx]!;
            outMap.set(e.planetId, e.top1Root !== botUuid ? e.top1Rating : e.top2Rating);
        }
        return;
    }
    for (let pIdx = 0; pIdx < systemPlanets.length; pIdx++) {
        outMap.set(systemPlanets[pIdx]!.id, 0);
    }
}

export function buildTacticalShipSummaries(
    ships: ConquestShipsRows,
    nowMs = 0,
    gameData?: GameDataInterface,
    runtime?: ConquestRuntimeState,
    playerStore?: StablePilotStoreLookup,
): void {
    if (runtime) {
        runtime.shipCombatRatingByUuid.clear();
        runtime.shipRatingsUpdatedAt = nowMs;
    }
    let count = 0;
    let dyingCount = 0;
    for (let i = 0; i < ships.length; i++) {
        const row = ships[i]!;
        const candidateDisabled = row[6];
        const candidateDestruction = row[10];
        const candidatePlayerDeath = row[11];
        const candidateJump = row[12];
        const candidateCloak = row[13];
        const candidateMov = row[1];

        if (candidateDestruction) {
            const shipData = row[16];
            const mass = shipData?.physics.mass ?? 200;
            const avoidRadius = shipData?.largeExplosion || mass >= 800 ? 380 : 260;
            let hazard = dyingShipHazardsScratch[dyingCount];
            if (!hazard) {
                hazard = { x: candidateMov.position.x, y: candidateMov.position.y, avoidRadius };
                dyingShipHazardsScratch[dyingCount] = hazard;
            } else {
                hazard.x = candidateMov.position.x;
                hazard.y = candidateMov.position.y;
                hazard.avoidRadius = avoidRadius;
            }
            dyingCount++;
            continue;
        }

        if (
            candidatePlayerDeath
            || candidateJump?.phase === 'departing'
            || candidateJump?.phase === 'arriving'
            || (candidateCloak?.cloaked && (candidateCloak.alpha ?? 1) < 0.5)
        ) {
            continue;
        }
        const candidateUuid = row[0];
        const candidateShip = row[2];
        const candidateGovt = row[4];
        const candidatePlayer = row[5];
        const candidateBot = row[7];
        const candidateOwnerUuid = row[8]?.owner ?? row[9]?.ownerUuid;
        const candidateShield = row[14];
        const candidateArmor = row[15];
        const candidateShipData = row[16];
        const candidateWeapons = row[17];
        const candidateOutfits = row[18];
        const candidateMovPhysics = row[19];

        const profile = evaluateShipCombatProfile({
            shipId: candidateShip?.id,
            botTier: candidateBot?.tier,
            shipData: candidateShipData,
            shield: candidateShield,
            armor: candidateArmor,
            weapons: candidateWeapons,
            outfits: candidateOutfits,
            ownedOutfits: candidateBot?.ownedOutfits,
            movementPhysics: candidateMovPhysics,
            gameData,
        });

        const candMaxHp = (candidateShield?.max ?? 0) + (candidateArmor?.max ?? 0);
        const candTier = estimateHullCombatTier(candidateShip?.id, candidateBot?.tier);
        const candPower = evaluateShipCombatPower(candTier, profile.healthRatio, candMaxHp);
        const isConqPlayer = Boolean(candidatePlayer && isConquestMode(candidatePlayer));
        const isArenaPl = Boolean(candidatePlayer && isArenaMode(candidatePlayer));
        const playerFaction = isConqPlayer
            ? playerConquestFaction(candidatePlayer!, candidateShip?.id)
            : undefined;
        const candRogue = isBotRogue(candidateBot, nowMs);
        const candidateOwner = row[3]?.owner;
        const pilotKey = resolvePilotKeyFromParts(
            candidateBot?.botId,
            Boolean(candidatePlayer),
            candidateOwner,
            candidateUuid,
            playerStore,
        );

        const candCloakAlpha = candidateCloak?.cloaked ? (candidateCloak.alpha ?? 1) : 1;
        let entry = tacticalShipScratch[count];
        if (!entry) {
            entry = {
                uuid: candidateUuid,
                pilotKey,
                x: candidateMov.position.x,
                y: candidateMov.position.y,
                vx: candidateMov.velocity.x,
                vy: candidateMov.velocity.y,
                rotationRad: candidateMov.rotation.angle,
                govtId: candidateBot?.factionGovt ?? candidateGovt?.id,
                isPlayer: Boolean(candidatePlayer),
                isConquestPlayer: isConqPlayer,
                isArenaPlayer: isArenaPl,
                playerFaction,
                hpRatio: profile.healthRatio,
                effectiveHp: profile.effectiveHp,
                maxHp: profile.maxHp,
                dps: profile.estimatedDps,
                speed: profile.speed,
                tier: candTier,
                power: candPower,
                combatRating: profile.combatRating,
                isRogue: candRogue,
                spawnProtected: Boolean(row[20]?.spawnProtected),
                safeOrbit: Boolean(row[20]?.safeOrbit),
                isDisabled: Boolean(candidateDisabled),
                cloakAlpha: candCloakAlpha,
                ownerUuid: candidateOwnerUuid,
            };
            tacticalShipScratch[count] = entry;
        } else {
            entry.uuid = candidateUuid;
            entry.pilotKey = pilotKey;
            entry.x = candidateMov.position.x;
            entry.y = candidateMov.position.y;
            entry.vx = candidateMov.velocity.x;
            entry.vy = candidateMov.velocity.y;
            entry.rotationRad = candidateMov.rotation.angle;
            entry.govtId = candidateBot?.factionGovt ?? candidateGovt?.id;
            entry.isPlayer = Boolean(candidatePlayer);
            entry.isConquestPlayer = isConqPlayer;
            entry.isArenaPlayer = isArenaPl;
            entry.playerFaction = playerFaction;
            entry.hpRatio = profile.healthRatio;
            entry.effectiveHp = profile.effectiveHp;
            entry.maxHp = profile.maxHp;
            entry.dps = profile.estimatedDps;
            entry.speed = profile.speed;
            entry.tier = candTier;
            entry.power = candPower;
            entry.combatRating = profile.combatRating;
            entry.isRogue = candRogue;
            entry.spawnProtected = Boolean(row[20]?.spawnProtected);
            entry.safeOrbit = Boolean(row[20]?.safeOrbit);
            entry.isDisabled = Boolean(candidateDisabled);
            entry.cloakAlpha = candCloakAlpha;
            entry.ownerUuid = candidateOwnerUuid;
        }
        if (runtime) {
            runtime.shipCombatRatingByUuid.set(candidateUuid, profile.combatRating);
        }
        count++;
    }
    tacticalShipScratch.length = count;
    dyingShipHazardsScratch.length = dyingCount;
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
        const [botUuid, botState, , , , targetComp, , disabled, , , botEnt] = bots[i]!;
        if (disabled) continue;
        if (!isFfa) {
            const brain = botEnt.components.get(ConquestBotBrainComponent);
            const lastAttacker = brain?.lastAttackerUuid ?? botEnt.components.get(LastAttackerComponent);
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
const LOCAL_ALLY_RADIUS_SQ =
    CONQUEST_LOCAL_ALLY_RADIUS * CONQUEST_LOCAL_ALLY_RADIUS;
const PLANET_DANGER_RADIUS_SQ =
    CONQUEST_PLANET_DANGER_RADIUS * CONQUEST_PLANET_DANGER_RADIUS;
const MAX_PURSUIT_RANGE_SQ =
    CONQUEST_MAX_PURSUIT_RANGE * CONQUEST_MAX_PURSUIT_RANGE;
const OPPORTUNIST_TEMPTATION_RADIUS_SQ = 650 * 650;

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
    selfProfile?: ShipCombatProfile,
    systemPlanets?: readonly ConquestSystemPlanet[],
    selfHeadingRad?: number,
): void {
    const resolvedSelfProfile = selfProfile ?? evaluateShipCombatProfile({
        botTier: selfEffectiveTier,
        ownedOutfits: botState.ownedOutfits,
    });
    const selfRating = resolvedSelfProfile.combatRating;

    out.friendlyPower = selfPower;
    out.enemyPower = 0;
    out.maxEnemyTier = 0;
    out.directThreatPower = 0;
    out.maxDirectThreatTier = -1;
    out.bestEnemyUuid = undefined;
    out.closestEnemyUuid = undefined;
    out.closestEnemyDistSq = Infinity;

    out.selfRating = selfRating;
    out.selfDps = resolvedSelfProfile.estimatedDps;
    out.selfEffectiveHp = resolvedSelfProfile.effectiveHp;
    out.selfHealthRatio = resolvedSelfProfile.healthRatio;
    out.localAllyRating = selfRating;
    out.strongestThreatRating = 0;
    out.strongestThreatUuid = undefined;
    out.strongestThreatDist = Infinity;
    out.strongestThreatClosing = false;
    out.strongestImmediateThreatRating = 0;
    out.strongestImmediateThreatDist = Infinity;
    out.strongestImmediateThreatClosing = false;
    out.rememberedDangerExtraKeepout = 0;
    out.bestWinnableTargetUuid = undefined;
    out.bestWinnableTargetRating = 0;
    out.bestWinnableTargetDist = Infinity;
    out.bestWinnableTargetHpRatio = 1;
    out.bestWinnableTargetHasGrudge = false;

    if (!out.planetDangerMap) {
        out.planetDangerMap = new Map();
    } else {
        out.planetDangerMap.clear();
    }
    const useFastFfaPlanetDanger = isFfa
        && ffaPlanetDangerValid
        && systemPlanets !== undefined
        && ffaPlanetDangerScratch.length === systemPlanets.length;
    if (useFastFfaPlanetDanger) {
        fillFfaPlanetDangerMap(out.planetDangerMap, botUuid, systemPlanets);
    } else if (systemPlanets) {
        for (let pIdx = 0; pIdx < systemPlanets.length; pIdx++) {
            out.planetDangerMap.set(systemPlanets[pIdx]!.id, 0);
        }
    }

    const brain = getOrCreateConquestBotBrain(botEntity);
    if (brain.memoryByPilotKey) {
        pruneBotPilotMemory(brain, nowMs);
    }
    const lastAttacker = brain.lastAttackerUuid ?? botEntity.components.get(LastAttackerComponent);
    const currentTargetUuid = botEntity.components.get(TargetComponent)?.target;
    const botFaction = botState.factionGovt;
    let selfRogue = !isFfa && isBotRogue(botState, nowMs);

    // Opportunist temptation check: in Team Conquest, if spotting a crippled
    // high-value ALLY nearby with few healthy allies watching, turn rogue!
    if (!isFfa && !selfRogue && botState.personality === 'opportunist') {
        let healthyAlliesNearby = 0;
        let hasCrippledJackpot = false;
        for (let i = 0; i < tacticalShipScratch.length; i++) {
            const cand = tacticalShipScratch[i]!;
            if (cand.uuid === botUuid || cand.ownerUuid === botUuid) continue;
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
            } else if (!cand.isDisabled && cand.hpRatio >= 0.5) {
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

    // Pass 1: accumulate local ally strength (within 750u ONLY) and allied planet
    // defense coverage so winnability and planet safety checks are accurate!
    let planetAllyDefense: Map<string, number> | undefined;
    if (systemPlanets && !isFfa && !selfRogue) {
        planetAllyDefenseScratch.clear();
        planetAllyDefense = planetAllyDefenseScratch;
    }
    for (let i = 0; i < tacticalShipScratch.length; i++) {
        const cand = tacticalShipScratch[i]!;
        if (cand.uuid === botUuid || cand.isDisabled) continue;
        const isOwnSubordinate = cand.ownerUuid === botUuid;
        const isRogueTraitor = !isFfa && cand.isRogue;
        const isAlly = isOwnSubordinate || (!isFfa && !selfRogue && !isRogueTraitor && (
            cand.govtId === botFaction
            || (cand.isConquestPlayer && cand.playerFaction === botFaction)
        ));
        if (!isAlly) continue;

        if (planetAllyDefense && systemPlanets) {
            for (let pIdx = 0; pIdx < systemPlanets.length; pIdx++) {
                const planet = systemPlanets[pIdx]!;
                const pdx = wrappedDelta(planet.position.x, cand.x);
                const pdy = wrappedDelta(planet.position.y, cand.y);
                if (pdx * pdx + pdy * pdy <= PLANET_DANGER_RADIUS_SQ) {
                    const prevDef = planetAllyDefense.get(planet.id) ?? 0;
                    if (cand.combatRating > prevDef) {
                        planetAllyDefense.set(planet.id, cand.combatRating);
                    }
                }
            }
        }

        const dx = wrappedDelta(posX, cand.x);
        const dy = wrappedDelta(posY, cand.y);
        const dSq = dx * dx + dy * dy;
        if (dSq <= LOCAL_ALLY_RADIUS_SQ) {
            out.localAllyRating += cand.combatRating;
            out.friendlyPower += cand.power;
        }
    }

    const myEffectiveRating = isFfa
        ? selfRating
        : selfRating + Math.max(0, out.localAllyRating - selfRating) * 0.65;

    let bestLiveUtility = -Infinity;
    let bestLiveUuid: string | undefined;
    let bestLiveRating = 0;
    let bestLiveDist = Infinity;
    let bestLiveHpRatio = 1;
    let bestLiveHasGrudge = false;

    let bestDisabledUtility = -Infinity;
    let bestDisabledUuid: string | undefined;
    let bestDisabledDist = Infinity;
    let bestDisabledHpRatio = 1;
    let bestDisabledHasGrudge = false;

    let liveLastAttackerPresent = false;
    out.bestWinnableTargetIsDisabled = false;

    // Pass 2: evaluate hostile threats, planet danger pressure, and strength-gated winnable targets
    for (let i = 0; i < tacticalShipScratch.length; i++) {
        const cand = tacticalShipScratch[i]!;
        const candidateUuid = cand.uuid;
        if (candidateUuid === botUuid || cand.ownerUuid === botUuid) {
            continue;
        }
        const candGovtId = cand.govtId;
        const isRogueTraitor = !isFfa && cand.isRogue;
        const existingMem = brain.memoryByPilotKey?.get(cand.pilotKey);
        const hasRememberedAttackGrudge = Boolean(
            existingMem
            && existingMem.grudgeUntil > nowMs
            && Number.isFinite(existingMem.attackedMeAt),
        );

        let isEnemy = false;
        if (isFfa) {
            isEnemy = true;
        } else if (selfRogue) {
            isEnemy = true;
        } else if (isRogueTraitor) {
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
                    || hasRememberedAttackGrudge
                    || (cand.isConquestPlayer && cand.playerFaction !== botFaction);
            }
            isEnemy = isEnemyNpc || isEnemyPlayer;
        }

        if (!isEnemy) {
            continue;
        }

        const dx = wrappedDelta(posX, cand.x);
        const dy = wrappedDelta(posY, cand.y);
        const dSq = dx * dx + dy * dy;

        // Disabled hulks pose ZERO combat threat, never pressure planets, and never trigger retreat,
        // but remain eligible low-priority bounty kills when the bot isn't busy fighting live threats!
        if (cand.isDisabled) {
            if (dSq > MAX_PURSUIT_RANGE_SQ) {
                continue;
            }
            // Tier 0 Shuttles stay focused on gathering/upgrading (don't drop spawn protection),
            // and light fighters avoid stalling on heavy capitals whose shields still regenerate.
            if (selfEffectiveTier < 1 || cand.tier > selfEffectiveTier + 2) {
                continue;
            }
            if (
                (cand.spawnProtected && (selfEffectiveTier >= 2 || cand.safeOrbit))
                || (cand.safeOrbit && cand.tier === 0)
            ) {
                continue;
            }
            // Don't fly into a port's safe-orbit aura to poach an unengaged disabled ship (triggers port defense!)
            if (
                cand.safeOrbit
                && candidateUuid !== currentTargetUuid
                && candidateUuid !== lastAttacker
            ) {
                continue;
            }
            const dist = Math.sqrt(dSq);
            const rawAttackerCount = attackerCounts.get(candidateUuid) ?? 0;
            const alreadyTargetedByCount = currentTargetUuid === candidateUuid
                ? Math.max(0, rawAttackerCount - 1)
                : rawAttackerCount;
            const hasGrudge = Boolean(
                memFromExisting(existingMem, nowMs, dist),
            );
            const proximityScore = 1_200 / (dist + 180);
            const bountyScore = 1.4 + Math.min(3.5, cand.tier * 0.75);
            const continuityBonus = candidateUuid === currentTargetUuid ? 3.8 : 0;
            const saturationPenalty = Math.min(4, alreadyTargetedByCount) * -1.4;
            const grudgeBonus = hasGrudge ? 1.2 : 0;
            const disabledUtility = proximityScore + bountyScore + continuityBonus + saturationPenalty + grudgeBonus;
            if (disabledUtility > bestDisabledUtility) {
                bestDisabledUtility = disabledUtility;
                bestDisabledUuid = candidateUuid;
                bestDisabledDist = dist;
                bestDisabledHpRatio = cand.hpRatio;
                bestDisabledHasGrudge = hasGrudge;
            }
            continue;
        }

        // Record net planet danger pressure for every landable planet within 700u of this live hostile
        if (!useFastFfaPlanetDanger && systemPlanets && systemPlanets.length > 0) {
            for (let pIdx = 0; pIdx < systemPlanets.length; pIdx++) {
                const planet = systemPlanets[pIdx]!;
                const pdx = wrappedDelta(planet.position.x, cand.x);
                const pdy = wrappedDelta(planet.position.y, cand.y);
                if (pdx * pdx + pdy * pdy <= PLANET_DANGER_RADIUS_SQ) {
                    const allyDef = planetAllyDefense?.get(planet.id) ?? 0;
                    const netThreat = Math.max(0, cand.combatRating - allyDef * 0.85);
                    const prevDanger = out.planetDangerMap.get(planet.id) ?? 0;
                    if (netThreat > prevDanger) {
                        out.planetDangerMap.set(planet.id, netThreat);
                    }
                }
            }
        }

        if (dSq < out.closestEnemyDistSq) {
            out.closestEnemyDistSq = dSq;
            out.closestEnemyUuid = candidateUuid;
        }

        if (dSq > AWARENESS_RADIUS_SQ) {
            continue;
        }

        const dist = Math.sqrt(dSq);
        out.enemyPower += cand.power;
        if (cand.tier > out.maxEnemyTier) {
            out.maxEnemyTier = cand.tier;
        }

        const angleToTarget = Math.atan2(dx, -dy);
        const cosForwardAngle = selfHeadingRad !== undefined
            ? Math.cos(angleToTarget - selfHeadingRad)
            : undefined;
        const isDirectAttacker = candidateUuid === lastAttacker
            || botTargetByUuidScratch.get(candidateUuid) === botUuid;
        if (candidateUuid === lastAttacker) {
            liveLastAttackerPresent = true;
        }
        const isActivelyFighting = candidateUuid === currentTargetUuid && botState.mode === 'attack';

        // Snapshot prior memory timestamps BEFORE refreshing observation so an unseen
        // peripheral contact behind the bot does not falsely appear "recently remembered".
        const prevLastSeenAt = existingMem?.lastSeenAt ?? -Infinity;
        const prevAttackedMeAt = existingMem?.attackedMeAt ?? -Infinity;
        const recentlyRemembered = (
            Number.isFinite(prevAttackedMeAt) && nowMs >= prevAttackedMeAt && (nowMs - prevAttackedMeAt) <= 12_000
        ) || (
            Number.isFinite(prevLastSeenAt) && nowMs >= prevLastSeenAt && (nowMs - prevLastSeenAt) <= 12_000
        );

        const inSensoryArcOrClose = cosForwardAngle === undefined
            || cosForwardAngle >= -0.25
            || dist <= 450
            || isDirectAttacker
            || isActivelyFighting;
        let mem = existingMem;
        if (inSensoryArcOrClose) {
            mem = upsertBotPilotMemory(
                brain,
                cand.pilotKey,
                {
                    lastSeenX: cand.x,
                    lastSeenY: cand.y,
                    lastSeenAt: nowMs,
                    cameFromAngle: angleToTarget,
                    lastCombatRating: cand.combatRating,
                    ...(isActivelyFighting
                        ? { grudgeUntil: nowMs + CONQUEST_BOT_GRUDGE_ENGAGE_TTL_MS }
                        : {}),
                },
                nowMs,
            );
        }

        const rememberedDangerousAttacker = Boolean(
            mem
            && Number.isFinite(mem.attackedMeAt)
            && nowMs >= mem.attackedMeAt
            && (nowMs - mem.attackedMeAt) <= 35_000
            && mem.lastCombatRating > selfRating * 1.15,
        );
        const extraKeepout = rememberedDangerousAttacker ? 200 : 0;

        // Evaluate threat awareness across FULL 1_400u radius (plus +200u for remembered stronger attackers!)
        const effectiveThreatRadius = CONQUEST_THREAT_AWARENESS_RADIUS + extraKeepout;
        if (dSq <= effectiveThreatRadius * effectiveThreatRadius || isDirectAttacker) {
            out.directThreatPower += cand.power;
            if (cand.tier > out.maxDirectThreatTier) {
                out.maxDirectThreatTier = cand.tier;
            }
            const invDist = dist > 1e-4 ? 1 / dist : 0;
            // Closing speed of candidate toward bot: dot(cand.vel, dirFromCandToBot)
            const closingTowardBot = -(cand.vx * dx + cand.vy * dy) * invDist;
            const isClosing = isDirectAttacker || closingTowardBot > 25;

            if (
                cand.combatRating > out.strongestThreatRating
                || (cand.combatRating === out.strongestThreatRating && dist < out.strongestThreatDist)
            ) {
                out.strongestThreatRating = cand.combatRating;
                out.strongestThreatUuid = candidateUuid;
                out.strongestThreatDist = dist;
                out.strongestThreatClosing = isClosing;
                if (extraKeepout > (out.rememberedDangerExtraKeepout ?? 0)) {
                    out.rememberedDangerExtraKeepout = extraKeepout;
                }
            }

            // Track immediate threats (within keepout range OR actively closing) separately
            // so a distant stronger ship flying away can NEVER mask a closer rushing threat!
            const keepoutDist = personalityThreatKeepoutDist(botState.personality) + extraKeepout;
            if (dist <= keepoutDist || isClosing) {
                const prevImmediateRating = out.strongestImmediateThreatRating ?? 0;
                const prevImmediateDist = out.strongestImmediateThreatDist ?? Infinity;
                if (
                    cand.combatRating > prevImmediateRating
                    || (cand.combatRating === prevImmediateRating && dist < prevImmediateDist)
                ) {
                    out.strongestImmediateThreatRating = cand.combatRating;
                    out.strongestImmediateThreatDist = dist;
                    out.strongestImmediateThreatClosing = isClosing;
                    if (extraKeepout > (out.rememberedDangerExtraKeepout ?? 0)) {
                        out.rememberedDangerExtraKeepout = extraKeepout;
                    }
                }
            }
        }

        if (dSq > MAX_PURSUIT_RANGE_SQ) {
            continue;
        }
        if (
            (cand.spawnProtected && (selfEffectiveTier >= 2 || cand.safeOrbit))
            || (cand.safeOrbit && cand.tier === 0)
        ) {
            continue;
        }

        const isThreateningAlly = threatenedBy?.has(candidateUuid) ?? false;
        const winnable = isTargetWinnableForBot({
            selfTier: selfEffectiveTier,
            myEffectiveRating,
            targetTier: cand.tier,
            targetRating: cand.combatRating,
            targetHealthRatio: cand.hpRatio,
            distance: dist,
            personality: botState.personality,
            isRogue: selfRogue,
            isFfa,
            isDefendingAllyOrPunishingRogue: !isFfa && (isRogueTraitor || isThreateningAlly),
            isCurrentTarget: isActivelyFighting,
        });
        if (!winnable) {
            continue;
        }

        const rawAttackerCount = attackerCounts.get(candidateUuid) ?? 0;
        const alreadyTargetedByCount = currentTargetUuid === candidateUuid
            ? Math.max(0, rawAttackerCount - 1)
            : rawAttackerCount;
        const hasGrudge = Boolean(
            mem
            && mem.grudgeUntil > nowMs
            && dist <= CONQUEST_BOT_MEMORY_REENGAGE_RADIUS,
        );

        const utility = scoreEnemyTargetUtility({
            distance: dist,
            selfTier: selfEffectiveTier,
            targetTier: cand.tier,
            targetHealthRatio: cand.hpRatio,
            isSquadTarget: candidateUuid === squadLeaderTargetUuid,
            isLastAttacker: candidateUuid === lastAttacker,
            isCurrentTarget: candidateUuid === currentTargetUuid,
            alreadyTargetedByCount,
            targetPower: cand.power,
            selfRating: myEffectiveRating,
            targetRating: cand.combatRating,
            isRogueTraitor,
            isThreateningAlly,
            personality: botState.personality,
            hasGrudge,
            cosForwardAngle,
            recentlyRemembered,
        });
        if (utility > bestLiveUtility) {
            bestLiveUtility = utility;
            bestLiveUuid = candidateUuid;
            bestLiveRating = cand.combatRating;
            bestLiveDist = dist;
            bestLiveHpRatio = cand.hpRatio;
            bestLiveHasGrudge = hasGrudge;
        }
    }

    // Choose between live winnable targets and disabled bounty hulks:
    // - When actively engaged/threatened by live ships, prioritize live combatants.
    // - When uncontested (or just disabled its own duel target with no immediate threat),
    //   finish off the stranded ship to collect the bounty!
    const immediateThreatPresent = (out.strongestImmediateThreatRating ?? 0) > 0;
    const underActiveLiveCombat = liveLastAttackerPresent
        || immediateThreatPresent
        || (bestLiveUuid !== undefined && bestLiveDist <= 750);

    const preferDisabledKill = bestDisabledUuid !== undefined && (
        bestLiveUuid === undefined
        || (
            !underActiveLiveCombat
            && (bestDisabledUuid === currentTargetUuid || bestDisabledDist <= 950)
        )
        || (
            bestDisabledUuid === currentTargetUuid
            && bestDisabledDist <= 320
            && !liveLastAttackerPresent
            && (out.strongestImmediateThreatDist ?? Infinity) > 450
            && (bestLiveDist > 450)
        )
    );

    if (preferDisabledKill && bestDisabledUuid !== undefined) {
        out.bestWinnableTargetUuid = bestDisabledUuid;
        out.bestWinnableTargetRating = 0;
        out.bestWinnableTargetDist = bestDisabledDist;
        out.bestWinnableTargetHpRatio = bestDisabledHpRatio;
        out.bestWinnableTargetHasGrudge = bestDisabledHasGrudge;
        out.bestWinnableTargetIsDisabled = true;
        out.bestEnemyUuid = bestDisabledUuid;
    } else if (bestLiveUuid !== undefined) {
        out.bestWinnableTargetUuid = bestLiveUuid;
        out.bestWinnableTargetRating = bestLiveRating;
        out.bestWinnableTargetDist = bestLiveDist;
        out.bestWinnableTargetHpRatio = bestLiveHpRatio;
        out.bestWinnableTargetHasGrudge = bestLiveHasGrudge;
        out.bestWinnableTargetIsDisabled = false;
        out.bestEnemyUuid = bestLiveUuid;
    }
}

function memFromExisting(
    mem: { grudgeUntil: number } | undefined,
    nowMs: number,
    dist: number,
): boolean {
    return Boolean(mem && mem.grudgeUntil > nowMs && dist <= CONQUEST_BOT_MEMORY_REENGAGE_RADIUS);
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
        const [allyUuid, allyState, , , , , , allyDisabled, , , allyEnt] = bots[i]!;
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
            const [, allyState, , , , , , allyDisabled, , , allyEnt] = bots[i]!;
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
    brain?: ConquestBotBrain,
): void {
    state.mode = mode;
    state.lastModeSwitchAt = now;
    if (mode !== 'retreat') {
        delete state.repairingUntil;
        if (brain) delete brain.retreatPlanetId;
    }
    if (mode !== 'harvest' && brain) {
        delete brain.harvestPlanetId;
    }
    if (mode !== 'haul' && brain) {
        delete brain.haulPlanetId;
    }
    if (
        brain
        && mode !== 'raid'
        && mode !== 'jump_escape'
        && mode !== 'haul'
        && mode !== 'retreat'
    ) {
        delete brain.jumpDestination;
        delete brain.jumpArrivalMode;
    }
    if (clearSquad) {
        delete state.squadId;
        delete state.squadLeaderUuid;
    }
}
