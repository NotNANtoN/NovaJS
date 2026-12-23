/**
 * Pure-TypeScript flat typed-array spatial kernels with swappable native/WASM backend hook.
 *
 * Each kernel owns its own reusable pre-allocated typed arrays (zero per-tick
 * heap allocations and zero shared-memory aliasing between kernels).
 */

export type AabbBroadphaseBackend = (
    hitAabbs: Float32Array,
    hitCount: number,
    hurtAabbs: Float32Array,
    hurtCount: number,
    outPairs: Uint32Array,
    maxPairs: number,
) => number;

/**
 * Reusable flat-buffer AABB broadphase.
 *
 * Callers write hitbox/hurtbox AABBs directly into `hitAabbs` and `hurtAabbs`
 * (`[minX, minY, maxX, maxY]` per entry) and invoke `run(hitCount, hurtCount)`
 * to obtain overlapping `(hurtIdx, hitIdx)` pairs in `outPairs[0 .. pairCount * 2)`.
 *
 * Uses a cache-resident direct scan for small scenes (`hitCount * hurtCount <= 256`)
 * and zero-allocation 1D Sweep-and-Prune on `minX` with prefix `maxX` early-exit for
 * larger scenes (`O((N + M) log N + K)` instead of `O(N * M)`).
 */
export class AabbBroadphase {
    private maxHit = 0;
    private maxHurt = 0;
    private maxPairs = 0;
    hitAabbs = new Float32Array(0);
    hurtAabbs = new Float32Array(0);
    outPairs = new Uint32Array(0);

    // Pre-allocated Sweep-and-Prune scratch buffers (zero per-tick GC!)
    private hitOrder = new Uint32Array(0);
    private sortedHitMinX = new Float32Array(0);
    private sortedHitMinY = new Float32Array(0);
    private sortedHitMaxX = new Float32Array(0);
    private sortedHitMaxY = new Float32Array(0);
    private prefixMaxX = new Float32Array(0);

    /** Optional drop-in WASM SIMD / native FFI backend operating on the exact same flat buffers. */
    backend?: AabbBroadphaseBackend;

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
            this.hitOrder = new Uint32Array(this.maxHit);
            this.sortedHitMinX = new Float32Array(this.maxHit);
            this.sortedHitMinY = new Float32Array(this.maxHit);
            this.sortedHitMaxX = new Float32Array(this.maxHit);
            this.sortedHitMaxY = new Float32Array(this.maxHit);
            this.prefixMaxX = new Float32Array(this.maxHit);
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
        if (this.backend) {
            return this.backend(
                this.hitAabbs, hitCount,
                this.hurtAabbs, hurtCount,
                this.outPairs, this.maxPairs,
            );
        }
        if (hitCount * hurtCount <= 256) {
            return this.runDirect(hitCount, hurtCount);
        }
        return this.runSweepAndPrune(hitCount, hurtCount);
    }

    private runDirect(hitCount: number, hurtCount: number): number {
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

    private runSweepAndPrune(hitCount: number, hurtCount: number): number {
        const hit = this.hitAabbs;
        const hurt = this.hurtAabbs;
        const out = this.outPairs;
        const maxPairs = this.maxPairs;
        const order = this.hitOrder;

        for (let i = 0; i < hitCount; i++) {
            order[i] = i;
        }

        // Zero-allocation Shell sort (Ciura gaps) on hitboxes by minX — fast O(N log N) worst-case,
        // near-O(N) on mostly-sorted frames with zero recursion or heap allocations.
        let gap = 1;
        while (gap < hitCount) gap = (gap * 3) + 1;
        while (gap > 1) {
            gap = (gap / 3) | 0;
            for (let i = gap; i < hitCount; i++) {
                const idx = order[i];
                const key = hit[idx << 2];
                let j = i;
                while (j >= gap) {
                    const prev = order[j - gap];
                    if (hit[prev << 2] <= key) break;
                    order[j] = prev;
                    j -= gap;
                }
                order[j] = idx;
            }
        }

        const sMinX = this.sortedHitMinX;
        const sMinY = this.sortedHitMinY;
        const sMaxX = this.sortedHitMaxX;
        const sMaxY = this.sortedHitMaxY;
        const pMaxX = this.prefixMaxX;
        let runMaxX = -Infinity;
        for (let k = 0; k < hitCount; k++) {
            const hOff = order[k] << 2;
            sMinX[k] = hit[hOff];
            sMinY[k] = hit[hOff + 1];
            const hx = hit[hOff + 2];
            sMaxX[k] = hx;
            sMaxY[k] = hit[hOff + 3];
            if (hx > runMaxX) runMaxX = hx;
            pMaxX[k] = runMaxX;
        }

        let count = 0;
        for (let i = 0; i < hurtCount; i++) {
            const uOff = i << 2;
            const uMinX = hurt[uOff];
            const uMinY = hurt[uOff + 1];
            const uMaxX = hurt[uOff + 2];
            const uMaxY = hurt[uOff + 3];

            // Binary search upper bound: largest k with sMinX[k] <= uMaxX
            let lo = 0;
            let hi = hitCount - 1;
            let right = -1;
            while (lo <= hi) {
                const mid = (lo + hi) >>> 1;
                if (sMinX[mid] <= uMaxX) {
                    right = mid;
                    lo = mid + 1;
                } else {
                    hi = mid - 1;
                }
            }

            // Walk backwards from `right`, stopping immediately when prefixMaxX[k] < uMinX!
            for (let k = right; k >= 0; k--) {
                if (pMaxX[k] < uMinX) {
                    break;
                }
                if (uMinX <= sMaxX[k] && uMaxY >= sMinY[k] && uMinY <= sMaxY[k]) {
                    const o = count << 1;
                    out[o] = i;
                    out[o + 1] = order[k];
                    count++;
                    if (count === maxPairs) {
                        return count;
                    }
                }
            }
        }
        return count;
    }
}

