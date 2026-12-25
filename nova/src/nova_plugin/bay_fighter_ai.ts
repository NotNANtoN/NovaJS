import { GameDataInterface } from "novadatainterface/GameDataInterface";
import { ShipData } from "novadatainterface/ShipData";
import { WeaponData } from "novadatainterface/WeaponData";
import { Entities, GetEntity, UUID } from "nova_ecs/arg_types";
import { Angle } from "nova_ecs/datatypes/angle";
import { Position } from "nova_ecs/datatypes/position";
import { Vector } from "nova_ecs/datatypes/vector";
import { Entity } from "nova_ecs/entity";
import { EntityMap } from "nova_ecs/entity_map";
import { Optional } from "nova_ecs/optional";
import { Plugin } from "nova_ecs/plugin";
import {
    MovementPhysicsComponent,
    MovementState,
    MovementStateComponent,
} from "nova_ecs/plugins/movement_plugin";
import { MultiplayerData } from "nova_ecs/plugins/multiplayer_plugin";
import { TimeResource } from "nova_ecs/plugins/time_plugin";
import { System } from "nova_ecs/system";
import {
    clearContextRings,
    evaluateCombatTacticSteering,
    getAiManeuverState,
    headingFromVector,
    SCRATCH_DANGER_RING,
    SCRATCH_INTEREST_RING,
    SCRATCH_STEERING_RESULT,
    wrappedDelta,
} from "./ai_steering";
import {
    ArenaProtectionComponent,
    isBlockedByArenaProtection,
    resolveEffectiveAttackerTier,
} from "./arena_protection_component";
import { DeathEvent } from "./death_plugin";
import { DestructionStartedComponent } from "./destruction_state";
import { HiredEscortComponent } from "./escort_plugin";
import {
    isAngleInTurretBlindSpot,
    OwnerComponent,
} from "./fire_weapon_plugin";
import { approachTarget, fleeFromTarget, headingError } from "./flight_controller";
import { GameDataResource } from "./game_data_resource";
import { firstOrderWithFallback } from "./guidance";
import { ArmorComponent } from "./health_plugin";
import { JumpStateComponent } from "./jump_plugin";
import { LandingStateComponent } from "./landing_state";
import {
    addNpcAIPhases,
    DeathAIComponent,
    DeathAIPhase,
    FollowAIPhase,
    FollowComponent,
    NpcFleeComponent,
    ShootAllWeaponsAIPhase,
    ShootAllWeaponsComponent,
} from "./npc_components";
import { PlatformResource } from "./platform_plugin";
import {
    applyFlightCommand,
    isTargetInactive,
    setThrustHeading,
    stopAllWeapons,
} from "./ship_actions";
import { getShipAIProfile } from "./ship_ai_profile";
import { ShipDataComponent } from "./ship_plugin";
import { TargetComponent } from "./target_component";
import { WeaponsState, WeaponsStateComponent } from "./weapons_state";

export const DEFAULT_COMBAT_STANDOFF = 250;

export function resolveEntityFleetOwner(
    entities: EntityMap,
    entity: Entity | undefined,
): string | undefined {
    if (!entity) {
        return undefined;
    }
    const direct = entity.components.get(OwnerComponent)?.owner
        ?? entity.components.get(HiredEscortComponent)?.ownerUuid;
    if (!direct) {
        return undefined;
    }
    const parent = entities.get(direct);
    return parent?.components.get(OwnerComponent)?.owner
        ?? parent?.components.get(HiredEscortComponent)?.ownerUuid
        ?? direct;
}

export function isTargetBlockedByArenaProtectionForAttacker(
    entities: EntityMap,
    attackerEntity: Entity,
    targetEntity: Entity | undefined,
): boolean {
    const prot = targetEntity?.components.get(ArenaProtectionComponent);
    if (!prot?.spawnProtected) {
        return false;
    }
    if (prot.safeOrbit) {
        return true;
    }
    return isBlockedByArenaProtection(resolveEffectiveAttackerTier(entities, attackerEntity), true);
}

