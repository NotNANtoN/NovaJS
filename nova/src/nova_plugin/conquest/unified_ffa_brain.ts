/**
 * Unified End-to-End Zero-STE Pure-BitNet Brain (`unified_ffa_w1a1_v1`) for `ffa_mega`.
 *
 * Replaces all 3 legacy brains (Dogfighter + Miner + Macro) + scripted flight steering
 * with ONE unified Pure-BitNet (W1A1 + 318-byte inline WASM SIMD128 `i8x16.popcnt`)
 * trained jointly on full 16-bot real-retail `ffa_mega` net worth, ship power, and FFA score:
 *
 *   - Unified ego-centric observation (`UNIFIED_OBS_DIM = 205` floats):
 *       * Core self / economy / ship value / planet / hazard context (`45`)
 *       * Top-4 hostile ships attention (`1 + 4*9 = 37`)
 *       * Top-6 incoming hostile projectiles attention (`1 + 6*6 = 37`)
 *       * Top-6 asteroids & comets attention (`1 + 6*8 = 49`)
 *       * Top-6 floating ore attention (`1 + 6*6 = 37`)
 *   - Shared 2-block Deep Balanced 1-bit Pure-BitNet trunk (`R = 256`, `GRU-32`)
 *   - 3 event-triggered heads (exact policy-gradient factorization, ZERO STE):
 *       1. Flight Head (20 Hz in space): `[turn, thrust, brake, fire_pri, fire_sec, land_or_harvest]`
 *       2. Dock Stay-vs-Undock Head (2 Hz ONLY while docked): reads `(h_next[32], dockObs[12])`
 *       3. Universal Stat-Delta Shopper Head (ONLY when docked with credits): scores every
 *          affordable hull/outfit + "Save Cash" candidate using `(h_next[32], shopFeat[18])`
 */

import { Entity } from 'nova_ecs/entity';
import { EntityMap } from 'nova_ecs/entity_map';
import { MovementPhysics, MovementState } from 'nova_ecs/plugins/movement_plugin';
import { GameDataInterface } from 'novadatainterface/GameDataInterface';
import { OutfitData } from 'novadatainterface/OutfitData';
import { ShipData } from 'novadatainterface/ShipData';
import { ammoOutfitIds } from 'novadatainterface/WeaponData';
import { bareResourceId, sameResourceId } from '../../common/resource_id';
import {
    ARENA_PORT_DEFENSE_ORBIT_RADIUS,
    ARENA_PORT_DEFENSE_RANGE,
    ArenaProtectionComponent,
    isPlanetHostileToStatus,
    isPlanetWarningStatus,
} from '../arena_protection_component';
import { CloakDeviceComponent, CloakStateComponent } from '../cloaking_plugin';
import {
    conquestCargoUnitPrice,
    effectiveArenaOutfitPrice,
    isCloakOutfitData,
    planetaryHarvestYieldForPlanet,
} from '../conquest_cargo';
import {
    CONQUEST_ORE_SCATTER_DELAY_MS,
    ConquestBotBrain,
    ConquestBotState,
    ShipCombatProfile,
    computeRecentIncomingDps,
    estimateHullCombatTier,
} from '../conquest_config';
import { WeaponsComponent } from '../fire_weapon_plugin';
import { ArmorComponent } from '../health_plugin';
import {
    getMegaHubSpec,
    isDoctrineHomeHub,
    isMegaShipAllowedForDoctrine,
    isVellosAllowedForDoctrine,
    MEGA_OUTPOST_UTILITY_OUTFITS,
    resolveMegaBotDoctrine,
} from '../mega_system_hubs';
import {
    MEGA_SAFE_RADIUS,
    MEGA_STAR_CORONA_RADIUS,
} from '../mega_system_layout';
import { classifyWeaponOrdnanceTier } from '../npc_fighter_ai';
import { OutfitsState } from '../outfit_plugin';
import {
    planetaryHarvestMaxRange,
    PlanetaryVeinReserveState,
} from '../planetary_harvest_plugin';
import { ProjectileComponent } from '../projectile_data';
import { BAY_WEAPON_FIGHTER_OUTFIT } from '../weapon_plugin';
import { WeaponsState } from '../weapons_state';
import {
    F32SimdLayerHandle,
    F32SimdScratchSlot,
    W1A1SimdArena,
    W1A1SimdLayerHandle,
} from './bitnet_simd_wasm';
import {
    extractShipWeaponCapabilities,
    SCRATCH_WEAPON_CAPS,
} from './dogfight_mlp';
import {
    DOCK_WAIT_OBS_DIM,
    estimateShipDataDps,
    fillHullUpgradeFeatures,
    fillOutfitPurchaseFeatures,
    fillSaveCreditsFeatures,
    SHOPPER_FEAT_DIM,
    ShopCandidateContext,
} from './macro_policy_mlp';
import {
    ConquestAsteroidsRows,
    ConquestOresRows,
    ConquestProjectilesRows,
    ConquestSystemPlanet,
    upgradeCostForTier,
    wrappedDelta,
} from './runtime';
import bundledUnifiedWeightsJson from './unified_ffa_weights.json';

// ── Exact Observation & Architecture Dimensions ─────────────────────────────

export const UNIFIED_CORE_DIM = 60;
export const UNIFIED_CORE_EMB_DIM = 64;

export const UNIFIED_MAX_SHIPS = 4;
export const UNIFIED_SHIP_DIM = 12; // [dx,dy,dvx,dvy,dist,sinAng,cosAng,hp,relRating,isDisabled,isInvuln,enemyAimingAtMe]
export const UNIFIED_SHIP_HEADS = 2; // head 0 = threat/context attn, head 1 = target-lock attn
export const UNIFIED_SHIP_CNT_OFF = UNIFIED_CORE_DIM; // 60
export const UNIFIED_SHIP_DATA_OFF = UNIFIED_SHIP_CNT_OFF + 1; // 61

export const UNIFIED_MAX_PROJS = 6;
export const UNIFIED_PROJ_DIM = 6;
export const UNIFIED_PROJ_CNT_OFF = UNIFIED_SHIP_DATA_OFF + UNIFIED_MAX_SHIPS * UNIFIED_SHIP_DIM; // 109
export const UNIFIED_PROJ_DATA_OFF = UNIFIED_PROJ_CNT_OFF + 1; // 110

export const UNIFIED_MAX_ASTS = 6;
export const UNIFIED_AST_DIM = 8;
export const UNIFIED_AST_CNT_OFF = UNIFIED_PROJ_DATA_OFF + UNIFIED_MAX_PROJS * UNIFIED_PROJ_DIM; // 146
export const UNIFIED_AST_DATA_OFF = UNIFIED_AST_CNT_OFF + 1; // 147

export const UNIFIED_MAX_ORES = 6;
export const UNIFIED_ORE_DIM = 6;
export const UNIFIED_ORE_CNT_OFF = UNIFIED_AST_DATA_OFF + UNIFIED_MAX_ASTS * UNIFIED_AST_DIM; // 195
export const UNIFIED_ORE_DATA_OFF = UNIFIED_ORE_CNT_OFF + 1; // 196

export const UNIFIED_MAX_PLANETS = 7;
export const UNIFIED_PLANET_DIM = 9; // [dx,dy,ux,uy,dist,inZone,mktMult-1,danger,kind]
export const UNIFIED_PLANET_CNT_OFF = UNIFIED_ORE_DATA_OFF + UNIFIED_MAX_ORES * UNIFIED_ORE_DIM; // 232
export const UNIFIED_PLANET_DATA_OFF = UNIFIED_PLANET_CNT_OFF + 1; // 233

export const UNIFIED_RADAR_SECTORS = 16;
export const UNIFIED_RADAR_CH = 3; // [danger+explosions+corona, incoming_projs, opportunity]
export const UNIFIED_RADAR_OUT_CH = 8;
export const UNIFIED_RADAR_DIM = UNIFIED_RADAR_SECTORS * UNIFIED_RADAR_CH; // 48
export const UNIFIED_RADAR_OFF = UNIFIED_PLANET_DATA_OFF + UNIFIED_MAX_PLANETS * UNIFIED_PLANET_DIM; // 296

export const UNIFIED_OBS_DIM = UNIFIED_RADAR_OFF + UNIFIED_RADAR_DIM; // 344
export const UNIFIED_V12_CORE_DIM = 68;
export const UNIFIED_V12_SHIP_CNT_OFF = UNIFIED_V12_CORE_DIM; // 68
export const UNIFIED_V12_SHIP_DATA_OFF = UNIFIED_V12_SHIP_CNT_OFF + 1; // 69
export const UNIFIED_V12_PROJ_CNT_OFF = UNIFIED_V12_SHIP_DATA_OFF + UNIFIED_MAX_SHIPS * UNIFIED_SHIP_DIM; // 117
export const UNIFIED_V12_PROJ_DATA_OFF = UNIFIED_V12_PROJ_CNT_OFF + 1; // 118
export const UNIFIED_V12_AST_CNT_OFF = UNIFIED_V12_PROJ_DATA_OFF + UNIFIED_MAX_PROJS * UNIFIED_PROJ_DIM; // 154
export const UNIFIED_V12_AST_DATA_OFF = UNIFIED_V12_AST_CNT_OFF + 1; // 155
export const UNIFIED_V12_ORE_CNT_OFF = UNIFIED_V12_AST_DATA_OFF + UNIFIED_MAX_ASTS * UNIFIED_AST_DIM; // 203
export const UNIFIED_V12_ORE_DATA_OFF = UNIFIED_V12_ORE_CNT_OFF + 1; // 204
export const UNIFIED_V12_MAX_PLANETS = 10; // All 7 Sol hubs/outposts + 3 best rich extraction worlds
export const UNIFIED_V12_PLANET_DIM = 12; // [dx,dy,ux,uy,dist,inZone,mktMult-1,danger,kind,veinOrShipyard,hubFaction,canUpOrPort650]
export const UNIFIED_V12_PLANET_CNT_OFF = UNIFIED_V12_ORE_DATA_OFF + UNIFIED_MAX_ORES * UNIFIED_ORE_DIM; // 240
export const UNIFIED_V12_PLANET_DATA_OFF = UNIFIED_V12_PLANET_CNT_OFF + 1; // 241
export const UNIFIED_V12_RADAR_OFF = UNIFIED_V12_PLANET_DATA_OFF + UNIFIED_V12_MAX_PLANETS * UNIFIED_V12_PLANET_DIM; // 361
export const UNIFIED_V12_OBS_DIM = UNIFIED_V12_RADAR_OFF + UNIFIED_RADAR_DIM; // 409
export const UNIFIED_V12_FLIGHT_ACT_DIM = 7; // [turn, thrust, brake, fire_pri, fire_sec, land_or_harvest, cloak]
export const UNIFIED_V12_SHOP_FEAT_DIM = 22; // 18 legacy + [isEscapePod, isCloakOrLicense, isBayOrTurret, tierOrMassNorm]

// v13 Hub-Aware Ammo Routing, Unarmed Detection & Outfit Selling Schema (obsDim=457, shopDim=30)
export const UNIFIED_V13_CORE_DIM = 76; // 68 v12 + [isUnarmed, ammoDepletionUrgency, bayFighterRatio, netFreeMassNorm, freeMountsNorm, bestRefillUx, bestRefillUy, hasAffordableHubUpgrade]
export const UNIFIED_V13_SHIP_CNT_OFF = UNIFIED_V13_CORE_DIM; // 76
export const UNIFIED_V13_SHIP_DATA_OFF = UNIFIED_V13_SHIP_CNT_OFF + 1; // 77
export const UNIFIED_V13_PROJ_CNT_OFF = UNIFIED_V13_SHIP_DATA_OFF + UNIFIED_MAX_SHIPS * UNIFIED_SHIP_DIM; // 125
export const UNIFIED_V13_PROJ_DATA_OFF = UNIFIED_V13_PROJ_CNT_OFF + 1; // 126
export const UNIFIED_V13_AST_CNT_OFF = UNIFIED_V13_PROJ_DATA_OFF + UNIFIED_MAX_PROJS * UNIFIED_PROJ_DIM; // 162
export const UNIFIED_V13_AST_DATA_OFF = UNIFIED_V13_AST_CNT_OFF + 1; // 163
export const UNIFIED_V13_ORE_CNT_OFF = UNIFIED_V13_AST_DATA_OFF + UNIFIED_MAX_ASTS * UNIFIED_AST_DIM; // 211
export const UNIFIED_V13_ORE_DATA_OFF = UNIFIED_V13_ORE_CNT_OFF + 1; // 212
export const UNIFIED_V13_MAX_PLANETS = 10;
export const UNIFIED_V13_PLANET_DIM = 16; // 12 v12 + [canRefillMyAmmo, canBuyBetterArmedShip, canBuyUsefulOutfit, isVellosOrMajorHub]
export const UNIFIED_V13_PLANET_CNT_OFF = UNIFIED_V13_ORE_DATA_OFF + UNIFIED_MAX_ORES * UNIFIED_ORE_DIM; // 248
export const UNIFIED_V13_PLANET_DATA_OFF = UNIFIED_V13_PLANET_CNT_OFF + 1; // 249
export const UNIFIED_V13_RADAR_OFF = UNIFIED_V13_PLANET_DATA_OFF + UNIFIED_V13_MAX_PLANETS * UNIFIED_V13_PLANET_DIM; // 409
export const UNIFIED_V13_OBS_DIM = UNIFIED_V13_RADAR_OFF + UNIFIED_RADAR_DIM; // 457
export const UNIFIED_V13_SHOP_FEAT_DIM = 30; // 22 v12 + [isSell, curIsUnarmed, curNetFreeMassNorm, curFreeMountsNorm, candIsUnarmed, candNetFreeMassOrFreedNorm, candNeedsOffHubAmmo, curHubFaction]

export const UNIFIED_MAX_OBS_DIM = UNIFIED_V13_OBS_DIM;
export const UNIFIED_MAX_FLIGHT_ACT_DIM = UNIFIED_V12_FLIGHT_ACT_DIM;
export const UNIFIED_MAX_SHOP_FEAT_DIM = UNIFIED_V13_SHOP_FEAT_DIM;

export const UNIFIED_V3_SHIP_DIM = 9;
export const UNIFIED_V3_PROJ_CNT_OFF = UNIFIED_SHIP_DATA_OFF + UNIFIED_MAX_SHIPS * UNIFIED_V3_SHIP_DIM; // 97
export const UNIFIED_V3_AST_CNT_OFF = UNIFIED_V3_PROJ_CNT_OFF + 1 + UNIFIED_MAX_PROJS * UNIFIED_PROJ_DIM; // 134
export const UNIFIED_V3_ORE_CNT_OFF = UNIFIED_V3_AST_CNT_OFF + 1 + UNIFIED_MAX_ASTS * UNIFIED_AST_DIM; // 183
export const UNIFIED_V3_OBS_DIM = UNIFIED_V3_ORE_CNT_OFF + 1 + UNIFIED_MAX_ORES * UNIFIED_ORE_DIM; // 220
export const UNIFIED_V3_TRUNK_IN = UNIFIED_CORE_DIM + 144; // 204

export const UNIFIED_ATTN_H = 16;
export const UNIFIED_PROJ_HEADS = 2;
export const UNIFIED_TRUNK_IN =
    UNIFIED_CORE_DIM
    + UNIFIED_ATTN_H * (1 + UNIFIED_SHIP_HEADS) // ships: max + 2-head attn (48)
    + UNIFIED_ATTN_H * (1 + UNIFIED_PROJ_HEADS) // projs: max + 2-head attn (48)
    + UNIFIED_ATTN_H * 2 // asts: max + attn (32)
    + UNIFIED_ATTN_H * 2 // ores: max + attn (32)
    + UNIFIED_ATTN_H * 2 // planets: max + attn (32)
    + UNIFIED_RADAR_OUT_CH * 4; // 4-quadrant circular-conv radar (32) => 60 + 224 = 284
export const UNIFIED_V5_TRUNK_IN = UNIFIED_TRUNK_IN - UNIFIED_CORE_DIM + UNIFIED_CORE_EMB_DIM; // 64 + 224 = 288

export const UNIFIED_MAX_RES_H = 1024;
export const UNIFIED_GRU_H = 32;
export const UNIFIED_MAX_GRU_H = 64;
export type UnifiedRnnType = 'gru' | 'none';
export const UNIFIED_INTENT_DIM = 5; // 0=gather, 1=haul_dock, 2=harvest, 3=attack, 4=retreat
export const UNIFIED_FLIGHT_ACT_DIM = 6; // [turn, thrust, brake, fire_pri, fire_sec, land_or_harvest]
export const UNIFIED_DOCK_H = 24;
export const UNIFIED_SHOP_H = 24;

export interface UnifiedFfaWeightsJson {
    version: number;
    trained: boolean;
    arch: 'unified_ffa_w1a1_v1';
    obsDim: number;
    resH: number;
    gruDim: number;
    rnnType?: UnifiedRnnType;
    flightActDim: number;
    dockDim: number;
    dockH: number;
    shopDim: number;
    shopH: number;
    encBits?: 8 | 16;

    // 5 attention encoders (ships 2-head in v4 / 1-head in v3, projs 2-head, asts, ores, optional planets + radar)
    scaleS1: number; s1: string; sb1: number[];
    scaleS2: number; s2: string; sb2: number[]; sa: number[]; sab: number | number[];
    scaleP1: number; p1: string; pb1: number[];
    scaleP2: number; p2: string; pb2: number[]; pa: number[]; pab: number[];
    scaleA1: number; a1: string; ab1: number[];
    scaleA2: number; a2: string; ab2: number[]; aa: number[]; aab: number;
    scaleO1: number; o1: string; ob1: number[];
    scaleO2: number; o2: string; ob2: number[]; oa: number[]; oab: number;
    scalePl1?: number; pl1?: string; plb1?: number[];
    scalePl2?: number; pl2?: string; plb2?: number[]; pla?: number[]; plab?: number;
    scaleRad?: number; radW?: string; radB?: number[];
    // Optional v5 continuous CoreEncoder (60 -> 64 + centeredRmsNormSiLU) so fc1 1-bit sign() sees all [0,1] core features!
    scaleCoreEnc?: number; coreEncW?: string; coreEncB?: number[];
    // Optional v9 unblinded signed attention/radar encoders + per-channel learned threshold zBias before fc1 sign()!
    signedEnc?: boolean;
    zBias?: number[];

    // 5 Pure-BitNet 1-bit W1A1 layers (fc1, gru_ih, fc2, fc_g, fc2b)
    w1Bin: string; w1Alpha: number[]; b1: number[];
    wGiBin: string; wGiAlpha: number[]; bGi: number[];
    scaleWgh: number; wGh: string; bGh: number[];
    w2Bin: string; w2Alpha: number[]; b2: number[];
    wGBin: string; wGAlpha: number[];
    w2bBin: string; w2bAlpha: number[]; b2b: number[];
    // Optional v7 3rd Pure-BitNet 1-bit residual block (fc2c: H -> H)
    w2cBin?: string; w2cAlpha?: number[]; b2c?: number[];
    // Optional v14 4th Pure-BitNet 1-bit residual block (fc2d: H -> H)
    w2dBin?: string; w2dAlpha?: number[]; b2d?: number[];

    // Optional v14 Block A: Post-Centered RMSNorm after SiLU (fixes negative-sink & bitH collapse)
    postCenterNorm?: boolean;
    // Optional v15 Algebraic Channel Soft-Cap y / (1 + |y|/cap) before CenteredRMSNorm (cures 1-bit sign-alignment sinks!)
    trunkSoftcap?: number;

    // Optional v14 Block B: Full Depth-Wise Attention Residuals (FullAttnRes)
    hasAttnRes?: boolean;
    attnResSites?: number;
    scaleAttnResQ?: number; attnResQ?: string;
    attnResB?: number[];

    // Optional v14 Block C: 20 Hz Dual-Router Continuous Soft-MoE (deletes 500ms argmax & FiLM!)
    hasDualRouter?: boolean;
    routerTau?: number;
    scaleWNavH?: number; wNavH?: string;
    scaleWNavG?: number; wNavG?: string;
    scaleWNavCore?: number; wNavCore?: string;
    bNav?: number[];
    scaleWTacH?: number; wTacH?: string;
    scaleWTacG?: number; wTacG?: string;
    scaleWTacCore?: number; wTacCore?: string;
    bTac?: number[];

    // Optional v14 Block D: Explicit RL 5-Slot TargetPointerHead (4 ships + none/asteroid)
    hasTargetPointer?: boolean;
    scaleWTgtQg?: number; wTgtQg?: string;
    scaleWTgtQe?: number; wTgtQe?: string;
    wTgtNone?: number[]; bTgtNone?: number;

    // Optional 5-way Hierarchical Intent Head + FiLM gating on h3 (ZERO STE!)
    hasIntentHead?: boolean;
    scaleWIntH?: number; wIntH?: string;
    scaleWIntG?: number; wIntG?: string;
    scaleWIntCore?: number; wIntCore?: string;
    bInt?: number[];
    scaleWIntGate?: number; wIntGate?: string;
    scaleWIntShift?: number; wIntShift?: string;
    wIntFlightBias?: number[];

    // Flight head + GRU direct skip + core skip (per-intent [5*6*45] when hasIntentHead)
    scaleWFlight: number; wFlight: string; bFlight: number[];
    scaleWGOut: number; wGOut: string;
    scaleWSkip: number; wSkip: string;

    // Dock stay-vs-undock head: (GRU_H + 12) -> dockH -> 1
    scaleWD1: number; wD1: string; bD1: number[];
    wD2: number[]; bD2: number;

    // Universal shopper head: (GRU_H + 18) -> shopH -> 1
    scaleWSh1: number; wSh1: string; bSh1: number[];
    wSh2: number[]; bSh2: number;
    meta?: Record<string, unknown>;
}

export interface UnifiedFfaRuntime {
    readonly version: number;
    readonly arch: 'unified_ffa_w1a1_v1';
    readonly trained: boolean;
    readonly obsDim: number;
    readonly coreDim: number;
    readonly flightActDim: number;
    readonly shopDim: number;
    readonly maxPlanets: number;
    readonly planetDim: number;
    readonly trunkIn: number;
    readonly isV4: boolean;
    readonly isV12: boolean;
    readonly isV13: boolean;
    readonly resH: number;
    readonly gruDim: number;
    readonly rnnType: UnifiedRnnType;
    readonly dockH: number;
    readonly shopH: number;

    readonly s1: Float32Array; readonly sb1: Float32Array;
    readonly s2: Float32Array; readonly sb2: Float32Array;
    readonly sa: Float32Array; readonly sab: Float32Array; readonly sabScalar: number;
    readonly p1: Float32Array; readonly pb1: Float32Array;
    readonly p2: Float32Array; readonly pb2: Float32Array;
    readonly pa: Float32Array; readonly pab: Float32Array;
    readonly a1: Float32Array; readonly ab1: Float32Array;
    readonly a2: Float32Array; readonly ab2: Float32Array;
    readonly aa: Float32Array; readonly aab: number;
    readonly o1: Float32Array; readonly ob1: Float32Array;
    readonly o2: Float32Array; readonly ob2: Float32Array;
    readonly oa: Float32Array; readonly oab: number;
    readonly pl1?: Float32Array; readonly plb1?: Float32Array;
    readonly pl2?: Float32Array; readonly plb2?: Float32Array;
    readonly pla?: Float32Array; readonly plab: number;
    readonly radW?: Float32Array; readonly radB?: Float32Array;
    readonly coreEncW?: Float32Array; readonly coreEncB?: Float32Array;
    readonly signedEnc: boolean;
    readonly zBias?: Float32Array;

    readonly w1Bin: Int32Array; readonly w1Alpha: Float32Array; readonly b1: Float32Array;
    readonly wGiBin: Int32Array; readonly wGiAlpha: Float32Array; readonly bGi: Float32Array;
    readonly wGh: Float32Array; readonly bGh: Float32Array;
    readonly w2Bin: Int32Array; readonly w2Alpha: Float32Array; readonly b2: Float32Array;
    readonly wGBin: Int32Array; readonly wGAlpha: Float32Array;
    readonly w2bBin: Int32Array; readonly w2bAlpha: Float32Array; readonly b2b: Float32Array;
    readonly w2cBin?: Int32Array; readonly w2cAlpha?: Float32Array; readonly b2c?: Float32Array;
    readonly w2dBin?: Int32Array; readonly w2dAlpha?: Float32Array; readonly b2d?: Float32Array;

    readonly postCenterNorm: boolean;
    readonly trunkSoftcap: number;
    readonly hasAttnRes: boolean;
    readonly attnResSites: number;
    readonly attnResQ?: Float32Array;
    readonly attnResB?: Float32Array;

    readonly hasDualRouter: boolean;
    readonly routerTau: number;
    readonly wNavH?: Float32Array;
    readonly wNavG?: Float32Array;
    readonly wNavCore?: Float32Array;
    readonly bNav?: Float32Array;
    readonly wTacH?: Float32Array;
    readonly wTacG?: Float32Array;
    readonly wTacCore?: Float32Array;
    readonly bTac?: Float32Array;

    readonly hasTargetPointer: boolean;
    readonly wTgtQg?: Float32Array;
    readonly wTgtQe?: Float32Array;
    readonly wTgtNone?: Float32Array;
    readonly bTgtNone: number;

    readonly hasIntentHead: boolean;
    readonly wIntH?: Float32Array;
    readonly wIntG?: Float32Array;
    readonly wIntCore?: Float32Array;
    readonly bInt?: Float32Array;
    readonly wIntGate?: Float32Array;
    readonly wIntGateScaled?: Float32Array;
    readonly wIntShift?: Float32Array;
    readonly wIntFlightBias?: Float32Array;

    readonly wFlight: Float32Array; readonly bFlight: Float32Array;
    readonly wGOut: Float32Array;
    readonly wSkip: Float32Array;

    readonly wD1: Float32Array; readonly bD1: Float32Array;
    readonly wD2: Float32Array; readonly bD2: number;

    readonly wSh1: Float32Array; readonly bSh1: Float32Array;
    readonly wSh2: Float32Array; readonly bSh2: number;

    readonly simdArena?: W1A1SimdArena;
    readonly simdW1?: W1A1SimdLayerHandle;
    readonly simdWGi?: W1A1SimdLayerHandle;
    readonly simdW2?: W1A1SimdLayerHandle;
    readonly simdWG?: W1A1SimdLayerHandle;
    readonly simdW2b?: W1A1SimdLayerHandle;
    readonly simdW2c?: W1A1SimdLayerHandle;
    readonly simdW2d?: W1A1SimdLayerHandle;
    readonly simdCoreEnc?: F32SimdLayerHandle;
    readonly simdWGh?: F32SimdLayerHandle;
    readonly simdWFlight?: F32SimdLayerHandle;
    readonly simdWGOut?: F32SimdLayerHandle;
    readonly simdWIntH?: F32SimdLayerHandle;
    readonly simdWNavH?: F32SimdLayerHandle;
    readonly simdWTacH?: F32SimdLayerHandle;
    readonly simdAttnQOffs?: readonly number[];
    readonly simdAttnBOffs?: readonly number[];
    readonly simdVStack?: F32SimdScratchSlot;
    readonly simdHCur?: F32SimdScratchSlot;
    readonly simdGruIn?: F32SimdScratchSlot;
    readonly simdGruI?: F32SimdScratchSlot;
    readonly simdGruH?: F32SimdScratchSlot;
    readonly simdScores?: F32SimdScratchSlot;
    readonly simdFlOut?: F32SimdScratchSlot;
}

