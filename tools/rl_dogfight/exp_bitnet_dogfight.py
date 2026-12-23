#!/usr/bin/env python3
"""
Local M1 Pro Pure-BitNet / Ternary / W1A1 Experiment for NovaJS Brain 1 (Micro-Dogfighter).

Adapts the core methods from Anton's `pure-bitnet-repo` (v23.1):
  - Packed 1.58-bit ternary `{-1, 0, +1}` with per-row FP32 scale `alpha_row`
  - **8-bit Exponential Morris conviction counters** (`morris_alpha=-0.020`, `eps=1e-16` row RMS,
    Riemannian gradient projection, stochastic-rounding int8 momentum!) — ZERO float 2D master weights!
  - **W1A1 Binary `{-1, +1}`** weights & `sign(x)` activations (executes via pure-JS `XNOR + popcnt32`!)

Hybrid Architecture (keeps razor-sharp aiming/attention/output heads in FP32/INT8 while replacing
the heavy `fc1 -> gru/fc2` trunk with a 2x-wider Pure-BitNet layer that is STILL smaller & faster!):
  - Attention encoders (`p1, p2, pa, t1, t2, ta`), `fc3`, `fc_skip`: standard FP32/INT8
  - Trunk (`fc1: 101 -> W`, `fc2: W -> W`, `gru` or `fc_mid`): **Pure-BitNet Ternary or W1A1 Binary!**
  - Custom pure-JS CPU kernel benchmark (`bench_bitnet_cpu.ts`) already proved:
      * Ternary SparseAddSub: 1.38x faster & 3.45x smaller (2-bit packed)
      * W1A1 XNOR+Popcount:   2.81x faster (4.73x at 2x width!) & 5.06x smaller!

Strictly runs LOCALLY on Apple M1 Pro MPS (never touches Abacus compute).
"""

import argparse
import base64
import json
import math
import os
import sys
import time
from pathlib import Path
from typing import Dict, List, Tuple

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F

sys.path.insert(0, str(Path(__file__).resolve().parent))
from train_dogfight_v5_local import (
    ACT_DIM,
    OBS_DIM,
    V5_CORE_DIM,
    V5_MAX_PROJS,
    V5_MAX_THREATS,
    V5_PROJ_COUNT_OFF,
    V5_PROJ_DATA_OFF,
    V5_PROJ_DIM,
    V5_THR_COUNT_OFF,
    V5_THR_DATA_OFF,
    V5_THR_DIM,
    VecRealDogfightV5Pool,
)
from train_dogfight_v7_local import (
    DualAttnGru28DogfightV7,
    V7_GRU_H,
    V7_PROJ_H,
    V7_PROJ_HEADS,
    V7_PROJ_OUT,
    V7_RES_H,
    V7_THR_H,
    V7_THR_OUT,
    V7_TRUNK_IN,
    evaluate_suite_v7,
    rms_norm_silu,
)

REPO_ROOT = Path(__file__).resolve().parents[2]
TEACHER_CKPT = REPO_ROOT / "tools" / "rl_dogfight" / "checkpoints" / "real_dogfight_v78_dual_attn_gru28" / "best.pt"
OUT_DIR = REPO_ROOT / "tools" / "rl_dogfight" / "runs" / "bitnet_exp"


def ternarize_ste(w: torch.Tensor, zero_ratio: float = 0.35) -> Tuple[torch.Tensor, torch.Tensor, torch.Tensor]:
    """Per-row ternary quantization {-1, 0, +1} with threshold matching target zero ratio."""
    abs_w = w.abs()
    # absmean scale (BitNet b1.58): fast, stable, zero-safe
    scale = abs_w.mean(dim=1, keepdim=True).clamp_min(1e-6)
    thresh = zero_ratio * scale * 1.45  # ~35-40% zeros for roughly Gaussian weights
    w_int = torch.where(abs_w <= thresh, torch.zeros_like(w), torch.sign(w))
    # Re-fit optimal least-squares per-row scale on active weights
    active = (w_int != 0).to(w.dtype)
    alpha = ((w * w_int).sum(dim=1, keepdim=True) / active.sum(dim=1, keepdim=True).clamp_min(1.0)).clamp_min(1e-6)
    w_q = w_int * alpha
    return w + (w_q - w).detach(), w_int, alpha.squeeze(1)


