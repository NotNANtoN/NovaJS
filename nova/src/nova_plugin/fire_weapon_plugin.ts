import * as t from 'io-ts';
import { Animation } from 'novadatainterface/Animation';
import { GameDataInterface } from 'novadatainterface/GameDataInterface';
import { Gettable } from 'novadatainterface/Gettable';
import { TurretBlindSpots, WeaponData } from 'novadatainterface/WeaponData';
import { Emit, EmitFunction, Entities, GetEntity, GetWorld, RunQuery, RunQueryFunction, UUID } from 'nova_ecs/arg_types';
import { Component } from 'nova_ecs/component';
import { Angle } from 'nova_ecs/datatypes/angle';
import { BOUNDARY, Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Entity } from 'nova_ecs/entity';
import { EntityMap } from 'nova_ecs/entity_map';
import { Optional } from 'nova_ecs/optional';
import { Plugin } from 'nova_ecs/plugin';
import { DeltaResource } from 'nova_ecs/plugins/delta_plugin';
import {
    MovementPhysicsComponent,
    MovementState,
    MovementStateComponent,
    MovementType,
} from 'nova_ecs/plugins/movement_plugin';
import { replicationPolicies } from 'nova_ecs/plugins/multiplayer_plugin';
import { AdvanceNetworkPlaybackSystem, MovementPlayback, MovementPlaybackComponent, PeerClock } from 'nova_ecs/plugins/network_timing';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { Provide } from 'nova_ecs/provide';
import { Query } from 'nova_ecs/query';
import { Resource } from 'nova_ecs/resource';
import { DefaultMap } from 'nova_ecs/utils';
import { SingletonComponent, World } from 'nova_ecs/world';
import { assert, assertNever } from '../common/assert';
import { AnimationComponent } from './animation_plugin';
import { DestructionStartedComponent } from './destruction_state';
import { EntityBudget, EntityBudgetResource } from './entity_budget';
import { applyExitPoint, ExitPointData, getExitPointData } from './exit_point';
import { FireLogShot, fireLogReplayTiming, loggedShotEntityId } from './fire_sync';
import { areSameFleet, OwnerComponent, OwnerComponentType, SourceComponent } from './fleet_lineage';
import { GameDataResource } from './game_data_resource';
import { firstOrderWithFallback } from './guidance';
import { ArmorComponent } from './health_plugin';
import { PlatformResource } from './platform_plugin';
import { PlayerShipSelector } from './player_ship_plugin';
import { PlayerStateComponent } from './player_state';
import { createShotRng, ShotRng } from './shot_rng';
import {
    ArenaProtectionStateResource,
    isShipWeaponsJammed,
    stripProtectedTargetForAttacker,
} from './arena_protection_component';
import { TargetComponent } from './target_component';
import { WeaponsStateComponent } from './weapons_state';

type WeaponEntryConstructor = { new(data: WeaponData, runQuery: RunQueryFunction): WeaponEntry };

export const WeaponConstructors = new Resource<Map<WeaponData['type'], WeaponEntryConstructor>>('WeaponConstructors');
export const WeaponEntries = new Resource<Gettable<WeaponEntry | undefined>>('WeaponEntries');

type FireSubs = (id: string, source: string, sourceExpired?: boolean) => Entity[];
export const FireSubs = new Resource<FireSubs>('FireSubs');
export const SubCounts = new Component<DefaultMap<string, number>>('SubCount');

export interface WeaponLocalState {
    /** Fractional firing opportunities carried between simulation steps. */
    shotsOwed?: number;
    burstCount: number;
    reloadingBurst: boolean;
    wasFiring: boolean;
    exitIndex: number;
    /** Set once a simulation step has seen the current press. */
    pressObserved?: boolean;
    /** The trigger was released before any step observed the press. */
    releaseAfterStep?: boolean;
}
export type WeaponsLocalState = DefaultMap<string, WeaponLocalState>;
export const WeaponsComponent = new Component<WeaponsLocalState>('WeaponsComponent');

export function getDefaultWeaponLocalState(): WeaponLocalState {
    return {
        // Allow firing immediately on initial press, while subsequent shots use the accumulator.
        shotsOwed: 1,
        burstCount: 0,
        reloadingBurst: false,
        wasFiring: false,
        exitIndex: 0,
        pressObserved: false,
        releaseAfterStep: false,
    };
}