// ── Decoders ────────────────────────────────────────────────────────────────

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

function decodeQuant(b64: string, scale: number, bits: 8 | 16 = 8): Float32Array {
    const raw = decodeBase64Bytes(b64);
    if (bits === 16) {
        const copy = new Uint8Array(raw.byteLength);
        copy.set(raw);
        const i16 = new Int16Array(copy.buffer);
        const out = new Float32Array(i16.length);
        for (let i = 0; i < i16.length; i++) out[i] = i16[i]! * scale;
        return out;
    }
    const i8 = new Int8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    const out = new Float32Array(i8.length);
    for (let i = 0; i < i8.length; i++) out[i] = i8[i]! * scale;
    return out;
}

function decodeBin32(b64: string): Int32Array {
    const raw = decodeBase64Bytes(b64);
    const copy = new Uint8Array(raw.byteLength);
    copy.set(raw);
    return new Int32Array(copy.buffer);
}

function clamp(v: number, lo: number, hi: number): number {
    return v < lo ? lo : v > hi ? hi : v;
}

function fastSigmoid(x: number): number {
    if (x >= 40) return 1;
    if (x <= -40) return 4.248354255291589e-18;
    return 1 / (1 + Math.exp(-x));
}

function fastSiLU(x: number): number {
    return x * fastSigmoid(x);
}

