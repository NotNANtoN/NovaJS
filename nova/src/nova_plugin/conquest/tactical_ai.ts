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
    ConquestBotState,
    ConquestSectorOwner,
    conquestFactionFromGovt,
    conquestNextHopToward,
    conquestRaidDestination,
    estimateHullCombatTier,
    evaluateShipCombatPower,
    hullTiersForBot,
    oppositeConquestSystem,
    pickConquestArchetype,
    shouldBotRetreat,
} from '../conquest_config';
import { conquestOreCreditValue } from '../conquest_cargo';
import { CONQUEST_SECTOR_CAPTURE_RADIUS } from '../conquest_match';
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
    buildTacticalShipSummaries,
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
    } = params;

    let shipSummariesBuilt = false;
    const ensureShipSummaries = () => {
        if (shipSummariesBuilt) return;
        shipSummariesBuilt = true;
        buildTacticalShipSummaries(ships);
    };

    const rallySquadRetreat = (leaderUuid: string, squadId: string | undefined) => {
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
            const tiers = hullTiersForBot(botState.factionGovt, botState.archetype);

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
            const cachedEnemyInvalid = tactical?.bestEnemyUuid !== undefined && (() => {
                const e = entities.get(tactical!.bestEnemyUuid!);
                return !e
                    || e.components.get(DisabledComponent) === true
                    || e.components.has(DestructionStartedComponent)
                    || e.components.has(PlayerDeathComponent);
            })();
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
                    bestEnemyUuid: undefined,
                    closestEnemyUuid: undefined,
                    closestEnemyDistSq: Infinity,
                    retreatRecommended: false,
                    assessedAt: time.time,
                    lastAttacker: curLastAttacker,
                    provocationSig: curProvocationSig,
                    shipCount: ships.length,
                };
                botTacticalCache.set(botEntity, tactical);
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
                );
                tactical.retreatRecommended = shouldBotRetreat({
                    selfTier: selfEffectiveTier,
                    selfHealthRatio,
                    friendlyPower: tactical.friendlyPower,
                    enemyPower: tactical.enemyPower,
                    maxEnemyTier: tactical.maxEnemyTier,
                    isGarrison: botState.garrison,
                });
                tactical.lastAttacker = curLastAttacker;
                tactical.provocationSig = curProvocationSig;
                tactical.shipCount = ships.length;
                tactical.assessedAt = firstAssess
                    ? time.time - ((botIdx * 16) % CONQUEST_TACTICAL_REASSESS_MS)
                    : time.time;
            }
            const retreatRecommended = tactical.retreatRecommended;

            const raidDestSystem = conquestRaidDestination(systemId, botState.factionGovt);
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

            switch (botState.mode) {
                case 'retreat': {
                    disengageShip(targetComp, weapons);
                    const inHomeSystem = systemId === botState.homeSystem;
                    if (!inHomeSystem && retreatHopSystem) {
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
                    if (closestPlanetDistSq > 150 * 150) {
                        steerTowardPoint(movement, closestPlanet, physics, { fullThrust: true });
                        break;
                    }

                    // Docked at home planet: restore shields, armor, and missile/ammo outfits
                    if (selfShield) selfShield.current = selfShield.max;
                    if (selfArmor) selfArmor.current = selfArmor.max;
                    const currentShipData = botEntity.components.get(ShipDataComponent);
                    if (currentShipData?.outfits) {
                        syncOutfitsStateComponent(botEntity, currentShipData.outfits);
                    }
                    const canAffordUpgrade = botState.gatheredCredits >= upgradeCostForTier(botState.tier);
                    if (canAffordUpgrade || tactical.closestEnemyDistSq > 850 * 850 || !retreatRecommended) {
                        switchBotMode(botState, 'gather', true);
                    } else {
                        // Hold tight defensive orbit around homeworld while superior threat is nearby
                        setThrustHeading(movement, movement.position.angle.add(Math.PI * 0.5));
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
                            }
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
                        });

                        if (tactical.bestEnemyUuid && !outmatchedAfterUpgrade) {
                            switchBotMode(botState, 'attack');
                            targetComp.target = tactical.bestEnemyUuid;
                        } else if (
                            raidDestSystem && botState.tier >= 2
                            && !tactical.bestEnemyUuid && Math.random() < 0.65
                        ) {
                            // Upgraded to Tier 2+: organize a cross-system strike raid (solo or squad)!
                            switchBotMode(botState, 'raid', true);
                            if (Math.random() < 0.7) {
                                const newSquadId = uuid();
                                botState.squadId = newSquadId;
                                botState.squadLeaderUuid = botUuid;
                                let recruited = 0;
                                for (const [allyUuid, allyState, , , , allyTarget, , allyDisabled, , , allyEnt] of bots) {
                                    if (
                                        allyUuid === botUuid || allyDisabled || allyState.garrison
                                        || allyState.factionGovt !== botState.factionGovt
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
                            switchBotMode(botState, botState.tier >= 2 ? 'attack' : 'gather');
                        }
                        break;
                    }

                    // 2. Tactical threat evaluation while mining
                    if (tactical.closestEnemyDistSq <= 1_600 * 1_600 && tactical.bestEnemyUuid) {
                        if (retreatRecommended) {
                            if (closestPlanetDistSq > 150 * 150) {
                                switchBotMode(botState, 'retreat');
                                targetComp.target = undefined;
                                break;
                            }
                        } else {
                            switchBotMode(botState, 'attack');
                            targetComp.target = tactical.bestEnemyUuid;
                            break;
                        }
                    }

                    // 3. Physically pull and scoop nearby floating Ore / Salvage packages!
                    let nearestOreMov: import('nova_ecs/plugins/movement_plugin').MovementState | undefined;
                    let nearestOreDistSq = 550 * 550;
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
                    disengageShip(targetComp, weapons);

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

                    const chosenEnemy = tactical.bestEnemyUuid ?? tactical.closestEnemyUuid;
                    if (chosenEnemy) {
                        if (targetComp.target !== chosenEnemy) targetComp.target = chosenEnemy;
                        runtime.lastEnemySeenByBot.set(botUuid, time.time);
                        break;
                    }

                    // Clear any disabled or dead target immediately so bots never hover around a hulk.
                    disengageShip(targetComp, weapons);
                    const botFaction = conquestFactionFromGovt(botState.factionGovt);
                    const sectorUnclaimedOrEnemy = sectorOwner !== botFaction;
                    const idleElapsed = time.time - (runtime.lastEnemySeenByBot.get(botUuid) ?? botState.lastModeSwitchAt);
                    if (
                        !botState.garrison
                        && !sectorUnclaimedOrEnemy
                        && idleElapsed >= CONQUEST_BOT_RAID_IDLE_MS
                    ) {
                        // Sector is already secured by our faction: push forward or mine
                        const inHomeSystem = systemId === botState.homeSystem;
                        const shouldRaid = Boolean(
                            raidDestSystem && (!inHomeSystem || (botState.tier >= 2 && Math.random() < 0.45)),
                        );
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
