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
    CONQUEST_SOL_SYSTEM,
    CONQUEST_SYSTEM_LABELS,
    CONQUEST_SYSTEM_POSITIONS,
    ConquestBotArchetype,
    ConquestBotComponent,
    ConquestBotState,
    ConquestBotTransferQueue,
    ConquestSectorOwner,
    drainConquestBotTransfers,
    enqueueConquestBotTransfer,
    FEDERATION_UPGRADE_TIERS,
    hullTiersForBot,
    isArenaMode,
    isConquestPocketSystem,
    pickConquestArchetype,
    pickConquestPersonality,
    pickUniqueConquestCallsign,
} from '../conquest_config';
import {
    ConquestMatchController,
    resolveConquestMatchController,
} from '../conquest_match';
import {
    ConquestBotsRows,
    ConquestPlayersRows,
    ConquestRuntimeState,
    ConquestShipsRows,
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
    if (!botState.personality) {
        botState.personality = pickConquestPersonality(
            botState.botId ?? botState.callsign,
            botState.archetype,
        );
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
        systemPlanets,
    } = params;

    const matchController = resolveConquestMatchController(matchControllerResource);
    const currentGeneration = matchController.getMatchGeneration();
    const currentBotResetGeneration = matchController.getBotResetGeneration();
    const isFfa = matchController.getRuleset() === 'ffa';

    // 0a. Match or bot-reset sync: when the match controller advances to a new
    // match generation or admin bot-reset generation, cleanly purge stale bots
    // across all 3 live rooms so the fresh roster relaunches cleanly from planets.
    const matchResetDetected = runtime.lastMatchGeneration !== undefined
        && runtime.lastMatchGeneration !== currentGeneration;
    const botResetDetected = runtime.lastBotResetGeneration !== undefined
        && runtime.lastBotResetGeneration !== currentBotResetGeneration;
    if (matchResetDetected || botResetDetected) {
        for (const [entUuid, ent] of [...entities]) {
            if (ent.components.has(ConquestBotComponent)) {
                entities.delete(entUuid);
            }
        }
        runtime.lastEnemySeenByBot.clear();
        runtime.miningCreditAccumByBot.clear();
        runtime.friendlyFireByPair.clear();
        drainConquestBotTransfers(systemId, transferQueue);
        runtime.lastMatchGeneration = currentGeneration;
        runtime.lastBotResetGeneration = currentBotResetGeneration;
        if (matchResetDetected) {
            runtime.matchStartedAt = time.time;
        }
        return matchController.getSectorOwner(systemId);
    }
    runtime.lastMatchGeneration = currentGeneration;
    runtime.lastBotResetGeneration = currentBotResetGeneration;

    // 0b. Purge any retail ambient NPCs (traders, shuttles, cargo drones)
    // that spawned before the Arena player's state arrived.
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

    const sectorOwner = matchController.getSectorOwner(systemId);

    // 1. Materialize any persistent Arena bots that physically hyperjumped
    // into this system from an adjacent corridor system!
    const incomingTransfers = drainConquestBotTransfers(systemId, transferQueue);
    if (incomingTransfers.length > 0) {
        const usedCallsigns = new Set<string>();
        for (let i = 0; i < bots.length; i++) {
            usedCallsigns.add(bots[i][1].callsign);
        }
        const MAX_TRANSFER_SPAWN_RETRIES = 5;
        const retryOrKill = (transfer: typeof incomingTransfers[number]): void => {
            const nextRetries = (transfer.retries ?? 0) + 1;
            if (nextRetries <= MAX_TRANSFER_SPAWN_RETRIES) {
                enqueueConquestBotTransfer({
                    ...transfer,
                    retries: nextRetries,
                }, transferQueue);
            } else {
                matchController.markBotDied(transfer.botState.botId, time.time);
            }
        };

        for (const transfer of incomingTransfers) {
            if (
                (transfer.matchGeneration !== undefined
                    && transfer.matchGeneration !== currentGeneration)
                || (transfer.botResetGeneration !== undefined
                    && transfer.botResetGeneration !== currentBotResetGeneration)
            ) {
                continue;
            }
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
                const archetype = transfer.botState.archetype ?? pickConquestArchetype(callsign);
                const personality = transfer.botState.personality
                    ?? pickConquestPersonality(transfer.botState.botId ?? callsign, archetype);
                const state: ConquestBotState = {
                    ...transfer.botState,
                    callsign,
                    archetype,
                    personality,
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
                    const entityId = uuid();
                    entities.set(entityId, bot);
                    matchController.markBotArrived(
                        state.botId,
                        systemId,
                        entityId,
                        state.tier,
                        state.gatheredCredits,
                    );
                    // Notify players in the system when a hostile warship jumps in
                    const fromLabel = CONQUEST_SYSTEM_LABELS[transfer.from] ?? 'Frontier';
                    const factionLabel = state.factionGovt === AURORAN_GOVT ? 'Auroran' : 'Federation';
                    for (const [playerUuid, pState] of players) {
                        if (!isArenaMode(pState)) {
                            continue;
                        }
                        if (isFfa) {
                            entities.get(playerUuid)?.components.set(BoardingNoticeComponent, {
                                text: `⚠️ Incoming contender ${callsign} [T${state.tier + 1}] jumping in from ${fromLabel}!`,
                            });
                            continue;
                        }
                        const playerIsAuroran = pState.conquestFaction === 'auroran';
                        const isHostileArrival = playerIsAuroran
                            ? state.factionGovt !== AURORAN_GOVT
                            : state.factionGovt === AURORAN_GOVT;
                        if (isHostileArrival) {
                            entities.get(playerUuid)?.components.set(BoardingNoticeComponent, {
                                text: `⚠️ Incoming ${factionLabel} pilot ${callsign} jumping in from ${fromLabel}!`,
                            });
                        }
                    }
                } else {
                    retryOrKill(transfer);
                }
            } catch {
                retryOrKill(transfer);
            }
        }
    }

    // 2. Self-heal roster entries whose entity vanished from this system without DeathEvent,
    // or whose in-flight transfer stalled for > 15s without materializing.
    const STUCK_TRANSFER_TIMEOUT_MS = 15_000;
    for (const rosterBot of matchController.rosterValues()) {
        if (
            rosterBot.spawnedInWorld
            && rosterBot.currentSystem === systemId
            && rosterBot.entityUuid
            && !entities.has(rosterBot.entityUuid)
        ) {
            matchController.markBotDied(rosterBot.botId, time.time);
        } else if (
            rosterBot.alive
            && !rosterBot.spawnedInWorld
            && rosterBot.transferredAt !== undefined
            && (time.time - rosterBot.transferredAt) > STUCK_TRANSFER_TIMEOUT_MS
        ) {
            matchController.markBotDied(rosterBot.botId, time.time);
        }
    }

    // 3. Persistent Lobby-Roster Home-Planet Launch (Zero random mid-space pop-ups!):
    // Named roster bots launch cleanly from their homeworld planet (Sol/Aurora in
    // Conquest, or Sol/Frontier/Aurora in FFA) at Tier 0 in a Shuttle and stay
    // persistent across the entire match/round until destroyed.
    const isLaunchSystem = isFfa
        ? isConquestPocketSystem(systemId)
        : (systemId === CONQUEST_SOL_SYSTEM || systemId === CONQUEST_AURORA_SYSTEM);
    if (isLaunchSystem) {
        const dueBot = matchController.claimDueHomeLaunch(systemId, time.time);
        if (dueBot) {
            const launchPlanet = systemPlanets[0] ?? new Position(0, 0);
            const launchBearing = isFfa
                ? ((bots.length * (2 * Math.PI / 6)) + (Math.random() - 0.5) * 0.45 + 2 * Math.PI) % (2 * Math.PI)
                : Math.random() * 2 * Math.PI;
            const spawnRadius = isFfa ? (180 + Math.random() * 140) : 0;
            const pos = new Position(
                launchPlanet.x + Math.sin(launchBearing) * spawnRadius,
                launchPlanet.y - Math.cos(launchBearing) * spawnRadius,
            );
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
                        botId: dueBot.botId,
                        callsign: dueBot.callsign,
                        archetype: dueBot.archetype,
                        personality: dueBot.personality,
                        mode: 'gather',
                        factionGovt: dueBot.factionGovt,
                        homeSystem: dueBot.homeSystem,
                        tier: 0,
                        gatheredCredits: 0,
                        lastModeSwitchAt: time.time,
                        upgradePending: false,
                    },
                    pos,
                    launchRotation,
                    launchVelocity,
                );
                if (bot) {
                    const entityId = uuid();
                    entities.set(entityId, bot);
                    matchController.markBotSpawned(dueBot.botId, systemId, entityId);
                } else {
                    // Revert claim so the bot can launch once ship assets finish warming
                    dueBot.alive = false;
                    dueBot.spawnedInWorld = false;
                }
            } catch {
                dueBot.alive = false;
                dueBot.spawnedInWorld = false;
            }
        }
    }

    return sectorOwner;
}
