/**
 * Zero-dependency inline WebAssembly SIMD128 kernel suite for Pure-BitNet W1A1 + v14 AttnRes:
 *   - `matvec`: 1-bit `i8x16.popcnt` W1A1 matvec (128 binary MACs per v128 iter)
 *   - `f32_gemv`: `f32x4` SIMD float GEMV (4x faster GRU_hh, coreEnc, flight/router heads, AttnRes scores)
 *   - `mix_rows`: `f32x4` weighted sum over prior depth layers `h_l = sum_i alpha[i] * v_i`
 *   - `crms_norm`: `f32x4` RMSNorm / CenteredRMSNorm in-place inside WASM memory
 *   - `pack_signs`: `f32x4.ge` + `i32x4.bitmask` sign packing directly inside WASM memory
 *
 * Compiles a ~950-byte WASM binary once at startup (<0.3ms) with automatic fallback to
 * pure-JS on runtimes without WASM SIMD128. Zero native files or external dependencies.
 */

function lebU(n: number): number[] {
    const out: number[] = [];
    do {
        let b = n & 0x7f;
        n >>>= 7;
        if (n !== 0) b |= 0x80;
        out.push(b);
    } while (n !== 0);
    return out;
}

function f32Bytes(v: number): number[] {
    const buf = new ArrayBuffer(4);
    new DataView(buf).setFloat32(0, v, true);
    return Array.from(new Uint8Array(buf));
}

function simd(op: number): number[] {
    return [0xfd, ...lebU(op)];
}

function sec(id: number, body: number[]): number[] {
    return [id, ...lebU(body.length), ...body];
}

function expEntry(name: string, kind: number, idx: number): number[] {
    const chars = Array.from(name, (ch) => ch.charCodeAt(0));
    return [chars.length, ...chars, kind, ...lebU(idx)];
}

type WasmMatvecFn = (
    wOff: number,
    xOff: number,
    maskOff: number,
    alphaOff: number,
    biasOff: number,
    outOff: number,
    rows: number,
    cols: number,
    chunks16: number,
    addToOut: number,
) => void;

type WasmF32GemvFn = (
    wOff: number,
    xOff: number,
    biasOff: number,
    outOff: number,
    rows: number,
    cols: number,
    addToOut: number,
) => void;

type WasmMixRowsFn = (
    vBaseOff: number,
    alphaOff: number,
    outOff: number,
    nSrc: number,
    cols: number,
) => void;

type WasmCrmsNormFn = (
    bufOff: number,
    len: number,
    center: number,
) => void;

type WasmPackSignsFn = (
    srcOff: number,
    dstOff: number,
    len: number,
    totalWords: number,
) => void;

type WasmSiluInPlaceFn = (
    bufOff: number,
    len: number,
) => void;

type WasmSoftcapInPlaceFn = (
    bufOff: number,
    len: number,
    invCap: number,
) => void;

