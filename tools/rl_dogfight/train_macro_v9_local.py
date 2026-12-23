#!/usr/bin/env python3
"""
Phase 2 Breakthrough for Brain 3: `Macro v9` (48-float Live-Market Arbitrage & Comet Awareness).

Warm-starts directly from live `Macro v8` (`44` floats) by zero-padding columns `44..47` in
`w1` and `wSkip`, giving EXACT Step-0 parity before unlocking 4 new `858cc560` economy inputs:
  - obs[43] FIXED: true cargo-full haul urgency (`obs[4]`), not old `obs[6]` cash bug!
  - obs[44]: best selling port live market surge factor (`[0.65x, 1.35x] -> [0, 1]`)
  - obs[45]: live market spread across ports (arbitrage opportunity!)
  - obs[46]: Space Station `+25%` sell bonus available flag
  - obs[47]: active `$9.5k/t` streaking comet nearby (`1 - dist / 2400`)

Also uses `240s` real-retail `ffa_mega` matches and evaluates against `Heur`, `v3RL`, `M_v6`, and `M_v8`!
"""

import argparse
import base64
import copy
import json
import math
import os
import sys
import time
from pathlib import Path
from typing import Dict, List, Tuple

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
    SHOP_DIM,
    SHOP_H1,
    MacroWorkerProc,
    masked_log_probs,
    ortho_init,
    rms_norm_silu,
)

MODE_V9_OBS = 48
REPO_ROOT = Path(__file__).resolve().parents[2]
WORKER_SCRIPT = REPO_ROOT / "tools" / "rl_dogfight" / "runs" / "macro_worker.mjs"
PROD_MACRO = REPO_ROOT / "nova" / "src" / "nova_plugin" / "conquest" / "macro_policy_mlp_weights.json"
V3_MACRO = REPO_ROOT / "nova" / "src" / "nova_plugin" / "conquest" / "macro_policy_v3_weights.json"
V6_MACRO = REPO_ROOT / "tools" / "rl_dogfight" / "runs" / "v6_macro_retail.json"
DEFAULT_OUT = REPO_ROOT / "tools" / "rl_dogfight" / "runs" / "v9_macro_retail.json"
CKPT_DIR = REPO_ROOT / "tools" / "rl_dogfight" / "checkpoints" / "real_macro_v9_local"


