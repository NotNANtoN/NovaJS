/**
 * Low-level synchronous WebAssembly numeric kernels with shared zero-copy
 * linear memory (`Float32Array` / `Float64Array` / `Uint32Array` views).
 *
 * Compiled from a minimal deterministic WASM bytecode builder at module load
 * time (no async fetch, no external toolchain required in CI/Docker, works
 * identically in Node 22/24, Bun, and all modern browsers).
 *
 * Kernels:
 * 1. `aabbBroadphasePairs`: tests H hitboxes against U hurtboxes in contiguous
 *    Float32 linear memory and writes colliding `(hurtIdx, hitIdx)` pairs.
 * 2. `interestMatrix`: computes wrapped-torus squared distance with hysteresis
 *    for P peers x E entities in contiguous Float64 linear memory.
 * 3. `fnv1aBytes`: 32-bit FNV-1a hash over a byte slice in linear memory.
 */

// ---------------------------------------------------------------------------
// Minimal deterministic WebAssembly binary encoder (MVP spec, <2 KB output)
// ---------------------------------------------------------------------------
const OP_UNREACHABLE = 0x00;
const OP_BLOCK = 0x02;
const OP_LOOP = 0x03;
const OP_IF = 0x04;
const OP_ELSE = 0x05;
const OP_END = 0x0b;
const OP_BR = 0x0c;
const OP_BR_IF = 0x0d;
const OP_LOCAL_GET = 0x20;
const OP_LOCAL_SET = 0x21;
const OP_LOCAL_TEE = 0x22;
const OP_I32_LOAD = 0x28;
const OP_F32_LOAD = 0x2a;
const OP_F64_LOAD = 0x2b;
const OP_I32_LOAD8_U = 0x2d;
const OP_I32_STORE = 0x36;
const OP_I32_STORE8 = 0x3a;
const OP_I32_CONST = 0x41;
const OP_F64_CONST = 0x44;
const OP_I32_EQZ = 0x45;
const OP_I32_GE_U = 0x4f;
const OP_I32_LT_U = 0x49;
const OP_F32_GT = 0x5e;
const OP_F32_LT = 0x5d;
const OP_F64_GT = 0x64;
const OP_F64_LE = 0x65;
const OP_I32_ADD = 0x6a;
const OP_I32_MUL = 0x6c;
const OP_I32_SHL = 0x74;
const OP_I32_XOR = 0x73;
const OP_F64_ABS = 0x99;
const OP_F64_ADD = 0xa0;
const OP_F64_SUB = 0xa1;
const OP_F64_MUL = 0xa2;
const OP_F64_MIN = 0xa4;

const TYPE_I32 = 0x7f;
const TYPE_F32 = 0x7d;
const TYPE_F64 = 0x7c;
const TYPE_VOID = 0x40;

function uleb(v: number): number[] {
    const out: number[] = [];
    let n = v >>> 0;
    do {
        let b = n & 0x7f;
        n >>>= 7;
        if (n !== 0) b |= 0x80;
        out.push(b);
    } while (n !== 0);
    return out;
}

function sleb(v: number): number[] {
    const out: number[] = [];
    let n = v | 0;
    while (true) {
        const b = n & 0x7f;
        n >>= 7;
        const done = (n === 0 && (b & 0x40) === 0) || (n === -1 && (b & 0x40) !== 0);
        out.push(done ? b : b | 0x80);
        if (done) break;
    }
    return out;
}

function f64Bytes(v: number): number[] {
    const buf = new ArrayBuffer(8);
    new DataView(buf).setFloat64(0, v, true);
    return [...new Uint8Array(buf)];
}

function section(id: number, body: number[]): number[] {
    return [id, ...uleb(body.length), ...body];
}

function vec(items: number[][]): number[] {
    const out: number[] = [...uleb(items.length)];
    for (const item of items) {
        for (let i = 0; i < item.length; i++) out.push(item[i]);
    }
    return out;
}

function strBytes(s: string): number[] {
    const out = [...uleb(s.length)];
    for (let i = 0; i < s.length; i++) out.push(s.charCodeAt(i));
    return out;
}

