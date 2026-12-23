#!/usr/bin/env python3
"""
Closed-Loop Real-Retail PPO Trainer for Hybrid Pure-BitNet Micro-Dogfighter (local M1 Pro MPS).

Tests whether closed-loop RL rollouts close the offline distillation gap we measured in
`exp_bitnet_dogfight.py` for:
  - `w1a1_bin` (`R=112` 2x-wide trunk, `26.0 KB`, **4.73x faster** pure-JS XNOR+Popcount!)
  - `ternary_ste` (`R=56` or `R=112`, `17.5-30.4 KB`, **1.38x faster** pure-JS SparseAddSub!)
  - `morris_tern` (`R=56`, `17.5 KB`, pure v23.1 8-bit Exponential Morris conviction counters!)

Uses clean cosine LR decay + teacher KL warmup (`kl -> 0`) + real-retail 4-FFA & asymmetric 1v1
self-play league against `v3`, `v4-GRU`, `v7.8`, and `#33 FollowAI`!
"""

import argparse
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
from exp_bitnet_dogfight import (
    TEACHER_CKPT,
    HybridBitNetDogfight,
    collect_teacher_dataset,
    ternarize_ste,
)
from train_dogfight_v5_local import (
    ACT_DIM,
    OBS_DIM,
    V5_CORE_DIM,
    VecRealDogfightV5Pool,
)
from train_dogfight_v7_local import (
    DualAttnGru28DogfightV7,
    V7_GRU_H,
    V7_TRUNK_IN,
    evaluate_suite_v7,
    rms_norm_silu,
)

REPO_ROOT = Path(__file__).resolve().parents[2]
OUT_DIR = REPO_ROOT / "tools" / "rl_dogfight" / "runs" / "bitnet_ppo"


class BitNetActorCritic(HybridBitNetDogfight):
    def __init__(self, teacher: DualAttnGru28DogfightV7, trunk_mode: str, res_h: int):
        super().__init__(teacher, trunk_mode=trunk_mode, res_h=res_h)
        self.turn_log_std = nn.Parameter(torch.tensor([-1.05]))
        # FP32 critic (never deployed to production JS!)
        self.v_in = nn.Linear(V7_TRUNK_IN + V7_GRU_H, 128)
        self.v_r1 = nn.Linear(128, 128)
        self.v_out = nn.Linear(128, 1)

    def value(self, z: torch.Tensor, h: torch.Tensor) -> torch.Tensor:
        v0 = rms_norm_silu(self.v_in(torch.cat([z.detach(), h.detach()], dim=-1)))
        return self.v_out(v0 + rms_norm_silu(self.v_r1(v0))).squeeze(-1)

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

    def forward_seq(self, obs_seq: torch.Tensor, done_seq: torch.Tensor, h0: torch.Tensor):
        T_s = obs_seq.shape[0]
        h = h0
        lgs, hs, zs = [], [], []
        for t in range(T_s):
            if t > 0:
                h = h * (1.0 - done_seq[t - 1]).unsqueeze(-1)
            lg, h, z = self.step_actor(obs_seq[t], h)
            lgs.append(lg); hs.append(h); zs.append(z)
        return torch.stack(lgs, 0), torch.stack(hs, 0), torch.stack(zs, 0)