export function isSameFleetOwner(
    selfUuid: string,
    selfOwnerUuid: string | undefined,
    otherUuid: string,
    otherOwnerUuid: string | undefined,
): boolean {
    if (otherOwnerUuid === selfUuid) {
        return true;
    }
    if (selfOwnerUuid !== undefined && (otherUuid === selfOwnerUuid || otherOwnerUuid === selfOwnerUuid)) {
        return true;
    }
    return false;
}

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
    let bestWeapon: WeaponData | undefined;
    let bestScore = -Infinity;
    for (const [id, state] of weapons ?? []) {
        if (state.count <= 0) continue;
        const weapon = gameData.data.Weapon.getCached(id);
        if (!weapon || weapon.type === "BayWeaponData") continue;
        const guidance = "guidance" in weapon ? weapon.guidance : undefined;
        if (guidance === "turret" || guidance === "beamTurret" || guidance === "guided"
            || guidance === "rearQuadrant" || guidance === "pointDefense" || guidance === "pointDefenseBeam") {
            continue;
        }
        const dmg = Math.max(0, (weapon.damage?.shield ?? 0) + (weapon.damage?.armor ?? 0));
        const reloadSec = Math.max(0.08, (weapon.reload || 500) / 1_000);
        const dps = (dmg / reloadSec) * state.count;
        const primaryBonus = weapon.fireGroup === "primary" ? 1_000 : 0;
        const miningPenalty = (weapon.name ?? '').toLowerCase().includes('mining') ? -500 : 0;
        const score = primaryBonus + miningPenalty + dps;
        if (score > bestScore) {
            bestScore = score;
            bestWeapon = weapon;
        }
    }
    return bestWeapon;
}

export function calculateLeadAimAngle(
    sourcePosition: Position,
    sourceVelocity: Vector,
    targetPosition: Position,
    targetVelocity: Vector,
    weaponData?: WeaponData,
): Angle {
    const dx = wrappedDelta(sourcePosition.x, targetPosition.x);
    const dy = wrappedDelta(sourcePosition.y, targetPosition.y);
    if (!weaponData || weaponData.type === "BeamWeaponData") {
        return new Angle(headingFromVector(dx, dy));
    }
    const physicsSpeed = "physics" in weaponData && typeof weaponData.physics === "object"
        && weaponData.physics !== null && "speed" in weaponData.physics
        && typeof weaponData.physics.speed === "number"
        ? weaponData.physics.speed
        : undefined;
    const shotSpeed = weaponData.shotSpeed ?? physicsSpeed ?? 300;
    if (!(shotSpeed > 0)) {
        return new Angle(headingFromVector(dx, dy));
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
    forceAggressive = false,
): CombatTactic {
    if (!shipData) {
        return "dogfight";
    }
    const inherentAI = shipData.inherentAI;
    if (!forceAggressive && (inherentAI === 1 || inherentAI === 2 || (shipData.cargoCapacity > 100 && shipData.maxGuns <= 2))) {
        return "defensive";
    }
    if (shipData.physics.mass >= 3000 || shipData.physics.turnRate < 1.2) {
        return "broadside";
    }
    const primary = getPrimaryForwardWeapon(weapons, gameData);
    if (primary?.type === "BeamWeaponData") {
        return "skirmish";
    }
    if (shipData.physics.mass < 250 && shipData.physics.turnRate >= 3.0) {
        return "dogfight";
    }
    const range = getEffectiveWeaponRange(weapons, gameData) ?? 600;
    if (range >= 700) {
        return "skirmish";
    }
    return "dogfight";
}

function canBayWeaponBearOnTarget(
    weaponData: Exclude<WeaponData, { type: 'BayWeaponData' }>,
    movement: MovementState,
    targetMovement: MovementState,
    targetDistance: number | undefined,
    directAimAngle: Angle,
    directAngleDiff: number,
): boolean {
    const guidance = 'guidance' in weaponData ? weaponData.guidance : undefined;
    switch (guidance) {
        case 'turret':
        case 'beamTurret':
            return !isAngleInTurretBlindSpot(
                movement.rotation,
                directAimAngle,
                weaponData.turretBlindSpots,
            );
        case 'guided':
            if (weaponData.exitType === 'turret') {
                return !isAngleInTurretBlindSpot(
                    movement.rotation,
                    directAimAngle,
                    weaponData.turretBlindSpots,
                );
            }
            return directAngleDiff <= Math.PI * 0.36;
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
                : guidance === 'rocket'
                    ? 0.34
                    : 0.26;
            const targetAngularRadius = targetDistance && targetDistance > 0
                ? Math.min(0.32, 28 / targetDistance)
                : 0;
            return angleDiff <= Math.max(maxArc, targetAngularRadius);
        }
    }
}

