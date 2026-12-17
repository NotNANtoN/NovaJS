import { GameDataInterface } from "novadatainterface/GameDataInterface";
import { ShipData } from "novadatainterface/ShipData";
import { WeaponData } from "novadatainterface/WeaponData";
import { Entities, UUID } from "nova_ecs/arg_types";
import { Angle } from "nova_ecs/datatypes/angle";
import { Position } from "nova_ecs/datatypes/position";
import { Vector } from "nova_ecs/datatypes/vector";
import { Optional } from "nova_ecs/optional";
import { Plugin } from "nova_ecs/plugin";
import {
    MovementPhysicsComponent,
    MovementState,
    MovementStateComponent,
} from "nova_ecs/plugins/movement_plugin";
import { MultiplayerData } from "nova_ecs/plugins/multiplayer_plugin";
import { System } from "nova_ecs/system";
import { fnv1a32 } from "../common/hash";
import { ConquestBotComponent, estimateHullCombatTier } from "./conquest_config";
import { DeathEvent } from "./death_plugin";
import { DestructionStartedComponent } from "./destruction_state";
import { approachTarget, fleeFromTarget, headingError } from "./flight_controller";
import { GameDataResource } from "./game_data_resource";
import { GovernmentRelationResource } from "./govt_relations";
import { firstOrderWithFallback } from "./guidance";
import { ArmorComponent, ShieldComponent } from "./health_plugin";
import { JumpStateComponent } from "./jump_plugin";
import { legalStatusIndex, recordFor } from "./legal_record";
import {
    addNpcAIPhases,
    DeathAIComponent,
    DeathAIPhase,
    FollowAIPhase,
    FollowComponent,
    GovtComponent,
    NpcFleeComponent,
    ShootAllWeaponsAIPhase,
    ShootAllWeaponsComponent,
} from "./npc_components";
import { isPersonallyProvoked, ProvocationResource } from "./npc_hostility";
import { PlatformResource } from "./platform_plugin";
import { PlayerStateComponent } from "./player_state";
import {
    applyFlightCommand,
    isTargetInactive,
    setThrustHeading,
    stopAllWeapons,
} from "./ship_actions";
import { getShipAIProfile } from "./ship_ai_profile";
import { ShipComponent, ShipDataComponent } from "./ship_plugin";
import { TargetComponent } from "./target_component";
import { WeaponsState, WeaponsStateComponent } from "./weapons_state";

export const DEFAULT_COMBAT_STANDOFF = 250;

export function weaponRange(weapon: WeaponData): number | undefined {
    if (weapon.type === "BayWeaponData"
        || weapon.fireGroup === "pointDefense") {
        return;
    }
    if (weapon.type === "BeamWeaponData") {
        const range = weapon.beamAnimation?.length;
        return typeof range === "number" && Number.isFinite(range)
            ? range
            : undefined;
    }
    if (typeof weapon.physics?.speed !== "number"
        || typeof weapon.shotDuration !== "number") {
        return;
    }
    const range = weapon.physics.speed * weapon.shotDuration / 1000;
    return Number.isFinite(range) ? range : undefined;
}

export function getMaximumWeaponRange(
    weapons: WeaponsState | undefined,
    gameData: GameDataInterface,
): number {
    let longestRange = 0;
    for (const [id, state] of weapons ?? []) {
        if (state.count <= 0) {
            continue;
        }
        const weapon = gameData.data.Weapon.getCached(id);
        if (!weapon) {
            continue;
        }
        longestRange = Math.max(longestRange, weaponRange(weapon) ?? 0);
    }
    return longestRange;
}

/**
 * Determine the effective engagement range from the ship's actual weapon loadout.
 * Uses the ship's main primary battery range (capped to tactical combat distance)
 * so warships with mixed batteries (e.g. Destroyers with both Medium and Light Blasters,
 * or Cruisers with Railguns and pulse turrets) engage at their true primary envelope.
 */
