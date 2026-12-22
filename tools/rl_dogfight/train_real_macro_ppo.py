#!/usr/bin/env python3
"""
Multi-Worker Real NovaJS ECS Full 16-Bot Retail `ffa_mega` Match PPO Trainer for Brain 3 v2!

Trains ALL THREE Brain 3 heads jointly inside 100% REAL NovaJS 16-bot retail `ffa_mega` matches
with our LIVE trained Brain 1 v2 (Dogfighter) + Brain 2 v2 (Miner) flying every RL ship:
  - Head A (Macro Mode Selector):      38 -> 64 (tanh) -> 32 (tanh) -> 7
  - Head B (Docked Stay-vs-Undock):    10 -> 32 (tanh) -> 1
  - Head C (Universal Shopper):        16 -> 32 (tanh) -> 1 (plus unseen-outfit catalog invariance!)
"""

import argparse
import json
import math
import os
import struct
import subprocess
import sys
import time
from pathlib import Path
from typing import Dict, List, Tuple

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F

MODE_OBS = 38; MODE_H1 = 64; MODE_H2 = 32; MODE_ACT = 7
DOCK_OBS = 10; DOCK_H1 = 32
SHOP_DIM = 16; SHOP_H1 = 32

REPO_ROOT = Path(__file__).resolve().parents[2]
WORKER_SCRIPT = REPO_ROOT / "tools" / "rl_dogfight" / "runs" / "macro_worker.mjs"
WEIGHTS_OUT = REPO_ROOT / "nova" / "src" / "nova_plugin" / "conquest" / "macro_policy_mlp_weights.json"
CKPT_DIR = REPO_ROOT / "tools" / "rl_dogfight" / "checkpoints" / "real_macro_v2"


