/**
 * Real NovaJS ECS Full 16-Bot Retail `ffa_mega` Worker for the Unified Zero-STE
 * Pure-BitNet Brain (`unified_ffa_w1a1_v1`).
 *
 * Supports 3 modes over fast newline-JSON request / binary-file + JSON-summary response:
 *   1. `record_demos`: Runs full 16-bot real-retail `ffa_mega` matches with our Live 3-Brain
 *      Champion Stack (C5 Dogfighter + Miner v7 + Macro v8, plus optional R=224 v1 mix) and
 *      records exact sequential (ep-ordered!) Flight(205->6), Dock(12->1), and Shop(C*18->idx)
 *      demonstrations for Phase 0 zero-STE Pure-BitNet distillation.
 *   2. `rollout`: Runs a full 16-bot real-retail `ffa_mega` match with `unifiedCount` bots
 *      controlled by our Unified Pure-BitNet (with stochastic exploration via `setUnifiedBrainHook`)
 *      against Champion Stack / Heuristic / Self-Play opponents, writing compact binary
 *      Float32 trajectories (Flight + Dock + Shop) with exact direct net-worth + combat rewards!
 *   3. `eval`: Runs a deterministic head-to-head full-game `ffa_mega` tournament (e.g. 4 Unified
 *      vs 4 Live 3-Brain Champion Stack vs 4 STE vs 4 Heuristic) and returns exact per-group metrics.
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { UUID } from 'nova_ecs/arg_types';
import { Optional } from 'nova_ecs/optional';
import { MovementPhysicsComponent, MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { System } from 'nova_ecs/system';
import { MockGameData } from 'novadatainterface/MockGameData';
import { conquestCargoUnitPrice } from '../../nova/src/nova_plugin/conquest_cargo';
import { ArenaProtectionComponent } from '../../nova/src/nova_plugin/arena_protection_component';
import { AsteroidComponent } from '../../nova/src/nova_plugin/asteroid_plugin';
import { ConquestBotComponent } from '../../nova/src/nova_plugin/conquest_config';
import {
    buildConquestSimGameData,
    createHeadlessConquestSim,
} from '../../nova/src/nova_plugin/conquest_sim_harness';
import { AppliedDamageEvent, DeathEvent, LastAttackerComponent } from '../../nova/src/nova_plugin/death_plugin';
import { ArmorComponent, ShieldComponent } from '../../nova/src/nova_plugin/health_plugin';
import { MegaBotDoctrine, resolveMegaBotDoctrine } from '../../nova/src/nova_plugin/mega_system_hubs';
import { MEGA_SAFE_RADIUS, MEGA_STAR_CORONA_RADIUS } from '../../nova/src/nova_plugin/mega_system_layout';
import { classifyWeaponOrdnanceTier } from '../../nova/src/nova_plugin/npc_fighter_ai';
import { HarvestBeamStateComponent } from '../../nova/src/nova_plugin/planetary_harvest_plugin';
import { LandingStateComponent } from '../../nova/src/nova_plugin/planet_plugin';
import { ShipComponent } from '../../nova/src/nova_plugin/ship_plugin';
import { WeaponsStateComponent } from '../../nova/src/nova_plugin/weapons_state';
import {
    DogfightMlpRuntime,
    DogfightMlpWeightsJson,
    loadDogfightWeights,
    setDogfightWeights,
} from '../../nova/src/nova_plugin/conquest/dogfight_mlp';
import {
    DOCK_WAIT_OBS_DIM,
    loadMacroPolicyWeights,
    MacroPolicyWeightsJson,
    setMacroPolicyWeights,
    setMacroTrainingHook,
    SHOPPER_FEAT_DIM,
} from '../../nova/src/nova_plugin/conquest/macro_policy_mlp';
import {
    loadMinerWeights,
    MinerMlpWeightsJson,
    setMinerWeights,
} from '../../nova/src/nova_plugin/conquest/miner_mlp';
import {
    clearBotIdAiBackendOverrides,
    setBotIdAiBackendOverride,
    setBotIdAiModelOverride,
    setBotIdDogfightWeightsOverride,
    setBotIdUnifiedBrainOverride,
    setFfaMegaRlMode,
} from '../../nova/src/nova_plugin/conquest/rl_bot_config';
import { upgradeCostForTier } from '../../nova/src/nova_plugin/conquest/runtime';
import {
    computeArenaHullValuation,
    computeArenaKillBounty,
} from '../../nova/src/nova_plugin/conquest/salvage';
import {
    clearAllUnifiedBotCaches,
    loadUnifiedFfaWeights,
    SCRATCH_U_NAV_PROBS,
    SCRATCH_U_TAC_PROBS,
    setUnifiedBrainHook,
    setUnifiedFfaWeights,
    setUnifiedTeacherRecorder,
    UNIFIED_FLIGHT_ACT_DIM,
    UNIFIED_GRU_H,
    UNIFIED_OBS_DIM,
    UNIFIED_V12_FLIGHT_ACT_DIM,
    UNIFIED_V12_OBS_DIM,
    UNIFIED_V12_SHOP_FEAT_DIM,
    UnifiedFfaRuntime,
    UnifiedFfaWeightsJson,
} from '../../nova/src/nova_plugin/conquest/unified_ffa_brain';
import { loadRetailGameDataSync } from './retail_game_data';
import { tryEnableNativeBitnetAccel } from './native_bitnet_bridge';

const MAGIC = 0x55464641; // 'UFFA'
const FORMAT_VER = 2;
const FORMAT_VER_FP16_OBS = 3;
const MAX_SHOP_CANDS = 16;
const MAX_SHOP_CANDS_V12 = 64;

const _f32View = new Float32Array(1);
const _u32View = new Uint32Array(_f32View.buffer);
function float32ToFloat16Bits(val: number): number {
    _f32View[0] = val;
    const x = _u32View[0]!;
    const sign = (x >>> 16) & 0x8000;
    const exp = ((x >>> 23) & 0xff) - 127;
    const mant = x & 0x007fffff;
    if (exp === 128) return sign | 0x7c00 | (mant ? 0x0200 : 0);
    if (exp > 15) return sign | 0x7bff;
    if (exp < -14) {
        if (exp < -24) return sign;
        const m = (mant | 0x00800000) >>> (-14 - exp);
        return sign | ((m + 0x00001000) >>> 13);
    }
    const h = sign | ((exp + 15) << 10) | ((mant + 0x00001000) >>> 13);
    return h;
}

// Binary record strides (in Float32 elements)
const FLIGHT_STRIDE = UNIFIED_OBS_DIM + UNIFIED_GRU_H + UNIFIED_FLIGHT_ACT_DIM + UNIFIED_FLIGHT_ACT_DIM + 6;
const DOCK_STRIDE = UNIFIED_GRU_H + DOCK_WAIT_OBS_DIM + 6;
const SHOP_STRIDE = UNIFIED_GRU_H + MAX_SHOP_CANDS * SHOPPER_FEAT_DIM + 8;

const REPO_ROOT = process.cwd();
const DOGFIGHT_WEIGHTS_PATH = path.join(REPO_ROOT, 'nova/src/nova_plugin/conquest/dogfight_mlp_weights.json');
const MINER_WEIGHTS_PATH = path.join(REPO_ROOT, 'nova/src/nova_plugin/conquest/miner_mlp_weights.json');
const MACRO_WEIGHTS_PATH = path.join(REPO_ROOT, 'nova/src/nova_plugin/conquest/macro_policy_mlp_weights.json');
const R224_WEIGHTS_PATH = path.join(REPO_ROOT, 'tools/rl_dogfight/runs/w1a1_pure_wide224_v1/dogfight_mlp_weights.json');
const STE_WEIGHTS_PATH = path.join(REPO_ROOT, 'tools/rl_dogfight/runs/bitnet_w1a1_r256_v1/dogfight_mlp_weights.json');
const V3_UNIFIED_WEIGHTS_PATH = path.join(REPO_ROOT, 'tools/rl_dogfight/runs/unified_ffa_v3/unified_ffa_weights.json');
const V6_UNIFIED_WEIGHTS_PATH = path.join(REPO_ROOT, 'tools/rl_dogfight/runs/unified_ffa_v6/unified_ffa_weights.json');
const V7_UNIFIED_WEIGHTS_PATH = path.join(REPO_ROOT, 'tools/rl_dogfight/runs/unified_ffa_v7/unified_ffa_weights.json');
const V8_UNIFIED_WEIGHTS_PATH = path.join(REPO_ROOT, 'tools/rl_dogfight/runs/unified_ffa_v8/unified_ffa_weights.json');

const leagueWeightCache = new Map<string, { mtimeMs: number; runtime: UnifiedFfaRuntime }>();
function loadCachedUnifiedWeights(filePath: string): UnifiedFfaRuntime | undefined {
    try {
        if (!fs.existsSync(filePath)) return undefined;
        const st = fs.statSync(filePath);
        const cached = leagueWeightCache.get(filePath);
        if (cached && cached.mtimeMs === st.mtimeMs) return cached.runtime;
        const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as UnifiedFfaWeightsJson;
        const rt = loadUnifiedFfaWeights(raw);
        if (rt) {
            if (leagueWeightCache.size > 32) leagueWeightCache.clear();
            leagueWeightCache.set(filePath, { mtimeMs: st.mtimeMs, runtime: rt });
        }
        return rt;
    } catch {
        return undefined;
    }
}

function mulberry32(seed: number): () => number {
    let s = seed >>> 0;
    return () => {
        s = (s + 0x6D2B79F5) >>> 0;
        let t = Math.imul(s ^ (s >>> 15), 1 | s);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function clamp(v: number, lo: number, hi: number): number {
    return v < lo ? lo : v > hi ? hi : v;
}

function wrapAngle(rad: number): number {
    let a = rad % (2 * Math.PI);
    if (a > Math.PI) a -= 2 * Math.PI;
    if (a < -Math.PI) a += 2 * Math.PI;
    return a;
}

function randn(rng: () => number): number {
    const u1 = Math.max(1e-7, rng());
    const u2 = rng();
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

function hullCumulativeCost(tier: number): number {
    let total = 0;
    for (let t = 0; t < tier; t++) total += upgradeCostForTier(t);
    return total;
}

function worthLog(worth: number): number {
    return Math.log1p(Math.max(0, worth) / 25_000);
}

function loadOptionalDogfight(filePath: string): DogfightMlpRuntime | undefined {
    try {
        if (!fs.existsSync(filePath)) return undefined;
        const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as DogfightMlpWeightsJson;
        return loadDogfightWeights(raw);
    } catch {
        return undefined;
    }
}

function reloadBaselineBrains(): {
    r224?: DogfightMlpRuntime;
    ste?: DogfightMlpRuntime;
} {
    try {
        if (fs.existsSync(DOGFIGHT_WEIGHTS_PATH)) {
            const raw = JSON.parse(fs.readFileSync(DOGFIGHT_WEIGHTS_PATH, 'utf8')) as DogfightMlpWeightsJson;
            const loaded = loadDogfightWeights(raw);
            if (loaded) setDogfightWeights(loaded);
        }
    } catch { /* ignore */ }
    try {
        if (fs.existsSync(MINER_WEIGHTS_PATH)) {
            const raw = JSON.parse(fs.readFileSync(MINER_WEIGHTS_PATH, 'utf8')) as MinerMlpWeightsJson;
            const loaded = loadMinerWeights(raw);
            if (loaded) setMinerWeights(loaded);
        }
    } catch { /* ignore */ }
    try {
        if (fs.existsSync(MACRO_WEIGHTS_PATH)) {
            const raw = JSON.parse(fs.readFileSync(MACRO_WEIGHTS_PATH, 'utf8')) as MacroPolicyWeightsJson;
            const loaded = loadMacroPolicyWeights(raw);
            if (loaded) setMacroPolicyWeights(loaded);
        }
    } catch { /* ignore */ }
    let v3Unified: UnifiedFfaRuntime | undefined;
    let v6Unified: UnifiedFfaRuntime | undefined;
    let v7Unified: UnifiedFfaRuntime | undefined;
    let v8Unified: UnifiedFfaRuntime | undefined;
    try {
        if (fs.existsSync(V3_UNIFIED_WEIGHTS_PATH)) {
            const raw = JSON.parse(fs.readFileSync(V3_UNIFIED_WEIGHTS_PATH, 'utf8')) as UnifiedFfaWeightsJson;
            v3Unified = loadUnifiedFfaWeights(raw);
        }
    } catch { /* ignore */ }
    try {
        if (fs.existsSync(V6_UNIFIED_WEIGHTS_PATH)) {
            const raw = JSON.parse(fs.readFileSync(V6_UNIFIED_WEIGHTS_PATH, 'utf8')) as UnifiedFfaWeightsJson;
            v6Unified = loadUnifiedFfaWeights(raw);
        }
    } catch { /* ignore */ }
    try {
        if (fs.existsSync(V7_UNIFIED_WEIGHTS_PATH)) {
            const raw = JSON.parse(fs.readFileSync(V7_UNIFIED_WEIGHTS_PATH, 'utf8')) as UnifiedFfaWeightsJson;
            v7Unified = loadUnifiedFfaWeights(raw);
        }
    } catch { /* ignore */ }
    try {
        if (fs.existsSync(V8_UNIFIED_WEIGHTS_PATH)) {
            const raw = JSON.parse(fs.readFileSync(V8_UNIFIED_WEIGHTS_PATH, 'utf8')) as UnifiedFfaWeightsJson;
            v8Unified = loadUnifiedFfaWeights(raw);
        }
    } catch { /* ignore */ }
    return {
        r224: loadOptionalDogfight(R224_WEIGHTS_PATH),
        ste: loadOptionalDogfight(STE_WEIGHTS_PATH),
        v3Unified,
        v6Unified,
        v7Unified,
        v8Unified,
    };
}

interface FlightRec {
    obs: Float32Array;
    gruBefore: Float32Array;
    rawLogits: Float32Array;
    sampledAct: Float32Array;
    rew: number;
    dtSec: number;
    done: number;
    isNewEp: number;
    intent: number;
    intentResel: number;
    timeMs: number;
}

interface DockRec {
    gruHidden: Float32Array;
    dockObs: Float32Array;
    act: number;
    oldProb: number;
    rew: number;
    dtSec: number;
    done: number;
    flightIdx: number;
    timeMs: number;
}

interface ShopRec {
    gruHidden: Float32Array;
    numCands: number;
    candFeats: Float32Array; // MAX_SHOP_CANDS * SHOPPER_FEAT_DIM
    actIdx: number;
    oldLogp: number;
    rew: number;
    dtSec: number;
    done: number;
    flightIdx: number;
    timeMs: number;
}

interface BotTraj {
    flight: FlightRec[];
    flatFlight?: Float32Array;
    flatFlightCap: number;
    flatFlightCount: number;
    flatFlightStride: number;
    dock: DockRec[];
    shop: ShopRec[];
    lastWorthLog: number;
    lastHullVal: number;
    lastTier: number;
    lastOutfits: number;
    lastKills: number;
    lastDeaths: number;
    lastHpRatio: number;
    lastScratchPhi: number;
    lastPortWarn: boolean;
    lastPortAggro: boolean;
    lastEntityUuid: string;
    lastFlightTimeMs: number;
    lastDockEvalMs: number;
    lastDockAct: number;
    lastDockFlightIdx: number;
    pendingNewEp: boolean;
}

function makeBotTraj(flatFlightStride = 0, initCap = 0): BotTraj {
    return {
        flight: [],
        flatFlight: flatFlightStride > 0 && initCap > 0
            ? new Float32Array(flatFlightStride * initCap)
            : undefined,
        flatFlightCap: initCap,
        flatFlightCount: 0,
        flatFlightStride,
        dock: [],
        shop: [],
        lastWorthLog: 0,
        lastHullVal: 10_000,
        lastTier: 0,
        lastOutfits: 0,
        lastKills: 0,
        lastDeaths: 0,
        lastHpRatio: 1,
        lastScratchPhi: 0,
        lastPortWarn: false,
        lastPortAggro: false,
        lastEntityUuid: '',
        lastFlightTimeMs: -Infinity,
        lastDockEvalMs: -Infinity,
        lastDockAct: 0,
        lastDockFlightIdx: -2,
        pendingNewEp: true,
    };
}

function ensureFlatFlightCap(tr: BotTraj, needCount: number): Float32Array {
    if (!tr.flatFlight || needCount > tr.flatFlightCap) {
        const nextCap = Math.max(needCount, Math.max(1024, tr.flatFlightCap * 2));
        const next = new Float32Array(nextCap * tr.flatFlightStride);
        if (tr.flatFlight && tr.flatFlightCount > 0) {
            next.set(tr.flatFlight.subarray(0, tr.flatFlightCount * tr.flatFlightStride));
        }
        tr.flatFlight = next;
        tr.flatFlightCap = nextCap;
    }
    return tr.flatFlight;
}

function trajFlightLen(tr: BotTraj): number {
    return tr.flatFlightStride > 0 ? tr.flatFlightCount : tr.flight.length;
}

