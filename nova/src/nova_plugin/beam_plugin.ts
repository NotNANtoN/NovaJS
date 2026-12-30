import { BeamWeaponData, WeaponData } from 'novadatainterface/WeaponData';
import { Emit, EmitNow, Entities, RunQueryFunction, UUID } from 'nova_ecs/arg_types';
import { ArmorComponent } from './health_plugin';
import { DestructionStartedComponent } from './destruction_state';
import { Component } from 'nova_ecs/component';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Entity } from 'nova_ecs/entity';
import { DeleteEvent } from 'nova_ecs/events';
import { Optional } from 'nova_ecs/optional';
import { Plugin } from 'nova_ecs/plugin';
import { MovementState, MovementStateComponent, MovementSystem, RemoteMovementPresentationSystem } from 'nova_ecs/plugins/movement_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { MovementPlaybackComponent } from 'nova_ecs/plugins/network_timing';
import { Query } from 'nova_ecs/query';
import { System } from 'nova_ecs/system';
import { SingletonComponent } from 'nova_ecs/world';
import { AabbBroadphase } from 'nova_ecs/spatial_kernels';
import * as SAT from "sat";
import { v4 } from 'uuid';
import {
    CollisionSystem,
    CompositeHull,
    HitboxHullComponent,
    Hull,
    HurtboxHullComponent,
    UpdateHitboxHullSystem,
    UpdateHurtboxHullSystem,
} from './collisions_plugin';
import {
    CollisionEvent,
    CollisionHitterComponent,
    CollisionVulnerabilityComponent,
} from './collision_interaction';
import { CreateTime, CreateTimeArgProvider } from './create_time';
import { applyOptimisticClientHitDamage, DamagedEvent } from './death_plugin';
import { reserveEntity } from './entity_budget';
import { applyExitPoint, ExitPointData } from './exit_point';
import { FireSubs, isPointDefenseGuidance, OwnerComponent, ShotCreation, ShotSeedComponent, ShotPresentationDelayComponent, SourceComponent, WeaponEntry, registerWeaponConstructor, setAttackIntent } from './fire_weapon_plugin';
import { ArenaProtectionStateResource, isShipWeaponsJammed } from './arena_protection_component';
import { zeroOrderGuidance } from './guidance';
import { SoundEvent } from './sound_event';
import { TargetComponent } from './target_component';
import { WeaponsSystem, ServerFireIntentSystem, FireLogSpawnSystem } from './weapon_plugin';
import { CommunicatorResource, MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { GetEntity } from 'nova_ecs/arg_types';
import { PlatformResource } from './platform_plugin';
import { parseLoggedShotEntityId, recordShotImpact } from './fire_sync';
import { BeamContactComponent } from './beam_contact';
import { HitFeedbackEvent } from './damage_events';
import { weaponHitType, weaponHitTypes } from './hit_types';


export interface BeamState {
    pointToTarget?: boolean,
    exitPointData?: ExitPointData,
    length?: number,
    inaccuracy: number,
    /**
     * When a fixed beam is spawned on the server from a client-predicted pose
     * (`fireFromPose`), preserve the client's aimed rotation offset relative
     * to the ship's rotation so the server beam does not snap to the server's
     * slightly older hull heading.
     */
    poseRotationOffset?: number,
}

export const BeamStateComponent = new Component<BeamState>('BeamState');
export const BeamDataComponent = new Component<BeamWeaponData>('BeamData');

const BeamSubsQuery = new Query([MovementStateComponent] as const);
const BeamSoundsQuery = new Query([UUID, BeamDataComponent] as const, 'BeamSounds');
const BeamsClipQuery = new Query([
    BeamDataComponent,
    BeamStateComponent,
    MovementStateComponent,
    HurtboxHullComponent,
    Optional(OwnerComponent),
    UUID,
    Optional(BeamContactComponent),
] as const, 'BeamsClip');
const BeamTargetsQuery = new Query([
    HitboxHullComponent,
    UUID,
    CollisionVulnerabilityComponent,
    Optional(OwnerComponent),
] as const);
const beamClipBroadphase = new AabbBroadphase(128, 64, 1024);

interface BeamLocalPoint {
    x: number;
    distance: number;
}

const BEAM_CLIP_EPSILON = 1e-9;

function toBeamLocal(x: number, y: number, origin: Position, rotation: Angle): BeamLocalPoint {
    const relativeX = x - origin.x;
    const relativeY = y - origin.y;
    const rightX = Math.cos(rotation.angle);
    const rightY = Math.sin(rotation.angle);
    const forwardX = Math.sin(rotation.angle);
    const forwardY = -Math.cos(rotation.angle);
    return {
        x: relativeX * rightX + relativeY * rightY,
        distance: relativeX * forwardX + relativeY * forwardY,
    };
}

function addBeamClipCandidate(candidates: number[], point: BeamLocalPoint,
    halfWidth: number, length: number) {
    if (point.x < -halfWidth - BEAM_CLIP_EPSILON
        || point.x > halfWidth + BEAM_CLIP_EPSILON
        || point.distance < -BEAM_CLIP_EPSILON
        || point.distance > length + BEAM_CLIP_EPSILON) {
        return;
    }
    candidates.push(Math.max(0, Math.min(length, point.distance)));
}

function addSegmentBoundaryIntersection(candidates: number[],
    a: BeamLocalPoint, b: BeamLocalPoint, coordinate: 'x' | 'distance',
    boundary: number, halfWidth: number, length: number) {
    const aValue = a[coordinate];
    const bValue = b[coordinate];
    const difference = bValue - aValue;
    if (Math.abs(difference) <= BEAM_CLIP_EPSILON) {
        if (Math.abs(aValue - boundary) <= BEAM_CLIP_EPSILON) {
            addBeamClipCandidate(candidates, a, halfWidth, length);
            addBeamClipCandidate(candidates, b, halfWidth, length);
        }
        return;
    }

    const fraction = (boundary - aValue) / difference;
    if (fraction < -BEAM_CLIP_EPSILON || fraction > 1 + BEAM_CLIP_EPSILON) {
        return;
    }
    addBeamClipCandidate(candidates, {
        x: a.x + (b.x - a.x) * fraction,
        distance: a.distance + (b.distance - a.distance) * fraction,
    }, halfWidth, length);
}

/**
 * Find the first point where a target hull intersects the beam's rectangle.
 * The collision system only reports overlap, so this separates the nearest
 * target from other targets that happen to overlap the beam farther away.
 */
function getBeamHitDistance(origin: Position, rotation: Angle, width: number,
    length: number, hull: Hull): number | undefined {
    const halfWidth = width / 2;
    const candidates: number[] = [];

    for (const shape of hull.shapes) {
        if (shape instanceof SAT.Circle) {
            const center = toBeamLocal(shape.pos.x, shape.pos.y, origin, rotation);
            const distanceFromStrip = Math.max(Math.abs(center.x) - halfWidth, 0);
            if (distanceFromStrip > shape.r + BEAM_CLIP_EPSILON) {
                continue;
            }

            const axialRadius = Math.sqrt(Math.max(
                0, shape.r ** 2 - distanceFromStrip ** 2));
            const minDist = center.distance - axialRadius;
            const maxDist = center.distance + axialRadius;
            if (maxDist < -BEAM_CLIP_EPSILON || minDist > length + BEAM_CLIP_EPSILON) {
                continue;
            }
            const closestX = Math.max(-halfWidth, Math.min(halfWidth, center.x));
            addBeamClipCandidate(candidates, {
                x: closestX,
                distance: Math.max(0, minDist),
            }, halfWidth, length);
            continue;
        }

        if (!(shape instanceof SAT.Polygon)) {
            continue;
        }

        const points = shape.calcPoints.map(point =>
            toBeamLocal(shape.pos.x + point.x, shape.pos.y + point.y,
                origin, rotation));

        for (const point of points) {
            addBeamClipCandidate(candidates, point, halfWidth, length);
        }
        for (let i = 0; i < points.length; i++) {
            const a = points[i];
            const b = points[(i + 1) % points.length];
            for (const boundary of [-halfWidth, halfWidth]) {
                addSegmentBoundaryIntersection(
                    candidates, a, b, 'x', boundary, halfWidth, length);
            }
            for (const boundary of [0, length]) {
                addSegmentBoundaryIntersection(
                    candidates, a, b, 'distance', boundary, halfWidth, length);
            }
        }

        // These cases cover a beam rectangle corner or its origin being
        // inside the target polygon, where no polygon edge crosses a boundary.
        if (SAT.pointInPolygon(new SAT.Vector(origin.x, origin.y), shape)) {
            candidates.push(0);
        }
        for (const x of [-halfWidth, halfWidth]) {
            for (const distance of [0, length]) {
                const rightX = Math.cos(rotation.angle);
                const rightY = Math.sin(rotation.angle);
                const forwardX = Math.sin(rotation.angle);
                const forwardY = -Math.cos(rotation.angle);
                const corner = new SAT.Vector(
                    origin.x + rightX * x + forwardX * distance,
                    origin.y + rightY * x + forwardY * distance,
                );
                if (SAT.pointInPolygon(corner, shape)) {
                    candidates.push(distance);
                }
            }
        }
    }

    if (candidates.length === 0) {
        return undefined;
    }
    return Math.min(...candidates);
}

class BeamWeaponEntry extends WeaponEntry {
    declare data: BeamWeaponData;
    protected pointDefenseRangeSquared: number;

    private hitTypes: Set<string>;
    constructor(data: WeaponData, runQuery: RunQueryFunction) {
        if (data.type !== 'BeamWeaponData') {
            throw new Error('Data must be BeamWeaponData');
        }
        super(data, runQuery);
        this.pointDefenseRangeSquared = data.beamAnimation.length ** 2;

        this.hitTypes = weaponHitTypes(data);
    }

    protected override guidance(exitPoint: Position, _movement: MovementState,
        targetMovement: MovementState) {
        return zeroOrderGuidance(exitPoint, targetMovement.position);
    }

    fire(position: Position, angle: Angle, owner?: string, target?: string,
        source?: string, _sourceVelocity?: Vector,
        exitPointData?: ExitPointData,
        shot?: ShotCreation): Entity | undefined {
        if (!shot) {
            throw new Error('Beam shots require deterministic creation data');
        }
        const beamCreatedAt = shot.reconcile
            ? shot.createdAt
            : shot.createdAt + Math.max(0, shot.fastForwardMs ?? 0);
        if (shot.entityId && this.entities.has(shot.entityId)) {
            const existing = this.entities.get(shot.entityId)!;
            if (shot.reconcile) {
                if (shot.playback) existing.components.set(MovementPlaybackComponent, shot.playback);
                else existing.components.delete(MovementPlaybackComponent);
                existing.components.set(CreateTime, shot.createdAt);
                existing.components.set(ShotPresentationDelayComponent, shot.presentationDelayMs ?? 0);
                existing.components.set(ShotSeedComponent, { seed: shot.seed });
                const state = existing.components.get(BeamStateComponent)!;
                state.inaccuracy = shot.inaccuracy;
                state.exitPointData = exitPointData;
                const movement = existing.components.get(MovementStateComponent)!;
                movement.position = position;
                movement.rotation = angle;
                if (target) existing.components.set(TargetComponent, { target });
                else existing.components.delete(TargetComponent);
                setAttackIntent(existing, target);
            }
            return existing;
        }
        const { width, length } = this.data.beamAnimation;
        const beamPoly = new SAT.Polygon(new SAT.Vector(0, 0), [
            new SAT.Vector(-width / 2, 0),
            new SAT.Vector(-width / 2, -length),
            new SAT.Vector(width / 2, -length),
            new SAT.Vector(width / 2, 0),
        ]);

        const beamHull = new CompositeHull([beamPoly]);
        beamHull.pos.x = position.x;
        beamHull.pos.y = position.y;
        beamHull.angle = angle.angle;

        const parentRot = source
            ? this.entities.get(source)?.components.get(MovementStateComponent)?.rotation
            : undefined;
        const poseRotationOffset = parentRot
            ? angle.subtract(parentRot.add(shot.inaccuracy)).angle
            : 0;

        const beam = new Entity()
            .setName(this.data.name)
            .addComponent(MovementStateComponent, {
                position,
                rotation: angle,
                velocity: new Vector(0, 0),
                accelerating: 0,
                turnBack: false,
                turning: 0,
            }).addComponent(CollisionHitterComponent, {
                hitTypes: this.hitTypes,
            }).addComponent(HurtboxHullComponent, beamHull
            ).addComponent(BeamStateComponent, {
                exitPointData,
                pointToTarget: this.data.guidance === "beamTurret" ||
                    this.data.guidance === "pointDefenseBeam",
                length: this.data.beamAnimation.length,
                inaccuracy: shot.inaccuracy,
                poseRotationOffset,
            }).addComponent(BeamDataComponent, this.data)
            .addComponent(ShotPresentationDelayComponent, shot.presentationDelayMs ?? 0)
            .addComponent(ShotSeedComponent, { seed: shot.seed })
            .addComponent(CreateTime, beamCreatedAt);

        if (shot.playback) beam.addComponent(MovementPlaybackComponent, shot.playback);
        if (target) {
            beam.addComponent(TargetComponent, { target });
        }
        setAttackIntent(beam, target);

        if (owner) {
            beam.addComponent(OwnerComponent, {owner});
        }
        if (source) {
            beam.addComponent(SourceComponent, source);
        }

        if (!reserveEntity(this.budget, beam, 'beam')) {
            return undefined;
        }
        this.entities.set(shot.entityId ?? v4(), beam);
        if (this.data.sound
            && (!shot || shot.fastForwardMs <= 250)
            && this.shouldEmitWeaponSound(source ?? owner, shot.createdAt)) {
            const emitterSource = source ?? owner;
            SoundEvent.emit(this.emit, {
                id: this.data.sound,
                loop: this.data.loopSound,
                position,
                ...(_sourceVelocity ? { velocity: _sourceVelocity } : {}),
                ...(emitterSource ? { source: emitterSource } : {}),
            });
        }
        return beam;
    }

    override fireSubs(source: string, sourceExpired = false) {
        const [{ position, rotation }] = this.runQuery(BeamSubsQuery, source)[0];
        const endOfBeam = position.add(rotation.getUnitVector()
            .scale(this.data.beamAnimation.length)) as Position;
        return super.fireSubs(source, sourceExpired, endOfBeam);
    }
}

export const BeamSystem = new System({
    name: 'BeamSystem',
    before: [UpdateHitboxHullSystem, UpdateHurtboxHullSystem],
    after: [
        MovementSystem,
        RemoteMovementPresentationSystem,
        WeaponsSystem,
        ServerFireIntentSystem,
        FireLogSpawnSystem,
    ],
    args: [BeamDataComponent, BeamStateComponent, MovementStateComponent, FireSubs,
        CreateTimeArgProvider, TimeResource, UUID, Entities, BeamSoundsQuery, Optional(SourceComponent),
        Optional(TargetComponent), Optional(MovementPlaybackComponent), Emit,
        Optional(ArenaProtectionStateResource), Optional(PlatformResource)] as const,
    step(beamData, beamState, movement, fireSubs, fireTime, { time }, uuid,
        entities, activeBeams, source, target, playback, emit, protectionState, platform) {
        // Recompute clipping every frame so a target that moves out of the
        // beam no longer leaves it permanently shortened.
        beamState.length = beamData.beamAnimation.length;
        const timeSinceFire = playback ? playback.cursor - playback.createdAt : time - fireTime;
        const sourceEntity = source ? entities.get(source) : undefined;
        const sourceDead = source
            && (!sourceEntity || sourceEntity.components.has(DestructionStartedComponent)
                || (sourceEntity.components.get(ArmorComponent)?.current ?? 1) <= 0);
        const sourceJammed = Boolean(
            source
            && sourceEntity
            && !isPointDefenseGuidance(beamData.guidance)
            && isShipWeaponsJammed(protectionState, sourceEntity, source, time, platform),
        );

        if (timeSinceFire > beamData.shotDuration || sourceDead || sourceJammed) {
            if (!sourceJammed) {
                fireSubs(beamData.id, uuid, true);
            }
            entities.delete(uuid);
            if (beamData.sound && beamData.loopSound) {
                let otherActiveBeams = false;
                for (let i = 0; i < activeBeams.length; i++) {
                    const [id, bData] = activeBeams[i]!;
                    if (id === uuid) continue;
                    if (bData.loopSound && bData.sound === beamData.sound) {
                        otherActiveBeams = true;
                        break;
                    }
                }
                if (!otherActiveBeams) {
                    SoundEvent.emit(emit, {
                        id: beamData.sound,
                        stop: true,
                    });
                }
            }
            return;
        }

        let resetRotation = false;
        if (source) {
            const parent = entities.get(source);
            const parentMovement = parent?.components
                .get(MovementStateComponent);
            if (parentMovement) {
                movement.position =
                    Position.fromVectorLike(parentMovement.position);
                movement.rotation =
                    Angle.fromAngleLike(parentMovement.rotation);
                resetRotation = true;

                if (beamState.exitPointData) {
                    const exitPoint = applyExitPoint(beamState.exitPointData,
                        parentMovement.rotation)

                    movement.position = movement.position.add(exitPoint) as Position;
                }
            }
        }

        if (beamState.pointToTarget && target?.target) {
            const otherPos = entities.get(target.target)?.components
                .get(MovementStateComponent)?.position;
            if (otherPos) {
                movement.rotation = zeroOrderGuidance(
                    movement.position, otherPos).add(beamState.inaccuracy);
                resetRotation = false;
            }
        }
        if (resetRotation) {
            movement.rotation = movement.rotation.add(
                beamState.inaccuracy + (beamState.poseRotationOffset ?? 0),
            );
        }
    }
});

/**
 * Whether this client leaves a beam's contact with `target` to the server.
 * True for another player's (or an NPC's) synchronized beam hitting a
 * replicated entity; the player's own beam is predicted locally.
 */
function serverDecidesBeamContact(platform: string | undefined, beamUuid: string,
    target: Entity | undefined, entities: Map<string, Entity>,
    localUuid: string | undefined): boolean {
    if (platform !== 'browser' || !target?.components.has(MultiplayerData)) {
        return false;
    }
    const logged = parseLoggedShotEntityId(beamUuid);
    if (!logged) {
        return false;
    }
    const shooterOwner = entities.get(logged.source)
        ?.components.get(MultiplayerData)?.owner;
    return shooterOwner !== undefined && shooterOwner !== localUuid;
}

export const BeamClippingSystem = new System({
    name: 'BeamClippingSystem',
    args: [
        SingletonComponent,
        BeamsClipQuery,
        BeamTargetsQuery,
        Entities,
        Optional(PlatformResource),
        Optional(CommunicatorResource),
    ] as const,
    after: [UpdateHitboxHullSystem, UpdateHurtboxHullSystem],
    before: [CollisionSystem],
    step(_singleton, beams, targets, entities, platform, communicator) {
        const beamCount = beams.length;
        if (beamCount === 0) {
            return;
        }
        for (let b = 0; b < beamCount; b++) {
            const [beamData, beamState, movement, , , , contact] = beams[b]!;
            const maxLength = Math.max(0, beamData.beamAnimation.length);
            let effectiveLength = maxLength;

            // A server-reported contact clips the beam where the server says it
            // hits, even though this client presents the target elsewhere.
            if (contact?.target && contact.position) {
                const toContact = {
                    x: contact.position.x - movement.position.x,
                    y: contact.position.y - movement.position.y,
                };
                const forward = movement.rotation.getUnitVector();
                const along = toContact.x * forward.x + toContact.y * forward.y;
                if (along >= 0) {
                    effectiveLength = Math.min(effectiveLength, along);
                }
            }
            beamState.length = effectiveLength;
        }

        const targetCount = targets.length;
        if (targetCount === 0) {
            return;
        }

        const maxPairs = Math.max(1024, Math.min(32768, targetCount * beamCount));
        beamClipBroadphase.ensureCapacity(targetCount, beamCount, maxPairs);
        const hitAabbs = beamClipBroadphase.hitAabbs;
        const hurtAabbs = beamClipBroadphase.hurtAabbs;

        for (let t = 0; t < targetCount; t++) {
            const bbox = targets[t]![0].bbox;
            const off = t << 2;
            hitAabbs[off] = bbox.minX - 0.5;
            hitAabbs[off + 1] = bbox.minY - 0.5;
            hitAabbs[off + 2] = bbox.maxX + 0.5;
            hitAabbs[off + 3] = bbox.maxY + 0.5;
        }
        for (let b = 0; b < beamCount; b++) {
            const bbox = beams[b]![3].bbox;
            const off = b << 2;
            hurtAabbs[off] = bbox.minX - 0.5;
            hurtAabbs[off + 1] = bbox.minY - 0.5;
            hurtAabbs[off + 2] = bbox.maxX + 0.5;
            hurtAabbs[off + 3] = bbox.maxY + 0.5;
        }

        const pairCount = beamClipBroadphase.run(targetCount, beamCount);
        const outPairs = beamClipBroadphase.outPairs;
        for (let p = 0; p < pairCount; p++) {
            const beamIdx = outPairs[p << 1]!;
            const targetIdx = outPairs[(p << 1) + 1]!;
            const [beamData, beamState, movement, beamHull, owner, uuid] = beams[beamIdx]!;
            const [targetHull, targetUuid, vulnerability, targetOwner] = targets[targetIdx]!;
            const hitType = weaponHitType(beamData);
            if (targetUuid === owner?.owner
                || (owner && targetOwner?.owner === owner.owner)
                || !vulnerability.vulnerableTo.has(hitType)
                || serverDecidesBeamContact(platform, uuid,
                    entities.get(targetUuid), entities, communicator?.uuid)
                || !beamHull.collides(targetHull)) {
                continue;
            }
            const maxLength = Math.max(0, beamData.beamAnimation.length);
            const hitDistance = getBeamHitDistance(
                movement.position, movement.rotation, beamData.beamAnimation.width,
                maxLength, targetHull);
            if (hitDistance !== undefined) {
                beamState.length = Math.min(beamState.length ?? maxLength, hitDistance);
            }
        }
    },
});

const BeamCollisionSystem = new System({
    name: 'BeamCollisionSystem',
    events: [CollisionEvent],
    args: [CollisionEvent, Entities, Optional(OwnerComponent),
        BeamDataComponent, BeamStateComponent, MovementStateComponent,
        CreateTime, EmitNow, TimeResource, UUID, Optional(PlatformResource),
        Optional(CommunicatorResource), GetEntity] as const,
    step(collision, entities, owner, beamData, beamState, movement,
        fireTime, emitNow, { time, delta_ms }, uuid, platform, communicator, self) {

        const other = entities.get(collision.other);
        if (!other) {
            return;
        }
        const otherOwner = other.components.get(OwnerComponent);
        if (collision.other === owner?.owner
            || (owner && otherOwner?.owner === owner.owner)) {
            return;
        }
        if (serverDecidesBeamContact(platform, uuid, other, entities,
            communicator?.uuid)) {
            return;
        }

        // CollisionSystem reports every target overlapped by the full beam.
        // Only the first target should receive damage; later targets are
        // occluded by the clipped beam length.
        const otherHull = other.components.get(HitboxHullComponent);
        if (otherHull) {
            const hitDistance = getBeamHitDistance(
                movement.position, movement.rotation, beamData.beamAnimation.width,
                beamData.beamAnimation.length, otherHull);
            if (hitDistance !== undefined
                && hitDistance > (beamState.length
                    ?? beamData.beamAnimation.length) + BEAM_CLIP_EPSILON) {
                return;
            }
        }

        const dtMs = Math.max(1, delta_ms);
        const activeStart = Math.max(0, time - fireTime);
        const activeEnd = activeStart + dtMs;
        // Weapon damage is specified per original EV Nova 1/30-second tick.
        // Convert active milliseconds to ticks so damage is independent of
        // the simulation/render frame rate.
        const damageTime = Math.max(0, Math.min(
            activeEnd, beamData.shotDuration)
            - Math.min(activeStart, beamData.shotDuration));
        const scale = damageTime * 30 / 1000;
        if (scale === 0) {
            return;
        }

        const replicated = other.components.has(MultiplayerData);
        const hitPoint = movement.position.add(movement.rotation.getUnitVector()
            .scale(beamState.length ?? beamData.beamAnimation.length));
        if (parseLoggedShotEntityId(uuid) && replicated) {
            const contact = self.components.get(BeamContactComponent) ?? {};
            if (platform === 'node') {
                // Nearest target this tick; reported on change.
                contact.current = collision.other;
                contact.currentPosition = { x: hitPoint.x, y: hitPoint.y };
            } else {
                // The player's own beam: show its contact and optimistic health bar feedback now.
                // Authoritative damage stays on the server.
                const logged = parseLoggedShotEntityId(uuid);
                const shooterEntity = logged ? entities.get(logged.source) : undefined;
                applyOptimisticClientHitDamage(
                    other,
                    beamData.damage,
                    scale,
                    shooterEntity,
                    beamData.asteroidMiner,
                );
                contact.target = collision.other;
                contact.position = { x: hitPoint.x, y: hitPoint.y };
                contact.predictedAt = time;
                self.components.set(BeamContactComponent, contact);
                return;
            }
            self.components.set(BeamContactComponent, contact);
        }

        emitNow(DamagedEvent, {
            damage: beamData.damage,
            damager: uuid,
            scale,
            ...(beamData.asteroidMiner ? { asteroidMiner: true } : {}),
        }, [collision.other]);
    }
});

/**
 * Server: report each change in what a synchronized beam hits as a `beam`
 * ShotImpact, so every client clips and sparks it identically. Runs before
 * this tick's collisions to publish last tick's result, then clears it.
 */
const BeamContactReportSystem = new System({
    name: 'BeamContactReportSystem',
    before: [CollisionSystem],
    after: [BeamSystem],
    args: [BeamDataComponent, MovementStateComponent, UUID, Entities, TimeResource,
        Optional(PlatformResource), GetEntity] as const,
    step(_beamData, _movement, uuid, entities, time, platform, self) {
        if (platform !== 'node') {
            return;
        }
        const logged = parseLoggedShotEntityId(uuid);
        if (!logged) {
            return;
        }
        const contact = self.components.get(BeamContactComponent) ?? {};
        if (contact.current !== contact.reported) {
            const position = contact.currentPosition
                ?? self.components.get(MovementStateComponent)!.position;
            recordShotImpact(entities, logged.source, logged.seq, time.time,
                position, contact.current, 'beam');
            contact.reported = contact.current;
        }
        contact.current = undefined;
        contact.currentPosition = undefined;
        self.components.set(BeamContactComponent, contact);
    },
});

/**
 * Client: while a beam's contact is a replicated target, keep showing hit
 * sparks on it. Damage numbers stay on the server.
 */
const BeamContactFeedbackSystem = new System({
    name: 'BeamContactFeedbackSystem',
    after: [BeamClippingSystem, CollisionSystem],
    args: [BeamContactComponent, UUID, Entities, TimeResource, EmitNow,
        Optional(PlatformResource)] as const,
    step(contact, uuid, entities, time, emitNow, platform) {
        if (platform !== 'browser' || !contact.target || !contact.position
            || !entities.has(contact.target)) {
            return;
        }
        if (time.time - (contact.lastFeedbackAt ?? -Infinity) < BEAM_FEEDBACK_INTERVAL_MS) {
            return;
        }
        contact.lastFeedbackAt = time.time;
        emitNow(HitFeedbackEvent, {
            damager: uuid, kind: 'beam' as const, position: contact.position,
        }, [contact.target]);
    },
});

/**
 * Client: a locally predicted contact is re-derived from collisions every
 * tick. Drop it once collisions stop reporting it (the beam moved off).
 */
const ExpirePredictedBeamContactSystem = new System({
    name: 'ExpirePredictedBeamContactSystem',
    after: [BeamContactFeedbackSystem],
    args: [BeamContactComponent, TimeResource, Optional(PlatformResource)] as const,
    step(contact, time, platform) {
        if (platform !== 'browser' || contact.predictedAt === undefined) {
            return;
        }
        // Collision events for this tick arrive after all step systems, so a
        // live contact is always at most one frame old here.
        if (contact.predictedAt < time.time - PREDICTED_CONTACT_TTL_MS) {
            contact.target = undefined;
            contact.position = undefined;
            contact.predictedAt = undefined;
        }
    },
});

const BEAM_FEEDBACK_INTERVAL_MS = 100;
const PREDICTED_CONTACT_TTL_MS = 100;

/**
 * Ensures that if a beam entity with a looping sound is deleted by any path
 * (including client FireLog reconciliation when `timing.expired` is true), its
 * looping sound is stopped as soon as no other active beam uses that sound.
 */
const BeamDeletedSoundCleanupSystem = new System({
    name: 'BeamDeletedSoundCleanupSystem',
    events: [DeleteEvent],
    args: [BeamDataComponent, BeamSoundsQuery, UUID, Emit] as const,
    step(beamData, activeBeams, uuid, emit) {
        if (!beamData.sound || !beamData.loopSound) {
            return;
        }
        let otherActiveBeams = false;
        for (let i = 0; i < activeBeams.length; i++) {
            const [id, bData] = activeBeams[i]!;
            if (id === uuid) continue;
            if (bData.loopSound && bData.sound === beamData.sound) {
                otherActiveBeams = true;
                break;
            }
        }
        if (!otherActiveBeams) {
            SoundEvent.emit(emit, {
                id: beamData.sound,
                stop: true,
            });
        }
    },
});

export const BeamPlugin: Plugin = {
    name: 'BeamPlugin',
    build(world) {
        registerWeaponConstructor(world, 'BeamWeaponData', BeamWeaponEntry);

        world.addComponent(BeamContactComponent);
        world.addSystem(BeamSystem);
        world.addSystem(BeamDeletedSoundCleanupSystem);
        world.addSystem(BeamClippingSystem);
        world.addSystem(BeamCollisionSystem);
        world.addSystem(BeamContactReportSystem);
        world.addSystem(BeamContactFeedbackSystem);
        world.addSystem(ExpirePredictedBeamContactSystem);
    }
};
