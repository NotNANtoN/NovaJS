#!/usr/bin/env python3
from __future__ import annotations
"""
Dedicated PPO fine-tuner for Brain 3 Head B (`10 -> 24 (tanh) -> 1`):
Docked Stay-vs-Undock Controller.

Models the exact NovaJS `ffa_mega` docked tradeoff:
- Gradual shield/armor recharge at LANDED_REPAIR_RATE_PER_SEC = 0.25/s
- Nearby stronger predator camping outside the planet (gradually moves away over ~4-8s)
- Opportunity cost of waiting docked (lost mining/upgrade income per second)
- Risk of immediate ambush/death if undocking at low HP or right into a camping predator!

Updates ONLY the `dock` section of `macro_policy_mlp_weights.json` (preserving
Head A and Head C untouched).
"""
import json
import math
from pathlib import Path

import numpy as np
import torch
import torch.nn as nn
from torch.distributions import Bernoulli

DOCK_OBS_DIM = 10
DOCK_H1 = 24
DT = 0.5  # 2 Hz decision ticks while docked
REPAIR_RATE = 0.25  # exact LANDED_REPAIR_RATE_PER_SEC

REPO_ROOT = Path(__file__).resolve().parents[2]
WEIGHTS_PATH = REPO_ROOT / "nova" / "src" / "nova_plugin" / "conquest" / "macro_policy_mlp_weights.json"


class DockWaitEnvBatch:
    def __init__(self, n: int = 2048, seed: int = 42):
        self.n = n
        self.rng = np.random.default_rng(seed)
        self.reset_mask(np.ones(n, dtype=bool))

    def reset_mask(self, mask: np.ndarray):
        k = int(mask.sum())
        if k == 0:
            return
        if not hasattr(self, "sh"):
            self.sh = np.zeros(self.n, dtype=np.float32)
            self.ar = np.zeros(self.n, dtype=np.float32)
            self.dwell = np.zeros(self.n, dtype=np.float32)
            self.threat_ratio = np.zeros(self.n, dtype=np.float32)
            self.threat_dist = np.zeros(self.n, dtype=np.float32)
            self.tier_norm = np.zeros(self.n, dtype=np.float32)
            self.match_prog = np.zeros(self.n, dtype=np.float32)
            self.was_retreat = np.zeros(self.n, dtype=np.float32)

        # Mix of healthy trade docks (35%), moderately damaged (35%), and critical retreat docks (30%)
        roll = self.rng.random(k)
        sh = np.where(
            roll < 0.35,
            self.rng.uniform(0.85, 1.0, k),
            np.where(roll < 0.70, self.rng.uniform(0.30, 0.85, k), self.rng.uniform(0.0, 0.30, k)),
        )
        ar = np.where(
            roll < 0.35,
            self.rng.uniform(0.90, 1.0, k),
            np.where(roll < 0.70, self.rng.uniform(0.45, 0.95, k), self.rng.uniform(0.15, 0.55, k)),
        )
        self.sh[mask] = sh.astype(np.float32)
        self.ar[mask] = ar.astype(np.float32)
        self.dwell[mask] = self.rng.uniform(1.2, 2.0, k).astype(np.float32)
        has_pred = self.rng.random(k) < 0.45
        self.threat_ratio[mask] = np.where(has_pred, self.rng.uniform(0.75, 2.2, k), 0.0).astype(np.float32)
        self.threat_dist[mask] = np.where(has_pred, self.rng.uniform(150.0, 1050.0, k), 1400.0).astype(np.float32)
        self.tier_norm[mask] = self.rng.uniform(0.0, 1.0, k).astype(np.float32)
        self.match_prog[mask] = self.rng.uniform(0.0, 1.0, k).astype(np.float32)
        self.was_retreat[mask] = (roll >= 0.65).astype(np.float32)

    def get_obs(self) -> np.ndarray:
        obs = np.zeros((self.n, DOCK_OBS_DIM), dtype=np.float32)
        obs[:, 0] = self.sh
        obs[:, 1] = self.ar
        obs[:, 2] = np.minimum(self.sh, self.ar)
        obs[:, 3] = np.clip(self.dwell / 18.0, 0.0, 1.0)
        obs[:, 4] = np.clip(self.threat_ratio / 1.5, 0.0, 1.0)
        obs[:, 5] = (self.threat_ratio > 1.05).astype(np.float32)
        obs[:, 6] = np.clip(1.0 - self.threat_dist / 1200.0, 0.0, 1.0)
        obs[:, 7] = self.tier_norm
        obs[:, 8] = self.match_prog
        obs[:, 9] = self.was_retreat
        return obs

    def step(self, undock_act: np.ndarray):
        undock = (undock_act > 0.5) | (self.dwell >= 17.5)
        rew = np.zeros(self.n, dtype=np.float32)

        # Undocking: evaluate survival & launch readiness
        if undock.any():
            min_hp = np.minimum(self.sh[undock], self.ar[undock])
            # Real ambush risk ONLY when a genuinely stronger predator is camping RIGHT on the planet (<550u)
            pred_close = np.clip((550.0 - self.threat_dist[undock]) / 400.0, 0.0, 1.0)
            pred_str = np.clip((self.threat_ratio[undock] - 1.10) / 0.65, 0.0, 1.3)
            ambush_risk = np.clip(pred_close * pred_str * (1.10 - 0.55 * min_hp), 0.0, 0.75)
            # Low-HP fragility matters below ~70% HP (waiting from 75% -> 100% wastes farming time!)
            low_hp_risk = np.clip((0.72 - min_hp) * 1.10, 0.0, 0.70) ** 1.5
            death_prob = np.clip(1.0 - (1.0 - ambush_risk) * (1.0 - low_hp_risk), 0.0, 0.85)
            died = self.rng.random(int(undock.sum())) < death_prob
            tier_mult = 1.0 + 0.35 * self.tier_norm[undock]
            rew[undock] = np.where(died, -2.4 * tier_mult, 0.9 * np.minimum(1.0, min_hp / 0.80))

        # Staying docked: real opportunity cost of lost mining/upgrade time!
        stay = ~undock
        if stay.any():
            rew[stay] = -(0.14 + 0.05 * self.tier_norm[stay])
            self.dwell[stay] += DT
            self.sh[stay] = np.minimum(1.0, self.sh[stay] + REPAIR_RATE * DT)
            self.ar[stay] = np.minimum(1.0, self.ar[stay] + REPAIR_RATE * DT)
            drift = self.rng.uniform(55.0, 150.0, int(stay.sum())).astype(np.float32) * DT
            self.threat_dist[stay] = np.minimum(1400.0, self.threat_dist[stay] + drift)
            left = self.threat_dist[stay] >= 1200.0
            tr = self.threat_ratio[stay]
            tr[left] = 0.0
            self.threat_ratio[stay] = tr

        done = undock.astype(np.float32)
        self.reset_mask(undock)
        return self.get_obs(), rew, done


