import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Entity } from 'nova_ecs/entity';
import { EntityMap } from 'nova_ecs/entity_map';
import {
    MovementPhysicsComponent,
    MovementStateComponent,
} from 'nova_ecs/plugins/movement_plugin';
import { MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { Time } from 'nova_ecs/plugins/time_plugin';
import { GameDataInterface } from 'novadatainterface/GameDataInterface';
import { OutfitData } from 'novadatainterface/OutfitData';
import { ShipData } from 'novadatainterface/ShipData';
import { v4 as uuid } from 'uuid';
import { BoardingNoticeComponent } from '../boarding_notice';
import { DefaultMap } from '../../common/DefaultMap';
import { EntityBudget, reserveEntity } from '../entity_budget';
import { ArmorComponent, IonizationComponent, ShieldComponent } from '../health_plugin';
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
import {
    applyOutfitPhysics,
    OutfitsState,
    OutfitsStateComponent,
} from '../outfit_plugin';
import {
    getShipMovementPhysics,
    rebuildShipOutfitComponents,
    ShipComponent,
    ShipDataComponent,
    ShipPhysicsComponent,
} from '../ship_plugin';
import { Stat } from '../stat';
import { WeaponsComponent } from '../fire_weapon_plugin';
import { WeaponsStateComponent, WeaponState } from '../weapons_state';
import {
    AURORAN_GOVT,
    AURORAN_UPGRADE_TIERS,
    CONQUEST_AURORA_SYSTEM,
    CONQUEST_PLANET_DANGER_RADIUS,
    CONQUEST_SOL_SYSTEM,
    CONQUEST_SYSTEM_LABELS,
    CONQUEST_SYSTEM_POSITIONS,
    ConquestBotArchetype,
    ConquestBotComponent,
    ConquestBotState,
    ConquestBotTransferQueue,
    ConquestSectorOwner,
    conquestLinksFor,
    drainConquestBotTransfers,
    enqueueConquestBotTransfer,
    evaluateShipCombatProfile,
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
    ConquestSystemPlanet,
    ConquestTelemetryHook,
    wrappedDelta,
} from './runtime';

export function resolveBotShipData(
    gameData: GameDataInterface,
    factionGovt: number,
    tier: number,
    archetype?: ConquestBotArchetype,
): ShipData | undefined {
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

/**
 * Synchronously applies hull data + persisted Conquest `ownedOutfits` onto a
 * bot entity, rebuilding `ShipPhysicsComponent`, `MovementPhysicsComponent`,
 * `OutfitsStateComponent`, `WeaponsStateComponent`, `ShieldComponent`,
 * `ArmorComponent`, and `IonizationComponent` immediately with zero
 * stale-weapon window on spawn, hull upgrade, or planet undock.
 */
export function applyConquestBotHullAndOutfitsSync(
    entity: Entity,
    shipData: ShipData,
    ownedOutfits: Readonly<Record<string, number>> | undefined,
    gameData: GameDataInterface,
    options?: {
        name?: string;
        setShipComponent?: boolean;
        shieldRatio?: number;
        armorRatio?: number;
        restoreHealth?: boolean;
    },
): void {
    if (options?.name !== undefined) {
        entity.name = options.name;
    }
    if (options?.setShipComponent) {
        entity.components.set(ShipComponent, { id: shipData.id });
    }

    const mergedOutfits: OutfitsState = new Map();
    for (const [id, count] of Object.entries(shipData.outfits ?? {})) {
        if (count > 0) {
            mergedOutfits.set(id, { count });
        }
    }
    if (ownedOutfits) {
        for (const [id, count] of Object.entries(ownedOutfits)) {
            if (count > 0) {
                const prev = mergedOutfits.get(id)?.count ?? 0;
                mergedOutfits.set(id, { count: prev + count });
            }
        }
    }

    const cachedOutfitPairs: Array<readonly [OutfitData, number]> = [];
    const weaponsState = new DefaultMap<string, WeaponState>(() => ({
        count: 0,
        firing: false,
    }));
    let hasUncachedOutfit = false;

    for (const [id, { count }] of mergedOutfits) {
        const outfitData = gameData.data.Outfit.getCached?.(id);
        if (!outfitData) {
            hasUncachedOutfit = true;
            continue;
        }
        cachedOutfitPairs.push([outfitData, count] as const);
        if (outfitData.weapons) {
            for (const [weaponId, wCount] of Object.entries(outfitData.weapons)) {
                weaponsState.get(weaponId).count += wCount * count;
                if (!gameData.data.Weapon.getCached?.(weaponId)) {
                    void gameData.data.Weapon.get?.(weaponId)?.catch(() => {});
                }
            }
        }
    }

    const effectivePhysics = cachedOutfitPairs.length > 0
        ? applyOutfitPhysics(shipData.physics, cachedOutfitPairs)
        : { ...shipData.physics };

    entity.components
        .set(ShipDataComponent, shipData)
        .set(ShipPhysicsComponent, effectivePhysics)
        .set(MovementPhysicsComponent, getShipMovementPhysics(effectivePhysics, false))
        .set(OutfitsStateComponent, mergedOutfits);

    if (weaponsState.size > 0 || !hasUncachedOutfit) {
        entity.components.set(WeaponsStateComponent, weaponsState);
        const weaponsLocal = entity.components.get(WeaponsComponent);
        if (weaponsLocal) {
            for (const wId of [...weaponsLocal.keys()]) {
                if (!weaponsState.has(wId)) {
                    weaponsLocal.delete(wId);
                }
            }
        }
    }

    const existingShield = entity.components.get(ShieldComponent);
    const existingArmor = entity.components.get(ArmorComponent);
    const existingIon = entity.components.get(IonizationComponent);

    const targetShieldRatio = options?.shieldRatio !== undefined
        ? Math.max(0.05, Math.min(1, options.shieldRatio))
        : (options?.restoreHealth || !existingShield
            ? 1
            : (existingShield.max > 0 ? existingShield.current / existingShield.max : 1));
    const targetArmorRatio = options?.armorRatio !== undefined
        ? Math.max(0.05, Math.min(1, options.armorRatio))
        : (options?.restoreHealth || !existingArmor
            ? 1
            : (existingArmor.max > 0 ? existingArmor.current / existingArmor.max : 1));

    const nextShieldCurrent = Math.round(effectivePhysics.shield * targetShieldRatio * 100) / 100;
    const nextArmorCurrent = Math.round(effectivePhysics.armor * targetArmorRatio * 100) / 100;

    if (existingShield) {
        existingShield.max = effectivePhysics.shield;
        existingShield.current = Math.min(effectivePhysics.shield, nextShieldCurrent);
        existingShield.recharge = effectivePhysics.shieldRecharge;
    } else if (options?.restoreHealth || options?.shieldRatio !== undefined || cachedOutfitPairs.length > 0) {
        entity.components.set(ShieldComponent, new Stat({
            current: nextShieldCurrent,
            max: effectivePhysics.shield,
            min: 0,
            recharge: effectivePhysics.shieldRecharge,
        }));
    }

    if (existingArmor) {
        existingArmor.max = effectivePhysics.armor;
        existingArmor.current = Math.min(effectivePhysics.armor, nextArmorCurrent);
        existingArmor.recharge = effectivePhysics.armorRecharge;
    } else if (options?.restoreHealth || options?.armorRatio !== undefined || cachedOutfitPairs.length > 0) {
        entity.components.set(ArmorComponent, new Stat({
            current: nextArmorCurrent,
            max: effectivePhysics.armor,
            min: 0,
            recharge: effectivePhysics.armorRecharge,
        }));
    }

    if (existingIon) {
        existingIon.max = effectivePhysics.ionization;
        existingIon.current = Math.min(effectivePhysics.ionization, existingIon.current);
        existingIon.recharge = -effectivePhysics.deionize;
    }

    if (hasUncachedOutfit) {
        void rebuildShipOutfitComponents(entity, mergedOutfits, gameData).catch(() => {});
    }
}

export function spawnConquestBotEntity(
    gameData: GameDataInterface,
    budget: EntityBudget,
    botState: ConquestBotState,
    position: Position,
    rotation = new Angle(Math.random() * 2 * Math.PI),
    velocity = new Vector(0, 0),
    arrivingFrom?: { from: string; to: string; now: number },
    healthRatios?: { shieldRatio?: number; armorRatio?: number },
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
    applyConquestBotHullAndOutfitsSync(bot, shipData, botState.ownedOutfits, gameData, {
        name: `${botState.callsign} (${shipData.name})`,
        restoreHealth: !healthRatios,
        shieldRatio: healthRatios?.shieldRatio,
        armorRatio: healthRatios?.armorRatio,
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

function chooseSafeLaunchBearing(
    planetX: number,
    planetY: number,
    ships: ConquestShipsRows,
    factionGovt: number,
    isFfa: boolean,
    gameData: GameDataInterface,
): { bearing: number; maxHostileRatingNearPlanet: number } {
    let threatSumX = 0;
    let threatSumY = 0;
    let maxHostileRatingNearPlanet = 0;
    const radiusSq = CONQUEST_PLANET_DANGER_RADIUS * CONQUEST_PLANET_DANGER_RADIUS;

    for (let i = 0; i < ships.length; i++) {
        const row = ships[i]!;
        if (row[6] || row[10] || row[11]) continue; // disabled/dying
        const otherBot = row[7];
        const otherGovt = otherBot?.factionGovt ?? row[4]?.id;
        const isHostile = isFfa
            || (otherGovt !== undefined && otherGovt !== factionGovt);
        if (!isHostile) continue;
        const mov = row[1];
        const dx = wrappedDelta(planetX, mov.position.x);
        const dy = wrappedDelta(planetY, mov.position.y);
        const dSq = dx * dx + dy * dy;
        if (dSq > radiusSq) continue;
        const profile = evaluateShipCombatProfile({
            shipId: row[2]?.id,
            botTier: otherBot?.tier,
            shipData: row[16],
            shield: row[14],
            armor: row[15],
            weapons: row[17],
            outfits: row[18],
            ownedOutfits: otherBot?.ownedOutfits,
            movementPhysics: row[19],
            gameData,
        });
        if (profile.combatRating > maxHostileRatingNearPlanet) {
            maxHostileRatingNearPlanet = profile.combatRating;
        }
        const dist = Math.max(1, Math.sqrt(dSq));
        const weight = profile.combatRating / dist;
        threatSumX += (dx / dist) * weight;
        threatSumY += (dy / dist) * weight;
    }

    if (threatSumX * threatSumX + threatSumY * threatSumY > 1e-6) {
        // Launch directly opposite the weighted hostile direction!
        return {
            bearing: Math.atan2(-threatSumX, threatSumY),
            maxHostileRatingNearPlanet,
        };
    }
    return {
        bearing: Math.random() * 2 * Math.PI,
        maxHostileRatingNearPlanet,
    };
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
    systemPlanets: ConquestSystemPlanet[];
    telemetry?: ConquestTelemetryHook;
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
        telemetry,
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
        runtime.botHarvestAccumMsByBot.clear();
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
            usedCallsigns.add(bots[i]![1].callsign);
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
                const archetype = transfer.botState.archetype ?? pickConquestArchetype(callsign);
                const personality = transfer.botState.personality
                    ?? pickConquestPersonality(transfer.botState.botId ?? callsign, archetype);
                // Preserve the bot's intended arrival mode across hyperspace!
                const preservedMode = transfer.botState.mode === 'jump_escape'
                    ? 'gather'
                    : transfer.botState.mode;
                const state: ConquestBotState = {
                    ...transfer.botState,
                    callsign,
                    archetype,
                    personality,
                    mode: preservedMode,
                    lastModeSwitchAt: time.time,
                };
                delete state.jumpDestination;
                delete state.jumpArrivalMode;
                delete state.jumpRetryAfter;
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
                        state.ownedOutfits,
                    );
                    telemetry?.onJumpArrived?.(
                        transfer.from,
                        systemId,
                        state.botId ?? entityId,
                        state.mode,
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

    // 2. Advance gradual landed repairs (LANDED_REPAIR_RATE_PER_SEC = 0.25/s)
    // and relaunch docked roster bots once dwell & repair complete!
    const dtSeconds = time.delta_s > 0 ? Math.min(1, time.delta_s) : 0.016;
    const readyToUndock = matchController.stepDockedBotRepairs(systemId, dtSeconds, time.time);
    for (let i = 0; i < readyToUndock.length; i++) {
        const rosterBot = readyToUndock[i]!;
        const docked = rosterBot.docked;
        if (!docked) continue;

        const { bearing, maxHostileRatingNearPlanet } = chooseSafeLaunchBearing(
            docked.planetPos[0],
            docked.planetPos[1],
            ships,
            rosterBot.factionGovt,
            isFfa,
            gameData,
        );
        const launchOffset = Math.max(24, docked.planetRadius * 0.45);
        const launchPos = new Position(
            docked.planetPos[0] + Math.sin(bearing) * launchOffset,
            docked.planetPos[1] - Math.cos(bearing) * launchOffset,
        );
        const launchRotation = new Angle(bearing);
        const launchVelocity = new Vector(
            Math.sin(bearing) * 65,
            -Math.cos(bearing) * 65,
        );

        const nextShipData = resolveBotShipData(
            gameData,
            rosterBot.factionGovt,
            docked.botState.tier,
            rosterBot.archetype,
        );
        const selfProfile = evaluateShipCombatProfile({
            shipId: nextShipData?.id,
            botTier: docked.botState.tier,
            shipData: nextShipData,
            ownedOutfits: docked.botState.ownedOutfits,
            gameData,
        });
        const planetHot = maxHostileRatingNearPlanet > selfProfile.combatRating * 0.95;
        const links = conquestLinksFor(systemId);
        const hasOtherSafePlanet = systemPlanets.some(p => p.canLand && p.id !== docked.planetId);
        const shouldEscapeJump = Boolean(
            (docked.escapeAfterUndock || planetHot)
            && links.length > 0
            && (docked.preferredJumpSystem || planetHot || !hasOtherSafePlanet),
        );

        const launchState: ConquestBotState = {
            ...docked.botState,
            mode: shouldEscapeJump ? 'jump_escape' : docked.nextMode,
            lastModeSwitchAt: time.time,
            upgradePending: false,
            avoidPlanetId: docked.planetId,
            avoidPlanetUntil: time.time + 22_000,
        };
        delete launchState.repairingUntil;
        delete launchState.retreatPlanetId;
        delete launchState.haulPlanetId;
        delete launchState.harvestPlanetId;
        delete launchState.recentDamageAccum;
        delete launchState.recentDamageUpdatedAt;
        delete launchState.lastAttackerUuid;
        delete launchState.lastAttackerRating;
        delete launchState.lastAttackerAt;
        if (shouldEscapeJump) {
            const dest = docked.preferredJumpSystem
                ?? links[Math.abs(rosterBot.botId.charCodeAt(rosterBot.botId.length - 1)) % links.length];
            launchState.jumpDestination = dest;
            launchState.jumpArrivalMode = (launchState.carriedCargo?.length ?? 0) > 0
                ? 'haul'
                : 'gather';
        }

        try {
            const bot = spawnConquestBotEntity(
                gameData,
                budget,
                launchState,
                launchPos,
                launchRotation,
                launchVelocity,
                undefined,
                { shieldRatio: docked.shieldRatio, armorRatio: docked.armorRatio },
            );
            if (bot) {
                const entityId = uuid();
                entities.set(entityId, bot);
                matchController.markBotSpawned(
                    rosterBot.botId,
                    systemId,
                    entityId,
                    nextShipData?.id,
                );
                telemetry?.onBotUndocked?.(
                    systemId,
                    rosterBot.botId,
                    docked.planetId,
                    Math.max(0, time.time - docked.dockedAt),
                    docked.startHealthRatio,
                    (docked.shieldRatio + docked.armorRatio) * 0.5,
                    launchState.mode === 'jump_escape',
                    time.time,
                );
            }
        } catch {
            // Keep docked until next tick if entity budget is momentarily full
        }
    }

    // 3. Self-heal roster entries whose entity vanished from this system without DeathEvent,
    // or whose in-flight transfer stalled for > 15s without materializing.
    // Docked bots (`rosterBot.docked`) are legitimately off-map repairing on a planet!
    const STUCK_TRANSFER_TIMEOUT_MS = 15_000;
    for (const rosterBot of matchController.rosterValues()) {
        if (rosterBot.docked) {
            continue;
        }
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

    // 4. Persistent Lobby-Roster Home-Planet Launch (Zero random mid-space pop-ups!):
    // Named roster bots launch cleanly from their homeworld planet (Sol/Aurora in
    // Conquest, or Sol/Frontier/Aurora in FFA) at Tier 0 in a Shuttle and stay
    // persistent across the entire match/round until destroyed.
    const isLaunchSystem = isFfa
        ? isConquestPocketSystem(systemId)
        : (systemId === CONQUEST_SOL_SYSTEM || systemId === CONQUEST_AURORA_SYSTEM);
    if (isLaunchSystem) {
        const dueBot = matchController.claimDueHomeLaunch(systemId, time.time);
        if (dueBot) {
            // Distribute FFA launches across available planets in the system so bots don't clump
            const launchPlanetMeta = isFfa && systemPlanets.length > 1
                ? systemPlanets[bots.length % systemPlanets.length]!
                : (systemPlanets[0] ?? {
                    id: 'origin',
                    name: 'Origin',
                    position: new Position(0, 0),
                    radius: 80,
                    canLand: true,
                });
            const launchPlanet = launchPlanetMeta.position;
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
                    matchController.markBotSpawned(
                        dueBot.botId,
                        systemId,
                        entityId,
                        bot.components.get(ShipComponent)?.id,
                    );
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