function writeBinaryDataset(
    outBinPath: string,
    botTrajs: Iterable<BotTraj>,
    gruH: number = UNIFIED_GRU_H,
    obsDim: number = UNIFIED_OBS_DIM,
    actDim: number = UNIFIED_FLIGHT_ACT_DIM,
    shopDim: number = SHOPPER_FEAT_DIM,
    maxShopCands: number = MAX_SHOP_CANDS,
    fp16Obs = false,
): { flightN: number; dockN: number; shopN: number } {
    const trajList = [...botTrajs];
    let flightN = 0;
    const allDock: DockRec[] = [];
    const allShop: ShopRec[] = [];

    for (let t = 0; t < trajList.length; t++) {
        const tr = trajList[t]!;
        const baseFlightIdx = flightN;
        flightN += trajFlightLen(tr);
        for (let i = 0; i < tr.dock.length; i++) {
            const d = tr.dock[i]!;
            d.flightIdx = d.flightIdx >= 0 ? baseFlightIdx + d.flightIdx : -1;
            allDock.push(d);
        }
        for (let i = 0; i < tr.shop.length; i++) {
            const s = tr.shop[i]!;
            s.flightIdx = s.flightIdx >= 0 ? baseFlightIdx + s.flightIdx : -1;
            allShop.push(s);
        }
    }

    const dockN = allDock.length;
    const shopN = allShop.length;

    const flightStride = obsDim + gruH + actDim + actDim + 8;
    const flightTailStride = gruH + actDim + actDim + 8;
    const dockStride = gruH + DOCK_WAIT_OBS_DIM + 6;
    const shopStride = gruH + maxShopCands * shopDim + 8;

    const headerBytes = 10 * 4;
    if (fp16Obs) {
        // FORMAT_VER = 3: Split fp16 flight_obs [flightN, obsDim] (2x smaller I/O & PCIe!)
        // followed by 4-byte-aligned fp32 flight_tail [flightN, tailStride] + dock + shop.
        const obsBytesRaw = flightN * obsDim * 2;
        const obsBytesAligned = (obsBytesRaw + 3) & ~3;
        const tailAndRestFloats = flightN * flightTailStride + dockN * dockStride + shopN * shopStride;
        const buf = Buffer.allocUnsafe(headerBytes + obsBytesAligned + tailAndRestFloats * 4);
        const hdr = new Int32Array(buf.buffer, buf.byteOffset, 10);
        hdr[0] = MAGIC;
        hdr[1] = FORMAT_VER_FP16_OBS;
        hdr[2] = flightN;
        hdr[3] = dockN;
        hdr[4] = shopN;
        hdr[5] = obsDim;
        hdr[6] = gruH;
        hdr[7] = actDim;
        hdr[8] = maxShopCands;
        hdr[9] = shopDim;

        const u16Obs = new Uint16Array(buf.buffer, buf.byteOffset + headerBytes, flightN * obsDim);
        const f32 = new Float32Array(buf.buffer, buf.byteOffset + headerBytes + obsBytesAligned, tailAndRestFloats);
        let obsOff = 0;
        let off = 0;
        for (let t = 0; t < trajList.length; t++) {
            const tr = trajList[t]!;
            if (tr.flatFlightStride === flightStride && tr.flatFlight && tr.flatFlightCount > 0) {
                const src = tr.flatFlight;
                const nRows = tr.flatFlightCount;
                for (let r = 0; r < nRows; r++) {
                    const rowBase = r * flightStride;
                    for (let c = 0; c < obsDim; c++) {
                        u16Obs[obsOff++] = float32ToFloat16Bits(src[rowBase + c]!);
                    }
                    const tailBase = rowBase + obsDim;
                    for (let c = 0; c < flightTailStride; c++) {
                        f32[off++] = src[tailBase + c]!;
                    }
                }
            } else {
                for (let i = 0; i < tr.flight.length; i++) {
                    const r = tr.flight[i]!;
                    for (let c = 0; c < obsDim; c++) {
                        u16Obs[obsOff++] = float32ToFloat16Bits(r.obs[c]!);
                    }
                    f32.set(r.gruBefore.length === gruH ? r.gruBefore : r.gruBefore.subarray(0, gruH), off); off += gruH;
                    f32.set(r.rawLogits.length === actDim ? r.rawLogits : r.rawLogits.subarray(0, actDim), off); off += actDim;
                    f32.set(r.sampledAct.length === actDim ? r.sampledAct : r.sampledAct.subarray(0, actDim), off); off += actDim;
                    f32[off++] = r.rew;
                    f32[off++] = r.dtSec;
                    f32[off++] = r.done;
                    f32[off++] = r.isNewEp;
                    f32[off++] = r.intent;
                    f32[off++] = r.intentResel;
                    f32[off++] = 4;
                    f32[off++] = 0;
                }
            }
        }
        for (let i = 0; i < dockN; i++) {
            const d = allDock[i]!;
            f32.set(d.gruHidden.length === gruH ? d.gruHidden : d.gruHidden.subarray(0, gruH), off); off += gruH;
            f32.set(d.dockObs, off); off += DOCK_WAIT_OBS_DIM;
            f32[off++] = d.act;
            f32[off++] = d.oldProb;
            f32[off++] = d.rew;
            f32[off++] = d.dtSec;
            f32[off++] = d.done;
            f32[off++] = d.flightIdx;
        }
        for (let i = 0; i < shopN; i++) {
            const s = allShop[i]!;
            f32.set(s.gruHidden.length === gruH ? s.gruHidden : s.gruHidden.subarray(0, gruH), off); off += gruH;
            f32.set(s.candFeats, off); off += maxShopCands * shopDim;
            f32[off++] = s.numCands;
            f32[off++] = s.actIdx;
            f32[off++] = s.oldLogp;
            f32[off++] = s.rew;
            f32[off++] = s.dtSec;
            f32[off++] = s.done;
            f32[off++] = s.flightIdx;
            f32[off++] = 0;
        }
        fs.mkdirSync(path.dirname(outBinPath), { recursive: true });
        fs.writeFileSync(outBinPath, buf);
        return { flightN, dockN, shopN };
    }

    const totalFloats = flightN * flightStride + dockN * dockStride + shopN * shopStride;
    const buf = Buffer.allocUnsafe(headerBytes + totalFloats * 4);
    const hdr = new Int32Array(buf.buffer, buf.byteOffset, 10);
    hdr[0] = MAGIC;
    hdr[1] = FORMAT_VER;
    hdr[2] = flightN;
    hdr[3] = dockN;
    hdr[4] = shopN;
    hdr[5] = obsDim;
    hdr[6] = gruH;
    hdr[7] = actDim;
    hdr[8] = maxShopCands;
    hdr[9] = shopDim;

    const f32 = new Float32Array(buf.buffer, buf.byteOffset + headerBytes, totalFloats);
    let off = 0;
    for (let t = 0; t < trajList.length; t++) {
        const tr = trajList[t]!;
        if (tr.flatFlightStride === flightStride && tr.flatFlight && tr.flatFlightCount > 0) {
            const nFloats = tr.flatFlightCount * flightStride;
            f32.set(tr.flatFlight.subarray(0, nFloats), off);
            off += nFloats;
        } else {
            for (let i = 0; i < tr.flight.length; i++) {
                const r = tr.flight[i]!;
                f32.set(r.obs.length === obsDim ? r.obs : r.obs.subarray(0, obsDim), off); off += obsDim;
                f32.set(r.gruBefore.length === gruH ? r.gruBefore : r.gruBefore.subarray(0, gruH), off); off += gruH;
                f32.set(r.rawLogits.length === actDim ? r.rawLogits : r.rawLogits.subarray(0, actDim), off); off += actDim;
                f32.set(r.sampledAct.length === actDim ? r.sampledAct : r.sampledAct.subarray(0, actDim), off); off += actDim;
                f32[off++] = r.rew;
                f32[off++] = r.dtSec;
                f32[off++] = r.done;
                f32[off++] = r.isNewEp;
                f32[off++] = r.intent;
                f32[off++] = r.intentResel;
                f32[off++] = 4; // tgtSlot default (none)
                f32[off++] = 0; // tgtActive default
            }
        }
    }
    for (let i = 0; i < dockN; i++) {
        const d = allDock[i]!;
        f32.set(d.gruHidden.length === gruH ? d.gruHidden : d.gruHidden.subarray(0, gruH), off); off += gruH;
        f32.set(d.dockObs, off); off += DOCK_WAIT_OBS_DIM;
        f32[off++] = d.act;
        f32[off++] = d.oldProb;
        f32[off++] = d.rew;
        f32[off++] = d.dtSec;
        f32[off++] = d.done;
        f32[off++] = d.flightIdx;
    }
    for (let i = 0; i < shopN; i++) {
        const s = allShop[i]!;
        f32.set(s.gruHidden.length === gruH ? s.gruHidden : s.gruHidden.subarray(0, gruH), off); off += gruH;
        f32.set(s.candFeats, off); off += maxShopCands * shopDim;
        f32[off++] = s.numCands;
        f32[off++] = s.actIdx;
        f32[off++] = s.oldLogp;
        f32[off++] = s.rew;
        f32[off++] = s.dtSec;
        f32[off++] = s.done;
        f32[off++] = s.flightIdx;
        f32[off++] = 0;
    }

    void FLIGHT_STRIDE;
    void DOCK_STRIDE;
    void SHOP_STRIDE;
    void UNIFIED_V12_OBS_DIM;
    void UNIFIED_V12_FLIGHT_ACT_DIM;
    void UNIFIED_V12_SHOP_FEAT_DIM;
    fs.mkdirSync(path.dirname(outBinPath), { recursive: true });
    fs.writeFileSync(outBinPath, buf);
    return { flightN, dockN, shopN };
}

function summarizeRosterGroup(
    sim: Awaited<ReturnType<typeof createHeadlessConquestSim>>,
    botIds: ReadonlySet<string>,
    killCounts: ReadonlyMap<string, number>,
    deathCounts: ReadonlyMap<string, number>,
): {
    count: number;
    avgScore: number;
    avgWorth: number;
    avgTier: number;
    maxTier: number;
    avgKills: number;
    avgDeaths: number;
    kd: number;
    win: number;
    top3: number;
} {
    const roster = sim.matchController.getRoster();
    const liveMap = new Map<string, number>();
    for (const lb of sim.getLiveBots()) {
        const bs = lb.entity.components.get(ConquestBotComponent);
        if (!bs?.botId) continue;
        let cv = 0;
        if (bs.carriedCargo) {
            for (const c of bs.carriedCargo) cv += c.tons * conquestCargoUnitPrice(c.commodity);
        }
        liveMap.set(bs.botId, cv);
    }

    const scored = roster.map(rb => {
        const kills = killCounts.get(rb.botId) ?? (rb.kills ?? 0);
        const deaths = deathCounts.get(rb.botId) ?? (rb.deaths ?? 0);
        let outfitVal = 0;
        if (rb.ownedOutfits) {
            for (const [oid, cnt] of Object.entries(rb.ownedOutfits)) {
                if (cnt <= 0) continue;
                const op = sim.gameData.data.Outfit.getCached?.(oid)?.price;
                outfitVal += cnt * (op && op > 0 ? op : 28_000);
            }
        }
        const shipData = rb.shipId ? sim.gameData.data.Ship.getCached?.(rb.shipId) : undefined;
        const hullVal = computeArenaHullValuation(rb.shipId, shipData, rb.tier);
        const cargo = liveMap.get(rb.botId) ?? 0;
        const worth = rb.gatheredCredits + cargo + hullVal + outfitVal;
        // Pure non-hackable Net-Worth score (strictly monotonic in worth; scale-invariant across Shuttles & Capitals!)
        const score = Math.round(worthLog(worth) * 500);
        return { botId: rb.botId, score, worth, tier: rb.tier, kills, deaths };
    });
    scored.sort((a, b) => b.worth - a.worth || b.score - a.score);

    let count = 0;
    let sumScore = 0;
    let sumWorth = 0;
    let sumTier = 0;
    let maxTier = 0;
    let sumKills = 0;
    let sumDeaths = 0;
    let win = 0;
    let top3 = 0;
    for (let rank = 0; rank < scored.length; rank++) {
        const row = scored[rank]!;
        if (!botIds.has(row.botId)) continue;
        count++;
        sumScore += row.score;
        sumWorth += row.worth;
        sumTier += row.tier;
        if (row.tier > maxTier) maxTier = row.tier;
        sumKills += row.kills;
        sumDeaths += row.deaths;
        if (rank === 0) win = 1;
        if (rank < 3) top3++;
    }
    const denom = Math.max(1, count);
    return {
        count,
        avgScore: sumScore / denom,
        avgWorth: sumWorth / denom,
        avgTier: sumTier / denom,
        maxTier,
        avgKills: sumKills / denom,
        avgDeaths: sumDeaths / denom,
        kd: sumKills / Math.max(1, sumDeaths),
        win,
        top3,
    };
}

// ── Mode 1: Record Live 3-Brain Champion Stack Teacher Demos (Phase 0) ──────