/**
 * Reusable zero-allocation 2D Uniform Spatial Hash Grid (flat Int32Array linked lists).
 * Supports O(1) reset (only clears touched cells), O(1) insert, and O(nearby) radius queries
 * with wrapped-torus awareness — accelerates asteroid/ore/projectile/threat neighbor scans.
 */
export class UniformSpatialGrid {
    private readonly cellSize: number;
    private readonly invCellSize: number;
    private readonly tableMask: number;
    private readonly cellHead: Int32Array;
    private touchedCells: Int32Array;
    private touchedCount = 0;
    private maxItems = 0;
    private count = 0;
    private nextIdx = new Int32Array(0);
    private posX = new Float64Array(0);
    private posY = new Float64Array(0);
    private itemCx = new Int32Array(0);
    private itemCy = new Int32Array(0);

    constructor(cellSize = 512, tablePow2 = 12, initialCapacity = 256) {
        this.cellSize = cellSize;
        this.invCellSize = 1 / cellSize;
        const tableSize = 1 << tablePow2;
        this.tableMask = tableSize - 1;
        this.cellHead = new Int32Array(tableSize).fill(-1);
        this.touchedCells = new Int32Array(tableSize);
        this.ensureCapacity(initialCapacity);
    }

    ensureCapacity(cap: number): void {
        if (cap <= this.maxItems) return;
        this.maxItems = Math.max(cap, this.maxItems * 2);
        this.nextIdx = new Int32Array(this.maxItems);
        this.posX = new Float64Array(this.maxItems);
        this.posY = new Float64Array(this.maxItems);
        this.itemCx = new Int32Array(this.maxItems);
        this.itemCy = new Int32Array(this.maxItems);
    }

    clear(): void {
        const heads = this.cellHead;
        const touched = this.touchedCells;
        for (let i = 0; i < this.touchedCount; i++) {
            heads[touched[i]] = -1;
        }
        this.touchedCount = 0;
        this.count = 0;
    }

