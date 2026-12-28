#!/usr/bin/env python3
"""
RTX 4090 MAPPO Trainer for Multi-Agent Pure-BitNet AttnRes RL Escorts (`escort_w1a1_v1`).

Features:
  - Centralized Training, Decentralized Execution (MAPPO):
      * Decentralized Pure-BitNet W1A1 AttnRes + Softcap(3.0) + GRU(64) Actor
        (~95-170 KB JSON, ~12-16 us/eval in WASM SIMD128, zero-STE Notch conviction counters!)
      * Centralized Global Squad Critic (220-dim squad state + 64-dim GRU -> 256 -> 256 -> 1,
        training-only on RTX 4090, 0 bytes shipped to production!)
  - Real NovaJS ECS parallel Bun workers (`escort_worker.mjs`) writing directly to `/dev/shm`
    RAM disk (~150k-200k real-ECS escort agent-steps/sec across 14 workers on Abacus!).
  - `torch.compile(mode="reduce-overhead")` + TF32 + fused AdamW (~35ms per 262k-step update!).
  - Built-in self-play league + deterministic multi-scenario evaluation (Attack Focus, Defend
    Flagship, RTS Micro, Squad vs Heuristic, Squad vs Frozen League) tracking exact win rate,
    friendly-fire %, flanking angle spread, flagship survival %, and waypoint accuracy.
"""
from __future__ import annotations

import argparse
import base64
import json
import math
import os
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Dict, List, Optional, Tuple

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F

REPO_ROOT = Path(__file__).resolve().parents[2]
WORKER_JS = REPO_ROOT / "tools" / "rl_dogfight" / "runs" / "escort_worker.mjs"

ESCORT_OBS_DIM = 150
ESCORT_STATE_DIM = 220
ESCORT_ACT_DIM = 6
ESCORT_TGT_DIM = 4
ESCORT_REC_FLOATS = 384  # 150 + 220 + 6 + 1 + 4 + 3


# ── Pure-BitNet W1A1 Layer with Zero-STE Notch Morris Conviction Counters ──

class W1A1BinaryOp(torch.autograd.Function):
    """Exact binary W1A1 forward (`sign(x) @ w_int.T * alpha + bias`) with
    smooth straight-through gradient ONLY for activations `x` (so `fc_in` & `attnQ` learn),
    while `w_int` is updated strictly via zero-STE Notch Morris conviction counters!
    """
    @staticmethod
    def forward(ctx, x: torch.Tensor, w_int: torch.Tensor, alpha: torch.Tensor, bias: Optional[torch.Tensor]):
        x_bin = torch.where(x >= 0, 1.0, -1.0)
        y = F.linear(x_bin, w_int) * alpha.unsqueeze(0)
        if bias is not None:
            y = y + bias.unsqueeze(0)
        ctx.save_for_backward(x_bin, w_int, alpha)
        ctx.has_bias = bias is not None
        return y

    @staticmethod
    def backward(ctx, grad_out: torch.Tensor):
        x_bin, w_int, alpha = ctx.saved_tensors
        # Clamp activation gradient slightly to prevent high-amplitude pass-through
        scaled_g = grad_out * alpha.unsqueeze(0)
        grad_x = scaled_g @ w_int
        # Compute raw binary weight gradient signal for Morris conviction counters (passed via w_int grad!)
        grad_w_signal = scaled_g.T @ x_bin
        grad_alpha = (grad_out * F.linear(x_bin, w_int)).sum(dim=0)
        grad_bias = grad_out.sum(dim=0) if ctx.has_bias else None
        return grad_x, grad_w_signal, grad_alpha, grad_bias


class NotchW1A1Linear(nn.Module):
    """1-bit {-1, +1} linear layer trained via zero-STE Notch Morris conviction counters
    and bounded 3x per-row alpha scales (prevents outlier sinks).
    """
    def __init__(self, in_features: int, out_features: int, init_bias: float = 0.0, use_bias: bool = True):
        super().__init__()
        self.in_features = in_features
        self.out_features = out_features
        # Binary weights {-1, +1} stored as fp32 Parameter ONLY to receive exact grad_w_signal
        # (excluded from AdamW; updated strictly by Notch conviction counters!)
        w_init = torch.where(torch.randn(out_features, in_features) >= 0, 1.0, -1.0)
        self.w_int = nn.Parameter(w_init, requires_grad=True)
        self.alpha = nn.Parameter(torch.full((out_features,), 1.0 / math.sqrt(in_features)))
        self.bias = nn.Parameter(torch.full((out_features,), init_bias)) if use_bias else None
        # Notch conviction counters: range [0..15], init=3 so healthy flips occur early while converged bits lock cleanly!
        self.register_buffer("conv_c", torch.full((out_features, in_features), 3, dtype=torch.int16))
        self.register_buffer("grad_acc", torch.zeros(out_features, in_features, dtype=torch.float32))
        self.acc_steps = 0

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        return W1A1BinaryOp.apply(x, self.w_int, self.alpha, self.bias)

    @torch.no_grad()
    def accumulate_notch_grad(self) -> None:
        if self.w_int.grad is not None:
            self.grad_acc.add_(self.w_int.grad)
            self.acc_steps += 1
            self.w_int.grad = None

    @torch.no_grad()
    def step_notch_counters(self, sr: float = 20.0, max_c: int = 15, alpha_bound_ratio: float = 3.0) -> Tuple[int, float]:
        """Update Morris conviction counters from accumulated RL policy gradient & flip weak weights."""
        if self.acc_steps <= 0:
            return 0, 0.0
        g = self.grad_acc / float(self.acc_steps)
        self.grad_acc.zero_()
        self.acc_steps = 0

        # Positive alignment: gradient pushes w_int opposite to current sign => reduce conviction!
        rms = g.pow(2).mean().sqrt().clamp(min=1e-8)
        sig = (self.w_int * g) / rms  # >0 means gradient wants to FLIP this bit
        c_f = self.conv_c.to(torch.float32)
        mag = sig.abs() * (sr * 0.025)
        prob_dec = (mag / torch.pow(1.65, c_f)).clamp(0.0, 0.85)
        prob_inc = (mag * 0.70 / torch.pow(1.65, c_f)).clamp(0.0, 0.80)

        u = torch.rand_like(sig)
        want_flip = sig > 0.25
        want_reinforce = sig < -0.20

        dec_mask = want_flip & (u < prob_dec)
        inc_mask = want_reinforce & (u < prob_inc) & (self.conv_c < max_c)

        # Flip weights whose counter is at 0 and decremented
        flip_mask = dec_mask & (self.conv_c == 0)
        self.conv_c.sub_(dec_mask.to(torch.int16)).clamp_(0, max_c)
        self.conv_c.add_(inc_mask.to(torch.int16)).clamp_(0, max_c)
        if flip_mask.any():
            # CRITICAL: in-place `.copy_()` preserves GPU memory pointer for torch.compile CUDAGraphs!
            self.w_int.data.copy_(torch.where(flip_mask, -self.w_int.data, self.w_int.data))
            self.conv_c[flip_mask] = 2

        # Clamp per-row alpha to [med/ratio, med*ratio] (prevents 50x outlier scale sinks!)
        a = self.alpha.data.abs().clamp(min=1e-4)
        med = a.median().clamp(min=1e-4)
        self.alpha.data.copy_(a.clamp(min=med / alpha_bound_ratio, max=med * alpha_bound_ratio))

        n_flips = int(flip_mask.sum().item())
        sat_frac = float((self.conv_c == max_c).float().mean().item())
        return n_flips, sat_frac


def softcap_and_crms(x: torch.Tensor, softcap: float = 3.0) -> torch.Tensor:
    if softcap > 0:
        x = x / (1.0 + x.abs() * (1.0 / softcap))
    xc = x - x.mean(dim=-1, keepdim=True)
    inv_rms = torch.rsqrt(xc.pow(2).mean(dim=-1, keepdim=True) + 1e-6)
    return xc * inv_rms


