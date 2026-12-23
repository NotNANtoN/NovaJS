/**
 * Pure-TypeScript CPU Kernel Benchmark: Float32 vs Ternary Bitplane vs Ternary Sparse Add-Sub vs W1A1 XNOR-Popcount.
 * Measures exact NovaJS 1-vCPU server budget: 60 concurrent dogfighting ships @ 20 Hz staggered (20 evals/tick).
 */

const IN_DIM = 101;   // V7_TRUNK_IN
const OUT_DIM = 56;   // V7_RES_H
const IN_WIDE = 101;
const OUT_WIDE = 112; // 2x wider ternary layer (still smaller JSON than INT8 56!)

function mulberry32(seed: number): () => number {
    let s = seed >>> 0;
    return () => {
        s = (s + 0x6D2B79F5) >>> 0;
        let t = Math.imul(s ^ (s >>> 15), 1 | s);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function popcnt32(x: number): number {
    x = x - ((x >>> 1) & 0x55555555);
    x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
    x = (x + (x >>> 4)) & 0x0f0f0f0f;
    return Math.imul(x, 0x01010101) >>> 24;
}

function bench(name: string, bytesPacked: number, fn: () => number): void {
    // Warmup
    let sink = 0;
    for (let i = 0; i < 400; i++) sink += fn();
    const ITERS = 4000;
    const t0 = performance.now();
    for (let i = 0; i < ITERS; i++) sink += fn();
    const dtMs = performance.now() - t0;
    const msPer20 = (dtMs / ITERS) * 20; // 20 evals/tick = 60 ships @ 20 Hz staggered on 60 Hz server
    const nsPerCall = (dtMs / ITERS) * 1e6;
    console.log(
        `${name.padEnd(38)} | ${nsPerCall.toFixed(0).padStart(6)} ns/matvec | ${msPer20.toFixed(4)} ms/tick (60 ships) | ${(bytesPacked / 1024).toFixed(2).padStart(5)} KB | sink=${(sink % 10).toFixed(1)}`,
    );
}

function makeBench(inDim: number, outDim: number, sparsity: number, label: string): void {
    const rng = mulberry32(42 + outDim);
    const x = new Float32Array(inDim);
    for (let i = 0; i < inDim; i++) x[i] = (rng() - 0.5) * 2;
    const out = new Float32Array(outDim);

    // Build ternary weights {-1, 0, +1} with target zero sparsity + per-row FP32 scale
    const wTern = new Int8Array(outDim * inDim);
    const wF32 = new Float32Array(outDim * inDim);
    const scale = new Float32Array(outDim);
    for (let r = 0; r < outDim; r++) {
        scale[r] = 0.05 + rng() * 0.25;
        for (let c = 0; c < inDim; c++) {
            const p = rng();
            const v = p < sparsity ? 0 : (p < sparsity + (1 - sparsity) * 0.5 ? 1 : -1);
            wTern[r * inDim + c] = v;
            wF32[r * inDim + c] = v * scale[r]!;
        }
    }

    // 1) Dense Float32Array (current NovaJS baseline)
    const f32Bytes = outDim * inDim; // INT8 JSON raw bytes (before base64)
    bench(`${label} Float32/INT8`, f32Bytes, () => {
        for (let r = 0; r < outDim; r++) {
            let s = 0;
            const off = r * inDim;
            for (let c = 0; c < inDim; c++) s += wF32[off + c]! * x[c]!;
            out[r] = s;
        }
        return out[0]!;
    });

    // 2) Sparse CSR-like Ternary Add-Sub (Uint8Array indices, zero float multiplies!)
    const posOff = new Uint16Array(outDim + 1);
    const negOff = new Uint16Array(outDim + 1);
    const posTmp: number[] = [];
    const negTmp: number[] = [];
    for (let r = 0; r < outDim; r++) {
        posOff[r] = posTmp.length;
        negOff[r] = negTmp.length;
        for (let c = 0; c < inDim; c++) {
            const v = wTern[r * inDim + c]!;
            if (v === 1) posTmp.push(c);
            else if (v === -1) negTmp.push(c);
        }
    }
    posOff[outDim] = posTmp.length;
    negOff[outDim] = negTmp.length;
    const posIdx = new Uint8Array(posTmp);
    const negIdx = new Uint8Array(negTmp);
    const bitplaneBytes = Math.ceil((outDim * inDim) / 4) + outDim * 4; // 2-bit packed + row scale
    bench(`${label} Ternary SparseAddSub`, posIdx.byteLength + negIdx.byteLength + outDim * 4, () => {
        for (let r = 0; r < outDim; r++) {
            let s = 0;
            const p0 = posOff[r]!, p1 = posOff[r + 1]!;
            for (let k = p0; k < p1; k++) s += x[posIdx[k]!]!;
            const n0 = negOff[r]!, n1 = negOff[r + 1]!;
            for (let k = n0; k < n1; k++) s -= x[negIdx[k]!]!;
            out[r] = s * scale[r]!;
        }
        return out[0]!;
    });

    // 3) Packed 2-bit Bitplane Ternary (b1=pos, b2=neg Int32Array, pure bitwise!)
    const words = Math.ceil(inDim / 32);
    const posMask = new Int32Array(outDim * words);
    const negMask = new Int32Array(outDim * words);
    for (let r = 0; r < outDim; r++) {
        for (let c = 0; c < inDim; c++) {
            const v = wTern[r * inDim + c]!;
            const w = c >>> 5;
            const b = 1 << (c & 31);
            if (v === 1) posMask[r * words + w] |= b;
            else if (v === -1) negMask[r * words + w] |= b;
        }
    }
    bench(`${label} Ternary Bitplane`, bitplaneBytes, () => {
        for (let r = 0; r < outDim; r++) {
            let s = 0;
            const rOff = r * words;
            for (let w = 0; w < words; w++) {
                const base = w << 5;
                let pm = posMask[rOff + w]!;
                while (pm !== 0) {
                    const lsb = pm & -pm;
                    const bit = 31 - Math.clz32(lsb);
                    s += x[base + bit]!;
                    pm ^= lsb;
                }
                let nm = negMask[rOff + w]!;
                while (nm !== 0) {
                    const lsb = nm & -nm;
                    const bit = 31 - Math.clz32(lsb);
                    s -= x[base + bit]!;
                    nm ^= lsb;
                }
            }
            out[r] = s * scale[r]!;
        }
        return out[0]!;
    });

    // 4) Pure W1A1 Binary XNOR + Popcount (32 MACs per loop iter in pure JS!)
    const xPack = new Int32Array(words);
    for (let c = 0; c < inDim; c++) {
        if (x[c]! >= 0) xPack[c >>> 5] |= 1 << (c & 31);
    }
    const validMaskLast = (inDim & 31) === 0 ? -1 : (1 << (inDim & 31)) - 1;
    const w1a1Bytes = outDim * words * 4 + outDim * 4;
    bench(`${label} W1A1 XNOR+Popcnt`, w1a1Bytes, () => {
        for (let r = 0; r < outDim; r++) {
            let acc = 0;
            const rOff = r * words;
            for (let w = 0; w < words; w++) {
                const xnor = ~(posMask[rOff + w]! ^ xPack[w]!);
                const m = w === words - 1 ? validMaskLast : -1;
                acc += popcnt32(xnor & m);
            }
            out[r] = ((acc << 1) - inDim) * scale[r]!;
        }
        return out[0]!;
    });
}

console.log('--- Pure-JS Single-Layer MatVec Benchmark (60 ships @ 20 Hz staggered = 20 evals/tick) ---');
makeBench(IN_DIM, OUT_DIM, 0.40, 'v7(101->56)');
console.log('');
makeBench(IN_WIDE, OUT_WIDE, 0.40, '2x(101->112)');