export const BayFollowAI = new System({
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
        Optional(LandingStateComponent),
        UUID,
        GetEntity,
        Optional(TimeResource)] as const,
    step(movementState, physics, target, _follow, entities, multiplayer,
        platform, weapons, gameData, shipData, fleeing, destructionStarted,
        armor, jumpState, landingState, selfUuid, selfEntity, time) {
        if (platform === "node" && multiplayer.owner !== "server"
            || platform === "browser" && multiplayer.owner === "server") {
            return;
        }
        if (destructionStarted || (armor && armor.current <= 0)) {
            movementState.turnTo = null;
            movementState.accelerating = 0;
            return;
        }
        if (jumpState || landingState?.phase === 'descending' || !target.target) {
            return;
        }
        const selfOwnerUuid = resolveEntityFleetOwner(entities, selfEntity);
        const targetEntity = entities.get(target.target);
        const targetOwnerUuid = resolveEntityFleetOwner(entities, targetEntity);
        if (
            isTargetInactive(targetEntity)
            || isSameFleetOwner(selfUuid, selfOwnerUuid, target.target, targetOwnerUuid)
            || isTargetBlockedByArenaProtectionForAttacker(entities, selfEntity, targetEntity)
        ) {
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

        const toTargetX = wrappedDelta(movementState.position.x, targetMovement.position.x);
        const toTargetY = wrappedDelta(movementState.position.y, targetMovement.position.y);
        const distance = Math.hypot(toTargetX, toTargetY);
        const toTargetAngleRad = headingFromVector(toTargetX, toTargetY);
        const primaryWeapon = getPrimaryForwardWeapon(weapons, gameData);
        const effectiveRange = getEffectiveWeaponRange(weapons, gameData) ?? 600;
        const leadAngle = calculateLeadAimAngle(
            movementState.position,
            movementState.velocity,
            targetMovement.position,
            targetMovement.velocity,
            primaryWeapon,
        );
        const tactic = getShipCombatTactic(shipData, weapons, gameData, false);
        const standoffMultiplier = shipData
            ? getShipAIProfile(shipData).weaponStandoffMultiplier
            : 1;
        const baseStandoff = getCombatStandoff(weapons, gameData, standoffMultiplier);

        if (fleeing?.threat === target.target) {
            applyFlightCommand(movementState, fleeFromTarget(
                movementState, targetMovement, physics, { distance: fleeing.distance },
            ));
        } else if (!shipData) {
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
        } else {
            const maneuverState = getAiManeuverState(selfEntity, selfUuid);
            const nowMs = time ? time.time : (maneuverState.virtualNowMs += 16.67);
            const shipMass = shipData.physics.mass ?? 100;
            clearContextRings(SCRATCH_INTEREST_RING, SCRATCH_DANGER_RING);

            const relVx = movementState.velocity.x - targetMovement.velocity.x;
            const relVy = movementState.velocity.y - targetMovement.velocity.y;
            const closingSpeed = distance > 1e-4
                ? (relVx * toTargetX + relVy * toTargetY) / distance
                : 0;

            const steered = evaluateCombatTacticSteering({
                tactic,
                selfUuid,
                state: maneuverState,
                nowMs,
                toTargetX,
                toTargetY,
                distance,
                toTargetAngleRad,
                leadAngleRad: leadAngle.angle,
                currentHeadingRad: movementState.rotation.angle,
                closingSpeed,
                maxVelocity: physics.maxVelocity,
                effectiveRange,
                baseStandoff,
                shipMass,
                hasFixedForwardPrimary: Boolean(primaryWeapon),
                interest: SCRATCH_INTEREST_RING,
                danger: SCRATCH_DANGER_RING,
                out: SCRATCH_STEERING_RESULT,
            });
            setThrustHeading(movementState, new Angle(steered.headingRad), steered.throttle);
        }

        if (movementState.turnTo === null && !movementState.turnBack) {
            movementState.turning = 0;
        }
    },
});