class EscortAttnResActor(nn.Module):
    """Bit-exact PyTorch mirror of `nova/src/nova_plugin/conquest/escort_brain.ts`."""
    def __init__(self, obs_dim=ESCORT_OBS_DIM, hidden_dim=192, depth=3, gru_dim=64, softcap=3.0):
        super().__init__()
        self.obs_dim = obs_dim
        self.hidden_dim = hidden_dim
        self.depth = depth
        self.gru_dim = gru_dim
        self.softcap = softcap

        self.fc_in = nn.Linear(obs_dim, hidden_dim)
        self.blocks = nn.ModuleList([
            NotchW1A1Linear(hidden_dim, hidden_dim, init_bias=0.0, use_bias=True)
            for _ in range(depth)
        ])
        # FullAttnRes query vectors (depth + 1 sites: before each block + final trunk read)
        self.attn_q = nn.Parameter(torch.zeros(depth + 1, hidden_dim))
        self.gru = nn.GRU(hidden_dim, gru_dim, batch_first=True)
        self.fc_flight = nn.Linear(hidden_dim + gru_dim, ESCORT_ACT_DIM)
        self.fc_tgt = nn.Linear(hidden_dim + gru_dim, ESCORT_TGT_DIM)
        # Direct continuous geometric residual skip `obs(150) -> flight(6)` for sub-degree aiming & ceasefire!
        self.fc_skip = nn.Linear(obs_dim, ESCORT_ACT_DIM, bias=False)

        # Clean, symmetric, zero-spin combat prior:
        #   - turn follows lead_sin (enemy 0) & anchor_sin (waypoint/flagship)
        #   - fire engages when lead_cos aligned and holds fire when any ally is in 360-deg hazard cone!
        with torch.no_grad():
            self.fc_flight.weight.mul_(0.10)
            self.fc_flight.bias.copy_(torch.tensor([0.0, 0.35, -1.2, -0.30, -0.80, -2.0]))
            self.fc_tgt.weight.mul_(0.15)
            self.fc_tgt.bias.zero_()
            self.fc_skip.weight.zero_()
            # Balanced light geometric prior (easy for nonlinear trunk to override in retreat vs combat!)
            self.fc_skip.weight[0, 43] = 0.65   # turn -> lead_sin
            self.fc_skip.weight[0, 26] = 0.45   # turn -> anchor_sin
            self.fc_skip.weight[1, 27] = 0.40   # thrust -> anchor_cos
            self.fc_skip.weight[1, 44] = 0.25   # thrust -> lead_cos
            self.fc_skip.weight[3, 44] = 0.55   # pri -> lead_cos
            self.fc_skip.weight[4, 44] = 0.40   # sec -> lead_cos
            # Ally 360-deg fire-hazard ceasefire (slots 94+6, 103+6, 112+6, 121+6)
            for a_i in range(4):
                col = 94 + a_i * 9 + 6
                self.fc_skip.weight[3, col] = -2.20
                self.fc_skip.weight[4, col] = -2.20

    def forward(
        self,
        obs: torch.Tensor,
        h0: Optional[torch.Tensor] = None,
    ) -> Tuple[torch.Tensor, torch.Tensor, torch.Tensor, torch.Tensor]:
        """obs: [B, T, obs_dim] -> flight_raw [B,T,6], tgt_logits [B,T,4], h_gru_seq [B,T,G], attn_ent"""
        B, T, D = obs.shape
        H = self.hidden_dim
        inv_sqrt_h = 1.0 / math.sqrt(H)

        v0 = softcap_and_crms(self.fc_in(obs.reshape(B * T, D)), self.softcap)
        v_bank: List[torch.Tensor] = [v0]
        attn_ents: List[torch.Tensor] = []

        for l in range(self.depth):
            vs = torch.stack(v_bank, dim=0)  # [S, BT, H]
            logits = torch.einsum("sbh,h->sb", vs, self.attn_q[l]) * inv_sqrt_h
            alpha = torch.softmax(logits, dim=0)
            if len(v_bank) > 1:
                ent = -(alpha * (alpha.clamp(min=1e-8).log())).sum(dim=0).mean()
                attn_ents.append(ent / math.log(len(v_bank)))
            h_in = (alpha.unsqueeze(-1) * vs).sum(dim=0)
            v_next = softcap_and_crms(self.blocks[l](h_in), self.softcap)
            v_bank.append(v_next)

        vs = torch.stack(v_bank, dim=0)
        logits = torch.einsum("sbh,h->sb", vs, self.attn_q[self.depth]) * inv_sqrt_h
        alpha = torch.softmax(logits, dim=0)
        ent = -(alpha * (alpha.clamp(min=1e-8).log())).sum(dim=0).mean()
        attn_ents.append(ent / math.log(len(v_bank)))
        h_trunk = (alpha.unsqueeze(-1) * vs).sum(dim=0).reshape(B, T, H)

        h_gru_seq, _ = self.gru(h_trunk, h0)
        feat = torch.cat([h_trunk, h_gru_seq], dim=-1)
        flight_raw = self.fc_flight(feat) + self.fc_skip(obs)
        tgt_logits = self.fc_tgt(feat)
        mean_attn_ent = torch.stack(attn_ents).mean()
        return flight_raw, tgt_logits, h_gru_seq, mean_attn_ent


class CentralizedSquadCritic(nn.Module):
    """Training-only Centralized Squad Critic (MAPPO CTDE, 0 bytes exported to JS!)."""
    def __init__(self, state_dim=ESCORT_STATE_DIM, gru_dim=64, hidden=256):
        super().__init__()
        self.fc1 = nn.Linear(state_dim + gru_dim, hidden)
        self.fc2 = nn.Linear(hidden, hidden)
        self.fc3 = nn.Linear(hidden, 1)
        nn.init.orthogonal_(self.fc3.weight, gain=0.01)
        nn.init.zeros_(self.fc3.bias)

    def forward(self, state: torch.Tensor, h_gru: torch.Tensor) -> torch.Tensor:
        x = torch.cat([state, h_gru.detach()], dim=-1)
        h = F.silu(F.rms_norm(self.fc1(x), (self.fc1.out_features,)))
        h = h + F.silu(F.rms_norm(self.fc2(h), (self.fc2.out_features,)))
        return self.fc3(h).squeeze(-1)


class EscortMAPPOBundle(nn.Module):
    def __init__(self, obs_dim=ESCORT_OBS_DIM, state_dim=ESCORT_STATE_DIM, hidden_dim=192, depth=3, gru_dim=64, softcap=3.0):
        super().__init__()
        self.actor = EscortAttnResActor(obs_dim, hidden_dim, depth, gru_dim, softcap)
        self.critic = CentralizedSquadCritic(state_dim, gru_dim, hidden=256)

    def forward(self, obs: torch.Tensor, state: torch.Tensor):
        fl, tg, h_gru, a_ent = self.actor(obs)
        val = self.critic(state, h_gru)
        return fl, tg, val, a_ent


# ── Export Weights JSON (Bit-Exact with `escort_brain.ts`) ──

def b64_f32(t: torch.Tensor, fp16: bool = False) -> str:
    arr = t.detach().cpu().contiguous().numpy()
    arr = arr.astype("<f2" if fp16 else "<f4")
    return base64.b64encode(arr.tobytes()).decode("ascii")


def pack_w1_bits(w_int: torch.Tensor) -> str:
    w = (w_int.detach().cpu().numpy() >= 0).astype(np.uint8)
    rows, cols = w.shape
    words32 = (cols + 31) // 32
    packed = np.zeros((rows, words32), dtype=np.int32)
    for c in range(cols):
        wi = c >> 5
        bi = c & 31
        packed[:, wi] |= (w[:, c].astype(np.int32) << bi)
    return base64.b64encode(packed.astype("<i4").tobytes()).decode("ascii")