function buildW1A1SimdWasmBytes(initialPages: number): Uint8Array {
    // ── Function 0: matvec (10 x i32) ───────────────────────────────────────
    //  0:wOff, 1:xOff, 2:maskOff, 3:alphaOff, 4:biasOff, 5:outOff, 6:rows, 7:cols, 8:chunks16, 9:addToOut
    //  10:r, 11:c, 12:rByte, 13:acc, 14:lastC (i32) | 15:sum16, 16:maskV, 17:sum32 (v128) | 18:val (f32)
    const matvecBody: number[] = [
        3,
        5, 0x7f,
        3, 0x7b,
        1, 0x7d,
        0x20, 2, ...simd(0x00), 2, 0, 0x21, 16,
        0x20, 8, 0x41, 1, 0x6b, 0x21, 14,
        0x41, 0, 0x21, 10,
        0x02, 0x40,
        0x03, 0x40,
        0x20, 10, 0x20, 6, 0x4e, 0x0d, 1,
        ...simd(0x0c), 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x21, 15,
        0x20, 0, 0x20, 10, 0x20, 8, 0x6c, 0x41, 4, 0x74, 0x6a, 0x21, 12,
        0x41, 0, 0x21, 11,
        0x02, 0x40,
        0x03, 0x40,
        0x20, 11, 0x20, 14, 0x4e, 0x0d, 1,
        0x20, 12, 0x20, 11, 0x41, 4, 0x74, 0x6a, ...simd(0x00), 2, 0,
        0x20, 1, 0x20, 11, 0x41, 4, 0x74, 0x6a, ...simd(0x00), 2, 0,
        ...simd(0x51), // v128.xor
        ...simd(0x4d), // v128.not
        ...simd(0x62), // i8x16.popcnt
        ...simd(0x7c), // i16x8.extadd_pairwise_i8x16_u
        0x20, 15,
        ...simd(0x8e), // i16x8.add
        0x21, 15,
        0x20, 11, 0x41, 1, 0x6a, 0x21, 11,
        0x0c, 0,
        0x0b,
        0x0b,
        0x20, 12, 0x20, 14, 0x41, 4, 0x74, 0x6a, ...simd(0x00), 2, 0,
        0x20, 1, 0x20, 14, 0x41, 4, 0x74, 0x6a, ...simd(0x00), 2, 0,
        ...simd(0x51),
        ...simd(0x4d),
        0x20, 16,
        ...simd(0x4e),
        ...simd(0x62),
        ...simd(0x7c),
        0x20, 15,
        ...simd(0x8e),
        ...simd(0x7e),
        0x21, 17,
        0x20, 17, ...simd(0x1b), 0,
        0x20, 17, ...simd(0x1b), 1, 0x6a,
        0x20, 17, ...simd(0x1b), 2, 0x6a,
        0x20, 17, ...simd(0x1b), 3, 0x6a,
        0x21, 13,
        0x20, 13, 0x41, 1, 0x74, 0x20, 7, 0x6b, 0xb2,
        0x20, 3, 0x20, 10, 0x41, 2, 0x74, 0x6a, 0x2a, 2, 0,
        0x94,
        0x21, 18,
        0x20, 4, 0x41, 0, 0x4e,
        0x04, 0x40,
        0x20, 18,
        0x20, 4, 0x20, 10, 0x41, 2, 0x74, 0x6a, 0x2a, 2, 0,
        0x92,
        0x21, 18,
        0x0b,
        0x20, 5, 0x20, 10, 0x41, 2, 0x74, 0x6a,
        0x20, 9,
        0x04, 0x7d,
        0x20, 5, 0x20, 10, 0x41, 2, 0x74, 0x6a, 0x2a, 2, 0,
        0x20, 18,
        0x92,
        0x05,
        0x20, 18,
        0x0b,
        0x38, 2, 0,
        0x20, 10, 0x41, 1, 0x6a, 0x21, 10,
        0x0c, 0,
        0x0b,
        0x0b,
        0x0b,
    ];

    // ── Function 1: f32_gemv (7 x i32) ──────────────────────────────────────
    //  0:wOff, 1:xOff, 2:biasOff, 3:outOff, 4:rows, 5:cols, 6:addToOut
    //  7:r, 8:c, 9:cols4, 10:rByte, 11:outAddr (i32) | 12:accV (v128) | 13:sum (f32)
    const f32GemvBody: number[] = [
        3,
        5, 0x7f,
        1, 0x7b,
        1, 0x7d,
        // cols4 = (cols >>> 2) << 2
        0x20, 5, 0x41, 2, 0x76, 0x41, 2, 0x74, 0x21, 9,
        // r = 0
        0x41, 0, 0x21, 7,
        0x02, 0x40,
        0x03, 0x40,
        0x20, 7, 0x20, 4, 0x4e, 0x0d, 1,
        // accV = 0
        ...simd(0x0c), 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x21, 12,
        // rByte = wOff + ((r * cols) << 2)
        0x20, 0, 0x20, 7, 0x20, 5, 0x6c, 0x41, 2, 0x74, 0x6a, 0x21, 10,
        // c = 0
        0x41, 0, 0x21, 8,
        0x02, 0x40,
        0x03, 0x40,
        0x20, 8, 0x20, 9, 0x4e, 0x0d, 1,
        // accV = f32x4.add(accV, f32x4.mul(v128.load(rByte + (c<<2)), v128.load(xOff + (c<<2))))
        0x20, 12,
        0x20, 10, 0x20, 8, 0x41, 2, 0x74, 0x6a, ...simd(0x00), 2, 0,
        0x20, 1, 0x20, 8, 0x41, 2, 0x74, 0x6a, ...simd(0x00), 2, 0,
        ...simd(0xe6), // f32x4.mul
        ...simd(0xe4), // f32x4.add
        0x21, 12,
        0x20, 8, 0x41, 4, 0x6a, 0x21, 8,
        0x0c, 0,
        0x0b,
        0x0b,
        // sum = accV[0] + accV[1] + accV[2] + accV[3]
        0x20, 12, ...simd(0x1f), 0,
        0x20, 12, ...simd(0x1f), 1, 0x92,
        0x20, 12, ...simd(0x1f), 2, 0x92,
        0x20, 12, ...simd(0x1f), 3, 0x92,
        0x21, 13,
        // scalar tail: while c < cols
        0x02, 0x40,
        0x03, 0x40,
        0x20, 8, 0x20, 5, 0x4e, 0x0d, 1,
        0x20, 13,
        0x20, 10, 0x20, 8, 0x41, 2, 0x74, 0x6a, 0x2a, 2, 0,
        0x20, 1, 0x20, 8, 0x41, 2, 0x74, 0x6a, 0x2a, 2, 0,
        0x94, 0x92, 0x21, 13,
        0x20, 8, 0x41, 1, 0x6a, 0x21, 8,
        0x0c, 0,
        0x0b,
        0x0b,
        // if biasOff >= 0: sum += bias[r]
        0x20, 2, 0x41, 0, 0x4e,
        0x04, 0x40,
        0x20, 13,
        0x20, 2, 0x20, 7, 0x41, 2, 0x74, 0x6a, 0x2a, 2, 0,
        0x92, 0x21, 13,
        0x0b,
        // outAddr = outOff + (r << 2)
        0x20, 3, 0x20, 7, 0x41, 2, 0x74, 0x6a, 0x22, 11,
        0x20, 6,
        0x04, 0x7d,
        0x20, 11, 0x2a, 2, 0, 0x20, 13, 0x92,
        0x05,
        0x20, 13,
        0x0b,
        0x38, 2, 0,
        // r++
        0x20, 7, 0x41, 1, 0x6a, 0x21, 7,
        0x0c, 0,
        0x0b,
        0x0b,
        0x0b,
    ];

    // ── Function 2: mix_rows (5 x i32) ──────────────────────────────────────
    //  0:vBaseOff, 1:alphaOff, 2:outOff, 3:nSrc, 4:cols
    //  5:i, 6:c, 7:cols4, 8:rowOff, 9:cByte (i32) | 10:aV (v128) | 11:aS (f32)
    const mixRowsBody: number[] = [
        3,
        5, 0x7f,
        1, 0x7b,
        1, 0x7d,
        // if nSrc <= 0 return
        0x20, 3, 0x41, 0, 0x4c,
        0x04, 0x40, 0x0f, 0x0b,
        // cols4 = (cols >>> 2) << 2
        0x20, 4, 0x41, 2, 0x76, 0x41, 2, 0x74, 0x21, 7,
        // Row 0: out = alpha[0] * V[0]
        0x20, 1, 0x2a, 2, 0, 0x22, 11, ...simd(0x13), 0x21, 10,
        0x41, 0, 0x21, 6,
        0x02, 0x40,
        0x03, 0x40,
        0x20, 6, 0x20, 7, 0x4e, 0x0d, 1,
        0x20, 6, 0x41, 2, 0x74, 0x21, 9,
        0x20, 2, 0x20, 9, 0x6a,
        0x20, 0, 0x20, 9, 0x6a, ...simd(0x00), 2, 0,
        0x20, 10, ...simd(0xe6),
        ...simd(0x0b), 2, 0,
        0x20, 6, 0x41, 4, 0x6a, 0x21, 6,
        0x0c, 0,
        0x0b,
        0x0b,
        // Row 0 scalar tail
        0x02, 0x40,
        0x03, 0x40,
        0x20, 6, 0x20, 4, 0x4e, 0x0d, 1,
        0x20, 6, 0x41, 2, 0x74, 0x21, 9,
        0x20, 2, 0x20, 9, 0x6a,
        0x20, 0, 0x20, 9, 0x6a, 0x2a, 2, 0,
        0x20, 11, 0x94,
        0x38, 2, 0,
        0x20, 6, 0x41, 1, 0x6a, 0x21, 6,
        0x0c, 0,
        0x0b,
        0x0b,
        // Rows i = 1..nSrc-1: out += alpha[i] * V[i]
        0x41, 1, 0x21, 5,
        0x02, 0x40,
        0x03, 0x40,
        0x20, 5, 0x20, 3, 0x4e, 0x0d, 1,
        0x20, 1, 0x20, 5, 0x41, 2, 0x74, 0x6a, 0x2a, 2, 0, 0x22, 11, ...simd(0x13), 0x21, 10,
        0x20, 0, 0x20, 5, 0x20, 4, 0x6c, 0x41, 2, 0x74, 0x6a, 0x21, 8,
        0x41, 0, 0x21, 6,
        0x02, 0x40,
        0x03, 0x40,
        0x20, 6, 0x20, 7, 0x4e, 0x0d, 1,
        0x20, 6, 0x41, 2, 0x74, 0x21, 9,
        0x20, 2, 0x20, 9, 0x6a,
        0x20, 2, 0x20, 9, 0x6a, ...simd(0x00), 2, 0,
        0x20, 8, 0x20, 9, 0x6a, ...simd(0x00), 2, 0,
        0x20, 10, ...simd(0xe6),
        ...simd(0xe4),
        ...simd(0x0b), 2, 0,
        0x20, 6, 0x41, 4, 0x6a, 0x21, 6,
        0x0c, 0,
        0x0b,
        0x0b,
        // Row i scalar tail
        0x02, 0x40,
        0x03, 0x40,
        0x20, 6, 0x20, 4, 0x4e, 0x0d, 1,
        0x20, 6, 0x41, 2, 0x74, 0x21, 9,
        0x20, 2, 0x20, 9, 0x6a,
        0x20, 2, 0x20, 9, 0x6a, 0x2a, 2, 0,
        0x20, 8, 0x20, 9, 0x6a, 0x2a, 2, 0,
        0x20, 11, 0x94, 0x92,
        0x38, 2, 0,
        0x20, 6, 0x41, 1, 0x6a, 0x21, 6,
        0x0c, 0,
        0x0b,
        0x0b,
        0x20, 5, 0x41, 1, 0x6a, 0x21, 5,
        0x0c, 0,
        0x0b,
        0x0b,
        0x0b,
    ];

    // ── Function 3: crms_norm (3 x i32) ─────────────────────────────────────
    //  0:bufOff, 1:len, 2:center
    //  3:c, 4:len4, 5:addr (i32) | 6:accV, 7:sV, 8:tmpV (v128) | 9:mean, 10:sq, 11:invRms, 12:d (f32)
    const crmsNormBody: number[] = [
        3,
        3, 0x7f,
        3, 0x7b,
        4, 0x7d,
        // len4 = (len >>> 2) << 2
        0x20, 1, 0x41, 2, 0x76, 0x41, 2, 0x74, 0x21, 4,
        // if center != 0: subtract mean & accumulate sq; else accumulate sq directly
        0x20, 2,
        0x04, 0x40,
        // mean pass
        ...simd(0x0c), 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x21, 6,
        0x41, 0, 0x21, 3,
        0x02, 0x40,
        0x03, 0x40,
        0x20, 3, 0x20, 4, 0x4e, 0x0d, 1,
        0x20, 6,
        0x20, 0, 0x20, 3, 0x41, 2, 0x74, 0x6a, ...simd(0x00), 2, 0,
        ...simd(0xe4), 0x21, 6,
        0x20, 3, 0x41, 4, 0x6a, 0x21, 3,
        0x0c, 0,
        0x0b,
        0x0b,
        0x20, 6, ...simd(0x1f), 0,
        0x20, 6, ...simd(0x1f), 1, 0x92,
        0x20, 6, ...simd(0x1f), 2, 0x92,
        0x20, 6, ...simd(0x1f), 3, 0x92,
        0x21, 9,
        0x02, 0x40,
        0x03, 0x40,
        0x20, 3, 0x20, 1, 0x4e, 0x0d, 1,
        0x20, 9, 0x20, 0, 0x20, 3, 0x41, 2, 0x74, 0x6a, 0x2a, 2, 0, 0x92, 0x21, 9,
        0x20, 3, 0x41, 1, 0x6a, 0x21, 3,
        0x0c, 0,
        0x0b,
        0x0b,
        // mean /= f32(len); sV = splat(mean)
        0x20, 9, 0x20, 1, 0xb2, 0x95, 0x22, 9, ...simd(0x13), 0x21, 7,
        // center & sq pass
        ...simd(0x0c), 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x21, 6,
        0x41, 0, 0x21, 3,
        0x02, 0x40,
        0x03, 0x40,
        0x20, 3, 0x20, 4, 0x4e, 0x0d, 1,
        0x20, 0, 0x20, 3, 0x41, 2, 0x74, 0x6a, 0x22, 5,
        0x20, 5, ...simd(0x00), 2, 0, 0x20, 7, ...simd(0xe5), 0x22, 8,
        ...simd(0x0b), 2, 0,
        0x20, 6, 0x20, 8, 0x20, 8, ...simd(0xe6), ...simd(0xe4), 0x21, 6,
        0x20, 3, 0x41, 4, 0x6a, 0x21, 3,
        0x0c, 0,
        0x0b,
        0x0b,
        0x20, 6, ...simd(0x1f), 0,
        0x20, 6, ...simd(0x1f), 1, 0x92,
        0x20, 6, ...simd(0x1f), 2, 0x92,
        0x20, 6, ...simd(0x1f), 3, 0x92,
        0x21, 10,
        0x02, 0x40,
        0x03, 0x40,
        0x20, 3, 0x20, 1, 0x4e, 0x0d, 1,
        0x20, 0, 0x20, 3, 0x41, 2, 0x74, 0x6a, 0x22, 5,
        0x20, 5, 0x2a, 2, 0, 0x20, 9, 0x93, 0x22, 12,
        0x38, 2, 0,
        0x20, 10, 0x20, 12, 0x20, 12, 0x94, 0x92, 0x21, 10,
        0x20, 3, 0x41, 1, 0x6a, 0x21, 3,
        0x0c, 0,
        0x0b,
        0x0b,
        0x05,
        // uncentered sq pass
        ...simd(0x0c), 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x21, 6,
        0x41, 0, 0x21, 3,
        0x02, 0x40,
        0x03, 0x40,
        0x20, 3, 0x20, 4, 0x4e, 0x0d, 1,
        0x20, 0, 0x20, 3, 0x41, 2, 0x74, 0x6a, ...simd(0x00), 2, 0, 0x22, 8,
        0x20, 8, ...simd(0xe6), 0x20, 6, ...simd(0xe4), 0x21, 6,
        0x20, 3, 0x41, 4, 0x6a, 0x21, 3,
        0x0c, 0,
        0x0b,
        0x0b,
        0x20, 6, ...simd(0x1f), 0,
        0x20, 6, ...simd(0x1f), 1, 0x92,
        0x20, 6, ...simd(0x1f), 2, 0x92,
        0x20, 6, ...simd(0x1f), 3, 0x92,
        0x21, 10,
        0x02, 0x40,
        0x03, 0x40,
        0x20, 3, 0x20, 1, 0x4e, 0x0d, 1,
        0x20, 0, 0x20, 3, 0x41, 2, 0x74, 0x6a, 0x2a, 2, 0, 0x22, 12,
        0x20, 12, 0x94, 0x20, 10, 0x92, 0x21, 10,
        0x20, 3, 0x41, 1, 0x6a, 0x21, 3,
        0x0c, 0,
        0x0b,
        0x0b,
        0x0b,
        // invRms = 1.0 / sqrt(sq / f32(len) + 1e-5)
        0x43, ...f32Bytes(1.0),
        0x20, 10, 0x20, 1, 0xb2, 0x95,
        0x43, ...f32Bytes(1e-5),
        0x92, 0x91, 0x95,
        0x22, 11, ...simd(0x13), 0x21, 7,
        // scale pass
        0x41, 0, 0x21, 3,
        0x02, 0x40,
        0x03, 0x40,
        0x20, 3, 0x20, 4, 0x4e, 0x0d, 1,
        0x20, 0, 0x20, 3, 0x41, 2, 0x74, 0x6a, 0x22, 5,
        0x20, 5, ...simd(0x00), 2, 0, 0x20, 7, ...simd(0xe6),
        ...simd(0x0b), 2, 0,
        0x20, 3, 0x41, 4, 0x6a, 0x21, 3,
        0x0c, 0,
        0x0b,
        0x0b,
        0x02, 0x40,
        0x03, 0x40,
        0x20, 3, 0x20, 1, 0x4e, 0x0d, 1,
        0x20, 0, 0x20, 3, 0x41, 2, 0x74, 0x6a, 0x22, 5,
        0x20, 5, 0x2a, 2, 0, 0x20, 11, 0x94,
        0x38, 2, 0,
        0x20, 3, 0x41, 1, 0x6a, 0x21, 3,
        0x0c, 0,
        0x0b,
        0x0b,
        0x0b,
    ];

    // ── Function 4: pack_signs (4 x i32) ────────────────────────────────────
    //  0:srcOff, 1:dstOff, 2:len, 3:totalWords
    //  4:w, 5:base, 6:mask, 7:sub, 8:fullWords, 9:rem (i32) | 10:zeroV (v128)
    const packSignsBody: number[] = [
        2,
        6, 0x7f,
        1, 0x7b,
        ...simd(0x0c), 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x21, 10,
        // fullWords = len >>> 5
        0x20, 2, 0x41, 5, 0x76, 0x21, 8,
        // w = 0; while w < fullWords
        0x41, 0, 0x21, 4,
        0x02, 0x40,
        0x03, 0x40,
        0x20, 4, 0x20, 8, 0x4e, 0x0d, 1,
        // base = srcOff + (w << 7)
        0x20, 0, 0x20, 4, 0x41, 7, 0x74, 0x6a, 0x21, 5,
        0x41, 0, 0x21, 6,
        0x41, 0, 0x21, 7,
        0x02, 0x40,
        0x03, 0x40,
        0x20, 7, 0x41, 8, 0x4e, 0x0d, 1,
        // mask |= (i32x4.bitmask(f32x4.ge(v128.load(base + (sub<<4)), zeroV)) << (sub<<2))
        0x20, 6,
        0x20, 5, 0x20, 7, 0x41, 4, 0x74, 0x6a, ...simd(0x00), 2, 0,
        0x20, 10,
        ...simd(0x46), // f32x4.ge
        ...simd(0xa4), // i32x4.bitmask
        0x20, 7, 0x41, 2, 0x74, 0x74, // shl (sub << 2)
        0x72, // i32.or
        0x21, 6,
        0x20, 7, 0x41, 1, 0x6a, 0x21, 7,
        0x0c, 0,
        0x0b,
        0x0b,
        0x20, 1, 0x20, 4, 0x41, 2, 0x74, 0x6a, 0x20, 6, 0x36, 2, 0,
        0x20, 4, 0x41, 1, 0x6a, 0x21, 4,
        0x0c, 0,
        0x0b,
        0x0b,
        // rem = len & 31
        0x20, 2, 0x41, 31, 0x71, 0x22, 9,
        0x04, 0x40,
        0x20, 0, 0x20, 4, 0x41, 7, 0x74, 0x6a, 0x21, 5,
        0x41, 0, 0x21, 6,
        0x41, 0, 0x21, 7,
        0x02, 0x40,
        0x03, 0x40,
        0x20, 7, 0x20, 9, 0x4e, 0x0d, 1,
        0x20, 5, 0x20, 7, 0x41, 2, 0x74, 0x6a, 0x2a, 2, 0,
        0x43, 0, 0, 0, 0,
        0x60, // f32.ge
        0x04, 0x40,
        0x20, 6, 0x41, 1, 0x20, 7, 0x74, 0x72, 0x21, 6,
        0x0b,
        0x20, 7, 0x41, 1, 0x6a, 0x21, 7,
        0x0c, 0,
        0x0b,
        0x0b,
        0x20, 1, 0x20, 4, 0x41, 2, 0x74, 0x6a, 0x20, 6, 0x36, 2, 0,
        0x20, 4, 0x41, 1, 0x6a, 0x21, 4,
        0x0b,
        // zero pad remaining words up to totalWords
        0x02, 0x40,
        0x03, 0x40,
        0x20, 4, 0x20, 3, 0x4e, 0x0d, 1,
        0x20, 1, 0x20, 4, 0x41, 2, 0x74, 0x6a, 0x41, 0, 0x36, 2, 0,
        0x20, 4, 0x41, 1, 0x6a, 0x21, 4,
        0x0c, 0,
        0x0b,
        0x0b,
        0x0b,
    ];

    // ── Function 5: silu_inplace (2 x i32) ──────────────────────────────────
    //  f32x4 SIMD exact-to-6e-6 SiLU: x / (1 + exp(-x)) via IEEE-754 exp2 + degree-4 Horner
    //  0:bufOff, 1:len
    //  2:c, 3:len4, 4:addr (i32) | 5:xV, 6:yV, 7:nV, 8:fV, 9:pV, 10:cOne, 11:cLog2E, 12:cMin40, 13:cMax40, 14:c127 (v128)
    const siluBody: number[] = [
        2,
        3, 0x7f,
        10, 0x7b,
        // len4 = (len >>> 2) << 2
        0x20, 1, 0x41, 2, 0x76, 0x41, 2, 0x74, 0x21, 3,
        // Pre-splat constants
        0x43, ...f32Bytes(1.0), ...simd(0x13), 0x21, 10,
        0x43, ...f32Bytes(1.4426950408889634), ...simd(0x13), 0x21, 11,
        0x43, ...f32Bytes(-40.0), ...simd(0x13), 0x21, 12,
        0x43, ...f32Bytes(40.0), ...simd(0x13), 0x21, 13,
        0x41, 0xff, 0x00, ...simd(0x11), 0x21, 14, // i32.const 127 (signed LEB128!)
        // c = 0; while c < len4
        0x41, 0, 0x21, 2,
        0x02, 0x40,
        0x03, 0x40,
        0x20, 2, 0x20, 3, 0x4e, 0x0d, 1,
        // addr = bufOff + (c << 2); xV = v128.load(addr)
        0x20, 0, 0x20, 2, 0x41, 2, 0x74, 0x6a, 0x22, 4,
        ...simd(0x00), 2, 0, 0x21, 5,
        // yV = clamp(-xV, -40, 40) * log2(e)
        0x20, 5, ...simd(0xe1), 0x20, 12, ...simd(0xe9), 0x20, 13, ...simd(0xe8), 0x20, 11, ...simd(0xe6), 0x21, 6,
        // nV = f32x4.nearest(yV); fV = yV - nV
        0x20, 6, ...simd(0x6a), 0x21, 7,
        0x20, 6, 0x20, 7, ...simd(0xe5), 0x21, 8,
        // Horner pV = (((c4*f + c3)*f + c2)*f + c1)*f + 1.0
        0x43, ...f32Bytes(0.0096181291), ...simd(0x13), 0x20, 8, ...simd(0xe6),
        0x43, ...f32Bytes(0.0555041086), ...simd(0x13), ...simd(0xe4), 0x20, 8, ...simd(0xe6),
        0x43, ...f32Bytes(0.2402265069), ...simd(0x13), ...simd(0xe4), 0x20, 8, ...simd(0xe6),
        0x43, ...f32Bytes(0.6931471806), ...simd(0x13), ...simd(0xe4), 0x20, 8, ...simd(0xe6),
        0x20, 10, ...simd(0xe4), 0x21, 9,
        // pow2k = i32x4.shl(i32x4.add(i32x4.trunc_sat_f32x4_s(nV), c127), 23)
        // store(addr, f32x4.div(xV, f32x4.add(cOne, f32x4.mul(pow2k, pV))))
        0x20, 4,
        0x20, 5,
        0x20, 10,
        0x20, 7, ...simd(0xf8), 0x20, 14, ...simd(0xae), 0x41, 23, ...simd(0xab),
        0x20, 9, ...simd(0xe6),
        ...simd(0xe4),
        ...simd(0xe7),
        ...simd(0x0b), 2, 0,
        0x20, 2, 0x41, 4, 0x6a, 0x21, 2,
        0x0c, 0,
        0x0b,
        0x0b,
        0x0b,
    ];

    // ── Function 6: softcap_inplace (i32 bufOff, i32 len, f32 invCap) ───────
    //  Algebraic smooth channel soft-cap: y = y / (1 + |y| * invCap)
    //  0:bufOff, 1:len, 2:invCap (f32)
    //  3:c, 4:len4, 5:addr (i32) | 6:xV, 7:oneV, 8:invCapV (v128) | 9:xS (f32)
    const softcapBody: number[] = [
        3,
        3, 0x7f,
        3, 0x7b,
        1, 0x7d,
        // len4 = (len >>> 2) << 2
        0x20, 1, 0x41, 2, 0x76, 0x41, 2, 0x74, 0x21, 4,
        // oneV = splat(1.0); invCapV = splat(invCap)
        0x43, ...f32Bytes(1.0), ...simd(0x13), 0x21, 7,
        0x20, 2, ...simd(0x13), 0x21, 8,
        // c = 0; while c < len4
        0x41, 0, 0x21, 3,
        0x02, 0x40,
        0x03, 0x40,
        0x20, 3, 0x20, 4, 0x4e, 0x0d, 1,
        // addr = bufOff + (c << 2); xV = v128.load(addr)
        0x20, 0, 0x20, 3, 0x41, 2, 0x74, 0x6a, 0x22, 5,
        ...simd(0x00), 2, 0, 0x21, 6,
        // store(addr, xV / (oneV + abs(xV) * invCapV))
        0x20, 5,
        0x20, 6,
        0x20, 7,
        0x20, 6, ...simd(0xe0), // f32x4.abs
        0x20, 8, ...simd(0xe6), // f32x4.mul
        ...simd(0xe4), // f32x4.add
        ...simd(0xe7), // f32x4.div
        ...simd(0x0b), 2, 0,
        0x20, 3, 0x41, 4, 0x6a, 0x21, 3,
        0x0c, 0,
        0x0b,
        0x0b,
        // scalar tail: while c < len
        0x02, 0x40,
        0x03, 0x40,
        0x20, 3, 0x20, 1, 0x4e, 0x0d, 1,
        0x20, 0, 0x20, 3, 0x41, 2, 0x74, 0x6a, 0x22, 5,
        0x2a, 2, 0, 0x21, 9,
        0x20, 5,
        0x20, 9,
        0x43, ...f32Bytes(1.0),
        0x20, 9, 0x8b, // f32.abs
        0x20, 2, 0x94, // f32.mul
        0x92, // f32.add
        0x95, // f32.div
        0x38, 2, 0,
        0x20, 3, 0x41, 1, 0x6a, 0x21, 3,
        0x0c, 0,
        0x0b,
        0x0b,
        0x0b,
    ];

    return new Uint8Array([
        0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
        ...sec(1, [
            7,
            0x60, 10, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0,
            0x60, 7, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0,
            0x60, 5, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0,
            0x60, 3, 0x7f, 0x7f, 0x7f, 0,
            0x60, 4, 0x7f, 0x7f, 0x7f, 0x7f, 0,
            0x60, 2, 0x7f, 0x7f, 0,
            0x60, 3, 0x7f, 0x7f, 0x7d, 0,
        ]),
        ...sec(3, [7, 0, 1, 2, 3, 4, 5, 6]),
        ...sec(5, [1, 0x00, ...lebU(initialPages)]),
        ...sec(7, [
            8,
            ...expEntry('memory', 2, 0),
            ...expEntry('matvec', 0, 0),
            ...expEntry('f32_gemv', 0, 1),
            ...expEntry('mix_rows', 0, 2),
            ...expEntry('crms_norm', 0, 3),
            ...expEntry('pack_signs', 0, 4),
            ...expEntry('silu_inplace', 0, 5),
            ...expEntry('softcap_inplace', 0, 6),
        ]),
        ...sec(10, [
            7,
            ...lebU(matvecBody.length), ...matvecBody,
            ...lebU(f32GemvBody.length), ...f32GemvBody,
            ...lebU(mixRowsBody.length), ...mixRowsBody,
            ...lebU(crmsNormBody.length), ...crmsNormBody,
            ...lebU(packSignsBody.length), ...packSignsBody,
            ...lebU(siluBody.length), ...siluBody,
            ...lebU(softcapBody.length), ...softcapBody,
        ]),
    ]);
}