function funcBody(locals: Array<[number, number]>, code: number[]): number[] {
    const body: number[] = [
        ...uleb(locals.length),
        ...locals.flatMap(([count, type]) => [...uleb(count), type]),
        ...code,
        OP_END,
    ];
    return [...uleb(body.length), ...body];
}

function buildKernelWasmBytes(): Uint8Array {
    // Type 0: (i32 hitPtr, i32 hitCount, i32 hurtPtr, i32 hurtCount, i32 outPtr, i32 maxPairs) -> i32
    const type0 = [0x60, 6, TYPE_I32, TYPE_I32, TYPE_I32, TYPE_I32, TYPE_I32, TYPE_I32, 1, TYPE_I32];
    // Type 1: (i32 peerPtr, i32 peerCount, i32 entPtr, i32 entCount, i32 prevPtr, i32 outPtr,
    //          f64 enterSq, f64 exitSq, f64 boundary2) -> void
    const type1 = [
        0x60, 9,
        TYPE_I32, TYPE_I32, TYPE_I32, TYPE_I32, TYPE_I32, TYPE_I32,
        TYPE_F64, TYPE_F64, TYPE_F64,
        0,
    ];
    // Type 2: (i32 ptr, i32 len, i32 seed) -> i32
    const type2 = [0x60, 3, TYPE_I32, TYPE_I32, TYPE_I32, 1, TYPE_I32];

    // -----------------------------------------------------------------------
    // Function 0: aabb_broadphase_pairs
    // Params:
    //   0: hitPtr (byte offset of f32[hitCount*4]: minX, minY, maxX, maxY)
    //   1: hitCount
    //   2: hurtPtr (byte offset of f32[hurtCount*4]: minX, minY, maxX, maxY)
    //   3: hurtCount
    //   4: outPtr (byte offset of u32[maxPairs*2]: hurtIdx, hitIdx)
    //   5: maxPairs
    // Locals:
    //   6: i (hurt idx), 7: j (hit idx), 8: count (pairs emitted),
    //   9: uOff (hurt byte ptr), 10: hOff (hit byte ptr), 11: oOff
    //   12: uMinX (f32), 13: uMinY (f32), 14: uMaxX (f32), 15: uMaxY (f32)
    // -----------------------------------------------------------------------
    const fn0 = funcBody(
        [[6, TYPE_I32], [4, TYPE_F32]],
        [
            // i = 0; count = 0;
            OP_I32_CONST, 0, OP_LOCAL_SET, 6,
            OP_I32_CONST, 0, OP_LOCAL_SET, 8,
            OP_BLOCK, TYPE_VOID, // outer break
            OP_LOOP, TYPE_VOID,  // hurt loop
                // if i >= hurtCount break
                OP_LOCAL_GET, 6, OP_LOCAL_GET, 3, OP_I32_GE_U, OP_BR_IF, 1,
                // uOff = hurtPtr + (i << 4)
                OP_LOCAL_GET, 2, OP_LOCAL_GET, 6, OP_I32_CONST, 4, OP_I32_SHL, OP_I32_ADD, OP_LOCAL_TEE, 9,
                // load uMinX, uMinY, uMaxX, uMaxY
                OP_F32_LOAD, 2, 0, OP_LOCAL_SET, 12,
                OP_LOCAL_GET, 9, OP_F32_LOAD, 2, 4, OP_LOCAL_SET, 13,
                OP_LOCAL_GET, 9, OP_F32_LOAD, 2, 8, OP_LOCAL_SET, 14,
                OP_LOCAL_GET, 9, OP_F32_LOAD, 2, 12, OP_LOCAL_SET, 15,

                // j = 0; hOff = hitPtr
                OP_I32_CONST, 0, OP_LOCAL_SET, 7,
                OP_LOCAL_GET, 0, OP_LOCAL_SET, 10,

                OP_BLOCK, TYPE_VOID, // inner break
                OP_LOOP, TYPE_VOID,  // hit loop
                    // if j >= hitCount break inner
                    OP_LOCAL_GET, 7, OP_LOCAL_GET, 1, OP_I32_GE_U, OP_BR_IF, 1,

                    // Reject if uMaxX < hMinX || uMinX > hMaxX || uMaxY < hMinY || uMinY > hMaxY
                    OP_BLOCK, TYPE_VOID, // skip emit block
                        OP_LOCAL_GET, 14, OP_LOCAL_GET, 10, OP_F32_LOAD, 2, 0, OP_F32_LT, OP_BR_IF, 0,
                        OP_LOCAL_GET, 12, OP_LOCAL_GET, 10, OP_F32_LOAD, 2, 8, OP_F32_GT, OP_BR_IF, 0,
                        OP_LOCAL_GET, 15, OP_LOCAL_GET, 10, OP_F32_LOAD, 2, 4, OP_F32_LT, OP_BR_IF, 0,
                        OP_LOCAL_GET, 13, OP_LOCAL_GET, 10, OP_F32_LOAD, 2, 12, OP_F32_GT, OP_BR_IF, 0,

                        // Overlap! if count < maxPairs emit (i, j)
                        OP_LOCAL_GET, 8, OP_LOCAL_GET, 5, OP_I32_LT_U,
                        OP_IF, TYPE_VOID,
                            OP_LOCAL_GET, 4, OP_LOCAL_GET, 8, OP_I32_CONST, 3, OP_I32_SHL, OP_I32_ADD, OP_LOCAL_TEE, 11,
                            OP_LOCAL_GET, 6, OP_I32_STORE, 2, 0,
                            OP_LOCAL_GET, 11, OP_LOCAL_GET, 7, OP_I32_STORE, 2, 4,
                            OP_LOCAL_GET, 8, OP_I32_CONST, 1, OP_I32_ADD, OP_LOCAL_SET, 8,
                        OP_END,
                    OP_END,

                    // j++; hOff += 16
                    OP_LOCAL_GET, 7, OP_I32_CONST, 1, OP_I32_ADD, OP_LOCAL_SET, 7,
                    OP_LOCAL_GET, 10, OP_I32_CONST, 16, OP_I32_ADD, OP_LOCAL_SET, 10,
                    OP_BR, 0,
                OP_END,
                OP_END,

                // i++
                OP_LOCAL_GET, 6, OP_I32_CONST, 1, OP_I32_ADD, OP_LOCAL_SET, 6,
                OP_BR, 0,
            OP_END,
            OP_END,
            OP_LOCAL_GET, 8,
        ],
    );

    // -----------------------------------------------------------------------
    // Function 1: interest_matrix
    // Params:
    //   0: peerPtr (f64[peerCount*2]: px, py)
    //   1: peerCount
    //   2: entPtr (f64[entCount*2]: ex, ey)
    //   3: entCount
    //   4: prevPtr (u8[peerCount*entCount]: 1 if previously interested)
    //   5: outPtr  (u8[peerCount*entCount]: 1 if now interested)
    //   6: enterSq (f64)
    //   7: exitSq  (f64)
    //   8: boundary2 (f64: BOUNDARY * 2)
    // Locals:
    //   9: p, 10: e, 11: idx, 12: pOff, 13: eOff
    //   14: px, 15: py, 16: dx, 17: dy, 18: threshSq
    // -----------------------------------------------------------------------
    const fn1 = funcBody(
        [[5, TYPE_I32], [5, TYPE_F64]],
        [
            OP_I32_CONST, 0, OP_LOCAL_SET, 9,
            OP_I32_CONST, 0, OP_LOCAL_SET, 11,
            OP_BLOCK, TYPE_VOID,
            OP_LOOP, TYPE_VOID,
                OP_LOCAL_GET, 9, OP_LOCAL_GET, 1, OP_I32_GE_U, OP_BR_IF, 1,
                OP_LOCAL_GET, 0, OP_LOCAL_GET, 9, OP_I32_CONST, 4, OP_I32_SHL, OP_I32_ADD, OP_LOCAL_TEE, 12,
                OP_F64_LOAD, 3, 0, OP_LOCAL_SET, 14,
                OP_LOCAL_GET, 12, OP_F64_LOAD, 3, 8, OP_LOCAL_SET, 15,

                OP_I32_CONST, 0, OP_LOCAL_SET, 10,
                OP_LOCAL_GET, 2, OP_LOCAL_SET, 13,
                OP_BLOCK, TYPE_VOID,
                OP_LOOP, TYPE_VOID,
                    OP_LOCAL_GET, 10, OP_LOCAL_GET, 3, OP_I32_GE_U, OP_BR_IF, 1,

                    // threshSq = prev[idx] ? exitSq : enterSq
                    OP_LOCAL_GET, 4, OP_LOCAL_GET, 11, OP_I32_ADD, OP_I32_LOAD8_U, 0, 0,
                    OP_IF, TYPE_VOID,
                        OP_LOCAL_GET, 7, OP_LOCAL_SET, 18,
                    OP_ELSE,
                        OP_LOCAL_GET, 6, OP_LOCAL_SET, 18,
                    OP_END,

                    // dx = abs(px - ex); dx = min(dx, boundary2 - dx)
                    OP_LOCAL_GET, 14, OP_LOCAL_GET, 13, OP_F64_LOAD, 3, 0, OP_F64_SUB, OP_F64_ABS, OP_LOCAL_TEE, 16,
                    OP_LOCAL_GET, 8, OP_LOCAL_GET, 16, OP_F64_SUB, OP_F64_MIN, OP_LOCAL_SET, 16,

                    // dy = abs(py - ey); dy = min(dy, boundary2 - dy)
                    OP_LOCAL_GET, 15, OP_LOCAL_GET, 13, OP_F64_LOAD, 3, 8, OP_F64_SUB, OP_F64_ABS, OP_LOCAL_TEE, 17,
                    OP_LOCAL_GET, 8, OP_LOCAL_GET, 17, OP_F64_SUB, OP_F64_MIN, OP_LOCAL_SET, 17,

                    // out[idx] = (dx*dx + dy*dy <= threshSq) ? 1 : 0
                    OP_LOCAL_GET, 5, OP_LOCAL_GET, 11, OP_I32_ADD,
                    OP_LOCAL_GET, 16, OP_LOCAL_GET, 16, OP_F64_MUL,
                    OP_LOCAL_GET, 17, OP_LOCAL_GET, 17, OP_F64_MUL,
                    OP_F64_ADD,
                    OP_LOCAL_GET, 18, OP_F64_LE,
                    OP_I32_STORE8, 0, 0,

                    OP_LOCAL_GET, 10, OP_I32_CONST, 1, OP_I32_ADD, OP_LOCAL_SET, 10,
                    OP_LOCAL_GET, 11, OP_I32_CONST, 1, OP_I32_ADD, OP_LOCAL_SET, 11,
                    OP_LOCAL_GET, 13, OP_I32_CONST, 16, OP_I32_ADD, OP_LOCAL_SET, 13,
                    OP_BR, 0,
                OP_END,
                OP_END,

                OP_LOCAL_GET, 9, OP_I32_CONST, 1, OP_I32_ADD, OP_LOCAL_SET, 9,
                OP_BR, 0,
            OP_END,
            OP_END,
        ],
    );

    // -----------------------------------------------------------------------
    // Function 2: fnv1a_bytes(ptr, len, seed) -> hash (i32)
    // Locals: 3: i, 4: end, 5: h
    // -----------------------------------------------------------------------
    const fn2 = funcBody(
        [[3, TYPE_I32]],
        [
            OP_LOCAL_GET, 0, OP_LOCAL_SET, 3,
            OP_LOCAL_GET, 0, OP_LOCAL_GET, 1, OP_I32_ADD, OP_LOCAL_SET, 4,
            OP_LOCAL_GET, 2, OP_LOCAL_SET, 5,
            OP_BLOCK, TYPE_VOID,
            OP_LOOP, TYPE_VOID,
                OP_LOCAL_GET, 3, OP_LOCAL_GET, 4, OP_I32_GE_U, OP_BR_IF, 1,
                OP_LOCAL_GET, 5,
                OP_LOCAL_GET, 3, OP_I32_LOAD8_U, 0, 0,
                OP_I32_XOR,
                OP_I32_CONST, ...sleb(0x01000193),
                OP_I32_MUL,
                OP_LOCAL_SET, 5,
                OP_LOCAL_GET, 3, OP_I32_CONST, 1, OP_I32_ADD, OP_LOCAL_SET, 3,
                OP_BR, 0,
            OP_END,
            OP_END,
            OP_LOCAL_GET, 5,
        ],
    );

    // Avoid unused constant lint warnings
    void OP_UNREACHABLE;
    void OP_I32_EQZ;
    void OP_F64_CONST;
    void OP_I32_LOAD;
    void OP_F64_GT;
    void f64Bytes;

    const bytes = [
        // WASM magic + version 1
        0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
        // Section 1: Type
        ...section(1, vec([type0, type1, type2])),
        // Section 3: Function
        ...section(3, [...uleb(3), 0, 1, 2]),
        // Section 5: Memory (min 8 pages = 512 KiB, max 64 pages = 4 MiB)
        ...section(5, [1, 0x01, ...uleb(8), ...uleb(64)]),
        // Section 7: Export
        ...section(7, vec([
            [...strBytes('memory'), 0x02, 0],
            [...strBytes('aabb_broadphase_pairs'), 0x00, 0],
            [...strBytes('interest_matrix'), 0x00, 1],
            [...strBytes('fnv1a_bytes'), 0x00, 2],
        ])),
        // Section 10: Code
        ...section(10, vec([fn0, fn1, fn2])),
    ];
    return new Uint8Array(bytes);
}