export const WeaponsComponentProvider = Provide({
    name: 'WeaponsComponentProvider',
    provided: WeaponsComponent,
    update: [WeaponsStateComponent],
    args: [WeaponsStateComponent, Optional(WeaponsComponent)] as const,
    factory(weaponsState, previous) {
        // Preserve per-weapon reload/burst progress for retained weapons while
        // pruning removed weapons and seeding newly added ones.
        const localState: WeaponsLocalState = new DefaultMap(getDefaultWeaponLocalState);
        for (const [id, state] of previous ?? []) {
            if (weaponsState.has(id)) localState.set(id, state);
        }
        for (const id of weaponsState.keys()) {
            if (!localState.has(id)) localState.set(id, getDefaultWeaponLocalState());
        }
        return localState;
    },
});

const CENTER_EXIT_POINT: ExitPointData = {
    position: [0, 0, 0], upCompress: [0, 0], downCompress: [0, 0],
};

function getNextExitpoint(sourceMovement: MovementState, sourceAnimation: Animation,
    weapon: WeaponData, localState: WeaponLocalState, requestedExitIndex?: number) {
    if (weapon.exitType === 'center') {
        return {
            exitPoint: sourceMovement.position,
            exitPointData: CENTER_EXIT_POINT,
            exitIndex: requestedExitIndex ?? localState.exitIndex,
        };
    }
    const offset = sourceAnimation.exitPoints[weapon.exitType];
    if (!offset || offset.length === 0) {
        return {
            exitPoint: sourceMovement.position,
            exitPointData: CENTER_EXIT_POINT,
            exitIndex: requestedExitIndex ?? localState.exitIndex ?? 0,
        };
    }
    let exitIndex: number;
    if (requestedExitIndex === undefined) {
        localState.exitIndex = ((localState.exitIndex ?? 0) + 1) % offset.length;
        exitIndex = localState.exitIndex;
    } else {
        exitIndex = ((requestedExitIndex % offset.length) + offset.length) % offset.length;
    }
    const exitPointData = getExitPointData(sourceAnimation, weapon, { ...localState, exitIndex });
    const exitPoint = sourceMovement.position.add(applyExitPoint(exitPointData, sourceMovement.rotation)) as Position;
    return { exitPoint, exitPointData, exitIndex };
}

type Quadrant = 'frontQuadrant' | 'sidesQuadrant' | 'rearQuadrant';
function getQuadrantForAngle(shipAngle: Angle, fireAngle: Angle): Quadrant {
    const absAngle = Math.abs(shipAngle.subtract(fireAngle).angle);
    if (absAngle < Math.PI / 4) return 'frontQuadrant';
    if (absAngle > 3 * Math.PI / 4) return 'rearQuadrant';
    return 'sidesQuadrant';
}

function getQuadrant(source: Position, angle: Angle, target: Position): Quadrant {
    return getQuadrantForAngle(angle, target.subtract(source).angle);
}

/**
 * Returns true if firing a turret along `fireAngle` from a ship facing
 * `shipAngle` falls inside one of the weapon's configured blind spots.
 */
export function isAngleInTurretBlindSpot(
    shipAngle: Angle, fireAngle: Angle, blindSpots?: TurretBlindSpots,
): boolean {
    if (!blindSpots || (!blindSpots.front && !blindSpots.side && !blindSpots.back)) return false;
    const quadrant = getQuadrantForAngle(shipAngle, fireAngle);
    switch (quadrant) {
        case 'frontQuadrant': return blindSpots.front;
        case 'sidesQuadrant': return blindSpots.side;
        case 'rearQuadrant': return blindSpots.back;
        default: return assertNever(quadrant, 'Unknown turret quadrant');
    }
}

export function sampleInaccuracy(accuracy: number, rng: ShotRng) {
    return 2 * (rng.next() - 0.5) * accuracy * (2 * Math.PI / 360);
}

/** Returns evenly spaced angles centered around zero with a given spacing inbetween. */
export function getEvenlySpacedAngles(spacing: number, count: number) {
    const angles: Angle[] = [];
    let offset: number;
    if (count % 2 === 1) {
        angles.push(new Angle(0));
        offset = spacing;
        count--;
    } else {
        offset = spacing / 2;
    }
    for (let i = 0; i < count / 2; i++) {
        const angle = i * spacing + offset;
        angles.push(new Angle(angle), new Angle(-angle));
    }
    return angles;
}