export interface W1A1SimdLayerHandle {
    readonly rows: number;
    readonly cols: number;
    readonly chunks16: number;
    readonly wOff: number;
    readonly maskOff: number;
    readonly alphaOff: number;
    readonly biasOff: number;
}

export interface F32SimdLayerHandle {
    readonly rows: number;
    readonly cols: number;
    readonly wOff: number;
    readonly biasOff: number;
}

export interface F32SimdScratchSlot {
    readonly off: number;
    readonly view: Float32Array;
}

/**
 * Per-model WASM SIMD128 arena holding bit-packed 1-bit weights, Q16-decoded f32 weights,
 * row scales, biases, and zero-copy scratch input/output/residual slots in a single
 * contiguous WebAssembly.Memory.
 */
export class W1A1SimdArena {
    private readonly memory: WebAssembly.Memory;
    private readonly matvecFn: WasmMatvecFn;
    private readonly f32GemvFn: WasmF32GemvFn;
    private readonly mixRowsFn: WasmMixRowsFn;
    private readonly crmsNormFn: WasmCrmsNormFn;
    private readonly packSignsFn: WasmPackSignsFn;
    private readonly siluFn: WasmSiluInPlaceFn;
    private readonly softcapFn: WasmSoftcapInPlaceFn;
    private cursor = 0;
    readonly xOff: number;
    readonly outOff: number;
    readonly f32InOff: number;
    readonly f32OutOff: number;
    readonly alphaScratchOff: number;
    readonly xView: Int32Array;
    readonly outView: Float32Array;
    readonly f32InView: Float32Array;
    readonly f32OutView: Float32Array;
    readonly alphaScratchView: Float32Array;

