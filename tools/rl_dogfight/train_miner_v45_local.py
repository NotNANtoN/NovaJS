#!/usr/bin/env python3
"""
Local Critic-Warmup + KL-Anchored Real-Retail Fine-Tune for Brain 2 (`Miner v4.5`, Apple M1 Pro).

Fixes the exact flaw that caused `Miner v3.5` to dip (untrained critic blasting the converged
`Miner v3` actor during the first 15 updates!):
  1. Phase 0 (20 updates): Freeze actor, fit critic (`value` head) ONLY on real-retail `v3` rollouts.
  2. Phase 1 (240 updates): Joint PPO from `Miner v3` with gentle `lr=8e-5`, KL anchor (`0.04`)
     to `Miner v3`, exact mirror augmentation, and large **64-env** real-retail eval every 30 updates!
  3. Never overwrites production weights — exports candidate JSON to `runs/v45_miner_retail.json`
     only when it strictly beats production `Miner v3` on the exact same 64-env real-retail suite!
"""

import argparse
import copy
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
from train_miner_v4_local import eval_miner_large
from train_real_miner_v3 import (
    ACT_DIM,
    MIRROR_OBS_IDX,
    OBS_DIM,
    ResMinerActorCriticV3,
    VecRealMinerPool,
)

REPO_ROOT = Path(__file__).resolve().parents[2]
PROD_MINER = REPO_ROOT / "nova" / "src" / "nova_plugin" / "conquest" / "miner_mlp_weights.json"
DEFAULT_OUT = REPO_ROOT / "tools" / "rl_dogfight" / "runs" / "v45_miner_retail.json"


