import { Animation } from "novadatainterface/Animation";
import { GameDataInterface } from "novadatainterface/GameDataInterface";
import { EmitNow, UUID, Entities } from "nova_ecs/arg_types";
import { Component } from "nova_ecs/component";
import { Angle } from "nova_ecs/datatypes/angle";
import { Optional } from "nova_ecs/optional";
import { Plugin } from "nova_ecs/plugin";
import { MovementState, MovementStateComponent, MovementSystem, RemoteMovementPresentationSystem, RemoteMovementPresentationComponent } from "nova_ecs/plugins/movement_plugin";
import { TimeResource, TimeSystem } from "nova_ecs/plugins/time_plugin";
import { BOUNDARY } from "nova_ecs/datatypes/position";
import { ProjectileComponent } from './projectile_data';
import { sweptHullTime } from './swept_collision';
import { ProvideAsync } from "nova_ecs/provide_async";
import { Query } from "nova_ecs/query";
import { Resource } from "nova_ecs/resource";
import { System } from "nova_ecs/system";
import { SingletonComponent } from "nova_ecs/world";
import { AabbBroadphase } from "nova_ecs/spatial_kernels";
import * as SAT from "sat";
import { getFrameFromMovement } from "../util/get_frame_and_angle";
import { AnimationComponent } from "./animation_plugin";
import { CollisionEvent, CollisionHitter, CollisionHitterComponent, CollisionVulnerability, CollisionVulnerabilityComponent } from "./collision_interaction";
import { GameDataResource } from "./game_data_resource";
import { CommunicatorResource, MultiplayerData, MultiplayerPhase } from "nova_ecs/plugins/multiplayer_plugin";
import { parseLoggedShotEntityId } from "./fire_sync";
import { OwnerComponent } from "./fire_weapon_plugin";
import { PlatformResource } from "./platform_plugin";
import { LAG_COMPENSATION_SEARCH_MARGIN, LagCompensationComponent, rewindOffset } from "./lag_compensation";

type Shape = SAT.Polygon | SAT.Circle;

export interface BBox {
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
}

export abstract class Hull {
    abstract shapes: Shape[];
    abstract pos: SAT.Vector;
    abstract angle: number;
    abstract readonly bbox: BBox;

    /** Rotation-invariant unrotated local bounding box; defaults to `bbox`. */
    get localBbox(): BBox {
        return this.bbox;
    }

    collides(other: Hull) {
        for (const shape of this.shapes) {
            for (const otherShape of other.shapes) {
                if (shape instanceof SAT.Polygon) {
                    if (otherShape instanceof SAT.Polygon &&
                        SAT.testPolygonPolygon(shape, otherShape)) {
                        return true;
                    } else if (otherShape instanceof SAT.Circle &&
                        SAT.testPolygonCircle(shape, otherShape)) {
                        return true;
                    }
                } else {
                    if (otherShape instanceof SAT.Polygon &&
                        SAT.testCirclePolygon(shape, otherShape)) {
                        return true;
                    } else if (otherShape instanceof SAT.Circle &&
                        SAT.testCircleCircle(shape, otherShape)) {
                        return true;
                    }
                }
            }
        }
        return false;
    }
}

export class CompositeHull extends Hull {
    private rawShapes: Shape[];
    private shapesAngleDirty = false;
    private bboxShape: BBox;
    private rotatedBbox: BBox = { minX: 0, minY: 0, maxX: 0, maxY: 0 };
    private rotatedBboxValid = false;
    private cachedBbox: BBox = { minX: 0, minY: 0, maxX: 0, maxY: 0 };
    private cachedBboxValid = false;
    private cachedBboxAngle = NaN;
    private cachedBboxX = NaN;
    private cachedBboxY = NaN;
    private wrappedAngle = 0;
    private wrappedPos = new SAT.Vector(0, 0);
    constructor(shapes: Shape[]) {
        super();
        this.rawShapes = shapes;
        this.pos = new SAT.Vector(0, 0); // Set position on shapes
        this.bboxShape = getBoundingBox(shapes);
    }