class MacroBrain3V9(nn.Module):
    def __init__(self) -> None:
        super().__init__()
        self.m_fc1 = ortho_init(nn.Linear(MODE_V9_OBS, MODE_H), 1.0)
        self.m_fc2 = ortho_init(nn.Linear(MODE_H, MODE_H), 0.7)
        self.m_fc3 = ortho_init(nn.Linear(MODE_H, MODE_ACT), 0.05)
        self.m_skip = ortho_init(nn.Linear(MODE_V9_OBS, MODE_ACT, bias=False), 0.02)
        self.m_v1 = ortho_init(nn.Linear(MODE_V9_OBS, 64), 1.0)
        self.m_v2 = ortho_init(nn.Linear(64, 64), 0.7)
        self.m_vout = ortho_init(nn.Linear(64, 1), 0.5)

        self.d_fc1 = ortho_init(nn.Linear(DOCK_OBS, DOCK_H1), 1.0)
        self.d_fc2 = ortho_init(nn.Linear(DOCK_H1, 1), 0.1)
        self.d_v1 = ortho_init(nn.Linear(DOCK_OBS, 32), 1.0)
        self.d_vout = ortho_init(nn.Linear(32, 1), 0.5)

        self.s_fc1 = ortho_init(nn.Linear(SHOP_DIM, SHOP_H1), 1.0)
        self.s_fc2 = ortho_init(nn.Linear(SHOP_H1, 1), 0.1)
        self.s_v1 = ortho_init(nn.Linear(SHOP_DIM, 32), 1.0)
        self.s_vout = ortho_init(nn.Linear(32, 1), 0.5)

    def mode_logits(self, obs: torch.Tensor):
        h1 = rms_norm_silu(self.m_fc1(obs))
        h2 = h1 + rms_norm_silu(self.m_fc2(h1))
        return self.m_fc3(h2) + self.m_skip(obs), h1, h2

    def mode_value(self, obs: torch.Tensor) -> torch.Tensor:
        v1 = rms_norm_silu(self.m_v1(obs))
        v2 = v1 + rms_norm_silu(self.m_v2(v1))
        return self.m_vout(v2).squeeze(-1)

    def dock_logit(self, d: torch.Tensor) -> torch.Tensor:
        return self.d_fc2(rms_norm_silu(self.d_fc1(d))).squeeze(-1)

    def dock_value(self, d: torch.Tensor) -> torch.Tensor:
        return self.d_vout(rms_norm_silu(self.d_v1(d))).squeeze(-1)

    def shop_score(self, s: torch.Tensor) -> torch.Tensor:
        return self.s_fc2(rms_norm_silu(self.s_fc1(s))).squeeze(-1)

    def shop_value(self, s: torch.Tensor) -> torch.Tensor:
        return self.s_vout(rms_norm_silu(self.s_v1(s))).squeeze(-1)

    @torch.no_grad()
    def init_from_v8_json(self, path: Path) -> None:
        j = json.loads(path.read_text())
        def dec(v, sc=1.0):
            if isinstance(v, str):
                return np.frombuffer(base64.b64decode(v), dtype=np.int8).astype(np.float32) * float(sc)
            return np.array(v, dtype=np.float32) * float(sc)
        m = j["mode"]; d = j["dock"]; s = j["shopper"]
        old_obs = int(m["obsDim"])
        w1 = dec(m["w1"], m.get("scaleW1", 1.0)).reshape(MODE_H, old_obs)
        wsk = dec(m["wSkip"], m.get("scaleWskip", 1.0)).reshape(MODE_ACT, old_obs)
        self.m_fc1.weight.zero_(); self.m_fc1.weight[:, :old_obs].copy_(torch.from_numpy(w1))
        self.m_fc1.bias.copy_(torch.from_numpy(dec(m["b1"])))
        self.m_fc2.weight.copy_(torch.from_numpy(dec(m["w2"], m.get("scaleW2", 1.0)).reshape(MODE_H, MODE_H)))
        self.m_fc2.bias.copy_(torch.from_numpy(dec(m["b2"])))
        self.m_fc3.weight.copy_(torch.from_numpy(dec(m["w3"], m.get("scaleW3", 1.0)).reshape(MODE_ACT, MODE_H)))
        self.m_fc3.bias.copy_(torch.from_numpy(dec(m["b3"])))
        self.m_skip.weight.zero_(); self.m_skip.weight[:, :old_obs].copy_(torch.from_numpy(wsk))

        self.d_fc1.weight.copy_(torch.from_numpy(dec(d["w1"], d.get("scaleW1", 1.0)).reshape(DOCK_H1, DOCK_OBS)))
        self.d_fc1.bias.copy_(torch.from_numpy(dec(d["b1"])))
        self.d_fc2.weight.copy_(torch.from_numpy(dec(d["w2"], d.get("scaleW2", 1.0)).reshape(1, DOCK_H1)))
        self.d_fc2.bias.copy_(torch.from_numpy(dec(d["b2"])))

        self.s_fc1.weight.copy_(torch.from_numpy(dec(s["w1"], s.get("scaleW1", 1.0)).reshape(SHOP_H1, SHOP_DIM)))
        self.s_fc1.bias.copy_(torch.from_numpy(dec(s["b1"])))
        self.s_fc2.weight.copy_(torch.from_numpy(dec(s["w2"], s.get("scaleW2", 1.0)).reshape(1, SHOP_H1)))
        self.s_fc2.bias.copy_(torch.from_numpy(dec(s["b2"])))

    def to_weights_dict(self, meta: Dict, quantize: bool = True) -> Dict:
        def q8(t: torch.Tensor) -> Tuple[str, float]:
            arr = t.detach().cpu().numpy().astype(np.float32).ravel()
            mx = float(np.max(np.abs(arr)))
            sc = mx / 127.0 if mx > 1e-8 else 1e-8
            q = np.clip(np.round(arr / sc), -127, 127).astype(np.int8)
            return base64.b64encode(q.tobytes()).decode("ascii"), round(sc, 10)
        rf = lambda t: [round(float(x), 6) for x in t.detach().cpu().numpy().ravel()]
        def enc(t: torch.Tensor):
            if quantize:
                s, sc = q8(t); return s, sc
            return rf(t), 1.0
        mw1, sm1 = enc(self.m_fc1.weight); mw2, sm2 = enc(self.m_fc2.weight)
        mw3, sm3 = enc(self.m_fc3.weight); mwsk, smsk = enc(self.m_skip.weight)
        dw1, sd1 = enc(self.d_fc1.weight); dw2, sd2 = enc(self.d_fc2.weight)
        sw1, ss1 = enc(self.s_fc1.weight); sw2, ss2 = enc(self.s_fc2.weight)
        return {
            "version": 9, "trained": True, "arch": "res_silu_rmsnorm",
            "mode": {
                "obsDim": MODE_V9_OBS, "h1": MODE_H, "h2": MODE_H, "actDim": MODE_ACT,
                "scaleW1": sm1, "scaleW2": sm2, "scaleW3": sm3, "scaleWskip": smsk,
                "w1": mw1, "b1": rf(self.m_fc1.bias),
                "w2": mw2, "b2": rf(self.m_fc2.bias),
                "w3": mw3, "b3": rf(self.m_fc3.bias),
                "wSkip": mwsk,
            },
            "dock": {
                "obsDim": DOCK_OBS, "h1": DOCK_H1, "scaleW1": sd1, "scaleW2": sd2,
                "w1": dw1, "b1": rf(self.d_fc1.bias), "w2": dw2, "b2": rf(self.d_fc2.bias),
            },
            "shopper": {
                "featDim": SHOP_DIM, "h1": SHOP_H1, "scaleW1": ss1, "scaleW2": ss2,
                "w1": sw1, "b1": rf(self.s_fc1.bias), "w2": sw2, "b2": rf(self.s_fc2.bias),
            },
            "meta": meta,
        }