    private constructor(
        memory: WebAssembly.Memory,
        matvecFn: WasmMatvecFn,
        f32GemvFn: WasmF32GemvFn,
        mixRowsFn: WasmMixRowsFn,
        crmsNormFn: WasmCrmsNormFn,
        packSignsFn: WasmPackSignsFn,
        siluFn: WasmSiluInPlaceFn,
        softcapFn: WasmSoftcapInPlaceFn,
    ) {
        this.memory = memory;
        this.matvecFn = matvecFn;
        this.f32GemvFn = f32GemvFn;
        this.mixRowsFn = mixRowsFn;
        this.crmsNormFn = crmsNormFn;
        this.packSignsFn = packSignsFn;
        this.siluFn = siluFn;
        this.softcapFn = softcapFn;
        // Reserve first 16 KB for scratch buffers (supports resH up to 1024):
        //   0..511:       packed bit input (up to 4096 bits)
        //   512..4607:    matvec float output (1024 f32)
        //   4608..8703:   f32_gemv float input (1024 f32)
        //   8704..12799:  f32_gemv float output (1024 f32)
        //   12800..12863: alpha weights scratch (16 f32)
        this.xOff = 0;
        this.outOff = 512;
        this.f32InOff = 4608;
        this.f32OutOff = 8704;
        this.alphaScratchOff = 12800;
        this.cursor = 16384;
        this.xView = new Int32Array(memory.buffer, this.xOff, 128);
        this.outView = new Float32Array(memory.buffer, this.outOff, 1024);
        this.f32InView = new Float32Array(memory.buffer, this.f32InOff, 1024);
        this.f32OutView = new Float32Array(memory.buffer, this.f32OutOff, 1024);
        this.alphaScratchView = new Float32Array(memory.buffer, this.alphaScratchOff, 16);
    }