    get shapes(): Shape[] {
        if (this.shapesAngleDirty) {
            const angle = this.wrappedAngle;
            const raw = this.rawShapes;
            for (let i = 0; i < raw.length; i++) {
                const shape = raw[i];
                if ('setAngle' in shape) {
                    shape.setAngle(angle);
                }
            }
            this.shapesAngleDirty = false;
        }
        return this.rawShapes;
    }

    set shapes(shapes: Shape[]) {
        this.rawShapes = shapes;
        this.shapesAngleDirty = this.wrappedAngle !== 0;
        this.bboxShape = getBoundingBox(shapes);
        this.rotatedBboxValid = false;
        this.cachedBboxValid = false;
    }

    set pos(position: SAT.Vector) {
        if (this.wrappedPos === position) {
            return;
        }
        const raw = this.rawShapes;
        for (let i = 0; i < raw.length; i++) {
            raw[i].pos = position;
        }
        this.wrappedPos = position;
        this.cachedBboxValid = false;
    }

    get pos() {
        return this.wrappedPos;
    }

    set angle(angle: number) {
        if (angle === this.wrappedAngle) {
            return;
        }
        this.wrappedAngle = angle;
        this.shapesAngleDirty = true;
        this.rotatedBboxValid = false;
        this.cachedBboxValid = false;
    }
    get angle() {
        return this.wrappedAngle;
    }

    override get localBbox(): BBox {
        return this.bboxShape;
    }

    get bbox() {
        const angle = this.wrappedAngle;
        if (!this.rotatedBboxValid || this.cachedBboxAngle !== angle) {
            rotateAabbInto(this.bboxShape, angle, this.rotatedBbox);
            this.rotatedBboxValid = true;
            this.cachedBboxAngle = angle;
            this.cachedBboxValid = false;
        }

        const x = this.wrappedPos.x;
        const y = this.wrappedPos.y;
        if (!this.cachedBboxValid || this.cachedBboxX !== x || this.cachedBboxY !== y) {
            const r = this.rotatedBbox;
            const c = this.cachedBbox;
            c.minX = r.minX + x;
            c.minY = r.minY + y;
            c.maxX = r.maxX + x;
            c.maxY = r.maxY + y;
            this.cachedBboxValid = true;
            this.cachedBboxX = x;
            this.cachedBboxY = y;
        }
        return this.cachedBbox;
    }
}

class MultiFrameHull extends Hull {
    private activeHull: Hull;
    private activeFrameIndex = 0;
    public pos = new SAT.Vector(0, 0);
    private wrappedAngle = 0;
    constructor(private hulls: Hull[]) {
        super();
        this.activeHull = hulls[0];
        this.activeHull.pos = this.pos;
    }
    get shapes() {
        return this.activeHull.shapes;
    }
    get angle() {
        return this.wrappedAngle;
    }
    set angle(angle: number) {
        this.activeHull.angle = angle;
        this.wrappedAngle = angle;
    }
    get frame() {
        return this.activeFrameIndex;
    }
    set frame(frame: number) {
        const newHull = this.hulls[frame];
        if (newHull === this.activeHull) {
            return;
        }
        if (!newHull) {
            console.warn(`Tried to set hull to ${frame} but only ${this.hulls.length} are available`);
            return;
        }
        this.activeFrameIndex = frame;
        newHull.angle = this.wrappedAngle;
        newHull.pos = this.pos;
        this.activeHull = newHull;
    }

    override get localBbox(): BBox {
        return this.activeHull.localBbox;
    }

    get bbox() {
        return this.activeHull.bbox;
    }
}

export const HitboxHullComponent = new Component<Hull>('HitboxHullComponent');
export const HurtboxHullComponent = new Component<Hull>('HurtboxHullComponent');

function signedArea(points: readonly SAT.Vector[]): number {
    let twiceArea = 0;
    for (let index = 0; index < points.length; index++) {
        const point = points[index];
        const next = points[(index + 1) % points.length];
        twiceArea += point.x * next.y - next.x * point.y;
    }
    return twiceArea / 2;
}

/**
 * Sprite-sheet hulls use image-independent y-up coordinates. SAT.js operates
 * in the screen's y-down coordinates and expects positive-winding polygons
 * for polygon/circle tests. The old hull.js parser and the monotone-chain
 * parser emit opposite windings, so normalize after flipping y instead of
 * blindly reversing every resource.
 */
