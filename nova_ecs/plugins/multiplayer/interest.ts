import { BOUNDARY, Position } from '../../datatypes/position';
import { InterestKernel } from '../../spatial_kernels';
import { MovementState, MovementStateComponent } from '../movement_plugin';
import {
    AlwaysRelevantComponent,
    MULTIPLAYER_INTEREST_EXIT_RADIUS,
    MULTIPLAYER_INTEREST_RADIUS,
    ownerOf,
    ReplicatedEntry,
} from './types';

export function wrappedAxisDistance(a: number, b: number): number {
    const direct = Math.abs(a - b);
    return Math.min(direct, BOUNDARY * 2 - direct);
}

export function coordsWithinRadius(
    ax: number,
    ay: number,
    bx: number,
    by: number,
    radius: number,
): boolean {
    const x = wrappedAxisDistance(ax, bx);
    if (x > radius) {
        return false;
    }
    const y = wrappedAxisDistance(ay, by);
    if (y > radius) {
        return false;
    }
    return x * x + y * y <= radius * radius;
}

export function positionsWithinInterest(
    a: MovementState,
    b: MovementState,
    radius = MULTIPLAYER_INTEREST_RADIUS,
): boolean {
    return coordsWithinRadius(a.position.x, a.position.y, b.position.x, b.position.y, radius);
}


const interestKernel = new InterestKernel(16, 256);
const ciPeerList: string[] = [];
const ciPeerIndexById = new Map<string, number>();
let ciPeerHasCentre = new Uint8Array(16);
const ciCentrePeerIdx: number[] = [];
const ciCentreX: number[] = [];
const ciCentreY: number[] = [];
const ciSpatialUuids: string[] = [];
const ciSpatialOwners: Array<string | undefined> = [];
const ciSpatialX: number[] = [];
const ciSpatialY: number[] = [];
const ciAlwaysRelevantUuids: string[] = [];

/**
 * Entities relevant to each peer, computed in one pass over the world using
 * the flat typed-array wrapped-torus interest kernel.
 * `previous` supplies the hysteresis: an entity a peer already has uses the
 * larger exit radius.
 */
export function computeInterest(
    entityMap: ReadonlyMap<string, ReplicatedEntry>,
    peers: Iterable<string>,
    previous: ReadonlyMap<string, ReadonlySet<string>> = new Map(),
): Map<string, Set<string>> {
    ciPeerList.length = 0;
    ciPeerIndexById.clear();
    for (const peer of peers) {
        if (!ciPeerIndexById.has(peer)) {
            ciPeerIndexById.set(peer, ciPeerList.length);
            ciPeerList.push(peer);
        }
    }
    const peerCount = ciPeerList.length;
    if (peerCount === 0) {
        return new Map();
    }

    const result = new Map<string, Set<string>>();
    const peerSets: Set<string>[] = new Array(peerCount);
    if (ciPeerHasCentre.length < peerCount) {
        ciPeerHasCentre = new Uint8Array(Math.max(peerCount * 2, 16));
    }
    ciPeerHasCentre.fill(0, 0, peerCount);
    ciCentrePeerIdx.length = 0;
    ciCentreX.length = 0;
    ciCentreY.length = 0;
    ciSpatialUuids.length = 0;
    ciSpatialOwners.length = 0;
    ciSpatialX.length = 0;
    ciSpatialY.length = 0;
    ciAlwaysRelevantUuids.length = 0;

    for (let p = 0; p < peerCount; p++) {
        const set = new Set<string>();
        peerSets[p] = set;
        result.set(ciPeerList[p], set);
    }

    for (const [uuid, { entity }] of entityMap) {
        const owner = ownerOf(entity);
        const movement = entity.components.get(MovementStateComponent);
        if (owner !== undefined && movement !== undefined) {
            const pIdx = ciPeerIndexById.get(owner);
            if (pIdx !== undefined) {
                ciPeerHasCentre[pIdx] = 1;
                ciCentrePeerIdx.push(pIdx);
                ciCentreX.push(movement.position.x);
                ciCentreY.push(movement.position.y);
            }
        }
        if (movement === undefined || entity.components.has(AlwaysRelevantComponent)) {
            ciAlwaysRelevantUuids.push(uuid);
        } else {
            ciSpatialUuids.push(uuid);
            ciSpatialOwners.push(owner);
            ciSpatialX.push(movement.position.x);
            ciSpatialY.push(movement.position.y);
        }
    }

    // Peers with no owned spatial centre receive all entities.
    for (let p = 0; p < peerCount; p++) {
        const interested = peerSets[p];
        if (!ciPeerHasCentre[p]) {
            for (const uuid of entityMap.keys()) {
                interested.add(uuid);
            }
        } else {
            for (let i = 0; i < ciAlwaysRelevantUuids.length; i++) {
                interested.add(ciAlwaysRelevantUuids[i]);
            }
        }
    }

    const centreCount = ciCentrePeerIdx.length;
    const spatialCount = ciSpatialUuids.length;
    if (centreCount === 0 || spatialCount === 0) {
        return result;
    }

    // Add owned spatial entities directly before distance checks.
    for (let e = 0; e < spatialCount; e++) {
        const owner = ciSpatialOwners[e];
        if (owner !== undefined) {
            const pIdx = ciPeerIndexById.get(owner);
            if (pIdx !== undefined && ciPeerHasCentre[pIdx]) {
                peerSets[pIdx].add(ciSpatialUuids[e]);
            }
        }
    }

    // Run wrapped-torus hysteresis distance matrix in flat typed arrays.
    interestKernel.ensureCapacity(centreCount, spatialCount);
    const pCoords = interestKernel.peerCoords;
    const eCoords = interestKernel.entCoords;
    const prevFlags = interestKernel.prevFlags;
    const outFlags = interestKernel.outFlags;

    for (let c = 0; c < centreCount; c++) {
        pCoords[c * 2] = ciCentreX[c];
        pCoords[c * 2 + 1] = ciCentreY[c];
    }
    for (let e = 0; e < spatialCount; e++) {
        eCoords[e * 2] = ciSpatialX[e];
        eCoords[e * 2 + 1] = ciSpatialY[e];
    }
    for (let c = 0; c < centreCount; c++) {
        const known = previous.get(ciPeerList[ciCentrePeerIdx[c]]);
        const rowBase = c * spatialCount;
        if (known && known.size > 0) {
            for (let e = 0; e < spatialCount; e++) {
                prevFlags[rowBase + e] = known.has(ciSpatialUuids[e]) ? 1 : 0;
            }
        } else {
            prevFlags.fill(0, rowBase, rowBase + spatialCount);
        }
    }

    interestKernel.run(
        centreCount,
        spatialCount,
        MULTIPLAYER_INTEREST_RADIUS,
        MULTIPLAYER_INTEREST_EXIT_RADIUS,
        BOUNDARY,
    );

    for (let c = 0; c < centreCount; c++) {
        const interested = peerSets[ciCentrePeerIdx[c]];
        const rowBase = c * spatialCount;
        for (let e = 0; e < spatialCount; e++) {
            if (outFlags[rowBase + e] !== 0) {
                interested.add(ciSpatialUuids[e]);
            }
        }
    }

    return result;
}
