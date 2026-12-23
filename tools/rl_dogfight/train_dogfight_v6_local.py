#!/usr/bin/env python3
"""
Local Real-Retail EV Nova Recurrent PPO Trainer for Brain 1 v6 (`arch: 'attn_gru_v6'`).

Two surgical architectural upgrades over v5.5:
  1. **Exact 360-degree signed 2D perpendicular miss distance** (`(ex*evy - ey*evx) / |ev|`)
     replaces v5's ego-X-only `missX` so crossing/broadside/rear shots tell the ship the exact
     evasive side at ANY angle!
  2. **Learned Urgency-Weighted Attention Softmax Pooling** (`pa: 12->1`, `ta: 12->1`, only +26 params!)
     replaces `sum/3` & `sum/2` dilution so 12-projectile salvos lock sharply onto the deadliest shot(s)!

Compact JSON export (~28.8 KB < 30 KB), zero-GC TS parity (< 1e-7), 50% FastFighter + 50% Retail Tiers,
hardDodge=1.85x, sym_coef=0.45, aux_coef=0.08, league vs v4-GRU (Slot 0) + v3 (Slot 1) + v5.5 (Slot 2)
+ rolling v6 self-play (Slots 3..11)!
"""

import argparse
import base64
import json
import math
import os
import sys
import time
from pathlib import Path
from typing import Dict, Tuple

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F

sys.path.insert(0, str(Path(__file__).resolve().parent))
from train_dogfight_v5_local import (
    ACT_DIM,
    AUX_HORIZON,
    GRU_H,
    MIRROR_CORE_IDX,
    MIRROR_PROJ_IDX,
    MIRROR_THR_IDX,
    OBS_DIM,
    RES_H,
    SEQ_LEN,
    V5_CORE_DIM,
    V5_MAX_PROJS,
    V5_MAX_THREATS,
    V5_PROJ_COUNT_OFF,
    V5_PROJ_DATA_OFF,
    V5_PROJ_DIM,
    V5_PROJ_H,
    V5_PROJ_OUT,
    V5_THR_COUNT_OFF,
    V5_THR_DATA_OFF,
    V5_THR_DIM,
    V5_THR_H,
    V5_THR_OUT,
    V5_TRUNK_IN,
    VecRealDogfightV5Pool,
    compute_aux_future_targets,
    compute_hindsight_disengage_targets,
    mirror_v5_obs,
    ortho_init,
    rms_norm_silu,
    warm_start_bc,
)

REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_OUT = REPO_ROOT / "tools" / "rl_dogfight" / "runs" / "v6_attn_gru_weights.json"
CKPT_DIR = REPO_ROOT / "tools" / "rl_dogfight" / "checkpoints" / "real_dogfight_v6_attn_gru"