    static create(totalBytesNeeded = 512 * 1024): W1A1SimdArena | undefined {
        try {
            const pages = Math.max(8, Math.ceil((totalBytesNeeded + 24576) / 65536));
            const bytes = buildW1A1SimdWasmBytes(pages);
            const mod = new WebAssembly.Module(bytes as BufferSource);
            const inst = new WebAssembly.Instance(mod);
            const mem = inst.exports.memory as WebAssembly.Memory;
            return new W1A1SimdArena(
                mem,
                inst.exports.matvec as WasmMatvecFn,
                inst.exports.f32_gemv as WasmF32GemvFn,
                inst.exports.mix_rows as WasmMixRowsFn,
                inst.exports.crms_norm as WasmCrmsNormFn,
                inst.exports.pack_signs as WasmPackSignsFn,
                inst.exports.silu_inplace as WasmSiluInPlaceFn,
                inst.exports.softcap_inplace as WasmSoftcapInPlaceFn,
            );
        } catch {
            return undefined;
        }
    }

    private allocAligned(byteLength: number): number {
        const off = (this.cursor + 15) & ~15;
        this.cursor = off + byteLength;
        if (this.cursor > this.memory.buffer.byteLength) {
            throw new RangeError(`W1A1SimdArena overflow (${this.cursor} > ${this.memory.buffer.byteLength})`);
        }
        return off;
    }

