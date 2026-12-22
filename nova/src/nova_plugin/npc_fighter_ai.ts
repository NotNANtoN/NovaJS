import { GameDataInterface } from "novadatainterface/GameDataInterface";
import { ShipData } from "novadatainterface/ShipData";
import { WeaponData } from "novadatainterface/WeaponData";
import { ArgsToData, Entities, GetEntity, UUID } from "nova_ecs/arg_types";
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
import { TimeResource } from "nova_ecs/plugins/time_plugin";
import { Query } from "nova_ecs/query";
import { System } from "nova_ecs/system";
import {
    addAllySeparationHazard,
    addExplosionHazard,
    addProjectileHazard,
    clearContextRings,
    evaluateCombatTacticSteering,
    EXPLOSION_AVOID_BASE_RADIUS,
    getAiManeuverState,
    headingFromVector,
    SCRATCH_DANGER_RING,
    SCRATCH_INTEREST_RING,
    SCRATCH_STEERING_RESULT,
    wrappedDelta,
} from "./ai_steering";
import { CloakStateComponent } from "./cloaking_plugin";
import {
    ConquestBotComponent,
    ConquestBotState,
    estimateHullCombatTier,
    isBotRogue,
    isConquestMode,
    playerConquestFaction,
} from "./conquest_config";
import { ALIEN_GUARDIAN_GOVT, MEGA_SAFE_RADIUS } from "./mega_system_layout";
import { RealmModeResource } from "./realm";
import { DeathEvent, DisabledComponent, PlayerDeathComponent } from "./death_plugin";
import { DestructionStartedComponent } from "./destruction_state";
import {
    isAngleInTurretBlindSpot,
    OwnerComponent,
    SourceComponent,
} from "./fire_weapon_plugin";
import { approachTarget, fleeFromTarget, headingError } from "./flight_controller";
import { GameDataResource } from "./game_data_resource";
import {
    GovernmentRelationResource,
    GovernmentRelationStore,
} from "./govt_relations";
import { firstOrderWithFallback } from "./guidance";
import { ArmorComponent, ShieldComponent } from "./health_plugin";
import { JumpStateComponent } from "./jump_plugin";
import { LandingStateComponent } from "./landing_state";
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
import { isPersonallyProvoked, ProvocationResource, ProvocationState } from "./npc_hostility";
import { PlatformResource } from "./platform_plugin";
import { PlayerState, PlayerStateComponent } from "./player_state";
import { ProjectileComponent } from "./projectile_data";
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
const PROJECTILE_HAZARD_CULL_DIST_SQ = 750 * 750;

const NearbyProjectilesQuery = new Query([
    UUID,
    MovementStateComponent,
    ProjectileComponent,
    Optional(SourceComponent),
    Optional(OwnerComponent),
] as const, 'NpcAiNearbyProjectiles');

const NearbyShipsQuery = new Query([
    UUID,
    MovementStateComponent,
    ShipComponent,
    Optional(GovtComponent),
    Optional(DestructionStartedComponent),
    Optional(ShipDataComponent),
    Optional(ConquestBotComponent),
    Optional(PlayerStateComponent),
    Optional(PlayerDeathComponent),
    Optional(DisabledComponent),
    Optional(JumpStateComponent),
    Optional(CloakStateComponent),
] as const, 'NpcAiNearbyShips');

type NearbyShipRow = ArgsToData<[typeof NearbyShipsQuery]>[0][number];

function isNearbyShipUnavailable(row: NearbyShipRow): boolean {
    if (row[4] || row[8] || row[9] === true) {
        return true;
    }
    const jump = row[10];
    if (jump && (jump.phase === 'departing' || jump.phase === 'arriving')) {
        return true;
    }
    const cloak = row[11];
    if (cloak && cloak.cloaked && (cloak.alpha ?? 1) < 0.5) {
        return true;
    }
    return false;
}

