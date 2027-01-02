/**
 * Optional `bun:ffi` bridge to `libnova_bitnet.so` (native AVX2+FMA+POPCNT
 * Unified Pure-BitNet forward pass).
 *
 * Loaded ONLY by headless training workers (`real_ecs_unified_worker.ts`);
 * never imported by browser or server production code. Automatically falls
 * back to WASM SIMD128 if the shared library isn't compiled on the host.
 */
import fs from 'node:fs';
import path from 'node:path';
import { dlopen, FFIType, Pointer, ptr } from 'bun:ffi';
import {
    SCRATCH_U_NAV_PROBS,
    SCRATCH_U_RAW_LOGITS,
    SCRATCH_U_TAC_PROBS,
    SCRATCH_U_TGT_LOGITS,
    setNativeUnifiedEval,
    UNIFIED_MAX_SHIPS,
    UNIFIED_OBS_DIM,
    UNIFIED_SHIP_CNT_OFF,
    UNIFIED_SHIP_DIM,
    UNIFIED_V12_AST_CNT_OFF,
    UNIFIED_V12_ORE_CNT_OFF,
    UNIFIED_V12_PLANET_CNT_OFF,
    UNIFIED_V12_PROJ_CNT_OFF,
    UNIFIED_V12_RADAR_OFF,
    UNIFIED_V12_SHIP_CNT_OFF,
    UNIFIED_V13_AST_CNT_OFF,
    UNIFIED_V13_ORE_CNT_OFF,
    UNIFIED_V13_PLANET_CNT_OFF,
    UNIFIED_V13_PROJ_CNT_OFF,
    UNIFIED_V13_RADAR_OFF,
    UNIFIED_V13_SHIP_CNT_OFF,
    UNIFIED_AST_CNT_OFF,
    UNIFIED_ORE_CNT_OFF,
    UNIFIED_PLANET_CNT_OFF,
    UNIFIED_PROJ_CNT_OFF,
    UNIFIED_RADAR_OFF,
    UnifiedFfaRuntime,
} from '../../nova/src/nova_plugin/conquest/unified_ffa_brain';

const LIB_CANDIDATES = [
    path.join(process.cwd(), 'tools/rl_dogfight/runs/libnova_bitnet.so'),
    path.join(process.cwd(), 'tools/rl_dogfight/runs/libnova_bitnet.dylib'),
];

const EMPTY_F32 = new Float32Array(4);
const EMPTY_U32 = new Uint32Array(4);
const SCRATCH_META = new Int32Array(4);
const SCRATCH_GRU_ZERO = new Float32Array(64);
const modelHandles = new WeakMap<UnifiedFfaRuntime, Pointer | null>();

function pOrEmptyF32(arr: Float32Array | undefined): Pointer {
    return ptr(arr && arr.length > 0 ? arr : EMPTY_F32);
}

function pOrEmptyI32(arr: Int32Array | undefined): Pointer {
    return ptr(arr && arr.length > 0 ? arr : EMPTY_U32);
}

