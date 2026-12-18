import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { EntityMap } from 'nova_ecs/entity_map';
import { MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { Time } from 'nova_ecs/plugins/time_plugin';
import { GameDataInterface } from 'novadatainterface/GameDataInterface';
import { v4 as uuid } from 'uuid';
import {
    DisabledComponent,
    LastAttackerComponent,
    PlayerDeathComponent,
} from '../death_plugin';
import { DestructionStartedComponent } from '../destruction_state';
import { approachTarget } from '../flight_controller';
import { distanceFromSystemOrigin, JumpStateComponent } from '../jump_plugin';
import { getEffectiveWeaponRange } from '../npc_plugin';
import { ProvocationState } from '../npc_hostility';
import {
    applyShipHullData,
    disengageShip,
    initiateShipJump,
    setThrustHeading,
    steerTowardPoint,
    syncOutfitsStateComponent,
} from '../ship_actions';
import { ShipDataComponent } from '../ship_plugin';
import { TargetComponent } from '../target_component';
import {
    CONQUEST_BASE_MAGNET_RADIUS,
    CONQUEST_BOT_GATHER_CREDIT_RATE_PER_SEC,
    CONQUEST_BOT_RAID_IDLE_MS,
    CONQUEST_MAGNET_ACCEL,
    CONQUEST_ORE_SCATTER_DELAY_MS,
    CONQUEST_REPAIR_DWELL_MS,
    ConquestBotComponent,
    ConquestBotState,
    ConquestSectorOwner,
    conquestFactionFromGovt,
    conquestLinksFor,
    conquestNextHopToward,
    conquestRaidDestination,
    estimateHullCombatTier,
    evaluateShipCombatPower,
    hullTiersForBot,
    isBotRogue,
    oppositeConquestSystem,
    pickConquestArchetype,
    pickConquestPersonality,
    shouldBotRetreat,
} from '../conquest_config';
import { conquestOreCreditValue } from '../conquest_cargo';
import {
    CONQUEST_SECTOR_CAPTURE_RADIUS,
    ConquestMatchController,
} from '../conquest_match';
import {
    CONQUEST_TACTICAL_REASSESS_MS,
    ConquestAsteroidsRows,
    ConquestBotsRows,
    ConquestOresRows,
    ConquestRuntimeState,
    ConquestShipsRows,
    conquestJumpAngle,
    ORIGIN_POSITION,
    upgradeCostForTier,
    wrappedAngleBetween,
    wrappedDelta,
    wrappedDistSq,
} from './runtime';
import { resolveBotShipData } from './bot_spawning';
import {
    assessLocalForceBalanceInto,
    botTacticalCache,
    buildTacticalEngagementMaps,
    buildTacticalShipSummaries,
    electNewSquadLeader,
    rallySquadRetreat as rallySquadRetreatHelper,
    switchBotMode as switchBotModeHelper,
} from './tactical_assess';

export interface ConquestTacticalAIParams {
    gameData: GameDataInterface;
    systemId: string;
    time: Time;
    entities: EntityMap;
    bots: ConquestBotsRows;
    asteroids: ConquestAsteroidsRows;
    ores: ConquestOresRows;
    ships: ConquestShipsRows;
    provocations: ProvocationState | undefined;
    runtime: ConquestRuntimeState;
    systemPlanets: Position[];
    sectorOwner: ConquestSectorOwner;
    matchController?: ConquestMatchController;
}

export function stepConquestTacticalAI(params: ConquestTacticalAIParams): void {
    const {
        gameData,
        systemId,
        time,
        entities,
        bots,
        asteroids,
        ores,
        ships,
        provocations,
        runtime,
        systemPlanets,
        sectorOwner,
        matchController,
    } = params;

    const isFfa = matchController?.getRuleset() === 'ffa';

    let shipSummariesBuilt = false;
    const ensureShipSummaries = () => {
        if (shipSummariesBuilt) return;
        shipSummariesBuilt = true;
        buildTacticalShipSummaries(ships, time.time);
        buildTacticalEngagementMaps(bots, time.time, isFfa);
    };

    const rallySquadRetreat = (leaderUuid: string, squadId: string | undefined) => {
        if (isFfa) return;
        rallySquadRetreatHelper(bots, leaderUuid, squadId, time.time);
    };

    const switchBotMode = (
        state: ConquestBotState,
        mode: ConquestBotState['mode'],
        clearSquad = false,
    ) => {
        switchBotModeHelper(state, mode, time.time, clearSquad);
    };

    // 4. Drive Conquest Tactical Utility AI state machine
    // ('gather' -> shipyard upgrade -> 'attack' / 'raid' <-> 'retreat')
    for (let botIdx = 0; botIdx < bots.length; botIdx++) {
        const [
            botUuid,
            botState,
            movement,
            physics,
            shipComp,
            targetComp,
            weapons,
            disabled,
            selfShield,
            selfArmor,
            botEntity,
        ] = bots[botIdx];
        if (disabled || botEntity.components.has(JumpStateComponent)) {
            continue;
        }
        if (!botState.archetype) {
            botState.archetype = pickConquestArchetype(botState.callsign);
        }
        if (!botState.personality) {
            botState.personality = pickConquestPersonality(
                botState.botId ?? botState.callsign,
                botState.archetype,
            );
        }
        if (botState.rogueUntil !== undefined && time.time >= botState.rogueUntil) {
            delete botState.rogueUntil;
            disengageShip(targetComp, weapons);
            const expiredCache = botTacticalCache.get(botEntity);
            if (expiredCache) {
                expiredCache.assessedAt = -Infinity;
            }
        }

        // Squad leader succession: if the squad leader died, departed, or went rogue,
        // promote the highest-tier surviving loyal squadmate immediately.
        if (
            botState.squadId
            && botState.squadLeaderUuid
            && botState.squadLeaderUuid !== botUuid
        ) {
            const leaderEnt = entities.get(botState.squadLeaderUuid);
            const leaderBot = leaderEnt?.components.get(ConquestBotComponent);
            const leaderInvalid = !leaderEnt
                || leaderEnt.components.get(DisabledComponent) === true
                || leaderEnt.components.has(DestructionStartedComponent)
                || isBotRogue(leaderBot, time.time);
            if (leaderInvalid) {
                electNewSquadLeader(bots, botState.squadId, time.time);
            }
        }

        const tiers = hullTiersForBot(botState.factionGovt, botState.archetype);
        const personality = botState.personality;
        const selfRogue = isBotRogue(botState, time.time);

        const selfMaxHp = (selfShield?.max ?? 0) + (selfArmor?.max ?? 0);
        const selfCurHp = (selfShield?.current ?? 0) + (selfArmor?.current ?? 0);
        const selfHealthRatio = selfMaxHp > 0 ? selfCurHp / selfMaxHp : 1;
        const selfEffectiveTier = estimateHullCombatTier(shipComp.id, botState.tier);
        const selfPower = evaluateShipCombatPower(selfEffectiveTier, selfHealthRatio, selfMaxHp);

        let tactical = botTacticalCache.get(botEntity);
        const curLastAttacker = botEntity.components.get(LastAttackerComponent);
        const curProvocationSig = provocations
            ? ((provocations.attackersByVictimGovernment.get(botState.factionGovt)?.size ?? 0) * 1024
                + (provocations.personalAttackersByVictim.get(botUuid)?.size ?? 0) * 32
                + provocations.lastProvocationAt.size)
            : 0;
        let cachedEnemyInvalid = false;
        if (tactical?.bestEnemyUuid !== undefined) {
            const cachedEnemyEnt = entities.get(tactical.bestEnemyUuid);
            cachedEnemyInvalid = !cachedEnemyEnt
                || cachedEnemyEnt.components.get(DisabledComponent) === true
                || cachedEnemyEnt.components.has(DestructionStartedComponent)
                || cachedEnemyEnt.components.has(PlayerDeathComponent);
        }
        // Reassess immediately on first sight, provocation/attacker change, or target loss; otherwise stagger at ~8 Hz
        const needsReassess = !tactical
            || cachedEnemyInvalid
            || tactical.lastAttacker !== curLastAttacker
            || tactical.provocationSig !== curProvocationSig
            || tactical.shipCount !== ships.length
            || time.time < tactical.assessedAt
            || (time.time - tactical.assessedAt) >= CONQUEST_TACTICAL_REASSESS_MS;
        const firstAssess = !tactical;
        if (!tactical) {
            tactical = {
                friendlyPower: selfPower,
                enemyPower: 0,
                maxEnemyTier: 0,
                directThreatPower: 0,
                maxDirectThreatTier: -1,
                bestEnemyUuid: undefined,
                closestEnemyUuid: undefined,
                closestEnemyDistSq: Infinity,
                retreatRecommended: false,
                assessedAt: time.time,
                lastAttacker: curLastAttacker,
                provocationSig: curProvocationSig,
                shipCount: ships.length,
                lastObservedHp: selfCurHp,
            };
            botTacticalCache.set(botEntity, tactical);
        } else {
            if (tactical.lastObservedHp !== undefined && selfCurHp < tactical.lastObservedHp - 0.01) {
                tactical.lastDamagedAt = time.time;
                // Active incoming fire immediately interrupts planetary repair dwell!
                if (botState.repairingUntil !== undefined) {
                    delete botState.repairingUntil;
                }
            }
            tactical.lastObservedHp = selfCurHp;
        }
        if (needsReassess) {
            const squadLeaderTargetUuid = (
                botState.squadLeaderUuid
                && botState.squadLeaderUuid !== botUuid
            )
                ? entities.get(botState.squadLeaderUuid)?.components.get(TargetComponent)?.target
                : undefined;
            ensureShipSummaries();
            assessLocalForceBalanceInto(
                tactical,
                botUuid,
                botState,
                movement.position.x,
                movement.position.y,
                botEntity,
                selfEffectiveTier,
                selfPower,
                squadLeaderTargetUuid,
                systemId,
                provocations,
                time.time,
                isFfa,
            );
            tactical.retreatRecommended = shouldBotRetreat({
                selfTier: selfEffectiveTier,
                selfHealthRatio,
                friendlyPower: tactical.friendlyPower,
                enemyPower: tactical.enemyPower,
                maxEnemyTier: tactical.maxEnemyTier,
                isGarrison: botState.garrison,
                personality,
                isFfa,
                directThreatPower: tactical.directThreatPower,
                maxDirectThreatTier: tactical.maxDirectThreatTier,
            });
            tactical.lastAttacker = curLastAttacker;
            tactical.provocationSig = curProvocationSig;
            tactical.shipCount = ships.length;
            tactical.assessedAt = firstAssess
                ? time.time - ((botIdx * 16) % CONQUEST_TACTICAL_REASSESS_MS)
                : time.time;
            if (botState.botId) {
                matchController?.syncRosterBotProgress(
                    botState.botId,
                    systemId,
                    botState.tier,
                    botState.gatheredCredits,
                    botUuid,
                );
            }
        }
        const inRetreatCooldown = tactical.retreatCooldownUntil !== undefined
            && time.time < tactical.retreatCooldownUntil
            && selfHealthRatio >= 0.25;
        const retreatRecommended = tactical.retreatRecommended && !inRetreatCooldown;

        const adjacentCorridor = conquestLinksFor(systemId);
        const raidDestSystem = isFfa
            ? (adjacentCorridor.length > 0
                ? adjacentCorridor[
                    Math.abs(botIdx + Math.floor(time.time / 15_000)) % adjacentCorridor.length
                ]
                : undefined)
            : conquestRaidDestination(systemId, botState.factionGovt);
        const retreatHopSystem = conquestNextHopToward(systemId, botState.homeSystem)
            ?? oppositeConquestSystem(systemId);

        const posX = movement.position.x;
        const posY = movement.position.y;
        let closestPlanet = systemPlanets[0] ?? ORIGIN_POSITION;
        let closestPlanetDistSq = wrappedDistSq(posX, posY, closestPlanet.x, closestPlanet.y);
        for (let pIdx = 1; pIdx < systemPlanets.length; pIdx++) {
            const candidatePlanet = systemPlanets[pIdx]!;
            const dSq = wrappedDistSq(posX, posY, candidatePlanet.x, candidatePlanet.y);
            if (dSq < closestPlanetDistSq) {
                closestPlanetDistSq = dSq;
                closestPlanet = candidatePlanet;
            }
        }

        // Rogue opportunist/traitor immediately switches to attack if spotting a target nearby
        if (!isFfa && selfRogue && botState.mode !== 'retreat' && botState.mode !== 'attack' && tactical.bestEnemyUuid) {
            switchBotMode(botState, 'attack', true);
            targetComp.target = tactical.bestEnemyUuid;
        }

        switch (botState.mode) {
            case 'retreat': {
                // Keep targetComp.target undefined during retreat; ShootAllWeaponsAI
                // still fires 360° turrets & rear guns defensively at pursuing enemies.
                if (targetComp.target !== undefined) targetComp.target = undefined;
                const canRepairInCurrentSystem = isFfa || systemId === botState.homeSystem;
                if (!canRepairInCurrentSystem && retreatHopSystem) {
                    // Outmatched in enemy territory: rally squad to retreat and hyperjump back toward home!
                    if (botState.squadLeaderUuid === botUuid) {
                        rallySquadRetreat(botUuid, botState.squadId);
                    }
                    if (distanceFromSystemOrigin(movement.position) < 950) {
                        setThrustHeading(movement, conquestJumpAngle(systemId, retreatHopSystem));
                    } else {
                        initiateShipJump(botEntity, systemId, retreatHopSystem, time.time);
                    }
                    break;
                }

                // In home system: fall back to Sol/Earth or Aurora for planetary cover and repairs!
                // Use entry (150u) vs exit (260u) hysteresis so ships orbiting during repair dwell
                // do not reset `repairingUntil` when drifting slightly outside 150u.
                const inRepairOrbit = botState.repairingUntil !== undefined
                    ? closestPlanetDistSq <= 260 * 260
                    : closestPlanetDistSq <= 150 * 150;
                if (!inRepairOrbit) {
                    if (closestPlanetDistSq > 260 * 260) {
                        delete botState.repairingUntil;
                    }
                    steerTowardPoint(movement, closestPlanet, physics, { fullThrust: true });
                    break;
                }

                // Require >= 3.0s out of combat before planetary repair activates so a bot
                // actively being shot cannot heal in combat.
                const REPAIR_COMBAT_COOLDOWN_MS = 3_000;
                const underFire = tactical.lastDamagedAt !== undefined
                    && (time.time - tactical.lastDamagedAt) < REPAIR_COMBAT_COOLDOWN_MS;
                if (underFire) {
                    delete botState.repairingUntil;
                } else {
                    if (botState.repairingUntil === undefined) {
                        botState.repairingUntil = time.time + CONQUEST_REPAIR_DWELL_MS;
                    }
                    const dtRepair = time.delta_s > 0 ? Math.min(1, time.delta_s) : 0.016;
                    const rampFraction = 0.18 * dtRepair;
                    if (selfShield && selfShield.current < selfShield.max) {
                        selfShield.current = Math.min(
                            selfShield.max,
                            selfShield.current + selfShield.max * rampFraction,
                        );
                    }
                    if (selfArmor && selfArmor.current < selfArmor.max) {
                        selfArmor.current = Math.min(
                            selfArmor.max,
                            selfArmor.current + selfArmor.max * rampFraction,
                        );
                    }
                    tactical.lastObservedHp = (selfShield?.current ?? 0) + (selfArmor?.current ?? 0);

                    const dwellComplete = time.time >= botState.repairingUntil;
                    const nextHealthRatio = selfMaxHp > 0
                        ? ((selfShield?.current ?? 0) + (selfArmor?.current ?? 0)) / selfMaxHp
                        : 1;
                    const repairedEnough = dwellComplete && nextHealthRatio >= 0.85;
                    if (repairedEnough) {
                        if (selfShield) selfShield.current = selfShield.max;
                        if (selfArmor) selfArmor.current = selfArmor.max;
                        tactical.lastObservedHp = (selfShield?.current ?? 0) + (selfArmor?.current ?? 0);
                        const currentShipData = botEntity.components.get(ShipDataComponent);
                        if (currentShipData?.outfits) {
                            syncOutfitsStateComponent(botEntity, currentShipData.outfits);
                        }
                        // Always exit 'retreat' once repaired with a 5s post-repair cooldown
                        // so bots leave the planet to mine, harvest, upgrade, and roam instead
                        // of camping forever whenever another ship is within 950u.
                        delete botState.repairingUntil;
                        tactical.retreatCooldownUntil = time.time + 5_000;
                        const canAffordUpgrade = botState.gatheredCredits >= upgradeCostForTier(botState.tier);
                        const nextMode = !canAffordUpgrade && isFfa && botState.tier >= 1 && tactical.bestEnemyUuid
                            ? 'attack'
                            : 'gather';
                        switchBotMode(botState, nextMode, true);
                        if (nextMode === 'attack') {
                            targetComp.target = tactical.bestEnemyUuid;
                        }
                        break;
                    }
                }
                // Hold tight defensive station-keeping / orbit around closestPlanet while repairing
                if (physics) {
                    steerTowardPoint(movement, closestPlanet, physics, { standoff: 60 });
                } else {
                    const relX = wrappedDelta(closestPlanet.x, posX);
                    const relY = wrappedDelta(closestPlanet.y, posY);
                    const orbitAngle = (relX * relX + relY * relY) > 1
                        ? new Angle(Math.atan2(relX, -relY) + Math.PI * 0.5)
                        : new Angle(Math.PI * 0.5);
                    setThrustHeading(movement, orbitAngle, 0.5);
                }
                break;
            }

            case 'gather': {
                // 1. Check if ready to upgrade hull first: return to nearest planet shipyard
                const cost = upgradeCostForTier(botState.tier);
                if (botState.gatheredCredits >= cost) {
                    botState.upgradePending = true;
                    if (closestPlanetDistSq > 150 * 150) {
                        disengageShip(targetComp, weapons);
                        steerTowardPoint(movement, closestPlanet, physics, { fullThrust: true });
                        break;
                    }

                    botState.upgradePending = false;
                    botState.gatheredCredits -= cost;
                    movement.position = new Position(closestPlanet.x, closestPlanet.y);
                    const launchBearing = Math.random() * 2 * Math.PI;
                    movement.rotation = new Angle(launchBearing);
                    movement.velocity = new Vector(
                        Math.sin(launchBearing) * 45,
                        -Math.cos(launchBearing) * 45,
                    );
                    if (botState.tier + 1 < tiers.length) {
                        botState.tier += 1;
                        const nextShipData = resolveBotShipData(
                            gameData,
                            botState.factionGovt,
                            botState.tier,
                            botState.archetype,
                        );
                        if (nextShipData) {
                            shipComp.id = nextShipData.id;
                            applyShipHullData(botEntity, nextShipData, {
                                name: `${botState.callsign} (${nextShipData.name})`,
                                setShipComponent: true,
                                restoreHealth: true,
                            });
                            tactical.lastObservedHp =
                                (nextShipData.physics.shield ?? 0) + (nextShipData.physics.armor ?? 0);
                        }
                    }
                    if (botState.botId) {
                        matchController?.syncRosterBotProgress(
                            botState.botId,
                            systemId,
                            botState.tier,
                            botState.gatheredCredits,
                            botUuid,
                        );
                    }

                    targetComp.target = undefined;
                    const newEffectiveTier = estimateHullCombatTier(shipComp.id, botState.tier);
                    const outmatchedAfterUpgrade = shouldBotRetreat({
                        selfTier: newEffectiveTier,
                        selfHealthRatio: 1,
                        friendlyPower: tactical.friendlyPower + 2,
                        enemyPower: tactical.enemyPower,
                        maxEnemyTier: tactical.maxEnemyTier,
                        isGarrison: botState.garrison,
                        personality,
                        isFfa,
                        directThreatPower: tactical.directThreatPower,
                        maxDirectThreatTier: tactical.maxDirectThreatTier,
                    });

                    // Personality-driven post-upgrade decision:
                    // - `upgrader`: stays gathering until Tier 3+ unless defending homeworld
                    // - `curious`: willing to scout Frontier starting at Tier 1!
                    // - `raider`: eagerly forms strike squads & raids at Tier 2+ (0.85 chance)
                    // - `guardian`: stays home/defensive unless Frontier is enemy-held
                    const botFaction = conquestFactionFromGovt(botState.factionGovt);
                    const raidMinTier = personality === 'curious'
                        ? 1
                        : personality === 'upgrader'
                            ? 3
                            : 2;
                    const raidChance = personality === 'raider'
                        ? 0.85
                        : personality === 'curious'
                            ? 0.70
                            : personality === 'guardian'
                                ? (sectorOwner !== botFaction ? 0.5 : 0.15)
                                : personality === 'upgrader'
                                    ? 0.40
                                    : 0.60;

                    const canUpgradeAgain = botState.tier + 1 < tiers.length
                        && botState.gatheredCredits >= upgradeCostForTier(botState.tier);
                    if (canUpgradeAgain) {
                        switchBotMode(botState, 'gather');
                    } else if (tactical.bestEnemyUuid && !outmatchedAfterUpgrade) {
                        switchBotMode(botState, 'attack');
                        targetComp.target = tactical.bestEnemyUuid;
                    } else if (
                        personality === 'upgrader'
                        && botState.tier < 3
                        && botState.tier + 1 < tiers.length
                    ) {
                        // Ambitious upgraders keep climbing to Tier 3–6 warships first!
                        switchBotMode(botState, 'gather');
                    } else if (
                        raidDestSystem
                        && botState.tier >= raidMinTier
                        && !tactical.bestEnemyUuid
                        && Math.random() < raidChance
                    ) {
                        // Organize a cross-system strike raid (solo in FFA, solo or squad in Conquest)!
                        switchBotMode(botState, 'raid', true);
                        const squadChance = personality === 'raider' ? 0.85 : 0.65;
                        if (!isFfa && Math.random() < squadChance) {
                            const newSquadId = uuid();
                            botState.squadId = newSquadId;
                            botState.squadLeaderUuid = botUuid;
                            let recruited = 0;
                            for (const [allyUuid, allyState, , , , allyTarget, , allyDisabled, , , allyEnt] of bots) {
                                if (
                                    allyUuid === botUuid || allyDisabled || allyState.garrison
                                    || allyState.factionGovt !== botState.factionGovt
                                    || isBotRogue(allyState, time.time)
                                    || allyState.personality === 'guardian'
                                    || (allyState.personality === 'upgrader' && allyState.tier < 3)
                                    || allyState.tier < 1 || allyState.mode === 'retreat'
                                    || allyEnt.components.has(JumpStateComponent)
                                ) {
                                    continue;
                                }
                                switchBotMode(allyState, 'raid');
                                allyState.squadId = newSquadId;
                                allyState.squadLeaderUuid = botUuid;
                                allyTarget.target = undefined;
                                if (++recruited >= 2) break;
                            }
                        }
                    } else {
                        const combatReadyTier = personality === 'upgrader' ? 3 : 2;
                        switchBotMode(botState, botState.tier >= combatReadyTier ? 'attack' : 'gather');
                    }
                    break;
                }

                // 2. Tactical threat evaluation while mining
                const threatSightRadius = personality === 'upgrader' ? 1_150 : 1_600;
                if (tactical.closestEnemyDistSq <= threatSightRadius * threatSightRadius && tactical.bestEnemyUuid) {
                    if (retreatRecommended) {
                        if (closestPlanetDistSq > 150 * 150) {
                            switchBotMode(botState, 'retreat');
                            targetComp.target = undefined;
                            break;
                        }
                    } else if (
                        personality !== 'upgrader'
                        || botState.tier >= 3
                        || tactical.closestEnemyDistSq <= 650 * 650
                        || curLastAttacker !== undefined
                    ) {
                        switchBotMode(botState, 'attack');
                        targetComp.target = tactical.bestEnemyUuid;
                        break;
                    }
                }

                // 3. Physically pull and scoop nearby floating Ore / Salvage packages!
                // Curious scouts scan much wider (`950u`) to investigate battles & salvage drops.
                let nearestOreMov: import('nova_ecs/plugins/movement_plugin').MovementState | undefined;
                const oreScanRadius = personality === 'curious' ? 950 : 550;
                let nearestOreDistSq = oreScanRadius * oreScanRadius;
                const magnetRadius = CONQUEST_BASE_MAGNET_RADIUS + botState.tier * 20;
                const magnetRadiusSq = magnetRadius * magnetRadius;
                for (let oIdx = 0; oIdx < ores.length; oIdx++) {
                    const [oreUuid, ore, oreMov] = ores[oIdx];
                    if (!entities.has(oreUuid)) continue;
                    if (ore.spawnedAt !== undefined && time.time - ore.spawnedAt < CONQUEST_ORE_SCATTER_DELAY_MS) {
                        continue;
                    }
                    const dx = wrappedDelta(oreMov.position.x, posX);
                    const dy = wrappedDelta(oreMov.position.y, posY);
                    const distSq = dx * dx + dy * dy;
                    if (distSq <= 34 * 34) {
                        botState.gatheredCredits += conquestOreCreditValue(
                            ore.commodity, ore.tons, botState.tier >= 2);
                        const cargo = botState.carriedCargo ?? [];
                        const existingCargo = cargo.find(c => c.commodity === ore.commodity);
                        if (existingCargo) {
                            existingCargo.tons = Math.min(20, existingCargo.tons + Math.max(1, Math.floor(ore.tons)));
                        } else if (cargo.length < 4) {
                            cargo.push({
                                commodity: ore.commodity,
                                tons: Math.min(20, Math.max(1, Math.floor(ore.tons))),
                            });
                        }
                        botState.carriedCargo = cargo;
                        entities.delete(oreUuid);
                        continue;
                    }
                    if (distSq <= magnetRadiusSq && distSq > 0) {
                        const pullScale = (CONQUEST_MAGNET_ACCEL * 0.016) / Math.sqrt(distSq);
                        oreMov.velocity = new Vector(
                            oreMov.velocity.x + dx * pullScale,
                            oreMov.velocity.y + dy * pullScale,
                        );
                    }
                    if (distSq < nearestOreDistSq) {
                        nearestOreDistSq = distSq;
                        nearestOreMov = oreMov;
                    }
                }

                if (nearestOreMov && physics) {
                    disengageShip(targetComp, weapons);
                    steerTowardPoint(movement, nearestOreMov.position, physics, {
                        velocity: nearestOreMov.velocity,
                        fullThrust: true,
                    });
                    break;
                }
                // Find closest asteroid to mine
                let closestRockUuid: string | undefined;
                let closestRockMov: import('nova_ecs/plugins/movement_plugin').MovementState | undefined;
                let closestRockDistSq = Infinity;
                for (let aIdx = 0; aIdx < asteroids.length; aIdx++) {
                    const [rockUuid, rockMov] = asteroids[aIdx];
                    const dSq = wrappedDistSq(posX, posY, rockMov.position.x, rockMov.position.y);
                    if (dSq < closestRockDistSq) {
                        closestRockDistSq = dSq;
                        closestRockUuid = rockUuid;
                        closestRockMov = rockMov;
                    }
                }

                if (closestRockUuid && closestRockMov) {
                    if (targetComp.target !== closestRockUuid) {
                        targetComp.target = closestRockUuid;
                    }
                    const rdx = wrappedDelta(posX, closestRockMov.position.x);
                    const rdy = wrappedDelta(posY, closestRockMov.position.y);
                    const dist = Math.sqrt(rdx * rdx + rdy * rdy);
                    const toRockAngle = new Angle(Math.atan2(rdx, -rdy));
                    const effRange = getEffectiveWeaponRange(weapons, gameData) ?? 200;
                    const miningStandoff = Math.min(130, Math.max(85, effRange * 0.58));
                    if (physics) {
                        const cmd = approachTarget(movement, closestRockMov, physics, {
                            standoff: miningStandoff,
                        });
                        movement.turnTo = dist <= Math.max(260, effRange * 1.3)
                            ? toRockAngle
                            : (cmd.turnTo ?? toRockAngle);
                        movement.accelerating = dist > miningStandoff + 25 ? cmd.accelerating : 0;
                        movement.turnBack = cmd.turnBack;
                    }
                    const noseAngleDiff = Math.abs(movement.rotation.distanceTo(toRockAngle).angle);
                    const canMine = dist <= Math.max(220, effRange * 1.1) && noseAngleDiff <= 0.38;
                    if (canMine) {
                        const nextAccum = (runtime.miningCreditAccumByBot.get(botUuid) ?? 0)
                            + CONQUEST_BOT_GATHER_CREDIT_RATE_PER_SEC * (time.delta_s || 0.016);
                        const payout = nextAccum >= 2_500 ? Math.floor(nextAccum) : 0;
                        if (payout > 0) botState.gatheredCredits += payout;
                        runtime.miningCreditAccumByBot.set(botUuid, nextAccum - payout);
                    }
                    if (weapons) {
                        for (const [wId, w] of weapons) {
                            const wData = gameData.data.Weapon.getCached(wId);
                            const isTurret = wData && 'guidance' in wData
                                && (wData.guidance === 'turret' || wData.guidance === 'beamTurret');
                            const usesAmmo = Boolean(
                                wData && wData.ammoType !== 'unlimited' && wData.ammoType[0] !== 'energy');
                            if (w.target !== closestRockUuid) w.target = closestRockUuid;
                            const nextFiring = !usesAmmo && (
                                canMine || Boolean(isTurret && dist <= Math.max(240, effRange * 1.1)));
                            if (w.firing !== nextFiring) w.firing = nextFiring;
                        }
                    }
                }
                break;
            }

            case 'raid': {
                if (retreatRecommended && systemId === botState.homeSystem) {
                    switchBotMode(botState, 'retreat');
                    targetComp.target = undefined;
                    break;
                }
                const raidHeading = raidDestSystem ? conquestJumpAngle(systemId, raidDestSystem) : undefined;
                if (!raidDestSystem || !raidHeading) {
                    botState.mode = 'attack';
                    break;
                }
                if (targetComp.target !== undefined) targetComp.target = undefined;

                const leaderEnt = (
                    botState.squadId && botState.squadLeaderUuid && botState.squadLeaderUuid !== botUuid
                ) ? entities.get(botState.squadLeaderUuid) : undefined;

                if (leaderEnt) {
                    if (leaderEnt.components.has(JumpStateComponent)
                        || distanceFromSystemOrigin(movement.position) >= 950) {
                        initiateShipJump(botEntity, systemId, raidDestSystem, time.time);
                        break;
                    }
                    const leaderMov = leaderEnt.components.get(MovementStateComponent);
                    if (leaderMov && physics) {
                        steerTowardPoint(movement, leaderMov.position, physics, {
                            velocity: leaderMov.velocity,
                            standoff: 110,
                            fullThrust: true,
                            fallbackHeading: raidHeading,
                        });
                        break;
                    }
                }

                // Solo raider or Squad Leader: fly along raidHeading until >= 980 units from origin
                if (distanceFromSystemOrigin(movement.position) < 980) {
                    setThrustHeading(movement, raidHeading);
                } else {
                    initiateShipJump(botEntity, systemId, raidDestSystem, time.time);
                    if (botState.squadId) {
                        for (const [allyUuid, allyState, , , , , , allyDisabled, , , allyEnt] of bots) {
                            if (allyUuid !== botUuid && !allyDisabled
                                && allyState.squadId === botState.squadId
                                && !allyEnt.components.has(JumpStateComponent)) {
                                initiateShipJump(allyEnt, systemId, raidDestSystem, time.time);
                            }
                        }
                    }
                }
                break;
            }

            case 'attack': {
                if (retreatRecommended) {
                    switchBotMode(botState, 'retreat');
                    targetComp.target = undefined;
                    if (botState.squadLeaderUuid === botUuid) {
                        rallySquadRetreat(botUuid, botState.squadId);
                    }
                    break;
                }

                // In FFA Arena, bots cash in kill bounties to keep climbing their full
                // ship archetype tree endlessly whenever they can afford the next tier!
                if (
                    isFfa
                    && botState.tier + 1 < tiers.length
                    && botState.gatheredCredits >= upgradeCostForTier(botState.tier)
                ) {
                    switchBotMode(botState, 'gather', true);
                    targetComp.target = undefined;
                    break;
                }

                const chosenEnemy = tactical.bestEnemyUuid ?? tactical.closestEnemyUuid;
                if (chosenEnemy) {
                    if (targetComp.target !== chosenEnemy) targetComp.target = chosenEnemy;
                    runtime.lastEnemySeenByBot.set(botUuid, time.time);
                    break;
                }

                // Clear any disabled or dead target immediately so bots never hover around a hulk.
                disengageShip(targetComp, weapons);
                const botFaction = conquestFactionFromGovt(botState.factionGovt);
                const sectorUnclaimedOrEnemy = !isFfa && sectorOwner !== botFaction;
                const idleElapsed = time.time - (runtime.lastEnemySeenByBot.get(botUuid) ?? botState.lastModeSwitchAt);
                if (
                    !botState.garrison
                    && !sectorUnclaimedOrEnemy
                    && idleElapsed >= CONQUEST_BOT_RAID_IDLE_MS
                ) {
                    // Sector is already secured (or FFA endless roam): push to adjacent
                    // corridor system or gather/mine to keep climbing tiers based on personality.
                    const inHomeSystem = systemId === botState.homeSystem;
                    const canRaidForward = Boolean(raidDestSystem) && (isFfa || personality !== 'guardian');
                    const raidProbability = personality === 'raider'
                        ? 0.80
                        : personality === 'curious'
                            ? 0.65
                            : personality === 'upgrader'
                                ? 0.25
                                : 0.45;
                    const minTierForRaid = personality === 'curious' ? 1 : (personality === 'upgrader' ? 3 : 2);
                    const shouldRaid = isFfa
                        ? (canRaidForward && botState.tier >= minTierForRaid
                            && (botState.tier + 1 >= tiers.length || Math.random() < raidProbability))
                        : (canRaidForward
                            && (!inHomeSystem || (botState.tier >= minTierForRaid && Math.random() < raidProbability)));
                    switchBotMode(botState, shouldRaid ? 'raid' : 'gather', !shouldRaid);
                    runtime.lastEnemySeenByBot.set(botUuid, time.time);
                } else {
                    // Active orbital patrol around the sector's primary stellar/capture zone
                    const patrolCenter = systemPlanets[0] ?? ORIGIN_POSITION;
                    const relX = wrappedDelta(patrolCenter.x, posX);
                    const relY = wrappedDelta(patrolCenter.y, posY);
                    const distSqFromCenter = relX * relX + relY * relY;
                    const maxOrbit = sectorUnclaimedOrEnemy
                        ? Math.min(420, CONQUEST_SECTOR_CAPTURE_RADIUS - 120)
                        : 520;
                    const heading = distSqFromCenter > maxOrbit * maxOrbit
                        ? wrappedAngleBetween(posX, posY, patrolCenter.x, patrolCenter.y)
                        : distSqFromCenter < 180 * 180
                            ? (distSqFromCenter > 0 ? new Angle(Math.atan2(relX, -relY)) : movement.rotation)
                            : new Angle(Math.atan2(relX, -relY) + Math.PI * 0.5);
                    setThrustHeading(movement, heading);
                }
                break;
            }
        }
    }
}