def eval_vs(workers, weights_dict: Dict, opp_mode: str, opp_weights: Dict, seed_base: int, n: int = 16, dur: int = 180) -> Dict[str, float]:
    res = []
    done = 0
    while done < n:
        b = min(len(workers), n - done)
        for wi in range(b):
            workers[wi].send({
                "cmd": "run", "weights": weights_dict, "oppWeights": opp_weights,
                "seed": seed_base + (done + wi) * 113, "durationSec": dur,
                "rlFraction": 0.5, "opponentMode": opp_mode, "temp": 1.0,
                "deterministic": True, "forceRetail": True,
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
    }


def quad_eval(workers, wd, v3_w, v6_w, v8_w, label, n=16):
    eh = eval_vs(workers, wd, "heuristic", v3_w, 1_410_000, n=n)
    e3 = eval_vs(workers, wd, "v3", v3_w, 1_420_000, n=n)
    e6 = eval_vs(workers, wd, "v3", v6_w, 1_430_000, n=n)
    e8 = eval_vs(workers, wd, "v3", v8_w, 1_440_000, n=n)
    print(f"  [EVAL {label} vs Heur  x{n}] RL T={eh['rl_t']:.2f} (${eh['rl_w']/1e3:.1f}k, out={eh['rl_o']:.2f}) vs T={eh['op_t']:.2f} (${eh['op_w']/1e3:.1f}k)", flush=True)
    print(f"  [EVAL {label} vs v3RL  x{n}] RL T={e3['rl_t']:.2f} (${e3['rl_w']/1e3:.1f}k, K/D={int(e3['rl_k'])}/{int(e3['rl_d'])}) vs T={e3['op_t']:.2f} (${e3['op_w']/1e3:.1f}k)", flush=True)
    print(f"  [EVAL {label} vs M_v6  x{n}] RL T={e6['rl_t']:.2f} (${e6['rl_w']/1e3:.1f}k, K/D={int(e6['rl_k'])}/{int(e6['rl_d'])}) vs T={e6['op_t']:.2f} (${e6['op_w']/1e3:.1f}k)", flush=True)
    print(f"  [EVAL {label} vs M_v8  x{n}] RL T={e8['rl_t']:.2f} (${e8['rl_w']/1e3:.1f}k, K/D={int(e8['rl_k'])}/{int(e8['rl_d'])}) vs T={e8['op_t']:.2f} (${e8['op_w']/1e3:.1f}k)", flush=True)
    sc_h = (eh["rl_t"] - eh["op_t"]) * 1.4 + (eh["rl_w"] - eh["op_w"]) / 80_000.0
    sc_3 = (e3["rl_t"] - e3["op_t"]) * 2.2 + (e3["rl_w"] - e3["op_w"]) / 60_000.0
    sc_6 = (e6["rl_t"] - e6["op_t"]) * 2.2 + (e6["rl_w"] - e6["op_w"]) / 60_000.0
    sc_8 = (e8["rl_t"] - e8["op_t"]) * 2.4 + (e8["rl_w"] - e8["op_w"]) / 60_000.0
    sc = 0.22 * sc_h + 0.30 * sc_3 + 0.24 * sc_6 + 0.24 * sc_8
    print(f"  => QUAD MACRO v9 SCORE={sc:+.3f} (h={sc_h:+.2f}, v3={sc_3:+.2f}, v6={sc_6:+.2f}, v8={sc_8:+.2f})", flush=True)
    return {"score": sc, "eh": eh, "e3": e3, "e6": e6, "e8": e8}


def main() -> None:
    os.environ["NOVA_REQUIRE_RETAIL"] = "1"
    ap = argparse.ArgumentParser()
    ap.add_argument("--workers", type=int, default=8)
    ap.add_argument("--updates", type=int, default=120)
    ap.add_argument("--duration-sec", type=int, default=240)
    ap.add_argument("--lr", type=float, default=1.4e-4)
    ap.add_argument("--kl-coef", type=float, default=0.05)
    ap.add_argument("--eval-every", type=int, default=20)
    ap.add_argument("--eval-n", type=int, default=16)
    ap.add_argument("--seed", type=int, default=99071)
    ap.add_argument("--init-weights", type=str, default=str(PROD_MACRO))
    ap.add_argument("--temp-start", type=float, default=0.48)
    ap.add_argument("--temp-end", type=float, default=0.18)
    ap.add_argument("--save-init", action="store_true")
    ap.add_argument("--out-weights", type=str, default=str(DEFAULT_OUT))
    args = ap.parse_args()

    torch.manual_seed(args.seed); np.random.seed(args.seed)
    device = torch.device("cpu")
    CKPT_DIR.mkdir(parents=True, exist_ok=True)

    v3_w = json.loads(V3_MACRO.read_text())
    v8_w = json.loads(PROD_MACRO.read_text())
    v6_w = json.loads(V6_MACRO.read_text()) if V6_MACRO.exists() else v8_w

    model = MacroBrain3V9().to(device)
    model.init_from_v8_json(Path(args.init_weights))
    anchor = copy.deepcopy(model).eval()
    for p in anchor.parameters(): p.requires_grad_(False)

    workers = [MacroWorkerProc(WORKER_SCRIPT) for _ in range(args.workers)]
    league: List[Dict] = [v8_w, v3_w, v6_w]
    try:
        print(f"[Macro v9 48-float Market-Arbitrage] workers={args.workers} dur={args.duration_sec}s updates={args.updates} kl={args.kl_coef} temp={args.temp_start}->{args.temp_end}", flush=True)
        ev0 = quad_eval(workers, model.to_weights_dict({}, quantize=False), v3_w, v6_w, v8_w, "upd   0 (v8 warm)", n=args.eval_n)
        best_score = ev0["score"]
        if args.save_init:
            meta0 = {"arch": "res_silu_rmsnorm", "obsDim": MODE_V9_OBS, "steps": 0, "score": round(best_score, 4)}
            Path(args.out_weights).write_text(json.dumps(model.to_weights_dict(meta0, quantize=True), separators=(",", ":")))
        opt = torch.optim.AdamW(model.parameters(), lr=args.lr, eps=1e-5, weight_decay=1e-4)
        total_matches = 0
        for upd in range(1, args.updates + 1):
            frac = upd / args.updates
            lr_now = args.lr * (0.10 + 0.90 * 0.5 * (1.0 + math.cos(math.pi * frac)))
            for pg in opt.param_groups: pg["lr"] = lr_now
            temp = args.temp_start * (1.0 - frac) + args.temp_end * frac
            ent_coef = 0.015 * (1.0 - frac) + 0.004 * frac
            wd = model.to_weights_dict({}, quantize=False)

            t0 = time.perf_counter()
            for wi, w in enumerate(workers):
                r_mod = (upd + wi) % 12
                if r_mod < 2: rl_frac = 1.0; opp_mode = "heuristic"; opp_w = v8_w
                elif r_mod < 5: rl_frac = 0.5; opp_mode = "heuristic"; opp_w = v3_w
                elif r_mod < 8: rl_frac = 0.5; opp_mode = "v3"; opp_w = v3_w
                else: rl_frac = 0.5; opp_mode = "v3"; opp_w = league[(upd + wi) % len(league)]
                w.send({
                    "cmd": "run", "weights": wd, "oppWeights": opp_w,
                    "seed": args.seed + upd * 1013 + wi * 47,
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
                    if len(r["cands"]) >= 2: s_cands.append(r["cands"]); s_act.append(r["act"]); s_rew.append(r["rew"])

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
                        lp_raw, _ = masked_log_probs(lg, mask_t[idx])
                        kl = (p_anc[idx] * (lp_anc[idx] - lp_raw.clamp(min=-30))).sum(dim=-1).mean()
                        loss = pg + 0.5 * vf - ent_coef * ent.mean() + args.kl_coef * kl
                        opt.zero_grad(); loss.backward(); nn.utils.clip_grad_norm_(model.parameters(), 0.5); opt.step()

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
                ev = quad_eval(workers, model.to_weights_dict({}, quantize=False), v3_w, v6_w, v8_w, f"upd {upd:3d}", n=args.eval_n)
                snap = model.to_weights_dict({}, quantize=True)
                league.append(snap)
                if len(league) > 7: league.pop(3)
                if ev["score"] > best_score:
                    best_score = ev["score"]
                    meta = {"arch": "res_silu_rmsnorm", "obsDim": MODE_V9_OBS, "steps": int(total_matches * args.duration_sec * 20), "score": round(best_score, 4)}
                    torch.save({"model": model.state_dict(), "meta": meta}, CKPT_DIR / "best.pt")
                    txt = json.dumps(model.to_weights_dict(meta, quantize=True), separators=(",", ":"))
                    Path(args.out_weights).write_text(txt)
                    print(f"  *** NEW BEST MACRO v9 {best_score:+.3f}! Exported {args.out_weights} ({len(txt)/1024:.1f} KB) ***", flush=True)
    finally:
        for w in workers:
            w.close()


if __name__ == "__main__":
    main()