    private hashCell(cx: number, cy: number): number {
        return (Math.imul(cx, 73856093) ^ Math.imul(cy, 19349663)) & this.tableMask;
    }

    insert(x: number, y: number): number {
        const idx = this.count;
        if (idx >= this.maxItems) {
            this.ensureCapacity(idx + 1);
        }
        const cx = Math.floor(x * this.invCellSize);
        const cy = Math.floor(y * this.invCellSize);
        this.posX[idx] = x;
        this.posY[idx] = y;
        this.itemCx[idx] = cx;
        this.itemCy[idx] = cy;
        const h = this.hashCell(cx, cy);
        const prev = this.cellHead[h];
        if (prev === -1) {
            this.touchedCells[this.touchedCount++] = h;
        }
        this.nextIdx[idx] = prev;
        this.cellHead[h] = idx;
        this.count = idx + 1;
        return idx;
    }

    /**
     * Collect indices of all inserted points within Euclidean distance `<= radius` of `(qx, qy)`
     * (with optional torus wrap `boundary > 0`). Writes indices into `outIndices` and returns count.
     */
    queryRadius(
        qx: number,
        qy: number,
        radius: number,
        outIndices: Int32Array,
        boundary = 0,
    ): number {
        if (this.count === 0) return 0;
        const rSq = radius * radius;
        const maxOut = outIndices.length;
        const heads = this.cellHead;
        const next = this.nextIdx;
        const px = this.posX;
        const py = this.posY;
        const iCx = this.itemCx;
        const iCy = this.itemCy;
        const inv = this.invCellSize;
        const b2 = boundary * 2;
        let outCount = 0;

        const scanBox = (bx: number, by: number): boolean => {
            const minCx = Math.floor((bx - radius) * inv);
            const maxCx = Math.floor((bx + radius) * inv);
            const minCy = Math.floor((by - radius) * inv);
            const maxCy = Math.floor((by + radius) * inv);
            for (let cy = minCy; cy <= maxCy; cy++) {
                for (let cx = minCx; cx <= maxCx; cx++) {
                    let cur = heads[this.hashCell(cx, cy)];
                    while (cur !== -1) {
                        if (iCx[cur] === cx && iCy[cur] === cy) {
                            let dx = px[cur] - qx;
                            let dy = py[cur] - qy;
                            if (boundary > 0) {
                                if (dx > boundary) dx -= b2;
                                else if (dx < -boundary) dx += b2;
                                if (dy > boundary) dy -= b2;
                                else if (dy < -boundary) dy += b2;
                            }
                            if (dx * dx + dy * dy <= rSq) {
                                outIndices[outCount++] = cur;
                                if (outCount >= maxOut) return false;
                            }
                        }
                        cur = next[cur];
                    }
                }
            }
            return true;
        };

        if (!scanBox(qx, qy)) return outCount;
        // Handle rare torus wrap-around near ±boundary
        if (boundary > 0) {
            const nearNegX = qx - radius < -boundary;
            const nearPosX = qx + radius > boundary;
            const nearNegY = qy - radius < -boundary;
            const nearPosY = qy + radius > boundary;
            if (nearNegX && !scanBox(qx + b2, qy)) return outCount;
            if (nearPosX && !scanBox(qx - b2, qy)) return outCount;
            if (nearNegY && !scanBox(qx, qy + b2)) return outCount;
            if (nearPosY && !scanBox(qx, qy - b2)) return outCount;
            if (nearNegX && nearNegY && !scanBox(qx + b2, qy + b2)) return outCount;
            if (nearNegX && nearPosY && !scanBox(qx + b2, qy - b2)) return outCount;
            if (nearPosX && nearNegY && !scanBox(qx - b2, qy + b2)) return outCount;
            if (nearPosX && nearPosY && !scanBox(qx - b2, qy - b2)) return outCount;
        }
        return outCount;
    }

    get size(): number {
        return this.count;
    }

    get cellWidth(): number {
        return this.cellSize;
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