async function runRecordDemos(
    req: {
        seed?: number;
        durationSec?: number;
        outBinPath: string;
        r224Fraction?: number;
        teacherMode?: 'champion' | 'v3' | 'v3_v6_mix' | 'v7_v3_mix' | 'v8_v7_mix';
        teacherWeightsPath?: string;
    },
    retailGameData: MockGameData,
    hasRetail: boolean,
    baselines: { r224?: DogfightMlpRuntime; ste?: DogfightMlpRuntime; v3Unified?: UnifiedFfaRuntime; v6Unified?: UnifiedFfaRuntime; v7Unified?: UnifiedFfaRuntime; v8Unified?: UnifiedFfaRuntime },
): Promise<Record<string, unknown>> {
    const seed = req.seed ?? 101;
    const durationSec = req.durationSec ?? 240;
    const r224Frac = req.r224Fraction ?? 0.25;
    const rng = mulberry32(seed);
    let teacherUnified: UnifiedFfaRuntime | undefined;
    let teacherUnifiedB: UnifiedFfaRuntime | undefined;
    if (req.teacherMode === 'v3' || req.teacherMode === 'v3_v6_mix' || req.teacherMode === 'v7_v3_mix' || req.teacherMode === 'v8_v7_mix') {
        if (req.teacherWeightsPath && fs.existsSync(req.teacherWeightsPath)) {
            teacherUnified = loadUnifiedFfaWeights(JSON.parse(fs.readFileSync(req.teacherWeightsPath, 'utf8')) as UnifiedFfaWeightsJson);
        } else if (req.teacherMode === 'v8_v7_mix') {
            teacherUnified = baselines.v8Unified ?? baselines.v7Unified;
            teacherUnifiedB = baselines.v7Unified ?? baselines.v3Unified;
        } else if (req.teacherMode === 'v7_v3_mix') {
            teacherUnified = baselines.v7Unified ?? baselines.v3Unified;
            teacherUnifiedB = baselines.v3Unified;
        } else {
            teacherUnified = baselines.v3Unified;
        }
        if (req.teacherMode === 'v3_v6_mix') {
            teacherUnifiedB = baselines.v6Unified ?? baselines.v3Unified;
        }
    }

    setUnifiedFfaWeights(undefined);
    setUnifiedBrainHook(undefined);
    clearAllUnifiedBotCaches();
    setFfaMegaRlMode('always');
    clearBotIdAiBackendOverrides();

    const gameData = hasRetail ? retailGameData : buildConquestSimGameData();
    const sim = await createHeadlessConquestSim({
        ruleset: 'ffa_mega',
        initialAsteroidsPerSystem: 36,
        stepMs: 50,
        gameData,
        enableArenaProtection: true,
    });

    const roster = sim.matchController.getRoster();
    const trajs = new Map<string, BotTraj>();
    const allIds = new Set<string>();
    for (let i = 0; i < roster.length; i++) {
        const botId = roster[i]!.botId;
        allIds.add(botId);
        if (teacherUnified) {
            setBotIdUnifiedBrainOverride(botId, (teacherUnifiedB && i % 2 === 1) ? teacherUnifiedB : teacherUnified);
        } else {
            setBotIdAiModelOverride(botId, 'v4');
            if (baselines.r224 && rng() < r224Frac) {
                setBotIdDogfightWeightsOverride(botId, baselines.r224);
            }
        }
        trajs.set(botId, makeBotTraj());
    }

    const killCounts = new Map<string, number>();
    const deathCounts = new Map<string, number>();
    for (const [sysId, w] of sim.worlds) {
        w.addSystem(new System({
            name: `UnifiedDemoDeath_${sysId}`,
            events: [DeathEvent],
            args: [UUID, Optional(ShipComponent), Optional(ConquestBotComponent), Optional(LastAttackerComponent)] as const,
            step(_uid, ship, bot, lastAttacker) {
                if (!ship) return;
                if (bot) {
                    deathCounts.set(bot.botId, (deathCounts.get(bot.botId) ?? 0) + 1);
                    const tr = trajs.get(bot.botId);
                    if (tr) {
                        if (tr.flight.length > 0) tr.flight[tr.flight.length - 1]!.done = 1;
                        tr.pendingNewEp = true;
                    }
                }
                if (lastAttacker) {
                    const killerBot = w.entities.get(lastAttacker)?.components.get(ConquestBotComponent);
                    if (killerBot) {
                        killCounts.set(killerBot.botId, (killCounts.get(killerBot.botId) ?? 0) + 1);
                    }
                }
            },
        }));
    }

    if (teacherUnified) {
        // Iterated Distillation: record deterministic Unified Champion (e.g. UNI v3) paired with full OBS=344!
        setUnifiedBrainHook({
            recordFullObs344: true,
            onSelectIntent(_botId, intentLogits) {
                let best = 0;
                for (let i = 1; i < intentLogits.length; i++) {
                    if (intentLogits[i]! > intentLogits[best]!) best = i;
                }
                return best;
            },
            onFlightDecision(botId, obs, _gruBefore, rawLogits, actionsOut, intent, intentResel) {
                const tr = trajs.get(botId);
                if (!tr) return;
                const act = new Float32Array(UNIFIED_FLIGHT_ACT_DIM);
                act[0] = Math.tanh(rawLogits[0]!);
                actionsOut[0] = act[0]!;
                for (let i = 1; i < UNIFIED_FLIGHT_ACT_DIM; i++) {
                    const a = actionsOut[i]! >= 0.5 ? 1 : 0;
                    act[i] = a;
                    actionsOut[i] = a;
                }
                const dtSec = tr.lastFlightTimeMs === -Infinity
                    ? 0.05
                    : Math.max(0.05, (sim.nowMs - tr.lastFlightTimeMs) / 1000);
                tr.lastFlightTimeMs = sim.nowMs;
                tr.flight.push({
                    obs: new Float32Array(obs),
                    gruBefore: new Float32Array(UNIFIED_GRU_H),
                    rawLogits: new Float32Array(rawLogits),
                    sampledAct: act,
                    rew: 0,
                    dtSec,
                    done: 0,
                    isNewEp: tr.pendingNewEp ? 1 : 0,
                    intent,
                    intentResel: intentResel ? 1 : 0,
                    timeMs: sim.nowMs,
                });
                tr.pendingNewEp = false;
            },
            onDockDecision(botId, _gruHidden, dockObs, undockProb) {
                const prob = clamp(undockProb, 1e-4, 1 - 1e-4);
                const act = prob >= 0.5 ? 1 : 0;
                const tr = trajs.get(botId);
                if (tr && sim.nowMs - tr.lastDockEvalMs >= 500) {
                    tr.lastDockEvalMs = sim.nowMs;
                    tr.dock.push({
                        gruHidden: new Float32Array(UNIFIED_GRU_H),
                        dockObs: new Float32Array(dockObs),
                        act,
                        oldProb: prob,
                        rew: 0,
                        dtSec: 0.5,
                        done: 0,
                        flightIdx: tr.flight.length - 1,
                        timeMs: sim.nowMs,
                    });
                }
                return act === 1;
            },
            onShopDecision(botId, _gruHidden, candidateFeats, logits) {
                const numCands = logits.length;
                let best = 0;
                for (let i = 1; i < numCands; i++) {
                    if (logits[i]! > logits[best]!) best = i;
                }
                const tr = trajs.get(botId);
                if (tr && numCands >= 2) {
                    const c = Math.min(MAX_SHOP_CANDS, numCands);
                    const flat = new Float32Array(MAX_SHOP_CANDS * SHOPPER_FEAT_DIM);
                    for (let i = 0; i < c; i++) {
                        flat.set(candidateFeats[i]!, i * SHOPPER_FEAT_DIM);
                    }
                    tr.shop.push({
                        gruHidden: new Float32Array(UNIFIED_GRU_H),
                        numCands: c,
                        candFeats: flat,
                        actIdx: Math.min(best, c - 1),
                        oldLogp: 0,
                        rew: 0,
                        flightIdx: tr.flight.length - 1,
                        timeMs: sim.nowMs,
                    });
                }
                return best;
            },
        });
        const totalTicks = Math.round((durationSec * 1000) / 50);
        for (let step = 0; step < totalTicks; step++) {
            await sim.step(1);
        }
        setUnifiedBrainHook(undefined);
        clearBotIdAiBackendOverrides();
        const counts = writeBinaryDataset(req.outBinPath, trajs.values());
        const stats = summarizeRosterGroup(sim, allIds, killCounts, deathCounts);
        return { ok: true, mode: 'record_demos', ...counts, stats };
    }

    // Pending pre-step observations keyed by botId (paired with exact post-step teacher controls!)
    const pendingObs = new Map<string, { obs: Float32Array; botUuid: string; mode: string; worth: number; rotBefore: number }>();
    // Map teacher mode -> 5-way unified intent (0=gather, 1=haul_dock, 2=harvest, 3=attack, 4=retreat)
    const modeToIntent = (m: string): number => {
        switch (m) {
            case 'gather': return 0;
            case 'haul': return 1;
            case 'harvest': return 2;
            case 'attack': return 3;
            case 'retreat': return 4;
            default: return 0;
        }
    };

    setUnifiedTeacherRecorder((sample) => {
        pendingObs.set(sample.botId, {
            obs: new Float32Array(sample.obs),
            botUuid: sample.botUuid,
            mode: sample.mode,
            worth: sample.totalNetWorth,
            rotBefore: sample.movement.rotation.angle,
        });
    });

    // Capture teacher Dock & Shop decisions cleanly using MacroTrainingHook (deterministic argmax!)
    setMacroTrainingHook({
        onModeDecision(_botId, _obs, validMask, logits) {
            let best = 0;
            let bestV = -Infinity;
            for (let i = 0; i < logits.length; i++) {
                if (((validMask >>> i) & 1) !== 0 && logits[i]! > bestV) {
                    bestV = logits[i]!;
                    best = i;
                }
            }
            return best;
        },
        onDockDecision(botId, dockObs, logit) {
            const prob = 1 / (1 + Math.exp(-clamp(logit, -15, 15)));
            const act = prob >= 0.5 ? 1 : 0;
            if (botId) {
                const tr = trajs.get(botId);
                if (tr && sim.nowMs - tr.lastDockEvalMs >= 500) {
                    tr.lastDockEvalMs = sim.nowMs;
                    tr.dock.push({
                        gruHidden: new Float32Array(UNIFIED_GRU_H),
                        dockObs: new Float32Array(dockObs),
                        act,
                        oldProb: prob,
                        rew: 0,
                        dtSec: 0.5,
                        done: 0,
                        flightIdx: tr.flight.length - 1,
                        timeMs: sim.nowMs,
                    });
                }
            }
            return act;
        },
        onShopDecision(botId, candidateFeats, scores) {
            let best = 0;
            for (let i = 1; i < scores.length; i++) {
                if (scores[i]! > scores[best]!) best = i;
            }
            if (botId && candidateFeats.length > 1) {
                const tr = trajs.get(botId);
                if (tr) {
                    const nC = Math.min(MAX_SHOP_CANDS, candidateFeats.length);
                    const flat = new Float32Array(MAX_SHOP_CANDS * SHOPPER_FEAT_DIM);
                    for (let c = 0; c < nC; c++) {
                        flat.set(candidateFeats[c]!, c * SHOPPER_FEAT_DIM);
                    }
                    tr.shop.push({
                        gruHidden: new Float32Array(UNIFIED_GRU_H),
                        numCands: nC,
                        candFeats: flat,
                        actIdx: Math.min(nC - 1, best),
                        oldLogp: 0,
                        rew: 0,
                        dtSec: 0,
                        done: 0,
                        flightIdx: tr.flight.length - 1,
                        timeMs: sim.nowMs,
                    });
                }
            }
            return best;
        },
    });

    const totalTicks = Math.round((durationSec * 1000) / 50);
    for (let step = 0; step < totalTicks; step++) {
        pendingObs.clear();
        await sim.step(1);

        if (pendingObs.size > 0) {
            for (const lb of sim.getLiveBots()) {
                const bs = lb.entity.components.get(ConquestBotComponent);
                if (!bs?.botId) continue;
                const pend = pendingObs.get(bs.botId);
                if (!pend) continue;
                const tr = trajs.get(bs.botId);
                if (!tr) continue;

                const mov = lb.entity.components.get(MovementStateComponent);
                if (!mov) continue;
                const phys = lb.entity.components.get(MovementPhysicsComponent);
                const weps = lb.entity.components.get(WeaponsStateComponent);
                const turnRate = Math.max(0.5, phys?.turnRate ?? 2.6);

                let turn = 0;
                const brake = mov.turnBack ? 1 : 0;
                if (!mov.turnBack) {
                    const tt = mov.turnTo;
                    if (tt && typeof tt === 'object' && typeof tt.angle === 'number') {
                        const dAng = wrapAngle(tt.angle - mov.rotation.angle);
                        turn = clamp(dAng / (turnRate * 0.05), -1, 1);
                    } else if (typeof tt === 'string') {
                        const w = sim.worlds.get(lb.systemId);
                        const tPos = w?.entities.get(tt)?.components.get(MovementStateComponent)?.position;
                        if (tPos) {
                            const dx = tPos.x - mov.position.x;
                            const dy = tPos.y - mov.position.y;
                            const dAng = wrapAngle(Math.atan2(dx, -dy) - mov.rotation.angle);
                            turn = clamp(dAng / (turnRate * 0.05), -1, 1);
                        } else {
                            turn = clamp(mov.turning, -1, 1);
                        }
                    } else {
                        turn = clamp(mov.turning, -1, 1);
                    }
                    if (!Number.isFinite(turn)) turn = 0;
                }
                const thrust = mov.accelerating > 0.25 ? 1 : 0;

                let firePri = 0;
                let fireSec = 0;
                if (weps) {
                    for (const [wId, wState] of weps) {
                        if (!wState.firing || wState.count <= 0) continue;
                        const wData = gameData.data.Weapon.getCached(wId);
                        if (!wData || wData.type === 'BayWeaponData') continue;
                        const tier = classifyWeaponOrdnanceTier(wData);
                        if (tier === 'light-secondary' || tier === 'heavy-secondary') fireSec = 1;
                        else if (tier === 'primary') firePri = 1;
                    }
                }
                const isLanding = Boolean(lb.entity.components.get(LandingStateComponent)?.phase === 'descending');
                const isHarvesting = Boolean(lb.entity.components.get(HarvestBeamStateComponent)?.active);
                const wantDockInZone = (pend.mode === 'haul' || pend.mode === 'retreat')
                    && (pend.obs[31]! > 0.5 || pend.obs[38]! > 0.5);
                const landOrHarv = (isLanding || isHarvesting || wantDockInZone) ? 1 : 0;

                const dtSec = tr.lastFlightTimeMs === -Infinity
                    ? 0.05
                    : Math.max(0.05, (sim.nowMs - tr.lastFlightTimeMs) / 1000);
                tr.lastFlightTimeMs = sim.nowMs;

                const intentCode = modeToIntent(pend.mode);
                const meta = new Float32Array(UNIFIED_FLIGHT_ACT_DIM);
                meta[0] = intentCode;
                meta[1] = worthLog(pend.worth);
                const act = new Float32Array(UNIFIED_FLIGHT_ACT_DIM);
                act[0] = turn;
                act[1] = thrust;
                act[2] = brake;
                act[3] = firePri;
                act[4] = fireSec;
                act[5] = landOrHarv;

                tr.flight.push({
                    obs: pend.obs,
                    gruBefore: new Float32Array(UNIFIED_GRU_H),
                    rawLogits: meta,
                    sampledAct: act,
                    rew: 0,
                    dtSec,
                    done: 0,
                    isNewEp: tr.pendingNewEp ? 1 : 0,
                    intent: intentCode,
                    intentResel: 1,
                    timeMs: sim.nowMs,
                });
                tr.pendingNewEp = false;
            }
        }
    }

    setUnifiedTeacherRecorder(undefined);
    setMacroTrainingHook(undefined);
    clearBotIdAiBackendOverrides();

    // Tag final score onto rawLogits[2] so Python can weight top trajectories if desired!
    const rosterFinal = sim.matchController.getRoster();
    for (const rb of rosterFinal) {
        const tr = trajs.get(rb.botId);
        if (!tr) continue;
        const shipData = rb.shipId ? sim.gameData.data.Ship.getCached?.(rb.shipId) : undefined;
        const hullVal = computeArenaHullValuation(rb.shipId, shipData, rb.tier);
        let outfitVal = 0;
        if (rb.ownedOutfits) {
            for (const [oid, cnt] of Object.entries(rb.ownedOutfits)) {
                if (cnt <= 0) continue;
                const op = sim.gameData.data.Outfit.getCached?.(oid)?.price;
                outfitVal += cnt * (op && op > 0 ? op : 28_000);
            }
        }
        const sc = Math.round(worthLog(rb.gatheredCredits + hullVal + outfitVal) * 500);
        for (let i = 0; i < tr.flight.length; i++) tr.flight[i]!.rawLogits[2] = sc;
    }

    const counts = writeBinaryDataset(req.outBinPath, trajs.values());
    const stats = summarizeRosterGroup(sim, allIds, killCounts, deathCounts);
    return { ok: true, mode: 'record_demos', ...counts, stats };
}

// ── Mode 2: Phase 1 Joint Full-Game PPO Rollout ─────────────────────────────

interface MidgameWarshipPreset {
    readonly shipId: string;
    readonly tier: number;
    readonly credits: number;
    readonly outfits?: Readonly<Record<string, number>>;
}

// 100% real-retail Sol Faction Hub warships across all 6 factions (Federation, Auroran, Polaris, Pirate, Rebel, Sigma)
const MIDGAME_WARSHIP_PRESETS: readonly MidgameWarshipPreset[] = [
    // Tier 1-2 Light Fighters, Haulers & Miners
    { shipId: 'nova:129', tier: 1, credits: 55_000, outfits: { 'nova:188': 1 } },                          // Heavy Shuttle + Pod
    { shipId: 'nova:167', tier: 2, credits: 95_000, outfits: { 'nova:188': 1 } },                          // Viper
    { shipId: 'nova:144', tier: 2, credits: 110_000, outfits: { 'nova:188': 1 } },                         // Fed Viper
    { shipId: 'nova:166', tier: 2, credits: 115_000, outfits: { 'nova:188': 1 } },                         // Pirate Viper
    { shipId: 'nova:177', tier: 2, credits: 120_000, outfits: { 'nova:188': 1 } },                         // Rebel Viper
    { shipId: 'nova:136', tier: 2, credits: 125_000, outfits: { 'nova:188': 1 } },                         // Terrapin (125t hauler)
    { shipId: 'nova:379', tier: 2, credits: 125_000, outfits: { 'nova:188': 1 } },                         // Asteroid Miner (100t + 4 lasers)
    { shipId: 'nova:155', tier: 2, credits: 135_000, outfits: { 'nova:188': 1 } },                         // Auroran Firebird
    { shipId: 'nova:156', tier: 2, credits: 135_000, outfits: { 'nova:188': 1 } },                         // Auroran Phoenix
    // Tier 3-4 Heavy Fighters, Gunships & Corvettes
    { shipId: 'nova:135', tier: 3, credits: 180_000, outfits: { 'nova:188': 1 } },                         // Lightning
    { shipId: 'nova:161', tier: 3, credits: 190_000, outfits: { 'nova:188': 1 } },                         // Polaris Manta
    { shipId: 'nova:157', tier: 3, credits: 210_000, outfits: { 'nova:188': 1 } },                         // Thunderhead
    { shipId: 'nova:274', tier: 3, credits: 210_000, outfits: { 'nova:188': 1 } },                         // Rebel Lightning
    { shipId: 'nova:137', tier: 4, credits: 260_000, outfits: { 'nova:188': 1 } },                         // Valkyrie
    { shipId: 'nova:179', tier: 4, credits: 270_000, outfits: { 'nova:188': 1 } },                         // Rebel Valkyrie
    { shipId: 'nova:149', tier: 4, credits: 300_000, outfits: { 'nova:188': 1 } },                         // Pirate Valkyrie
    { shipId: 'nova:152', tier: 4, credits: 280_000, outfits: { 'nova:188': 1 } },                         // Auroran Abomination
    { shipId: 'nova:142', tier: 4, credits: 310_000, outfits: { 'nova:188': 1 } },                         // Fed Patrol Boat
    // Tier 5-7 Heavy Warships, Cruisers, Cloaked Ships & Capital Carriers
    { shipId: 'nova:133', tier: 5, credits: 420_000, outfits: { 'nova:188': 1, 'nova:211': 1 } },          // Starbridge + Fed Cloak
    { shipId: 'nova:178', tier: 5, credits: 420_000, outfits: { 'nova:188': 1 } },                         // Rebel Starbridge
    { shipId: 'nova:148', tier: 5, credits: 440_000, outfits: { 'nova:188': 1 } },                         // Pirate Starbridge
    { shipId: 'nova:140', tier: 5, credits: 460_000, outfits: { 'nova:188': 1 } },                         // IDA Frigate
    { shipId: 'nova:165', tier: 5, credits: 460_000, outfits: { 'nova:188': 1 } },                         // Mod Starbridge
    { shipId: 'nova:163', tier: 5, credits: 520_000, outfits: { 'nova:188': 1, 'nova:268': 1 } },          // Polaris Striker + Cloak Organ
    { shipId: 'nova:159', tier: 5, credits: 560_000, outfits: { 'nova:188': 1, 'nova:268': 1 } },          // Polaris Dragon + Cloak Organ
    { shipId: 'nova:141', tier: 6, credits: 700_000, outfits: { 'nova:188': 1 } },                         // Fed Destroyer
    { shipId: 'nova:181', tier: 6, credits: 700_000, outfits: { 'nova:188': 1 } },                         // Rebel Destroyer
    { shipId: 'nova:154', tier: 6, credits: 700_000, outfits: { 'nova:188': 1 } },                         // Aurora Cruiser
    { shipId: 'nova:158', tier: 5, credits: 700_000, outfits: { 'nova:188': 1, 'nova:268': 1 } },          // Polaris Arachnid + Cloak Organ
    { shipId: 'nova:256', tier: 4, credits: 500_000, outfits: { 'nova:188': 1, 'nova:268': 1 } },          // Polaris Zephyr + Cloak Organ (armed; replaces unarmed Cambrian!)
    { shipId: 'nova:162', tier: 7, credits: 1_100_000, outfits: { 'nova:188': 1, 'nova:268': 1 } },        // Polaris Scarab + Cloak Organ
    { shipId: 'nova:143', tier: 7, credits: 1_200_000, outfits: { 'nova:188': 1 } },                       // Fed Carrier (Fighter Bays + Turrets)
    { shipId: 'nova:153', tier: 7, credits: 1_200_000, outfits: { 'nova:188': 1 } },                       // Aurora Carrier (Fighter Bays + Railguns)
    { shipId: 'nova:147', tier: 7, credits: 1_200_000, outfits: { 'nova:188': 1 } },                       // Pirate Carrier (Fighter Bays + Heavy Turrets)
];