export function getRandomInCone(angle: number, count: number, rng: ShotRng) {
    const angles: Angle[] = [];
    for (let i = 0; i < count; i++) angles[i] = new Angle((2 * rng.next() - 1) * angle);
    return angles;
}

export { OwnerComponent, SourceComponent };
export const ShotSeedComponent = new Component<{ seed: number }>('ShotSeedComponent');
export const ShotPresentationDelayComponent = new Component<number>('ShotPresentationDelay');

export interface AttackIntent { target: string; }
/**
 * Immutable per-shot targeting evidence. Server-local so a client cannot
 * attach or rewrite targeting evidence on an in-flight projectile.
 */
export const AttackIntentComponent = new Component<AttackIntent>('AttackIntentComponent');
replicationPolicies.register(AttackIntentComponent, {
    codec: t.type({ target: t.string }), authority: 'local-only',
});

export function setAttackIntent(entity: Entity, target?: string): void {
    if (target) entity.components.set(AttackIntentComponent, { target });
    else entity.components.delete(AttackIntentComponent);
}

export function inheritedAttackTarget(
    currentTarget: string | undefined, attackIntent: AttackIntent | undefined,
): string | undefined {
    return attackIntent?.target ?? currentTarget;
}

export function attackOriginLocked(
    destructionStarted: boolean | undefined, armorCurrent: number | undefined,
): boolean {
    return Boolean(destructionStarted) || (armorCurrent !== undefined && armorCurrent <= 0);
}

const FireFromEntityQuery = new Query([
    Optional(WeaponsComponent), Entities, MovementStateComponent, AnimationComponent, UUID,
    Optional(OwnerComponent), Optional(TargetComponent), Optional(DestructionStartedComponent),
    Optional(ArmorComponent), GetEntity, TimeResource, Optional(ArenaProtectionStateResource),
    Optional(PlatformResource),
] as const, 'FireFromEntityQuery');

const SubsQuery = new Query([
    WeaponEntries, MovementStateComponent, Optional(SubCounts), Optional(OwnerComponent),
    Optional(TargetComponent), Optional(AttackIntentComponent), GetEntity,
    Optional(ShotSeedComponent), TimeResource, Optional(ShotPresentationDelayComponent),
    Optional(MovementPlaybackComponent),
] as const);

const FireLogSourceQuery = new Query([
    MovementStateComponent, AnimationComponent, Optional(OwnerComponent),
    Optional(TargetComponent), Optional(DestructionStartedComponent), Optional(ArmorComponent),
] as const, 'FireLogSourceQuery');

const ConstructorQuery = new Query([
    Entities, Emit, WeaponEntries, SingletonComponent, EntityBudgetResource, GetWorld,
] as const);

export const VulnerableToPD = new Component<undefined>('VulnerableToPD');
const PointDefenseQuery = new Query([
    MovementStateComponent, Optional(OwnerComponent), UUID, Optional(TargetComponent), VulnerableToPD,
] as const);

export interface ShotCreation {
    seed: number;
    inaccuracy: number;
    createdAt: number;
    fastForwardMs: number;
    entityId?: string;
    reconcile?: boolean;
    presentationDelayMs?: number;
    playback?: MovementPlayback;
}

export interface FiredShot {
    entity: Entity;
    position: Position;
    rotation: Angle;
    sourceVelocity: Vector;
    target?: string;
    inaccuracy: number;
}

export function isPointDefenseGuidance(guidance: WeaponData['guidance']): boolean {
    return guidance === 'pointDefense' || guidance === 'pointDefenseBeam';
}

export const POINT_DEFENSE_SOUND_COOLDOWN_MS = 350;

export abstract class WeaponEntry {
    protected entities: EntityMap;
    protected emit: EmitFunction;
    protected budget: EntityBudget;
    protected world: World;
    protected abstract pointDefenseRangeSquared: number;
    readonly syncAsFireEvent: boolean = true;
    private lastPdSoundAt = new Map<string, number>();

    constructor(public data: WeaponData, protected runQuery: RunQueryFunction) {
        let weaponEntries: Gettable<WeaponEntry | undefined>;
        [this.entities, this.emit, weaponEntries, , this.budget, this.world] = runQuery(ConstructorQuery)[0];
        if ('submunitions' in this.data) {
            for (const sub of this.data.submunitions) weaponEntries.get(sub.id);
        }
    }

    getEntityMap(): EntityMap {
        return this.entities;
    }

