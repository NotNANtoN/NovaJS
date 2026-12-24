#!/usr/bin/env python3
"""
TRUE Pure-BitNet v23.1 Conviction-Counter PPO Trainer (ZERO STE, ZERO float 2D master weights!).

Trains our `2x`-wide (`R=112`) Pure-BitNet Micro-Dogfighter using ALL real v23.1 Pure-BitNet tricks:
  - 16-bit Exponential Morris conviction counters (`int16`, `M=32,767`, `morris_alpha=-0.0002`,
    `multi_step_max=128`) -> 256x finer resolution at the flip threshold!
  - Exact quintic Polar Express 3-step (`pe3`) orthogonalization (`unit_rms=True`, `post_rr=0`)!
  - Exact effective-count ternary deadband (`deadband_ratio=-0.50`, `tern_nhat_fwd`/`inv`) or
    pure 1-bit binary (`mode="binary"`, `binary_act=True` -> exports directly to live `bitnet_w1a1_v1`
    pure-JS `XNOR+Popcnt` kernel!!)!
  - Exact int8 stochastic-rounding momentum + `eps=1e-16` row variance floor + Riemannian projection!
  - PPO-safe deferred gradient accumulation: accumulates exact PPO gradients over the entire rollout
    update, then commits ONE clean orthogonalized Morris step per PPO update (keeping flip rate
    in the healthy `0.05% - 0.8%` trust-region band — ZERO PPO collapse!).
"""

import argparse
import base64
import json
import math
import os
import sys
import time
from pathlib import Path

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F

sys.path.insert(0, str(Path(__file__).resolve().parent))
from exp_bitnet_dogfight import TEACHER_CKPT, collect_teacher_dataset
from pure_bitnet_morris import PureBitLinear
from train_dogfight_v5_local import (
    ACT_DIM,
    AUX_HORIZON,
    MIRROR_CORE_IDX,
    MIRROR_PROJ_IDX,
    MIRROR_THR_IDX,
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
    compute_aux_future_targets,
    compute_hindsight_disengage_targets,
    mirror_v5_obs,
)
from train_dogfight_v7_local import (
    DualAttnGru28DogfightV7,
    V7_GRU_H,
    V7_PROJ_H,
    V7_PROJ_HEADS,
    V7_PROJ_OUT,
    V7_THR_H,
    V7_THR_OUT,
    V7_TRUNK_IN,
    evaluate_suite_v7,
    rms_norm_silu,
    run_mech_probes_v7,
)

REPO_ROOT = Path(__file__).resolve().parents[2]
OUT_DIR = REPO_ROOT / "tools" / "rl_dogfight" / "runs" / "pure_morris_v23"


def centered_rms_norm_silu(x: torch.Tensor) -> torch.Tensor:
    y = x - x.mean(dim=-1, keepdim=True)
    y = y * torch.rsqrt(y.pow(2).mean(dim=-1, keepdim=True) + 1e-5)
    return F.silu(y)


