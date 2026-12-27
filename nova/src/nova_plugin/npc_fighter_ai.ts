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
import {
    ArenaProtectionComponent,
    isBlockedByArenaProtection,
    resolveEffectiveAttackerTier,
} from "./arena_protection_component";
import { CloakStateComponent } from "./cloaking_plugin";
import { HiredEscortComponent } from "./escort_plugin";
import {
    ConquestBotComponent,
    ConquestBotState,
    estimateHullCombatTier,
    evaluateShipCombatProfile,
    isBotRogue,
    isConquestMode,
    playerConquestFaction,
} from "./conquest_config";
import { ALIEN_GUARDIAN_GOVT, MEGA_SAFE_RADIUS } from "./mega_system_layout";
import {
    applyDogfightFlightAction,
    applyDogfightWeaponAction,
    buildDogfightObservation,
    copyDogfightCoreToV5,
    DogfightObsInput,
    DogfightThreatSnapshot,
    evalDogfightPolicy,
    extractShipWeaponCapabilities,
    getOrCreateDogfightCache,
    packDogfightV5Proj,
    packDogfightV5Threat,
    SCRATCH_DOGFIGHT_OBS,
    SCRATCH_DOGFIGHT_V5_OBS,
    SCRATCH_WEAPON_CAPS,
    updateDogfightTemporalCache,
    V5_MAX_PROJS,
    V5_MAX_THREATS,
    V5_PROJ_COUNT_OFF,
    V5_THR_COUNT_OFF,
} from "./conquest/dogfight_mlp";
import {
    getDogfightWeightsForBot,
    shouldUseRlDogfighter,
    shouldUseUnifiedBrain,
} from "./conquest/rl_bot_config";
import { fnv1a32 } from "../common/hash";
import { RealmModeResource } from "./realm";
import { DeathEvent, DisabledComponent, PlayerDeathComponent } from "./death_plugin";
import { DestructionStartedComponent } from "./destruction_state";
import {
    isAngleInTurretBlindSpot,
    OwnerComponent,
    SourceComponent,
    WeaponsComponent,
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
import { OutfitsStateComponent } from "./outfit_plugin";
import { WeaponsState, WeaponsStateComponent } from "./weapons_state";

export const DEFAULT_COMBAT_STANDOFF = 250;
const PROJECTILE_HAZARD_CULL_DIST_SQ = 750 * 750;
const DOGFIGHT_EVAL_INTERVAL_MS = 50; // 20 Hz staggered per ship

/** Zero-allocation scratch objects for 20 Hz staggered RL dogfighter inference. */
const SCRATCH_PRIMARY_SNAP: DogfightThreatSnapshot = {
    x: 0, y: 0, vx: 0, vy: 0, rotationRad: 0,
    shieldRatio: 1, armorRatio: 1, hpRatio: 1, combatRating: 50,
};
const SCRATCH_SECOND_SNAP: DogfightThreatSnapshot = {
    x: 0, y: 0, vx: 0, vy: 0, rotationRad: 0,
    shieldRatio: 1, armorRatio: 1, hpRatio: 1, combatRating: 50,
};
const SCRATCH_OBS_INPUT: DogfightObsInput = {
    selfX: 0, selfY: 0, selfVx: 0, selfVy: 0, selfRotationRad: 0,
    selfMaxVelocity: 300, selfAccel: 200, selfTurnRate: 2.5,
    selfShieldRatio: 1, selfArmorRatio: 1, secAmmoRatio: 0,
    primaryReady: 1, secondaryReady: 0, selfCombatRating: 50,
    hasForwardGun: 1, hasTurret: 0, hasBeam: 0, primaryRange: 650, primaryShotSpeed: 850,
    primaryTarget: SCRATCH_PRIMARY_SNAP,
    secondThreat: undefined,
    projCount: 0,
    projX0: 0, projY0: 0, projVx0: 0, projVy0: 0, projUrg0: 0,
    projX1: 0, projY1: 0, projVx1: 0, projVy1: 0, projUrg1: 0,
    projX2: 0, projY2: 0, projVx2: 0, projVy2: 0, projUrg2: 0,
};
// Zero-allocation insertion buffers for v5 DeepSets multi-entity observation packing
const SCRATCH_V5_PROJ_KEY = new Float64Array(V5_MAX_PROJS);
const SCRATCH_V5_PROJ_PX = new Float64Array(V5_MAX_PROJS);
const SCRATCH_V5_PROJ_PY = new Float64Array(V5_MAX_PROJS);
const SCRATCH_V5_PROJ_VX = new Float64Array(V5_MAX_PROJS);
const SCRATCH_V5_PROJ_VY = new Float64Array(V5_MAX_PROJS);
const SCRATCH_V5_PROJ_GD = new Uint8Array(V5_MAX_PROJS);
const SCRATCH_V5_THR_DSQ = new Float64Array(V5_MAX_THREATS);
const SCRATCH_V5_THR_IDX: number[] = new Array(V5_MAX_THREATS).fill(0);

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
    Optional(OwnerComponent),
    Optional(ArenaProtectionComponent),
    Optional(HiredEscortComponent),
] as const, 'NpcAiNearbyShips');

