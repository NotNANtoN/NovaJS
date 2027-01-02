#!/usr/bin/env python3
"""
Unified End-to-End Zero-STE Pure-BitNet Trainer (`unified_ffa_w1a1_v1`) for `ffa_mega`.

Replaces all 3 separate brains (Dogfighter + Miner + Macro) + scripted flight steering with
ONE shared 2-block Deep Balanced Pure-BitNet trunk (`R=256`, `GRU-32`, 16-bit linear Morris
counters `alpha=0` + Polar Express `pe3`, ZERO STE, ZERO float 2D master weights) and 3
event-triggered heads (exact policy-gradient factorization):
  1. Flight Head (20 Hz in space): [turn, thrust, brake, fire_pri, fire_sec, land_or_harvest]
  2. Dock Stay-vs-Undock Head (2 Hz while docked): (h_next[32], dockObs[12]) -> P(undock)
  3. Universal Stat-Delta Shopper Head (when docked): (h_next[32], candFeat[18]) -> score

Two clean stages (both strictly local CPU, zero STE, lossless checkpoint resume):
  - Phase 0: Sequential Imitation Distillation from live 3-Brain Champion Stack demos
             (preserves GRU temporal trajectories across mining, combat, hauling & docking!)
  - Phase 1: Critic-Only Warmup + End-to-End Joint Full-Game PPO directly maximizing
             real-retail 16-bot `ffa_mega` wealth (`credits + cargo + ship + outfits`) & score!
"""

import argparse
import atexit
import base64
import copy
import json
import math
import os
import queue
import shutil
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F

sys.path.insert(0, str(Path(__file__).resolve().parent))
from pure_bitnet_morris import PureBitLinear
from offpolicy_kit import (
    MRQWorldModel,
    OffPolicyTrajectoryReplay,
    ShopDockIQLCritic,
    ShopDockIQLReplay,
    SimBaV2TwinSpaceCritic,
    compute_retrace_targets_for_chunks,
    flight_awr_loss,
    shop_awr_loss,
    update_ema_encoder_weights,
)
from rl_algo_kit import (
    HLGaussCodec,
    PFSPPool,
    apply_phase_and_twin_norm,
    aspo_factorized_flight_loss,
    bl_sign_in,
    cispo_shop_loss,
    compute_dtvb_smdp_returns,
    encoder_equilibrium_loss,
    exact_flight_kl,
    sample_event_stratified_windows,
)

# Exact dimensions matching `nova/src/nova_plugin/conquest/unified_ffa_brain.ts` (v5!)
UNIFIED_CORE_DIM = 60
UNIFIED_CORE_EMB_DIM = 64
UNIFIED_MAX_SHIPS = 4
UNIFIED_SHIP_DIM = 12
UNIFIED_SHIP_HEADS = 2
UNIFIED_SHIP_CNT_OFF = UNIFIED_CORE_DIM  # 60
UNIFIED_SHIP_DATA_OFF = UNIFIED_SHIP_CNT_OFF + 1  # 61

UNIFIED_MAX_PROJS = 6
UNIFIED_PROJ_DIM = 6
UNIFIED_PROJ_CNT_OFF = UNIFIED_SHIP_DATA_OFF + UNIFIED_MAX_SHIPS * UNIFIED_SHIP_DIM  # 109
UNIFIED_PROJ_DATA_OFF = UNIFIED_PROJ_CNT_OFF + 1  # 110

UNIFIED_MAX_ASTS = 6
UNIFIED_AST_DIM = 8
UNIFIED_AST_CNT_OFF = UNIFIED_PROJ_DATA_OFF + UNIFIED_MAX_PROJS * UNIFIED_PROJ_DIM  # 146
UNIFIED_AST_DATA_OFF = UNIFIED_AST_CNT_OFF + 1  # 147

UNIFIED_MAX_ORES = 6
UNIFIED_ORE_DIM = 6
UNIFIED_ORE_CNT_OFF = UNIFIED_AST_DATA_OFF + UNIFIED_MAX_ASTS * UNIFIED_AST_DIM  # 195
UNIFIED_ORE_DATA_OFF = UNIFIED_ORE_CNT_OFF + 1  # 196

UNIFIED_MAX_PLANETS = 7
UNIFIED_PLANET_DIM = 9
UNIFIED_PLANET_CNT_OFF = UNIFIED_ORE_DATA_OFF + UNIFIED_MAX_ORES * UNIFIED_ORE_DIM  # 232
UNIFIED_PLANET_DATA_OFF = UNIFIED_PLANET_CNT_OFF + 1  # 233

UNIFIED_RADAR_SECTORS = 16
UNIFIED_RADAR_CH = 3
UNIFIED_RADAR_OUT_CH = 8
UNIFIED_RADAR_DIM = UNIFIED_RADAR_SECTORS * UNIFIED_RADAR_CH  # 48
UNIFIED_RADAR_OFF = UNIFIED_PLANET_DATA_OFF + UNIFIED_MAX_PLANETS * UNIFIED_PLANET_DIM  # 296

UNIFIED_OBS_DIM = UNIFIED_RADAR_OFF + UNIFIED_RADAR_DIM  # 344

# v12 Sol Faction Hubs + Provenance + Veins + Port-650u + Cloak + Multi-Ship Hub Shopper dimensions
UNIFIED_V12_CORE_DIM = 68
UNIFIED_V12_SHIP_CNT_OFF = UNIFIED_V12_CORE_DIM  # 68
UNIFIED_V12_SHIP_DATA_OFF = UNIFIED_V12_SHIP_CNT_OFF + 1  # 69
UNIFIED_V12_PROJ_CNT_OFF = UNIFIED_V12_SHIP_DATA_OFF + UNIFIED_MAX_SHIPS * UNIFIED_SHIP_DIM  # 117
UNIFIED_V12_PROJ_DATA_OFF = UNIFIED_V12_PROJ_CNT_OFF + 1  # 118
UNIFIED_V12_AST_CNT_OFF = UNIFIED_V12_PROJ_DATA_OFF + UNIFIED_MAX_PROJS * UNIFIED_PROJ_DIM  # 154
UNIFIED_V12_AST_DATA_OFF = UNIFIED_V12_AST_CNT_OFF + 1  # 155
UNIFIED_V12_ORE_CNT_OFF = UNIFIED_V12_AST_DATA_OFF + UNIFIED_MAX_ASTS * UNIFIED_AST_DIM  # 203
UNIFIED_V12_ORE_DATA_OFF = UNIFIED_V12_ORE_CNT_OFF + 1  # 204
UNIFIED_V12_MAX_PLANETS = 10
UNIFIED_V12_PLANET_DIM = 12
UNIFIED_V12_PLANET_CNT_OFF = UNIFIED_V12_ORE_DATA_OFF + UNIFIED_MAX_ORES * UNIFIED_ORE_DIM  # 240
UNIFIED_V12_PLANET_DATA_OFF = UNIFIED_V12_PLANET_CNT_OFF + 1  # 241
UNIFIED_V12_RADAR_OFF = UNIFIED_V12_PLANET_DATA_OFF + UNIFIED_V12_MAX_PLANETS * UNIFIED_V12_PLANET_DIM  # 361
UNIFIED_V12_OBS_DIM = UNIFIED_V12_RADAR_OFF + UNIFIED_RADAR_DIM  # 409
UNIFIED_V12_FLIGHT_ACT_DIM = 7
UNIFIED_V12_SHOP_DIM = 22
# v13 Hub-Aware Ammo Refill Routing, Unarmed Detection & Outfit Selling dimensions
UNIFIED_V13_CORE_DIM = 76
UNIFIED_V13_SHIP_CNT_OFF = UNIFIED_V13_CORE_DIM  # 76
UNIFIED_V13_SHIP_DATA_OFF = UNIFIED_V13_SHIP_CNT_OFF + 1  # 77
UNIFIED_V13_PROJ_CNT_OFF = UNIFIED_V13_SHIP_DATA_OFF + UNIFIED_MAX_SHIPS * UNIFIED_SHIP_DIM  # 125
UNIFIED_V13_PROJ_DATA_OFF = UNIFIED_V13_PROJ_CNT_OFF + 1  # 126
UNIFIED_V13_AST_CNT_OFF = UNIFIED_V13_PROJ_DATA_OFF + UNIFIED_MAX_PROJS * UNIFIED_PROJ_DIM  # 162
UNIFIED_V13_AST_DATA_OFF = UNIFIED_V13_AST_CNT_OFF + 1  # 163
UNIFIED_V13_ORE_CNT_OFF = UNIFIED_V13_AST_DATA_OFF + UNIFIED_MAX_ASTS * UNIFIED_AST_DIM  # 211
UNIFIED_V13_ORE_DATA_OFF = UNIFIED_V13_ORE_CNT_OFF + 1  # 212
UNIFIED_V13_MAX_PLANETS = 10
UNIFIED_V13_PLANET_DIM = 16
UNIFIED_V13_PLANET_CNT_OFF = UNIFIED_V13_ORE_DATA_OFF + UNIFIED_MAX_ORES * UNIFIED_ORE_DIM  # 248
UNIFIED_V13_PLANET_DATA_OFF = UNIFIED_V13_PLANET_CNT_OFF + 1  # 249
UNIFIED_V13_RADAR_OFF = UNIFIED_V13_PLANET_DATA_OFF + UNIFIED_V13_MAX_PLANETS * UNIFIED_V13_PLANET_DIM  # 409
UNIFIED_V13_OBS_DIM = UNIFIED_V13_RADAR_OFF + UNIFIED_RADAR_DIM  # 457
UNIFIED_V13_SHOP_DIM = 30
MAX_SHOP_CANDS_V12 = 64
UNIFIED_ATTN_H = 16
UNIFIED_PROJ_HEADS = 2
UNIFIED_TRUNK_IN = (
    UNIFIED_CORE_EMB_DIM
    + UNIFIED_ATTN_H * (1 + UNIFIED_SHIP_HEADS)
    + UNIFIED_ATTN_H * (1 + UNIFIED_PROJ_HEADS)
    + UNIFIED_ATTN_H * 2
    + UNIFIED_ATTN_H * 2
    + UNIFIED_ATTN_H * 2
    + UNIFIED_RADAR_OUT_CH * 4
)  # 64 + 48 + 48 + 32 + 32 + 32 + 32 = 288
UNIFIED_GRU_H = 32
UNIFIED_INTENT_DIM = 5
UNIFIED_FLIGHT_ACT_DIM = 6
UNIFIED_DOCK_DIM = 12
UNIFIED_DOCK_H = 24
UNIFIED_SHOP_DIM = 18
UNIFIED_SHOP_H = 24
MAX_SHOP_CANDS = 16

FLIGHT_TAIL_OFF = UNIFIED_OBS_DIM + UNIFIED_GRU_H + 2 * UNIFIED_FLIGHT_ACT_DIM  # 388
FLIGHT_STRIDE = FLIGHT_TAIL_OFF + 6  # 394
DOCK_STRIDE = UNIFIED_GRU_H + UNIFIED_DOCK_DIM + 6  # 50
SHOP_STRIDE = UNIFIED_GRU_H + MAX_SHOP_CANDS * UNIFIED_SHOP_DIM + 8  # 328
BIN_MAGIC = 0x55464641

REPO_ROOT = Path(__file__).resolve().parents[2]
WORKER_JS = REPO_ROOT / "tools" / "rl_dogfight" / "runs" / "unified_worker.mjs"


def centered_rms_norm_silu(x: torch.Tensor) -> torch.Tensor:
    y = x - x.mean(dim=-1, keepdim=True)
    y = y * torch.rsqrt(y.pow(2).mean(dim=-1, keepdim=True) + 1e-5)
    return F.silu(y)


def rms_norm_silu(x: torch.Tensor) -> torch.Tensor:
    return F.silu(x * torch.rsqrt(x.pow(2).mean(dim=-1, keepdim=True) + 1e-5))


def post_centered_rms_norm_silu(x: torch.Tensor, softcap: float = 0.0) -> torch.Tensor:
    """Block A (v14/v15): RMSNorm -> SiLU -> optional algebraic softcap y/(1+|y|/c) -> CenteredRMSNorm!"""
    y = x * torch.rsqrt(x.pow(2).mean(dim=-1, keepdim=True) + 1e-5)
    vt = F.silu(y)
    if softcap > 0.0:
        vt = vt / (1.0 + vt.abs() * (1.0 / softcap))
    vm = vt - vt.mean(dim=-1, keepdim=True)
    return vm * torch.rsqrt(vm.pow(2).mean(dim=-1, keepdim=True) + 1e-5)