export function satPolygonFromConvexHull(
    convexHull: readonly [number, number][],
): SAT.Polygon {
    let points = convexHull.map(([x, y]) => new SAT.Vector(x, -y));
    if (signedArea(points) < 0) {
        points = points.reverse();
    }
    return new SAT.Polygon(new SAT.Vector(), points);
}

export async function hullFromAnimation(animation: Animation, gameData: GameDataInterface) {
    const spriteSheet = await gameData.data.SpriteSheet
        .get(animation.images.baseImage.id);

    const hulls = spriteSheet.hulls.map(hull =>
        hull.map(satPolygonFromConvexHull))
        .map(convexPolys => new CompositeHull(convexPolys));

    return new MultiFrameHull(hulls);
}

const HitboxHullProvider = ProvideAsync({
    name: "HitboxProvider",
    provided: HitboxHullComponent,
    args: [AnimationComponent, GameDataResource, CollisionVulnerabilityComponent] as const,
    factory: hullFromAnimation,
});

enum ColliderEntryType {
    hurtbox,
    hitbox,
}

type ColliderBaseEntry = BBox & {
    uuid: string,
    hull: Hull,
    displacement: { x: number, y: number },
    position: { x: number, y: number },
    projectile: boolean,
    /** Server-side rewind for a player's shot, in ms. */
    viewDelayMs?: number,
};

type HurtboxEntry = ColliderBaseEntry & {
    type: ColliderEntryType.hurtbox,
    hitter: CollisionHitter,
};

type HitboxEntry = ColliderBaseEntry & {
    type: ColliderEntryType.hitbox,
    vulnerability: CollisionVulnerability,
};

export interface MovementStartStore {
    indexById: Map<string, number>;
    coords: Float64Array;
    count: number;
}

export function createMovementStartStore(): MovementStartStore {
    return {
        indexById: new Map(),
        coords: new Float64Array(512),
        count: 0,
    };
}

export const MovementStartsResource = new Resource<MovementStartStore>("MovementStartsResource");
const spawnedMovementStarts = new WeakMap<object, { x: number; y: number }>();
const aabbBroadphase = new AabbBroadphase(256, 256, 4096);
let hitDispScratch = new Float64Array(512);
let hurtDispScratch = new Float64Array(512);
const hitboxEntriesScratch: (HitboxEntry | undefined)[] = [];
const hurtboxEntriesScratch: (HurtboxEntry | undefined)[] = [];
let hitStampScratch = new Uint32Array(256);
let hurtStampScratch = new Uint32Array(256);
let collisionEntryStamp = 0;
const contactsScratch: { entry: HurtboxEntry, other: HitboxEntry, time: number }[] = [];
const ZERO_VEC = { x: 0, y: 0 };

/**
 * Records the initial muzzle position for an entity spawned (and potentially
 * fast-forwarded) after `CaptureCollisionMovementSystem` has already run for
 * the current tick, ensuring Tick-0 swept collision checks cover the full
 * fast-forward path from the muzzle.
 */
export function recordSpawnMovementStart(
    entity: object,
    position: { x: number, y: number },
): void {
    spawnedMovementStarts.set(entity, { x: position.x, y: position.y });
}

export const CaptureCollisionMovementSystem = new System({
    name: 'CaptureCollisionMovementSystem',
    args: [MovementStartsResource, TimeResource, new Query([
        UUID, MovementStateComponent, Optional(RemoteMovementPresentationComponent),
    ] as const), SingletonComponent] as const,
    after: [TimeSystem],
    before: [MovementSystem],
    step(store, time, movements) {
        store.indexById.clear();
        store.count = 0;
        // Never join separate ticks, pauses, or observer snapshot corrections.
        if (Number.isFinite(time.delta_s) && time.delta_s > 0) {
            const len = movements.length;
            if (store.coords.length < len * 2) {
                store.coords = new Float64Array(Math.max(len * 4, 512));
            }
            const coords = store.coords;
            let count = 0;
            for (let i = 0; i < len; i++) {
                const row = movements[i];
                if (row[2]) continue; // skip RemoteMovementPresentation
                store.indexById.set(row[0], count);
                const pos = row[1].position;
                coords[count * 2] = pos.x;
                coords[count * 2 + 1] = pos.y;
                count++;
            }
            store.count = count;
        }
    },
});

