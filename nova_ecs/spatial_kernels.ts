/**
 * Pure-TypeScript flat typed-array spatial kernels.
 *
 * Each kernel owns its own reusable pre-allocated typed arrays (zero per-tick
 * heap allocations and zero shared-memory aliasing between kernels).
 */

/**
 * Reusable flat-buffer AABB broadphase.
 *
 * Callers write hitbox/hurtbox AABBs directly into `hitAabbs` and `hurtAabbs`
 * (`[minX, minY, maxX, maxY]` per entry) and invoke `run(hitCount, hurtCount)`
 * to obtain overlapping `(hurtIdx, hitIdx)` pairs in `outPairs[0 .. pairCount * 2)`.
 */
export class AabbBroadphase {
    private maxHit = 0;
    private maxHurt = 0;
    private maxPairs = 0;
    hitAabbs = new Float32Array(0);
    hurtAabbs = new Float32Array(0);
    outPairs = new Uint32Array(0);

    constructor(initialHit = 256, initialHurt = 256, initialPairs = 4096) {
        this.ensureCapacity(initialHit, initialHurt, initialPairs);
    }

    ensureCapacity(hitCount: number, hurtCount: number, maxPairs?: number): void {
        const reqPairs = maxPairs ?? Math.max(1024, Math.min(65536, Math.max(this.maxHit, hitCount) * 8));
        if (hitCount <= this.maxHit
            && hurtCount <= this.maxHurt
            && reqPairs <= this.maxPairs) {
            return;
        }
        if (hitCount > this.maxHit) {
            this.maxHit = Math.max(hitCount, this.maxHit * 2);
            this.hitAabbs = new Float32Array(this.maxHit * 4);
        }
        if (hurtCount > this.maxHurt) {
            this.maxHurt = Math.max(hurtCount, this.maxHurt * 2);
            this.hurtAabbs = new Float32Array(this.maxHurt * 4);
        }
        if (reqPairs > this.maxPairs) {
            this.maxPairs = Math.max(reqPairs, this.maxPairs * 2);
            this.outPairs = new Uint32Array(this.maxPairs * 2);
        }
    }

    run(hitCount: number, hurtCount: number): number {
        if (hitCount > this.maxHit || hurtCount > this.maxHurt) {
            throw new RangeError(
                `AabbBroadphase capacity exceeded (hit=${hitCount}/${this.maxHit}, hurt=${hurtCount}/${this.maxHurt})`,
            );
        }
        if (hitCount === 0 || hurtCount === 0) {
            return 0;
        }
        let count = 0;
        const hit = this.hitAabbs;
        const hurt = this.hurtAabbs;
        const out = this.outPairs;
        const maxPairs = this.maxPairs;
        const hitLimit = hitCount << 2;

        for (let i = 0; i < hurtCount; i++) {
            const uOff = i << 2;
            const uMinX = hurt[uOff];
            const uMinY = hurt[uOff + 1];
            const uMaxX = hurt[uOff + 2];
            const uMaxY = hurt[uOff + 3];
            for (let hOff = 0, j = 0; hOff < hitLimit; hOff += 4, j++) {
                if (
                    uMaxX < hit[hOff]
                    || uMinX > hit[hOff + 2]
                    || uMaxY < hit[hOff + 1]
                    || uMinY > hit[hOff + 3]
                ) {
                    continue;
                }
                const o = count << 1;
                out[o] = i;
                out[o + 1] = j;
                count++;
                if (count === maxPairs) {
                    return count;
                }
            }
        }
        return count;
    }
}

/**
 * Reusable flat-buffer wrapped-torus interest matrix kernel.
 * Computes `P peers x E entities` relevance flags with hysteresis in one pass.
 */
export class InterestKernel {
    private maxPeers = 0;
    private maxEntities = 0;
    peerCoords = new Float64Array(0);
    entCoords = new Float64Array(0);
    prevFlags = new Uint8Array(0);
    outFlags = new Uint8Array(0);

    constructor(initialPeers = 16, initialEntities = 256) {
        this.ensureCapacity(initialPeers, initialEntities);
    }

    ensureCapacity(peerCount: number, entityCount: number): void {
        if (peerCount <= this.maxPeers && entityCount <= this.maxEntities) {
            return;
        }
        if (peerCount > this.maxPeers) {
            this.maxPeers = Math.max(peerCount, this.maxPeers * 2);
            this.peerCoords = new Float64Array(this.maxPeers * 2);
        }
        if (entityCount > this.maxEntities) {
            this.maxEntities = Math.max(entityCount, this.maxEntities * 2);
            this.entCoords = new Float64Array(this.maxEntities * 2);
        }
        const cells = this.maxPeers * this.maxEntities;
        if (this.prevFlags.length < cells) {
            this.prevFlags = new Uint8Array(cells);
            this.outFlags = new Uint8Array(cells);
        }
    }

    run(
        peerCount: number,
        entityCount: number,
        enterRadius: number,
        exitRadius: number,
        boundary: number,
    ): void {
        if (peerCount > this.maxPeers || entityCount > this.maxEntities) {
            throw new RangeError(
                `InterestKernel capacity exceeded (peers=${peerCount}/${this.maxPeers}, entities=${entityCount}/${this.maxEntities})`,
            );
        }
        if (peerCount === 0 || entityCount === 0) {
            return;
        }
        const enterSq = enterRadius * enterRadius;
        const exitSq = exitRadius * exitRadius;
        const boundary2 = boundary * 2;
        const pCoords = this.peerCoords;
        const eCoords = this.entCoords;
        const prev = this.prevFlags;
        const out = this.outFlags;

        let idx = 0;
        for (let p = 0; p < peerCount; p++) {
            const pOff = p << 1;
            const px = pCoords[pOff];
            const py = pCoords[pOff + 1];
            for (let e = 0; e < entityCount; e++, idx++) {
                const threshSq = prev[idx] !== 0 ? exitSq : enterSq;
                const eOff = e << 1;
                let dx = Math.abs(px - eCoords[eOff]);
                if (dx > boundary) dx = boundary2 - dx;
                let dy = Math.abs(py - eCoords[eOff + 1]);
                if (dy > boundary) dy = boundary2 - dy;
                out[idx] = (dx * dx + dy * dy <= threshSq) ? 1 : 0;
            }
        }
    }
}