    protected shouldEmitWeaponSound(source: string | undefined, nowMs: number): boolean {
        if (!this.data.sound) {
            return false;
        }
        if (!isPointDefenseGuidance(this.data.guidance)) {
            return true;
        }
        const key = source ?? '';
        const last = this.lastPdSoundAt.get(key);
        if (last !== undefined && nowMs >= last && nowMs - last < POINT_DEFENSE_SOUND_COOLDOWN_MS) {
            return false;
        }
        if (this.lastPdSoundAt.size > 64) {
            for (const [k, t] of this.lastPdSoundAt) {
                if (nowMs < t || nowMs - t >= POINT_DEFENSE_SOUND_COOLDOWN_MS) {
                    this.lastPdSoundAt.delete(k);
                }
            }
        }
        this.lastPdSoundAt.set(key, nowMs);
        return true;
    }

    protected guidance(exitPoint: Position, source: MovementState, target: MovementState) {
        return firstOrderWithFallback(
            exitPoint, source.velocity, target.position, target.velocity, this.data.shotSpeed);
    }

    abstract fire(position: Position, angle: Angle, owner?: string, target?: string,
        source?: string, sourceVelocity?: Vector, exitPointData?: ExitPointData,
        shot?: ShotCreation): Entity | undefined;

    fireFromEntity(source: string, seed: number, inaccuracy = true, exitIndex?: number): Entity | undefined {
        return this.fireFromEntityDetailed(source, seed, inaccuracy, exitIndex)?.entity;
    }

    fireFromEntityDetailed(source: string, seed: number, inaccuracy = true, exitIndex?: number,
        extras?: { entityId?: string; target?: string }): FiredShot | undefined {
        if (isPointDefenseGuidance(this.data.guidance) && this.runQuery(PointDefenseQuery).length === 0) {
            return undefined;
        }
        const entities = this.entities;
        const entity = entities.get(source);
        if (!entity) return undefined;
        const comps = entity.components;
        const movement = comps.get(MovementStateComponent);
        const animation = comps.get(AnimationComponent);
        if (!movement || !animation) return undefined;
        const time = this.world.resources.get(TimeResource);
        if (!time) return undefined;
        let weapons = comps.get(WeaponsComponent);
        const uuid = source;
        let owner = comps.get(OwnerComponent);
        const targetVal = comps.get(TargetComponent);
        const destructionStarted = comps.get(DestructionStartedComponent);
        const armor = comps.get(ArmorComponent);
        const protectionState = this.world.resources.get(ArenaProtectionStateResource);
        const platform = this.world.resources.get(PlatformResource);
        if (attackOriginLocked(destructionStarted, armor?.current)) return undefined;
        if (!isPointDefenseGuidance(this.data.guidance)
            && isShipWeaponsJammed(protectionState, entity, uuid, time.time, platform)) {
            return undefined;
        }
        owner = owner ?? { owner: uuid };

        let target = extras?.target ?? targetVal?.target;
        if (target && !entities.has(target)) {
            target = undefined;
            if (targetVal) targetVal.target = undefined;
        }
        target = stripProtectedTargetForAttacker(
            target,
            entities,
            entity,
            isPointDefenseGuidance(this.data.guidance),
        );
        let weapon: WeaponLocalState;
        if (exitIndex !== undefined) {
            weapon = { ...getDefaultWeaponLocalState(), exitIndex };
        } else {
            if (!weapons) {
                weapons = new DefaultMap(getDefaultWeaponLocalState);
                entity.components.set(WeaponsComponent, weapons);
            }
            weapon = weapons.get(this.data.id);
        }
        const { exitPoint, exitPointData } = getNextExitpoint(movement, animation, this.data, weapon, exitIndex);
        const targetMovement = target ? entities.get(target)?.components.get(MovementStateComponent) : undefined;

        let angle = movement.rotation;
        const guidance = this.data.guidance;
        switch (guidance) {
            case 'unguided':
            case 'guided':
            case 'rocket':
            case 'freefallBomb':
            case 'beam':
            case 'bay':
                break;
            case 'frontQuadrant':
            case 'sidesQuadrant':
                if (targetMovement && getQuadrant(movement.position, movement.rotation, targetMovement.position) === guidance) {
                    angle = this.guidance(exitPoint, movement, targetMovement);
                }
                break;
            case 'rearQuadrant':
                angle = angle.add(Math.PI);
                if (targetMovement && getQuadrant(movement.position, movement.rotation, targetMovement.position) === 'rearQuadrant') {
                    angle = this.guidance(exitPoint, movement, targetMovement);
                }
                break;
            case 'turret':
            case 'beamTurret': {
                // Player ships can fire turrets straight ahead untargeted; NPCs require a target.
                const isPlayer = entity.components.has(PlayerShipSelector) || entity.components.has(PlayerStateComponent);
                if (!target && !isPlayer) return undefined;
                if (targetMovement) angle = this.guidance(exitPoint, movement, targetMovement);
                if (isAngleInTurretBlindSpot(movement.rotation, angle, this.data.turretBlindSpots)) return undefined;
                break;
            }
            case 'pointDefense':
            case 'pointDefenseBeam': {
                let closest: MovementState | undefined;
                let closestUuid: string | undefined;
                let distance2 = Infinity;
                for (const [pdMovement, pdOwner, pdUuid, pdTarget] of this.runQuery(PointDefenseQuery)) {
                    const pdOwnerId = pdOwner?.owner ?? pdUuid;
                    if (
                        pdOwnerId === owner.owner
                        || pdOwnerId === source
                        || areSameFleet(pdUuid, source, entities)
                    ) {
                        continue;
                    }
                    if (pdTarget?.target !== owner.owner && pdTarget?.target !== source) continue;
                    const newDistance2 = pdMovement.position.subtract(exitPoint).lengthSquared;
                    if (newDistance2 >= distance2) continue;
                    const aimAngle = this.guidance(exitPoint, movement, pdMovement);
                    if (isAngleInTurretBlindSpot(movement.rotation, aimAngle, this.data.turretBlindSpots)) continue;
                    closest = pdMovement;
                    closestUuid = pdUuid;
                    distance2 = newDistance2;
                }
                if (!closest || distance2 > this.pointDefenseRangeSquared) return undefined;
                angle = this.guidance(exitPoint, movement, closest);
                target = closestUuid;
                if (isAngleInTurretBlindSpot(movement.rotation, angle, this.data.turretBlindSpots)) return undefined;
                break;
            }
            default:
                return assertNever(guidance, 'Unknown weapon guidance');
        }

        const inaccuracyOffset = inaccuracy ? sampleInaccuracy(this.data.accuracy, createShotRng(seed)) : 0;
        const shot = this.fire(exitPoint, angle.add(inaccuracyOffset), owner.owner, target,
            source, movement.velocity, exitPointData, {
                seed, inaccuracy: inaccuracyOffset, createdAt: time.time,
                fastForwardMs: 0, entityId: extras?.entityId,
            });
        if (!shot) return undefined;
        const spawned = shot.components.get(MovementStateComponent);
        return {
            entity: shot,
            position: Position.fromVectorLike(spawned?.position ?? exitPoint),
            rotation: spawned ? Angle.fromAngleLike(spawned.rotation) : angle.add(inaccuracyOffset),
            sourceVelocity: new Vector(movement.velocity.x, movement.velocity.y),
            target,
            inaccuracy: inaccuracyOffset,
        };
    }