type NearbyShipRow = ArgsToData<[typeof NearbyShipsQuery]>[0][number];

function resolveRowFleetOwner(
    entities: import("nova_ecs/entity_map").EntityMap | undefined,
    row: NearbyShipRow,
): string | undefined {
    const direct = row[12]?.owner ?? row[14]?.ownerUuid;
    if (!direct || !entities) {
        return direct;
    }
    const parent = entities.get(direct);
    return parent?.components.get(OwnerComponent)?.owner
        ?? parent?.components.get(HiredEscortComponent)?.ownerUuid
        ?? direct;
}

function resolveEntityFleetOwner(
    entities: import("nova_ecs/entity_map").EntityMap,
    entity: import("nova_ecs/entity").Entity | undefined,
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

function isTargetBlockedByArenaProtectionForAttacker(
    entities: import("nova_ecs/entity_map").EntityMap,
    attackerEntity: import("nova_ecs/entity").Entity,
    targetEntity: import("nova_ecs/entity").Entity | undefined,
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
    selfOwnerUuid?: string,
    otherOwnerUuid?: string,
): boolean {
    if (otherUuid === selfUuid) return false;
    if (isSameFleetOwner(selfUuid, selfOwnerUuid, otherUuid, otherOwnerUuid)) {
        return true;
    }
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
        if (conquestBot && shouldUseUnifiedBrain(selfEntity, conquestBot.botId, realmMode)) {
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

        // RL Neural Micro-Dogfighter (20 Hz staggered, zero-allocation Float32Array MLP)
        // active for ffa_mega bots during close-quarters combat (`mode === 'attack'`).
        if (
            conquestBot
            && conquestBot.mode === 'attack'
            && !fleeing
            && shouldUseRlDogfighter(selfEntity, conquestBot.botId, realmMode)
        ) {
            const cache = getOrCreateDogfightCache(selfEntity);
            const nowMs = time ? time.time : 0;
            // Stagger initial evaluation phase across 3 ticks (0, 17, 33ms) so 1/3 of
            // active dogfighting bots run MLP inference per 60 Hz server tick!
            const staggerOffset = (fnv1a32(selfUuid) % 3) * 16;
            const due = cache.lastEvalMs === -Infinity
                || nowMs < cache.lastEvalMs
                || (nowMs - cache.lastEvalMs) >= DOGFIGHT_EVAL_INTERVAL_MS;
            if (due) {
                const selfX = movementState.position.x;
                const selfY = movementState.position.y;
                const selfVx = movementState.velocity.x;
                const selfVy = movementState.velocity.y;
                const selfShield = selfEntity.components.get(ShieldComponent);
                const tgtShield = targetEntity!.components.get(ShieldComponent);
                const tgtArmor = targetEntity!.components.get(ArmorComponent);
                const tgtShip = targetEntity!.components.get(ShipComponent);
                const tgtBot = targetEntity!.components.get(ConquestBotComponent);
                const tgtShipData = targetEntity!.components.get(ShipDataComponent);
                const tgtPhys = targetEntity!.components.get(MovementPhysicsComponent);
                const tgtWeapons = targetEntity!.components.get(WeaponsStateComponent);

                const selfProfile = evaluateShipCombatProfile({
                    shipId: shipData?.id,
                    botTier: conquestBot.tier,
                    shipData,
                    shield: selfShield,
                    armor,
                    weapons,
                    ownedOutfits: conquestBot.ownedOutfits,
                    movementPhysics: physics,
                    gameData,
                });
                const tgtProfile = evaluateShipCombatProfile({
                    shipId: tgtShip?.id ?? tgtShipData?.id,
                    botTier: tgtBot?.tier,
                    shipData: tgtShipData,
                    shield: tgtShield,
                    armor: tgtArmor,
                    weapons: tgtWeapons,
                    ownedOutfits: tgtBot?.ownedOutfits,
                    movementPhysics: tgtPhys,
                    gameData,
                });

                SCRATCH_PRIMARY_SNAP.x = targetMovement.position.x;
                SCRATCH_PRIMARY_SNAP.y = targetMovement.position.y;
                SCRATCH_PRIMARY_SNAP.vx = targetMovement.velocity.x;
                SCRATCH_PRIMARY_SNAP.vy = targetMovement.velocity.y;
                SCRATCH_PRIMARY_SNAP.rotationRad = targetMovement.rotation.angle;
                SCRATCH_PRIMARY_SNAP.shieldRatio = tgtShield && tgtShield.max > 0
                    ? Math.max(0, tgtShield.current / tgtShield.max) : 0;
                SCRATCH_PRIMARY_SNAP.armorRatio = tgtArmor && tgtArmor.max > 0
                    ? Math.max(0, tgtArmor.current / tgtArmor.max) : 0;
                SCRATCH_PRIMARY_SNAP.hpRatio = tgtProfile.healthRatio;
                SCRATCH_PRIMARY_SNAP.combatRating = tgtProfile.combatRating;
                SCRATCH_PRIMARY_SNAP.estWeaponRange = getEffectiveWeaponRange(tgtWeapons, gameData) ?? 700;
                updateDogfightTemporalCache(
                    cache,
                    target.target,
                    targetMovement.velocity.x,
                    targetMovement.velocity.y,
                    targetMovement.rotation.angle,
                    nowMs,
                    SCRATCH_PRIMARY_SNAP,
                );

                // Second nearest living threat in FFA
                let secondRow: NearbyShipRow | undefined;
                let secondDistSq = Infinity;
                for (let i = 0; i < nearbyShips.length; i++) {
                    const row = nearbyShips[i]!;
                    const u = row[0];
                    if (
                        u === selfUuid
                        || u === target.target
                        || isNearbyShipUnavailable(row)
                        || isSameFleetOwner(selfUuid, selfOwnerUuid, u, resolveRowFleetOwner(entities, row))
                    ) continue;
                    const dx = wrappedDelta(selfX, row[1].position.x);
                    const dy = wrappedDelta(selfY, row[1].position.y);
                    const dSq = dx * dx + dy * dy;
                    if (dSq < secondDistSq) {
                        secondDistSq = dSq;
                        secondRow = row;
                    }
                }
                if (secondRow) {
                    const s2Ent = entities.get(secondRow[0]);
                    const s2Sh = s2Ent?.components.get(ShieldComponent);
                    const s2Ar = s2Ent?.components.get(ArmorComponent);
                    const s2Max = (s2Sh?.max ?? 0) + (s2Ar?.max ?? 0);
                    const s2Cur = Math.max(0, s2Sh?.current ?? 0) + Math.max(0, s2Ar?.current ?? 0);
                    SCRATCH_SECOND_SNAP.x = secondRow[1].position.x;
                    SCRATCH_SECOND_SNAP.y = secondRow[1].position.y;
                    SCRATCH_SECOND_SNAP.vx = secondRow[1].velocity.x;
                    SCRATCH_SECOND_SNAP.vy = secondRow[1].velocity.y;
                    SCRATCH_SECOND_SNAP.rotationRad = secondRow[1].rotation.angle;
                    SCRATCH_SECOND_SNAP.shieldRatio = s2Sh && s2Sh.max > 0 ? Math.max(0, s2Sh.current / s2Sh.max) : 0;
                    SCRATCH_SECOND_SNAP.armorRatio = s2Ar && s2Ar.max > 0 ? Math.max(0, s2Ar.current / s2Ar.max) : 0;
                    SCRATCH_SECOND_SNAP.hpRatio = s2Max > 0 ? s2Cur / s2Max : 1;
                    SCRATCH_SECOND_SNAP.combatRating = 50;
                    SCRATCH_OBS_INPUT.secondThreat = SCRATCH_SECOND_SNAP;
                } else {
                    SCRATCH_OBS_INPUT.secondThreat = undefined;
                }

                // Top 3 closest incoming hostile projectiles sorted by TCA (zero allocations)
                let tca0 = 2.01, tca1 = 2.01, tca2 = 2.01;
                let pCount = 0;
                for (let i = 0; i < nearbyProjectiles.length; i++) {
                    const row = nearbyProjectiles[i]!;
                    const pSrc = row[3];
                    const pOwn = row[4]?.owner;
                    if (pSrc === selfUuid || pOwn === selfUuid) continue;
                    const pMov = row[1];
                    const rx = wrappedDelta(selfX, pMov.position.x);
                    const ry = wrappedDelta(selfY, pMov.position.y);
                    if (rx * rx + ry * ry > 900 * 900) continue;
                    const rvx = pMov.velocity.x - selfVx;
                    const rvy = pMov.velocity.y - selfVy;
                    const vSq = rvx * rvx + rvy * rvy;
                    const pWeap = gameData.data.Weapon.getCached(row[2].id);
                    const isGuidedProj = Boolean(
                        pWeap && pWeap.type === 'ProjectileWeaponData'
                        && (pWeap.guidance === 'guided' || pWeap.guidance === 'rocket'),
                    );
                    const closingDot = -(rx * rvx + ry * rvy);
                    if (!isGuidedProj && closingDot <= 0) continue; // already passed / receding
                    const tca = vSq > 1e-3 ? Math.max(0, closingDot / vSq) : 2.0;
                    if (tca > 2.0) continue;
                    const missX = rx + rvx * tca;
                    const missY = ry + rvy * tca;
                    const missDist = Math.hypot(missX, missY);
                    if (!isGuidedProj && missDist > 220) continue; // wide miss, ignore
                    const hitProx = Math.max(0, 1 - missDist / 160);
                    const urg = isGuidedProj
                        ? 1.0
                        : Math.max(0, Math.min(1, (1 - tca / 1.5) * (0.35 + 0.65 * hitProx)));
                    if (tca < tca0) {
                        tca2 = tca1;
                        SCRATCH_OBS_INPUT.projX2 = SCRATCH_OBS_INPUT.projX1;
                        SCRATCH_OBS_INPUT.projY2 = SCRATCH_OBS_INPUT.projY1;
                        SCRATCH_OBS_INPUT.projVx2 = SCRATCH_OBS_INPUT.projVx1;
                        SCRATCH_OBS_INPUT.projVy2 = SCRATCH_OBS_INPUT.projVy1;
                        SCRATCH_OBS_INPUT.projUrg2 = SCRATCH_OBS_INPUT.projUrg1;
                        tca1 = tca0;
                        SCRATCH_OBS_INPUT.projX1 = SCRATCH_OBS_INPUT.projX0;
                        SCRATCH_OBS_INPUT.projY1 = SCRATCH_OBS_INPUT.projY0;
                        SCRATCH_OBS_INPUT.projVx1 = SCRATCH_OBS_INPUT.projVx0;
                        SCRATCH_OBS_INPUT.projVy1 = SCRATCH_OBS_INPUT.projVy0;
                        SCRATCH_OBS_INPUT.projUrg1 = SCRATCH_OBS_INPUT.projUrg0;
                        tca0 = tca;
                        SCRATCH_OBS_INPUT.projX0 = pMov.position.x;
                        SCRATCH_OBS_INPUT.projY0 = pMov.position.y;
                        SCRATCH_OBS_INPUT.projVx0 = pMov.velocity.x;
                        SCRATCH_OBS_INPUT.projVy0 = pMov.velocity.y;
                        SCRATCH_OBS_INPUT.projUrg0 = urg;
                        if (pCount < 3) pCount++;
                    } else if (tca < tca1) {
                        tca2 = tca1;
                        SCRATCH_OBS_INPUT.projX2 = SCRATCH_OBS_INPUT.projX1;
                        SCRATCH_OBS_INPUT.projY2 = SCRATCH_OBS_INPUT.projY1;
                        SCRATCH_OBS_INPUT.projVx2 = SCRATCH_OBS_INPUT.projVx1;
                        SCRATCH_OBS_INPUT.projVy2 = SCRATCH_OBS_INPUT.projVy1;
                        SCRATCH_OBS_INPUT.projUrg2 = SCRATCH_OBS_INPUT.projUrg1;
                        tca1 = tca;
                        SCRATCH_OBS_INPUT.projX1 = pMov.position.x;
                        SCRATCH_OBS_INPUT.projY1 = pMov.position.y;
                        SCRATCH_OBS_INPUT.projVx1 = pMov.velocity.x;
                        SCRATCH_OBS_INPUT.projVy1 = pMov.velocity.y;
                        SCRATCH_OBS_INPUT.projUrg1 = urg;
                        if (pCount < 3) pCount++;
                    } else if (tca < tca2) {
                        tca2 = tca;
                        SCRATCH_OBS_INPUT.projX2 = pMov.position.x;
                        SCRATCH_OBS_INPUT.projY2 = pMov.position.y;
                        SCRATCH_OBS_INPUT.projVx2 = pMov.velocity.x;
                        SCRATCH_OBS_INPUT.projVy2 = pMov.velocity.y;
                        SCRATCH_OBS_INPUT.projUrg2 = urg;
                        if (pCount < 3) pCount++;
                    }
                }

                let primReady = 0;
                let secReady = 0;
                const weaponsLocal = selfEntity.components.get(WeaponsComponent);
                if (weapons) {
                    for (const [wId, wState] of weapons) {
                        if (wState.count <= 0) continue;
                        const wData = gameData.data.Weapon.getCached(wId);
                        if (!wData) continue;
                        const owed = weaponsLocal?.get(wId)?.shotsOwed ?? 1;
                        const ready = owed >= 0.99 ? 1 : 0;
                        if (wData.fireGroup === 'secondary') {
                            if (ready > secReady) secReady = ready;
                        } else if (ready > primReady) {
                            primReady = ready;
                        }
                    }
                }

                const caps = extractShipWeaponCapabilities(
                    weapons,
                    gameData,
                    SCRATCH_WEAPON_CAPS,
                    selfEntity.components.get(OutfitsStateComponent),
                );
                SCRATCH_OBS_INPUT.selfX = selfX;
                SCRATCH_OBS_INPUT.selfY = selfY;
                SCRATCH_OBS_INPUT.selfVx = selfVx;
                SCRATCH_OBS_INPUT.selfVy = selfVy;
                SCRATCH_OBS_INPUT.selfRotationRad = movementState.rotation.angle;
                SCRATCH_OBS_INPUT.selfMaxVelocity = physics.maxVelocity;
                SCRATCH_OBS_INPUT.selfAccel = physics.acceleration;
                SCRATCH_OBS_INPUT.selfTurnRate = physics.turnRate;
                SCRATCH_OBS_INPUT.selfShieldRatio = selfShield && selfShield.max > 0
                    ? Math.max(0, selfShield.current / selfShield.max) : 0;
                SCRATCH_OBS_INPUT.selfArmorRatio = armor && armor.max > 0
                    ? Math.max(0, armor.current / armor.max) : 0;
                SCRATCH_OBS_INPUT.secAmmoRatio = caps.secAmmoRatio;
                SCRATCH_OBS_INPUT.primaryReady = primReady;
                SCRATCH_OBS_INPUT.secondaryReady = secReady;
                SCRATCH_OBS_INPUT.selfCombatRating = selfProfile.combatRating;
                SCRATCH_OBS_INPUT.hasForwardGun = caps.hasForwardGun;
                SCRATCH_OBS_INPUT.hasTurret = caps.hasTurret;
                SCRATCH_OBS_INPUT.hasBeam = caps.hasBeam;
                SCRATCH_OBS_INPUT.primaryRange = caps.primaryRange;
                SCRATCH_OBS_INPUT.primaryShotSpeed = caps.primaryShotSpeed;
                SCRATCH_OBS_INPUT.projCount = pCount;

                buildDogfightObservation(SCRATCH_OBS_INPUT, SCRATCH_DOGFIGHT_OBS);
                const dogfightWeights = getDogfightWeightsForBot(selfEntity, conquestBot.botId, realmMode);
                let evalOk = false;
                if (
                    dogfightWeights?.arch === 'deepsets_gru_v5'
                    || dogfightWeights?.arch === 'attn_gru_v6'
                    || dogfightWeights?.arch === 'dual_attn_gru28_v7'
                    || dogfightWeights?.arch === 'bitnet_w1a1_v1'
                    || dogfightWeights?.arch === 'bitnet_w158_v1'
                ) {
                    const usePerpMiss = dogfightWeights.arch === 'attn_gru_v6'
                        || dogfightWeights.arch === 'dual_attn_gru28_v7'
                        || dogfightWeights.arch === 'bitnet_w1a1_v1'
                        || dogfightWeights.arch === 'bitnet_w158_v1';
                    copyDogfightCoreToV5(SCRATCH_DOGFIGHT_OBS, SCRATCH_DOGFIGHT_V5_OBS);
                    const theta = movementState.rotation.angle;
                    const sinT = Math.sin(theta);
                    const cosT = Math.cos(theta);
                    // Pack up to 12 most urgent incoming hostile projectiles (guided prioritized)
                    let vpCount = 0;
                    for (let i = 0; i < nearbyProjectiles.length; i++) {
                        const row = nearbyProjectiles[i]!;
                        const pSrc = row[3];
                        const pOwn = row[4]?.owner;
                        if (pSrc === selfUuid || pOwn === selfUuid) continue;
                        const pMov = row[1];
                        const rx = wrappedDelta(selfX, pMov.position.x);
                        const ry = wrappedDelta(selfY, pMov.position.y);
                        if (rx * rx + ry * ry > 950 * 950) continue;
                        const rvx = pMov.velocity.x - selfVx;
                        const rvy = pMov.velocity.y - selfVy;
                        const vSq = rvx * rvx + rvy * rvy;
                        const pWeap = gameData.data.Weapon.getCached(row[2].id);
                        const isGuided = pWeap && pWeap.type === 'ProjectileWeaponData'
                            && (pWeap.guidance === 'guided' || pWeap.guidance === 'rocket') ? 1 : 0;
                        const closingDot = -(rx * rvx + ry * rvy);
                        if (!isGuided && closingDot <= 0) continue;
                        const tca = vSq > 1e-3 ? Math.max(0, closingDot / vSq) : 2.2;
                        if (tca > 2.2) continue;
                        const missDist = Math.hypot(rx + rvx * tca, ry + rvy * tca);
                        if (!isGuided && missDist > 280) continue;
                        const key = isGuided ? tca * 0.55 : tca;
                        if (vpCount < V5_MAX_PROJS || key < SCRATCH_V5_PROJ_KEY[V5_MAX_PROJS - 1]!) {
                            let pos = vpCount < V5_MAX_PROJS ? vpCount : V5_MAX_PROJS - 1;
                            if (vpCount < V5_MAX_PROJS) vpCount++;
                            while (pos > 0 && key < SCRATCH_V5_PROJ_KEY[pos - 1]!) {
                                SCRATCH_V5_PROJ_KEY[pos] = SCRATCH_V5_PROJ_KEY[pos - 1]!;
                                SCRATCH_V5_PROJ_PX[pos] = SCRATCH_V5_PROJ_PX[pos - 1]!;
                                SCRATCH_V5_PROJ_PY[pos] = SCRATCH_V5_PROJ_PY[pos - 1]!;
                                SCRATCH_V5_PROJ_VX[pos] = SCRATCH_V5_PROJ_VX[pos - 1]!;
                                SCRATCH_V5_PROJ_VY[pos] = SCRATCH_V5_PROJ_VY[pos - 1]!;
                                SCRATCH_V5_PROJ_GD[pos] = SCRATCH_V5_PROJ_GD[pos - 1]!;
                                pos--;
                            }
                            SCRATCH_V5_PROJ_KEY[pos] = key;
                            SCRATCH_V5_PROJ_PX[pos] = pMov.position.x;
                            SCRATCH_V5_PROJ_PY[pos] = pMov.position.y;
                            SCRATCH_V5_PROJ_VX[pos] = pMov.velocity.x;
                            SCRATCH_V5_PROJ_VY[pos] = pMov.velocity.y;
                            SCRATCH_V5_PROJ_GD[pos] = isGuided;
                        }
                    }
                    SCRATCH_DOGFIGHT_V5_OBS[V5_PROJ_COUNT_OFF] = vpCount;
                    for (let k = 0; k < vpCount; k++) {
                        packDogfightV5Proj(
                            SCRATCH_DOGFIGHT_V5_OBS, k,
                            selfX, selfY, selfVx, selfVy, cosT, sinT,
                            SCRATCH_V5_PROJ_PX[k]!, SCRATCH_V5_PROJ_PY[k]!,
                            SCRATCH_V5_PROJ_VX[k]!, SCRATCH_V5_PROJ_VY[k]!,
                            SCRATCH_V5_PROJ_GD[k]!,
                            usePerpMiss,
                        );
                    }
                    // Pack up to 6 nearest non-primary living hostile ships
                    let vtCount = 0;
                    for (let i = 0; i < nearbyShips.length; i++) {
                        const row = nearbyShips[i]!;
                        const u = row[0];
                        if (
                            u === selfUuid
                            || u === target.target
                            || isNearbyShipUnavailable(row)
                            || isSameFleetOwner(selfUuid, selfOwnerUuid, u, resolveRowFleetOwner(entities, row))
                        ) continue;
                        const dx = wrappedDelta(selfX, row[1].position.x);
                        const dy = wrappedDelta(selfY, row[1].position.y);
                        const dSq = dx * dx + dy * dy;
                        if (vtCount < V5_MAX_THREATS || dSq < SCRATCH_V5_THR_DSQ[V5_MAX_THREATS - 1]!) {
                            let pos = vtCount < V5_MAX_THREATS ? vtCount : V5_MAX_THREATS - 1;
                            if (vtCount < V5_MAX_THREATS) vtCount++;
                            while (pos > 0 && dSq < SCRATCH_V5_THR_DSQ[pos - 1]!) {
                                SCRATCH_V5_THR_DSQ[pos] = SCRATCH_V5_THR_DSQ[pos - 1]!;
                                SCRATCH_V5_THR_IDX[pos] = SCRATCH_V5_THR_IDX[pos - 1]!;
                                pos--;
                            }
                            SCRATCH_V5_THR_DSQ[pos] = dSq;
                            SCRATCH_V5_THR_IDX[pos] = i;
                        }
                    }
                    SCRATCH_DOGFIGHT_V5_OBS[V5_THR_COUNT_OFF] = vtCount;
                    for (let k = 0; k < vtCount; k++) {
                        const row = nearbyShips[SCRATCH_V5_THR_IDX[k]!]!;
                        const tEnt = entities.get(row[0]);
                        const tSh = tEnt?.components.get(ShieldComponent);
                        const tAr = tEnt?.components.get(ArmorComponent);
                        const tMax = (tSh?.max ?? 0) + (tAr?.max ?? 0);
                        const tCur = Math.max(0, tSh?.current ?? 0) + Math.max(0, tAr?.current ?? 0);
                        const tProf = evaluateShipCombatProfile({
                            shipId: row[2].id,
                            botTier: row[6]?.tier,
                            shipData: row[5],
                            shield: tSh,
                            armor: tAr,
                            weapons: tEnt?.components.get(WeaponsStateComponent),
                            ownedOutfits: row[6]?.ownedOutfits,
                            movementPhysics: tEnt?.components.get(MovementPhysicsComponent),
                            gameData,
                        });
                        packDogfightV5Threat(
                            SCRATCH_DOGFIGHT_V5_OBS, k,
                            selfX, selfY, selfVx, selfVy, cosT, sinT,
                            row[1].position.x, row[1].position.y,
                            row[1].velocity.x, row[1].velocity.y,
                            row[1].rotation.angle,
                            tMax > 0 ? tCur / tMax : 1,
                            selfProfile.combatRating,
                            tProf.combatRating,
                        );
                    }
                    evalOk = evalDogfightPolicy(SCRATCH_DOGFIGHT_V5_OBS, cache.actions, dogfightWeights, cache.gruHidden);
                } else {
                    evalOk = evalDogfightPolicy(SCRATCH_DOGFIGHT_OBS, cache.actions, dogfightWeights, cache.gruHidden);
                }
                if (evalOk) {
                    cache.disengageSignal = cache.actions[5]!;
                    cache.lastEvalMs = cache.lastEvalMs === -Infinity
                        ? nowMs - staggerOffset
                        : nowMs;
                }
            }
            applyDogfightFlightAction(movementState, physics, cache.actions);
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
                if (
                    projSource === selfUuid
                    || projOwner === selfUuid
                    || (selfOwnerUuid !== undefined && (projSource === selfOwnerUuid || projOwner === selfOwnerUuid))
                ) {
                    continue;
                }
                if (projSource) {
                    const srcEnt = entities.get(projSource);
                    if (srcEnt) {
                        const srcBot = srcEnt.components.get(ConquestBotComponent);
                        const srcGovt = srcEnt.components.get(GovtComponent);
                        const srcPlayer = srcEnt.components.get(PlayerStateComponent);
                        const srcShip = srcEnt.components.get(ShipComponent);
                        const srcOwner = resolveEntityFleetOwner(entities, srcEnt);
                        if (isFriendlyShipForAi(
                            selfUuid, selfGovt?.id, conquestBot,
                            projSource, srcGovt?.id, srcBot, srcPlayer, srcShip?.id ?? '',
                            relationStore, provocations, nowMs, isFfa,
                            selfOwnerUuid, srcOwner,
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
                        selfOwnerUuid, resolveRowFleetOwner(entities, row),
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
    selfOwnerUuid?: string,
    entities?: import("nova_ecs/entity_map").EntityMap,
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
            selfOwnerUuid, resolveRowFleetOwner(entities, row),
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
    selfOwnerUuid?: string,
    selfTier = 0,
    entities?: import("nova_ecs/entity_map").EntityMap,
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
            selfOwnerUuid, resolveRowFleetOwner(entities, row),
        )) {
            continue;
        }
        const candProt = row[13];
        if (candProt) {
            const candTier = estimateHullCombatTier(row[2].id, row[6]?.tier);
            if (
                isBlockedByArenaProtection(selfTier, candProt.spawnProtected)
                || (candProt.safeOrbit && (candProt.spawnProtected || candTier === 0))
            ) {
                continue;
            }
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
        if (conquestBot && shouldUseUnifiedBrain(selfEntity, conquestBot.botId, realmMode)) {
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

        // Under the orbital sentry perimeter rules, discharging any non-PD weapon inside
        // an inhabited port's 220u safe-orbit triggers Warning EMP -> 15s hostile defense &
        // landing denial. Hold fire cleanly in FFA safe-orbit so bots never suicide to sentries.
        if (isFfa && selfEntity.components.get(ArenaProtectionComponent)?.safeOrbit) {
            stopAllWeapons(weapons, true);
            return;
        }

        const selfOwnerUuid = resolveEntityFleetOwner(entities, selfEntity);
        const selfTier = resolveEffectiveAttackerTier(entities, selfEntity);
        const targetUuid = target.target;
        const existingTargetEnt = targetUuid ? entities.get(targetUuid) : undefined;
        const existingTargetOwner = resolveEntityFleetOwner(entities, existingTargetEnt);
        if (
            targetUuid
            && (
                isTargetInactive(existingTargetEnt)
                || isSameFleetOwner(selfUuid, selfOwnerUuid, targetUuid, existingTargetOwner)
                || isTargetBlockedByArenaProtectionForAttacker(entities, selfEntity, existingTargetEnt)
            )
        ) {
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
                    selfOwnerUuid,
                    selfTier,
                    entities,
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

        // If this ffa_mega bot is driven by the RL Micro-Dogfighter in attack mode,
        // apply its cached weapon-fire outputs directly (evaluated by FollowAI at 20 Hz).
        if (
            conquestBot
            && conquestBot.mode === 'attack'
            && !fleeing
            && shouldUseRlDogfighter(selfEntity, conquestBot.botId, realmMode)
        ) {
            const cache = getOrCreateDogfightCache(selfEntity);
            if (cache.lastEvalMs !== -Infinity) {
                applyDogfightWeaponAction(
                    weapons,
                    gameData,
                    effectiveTargetUuid,
                    targetDistance ?? 9_999,
                    cache.actions,
                );
                return;
            }
        }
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
                            selfOwnerUuid,
                            entities,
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
                            selfOwnerUuid,
                            entities,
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