function popcnt32(x: number): number {
    let v = x - ((x >>> 1) & 0x55555555);
    v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
    return (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

function packSignBits(src: Float32Array, len: number, dst: Int32Array): number {
    const words = (len + 31) >>> 5;
    for (let w = 0; w < words; w++) {
        const base = w << 5;
        const end = base + 32 < len ? base + 32 : len;
        let mask = 0;
        for (let i = base; i < end; i++) {
            if (src[i]! >= 0) mask |= 1 << (i - base);
        }
        dst[w] = mask;
    }
    return words;
}

function centeredRmsNormSiLUInPlace(buf: Float32Array, len: number): void {
    let mean = 0;
    for (let i = 0; i < len; i++) mean += buf[i]!;
    mean /= len;
    let sq = 0;
    for (let i = 0; i < len; i++) {
        const d = buf[i]! - mean;
        buf[i] = d;
        sq += d * d;
    }
    const invRms = 1 / Math.sqrt(sq / len + 1e-5);
    for (let i = 0; i < len; i++) {
        buf[i] = fastSiLU(buf[i]! * invRms);
    }
}

function postCenteredRmsNormSiLUInPlace(buf: Float32Array, len: number, invSoftcap = 0): void {
    let sq = 0;
    for (let i = 0; i < len; i++) {
        const v = buf[i]!;
        sq += v * v;
    }
    const invRms0 = 1 / Math.sqrt(sq / len + 1e-5);
    let mean = 0;
    for (let i = 0; i < len; i++) {
        let vt = fastSiLU(buf[i]! * invRms0);
        if (invSoftcap > 0) {
            vt = vt / (1 + Math.abs(vt) * invSoftcap);
        }
        buf[i] = vt;
        mean += vt;
    }
    mean /= len;
    let sq2 = 0;
    for (let i = 0; i < len; i++) {
        const d = buf[i]! - mean;
        buf[i] = d;
        sq2 += d * d;
    }
    const invRms1 = 1 / Math.sqrt(sq2 / len + 1e-5);
    for (let i = 0; i < len; i++) {
        buf[i] = buf[i]! * invRms1;
    }
}

function applyTrunkNormActWasm(
    arena: W1A1SimdArena,
    slotOff: number,
    slotView: Float32Array,
    len: number,
    postCenter: boolean,
): void {
    if (postCenter) {
        arena.crmsNormInPlace(slotOff, len, false);
        for (let i = 0; i < len; i++) {
            const x = slotView[i]!;
            slotView[i] = x >= 40 ? x : x <= -40 ? 0 : x / (1 + Math.exp(-x));
        }
        arena.crmsNormInPlace(slotOff, len, true);
    } else {
        arena.crmsNormInPlace(slotOff, len, true);
        for (let i = 0; i < len; i++) {
            const x = slotView[i]!;
            slotView[i] = x >= 40 ? x : x <= -40 ? 0 : x / (1 + Math.exp(-x));
        }
    }
}

export function loadUnifiedFfaWeights(
    json: UnifiedFfaWeightsJson | undefined,
): UnifiedFfaRuntime | undefined {
    if (!json || !json.trained || json.arch !== 'unified_ffa_w1a1_v1') return undefined;
    const H = json.resH;
    const G = json.gruDim;
    const rnnType: UnifiedRnnType = json.rnnType === 'none' ? 'none' : 'gru';
    const isV13 = json.obsDim === UNIFIED_V13_OBS_DIM;
    const isV12 = isV13 || json.obsDim === UNIFIED_V12_OBS_DIM;
    const isV4 = isV12 || json.obsDim === UNIFIED_OBS_DIM;
    const isV3 = json.obsDim === UNIFIED_V3_OBS_DIM;
    if (!(H > 0 && H <= UNIFIED_MAX_RES_H) || !(G > 0 && G <= UNIFIED_MAX_GRU_H && G % 4 === 0) || (!isV4 && !isV3)) {
        return undefined;
    }
    const coreDim = isV13 ? UNIFIED_V13_CORE_DIM : (isV12 ? UNIFIED_V12_CORE_DIM : UNIFIED_CORE_DIM);
    const flightActDim = json.flightActDim === UNIFIED_V12_FLIGHT_ACT_DIM
        ? UNIFIED_V12_FLIGHT_ACT_DIM
        : UNIFIED_FLIGHT_ACT_DIM;
    const shopDim = json.shopDim === UNIFIED_V13_SHOP_FEAT_DIM
        ? UNIFIED_V13_SHOP_FEAT_DIM
        : (json.shopDim === UNIFIED_V12_SHOP_FEAT_DIM ? UNIFIED_V12_SHOP_FEAT_DIM : SHOPPER_FEAT_DIM);
    const maxPlanets = isV13 ? UNIFIED_V13_MAX_PLANETS : (isV12 ? UNIFIED_V12_MAX_PLANETS : UNIFIED_MAX_PLANETS);
    const planetDim = isV13 ? UNIFIED_V13_PLANET_DIM : (isV12 ? UNIFIED_V12_PLANET_DIM : UNIFIED_PLANET_DIM);
    const hasCoreEnc = Boolean(isV4 && json.coreEncW && json.coreEncB && json.scaleCoreEnc !== undefined);
    const trunkIn = hasCoreEnc ? UNIFIED_V5_TRUNK_IN : (isV4 ? UNIFIED_TRUNK_IN : UNIFIED_V3_TRUNK_IN);
    const b1 = new Float32Array(json.b1);
    const bGi = new Float32Array(json.bGi);
    const b2 = new Float32Array(json.b2);
    const b2b = new Float32Array(json.b2b);
    const w1Bin = decodeBin32(json.w1Bin);
    const w1Alpha = new Float32Array(json.w1Alpha);
    const wGiBin = decodeBin32(json.wGiBin);
    const wGiAlpha = new Float32Array(json.wGiAlpha);
    const w2Bin = decodeBin32(json.w2Bin);
    const w2Alpha = new Float32Array(json.w2Alpha);
    const wGBin = decodeBin32(json.wGBin);
    const wGAlpha = new Float32Array(json.wGAlpha);
    const w2bBin = decodeBin32(json.w2bBin);
    const w2bAlpha = new Float32Array(json.w2bAlpha);
    const hasFc2c = Boolean(json.w2cBin && json.w2cAlpha && json.b2c);
    const w2cBin = hasFc2c ? decodeBin32(json.w2cBin!) : undefined;
    const w2cAlpha = hasFc2c ? new Float32Array(json.w2cAlpha!) : undefined;
    const b2c = hasFc2c ? new Float32Array(json.b2c!) : undefined;
    const hasFc2d = Boolean(json.w2dBin && json.w2dAlpha && json.b2d);
    const w2dBin = hasFc2d ? decodeBin32(json.w2dBin!) : undefined;
    const w2dAlpha = hasFc2d ? new Float32Array(json.w2dAlpha!) : undefined;
    const b2d = hasFc2d ? new Float32Array(json.b2d!) : undefined;

    const eb: 8 | 16 = json.encBits === 16 ? 16 : 8;
    const coreEncW = hasCoreEnc ? decodeQuant(json.coreEncW!, json.scaleCoreEnc!, eb) : undefined;
    const coreEncB = hasCoreEnc ? new Float32Array(json.coreEncB!) : undefined;
    const wGh = decodeQuant(json.wGh, json.scaleWgh, eb);
    const bGh = new Float32Array(json.bGh);
    const wFlight = decodeQuant(json.wFlight, json.scaleWFlight, eb);
    const bFlight = new Float32Array(json.bFlight);
    const wGOut = decodeQuant(json.wGOut, json.scaleWGOut, eb);
    const wSkip = decodeQuant(json.wSkip, json.scaleWSkip, eb);

    const postCenterNorm = Boolean(json.postCenterNorm);
    const trunkSoftcap = json.trunkSoftcap !== undefined && json.trunkSoftcap > 0 ? Number(json.trunkSoftcap) : 0;
    const nDepthBlocks = 2 + (hasFc2c ? 1 : 0) + (hasFc2d ? 1 : 0);
    const attnResSites = json.attnResSites ?? nDepthBlocks;
    const hasAttnRes = Boolean(json.hasAttnRes && json.attnResQ && json.scaleAttnResQ !== undefined && json.attnResB);
    const attnResQ = hasAttnRes ? decodeQuant(json.attnResQ!, json.scaleAttnResQ!, eb) : undefined;
    const attnResB = hasAttnRes ? new Float32Array(json.attnResB!) : undefined;

    const hasDualRouter = Boolean(
        json.hasDualRouter
        && json.wNavH && json.scaleWNavH !== undefined
        && json.wNavG && json.scaleWNavG !== undefined
        && json.wNavCore && json.scaleWNavCore !== undefined
        && json.bNav
        && json.wTacH && json.scaleWTacH !== undefined
        && json.wTacG && json.scaleWTacG !== undefined
        && json.wTacCore && json.scaleWTacCore !== undefined
        && json.bTac,
    );
    const routerTau = Math.max(0.05, json.routerTau ?? 1.0);
    const wNavH = hasDualRouter ? decodeQuant(json.wNavH!, json.scaleWNavH!, eb) : undefined;
    const wNavG = hasDualRouter ? decodeQuant(json.wNavG!, json.scaleWNavG!, eb) : undefined;
    const wNavCore = hasDualRouter ? decodeQuant(json.wNavCore!, json.scaleWNavCore!, eb) : undefined;
    const bNav = hasDualRouter ? new Float32Array(json.bNav!) : undefined;
    const wTacH = hasDualRouter ? decodeQuant(json.wTacH!, json.scaleWTacH!, eb) : undefined;
    const wTacG = hasDualRouter ? decodeQuant(json.wTacG!, json.scaleWTacG!, eb) : undefined;
    const wTacCore = hasDualRouter ? decodeQuant(json.wTacCore!, json.scaleWTacCore!, eb) : undefined;
    const bTac = hasDualRouter ? new Float32Array(json.bTac!) : undefined;

    const hasTargetPointer = Boolean(
        json.hasTargetPointer
        && json.wTgtQg && json.scaleWTgtQg !== undefined
        && json.wTgtQe && json.scaleWTgtQe !== undefined
        && json.wTgtNone,
    );
    const wTgtQg = hasTargetPointer ? decodeQuant(json.wTgtQg!, json.scaleWTgtQg!, eb) : undefined;
    const wTgtQe = hasTargetPointer ? decodeQuant(json.wTgtQe!, json.scaleWTgtQe!, eb) : undefined;
    const wTgtNone = hasTargetPointer ? new Float32Array(json.wTgtNone!) : undefined;
    const bTgtNone = json.bTgtNone ?? -6.0;

    const hasIntentHead = Boolean(!hasDualRouter && json.hasIntentHead && json.wIntH && json.wIntG && json.bInt && json.wIntGate && json.wIntShift);
    const wIntH = hasIntentHead && json.wIntH && json.scaleWIntH !== undefined ? decodeQuant(json.wIntH, json.scaleWIntH, eb) : undefined;

    const simdArena = W1A1SimdArena.create(Math.max(512 * 1024, H * H * (hasFc2d ? 4 : (hasFc2c ? 3 : 2)) + 512 * 1024));
    const simdW1 = simdArena?.registerLayer(w1Bin, H, trunkIn, w1Alpha, b1);
    const simdWGi = simdArena?.registerLayer(wGiBin, 3 * G, H, wGiAlpha, bGi);
    const simdW2 = simdArena?.registerLayer(w2Bin, H, H, w2Alpha, b2);
    const simdWG = simdArena?.registerLayer(wGBin, H, G, wGAlpha);
    const simdW2b = simdArena?.registerLayer(w2bBin, H, H, w2bAlpha, b2b);
    const simdW2c = hasFc2c ? simdArena?.registerLayer(w2cBin!, H, H, w2cAlpha!, b2c!) : undefined;
    const simdW2d = hasFc2d ? simdArena?.registerLayer(w2dBin!, H, H, w2dAlpha!, b2d!) : undefined;
    const simdCoreEnc = hasCoreEnc && coreEncW && coreEncB
        ? simdArena?.registerF32Layer(coreEncW, UNIFIED_CORE_EMB_DIM, coreDim, coreEncB)
        : undefined;
    const simdWGh = simdArena?.registerF32Layer(wGh, 3 * G, G, bGh);
    const simdWFlight = simdArena?.registerF32Layer(wFlight, flightActDim, H, bFlight);
    const simdWGOut = simdArena?.registerF32Layer(wGOut, flightActDim, G);
    const simdWIntH = hasIntentHead && wIntH && json.bInt
        ? simdArena?.registerF32Layer(wIntH, UNIFIED_INTENT_DIM, H, new Float32Array(json.bInt))
        : undefined;
    const simdWNavH = hasDualRouter && wNavH && bNav
        ? simdArena?.registerF32Layer(wNavH, UNIFIED_INTENT_DIM, H, bNav)
        : undefined;
    const simdWTacH = hasDualRouter && wTacH && bTac
        ? simdArena?.registerF32Layer(wTacH, UNIFIED_INTENT_DIM, H, bTac)
        : undefined;

    let simdAttnQOffs: number[] | undefined;
    let simdAttnBOffs: number[] | undefined;
    if (simdArena && hasAttnRes && attnResQ && attnResB) {
        simdAttnQOffs = [];
        simdAttnBOffs = [];
        let bOff = 0;
        for (let s = 0; s < attnResSites; s++) {
            const nSrc = s + 2;
            simdAttnQOffs.push(simdArena.registerF32Vector(attnResQ.subarray(s * H, (s + 1) * H)));
            simdAttnBOffs.push(simdArena.registerF32Vector(attnResB.subarray(bOff, bOff + nSrc)));
            bOff += nSrc;
        }
    }
    const simdVStack = simdArena?.allocF32Scratch((nDepthBlocks + 1) * H);
    const simdHCur = simdArena?.allocF32Scratch(H);
    const simdGruIn = simdArena?.allocF32Scratch(G);
    const simdGruI = simdArena?.allocF32Scratch(3 * G);
    const simdGruH = simdArena?.allocF32Scratch(3 * G);
    const simdScores = simdArena?.allocF32Scratch(16);
    const simdFlOut = simdArena?.allocF32Scratch(16);

    const sabArr = Array.isArray(json.sab) ? new Float32Array(json.sab) : new Float32Array([json.sab, 0]);
    const sabScalar = Array.isArray(json.sab) ? (json.sab[0] ?? 0) : json.sab;
    return {
        version: json.version || 1,
        arch: 'unified_ffa_w1a1_v1',
        trained: true,
        obsDim: json.obsDim,
        coreDim,
        flightActDim,
        shopDim,
        maxPlanets,
        planetDim,
        trunkIn,
        isV4,
        isV12,
        isV13,
        resH: H,
        gruDim: G,
        rnnType,
        dockH: json.dockH || UNIFIED_DOCK_H,
        shopH: json.shopH || UNIFIED_SHOP_H,

        s1: decodeQuant(json.s1, json.scaleS1, eb), sb1: new Float32Array(json.sb1),
        s2: decodeQuant(json.s2, json.scaleS2, eb), sb2: new Float32Array(json.sb2),
        sa: new Float32Array(json.sa), sab: sabArr, sabScalar,
        p1: decodeQuant(json.p1, json.scaleP1, eb), pb1: new Float32Array(json.pb1),
        p2: decodeQuant(json.p2, json.scaleP2, eb), pb2: new Float32Array(json.pb2),
        pa: new Float32Array(json.pa), pab: new Float32Array(json.pab),
        a1: decodeQuant(json.a1, json.scaleA1, eb), ab1: new Float32Array(json.ab1),
        a2: decodeQuant(json.a2, json.scaleA2, eb), ab2: new Float32Array(json.ab2),
        aa: new Float32Array(json.aa), aab: json.aab,
        o1: decodeQuant(json.o1, json.scaleO1, eb), ob1: new Float32Array(json.ob1),
        o2: decodeQuant(json.o2, json.scaleO2, eb), ob2: new Float32Array(json.ob2),
        oa: new Float32Array(json.oa), oab: json.oab,
        pl1: isV4 && json.pl1 && json.scalePl1 !== undefined ? decodeQuant(json.pl1, json.scalePl1, eb) : undefined,
        plb1: isV4 && json.plb1 ? new Float32Array(json.plb1) : undefined,
        pl2: isV4 && json.pl2 && json.scalePl2 !== undefined ? decodeQuant(json.pl2, json.scalePl2, eb) : undefined,
        plb2: isV4 && json.plb2 ? new Float32Array(json.plb2) : undefined,
        pla: isV4 && json.pla ? new Float32Array(json.pla) : undefined,
        plab: json.plab ?? 0,
        radW: isV4 && json.radW && json.scaleRad !== undefined ? decodeQuant(json.radW, json.scaleRad, eb) : undefined,
        radB: isV4 && json.radB ? new Float32Array(json.radB) : undefined,
        coreEncW,
        coreEncB,
        signedEnc: Boolean(json.signedEnc),
        zBias: json.zBias && json.zBias.length === trunkIn ? new Float32Array(json.zBias) : undefined,

        w1Bin, w1Alpha, b1,
        wGiBin, wGiAlpha, bGi,
        wGh, bGh,
        w2Bin, w2Alpha, b2,
        wGBin, wGAlpha,
        w2bBin, w2bAlpha, b2b,
        w2cBin, w2cAlpha, b2c,
        w2dBin, w2dAlpha, b2d,

        postCenterNorm,
        trunkSoftcap,
        hasAttnRes,
        attnResSites,
        attnResQ,
        attnResB,

        hasDualRouter,
        routerTau,
        wNavH, wNavG, wNavCore, bNav,
        wTacH, wTacG, wTacCore, bTac,

        hasTargetPointer,
        wTgtQg, wTgtQe, wTgtNone, bTgtNone,

        hasIntentHead,
        wIntH,
        wIntG: hasIntentHead && json.wIntG && json.scaleWIntG !== undefined ? decodeQuant(json.wIntG, json.scaleWIntG, eb) : undefined,
        wIntCore: hasIntentHead && json.wIntCore && json.scaleWIntCore !== undefined ? decodeQuant(json.wIntCore, json.scaleWIntCore, eb) : undefined,
        bInt: hasIntentHead && json.bInt ? new Float32Array(json.bInt) : undefined,
        wIntGate: hasIntentHead && json.wIntGate && json.scaleWIntGate !== undefined ? decodeQuant(json.wIntGate, json.scaleWIntGate, eb) : undefined,
        wIntGateScaled: (() => {
            if (!hasIntentHead || !json.wIntGate || json.scaleWIntGate === undefined) return undefined;
            const raw = decodeQuant(json.wIntGate, json.scaleWIntGate, eb);
            const scaled = new Float32Array(raw.length);
            for (let i = 0; i < raw.length; i++) scaled[i] = 0.5 + fastSigmoid(raw[i]!);
            return scaled;
        })(),
        wIntShift: hasIntentHead && json.wIntShift && json.scaleWIntShift !== undefined ? decodeQuant(json.wIntShift, json.scaleWIntShift, eb) : undefined,
        wIntFlightBias: json.wIntFlightBias ? new Float32Array(json.wIntFlightBias) : undefined,

        wFlight, bFlight,
        wGOut,
        wSkip,

        wD1: decodeQuant(json.wD1, json.scaleWD1, eb), bD1: new Float32Array(json.bD1),
        wD2: new Float32Array(json.wD2), bD2: json.bD2,

        wSh1: decodeQuant(json.wSh1, json.scaleWSh1, eb), bSh1: new Float32Array(json.bSh1),
        wSh2: new Float32Array(json.wSh2), bSh2: json.bSh2,

        simdArena, simdW1, simdWGi, simdW2, simdWG, simdW2b, simdW2c, simdW2d,
        simdCoreEnc, simdWGh, simdWFlight, simdWGOut, simdWIntH, simdWNavH, simdWTacH,
        simdAttnQOffs, simdAttnBOffs,
        simdVStack, simdHCur, simdGruIn, simdGruI, simdGruH, simdScores, simdFlOut,
    };
}

// ── Zero-Allocation Inference Scratch Buffers ───────────────────────────────

export const SCRATCH_UNIFIED_OBS = new Float32Array(UNIFIED_MAX_OBS_DIM);
const SCRATCH_U_TRUNK_IN = new Float32Array(Math.max(UNIFIED_TRUNK_IN, UNIFIED_V5_TRUNK_IN));
const SCRATCH_U_ENC1 = new Float32Array(UNIFIED_ATTN_H);
const SCRATCH_U_EMB = new Float32Array(12 * UNIFIED_ATTN_H);
const SCRATCH_U_LOGIT0 = new Float32Array(12);
const SCRATCH_U_LOGIT1 = new Float32Array(12);
const SCRATCH_U_H1 = new Float32Array(UNIFIED_MAX_RES_H);
const SCRATCH_U_H2 = new Float32Array(UNIFIED_MAX_RES_H);
const SCRATCH_U_TMP = new Float32Array(UNIFIED_MAX_RES_H);
const SCRATCH_U_V_JS = new Float32Array(5 * UNIFIED_MAX_RES_H);
const SCRATCH_U_CORE_EMB = new Float32Array(UNIFIED_CORE_EMB_DIM);
const SCRATCH_U_SHIP_EMB = new Float32Array(UNIFIED_MAX_SHIPS * UNIFIED_ATTN_H);
const SCRATCH_U_TGT_Q = new Float32Array(UNIFIED_ATTN_H);
const SCRATCH_U_PACK = new Int32Array(UNIFIED_MAX_RES_H >>> 5);
const SCRATCH_U_PACK_G = new Int32Array(4);
const SCRATCH_U_GRU_I = new Float32Array(3 * UNIFIED_MAX_GRU_H);
const SCRATCH_U_GRU_H = new Float32Array(3 * UNIFIED_MAX_GRU_H);
const SCRATCH_U_GRU_ZERO = new Float32Array(UNIFIED_MAX_GRU_H);
const SCRATCH_U_DOCK_IN = new Float32Array(UNIFIED_MAX_GRU_H + DOCK_WAIT_OBS_DIM);
const SCRATCH_U_DOCK_H = new Float32Array(64);
const SCRATCH_U_SHOP_IN = new Float32Array(UNIFIED_MAX_GRU_H + UNIFIED_MAX_SHOP_FEAT_DIM);
const SCRATCH_U_SHOP_H = new Float32Array(64);
const SCRATCH_U_SHOP_FEAT = new Float32Array(UNIFIED_MAX_SHOP_FEAT_DIM);
export const SCRATCH_U_RAW_LOGITS = new Float32Array(UNIFIED_MAX_FLIGHT_ACT_DIM);
export const SCRATCH_U_INTENT_LOGITS = new Float32Array(UNIFIED_INTENT_DIM);
export const SCRATCH_U_NAV_PROBS = new Float32Array(UNIFIED_INTENT_DIM);
export const SCRATCH_U_TAC_PROBS = new Float32Array(UNIFIED_INTENT_DIM);
export const SCRATCH_U_TGT_LOGITS = new Float32Array(UNIFIED_MAX_SHIPS + 1);
export let scratchSelectedShipIdx = -1;
export let scratchSelectedTargetSlot = -1;
export let scratchValidTargetShipCount = 0;
const SCRATCH_U_RAD_CONV = new Float32Array(UNIFIED_RADAR_SECTORS * UNIFIED_RADAR_OUT_CH);

// ── Global Active Weights & Per-Bot Cache ───────────────────────────────────

let activeUnifiedWeights: UnifiedFfaRuntime | undefined = loadUnifiedFfaWeights(
    bundledUnifiedWeightsJson as unknown as UnifiedFfaWeightsJson,
);

export function setUnifiedFfaWeights(weights: UnifiedFfaRuntime | undefined): void {
    activeUnifiedWeights = weights;
}

export function getUnifiedFfaWeights(): UnifiedFfaRuntime | undefined {
    return activeUnifiedWeights;
}

export function hasTrainedUnifiedFfaWeights(): boolean {
    return Boolean(activeUnifiedWeights?.trained);
}

export interface UnifiedBotCache {
    lastEvalMs: number;
    lastIntentMs: number;
    intent: number;
    readonly gruHidden: Float32Array;
    readonly actions: Float32Array;
    readonly lastObs: Float32Array;
    hasObs: boolean;
    targetIsCombatShip: boolean;
}

const unifiedCaches = new Map<string, UnifiedBotCache>();

export function getOrCreateUnifiedBotCache(botId: string): UnifiedBotCache {
    let c = unifiedCaches.get(botId);
    if (!c) {
        c = {
            lastEvalMs: -Infinity,
            lastIntentMs: -Infinity,
            intent: 0,
            gruHidden: new Float32Array(UNIFIED_MAX_GRU_H),
            actions: new Float32Array(UNIFIED_MAX_FLIGHT_ACT_DIM),
            lastObs: new Float32Array(UNIFIED_MAX_OBS_DIM),
            hasObs: false,
            targetIsCombatShip: false,
        };
        unifiedCaches.set(botId, c);
    }
    return c;
}

export function resetUnifiedBotCache(botId: string): void {
    const c = unifiedCaches.get(botId);
    if (c) {
        c.lastEvalMs = -Infinity;
        c.lastIntentMs = -Infinity;
        c.intent = 0;
        c.gruHidden.fill(0);
        c.actions.fill(0);
        c.hasObs = false;
    }
}

export function clearAllUnifiedBotCaches(): void {
    unifiedCaches.clear();
    botHubUpgradeCache.clear();
    botStaticCapCache.clear();
}

// ── Attention Set Helper (1-head or 2-head, zero alloc) ─────────────────────

function encodeAttentionSet1(
    obs: Float32Array,
    cntOff: number,
    dataOff: number,
    maxItems: number,
    itemDim: number,
    w1: Float32Array, b1: Float32Array,
    w2: Float32Array, b2: Float32Array,
    wa: Float32Array, ba: number,
    outDst: Float32Array,
    outOff: number,
    signedOut = false,
): void {
    const cnt = Math.min(maxItems, Math.max(0, Math.round(obs[cntOff]!)));
    const D = UNIFIED_ATTN_H;
    if (cnt === 0) {
        outDst.fill(0, outOff, outOff + D * 2);
        return;
    }
    let maxL = -1e9;
    for (let n = 0; n < cnt; n++) {
        const xOff = dataOff + n * itemDim;
        for (let i = 0; i < D; i++) {
            let s = b1[i]!;
            const row = i * itemDim;
            let j = 0;
            for (; j <= itemDim - 4; j += 4) {
                s += w1[row + j]! * obs[xOff + j]!
                    + w1[row + j + 1]! * obs[xOff + j + 1]!
                    + w1[row + j + 2]! * obs[xOff + j + 2]!
                    + w1[row + j + 3]! * obs[xOff + j + 3]!;
            }
            for (; j < itemDim; j++) s += w1[row + j]! * obs[xOff + j]!;
            SCRATCH_U_ENC1[i] = fastSiLU(s);
        }
        const e0 = SCRATCH_U_ENC1[0]!, e1 = SCRATCH_U_ENC1[1]!, e2 = SCRATCH_U_ENC1[2]!, e3 = SCRATCH_U_ENC1[3]!;
        const e4 = SCRATCH_U_ENC1[4]!, e5 = SCRATCH_U_ENC1[5]!, e6 = SCRATCH_U_ENC1[6]!, e7 = SCRATCH_U_ENC1[7]!;
        const e8 = SCRATCH_U_ENC1[8]!, e9 = SCRATCH_U_ENC1[9]!, e10 = SCRATCH_U_ENC1[10]!, e11 = SCRATCH_U_ENC1[11]!;
        const e12 = SCRATCH_U_ENC1[12]!, e13 = SCRATCH_U_ENC1[13]!, e14 = SCRATCH_U_ENC1[14]!, e15 = SCRATCH_U_ENC1[15]!;
        const eBase = n * D;
        let aScore = ba;
        for (let i = 0; i < D; i++) {
            const row = i * 16;
            const s = b2[i]!
                + w2[row]! * e0 + w2[row + 1]! * e1 + w2[row + 2]! * e2 + w2[row + 3]! * e3
                + w2[row + 4]! * e4 + w2[row + 5]! * e5 + w2[row + 6]! * e6 + w2[row + 7]! * e7
                + w2[row + 8]! * e8 + w2[row + 9]! * e9 + w2[row + 10]! * e10 + w2[row + 11]! * e11
                + w2[row + 12]! * e12 + w2[row + 13]! * e13 + w2[row + 14]! * e14 + w2[row + 15]! * e15;
            const v = signedOut ? s : fastSiLU(s);
            SCRATCH_U_EMB[eBase + i] = v;
            if (n === 0 || v > outDst[outOff + i]!) outDst[outOff + i] = v;
            aScore += wa[i]! * v;
        }
        SCRATCH_U_LOGIT0[n] = aScore;
        if (aScore > maxL) maxL = aScore;
    }
    let wSum = 0;
    for (let n = 0; n < cnt; n++) {
        const ew = Math.exp(SCRATCH_U_LOGIT0[n]! - maxL);
        SCRATCH_U_LOGIT0[n] = ew;
        wSum += ew;
    }
    const invW = wSum > 1e-12 ? 1 / wSum : 1 / cnt;
    const attnOff = outOff + D;
    outDst.fill(0, attnOff, attnOff + D);
    for (let n = 0; n < cnt; n++) {
        const wt = SCRATCH_U_LOGIT0[n]! * invW;
        const eBase = n * D;
        for (let i = 0; i < D; i++) {
            outDst[attnOff + i] = outDst[attnOff + i]! + wt * SCRATCH_U_EMB[eBase + i]!;
        }
    }
}

function encodeAttentionSet2(
    obs: Float32Array,
    cntOff: number,
    dataOff: number,
    maxItems: number,
    itemDim: number,
    w1: Float32Array, b1: Float32Array,
    w2: Float32Array, b2: Float32Array,
    wa: Float32Array, ba: Float32Array,
    outDst: Float32Array,
    outOff: number,
    signedOut = false,
    embSaveDst?: Float32Array,
): void {
    const cnt = Math.min(maxItems, Math.max(0, Math.round(obs[cntOff]!)));
    const D = UNIFIED_ATTN_H;
    if (cnt === 0) {
        outDst.fill(0, outOff, outOff + D * 3);
        return;
    }
    let max0 = -1e9, max1 = -1e9;
    for (let n = 0; n < cnt; n++) {
        const xOff = dataOff + n * itemDim;
        for (let i = 0; i < D; i++) {
            let s = b1[i]!;
            const row = i * itemDim;
            let j = 0;
            for (; j <= itemDim - 4; j += 4) {
                s += w1[row + j]! * obs[xOff + j]!
                    + w1[row + j + 1]! * obs[xOff + j + 1]!
                    + w1[row + j + 2]! * obs[xOff + j + 2]!
                    + w1[row + j + 3]! * obs[xOff + j + 3]!;
            }
            for (; j < itemDim; j++) s += w1[row + j]! * obs[xOff + j]!;
            SCRATCH_U_ENC1[i] = fastSiLU(s);
        }
        const e0 = SCRATCH_U_ENC1[0]!, e1 = SCRATCH_U_ENC1[1]!, e2 = SCRATCH_U_ENC1[2]!, e3 = SCRATCH_U_ENC1[3]!;
        const e4 = SCRATCH_U_ENC1[4]!, e5 = SCRATCH_U_ENC1[5]!, e6 = SCRATCH_U_ENC1[6]!, e7 = SCRATCH_U_ENC1[7]!;
        const e8 = SCRATCH_U_ENC1[8]!, e9 = SCRATCH_U_ENC1[9]!, e10 = SCRATCH_U_ENC1[10]!, e11 = SCRATCH_U_ENC1[11]!;
        const e12 = SCRATCH_U_ENC1[12]!, e13 = SCRATCH_U_ENC1[13]!, e14 = SCRATCH_U_ENC1[14]!, e15 = SCRATCH_U_ENC1[15]!;
        const eBase = n * D;
        let s0 = ba[0]!, s1 = ba[1]!;
        for (let i = 0; i < D; i++) {
            const row = i * 16;
            const s = b2[i]!
                + w2[row]! * e0 + w2[row + 1]! * e1 + w2[row + 2]! * e2 + w2[row + 3]! * e3
                + w2[row + 4]! * e4 + w2[row + 5]! * e5 + w2[row + 6]! * e6 + w2[row + 7]! * e7
                + w2[row + 8]! * e8 + w2[row + 9]! * e9 + w2[row + 10]! * e10 + w2[row + 11]! * e11
                + w2[row + 12]! * e12 + w2[row + 13]! * e13 + w2[row + 14]! * e14 + w2[row + 15]! * e15;
            const v = signedOut ? s : fastSiLU(s);
            SCRATCH_U_EMB[eBase + i] = v;
            if (embSaveDst) embSaveDst[eBase + i] = v;
            if (n === 0 || v > outDst[outOff + i]!) outDst[outOff + i] = v;
            s0 += wa[i]! * v;
            s1 += wa[D + i]! * v;
        }
        SCRATCH_U_LOGIT0[n] = s0;
        SCRATCH_U_LOGIT1[n] = s1;
        if (s0 > max0) max0 = s0;
        if (s1 > max1) max1 = s1;
    }
    let wS0 = 0, wS1 = 0;
    for (let n = 0; n < cnt; n++) {
        const e0 = Math.exp(SCRATCH_U_LOGIT0[n]! - max0);
        const e1 = Math.exp(SCRATCH_U_LOGIT1[n]! - max1);
        SCRATCH_U_LOGIT0[n] = e0; SCRATCH_U_LOGIT1[n] = e1;
        wS0 += e0; wS1 += e1;
    }
    const inv0 = wS0 > 1e-12 ? 1 / wS0 : 1 / cnt;
    const inv1 = wS1 > 1e-12 ? 1 / wS1 : 1 / cnt;
    const a0Off = outOff + D;
    const a1Off = outOff + D * 2;
    outDst.fill(0, a0Off, a0Off + D * 2);
    for (let n = 0; n < cnt; n++) {
        const wt0 = SCRATCH_U_LOGIT0[n]! * inv0;
        const wt1 = SCRATCH_U_LOGIT1[n]! * inv1;
        const eBase = n * D;
        for (let i = 0; i < D; i++) {
            const v = SCRATCH_U_EMB[eBase + i]!;
            outDst[a0Off + i] = outDst[a0Off + i]! + wt0 * v;
            outDst[a1Off + i] = outDst[a1Off + i]! + wt1 * v;
        }
    }
}

// ── Forward Pass 1: Unified Flight Step (20 Hz in Space, WASM SIMD128) ──────

function runSwarBinLayer(
    wBin: Int32Array,
    alpha: Float32Array,
    bias: Float32Array | undefined,
    inPacked: Int32Array,
    rows: number,
    cols: number,
    outDst: Float32Array,
    addToOut: boolean,
): void {
    const words = (cols + 31) >>> 5;
    const lastMask = (cols & 31) === 0 ? -1 : (1 << (cols & 31)) - 1;
    for (let i = 0; i < rows; i++) {
        let acc = 0;
        const rOff = i * words;
        for (let w = 0; w < words; w++) {
            const m = w === words - 1 ? lastMask : -1;
            acc += popcnt32(~(wBin[rOff + w]! ^ inPacked[w]!) & m);
        }
        const val = ((acc << 1) - cols) * alpha[i]! + (bias ? bias[i]! : 0);
        outDst[i] = addToOut ? outDst[i]! + val : val;
    }
}

export type NativeUnifiedEvalFn = (
    obs: Float32Array,
    outActions: Float32Array,
    weights: UnifiedFfaRuntime,
    gruHidden: Float32Array | undefined,
    intentOpts?: {
        currentIntent: number;
        reselect: boolean;
        selectIntent?: (logits: Float32Array) => number;
        selectTarget?: (tgtLogits: Float32Array, validShipCount: number) => number;
    },
) => {
    domNav: number;
    selectedShipIdx: number;
    selectedTargetSlot: number;
    validTargetShipCount: number;
} | undefined;

let nativeUnifiedEvalFn: NativeUnifiedEvalFn | undefined;

export function setNativeUnifiedEval(fn: NativeUnifiedEvalFn | undefined): void {
    nativeUnifiedEvalFn = fn;
}

export function evalUnifiedFlightPolicy(
    obs: Float32Array,
    outActions: Float32Array,
    weights: UnifiedFfaRuntime | undefined = activeUnifiedWeights,
    gruHidden?: Float32Array,
    intentOpts?: {
        currentIntent: number;
        reselect: boolean;
        selectIntent?: (logits: Float32Array) => number;
        selectTarget?: (tgtLogits: Float32Array, validShipCount: number) => number;
    },
): number {
    if (!weights || !weights.trained) return -1;
    if (nativeUnifiedEvalFn) {
        const nRes = nativeUnifiedEvalFn(obs, outActions, weights, gruHidden, intentOpts);
        if (nRes !== undefined) {
            scratchSelectedShipIdx = nRes.selectedShipIdx;
            scratchSelectedTargetSlot = nRes.selectedTargetSlot;
            scratchValidTargetShipCount = nRes.validTargetShipCount;
            return nRes.domNav;
        }
    }
    const H = weights.resH;
    const G = weights.gruDim;
    const coreDim = weights.coreDim;
    const actDim = weights.flightActDim;
    const shipCntOff = weights.isV13 ? UNIFIED_V13_SHIP_CNT_OFF : (weights.isV12 ? UNIFIED_V12_SHIP_CNT_OFF : UNIFIED_SHIP_CNT_OFF);
    const shipDataOff = shipCntOff + 1;
    const projCntOff = weights.isV13 ? UNIFIED_V13_PROJ_CNT_OFF : (weights.isV12 ? UNIFIED_V12_PROJ_CNT_OFF : UNIFIED_PROJ_CNT_OFF);
    const projDataOff = projCntOff + 1;
    const astCntOff = weights.isV13 ? UNIFIED_V13_AST_CNT_OFF : (weights.isV12 ? UNIFIED_V12_AST_CNT_OFF : UNIFIED_AST_CNT_OFF);
    const astDataOff = astCntOff + 1;
    const oreCntOff = weights.isV13 ? UNIFIED_V13_ORE_CNT_OFF : (weights.isV12 ? UNIFIED_V12_ORE_CNT_OFF : UNIFIED_ORE_CNT_OFF);
    const oreDataOff = oreCntOff + 1;
    const planetCntOff = weights.isV13 ? UNIFIED_V13_PLANET_CNT_OFF : (weights.isV12 ? UNIFIED_V12_PLANET_CNT_OFF : UNIFIED_PLANET_CNT_OFF);
    const planetDataOff = planetCntOff + 1;
    const radarOff = weights.isV13 ? UNIFIED_V13_RADAR_OFF : (weights.isV12 ? UNIFIED_V12_RADAR_OFF : UNIFIED_RADAR_OFF);
    const arena = weights.simdArena;

    // 0) Core (+ optional v5 CoreEncoder) + Attention Sets (+ optional Planet Set & Polar Radar in v4/v5/v12) -> SCRATCH_U_TRUNK_IN
    let off: number;
    if (weights.coreEncW && weights.coreEncB) {
        if (arena && weights.simdCoreEnc) {
            arena.runF32Layer(weights.simdCoreEnc, obs, SCRATCH_U_TRUNK_IN, false);
        } else {
            const cw = weights.coreEncW;
            const cb = weights.coreEncB;
            for (let i = 0; i < UNIFIED_CORE_EMB_DIM; i++) {
                let s = cb[i]!;
                const row = i * coreDim;
                for (let j = 0; j < coreDim; j += 4) {
                    s += cw[row + j]! * obs[j]!
                        + cw[row + j + 1]! * obs[j + 1]!
                        + cw[row + j + 2]! * obs[j + 2]!
                        + cw[row + j + 3]! * obs[j + 3]!;
                }
                SCRATCH_U_TRUNK_IN[i] = s;
            }
        }
        centeredRmsNormSiLUInPlace(SCRATCH_U_TRUNK_IN, UNIFIED_CORE_EMB_DIM);
        if (weights.hasTargetPointer) {
            for (let i = 0; i < UNIFIED_CORE_EMB_DIM; i++) SCRATCH_U_CORE_EMB[i] = SCRATCH_U_TRUNK_IN[i]!;
        }
        off = UNIFIED_CORE_EMB_DIM;
    } else {
        for (let i = 0; i < coreDim; i++) SCRATCH_U_TRUNK_IN[i] = obs[i]!;
        off = coreDim;
    }
    let shipCnt = 0;
    if (weights.isV4 && weights.pl1 && weights.plb1 && weights.pl2 && weights.plb2 && weights.pla && weights.radW && weights.radB) {
        const sEnc = weights.signedEnc;
        encodeAttentionSet2(
            obs, shipCntOff, shipDataOff, UNIFIED_MAX_SHIPS, UNIFIED_SHIP_DIM,
            weights.s1, weights.sb1, weights.s2, weights.sb2, weights.sa, weights.sab,
            SCRATCH_U_TRUNK_IN, off, sEnc,
            weights.hasTargetPointer ? SCRATCH_U_SHIP_EMB : undefined,
        );
        shipCnt = Math.min(UNIFIED_MAX_SHIPS, Math.max(0, Math.round(obs[shipCntOff]!)));
        if (!weights.hasTargetPointer) {
            let bestTargetIdx = -1;
            let bestTargetWt = -1;
            for (let k = 0; k < shipCnt; k++) {
                const isInvuln = obs[shipDataOff + k * UNIFIED_SHIP_DIM + 10]! > 0.5;
                const wt = SCRATCH_U_LOGIT1[k]! * (isInvuln ? 1e-4 : 1);
                if (wt > bestTargetWt) {
                    bestTargetWt = wt;
                    bestTargetIdx = k;
                }
            }
            scratchSelectedShipIdx = bestTargetIdx;
            scratchSelectedTargetSlot = -1;
            scratchValidTargetShipCount = 0;
        }
        off += UNIFIED_ATTN_H * (1 + UNIFIED_SHIP_HEADS);
        encodeAttentionSet2(
            obs, projCntOff, projDataOff, UNIFIED_MAX_PROJS, UNIFIED_PROJ_DIM,
            weights.p1, weights.pb1, weights.p2, weights.pb2, weights.pa, weights.pab,
            SCRATCH_U_TRUNK_IN, off, sEnc,
        );
        off += UNIFIED_ATTN_H * (1 + UNIFIED_PROJ_HEADS);
        encodeAttentionSet1(
            obs, astCntOff, astDataOff, UNIFIED_MAX_ASTS, UNIFIED_AST_DIM,
            weights.a1, weights.ab1, weights.a2, weights.ab2, weights.aa, weights.aab,
            SCRATCH_U_TRUNK_IN, off, sEnc,
        );
        off += UNIFIED_ATTN_H * 2;
        encodeAttentionSet1(
            obs, oreCntOff, oreDataOff, UNIFIED_MAX_ORES, UNIFIED_ORE_DIM,
            weights.o1, weights.ob1, weights.o2, weights.ob2, weights.oa, weights.oab,
            SCRATCH_U_TRUNK_IN, off, sEnc,
        );
        off += UNIFIED_ATTN_H * 2;
        encodeAttentionSet1(
            obs, planetCntOff, planetDataOff, weights.maxPlanets, weights.planetDim,
            weights.pl1, weights.plb1, weights.pl2, weights.plb2, weights.pla, weights.plab,
            SCRATCH_U_TRUNK_IN, off, sEnc,
        );
        off += UNIFIED_ATTN_H * 2;
        const radW = weights.radW, radB = weights.radB;
        const S = UNIFIED_RADAR_SECTORS, C = UNIFIED_RADAR_CH, OC = UNIFIED_RADAR_OUT_CH;
        for (let s = 0; s < S; s++) {
            const sPrev = (s + S - 1) & 15;
            const sNext = (s + 1) & 15;
            const oPrev = radarOff + sPrev * C;
            const oCur = radarOff + s * C;
            const oNext = radarOff + sNext * C;
            const dstS = s * OC;
            for (let oc = 0; oc < OC; oc++) {
                let sum = radB[oc]!;
                const wBase = oc * (C * 3);
                for (let ic = 0; ic < C; ic++) {
                    const icOff = wBase + ic * 3;
                    sum += radW[icOff]! * obs[oPrev + ic]!
                        + radW[icOff + 1]! * obs[oCur + ic]!
                        + radW[icOff + 2]! * obs[oNext + ic]!;
                }
                SCRATCH_U_RAD_CONV[dstS + oc] = sEnc ? sum : fastSiLU(sum);
            }
        }
        for (let q = 0; q < 4; q++) {
            const qOff = off + q * OC;
            for (let oc = 0; oc < OC; oc++) {
                let mx = -1e9;
                for (let t = 0; t < 4; t++) {
                    const sec = (q * 4 - 1 + t + S) & 15;
                    const v = SCRATCH_U_RAD_CONV[sec * OC + oc]!;
                    if (v > mx) mx = v;
                }
                SCRATCH_U_TRUNK_IN[qOff + oc] = mx;
            }
        }
    } else {
        // v3 layout (obsDim=220, trunkIn=204): 1-head ships(9) + 2-head projs + asts + ores
        scratchSelectedShipIdx = -1;
        scratchSelectedTargetSlot = -1;
        scratchValidTargetShipCount = 0;
        encodeAttentionSet1(
            obs, UNIFIED_SHIP_CNT_OFF, UNIFIED_SHIP_DATA_OFF, UNIFIED_MAX_SHIPS, UNIFIED_V3_SHIP_DIM,
            weights.s1, weights.sb1, weights.s2, weights.sb2, weights.sa, weights.sabScalar,
            SCRATCH_U_TRUNK_IN, off,
        );
        off += UNIFIED_ATTN_H * 2;
        encodeAttentionSet2(
            obs, UNIFIED_V3_PROJ_CNT_OFF, UNIFIED_V3_PROJ_CNT_OFF + 1, UNIFIED_MAX_PROJS, UNIFIED_PROJ_DIM,
            weights.p1, weights.pb1, weights.p2, weights.pb2, weights.pa, weights.pab,
            SCRATCH_U_TRUNK_IN, off,
        );
        off += UNIFIED_ATTN_H * (1 + UNIFIED_PROJ_HEADS);
        encodeAttentionSet1(
            obs, UNIFIED_V3_AST_CNT_OFF, UNIFIED_V3_AST_CNT_OFF + 1, UNIFIED_MAX_ASTS, UNIFIED_AST_DIM,
            weights.a1, weights.ab1, weights.a2, weights.ab2, weights.aa, weights.aab,
            SCRATCH_U_TRUNK_IN, off,
        );
        off += UNIFIED_ATTN_H * 2;
        encodeAttentionSet1(
            obs, UNIFIED_V3_ORE_CNT_OFF, UNIFIED_V3_ORE_CNT_OFF + 1, UNIFIED_MAX_ORES, UNIFIED_ORE_DIM,
            weights.o1, weights.ob1, weights.o2, weights.ob2, weights.oa, weights.oab,
            SCRATCH_U_TRUNK_IN, off,
        );
    }

    // 0b) Optional v9 per-channel learned threshold zBias before fc1's 1-bit sign()
    if (weights.zBias) {
        const zb = weights.zBias;
        const ti = weights.trunkIn;
        for (let i = 0; i < ti; i++) {
            SCRATCH_U_TRUNK_IN[i] = SCRATCH_U_TRUNK_IN[i]! + zb[i]!;
        }
    }

    const postCenter = weights.postCenterNorm;
    const invSoftcap = weights.trunkSoftcap > 0 ? 1 / weights.trunkSoftcap : 0;
    const hIn = gruHidden ?? SCRATCH_U_GRU_ZERO;
    const hOut = gruHidden ?? SCRATCH_U_GRU_ZERO;
    const rnnType = weights.rnnType;
    const G3 = 3 * G;
    const useWasmFast = Boolean(
        arena && weights.simdW1 && weights.simdWGi && weights.simdW2 && weights.simdWG && weights.simdW2b
        && weights.simdWGh && weights.simdWFlight && weights.simdWGOut
        && weights.simdVStack && weights.simdHCur && weights.simdGruIn && weights.simdGruI && weights.simdGruH
        && weights.simdScores && weights.simdFlOut,
    );

    let hFinalView: Float32Array;
    let hFinalOff = -1;

    if (useWasmFast && arena && weights.simdVStack && weights.simdHCur && weights.simdGruIn && weights.simdGruI && weights.simdGruH && weights.simdScores) {
        const vBaseOff = weights.simdVStack.off;
        const vStackView = weights.simdVStack.view;
        const hCurOff = weights.simdHCur.off;
        const hCurView = weights.simdHCur.view;
        const gruInSlot = weights.simdGruIn;
        const gruISlot = weights.simdGruI;
        const gruHSlot = weights.simdGruH;
        const scoresSlot = weights.simdScores;
        const slotOff = (k: number) => vBaseOff + k * H * 4;
        const applyNormSlot = (k: number) => {
            const sOff = slotOff(k);
            if (postCenter) {
                arena.crmsNormInPlace(sOff, H, false);
                arena.siluInPlace(sOff, H);
                if (invSoftcap > 0) arena.softcapInPlace(sOff, H, invSoftcap);
                arena.crmsNormInPlace(sOff, H, true);
            } else {
                arena.crmsNormInPlace(sOff, H, true);
                arena.siluInPlace(sOff, H);
            }
        };
        const combineIntoHCur = (nSrc: number, siteIdx: number) => {
            if (weights.hasAttnRes && weights.simdAttnQOffs && weights.simdAttnBOffs) {
                arena.runF32GemvSlots(
                    vBaseOff,
                    weights.simdAttnQOffs[siteIdx]!,
                    weights.simdAttnBOffs[siteIdx]!,
                    scoresSlot.off,
                    nSrc,
                    H,
                    false,
                );
                let mx = -1e9;
                for (let i = 0; i < nSrc; i++) {
                    const v = scoresSlot.view[i]!;
                    if (v > mx) mx = v;
                }
                let sm = 0;
                const aView = arena.alphaScratchView;
                for (let i = 0; i < nSrc; i++) {
                    const e = Math.exp(scoresSlot.view[i]! - mx);
                    aView[i] = e;
                    sm += e;
                }
                const inv = sm > 1e-12 ? 1 / sm : 1 / nSrc;
                for (let i = 0; i < nSrc; i++) aView[i] = aView[i]! * inv;
                arena.mixRows(vBaseOff, arena.alphaScratchOff, hCurOff, nSrc, H);
            } else if (nSrc === 2) {
                for (let i = 0; i < H; i++) hCurView[i] = vStackView[i]! + vStackView[H + i]!;
            } else {
                const addBase = (nSrc - 1) * H;
                for (let i = 0; i < H; i++) hCurView[i] = hCurView[i]! + vStackView[addBase + i]!;
            }
        };

        // 1) fc1 -> v[0]
        arena.packInputSigns(SCRATCH_U_TRUNK_IN, weights.trunkIn);
        arena.runLayerToSlot(weights.simdW1!, slotOff(0), false);
        applyNormSlot(0);

        // 2) Recurrence: GRU or No-RNN (f32x4 WASM!)
        arena.packInputSignsInPlace(slotOff(0), H);
        if (rnnType === 'none') {
            for (let k = 0; k < G; k++) {
                hOut[k] = 0;
                gruInSlot.view[k] = 0;
            }
        } else {
            arena.runLayerToSlot(weights.simdWGi!, gruISlot.off, false);
            for (let i = 0; i < G; i++) gruInSlot.view[i] = hIn[i]!;
            arena.runF32LayerFromSlot(weights.simdWGh!, gruInSlot.off, gruHSlot.off, false);
            const giV = gruISlot.view;
            const ghV = gruHSlot.view;
            for (let k = 0; k < G; k++) {
                const r = fastSigmoid(giV[k]! + ghV[k]!);
                const z = fastSigmoid(giV[G + k]! + ghV[G + k]!);
                const n = Math.tanh(giV[2 * G + k]! + r * ghV[2 * G + k]!);
                const hn = (1 - z) * n + z * hIn[k]!;
                hOut[k] = hn;
                gruInSlot.view[k] = hn;
            }
        }

        // 3) Block 1: v[1] = normAct(fc2(v[0]) + fc_g(hOut)) (v[0] is still packed in arena.xOff!)
        arena.runLayerToSlot(weights.simdW2!, slotOff(1), false);
        arena.packInputSignsInPlace(gruInSlot.off, G);
        arena.runLayerToSlot(weights.simdWG!, slotOff(1), true);
        applyNormSlot(1);

        // 4) Block 2: fc2b -> v[2]
        combineIntoHCur(2, 0);
        arena.packInputSignsInPlace(hCurOff, H);
        arena.runLayerToSlot(weights.simdW2b!, slotOff(2), false);
        applyNormSlot(2);
        let nSources = 3;

        // 4b) Optional Block 3: fc2c -> v[3]
        if (weights.simdW2c) {
            combineIntoHCur(3, 1);
            arena.packInputSignsInPlace(hCurOff, H);
            arena.runLayerToSlot(weights.simdW2c, slotOff(3), false);
            applyNormSlot(3);
            nSources = 4;
        }

        // 4c) Optional v14 Block 4: fc2d -> v[4]
        if (weights.simdW2d) {
            combineIntoHCur(nSources, nSources - 2);
            arena.packInputSignsInPlace(hCurOff, H);
            arena.runLayerToSlot(weights.simdW2d, slotOff(nSources), false);
            applyNormSlot(nSources);
            nSources++;
        }

        // Final readout combination -> hCur
        combineIntoHCur(nSources, nSources - 2);
        hFinalView = hCurView;
        hFinalOff = hCurOff;
    } else {
        // Pure-JS fallback (zero WASM dependency)
        const applyNormJs = (buf: Float32Array, len: number) => {
            if (postCenter) postCenteredRmsNormSiLUInPlace(buf, len, invSoftcap);
            else centeredRmsNormSiLUInPlace(buf, len);
        };
        const combineJs = (nSrc: number, siteIdx: number) => {
            if (weights.hasAttnRes && weights.attnResQ && weights.attnResB) {
                const qOff = siteIdx * H;
                let bOff = 0;
                for (let s = 0; s < siteIdx; s++) bOff += s + 2;
                let mx = -1e9;
                for (let i = 0; i < nSrc; i++) {
                    let s = weights.attnResB[bOff + i]!;
                    const vOff = i * H;
                    for (let c = 0; c < H; c++) s += weights.attnResQ[qOff + c]! * SCRATCH_U_V_JS[vOff + c]!;
                    SCRATCH_U_LOGIT0[i] = s;
                    if (s > mx) mx = s;
                }
                let sm = 0;
                for (let i = 0; i < nSrc; i++) {
                    const e = Math.exp(SCRATCH_U_LOGIT0[i]! - mx);
                    SCRATCH_U_LOGIT0[i] = e;
                    sm += e;
                }
                const inv = sm > 1e-12 ? 1 / sm : 1 / nSrc;
                SCRATCH_U_H2.fill(0, 0, H);
                for (let i = 0; i < nSrc; i++) {
                    const a = SCRATCH_U_LOGIT0[i]! * inv;
                    const vOff = i * H;
                    for (let c = 0; c < H; c++) SCRATCH_U_H2[c] = SCRATCH_U_H2[c]! + a * SCRATCH_U_V_JS[vOff + c]!;
                }
            } else if (nSrc === 2) {
                for (let c = 0; c < H; c++) SCRATCH_U_H2[c] = SCRATCH_U_V_JS[c]! + SCRATCH_U_V_JS[H + c]!;
            } else {
                const vOff = (nSrc - 1) * H;
                for (let c = 0; c < H; c++) SCRATCH_U_H2[c] = SCRATCH_U_H2[c]! + SCRATCH_U_V_JS[vOff + c]!;
            }
        };

        packSignBits(SCRATCH_U_TRUNK_IN, weights.trunkIn, SCRATCH_U_PACK);
        runSwarBinLayer(weights.w1Bin, weights.w1Alpha, weights.b1, SCRATCH_U_PACK, H, weights.trunkIn, SCRATCH_U_H1, false);
        applyNormJs(SCRATCH_U_H1, H);
        SCRATCH_U_V_JS.set(SCRATCH_U_H1.subarray(0, H), 0);

        packSignBits(SCRATCH_U_H1, H, SCRATCH_U_PACK);
        if (rnnType === 'none') {
            for (let k = 0; k < G; k++) hOut[k] = 0;
        } else {
            runSwarBinLayer(weights.wGiBin, weights.wGiAlpha, weights.bGi, SCRATCH_U_PACK, G3, H, SCRATCH_U_GRU_I, false);
            const wGh = weights.wGh, bGh = weights.bGh;
            for (let i = 0; i < G3; i++) {
                let s = bGh[i]!;
                const rOff = i * G;
                for (let j = 0; j < G; j += 4) {
                    s += wGh[rOff + j]! * hIn[j]!
                        + wGh[rOff + j + 1]! * hIn[j + 1]!
                        + wGh[rOff + j + 2]! * hIn[j + 2]!
                        + wGh[rOff + j + 3]! * hIn[j + 3]!;
                }
                SCRATCH_U_GRU_H[i] = s;
            }
            for (let k = 0; k < G; k++) {
                const r = fastSigmoid(SCRATCH_U_GRU_I[k]! + SCRATCH_U_GRU_H[k]!);
                const z = fastSigmoid(SCRATCH_U_GRU_I[G + k]! + SCRATCH_U_GRU_H[G + k]!);
                const n = Math.tanh(SCRATCH_U_GRU_I[2 * G + k]! + r * SCRATCH_U_GRU_H[2 * G + k]!);
                hOut[k] = (1 - z) * n + z * hIn[k]!;
            }
        }

        runSwarBinLayer(weights.w2Bin, weights.w2Alpha, weights.b2, SCRATCH_U_PACK, H, H, SCRATCH_U_TMP, false);
        packSignBits(hOut, G, SCRATCH_U_PACK_G);
        runSwarBinLayer(weights.wGBin, weights.wGAlpha, undefined, SCRATCH_U_PACK_G, H, G, SCRATCH_U_TMP, true);
        applyNormJs(SCRATCH_U_TMP, H);
        SCRATCH_U_V_JS.set(SCRATCH_U_TMP.subarray(0, H), H);

        combineJs(2, 0);
        packSignBits(SCRATCH_U_H2, H, SCRATCH_U_PACK);
        runSwarBinLayer(weights.w2bBin, weights.w2bAlpha, weights.b2b, SCRATCH_U_PACK, H, H, SCRATCH_U_TMP, false);
        applyNormJs(SCRATCH_U_TMP, H);
        SCRATCH_U_V_JS.set(SCRATCH_U_TMP.subarray(0, H), 2 * H);
        let nSources = 3;

        if (weights.w2cBin && weights.w2cAlpha && weights.b2c) {
            combineJs(3, 1);
            packSignBits(SCRATCH_U_H2, H, SCRATCH_U_PACK);
            runSwarBinLayer(weights.w2cBin, weights.w2cAlpha, weights.b2c, SCRATCH_U_PACK, H, H, SCRATCH_U_TMP, false);
            applyNormJs(SCRATCH_U_TMP, H);
            SCRATCH_U_V_JS.set(SCRATCH_U_TMP.subarray(0, H), 3 * H);
            nSources = 4;
        }
        if (weights.w2dBin && weights.w2dAlpha && weights.b2d) {
            combineJs(nSources, nSources - 2);
            packSignBits(SCRATCH_U_H2, H, SCRATCH_U_PACK);
            runSwarBinLayer(weights.w2dBin, weights.w2dAlpha, weights.b2d, SCRATCH_U_PACK, H, H, SCRATCH_U_TMP, false);
            applyNormJs(SCRATCH_U_TMP, H);
            SCRATCH_U_V_JS.set(SCRATCH_U_TMP.subarray(0, H), nSources * H);
            nSources++;
        }
        combineJs(nSources, nSources - 2);
        hFinalView = SCRATCH_U_H2;
    }

    // 4d) Optional v14 Block D: Explicit RL 5-Slot TargetPointerHead (4 ships + none/asteroid)
    if (weights.hasTargetPointer && weights.wTgtQg && weights.wTgtQe && weights.wTgtNone) {
        const wQg = weights.wTgtQg;
        const wQe = weights.wTgtQe;
        const sa = weights.sa;
        const bSa1 = weights.sab[1] ?? 0;
        for (let d = 0; d < UNIFIED_ATTN_H; d++) {
            let q = sa[UNIFIED_ATTN_H + d]!;
            const oG = d * G;
            for (let j = 0; j < G; j += 4) {
                q += wQg[oG + j]! * hOut[j]!
                    + wQg[oG + j + 1]! * hOut[j + 1]!
                    + wQg[oG + j + 2]! * hOut[j + 2]!
                    + wQg[oG + j + 3]! * hOut[j + 3]!;
            }
            const oE = d * UNIFIED_CORE_EMB_DIM;
            for (let j = 0; j < UNIFIED_CORE_EMB_DIM; j += 4) {
                q += wQe[oE + j]! * SCRATCH_U_CORE_EMB[j]!
                    + wQe[oE + j + 1]! * SCRATCH_U_CORE_EMB[j + 1]!
                    + wQe[oE + j + 2]! * SCRATCH_U_CORE_EMB[j + 2]!
                    + wQe[oE + j + 3]! * SCRATCH_U_CORE_EMB[j + 3]!;
            }
            SCRATCH_U_TGT_Q[d] = q;
        }
        let validShips = 0;
        for (let k = 0; k < UNIFIED_MAX_SHIPS; k++) {
            if (k < shipCnt && obs[shipDataOff + k * UNIFIED_SHIP_DIM + 10]! <= 0.5) {
                validShips++;
                let dot = bSa1;
                const eOff = k * UNIFIED_ATTN_H;
                for (let d = 0; d < UNIFIED_ATTN_H; d++) {
                    dot += SCRATCH_U_TGT_Q[d]! * SCRATCH_U_SHIP_EMB[eOff + d]!;
                }
                SCRATCH_U_TGT_LOGITS[k] = dot;
            } else {
                SCRATCH_U_TGT_LOGITS[k] = -1e9;
            }
        }
        let noneLogit = weights.bTgtNone;
        const wNone = weights.wTgtNone;
        for (let j = 0; j < G; j++) noneLogit += wNone[j]! * hOut[j]!;
        SCRATCH_U_TGT_LOGITS[UNIFIED_MAX_SHIPS] = noneLogit;
        scratchValidTargetShipCount = validShips;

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
        scratchSelectedTargetSlot = chosenSlot;
        scratchSelectedShipIdx = (
            chosenSlot >= 0
            && chosenSlot < shipCnt
            && obs[shipDataOff + chosenSlot * UNIFIED_SHIP_DIM + 10]! <= 0.5
        ) ? chosenSlot : -1;
    }

    // 5 & 6) Path A: v14 20 Hz Dual-Router Continuous Soft-MoE (ZERO 500ms lock, ZERO FiLM!)
    if (
        weights.hasDualRouter
        && weights.wNavH && weights.wNavG && weights.wNavCore && weights.bNav
        && weights.wTacH && weights.wTacG && weights.wTacCore && weights.bTac
    ) {
        const invTau = 1 / weights.routerTau;
        const wNG = weights.wNavG, wNC = weights.wNavCore;
        const wTG = weights.wTacG, wTC = weights.wTacCore;
        const evalRouterProbs = (
            simdH: F32SimdLayerHandle | undefined,
            wH: Float32Array,
            bR: Float32Array,
            wRG: Float32Array,
            wRC: Float32Array,
            dstProbs: Float32Array,
        ): number => {
            const useS = Boolean(useWasmFast && arena && simdH && hFinalOff >= 0 && weights.simdScores);
            if (useS && arena && simdH && weights.simdScores) {
                arena.runF32LayerFromSlot(simdH, hFinalOff, weights.simdScores.off, false);
            }
            let maxL = -1e9;
            let bestM = 0;
            for (let m = 0; m < UNIFIED_INTENT_DIM; m++) {
                let s: number;
                if (useS && weights.simdScores) {
                    s = weights.simdScores.view[m]!;
                } else {
                    s = bR[m]!;
                    const oH = m * H;
                    for (let j = 0; j < H; j += 4) {
                        s += wH[oH + j]! * hFinalView[j]!
                            + wH[oH + j + 1]! * hFinalView[j + 1]!
                            + wH[oH + j + 2]! * hFinalView[j + 2]!
                            + wH[oH + j + 3]! * hFinalView[j + 3]!;
                    }
                }
                if (rnnType !== 'none') {
                    const oG = m * G;
                    for (let j = 0; j < G; j += 4) {
                        s += wRG[oG + j]! * hOut[j]!
                            + wRG[oG + j + 1]! * hOut[j + 1]!
                            + wRG[oG + j + 2]! * hOut[j + 2]!
                            + wRG[oG + j + 3]! * hOut[j + 3]!;
                    }
                }
                const oC = m * coreDim;
                for (let j = 0; j < coreDim; j += 4) {
                    s += wRC[oC + j]! * obs[j]!
                        + wRC[oC + j + 1]! * obs[j + 1]!
                        + wRC[oC + j + 2]! * obs[j + 2]!
                        + wRC[oC + j + 3]! * obs[j + 3]!;
                }
                const scaled = s * invTau;
                dstProbs[m] = scaled;
                if (scaled > maxL) { maxL = scaled; bestM = m; }
            }
            let wSum = 0;
            for (let m = 0; m < UNIFIED_INTENT_DIM; m++) {
                const e = Math.exp(Math.max(-30, dstProbs[m]! - maxL));
                dstProbs[m] = e;
                wSum += e;
            }
            const invS = wSum > 1e-12 ? 1 / wSum : 1 / UNIFIED_INTENT_DIM;
            for (let m = 0; m < UNIFIED_INTENT_DIM; m++) dstProbs[m] = dstProbs[m]! * invS;
            return bestM;
        };

        const domNav = evalRouterProbs(weights.simdWNavH, weights.wNavH, weights.bNav, wNG, wNC, SCRATCH_U_NAV_PROBS);
        evalRouterProbs(weights.simdWTacH, weights.wTacH, weights.bTac, wTG, wTC, SCRATCH_U_TAC_PROBS);

        // Base flight logits: bFlight + W_flight @ h_out + W_g_out @ h_gru (WASM f32x4!)
        const useFlWasm = Boolean(useWasmFast && arena && weights.simdWFlight && weights.simdWGOut && weights.simdFlOut && weights.simdGruIn && hFinalOff >= 0);
        if (useFlWasm && arena && weights.simdWFlight && weights.simdWGOut && weights.simdFlOut && weights.simdGruIn) {
            arena.runF32LayerFromSlot(weights.simdWFlight, hFinalOff, weights.simdFlOut.off, false);
            if (rnnType !== 'none') {
                arena.runF32LayerFromSlot(weights.simdWGOut, weights.simdGruIn.off, weights.simdFlOut.off, true);
            }
        }
        const wF = weights.wFlight, bF = weights.bFlight, wGO = weights.wGOut, wSk = weights.wSkip;
        const wIB = weights.wIntFlightBias;
        const flOutV = weights.simdFlOut?.view;
        for (let i = 0; i < actDim; i++) {
            let s: number;
            if (useFlWasm && flOutV) {
                s = flOutV[i]!;
            } else {
                s = bF[i]!;
                const offH = i * H;
                for (let j = 0; j < H; j += 4) {
                    s += wF[offH + j]! * hFinalView[j]!
                        + wF[offH + j + 1]! * hFinalView[j + 1]!
                        + wF[offH + j + 2]! * hFinalView[j + 2]!
                        + wF[offH + j + 3]! * hFinalView[j + 3]!;
                }
                const offG = i * G;
                for (let j = 0; j < G; j += 4) {
                    s += wGO[offG + j]! * hOut[j]!
                        + wGO[offG + j + 1]! * hOut[j + 1]!
                        + wGO[offG + j + 2]! * hOut[j + 2]!
                        + wGO[offG + j + 3]! * hOut[j + 3]!;
                }
            }
            const probs = (i === 3 || i === 4 || i === 6) ? SCRATCH_U_TAC_PROBS : SCRATCH_U_NAV_PROBS;
            for (let k = 0; k < UNIFIED_INTENT_DIM; k++) {
                const pk = probs[k]!;
                if (pk < 1e-6) continue;
                let ks = wIB ? wIB[k * actDim + i]! : 0;
                const offX = (k * actDim + i) * coreDim;
                let j = 0;
                for (; j <= coreDim - 4; j += 4) {
                    ks += wSk[offX + j]! * obs[j]!
                        + wSk[offX + j + 1]! * obs[j + 1]!
                        + wSk[offX + j + 2]! * obs[j + 2]!
                        + wSk[offX + j + 3]! * obs[j + 3]!;
                }
                for (; j < coreDim; j++) ks += wSk[offX + j]! * obs[j]!;
                s += pk * ks;
            }
            SCRATCH_U_RAW_LOGITS[i] = s;
            outActions[i] = i === 0 ? Math.tanh(s) : fastSigmoid(s);
        }
        for (let i = actDim; i < outActions.length; i++) {
            outActions[i] = 0;
            if (i < SCRATCH_U_RAW_LOGITS.length) SCRATCH_U_RAW_LOGITS[i] = 0;
        }
        return domNav;
    }

    // 5) Legacy Path B: Optional Head 0 (5-way Hierarchical Intent) + FiLM modulation on hFinal
    let activeIntent = intentOpts ? intentOpts.currentIntent : 0;
    let hForFlight = hFinalView;
    let hForFlightOff = hFinalOff;
    let skipBase = 0;
    let intBiasOff = -1;
    if (weights.hasIntentHead && weights.wIntH && weights.wIntG && weights.bInt && weights.wIntGate && weights.wIntShift) {
        if (!intentOpts || intentOpts.reselect) {
            const wIH = weights.wIntH, wIG = weights.wIntG, bI = weights.bInt;
            const useIntWasm = Boolean(useWasmFast && arena && weights.simdWIntH && weights.simdScores && hFinalOff >= 0);
            if (useIntWasm && arena && weights.simdWIntH && weights.simdScores) {
                arena.runF32LayerFromSlot(weights.simdWIntH, hFinalOff, weights.simdScores.off, false);
            }
            let bestI = 0;
            let bestV = -1e9;
            for (let m = 0; m < UNIFIED_INTENT_DIM; m++) {
                let s: number;
                if (useIntWasm && weights.simdScores) {
                    s = weights.simdScores.view[m]!;
                } else {
                    s = bI[m]!;
                    const oH = m * H;
                    for (let j = 0; j < H; j += 4) {
                        s += wIH[oH + j]! * hFinalView[j]!
                            + wIH[oH + j + 1]! * hFinalView[j + 1]!
                            + wIH[oH + j + 2]! * hFinalView[j + 2]!
                            + wIH[oH + j + 3]! * hFinalView[j + 3]!;
                    }
                }
                const oG = m * G;
                for (let j = 0; j < G; j += 4) {
                    s += wIG[oG + j]! * hOut[j]!
                        + wIG[oG + j + 1]! * hOut[j + 1]!
                        + wIG[oG + j + 2]! * hOut[j + 2]!
                        + wIG[oG + j + 3]! * hOut[j + 3]!;
                }
                if (weights.wIntCore) {
                    const wIC = weights.wIntCore;
                    const oC = m * coreDim;
                    for (let j = 0; j < coreDim; j += 4) {
                        s += wIC[oC + j]! * obs[j]!
                            + wIC[oC + j + 1]! * obs[j + 1]!
                            + wIC[oC + j + 2]! * obs[j + 2]!
                            + wIC[oC + j + 3]! * obs[j + 3]!;
                    }
                }
                SCRATCH_U_INTENT_LOGITS[m] = s;
                if (s > bestV) { bestV = s; bestI = m; }
            }
            activeIntent = intentOpts?.selectIntent ? intentOpts.selectIntent(SCRATCH_U_INTENT_LOGITS) : bestI;
        }
        activeIntent = Math.max(0, Math.min(UNIFIED_INTENT_DIM - 1, activeIntent));
        const gOff = activeIntent * H;
        const wGateScaled = weights.wIntGateScaled;
        const wSh = weights.wIntShift;
        if (wGateScaled) {
            for (let j = 0; j < H; j++) {
                hFinalView[j] = hFinalView[j]! * wGateScaled[gOff + j]! + wSh[gOff + j]!;
            }
        } else {
            const wGate = weights.wIntGate;
            for (let j = 0; j < H; j++) {
                hFinalView[j] = hFinalView[j]! * (0.5 + fastSigmoid(wGate[gOff + j]!)) + wSh[gOff + j]!;
            }
        }
        hForFlight = hFinalView;
        hForFlightOff = hFinalOff;
        skipBase = activeIntent * actDim * coreDim;
        if (weights.wIntFlightBias) intBiasOff = activeIntent * actDim;
    }

    // 6) Head 1: Flight Head + Direct Continuous GRU Skip + Direct Core Skip
    const useFlWasmLegacy = Boolean(useWasmFast && arena && weights.simdWFlight && weights.simdWGOut && weights.simdFlOut && weights.simdGruIn && hForFlightOff >= 0);
    if (useFlWasmLegacy && arena && weights.simdWFlight && weights.simdWGOut && weights.simdFlOut && weights.simdGruIn) {
        arena.runF32LayerFromSlot(weights.simdWFlight, hForFlightOff, weights.simdFlOut.off, false);
        arena.runF32LayerFromSlot(weights.simdWGOut, weights.simdGruIn.off, weights.simdFlOut.off, true);
    }
    const wF = weights.wFlight, bF = weights.bFlight, wGO = weights.wGOut, wSk = weights.wSkip;
    const flOutV = weights.simdFlOut?.view;
    for (let i = 0; i < actDim; i++) {
        let s: number;
        if (useFlWasmLegacy && flOutV) {
            s = flOutV[i]! + (intBiasOff >= 0 ? weights.wIntFlightBias![intBiasOff + i]! : 0);
        } else {
            s = bF[i]! + (intBiasOff >= 0 ? weights.wIntFlightBias![intBiasOff + i]! : 0);
            const offH = i * H;
            for (let j = 0; j < H; j += 4) {
                s += wF[offH + j]! * hForFlight[j]!
                    + wF[offH + j + 1]! * hForFlight[j + 1]!
                    + wF[offH + j + 2]! * hForFlight[j + 2]!
                    + wF[offH + j + 3]! * hForFlight[j + 3]!;
            }
            const offG = i * G;
            for (let j = 0; j < G; j += 4) {
                s += wGO[offG + j]! * hOut[j]!
                    + wGO[offG + j + 1]! * hOut[j + 1]!
                    + wGO[offG + j + 2]! * hOut[j + 2]!
                    + wGO[offG + j + 3]! * hOut[j + 3]!;
            }
        }
        const offX = skipBase + i * coreDim;
        let j = 0;
        for (; j <= coreDim - 4; j += 4) {
            s += wSk[offX + j]! * obs[j]!
                + wSk[offX + j + 1]! * obs[j + 1]!
                + wSk[offX + j + 2]! * obs[j + 2]!
                + wSk[offX + j + 3]! * obs[j + 3]!;
        }
        for (; j < coreDim; j++) s += wSk[offX + j]! * obs[j]!;
        SCRATCH_U_RAW_LOGITS[i] = s;
        outActions[i] = i === 0 ? Math.tanh(s) : fastSigmoid(s);
    }
    for (let i = actDim; i < outActions.length; i++) {
        outActions[i] = 0;
        if (i < SCRATCH_U_RAW_LOGITS.length) SCRATCH_U_RAW_LOGITS[i] = 0;
    }
    return activeIntent;
}

// ── Forward Pass 2: Conditional Docked Stay-vs-Undock Head (2 Hz while Docked) ──

export function evalUnifiedDockUndock(
    dockObs: Float32Array,
    gruHidden: Float32Array,
    weights: UnifiedFfaRuntime | undefined = activeUnifiedWeights,
): number {
    if (!weights || !weights.trained) return 1;
    const G = weights.gruDim;
    const inDim = G + DOCK_WAIT_OBS_DIM;
    for (let i = 0; i < G; i++) SCRATCH_U_DOCK_IN[i] = gruHidden[i]!;
    for (let i = 0; i < DOCK_WAIT_OBS_DIM; i++) SCRATCH_U_DOCK_IN[G + i] = dockObs[i]!;

    const H = weights.dockH;
    const w1 = weights.wD1, b1 = weights.bD1, w2 = weights.wD2;
    let out = weights.bD2;
    for (let i = 0; i < H; i++) {
        let s = b1[i]!;
        const rOff = i * inDim;
        for (let j = 0; j < inDim; j++) s += w1[rOff + j]! * SCRATCH_U_DOCK_IN[j]!;
        const act = fastSiLU(s);
        SCRATCH_U_DOCK_H[i] = act;
        out += w2[i]! * act;
    }
    return fastSigmoid(out);
}

// ── Forward Pass 3: Conditional Universal Stat-Delta Shopper Head ───────────

export function scoreUnifiedShopCandidate(
    candFeat: Float32Array,
    gruHidden: Float32Array,
    weights: UnifiedFfaRuntime | undefined = activeUnifiedWeights,
): number {
    if (!weights || !weights.trained) return 0;
    const G = weights.gruDim;
    const shopDim = weights.shopDim;
    const inDim = G + shopDim;
    for (let i = 0; i < G; i++) SCRATCH_U_SHOP_IN[i] = gruHidden[i]!;
    for (let i = 0; i < shopDim; i++) SCRATCH_U_SHOP_IN[G + i] = i < candFeat.length ? candFeat[i]! : 0;

    const H = weights.shopH;
    const w1 = weights.wSh1, b1 = weights.bSh1, w2 = weights.wSh2;
    let out = weights.bSh2;
    for (let i = 0; i < H; i++) {
        let s = b1[i]!;
        const rOff = i * inDim;
        for (let j = 0; j < inDim; j++) s += w1[rOff + j]! * SCRATCH_U_SHOP_IN[j]!;
        const act = fastSiLU(s);
        SCRATCH_U_SHOP_H[i] = act;
        out += w2[i]! * act;
    }
    return out;
}

export interface UnifiedShopDecisionHook {
    onShopDecision?: (
        botId: string,
        gruHidden: Float32Array,
        candidateFeats: Float32Array[],
        logits: number[],
    ) => number;
    onDockDecision?: (
        botId: string,
        gruHidden: Float32Array,
        dockObs: Float32Array,
        undockProb: number,
    ) => boolean;
    onSelectIntent?: (
        botId: string,
        intentLogits: Float32Array,
    ) => number;
    onSelectTarget?: (
        botId: string,
        tgtLogits: Float32Array,
        validShipCount: number,
    ) => number;
    recordFullObs344?: boolean;
    onFlightDecision?: (
        botId: string,
        obs: Float32Array,
        gruHiddenBefore: Float32Array,
        rawLogits: Float32Array,
        actionsOut: Float32Array,
        intent: number,
        intentReselected: boolean,
        intentLogits: Float32Array,
        targetSlot?: number,
        validTargetShipCount?: number,
    ) => void;
}

let unifiedBrainHook: UnifiedShopDecisionHook | undefined;

export function setUnifiedBrainHook(hook: UnifiedShopDecisionHook | undefined): void {
    unifiedBrainHook = hook;
}

export function getUnifiedBrainHook(): UnifiedShopDecisionHook | undefined {
    return unifiedBrainHook;
}

export interface UnifiedShopShipCandidate {
    readonly ship: ShipData;
    readonly netCost: number;
    readonly tier: number;
    readonly hasBay?: boolean;
    readonly netFreeMass?: number;
    readonly stockDps?: number;
    readonly needsOffHubAmmo?: boolean;
}

export interface UnifiedShopSellCandidate {
    readonly outfit: OutfitData;
    readonly refund: number;
    readonly ownedCount: number;
    readonly freedMass: number;
    readonly freesMount: boolean;
}

export interface UnifiedShopV13State {
    readonly curIsUnarmed: boolean;
    readonly curNetFreeMass: number;
    readonly curFreeMounts: number;
    readonly curHubFactionCode: number;
}

const VELLOS_LICENSE_SHIP_ID: Readonly<Record<string, string>> = {
    'conquest:vellos_dart_license': 'nova:173',
    'conquest:vellos_arrow_license': 'nova:174',
    'conquest:vellos_javelin_license': 'nova:175',
};

function fillExtraShipShopFeatures(
    cand: UnifiedShopShipCandidate,
    out: Float32Array,
): void {
    if (out.length < UNIFIED_V12_SHOP_FEAT_DIM) return;
    out[18] = 0;
    out[19] = 0;
    out[20] = cand.hasBay ? 1 : 0;
    out[21] = clamp(cand.tier / 8, 0, 1);
}

function fillExtraOutfitShopFeatures(
    ctx: ShopCandidateContext,
    outfit: OutfitData,
    curFreeMass: number,
    gameData: GameDataInterface,
    out: Float32Array,
): void {
    if (out.length < UNIFIED_V12_SHOP_FEAT_DIM) return;
    const isEscapePod = Boolean(outfit.isEscapePod) || outfit.id === 'nova:188';
    const vellosTargetId = VELLOS_LICENSE_SHIP_ID[outfit.id];
    if (vellosTargetId) {
        // Honest stat preview: buying a Vell-os attunement license on Earth immediately unlocks the
        // free Dart/Arrow/Javelin ship on the next click, so preview the unlocked ship's real stats
        // without colliding with Cloak (+1) on out[19]!
        const targetShip = gameData.data.Ship.getCached?.(vellosTargetId);
        if (targetShip) {
            fillHullUpgradeFeatures(
                { ...ctx, nextHullCost: Math.max(1_000, effectiveArenaOutfitPrice(outfit, true) || 950_000) },
                targetShip,
                gameData,
                out,
            );
            out[0] = 0;
            out[1] = 1;
            out[18] = 0;
            out[19] = 0;
            out[20] = vellosTargetId === 'nova:175' ? 1 : 0; // Javelin includes Create Dart psychic bay!
            out[21] = clamp(estimateHullCombatTier(vellosTargetId, 4) / 8, 0, 1);
            return;
        }
    }
    let isBayOrTurret = false;
    if (outfit.weapons) {
        for (const wid of Object.keys(outfit.weapons)) {
            const wd = gameData.data.Weapon.getCached?.(wid);
            if (!wd) continue;
            if (wd.type === 'BayWeaponData' || ('guidance' in wd && wd.guidance === 'turret')) {
                isBayOrTurret = true;
                break;
            }
        }
    }
    // Signed mass fraction so Mass Expansion (-10t) & Sigma Mass Expansion (-100t) emit negative (freed mass)!
    const rawMass = outfit.physics?.freeMass ?? 0;
    out[18] = isEscapePod ? 1 : 0;
    out[19] = isCloakOutfitData(outfit) ? 1 : 0;
    out[20] = isBayOrTurret ? 1 : 0;
    out[21] = clamp(rawMass / Math.max(10, curFreeMass), -1.0, 1.5);
}

function fillV13ShopTail(
    out: Float32Array,
    v13State: UnifiedShopV13State | undefined,
    isSell: boolean,
    candIsUnarmed: boolean,
    candMassNorm: number,
    candNeedsOffHubAmmo: boolean,
): void {
    if (out.length < UNIFIED_V13_SHOP_FEAT_DIM) return;
    out[22] = isSell ? 1 : 0;
    out[23] = v13State?.curIsUnarmed ? 1 : 0;
    out[24] = clamp((v13State?.curNetFreeMass ?? 30) / 120, 0, 1.5);
    out[25] = clamp((v13State?.curFreeMounts ?? 2) / 6, 0, 1);
    out[26] = candIsUnarmed ? 1 : 0;
    out[27] = candMassNorm;
    out[28] = candNeedsOffHubAmmo ? 1 : 0;
    out[29] = v13State?.curHubFactionCode ?? 0;
}

function fillSellCandidateFeatures(
    ctx: ShopCandidateContext,
    sell: UnifiedShopSellCandidate,
    curFreeMass: number,
    v13State: UnifiedShopV13State | undefined,
    gameData: GameDataInterface,
    out: Float32Array,
): void {
    // Invert buy stat deltas cleanly without distorting remTime(17), candTier(21), or negative costFrac(2)!
    fillOutfitPurchaseFeatures(ctx, sell.outfit, sell.ownedCount, gameData, out);
    out[2] = 0;
    out[4] = -out[4]!;
    out[5] = -out[5]!;
    out[6] = -out[6]!;
    out[7] = -out[7]!;
    out[8] = -out[8]!;
    out[14] = 0;
    fillExtraOutfitShopFeatures(ctx, sell.outfit, curFreeMass, gameData, out);
    out[21] = 0;
    fillV13ShopTail(
        out,
        v13State,
        true,
        false,
        clamp(sell.freedMass / 60 + (sell.freesMount ? 0.5 : 0), 0, 1.5),
        false,
    );
}

export type UnifiedDockChoice =
    | { kind: 'save' }
    | { kind: 'hull'; ship?: ShipData; netCost?: number }
    | { kind: 'outfit'; outfit: OutfitData }
    | { kind: 'sell'; outfit: OutfitData; refund: number };

export function chooseUnifiedDockPurchase(params: {
    ctx: ShopCandidateContext;
    canUpgradeHull: boolean;
    nextShip: ShipData | undefined;
    candidateShips?: ReadonlyArray<UnifiedShopShipCandidate>;
    curFreeMass?: number;
    availableOutfits: ReadonlyArray<{ outfit: OutfitData; ownedCount: number; needsOffHubAmmo?: boolean }>;
    sellCandidates?: ReadonlyArray<UnifiedShopSellCandidate>;
    v13State?: UnifiedShopV13State;
    gameData: GameDataInterface;
    gruHidden: Float32Array;
    weights?: UnifiedFfaRuntime;
    botId?: string;
}): UnifiedDockChoice {
    const {
        ctx,
        canUpgradeHull,
        nextShip,
        candidateShips,
        curFreeMass = 30,
        availableOutfits,
        sellCandidates,
        v13State,
        gameData,
        gruHidden,
        weights = activeUnifiedWeights,
        botId,
    } = params;
    const featDim = weights?.shopDim ?? SHOPPER_FEAT_DIM;
    const allowSell = Boolean(weights?.isV13 && sellCandidates && sellCandidates.length > 0);

    const shipCands: UnifiedShopShipCandidate[] = candidateShips
        ? [...candidateShips]
        : (canUpgradeHull && nextShip && ctx.credits >= ctx.nextHullCost
            ? [{ ship: nextShip, netCost: ctx.nextHullCost, tier: ctx.tier + 1 }]
            : []);

    if (unifiedBrainHook?.onShopDecision && botId) {
        const candidates: UnifiedDockChoice[] = [];
        const feats: Float32Array[] = [];
        const logits: number[] = [];

        const fSave = new Float32Array(featDim);
        fillSaveCreditsFeatures(ctx, fSave);
        fillV13ShopTail(fSave, v13State, false, false, 0, false);
        candidates.push({ kind: 'save' });
        feats.push(fSave);
        logits.push(scoreUnifiedShopCandidate(fSave, gruHidden, weights));

        for (let i = 0; i < shipCands.length; i++) {
            const sc = shipCands[i]!;
            if (ctx.credits < sc.netCost) continue;
            const fHull = new Float32Array(featDim);
            const shipCtx: ShopCandidateContext = sc.netCost === ctx.nextHullCost
                ? ctx
                : { ...ctx, nextHullCost: Math.max(1_000, sc.netCost) };
            fillHullUpgradeFeatures(shipCtx, sc.ship, gameData, fHull);
            fillExtraShipShopFeatures(sc, fHull);
            const candDps = sc.stockDps ?? estimateShipDataDps(sc.ship, gameData);
            fillV13ShopTail(
                fHull,
                v13State,
                false,
                candDps <= 0 && !sc.hasBay,
                clamp((sc.netFreeMass ?? sc.ship.physics.freeMass ?? 25) / 120, 0, 1.5),
                Boolean(sc.needsOffHubAmmo),
            );
            candidates.push({ kind: 'hull', ship: sc.ship, netCost: sc.netCost });
            feats.push(fHull);
            logits.push(scoreUnifiedShopCandidate(fHull, gruHidden, weights));
        }

        for (let i = 0; i < availableOutfits.length; i++) {
            const entry = availableOutfits[i]!;
            const price = Math.max(1, effectiveArenaOutfitPrice(entry.outfit, true) || 25_000);
            const maxAllowed = Math.max(1, entry.outfit.max || 1);
            if (entry.ownedCount >= maxAllowed || ctx.credits < price) continue;
            const fOut = new Float32Array(featDim);
            fillOutfitPurchaseFeatures(ctx, entry.outfit, entry.ownedCount, gameData, fOut);
            fillExtraOutfitShopFeatures(ctx, entry.outfit, curFreeMass, gameData, fOut);
            fillV13ShopTail(
                fOut,
                v13State,
                false,
                false,
                clamp(-(entry.outfit.physics?.freeMass ?? 0) / 60, -1.0, 1.5),
                Boolean(entry.needsOffHubAmmo),
            );
            candidates.push({ kind: 'outfit', outfit: entry.outfit });
            feats.push(fOut);
            logits.push(scoreUnifiedShopCandidate(fOut, gruHidden, weights));
        }

        if (allowSell && sellCandidates) {
            for (let i = 0; i < sellCandidates.length; i++) {
                const sell = sellCandidates[i]!;
                const fSell = new Float32Array(featDim);
                fillSellCandidateFeatures(ctx, sell, curFreeMass, v13State, gameData, fSell);
                candidates.push({ kind: 'sell', outfit: sell.outfit, refund: sell.refund });
                feats.push(fSell);
                logits.push(scoreUnifiedShopCandidate(fSell, gruHidden, weights));
            }
        }

        const picked = unifiedBrainHook.onShopDecision(botId, gruHidden, feats, logits);
        return candidates[Math.max(0, Math.min(candidates.length - 1, picked))] ?? { kind: 'save' };
    }

    let bestChoice: UnifiedDockChoice = { kind: 'save' };
    SCRATCH_U_SHOP_FEAT.fill(0);
    fillSaveCreditsFeatures(ctx, SCRATCH_U_SHOP_FEAT);
    fillV13ShopTail(SCRATCH_U_SHOP_FEAT, v13State, false, false, 0, false);
    let bestScore = scoreUnifiedShopCandidate(SCRATCH_U_SHOP_FEAT, gruHidden, weights);

    for (let i = 0; i < shipCands.length; i++) {
        const sc = shipCands[i]!;
        if (ctx.credits < sc.netCost) continue;
        SCRATCH_U_SHOP_FEAT.fill(0);
        const shipCtx: ShopCandidateContext = sc.netCost === ctx.nextHullCost
            ? ctx
            : { ...ctx, nextHullCost: Math.max(1_000, sc.netCost) };
        fillHullUpgradeFeatures(shipCtx, sc.ship, gameData, SCRATCH_U_SHOP_FEAT);
        fillExtraShipShopFeatures(sc, SCRATCH_U_SHOP_FEAT);
        const candDps = sc.stockDps ?? estimateShipDataDps(sc.ship, gameData);
        fillV13ShopTail(
            SCRATCH_U_SHOP_FEAT,
            v13State,
            false,
            candDps <= 0 && !sc.hasBay,
            clamp((sc.netFreeMass ?? sc.ship.physics.freeMass ?? 25) / 120, 0, 1.5),
            Boolean(sc.needsOffHubAmmo),
        );
        const s = scoreUnifiedShopCandidate(SCRATCH_U_SHOP_FEAT, gruHidden, weights);
        if (s > bestScore) {
            bestScore = s;
            bestChoice = { kind: 'hull', ship: sc.ship, netCost: sc.netCost };
        }
    }

    for (let i = 0; i < availableOutfits.length; i++) {
        const entry = availableOutfits[i]!;
        const price = Math.max(1, effectiveArenaOutfitPrice(entry.outfit, true) || 25_000);
        const maxAllowed = Math.max(1, entry.outfit.max || 1);
        if (entry.ownedCount >= maxAllowed || ctx.credits < price) continue;
        SCRATCH_U_SHOP_FEAT.fill(0);
        fillOutfitPurchaseFeatures(ctx, entry.outfit, entry.ownedCount, gameData, SCRATCH_U_SHOP_FEAT);
        fillExtraOutfitShopFeatures(ctx, entry.outfit, curFreeMass, gameData, SCRATCH_U_SHOP_FEAT);
        fillV13ShopTail(
            SCRATCH_U_SHOP_FEAT,
            v13State,
            false,
            false,
            clamp(-(entry.outfit.physics?.freeMass ?? 0) / 60, -1.0, 1.5),
            Boolean(entry.needsOffHubAmmo),
        );
        const s = scoreUnifiedShopCandidate(SCRATCH_U_SHOP_FEAT, gruHidden, weights);
        if (s > bestScore) {
            bestScore = s;
            bestChoice = { kind: 'outfit', outfit: entry.outfit };
        }
    }

    if (allowSell && sellCandidates) {
        for (let i = 0; i < sellCandidates.length; i++) {
            const sell = sellCandidates[i]!;
            SCRATCH_U_SHOP_FEAT.fill(0);
            fillSellCandidateFeatures(ctx, sell, curFreeMass, v13State, gameData, SCRATCH_U_SHOP_FEAT);
            const s = scoreUnifiedShopCandidate(SCRATCH_U_SHOP_FEAT, gruHidden, weights);
            if (s > bestScore) {
                bestScore = s;
                bestChoice = { kind: 'sell', outfit: sell.outfit, refund: sell.refund };
            }
        }
    }

    return bestChoice;
}

// ── Unified Observation Builder (Zero-GC Insertion Sort over Real ECS State) ─

const SCRATCH_U_SP_SCORE = new Float64Array(UNIFIED_MAX_SHIPS);
const SCRATCH_U_SP_IDX = new Int32Array(UNIFIED_MAX_SHIPS);
const SCRATCH_U_PR_KEY = new Float64Array(UNIFIED_MAX_PROJS);
const SCRATCH_U_PR_X = new Float32Array(UNIFIED_MAX_PROJS);
const SCRATCH_U_PR_Y = new Float32Array(UNIFIED_MAX_PROJS);
const SCRATCH_U_PR_VX = new Float32Array(UNIFIED_MAX_PROJS);
const SCRATCH_U_PR_VY = new Float32Array(UNIFIED_MAX_PROJS);
const SCRATCH_U_PR_URG = new Float32Array(UNIFIED_MAX_PROJS);
const SCRATCH_U_PR_PERP = new Float32Array(UNIFIED_MAX_PROJS);
const SCRATCH_U_AS_KEY = new Float64Array(UNIFIED_MAX_ASTS);
const SCRATCH_U_AS_IDX = new Int32Array(UNIFIED_MAX_ASTS);
const SCRATCH_U_OR_KEY = new Float64Array(UNIFIED_MAX_ORES);
const SCRATCH_U_OR_IDX = new Int32Array(UNIFIED_MAX_ORES);
const SCRATCH_U_OR_VAL = new Float32Array(UNIFIED_MAX_ORES);
const SCRATCH_U_OR_DIST = new Float32Array(UNIFIED_MAX_ORES);
const SCRATCH_U_PL_KEY = new Float64Array(UNIFIED_V12_MAX_PLANETS);
const SCRATCH_U_PL_IDX = new Int32Array(UNIFIED_V12_MAX_PLANETS);
const SCRATCH_U_SHIP_UUIDS: string[] = ['', '', '', ''];
const SCRATCH_U_SHIP_INVULN = new Uint8Array(UNIFIED_MAX_SHIPS);
// Tick-local planet geometry/market/vein scratch (eliminates redundant Section 3 + Section 9 recomputation)
const SCRATCH_SYS_PL_DX = new Float64Array(64);
const SCRATCH_SYS_PL_DY = new Float64Array(64);
const SCRATCH_SYS_PL_D = new Float64Array(64);
const SCRATCH_SYS_PL_MULT = new Float64Array(64);
const SCRATCH_SYS_PL_VH = new Float64Array(64);
const SCRATCH_SYS_PL_DANGER = new Float64Array(64);
const SCRATCH_SYS_PL_HUB: Array<ReturnType<typeof getMegaHubSpec>> = new Array(64);

interface BotHubUpgradeCacheEntry {
    shipId: string;
    credits: number;
    ownedRef: Readonly<Record<string, number>> | undefined;
    doctrine: ReturnType<typeof resolveMegaBotDoctrine>;
    byHubPlanetId: Map<string, number>;
}
const botHubUpgradeCache = new Map<string, BotHubUpgradeCacheEntry>();

const TAN_11_25 = 0.198912367379658;
const TAN_33_75 = 0.668178637919299;
const TAN_56_25 = 1.496605762665489;
const TAN_78_75 = 5.027339492125848;

function egoAngleToRadarSector(egoX: number, egoY: number): number {
    // 0 = dead ahead (+egoY), clockwise around 360° into 16 wedges (22.5° each).
    // Exact zero-trig tangent comparisons (10x faster than Math.atan2!).
    const ax = egoX < 0 ? -egoX : egoX;
    const ay = egoY < 0 ? -egoY : egoY;
    let q: number;
    if (ax <= ay * TAN_11_25) q = 0;
    else if (ax <= ay * TAN_33_75) q = 1;
    else if (ax <= ay * TAN_56_25) q = 2;
    else if (ax <= ay * TAN_78_75) q = 3;
    else q = 4;
    if (egoY >= 0) {
        return egoX >= 0 ? q : (16 - q) & 15;
    }
    return egoX >= 0 ? 8 - q : (8 + q) & 15;
}

export interface UnifiedHostileShipSummary {
    readonly uuid: string;
    readonly x: number;
    readonly y: number;
    readonly vx: number;
    readonly vy: number;
    readonly rotationRad: number;
    readonly hpRatio: number;
    readonly combatRating: number;
    readonly tier?: number;
    readonly isDisabled?: boolean;
    readonly spawnProtected?: boolean;
    readonly safeOrbit?: boolean;
    readonly cloakAlpha?: number;
}

export interface UnifiedDyingHazardSummary {
    readonly x: number;
    readonly y: number;
    readonly avoidRadius: number;
}

export interface UnifiedTeacherFlightSample {
    readonly botId: string;
    readonly botUuid: string;
    readonly nowMs: number;
    readonly obs: Float32Array;
    readonly movement: MovementState;
    readonly physics: MovementPhysics | undefined;
    readonly weapons: WeaponsState | undefined;
    readonly gameData: GameDataInterface;
    readonly isLanding: boolean;
    readonly isHarvesting: boolean;
    readonly totalNetWorth: number;
    readonly mode: string;
}

let unifiedTeacherRecorder: ((sample: UnifiedTeacherFlightSample) => void) | undefined;

export function setUnifiedTeacherRecorder(
    fn: ((sample: UnifiedTeacherFlightSample) => void) | undefined,
): void {
    unifiedTeacherRecorder = fn;
}

export function getUnifiedTeacherRecorder(): ((sample: UnifiedTeacherFlightSample) => void) | undefined {
    return unifiedTeacherRecorder;
}

export interface UnifiedTickFlatArrays {
    projLen: number;
    projX: Float64Array;
    projY: Float64Array;
    projVx: Float64Array;
    projVy: Float64Array;
    projSource: Array<string | undefined>;
    projOwner: Array<string | undefined>;

    astLen: number;
    astX: Float64Array;
    astY: Float64Array;
    astVx: Float64Array;
    astVy: Float64Array;
    astHp: Float32Array;
    astFlags: Uint8Array;
    astUuid: string[];

    oreLen: number;
    oreX: Float64Array;
    oreY: Float64Array;
    oreVx: Float64Array;
    oreVy: Float64Array;
    oreValW: Float32Array;
    oreReady: Uint8Array;

    plVeinHealth: Float32Array;
    plVeinLen: number;
}

function fastDelta(from: number, to: number): number {
    const d = to - from;
    if (d >= 10_000) return d >= 30_000 ? wrappedDelta(from, to) : d - 20_000;
    if (d < -10_000) return d < -30_000 ? wrappedDelta(from, to) : d + 20_000;
    return d;
}

interface BotStaticCapCacheEntry {
    shipRef: ShipData | undefined;
    ownedRef: Readonly<Record<string, number>> | undefined;
    soldRef: Readonly<Record<string, number>> | undefined;
    outfitVal: number;
    v13NetFreeMass: number;
    v13FreeMounts: number;
}
const botStaticCapCache = new Map<string, BotStaticCapCacheEntry>();

export interface UnifiedObsPackParams {
    readonly botEntity: Entity;
    readonly botUuid: string;
    readonly botState: ConquestBotState;
    readonly brain: ConquestBotBrain;
    readonly movement: MovementState;
    readonly physics: MovementPhysics | undefined;
    readonly weapons: WeaponsState | undefined;
    readonly outfits: OutfitsState | undefined;
    readonly selfProfile: ShipCombatProfile;
    readonly selfShieldRatio: number;
    readonly selfArmorRatio: number;
    readonly cargoCap: number;
    readonly carriedTons: number;
    readonly estimatedCargoCredits: number;
    readonly nextHullCost: number;
    readonly minOutfitCost: number;
    readonly nowMs: number;
    readonly ffaRankNorm: number;
    readonly hostileShips: readonly UnifiedHostileShipSummary[];
    readonly projectiles: ConquestProjectilesRows;
    readonly asteroids: ConquestAsteroidsRows;
    readonly ores: ConquestOresRows;
    readonly systemPlanets: readonly ConquestSystemPlanet[];
    readonly planetDangerMap?: ReadonlyMap<string, number>;
    readonly marketMultiplierForPlanet?: (planetId: string, commodity: string) => number;
    readonly dyingHazards?: readonly UnifiedDyingHazardSummary[];
    readonly currentTargetUuid?: string;
    readonly useTargetUuidLead?: boolean;
    readonly obsDim?: number;
    readonly veinReserves?: PlanetaryVeinReserveState;
    readonly selfShipData?: ShipData;
    readonly entities: EntityMap;
    readonly gameData: GameDataInterface;
    readonly tickFlat?: UnifiedTickFlatArrays;
    readonly out?: Float32Array;
}

export function hullCumulativeCostForTier(tier: number): number {
    let total = 0;
    for (let t = 0; t < tier; t++) total += upgradeCostForTier(t);
    return total;
}

export function computeBotTotalNetWorth(
    botState: ConquestBotState,
    estimatedCargoCredits: number,
    selfShipData?: ShipData,
    gameData?: GameDataInterface,
): number {
    let outfitVal = 0;
    const owned = botState.ownedOutfits;
    if (owned) {
        const outfitGet = gameData?.data.Outfit.getCached;
        for (const id in owned) {
            const cnt = owned[id]!;
            if (cnt <= 0) continue;
            const p = outfitGet ? outfitGet.call(gameData!.data.Outfit, id)?.price : undefined;
            outfitVal += cnt * (p && p > 0 ? p : 28_000);
        }
    }
    const hullVal = selfShipData && selfShipData.cost > 0
        ? selfShipData.cost
        : hullCumulativeCostForTier(botState.tier);
    return botState.gatheredCredits
        + estimatedCargoCredits
        + hullVal
        + outfitVal;
}

function hubFactionCodeForSpec(hub: ReturnType<typeof getMegaHubSpec>): number {
    if (!hub) return 0;
    switch (hub.faction) {
        case 'federation': return 0.2;
        case 'auroran': return 0.4;
        case 'polaris': return 0.6;
        case 'pirate': return 0.8;
        case 'rebel': return 1.0;
        case 'frontier_outpost': return hub.hasShipyard ? -0.3 : -0.6;
        default: return 0;
    }
}

export function hubFactionCodeForPlanet(planetId: string): number {
    return hubFactionCodeForSpec(getMegaHubSpec(planetId));
}

const harvestBasePriceCache = new Map<string, number>();
function cachedHarvestBasePrice(pl: ConquestSystemPlanet): number {
    let price = harvestBasePriceCache.get(pl.id);
    if (price === undefined) {
        price = planetaryHarvestYieldForPlanet(pl.id, undefined, pl.name, pl.inhabited).basePrice;
        if (harvestBasePriceCache.size > 256) harvestBasePriceCache.clear();
        harvestBasePriceCache.set(pl.id, price);
    }
    return price;
}

const SHARED_HUB_AMMO_NUMS = new Set<number>([135, 137]);

function parseNovaNumericId(id: string): number {
    if (!id.startsWith('nova:') || id.length <= 5) return NaN;
    let num = 0;
    for (let i = 5; i < id.length; i++) {
        const ch = id.charCodeAt(i);
        if (ch < 48 || ch > 57) return NaN;
        num = num * 10 + (ch - 48);
    }
    return num;
}

function hubStocksOutfitId(planetId: string, outfitId: string): boolean {
    const hub = getMegaHubSpec(planetId);
    if (!hub) return true;
    if (!hub.hasOutfitter) return false;
    const num = parseNovaNumericId(outfitId);
    if (!Number.isFinite(num)) return outfitId.startsWith('conquest:') && (!outfitId.startsWith('conquest:vellos_') || hub.allowsVellos);
    return hub.outfitNums.has(num)
        || (hub.outpostUtilityOnly && MEGA_OUTPOST_UTILITY_OUTFITS.has(num))
        || (!hub.outpostUtilityOnly && SHARED_HUB_AMMO_NUMS.has(num));
}

interface PrecomputedHubShip {
    readonly num: number;
    readonly bareId: string;
    readonly cost: number;
    readonly costInt: number;
    readonly tier: number;
    readonly vReqs: readonly string[] | undefined;
    readonly vLicPrice: number;
}

const precomputedHubShipsByGameData = new WeakMap<
    GameDataInterface,
    Map<string, readonly PrecomputedHubShip[]>
>();

function getPrecomputedArmedHubShips(
    gameData: GameDataInterface,
    hub: NonNullable<ReturnType<typeof getMegaHubSpec>>,
): readonly PrecomputedHubShip[] {
    let byHub = precomputedHubShipsByGameData.get(gameData);
    if (!byHub) {
        byHub = new Map();
        precomputedHubShipsByGameData.set(gameData, byHub);
    }
    const cached = byHub.get(hub.planetId);
    if (cached) return cached;

    const list: PrecomputedHubShip[] = [];
    const shipGet = gameData.data.Ship.getCached;
    if (!shipGet) return list;
    for (const num of hub.shipNums) {
        const vReqs = VELLOS_HUB_LICENSES[num];
        if (vReqs && !hub.allowsVellos) {
            continue;
        }
        const sid = `nova:${num}`;
        const sd = shipGet.call(gameData.data.Ship, sid);
        if (!sd) continue;
        if (estimateShipDataDps(sd, gameData) <= 0) continue;
        list.push({
            num,
            bareId: String(num),
            cost: sd.cost,
            costInt: Math.floor(sd.cost),
            tier: estimateHullCombatTier(sd.id, 0),
            vReqs,
            vLicPrice: vReqs ? (VELLOS_HUB_LICENSE_PRICE[num] ?? Infinity) : 0,
        });
    }
    if (list.length > 0) {
        byHub.set(hub.planetId, list);
    }
    return list;
}

interface PrecomputedStockCap {
    readonly stockMassUsed: number;
    readonly stockGunsUsed: number;
    readonly stockTurretsUsed: number;
}

const precomputedStockCapByGameData = new WeakMap<
    GameDataInterface,
    WeakMap<ShipData, PrecomputedStockCap>
>();

function getPrecomputedStockCap(
    gameData: GameDataInterface,
    shipData: ShipData,
): PrecomputedStockCap {
    let byShip = precomputedStockCapByGameData.get(gameData);
    if (!byShip) {
        byShip = new WeakMap();
        precomputedStockCapByGameData.set(gameData, byShip);
    }
    const cached = byShip.get(shipData);
    if (cached) return cached;

    let stockMassUsed = 0;
    let stockGunsUsed = 0;
    let stockTurretsUsed = 0;
    let allResolved = true;
    const stock = shipData.outfits;
    const outfitGet = gameData.data.Outfit.getCached;
    if (stock && outfitGet) {
        for (const oid in stock) {
            const cnt = stock[oid]!;
            if (cnt <= 0) continue;
            const od = outfitGet.call(gameData.data.Outfit, oid);
            if (!od) {
                allResolved = false;
                continue;
            }
            if (od.physics.freeMass) stockMassUsed += od.physics.freeMass * cnt;
            const fl = od.flags ?? 0;
            if ((fl & 0x0001) !== 0) stockGunsUsed += cnt;
            if ((fl & 0x0002) !== 0) stockTurretsUsed += cnt;
        }
    }
    const res: PrecomputedStockCap = { stockMassUsed, stockGunsUsed, stockTurretsUsed };
    if (allResolved) {
        byShip.set(shipData, res);
    }
    return res;
}

const SCRATCH_V13_DEPLETED_AMMO_IDS: string[] = [];

function computeWeightedMarketMult(
    botState: ConquestBotState,
    planetId: string,
    marketMultiplierForPlanet: ((planetId: string, commodity: string) => number) | undefined,
): number {
    if (!marketMultiplierForPlanet) return 1;
    const cargo = botState.carriedCargo;
    if (!cargo || cargo.length === 0) {
        return marketMultiplierForPlanet(planetId, 'Platinum');
    }
    let valSum = 0;
    let wMultSum = 0;
    for (let i = 0; i < cargo.length; i++) {
        const c = cargo[i]!;
        if (c.tons <= 0) continue;
        const v = c.tons * conquestCargoUnitPrice(c.commodity);
        valSum += v;
        wMultSum += v * marketMultiplierForPlanet(planetId, c.commodity);
    }
    return valSum > 0 ? wMultSum / valSum : marketMultiplierForPlanet(planetId, 'Platinum');
}

const VELLOS_HUB_LICENSES: Readonly<Record<number, readonly string[]>> = {
    175: ['conquest:vellos_javelin_license'],
    174: ['conquest:vellos_javelin_license', 'conquest:vellos_arrow_license'],
    173: ['conquest:vellos_javelin_license', 'conquest:vellos_arrow_license', 'conquest:vellos_dart_license'],
};

const VELLOS_HUB_LICENSE_PRICE: Readonly<Record<number, number>> = {
    175: 7_500_000,
    174: 3_600_000,
    173: 950_000,
};

export function packUnifiedFfaObservation(p: UnifiedObsPackParams): {
    obs: Float32Array;
    bestMarketPlanet: ConquestSystemPlanet | undefined;
    bestSafePlanet: ConquestSystemPlanet | undefined;
    nearestHarvestPlanet: ConquestSystemPlanet | undefined;
    nearestHostileUuid: string | undefined;
    nearestAstUuid: string | undefined;
    shipUuids: readonly string[];
    shipInvuln: Uint8Array;
    shipCount: number;
} {
    const out = p.out ?? SCRATCH_UNIFIED_OBS;
    const obsDim = p.obsDim ?? UNIFIED_OBS_DIM;
    const isV13 = obsDim === UNIFIED_V13_OBS_DIM;
    const isV12 = isV13 || obsDim === UNIFIED_V12_OBS_DIM;
    const isV4 = isV12 || obsDim === UNIFIED_OBS_DIM;
    const shipDim = isV4 ? UNIFIED_SHIP_DIM : UNIFIED_V3_SHIP_DIM;
    const shipCntOff = isV13 ? UNIFIED_V13_SHIP_CNT_OFF : (isV12 ? UNIFIED_V12_SHIP_CNT_OFF : UNIFIED_SHIP_CNT_OFF);
    const shipDataOff = shipCntOff + 1;
    const projCntOff = isV13 ? UNIFIED_V13_PROJ_CNT_OFF : (isV12 ? UNIFIED_V12_PROJ_CNT_OFF : (isV4 ? UNIFIED_PROJ_CNT_OFF : UNIFIED_V3_PROJ_CNT_OFF));
    const projDataOff = projCntOff + 1;
    const astCntOff = isV13 ? UNIFIED_V13_AST_CNT_OFF : (isV12 ? UNIFIED_V12_AST_CNT_OFF : (isV4 ? UNIFIED_AST_CNT_OFF : UNIFIED_V3_AST_CNT_OFF));
    const astDataOff = astCntOff + 1;
    const oreCntOff = isV13 ? UNIFIED_V13_ORE_CNT_OFF : (isV12 ? UNIFIED_V12_ORE_CNT_OFF : (isV4 ? UNIFIED_ORE_CNT_OFF : UNIFIED_V3_ORE_CNT_OFF));
    const oreDataOff = oreCntOff + 1;
    const planetCntOff = isV13 ? UNIFIED_V13_PLANET_CNT_OFF : (isV12 ? UNIFIED_V12_PLANET_CNT_OFF : UNIFIED_PLANET_CNT_OFF);
    const planetDataOff = planetCntOff + 1;
    const radarOff = isV13 ? UNIFIED_V13_RADAR_OFF : (isV12 ? UNIFIED_V12_RADAR_OFF : UNIFIED_RADAR_OFF);
    out.fill(0, 0, Math.min(out.length, obsDim));

    const posX = p.movement.position.x;
    const posY = p.movement.position.y;
    const svx = p.movement.velocity.x;
    const svy = p.movement.velocity.y;
    const theta = p.movement.rotation.angle;
    const cosT = Math.cos(theta);
    const sinT = Math.sin(theta);

    const maxVel = Math.max(120, p.physics?.maxVelocity ?? 220);
    const turnRate = Math.max(0.5, p.physics?.turnRate ?? 2.6);
    const egoVx = svx * cosT + svy * sinT;
    const egoVy = svx * sinT - svy * cosT;
    const speed = Math.sqrt(svx * svx + svy * svy);

    const caps = extractShipWeaponCapabilities(p.weapons, p.gameData, SCRATCH_WEAPON_CAPS, p.outfits);
    let primaryReady = 0;
    let secondaryReady = 0;
    let hasFighterBay = 0;
    const weaponsLocal = p.botEntity.components.get(WeaponsComponent);
    if (p.weapons) {
        for (const [wId, wState] of p.weapons) {
            if (wState.count <= 0) continue;
            const wData = p.gameData.data.Weapon.getCached(wId);
            if (!wData) continue;
            if (wData.type === 'BayWeaponData') {
                hasFighterBay = 1;
                continue;
            }
            const owed = weaponsLocal?.get(wId)?.shotsOwed ?? 1;
            if (owed < 0.99) continue;
            const tier = classifyWeaponOrdnanceTier(wData);
            if (tier === 'primary') {
                primaryReady = 1;
            } else if (tier === 'light-secondary' || tier === 'heavy-secondary') {
                secondaryReady = 1;
            }
        }
    }
    const recentDps = computeRecentIncomingDps(p.brain, p.nowMs);
    const maxHp = Math.max(50, p.selfProfile.maxHp);
    const staticCapKey = p.botState.botId ?? p.botUuid;
    let staticCap = botStaticCapCache.get(staticCapKey);
    if (
        !staticCap
        || staticCap.shipRef !== p.selfShipData
        || staticCap.ownedRef !== p.botState.ownedOutfits
        || staticCap.soldRef !== p.botState.soldStockOutfits
    ) {
        let outfitVal = 0;
        let v13NetFreeMass = p.selfShipData?.physics.freeMass ?? 25;
        let usedGuns = 0;
        let usedTurrets = 0;
        const outfitGet = p.gameData.data.Outfit.getCached;
        const soldStock = p.botState.soldStockOutfits;
        if (p.selfShipData) {
            if (!soldStock) {
                const sc = getPrecomputedStockCap(p.gameData, p.selfShipData);
                v13NetFreeMass -= sc.stockMassUsed;
                usedGuns += sc.stockGunsUsed;
                usedTurrets += sc.stockTurretsUsed;
            } else if (outfitGet) {
                const stock = p.selfShipData.outfits;
                for (const oid in stock) {
                    const cnt = Math.max(0, stock[oid]! - (soldStock[oid] ?? 0));
                    if (cnt <= 0) continue;
                    const od = outfitGet.call(p.gameData.data.Outfit, oid);
                    if (!od) continue;
                    if (od.physics.freeMass) v13NetFreeMass -= od.physics.freeMass * cnt;
                    const fl = od.flags ?? 0;
                    if ((fl & 0x0001) !== 0) usedGuns += cnt;
                    if ((fl & 0x0002) !== 0) usedTurrets += cnt;
                }
            }
        }
        const owned = p.botState.ownedOutfits;
        if (owned) {
            for (const oid in owned) {
                const cnt = owned[oid]!;
                if (cnt <= 0) continue;
                const od = outfitGet ? outfitGet.call(p.gameData.data.Outfit, oid) : undefined;
                const pr = od?.price;
                outfitVal += cnt * (pr && pr > 0 ? pr : 28_000);
                if (od) {
                    if (od.physics.freeMass) v13NetFreeMass -= od.physics.freeMass * cnt;
                    const fl = od.flags ?? 0;
                    if ((fl & 0x0001) !== 0) usedGuns += cnt;
                    if ((fl & 0x0002) !== 0) usedTurrets += cnt;
                }
            }
        }
        v13NetFreeMass = Math.max(0, v13NetFreeMass);
        const v13FreeMounts = Math.max(0, (p.selfShipData?.maxGuns ?? 8) - usedGuns)
            + Math.max(0, (p.selfShipData?.maxTurrets ?? 8) - usedTurrets);
        if (!staticCap) {
            if (botStaticCapCache.size > 128) botStaticCapCache.clear();
            staticCap = {
                shipRef: p.selfShipData,
                ownedRef: p.botState.ownedOutfits,
                soldRef: p.botState.soldStockOutfits,
                outfitVal,
                v13NetFreeMass,
                v13FreeMounts,
            };
            botStaticCapCache.set(staticCapKey, staticCap);
        } else {
            staticCap.shipRef = p.selfShipData;
            staticCap.ownedRef = p.botState.ownedOutfits;
            staticCap.soldRef = p.botState.soldStockOutfits;
            staticCap.outfitVal = outfitVal;
            staticCap.v13NetFreeMass = v13NetFreeMass;
            staticCap.v13FreeMounts = v13FreeMounts;
        }
    }
    const hullValNow = p.selfShipData && p.selfShipData.cost > 0
        ? p.selfShipData.cost
        : hullCumulativeCostForTier(p.botState.tier);
    const totalWorth = p.botState.gatheredCredits + p.estimatedCargoCredits + hullValNow + staticCap.outfitVal;
    const shipWorth = Math.max(
        25_000,
        (p.selfShipData && p.selfShipData.cost > 0
            ? p.selfShipData.cost
            : hullCumulativeCostForTier(p.botState.tier) + 25_000),
    );

    // 1. Self, Combat, Economy & Worth (0..23)
    out[0] = clamp(egoVx / maxVel, -1.5, 1.5);
    out[1] = clamp(egoVy / maxVel, -1.5, 1.5);
    out[2] = clamp(speed / maxVel, 0, 1.5);
    out[3] = clamp(p.selfShieldRatio, 0, 1);
    out[4] = clamp(p.selfArmorRatio, 0, 1);
    out[5] = Math.min(out[3]!, out[4]!);
    out[6] = clamp(recentDps / (maxHp * 0.35), 0, 1.5);
    out[7] = clamp(caps.secAmmoRatio, 0, 1);
    out[8] = primaryReady;
    out[9] = secondaryReady;
    out[10] = caps.hasForwardGun;
    out[11] = caps.hasTurret;
    out[12] = caps.hasBeam;
    out[13] = clamp(caps.primaryRange / 1_000, 0, 1.5);
    out[14] = clamp(caps.primaryShotSpeed / 1_000, 0, 1.5);
    out[15] = clamp(turnRate / 4, 0, 1.5);
    out[16] = clamp(p.botState.tier / (isV12 ? 8 : 7), 0, 1);
    out[17] = clamp(Math.log2(shipWorth / 25_000) / 6, 0, 1.5);
    out[18] = clamp(Math.log2(p.botState.gatheredCredits / 25_000 + 1) / 6, 0, 1.5);
    out[19] = p.cargoCap > 0 ? clamp(p.carriedTons / p.cargoCap, 0, 1) : 0;
    out[20] = clamp(Math.log2(p.estimatedCargoCredits / 25_000 + 1) / 6, 0, 1.5);
    out[21] = Number.isFinite(p.nextHullCost) && p.botState.gatheredCredits >= p.nextHullCost ? 1 : 0;
    out[22] = Number.isFinite(p.minOutfitCost) && p.botState.gatheredCredits >= p.minOutfitCost ? 1 : 0;
    out[23] = Number.isFinite(p.nextHullCost) && p.nextHullCost > 0
        ? clamp(p.botState.gatheredCredits / p.nextHullCost, 0, 2) - 1
        : 1;

    // 2. Solar Corona & Perimeter (24..27)
    const sx = -posX;
    const sy = -posY;
    const distStar = Math.sqrt(sx * sx + sy * sy);
    const invStar = distStar > 1 ? 1 / distStar : 0;
    out[24] = (sx * cosT + sy * sinT) * invStar;
    out[25] = (sx * sinT - sy * cosT) * invStar;
    out[26] = clamp((920 - distStar) / (920 - MEGA_STAR_CORONA_RADIUS), 0, 1.5);
    out[27] = clamp((distStar - (MEGA_SAFE_RADIUS - 1_200)) / 1_200, 0, 1.5);

    // 3. Best Market Planet, Nearest Safe Planet, Nearest Harvestable Planet (28..40)
    let bestMkt: ConquestSystemPlanet | undefined;
    let bestMktScore = -1e9;
    let bestMktMult = 1;
    let bestSafe: ConquestSystemPlanet | undefined;
    let bestSafeScore = -1e9;
    let bestHarv: ConquestSystemPlanet | undefined;
    let bestHarvDist = Infinity;
    let bestHarvScore = -Infinity;
    let bestHarvVeinHealth = 1.0;
    let bestHubShipyard: ConquestSystemPlanet | undefined;
    let bestHubShipyardDist = Infinity;
    let nearestInhabitedDist = Infinity;

    const topCommodity = p.botState.carriedCargo && p.botState.carriedCargo.length > 0
        ? p.botState.carriedCargo[0]!.commodity
        : 'Platinum';

    const selfProt = p.botEntity.components.get(ArenaProtectionComponent);
    const hasPortAggro = Boolean(selfProt?.portAggroSec && selfProt.portAggroSec > 0);
    const hasPortWarn = Boolean(selfProt?.portWarnSec && selfProt.portWarnSec > 0);
    const invSelfRat = 1 / Math.max(1, p.selfProfile.combatRating);
    const sysLen = p.systemPlanets.length;
    const hasSingleCargoOrEmpty = !p.botState.carriedCargo || p.botState.carriedCargo.length <= 1;

    const tf = p.tickFlat;
    for (let i = 0; i < sysLen; i++) {
        const pl = p.systemPlanets[i]!;
        const dx = fastDelta(posX, pl.position.x);
        const dy = fastDelta(posY, pl.position.y);
        const d = Math.sqrt(dx * dx + dy * dy);
        const danger = p.planetDangerMap?.get(pl.id) ?? 0;
        const dangerRatio = danger * invSelfRat;
        if (i < 64) {
            SCRATCH_SYS_PL_DX[i] = dx;
            SCRATCH_SYS_PL_DY[i] = dy;
            SCRATCH_SYS_PL_D[i] = d;
            SCRATCH_SYS_PL_DANGER[i] = dangerRatio;
        }
        if (pl.canLand && pl.inhabited) {
            if (d < nearestInhabitedDist) nearestInhabitedDist = d;
            const plHostile = hasPortAggro && isPlanetHostileToStatus(selfProt, pl.id);
            const hostilePen = plHostile ? 12_000 : 0;
            const mult = p.marketMultiplierForPlanet ? p.marketMultiplierForPlanet(pl.id, topCommodity) : 1;
            const hub = getMegaHubSpec(pl.id);
            if (i < 64) {
                SCRATCH_SYS_PL_MULT[i] = mult;
                SCRATCH_SYS_PL_HUB[i] = hub;
            }
            const localOversupplyPen = (p.carriedTons > 0 && mult < 0.35) ? 5_000 : 0;
            const mktScore = mult * 4_500 - d * 0.40 - dangerRatio * 750 - localOversupplyPen - hostilePen;
            if (mktScore > bestMktScore) {
                bestMktScore = mktScore;
                bestMkt = pl;
                bestMktMult = mult;
            }
            // Healthy loaded haulers also avoid -90% local oversupply hubs on bestSafe; wounded ships always pick closest shelter!
            const safeOversupplyPen = (p.carriedTons > 0 && out[5]! > 0.65 && mult < 0.35) ? 5_000 : 0;
            const safeScore = -d - dangerRatio * 1_400 - safeOversupplyPen - hostilePen;
            if (safeScore > bestSafeScore) {
                bestSafeScore = safeScore;
                bestSafe = pl;
            }
            if ((!hub || (hub.isMajorHub && hub.hasShipyard)) && !plHostile && d < bestHubShipyardDist) {
                bestHubShipyardDist = d;
                bestHubShipyard = pl;
            }
        } else if (!pl.isStation && !pl.inhabited) {
            let vh: number;
            if (tf && i < tf.plVeinLen) {
                vh = tf.plVeinHealth[i]!;
            } else {
                const veinStatus = p.veinReserves?.getVeinStatus(pl.id, p.nowMs);
                vh = !veinStatus ? 1.0
                    : veinStatus.veinState === 'rich' ? 1.0
                    : veinStatus.veinState === 'strained' ? 0.4
                    : 0.0;
            }
            if (i < 64) {
                SCRATCH_SYS_PL_VH[i] = vh;
                SCRATCH_SYS_PL_HUB[i] = undefined;
            }
            if (isV12) {
                const valNorm = clamp(cachedHarvestBasePrice(pl) / 6_600, 0.2, 2.0);
                const hScore = ((0.25 + 0.75 * vh) * valNorm) / (d + 500) - dangerRatio * 0.0005;
                if (hScore > bestHarvScore) {
                    bestHarvScore = hScore;
                    bestHarv = pl;
                    bestHarvDist = d;
                    bestHarvVeinHealth = vh;
                }
            } else if (d < bestHarvDist) {
                bestHarvDist = d;
                bestHarv = pl;
                bestHarvVeinHealth = vh;
            }
        }
    }

    if (bestMkt) {
        const dx = wrappedDelta(posX, bestMkt.position.x);
        const dy = wrappedDelta(posY, bestMkt.position.y);
        const d = Math.sqrt(dx * dx + dy * dy);
        const invD = d > 1 ? 1 / d : 0;
        const landR = bestMkt.radius + 75;
        const bestMktHostile = isPlanetHostileToStatus(selfProt, bestMkt.id);
        const bestMktWarned = isPlanetWarningStatus(selfProt, bestMkt.id);
        const danger = (p.planetDangerMap?.get(bestMkt.id) ?? 0) * invSelfRat;
        const egoDx = dx * cosT + dy * sinT;
        const egoDy = dx * sinT - dy * cosT;
        out[28] = clamp(egoDx / 2_500, -1.5, 1.5);
        out[29] = clamp(egoDy / 2_500, -1.5, 1.5);
        out[30] = clamp(d / 4_000, 0, 1.5);
        out[31] = (d <= landR && !bestMktHostile) ? 1 : 0;
        out[32] = clamp(bestMktMult - 1, -0.5, 0.8);
        out[33] = bestMktHostile ? 1.5 : bestMktWarned ? Math.max(0.85, clamp(danger, 0, 2) * 0.5) : clamp(danger, 0, 2) * 0.5;
        out[34] = bestMkt.isStation ? 1 : 0;
        // v3 explicit unit bearing + velocity alignment toward best market port (54..56)
        out[54] = egoDx * invD;
        out[55] = egoDy * invD;
        out[56] = clamp(((svx * dx + svy * dy) * invD) / maxVel, -1.5, 1.5);
    }
    if (bestSafe) {
        const dx = wrappedDelta(posX, bestSafe.position.x);
        const dy = wrappedDelta(posY, bestSafe.position.y);
        const d = Math.sqrt(dx * dx + dy * dy);
        const invD = d > 1 ? 1 / d : 0;
        const landR = bestSafe.radius + 75;
        const bestSafeHostile = isPlanetHostileToStatus(selfProt, bestSafe.id);
        const bestSafeWarned = isPlanetWarningStatus(selfProt, bestSafe.id);
        const danger = (p.planetDangerMap?.get(bestSafe.id) ?? 0) * invSelfRat;
        const egoDx = dx * cosT + dy * sinT;
        const egoDy = dx * sinT - dy * cosT;
        out[35] = clamp(egoDx / 2_500, -1.5, 1.5);
        out[36] = clamp(egoDy / 2_500, -1.5, 1.5);
        out[37] = clamp(d / 4_000, 0, 1.5);
        out[38] = (d <= landR && !bestSafeHostile) ? 1 : 0;
        out[39] = bestSafeHostile ? 1.5 : bestSafeWarned ? Math.max(0.85, clamp(danger, 0, 2) * 0.5) : clamp(danger, 0, 2) * 0.5;
        // v3 explicit unit bearing toward safest port (57..58)
        out[57] = egoDx * invD;
        out[58] = egoDy * invD;
    }
    out[40] = Number.isFinite(bestHarvDist) ? clamp(bestHarvDist / 4_000, 0, 1.5) : 1.5;

    // 4. Match, Docking Cooldown & Net Worth Context (41..44)
    const onDockCooldown = p.brain.landingRetryAfter !== undefined && p.nowMs < p.brain.landingRetryAfter;
    out[41] = onDockCooldown ? 1 : 0;
    out[42] = (p.carriedTons > 0 && p.estimatedCargoCredits > 0) ? 1 : 0;
    out[43] = clamp(Math.log2(totalWorth / 25_000 + 1) / 6, 0, 1.5);
    out[44] = clamp(p.ffaRankNorm, 0, 1);

    // 5. Top-4 Hostile Ships (respects enemy cloaking beyond 280u!) + full-roster safeOrbit hazard check
    let sCnt = 0;
    let anyShipWithin950 = false;
    let anySafeOrbitShipInWeaponRange = false;
    const shotSpeed = Math.max(450, caps.primaryShotSpeed || 850);
    const primRangeCore = Math.max(250, caps.primaryRange);
    const safeFireCheckRange = Math.max(
        Math.min(1_600, primRangeCore * 1.15),
        hasFighterBay > 0.5 ? 1_450 : 0,
        secondaryReady > 0.5 ? 1_350 : 0,
    );
    const safeFireCheckRangeSq = safeFireCheckRange * safeFireCheckRange;
    for (let i = 0; i < p.hostileShips.length; i++) {
        const hs = p.hostileShips[i]!;
        if (hs.uuid === p.botUuid) continue;
        const dx = fastDelta(posX, hs.x);
        const dy = fastDelta(posY, hs.y);
        const dSq = dx * dx + dy * dy;
        if (dSq > 2_400 * 2_400) continue;
        if (dSq > 280 * 280) {
            if (hs.cloakAlpha !== undefined) {
                if (hs.cloakAlpha < 0.35) continue;
            } else {
                const cloak = p.entities.get(hs.uuid)?.components.get(CloakStateComponent);
                if (cloak?.cloaked && cloak.alpha < 0.35) continue;
            }
        }
        if (hs.safeOrbit && dSq <= safeFireCheckRangeSq) {
            const dSafe = Math.sqrt(dSq);
            const egoDySafe = dx * sinT - dy * cosT;
            if (caps.hasTurret > 0.5 || hasFighterBay > 0.5 || egoDySafe > 0.45 * dSafe) {
                anySafeOrbitShipInWeaponRange = true;
            }
        }
        if (dSq <= 950 * 950) anyShipWithin950 = true;
        // Prioritize closer ships (slight boost for dangerous/weak targets nearby)
        const key = dSq;
        if (sCnt < UNIFIED_MAX_SHIPS || key < SCRATCH_U_SP_SCORE[UNIFIED_MAX_SHIPS - 1]!) {
            let pos = sCnt < UNIFIED_MAX_SHIPS ? sCnt : UNIFIED_MAX_SHIPS - 1;
            if (sCnt < UNIFIED_MAX_SHIPS) sCnt++;
            while (pos > 0 && key < SCRATCH_U_SP_SCORE[pos - 1]!) {
                SCRATCH_U_SP_SCORE[pos] = SCRATCH_U_SP_SCORE[pos - 1]!;
                SCRATCH_U_SP_IDX[pos] = SCRATCH_U_SP_IDX[pos - 1]!;
                pos--;
            }
            SCRATCH_U_SP_SCORE[pos] = key;
            SCRATCH_U_SP_IDX[pos] = i;
        }
    }
    out[shipCntOff] = sCnt;
    let nearestHostileUuid: string | undefined;
    let maxNearbyThreatRating = 0;
    let leadPicked = false;
    let leadMatchedCurrent = false;
    for (let k = 0; k < sCnt; k++) {
        const hs = p.hostileShips[SCRATCH_U_SP_IDX[k]!]!;
        SCRATCH_U_SHIP_UUIDS[k] = hs.uuid;
        const dx = wrappedDelta(posX, hs.x);
        const dy = wrappedDelta(posY, hs.y);
        const dvx = hs.vx - svx;
        const dvy = hs.vy - svy;
        const dist = Math.sqrt(dx * dx + dy * dy);
        const isDisabled = hs.isDisabled ? 1 : 0;
        const isInvuln = (
            Boolean(hs.safeOrbit)
            || (Boolean(hs.spawnProtected) && p.selfProfile.tier >= 2)
        ) ? 1 : 0;
        SCRATCH_U_SHIP_INVULN[k] = isInvuln;
        const egoDx = dx * cosT + dy * sinT;
        const egoDy = dx * sinT - dy * cosT;
        // Purely environmental: dot(enemyForward, unitVecFromEnemyToMe) in [-1, 1] (+1 = enemy nose pointed right at us).
        // Avoids causal-confusion latch from feeding our own previous target-lock action back into obs!
        const enemyAimingAtMe = dist > 1
            ? clamp((dy * Math.cos(hs.rotationRad) - dx * Math.sin(hs.rotationRad)) / dist, -1, 1)
            : 0;
        if (!nearestHostileUuid && isInvuln === 0) nearestHostileUuid = hs.uuid;
        if (dist <= 1_400 && isInvuln === 0 && hs.combatRating > maxNearbyThreatRating) {
            maxNearbyThreatRating = hs.combatRating;
        }
        const relAng = hs.rotationRad - theta;
        const relRating = clamp(Math.log2(Math.max(1, p.selfProfile.combatRating) / Math.max(1, hs.combatRating)) * 0.5, -1, 1);
        const b = shipDataOff + k * shipDim;
        out[b] = clamp(egoDx / 1_400, -1.5, 1.5);
        out[b + 1] = clamp(egoDy / 1_400, -1.5, 1.5);
        out[b + 2] = clamp((dvx * cosT + dvy * sinT) / 500, -1.5, 1.5);
        out[b + 3] = clamp((dvx * sinT - dvy * cosT) / 500, -1.5, 1.5);
        out[b + 4] = clamp(dist / 1_400, 0, 1.5);
        out[b + 5] = Math.sin(relAng);
        out[b + 6] = Math.cos(relAng);
        out[b + 7] = clamp(hs.hpRatio, 0, 1);
        out[b + 8] = relRating;
        if (isV4) {
            out[b + 9] = isDisabled;
            out[b + 10] = isInvuln;
            out[b + 11] = enemyAimingAtMe;
        }
        const matchesCurrentTarget = Boolean(
            p.useTargetUuidLead && p.currentTargetUuid && hs.uuid === p.currentTargetUuid && isInvuln === 0,
        );
        if (matchesCurrentTarget || (!leadMatchedCurrent && ((isV4 && !leadPicked && isInvuln === 0) || (!isV4 && k === 0)))) {
            leadPicked = true;
            if (matchesCurrentTarget) leadMatchedCurrent = true;
            const tLead = Math.min(1.6, dist / shotSpeed);
            const ldx = dx + dvx * tLead;
            const ldy = dy + dvy * tLead;
            const lDist = Math.sqrt(ldx * ldx + ldy * ldy);
            const invL = lDist > 1 ? 1 / lDist : 0;
            out[45] = (ldx * cosT + ldy * sinT) * invL;
            out[46] = (ldx * sinT - ldy * cosT) * invL;
            out[47] = dist <= primRangeCore * 1.05 ? 1 : 0;
        }
    }
    if (isV12) {
        // v12 Sol-Hub & Capability Core features (60..67):
        // out[60] is razor-sharp 3-state orbital sentry no-fire hazard:
        // active hostile aggro, yellow warning, inside/entering any inhabited 220u sentry perimeter
        // (even with 0 ships around!), or any safeOrbit ship inside weapon/bay/secondary range.
        out[60] = (
            hasPortAggro
            || hasPortWarn
            || Boolean(selfProt?.safeOrbit)
            || nearestInhabitedDist <= ARENA_PORT_DEFENSE_ORBIT_RADIUS + 30
            || anySafeOrbitShipInWeaponRange
        ) ? 1 : 0;
        out[61] = p.botEntity.components.get(CloakDeviceComponent)?.canCloak ? 1 : 0;
        out[62] = p.botEntity.components.get(CloakStateComponent)?.cloaked ? 1 : 0;
        out[63] = (p.botState.ownedOutfits?.['nova:188'] ?? 0) > 0 ? 1 : 0;
        out[64] = hasFighterBay;
        if (bestHarv) {
            const hdx = wrappedDelta(posX, bestHarv.position.x);
            const hdy = wrappedDelta(posY, bestHarv.position.y);
            const hd = Math.sqrt(hdx * hdx + hdy * hdy);
            const invH = hd > 1 ? 1 / hd : 0;
            const harvMaxR = planetaryHarvestMaxRange(bestHarv.radius);
            out[65] = (hd <= harvMaxR && p.carriedTons < p.cargoCap && bestHarvVeinHealth > 0.05) ? 1 : 0;
            out[66] = (hdx * cosT + hdy * sinT) * invH;
            out[67] = (hdx * sinT - hdy * cosT) * invH;
        }
        void bestHubShipyard;
        void bestHubShipyardDist;
    }
    out[59] = maxNearbyThreatRating > 0
        ? clamp(Math.log2(maxNearbyThreatRating / Math.max(1, p.selfProfile.combatRating)) * 0.5, -1, 1)
        : -1;

    // 6. Top-6 Incoming Hostile Projectiles (82..118)
    let pCnt = 0;
    if (tf) {
        const pLen = tf.projLen;
        const pxA = tf.projX, pyA = tf.projY, pvxA = tf.projVx, pvyA = tf.projVy;
        const pSrcA = tf.projSource, pOwnA = tf.projOwner;
        for (let i = 0; i < pLen; i++) {
            if (pSrcA[i] === p.botUuid || pOwnA[i] === p.botUuid) continue;
            const dx = fastDelta(posX, pxA[i]!);
            const dy = fastDelta(posY, pyA[i]!);
            const dSq = dx * dx + dy * dy;
            if (dSq > 850 * 850) continue;
            const rvx = pvxA[i]! - svx;
            const rvy = pvyA[i]! - svy;
            const rvSq = rvx * rvx + rvy * rvy;
            const dot = dx * rvx + dy * rvy;
            if (dot >= 0) continue;
            const tca = rvSq > 1 ? Math.min(2.0, -dot / rvSq) : 2.0;
            const missX = dx + rvx * tca;
            const missY = dy + rvy * tca;
            const missDistSq = missX * missX + missY * missY;
            if (missDistSq > 260 * 260) continue;
            const missDist = Math.sqrt(missDistSq);
            const urg = clamp(1 - tca / 1.6, 0, 1);
            const key = tca + missDist * 0.004;
            if (pCnt < UNIFIED_MAX_PROJS || key < SCRATCH_U_PR_KEY[UNIFIED_MAX_PROJS - 1]!) {
                let pos = pCnt < UNIFIED_MAX_PROJS ? pCnt : UNIFIED_MAX_PROJS - 1;
                if (pCnt < UNIFIED_MAX_PROJS) pCnt++;
                while (pos > 0 && key < SCRATCH_U_PR_KEY[pos - 1]!) {
                    SCRATCH_U_PR_KEY[pos] = SCRATCH_U_PR_KEY[pos - 1]!;
                    SCRATCH_U_PR_X[pos] = SCRATCH_U_PR_X[pos - 1]!;
                    SCRATCH_U_PR_Y[pos] = SCRATCH_U_PR_Y[pos - 1]!;
                    SCRATCH_U_PR_VX[pos] = SCRATCH_U_PR_VX[pos - 1]!;
                    SCRATCH_U_PR_VY[pos] = SCRATCH_U_PR_VY[pos - 1]!;
                    SCRATCH_U_PR_URG[pos] = SCRATCH_U_PR_URG[pos - 1]!;
                    SCRATCH_U_PR_PERP[pos] = SCRATCH_U_PR_PERP[pos - 1]!;
                    pos--;
                }
                const cross = dx * rvy - dy * rvx;
                const signedMiss = (cross >= 0 ? 1 : -1) * missDist;
                SCRATCH_U_PR_KEY[pos] = key;
                SCRATCH_U_PR_X[pos] = clamp((dx * cosT + dy * sinT) / 700, -1.5, 1.5);
                SCRATCH_U_PR_Y[pos] = clamp((dx * sinT - dy * cosT) / 700, -1.5, 1.5);
                SCRATCH_U_PR_VX[pos] = clamp((rvx * cosT + rvy * sinT) / 900, -1.5, 1.5);
                SCRATCH_U_PR_VY[pos] = clamp((rvx * sinT - rvy * cosT) / 900, -1.5, 1.5);
                SCRATCH_U_PR_URG[pos] = urg;
                SCRATCH_U_PR_PERP[pos] = clamp(signedMiss / 120, -1.5, 1.5);
            }
        }
    } else {
        for (let i = 0; i < p.projectiles.length; i++) {
            const [, pMov, , pSource, pOwner] = p.projectiles[i]!;
            if (pSource === p.botUuid || pOwner?.owner === p.botUuid) continue;
            const dx = fastDelta(posX, pMov.position.x);
            const dy = fastDelta(posY, pMov.position.y);
            const dSq = dx * dx + dy * dy;
            if (dSq > 850 * 850) continue;
            const rvx = pMov.velocity.x - svx;
            const rvy = pMov.velocity.y - svy;
            const rvSq = rvx * rvx + rvy * rvy;
            const dot = dx * rvx + dy * rvy;
            if (dot >= 0) continue; // moving away
            const tca = rvSq > 1 ? Math.min(2.0, -dot / rvSq) : 2.0;
            const missX = dx + rvx * tca;
            const missY = dy + rvy * tca;
            const missDist = Math.sqrt(missX * missX + missY * missY);
            if (missDist > 260) continue;
            const urg = clamp(1 - tca / 1.6, 0, 1);
            const key = tca + missDist * 0.004;
            if (pCnt < UNIFIED_MAX_PROJS || key < SCRATCH_U_PR_KEY[UNIFIED_MAX_PROJS - 1]!) {
                let pos = pCnt < UNIFIED_MAX_PROJS ? pCnt : UNIFIED_MAX_PROJS - 1;
                if (pCnt < UNIFIED_MAX_PROJS) pCnt++;
                while (pos > 0 && key < SCRATCH_U_PR_KEY[pos - 1]!) {
                    SCRATCH_U_PR_KEY[pos] = SCRATCH_U_PR_KEY[pos - 1]!;
                    SCRATCH_U_PR_X[pos] = SCRATCH_U_PR_X[pos - 1]!;
                    SCRATCH_U_PR_Y[pos] = SCRATCH_U_PR_Y[pos - 1]!;
                    SCRATCH_U_PR_VX[pos] = SCRATCH_U_PR_VX[pos - 1]!;
                    SCRATCH_U_PR_VY[pos] = SCRATCH_U_PR_VY[pos - 1]!;
                    SCRATCH_U_PR_URG[pos] = SCRATCH_U_PR_URG[pos - 1]!;
                    SCRATCH_U_PR_PERP[pos] = SCRATCH_U_PR_PERP[pos - 1]!;
                    pos--;
                }
                const cross = dx * rvy - dy * rvx;
                const signedMiss = (cross >= 0 ? 1 : -1) * missDist;
                SCRATCH_U_PR_KEY[pos] = key;
                SCRATCH_U_PR_X[pos] = clamp((dx * cosT + dy * sinT) / 700, -1.5, 1.5);
                SCRATCH_U_PR_Y[pos] = clamp((dx * sinT - dy * cosT) / 700, -1.5, 1.5);
                SCRATCH_U_PR_VX[pos] = clamp((rvx * cosT + rvy * sinT) / 900, -1.5, 1.5);
                SCRATCH_U_PR_VY[pos] = clamp((rvx * sinT - rvy * cosT) / 900, -1.5, 1.5);
                SCRATCH_U_PR_URG[pos] = urg;
                SCRATCH_U_PR_PERP[pos] = clamp(signedMiss / 120, -1.5, 1.5);
            }
        }
    }
    out[projCntOff] = pCnt;
    for (let k = 0; k < pCnt; k++) {
        const b = projDataOff + k * UNIFIED_PROJ_DIM;
        out[b] = SCRATCH_U_PR_X[k]!;
        out[b + 1] = SCRATCH_U_PR_Y[k]!;
        out[b + 2] = SCRATCH_U_PR_VX[k]!;
        out[b + 3] = SCRATCH_U_PR_VY[k]!;
        out[b + 4] = SCRATCH_U_PR_URG[k]!;
        out[b + 5] = SCRATCH_U_PR_PERP[k]!;
    }

    // 7. Top-6 Asteroids & Comets (119..167)
    let aCnt = 0;
    const primRange = Math.max(250, caps.primaryRange);
    if (tf) {
        const aLen = tf.astLen;
        const axA = tf.astX, ayA = tf.astY, afA = tf.astFlags;
        for (let i = 0; i < aLen; i++) {
            const dx = fastDelta(posX, axA[i]!);
            const dy = fastDelta(posY, ayA[i]!);
            const dSq = dx * dx + dy * dy;
            if (dSq > 1_800 * 1_800) continue;
            const fl = afA[i]!;
            const prioSq = (fl & 1) !== 0 ? dSq * 0.20 : (fl & 2) !== 0 ? dSq * 0.50 : dSq;
            if (aCnt < UNIFIED_MAX_ASTS || prioSq < SCRATCH_U_AS_KEY[UNIFIED_MAX_ASTS - 1]!) {
                let pos = aCnt < UNIFIED_MAX_ASTS ? aCnt : UNIFIED_MAX_ASTS - 1;
                if (aCnt < UNIFIED_MAX_ASTS) aCnt++;
                while (pos > 0 && prioSq < SCRATCH_U_AS_KEY[pos - 1]!) {
                    SCRATCH_U_AS_KEY[pos] = SCRATCH_U_AS_KEY[pos - 1]!;
                    SCRATCH_U_AS_IDX[pos] = SCRATCH_U_AS_IDX[pos - 1]!;
                    pos--;
                }
                SCRATCH_U_AS_KEY[pos] = prioSq;
                SCRATCH_U_AS_IDX[pos] = i;
            }
        }
    } else {
        for (let i = 0; i < p.asteroids.length; i++) {
            const [, aMov, aAst] = p.asteroids[i]!;
            const dx = fastDelta(posX, aMov.position.x);
            const dy = fastDelta(posY, aMov.position.y);
            const dSq = dx * dx + dy * dy;
            if (dSq > 1_800 * 1_800) continue;
            const prioSq = aAst.isComet ? dSq * 0.20 : aAst.isSwarm ? dSq * 0.50 : dSq;
            if (aCnt < UNIFIED_MAX_ASTS || prioSq < SCRATCH_U_AS_KEY[UNIFIED_MAX_ASTS - 1]!) {
                let pos = aCnt < UNIFIED_MAX_ASTS ? aCnt : UNIFIED_MAX_ASTS - 1;
                if (aCnt < UNIFIED_MAX_ASTS) aCnt++;
                while (pos > 0 && prioSq < SCRATCH_U_AS_KEY[pos - 1]!) {
                    SCRATCH_U_AS_KEY[pos] = SCRATCH_U_AS_KEY[pos - 1]!;
                    SCRATCH_U_AS_IDX[pos] = SCRATCH_U_AS_IDX[pos - 1]!;
                    pos--;
                }
                SCRATCH_U_AS_KEY[pos] = prioSq;
                SCRATCH_U_AS_IDX[pos] = i;
            }
        }
    }
    out[astCntOff] = aCnt;
    let nearestAstUuid: string | undefined;
    out[50] = 1.5;
    for (let k = 0; k < aCnt; k++) {
        const idx = SCRATCH_U_AS_IDX[k]!;
        let dx: number, dy: number, dvx: number, dvy: number, hp: number, isComet: number, isSwarm: number;
        if (tf) {
            if (k === 0) nearestAstUuid = tf.astUuid[idx];
            dx = fastDelta(posX, tf.astX[idx]!);
            dy = fastDelta(posY, tf.astY[idx]!);
            dvx = tf.astVx[idx]! - svx;
            dvy = tf.astVy[idx]! - svy;
            hp = tf.astHp[idx]!;
            const fl = tf.astFlags[idx]!;
            isComet = (fl & 1) !== 0 ? 1 : 0;
            isSwarm = (fl & 2) !== 0 ? 1 : 0;
        } else {
            const [aUuid, aMov, aAst] = p.asteroids[idx]!;
            if (k === 0) nearestAstUuid = aUuid;
            dx = fastDelta(posX, aMov.position.x);
            dy = fastDelta(posY, aMov.position.y);
            dvx = aMov.velocity.x - svx;
            dvy = aMov.velocity.y - svy;
            const aArm = p.entities.get(aUuid)?.components.get(ArmorComponent);
            hp = aArm && aArm.max > 0 ? clamp(aArm.current / aArm.max, 0, 1) : 1;
            isComet = aAst.isComet ? 1 : 0;
            isSwarm = aAst.isSwarm ? 1 : 0;
        }
        const dist = Math.sqrt(dx * dx + dy * dy);
        const b = astDataOff + k * UNIFIED_AST_DIM;
        out[b] = clamp((dx * cosT + dy * sinT) / 900, -1.5, 1.5);
        out[b + 1] = clamp((dx * sinT - dy * cosT) / 900, -1.5, 1.5);
        out[b + 2] = clamp((dvx * cosT + dvy * sinT) / 250, -1.5, 1.5);
        out[b + 3] = clamp((dvx * sinT - dvy * cosT) / 250, -1.5, 1.5);
        out[b + 4] = hp;
        out[b + 5] = dist <= primRange * 0.95 ? 1 : 0;
        out[b + 6] = isComet;
        out[b + 7] = isSwarm;
        if (k === 0) {
            // v3 explicit ballistic lead unit bearing for nearest/priority asteroid (48..50)
            const tLead = Math.min(1.4, dist / shotSpeed);
            const ldx = dx + dvx * tLead;
            const ldy = dy + dvy * tLead;
            const lDist = Math.sqrt(ldx * ldx + ldy * ldy);
            const invL = lDist > 1 ? 1 / lDist : 0;
            out[48] = (ldx * cosT + ldy * sinT) * invL;
            out[49] = (ldx * sinT - ldy * cosT) * invL;
            out[50] = clamp(dist / 1_200, 0, 1.5);
        }
    }

    // 8. Top-6 Floating Ore (168..204)
    let oCnt = 0;
    if (tf) {
        const oLen = tf.oreLen;
        const oxA = tf.oreX, oyA = tf.oreY, ovA = tf.oreValW, orA = tf.oreReady;
        for (let i = 0; i < oLen; i++) {
            const dx = fastDelta(posX, oxA[i]!);
            const dy = fastDelta(posY, oyA[i]!);
            const dSq = dx * dx + dy * dy;
            if (dSq > 1_200 * 1_200) continue;
            const ready = orA[i]! !== 0;
            const valW = ovA[i]!;
            const d = Math.sqrt(dSq);
            const sc = (valW * (ready ? 1 : 0.45)) / (d + 90);
            if (oCnt < UNIFIED_MAX_ORES || sc > SCRATCH_U_OR_KEY[UNIFIED_MAX_ORES - 1]!) {
                let pos = oCnt < UNIFIED_MAX_ORES ? oCnt : UNIFIED_MAX_ORES - 1;
                if (oCnt < UNIFIED_MAX_ORES) oCnt++;
                while (pos > 0 && sc > SCRATCH_U_OR_KEY[pos - 1]!) {
                    SCRATCH_U_OR_KEY[pos] = SCRATCH_U_OR_KEY[pos - 1]!;
                    SCRATCH_U_OR_IDX[pos] = SCRATCH_U_OR_IDX[pos - 1]!;
                    SCRATCH_U_OR_VAL[pos] = SCRATCH_U_OR_VAL[pos - 1]!;
                    SCRATCH_U_OR_DIST[pos] = SCRATCH_U_OR_DIST[pos - 1]!;
                    pos--;
                }
                SCRATCH_U_OR_KEY[pos] = sc;
                SCRATCH_U_OR_IDX[pos] = i;
                SCRATCH_U_OR_VAL[pos] = (valW / 10) * (ready ? 1 : -0.5);
                SCRATCH_U_OR_DIST[pos] = clamp(d / 1_200, 0, 1);
            }
        }
    } else {
        for (let i = 0; i < p.ores.length; i++) {
            const [oUuid, ore, oMov] = p.ores[i]!;
            if (!p.entities.has(oUuid) || Math.floor(ore.tons) < 1) continue;
            const dx = fastDelta(posX, oMov.position.x);
            const dy = fastDelta(posY, oMov.position.y);
            const dSq = dx * dx + dy * dy;
            if (dSq > 1_200 * 1_200) continue;
            const ready = ore.spawnedAt === undefined || (p.nowMs - ore.spawnedAt) >= CONQUEST_ORE_SCATTER_DELAY_MS;
            const price = conquestCargoUnitPrice(ore.commodity);
            const valW = price >= 8_000 ? 10 : price >= 4_000 ? 5 : price >= 1_800 ? 2 : 1;
            const d = Math.sqrt(dSq);
            const sc = (valW * (ready ? 1 : 0.45)) / (d + 90);
            if (oCnt < UNIFIED_MAX_ORES || sc > SCRATCH_U_OR_KEY[UNIFIED_MAX_ORES - 1]!) {
                let pos = oCnt < UNIFIED_MAX_ORES ? oCnt : UNIFIED_MAX_ORES - 1;
                if (oCnt < UNIFIED_MAX_ORES) oCnt++;
                while (pos > 0 && sc > SCRATCH_U_OR_KEY[pos - 1]!) {
                    SCRATCH_U_OR_KEY[pos] = SCRATCH_U_OR_KEY[pos - 1]!;
                    SCRATCH_U_OR_IDX[pos] = SCRATCH_U_OR_IDX[pos - 1]!;
                    SCRATCH_U_OR_VAL[pos] = SCRATCH_U_OR_VAL[pos - 1]!;
                    SCRATCH_U_OR_DIST[pos] = SCRATCH_U_OR_DIST[pos - 1]!;
                    pos--;
                }
                SCRATCH_U_OR_KEY[pos] = sc;
                SCRATCH_U_OR_IDX[pos] = i;
                SCRATCH_U_OR_VAL[pos] = (valW / 10) * (ready ? 1 : -0.5);
                SCRATCH_U_OR_DIST[pos] = clamp(d / 1_200, 0, 1);
            }
        }
    }
    out[oreCntOff] = oCnt;
    out[53] = 1.5;
    for (let k = 0; k < oCnt; k++) {
        const idx = SCRATCH_U_OR_IDX[k]!;
        let dx: number, dy: number, dvx: number, dvy: number;
        if (tf) {
            dx = fastDelta(posX, tf.oreX[idx]!);
            dy = fastDelta(posY, tf.oreY[idx]!);
            dvx = tf.oreVx[idx]! - svx;
            dvy = tf.oreVy[idx]! - svy;
        } else {
            const [, , oMov] = p.ores[idx]!;
            dx = fastDelta(posX, oMov.position.x);
            dy = fastDelta(posY, oMov.position.y);
            dvx = oMov.velocity.x - svx;
            dvy = oMov.velocity.y - svy;
        }
        const b = oreDataOff + k * UNIFIED_ORE_DIM;
        out[b] = clamp((dx * cosT + dy * sinT) / 650, -1.5, 1.5);
        out[b + 1] = clamp((dx * sinT - dy * cosT) / 650, -1.5, 1.5);
        out[b + 2] = clamp((dvx * cosT + dvy * sinT) / 250, -1.5, 1.5);
        out[b + 3] = clamp((dvx * sinT - dvy * cosT) / 250, -1.5, 1.5);
        out[b + 4] = SCRATCH_U_OR_VAL[k]!;
        out[b + 5] = SCRATCH_U_OR_DIST[k]!;
        if (k === 0) {
            // v3 explicit unit bearing to best floating ore (51..53)
            const od = Math.sqrt(dx * dx + dy * dy);
            const invO = od > 1 ? 1 / od : 0;
            out[51] = (dx * cosT + dy * sinT) * invO;
            out[52] = (dx * sinT - dy * cosT) * invO;
            out[53] = clamp(od / 1_200, 0, 1.5);
        }
    }

    if (!isV4) {
        return {
            obs: out,
            bestMarketPlanet: bestMkt,
            bestSafePlanet: bestSafe,
            nearestHarvestPlanet: bestHarv,
            nearestHostileUuid,
            nearestAstUuid,
            shipUuids: SCRATCH_U_SHIP_UUIDS,
            shipInvuln: SCRATCH_U_SHIP_INVULN,
            shipCount: sCnt,
        };
    }

    // 9. Planet & Faction Hub Attention Set (v13: 10x16 w/ real ammo-refill & armed-upgrade signals; v12: 10x12; v4: 7x9)
    const maxPl = isV13 ? UNIFIED_V13_MAX_PLANETS : (isV12 ? UNIFIED_V12_MAX_PLANETS : UNIFIED_MAX_PLANETS);
    const plDim = isV13 ? UNIFIED_V13_PLANET_DIM : (isV12 ? UNIFIED_V12_PLANET_DIM : UNIFIED_PLANET_DIM);
    let plCnt = 0;
    if (isV12) {
        // First pack ALL inhabited hubs/outposts (up to 7, sorted by distance) so every faction shipyard & market is ALWAYS visible!
        let hubCnt = 0;
        const maxHubs = 7;
        for (let i = 0; i < sysLen; i++) {
            const pl = p.systemPlanets[i]!;
            if (!pl.canLand || !pl.inhabited) continue;
            const dx = i < 64 ? SCRATCH_SYS_PL_DX[i]! : wrappedDelta(posX, pl.position.x);
            const dy = i < 64 ? SCRATCH_SYS_PL_DY[i]! : wrappedDelta(posY, pl.position.y);
            const dSq = dx * dx + dy * dy;
            if (hubCnt < maxHubs || dSq < SCRATCH_U_PL_KEY[maxHubs - 1]!) {
                let pos = hubCnt < maxHubs ? hubCnt : maxHubs - 1;
                if (hubCnt < maxHubs) hubCnt++;
                while (pos > 0 && dSq < SCRATCH_U_PL_KEY[pos - 1]!) {
                    SCRATCH_U_PL_KEY[pos] = SCRATCH_U_PL_KEY[pos - 1]!;
                    SCRATCH_U_PL_IDX[pos] = SCRATCH_U_PL_IDX[pos - 1]!;
                    pos--;
                }
                SCRATCH_U_PL_KEY[pos] = dSq;
                SCRATCH_U_PL_IDX[pos] = i;
            }
        }
        // Remaining slots (3+) hold the best rich non-depleted extraction worlds/moons!
        let extCnt = 0;
        const maxExt = maxPl - hubCnt;
        if (maxExt > 0) {
            for (let i = 0; i < sysLen; i++) {
                const pl = p.systemPlanets[i]!;
                if (pl.isStation || pl.inhabited) continue;
                const d = i < 64 ? SCRATCH_SYS_PL_D[i]! : Math.sqrt(
                    wrappedDelta(posX, pl.position.x) ** 2 + wrappedDelta(posY, pl.position.y) ** 2,
                );
                const vhRaw = i < 64 ? SCRATCH_SYS_PL_VH[i]! : (() => {
                    const vs = p.veinReserves?.getVeinStatus(pl.id, p.nowMs);
                    return !vs ? 1.0 : vs.veinState === 'rich' ? 1.0 : vs.veinState === 'strained' ? 0.4 : 0.0;
                })();
                const vh = vhRaw > 0.05 ? vhRaw : 0.05;
                const score = -((0.25 + 0.75 * vh) * (cachedHarvestBasePrice(pl) / 4_000)) / (d + 450);
                if (extCnt < maxExt || score < SCRATCH_U_PL_KEY[hubCnt + maxExt - 1]!) {
                    let pos = extCnt < maxExt ? extCnt : maxExt - 1;
                    if (extCnt < maxExt) extCnt++;
                    while (pos > 0 && score < SCRATCH_U_PL_KEY[hubCnt + pos - 1]!) {
                        SCRATCH_U_PL_KEY[hubCnt + pos] = SCRATCH_U_PL_KEY[hubCnt + pos - 1]!;
                        SCRATCH_U_PL_IDX[hubCnt + pos] = SCRATCH_U_PL_IDX[hubCnt + pos - 1]!;
                        pos--;
                    }
                    SCRATCH_U_PL_KEY[hubCnt + pos] = score;
                    SCRATCH_U_PL_IDX[hubCnt + pos] = i;
                }
            }
        }
        plCnt = hubCnt + extCnt;
    } else {
        for (let i = 0; i < p.systemPlanets.length; i++) {
            const pl = p.systemPlanets[i]!;
            const dx = wrappedDelta(posX, pl.position.x);
            const dy = wrappedDelta(posY, pl.position.y);
            const dSq = dx * dx + dy * dy;
            if (plCnt < maxPl || dSq < SCRATCH_U_PL_KEY[maxPl - 1]!) {
                let pos = plCnt < maxPl ? plCnt : maxPl - 1;
                if (plCnt < maxPl) plCnt++;
                while (pos > 0 && dSq < SCRATCH_U_PL_KEY[pos - 1]!) {
                    SCRATCH_U_PL_KEY[pos] = SCRATCH_U_PL_KEY[pos - 1]!;
                    SCRATCH_U_PL_IDX[pos] = SCRATCH_U_PL_IDX[pos - 1]!;
                    pos--;
                }
                SCRATCH_U_PL_KEY[pos] = dSq;
                SCRATCH_U_PL_IDX[pos] = i;
            }
        }
    }
    const selfShipCost = p.selfShipData?.cost ?? hullCumulativeCostForTier(p.botState.tier);
    const selfCurTier = p.selfShipData ? estimateHullCombatTier(p.selfShipData.id, 0) : p.botState.tier;
    const portSafeSq = ARENA_PORT_DEFENSE_ORBIT_RADIUS * ARENA_PORT_DEFENSE_ORBIT_RADIUS;

    // v13 exact ammo depletion, bay capacity, net free mass, free mounts & unarmed detection!
    let v13IsUnarmed = false;
    let v13AmmoUrgency = 0;
    let v13BayRatio = 0;
    let v13NetFreeMass = staticCap.v13NetFreeMass;
    let v13FreeMounts = staticCap.v13FreeMounts;
    SCRATCH_V13_DEPLETED_AMMO_IDS.length = 0;
    if (isV13) {
        v13IsUnarmed = p.selfProfile.estimatedDps <= 0 && hasFighterBay < 0.5;
        if (v13IsUnarmed) {
            out[13] = 0;
            out[14] = 0;
        }

        let bayTotalCur = 0;
        let bayTotalCap = 0;
        if (p.weapons) {
            for (const [wid, wState] of p.weapons) {
                if (wState.count <= 0) continue;
                const wd = p.gameData.data.Weapon.getCached?.(wid);
                if (!wd) continue;
                if (wd.type === 'BayWeaponData') {
                    const fid = BAY_WEAPON_FIGHTER_OUTFIT[wid];
                    const curF = fid ? (p.outfits?.get(fid)?.count ?? 4) : 4;
                    const capF = (wid === 'nova:175' || wid === 'nova:207') ? 6 : 12;
                    bayTotalCur += Math.min(capF, curF);
                    bayTotalCap += capF;
                    if (fid && curF < 8 && !SCRATCH_V13_DEPLETED_AMMO_IDS.includes(fid)) {
                        SCRATCH_V13_DEPLETED_AMMO_IDS.push(fid);
                        const urg = clamp((8 - curF) / 8, 0, 1) * 0.6;
                        if (urg > v13AmmoUrgency) v13AmmoUrgency = urg;
                    }
                    continue;
                }
                const aIds = ammoOutfitIds(wd.ammoType);
                if (aIds.length === 0) continue;
                let totalHeld = 0;
                for (let j = 0; j < aIds.length; j++) {
                    totalHeld += p.outfits?.get(aIds[j]!)?.count ?? 0;
                }
                const refCap = (wd.reload || 500) < 200 ? 150 : 25;
                if (totalHeld < refCap * 0.65) {
                    const urg = clamp(1 - totalHeld / (refCap * 0.65), 0, 1);
                    if (urg > v13AmmoUrgency) v13AmmoUrgency = urg;
                    for (let j = 0; j < aIds.length; j++) {
                        const aid = aIds[j]!;
                        if (!SCRATCH_V13_DEPLETED_AMMO_IDS.includes(aid)) {
                            SCRATCH_V13_DEPLETED_AMMO_IDS.push(aid);
                        }
                    }
                }
            }
        }
        v13BayRatio = bayTotalCap > 0 ? clamp(bayTotalCur / bayTotalCap, 0, 1) : 0;
    }

    let bestRefillDist = Infinity;
    let bestRefillUx = 0;
    let bestRefillUy = 0;
    let anyHubAffordableUpgrade = 0;
    const selfShipBareId = p.selfShipData ? bareResourceId(p.selfShipData.id) : '';
    const botDoctrine = resolveMegaBotDoctrine(p.botState.botId);
    const botAllowVellos = isVellosAllowedForDoctrine(botDoctrine);
    const isSelfVellos = selfShipBareId === '173' || selfShipBareId === '174' || selfShipBareId === '175';
    const selfTradeIn = Math.floor(selfShipCost * 0.8);
    const vellosNeedsHigherLicense = Boolean(
        botAllowVellos
        && isSelfVellos
        && selfShipBareId !== '175'
        && (p.botState.ownedOutfits?.['conquest:vellos_javelin_license'] ?? 0) === 0
        && (
            (selfShipBareId === '173'
                && (p.botState.ownedOutfits?.['conquest:vellos_arrow_license'] ?? 0) === 0
                && p.botState.gatheredCredits >= 3_600_000)
            || p.botState.gatheredCredits >= 7_500_000
        ),
    );
    const v13DepletedLen = SCRATCH_V13_DEPLETED_AMMO_IDS.length;
    // Per-bot hub upgrade cache keyed by (shipId, credits, ownedOutfits ref, doctrine) — avoids
    // 22,400 redundant hub-shipyard scans/sec while staying 100% bit-identical!
    const upgradeCacheKey = p.botState.botId ?? p.botUuid;
    let hubUpCache = isV13 ? botHubUpgradeCache.get(upgradeCacheKey) : undefined;
    if (isV13) {
        if (
            !hubUpCache
            || hubUpCache.shipId !== selfShipBareId
            || hubUpCache.credits !== p.botState.gatheredCredits
            || hubUpCache.ownedRef !== p.botState.ownedOutfits
            || hubUpCache.doctrine !== botDoctrine
        ) {
            if (!hubUpCache) {
                if (botHubUpgradeCache.size > 128) botHubUpgradeCache.clear();
                hubUpCache = {
                    shipId: selfShipBareId,
                    credits: p.botState.gatheredCredits,
                    ownedRef: p.botState.ownedOutfits,
                    doctrine: botDoctrine,
                    byHubPlanetId: new Map(),
                };
                botHubUpgradeCache.set(upgradeCacheKey, hubUpCache);
            } else {
                hubUpCache.shipId = selfShipBareId;
                hubUpCache.credits = p.botState.gatheredCredits;
                hubUpCache.ownedRef = p.botState.ownedOutfits;
                hubUpCache.doctrine = botDoctrine;
                hubUpCache.byHubPlanetId.clear();
            }
        }
    }

    out[planetCntOff] = plCnt;
    for (let k = 0; k < plCnt; k++) {
        const plIdx = SCRATCH_U_PL_IDX[k]!;
        const pl = p.systemPlanets[plIdx]!;
        const dx = plIdx < 64 ? SCRATCH_SYS_PL_DX[plIdx]! : wrappedDelta(posX, pl.position.x);
        const dy = plIdx < 64 ? SCRATCH_SYS_PL_DY[plIdx]! : wrappedDelta(posY, pl.position.y);
        const d = plIdx < 64 ? SCRATCH_SYS_PL_D[plIdx]! : Math.sqrt(dx * dx + dy * dy);
        const invD = d > 1 ? 1 / d : 0;
        const egoDx = dx * cosT + dy * sinT;
        const egoDy = dx * sinT - dy * cosT;
        const mult = pl.inhabited
            ? (isV13
                ? (hasSingleCargoOrEmpty && plIdx < 64
                    ? SCRATCH_SYS_PL_MULT[plIdx]!
                    : computeWeightedMarketMult(p.botState, pl.id, p.marketMultiplierForPlanet))
                : (plIdx < 64 ? SCRATCH_SYS_PL_MULT[plIdx]! : (p.marketMultiplierForPlanet ? p.marketMultiplierForPlanet(pl.id, topCommodity) : 1)))
            : 1;
        const plHostile = pl.inhabited && hasPortAggro && isPlanetHostileToStatus(selfProt, pl.id);
        const plWarned = pl.inhabited && hasPortWarn && !plHostile && isPlanetWarningStatus(selfProt, pl.id);
        const danger = plIdx < 64 ? SCRATCH_SYS_PL_DANGER[plIdx]! : (p.planetDangerMap?.get(pl.id) ?? 0) * invSelfRat;
        const landR = pl.inhabited ? pl.radius + 75 : planetaryHarvestMaxRange(pl.radius);
        const b = planetDataOff + k * plDim;
        out[b] = clamp(egoDx / 2_500, -1.5, 1.5);
        out[b + 1] = clamp(egoDy / 2_500, -1.5, 1.5);
        out[b + 2] = egoDx * invD;
        out[b + 3] = egoDy * invD;
        out[b + 4] = clamp(d / 4_000, 0, 1.5);
        out[b + 5] = (d <= landR && !plHostile) ? 1 : 0;
        out[b + 6] = clamp(mult - 1, -0.95, 1.0);
        out[b + 7] = plHostile
            ? 1.5
            : plWarned
                ? Math.max(0.85, clamp(danger, 0, 2) * 0.5)
                : clamp(danger, 0, 2) * 0.5;
        out[b + 8] = pl.inhabited ? (pl.isStation ? 1.0 : 0.5) : -1.0;
        if (isV12) {
            if (pl.inhabited) {
                const hub = plIdx < 64 ? SCRATCH_SYS_PL_HUB[plIdx] : getMegaHubSpec(pl.id);
                out[b + 9] = !hub ? 1.0 : (hub.isMajorHub ? 1.0 : hub.hasShipyard ? 0.5 : 0.0);
                out[b + 10] = hubFactionCodeForSpec(hub);
                if (isV13) {
                    // Exact 3-state orbital sentry signal: -1.0 when planet is hostile OR ship is inside its 220u sentry perimeter
                    // (any weapon discharge inside 220u triggers EMP/hostility even with 0 ships!), -0.5 on active warning.
                    out[b + 11] = (plHostile || d <= ARENA_PORT_DEFENSE_RANGE)
                        ? -1.0
                        : plWarned ? -0.5 : 0.0;
                    let refillMatch = 0;
                    if (v13DepletedLen > 0 && (!hub || hub.hasOutfitter)) {
                        for (let j = 0; j < v13DepletedLen; j++) {
                            if (hubStocksOutfitId(pl.id, SCRATCH_V13_DEPLETED_AMMO_IDS[j]!)) refillMatch++;
                        }
                    }
                    const canRefillFrac = v13DepletedLen > 0 ? refillMatch / v13DepletedLen : 0;
                    out[b + 12] = canRefillFrac;
                    if (canRefillFrac > 0 && d < bestRefillDist) {
                        bestRefillDist = d;
                        bestRefillUx = egoDx * invD;
                        bestRefillUy = egoDy * invD;
                    }
                    // pl[13]: true affordable ARMED ship upgrade at THIS hub (honors bot's 6-faction doctrine!)
                    let canBuyArmedShip = hubUpCache?.byHubPlanetId.get(pl.id);
                    if (canBuyArmedShip === undefined) {
                        let bestTierJump = 0;
                        if (hub && hub.hasShipyard) {
                            const owned = p.botState.ownedOutfits;
                            const ships = getPrecomputedArmedHubShips(p.gameData, hub);
                            const credits = p.botState.gatheredCredits;
                            for (let si = 0; si < ships.length; si++) {
                                const s = ships[si]!;
                                if (selfShipBareId && s.bareId === selfShipBareId) continue;
                                if (!isMegaShipAllowedForDoctrine(hub, s.num, botDoctrine)) continue;
                                let netC: number;
                                if (s.vReqs) {
                                    if (!botAllowVellos || s.tier <= selfCurTier) continue;
                                    let hasVellosLic = false;
                                    if (owned) {
                                        for (let li = 0; li < s.vReqs.length; li++) {
                                            if ((owned[s.vReqs[li]!] ?? 0) > 0) {
                                                hasVellosLic = true;
                                                break;
                                            }
                                        }
                                    }
                                    netC = hasVellosLic ? 0 : s.vLicPrice;
                                } else {
                                    if (s.cost <= selfShipCost || s.tier < selfCurTier) continue;
                                    netC = s.costInt > selfTradeIn ? s.costInt - selfTradeIn : 0;
                                }
                                if (credits < netC) continue;
                                const jump = Math.max(1, s.tier - selfCurTier + 1);
                                if (jump > bestTierJump) bestTierJump = jump;
                            }
                        }
                        canBuyArmedShip = bestTierJump > 0 ? clamp(bestTierJump / 3, 0.35, 1.0) : 0;
                        hubUpCache?.byHubPlanetId.set(pl.id, canBuyArmedShip);
                    }
                    out[b + 13] = canBuyArmedShip;
                    // pl[14]: true useful outfit availability at THIS hub (honoring Vell-os ban, Frontier utility-only & freeMass!)
                    const hubStocksWeaponsAndPod = !hub || !hub.outpostUtilityOnly;
                    const hasUsefulOut = Boolean(
                        (!hub || hub.hasOutfitter) && (
                            (hub?.allowsVellos && vellosNeedsHigherLicense)
                            || (!isSelfVellos && (
                                (hubStocksWeaponsAndPod && (p.botState.ownedOutfits?.['nova:188'] ?? 0) === 0 && p.botState.gatheredCredits >= 25_000 && v13NetFreeMass >= 5)
                                || (v13NetFreeMass >= 5 && p.botState.gatheredCredits >= Math.max(15_000, selfShipCost * 0.08))
                                || (hubStocksWeaponsAndPod && v13IsUnarmed && p.botState.gatheredCredits >= 5_000)
                            ))
                        ),
                    );
                    out[b + 14] = hasUsefulOut ? 1.0 : 0.0;
                    if (canBuyArmedShip > 0 || (hasUsefulOut && v13IsUnarmed)) {
                        anyHubAffordableUpgrade = 1;
                    }
                    out[b + 15] = !hub
                        ? 0.5
                        : botDoctrine
                            ? (isDoctrineHomeHub(hub, botDoctrine) ? 1.0 : (hub.isMajorHub ? 0.6 : 0.1))
                            : (hub.allowsVellos ? 1.0 : (hub.isMajorHub ? 0.6 : 0.1));
                } else {
                    const canAffordSomething = p.botState.gatheredCredits >= Math.max(15_000, selfShipCost * 0.45);
                    out[b + 11] = (d <= ARENA_PORT_DEFENSE_RANGE && anyShipWithin950)
                        ? -1.0
                        : ((!hub || hub.hasShipyard) && canAffordSomething ? 1.0 : 0.0);
                }
            } else {
                const vh = plIdx < 64 ? SCRATCH_SYS_PL_VH[plIdx]! : (() => {
                    const vs = p.veinReserves?.getVeinStatus(pl.id, p.nowMs);
                    return !vs ? 1.0 : vs.veinState === 'rich' ? 1.0 : vs.veinState === 'strained' ? 0.4 : 0.0;
                })();
                const rNorm = clamp(cachedHarvestBasePrice(pl) / 12_000, 0.1, 1.0);
                out[b + 9] = vh * (0.4 + 0.6 * rNorm);
                out[b + 10] = 0;
                out[b + 11] = (nearestInhabitedDist * nearestInhabitedDist <= portSafeSq && d > ARENA_PORT_DEFENSE_ORBIT_RADIUS)
                    ? -1.0
                    : vh;
                if (isV13) {
                    out[b + 12] = 0;
                    out[b + 13] = 0;
                    out[b + 14] = 0;
                    out[b + 15] = -0.5;
                }
            }
        }
    }
    if (isV13) {
        out[68] = v13IsUnarmed ? 1 : 0;
        out[69] = v13AmmoUrgency;
        out[70] = v13BayRatio;
        out[71] = clamp(v13NetFreeMass / 120, 0, 1.5);
        out[72] = clamp(v13FreeMounts / 6, 0, 1);
        out[73] = bestRefillUx;
        out[74] = bestRefillUy;
        out[75] = anyHubAffordableUpgrade;
    }

    // 10. 16-Sector 360° Ego-Centric Polar Radar Ring (48 floats, < 3 µs)
    // Ch0: Danger (hostile threats + dying explosions + corona + perimeter)
    // Ch1: Incoming hostile projectile urgency density
    // Ch2: Opportunity (asteroids/comets + floating ore + weak/disabled prey)
    const selfRat = Math.max(1, p.selfProfile.combatRating);
    for (let i = 0; i < p.hostileShips.length; i++) {
        const hs = p.hostileShips[i]!;
        if (hs.uuid === p.botUuid) continue;
        const dx = fastDelta(posX, hs.x);
        const dy = fastDelta(posY, hs.y);
        const dSq = dx * dx + dy * dy;
        if (dSq > 1_600 * 1_600) continue;
        if (dSq > 280 * 280) {
            if (hs.cloakAlpha !== undefined) {
                if (hs.cloakAlpha < 0.35) continue;
            } else {
                const cloak = p.entities.get(hs.uuid)?.components.get(CloakStateComponent);
                if (cloak?.cloaked && cloak.alpha < 0.35) continue;
            }
        }
        const d = Math.sqrt(dSq);
        const egoDx = dx * cosT + dy * sinT;
        const egoDy = dx * sinT - dy * cosT;
        const sec = egoAngleToRadarSector(egoDx, egoDy);
        const rOff = radarOff + sec * UNIFIED_RADAR_CH;
        const prox = clamp(1 - d / 1_600, 0, 1);
        const ratio = hs.combatRating / selfRat;
        if (!hs.isDisabled && ratio >= 0.7) {
            const thrVal = clamp(prox * Math.min(2.0, ratio), 0, 1.5);
            if (thrVal > out[rOff]!) out[rOff] = thrVal;
        }
        const isInv = Boolean(hs.safeOrbit) || (Boolean(hs.spawnProtected) && p.selfProfile.tier >= 2);
        if (!isInv && (hs.isDisabled || ratio < 0.85 || hs.hpRatio < 0.45)) {
            const oppVal = prox * (hs.isDisabled ? 1.2 : 0.8);
            out[rOff + 2] = Math.min(1.5, out[rOff + 2]! + oppVal);
        }
    }
    if (hasPortAggro) {
        for (let i = 0; i < sysLen; i++) {
            const pl = p.systemPlanets[i]!;
            if (!pl.inhabited || !isPlanetHostileToStatus(selfProt, pl.id)) continue;
            const dx = i < 64 ? SCRATCH_SYS_PL_DX[i]! : wrappedDelta(posX, pl.position.x);
            const dy = i < 64 ? SCRATCH_SYS_PL_DY[i]! : wrappedDelta(posY, pl.position.y);
            const d = i < 64 ? SCRATCH_SYS_PL_D[i]! : Math.sqrt(dx * dx + dy * dy);
            if (d > 440) continue;
            const egoDx = dx * cosT + dy * sinT;
            const egoDy = dx * sinT - dy * cosT;
            const sec = egoAngleToRadarSector(egoDx, egoDy);
            const rOff = radarOff + sec * UNIFIED_RADAR_CH;
            const sentryDanger = d <= ARENA_PORT_DEFENSE_RANGE ? 1.5 : clamp((440 - d) / 220, 0.3, 1.4);
            if (sentryDanger > out[rOff]!) out[rOff] = sentryDanger;
        }
    }
    if (p.dyingHazards) {
        for (let i = 0; i < p.dyingHazards.length; i++) {
            const haz = p.dyingHazards[i]!;
            const dx = wrappedDelta(posX, haz.x);
            const dy = wrappedDelta(posY, haz.y);
            const d = Math.sqrt(dx * dx + dy * dy);
            const rad = Math.max(240, haz.avoidRadius * 1.4);
            if (d > rad) continue;
            const sec = egoAngleToRadarSector(dx * cosT + dy * sinT, dx * sinT - dy * cosT);
            const rOff = radarOff + sec * UNIFIED_RADAR_CH;
            const blastVal = clamp((1 - d / rad) * 1.5, 0, 1.5);
            if (blastVal > out[rOff]!) out[rOff] = blastVal;
        }
    }
    if (out[26]! > 0.05) {
        const starSec = egoAngleToRadarSector(out[24]!, out[25]!);
        const rOff = radarOff + starSec * UNIFIED_RADAR_CH;
        if (out[26]! > out[rOff]!) out[rOff] = out[26]!;
    }
    if (out[27]! > 0.05) {
        const outSec = egoAngleToRadarSector(-out[24]!, -out[25]!);
        const rOff = radarOff + outSec * UNIFIED_RADAR_CH;
        if (out[27]! > out[rOff]!) out[rOff] = out[27]!;
    }
    for (let k = 0; k < pCnt; k++) {
        const b = projDataOff + k * UNIFIED_PROJ_DIM;
        const sec = egoAngleToRadarSector(out[b]!, out[b + 1]!);
        const rOff = radarOff + sec * UNIFIED_RADAR_CH;
        out[rOff + 1] = Math.min(1.5, out[rOff + 1]! + out[b + 4]! * 0.65);
    }
    for (let k = 0; k < aCnt; k++) {
        const b = astDataOff + k * UNIFIED_AST_DIM;
        const sec = egoAngleToRadarSector(out[b]!, out[b + 1]!);
        const rOff = radarOff + sec * UNIFIED_RADAR_CH;
        const bonus = out[b + 6]! > 0.5 ? 0.9 : 0.35;
        out[rOff + 2] = Math.min(1.5, out[rOff + 2]! + bonus);
    }
    for (let k = 0; k < oCnt; k++) {
        const b = oreDataOff + k * UNIFIED_ORE_DIM;
        const sec = egoAngleToRadarSector(out[b]!, out[b + 1]!);
        const rOff = radarOff + sec * UNIFIED_RADAR_CH;
        out[rOff + 2] = Math.min(1.5, out[rOff + 2]! + 0.45);
    }

    return {
        obs: out,
        bestMarketPlanet: bestMkt,
        bestSafePlanet: bestSafe,
        nearestHarvestPlanet: bestHarv,
        nearestHostileUuid,
        nearestAstUuid,
        shipUuids: SCRATCH_U_SHIP_UUIDS,
        shipInvuln: SCRATCH_U_SHIP_INVULN,
        shipCount: sCnt,
    };
}

// ── Apply Unified Flight Controls Directly to Real ECS Ship ─────────────────

export function applyUnifiedFlightActionToShip(
    movement: MovementState,
    physics: MovementPhysics | undefined,
    weapons: WeaponsState | undefined,
    gameData: GameDataInterface,
    actions: Float32Array,
    targetUuid?: string,
    botEntity?: Entity,
    nowMs?: number,
    targetIsCombatShip = true,
): { wantLandOrHarvest: boolean } {
    const turn = clamp(actions[0]!, -1, 1);
    const thrust = actions[1]! >= 0.5 ? 1 : 0;
    const brake = actions[2]! >= 0.5 && thrust === 0;
    const firePri = actions[3]! >= 0.5;
    const fireSec = actions[4]! >= 0.5;
    const wantLandOrHarvest = actions[5]! >= 0.5;
    const wantCloak = actions.length >= UNIFIED_V12_FLIGHT_ACT_DIM && actions[6]! >= 0.5;

    if (brake) {
        movement.turnTo = null;
        movement.turnBack = true;
        const speedSq = movement.velocity.x * movement.velocity.x + movement.velocity.y * movement.velocity.y;
        if (speedSq > 16) {
            const speed = Math.sqrt(speedSq);
            const noseX = Math.sin(movement.rotation.angle);
            const noseY = -Math.cos(movement.rotation.angle);
            const dotRetro = -(noseX * movement.velocity.x + noseY * movement.velocity.y) / speed;
            movement.accelerating = dotRetro > 0.65 ? 1 : 0;
        } else {
            movement.accelerating = 0;
        }
    } else {
        movement.turnBack = false;
        movement.turnTo = null;
        movement.turning = Math.abs(turn) < 0.03 ? 0 : turn;
        movement.accelerating = thrust;
    }
    if (physics && physics.turnRate <= 0) {
        movement.turning = 0;
    }

    // Optional v12 Cloak toggle (fair human rules: requires installed CloakDeviceComponent, auto-drops on fire/harvest)
    const canCloak = Boolean(
        botEntity
        && actions.length >= UNIFIED_V12_FLIGHT_ACT_DIM
        && botEntity.components.get(CloakDeviceComponent)?.canCloak,
    );
    const desiredCloak = canCloak && wantCloak && !firePri && !fireSec && !wantLandOrHarvest;

    if (weapons) {
        for (const [wId, wState] of weapons) {
            if (wState.count <= 0) {
                if (wState.firing) wState.firing = false;
                continue;
            }
            const wData = gameData.data.Weapon.getCached(wId);
            if (!wData) continue;
            if (wState.target !== targetUuid) {
                wState.target = targetUuid;
            }
            if (wData.type === 'BayWeaponData') {
                // Only launch bay fighters when actively engaging a non-protected combat ship!
                wState.firing = Boolean(targetUuid) && targetIsCombatShip && (firePri || fireSec);
                continue;
            }
            const guidance = 'guidance' in wData ? wData.guidance : undefined;
            if (guidance === 'pointDefense' || guidance === 'pointDefenseBeam') {
                // Hold point-defense fire while stealth-cloaking so DecloakOnFireSystem never breaks cloak!
                wState.firing = !desiredCloak;
                continue;
            }
            const tier = classifyWeaponOrdnanceTier(wData);
            const isSec = tier === 'light-secondary' || tier === 'heavy-secondary';
            wState.firing = isSec ? fireSec : firePri;
        }
    }

    if (canCloak && botEntity) {
        const curCloak = botEntity.components.get(CloakStateComponent);
        const isCurrentlyCloaked = Boolean(curCloak?.cloaked);
        if (desiredCloak !== isCurrentlyCloaked) {
            botEntity.components.set(CloakStateComponent, {
                cloaked: desiredCloak,
                transitionStartedAt: nowMs ?? 0,
                alpha: desiredCloak ? 1.0 : 0.12,
            });
        }
    }

    return { wantLandOrHarvest };
}

// Re-export ProjectileComponent type helper to keep import clean if needed
export type UnifiedProjectileRow = readonly [string, MovementState, { source?: string; sourceGovt?: number }];
export { ProjectileComponent };