export const BayShootAllWeaponsAI = new System({
    name: 'ShootAllWeaponsAI',
    during: [ShootAllWeaponsAIPhase],
    args: [WeaponsStateComponent, GameDataResource, TargetComponent,
        Optional(MovementStateComponent), ShootAllWeaponsComponent,
        Entities, MultiplayerData, PlatformResource,
        Optional(DestructionStartedComponent),
        Optional(ArmorComponent),
        Optional(JumpStateComponent),
        Optional(LandingStateComponent),
        UUID,
        GetEntity] as const,
    step(weapons, gameData, target, movement, _shoot, entities, multiplayer,
        platform, destructionStarted, armor, jumpState, landingState,
        selfUuid, selfEntity) {
        if (platform === "node" && multiplayer.owner !== "server"
            || platform === "browser" && multiplayer.owner === "server") {
            return;
        }
        if (destructionStarted || (armor && armor.current <= 0) || jumpState
            || landingState?.phase === 'descending') {
            stopAllWeapons(weapons, true);
            return;
        }
        const selfOwnerUuid = resolveEntityFleetOwner(entities, selfEntity);
        const targetUuid = target.target;
        const targetEntity = targetUuid ? entities.get(targetUuid) : undefined;
        if (
            !targetUuid
            || isTargetInactive(targetEntity)
            || isSameFleetOwner(selfUuid, selfOwnerUuid, targetUuid, resolveEntityFleetOwner(entities, targetEntity))
            || isTargetBlockedByArenaProtectionForAttacker(entities, selfEntity, targetEntity)
        ) {
            stopAllWeapons(weapons, true);
            return;
        }
        const targetMovement = targetEntity?.components.get(MovementStateComponent);
        const toTargetX = movement && targetMovement
            ? wrappedDelta(movement.position.x, targetMovement.position.x)
            : 0;
        const toTargetY = movement && targetMovement
            ? wrappedDelta(movement.position.y, targetMovement.position.y)
            : 0;
        const targetDistance = movement && targetMovement
            ? Math.hypot(toTargetX, toTargetY)
            : undefined;
        const directAimAngle = movement && targetMovement
            ? new Angle(headingFromVector(toTargetX, toTargetY))
            : new Angle(0);
        const directAngleDiff = movement && targetMovement
            ? Math.abs(movement.rotation.distanceTo(directAimAngle).angle)
            : 0;

        for (const [id, weapon] of weapons) {
            const weaponData = gameData.data.Weapon.getCached(id);
            if (weaponData == null) continue;
            if (weapon.target !== targetUuid) weapon.target = targetUuid;

            if (weaponData.type === 'BayWeaponData') {
                const nextFiring = Boolean(targetDistance === undefined || targetDistance <= 1_800);
                if (weapon.firing !== nextFiring) weapon.firing = nextFiring;
                continue;
            }

            const pointDefense = weaponData.guidance === 'pointDefense'
                || weaponData.guidance === 'pointDefenseBeam';
            const range = weaponRange(weaponData);
            const inRange = pointDefense || range === undefined
                || targetDistance === undefined || targetDistance <= range;
            if (!inRange) {
                if (weapon.firing) weapon.firing = false;
                continue;
            }
            if (pointDefense) {
                if (!weapon.firing) weapon.firing = true;
                continue;
            }

            const canBear = !movement || !targetMovement
                || canBayWeaponBearOnTarget(
                    weaponData,
                    movement,
                    targetMovement,
                    targetDistance,
                    directAimAngle,
                    directAngleDiff,
                );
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
 * Browser-safe combat fighter AI plugin for client-owned bay fighters.
 * Has zero imports of server-only NPC AI, Conquest RL neural weights, or
 * bot simulation modules so `browser_bundle.js` stays lean.
 */
export const BayFighterAIPlugin: Plugin = {
    name: 'BayFighterAIPlugin',
    build(world) {
        addNpcAIPhases(world);
        world.addSystem(BayFollowAI);
        world.addSystem(BayShootAllWeaponsAI);
        world.addSystem(DeathAISystem);
    },
    remove(world) {
        world.removeSystem(DeathAISystem);
        world.removeSystem(BayShootAllWeaponsAI);
        world.removeSystem(BayFollowAI);
    },
};