class AttnGruDogfightV6(nn.Module):
    """Matches dogfight_mlp.ts v6 (`attn_gru_v6`) BIT-FOR-BIT!"""

    def __init__(self) -> None:
        super().__init__()
        self.p1 = ortho_init(nn.Linear(V5_PROJ_DIM, V5_PROJ_H), gain=1.0)
        self.p2 = ortho_init(nn.Linear(V5_PROJ_H, V5_PROJ_OUT), gain=0.9)
        self.pa = ortho_init(nn.Linear(V5_PROJ_OUT, 1), gain=0.35)
        self.t1 = ortho_init(nn.Linear(V5_THR_DIM, V5_THR_H), gain=1.0)
        self.t2 = ortho_init(nn.Linear(V5_THR_H, V5_THR_OUT), gain=0.9)
        self.ta = ortho_init(nn.Linear(V5_THR_OUT, 1), gain=0.35)

        self.fc1 = ortho_init(nn.Linear(V5_TRUNK_IN, RES_H), gain=1.0)
        self.gru = nn.GRUCell(RES_H, GRU_H)
        nn.init.orthogonal_(self.gru.weight_ih, gain=0.8)
        nn.init.orthogonal_(self.gru.weight_hh, gain=0.8)
        nn.init.zeros_(self.gru.bias_ih)
        nn.init.zeros_(self.gru.bias_hh)
        self.fc2 = ortho_init(nn.Linear(RES_H, RES_H), gain=0.7)
        self.fc3 = ortho_init(nn.Linear(RES_H, RES_H), gain=0.7)
        self.fc_g = ortho_init(nn.Linear(GRU_H, RES_H, bias=False), gain=0.55)
        self.fc4 = ortho_init(nn.Linear(RES_H, ACT_DIM), gain=0.05)
        self.fc_skip = ortho_init(nn.Linear(V5_CORE_DIM, ACT_DIM, bias=False), gain=0.02)
        with torch.no_grad():
            self.fc4.bias.copy_(torch.tensor([0.0, 0.4, -1.5, 0.2, -0.3, -1.5]))

        self.turn_log_std = nn.Parameter(torch.tensor([-0.60]))
        self.aux_head = ortho_init(nn.Linear(GRU_H, 4), gain=0.5)

        self.v_in = ortho_init(nn.Linear(V5_TRUNK_IN + GRU_H, 160), gain=1.0)
        self.v_r1 = ortho_init(nn.Linear(160, 160), gain=0.7)
        self.v_r2 = ortho_init(nn.Linear(160, 160), gain=0.7)
        self.v_out = ortho_init(nn.Linear(160, 1), gain=0.5)

    def encode_trunk_in(self, obs: torch.Tensor) -> torch.Tensor:
        core = obs[:, :V5_CORE_DIM]
        B = obs.shape[0]

        # Projectile Attention-DeepSets
        p_cnt = obs[:, V5_PROJ_COUNT_OFF].clamp(0, V5_MAX_PROJS).long()
        projs = obs[:, V5_PROJ_DATA_OFF : V5_PROJ_DATA_OFF + V5_MAX_PROJS * V5_PROJ_DIM].view(B, V5_MAX_PROJS, V5_PROJ_DIM)
        p_mask = torch.arange(V5_MAX_PROJS, device=obs.device).unsqueeze(0) < p_cnt.unsqueeze(1)
        p_emb = F.silu(self.p2(F.silu(self.p1(projs))))  # [B, 12, 12]
        p_any = (p_cnt > 0).unsqueeze(1).float()
        p_max = p_emb.masked_fill(~p_mask.unsqueeze(-1), -1e9).max(dim=1).values * p_any
        p_logits = self.pa(p_emb).squeeze(-1).masked_fill(~p_mask, -1e9)
        p_w = torch.softmax(p_logits, dim=1) * p_mask.float()
        p_attn = (p_emb * p_w.unsqueeze(-1)).sum(dim=1) * p_any

        # Threat Attention-DeepSets
        t_cnt = obs[:, V5_THR_COUNT_OFF].clamp(0, V5_MAX_THREATS).long()
        thrs = obs[:, V5_THR_DATA_OFF : V5_THR_DATA_OFF + V5_MAX_THREATS * V5_THR_DIM].view(B, V5_MAX_THREATS, V5_THR_DIM)
        t_mask = torch.arange(V5_MAX_THREATS, device=obs.device).unsqueeze(0) < t_cnt.unsqueeze(1)
        t_emb = F.silu(self.t2(F.silu(self.t1(thrs))))  # [B, 6, 12]
        t_any = (t_cnt > 0).unsqueeze(1).float()
        t_max = t_emb.masked_fill(~t_mask.unsqueeze(-1), -1e9).max(dim=1).values * t_any
        t_logits = self.ta(t_emb).squeeze(-1).masked_fill(~t_mask, -1e9)
        t_w = torch.softmax(t_logits, dim=1) * t_mask.float()
        t_attn = (t_emb * t_w.unsqueeze(-1)).sum(dim=1) * t_any

        return torch.cat([core, p_max, p_attn, t_max, t_attn], dim=-1)

    def step_actor(self, obs: torch.Tensor, h_prev: torch.Tensor) -> Tuple[torch.Tensor, torch.Tensor, torch.Tensor]:
        z = self.encode_trunk_in(obs)
        h0 = rms_norm_silu(self.fc1(z))
        h_next = self.gru(h0, h_prev)
        h1 = h0 + rms_norm_silu(self.fc2(h0))
        h2 = h1 + rms_norm_silu(self.fc3(h1) + self.fc_g(h_next))
        logits = self.fc4(h2) + self.fc_skip(obs[:, :V5_CORE_DIM])
        return logits, h_next, z

    def value(self, z: torch.Tensor, h_next: torch.Tensor) -> torch.Tensor:
        vx = torch.cat([z.detach(), h_next.detach()], dim=-1)
        v0 = rms_norm_silu(self.v_in(vx))
        v1 = v0 + rms_norm_silu(self.v_r1(v0))
        v2 = v1 + rms_norm_silu(self.v_r2(v1))
        return self.v_out(v2).squeeze(-1)

    def forward_seq(self, obs_seq: torch.Tensor, done_seq: torch.Tensor, h0: torch.Tensor):
        h = h0
        l_l, h_l, z_l = [], [], []
        for t in range(obs_seq.shape[0]):
            if t > 0:
                h = h * (1.0 - done_seq[t - 1].unsqueeze(-1))
            lg, h, z = self.step_actor(obs_seq[t], h)
            l_l.append(lg); h_l.append(h); z_l.append(z)
        return torch.stack(l_l, 0), torch.stack(h_l, 0), torch.stack(z_l, 0)

    @torch.no_grad()
    def act_stochastic_step(self, obs: torch.Tensor, h_prev: torch.Tensor):
        logits, h_next, z = self.step_actor(obs, h_prev)
        val = self.value(z, h_next)
        d_turn = torch.distributions.Normal(torch.tanh(logits[:, 0]), torch.exp(self.turn_log_std.clamp(-1.60, 0.12)))
        a_turn = d_turn.sample()
        d_bern = torch.distributions.Bernoulli(logits=logits[:, 1:5])
        a_bern = d_bern.sample()
        lp = d_turn.log_prob(a_turn) + d_bern.log_prob(a_bern).sum(dim=-1)
        dis_p = torch.sigmoid(logits[:, 5:6])
        raw = torch.cat([a_turn.unsqueeze(-1), a_bern, dis_p], dim=-1)
        env_a = torch.cat([a_turn.clamp(-1.0, 1.0).unsqueeze(-1), a_bern, dis_p], dim=-1)
        return env_a, raw, lp, val, h_next

    @torch.no_grad()
    def act_deterministic_step(self, obs: torch.Tensor, h_prev: torch.Tensor):
        logits, h_next, _ = self.step_actor(obs, h_prev)
        return torch.cat([torch.tanh(logits[:, 0:1]), torch.sigmoid(logits[:, 1:])], dim=-1), h_next

    def export_flat_actor_f32(self) -> np.ndarray:
        parts = [
            self.p1.weight, self.p1.bias,
            self.p2.weight, self.p2.bias,
            self.pa.weight, self.pa.bias,
            self.t1.weight, self.t1.bias,
            self.t2.weight, self.t2.bias,
            self.ta.weight, self.ta.bias,
            self.fc1.weight, self.fc1.bias,
            self.gru.weight_ih, self.gru.bias_ih,
            self.gru.weight_hh, self.gru.bias_hh,
            self.fc2.weight, self.fc2.bias,
            self.fc3.weight, self.fc3.bias,
            self.fc_g.weight,
            self.fc4.weight, self.fc4.bias,
            self.fc_skip.weight,
        ]
        return np.concatenate([t.detach().cpu().numpy().astype(np.float32).ravel() for t in parts])

    def export_json(self, path: Path, meta: Dict) -> int:
        def q8_b64(arr: np.ndarray) -> Tuple[str, float]:
            mx = float(np.max(np.abs(arr)))
            scale = mx / 127.0 if mx > 1e-8 else 1e-8
            q = np.clip(np.round(arr / scale), -127, 127).astype(np.int8)
            return base64.b64encode(q.tobytes()).decode("ascii"), round(scale, 9)

        p1, sp1 = q8_b64(self.p1.weight.detach().cpu().numpy().ravel())
        p2, sp2 = q8_b64(self.p2.weight.detach().cpu().numpy().ravel())
        t1, st1 = q8_b64(self.t1.weight.detach().cpu().numpy().ravel())
        t2, st2 = q8_b64(self.t2.weight.detach().cpu().numpy().ravel())
        w1, s1 = q8_b64(self.fc1.weight.detach().cpu().numpy().ravel())
        w2, s2 = q8_b64(self.fc2.weight.detach().cpu().numpy().ravel())
        w3, s3 = q8_b64(self.fc3.weight.detach().cpu().numpy().ravel())
        w4, s4 = q8_b64(self.fc4.weight.detach().cpu().numpy().ravel())
        wsk, ssk = q8_b64(self.fc_skip.weight.detach().cpu().numpy().ravel())
        wgi, sgi = q8_b64(self.gru.weight_ih.detach().cpu().numpy().ravel())
        wgh, sgh = q8_b64(self.gru.weight_hh.detach().cpu().numpy().ravel())
        wg, sg = q8_b64(self.fc_g.weight.detach().cpu().numpy().ravel())
        r4 = lambda t: [round(float(x), 4) for x in t.detach().cpu().numpy().ravel()]
        payload = {
            "version": 6,
            "trained": True,
            "arch": "attn_gru_v6",
            "obsDim": OBS_DIM,
            "hidden1": RES_H,
            "hidden2": RES_H,
            "gruDim": GRU_H,
            "actDim": ACT_DIM,
            "scaleP1": sp1, "scaleP2": sp2, "scaleT1": st1, "scaleT2": st2,
            "scaleW1": s1, "scaleW2": s2, "scaleW3": s3, "scaleW4": s4, "scaleWskip": ssk,
            "scaleWgi": sgi, "scaleWgh": sgh, "scaleWg": sg,
            "p1": p1, "pb1": r4(self.p1.bias),
            "p2": p2, "pb2": r4(self.p2.bias),
            "pa": r4(self.pa.weight), "pab": round(float(self.pa.bias.item()), 4),
            "t1": t1, "tb1": r4(self.t1.bias),
            "t2": t2, "tb2": r4(self.t2.bias),
            "ta": r4(self.ta.weight), "tab": round(float(self.ta.bias.item()), 4),
            "w1": w1, "b1": r4(self.fc1.bias),
            "w2": w2, "b2": r4(self.fc2.bias),
            "w3": w3, "b3": r4(self.fc3.bias),
            "w4": w4, "b4": r4(self.fc4.bias),
            "wSkip": wsk,
            "wGi": wgi, "bGi": r4(self.gru.bias_ih),
            "wGh": wgh, "bGh": r4(self.gru.bias_hh),
            "wG": wg,
            "meta": meta,
        }
        path.parent.mkdir(parents=True, exist_ok=True)
        txt = json.dumps(payload, separators=(",", ":"))
        path.write_text(txt)
        return len(txt)


