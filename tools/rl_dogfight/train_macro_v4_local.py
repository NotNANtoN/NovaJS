#!/usr/bin/env python3
"""
Local Full-16-Bot Real-Retail `ffa_mega` PPO Trainer for Brain 3 v4 (Apple M1 Pro).

Co-trains ALL THREE Macro Strategist heads simultaneously directly on top of our LIVE
production Brain 1 (`v4-GRU` or optional `v5 DeepSets+GRU`) + Brain 2 (`Miner v3`):
  - Head A (Macro Mode Selector):   44 -> 64 (RMSNorm+SiLU) -> Res(64) -> 7 + Skip(44->7)
  - Head B (Dock Stay-vs-Undock):   12 -> 32 (SiLU) -> 1
  - Head C (Universal Shopper):     18 -> 40 (SiLU) -> 1

Key v4 upgrades over train_real_macro_v3.py:
  1. Loads directly from our committed `macro_policy_mlp_weights.json` (v3.5 champion) — zero cold start!
  2. 100% REAL retail EV Nova (`NOVA_REQUIRE_RETAIL=1`, `forceRetail=True`).
  3. Diverse competitive ecosystem every update:
       - 50% matches: `8 RL (Macro v4 + v4-GRU + Miner v3)` vs `8 #33 Heuristic`
       - 30% matches: `8 RL (Macro v4 + v4-GRU)` vs `8 frozen v3 RL` (direct RL escalation!)
       - 20% matches: `16 RL` all-RL self-play (hyper-aggressive endgame!)
  4. High-sample, zero-noise dual eval (`8` matches vs `#33 Heuristic` + `8` matches vs `frozen v3 RL` = 16 full 180s retail matches!).
  5. Extended 90s forward ROI horizon for Head C (Shopper) + fast vectorized updates on CPU (avoids MPS sync lag on tiny nets).
"""

import argparse
import base64
import json
import math
import os
import sys
import time
from pathlib import Path
from typing import Dict

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F

sys.path.insert(0, str(Path(__file__).resolve().parent))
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
PROD_WEIGHTS = REPO_ROOT / "nova" / "src" / "nova_plugin" / "conquest" / "macro_policy_mlp_weights.json"
DEFAULT_OUT = REPO_ROOT / "tools" / "rl_dogfight" / "runs" / "v4_macro_retail.json"
CKPT_DIR = REPO_ROOT / "tools" / "rl_dogfight" / "checkpoints" / "real_macro_v4_local"


def load_macro_from_json(model: MacroBrain3V3, path: Path) -> None:
    d = json.loads(path.read_text())
    if d.get("arch") != "res_silu_rmsnorm":
        raise ValueError(f"Expected res_silu_rmsnorm macro weights at {path}")

    def dec(v, s, shape) -> torch.Tensor:
        if isinstance(v, str):
            arr = np.frombuffer(base64.b64decode(v), dtype=np.int8).astype(np.float32) * float(s)
        else:
            arr = np.array(v, dtype=np.float32) * float(s)
        return torch.from_numpy(arr.reshape(shape))

    with torch.no_grad():
        m = d["mode"]
        model.m1.weight.copy_(dec(m["w1"], m.get("scaleW1", 1.0), (MODE_H, MODE_OBS)))
        model.m1.bias.copy_(torch.tensor(m["b1"], dtype=torch.float32))
        model.m2.weight.copy_(dec(m["w2"], m.get("scaleW2", 1.0), (MODE_H, MODE_H)))
        model.m2.bias.copy_(torch.tensor(m["b2"], dtype=torch.float32))
        model.m3.weight.copy_(dec(m["w3"], m.get("scaleW3", 1.0), (MODE_ACT, MODE_H)))
        model.m3.bias.copy_(torch.tensor(m["b3"], dtype=torch.float32))
        model.m_skip.weight.copy_(dec(m["wSkip"], m.get("scaleWskip", 1.0), (MODE_ACT, MODE_OBS)))

        dk = d["dock"]
        model.d1.weight.copy_(dec(dk["w1"], dk.get("scaleW1", 1.0), (DOCK_H1, DOCK_OBS)))
        model.d1.bias.copy_(torch.tensor(dk["b1"], dtype=torch.float32))
        model.d2.weight.copy_(dec(dk["w2"], dk.get("scaleW2", 1.0), (1, DOCK_H1)))
        model.d2.bias.copy_(torch.tensor(dk["b2"], dtype=torch.float32))

        sh = d["shopper"]
        model.s1.weight.copy_(dec(sh["w1"], sh.get("scaleW1", 1.0), (SHOP_H1, SHOP_DIM)))
        model.s1.bias.copy_(torch.tensor(sh["b1"], dtype=torch.float32))
        model.s2.weight.copy_(dec(sh["w2"], sh.get("scaleW2", 1.0), (1, SHOP_H1)))
        model.s2.bias.copy_(torch.tensor(sh["b2"], dtype=torch.float32))