def main() -> None:
    os.environ["NOVA_REQUIRE_RETAIL"] = "1"
    ap = argparse.ArgumentParser()
    ap.add_argument("--workers", type=int, default=8)
    ap.add_argument("--envs-per-worker", type=int, default=8)
    ap.add_argument("--rollout-steps", type=int, default=128)
    ap.add_argument("--critic-warmup", type=int, default=20)
    ap.add_argument("--updates", type=int, default=240)
    ap.add_argument("--lr", type=float, default=8e-5)
    ap.add_argument("--kl-coef", type=float, default=0.04)
    ap.add_argument("--eval-every", type=int, default=30)
    ap.add_argument("--seed", type=int, default=45120)
    ap.add_argument("--out-weights", type=str, default=str(DEFAULT_OUT))
    args = ap.parse_args()

    torch.manual_seed(args.seed); np.random.seed(args.seed)
    device = torch.device("mps" if torch.backends.mps.is_available() else "cpu")
    N = args.workers * args.envs_per_worker; T = args.rollout_steps
    print(f"[Miner v4.5 WARMUP+KL LOCAL] device={device} {args.workers}x{args.envs_per_worker}={N} warmup={args.critic_warmup} upd={args.updates} lr={args.lr} kl={args.kl_coef}", flush=True)

    model = ResMinerActorCriticV3().to(device)
    load_v3_actor_from_json(model, PROD_MINER)
    with torch.no_grad():
        model.turn_log_std.fill_(-1.35)

    anchor = copy.deepcopy(model).eval()
    for p in anchor.parameters():
        p.requires_grad_(False)

    eb0 = eval_miner_large(model, device)
    base_score = eb0["rl_tpm"] - 8.0 * max(0.0, eb0["rl_haz"] - 0.5)
    print(f"  [PROD v3 BASE 64-env] {eb0['rl_tpm']:.2f} t/m ({eb0['rl_rpm']:.2f} r/m, haz={eb0['rl_haz']:.2f}%, {eb0['ratio']:.2f}x) SCORE={base_score:.2f}", flush=True)

    pool = VecRealMinerPool(args.workers, args.envs_per_worker, seed=args.seed, flags=1)
    obs = pool.get_obs()

    obs_buf = np.zeros((T, N, OBS_DIM), np.float32)
    act_buf = np.zeros((T, N, ACT_DIM), np.float32)
    lp_buf = np.zeros((T, N), np.float32)
    rew_buf = np.zeros((T, N), np.float32)
    done_buf = np.zeros((T, N), np.float32)
    val_buf = np.zeros((T, N), np.float32)
    m_idx = torch.tensor(MIRROR_OBS_IDX, dtype=torch.long, device=device)

    actor_params = [
        p for n, p in model.named_parameters()
        if not n.startswith("v_")
    ]
    critic_params = [p for n, p in model.named_parameters() if n.startswith("v_")]
    opt_critic = torch.optim.AdamW(critic_params, lr=5e-4, eps=1e-5, weight_decay=1e-4)
    opt_all = torch.optim.AdamW(
        [{"params": actor_params, "lr": args.lr}, {"params": critic_params, "lr": args.lr * 3.0}],
        eps=1e-5, weight_decay=1e-4,
    )

    best_score = base_score
    try:
        # Phase 0: Critic warmup with frozen actor
        for wu in range(1, args.critic_warmup + 1):
            for t in range(T):
                obs_buf[t] = obs
                with torch.no_grad():
                    ea = model.act_deterministic(torch.from_numpy(obs).to(device))
                    v = model.value(torch.from_numpy(obs).to(device))
                val_buf[t] = v.cpu().numpy()
                obs, rew, done, _, _, _ = pool.step(ea.cpu().numpy())
                rew_buf[t] = rew; done_buf[t] = done
            with torch.no_grad():
                nv = model.value(torch.from_numpy(obs).to(device)).cpu().numpy()
            ret = np.zeros((T, N), np.float32); g = np.zeros(N, np.float32)
            for t in range(T - 1, -1, -1):
                nt = 1.0 - done_buf[t]; nxt = nv if t == T - 1 else val_buf[t + 1]
                g = (rew_buf[t] + 0.99 * nxt * nt - val_buf[t]) + 0.99 * 0.95 * nt * g
                ret[t] = g + val_buf[t]
            bo = torch.from_numpy(obs_buf.reshape(-1, OBS_DIM)).to(device)
            br = torch.from_numpy(ret.reshape(-1)).to(device)
            mb = 1024; last_vf = 0.0
            for _ in range(3):
                perm = torch.randperm(bo.shape[0], device=device)
                for st in range(0, bo.shape[0], mb):
                    ix = perm[st:st+mb]
                    loss = F.mse_loss(model.value(bo[ix]), br[ix])
                    opt_critic.zero_grad(); loss.backward(); nn.utils.clip_grad_norm_(critic_params, 1.0); opt_critic.step()
                    last_vf = float(loss.detach().item())
            if wu % 10 == 0:
                print(f"  [critic warmup {wu:2d}/{args.critic_warmup}] vf_mse={last_vf:.4f}", flush=True)

        # Phase 1: KL-anchored PPO fine-tune
        for upd in range(1, args.updates + 1):
            frac = upd / args.updates
            mult = 0.12 + 0.88 * 0.5 * (1.0 + math.cos(math.pi * frac))
            opt_all.param_groups[0]["lr"] = args.lr * mult
            opt_all.param_groups[1]["lr"] = args.lr * 3.0 * mult
            ent_coef = 0.0022 * (1.0 - frac) + 0.0004 * frac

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
            with torch.no_grad():
                mlp, _, _ = model.evaluate_actions(mo, ma)
                ref_lg, _, _ = anchor.actor_forward(bo)

            ao = torch.cat([bo, mo]); aa = torch.cat([ba, ma])
            alp = torch.cat([blp, mlp])
            aadv = torch.cat([badv, badv]); aadv = (aadv - aadv.mean()) / (aadv.std() + 1e-8)
            aret = torch.cat([bret, bret])
            mb = 1024; tot = ao.shape[0]; B0 = bo.shape[0]
            for _ in range(3):
                perm = torch.randperm(tot, device=device)
                for st in range(0, tot, mb):
                    ix = perm[st:st+mb]
                    nlp, ent, val = model.evaluate_actions(ao[ix], aa[ix])
                    rat = torch.exp(nlp - alp[ix])
                    ai = aadv[ix]
                    pg = torch.max(-ai * rat, -ai * rat.clamp(0.8, 1.2)).mean()
                    vf = 0.5 * F.mse_loss(val, aret[ix])
                    # Anchor on non-mirrored slice
                    cur_lg, _, _ = model.actor_forward(bo[ix % B0])
                    r_lg = ref_lg[ix % B0]
                    kl = (
                        F.mse_loss(torch.tanh(cur_lg[:, 0]), torch.tanh(r_lg[:, 0]))
                        + F.mse_loss(torch.sigmoid(cur_lg[:, 1:]), torch.sigmoid(r_lg[:, 1:]))
                    )
                    loss = pg + 0.5 * vf - ent_coef * ent.mean() + args.kl_coef * kl
                    opt_all.zero_grad(); loss.backward()
                    nn.utils.clip_grad_norm_(model.parameters(), 0.5); opt_all.step()
                    with torch.no_grad(): model.turn_log_std.clamp_(-1.75, -0.35)

            if upd % 20 == 0 or upd == 1:
                sps = (T * N) / max(1e-6, roll_sec); mins = (T * N * 0.05) / 60.0
                print(f"upd {upd:3d}/{args.updates} | sps={sps:5.0f} | roll={ts/mins:5.1f} t/m ({rs/mins:5.1f} r/m) | rew={rew_buf.mean():+.4f}", flush=True)

            if upd % args.eval_every == 0 or upd == args.updates:
                ev = eval_miner_large(model, device)
                sc = ev["rl_tpm"] - 8.0 * max(0.0, ev["rl_haz"] - 0.5)
                print(f"  [EVAL upd {upd:3d}] {ev['rl_tpm']:.2f} t/m ({ev['rl_rpm']:.2f} r/m, haz={ev['rl_haz']:.2f}%, {ev['ratio']:.2f}x) SCORE={sc:.2f}", flush=True)
                if sc > best_score:
                    best_score = sc
                    meta = {
                        "version": 4.5, "arch": "res_silu_rmsnorm",
                        "tonsPerMin": round(ev["rl_tpm"], 2),
                        "rocksPerMin": round(ev["rl_rpm"], 2),
                        "hazPct": round(ev["rl_haz"], 3),
                        "vsHeurRatio": round(ev["ratio"], 2),
                    }
                    nb = model.export_json(Path(args.out_weights), meta)
                    print(f"  *** NEW BEST MINER v4.5 {best_score:.2f} (vs base {base_score:.2f})! Exported {args.out_weights} ({nb/1024:.1f} KB) ***", flush=True)
    finally:
        pool.close()


if __name__ == "__main__":
    main()
