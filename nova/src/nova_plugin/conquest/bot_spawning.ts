import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Entity } from 'nova_ecs/entity';
import { EntityMap } from 'nova_ecs/entity_map';
import {
    MovementStateComponent,
} from 'nova_ecs/plugins/movement_plugin';
import { MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { Time } from 'nova_ecs/plugins/time_plugin';
import { v4 as uuid } from 'uuid';
import { BoardingNoticeComponent } from '../boarding_notice';
import { EntityBudget, reserveEntity } from '../entity_budget';
import { HiredEscortComponent } from '../escort_plugin';
import { GameDataInterface } from 'novadatainterface/GameDataInterface';
import {
    calculateJumpArrival,
    JUMP_ARRIVAL_MS,
    JUMP_ARRIVAL_RADIUS,
    JUMP_ARRIVAL_SPEED_MULTIPLIER,
    JumpStateComponent,
} from '../jump_plugin';
import {
    ChooseRandomTargetComponent,
    GovtComponent,
    NpcCombatRoleComponent,
} from '../npc_components';
import { makeNpc, WanderComponent } from '../npc_plugin';
import { applyShipHullData } from '../ship_actions';
import {
    AURORAN_GOVT,
    AURORAN_UPGRADE_TIERS,
    CONQUEST_AURORA_SYSTEM,
    CONQUEST_BOT_SPAWN_INTERVAL_MS,
    CONQUEST_EARLY_PEACE_DURATION_MS,
    CONQUEST_FRONTIER_SYSTEM,
    CONQUEST_SOL_SYSTEM,
    CONQUEST_SYSTEM_LABELS,
    CONQUEST_SYSTEM_POSITIONS,
    ConquestBotArchetype,
    ConquestBotComponent,
    ConquestBotState,
    ConquestBotTransferQueue,
    ConquestSectorOwner,
    conquestGovtFromFaction,
    conquestNextHopToward,
    drainConquestBotTransfers,
    FEDERATION_GOVT,
    FEDERATION_UPGRADE_TIERS,
    hullTiersForBot,
    isConquestMode,
    MAX_CONQUEST_BOTS_PER_SYSTEM,
    oppositeConquestSystem,
    pickConquestArchetype,
    pickUniqueConquestCallsign,
} from '../conquest_config';
import {
    ConquestMatchController,
    resolveConquestMatchController,
} from '../conquest_match';
import {
    CONQUEST_FRONTIER_WAVE_INTERVAL_MS,
    CONQUEST_RIVAL_RAID_WAVE_INTERVAL_MS,
    ConquestBotsRows,
    ConquestPlayersRows,
    ConquestRuntimeState,
    ConquestShipsRows,
    ORIGIN_POSITION,
    ZERO_VECTOR,
} from './runtime';

export function resolveBotShipData(
    gameData: import('novadatainterface/GameDataInterface').GameDataInterface,
    factionGovt: number,
    tier: number,
    archetype?: ConquestBotArchetype,
): import('novadatainterface/ShipData').ShipData | undefined {
    const branchTiers = hullTiersForBot(factionGovt, archetype);
    const clampedTier = Math.max(0, Math.min(branchTiers.length - 1, tier));
    const primaryId = branchTiers[clampedTier];
    const primary = gameData.data.Ship.getCached(primaryId);
    if (primary) {
        return primary;
    }
    void gameData.data.Ship.get(primaryId).catch(() => {});

    const fallbackTiers = factionGovt === AURORAN_GOVT
        ? AURORAN_UPGRADE_TIERS
        : FEDERATION_UPGRADE_TIERS;
    const fallbackId = fallbackTiers[Math.min(fallbackTiers.length - 1, clampedTier)];
    if (fallbackId && fallbackId !== primaryId) {
        const fallback = gameData.data.Ship.getCached(fallbackId);
        if (fallback) {
            return fallback;
        }
        void gameData.data.Ship.get(fallbackId).catch(() => {});
    }
    // Final fallback for minimal unit test fixtures that only populate a few ships
    for (const candidateId of fallbackTiers) {
        const cached = gameData.data.Ship.getCached(candidateId);
        if (cached) {
            return cached;
        }
    }
    return undefined;
}

export function spawnConquestBotEntity(
    gameData: import('novadatainterface/GameDataInterface').GameDataInterface,
    budget: import('../entity_budget').EntityBudget,
    botState: ConquestBotState,
    position: Position,
    rotation = new Angle(Math.random() * 2 * Math.PI),
    velocity = new Vector(0, 0),
    arrivingFrom?: { from: string; to: string; now: number },
): Entity | undefined {
    if (!botState.archetype) {
        botState.archetype = pickConquestArchetype(botState.callsign);
    }
    const tiers = hullTiersForBot(botState.factionGovt, botState.archetype);
    const clampedTier = Math.max(0, Math.min(tiers.length - 1, botState.tier));
    botState.tier = clampedTier;
    const shipData = resolveBotShipData(
        gameData,
        botState.factionGovt,
        clampedTier,
        botState.archetype,
    );
    if (!shipData) {
        return undefined;
    }
    const bot = makeNpc(shipData);
    if (!reserveEntity(budget, bot, 'ship')) {
        return undefined;
    }
    // ConquestBotLifecycleSystem manages targeting and flight; prevent
    // ChooseRandomTargetAI and WanderAI from overriding targets or headings.
    bot.components.delete(ChooseRandomTargetComponent);
    bot.components.delete(WanderComponent);

    const mov = bot.components.get(MovementStateComponent);
    if (mov) {
        mov.position = position;
        mov.rotation = rotation;
        mov.velocity = velocity;
    }
    applyShipHullData(bot, shipData, {
        name: `${botState.callsign} (${shipData.name})`,
    });
    bot.components
        .set(GovtComponent, { id: botState.factionGovt })
        .set(NpcCombatRoleComponent, 'military')
        .set(ConquestBotComponent, botState)
        .set(MultiplayerData, { owner: 'server' });

    if (arrivingFrom) {
        bot.components.set(JumpStateComponent, {
            from: arrivingFrom.from,
            to: arrivingFrom.to,
            phase: 'arriving',
            phaseStartedAt: arrivingFrom.now,
            transitionAt: arrivingFrom.now + JUMP_ARRIVAL_MS,
            requiresAdjacency: false,
            arrivalSoundPending: false,
            createdAt: arrivingFrom.now,
        });
    }
    return bot;
}

export interface ConquestBotSpawningParams {
    gameData: GameDataInterface;
    systemId: string;
    time: Time;
    entities: EntityMap;
    budget: EntityBudget;
    players: ConquestPlayersRows;
    bots: ConquestBotsRows;
    ships: ConquestShipsRows;
    runtime: ConquestRuntimeState;
    matchControllerResource: ConquestMatchController | undefined;
    transferQueue: ConquestBotTransferQueue | undefined;
    matchStartedAt: number;
    matchElapsedMs: number;
    systemPlanets: Position[];
}

export function stepConquestBotSpawning(params: ConquestBotSpawningParams): ConquestSectorOwner {
    const {
        gameData,
        systemId,
        time,
        entities,
        budget,
        players,
        bots,
        ships,
        runtime,
        matchControllerResource,
        transferQueue,
        matchStartedAt,
        matchElapsedMs,
        systemPlanets,
    } = params;

        // 0. Purge any retail ambient NPCs (traders, shuttles, cargo drones)
        // that spawned before the Conquest player's state arrived.
        for (const [
            shipUuid,
            ,
            ,
            multiplayer,
            ,
            playerState,
            ,
            conquestBot,
            ownerComp,
            escortComp,
        ] of ships) {
            if (
                multiplayer.owner === 'server'
                && !playerState
                && !conquestBot
                && !ownerComp
                && !escortComp
            ) {
                entities.delete(shipUuid);
            }
        }

        const usedCallsigns = new Set<string>(
            bots.map(([, b]) => b.callsign),
        );
        const matchController = resolveConquestMatchController(matchControllerResource);
        const isFrontier = systemId === CONQUEST_FRONTIER_SYSTEM;
        const sectorOwner = matchController.getSectorOwner(systemId);
        const homeGovt: number | undefined = isFrontier
            ? (sectorOwner === 'federation'
                ? FEDERATION_GOVT
                : sectorOwner === 'auroran'
                    ? AURORAN_GOVT
                    : undefined)
            : (systemId === CONQUEST_AURORA_SYSTEM ? AURORAN_GOVT : FEDERATION_GOVT);
        const rivalGovt = homeGovt === AURORAN_GOVT
            ? FEDERATION_GOVT
            : AURORAN_GOVT;
        const corridorInboundSystem = isFrontier
            ? undefined
            : (conquestNextHopToward(
                systemId,
                oppositeConquestSystem(systemId) ?? CONQUEST_FRONTIER_SYSTEM,
            ) ?? oppositeConquestSystem(systemId));

        // 1. Materialize any Conquest bots that hyperjumped into this system
        // from an adjacent corridor system!
        const incomingTransfers = drainConquestBotTransfers(systemId, transferQueue);
        for (const transfer of incomingTransfers) {
            const sourcePos = CONQUEST_SYSTEM_POSITIONS[transfer.from] ?? [-65, 0];
            const destPos = CONQUEST_SYSTEM_POSITIONS[systemId] ?? [65, 0];
            const arrival = calculateJumpArrival(
                sourcePos,
                destPos,
                JUMP_ARRIVAL_RADIUS,
                320 * JUMP_ARRIVAL_SPEED_MULTIPLIER,
                new Position(
                    transfer.departurePosition[0],
                    transfer.departurePosition[1],
                ),
            );
            try {
                const callsign = usedCallsigns.has(transfer.botState.callsign)
                    ? pickUniqueConquestCallsign(transfer.botState.factionGovt, usedCallsigns)
                    : transfer.botState.callsign;
                const returnedHome = transfer.botState.homeSystem === systemId
                    && transfer.botState.mode === 'retreat';
                const state: ConquestBotState = {
                    ...transfer.botState,
                    callsign,
                    archetype: transfer.botState.archetype ?? pickConquestArchetype(callsign),
                    mode: returnedHome ? 'retreat' : 'attack',
                    lastModeSwitchAt: time.time,
                };
                usedCallsigns.add(state.callsign);
                const bot = spawnConquestBotEntity(
                    gameData,
                    budget,
                    state,
                    arrival.position,
                    arrival.rotation,
                    arrival.velocity,
                    { from: transfer.from, to: systemId, now: time.time },
                );
                if (bot) {
                    entities.set(uuid(), bot);
                }
            } catch {
                // Ignore missing ship resource in minimal test fixtures
            }
        }

        // 2. Fair Match Start & Progression:
        // Every home faction pilot launches from Sol/Earth or Aurora at Tier 0
        // in a Shuttle (`nova:128`) with 0 credits and progresses upward by
        // mining asteroids, scooping salvage, and upgrading along their archetype branch.
        // In an owned Frontier sector, allied defense patrols also launch from the outpost.
        const rawNextSpawnAt = runtime.nextBotSpawnAt ?? 0;
        const nextSpawnAt = time.time < rawNextSpawnAt - CONQUEST_BOT_SPAWN_INTERVAL_MS * 2
            ? 0
            : rawNextSpawnAt;
        const homeBotsCount = homeGovt !== undefined
            ? bots.filter(([, b]) => b.factionGovt === homeGovt).length
            : 0;
        const maxHomeBots = isFrontier ? 4 : MAX_CONQUEST_BOTS_PER_SYSTEM - 1;

        if (
            homeGovt !== undefined
            && bots.length < MAX_CONQUEST_BOTS_PER_SYSTEM
            && homeBotsCount < maxHomeBots
            && (homeBotsCount === 0 || time.time >= nextSpawnAt)
        ) {
            runtime.nextBotSpawnAt = time.time + CONQUEST_BOT_SPAWN_INTERVAL_MS;
            const callsign = pickUniqueConquestCallsign(homeGovt, usedCallsigns);
            usedCallsigns.add(callsign);
            const archetype = pickConquestArchetype(callsign);
            const launchPlanet = systemPlanets[
                Math.floor(Math.random() * systemPlanets.length)
            ] ?? new Position(0, 0);
            const launchBearing = Math.random() * 2 * Math.PI;
            const pos = new Position(launchPlanet.x, launchPlanet.y);
            const launchRotation = new Angle(launchBearing);
            const launchVelocity = new Vector(
                Math.sin(launchBearing) * 45,
                -Math.cos(launchBearing) * 45,
            );
            try {
                const bot = spawnConquestBotEntity(
                    gameData,
                    budget,
                    {
                        callsign,
                        archetype,
                        mode: isFrontier ? 'attack' : 'gather',
                        factionGovt: homeGovt,
                        homeSystem: homeGovt === AURORAN_GOVT
                            ? CONQUEST_AURORA_SYSTEM
                            : CONQUEST_SOL_SYSTEM,
                        tier: isFrontier ? 1 : 0,
                        gatheredCredits: 0,
                        lastModeSwitchAt: time.time,
                        upgradePending: false,
                    },
                    pos,
                    launchRotation,
                    launchVelocity,
                );
                if (bot) {
                    entities.set(uuid(), bot);
                }
            } catch {
                // Ignore missing ship resource in minimal test fixtures
            }
        }

        // 3. Progression-Scaled Cross-System Raid / Frontier Contestation Waves
        const waveIntervalMs = isFrontier
            ? CONQUEST_FRONTIER_WAVE_INTERVAL_MS
            : CONQUEST_RIVAL_RAID_WAVE_INTERVAL_MS;
        const earlyPeaceMs = isFrontier ? 6_000 : CONQUEST_EARLY_PEACE_DURATION_MS;
        const nextRaidAt = runtime.nextRivalRaidWaveAt
            ?? (matchStartedAt + earlyPeaceMs);
        if (runtime.nextRivalRaidWaveAt === undefined) {
            runtime.nextRivalRaidWaveAt = nextRaidAt;
        }

        // In Frontier, spawn waves for whichever faction has fewer ships present
        // so the contested sector stays an active tug-of-war!
        let raidGovt = rivalGovt;
        let raidOriginSystem = corridorInboundSystem;
        let activeRaidersForWave = bots.filter(([, b]) => b.factionGovt === rivalGovt).length;
        if (isFrontier) {
            const fedCount = bots.filter(([, b]) => b.factionGovt === FEDERATION_GOVT).length;
            const aurCount = bots.filter(([, b]) => b.factionGovt === AURORAN_GOVT).length;
            if (fedCount <= aurCount) {
                raidGovt = FEDERATION_GOVT;
                raidOriginSystem = CONQUEST_SOL_SYSTEM;
                activeRaidersForWave = fedCount;
            } else {
                raidGovt = AURORAN_GOVT;
                raidOriginSystem = CONQUEST_AURORA_SYSTEM;
                activeRaidersForWave = aurCount;
            }
        }

        if (
            raidOriginSystem
            && matchElapsedMs >= earlyPeaceMs
            && activeRaidersForWave < (isFrontier ? 4 : 3)
            && bots.length < MAX_CONQUEST_BOTS_PER_SYSTEM + 2
            && time.time >= nextRaidAt
        ) {
            runtime.nextRivalRaidWaveAt = time.time + waveIntervalMs;
            const progressionSteps = Math.floor(
                Math.max(0, matchElapsedMs - earlyPeaceMs) / 45_000,
            );
            const maxEarnedTier = Math.max(1, Math.min(4, 1 + progressionSteps));
            const groupSize = maxEarnedTier >= 2 && Math.random() < 0.55
                ? (Math.random() < 0.65 ? 2 : 3)
                : 1;
            const squadId = groupSize > 1 ? uuid() : undefined;
            const sourcePos = CONQUEST_SYSTEM_POSITIONS[raidOriginSystem] ?? [65, 0];
            const destPos = CONQUEST_SYSTEM_POSITIONS[systemId] ?? [-65, 0];
            const baseLateralY = (Math.random() - 0.5) * 700;
            let leaderUuid: string | undefined;

            for (let i = 0; i < groupSize; i++) {
                const callsign = pickUniqueConquestCallsign(raidGovt, usedCallsigns);
                usedCallsigns.add(callsign);
                const archetype = pickConquestArchetype(callsign);
                const rivalBranch = hullTiersForBot(raidGovt, archetype);
                const baseTier = Math.min(rivalBranch.length - 1, maxEarnedTier);
                const tier = i === 0
                    ? baseTier
                    : Math.max(1, baseTier - (Math.random() < 0.5 ? 1 : 0));
                const lateralOffset = baseLateralY + (i - (groupSize - 1) / 2) * 110;
                const arrival = calculateJumpArrival(
                    sourcePos,
                    destPos,
                    JUMP_ARRIVAL_RADIUS,
                    320 * JUMP_ARRIVAL_SPEED_MULTIPLIER,
                    new Position(0, lateralOffset),
                );
                const raiderHome = raidGovt === AURORAN_GOVT
                    ? CONQUEST_AURORA_SYSTEM
                    : CONQUEST_SOL_SYSTEM;
                try {
                    const memberUuid = uuid();
                    if (i === 0) {
                        leaderUuid = memberUuid;
                    }
                    const bot = spawnConquestBotEntity(
                        gameData,
                        budget,
                        {
                            callsign,
                            archetype,
                            mode: 'attack',
                            factionGovt: raidGovt,
                            homeSystem: raiderHome,
                            tier,
                            gatheredCredits: 0,
                            lastModeSwitchAt: time.time,
                            upgradePending: false,
                            squadId,
                            squadLeaderUuid: leaderUuid,
                        },
                        arrival.position,
                        arrival.rotation,
                        arrival.velocity,
                        { from: raidOriginSystem, to: systemId, now: time.time },
                    );
                    if (bot) {
                        entities.set(memberUuid, bot);
                        if (i === 0) {
                            const factionLabel = raidGovt === AURORAN_GOVT ? 'Auroran' : 'Federation';
                            const waveDesc = groupSize > 1
                                ? `${factionLabel} Strike Group (${callsign} + ${groupSize - 1} wing)`
                                : `${factionLabel} Raider ${callsign}`;
                            const fromLabel = CONQUEST_SYSTEM_LABELS[raidOriginSystem] ?? 'Frontier';
                            for (const [playerUuid, pState] of players) {
                                if (isConquestMode(pState)) {
                                    entities.get(playerUuid)?.components.set(BoardingNoticeComponent, {
                                        text: `⚠️ Incoming ${waveDesc} jumping in from ${fromLabel}!`,
                                    });
                                }
                            }
                        }
                    }
                } catch {
                    break;
                }
            }
        }
        return sectorOwner;
}