// High-intensity Close-Quarters Warship Skirmish presets (adds real-retail Vell-os Dart/Arrow/Javelin + cloaked warships!)
const SKIRMISH_WARSHIP_PRESETS: readonly MidgameWarshipPreset[] = [
    ...MIDGAME_WARSHIP_PRESETS.slice(9),
    { shipId: 'nova:173', tier: 4, credits: 250_000, outfits: { 'nova:188': 1 } },                                            // Vell-os Dart
    { shipId: 'nova:174', tier: 6, credits: 550_000, outfits: { 'nova:188': 1 } },                                            // Vell-os Arrow
    { shipId: 'nova:175', tier: 7, credits: 1_200_000, outfits: { 'nova:188': 1, 'nova:224': 1, 'nova:336': 1, 'nova:226': 3 } }, // Vell-os Javelin
];

// Endgame Capital & Full-Arsenal Outfitting presets (1.5M-12.5M liquid credits -> 10M-50M Capitals, Vell-os Javelin, heavy faction loadouts!)
const ENDGAME_CAPITAL_PRESETS: readonly MidgameWarshipPreset[] = [
    // Tier 5-6 Warships saving / upgrading into 7M-15M Capitals & Vell-os Arrow/Javelin
    { shipId: 'nova:133', tier: 3, credits: 2_200_000, outfits: { 'nova:188': 1 } },                          // Starbridge (2.2M liquid)
    { shipId: 'nova:140', tier: 5, credits: 3_200_000, outfits: { 'nova:188': 1 } },                          // IDA Frigate (3.2M -> Vell-os Arrow / Destroyer / Rebel Dragon)
    { shipId: 'nova:159', tier: 6, credits: 3_800_000, outfits: { 'nova:188': 1, 'nova:268': 1 } },           // Polaris Dragon + Cloak (3.8M -> Scarab/Raven)
    { shipId: 'nova:141', tier: 6, credits: 4_800_000, outfits: { 'nova:188': 1 } },                          // Fed Destroyer (4.8M -> outfitting or saving to 12M Carrier!)
    { shipId: 'nova:154', tier: 5, credits: 5_500_000, outfits: { 'nova:188': 1 } },                          // Aurora Cruiser (5.5M -> Railguns/FPB or saving to 12M/14M!)
    { shipId: 'nova:181', tier: 6, credits: 6_200_000, outfits: { 'nova:188': 1 } },                          // Rebel Destroyer (6.2M -> heavy outfits or saving!)
    { shipId: 'nova:158', tier: 5, credits: 7_800_000, outfits: { 'nova:188': 1, 'nova:268': 1 } },           // Polaris Arachnid + Cloak (7.8M -> Scarab/Raven/Vell-os Javelin!)
    { shipId: 'nova:180', tier: 7, credits: 8_500_000, outfits: { 'nova:188': 1 } },                          // Rebel Dragon (8.5M -> 10M-15M capital!)
    { shipId: 'nova:162', tier: 7, credits: 9_800_000, outfits: { 'nova:188': 1, 'nova:268': 1 } },           // Polaris Scarab (9.8M -> Raven/Carrier/Thunderforge!)
    // Direct 10M-15M Capital & Full-Arsenal Outfitting Band (200-518t free mass!)
    { shipId: 'nova:141', tier: 6, credits: 11_200_000, outfits: { 'nova:188': 1 } },                         // Fed Destroyer w/ 11.2M -> buys 12M Fed Carrier immediately (+trade-in!)
    { shipId: 'nova:154', tier: 5, credits: 12_800_000, outfits: { 'nova:188': 1 } },                         // Aurora Cruiser w/ 12.8M -> buys 12M Aurora Carrier or 14M Thunderforge!
    { shipId: 'nova:164', tier: 8, credits: 4_500_000, outfits: { 'nova:188': 1, 'nova:269': 1 } },           // Polaris Raven (10M) + 4.5M for full Polaris weapon/organelle loadout!
    { shipId: 'nova:143', tier: 7, credits: 5_000_000, outfits: { 'nova:188': 1 } },                          // Fed Carrier (12M, 463t free mass!) + 5M for full arsenal outfitting!
    { shipId: 'nova:153', tier: 7, credits: 5_000_000, outfits: { 'nova:188': 1 } },                          // Aurora Carrier (12M, 518t free mass!) + 5M for Railguns/FPB/Bays!
    { shipId: 'nova:380', tier: 8, credits: 5_500_000, outfits: { 'nova:188': 1 } },                          // Aurora Thunderforge (14M, 241t free mass!) + 5.5M arsenal!
    { shipId: 'nova:147', tier: 7, credits: 6_000_000, outfits: { 'nova:188': 1 } },                          // Pirate Carrier (15M, 421t free mass!) + 6M arsenal!
    { shipId: 'nova:174', tier: 6, credits: 8_200_000, outfits: { 'nova:188': 1, 'conquest:vellos_arrow_license': 1 } }, // Vell-os Arrow + 8.2M -> buys Javelin License (7.5M) + Javelin!
];

// Asymmetric Live-Server Underdog presets (mirrors persistent ffa_mega where 2 Tier-5..8 Apex
// warships dominate Sol while 12 Tier-0 Shuttles & 2 Tier-1/2 ships must evade, farm, and climb!).
const UNDERDOG_APEX_PRESETS: readonly MidgameWarshipPreset[] = [
    { shipId: 'nova:175', tier: 7, credits: 1_500_000, outfits: { 'nova:188': 1, 'conquest:vellos_arrow_license': 1, 'conquest:vellos_javelin_license': 1, 'nova:224': 1, 'nova:336': 1, 'nova:226': 3 } }, // Vell-os Javelin (exact live ffa-12!)
    { shipId: 'nova:154', tier: 5, credits: 2_200_000, outfits: { 'nova:188': 1, 'conquest:hyperthrusters': 2, 'conquest:hull_nanites': 1, 'conquest:shield_overcharger': 1 } }, // Aurora Cruiser / Mod Starbridge apex (live ffa-9!)
    { shipId: 'nova:380', tier: 8, credits: 3_500_000, outfits: { 'nova:188': 1 } }, // Aurora Thunderforge (T8 apex)
    { shipId: 'nova:164', tier: 8, credits: 3_000_000, outfits: { 'nova:188': 1, 'nova:269': 1 } }, // Polaris Raven + Cloak (T8 apex)
    { shipId: 'nova:143', tier: 7, credits: 2_500_000, outfits: { 'nova:188': 1 } }, // Fed Carrier (T7 apex)
    { shipId: 'nova:147', tier: 7, credits: 2_500_000, outfits: { 'nova:188': 1 } }, // Pirate Carrier (T7 apex)
];
const UNDERDOG_MID_PRESETS: readonly MidgameWarshipPreset[] = [
    { shipId: 'nova:166', tier: 2, credits: 150_000, outfits: { 'nova:188': 1 } }, // Argosy / T2 climber
    { shipId: 'nova:138', tier: 2, credits: 110_000, outfits: { 'nova:188': 1 } }, // T2 fighter climber
    { shipId: 'nova:129', tier: 1, credits: 45_000 }, // Heavy Shuttle T1 climber
];
const UNDERDOG_SHUTTLE_PRESETS: readonly MidgameWarshipPreset[] = [
    { shipId: 'nova:128', tier: 0, credits: 0 },
    { shipId: 'nova:128', tier: 0, credits: 5_000 },
    { shipId: 'nova:128', tier: 0, credits: 12_000 },
];

type DoctrinePresetBand = 'low' | 'mid' | 'high' | 'saving' | 'cap' | 'apex';

const DOCTRINE_BAND_PRESETS: Readonly<Record<MegaBotDoctrine, Readonly<Record<DoctrinePresetBand, readonly MidgameWarshipPreset[]>>>> = {
    federation: {
        low: [
            { shipId: 'nova:129', tier: 1, credits: 55_000, outfits: { 'nova:188': 1 } },
            { shipId: 'nova:144', tier: 2, credits: 110_000, outfits: { 'nova:188': 1 } },
            { shipId: 'nova:379', tier: 2, credits: 125_000, outfits: { 'nova:188': 1 } },
        ],
        mid: [
            { shipId: 'nova:135', tier: 3, credits: 200_000, outfits: { 'nova:188': 1 } },
            { shipId: 'nova:137', tier: 4, credits: 280_000, outfits: { 'nova:188': 1 } },
            { shipId: 'nova:142', tier: 4, credits: 310_000, outfits: { 'nova:188': 1 } },
        ],
        high: [
            { shipId: 'nova:140', tier: 5, credits: 500_000, outfits: { 'nova:188': 1 } },
            { shipId: 'nova:141', tier: 6, credits: 750_000, outfits: { 'nova:188': 1 } },
            { shipId: 'nova:143', tier: 7, credits: 1_200_000, outfits: { 'nova:188': 1 } },
        ],
        saving: [
            { shipId: 'nova:141', tier: 6, credits: 10_800_000, outfits: { 'nova:188': 1 } },
            { shipId: 'nova:140', tier: 5, credits: 2_600_000, outfits: { 'nova:188': 1 } },
        ],
        cap: [
            { shipId: 'nova:143', tier: 7, credits: 5_000_000, outfits: { 'nova:188': 1 } },
        ],
        apex: [
            { shipId: 'nova:143', tier: 7, credits: 2_500_000, outfits: { 'nova:188': 1 } },
            { shipId: 'nova:141', tier: 6, credits: 2_200_000, outfits: { 'nova:188': 1 } },
        ],
    },
    auroran: {
        low: [
            { shipId: 'nova:129', tier: 1, credits: 55_000, outfits: { 'nova:188': 1 } },
            { shipId: 'nova:155', tier: 1, credits: 130_000, outfits: { 'nova:188': 1 } },
            { shipId: 'nova:156', tier: 2, credits: 135_000, outfits: { 'nova:188': 1 } },
            { shipId: 'nova:136', tier: 1, credits: 125_000, outfits: { 'nova:188': 1 } },
        ],
        mid: [
            { shipId: 'nova:138', tier: 2, credits: 200_000, outfits: { 'nova:188': 1 } },
            { shipId: 'nova:157', tier: 1, credits: 210_000, outfits: { 'nova:188': 1 } },
            { shipId: 'nova:152', tier: 4, credits: 280_000, outfits: { 'nova:188': 1 } },
        ],
        high: [
            { shipId: 'nova:154', tier: 5, credits: 750_000, outfits: { 'nova:188': 1 } },
            { shipId: 'nova:153', tier: 7, credits: 1_200_000, outfits: { 'nova:188': 1 } },
        ],
        saving: [
            { shipId: 'nova:154', tier: 5, credits: 12_800_000, outfits: { 'nova:188': 1 } },
            { shipId: 'nova:152', tier: 4, credits: 2_400_000, outfits: { 'nova:188': 1 } },
        ],
        cap: [
            { shipId: 'nova:380', tier: 8, credits: 5_500_000, outfits: { 'nova:188': 1 } },
            { shipId: 'nova:153', tier: 7, credits: 5_000_000, outfits: { 'nova:188': 1 } },
        ],
        apex: [
            { shipId: 'nova:380', tier: 8, credits: 3_000_000, outfits: { 'nova:188': 1 } },
            { shipId: 'nova:154', tier: 5, credits: 2_400_000, outfits: { 'nova:188': 1 } },
        ],
    },
    rebel: {
        low: [
            { shipId: 'nova:129', tier: 1, credits: 55_000, outfits: { 'nova:188': 1 } },
            { shipId: 'nova:177', tier: 2, credits: 120_000, outfits: { 'nova:188': 1 } },
        ],
        mid: [
            { shipId: 'nova:274', tier: 3, credits: 210_000, outfits: { 'nova:188': 1 } },
            { shipId: 'nova:178', tier: 4, credits: 340_000, outfits: { 'nova:188': 1 } },
            { shipId: 'nova:179', tier: 5, credits: 300_000, outfits: { 'nova:188': 1 } },
        ],
        high: [
            { shipId: 'nova:179', tier: 5, credits: 500_000, outfits: { 'nova:188': 1 } },
            { shipId: 'nova:181', tier: 6, credits: 750_000, outfits: { 'nova:188': 1 } },
            { shipId: 'nova:180', tier: 7, credits: 1_100_000, outfits: { 'nova:188': 1 } },
        ],
        saving: [
            { shipId: 'nova:181', tier: 6, credits: 2_800_000, outfits: { 'nova:188': 1 } },
            { shipId: 'nova:178', tier: 4, credits: 2_200_000, outfits: { 'nova:188': 1 } },
        ],
        cap: [
            { shipId: 'nova:180', tier: 7, credits: 4_500_000, outfits: { 'nova:188': 1 } },
            { shipId: 'nova:412', tier: 5, credits: 4_500_000, outfits: { 'nova:188': 1 } },
        ],
        apex: [
            { shipId: 'nova:180', tier: 7, credits: 2_500_000, outfits: { 'nova:188': 1 } },
            { shipId: 'nova:181', tier: 6, credits: 2_200_000, outfits: { 'nova:188': 1 } },
        ],
    },
    pirate: {
        low: [
            { shipId: 'nova:129', tier: 1, credits: 55_000, outfits: { 'nova:188': 1 } },
            { shipId: 'nova:166', tier: 2, credits: 115_000, outfits: { 'nova:188': 1 } },
        ],
        mid: [
            { shipId: 'nova:150', tier: 3, credits: 220_000, outfits: { 'nova:188': 1 } },
            { shipId: 'nova:151', tier: 4, credits: 300_000, outfits: { 'nova:188': 1 } },
            { shipId: 'nova:148', tier: 4, credits: 340_000, outfits: { 'nova:188': 1 } },
        ],
        high: [
            { shipId: 'nova:149', tier: 5, credits: 500_000, outfits: { 'nova:188': 1 } },
            { shipId: 'nova:146', tier: 6, credits: 950_000, outfits: { 'nova:188': 1 } },
            { shipId: 'nova:147', tier: 7, credits: 1_200_000, outfits: { 'nova:188': 1 } },
        ],
        saving: [
            { shipId: 'nova:149', tier: 5, credits: 12_200_000, outfits: { 'nova:188': 1 } },
            { shipId: 'nova:146', tier: 6, credits: 6_200_000, outfits: { 'nova:188': 1 } },
        ],
        cap: [
            { shipId: 'nova:147', tier: 7, credits: 6_000_000, outfits: { 'nova:188': 1 } },
            { shipId: 'nova:146', tier: 6, credits: 5_500_000, outfits: { 'nova:188': 1 } },
        ],
        apex: [
            { shipId: 'nova:147', tier: 7, credits: 2_500_000, outfits: { 'nova:188': 1 } },
            { shipId: 'nova:146', tier: 6, credits: 2_500_000, outfits: { 'nova:188': 1 } },
        ],
    },
    polaris: {
        low: [
            { shipId: 'nova:129', tier: 1, credits: 55_000, outfits: { 'nova:188': 1 } },
            { shipId: 'nova:161', tier: 3, credits: 160_000, outfits: { 'nova:188': 1 } },
        ],
        mid: [
            { shipId: 'nova:161', tier: 3, credits: 200_000, outfits: { 'nova:188': 1 } },
            { shipId: 'nova:256', tier: 4, credits: 450_000, outfits: { 'nova:188': 1, 'nova:269': 1 } },
        ],
        high: [
            { shipId: 'nova:163', tier: 5, credits: 550_000, outfits: { 'nova:188': 1, 'nova:269': 1 } },
            { shipId: 'nova:159', tier: 6, credits: 650_000, outfits: { 'nova:188': 1, 'nova:269': 1 } },
            { shipId: 'nova:162', tier: 7, credits: 1_100_000, outfits: { 'nova:188': 1, 'nova:269': 1 } },
        ],
        saving: [
            { shipId: 'nova:159', tier: 6, credits: 9_400_000, outfits: { 'nova:188': 1, 'nova:269': 1 } },
            { shipId: 'nova:162', tier: 7, credits: 5_200_000, outfits: { 'nova:188': 1, 'nova:269': 1 } },
        ],
        cap: [
            { shipId: 'nova:164', tier: 8, credits: 4_500_000, outfits: { 'nova:188': 1, 'nova:269': 1 } },
            { shipId: 'nova:162', tier: 7, credits: 4_500_000, outfits: { 'nova:188': 1, 'nova:269': 1 } },
        ],
        apex: [
            { shipId: 'nova:164', tier: 8, credits: 3_000_000, outfits: { 'nova:188': 1, 'nova:269': 1 } },
            { shipId: 'nova:162', tier: 7, credits: 2_500_000, outfits: { 'nova:188': 1, 'nova:269': 1 } },
        ],
    },
    vellos: {
        low: [
            { shipId: 'nova:129', tier: 1, credits: 55_000, outfits: { 'nova:188': 1 } },
            { shipId: 'nova:167', tier: 2, credits: 95_000, outfits: { 'nova:188': 1 } },
            { shipId: 'nova:379', tier: 2, credits: 125_000, outfits: { 'nova:188': 1 } },
        ],
        mid: [
            { shipId: 'nova:165', tier: 3, credits: 450_000, outfits: { 'nova:188': 1 } },
            { shipId: 'nova:173', tier: 4, credits: 250_000, outfits: { 'conquest:vellos_dart_license': 1 } },
        ],
        high: [
            { shipId: 'nova:174', tier: 6, credits: 550_000, outfits: { 'conquest:vellos_arrow_license': 1 } },
            { shipId: 'nova:175', tier: 7, credits: 1_200_000, outfits: { 'conquest:vellos_javelin_license': 1, 'nova:224': 1, 'nova:336': 1, 'nova:226': 3 } },
        ],
        saving: [
            { shipId: 'nova:174', tier: 6, credits: 8_200_000, outfits: { 'conquest:vellos_arrow_license': 1 } },
            { shipId: 'nova:173', tier: 4, credits: 4_100_000, outfits: { 'conquest:vellos_dart_license': 1 } },
        ],
        cap: [
            { shipId: 'nova:175', tier: 7, credits: 4_000_000, outfits: { 'conquest:vellos_javelin_license': 1, 'nova:224': 1, 'nova:336': 1, 'nova:226': 3 } },
        ],
        apex: [
            { shipId: 'nova:175', tier: 7, credits: 2_000_000, outfits: { 'conquest:vellos_javelin_license': 1, 'nova:224': 1, 'nova:336': 1, 'nova:226': 3 } },
        ],
    },
};