def run_dual_eval(workers, weights_dict: Dict, label: str, n_per_mode: int = 8, duration_sec: int = 180) -> Dict[str, float]:
    out: Dict[str, float] = {}
    for opp_mode, seed_base in [("heuristic", 910_000), ("v3", 920_000)]:
        results = []
        done = 0
        while done < n_per_mode:
            batch = min(len(workers), n_per_mode - done)
            for wi in range(batch):
                workers[wi].send({
                    "cmd": "run",
                    "weights": weights_dict,
                    "seed": seed_base + (done + wi) * 101,
                    "durationSec": duration_sec,
                    "rlFraction": 0.5,
                    "opponentMode": opp_mode,
                    "temp": 1.0,
                    "deterministic": True,
                    "forceRetail": True,
                })
            for wi in range(batch):
                results.append(workers[wi].recv())
            done += batch
        rl_t = float(np.mean([r["stats"]["rlAvgTier"] for r in results]))
        op_t = float(np.mean([r["stats"]["heurAvgTier"] for r in results]))
        rl_w = float(np.mean([r["stats"]["rlAvgWorth"] for r in results]))
        op_w = float(np.mean([r["stats"]["heurAvgWorth"] for r in results]))
        rl_o = float(np.mean([r["stats"]["rlAvgOutfits"] for r in results]))
        rl_k = sum(r["stats"]["rlKills"] for r in results)
        rl_d = sum(r["stats"]["rlDeaths"] for r in results)
        op_k = sum(r["stats"]["heurKills"] for r in results)
        op_d = sum(r["stats"]["heurDeaths"] for r in results)
        out[f"{opp_mode}_rl_t"] = rl_t
        out[f"{opp_mode}_op_t"] = op_t
        out[f"{opp_mode}_rl_w"] = rl_w
        out[f"{opp_mode}_op_w"] = op_w
        out[f"{opp_mode}_rl_o"] = rl_o
        out[f"{opp_mode}_rl_k"] = float(rl_k)
        out[f"{opp_mode}_rl_d"] = float(rl_d)
        print(
            f"  [EVAL {label} vs {opp_mode:9s} x{n_per_mode}] "
            f"RL T={rl_t:.2f} (${rl_w/1e3:.1f}k, out={rl_o:.2f}, K/D={rl_k}/{rl_d}) vs "
            f"Opp T={op_t:.2f} (${op_w/1e3:.1f}k, K/D={op_k}/{op_d})",
            flush=True,
        )
    # Combined score weights BOTH dominating Heuristic AND out-scaling frozen v3 RL!
    sc_h = (out["heuristic_rl_t"] - out["heuristic_op_t"]) * 1.5 + (out["heuristic_rl_w"] - out["heuristic_op_w"]) / 80_000.0
    sc_v3 = (out["v3_rl_t"] - out["v3_op_t"]) * 2.5 + (out["v3_rl_w"] - out["v3_op_w"]) / 60_000.0 + (out["v3_rl_k"] - out["v3_rl_d"]) * 0.02
    out["score"] = 0.45 * sc_h + 0.55 * sc_v3
    print(f"  => COMBINED MACRO v4 SCORE={out['score']:+.3f} (sc_h={sc_h:+.3f}, sc_v3={sc_v3:+.3f})", flush=True)
    return out