interface WasmKernelExports {
    memory: WebAssembly.Memory;
    aabb_broadphase_pairs: (
        hitPtr: number,
        hitCount: number,
        hurtPtr: number,
        hurtCount: number,
        outPtr: number,
        maxPairs: number,
    ) => number;
    interest_matrix: (
        peerPtr: number,
        peerCount: number,
        entPtr: number,
        entCount: number,
        prevPtr: number,
        outPtr: number,
        enterSq: number,
        exitSq: number,
        boundary2: number,
    ) => void;
    fnv1a_bytes: (ptr: number, len: number, seed: number) => number;
}

class WasmKernelRuntime {
    readonly exports: WasmKernelExports;
    readonly memory: WebAssembly.Memory;
    private cachedBuf: ArrayBuffer;
    f32!: Float32Array;
    f64!: Float64Array;
    u32!: Uint32Array;
    u8!: Uint8Array;

    constructor() {
        const mod = new WebAssembly.Module(buildKernelWasmBytes() as BufferSource);
        const inst = new WebAssembly.Instance(mod);
        this.exports = inst.exports as unknown as WasmKernelExports;
        this.memory = this.exports.memory;
        this.cachedBuf = this.memory.buffer;
        this.refreshViews();
    }

    private refreshViews(): void {
        const buf = this.memory.buffer;
        this.cachedBuf = buf;
        this.f32 = new Float32Array(buf);
        this.f64 = new Float64Array(buf);
        this.u32 = new Uint32Array(buf);
        this.u8 = new Uint8Array(buf);
    }