    /**
     * Authoritative server fire from a pose the owning client already
     * predicted. Returns undefined for point defense or implausible poses.
     */
    fireFromPose(source: string, shot: {
        seed: number; exitIndex: number; at: number; position: Position; rotation: Angle;
        sourceVelocity: Vector; inaccuracy: number; entityId: string; target?: string;
    }, now: number, maxAgeMs: number, maxDistance: number): FiredShot | undefined {
        if (isPointDefenseGuidance(this.data.guidance)) return undefined;
        const age = now - shot.at;
        if (!Number.isFinite(age) || age < -maxAgeMs || age > maxAgeMs) return undefined;
        if (
            !Number.isFinite(shot.position.x)
            || !Number.isFinite(shot.position.y)
            || !Number.isFinite(shot.rotation.angle)
            || !Number.isFinite(shot.sourceVelocity.x)
            || !Number.isFinite(shot.sourceVelocity.y)
            || !Number.isFinite(shot.inaccuracy)
        ) {
            return undefined;
        }
        const accuracyRad = Math.max(0, this.data.accuracy) * (2 * Math.PI / 360);
        if (Math.abs(shot.inaccuracy) > accuracyRad + 1e-4) return undefined;

        const result = this.runQuery(FireFromEntityQuery, source)[0];
        if (!result) return undefined;

        const [, entities, movement, animation, uuid, owner, targetVal,
            destructionStarted, armor, shooterEntity, , protectionState, platform] = result;
        if (attackOriginLocked(destructionStarted, armor?.current)) return undefined;
        if (isShipWeaponsJammed(protectionState, shooterEntity, uuid, now, platform)) return undefined;
        const offset = shot.position.subtract(movement.position);
        const dx = Math.abs(offset.x) > BOUNDARY ? BOUNDARY * 2 - Math.abs(offset.x) : offset.x;
        const dy = Math.abs(offset.y) > BOUNDARY ? BOUNDARY * 2 - Math.abs(offset.y) : offset.y;
        if (dx * dx + dy * dy > maxDistance * maxDistance) return undefined;

        const physics = shooterEntity.components.get(MovementPhysicsComponent);
        // Browser player ships scale acceleration and turn rate by 1.25x (PLAYER_PHYSICS_MULTIPLIER).
        const playerPhysicsMult = shooterEntity.components.has(PlayerStateComponent) ? 1.25 : 1.0;
        const maxAccel = Math.max(300, (physics?.acceleration ?? 600) * playerPhysicsMult);
        const maxSpeed = Math.max(400, (physics?.maxVelocity ?? 600) * playerPhysicsMult);
        const isInertialess = physics?.movementType === MovementType.INERTIALESS;
        const maxVelDelta = isInertialess
            ? Math.max(450, maxSpeed * 2.2 + 300)
            : Math.max(350, maxAccel * 0.8 + maxSpeed * 0.75 + 250);
        const maxAllowedSpeed = Math.max(movement.velocity.length + 350, maxSpeed * 2.2 + 250);
        if (
            shot.sourceVelocity.length > maxAllowedSpeed
            || shot.sourceVelocity.subtract(movement.velocity).length > maxVelDelta
        ) {
            return undefined;
        }

        const effectiveLatencySec = Math.min(0.4, Math.max(0.12, Math.abs(age) / 1000 + 0.12));
        const maxTurnRate = Math.max(2, (physics?.turnRate ?? 6) * playerPhysicsMult);
        const turnMargin = Math.min(Math.PI * 0.65, maxTurnRate * effectiveLatencySec);
        const leadSlack = Math.min(
            Math.PI / 3,
            Math.asin(Math.min(0.95, 650 / Math.max(220, this.data.shotSpeed || 600))),
        );
        const angleDiffFromNose = Math.abs(shot.rotation.subtract(movement.rotation).angle);
        switch (this.data.guidance) {
            case 'turret':
            case 'beamTurret': {
                const blindAllowance = Math.min(Math.PI / 3, turnMargin);
                if (
                    isAngleInTurretBlindSpot(movement.rotation, shot.rotation, this.data.turretBlindSpots)
                    && isAngleInTurretBlindSpot(movement.rotation.add(blindAllowance), shot.rotation, this.data.turretBlindSpots)
                    && isAngleInTurretBlindSpot(movement.rotation.add(-blindAllowance), shot.rotation, this.data.turretBlindSpots)
                ) {
                    return undefined;
                }
                break;
            }
            case 'frontQuadrant':
                if (angleDiffFromNose > Math.PI / 4 + leadSlack + turnMargin + accuracyRad + 0.1) return undefined;
                break;
            case 'sidesQuadrant':
                if (angleDiffFromNose > (3 * Math.PI) / 4 + leadSlack + turnMargin + accuracyRad + 0.1) return undefined;
                break;
            case 'rearQuadrant': {
                const angleDiffFromRear = Math.abs(shot.rotation.subtract(movement.rotation.add(Math.PI)).angle);
                if (angleDiffFromRear > Math.PI / 4 + leadSlack + turnMargin + accuracyRad + 0.1) return undefined;
                break;
            }
            case 'unguided':
            case 'guided':
            case 'rocket':
            case 'freefallBomb':
            case 'beam':
            case 'bay':
                if (angleDiffFromNose > Math.min(Math.PI * 0.72, turnMargin + accuracyRad + 0.3)) return undefined;
                break;
            default:
                return undefined;
        }

        let target = shot.target ?? targetVal?.target;
        if (target && !entities.has(target)) target = undefined;
        target = stripProtectedTargetForAttacker(target, entities, shooterEntity, false);
        const { exitPointData } = getNextExitpoint(movement, animation, this.data,
            { ...getDefaultWeaponLocalState(), exitIndex: shot.exitIndex }, shot.exitIndex);
        const fastForwardMs = Math.max(0, age);
        const entity = this.fire(shot.position, shot.rotation, owner?.owner ?? source, target,
            source, shot.sourceVelocity, exitPointData, {
                seed: shot.seed, inaccuracy: shot.inaccuracy,
                createdAt: now - fastForwardMs, fastForwardMs, entityId: shot.entityId,
            });
        if (!entity) return undefined;
        return {
            entity,
            position: Position.fromVectorLike(shot.position),
            rotation: Angle.fromAngleLike(shot.rotation),
            sourceVelocity: new Vector(shot.sourceVelocity.x, shot.sourceVelocity.y),
            target,
            inaccuracy: shot.inaccuracy,
        };
    }