export function getEffectiveWeaponRange(
    weapons: WeaponsState | undefined,
    gameData: GameDataInterface,
): number | undefined {
    let forwardPrimaryRange: number | undefined;
    let primaryRange: number | undefined;
    let secondaryRange: number | undefined;

    for (const [id, state] of weapons ?? []) {
        if (state.count <= 0) {
            continue;
        }
        const weapon = gameData.data.Weapon.getCached(id);
        if (!weapon) {
            continue;
        }
        const range = weaponRange(weapon);
        if (range === undefined || range <= 0) {
            continue;
        }

        if (weapon.fireGroup === "primary") {
            primaryRange = primaryRange === undefined
                ? range
                : Math.max(primaryRange, range);
            const guidance = "guidance" in weapon ? weapon.guidance : undefined;
            if (guidance !== "turret" && guidance !== "beamTurret") {
                forwardPrimaryRange = forwardPrimaryRange === undefined
                    ? range
                    : Math.max(forwardPrimaryRange, range);
            }
        } else {
            secondaryRange = secondaryRange === undefined
                ? range
                : Math.max(secondaryRange, range);
        }
    }

    const chosenPrimary = forwardPrimaryRange !== undefined
        ? Math.min(1_000, forwardPrimaryRange)
        : primaryRange !== undefined
            ? Math.min(1_000, primaryRange)
            : undefined;
    return chosenPrimary ?? secondaryRange;
}

/**
 * Combat standoff is determined dynamically by the ship's installed weapons loadout
 * and ship AI profile. Ships with short-range blasters (e.g. Thunderbirds, Light Blasters)
 * close in aggressively, while ships with long-range weapons (Heavy Blasters, Railguns)
 * hold appropriate standoff distance without being constrained by an arbitrary hard cap.
 */
export function getCombatStandoff(
    weapons: WeaponsState | undefined,
    gameData: GameDataInterface,
    standoffMultiplier = 1,
): number {
    const effectiveRange = getEffectiveWeaponRange(weapons, gameData);
    if (effectiveRange === undefined || !(effectiveRange > 0)) {
        return DEFAULT_COMBAT_STANDOFF * standoffMultiplier;
    }
    const baseFraction = 0.75;
    return Math.max(80, effectiveRange * baseFraction * standoffMultiplier);
}

export function getPrimaryForwardWeapon(
    weapons: WeaponsState | undefined,
    gameData: GameDataInterface,
): WeaponData | undefined {
    for (const [id, state] of weapons ?? []) {
        if (state.count <= 0) continue;
        const weapon = gameData.data.Weapon.getCached(id);
        if (!weapon || weapon.type === "BayWeaponData") continue;
        const guidance = "guidance" in weapon ? weapon.guidance : undefined;
        if (guidance === "turret" || guidance === "beamTurret" || guidance === "guided"
            || guidance === "rearQuadrant" || guidance === "pointDefense" || guidance === "pointDefenseBeam") {
            continue;
        }
        return weapon;
    }
    return undefined;
}

export function calculateLeadAimAngle(
    sourcePosition: Position,
    sourceVelocity: Vector,
    targetPosition: Position,
    targetVelocity: Vector,
    weaponData?: WeaponData,
): Angle {
    if (!weaponData || weaponData.type === "BeamWeaponData") {
        return targetPosition.subtract(sourcePosition).angle;
    }
    const physicsSpeed = "physics" in weaponData && typeof weaponData.physics === "object"
        && weaponData.physics !== null && "speed" in weaponData.physics
        && typeof weaponData.physics.speed === "number"
        ? weaponData.physics.speed
        : undefined;
    const shotSpeed = weaponData.shotSpeed ?? physicsSpeed ?? 300;
    if (!(shotSpeed > 0)) {
        return targetPosition.subtract(sourcePosition).angle;
    }
    return firstOrderWithFallback(
        sourcePosition,
        sourceVelocity,
        targetPosition,
        targetVelocity,
        shotSpeed,
    );
}

export type CombatTactic =
    | "dogfight"   // Fast interceptors / fighters: strafe passes and breakaway
    | "skirmish"   // Long-range beam escorts: standoff kiting, backpedal
    | "broadside"  // Heavy dreadnoughts / warships: steady platform, turret arcs
    | "defensive"; // Armed freighters & traders: hold formation, retreat

export function getShipCombatTactic(
    shipData: ShipData | undefined,
    weapons: WeaponsState | undefined,
    gameData: GameDataInterface,
): CombatTactic {
    if (!shipData) {
        return "dogfight";
    }
    const inherentAI = shipData.inherentAI;
    if (inherentAI === 1 || inherentAI === 2 || (shipData.cargoCapacity > 100 && shipData.maxGuns <= 2)) {
        return "defensive";
    }
    if (shipData.physics.mass >= 3000 || shipData.physics.turnRate < 1.2) {
        return "broadside";
    }
    const primary = getPrimaryForwardWeapon(weapons, gameData);
    const range = getEffectiveWeaponRange(weapons, gameData) ?? 600;
    if (primary?.type === "BeamWeaponData" || range >= 700) {
        return "skirmish";
    }
    return "dogfight";
}