class MacroWorkerProc:
    def __init__(self, worker_path: Path):
        self.proc = subprocess.Popen(
            ["bun", str(worker_path), "--worker"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            cwd=str(REPO_ROOT),
        )

    def send(self, obj: Dict) -> None:
        assert self.proc.stdin is not None
        raw = json.dumps(obj, separators=(",", ":")).encode("utf-8")
        self.proc.stdin.write(struct.pack("<I", len(raw)) + raw)
        self.proc.stdin.flush()

    def recv(self) -> Dict:
        assert self.proc.stdout is not None
        hdr = self._read_exact(4)
        n = struct.unpack("<I", hdr)[0]
        return json.loads(self._read_exact(n).decode("utf-8"))

    def _read_exact(self, n: int) -> bytes:
        assert self.proc.stdout is not None
        b = bytearray()
        while len(b) < n:
            chunk = self.proc.stdout.read(n - len(b))
            if not chunk:
                raise RuntimeError(f"Macro worker EOF (rc={self.proc.poll()})")
            b.extend(chunk)
        return bytes(b)

    def close(self) -> None:
        try:
            self.send({"cmd": "quit"})
            self.proc.wait(timeout=3)
        except Exception:
            self.proc.kill()


def ortho_init(layer: nn.Linear, gain: float = 1.0) -> nn.Linear:
    nn.init.orthogonal_(layer.weight, gain=gain)
    nn.init.zeros_(layer.bias)
    return layer


class MacroBrain3(nn.Module):
    def __init__(self) -> None:
        super().__init__()
        # Head A: Mode selector (38 -> 64 -> 32 -> 7)
        self.m1 = ortho_init(nn.Linear(MODE_OBS, MODE_H1), 1.0)
        self.m2 = ortho_init(nn.Linear(MODE_H1, MODE_H2), 1.0)
        self.m3 = ortho_init(nn.Linear(MODE_H2, MODE_ACT), 0.05)
        self.mv = nn.Sequential(
            ortho_init(nn.Linear(MODE_OBS, 96), 1.0),
            nn.Tanh(),
            ortho_init(nn.Linear(96, 64), 1.0),
            nn.Tanh(),
            ortho_init(nn.Linear(64, 1), 0.5),
        )

        # Head B: Dock stay-vs-undock (10 -> 32 -> 1)
        self.d1 = ortho_init(nn.Linear(DOCK_OBS, DOCK_H1), 1.0)
        self.d2 = ortho_init(nn.Linear(DOCK_H1, 1), 0.05)
        self.dv = nn.Sequential(
            ortho_init(nn.Linear(DOCK_OBS, 32), 1.0),
            nn.Tanh(),
            ortho_init(nn.Linear(32, 1), 0.5),
        )

        # Head C: Universal stat-delta shopper (16 -> 32 -> 1) + context baseline
        self.s1 = ortho_init(nn.Linear(SHOP_DIM, SHOP_H1), 1.0)
        self.s2 = ortho_init(nn.Linear(SHOP_H1, 1), 0.05)
        self.sv = nn.Sequential(
            ortho_init(nn.Linear(SHOP_DIM, 32), 1.0),
            nn.Tanh(),
            ortho_init(nn.Linear(32, 1), 0.5),
        )

    def mode_logits(self, obs: torch.Tensor) -> Tuple[torch.Tensor, torch.Tensor, torch.Tensor]:
        h1 = torch.tanh(self.m1(obs))
        h2 = torch.tanh(self.m2(h1))
        return self.m3(h2), h1, h2

    def mode_value(self, obs: torch.Tensor) -> torch.Tensor:
        return self.mv(obs).squeeze(-1)

    def dock_logit(self, obs: torch.Tensor) -> torch.Tensor:
        return self.d2(torch.tanh(self.d1(obs))).squeeze(-1)

    def dock_value(self, obs: torch.Tensor) -> torch.Tensor:
        return self.dv(obs).squeeze(-1)

    def shop_score(self, feat: torch.Tensor) -> torch.Tensor:
        return self.s2(torch.tanh(self.s1(feat))).squeeze(-1)

    def shop_value(self, save_feat: torch.Tensor) -> torch.Tensor:
        return self.sv(save_feat).squeeze(-1)

    def to_weights_dict(self, meta: Dict, quantize: bool = False) -> Dict:
        def enc(t: torch.Tensor) -> Tuple[List, float]:
            arr = t.detach().cpu().numpy().ravel()
            if not quantize:
                return [round(float(x), 6) for x in arr], 1.0
            mx = float(np.max(np.abs(arr)))
            scale = mx / 127.0 if mx > 1e-8 else 1e-8
            q = np.clip(np.round(arr / scale), -127, 127).astype(np.int32).tolist()
            return q, round(scale, 10)

        mw1, ms1 = enc(self.m1.weight); mw2, ms2 = enc(self.m2.weight); mw3, ms3 = enc(self.m3.weight)
        dw1, ds1 = enc(self.d1.weight); dw2, ds2 = enc(self.d2.weight)
        sw1, ss1 = enc(self.s1.weight); sw2, ss2 = enc(self.s2.weight)
        return {
            "version": 2,
            "trained": True,
            "mode": {
                "obsDim": MODE_OBS, "h1": MODE_H1, "h2": MODE_H2, "actDim": MODE_ACT,
                "scaleW1": ms1, "scaleW2": ms2, "scaleW3": ms3,
                "w1": mw1, "b1": [round(float(x), 6) for x in self.m1.bias.detach().cpu().numpy().ravel()],
                "w2": mw2, "b2": [round(float(x), 6) for x in self.m2.bias.detach().cpu().numpy().ravel()],
                "w3": mw3, "b3": [round(float(x), 6) for x in self.m3.bias.detach().cpu().numpy().ravel()],
            },
            "dock": {
                "obsDim": DOCK_OBS, "h1": DOCK_H1,
                "scaleW1": ds1, "scaleW2": ds2,
                "w1": dw1, "b1": [round(float(x), 6) for x in self.d1.bias.detach().cpu().numpy().ravel()],
                "w2": dw2, "b2": [round(float(x), 6) for x in self.d2.bias.detach().cpu().numpy().ravel()],
            },
            "shopper": {
                "featDim": SHOP_DIM, "h1": SHOP_H1,
                "scaleW1": ss1, "scaleW2": ss2,
                "w1": sw1, "b1": [round(float(x), 6) for x in self.s1.bias.detach().cpu().numpy().ravel()],
                "w2": sw2, "b2": [round(float(x), 6) for x in self.s2.bias.detach().cpu().numpy().ravel()],
            },
            "meta": meta,
        }


def warmstart_brain3(model: MacroBrain3, device: torch.device) -> None:
    """
    Seeds high-rank, non-collapsed initial policies for all 3 heads before real-ECS 16-bot PPO:
      - Head A: balanced coverage of ALL 7 modes (MINE_SAFE, MINE_RICH, SCOOP_LOOT,
        HARVEST_PLANET, HAUL_DOCK, ATTACK_OPPORTUNITY, RETREAT_DOCK)
      - Head B: smooth stay-vs-undock survival surface (wait when wounded or camped, undock when healthy & safe)
      - Head C: universal stat-delta ROI ranking across hull upgrades, real & randomized UNSEEN outfits,
        and saving when close to an imminent hull upgrade!
    """
    rng = np.random.default_rng(777)
    opt = torch.optim.Adam(model.parameters(), lr=3e-3)

    # 1. Head A (24,000 diverse tactical states)
    Na = 24_000
    Xa = np.zeros((Na, MODE_OBS), dtype=np.float32)
    Ya = np.zeros(Na, dtype=np.int64)
    Xa[:, 0] = rng.uniform(0, 1, Na); Xa[:, 1] = rng.uniform(0.1, 1, Na)
    Xa[:, 2] = 0.5 * (Xa[:, 0] + Xa[:, 1])
    Xa[:, 3] = rng.uniform(0, 1, Na) * (rng.random(Na) < 0.35)
    Xa[:, 4] = (rng.random(Na) < 0.25).astype(np.float32)
    Xa[:, 5] = rng.uniform(0, 1, Na)
    Xa[:, 6] = rng.uniform(0, 1, Na)  # cargoFill
    Xa[:, 7] = Xa[:, 6] * rng.uniform(0.2, 1.0, Na)
    Xa[:, 8] = rng.uniform(0, 1.3, Na) # credToNext
    Xa[:, 9] = np.clip(Xa[:, 8] + Xa[:, 7], 0, 1.5)
    Xa[:, 10] = rng.uniform(0.05, 1.0, Na)
    Xa[:, 11] = rng.uniform(0.05, 1.0, Na)
    Xa[:, 12] = rng.uniform(0.05, 1.0, Na)
    Xa[:, 13] = rng.uniform(0, 1.0, Na) * (rng.random(Na) < 0.5)
    Xa[:, 14] = rng.uniform(0.05, 1.0, Na)
    Xa[:, 15] = Xa[:, 6] * rng.uniform(0.3, 1.0, Na)
    Xa[:, 16] = rng.uniform(0.05, 1.0, Na)
    Xa[:, 17] = rng.uniform(0.1, 0.95, Na)
    Xa[:, 18] = (rng.random(Na) < 0.4).astype(np.float32)
    Xa[:, 19] = rng.uniform(0, 0.8, Na)
    has_opp = rng.random(Na) < 0.6
    Xa[:, 20] = has_opp.astype(np.float32)
    Xa[:, 21] = np.where(has_opp, rng.uniform(-1, 1, Na), 0.0)
    Xa[:, 22] = np.where(has_opp, rng.uniform(0.1, 1, Na), 1.0)
    Xa[:, 23] = np.where(has_opp, rng.uniform(0.1, 1, Na), 1.0)
    Xa[:, 24] = np.where(has_opp, rng.uniform(0.1, 1, Na), 0.0)
    has_str = rng.random(Na) < 0.4
    Xa[:, 25] = has_str.astype(np.float32)
    Xa[:, 26] = np.where(has_str, rng.uniform(0.1, 1, Na), 0.0)
    Xa[:, 27] = np.where(has_str, rng.uniform(0.1, 1, Na), 1.0)
    Xa[:, 28] = np.where(has_str, (rng.random(Na) < 0.5).astype(np.float32), 0.0)
    Xa[:, 32] = rng.uniform(0, 1, Na); Xa[:, 33] = rng.uniform(0, 1, Na)
    Xa[:, 34] = Xa[:, 15] * rng.uniform(0.3, 1.0, Na)
    Xa[:, 35] = rng.uniform(0, 0.8, Na) * (rng.random(Na) < 0.3)
    Xa[:, 36] = rng.uniform(0, 1.0, Na)
    Xa[:, 37] = (Xa[:, 3] > 0.2).astype(np.float32)

    for i in range(Na):
        hp = Xa[i, 2]; dis = Xa[i, 4]; cfill = Xa[i, 6]; tot_next = Xa[i, 9]; cred_next = Xa[i, 8]
        if hp < 0.42 or dis > 0.65 or (Xa[i, 25] > 0.5 and Xa[i, 26] > 0.25 and Xa[i, 27] < 0.48 and (Xa[i, 28] > 0.5 or hp < 0.72)):
            Ya[i] = 6  # RETREAT_DOCK
        elif cfill >= 0.78 or cred_next >= 0.98 or (tot_next >= 0.98 and cfill >= 0.30) or (Xa[i, 15] >= 0.55 and Xa[i, 14] < 0.35):
            Ya[i] = 4  # HAUL_DOCK
        elif Xa[i, 20] > 0.5 and hp > 0.62 and Xa[i, 23] < 0.65 and (Xa[i, 21] > 0.15 or (Xa[i, 21] > -0.05 and Xa[i, 22] < 0.55)):
            Ya[i] = 5  # ATTACK_OPPORTUNITY (only weak/defeatable!)
        elif Xa[i, 13] > 0.35 and Xa[i, 12] < 0.45 and cfill < 0.92:
            Ya[i] = 2  # SCOOP_LOOT
        elif Xa[i, 36] > 0.72 and Xa[i, 16] < 0.28 and Xa[i, 10] > 0.45 and cfill < 0.75:
            Ya[i] = 3  # HARVEST_PLANET
        elif Xa[i, 5] >= 0.25 and hp > 0.72 and Xa[i, 11] < 0.65 and Xa[i, 25] < 0.5:
            Ya[i] = 1  # MINE_RICH
        else:
            Ya[i] = 0  # MINE_SAFE

    # 2. Head B (12,000 dock stay-vs-undock states matching bot_spawning.ts obs[0..9]!)
    Nb = 12_000
    Xb = np.zeros((Nb, DOCK_OBS), dtype=np.float32)
    Xb[:, 0] = rng.uniform(0.05, 1.0, Nb)
    Xb[:, 1] = rng.uniform(0.10, 1.0, Nb)
    Xb[:, 2] = np.minimum(Xb[:, 0], Xb[:, 1])
    Xb[:, 3] = rng.uniform(0.0, 1.0, Nb)       # dockedElapsedMs / 15000
    Xb[:, 4] = rng.uniform(-1.0, 1.0, Nb)      # hostileRelRating (>0 stronger, -1 none)
    Xb[:, 5] = rng.uniform(0.05, 1.0, Nb)      # nearestDist / 1400
    Xb[:, 6] = rng.uniform(0.0, 1.0, Nb)       # nearbyCount / 4
    Xb[:, 7] = rng.choice([0.0, 1.0], Nb)      # hostileMovingAway
    Xb[:, 8] = rng.uniform(0.0, 1.0, Nb)       # tier / 7
    Xb[:, 9] = (Xb[:, 2] < 0.72).astype(np.float32)
    camper = (Xb[:, 4] > 0.05) & (Xb[:, 5] < 0.62) & (Xb[:, 7] < 0.5)
    # Wait if wounded (<0.82) or strong camper outside (unless waited >12s & healthy >=0.85)
    should_undock = ((Xb[:, 2] >= 0.84) & (~camper)) | ((Xb[:, 2] >= 0.90) & (Xb[:, 3] > 0.78))
    Yb = should_undock.astype(np.float32)

    # 3. Head C (10,000 randomized candidate sets including unseen outfits + traps!)
    Ns = 10_000
    Xs_list = []
    Ys_list = []
    for _ in range(Ns):
        tier = rng.uniform(0.0, 0.85)
        t_left = rng.uniform(0.1, 1.0)
        crate = rng.uniform(0.1, 1.0)
        can_hull = rng.random() < 0.55
        cands = []
        utils = []
        # Save option
        fs = np.zeros(SHOP_DIM, dtype=np.float32)
        fs[0] = 1.0; fs[2] = rng.uniform(0.1, 1.0); fs[12] = tier; fs[14] = t_left; fs[15] = crate
        cands.append(fs)
        # Saving is valuable when close to affording next hull (fs[2] high) and not yet affordable
        utils.append(0.35 + (0.65 if (not can_hull and fs[2] > 0.62) else 0.0))

        if can_hull:
            fh = np.zeros(SHOP_DIM, dtype=np.float32)
            fh[1] = 1.0; fh[2] = rng.uniform(0.5, 1.0); fh[3] = 1.0
            fh[4] = rng.uniform(0.25, 0.9); fh[5] = rng.uniform(0.25, 0.9)
            fh[6] = rng.uniform(-0.1, 0.4); fh[11] = rng.uniform(0.0, 0.6)
            fh[12] = tier; fh[14] = t_left; fh[15] = crate
            cands.append(fh)
            utils.append(1.45 + 0.8 * fh[4] + 0.8 * fh[5])

        # 3 randomized outfits (including mining tractor, strong unseen upgrades, and overpriced traps!)
        for k in range(3):
            fo = np.zeros(SHOP_DIM, dtype=np.float32)
            price_frac = rng.uniform(0.15, 0.95)
            price_vs_hull = rng.uniform(0.10, 0.90)
            fo[2] = price_frac; fo[3] = price_vs_hull
            if k == 0 and rng.random() < 0.4:
                # Mining tractor / drill style economy multiplier
                fo[9] = 1.0; fo[10] = rng.choice([0.0, 1.0]); fo[11] = rng.uniform(0.0, 0.3)
            elif k == 2 and rng.random() < 0.5:
                # Overpriced weak trap outfit!
                fo[4] = rng.uniform(0.0, 0.04); fo[5] = rng.uniform(0.0, 0.03)
                fo[2] = rng.uniform(0.65, 1.0); fo[3] = rng.uniform(0.45, 0.95)
            else:
                # General stat-delta outfit (shields, armor, weapons, engines, regen)
                fo[4] = rng.uniform(0.0, 0.75); fo[5] = rng.uniform(0.0, 0.75)
                fo[6] = rng.uniform(0.0, 0.4); fo[7] = rng.uniform(0.0, 0.3)
                fo[8] = rng.uniform(0.0, 0.5); fo[11] = rng.uniform(0.0, 0.5)
            fo[12] = tier; fo[13] = rng.uniform(0.0, 0.5); fo[14] = t_left; fo[15] = crate
            cands.append(fo)
            roi = (
                1.3 * fo[4] + 1.5 * fo[5] + 0.5 * fo[6] + 0.6 * fo[8]
                + (1.25 * fo[9] + 0.95 * fo[10]) * (0.4 + 0.9 * t_left)
                + 0.45 * fo[11]
            ) / max(0.18, fo[3] + 0.15)
            utils.append(roi - 0.35 * fo[13])
        Xs_list.append(np.stack(cands, axis=0))
        Ys_list.append(np.array(utils, dtype=np.float32))

    Xa_t = torch.from_numpy(Xa).to(device); Ya_t = torch.from_numpy(Ya).to(device)
    Xb_t = torch.from_numpy(Xb).to(device); Yb_t = torch.from_numpy(Yb).to(device)

    for _ in range(14):
        # Head A
        perm = torch.randperm(Na, device=device)
        for s in range(0, Na, 1024):
            idx = perm[s : s + 1024]
            lg, _, _ = model.mode_logits(Xa_t[idx])
            loss = F.cross_entropy(lg, Ya_t[idx])
            opt.zero_grad(); loss.backward(); opt.step()
        # Head B
        permb = torch.randperm(Nb, device=device)
        for s in range(0, Nb, 1024):
            idx = permb[s : s + 1024]
            loss = F.binary_cross_entropy_with_logits(model.dock_logit(Xb_t[idx]), Yb_t[idx])
            opt.zero_grad(); loss.backward(); opt.step()
        # Head C (batch of 128 candidate sets)
        for s in range(0, Ns, 128):
            chunk_x = Xs_list[s : s + 128]
            chunk_y = Ys_list[s : s + 128]
            losses = []
            for cx, cy in zip(chunk_x, chunk_y):
                sc = model.shop_score(torch.from_numpy(cx).to(device))
                tgt = torch.softmax(torch.from_numpy(cy).to(device) * 3.0, dim=0)
                losses.append(-(tgt * F.log_softmax(sc, dim=0)).sum())
            loss = torch.stack(losses).mean()
            opt.zero_grad(); loss.backward(); opt.step()
    print("[Brain 3 Warm-Start] Seeded Head A (7 modes), Head B (dock-wait), Head C (universal stat-delta shopper)!", flush=True)


def masked_log_probs(logits: torch.Tensor, masks: torch.Tensor) -> Tuple[torch.Tensor, torch.Tensor]:
    # masks: int bitmask per row -> boolean mask [B, 7]
    bits = torch.arange(MODE_ACT, device=logits.device).unsqueeze(0)
    valid = ((masks.unsqueeze(1) >> bits) & 1).bool()
    masked = logits.masked_fill(~valid, -1e9)
    log_p = F.log_softmax(masked, dim=-1)
    p = torch.exp(log_p)
    ent = -(p * log_p.clamp(min=-30)).sum(dim=-1)
    return log_p, ent


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--workers", type=int, default=12)
    ap.add_argument("--updates", type=int, default=160)
    ap.add_argument("--duration-sec", type=int, default=150)
    ap.add_argument("--lr", type=float, default=3e-4)
    ap.add_argument("--eval-every", type=int, default=10)
    ap.add_argument("--seed", type=int, default=4026)
    ap.add_argument("--out-weights", type=str, default=str(WEIGHTS_OUT))
    args = ap.parse_args()

    torch.manual_seed(args.seed)
    np.random.seed(args.seed)
    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    CKPT_DIR.mkdir(parents=True, exist_ok=True)

    print(
        f"[RealECS Macro Brain 3 v2] device={device} workers={args.workers} "
        f"match_dur={args.duration_sec}s updates={args.updates}",
        flush=True,
    )

    model = MacroBrain3().to(device)
    warmstart_brain3(model, device)
    optimizer = torch.optim.Adam(model.parameters(), lr=args.lr, eps=1e-5)
    workers = [MacroWorkerProc(WORKER_SCRIPT) for _ in range(args.workers)]

    # Run initial Update-0 deterministic retail eval so we immediately track real-ECS PPO gains!
    eval_w0 = model.to_weights_dict({}, quantize=False)
    ev_n0 = min(6, len(workers))
    for wi in range(ev_n0):
        workers[wi].send({
            "cmd": "run", "weights": eval_w0, "seed": 888_000 + wi * 101,
            "durationSec": 180, "rlFraction": 0.5, "temp": 1.0, "deterministic": True, "forceRetail": True,
        })
    ev0 = [workers[wi].recv() for wi in range(ev_n0)]
    e0_rl_t = float(np.mean([r["stats"]["rlAvgTier"] for r in ev0]))
    e0_h_t = float(np.mean([r["stats"]["heurAvgTier"] for r in ev0]))
    e0_rl_w = float(np.mean([r["stats"]["rlAvgWorth"] for r in ev0]))
    e0_h_w = float(np.mean([r["stats"]["heurAvgWorth"] for r in ev0]))
    e0_rl_o = float(np.mean([r["stats"]["rlAvgOutfits"] for r in ev0]))
    best_eval_score = (e0_rl_t - e0_h_t) * 2.0 + (e0_rl_w - e0_h_w) / 100_000.0
    print(
        f"  [EVAL RETAIL 180s x{ev_n0} upd   0 (WS)] RL T={e0_rl_t:.2f} (${e0_rl_w/1e3:.0f}k, out={e0_rl_o:.2f}) vs "
        f"Heur T={e0_h_t:.2f} (${e0_h_w/1e3:.0f}k) | SCORE={best_eval_score:+.3f}",
        flush=True,
    )
    out0 = model.to_weights_dict({"steps": 0, "rlAvgMaxTier": round(e0_rl_t, 3), "heurAvgMaxTier": round(e0_h_t, 3), "rlAvgNetWorth": round(e0_rl_w, 1), "heurAvgNetWorth": round(e0_h_w, 1)}, quantize=True)
    Path(args.out_weights).write_text(json.dumps(out0, separators=(",", ":")))
    torch.save({"model": model.state_dict()}, CKPT_DIR / "best.pt")
    total_matches = 0
    try:
        for upd in range(1, args.updates + 1):
            frac = upd / args.updates
            for pg in optimizer.param_groups:
                pg["lr"] = args.lr * max(0.15, 1.0 - 0.85 * frac)
            temp = 0.90 * (1.0 - frac) + 0.30 * frac
            ent_coef = 0.020 * (1.0 - frac) + 0.004 * frac

            w_dict = model.to_weights_dict({}, quantize=False)
            t0 = time.perf_counter()
            for wi, w in enumerate(workers):
                # Mix 8 RL vs 8 Heur (70%) and 12 RL vs 4 Heur (30%) so RL beats both Heur AND RL!
                rl_frac = 0.75 if (upd > args.updates * 0.5 and wi % 3 == 0) else 0.50
                w.send({
                    "cmd": "run",
                    "weights": w_dict,
                    "seed": args.seed + upd * 1000 + wi * 37,
                    "durationSec": args.duration_sec,
                    "rlFraction": rl_frac,
                    "temp": temp,
                    "deterministic": False,
                    "forceRetail": False,
                })
            batch_res = [w.recv() for w in workers]
            roll_sec = time.perf_counter() - t0
            total_matches += len(workers)

            # Collate Mode (Head A), Dock (Head B), Shop (Head C) trajectories
            m_obs, m_mask, m_act, m_rew, m_done = [], [], [], [], []
            d_obs, d_act, d_rew = [], [], []
            s_cands, s_act, s_rew = [], [], []
            rl_tiers, h_tiers, rl_worths, h_worths, rl_outfits, h_outfits = [], [], [], [], [], []
            mode_counts = np.zeros(MODE_ACT, dtype=np.int64)
            shop_buys = {"save": 0, "hull": 0, "outfit": 0}

            for res in batch_res:
                st = res["stats"]
                rl_tiers.append(st["rlAvgTier"]); h_tiers.append(st["heurAvgTier"])
                rl_worths.append(st["rlAvgWorth"]); h_worths.append(st["heurAvgWorth"])
                rl_outfits.append(st["rlAvgOutfits"]); h_outfits.append(st["heurAvgOutfits"])
                mode_counts += np.array(st["modeCounts"], dtype=np.int64)
                for k in shop_buys: shop_buys[k] += st["shopBuys"][k]

                for r in res["mode"]:
                    m_obs.append(r["obs"]); m_mask.append(r["mask"]); m_act.append(r["act"])
                    m_rew.append(r["rew"]); m_done.append(r["done"])
                for r in res["dock"]:
                    d_obs.append(r["obs"]); d_act.append(r["act"]); d_rew.append(r["rew"])
                for r in res["shop"]:
                    if len(r["cands"]) >= 2:
                        s_cands.append(r["cands"]); s_act.append(r["act"]); s_rew.append(r["rew"])

            # --- 1. Head A (Mode) PPO with GAE ---
            if len(m_obs) >= 64:
                obs_t = torch.tensor(m_obs, dtype=torch.float32, device=device)
                mask_t = torch.tensor(m_mask, dtype=torch.long, device=device)
                act_t = torch.tensor(m_act, dtype=torch.long, device=device)
                rew_np = np.array(m_rew, dtype=np.float32)
                done_np = np.array(m_done, dtype=np.float32)

                with torch.no_grad():
                    vals_np = model.mode_value(obs_t).cpu().numpy()
                    logits0, _, _ = model.mode_logits(obs_t)
                    lp0_all, _ = masked_log_probs(logits0 / max(0.15, temp), mask_t)
                    old_lp = lp0_all.gather(1, act_t.unsqueeze(1)).squeeze(1)

                # Per-sequence GAE (gamma=0.996 bridges 10s haul-and-upgrade flights cleanly!)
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
                        optimizer.zero_grad()
                        loss.backward()
                        nn.utils.clip_grad_norm_(model.parameters(), 0.5)
                        optimizer.step()

            # --- 2. Head B (Dock Wait) PPO (4x emphasis so docked decisions stay sharp!) ---
            if len(d_obs) >= 16:
                d_obs_t = torch.tensor(d_obs, dtype=torch.float32, device=device)
                d_act_t = torch.tensor(d_act, dtype=torch.float32, device=device)
                d_ret_t = torch.tensor(d_rew, dtype=torch.float32, device=device)
                with torch.no_grad():
                    d_v0 = model.dock_value(d_obs_t)
                    d_adv = d_ret_t - d_v0
                    d_adv = (d_adv - d_adv.mean()) / (d_adv.std() + 1e-8)
                    d_dist0 = torch.distributions.Bernoulli(logits=model.dock_logit(d_obs_t) / max(0.25, temp))
                    d_old_lp = d_dist0.log_prob(d_act_t)

                for _ in range(4):
                    d_dist = torch.distributions.Bernoulli(logits=model.dock_logit(d_obs_t) / max(0.25, temp))
                    d_nlp = d_dist.log_prob(d_act_t)
                    ratio = torch.exp(d_nlp - d_old_lp)
                    pg = torch.max(-d_adv * ratio, -d_adv * ratio.clamp(0.8, 1.2)).mean()
                    vf = 0.5 * F.mse_loss(model.dock_value(d_obs_t), d_ret_t)
                    # Light survival-vs-idle anchor so Head B never collapses to 0% or 100% undock!
                    min_hp = d_obs_t[:, 2]
                    camp = (d_obs_t[:, 4] > 0.05) & (d_obs_t[:, 5] < 0.62) & (d_obs_t[:, 7] < 0.5)
                    clear_wait = (min_hp < 0.55) | (camp & (min_hp < 0.85))
                    clear_go = (min_hp >= 0.85) & (~camp)
                    anc_mask = (clear_wait | clear_go).float()
                    anc_tgt = clear_go.float()
                    anc_bce = (F.binary_cross_entropy_with_logits(model.dock_logit(d_obs_t), anc_tgt, reduction="none") * anc_mask).sum() / (anc_mask.sum() + 1.0)
                    loss = pg + 0.5 * vf - 0.015 * d_dist.entropy().mean() + 0.25 * anc_bce
                    optimizer.zero_grad()
                    loss.backward()
                    nn.utils.clip_grad_norm_(model.parameters(), 0.5)
                    optimizer.step()

            # --- 3. Head C (Universal Shopper) PPO with per-state baseline + unseen-outfit anchor! ---
            if len(s_cands) >= 8:
                save_feats_t = torch.tensor([c[0] for c in s_cands], dtype=torch.float32, device=device)
                s_ret_t = torch.tensor(s_rew, dtype=torch.float32, device=device)
                with torch.no_grad():
                    s_base = model.shop_value(save_feats_t)
                    s_adv = s_ret_t - s_base
                    s_adv = (s_adv - s_adv.mean()) / (s_adv.std() + 1e-6)
                    s_old_lp = []
                    for ci in range(len(s_cands)):
                        cf = torch.tensor(s_cands[ci], dtype=torch.float32, device=device)
                        lp0 = F.log_softmax(model.shop_score(cf) / max(0.15, temp), dim=0)
                        s_old_lp.append(lp0[s_act[ci]].item())
                for _ in range(3):
                    s_loss = torch.tensor(0.0, device=device)
                    for ci in range(len(s_cands)):
                        cf = torch.tensor(s_cands[ci], dtype=torch.float32, device=device)
                        sc = model.shop_score(cf) / max(0.15, temp)
                        lp = F.log_softmax(sc, dim=0)
                        p = torch.exp(lp)
                        ent = -(p * lp.clamp(min=-30)).sum()
                        ratio = torch.exp(lp[s_act[ci]] - s_old_lp[ci])
                        ai = float(s_adv[ci].item())
                        pg = torch.max(torch.tensor(-ai, device=device) * ratio, torch.tensor(-ai, device=device) * ratio.clamp(0.8, 1.2))
                        s_loss = s_loss + pg - 0.012 * ent
                    vf_s = 0.5 * F.mse_loss(model.shop_value(save_feats_t), s_ret_t)
                    loss_c = s_loss / len(s_cands) + 0.5 * vf_s
                    optimizer.zero_grad()
                    loss_c.backward()
                    nn.utils.clip_grad_norm_(model.parameters(), 0.5)
                    optimizer.step()

            mc_pct = 100.0 * mode_counts / max(1, mode_counts.sum())
            print(
                f"upd {upd:3d}/{args.updates} ({roll_sec:4.1f}s) | "
                f"RL T={np.mean(rl_tiers):.2f} (${np.mean(rl_worths)/1e3:.0f}k, out={np.mean(rl_outfits):.2f}) vs "
                f"Heur T={np.mean(h_tiers):.2f} (${np.mean(h_worths)/1e3:.0f}k, out={np.mean(h_outfits):.2f}) | "
                f"tr=(M:{len(m_obs)} D:{len(d_obs)} S:{len(s_cands)}) | "
                f"modes=[S:{mc_pct[0]:.0f} R:{mc_pct[1]:.0f} L:{mc_pct[2]:.0f} H:{mc_pct[3]:.0f} D:{mc_pct[4]:.0f} A:{mc_pct[5]:.0f} F:{mc_pct[6]:.0f}] "
                f"shop={shop_buys}",
                flush=True,
            )

            if upd % args.eval_every == 0 or upd == args.updates:
                eval_w = model.to_weights_dict({}, quantize=False)
                ev_n = min(6, len(workers))
                for wi in range(ev_n):
                    workers[wi].send({
                        "cmd": "run",
                        "weights": eval_w,
                        "seed": 888_000 + wi * 101,
                        "durationSec": 180,
                        "rlFraction": 0.5,
                        "temp": 1.0,
                        "deterministic": True,
                        "forceRetail": True,
                    })
                ev_res = [workers[wi].recv() for wi in range(ev_n)]
                e_rl_t = np.mean([r["stats"]["rlAvgTier"] for r in ev_res])
                e_h_t = np.mean([r["stats"]["heurAvgTier"] for r in ev_res])
                e_rl_w = np.mean([r["stats"]["rlAvgWorth"] for r in ev_res])
                e_h_w = np.mean([r["stats"]["heurAvgWorth"] for r in ev_res])
                e_rl_o = np.mean([r["stats"]["rlAvgOutfits"] for r in ev_res])
                e_rl_k = sum(r["stats"]["rlKills"] for r in ev_res)
                e_rl_d = sum(r["stats"]["rlDeaths"] for r in ev_res)
                e_h_k = sum(r["stats"]["heurKills"] for r in ev_res)
                e_h_d = sum(r["stats"]["heurDeaths"] for r in ev_res)
                ev_score = (e_rl_t - e_h_t) * 2.0 + (e_rl_w - e_h_w) / 100_000.0 + (e_rl_k - e_rl_d) * 0.05
                print(
                    f"  [EVAL RETAIL 180s x{ev_n} upd {upd:3d}] "
                    f"RL T={e_rl_t:.2f} (${e_rl_w/1e3:.0f}k, out={e_rl_o:.2f}, K/D={e_rl_k}/{e_rl_d}) vs "
                    f"Heur T={e_h_t:.2f} (${e_h_w/1e3:.0f}k, K/D={e_h_k}/{e_h_d}) | SCORE={ev_score:+.3f}",
                    flush=True,
                )
                meta = {
                    "steps": int(total_matches * args.duration_sec * 20),
                    "rlAvgMaxTier": round(float(e_rl_t), 3),
                    "heurAvgMaxTier": round(float(e_h_t), 3),
                    "rlAvgNetWorth": round(float(e_rl_w), 1),
                    "heurAvgNetWorth": round(float(e_h_w), 1),
                    "rlAvgOutfits": round(float(e_rl_o), 3),
                }
                if ev_score > best_eval_score:
                    best_eval_score = ev_score
                    torch.save({"model": model.state_dict(), "meta": meta}, CKPT_DIR / "best.pt")
                    out_json = model.to_weights_dict(meta, quantize=True)
                    txt = json.dumps(out_json, separators=(",", ":"))
                    Path(args.out_weights).write_text(txt)
                    print(f"  *** NEW BEST MACRO {best_eval_score:+.3f}! Exported {args.out_weights} ({len(txt)/1024:.1f} KB) ***", flush=True)
    finally:
        for w in workers:
            w.close()


if __name__ == "__main__":
    main()