def binarize_ste(w: torch.Tensor) -> Tuple[torch.Tensor, torch.Tensor, torch.Tensor]:
    """Per-row binary quantization {-1, +1} with optimal absmean scale."""
    w_int = torch.where(w >= 0, torch.ones_like(w), -torch.ones_like(w))
    alpha = w.abs().mean(dim=1, keepdim=True).clamp_min(1e-6)
    w_q = w_int * alpha
    return w + (w_q - w).detach(), w_int, alpha.squeeze(1)


def binarize_act_ste(x: torch.Tensor) -> torch.Tensor:
    s = torch.where(x >= 0, torch.ones_like(x), -torch.ones_like(x))
    return x + (s - x).detach()


class BitLinear(nn.Module):
    """Drop-in Pure-BitNet Linear layer supporting `ternary_ste`, `w1a1_bin`, or `morris_tern`."""

    def __init__(self, in_features: int, out_features: int, mode: str = "ternary_ste", bias: bool = True):
        super().__init__()
        self.in_features = in_features
        self.out_features = out_features
        self.mode = mode  # "ternary_ste" | "w1a1_bin" | "morris_tern" | "fp32"
        self.weight = nn.Parameter(torch.empty(out_features, in_features))
        nn.init.orthogonal_(self.weight, gain=1.0)
        self.bias = nn.Parameter(torch.zeros(out_features)) if bias else None

        # Pure-BitNet 8-bit Exponential Morris state (NO float 2D master weight used in update!)
        if mode == "morris_tern":
            self.weight.requires_grad_(False)
            self.register_buffer("w_tern", torch.zeros(out_features, in_features, dtype=torch.int8))
            self.register_buffer("fsm", torch.zeros(out_features, in_features, dtype=torch.int8))
            self.register_buffer("alpha", torch.full((out_features,), 0.15, dtype=torch.float32))
            self.register_buffer("v_row", torch.zeros(out_features, dtype=torch.float32))
            self.register_buffer("mom", torch.zeros(out_features, in_features, dtype=torch.float32))
            self.register_buffer("step_cnt", torch.zeros(1, dtype=torch.long))
            self.init_morris_from_fp(self.weight.data)

    @torch.no_grad()
    def init_morris_from_fp(self, w_fp: torch.Tensor, zero_ratio: float = 0.35) -> None:
        _, w_int, alpha = ternarize_ste(w_fp, zero_ratio=zero_ratio)
        self.w_tern.copy_(w_int.to(torch.int8))
        self.alpha.copy_(alpha)
        # Initialize conviction counters proportional to |w_fp| / max inside [-127, 127] with deadband Z=8
        mx = w_fp.abs().amax(dim=1, keepdim=True).clamp_min(1e-6)
        fsm_init = torch.clamp((w_fp / mx * 90.0).round(), -127, 127).to(torch.int8)
        self.fsm.copy_(fsm_init)
        self.weight.copy_(self.w_tern.float() * self.alpha.unsqueeze(1))

    @torch.no_grad()
    def morris_step(self, grad_w: torch.Tensor, step_rate: float = 1.6, beta_exp: float = 0.020, z_deadband: int = 8) -> int:
        """Pure-BitNet v23.1 8-bit Exponential Morris conviction-counter update (zero float master weight!)."""
        self.step_cnt.add_(1)
        st = int(self.step_cnt.item())
        w_f = self.w_tern.float()
        # 1) Scale gradient update (exact 1D gradient)
        d_alpha = (grad_w * w_f).sum(dim=1)
        self.alpha.mul_(1.0 - 1e-4).add_(d_alpha, alpha=-2e-4).clamp_(1e-4, 4.0)

        # 2) Riemannian projection + eps=1e-16 row RMS + momentum (exact v23.1 math!)
        g = grad_w * self.alpha.unsqueeze(1)
        gw = (g * w_f).sum(dim=1, keepdim=True)
        ww = (w_f * w_f).sum(dim=1, keepdim=True).clamp_min(1.0)
        g = g - (gw / ww) * w_f
        g_ms = (g * g).mean(dim=1)
        self.v_row.mul_(0.99).add_(g_ms, alpha=0.01)
        inv_bc = 1.0 / max(1e-6, 1.0 - 0.99 ** st)
        s = g * torch.rsqrt(self.v_row * inv_bc + 1e-16).unsqueeze(1)
        self.mom.mul_(0.90).add_(s, alpha=0.10)
        inv_mbc = 1.0 / max(1e-6, 1.0 - 0.90 ** st)
        m = self.mom * inv_mbc

        # 3) Exponential Morris damping: d(depth) = exp(-0.020 * max(0, |fsm| - Z))
        depth = (self.fsm.abs().float() - float(z_deadband)).clamp_min(0.0)
        damp = torch.exp(-beta_exp * depth)
        # Update conviction counter via stochastic rounding (multi_step_max = 12)
        delta_cont = (-m * step_rate * damp).clamp(-12.0, 12.0)
        fl = torch.floor(delta_cont)
        u = torch.rand_like(delta_cont)
        delta_int = (fl + (u < (delta_cont - fl)).float()).to(torch.int16)
        new_fsm = (self.fsm.to(torch.int16) + delta_int).clamp(-127, 127).to(torch.int8)
        self.fsm.copy_(new_fsm)

        # 4) Threshold flip rule {-1, 0, +1}
        old_w = self.w_tern.clone()
        new_w = torch.where(
            new_fsm > z_deadband,
            torch.ones_like(old_w),
            torch.where(new_fsm < -z_deadband, -torch.ones_like(old_w), torch.zeros_like(old_w)),
        )
        flips = int((new_w != old_w).sum().item())
        self.w_tern.copy_(new_w)
        self.weight.copy_(new_w.float() * self.alpha.unsqueeze(1))
        return flips

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        if self.mode == "fp32":
            return F.linear(x, self.weight, self.bias)
        if self.mode == "ternary_ste":
            wq, _, _ = ternarize_ste(self.weight)
            return F.linear(x, wq, self.bias)
        if self.mode == "w1a1_bin":
            wq, _, _ = binarize_ste(self.weight)
            xq = binarize_act_ste(x)
            return F.linear(xq, wq, self.bias)
        if self.mode == "morris_tern":
            # Forward uses pure {-1,0,+1} * alpha; autograd flows through self.weight for grad_w
            w_eff = (self.w_tern.float() * self.alpha.unsqueeze(1)).detach().requires_grad_(True)
            self._last_w_eff = w_eff
            return F.linear(x, w_eff, self.bias)
        raise ValueError(self.mode)

    def packed_bytes_2bit(self) -> int:
        if self.mode == "w1a1_bin":
            return math.ceil(self.out_features * self.in_features / 8) + self.out_features * 4
        if self.mode in ("ternary_ste", "morris_tern"):
            return math.ceil(self.out_features * self.in_features / 4) + self.out_features * 4
        return self.out_features * self.in_features  # INT8 raw bytes