export const FollowAI = new System({
    name: 'FollowAndShootAI',
    during: [FollowAIPhase],
    args: [MovementStateComponent, MovementPhysicsComponent, TargetComponent,
        FollowComponent, Entities, MultiplayerData, PlatformResource,
        Optional(WeaponsStateComponent), GameDataResource,
        Optional(ShipDataComponent),
        Optional(NpcFleeComponent),
        Optional(DestructionStartedComponent),
        Optional(ArmorComponent),
        Optional(JumpStateComponent),
        Optional(ConquestBotComponent),
        UUID] as const,
    step(movementState, physics, target, _follow, entities, multiplayer,
        platform, weapons, gameData, shipData, fleeing, destructionStarted,
        armor, jumpState, conquestBot, selfUuid) {
        if (platform === "node" && multiplayer.owner !== "server"
            || platform === "browser" && multiplayer.owner === "server") {
            return;
        }
        if (conquestBot && conquestBot.mode !== 'attack') {
            return;
        }
        if (destructionStarted || armor && armor.current <= 0) {
            movementState.turnTo = null;
            movementState.accelerating = 0;
            return;
        }
        if (jumpState || !target.target) {
            return;
        }
        const targetEntity = entities.get(target.target);
        if (isTargetInactive(targetEntity)) {
            target.target = undefined;
            movementState.turnTo = null;
            movementState.accelerating = 0;
            return;
        }
        const targetMovement = targetEntity!.components.get(MovementStateComponent);
        if (!targetMovement) {
            movementState.turnTo = null;
            movementState.accelerating = 0;
            return;
        }
        const toTarget = targetMovement.position.subtract(movementState.position);
        const distance = toTarget.length;
        const primaryWeapon = getPrimaryForwardWeapon(weapons, gameData);
        const effectiveRange = getEffectiveWeaponRange(weapons, gameData) ?? 600;
        const leadAngle = calculateLeadAimAngle(
            movementState.position,
            movementState.velocity,
            targetMovement.position,
            targetMovement.velocity,
            primaryWeapon,
        );
        const tactic = getShipCombatTactic(shipData, weapons, gameData);
        const standoffMultiplier = shipData
            ? getShipAIProfile(shipData).weaponStandoffMultiplier
            : 1;
        const baseStandoff = getCombatStandoff(weapons, gameData, standoffMultiplier);

        if (fleeing?.threat === target.target) {
            applyFlightCommand(movementState, fleeFromTarget(
                movementState, targetMovement, physics, { distance: fleeing.distance },
            ));
        } else if (!shipData) {
            // Legacy/minimal test entities without ShipDataComponent use the
            // station-keeping approach controller directly.
            const command = approachTarget(movementState, targetMovement, physics, {
                standoff: baseStandoff,
            });
            const isBraking = command.turnTo !== null
                && Math.abs(headingError(leadAngle, command.turnTo)) > Math.PI * 0.5;
            applyFlightCommand(movementState, {
                ...command,
                turnTo: isBraking
                    ? command.turnTo
                    : (distance <= effectiveRange * 1.1 ? leadAngle : (command.turnTo ?? leadAngle)),
            });
        } else if (tactic === "broadside") {
            // Capital ship / Carrier combat orbit: stay under power while keeping
            // 360° heavy turrets, missile tubes, and fighter bays in optimal range.
            const orbitRadius = Math.max(280, Math.min(480, baseStandoff));
            if (distance > orbitRadius * 1.35) {
                const err = Math.abs(headingError(movementState.rotation, leadAngle));
                setThrustHeading(movementState, leadAngle, err <= Math.PI * 0.35 ? 1 : 0);
            } else {
                const diffA = Math.abs(headingError(movementState.rotation, toTarget.angle.add(Math.PI * 0.5)));
                const diffB = Math.abs(headingError(movementState.rotation, toTarget.angle.subtract(Math.PI * 0.5)));
                const sign = diffA <= diffB ? 1 : -1;
                const spiralOffset = distance > orbitRadius * 1.05
                    ? Math.PI * 0.36
                    : distance < orbitRadius * 0.6
                        ? Math.PI * 0.66
                        : Math.PI * 0.48;
                setThrustHeading(movementState, toTarget.angle.add(sign * spiralOffset));
            }
        } else {
            // Active combat engagement for fighters, gunboats, destroyers, and cruisers
            const breakawayDist = Math.min(65, Math.max(46, effectiveRange * 0.25));
            const engagementDist = Math.max(effectiveRange * 1.25, baseStandoff * 1.45, 320);
            const bankSign = (fnv1a32(selfUuid) & 1) === 0 ? 1 : -1;

            if (distance < breakawayDist) {
                setThrustHeading(movementState, leadAngle.add(bankSign * Math.PI * 0.55));
            } else if (distance <= engagementDist) {
                const aimError = Math.abs(headingError(movementState.rotation, leadAngle));
                const relVel = movementState.velocity.subtract(targetMovement.velocity);
                const closingSpeed = distance > 0
                    ? (relVel.x * toTarget.x + relVel.y * toTarget.y) / distance
                    : 0;
                const desiredMinRange = tactic === "dogfight"
                    ? Math.max(85, effectiveRange * 0.42)
                    : Math.max(130, baseStandoff * 0.65);
                const throttle = aimError <= Math.PI * 0.35
                    && (distance > desiredMinRange || closingSpeed < physics.maxVelocity * 0.25)
                    ? 1 : 0;
                setThrustHeading(movementState, leadAngle, throttle);
            } else {
                const command = approachTarget(movementState, targetMovement, physics, {
                    standoff: Math.max(110, baseStandoff * 0.65),
                });
                setThrustHeading(movementState, command.turnTo ?? leadAngle, command.accelerating);
            }
        }

        if (movementState.turnTo === null && !movementState.turnBack) {
            movementState.turning = 0;
        }
    },
});