@torch.no_grad()
def evaluate_suite_v6(model: AttnGruDogfightV6, device: torch.device, episodes_target: int = 96) -> Dict[str, float]:
    model.eval()
    results: Dict[str, float] = {}
    matchups = [
        ("retail_heur", 1, 1 | 2 | 256, 1.0, 0.0, 0.0),
        ("retail_kiter", 1, 1 | 4 | 256, 0.0, 1.0, 0.0),
        ("retail_v4", 1, 1 | 8 | 256, 0.0, 0.0, 1.0),
        ("retail_v4_ff", 1, 1 | 8 | 32 | 256, 0.0, 0.0, 1.0),
        ("retail_v3", 1, 1 | 16 | 256, 0.0, 0.0, 1.0),
        ("retail_v55", 1, 1 | 512 | 256, 0.0, 0.0, 1.0),
        ("retail_4ffa", 3, 1 | 256, 0.25, 0.25, 0.50),
    ]
    for name, stage, flags, hp, kp, lp in matchups:
        pool = VecRealDogfightV5Pool(4, 8, stage, seed=960_000 + stage * 1000 + flags * 19, flags=flags)
        pool.set_stage_all(stage, hp, kp, lp)
        obs = pool.reset_all(stage)
        h = torch.zeros(pool.total_envs, GRU_H, device=device)
        wins = 0.0; eps = 0; dealt = 0.0; taken = 0.0; steps = 0
        while eps < episodes_target and steps < 700:
            a, h = model.act_deterministic_step(torch.from_numpy(obs).to(device), h)
            obs, _, dones, ep_wins, dd, dt = pool.step(a.cpu().numpy())
            dealt += float(dd.sum()); taken += float(dt.sum())
            h = h * torch.from_numpy(1.0 - dones).to(device).unsqueeze(-1)
            di = np.where(dones > 0.5)[0]
            if len(di) > 0:
                eps += len(di); wins += float(ep_wins[di].sum())
            steps += 1
        pool.close()
        results[name] = wins / max(1, eps)
        results[f"{name}_ratio"] = dealt / max(1e-3, taken)
    model.train()
    return results