    allocF32Scratch(len: number): F32SimdScratchSlot {
        const off = this.allocAligned(len * 4);
        return { off, view: new Float32Array(this.memory.buffer, off, len) };
    }

    registerF32Vector(src: Float32Array): number {
        const off = this.allocAligned(src.length * 4);
        new Float32Array(this.memory.buffer, off, src.length).set(src);
        return off;
    }

    registerF32Layer(
        w: Float32Array,
        rows: number,
        cols: number,
        bias?: Float32Array,
    ): F32SimdLayerHandle {
        const wOff = this.allocAligned(rows * cols * 4);
        new Float32Array(this.memory.buffer, wOff, rows * cols).set(w.subarray(0, rows * cols));
        let biasOff = -1;
        if (bias) {
            biasOff = this.allocAligned(rows * 4);
            new Float32Array(this.memory.buffer, biasOff, rows).set(bias.subarray(0, rows));
        }
        return { rows, cols, wOff, biasOff };
    }

    registerLayer(
        w32Packed: Int32Array,
        rows: number,
        cols: number,
        alpha: Float32Array,
        bias?: Float32Array,
    ): W1A1SimdLayerHandle {
        const srcWords32 = (cols + 31) >>> 5;
        const chunks16 = (cols + 127) >>> 7;
        const dstWords32 = chunks16 << 2;

        const wOff = this.allocAligned(rows * chunks16 * 16);
        const wDst = new Int32Array(this.memory.buffer, wOff, rows * dstWords32);
        wDst.fill(0);
        for (let r = 0; r < rows; r++) {
            const sBase = r * srcWords32;
            const dBase = r * dstWords32;
            for (let w = 0; w < srcWords32; w++) {
                wDst[dBase + w] = w32Packed[sBase + w]!;
            }
        }

        const maskOff = this.allocAligned(16);
        const mDst = new Int32Array(this.memory.buffer, maskOff, 4);
        const remBits = cols - (chunks16 - 1) * 128;
        for (let lane = 0; lane < 4; lane++) {
            const bits = Math.max(0, Math.min(32, remBits - lane * 32));
            mDst[lane] = bits === 32 ? -1 : (bits === 0 ? 0 : ((1 << bits) - 1));
        }

        const alphaOff = this.allocAligned(rows * 4);
        new Float32Array(this.memory.buffer, alphaOff, rows).set(alpha);

        let biasOff = -1;
        if (bias) {
            biasOff = this.allocAligned(rows * 4);
            new Float32Array(this.memory.buffer, biasOff, rows).set(bias);
        }
        return { rows, cols, chunks16, wOff, maskOff, alphaOff, biasOff };
    }