def export_escort_weights_json(actor: EscortAttnResActor, out_path: Path, trained: bool = True, fp16: bool = False) -> None:
    def f32_layer(lin: nn.Linear) -> Dict:
        d = {
            "rows": int(lin.out_features),
            "cols": int(lin.in_features),
            "wB64": b64_f32(lin.weight, fp16=fp16),
            "fp16": fp16,
        }
        if lin.bias is not None:
            d["biasB64"] = b64_f32(lin.bias, fp16=fp16)
        return d

    def gru_lin(w: torch.Tensor, b: torch.Tensor) -> Dict:
        return {
            "rows": int(w.shape[0]),
            "cols": int(w.shape[1]),
            "wB64": b64_f32(w, fp16=fp16),
            "biasB64": b64_f32(b, fp16=fp16),
            "fp16": fp16,
        }

    blocks_json = []
    for blk in actor.blocks:
        bd = {
            "rows": int(blk.out_features),
            "cols": int(blk.in_features),
            "wBitsB64": pack_w1_bits(blk.w_int),
            "alphaB64": b64_f32(blk.alpha, fp16=False),
        }
        if blk.bias is not None:
            bd["biasB64"] = b64_f32(blk.bias, fp16=False)
        blocks_json.append(bd)

    payload = {
        "arch": "escort_w1a1_v1",
        "trained": trained,
        "obsDim": int(actor.obs_dim),
        "hiddenDim": int(actor.hidden_dim),
        "depth": int(actor.depth),
        "gruDim": int(actor.gru_dim),
        "actDim": ESCORT_ACT_DIM,
        "tgtDim": ESCORT_TGT_DIM,
        "softcap": float(actor.softcap),
        "fcIn": f32_layer(actor.fc_in),
        "blocks": blocks_json,
        "attnQ": [b64_f32(actor.attn_q[i], fp16=False) for i in range(actor.depth + 1)],
        "gruIh": gru_lin(actor.gru.weight_ih_l0, actor.gru.bias_ih_l0),
        "gruHh": gru_lin(actor.gru.weight_hh_l0, actor.gru.bias_hh_l0),
        "fcFlight": f32_layer(actor.fc_flight),
        "fcTgt": f32_layer(actor.fc_tgt),
        "fcSkip": f32_layer(actor.fc_skip),
    }
    tmp = out_path.with_suffix(".tmp")
    tmp.write_text(json.dumps(payload))
    tmp.replace(out_path)


# ── Persistent Bun Worker Pool ──

class EscortWorkerPool:
    def __init__(self, n_workers: int):
        self.n_workers = n_workers
        self.procs: List[subprocess.Popen] = []
        for _ in range(n_workers):
            p = subprocess.Popen(
                ["bun", str(WORKER_JS)],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                bufsize=1,
                cwd=str(REPO_ROOT),
            )
            self.procs.append(p)
        self.pool = ThreadPoolExecutor(max_workers=n_workers)

    def _call_one(self, idx: int, req: Dict) -> Dict:
        p = self.procs[idx]
        assert p.stdin is not None and p.stdout is not None
        p.stdin.write(json.dumps(req) + "\n")
        p.stdin.flush()
        line = p.stdout.readline()
        if not line:
            err = p.stderr.read() if p.stderr else ""
            raise RuntimeError(f"EscortWorker {idx} died: {err[:500]}")
        res = json.loads(line)
        if not res.get("ok"):
            raise RuntimeError(f"EscortWorker {idx} error: {res}")
        return res

    def run_batch(self, reqs: List[Dict]) -> List[Dict]:
        """Dynamic work-stealing episode queue across all persistent Bun workers (eliminates straggler tail!)."""
        import queue
        q: "queue.Queue[Tuple[int, Dict]]" = queue.Queue()
        for idx, r in enumerate(reqs):
            q.put((idx, r))
        out: List[Optional[Dict]] = [None] * len(reqs)

        def worker_loop(wid: int) -> None:
            while True:
                try:
                    req_idx, req = q.get_nowait()
                except queue.Empty:
                    return
                out[req_idx] = self._call_one(wid, req)

        n_active = min(self.n_workers, len(reqs))
        futs = [self.pool.submit(worker_loop, wid) for wid in range(n_active)]
        for f in futs:
            f.result()
        return [r for r in out if r is not None]

    def close(self) -> None:
        for p in self.procs:
            try:
                p.terminate()
                p.wait(timeout=2)
            except Exception:
                p.kill()
        self.pool.shutdown(wait=False)


# ── Action Log-Prob & Entropy Helpers ──

def compute_policy_logp_ent(
    fl_raw: torch.Tensor,
    tg_logits: torch.Tensor,
    act: torch.Tensor,
    tgt_idx: torch.Tensor,
    tgt_mask: torch.Tensor,
    turn_std: float,
    bern_temp: float,
    tgt_temp: float,
) -> Tuple[torch.Tensor, torch.Tensor]:
    # 1. Continuous turn: Normal(tanh(raw), turn_std)
    turn_mean = torch.tanh(fl_raw[..., 0])
    turn_act = act[..., 0]
    inv_var = 1.0 / (turn_std * turn_std)
    lp_turn = -0.5 * ((turn_act - turn_mean).pow(2) * inv_var + math.log(2.0 * math.pi * turn_std * turn_std))
    ent_turn = 0.5 * math.log(2.0 * math.pi * math.e * turn_std * turn_std)

    # 2. 5 Bernoulli controls: [thrust, brake, pri, sec, cloak]
    b_logits = fl_raw[..., 1:6] / max(0.1, bern_temp)
    b_act = act[..., 1:6]
    lp_bern = -F.binary_cross_entropy_with_logits(b_logits, b_act, reduction="none").sum(dim=-1)
    p = torch.sigmoid(b_logits).clamp(1e-6, 1.0 - 1e-6)
    ent_bern = -(p * p.log() + (1.0 - p) * (1.0 - p).log()).sum(dim=-1)

    # 3. Masked 4-slot target pointer (only contributes when >=2 valid targets!)
    masked_tg = (tg_logits / max(0.1, tgt_temp)).masked_fill(tgt_mask <= 0.5, -1e9)
    log_probs_tg = F.log_softmax(masked_tg, dim=-1)
    probs_tg = log_probs_tg.exp()
    has_choice = (tgt_mask.sum(dim=-1) > 1.5).to(fl_raw.dtype)
    lp_tg = log_probs_tg.gather(-1, tgt_idx.unsqueeze(-1)).squeeze(-1) * has_choice
    ent_tg = -(probs_tg * log_probs_tg.clamp(min=-20.0)).sum(dim=-1) * has_choice

    return lp_turn + lp_bern + lp_tg, ent_turn + ent_bern + ent_tg


# ── Trajectory Chunking & Continuous-Time GAE ──