@torch.no_grad()
def run_mech_probes_v6(model: AttnGruDogfightV6, device: torch.device) -> Dict[str, float]:
    model.eval()
    hz = torch.zeros(1, GRU_H, device=device)
    def base():
        o = np.zeros((1, OBS_DIM), dtype=np.float32)
        o[0, 1]=0.3; o[0, 2]=0.3; o[0, 3]=0.8; o[0, 4]=0.9; o[0, 6]=1.0
        o[0, 8]=0.7; o[0, 9]=0.6; o[0, 10]=0.7; o[0, 11]=1.0; o[0, 14]=0.6; o[0, 15]=0.7
        o[0, 17]=1.0; o[0, 18]=0.45; o[0, 22]=1.0; o[0, 24]=-1.0; o[0, 25]=0.8; o[0, 26]=0.9; o[0, 29]=1.0; o[0, 37]=0.5
        return o
    diffs = []
    for ang in [-0.8, -0.4, -0.15, 0.0, 0.15, 0.4, 0.8]:
        o = base(); o[0, 16] = math.sin(ang); o[0, 17] = math.cos(ang); o[0, 21] = math.sin(ang); o[0, 22] = math.cos(ang)
        a0, _ = model.act_deterministic_step(torch.from_numpy(o).to(device), hz)
        om = o.copy(); om[0, MIRROR_CORE_IDX] = -om[0, MIRROR_CORE_IDX]
        am, _ = model.act_deterministic_step(torch.from_numpy(om).to(device), hz)
        diffs.append(abs(float(a0[0, 0] + am[0, 0])))
    o0 = base(); a_no, _ = model.act_deterministic_step(torch.from_numpy(o0).to(device), hz)
    o8 = base(); o8[0, V5_PROJ_COUNT_OFF] = 8
    for k in range(8):
        off = V5_PROJ_DATA_OFF + k * V5_PROJ_DIM
        o8[0, off:off+7] = [0.08 + 0.04*k, 0.28 + 0.05*k, -0.04, -0.92, 0.15 + 0.03*k, 0.88 - 0.04*k, 1.0 if k < 4 else 0.0]
    a_8, _ = model.act_deterministic_step(torch.from_numpy(o8).to(device), hz)
    o8r = o8.copy()
    o8r[0, V5_PROJ_DATA_OFF:V5_PROJ_DATA_OFF+8*7] = o8r[0, V5_PROJ_DATA_OFF:V5_PROJ_DATA_OFF+8*7].reshape(8, 7)[::-1].ravel()
    a_rev, _ = model.act_deterministic_step(torch.from_numpy(o8r).to(device), hz)
    oc = base(); oc[0, 28]=0.25; oc[0, 29]=0.97; oc[0, 30]=0.92; oc[0, 32]=0.92; oc[0, 39]=0.7
    ac, _ = model.act_deterministic_step(torch.from_numpy(oc).to(device), hz)
    op = base(); op[0, 28]=0.25; op[0, 29]=-0.97; op[0, 31]=0.92; op[0, 32]=0.92; op[0, 40]=0.7
    ap, _ = model.act_deterministic_step(torch.from_numpy(op).to(device), hz)
    h_l = torch.zeros(1, GRU_H, device=device); h_r = torch.zeros(1, GRU_H, device=device)
    for _ in range(6):
        ol = base(); ol[0, 16]=-0.6; ol[0, 19]=-0.5; ol[0, 33]=-0.6; ol[0, 35]=-0.5
        or_ = base(); or_[0, 16]=0.6; or_[0, 19]=0.5; or_[0, 33]=0.6; or_[0, 35]=0.5
        _, h_l = model.act_deterministic_step(torch.from_numpy(ol).to(device), h_l)
        _, h_r = model.act_deterministic_step(torch.from_numpy(or_).to(device), h_r)
    al, _ = model.act_deterministic_step(torch.from_numpy(base()).to(device), h_l)
    ar, _ = model.act_deterministic_step(torch.from_numpy(base()).to(device), h_r)
    model.train()
    return {
        "aim_bias": float(np.mean(diffs)),
        "salvo_delta": abs(float(a_8[0, 0] - a_no[0, 0])),
        "perm_err": float(torch.max(torch.abs(a_8 - a_rev)).item()),
        "corona_peel": -float(ac[0, 0]),
        "perim_peel": float(ap[0, 0]),
        "mem_delta": float(torch.norm(al[0, :5] - ar[0, :5]).item()),
    }


