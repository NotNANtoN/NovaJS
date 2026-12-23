#!/usr/bin/env python3
"""
High-sample, apples-to-apples real-retail EV Nova head-to-head arena evaluator (`NOVA_REQUIRE_RETAIL=1`).
Pits a candidate `deepsets_gru_v5` checkpoint against FULL-STRENGTH recurrent `v4-GRU` (Slot 0),
`v3 ResNet` (Slot 1), `#33 FollowAI`, `AceKiter`, and `4-FFA` (exact binomial ±SE).
"""
import argparse
import math
import os
import sys
from pathlib import Path

import numpy as np
import torch

sys.path.insert(0, str(Path(__file__).resolve().parent))
from train_dogfight_v5_local import (
    GRU_H,
    DeepSetsGruDogfightV5,
    VecRealDogfightV5Pool,
    run_mech_probes_v5,
)


@torch.no_grad()
def eval_matchup(
    model: DeepSetsGruDogfightV5,
    label: str,
    stage: int,
    flags: int,
    hp: float,
    kp: float,
    lp: float,
    target_eps: int,
    seed: int,
) -> dict:
    pool = VecRealDogfightV5Pool(4, 12, stage, seed=seed, flags=flags)
    pool.set_stage_all(stage, hp, kp, lp)
    obs = pool.reset_all(stage)
    h = torch.zeros(pool.total_envs, GRU_H)
    wins = 0.0
    eps = 0
    dealt = 0.0
    taken = 0.0
    steps = 0
    while eps < target_eps and steps < 900:
        a, h = model.act_deterministic_step(torch.from_numpy(obs), h)
        obs, _, done, won, dd, dt = pool.step(a.numpy())
        dealt += float(dd.sum())
        taken += float(dt.sum())
        h = h * torch.from_numpy(1.0 - done).unsqueeze(-1)
        di = np.where(done > 0.5)[0]
        if len(di) > 0:
            eps += len(di)
            wins += float(won[di].sum())
        steps += 1
    pool.close()
    wr = wins / max(1, eps)
    se = math.sqrt(max(1e-9, wr * (1.0 - wr)) / max(1, eps))
    ratio = dealt / max(1e-6, taken)
    print(f"  [{label:14s}] n={eps:3d}  WR={wr:5.1%} ± {se:4.1%}  dmgR={ratio:4.2f}x")
    return {"label": label, "n": eps, "wr": wr, "se": se, "dmgR": ratio}


def main() -> None:
    os.environ["NOVA_REQUIRE_RETAIL"] = "1"
    ap = argparse.ArgumentParser()
    ap.add_argument("--ckpt", required=True)
    ap.add_argument("--episodes", type=int, default=200)
    ap.add_argument("--seed", type=int, default=990_000)
    args = ap.parse_args()

    m = DeepSetsGruDogfightV5()
    ckpt = torch.load(args.ckpt, map_location="cpu")
    m.load_state_dict(ckpt["model"])
    m.eval()
    print(f"=== High-Sample Real-Retail Eval: {args.ckpt} (meta steps={ckpt.get('meta',{}).get('steps')}) ===")
    pr = run_mech_probes_v5(m, torch.device("cpu"))
    print("  Probes:", {k: round(v, 4) for k, v in pr.items()})
    eval_matchup(m, "vs #33Heur", 1, 1 | 2, 1.0, 0.0, 0.0, args.episodes, args.seed + 11)
    eval_matchup(m, "vs AceKiter", 1, 1 | 4, 0.0, 1.0, 0.0, args.episodes, args.seed + 23)
    eval_matchup(m, "vs v4-GRU", 1, 1 | 8, 0.0, 0.0, 1.0, args.episodes, args.seed + 37)
    eval_matchup(m, "vs v3 ResNet", 1, 1 | 16, 0.0, 0.0, 1.0, args.episodes, args.seed + 53)
    eval_matchup(m, "4-FFA Mixed", 3, 1, 0.30, 0.30, 0.40, args.episodes, args.seed + 71)


if __name__ == "__main__":
    main()