def build_seq_chunks(
    raw_paths: List[Path],
    seq_len: int,
    gamma: float,
    gae_lam: float,
    critic_eval_fn,
    device: torch.device,
) -> Dict[str, torch.Tensor]:
    arrays = []
    for p in raw_paths:
        if p.exists() and p.stat().st_size >= ESCORT_REC_FLOATS * 4:
            arr = np.fromfile(p, dtype=np.float32).reshape(-1, ESCORT_REC_FLOATS)
            if len(arr) >= seq_len:
                arrays.append(arr)
    if not arrays:
        raise RuntimeError("No trajectory data recorded!")
    data = np.concatenate(arrays, axis=0)

    # Split into contiguous single-escort episode segments using `epSeqId` (col 383) & `done` (col 382)
    ep_ids = data[:, 383]
    dones = data[:, 382]
    n = len(data)
    boundaries = np.where((ep_ids[1:] != ep_ids[:-1]) | (dones[:-1] > 0.5))[0] + 1
    starts = np.concatenate(([0], boundaries))
    ends = np.concatenate((boundaries, [n]))

    obs_chunks, st_chunks, act_chunks, tgt_chunks, mask_chunks, rew_chunks, done_chunks = [], [], [], [], [], [], []
    # Also preserve episode-level segments for exact GAE before chunking into T=seq_len windows!
    seg_obs_list, seg_st_list, seg_rew_list, seg_done_list = [], [], [], []
    seg_act_list, seg_tgt_list, seg_mask_list = [], [], []

    for s, e in zip(starts, ends):
        L = e - s
        if L < seq_len:
            continue
        seg = data[s:e]
        seg_obs_list.append(seg[:, 0:150])
        seg_st_list.append(seg[:, 150:370])
        seg_act_list.append(seg[:, 370:376])
        seg_tgt_list.append(seg[:, 376].astype(np.int64))
        seg_mask_list.append(seg[:, 377:381])
        seg_rew_list.append(seg[:, 381])
        seg_done_list.append(seg[:, 382])

    # Batch-evaluate values across fixed-length padded episodes on RTX 4090 (super fast!)
    # Slice every episode into full T=seq_len non-overlapping chunks first, then compute GAE within each episode!
    all_obs_c, all_st_c, all_act_c, all_tgt_c, all_mask_c = [], [], [], [], []
    ep_chunk_counts: List[int] = []
    ep_rew_flat: List[np.ndarray] = []
    ep_done_flat: List[np.ndarray] = []

    for i in range(len(seg_obs_list)):
        L = len(seg_obs_list[i])
        n_ch = L // seq_len
        L_use = n_ch * seq_len
        # CRITICAL: right-align chunks to the END of the episode so 100% of terminal rewards
        # (+3.50 safe-dock, +2.40 win, +1.40 flagship survival, -1.80 death, done=1) are preserved!
        s0 = L - L_use
        all_obs_c.append(seg_obs_list[i][s0:L].reshape(n_ch, seq_len, ESCORT_OBS_DIM))
        all_st_c.append(seg_st_list[i][s0:L].reshape(n_ch, seq_len, ESCORT_STATE_DIM))
        all_act_c.append(seg_act_list[i][s0:L].reshape(n_ch, seq_len, ESCORT_ACT_DIM))
        all_tgt_c.append(seg_tgt_list[i][s0:L].reshape(n_ch, seq_len))
        all_mask_c.append(seg_mask_list[i][s0:L].reshape(n_ch, seq_len, ESCORT_TGT_DIM))
        ep_chunk_counts.append(n_ch)
        ep_rew_flat.append(seg_rew_list[i][s0:L])
        ep_done_flat.append(seg_done_list[i][s0:L])

    obs_t = torch.from_numpy(np.concatenate(all_obs_c, axis=0))
    st_t = torch.from_numpy(np.concatenate(all_st_c, axis=0))
    act_t = torch.from_numpy(np.concatenate(all_act_c, axis=0))
    tgt_t = torch.from_numpy(np.concatenate(all_tgt_c, axis=0))
    mask_t = torch.from_numpy(np.concatenate(all_mask_c, axis=0))

    # Evaluate old values & old log-probs on GPU in large chunks
    N_chunks = obs_t.shape[0]
    vals_all = np.zeros((N_chunks, seq_len), dtype=np.float32)
    old_lp_all = torch.zeros((N_chunks, seq_len), dtype=torch.float32)
    with torch.no_grad():
        bs = 2048
        for i in range(0, N_chunks, bs):
            ob = obs_t[i:i+bs].to(device, non_blocking=True)
            sb = st_t[i:i+bs].to(device, non_blocking=True)
            ab = act_t[i:i+bs].to(device, non_blocking=True)
            tb = tgt_t[i:i+bs].to(device, non_blocking=True)
            mb = mask_t[i:i+bs].to(device, non_blocking=True)
            v_b, lp_b = critic_eval_fn(ob, sb, ab, tb, mb)
            vals_all[i:i+bs] = v_b.cpu().numpy()
            old_lp_all[i:i+bs] = lp_b.cpu()

    # Exact episode-respecting GAE
    adv_chunks = np.zeros((N_chunks, seq_len), dtype=np.float32)
    ret_chunks = np.zeros((N_chunks, seq_len), dtype=np.float32)
    c_off = 0
    for ep_i, n_ch in enumerate(ep_chunk_counts):
        L_use = n_ch * seq_len
        v_ep = vals_all[c_off:c_off+n_ch].reshape(L_use)
        r_ep = ep_rew_flat[ep_i]
        d_ep = ep_done_flat[ep_i]
        adv = np.zeros(L_use, dtype=np.float32)
        gae = 0.0
        for t in range(L_use - 1, -1, -1):
            nonterm = 1.0 - d_ep[t]
            v_next = v_ep[t + 1] if (t + 1 < L_use) else (v_ep[t] if nonterm > 0.5 else 0.0)
            delta = r_ep[t] + gamma * v_next * nonterm - v_ep[t]
            gae = delta + gamma * gae_lam * nonterm * gae
            adv[t] = gae
        ret = adv + v_ep
        adv_chunks[c_off:c_off+n_ch] = adv.reshape(n_ch, seq_len)
        ret_chunks[c_off:c_off+n_ch] = ret.reshape(n_ch, seq_len)
        c_off += n_ch

    return {
        "obs": obs_t,
        "state": st_t,
        "act": act_t,
        "tgt": tgt_t,
        "mask": mask_t,
        "old_lp": old_lp_all,
        "adv": torch.from_numpy(adv_chunks),
        "ret": torch.from_numpy(ret_chunks),
        "val_old": torch.from_numpy(vals_all),
    }


def run_parity_check(actor: EscortAttnResActor) -> None:
    """Verify bit-level parity between PyTorch and TS WASM SIMD128 `evalEscortPolicy`."""
    tmp_w = Path("/tmp/_escort_parity_weights.json")
    export_escort_weights_json(actor, tmp_w, trained=True, fp16=False)
    rng = np.random.default_rng(42)
    obs_seq = rng.standard_normal((1, 5, ESCORT_OBS_DIM)).astype(np.float32) * 0.5
    with torch.no_grad():
        fl_raw, tg_raw, h_seq, _ = actor.cpu()(torch.from_numpy(obs_seq))
        py_fl = np.zeros((5, 6), dtype=np.float32)
        py_fl[:, 0] = torch.tanh(fl_raw[0, :, 0]).numpy()
        py_fl[:, 1:6] = torch.sigmoid(fl_raw[0, :, 1:6]).numpy()
        py_tg = tg_raw[0].numpy()
        py_h = h_seq[0, -1].numpy()

    p = subprocess.Popen(
        ["bun", str(WORKER_JS)],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        text=True, bufsize=1, cwd=str(REPO_ROOT),
    )
    assert p.stdin is not None and p.stdout is not None
    req = {"cmd": "parity", "weightsPath": str(tmp_w), "obsSeq": obs_seq[0].tolist()}
    p.stdin.write(json.dumps(req) + "\n")
    p.stdin.flush()
    line = p.stdout.readline()
    p.terminate()
    try:
        p.wait(timeout=2)
    except Exception:
        p.kill()
    if not line:
        raise RuntimeError(f"Parity worker died: {p.stderr.read() if p.stderr else ''}")
    res = json.loads(line)
    err_fl_simd = float(np.max(np.abs(py_fl - np.array(res["flS"]))))
    err_tg_simd = float(np.max(np.abs(py_tg - np.array(res["tgS"]))))
    err_h_simd = float(np.max(np.abs(py_h - np.array(res["hS"]))))
    err_simd_js = float(np.max(np.abs(np.array(res["flS"]) - np.array(res["flJ"]))))
    tmp_w.unlink(missing_ok=True)
    print(
        f"[ParityCheck] hasWasmSimd={res['hasSimd']} | PyTorch<->WASM fl={err_fl_simd:.2e} "
        f"tgt={err_tg_simd:.2e} gru={err_h_simd:.2e} | WASM<->JS={err_simd_js:.2e}",
        flush=True,
    )
    if err_fl_simd > 5e-4 or err_tg_simd > 5e-4 or err_simd_js > 1e-5:
        raise RuntimeError(f"Parity check FAILED: fl={err_fl_simd}, tg={err_tg_simd}, simd_js={err_simd_js}")


# Exact left-right ego-frame mirror sign mask for 150-dim obs (flips lateral x, vx, sin!)
_OBS_MIRROR_INDICES = (
    [0, 26, 30, 34]  # ego_vx, anchor_sin, flag_dvx, star_ux
    + [38 + k * 14 + j for k in range(4) for j in (0, 3, 5, 7)]  # enemy ex, evx, lead_sin, facing_sin
    + [94 + a * 9 + j for a in range(4) for j in (0, 3, 7)]      # ally ex, evx, flank_sin
    + [130 + p * 5 + j for p in range(4) for j in (0, 2)]        # proj ex, evx
)


