import { Entities, UUID } from 'nova_ecs/arg_types';
import { Position } from 'nova_ecs/datatypes/position';
import { DeleteEvent } from 'nova_ecs/events';
import { Optional } from 'nova_ecs/optional';
import { MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { System } from 'nova_ecs/system';
import { v4 as uuid } from 'uuid';
import { enforceOreEntityCap, makeOre } from '../asteroid_plugin';
import { BoardingNoticeComponent } from '../boarding_notice';
import { DeathEvent, LastAttackerComponent } from '../death_plugin';
import { EntityBudgetResource, reserveEntity } from '../entity_budget';
import { PlatformResource } from '../platform_plugin';
import { PlayerStateComponent } from '../player_state';
import { ShipComponent, ShipDataComponent } from '../ship_plugin';
import { CombatAuthorityComponent } from '../combat_resources';
import { SystemIdResource } from '../system_id_resource';
import { RealmModeResource } from '../realm';
import {
    ConquestBotComponent,
    ConquestFaction,
    conquestFactionFromGovt,
    estimateHullCombatTier,
    isConquestMode,
    isConquestPocketSystem,
    playerConquestFaction,
} from '../conquest_config';
import {
    ConquestMatchControllerResource,
    resolveConquestMatchController,
} from '../conquest_match';
import { advanceConquestContracts } from '../conquest_contracts';
import { ConquestPlayersQuery, ConquestRuntimeResource } from './runtime';

export const ConquestBotRuntimeCleanupSystem = new System({
    name: 'ConquestBotRuntimeCleanup',
    events: [DeleteEvent],
    args: [ConquestBotComponent, UUID, ConquestRuntimeResource] as const,
    step(_bot, botUuid, runtime) {
        runtime.lastEnemySeenByBot.delete(botUuid);
        runtime.miningCreditAccumByBot.delete(botUuid);
    },
});

/**
 * When any ship is destroyed in a Conquest pocket system, drop floating Salvage
 * Ore chunks proportional to the ship's hull cost so kills reward nearby
 * fighters directly via their auto-collector, record war score & scoreboard
 * stats, and advance active Kill War Contracts!
 */
export const ConquestSalvageDropSystem = new System({
    name: 'ConquestSalvageDrop',
    events: [DeathEvent],
    args: [
        ShipComponent,
        Optional(ShipDataComponent),
        Optional(ConquestBotComponent),
        Optional(PlayerStateComponent),
        Optional(LastAttackerComponent),
        MovementStateComponent,
        Entities,
        PlatformResource,
        SystemIdResource,
        EntityBudgetResource,
        ConquestPlayersQuery,
        Optional(TimeResource),
        Optional(RealmModeResource),
        Optional(ConquestMatchControllerResource),
    ] as const,
    step(
        shipComp,
        shipData,
        victimBot,
        victimPlayer,
        lastAttackerUuid,
        movement,
        entities,
        platform,
        systemId,
        budget,
        players,
        time,
        systemGameMode,
        matchControllerResource,
    ) {
        if (platform !== 'node' || !isConquestPocketSystem(systemId)) {
            return;
        }
        if (systemGameMode !== undefined && systemGameMode !== 'conquest') {
            return;
        }
        const hasConquestPlayer = players.some(([, state]) => isConquestMode(state));
        if (!hasConquestPlayer) {
            return;
        }
        const cost = shipData?.cost ?? 30_000;
        const bounty = Math.max(4_500, Math.round(cost * 0.35));
        const victimTier = estimateHullCombatTier(shipComp?.id, victimBot?.tier);
        const victimFaction: ConquestFaction | undefined = victimBot
            ? conquestFactionFromGovt(victimBot.factionGovt)
            : (victimPlayer && isConquestMode(victimPlayer)
                ? conquestFactionFromGovt(playerConquestFaction(victimPlayer, shipComp?.id))
                : undefined);
        const now = time?.time ?? 0;
        const matchController = resolveConquestMatchController(matchControllerResource);

        // Award direct Combat Kill Bounty, War Score & Contract progress to the killer
        if (lastAttackerUuid) {
            const killerEnt = entities.get(lastAttackerUuid);
            const killerPlayer = killerEnt?.components.get(PlayerStateComponent);
            const killerBot = killerEnt?.components.get(ConquestBotComponent);
            const killerShipId = killerEnt?.components.get(ShipComponent)?.id;

            if (killerEnt && killerPlayer && isConquestMode(killerPlayer)) {
                const killerFaction = conquestFactionFromGovt(
                    playerConquestFaction(killerPlayer, killerShipId),
                );
                const isFriendlyFire = victimFaction !== undefined && victimFaction === killerFaction;

                const victimLabel = victimBot?.callsign
                    ? `${victimBot.callsign} (${shipData?.name ?? 'Warship'})`
                    : (victimPlayer?.pilotName
                        ? `CMDR ${victimPlayer.pilotName} (${shipData?.name ?? 'Warship'})`
                        : (shipData?.name ?? 'Enemy Ship'));

                if (!isFriendlyFire) {
                    killerPlayer.credits = Math.max(0, (killerPlayer.credits ?? 0) + bounty);
                    killerPlayer.kills = (killerPlayer.kills ?? 0) + 1;

                    const warPoints = matchController.recordKill({
                        killerId: lastAttackerUuid,
                        killerName: killerPlayer.pilotName || 'Captain',
                        killerFaction,
                        killerTier: estimateHullCombatTier(killerShipId),
                        systemId,
                        isBot: false,
                        victimTier,
                        bounty,
                        now,
                    });
                    const enemyFaction: ConquestFaction = victimFaction
                        ?? (killerFaction === 'federation' ? 'auroran' : 'federation');
                    const completed = advanceConquestContracts(
                        killerPlayer,
                        { kind: 'kill', victimTier, victimFaction: enemyFaction },
                        true,
                    );
                    for (const c of completed) {
                        matchController.addWarScore(c.faction, c.warScoreReward, now);
                    }
                    const contractNotice = completed.length > 0
                        ? ` • 🏆 ${completed[0]!.title} (+${completed[0]!.creditReward.toLocaleString()} cr)`
                        : '';

                    const authority = killerEnt.components.get(CombatAuthorityComponent);
                    if (authority && !authority.retired) {
                        authority.state.credits = killerPlayer.credits;
                        authority.commit();
                        authority.project(killerEnt);
                    }
                    const warScoreTag = warPoints > 0 ? ` • +${warPoints} War Score` : '';
                    killerEnt.components.set(BoardingNoticeComponent, {
                        text: `💥 Destroyed ${victimLabel} — +${bounty.toLocaleString()} cr bounty${warScoreTag}${contractNotice}`,
                    });
                } else {
                    killerEnt.components.set(BoardingNoticeComponent, {
                        text: `⚠️ Friendly fire: destroyed allied ${victimLabel} (no bounty awarded)`,
                    });
                }
            } else if (killerBot) {
                const killerFaction = conquestFactionFromGovt(killerBot.factionGovt);
                if (victimFaction === undefined || victimFaction !== killerFaction) {
                    killerBot.gatheredCredits += bounty;
                    matchController.recordKill({
                        killerId: lastAttackerUuid,
                        killerName: killerBot.callsign,
                        killerFaction,
                        killerTier: estimateHullCombatTier(killerShipId, killerBot.tier),
                        systemId,
                        isBot: true,
                        victimTier,
                        bounty,
                        now,
                    });
                }
            }
        }

        const totalTons = Math.max(3, Math.min(24, Math.round(cost / 12_000)));
        const chunks = Math.min(3, totalTons);
        const tonsPerChunk = Math.max(1, Math.floor(totalTons / chunks));
        enforceOreEntityCap(entities, chunks);
        for (let i = 0; i < chunks; i++) {
            const origin = new Position(
                movement.position.x + (Math.random() - 0.5) * 30,
                movement.position.y + (Math.random() - 0.5) * 30,
            );
            const salvage = makeOre('nova:140', 'Salvage Core', tonsPerChunk, origin, undefined, time?.time);
            if (!reserveEntity(budget, salvage, 'asteroid')) {
                break;
            }
            salvage.components.set(MultiplayerData, { owner: 'server' });
            entities.set(uuid(), salvage);
        }
    },
});