function isFriendlyShipForAi(
    selfUuid: string,
    selfGovtId: number | undefined,
    selfBot: ConquestBotState | undefined,
    otherUuid: string,
    otherGovtId: number | undefined,
    otherBot: ConquestBotState | undefined,
    otherPlayer: PlayerState | undefined,
    otherShipId: string,
    relationStore: GovernmentRelationStore | undefined,
    provocations: ProvocationState | undefined,
    nowMs: number,
    isFfa = false,
): boolean {
    if (otherUuid === selfUuid) return false;
    if (isFfa) return false;
    if (isBotRogue(selfBot, nowMs) || isBotRogue(otherBot, nowMs)) {
        return false;
    }
    if (selfBot) {
        if (otherBot) {
            return selfBot.factionGovt === otherBot.factionGovt;
        }
        if (otherPlayer && isConquestMode(otherPlayer)) {
            const pFaction = playerConquestFaction(otherPlayer, otherShipId);
            if (pFaction !== selfBot.factionGovt) return false;
            if (provocations && isPersonallyProvoked(provocations, selfUuid, otherUuid)) {
                return false;
            }
            return true;
        }
    }
    if (selfGovtId !== undefined && otherGovtId !== undefined) {
        if (selfGovtId === otherGovtId) return true;
        return relationStore?.relation(selfGovtId, otherGovtId) === 'ally';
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
    // Agile light fighters/interceptors dogfight with strafe passes even with long-range blasters.
    if (shipData.physics.mass < 250 && shipData.physics.turnRate >= 3.0) {
        return "dogfight";
    }
    const range = getEffectiveWeaponRange(weapons, gameData) ?? 600;
    if (range >= 700) {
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
        Optional(LandingStateComponent),
        Optional(ConquestBotComponent),
        UUID,
        GetEntity,
        Optional(TimeResource),
        NearbyProjectilesQuery,
        NearbyShipsQuery,
        Optional(GovtComponent),
        Optional(GovernmentRelationResource),
        Optional(ProvocationResource),
        Optional(RealmModeResource)] as const,
    step(movementState, physics, target, _follow, entities, multiplayer,
        platform, weapons, gameData, shipData, fleeing, destructionStarted,
        armor, jumpState, landingState, conquestBot, selfUuid, selfEntity, time,
        nearbyProjectiles, nearbyShips, selfGovt, relationStore, provocations, realmMode) {
        const isFfa = realmMode === 'ffa' || realmMode === 'ffa_mega';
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
        if (jumpState || landingState?.phase === 'descending' || !target.target) {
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
        const tactic = getShipCombatTactic(
            shipData,
            weapons,
            gameData,
            selfGovt?.id === ALIEN_GUARDIAN_GOVT,
        );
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
        } else {
            const maneuverState = getAiManeuverState(selfEntity, selfUuid);
            const nowMs = time ? time.time : (maneuverState.virtualNowMs += 16.67);
            const selfX = movementState.position.x;
            const selfY = movementState.position.y;
            const selfVx = movementState.velocity.x;
            const selfVy = movementState.velocity.y;
            const shipMass = shipData.physics.mass ?? 100;
            const shipRadius = Math.min(60, Math.max(18, Math.sqrt(Math.max(1, shipMass)) * 1.4));

            clearContextRings(SCRATCH_INTEREST_RING, SCRATCH_DANGER_RING);

            // 1. Local hazard avoidance: incoming hostile projectiles (tca < 0.7s)
            // Hoist wrapped distance pre-cull BEFORE entity/component lookups for 60 Hz perf!
            for (let i = 0; i < nearbyProjectiles.length; i++) {
                const row = nearbyProjectiles[i];
                const projMov = row[1];
                const projDx = wrappedDelta(selfX, projMov.position.x);
                const projDy = wrappedDelta(selfY, projMov.position.y);
                if (projDx * projDx + projDy * projDy > PROJECTILE_HAZARD_CULL_DIST_SQ) {
                    continue;
                }
                const projSource = row[3];
                const projOwner = row[4]?.owner;
                if (projSource === selfUuid || projOwner === selfUuid) {
                    continue;
                }
                if (projSource) {
                    const srcEnt = entities.get(projSource);
                    if (srcEnt) {
                        const srcBot = srcEnt.components.get(ConquestBotComponent);
                        const srcGovt = srcEnt.components.get(GovtComponent);
                        const srcPlayer = srcEnt.components.get(PlayerStateComponent);
                        const srcShip = srcEnt.components.get(ShipComponent);
                        if (isFriendlyShipForAi(
                            selfUuid, selfGovt?.id, conquestBot,
                            projSource, srcGovt?.id, srcBot, srcPlayer, srcShip?.id ?? '',
                            relationStore, provocations, nowMs, isFfa,
                        )) {
                            continue;
                        }
                    }
                }
                addProjectileHazard(
                    SCRATCH_INTEREST_RING,
                    SCRATCH_DANGER_RING,
                    selfX,
                    selfY,
                    selfVx,
                    selfVy,
                    shipRadius,
                    projMov.position.x,
                    projMov.position.y,
                    projMov.velocity.x,
                    projMov.velocity.y,
                );
            }

            // 2. Local hazard avoidance: exploding ships & allied fleet separation (< 90u)
            for (let i = 0; i < nearbyShips.length; i++) {
                const row = nearbyShips[i];
                const otherUuid = row[0];
                if (otherUuid === selfUuid) continue;
                const otherMov = row[1];
                const otherShip = row[2];
                const otherGovt = row[3];
                const otherDying = row[4];
                const otherShipData = row[5];
                const otherBot = row[6];
                const otherPlayer = row[7];

                if (otherDying) {
                    const dyingMass = otherShipData?.physics.mass ?? 200;
                    const blastAvoid = otherShipData?.largeExplosion || dyingMass >= 800
                        ? EXPLOSION_AVOID_BASE_RADIUS + 120
                        : EXPLOSION_AVOID_BASE_RADIUS;
                    addExplosionHazard(
                        SCRATCH_INTEREST_RING,
                        SCRATCH_DANGER_RING,
                        selfX,
                        selfY,
                        otherMov.position.x,
                        otherMov.position.y,
                        blastAvoid,
                    );
                    continue;
                }

                if (isNearbyShipUnavailable(row)) {
                    continue;
                }

                if (otherUuid !== target.target && (
                    isFfa
                    || isFriendlyShipForAi(
                        selfUuid, selfGovt?.id, conquestBot,
                        otherUuid, otherGovt?.id, otherBot, otherPlayer, otherShip.id,
                        relationStore, provocations, nowMs, isFfa,
                    )
                )) {
                    addAllySeparationHazard(
                        SCRATCH_INTEREST_RING,
                        SCRATCH_DANGER_RING,
                        selfX,
                        selfY,
                        otherMov.position.x,
                        otherMov.position.y,
                    );
                }
            }

            const relVx = selfVx - targetMovement.velocity.x;
            const relVy = selfVy - targetMovement.velocity.y;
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

export function isDefensiveArcWeapon(weaponData: WeaponData): boolean {
    if (weaponData.type === 'BayWeaponData') return false;
    const guidance = 'guidance' in weaponData ? weaponData.guidance : undefined;
    if (
        guidance === 'turret'
        || guidance === 'beamTurret'
        || guidance === 'rearQuadrant'
        || guidance === 'pointDefense'
        || guidance === 'pointDefenseBeam'
    ) {
        return true;
    }
    return guidance === 'guided' && weaponData.exitType === 'turret';
}

function canWeaponBearOnTarget(
    weaponData: Exclude<WeaponData, { type: 'BayWeaponData' }>,
    movement: MovementState,
    targetMovement: MovementState,
    targetDistance: number | undefined,
    directAimAngle: Angle,
    directAngleDiff: number,
    arcMode: 'standard' | 'bot' | 'guardian' = 'standard',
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
            return directAngleDiff <= (
                arcMode === 'guardian'
                    ? Math.PI * 0.52
                    : arcMode === 'bot'
                        ? Math.PI * 0.42
                        : Math.PI * 0.36
            );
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
                ? (arcMode === 'guardian' ? 0.22 : arcMode === 'bot' ? 0.16 : 0.12)
                : guidance === 'rocket'
                    ? (arcMode === 'guardian' ? 0.42 : arcMode === 'bot' ? 0.38 : 0.34)
                    : (arcMode === 'guardian' ? 0.36 : arcMode === 'bot' ? 0.30 : 0.26);
            const targetAngularRadius = targetDistance && targetDistance > 0
                ? Math.min(0.32, 28 / targetDistance)
                : 0;
            return angleDiff <= Math.max(maxArc, targetAngularRadius);
        }
    }
}

interface SecondarySalvoWindow {
    burstUntil: number;
    nextSalvoAt: number;
}

const secondarySalvoTracker = new WeakMap<object, Map<string, SecondarySalvoWindow>>();
const LIGHT_SECONDARY_SALVO_COOLDOWN_MS = 1_200;
const HEAVY_SECONDARY_SALVO_COOLDOWN_MS = 2_400;
const SECONDARY_BURST_WINDOW_MS = 260;

function shouldHoldSecondaryForDiscipline(
    selfEntity: object,
    weaponId: string,
    weaponData: Exclude<WeaponData, { type: 'BayWeaponData' }>,
    tier: OrdnanceTier,
    selfMovement: MovementState | undefined,
    targetMovement: MovementState | undefined,
    targetShield: { current: number; max: number } | undefined,
    targetArmor: { current: number; max: number } | undefined,
    toTargetUx: number,
    toTargetUy: number,
    nowMs: number | undefined,
): boolean {
    if (tier !== 'light-secondary' && tier !== 'heavy-secondary') {
        return false;
    }
    // 1. Do not waste heavy torpedoes on a dying ship with < 15% armor & tiny remaining HP.
    if (
        tier === 'heavy-secondary'
        && targetArmor
        && targetArmor.max > 0
        && targetArmor.current / targetArmor.max < 0.15
        && targetArmor.current <= 40
        && (targetShield?.current ?? 0) <= 10
    ) {
        return true;
    }
    // 2. Do not fire slow unguided rockets at fast receding targets that outrun the projectile.
    const guidance = 'guidance' in weaponData ? weaponData.guidance : undefined;
    if (
        selfMovement
        && targetMovement
        && (guidance === 'rocket' || guidance === 'unguided' || guidance === 'freefallBomb')
    ) {
        const physicsSpeed = 'physics' in weaponData && typeof weaponData.physics === 'object'
            && weaponData.physics !== null && 'speed' in weaponData.physics
            && typeof weaponData.physics.speed === 'number'
            ? weaponData.physics.speed
            : undefined;
        const shotSpeed = weaponData.shotSpeed ?? physicsSpeed ?? 0;
        if (shotSpeed > 0) {
            const relVx = targetMovement.velocity.x - selfMovement.velocity.x;
            const relVy = targetMovement.velocity.y - selfMovement.velocity.y;
            const recedingSpeed = relVx * toTargetUx + relVy * toTargetUy;
            if (recedingSpeed >= shotSpeed * 0.85) {
                return true;
            }
        }
    }
    // 3. Salvo cooldown spacing (first shot fires immediately; subsequent volleys spaced cleanly).
    if (nowMs !== undefined) {
        let perWeapon = secondarySalvoTracker.get(selfEntity);
        if (!perWeapon) {
            perWeapon = new Map();
            secondarySalvoTracker.set(selfEntity, perWeapon);
        }
        const cooldownMs = tier === 'heavy-secondary'
            ? HEAVY_SECONDARY_SALVO_COOLDOWN_MS
            : LIGHT_SECONDARY_SALVO_COOLDOWN_MS;
        let window = perWeapon.get(weaponId);
        if (!window || nowMs < window.burstUntil - SECONDARY_BURST_WINDOW_MS) {
            window = {
                burstUntil: nowMs + SECONDARY_BURST_WINDOW_MS,
                nextSalvoAt: nowMs + cooldownMs,
            };
            perWeapon.set(weaponId, window);
            return false;
        }
        if (nowMs <= window.burstUntil) {
            return false;
        }
        if (nowMs < window.nextSalvoAt) {
            return true;
        }
        window.burstUntil = nowMs + SECONDARY_BURST_WINDOW_MS;
        window.nextSalvoAt = nowMs + cooldownMs;
    }
    return false;
}

/**
 * Quick zero-allocation ray/segment check against nearby friendly ships to
 * prevent AI from shooting straight through allied hulls.
 */
export function isFriendlyInLineOfFire(
    selfUuid: string,
    targetUuid: string,
    selfX: number,
    selfY: number,
    dirX: number,
    dirY: number,
    targetDistance: number,
    nearbyShips: readonly NearbyShipRow[],
    selfGovtId: number | undefined,
    selfBot: ConquestBotState | undefined,
    relationStore: GovernmentRelationStore | undefined,
    provocations: ProvocationState | undefined,
    nowMs: number,
    isFfa = false,
): boolean {
    if (isFfa || !(targetDistance > 28)) return false;
    const maxProj = targetDistance - 16;
    for (let i = 0; i < nearbyShips.length; i++) {
        const row = nearbyShips[i];
        const allyUuid = row[0];
        if (allyUuid === selfUuid || allyUuid === targetUuid || isNearbyShipUnavailable(row)) {
            continue;
        }
        if (!isFriendlyShipForAi(
            selfUuid, selfGovtId, selfBot,
            allyUuid, row[3]?.id, row[6], row[7], row[2].id,
            relationStore, provocations, nowMs, isFfa,
        )) {
            continue;
        }
        const ax = wrappedDelta(selfX, row[1].position.x);
        const ay = wrappedDelta(selfY, row[1].position.y);
        const proj = ax * dirX + ay * dirY;
        if (proj <= 12 || proj >= maxProj) {
            continue;
        }
        const perpSq = (ax * ax + ay * ay) - proj * proj;
        const clearance = (row[5]?.physics.mass ?? 100) >= 500 ? 44 : 32;
        if (perpSq < clearance * clearance) {
            return true;
        }
    }
    return false;
}

function findNearestDefensivePursuer(
    selfUuid: string,
    selfX: number,
    selfY: number,
    selfGovtId: number | undefined,
    selfBot: ConquestBotState | undefined,
    nearbyShips: readonly NearbyShipRow[],
    relationStore: GovernmentRelationStore | undefined,
    provocations: ProvocationState | undefined,
    maxRange: number,
    nowMs: number,
    isFfa = false,
): string | undefined {
    let bestUuid: string | undefined;
    let bestDistSq = maxRange * maxRange;
    for (let i = 0; i < nearbyShips.length; i++) {
        const row = nearbyShips[i];
        const candUuid = row[0];
        if (candUuid === selfUuid || isNearbyShipUnavailable(row)) continue;
        if (isFriendlyShipForAi(
            selfUuid, selfGovtId, selfBot,
            candUuid, row[3]?.id, row[6], row[7], row[2].id,
            relationStore, provocations, nowMs, isFfa,
        )) {
            continue;
        }
        let hostile = false;
        if (isFfa) {
            hostile = true;
        } else if (selfBot) {
            if (isBotRogue(selfBot, nowMs) || isBotRogue(row[6], nowMs)) {
                hostile = true;
            } else if (row[6]) {
                hostile = row[6].factionGovt !== selfBot.factionGovt;
            } else if (row[7] && isConquestMode(row[7])) {
                hostile = playerConquestFaction(row[7], row[2].id) !== selfBot.factionGovt;
            } else if (row[3]) {
                hostile = row[3].id !== selfBot.factionGovt;
            }
        } else if (selfGovtId !== undefined && row[3] !== undefined) {
            hostile = relationStore?.relation(selfGovtId, row[3].id) === 'enemy';
        }
        if (!hostile && provocations && isPersonallyProvoked(provocations, selfUuid, candUuid)) {
            hostile = true;
        }
        if (!hostile) continue;
        const dx = wrappedDelta(selfX, row[1].position.x);
        const dy = wrappedDelta(selfY, row[1].position.y);
        const dSq = dx * dx + dy * dy;
        if (dSq < bestDistSq) {
            bestDistSq = dSq;
            bestUuid = candUuid;
        }
    }
    return bestUuid;
}

export const ShootAllWeaponsAI = new System({
    name: 'ShootAllWeaponsAI',
    during: [ShootAllWeaponsAIPhase],
    args: [WeaponsStateComponent, GameDataResource, TargetComponent,
        Optional(MovementStateComponent), ShootAllWeaponsComponent,
        Entities, MultiplayerData,
        PlatformResource, Optional(DestructionStartedComponent),
        Optional(ArmorComponent), Optional(NpcFleeComponent),
        Optional(LandingStateComponent),
        Optional(ConquestBotComponent), UUID, Optional(ShieldComponent),
        Optional(ShipComponent), Optional(ShipDataComponent),
        Optional(GovtComponent), Optional(GovernmentRelationResource),
        Optional(ProvocationResource),
        GetEntity,
        Optional(TimeResource),
        NearbyShipsQuery,
        Optional(RealmModeResource)] as const,
    step(weapons, gameData, target, movement, _shoot, entities, multiplayer,
        platform, destructionStarted, armor, fleeing, landingState, conquestBot, selfUuid,
        selfShield, _selfShip, selfShipData, selfGovt, relationStore, provocations,
        selfEntity, time, nearbyShips, realmMode) {
        const isFfa = realmMode === 'ffa' || realmMode === 'ffa_mega';
        if (platform === "node" && multiplayer.owner !== "server"
            || platform === "browser" && multiplayer.owner === "server") {
            return;
        }
        if (conquestBot && (conquestBot.mode === 'gather' || conquestBot.mode === 'harvest')) {
            return;
        }
        if (
            destructionStarted
            || (armor && armor.current <= 0)
            || landingState?.phase === 'descending'
        ) {
            stopAllWeapons(weapons, true);
            return;
        }

        const isDefensivePosture = Boolean(
            fleeing
            || conquestBot?.mode === 'retreat'
            || conquestBot?.mode === 'raid'
            || conquestBot?.mode === 'haul'
            || conquestBot?.mode === 'jump_escape',
        );
        const nowMs = time?.time ?? 0;

        const targetUuid = target.target;
        if (targetUuid && isTargetInactive(entities.get(targetUuid))) {
            target.target = undefined;
        }

        // In defensive retreat/raid posture without an active primary target lock,
        // allow 360° turrets & rear guns to engage the nearest hostile pursuer
        // without overwriting `target.target`.
        let effectiveTargetUuid = target.target;
        if (!effectiveTargetUuid && isDefensivePosture && movement) {
            const maxRange = getMaximumWeaponRange(weapons, gameData);
            if (maxRange > 0) {
                effectiveTargetUuid = findNearestDefensivePursuer(
                    selfUuid,
                    movement.position.x,
                    movement.position.y,
                    selfGovt?.id,
                    conquestBot,
                    nearbyShips,
                    relationStore,
                    provocations,
                    maxRange,
                    nowMs,
                    isFfa,
                );
            }
        }

        const targetEntity = effectiveTargetUuid
            ? entities.get(effectiveTargetUuid)
            : undefined;
        const targetMovement = targetEntity?.components
            .get(MovementStateComponent);
        const toTargetX = movement && targetMovement
            ? wrappedDelta(movement.position.x, targetMovement.position.x)
            : 0;
        const toTargetY = movement && targetMovement
            ? wrappedDelta(movement.position.y, targetMovement.position.y)
            : 0;
        const targetDistance = movement && targetMovement
            ? Math.hypot(toTargetX, toTargetY)
            : undefined;
        const toTargetUx = targetDistance && targetDistance > 1e-4 ? toTargetX / targetDistance : 0;
        const toTargetUy = targetDistance && targetDistance > 1e-4 ? toTargetY / targetDistance : -1;

        const targetShield = targetEntity?.components.get(ShieldComponent);
        const targetArmor = targetEntity?.components.get(ArmorComponent);

        // Skip expensive ordnance threat scoring when the ship carries only primary weapons.
        let hasNonPrimaryWeapon = false;
        for (const [wId, wState] of weapons) {
            if (wState.count <= 0) continue;
            const wData = gameData.data.Weapon.getCached(wId);
            if (wData && classifyWeaponOrdnanceTier(wData) !== 'primary') {
                hasNonPrimaryWeapon = true;
                break;
            }
        }

        let threatAssessment: TargetOrdnanceThreatAssessment = {
            threatScore: 10,
            allowLightSecondary: true,
            allowHeavySecondary: true,
            allowBayLaunch: true,
        };
        if (hasNonPrimaryWeapon && targetEntity && effectiveTargetUuid) {
            const targetShip = targetEntity.components.get(ShipComponent);
            const targetShipData = targetEntity.components.get(ShipDataComponent);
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
                ? isPersonallyProvoked(provocations, selfUuid, effectiveTargetUuid)
                : false;
            const damageDealtToSelf = provocations
                ?.damageByVictimAttacker.get(`${selfUuid}:${effectiveTargetUuid}`)?.damage ?? 0;
            let totalDamageDealtByTarget = 0;
            if (provocations) {
                const suffix = `:${effectiveTargetUuid}`;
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

        const isAlienGuardian = selfGovt?.id === ALIEN_GUARDIAN_GOVT;
        if (isAlienGuardian && movement) {
            const safeSq = MEGA_SAFE_RADIUS * MEGA_SAFE_RADIUS;
            const selfDistSq = movement.position.x * movement.position.x + movement.position.y * movement.position.y;
            const targetDistSq = targetMovement
                ? targetMovement.position.x * targetMovement.position.x + targetMovement.position.y * targetMovement.position.y
                : 0;
            if (selfDistSq <= safeSq || (targetMovement && targetDistSq <= safeSq)) {
                stopAllWeapons(weapons, true);
                return;
            }
        }

        const directAimAngle = movement && targetMovement
            ? new Angle(headingFromVector(toTargetX, toTargetY))
            : new Angle(0);
        const directAngleDiff = movement && targetMovement
            ? Math.abs(movement.rotation.distanceTo(directAimAngle).angle)
            : 0;
        const noseDirX = movement ? Math.sin(movement.rotation.angle) : 0;
        const noseDirY = movement ? -Math.cos(movement.rotation.angle) : -1;

        // Memoize line-of-fire checks lazily across weapons on the same tick.
        let noseBlocked: boolean | undefined;
        let turretBlocked: boolean | undefined;

        for (const [id, weapon] of weapons) {
            const weaponData = gameData.data.Weapon.getCached(id);
            if (weaponData == null) continue;
            if (weapon.target !== effectiveTargetUuid) weapon.target = effectiveTargetUuid;

            if (isDefensivePosture && !isDefensiveArcWeapon(weaponData)) {
                if (weapon.firing) weapon.firing = false;
                continue;
            }

            if (weaponData.type === 'BayWeaponData') {
                const nextFiring = Boolean(
                    effectiveTargetUuid && threatAssessment.allowBayLaunch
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
            if (!effectiveTargetUuid || !inRange) {
                if (weapon.firing) weapon.firing = false;
                continue;
            }
            if (pointDefense) {
                if (!weapon.firing) weapon.firing = true;
                continue;
            }
            const ffaActiveDuelLightSecondary = isFfa
                && conquestBot?.mode === 'attack'
                && classifyWeaponOrdnanceTier(weaponData) === 'light-secondary'
                && threatAssessment.threatScore >= 1.1;
            if (!ffaActiveDuelLightSecondary && !shouldNpcFireWeaponAtTarget(weaponData, threatAssessment)) {
                if (weapon.firing) weapon.firing = false;
                continue;
            }

            const arcMode = isAlienGuardian
                ? 'guardian'
                : conquestBot?.mode === 'attack'
                    ? 'bot'
                    : 'standard';
            const canBear = !movement || !targetMovement
                || canWeaponBearOnTarget(
                    weaponData,
                    movement,
                    targetMovement,
                    targetDistance,
                    directAimAngle,
                    directAngleDiff,
                    arcMode,
                );
            if (!canBear) {
                if (weapon.firing) weapon.firing = false;
                continue;
            }

            // Friendly-fire line-of-sight discipline for direct-fire weapons
            const guidance = 'guidance' in weaponData ? weaponData.guidance : undefined;
            if (
                movement
                && targetMovement
                && targetDistance !== undefined
                && guidance !== 'guided'
                && nearbyShips.length > 2
            ) {
                const isTurreted = guidance === 'turret'
                    || guidance === 'beamTurret'
                    || guidance === 'rearQuadrant'
                    || guidance === 'sidesQuadrant';
                let blocked: boolean;
                if (isTurreted) {
                    if (turretBlocked === undefined) {
                        turretBlocked = isFriendlyInLineOfFire(
                            selfUuid,
                            effectiveTargetUuid,
                            movement.position.x,
                            movement.position.y,
                            toTargetUx,
                            toTargetUy,
                            targetDistance,
                            nearbyShips,
                            selfGovt?.id,
                            conquestBot,
                            relationStore,
                            provocations,
                            nowMs,
                            isFfa,
                        );
                    }
                    blocked = turretBlocked;
                } else {
                    if (noseBlocked === undefined) {
                        noseBlocked = isFriendlyInLineOfFire(
                            selfUuid,
                            effectiveTargetUuid,
                            movement.position.x,
                            movement.position.y,
                            noseDirX,
                            noseDirY,
                            targetDistance,
                            nearbyShips,
                            selfGovt?.id,
                            conquestBot,
                            relationStore,
                            provocations,
                            nowMs,
                            isFfa,
                        );
                    }
                    blocked = noseBlocked;
                }
                if (blocked) {
                    if (weapon.firing) weapon.firing = false;
                    continue;
                }
            }

            // Secondary salvo spacing & target-discipline check runs AFTER canBear and
            // line-of-fire so cooldowns only start when a shot can actually be fired.
            const tier = classifyWeaponOrdnanceTier(weaponData);
            if (!isAlienGuardian && shouldHoldSecondaryForDiscipline(
                selfEntity,
                id,
                weaponData,
                tier,
                movement,
                targetMovement,
                targetShield,
                targetArmor,
                toTargetUx,
                toTargetUy,
                time?.time,
            )) {
                if (weapon.firing) weapon.firing = false;
                continue;
            }

            if (!weapon.firing) {
                weapon.firing = true;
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