    ensureBytes(totalBytes: number): void {
        const current = this.memory.buffer.byteLength;
        if (totalBytes > current) {
            const pages = Math.ceil((totalBytes - current) / 65536);
            this.memory.grow(pages);
        }
        if (this.cachedBuf !== this.memory.buffer) {
            this.refreshViews();
        }
    }
}

let runtime: WasmKernelRuntime | null | undefined;

function getRuntime(): WasmKernelRuntime | null {
    if (runtime !== undefined) {
        return runtime;
    }
    try {
        runtime = new WasmKernelRuntime();
    } catch {
        runtime = null;
    }
    return runtime;
}

export function isWasmKernelReady(): boolean {
    return getRuntime() !== null;
}

/**
 * Reusable zero-copy WASM AABB broadphase scratch layout.
 *
 * Callers write hitbox/hurtbox AABBs directly into `hitAabbs` and `hurtAabbs`
 * (views onto WASM linear memory) and invoke `run(hitCount, hurtCount)` to get
 * overlapping `(hurtIdx, hitIdx)` pairs in `outPairs[0 .. pairCount * 2)`.
 */
export class WasmAabbBroadphase {
    private hitByteOffset = 0;
    private hurtByteOffset = 0;
    private outByteOffset = 0;
    private maxHit = 0;
    private maxHurt = 0;
    private maxPairs = 0;
    hitAabbs = new Float32Array(0);
    hurtAabbs = new Float32Array(0);
    outPairs = new Uint32Array(0);
    private readonly useWasm: boolean;