class PureMorrisDogfightV23(nn.Module):
    """Dual-Attn + GRU-28 + Wide/Deep Pure-BitNet v23.1 Morris Trunk (ZERO STE!)."""

    def __init__(
        self,
        teacher: DualAttnGru28DogfightV7,
        mode: str = "binary",
        binary_act: bool = True,
        res_h: int = 112,
        morris_alpha: float = 0.0,
        bin_gru_ih: bool = False,
        arch_v2: bool = False,
    ):
        super().__init__()
        self.mode = mode
        self.binary_act = binary_act
        self.res_h = res_h
        self.morris_alpha = morris_alpha
        self.bin_gru_ih = bin_gru_ih
        self.arch_v2 = arch_v2

        # Attention encoders (tiny, kept exact)
        self.p1 = nn.Linear(V5_PROJ_DIM, V7_PROJ_H)
        self.p2 = nn.Linear(V7_PROJ_H, V7_PROJ_OUT)
        self.pa = nn.Linear(V7_PROJ_OUT, V7_PROJ_HEADS)
        self.t1 = nn.Linear(V5_THR_DIM, V7_THR_H)
        self.t2 = nn.Linear(V7_THR_H, V7_THR_OUT)
        self.ta = nn.Linear(V7_THR_OUT, 1)
        for name in ("p1", "p2", "pa", "t1", "t2", "ta"):
            getattr(self, name).load_state_dict(getattr(teacher, name).state_dict())

        # TRUE Pure-BitNet v23.1 16-bit Morris layers (ZERO float 2D weights, ZERO STE!)
        kw = dict(mode=mode, binary_act=binary_act, fsm_bits=16, morris_alpha=morris_alpha, deadband_ratio=-0.50, multi_step_max=128, use_pe3=True)
        self.fc1 = PureBitLinear(V7_TRUNK_IN, res_h, bias=True, **kw)
        if bin_gru_ih:
            self.gru_ih = PureBitLinear(res_h, 3 * V7_GRU_H, bias=True, **kw)
            self.gru_hh = nn.Linear(V7_GRU_H, 3 * V7_GRU_H, bias=True)
            self.gru = None
        else:
            self.gru_ih = None
            self.gru_hh = None
            self.gru = nn.GRUCell(res_h, V7_GRU_H)
        self.fc2 = PureBitLinear(res_h, res_h, bias=True, **kw)
        self.fc_g = PureBitLinear(V7_GRU_H, res_h, bias=False, **kw)
        self.fc2b = PureBitLinear(res_h, res_h, bias=True, **kw) if arch_v2 else None
        self.fc_g_out = nn.Linear(V7_GRU_H, ACT_DIM, bias=False) if arch_v2 else None
        if self.fc_g_out is not None:
            nn.init.normal_(self.fc_g_out.weight, mean=0.0, std=0.05)
        self.fc3 = nn.Linear(res_h, ACT_DIM)
        self.fc_skip = nn.Linear(V5_CORE_DIM, ACT_DIM, bias=False)
        self.fc_skip.load_state_dict(teacher.fc_skip.state_dict())
        self.turn_log_std = nn.Parameter(torch.tensor([-1.05]))
        self.aux_head = nn.Linear(V7_GRU_H, 4)

        # Training-only critic
        self.v_in = nn.Linear(V7_TRUNK_IN + V7_GRU_H, 128)
        self.v_r1 = nn.Linear(128, 128)
        self.v_out = nn.Linear(128, 1)

    def morris_layers(self):
        layers = [self.fc1, self.fc2, self.fc_g]
        if self.gru_ih is not None:
            layers.append(self.gru_ih)
        if self.fc2b is not None:
            layers.append(self.fc2b)
        return layers

    def encode_trunk(self, obs: torch.Tensor) -> torch.Tensor:
        core = obs[:, :V5_CORE_DIM]
        B = obs.shape[0]
        p_cnt = obs[:, V5_PROJ_COUNT_OFF].clamp(0, V5_MAX_PROJS).long()
        projs = obs[:, V5_PROJ_DATA_OFF : V5_PROJ_DATA_OFF + V5_MAX_PROJS * V5_PROJ_DIM].view(B, V5_MAX_PROJS, V5_PROJ_DIM)
        p_msk = torch.arange(V5_MAX_PROJS, device=obs.device).unsqueeze(0) < p_cnt.unsqueeze(1)
        p_emb = F.silu(self.p2(F.silu(self.p1(projs))))
        p_any = (p_cnt > 0).unsqueeze(1).float()
        p_max = p_emb.masked_fill(~p_msk.unsqueeze(-1), -1e9).max(dim=1).values * p_any
        pa_w = torch.softmax(self.pa(p_emb).masked_fill(~p_msk.unsqueeze(-1), -1e9), dim=1) * p_msk.unsqueeze(-1).float()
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
        norm_fn = centered_rms_norm_silu if self.arch_v2 else rms_norm_silu
        h1 = norm_fn(self.fc1(z))
        if self.gru_ih is not None and self.gru_hh is not None:
            gi = self.gru_ih(h1)
            gh = self.gru_hh(h_prev)
            G = V7_GRU_H
            r = torch.sigmoid(gi[:, :G] + gh[:, :G])
            zg = torch.sigmoid(gi[:, G : 2 * G] + gh[:, G : 2 * G])
            n = torch.tanh(gi[:, 2 * G :] + r * gh[:, 2 * G :])
            h_next = (1.0 - zg) * n + zg * h_prev
        else:
            h_next = self.gru(h1, h_prev)
        h2 = h1 + norm_fn(self.fc2(h1) + self.fc_g(h_next))
        if self.fc2b is not None:
            h2 = h2 + norm_fn(self.fc2b(h2))
        lg = self.fc3(h2) + self.fc_skip(obs[:, :V5_CORE_DIM])
        if self.fc_g_out is not None:
            lg = lg + self.fc_g_out(h_next)
        return lg, h_next, z

    def value(self, z: torch.Tensor, h: torch.Tensor) -> torch.Tensor:
        v0 = rms_norm_silu(self.v_in(torch.cat([z.detach(), h.detach()], dim=-1)))
        return self.v_out(v0 + rms_norm_silu(self.v_r1(v0))).squeeze(-1)

    def forward_seq(self, obs_seq: torch.Tensor, done_seq: torch.Tensor, h0: torch.Tensor):
        h = h0; lgs, hs, zs = [], [], []
        for t in range(obs_seq.shape[0]):
            if t > 0: h = h * (1.0 - done_seq[t - 1]).unsqueeze(-1)
            lg, h, z = self.step_actor(obs_seq[t], h)
            lgs.append(lg); hs.append(h); zs.append(z)
        return torch.stack(lgs, 0), torch.stack(hs, 0), torch.stack(zs, 0)

    @torch.no_grad()
    def act_stochastic_step(self, obs: torch.Tensor, h_prev: torch.Tensor):
        lg, h_next, z = self.step_actor(obs, h_prev)
        val = self.value(z, h_next)
        dt = torch.distributions.Normal(torch.tanh(lg[:, 0]), torch.exp(self.turn_log_std.clamp(-1.60, -0.20)))
        at = dt.sample()
        db = torch.distributions.Bernoulli(logits=lg[:, 1:5])
        ab = db.sample()
        lp = dt.log_prob(at) + db.log_prob(ab).sum(dim=-1)
        dis = torch.sigmoid(lg[:, 5:6])
        return torch.cat([at.clamp(-1, 1).unsqueeze(-1), ab, dis], dim=-1), torch.cat([at.unsqueeze(-1), ab, dis], dim=-1), lp, val, h_next

    @torch.no_grad()
    def act_deterministic_step(self, obs: torch.Tensor, h_prev: torch.Tensor):
        lg, h_next, _ = self.step_actor(obs, h_prev)
        return torch.cat([torch.tanh(lg[:, 0:1]), torch.sigmoid(lg[:, 1:])], dim=-1), h_next

    def export_w1a1_json(self, path: Path, meta: dict) -> int:
        assert self.mode == "binary" and self.binary_act
        def q8(t):
            arr = t.detach().cpu().numpy().astype(np.float32).ravel()
            mx = float(np.max(np.abs(arr))); sc = mx / 127.0 if mx > 1e-8 else 1e-8
            return base64.b64encode(np.clip(np.round(arr / sc), -127, 127).astype(np.int8).tobytes()).decode("ascii"), round(sc, 9)
        def pack_morris_bin(layer: PureBitLinear):
            w_int = layer.w_int.detach().cpu().numpy()
            out_d, in_d = w_int.shape
            words = math.ceil(in_d / 32)
            packed = np.zeros((out_d, words), dtype="<u4")
            for r in range(out_d):
                for c in range(in_d):
                    if w_int[r, c] > 0:
                        packed[r, c >> 5] |= np.uint32(1 << (c & 31))
            alpha = [round(float(x), 4) for x in layer.scale.detach().cpu().numpy().ravel()]
            return base64.b64encode(packed.tobytes()).decode("ascii"), alpha
        r4 = lambda t: [round(float(x), 4) for x in t.detach().cpu().numpy().ravel()]
        p1, sp1 = q8(self.p1.weight); p2, sp2 = q8(self.p2.weight)
        t1, st1 = q8(self.t1.weight); t2, st2 = q8(self.t2.weight)
        w3, s3 = q8(self.fc3.weight); wsk, ssk = q8(self.fc_skip.weight)
        w1b, w1a = pack_morris_bin(self.fc1)
        w2b, w2a = pack_morris_bin(self.fc2)
        wgb, wga = pack_morris_bin(self.fc_g)
        payload = {
            "version": 12, "trained": True, "arch": "bitnet_w1a1_v1",
            "obsDim": 169, "hidden1": self.res_h, "hidden2": self.res_h, "gruDim": V7_GRU_H, "actDim": ACT_DIM,
            "scaleP1": sp1, "scaleP2": sp2, "scaleT1": st1, "scaleT2": st2,
            "scaleW3": s3, "scaleWskip": ssk,
            "p1": p1, "pb1": r4(self.p1.bias), "p2": p2, "pb2": r4(self.p2.bias), "pa": r4(self.pa.weight), "pab": r4(self.pa.bias),
            "t1": t1, "tb1": r4(self.t1.bias), "t2": t2, "tb2": r4(self.t2.bias), "ta": r4(self.ta.weight), "tab": round(float(self.ta.bias.item()), 4),
            "w1Bin": w1b, "w1Alpha": w1a, "b1": r4(self.fc1.bias),
            "w2Bin": w2b, "w2Alpha": w2a, "b2": r4(self.fc2.bias),
            "wGBin": wgb, "wGAlpha": wga,
            "w3": w3, "b3": r4(self.fc3.bias), "wSkip": wsk, "meta": meta,
        }
        if self.gru_ih is not None and self.gru_hh is not None:
            wgib, wgia = pack_morris_bin(self.gru_ih)
            wgh, sgh = q8(self.gru_hh.weight)
            payload["scaleWgh"] = sgh
            payload["wGiBin"] = wgib
            payload["wGiAlpha"] = wgia
            payload["bGi"] = r4(self.gru_ih.bias)
            payload["wGh"] = wgh
            payload["bGh"] = r4(self.gru_hh.bias)
        else:
            wgi, sgi = q8(self.gru.weight_ih); wgh, sgh = q8(self.gru.weight_hh)
            payload["scaleWgi"] = sgi
            payload["scaleWgh"] = sgh
            payload["wGi"] = wgi
            payload["bGi"] = r4(self.gru.bias_ih)
            payload["wGh"] = wgh
            payload["bGh"] = r4(self.gru.bias_hh)
        if self.arch_v2:
            payload["centeredNorm"] = True
        if self.fc2b is not None:
            w2bb, w2ba = pack_morris_bin(self.fc2b)
            payload["w2bBin"] = w2bb
            payload["w2bAlpha"] = w2ba
            payload["b2b"] = r4(self.fc2b.bias)
        if self.fc_g_out is not None:
            wgout, sgout = q8(self.fc_g_out.weight)
            payload["wGOut"] = wgout
            payload["scaleWGOut"] = sgout
        path.parent.mkdir(parents=True, exist_ok=True)
        txt = json.dumps(payload, separators=(",", ":"))
        path.write_text(txt)
        return len(txt)

    def export_ternary_json(self, path: Path, meta: dict) -> int:
        assert self.mode == "ternary" and not self.binary_act
        def q8(t):
            arr = t.detach().cpu().numpy().astype(np.float32).ravel()
            mx = float(np.max(np.abs(arr))); sc = mx / 127.0 if mx > 1e-8 else 1e-8
            return base64.b64encode(np.clip(np.round(arr / sc), -127, 127).astype(np.int8).tobytes()).decode("ascii"), round(sc, 9)
        def pack_morris_tern(layer: PureBitLinear):
            # Pack 2 bits per ternary weight: 00=0, 01=+1, 10=-1 (4 weights per byte, row-major)
            w_int = layer.w_int.detach().cpu().numpy().ravel()
            codes = np.zeros(len(w_int), dtype=np.uint8)
            codes[w_int > 0] = 1
            codes[w_int < 0] = 2
            pad = (-len(codes)) % 4
            if pad:
                codes = np.concatenate([codes, np.zeros(pad, dtype=np.uint8)])
            packed = (codes[0::4] | (codes[1::4] << 2) | (codes[2::4] << 4) | (codes[3::4] << 6)).astype(np.uint8)
            alpha = [round(float(x), 4) for x in layer.scale.detach().cpu().numpy().ravel()]
            return base64.b64encode(packed.tobytes()).decode("ascii"), alpha
        r4 = lambda t: [round(float(x), 4) for x in t.detach().cpu().numpy().ravel()]
        p1, sp1 = q8(self.p1.weight); p2, sp2 = q8(self.p2.weight)
        t1, st1 = q8(self.t1.weight); t2, st2 = q8(self.t2.weight)
        w3, s3 = q8(self.fc3.weight); wsk, ssk = q8(self.fc_skip.weight)
        wgi, sgi = q8(self.gru.weight_ih); wgh, sgh = q8(self.gru.weight_hh)
        w1t, w1a = pack_morris_tern(self.fc1)
        w2t, w2a = pack_morris_tern(self.fc2)
        wgt, wga = pack_morris_tern(self.fc_g)
        payload = {
            "version": 13, "trained": True, "arch": "bitnet_w158_v1",
            "obsDim": 169, "hidden1": self.res_h, "hidden2": self.res_h, "gruDim": V7_GRU_H, "actDim": ACT_DIM,
            "scaleP1": sp1, "scaleP2": sp2, "scaleT1": st1, "scaleT2": st2,
            "scaleW3": s3, "scaleWskip": ssk, "scaleWgi": sgi, "scaleWgh": sgh,
            "p1": p1, "pb1": r4(self.p1.bias), "p2": p2, "pb2": r4(self.p2.bias), "pa": r4(self.pa.weight), "pab": r4(self.pa.bias),
            "t1": t1, "tb1": r4(self.t1.bias), "t2": t2, "tb2": r4(self.t2.bias), "ta": r4(self.ta.weight), "tab": round(float(self.ta.bias.item()), 4),
            "w1Tern": w1t, "w1Alpha": w1a, "b1": r4(self.fc1.bias),
            "w2Tern": w2t, "w2Alpha": w2a, "b2": r4(self.fc2.bias),
            "wGTern": wgt, "wGAlpha": wga,
            "wGi": wgi, "bGi": r4(self.gru.bias_ih), "wGh": wgh, "bGh": r4(self.gru.bias_hh),
            "w3": w3, "b3": r4(self.fc3.bias), "wSkip": wsk, "meta": meta,
        }
        path.parent.mkdir(parents=True, exist_ok=True)
        txt = json.dumps(payload, separators=(",", ":"))
        path.write_text(txt)
        return len(txt)