def main() -> None:
    os.environ["NOVA_REQUIRE_RETAIL"] = "1"
    ap = argparse.ArgumentParser()
    ap.add_argument("--workers", type=int, default=8)
    ap.add_argument("--updates", type=int, default=80)
    ap.add_argument("--duration-sec", type=int, default=200)
    ap.add_argument("--lr", type=float, default=1.6e-4)
    ap.add_argument("--eval-every", type=int, default=10)
    ap.add_argument("--seed", type=int, default=44026)
    ap.add_argument("--init-weights", type=str, default=str(PROD_WEIGHTS))
    ap.add_argument("--dogfight-weights", type=str, default="")
    ap.add_argument("--out-weights", type=str, default=str(DEFAULT_OUT))
    args = ap.parse_args()

    torch.manual_seed(args.seed)
    np.random.seed(args.seed)
    # Tiny nets (44->64->7): CPU avoids MPS launch/sync overhead and runs strictly faster!
    device = torch.device("cpu")
    CKPT_DIR.mkdir(parents=True, exist_ok=True)

    print(
        f"[Macro v4 LOCAL REAL-RETAIL] workers={args.workers} dur={args.duration_sec}s updates={args.updates} "
        f"init={Path(args.init_weights).name} dogfight={Path(args.dogfight_weights).name if args.dogfight_weights else 'prod(v4-GRU)'}",
        flush=True,
    )

    model = MacroBrain3V3().to(device)
    load_macro_from_json(model, Path(args.init_weights))
    optimizer = torch.optim.AdamW(model.parameters(), lr=args.lr, eps=1e-5, weight_decay=1e-4)
    workers = [MacroWorkerProc(WORKER_SCRIPT) for _ in range(args.workers)]

    if args.dogfight_weights:
        dp = str(Path(args.dogfight_weights).resolve())
        for w in workers:
            w.send({"cmd": "reload_micro", "dogfightWeightsPath": dp})
        for w in workers:
            w.recv()

    try:
        ev0 = run_dual_eval(workers, model.to_weights_dict({}, quantize=False), "upd   0 (v3.5 base)", n_per_mode=8, duration_sec=180)
        best_score = ev0["score"]
        total_matches = 0

        for upd in range(1, args.updates + 1):
            frac = upd / args.updates
            lr_now = args.lr * (0.12 + 0.88 * 0.5 * (1.0 + math.cos(math.pi * frac)))
            for pg in optimizer.param_groups:
                pg["lr"] = lr_now
            temp = 0.72 * (1.0 - frac) + 0.25 * frac
            ent_coef = 0.018 * (1.0 - frac) + 0.004 * frac

            w_dict = model.to_weights_dict({}, quantize=False)
            t0 = time.perf_counter()
            for wi, w in enumerate(workers):
                # Diverse competitive ecosystem: 50% vs #33Heur, 30% vs frozen v3 RL, 20% 16-RL self-play!
                r_mod = (upd + wi) % 10
                if r_mod < 2:
                    rl_frac = 1.0
                    opp_mode = "heuristic"
                elif r_mod < 5:
                    rl_frac = 0.5
                    opp_mode = "v3"
                else:
                    rl_frac = 0.5
                    opp_mode = "heuristic"
                w.send({
                    "cmd": "run",
                    "weights": w_dict,
                    "seed": args.seed + upd * 1000 + wi * 37,
                    "durationSec": args.duration_sec,
                    "rlFraction": rl_frac,
                    "opponentMode": opp_mode,
                    "temp": temp,
                    "deterministic": False,
                    "forceRetail": True,
                })
            batch_res = [w.recv() for w in workers]
            roll_sec = time.perf_counter() - t0
            total_matches += len(workers)

            m_obs, m_mask, m_act, m_rew, m_done = [], [], [], [], []
            d_obs, d_act, d_rew = [], [], []
            s_cands, s_act, s_rew = [], [], []
            rl_tiers, rl_worths, rl_outfits = [], [], []
            mode_counts = np.zeros(MODE_ACT, dtype=np.int64)
            shop_buys = {"save": 0, "hull": 0, "outfit": 0}

            for res in batch_res:
                st = res["stats"]
                rl_tiers.append(st["rlAvgTier"])
                rl_worths.append(st["rlAvgWorth"])
                rl_outfits.append(st["rlAvgOutfits"])
                mode_counts += np.array(st["modeCounts"], dtype=np.int64)
                for k in shop_buys:
                    shop_buys[k] += st["shopBuys"][k]
                for r in res["mode"]:
                    m_obs.append(r["obs"]); m_mask.append(r["mask"]); m_act.append(r["act"])
                    m_rew.append(r["rew"]); m_done.append(r["done"])
                for r in res["dock"]:
                    d_obs.append(r["obs"]); d_act.append(r["act"]); d_rew.append(r["rew"])
                for r in res["shop"]:
                    if len(r["cands"]) >= 2:
                        s_cands.append(r["cands"]); s_act.append(r["act"]); s_rew.append(r["rew"])

            # Head A PPO (Mode selector)
            if len(m_obs) >= 64:
                obs_t = torch.tensor(m_obs, dtype=torch.float32, device=device)
                mask_t = torch.tensor(m_mask, dtype=torch.long, device=device)
                act_t = torch.tensor(m_act, dtype=torch.long, device=device)
                rew_np = np.array(m_rew, dtype=np.float32)
                done_np = np.array(m_done, dtype=np.float32)
                with torch.no_grad():
                    vals_np = model.mode_value(obs_t).numpy()
                    logits0, _, _ = model.mode_logits(obs_t)
                    lp0_all, _ = masked_log_probs(logits0 / max(0.15, temp), mask_t)
                    old_lp = lp0_all.gather(1, act_t.unsqueeze(1)).squeeze(1)

                adv_np = np.zeros_like(rew_np)
                gae = 0.0
                for t in range(len(rew_np) - 1, -1, -1):
                    nt = 1.0 - done_np[t]
                    nv = 0.0 if (t == len(rew_np) - 1 or done_np[t] > 0.5) else vals_np[t + 1]
                    delta = rew_np[t] + 0.996 * nv * nt - vals_np[t]
                    gae = delta + 0.996 * 0.95 * nt * gae
                    adv_np[t] = gae
                ret_t = torch.tensor(adv_np + vals_np, dtype=torch.float32, device=device)
                adv_t = torch.tensor(adv_np, dtype=torch.float32, device=device)
                adv_t = (adv_t - adv_t.mean()) / (adv_t.std() + 1e-8)

                N_m = obs_t.shape[0]
                mb = max(64, N_m // 8)
                for _ in range(4):
                    perm = torch.randperm(N_m, device=device)
                    for s in range(0, N_m, mb):
                        idx = perm[s : s + mb]
                        logits, _, _ = model.mode_logits(obs_t[idx])
                        lp_all, ent = masked_log_probs(logits / max(0.15, temp), mask_t[idx])
                        nlp = lp_all.gather(1, act_t[idx].unsqueeze(1)).squeeze(1)
                        ratio = torch.exp(nlp - old_lp[idx])
                        ai = adv_t[idx]
                        pg = torch.max(-ai * ratio, -ai * ratio.clamp(0.8, 1.2)).mean()
                        vf = 0.5 * F.mse_loss(model.mode_value(obs_t[idx]), ret_t[idx])
                        loss = pg + 0.5 * vf - ent_coef * ent.mean()
                        optimizer.zero_grad(); loss.backward()
                        nn.utils.clip_grad_norm_(model.parameters(), 0.5); optimizer.step()

            # Head B PPO (Dock stay-vs-undock)
            if len(d_obs) >= 16:
                d_obs_t = torch.tensor(d_obs, dtype=torch.float32, device=device)
                d_act_t = torch.tensor(d_act, dtype=torch.float32, device=device)
                d_ret_t = torch.tensor(d_rew, dtype=torch.float32, device=device)
                with torch.no_grad():
                    d_v0 = model.dock_value(d_obs_t)
                    d_adv = d_ret_t - d_v0
                    d_adv = (d_adv - d_adv.mean()) / (d_adv.std() + 1e-8)
                    d_old_lp = torch.distributions.Bernoulli(logits=model.dock_logit(d_obs_t) / max(0.25, temp)).log_prob(d_act_t)
                for _ in range(4):
                    d_dist = torch.distributions.Bernoulli(logits=model.dock_logit(d_obs_t) / max(0.25, temp))
                    ratio = torch.exp(d_dist.log_prob(d_act_t) - d_old_lp)
                    pg = torch.max(-d_adv * ratio, -d_adv * ratio.clamp(0.8, 1.2)).mean()
                    vf = 0.5 * F.mse_loss(model.dock_value(d_obs_t), d_ret_t)
                    min_hp = d_obs_t[:, 2]
                    camp = (d_obs_t[:, 4] > 0.05) & (d_obs_t[:, 5] < 0.62) & ((d_obs_t[:, 7] < 0.5) | (d_obs_t[:, 10] > 0.25))
                    clear_wait = (min_hp < 0.55) | (camp & (min_hp < 0.85))
                    clear_go = (min_hp >= 0.85) & (~camp)
                    anc_mask = (clear_wait | clear_go).float()
                    anc_bce = (F.binary_cross_entropy_with_logits(model.dock_logit(d_obs_t), clear_go.float(), reduction="none") * anc_mask).sum() / (anc_mask.sum() + 1.0)
                    loss = pg + 0.5 * vf - 0.015 * d_dist.entropy().mean() + 0.25 * anc_bce
                    optimizer.zero_grad(); loss.backward()
                    nn.utils.clip_grad_norm_(model.parameters(), 0.5); optimizer.step()

            # Head C PPO (Universal Shopper, vectorized!)
            if len(s_cands) >= 8:
                save_feats_t = torch.tensor([c[0] for c in s_cands], dtype=torch.float32, device=device)
                s_ret_t = torch.tensor(s_rew, dtype=torch.float32, device=device)
                c_tensors = [torch.tensor(c, dtype=torch.float32, device=device) for c in s_cands]
                with torch.no_grad():
                    s_base = model.shop_value(save_feats_t)
                    s_adv = s_ret_t - s_base
                    s_adv = (s_adv - s_adv.mean()) / (s_adv.std() + 1e-6)
                    s_old_lp = [
                        float(F.log_softmax(model.shop_score(cf) / max(0.15, temp), dim=0)[s_act[ci]].item())
                        for ci, cf in enumerate(c_tensors)
                    ]
                for _ in range(3):
                    s_loss = torch.tensor(0.0, device=device)
                    for ci, cf in enumerate(c_tensors):
                        lp = F.log_softmax(model.shop_score(cf) / max(0.15, temp), dim=0)
                        p = torch.exp(lp)
                        ent = -(p * lp.clamp(min=-30)).sum()
                        ratio = torch.exp(lp[s_act[ci]] - s_old_lp[ci])
                        ai = float(s_adv[ci].item())
                        pg = torch.max(torch.tensor(-ai) * ratio, torch.tensor(-ai) * ratio.clamp(0.8, 1.2))
                        s_loss = s_loss + pg - 0.012 * ent
                    vf_s = 0.5 * F.mse_loss(model.shop_value(save_feats_t), s_ret_t)
                    loss_c = s_loss / len(c_tensors) + 0.5 * vf_s
                    optimizer.zero_grad(); loss_c.backward()
                    nn.utils.clip_grad_norm_(model.parameters(), 0.5); optimizer.step()

            if upd % 2 == 0 or upd == 1:
                mc_pct = 100.0 * mode_counts / max(1, mode_counts.sum())
                print(
                    f"upd {upd:3d}/{args.updates} ({roll_sec:4.1f}s) | "
                    f"RL T={np.mean(rl_tiers):.2f} (${np.mean(rl_worths)/1e3:.1f}k, out={np.mean(rl_outfits):.2f}) | "
                    f"tr=(M:{len(m_obs)} D:{len(d_obs)} S:{len(s_cands)}) | "
                    f"modes=[S:{mc_pct[0]:.0f} R:{mc_pct[1]:.0f} L:{mc_pct[2]:.0f} H:{mc_pct[3]:.0f} D:{mc_pct[4]:.0f} A:{mc_pct[5]:.0f} F:{mc_pct[6]:.0f}] "
                    f"shop={shop_buys}",
                    flush=True,
                )

            if upd % args.eval_every == 0 or upd == args.updates:
                ev = run_dual_eval(workers, model.to_weights_dict({}, quantize=False), f"upd {upd:3d}", n_per_mode=8, duration_sec=180)
                if ev["score"] > best_score:
                    best_score = ev["score"]
                    meta = {
                        "arch": "res_silu_rmsnorm",
                        "steps": int(total_matches * args.duration_sec * 20),
                        "rlAvgMaxTier": round(ev["heuristic_rl_t"], 3),
                        "heurAvgMaxTier": round(ev["heuristic_op_t"], 3),
                        "rlAvgNetWorth": round(ev["heuristic_rl_w"], 1),
                        "heurAvgNetWorth": round(ev["heuristic_op_w"], 1),
                        "rlAvgOutfits": round(ev["heuristic_rl_o"], 3),
                        "vsV3Tier": round(ev["v3_rl_t"], 3),
                        "vsV3OppTier": round(ev["v3_op_t"], 3),
                        "vsV3Worth": round(ev["v3_rl_w"], 1),
                        "vsV3OppWorth": round(ev["v3_op_w"], 1),
                        "score": round(ev["score"], 4),
                    }
                    torch.save({"model": model.state_dict(), "meta": meta}, CKPT_DIR / "best.pt")
                    txt = json.dumps(model.to_weights_dict(meta, quantize=True), separators=(",", ":"))
                    Path(args.out_weights).write_text(txt)
                    print(f"  *** NEW BEST MACRO v4 {best_score:+.3f}! Exported {args.out_weights} ({len(txt)/1024:.1f} KB) ***", flush=True)
    finally:
        for w in workers:
            w.close()


if __name__ == "__main__":
    main()