    reconcileFromLog(source: string, shot: FireLogShot, now: number,
        presentationDelayMs = 0, clock?: PeerClock): void {
        // Do not resurrect a prediction that already hit something or expired.
        if (this.entities.has(loggedShotEntityId(source, shot.seq))) {
            this.fireFromLog(source, shot, now, true, presentationDelayMs, clock);
        }
    }

    fireFromLog(source: string, shot: FireLogShot, now: number,
        reconcile = false, presentationDelayMs = 0, clock?: PeerClock): Entity | undefined {
        const duration = 'shotDuration' in this.data ? this.data.shotDuration : 0;
        const timing = fireLogReplayTiming(shot.at + presentationDelayMs, now, duration);
        if (timing.expired) {
            if (reconcile) this.entities.delete(loggedShotEntityId(source, shot.seq));
            return undefined;
        }
        const result = this.runQuery(FireLogSourceQuery, source)[0];
        if (!result) return undefined;
        // A ship dying after firing does not cancel shots already accepted by the server.
        const [movement, animation, owner] = result;
        const { exitPointData } = getNextExitpoint(movement, animation, this.data,
            { ...getDefaultWeaponLocalState(), exitIndex: shot.exitIndex }, shot.exitIndex);
        const sourceVelocity = shot.sourceVelocity
            ? new Vector(shot.sourceVelocity.x, shot.sourceVelocity.y) : movement.velocity;
        return this.fire(
            Position.fromVectorLike(shot.position), Angle.fromAngleLike(shot.rotation),
            owner?.owner ?? source, shot.target, source, sourceVelocity, exitPointData, {
                seed: shot.seed, inaccuracy: shot.inaccuracy ?? 0,
                createdAt: timing.createdAt, fastForwardMs: timing.fastForwardMs,
                entityId: loggedShotEntityId(source, shot.seq), reconcile, presentationDelayMs,
                playback: clock ? {
                    clock, createdAt: shot.at - clock.offset,
                    cursor: now - presentationDelayMs - clock.offset, deltaMs: 0, delayMs: presentationDelayMs,
                } : undefined,
            });
    }