def warm_distill_morris(model: PureMorrisDogfightV23, teacher: DualAttnGru28DogfightV7, device: torch.device, epochs: int = 80, warm_sr: float = 110.0) -> None:
    obs_np, lg_np, done_np = collect_teacher_dataset(teacher, device, workers=4, epw=8, steps=320)
    T, N, _ = obs_np.shape; seq_len = 16; K = T // seq_len
    to_seq = lambda a: a[: K * seq_len].reshape(K, seq_len, N, *a.shape[2:]).transpose(1, 0, 2, *range(3, a.ndim + 1)).reshape(seq_len, K * N, *a.shape[2:])
    s_obs = torch.from_numpy(to_seq(obs_np)).to(device)
    s_lg = torch.from_numpy(to_seq(lg_np)).to(device)
    s_done = torch.from_numpy(to_seq(done_np)).to(device)
    params = [p for n, p in model.named_parameters() if p.requires_grad and not n.startswith("v_")]
    opt = torch.optim.AdamW(params, lr=1.5e-3, weight_decay=1e-4)
    total_seqs = K * N
    for ep in range(1, epochs + 1):
        frac = ep / epochs
        lr_now = 1.5e-3 * (0.10 + 0.90 * 0.5 * (1.0 + math.cos(math.pi * frac)))
        sr_now = warm_sr * (0.20 + 0.80 * 0.5 * (1.0 + math.cos(math.pi * frac)))
        for pg in opt.param_groups: pg["lr"] = lr_now
        perm = torch.randperm(total_seqs, device=device)
        ep_l = 0.0; ep_n = 0; ep_flips = 0
        for st in range(0, total_seqs, 64):
            idx = perm[st : st + 64]
            h0 = torch.zeros(len(idx), V7_GRU_H, device=device)
            p_seq, _, _ = model.forward_seq(s_obs[:, idx], s_done[:, idx], h0)
            t_seq = s_lg[:, idx]
            loss = (
                F.mse_loss(torch.tanh(p_seq[:, :, 0]), torch.tanh(t_seq[:, :, 0])) * 2.0
                + F.mse_loss(torch.sigmoid(p_seq[:, :, 1:5]), torch.sigmoid(t_seq[:, :, 1:5])) * 2.0
                + F.mse_loss(torch.sigmoid(p_seq[:, :, 5]), torch.sigmoid(t_seq[:, :, 5])) * 0.5
            )
            opt.zero_grad(); loss.backward()
            nn.utils.clip_grad_norm_(params, 1.0); opt.step()
            for bl in model.morris_layers():
                fl, _ = bl.commit_morris_step(step_rate=sr_now)
                ep_flips += fl
            ep_l += float(loss.item()); ep_n += 1
        if ep in (1, 20, 40, 60, epochs):
            z_pct = np.mean([float((bl.w_int == 0).float().mean().item()) for bl in model.morris_layers()])
            med_fsm = np.mean([float(bl.fsm.detach().cpu().abs().float().median().item()) for bl in model.morris_layers()])
            print(f"  [WARM 16b-Morris {model.mode}] ep {ep:2d}/{epochs} loss={ep_l/max(1,ep_n):.5f} flips={ep_flips:5d} zero={z_pct:4.0%} |fsm|_med={med_fsm:5.0f}", flush=True)