class DockWaitPolicy(nn.Module):
    def __init__(self):
        super().__init__()
        self.fc1 = nn.Linear(DOCK_OBS_DIM, DOCK_H1)
        self.out = nn.Linear(DOCK_H1, 1)
        self.critic = nn.Sequential(
            nn.Linear(DOCK_OBS_DIM, 48), nn.Tanh(),
            nn.Linear(48, 1),
        )

    def logit(self, x: torch.Tensor) -> torch.Tensor:
        return self.out(torch.tanh(self.fc1(x))).squeeze(-1)

    def act(self, x: torch.Tensor, a: torch.Tensor | None = None):
        dist = Bernoulli(logits=self.logit(x))
        if a is None:
            a = dist.sample()
        return a, dist.log_prob(a), dist.entropy(), self.critic(x).squeeze(-1)


def main():
    torch.manual_seed(42)
    env = DockWaitEnvBatch(2048, seed=42)
    model = DockWaitPolicy()
    opt = torch.optim.Adam(model.parameters(), lr=2e-3)

    T = 32
    N = env.n
    obs_np = env.get_obs()

    for upd in range(1, 121):
        obs_b = torch.zeros((T, N, DOCK_OBS_DIM))
        act_b = torch.zeros((T, N))
        lp_b = torch.zeros((T, N))
        rew_b = torch.zeros((T, N))
        done_b = torch.zeros((T, N))
        val_b = torch.zeros((T, N))

        with torch.no_grad():
            for t in range(T):
                ot = torch.from_numpy(obs_np.copy())
                obs_b[t] = ot
                a, lp, _, v = model.act(ot)
                act_b[t] = a
                lp_b[t] = lp
                val_b[t] = v
                obs_np, r, d = env.step(a.numpy())
                rew_b[t] = torch.from_numpy(r)
                done_b[t] = torch.from_numpy(d)
            nv = model.critic(torch.from_numpy(obs_np.copy())).squeeze(-1)

        adv = torch.zeros((T, N))
        gae = torch.zeros(N)
        for t in reversed(range(T)):
            nt = 1.0 - done_b[t]
            nxt = nv if t == T - 1 else val_b[t + 1]
            delta = rew_b[t] + 0.98 * nxt * nt - val_b[t]
            gae = delta + 0.98 * 0.95 * nt * gae
            adv[t] = gae
        ret = adv + val_b

        bo = obs_b.reshape(-1, DOCK_OBS_DIM)
        ba = act_b.reshape(-1)
        blp = lp_b.reshape(-1)
        badv = adv.reshape(-1)
        bret = ret.reshape(-1)
        ent_coef = 0.01 * (1.0 - 0.9 * (upd / 120.0))

        inds = np.arange(T * N)
        for _ in range(4):
            np.random.shuffle(inds)
            for s in range(0, T * N, 4096):
                mb = inds[s : s + 4096]
                _, nlp, ent, nval = model.act(bo[mb], ba[mb])
                ratio = (nlp - blp[mb]).exp()
                ma = (badv[mb] - badv[mb].mean()) / (badv[mb].std() + 1e-8)
                pg = torch.max(-ma * ratio, -ma * ratio.clamp(0.8, 1.2)).mean()
                vf = 0.5 * ((nval - bret[mb]) ** 2).mean()
                loss = pg - ent_coef * ent.mean() + 0.5 * vf
                opt.zero_grad(set_to_none=True)
                loss.backward()
                nn.utils.clip_grad_norm_(model.parameters(), 0.5)
                opt.step()

    with torch.no_grad():
        def p(x):
            return float(torch.sigmoid(model.logit(torch.tensor([x], dtype=torch.float32)))[0])

        print("=== Learned Head B (Dock-Wait) Undock Probabilities ===")
        print(f"  Damaged (20% HP) + Predator camping (1.8s): {p([0.2, 0.3, 0.2, 0.1, 0.9, 1.0, 0.85, 0.4, 0.3, 1.0]):.3f} (STAY!)")
        print(f"  Damaged (20% HP) + Safe outside     (1.8s): {p([0.2, 0.3, 0.2, 0.1, 0.0, 0.0, 0.00, 0.4, 0.3, 1.0]):.3f} (RECHARGE!)")
        print(f"  Half HP (55% HP) + Safe outside     (3.6s): {p([0.55, 0.65, 0.55, 0.2, 0.0, 0.0, 0.0, 0.4, 0.3, 1.0]):.3f}")
        print(f"  Healed  (85% HP) + Predator camping (3.6s): {p([0.85, 0.85, 0.85, 0.2, 0.9, 1.0, 0.85, 0.4, 0.3, 1.0]):.3f} (WAIT OUT PREDATOR!)")
        print(f"  Healed  (85% HP) + Safe outside     (3.6s): {p([0.85, 0.85, 0.85, 0.2, 0.0, 0.0, 0.00, 0.4, 0.3, 1.0]):.3f} (UNDOCK!)")
        print(f"  Full HP (100% HP)+ Safe outside     (1.8s): {p([1.0, 1.0, 1.0, 0.1, 0.0, 0.0, 0.00, 0.4, 0.3, 0.0]):.3f} (UNDOCK FAST!)")

    # Patch ONLY `dock` head inside macro_policy_mlp_weights.json
    payload = json.loads(WEIGHTS_PATH.read_text(encoding="utf-8"))

    def q16(tensor: torch.Tensor):
        arr = tensor.detach().cpu().numpy().reshape(-1).astype(np.float32)
        scale = max(float(np.max(np.abs(arr))) / 32767.0, 1e-8)
        q = np.clip(np.round(arr / scale), -32767, 32767).astype(np.int32).tolist()
        return q, round(scale, 8)

    dw1, dsw1 = q16(model.fc1.weight)
    dw2, dsw2 = q16(model.out.weight)
    payload["dock"] = {
        "obsDim": DOCK_OBS_DIM,
        "h1": DOCK_H1,
        "scaleW1": dsw1,
        "scaleW2": dsw2,
        "w1": dw1,
        "b1": [round(float(x), 5) for x in model.fc1.bias.detach().cpu().numpy().reshape(-1)],
        "w2": dw2,
        "b2": [round(float(x), 5) for x in model.out.bias.detach().cpu().numpy().reshape(-1)],
    }
    text = json.dumps(payload, separators=(",", ":"))
    WEIGHTS_PATH.write_text(text, encoding="utf-8")
    print(f"[Export] Updated Head B in {WEIGHTS_PATH} ({len(text.encode('utf-8'))/1024.0:.2f} KB)")


if __name__ == "__main__":
    main()