    fireSubs(source: string, sourceExpired = false, position?: Position): Entity[] {
        if (!('submunitions' in this.data)) return [];
        const result = this.runQuery(SubsQuery, source)[0];
        if (!result) return [];

        let [weaponEntries, movement, subCounts, owner, target, attackIntent,
            sourceEntity, shotSeed, time, presentationDelayMs, playback] = result;
        if (!shotSeed) return [];
        if (!owner) {
            owner = { owner: source };
            sourceEntity.components.set(OwnerComponent, owner);
        }
        if (!subCounts) {
            subCounts = new DefaultMap(() => 0);
            sourceEntity.components.set(SubCounts, subCounts);
        }

        const subs: Entity[] = [];
        const rng = createShotRng(shotSeed.seed);
        for (const sub of this.data.submunitions) {
            if (subCounts.get(sub.id) > sub.limit || (!sub.subIfExpire && sourceExpired)) continue;
            const subWeapon = weaponEntries.getCached(sub.id);
            if (!subWeapon) continue;

            const angles = sub.theta < 0
                ? getEvenlySpacedAngles(Math.abs(sub.theta), sub.count)
                : getRandomInCone(sub.theta, sub.count, rng);
            for (let i = 0; i < sub.count; i++) {
                const seed = Math.floor(rng.next() * 0x1_0000_0000) >>> 0;
                const subEntity = subWeapon.fire(
                    position ?? movement.position, movement.rotation.add(angles[i]),
                    owner.owner, inheritedAttackTarget(target?.target, attackIntent),
                    source, undefined, undefined, {
                        seed, inaccuracy: 0, createdAt: time.time, fastForwardMs: 0, presentationDelayMs,
                        playback: playback ? { ...playback, createdAt: playback.cursor, deltaMs: 0 } : undefined,
                    });
                if (!subEntity) continue;
                subs.push(subEntity);
                const newCounts = new DefaultMap(() => 0, subCounts);
                newCounts.set(sub.id, newCounts.get(sub.id) + 1);
                subEntity.components.set(SubCounts, newCounts);
            }
        }
        return subs;
    }
}

