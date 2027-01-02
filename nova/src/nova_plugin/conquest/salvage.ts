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
import { clampVectorMagnitude } from '../asteroid_physics';
import { BoardingNoticeComponent } from '../boarding_notice';
import { AppliedDamageEvent, DeathEvent, LastAttackerComponent } from '../death_plugin';
import { DestructionStartedComponent } from '../destruction_state';
import { EntityBudgetResource, reserveEntity } from '../entity_budget';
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
import { areSameFleet, resolveFleetRootUuid } from '../fleet_lineage';
import { sameResourceId } from '../../common/resource_id';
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

/** Minimum direct combat kill bounty (Shuttle floor). */
const CONQUEST_MIN_KILL_BOUNTY = 4_500;
/** Fraction of effective hull valuation paid as direct kill bounty. */
const CONQUEST_KILL_BOUNTY_RATE = 0.35;

/**
 * Retail ships whose `cost` is `0` or `1` (e.g. Vell-os psychic projections,
 * Wraiths/Hyperioids) still represent high-tier combat hulls in Arena modes.
 * Any retail hull priced above this threshold uses its exact `shipData.cost`.
 */
const MIN_PRICED_RETAIL_HULL_COST = 1_000;

/**
 * Tier-indexed fallback hull valuation for unpriced/special hulls (`cost <= 1000`
 * or missing `ShipData`), calibrated against equivalent retail warship prices.
 */
const TIER_FALLBACK_HULL_VALUATION: readonly number[] = [
    10_000,     // Tier 0: Shuttle
    25_000,     // Tier 1: Heavy Shuttle / Scout / Terrapin
    80_000,     // Tier 2: Viper / Argosy / Sprite
    300_000,    // Tier 3: Lightning / Enterprise / Manta
    600_000,    // Tier 4: Starbridge / Valkyrie / Patrol Boat / Vell-os Dart
    1_200_000,  // Tier 5: IDA Frigate / Aurora Cruiser / Striker
    2_000_000,  // Tier 6: Fed Destroyer / Rebel Destroyer / Vell-os Arrow
    5_000_000,  // Tier 7: Carriers / Scarab / Vell-os Javelin
    10_000_000, // Tier 8+: Raven / Thunderforge / Guardians
];

/**
 * Computes the effective Arena hull credit valuation for kill bounties and
 * wreckage salvage drops:
 * - Uses retail `shipData.cost` whenever it is a real hull price (`> 1,000 cr`).
 * - Maps 0-cost Vell-os psychic hulls (`nova:173` Dart, `nova:174` Arrow,
 *   `nova:175`/`nova:383` Javelin) and 1-credit exotic hulls (Wraith/Hyperioid)
 *   to their calibrated combat-tier hull valuation instead of the Shuttle floor.
 */
export function computeArenaHullValuation(
    shipId: string | undefined,
    shipData: { readonly cost?: number } | undefined,
    victimTier?: number,
): number {
    const rawCost = shipData?.cost;
    if (typeof rawCost === 'number' && Number.isFinite(rawCost) && rawCost > MIN_PRICED_RETAIL_HULL_COST) {
        return rawCost;
    }
    if (shipId) {
        if (sameResourceId(shipId, 'nova:175') || sameResourceId(shipId, 'nova:383')) {
            return 5_000_000;
        }
        if (sameResourceId(shipId, 'nova:174')) {
            return 2_000_000;
        }
        if (sameResourceId(shipId, 'nova:173')) {
            return 600_000;
        }
    }
    const effectiveTier = Math.max(
        0,
        Math.min(
            TIER_FALLBACK_HULL_VALUATION.length - 1,
            Math.round(estimateHullCombatTier(shipId, victimTier)),
        ),
    );
    if (effectiveTier === 0 && rawCost === undefined) {
        return 30_000;
    }
    return TIER_FALLBACK_HULL_VALUATION[effectiveTier] ?? 30_000;
}

/**
 * Computes the direct credit bounty awarded for destroying a ship in Arena modes.
 */