export type OrdnanceTier = 'primary' | 'light-secondary' | 'heavy-secondary' | 'bay';

export function classifyWeaponOrdnanceTier(weaponData: WeaponData): OrdnanceTier {
    if (weaponData.type === 'BayWeaponData') {
        return 'bay';
    }
    const guidance = 'guidance' in weaponData ? weaponData.guidance : undefined;
    if (guidance === 'pointDefense' || guidance === 'pointDefenseBeam') {
        return 'primary';
    }
    const isSecondaryOrMissile = weaponData.fireGroup === 'secondary'
        || guidance === 'guided'
        || guidance === 'rocket'
        || guidance === 'freefallBomb';
    if (!isSecondaryOrMissile) {
        return 'primary';
    }
    const shotDamage = (weaponData.damage?.shield ?? 0) + (weaponData.damage?.armor ?? 0);
    return shotDamage >= 65 ? 'heavy-secondary' : 'light-secondary';
}

export interface TargetOrdnanceThreatInput {
    selfTotalHp: number;
    selfHealthRatio: number;
    targetShipId?: string;
    targetBotTier?: number;
    targetStrength?: number;
    targetTotalHp: number;
    targetHasHeavyOrSecondaryWeapons: boolean;
    targetFiringSecondaryAtSelf: boolean;
    personallyProvoked: boolean;
    damageDealtToSelf: number;
    totalDamageDealtByTarget: number;
    legalRecord?: number;
    crimeTolerance?: number;
    isClassifiedTarget: boolean;
}

export interface TargetOrdnanceThreatAssessment {
    threatScore: number;
    allowLightSecondary: boolean;
    allowHeavySecondary: boolean;
    allowBayLaunch: boolean;
}

/**
 * Evaluates whether an NPC is justified in expending limited secondary missiles,
 * torpedoes, or carrier fighter wings against its current target.
 */
