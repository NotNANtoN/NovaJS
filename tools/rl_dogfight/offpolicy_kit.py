"""
100% 1-Bit Notch (Zero-STE, Zero-Float-2D-Weights, No Polar Express)
Modern Robotics & Off-Policy RL Kit for NovaJS Unified Pure-BitNet (`v20+`).

STRICT ZERO-FLOAT-2D INVARIANT:
Every single 2D matrix in `SimBaV2TwinSpaceCritic`, `ShopDockIQLCritic`, and
`MRQWorldModel` is a 1-bit `PureBitLinear` (`w_int in {-1, +1}`, `int16` Morris
conviction counters, `int8` stochastic-rounding momentum, `use_pe3=False` with
per-row unit-RMS + `3*tanh(s/3)` outlier saturation, 1D `scale`/`bias` only).
ZERO `nn.Linear` 2D floating-point weights exist anywhere in this module, and
every module is strictly training-only (ZERO exported runtime bytes, actor stays
~333 KB W1A1 Pure-BitNet at ~80 us/eval in JS/WASM SIMD).

Modules:
  1. SimBaV2TwinSpaceCritic (1-Bit Notch SimBaV2 + FastTD3 + CrossQ Scale-Cap):
     384-wide 2-block hyperspherical residual Twin HL-Gauss distributional
     critics taking [z_fresh, obs_core, phase_oh] with Integer-FSM Polyak EMA.
  2. OffPolicyTrajectoryReplay (Pinned-CPU fp16 Ring Buffer + Group-Tempered
     Continuous-Time Retrace(lambda) + ICLR 2026 ReaPER/LAP + RLPD 50/50):
     Stores episode-contiguous L=32 windows over K=8 updates (~1.6M 20 Hz steps),
     recomputes fresh non-stale features & Retrace(lambda) targets on every
     update, and also supplies fresh Retrace advantages for Zero-IS KL-anchored
     Off-Policy Flight AWR directly into the 1-bit Notch actor trunk!
  3. ShopDockIQLCritic & ShopDockIQLReplay (1-Bit Notch Expectile-IQL Twin
     Candidate HL-Gauss Q-Critic + Zero-IS KL-Anchored AWR):
     Fixes No-RNN pre-dock blindness via obs_core[:76], retains K=24 updates
     (~30k shop / ~10k dock decisions), learns in-support Twin Q + Expectile
     V^tau (tau=0.70) without OOD overestimation across 64 candidates.
  4. MRQWorldModel (1-Bit Notch ICLR 2025 MR.Q + ICLR 2026 REPPO Self-Predictive
     Latent World Model + 3 Imminent-Hazard Heads):
     Multi-horizon latent dynamics (k in {1, 4, 10} = 0.05s/0.20s/0.50s), symlog
     window reward, and 3 hazard heads (death/combat-gain/sentry) on 50/50 RLPD
     replay, with `detach_encoder` warmup support so encoders stay undisturbed
     while the 1-bit Notch predictor heads warm up!
"""

from __future__ import annotations

import math
from typing import Optional

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F

try:
    from pure_bitnet_morris import PureBitLinear
    from rl_algo_kit import (
        HLGaussCodec,
        encoder_equilibrium_loss,
        exact_flight_kl,
        exact_shop_kl,
        symlog,
    )
except ImportError:
    from tools.rl_dogfight.pure_bitnet_morris import PureBitLinear
    from tools.rl_dogfight.rl_algo_kit import (
        HLGaussCodec,
        encoder_equilibrium_loss,
        exact_flight_kl,
        exact_shop_kl,
        symlog,
    )


# ── Helpers: 1-Bit Notch Factory, Centered RMS-Sphere Norm & Morris Ops ─────

def _rms_sphere_norm(x: torch.Tensor, eps: float = 1e-6) -> torch.Tensor:
    """SimBaV2 RMS-sphere normalization (RMS=1, ||x||_2=sqrt(D))."""
    return x * torch.rsqrt(x.pow(2).mean(dim=-1, keepdim=True) + eps)


def _centered_rms_norm(x: torch.Tensor, eps: float = 1e-5) -> torch.Tensor:
    """Zero-mean unit-RMS norm before 1-bit `sign()` so W1A1 activations stay 50/50 balanced."""
    xm = x - x.mean(dim=-1, keepdim=True)
    return xm * torch.rsqrt(xm.pow(2).mean(dim=-1, keepdim=True) + eps)


def _notch_linear(
    in_features: int,
    out_features: int,
    *,
    mode: str = "ternary",
    binary_act: bool = False,
    bias: bool = True,
    init_conf_scale: float = 0.03,
    scale_mult: float = 1.0,
) -> PureBitLinear:
    """Create a 1.58-bit/1-bit Notch layer (ZERO float 2D weights, ZERO STE, ZERO Polar Express)."""
    layer = PureBitLinear(
        in_features,
        out_features,
        mode=mode,
        binary_act=binary_act,
        fsm_bits=16,
        morris_alpha=0.0,
        deadband_ratio=-0.50,
        multi_step_max=128,
        use_pe3=False,
        bias=bias,
        init_conf_scale=init_conf_scale,
    )
    if scale_mult != 1.0:
        with torch.no_grad():
            layer.scale.mul_(float(scale_mult))
    return layer


def _collect_notch_layers(module: nn.Module) -> list[PureBitLinear]:
    return [m for m in module.modules() if isinstance(m, PureBitLinear)]


@torch.no_grad()
def commit_module_notch(
    module: nn.Module,
    *,
    step_rate: float = 64.0,
    ema_beta: float = 0.92,
    mom_beta: float = 0.75,
    min_scale: float = 0.002,
    max_scale: float = 4.0,
    max_median_ratio: float = 5.0,
    known_grad_n: Optional[int] = None,
    layers_override: Optional[list[PureBitLinear]] = None,
) -> tuple[int, float]:
    """Commit ONE No-PE3 Notch conviction step across PureBitLinear layers in `module` (zero per-layer CUDA syncs when `known_grad_n` is given!)."""
    layers = layers_override if layers_override is not None else _collect_notch_layers(module)
    if not layers:
        return 0, 0.0
    dev = layers[0].w_int.device
    flips_acc = torch.zeros((1,), device=dev, dtype=torch.int32) if dev.type == "cuda" else None
    flips = 0
    tot = 0
    for l in layers:
        fl, _ = l.commit_morris_step(
            step_rate=step_rate,
            ema_beta=ema_beta,
            mom_beta=mom_beta,
            noise_th=0.0,
            snr_gate=False,
            flips_out=flips_acc,
            known_grad_n=known_grad_n,
        )
        l.clamp_scale(min_scale=min_scale, max_scale=max_scale, max_median_ratio=max_median_ratio)
        flips += int(fl)
        tot += int(l.w_int.numel())
    if flips_acc is not None:
        flips += int(flips_acc.item())
    return flips, flips / float(max(1, tot))


@torch.no_grad()
def ema_update_notch_module(ema_mod: nn.Module, live_mod: nn.Module, tau: float = 0.12) -> None:
    """Zero-float-2D Polyak EMA across a 1-bit Notch module (Integer-FSM EMA + 1D params)."""
    for m_e, m_l in zip(ema_mod.modules(), live_mod.modules()):
        if isinstance(m_e, PureBitLinear) and isinstance(m_l, PureBitLinear):
            m_e.ema_update_from(m_l, tau=tau)
    # Also Polyak-average remaining 1D float parameters (LayerNorm weights/biases, SimBaV2 alpha/scale)
    p_e_map = dict(ema_mod.named_parameters())
    p_l_map = dict(live_mod.named_parameters())
    for name, pe in p_e_map.items():
        if name.endswith(".scale") or name.endswith(".bias"):
            # Skip PureBitLinear scale/bias already updated by ema_update_from
            parent_name = name.rsplit(".", 1)[0] if "." in name else ""
            parent_mod = ema_mod.get_submodule(parent_name) if parent_name else ema_mod
            if isinstance(parent_mod, PureBitLinear):
                continue
        pe.mul_(1.0 - tau).add_(p_l_map[name].to(pe.device), alpha=tau)


