/**
 * Zero-dependency pure-TypeScript + inline WASM SIMD128 Multi-Agent RL Escort
 * Combat Policy (`escort_w1a1_v1`).
 *
 * Architecture:
 *   - 150-dim ego-centric, rotation-invariant observation (self + ship physics +
 *     active order [DEFEND / ATTACK / MOVE_TO / FORMATION] + anchor + flagship +
 *     top-4 enemies + top-4 allies w/ fire-cone & flanking geometry + top-4 projectiles).
 *   - `fc_in (150 -> H)` + Softcap(3.0) + CenteredRMSNorm.
 *   - `depth` Pure-BitNet W1A1 residual blocks (`H -> H`, zero-STE Notch weights)
 *     connected by Full Depth-wise Attention Residuals (`FullAttnRes`, `depth+1` sites).
 *   - `GRU (H -> G)` recurrent memory for tracking dodge patterns & flanking arcs.
 *   - Flight head (`[H+G] -> 6`: turn, thrust, brake, fire_primary, fire_secondary, cloak)
 *     + Enemy Target Pointer head (`[H+G] -> 4`).
 *
 * Runtime cost: ~12-16 us/eval in WASM SIMD128 (<0.15 ms/tick for 16 active escorts).
 * Server-only module: never imported from browser/display/spaceport code (Invariant #7).
 */
import { Angle } from 'nova_ecs/datatypes/angle';
import type { Entity } from 'nova_ecs/entity';
import type { EntityMap } from 'nova_ecs/entity_map';
import { MovementPhysics, MovementState } from 'nova_ecs/plugins/movement_plugin';
import type { GameDataInterface } from 'novadatainterface/GameDataInterface';
import type { ShipData } from 'novadatainterface/ShipData';
import type { WeaponData } from 'novadatainterface/WeaponData';
import {
    F32SimdLayerHandle,
    F32SimdScratchSlot,
    W1A1SimdArena,
    W1A1SimdLayerHandle,
} from './bitnet_simd_wasm';
import { wrappedDelta } from '../ai_steering';
import { estimateHullCombatTier, evaluateShipCombatPower } from '../conquest_config';
import { ArmorComponent, ShieldComponent, IonizationComponent } from '../health_plugin';
import {
    MEGA_SAFE_RADIUS,
    MEGA_STAR_CORONA_RADIUS,
} from '../mega_system_layout';
import { classifyWeaponOrdnanceTier } from '../npc_fighter_ai';
import { MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { ShipComponent, ShipDataComponent } from '../ship_plugin';
import { WeaponsState, WeaponsStateComponent } from '../weapons_state';
import { CloakDeviceComponent, CloakStateComponent } from '../cloaking_plugin';
import { stopShipControls } from '../ship_actions';

export const ESCORT_CORE_DIM = 38;
export const ESCORT_MAX_ENEMIES = 4;
export const ESCORT_ENEMY_FEAT = 14;
export const ESCORT_MAX_ALLIES = 4;
export const ESCORT_ALLY_FEAT = 9;
export const ESCORT_MAX_PROJS = 4;
export const ESCORT_PROJ_FEAT = 5;

export const ESCORT_OBS_DIM =
    ESCORT_CORE_DIM
    + ESCORT_MAX_ENEMIES * ESCORT_ENEMY_FEAT
    + ESCORT_MAX_ALLIES * ESCORT_ALLY_FEAT
    + ESCORT_MAX_PROJS * ESCORT_PROJ_FEAT; // 38 + 56 + 36 + 20 = 150

export const ESCORT_ACT_DIM = 6; // [turn, thrust, brake, fire_pri, fire_sec, cloak]
export const ESCORT_TGT_DIM = ESCORT_MAX_ENEMIES; // 4 enemy pointer logits
export const ESCORT_SOFTCAP_DEFAULT = 3.0;

export type EscortPolicyOrderMode = 'defend' | 'attack' | 'move' | 'formation' | 'retreat';

export interface EscortW1A1LayerJson {
    rows: number;
    cols: number;
    /** Base64 little-endian Int32 packed sign bits (1 bit = +1, 0 bit = -1), 32 bits/word. */
    wBitsB64: string;
    /** Base64 little-endian Float32 per-row scale `alpha[rows]`. */
    alphaB64: string;
    /** Optional Base64 little-endian Float32 bias `[rows]`. */
    biasB64?: string;
}

export interface EscortF32LayerJson {
    rows: number;
    cols: number;
    /** Base64 little-endian Float32 (or Float16 when `fp16: true`) weights `[rows * cols]`. */
    wB64: string;
    biasB64?: string;
    fp16?: boolean;
}

export interface EscortWeightsJson {
    arch: 'escort_w1a1_v1';
    trained: boolean;
    obsDim: number;
    hiddenDim: number;
    depth: number;
    gruDim: number;
    actDim: number;
    tgtDim: number;
    softcap: number;
    fcIn: EscortF32LayerJson;
    blocks: EscortW1A1LayerJson[];
    /** `depth + 1` query vectors `[H]` (one before each block + one final trunk read). */
    attnQ: string[];
    gruIh: EscortF32LayerJson;
    gruHh: EscortF32LayerJson;
    fcFlight: EscortF32LayerJson;
    fcTgt: EscortF32LayerJson;
    /** Optional direct continuous residual skip `obs -> flight(6)` for crisp sub-degree aiming & ceasefire. */
    fcSkip?: EscortF32LayerJson;
}

interface DecodedW1A1Layer {
    rows: number;
    cols: number;
    words32: number;
    wBits: Int32Array;
    alpha: Float32Array;
    bias?: Float32Array;
    simd?: W1A1SimdLayerHandle;
}

interface DecodedF32Layer {
    rows: number;
    cols: number;
    w: Float32Array;
    bias?: Float32Array;
    simd?: F32SimdLayerHandle;
}

interface EscortSimdWorkspace {
    arena: W1A1SimdArena;
    obsSlot: F32SimdScratchSlot;
    /** `depth + 1` contiguous `[H]` slots for FullAttnRes value bank `v_0..v_depth`. */
    vBankBaseOff: number;
    vSlots: F32SimdScratchSlot[];
    hInSlot: F32SimdScratchSlot;
    normTmpSlot: F32SimdScratchSlot;
    attnQOffs: number[];
    gruHSlot: F32SimdScratchSlot;
    gruIhOutSlot: F32SimdScratchSlot;
    gruHhOutSlot: F32SimdScratchSlot;
    featSlot: F32SimdScratchSlot;
    flightOutSlot: F32SimdScratchSlot;
    tgtOutSlot: F32SimdScratchSlot;
}

export interface EscortBrainRuntime {
    arch: 'escort_w1a1_v1';
    trained: boolean;
    obsDim: number;
    hiddenDim: number;
    depth: number;
    gruDim: number;
    actDim: number;
    tgtDim: number;
    softcap: number;
    invSoftcap: number;
    fcIn: DecodedF32Layer;
    blocks: DecodedW1A1Layer[];
    attnQ: Float32Array[];
    gruIh: DecodedF32Layer;
    gruHh: DecodedF32Layer;
    fcFlight: DecodedF32Layer;
    fcTgt: DecodedF32Layer;
    fcSkip?: DecodedF32Layer;
    simd?: EscortSimdWorkspace;
    // Pre-allocated JS fallback scratch buffers (zero GC per eval)
    jsVBank: Float32Array[];
    jsHIn: Float32Array;
    jsNormTmp: Float32Array;
    jsAlpha: Float32Array;
    jsXBits: Int32Array;
    jsGruIh: Float32Array;
    jsGruHh: Float32Array;
    jsFeat: Float32Array;
    jsFlightOut: Float32Array;
    jsSkipOut: Float32Array;
}

function decodeBase64Bytes(b64: string): Uint8Array {
    if (typeof Buffer !== 'undefined') {
        const buf = Buffer.from(b64, 'base64');
        return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    }
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
}

function decodeF16ToF32(bytes: Uint8Array): Float32Array {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const n = bytes.byteLength >>> 1;
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) {
        const h = view.getUint16(i << 1, true);
        const s = (h & 0x8000) !== 0 ? -1 : 1;
        const e = (h >>> 10) & 0x1f;
        const m = h & 0x03ff;
        if (e === 0) {
            out[i] = s * (m / 1024) * 6.103515625e-5; // 2^-14
        } else if (e === 31) {
            out[i] = m === 0 ? s * Infinity : NaN;
        } else {
            out[i] = s * Math.pow(2, e - 15) * (1 + m / 1024);
        }
    }
    return out;
}