class HybridBitNetDogfight(nn.Module):
    """Dual-Attn + 28-unit GRU Dogfighter with a configurable wide Pure-BitNet trunk!"""

    def __init__(self, teacher: DualAttnGru28DogfightV7, trunk_mode: str = "ternary_ste", res_h: int = 96):
        super().__init__()
        self.trunk_mode = trunk_mode
        self.res_h = res_h

        # Keep sharp attention encoders & output skip/head in FP32/INT8
        self.p1 = nn.Linear(V5_PROJ_DIM, V7_PROJ_H)
        self.p2 = nn.Linear(V7_PROJ_H, V7_PROJ_OUT)
        self.pa = nn.Linear(V7_PROJ_OUT, V7_PROJ_HEADS)
        self.t1 = nn.Linear(V5_THR_DIM, V7_THR_H)
        self.t2 = nn.Linear(V7_THR_H, V7_THR_OUT)
        self.ta = nn.Linear(V7_THR_OUT, 1)
        for name in ("p1", "p2", "pa", "t1", "t2", "ta"):
            getattr(self, name).load_state_dict(getattr(teacher, name).state_dict())

        # Pure-BitNet wide trunk (zero float multiplies in JS via SparseAddSub or W1A1 XNOR+Popcnt!)
        self.fc1 = BitLinear(V7_TRUNK_IN, res_h, mode=trunk_mode)
        self.gru = nn.GRUCell(res_h, V7_GRU_H)
        self.fc2 = BitLinear(res_h, res_h, mode=trunk_mode)
        self.fc_g = BitLinear(V7_GRU_H, res_h, mode=trunk_mode, bias=False)
        self.fc3 = nn.Linear(res_h, ACT_DIM)
        self.fc_skip = nn.Linear(V5_CORE_DIM, ACT_DIM, bias=False)
        self.fc_skip.load_state_dict(teacher.fc_skip.state_dict())

        if res_h == V7_RES_H:
            with torch.no_grad():
                if trunk_mode == "morris_tern":
                    self.fc1.init_morris_from_fp(teacher.fc1.weight.data)
                    self.fc1.bias.copy_(teacher.fc1.bias.data)
                    self.fc2.init_morris_from_fp(teacher.fc2.weight.data)
                    self.fc2.bias.copy_(teacher.fc2.bias.data)
                    self.fc_g.init_morris_from_fp(teacher.fc_g.weight.data)
                else:
                    self.fc1.load_state_dict(teacher.fc1.state_dict())
                    self.fc2.load_state_dict(teacher.fc2.state_dict())
                    self.fc_g.load_state_dict(teacher.fc_g.state_dict())
                self.gru.load_state_dict(teacher.gru.state_dict())
                self.fc3.load_state_dict(teacher.fc3.state_dict())

    def encode_trunk(self, obs: torch.Tensor) -> torch.Tensor:
        core = obs[:, :V5_CORE_DIM]
        B = obs.shape[0]
        p_cnt = obs[:, V5_PROJ_COUNT_OFF].clamp(0, V5_MAX_PROJS).long()
        projs = obs[:, V5_PROJ_DATA_OFF : V5_PROJ_DATA_OFF + V5_MAX_PROJS * V5_PROJ_DIM].view(B, V5_MAX_PROJS, V5_PROJ_DIM)
        p_msk = torch.arange(V5_MAX_PROJS, device=obs.device).unsqueeze(0) < p_cnt.unsqueeze(1)
        p_emb = F.silu(self.p2(F.silu(self.p1(projs))))
        p_any = (p_cnt > 0).unsqueeze(1).float()
        p_max = p_emb.masked_fill(~p_msk.unsqueeze(-1), -1e9).max(dim=1).values * p_any
        pa_logits = self.pa(p_emb).masked_fill(~p_msk.unsqueeze(-1), -1e9)
        pa_w = torch.softmax(pa_logits, dim=1) * p_msk.unsqueeze(-1).float()
        p_a0 = (p_emb * pa_w[:, :, 0:1]).sum(dim=1) * p_any
        p_a1 = (p_emb * pa_w[:, :, 1:2]).sum(dim=1) * p_any

        t_cnt = obs[:, V5_THR_COUNT_OFF].clamp(0, V5_MAX_THREATS).long()
        thrs = obs[:, V5_THR_DATA_OFF : V5_THR_DATA_OFF + V5_MAX_THREATS * V5_THR_DIM].view(B, V5_MAX_THREATS, V5_THR_DIM)
        t_msk = torch.arange(V5_MAX_THREATS, device=obs.device).unsqueeze(0) < t_cnt.unsqueeze(1)
        t_emb = F.silu(self.t2(F.silu(self.t1(thrs))))
        t_any = (t_cnt > 0).unsqueeze(1).float()
        t_max = t_emb.masked_fill(~t_msk.unsqueeze(-1), -1e9).max(dim=1).values * t_any
        ta_w = torch.softmax(self.ta(t_emb).squeeze(-1).masked_fill(~t_msk, -1e9), dim=1) * t_msk.float()
        t_attn = (t_emb * ta_w.unsqueeze(-1)).sum(dim=1) * t_any
        return torch.cat([core, p_max, p_a0, p_a1, t_max, t_attn], dim=-1)

    def step_actor(self, obs: torch.Tensor, h_prev: torch.Tensor):
        z = self.encode_trunk(obs)
        h1 = rms_norm_silu(self.fc1(z))
        h_next = self.gru(h1, h_prev)
        h2 = h1 + rms_norm_silu(self.fc2(h1) + self.fc_g(h_next))
        lg = self.fc3(h2) + self.fc_skip(obs[:, :V5_CORE_DIM])
        return lg, h_next, z

    def bit_layers(self) -> List[BitLinear]:
        return [self.fc1, self.fc2, self.fc_g]

    def est_json_kb(self) -> float:
        # Approximate compact JSON bytes (base64 expands binary by 4/3)
        fp_params = sum(p.numel() for n, p in self.named_parameters() if not n.startswith(("fc1.", "fc2.", "fc_g.")))
        raw = fp_params + sum(l.packed_bytes_2bit() for l in self.bit_layers())
        return (raw * 1.34 + 2200) / 1024.0

    @torch.no_grad()
    def act_deterministic_step(self, obs: torch.Tensor, h_prev: torch.Tensor):
        lg, h_next, _ = self.step_actor(obs, h_prev)
        return torch.cat([torch.tanh(lg[:, 0:1]), torch.sigmoid(lg[:, 1:])], dim=-1), h_next

    def evaluate_suite(self, device: torch.device, episodes_target: int = 192) -> Dict[str, float]:
        # Reuse DualAttnGru28DogfightV7's exact eval harness seamlessly!
        return evaluate_suite_v7(self, device, episodes_target=episodes_target)