def distill_warmup(model: BitNetActorCritic, teacher: DualAttnGru28DogfightV7, device: torch.device, epochs: int = 24) -> None:
    obs_np, lg_np, done_np = collect_teacher_dataset(teacher, device, workers=4, epw=8, steps=320)
    T, N, _ = obs_np.shape
    seq_len = 16; K = T // seq_len
    to_seq = lambda a: a[: K * seq_len].reshape(K, seq_len, N, *a.shape[2:]).transpose(1, 0, 2, *range(3, a.ndim + 1)).reshape(seq_len, K * N, *a.shape[2:])
    s_obs = torch.from_numpy(to_seq(obs_np)).to(device)
    s_lg = torch.from_numpy(to_seq(lg_np)).to(device)
    s_done = torch.from_numpy(to_seq(done_np)).to(device)
    params = [p for n, p in model.named_parameters() if p.requires_grad and not n.startswith("v_")]
    base_lr = 1.2e-3 if model.trunk_mode != "morris_tern" else 5.0e-4
    opt = torch.optim.AdamW(params, lr=base_lr, weight_decay=1e-4)
    total_seqs = K * N
    for ep in range(1, epochs + 1):
        lr_now = base_lr * (0.10 + 0.90 * 0.5 * (1.0 + math.cos(math.pi * ep / epochs)))
        for pg in opt.param_groups: pg["lr"] = lr_now
        perm = torch.randperm(total_seqs, device=device)
        ep_l = 0.0; ep_n = 0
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
            if model.trunk_mode == "morris_tern":
                for bl in model.bit_layers():
                    if bl._last_w_eff.grad is not None:
                        bl.morris_step(bl._last_w_eff.grad.detach(), step_rate=1.6 * (1.0 - 0.6 * ep / epochs))
            nn.utils.clip_grad_norm_(params, 1.0); opt.step()
            ep_l += float(loss.item()); ep_n += 1
        if ep in (1, epochs // 2, epochs):
            print(f"  [WARM {model.trunk_mode} R={model.res_h}] ep {ep:2d}/{epochs} loss={ep_l/max(1,ep_n):.5f}", flush=True)


def main() -> None:
    os.environ["NOVA_REQUIRE_RETAIL"] = "1"
    ap = argparse.ArgumentParser()
    ap.add_argument("--mode", type=str, default="w1a1_bin", choices=["w1a1_bin", "ternary_ste", "morris_tern"])
    ap.add_argument("--res-h", type=int, default=112)
    ap.add_argument("--updates", type=int, default=120)
    ap.add_argument("--workers", type=int, default=8)
    ap.add_argument("--epw", type=int, default=8)
    ap.add_argument("--lr", type=float, default=1.6e-4)
    ap.add_argument("--eval-every", type=int, default=30)
    ap.add_argument("--seed", type=int, default=15801)
    args = ap.parse_args()

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    torch.manual_seed(args.seed); np.random.seed(args.seed)
    device = torch.device("mps" if torch.backends.mps.is_available() else "cpu")
    teacher = DualAttnGru28DogfightV7().to(device)
    teacher.load_state_dict(torch.load(TEACHER_CKPT, map_location=device)["model"])
    teacher.eval()

    model = BitNetActorCritic(teacher, trunk_mode=args.mode, res_h=args.res_h).to(device)
    print(f"[BitNet PPO] mode={args.mode} res_h={args.res_h} est={model.est_json_kb():.1f}KB device={device}", flush=True)
    distill_warmup(model, teacher, device, epochs=24)

    ev0 = evaluate_suite_v7(model, device, episodes_target=192)
    print(f"  [WARM EVAL] #33={ev0['retail_heur']:5.1%} | vsV4={ev0['retail_v4']:5.1%} | vsV78={ev0['retail_v6']:5.1%} | vsV3={ev0['retail_v3']:5.1%} | 4FFA={ev0['retail_4ffa']:5.1%}", flush=True)

    N = args.workers * args.epw; T = 128; seq_len = 32; K = T // seq_len; batch_size = T * N
    params = [p for p in model.parameters() if p.requires_grad]
    opt = torch.optim.AdamW(params, lr=args.lr, eps=1e-5, weight_decay=1e-4)
    pool = VecRealDogfightV5Pool(args.workers, args.epw, stage=2, seed=args.seed, flags=1 | 64 | 128 | 256 | 8192)
    pool.set_mixed_stages([(3 if wi % 2 == 0 else 2, 0.25, 0.13, 0.62) for wi in range(args.workers)])
    obs = pool.get_obs(); h_cur = torch.zeros(N, V7_GRU_H, device=device)

    obs_buf = np.zeros((T, N, OBS_DIM), dtype=np.float32)
    h_buf = np.zeros((T, N, V7_GRU_H), dtype=np.float32)
    act_buf = np.zeros((T, N, ACT_DIM), dtype=np.float32)
    lp_buf = np.zeros((T, N), dtype=np.float32)
    rew_buf = np.zeros((T, N), dtype=np.float32)
    done_buf = np.zeros((T, N), dtype=np.float32)
    val_buf = np.zeros((T, N), dtype=np.float32)
    best_sc = 0.0
    try:
        for upd in range(1, args.updates + 1):
            frac = upd / args.updates
            lr_now = args.lr * (0.12 + 0.88 * 0.5 * (1.0 + math.cos(math.pi * frac)))
            for pg in opt.param_groups: pg["lr"] = lr_now
            ent_coef = 0.0020 * (1.0 - frac) + 0.0004 * frac
            t0 = time.perf_counter()
            for t in range(T):
                obs_buf[t] = obs; h_buf[t] = h_cur.cpu().numpy()
                env_a, raw_a, lp, val, h_next = model.act_stochastic_step(torch.from_numpy(obs).to(device), h_cur)
                act_buf[t] = raw_a.cpu().numpy(); lp_buf[t] = lp.cpu().numpy(); val_buf[t] = val.cpu().numpy()
                obs, rew, done, _, _, _ = pool.step(env_a.cpu().numpy())
                rew_buf[t] = rew; done_buf[t] = done
                h_cur = h_next * torch.from_numpy(1.0 - done).to(device).unsqueeze(-1)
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
            to_seq = lambda a: a.reshape(K, seq_len, N, *a.shape[2:]).transpose(1, 0, 2, *range(3, a.ndim + 1)).reshape(seq_len, K * N, *a.shape[2:])
            s_obs = torch.from_numpy(to_seq(obs_buf)).to(device)
            s_act = torch.from_numpy(to_seq(act_buf)).to(device)
            s_lp = torch.from_numpy(to_seq(lp_buf)).to(device)
            s_done = torch.from_numpy(to_seq(done_buf)).to(device)
            s_adv = torch.from_numpy(to_seq(adv)).to(device)
            s_adv = (s_adv - s_adv.mean()) / (s_adv.std() + 1e-8)
            s_ret = torch.from_numpy(to_seq(ret)).to(device)
            s_h0 = torch.from_numpy(h_buf[::seq_len].reshape(K * N, V7_GRU_H)).to(device)
            for _ in range(3):
                perm = torch.randperm(K * N, device=device)
                for st in range(0, K * N, 64):
                    idx = perm[st : st + 64]
                    lg, hs, zs = model.forward_seq(s_obs[:, idx], s_done[:, idx], s_h0[idx])
                    vs = model.value(zs.reshape(-1, V7_TRUNK_IN), hs.reshape(-1, V7_GRU_H)).reshape(seq_len, -1)
                    dt = torch.distributions.Normal(torch.tanh(lg[:, :, 0]), torch.exp(model.turn_log_std.clamp(-1.60, -0.20)))
                    db = torch.distributions.Bernoulli(logits=lg[:, :, 1:5])
                    nlp = dt.log_prob(s_act[:, idx, 0]) + db.log_prob(s_act[:, idx, 1:5]).sum(dim=-1)
                    ent = dt.entropy() + db.entropy().sum(dim=-1)
                    rat = torch.exp(nlp - s_lp[:, idx]); ai = s_adv[:, idx]
                    pg = torch.max(-ai * rat, -ai * rat.clamp(0.8, 1.2)).mean()
                    vf = 0.5 * F.mse_loss(vs, s_ret[:, idx])
                    loss = pg + 0.5 * vf - ent_coef * ent.mean()
                    opt.zero_grad(); loss.backward()
                    if model.trunk_mode == "morris_tern":
                        for bl in model.bit_layers():
                            if bl._last_w_eff.grad is not None:
                                bl.morris_step(bl._last_w_eff.grad.detach(), step_rate=0.9 * (1.0 - 0.7 * frac))
                    nn.utils.clip_grad_norm_(params, 0.5); opt.step()
            if upd % 15 == 0 or upd == 1:
                print(f"upd {upd:3d}/{args.updates} ({roll_sec:4.1f}s) | rew={rew_buf.mean():+.4f}", flush=True)
            if upd % args.eval_every == 0 or upd == args.updates:
                ev = evaluate_suite_v7(model, device, episodes_target=192)
                sc = 0.16 * ev["retail_heur"] + 0.14 * ev["retail_v4"] + 0.20 * ev["retail_v3"] + 0.26 * ev["retail_v6"] + 0.10 * ev["retail_v6_ff"] + 0.14 * min(1.0, ev["retail_4ffa"] * 2.5)
                print(f"  [EVAL {args.mode}-{args.res_h} upd {upd:3d}] #33={ev['retail_heur']:5.1%} | vsV4={ev['retail_v4']:5.1%} | vsV78={ev['retail_v6']:5.1%} | vsV3={ev['retail_v3']:5.1%} | 4FFA={ev['retail_4ffa']:5.1%} | SC={sc:.3f}", flush=True)
                if sc > best_sc:
                    best_sc = sc
                    torch.save({"model": model.state_dict(), "mode": args.mode, "res_h": args.res_h, "ev": ev, "sc": sc}, OUT_DIR / f"best_{args.mode}_{args.res_h}.pt")
    finally:
        pool.close()


if __name__ == "__main__":
    main()