export function tryEnableNativeBitnetAccel(): boolean {
    if (process.env.NOVA_DISABLE_NATIVE_BITNET === '1') return false;
    const libPath = LIB_CANDIDATES.find(p => fs.existsSync(p));
    if (!libPath) return false;

    const lib = dlopen(libPath, {
        nova_bitnet_create: {
            args: [FFIType.ptr, FFIType.ptr, FFIType.ptr],
            returns: FFIType.ptr,
        },
        nova_bitnet_eval_flight: {
            args: [
                FFIType.ptr,
                FFIType.ptr,
                FFIType.ptr,
                FFIType.ptr,
                FFIType.ptr,
                FFIType.ptr,
                FFIType.ptr,
                FFIType.ptr,
                FFIType.ptr,
            ],
            returns: FFIType.i32,
        },
    });

    const getOrCreateHandle = (w: UnifiedFfaRuntime): Pointer | null => {
        const cached = modelHandles.get(w);
        if (cached !== undefined) return cached;
        // Native fast path covers all v12/v13 Dual-Router CoreEnc models (v14-v23+)
        if (!w.isV4 || !w.hasDualRouter || !w.coreEncW || !w.coreEncB || !w.pl1 || !w.radW || !w.wNavH || !w.wTacH) {
            modelHandles.set(w, null);
            return null;
        }
        const shipCntOff = w.isV13 ? UNIFIED_V13_SHIP_CNT_OFF : (w.isV12 ? UNIFIED_V12_SHIP_CNT_OFF : UNIFIED_SHIP_CNT_OFF);
        const projCntOff = w.isV13 ? UNIFIED_V13_PROJ_CNT_OFF : (w.isV12 ? UNIFIED_V12_PROJ_CNT_OFF : UNIFIED_PROJ_CNT_OFF);
        const astCntOff = w.isV13 ? UNIFIED_V13_AST_CNT_OFF : (w.isV12 ? UNIFIED_V12_AST_CNT_OFF : UNIFIED_AST_CNT_OFF);
        const oreCntOff = w.isV13 ? UNIFIED_V13_ORE_CNT_OFF : (w.isV12 ? UNIFIED_V12_ORE_CNT_OFF : UNIFIED_ORE_CNT_OFF);
        const plCntOff = w.isV13 ? UNIFIED_V13_PLANET_CNT_OFF : (w.isV12 ? UNIFIED_V12_PLANET_CNT_OFF : UNIFIED_PLANET_CNT_OFF);
        const radOff = w.isV13 ? UNIFIED_V13_RADAR_OFF : (w.isV12 ? UNIFIED_V12_RADAR_OFF : UNIFIED_RADAR_OFF);
        const cfg = new Int32Array([
            w.obsDim, w.coreDim, w.flightActDim, w.maxPlanets, w.planetDim,
            w.trunkIn, w.resH, w.gruDim, w.rnnType === 'none' ? 1 : 0,
            w.signedEnc ? 1 : 0, w.postCenterNorm ? 1 : 0,
            w.hasAttnRes ? 1 : 0, w.attnResSites,
            w.hasDualRouter ? 1 : 0, w.hasTargetPointer ? 1 : 0,
            w.w2cBin ? 1 : 0, w.w2dBin ? 1 : 0,
            w.zBias ? 1 : 0, w.wIntFlightBias ? 1 : 0,
            shipCntOff, projCntOff, astCntOff, oreCntOff, plCntOff, radOff,
        ]);
        const fcfg = new Float32Array([
            w.trunkSoftcap > 0 ? 1 / w.trunkSoftcap : 0,
            1 / Math.max(0.05, w.routerTau),
            w.aab, w.oab, w.plab, w.bTgtNone,
        ]);
        const ptrList: Pointer[] = [
            pOrEmptyF32(w.coreEncW), pOrEmptyF32(w.coreEncB),
            pOrEmptyF32(w.s1), pOrEmptyF32(w.sb1), pOrEmptyF32(w.s2), pOrEmptyF32(w.sb2), pOrEmptyF32(w.sa), pOrEmptyF32(w.sab),
            pOrEmptyF32(w.p1), pOrEmptyF32(w.pb1), pOrEmptyF32(w.p2), pOrEmptyF32(w.pb2), pOrEmptyF32(w.pa), pOrEmptyF32(w.pab),
            pOrEmptyF32(w.a1), pOrEmptyF32(w.ab1), pOrEmptyF32(w.a2), pOrEmptyF32(w.ab2), pOrEmptyF32(w.aa),
            pOrEmptyF32(w.o1), pOrEmptyF32(w.ob1), pOrEmptyF32(w.o2), pOrEmptyF32(w.ob2), pOrEmptyF32(w.oa),
            pOrEmptyF32(w.pl1), pOrEmptyF32(w.plb1), pOrEmptyF32(w.pl2), pOrEmptyF32(w.plb2), pOrEmptyF32(w.pla),
            pOrEmptyF32(w.radW), pOrEmptyF32(w.radB),
            pOrEmptyF32(w.zBias),
            pOrEmptyI32(w.w1Bin), pOrEmptyF32(w.w1Alpha), pOrEmptyF32(w.b1),
            pOrEmptyI32(w.wGiBin), pOrEmptyF32(w.wGiAlpha), pOrEmptyF32(w.bGi),
            pOrEmptyF32(w.wGh), pOrEmptyF32(w.bGh),
            pOrEmptyI32(w.w2Bin), pOrEmptyF32(w.w2Alpha), pOrEmptyF32(w.b2),
            pOrEmptyI32(w.wGBin), pOrEmptyF32(w.wGAlpha),
            pOrEmptyI32(w.w2bBin), pOrEmptyF32(w.w2bAlpha), pOrEmptyF32(w.b2b),
            pOrEmptyI32(w.w2cBin), pOrEmptyF32(w.w2cAlpha), pOrEmptyF32(w.b2c),
            pOrEmptyI32(w.w2dBin), pOrEmptyF32(w.w2dAlpha), pOrEmptyF32(w.b2d),
            pOrEmptyF32(w.attnResQ), pOrEmptyF32(w.attnResB),
            pOrEmptyF32(w.wNavH), pOrEmptyF32(w.wNavG), pOrEmptyF32(w.wNavCore), pOrEmptyF32(w.bNav),
            pOrEmptyF32(w.wTacH), pOrEmptyF32(w.wTacG), pOrEmptyF32(w.wTacCore), pOrEmptyF32(w.bTac),
            pOrEmptyF32(w.wTgtQg), pOrEmptyF32(w.wTgtQe), pOrEmptyF32(w.wTgtNone),
            pOrEmptyF32(w.wFlight), pOrEmptyF32(w.bFlight), pOrEmptyF32(w.wGOut), pOrEmptyF32(w.wSkip), pOrEmptyF32(w.wIntFlightBias),
        ];
        const ptrTable = new BigUint64Array(ptrList.length);
        for (let i = 0; i < ptrList.length; i++) ptrTable[i] = BigInt(ptrList[i]!);
        const h = lib.symbols.nova_bitnet_create(ptr(cfg), ptr(fcfg), ptr(ptrTable));
        modelHandles.set(w, h);
        return h;
    };

    setNativeUnifiedEval((obs, outActions, weights, gruHidden, intentOpts) => {
        const h = getOrCreateHandle(weights);
        if (!h) return undefined;
        const gBuf = gruHidden ?? SCRATCH_GRU_ZERO;
        const domNav = lib.symbols.nova_bitnet_eval_flight(
            h,
            ptr(obs),
            ptr(gBuf),
            ptr(outActions),
            ptr(SCRATCH_U_RAW_LOGITS),
            ptr(SCRATCH_U_NAV_PROBS),
            ptr(SCRATCH_U_TAC_PROBS),
            ptr(SCRATCH_U_TGT_LOGITS),
            ptr(SCRATCH_META),
        );
        for (let i = weights.flightActDim; i < outActions.length; i++) {
            outActions[i] = 0;
            if (i < SCRATCH_U_RAW_LOGITS.length) SCRATCH_U_RAW_LOGITS[i] = 0;
        }
        let selectedShipIdx = SCRATCH_META[1]!;
        let selectedTargetSlot = -1;
        const validShips = SCRATCH_META[2]!;
        if (weights.hasTargetPointer) {
            const shipCntOff = weights.isV13 ? UNIFIED_V13_SHIP_CNT_OFF : (weights.isV12 ? UNIFIED_V12_SHIP_CNT_OFF : UNIFIED_SHIP_CNT_OFF);
            const shipDataOff = shipCntOff + 1;
            const shipCnt = Math.min(UNIFIED_MAX_SHIPS, Math.max(0, Math.round(obs[shipCntOff]!)));
            let chosenSlot = UNIFIED_MAX_SHIPS;
            if (intentOpts?.selectTarget) {
                chosenSlot = intentOpts.selectTarget(SCRATCH_U_TGT_LOGITS, validShips);
            } else {
                let bestV = SCRATCH_U_TGT_LOGITS[UNIFIED_MAX_SHIPS]!;
                for (let k = 0; k < UNIFIED_MAX_SHIPS; k++) {
                    const v = SCRATCH_U_TGT_LOGITS[k]!;
                    if (v > bestV) { bestV = v; chosenSlot = k; }
                }
            }
            selectedTargetSlot = chosenSlot;
            selectedShipIdx = (
                chosenSlot >= 0
                && chosenSlot < shipCnt
                && obs[shipDataOff + chosenSlot * UNIFIED_SHIP_DIM + 10]! <= 0.5
            ) ? chosenSlot : -1;
        }
        void UNIFIED_OBS_DIM;
        return {
            domNav,
            selectedShipIdx,
            selectedTargetSlot,
            validTargetShipCount: validShips,
        };
    });
    return true;
}