export function evaluateTargetThreatForOrdnance(
    input: TargetOrdnanceThreatInput,
): TargetOrdnanceThreatAssessment {
    if (!input.isClassifiedTarget) {
        return {
            threatScore: 10,
            allowLightSecondary: true,
            allowHeavySecondary: true,
            allowBayLaunch: true,
        };
    }

    const hullTier = estimateHullCombatTier(input.targetShipId, input.targetBotTier);
    let capabilityScore = 0;
    if (hullTier >= 4 || input.targetTotalHp >= 600 || (input.targetStrength ?? 0) >= 75) {
        capabilityScore = 3.0;
    } else if (hullTier >= 2 || input.targetTotalHp >= 260 || (input.targetStrength ?? 0) >= 35) {
        capabilityScore = 1.65;
    } else if (hullTier === 1 || input.targetTotalHp >= 195 || (input.targetStrength ?? 0) >= 20) {
        capabilityScore = 0.75;
    } else {
        capabilityScore = 0.0;
    }
    if (input.targetHasHeavyOrSecondaryWeapons) {
        capabilityScore += 0.45;
    }

    const incomingOrdnanceScore = input.targetFiringSecondaryAtSelf ? 2.6 : 0;

    const damageFractionToSelf = input.selfTotalHp > 0
        ? input.damageDealtToSelf / input.selfTotalHp
        : 0;
    let aggressionScore = 0;
    if (damageFractionToSelf >= 0.40 || input.damageDealtToSelf >= 120) {
        aggressionScore = 2.7;
    } else if (damageFractionToSelf >= 0.20 || input.damageDealtToSelf >= 55) {
        aggressionScore = 1.6;
    } else if (input.personallyProvoked && (damageFractionToSelf >= 0.08 || input.damageDealtToSelf >= 25)) {
        aggressionScore = 0.65;
    }
    if (input.totalDamageDealtByTarget >= 300) {
        aggressionScore = Math.max(aggressionScore, 2.6);
    } else if (input.totalDamageDealtByTarget >= 150) {
        aggressionScore = Math.max(aggressionScore, 1.5);
    }

    let criminalScore = 0;
    if (input.legalRecord !== undefined && input.legalRecord < 0) {
        const rung = legalStatusIndex(input.legalRecord, input.crimeTolerance ?? 20);
        if (rung >= 8) {
            criminalScore = 2.8;
        } else if (rung >= 6) {
            criminalScore = 1.7;
        } else if (rung >= 5) {
            criminalScore = 0.75;
        }
    }

    const survivalScore = input.personallyProvoked
        && input.selfHealthRatio < 0.42
        && input.damageDealtToSelf > 0
        ? 1.8
        : 0;

    const threatScore = capabilityScore
        + incomingOrdnanceScore
        + aggressionScore
        + criminalScore
        + survivalScore;

    const bystanderSmallShipHoldback = capabilityScore < 1.5
        && !input.personallyProvoked
        && input.damageDealtToSelf <= 0
        && !input.targetFiringSecondaryAtSelf
        && criminalScore < 1.5
        && input.totalDamageDealtByTarget < 150;

    return {
        threatScore,
        allowLightSecondary: !bystanderSmallShipHoldback && threatScore >= 1.5,
        allowHeavySecondary: !bystanderSmallShipHoldback && threatScore >= 2.6,
        allowBayLaunch: !bystanderSmallShipHoldback && threatScore >= 1.5,
    };
}

export function shouldNpcFireWeaponAtTarget(
    weaponData: WeaponData,
    threat: TargetOrdnanceThreatAssessment,
): boolean {
    const tier = classifyWeaponOrdnanceTier(weaponData);
    switch (tier) {
        case 'primary':
            return true;
        case 'light-secondary':
            return threat.allowLightSecondary;
        case 'heavy-secondary':
            return threat.allowHeavySecondary;
        case 'bay':
            return threat.allowBayLaunch;
    }
}

function canWeaponBearOnTarget(
    weaponData: Exclude<WeaponData, { type: 'BayWeaponData' }>,
    movement: MovementState,
    targetMovement: MovementState,
    targetDistance: number | undefined,
    directAngleDiff: number,
): boolean {
    const guidance = 'guidance' in weaponData ? weaponData.guidance : undefined;
    switch (guidance) {
        case 'turret':
        case 'beamTurret':
            return true;
        case 'guided':
            return weaponData.exitType === 'turret' || directAngleDiff <= Math.PI * 0.36;
        case 'frontQuadrant':
            return directAngleDiff < Math.PI / 4;
        case 'sidesQuadrant':
            return directAngleDiff >= Math.PI / 4 && directAngleDiff <= (3 * Math.PI) / 4;
        case 'rearQuadrant':
            return directAngleDiff > Math.PI * 0.65;
        default: {
            const aimAngle = calculateLeadAimAngle(
                movement.position, movement.velocity,
                targetMovement.position, targetMovement.velocity,
                weaponData,
            );
            const angleDiff = Math.abs(movement.rotation.distanceTo(aimAngle).angle);
            const maxArc = weaponData.type === 'BeamWeaponData'
                ? 0.12
                : guidance === 'rocket' ? 0.34 : 0.26;
            const targetAngularRadius = targetDistance && targetDistance > 0
                ? Math.min(0.32, 28 / targetDistance)
                : 0;
            return angleDiff <= Math.max(maxArc, targetAngularRadius);
        }
    }
}

