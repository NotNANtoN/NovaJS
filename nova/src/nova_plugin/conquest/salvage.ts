import { Entities, GetEntity, UUID } from 'nova_ecs/arg_types';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { DeleteEvent } from 'nova_ecs/events';
import { Optional } from 'nova_ecs/optional';
import { MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { System } from 'nova_ecs/system';
import { v4 as uuid } from 'uuid';
import { enforceOreEntityCap, makeOre, oreChunkTons } from '../asteroid_plugin';
import { BoardingNoticeComponent } from '../boarding_notice';
import { DeathEvent, LastAttackerComponent } from '../death_plugin';
import { EntityBudgetResource, reserveEntity } from '../entity_budget';
import { PlatformResource } from '../platform_plugin';
import { PlayerStateComponent, releaseCargo } from '../player_state';
import { ShipComponent, ShipDataComponent } from '../ship_plugin';
import { CombatAuthorityComponent, noteServerHolds } from '../combat_resources';
import { ServerReconciliationResource } from '../server_reconciliation';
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
import { conquestCargoRarity } from '../conquest_cargo';
import {
    ConquestMatchControllerResource,
    resolveConquestMatchController,
} from '../conquest_match';
import { advanceConquestContracts } from '../conquest_contracts';
import { ConquestPlayersQuery, ConquestRuntimeResource } from './runtime';

/** Fraction of carried non-mission cargo spilled as physical floating ore on death. */
export const CONQUEST_DEATH_CARGO_SPILL_RATIO = 0.6;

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
 * Ore chunks proportional to the ship's hull cost AND spill ~60% of the victim's
 * carried non-mission cargo holds as a cargo piñata, while recording war score,
 * scoreboard stats, and advancing active Kill War Contracts.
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
        GetEntity,
        Optional(MultiplayerData),
        Optional(ServerReconciliationResource),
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
        victimEntity,
        victimMp,
        reconciliation,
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

        // Collect all cargo chunks to spill (~60% of victim's carried non-mission cargo)
        const spillDrops: Array<{
            commodity: string;
            tons: number;
            originPlanetId?: string;
            originSystemId?: string;
        }> = [];
        if (victimPlayer && isConquestMode(victimPlayer) && victimPlayer.holds.length > 0) {
            let playerCargoSpilled = false;
            const snapshotHolds = victimPlayer.holds.map(h => ({ ...h }));
            for (const hold of snapshotHolds) {
                if (hold.isMissionCargo || hold.tons <= 0) {
                    continue;
                }
                const spillTons = Math.min(
                    Math.floor(hold.tons),
                    Math.max(1, Math.round(hold.tons * CONQUEST_DEATH_CARGO_SPILL_RATIO)),
                );
                if (spillTons <= 0) {
                    continue;
                }
                const removed = releaseCargo(
                    victimPlayer,
                    hold.commodity,
                    spillTons,
                    false,
                    hold.originPlanetId ?? null,
                );
                if (removed > 0) {
                    playerCargoSpilled = true;
                    for (const chunkTons of oreChunkTons(removed)) {
                        spillDrops.push({
                            commodity: hold.commodity,
                            tons: chunkTons,
                            originPlanetId: hold.originPlanetId,
                            originSystemId: hold.originSystemId,
                        });
                    }
                }
            }
            if (playerCargoSpilled && victimMp && victimMp.owner !== 'server') {
                const authority = victimEntity.components.get(CombatAuthorityComponent);
                noteServerHolds(victimMp.owner, victimPlayer.holds, reconciliation, authority);
                authority?.project(victimEntity);
            }
        } else if (victimBot?.carriedCargo && victimBot.carriedCargo.length > 0) {
            for (const hold of victimBot.carriedCargo) {
                if (hold.tons <= 0) continue;
                const spillTons = Math.min(
                    Math.floor(hold.tons),
                    Math.max(1, Math.round(hold.tons * CONQUEST_DEATH_CARGO_SPILL_RATIO)),
                );
                if (spillTons > 0) {
                    for (const chunkTons of oreChunkTons(spillTons)) {
                        spillDrops.push({ commodity: hold.commodity, tons: chunkTons });
                    }
                }
            }
            victimBot.carriedCargo = [];
        }

        const totalTons = Math.max(3, Math.min(24, Math.round(cost / 12_000)));
        const salvageChunks = Math.min(3, totalTons);
        const tonsPerChunk = Math.max(1, Math.floor(totalTons / salvageChunks));
        const totalIncoming = salvageChunks + spillDrops.length;
        enforceOreEntityCap(entities, totalIncoming);

        for (let i = 0; i < salvageChunks; i++) {
            const angle = (i / Math.max(1, salvageChunks)) * Math.PI * 2 + (Math.random() - 0.5) * 0.5;
            const speed = 26 + Math.random() * 24;
            const origin = new Position(
                movement.position.x + Math.cos(angle) * 20,
                movement.position.y + Math.sin(angle) * 20,
            );
            const velocity = new Vector(Math.cos(angle) * speed, Math.sin(angle) * speed);
            const salvage = makeOre(
                'nova:140',
                'Salvage Core',
                tonsPerChunk,
                origin,
                velocity,
                time?.time,
                'jackpot',
            );
            if (!reserveEntity(budget, salvage, 'asteroid')) {
                break;
            }
            salvage.components.set(MultiplayerData, { owner: 'server' });
            entities.set(uuid(), salvage);
        }

        for (let i = 0; i < spillDrops.length; i++) {
            const drop = spillDrops[i]!;
            const angle = (i / Math.max(1, spillDrops.length)) * Math.PI * 2 + 0.4 + (Math.random() - 0.5) * 0.4;
            const speed = 34 + Math.random() * 28;
            const origin = new Position(
                movement.position.x + Math.cos(angle) * 26,
                movement.position.y + Math.sin(angle) * 26,
            );
            const velocity = new Vector(Math.cos(angle) * speed, Math.sin(angle) * speed);
            const spilledOre = makeOre(
                'nova:140',
                drop.commodity,
                drop.tons,
                origin,
                velocity,
                time?.time,
                conquestCargoRarity(drop.commodity),
                drop.originPlanetId,
                drop.originSystemId,
            );
            if (!reserveEntity(budget, spilledOre, 'asteroid')) {
                break;
            }
            spilledOre.components.set(MultiplayerData, { owner: 'server' });
            entities.set(uuid(), spilledOre);
        }
    },
});
