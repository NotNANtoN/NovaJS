#!/usr/bin/env python3
"""
Standalone Local 100%-Real-Retail From-Scratch PPO Trainer for Brain 2 (`Miner v4`, Apple M1 Pro).

Trains the drop-in `res_silu_rmsnorm` miner (`44 -> 64 -> Res(64) -> 4 + Skip(44->4)`, ~11.2 KB)
100% from scratch inside REAL retail EV Nova (`NOVA_REQUIRE_RETAIL=1`, `flags=1`) with:
  1. Symmetric BC warm-start (exact drifting asteroid intercept + ready ore scooping + corona/perim escape)
  2. Large 64-env real-retail eval (no small-sample selection bias!) comparing directly against
     production `Miner v3` (`139.69 t/m`, `102.94 r/m`, `haz=0.84%`, `3.85x` vs Heuristic).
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
from train_miner_v35_local import load_v3_actor_from_json
from train_real_miner_v3 import (
    ACT_DIM,
    MIRROR_OBS_IDX,
    OBS_DIM,
    ResMinerActorCriticV3,
    VecRealMinerPool,
)

REPO_ROOT = Path(__file__).resolve().parents[2]
PROD_MINER = REPO_ROOT / "nova" / "src" / "nova_plugin" / "conquest" / "miner_mlp_weights.json"
DEFAULT_OUT = REPO_ROOT / "tools" / "rl_dogfight" / "runs" / "v4_miner_retail.json"


@torch.no_grad()
def eval_miner_large(model: ResMinerActorCriticV3, device: torch.device, workers: int = 4, envs: int = 16, steps: int = 420) -> dict:
    model.eval()
    p_rl = VecRealMinerPool(workers, envs, seed=770_100, flags=1)
    obs = p_rl.get_obs()
    tons = 0.0; rocks = 0.0; haz = 0; tot = 0
    for _ in range(steps):
        a = model.act_deterministic(torch.from_numpy(obs).to(device)).cpu().numpy()
        obs, _, _, tg, rk, hz = p_rl.step(a)
        tons += float(tg.sum()); rocks += float(rk.sum()); haz += int((hz > 0.5).sum()); tot += len(obs)
    p_rl.close()
    mins = (tot * 0.05) / 60.0

    p_h = VecRealMinerPool(workers, envs, seed=770_100, flags=1)
    htons = 0.0; hrocks = 0.0; htot = 0
    for _ in range(steps):
        _, _, _, tg, rk, _ = p_h.step_heuristic()
        htons += float(tg.sum()); hrocks += float(rk.sum()); htot += envs * workers
    p_h.close()
    hmins = (htot * 0.05) / 60.0

    model.train()
    return {
        "rl_tpm": tons / mins,
        "rl_rpm": rocks / mins,
        "rl_haz": 100.0 * haz / max(1, tot),
        "heur_tpm": htons / hmins,
        "ratio": (tons / mins) / max(1e-3, htons / hmins),
    }


def warm_start_miner_bc(model: ResMinerActorCriticV3, device: torch.device, steps: int = 240) -> None:
    rng = np.random.default_rng(4044)
    opt = torch.optim.AdamW(model.parameters(), lr=3e-3)
    B = 256
    m_idx = torch.tensor(MIRROR_OBS_IDX, dtype=torch.long, device=device)
    for _ in range(steps):
        o = np.zeros((B, OBS_DIM), np.float32)
        o[:, 0] = rng.uniform(-0.8, 0.8, B); o[:, 1] = rng.uniform(-0.6, 0.9, B)
        o[:, 2] = np.clip(np.hypot(o[:, 0], o[:, 1]), 0, 1)
        o[:, 3] = rng.uniform(0.1, 1.0, B); o[:, 4] = rng.uniform(0.25, 0.95, B)
        o[:, 5] = rng.choice([0.0, 1.0], B)
        o[:, 6] = rng.uniform(0.4, 1.2, B); o[:, 7] = rng.uniform(0.4, 1.2, B)
        o[:, 8] = rng.choice([0.0, 1.0], B, p=[0.6, 0.4]); o[:, 9] = rng.uniform(0.35, 0.95, B)
        aa = rng.uniform(-math.pi, math.pi, B)
        o[:, 10] = np.sin(aa); o[:, 11] = np.cos(aa); o[:, 12] = rng.uniform(0.12, 0.95, B)
        o[:, 15] = rng.uniform(0.1, 1.0, B)
        la = aa + rng.uniform(-0.2, 0.2, B)
        o[:, 36] = np.sin(la); o[:, 37] = np.cos(la)
        has_ore = rng.random(B) < 0.55
        oa = rng.uniform(-math.pi, math.pi, B)
        od = rng.uniform(0.08, 0.75, B)
        o[:, 19] = np.where(has_ore, np.sin(oa) * od, 0.0)
        o[:, 20] = np.where(has_ore, np.cos(oa) * od, 0.0)
        o[:, 23] = np.where(has_ore, rng.uniform(0.1, 1.0, B), 0.0)
        o[:, 39] = np.where(has_ore, od, 1.0)
        sa = rng.uniform(-math.pi, math.pi, B)
        o[:, 32] = np.sin(sa); o[:, 33] = np.cos(sa)
        o[:, 34] = np.where(rng.random(B) < 0.20, rng.uniform(0.55, 1.0, B), 0.0)
        o[:, 35] = np.where(rng.random(B) < 0.20, rng.uniform(0.55, 1.0, B), 0.0)

        err = la.copy()
        err[has_ore] = oa[has_ore]
        star_m = o[:, 34] > 0.55
        perim_m = (o[:, 35] > 0.55) & (~star_m)
        err[star_m] = np.arctan2(-o[star_m, 32], -o[star_m, 33])
        err[perim_m] = np.arctan2(o[perim_m, 32], o[perim_m, 33])
        err = (err + math.pi) % (2 * math.pi) - math.pi
        tgt_turn = np.clip(err / 0.22, -1.0, 1.0).astype(np.float32)
        tgt_thr = (np.abs(err) < 1.25).astype(np.float32)
        tgt_brk = ((has_ore & (od < 0.16) & (o[:, 2] > 0.55)) | ((~has_ore) & (o[:, 12] < 0.22) & (o[:, 2] > 0.45))).astype(np.float32)
        tgt_fire = ((o[:, 12] * 900.0 <= np.maximum(300.0, o[:, 9] * 1000.0) * 0.92) & ((o[:, 8] > 0.5) | (np.abs(la) < 0.28))).astype(np.float32)

        xt = torch.from_numpy(o).to(device)
        xm = xt.clone(); xm[:, m_idx] = -xm[:, m_idx]
        x = torch.cat([xt, xm], 0)
        tt = torch.from_numpy(np.concatenate([tgt_turn, -tgt_turn]).astype(np.float32)).to(device)
        tb = torch.from_numpy(np.tile(np.stack([tgt_thr, tgt_brk, tgt_fire], 1).astype(np.float32), (2, 1))).to(device)
        lg, _, _ = model.actor_forward(x)
        loss = F.mse_loss(torch.tanh(lg[:, 0]), tt) + F.binary_cross_entropy_with_logits(lg[:, 1:], tb)
        opt.zero_grad(); loss.backward(); opt.step()


def main() -> None:
    os.environ["NOVA_REQUIRE_RETAIL"] = "1"
    ap = argparse.ArgumentParser()
    ap.add_argument("--workers", type=int, default=8)
    ap.add_argument("--envs-per-worker", type=int, default=8)
    ap.add_argument("--rollout-steps", type=int, default=128)
    ap.add_argument("--updates", type=int, default=320)
    ap.add_argument("--lr", type=float, default=3.2e-4)
    ap.add_argument("--eval-every", type=int, default=40)
    ap.add_argument("--seed", type=int, default=44110)
    ap.add_argument("--out-weights", type=str, default=str(DEFAULT_OUT))
    args = ap.parse_args()

    torch.manual_seed(args.seed); np.random.seed(args.seed)
    device = torch.device("mps" if torch.backends.mps.is_available() else "cpu")
    N = args.workers * args.envs_per_worker; T = args.rollout_steps
    print(f"[Miner v4 SCRATCH 100%-REAL-RETAIL] device={device} {args.workers}x{args.envs_per_worker}={N} updates={args.updates}", flush=True)

    # Measure production Miner v3 baseline on the EXACT same 64-env real-retail eval!
    base_m = ResMinerActorCriticV3().to(device)
    load_v3_actor_from_json(base_m, PROD_MINER)
    eb = eval_miner_large(base_m, device)
    base_score = eb["rl_tpm"] - 8.0 * max(0.0, eb["rl_haz"] - 0.5)
    print(f"  [PROD v3 BASE 64-env] {eb['rl_tpm']:.2f} t/m ({eb['rl_rpm']:.2f} r/m, haz={eb['rl_haz']:.2f}%, {eb['ratio']:.2f}x) SCORE={base_score:.2f}", flush=True)

    model = ResMinerActorCriticV3().to(device)
    warm_start_miner_bc(model, device, steps=240)
    opt = torch.optim.AdamW(model.parameters(), lr=args.lr, eps=1e-5, weight_decay=1e-4)
    pool = VecRealMinerPool(args.workers, args.envs_per_worker, seed=args.seed, flags=1)
    obs = pool.get_obs()

    obs_buf = np.zeros((T, N, OBS_DIM), np.float32)
    act_buf = np.zeros((T, N, ACT_DIM), np.float32)
    lp_buf = np.zeros((T, N), np.float32)
    rew_buf = np.zeros((T, N), np.float32)
    done_buf = np.zeros((T, N), np.float32)
    val_buf = np.zeros((T, N), np.float32)
    m_idx = torch.tensor(MIRROR_OBS_IDX, dtype=torch.long, device=device)

    best_score = base_score
    try:
        for upd in range(1, args.updates + 1):
            frac = upd / args.updates
            lr_now = args.lr * (0.10 + 0.90 * 0.5 * (1.0 + math.cos(math.pi * frac)))
            for pg in opt.param_groups: pg["lr"] = lr_now
            ent_coef = 0.004 * (1.0 - frac) + 0.0005 * frac

            t0 = time.perf_counter(); ts = 0.0; rs = 0.0
            for t in range(T):
                obs_buf[t] = obs
                ea, ra, lp, v = model.act_stochastic(torch.from_numpy(obs).to(device))
                act_buf[t] = ra.cpu().numpy(); lp_buf[t] = lp.cpu().numpy(); val_buf[t] = v.cpu().numpy()
                obs, rew, done, tg, rk, _ = pool.step(ea.cpu().numpy())
                rew_buf[t] = rew; done_buf[t] = done; ts += float(tg.sum()); rs += float(rk.sum())
            roll_sec = time.perf_counter() - t0

            with torch.no_grad():
                nv = model.value(torch.from_numpy(obs).to(device)).cpu().numpy()
            adv = np.zeros((T, N), np.float32); gae = np.zeros(N, np.float32)
            for t in range(T - 1, -1, -1):
                nt = 1.0 - done_buf[t]; nxt = nv if t == T - 1 else val_buf[t + 1]
                gae = (rew_buf[t] + 0.99 * nxt * nt - val_buf[t]) + 0.99 * 0.95 * nt * gae
                adv[t] = gae
            ret = adv + val_buf

            bo = torch.from_numpy(obs_buf.reshape(-1, OBS_DIM)).to(device)
            ba = torch.from_numpy(act_buf.reshape(-1, ACT_DIM)).to(device)
            blp = torch.from_numpy(lp_buf.reshape(-1)).to(device)
            badv = torch.from_numpy(adv.reshape(-1)).to(device)
            bret = torch.from_numpy(ret.reshape(-1)).to(device)
            mo = bo.clone(); mo[:, m_idx] = -mo[:, m_idx]
            ma = ba.clone(); ma[:, 0] = -ma[:, 0]
            with torch.no_grad(): mlp, _, _ = model.evaluate_actions(mo, ma)
            ao = torch.cat([bo, mo]); aa = torch.cat([ba, ma]); alp = torch.cat([blp, mlp])
            aadv = torch.cat([badv, badv]); aadv = (aadv - aadv.mean()) / (aadv.std() + 1e-8)
            aret = torch.cat([bret, bret])

            tot = ao.shape[0]; mb = tot // 8
            for _ in range(4):
                perm = torch.randperm(tot, device=device)
                for s in range(0, tot, mb):
                    idx = perm[s : s + mb]
                    nlp, ent, nval = model.evaluate_actions(ao[idx], aa[idx])
                    ratio = torch.exp(nlp - alp[idx]); ai = aadv[idx]
                    pg = torch.max(-ai * ratio, -ai * ratio.clamp(0.8, 1.2)).mean()
                    vf = 0.5 * F.mse_loss(nval, aret[idx])
                    lgo, _, _ = model.actor_forward(ao[idx])
                    om = ao[idx].clone(); om[:, m_idx] = -om[:, m_idx]
                    lgm, _, _ = model.actor_forward(om)
                    sym = F.mse_loss(torch.tanh(lgm[:, 0]), -torch.tanh(lgo[:, 0])) + F.mse_loss(torch.sigmoid(lgm[:, 1:]), torch.sigmoid(lgo[:, 1:]))
                    loss = pg + 0.5 * vf - ent_coef * ent.mean() + 0.25 * sym
                    opt.zero_grad(); loss.backward(); nn.utils.clip_grad_norm_(model.parameters(), 0.5); opt.step()
                    with torch.no_grad(): model.turn_log_std.clamp_(-1.75, 0.10)

            if upd % 20 == 0 or upd == 1:
                bmin = (T * N * 0.05) / 60.0
                print(f"upd {upd:3d}/{args.updates} | sps={(T*N)/max(1e-6,roll_sec):5.0f} | roll={ts/bmin:5.1f} t/m ({rs/bmin:4.1f} r/m) | rew={rew_buf.mean():+.4f}", flush=True)

            if upd % args.eval_every == 0 or upd == args.updates:
                ev = eval_miner_large(model, device)
                sc = ev["rl_tpm"] - 8.0 * max(0.0, ev["rl_haz"] - 0.5)
                print(f"  [EVAL upd {upd:3d}] {ev['rl_tpm']:.2f} t/m ({ev['rl_rpm']:.2f} r/m, haz={ev['rl_haz']:.2f}%, {ev['ratio']:.2f}x) SCORE={sc:.2f}", flush=True)
                if sc > best_score:
                    best_score = sc
                    meta = {
                        "arch": "res_silu_rmsnorm", "steps": upd * T * N,
                        "rlTonsPerMin": round(ev["rl_tpm"], 2), "heurTonsPerMin": round(ev["heur_tpm"], 2),
                        "speedupVsHeuristic": round(ev["ratio"], 3), "rlRocksPerMin": round(ev["rl_rpm"], 2),
                        "hazardPct": round(ev["rl_haz"], 3),
                    }
                    nb = model.export_json(Path(args.out_weights), meta)
                    print(f"  *** NEW BEST MINER v4 {ev['rl_tpm']:.2f} t/m ({ev['ratio']:.2f}x, haz={ev['rl_haz']:.2f}%) -> {args.out_weights} ({nb/1024:.1f} KB) ***", flush=True)
    finally:
        pool.close()


if __name__ == "__main__":
    main()