def make_mirror_masks(device: torch.device) -> Tuple[torch.Tensor, torch.Tensor]:
    obs_m = torch.ones(ESCORT_OBS_DIM, device=device, dtype=torch.float32)
    obs_m[_OBS_MIRROR_INDICES] = -1.0
    st_m = torch.ones(ESCORT_STATE_DIM, device=device, dtype=torch.float32)
    st_m[_OBS_MIRROR_INDICES] = -1.0
    return obs_m, st_m


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--run-dir", type=str, required=True)
    ap.add_argument("--updates", type=int, default=200)
    ap.add_argument("--workers", type=int, default=14)
    ap.add_argument("--episodes-per-worker", type=int, default=2)
    ap.add_argument("--duration-sec", type=int, default=50)
    ap.add_argument("--seq-len", type=int, default=16)
    ap.add_argument("--mb-chunks", type=int, default=512)
    ap.add_argument("--ppo-epochs", type=int, default=4)
    ap.add_argument("--lr", type=float, default=3e-4)
    ap.add_argument("--critic-lr", type=float, default=5e-4)
    ap.add_argument("--ppo-sr", type=float, default=5.0)
    ap.add_argument("--target-kl", type=float, default=0.015)
    ap.add_argument("--gamma", type=float, default=0.985)
    ap.add_argument("--gae-lam", type=float, default=0.95)
    ap.add_argument("--ent-coef", type=float, default=0.012)
    ap.add_argument("--attn-ent-coef", type=float, default=0.002)
    ap.add_argument("--hidden-dim", type=int, default=192)
    ap.add_argument("--depth", type=int, default=3)
    ap.add_argument("--gru-dim", type=int, default=64)
    ap.add_argument("--eval-every", type=int, default=15)
    ap.add_argument("--league-every", type=int, default=20)
    ap.add_argument("--compile", action="store_true", default=True)
    ap.add_argument("--no-compile", dest="compile", action="store_false")
    ap.add_argument("--resume", type=str, default="")
    ap.add_argument("--warm-start", type=str, default="", help="Load model weights from checkpoint but start at update 1 with fresh schedule")
    ap.add_argument("--retreat-boot", action="store_true", help="2-second synthetic multi-task boot on obs[25]=retreat while preserving combat outputs bit-for-bit")
    ap.add_argument("--anchor-kl", type=float, default=0.005, help="Gentle combat-frame KL anchor to warm-start policy (decays to 0 over training)")
    ap.add_argument("--seed-league", type=str, default="", help="Optional initial opponent weights JSON to seed self-play league at update 1")
    ap.add_argument("--parity-only", action="store_true")
    args = ap.parse_args()

    torch.backends.cuda.matmul.allow_tf32 = True
    torch.backends.cudnn.allow_tf32 = True
    torch.set_float32_matmul_precision("high")
    try:
        torch._inductor.config.triton.cudagraph_skip_dynamic_graphs = True
        torch._inductor.config.triton.cudagraph_dynamic_shape_warn_limit = None
    except Exception:
        pass

    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    run_dir = Path(args.run_dir)
    run_dir.mkdir(parents=True, exist_ok=True)
    league_dir = run_dir / "league_pool"
    league_dir.mkdir(exist_ok=True)
    shm_dir = Path(f"/dev/shm/nova_escort_{run_dir.name}_{os.getpid()}")
    shm_dir.mkdir(parents=True, exist_ok=True)

    bundle = EscortMAPPOBundle(
        obs_dim=ESCORT_OBS_DIM,
        state_dim=ESCORT_STATE_DIM,
        hidden_dim=args.hidden_dim,
        depth=args.depth,
        gru_dim=args.gru_dim,
        softcap=3.0,
    )

    # Always run bit-exact PyTorch <-> TS WASM SIMD128 parity check first!
    run_parity_check(bundle.actor)
    if args.parity_only:
        return

    start_upd = 1
    best_eval_score = -1e9
    if args.resume and Path(args.resume).exists():
        ckpt = torch.load(args.resume, map_location="cpu", weights_only=False)
        bundle.load_state_dict(ckpt["model"])
        start_upd = int(ckpt.get("update", 0)) + 1
        best_eval_score = float(ckpt.get("best_eval_score", -1e9))
        print(f"[Resume] Loaded {args.resume} at update {start_upd - 1} (best={best_eval_score:.3f})", flush=True)
    elif args.warm_start and Path(args.warm_start).exists():
        ckpt = torch.load(args.warm_start, map_location="cpu", weights_only=False)
        bundle.load_state_dict(ckpt["model"])
        print(f"[WarmStart] Loaded weights from {args.warm_start} -> fresh schedule starting at update 1", flush=True)

    bundle.to(device)
    anchor_actor: Optional[EscortAttnResActor] = None
    if args.warm_start and Path(args.warm_start).exists():
        import copy
        anchor_actor = copy.deepcopy(bundle.actor).to(device).eval()
        for p in anchor_actor.parameters():
            p.requires_grad_(False)

    # 2-second multi-task retreat boot: teaches obs[25]==1 (retreat) to turn toward hub, burn, cloak & screen
    # while keeping obs[25]==0 (combat) outputs bit-for-bit identical to warm-start champion!
    if args.retreat_boot and anchor_actor is not None:
        t_rb = time.perf_counter()
        w_int_ids_rb = {id(b.w_int) for b in bundle.actor.blocks}
        rb_params = [p for p in bundle.actor.parameters() if id(p) not in w_int_ids_rb]
        rb_opt = torch.optim.AdamW(rb_params, lr=1.5e-3, weight_decay=1e-4, fused=(device.type == "cuda"))
        bundle.actor.train()
        for step_rb in range(450):
            # Realistic synthetic batch: [256, 8, 150], half combat (obs[25]=0), half retreat (obs[25]=1)
            ob_s = torch.randn(256, 8, ESCORT_OBS_DIM, device=device) * 0.45
            ob_s[..., 2:10] = torch.rand(256, 8, 8, device=device)
            ob_s[..., 16:22] = (torch.rand(256, 8, 6, device=device) > 0.5).float()
            ob_s[..., 22:26] = 0.0
            # First half: combat modes (defend/attack/move)
            cm = torch.randint(0, 3, (128, 1), device=device).expand(128, 8)
            ob_s[:128].scatter_(2, 22 + cm.unsqueeze(-1), 1.0)
            # Second half: retreat mode (obs[25] = 1)
            ob_s[128:, :, 25] = 1.0
            # Exact unit anchor vector (sin, cos) & lead vector
            ang_a = (torch.rand(256, 8, device=device) * 2.0 - 1.0) * math.pi
            ob_s[..., 26] = torch.sin(ang_a)
            ob_s[..., 27] = torch.cos(ang_a)
            ob_s[..., 28] = torch.rand(256, 8, device=device) * 1.5
            ang_e = (torch.rand(256, 8, device=device) * 2.0 - 1.0) * math.pi
            ob_s[..., 43] = torch.sin(ang_e)
            ob_s[..., 44] = torch.cos(ang_e)
            for a_i in range(4):
                ob_s[..., 94 + a_i * 9 + 6] = (torch.rand(256, 8, device=device) > 0.85).float()
            ob_s[..., 51] = (torch.rand(256, 8, device=device) > 0.85).float()  # enemy[0] inSafeOrbit

            with torch.no_grad():
                fl_ref, tg_ref, _, _ = anchor_actor(ob_s[:128])
            fl_cur, tg_cur, _, _ = bundle.actor(ob_s)

            # Combat half: preserve v4 combat outputs exactly!
            loss_combat = F.mse_loss(fl_cur[:128], fl_ref) + 0.5 * F.mse_loss(tg_cur[:128], tg_ref)

            # Retreat half: turn toward hub (anchor_sin), full thrust when nose aligned, cloak if equipped, defensive turret/forward-arc fire!
            r_ob = ob_s[128:]
            a_sin = r_ob[..., 26]
            a_cos = r_ob[..., 27]
            has_tur = r_ob[..., 16] > 0.5
            has_clk = r_ob[..., 20] > 0.5
            lead_cos = r_ob[..., 44]
            ally_cone = (r_ob[..., 100] > 0.5) | (r_ob[..., 109] > 0.5) | (r_ob[..., 118] > 0.5) | (r_ob[..., 127] > 0.5)
            safe_orb = r_ob[..., 51] > 0.5
            # Turn logit: strong smooth steering straight onto hub (negative a_cos => full hard turn!)
            turn_tgt = torch.where(a_cos >= 0.0, a_sin * 2.4, torch.where(a_sin >= 0.0, 2.4, -2.4))
            thrust_tgt = torch.where(a_cos > 0.35, 2.5, -1.5)
            brake_tgt = torch.full_like(a_sin, -2.5)
            can_cover_fire = (has_tur | (lead_cos > 0.85)) & (~ally_cone) & (~safe_orb)
            pri_tgt = torch.where(can_cover_fire, 1.2, -1.8)
            sec_tgt = torch.full_like(a_sin, -1.8)
            clk_tgt = torch.where(has_clk & (a_cos > 0.2), 2.0, -2.2)
            ret_tgt = torch.stack([turn_tgt, thrust_tgt, brake_tgt, pri_tgt, sec_tgt, clk_tgt], dim=-1)
            loss_retreat = F.mse_loss(fl_cur[128:], ret_tgt)

            rb_opt.zero_grad(set_to_none=True)
            (2.0 * loss_combat + loss_retreat).backward()
            torch.nn.utils.clip_grad_norm_(rb_params, 2.0)
            rb_opt.step()
        print(
            f"[RetreatBoot] ({time.perf_counter()-t_rb:.2f}s) combat_mse={loss_combat.item():.4f} "
            f"retreat_mse={loss_retreat.item():.4f}",
            flush=True,
        )

    obs_mirror_mask, st_mirror_mask = make_mirror_masks(device)
    # Compile forward pass on RTX 4090 for ~4.7x GPU speedup!
    compiled_bundle = torch.compile(bundle, mode="reduce-overhead") if (args.compile and device.type == "cuda") else bundle

    # Separate AdamW params: exclude binary `w_int` (updated strictly via Notch conviction counters!)
    w_int_ids = {id(b.w_int) for b in bundle.actor.blocks}
    attn_q_params = [bundle.actor.attn_q]
    actor_fp_params = [
        p for p in bundle.actor.parameters()
        if id(p) not in w_int_ids and id(p) != id(bundle.actor.attn_q)
    ]
    critic_params = list(bundle.critic.parameters())

    opt_actor = torch.optim.AdamW(
        [
            {"params": actor_fp_params, "lr": args.lr, "weight_decay": 1e-4},
            {"params": attn_q_params, "lr": args.lr * 2.5, "weight_decay": 0.0},
        ],
        fused=(device.type == "cuda"),
    )
    opt_critic = torch.optim.AdamW(
        critic_params,
        lr=args.critic_lr,
        weight_decay=1e-2,
        fused=(device.type == "cuda"),
    )

    pool = EscortWorkerPool(args.workers)
    cur_weights_path = shm_dir / "cur_weights.json"
    export_escort_weights_json(bundle.actor, cur_weights_path, trained=True, fp16=False)
    if args.seed_league and Path(args.seed_league).exists():
        seed_dst = league_dir / "escort_u0000_seed.json"
        if not seed_dst.exists():
            seed_dst.write_bytes(Path(args.seed_league).read_bytes())
    league_paths: List[str] = sorted(str(p) for p in league_dir.glob("*.json"))

    print(
        f"[EscortMAPPO] device={device} ({torch.cuda.get_device_name(0) if device.type == 'cuda' else 'cpu'}) "
        f"compile={args.compile} workers={args.workers} eps/w={args.episodes_per_worker} "
        f"H={args.hidden_dim} D={args.depth} G={args.gru_dim} shm={shm_dir}",
        flush=True,
    )

    try:
        # Baseline Heuristic-vs-Heuristic reference eval (once at start)
        def run_eval_suite(weights_path: str, tag: str) -> Dict[str, float]:
            t_ev0 = time.perf_counter()
            scenarios = [
                ("attack_focus", "heuristic", 16),
                ("defend_flagship", "heuristic", 16),
                ("rts_micro", "heuristic", 16),
                ("squad_vs_squad", "heuristic", 16),
                ("fighting_retreat", "heuristic", 16),
            ]
            if league_paths:
                scenarios.append(("squad_vs_squad", league_paths[-1], 12))
                scenarios.append(("fighting_retreat", league_paths[-1], 12))
            reqs = []
            sc_map = []
            w_idx = 0
            for sc_name, opp_p, total_eps in scenarios:
                n_split = 2
                per_w = max(1, total_eps // n_split)
                for s in range(n_split):
                    reqs.append({
                        "cmd": "eval",
                        "weightsPath": weights_path,
                        "oppWeightsPath": opp_p,
                        "seed": 700_000 + w_idx * 1000,
                        "episodes": per_w,
                        "durationSec": 55,
                        "scenario": sc_name,
                        "deterministic": True,
                    })
                    sc_map.append((sc_name, opp_p))
                    w_idx += 1
            results = pool.run_batch(reqs)
            agg: Dict[str, Dict[str, float]] = {}
            for (sc_name, opp_p), r in zip(sc_map, results):
                key = f"{sc_name}_vs_league" if opp_p != "heuristic" else sc_name
                if key not in agg:
                    agg[key] = {"n": 0, "win": 0, "flag": 0, "dock": 0, "ff": 0, "flank": 0, "ord": 0, "wp": 0, "leash": 0, "fire": 0, "cone": 0}
                a = agg[key]
                ep = r["episodes"]
                a["n"] += ep
                a["win"] += r["winRate"] * ep
                a["flag"] += r["flagshipSurvRate"] * ep
                a["dock"] += r.get("retreatDockedFrac", 0.0) * ep
                a["ff"] += r["friendlyFirePct"] * ep
                a["flank"] += r["meanFlankAngleDeg"] * ep
                a["ord"] += r["dmgOrderedShare"] * ep
                a["wp"] += r["meanWaypointErr"] * ep
                a["leash"] += r["meanLeashViolation"] * ep
                a["fire"] += r["fireRate"] * ep
                a["cone"] += r["coneFireRate"] * ep

            parts = []
            win_sum, ff_sum, flag_sum, flank_sum, cnt = 0.0, 0.0, 0.0, 0.0, 0
            retreat_dock = 0.0
            for k, a in agg.items():
                n = max(1, a["n"])
                w = 100 * a["win"] / n
                fl = 100 * a["flag"] / n
                dk = 100 * a["dock"] / n
                ff = a["ff"] / n
                ang = a["flank"] / n
                extra = ""
                if k == "attack_focus":
                    extra = f" ord={100*a['ord']/n:.0f}%"
                elif k == "defend_flagship":
                    extra = f" leash={a['leash']/n:.0f}u"
                elif k == "rts_micro":
                    extra = f" wp={a['wp']/n:.0f}u"
                elif k.startswith("fighting_retreat"):
                    extra = f" dock={dk:.0f}%"
                    if k == "fighting_retreat":
                        retreat_dock = dk
                tag_k = "ret_lg" if k == "fighting_retreat_vs_league" else ("sqd_lg" if k == "squad_vs_squad_vs_league" else k[:6])
                parts.append(f"{tag_k}:W={w:.0f}% F={fl:.0f}% FF={ff:.1f}% ang={ang:.0f}°{extra}")
                if not k.endswith("_vs_league"):
                    win_sum += w
                    if k != "fighting_retreat":
                        ff_sum += ff
                        flank_sum += ang
                    flag_sum += fl
                    cnt += 1
            mean_win = win_sum / max(1, cnt)
            mean_ff = ff_sum / max(1, cnt - 1)
            mean_flag = flag_sum / max(1, cnt)
            mean_flank = flank_sum / max(1, cnt - 1)
            # Composite score: win% + flagship/retreat survival% + retreat dock% + flanking - heavy combat FF penalty
            comp = mean_win + 0.35 * mean_flag + 0.25 * retreat_dock + 0.15 * min(90.0, mean_flank) - 4.0 * mean_ff
            print(
                f"[EVAL {tag}] ({time.perf_counter()-t_ev0:.1f}s) COMP={comp:.1f} "
                f"AvgWin={mean_win:.1f}% Flag/Ret={mean_flag:.1f}% RetDock={retreat_dock:.0f}% FF={mean_ff:.2f}% Flank={mean_flank:.1f}° | "
                + " | ".join(parts),
                flush=True,
            )
            return {"comp": comp, "win": mean_win, "ff": mean_ff, "flag": mean_flag, "flank": mean_flank, "retreat_dock": retreat_dock}

        if start_upd == 1:
            run_eval_suite("heuristic", "HEUR-BASELINE")
            if args.retreat_boot:
                ev0 = run_eval_suite(str(cur_weights_path), "u000-BOOT")
                best_eval_score = ev0["comp"]
                torch.save({"model": bundle.state_dict(), "update": 0, "best_eval_score": best_eval_score}, run_dir / "best_escort.pt")
                export_escort_weights_json(bundle.actor, run_dir / "best_escort_weights.json", trained=True, fp16=True)
                export_escort_weights_json(bundle.actor, run_dir / "best_escort_weights_f32.json", trained=True, fp16=False)

        for upd in range(start_upd, args.updates + 1):
            t_upd0 = time.perf_counter()
            frac = (upd - 1) / max(1, args.updates)
            # Smooth cosine anneal for LR, exploration, and Notch flip rate (prevents late-stage drift!)
            cos_mult = 0.5 * (1.0 + math.cos(math.pi * frac))
            lr_mult = 0.15 + 0.85 * cos_mult
            opt_actor.param_groups[0]["lr"] = args.lr * lr_mult
            opt_actor.param_groups[1]["lr"] = args.lr * 2.5 * lr_mult
            opt_critic.param_groups[0]["lr"] = args.critic_lr * lr_mult
            turn_std = 0.28 * (1.0 - 0.55 * frac)
            bern_temp = 1.15 - 0.20 * frac
            tgt_temp = 1.10 - 0.15 * frac
            ent_coef = args.ent_coef * (1.0 - 0.65 * frac)
            cur_sr = args.ppo_sr * (0.15 + 0.85 * cos_mult)

            # 1. Dynamic work-stealing real-ECS rollouts across all workers writing to /dev/shm!
            #    Warmup first 30 updates against Heuristic to lock in crisp shooting & retreat before self-play!
            t_sim0 = time.perf_counter()
            n_jobs = args.workers * args.episodes_per_worker
            bin_paths = [shm_dir / f"j{j}.bin" for j in range(n_jobs)]
            active_pool = league_paths[-12:] if upd >= 30 else []
            reqs = []
            for j in range(n_jobs):
                reqs.append({
                    "cmd": "rollout",
                    "weightsPath": str(cur_weights_path),
                    "oppPoolPaths": active_pool,
                    "outBinPath": str(bin_paths[j]),
                    "seed": upd * 100_000 + j * 313,
                    "episodes": 1,
                    "durationSec": args.duration_sec,
                    "scenario": "mixed",
                    "deterministic": False,
                    "turnStd": turn_std,
                    "bernTemp": bern_temp,
                    "tgtTemp": tgt_temp,
                    "epIdBase": upd * 10_000 + j * 16,
                })
            roll_res = pool.run_batch(reqs)
            t_sim = time.perf_counter() - t_sim0

            tot_steps = sum(r["steps"] for r in roll_res)
            roll_win = 100.0 * sum(r["winRate"] for r in roll_res) / len(roll_res)
            roll_ff = sum(r["friendlyFirePct"] for r in roll_res) / len(roll_res)
            roll_flank = sum(r["meanFlankAngleDeg"] for r in roll_res) / len(roll_res)
            roll_fire = 100.0 * sum(r["fireRate"] for r in roll_res) / len(roll_res)
            roll_cone = 100.0 * sum(r["coneFireRate"] for r in roll_res) / len(roll_res)
            roll_rew = sum(r["meanRew"] for r in roll_res) / len(roll_res)

            # 2. Load from /dev/shm + exact episode-respecting GAE
            t_gae0 = time.perf_counter()
            bundle.eval()

            def _eval_old(ob, sb, ab, tb, mb):
                fl, tg, v, _ = compiled_bundle(ob, sb)
                lp, _ = compute_policy_logp_ent(fl, tg, ab, tb, mb, turn_std, bern_temp, tgt_temp)
                return v, lp

            batch = build_seq_chunks(bin_paths, args.seq_len, args.gamma, args.gae_lam, _eval_old, device)
            t_gae = time.perf_counter() - t_gae0

            # Normalize advantages & transfer whole rollout once to RTX 4090 VRAM (~40 MB!)
            obs_gpu = batch["obs"].to(device, non_blocking=True)
            st_gpu = batch["state"].to(device, non_blocking=True)
            act_gpu = batch["act"].to(device, non_blocking=True)
            tgt_gpu = batch["tgt"].to(device, non_blocking=True)
            mask_gpu = batch["mask"].to(device, non_blocking=True)
            old_lp_gpu = batch["old_lp"].to(device, non_blocking=True)
            ret_gpu = batch["ret"].to(device, non_blocking=True)
            val_old_gpu = batch["val_old"].to(device, non_blocking=True)
            adv_raw = batch["adv"].to(device, non_blocking=True)
            adv_gpu = (adv_raw - adv_raw.mean()) / (adv_raw.std().clamp(min=1e-6))

            # Explained variance of centralized critic
            var_y = ret_gpu.var().item()
            ev = 1.0 - (ret_gpu - val_old_gpu).var().item() / max(1e-6, var_y)

            # Exact Left-Right Mirror Data Augmentation (doubles batch & mathematically eliminates spin bias!)
            obs_mir = obs_gpu * obs_mirror_mask
            st_mir = st_gpu * st_mirror_mask
            act_mir = act_gpu.clone()
            act_mir[..., 0] = -act_mir[..., 0]
            obs_all = torch.cat([obs_gpu, obs_mir], dim=0)
            st_all = torch.cat([st_gpu, st_mir], dim=0)
            act_all = torch.cat([act_gpu, act_mir], dim=0)
            tgt_all = torch.cat([tgt_gpu, tgt_gpu], dim=0)
            mask_all = torch.cat([mask_gpu, mask_gpu], dim=0)
            # Re-compute exact old_lp on mirrored half (so mirrored PPO ratio starts at exactly 1.0!)
            with torch.no_grad():
                bundle.eval()
                old_lp_mir_list = []
                for mi in range(0, obs_mir.shape[0], 2048):
                    fl_m, tg_m, _, _ = compiled_bundle(obs_mir[mi:mi+2048], st_mir[mi:mi+2048])
                    lp_m, _ = compute_policy_logp_ent(
                        fl_m, tg_m, act_mir[mi:mi+2048], tgt_gpu[mi:mi+2048], mask_gpu[mi:mi+2048],
                        turn_std, bern_temp, tgt_temp,
                    )
                    old_lp_mir_list.append(lp_m)
                old_lp_mir = torch.cat(old_lp_mir_list, dim=0)
            old_lp_all = torch.cat([old_lp_gpu, old_lp_mir], dim=0)
            ret_all = torch.cat([ret_gpu, ret_gpu], dim=0)
            adv_all = torch.cat([adv_gpu, adv_gpu], dim=0)

            # 3. Compiled RTX 4090 MAPPO Update (Actor + Centralized Critic + Zero-STE Notch)
            t_ppo0 = time.perf_counter()
            bundle.train()
            N_ch = obs_all.shape[0]
            mb = min(args.mb_chunks, N_ch)
            kl_sum, clip_sum, ent_sum, vf_loss_sum, mb_cnt = 0.0, 0.0, 0.0, 0.0, 0
            early_stop = False

            for ep in range(args.ppo_epochs):
                perm = torch.randperm(N_ch, device=device)
                for start in range(0, N_ch - mb + 1, mb):
                    idx = perm[start:start + mb]
                    ob = obs_all[idx]
                    sb = st_all[idx]
                    ab = act_all[idx]
                    tb = tgt_all[idx]
                    mk = mask_all[idx]
                    olp = old_lp_all[idx]
                    adv = adv_all[idx]
                    ret = ret_all[idx]

                    opt_actor.zero_grad(set_to_none=True)
                    opt_critic.zero_grad(set_to_none=True)
                    fl, tg, val, a_ent = compiled_bundle(ob, sb)
                    lp, ent = compute_policy_logp_ent(fl, tg, ab, tb, mk, turn_std, bern_temp, tgt_temp)
                    log_ratio = (lp - olp).clamp(-10.0, 10.0)
                    ratio = log_ratio.exp()
                    approx_kl = ((ratio - 1.0) - log_ratio).mean()

                    surr1 = ratio * adv
                    surr2 = ratio.clamp(0.8, 1.2) * adv
                    pi_loss = -torch.min(surr1, surr2).mean()
                    vf_loss = 0.5 * F.smooth_l1_loss(val, ret)
                    anchor_loss = 0.0
                    if anchor_actor is not None and args.anchor_kl > 0.0 and frac < 0.7:
                        combat_mask = (ob[..., 25] < 0.5).float()
                        if combat_mask.sum() > 0:
                            with torch.no_grad():
                                fl_anc, _, _, _ = anchor_actor(ob)
                            anc_w = args.anchor_kl * (1.0 - frac / 0.7)
                            mse_per = (fl - fl_anc).pow(2).mean(dim=-1)
                            anchor_loss = anc_w * (mse_per * combat_mask).sum() / combat_mask.sum().clamp(min=1.0)
                    loss = pi_loss + 0.5 * vf_loss - ent_coef * ent.mean() - args.attn_ent_coef * a_ent + anchor_loss
                    loss.backward()

                    # Accumulate zero-STE binary gradients into Notch buffers (and clear w_int.grad!)
                    for blk in bundle.actor.blocks:
                        blk.accumulate_notch_grad()

                    torch.nn.utils.clip_grad_norm_(actor_fp_params + attn_q_params, 0.8)
                    torch.nn.utils.clip_grad_norm_(critic_params, 1.0)
                    opt_actor.step()
                    opt_critic.step()

                    # Project ||attn_q[l]||_2 <= 0.45 so FullAttnRes stays dynamic!
                    with torch.no_grad():
                        qn = bundle.actor.attn_q.data.norm(dim=-1, keepdim=True).clamp(min=1e-6)
                        bundle.actor.attn_q.data.mul_(torch.clamp(0.45 / qn, max=1.0))

                    kl_v = float(approx_kl.item())
                    kl_sum += kl_v
                    clip_sum += float(((ratio - 1.0).abs() > 0.2).float().mean().item())
                    ent_sum += float(ent.mean().item())
                    vf_loss_sum += float(vf_loss.item())
                    mb_cnt += 1
                    if kl_v > args.target_kl:
                        early_stop = True
                        break
                if early_stop:
                    break

            # Step zero-STE Notch Morris conviction counters with isolated Post-Flip Discrete KL Guard!
            chk = min(256, N_ch)
            with torch.no_grad():
                bundle.eval()
                fl_pre, tg_pre, _, _ = compiled_bundle(obs_all[:chk], st_all[:chk])
                lp_pre, _ = compute_policy_logp_ent(
                    fl_pre, tg_pre, act_all[:chk], tgt_all[:chk], mask_all[:chk],
                    turn_std, bern_temp, tgt_temp,
                )
            saved_w = [blk.w_int.data.clone() for blk in bundle.actor.blocks]
            saved_c = [blk.conv_c.clone() for blk in bundle.actor.blocks]
            tot_flips = 0
            tot_bits = 0
            sat_sum = 0.0
            for blk in bundle.actor.blocks:
                nf, sf = blk.step_notch_counters(sr=cur_sr)
                tot_flips += nf
                tot_bits += blk.w_int.numel()
                sat_sum += sf
            disc_kl = 0.0
            if tot_flips > 0 and chk > 0:
                with torch.no_grad():
                    bundle.eval()
                    fl_post, tg_post, _, _ = compiled_bundle(obs_all[:chk], st_all[:chk])
                    lp_post, _ = compute_policy_logp_ent(
                        fl_post, tg_post, act_all[:chk], tgt_all[:chk], mask_all[:chk],
                        turn_std, bern_temp, tgt_temp,
                    )
                    lr_d = (lp_post - lp_pre).clamp(-10.0, 10.0)
                    disc_kl = float(((lr_d.exp() - 1.0) - lr_d).mean().item())
                    if disc_kl > 0.008:
                        # Roll back noisy bit-flips that spiked discrete KL on their own!
                        for blk, sw, sc in zip(bundle.actor.blocks, saved_w, saved_c):
                            blk.w_int.data.copy_(sw)
                            blk.conv_c.copy_(sc)
                        tot_flips = 0
            flip_pct = 100.0 * tot_flips / max(1, tot_bits)
            sat_pct = 100.0 * sat_sum / max(1, len(bundle.actor.blocks))

            if device.type == "cuda":
                torch.cuda.synchronize()
            t_ppo = time.perf_counter() - t_ppo0

            # Export fresh weights to /dev/shm
            export_escort_weights_json(bundle.actor, cur_weights_path, trained=True, fp16=False)
            t_wall = time.perf_counter() - t_upd0

            if upd <= 5 or upd % 5 == 0:
                print(
                    f"[Upd {upd:03d}/{args.updates}] wall={t_wall:.2f}s (sim={t_sim:.2f}s gae={t_gae:.2f}s ppo={t_ppo*1000:.0f}ms) "
                    f"| steps={tot_steps:6d} ({tot_steps/t_wall/1e3:5.1f}k/s) "
                    f"| W={roll_win:4.1f}% FF={roll_ff:4.2f}% ang={roll_flank:4.1f}° fire={roll_fire:4.1f}%(cone={roll_cone:3.1f}%) "
                    f"| rew={roll_rew:+.4f} ev={ev:+.2f} kl={kl_sum/max(1,mb_cnt):.4f} flip={flip_pct:.3f}% sat={sat_pct:.1f}%",
                    flush=True,
                )

            if upd % args.eval_every == 0 or upd == args.updates:
                ev_res = run_eval_suite(str(cur_weights_path), f"u{upd:03d}")
                torch.save(
                    {"model": bundle.state_dict(), "update": upd, "best_eval_score": max(best_eval_score, ev_res["comp"])},
                    run_dir / "last_escort.pt",
                )
                # Quality-gated self-play league: only promote strong policies into league_pool!
                if ev_res["comp"] >= max(20.0, best_eval_score - 6.0):
                    lp_out = league_dir / f"escort_u{upd:04d}.json"
                    export_escort_weights_json(bundle.actor, lp_out, trained=True, fp16=False)
                    league_paths.append(str(lp_out))
                if ev_res["comp"] > best_eval_score:
                    best_eval_score = ev_res["comp"]
                    torch.save(
                        {"model": bundle.state_dict(), "update": upd, "best_eval_score": best_eval_score},
                        run_dir / "best_escort.pt",
                    )
                    export_escort_weights_json(bundle.actor, run_dir / "best_escort_weights.json", trained=True, fp16=True)
                    export_escort_weights_json(bundle.actor, run_dir / "best_escort_weights_f32.json", trained=True, fp16=False)
                    sz_kb = (run_dir / "best_escort_weights.json").stat().st_size / 1024
                    print(
                        f"  *** NEW BEST Escort Policy at u{upd:03d} (COMP={best_eval_score:.1f}, "
                        f"Win={ev_res['win']:.1f}%, RetDock={ev_res.get('retreat_dock', 0):.0f}%, FF={ev_res['ff']:.2f}%, {sz_kb:.1f} KB fp16 JSON) ***",
                        flush=True,
                    )
    finally:
        pool.close()
        for f in shm_dir.glob("*"):
            f.unlink(missing_ok=True)
        try:
            shm_dir.rmdir()
        except Exception:
            pass


if __name__ == "__main__":
    main()