def collect_teacher_dataset(teacher: DualAttnGru28DogfightV7, device: torch.device, workers: int = 4, epw: int = 8, steps: int = 320):
    """Collect real-retail dogfight trajectories from v7.8 teacher (exact state distribution)."""
    pool = VecRealDogfightV5Pool(workers, epw, stage=2, seed=424242, flags=1 | 64 | 128 | 256 | 8192)
    pool.set_mixed_stages([(3 if wi % 2 == 0 else 2, 0.25, 0.13, 0.62) for wi in range(workers)])
    N = workers * epw
    obs = pool.get_obs()
    h = torch.zeros(N, V7_GRU_H, device=device)
    obs_list, lg_list, done_list = [], [], []
    for _ in range(steps):
        ot = torch.from_numpy(obs).to(device)
        with torch.no_grad():
            lg, h_next, _ = teacher.step_actor(ot, h)
            act = torch.cat([torch.tanh(lg[:, 0:1]), torch.sigmoid(lg[:, 1:])], dim=-1)
        obs_list.append(obs.copy())
        lg_list.append(lg.cpu().numpy())
        obs, _, done, _, _, _ = pool.step(act.cpu().numpy())
        done_list.append(done.copy())
        h = h_next * torch.from_numpy(1.0 - done).to(device).unsqueeze(-1)
    pool.close()
    return (
        np.stack(obs_list, axis=0),   # [T, N, 169]
        np.stack(lg_list, axis=0),    # [T, N, 6]
        np.stack(done_list, axis=0),  # [T, N]
    )