export function computeArenaKillBounty(
    shipId: string | undefined,
    shipData: { readonly cost?: number } | undefined,
    victimTier?: number,
): number {
    const valuation = computeArenaHullValuation(shipId, shipData, victimTier);
    return Math.max(CONQUEST_MIN_KILL_BOUNTY, Math.round(valuation * CONQUEST_KILL_BOUNTY_RATE));
}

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
        Optional(ConquestRuntimeResource),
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
        runtime,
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
        // Ignore own-fleet blast/friendly splashes across full lineage (bay fighters, hired escorts, carrier, flagship).
        if (areSameFleet(victimUuid, attackerUuid, entities)) {
            return;
        }
        let attackerRating = runtime?.shipCombatRatingByUuid.get(attackerUuid);
        if (attackerRating === undefined) {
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
            attackerRating = attackerProfile.combatRating;
            runtime?.shipCombatRatingByUuid.set(attackerUuid, attackerRating);
        }
        brain.lastAttackerUuid = attackerUuid;
        brain.lastAttackerRating = attackerRating;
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
                lastCombatRating: attackerRating,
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
        // Ignore own-fleet blast/friendly splashes across full lineage (bay fighters, hired escorts, carrier, flagship).
        if (areSameFleet(victimUuid, attackerUuid, entities)) {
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
        UUID,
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
        victimUuid,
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
        const victimTier = estimateHullCombatTier(shipComp?.id, victimBot?.tier);
        const cost = computeArenaHullValuation(shipComp?.id, shipData, victimTier);
        const bounty = computeArenaKillBounty(shipComp?.id, shipData, victimTier);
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
        const resolvedAttackerUuid = lastAttackerUuid
            ? resolveFleetRootUuid(lastAttackerUuid, entities)
            : undefined;
        if (
            resolvedAttackerUuid
            && resolvedAttackerUuid !== victimUuid
            && !areSameFleet(resolvedAttackerUuid, victimUuid, entities)
        ) {
            const killerEnt = entities.get(resolvedAttackerUuid);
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
                    const killerAuthForKill = killerEnt.components.get(CombatAuthorityComponent);
                    if (killerAuthForKill && !killerAuthForKill.retired) {
                        killerAuthForKill.state.kills = killerPlayer.kills;
                    }

                    const killerPilotId = resolveStableArenaPilotId(
                        killerEnt.components.get(MultiplayerData)?.owner,
                        resolvedAttackerUuid,
                        playerStore,
                    );
                    const warPoints = matchController.recordKill({
                        killerId: killerPilotId,
                        killerName: killerPlayer.pilotName || 'Captain',
                        killerFaction,
                        killerTier: estimateHullCombatTier(killerShipId),
                        killerShipId,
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
                        killerId: killerBot.botId ?? resolvedAttackerUuid,
                        killerName: killerBot.callsign,
                        killerFaction,
                        killerTier: estimateHullCombatTier(killerShipId, killerBot.tier),
                        killerShipId: killerShipId ?? killerBot.shipId,
                        systemId,
                        isBot: true,
                        victimTier,
                        bounty,
                        now,
                    });
                }
            } else {
                // In-flight missile/torpedo landed right after a roster bot docked:
                // credit the docked roster bot instead of dropping the kill & bounty.
                const dockedRosterBot = matchController.findRosterBotByEntityUuid(resolvedAttackerUuid);
                if (
                    dockedRosterBot
                    && dockedRosterBot.alive
                    && (isFfa
                        || victimWasRogue
                        || victimFaction === undefined
                        || victimFaction !== dockedRosterBot.faction)
                ) {
                    dockedRosterBot.gatheredCredits += bounty;
                    if (dockedRosterBot.docked) {
                        dockedRosterBot.docked.botState.gatheredCredits += bounty;
                    }
                    matchController.recordKill({
                        killerId: dockedRosterBot.botId,
                        killerName: dockedRosterBot.callsign,
                        killerFaction: dockedRosterBot.faction,
                        killerTier: estimateHullCombatTier(dockedRosterBot.shipId, dockedRosterBot.tier),
                        killerShipId: dockedRosterBot.shipId,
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

        const [inhX, inhY] = clampVectorMagnitude(
            movement.velocity.x * 0.4,
            movement.velocity.y * 0.4,
            45,
        );

        for (let i = 0; i < salvageChunks; i++) {
            const angle = (i / Math.max(1, salvageChunks)) * Math.PI * 2 + (Math.random() - 0.5) * 0.5;
            const speed = 14 + Math.random() * 14;
            const origin = new Position(
                movement.position.x + Math.cos(angle) * 14,
                movement.position.y + Math.sin(angle) * 14,
            );
            const velocity = new Vector(
                inhX + Math.cos(angle) * speed,
                inhY + Math.sin(angle) * speed,
            );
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
            const speed = 14 + Math.random() * 14;
            const origin = new Position(
                movement.position.x + Math.cos(angle) * 18,
                movement.position.y + Math.sin(angle) * 18,
            );
            const velocity = new Vector(
                inhX + Math.cos(angle) * speed,
                inhY + Math.sin(angle) * speed,
            );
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