export function getBoundingBox(shapes: Shape[]): BBox {
    return shapes.map(
        p => (p as unknown as { getAABBAsBox(): SAT.Box }).getAABBAsBox())
        .map(box => ({
            minX: box.pos.x,
            minY: box.pos.y,
            maxX: box.pos.x + box.w,
            maxY: box.pos.y + box.h,
        }))
        .reduce((a, b) => ({
            minX: Math.min(a.minX, b.minX),
            minY: Math.min(a.minY, b.minY),
            maxX: Math.max(a.maxX, b.maxX),
            maxY: Math.max(a.maxY, b.maxY),
        }));
}

function aHitsB(a: CollisionHitter, b: CollisionVulnerability) {
    for (const hitType of a.hitTypes) {
        if (b.vulnerableTo.has(hitType)) {
            return true;
        }
    }
    return false;
}

function rotateAabbInto(bbox: BBox, angle: number | Angle, out: BBox): void {
    const rad = typeof angle === 'number' ? angle : angle.angle;
    if (rad === 0) {
        out.minX = bbox.minX;
        out.minY = bbox.minY;
        out.maxX = bbox.maxX;
        out.maxY = bbox.maxY;
        return;
    }
    const c = Math.cos(rad);
    const s = Math.sin(rad);
    const x0 = bbox.minX;
    const x1 = bbox.maxX;
    const y0 = bbox.minY;
    const y1 = bbox.maxY;
    // Vector.rotate: x' = x*cos - y*sin, y' = x*sin + y*cos
    const rx0 = x0 * c - y0 * s;
    const ry0 = x0 * s + y0 * c;
    const rx1 = x0 * c - y1 * s;
    const ry1 = x0 * s + y1 * c;
    const rx2 = x1 * c - y0 * s;
    const ry2 = x1 * s + y0 * c;
    const rx3 = x1 * c - y1 * s;
    const ry3 = x1 * s + y1 * c;
    out.minX = Math.min(rx0, rx1, rx2, rx3);
    out.minY = Math.min(ry0, ry1, ry2, ry3);
    out.maxX = Math.max(rx0, rx1, rx2, rx3);
    out.maxY = Math.max(ry0, ry1, ry2, ry3);
}

export const UpdateHitboxHullSystem = new System({
    name: "UpdateHitboxHullSystem",
    args: [MovementStateComponent, HitboxHullComponent, Optional(AnimationComponent)] as const,
    step(movement, hull, animation) {
        let angle = movement.rotation.angle;
        if (hull instanceof MultiFrameHull) {
            let frame = 0;
            if (animation) {
                ({ frame, angle } = getFrameFromMovement(animation, movement));
            }
            hull.frame = frame;
        } else if (
            hull.pos.x === movement.position.x
            && hull.pos.y === movement.position.y
            && hull.angle === angle
        ) {
            return;
        }

        hull.pos.x = movement.position.x;
        hull.pos.y = movement.position.y;
        hull.angle = angle;
    },
    after: [MovementSystem, RemoteMovementPresentationSystem],
});

export const UpdateHurtboxHullSystem = new System({
    name: "UpdateHurtboxHullSystem",
    args: [MovementStateComponent, HurtboxHullComponent, Optional(AnimationComponent)] as const,
    step: UpdateHitboxHullSystem.step,
    after: [MovementSystem, RemoteMovementPresentationSystem],
});

// Local event extension; beam and other discrete events keep their existing shape.
export interface SweptCollisionContact {
    other: string;
    initiator: boolean;
    impactPosition?: { x: number, y: number };
}

