#!/usr/bin/env python3
"""
Local KL-Anchored Rolling-League Self-Play PPO Trainer for Brain 3 (`Macro v5`, Apple M1 Pro).

Co-trains ALL THREE Macro heads directly on top of our NEW `v6 Attn-DeepSets+GRU` Dogfighter
+ best Miner + fixed exact-commodity-price `sellableValueAtPlanet` in `rl_tactical_bridge.ts`!

Key upgrades over Macro v4:
  1. **Rolling League of past Macro checkpoints** (true Macro-vs-Macro self-play via `oppWeights`!)
  2. **KL anchor penalty (`kl_coef = 0.08`)** to `Macro v4` prevents reckless suicide drift!
  3. **Exact commodity-priced trade-value features** (`rl_tactical_bridge.ts` fix).
  4. **Triple 12x180s unseen real-retail eval** (`vs #33 Heur`, `vs frozen v3 RL`, `vs frozen Macro v4`)!
"""

import argparse
import copy
import json
import math
import os
import sys
import time
from pathlib import Path
from typing import Dict, List

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F

sys.path.insert(0, str(Path(__file__).resolve().parent))
from train_macro_v4_local import load_macro_from_json
from train_real_macro_v3 import (
    DOCK_H1,
    DOCK_OBS,
    MODE_ACT,
    MODE_H,
    MODE_OBS,
    SHOP_DIM,
    SHOP_H1,
    MacroBrain3V3,
    MacroWorkerProc,
    masked_log_probs,
)

REPO_ROOT = Path(__file__).resolve().parents[2]
WORKER_SCRIPT = REPO_ROOT / "tools" / "rl_dogfight" / "runs" / "macro_worker.mjs"
PROD_MACRO = REPO_ROOT / "nova" / "src" / "nova_plugin" / "conquest" / "macro_policy_mlp_weights.json"
V3_MACRO = REPO_ROOT / "nova" / "src" / "nova_plugin" / "conquest" / "macro_policy_v3_weights.json"
DEFAULT_OUT = REPO_ROOT / "tools" / "rl_dogfight" / "runs" / "v5_macro_retail.json"
CKPT_DIR = REPO_ROOT / "tools" / "rl_dogfight" / "checkpoints" / "real_macro_v5_local"


def eval_vs(workers, weights_dict: Dict, opp_mode: str, opp_weights: Dict, seed_base: int, n: int = 12, dur: int = 180) -> Dict[str, float]:
    res = []
    done = 0
    while done < n:
        b = min(len(workers), n - done)
        for wi in range(b):
            workers[wi].send({
                "cmd": "run",
                "weights": weights_dict,
                "oppWeights": opp_weights,
                "seed": seed_base + (done + wi) * 103,
                "durationSec": dur,
                "rlFraction": 0.5,
                "opponentMode": opp_mode,
                "temp": 1.0,
                "deterministic": True,
                "forceRetail": True,
            })
        for wi in range(b):
            res.append(workers[wi].recv())
        done += b
    return {
        "rl_t": float(np.mean([r["stats"]["rlAvgTier"] for r in res])),
        "op_t": float(np.mean([r["stats"]["heurAvgTier"] for r in res])),
        "rl_w": float(np.mean([r["stats"]["rlAvgWorth"] for r in res])),
        "op_w": float(np.mean([r["stats"]["heurAvgWorth"] for r in res])),
        "rl_o": float(np.mean([r["stats"]["rlAvgOutfits"] for r in res])),
        "rl_k": float(sum(r["stats"]["rlKills"] for r in res)),
        "rl_d": float(sum(r["stats"]["rlDeaths"] for r in res)),
        "op_k": float(sum(r["stats"]["heurKills"] for r in res)),
        "op_d": float(sum(r["stats"]["heurDeaths"] for r in res)),
    }


