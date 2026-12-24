import { Entities, GetEntity, UUID } from 'nova_ecs/arg_types';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { DeleteEvent } from 'nova_ecs/events';
import { Optional } from 'nova_ecs/optional';
import {
    MovementPhysicsComponent,
    MovementStateComponent,
} from 'nova_ecs/plugins/movement_plugin';
import { MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { System } from 'nova_ecs/system';
import { v4 as uuid } from 'uuid';
import {
    enforceOreEntityCap,
    makeOre,
    MAX_ACTIVE_ORE_ENTITIES,
    oreChunkTons,
} from '../asteroid_plugin';
import { BoardingNoticeComponent } from '../boarding_notice';
import { AppliedDamageEvent, DeathEvent, LastAttackerComponent } from '../death_plugin';
import { DestructionStartedComponent } from '../destruction_state';
import { EntityBudgetResource, reserveEntity } from '../entity_budget';
import { HiredEscortComponent } from '../escort_plugin';
import { OwnerComponent, SourceComponent } from '../fire_weapon_plugin';
import { GameDataResource } from '../game_data_resource';
import { ArmorComponent, ShieldComponent } from '../health_plugin';
import { resolveDamageSource } from '../npc_hostility';
import { OutfitsStateComponent } from '../outfit_plugin';
import { PlatformResource } from '../platform_plugin';
import { PlayerStateComponent, PlayerStoreResource, releaseCargo } from '../player_state';
import { ShipComponent, ShipDataComponent } from '../ship_plugin';
import { CombatAuthorityComponent, noteServerHolds } from '../combat_resources';
import { ServerReconciliationResource } from '../server_reconciliation';
import { SystemIdResource } from '../system_id_resource';
import { WeaponsStateComponent } from '../weapons_state';
import { isArenaRealmMode, RealmModeResource } from '../realm';
import {
    CONQUEST_BOT_GRUDGE_ATTACK_TTL_MS,
    CONQUEST_FRIENDLY_FIRE_DAMAGE_FRACTION,
    CONQUEST_FRIENDLY_FIRE_HIT_THRESHOLD,
    CONQUEST_FRIENDLY_FIRE_WINDOW_MS,
    CONQUEST_RECENT_DAMAGE_DECAY_TAU_MS,
    CONQUEST_ROGUE_DURATION_MS,
    ConquestBotComponent,
    ConquestFaction,
    conquestFactionFromGovt,
    estimateHullCombatTier,
    evaluateShipCombatProfile,
    getOrCreateConquestBotBrain,
    isArenaMode,
    isBotRogue,
    isConquestMode,
    isConquestPocketSystem,
    playerConquestFaction,
    upsertBotPilotMemory,
} from '../conquest_config';
import { conquestCargoRarity } from '../conquest_cargo';
import {
    ConquestMatchControllerResource,
    isFfaRuleset,
    resolveConquestMatchController,
} from '../conquest_match';
import { AlienGuardianComponent } from '../mega_system_plugin';
import { advanceConquestContracts } from '../conquest_contracts';
import {
    ConquestPlayersQuery,
    ConquestRuntimeResource,
    resolveShipPilotKey,
    resolveStableArenaPilotId,
    wrappedDelta,
} from './runtime';

/** Fraction of carried non-mission cargo spilled as physical floating ore on death. */
export const CONQUEST_DEATH_CARGO_SPILL_RATIO = 0.6;

export const ConquestBotRuntimeCleanupSystem = new System({
    name: 'ConquestBotRuntimeCleanup',
    events: [DeleteEvent],
    args: [ConquestBotComponent, UUID, ConquestRuntimeResource] as const,
    step(_bot, botUuid, runtime) {
        runtime.lastEnemySeenByBot.delete(botUuid);
        runtime.botHarvestAccumMsByBot.delete(botUuid);
        runtime.shipCombatRatingByUuid.delete(botUuid);
        for (const key of runtime.friendlyFireByPair.keys()) {
            const sep = key.indexOf(':');
            if (key.slice(0, sep) === botUuid || key.slice(sep + 1) === botUuid) {
                runtime.friendlyFireByPair.delete(key);
            }
        }
    },
});

/**
 * Tracks per-bot incoming damage telemetry (`recentDamageAccum`,
 * `recentDamageUpdatedAt`, `lastAttackerUuid`, `lastAttackerRating`,
 * `lastAttackerAt`) on the non-replicated `ConquestBotBrainComponent` on
 * `AppliedDamageEvent` in both Conquest and FFA so bots immediately detect
 * incoming lethal DPS or a stronger attacker and flee with zero WebSocket churn.
 */
export const ConquestBotDamageTelemetrySystem = new System({
    name: 'ConquestBotDamageTelemetry',
    events: [AppliedDamageEvent],
    args: [
        AppliedDamageEvent,
        ConquestBotComponent,
        GetEntity,
        UUID,
        Entities,
        PlatformResource,
        SystemIdResource,
        Optional(GameDataResource),
        Optional(TimeResource),
        Optional(PlayerStoreResource),
    ] as const,
    step(
        { shield: shieldDamage, armor: armorDamage, damager },
        _victimBot,
        victimEntity,
        victimUuid,
        entities,
        platform,
        systemId,
        gameData,
        time,
        playerStore,
    ) {
        if (platform !== 'node' || !isConquestPocketSystem(systemId)) {
            return;
        }
        const totalDamage = Math.max(0, shieldDamage) + Math.max(0, armorDamage);
        if (!(totalDamage > 0)) {
            return;
        }
        const brain = getOrCreateConquestBotBrain(victimEntity);
        const now = time?.time ?? 0;
        const prevUpdatedAt = brain.recentDamageUpdatedAt;
        const tauSec = CONQUEST_RECENT_DAMAGE_DECAY_TAU_MS / 1_000;
        const dtSec = prevUpdatedAt !== undefined && now >= prevUpdatedAt
            ? (now - prevUpdatedAt) / 1_000
            : 10;
        const decayed = (brain.recentDamageAccum ?? 0) * Math.exp(-dtSec / tauSec);
        brain.recentDamageAccum = decayed + totalDamage;
        brain.recentDamageUpdatedAt = now;

        const attribution = resolveDamageSource(damager, entities);
        const attackerUuid = attribution?.attacker;
        if (!attackerUuid || attackerUuid === victimUuid) {
            return;
        }
        const attackerEnt = entities.get(attackerUuid);
        if (!attackerEnt || attackerEnt.components.has(DestructionStartedComponent)) {
            return;
        }
        // Ignore own-fleet blast/friendly splashes (own bay fighters, hired escorts, parent carrier)
        const victimOwner = victimEntity.components.get(OwnerComponent)?.owner
            ?? victimEntity.components.get(HiredEscortComponent)?.ownerUuid
            ?? victimEntity.components.get(SourceComponent);
        const attackerOwner = attackerEnt.components.get(OwnerComponent)?.owner
            ?? attackerEnt.components.get(HiredEscortComponent)?.ownerUuid
            ?? attackerEnt.components.get(SourceComponent);
        if (
            attackerOwner === victimUuid
            || victimOwner === attackerUuid
            || (victimOwner !== undefined && attackerOwner === victimOwner)
        ) {
            return;
        }
        const attackerShip = attackerEnt.components.get(ShipComponent);
        const attackerBot = attackerEnt.components.get(ConquestBotComponent);
        const attackerProfile = evaluateShipCombatProfile({
            shipId: attackerShip?.id,
            botTier: attackerBot?.tier,
            shipData: attackerEnt.components.get(ShipDataComponent),
            shield: attackerEnt.components.get(ShieldComponent),
            armor: attackerEnt.components.get(ArmorComponent),
            weapons: attackerEnt.components.get(WeaponsStateComponent),
            outfits: attackerEnt.components.get(OutfitsStateComponent),
            ownedOutfits: attackerBot?.ownedOutfits,
            movementPhysics: attackerEnt.components.get(MovementPhysicsComponent),
            gameData,
        });
        brain.lastAttackerUuid = attackerUuid;
        brain.lastAttackerRating = attackerProfile.combatRating;
        brain.lastAttackerAt = now;

        const attackerMov = attackerEnt.components.get(MovementStateComponent);
        const victimMov = victimEntity.components.get(MovementStateComponent);
        const pilotKey = resolveShipPilotKey(attackerEnt, attackerUuid, playerStore);
        const cameFromAngle = (attackerMov && victimMov)
            ? Math.atan2(
                wrappedDelta(victimMov.position.x, attackerMov.position.x),
                -wrappedDelta(victimMov.position.y, attackerMov.position.y),
            )
            : 0;
        upsertBotPilotMemory(
            brain,
            pilotKey,
            {
                lastSeenX: attackerMov?.position.x ?? 0,
                lastSeenY: attackerMov?.position.y ?? 0,
                lastSeenAt: now,
                cameFromAngle,
                lastCombatRating: attackerProfile.combatRating,
                grudgeUntil: now + CONQUEST_BOT_GRUDGE_ATTACK_TTL_MS,
                attackedMeAt: now,
            },
            now,
        );
    },
});

/**
 * Tracks friendly-fire damage between Conquest bots of the same faction:
 * - A single stray graze is tolerated (no instant civil war).
 * - Repeated hits (`>= 3` within 10s) OR heavy damage (`> 12%` of victim's max
 *   shield + armor) flags the offending attacker as rogue (`rogueUntil = now + 45s`)
 *   so nearby allied bots immediately retaliate and punish the offender!
 * - An `opportunist` victim that takes > 5% friendly fire may also snap and turn rogue.
 * - Skipped entirely in FFA Arena (every ship is already independent free-for-all).
 */
export const ConquestFriendlyFireSystem = new System({
    name: 'ConquestFriendlyFire',
    events: [AppliedDamageEvent],
    args: [
        AppliedDamageEvent,
        ConquestBotComponent,
        UUID,
        Entities,
        PlatformResource,
        SystemIdResource,
        ConquestRuntimeResource,
        Optional(ShieldComponent),
        Optional(ArmorComponent),
        Optional(TimeResource),
        Optional(RealmModeResource),
        Optional(ConquestMatchControllerResource),
    ] as const,
    step(
        { shield: shieldDamage, armor: armorDamage, damager, fromExplosion },
        victimBot,
        victimUuid,
        entities,
        platform,
        systemId,
        runtime,
        victimShield,
        victimArmor,
        time,
        systemGameMode,
        matchControllerResource,
    ) {
        if (platform !== 'node' || !isConquestPocketSystem(systemId)) {
            return;
        }
        if (fromExplosion) {
            return;
        }
        if (systemGameMode !== undefined && systemGameMode !== 'conquest') {
            return;
        }
        if (isFfaRuleset(matchControllerResource?.getRuleset())) {
            return;
        }
        const totalDamage = shieldDamage + armorDamage;
        if (!(totalDamage > 0)) {
            return;
        }
        const now = time?.time ?? 0;
        // Shooting an already-rogue traitor is justified retaliation, not friendly fire.
        if (isBotRogue(victimBot, now)) {
            return;
        }
        const attribution = resolveDamageSource(damager, entities);
        const attackerUuid = attribution?.attacker;
        if (!attackerUuid || attackerUuid === victimUuid) {
            return;
        }
        const attackerEnt = entities.get(attackerUuid);
        if (!attackerEnt || attackerEnt.components.has(DestructionStartedComponent)) {
            return;
        }
        // Ignore own-fleet blast/friendly splashes (own bay fighters, hired escorts, parent carrier)
        const ffVictimEnt = entities.get(victimUuid);
        const victimOwner = ffVictimEnt?.components.get(OwnerComponent)?.owner
            ?? ffVictimEnt?.components.get(HiredEscortComponent)?.ownerUuid
            ?? ffVictimEnt?.components.get(SourceComponent);
        const attackerOwner = attackerEnt.components.get(OwnerComponent)?.owner
            ?? attackerEnt.components.get(HiredEscortComponent)?.ownerUuid
            ?? attackerEnt.components.get(SourceComponent);
        if (
            attackerOwner === victimUuid
            || victimOwner === attackerUuid
            || (victimOwner !== undefined && attackerOwner === victimOwner)
        ) {
            return;
        }
        const attackerBot = attackerEnt.components.get(ConquestBotComponent);
        if (!attackerBot || attackerBot.factionGovt !== victimBot.factionGovt) {
            return;
        }
        if (isBotRogue(attackerBot, now)) {
            return;
        }

        const key = `${victimUuid}:${attackerUuid}`;
        const prev = runtime.friendlyFireByPair.get(key);
        const acc = prev && now >= prev.lastAt && (now - prev.lastAt) < CONQUEST_FRIENDLY_FIRE_WINDOW_MS
            ? prev
            : { damage: 0, hits: 0, lastAt: now };
        acc.damage += totalDamage;
        acc.hits += 1;
        acc.lastAt = now;
        runtime.friendlyFireByPair.set(key, acc);

        const totalMaxHp = Math.max(1, (victimShield?.max ?? 0) + (victimArmor?.max ?? 0));
        const heavyDamage = acc.damage > totalMaxHp * CONQUEST_FRIENDLY_FIRE_DAMAGE_FRACTION;
        const repeatedDeliberate = acc.hits >= CONQUEST_FRIENDLY_FIRE_HIT_THRESHOLD;

        if (heavyDamage || repeatedDeliberate) {
            attackerBot.rogueUntil = now + CONQUEST_ROGUE_DURATION_MS;
            runtime.friendlyFireByPair.delete(key);
            return;
        }

        if (
            victimBot.personality === 'opportunist'
            && acc.damage > totalMaxHp * 0.05
        ) {
            victimBot.rogueUntil = now + CONQUEST_ROGUE_DURATION_MS;
            runtime.friendlyFireByPair.delete(key);
        }
    },
});

/**
 * When any ship is destroyed in an Arena pocket system (Conquest or FFA), drop
 * floating Salvage Ore chunks proportional to the ship's hull cost AND spill
 * ~60% of the victim's carried non-mission cargo holds as a cargo piñata, while
 * recording kills/bounties (and War Score/Contracts in Conquest), and scheduling
 * persistent roster bot respawns.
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
        Optional(PlayerStoreResource),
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
        playerStore,
    ) {
        if (platform !== 'node' || !isConquestPocketSystem(systemId)) {
            return;
        }
        if (victimEntity.components.has(AlienGuardianComponent)) {
            return;
        }
        if (systemGameMode !== undefined && !isArenaRealmMode(systemGameMode)) {
            return;
        }
        const isArenaRealm = isArenaRealmMode(systemGameMode);
        const hasArenaPlayer = players.some(([, state]) => isArenaMode(state));
        if (!isArenaRealm && !hasArenaPlayer) {
            return;
        }
        const cost = shipData?.cost ?? 30_000;
        const bounty = Math.max(4_500, Math.round(cost * 0.35));
        const victimTier = estimateHullCombatTier(shipComp?.id, victimBot?.tier);
        const now = time?.time ?? 0;
        const matchController = resolveConquestMatchController(matchControllerResource);
        const isFfa = isFfaRuleset(matchController.getRuleset())
            || systemGameMode === 'ffa'
            || systemGameMode === 'ffa_mega';
        const victimWasRogue = !isFfa && isBotRogue(victimBot, now);
        const victimFaction: ConquestFaction | undefined = victimBot
            ? conquestFactionFromGovt(victimBot.factionGovt)
            : (victimPlayer && isConquestMode(victimPlayer)
                ? conquestFactionFromGovt(playerConquestFaction(victimPlayer, shipComp?.id))
                : undefined);

        if (victimBot?.botId) {
            matchController.markBotDied(victimBot.botId, now);
        }

        // Award direct Combat Kill Bounty, leaderboard credit & (in Conquest) War Score / Contracts
        if (lastAttackerUuid) {
            const killerEnt = entities.get(lastAttackerUuid);
            const killerPlayer = killerEnt?.components.get(PlayerStateComponent);
            const killerBot = killerEnt?.components.get(ConquestBotComponent);
            const killerShipId = killerEnt?.components.get(ShipComponent)?.id;

            if (killerEnt && killerPlayer && isArenaMode(killerPlayer)) {
                const killerFaction: ConquestFaction = isConquestMode(killerPlayer)
                    ? conquestFactionFromGovt(playerConquestFaction(killerPlayer, killerShipId))
                    : 'federation';
                const isFriendlyFire = isFfa
                    ? false
                    : (!victimWasRogue
                        && victimFaction !== undefined
                        && victimFaction === killerFaction);

                const victimLabel = victimBot?.callsign
                    ? `${victimBot.callsign} (${shipData?.name ?? 'Warship'})`
                    : (victimPlayer?.pilotName
                        ? `CMDR ${victimPlayer.pilotName} (${shipData?.name ?? 'Warship'})`
                        : (shipData?.name ?? 'Enemy Ship'));

                if (!isFriendlyFire) {
                    killerPlayer.credits = Math.max(0, (killerPlayer.credits ?? 0) + bounty);
                    killerPlayer.kills = (killerPlayer.kills ?? 0) + 1;

                    const killerPilotId = resolveStableArenaPilotId(
                        killerEnt.components.get(MultiplayerData)?.owner,
                        lastAttackerUuid,
                        playerStore,
                    );
                    const warPoints = matchController.recordKill({
                        killerId: killerPilotId,
                        killerName: killerPlayer.pilotName || 'Captain',
                        killerFaction,
                        killerTier: estimateHullCombatTier(killerShipId),
                        systemId,
                        isBot: false,
                        victimTier,
                        bounty,
                        now,
                    });
                    let contractNotice = '';
                    if (!isFfa && isConquestMode(killerPlayer)) {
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
                        if (completed.length > 0) {
                            contractNotice = ` • ${completed[0]!.title} (+${completed[0]!.creditReward.toLocaleString()} cr)`;
                        }
                    }

                    const authority = killerEnt.components.get(CombatAuthorityComponent);
                    if (authority && !authority.retired) {
                        authority.state.credits = killerPlayer.credits;
                        authority.commit();
                        authority.project(killerEnt);
                    }
                    const warScoreTag = warPoints > 0 ? ` • +${warPoints} War Score` : '';
                    killerEnt.components.set(BoardingNoticeComponent, {
                        text: `Destroyed ${victimLabel} — +${bounty.toLocaleString()} cr bounty${warScoreTag}${contractNotice}`,
                    });
                } else {
                    killerEnt.components.set(BoardingNoticeComponent, {
                        text: `Friendly fire: destroyed allied ${victimLabel} (no bounty awarded)`,
                    });
                }
            } else if (killerBot) {
                const killerFaction = conquestFactionFromGovt(killerBot.factionGovt);
                if (isFfa || victimWasRogue || victimFaction === undefined || victimFaction !== killerFaction) {
                    killerBot.gatheredCredits += bounty;
                    matchController.recordKill({
                        killerId: killerBot.botId ?? lastAttackerUuid,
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
        if (victimPlayer && isArenaMode(victimPlayer) && victimPlayer.holds.length > 0) {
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
                        spillDrops.push({
                            commodity: hold.commodity,
                            tons: chunkTons,
                            originPlanetId: hold.originPlanetId,
                            originSystemId: hold.originSystemId,
                        });
                    }
                }
            }
            victimBot.carriedCargo = [];
        }

        const totalTons = Math.max(3, Math.min(24, Math.round(cost / 12_000)));
        const salvageChunks = Math.min(3, totalTons);
        const tonsPerChunk = Math.max(1, Math.floor(totalTons / salvageChunks));
        const totalIncoming = salvageChunks + spillDrops.length;
        enforceOreEntityCap(entities, totalIncoming, MAX_ACTIVE_ORE_ENTITIES, budget);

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