function pickDoctrinePreset(
    botId: string,
    band: DoctrinePresetBand,
    fallback: MidgameWarshipPreset,
    rng: () => number,
): MidgameWarshipPreset {
    const doc = resolveMegaBotDoctrine(botId);
    if (!doc) return fallback;
    const pool = DOCTRINE_BAND_PRESETS[doc]?.[band];
    if (!pool || pool.length === 0) return fallback;
    return pool[Math.floor(rng() * pool.length)]!;
}

async function runPpoRollout(
    req: {
        weightsPath: string;
        outBinPath?: string;
        seed?: number;
        actSeed?: number;
        durationSec?: number;
        unifiedCount?: number;
        oppMode?: 'champion_mix' | 'champion_only' | 'selfplay' | 'four_way' | 'curriculum' | 'league' | 'vs_v3' | 'dual_league' | 'v3_v6_gauntlet' | 'triple_league' | 'v7_gauntlet' | 'quad_league' | 'v8_gauntlet' | 'pure_rl_league' | 'pure_rl_eval' | 'h2h_8v8';
        leaguePoolPaths?: string[];
        leagueSlotPaths?: string[];
        startPhase?: 'early' | 'midgame' | 'skirmish' | 'endgame' | 'underdog';
        turnStd?: number;
        bernTemp?: number;
        shopTemp?: number;
        scratchPotentialScale?: number;
        deterministic?: boolean;
    },
    retailGameData: MockGameData,
    hasRetail: boolean,
    baselines: { r224?: DogfightMlpRuntime; ste?: DogfightMlpRuntime; v3Unified?: UnifiedFfaRuntime; v6Unified?: UnifiedFfaRuntime; v7Unified?: UnifiedFfaRuntime; v8Unified?: UnifiedFfaRuntime },
): Promise<Record<string, unknown>> {
    const seed = req.seed ?? 42;
    const durationSec = req.durationSec ?? 180;
    const unifiedCount = req.unifiedCount ?? 8;
    const oppMode = req.oppMode ?? 'champion_mix';
    const turnStd = req.turnStd ?? 0.35;
    const bernTemp = Math.max(0.2, req.bernTemp ?? 1.0);
    const shopTemp = Math.max(0.2, req.shopTemp ?? 1.0);
    const scratchPotentialScale = Math.max(0, req.scratchPotentialScale ?? 0);
    const deterministic = Boolean(req.deterministic);
    const computeScratchPhi = (o: Float32Array): number => {
        const wantsDock = (o[19]! >= 0.45)
            || (o[21]! >= 0.5)
            || (o[16]! >= 0.25 && o[22]! >= 0.5)
            || (o[5]! < 0.45);
        if (wantsDock) {
            return (1 - clamp(o[30]! / 1.5, 0, 1)) + 0.35 * o[31]!;
        }
        if (o[16]! < 0.25) {
            if (o[53]! < 1.49) return 0.65 + 0.55 * (1 - clamp(o[53]! / 1.5, 0, 1));
            if (o[50]! < 1.49) return 0.28 + 0.32 * (1 - clamp(o[50]! / 1.5, 0, 1)) + 0.08 * Math.max(0, o[49]!);
            return 0.25 * (1 - clamp(o[40]! / 1.5, 0, 1)) + 0.20 * (o[65] ?? 0);
        }
        if (o[53]! < 1.49) return 0.45 + 0.35 * (1 - clamp(o[53]! / 1.5, 0, 1));
        if (o[47]! > 0.5) return 0.40 + 0.15 * Math.max(0, o[46]!);
        return 0.20 * (1 - clamp(o[30]! / 1.5, 0, 1));
    };
    const rng = mulberry32(seed);
    const actRng = mulberry32(req.actSeed ?? seed);

    const rawW = JSON.parse(fs.readFileSync(req.weightsPath, 'utf8')) as UnifiedFfaWeightsJson;
    const unifiedW = loadUnifiedFfaWeights(rawW);
    if (!unifiedW) throw new Error(`Failed to load unified weights from ${req.weightsPath}`);

    setUnifiedFfaWeights(undefined); // only override selected unified bots!
    setUnifiedTeacherRecorder(undefined);
    setMacroTrainingHook(undefined);
    clearAllUnifiedBotCaches();
    setFfaMegaRlMode('always');
    clearBotIdAiBackendOverrides();

    const gameData = hasRetail ? retailGameData : buildConquestSimGameData();
    const sim = await createHeadlessConquestSim({
        ruleset: 'ffa_mega',
        initialAsteroidsPerSystem: 36,
        stepMs: 50,
        gameData,
        enableArenaProtection: true,
    });

    const roster = sim.matchController.getRoster();
    const unifiedSet = new Set<string>();
    const champSet = new Set<string>();
    const steSet = new Set<string>();
    const heurSet = new Set<string>();
    const leagueBotSnapPath = new Map<string, string>();
    const presetIdxByBot = new Map<string, number>();
    const trajs = new Map<string, BotTraj>();
    const actDim = unifiedW.flightActDim;
    const obsDim = unifiedW.obsDim;
    const gruDim = unifiedW.gruDim;
    const shopDim = unifiedW.shopDim;
    const maxShopCands = unifiedW.isV12 ? MAX_SHOP_CANDS_V12 : MAX_SHOP_CANDS;
    const shipCntOff = unifiedW.isV13 ? 76 : (unifiedW.isV12 ? 68 : 60);
    const projCntOff = unifiedW.isV13 ? 125 : (unifiedW.isV12 ? 117 : 109);
    const flGruOff = obsDim;
    const flRawOff = flGruOff + gruDim;
    const flActOff = flRawOff + actDim;
    const flRewOff = flActOff + actDim;
    const flDoneOff = flRewOff + 2;
    const scratchSampled = new Float32Array(actDim);
    const rolloutFlightStride = req.outBinPath ? (obsDim + gruDim + actDim + actDim + 8) : 0;
    const initFlightCap = req.outBinPath ? Math.ceil(durationSec * 20) + 128 : 0;
    const makeRolloutTraj = () => makeBotTraj(rolloutFlightStride, initFlightCap);

    // Permute roster deterministically by seed so spawn slots are balanced across factions
    const order = roster.map((_, i) => i);
    for (let i = order.length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1));
        const tmp = order[i]!;
        order[i] = order[j]!;
        order[j] = tmp;
    }

    // Optional Mid/Late-Game Real-Retail Sol Warship Skirmish warm-start:
    // Every group gets the EXACT same balanced mix of real-retail Tier 1-6 ships & credits
    // so the unified brain masters warship dogfighting, target selection, missiles, bays,
    // cloaking, Asteroid Miners, Escape Pods, and high-tier shopping on the persistent arena!
    if (req.startPhase === 'midgame' || req.startPhase === 'skirmish' || req.startPhase === 'endgame' || req.startPhase === 'underdog') {
        for (const world of sim.worlds.values()) {
            for (const [u, e] of [...world.entities]) {
                if (e.components.has(ConquestBotComponent)) {
                    world.entities.delete(u);
                }
            }
        }
        let groupPresets: MidgameWarshipPreset[];
        let groupBands: (DoctrinePresetBand | undefined)[];
        if (req.startPhase === 'underdog') {
            // Exact live-server asymmetric lobby: 2 Apex T5..T8 Predators + 2 T1/T2 Climbers + 12 Underdog T0 Shuttles
            // (in 8v8/pure_rl_league: 1 Apex + 1 Mid + 6 Shuttles per 8-bot side; in four_way: 1 Apex + 3 Shuttles per 4-bot group).
            const pickApex = () => UNDERDOG_APEX_PRESETS[Math.floor(rng() * UNDERDOG_APEX_PRESETS.length)]!;
            const pickMid = () => UNDERDOG_MID_PRESETS[Math.floor(rng() * UNDERDOG_MID_PRESETS.length)]!;
            const pickShuttle = () => UNDERDOG_SHUTTLE_PRESETS[Math.floor(rng() * UNDERDOG_SHUTTLE_PRESETS.length)]!;
            const is4Way = oppMode === 'four_way' || oppMode === 'vs_v3' || oppMode === 'v3_v6_gauntlet'
                || oppMode === 'v7_gauntlet' || oppMode === 'v8_gauntlet' || oppMode === 'pure_rl_eval';
            groupPresets = is4Way
                ? [pickApex(), pickShuttle(), pickShuttle(), pickShuttle()]
                : [pickApex(), pickMid(), pickShuttle(), pickShuttle(), pickShuttle(), pickShuttle(), pickShuttle(), pickShuttle()];
            groupBands = is4Way
                ? ['apex', undefined, undefined, undefined]
                : ['apex', 'low', undefined, undefined, undefined, undefined, undefined, undefined];
        } else if (req.startPhase === 'endgame') {
            // Interleaved [saving, cap, saving, cap] so both interleaved (k/4) and contiguous (k%4) modes get exact 50/50 split!
            const savingBand = ENDGAME_CAPITAL_PRESETS.slice(0, 9);
            const capBand = ENDGAME_CAPITAL_PRESETS.slice(9);
            groupPresets = [
                savingBand[Math.floor(rng() * savingBand.length)]!,
                capBand[Math.floor(rng() * capBand.length)]!,
                savingBand[Math.floor(rng() * savingBand.length)]!,
                capBand[Math.floor(rng() * capBand.length)]!,
            ];
            groupBands = ['saving', 'cap', 'saving', 'cap'];
        } else if (req.startPhase === 'skirmish') {
            // Pure Tier 3-7 real-retail warship arena (including Vell-os Dart/Arrow/Javelin + cloaked ships!)
            groupPresets = [
                SKIRMISH_WARSHIP_PRESETS[Math.floor(rng() * SKIRMISH_WARSHIP_PRESETS.length)]!,
                SKIRMISH_WARSHIP_PRESETS[Math.floor(rng() * SKIRMISH_WARSHIP_PRESETS.length)]!,
                SKIRMISH_WARSHIP_PRESETS[Math.floor(rng() * SKIRMISH_WARSHIP_PRESETS.length)]!,
                SKIRMISH_WARSHIP_PRESETS[Math.floor(rng() * SKIRMISH_WARSHIP_PRESETS.length)]!,
            ];
            groupBands = ['mid', 'high', 'mid', 'high'];
        } else {
            // Interleaved [low, high, mid, mid] so both interleaved (k/4) and contiguous (k%4) modes get balanced Tier 1-7 warships!
            const tiersLow = MIDGAME_WARSHIP_PRESETS.slice(0, 9);
            const tiersMid = MIDGAME_WARSHIP_PRESETS.slice(9, 18);
            const tiersHigh = MIDGAME_WARSHIP_PRESETS.slice(18);
            groupPresets = [
                tiersLow[Math.floor(rng() * tiersLow.length)]!,
                tiersHigh[Math.floor(rng() * tiersHigh.length)]!,
                tiersMid[Math.floor(rng() * tiersMid.length)]!,
                tiersMid[Math.floor(rng() * tiersMid.length)]!,
            ];
            groupBands = ['low', 'high', 'mid', 'mid'];
        }
        const isInterleavedOpp = oppMode === 'four_way' || oppMode === 'vs_v3' || oppMode === 'v3_v6_gauntlet'
            || oppMode === 'v7_gauntlet' || oppMode === 'v8_gauntlet' || oppMode === 'pure_rl_eval' || oppMode === 'h2h_8v8';
        for (let k = 0; k < order.length; k++) {
            const rb = roster[order[k]!]!;
            const presetIdx = isInterleavedOpp
                ? (Math.floor(k / (oppMode === 'h2h_8v8' ? 2 : 4)) % groupPresets.length)
                : (k % groupPresets.length);
            presetIdxByBot.set(rb.botId, presetIdx);
            const basePreset = groupPresets[presetIdx]!;
            const band = groupBands[presetIdx];
            const preset = band ? pickDoctrinePreset(rb.botId, band, basePreset, rng) : basePreset;
            rb.shipId = preset.shipId;
            rb.tier = preset.tier;
            rb.gatheredCredits = preset.credits;
            rb.ownedOutfits = preset.outfits ? { ...preset.outfits } : undefined;
            rb.pendingResume = true;
            rb.alive = false;
            rb.spawnedInWorld = false;
            rb.docked = false;
            rb.entityUuid = undefined;
            rb.respawnRemainingMs = req.startPhase === 'skirmish' ? 50 : (k % 8) * 150;
        }
    }

    if (oppMode === 'four_way' || oppMode === 'vs_v3' || oppMode === 'v3_v6_gauntlet' || oppMode === 'v7_gauntlet' || oppMode === 'v8_gauntlet' || oppMode === 'pure_rl_eval') {
        for (let k = 0; k < order.length; k++) {
            const botId = roster[order[k]!]!.botId;
            const grp = k % 4;
            if (grp === 0) {
                setBotIdUnifiedBrainOverride(botId, unifiedW);
                unifiedSet.add(botId);
                trajs.set(botId, makeRolloutTraj());
            } else if (grp === 1) {
                if ((oppMode === 'v8_gauntlet' || oppMode === 'pure_rl_eval') && baselines.v8Unified) {
                    // Slot 1 = frozen UNI v8!
                    setBotIdUnifiedBrainOverride(botId, baselines.v8Unified);
                } else if (oppMode === 'v7_gauntlet' && baselines.v7Unified) {
                    // Slot 1 = frozen UNI v7 (R=384 3-blk)!
                    setBotIdUnifiedBrainOverride(botId, baselines.v7Unified);
                } else {
                    setBotIdAiModelOverride(botId, 'v4');
                }
                champSet.add(botId);
            } else if (grp === 2) {
                if (oppMode === 'pure_rl_eval' && baselines.v3Unified) {
                    // Slot 2 = frozen UNI v3 (older aggressive hunter)!
                    setBotIdUnifiedBrainOverride(botId, baselines.v3Unified);
                } else if (oppMode === 'v8_gauntlet' && baselines.v7Unified) {
                    // Slot 2 = frozen UNI v7!
                    setBotIdUnifiedBrainOverride(botId, baselines.v7Unified);
                } else if ((oppMode === 'v3_v6_gauntlet' || oppMode === 'v7_gauntlet') && baselines.v6Unified) {
                    // Slot 2 = frozen UNI v6 (824k Hyper-Farmer)!
                    setBotIdUnifiedBrainOverride(botId, baselines.v6Unified);
                } else {
                    setBotIdAiModelOverride(botId, 'v4');
                    if (baselines.ste) setBotIdDogfightWeightsOverride(botId, baselines.ste);
                }
                steSet.add(botId);
            } else if (oppMode === 'pure_rl_eval') {
                // Slot 3 = Heuristic baseline bot!
                setBotIdAiBackendOverride(botId, 'heuristic');
                heurSet.add(botId);
            } else if (oppMode === 'v8_gauntlet' && baselines.v6Unified) {
                // Slot 3 = frozen UNI v6!
                setBotIdUnifiedBrainOverride(botId, baselines.v6Unified);
                heurSet.add(botId);
            } else if ((oppMode === 'vs_v3' || oppMode === 'v3_v6_gauntlet' || oppMode === 'v7_gauntlet') && baselines.v3Unified) {
                // Slot 3 = frozen UNI v3 (Hunter)!
                setBotIdUnifiedBrainOverride(botId, baselines.v3Unified);
                heurSet.add(botId);
            } else {
                setBotIdAiBackendOverride(botId, 'heuristic');
                heurSet.add(botId);
            }
        }
    } else if (oppMode === 'h2h_8v8') {
        // 100% Symmetric 8v8 Direct Head-to-Head Cage Match: even slots = candidate (unifiedSet), odd slots = opponent (steSet)!
        // Supports either a Unified weights JSON path OR the literal string 'heuristic' for real-retail Heuristic bots.
        const oppPath = req.leagueSlotPaths?.[0] ?? req.leaguePoolPaths?.[0];
        const oppIsHeur = oppPath === 'heuristic';
        const oppW = (!oppIsHeur && oppPath) ? loadCachedUnifiedWeights(oppPath) : undefined;
        for (let k = 0; k < order.length; k++) {
            const botId = roster[order[k]!]!.botId;
            if (k % 2 === 0) {
                setBotIdUnifiedBrainOverride(botId, unifiedW);
                unifiedSet.add(botId);
                trajs.set(botId, makeRolloutTraj());
            } else {
                if (oppIsHeur) {
                    setBotIdAiBackendOverride(botId, 'heuristic');
                } else {
                    setBotIdUnifiedBrainOverride(botId, oppW ?? unifiedW);
                }
                steSet.add(botId);
            }
        }
    } else if (oppMode === 'pure_rl_league') {
        // High-skill anti-farming league: 15/16 (93.75%) strong Self-Play (6 live learners + 9 PFSP league snapshots)
        // + 1/16 (6.25%) Heuristic sanity anchor (zero ancient v3/C5 fodder to farm!).
        const poolPaths = req.leaguePoolPaths ?? [];
        const slotPaths = req.leagueSlotPaths ?? [];
        const nLive = Math.max(1, Math.min(8, unifiedCount));
        const nHeur = 1;
        const nLeagueSnap = Math.max(0, order.length - nLive - nHeur);
        for (let k = 0; k < order.length; k++) {
            const botId = roster[order[k]!]!.botId;
            if (k < nLive) {
                setBotIdUnifiedBrainOverride(botId, unifiedW);
                unifiedSet.add(botId);
                trajs.set(botId, makeRolloutTraj());
            } else if (k < nLive + nLeagueSnap) {
                const slotIdx = k - nLive;
                const snapPath = slotPaths.length > 0
                    ? slotPaths[slotIdx % slotPaths.length]
                    : (poolPaths.length > 0 ? poolPaths[Math.floor(rng() * poolPaths.length)] : undefined);
                const snapW = snapPath ? loadCachedUnifiedWeights(snapPath) : undefined;
                if (snapPath && snapW) leagueBotSnapPath.set(botId, snapPath);
                setBotIdUnifiedBrainOverride(botId, snapW ?? unifiedW);
                steSet.add(botId);
            } else {
                setBotIdAiBackendOverride(botId, 'heuristic');
                heurSet.add(botId);
            }
        }
    } else {
        const nUni = oppMode === 'selfplay' ? roster.length : Math.max(1, Math.min(roster.length, unifiedCount));
        for (let k = 0; k < order.length; k++) {
            const botId = roster[order[k]!]!.botId;
            if (k < nUni) {
                setBotIdUnifiedBrainOverride(botId, unifiedW);
                unifiedSet.add(botId);
                trajs.set(botId, makeRolloutTraj());
            } else if (oppMode === 'champion_only') {
                setBotIdAiModelOverride(botId, 'v4');
                champSet.add(botId);
            } else if (oppMode === 'curriculum') {
                // Balanced early curriculum: 50% Heuristic + 50% Live 3-Brain Champion Stack
                const rem = k - nUni;
                if (rem % 2 === 0) {
                    setBotIdAiBackendOverride(botId, 'heuristic');
                    heurSet.add(botId);
                } else {
                    setBotIdAiModelOverride(botId, 'v4');
                    champSet.add(botId);
                }
            } else if (oppMode === 'quad_league' && baselines.v8Unified && baselines.v7Unified && baselines.v6Unified && baselines.v3Unified) {
                // Quad-Champion League: 50% UNI v8 + 25% UNI v7 + 12.5% UNI v6 + 12.5% UNI v3!
                const rem = k - nUni;
                const m8 = rem % 8;
                if (m8 < 4) {
                    setBotIdUnifiedBrainOverride(botId, baselines.v8Unified);
                    champSet.add(botId);
                } else if (m8 < 6) {
                    setBotIdUnifiedBrainOverride(botId, baselines.v7Unified);
                    steSet.add(botId);
                } else if (m8 === 6) {
                    setBotIdUnifiedBrainOverride(botId, baselines.v6Unified);
                    heurSet.add(botId);
                } else {
                    setBotIdUnifiedBrainOverride(botId, baselines.v3Unified);
                    heurSet.add(botId);
                }
            } else if (oppMode === 'triple_league' && baselines.v7Unified && baselines.v6Unified && baselines.v3Unified) {
                // Triple-Champion League: 50% UNI v7 + 25% UNI v6 + 25% UNI v3!
                const rem = k - nUni;
                if (rem % 4 < 2) {
                    setBotIdUnifiedBrainOverride(botId, baselines.v7Unified);
                    champSet.add(botId);
                } else if (rem % 4 === 2) {
                    setBotIdUnifiedBrainOverride(botId, baselines.v6Unified);
                    steSet.add(botId);
                } else {
                    setBotIdUnifiedBrainOverride(botId, baselines.v3Unified);
                    heurSet.add(botId);
                }
            } else if (oppMode === 'dual_league' && baselines.v3Unified && baselines.v6Unified) {
                // Dual-Archetype Champion League: 50% UNI v3 (Hunter) + 50% UNI v6 (824k Farmer)!
                const rem = k - nUni;
                if (rem % 2 === 0) {
                    setBotIdUnifiedBrainOverride(botId, baselines.v3Unified);
                    champSet.add(botId);
                } else {
                    setBotIdUnifiedBrainOverride(botId, baselines.v6Unified);
                    steSet.add(botId);
                }
            } else if (oppMode === 'league' && baselines.v3Unified) {
                // Strongest league mix: 50% frozen live UNI v3 + 25% 3B-C5 + 25% STE!
                const rem = k - nUni;
                if (rem % 4 < 2) {
                    setBotIdUnifiedBrainOverride(botId, baselines.v3Unified);
                    champSet.add(botId);
                } else if (rem % 4 === 2 && baselines.ste) {
                    setBotIdAiModelOverride(botId, 'v4');
                    setBotIdDogfightWeightsOverride(botId, baselines.ste);
                    steSet.add(botId);
                } else {
                    setBotIdAiModelOverride(botId, 'v4');
                    champSet.add(botId);
                }
            } else {
                // champion_mix: 50% C5 Champion Stack, 25% R=224 v1, 25% Heuristic
                const rem = k - nUni;
                if (rem % 4 === 3) {
                    setBotIdAiBackendOverride(botId, 'heuristic');
                    heurSet.add(botId);
                } else if (rem % 4 === 2 && baselines.r224) {
                    setBotIdAiModelOverride(botId, 'v4');
                    setBotIdDogfightWeightsOverride(botId, baselines.r224);
                    champSet.add(botId);
                } else {
                    setBotIdAiModelOverride(botId, 'v4');
                    champSet.add(botId);
                }
            }
        }
    }

    const killCounts = new Map<string, number>();
    const deathCounts = new Map<string, number>();
    const pendingKillRew = new Map<string, number>();
    const pendingDmgRew = new Map<string, number>();
    const pendingAstDmgRew = new Map<string, number>();
    const pendingDeathFlag = new Map<string, boolean>();
    const megaWorld = sim.worlds.values().next().value;
    let portDeaths = 0;
    let portWarns = 0;
    let portAggros = 0;
    let firePriTicks = 0;
    let totalFlightTicks = 0;
    let cloakAvailTicks = 0;
    let cloakUseTicks = 0;
    let navTacDivTicks = 0;
    let tgtMultiShipTicks = 0;
    let tgtNonNearestTicks = 0;
    for (const [sysId, w] of sim.worlds) {
        w.addSystem(new System({
            name: `UnifiedRolloutDamage_${sysId}`,
            events: [AppliedDamageEvent],
            args: [AppliedDamageEvent, Optional(ShipComponent), Optional(AsteroidComponent), Optional(ShieldComponent), Optional(ArmorComponent), Optional(ConquestBotComponent)] as const,
            step(evt, ship, ast, sh, ar, victimBot) {
                if ((!ship && !ast) || !evt.damager) return;
                const dealt = Math.max(0, evt.shield) + Math.max(0, evt.armor);
                if (dealt <= 0) return;
                const attackerBot = w.entities.get(evt.damager)?.components.get(ConquestBotComponent);
                if (!attackerBot || !unifiedSet.has(attackerBot.botId)) return;
                if (ship) {
                    // Pure Net-Worth-anchored dense combat bridge: proportional ONLY to the victim's real
                    // hull bounty relative to the attacker's current net worth. Camping T0 shuttles in a
                    // T3+ warship yields ~0.0009 (effectively ZERO), while fighting rich warships pays cleanly!
                    const maxHp = Math.max(40, (sh?.max ?? 0) + (ar?.max ?? 0));
                    const dmgFrac = clamp(dealt / maxHp, 0, 1);
                    const victimShipData = ship.id ? sim.gameData.data.Ship.getCached?.(ship.id) : undefined;
                    const victimBounty = computeArenaKillBounty(ship.id, victimShipData, victimBot?.tier);
                    const trAtt = trajs.get(attackerBot.botId);
                    const attWorth = trAtt ? Math.max(10_000, (Math.pow(2, trAtt.lastWorthLog) - 1) * 25_000) : 10_000;
                    const expectedWlGain = Math.max(0, worthLog(attWorth + victimBounty) - worthLog(attWorth));
                    pendingDmgRew.set(attackerBot.botId, (pendingDmgRew.get(attackerBot.botId) ?? 0) + dmgFrac * expectedWlGain * 0.50);
                } else if (ast) {
                    // Small asteroid-hit bridge to span the 3s rock-shatter-to-scoop delay
                    const maxAst = Math.max(15, ar?.max ?? 50);
                    const astFrac = clamp(dealt / maxAst, 0, 1);
                    pendingAstDmgRew.set(attackerBot.botId, (pendingAstDmgRew.get(attackerBot.botId) ?? 0) + astFrac * 0.10);
                }
            },
        }));
        w.addSystem(new System({
            name: `UnifiedRolloutDeath_${sysId}`,
            events: [DeathEvent],
            args: [UUID, Optional(ShipComponent), Optional(ConquestBotComponent), Optional(LastAttackerComponent)] as const,
            step(_uid, ship, bot, lastAttacker) {
                if (!ship) return;
                if (bot) {
                    deathCounts.set(bot.botId, (deathCounts.get(bot.botId) ?? 0) + 1);
                    if (unifiedSet.has(bot.botId)) {
                        pendingDeathFlag.set(bot.botId, true);
                        const killedByPort = typeof lastAttacker === 'string' && lastAttacker.startsWith('port:');
                        if (killedByPort) portDeaths++;
                        const tr = trajs.get(bot.botId)!;
                        // Exact real Net-Worth drop on death: Escape Pod preserves ~1-tier-down worth,
                        // uninsured death crashes all the way back to T0 Shuttle (10k)!
                        const hasPod = Boolean(bot.ownedOutfits && (bot.ownedOutfits['nova:188'] ?? 0) > 0 && bot.tier >= 1);
                        const postDeathWl = hasPod ? Math.max(worthLog(10_000), tr.lastWorthLog * 0.55) : worthLog(10_000);
                        const realWorthDrop = Math.max(0.25, tr.lastWorthLog - postDeathWl);
                        const deathPen = realWorthDrop * 2.60 + 0.45 + (killedByPort ? 1.25 : 0);
                        if (tr.flatFlightCount > 0 && tr.flatFlight) {
                            const lastBase = (tr.flatFlightCount - 1) * tr.flatFlightStride;
                            tr.flatFlight[lastBase + flRewOff]! -= deathPen;
                            tr.flatFlight[lastBase + flDoneOff] = 1;
                        } else if (tr.flight.length > 0) {
                            const last = tr.flight[tr.flight.length - 1]!;
                            last.rew -= deathPen;
                            last.done = 1;
                        }
                        tr.lastWorthLog = postDeathWl;
                        tr.lastHullVal = 10_000;
                        tr.lastTier = 0;
                        tr.lastOutfits = 0;
                        tr.lastHpRatio = 1;
                        tr.lastPortWarn = false;
                        tr.lastPortAggro = false;
                        tr.pendingNewEp = true;
                    }
                }
                if (lastAttacker) {
                    const killerBot = w.entities.get(lastAttacker)?.components.get(ConquestBotComponent);
                    if (killerBot) {
                        killCounts.set(killerBot.botId, (killCounts.get(killerBot.botId) ?? 0) + 1);
                        // ZERO artificial flat kill bonus! Real 35% hull bounty + 60% cargo spill flow
                        // directly into killer's Net Worth (`dWl * 3.0`), killing shuttle-farming permanently.
                    }
                }
            },
        }));
    }

    let dockCalls = 0;
    let dockUndocks = 0;
    let shopBuys = { save: 0, hull: 0, outfit: 0, sell: 0 };

    const calcOutfitValuation = (
        owned: Readonly<Record<string, number>> | undefined,
        tier: number,
    ): { cnt: number; val: number } => {
        let cnt = 0;
        let val = 0;
        if (owned) {
            const outfitGet = sim.gameData.data.Outfit.getCached;
            for (const oid in owned) {
                const c = owned[oid]!;
                if (c <= 0) continue;
                cnt += c;
                const op = outfitGet ? outfitGet.call(sim.gameData.data.Outfit, oid)?.price : undefined;
                const unitVal = op && op > 0 ? op : 28_000;
                const isPermanent = oid === 'nova:188' || oid.startsWith('conquest:vellos_');
                const isMiningOrSpeed = oid === 'nova:270'
                    || oid === 'conquest:mining_capacitor'
                    || oid === 'conquest:hyperthrusters';
                const keepFrac = isPermanent
                    ? 1.0
                    : isMiningOrSpeed
                        ? 0.75
                        : (tier <= 1 ? 0.25 : 0.60);
                val += c * unitVal * keepFrac;
            }
        }
        return { cnt, val };
    };

    const intentCounts = [0, 0, 0, 0, 0];
    setUnifiedBrainHook({
            onSelectIntent(botId, intentLogits) {
                const nI = intentLogits.length;
                if (deterministic || !unifiedSet.has(botId)) {
                    let best = 0;
                    for (let i = 1; i < nI; i++) if (intentLogits[i]! > intentLogits[best]!) best = i;
                    if (unifiedSet.has(botId)) intentCounts[best]!++;
                    return best;
                }
                const invT = 1 / bernTemp;
                let maxL = -Infinity;
                for (let i = 0; i < nI; i++) {
                    const v = intentLogits[i]! * invT;
                    if (v > maxL) maxL = v;
                }
                let sum = 0;
                const probs = new Float64Array(nI);
                for (let i = 0; i < nI; i++) {
                    const p = Math.exp(Math.max(-30, intentLogits[i]! * invT - maxL));
                    probs[i] = p;
                    sum += p;
                }
                let u = actRng() * sum;
                let picked = nI - 1;
                for (let i = 0; i < nI; i++) {
                    u -= probs[i]!;
                    if (u <= 0) { picked = i; break; }
                }
                intentCounts[picked]!++;
                return picked;
            },
            onSelectTarget(botId, tgtLogits, validShipCount) {
                const nT = tgtLogits.length; // 5 (slots 0..3 + none=4)
                if (deterministic || !unifiedSet.has(botId) || validShipCount <= 0) {
                    let best = nT - 1;
                    let bestV = tgtLogits[best]!;
                    for (let i = 0; i < nT - 1; i++) {
                        if (tgtLogits[i]! > bestV) { bestV = tgtLogits[i]!; best = i; }
                    }
                    return best;
                }
                const invT = 1 / bernTemp;
                let maxL = -Infinity;
                for (let i = 0; i < nT; i++) {
                    if (tgtLogits[i]! <= -1e8) continue;
                    const v = tgtLogits[i]! * invT;
                    if (v > maxL) maxL = v;
                }
                let sum = 0;
                const probs = new Float64Array(nT);
                for (let i = 0; i < nT; i++) {
                    if (tgtLogits[i]! <= -1e8) { probs[i] = 0; continue; }
                    const p = Math.exp(Math.max(-30, tgtLogits[i]! * invT - maxL));
                    probs[i] = p;
                    sum += p;
                }
                let u = actRng() * sum;
                let picked = nT - 1;
                for (let i = 0; i < nT; i++) {
                    if (probs[i]! <= 0) continue;
                    u -= probs[i]!;
                    if (u <= 0) { picked = i; break; }
                }
                return picked;
            },
            onFlightDecision(botId, obs, gruBefore, rawLogits, actionsOut, intent, intentResel, _intentLogits, targetSlot, validTargetShipCount) {
                if (!unifiedSet.has(botId)) return;
                const tr = trajs.get(botId)!;
                if (unifiedW.hasDualRouter) {
                    let bNav = 0, bTac = 0;
                    for (let m = 1; m < 5; m++) {
                        if (SCRATCH_U_NAV_PROBS[m]! > SCRATCH_U_NAV_PROBS[bNav]!) bNav = m;
                        if (SCRATCH_U_TAC_PROBS[m]! > SCRATCH_U_TAC_PROBS[bTac]!) bTac = m;
                    }
                    if (bNav !== bTac) navTacDivTicks++;
                }
                if (unifiedW.hasTargetPointer && (validTargetShipCount ?? 0) >= 2) {
                    tgtMultiShipTicks++;
                    if (targetSlot !== undefined && targetSlot > 0 && targetSlot < 4) tgtNonNearestTicks++;
                }

                const sampled = scratchSampled;
                if (deterministic) {
                    sampled[0] = rawLogits[0]!;
                    actionsOut[0] = Math.tanh(rawLogits[0]!);
                    for (let i = 1; i < actDim; i++) {
                        const a = actionsOut[i]! >= 0.5 ? 1 : 0;
                        sampled[i] = a;
                        actionsOut[i] = a;
                    }
                } else {
                    const zTurn = rawLogits[0]! + randn(actRng) * turnStd;
                    sampled[0] = zTurn;
                    actionsOut[0] = Math.tanh(zTurn);
                    for (let i = 1; i < actDim; i++) {
                        const p = 1 / (1 + Math.exp(-clamp(rawLogits[i]! / bernTemp, -14, 14)));
                        const a = actRng() < p ? 1 : 0;
                        sampled[i] = a;
                        actionsOut[i] = a;
                    }
                }
                totalFlightTicks++;
                if (sampled[3]! >= 0.5) firePriTicks++;
                if (actDim >= 7 && obs[61]! > 0.5) {
                    cloakAvailTicks++;
                    if (sampled[6]! >= 0.5 && sampled[3]! < 0.5 && sampled[4]! < 0.5 && sampled[5]! < 0.5) {
                        cloakUseTicks++;
                    }
                }

                // Track exact 3-state orbital sentry escalations in BOTH rollout and deterministic eval!
                let tickPortAggro = false;
                let tickPortWarn = false;
                let tickInSafeOrbit = false;
                const rbTick = sim.matchController.getRosterBot(botId);
                if (rbTick?.entityUuid) {
                    const ent = (rbTick.systemId ? sim.worlds.get(rbTick.systemId) : megaWorld)?.entities.get(rbTick.entityUuid);
                    const prot = ent?.components.get(ArenaProtectionComponent);
                    if (prot?.portAggroSec && prot.portAggroSec > 0) tickPortAggro = true;
                    if (prot?.portWarnSec && prot.portWarnSec > 0) tickPortWarn = true;
                    if (prot?.safeOrbit) tickInSafeOrbit = true;
                }
                const newlyPortWarned = tickPortWarn && !tr.lastPortWarn;
                const newlyPortAggroed = tickPortAggro && !tr.lastPortAggro;
                if (newlyPortWarned) portWarns++;
                if (newlyPortAggroed) portAggros++;
                tr.lastPortWarn = tickPortWarn;
                tr.lastPortAggro = tickPortAggro;

                if (req.outBinPath) {
                    const dtSec = tr.lastFlightTimeMs === -Infinity
                        ? 0.05
                        : Math.max(0.05, (sim.nowMs - tr.lastFlightTimeMs) / 1000);
                    tr.lastFlightTimeMs = sim.nowMs;

                    // On first step of an episode/respawn (especially midgame warship spawns!),
                    // initialize baseline worth/hull/tier cleanly so tick 1 never gets a fake dWl spike!
                    if (tr.pendingNewEp) {
                        const rb0 = sim.matchController.getRosterBot(botId);
                        if (rb0) {
                            const { cnt: outfitCnt0, val: outfitVal0 } = calcOutfitValuation(rb0.ownedOutfits, rb0.tier);
                            const shipData0 = rb0.shipId ? sim.gameData.data.Ship.getCached?.(rb0.shipId) : undefined;
                            const hullVal0 = computeArenaHullValuation(rb0.shipId, shipData0, rb0.tier);
                            const worth0 = rb0.gatheredCredits
                                + (Math.pow(2, obs[20]! * 6) - 1) * 25_000 * 0.50
                                + hullVal0
                                + outfitVal0;
                            tr.lastWorthLog = worthLog(worth0);
                            tr.lastHullVal = hullVal0;
                            tr.lastTier = rb0.tier;
                            tr.lastOutfits = outfitCnt0;
                            tr.lastHpRatio = 0.5 * (obs[3]! + obs[4]!);
                            tr.lastScratchPhi = scratchPotentialScale > 0 ? computeScratchPhi(obs) : 0;
                            tr.lastPortWarn = false;
                            tr.lastPortAggro = false;
                            pendingKillRew.set(botId, 0);
                            pendingDmgRew.set(botId, 0);
                            pendingAstDmgRew.set(botId, 0);
                        }
                    } else if (tr.flatFlightCount > 0 && tr.flatFlight) {
                        const prevBase = (tr.flatFlightCount - 1) * tr.flatFlightStride;
                        const flat = tr.flatFlight;
                        const rb = sim.matchController.getRosterBot(botId);
                        if (rb) {
                            const { cnt: outfitCnt, val: outfitVal } = calcOutfitValuation(rb.ownedOutfits, rb.tier);
                            const shipData = rb.shipId ? sim.gameData.data.Ship.getCached?.(rb.shipId) : undefined;
                            const hullVal = computeArenaHullValuation(rb.shipId, shipData, rb.tier);
                            const worthNow = rb.gatheredCredits
                                + (Math.pow(2, obs[20]! * 6) - 1) * 25_000 * 0.50
                                + hullVal
                                + outfitVal;
                            const wlNow = worthLog(worthNow);
                            const hullUpgradedStep = hullVal > tr.lastHullVal + 500;
                            // Forgive ONLY the unavoidable 20% hull trade-in fee so upgrading hulls has zero friction!
                            const hullTradeTax = hullUpgradedStep ? Math.floor(0.20 * tr.lastHullVal) : 0;
                            const dWl = clamp(worthLog(worthNow + hullTradeTax) - tr.lastWorthLog, -2.5, 2.5);
                            const dOut = Math.max(0, outfitCnt - tr.lastOutfits);
                            const hpNow = 0.5 * (obs[3]! + obs[4]!);
                            const dHp = hpNow - tr.lastHpRatio;
                            const killBonus = pendingKillRew.get(botId) ?? 0;
                            if (killBonus > 0) pendingKillRew.set(botId, 0);
                            const dmgBonus = Math.min(1.0, pendingDmgRew.get(botId) ?? 0);
                            if (dmgBonus > 0) pendingDmgRew.set(botId, 0);
                            const rawAstDmg = pendingAstDmgRew.get(botId) ?? 0;
                            if (rawAstDmg > 0) pendingAstDmgRew.set(botId, 0);
                            // Only reward mining rock hits while cargo hold has room (< 95% full)
                            const astDmgBonus = obs[19]! < 0.95 ? Math.min(0.15, rawAstDmg) : 0;

                            // Exact real ArenaProtectionPlugin feedback ONLY
                            let disciplinePen = 0;
                            const prevFirePri = flat[prevBase + flActOff + 3]!;
                            const prevFireSec = flat[prevBase + flActOff + 4]!;
                            const firingAny = prevFirePri >= 0.5 || prevFireSec >= 0.5;
                            // New 3-state orbital sentry perimeter: ANY non-PD discharge inside 220u triggers
                            // Warning EMP (1s jam) -> 15s hostile defense & landing denial, even with 0 ships around!
                            if (tickInSafeOrbit && firingAny) {
                                disciplinePen -= 0.04;
                            }
                            if (newlyPortWarned) {
                                disciplinePen -= 0.35;
                            }
                            if (newlyPortAggroed) {
                                disciplinePen -= 0.85;
                            }
                            if (tickPortAggro) {
                                // Sentries fire ONLY inside 220u; extra penalty inside 220u teaches instant perimeter exit!
                                disciplinePen -= tickInSafeOrbit ? 0.08 : 0.02;
                            }
                            void shipCntOff;

                            // Corona / perimeter hazard penalty directly from exact obs[26], obs[27]
                            let hazardPen = 0;
                            if (obs[26]! > 0.99) hazardPen -= 0.04;
                            if (obs[27]! > 0.99) hazardPen -= 0.04;

                            // Optional strictly zero-bias Ng et al. potential-based exploration bridge (from-scratch only!)
                            let scratchPhiRew = 0;
                            if (scratchPotentialScale > 0) {
                                const phiNow = computeScratchPhi(obs);
                                const gammaPhi = Math.exp(-dtSec / 25);
                                scratchPhiRew = scratchPotentialScale * (gammaPhi * phiNow - tr.lastScratchPhi);
                                tr.lastScratchPhi = phiNow;
                            }

                            // Pure Net-Worth objective (`dWl * 3.0`) + value-proportional combat/mining bridges + rules!
                            const dodgeHpMult = (flat[prevBase + 16]! >= 0.25 && flat[prevBase + projCntOff]! > 0.5) ? 0.38 : 0.20;
                            flat[prevBase + flRewOff]! += dWl * 3.0
                                + killBonus
                                + dmgBonus
                                + astDmgBonus
                                + scratchPhiRew
                                + (dHp < -0.005 ? dHp * dodgeHpMult : 0)
                                + disciplinePen
                                + hazardPen;
                            void dOut;

                            tr.lastWorthLog = wlNow;
                            tr.lastHullVal = hullVal;
                            tr.lastTier = rb.tier;
                            tr.lastOutfits = outfitCnt;
                            tr.lastHpRatio = hpNow;
                        }
                    }

                    const dst = ensureFlatFlightCap(tr, tr.flatFlightCount + 1);
                    let wOff = tr.flatFlightCount * tr.flatFlightStride;
                    dst.set(obs.length === obsDim ? obs : obs.subarray(0, obsDim), wOff); wOff += obsDim;
                    dst.set(gruBefore.length === gruDim ? gruBefore : gruBefore.subarray(0, gruDim), wOff); wOff += gruDim;
                    dst.set(rawLogits.length === actDim ? rawLogits : rawLogits.subarray(0, actDim), wOff); wOff += actDim;
                    dst.set(sampled, wOff); wOff += actDim;
                    dst[wOff++] = 0; // rew
                    dst[wOff++] = dtSec;
                    dst[wOff++] = 0; // done
                    dst[wOff++] = tr.pendingNewEp ? 1 : 0;
                    dst[wOff++] = intent;
                    dst[wOff++] = intentResel ? 1 : 0;
                    dst[wOff++] = targetSlot !== undefined && targetSlot >= 0 ? targetSlot : 4;
                    dst[wOff++] = (validTargetShipCount ?? 0) >= 1 ? 1 : 0;
                    tr.flatFlightCount++;
                    tr.pendingNewEp = false;
                }
            },

            onDockDecision(botId, gruHidden, dockObs, undockProb) {
                if (!unifiedSet.has(botId)) return undockProb >= 0.5;
                const tr = trajs.get(botId)!;
                if (sim.nowMs - tr.lastDockEvalMs < 500) {
                    return tr.lastDockAct === 1;
                }
                tr.lastDockEvalMs = sim.nowMs;
                dockCalls++;
                const act = deterministic ? (undockProb >= 0.5 ? 1 : 0) : (actRng() < undockProb ? 1 : 0);
                tr.lastDockAct = act;
                if (act === 1) dockUndocks++;

                if (req.outBinPath) {
                    // Penalize pointless empty healthy re-docking (no cargo, cannot afford hull/outfit, healthy, no predator)
                    // once on the first tick of each new dock visit so Shuttles break out of 12s Earth/Mars re-dock loops!
                    const curFidx = trajFlightLen(tr) - 1;
                    if (curFidx >= 0 && curFidx !== tr.lastDockFlightIdx) {
                        tr.lastDockFlightIdx = curFidx;
                        if (tr.flatFlight && tr.flatFlightStride > 0) {
                            const pb = curFidx * tr.flatFlightStride;
                            if (
                                tr.flatFlight[pb + 5]! > 0.85
                                && tr.flatFlight[pb + 19]! < 0.02
                                && tr.flatFlight[pb + 21]! < 0.5
                                && tr.flatFlight[pb + 22]! < 0.5
                                && tr.flatFlight[pb + 59]! < 0.20
                            ) {
                                tr.flatFlight[pb + flRewOff]! -= 0.45;
                            }
                        } else if (tr.flight[curFidx]) {
                            const pf = tr.flight[curFidx]!;
                            if (
                                pf.obs[5]! > 0.85
                                && pf.obs[19]! < 0.02
                                && pf.obs[21]! < 0.5
                                && pf.obs[22]! < 0.5
                                && pf.obs[59]! < 0.20
                            ) {
                                pf.rew -= 0.45;
                            }
                        }
                    }
                    // Mild immediate shaping on top of unified continuous-time post-undock return:
                    // prevents AFK sitting when already 95%+ healed & safe!
                    const dockedNorm = dockObs[0]!;
                    const minHp = dockObs[2]!;
                    const hostileRel = dockObs[4]!;
                    const hostileDist = dockObs[5]!;
                    const dangerCamp = hostileRel > 0.05 && hostileDist < 0.65;
                    let imm = 0;
                    if (act === 0 && minHp >= 0.85 && !dangerCamp) imm = -0.20;
                    if (act === 1 && minHp >= 0.80 && !dangerCamp) imm = 0.20;
                    if (act === 0 && dockedNorm > 0.40 && !dangerCamp) imm -= 0.15;
                    tr.dock.push({
                        gruHidden: new Float32Array(gruHidden.subarray(0, unifiedW.gruDim)),
                        dockObs: new Float32Array(dockObs),
                        act,
                        oldProb: clamp(undockProb, 1e-4, 1 - 1e-4),
                        rew: imm,
                        dtSec: 0.5,
                        done: 0,
                        flightIdx: curFidx,
                        timeMs: sim.nowMs,
                    });
                }
                return act === 1;
            },

            onShopDecision(botId, gruHidden, candidateFeats, logits) {
                if (candidateFeats.length <= 1) return 0;
                const nC = Math.min(maxShopCands, candidateFeats.length);
                if (!unifiedSet.has(botId)) {
                    let bestIdx = 0;
                    let bestV = logits[0]!;
                    for (let i = 1; i < nC; i++) {
                        if (logits[i]! > bestV) {
                            bestV = logits[i]!;
                            bestIdx = i;
                        }
                    }
                    return bestIdx;
                }
                let act = 0;
                let logp = 0;
                if (deterministic) {
                    let bestV = logits[0]!;
                    for (let i = 1; i < nC; i++) {
                        if (logits[i]! > bestV) {
                            bestV = logits[i]!;
                            act = i;
                        }
                    }
                } else {
                    const invT = 1 / shopTemp;
                    let maxL = -Infinity;
                    for (let i = 0; i < nC; i++) {
                        const v = logits[i]! * invT;
                        if (v > maxL) maxL = v;
                    }
                    let sum = 0;
                    const probs = new Float64Array(nC);
                    for (let i = 0; i < nC; i++) {
                        const p = Math.exp(Math.max(-30, logits[i]! * invT - maxL));
                        probs[i] = p;
                        sum += p;
                    }
                    let u = actRng() * sum;
                    act = nC - 1;
                    for (let i = 0; i < nC; i++) {
                        u -= probs[i]!;
                        if (u <= 0) { act = i; break; }
                    }
                    logp = Math.log(Math.max(1e-6, probs[act]! / Math.max(1e-12, sum)));
                }

                const chosen = candidateFeats[act]!;
                if (act === 0 || chosen[0]! > 0.5) shopBuys.save++;
                else if (chosen[1]! > 0.5) shopBuys.hull++;
                else if (shopDim >= 30 && (chosen[22] ?? 0) > 0.5) shopBuys.sell++;
                else shopBuys.outfit++;

                if (req.outBinPath) {
                    const tr = trajs.get(botId)!;
                    const flat = new Float32Array(maxShopCands * shopDim);
                    for (let c = 0; c < nC; c++) {
                        const src = candidateFeats[c]!;
                        flat.set(src.length === shopDim ? src : src.subarray(0, shopDim), c * shopDim);
                    }
                    // Exact per-decision immediate shop reward/depreciation (aligned with fwd_ret_shop[f_idx+1]):
                    // Zero-churn invariant: max(regular outfit buy) + max(sell) <= 0.28 - 0.55 = -0.27 < 0 ALWAYS!
                    // Eliminates Buy->Sell 75%-refund credit burning while letting DTVB-SMDP reward real loadouts & capitals.
                    let offeredHull = false;
                    for (let c = 1; c < nC; c++) {
                        if ((candidateFeats[c]?.[1] ?? 0) > 0.5) {
                            offeredHull = true;
                            break;
                        }
                    }
                    let shopImmRew = 0;
                    if (act === 0 || chosen[0]! > 0.5) {
                        const saveProg = chosen[3] ?? 0;
                        const curTierEst = (chosen[12] ?? 0) * 7;
                        if (!offeredHull && saveProg > 0.10) {
                            // Saving toward next hull (including when docked at a non-home hub with full funds!)
                            shopImmRew = curTierEst < 2.5 ? 0.22 : 0.10;
                        } else if (offeredHull && curTierEst < 2.5) {
                            // Affordable hull upgrade is right in front of a Shuttle/T2 miner: don't hoard cash!
                            shopImmRew = -0.14;
                        }
                    } else if (act > 0 && chosen[1]! > 0.5) {
                        const curTierEst = (chosen[12] ?? 0) * 7;
                        const newTierEst = shopDim >= UNIFIED_V12_SHOP_FEAT_DIM ? (chosen[21] ?? 0) * 8 : curTierEst + 1;
                        const tierJump = newTierEst - curTierEst;
                        const cargoGain = Math.max(0, chosen[6] ?? 0);
                        const statGain = Math.max(0, chosen[4] ?? 0)
                            + Math.max(0, chosen[5] ?? 0)
                            + Math.max(0, chosen[11] ?? 0)
                            + cargoGain * (curTierEst < 3.5 ? 0.75 : 0.5);
                        if (tierJump > 0.25) {
                            const capitalBoost = newTierEst >= 7 ? 1.45 : newTierEst >= 5 ? 0.85 : newTierEst >= 4 ? 0.45 : 0;
                            shopImmRew = 0.85 + 0.65 * tierJump + 0.55 * statGain + capitalBoost;
                        } else if (tierJump >= -0.25 && (chosen[2] ?? 0) > 0.02 && (statGain > 0.20 || newTierEst >= 6.5)) {
                            const capStep = newTierEst >= 6.5 ? 0.70 : 0;
                            shopImmRew = 0.35 + 0.45 * statGain + capStep;
                        }
                    } else if (act > 0 && shopDim >= 30 && (chosen[22] ?? 0) > 0.5) {
                        // v15c zero-churn sell cost: reflects the REAL 75% refund credit loss so Buy->Sell can never be farmed!
                        const tight = (chosen[25] ?? 1) < 0.05 || (chosen[24] ?? 1) < 0.25;
                        shopImmRew = tight ? -0.55 : -0.85;
                    } else if (act > 0 && chosen[0]! < 0.5) {
                        const curTierEst = (chosen[12] ?? 0) * 7;
                        if (shopDim >= UNIFIED_V12_SHOP_FEAT_DIM && (chosen[18] ?? 0) > 0.5) {
                            // Escape Pod: huge value on T1+ ships & Capitals, but burning 25k on a 10k T0 Shuttle delays Heavy Shuttle!
                            shopImmRew = curTierEst >= 4.0 ? 0.65 : (curTierEst >= 0.85 ? 0.28 : -0.20);
                        } else if (shopDim >= UNIFIED_V12_SHOP_FEAT_DIM && (chosen[19] ?? 0) > 0.5) {
                            shopImmRew = 0.40; // Cloaking Device / Cloak Organ (Buy+Sell = 0.40 - 0.55 = -0.15 < 0)
                        } else if (shopDim >= UNIFIED_V12_SHOP_FEAT_DIM && (chosen[19] ?? 0) < -0.5) {
                            shopImmRew = 0.75; // Vell-os Attunement License (non-sellable)
                        } else if (curTierEst < 1.5) {
                            // Tier 0-1 Shuttles: encourage mining/speed upgrades, strongly discourage junk-outfit spam
                            // that traps Heavy Shuttles at T1 instead of saving 80k-250k for T2/T3 faction warships or miners!
                            const isMiningGear = (chosen[9] ?? 0) > 0.5 || (chosen[10] ?? 0) > 0.5;
                            shopImmRew = isMiningGear ? 0.15 : (-0.28 - 0.40 * clamp(chosen[2] ?? 0, 0, 1));
                        } else if (curTierEst < 2.5) {
                            // Tier 2 hulls: mild mining/speed boost, discourage disposable junk spam
                            const isMiningGear = (chosen[9] ?? 0) > 0.5 || (chosen[10] ?? 0) > 0.5;
                            shopImmRew = isMiningGear ? 0.08 : (-0.10 - 0.30 * clamp(chosen[2] ?? 0, 0, 1));
                        } else {
                            // Tier 3-8 warships & capitals: bounded positive credit (<= 0.28) so Buy+Sell <= -0.27 < 0,
                            // letting DTVB-SMDP drive genuine full-arsenal outfitting & capital saving!
                            const outGain = clamp(
                                Math.max(0, chosen[4] ?? 0)
                                + Math.max(0, chosen[5] ?? 0)
                                + Math.max(0, chosen[6] ?? 0) * 0.6
                                + Math.max(0, chosen[7] ?? 0) * 0.4
                                + Math.max(0, chosen[8] ?? 0) * 0.6
                                + ((shopDim >= UNIFIED_V12_SHOP_FEAT_DIM && (chosen[20] ?? 0) > 0.5) ? 0.30 : 0)
                                + ((chosen[16] ?? 0) > 0.5 ? 0.18 : 0),
                                0,
                                2.0,
                            );
                            const dupFrac = clamp(chosen[13] ?? 0, 0, 1);
                            if (curTierEst >= 5.5) {
                                shopImmRew = clamp(0.04 + 0.14 * outGain - 0.14 * dupFrac, -0.15, 0.28);
                            } else {
                                shopImmRew = clamp(0.02 + 0.12 * outGain - 0.14 * clamp(chosen[2] ?? 0, 0, 1) - 0.12 * dupFrac, -0.20, 0.24);
                            }
                        }
                    }
                    tr.shop.push({
                        gruHidden: new Float32Array(gruHidden.subarray(0, unifiedW.gruDim)),
                        numCands: nC,
                        candFeats: flat,
                        actIdx: act,
                        oldLogp: logp,
                        rew: shopImmRew,
                        dtSec: 0,
                        done: 0,
                        flightIdx: trajFlightLen(tr) - 1,
                        timeMs: sim.nowMs,
                    });
                }
                return act;
            },
        });

    if (req.startPhase === 'skirmish') {
        // Spawn all 16 warships first, then gather into open-space Sol battle ring (-1800, +1800)
        // far from all inhabited hub safe-orbits and central solar corona for 10x live-fire combat density!
        await sim.stepSeconds(1.0);
        if (megaWorld) {
            const cx = -1_800;
            const cy = 1_800;
            let idx = 0;
            for (const [, ent] of megaWorld.entities) {
                if (!ent.components.has(ConquestBotComponent)) continue;
                const mov = ent.components.get(MovementStateComponent);
                if (mov) {
                    const ang = (idx / 16) * Math.PI * 2 + (rng() - 0.5) * 0.25;
                    const rad = 520 + rng() * 380;
                    mov.position.x = cx + Math.cos(ang) * rad;
                    mov.position.y = cy + Math.sin(ang) * rad;
                    mov.velocity.x = 0;
                    mov.velocity.y = 0;
                    mov.rotation.angle = Math.atan2(cx - mov.position.x, -(cy - mov.position.y));
                }
                const prot = ent.components.get(ArenaProtectionComponent);
                if (prot) {
                    prot.spawnProtected = false;
                    prot.safeOrbit = false;
                }
                idx++;
            }
        }
        await sim.stepSeconds(durationSec);
    } else {
        await sim.stepSeconds(durationSec);
    }

    // Also flush corona/perimeter check & final worth delta on last flight step (using real retail hull/outfit prices!)
    const finalShips: Record<string, number> = {};
    let podCount = 0;
    let cloakCount = 0;
    let wpnOutfitCount = 0;
    let capitalCount = 0;
    for (const botId of unifiedSet) {
        const tr = trajs.get(botId)!;
        const rb = sim.matchController.getRosterBot(botId);
        if (rb) {
            const sId = rb.shipId ?? `tier:${rb.tier}`;
            finalShips[sId] = (finalShips[sId] ?? 0) + 1;
            const shipObj = rb.shipId ? sim.gameData.data.Ship.getCached?.(rb.shipId) : undefined;
            const shipCost = shipObj?.cost ?? 0;
            if (shipCost >= 7_000_000 || rb.shipId === 'nova:175') capitalCount++;
            let outfitVal = 0;
            if (rb.ownedOutfits) {
                for (const [oid, cnt] of Object.entries(rb.ownedOutfits)) {
                    if (cnt <= 0) continue;
                    if (oid === 'nova:188') podCount += cnt;
                    const od = sim.gameData.data.Outfit.getCached?.(oid);
                    if (od?.cloak) cloakCount += cnt;
                    // Count non-pod, non-ammo real weapon/upgrade outfits!
                    if (oid !== 'nova:188' && od && (
                        (od.weapons && Object.keys(od.weapons).length > 0)
                        || (od.physics.shield ?? 0) > 0 || (od.physics.armor ?? 0) > 0
                        || (od.physics.energyRecharge ?? 0) > 0 || (od.physics.freeMass ?? 0) < 0
                        || (od.physics.speed ?? 0) > 0 || od.repairSystem || oid.startsWith('conquest:')
                    )) {
                        wpnOutfitCount += cnt;
                    }
                    const op = od?.price;
                    outfitVal += cnt * (op && op > 0 ? op : 28_000);
                }
            }
            if (!tr.pendingNewEp) {
                const hullVal = shipCost > 0 ? shipCost : hullCumulativeCost(rb.tier);
                const worthNow = rb.gatheredCredits + hullVal + outfitVal;
                const wlNow = worthLog(worthNow);
                const finalBonus = clamp(wlNow - tr.lastWorthLog, -2.5, 2.0) * 1.2;
                if (tr.flatFlightCount > 0 && tr.flatFlight) {
                    tr.flatFlight[(tr.flatFlightCount - 1) * tr.flatFlightStride + flRewOff]! += finalBonus;
                } else if (tr.flight.length > 0) {
                    tr.flight[tr.flight.length - 1]!.rew += finalBonus;
                }
            }
        }
    }

    setUnifiedBrainHook(undefined);
    clearBotIdAiBackendOverrides();

    let counts = { flightN: 0, dockN: 0, shopN: 0 };
    if (req.outBinPath) {
        counts = writeBinaryDataset(
            req.outBinPath,
            trajs.values(),
            unifiedW.gruDim,
            obsDim,
            actDim,
            shopDim,
            maxShopCands,
            Boolean((req as { fp16Obs?: boolean }).fp16Obs),
        );
    }

    const unifiedStats = summarizeRosterGroup(sim, unifiedSet, killCounts, deathCounts);
    const champStats = champSet.size > 0 ? summarizeRosterGroup(sim, champSet, killCounts, deathCounts) : undefined;
    const steStats = steSet.size > 0 ? summarizeRosterGroup(sim, steSet, killCounts, deathCounts) : undefined;
    const heurStats = heurSet.size > 0 ? summarizeRosterGroup(sim, heurSet, killCounts, deathCounts) : undefined;
    const liveScoreByPreset = new Map<number, { sum: number; cnt: number }>();
    const rosterBotNetWorth = (rb: { shipId?: string; tier: number; gatheredCredits: number; ownedOutfits?: Record<string, number> }): number => {
        const shipData = rb.shipId ? sim.gameData.data.Ship.getCached?.(rb.shipId) : undefined;
        const hullVal = computeArenaHullValuation(rb.shipId, shipData, rb.tier);
        let outfitVal = 0;
        if (rb.ownedOutfits) {
            for (const [oid, cnt] of Object.entries(rb.ownedOutfits)) {
                if (cnt <= 0) continue;
                const op = sim.gameData.data.Outfit.getCached?.(oid)?.price;
                outfitVal += cnt * (op && op > 0 ? op : 28_000);
            }
        }
        return rb.gatheredCredits + hullVal + outfitVal;
    };
    for (const bId of unifiedSet) {
        const pIdx = presetIdxByBot.get(bId);
        if (pIdx === undefined) continue;
        const rb = sim.matchController.getRosterBot(bId);
        if (!rb) continue;
        const sc = Math.round(worthLog(rosterBotNetWorth(rb)) * 500);
        const acc = liveScoreByPreset.get(pIdx);
        if (acc) {
            acc.sum += sc;
            acc.cnt++;
        } else {
            liveScoreByPreset.set(pIdx, { sum: sc, cnt: 1 });
        }
    }
    const leagueResults: Array<{ path: string; score: number; worth: number; kd: number; beatLive: boolean }> = [];
    for (const [bId, snapPath] of leagueBotSnapPath) {
        const rb = sim.matchController.getRosterBot(bId);
        if (!rb) continue;
        const ks = killCounts.get(bId) ?? rb.kills ?? 0;
        const ds = deathCounts.get(bId) ?? rb.deaths ?? 0;
        const wTotal = rosterBotNetWorth(rb);
        const sc = Math.round(worthLog(wTotal) * 500);
        const pIdx = presetIdxByBot.get(bId);
        const band = pIdx !== undefined ? liveScoreByPreset.get(pIdx) : undefined;
        const refScore = band && band.cnt > 0 ? band.sum / band.cnt : unifiedStats.avgScore;
        leagueResults.push({
            path: snapPath,
            score: sc,
            worth: Math.round(wTotal),
            kd: ks / Math.max(1, ds),
            beatLive: sc > refScore,
        });
    }

    // Suppress unused import warning on MEGA_SAFE_RADIUS / MEGA_STAR_CORONA_RADIUS
    void MEGA_SAFE_RADIUS;
    void MEGA_STAR_CORONA_RADIUS;
    void pendingDeathFlag;
    void ShieldComponent;
    void ArmorComponent;

    return {
        ok: true,
        mode: deterministic && !req.outBinPath ? 'eval' : 'rollout',
        ...counts,
        dockCalls,
        dockUndocks,
        shopBuys,
        intentCounts,
        firePriRate: totalFlightTicks > 0 ? firePriTicks / totalFlightTicks : 0,
        navTacDivRate: totalFlightTicks > 0 ? navTacDivTicks / totalFlightTicks : 0,
        tgtNonNearestRate: tgtMultiShipTicks > 0 ? tgtNonNearestTicks / tgtMultiShipTicks : 0,
        cloakAvailTicks,
        cloakUseTicks,
        portDeaths,
        portWarns,
        portAggros,
        finalShips,
        podCount,
        cloakCount,
        wpnOutfitCount,
        capitalCount,
        unifiedStats,
        champStats,
        steStats,
        heurStats,
        leagueResults,
    };
}