def triple_eval(workers, weights_dict: Dict, v3_w: Dict, v4_w: Dict, label: str, n: int = 12) -> Dict[str, float]:
    eh = eval_vs(workers, weights_dict, "heuristic", v3_w, 930_000, n=n)
    e3 = eval_vs(workers, weights_dict, "v3", v3_w, 940_000, n=n)
    e4 = eval_vs(workers, weights_dict, "v3", v4_w, 950_000, n=n)
    print(f"  [EVAL {label} vs Heur  x{n}] RL T={eh['rl_t']:.2f} (${eh['rl_w']/1e3:.1f}k, out={eh['rl_o']:.2f}) vs T={eh['op_t']:.2f} (${eh['op_w']/1e3:.1f}k)", flush=True)
    print(f"  [EVAL {label} vs v3RL  x{n}] RL T={e3['rl_t']:.2f} (${e3['rl_w']/1e3:.1f}k, K/D={int(e3['rl_k'])}/{int(e3['rl_d'])}) vs T={e3['op_t']:.2f} (${e3['op_w']/1e3:.1f}k)", flush=True)
    print(f"  [EVAL {label} vs M_v4  x{n}] RL T={e4['rl_t']:.2f} (${e4['rl_w']/1e3:.1f}k, K/D={int(e4['rl_k'])}/{int(e4['rl_d'])}) vs T={e4['op_t']:.2f} (${e4['op_w']/1e3:.1f}k)", flush=True)
    sc_h = (eh["rl_t"] - eh["op_t"]) * 1.5 + (eh["rl_w"] - eh["op_w"]) / 80_000.0
    sc_3 = (e3["rl_t"] - e3["op_t"]) * 2.0 + (e3["rl_w"] - e3["op_w"]) / 60_000.0
    sc_4 = (e4["rl_t"] - e4["op_t"]) * 2.5 + (e4["rl_w"] - e4["op_w"]) / 60_000.0
    sc = 0.30 * sc_h + 0.30 * sc_3 + 0.40 * sc_4
    print(f"  => TRIPLE MACRO v5 SCORE={sc:+.3f} (h={sc_h:+.2f}, v3={sc_3:+.2f}, v4={sc_4:+.2f})", flush=True)
    return {"score": sc, "eh": eh, "e3": e3, "e4": e4}


