import { ProjectileWeaponData, WeaponData } from 'novadatainterface/WeaponData';
import { Emit, EmitNow, Entities, GetEntity, RunQueryFunction, UUID } from 'nova_ecs/arg_types';
import { Angle } from 'nova_ecs/datatypes/angle';
import { BOUNDARY, Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Entity } from 'nova_ecs/entity';
import { DeleteEvent, EcsEvent } from 'nova_ecs/events';
import { Optional } from 'nova_ecs/optional';
import { Plugin } from 'nova_ecs/plugin';
import {
    advanceMovementState,
    GuidanceTargetTrackComponent,
    MovementPhysicsComponent,
    MovementStateComponent,
    MovementType,
    MovementSystem,
    queueGuidanceTargetSnapshot,

    RemoteMovementPresentationComponent,
    RemoteMovementPresentationSystem,
    sampleGuidanceTarget,
} from 'nova_ecs/plugins/movement_plugin';
import { CommunicatorResource, MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { AdvanceNetworkPlaybackSystem, MovementPlaybackComponent, NetworkReceivePhase } from 'nova_ecs/plugins/network_timing';
import { ProvideAsync } from "nova_ecs/provide_async";
import { Query } from "nova_ecs/query";
import { System } from 'nova_ecs/system';
import { SingletonComponent } from 'nova_ecs/world';
import * as SAT from "sat";
import { v4 } from 'uuid';
import { FactoryQueue } from '../common/factory_queue';
import { AnimationComponent } from './animation_plugin';
import { BlastAsteroidMinerComponent, BlastDamageComponent, BlastIgnoreComponent } from './blast_plugin';
import { CompositeHull, HitboxHullComponent, hullFromAnimation, HurtboxHullComponent, recordSpawnMovementStart, SweptCollisionContact } from './collisions_plugin';
import { CollisionEvent, CollisionHitterComponent, CollisionVulnerabilityComponent } from './collision_interaction';
import { CreateTime } from './create_time';
import { applyOptimisticClientHitDamage, DamagedEvent, ZeroArmorEvent } from './death_plugin';
import { reserveEntity } from './entity_budget';
import { ExitPointData } from './exit_point';
import { AttackIntentComponent, FireSubs, OwnerComponent, ShotCreation, ShotSeedComponent, SourceComponent, SubCounts, VulnerableToPD, WeaponEntry, registerWeaponConstructor, setAttackIntent } from './fire_weapon_plugin';
import { GameDataResource } from './game_data_resource';
import { firstOrderWithFallback, Guidance, GuidanceComponent } from './guidance';
import { PlatformResource } from './platform_plugin';
import { ArmorComponent, ShieldComponent } from './health_plugin';
import { ProjectileBlastHull, ProjectileComponent, ProjectileDataComponent } from './projectile_data';
import { ReturnToQueueComponent } from './return_to_queue_plugin';
import { SoundEvent } from './sound_event';
import { Stat } from './stat';
import { ShotPresentationDelayComponent } from './fire_weapon_plugin';
import { getFireSyncLocalState, loggedShotEntityId, parseLoggedShotEntityId, recordShotImpact, ShotImpact, ShotImpactLogComponent, FireLogComponent, FireIntentComponent } from './fire_sync';
import { HitFeedbackEvent } from './damage_events';
import { setBeamContact } from './beam_contact';
import { BlastShotComponent } from './blast_plugin';
import { LagCompensationComponent } from './lag_compensation';
import { NetworkTimingResource } from 'nova_ecs/plugins/network_timing';
import { ServerClockOffsetResource } from 'nova_ecs/plugins/multiplayer_plugin';

// Gameplay guidance history must not change with a client's jitter buffer.
export const GUIDANCE_HISTORY_DELAY_MS = 200;
import {
    ArenaProtectionComponent,
    isBlockedByArenaProtection,
    resolveAttackerShipEntity,
    resolveEffectiveShipCombatTier,
} from './arena_protection_component';
import { ConquestBotComponent } from './conquest_config';
import { ShipComponent } from './ship_component';
import { TargetComponent } from './target_component';
import { weaponHitTypes } from './hit_types';

const SourceOwnershipQuery = new Query([
    Optional(MultiplayerData),
    Optional(SourceComponent),
] as const);

function isPlayerOwnedSource(
    source: string | undefined,
    runQuery: RunQueryFunction,
    visited = new Set<string>(),
): boolean {
    if (!source || visited.has(source)) {
        return false;
    }
    visited.add(source);

    const result = runQuery(SourceOwnershipQuery, source)[0];
    if (!result) {
        return false;
    }
    const [multiplayer, parentSource] = result;
    if (multiplayer) {
        return multiplayer.owner !== 'server';
    }
    return isPlayerOwnedSource(parentSource, runQuery, visited);
}

class ProjectileWeaponEntry extends WeaponEntry {
    declare data: ProjectileWeaponData;
    private factoryQueue: FactoryQueue<Entity>;
    protected pointDefenseRangeSquared: number;

    constructor(data: WeaponData, runQuery: RunQueryFunction) {
        if (data.type !== 'ProjectileWeaponData') {
            throw new Error('Data must be ProjectileWeaponData');
        }
        super(data, runQuery);

        this.pointDefenseRangeSquared = (data.physics.speed * data.shotDuration / 1000) ** 2;

        const queueHolder = {} as { queue: FactoryQueue<Entity> };

        const hitTypes = weaponHitTypes(data);

        this.factoryQueue = new FactoryQueue(() => {
            const projectile = new Entity(this.data.name)
                .addComponent(ProjectileDataComponent, this.data)
                .addComponent(ProjectileComponent, { id: this.data.id })
                .addComponent(AnimationComponent, this.data.animation)
                .addComponent(MovementStateComponent, {
                    position: new Position(0, 0),
                    rotation: new Angle(0),
                    velocity: new Vector(0, 0),
                    accelerating: this.data.guidance === 'rocket' ? 1 : 0,
                    turning: 0,
                    turnBack: false,
                }).addComponent(MovementPhysicsComponent, {
                    acceleration: this.data.physics.acceleration || 1200,
                    maxVelocity: this.data.guidance === 'rocket' ?
                        this.data.physics.speed : Infinity,
                    turnRate: this.data.physics.turnRate,
                    movementType: this.data.guidance === 'guided'
                        ? MovementType.INERTIALESS : MovementType.INERTIAL,
                }).addComponent(CollisionHitterComponent, {
                    hitTypes,
                }).addComponent(ReturnToQueueComponent, queueHolder);

            if (this.data.vulnerableTo.length) {
                projectile.addComponent(CollisionVulnerabilityComponent, {
                    vulnerableTo: new Set(this.data.vulnerableTo),
                });
                // Provide an immediate circular hitbox so point-defense weapons
                // can intercept rockets/missiles on Tick 0 and HitboxHullProvider
                // does not run 36-frame async polygon construction per rocket.
                projectile.addComponent(
                    HitboxHullComponent,
                    new CompositeHull([new SAT.Circle(new SAT.Vector(0, 0), 6)]),
                );
            }
            if (this.data.guidance === 'guided') {
                projectile.addComponent(GuidanceComponent, {
                    guidance: Guidance.firstOrder,
                });
            }
            if (this.data.vulnerableTo.includes('pointDefense')) {
                projectile.addComponent(VulnerableToPD, undefined);
                projectile.addComponent(ShieldComponent, new Stat({
                    current: this.data.physics.shield,
                    max: this.data.physics.shield,
                    recharge: this.data.physics.shieldRecharge,
                }));
                projectile.addComponent(ArmorComponent, new Stat({
                    current: this.data.physics.armor,
                    max: this.data.physics.armor,
                    recharge: this.data.physics.armorRecharge,
                }));
            }

            if (this.data.proxRadius) {
                const proxHull = new CompositeHull([
                    new SAT.Circle(new SAT.Vector(0, 0), this.data.proxRadius)
                ]);
                projectile.components.set(HurtboxHullComponent, proxHull);
            } else {
                // Provide an immediate fallback hurtbox circle so newly dequeued
                // projectiles can collide on Tick 0 before ProjectileHurtboxProvider's
                // async sprite-sheet hull resolves.
                const fallbackHull = new CompositeHull([
                    new SAT.Circle(new SAT.Vector(0, 0), 3)
                ]);
                projectile.components.set(HurtboxHullComponent, fallbackHull);
            }

            if (this.data.blastRadius) {
                const blastHull = new CompositeHull([
                    new SAT.Circle(new SAT.Vector(0, 0), this.data.blastRadius)
                ]);
                projectile.components.set(ProjectileBlastHull, blastHull);
            }

            return projectile;
        }, 2);
        queueHolder.queue = this.factoryQueue;
    }

    fire(position: Position, angle: Angle, owner?: string, target?: string,
        source?: string, sourceVelocity?: Vector, _exitPointData?: ExitPointData,
        shot?: ShotCreation): Entity | undefined {
        if (!shot) {
            throw new Error('Projectile shots require deterministic creation data');
        }

        let vx = 0;
        let vy = 0;
        if (this.data.guidance !== 'guided' && sourceVelocity) {
            vx += sourceVelocity.x;
            vy += sourceVelocity.y;
        }
        if (this.data.guidance !== 'rocket') {
            vx += Math.sin(angle.angle) * this.data.physics.speed;
            vy += -Math.cos(angle.angle) * this.data.physics.speed;
        }
        const velocity = new Vector(vx, vy);

        const existing = shot.entityId ? this.entities.get(shot.entityId) : undefined;
        if (existing && !shot.reconcile) {
            return existing;
        }

        const projectile = existing ?? this.factoryQueue.dequeue();
        if (!projectile) {
            return undefined;
        }

        const movementState = projectile.components.get(MovementStateComponent)!;
        const previousPosition = existing
            ? movementState.position
            : undefined;
        const previousRotation = existing
            ? movementState.rotation
            : undefined;
        const previousVelocity = existing
            ? movementState.velocity
            : undefined;
        if (!existing || shot.fastForwardMs > 0) {
            movementState.position = new Position(position.x, position.y);
            movementState.rotation = new Angle(angle.angle);
            movementState.velocity = velocity;
            movementState.turning = 0;
            movementState.turnTo = null;
            delete movementState.targetSpeed;
        }

        if (shot.playback && !existing) projectile.components.set(MovementPlaybackComponent, shot.playback);
        else projectile.components.delete(MovementPlaybackComponent);
        projectile.components.set(CreateTime, shot.createdAt);
        projectile.components.set(ShotPresentationDelayComponent, shot.presentationDelayMs ?? 0);
        projectile.components.delete(SubCounts);
        projectile.components.set(ShotSeedComponent, { seed: shot.seed });

        if (target) {
            projectile.components.set(TargetComponent, { target });
        } else {
            projectile.components.delete(TargetComponent);
        }
        setAttackIntent(projectile, target);

        if (source) {
            projectile.components.set(SourceComponent, source);
        } else {
            projectile.components.delete(SourceComponent);
        }

        if (owner) {
            projectile.components.set(OwnerComponent, {owner: owner});
        } else {
            projectile.components.delete(OwnerComponent);
        }

        const armor = projectile.components.get(ArmorComponent);
        if (armor) {
            armor.current = armor.max;
        }

        const shield = projectile.components.get(ShieldComponent);
        if (shield) {
            shield.current = shield.max;
        }

        if (shot.fastForwardMs > 0) {
            if (!existing) {
                recordSpawnMovementStart(projectile, position);
            }
            const physics = projectile.components.get(MovementPhysicsComponent)!;
            const guidance = projectile.components.get(GuidanceComponent);
            const targetEntity = target
                ? this.entities.get(target)
                : undefined;
            const onStep = guidance && targetEntity
                ? (state: typeof movementState, _stepSeconds: number,
                    elapsedSeconds: number) => {
                    const targetMovement = sampleGuidanceTarget(
                        targetEntity,
                        shot.createdAt + elapsedSeconds * 1000
                            - (shot.presentationDelayMs ?? 0) - GUIDANCE_HISTORY_DELAY_MS,
                        this.entities,
                    );
                    if (targetMovement) {
                        state.turnTo = firstOrderWithFallback(
                            state.position,
                            state.velocity,
                            targetMovement.position,
                            targetMovement.velocity,
                            this.data.shotSpeed,
                        );
                    }
                }
                : undefined;
            Object.assign(movementState, advanceMovementState(
                movementState,
                physics,
                shot.fastForwardMs / 1000,
                this.entities,
                onStep,
            ));
            // When reconciling our own already-flying predicted shot, if the
            // local projectile has already been advancing (`previousPosition`
            // moved away from the muzzle) and agrees within normal RTT/clock
            // jitter (< 36px), preserve the smooth local in-flight position
            // instead of snapping the projectile backward or forward in mid-air!
            if (existing && shot.reconcile && previousPosition && previousRotation && previousVelocity) {
                const worldPeriod = BOUNDARY * 2;
                let mdx = previousPosition.x - position.x;
                if (mdx >= BOUNDARY) mdx -= worldPeriod;
                else if (mdx < -BOUNDARY) mdx += worldPeriod;
                let mdy = previousPosition.y - position.y;
                if (mdy >= BOUNDARY) mdy -= worldPeriod;
                else if (mdy < -BOUNDARY) mdy += worldPeriod;
                const movedFromMuzzleSq = mdx * mdx + mdy * mdy;

                let ddx = movementState.position.x - previousPosition.x;
                if (ddx >= BOUNDARY) ddx -= worldPeriod;
                else if (ddx < -BOUNDARY) ddx += worldPeriod;
                let ddy = movementState.position.y - previousPosition.y;
                if (ddy >= BOUNDARY) ddy -= worldPeriod;
                else if (ddy < -BOUNDARY) ddy += worldPeriod;
                const driftSq = ddx * ddx + ddy * ddy;
                if (movedFromMuzzleSq > 1 && driftSq < 36 * 36) {
                    movementState.position = previousPosition;
                    movementState.rotation = previousRotation;
                    movementState.velocity = previousVelocity;
                }
            }
        }

        const hurtbox = projectile.components.get(HurtboxHullComponent);
        if (hurtbox) {
            hurtbox.pos.x = movementState.position.x;
            hurtbox.pos.y = movementState.position.y;
            hurtbox.angle = movementState.rotation.angle;
        }
        const hitbox = projectile.components.get(HitboxHullComponent);
        if (hitbox) {
            hitbox.pos.x = movementState.position.x;
            hitbox.pos.y = movementState.position.y;
            hitbox.angle = movementState.rotation.angle;
        }

        // Reuse the live prediction and its graphic/budget reservation without
        // an add/delete event or a second muzzle sound.
        if (existing) return projectile;

        const playerOwned = isPlayerOwnedSource(source, this.runQuery);
        if (!reserveEntity(this.budget, projectile, 'projectile', playerOwned)) {
            // The object came from a reusable queue, so return it without
            // retaining a budget reservation when the classic cap is full.
            this.factoryQueue.enqueue(projectile);
            return undefined;
        }
        this.entities.set(shot.entityId ?? v4(), projectile);
        if (this.data.sound
            && (!shot || shot.fastForwardMs <= 250)
            && this.shouldEmitWeaponSound(source ?? owner, shot.createdAt)) {
            const emitVelocity = this.data.loopSound ? movementState.velocity : sourceVelocity;
            const emitterSource = source ?? owner;
            SoundEvent.emit(this.emit, {
                id: this.data.sound,
                loop: this.data.loopSound,
                position: movementState.position,
                ...(emitVelocity ? { velocity: emitVelocity } : {}),
                ...(emitterSource ? { source: emitterSource } : {}),
            });
        }

        return projectile;
    }
}

export const ProjectileExpireEvent = new EcsEvent<boolean>('ProjectileExpire');

const ProjectileLifespanSystem = new System({
    name: 'ProjectileLifespanSystem',
    after: [AdvanceNetworkPlaybackSystem],
    args: [CreateTime, TimeResource, ProjectileDataComponent, FireSubs,
        Entities, UUID, Emit, ProjectileComponent, Optional(MovementPlaybackComponent)] as const,
    step(fireTime, { time }, projectileData, fireSubs, entities, uuid, emit, _projectile, playback) {
        const age = playback ? playback.cursor - playback.createdAt : time - fireTime;
        if (age > projectileData.shotDuration) {
            fireSubs(projectileData.id, uuid, true);
            const self = entities.get(uuid);
            if (!self) {
                console.warn(`Missing projectile ${uuid} that is expiring`);
                return;
            }
            entities.delete(uuid);
            emit(ProjectileExpireEvent, true, [self]);
        }
    },
});

const GuidanceTrackQuery = new Query([
    MovementStateComponent,
    Optional(RemoteMovementPresentationComponent),
    MultiplayerData,
    Optional(GuidanceTargetTrackComponent),
    GetEntity,
] as const);

export const RecordGuidanceTrackSystem = new System({
    name: 'RecordGuidanceTrackSystem',
    // Only replicated entities (ships, asteroids) are guidance or hit-rewind
    // targets. Batch in a single singleton loop to avoid per-entity ECS dispatch.
    args: [GuidanceTrackQuery, TimeResource, PlatformResource, SingletonComponent] as const,
    after: [MovementSystem, RemoteMovementPresentationSystem],
    step(targets, time, platform) {
        const isNode = platform === 'node';
        const now = time.time;
        for (let i = 0; i < targets.length; i++) {
            const row = targets[i];
            if (row[1]) continue; // skip RemoteMovementPresentation
            if (isNode && row[2].owner !== 'server') continue;
            const movement = row[0];
            let track = row[3];
            if (!track) {
                if (movement.velocity.x === 0 && movement.velocity.y === 0
                    && movement.accelerating === 0 && movement.turning === 0) {
                    continue;
                }
                track = { snapshots: [] };
                row[4].components.set(GuidanceTargetTrackComponent, track);
            }
            queueGuidanceTargetSnapshot(track, movement, now);
        }
    },
});

const ProjectileGuidanceSystem = new System({
    name: 'ProjectileGuidanceSystem',
    after: [NetworkReceivePhase, AdvanceNetworkPlaybackSystem],
    args: [MovementStateComponent, TargetComponent,
        Entities, ProjectileDataComponent, TimeResource, GuidanceComponent,
        Optional(ShotPresentationDelayComponent), Optional(MovementPlaybackComponent),
        Optional(SourceComponent), Optional(OwnerComponent)] as const,
    before: [MovementSystem],
    step(movementState, { target }, entities, projectileData, time, _guidance,
        presentationDelayMs, playback, source, owner) {
        if (!target) {
            return;
        }
        const targetEntity = entities.get(target);
        if (!targetEntity) {
            return;
        }
        if (targetEntity.components.get(ArenaProtectionComponent)?.spawnProtected) {
            const resolvedShooter = resolveAttackerShipEntity(
                source ?? owner?.owner,
                entities,
                SourceComponent,
                OwnerComponent,
            );
            const shooterEntity = resolvedShooter?.entity;
            if (shooterEntity) {
                const shooterTier = resolveEffectiveShipCombatTier(
                    shooterEntity,
                    shooterEntity.components.get(ShipComponent)?.id,
                    shooterEntity.components.get(ConquestBotComponent)?.tier,
                );
                if (isBlockedByArenaProtection(shooterTier, true)) {
                    movementState.turnTo = null;
                    return;
                }
            }
        }
        const targetMovement = sampleGuidanceTarget(
            targetEntity,
            (playback ? playback.cursor + playback.clock.offset : time.time - (presentationDelayMs ?? 0)) - GUIDANCE_HISTORY_DELAY_MS,
            entities,
        );
        if (!targetMovement) {
            return;
        }

        movementState.turnTo = firstOrderWithFallback(movementState.position, movementState.velocity,
            targetMovement.position, targetMovement.velocity, projectileData.shotSpeed)
    }
});

export const ProjectileCollisionEvent
    = new EcsEvent<Entity>('ProjectileCollision');

const ProjectileHurtboxProvider = ProvideAsync({
    name: "ProjectileHurtboxProvider",
    provided: HurtboxHullComponent,
    args: [AnimationComponent, GameDataResource, CollisionHitterComponent, ProjectileComponent] as const,
    factory: hullFromAnimation,
});

/**
 * Resolve a synchronized projectile's hit at `position`. Shared by local
 * collision handling and by client application of server ShotImpacts, so
 * both remove the shot, spawn submunitions and trigger the same effects.
 */
export function resolveProjectileHit(
    entities: Map<string, Entity>, uuid: string, other: Entity | undefined,
    position: { x: number, y: number } | undefined,
    fireSubs: (id: string, source: string, sourceExpired?: boolean) => Entity[],
    emitNow: (event: EcsEvent<any, any>, data: any, entities?: (string | Entity)[]) => void,
    applyDamage?: { target: string, damage: ProjectileWeaponData['damage'] },
): void {
    const self = entities.get(uuid);
    if (!self) {
        return;
    }
    const projectileData = self.components.get(ProjectileDataComponent);
    if (position) {
        const movement = self.components.get(MovementStateComponent);
        if (movement) movement.position = new Position(position.x, position.y);
    }
    if (applyDamage) {
        emitNow(DamagedEvent, {
            damage: applyDamage.damage,
            damager: uuid,
            ...(projectileData?.asteroidMiner ? { asteroidMiner: true } : {}),
        }, [applyDamage.target]);
    }
    if (projectileData) {
        fireSubs(projectileData.id, uuid, false);
    }
    entities.delete(uuid);
    emitNow(ProjectileCollisionEvent, other ?? self, [self]);
}

export const ProjectileCollisionSystem = new System({
    name: 'ProjectileCollisionSystem',
    events: [CollisionEvent],
    args: [CollisionEvent, Entities, UUID, ProjectileDataComponent,
        Optional(OwnerComponent), FireSubs, TimeResource, CreateTime, EmitNow,
        Optional(MovementPlaybackComponent), Optional(PlatformResource),
        Optional(SourceComponent), Optional(CommunicatorResource)] as const,
    step(collision, entities, uuid, projectileData, owner, fireSubs, time, createTime, emitNow, playback,
        platform, source, communicator) {
        // The initiating weapon applies damage. Being hit (e.g. by point
        // defense) must not fire this projectile's damage back at the hitter.
        if (!collision.initiator) {
            return;
        }
        const other = entities.get(collision.other);
        if (!other) {
            return;
        }
        const otherOwner = other.components.get(OwnerComponent);
        if (owner && (collision.other === owner.owner || otherOwner?.owner === owner.owner)) {
            return;
        }

        // Replayed shots age on the playback cursor, like their lifespan.
        const age = playback ? playback.cursor - playback.createdAt : time.time - createTime;
        if (age < projectileData.proxSafety * 1000) {
            // Prox safety is still active. Do not collide.
            return;
        }

        const self = entities.get(uuid);
        if (!self) {
            console.warn(`Missing projectile ${uuid} that is colliding`);
            return;
        }

        const logged = parseLoggedShotEntityId(uuid);
        const replicatedTarget = other.components.has(MultiplayerData);
        if (platform === 'browser' && logged && replicatedTarget) {
            const shooterOwner = entities.get(logged.source)
                ?.components.get(MultiplayerData)?.owner;
            const predicted = shooterOwner !== undefined
                && shooterOwner === communicator?.uuid;
            if (!predicted && shooterOwner !== undefined) {
                // Someone else's synchronized shot vs. a replicated ship or
                // asteroid: the server decides, against lag-compensated
                // positions, and reports the outcome as a ShotImpact.
                // Resolving it against this client's differently delayed
                // view is what made hits disagree.
                return;
            }
            // Our own shot: the server rewinds to exactly this view, so show
            // the impact now. Health stays server-authoritative.
        }

        const impact = (collision as SweptCollisionContact).impactPosition
            ?? self.components.get(MovementStateComponent)?.position;
        if (platform === 'node' && logged && replicatedTarget && impact) {
            recordShotImpact(entities, source ?? logged.source, logged.seq,
                time.time, impact, collision.other);
        }
        const predictedOnly = platform === 'browser' && replicatedTarget;
        if (predictedOnly && impact) {
            // Our own predicted hit: effects and optimistic health bar feedback.
            // Authoritative damage, knockback and attribution happen on the server.
            const shooterEntity = entities.get(source ?? logged?.source ?? '');
            applyOptimisticClientHitDamage(
                other,
                projectileData.damage,
                1,
                shooterEntity,
                projectileData.asteroidMiner,
            );
            emitNow(HitFeedbackEvent, {
                damager: uuid, kind: 'projectile' as const, position: impact,
            }, [collision.other]);
        }
        resolveProjectileHit(entities, uuid, other, impact, fireSubs, emitNow,
            predictedOnly ? undefined
                : { target: collision.other, damage: projectileData.damage });
    }
});

/** Longest a received impact waits for its shot's presentation to reach it. */
const MAX_IMPACT_WAIT_MS = 1000;
/**
 * How far ahead of the presentation cursor an impact may be shown. One
 * frame of lead is invisible (the shot is already touching the hull) and
 * trims latency from every observed hit.
 */
const IMPACT_PRESENTATION_LEAD_MS = 1000 / 60;

/**
 * Client side of server hit authority: apply ShotImpacts to local copies of
 * synchronized shots (predicted or replayed).
 *
 * Replayed shots are presented `presentationDelay` behind the server, so an
 * impact is held until the local copy's own clock reaches the hit time.
 * Applying it on arrival made observers see shots vanish short of the target.
 */
export const ShotImpactApplySystem = new System({
    name: 'ShotImpactApplySystem',
    after: [NetworkReceivePhase, MovementSystem, RemoteMovementPresentationSystem],
    args: [ShotImpactLogComponent, UUID, GetEntity, Entities, FireSubs,
        EmitNow, PlatformResource, TimeResource,
        Optional(NetworkTimingResource), Optional(ServerClockOffsetResource),
        Optional(GameDataResource)] as const,
    step(log, uuid, ship, entities, fireSubs, emitNow, platform, time,
        network, serverClockOffset, gameData) {
        if (platform !== 'browser') {
            return;
        }
        const sync = getFireSyncLocalState(ship);
        const pending = sync.pendingImpacts ??= [];
        for (const impact of log.impacts) {
            if (impact.impactSeq <= (sync.highestImpactSeq ?? 0)) {
                continue;
            }
            sync.highestImpactSeq = impact.impactSeq;
            pending.push({
                ...impact,
                position: new Position(impact.position.x, impact.position.y),
            });
        }
        if (pending.length === 0) {
            return;
        }
        const offset = network?.clocks.get(network.serverPeer)?.offset
            ?? serverClockOffset?.offset ?? 0;
        // Server time currently being presented for remote entities.
        const presentedServerTime = (network?.renderTime
            ?? time.time - (network?.presentationDelay(time.time) ?? 0)) - offset;
        const serverNow = time.time - offset;
        sync.pendingImpacts = pending.filter(impact => {
            const shotId = loggedShotEntityId(uuid, impact.seq);
            const shot = entities.get(shotId);
            if (!shot && impact.kind === 'beam') {
                return false;
            }
            if (!shot) {
                // No local copy (not replayed yet, expired, or out of
                // interest when fired): still show the victim being hit.
                applyShotImpact(entities, shotId, impact, fireSubs, emitNow, ship, gameData);
                return false;
            }
            const replayed = shot?.components.has(MovementPlaybackComponent)
                || shot?.components.has(ShotPresentationDelayComponent)
                    && (shot.components.get(ShotPresentationDelayComponent) ?? 0) > 0;
            const due = !replayed
                || impact.at <= presentedServerTime + IMPACT_PRESENTATION_LEAD_MS
                || serverNow - impact.at > MAX_IMPACT_WAIT_MS;
            if (!due) {
                return true;
            }
            applyShotImpact(entities, shotId, impact, fireSubs, emitNow, ship, gameData);
            return false;
        });
    },
});

function applyShotImpact(entities: Map<string, Entity>, shotId: string,
    impact: ShotImpact, fireSubs: (id: string, source: string, sourceExpired?: boolean) => Entity[],
    emitNow: (event: EcsEvent<any, any>, data: any, entities?: (string | Entity)[]) => void,
    shooter?: Entity,
    gameData?: import('novadatainterface/GameDataInterface').GameDataInterface): void {
    const kind = impact.kind ?? 'projectile';
    const other = impact.target ? entities.get(impact.target) : undefined;
    if (kind === 'beam') {
        const beam = entities.get(shotId);
        if (beam) {
            setBeamContact(beam, impact.target, impact.position);
        }
        return;
    }
    if (impact.target && other) {
        emitNow(HitFeedbackEvent, {
            damager: shotId, kind, position: impact.position,
        }, [impact.target]);
    }
    if (kind === 'projectile') {
        if (entities.has(shotId)) {
            resolveProjectileHit(entities, shotId, other, impact.position,
                fireSubs, emitNow);
        } else if (shooter && gameData) {
            // The local projectile expired or was not yet replayed when the
            // server's ShotImpact arrived: still render its explosion and hit particles!
            const loggedShot = shooter.components.get(FireLogComponent)?.shots
                .find(s => s.seq === impact.seq)
                ?? shooter.components.get(FireIntentComponent)?.shots
                    .find(s => s.seq === impact.seq);
            const weaponData = loggedShot
                ? gameData.data.Weapon.getCached(loggedShot.weaponId)
                : undefined;
            if (weaponData && weaponData.type === 'ProjectileWeaponData') {
                const transient = new Entity(weaponData.name)
                    .addComponent(ProjectileDataComponent, weaponData)
                    .addComponent(MovementStateComponent, {
                        position: new Position(impact.position.x, impact.position.y),
                        rotation: new Angle(0),
                        velocity: new Vector(0, 0),
                        accelerating: 0,
                        turning: 0,
                        turnBack: false,
                    });
                emitNow(ProjectileCollisionEvent, other ?? transient, [transient]);
            }
        }
    }
}

export const ProjectileExplodeEvent = new EcsEvent<Entity | undefined>('ProjectileExplodeEvent');

const ProjectileExplodeSystem = new System({
    name: 'ProjectileExplodeSystem',
    events: [ProjectileExpireEvent, ProjectileCollisionEvent],
    args: [ProjectileDataComponent, Optional(ProjectileCollisionEvent),
        Optional(ProjectileExpireEvent), GetEntity, EmitNow] as const,
    step(projectileData, other, expired, self, emitNow) {
        if (!expired) {
            emitNow(ProjectileExplodeEvent, other, [self]);
            return;
        }
        if (projectileData.detonateWhenShotExpires) {
            emitNow(ProjectileExplodeEvent, undefined, [self]);
        }
    }
});

const ProjectileBlastSystem = new System({
    name: 'ProjectileBlastSystem',
    events: [ProjectileExplodeEvent],
    args: [ProjectileDataComponent, ProjectileBlastHull, CollisionHitterComponent,
        MovementStateComponent, Optional(OwnerComponent),
        Optional(SourceComponent), Optional(AttackIntentComponent), Entities,
        ProjectileExplodeEvent, UUID, Optional(LagCompensationComponent)] as const,
    step(projectileData, blastHull, hitter, movement, owner, source,
        attackIntent, entities, other, uuid, lag) {
        const blastIgnore = new Set<string>();
        // TODO: Tag ship that was hit as immune to explosion, since it's already hit.
        if (!projectileData.blastHurtsFiringShip && owner) {
            // TODO: Compute this accounting for subs, escorts, etc.
            blastIgnore.add(owner.owner);
            // const projectile
            // blast.components.set(BlastIgnoreComponent,
            //                      new Set([projectile.]));
        }

        if (other) {
            // The projectile already damaged this entity, so
            // the blast should ignore it.
            blastIgnore.add(other.uuid);
        }

        const damage = projectileData.damage;
        const blast = new Entity(`${projectileData.name} Blast`)
            .addComponent(BlastDamageComponent, damage)
            .addComponent(BlastIgnoreComponent, blastIgnore)
            .addComponent(HurtboxHullComponent, blastHull)
            .addComponent(CollisionHitterComponent, hitter)
            .addComponent(MovementStateComponent, {
                position: movement.position,
                accelerating: 0,
                rotation: new Angle(0),
                turning: 0,
                turnBack: false,
                velocity: new Vector(0, 0),
            });
        if (projectileData.asteroidMiner) {
            blast.addComponent(BlastAsteroidMinerComponent, true);
        }
        if (source) {
            blast.addComponent(SourceComponent, source);
        }
        if (owner) {
            blast.addComponent(OwnerComponent, owner);
        }
        if (attackIntent) {
            blast.addComponent(AttackIntentComponent, attackIntent);
        }
        const logged = parseLoggedShotEntityId(uuid);
        if (logged) {
            // Lets the blast report per-target ShotImpacts for this shot.
            blast.addComponent(BlastShotComponent, logged);
        }
        if (lag) {
            blast.addComponent(LagCompensationComponent, { ...lag });
        }
        entities.set(v4(), blast);
    }
});

const ProjectileDeathSystem = new System({
    name: 'ProjectileDeathSystem',
    events: [ZeroArmorEvent],
    args: [Entities, UUID, ZeroArmorEvent, ProjectileComponent] as const,
    step(entities, uuid) {
        entities.delete(uuid);
    }
});

/**
 * Stops looping projectile weapon sounds (such as point-defense turrets,
 * chainguns, or rockets with `loopSound: true`) whenever the last active
 * projectile using that sound is deleted from the world.
 */
const ProjectileDeletedSoundCleanupSystem = new System({
    name: 'ProjectileDeletedSoundCleanupSystem',
    events: [DeleteEvent],
    args: [ProjectileDataComponent, Entities, UUID, Emit, Optional(PlatformResource)] as const,
    step(projectileData, entities, uuid, emit, platform) {
        if (platform === 'node' || !projectileData.sound || !projectileData.loopSound) {
            return;
        }
        let otherActive = false;
        for (const [id, e] of entities) {
            if (id === uuid) continue;
            const pData = e.components.get(ProjectileDataComponent);
            if (pData && pData.loopSound && pData.sound === projectileData.sound) {
                otherActive = true;
                break;
            }
        }
        if (!otherActive) {
            SoundEvent.emit(emit, {
                id: projectileData.sound,
                stop: true,
            });
        }
    },
});

export const ProjectilePlugin: Plugin = {
    name: 'ProjectilePlugin',
    build(world) {
        registerWeaponConstructor(world, 'ProjectileWeaponData', ProjectileWeaponEntry);

        world.addSystem(RecordGuidanceTrackSystem);
        world.addSystem(ProjectileGuidanceSystem);
        world.addSystem(ProjectileLifespanSystem);
        world.addSystem(ProjectileCollisionSystem);
        world.addSystem(ShotImpactApplySystem);
        world.addSystem(ProjectileDeathSystem);
        world.addSystem(ProjectileDeletedSoundCleanupSystem);
        world.addSystem(ProjectileHurtboxProvider);
        world.addSystem(ProjectileExplodeSystem);
        world.addSystem(ProjectileBlastSystem);
    }
};