async function main(): Promise<void> {
    tryEnableNativeBitnetAccel();
    const retail = loadRetailGameDataSync();
    if (!retail.isRetail || retail.gameData.data.Ship.getCached('nova:128')?.name !== 'Shuttle') {
        throw new Error(
            `[UnifiedWorker] Refusing to train on synthetic data! isRetail=${retail.isRetail}, `
            + `nova:128=${retail.gameData.data.Ship.getCached('nova:128')?.name}`,
        );
    }
    const baselines = reloadBaselineBrains();

    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    for await (const line of rl) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
            const req = JSON.parse(trimmed) as Record<string, unknown>;
            const cmd = req.cmd as string;
            if (cmd === 'quit') break;
            if (cmd === 'record_demos') {
                const res = await runRecordDemos(
                    req as { seed?: number; durationSec?: number; outBinPath: string; r224Fraction?: number; teacherMode?: 'champion' | 'v3' | 'v3_v6_mix' | 'v7_v3_mix' | 'v8_v7_mix'; teacherWeightsPath?: string },
                    retail.gameData,
                    retail.isRetail,
                    baselines,
                );
                process.stdout.write(`${JSON.stringify(res)}\n`);
            } else if (cmd === 'rollout' || cmd === 'eval') {
                const res = await runPpoRollout(
                    req as {
                        weightsPath: string;
                        outBinPath?: string;
                        seed?: number;
                        durationSec?: number;
                        unifiedCount?: number;
                        oppMode?: 'champion_mix' | 'champion_only' | 'selfplay' | 'four_way' | 'curriculum' | 'league' | 'vs_v3' | 'dual_league' | 'v3_v6_gauntlet' | 'triple_league' | 'v7_gauntlet' | 'quad_league' | 'v8_gauntlet' | 'pure_rl_league' | 'pure_rl_eval' | 'h2h_8v8';
                        leaguePoolPaths?: string[];
                        leagueSlotPaths?: string[];
                        startPhase?: 'early' | 'midgame' | 'skirmish' | 'endgame';
                        turnStd?: number;
                        bernTemp?: number;
                        shopTemp?: number;
                        deterministic?: boolean;
                    },
                    retail.gameData,
                    retail.isRetail,
                    baselines,
                );
                process.stdout.write(`${JSON.stringify(res)}\n`);
            } else {
                process.stdout.write(`${JSON.stringify({ ok: false, error: `Unknown cmd: ${cmd}` })}\n`);
            }
        } catch (err) {
            process.stdout.write(`${JSON.stringify({ ok: false, error: String(err) })}\n`);
        }
    }
}

void main();