    packInputSigns(src: Float32Array, len: number): void {
        const words = (len + 31) >>> 5;
        const xView = this.xView;
        for (let w = 0; w < words; w++) {
            const base = w << 5;
            const end = base + 32 < len ? base + 32 : len;
            let mask = 0;
            for (let i = base; i < end; i++) {
                if (src[i]! >= 0) mask |= 1 << (i - base);
            }
            xView[w] = mask;
        }
        const chunks16 = (len + 127) >>> 7;
        const totalWords = chunks16 << 2;
        for (let w = words; w < totalWords; w++) {
            xView[w] = 0;
        }
    }

    packInputSignsInPlace(srcOff: number, len: number): void {
        const chunks16 = (len + 127) >>> 7;
        this.packSignsFn(srcOff, this.xOff, len, chunks16 << 2);
    }

    runLayerToSlot(layer: W1A1SimdLayerHandle, outOff: number, addToOut = false): void {
        this.matvecFn(
            layer.wOff,
            this.xOff,
            layer.maskOff,
            layer.alphaOff,
            layer.biasOff,
            outOff,
            layer.rows,
            layer.cols,
            layer.chunks16,
            addToOut ? 1 : 0,
        );
    }

    runLayer(layer: W1A1SimdLayerHandle, outDst: Float32Array, addToOut = false): void {
        const rows = layer.rows;
        const view = this.outView;
        if (addToOut) {
            for (let i = 0; i < rows; i++) {
                view[i] = outDst[i]!;
            }
        }
        this.matvecFn(
            layer.wOff,
            this.xOff,
            layer.maskOff,
            layer.alphaOff,
            layer.biasOff,
            this.outOff,
            rows,
            layer.cols,
            layer.chunks16,
            addToOut ? 1 : 0,
        );
        for (let i = 0; i < rows; i++) {
            outDst[i] = view[i]!;
        }
    }