def main() -> None:
    os.environ["NOVA_REQUIRE_RETAIL"] = "1"
    ap = argparse.ArgumentParser()
    ap.add_argument("--workers", type=int, default=8)
    ap.add_argument("--updates", type=int, default=120)
    ap.add_argument("--duration-sec", type=int, default=200)
    ap.add_argument("--lr", type=float, default=1.4e-4)
    ap.add_argument("--kl-coef", type=float, default=0.10)
    ap.add_argument("--eval-every", type=int, default=15)
    ap.add_argument("--seed", type=int, default=55099)
    ap.add_argument("--out-weights", type=str, default=str(DEFAULT_OUT))
    args = ap.parse_args()

    torch.manual_seed(args.seed); np.random.seed(args.seed)
    device = torch.device("cpu")
    CKPT_DIR.mkdir(parents=True, exist_ok=True)

    v3_w = json.loads(V3_MACRO.read_text())
    v4_w = json.loads(PROD_MACRO.read_text())

    model = MacroBrain3V3().to(device)
    load_macro_from_json(model, PROD_MACRO)
    anchor = copy.deepcopy(model).eval()
    for p in anchor.parameters():
        p.requires_grad_(False)

    opt = torch.optim.AdamW(model.parameters(), lr=args.lr, eps=1e-5, weight_decay=1e-4)
    workers = [MacroWorkerProc(WORKER_SCRIPT) for _ in range(args.workers)]
    league: List[Dict] = [v4_w, v3_w]

    print(f"[Macro v5 KL-League LOCAL on v6] workers={args.workers} dur={args.duration_sec}s updates={args.updates} kl={args.kl_coef}", flush=True)
    try:
        ev0 = triple_eval(workers, model.to_weights_dict({}, quantize=False), v3_w, v4_w, "upd   0 (M_v4 base)", n=12)
        best_score = ev0["score"]
        total_matches = 0
        for upd in range(1, args.updates + 1):
            frac = upd / args.updates
            lr_now = args.lr * (0.12 + 0.88 * 0.5 * (1.0 + math.cos(math.pi * frac)))
            for pg in opt.param_groups:
                pg["lr"] = lr_now
            temp = 0.68 * (1.0 - frac) + 0.25 * frac
            ent_coef = 0.016 * (1.0 - frac) + 0.004 * frac
            w_dict = model.to_weights_dict({}, quantize=False)

            t0 = time.perf_counter()
            for wi, w in enumerate(workers):
                r_mod = (upd + wi) % 12
                if r_mod < 2:
                    rl_frac = 1.0; opp_mode = "heuristic"; opp_w = v4_w
                elif r_mod < 6:
                    rl_frac = 0.5; opp_mode = "heuristic"; opp_w = v3_w
                elif r_mod < 9:
                    rl_frac = 0.5; opp_mode = "v3"; opp_w = v3_w
                else:
                    rl_frac = 0.5; opp_mode = "v3"; opp_w = league[(upd + wi) % len(league)]
                w.send({
                    "cmd": "run", "weights": w_dict, "oppWeights": opp_w,
                    "seed": args.seed + upd * 1000 + wi * 41,
                    "durationSec": args.duration_sec, "rlFraction": rl_frac,
                    "opponentMode": opp_mode, "temp": temp, "deterministic": False, "forceRetail": True,
                })
            batch_res = [w.recv() for w in workers]
            roll_sec = time.perf_counter() - t0
            total_matches += len(workers)

            m_obs, m_mask, m_act, m_rew, m_done = [], [], [], [], []
            d_obs, d_act, d_rew = [], [], []
            s_cands, s_act, s_rew = [], [], []
            rl_t, rl_w, rl_o = [], [], []
            mode_counts = np.zeros(MODE_ACT, dtype=np.int64)
            for res in batch_res:
                st = res["stats"]
                rl_t.append(st["rlAvgTier"]); rl_w.append(st["rlAvgWorth"]); rl_o.append(st["rlAvgOutfits"])
                mode_counts += np.array(st["modeCounts"], dtype=np.int64)
                for r in res["mode"]:
                    m_obs.append(r["obs"]); m_mask.append(r["mask"]); m_act.append(r["act"]); m_rew.append(r["rew"]); m_done.append(r["done"])
                for r in res["dock"]:
                    d_obs.append(r["obs"]); d_act.append(r["act"]); d_rew.append(r["rew"])
                for r in res["shop"]:
                    if len(r["cands"]) >= 2:
                        s_cands.append(r["cands"]); s_act.append(r["act"]); s_rew.append(r["rew"])

            # Head A PPO + KL anchor to Macro v4!
            if len(m_obs) >= 64:
                obs_t = torch.tensor(m_obs, dtype=torch.float32, device=device)
                mask_t = torch.tensor(m_mask, dtype=torch.long, device=device)
                act_t = torch.tensor(m_act, dtype=torch.long, device=device)
                rew_np = np.array(m_rew, np.float32); done_np = np.array(m_done, np.float32)
                with torch.no_grad():
                    vals_np = model.mode_value(obs_t).numpy()
                    lg0, _, _ = model.mode_logits(obs_t)
                    lp0_all, _ = masked_log_probs(lg0 / max(0.15, temp), mask_t)
                    old_lp = lp0_all.gather(1, act_t.unsqueeze(1)).squeeze(1)
                    lg_anc, _, _ = anchor.mode_logits(obs_t)
                    lp_anc, _ = masked_log_probs(lg_anc, mask_t)
                    p_anc = torch.exp(lp_anc)
                adv_np = np.zeros_like(rew_np); gae = 0.0
                for t in range(len(rew_np) - 1, -1, -1):
                    nt = 1.0 - done_np[t]
                    nv = 0.0 if (t == len(rew_np) - 1 or done_np[t] > 0.5) else vals_np[t + 1]
                    gae = (rew_np[t] + 0.996 * nv * nt - vals_np[t]) + 0.996 * 0.95 * nt * gae
                    adv_np[t] = gae
                ret_t = torch.tensor(adv_np + vals_np, dtype=torch.float32, device=device)
                adv_t = torch.tensor(adv_np, dtype=torch.float32, device=device)
                adv_t = (adv_t - adv_t.mean()) / (adv_t.std() + 1e-8)

                N_m = obs_t.shape[0]; mb = max(64, N_m // 8)
                for _ in range(4):
                    perm = torch.randperm(N_m, device=device)
                    for s in range(0, N_m, mb):
                        idx = perm[s : s + mb]
                        lg, _, _ = model.mode_logits(obs_t[idx])
                        lp_all, ent = masked_log_probs(lg / max(0.15, temp), mask_t[idx])
                        nlp = lp_all.gather(1, act_t[idx].unsqueeze(1)).squeeze(1)
                        ratio = torch.exp(nlp - old_lp[idx])
                        ai = adv_t[idx]
                        pg = torch.max(-ai * ratio, -ai * ratio.clamp(0.8, 1.2)).mean()
                        vf = 0.5 * F.mse_loss(model.mode_value(obs_t[idx]), ret_t[idx])
                        # Forward KL(anchor || policy) prevents drift!
                        lp_raw, _ = masked_log_probs(lg, mask_t[idx])
                        kl = (p_anc[idx] * (lp_anc[idx] - lp_raw.clamp(min=-30))).sum(dim=-1).mean()
                        loss = pg + 0.5 * vf - ent_coef * ent.mean() + args.kl_coef * kl
                        opt.zero_grad(); loss.backward(); nn.utils.clip_grad_norm_(model.parameters(), 0.5); opt.step()

            # Head B PPO
            if len(d_obs) >= 16:
                dt = torch.tensor(d_obs, dtype=torch.float32, device=device)
                da = torch.tensor(d_act, dtype=torch.float32, device=device)
                dr = torch.tensor(d_rew, dtype=torch.float32, device=device)
                with torch.no_grad():
                    dv0 = model.dock_value(dt)
                    dadv = dr - dv0; dadv = (dadv - dadv.mean()) / (dadv.std() + 1e-8)
                    dolp = torch.distributions.Bernoulli(logits=model.dock_logit(dt) / max(0.25, temp)).log_prob(da)
                for _ in range(4):
                    dd = torch.distributions.Bernoulli(logits=model.dock_logit(dt) / max(0.25, temp))
                    rat = torch.exp(dd.log_prob(da) - dolp)
                    pg = torch.max(-dadv * rat, -dadv * rat.clamp(0.8, 1.2)).mean()
                    vf = 0.5 * F.mse_loss(model.dock_value(dt), dr)
                    loss = pg + 0.5 * vf - 0.015 * dd.entropy().mean()
                    opt.zero_grad(); loss.backward(); nn.utils.clip_grad_norm_(model.parameters(), 0.5); opt.step()

            # Head C PPO
            if len(s_cands) >= 8:
                sf = torch.tensor([c[0] for c in s_cands], dtype=torch.float32, device=device)
                sr = torch.tensor(s_rew, dtype=torch.float32, device=device)
                ct = [torch.tensor(c, dtype=torch.float32, device=device) for c in s_cands]
                with torch.no_grad():
                    sb = model.shop_value(sf)
                    sa = sr - sb; sa = (sa - sa.mean()) / (sa.std() + 1e-6)
                    solp = [float(F.log_softmax(model.shop_score(c) / max(0.15, temp), 0)[s_act[i]].item()) for i, c in enumerate(ct)]
                for _ in range(3):
                    sl = torch.tensor(0.0, device=device)
                    for i, c in enumerate(ct):
                        lp = F.log_softmax(model.shop_score(c) / max(0.15, temp), 0)
                        p = torch.exp(lp); ent = -(p * lp.clamp(min=-30)).sum()
                        rat = torch.exp(lp[s_act[i]] - solp[i]); ai = float(sa[i].item())
                        sl = sl + torch.max(torch.tensor(-ai) * rat, torch.tensor(-ai) * rat.clamp(0.8, 1.2)) - 0.012 * ent
                    lc = sl / len(ct) + 0.5 * F.mse_loss(model.shop_value(sf), sr)
                    opt.zero_grad(); lc.backward(); nn.utils.clip_grad_norm_(model.parameters(), 0.5); opt.step()

            if upd % 5 == 0 or upd == 1:
                mc = 100.0 * mode_counts / max(1, mode_counts.sum())
                print(f"upd {upd:3d}/{args.updates} ({roll_sec:4.1f}s) | RL T={np.mean(rl_t):.2f} (${np.mean(rl_w)/1e3:.1f}k, out={np.mean(rl_o):.2f}) | modes=[S:{mc[0]:.0f} R:{mc[1]:.0f} L:{mc[2]:.0f} H:{mc[3]:.0f} D:{mc[4]:.0f} A:{mc[5]:.0f} F:{mc[6]:.0f}]", flush=True)

            if upd % args.eval_every == 0 or upd == args.updates:
                ev = triple_eval(workers, model.to_weights_dict({}, quantize=False), v3_w, v4_w, f"upd {upd:3d}", n=12)
                snap = model.to_weights_dict({}, quantize=True)
                league.append(snap)
                if len(league) > 6:
                    league.pop(2)  # keep v4_w & v3_w anchored at slots 0, 1!
                if ev["score"] > best_score:
                    best_score = ev["score"]
                    meta = {"arch": "res_silu_rmsnorm", "steps": int(total_matches * args.duration_sec * 20), "score": round(best_score, 4)}
                    torch.save({"model": model.state_dict(), "meta": meta}, CKPT_DIR / "best.pt")
                    txt = json.dumps(model.to_weights_dict(meta, quantize=True), separators=(",", ":"))
                    Path(args.out_weights).write_text(txt)
                    print(f"  *** NEW BEST MACRO v5 {best_score:+.3f}! Exported {args.out_weights} ({len(txt)/1024:.1f} KB) ***", flush=True)
    finally:
        for w in workers:
            w.close()


if __name__ == "__main__":
    main()