    constructor(initialHit = 256, initialHurt = 256, initialPairs = 4096) {
        this.useWasm = getRuntime() !== null;
        this.ensureCapacity(initialHit, initialHurt, initialPairs);
    }

    ensureCapacity(hitCount: number, hurtCount: number, maxPairs?: number): void {
        const targetHit = Math.max(this.maxHit, hitCount);
        const targetHurt = Math.max(this.maxHurt, hurtCount);
        const targetPairs = Math.max(
            this.maxPairs,
            maxPairs ?? Math.max(1024, Math.min(65536, targetHit * 8)),
        );
        const rt = this.useWasm ? getRuntime() : null;
        if (targetHit <= this.maxHit
            && targetHurt <= this.maxHurt
            && targetPairs <= this.maxPairs
            && (!rt || this.hitAabbs.buffer === rt.memory.buffer)) {
            return;
        }
        this.maxHit = targetHit;
        this.maxHurt = targetHurt;
        this.maxPairs = targetPairs;

        if (rt) {
            this.hitByteOffset = 0;
            this.hurtByteOffset = this.hitByteOffset + targetHit * 16;
            this.outByteOffset = this.hurtByteOffset + targetHurt * 16;
            const totalBytes = this.outByteOffset + targetPairs * 8;
            rt.ensureBytes(totalBytes);
            this.hitAabbs = new Float32Array(rt.memory.buffer, this.hitByteOffset, targetHit * 4);
            this.hurtAabbs = new Float32Array(rt.memory.buffer, this.hurtByteOffset, targetHurt * 4);
            this.outPairs = new Uint32Array(rt.memory.buffer, this.outByteOffset, targetPairs * 2);
        } else {
            this.hitAabbs = new Float32Array(targetHit * 4);
            this.hurtAabbs = new Float32Array(targetHurt * 4);
            this.outPairs = new Uint32Array(targetPairs * 2);
        }
    }