# ── 1. 1-Bit Notch SimBaV2 Hyperspherical Residual Block + Twin Space Critic ─

class SimBaV2Block(nn.Module):
    """100% 1.58-Bit Ternary Notch SimBaV2 hyperspherical residual block (ZERO float 2D weights, No-PE3)."""

    def __init__(self, dim: int, hidden_mult: int = 2, alpha_init: float = 0.25, init_conf_scale: float = 0.03) -> None:
        super().__init__()
        h = dim * hidden_mult
        self.fc1 = _notch_linear(dim, h, mode="ternary", binary_act=False, bias=False, init_conf_scale=init_conf_scale)
        self.fc2 = _notch_linear(h, dim, mode="ternary", binary_act=False, bias=False, init_conf_scale=init_conf_scale)
        self.scale = nn.Parameter(torch.ones(h))
        self.alpha = nn.Parameter(torch.full((dim,), float(alpha_init)))

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        h = F.silu(self.fc1(x) * self.scale)
        y = _rms_sphere_norm(self.fc2(h))
        a = torch.sigmoid(self.alpha).clamp(0.05, 0.95)
        return _rms_sphere_norm((1.0 - a) * x + a * y)


class _SingleSimBaSpaceHead(nn.Module):
    def __init__(
        self,
        in_dim: int,
        width: int,
        num_bins: int,
        n_horizons: int = 2,
        init_conf_scale: float = 0.03,
    ) -> None:
        super().__init__()
        self.in_norm = nn.LayerNorm(in_dim)
        self.enc = _notch_linear(in_dim, width, binary_act=False, bias=True, init_conf_scale=init_conf_scale)
        self.b1 = SimBaV2Block(width, hidden_mult=2, init_conf_scale=init_conf_scale)
        self.b2 = SimBaV2Block(width, hidden_mult=2, init_conf_scale=init_conf_scale)
        self.out = _notch_linear(
            width,
            num_bins * n_horizons,
            binary_act=False,
            bias=True,
            init_conf_scale=init_conf_scale,
            scale_mult=0.10,
        )

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        h = _rms_sphere_norm(F.silu(self.enc(self.in_norm(x))))
        h = self.b1(h)
        h = self.b2(h)
        return self.out(h)


class SimBaV2TwinSpaceCritic(nn.Module):
    """
    100% 1-Bit Notch 384-wide Twin SimBaV2 HL-Gauss Space Critic taking
    [z_fresh(288), obs_core(core_dim), phase_oh(4)]. ZERO float 2D weights!
    """

    def __init__(
        self,
        z_dim: int,
        core_dim: int,
        num_bins: int = 51,
        width: int = 384,
        use_phase: bool = True,
        hl_codec: Optional[HLGaussCodec] = None,
        init_conf_scale: float = 0.03,
    ) -> None:
        super().__init__()
        self.z_dim = int(z_dim)
        self.core_dim = int(core_dim)
        self.num_bins = int(num_bins)
        self.use_phase = bool(use_phase)
        self.hl_codec = hl_codec or HLGaussCodec(num_bins=num_bins)
        in_dim = self.z_dim + self.core_dim + (4 if self.use_phase else 0)
        self.v1 = _SingleSimBaSpaceHead(in_dim, width, num_bins, n_horizons=2, init_conf_scale=init_conf_scale)
        self.v2 = _SingleSimBaSpaceHead(in_dim, width, num_bins, n_horizons=2, init_conf_scale=init_conf_scale)

    def _pack(self, z: torch.Tensor, obs_core: torch.Tensor, phase_oh: Optional[torch.Tensor]) -> torch.Tensor:
        parts = [z.detach(), obs_core]
        if self.use_phase:
            parts.append(phase_oh if phase_oh is not None else z.new_zeros((z.shape[0], 4)))
        return torch.cat(parts, dim=-1)

    @torch.no_grad()
    def predict_dual(
        self,
        z: torch.Tensor,
        obs_core: torch.Tensor,
        phase_oh: Optional[torch.Tensor] = None,
        conservative: bool = False,
    ) -> tuple[torch.Tensor, torch.Tensor]:
        x = self._pack(z, obs_core, phase_oh)
        r1 = self.v1(x)
        r2 = self.v2(x)
        K = self.num_bins
        vf1 = self.hl_codec.expected_value(r1[:, :K])
        vf2 = self.hl_codec.expected_value(r2[:, :K])
        vs1 = self.hl_codec.expected_value(r1[:, K : 2 * K])
        vs2 = self.hl_codec.expected_value(r2[:, K : 2 * K])
        if conservative:
            return torch.minimum(vf1, vf2), torch.minimum(vs1, vs2)
        return 0.5 * (vf1 + vf2), 0.5 * (vs1 + vs2)

    def loss(
        self,
        z: torch.Tensor,
        obs_core: torch.Tensor,
        ret_fast: torch.Tensor,
        ret_slow: torch.Tensor,
        phase_oh: Optional[torch.Tensor] = None,
        weights: Optional[torch.Tensor] = None,
    ) -> torch.Tensor:
        x = self._pack(z, obs_core, phase_oh)
        r1 = self.v1(x)
        r2 = self.v2(x)
        K = self.num_bins
        if weights is None:
            l1 = self.hl_codec.loss(r1[:, :K], ret_fast) + 0.5 * self.hl_codec.loss(r1[:, K : 2 * K], ret_slow)
            l2 = self.hl_codec.loss(r2[:, :K], ret_fast) + 0.5 * self.hl_codec.loss(r2[:, K : 2 * K], ret_slow)
            return 0.5 * (l1 + l2)
        w = weights.reshape(-1)
        pf = self.hl_codec.to_probs(ret_fast.reshape(-1))
        ps = self.hl_codec.to_probs(ret_slow.reshape(-1))
        ce1f = -(pf * F.log_softmax(r1[:, :K], dim=-1)).sum(dim=-1)
        ce2f = -(pf * F.log_softmax(r2[:, :K], dim=-1)).sum(dim=-1)
        ce1s = -(ps * F.log_softmax(r1[:, K : 2 * K], dim=-1)).sum(dim=-1)
        ce2s = -(ps * F.log_softmax(r2[:, K : 2 * K], dim=-1)).sum(dim=-1)
        return (w * (0.5 * (ce1f + ce2f) + 0.25 * (ce1s + ce2s))).mean()

    def morris_layers(self) -> list[PureBitLinear]:
        return _collect_notch_layers(self)

    @torch.no_grad()
    def commit_morris(self, step_rate: float = 56.0, ema_beta: float = 0.95, mom_beta: float = 0.80, known_grad_n: Optional[int] = None) -> tuple[int, float]:
        return commit_module_notch(self, step_rate=step_rate, ema_beta=ema_beta, mom_beta=mom_beta, known_grad_n=known_grad_n)

    @torch.no_grad()
    def project_weights(self) -> None:
        for l in self.morris_layers():
            l.clamp_scale(min_scale=0.002, max_scale=4.0, max_median_ratio=5.0)

    @torch.no_grad()
    def ema_update_from(self, live: "SimBaV2TwinSpaceCritic", tau: float = 0.12) -> None:
        ema_update_notch_module(self, live, tau=tau)