export const ShootAllWeaponsAI = new System({
    name: 'ShootAllWeaponsAI',
    during: [ShootAllWeaponsAIPhase],
    args: [WeaponsStateComponent, GameDataResource, TargetComponent,
        Optional(MovementStateComponent), ShootAllWeaponsComponent,
        Entities, MultiplayerData,
        PlatformResource, Optional(DestructionStartedComponent),
        Optional(ArmorComponent), Optional(NpcFleeComponent),
        Optional(ConquestBotComponent), UUID, Optional(ShieldComponent),
        Optional(ShipComponent), Optional(ShipDataComponent),
        Optional(GovtComponent), Optional(GovernmentRelationResource),
        Optional(ProvocationResource)] as const,
    step(weapons, gameData, target, movement, _shoot, entities, multiplayer,
        platform, destructionStarted, armor, _fleeing, conquestBot, selfUuid,
        selfShield, _selfShip, selfShipData, selfGovt, relationStore, provocations) {
        if (platform === "node" && multiplayer.owner !== "server"
            || platform === "browser" && multiplayer.owner === "server") {
            return;
        }
        if (conquestBot && conquestBot.mode !== 'attack') {
            return;
        }
        if (destructionStarted || armor && armor.current <= 0) {
            stopAllWeapons(weapons, true);
            return;
        }
        const targetUuid = target.target;
        if (targetUuid && isTargetInactive(entities.get(targetUuid))) {
            target.target = undefined;
        }
        const targetEntity = target.target
            ? entities.get(target.target)
            : undefined;
        const targetMovement = targetEntity?.components
            .get(MovementStateComponent);
        const targetDistance = movement && targetMovement
            ? targetMovement.position.subtract(movement.position).length
            : undefined;

        let threatAssessment: TargetOrdnanceThreatAssessment = {
            threatScore: 10,
            allowLightSecondary: true,
            allowHeavySecondary: true,
            allowBayLaunch: true,
        };
        if (targetEntity && target.target) {
            const targetShip = targetEntity.components.get(ShipComponent);
            const targetShipData = targetEntity.components.get(ShipDataComponent);
            const targetShield = targetEntity.components.get(ShieldComponent);
            const targetArmor = targetEntity.components.get(ArmorComponent);
            const targetPlayerState = targetEntity.components.get(PlayerStateComponent);
            const targetBot = targetEntity.components.get(ConquestBotComponent);
            const targetWeapons = targetEntity.components.get(WeaponsStateComponent);
            const isClassifiedTarget = Boolean(
                targetShip || targetShipData || targetShield
                || targetArmor || targetPlayerState || targetBot,
            );
            let targetHasHeavyOrSecondaryWeapons = Boolean(targetWeapons && targetWeapons.size >= 3);
            let targetFiringSecondaryAtSelf = false;
            for (const [wId, wState] of targetWeapons ?? []) {
                const wData = gameData.data.Weapon.getCached(wId);
                if (!wData || classifyWeaponOrdnanceTier(wData) === 'primary') continue;
                targetHasHeavyOrSecondaryWeapons = true;
                if (wState.firing && (!wState.target || wState.target === selfUuid)) {
                    targetFiringSecondaryAtSelf = true;
                }
            }
            const selfMaxHp = (selfShield?.max ?? selfShipData?.physics.shield ?? 0)
                + (armor?.max ?? selfShipData?.physics.armor ?? 0);
            const selfCurHp = (selfShield?.current ?? selfShipData?.physics.shield ?? 0)
                + (armor?.current ?? selfShipData?.physics.armor ?? 0);
            const selfHealthRatio = selfMaxHp > 0 ? selfCurHp / selfMaxHp : 1;
            const targetTotalHp = (targetShield?.max ?? targetShipData?.physics.shield ?? 0)
                + (targetArmor?.max ?? targetShipData?.physics.armor ?? 0);
            const personallyProvoked = provocations
                ? isPersonallyProvoked(provocations, selfUuid, target.target)
                : false;
            const damageDealtToSelf = provocations
                ?.damageByVictimAttacker.get(`${selfUuid}:${target.target}`)?.damage ?? 0;
            let totalDamageDealtByTarget = 0;
            if (provocations) {
                const suffix = `:${target.target}`;
                for (const [k, acc] of provocations.damageByVictimAttacker) {
                    if (k.endsWith(suffix)) totalDamageDealtByTarget += acc.damage;
                }
            }
            const govtData = (targetPlayerState && selfGovt && relationStore)
                ? relationStore.getCached(selfGovt.id)
                : undefined;
            threatAssessment = evaluateTargetThreatForOrdnance({
                selfTotalHp: selfMaxHp,
                selfHealthRatio,
                targetShipId: targetShip?.id ?? targetShipData?.id ?? targetPlayerState?.shipId,
                targetBotTier: targetBot?.tier,
                targetStrength: targetShipData?.strength,
                targetTotalHp,
                targetHasHeavyOrSecondaryWeapons,
                targetFiringSecondaryAtSelf,
                personallyProvoked,
                damageDealtToSelf,
                totalDamageDealtByTarget,
                legalRecord: govtData && targetPlayerState
                    ? recordFor(targetPlayerState.legalRecords, govtData.id, govtData)
                    : undefined,
                crimeTolerance: govtData ? (govtData.crimeTolerance ?? 20) : undefined,
                isClassifiedTarget,
            });
        }

        const directAngleDiff = movement && targetMovement
            ? Math.abs(movement.rotation.distanceTo(
                targetMovement.position.subtract(movement.position).angle).angle)
            : 0;

        for (const [id, weapon] of weapons) {
            const weaponData = gameData.data.Weapon.getCached(id);
            if (weaponData == null) continue;
            if (weapon.target !== target.target) weapon.target = target.target;

            if (weaponData.type === 'BayWeaponData') {
                const nextFiring = Boolean(
                    target.target && threatAssessment.allowBayLaunch
                    && (targetDistance === undefined || targetDistance <= 1_800),
                );
                if (weapon.firing !== nextFiring) weapon.firing = nextFiring;
                continue;
            }

            const pointDefense = weaponData.guidance === 'pointDefense'
                || weaponData.guidance === 'pointDefenseBeam';
            const range = weaponRange(weaponData);
            const inRange = pointDefense || range === undefined
                || targetDistance === undefined || targetDistance <= range;
            if (!target.target || !inRange) {
                if (weapon.firing) weapon.firing = false;
                continue;
            }
            if (pointDefense) {
                if (!weapon.firing) weapon.firing = true;
                continue;
            }
            if (!shouldNpcFireWeaponAtTarget(weaponData, threatAssessment)) {
                if (weapon.firing) weapon.firing = false;
                continue;
            }

            const canBear = !movement || !targetMovement
                || canWeaponBearOnTarget(weaponData, movement, targetMovement, targetDistance, directAngleDiff);
            if (weapon.firing !== canBear) {
                weapon.firing = canBear;
            }
        }
    },
});

export const DeathAISystem = new System({
    name: 'DeathAISystem',
    during: [DeathAIPhase],
    events: [DeathEvent],
    args: [Entities, UUID, DeathAIComponent, MultiplayerData,
        PlatformResource] as const,
    step(entities, uuid, _death, multiplayer, platform) {
        if (platform === "node" && multiplayer.owner !== "server"
            || platform === "browser" && multiplayer.owner === "server") {
            return;
        }
        entities.delete(uuid);
    },
});

/**
 * Shared combat fighter AI plugin (`FollowAI`, `ShootAllWeaponsAI`, `DeathAISystem`).
 * Runs for server-owned NPCs on the server AND client-owned bay fighters on the
 * browser, without pulling server-only spawning/wandering/purpose/miner AI into
 * the browser bundle.
 */
export const BayFighterAIPlugin: Plugin = {
    name: 'BayFighterAIPlugin',
    build(world) {
        addNpcAIPhases(world);
        world.addSystem(FollowAI);
        world.addSystem(ShootAllWeaponsAI);
        world.addSystem(DeathAISystem);
    },
    remove(world) {
        world.removeSystem(DeathAISystem);
        world.removeSystem(ShootAllWeaponsAI);
        world.removeSystem(FollowAI);
    },
};
