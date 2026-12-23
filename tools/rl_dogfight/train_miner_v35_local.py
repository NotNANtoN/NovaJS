#!/usr/bin/env python3
"""
Standalone Local Real-Retail Fine-Tune for Brain 2 (`Miner v3.5`, Apple M1 Pro MPS/CPU).

Loads our committed `nova/src/nova_plugin/conquest/miner_mlp_weights.json` (v3 ResNet)
directly — zero dependency on remote `.pt` checkpoints — and fine-tunes on 100% REAL
retail EV Nova asteroids/ships/magnet (`NOVA_REQUIRE_RETAIL=1`) with stronger hazard
discipline (`-6.0 * max(0, haz - 0.3)`), exact mirror symmetry (`sym_coef = 0.25`),
and safe candidate output (never overwrites production weights unless strictly better).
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
from train_real_miner_v3 import (
    ACT_DIM,
    MIRROR_OBS_IDX,
    OBS_DIM,
    RES_H,
    ResMinerActorCriticV3,
    VecRealMinerPool,
    eval_miner,
)

REPO_ROOT = Path(__file__).resolve().parents[2]
COMMITTED_WEIGHTS = REPO_ROOT / "nova" / "src" / "nova_plugin" / "conquest" / "miner_mlp_weights.json"
DEFAULT_OUT = REPO_ROOT / "tools" / "rl_dogfight" / "runs" / "v35_miner_retail.json"


def load_v3_actor_from_json(model: ResMinerActorCriticV3, json_path: Path) -> None:
    d = json.loads(json_path.read_text())
    if d.get("arch") != "res_silu_rmsnorm" or d.get("obsDim") != OBS_DIM:
        raise ValueError(f"Expected v3 res_silu_rmsnorm miner weights at {json_path}")

    def dec(v, s, shape) -> torch.Tensor:
        if isinstance(v, str):
            arr = np.frombuffer(base64.b64decode(v), dtype=np.int8).astype(np.float32) * float(s)
        else:
            arr = np.array(v, dtype=np.float32) * float(s)
        return torch.from_numpy(arr.reshape(shape))

    with torch.no_grad():
        model.fc1.weight.copy_(dec(d["w1"], d.get("scaleW1", 1.0), (RES_H, OBS_DIM)))
        model.fc1.bias.copy_(torch.tensor(d["b1"], dtype=torch.float32))
        model.fc2.weight.copy_(dec(d["w2"], d.get("scaleW2", 1.0), (RES_H, RES_H)))
        model.fc2.bias.copy_(torch.tensor(d["b2"], dtype=torch.float32))
        model.fc3.weight.copy_(dec(d["w3"], d.get("scaleW3", 1.0), (ACT_DIM, RES_H)))
        model.fc3.bias.copy_(torch.tensor(d["b3"], dtype=torch.float32))
        model.fc_skip.weight.copy_(dec(d["wSkip"], d.get("scaleWskip", 1.0), (ACT_DIM, OBS_DIM)))


def main() -> None:
    os.environ["NOVA_REQUIRE_RETAIL"] = "1"
    ap = argparse.ArgumentParser()
    ap.add_argument("--workers", type=int, default=8)
    ap.add_argument("--envs-per-worker", type=int, default=8)
    ap.add_argument("--rollout-steps", type=int, default=128)
    ap.add_argument("--updates", type=int, default=90)
    ap.add_argument("--lr", type=float, default=1.5e-4)
    ap.add_argument("--eval-every", type=int, default=15)
    ap.add_argument("--seed", type=int, default=35026)
    ap.add_argument("--init-weights", type=str, default=str(COMMITTED_WEIGHTS))
    ap.add_argument("--out-weights", type=str, default=str(DEFAULT_OUT))
    args = ap.parse_args()

    torch.manual_seed(args.seed)
    np.random.seed(args.seed)
    device = torch.device("mps" if torch.backends.mps.is_available() else ("cuda" if torch.cuda.is_available() else "cpu"))

    N = args.workers * args.envs_per_worker
    T = args.rollout_steps
    print(f"[Miner v3.5 LOCAL REAL-RETAIL] device={device} workers={args.workers}x{args.envs_per_worker}={N} updates={args.updates}", flush=True)

    model = ResMinerActorCriticV3().to(device)
    load_v3_actor_from_json(model, Path(args.init_weights))
    with torch.no_grad():
        model.turn_log_std.fill_(-1.10)  # std = 0.33 fresh exploration

    opt = torch.optim.AdamW(model.parameters(), lr=args.lr, eps=1e-5, weight_decay=1e-4)
    pool = VecRealMinerPool(args.workers, args.envs_per_worker, seed=args.seed, flags=1)
    obs = pool.get_obs()

    obs_buf = np.zeros((T, N, OBS_DIM), dtype=np.float32)
    act_buf = np.zeros((T, N, ACT_DIM), dtype=np.float32)
    lp_buf = np.zeros((T, N), dtype=np.float32)
    rew_buf = np.zeros((T, N), dtype=np.float32)
    done_buf = np.zeros((T, N), dtype=np.float32)
    val_buf = np.zeros((T, N), dtype=np.float32)
    mirror_idx_t = torch.tensor(MIRROR_OBS_IDX, dtype=torch.long, device=device)

    ev0 = eval_miner(model, device, workers=4, envs=8)
    best_score = ev0["rl_tons_per_min"] - 6.0 * max(0.0, ev0["rl_haz_pct"] - 0.3)
    print(
        f"  [EVAL upd   0 (v3 base)] RL={ev0['rl_tons_per_min']:.1f} t/m ({ev0['rl_rocks_per_min']:.1f} r/m, haz={ev0['rl_haz_pct']:.2f}%) "
        f"vs Heur={ev0['heur_tons_per_min']:.1f} t/m ({ev0['rl_tons_per_min']/max(1e-3, ev0['heur_tons_per_min']):.2f}x) | SCORE={best_score:.1f}",
        flush=True,
    )

    try:
        for upd in range(1, args.updates + 1):
            frac = upd / args.updates
            lr_now = args.lr * (0.15 + 0.85 * 0.5 * (1.0 + math.cos(math.pi * frac)))
            for pg in opt.param_groups:
                pg["lr"] = lr_now
            ent_coef = 0.003 * (1.0 - frac) + 0.0006 * frac

            t0 = time.perf_counter()
            tons_s = 0.0
            rocks_s = 0.0
            for t in range(T):
                obs_buf[t] = obs
                ea, ra, lp, v = model.act_stochastic(torch.from_numpy(obs).to(device))
                act_buf[t] = ra.cpu().numpy()
                lp_buf[t] = lp.cpu().numpy()
                val_buf[t] = v.cpu().numpy()
                obs, rew, done, tg, rk, _ = pool.step(ea.cpu().numpy())
                rew_buf[t] = rew
                done_buf[t] = done
                tons_s += float(tg.sum())
                rocks_s += float(rk.sum())
            roll_sec = time.perf_counter() - t0

            with torch.no_grad():
                nv = model.value(torch.from_numpy(obs).to(device)).cpu().numpy()
            adv = np.zeros((T, N), dtype=np.float32)
            gae = np.zeros(N, dtype=np.float32)
            for t in range(T - 1, -1, -1):
                nt = 1.0 - done_buf[t]
                nxt = nv if t == T - 1 else val_buf[t + 1]
                gae = (rew_buf[t] + 0.99 * nxt * nt - val_buf[t]) + 0.99 * 0.95 * nt * gae
                adv[t] = gae
            ret = adv + val_buf

            bo = torch.from_numpy(obs_buf.reshape(-1, OBS_DIM)).to(device)
            ba = torch.from_numpy(act_buf.reshape(-1, ACT_DIM)).to(device)
            blp = torch.from_numpy(lp_buf.reshape(-1)).to(device)
            badv = torch.from_numpy(adv.reshape(-1)).to(device)
            bret = torch.from_numpy(ret.reshape(-1)).to(device)

            mo = bo.clone()
            mo[:, mirror_idx_t] = -mo[:, mirror_idx_t]
            ma = ba.clone()
            ma[:, 0] = -ma[:, 0]
            with torch.no_grad():
                mlp, _, _ = model.evaluate_actions(mo, ma)

            ao = torch.cat([bo, mo])
            aa = torch.cat([ba, ma])
            alp = torch.cat([blp, mlp])
            aadv = torch.cat([badv, badv])
            aadv = (aadv - aadv.mean()) / (aadv.std() + 1e-8)
            aret = torch.cat([bret, bret])

            tot = ao.shape[0]
            mb = tot // 8
            for _ in range(4):
                perm = torch.randperm(tot, device=device)
                for s in range(0, tot, mb):
                    idx = perm[s : s + mb]
                    nlp, ent, nval = model.evaluate_actions(ao[idx], aa[idx])
                    ratio = torch.exp(nlp - alp[idx])
                    ai = aadv[idx]
                    pg = torch.max(-ai * ratio, -ai * ratio.clamp(0.8, 1.2)).mean()
                    vf = 0.5 * F.mse_loss(nval, aret[idx])

                    lgo, _, _ = model.actor_forward(ao[idx])
                    om = ao[idx].clone()
                    om[:, mirror_idx_t] = -om[:, mirror_idx_t]
                    lgm, _, _ = model.actor_forward(om)
                    sym = (
                        F.mse_loss(torch.tanh(lgm[:, 0]), -torch.tanh(lgo[:, 0]))
                        + F.mse_loss(torch.sigmoid(lgm[:, 1:]), torch.sigmoid(lgo[:, 1:]))
                    )
                    loss = pg + 0.5 * vf - ent_coef * ent.mean() + 0.25 * sym
                    opt.zero_grad()
                    loss.backward()
                    nn.utils.clip_grad_norm_(model.parameters(), 0.5)
                    opt.step()
                    with torch.no_grad():
                        model.turn_log_std.clamp_(-1.75, 0.10)

            if upd % 5 == 0 or upd == 1:
                sps = (T * N) / max(1e-6, roll_sec)
                bmin = (T * N * 0.05) / 60.0
                print(
                    f"upd {upd:3d}/{args.updates} | sps={sps:5.0f} | roll={tons_s/bmin:5.1f} t/m ({rocks_s/bmin:4.1f} r/m) | rew={rew_buf.mean():+.4f}",
                    flush=True,
                )

            if upd % args.eval_every == 0 or upd == args.updates:
                ev = eval_miner(model, device, workers=4, envs=8)
                sc = ev["rl_tons_per_min"] - 6.0 * max(0.0, ev["rl_haz_pct"] - 0.3)
                ratio = ev["rl_tons_per_min"] / max(1e-3, ev["heur_tons_per_min"])
                print(
                    f"  [EVAL upd {upd:3d}] RL={ev['rl_tons_per_min']:.1f} t/m ({ev['rl_rocks_per_min']:.1f} r/m, haz={ev['rl_haz_pct']:.2f}%) "
                    f"vs Heur={ev['heur_tons_per_min']:.1f} t/m ({ratio:.2f}x) | SCORE={sc:.1f}",
                    flush=True,
                )
                if sc > best_score:
                    best_score = sc
                    meta = {
                        "arch": "res_silu_rmsnorm",
                        "steps": 6_500_000 + upd * T * N,
                        "rlTonsPerMin": round(ev["rl_tons_per_min"], 2),
                        "heurTonsPerMin": round(ev["heur_tons_per_min"], 2),
                        "speedupVsHeuristic": round(ratio, 3),
                        "rlRocksPerMin": round(ev["rl_rocks_per_min"], 2),
                        "hazardPct": round(ev["rl_haz_pct"], 3),
                    }
                    nb = model.export_json(Path(args.out_weights), meta)
                    print(
                        f"  *** NEW BEST MINER v3.5 {ev['rl_tons_per_min']:.1f} t/m ({ratio:.2f}x, haz={ev['rl_haz_pct']:.2f}%) -> {args.out_weights} ({nb/1024:.1f} KB) ***",
                        flush=True,
                    )
    finally:
        pool.close()


if __name__ == "__main__":
    main()