function decodeF32B64(b64: string, fp16 = false): Float32Array {
    const bytes = decodeBase64Bytes(b64);
    if (fp16) return decodeF16ToF32(bytes);
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    return new Float32Array(copy.buffer);
}

function decodeI32B64(b64: string): Int32Array {
    const bytes = decodeBase64Bytes(b64);
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    return new Int32Array(copy.buffer);
}

function decodeF32Layer(j: EscortF32LayerJson): DecodedF32Layer {
    const w = decodeF32B64(j.wB64, Boolean(j.fp16));
    const bias = j.biasB64 ? decodeF32B64(j.biasB64, Boolean(j.fp16)) : undefined;
    return { rows: j.rows, cols: j.cols, w, bias };
}

function decodeW1A1Layer(j: EscortW1A1LayerJson): DecodedW1A1Layer {
    const words32 = (j.cols + 31) >>> 5;
    const wBits = decodeI32B64(j.wBitsB64);
    const alpha = decodeF32B64(j.alphaB64);
    const bias = j.biasB64 ? decodeF32B64(j.biasB64) : undefined;
    return { rows: j.rows, cols: j.cols, words32, wBits, alpha, bias };
}

export function loadEscortBrainWeights(raw: EscortWeightsJson | undefined): EscortBrainRuntime | undefined {
    if (!raw || raw.arch !== 'escort_w1a1_v1') return undefined;
    const H = raw.hiddenDim;
    const depth = raw.depth;
    const G = raw.gruDim;
    const fcIn = decodeF32Layer(raw.fcIn);
    const blocks = raw.blocks.map(decodeW1A1Layer);
    const attnQ = raw.attnQ.map(q => decodeF32B64(q));
    const gruIh = decodeF32Layer(raw.gruIh);
    const gruHh = decodeF32Layer(raw.gruHh);
    const fcFlight = decodeF32Layer(raw.fcFlight);
    const fcTgt = decodeF32Layer(raw.fcTgt);
    const fcSkip = raw.fcSkip ? decodeF32Layer(raw.fcSkip) : undefined;
    const softcap = Number.isFinite(raw.softcap) && raw.softcap > 0 ? raw.softcap : ESCORT_SOFTCAP_DEFAULT;

    let simd: EscortSimdWorkspace | undefined;
    const arena = W1A1SimdArena.create(1024 * 1024);
    if (arena) {
        try {
            fcIn.simd = arena.registerF32Layer(fcIn.w, fcIn.rows, fcIn.cols, fcIn.bias);
            for (const b of blocks) {
                b.simd = arena.registerLayer(b.wBits, b.rows, b.cols, b.alpha, b.bias);
            }
            gruIh.simd = arena.registerF32Layer(gruIh.w, gruIh.rows, gruIh.cols, gruIh.bias);
            gruHh.simd = arena.registerF32Layer(gruHh.w, gruHh.rows, gruHh.cols, gruHh.bias);
            fcFlight.simd = arena.registerF32Layer(fcFlight.w, fcFlight.rows, fcFlight.cols, fcFlight.bias);
            fcTgt.simd = arena.registerF32Layer(fcTgt.w, fcTgt.rows, fcTgt.cols, fcTgt.bias);
            if (fcSkip) {
                fcSkip.simd = arena.registerF32Layer(fcSkip.w, fcSkip.rows, fcSkip.cols, fcSkip.bias);
            }
            const attnQOffs = attnQ.map(q => arena.registerF32Vector(q));
            const obsSlot = arena.allocF32Scratch(raw.obsDim);
            // Allocate contiguous bank of (depth + 1) * H floats so arena.mixRows reads them directly
            const bankSlot = arena.allocF32Scratch((depth + 1) * H);
            const vSlots: F32SimdScratchSlot[] = [];
            for (let i = 0; i <= depth; i++) {
                vSlots.push({
                    off: bankSlot.off + i * H * 4,
                    view: bankSlot.view.subarray(i * H, (i + 1) * H),
                });
            }
            const hInSlot = arena.allocF32Scratch(H);
            const normTmpSlot = arena.allocF32Scratch(H);
            const gruHSlot = arena.allocF32Scratch(G);
            const gruIhOutSlot = arena.allocF32Scratch(3 * G);
            const gruHhOutSlot = arena.allocF32Scratch(3 * G);
            const featSlot = arena.allocF32Scratch(H + G);
            const flightOutSlot = arena.allocF32Scratch(raw.actDim);
            const tgtOutSlot = arena.allocF32Scratch(raw.tgtDim);
            simd = {
                arena,
                obsSlot,
                vBankBaseOff: bankSlot.off,
                vSlots,
                hInSlot,
                normTmpSlot,
                attnQOffs,
                gruHSlot,
                gruIhOutSlot,
                gruHhOutSlot,
                featSlot,
                flightOutSlot,
                tgtOutSlot,
            };
        } catch {
            simd = undefined;
        }
    }

    const jsVBank: Float32Array[] = [];
    for (let i = 0; i <= depth; i++) jsVBank.push(new Float32Array(H));
    return {
        arch: 'escort_w1a1_v1',
        trained: Boolean(raw.trained),
        obsDim: raw.obsDim,
        hiddenDim: H,
        depth,
        gruDim: G,
        actDim: raw.actDim,
        tgtDim: raw.tgtDim,
        softcap,
        invSoftcap: 1 / softcap,
        fcIn,
        blocks,
        attnQ,
        gruIh,
        gruHh,
        fcFlight,
        fcTgt,
        fcSkip,
        simd,
        jsVBank,
        jsHIn: new Float32Array(H),
        jsNormTmp: new Float32Array(H),
        jsAlpha: new Float32Array(depth + 1),
        jsXBits: new Int32Array((H + 31) >>> 5),
        jsGruIh: new Float32Array(3 * G),
        jsGruHh: new Float32Array(3 * G),
        jsFeat: new Float32Array(H + G),
        jsFlightOut: new Float32Array(raw.actDim),
        jsSkipOut: new Float32Array(raw.actDim),
    };
}