export const CollisionSystem = new System({
    name: "CollisionSystem",
    after: [UpdateHitboxHullSystem, UpdateHurtboxHullSystem],
    before: [MultiplayerPhase],
    args: [MovementStartsResource,
        new Query([HitboxHullComponent, UUID, CollisionVulnerabilityComponent, Optional(MovementStateComponent)] as const),
        new Query([HurtboxHullComponent, UUID, CollisionHitterComponent, Optional(ProjectileComponent), Optional(MovementStateComponent),
            Optional(LagCompensationComponent)] as const),
        EmitNow, Optional(TimeResource), Entities, SingletonComponent,
        Optional(PlatformResource), Optional(CommunicatorResource)] as const,
    step(starts, hitboxColliders, hurtboxColliders, emitNow, time, entities, _singleton, platform, communicator) {
        const hitCount = hitboxColliders.length;
        const hurtCount = hurtboxColliders.length;
        if (hitCount === 0 || hurtCount === 0) {
            starts.indexById.clear();
            starts.count = 0;
            return;
        }

        const maxPairs = Math.max(4096, Math.min(65536, hitCount * hurtCount));
        aabbBroadphase.ensureCapacity(hitCount, hurtCount, maxPairs);
        const hitAabbs = aabbBroadphase.hitAabbs;
        const hurtAabbs = aabbBroadphase.hurtAabbs;
        if (hitDispScratch.length < hitCount * 2) {
            hitDispScratch = new Float64Array(Math.max(hitCount * 2, hitDispScratch.length * 2));
        }
        if (hurtDispScratch.length < hurtCount * 2) {
            hurtDispScratch = new Float64Array(Math.max(hurtCount * 2, hurtDispScratch.length * 2));
        }

        const fillDisplacement = (
            uuid: string,
            movement: MovementState | undefined,
            arr: Float64Array,
            idx2: number,
        ): void => {
            if (!movement) {
                arr[idx2] = 0;
                arr[idx2 + 1] = 0;
                return;
            }
            let sx: number;
            let sy: number;
            const startIdx = starts.indexById.get(uuid);
            if (startIdx !== undefined) {
                sx = starts.coords[startIdx * 2];
                sy = starts.coords[startIdx * 2 + 1];
            } else {
                const entity = entities.get(uuid);
                const spawned = entity ? spawnedMovementStarts.get(entity) : undefined;
                if (!spawned) {
                    arr[idx2] = 0;
                    arr[idx2 + 1] = 0;
                    return;
                }
                spawnedMovementStarts.delete(entity!);
                sx = spawned.x;
                sy = spawned.y;
            }
            const dx = movement.position.x - sx;
            const dy = movement.position.y - sy;
            if (!Number.isFinite(dx) || !Number.isFinite(dy)
                || Math.abs(dx) >= BOUNDARY
                || Math.abs(dy) >= BOUNDARY
                || (dx === 0 && dy === 0)) {
                arr[idx2] = 0;
                arr[idx2 + 1] = 0;
                return;
            }
            arr[idx2] = dx;
            arr[idx2 + 1] = dy;
        };

        for (let i = 0; i < hitCount; i++) {
            const [hull, uuid, , movement] = hitboxColliders[i];
            const idx2 = i << 1;
            fillDisplacement(uuid, movement, hitDispScratch, idx2);
            const dx = hitDispScratch[idx2];
            const dy = hitDispScratch[idx2 + 1];
            const bbox = hull.bbox;
            const minX = dx > 0 ? bbox.minX - dx : bbox.minX;
            const minY = dy > 0 ? bbox.minY - dy : bbox.minY;
            const maxX = dx < 0 ? bbox.maxX - dx : bbox.maxX;
            const maxY = dy < 0 ? bbox.maxY - dy : bbox.maxY;
            const off = i << 2;
            // Conservative 0.5px pad guarantees zero false negatives under f32 rounding.
            hitAabbs[off] = minX - 0.5;
            hitAabbs[off + 1] = minY - 0.5;
            hitAabbs[off + 2] = maxX + 0.5;
            hitAabbs[off + 3] = maxY + 0.5;
        }

        for (let i = 0; i < hurtCount; i++) {
            const [hull, uuid, , projectile, movement, lag] = hurtboxColliders[i];
            const isProj = projectile !== undefined;
            const idx2 = i << 1;
            fillDisplacement(uuid, movement, hurtDispScratch, idx2);
            const dx = hurtDispScratch[idx2];
            const dy = hurtDispScratch[idx2 + 1];
            const bbox = hull.bbox;
            let minX = isProj && dx > 0 ? bbox.minX - dx : bbox.minX;
            let minY = isProj && dy > 0 ? bbox.minY - dy : bbox.minY;
            let maxX = isProj && dx < 0 ? bbox.maxX - dx : bbox.maxX;
            let maxY = isProj && dy < 0 ? bbox.maxY - dy : bbox.maxY;
            if (lag && lag.viewDelayMs > 0) {
                minX -= LAG_COMPENSATION_SEARCH_MARGIN;
                minY -= LAG_COMPENSATION_SEARCH_MARGIN;
                maxX += LAG_COMPENSATION_SEARCH_MARGIN;
                maxY += LAG_COMPENSATION_SEARCH_MARGIN;
            }
            const off = i << 2;
            hurtAabbs[off] = minX - 0.5;
            hurtAabbs[off + 1] = minY - 0.5;
            hurtAabbs[off + 2] = maxX + 0.5;
            hurtAabbs[off + 3] = maxY + 0.5;
        }

        starts.indexById.clear();
        starts.count = 0;

        const pairCount = aabbBroadphase.run(hitCount, hurtCount);
        if (pairCount === 0) {
            return;
        }

        const outPairs = aabbBroadphase.outPairs;
        collisionEntryStamp = (collisionEntryStamp + 1) >>> 0;
        if (collisionEntryStamp === 0) {
            hitStampScratch.fill(0);
            hurtStampScratch.fill(0);
            collisionEntryStamp = 1;
        }
        if (hitStampScratch.length < hitCount) {
            hitStampScratch = new Uint32Array(Math.max(hitCount * 2, 256));
        }
        if (hurtStampScratch.length < hurtCount) {
            hurtStampScratch = new Uint32Array(Math.max(hurtCount * 2, 256));
        }
        const stamp = collisionEntryStamp;
        const hitboxEntries = hitboxEntriesScratch;
        const hurtboxEntries = hurtboxEntriesScratch;
        contactsScratch.length = 0;
        const contacts = contactsScratch;

        // Cache per-hurtbox projectile metadata across multiple overlapping hitboxes.
        let lastHurtIdx = -1;
        let entryOwner: string | undefined;
        let remoteLoggedProjectileOnBrowser = false;

        for (let p = 0; p < pairCount; p++) {
            const hurtIdx = outPairs[p << 1];
            const hitIdx = outPairs[(p << 1) + 1];
            let entry = hurtStampScratch[hurtIdx] === stamp ? hurtboxEntries[hurtIdx] : undefined;
            if (!entry) {
                const [hull, uuid, hitter, projectile, movement, lag] = hurtboxColliders[hurtIdx];
                const isProj = projectile !== undefined;
                const dx = hurtDispScratch[hurtIdx << 1];
                const dy = hurtDispScratch[(hurtIdx << 1) + 1];
                const displacement = (dx === 0 && dy === 0) ? ZERO_VEC : { x: dx, y: dy };
                const bbox = hull.bbox;
                let minX = isProj && dx > 0 ? bbox.minX - dx : bbox.minX;
                let minY = isProj && dy > 0 ? bbox.minY - dy : bbox.minY;
                let maxX = isProj && dx < 0 ? bbox.maxX - dx : bbox.maxX;
                let maxY = isProj && dy < 0 ? bbox.maxY - dy : bbox.maxY;
                let viewDelayMs: number | undefined;
                if (lag && lag.viewDelayMs > 0) {
                    viewDelayMs = lag.viewDelayMs;
                    minX -= LAG_COMPENSATION_SEARCH_MARGIN;
                    minY -= LAG_COMPENSATION_SEARCH_MARGIN;
                    maxX += LAG_COMPENSATION_SEARCH_MARGIN;
                    maxY += LAG_COMPENSATION_SEARCH_MARGIN;
                }
                entry = {
                    minX, minY, maxX, maxY,
                    uuid, hull, type: ColliderEntryType.hurtbox,
                    displacement,
                    projectile: isProj,
                    position: movement ? movement.position : hull.pos,
                    hitter,
                    viewDelayMs,
                };
                hurtboxEntries[hurtIdx] = entry;
                hurtStampScratch[hurtIdx] = stamp;
            }
            let other = hitStampScratch[hitIdx] === stamp ? hitboxEntries[hitIdx] : undefined;
            if (!other) {
                const [hull, uuid, vulnerability, movement] = hitboxColliders[hitIdx];
                const dx = hitDispScratch[hitIdx << 1];
                const dy = hitDispScratch[(hitIdx << 1) + 1];
                const displacement = (dx === 0 && dy === 0) ? ZERO_VEC : { x: dx, y: dy };
                const bbox = hull.bbox;
                const minX = dx > 0 ? bbox.minX - dx : bbox.minX;
                const minY = dy > 0 ? bbox.minY - dy : bbox.minY;
                const maxX = dx < 0 ? bbox.maxX - dx : bbox.maxX;
                const maxY = dy < 0 ? bbox.maxY - dy : bbox.maxY;
                other = {
                    minX, minY, maxX, maxY,
                    uuid, hull, type: ColliderEntryType.hitbox,
                    displacement,
                    projectile: false,
                    position: movement ? movement.position : hull.pos,
                    vulnerability,
                };
                hitboxEntries[hitIdx] = other;
                hitStampScratch[hitIdx] = stamp;
            }
            if (other.uuid === entry.uuid) {
                continue;
            }
            if (hurtIdx !== lastHurtIdx) {
                lastHurtIdx = hurtIdx;
                if (entry.projectile) {
                    const entryEntity = entities.get(entry.uuid);
                    entryOwner = entryEntity?.components.get(OwnerComponent)?.owner;
                    const logged = platform === 'browser'
                        ? parseLoggedShotEntityId(entry.uuid)
                        : undefined;
                    remoteLoggedProjectileOnBrowser = Boolean(
                        logged && (() => {
                            const shooterOwner = entities.get(logged.source)
                                ?.components.get(MultiplayerData)?.owner;
                            return shooterOwner !== undefined && shooterOwner !== communicator?.uuid;
                        })(),
                    );
                } else {
                    entryOwner = undefined;
                    remoteLoggedProjectileOnBrowser = false;
                }
            }

            if (!aHitsB(entry.hitter, other.vulnerability)) {
                continue;
            }
            if (entry.projectile) {
                if (entryOwner !== undefined && other.uuid === entryOwner) {
                    continue;
                }
                const otherEntity = entities.get(other.uuid);
                if (
                    entryOwner !== undefined
                    && otherEntity?.components.get(OwnerComponent)?.owner === entryOwner
                ) {
                    continue;
                }
                // On the browser, remote-owned synchronized shots vs replicated
                // ships/asteroids are resolved by the server via ShotImpactLog.
                if (remoteLoggedProjectileOnBrowser && otherEntity?.components.has(MultiplayerData)) {
                    continue;
                }
            }
            let shift = ZERO_VEC;
            let otherDisplacement = other.displacement;
            const target = entry.viewDelayMs !== undefined && time
                ? entities.get(other.uuid)
                : undefined;
            const rewind = target && time && entry.viewDelayMs !== undefined
                ? rewindOffset(target, other.position, time.time - entry.viewDelayMs, entities)
                : undefined;
            if (rewind && time) {
                const margin = entry.viewDelayMs !== undefined ? LAG_COMPENSATION_SEARCH_MARGIN : 0;
                const rawMinX = entry.minX + margin - rewind.x;
                const rawMaxX = entry.maxX - margin - rewind.x;
                const rawMinY = entry.minY + margin - rewind.y;
                const rawMaxY = entry.maxY - margin - rewind.y;
                const rotPad = 48;
                if (
                    rawMaxX < other.minX - rotPad
                    || rawMinX > other.maxX + rotPad
                    || rawMaxY < other.minY - rotPad
                    || rawMinY > other.maxY + rotPad
                ) {
                    continue;
                }
            }
            const prevAngle = other.hull.angle;
            const prevFrame = other.hull instanceof MultiFrameHull
                ? other.hull.frame
                : undefined;
            let hullRewound = false;
            if (rewind && time) {
                // Move the shot by the inverse of the target's
                // rewind, and treat the rewound target as still.
                shift = { x: -rewind.x, y: -rewind.y };
                otherDisplacement = ZERO_VEC;
                let rewoundAngle = rewind.angle;
                if (other.hull instanceof MultiFrameHull) {
                    const animation = target?.components.get(AnimationComponent);
                    let rewoundFrame = 0;
                    if (animation) {
                        ({ frame: rewoundFrame, angle: rewoundAngle } =
                            getFrameFromMovement(animation, rewind.movement));
                    }
                    other.hull.frame = rewoundFrame;
                }
                other.hull.angle = rewoundAngle;
                hullRewound = true;
            }
            const rewound = rewind !== undefined;
            let contactTime: number | undefined;
            try {
                contactTime = entry.projectile
                    ? sweptHullTime(entry.hull.shapes, other.hull.shapes,
                        entry.displacement, otherDisplacement, shift)
                    : rewound
                        // Static overlap of a blast/beam with where the
                        // shooter saw the target.
                        ? sweptHullTime(entry.hull.shapes, other.hull.shapes,
                            ZERO_VEC, ZERO_VEC, shift) === undefined
                            ? undefined : 1
                        : entry.hull.collides(other.hull) ? 1 : undefined;
            } finally {
                if (hullRewound) {
                    if (prevFrame !== undefined && other.hull instanceof MultiFrameHull) {
                        other.hull.frame = prevFrame;
                    }
                    other.hull.angle = prevAngle;
                }
            }
            if (contactTime !== undefined) contacts.push({ entry, other, time: contactTime });
        }

        if (contacts.length === 0) {
            return;
        }

        if (contacts.length === 1) {
            const { entry, other, time: contactT } = contacts[0]!;
            const contact: SweptCollisionContact = { other: other.uuid, initiator: true };
            if (entry.projectile && contactT < 1
                && (entry.displacement.x !== 0 || entry.displacement.y !== 0)) {
                contact.impactPosition = {
                    x: entry.position.x - entry.displacement.x * (1 - contactT),
                    y: entry.position.y - entry.displacement.y * (1 - contactT),
                };
            }
            emitNow(CollisionEvent, contact, [entry.uuid]);
            emitNow(CollisionEvent, { other: entry.uuid, initiator: false }, [other.uuid]);
            return;
        }

        const alreadyCollided = new Map<string, Set<string>>();
        function hasAlreadyCollided(a: string, b: string) {
            return alreadyCollided.get(a)?.has(b) || alreadyCollided.get(b)?.has(a);
        }
        function recordCollision(a: string, b: string) {
            let collisionsWith = alreadyCollided.get(a);
            if (!collisionsWith) {
                collisionsWith = new Set();
                alreadyCollided.set(a, collisionsWith);
            }
            collisionsWith.add(b);
        }

        // Emit all candidates: ownership/proximity checks may reject the first.
        // Queued UUID events for a consumed projectile are skipped by the ECS.
        if (contacts.length > 1) {
            contacts.sort((a, b) => a.time - b.time
                || a.entry.uuid.localeCompare(b.entry.uuid)
                || a.other.uuid.localeCompare(b.other.uuid));
        }
        for (const { entry, other, time } of contacts) {
            if (hasAlreadyCollided(entry.uuid, other.uuid)) continue;
            recordCollision(entry.uuid, other.uuid);
            const contact: SweptCollisionContact = { other: other.uuid, initiator: true };
            if (entry.projectile && time < 1
                && (entry.displacement.x !== 0 || entry.displacement.y !== 0)) {
                contact.impactPosition = {
                    x: entry.position.x - entry.displacement.x * (1 - time),
                    y: entry.position.y - entry.displacement.y * (1 - time),
                };
            }
            emitNow(CollisionEvent, contact, [entry.uuid]);
            emitNow(CollisionEvent, { other: entry.uuid, initiator: false }, [other.uuid]);
        }
    }
});

export const CollisionsPlugin: Plugin = {
    name: 'CollisionsPlugin',
    build(world) {
        world.resources.set(MovementStartsResource, createMovementStartStore());

        world.addSystem(HitboxHullProvider);

        world.addSystem(CaptureCollisionMovementSystem);
        world.addSystem(UpdateHitboxHullSystem);
        world.addSystem(UpdateHurtboxHullSystem);
        world.addSystem(CollisionSystem);
    }
};