class UnifiedFfaPureBitNet(nn.Module):
    """Single Unified Zero-STE Pure-BitNet Brain (R=256..512, GRU-32..64, v13 & v14-AttnRes4)."""

    def __init__(
        self,
        res_h: int = 256,
        morris_alpha: float = 0.0,
        depth: int = 2,
        gru_h: int = UNIFIED_GRU_H,
        rnn_type: str = "gru",
        dock_h: int = UNIFIED_DOCK_H,
        shop_h: int = UNIFIED_SHOP_H,
        signed_enc: bool = False,
        v12: bool = False,
        v13: bool = False,
        hl_gauss: bool = False,
        dtvb_smdp: bool = False,
        bl_sign: bool = False,
        morris_snr: bool = False,
        ppg_aux: bool = False,
        post_center_norm: bool = False,
        trunk_softcap: float = 0.0,
        attn_res: bool = False,
        dual_router: bool = False,
        router_tau: float = 1.0,
        target_pointer: bool = False,
        use_pe3: bool = True,
    ):
        super().__init__()
        self.res_h = res_h
        self.depth = depth
        self.gru_h = gru_h
        self.rnn_type = str(rnn_type)
        assert self.rnn_type in ("gru", "none"), f"Invalid rnn_type: {self.rnn_type}"
        self.dock_h = dock_h
        self.shop_h = shop_h
        self.signed_enc = signed_enc
        self.morris_alpha = morris_alpha
        self.v13 = v13
        self.v12 = v12 or v13
        self.hl_gauss = hl_gauss
        self.dtvb_smdp = dtvb_smdp
        self.bl_sign = bl_sign
        self.morris_snr = morris_snr
        self.ppg_aux = ppg_aux
        self.post_center_norm = bool(post_center_norm)
        self.trunk_softcap = float(max(0.0, trunk_softcap))
        self.attn_res = bool(attn_res)
        self._track_attn_ent = False
        self._attn_ent_terms: list[torch.Tensor] = []
        self.dual_router = bool(dual_router)
        self.router_tau = float(max(0.05, router_tau))
        self.target_pointer = bool(target_pointer)
        self.hl_codec = HLGaussCodec(num_bins=51, v_min=-4.0, v_max=4.5, sigma_ratio=0.75) if hl_gauss else None
        self.use_phase_critic = bool(hl_gauss or dtvb_smdp)
        self.core_dim = UNIFIED_V13_CORE_DIM if v13 else (UNIFIED_V12_CORE_DIM if self.v12 else UNIFIED_CORE_DIM)
        self.max_planets = UNIFIED_V13_MAX_PLANETS if v13 else (UNIFIED_V12_MAX_PLANETS if self.v12 else UNIFIED_MAX_PLANETS)
        self.planet_dim = UNIFIED_V13_PLANET_DIM if v13 else (UNIFIED_V12_PLANET_DIM if self.v12 else UNIFIED_PLANET_DIM)
        self.obs_dim = UNIFIED_V13_OBS_DIM if v13 else (UNIFIED_V12_OBS_DIM if self.v12 else UNIFIED_OBS_DIM)
        self.flight_act_dim = UNIFIED_V12_FLIGHT_ACT_DIM if self.v12 else UNIFIED_FLIGHT_ACT_DIM
        self.shop_dim = UNIFIED_V13_SHOP_DIM if v13 else (UNIFIED_V12_SHOP_DIM if self.v12 else UNIFIED_SHOP_DIM)
        self.max_shop_cands = MAX_SHOP_CANDS_V12 if self.v12 else MAX_SHOP_CANDS
        self.ship_cnt_off = UNIFIED_V13_SHIP_CNT_OFF if v13 else (UNIFIED_V12_SHIP_CNT_OFF if self.v12 else UNIFIED_SHIP_CNT_OFF)
        self.ship_data_off = self.ship_cnt_off + 1
        self.proj_cnt_off = UNIFIED_V13_PROJ_CNT_OFF if v13 else (UNIFIED_V12_PROJ_CNT_OFF if self.v12 else UNIFIED_PROJ_CNT_OFF)
        self.proj_data_off = self.proj_cnt_off + 1
        self.ast_cnt_off = UNIFIED_V13_AST_CNT_OFF if v13 else (UNIFIED_V12_AST_CNT_OFF if self.v12 else UNIFIED_AST_CNT_OFF)
        self.ast_data_off = self.ast_cnt_off + 1
        self.ore_cnt_off = UNIFIED_V13_ORE_CNT_OFF if v13 else (UNIFIED_V12_ORE_CNT_OFF if self.v12 else UNIFIED_ORE_CNT_OFF)
        self.ore_data_off = self.ore_cnt_off + 1
        self.planet_cnt_off = UNIFIED_V13_PLANET_CNT_OFF if v13 else (UNIFIED_V12_PLANET_CNT_OFF if self.v12 else UNIFIED_PLANET_CNT_OFF)
        self.planet_data_off = self.planet_cnt_off + 1
        self.radar_off = UNIFIED_V13_RADAR_OFF if v13 else (UNIFIED_V12_RADAR_OFF if self.v12 else UNIFIED_RADAR_OFF)

        # 5 exact Q16 attention encoders (ships 2-head, projs 2-head, asts, ores, planets) + 360° circular 1D conv radar
        self.s1 = nn.Linear(UNIFIED_SHIP_DIM, UNIFIED_ATTN_H)
        self.s2 = nn.Linear(UNIFIED_ATTN_H, UNIFIED_ATTN_H)
        self.sa = nn.Linear(UNIFIED_ATTN_H, UNIFIED_SHIP_HEADS)

        self.p1 = nn.Linear(UNIFIED_PROJ_DIM, UNIFIED_ATTN_H)
        self.p2 = nn.Linear(UNIFIED_ATTN_H, UNIFIED_ATTN_H)
        self.pa = nn.Linear(UNIFIED_ATTN_H, UNIFIED_PROJ_HEADS)

        self.a1 = nn.Linear(UNIFIED_AST_DIM, UNIFIED_ATTN_H)
        self.a2 = nn.Linear(UNIFIED_ATTN_H, UNIFIED_ATTN_H)
        self.aa = nn.Linear(UNIFIED_ATTN_H, 1)

        self.o1 = nn.Linear(UNIFIED_ORE_DIM, UNIFIED_ATTN_H)
        self.o2 = nn.Linear(UNIFIED_ATTN_H, UNIFIED_ATTN_H)
        self.oa = nn.Linear(UNIFIED_ATTN_H, 1)

        self.pl1 = nn.Linear(self.planet_dim, UNIFIED_ATTN_H)
        self.pl2 = nn.Linear(UNIFIED_ATTN_H, UNIFIED_ATTN_H)
        self.pla = nn.Linear(UNIFIED_ATTN_H, 1)

        self.rad_conv = nn.Conv1d(UNIFIED_RADAR_CH, UNIFIED_RADAR_OUT_CH, kernel_size=3, padding=0)
        # Continuous CoreEncoder (core_dim -> 64 + centeredRmsNormSiLU) so fc1's 1-bit sign() sees all [0,1] core features!
        self.core_enc = nn.Linear(self.core_dim, UNIFIED_CORE_EMB_DIM, bias=True)
        # v9 per-channel learned input threshold before fc1's 1-bit sign() (eliminates all stuck +1 attention/radar bits!)
        if signed_enc:
            zb_init = torch.zeros(UNIFIED_TRUNK_IN, dtype=torch.float32)
            zb_init[UNIFIED_CORE_EMB_DIM:] = -0.02
            self.z_bias = nn.Parameter(zb_init)
        else:
            self.z_bias = None

        # 5-6 TRUE Zero-STE Pure-BitNet W1A1 layers (16-bit linear Morris, optional Polar Express pe3)
        self.use_pe3 = bool(use_pe3)
        kw = dict(
            mode="binary",
            binary_act=True,
            fsm_bits=16,
            morris_alpha=morris_alpha,
            deadband_ratio=-0.50,
            multi_step_max=128,
            use_pe3=self.use_pe3,
        )
        self.fc1 = PureBitLinear(UNIFIED_TRUNK_IN, res_h, bias=True, **kw)
        self.gru_ih = PureBitLinear(res_h, 3 * gru_h, bias=True, pe3_groups=(3 if morris_snr else 1), **kw)
        self.gru_hh = nn.Linear(gru_h, 3 * gru_h, bias=True)
        self.fc2 = PureBitLinear(res_h, res_h, bias=True, **kw)
        self.fc_g = PureBitLinear(gru_h, res_h, bias=False, **kw)
        self.fc2b = PureBitLinear(res_h, res_h, bias=True, **kw)
        self.fc2c = PureBitLinear(res_h, res_h, bias=True, **kw) if depth >= 3 else None
        self.fc2d = PureBitLinear(res_h, res_h, bias=True, **kw) if depth >= 4 else None

        # Optional v14 Block B: Full Depth-Wise Attention Residuals (FullAttnRes)
        if self.attn_res:
            self.attn_res_sites = int(depth)
            self.attn_res_q = nn.Parameter(torch.zeros(self.attn_res_sites, res_h))
            self.attn_res_b = nn.ParameterList([
                nn.Parameter(torch.zeros(s + 2)) for s in range(self.attn_res_sites)
            ])
        else:
            self.attn_res_sites = 0
            self.attn_res_q = None
            self.attn_res_b = None

        # Optional v14 Block D: Explicit RL 5-Slot TargetPointerHead (residual on sa[1])
        if self.target_pointer:
            self.tgt_qg = nn.Linear(gru_h, UNIFIED_ATTN_H, bias=False)
            self.tgt_qe = nn.Linear(UNIFIED_CORE_EMB_DIM, UNIFIED_ATTN_H, bias=False)
            self.tgt_none = nn.Linear(gru_h, 1, bias=True)
            nn.init.zeros_(self.tgt_qg.weight)
            nn.init.zeros_(self.tgt_qe.weight)
            nn.init.zeros_(self.tgt_none.weight)
            nn.init.constant_(self.tgt_none.bias, -6.0)
        else:
            self.tgt_qg = None
            self.tgt_qe = None
            self.tgt_none = None

        # Head 0: Either v14 20 Hz Continuous Dual-Router Soft-MoE OR legacy 5-way Hierarchical Intent + FiLM
        if self.dual_router:
            self.nav_h = nn.Linear(res_h, UNIFIED_INTENT_DIM)
            self.nav_g = nn.Linear(gru_h, UNIFIED_INTENT_DIM, bias=False)
            self.nav_core = nn.Linear(self.core_dim, UNIFIED_INTENT_DIM, bias=False)
            self.tac_h = nn.Linear(res_h, UNIFIED_INTENT_DIM)
            self.tac_g = nn.Linear(gru_h, UNIFIED_INTENT_DIM, bias=False)
            self.tac_core = nn.Linear(self.core_dim, UNIFIED_INTENT_DIM, bias=False)
            nn.init.normal_(self.nav_core.weight, mean=0.0, std=0.04)
            nn.init.normal_(self.tac_core.weight, mean=0.0, std=0.04)
            self.int_h = None
            self.int_g = None
            self.int_core = None
            self.int_gate = None
            self.int_shift = None
        else:
            self.nav_h = None
            self.nav_g = None
            self.nav_core = None
            self.tac_h = None
            self.tac_g = None
            self.tac_core = None
            self.int_h = nn.Linear(res_h, UNIFIED_INTENT_DIM)
            self.int_g = nn.Linear(gru_h, UNIFIED_INTENT_DIM, bias=False)
            self.int_core = nn.Linear(self.core_dim, UNIFIED_INTENT_DIM, bias=False)
            nn.init.normal_(self.int_core.weight, mean=0.0, std=0.04)
            self.int_gate = nn.Parameter(torch.zeros(UNIFIED_INTENT_DIM, res_h))
            self.int_shift = nn.Parameter(torch.zeros(UNIFIED_INTENT_DIM, res_h))
        self.int_flight_bias = nn.Parameter(torch.zeros(UNIFIED_INTENT_DIM, self.flight_act_dim))

        # Head 1: Flight Head + Direct Continuous GRU Skip + Per-Intent Core Skip
        self.fc_flight = nn.Linear(res_h, self.flight_act_dim)
        self.fc_g_out = nn.Linear(gru_h, self.flight_act_dim, bias=False)
        self.fc_skip = nn.Parameter(torch.randn(UNIFIED_INTENT_DIM, self.flight_act_dim, self.core_dim) * 0.04)
        nn.init.normal_(self.fc_g_out.weight, mean=0.0, std=0.04)

        # Head 2: Conditional Docked Stay-vs-Undock Head (2 Hz while docked)
        self.d1 = nn.Linear(gru_h + UNIFIED_DOCK_DIM, dock_h)
        self.d2 = nn.Linear(dock_h, 1)

        # Head 3: Conditional Universal Stat-Delta Shopper Head (when docked)
        self.sh1 = nn.Linear(gru_h + self.shop_dim, shop_h)
        self.sh2 = nn.Linear(shop_h, 1)

        # Training-only Critics (never exported to JS!)
        v_in_dim = UNIFIED_TRUNK_IN + gru_h + (4 if self.use_phase_critic else 0)
        v_bins = self.hl_codec.num_bins if self.hl_codec is not None else 1
        v_horizons = 2 if dtvb_smdp else 1
        self.v_in = nn.Linear(v_in_dim, 128)
        self.v_r1 = nn.Linear(128, 128)
        self.v_out = nn.Linear(128, v_bins * v_horizons)

        self.vd_in = nn.Linear(gru_h + UNIFIED_DOCK_DIM, 64)
        self.vd_out = nn.Linear(64, v_bins)

        self.vsh_in = nn.Linear(gru_h + 2 * self.shop_dim + (4 if self.use_phase_critic else 0), 64)
        self.vsh_out = nn.Linear(64, v_bins)

        if self.hl_gauss:
            # Small non-zero init (std=0.02, NOT 0.0!) breaks step-1 hidden-layer zero-gradient saddle stall!
            nn.init.normal_(self.v_out.weight, std=0.02)
            nn.init.zeros_(self.v_out.bias)
            nn.init.normal_(self.vd_out.weight, std=0.02)
            nn.init.zeros_(self.vd_out.bias)
            nn.init.normal_(self.vsh_out.weight, std=0.02)
            nn.init.zeros_(self.vsh_out.bias)

        if ppg_aux and not self.use_pe3:
            self.v_aux = PureBitLinear(
                res_h + gru_h,
                v_bins,
                mode="ternary",
                binary_act=False,
                fsm_bits=16,
                morris_alpha=0.0,
                deadband_ratio=-0.50,
                multi_step_max=128,
                use_pe3=False,
                bias=True,
                init_conf_scale=0.03,
            )
            with torch.no_grad():
                self.v_aux.scale.mul_(0.10)
        elif ppg_aux:
            self.v_aux = nn.Linear(res_h + gru_h, v_bins)
            if self.hl_gauss:
                nn.init.normal_(self.v_aux.weight, std=0.02)
                nn.init.zeros_(self.v_aux.bias)
        else:
            self.v_aux = None

    def morris_layers(self) -> list[PureBitLinear]:
        if self.rnn_type == "none":
            layers = [self.fc1, self.fc2, self.fc2b]
        else:
            layers = [self.fc1, self.gru_ih, self.fc2, self.fc_g, self.fc2b]
        if self.fc2c is not None:
            layers.append(self.fc2c)
        if self.fc2d is not None:
            layers.append(self.fc2d)
        return layers

    def _trunk_norm_act(self, x: torch.Tensor) -> torch.Tensor:
        if self.post_center_norm:
            return post_centered_rms_norm_silu(x, self.trunk_softcap)
        return centered_rms_norm_silu(x)

    def _attnres_combine(self, vs: list[torch.Tensor], site_idx: int) -> torch.Tensor:
        assert self.attn_res_q is not None and self.attn_res_b is not None
        V = torch.stack(vs, dim=1)  # [N, K, H]
        q = self.attn_res_q[site_idx]  # [H]
        b = self.attn_res_b[site_idx]  # [K]
        scores = torch.matmul(V, q) + b  # [N, K]
        alpha = torch.softmax(scores, dim=-1)  # [N, K]
        if self._track_attn_ent and alpha.shape[-1] > 1:
            h_norm = -(alpha * alpha.clamp_min(1e-8).log()).sum(dim=-1).mean() / math.log(alpha.shape[-1])
            self._attn_ent_terms.append(h_norm)
        return (V * alpha.unsqueeze(-1)).sum(dim=1)  # [N, H]

    def _compute_target_logits(
        self,
        obs_flat: torch.Tensor,
        h_gru_flat: torch.Tensor,
        core_emb_flat: torch.Tensor,
        ship_emb_flat: torch.Tensor,
    ) -> torch.Tensor:
        assert self.tgt_qg is not None and self.tgt_qe is not None and self.tgt_none is not None
        N = obs_flat.shape[0]
        q = self.sa.weight[1].unsqueeze(0) + self.tgt_qg(h_gru_flat) + self.tgt_qe(core_emb_flat)  # [N, 16]
        s_logits = torch.bmm(ship_emb_flat, q.unsqueeze(-1)).squeeze(-1) + self.sa.bias[1]  # [N, 4]
        cnt = obs_flat[:, self.ship_cnt_off].clamp(0, UNIFIED_MAX_SHIPS).long()
        k_rng = torch.arange(UNIFIED_MAX_SHIPS, device=obs_flat.device).unsqueeze(0)
        items = obs_flat[:, self.ship_data_off : self.ship_data_off + UNIFIED_MAX_SHIPS * UNIFIED_SHIP_DIM].view(N, UNIFIED_MAX_SHIPS, UNIFIED_SHIP_DIM)
        valid_ship = (k_rng < cnt.unsqueeze(1)) & (items[:, :, 10] <= 0.5)
        s_logits = s_logits.masked_fill(~valid_ship, -1e9)
        none_lg = self.tgt_none(h_gru_flat)  # [N, 1]
        return torch.cat([s_logits, none_lg], dim=-1)  # [N, 5]

    def _eval_flight_head(
        self,
        h_out_flat: torch.Tensor,
        hs_flat: torch.Tensor,
        core_flat: torch.Tensor,
        it_flat: torch.Tensor | None = None,
    ) -> tuple[torch.Tensor, torch.Tensor | None]:
        if self.dual_router:
            assert self.nav_h is not None and self.nav_g is not None and self.nav_core is not None
            assert self.tac_h is not None and self.tac_g is not None and self.tac_core is not None
            inv_tau = 1.0 / max(0.05, self.router_tau)
            p_nav = torch.softmax((self.nav_h(h_out_flat) + self.nav_g(hs_flat) + self.nav_core(core_flat)) * inv_tau, dim=-1)  # [N, 5]
            p_tac = torch.softmax((self.tac_h(h_out_flat) + self.tac_g(hs_flat) + self.tac_core(core_flat)) * inv_tau, dim=-1)  # [N, 5]
            # Per-expert skip logits [N, 5, A]
            # fc_skip: [5, A, C], core_flat: [N, C] -> einsum("kac,nc->nka")
            skip_all = torch.einsum("kac,nc->nka", self.fc_skip, core_flat) + self.int_flight_bias.unsqueeze(0)
            # Nav group: actions [0, 1, 2, 5]; Combat/Util group: actions [3, 4, 6]
            w_nav = p_nav.unsqueeze(-1)  # [N, 5, 1]
            w_tac = p_tac.unsqueeze(-1)  # [N, 5, 1]
            A = self.flight_act_dim
            tac_mask = torch.zeros(A, device=h_out_flat.device, dtype=h_out_flat.dtype)
            for ai in (3, 4, 6):
                if ai < A:
                    tac_mask[ai] = 1.0
            w_blend = w_nav * (1.0 - tac_mask.view(1, 1, A)) + w_tac * tac_mask.view(1, 1, A)
            skip_out = (skip_all * w_blend).sum(dim=1)  # [N, A]
            logits_flat = self.fc_flight(h_out_flat) + self.fc_g_out(hs_flat) + skip_out
            return logits_flat, None
        assert self.int_h is not None and self.int_g is not None and self.int_core is not None
        assert self.int_gate is not None and self.int_shift is not None
        int_logits_flat = self.int_h(h_out_flat) + self.int_g(hs_flat) + self.int_core(core_flat)
        if it_flat is None:
            it_flat = int_logits_flat.argmax(dim=-1)
        gate = 0.5 + torch.sigmoid(self.int_gate[it_flat])
        shift = self.int_shift[it_flat]
        h_fl = h_out_flat * gate + shift
        skip_out = torch.bmm(self.fc_skip[it_flat], core_flat.unsqueeze(-1)).squeeze(-1)
        logits_flat = self.fc_flight(h_fl) + self.fc_g_out(hs_flat) + skip_out + self.int_flight_bias[it_flat]
        return logits_flat, int_logits_flat

    def critic_params(self):
        params = (
            list(self.v_in.parameters())
            + list(self.v_r1.parameters())
            + list(self.v_out.parameters())
            + list(self.vd_in.parameters())
            + list(self.vd_out.parameters())
        )
        if self.v_aux is not None:
            params += list(self.v_aux.parameters())
        return params

    def shop_critic_params(self):
        return list(self.vsh_in.parameters()) + list(self.vsh_out.parameters())

    def _enc_set1(self, obs, cnt_off, data_off, max_n, item_d, l1, l2, la):
        B = obs.shape[0]
        cnt = obs[:, cnt_off].clamp(0, max_n).long()
        items = obs[:, data_off : data_off + max_n * item_d].view(B, max_n, item_d)
        msk = torch.arange(max_n, device=obs.device).unsqueeze(0) < cnt.unsqueeze(1)
        h2 = l2(F.silu(l1(items)))
        emb = h2 if self.signed_enc else F.silu(h2)
        any_f = (cnt > 0).unsqueeze(1).float()
        mx = emb.masked_fill(~msk.unsqueeze(-1), -1e9).max(dim=1).values * any_f
        aw = torch.softmax(la(emb).squeeze(-1).masked_fill(~msk, -1e9), dim=1) * msk.float()
        att = (emb * aw.unsqueeze(-1)).sum(dim=1) * any_f
        return mx, att

    def _enc_set2(self, obs, cnt_off, data_off, max_n, item_d, l1, l2, la, return_emb: bool = False):
        B = obs.shape[0]
        cnt = obs[:, cnt_off].clamp(0, max_n).long()
        items = obs[:, data_off : data_off + max_n * item_d].view(B, max_n, item_d)
        msk = torch.arange(max_n, device=obs.device).unsqueeze(0) < cnt.unsqueeze(1)
        h2 = l2(F.silu(l1(items)))
        emb = h2 if self.signed_enc else F.silu(h2)
        any_f = (cnt > 0).unsqueeze(1).float()
        mx = emb.masked_fill(~msk.unsqueeze(-1), -1e9).max(dim=1).values * any_f
        aw = torch.softmax(la(emb).masked_fill(~msk.unsqueeze(-1), -1e9), dim=1) * msk.unsqueeze(-1).float()
        a0 = (emb * aw[:, :, 0:1]).sum(dim=1) * any_f
        a1 = (emb * aw[:, :, 1:2]).sum(dim=1) * any_f
        if return_emb:
            return mx, a0, a1, emb
        return mx, a0, a1

    def encode_trunk(self, obs: torch.Tensor, return_target_ctx: bool = False):
        B = obs.shape[0]
        core = obs[:, :self.core_dim]
        core_emb = centered_rms_norm_silu(self.core_enc(core))
        if return_target_ctx:
            sm, sa0, sa1, ship_emb = self._enc_set2(obs, self.ship_cnt_off, self.ship_data_off, UNIFIED_MAX_SHIPS, UNIFIED_SHIP_DIM, self.s1, self.s2, self.sa, return_emb=True)
        else:
            sm, sa0, sa1 = self._enc_set2(obs, self.ship_cnt_off, self.ship_data_off, UNIFIED_MAX_SHIPS, UNIFIED_SHIP_DIM, self.s1, self.s2, self.sa)
            ship_emb = None
        pm, pa0, pa1 = self._enc_set2(obs, self.proj_cnt_off, self.proj_data_off, UNIFIED_MAX_PROJS, UNIFIED_PROJ_DIM, self.p1, self.p2, self.pa)
        am, aa = self._enc_set1(obs, self.ast_cnt_off, self.ast_data_off, UNIFIED_MAX_ASTS, UNIFIED_AST_DIM, self.a1, self.a2, self.aa)
        om, oa = self._enc_set1(obs, self.ore_cnt_off, self.ore_data_off, UNIFIED_MAX_ORES, UNIFIED_ORE_DIM, self.o1, self.o2, self.oa)
        plm, pla = self._enc_set1(obs, self.planet_cnt_off, self.planet_data_off, self.max_planets, self.planet_dim, self.pl1, self.pl2, self.pla)
        # Circular 1D Conv (3 -> 8, k=3 wrap-around) + 4-quadrant max pool -> [B, 32]
        rad = obs[:, self.radar_off : self.radar_off + UNIFIED_RADAR_DIM].view(B, UNIFIED_RADAR_SECTORS, UNIFIED_RADAR_CH).permute(0, 2, 1)
        rad_pad = F.pad(rad, (1, 1), mode="circular")
        r_raw = self.rad_conv(rad_pad)
        r_conv = r_raw if self.signed_enc else F.silu(r_raw)  # [B, 8, 16]
        r_roll = torch.roll(r_conv, shifts=1, dims=2)  # [15,0,1,2 | 3,4,5,6 | 7,8,9,10 | 11,12,13,14]
        r_quad = r_roll.view(B, UNIFIED_RADAR_OUT_CH, 4, 4).max(dim=3).values.permute(0, 2, 1).reshape(B, UNIFIED_RADAR_OUT_CH * 4)
        z = torch.cat([core_emb, sm, sa0, sa1, pm, pa0, pa1, am, aa, om, oa, plm, pla, r_quad], dim=-1)
        if self.z_bias is not None:
            z = z + self.z_bias
        if return_target_ctx:
            return z, core_emb, ship_emb
        return z

    def _run_trunk_blocks(self, h1_flat: torch.Tensor, h1_in: torch.Tensor, hs_in: torch.Tensor) -> torch.Tensor:
        v0 = h1_flat
        v1 = self._trunk_norm_act(self.fc2(h1_in) + self.fc_g(hs_in))
        if self.attn_res:
            vs = [v0, v1]
            h_in2 = self._attnres_combine(vs, 0)
            v2 = self._trunk_norm_act(self.fc2b(bl_sign_in(h_in2, self.training) if self.bl_sign else h_in2))
            vs.append(v2)
            site = 1
            if self.fc2c is not None:
                h_in3 = self._attnres_combine(vs, site)
                v3 = self._trunk_norm_act(self.fc2c(bl_sign_in(h_in3, self.training) if self.bl_sign else h_in3))
                vs.append(v3)
                site += 1
            if self.fc2d is not None:
                h_in4 = self._attnres_combine(vs, site)
                v4 = self._trunk_norm_act(self.fc2d(bl_sign_in(h_in4, self.training) if self.bl_sign else h_in4))
                vs.append(v4)
                site += 1
            return self._attnres_combine(vs, site)
        h_cur = v0 + v1
        h_cur = h_cur + self._trunk_norm_act(self.fc2b(bl_sign_in(h_cur, self.training) if self.bl_sign else h_cur))
        if self.fc2c is not None:
            h_cur = h_cur + self._trunk_norm_act(self.fc2c(bl_sign_in(h_cur, self.training) if self.bl_sign else h_cur))
        if self.fc2d is not None:
            h_cur = h_cur + self._trunk_norm_act(self.fc2d(bl_sign_in(h_cur, self.training) if self.bl_sign else h_cur))
        return h_cur

    def _rnn_step(self, gi_t: torch.Tensor, h_prev: torch.Tensor) -> torch.Tensor:
        """Single step of GRU or No-RNN. Returns h_next [B, G]."""
        G = self.gru_h
        if self.rnn_type == "none":
            return torch.zeros((gi_t.shape[0], G), dtype=gi_t.dtype, device=gi_t.device)
        gh_t = self.gru_hh(h_prev)
        r = torch.sigmoid(gi_t[:, :G] + gh_t[:, :G])
        zg = torch.sigmoid(gi_t[:, G : 2 * G] + gh_t[:, G : 2 * G])
        n = torch.tanh(gi_t[:, 2 * G :] + r * gh_t[:, 2 * G :])
        return (1.0 - zg) * n + zg * h_prev

    def step_flight(self, obs: torch.Tensor, h_prev: torch.Tensor, intent_idx: torch.Tensor | None = None):
        if self.target_pointer:
            z, core_emb, ship_emb = self.encode_trunk(obs, return_target_ctx=True)
        else:
            z = self.encode_trunk(obs)
            core_emb = ship_emb = None
        z_in = bl_sign_in(z, self.training) if self.bl_sign else z
        h1 = self._trunk_norm_act(self.fc1(z_in))
        h1_in = bl_sign_in(h1, self.training) if self.bl_sign else h1
        if self.rnn_type == "none":
            h_next = torch.zeros((obs.shape[0], self.gru_h), dtype=obs.dtype, device=obs.device)
        else:
            gi = self.gru_ih(h1_in)
            h_next = self._rnn_step(gi, h_prev)
        h_next_in = bl_sign_in(h_next, self.training) if self.bl_sign else h_next
        h_out = self._run_trunk_blocks(h1, h1_in, h_next_in)
        logits, int_logits = self._eval_flight_head(h_out, h_next, obs[:, :self.core_dim], intent_idx)
        self._last_h3 = h_out
        self._last_tgt_logits = (
            self._compute_target_logits(obs, h_next, core_emb, ship_emb)
            if (self.target_pointer and core_emb is not None and ship_emb is not None)
            else None
        )
        return logits, int_logits, h_next, z

    def forward_flight_seq(
        self,
        obs_seq: torch.Tensor,
        new_ep_seq: torch.Tensor,
        h0: torch.Tensor,
        intent_seq: torch.Tensor | None = None,
        burn_in: int = 0,
        return_h3: bool = False,
        return_tgt: bool = False,
    ):
        """Vectorized batched sequence forward: encodes [B*T] in ONE pass, skips post-GRU trunk in burn_in!"""
        B, T_tot, O = obs_seq.shape
        G = self.gru_h
        h_cur = h0
        if burn_in > 0 and self.rnn_type != "none":
            with torch.no_grad():
                obs_bi = obs_seq[:, :burn_in].reshape(B * burn_in, O)
                z_bi = self.encode_trunk(obs_bi)
                h1_bi = self._trunk_norm_act(self.fc1(z_bi))
                gi_bi = self.gru_ih(h1_bi).view(B, burn_in, 3 * G)
                for t in range(burn_in):
                    h_cur = h_cur * (1.0 - new_ep_seq[:, t : t + 1])
                    h_cur = self._rnn_step(gi_bi[:, t], h_cur)
            h_cur = h_cur.detach()

        T = T_tot - burn_in
        obs_act = obs_seq[:, burn_in:].reshape(B * T, O)
        morris_ls = self.morris_layers()
        for l in morris_ls:
            l.grad_accum_time_scale = float(T)
        try:
            if self.target_pointer:
                z_flat, core_emb_flat, ship_emb_flat = self.encode_trunk(obs_act, return_target_ctx=True)
            else:
                z_flat = self.encode_trunk(obs_act)
                core_emb_flat = ship_emb_flat = None
            z_in = bl_sign_in(z_flat, self.training) if self.bl_sign else z_flat
            h1_flat = self._trunk_norm_act(self.fc1(z_in))
            h1_in = bl_sign_in(h1_flat, self.training) if self.bl_sign else h1_flat
            if self.rnn_type == "none":
                hs = torch.zeros((B, T, G), dtype=obs_seq.dtype, device=obs_seq.device)
            else:
                gi_all = self.gru_ih(h1_in).view(B, T, 3 * G)
                hs_list = []
                for t in range(T):
                    h_cur = h_cur * (1.0 - new_ep_seq[:, burn_in + t : burn_in + t + 1])
                    h_cur = self._rnn_step(gi_all[:, t], h_cur)
                    hs_list.append(h_cur)
                hs = torch.stack(hs_list, 1)  # [B, T, G]
            hs_flat = hs.reshape(B * T, G)
            hs_in = bl_sign_in(hs_flat, self.training) if self.bl_sign else hs_flat

            h3_flat = self._run_trunk_blocks(h1_flat, h1_in, hs_in)
        finally:
            for l in morris_ls:
                l.grad_accum_time_scale = 1.0

        core_flat = obs_act[:, :self.core_dim]
        it_flat = intent_seq[:, burn_in:].reshape(B * T) if (intent_seq is not None and not self.dual_router) else None
        logits_flat, int_logits_flat = self._eval_flight_head(h3_flat, hs_flat, core_flat, it_flat)
        tgt_logits = (
            self._compute_target_logits(obs_act, hs_flat, core_emb_flat, ship_emb_flat).view(B, T, UNIFIED_MAX_SHIPS + 1)
            if (self.target_pointer and core_emb_flat is not None and ship_emb_flat is not None)
            else None
        )

        logits = logits_flat.view(B, T, self.flight_act_dim)
        ilg = int_logits_flat.view(B, T, UNIFIED_INTENT_DIM) if int_logits_flat is not None else None
        zs = z_flat.view(B, T, -1)
        if return_h3 and return_tgt:
            return logits, ilg, hs, zs, h3_flat.view(B, T, self.res_h), tgt_logits
        if return_h3:
            return logits, ilg, hs, zs, h3_flat.view(B, T, self.res_h)
        if return_tgt:
            return logits, ilg, hs, zs, tgt_logits
        return logits, ilg, hs, zs

    def dock_logit(self, h: torch.Tensor, dock_obs: torch.Tensor) -> torch.Tensor:
        x = torch.cat([h, dock_obs], dim=-1)
        return self.d2(F.silu(self.d1(x))).squeeze(-1)

    def shop_logits(self, h: torch.Tensor, cand_feats: torch.Tensor) -> torch.Tensor:
        """h: [N, G], cand_feats: [N, C, 18] -> logits: [N, C]."""
        N, C, _ = cand_feats.shape
        h_exp = h.unsqueeze(1).expand(N, C, self.gru_h)
        x = torch.cat([h_exp, cand_feats], dim=-1)
        return self.sh2(F.silu(self.sh1(x))).squeeze(-1)

    def value_space_raw(self, z: torch.Tensor, h: torch.Tensor, phase_oh: torch.Tensor | None = None) -> torch.Tensor:
        parts = [z.detach(), h.detach()]
        if self.use_phase_critic:
            if phase_oh is None:
                phase_oh = z.new_zeros((z.shape[0], 4))
            parts.append(phase_oh)
        v0 = rms_norm_silu(self.v_in(torch.cat(parts, dim=-1)))
        return self.v_out(v0 + rms_norm_silu(self.v_r1(v0)))

    def value_space(self, z: torch.Tensor, h: torch.Tensor, phase_oh: torch.Tensor | None = None) -> torch.Tensor:
        raw = self.value_space_raw(z, h, phase_oh)
        if self.hl_codec is not None:
            K = self.hl_codec.num_bins
            return self.hl_codec.expected_value(raw[:, :K])
        return raw[:, 0]

    def value_space_dual(self, z: torch.Tensor, h: torch.Tensor, phase_oh: torch.Tensor | None = None) -> tuple[torch.Tensor, torch.Tensor]:
        raw = self.value_space_raw(z, h, phase_oh)
        if self.hl_codec is not None:
            K = self.hl_codec.num_bins
            vf = self.hl_codec.expected_value(raw[:, :K])
            vs = self.hl_codec.expected_value(raw[:, K : 2 * K]) if self.dtvb_smdp else vf
            return vf, vs
        vf = raw[:, 0]
        vs = raw[:, 1] if self.dtvb_smdp else vf
        return vf, vs

    def value_space_loss(
        self,
        z: torch.Tensor,
        h: torch.Tensor,
        ret_fast: torch.Tensor,
        ret_slow: torch.Tensor | None = None,
        phase_oh: torch.Tensor | None = None,
    ) -> torch.Tensor:
        raw = self.value_space_raw(z, h, phase_oh)
        if self.hl_codec is not None:
            K = self.hl_codec.num_bins
            loss = self.hl_codec.loss(raw[:, :K], ret_fast)
            if self.dtvb_smdp and ret_slow is not None:
                loss = loss + 0.5 * self.hl_codec.loss(raw[:, K : 2 * K], ret_slow)
            return loss
        loss = F.mse_loss(raw[:, 0], ret_fast.reshape(-1))
        if self.dtvb_smdp and ret_slow is not None:
            loss = loss + 0.5 * F.mse_loss(raw[:, 1], ret_slow.reshape(-1))
        return loss

    def value_dock_raw(self, h: torch.Tensor, dock_obs: torch.Tensor) -> torch.Tensor:
        v0 = rms_norm_silu(self.vd_in(torch.cat([h.detach(), dock_obs], dim=-1)))
        return self.vd_out(v0)

    def value_dock(self, h: torch.Tensor, dock_obs: torch.Tensor) -> torch.Tensor:
        raw = self.value_dock_raw(h, dock_obs)
        if self.hl_codec is not None:
            return self.hl_codec.expected_value(raw)
        return raw.squeeze(-1)

    def value_dock_loss(self, h: torch.Tensor, dock_obs: torch.Tensor, targets: torch.Tensor) -> torch.Tensor:
        raw = self.value_dock_raw(h, dock_obs)
        if self.hl_codec is not None:
            return self.hl_codec.loss(raw, targets)
        return F.mse_loss(raw.squeeze(-1), targets)

    def value_shop_raw(self, h: torch.Tensor, cand_feats: torch.Tensor, sh_msk: torch.Tensor, phase_oh: torch.Tensor | None = None) -> torch.Tensor:
        mf = sh_msk.unsqueeze(-1).float()
        c_mean = (cand_feats * mf).sum(dim=1) / mf.sum(dim=1).clamp(min=1.0)
        c_max = cand_feats.masked_fill(~sh_msk.unsqueeze(-1), -1e9).max(dim=1).values
        parts = [h.detach(), c_mean, c_max]
        if self.use_phase_critic:
            parts.append(phase_oh if phase_oh is not None else h.new_zeros((h.shape[0], 4)))
        v0 = rms_norm_silu(self.vsh_in(torch.cat(parts, dim=-1)))
        return self.vsh_out(v0)

    def value_shop(self, h: torch.Tensor, cand_feats: torch.Tensor, sh_msk: torch.Tensor, phase_oh: torch.Tensor | None = None) -> torch.Tensor:
        raw = self.value_shop_raw(h, cand_feats, sh_msk, phase_oh)
        if self.hl_codec is not None:
            return self.hl_codec.expected_value(raw)
        return raw.squeeze(-1)

    def value_shop_loss(self, h: torch.Tensor, cand_feats: torch.Tensor, sh_msk: torch.Tensor, targets: torch.Tensor, phase_oh: torch.Tensor | None = None) -> torch.Tensor:
        raw = self.value_shop_raw(h, cand_feats, sh_msk, phase_oh)
        if self.hl_codec is not None:
            return self.hl_codec.loss(raw, targets)
        return F.mse_loss(raw.squeeze(-1), targets)

    def clamp_morris_scales(
        self,
        min_scale: float = 0.015,
        max_scale: float = 24.0,
        max_median_ratio: float | None = None,
    ):
        with torch.no_grad():
            for layer in self.morris_layers():
                layer.clamp_scale(min_scale=min_scale, max_scale=max_scale, max_median_ratio=max_median_ratio)

    @torch.no_grad()
    def reset_all_critics(self) -> None:
        for lin in (self.v_in, self.v_r1, self.vd_in, self.vsh_in):
            lin.reset_parameters()
        for lin in (self.v_out, self.vd_out, self.vsh_out):
            if self.hl_gauss:
                nn.init.normal_(lin.weight, std=0.02)
                nn.init.zeros_(lin.bias)
            else:
                lin.reset_parameters()
        if self.v_aux is not None:
            if isinstance(self.v_aux, PureBitLinear):
                self.v_aux.init_random_counters(init_conf_scale=0.03)
                self.v_aux.scale.mul_(0.10)
                if self.v_aux.bias is not None:
                    nn.init.zeros_(self.v_aux.bias)
            elif self.hl_gauss:
                nn.init.normal_(self.v_aux.weight, std=0.02)
                nn.init.zeros_(self.v_aux.bias)
            else:
                self.v_aux.reset_parameters()

    @torch.no_grad()
    def reset_shop_critic(self) -> None:
        self.vsh_in.reset_parameters()
        if self.hl_gauss:
            nn.init.normal_(self.vsh_out.weight, std=0.02)
            nn.init.zeros_(self.vsh_out.bias)
        else:
            self.vsh_out.reset_parameters()

    def export_w1a1_json(self, path: Path, meta: dict[str, Any]) -> int:
        def q16(t: torch.Tensor):
            arr = t.detach().cpu().numpy().astype(np.float32).ravel()
            mx = float(np.max(np.abs(arr)))
            sc = mx / 32767.0 if mx > 1e-8 else 1e-8
            return base64.b64encode(np.clip(np.round(arr / sc), -32767, 32767).astype("<i2").tobytes()).decode("ascii"), round(sc, 10)

        def pack_bin(layer: PureBitLinear):
            w_int = layer.w_int.detach().cpu().numpy()
            out_d, in_d = w_int.shape
            words = math.ceil(in_d / 32)
            pad_cols = words * 32 - in_d
            bits = (w_int > 0).astype(np.uint8)
            if pad_cols > 0:
                bits = np.pad(bits, ((0, 0), (0, pad_cols)), mode="constant", constant_values=0)
            packed = np.ascontiguousarray(np.packbits(bits, axis=1, bitorder="little").view("<u4"))
            alpha = [round(float(x), 6) for x in layer.scale.detach().cpu().numpy().ravel()]
            return base64.b64encode(packed.tobytes()).decode("ascii"), alpha

        r4 = lambda t: [round(float(x), 5) for x in t.detach().cpu().numpy().ravel()]

        s1, sc_s1 = q16(self.s1.weight); s2, sc_s2 = q16(self.s2.weight)
        p1, sc_p1 = q16(self.p1.weight); p2, sc_p2 = q16(self.p2.weight)
        a1, sc_a1 = q16(self.a1.weight); a2, sc_a2 = q16(self.a2.weight)
        o1, sc_o1 = q16(self.o1.weight); o2, sc_o2 = q16(self.o2.weight)
        pl1, sc_pl1 = q16(self.pl1.weight); pl2, sc_pl2 = q16(self.pl2.weight)
        radw, sc_rad = q16(self.rad_conv.weight)
        cew, sc_ce = q16(self.core_enc.weight)

        w1b, w1a = pack_bin(self.fc1)
        wgib, wgia = pack_bin(self.gru_ih)
        wgh, sc_wgh = q16(self.gru_hh.weight)
        w2b, w2a = pack_bin(self.fc2)
        wgb, wga = pack_bin(self.fc_g)
        w2bb, w2ba = pack_bin(self.fc2b)
        w2cb, w2ca = pack_bin(self.fc2c) if self.fc2c is not None else (None, None)
        w2db, w2da = pack_bin(self.fc2d) if self.fc2d is not None else (None, None)

        extra_v14: dict[str, Any] = {}
        if self.post_center_norm:
            extra_v14["postCenterNorm"] = True
        if self.trunk_softcap > 0.0:
            extra_v14["trunkSoftcap"] = round(float(self.trunk_softcap), 4)
        if self.fc2d is not None and w2db is not None and w2da is not None:
            extra_v14["w2dBin"] = w2db
            extra_v14["w2dAlpha"] = w2da
            extra_v14["b2d"] = r4(self.fc2d.bias)
        if self.attn_res and self.attn_res_q is not None and self.attn_res_b is not None:
            aq, sc_aq = q16(self.attn_res_q)
            extra_v14["hasAttnRes"] = True
            extra_v14["attnResSites"] = self.attn_res_sites
            extra_v14["scaleAttnResQ"] = sc_aq
            extra_v14["attnResQ"] = aq
            extra_v14["attnResB"] = [round(float(x), 5) for p in self.attn_res_b for x in p.detach().cpu().numpy().ravel()]
        if self.target_pointer and self.tgt_qg is not None and self.tgt_qe is not None and self.tgt_none is not None:
            tqg, sc_tqg = q16(self.tgt_qg.weight)
            tqe, sc_tqe = q16(self.tgt_qe.weight)
            extra_v14["hasTargetPointer"] = True
            extra_v14["scaleWTgtQg"] = sc_tqg
            extra_v14["wTgtQg"] = tqg
            extra_v14["scaleWTgtQe"] = sc_tqe
            extra_v14["wTgtQe"] = tqe
            extra_v14["wTgtNone"] = r4(self.tgt_none.weight)
            extra_v14["bTgtNone"] = round(float(self.tgt_none.bias.item()), 5)

        if self.dual_router and self.nav_h is not None and self.nav_g is not None and self.nav_core is not None and self.tac_h is not None and self.tac_g is not None and self.tac_core is not None:
            wnh, sc_wnh = q16(self.nav_h.weight)
            wng, sc_wng = q16(self.nav_g.weight)
            wnc, sc_wnc = q16(self.nav_core.weight)
            wth, sc_wth = q16(self.tac_h.weight)
            wtg, sc_wtg = q16(self.tac_g.weight)
            wtc, sc_wtc = q16(self.tac_core.weight)
            head0_payload = {
                "hasDualRouter": True,
                "routerTau": round(float(self.router_tau), 5),
                "scaleWNavH": sc_wnh, "wNavH": wnh,
                "scaleWNavG": sc_wng, "wNavG": wng,
                "scaleWNavCore": sc_wnc, "wNavCore": wnc,
                "bNav": r4(self.nav_h.bias),
                "scaleWTacH": sc_wth, "wTacH": wth,
                "scaleWTacG": sc_wtg, "wTacG": wtg,
                "scaleWTacCore": sc_wtc, "wTacCore": wtc,
                "bTac": r4(self.tac_h.bias),
                "wIntFlightBias": r4(self.int_flight_bias),
            }
        else:
            assert self.int_h is not None and self.int_g is not None and self.int_core is not None and self.int_gate is not None and self.int_shift is not None
            wih, sc_wih = q16(self.int_h.weight)
            wig, sc_wig = q16(self.int_g.weight)
            wic, sc_wic = q16(self.int_core.weight)
            wigate, sc_wigate = q16(self.int_gate)
            wishift, sc_wishift = q16(self.int_shift)
            head0_payload = {
                "hasIntentHead": True,
                "scaleWIntH": sc_wih, "wIntH": wih,
                "scaleWIntG": sc_wig, "wIntG": wig,
                "scaleWIntCore": sc_wic, "wIntCore": wic,
                "bInt": r4(self.int_h.bias),
                "scaleWIntGate": sc_wigate, "wIntGate": wigate,
                "scaleWIntShift": sc_wishift, "wIntShift": wishift,
                "wIntFlightBias": r4(self.int_flight_bias),
            }

        wfl, sc_wfl = q16(self.fc_flight.weight)
        wgout, sc_wgout = q16(self.fc_g_out.weight)
        wskip, sc_wskip = q16(self.fc_skip)

        wd1, sc_wd1 = q16(self.d1.weight)
        wsh1, sc_wsh1 = q16(self.sh1.weight)

        payload = {
            "version": 14 if (self.post_center_norm or self.attn_res or self.dual_router or self.target_pointer) else (12 if self.v12 else 1),
            "trained": True,
            "arch": "unified_ffa_w1a1_v1",
            "obsDim": self.obs_dim,
            "resH": self.res_h,
            "gruDim": self.gru_h,
            **({"rnnType": self.rnn_type} if self.rnn_type != "gru" else {}),
            "flightActDim": self.flight_act_dim,
            "dockDim": UNIFIED_DOCK_DIM,
            "dockH": self.dock_h,
            "shopDim": self.shop_dim,
            "shopH": self.shop_h,
            "encBits": 16,

            "scaleS1": sc_s1, "s1": s1, "sb1": r4(self.s1.bias),
            "scaleS2": sc_s2, "s2": s2, "sb2": r4(self.s2.bias),
            "sa": r4(self.sa.weight), "sab": r4(self.sa.bias),

            "scaleP1": sc_p1, "p1": p1, "pb1": r4(self.p1.bias),
            "scaleP2": sc_p2, "p2": p2, "pb2": r4(self.p2.bias),
            "pa": r4(self.pa.weight), "pab": r4(self.pa.bias),

            "scaleA1": sc_a1, "a1": a1, "ab1": r4(self.a1.bias),
            "scaleA2": sc_a2, "a2": a2, "ab2": r4(self.a2.bias),
            "aa": r4(self.aa.weight), "aab": round(float(self.aa.bias.item()), 5),

            "scaleO1": sc_o1, "o1": o1, "ob1": r4(self.o1.bias),
            "scaleO2": sc_o2, "o2": o2, "ob2": r4(self.o2.bias),
            "oa": r4(self.oa.weight), "oab": round(float(self.oa.bias.item()), 5),

            "scalePl1": sc_pl1, "pl1": pl1, "plb1": r4(self.pl1.bias),
            "scalePl2": sc_pl2, "pl2": pl2, "plb2": r4(self.pl2.bias),
            "pla": r4(self.pla.weight), "plab": round(float(self.pla.bias.item()), 5),

            "scaleRad": sc_rad, "radW": radw, "radB": r4(self.rad_conv.bias),
            "scaleCoreEnc": sc_ce, "coreEncW": cew, "coreEncB": r4(self.core_enc.bias),
            **({"signedEnc": True, "zBias": r4(self.z_bias)} if self.signed_enc and self.z_bias is not None else {}),

            "w1Bin": w1b, "w1Alpha": w1a, "b1": r4(self.fc1.bias),
            "wGiBin": wgib, "wGiAlpha": wgia, "bGi": r4(self.gru_ih.bias),
            "scaleWgh": sc_wgh, "wGh": wgh, "bGh": r4(self.gru_hh.bias),
            "w2Bin": w2b, "w2Alpha": w2a, "b2": r4(self.fc2.bias),
            "wGBin": wgb, "wGAlpha": wga,
            "w2bBin": w2bb, "w2bAlpha": w2ba, "b2b": r4(self.fc2b.bias),
            **({"w2cBin": w2cb, "w2cAlpha": w2ca, "b2c": r4(self.fc2c.bias)} if self.fc2c is not None else {}),
            **extra_v14,
            **head0_payload,

            "scaleWFlight": sc_wfl, "wFlight": wfl, "bFlight": r4(self.fc_flight.bias),
            "scaleWGOut": sc_wgout, "wGOut": wgout,
            "scaleWSkip": sc_wskip, "wSkip": wskip,

            "scaleWD1": sc_wd1, "wD1": wd1, "bD1": r4(self.d1.bias),
            "wD2": r4(self.d2.weight), "bD2": round(float(self.d2.bias.item()), 4),

            "scaleWSh1": sc_wsh1, "wSh1": wsh1, "bSh1": r4(self.sh1.bias),
            "wSh2": r4(self.sh2.weight), "bSh2": round(float(self.sh2.bias.item()), 4),

            "meta": meta,
        }
        path.parent.mkdir(parents=True, exist_ok=True)
        txt = json.dumps(payload, separators=(",", ":"))
        path.write_text(txt)
        return len(txt.encode("utf-8"))