function popcnt32(x: number): number {
    let v = x - ((x >>> 1) & 0x55555555);
    v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
    return (Math.imul((v + (v >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24);
}

function jsF32Gemv(layer: DecodedF32Layer, x: Float32Array, out: Float32Array): void {
    const { rows, cols, w, bias } = layer;
    for (let r = 0; r < rows; r++) {
        let s = bias ? bias[r]! : 0;
        const off = r * cols;
        for (let c = 0; c < cols; c++) {
            s += w[off + c]! * x[c]!;
        }
        out[r] = s;
    }
}

function jsW1A1Matvec(layer: DecodedW1A1Layer, xBits: Int32Array, out: Float32Array): void {
    const { rows, cols, words32, wBits, alpha, bias } = layer;
    const remBits = cols - (words32 - 1) * 32;
    const lastMask = remBits === 32 ? -1 : ((1 << remBits) - 1);
    for (let r = 0; r < rows; r++) {
        let eqBits = 0;
        const off = r * words32;
        for (let w = 0; w < words32 - 1; w++) {
            eqBits += popcnt32(~(wBits[off + w]! ^ xBits[w]!));
        }
        const lw = words32 - 1;
        eqBits += popcnt32((~(wBits[off + lw]! ^ xBits[lw]!)) & lastMask);
        const dot = (eqBits << 1) - cols;
        out[r] = dot * alpha[r]! + (bias ? bias[r]! : 0);
    }
}

function jsSoftcapAndCenteredRmsNorm(buf: Float32Array, len: number, invCap: number): void {
    let mean = 0;
    for (let i = 0; i < len; i++) {
        const y = buf[i]!;
        const sc = invCap > 0 ? y / (1 + Math.abs(y) * invCap) : y;
        buf[i] = sc;
        mean += sc;
    }
    mean /= len;
    let sq = 0;
    for (let i = 0; i < len; i++) {
        const c = buf[i]! - mean;
        buf[i] = c;
        sq += c * c;
    }
    const invRms = 1 / Math.sqrt(sq / len + 1e-6);
    for (let i = 0; i < len; i++) buf[i] = buf[i]! * invRms;
}

function computeAttnWeights(
    vBank: Float32Array[],
    nSrc: number,
    q: Float32Array,
    H: number,
    outAlpha: Float32Array,
): void {
    const invSqrtH = 1 / Math.sqrt(H);
    let maxLogit = -1e30;
    for (let s = 0; s < nSrc; s++) {
        const v = vBank[s]!;
        // Value rows are already unit-RMS (PostCenteredRMSNorm), so dot(q, v) / sqrt(H)
        let d = 0;
        for (let i = 0; i < H; i++) d += q[i]! * v[i]!;
        const logit = d * invSqrtH;
        outAlpha[s] = logit;
        if (logit > maxLogit) maxLogit = logit;
    }
    let sum = 0;
    for (let s = 0; s < nSrc; s++) {
        const e = Math.exp(outAlpha[s]! - maxLogit);
        outAlpha[s] = e;
        sum += e;
    }
    const invSum = 1 / (sum + 1e-12);
    for (let s = 0; s < nSrc; s++) outAlpha[s] = outAlpha[s]! * invSum;
}

function sigmoid(x: number): number {
    return x >= 0 ? 1 / (1 + Math.exp(-x)) : (Math.exp(x) / (1 + Math.exp(x)));
}

/**
 * Evaluate the Multi-Agent Escort Policy in-place (zero heap allocation).
 * Outputs:
 *   - `outFlight[0..5]`: `[turn(-1..1), thrust(0..1), brake(0..1), pri(0..1), sec(0..1), cloak(0..1)]`
 *   - `outTgtLogits[0..3]`: raw target pointer logits over Top-4 enemy slots
 *   - `hGru[0..gruDim-1]`: updated recurrent hidden state in-place
 */
export function evalEscortPolicy(
    obs: Float32Array,
    outFlight: Float32Array,
    outTgtLogits: Float32Array,
    w: EscortBrainRuntime,
    hGru: Float32Array,
): void {
    const H = w.hiddenDim;
    const G = w.gruDim;
    const depth = w.depth;

    if (w.simd && w.fcIn.simd && w.gruIh.simd && w.gruHh.simd && w.fcFlight.simd && w.fcTgt.simd) {
        const ws = w.simd;
        const arena = ws.arena;
        ws.obsSlot.view.set(obs.subarray(0, w.obsDim));

        // v_0 = CenteredRMSNorm(Softcap(fcIn(obs)))
        arena.runF32LayerFromSlot(w.fcIn.simd, ws.obsSlot.off, ws.vSlots[0]!.off, false);
        if (w.invSoftcap > 0) arena.softcapInPlace(ws.vSlots[0]!.off, H, w.invSoftcap);
        arena.crmsNormInPlace(ws.vSlots[0]!.off, H, true);

        const vViews = ws.vSlots.map(s => s.view);
        const alphaScratch = arena.alphaScratchView;

        for (let l = 0; l < depth; l++) {
            const nSrc = l + 1;
            computeAttnWeights(vViews, nSrc, w.attnQ[l]!, H, alphaScratch);
            arena.mixRows(ws.vBankBaseOff, arena.alphaScratchOff, ws.hInSlot.off, nSrc, H);
            arena.packInputSignsInPlace(ws.hInSlot.off, H);
            const vNext = ws.vSlots[l + 1]!;
            arena.runLayerToSlot(w.blocks[l]!.simd!, vNext.off, false);
            if (w.invSoftcap > 0) arena.softcapInPlace(vNext.off, H, w.invSoftcap);
            arena.crmsNormInPlace(vNext.off, H, true);
        }

        // Final FullAttnRes trunk read
        computeAttnWeights(vViews, depth + 1, w.attnQ[depth]!, H, alphaScratch);
        arena.mixRows(ws.vBankBaseOff, arena.alphaScratchOff, ws.hInSlot.off, depth + 1, H);

        // GRU(H -> G)
        ws.gruHSlot.view.set(hGru.subarray(0, G));
        arena.runF32LayerFromSlot(w.gruIh.simd, ws.hInSlot.off, ws.gruIhOutSlot.off, false);
        arena.runF32LayerFromSlot(w.gruHh.simd, ws.gruHSlot.off, ws.gruHhOutSlot.off, false);
        const ih = ws.gruIhOutSlot.view;
        const hh = ws.gruHhOutSlot.view;
        const feat = ws.featSlot.view;
        feat.set(ws.hInSlot.view, 0);
        for (let i = 0; i < G; i++) {
            const r = sigmoid(ih[i]! + hh[i]!);
            const z = sigmoid(ih[G + i]! + hh[G + i]!);
            const n = Math.tanh(ih[2 * G + i]! + r * hh[2 * G + i]!);
            const hn = (1 - z) * n + z * hGru[i]!;
            hGru[i] = hn;
            feat[H + i] = hn;
        }

        // Flight & Target Pointer Heads (+ optional direct obs -> flight skip)
        arena.runF32LayerFromSlot(w.fcFlight.simd, ws.featSlot.off, ws.flightOutSlot.off, false);
        if (w.fcSkip?.simd) {
            arena.runF32LayerFromSlot(w.fcSkip.simd, ws.obsSlot.off, ws.flightOutSlot.off, true);
        }
        arena.runF32LayerFromSlot(w.fcTgt.simd, ws.featSlot.off, ws.tgtOutSlot.off, false);
        const fl = ws.flightOutSlot.view;
        outFlight[0] = Math.tanh(fl[0]!);
        outFlight[1] = sigmoid(fl[1]!);
        outFlight[2] = sigmoid(fl[2]!);
        outFlight[3] = sigmoid(fl[3]!);
        outFlight[4] = sigmoid(fl[4]!);
        outFlight[5] = sigmoid(fl[5]!);
        const tg = ws.tgtOutSlot.view;
        for (let i = 0; i < w.tgtDim; i++) outTgtLogits[i] = tg[i]!;
        return;
    }

    // Pure-JS SWAR fallback (bit-exact with WASM SIMD128)
    const vBank = w.jsVBank;
    jsF32Gemv(w.fcIn, obs, vBank[0]!);
    jsSoftcapAndCenteredRmsNorm(vBank[0]!, H, w.invSoftcap);

    const hIn = w.jsHIn;
    const alpha = w.jsAlpha;
    const xBits = w.jsXBits;
    const words32 = (H + 31) >>> 5;

    for (let l = 0; l < depth; l++) {
        const nSrc = l + 1;
        computeAttnWeights(vBank, nSrc, w.attnQ[l]!, H, alpha);
        hIn.fill(0);
        for (let s = 0; s < nSrc; s++) {
            const a = alpha[s]!;
            const vs = vBank[s]!;
            for (let i = 0; i < H; i++) hIn[i] = hIn[i]! + a * vs[i]!;
        }
        for (let wi = 0; wi < words32; wi++) {
            const base = wi << 5;
            const end = base + 32 < H ? base + 32 : H;
            let mask = 0;
            for (let i = base; i < end; i++) {
                if (hIn[i]! >= 0) mask |= 1 << (i - base);
            }
            xBits[wi] = mask;
        }
        const vNext = vBank[l + 1]!;
        jsW1A1Matvec(w.blocks[l]!, xBits, vNext);
        jsSoftcapAndCenteredRmsNorm(vNext, H, w.invSoftcap);
    }

    computeAttnWeights(vBank, depth + 1, w.attnQ[depth]!, H, alpha);
    hIn.fill(0);
    for (let s = 0; s < depth + 1; s++) {
        const a = alpha[s]!;
        const vs = vBank[s]!;
        for (let i = 0; i < H; i++) hIn[i] = hIn[i]! + a * vs[i]!;
    }

    jsF32Gemv(w.gruIh, hIn, w.jsGruIh);
    jsF32Gemv(w.gruHh, hGru, w.jsGruHh);
    w.jsFeat.set(hIn, 0);
    for (let i = 0; i < G; i++) {
        const r = sigmoid(w.jsGruIh[i]! + w.jsGruHh[i]!);
        const z = sigmoid(w.jsGruIh[G + i]! + w.jsGruHh[G + i]!);
        const n = Math.tanh(w.jsGruIh[2 * G + i]! + r * w.jsGruHh[2 * G + i]!);
        const hn = (1 - z) * n + z * hGru[i]!;
        hGru[i] = hn;
        w.jsFeat[H + i] = hn;
    }

    const flOut = w.jsFlightOut;
    jsF32Gemv(w.fcFlight, w.jsFeat, flOut);
    if (w.fcSkip) {
        jsF32Gemv(w.fcSkip, obs, w.jsSkipOut);
        for (let i = 0; i < w.actDim; i++) flOut[i] = flOut[i]! + w.jsSkipOut[i]!;
    }
    outFlight[0] = Math.tanh(flOut[0]!);
    outFlight[1] = sigmoid(flOut[1]!);
    outFlight[2] = sigmoid(flOut[2]!);
    outFlight[3] = sigmoid(flOut[3]!);
    outFlight[4] = sigmoid(flOut[4]!);
    outFlight[5] = sigmoid(flOut[5]!);
    jsF32Gemv(w.fcTgt, w.jsFeat, outTgtLogits);
}

// ── Shared Ego-Centric Observation Builder (Training ↔ Production 100% Identical) ──

export interface EscortEnemyCandidate {
    readonly uuid: string;
    readonly x: number;
    readonly y: number;
    readonly vx: number;
    readonly vy: number;
    readonly angle: number;
    readonly hpRatio: number;
    readonly combatPower: number;
    readonly isOrderedTarget: boolean;
    readonly isAttackingFlagship: boolean;
    readonly inSafeOrbit: boolean;
}

export interface EscortAllyCandidate {
    readonly uuid: string;
    readonly x: number;
    readonly y: number;
    readonly vx: number;
    readonly vy: number;
    readonly hpRatio: number;
    readonly isFlagship: boolean;
}

export interface EscortProjCandidate {
    readonly x: number;
    readonly y: number;
    readonly vx: number;
    readonly vy: number;
}

export interface EscortObsInput {
    readonly selfX: number;
    readonly selfY: number;
    readonly selfVx: number;
    readonly selfVy: number;
    readonly selfAngle: number;
    readonly maxVel: number;
    readonly turnRate: number;
    readonly accel: number;
    readonly shieldRatio: number;
    readonly armorRatio: number;
    readonly ionRatio: number;
    readonly fuelRatio: number;
    readonly maxHp: number;
    readonly combatPower: number;
    readonly priReady: boolean;
    readonly secReady: boolean;
    readonly hasSecAmmo: boolean;
    readonly priSpeed: number;
    readonly priRange: number;
    readonly secRange: number;
    readonly hasTurret: boolean;
    readonly hasBeam: boolean;
    readonly hasGuided: boolean;
    readonly hasBay: boolean;
    readonly hasCloak: boolean;
    readonly isCloaked: boolean;
    readonly orderMode: EscortPolicyOrderMode;
    readonly anchorX: number;
    readonly anchorY: number;
    readonly leashRadius: number;
    readonly flagshipVx: number;
    readonly flagshipVy: number;
    readonly flagshipHpRatio: number;
    readonly flagshipUnderAttack: boolean;
    readonly enemies: readonly EscortEnemyCandidate[];
    readonly allies: readonly EscortAllyCandidate[];
    readonly projectiles: readonly EscortProjCandidate[];
}

export interface EscortObsMeta {
    readonly enemyUuids: (string | undefined)[];
    readonly enemySafeOrbit: boolean[];
    readonly anyAllyInFireCone: boolean;
    readonly primaryTargetDist: number;
    readonly anchorDist: number;
    readonly minFlankCos: number;
}

function clamp(v: number, lo: number, hi: number): number {
    return v < lo ? lo : (v > hi ? hi : v);
}

/**
 * Build the 150-dim rotation-invariant ego-centric observation for an escort.
 * NovaJS heading convention: `angle = 0` points North `(0, -1)`,
 * forward = `(sin(a), -cos(a))`, starboard/right = `(cos(a), sin(a))`.
 */
export function buildEscortObservation(
    inp: EscortObsInput,
    out: Float32Array,
): EscortObsMeta {
    out.fill(0);
    const sinA = Math.sin(inp.selfAngle);
    const cosA = Math.cos(inp.selfAngle);
    // World (dx, dy) -> Ego (right, forward):
    //   ex =  dx * cosA + dy * sinA
    //   ey =  dx * sinA - dy * cosA
    const toEgoX = (dx: number, dy: number) => dx * cosA + dy * sinA;
    const toEgoY = (dx: number, dy: number) => dx * sinA - dy * cosA;

    const maxV = Math.max(40, inp.maxVel);
    const egoVx = toEgoX(inp.selfVx, inp.selfVy);
    const egoVy = toEgoY(inp.selfVx, inp.selfVy);
    const speed = Math.hypot(inp.selfVx, inp.selfVy);

    // ── Core [0..37] ──
    out[0] = clamp(egoVx / maxV, -1.5, 1.5);
    out[1] = clamp(egoVy / maxV, -1.5, 1.5);
    out[2] = clamp(speed / maxV, 0, 1.5);
    out[3] = clamp(inp.shieldRatio, 0, 1);
    out[4] = clamp(inp.armorRatio, 0, 1);
    out[5] = clamp(inp.ionRatio, 0, 1);
    out[6] = clamp(inp.fuelRatio, 0, 1);
    out[7] = inp.priReady ? 1 : 0;
    out[8] = inp.secReady ? 1 : 0;
    out[9] = inp.hasSecAmmo ? 1 : 0;
    out[10] = clamp(inp.turnRate / 4, 0, 1.5);
    out[11] = clamp(inp.accel / 400, 0, 1.5);
    out[12] = clamp(maxV / 500, 0, 1.5);
    out[13] = clamp(Math.log2(Math.max(10, inp.maxHp) / 100) / 5, -1, 1.5);
    out[14] = clamp(inp.priRange / 1000, 0, 1.5);
    out[15] = clamp(inp.secRange / 1500, 0, 1.5);
    out[16] = inp.hasTurret ? 1 : 0;
    out[17] = inp.hasBeam ? 1 : 0;
    out[18] = inp.hasGuided ? 1 : 0;
    out[19] = inp.hasBay ? 1 : 0;
    out[20] = inp.hasCloak ? 1 : 0;
    out[21] = inp.isCloaked ? 1 : 0;

    out[22] = inp.orderMode === 'defend' ? 1 : 0;
    out[23] = inp.orderMode === 'attack' ? 1 : 0;
    out[24] = inp.orderMode === 'move' ? 1 : 0;
    out[25] = inp.orderMode === 'retreat' ? 1 : 0;

    const adx = wrappedDelta(inp.selfX, inp.anchorX);
    const ady = wrappedDelta(inp.selfY, inp.anchorY);
    const anchorDist = Math.hypot(adx, ady);
    const aex = toEgoX(adx, ady);
    const aey = toEgoY(adx, ady);
    // Exact unit bearing to anchor (flagship or right-click waypoint) so turning is linear at any distance
    out[26] = anchorDist > 1e-3 ? aex / anchorDist : 0;
    out[27] = anchorDist > 1e-3 ? aey / anchorDist : 1;
    out[28] = clamp(anchorDist / 1200, 0, 1.5);
    out[29] = inp.leashRadius > 0 ? clamp((anchorDist - inp.leashRadius) / 400, 0, 1.5) : 0;

    out[30] = clamp(toEgoX(inp.flagshipVx - inp.selfVx, inp.flagshipVy - inp.selfVy) / 500, -1.5, 1.5);
    out[31] = clamp(toEgoY(inp.flagshipVx - inp.selfVx, inp.flagshipVy - inp.selfVy) / 500, -1.5, 1.5);
    out[32] = clamp(inp.flagshipHpRatio, 0, 1);
    out[33] = inp.flagshipUnderAttack ? 1 : 0;

    // Sol Star & Perimeter hazards
    const starDx = -inp.selfX;
    const starDy = -inp.selfY;
    const starDist = Math.hypot(starDx, starDy);
    if (starDist > 1e-3) {
        out[34] = toEgoX(starDx / starDist, starDy / starDist);
        out[35] = toEgoY(starDx / starDist, starDy / starDist);
    }
    out[36] = clamp((900 - starDist) / (900 - MEGA_STAR_CORONA_RADIUS), 0, 1.5);
    out[37] = clamp((starDist - (MEGA_SAFE_RADIUS - 1200)) / 1200, 0, 1.5);

    // ── Top-4 Enemies [38..93] ──
    const enemyUuids: (string | undefined)[] = [undefined, undefined, undefined, undefined];
    const enemySafeOrbit: boolean[] = [false, false, false, false];
    let primaryTargetDist = 2000;
    let primaryWorldDx = 0;
    let primaryWorldDy = 0;
    let hasPrimary = false;
    const projSpd = Math.max(250, inp.priSpeed);

    const nEn = Math.min(ESCORT_MAX_ENEMIES, inp.enemies.length);
    for (let k = 0; k < nEn; k++) {
        const e = inp.enemies[k]!;
        enemyUuids[k] = e.uuid;
        enemySafeOrbit[k] = e.inSafeOrbit;
        const dx = wrappedDelta(inp.selfX, e.x);
        const dy = wrappedDelta(inp.selfY, e.y);
        const dist = Math.hypot(dx, dy);
        if (k === 0) {
            primaryTargetDist = dist;
            primaryWorldDx = dx;
            primaryWorldDy = dy;
            hasPrimary = true;
        }
        const rvx = e.vx - inp.selfVx;
        const rvy = e.vy - inp.selfVy;
        const ex = toEgoX(dx, dy);
        const ey = toEgoY(dx, dy);
        const evx = toEgoX(rvx, rvy);
        const evy = toEgoY(rvx, rvy);

        // First-order ballistic lead point in ego frame
        const tLead = clamp(dist / projSpd, 0, 1.6);
        const lx = ex + evx * tLead;
        const ly = ey + evy * tLead;
        const lDist = Math.hypot(lx, ly);
        const leadSin = lDist > 1e-3 ? lx / lDist : 0;
        const leadCos = lDist > 1e-3 ? ly / lDist : 1;

        // Enemy facing vector relative to my nose (and whether pointing at me)
        const eFwdX = Math.sin(e.angle);
        const eFwdY = -Math.cos(e.angle);
        const relFacingSin = toEgoX(eFwdX, eFwdY);
        const relFacingCos = toEgoY(eFwdX, eFwdY);

        const base = ESCORT_CORE_DIM + k * ESCORT_ENEMY_FEAT;
        out[base + 0] = clamp(ex / 1200, -1.5, 1.5);
        out[base + 1] = clamp(ey / 1200, -1.5, 1.5);
        out[base + 2] = clamp(dist / 1200, 0, 1.5);
        out[base + 3] = clamp(evx / 600, -1.5, 1.5);
        out[base + 4] = clamp(evy / 600, -1.5, 1.5);
        out[base + 5] = leadSin;
        out[base + 6] = leadCos;
        out[base + 7] = relFacingSin;
        out[base + 8] = relFacingCos;
        out[base + 9] = clamp(e.hpRatio, 0, 1);
        out[base + 10] = clamp(Math.log2(Math.max(0.1, inp.combatPower) / Math.max(0.1, e.combatPower)) / 2, -1, 1);
        out[base + 11] = e.isOrderedTarget ? 1 : 0;
        out[base + 12] = e.isAttackingFlagship ? 1 : 0;
        out[base + 13] = e.inSafeOrbit ? 1 : 0;
    }

    // ── Top-4 Allies [94..129] (Slot 0 = Flagship if present, then nearest friendly escorts) ──
    let anyAllyInFireCone = false;
    let minFlankCos = 1.0;
    const selfAngToPrimary = hasPrimary ? Math.atan2(primaryWorldDx, -primaryWorldDy) : 0;
    const allyBase0 = ESCORT_CORE_DIM + ESCORT_MAX_ENEMIES * ESCORT_ENEMY_FEAT;
    const nAl = Math.min(ESCORT_MAX_ALLIES, inp.allies.length);
    for (let a = 0; a < nAl; a++) {
        const al = inp.allies[a]!;
        const dx = wrappedDelta(inp.selfX, al.x);
        const dy = wrappedDelta(inp.selfY, al.y);
        const dist = Math.hypot(dx, dy);
        const ex = toEgoX(dx, dy);
        const ey = toEgoY(dx, dy);
        const evx = toEgoX(al.vx - inp.selfVx, al.vy - inp.selfVy);
        const evy = toEgoY(al.vx - inp.selfVx, al.vy - inp.selfVy);

        // Full 360-degree friendly-fire hazard sensor:
        //  (1) Forward fixed-gun cone (+/-18 deg along nose, closer than target + 100u)
        //  (2) 360-deg turret / guided-missile line-of-fire (+/-14 deg along self -> primaryTarget ray)
        //  (3) Blast / explosion splash proximity (ally within 95u of primaryTarget)
        let inCone = 0;
        if (ey > 10 && dist < Math.min(inp.priRange + 140, primaryTargetDist + 100)) {
            const cosCone = ey / Math.max(1, dist);
            if (cosCone > 0.951) { // cos(18 deg)
                inCone = 1;
            } else if (cosCone > 0.90) {
                inCone = Math.max(inCone, (cosCone - 0.90) / (0.951 - 0.90));
            }
        }
        if (hasPrimary && primaryTargetDist > 10) {
            // Check 360-deg ray from self -> primary target (catches turrets & missiles!)
            const tUx = primaryWorldDx / primaryTargetDist;
            const tUy = primaryWorldDy / primaryTargetDist;
            const projAlong = dx * tUx + dy * tUy;
            if (projAlong > 10 && projAlong < primaryTargetDist + 65) {
                const perp = Math.abs(dx * tUy - dy * tUx);
                const rayCos = projAlong / Math.max(1, dist);
                if (rayCos > 0.965 || perp < 38) {
                    inCone = 1;
                } else if (rayCos > 0.93 || perp < 62) {
                    inCone = Math.max(inCone, 0.7);
                }
            }
            // Blast / splash proximity around primary target
            const distAllyToTgt = Math.hypot(dx - primaryWorldDx, dy - primaryWorldDy);
            if (distAllyToTgt < 95) {
                inCone = Math.max(inCone, clamp((95 - distAllyToTgt) / 55, 0.5, 1));
            }
        }
        if (inCone >= 0.7) {
            anyAllyInFireCone = true;
        }

        // Flanking angle difference around the primary target
        let flankSin = 0;
        let flankCos = 0;
        if (hasPrimary && inp.enemies[0]) {
            const adxT = wrappedDelta(al.x, inp.enemies[0].x);
            const adyT = wrappedDelta(al.y, inp.enemies[0].y);
            const alAngToPrimary = Math.atan2(adxT, -adyT);
            const dAng = alAngToPrimary - selfAngToPrimary;
            flankSin = Math.sin(dAng);
            flankCos = Math.cos(dAng);
            if (!al.isFlagship && flankCos < minFlankCos) {
                minFlankCos = flankCos;
            }
        }

        const base = allyBase0 + a * ESCORT_ALLY_FEAT;
        out[base + 0] = clamp(ex / 1200, -1.5, 1.5);
        out[base + 1] = clamp(ey / 1200, -1.5, 1.5);
        out[base + 2] = clamp(dist / 1200, 0, 1.5);
        out[base + 3] = clamp(evx / 600, -1.5, 1.5);
        out[base + 4] = clamp(evy / 600, -1.5, 1.5);
        out[base + 5] = clamp(al.hpRatio, 0, 1);
        out[base + 6] = inCone;
        out[base + 7] = flankSin;
        out[base + 8] = flankCos;
    }

    // ── Top-4 Incoming Hostile Projectiles [130..149] ──
    const projBase0 = allyBase0 + ESCORT_MAX_ALLIES * ESCORT_ALLY_FEAT;
    const nPr = Math.min(ESCORT_MAX_PROJS, inp.projectiles.length);
    for (let p = 0; p < nPr; p++) {
        const pr = inp.projectiles[p]!;
        const dx = wrappedDelta(inp.selfX, pr.x);
        const dy = wrappedDelta(inp.selfY, pr.y);
        const rvx = pr.vx - inp.selfVx;
        const rvy = pr.vy - inp.selfVy;
        const rvSq = rvx * rvx + rvy * rvy;
        const ttc = rvSq > 1 ? clamp(-(dx * rvx + dy * rvy) / rvSq, 0, 2.5) : 2.5;
        const base = projBase0 + p * ESCORT_PROJ_FEAT;
        out[base + 0] = clamp(toEgoX(dx, dy) / 600, -1.5, 1.5);
        out[base + 1] = clamp(toEgoY(dx, dy) / 600, -1.5, 1.5);
        out[base + 2] = clamp(toEgoX(rvx, rvy) / 900, -1.5, 1.5);
        out[base + 3] = clamp(toEgoY(rvx, rvy) / 900, -1.5, 1.5);
        out[base + 4] = clamp(1 - ttc / 2.0, 0, 1);
    }

    return {
        enemyUuids,
        enemySafeOrbit,
        anyAllyInFireCone,
        primaryTargetDist,
        anchorDist,
        minFlankCos,
    };
}

/**
 * Inspect an escort entity's installed weapons to populate weapon-profile features
 * in `EscortObsInput` (zero allocations beyond cached map lookup).
 */
export function inspectEscortWeaponProfile(
    weapons: WeaponsState | undefined,
    gameData: GameDataInterface | undefined,
): {
    priReady: boolean;
    secReady: boolean;
    hasSecAmmo: boolean;
    priSpeed: number;
    priRange: number;
    secRange: number;
    hasTurret: boolean;
    hasBeam: boolean;
    hasGuided: boolean;
    hasBay: boolean;
} {
    let priReady = false;
    let secReady = false;
    let hasSecAmmo = false;
    let priSpeed = 650;
    let priRange = 550;
    let secRange = 0;
    let hasTurret = false;
    let hasBeam = false;
    let hasGuided = false;
    let hasBay = false;
    let priBestDps = -1;

    if (weapons && gameData) {
        for (const [wid, st] of weapons) {
            if (st.count <= 0) continue;
            const wd: WeaponData | undefined = gameData.data.Weapon.getCached?.(wid);
            if (!wd) continue;
            const guidance = 'guidance' in wd ? wd.guidance : undefined;
            if (guidance === 'pointDefense' || guidance === 'pointDefenseBeam') continue;
            if (wd.type === 'BayWeaponData') {
                hasBay = true;
                hasSecAmmo = true;
                secReady = true;
                if (1200 > secRange) secRange = 1200;
                continue;
            }
            const tier = classifyWeaponOrdnanceTier(wd);
            const isSec = tier === 'light-secondary' || tier === 'heavy-secondary';
            if (guidance === 'turret' || guidance === 'frontQuadrant') hasTurret = true;
            if (wd.type === 'BeamWeaponData') hasBeam = true;
            if (guidance === 'guided') hasGuided = true;

            const speed = wd.type === 'BeamWeaponData'
                ? 2400
                : (wd.shotSpeed > 0 ? wd.shotSpeed : 650);
            const range = wd.type === 'BeamWeaponData'
                ? (wd.beamAnimation?.length ?? 500)
                : speed * (wd.shotDuration / 1000);

            if (isSec) {
                hasSecAmmo = true;
                secReady = true;
                if (range > secRange) secRange = range;
            } else {
                priReady = true;
                const dps = ((wd.damage.shield ?? 0) + (wd.damage.armor ?? 0)) * st.count;
                if (dps > priBestDps) {
                    priBestDps = dps;
                    priSpeed = speed;
                    priRange = range;
                }
            }
        }
    }
    return { priReady, secReady, hasSecAmmo, priSpeed, priRange, secRange, hasTurret, hasBeam, hasGuided, hasBay };
}

/**
 * Apply Escort RL policy outputs directly onto an escort entity's real NovaJS
 * `MovementState` and `WeaponsState` (shared between training worker & live server!).
 */
export function applyEscortPolicyControls(
    entity: Entity,
    movement: MovementState,
    physics: MovementPhysics,
    act: Float32Array,
    options: {
        readonly fireBlocked: boolean;
        readonly allowCloak: boolean;
        readonly gameData: GameDataInterface;
        readonly targetUuid?: string;
        readonly nowMs?: number;
        readonly turnThreshold?: number;
        readonly thrustThreshold?: number;
        readonly brakeThreshold?: number;
        readonly priThreshold?: number;
        readonly secThreshold?: number;
        readonly cloakThreshold?: number;
    },
): void {
    const turnVal = act[0]!;
    const thrustProb = act[1]!;
    const brakeProb = act[2]!;
    const priProb = act[3]!;
    const secProb = act[4]!;
    const cloakProb = act[5]!;

    const turnTh = options.turnThreshold ?? 0.12;
    const thrustTh = options.thrustThreshold ?? 0.5;
    const brakeTh = options.brakeThreshold ?? 0.5;
    const priTh = options.priThreshold ?? 0.5;
    const secTh = options.secThreshold ?? 0.5;
    const cloakTh = options.cloakThreshold ?? 0.5;

    const wantBrake = brakeProb >= brakeTh && thrustProb < thrustTh;
    if (wantBrake) {
        movement.turnBack = true;
        movement.turnTo = null;
        movement.turning = 0;
        const spd = Math.hypot(movement.velocity.x, movement.velocity.y);
        if (spd > 20) {
            const noseX = Math.sin(movement.rotation.angle);
            const noseY = -Math.cos(movement.rotation.angle);
            const dotRetro = -(noseX * movement.velocity.x + noseY * movement.velocity.y) / spd;
            movement.accelerating = dotRetro > 0.65 ? 1 : 0;
        } else {
            movement.accelerating = 0;
        }
    } else {
        movement.turnBack = false;
        movement.turnTo = null;
        movement.turning = Math.abs(turnVal) > turnTh ? clamp(turnVal, -1, 1) : 0;
        movement.accelerating = thrustProb >= thrustTh ? 1 : 0;
    }

    const canCloak = options.allowCloak && Boolean(entity.components.get(CloakDeviceComponent)?.canCloak);
    const firePriRaw = !options.fireBlocked && priProb >= priTh;
    const fireSecRaw = !options.fireBlocked && secProb >= secTh;
    const wantCloak = canCloak && cloakProb >= cloakTh && !firePriRaw && !fireSecRaw;
    const firePri = firePriRaw && !wantCloak;
    const fireSec = fireSecRaw && !wantCloak;

    const weapons = entity.components.get(WeaponsStateComponent);
    if (weapons) {
        for (const [wid, st] of weapons) {
            if (options.targetUuid !== undefined && st.target !== options.targetUuid) {
                st.target = options.targetUuid;
            }
            const wd = options.gameData.data.Weapon.getCached?.(wid);
            if (!wd) {
                st.firing = false;
                continue;
            }
            if (wd.type === 'BayWeaponData') {
                st.firing = Boolean(options.targetUuid) && (firePri || fireSec);
                continue;
            }
            const guidance = 'guidance' in wd ? wd.guidance : undefined;
            if (guidance === 'pointDefense' || guidance === 'pointDefenseBeam') {
                st.firing = !wantCloak && !options.fireBlocked;
                continue;
            }
            const tier = classifyWeaponOrdnanceTier(wd);
            const isSec = tier === 'light-secondary' || tier === 'heavy-secondary';
            st.firing = isSec ? fireSec : firePri;
        }
    }

    if (canCloak) {
        const curCloak = entity.components.get(CloakStateComponent);
        const isCurrentlyCloaked = Boolean(curCloak?.cloaked);
        if (wantCloak !== isCurrentlyCloaked) {
            entity.components.set(CloakStateComponent, {
                cloaked: wantCloak,
                transitionStartedAt: options.nowMs ?? 0,
                alpha: wantCloak ? 1.0 : 0.12,
            });
        }
    }
    // Keep physics referenced cleanly for callers that expect it
    void physics;
}

/**
 * Helper to compute combat power & health ratios of any ship entity in the world.
 */
export function readEntityShipVitals(entity: Entity): {
    hpRatio: number;
    shieldRatio: number;
    armorRatio: number;
    ionRatio: number;
    maxHp: number;
    combatPower: number;
} {
    const sh = entity.components.get(ShieldComponent);
    const ar = entity.components.get(ArmorComponent);
    const ion = entity.components.get(IonizationComponent);
    const maxSh = Math.max(0, sh?.max ?? 0);
    const maxAr = Math.max(0, ar?.max ?? 0);
    const curSh = Math.max(0, sh?.current ?? 0);
    const curAr = Math.max(0, ar?.current ?? 0);
    const maxHp = Math.max(1, maxSh + maxAr);
    const hpRatio = clamp((curSh + curAr) / maxHp, 0, 1);
    const shieldRatio = maxSh > 0 ? clamp(curSh / maxSh, 0, 1) : 0;
    const armorRatio = maxAr > 0 ? clamp(curAr / maxAr, 0, 1) : 0;
    const ionRatio = ion && ion.max > 0 ? clamp(ion.current / ion.max, 0, 1) : 0;
    const shipId = entity.components.get(ShipComponent)?.id ?? entity.components.get(ShipDataComponent)?.id;
    const tier = estimateHullCombatTier(shipId);
    const combatPower = evaluateShipCombatPower(tier, hpRatio, maxHp);
    return { hpRatio, shieldRatio, armorRatio, ionRatio, maxHp, combatPower };
}

export function stopEscortCompletely(entity: Entity): void {
    const mov = entity.components.get(MovementStateComponent);
    if (mov) stopShipControls(mov);
    const weapons = entity.components.get(WeaponsStateComponent);
    if (weapons) {
        for (const st of weapons.values()) st.firing = false;
    }
}

export type { EntityMap, ShipData, Angle };