class WeaponEntryGettable extends Gettable<WeaponEntry | undefined> {
    constructor(
        private readonly gameData: GameDataInterface,
        private readonly constructEntry: (data: WeaponData) => WeaponEntry | undefined,
    ) {
        super(async (id, priority) => {
            const weaponData = this.gameData.data.Weapon.gotten?.[id]
                ?? await this.gameData.data.Weapon.get(id, priority);
            return this.gotten[id] ?? this.constructEntry(weaponData);
        });
    }

    override async get(id: string, priority = 0): Promise<WeaponEntry | undefined> {
        const existing = this.gotten[id];
        if (existing !== undefined) {
            return existing;
        }
        if (!(id in this.data)) {
            this.data[id] = this.getFunction(id, priority);
        }
        const pending = this.data[id];
        try {
            const entry = await pending;
            if (entry !== undefined) {
                if (this.gotten[id] === undefined) {
                    this.gotten[id] = entry;
                }
                return this.gotten[id];
            }
            // Never cache `undefined` when a weapon constructor has not registered yet.
            if (this.data[id] === pending) {
                delete this.data[id];
            }
            return undefined;
        } catch (e) {
            if (this.data[id] === pending) {
                delete this.data[id];
            }
            throw e;
        }
    }

    override getCached(id: string): WeaponEntry | undefined {
        const existing = this.gotten[id];
        if (existing !== undefined) {
            return existing;
        }
        // Read `Weapon.gotten` directly (side-effect-free) so preloaded weapons
        // construct lazily on first use without triggering background fetches or
        // warnings when a weapon ID is missing or its constructor isn't ready yet.
        const cachedData = this.gameData.data.Weapon.gotten?.[id];
        if (cachedData !== undefined) {
            const entry = this.constructEntry(cachedData);
            if (entry !== undefined) {
                this.gotten[id] = entry;
            }
            return entry;
        }
        return super.getCached(id);
    }
}

export function registerWeaponConstructor(
    world: World,
    type: WeaponData['type'],
    ctor: WeaponEntryConstructor,
): void {
    const weaponConstructors = world.resources.get(WeaponConstructors);
    if (!weaponConstructors) {
        throw new Error('Expected WeaponConstructors to exist');
    }
    weaponConstructors.set(type, ctor);
}

export const FireWeaponPlugin: Plugin = {
    name: 'FireWeaponPlugin',
    build(world) {
        const gameData = world.resources.get(GameDataResource);
        assert(gameData, 'Expected GameDataResource to exist');
        const runQuery = world.resources.get(RunQuery);
        assert(runQuery, 'Expected RunQuery to exist');
        const deltaMaker = world.resources.get(DeltaResource);
        assert(deltaMaker, 'Expected DeltaMaker to exist');

        deltaMaker.addComponent(OwnerComponent, { componentType: OwnerComponentType });

        world.addSystem(AdvanceNetworkPlaybackSystem);
        world.addSystem(WeaponsComponentProvider);
        world.addComponent(WeaponsComponent);
        // Server-local presence marker used by point-defense targeting (not delta-serialized).
        world.addComponent(VulnerableToPD);
        world.addComponent(OwnerComponent);
        world.addComponent(SourceComponent);
        world.addComponent(ShotSeedComponent);
        world.addComponent(AttackIntentComponent);

        const weaponConstructors = new Map<WeaponData['type'], WeaponEntryConstructor>();
        world.resources.set(WeaponConstructors, weaponConstructors);

        const constructEntry = (data: WeaponData): WeaponEntry | undefined => {
            const Ctor = weaponConstructors.get(data.type);
            return Ctor ? new Ctor(data, runQuery) : undefined;
        };
        const weaponEntries = new WeaponEntryGettable(gameData, constructEntry);

        world.resources.set(WeaponEntries, weaponEntries);
        world.resources.set(FireSubs, (id: string, source: string, sourceExpired?: boolean) =>
            weaponEntries.getCached(id)?.fireSubs(source, sourceExpired) ?? []);
    },
};