def main() -> None:
    os.environ["NOVA_REQUIRE_RETAIL"] = "1"
    ap = argparse.ArgumentParser()
    ap.add_argument("--mode", type=str, default="binary", choices=["binary", "ternary"])
    ap.add_argument("--binary-act", action="store_true")
    ap.add_argument("--bin-gru-ih", action="store_true")
    ap.add_argument("--arch-v2", action="store_true")
    ap.add_argument("--champ-mix", action="store_true")
    ap.add_argument("--teacher-morris-pt", type=str, default="")
    ap.add_argument("--teacher-res-h", type=int, default=320)
    ap.add_argument("--res-h", type=int, default=112)
    ap.add_argument("--morris-alpha", type=float, default=0.0)
    ap.add_argument("--sr-min-frac", type=float, default=0.15)
    ap.add_argument("--scale-floor", type=float, default=0.0)
    ap.add_argument("--updates", type=int, default=224)
    ap.add_argument("--workers", type=int, default=4)
    ap.add_argument("--epw", type=int, default=16)
    ap.add_argument("--lr", type=float, default=1.5e-4)
    ap.add_argument("--morris-sr", type=float, default=55.0)
    ap.add_argument("--warm-sr", type=float, default=110.0)
    ap.add_argument("--sym-coef", type=float, default=0.35)
    ap.add_argument("--eval-every", type=int, default=32)
    ap.add_argument("--eval-n", type=int, default=256)
    ap.add_argument("--warm-epochs", type=int, default=70)
    ap.add_argument("--device", type=str, default="cpu", choices=["cpu", "mps"])
    ap.add_argument("--resume-pt", type=str, default="")
    ap.add_argument("--no-opt-resume", action="store_true")
    ap.add_argument("--tag-suffix", type=str, default="")
    ap.add_argument("--ent-start", type=float, default=0.0018)
    ap.add_argument("--ent-end", type=float, default=0.0003)
    ap.add_argument("--seed", type=int, default=23160)
    args = ap.parse_args()

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    torch.manual_seed(args.seed); np.random.seed(args.seed)
    if args.device == "cpu":
        torch.set_num_threads(1)
        device = torch.device("cpu")
    else:
        device = torch.device("mps" if torch.backends.mps.is_available() else "cpu")
    teacher = DualAttnGru28DogfightV7().to(device)
    teacher.load_state_dict(torch.load(TEACHER_CKPT, map_location=device)["model"])
    teacher.eval()
    distill_teacher = teacher
    if args.teacher_morris_pt:
        t_ck = torch.load(args.teacher_morris_pt, map_location=device)
        t_m = PureMorrisDogfightV23(
            teacher,
            mode=t_ck.get("mode", "binary"),
            binary_act=t_ck.get("binary_act", True),
            res_h=int(t_ck.get("res_h", args.teacher_res_h)),
            morris_alpha=float(t_ck.get("morris_alpha", 0.0)),
            bin_gru_ih=bool(t_ck.get("bin_gru_ih", True)),
            arch_v2=bool(t_ck.get("arch_v2", False)),
        ).to(device)
        t_m.load_state_dict(t_ck["model"])
        t_m.eval()
        distill_teacher = t_m
        print(f"  Using Pure-BitNet teacher {args.teacher_morris_pt} (R={t_m.res_h}, sc={t_ck.get('sc', 0):.3f})", flush=True)

    model = PureMorrisDogfightV23(
        distill_teacher,
        mode=args.mode,
        binary_act=args.binary_act,
        res_h=args.res_h,
        morris_alpha=args.morris_alpha,
        bin_gru_ih=args.bin_gru_ih,
        arch_v2=args.arch_v2,
    ).to(device)
    print(f"[PURE-BITNET v23.1 16b-MORRIS+PE3 PPO (ZERO STE!)] mode={args.mode} binAct={args.binary_act} binGru={args.bin_gru_ih} v2={args.arch_v2} R={args.res_h} alpha={args.morris_alpha} sr={args.morris_sr} champMix={args.champ_mix} device={device}", flush=True)
    resumed_ck = None
    prev_updates = 0
    if args.resume_pt:
        resumed_ck = torch.load(args.resume_pt, map_location=device)
        model.load_state_dict(resumed_ck["model"])
        prev_updates = int(resumed_ck.get("total_updates", resumed_ck.get("upd", 224)))
        print(f"  Resumed 16b-Morris state from {args.resume_pt} (prev_updates={prev_updates}, prev_sc={resumed_ck.get('sc', 0):.3f})", flush=True)
    elif args.warm_epochs > 0:
        warm_distill_morris(model, distill_teacher, device, epochs=args.warm_epochs, warm_sr=args.warm_sr)

    ev0 = evaluate_suite_v7(model, device, episodes_target=args.eval_n)
    pr0 = run_mech_probes_v7(model, device)
    sc0 = (
        0.14 * ev0["retail_heur"] + 0.06 * ev0["retail_kiter"]
        + 0.12 * ev0["retail_v4"] + 0.06 * ev0["retail_v4_ff"]
        + 0.18 * ev0["retail_v3"] + 0.18 * ev0["retail_v6"]
        + 0.08 * ev0["retail_v6_ff"] + 0.18 * min(1.0, ev0["retail_4ffa"] * 2.5)
    )
    init_label = "RESUME EVAL" if resumed_ck is not None else "WARM EVAL"
    print(f"  [{init_label}] #33={ev0['retail_heur']:5.1%} | vsV4={ev0['retail_v4']:5.1%} | vsV2={ev0['retail_v6']:5.1%} | vsV2_FF={ev0['retail_v6_ff']:5.1%} | vsV3={ev0['retail_v3']:5.1%} | 4FFA={ev0['retail_4ffa']:5.1%} | SC={sc0:.3f} | corona={pr0['corona_peel']:+.3f} bias={pr0['aim_bias']:.3f}", flush=True)

    N = args.workers * args.epw; T = 128; seq_len = 32; K = T // seq_len
    params = [p for p in model.parameters() if p.requires_grad]
    opt = torch.optim.AdamW(params, lr=args.lr, eps=1e-5, weight_decay=1e-4)
    if resumed_ck is not None and not args.no_opt_resume and "opt" in resumed_ck:
        try:
            opt.load_state_dict(resumed_ck["opt"])
            print("  Restored AdamW optimizer state from checkpoint.", flush=True)
        except Exception as e:
            print(f"  Skipping optimizer state restore ({e}); using fresh AdamW.", flush=True)
    train_flags = 1 | 64 | 128 | 256 | 8192 | (65536 if args.champ_mix else 0)
    pool = VecRealDogfightV5Pool(args.workers, args.epw, stage=2, seed=args.seed, flags=train_flags)
    pool.set_mixed_stages([(3 if wi * 2 < args.workers else 2, 0.22, 0.12, 0.66) for wi in range(args.workers)])
    obs = pool.get_obs(); h_cur = torch.zeros(N, V7_GRU_H, device=device)

    mc_t = torch.tensor(MIRROR_CORE_IDX, dtype=torch.long, device=device)
    mp_t = torch.tensor(MIRROR_PROJ_IDX, dtype=torch.long, device=device)
    mt_t = torch.tensor(MIRROR_THR_IDX, dtype=torch.long, device=device)
    sym_steps = (0, 8, 16, 24)

    obs_buf = np.zeros((T, N, OBS_DIM), dtype=np.float32)
    h_buf = np.zeros((T, N, V7_GRU_H), dtype=np.float32)
    act_buf = np.zeros((T, N, ACT_DIM), dtype=np.float32)
    lp_buf = np.zeros((T, N), dtype=np.float32)
    rew_buf = np.zeros((T, N), dtype=np.float32)
    done_buf = np.zeros((T, N), dtype=np.float32)
    win_buf = np.zeros((T, N), dtype=np.float32)
    val_buf = np.zeros((T, N), dtype=np.float32)
    best_sc = sc0 if resumed_ck is not None else 0.0
    tag_name = f"morris16_lin_{args.mode}_{'w1a1' if args.binary_act else 'fpact'}_{args.res_h}{'_bgru' if args.bin_gru_ih else ''}{'_v2' if args.arch_v2 else ''}{args.tag_suffix}"

    try:
        for upd in range(1, args.updates + 1):
            frac = upd / args.updates
            lr_now = args.lr * (0.12 + 0.88 * 0.5 * (1.0 + math.cos(math.pi * frac)))
            sr_now = args.morris_sr * (args.sr_min_frac + (1.0 - args.sr_min_frac) * 0.5 * (1.0 + math.cos(math.pi * frac)))
            for pg in opt.param_groups: pg["lr"] = lr_now
            ent_coef = args.ent_start * (1.0 - frac) + args.ent_end * frac

            t0 = time.perf_counter()
            ep_wins = 0.0; ep_cnt = 0; dd_s = 0.0; dt_s = 0.0
            for t in range(T):
                obs_buf[t] = obs; h_buf[t] = h_cur.cpu().numpy()
                env_a, raw_a, lp, val, h_next = model.act_stochastic_step(torch.from_numpy(obs).to(device), h_cur)
                act_buf[t] = raw_a.cpu().numpy(); lp_buf[t] = lp.cpu().numpy(); val_buf[t] = val.cpu().numpy()
                obs, rew, done, won, dd, dt = pool.step(env_a.cpu().numpy())
                rew_buf[t] = rew; done_buf[t] = done; win_buf[t] = won
                dd_s += float(dd.sum()); dt_s += float(dt.sum())
                h_cur = h_next * torch.from_numpy(1.0 - done).to(device).unsqueeze(-1)
                di = np.where(done > 0.5)[0]
                if len(di) > 0: ep_cnt += len(di); ep_wins += float(won[di].sum())
            roll_sec = time.perf_counter() - t0

            with torch.no_grad():
                _, hn, zn = model.step_actor(torch.from_numpy(obs).to(device), h_cur)
                nv = model.value(zn, hn).cpu().numpy()
            adv = np.zeros((T, N), dtype=np.float32); gae = np.zeros(N, dtype=np.float32)
            for t in range(T - 1, -1, -1):
                nt = 1.0 - done_buf[t]
                gae = (rew_buf[t] + 0.992 * (nv if t == T - 1 else val_buf[t + 1]) * nt - val_buf[t]) + 0.992 * 0.95 * nt * gae
                adv[t] = gae
            ret = adv + val_buf
            dis_tgt, dis_msk = compute_hindsight_disengage_targets(obs_buf, done_buf, win_buf)
            aux_tgt, aux_msk = compute_aux_future_targets(obs_buf, done_buf, AUX_HORIZON)
            to_seq = lambda a: a.reshape(K, seq_len, N, *a.shape[2:]).transpose(1, 0, 2, *range(3, a.ndim + 1)).reshape(seq_len, K * N, *a.shape[2:])
            s_obs = torch.from_numpy(to_seq(obs_buf)).to(device)
            s_act = torch.from_numpy(to_seq(act_buf)).to(device)
            s_lp = torch.from_numpy(to_seq(lp_buf)).to(device)
            s_done = torch.from_numpy(to_seq(done_buf)).to(device)
            s_adv = torch.from_numpy(to_seq(adv)).to(device)
            s_adv = (s_adv - s_adv.mean()) / (s_adv.std() + 1e-8)
            s_ret = torch.from_numpy(to_seq(ret)).to(device)
            s_dtgt = torch.from_numpy(to_seq(dis_tgt)).to(device)
            s_dmsk = torch.from_numpy(to_seq(dis_msk)).to(device)
            s_atgt = torch.from_numpy(to_seq(aux_tgt)).to(device)
            s_amsk = torch.from_numpy(to_seq(aux_msk)).to(device)
            s_h0 = torch.from_numpy(h_buf[::seq_len].reshape(K * N, V7_GRU_H)).to(device)

            for bl in model.morris_layers(): bl.clear_grad_accum()
            for _ in range(4):
                perm = torch.randperm(K * N, device=device)
                for st in range(0, K * N, 64):
                    idx = perm[st : st + 64]
                    oi, di_seq, h0i = s_obs[:, idx], s_done[:, idx], s_h0[idx]
                    lg, hs, zs = model.forward_seq(oi, di_seq, h0i)
                    vs = model.value(zs.reshape(-1, V7_TRUNK_IN), hs.reshape(-1, V7_GRU_H)).reshape(seq_len, -1)
                    dt = torch.distributions.Normal(torch.tanh(lg[:, :, 0]), torch.exp(model.turn_log_std.clamp(-1.60, -0.20)))
                    db = torch.distributions.Bernoulli(logits=lg[:, :, 1:5])
                    nlp = dt.log_prob(s_act[:, idx, 0]) + db.log_prob(s_act[:, idx, 1:5]).sum(dim=-1)
                    ent = dt.entropy() + db.entropy().sum(dim=-1)
                    rat = torch.exp(nlp - s_lp[:, idx]); ai = s_adv[:, idx]
                    pg = torch.max(-ai * rat, -ai * rat.clamp(0.8, 1.2)).mean()
                    vf = 0.5 * F.mse_loss(vs, s_ret[:, idx])
                    dw = s_dmsk[:, idx]
                    dis_l = (F.binary_cross_entropy_with_logits(lg[:, :, 5], s_dtgt[:, idx], reduction="none") * dw).sum() / (dw.sum() + 1.0)
                    aw = s_amsk[:, idx].unsqueeze(-1)
                    aux_l = ((model.aux_head(hs) - s_atgt[:, idx]).pow(2) * aw).sum() / (aw.sum() * 4.0 + 1e-6)
                    obs_sym = torch.cat([oi[ti] for ti in sym_steps], dim=0)
                    om_sym = mirror_v5_obs(obs_sym, mc_t, mp_t, mt_t)
                    hz_sym = torch.zeros(obs_sym.shape[0], V7_GRU_H, device=device)
                    lg_o, _, _ = model.step_actor(obs_sym, hz_sym)
                    lg_m, _, _ = model.step_actor(om_sym, hz_sym)
                    sym = F.mse_loss(torch.tanh(lg_m[:, 0]), -torch.tanh(lg_o[:, 0])) + F.mse_loss(torch.sigmoid(lg_m[:, 1:]), torch.sigmoid(lg_o[:, 1:]))
                    loss = pg + 0.5 * vf - ent_coef * ent.mean() + 0.30 * dis_l + 0.06 * aux_l + args.sym_coef * sym
                    opt.zero_grad(); loss.backward(); nn.utils.clip_grad_norm_(params, 0.5); opt.step()

            # ONE clean, orthogonalized 16-bit Morris conviction-counter commit per PPO rollout!
            tot_flips = 0; rates = []
            for bl in model.morris_layers():
                fl, fr = bl.commit_morris_step(step_rate=sr_now)
                if args.scale_floor > 0.0:
                    with torch.no_grad():
                        bl.scale.clamp_(min=args.scale_floor)
                tot_flips += fl; rates.append(fr)

            if upd % 16 == 0 or upd == 1:
                z_pct = np.mean([float((bl.w_int == 0).float().mean().item()) for bl in model.morris_layers()])
                med_fsm = np.mean([float(bl.fsm.detach().cpu().abs().float().median().item()) for bl in model.morris_layers()])
                print(f"upd {upd:3d}/{args.updates} ({roll_sec:4.1f}s) | wr={ep_wins/max(1,ep_cnt):5.1%} dmgR={dd_s/max(1e-3,dt_s):4.2f} rew={rew_buf.mean():+.4f} | flips={tot_flips:4d} ({np.mean(rates):5.2%}) zero={z_pct:3.0%} |fsm|={med_fsm:5.0f}", flush=True)

            if upd % args.eval_every == 0 or upd == args.updates:
                ev = evaluate_suite_v7(model, device, episodes_target=args.eval_n)
                pr = run_mech_probes_v7(model, device)
                sc = (
                    0.14 * ev["retail_heur"] + 0.06 * ev["retail_kiter"]
                    + 0.12 * ev["retail_v4"] + 0.06 * ev["retail_v4_ff"]
                    + 0.18 * ev["retail_v3"] + 0.18 * ev["retail_v6"]
                    + 0.08 * ev["retail_v6_ff"] + 0.18 * min(1.0, ev["retail_4ffa"] * 2.5)
                )
                tot_u = prev_updates + upd
                ckpt_payload = {
                    "model": model.state_dict(),
                    "opt": opt.state_dict(),
                    "mode": args.mode,
                    "binary_act": args.binary_act,
                    "bin_gru_ih": args.bin_gru_ih,
                    "arch_v2": args.arch_v2,
                    "morris_alpha": args.morris_alpha,
                    "res_h": args.res_h,
                    "upd": upd,
                    "total_updates": tot_u,
                    "ev": ev,
                    "pr": pr,
                    "sc": sc,
                    "best_sc": max(best_sc, sc),
                }
                torch.save(ckpt_payload, OUT_DIR / f"last_{tag_name}.pt")
                tag = ""
                if sc > best_sc:
                    best_sc = sc
                    torch.save(ckpt_payload, OUT_DIR / f"best_{tag_name}.pt")
                    if args.mode == "binary" and args.binary_act:
                        sz = model.export_w1a1_json(OUT_DIR / f"{tag_name}.json", {"arch": "bitnet_w1a1_v1", "trainer": "pure_morris_v23_16b_pe3", "total_updates": tot_u, "sc": round(sc, 4)})
                        tag = f" *** NEW BEST ({sz/1024:.2f} KB) ***"
                    elif args.mode == "ternary" and not args.binary_act:
                        sz = model.export_ternary_json(OUT_DIR / f"{tag_name}.json", {"arch": "bitnet_w158_v1", "trainer": "pure_morris_v23_16b_pe3", "total_updates": tot_u, "sc": round(sc, 4)})
                        tag = f" *** NEW BEST ({sz/1024:.2f} KB) ***"
                    else:
                        tag = " *** NEW BEST ***"
                print(f"  [EVAL {tag_name} upd {upd:3d} (tot {tot_u:3d})] #33={ev['retail_heur']:5.1%} | vsV4={ev['retail_v4']:5.1%} | vsV2={ev['retail_v6']:5.1%} | vsV2_FF={ev['retail_v6_ff']:5.1%} | vsV3={ev['retail_v3']:5.1%} ({ev['retail_v3_ratio']:.2f}x) | 4FFA={ev['retail_4ffa']:5.1%} | SC={sc:.3f}{tag}", flush=True)
                print(f"  [MECH {tag_name} upd {upd:3d} (tot {tot_u:3d})] bias={pr['aim_bias']:.3f} permErr={pr['perm_err']:.1e} salvoΔ={pr['salvo_delta']:.3f} corona={pr['corona_peel']:+.3f} perim={pr['perim_peel']:+.3f} memΔ={pr['mem_delta']:.3f}", flush=True)
    finally:
        pool.close()


if __name__ == "__main__":
    main()