    run(hitCount: number, hurtCount: number): number {
        if (hitCount === 0 || hurtCount === 0) {
            return 0;
        }
        const rt = this.useWasm ? getRuntime() : null;
        if (rt) {
            return rt.exports.aabb_broadphase_pairs(
                this.hitByteOffset,
                hitCount,
                this.hurtByteOffset,
                hurtCount,
                this.outByteOffset,
                this.maxPairs,
            );
        }
        // JS fallback with identical semantics
        let count = 0;
        const hit = this.hitAabbs;
        const hurt = this.hurtAabbs;
        const out = this.outPairs;
        const maxPairs = this.maxPairs;
        for (let i = 0; i < hurtCount; i++) {
            const uOff = i << 2;
            const uMinX = hurt[uOff];
            const uMinY = hurt[uOff + 1];
            const uMaxX = hurt[uOff + 2];
            const uMaxY = hurt[uOff + 3];
            for (let j = 0; j < hitCount; j++) {
                const hOff = j << 2;
                if (uMaxX < hit[hOff] || uMinX > hit[hOff + 2]
                    || uMaxY < hit[hOff + 1] || uMinY > hit[hOff + 3]) {
                    continue;
                }
                if (count < maxPairs) {
                    const o = count << 1;
                    out[o] = i;
                    out[o + 1] = j;
                    count++;
                }
            }
        }
        return count;
    }
}

/**
 * Reusable zero-copy WASM wrapped-torus interest matrix kernel.
 * Computes `P peers x E entities` relevance flags with hysteresis in one call.
 */