# ── 2. Episode-Contiguous fp16 Trajectory Ring Buffer + Retrace(lambda) ─────

class OffPolicyTrajectoryReplay:
    """
    Episode-contiguous L=32 chunk ring buffer over the last K updates (~1.5M-2.2M
    real 20 Hz steps in CPU fp16). Supports:
      - ReaPER/LAP rare-event prioritization (kills, deaths, underdog)
      - 50/50 RLPD fresh + historical mixing
      - Fresh GPU re-evaluation of z_t, V_ema(s_t), and Group-Tempered
        Continuous-Time Retrace(lambda) targets (defeating 7-dim IS collapse!).
    """

    def __init__(
        self,
        max_updates: int = 8,
        seq_len: int = 32,
        chunks_per_update: int = 6144,
        prio_alpha: float = 0.5,
    ) -> None:
        self.max_updates = int(max_updates)
        self.seq_len = int(seq_len)
        self.chunks_per_update = int(chunks_per_update)
        self.prio_alpha = float(prio_alpha)
        self.entries: list[dict[str, torch.Tensor | float]] = []

    def add_rollout(
        self,
        obs_t: torch.Tensor,
        act_t: torch.Tensor,
        raw_old_t: torch.Tensor,
        rew_np: np.ndarray,
        dt_np: np.ndarray,
        done_np: np.ndarray,
        is_new_np: np.ndarray,
        phase_np: np.ndarray,
        td_err_abs_np: np.ndarray,
        turn_std: float,
        bern_temp: float,
        ret_fast_np: Optional[np.ndarray] = None,
        ret_slow_np: Optional[np.ndarray] = None,
    ) -> int:
        """Extracts episode-contiguous L=32 chunks with balanced ReaPER/LAP priority."""
        N = int(obs_t.shape[0])
        L = self.seq_len
        if N < L + 2:
            return 0
        stride = max(8, L // 2)
        starts = np.arange(0, N - L, stride, dtype=np.int64)
        if starts.size == 0:
            return 0

        n_cand = starts.size
        idx_mat = starts[:, None] + np.arange(L, dtype=np.int64)[None, :]  # [C, L]
        ch_rew = rew_np[idx_mat]
        ch_done = done_np[idx_mat]
        ch_td = np.abs(td_err_abs_np[idx_mat])
        ch_phase = phase_np[starts]

        # ReaPER reliability * LAP priority + balanced rare-event boost (never starves Early!)
        tot_td = ch_td.sum(axis=1) + 1e-4
        tail_td = ch_td[:, L // 2 :].sum(axis=1)
        reliability = np.clip(1.0 - 0.5 * (tail_td / tot_td), 0.35, 1.0)
        mean_td = ch_td.mean(axis=1)
        has_kill_or_big = (ch_rew.max(axis=1) > 0.40).astype(np.float32)
        has_death = (ch_done.max(axis=1) > 0.5).astype(np.float32)
        is_underdog = (ch_phase == 3).astype(np.float32)
        prio = np.power(np.maximum(mean_td * reliability, 1.0), self.prio_alpha)
        prio = prio + 1.2 * has_kill_or_big + 1.2 * has_death + 0.35 * is_underdog

        k_keep = min(n_cand, self.chunks_per_update)
        if k_keep < n_cand:
            k_top = k_keep // 2
            top_i = np.argpartition(prio, -k_top)[-k_top:]
            mask_rem = np.ones(n_cand, dtype=bool)
            mask_rem[top_i] = False
            rem_pool = np.flatnonzero(mask_rem)
            uni_i = np.random.choice(rem_pool, size=k_keep - k_top, replace=False)
            sel = np.concatenate([top_i, uni_i])
        else:
            sel = np.arange(n_cand, dtype=np.int64)

        sel_idx = idx_mat[sel]  # [K, L]
        flat_idx = torch.from_numpy(sel_idx.reshape(-1))
        end_idx = sel_idx[:, -1]
        entry = {
            "obs": obs_t[flat_idx].reshape(k_keep, L, -1).to(torch.float16).contiguous(),
            "act": act_t[flat_idx].reshape(k_keep, L, -1).to(torch.float16).contiguous(),
            "old_lg": raw_old_t[flat_idx].reshape(k_keep, L, -1).to(torch.float16).contiguous(),
            "rew": torch.from_numpy(rew_np[sel_idx].astype(np.float32)).contiguous(),
            "dt": torch.from_numpy(np.clip(dt_np[sel_idx], 0.01, 5.0).astype(np.float32)).contiguous(),
            "done": torch.from_numpy(done_np[sel_idx].astype(np.float32)).contiguous(),
            "is_new": torch.from_numpy(is_new_np[sel_idx].astype(np.float32)).contiguous(),
            "end_rf": torch.from_numpy(ret_fast_np[end_idx].astype(np.float32)).contiguous() if ret_fast_np is not None else torch.zeros(k_keep, dtype=torch.float32),
            "end_rs": torch.from_numpy(ret_slow_np[end_idx].astype(np.float32)).contiguous() if ret_slow_np is not None else torch.zeros(k_keep, dtype=torch.float32),
            "has_end_ret": 1.0 if (ret_fast_np is not None and ret_slow_np is not None) else 0.0,
            "phase": torch.from_numpy(phase_np[starts[sel]].astype(np.int64)).contiguous(),
            "prio": torch.from_numpy(prio[sel].astype(np.float32)).contiguous(),
            "turn_std": float(turn_std),
            "inv_bt": 1.0 / max(0.2, float(bern_temp)),
        }
        self.entries.append(entry)
        if len(self.entries) > self.max_updates:
            self.entries.pop(0)
        return k_keep

    def sample_rlpd_chunks(
        self,
        total_chunks: int,
        fresh_frac: float = 0.50,
    ) -> list[dict[str, torch.Tensor | float]]:
        """
        RLPD 50/50 sampling: half from the newest update, half prioritized across
        all older updates in the ring buffer.
        """
        if not self.entries:
            return []
        out: list[dict[str, torch.Tensor | float]] = []
        n_ent = len(self.entries)
        if n_ent == 1:
            e = self.entries[0]
            k = min(total_chunks, int(e["obs"].shape[0]))
            p = e["prio"]
            probs = (p / p.sum().clamp_min(1e-8)).numpy()
            idx = torch.from_numpy(np.random.choice(int(e["obs"].shape[0]), size=k, replace=False, p=probs))
            out.append({key: val[idx] if isinstance(val, torch.Tensor) else val for key, val in e.items()})
            return out

        k_fresh = min(int(round(total_chunks * fresh_frac)), int(self.entries[-1]["obs"].shape[0]))
        k_hist = max(0, total_chunks - k_fresh)

        ef = self.entries[-1]
        pf = ef["prio"]
        probs_f = (pf / pf.sum().clamp_min(1e-8)).numpy()
        idx_f = torch.from_numpy(np.random.choice(int(ef["obs"].shape[0]), size=k_fresh, replace=False, p=probs_f))
        out.append({key: val[idx_f] if isinstance(val, torch.Tensor) else val for key, val in ef.items()})

        n_old = n_ent - 1
        per_old = max(1, k_hist // n_old)
        for j in range(n_old):
            eo = self.entries[j]
            ko = min(per_old, int(eo["obs"].shape[0]))
            po = eo["prio"]
            probs_o = (po / po.sum().clamp_min(1e-8)).numpy()
            idx_o = torch.from_numpy(np.random.choice(int(eo["obs"].shape[0]), size=ko, replace=False, p=probs_o))
            out.append({key: val[idx_o] if isinstance(val, torch.Tensor) else val for key, val in eo.items()})
        return out


@torch.no_grad()
def compute_retrace_targets_for_chunks(
    model,
    ema_space_critic: SimBaV2TwinSpaceCritic,
    chunk_batches: list[dict[str, torch.Tensor | float]],
    *,
    device: torch.device,
    cur_turn_std: float,
    cur_inv_bt: float,
    tau_flight: float = 65.0,
    tau_macro: float = 240.0,
    tau_lam_fast: float = 15.0,
    tau_lam_slow: float = 35.0,
    ema_boot_blend: float = 0.75,
    eval_bs_chunks: int = 256,
    return_actor_data: bool = False,
    encode_fn=None,
    ema_pred_fn=None,
    forward_fn=None,
    keep_on_device: bool = False,
):
    """
    Runs ONE fast batched GPU pass to compute 100% FRESH non-stale `z_t` and
    Group-Tempered Continuous-Time Retrace(lambda) targets for `(V_fast, V_slow)`.

    When `return_actor_data=True`, also returns `(obs_seq, act_seq, new_seq,
    anc_lg_seq, adv_seq)` for Zero-IS KL-anchored Off-Policy Flight AWR into the
    1-bit Notch actor trunk!
    """
    core_dim = model.core_dim
    z_list, core_list, ph_list, rf_list, rs_list = [], [], [], [], []
    act_obs_l, act_act_l, act_new_l, act_lg_l, act_adv_l = [], [], [], [], []
    c_ratio_sum = 0.0
    c_ratio_cnt = 0

    for cb in chunk_batches:
        obs_c = cb["obs"]
        act_c = cb["act"]
        old_lg_c = cb["old_lg"]
        rew_c = cb["rew"]
        dt_c = cb["dt"]
        done_c = cb["done"]
        is_new_c = cb["is_new"]
        phase_c = cb["phase"]
        old_turn_std = float(cb["turn_std"])
        old_inv_bt = float(cb["inv_bt"])

        K, L, O = obs_c.shape
        for s in range(0, K, eval_bs_chunks):
            e = min(K, s + eval_bs_chunks)
            B = e - s
            obs_b = obs_c[s:e].to(device, dtype=torch.float32)
            act_b = act_c[s:e].to(device, dtype=torch.float32)
            old_lg_b = old_lg_c[s:e].to(device, dtype=torch.float32)
            rew_b = rew_c[s:e].to(device)
            dt_b = dt_c[s:e].to(device)
            done_b = done_c[s:e].to(device)
            new_b = is_new_c[s:e].to(device)
            ph_oh = F.one_hot(phase_c[s:e].to(device).clamp(0, 3), num_classes=4).float()
            ph_oh_seq = ph_oh.unsqueeze(1).expand(B, L, 4).reshape(B * L, 4)

            obs_flat = obs_b.reshape(B * L, O)
            z_flat = encode_fn(obs_flat) if encode_fn is not None else model.encode_trunk(obs_flat)
            core_flat = obs_flat[:, :core_dim]
            vf_flat, vs_flat = (
                ema_pred_fn(z_flat, core_flat, ph_oh_seq, conservative=False)
                if ema_pred_fn is not None
                else ema_space_critic.predict_dual(z_flat, core_flat, ph_oh_seq, conservative=False)
            )
            vf = vf_flat.reshape(B, L)
            vs = vs_flat.reshape(B, L)

            h0 = torch.zeros((B, model.gru_h), device=device, dtype=torch.float32)
            lg_cur, _, _, _ = (
                forward_fn(obs_b, new_b, h0)
                if forward_fn is not None
                else model.forward_flight_seq(obs_b, new_b, h0)
            )

            a_turn = act_b[..., 0]
            mu_cur = lg_cur[..., 0]
            mu_old = old_lg_b[..., 0]
            lp_turn_cur = -0.5 * ((a_turn - mu_cur) / max(1e-4, cur_turn_std)).pow(2) - math.log(max(1e-4, cur_turn_std))
            lp_turn_old = -0.5 * ((a_turn - mu_old) / max(1e-4, old_turn_std)).pow(2) - math.log(max(1e-4, old_turn_std))
            dl_turn = (lp_turn_cur - lp_turn_old).clamp(-4.0, 4.0)

            a_bern = act_b[..., 1:]
            l_b_cur = (lg_cur[..., 1:] * cur_inv_bt).clamp(-14.0, 14.0)
            l_b_old = (old_lg_b[..., 1:] * old_inv_bt).clamp(-14.0, 14.0)
            lp_b_cur = -F.binary_cross_entropy_with_logits(l_b_cur, a_bern, reduction="none")
            lp_b_old = -F.binary_cross_entropy_with_logits(l_b_old, a_bern, reduction="none")
            dl_bern = (lp_b_cur - lp_b_old).mean(dim=-1).clamp(-4.0, 4.0)

            dl_grp = 0.5 * (dl_turn + dl_bern)
            rho = torch.exp(dl_grp.clamp(-6.0, 0.0)).clamp(0.0, 1.0)
            c_ratio_sum += float(rho.mean().item()) * B
            c_ratio_cnt += B

            gam_f = torch.exp(-dt_b / max(1.0, tau_flight))
            gam_s = torch.exp(-dt_b / max(1.0, tau_macro))
            lam_f = torch.exp(-dt_b / max(1.0, tau_lam_fast))
            lam_s = torch.exp(-dt_b / max(1.0, tau_lam_slow))

            ret_f = vf.clone()
            ret_s = vs.clone()
            if float(cb.get("has_end_ret", 0.0)) > 0.5:
                end_rf_b = cb["end_rf"][s:e].to(device)
                end_rs_b = cb["end_rs"][s:e].to(device)
                b_w = float(max(0.0, min(1.0, ema_boot_blend)))
                boot_f = b_w * vf[:, L - 1] + (1.0 - b_w) * end_rf_b
                boot_s = b_w * vs[:, L - 1] + (1.0 - b_w) * end_rs_b
                acc_f = boot_f - vf[:, L - 1]
                acc_s = boot_s - vs[:, L - 1]
            else:
                acc_f = torch.zeros(B, device=device, dtype=torch.float32)
                acc_s = torch.zeros(B, device=device, dtype=torch.float32)

            for t in range(L - 2, -1, -1):
                cont = (1.0 - done_b[:, t]) * (1.0 - new_b[:, t + 1])
                delta_f = rew_b[:, t] + gam_f[:, t] * cont * vf[:, t + 1] - vf[:, t]
                delta_s = rew_b[:, t] + gam_s[:, t] * cont * vs[:, t + 1] - vs[:, t]
                c_f = rho[:, t] * lam_f[:, t] * cont
                c_s = rho[:, t] * lam_s[:, t] * cont
                acc_f = rho[:, t] * delta_f + gam_f[:, t] * c_f * acc_f
                acc_s = rho[:, t] * delta_s + gam_s[:, t] * c_s * acc_s
                ret_f[:, t] = vf[:, t] + acc_f
                ret_s[:, t] = vs[:, t] + acc_s

            M = L - 1
            if keep_on_device:
                z_list.append(z_flat.reshape(B, L, -1)[:, :M].reshape(B * M, -1))
                core_list.append(core_flat.reshape(B, L, -1)[:, :M].reshape(B * M, -1))
                ph_list.append(ph_oh_seq.reshape(B, L, 4)[:, :M].reshape(B * M, 4))
                rf_list.append(ret_f[:, :M].reshape(B * M))
                rs_list.append(ret_s[:, :M].reshape(B * M))
            else:
                z_list.append(z_flat.reshape(B, L, -1)[:, :M].reshape(B * M, -1).cpu())
                core_list.append(core_flat.reshape(B, L, -1)[:, :M].reshape(B * M, -1).cpu())
                ph_list.append(ph_oh_seq.reshape(B, L, 4)[:, :M].reshape(B * M, 4).cpu())
                rf_list.append(ret_f[:, :M].reshape(B * M).cpu())
                rs_list.append(ret_s[:, :M].reshape(B * M).cpu())
            if return_actor_data:
                adv_b = (0.7 * (ret_f[:, :M] - vf[:, :M]) + 0.3 * (ret_s[:, :M] - vs[:, :M]))
                act_obs_l.append(obs_b[:, :M].to(torch.float16).cpu())
                act_act_l.append(act_b[:, :M].to(torch.float16).cpu())
                act_new_l.append(new_b[:, :M].cpu())
                act_lg_l.append(lg_cur[:, :M].to(torch.float16).cpu())
                act_adv_l.append(adv_b.cpu())

    mean_c = c_ratio_sum / max(1, c_ratio_cnt)
    base_out = (
        torch.cat(z_list, dim=0),
        torch.cat(core_list, dim=0),
        torch.cat(ph_list, dim=0),
        torch.cat(rf_list, dim=0),
        torch.cat(rs_list, dim=0),
        mean_c,
    )
    if not return_actor_data:
        return base_out
    actor_pack = {
        "obs": torch.cat(act_obs_l, dim=0),
        "act": torch.cat(act_act_l, dim=0),
        "is_new": torch.cat(act_new_l, dim=0),
        "anc_lg": torch.cat(act_lg_l, dim=0),
        "adv": torch.cat(act_adv_l, dim=0),
    }
    return (*base_out, actor_pack)


def flight_awr_loss(
    live_lg: torch.Tensor,
    anc_lg: torch.Tensor,
    act: torch.Tensor,
    adv_ret: torch.Tensor,
    turn_std: float,
    inv_bt: float,
    *,
    beta: float = 2.0,
    w_max: float = 6.0,
    kl_coef: float = 0.35,
) -> tuple[torch.Tensor, float]:
    """
    Zero-IS KL-Anchored Off-Policy Flight AWR over 8-update Retrace(lambda) replay!
    Feeds clean positive-weighted off-policy flight gradients directly into the
    1-bit Notch actor trunk (No-PE3) without IS-ratio blowup.
    """
    inv_var = 1.0 / (max(1e-4, turn_std) ** 2)
    nll_turn = 0.5 * (act[..., 0] - live_lg[..., 0]).pow(2) * inv_var
    l_b = (live_lg[..., 1:] * inv_bt).clamp(-14.0, 14.0)
    nll_bern = F.binary_cross_entropy_with_logits(l_b, act[..., 1:], reduction="none").sum(dim=-1)
    nll = nll_turn + nll_bern

    adv_n = (adv_ret - adv_ret.mean()) / adv_ret.std().clamp(min=1e-4)
    w = torch.exp((adv_n / max(0.2, beta)).clamp(-5.0, 3.0)).clamp(0.0, w_max)
    w = w / w.mean().clamp(min=1e-4)
    awr = (w.detach() * nll).mean()

    ekl, _ = exact_flight_kl(anc_lg.detach(), None, live_lg, None, None, turn_std, inv_bt, return_parts=False)
    return awr + kl_coef * ekl, float(ekl.item())


# ── 3. 1-Bit Notch Shop & Dock Expectile-IQL Twin HL-Gauss Q-Critic + AWR ───

class ShopDockIQLCritic(nn.Module):
    """
    100% 1-Bit Notch Off-Policy Expectile-IQL Twin HL-Gauss Q-Critics for Shop & Dock:
      - ZERO float 2D weights (every 2D projection is PureBitLinear, No-PE3)!
      - Fixes No-RNN blindness by conditioning directly on pre-dock `obs_core[:76]`!
      - Shop: Twin 256-wide Notch SimBaV2 candidate Q(ctx, c_a) -> 51 HL-Gauss bins +
        Expectile State Value V_shop^tau(ctx) (tau=0.70, zero OOD overestimation).
      - Dock: Twin 160-wide Notch SimBaV2 action Q([obs_core, dock_obs, phase], a) + V_dock^tau.
    """

    def __init__(
        self,
        core_dim: int,
        shop_dim: int,
        dock_dim: int = 12,
        num_bins: int = 51,
        use_phase: bool = True,
        tau_iql: float = 0.70,
        hl_codec: Optional[HLGaussCodec] = None,
        init_conf_scale: float = 0.03,
    ) -> None:
        super().__init__()
        self.core_dim = int(core_dim)
        self.shop_dim = int(shop_dim)
        self.dock_dim = int(dock_dim)
        self.num_bins = int(num_bins)
        self.use_phase = bool(use_phase)
        self.tau_iql = float(tau_iql)
        self.hl_codec = hl_codec or HLGaussCodec(num_bins=num_bins)

        ph_dim = 4 if self.use_phase else 0
        sh_ctx_in = self.core_dim + 2 * self.shop_dim + ph_dim
        self.sh_ctx_norm = nn.LayerNorm(sh_ctx_in)
        self.sh_ctx = _notch_linear(sh_ctx_in, 192, binary_act=False, bias=True, init_conf_scale=init_conf_scale)
        self.sh_ctx_b = SimBaV2Block(192, hidden_mult=2, init_conf_scale=init_conf_scale)

        q_in = 192 + self.shop_dim
        self.sh_q1_in = _notch_linear(q_in, 256, binary_act=False, bias=True, init_conf_scale=init_conf_scale)
        self.sh_q1_b = SimBaV2Block(256, hidden_mult=2, init_conf_scale=init_conf_scale)
        self.sh_q1_out = _notch_linear(256, num_bins, binary_act=False, bias=True, init_conf_scale=init_conf_scale, scale_mult=0.10)
        self.sh_q2_in = _notch_linear(q_in, 256, binary_act=False, bias=True, init_conf_scale=init_conf_scale)
        self.sh_q2_b = SimBaV2Block(256, hidden_mult=2, init_conf_scale=init_conf_scale)
        self.sh_q2_out = _notch_linear(256, num_bins, binary_act=False, bias=True, init_conf_scale=init_conf_scale, scale_mult=0.10)

        self.sh_v_in = _notch_linear(192, 128, binary_act=False, bias=True, init_conf_scale=init_conf_scale)
        self.sh_v_out = _notch_linear(128, 1, binary_act=False, bias=True, init_conf_scale=init_conf_scale, scale_mult=0.10)
        # Separate conditional-mean baseline V_mean(s) (tau=0.50) for unbiased on-policy Shop PPO!
        self.sh_vm_out = _notch_linear(128, 1, binary_act=False, bias=True, init_conf_scale=init_conf_scale, scale_mult=0.10)

        dk_in = self.core_dim + self.dock_dim + ph_dim
        self.dk_norm = nn.LayerNorm(dk_in)
        self.dk_q1_in = _notch_linear(dk_in, 160, binary_act=False, bias=True, init_conf_scale=init_conf_scale)
        self.dk_q1_b = SimBaV2Block(160, hidden_mult=2, init_conf_scale=init_conf_scale)
        self.dk_q1_out = _notch_linear(160, 2 * num_bins, binary_act=False, bias=True, init_conf_scale=init_conf_scale, scale_mult=0.10)
        self.dk_q2_in = _notch_linear(dk_in, 160, binary_act=False, bias=True, init_conf_scale=init_conf_scale)
        self.dk_q2_b = SimBaV2Block(160, hidden_mult=2, init_conf_scale=init_conf_scale)
        self.dk_q2_out = _notch_linear(160, 2 * num_bins, binary_act=False, bias=True, init_conf_scale=init_conf_scale, scale_mult=0.10)
        self.dk_v_in = _notch_linear(dk_in, 128, binary_act=False, bias=True, init_conf_scale=init_conf_scale)
        self.dk_v_out = _notch_linear(128, 1, binary_act=False, bias=True, init_conf_scale=init_conf_scale, scale_mult=0.10)
        self.dk_vm_out = _notch_linear(128, 1, binary_act=False, bias=True, init_conf_scale=init_conf_scale, scale_mult=0.10)

    def _encode_shop_ctx(
        self,
        obs_core: torch.Tensor,
        cands: torch.Tensor,
        mask: torch.Tensor,
        phase_oh: Optional[torch.Tensor],
    ) -> torch.Tensor:
        mf = mask.unsqueeze(-1).float()
        c_mean = (cands * mf).sum(dim=1) / mf.sum(dim=1).clamp(min=1.0)
        c_max = cands.masked_fill(~mask.unsqueeze(-1), -1e9).max(dim=1).values
        parts = [obs_core, c_mean, c_max]
        if self.use_phase:
            parts.append(phase_oh if phase_oh is not None else obs_core.new_zeros((obs_core.shape[0], 4)))
        ctx = _rms_sphere_norm(F.silu(self.sh_ctx(self.sh_ctx_norm(torch.cat(parts, dim=-1)))))
        return self.sh_ctx_b(ctx)

    def shop_q_logits_taken(
        self,
        obs_core: torch.Tensor,
        cands: torch.Tensor,
        mask: torch.Tensor,
        act_idx: torch.Tensor,
        phase_oh: Optional[torch.Tensor] = None,
    ) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor]:
        ctx = self._encode_shop_ctx(obs_core, cands, mask, phase_oh)
        B = cands.shape[0]
        c_act = cands[torch.arange(B, device=cands.device), act_idx]
        x = torch.cat([ctx, c_act], dim=-1)
        q1 = self.sh_q1_out(self.sh_q1_b(_rms_sphere_norm(F.silu(self.sh_q1_in(x)))))
        q2 = self.sh_q2_out(self.sh_q2_b(_rms_sphere_norm(F.silu(self.sh_q2_in(x)))))
        hv = _rms_sphere_norm(F.silu(self.sh_v_in(ctx.detach())))
        v = self.sh_v_out(hv).squeeze(-1)
        vm = self.sh_vm_out(hv).squeeze(-1)
        return q1, q2, v, vm

    @torch.no_grad()
    def shop_iql_advantage(
        self,
        obs_core: torch.Tensor,
        cands: torch.Tensor,
        mask: torch.Tensor,
        act_idx: torch.Tensor,
        phase_oh: Optional[torch.Tensor] = None,
    ) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor]:
        q1_lg, q2_lg, v_exp, v_mean = self.shop_q_logits_taken(obs_core, cands, mask, act_idx, phase_oh)
        q1 = self.hl_codec.expected_value(q1_lg)
        q2 = self.hl_codec.expected_value(q2_lg)
        q_min = torch.minimum(q1, q2)
        # Return (IQL upper-expectile advantage for AWR, Q_min for EV, unbiased V_mean for PPO baseline!)
        return q_min - v_exp, q_min, v_mean

    def shop_iql_loss(
        self,
        obs_core: torch.Tensor,
        cands: torch.Tensor,
        mask: torch.Tensor,
        act_idx: torch.Tensor,
        targets: torch.Tensor,
        phase_oh: Optional[torch.Tensor] = None,
    ) -> tuple[torch.Tensor, torch.Tensor]:
        q1_lg, q2_lg, v_exp, v_mean = self.shop_q_logits_taken(obs_core, cands, mask, act_idx, phase_oh)
        l_q = 0.5 * (self.hl_codec.loss(q1_lg, targets) + self.hl_codec.loss(q2_lg, targets))
        with torch.no_grad():
            q_min = torch.minimum(self.hl_codec.expected_value(q1_lg), self.hl_codec.expected_value(q2_lg))
        diff = q_min - v_exp
        w_exp = torch.where(diff < 0.0, 1.0 - self.tau_iql, self.tau_iql)
        l_v = (w_exp * diff.pow(2)).mean() + 0.5 * F.smooth_l1_loss(v_mean, targets)
        return l_q, l_v

    def _pack_dock(
        self,
        obs_core: torch.Tensor,
        dock_obs: torch.Tensor,
        phase_oh: Optional[torch.Tensor],
    ) -> torch.Tensor:
        parts = [obs_core, dock_obs]
        if self.use_phase:
            parts.append(phase_oh if phase_oh is not None else obs_core.new_zeros((obs_core.shape[0], 4)))
        return torch.cat(parts, dim=-1)

    def dock_iql_loss(
        self,
        obs_core: torch.Tensor,
        dock_obs: torch.Tensor,
        act: torch.Tensor,
        targets: torch.Tensor,
        phase_oh: Optional[torch.Tensor] = None,
    ) -> tuple[torch.Tensor, torch.Tensor]:
        x = self.dk_norm(self._pack_dock(obs_core, dock_obs, phase_oh))
        B = x.shape[0]
        K = self.num_bins
        a_idx = act.long().clamp(0, 1)
        q1_all = self.dk_q1_out(self.dk_q1_b(_rms_sphere_norm(F.silu(self.dk_q1_in(x))))).reshape(B, 2, K)
        q2_all = self.dk_q2_out(self.dk_q2_b(_rms_sphere_norm(F.silu(self.dk_q2_in(x))))).reshape(B, 2, K)
        ar = torch.arange(B, device=x.device)
        q1_a = q1_all[ar, a_idx]
        q2_a = q2_all[ar, a_idx]
        l_q = 0.5 * (self.hl_codec.loss(q1_a, targets) + self.hl_codec.loss(q2_a, targets))
        hvd = _rms_sphere_norm(F.silu(self.dk_v_in(x)))
        v = self.dk_v_out(hvd).squeeze(-1)
        vm = self.dk_vm_out(hvd).squeeze(-1)
        with torch.no_grad():
            q_min = torch.minimum(self.hl_codec.expected_value(q1_a), self.hl_codec.expected_value(q2_a))
        diff = q_min - v
        w_exp = torch.where(diff < 0.0, 1.0 - self.tau_iql, self.tau_iql)
        l_v = (w_exp * diff.pow(2)).mean() + 0.5 * F.smooth_l1_loss(vm, targets)
        return l_q, l_v

    @torch.no_grad()
    def dock_iql_advantage(
        self,
        obs_core: torch.Tensor,
        dock_obs: torch.Tensor,
        act: torch.Tensor,
        phase_oh: Optional[torch.Tensor] = None,
    ) -> tuple[torch.Tensor, torch.Tensor]:
        x = self.dk_norm(self._pack_dock(obs_core, dock_obs, phase_oh))
        B = x.shape[0]
        K = self.num_bins
        a_idx = act.long().clamp(0, 1)
        q1_all = self.dk_q1_out(self.dk_q1_b(_rms_sphere_norm(F.silu(self.dk_q1_in(x))))).reshape(B, 2, K)
        q2_all = self.dk_q2_out(self.dk_q2_b(_rms_sphere_norm(F.silu(self.dk_q2_in(x))))).reshape(B, 2, K)
        ar = torch.arange(B, device=x.device)
        q_min = torch.minimum(
            self.hl_codec.expected_value(q1_all[ar, a_idx]),
            self.hl_codec.expected_value(q2_all[ar, a_idx]),
        )
        hvd = _rms_sphere_norm(F.silu(self.dk_v_in(x)))
        v_exp = self.dk_v_out(hvd).squeeze(-1)
        v_mean = self.dk_vm_out(hvd).squeeze(-1)
        return q_min - v_exp, v_mean

    def morris_layers(self) -> list[PureBitLinear]:
        return _collect_notch_layers(self)

    @torch.no_grad()
    def commit_morris(
        self,
        step_rate: float = 36.0,
        ema_beta: float = 0.95,
        mom_beta: float = 0.85,
        known_grad_n: Optional[int] = None,
    ) -> tuple[int, float]:
        return commit_module_notch(self, step_rate=step_rate, ema_beta=ema_beta, mom_beta=mom_beta, known_grad_n=known_grad_n)

    @torch.no_grad()
    def commit_shop_morris(
        self,
        step_rate: float = 36.0,
        ema_beta: float = 0.95,
        mom_beta: float = 0.85,
        known_grad_n: Optional[int] = None,
    ) -> tuple[int, float]:
        sh_layers = [m for name, m in self.named_modules() if isinstance(m, PureBitLinear) and name.startswith("sh_")]
        return commit_module_notch(
            self,
            step_rate=step_rate,
            ema_beta=ema_beta,
            mom_beta=mom_beta,
            known_grad_n=known_grad_n,
            layers_override=sh_layers,
        )

    @torch.no_grad()
    def commit_dock_morris(
        self,
        step_rate: float = 36.0,
        ema_beta: float = 0.95,
        mom_beta: float = 0.85,
        known_grad_n: Optional[int] = None,
    ) -> tuple[int, float]:
        dk_layers = [m for name, m in self.named_modules() if isinstance(m, PureBitLinear) and name.startswith("dk_")]
        return commit_module_notch(
            self,
            step_rate=step_rate,
            ema_beta=ema_beta,
            mom_beta=mom_beta,
            known_grad_n=known_grad_n,
            layers_override=dk_layers,
        )

    @torch.no_grad()
    def ema_update_from(self, live: "ShopDockIQLCritic", tau: float = 0.25) -> None:
        ema_update_notch_module(self, live, tau=tau)

    @torch.no_grad()
    def project_weights(self) -> None:
        for l in self.morris_layers():
            l.clamp_scale(min_scale=0.002, max_scale=4.0, max_median_ratio=5.0)


class ShopDockIQLReplay:
    """24-update CPU ring buffer for rare Shop (~30k) & Dock (~10k) decisions with pre-dock obs_core."""

    def __init__(self, max_updates: int = 24) -> None:
        self.max_updates = int(max_updates)
        self.shop_entries: list[dict[str, torch.Tensor]] = []
        self.dock_entries: list[dict[str, torch.Tensor]] = []

    def add_shop(
        self,
        h: torch.Tensor,
        obs_core: torch.Tensor,
        cands: torch.Tensor,
        mask: torch.Tensor,
        act: torch.Tensor,
        ret: torch.Tensor,
        phase_oh: torch.Tensor,
    ) -> None:
        if cands.shape[0] < 2:
            return
        self.shop_entries.append({
            "h": h.detach().cpu().clone(),
            "core": obs_core.detach().cpu().to(torch.float16).clone(),
            "cands": cands.detach().cpu().to(torch.float16).clone(),
            "mask": mask.detach().cpu().clone(),
            "act": act.detach().cpu().clone(),
            "ret": ret.detach().cpu().clone(),
            "ph": phase_oh.detach().cpu().clone(),
        })
        if len(self.shop_entries) > self.max_updates:
            self.shop_entries.pop(0)

    def add_dock(
        self,
        h: torch.Tensor,
        obs_core: torch.Tensor,
        dock_obs: torch.Tensor,
        act: torch.Tensor,
        ret: torch.Tensor,
        phase_oh: torch.Tensor,
    ) -> None:
        if dock_obs.shape[0] < 2:
            return
        self.dock_entries.append({
            "h": h.detach().cpu().clone(),
            "core": obs_core.detach().cpu().to(torch.float16).clone(),
            "obs": dock_obs.detach().cpu().clone(),
            "act": act.detach().cpu().clone(),
            "ret": ret.detach().cpu().clone(),
            "ph": phase_oh.detach().cpu().clone(),
        })
        if len(self.dock_entries) > self.max_updates:
            self.dock_entries.pop(0)

    def all_shop(self) -> Optional[dict[str, torch.Tensor]]:
        if not self.shop_entries:
            return None
        return {k: torch.cat([e[k] for e in self.shop_entries], dim=0) for k in self.shop_entries[0]}

    def all_dock(self) -> Optional[dict[str, torch.Tensor]]:
        if not self.dock_entries:
            return None
        return {k: torch.cat([e[k] for e in self.dock_entries], dim=0) for k in self.dock_entries[0]}


def shop_awr_loss(
    live_raw_lg: torch.Tensor,
    anc_raw_lg: torch.Tensor,
    act: torch.Tensor,
    adv_iql: torch.Tensor,
    mask: torch.Tensor,
    inv_sh_t: float,
    beta: float = 1.0,
    w_max: float = 12.0,
    kl_coef: float = 0.5,
    ent_coef: float = 0.006,
) -> tuple[torch.Tensor, float]:
    """
    Zero-IS Advantage-Weighted Regression (AWAC/IQL) for the 64-arm Shopper over
    24 updates of past experience, anchored analytically via `exact_shop_kl`.
    """
    lg = (live_raw_lg * inv_sh_t).masked_fill(~mask, -1e9)
    log_p = F.log_softmax(lg, dim=-1)
    chosen_lp = log_p.gather(1, act.unsqueeze(1)).squeeze(1)
    adv_n = (adv_iql - adv_iql.mean()) / adv_iql.std().clamp(min=1e-4)
    w = torch.exp((adv_n / max(0.1, beta)).clamp(-6.0, 4.0)).clamp(0.0, w_max)
    w = w / w.mean().clamp(min=1e-4)
    awr = -(w.detach() * chosen_lp).mean()
    kl = exact_shop_kl(anc_raw_lg.detach(), live_raw_lg, mask, inv_sh_t)
    probs = torch.exp(log_p).masked_fill(~mask, 0.0)
    ent = -(probs * log_p.clamp(min=-20.0)).sum(dim=-1).mean()
    reg = 2.0e-4 * (live_raw_lg.pow(2) * mask.float()).sum() / mask.float().sum().clamp(min=1.0)
    return awr + kl_coef * kl - ent_coef * ent + reg, float(kl.item())


# ── 4. 1-Bit Notch MR.Q / REPPO Multi-Horizon Latent World Model ────────────

class _NotchMLP2(nn.Module):
    """100% 1.58-Bit Ternary Notch 2-layer MLP (ZERO float 2D weights, No-PE3)."""

    def __init__(
        self,
        in_dim: int,
        hidden: int,
        out_dim: int,
        *,
        init_conf_scale: float = 0.03,
        out_scale_mult: float = 0.25,
    ) -> None:
        super().__init__()
        self.norm = nn.LayerNorm(in_dim)
        self.fc1 = _notch_linear(in_dim, hidden, mode="ternary", binary_act=False, bias=True, init_conf_scale=init_conf_scale)
        self.fc2 = _notch_linear(hidden, out_dim, mode="ternary", binary_act=False, bias=True, init_conf_scale=init_conf_scale, scale_mult=out_scale_mult)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        h = _rms_sphere_norm(F.silu(self.fc1(self.norm(x))))
        return self.fc2(h)


class MRQWorldModel(nn.Module):
    """
    100% 1-Bit Notch ICLR 2025 MR.Q + ICLR 2026 REPPO Self-Predictive Latent
    World Model & 3 Imminent-Hazard Predictors (ZERO float 2D weights, No-PE3!).
    Supports `detach_encoder=True` during critic/WM warmup so random predictor
    heads NEVER perturb a pretrained actor's entity encoders on upd 1..4!
    """

    def __init__(
        self,
        z_dim: int,
        act_dim: int,
        horizons: tuple[int, ...] = (1, 4, 10),
        hidden: int = 384,
        init_conf_scale: float = 0.03,
    ) -> None:
        super().__init__()
        self.z_dim = int(z_dim)
        self.act_dim = int(act_dim)
        self.horizons = tuple(int(k) for k in horizons)

        self.dyn_heads = nn.ModuleList([
            _NotchMLP2(self.z_dim + self.act_dim, hidden, self.z_dim, init_conf_scale=init_conf_scale, out_scale_mult=0.50)
            for _ in self.horizons
        ])
        self.rew_heads = nn.ModuleList([
            _NotchMLP2(self.z_dim, 128, 1, init_conf_scale=init_conf_scale, out_scale_mult=0.10)
            for _ in self.horizons
        ])
        self.haz_head = _NotchMLP2(self.z_dim, 192, 3, init_conf_scale=init_conf_scale, out_scale_mult=0.10)

    def morris_layers(self) -> list[PureBitLinear]:
        return _collect_notch_layers(self)

    @torch.no_grad()
    def commit_morris(self, step_rate: float = 56.0, ema_beta: float = 0.95, mom_beta: float = 0.80, known_grad_n: Optional[int] = None) -> tuple[int, float]:
        return commit_module_notch(self, step_rate=step_rate, ema_beta=ema_beta, mom_beta=mom_beta, known_grad_n=known_grad_n)

    @torch.no_grad()
    def project_weights(self) -> None:
        for l in self.morris_layers():
            l.clamp_scale(min_scale=0.002, max_scale=4.0, max_median_ratio=5.0)

    def compute_loss(
        self,
        model,
        ema_enc_model,
        obs_seq: torch.Tensor,      # [B, L, O]
        act_seq: torch.Tensor,      # [B, L, A]
        rew_seq: torch.Tensor,      # [B, L]
        done_seq: torch.Tensor,     # [B, L]
        new_seq: torch.Tensor,      # [B, L]
        *,
        dyn_coef: float = 1.0,
        rew_coef: float = 0.5,
        haz_coef: float = 0.5,
        detach_encoder: bool = False,
        eq_kwargs: Optional[dict] = None,
    ) -> tuple[torch.Tensor, dict[str, float]]:
        B, L, O = obs_seq.shape
        max_k = max(self.horizons)
        T0 = L - max_k
        if T0 < 2:
            z0 = obs_seq.new_tensor(0.0, requires_grad=True)
            return z0, {"dyn": 0.0, "rew": 0.0, "haz": 0.0}

        obs_anc = obs_seq[:, :T0].reshape(B * T0, O)
        if detach_encoder:
            with torch.no_grad():
                z_anc = model.encode_trunk(obs_anc).reshape(B, T0, self.z_dim)
        else:
            z_anc = model.encode_trunk(obs_anc).reshape(B, T0, self.z_dim)

        with torch.no_grad():
            z_tgt_all = ema_enc_model.encode_trunk(obs_seq.reshape(B * L, O)).reshape(B, L, self.z_dim)
            z_tgt_norm = z_tgt_all / z_tgt_all.norm(dim=-1, keepdim=True).clamp(min=1e-6)
            step_cont = ((1.0 - done_seq[:, :-1]) * (1.0 - new_seq[:, 1:])).clamp(0.0, 1.0)

        dyn_loss = z_anc.new_tensor(0.0)
        rew_loss = z_anc.new_tensor(0.0)
        z_anc_flat = z_anc.reshape(B * T0, self.z_dim)

        for h_idx, k in enumerate(self.horizons):
            a_sum = act_seq[:, :T0].clone()
            r_sum = rew_seq[:, :T0].clone()
            valid = step_cont[:, :T0].clone()
            for j in range(1, k):
                a_sum = a_sum + act_seq[:, j : j + T0]
                r_sum = r_sum + rew_seq[:, j : j + T0] * valid
                valid = valid * step_cont[:, j : j + T0]
            a_mean = (a_sum / float(k)).reshape(B * T0, self.act_dim)
            v_flat = valid.reshape(B * T0)
            v_denom = v_flat.sum().clamp(min=1.0)

            z_hat = self.dyn_heads[h_idx](torch.cat([z_anc_flat, a_mean], dim=-1))
            z_hat_n = z_hat / z_hat.norm(dim=-1, keepdim=True).clamp(min=1e-6)
            z_t_n = z_tgt_norm[:, k : k + T0].reshape(B * T0, self.z_dim)
            d_per = (z_hat_n - z_t_n).pow(2).sum(dim=-1)
            dyn_loss = dyn_loss + (d_per * v_flat).sum() / v_denom

            r_hat = self.rew_heads[h_idx](z_hat).squeeze(-1)
            r_tgt = symlog(r_sum.reshape(B * T0))
            r_per = F.smooth_l1_loss(r_hat, r_tgt, reduction="none")
            rew_loss = rew_loss + (r_per * v_flat).sum() / v_denom

        dyn_loss = dyn_loss / float(len(self.horizons))
        rew_loss = rew_loss / float(len(self.horizons))

        with torch.no_grad():
            h_d_win = min(L - T0, 30)
            h_c_win = min(L - T0, 16)
            death_tgt = torch.zeros((B, T0), device=obs_seq.device)
            comb_tgt = torch.zeros((B, T0), device=obs_seq.device)
            sent_tgt = torch.zeros((B, T0), device=obs_seq.device)
            alive_run = torch.ones((B, T0), device=obs_seq.device)
            for j in range(h_d_win):
                if j > 0:
                    alive_run = alive_run * (1.0 - new_seq[:, j : j + T0])
                death_tgt = torch.maximum(death_tgt, done_seq[:, j : j + T0] * alive_run)
                if j < h_c_win:
                    comb_tgt = torch.maximum(comb_tgt, (rew_seq[:, j : j + T0] > 0.35).float() * alive_run)
                    if O > 60:
                        sent_tgt = torch.maximum(sent_tgt, (obs_seq[:, j : j + T0, 60] > 0.5).float() * alive_run)
            haz_tgt = torch.stack([death_tgt, comb_tgt, sent_tgt], dim=-1).reshape(B * T0, 3)

        haz_lg = self.haz_head(z_anc_flat)
        haz_loss = F.binary_cross_entropy_with_logits(haz_lg, haz_tgt)

        total = dyn_coef * dyn_loss + rew_coef * rew_loss + haz_coef * haz_loss
        if eq_kwargs is not None and not detach_encoder:
            total = total + encoder_equilibrium_loss(obs_anc, z_anc_flat, **eq_kwargs)

        return total, {
            "dyn": float(dyn_loss.item()),
            "rew": float(rew_loss.item()),
            "haz": float(haz_loss.item()),
        }


@torch.no_grad()
def update_ema_encoder_weights(
    ema_model: nn.Module,
    live_model: nn.Module,
    enc_prefixes: tuple[str, ...],
    tau: float = 0.02,
) -> None:
    """Polyak-EMA update strictly on the 7 entity encoder branches."""
    for (n_e, p_e), (_, p_l) in zip(ema_model.named_parameters(), live_model.named_parameters()):
        if n_e.startswith(enc_prefixes):
            p_e.mul_(1.0 - tau).add_(p_l, alpha=tau)