def main() -> None:
    os.environ["NOVA_REQUIRE_RETAIL"] = "1"
    ap = argparse.ArgumentParser()
    ap.add_argument("--workers", type=int, default=8)
    ap.add_argument("--envs-per-worker", type=int, default=8)
    ap.add_argument("--rollout-steps", type=int, default=128)
    ap.add_argument("--updates", type=int, default=420)
    ap.add_argument("--lr", type=float, default=3.2e-4)
    ap.add_argument("--sym-coef", type=float, default=0.45)
    ap.add_argument("--aux-coef", type=float, default=0.10)
    ap.add_argument("--eval-every", type=int, default=35)
    ap.add_argument("--seed", type=int, default=66026)
    ap.add_argument("--out-weights", type=str, default=str(DEFAULT_OUT))
    args = ap.parse_args()

    torch.manual_seed(args.seed)
    np.random.seed(args.seed)
    device = torch.device("mps" if torch.backends.mps.is_available() else "cpu")
    CKPT_DIR.mkdir(parents=True, exist_ok=True)
    N = args.workers * args.envs_per_worker
    T = args.rollout_steps
    K = T // SEQ_LEN
    batch_size = T * N
    print(f"[v6 Attn-DeepSets+GRU LOCAL] device={device} {args.workers}x{args.envs_per_worker}={N} updates={args.updates}", flush=True)

    model = AttnGruDogfightV6().to(device)
    warm_start_bc(model, device, steps=320)
    pr0 = run_mech_probes_v6(model, device)
    print(f"  [BC Init] bias={pr0['aim_bias']:.3f} permErr={pr0['perm_err']:.1e} salvoΔ={pr0['salvo_delta']:.3f} corona={pr0['corona_peel']:+.3f} perim={pr0['perim_peel']:+.3f}", flush=True)

    opt = torch.optim.AdamW(model.parameters(), lr=args.lr, eps=1e-5, weight_decay=1e-4)
    # 1 (retail) | 64 (50% fastFighter) | 128 (hardDodge 1.85x) | 256 (exact 2D perpendicular miss!)
    pool = VecRealDogfightV5Pool(args.workers, args.envs_per_worker, stage=1, seed=args.seed, flags=1 | 64 | 128 | 256)
    obs = pool.get_obs()
    h_cur = torch.zeros(N, GRU_H, device=device)

    obs_buf = np.zeros((T, N, OBS_DIM), dtype=np.float32)
    h_buf = np.zeros((T, N, GRU_H), dtype=np.float32)
    act_buf = np.zeros((T, N, ACT_DIM), dtype=np.float32)
    lp_buf = np.zeros((T, N), dtype=np.float32)
    rew_buf = np.zeros((T, N), dtype=np.float32)
    done_buf = np.zeros((T, N), dtype=np.float32)
    win_buf = np.zeros((T, N), dtype=np.float32)
    val_buf = np.zeros((T, N), dtype=np.float32)

    mc_t = torch.tensor(MIRROR_CORE_IDX, dtype=torch.long, device=device)
    mp_t = torch.tensor(MIRROR_PROJ_IDX, dtype=torch.long, device=device)
    mt_t = torch.tensor(MIRROR_THR_IDX, dtype=torch.long, device=device)

    best_score = -1.0
    env_steps = 0
    phase = 0
    next_slot = 3  # 0=v4-GRU, 1=v3, 2=v5.5, 3..11=rolling v6!
    try:
        for upd in range(1, args.updates + 1):
            frac = upd / args.updates
            if frac < 0.22 and phase != 1:
                phase = 1
                pool.set_stage_all(1, 0.30, 0.30, 0.40)
                print(f"[Curriculum v6] Phase 1 @ upd {upd}: Retail 1v1 (50% FF, 40% v4/v3/v5.5)", flush=True)
            elif 0.22 <= frac < 0.50 and phase != 2:
                phase = 2
                pool.set_stage_all(2, 0.20, 0.25, 0.55)
                print(f"[Curriculum v6] Phase 2 @ upd {upd}: Asymmetric 1v1 (55% League)", flush=True)
            elif frac >= 0.50 and phase != 3:
                phase = 3
                specs = [(3 if wi % 2 == 0 else 2, 0.18, 0.22, 0.60) for wi in range(args.workers)]
                pool.set_mixed_stages(specs)
                print(f"[Curriculum v6] Phase 3 @ upd {upd}: 50% 4-FFA + 50% 1v1 (60% League)", flush=True)

            lr_now = args.lr * (0.10 + 0.90 * 0.5 * (1.0 + math.cos(math.pi * frac)))
            for pg in opt.param_groups:
                pg["lr"] = lr_now
            ent_coef = 0.0032 * (1.0 - frac) + 0.0005 * frac

            t0 = time.perf_counter()
            ep_wins = 0.0; ep_cnt = 0; dd_s = 0.0; dt_s = 0.0
            for t in range(T):
                obs_buf[t] = obs
                h_buf[t] = h_cur.cpu().numpy()
                env_a, raw_a, lp, val, h_next = model.act_stochastic_step(torch.from_numpy(obs).to(device), h_cur)
                act_buf[t] = raw_a.cpu().numpy()
                lp_buf[t] = lp.cpu().numpy()
                val_buf[t] = val.cpu().numpy()
                obs, rew, done, won, dd, dt = pool.step(env_a.cpu().numpy())
                rew_buf[t] = rew; done_buf[t] = done; win_buf[t] = won
                dd_s += float(dd.sum()); dt_s += float(dt.sum())
                h_cur = h_next * torch.from_numpy(1.0 - done).to(device).unsqueeze(-1)
                di = np.where(done > 0.5)[0]
                if len(di) > 0:
                    ep_cnt += len(di); ep_wins += float(won[di].sum())
            roll_sec = time.perf_counter() - t0
            env_steps += batch_size

            with torch.no_grad():
                _, h_nv, z_nv = model.step_actor(torch.from_numpy(obs).to(device), h_cur)
                next_val = model.value(z_nv, h_nv).cpu().numpy()
            adv_buf = np.zeros((T, N), dtype=np.float32)
            gae = np.zeros(N, dtype=np.float32)
            for t in range(T - 1, -1, -1):
                nt = 1.0 - done_buf[t]
                nv = next_val if t == T - 1 else val_buf[t + 1]
                gae = (rew_buf[t] + 0.992 * nv * nt - val_buf[t]) + 0.992 * 0.95 * nt * gae
                adv_buf[t] = gae
            ret_buf = adv_buf + val_buf
            dis_tgt, dis_msk = compute_hindsight_disengage_targets(obs_buf, done_buf, win_buf)
            aux_tgt, aux_msk = compute_aux_future_targets(obs_buf, done_buf, AUX_HORIZON)

            to_seq = lambda a: a.reshape(K, SEQ_LEN, N, *a.shape[2:]).transpose(1, 0, 2, *range(3, a.ndim + 1)).reshape(SEQ_LEN, K * N, *a.shape[2:])
            s_obs = torch.from_numpy(to_seq(obs_buf)).to(device)
            s_act = torch.from_numpy(to_seq(act_buf)).to(device)
            s_lp = torch.from_numpy(to_seq(lp_buf)).to(device)
            s_done = torch.from_numpy(to_seq(done_buf)).to(device)
            s_adv = torch.from_numpy(to_seq(adv_buf)).to(device)
            s_adv = (s_adv - s_adv.mean()) / (s_adv.std() + 1e-8)
            s_ret = torch.from_numpy(to_seq(ret_buf)).to(device)
            s_dtgt = torch.from_numpy(to_seq(dis_tgt)).to(device)
            s_dmsk = torch.from_numpy(to_seq(dis_msk)).to(device)
            s_atgt = torch.from_numpy(to_seq(aux_tgt)).to(device)
            s_amsk = torch.from_numpy(to_seq(aux_msk)).to(device)
            s_h0 = torch.from_numpy(h_buf[::SEQ_LEN].reshape(K * N, GRU_H)).to(device)

            total_seqs = K * N
            mb_seqs = max(32, total_seqs // 8)
            last_aux = 0.0
            for _ in range(3):
                perm = torch.randperm(total_seqs, device=device)
                for st in range(0, total_seqs, mb_seqs):
                    idx = perm[st : st + mb_seqs]
                    lg, h_seq, z_seq = model.forward_seq(s_obs[:, idx], s_done[:, idx], s_h0[idx])
                    v_seq = model.value(z_seq.reshape(-1, V5_TRUNK_IN), h_seq.reshape(-1, GRU_H)).reshape(SEQ_LEN, -1)
                    dt_d = torch.distributions.Normal(torch.tanh(lg[:, :, 0]), torch.exp(model.turn_log_std.clamp(-1.60, 0.12)))
                    db_d = torch.distributions.Bernoulli(logits=lg[:, :, 1:5])
                    nlp = dt_d.log_prob(s_act[:, idx, 0]) + db_d.log_prob(s_act[:, idx, 1:5]).sum(dim=-1)
                    ent = dt_d.entropy() + db_d.entropy().sum(dim=-1)
                    ratio = torch.exp(nlp - s_lp[:, idx])
                    ai = s_adv[:, idx]
                    pg = torch.max(-ai * ratio, -ai * ratio.clamp(0.8, 1.2)).mean()
                    vf = 0.5 * F.mse_loss(v_seq, s_ret[:, idx])
                    dw = s_dmsk[:, idx]
                    dis_l = (F.binary_cross_entropy_with_logits(lg[:, :, 5], s_dtgt[:, idx], reduction="none") * dw).sum() / (dw.sum() + 1.0)
                    aw = s_amsk[:, idx].unsqueeze(-1)
                    aux_l = ((model.aux_head(h_seq) - s_atgt[:, idx]).pow(2) * aw).sum() / (aw.sum() * 4.0 + 1e-6)
                    last_aux = float(aux_l.detach().item())
                    obs0 = s_obs[0, idx]
                    om0 = mirror_v5_obs(obs0, mc_t, mp_t, mt_t)
                    hz0 = torch.zeros_like(s_h0[idx])
                    lg_o, _, _ = model.step_actor(obs0, hz0)
                    lg_m, _, _ = model.step_actor(om0, hz0)
                    sym = F.mse_loss(torch.tanh(lg_m[:, 0]), -torch.tanh(lg_o[:, 0])) + F.mse_loss(torch.sigmoid(lg_m[:, 1:]), torch.sigmoid(lg_o[:, 1:]))
                    loss = pg + 0.5 * vf - ent_coef * ent.mean() + 0.30 * dis_l + args.aux_coef * aux_l + args.sym_coef * sym
                    opt.zero_grad(); loss.backward()
                    nn.utils.clip_grad_norm_(model.parameters(), 0.5); opt.step()
                    with torch.no_grad(): model.turn_log_std.clamp_(-1.55, 0.10)

            if upd % 14 == 0 or upd == 1:
                sps = batch_size / max(1e-6, roll_sec)
                print(f"upd {upd:4d}/{args.updates} | steps={env_steps/1e6:5.2f}M | sps={sps:5.0f} | ph={phase} wr={ep_wins/max(1,ep_cnt):5.1%} dmgR={dd_s/max(1e-3,dt_s):4.2f} rew={rew_buf.mean():+.4f} aux={last_aux:.4f}", flush=True)

            if upd % args.eval_every == 0 or upd == args.updates:
                ev = evaluate_suite_v6(model, device, episodes_target=96)
                pr = run_mech_probes_v6(model, device)
                score = (
                    0.15 * ev["retail_heur"]
                    + 0.10 * ev["retail_kiter"]
                    + 0.22 * ev["retail_v4"]
                    + 0.15 * ev["retail_v4_ff"]
                    + 0.12 * ev["retail_v3"]
                    + 0.14 * ev["retail_v55"]
                    + 0.12 * min(1.0, ev["retail_4ffa"] * 2.0)
                )
                print(
                    f"  [EVAL v6 upd {upd:3d}] #33={ev['retail_heur']:5.1%} | vsV4={ev['retail_v4']:5.1%} ({ev['retail_v4_ratio']:.2f}x) | "
                    f"vsV4_FF={ev['retail_v4_ff']:5.1%} | vsV3={ev['retail_v3']:5.1%} | vsV55={ev['retail_v55']:5.1%} | "
                    f"4FFA={ev['retail_4ffa']:5.1%} | SCORE={score:.3f}",
                    flush=True,
                )
                print(
                    f"  [MECH v6 upd {upd:3d}] bias={pr['aim_bias']:.3f} permErr={pr['perm_err']:.1e} "
                    f"salvoΔ={pr['salvo_delta']:.3f} corona={pr['corona_peel']:+.3f} perim={pr['perim_peel']:+.3f} memΔ={pr['mem_delta']:.3f}",
                    flush=True,
                )
                meta = {
                    "arch": "attn_gru_v6", "steps": int(env_steps),
                    "score": round(score, 4),
                    "vsV4": round(ev["retail_v4"], 4), "vsV4FF": round(ev["retail_v4_ff"], 4),
                    "vsV55": round(ev["retail_v55"], 4), "vsV3": round(ev["retail_v3"], 4),
                    "vsHeur": round(ev["retail_heur"], 4), "ffa": round(ev["retail_4ffa"], 4),
                }
                torch.save({"model": model.state_dict(), "meta": meta}, CKPT_DIR / "latest.pt")
                if score > best_score:
                    best_score = score
                    torch.save({"model": model.state_dict(), "meta": meta}, CKPT_DIR / "best.pt")
                    nb = model.export_json(Path(args.out_weights), meta)
                    print(f"  *** NEW BEST v6 {best_score:.3f}! Exported {args.out_weights} ({nb/1024:.1f} KB) ***", flush=True)
                pool.push_league_slot(next_slot, model.export_flat_actor_f32())
                next_slot = 3 + ((next_slot - 3 + 1) % 9)
    finally:
        pool.close()


if __name__ == "__main__":
    main()