# ── Fast Binary Dataset Loader ──────────────────────────────────────────────

def dataset_strides(
    gru_h: int,
    obs_dim: int = UNIFIED_OBS_DIM,
    act_dim: int = UNIFIED_FLIGHT_ACT_DIM,
    shop_dim: int = UNIFIED_SHOP_DIM,
    max_shop_cands: int = MAX_SHOP_CANDS,
    fmt_ver: int = 1,
) -> tuple[int, int, int, int]:
    fl_tail = obs_dim + gru_h + 2 * act_dim
    fl_stride = fl_tail + (8 if fmt_ver >= 2 else 6)
    dk_stride = gru_h + UNIFIED_DOCK_DIM + 6
    sh_stride = gru_h + max_shop_cands * shop_dim + 8
    return fl_tail, fl_stride, dk_stride, sh_stride


def read_binary_dataset(bin_path: Path):
    raw = bin_path.read_bytes()
    hdr = np.frombuffer(raw, dtype="<i4", count=10, offset=0)
    assert int(hdr[0]) == BIN_MAGIC, f"Bad magic in {bin_path}: {hex(int(hdr[0]))}"
    fmt_ver = int(hdr[1])
    flight_n, dock_n, shop_n = int(hdr[2]), int(hdr[3]), int(hdr[4])
    obs_dim = int(hdr[5]) if int(hdr[5]) > 0 else UNIFIED_OBS_DIM
    gru_h = int(hdr[6]) if int(hdr[6]) > 0 else UNIFIED_GRU_H
    act_dim = int(hdr[7]) if int(hdr[7]) > 0 else UNIFIED_FLIGHT_ACT_DIM
    shop_dim = int(hdr[9]) if int(hdr[9]) > 0 else UNIFIED_SHOP_DIM
    # Backward-compatible header[8]: legacy wrote DOCK_WAIT_OBS_DIM=12, v12 writes MAX_SHOP_CANDS (16 or 24)
    max_shop_cands = int(hdr[8]) if int(hdr[8]) >= 16 else MAX_SHOP_CANDS
    _, fl_stride, dk_stride, sh_stride = dataset_strides(gru_h, obs_dim, act_dim, shop_dim, max_shop_cands, fmt_ver=fmt_ver)
    if fmt_ver == 3:
        obs_bytes_raw = flight_n * obs_dim * 2
        obs_bytes_aligned = (obs_bytes_raw + 3) & ~3
        fl_tail_stride = fl_stride - obs_dim
        obs_f16 = np.frombuffer(raw, dtype="<f2", count=flight_n * obs_dim, offset=40).reshape(flight_n, obs_dim) if flight_n > 0 else np.zeros((0, obs_dim), dtype=np.float16)
        f32 = np.frombuffer(raw, dtype="<f4", offset=40 + obs_bytes_aligned)
        off = 0
        fl_tail = f32[off : off + flight_n * fl_tail_stride].reshape(flight_n, fl_tail_stride) if flight_n > 0 else np.zeros((0, fl_tail_stride), dtype=np.float32)
        off += flight_n * fl_tail_stride
        fl = np.empty((flight_n, fl_stride), dtype=np.float32)
        if flight_n > 0:
            fl[:, :obs_dim] = obs_f16
            fl[:, obs_dim:] = fl_tail
        dk = f32[off : off + dock_n * dk_stride].reshape(dock_n, dk_stride).copy() if dock_n > 0 else np.zeros((0, dk_stride), dtype=np.float32)
        off += dock_n * dk_stride
        sh = f32[off : off + shop_n * sh_stride].reshape(shop_n, sh_stride).copy() if shop_n > 0 else np.zeros((0, sh_stride), dtype=np.float32)
        return fl, dk, sh
    f32 = np.frombuffer(raw, dtype="<f4", offset=40)
    off = 0
    fl = f32[off : off + flight_n * fl_stride].reshape(flight_n, fl_stride).copy() if flight_n > 0 else np.zeros((0, fl_stride), dtype=np.float32)
    off += flight_n * fl_stride
    dk = f32[off : off + dock_n * dk_stride].reshape(dock_n, dk_stride).copy() if dock_n > 0 else np.zeros((0, dk_stride), dtype=np.float32)
    off += dock_n * dk_stride
    sh = f32[off : off + shop_n * sh_stride].reshape(shop_n, sh_stride).copy() if shop_n > 0 else np.zeros((0, sh_stride), dtype=np.float32)
    return fl, dk, sh


def read_binary_dataset_split(bin_path: Path):
    """Fast zero-upcast binary reader: keeps flight_obs in float16 (2x less RAM & PCIe!) and tail/dock/shop in float32."""
    raw = bin_path.read_bytes()
    hdr = np.frombuffer(raw, dtype="<i4", count=10, offset=0)
    assert int(hdr[0]) == BIN_MAGIC, f"Bad magic in {bin_path}: {hex(int(hdr[0]))}"
    fmt_ver = int(hdr[1])
    flight_n, dock_n, shop_n = int(hdr[2]), int(hdr[3]), int(hdr[4])
    obs_dim = int(hdr[5]) if int(hdr[5]) > 0 else UNIFIED_OBS_DIM
    gru_h = int(hdr[6]) if int(hdr[6]) > 0 else UNIFIED_GRU_H
    act_dim = int(hdr[7]) if int(hdr[7]) > 0 else UNIFIED_FLIGHT_ACT_DIM
    shop_dim = int(hdr[9]) if int(hdr[9]) > 0 else UNIFIED_SHOP_DIM
    max_shop_cands = int(hdr[8]) if int(hdr[8]) >= 16 else MAX_SHOP_CANDS
    _, fl_stride, dk_stride, sh_stride = dataset_strides(gru_h, obs_dim, act_dim, shop_dim, max_shop_cands, fmt_ver=fmt_ver)
    fl_tail_stride = fl_stride - obs_dim
    if fmt_ver == 3:
        obs_bytes_raw = flight_n * obs_dim * 2
        obs_bytes_aligned = (obs_bytes_raw + 3) & ~3
        fl_obs = np.frombuffer(raw, dtype="<f2", count=flight_n * obs_dim, offset=40).reshape(flight_n, obs_dim).copy() if flight_n > 0 else np.zeros((0, obs_dim), dtype=np.float16)
        f32 = np.frombuffer(raw, dtype="<f4", offset=40 + obs_bytes_aligned)
        off = 0
        fl_tail = f32[off : off + flight_n * fl_tail_stride].reshape(flight_n, fl_tail_stride).copy() if flight_n > 0 else np.zeros((0, fl_tail_stride), dtype=np.float32)
        off += flight_n * fl_tail_stride
        dk = f32[off : off + dock_n * dk_stride].reshape(dock_n, dk_stride).copy() if dock_n > 0 else np.zeros((0, dk_stride), dtype=np.float32)
        off += dock_n * dk_stride
        sh = f32[off : off + shop_n * sh_stride].reshape(shop_n, sh_stride).copy() if shop_n > 0 else np.zeros((0, sh_stride), dtype=np.float32)
        return fl_obs, fl_tail, dk, sh
    f32 = np.frombuffer(raw, dtype="<f4", offset=40)
    off = 0
    fl = f32[off : off + flight_n * fl_stride].reshape(flight_n, fl_stride) if flight_n > 0 else np.zeros((0, fl_stride), dtype=np.float32)
    off += flight_n * fl_stride
    fl_obs = fl[:, :obs_dim].astype(np.float16, copy=True) if flight_n > 0 else np.zeros((0, obs_dim), dtype=np.float16)
    fl_tail = np.ascontiguousarray(fl[:, obs_dim:], dtype=np.float32) if flight_n > 0 else np.zeros((0, fl_tail_stride), dtype=np.float32)
    dk = f32[off : off + dock_n * dk_stride].reshape(dock_n, dk_stride).copy() if dock_n > 0 else np.zeros((0, dk_stride), dtype=np.float32)
    off += dock_n * dk_stride
    sh = f32[off : off + shop_n * sh_stride].reshape(shop_n, sh_stride).copy() if shop_n > 0 else np.zeros((0, sh_stride), dtype=np.float32)
    return fl_obs, fl_tail, dk, sh


# ── Parallel Bun Worker Pool ────────────────────────────────────────────────