export class WasmInterestKernel {
    private peerByteOffset = 0;
    private entByteOffset = 0;
    private prevByteOffset = 0;
    private outByteOffset = 0;
    private maxPeers = 0;
    private maxEntities = 0;
    peerCoords = new Float64Array(0);
    entCoords = new Float64Array(0);
    prevFlags = new Uint8Array(0);
    outFlags = new Uint8Array(0);
    private readonly useWasm: boolean;

    constructor(initialPeers = 16, initialEntities = 256) {
        this.useWasm = getRuntime() !== null;
        this.ensureCapacity(initialPeers, initialEntities);
    }

    ensureCapacity(peerCount: number, entityCount: number): void {
        const targetPeers = Math.max(this.maxPeers, peerCount);
        const targetEnts = Math.max(this.maxEntities, entityCount);
        const rt = this.useWasm ? getRuntime() : null;
        if (targetPeers <= this.maxPeers
            && targetEnts <= this.maxEntities
            && (!rt || this.peerCoords.buffer === rt.memory.buffer)) {
            return;
        }
        this.maxPeers = targetPeers;
        this.maxEntities = targetEnts;
        const cells = targetPeers * targetEnts;
        if (rt) {
            // Place after broadphase area (align to 8 bytes) by using a dedicated
            // offset or reusing base 0 (single-threaded JS never interleaves calls).
            this.peerByteOffset = 0;
            this.entByteOffset = this.peerByteOffset + targetPeers * 16;
            this.prevByteOffset = this.entByteOffset + targetEnts * 16;
            this.outByteOffset = this.prevByteOffset + cells;
            const totalBytes = this.outByteOffset + cells;
            rt.ensureBytes(totalBytes);
            this.peerCoords = new Float64Array(rt.memory.buffer, this.peerByteOffset, targetPeers * 2);
            this.entCoords = new Float64Array(rt.memory.buffer, this.entByteOffset, targetEnts * 2);
            this.prevFlags = new Uint8Array(rt.memory.buffer, this.prevByteOffset, cells);
            this.outFlags = new Uint8Array(rt.memory.buffer, this.outByteOffset, cells);
        } else {
            this.peerCoords = new Float64Array(targetPeers * 2);
            this.entCoords = new Float64Array(targetEnts * 2);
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
        if (peerCount === 0 || entityCount === 0) {
            return;
        }
        const enterSq = enterRadius * enterRadius;
        const exitSq = exitRadius * exitRadius;
        const boundary2 = boundary * 2;
        const rt = this.useWasm ? getRuntime() : null;
        if (rt) {
            rt.exports.interest_matrix(
                this.peerByteOffset,
                peerCount,
                this.entByteOffset,
                entityCount,
                this.prevByteOffset,
                this.outByteOffset,
                enterSq,
                exitSq,
                boundary2,
            );
            return;
        }
        let idx = 0;
        for (let p = 0; p < peerCount; p++) {
            const px = this.peerCoords[p * 2];
            const py = this.peerCoords[p * 2 + 1];
            for (let e = 0; e < entityCount; e++, idx++) {
                const threshSq = this.prevFlags[idx] ? exitSq : enterSq;
                let dx = Math.abs(px - this.entCoords[e * 2]);
                if (boundary2 - dx < dx) dx = boundary2 - dx;
                let dy = Math.abs(py - this.entCoords[e * 2 + 1]);
                if (boundary2 - dy < dy) dy = boundary2 - dy;
                this.outFlags[idx] = (dx * dx + dy * dy <= threshSq) ? 1 : 0;
            }
        }
    }
}

/**
 * Fast 32-bit FNV-1a byte hash backed by WASM linear memory when available.
 */
export function wasmFnv1aBytes(data: Uint8Array, seed = 0x811c9dc5): number {
    const rt = getRuntime();
    if (rt && data.length > 0) {
        rt.ensureBytes(data.length);
        rt.u8.set(data, 0);
        return rt.exports.fnv1a_bytes(0, data.length, seed) >>> 0;
    }
    let h = seed >>> 0;
    for (let i = 0; i < data.length; i++) {
        h ^= data[i];
        h = Math.imul(h, 0x01000193);
    }
    return h >>> 0;
}
