import { Entities } from 'nova_ecs/arg_types';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Entity } from 'nova_ecs/entity';
import { Optional } from 'nova_ecs/optional';
import { MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { System } from 'nova_ecs/system';
import { SingletonComponent } from 'nova_ecs/world';
import { v4 as uuid } from 'uuid';
import { BoardingNoticeComponent } from '../boarding_notice';
import { EntityBudgetResource } from '../entity_budget';
import { GameDataResource } from '../game_data_resource';
import { PlatformResource } from '../platform_plugin';
import { CombatAuthorityComponent } from '../combat_resources';
import { PlayerStoreResource } from '../player_state';
import { SystemIdResource } from '../system_id_resource';
import { isArenaRealmMode, RealmModeResource } from '../realm';
import {
    CONQUEST_AURORA_SYSTEM,
    CONQUEST_SOL_SYSTEM,
    CONQUEST_SYSTEM_LABELS,
    ConquestBotComponent,
    ConquestFaction,
    conquestFactionFromGovt,
    conquestGovtFromFaction,
    estimateHullCombatTier,
    isArenaMode,
    isConquestMode,
    isConquestPocketSystem,
    pickConquestArchetype,
    pickUniqueConquestCallsign,
    playerConquestFaction,
} from '../conquest_config';
import {
    CONQUEST_CAPTURE_TEAM_CREDIT_BONUS,
    CONQUEST_SECTOR_CAPTURE_RADIUS,
    CONQUEST_STATE_BROADCAST_INTERVAL_MS,
    CONQUEST_STATE_ENTITY_UUID,
    ConquestMatchControllerResource,
    ConquestWorldStateComponent,
    isFfaRuleset,
    resolveConquestMatchController,
} from '../conquest_match';
import { advanceConquestContracts } from '../conquest_contracts';
import {
    ConquestPlanetsQuery,
    ConquestPlayersQuery,
    ConquestRuntimeResource,
    ConquestShipsQuery,
    resolveConquestSystemPlanets,
    resolveStableArenaPilotId,
} from './runtime';
import { spawnConquestBotEntity } from './bot_spawning';

/**
 * Server-authoritative Arena match coordinator (Galactic Conquest & FFA Arena):
 * - Syncs live human pilots and persistent AI bots into the leaderboard
 * - In Galactic Conquest: evaluates orbital sector capture, awards team bonuses,
 *   advances War Score tickets, and checks Victory / auto-reset conditions
 * - In FFA Arena: skips sector capture and War Score/Victory completely so rounds
 *   run endlessly until an admin triggers reset
 * - Replicates `ConquestWorldStateComponent` to connected arena clients
 */
export const ConquestMatchSystem = new System({
    name: 'ConquestMatch',
    args: [
        SingletonComponent,
        GameDataResource,
        SystemIdResource,
        PlatformResource,
        TimeResource,
        Entities,
        EntityBudgetResource,
        ConquestPlayersQuery,
        ConquestShipsQuery,
        ConquestPlanetsQuery,
        Optional(RealmModeResource),
        ConquestRuntimeResource,
        Optional(ConquestMatchControllerResource),
        Optional(PlayerStoreResource),
    ] as const,
    step(
        _singleton,
        gameData,
        systemId,
        platform,
        time,
        entities,
        budget,
        players,
        ships,
        planets,
        systemGameMode,
        runtime,
        matchControllerResource,
        playerStore,
    ) {
        if (platform !== 'node' || !isConquestPocketSystem(systemId)) {
            return;
        }
        if (systemGameMode !== undefined && !isArenaRealmMode(systemGameMode)) {
            return;
        }
        const isArenaRealm = isArenaRealmMode(systemGameMode);
        const arenaPlayers = players.filter(([, state]) => isArenaMode(state));
        if (!isArenaRealm && arenaPlayers.length === 0) {
            return;
        }

        const controller = resolveConquestMatchController(matchControllerResource);
        const isFfa = isFfaRuleset(controller.getRuleset())
            || systemGameMode === 'ffa'
            || systemGameMode === 'ffa_mega';
        const systemPlanets = resolveConquestSystemPlanets(gameData, systemId, planets);
        const captureCenter = systemPlanets[0]?.position ?? new Position(0, 0);
        const captureRadiusSq = CONQUEST_SECTOR_CAPTURE_RADIUS * CONQUEST_SECTOR_CAPTURE_RADIUS;

        // 1. Periodically sync live player & bot roster metadata into match scoreboard
        const lastSyncAt = runtime.lastPilotSyncAt ?? -Infinity;
        const shouldSyncPilots = time.time < lastSyncAt || (time.time - lastSyncAt) >= 500;
        if (shouldSyncPilots) {
            runtime.lastPilotSyncAt = time.time;
        }

        let fedInZone = 0;
        let aurInZone = 0;
        const capturingPilotIds: { federation: string[]; auroran: string[] } = {
            federation: [],
            auroran: [],
        };

        for (const [
            shipUuid,
            mov,
            shipComp,
            mp,
            ,
            playerState,
            disabled,
            conquestBot,
            ,
            ,
            destruction,
            playerDeath,
            jump,
            cloak,
        ] of ships) {
            if (destruction || playerDeath) {
                continue;
            }
            let faction: ConquestFaction | undefined;
            let stableId = shipUuid;
            if (playerState && isArenaMode(playerState)) {
                stableId = resolveStableArenaPilotId(mp?.owner, shipUuid, playerStore);
                faction = isConquestMode(playerState)
                    ? conquestFactionFromGovt(playerConquestFaction(playerState, shipComp?.id))
                    : 'federation';
                if (shouldSyncPilots) {
                    controller.upsertPilot({
                        id: stableId,
                        name: playerState.pilotName || 'Captain',
                        faction,
                        tier: estimateHullCombatTier(shipComp?.id),
                        shipId: shipComp?.id,
                        systemId,
                        isBot: false,
                    });
                }
            } else if (conquestBot) {
                stableId = conquestBot.botId ?? shipUuid;
                faction = conquestFactionFromGovt(conquestBot.factionGovt);
                if (shouldSyncPilots) {
                    controller.upsertPilot({
                        id: stableId,
                        name: conquestBot.callsign,
                        faction,
                        tier: estimateHullCombatTier(shipComp?.id, conquestBot.tier),
                        shipId: shipComp?.id ?? conquestBot.shipId,
                        systemId,
                        isBot: true,
                    });
                }
            }
            if (
                !faction
                || isFfa
                || disabled
                || jump?.phase === 'departing'
                || jump?.phase === 'arriving'
                || (cloak?.cloaked && (cloak.alpha ?? 1) < 0.5)
            ) {
                continue;
            }
            const dx = mov.position.x - captureCenter.x;
            const dy = mov.position.y - captureCenter.y;
            if (dx * dx + dy * dy <= captureRadiusSq) {
                if (faction === 'federation') {
                    fedInZone++;
                    capturingPilotIds.federation.push(stableId);
                } else {
                    aurInZone++;
                    capturingPilotIds.auroran.push(stableId);
                }
            }
        }

        let forceBroadcast = false;

        // 2. Advance Orbital Sector Capture (Galactic Conquest ONLY — skipped in FFA Arena)
        const dtSeconds = time.delta_s > 0 ? time.delta_s : 0.016;
        const captureResult = isFfa
            ? { previousOwner: 'neutral' as const, neutralized: false }
            : controller.stepSectorCapture({
                systemId,
                fedShipsInZone: fedInZone,
                aurShipsInZone: aurInZone,
                capturingPilotIds,
                dtSeconds,
                now: time.time,
            });

        const conquestPlayers = isFfa
            ? []
            : arenaPlayers.filter(([, state]) => isConquestMode(state));

        if (!isFfa && captureResult.flippedTo) {
            forceBroadcast = true;
            const winnerFaction = captureResult.flippedTo;
            const winnerGovt = conquestGovtFromFaction(winnerFaction);
            const factionLabel = winnerFaction === 'federation' ? 'Federation' : 'Auroran Empire';
            const sectorLabel = CONQUEST_SYSTEM_LABELS[systemId] ?? systemId;

            // Pay team-wide credit bonus + advance Capture War Contracts
            for (const [playerUuid, pState] of conquestPlayers) {
                const playerEnt = entities.get(playerUuid);
                if (!playerEnt) continue;
                const pFaction = conquestFactionFromGovt(playerConquestFaction(pState));
                if (pFaction === winnerFaction) {
                    pState.credits = Math.max(0, (pState.credits ?? 0) + CONQUEST_CAPTURE_TEAM_CREDIT_BONUS);
                    const contractCompletions = advanceConquestContracts(
                        pState,
                        { kind: 'capture', systemId, newOwner: winnerFaction },
                        true,
                    );
                    for (const completed of contractCompletions) {
                        controller.addWarScore(completed.faction, completed.warScoreReward, time.time);
                    }
                    const authority = playerEnt.components.get(CombatAuthorityComponent);
                    if (authority && !authority.retired) {
                        authority.state.credits = pState.credits;
                        authority.commit();
                        authority.project(playerEnt);
                    }
                    const extraContract = contractCompletions.length > 0
                        ? ` + Contract (+${contractCompletions[0]!.creditReward.toLocaleString()} cr)`
                        : '';
                    playerEnt.components.set(BoardingNoticeComponent, {
                        text: `${sectorLabel} captured by ${factionLabel}! +${CONQUEST_CAPTURE_TEAM_CREDIT_BONUS.toLocaleString()} cr team bonus${extraContract}`,
                    });
                } else {
                    playerEnt.components.set(BoardingNoticeComponent, {
                        text: `${factionLabel} seized orbital control of ${sectorLabel}!`,
                    });
                }
            }

            // Spawn 2 allied defense patrol warships at the newly captured sector
            const usedCallsigns = new Set<string>();
            for (const ent of entities.values()) {
                const b = ent.components.get(ConquestBotComponent);
                if (b) usedCallsigns.add(b.callsign);
            }
            for (let i = 0; i < 2; i++) {
                const callsign = pickUniqueConquestCallsign(winnerGovt, usedCallsigns);
                usedCallsigns.add(callsign);
                const archetype = pickConquestArchetype(callsign);
                const bearing = (i * Math.PI) + Math.random() * 0.6;
                const spawnPos = new Position(
                    captureCenter.x + Math.cos(bearing) * 90,
                    captureCenter.y + Math.sin(bearing) * 90,
                );
                try {
                    const patrol = spawnConquestBotEntity(
                        gameData,
                        budget,
                        {
                            callsign,
                            archetype,
                            mode: 'attack',
                            factionGovt: winnerGovt,
                            homeSystem: winnerFaction === 'auroran'
                                ? CONQUEST_AURORA_SYSTEM
                                : CONQUEST_SOL_SYSTEM,
                            tier: 2,
                            gatheredCredits: 0,
                            lastModeSwitchAt: time.time,
                            upgradePending: false,
                        },
                        spawnPos,
                        new Angle(bearing),
                        new Vector(Math.cos(bearing) * 55, Math.sin(bearing) * 55),
                    );
                    if (patrol) {
                        entities.set(uuid(), patrol);
                    }
                } catch {
                    break;
                }
            }
        }

        // 3. Tick global war tickets, Victory trigger & Auto-Reset loop
        const matchTick = controller.tickMatch(time.time);
        if (shouldSyncPilots && controller.syncTopPilots(time.time)) {
            forceBroadcast = true;
        }
        if (matchTick.victoryTriggered) {
            forceBroadcast = true;
            const winnerLabel = matchTick.victoryTriggered === 'federation'
                ? 'FEDERATION VICTORY'
                : 'AURORAN EMPIRE VICTORY';
            const reason = controller.getState().victoryReason ?? '';
            for (const [playerUuid] of conquestPlayers) {
                entities.get(playerUuid)?.components.set(BoardingNoticeComponent, {
                    text: `${winnerLabel}! ${reason}`,
                });
            }
        } else if (matchTick.matchReset) {
            forceBroadcast = true;
            const matchNum = controller.getState().matchNumber;
            runtime.matchStartedAt = time.time;
            runtime.nextRivalRaidWaveAt = undefined;
            for (const [playerUuid] of conquestPlayers) {
                entities.get(playerUuid)?.components.set(BoardingNoticeComponent, {
                    text: `Galactic Conquest Match #${matchNum} started — contest the Frontier!`,
                });
            }
        }

        // 4. Replicate server-authoritative ConquestWorldStateComponent to clients
        const version = controller.getVersion();
        const prevBroadcast = runtime.lastStateBroadcast;
        const stateEnt = entities.get(CONQUEST_STATE_ENTITY_UUID);
        const broadcastDue = !stateEnt
            || forceBroadcast
            || !prevBroadcast
            || time.time < prevBroadcast.at
            || (
                prevBroadcast.version !== version
                && (time.time - prevBroadcast.at) >= CONQUEST_STATE_BROADCAST_INTERVAL_MS
            );

        if (broadcastDue) {
            const snapshot = controller.toReplicatedSnapshot();
            if (stateEnt) {
                stateEnt.components.set(ConquestWorldStateComponent, snapshot);
            } else {
                const created = new Entity('ConquestMatchState')
                    .addComponent(MultiplayerData, { owner: 'server' })
                    .addComponent(ConquestWorldStateComponent, snapshot);
                entities.set(CONQUEST_STATE_ENTITY_UUID, created);
            }
            runtime.lastStateBroadcast = { at: time.time, version };
        }
    },
});