class UnifiedWorkerPool:
    def __init__(self, n_workers: int):
        self.n_workers = n_workers
        self.procs = [
            subprocess.Popen(
                ["bun", str(WORKER_JS)],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                cwd=str(REPO_ROOT),
                text=True,
                bufsize=1,
            )
            for _ in range(n_workers)
        ]
        self.executor = ThreadPoolExecutor(max_workers=n_workers)

    def _call(self, idx: int, req: dict[str, Any]) -> dict[str, Any]:
        p = self.procs[idx]
        assert p.stdin is not None and p.stdout is not None
        p.stdin.write(json.dumps(req) + "\n")
        p.stdin.flush()
        line = p.stdout.readline()
        if not line:
            err = p.stderr.read() if p.stderr else ""
            raise RuntimeError(f"Worker {idx} EOF. stderr: {err}")
        res = json.loads(line)
        if not res.get("ok"):
            raise RuntimeError(f"Worker {idx} error: {res.get('error')}")
        return res

    def map_requests(self, requests: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """Dynamic work-stealing dispatch (longest-duration jobs first -> zero straggler idle!)."""
        n_req = len(requests)
        if n_req == 0:
            return []
        results: list[dict[str, Any]] = [None] * n_req  # type: ignore[list-item]
        # Schedule longest rollouts first (LPT rule minimizes makespan on heterogeneous phases!)
        order = sorted(range(n_req), key=lambda i: float(requests[i].get("durationSec", 0)), reverse=True)
        q: queue.Queue[int] = queue.Queue()
        for idx_r in order:
            q.put(idx_r)

        def _worker_loop(worker_idx: int) -> None:
            while True:
                try:
                    req_idx = q.get_nowait()
                except queue.Empty:
                    return
                results[req_idx] = self._call(worker_idx, requests[req_idx])

        n_active = min(self.n_workers, n_req)
        futs = [self.executor.submit(_worker_loop, w_i) for w_i in range(n_active)]
        for f in futs:
            f.result()
        return results

    def close(self):
        for p in self.procs:
            try:
                if p.stdin:
                    p.stdin.write('{"cmd":"quit"}\n')
                    p.stdin.flush()
                p.wait(timeout=3)
            except Exception:
                p.kill()
        self.executor.shutdown(wait=False)


# ── Continuous-Time GAE & Unified-Timeline Credit Assignment ────────────────

def compute_continuous_time_gae_and_returns(
    fl: np.ndarray,
    dk: np.ndarray,
    sh: np.ndarray,
    values_space: np.ndarray,
    gru_h: int = UNIFIED_GRU_H,
    obs_dim: int = UNIFIED_OBS_DIM,
    act_dim: int = UNIFIED_FLIGHT_ACT_DIM,
    shop_dim: int = UNIFIED_SHOP_DIM,
    max_shop_cands: int = MAX_SHOP_CANDS,
    tau_flight: float = 25.0,
    tau_shop: float = 35.0,
    lam: float = 0.95,
):
    """Exact continuous-time GAE for Flight, plus unified post-dock returns for Dock & Shop!"""
    N = fl.shape[0]
    fl_tail, _, _, _ = dataset_strides(gru_h, obs_dim, act_dim, shop_dim, max_shop_cands)
    dk_rew_col = gru_h + UNIFIED_DOCK_DIM + 2
    dk_fidx_col = gru_h + UNIFIED_DOCK_DIM + 5
    sh_rew_col = gru_h + max_shop_cands * shop_dim + 3
    sh_fidx_col = gru_h + max_shop_cands * shop_dim + 6
    rews = fl[:, fl_tail + 0]
    dts = np.clip(fl[:, fl_tail + 1], 0.05, 30.0)
    dones = fl[:, fl_tail + 2]
    is_new = fl[:, fl_tail + 3]

    adv = np.zeros(N, dtype=np.float32)
    ret = np.zeros(N, dtype=np.float32)
    fwd_ret_flight = np.zeros(N, dtype=np.float32)
    fwd_ret_shop = np.zeros(N, dtype=np.float32)

    gae = 0.0
    g_fl = 0.0
    g_sh = 0.0
    for i in range(N - 1, -1, -1):
        not_term = 1.0 - dones[i]
        # Break bootstrap across episode boundary (next index starts a new ep or is out of bounds)
        has_next = (i + 1 < N) and (is_new[i + 1] < 0.5)
        cont = not_term if has_next else 0.0
        dt_next = float(dts[i + 1]) if has_next else 0.05
        gamma_fl = math.exp(-dt_next / tau_flight) if cont > 0.5 else 0.0
        gamma_sh = math.exp(-dt_next / tau_shop) if cont > 0.5 else 0.0

        next_v = float(values_space[i + 1]) if cont > 0.5 else 0.0
        delta = float(rews[i]) + gamma_fl * next_v - float(values_space[i])
        gae = delta + gamma_fl * lam * gae
        adv[i] = gae
        ret[i] = gae + float(values_space[i])

        g_fl = float(rews[i]) + gamma_fl * g_fl
        g_sh = float(rews[i]) + gamma_sh * g_sh
        fwd_ret_flight[i] = g_fl
        fwd_ret_shop[i] = g_sh

    # Dock return: exact stay-time exponential discount + anti-AFK-to-end penalty!
    # Consecutive dock ticks sharing the same f_idx represent a single docked stay;
    # waiting longer delays post-undock rewards by exp(-wait_sec / tau_flight), and
    # sitting docked until match end (no next flight step) gets penalized instead of
    # getting a free 0.0 escape from negative early-training combat returns!
    dk_ret = np.zeros(dk.shape[0], dtype=np.float32)
    last_j_for_fidx: dict[int, int] = {}
    for j in range(dk.shape[0]):
        last_j_for_fidx[int(dk[j, dk_fidx_col])] = j
    for j in range(dk.shape[0]):
        f_idx = int(dk[j, dk_fidx_col])
        imm = float(dk[j, dk_rew_col])
        if 0 <= f_idx + 1 < N and is_new[f_idx + 1] < 0.5:
            wait_sec = 0.5 * (last_j_for_fidx[f_idx] - j + 1)
            disc = math.exp(-wait_sec / tau_flight)
            dk_ret[j] = imm + disc * float(fwd_ret_flight[f_idx + 1])
        else:
            # Stayed docked until match end (never undocked!)
            dk_ret[j] = imm - 0.35

    # Shop return: exact per-decision immediate upgrade credit + continuous-time return of subsequent space play!
    sh_ret = np.zeros(sh.shape[0], dtype=np.float32)
    for j in range(sh.shape[0]):
        f_idx = int(sh[j, sh_fidx_col])
        imm_sh = float(sh[j, sh_rew_col])
        if 0 <= f_idx + 1 < N and is_new[f_idx + 1] < 0.5:
            sh_ret[j] = imm_sh + float(fwd_ret_shop[f_idx + 1])
        else:
            sh_ret[j] = imm_sh

    return adv, ret, dk_ret, sh_ret


# ── Phase 0: Sequential Imitation Distillation from Live 3-Brain Stack ──────

def run_phase0_distill(
    model: UnifiedFfaPureBitNet,
    pool: UnifiedWorkerPool,
    out_dir: Path,
    n_matches: int,
    duration_sec: int,
    epochs: int,
    seq_len: int,
    batch_seqs: int,
    lr_float: float,
    sr_morris: float,
    teacher_mode: str = "champion",
    teacher_weights: str = "",
    min_scale: float = 0.01,
):
    demo_dir = out_dir / "demos"
    demo_dir.mkdir(parents=True, exist_ok=True)
    bin_paths = [demo_dir / f"demo_m{m}.bin" for m in range(n_matches)]
    missing = [(m, p) for m, p in enumerate(bin_paths) if not p.exists()]
    if missing:
        t0 = time.time()
        reqs = [
            {
                "cmd": "record_demos",
                "seed": 1000 + m * 37,
                "durationSec": duration_sec,
                "outBinPath": str(p),
                "r224Fraction": 0.25,
                "teacherMode": teacher_mode,
                **({"teacherWeightsPath": teacher_weights} if teacher_weights else {}),
            }
            for m, p in missing
        ]
        res = pool.map_requests(reqs)
        tot_fl = sum(r["flightN"] for r in res)
        tot_dk = sum(r["dockN"] for r in res)
        tot_sh = sum(r["shopN"] for r in res)
        avg_sc = np.mean([r["stats"]["avgScore"] for r in res])
        avg_w = np.mean([r["stats"]["avgWorth"] for r in res])
        print(
            f"[Phase 0] Recorded {len(missing)} real-retail 16-bot Champion Stack demos in {time.time()-t0:.1f}s: "
            f"flight={tot_fl:,}, dock={tot_dk:,}, shop={tot_sh:,} | teacher avgScore={avg_sc:.1f}, avgWorth={avg_w/1000:.1f}k",
            flush=True,
        )

    fl_list, dk_list, sh_list = [], [], []
    base_fl = 0
    for p in bin_paths:
        fl, dk, sh = read_binary_dataset(p)
        if dk.shape[0] > 0:
            dk[:, 49] = np.where(dk[:, 49] >= 0, dk[:, 49] + base_fl, -1)
        if sh.shape[0] > 0:
            sh[:, 326] = np.where(sh[:, 326] >= 0, sh[:, 326] + base_fl, -1)
        fl_list.append(fl)
        dk_list.append(dk)
        sh_list.append(sh)
        base_fl += fl.shape[0]

    fl_all = np.concatenate(fl_list, axis=0)
    dk_all = np.concatenate(dk_list, axis=0)
    sh_all = np.concatenate(sh_list, axis=0)

    # Extract Flight tensors (+ exact teacher intent labels 0..4!)
    obs_all = fl_all[:, :UNIFIED_OBS_DIM]
    act_all = fl_all[:, UNIFIED_OBS_DIM + UNIFIED_GRU_H + UNIFIED_FLIGHT_ACT_DIM : UNIFIED_OBS_DIM + UNIFIED_GRU_H + 2 * UNIFIED_FLIGHT_ACT_DIM]
    new_ep_all = fl_all[:, FLIGHT_TAIL_OFF + 3]
    intent_all = np.clip(np.round(fl_all[:, FLIGHT_TAIL_OFF + 4]).astype(np.int64), 0, UNIFIED_INTENT_DIM - 1)

    # Build contiguous sequence windows [N_seq, seq_len] preserving GRU state!
    N = fl_all.shape[0]
    n_seq = N // seq_len
    use_n = n_seq * seq_len
    obs_seq = torch.from_numpy(obs_all[:use_n].reshape(n_seq, seq_len, UNIFIED_OBS_DIM))
    act_seq = torch.from_numpy(act_all[:use_n].reshape(n_seq, seq_len, UNIFIED_FLIGHT_ACT_DIM))
    new_seq = torch.from_numpy(new_ep_all[:use_n].reshape(n_seq, seq_len))
    int_seq = torch.from_numpy(intent_all[:use_n].reshape(n_seq, seq_len))

    int_counts = np.bincount(intent_all[:use_n], minlength=UNIFIED_INTENT_DIM)
    print(
        f"[Phase 0] Teacher intent dist [gather,haul,harv,atk,ret]: {int_counts.tolist()}",
        flush=True,
    )

    # Compute exact class-balance pos_weights for rare high-value actions (brake, fire_sec, land_or_harvest)
    pos_rates = act_all[:use_n, 1:].mean(axis=0)
    pos_weights = torch.tensor(
        [float(np.clip((1.0 - r) / max(r, 1e-3), 1.0, 12.0)) for r in pos_rates],
        dtype=torch.float32,
    )
    print(
        f"[Phase 0] Loaded {N:,} flight steps ({n_seq:,} seqs×{seq_len}), {dk_all.shape[0]:,} dock, {sh_all.shape[0]:,} shop | "
        f"posRates=[thr={pos_rates[0]:.3f}, brk={pos_rates[1]:.3f}, pri={pos_rates[2]:.3f}, sec={pos_rates[3]:.3f}, land={pos_rates[4]:.4f}] "
        f"posW={[round(float(x), 1) for x in pos_weights]}",
        flush=True,
    )

    dk_obs_t = torch.from_numpy(dk_all[:, UNIFIED_GRU_H : UNIFIED_GRU_H + UNIFIED_DOCK_DIM])
    dk_act_t = torch.from_numpy(dk_all[:, UNIFIED_GRU_H + UNIFIED_DOCK_DIM])
    dk_fidx = dk_all[:, 49].astype(np.int64)

    sh_cands_t = torch.from_numpy(sh_all[:, UNIFIED_GRU_H : UNIFIED_GRU_H + MAX_SHOP_CANDS * UNIFIED_SHOP_DIM].reshape(-1, MAX_SHOP_CANDS, UNIFIED_SHOP_DIM))
    sh_nc_t = torch.from_numpy(sh_all[:, 320].astype(np.int64))
    sh_act_t = torch.from_numpy(sh_all[:, 321].astype(np.int64))
    sh_fidx = sh_all[:, 326].astype(np.int64)

    # Separate float optimizer (encoders, scales, biases, heads) from Pure-BitNet Morris layers!
    morris_set = set(model.morris_layers())
    morris_int_ids = set()
    float_params = []
    for name, p in model.named_parameters():
        if not p.requires_grad:
            continue
        if name.startswith(("v_", "vd_", "vsh_")):
            continue
        float_params.append(p)
    opt = torch.optim.Adam(float_params, lr=lr_float)

    t0 = time.time()
    for ep in range(1, epochs + 1):
        perm = torch.randperm(n_seq)
        ep_loss = 0.0
        ep_turn_mae = 0.0
        ep_fl_acc = 0.0
        ep_int_acc = 0.0
        ep_dk_acc = 0.0
        ep_sh_acc = 0.0
        n_batches = 0

        # Refresh GRU hidden states for Dock/Shop indices every 4 epochs (super fast)
        if ep == 1 or ep % 4 == 0:
            with torch.no_grad():
                # Compute quick 1-step h from the flight obs right before docking (exact enough for warm start!)
                dk_h_t = torch.zeros((dk_obs_t.shape[0], model.gru_h), dtype=torch.float32)
                if dk_obs_t.shape[0] > 0:
                    valid_idx = np.clip(dk_fidx, 0, N - 1)
                    _, _, h_dk, _ = model.step_flight(torch.from_numpy(obs_all[valid_idx]), torch.zeros((len(valid_idx), model.gru_h)))
                    dk_h_t = h_dk
                sh_h_t = torch.zeros((sh_cands_t.shape[0], model.gru_h), dtype=torch.float32)
                if sh_cands_t.shape[0] > 0:
                    valid_idx = np.clip(sh_fidx, 0, N - 1)
                    _, _, h_sh, _ = model.step_flight(torch.from_numpy(obs_all[valid_idx]), torch.zeros((len(valid_idx), model.gru_h)))
                    sh_h_t = h_sh

        cur_sr = sr_morris * (0.4 + 0.6 * (1.0 - (ep - 1) / max(1, epochs)))
        cur_lr = lr_float * (0.25 + 0.75 * (1.0 - (ep - 1) / max(1, epochs)))
        for pg in opt.param_groups:
            pg["lr"] = cur_lr

        flips_ep = 0
        tot_w = sum(l.w_int.numel() for l in model.morris_layers())

        for start in range(0, n_seq, batch_seqs):
            idx = perm[start : start + batch_seqs]
            if idx.numel() < 8:
                continue
            B = idx.numel()
            ob = obs_seq[idx]
            ac = act_seq[idx]
            ne = new_seq[idx]
            it = int_seq[idx]
            h0 = torch.zeros((B, model.gru_h), dtype=torch.float32)

            opt.zero_grad()
            for l in model.morris_layers():
                l.clear_grad_accum()

            # Teacher-force intent into FiLM flight head (eliminates multimodal turn averaging!)
            # while simultaneously training Head 0 to predict intent!
            logits, int_logits, _, _ = model.forward_flight_seq(ob, ne, h0, it)
            turn_pred = torch.tanh(logits[:, :, 0])
            loss_turn = F.smooth_l1_loss(turn_pred, ac[:, :, 0], beta=0.15) * 2.5
            loss_bern = F.binary_cross_entropy_with_logits(
                logits[:, :, 1:], ac[:, :, 1:], pos_weight=pos_weights
            )
            loss_int = F.cross_entropy(int_logits.reshape(-1, UNIFIED_INTENT_DIM), it.reshape(-1))

            loss = loss_turn + loss_bern + 0.85 * loss_int

            # Jointly train Dock Head on a random slice of Dock demos
            if dk_obs_t.shape[0] > 0:
                dk_i = torch.randint(0, dk_obs_t.shape[0], (min(128, dk_obs_t.shape[0]),))
                dk_lg = model.dock_logit(dk_h_t[dk_i], dk_obs_t[dk_i])
                loss_dk = F.binary_cross_entropy_with_logits(dk_lg, dk_act_t[dk_i])
                loss = loss + 0.35 * loss_dk
                with torch.no_grad():
                    ep_dk_acc += float(((torch.sigmoid(dk_lg) >= 0.5).float() == dk_act_t[dk_i]).float().mean())

            # Jointly train Shopper Head on a random slice of Shop demos
            if sh_cands_t.shape[0] > 0:
                sh_i = torch.randint(0, sh_cands_t.shape[0], (min(128, sh_cands_t.shape[0]),))
                sh_lg = model.shop_logits(sh_h_t[sh_i], sh_cands_t[sh_i])
                c_rng = torch.arange(MAX_SHOP_CANDS).unsqueeze(0)
                sh_msk = c_rng < sh_nc_t[sh_i].unsqueeze(1)
                sh_lg = sh_lg.masked_fill(~sh_msk, -1e9)
                loss_sh = F.cross_entropy(sh_lg, sh_act_t[sh_i])
                loss = loss + 0.45 * loss_sh
                with torch.no_grad():
                    ep_sh_acc += float((sh_lg.argmax(dim=-1) == sh_act_t[sh_i]).float().mean())

            loss.backward()
            torch.nn.utils.clip_grad_norm_(float_params, 2.0)
            opt.step()

            # Zero-STE Morris commit (every minibatch during supervised distillation!)
            for l in model.morris_layers():
                fl_n, _ = l.commit_morris_step(step_rate=cur_sr)
                flips_ep += int(fl_n)
            model.clamp_morris_scales(min_scale)

            with torch.no_grad():
                ep_loss += float(loss.item())
                ep_turn_mae += float((turn_pred - ac[:, :, 0]).abs().mean())
                ep_fl_acc += float(((torch.sigmoid(logits[:, :, 1:]) >= 0.5).float() == ac[:, :, 1:]).float().mean())
                ep_int_acc += float((int_logits.argmax(dim=-1) == it).float().mean())
                n_batches += 1

        if ep == 1 or ep % 3 == 0 or ep == epochs:
            flip_pct = 100.0 * flips_ep / max(1, tot_w * n_batches)
            print(
                f"[Phase 0] ep {ep:02d}/{epochs} ({time.time()-t0:5.1f}s) | "
                f"loss={ep_loss/n_batches:.4f} turnMAE={ep_turn_mae/n_batches:.4f} "
                f"flAcc={100*ep_fl_acc/n_batches:.1f}% intAcc={100*ep_int_acc/n_batches:.1f}% "
                f"dkAcc={100*ep_dk_acc/n_batches:.1f}% shAcc={100*ep_sh_acc/n_batches:.1f}% flip/step={flip_pct:.3f}%",
                flush=True,
            )


# ── Deterministic Full-Game 16-Bot Evaluation ───────────────────────────────

def evaluate_unified_tournament(
    pool: UnifiedWorkerPool,
    weights_path: Path,
    n_matches: int = 4,
    duration_sec: int = 240,
    seed_base: int = 7000,
    opp_mode: str = "four_way",
    start_phase: str = "early",
    rotate_half_offset: int = 0,
) -> dict[str, Any]:
    n_fixed = n_matches if rotate_half_offset <= 0 else (n_matches + 1) // 2
    reqs = [
        {
            "cmd": "eval",
            "weightsPath": str(weights_path),
            "seed": (seed_base + m * 101) if m < n_fixed else (seed_base + 50000 + rotate_half_offset + m * 101),
            "durationSec": duration_sec,
            "unifiedCount": 8,
            "oppMode": opp_mode,
            "startPhase": start_phase,
            "deterministic": True,
        }
        for m in range(n_matches)
    ]
    res = pool.map_requests(reqs)

    def agg(key: str):
        rows = [r[key] for r in res if r.get(key)]
        if not rows:
            return None
        return {
            "avgScore": float(np.mean([x["avgScore"] for x in rows])),
            "avgWorth": float(np.mean([x["avgWorth"] for x in rows])),
            "avgTier": float(np.mean([x["avgTier"] for x in rows])),
            "maxTier": int(max(x["maxTier"] for x in rows)),
            "avgKills": float(np.mean([x["avgKills"] for x in rows])),
            "avgDeaths": float(np.mean([x["avgDeaths"] for x in rows])),
            "kd": float(sum(x["avgKills"] for x in rows) / max(1e-6, sum(x["avgDeaths"] for x in rows))),
            "wins": int(sum(x["win"] for x in rows)),
            "top3": int(sum(x["top3"] for x in rows)),
        }

    return {
        "nMatches": n_matches,
        "durationSec": duration_sec,
        "unified": agg("unifiedStats"),
        "champ": agg("champStats"),
        "ste": agg("steStats"),
        "heur": agg("heurStats"),
        "dockCalls": int(sum(r.get("dockCalls", 0) for r in res)),
        "dockUndocks": int(sum(r.get("dockUndocks", 0) for r in res)),
        "shopBuys": {
            k: int(sum(r.get("shopBuys", {}).get(k, 0) for r in res))
            for k in ("save", "hull", "outfit", "sell")
        },
        "intentCounts": [
            int(sum((r.get("intentCounts") or [0]*UNIFIED_INTENT_DIM)[k] for r in res))
            for k in range(UNIFIED_INTENT_DIM)
        ],
        "firePriRate": float(np.mean([r.get("firePriRate", 0.0) for r in res])),
        "navTacDivRate": float(np.mean([r.get("navTacDivRate", 0.0) for r in res])),
        "tgtNonNearestRate": float(np.mean([r.get("tgtNonNearestRate", 0.0) for r in res])),
        "cloakAvailTicks": int(sum(r.get("cloakAvailTicks", 0) for r in res)),
        "cloakUseTicks": int(sum(r.get("cloakUseTicks", 0) for r in res)),
        "portDeaths": int(sum(r.get("portDeaths", 0) for r in res)),
        "portWarns": int(sum(r.get("portWarns", 0) for r in res)),
        "portAggros": int(sum(r.get("portAggros", 0) for r in res)),
        "podCount": int(sum(r.get("podCount", 0) for r in res)),
        "cloakCount": int(sum(r.get("cloakCount", 0) for r in res)),
        "wpnOutfitCount": int(sum(r.get("wpnOutfitCount", 0) for r in res)),
        "capitalCount": int(sum(r.get("capitalCount", 0) for r in res)),
        "finalShips": {
            k: sum(int((r.get("finalShips") or {}).get(k, 0)) for r in res)
            for k in sorted({sk for r in res for sk in (r.get("finalShips") or {}).keys()})
        },
    }


def format_eval_summary(ev: dict[str, Any]) -> str:
    u = ev["unified"]
    c = ev["champ"]
    s = ev["ste"]
    h = ev["heur"]
    parts = [
        f"UNI(sc={u['avgScore']:.0f} w={u['avgWorth']/1000:.1f}k T={u['avgTier']:.2f}/max{u['maxTier']} KD={u['kd']:.2f} win={u['wins']}/{ev['nMatches']} top3={u['top3']})"
    ]
    if c:
        parts.append(f"3B-C5(sc={c['avgScore']:.0f} w={c['avgWorth']/1000:.1f}k T={c['avgTier']:.2f} KD={c['kd']:.2f} win={c['wins']})")
    if s:
        parts.append(f"STE(sc={s['avgScore']:.0f} w={s['avgWorth']/1000:.1f}k T={s['avgTier']:.2f} win={s['wins']})")
    if h:
        parts.append(f"HEUR(sc={h['avgScore']:.0f} w={h['avgWorth']/1000:.1f}k T={h['avgTier']:.2f} win={h['wins']})")
    sb = ev["shopBuys"]
    ic = ev.get("intentCounts") or []
    fp = 100.0 * float(ev.get("firePriRate", 0.0))
    ntd = 100.0 * float(ev.get("navTacDivRate", 0.0))
    tnn = 100.0 * float(ev.get("tgtNonNearestRate", 0.0))
    v14_diag = f" div={ntd:.0f}%" if ntd > 0.0 else ""
    if tnn > 0.0:
        v14_diag += f" tNN={tnn:.0f}%"
    pd = int(ev.get("portDeaths", 0))
    pa = int(ev.get("portAggros", 0))
    pw = int(ev.get("portWarns", 0))
    pods = int(ev.get("podCount", 0))
    clks = int(ev.get("cloakCount", 0))
    wpns = int(ev.get("wpnOutfitCount", 0))
    caps = int(ev.get("capitalCount", 0))
    clk_av = int(ev.get("cloakAvailTicks", 0))
    clk_us = int(ev.get("cloakUseTicks", 0))
    clk_str = f"{clks}({100.0*clk_us/clk_av:.0f}%)" if clk_av > 0 else f"{clks}"
    fs_map = ev.get("finalShips") or {}
    top_ships = sorted(((v, k) for k, v in fs_map.items() if k != "nova:128"), reverse=True)[:4]
    sh_str = ",".join(f"{k.replace('nova:', '')}:{v}" for v, k in top_ships)
    parts.append(
        f"shop=[H:{sb['hull']} O:{sb['outfit']} S:{sb['save']}] dock={ev['dockUndocks']}/{ev['dockCalls']} "
        f"fire={fp:.1f}%{v14_diag} pD={pd}(A:{pa}/W:{pw}) pod={pods} wpnO={wpns} cap={caps} clk={clk_str} hulls=[{sh_str}] int={ic}"
    )
    return " | ".join(parts)


# ── Phase 1: Critic Warmup + End-to-End Joint Full-Game PPO ─────────────────

def run_phase1_ppo(
    model: UnifiedFfaPureBitNet,
    pool: UnifiedWorkerPool,
    out_dir: Path,
    args: argparse.Namespace,
    start_update: int = 0,
    best_score: float = -1e9,
    device: torch.device = torch.device("cpu"),
):
    model.to(device)
    # Use /dev/shm RAM-disk for ephemeral rollout .bin files when available (>= 4 GB free) -> zero SSD I/O!
    shm_root = Path("/dev/shm")
    use_shm_rollouts = False
    if shm_root.is_dir():
        try:
            if shutil.disk_usage(shm_root).free >= 4 * 1024**3:
                rollout_dir = shm_root / f"novajs_rollouts_{os.getpid()}"
                rollout_dir.mkdir(parents=True, exist_ok=True)
                use_shm_rollouts = True
                atexit.register(lambda d=rollout_dir: shutil.rmtree(d, ignore_errors=True))
        except OSError:
            use_shm_rollouts = False
    if not use_shm_rollouts:
        rollout_dir = out_dir / "rollouts"
        rollout_dir.mkdir(parents=True, exist_ok=True)
    league_dir = out_dir / "league_pool"
    league_dir.mkdir(parents=True, exist_ok=True)
    league_pool_paths: list[str] = sorted(str(p) for p in league_dir.glob("snap_u*.json"))
    if args.league_save_every > 0 and not league_pool_paths:
        snap0 = league_dir / "snap_u0000.json"
        model.export_w1a1_json(snap0, {"update": start_update, "league_snap": True})
        league_pool_paths.append(str(snap0))
    live_weights_path = out_dir / "live_unified_weights.json"
    best_weights_path = out_dir / "unified_ffa_weights.json"

    enc_prefixes = ("core_enc.", "s1.", "s2.", "sa.", "p1.", "p2.", "pa.", "a1.", "a2.", "aa.", "o1.", "o2.", "oa.", "pl1.", "pl2.", "pla.", "rad_conv.", "z_bias")
    enc_params = [
        p for n, p in model.named_parameters()
        if p.requires_grad and n.startswith(enc_prefixes)
    ]
    attn_res_params = [
        p for n, p in model.named_parameters()
        if p.requires_grad and n.startswith(("attn_res_q", "attn_res_b"))
    ]
    head_params = [
        p for n, p in model.named_parameters()
        if p.requires_grad
        and not n.startswith(("v_", "vd_", "vsh_", "sh1.", "sh2.", "attn_res_q", "attn_res_b"))
        and not n.startswith(enc_prefixes)
    ]
    actor_float_params = enc_params + head_params + attn_res_params
    shop_params = [
        p for n, p in model.named_parameters()
        if p.requires_grad and n.startswith(("sh1.", "sh2."))
    ]
    critic_params = model.critic_params()
    shop_critic_params = model.shop_critic_params()
    actor_groups = [
        {"params": enc_params, "lr": args.ppo_lr * args.enc_lr_mult, "lr_mult": args.enc_lr_mult},
        {"params": head_params, "lr": args.ppo_lr, "lr_mult": 1.0},
    ]
    if attn_res_params:
        actor_groups.append({"params": attn_res_params, "lr": args.ppo_lr * 3.0, "lr_mult": 3.0})
    adam_kw = {"fused": True} if device.type == "cuda" else {}
    opt_actor = torch.optim.Adam(actor_groups, **adam_kw)
    opt_shop = torch.optim.Adam(shop_params, lr=args.shop_lr, **adam_kw)
    critic_lr_eff = args.critic_lr * (3.0 if model.hl_gauss else 1.0)
    opt_critic = torch.optim.Adam(critic_params, lr=critic_lr_eff, **adam_kw)
    opt_shop_critic = torch.optim.Adam(shop_critic_params, lr=critic_lr_eff * args.shop_critic_lr_mult, **adam_kw)
    pfsp_pool = PFSPPool(league_pool_paths) if args.pfsp else None
    prev_critic_ev = 0.0
    max_scale = float(args.max_scale) if args.max_scale > 0.0 else 24.0
    max_med_ratio = float(args.max_scale_med_ratio) if args.max_scale_med_ratio > 0.0 else None

    # Polyak-EMA target space critic for exact alive-timeout bootstrapping (--dtvb-smdp / --hl-gauss)
    ema_v_in = copy.deepcopy(model.v_in).to(device)
    ema_v_r1 = copy.deepcopy(model.v_r1).to(device)
    ema_v_out = copy.deepcopy(model.v_out).to(device)
    for m_ema in (ema_v_in, ema_v_r1, ema_v_out):
        for p in m_ema.parameters():
            p.requires_grad_(False)

    def eval_ema_space_dual(z_b: torch.Tensor, h_b: torch.Tensor, ph_b: torch.Tensor | None):
        parts = [z_b, h_b]
        if model.use_phase_critic:
            parts.append(ph_b if ph_b is not None else z_b.new_zeros((z_b.shape[0], 4)))
        v0 = rms_norm_silu(ema_v_in(torch.cat(parts, dim=-1)))
        raw = ema_v_out(v0 + rms_norm_silu(ema_v_r1(v0)))
        if model.hl_codec is not None:
            K = model.hl_codec.num_bins
            vf = model.hl_codec.expected_value(raw[:, :K])
            vs = model.hl_codec.expected_value(raw[:, K : 2 * K]) if model.dtvb_smdp else vf
            return vf, vs
        return raw[:, 0], (raw[:, 1] if model.dtvb_smdp else raw[:, 0])

    phase_to_id = {"early": 0, "midgame": 1, "endgame": 2, "skirmish": 3, "underdog": 3}
    ppg_buf: list[tuple[torch.Tensor, torch.Tensor, torch.Tensor, torch.Tensor, torch.Tensor, torch.Tensor, torch.Tensor]] = []
    sh_critic_buf: list[tuple[torch.Tensor, torch.Tensor, torch.Tensor, torch.Tensor, torch.Tensor | None]] = []
    space_critic_buf: list[tuple[torch.Tensor, torch.Tensor, torch.Tensor, torch.Tensor, torch.Tensor | None]] = []
    shop_actor_buf: list[tuple[torch.Tensor, torch.Tensor, torch.Tensor, torch.Tensor, torch.Tensor, torch.Tensor]] = []
    dock_actor_buf: list[tuple[torch.Tensor, torch.Tensor, torch.Tensor, torch.Tensor, torch.Tensor]] = []

    # Optional v20 Off-Policy & Robotics RL modules (strictly training-only, ZERO JS export bytes!)
    use_offpol_space = bool(args.offpol_space_critic)
    use_offpol_shop = bool(args.offpol_shop_iql)
    use_mrq = bool(args.mrq_world_model)
    offpol_space_critic = (
        SimBaV2TwinSpaceCritic(
            z_dim=UNIFIED_TRUNK_IN,
            core_dim=model.core_dim,
            num_bins=model.hl_codec.num_bins if model.hl_codec is not None else 51,
            width=int(args.offpol_space_width),
            use_phase=model.use_phase_critic,
            hl_codec=model.hl_codec,
        ).to(device)
        if use_offpol_space
        else None
    )
    ema_offpol_space = copy.deepcopy(offpol_space_critic).to(device) if offpol_space_critic is not None else None
    if ema_offpol_space is not None:
        for p in ema_offpol_space.parameters():
            p.requires_grad_(False)
    notch_1d_lr = max(critic_lr_eff, 3.0e-3)
    opt_offpol_space = (
        torch.optim.Adam(offpol_space_critic.parameters(), lr=notch_1d_lr, **adam_kw)
        if offpol_space_critic is not None
        else None
    )
    traj_replay = (
        OffPolicyTrajectoryReplay(
            max_updates=int(args.offpol_space_updates),
            seq_len=32,
            chunks_per_update=int(args.offpol_space_chunks),
            prio_alpha=0.5,
        )
        if (use_offpol_space or use_mrq)
        else None
    )
    iql_critic = (
        ShopDockIQLCritic(
            core_dim=model.core_dim,
            shop_dim=model.shop_dim,
            dock_dim=UNIFIED_DOCK_DIM,
            num_bins=model.hl_codec.num_bins if model.hl_codec is not None else 51,
            use_phase=model.use_phase_critic,
            tau_iql=float(args.shop_iql_tau),
            hl_codec=model.hl_codec,
        ).to(device)
        if use_offpol_shop
        else None
    )
    ema_iql_critic = copy.deepcopy(iql_critic).to(device) if iql_critic is not None else None
    if ema_iql_critic is not None:
        for p in ema_iql_critic.parameters():
            p.requires_grad_(False)
    opt_iql_critic = (
        torch.optim.Adam(iql_critic.parameters(), lr=notch_1d_lr, **adam_kw)
        if iql_critic is not None
        else None
    )
    iql_replay = (
        ShopDockIQLReplay(max_updates=int(args.offpol_shop_updates))
        if use_offpol_shop
        else None
    )
    mrq_model = (
        MRQWorldModel(
            z_dim=UNIFIED_TRUNK_IN,
            act_dim=model.flight_act_dim,
            horizons=(1, 4, 10),
            hidden=384,
        ).to(device)
        if use_mrq
        else None
    )
    ema_enc_model = copy.deepcopy(model).to(device) if use_mrq else None
    if ema_enc_model is not None:
        for p in ema_enc_model.parameters():
            p.requires_grad_(False)
    opt_mrq = (
        torch.optim.Adam([
            {"params": enc_params, "lr": args.ppo_lr * float(args.mrq_enc_lr_mult)},
            {"params": list(mrq_model.parameters()), "lr": max(float(args.mrq_lr), 3.0e-3)},
        ], **adam_kw)
        if mrq_model is not None
        else None
    )
    if use_offpol_space or use_offpol_shop or use_mrq:
        print(
            f"[OffPolicyKit-1BitNotch] pe3={model.use_pe3} notch_sr={args.offpol_notch_sr} "
            f"space_simba={use_offpol_space}(W={args.offpol_space_width},K={args.offpol_space_updates}) "
            f"shop_iql={use_offpol_shop}(K={args.offpol_shop_updates},tau={args.shop_iql_tau},awr={args.shop_awr_coef}) "
            f"fl_awr={args.offpol_flight_awr_coef} mrq_wm={use_mrq}(steps={args.mrq_steps},enc_lr={args.mrq_enc_lr_mult}x)",
            flush=True,
        )

    # Optional torch.compile on CUDA (eliminates 84% GPU idle CPU-launch bottleneck via Inductor fusion!)
    use_compile = bool(getattr(args, "compile", False) and device.type == "cuda")
    compile_mode = str(getattr(args, "compile_mode", "default"))
    c_encode_trunk = model.encode_trunk
    c_forward_flight_seq = model.forward_flight_seq
    c_offpol_space_loss = offpol_space_critic.loss if offpol_space_critic is not None else None
    c_offpol_space_pred = offpol_space_critic.predict_dual if offpol_space_critic is not None else None
    c_ema_space_pred = ema_offpol_space.predict_dual if ema_offpol_space is not None else None
    if use_compile:
        print(f"[Compile] Compiling hot CUDA paths with torch.compile(mode={compile_mode!r})...", flush=True)
        use_cg = (compile_mode in ("reduce-overhead", "max-autotune"))
        if use_cg:
            try:
                import torch._inductor.config as _ind_cfg
                if hasattr(_ind_cfg.triton, "cudagraph_trees_generation_cloning"):
                    _ind_cfg.triton.cudagraph_trees_generation_cloning = "user_visible"
                if hasattr(_ind_cfg.triton, "cudagraph_skip_dynamic_graphs"):
                    _ind_cfg.triton.cudagraph_skip_dynamic_graphs = True
            except Exception:
                pass

        def _compile_fn(fn):
            cfn = torch.compile(fn, mode=compile_mode)
            if not use_cg:
                return cfn

            def _cg_wrapped(*a, **kw):
                torch.compiler.cudagraph_mark_step_begin()
                return cfn(*a, **kw)

            return _cg_wrapped

        c_encode_trunk = _compile_fn(model.encode_trunk)
        c_forward_flight_seq = _compile_fn(model.forward_flight_seq)
        if offpol_space_critic is not None:
            c_offpol_space_loss = _compile_fn(offpol_space_critic.loss)
            c_offpol_space_pred = _compile_fn(offpol_space_critic.predict_dual)
        if ema_offpol_space is not None:
            c_ema_space_pred = _compile_fn(ema_offpol_space.predict_dual)
    if use_shm_rollouts:
        print(f"[IO] Using RAM-disk {rollout_dir} + fmt_ver=3 fp16 flight_obs", flush=True)

    t0 = time.time()
    total_updates = start_update + args.ppo_updates

    for upd in range(start_update + 1, total_updates + 1):
        is_critic_warmup = (upd - start_update) <= args.critic_warmup
        frac = (upd - start_update - 1) / max(1, args.ppo_updates)
        turn_std = args.turn_std_start + (args.turn_std_end - args.turn_std_start) * frac
        bern_temp = args.bern_temp_start + (args.bern_temp_end - args.bern_temp_start) * frac
        ent_coef = args.ent_start + (args.ent_end - args.ent_start) * frac
        cos_mult = 0.10 + 0.90 * 0.5 * (1.0 + math.cos(math.pi * frac))
        cur_sr = args.ppo_sr * cos_mult
        cur_notch_sr = float(args.offpol_notch_sr) * (0.75 + 0.25 * cos_mult)
        cur_lr = args.ppo_lr * cos_mult
        cur_shop_lr = args.shop_lr * cos_mult
        for pg in opt_actor.param_groups:
            pg["lr"] = cur_lr * float(pg.get("lr_mult", 1.0))
        for pg in opt_shop.param_groups:
            pg["lr"] = cur_shop_lr

        # Smooth router temperature schedule for v14 Dual-Router (0.25 -> 1.0 over warmup updates)
        if model.dual_router:
            rel_u = max(0, upd - start_update - 1)
            r_frac = min(1.0, rel_u / max(1, args.router_tau_warmup))
            model.router_tau = args.router_tau_start + (args.router_tau_end - args.router_tau_start) * r_frac

        # Export current binary weights for all parallel Bun workers
        model.export_w1a1_json(live_weights_path, {"update": upd})

        # Roll out parallel 16-bot real-retail matches!
        t_roll = time.time()
        reqs = []
        req_phases = []
        rel_upd = upd - start_update
        for w_i in range(args.matches_per_update):
            if rel_upd <= args.curriculum_updates:
                opp_m = "selfplay" if (w_i == args.matches_per_update - 1 and args.matches_per_update >= 4) else "curriculum"
            elif args.rollout_opp_mode == "pure_rl_league":
                opp_m = "pure_rl_league"
            else:
                if w_i == args.matches_per_update - 1 and args.matches_per_update >= 4:
                    opp_m = "selfplay"
                elif args.rollout_opp_mode == "quad_league":
                    opp_m = "quad_league" if (w_i % 4 != 3) else "triple_league"
                elif args.rollout_opp_mode == "triple_league":
                    opp_m = "triple_league" if (w_i % 4 != 3) else "dual_league"
                elif args.rollout_opp_mode == "dual_league":
                    opp_m = "dual_league" if (w_i % 3 != 2) else "league"
                elif w_i % 2 == 0:
                    opp_m = "league"
                else:
                    opp_m = "champion_mix"
            is_undg = args.underdog_workers > 0 and w_i >= (args.matches_per_update - args.underdog_workers)
            is_skirm = (not is_undg) and args.skirmish_workers > 0 and w_i >= (args.matches_per_update - args.underdog_workers - args.skirmish_workers)
            is_endg = (not is_undg) and (not is_skirm) and args.endgame_workers > 0 and w_i >= (args.matches_per_update - args.underdog_workers - args.skirmish_workers - args.endgame_workers)
            is_mid = (not is_undg) and (not is_skirm) and (not is_endg) and args.midgame_workers > 0 and w_i >= (args.matches_per_update - args.underdog_workers - args.skirmish_workers - args.endgame_workers - args.midgame_workers)
            phase = "underdog" if is_undg else ("skirmish" if is_skirm else ("endgame" if is_endg else ("midgame" if is_mid else "early")))
            dur = args.underdog_sec if is_undg else (args.skirmish_sec if is_skirm else (args.endgame_sec if is_endg else (args.midgame_sec if is_mid else args.rollout_sec)))
            world_seed = 50000 + upd * 97 + w_i * 13
            act_seed = world_seed
            req_phases.append(phase_to_id[phase])
            slot_paths = pfsp_pool.sample_slots(league_pool_paths, n_slots=9) if (pfsp_pool is not None and opp_m == "pure_rl_league" and league_pool_paths) else []
            cur_scratch_phi = 0.0
            if args.scratch_potential_scale > 0.0 and args.scratch_potential_decay_upd > 0:
                cur_scratch_phi = args.scratch_potential_scale * max(0.0, 1.0 - (rel_upd - 1) / float(args.scratch_potential_decay_upd))
            reqs.append({
                "cmd": "rollout",
                "weightsPath": str(live_weights_path),
                "outBinPath": str(rollout_dir / f"r_{w_i}.bin"),
                "seed": world_seed,
                "actSeed": act_seed,
                "durationSec": dur,
                "unifiedCount": args.unified_per_match,
                "oppMode": opp_m,
                "startPhase": phase,
                **({"leaguePoolPaths": league_pool_paths} if opp_m == "pure_rl_league" and league_pool_paths else {}),
                **({"leagueSlotPaths": slot_paths} if slot_paths else {}),
                **({"scratchPotentialScale": cur_scratch_phi} if cur_scratch_phi > 1e-4 else {}),
                "turnStd": turn_std,
                "bernTemp": bern_temp,
                "shopTemp": bern_temp,
                "fp16Obs": True,
                "deterministic": False,
            })
        res = pool.map_requests(reqs)
        roll_s = time.time() - t_roll
        if pfsp_pool is not None:
            for r_m in res:
                if r_m.get("leagueResults"):
                    pfsp_pool.record_results(r_m["leagueResults"], live_ref=r_m.get("unifiedStats"))

        # Load & concatenate all trajectories in parallel (keeping flight_obs in fp16 -> 2x less RAM & PCIe!)
        t_load0 = time.time()
        G = model.gru_h
        O = model.obs_dim
        A = model.flight_act_dim
        SD = model.shop_dim
        MC = model.max_shop_cands
        fl_tail_off = G + 2 * A  # offset inside fl_tail_all (obs_dim=0!)
        dk_act_col = G + UNIFIED_DOCK_DIM
        dk_oldp_col = G + UNIFIED_DOCK_DIM + 1
        dk_fidx_col = G + UNIFIED_DOCK_DIM + 5
        sh_nc_col = G + MC * SD
        sh_act_col = sh_nc_col + 1
        sh_oldlp_col = sh_nc_col + 2
        sh_fidx_col = sh_nc_col + 6

        bin_files = [rollout_dir / f"r_{w_i}.bin" for w_i in range(args.matches_per_update)]
        loaded_splits = list(pool.executor.map(read_binary_dataset_split, bin_files))

        fl_obs_list, fl_tail_list, dk_list, sh_list = [], [], [], []
        fl_match_list, fl_phase_list, fl_clock_list = [], [], []
        dk_match_list, dk_phase_list = [], []
        sh_match_list, sh_phase_list = [], []
        base_fl = 0
        for w_i, (fl_obs_w, fl_tail_w, dk, sh) in enumerate(loaded_splits):
            ph_id = req_phases[w_i]
            n_w = fl_tail_w.shape[0]
            if n_w > 0:
                fl_match_list.append(np.full(n_w, w_i, dtype=np.int32))
                fl_phase_list.append(np.full(n_w, ph_id, dtype=np.int32))
                dts_w = np.clip(fl_tail_w[:, fl_tail_off + 1], 0.01, 5.0)
                is_new_w = fl_tail_w[:, fl_tail_off + 3]
                cs_w = np.cumsum(dts_w, dtype=np.float64)
                new_idx_w = np.flatnonzero(is_new_w > 0.5)
                if new_idx_w.size > 0:
                    seg_starts = new_idx_w if new_idx_w[0] == 0 else np.concatenate([np.array([0], dtype=np.int64), new_idx_w])
                    seg_ends = np.concatenate([seg_starts[1:], np.array([n_w], dtype=np.int64)])
                    base_w = np.zeros(n_w, dtype=np.float64)
                    for s0, s1 in zip(seg_starts, seg_ends):
                        if s0 > 0:
                            base_w[s0:s1] = cs_w[s0 - 1]
                    clk_w = (cs_w - base_w).astype(np.float32)
                else:
                    clk_w = cs_w.astype(np.float32)
                fl_clock_list.append(clk_w)
            if dk.shape[0] > 0:
                dk[:, dk_fidx_col] = np.where(dk[:, dk_fidx_col] >= 0, dk[:, dk_fidx_col] + base_fl, -1)
                dk_match_list.append(np.full(dk.shape[0], w_i, dtype=np.int32))
                dk_phase_list.append(np.full(dk.shape[0], ph_id, dtype=np.int32))
            if sh.shape[0] > 0:
                sh[:, sh_fidx_col] = np.where(sh[:, sh_fidx_col] >= 0, sh[:, sh_fidx_col] + base_fl, -1)
                sh_match_list.append(np.full(sh.shape[0], w_i, dtype=np.int32))
                sh_phase_list.append(np.full(sh.shape[0], ph_id, dtype=np.int32))
            fl_obs_list.append(fl_obs_w)
            fl_tail_list.append(fl_tail_w)
            dk_list.append(dk)
            sh_list.append(sh)
            base_fl += n_w

        fl_obs_all = np.concatenate(fl_obs_list, axis=0)
        fl_tail_all = np.concatenate(fl_tail_list, axis=0)
        dk_all = np.concatenate(dk_list, axis=0)
        sh_all = np.concatenate(sh_list, axis=0)
        fl_match_np = np.concatenate(fl_match_list, axis=0) if fl_match_list else np.zeros(0, dtype=np.int32)
        fl_phase_np = np.concatenate(fl_phase_list, axis=0) if fl_phase_list else np.zeros(0, dtype=np.int32)
        fl_clock_np = np.concatenate(fl_clock_list, axis=0) if fl_clock_list else np.zeros(0, dtype=np.float32)
        dk_match_np = np.concatenate(dk_match_list, axis=0) if dk_match_list else np.zeros(0, dtype=np.int32)
        dk_phase_np = np.concatenate(dk_phase_list, axis=0) if dk_phase_list else np.zeros(0, dtype=np.int32)
        sh_match_np = np.concatenate(sh_match_list, axis=0) if sh_match_list else np.zeros(0, dtype=np.int32)
        sh_phase_np = np.concatenate(sh_phase_list, axis=0) if sh_phase_list else np.zeros(0, dtype=np.int32)

        N = fl_tail_all.shape[0]
        load_s = time.time() - t_load0
        t_gpu0 = time.time()
        if N < 256:
            print(f"[Phase 1] upd {upd}: too few flight steps ({N}), skipping", flush=True)
            continue

        obs_t = torch.from_numpy(fl_obs_all)  # float16 on CPU -> 2x faster H2D!
        gru_t = torch.from_numpy(fl_tail_all[:, :G])
        raw_old_t = torch.from_numpy(fl_tail_all[:, G : G + A])
        act_t = torch.from_numpy(fl_tail_all[:, G + A : G + 2 * A])
        phase_oh_t = F.one_hot(torch.from_numpy(fl_phase_np).long().clamp(0, 3), num_classes=4).float()

        # Compute exact space critic values on device (+ keep z_all resident in VRAM on CUDA -> zero PCIe roundtrip!)
        keep_z_gpu = bool(device.type == "cuda")
        with torch.no_grad():
            vf_np = np.zeros(N, dtype=np.float32)
            vs_np = np.zeros(N, dtype=np.float32)
            vf_ema_np = np.zeros(N, dtype=np.float32)
            vs_ema_np = np.zeros(N, dtype=np.float32)
            need_full_critic = bool(args.stratified_r2d2 or args.hl_gauss or args.dtvb_smdp)
            z_all_cache = torch.empty((N, UNIFIED_TRUNK_IN), dtype=torch.float32, device=(device if keep_z_gpu else torch.device("cpu"))) if need_full_critic else None
            c_eval_bs = 16384 if device.type == "cuda" else (4096 if device.type == "mps" else 2048)
            for s in range(0, N, c_eval_bs):
                e = min(N, s + c_eval_bs)
                obs_b = obs_t[s:e].to(device, dtype=torch.float32, non_blocking=True)
                gru_b = gru_t[s:e].to(device, non_blocking=True)
                z_b = c_encode_trunk(obs_b)
                if z_all_cache is not None:
                    z_all_cache[s:e] = z_b if keep_z_gpu else z_b.cpu()
                ph_b = phase_oh_t[s:e].to(device, non_blocking=True) if model.use_phase_critic else None
                if c_offpol_space_pred is not None and c_ema_space_pred is not None:
                    core_b = obs_b[:, : model.core_dim]
                    vf_b, vs_b = c_offpol_space_pred(z_b, core_b, ph_b, conservative=False)
                    vf_np[s:e] = vf_b.cpu().numpy()
                    vs_np[s:e] = vs_b.cpu().numpy()
                    vfe_b, vse_b = c_ema_space_pred(z_b, core_b, ph_b, conservative=False)
                    vf_ema_np[s:e] = vfe_b.cpu().numpy()
                    vs_ema_np[s:e] = vse_b.cpu().numpy()
                else:
                    vf_b, vs_b = model.value_space_dual(z_b, gru_b, ph_b)
                    vf_np[s:e] = vf_b.cpu().numpy()
                    vs_np[s:e] = vs_b.cpu().numpy()
                    if args.dtvb_smdp or args.hl_gauss:
                        vfe_b, vse_b = eval_ema_space_dual(z_b, gru_b, ph_b)
                        vf_ema_np[s:e] = vfe_b.cpu().numpy()
                        vs_ema_np[s:e] = vse_b.cpu().numpy()

        mc_fast_np = None
        mc_slow_np = None
        if args.dtvb_smdp or args.hl_gauss:
            # Smoothly gate DTVB value bridge on true MC critic accuracy (0 below 0.25 -> 1 above 0.55)
            bridge_blend = max(0.0, min(1.0, (prev_critic_ev - 0.25) / 0.30)) if args.dtvb_smdp else 0.0
            adv_np, ret_fast_np, ret_slow_np, dk_ret_np, sh_ret_np, mc_fast_np, mc_slow_np = compute_dtvb_smdp_returns(
                fl_tail_all, dk_all, sh_all, vf_np, vs_np, vf_ema_np, vs_ema_np,
                gru_h=G, obs_dim=0, act_dim=A, shop_dim=SD, max_shop_cands=MC,
                tau_flight=args.tau_flight, tau_macro=args.tau_shop, tau_bridge=40.0,
                tau_lam_adv=args.tau_lam_adv,
                tau_lam_ret_fast=args.tau_lam_ret_fast,
                tau_lam_ret_slow=args.tau_lam_ret_slow,
                use_value_bridge=args.dtvb_smdp, bridge_blend=bridge_blend,
                return_mc=True,
            )
            ret_np = ret_fast_np
        else:
            adv_np, ret_np, dk_ret_np, sh_ret_np = compute_continuous_time_gae_and_returns(
                fl_tail_all, dk_all, sh_all, vf_np,
                gru_h=G, obs_dim=0, act_dim=A, shop_dim=SD, max_shop_cands=MC,
                tau_flight=args.tau_flight, tau_shop=args.tau_shop,
            )
            ret_slow_np = ret_np

        # True MC Critic Explained Variance (no 0.975s GAE mirage!) + TD EV diagnostic
        ev_var = float(np.var(ret_np))
        critic_ev_td = 1.0 - float(np.var(ret_np - vf_np)) / max(1e-6, ev_var) if ev_var > 1e-6 else 0.0
        if mc_fast_np is not None and mc_slow_np is not None:
            mc_vf_var = float(np.var(mc_fast_np))
            mc_vs_var = float(np.var(mc_slow_np))
            critic_ev_mc_f = 1.0 - float(np.var(mc_fast_np - vf_np)) / max(1e-6, mc_vf_var) if mc_vf_var > 1e-6 else 0.0
            critic_ev_mc_s = 1.0 - float(np.var(mc_slow_np - vs_np)) / max(1e-6, mc_vs_var) if mc_vs_var > 1e-6 else 0.0
            critic_ev = critic_ev_mc_f
        else:
            critic_ev_mc_f = critic_ev_td
            critic_ev_mc_s = critic_ev_td
            critic_ev = critic_ev_td
        prev_critic_ev = critic_ev

        # Per-Phase Advantage Normalization
        if args.dtvb_smdp or args.hl_gauss:
            adv_norm_np, _, _ = apply_phase_and_twin_norm(
                adv_np, fl_match_np, fl_phase_np, fl_clock_np,
                paired_twins=False, alpha_ema=0.5,
            )
            adv_t = torch.from_numpy(adv_norm_np)
        else:
            adv_t = torch.from_numpy((adv_np - adv_np.mean()) / (adv_np.std() + 1e-6))
        ret_t = torch.from_numpy(ret_np)
        ret_slow_t = torch.from_numpy(ret_slow_np)

        # Push episode-contiguous L=32 chunks with ReaPER/LAP priority into fp16 trajectory ring buffer
        retrace_mean_c = 1.0
        if traj_replay is not None:
            td_err_abs_np = np.abs(ret_np - vf_np).astype(np.float32)
            traj_replay.add_rollout(
                obs_t=obs_t,
                act_t=act_t,
                raw_old_t=raw_old_t,
                rew_np=fl_tail_all[:, fl_tail_off + 0],
                dt_np=fl_tail_all[:, fl_tail_off + 1],
                done_np=fl_tail_all[:, fl_tail_off + 2],
                is_new_np=fl_tail_all[:, fl_tail_off + 3],
                phase_np=fl_phase_np,
                td_err_abs_np=td_err_abs_np,
                turn_std=turn_std,
                bern_temp=bern_temp,
                ret_fast_np=ret_np,
                ret_slow_np=ret_slow_np,
            )

        # 100%-data fast space critic pass (100% 1-bit Notch SimBaV2 Twin HL-Gauss + Retrace replay, or legacy)
        trained_space_critic_cached = False
        retrace_actor_pack = None
        if offpol_space_critic is not None and ema_offpol_space is not None and opt_offpol_space is not None and traj_replay is not None and z_all_cache is not None:
            trained_space_critic_cached = True
            c_loss_acc = 0.0
            c_steps = 0
            c_bs = 16384 if device.type == "cuda" else 4096
            obs_core_fresh = obs_t[:, : model.core_dim].to(device, dtype=torch.float32) if keep_z_gpu else obs_t[:, : model.core_dim]
            ret_t_c = ret_t.to(device) if keep_z_gpu else ret_t
            ret_slow_t_c = ret_slow_t.to(device) if keep_z_gpu else ret_slow_t
            phase_oh_t_c = phase_oh_t.to(device) if (keep_z_gpu and model.use_phase_critic) else phase_oh_t
            notch_sr = cur_notch_sr
            # 1) Fresh passes on 100% current rollout (zero staleness; deeper during warmup!)
            n_fr_ep = 4 if is_critic_warmup else 1
            for _ in range(n_fr_ep):
                perm_f = torch.randperm(N, device=(device if keep_z_gpu else torch.device("cpu")))
                for s in range(0, N, c_bs):
                    ci = perm_f[s : s + c_bs]
                    if ci.numel() < 32:
                        continue
                    opt_offpol_space.zero_grad(set_to_none=True)
                    loss_c = c_offpol_space_loss(
                        z_all_cache[ci] if keep_z_gpu else z_all_cache[ci].to(device),
                        obs_core_fresh[ci] if keep_z_gpu else obs_core_fresh[ci].to(device, dtype=torch.float32),
                        ret_t_c[ci] if keep_z_gpu else ret_t_c[ci].to(device),
                        ret_slow_t_c[ci] if keep_z_gpu else ret_slow_t_c[ci].to(device),
                        (phase_oh_t_c[ci] if keep_z_gpu else phase_oh_t_c[ci].to(device)) if model.use_phase_critic else None,
                    )
                    loss_c.backward()
                    torch.nn.utils.clip_grad_norm_(offpol_space_critic.parameters(), 2.0)
                    opt_offpol_space.step()
                    offpol_space_critic.commit_morris(step_rate=notch_sr, ema_beta=0.92, mom_beta=0.75, known_grad_n=1)
                    c_loss_acc += float(loss_c.item())
                    c_steps += 1
            # 2) High-UTD 50/50 RLPD Off-Policy Replay with FRESH z & Group-Tempered Retrace(lambda)!
            if len(traj_replay.entries) >= 2:
                sampled_chunks = traj_replay.sample_rlpd_chunks(
                    total_chunks=int(args.offpol_space_chunks),
                    fresh_frac=0.50,
                )
                ema_boot_blend = max(0.0, min(0.85, (prev_critic_ev - 0.15) / 0.35))
                want_actor_pack = bool(float(args.offpol_flight_awr_coef) > 0.0 and not is_critic_warmup)
                ret_out = compute_retrace_targets_for_chunks(
                    model,
                    ema_offpol_space,
                    sampled_chunks,
                    device=device,
                    cur_turn_std=turn_std,
                    cur_inv_bt=1.0 / max(0.2, bern_temp),
                    tau_flight=args.tau_flight,
                    tau_macro=args.tau_shop,
                    tau_lam_fast=args.tau_lam_ret_fast,
                    tau_lam_slow=args.tau_lam_ret_slow,
                    ema_boot_blend=ema_boot_blend,
                    return_actor_data=want_actor_pack,
                    encode_fn=c_encode_trunk,
                    ema_pred_fn=c_ema_space_pred,
                    forward_fn=c_forward_flight_seq,
                    keep_on_device=keep_z_gpu,
                )
                if want_actor_pack:
                    rz, rcore, rph, rrf, rrs, retrace_mean_c, retrace_actor_pack = ret_out
                else:
                    rz, rcore, rph, rrf, rrs, retrace_mean_c = ret_out
                n_r = rz.shape[0]
                n_rep_ep = (int(args.offpol_space_epochs) + 2) if is_critic_warmup else int(args.offpol_space_epochs)
                for _ in range(n_rep_ep):
                    perm_r = torch.randperm(n_r, device=(device if keep_z_gpu else torch.device("cpu")))
                    for s in range(0, n_r, c_bs):
                        ci = perm_r[s : s + c_bs]
                        if ci.numel() < 32:
                            continue
                        opt_offpol_space.zero_grad(set_to_none=True)
                        loss_c = c_offpol_space_loss(
                            rz[ci] if keep_z_gpu else rz[ci].to(device),
                            rcore[ci] if keep_z_gpu else rcore[ci].to(device, dtype=torch.float32),
                            rrf[ci] if keep_z_gpu else rrf[ci].to(device),
                            rrs[ci] if keep_z_gpu else rrs[ci].to(device),
                            (rph[ci] if keep_z_gpu else rph[ci].to(device)) if model.use_phase_critic else None,
                        )
                        loss_c.backward()
                        torch.nn.utils.clip_grad_norm_(offpol_space_critic.parameters(), 2.0)
                        opt_offpol_space.step()
                        offpol_space_critic.commit_morris(step_rate=notch_sr, ema_beta=0.92, mom_beta=0.75, known_grad_n=1)
                        c_loss_acc += float(loss_c.item())
                        c_steps += 1
            vf_loss_cached = c_loss_acc / max(1, c_steps)
            # Zero-float-2D Integer-FSM Polyak EMA!
            ema_offpol_space.ema_update_from(offpol_space_critic, tau=0.12)
        elif z_all_cache is not None:
            trained_space_critic_cached = True
            if args.space_critic_buf > 1:
                space_critic_buf.append((
                    z_all_cache,
                    gru_t,
                    ret_t,
                    ret_slow_t,
                    phase_oh_t if model.use_phase_critic else None,
                ))
                if len(space_critic_buf) > args.space_critic_buf:
                    space_critic_buf.pop(0)
                c_z_src = torch.cat([x[0] for x in space_critic_buf], dim=0)
                c_g_src = torch.cat([x[1] for x in space_critic_buf], dim=0)
                c_rf_src = torch.cat([x[2] for x in space_critic_buf], dim=0)
                c_rs_src = torch.cat([x[3] for x in space_critic_buf], dim=0)
                c_ph_src = torch.cat([x[4] for x in space_critic_buf], dim=0) if model.use_phase_critic else None
            else:
                c_z_src, c_g_src, c_rf_src, c_rs_src = z_all_cache, gru_t, ret_t, ret_slow_t
                c_ph_src = phase_oh_t if model.use_phase_critic else None
            n_c_tot = c_z_src.shape[0]
            c_bs = 8192 if device.type == "cuda" else (4096 if device.type == "mps" else 2048)
            n_c_ep = 3 if (is_critic_warmup and model.hl_gauss) else (2 if model.hl_gauss else 1)
            c_loss_acc = 0.0
            c_steps = 0
            for _ in range(n_c_ep):
                perm_c = torch.randperm(n_c_tot)
                for s in range(0, n_c_tot, c_bs):
                    c_idx = perm_c[s : s + c_bs]
                    if c_idx.numel() < 32:
                        continue
                    opt_critic.zero_grad()
                    loss_c = model.value_space_loss(
                        c_z_src[c_idx].to(device),
                        c_g_src[c_idx].to(device),
                        c_rf_src[c_idx].to(device),
                        c_rs_src[c_idx].to(device),
                        c_ph_src[c_idx].to(device) if c_ph_src is not None else None,
                    )
                    loss_c.backward()
                    torch.nn.utils.clip_grad_norm_(critic_params, 2.0)
                    opt_critic.step()
                    c_loss_acc += float(loss_c.item())
                    c_steps += 1
            if c_steps > 0:
                vf_loss_cached = c_loss_acc / c_steps
            else:
                vf_loss_cached = 0.0
        else:
            vf_loss_cached = 0.0

        # Prepare Dock & Shop tensors (including pre-dock obs_core[:core_dim] fixing No-RNN blindness!)
        dk_h_t = torch.from_numpy(dk_all[:, :G])
        dk_obs_t = torch.from_numpy(dk_all[:, G : G + UNIFIED_DOCK_DIM])
        dk_act_t = torch.from_numpy(dk_all[:, dk_act_col])
        dk_oldp_t = torch.from_numpy(dk_all[:, dk_oldp_col]).clamp(1e-4, 1.0 - 1e-4)
        dk_ret_t = torch.from_numpy(dk_ret_np)
        if dk_all.shape[0] > 0:
            dk_fidx_np = np.clip(np.round(dk_all[:, dk_fidx_col]).astype(np.int64), 0, max(0, N - 1))
            dk_obs_core_t = obs_t[torch.from_numpy(dk_fidx_np), : model.core_dim].to(torch.float32)
        else:
            dk_obs_core_t = torch.zeros((0, model.core_dim), dtype=torch.float32)

        sh_h_t = torch.from_numpy(sh_all[:, :G])
        sh_cands_t = torch.from_numpy(sh_all[:, G : G + MC * SD].reshape(-1, MC, SD))
        sh_nc_t = torch.from_numpy(sh_all[:, sh_nc_col].astype(np.int64))
        sh_act_t = torch.from_numpy(sh_all[:, sh_act_col].astype(np.int64))
        sh_oldlp_t = torch.from_numpy(sh_all[:, sh_oldlp_col])
        sh_ret_t = torch.from_numpy(sh_ret_np)
        if sh_all.shape[0] > 0:
            sh_fidx_np = np.clip(np.round(sh_all[:, sh_fidx_col]).astype(np.int64), 0, max(0, N - 1))
            sh_obs_core_t = obs_t[torch.from_numpy(sh_fidx_np), : model.core_dim].to(torch.float32)
        else:
            sh_obs_core_t = torch.zeros((0, model.core_dim), dtype=torch.float32)

        # Build sequence windows [max_seqs, burn_in + T] (either event-stratified R2D2 or uniform contiguous)
        T = args.ppo_seq_len
        K_burn = max(0, int(args.burn_in))
        win_len = K_burn + T
        new_all_t = torch.from_numpy(fl_tail_all[:, fl_tail_off + 3])
        int_all_t = torch.from_numpy(np.clip(np.round(fl_tail_all[:, fl_tail_off + 4]).astype(np.int64), 0, UNIFIED_INTENT_DIM - 1))
        int_res_all_t = torch.from_numpy(fl_tail_all[:, fl_tail_off + 5])
        has_tgt_cols = fl_tail_all.shape[1] >= fl_tail_off + 8
        tgt_act_all_t = torch.from_numpy(
            np.clip(np.round(fl_tail_all[:, fl_tail_off + 6]).astype(np.int64), 0, UNIFIED_MAX_SHIPS)
            if has_tgt_cols
            else np.full(N, UNIFIED_MAX_SHIPS, dtype=np.int64)
        )
        tgt_mask_all_t = torch.from_numpy(
            fl_tail_all[:, fl_tail_off + 7].astype(np.float32)
            if has_tgt_cols
            else np.zeros(N, dtype=np.float32)
        )

        if args.stratified_r2d2 or K_burn > 0:
            max_seqs_target = max(16, args.max_fl_samples // T)
            if args.stratified_r2d2:
                starts_np, is_w_np = sample_event_stratified_windows(
                    N, T, K_burn, max_seqs_target,
                    adv_np, fl_tail_all[:, fl_tail_off + 0], fl_tail_all[:, fl_tail_off + 2], fl_tail_all[:, fl_tail_off + 5],
                )
            else:
                all_s = np.arange(0, max(0, N - win_len + 1), T, dtype=np.int64)
                if all_s.shape[0] > max_seqs_target:
                    perm_s = np.random.choice(all_s.shape[0], size=max_seqs_target, replace=False)
                    starts_np = all_s[perm_s]
                else:
                    starts_np = all_s
                is_w_np = np.ones(starts_np.shape[0], dtype=np.float32)
            n_sel = int(starts_np.shape[0])
            if n_sel < 16:
                print(f"[Phase 1] upd {upd}: too few flight seqs ({n_sel}), skipping", flush=True)
                continue
            off_w = np.arange(win_len, dtype=np.int64)[None, :] + starts_np[:, None]
            off_t = off_w[:, K_burn:]
            obs_seq = obs_t[off_w]
            h0_seq = gru_t[starts_np]
            new_seq = new_all_t[off_w]
            int_seq_full = int_all_t[off_w]
            int_seq = int_all_t[off_t]
            int_res_seq = int_res_all_t[off_t]
            tgt_act_seq = tgt_act_all_t[off_t]
            tgt_mask_seq = tgt_mask_all_t[off_t]
            act_seq = act_t[off_t]
            adv_seq = adv_t[off_t]
            ret_seq = ret_t[off_t]
            ret_slow_seq = ret_slow_t[off_t]
            ph_seq = phase_oh_t[off_t]
            seq_is_w_t = torch.from_numpy(is_w_np)
            sel_seqs = torch.arange(n_sel)
            max_seqs = n_sel
        else:
            n_seq = N // T
            use_n = n_seq * T
            if n_seq < 16:
                print(f"[Phase 1] upd {upd}: too few flight seqs ({n_seq}), skipping", flush=True)
                continue
            obs_seq = obs_t[:use_n].view(n_seq, T, O)
            h0_seq = gru_t[:use_n].view(n_seq, T, G)[:, 0, :]
            act_seq = act_t[:use_n].view(n_seq, T, A)
            adv_seq = adv_t[:use_n].view(n_seq, T)
            ret_seq = ret_t[:use_n].view(n_seq, T)
            ret_slow_seq = ret_slow_t[:use_n].view(n_seq, T)
            ph_seq = phase_oh_t[:use_n].view(n_seq, T, 4)
            new_seq = new_all_t[:use_n].view(n_seq, T)
            int_seq_full = int_all_t[:use_n].view(n_seq, T)
            int_seq = int_seq_full
            int_res_seq = int_res_all_t[:use_n].view(n_seq, T)
            tgt_act_seq = tgt_act_all_t[:use_n].view(n_seq, T)
            tgt_mask_seq = tgt_mask_all_t[:use_n].view(n_seq, T)
            max_seqs = min(n_seq, args.max_fl_samples // T)
            sel_seqs = torch.randperm(n_seq)[:max_seqs]
            seq_is_w_t = None

        # Compute old_lg_sel/old_lp_sel ONLY when Stage 1 won't already compute them!
        inv_bt = 1.0 / max(0.2, bern_temp)
        inv_var_turn = 1.0 / (max(1e-4, turn_std) ** 2)
        old_ilg_sel: torch.Tensor | None = None
        old_tlg_sel: torch.Tensor | None = None
        reuse_stage1_old_lg = bool(args.flip_then_project and not is_critic_warmup)
        if not reuse_stage1_old_lg:
            with torch.no_grad():
                old_lp_chunks, old_lg_chunks, old_ilg_chunks, old_tlg_chunks = [], [], [], []
                pre_bs = 256
                for s0 in range(0, max_seqs, pre_bs):
                    ii = sel_seqs[s0 : min(max_seqs, s0 + pre_bs)]
                    ob_d = obs_seq[ii].to(device, dtype=torch.float32, non_blocking=True)
                    ne_d = new_seq[ii].to(device, non_blocking=True)
                    h0_d = h0_seq[ii].to(device, non_blocking=True)
                    itf_d = int_seq_full[ii].to(device, non_blocking=True)
                    lg0, ilg0, _, _, tlg0 = c_forward_flight_seq(ob_d, ne_d, h0_d, itf_d, burn_in=K_burn, return_tgt=True)
                    ac_d = act_seq[ii].to(device)
                    it_d = int_seq[ii].to(device)
                    ir_d = int_res_seq[ii].to(device)
                    lp_t0 = -0.5 * ((ac_d[:, :, 0] - lg0[:, :, 0]).pow(2) * inv_var_turn)
                    lp_b0 = -F.binary_cross_entropy_with_logits((lg0[:, :, 1:] * inv_bt).clamp(-14.0, 14.0), ac_d[:, :, 1:], reduction="none").sum(dim=-1)
                    lp_tot0 = lp_t0 + lp_b0
                    if ilg0 is not None:
                        lp_tot0 = lp_tot0 + F.log_softmax((ilg0 * inv_bt).clamp(-14.0, 14.0), dim=-1).gather(-1, it_d.unsqueeze(-1)).squeeze(-1) * ir_d
                        old_ilg_chunks.append(ilg0.cpu())
                    if tlg0 is not None:
                        ta_d = tgt_act_seq[ii].to(device)
                        tm_d = tgt_mask_seq[ii].to(device)
                        v_sl = tlg0 > -1e8
                        lp_tot0 = lp_tot0 + F.log_softmax((tlg0 * inv_bt).masked_fill(~v_sl, -1e9), dim=-1).gather(-1, ta_d.unsqueeze(-1)).squeeze(-1) * tm_d
                        old_tlg_chunks.append(tlg0.cpu())
                    old_lp_chunks.append(lp_tot0.cpu())
                    old_lg_chunks.append(lg0.cpu())
                old_lp_sel = torch.cat(old_lp_chunks, dim=0)
                old_lg_sel = torch.cat(old_lg_chunks, dim=0)
                old_ilg_sel = torch.cat(old_ilg_chunks, dim=0) if old_ilg_chunks else None
                old_tlg_sel = torch.cat(old_tlg_chunks, dim=0) if old_tlg_chunks else None

        mb_seqs = max(8, args.minibatch_size // T)
        mb_stage1 = max(mb_seqs, 256 if device.type == "cuda" else (128 if device.type == "mps" else mb_seqs))
        pi_loss_sum = 0.0
        vf_loss_sum = 0.0
        dk_loss_sum = 0.0
        sh_loss_sum = 0.0
        kl_sum = 0.0
        n_mb = 0
        kl_exceeded = False
        flips = 0
        tot_w = sum(l.w_int.numel() for l in model.morris_layers())
        disc_kl_val = 0.0
        morris_kw = dict(
            ema_beta=(0.92 if args.morris_snr else 0.99),
            mom_beta=(0.50 if args.morris_snr else 0.90),
            noise_th=(0.25 if args.morris_snr else 0.0),
            snr_gate=args.morris_snr,
        )

        # ── INVENTION 1: FLIP-THEN-PROJECT PPO (Stages 1 & 2 before float epochs!) ──
        if args.flip_then_project and not is_critic_warmup:
            for l in model.morris_layers():
                l.accum_enabled = True
                l.clear_grad_accum()
            # Stage 1: Pure on-policy unclipped PG harvest (i.i.d. shuffled chunks for unbiased split-half SNR!)
            s1_perm = torch.randperm(max_seqs)
            s1_inv_perm = torch.empty_like(s1_perm)
            s1_inv_perm[s1_perm] = torch.arange(max_seqs)
            s1_lg_chunks, s1_ilg_chunks, s1_tlg_chunks, s1_lp_chunks = [], [], [], []
            for s in range(0, max_seqs, mb_stage1):
                pos = s1_perm[s : min(max_seqs, s + mb_stage1)]
                idx = sel_seqs[pos]
                ob_d = obs_seq[idx].to(device, dtype=torch.float32, non_blocking=True)
                ne_d = new_seq[idx].to(device, non_blocking=True)
                h0_d = h0_seq[idx].to(device, non_blocking=True)
                itf_d = int_seq_full[idx].to(device, non_blocking=True)
                ac_d = act_seq[idx].to(device, non_blocking=True)
                it_d = int_seq[idx].to(device, non_blocking=True)
                ir_d = int_res_seq[idx].to(device, non_blocking=True)
                ta_d = tgt_act_seq[idx].to(device, non_blocking=True)
                tm_d = tgt_mask_seq[idx].to(device, non_blocking=True)
                adv_d = adv_seq[idx].to(device, non_blocking=True)

                opt_actor.zero_grad()
                logits_s, ilg_s, _, _, tlg_s = c_forward_flight_seq(ob_d, ne_d, h0_d, itf_d, burn_in=K_burn, return_tgt=True)
                # Cache Stage-1 logits as exact old_lg_sel (eliminates duplicate pre-pass!)
                s1_lg_chunks.append(logits_s.detach().cpu())
                if ilg_s is not None:
                    s1_ilg_chunks.append(ilg_s.detach().cpu())
                if tlg_s is not None:
                    s1_tlg_chunks.append(tlg_s.detach().cpu())

                l_b = (logits_s[:, :, 1:] * inv_bt).clamp(-14.0, 14.0)
                lp_t = -0.5 * ((ac_d[:, :, 0] - logits_s[:, :, 0]).pow(2) * inv_var_turn)
                lp_b_per = -F.binary_cross_entropy_with_logits(l_b, ac_d[:, :, 1:], reduction="none")
                lp_b = lp_b_per.sum(dim=-1)
                lp_i = logits_s.new_zeros(lp_t.shape)
                ent_extra_s1 = logits_s.new_tensor(0.0)
                if ilg_s is not None:
                    l_i = F.log_softmax((ilg_s * inv_bt).clamp(-14.0, 14.0), dim=-1)
                    lp_i = l_i.gather(-1, it_d.unsqueeze(-1)).squeeze(-1) * ir_d
                    ent_extra_s1 = ent_extra_s1 + 0.25 * (-(l_i.exp() * l_i).sum(dim=-1)).mean()
                lp_tgt = logits_s.new_zeros(lp_t.shape)
                if tlg_s is not None:
                    v_sl = tlg_s.detach() > -1e8
                    l_t = F.log_softmax((tlg_s * inv_bt).masked_fill(~v_sl, -1e9), dim=-1)
                    lp_tgt = l_t.gather(-1, ta_d.unsqueeze(-1)).squeeze(-1) * tm_d
                    p_t = l_t.exp().masked_fill(~v_sl, 0.0)
                    ent_extra_s1 = ent_extra_s1 + 0.15 * (-(p_t * l_t.clamp(min=-20.0)).sum(dim=-1) * tm_d).mean()
                s1_lp_chunks.append((lp_t + lp_b + lp_i + lp_tgt).detach().cpu())

                if pos.numel() < 8:
                    continue
                if args.aspo_cispo:
                    # Unified action-group weighting matching Stage 3 ASPO!
                    n_bern = float(logits_s.shape[-1] - 1)
                    pg_term = -(1.0 * lp_t + 1.5 * (lp_b / max(1.0, n_bern)) + 1.0 * lp_i + 0.5 * lp_tgt) * adv_d
                else:
                    pg_term = -(lp_t + lp_b + lp_i + 0.5 * lp_tgt) * adv_d
                if seq_is_w_t is not None:
                    pg_term = pg_term * seq_is_w_t[pos].to(device).unsqueeze(1)

                # Exact unified entropy (with --fire-ent-mult & --sentry-mask-fire-ent!)
                p_b = torch.sigmoid(l_b)
                bern_ent = F.softplus(-l_b) + (1.0 - p_b) * l_b
                if (args.fire_ent_mult != 1.0 or args.sentry_mask_fire_ent) and bern_ent.shape[-1] >= 4:
                    ew = torch.ones_like(bern_ent)
                    if args.fire_ent_mult != 1.0:
                        ew[:, :, 2:4] = args.fire_ent_mult
                    if model.v12 and args.sentry_mask_fire_ent:
                        safe_m = (ob_d[:, K_burn:, 60] > 0.5).float()
                        ew[:, :, 2:4] = ew[:, :, 2:4] * (1.0 - safe_m.unsqueeze(-1))
                    bern_ent = bern_ent * ew
                ent = bern_ent.mean() + ent_extra_s1

                s1_loss = pg_term.mean() - ent_coef * ent
                s1_loss.backward()
            # Optional Zero-IS KL-Anchored Off-Policy Flight AWR straight into 1-Bit Notch (No-PE3)!
            if retrace_actor_pack is not None and float(args.offpol_flight_awr_coef) > 0.0:
                n_ra = int(retrace_actor_pack["obs"].shape[0])
                ra_bs = min(128, n_ra)
                n_ra_batches = min(4, max(1, n_ra // max(1, ra_bs)))
                perm_ra = torch.randperm(n_ra)
                for rb_i in range(n_ra_batches):
                    ri = perm_ra[rb_i * ra_bs : (rb_i + 1) * ra_bs]
                    if ri.numel() < 16:
                        continue
                    ra_ob = retrace_actor_pack["obs"][ri].to(device, dtype=torch.float32)
                    ra_ac = retrace_actor_pack["act"][ri].to(device, dtype=torch.float32)
                    ra_ne = retrace_actor_pack["is_new"][ri].to(device)
                    ra_anc = retrace_actor_pack["anc_lg"][ri].to(device, dtype=torch.float32)
                    ra_adv = retrace_actor_pack["adv"][ri].to(device)
                    ra_h0 = torch.zeros((ri.numel(), model.gru_h), device=device, dtype=torch.float32)
                    ra_lg, _, _, _ = c_forward_flight_seq(ra_ob, ra_ne, ra_h0)
                    l_fl_awr, _ = flight_awr_loss(
                        ra_lg, ra_anc, ra_ac, ra_adv, turn_std, inv_bt,
                        beta=float(args.offpol_flight_awr_beta), w_max=6.0, kl_coef=0.35,
                    )
                    (float(args.offpol_flight_awr_coef) * l_fl_awr).backward()
            opt_actor.zero_grad()
            old_lg_sel = torch.cat(s1_lg_chunks, dim=0)[s1_inv_perm]
            old_ilg_sel = torch.cat(s1_ilg_chunks, dim=0)[s1_inv_perm] if s1_ilg_chunks else None
            old_tlg_sel = torch.cat(s1_tlg_chunks, dim=0)[s1_inv_perm] if s1_tlg_chunks else None
            old_lp_sel = torch.cat(s1_lp_chunks, dim=0)[s1_inv_perm]

            # Stage 2: Commit discrete Morris weights FIRST with exact linear-KL backtracking!
            snaps = {l: l.snapshot_state() for l in model.morris_layers()}
            probe_n = min(64, max_seqs)
            probe_idx = sel_seqs[:probe_n]
            probe_ob = obs_seq[probe_idx].to(device, dtype=torch.float32)
            probe_ne = new_seq[probe_idx].to(device)
            probe_h0 = h0_seq[probe_idx].to(device)
            probe_itf = int_seq_full[probe_idx].to(device)
            probe_ir = int_res_seq[probe_idx].to(device)
            probe_tm = tgt_mask_seq[probe_idx].to(device)
            probe_olg = old_lg_sel[:probe_n].to(device)
            probe_oilg = old_ilg_sel[:probe_n].to(device) if old_ilg_sel is not None else None
            probe_otlg = old_tlg_sel[:probe_n].to(device) if old_tlg_sel is not None else None
            sr_try = cur_sr
            disc_kl_lim = 0.45 * args.target_kl
            for retry in range(3):
                fl_try = 0
                for l in model.morris_layers():
                    fl_n, _ = l.commit_morris_step(step_rate=sr_try, **morris_kw)
                    fl_try += int(fl_n)
                model.clamp_morris_scales(args.min_scale, max_scale, max_med_ratio)
                with torch.no_grad():
                    lg_p, ilg_p, _, _, tlg_p = model.forward_flight_seq(
                        probe_ob, probe_ne, probe_h0, probe_itf, burn_in=K_burn, return_tgt=True,
                    )
                    dkl_t, _ = exact_flight_kl(
                        probe_olg, probe_oilg, lg_p, ilg_p,
                        probe_ir if ilg_p is not None else None,
                        turn_std, inv_bt, return_parts=False,
                        tgt_lg0=probe_otlg, tgt_lg=tlg_p,
                        tgt_mask=probe_tm if tlg_p is not None else None,
                    )
                    disc_kl_val = float(dkl_t.item())
                if disc_kl_val <= disc_kl_lim or retry == 2:
                    if disc_kl_val > args.target_kl:
                        # Hard safety reject if discrete jump still exceeds full target_kl
                        for l, sn in snaps.items():
                            l.restore_state(sn)
                            l.clear_grad_accum()
                        flips = 0
                    else:
                        flips = fl_try
                    break
                for l, sn in snaps.items():
                    l.restore_state(sn)
                sr_try = sr_try * (0.85 * disc_kl_lim / max(disc_kl_val, 1e-6))

            # Stage 3 prep: freeze Morris accumulation during float-head co-adaptation epochs!
            for l in model.morris_layers():
                l.accum_enabled = False
                l.clear_grad_accum()
        else:
            for l in model.morris_layers():
                l.accum_enabled = True
                l.clear_grad_accum()

        # Save a lightweight snapshot into PPG ring buffer (keep last 2 rollouts) if --ppg-aux-every > 0
        if args.ppg_aux_every > 0 and model.v_aux is not None:
            take_p = min(max_seqs, 1024)
            p_idx = sel_seqs[:take_p]
            ppg_buf.append((
                obs_seq[p_idx].clone(), new_seq[p_idx].clone(), h0_seq[p_idx].clone(),
                int_seq_full[p_idx].clone(), int_res_seq[p_idx].clone(),
                old_lg_sel[:take_p].clone(), ret_seq[p_idx].clone(),
            ))
            if len(ppg_buf) > 2:
                ppg_buf.pop(0)

        # Flight & Intent PPO / ASPO Epochs (Stage 3 co-adaptation when --flip-then-project!)
        # When 100%-data cached space critic already trained above, skip redundant critic forward/step inside actor loop!
        skip_inline_critic = trained_space_critic_cached and (not is_critic_warmup)
        if is_critic_warmup and trained_space_critic_cached:
            vf_loss_sum = vf_loss_cached
            n_mb = 1
        for ep_i in range(0 if (is_critic_warmup and trained_space_critic_cached) else args.ppo_epochs):
            if kl_exceeded:
                break
            if args.morris_snr and not args.flip_then_project:
                # Epoch-1-only clean on-policy Morris accumulation (excludes Epoch-2 clipped grads!)
                for l in model.morris_layers():
                    l.accum_enabled = (ep_i == 0)
            perm_pos = torch.randperm(max_seqs)
            ep_kl_sum = 0.0
            ep_mb = 0
            for s in range(0, max_seqs, mb_seqs):
                pos = perm_pos[s : s + mb_seqs]
                if pos.numel() < 8:
                    continue
                idx = sel_seqs[pos]
                ob_d = obs_seq[idx].to(device, dtype=torch.float32, non_blocking=True)
                ne_d = new_seq[idx].to(device, non_blocking=True)
                h0_d = h0_seq[idx].to(device, non_blocking=True)
                itf_d = int_seq_full[idx].to(device, non_blocking=True)

                if not skip_inline_critic:
                    opt_critic.zero_grad()
                if not is_critic_warmup:
                    opt_actor.zero_grad()

                model._track_attn_ent = bool(args.attn_res_ent > 0.0 and model.attn_res and not is_critic_warmup)
                model._attn_ent_terms = []
                logits_s, ilg_s, hs_s, zs_s, tlg_s = c_forward_flight_seq(ob_d, ne_d, h0_d, itf_d, burn_in=K_burn, return_tgt=True)
                attn_ent_terms = model._attn_ent_terms
                model._track_attn_ent = False
                model._attn_ent_terms = []
                B_s = idx.numel()
                if not skip_inline_critic:
                    vf_loss = model.value_space_loss(
                        zs_s.reshape(B_s * T, -1),
                        hs_s.reshape(B_s * T, -1),
                        ret_seq[idx].to(device).reshape(B_s * T),
                        ret_slow_seq[idx].to(device).reshape(B_s * T),
                        ph_seq[idx].to(device).reshape(B_s * T, 4) if model.use_phase_critic else None,
                    )
                else:
                    vf_loss = logits_s.new_tensor(0.0)

                if is_critic_warmup:
                    vf_loss.backward()
                    torch.nn.utils.clip_grad_norm_(critic_params, 2.0)
                    opt_critic.step()
                    vf_loss_sum += float(vf_loss.item())
                    n_mb += 1
                    continue

                ac_d = act_seq[idx].to(device)
                it_d = int_seq[idx].to(device)
                ir_d = int_res_seq[idx].to(device)
                ta_d = tgt_act_seq[idx].to(device)
                tm_d = tgt_mask_seq[idx].to(device)
                adv_d = adv_seq[idx].to(device)
                olg_d = old_lg_sel[pos].to(device)
                oilg_d = old_ilg_sel[pos].to(device) if old_ilg_sel is not None else None
                otlg_d = old_tlg_sel[pos].to(device) if old_tlg_sel is not None else None
                is_w_mb = seq_is_w_t[pos].to(device) if seq_is_w_t is not None else None
                safe_mask_mb = (
                    (ob_d[:, K_burn:, 60] > 0.5).float()
                    if (model.v12 and args.sentry_mask_fire_ent)
                    else None
                )
                if args.aspo_cispo:
                    pi_loss, ent = aspo_factorized_flight_loss(
                        logits_s, ilg_s, olg_d, oilg_d,
                        ac_d, it_d if ilg_s is not None else None, ir_d if ilg_s is not None else None, adv_d,
                        turn_std, inv_bt, seq_is_w=is_w_mb,
                        fire_ent_mult=args.fire_ent_mult,
                        safe_orbit_mask=safe_mask_mb,
                        tgt_lg_s=tlg_s, old_tgt_lg_s=otlg_d,
                        tgt_act_s=ta_d if tlg_s is not None else None,
                        tgt_mask_s=tm_d if tlg_s is not None else None,
                    )
                    ekl_t, _ = exact_flight_kl(
                        olg_d, oilg_d, logits_s, ilg_s,
                        ir_d if ilg_s is not None else None,
                        turn_std, inv_bt, return_parts=False,
                        tgt_lg0=otlg_d, tgt_lg=tlg_s,
                        tgt_mask=tm_d if tlg_s is not None else None,
                    )
                    approx_kl = float(ekl_t.item())
                else:
                    l_b = (logits_s[:, :, 1:] * inv_bt).clamp(-14.0, 14.0)
                    lp_t = -0.5 * ((ac_d[:, :, 0] - logits_s[:, :, 0]).pow(2) * inv_var_turn)
                    lp_b = -F.binary_cross_entropy_with_logits(l_b, ac_d[:, :, 1:], reduction="none").sum(dim=-1)
                    new_lp = lp_t + lp_b
                    ent_ext = logits_s.new_tensor(0.0)
                    if ilg_s is not None:
                        l_i = F.log_softmax((ilg_s * inv_bt).clamp(-14.0, 14.0), dim=-1)
                        new_lp = new_lp + l_i.gather(-1, it_d.unsqueeze(-1)).squeeze(-1) * ir_d
                        ent_ext = ent_ext + 0.25 * (-(l_i.exp() * l_i).sum(dim=-1)).mean()
                    if tlg_s is not None:
                        v_sl = (otlg_d if otlg_d is not None else tlg_s.detach()) > -1e8
                        l_t = F.log_softmax((tlg_s * inv_bt).masked_fill(~v_sl, -1e9), dim=-1)
                        new_lp = new_lp + l_t.gather(-1, ta_d.unsqueeze(-1)).squeeze(-1) * tm_d
                        p_t = l_t.exp().masked_fill(~v_sl, 0.0)
                        ent_ext = ent_ext + 0.15 * (-(p_t * l_t.clamp(min=-20.0)).sum(dim=-1) * tm_d).mean()
                    log_ratio = (new_lp - old_lp_sel[pos].to(device)).clamp(-4.0, 4.0)
                    ratio = torch.exp(log_ratio)
                    surr1 = ratio * adv_d
                    surr2 = ratio.clamp(1.0 - 0.2, 1.0 + 0.2) * adv_d
                    j_min = torch.min(surr1, surr2)
                    if is_w_mb is not None:
                        j_min = j_min * is_w_mb.unsqueeze(1)
                    pi_loss = -j_min.mean()
                    p_b = torch.sigmoid(l_b)
                    bern_ent = F.softplus(-l_b) + (1.0 - p_b) * l_b
                    ent = bern_ent.mean() + ent_ext
                    if args.flip_then_project:
                        ekl_t, _ = exact_flight_kl(
                            olg_d, oilg_d, logits_s, ilg_s,
                            ir_d if ilg_s is not None else None,
                            turn_std, inv_bt, return_parts=False,
                            tgt_lg0=otlg_d, tgt_lg=tlg_s,
                            tgt_mask=tm_d if tlg_s is not None else None,
                        )
                        approx_kl = float(ekl_t.item())
                    else:
                        ekl_t = None
                        approx_kl = float(((ratio - 1.0) - log_ratio).mean().item())

                logit_reg = (
                    2.0e-3 * logits_s[:, :, 0].pow(2).mean()
                    + 1.5e-4 * logits_s[:, :, 1:].pow(2).mean()
                    + (1.5e-4 * ilg_s.pow(2).mean() if ilg_s is not None else 0.0)
                )
                extra_loss = logit_reg
                if args.flip_then_project and ekl_t is not None:
                    extra_loss = extra_loss + 0.05 * ekl_t
                if args.bl_sign:
                    obs_eval = ob_d[:, K_burn:].reshape(B_s * T, O)
                    extra_loss = extra_loss + encoder_equilibrium_loss(
                        obs_eval, zs_s.reshape(B_s * T, -1),
                        model.ship_cnt_off, model.proj_cnt_off, model.ast_cnt_off,
                        model.ore_cnt_off, model.planet_cnt_off, model.radar_off,
                    )

                if args.attn_res_ent > 0.0 and attn_ent_terms:
                    extra_loss = extra_loss - args.attn_res_ent * torch.stack(attn_ent_terms).mean()

                total_loss = pi_loss + (0.0 if skip_inline_critic else 0.5 * vf_loss) - ent_coef * ent + extra_loss
                total_loss.backward()
                if model.v13 and args.v13_col_boost > 1.0:
                    if model.core_enc.weight.grad is not None:
                        model.core_enc.weight.grad[:, 68:76].mul_(args.v13_col_boost)
                    if model.pl1.weight.grad is not None:
                        model.pl1.weight.grad[:, 12:16].mul_(args.v13_col_boost)
                torch.nn.utils.clip_grad_norm_(actor_float_params, 1.0)
                if not skip_inline_critic:
                    torch.nn.utils.clip_grad_norm_(critic_params, 2.0)
                opt_actor.step()
                if not skip_inline_critic:
                    opt_critic.step()
                # Enforce per-step bounded scale ceiling so Adam can never grow outlier negative-sink channels!
                model.clamp_morris_scales(args.min_scale, max_scale, max_med_ratio)
                if model.attn_res and model.attn_res_q is not None and args.attn_res_q_max > 0.0:
                    with torch.no_grad():
                        qn = model.attn_res_q.norm(dim=-1, keepdim=True).clamp_min(1e-8)
                        model.attn_res_q.mul_(torch.clamp(args.attn_res_q_max / qn, max=1.0))

                with torch.no_grad():
                    pi_loss_sum += float(pi_loss.item())
                    vf_loss_sum += vf_loss_cached if skip_inline_critic else float(vf_loss.item())
                    kl_sum += approx_kl
                    ep_kl_sum += approx_kl
                    n_mb += 1
                    ep_mb += 1
                    if args.aspo_cispo or args.flip_then_project:
                        if ep_mb >= 4 and (ep_kl_sum / ep_mb) > args.target_kl:
                            kl_exceeded = True
                            break
                    elif approx_kl > args.target_kl:
                        kl_exceeded = True
                        break

        # Stage 3b: Optional Zero-IS KL-Anchored Off-Policy Flight AWR polish on float heads/encoders!
        if retrace_actor_pack is not None and float(args.offpol_flight_awr_coef) > 0.0 and not is_critic_warmup and not kl_exceeded:
            n_ra = int(retrace_actor_pack["obs"].shape[0])
            ra_bs = min(128, n_ra)
            n_ra_batches = min(4, max(1, n_ra // max(1, ra_bs)))
            perm_ra = torch.randperm(n_ra)
            for rb_i in range(n_ra_batches):
                ri = perm_ra[rb_i * ra_bs : (rb_i + 1) * ra_bs]
                if ri.numel() < 16:
                    continue
                opt_actor.zero_grad()
                ra_ob = retrace_actor_pack["obs"][ri].to(device, dtype=torch.float32)
                ra_ac = retrace_actor_pack["act"][ri].to(device, dtype=torch.float32)
                ra_ne = retrace_actor_pack["is_new"][ri].to(device)
                ra_anc = retrace_actor_pack["anc_lg"][ri].to(device, dtype=torch.float32)
                ra_adv = retrace_actor_pack["adv"][ri].to(device)
                ra_h0 = torch.zeros((ri.numel(), model.gru_h), device=device, dtype=torch.float32)
                ra_lg, _, _, _ = model.forward_flight_seq(ra_ob, ra_ne, ra_h0)
                l_fl_awr, kl_fl_awr = flight_awr_loss(
                    ra_lg, ra_anc, ra_ac, ra_adv, turn_std, inv_bt,
                    beta=float(args.offpol_flight_awr_beta), w_max=6.0, kl_coef=0.45,
                )
                (float(args.offpol_flight_awr_coef) * l_fl_awr).backward()
                torch.nn.utils.clip_grad_norm_(actor_float_params, 1.0)
                opt_actor.step()
                model.clamp_morris_scales(args.min_scale, max_scale, max_med_ratio)
                if kl_fl_awr > args.target_kl:
                    break

        for l in model.morris_layers():
            l.accum_enabled = True

        # Update Dock Head (ZERO STE, PPO/HL-Gauss + optional multi-update off-policy replay!)
        if dk_obs_t.shape[0] >= 2:
            dk_h_d = dk_h_t.to(device)
            dk_obs_d = dk_obs_t.to(device)
            dk_act_d = dk_act_t.to(device)
            dk_oldp_d = dk_oldp_t.to(device)
            dk_ret_d = dk_ret_t.to(device)
            dk_phase_oh_t = F.one_hot(torch.from_numpy(dk_phase_np).long().clamp(0, 3), num_classes=4).float() if model.use_phase_critic else torch.zeros((dk_obs_t.shape[0], 4))
            with torch.no_grad():
                if iql_critic is not None and ema_iql_critic is not None:
                    _, v_dk0_d = ema_iql_critic.dock_iql_advantage(
                        dk_obs_core_t.to(device), dk_obs_d, dk_act_d,
                        dk_phase_oh_t.to(device) if model.use_phase_critic else None,
                    )
                    v_dk0 = v_dk0_d.cpu()
                else:
                    v_dk0 = model.value_dock(dk_h_d, dk_obs_d).cpu()
                dk_adv_np = (dk_ret_t - v_dk0).numpy()
                if args.dtvb_smdp or args.hl_gauss:
                    dk_adv_np, _, _ = apply_phase_and_twin_norm(
                        dk_adv_np, dk_match_np, dk_phase_np, None, paired_twins=False, alpha_ema=0.5,
                    )
                    dk_adv_cpu = torch.from_numpy(dk_adv_np)
                else:
                    dk_adv_cpu = (dk_ret_t - v_dk0)
                    dk_adv_cpu = (dk_adv_cpu - dk_adv_cpu.mean()) / (dk_adv_cpu.std() + 1e-5)
                dk_old_lp_cpu = dk_act_t * torch.log(dk_oldp_t) + (1.0 - dk_act_t) * torch.log(1.0 - dk_oldp_t)
            if iql_critic is not None and iql_replay is not None and opt_iql_critic is not None:
                iql_replay.add_dock(dk_h_t, dk_obs_core_t, dk_obs_t, dk_act_t, dk_ret_t, dk_phase_oh_t)
                dk_all_buf = iql_replay.all_dock()
                if dk_all_buf is not None:
                    n_db = dk_all_buf["obs"].shape[0]
                    db_bs = min(512, n_db)
                    for _ in range(4):
                        pb = torch.randperm(n_db)
                        n_dk_b = 0
                        for b0 in range(0, n_db, db_bs):
                            bi = pb[b0 : b0 + db_bs]
                            if bi.numel() < 8:
                                continue
                            opt_iql_critic.zero_grad()
                            lq_d, lv_d = iql_critic.dock_iql_loss(
                                dk_all_buf["core"][bi].to(device, dtype=torch.float32),
                                dk_all_buf["obs"][bi].to(device),
                                dk_all_buf["act"][bi].to(device),
                                dk_all_buf["ret"][bi].to(device),
                                dk_all_buf["ph"][bi].to(device) if model.use_phase_critic else None,
                            )
                            (lq_d + 0.5 * lv_d).backward()
                            torch.nn.utils.clip_grad_norm_(iql_critic.parameters(), 2.0)
                            opt_iql_critic.step()
                            n_dk_b += 1
                        if n_dk_b > 0:
                            iql_critic.commit_dock_morris(step_rate=36.0, ema_beta=0.95, mom_beta=0.85, known_grad_n=n_dk_b)
                    if ema_iql_critic is not None:
                        ema_iql_critic.ema_update_from(iql_critic, tau=0.25)
            else:
                for _ in range(10 if model.hl_gauss else 3):
                    opt_critic.zero_grad()
                    model.value_dock_loss(dk_h_d, dk_obs_d, dk_ret_d).backward()
                    opt_critic.step()
            if not is_critic_warmup:
                if args.shop_replay_updates > 1 and iql_critic is None:
                    dock_actor_buf.append((dk_h_t.clone(), dk_obs_t.clone(), dk_act_t.clone(), dk_old_lp_cpu.clone(), dk_adv_cpu.clone()))
                    if len(dock_actor_buf) > args.shop_replay_updates:
                        dock_actor_buf.pop(0)
                    r_dk_h = torch.cat([x[0] for x in dock_actor_buf], dim=0).to(device)
                    r_dk_o = torch.cat([x[1] for x in dock_actor_buf], dim=0).to(device)
                    r_dk_a = torch.cat([x[2] for x in dock_actor_buf], dim=0).to(device)
                    r_dk_lp = torch.cat([x[3] for x in dock_actor_buf], dim=0).to(device)
                    r_dk_adv = torch.cat([x[4] for x in dock_actor_buf], dim=0).to(device)
                else:
                    r_dk_h, r_dk_o, r_dk_a = dk_h_d, dk_obs_d, dk_act_d
                    r_dk_lp, r_dk_adv = dk_old_lp_cpu.to(device), dk_adv_cpu.to(device)
                for _ in range(3):
                    opt_actor.zero_grad()
                    lg_dk = model.dock_logit(r_dk_h, r_dk_o).clamp(-14.0, 14.0)
                    new_dk_lp = -F.binary_cross_entropy_with_logits(lg_dk, r_dk_a, reduction="none")
                    p_dk = torch.sigmoid(lg_dk)
                    ent_dk = (F.softplus(-lg_dk) + (1.0 - p_dk) * lg_dk).mean()
                    r_dk = torch.exp((new_dk_lp - r_dk_lp).clamp(-4.0, 4.0))
                    l_dk = -torch.min(r_dk * r_dk_adv, r_dk.clamp(0.8, 1.2) * r_dk_adv).mean() - 0.01 * ent_dk
                    l_dk.backward()
                    opt_actor.step()
                    dk_loss_sum += float(l_dk.item())
                # Zero-IS Off-Policy AWR over 24-update Dock IQL Replay!
                if iql_critic is not None and iql_replay is not None and len(iql_replay.dock_entries) >= 2 and args.shop_awr_coef > 0.0:
                    dk_all_buf = iql_replay.all_dock()
                    if dk_all_buf is not None:
                        n_db = dk_all_buf["obs"].shape[0]
                        k_dk = min(2048, n_db)
                        di = torch.randperm(n_db)[:k_dk]
                        dh_b = dk_all_buf["h"][di].to(device)
                        dc_b = dk_all_buf["core"][di].to(device, dtype=torch.float32)
                        do_b = dk_all_buf["obs"][di].to(device)
                        da_b = dk_all_buf["act"][di].to(device)
                        dp_b = dk_all_buf["ph"][di].to(device) if model.use_phase_critic else None
                        with torch.no_grad():
                            dk_iql_adv, _ = (ema_iql_critic or iql_critic).dock_iql_advantage(dc_b, do_b, da_b, dp_b)
                            dk_anc_lg = model.dock_logit(dh_b, do_b).clamp(-14.0, 14.0)
                            dk_anc_p = torch.sigmoid(dk_anc_lg)
                            adv_n = (dk_iql_adv - dk_iql_adv.mean()) / dk_iql_adv.std().clamp(min=1e-4)
                            w_dk = torch.exp((adv_n / max(0.1, float(args.shop_awr_beta))).clamp(-6.0, 4.0)).clamp(0.0, 10.0)
                            w_dk = w_dk / w_dk.mean().clamp(min=1e-4)
                        for _ in range(2):
                            opt_actor.zero_grad()
                            lg_d = model.dock_logit(dh_b, do_b).clamp(-14.0, 14.0)
                            bce_d = F.binary_cross_entropy_with_logits(lg_d, da_b, reduction="none")
                            kl_d = (dk_anc_p * (F.softplus(-lg_d) - F.softplus(-dk_anc_lg)) + (1.0 - dk_anc_p) * (F.softplus(lg_d) - F.softplus(dk_anc_lg))).mean()
                            l_dk_awr = float(args.shop_awr_coef) * ((w_dk * bce_d).mean() + float(args.shop_awr_kl) * kl_d)
                            l_dk_awr.backward()
                            opt_actor.step()

        # Update Universal Shopper Head (ZERO STE, Asymmetric Clip-PPO + per-phase std scaling + 3-update off-policy replay!)
        shop_ev = 0.0
        if sh_cands_t.shape[0] >= 4:
            c_rng = torch.arange(MC).unsqueeze(0)
            sh_msk = c_rng < sh_nc_t.unsqueeze(1)
            inv_sh_t = 1.0 / max(0.2, bern_temp)
            sh_phase_oh_t = F.one_hot(torch.from_numpy(sh_phase_np).long().clamp(0, 3), num_classes=4).float() if model.use_phase_critic else None
            sh_h_d = sh_h_t.to(device)
            sh_cands_d = sh_cands_t.to(device)
            sh_msk_d = sh_msk.to(device)
            sh_act_d = sh_act_t.to(device)
            sh_ret_d = sh_ret_t.to(device)
            sh_ph_d = sh_phase_oh_t.to(device) if sh_phase_oh_t is not None else None
            sh_core_d = sh_obs_core_t.to(device)
            with torch.no_grad():
                if iql_critic is not None and ema_iql_critic is not None:
                    _, q_sh0_d, v_sh0_d = ema_iql_critic.shop_iql_advantage(sh_core_d, sh_cands_d, sh_msk_d, sh_act_d, sh_ph_d)
                    v_sh0 = v_sh0_d.cpu()
                    sh_v_np = v_sh0_d.cpu().numpy()
                else:
                    v_sh0 = model.value_shop(sh_h_d, sh_cands_d, sh_msk_d, sh_ph_d).cpu()
                    sh_v_np = v_sh0.numpy()
                sh_r_np = sh_ret_t.numpy()
                sh_var = float(np.var(sh_r_np))
                shop_ev = 1.0 - float(np.var(sh_r_np - sh_v_np)) / max(1e-6, sh_var) if sh_var > 1e-6 else 0.0
                # Per-phase std scaling (keeps phase mean signal intact for small slices while equalizing scale!)
                sh_adv_np = (sh_ret_t - v_sh0).numpy().astype(np.float32)
                g_std = float(np.std(sh_adv_np)) + 1e-5
                sh_adv_np = sh_adv_np - float(np.mean(sh_adv_np))
                for ph_k in np.unique(sh_phase_np):
                    pm = sh_phase_np == ph_k
                    if int(pm.sum()) >= 8:
                        p_std = float(np.std(sh_adv_np[pm]))
                        sh_adv_np[pm] /= max(0.25 * g_std, p_std + 1e-5)
                    else:
                        sh_adv_np[pm] /= g_std
                sh_adv_c = torch.from_numpy(sh_adv_np)
                if args.shop_ev_gate:
                    ev_scale = min(1.0, max(0.35, 0.35 + 0.65 * max(0.0, shop_ev) / 0.35))
                    sh_adv_c = sh_adv_c * ev_scale
                lg_sh0 = (model.shop_logits(sh_h_d, sh_cands_d) * inv_sh_t).masked_fill(~sh_msk_d, -1e9)
                sh_oldlp_exact = F.log_softmax(lg_sh0, dim=-1).gather(1, sh_act_d.unsqueeze(1)).squeeze(1).cpu()
            # Fit shop critic (either v20 24-update Expectile-IQL Twin Q-Critic, or legacy rolling state critic)
            if iql_critic is not None and iql_replay is not None and opt_iql_critic is not None:
                iql_replay.add_shop(
                    sh_h_t, sh_obs_core_t, sh_cands_t, sh_msk, sh_act_t, sh_ret_t,
                    sh_phase_oh_t if sh_phase_oh_t is not None else torch.zeros((sh_cands_t.shape[0], 4)),
                )
                sh_all_buf = iql_replay.all_shop()
                if sh_all_buf is not None:
                    n_sb = sh_all_buf["cands"].shape[0]
                    sb_bs = min(1024, n_sb)
                    n_sh_iql_ep = 6 if is_critic_warmup else 4
                    for _ in range(n_sh_iql_ep):
                        pb = torch.randperm(n_sb)
                        n_sh_b = 0
                        for b0 in range(0, n_sb, sb_bs):
                            bi = pb[b0 : b0 + sb_bs]
                            if bi.numel() < 8:
                                continue
                            opt_iql_critic.zero_grad()
                            lq_s, lv_s = iql_critic.shop_iql_loss(
                                sh_all_buf["core"][bi].to(device, dtype=torch.float32),
                                sh_all_buf["cands"][bi].to(device, dtype=torch.float32),
                                sh_all_buf["mask"][bi].to(device),
                                sh_all_buf["act"][bi].to(device),
                                sh_all_buf["ret"][bi].to(device),
                                sh_all_buf["ph"][bi].to(device) if model.use_phase_critic else None,
                            )
                            (lq_s + 0.5 * lv_s).backward()
                            torch.nn.utils.clip_grad_norm_(iql_critic.parameters(), 2.0)
                            opt_iql_critic.step()
                            n_sh_b += 1
                        if n_sh_b > 0:
                            iql_critic.commit_shop_morris(step_rate=36.0, ema_beta=0.95, mom_beta=0.85, known_grad_n=n_sh_b)
                    if ema_iql_critic is not None:
                        ema_iql_critic.ema_update_from(iql_critic, tau=0.25)
            elif args.shop_critic_buf > 1:
                sh_critic_buf.append((
                    sh_h_t.detach().clone(),
                    sh_cands_t.detach().clone(),
                    sh_msk.detach().clone(),
                    sh_ret_t.detach().clone(),
                    sh_phase_oh_t.detach().clone() if sh_phase_oh_t is not None else None,
                ))
                if len(sh_critic_buf) > args.shop_critic_buf:
                    sh_critic_buf.pop(0)
                buf_h = torch.cat([x[0] for x in sh_critic_buf], dim=0)
                buf_c = torch.cat([x[1] for x in sh_critic_buf], dim=0)
                buf_m = torch.cat([x[2] for x in sh_critic_buf], dim=0)
                buf_r = torch.cat([x[3] for x in sh_critic_buf], dim=0)
                buf_p = torch.cat([x[4] for x in sh_critic_buf], dim=0) if sh_phase_oh_t is not None else None
                n_buf = buf_h.shape[0]
                sh_bs = min(256, n_buf)
                n_sh_ep = args.shop_critic_epochs if args.shop_critic_epochs > 0 else 2
                for _ in range(n_sh_ep):
                    perm_b = torch.randperm(n_buf)
                    for b0 in range(0, n_buf, sh_bs):
                        bi = perm_b[b0 : b0 + sh_bs]
                        if bi.numel() < 4:
                            continue
                        opt_shop_critic.zero_grad()
                        model.value_shop_loss(
                            buf_h[bi].to(device), buf_c[bi].to(device), buf_m[bi].to(device), buf_r[bi].to(device),
                            buf_p[bi].to(device) if buf_p is not None else None,
                        ).backward()
                        torch.nn.utils.clip_grad_norm_(shop_critic_params, 2.0)
                        opt_shop_critic.step()
            else:
                n_sh_ep = args.shop_critic_epochs if args.shop_critic_epochs > 0 else (12 if (model.hl_gauss or model.dtvb_smdp) else 4)
                for _ in range(n_sh_ep):
                    opt_shop_critic.zero_grad()
                    model.value_shop_loss(sh_h_d, sh_cands_d, sh_msk_d, sh_ret_d, sh_ph_d).backward()
                    opt_shop_critic.step()
            if not is_critic_warmup:
                if args.shop_replay_updates > 1 and iql_critic is None:
                    shop_actor_buf.append((
                        sh_h_t.clone(), sh_cands_t.clone(), sh_msk.clone(), sh_act_t.clone(),
                        sh_oldlp_exact.clone(), sh_adv_c.clone(),
                    ))
                    if len(shop_actor_buf) > args.shop_replay_updates:
                        shop_actor_buf.pop(0)
                    r_sh_h = torch.cat([x[0] for x in shop_actor_buf], dim=0).to(device)
                    r_sh_c = torch.cat([x[1] for x in shop_actor_buf], dim=0).to(device)
                    r_sh_m = torch.cat([x[2] for x in shop_actor_buf], dim=0).to(device)
                    r_sh_a = torch.cat([x[3] for x in shop_actor_buf], dim=0).to(device)
                    r_sh_lp = torch.cat([x[4] for x in shop_actor_buf], dim=0).to(device)
                    r_sh_adv = torch.cat([x[5] for x in shop_actor_buf], dim=0).to(device)
                else:
                    r_sh_h, r_sh_c, r_sh_m, r_sh_a = sh_h_d, sh_cands_d, sh_msk_d, sh_act_d
                    r_sh_lp, r_sh_adv = sh_oldlp_exact.to(device), sh_adv_c.to(device)
                sh_l2_coef = float(getattr(args, "shop_logit_l2", 1.0e-3))
                for _ in range(3):
                    opt_shop.zero_grad()
                    raw_lg_sh = model.shop_logits(r_sh_h, r_sh_c)
                    sh_reg = sh_l2_coef * (raw_lg_sh.pow(2) * r_sh_m.float()).sum() / r_sh_m.float().sum().clamp(min=1.0)
                    if args.aspo_cispo:
                        l_sh, sh_kl = cispo_shop_loss(raw_lg_sh, r_sh_lp, r_sh_a, r_sh_adv, r_sh_m, inv_sh_t)
                        l_sh = l_sh + sh_reg
                    else:
                        lg_sh = (raw_lg_sh * inv_sh_t).masked_fill(~r_sh_m, -1e9)
                        log_probs = F.log_softmax(lg_sh, dim=-1)
                        new_sh_lp = log_probs.gather(1, r_sh_a.unsqueeze(1)).squeeze(1)
                        log_r_sh = (new_sh_lp - r_sh_lp).clamp(-4.0, 4.0)
                        r_sh = torch.exp(log_r_sh)
                        probs_sh = torch.exp(log_probs).masked_fill(~r_sh_m, 0.0)
                        ent_sh = -(probs_sh * log_probs.clamp(min=-20.0)).sum(dim=-1).mean()
                        l_sh = -torch.min(r_sh * r_sh_adv, r_sh.clamp(0.8, 1.2) * r_sh_adv).mean() - 0.008 * ent_sh + sh_reg
                        sh_kl = float(((r_sh - 1.0) - log_r_sh).mean().item())
                    l_sh.backward()
                    if model.v13 and args.v13_col_boost > 1.0 and model.sh1.weight.grad is not None:
                        model.sh1.weight.grad[:, -8:].mul_(args.v13_col_boost)
                    torch.nn.utils.clip_grad_norm_(shop_params, 1.0)
                    opt_shop.step()
                    sh_loss_sum += float(l_sh.item())
                    if sh_kl > 0.03:
                        break
                # Zero-IS Off-Policy AWR over 24-update Shop IQL Replay (fresh Q_min - V^tau advantages!)
                if iql_critic is not None and iql_replay is not None and len(iql_replay.shop_entries) >= 2 and args.shop_awr_coef > 0.0:
                    sh_all_buf = iql_replay.all_shop()
                    if sh_all_buf is not None:
                        n_sb = sh_all_buf["cands"].shape[0]
                        k_sh = min(4096, n_sb)
                        si = torch.randperm(n_sb)[:k_sh]
                        sh_b_h = sh_all_buf["h"][si].to(device)
                        sh_b_core = sh_all_buf["core"][si].to(device, dtype=torch.float32)
                        sh_b_c = sh_all_buf["cands"][si].to(device, dtype=torch.float32)
                        sh_b_m = sh_all_buf["mask"][si].to(device)
                        sh_b_a = sh_all_buf["act"][si].to(device)
                        sh_b_ph = sh_all_buf["ph"][si].to(device) if model.use_phase_critic else None
                        with torch.no_grad():
                            adv_iql_sh, _, _ = (ema_iql_critic or iql_critic).shop_iql_advantage(sh_b_core, sh_b_c, sh_b_m, sh_b_a, sh_b_ph)
                            anc_lg_sh = model.shop_logits(sh_b_h, sh_b_c)
                        for _ in range(2):
                            opt_shop.zero_grad()
                            live_lg_sh = model.shop_logits(sh_b_h, sh_b_c)
                            l_awr, kl_awr = shop_awr_loss(
                                live_lg_sh, anc_lg_sh, sh_b_a, adv_iql_sh, sh_b_m, inv_sh_t,
                                beta=float(args.shop_awr_beta),
                                w_max=12.0,
                                kl_coef=float(args.shop_awr_kl),
                            )
                            sh_awr_reg = sh_l2_coef * (live_lg_sh.pow(2) * sh_b_m.float()).sum() / sh_b_m.float().sum().clamp(min=1.0)
                            (float(args.shop_awr_coef) * l_awr + sh_awr_reg).backward()
                            torch.nn.utils.clip_grad_norm_(shop_params, 1.0)
                            opt_shop.step()
                            if kl_awr > 0.04:
                                break

        # Standard post-epoch Morris commit (skipped when --flip-then-project already committed cleanly in Stage 2!)
        avg_kl = kl_sum / max(1, n_mb)
        if not args.flip_then_project and not is_critic_warmup and avg_kl <= 2.5 * args.target_kl:
            sr_eff = cur_sr * min(1.0, args.target_kl / max(avg_kl, 1e-6))
            for l in model.morris_layers():
                fl_n, _ = l.commit_morris_step(step_rate=sr_eff, **morris_kw)
                flips += int(fl_n)
            model.clamp_morris_scales(args.min_scale, max_scale, max_med_ratio)

        # Update Polyak-EMA space critic (0.85 * ema + 0.15 * live)
        with torch.no_grad():
            for m_ema, m_live in ((ema_v_in, model.v_in), (ema_v_r1, model.v_r1), (ema_v_out, model.v_out)):
                for pe, pl in zip(m_ema.parameters(), m_live.parameters()):
                    pe.mul_(0.85).add_(pl, alpha=0.15)

        # Optional v20 1-Bit Notch MR.Q / REPPO Multi-Horizon Latent World Model + Hazard Predictor
        # Runs EVEN during critic_warmup with detach_encoder=True so predictor heads warm up before touching encoders!
        mrq_stats = ""
        if mrq_model is not None and ema_enc_model is not None and opt_mrq is not None and traj_replay is not None:
            for l in model.morris_layers():
                l.accum_enabled = False
            mrq_chunks = traj_replay.sample_rlpd_chunks(
                total_chunks=max(128, int(args.mrq_steps) * 64),
                fresh_frac=0.50,
            )
            if mrq_chunks:
                m_obs = torch.cat([c["obs"] for c in mrq_chunks], dim=0)
                m_act = torch.cat([c["act"] for c in mrq_chunks], dim=0)
                m_rew = torch.cat([c["rew"] for c in mrq_chunks], dim=0)
                m_done = torch.cat([c["done"] for c in mrq_chunks], dim=0)
                m_new = torch.cat([c["is_new"] for c in mrq_chunks], dim=0)
                n_mc = m_obs.shape[0]
                m_bs = 64
                eq_kw = {
                    "ship_cnt_off": model.ship_cnt_off,
                    "proj_cnt_off": model.proj_cnt_off,
                    "ast_cnt_off": model.ast_cnt_off,
                    "ore_cnt_off": model.ore_cnt_off,
                    "planet_cnt_off": model.planet_cnt_off,
                    "radar_off": model.radar_off,
                } if args.bl_sign else None
                d_acc = r_acc = h_acc = 0.0
                n_ms = 0
                perm_m = torch.randperm(n_mc)
                mrq_notch_sr = cur_notch_sr
                for step_i in range(int(args.mrq_steps)):
                    s0 = (step_i * m_bs) % max(1, n_mc - m_bs + 1)
                    mi = perm_m[s0 : s0 + m_bs]
                    if mi.numel() < 16:
                        continue
                    opt_mrq.zero_grad()
                    m_loss, m_info = mrq_model.compute_loss(
                        model,
                        ema_enc_model,
                        m_obs[mi].to(device, dtype=torch.float32),
                        m_act[mi].to(device, dtype=torch.float32),
                        m_rew[mi].to(device),
                        m_done[mi].to(device),
                        m_new[mi].to(device),
                        dyn_coef=float(args.mrq_dyn_coef),
                        rew_coef=float(args.mrq_rew_coef),
                        haz_coef=float(args.mrq_haz_coef),
                        detach_encoder=is_critic_warmup,
                        eq_kwargs=eq_kw,
                    )
                    m_loss.backward()
                    if not is_critic_warmup:
                        torch.nn.utils.clip_grad_norm_(enc_params, 1.0)
                    torch.nn.utils.clip_grad_norm_(mrq_model.parameters(), 2.0)
                    opt_mrq.step()
                    mrq_model.commit_morris(step_rate=mrq_notch_sr, ema_beta=0.92, mom_beta=0.75)
                    d_acc += m_info["dyn"]
                    r_acc += m_info["rew"]
                    h_acc += m_info["haz"]
                    n_ms += 1
                if not is_critic_warmup:
                    update_ema_encoder_weights(ema_enc_model, model, enc_prefixes, tau=float(args.mrq_ema_tau))
                if n_ms > 0:
                    mrq_stats = f" mrq={d_acc/n_ms:.2f}/{r_acc/n_ms:.2f}/{h_acc/n_ms:.2f}"

        # Optional PPG Auxiliary Representation Distillation into the 1-Bit Trunk (Rank #2b SOTA!)
        if args.ppg_aux_every > 0 and model.v_aux is not None and not is_critic_warmup and (upd % args.ppg_aux_every == 0) and ppg_buf:
            ppg_snaps = [l.snapshot_state() for l in model.morris_layers()] if args.flip_then_project else None
            for l in model.morris_layers():
                l.accum_enabled = True
                l.clear_grad_accum()
            for _aux_ep in range(2):
                for (b_obs, b_new, b_h0, b_int, b_ires, b_old_lg, b_ret) in ppg_buf:
                    bn = b_obs.shape[0]
                    for bs in range(0, bn, mb_seqs):
                        be = min(bn, bs + mb_seqs)
                        if be - bs < 8:
                            continue
                        opt_actor.zero_grad()
                        opt_critic.zero_grad()
                        bo_d = b_obs[bs:be].to(device, dtype=torch.float32)
                        bn_d = b_new[bs:be].to(device)
                        bh_d = b_h0[bs:be].to(device)
                        bi_d = b_int[bs:be].to(device)
                        br_d = b_ret[bs:be].to(device)
                        blg_d = b_old_lg[bs:be].to(device)
                        lg_a, ilg_a, hs_a, _, h3_a = model.forward_flight_seq(
                            bo_d, bn_d, bh_d, bi_d, burn_in=K_burn, return_h3=True,
                        )
                        v_aux_in = torch.cat([h3_a, hs_a], dim=-1).reshape(-1, model.res_h + model.gru_h)
                        v_aux_out = model.v_aux(v_aux_in)
                        if model.hl_codec is not None:
                            aux_v_loss = model.hl_codec.loss(v_aux_out, br_d.reshape(-1))
                        else:
                            aux_v_loss = F.mse_loss(v_aux_out.squeeze(-1), br_d.reshape(-1))
                        # KL-anchor flight logits so 1-bit trunk value distillation never disturbs steering/firing!
                        kl_turn_a = 0.5 * ((lg_a[..., 0] - blg_d[..., 0]) / max(1e-4, turn_std)).pow(2)
                        l0b = (blg_d[..., 1:] * inv_bt).clamp(-14.0, 14.0)
                        l1b = (lg_a[..., 1:] * inv_bt).clamp(-14.0, 14.0)
                        p0b = torch.sigmoid(l0b)
                        kl_bern_a = (p0b * (F.softplus(-l1b) - F.softplus(-l0b)) + (1.0 - p0b) * (F.softplus(l1b) - F.softplus(l0b))).sum(dim=-1)
                        aux_loss = aux_v_loss + 1.0 * (kl_turn_a + kl_bern_a).mean()
                        aux_loss.backward()
                        torch.nn.utils.clip_grad_norm_(actor_float_params, 1.0)
                        torch.nn.utils.clip_grad_norm_(critic_params, 2.0)
                        opt_actor.step()
                        opt_critic.step()
            if isinstance(model.v_aux, PureBitLinear):
                model.v_aux.commit_morris_step(step_rate=cur_notch_sr, ema_beta=0.95, mom_beta=0.80)
                model.v_aux.clamp_scale(min_scale=0.002, max_scale=4.0, max_median_ratio=5.0)
            if ppg_snaps is not None and ppg_buf:
                p_obs0, p_new0, p_h00, p_int0, _, _, _ = ppg_buf[-1]
                k_ck = min(128, p_obs0.shape[0])
                with torch.no_grad():
                    lg_p0, _, _, _ = model.forward_flight_seq(p_obs0[:k_ck].to(device, dtype=torch.float32), p_new0[:k_ck].to(device), p_h00[:k_ck].to(device), p_int0[:k_ck].to(device), burn_in=K_burn)
                ppg_sr = 0.6 * cur_sr
                for _bt in range(3):
                    fl_try = 0
                    for l in model.morris_layers():
                        fl_n, _ = l.commit_morris_step(step_rate=ppg_sr, **morris_kw)
                        fl_try += int(fl_n)
                    model.clamp_morris_scales(args.min_scale, max_scale, max_med_ratio)
                    with torch.no_grad():
                        lg_p1, _, _, _ = model.forward_flight_seq(p_obs0[:k_ck].to(device, dtype=torch.float32), p_new0[:k_ck].to(device), p_h00[:k_ck].to(device), p_int0[:k_ck].to(device), burn_in=K_burn)
                        dkl_p = float(exact_flight_kl(lg_p0, None, lg_p1, None, None, turn_std, inv_bt)[0].item())
                    if dkl_p <= 0.40 * args.target_kl:
                        flips += fl_try
                        break
                    for l, sn in zip(model.morris_layers(), ppg_snaps):
                        l.restore_state(sn)
                    ppg_sr *= 0.5
            else:
                for l in model.morris_layers():
                    fl_n, _ = l.commit_morris_step(step_rate=0.6 * cur_sr, **morris_kw)
                    flips += int(fl_n)
                model.clamp_morris_scales(args.min_scale, max_scale, max_med_ratio)
            if model.attn_res and model.attn_res_q is not None and args.attn_res_q_max > 0.0:
                with torch.no_grad():
                    qn = model.attn_res_q.norm(dim=-1, keepdim=True).clamp(min=1e-6)
                    model.attn_res_q.mul_(torch.clamp(args.attn_res_q_max / qn, max=1.0))

        flip_pct = 100.0 * flips / max(1, tot_w)
        mean_snr = float(np.mean([l.last_snr for l in model.morris_layers()]))
        uni_sc = float(np.mean([r["unifiedStats"]["avgScore"] for r in res]))
        uni_w = float(np.mean([r["unifiedStats"]["avgWorth"] for r in res]))
        uni_t = float(np.mean([r["unifiedStats"]["avgTier"] for r in res]))
        ch_rows = [r["champStats"] for r in res if r.get("champStats")]
        ch_sc = float(np.mean([x["avgScore"] for x in ch_rows])) if ch_rows else 0.0
        fire_pct = 100.0 * float(np.mean([r.get("firePriRate", 0.0) for r in res]))
        port_d = int(sum(r.get("portDeaths", 0) for r in res))
        port_a = int(sum(r.get("portAggros", 0) for r in res))
        port_w = int(sum(r.get("portWarns", 0) for r in res))
        sh_h = int(sum(r.get("shopBuys", {}).get("hull", 0) for r in res))
        sh_o = int(sum(r.get("shopBuys", {}).get("outfit", 0) for r in res))
        sh_s = int(sum(r.get("shopBuys", {}).get("save", 0) for r in res))
        sh_x = int(sum(r.get("shopBuys", {}).get("sell", 0) for r in res))
        tag = "CRIT-WARM" if is_critic_warmup else "PPO      "
        diag_extra = f" ev={critic_ev_mc_f:.2f}/{critic_ev_mc_s:.2f}/{shop_ev:.2f}(td={critic_ev_td:.2f})"
        if args.flip_then_project:
            diag_extra += f" dkl={disc_kl_val:.4f}"
        if args.morris_snr:
            diag_extra += f" snr={mean_snr:.2f}"
        if pfsp_pool is not None and league_pool_paths:
            diag_extra += f" pfspMinWR={pfsp_pool.hardest_wr(league_pool_paths):.2f}"
        if use_offpol_space:
            diag_extra += f" cRet={retrace_mean_c:.2f}"
        if mrq_stats:
            diag_extra += mrq_stats
        gpu_s = time.time() - t_gpu0
        sell_s = f" X:{sh_x}" if sh_x > 0 else ""
        print(
            f"[Phase 1] {tag} upd {upd:03d}/{total_updates} ({time.time()-t0:6.1f}s, roll {roll_s:.1f}s load {load_s:.2f}s gpu {gpu_s:.1f}s) | "
            f"fl={N:,} dk={dk_obs_t.shape[0]} sh={sh_cands_t.shape[0]}[H:{sh_h} O:{sh_o} S:{sh_s}{sell_s}] | "
            f"UNI(sc={uni_sc:.0f} w={uni_w/1000:.1f}k T={uni_t:.2f} fire={fire_pct:.0f}% pD={port_d}/A:{port_a}/W:{port_w}) vs C5(sc={ch_sc:.0f}) | "
            f"vf={vf_loss_sum/max(1,n_mb):.3f} kl={avg_kl:.4f} flip={flip_pct:.3f}%{diag_extra}",
            flush=True,
        )

        # Quality-gated rolling historical self-play league snapshot (never admit collapsed snapshots!)
        if args.league_save_every > 0 and upd % args.league_save_every == 0 and fire_pct >= 3.0 and uni_w >= 20_000.0:
            snap_p = league_dir / f"snap_u{upd:04d}.json"
            model.export_w1a1_json(snap_p, {"update": upd, "league_snap": True})
            league_pool_paths.append(str(snap_p))
            if pfsp_pool is not None:
                pfsp_pool.register(str(snap_p), score=uni_sc, worth=uni_w)
            if len(league_pool_paths) > args.league_max_pool:
                # Keep oldest 4 anchors + most recent (max_pool - 4) snapshots!
                keep = set(league_pool_paths[:4] + league_pool_paths[-(args.league_max_pool - 4):])
                for old_p in list(league_pool_paths):
                    if old_p not in keep:
                        try:
                            Path(old_p).unlink(missing_ok=True)
                        except OSError:
                            pass
                league_pool_paths = [p for p in league_pool_paths if p in keep]
                if pfsp_pool is not None:
                    pfsp_pool.prune_to(league_pool_paths)

        # Save last checkpoint every update
        ckpt_meta = {
            "res_h": model.res_h,
            "depth": model.depth,
            "gru_h": model.gru_h,
            "rnn_type": model.rnn_type,
            "dock_h": model.dock_h,
            "shop_h": model.shop_h,
            "signed_enc": model.signed_enc,
            "v12": model.v12,
            "v13": model.v13,
            "post_center_norm": model.post_center_norm,
            "trunk_softcap": model.trunk_softcap,
            "attn_res": model.attn_res,
            "dual_router": model.dual_router,
            "router_tau": model.router_tau,
            "target_pointer": model.target_pointer,
        }
        torch.save(
            {"model": model.state_dict(), "update": upd, "best_score": best_score, **ckpt_meta},
            out_dir / "last_unified.pt",
        )

        # Deterministic 4-way full-game tournament evaluation every `eval_every` updates
        if upd % args.eval_every == 0 or upd == total_updates:
            model.export_w1a1_json(live_weights_path, {"update": upd})
            rot_off = (upd * 137) if args.eval_rotate_half else 0
            ev = evaluate_unified_tournament(
                pool,
                live_weights_path,
                n_matches=args.eval_matches,
                duration_sec=args.eval_sec,
                opp_mode=args.eval_opp_mode,
                start_phase="early",
                rotate_half_offset=rot_off,
            )
            ev_mid = None
            if args.eval_midgame_matches > 0:
                ev_mid = evaluate_unified_tournament(
                    pool,
                    live_weights_path,
                    n_matches=args.eval_midgame_matches,
                    duration_sec=args.eval_midgame_sec,
                    seed_base=17000,
                    opp_mode=args.eval_opp_mode,
                    start_phase="midgame",
                    rotate_half_offset=rot_off,
                )
            ev_endg = None
            if args.eval_endgame_matches > 0:
                ev_endg = evaluate_unified_tournament(
                    pool,
                    live_weights_path,
                    n_matches=args.eval_endgame_matches,
                    duration_sec=args.eval_endgame_sec,
                    seed_base=27000,
                    opp_mode=args.eval_opp_mode,
                    start_phase="endgame",
                    rotate_half_offset=rot_off,
                )
            ev_undg = None
            if args.eval_underdog_matches > 0:
                ev_undg = evaluate_unified_tournament(
                    pool,
                    live_weights_path,
                    n_matches=args.eval_underdog_matches,
                    duration_sec=args.eval_underdog_sec,
                    seed_base=37000,
                    opp_mode=args.eval_opp_mode,
                    start_phase="underdog",
                    rotate_half_offset=rot_off,
                )
            u_sc = ev["unified"]["avgScore"]
            u_w = ev["unified"]["avgWorth"]
            metric = (
                u_sc
                + u_w / 200.0
                + 40.0 * min(8.0, float(ev["unified"].get("kd", 0.0)))
                - 30.0 * float(ev.get("portDeaths", 0))
                - 2.0 * float(ev.get("portAggros", 0))
            )
            if ev_mid is not None:
                m_u = ev_mid["unified"]
                m_scale = 4.0 / max(1, args.eval_midgame_matches)
                metric += (
                    0.30 * float(m_u["avgScore"])
                    + float(m_u["avgWorth"]) / 2000.0
                    + 180.0 * min(4.0, float(m_u["kd"]))
                    + 280.0 * (float(m_u["wins"]) / max(1, args.eval_midgame_matches))
                    - 35.0 * float(ev_mid.get("portDeaths", 0)) * m_scale
                    - 2.0 * float(ev_mid.get("portAggros", 0)) * m_scale
                )
            if ev_endg is not None:
                e_u = ev_endg["unified"]
                e_scale = 4.0 / max(1, args.eval_endgame_matches)
                metric += (
                    0.20 * float(e_u["avgScore"])
                    + float(e_u["avgWorth"]) / 15000.0
                    + 160.0 * min(4.0, float(e_u["kd"]))
                    + 260.0 * (float(e_u["wins"]) / max(1, args.eval_endgame_matches))
                    + 6.0 * min(40.0, float(ev_endg.get("wpnOutfitCount", 0)) * e_scale)
                    - 35.0 * float(ev_endg.get("portDeaths", 0)) * e_scale
                    - 2.0 * float(ev_endg.get("portAggros", 0)) * e_scale
                )
            if ev_undg is not None:
                un_u = ev_undg["unified"]
                un_scale = 4.0 / max(1, args.eval_underdog_matches)
                metric += (
                    0.45 * float(un_u["avgScore"])
                    + float(un_u["avgWorth"]) / 3000.0
                    + 260.0 * (float(un_u["wins"]) / max(1, args.eval_underdog_matches))
                    - 35.0 * float(ev_undg.get("portDeaths", 0)) * un_scale
                    - 2.0 * float(ev_undg.get("portAggros", 0)) * un_scale
                )
            # Save lightweight per-eval .pt (keep latest 12) so breakout checkpoints are never lost
            eval_pt = out_dir / f"eval_u{upd:04d}.pt"
            torch.save(
                {"model": model.state_dict(), "update": upd, "best_score": metric, "eval": ev, **({"eval_mid": ev_mid} if ev_mid else {}), **({"eval_endg": ev_endg} if ev_endg else {}), **ckpt_meta},
                eval_pt,
            )
            old_eval_pts = sorted(out_dir.glob("eval_u*.pt"))
            for old_ep in old_eval_pts[:-12]:
                old_ep.unlink(missing_ok=True)
            marker = ""
            if metric > best_score:
                best_score = metric
                sz = model.export_w1a1_json(best_weights_path, {"update": upd, "eval": ev, **({"eval_mid": ev_mid} if ev_mid else {}), **({"eval_endg": ev_endg} if ev_endg else {})})
                torch.save(
                    {"model": model.state_dict(), "update": upd, "best_score": best_score, "eval": ev, **({"eval_mid": ev_mid} if ev_mid else {}), **({"eval_endg": ev_endg} if ev_endg else {}), **ckpt_meta},
                    out_dir / "best_unified.pt",
                )
                marker = f"  *** NEW BEST ({sz:,} B) ***"
            print(f"  [EVAL upd {upd:03d}] {format_eval_summary(ev)}{marker}", flush=True)
            if ev_mid is not None:
                print(f"  [MIDG upd {upd:03d}] {format_eval_summary(ev_mid)}", flush=True)
            if ev_endg is not None:
                print(f"  [ENDG upd {upd:03d}] {format_eval_summary(ev_endg)}", flush=True)
            if ev_undg is not None:
                print(f"  [UNDG upd {upd:03d}] {format_eval_summary(ev_undg)}", flush=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out-dir", type=str, default=str(REPO_ROOT / "tools/rl_dogfight/runs/unified_ffa_v1"))
    ap.add_argument("--res-h", type=int, default=256)
    ap.add_argument("--depth", type=int, default=2)
    ap.add_argument("--gru-h", type=int, default=32)
    ap.add_argument("--rnn-type", type=str, default="none", choices=("gru", "none"))
    ap.add_argument("--dock-h", type=int, default=24)
    ap.add_argument("--shop-h", type=int, default=24)
    ap.add_argument("--signed-enc", action="store_true")
    ap.add_argument("--v12", action="store_true")
    ap.add_argument("--v13", action="store_true")
    ap.add_argument("--post-center-norm", action="store_true", help="Post-centered RMSNorm after SiLU (cures negative-sink & bitH collapse)")
    ap.add_argument("--trunk-softcap", type=float, default=0.0, help="Algebraic softcap y/(1+|y|/c) before CenteredRMSNorm (cures 1-bit sign-alignment sinks)")
    ap.add_argument("--attn-res", action="store_true", help="Full depth-wise Attention Residuals across all W1A1 blocks")
    ap.add_argument("--attn-res-q-max", type=float, default=0.0, help="Max L2 norm per AttnRes site query vector q_s (prevents 0.999 collapse)")
    ap.add_argument("--attn-res-ent", type=float, default=0.0, help="Entropy bonus on normalized AttnRes site routing entropy H(alpha)/log(K)")
    ap.add_argument("--dual-router", action="store_true", help="20 Hz continuous Nav + Combat/Util Dual-Router Soft-MoE")
    ap.add_argument("--router-tau-start", type=float, default=0.25)
    ap.add_argument("--router-tau-end", type=float, default=1.0)
    ap.add_argument("--router-tau-warmup", type=int, default=12)
    ap.add_argument("--target-pointer", action="store_true", help="Explicit RL 5-slot TargetPointerHead + currentTargetUuid ballistic lead")
    ap.add_argument("--hl-gauss", action="store_true")
    ap.add_argument("--dtvb-smdp", action="store_true")
    ap.add_argument("--aspo-cispo", action="store_true")
    ap.add_argument("--flip-then-project", action="store_true")
    ap.add_argument("--bl-sign", action="store_true")
    ap.add_argument("--morris-snr", action="store_true")
    ap.add_argument("--stratified-r2d2", action="store_true")
    ap.add_argument("--burn-in", type=int, default=0)
    ap.add_argument("--ppg-aux-every", type=int, default=0)
    ap.add_argument("--pfsp", action="store_true")
    ap.add_argument("--enc-lr-mult", type=float, default=1.0)
    ap.add_argument("--reset-shopper-head", action="store_true")
    ap.add_argument("--midgame-workers", type=int, default=0)
    ap.add_argument("--midgame-sec", type=int, default=240)
    ap.add_argument("--endgame-workers", type=int, default=0)
    ap.add_argument("--endgame-sec", type=int, default=480)
    ap.add_argument("--skirmish-workers", type=int, default=0)
    ap.add_argument("--skirmish-sec", type=int, default=210)
    ap.add_argument("--underdog-workers", type=int, default=0)
    ap.add_argument("--underdog-sec", type=int, default=360)
    ap.add_argument("--eval-midgame-matches", type=int, default=0)
    ap.add_argument("--eval-midgame-sec", type=int, default=180)
    ap.add_argument("--eval-endgame-matches", type=int, default=0)
    ap.add_argument("--eval-endgame-sec", type=int, default=240)
    ap.add_argument("--eval-underdog-matches", type=int, default=0)
    ap.add_argument("--eval-underdog-sec", type=int, default=300)
    ap.add_argument("--tau-flight", type=float, default=25.0)
    ap.add_argument("--tau-shop", type=float, default=35.0)
    ap.add_argument("--workers", type=int, default=6)
    ap.add_argument("--resume-pt", type=str, default="")
    ap.add_argument("--skip-phase0", action="store_true")
    ap.add_argument("--phase0-matches", type=int, default=16)
    ap.add_argument("--phase0-sec", type=int, default=240)
    ap.add_argument("--phase0-epochs", type=int, default=20)
    ap.add_argument("--phase0-seq-len", type=int, default=32)
    ap.add_argument("--phase0-batch-seqs", type=int, default=64)
    ap.add_argument("--phase0-lr", type=float, default=2.5e-3)
    ap.add_argument("--phase0-sr", type=float, default=64.0)
    ap.add_argument("--phase0-teacher", type=str, default="champion")
    ap.add_argument("--phase0-teacher-weights", type=str, default="")

    ap.add_argument("--ppo-updates", type=int, default=80)
    ap.add_argument("--critic-warmup", type=int, default=8)
    ap.add_argument("--matches-per-update", type=int, default=6)
    ap.add_argument("--unified-per-match", type=int, default=8)
    ap.add_argument("--rollout-sec", type=int, default=180)
    ap.add_argument("--ppo-epochs", type=int, default=2)
    ap.add_argument("--ppo-seq-len", type=int, default=16)
    ap.add_argument("--curriculum-updates", type=int, default=30)
    ap.add_argument("--target-kl", type=float, default=0.04)
    ap.add_argument("--minibatch-size", type=int, default=1024)
    ap.add_argument("--max-fl-samples", type=int, default=24576)
    ap.add_argument("--ppo-lr", type=float, default=1.5e-4)
    ap.add_argument("--shop-lr", type=float, default=8.0e-4)
    ap.add_argument("--critic-lr", type=float, default=1.2e-3)
    ap.add_argument("--ppo-sr", type=float, default=18.0)
    ap.add_argument("--turn-std-start", type=float, default=0.35)
    ap.add_argument("--turn-std-end", type=float, default=0.14)
    ap.add_argument("--bern-temp-start", type=float, default=1.05)
    ap.add_argument("--bern-temp-end", type=float, default=0.55)
    ap.add_argument("--ent-start", type=float, default=0.006)
    ap.add_argument("--ent-end", type=float, default=0.0015)
    ap.add_argument("--fire-ent-mult", type=float, default=1.0, help="Scale fire_pri/fire_sec Bernoulli entropy (e.g. 0.25) to prevent blind-spray drift")
    ap.add_argument("--sentry-mask-fire-ent", action="store_true", help="Zero fire_pri/fire_sec entropy bonus inside 220u sentry perimeters (obs[60]>0.5)")
    ap.add_argument("--eval-every", type=int, default=10)
    ap.add_argument("--eval-matches", type=int, default=4)
    ap.add_argument("--eval-sec", type=int, default=240)
    ap.add_argument("--eval-opp-mode", type=str, default="four_way")
    ap.add_argument("--rollout-opp-mode", type=str, default="league")
    ap.add_argument("--league-save-every", type=int, default=10)
    ap.add_argument("--league-max-pool", type=int, default=16)
    ap.add_argument("--min-scale", type=float, default=0.015)
    ap.add_argument("--max-scale", type=float, default=24.0)
    ap.add_argument("--max-scale-med-ratio", type=float, default=0.0)
    ap.add_argument("--device", type=str, default="auto", choices=("auto", "cuda", "mps", "cpu"))
    ap.add_argument("--tau-lam-adv", type=float, default=9.0)
    ap.add_argument("--tau-lam-ret-fast", type=float, default=15.0)
    ap.add_argument("--tau-lam-ret-slow", type=float, default=35.0)
    ap.add_argument("--reset-critics", action="store_true")
    ap.add_argument("--reset-shop-critic", action="store_true")
    ap.add_argument("--scratch-potential-scale", type=float, default=0.0, help="Optional zero-bias Ng et al. potential-based exploration bridge for from-scratch RL (decays linearly to 0)")
    ap.add_argument("--scratch-potential-decay-upd", type=int, default=72, help="Updates over which scratch-potential-scale decays to 0")
    ap.add_argument("--space-critic-buf", type=int, default=2)
    ap.add_argument("--shop-replay-updates", type=int, default=3)
    ap.add_argument("--eval-rotate-half", action="store_true")
    ap.add_argument("--shop-critic-buf", type=int, default=1)
    ap.add_argument("--shop-critic-epochs", type=int, default=0)
    ap.add_argument("--shop-critic-lr-mult", type=float, default=0.4)
    ap.add_argument("--shop-ev-gate", action="store_true")
    ap.add_argument("--v13-col-boost", type=float, default=1.0)
    ap.add_argument("--reset-best", action="store_true")
    # v20 Modern Robotics & Off-Policy RL flags (training-only, ZERO JS export overhead!)
    ap.add_argument("--no-pe3", action="store_true", help="Disable Polar Express (pe3) in Notch actor & use No-PE3 per-row unit-RMS + tanh saturation everywhere")
    ap.add_argument("--offpol-notch-sr", type=float, default=64.0, help="Notch Morris step rate for 1.58-bit/1-bit off-policy critics & world model")
    ap.add_argument("--offpol-flight-awr-coef", type=float, default=0.0, help="Weight of Zero-IS KL-anchored Off-Policy Flight AWR into 1-bit Notch actor")
    ap.add_argument("--offpol-flight-awr-beta", type=float, default=2.0)
    ap.add_argument("--mrq-enc-lr-mult", type=float, default=0.25)
    ap.add_argument("--offpol-space-critic", action="store_true", help="384-d 1-bit Notch SimBaV2 Twin HL-Gauss Space Critic + K-update fp16 Retrace/ReaPER replay")
    ap.add_argument("--offpol-space-width", type=int, default=384)
    ap.add_argument("--offpol-space-updates", type=int, default=8)
    ap.add_argument("--offpol-space-chunks", type=int, default=6144)
    ap.add_argument("--offpol-space-epochs", type=int, default=4)
    ap.add_argument("--offpol-shop-iql", action="store_true", help="24-update Shop/Dock Expectile-IQL Twin Q-Critic + Zero-IS KL-Anchored AWR")
    ap.add_argument("--offpol-shop-updates", type=int, default=24)
    ap.add_argument("--shop-iql-tau", type=float, default=0.70)
    ap.add_argument("--shop-awr-coef", type=float, default=0.40)
    ap.add_argument("--shop-awr-beta", type=float, default=1.0)
    ap.add_argument("--shop-awr-kl", type=float, default=0.50)
    ap.add_argument("--shop-logit-l2", type=float, default=1.0e-3, help="L2 logit regularization on Shopper head (prevents +100 logit saturation / Save starvation)")
    ap.add_argument("--shop-rescale-on-resume", type=float, default=1.0, help="Multiply resumed sh2 weights/bias by this factor (e.g. 0.10) to un-saturate exploded logits while preserving rank")
    ap.add_argument("--mrq-world-model", action="store_true", help="MR.Q/REPPO multi-horizon self-predictive world model + hazard predictor on FP encoders")
    ap.add_argument("--mrq-steps", type=int, default=24)
    ap.add_argument("--mrq-lr", type=float, default=2.5e-4)
    ap.add_argument("--mrq-dyn-coef", type=float, default=0.50)
    ap.add_argument("--mrq-rew-coef", type=float, default=0.35)
    ap.add_argument("--mrq-haz-coef", type=float, default=0.35)
    ap.add_argument("--mrq-ema-tau", type=float, default=0.02)
    ap.add_argument("--compile", action="store_true", help="Compile hot CUDA forward/backward paths with torch.compile (Inductor + custom Triton Notch ops)")
    ap.add_argument("--compile-mode", type=str, default="default", choices=("default", "reduce-overhead", "max-autotune-no-cudagraphs"))
    args = ap.parse_args()

    torch.set_num_threads(1)
    torch.manual_seed(42)
    np.random.seed(42)
    if args.device == "cuda" or (args.device == "auto" and torch.cuda.is_available()):
        train_device = torch.device("cuda")
        torch.backends.cuda.matmul.allow_tf32 = True
        torch.backends.cudnn.allow_tf32 = True
        torch.set_float32_matmul_precision("high")
    elif args.device == "mps" or (args.device == "auto" and torch.backends.mps.is_available()):
        train_device = torch.device("mps")
    else:
        train_device = torch.device("cpu")
    print(f"[Device] Training on {train_device} (fp32, cpu_threads=1)", flush=True)

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    model = UnifiedFfaPureBitNet(
        res_h=args.res_h,
        morris_alpha=0.0,
        depth=args.depth,
        gru_h=args.gru_h,
        rnn_type=args.rnn_type,
        dock_h=args.dock_h,
        shop_h=args.shop_h,
        signed_enc=args.signed_enc,
        v12=args.v12,
        v13=args.v13,
        hl_gauss=args.hl_gauss,
        dtvb_smdp=args.dtvb_smdp,
        bl_sign=args.bl_sign,
        morris_snr=args.morris_snr,
        ppg_aux=(args.ppg_aux_every > 0),
        post_center_norm=args.post_center_norm,
        trunk_softcap=args.trunk_softcap,
        attn_res=args.attn_res,
        dual_router=args.dual_router,
        router_tau=args.router_tau_start if args.dual_router else 1.0,
        target_pointer=args.target_pointer,
        use_pe3=(not args.no_pe3),
    )
    start_update = 0
    best_score = -1e9
    for layer in model.morris_layers():
        layer.track_snr = bool(args.morris_snr)
    if args.resume_pt:
        ckpt = torch.load(args.resume_pt, map_location="cpu", weights_only=False)
        src_sd = ckpt["model"]
        dst_sd = model.state_dict()
        filtered_sd = {}
        skipped_critic = []
        for k, v in src_sd.items():
            if k in dst_sd and dst_sd[k].shape == v.shape:
                filtered_sd[k] = v
            else:
                skipped_critic.append(k)
        model.load_state_dict(filtered_sd, strict=False)
        start_update = 0 if args.reset_best else int(ckpt.get("update", 0))
        best_score = -1e9 if args.reset_best else float(ckpt.get("best_score", -1e9))
        sk_msg = f", fresh critics={skipped_critic}" if skipped_critic else ""
        print(f"[Resume] Loaded {args.resume_pt} (update={start_update}, best={best_score:.1f}{sk_msg})", flush=True)

    if args.reset_critics:
        model.reset_all_critics()
        print("[CriticsReset] Re-initialized all space/dock/shop critics cleanly", flush=True)
    elif args.reset_shop_critic:
        model.reset_shop_critic()
        print("[ShopCriticReset] Re-initialized shop critic (vsh_in/vsh_out) cleanly for updated economy rewards!", flush=True)

    if args.reset_shopper_head:
        with torch.no_grad():
            nn.init.kaiming_uniform_(model.sh1.weight, a=math.sqrt(5))
            nn.init.zeros_(model.sh1.bias)
            nn.init.normal_(model.sh2.weight, mean=0.0, std=0.05)
            nn.init.zeros_(model.sh2.bias)
        print("[ShopperReset] Re-initialized sh1/sh2 cleanly for real-retail Sol hub economy", flush=True)
    elif args.shop_rescale_on_resume != 1.0:
        with torch.no_grad():
            model.sh2.weight.mul_(float(args.shop_rescale_on_resume))
            model.sh2.bias.mul_(float(args.shop_rescale_on_resume))
        print(f"[ShopperRescale] Rescaled sh2 logits by {args.shop_rescale_on_resume}x to restore calibrated softmax exploration", flush=True)

    pool = UnifiedWorkerPool(args.workers)
    try:
        if not args.skip_phase0 and not args.resume_pt:
            run_phase0_distill(
                model=model,
                pool=pool,
                out_dir=out_dir,
                n_matches=args.phase0_matches,
                duration_sec=args.phase0_sec,
                epochs=args.phase0_epochs,
                seq_len=args.phase0_seq_len,
                batch_seqs=args.phase0_batch_seqs,
                lr_float=args.phase0_lr,
                sr_morris=args.phase0_sr,
                teacher_mode=args.phase0_teacher,
                teacher_weights=args.phase0_teacher_weights,
                min_scale=args.min_scale,
            )
            ckpt_meta = {
                "res_h": model.res_h,
                "depth": model.depth,
                "gru_h": model.gru_h,
                "dock_h": model.dock_h,
                "shop_h": model.shop_h,
                "signed_enc": model.signed_enc,
            }
            p0_w = out_dir / "phase0_unified_weights.json"
            sz = model.export_w1a1_json(p0_w, {"phase": 0})
            torch.save(
                {"model": model.state_dict(), "update": 0, "best_score": -1e9, **ckpt_meta},
                out_dir / "phase0_unified.pt",
            )
            ev0 = evaluate_unified_tournament(
                pool, p0_w, n_matches=args.eval_matches, duration_sec=args.eval_sec, opp_mode=args.eval_opp_mode
            )
            print(f"[Phase 0 EVAL ({sz:,} B)] {format_eval_summary(ev0)}", flush=True)
            best_score = ev0["unified"]["avgScore"] + ev0["unified"]["avgWorth"] / 200.0
            model.export_w1a1_json(out_dir / "unified_ffa_weights.json", {"phase": 0, "eval": ev0})
            torch.save(
                {"model": model.state_dict(), "update": 0, "best_score": best_score, "eval": ev0, **ckpt_meta},
                out_dir / "best_unified.pt",
            )

        if args.ppo_updates > 0:
            run_phase1_ppo(model, pool, out_dir, args, start_update=start_update, best_score=best_score, device=train_device)
    finally:
        pool.close()


if __name__ == "__main__":
    main()