    runF32GemvSlots(
        wOff: number,
        xOff: number,
        biasOff: number,
        outOff: number,
        rows: number,
        cols: number,
        addToOut = false,
    ): void {
        this.f32GemvFn(wOff, xOff, biasOff, outOff, rows, cols, addToOut ? 1 : 0);
    }

    runF32LayerFromSlot(
        layer: F32SimdLayerHandle,
        xOff: number,
        outOff: number,
        addToOut = false,
    ): void {
        this.f32GemvFn(layer.wOff, xOff, layer.biasOff, outOff, layer.rows, layer.cols, addToOut ? 1 : 0);
    }

    runF32Layer(
        layer: F32SimdLayerHandle,
        xSrc: Float32Array,
        outDst: Float32Array,
        addToOut = false,
    ): void {
        const cols = layer.cols;
        const rows = layer.rows;
        const inView = this.f32InView;
        for (let i = 0; i < cols; i++) inView[i] = xSrc[i]!;
        const outView = this.f32OutView;
        if (addToOut) {
            for (let i = 0; i < rows; i++) outView[i] = outDst[i]!;
        }
        this.f32GemvFn(layer.wOff, this.f32InOff, layer.biasOff, this.f32OutOff, rows, cols, addToOut ? 1 : 0);
        for (let i = 0; i < rows; i++) outDst[i] = outView[i]!;
    }

    mixRows(vBaseOff: number, alphaOff: number, outOff: number, nSrc: number, cols: number): void {
        this.mixRowsFn(vBaseOff, alphaOff, outOff, nSrc, cols);
    }

    crmsNormInPlace(bufOff: number, len: number, center: boolean): void {
        this.crmsNormFn(bufOff, len, center ? 1 : 0);
    }

    siluInPlace(bufOff: number, len: number): void {
        this.siluFn(bufOff, len);
    }

    softcapInPlace(bufOff: number, len: number, invCap: number): void {
        this.softcapFn(bufOff, len, invCap);
    }
}