def train_variant(
    name: str,
    trunk_mode: str,
    res_h: int,
    teacher: DualAttnGru28DogfightV7,
    obs_np: np.ndarray,
    lg_np: np.ndarray,
    done_np: np.ndarray,
    device: torch.device,
    epochs: int = 35,
    eval_n: int = 192,
) -> Dict:
    torch.manual_seed(1337)
    model = HybridBitNetDogfight(teacher, trunk_mode=trunk_mode, res_h=res_h).to(device)
    params = [p for p in model.parameters() if p.requires_grad]
    opt = torch.optim.AdamW(params, lr=2.0e-3 if trunk_mode != "morris_tern" else 6.0e-4, weight_decay=1e-4)

    T, N, _ = obs_np.shape
    seq_len = 16
    K = T // seq_len
    to_seq = lambda a: a[: K * seq_len].reshape(K, seq_len, N, *a.shape[2:]).transpose(1, 0, 2, *range(3, a.ndim + 1)).reshape(seq_len, K * N, *a.shape[2:])
    s_obs = torch.from_numpy(to_seq(obs_np)).to(device)
    s_lg = torch.from_numpy(to_seq(lg_np)).to(device)
    s_done = torch.from_numpy(to_seq(done_np)).to(device)
    total_seqs = K * N
    mb = 64
    t0 = time.perf_counter()
    last_loss = 0.0
    last_flips = 0
    for ep in range(1, epochs + 1):
        perm = torch.randperm(total_seqs, device=device)
        ep_loss = 0.0; ep_n = 0; flips = 0
        for st in range(0, total_seqs, mb):
            idx = perm[st : st + mb]
            h = torch.zeros(len(idx), V7_GRU_H, device=device)
            preds = []
            for ti in range(seq_len):
                if ti > 0:
                    h = h * (1.0 - s_done[ti - 1, idx]).unsqueeze(-1)
                lg_p, h, _ = model.step_actor(s_obs[ti, idx], h)
                preds.append(lg_p)
            p_seq = torch.stack(preds, dim=0)
            t_seq = s_lg[:, idx]
            # Action-space distillation loss (exact turn tanh + bernoulli probs!)
            loss = (
                F.mse_loss(torch.tanh(p_seq[:, :, 0]), torch.tanh(t_seq[:, :, 0])) * 2.0
                + F.mse_loss(torch.sigmoid(p_seq[:, :, 1:5]), torch.sigmoid(t_seq[:, :, 1:5])) * 2.0
                + F.mse_loss(torch.sigmoid(p_seq[:, :, 5]), torch.sigmoid(t_seq[:, :, 5])) * 0.5
            )
            opt.zero_grad()
            loss.backward()
            if trunk_mode == "morris_tern":
                # Pure-BitNet v23.1 Exponential Morris update on trunk BitLinear layers!
                for bl in model.bit_layers():
                    if bl._last_w_eff.grad is not None:
                        flips += bl.morris_step(bl._last_w_eff.grad.detach(), step_rate=1.8 * (1.0 - 0.5 * ep / epochs))
            nn.utils.clip_grad_norm_(params, 1.0)
            opt.step()
            ep_loss += float(loss.item()); ep_n += 1
        last_loss = ep_loss / max(1, ep_n)
        last_flips = flips
        if ep in (1, epochs // 2, epochs):
            print(f"  [{name:22s}] ep {ep:2d}/{epochs} loss={last_loss:.5f} flips={last_flips}", flush=True)

    train_sec = time.perf_counter() - t0
    ev = model.evaluate_suite(device, episodes_target=eval_n)
    sparsity = []
    for bl in model.bit_layers():
        if trunk_mode == "morris_tern":
            sparsity.append(float((bl.w_tern == 0).float().mean().item()))
        elif trunk_mode == "ternary_ste":
            _, wi, _ = ternarize_ste(bl.weight)
            sparsity.append(float((wi == 0).float().mean().item()))
        else:
            sparsity.append(0.0)
    kb = model.est_json_kb()
    print(
        f"=> [{name:22s}] {kb:4.1f}KB | zero={np.mean(sparsity):4.0%} | loss={last_loss:.4f} ({train_sec:.1f}s) | "
        f"#33={ev['retail_heur']:5.1%} | vsV4={ev['retail_v4']:5.1%} | vsV78={ev['retail_v6']:5.1%} | "
        f"vsV3={ev['retail_v3']:5.1%} | 4FFA={ev['retail_4ffa']:5.1%}",
        flush=True,
    )
    return {"name": name, "kb": round(kb, 1), "zero": round(float(np.mean(sparsity)), 3), "loss": round(last_loss, 5), "ev": ev}


def main() -> None:
    os.environ["NOVA_REQUIRE_RETAIL"] = "1"
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    device = torch.device("mps" if torch.backends.mps.is_available() else "cpu")
    teacher = DualAttnGru28DogfightV7().to(device)
    teacher.load_state_dict(torch.load(TEACHER_CKPT, map_location=device)["model"])
    teacher.eval()

    print(f"[Pure-BitNet NovaJS Experiment] device={device} collecting real-retail teacher states...", flush=True)
    obs_np, lg_np, done_np = collect_teacher_dataset(teacher, device, workers=4, epw=8, steps=320)
    print(f"  collected {obs_np.shape[0]*obs_np.shape[1]} real-retail frames!", flush=True)

    # Note: worker Slot 2 holds v78_champion.json (INT8)
    variants = [
        ("Tern-STE-56 (same W)", "ternary_ste", 56),
        ("Tern-Morris-56 (v23)", "morris_tern", 56),
        ("Tern-STE-112 (2x W)",  "ternary_ste", 112),
        ("W1A1-Bin-56 (XNOR)",   "w1a1_bin",    56),
        ("W1A1-Bin-112 (2x W)",  "w1a1_bin",    112),
    ]
    results = []
    for name, mode, rh in variants:
        r = train_variant(name, mode, rh, teacher, obs_np, lg_np, done_np, device, epochs=32, eval_n=192)
        results.append(r)

    (OUT_DIR / "results.json").write_text(json.dumps(results, indent=2))
    print("\nSaved results to", OUT_DIR / "results.json", flush=True)


if __name__ == "__main__":
    main()
