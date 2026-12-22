#!/usr/bin/env python3
"""
Multi-Worker Real NovaJS ECS + GPU PyTorch PPO Trainer for Brain 1 v2 (`54 -> 80 -> 48 -> 6`).

Trains directly inside the REAL NovaJS TypeScript ECS using REAL retail EV Nova ships,
weapons (blasters, beams, turrets, railguns, guided missiles, rockets, fighter bays),
SAT convex polygon hitboxes, FollowAI, human-style Kiter/Strafer, and a hot-loaded
12-slot Self-Play League.

Key upgrades over v1:
  - 100% real NovaJS ECS + retail EV Nova data (no C++ approximation)
  - Exact Left-Right Mirror Symmetry Augmentation (0.000 directional bias, 2x sample efficiency)
  - Larger asymmetric Critic (54 -> 128 -> 128 -> 1) for lower-variance GAE without bloating actor
  - Hindsight survival risk calibration for `disengage_signal` (act[5]) from real bout outcomes
  - Mixed Stage 2 (1v1) + Stage 3 (4-FFA) final phase so 1v1 sharpness never regresses
  - Live mechanistic interpretability probes (bullet dodge, corona/perimeter peel, 2nd threat,
    effective rank, dead neurons) logged every eval!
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
from typing import Dict, List, Optional, Tuple

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F

OBS_DIM = 54
H1 = 80
H2 = 48
ACT_DIM = 6

# Exact left-right ego mirror indices for obs[0..53] (+x right -> -x left, turn -> -turn)
MIRROR_OBS_IDX = [0, 16, 19, 21, 23, 28, 30, 34, 36, 39, 41, 44, 46, 49]

REPO_ROOT = Path(__file__).resolve().parents[2]
WORKER_SCRIPT = REPO_ROOT / "tools" / "rl_dogfight" / "runs" / "dogfight_worker.mjs"
WEIGHTS_OUT = REPO_ROOT / "nova" / "src" / "nova_plugin" / "conquest" / "dogfight_mlp_weights.json"
CKPT_DIR = REPO_ROOT / "tools" / "rl_dogfight" / "checkpoints" / "real_dogfight_v2"


class WorkerProc:
    def __init__(self, worker_path: Path, num_envs: int, stage: int, seed: int, flags: int = 0):
        self.num_envs = num_envs
        self.proc = subprocess.Popen(
            ["bun", str(worker_path), "--worker"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            cwd=str(REPO_ROOT),
        )
        assert self.proc.stdin is not None and self.proc.stdout is not None
        self._send(struct.pack("<BIIII", 1, num_envs, stage, seed, flags))
        raw = self._recv()
        self.obs = np.frombuffer(raw, dtype=np.float32).reshape(num_envs, OBS_DIM).copy()

    def _send(self, payload: bytes) -> None:
        assert self.proc.stdin is not None
        self.proc.stdin.write(struct.pack("<I", len(payload)) + payload)
        self.proc.stdin.flush()

    def _recv(self) -> bytes:
        assert self.proc.stdout is not None
        hdr = self._read_exact(4)
        n = struct.unpack("<I", hdr)[0]
        return self._read_exact(n)

    def _read_exact(self, n: int) -> bytes:
        assert self.proc.stdout is not None
        buf = bytearray()
        while len(buf) < n:
            chunk = self.proc.stdout.read(n - len(buf))
            if not chunk:
                raise RuntimeError(f"Worker EOF (rc={self.proc.poll()})")
            buf.extend(chunk)
        return bytes(buf)

    def send_step(self, actions: np.ndarray) -> None:
        self._send(b"\x03" + np.ascontiguousarray(actions, dtype=np.float32).tobytes())

    def recv_step(self) -> Tuple[np.ndarray, np.ndarray]:
        raw = self._recv()
        arr = np.frombuffer(raw, dtype=np.float32)
        n = self.num_envs
        obs = arr[: n * OBS_DIM].reshape(n, OBS_DIM).copy()
        meta = arr[n * OBS_DIM :].reshape(n, 5).copy()
        self.obs = obs
        return obs, meta

    def set_stage(self, stage: int, heur_p: float, kiter_p: float, league_p: float) -> None:
        self._send(struct.pack("<BIfff", 2, stage, heur_p, kiter_p, league_p))
        self._recv()

    def push_league_slot(self, slot: int, flat_weights: np.ndarray) -> None:
        self._send(struct.pack("<BI", 5, slot) + np.ascontiguousarray(flat_weights, dtype=np.float32).tobytes())
        self._recv()

    def reset_all(self, stage: int) -> np.ndarray:
        self._send(struct.pack("<BI", 6, stage))
        raw = self._recv()
        self.obs = np.frombuffer(raw, dtype=np.float32).reshape(self.num_envs, OBS_DIM).copy()
        return self.obs

    def close(self) -> None:
        try:
            self._send(b"\x04")
            self.proc.wait(timeout=3)
        except Exception:
            self.proc.kill()


class VecRealDogfightPool:
    def __init__(self, num_workers: int, envs_per_worker: int, stage: int, seed: int, flags: int = 0):
        self.workers = [
            WorkerProc(WORKER_SCRIPT, envs_per_worker, stage, seed + i * 100_003, flags)
            for i in range(num_workers)
        ]
        self.num_workers = num_workers
        self.envs_per_worker = envs_per_worker
        self.total_envs = num_workers * envs_per_worker

    def get_obs(self) -> np.ndarray:
        return np.concatenate([w.obs for w in self.workers], axis=0)

    def step(self, actions: np.ndarray) -> Tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
        e = self.envs_per_worker
        for i, w in enumerate(self.workers):
            w.send_step(actions[i * e : (i + 1) * e])
        obs_list, meta_list = [], []
        for w in self.workers:
            o, m = w.recv_step()
            obs_list.append(o)
            meta_list.append(m)
        obs = np.concatenate(obs_list, axis=0)
        meta = np.concatenate(meta_list, axis=0)
        return obs, meta[:, 0], meta[:, 1], meta[:, 2], meta[:, 3], meta[:, 4]

    def set_stage_all(self, stage: int, heur_p: float, kiter_p: float, league_p: float) -> None:
        for w in self.workers:
            w.set_stage(stage, heur_p, kiter_p, league_p)

    def set_mixed_stages(self, stage_specs: List[Tuple[int, float, float, float]]) -> None:
        for i, w in enumerate(self.workers):
            st, hp, kp, lp = stage_specs[i % len(stage_specs)]
            w.set_stage(st, hp, kp, lp)

    def push_league_slot(self, slot: int, flat_weights: np.ndarray) -> None:
        for w in self.workers:
            w.push_league_slot(slot, flat_weights)

    def reset_all(self, stage: int) -> np.ndarray:
        return np.concatenate([w.reset_all(stage) for w in self.workers], axis=0)

    def close(self) -> None:
        for w in self.workers:
            w.close()


def ortho_init(layer: nn.Linear, gain: float = math.sqrt(2.0)) -> nn.Linear:
    nn.init.orthogonal_(layer.weight, gain=gain)
    nn.init.zeros_(layer.bias)
    return layer


class DogfightActorCritic(nn.Module):
    """Actor matches dogfight_mlp.ts (`54 -> 80 -> 48 -> 6`) bit-for-bit."""

    def __init__(self) -> None:
        super().__init__()
        self.fc1 = ortho_init(nn.Linear(OBS_DIM, H1), gain=1.0)
        self.fc2 = ortho_init(nn.Linear(H1, H2), gain=1.0)
        self.fc3 = ortho_init(nn.Linear(H2, ACT_DIM), gain=0.05)
        # Sensible initial biases: neutral turn, moderate thrust, low brake, moderate fire, low disengage
        with torch.no_grad():
            self.fc3.bias.copy_(torch.tensor([0.0, 0.4, -1.5, 0.2, -0.3, -1.5]))

        self.turn_log_std = nn.Parameter(torch.tensor([-0.35]))

        # Asymmetric larger critic (training-only, never exported to production)
        self.v_net = nn.Sequential(
            ortho_init(nn.Linear(OBS_DIM, 128), gain=1.0),
            nn.Tanh(),
            ortho_init(nn.Linear(128, 128), gain=1.0),
            nn.Tanh(),
            ortho_init(nn.Linear(128, 1), gain=0.5),
        )

    def actor_forward(self, obs: torch.Tensor) -> Tuple[torch.Tensor, torch.Tensor, torch.Tensor]:
        h1 = torch.tanh(self.fc1(obs))
        h2 = torch.tanh(self.fc2(h1))
        logits = self.fc3(h2)
        return logits, h1, h2

    def value(self, obs: torch.Tensor) -> torch.Tensor:
        return self.v_net(obs).squeeze(-1)

    @torch.no_grad()
    def act_stochastic(self, obs: torch.Tensor) -> Tuple[torch.Tensor, torch.Tensor, torch.Tensor, torch.Tensor]:
        logits, _, _ = self.actor_forward(obs)
        val = self.value(obs)
        turn_mean = torch.tanh(logits[:, 0])
        turn_std = torch.exp(self.turn_log_std.clamp(-2.0, 0.2))
        dist_turn = torch.distributions.Normal(turn_mean, turn_std)
        a_turn = dist_turn.sample()  # unclamped for unbiased log_prob!
        lp_turn = dist_turn.log_prob(a_turn)

        bern_logits = logits[:, 1:]  # thrust, brake, fire_prim, fire_sec, disengage
        dist_bern = torch.distributions.Bernoulli(logits=bern_logits)
        a_bern = dist_bern.sample()
        lp_bern = dist_bern.log_prob(a_bern).sum(dim=-1)

        raw_act = torch.cat([a_turn.unsqueeze(-1), a_bern], dim=-1)
        env_act = torch.cat([a_turn.clamp(-1.0, 1.0).unsqueeze(-1), a_bern], dim=-1)
        return env_act, raw_act, lp_turn + lp_bern, val

    @torch.no_grad()
    def act_deterministic(self, obs: torch.Tensor) -> torch.Tensor:
        logits, _, _ = self.actor_forward(obs)
        turn = torch.tanh(logits[:, 0:1])
        probs = torch.sigmoid(logits[:, 1:])
        return torch.cat([turn, probs], dim=-1)

    def evaluate_actions(
        self, obs: torch.Tensor, raw_act: torch.Tensor
    ) -> Tuple[torch.Tensor, torch.Tensor, torch.Tensor, torch.Tensor]:
        logits, _, _ = self.actor_forward(obs)
        val = self.value(obs)
        turn_mean = torch.tanh(logits[:, 0])
        turn_std = torch.exp(self.turn_log_std.clamp(-2.0, 0.2))
        dist_turn = torch.distributions.Normal(turn_mean, turn_std)
        lp_turn = dist_turn.log_prob(raw_act[:, 0])
        ent_turn = dist_turn.entropy()

        dist_bern = torch.distributions.Bernoulli(logits=logits[:, 1:5])  # PPO controls flight + fire (1..4)
        lp_bern = dist_bern.log_prob(raw_act[:, 1:5]).sum(dim=-1)
        ent_bern = dist_bern.entropy().sum(dim=-1)
        # Note: disengage (index 5) is trained purely via hindsight survival calibration BCE!
        # Keep lp_total consistent with act_stochastic by also including index 5 in PPO with detached or tiny weight?
        # Better: exclude index 5 from PPO log_prob in BOTH act_stochastic and evaluate_actions!
        return lp_turn + lp_bern, ent_turn + ent_bern, val, logits[:, 5]

    @torch.no_grad()
    def act_stochastic_clean(self, obs: torch.Tensor) -> Tuple[torch.Tensor, torch.Tensor, torch.Tensor, torch.Tensor]:
        logits, _, _ = self.actor_forward(obs)
        val = self.value(obs)
        turn_mean = torch.tanh(logits[:, 0])
        turn_std = torch.exp(self.turn_log_std.clamp(-2.0, 0.2))
        dist_turn = torch.distributions.Normal(turn_mean, turn_std)
        a_turn = dist_turn.sample()
        lp_turn = dist_turn.log_prob(a_turn)

        dist_bern = torch.distributions.Bernoulli(logits=logits[:, 1:5])
        a_bern = dist_bern.sample()
        lp_bern = dist_bern.log_prob(a_bern).sum(dim=-1)

        dis_prob = torch.sigmoid(logits[:, 5:6])
        raw_act = torch.cat([a_turn.unsqueeze(-1), a_bern, dis_prob], dim=-1)
        env_act = torch.cat([a_turn.clamp(-1.0, 1.0).unsqueeze(-1), a_bern, dis_prob], dim=-1)
        return env_act, raw_act, lp_turn + lp_bern, val

    def flat_actor_weights(self) -> np.ndarray:
        parts = [
            self.fc1.weight.detach().cpu().numpy().astype(np.float32).ravel(),
            self.fc1.bias.detach().cpu().numpy().astype(np.float32).ravel(),
            self.fc2.weight.detach().cpu().numpy().astype(np.float32).ravel(),
            self.fc2.bias.detach().cpu().numpy().astype(np.float32).ravel(),
            self.fc3.weight.detach().cpu().numpy().astype(np.float32).ravel(),
            self.fc3.bias.detach().cpu().numpy().astype(np.float32).ravel(),
        ]
        return np.concatenate(parts)

    def export_json(self, path: Path, meta: Dict) -> int:
        def q8(arr: np.ndarray) -> Tuple[List[int], float]:
            mx = float(np.max(np.abs(arr)))
            scale = mx / 127.0 if mx > 1e-8 else 1e-8
            q = np.clip(np.round(arr / scale), -127, 127).astype(np.int32).tolist()
            return q, round(scale, 10)

        w1, s1 = q8(self.fc1.weight.detach().cpu().numpy().ravel())
        w2, s2 = q8(self.fc2.weight.detach().cpu().numpy().ravel())
        w3, s3 = q8(self.fc3.weight.detach().cpu().numpy().ravel())
        payload = {
            "version": 2,
            "trained": True,
            "obsDim": OBS_DIM,
            "hidden1": H1,
            "hidden2": H2,
            "actDim": ACT_DIM,
            "scaleW1": s1,
            "scaleW2": s2,
            "scaleW3": s3,
            "w1": w1,
            "b1": [round(float(x), 6) for x in self.fc1.bias.detach().cpu().numpy().ravel()],
            "w2": w2,
            "b2": [round(float(x), 6) for x in self.fc2.bias.detach().cpu().numpy().ravel()],
            "w3": w3,
            "b3": [round(float(x), 6) for x in self.fc3.bias.detach().cpu().numpy().ravel()],
            "meta": meta,
        }
        path.parent.mkdir(parents=True, exist_ok=True)
        txt = json.dumps(payload, separators=(",", ":"))
        path.write_text(txt)
        return len(txt)


def compute_hindsight_disengage_targets(
    obs_buf: np.ndarray, dones_buf: np.ndarray, wins_buf: np.ndarray
) -> Tuple[np.ndarray, np.ndarray]:
    """
    Computes exact combat survival hindsight labels + masks for `act[5]` (disengage_signal):
      - Within 90 ticks (4.5s) before an actual death (won == 0), target = 1.0
      - On steps where we are clearly outmatched & losing HP (selfHp < 0.35 and oppHp > selfHp + 0.15), target = 1.0
      - On steps in winning episodes with healthy HP (selfHp > 0.48), target = 0.0
      - On steps where we strongly outclass opponent (relRating > 0.25 and selfHp > 0.55), target = 0.0
    """
    T, N = dones_buf.shape
    targets = np.zeros((T, N), dtype=np.float32)
    masks = np.zeros((T, N), dtype=np.float32)

    for n in range(N):
        # Walk backwards to propagate death/win outcome within each episode
        steps_to_death = 999
        ep_won = -1.0
        for t in range(T - 1, -1, -1):
            if dones_buf[t, n] > 0.5:
                ep_won = wins_buf[t, n]
                steps_to_death = 0 if ep_won < 0.25 else 999
            elif steps_to_death < 999:
                steps_to_death += 1

            self_hp = 0.5 * (obs_buf[t, n, 3] + obs_buf[t, n, 4])
            opp_hp = 0.5 * (obs_buf[t, n, 25] + obs_buf[t, n, 26])
            rel_rat = obs_buf[t, n, 27]

            if steps_to_death <= 90 and self_hp < 0.65:
                targets[t, n] = 1.0
                masks[t, n] = 1.0
            elif self_hp < 0.32 and (opp_hp > self_hp + 0.12 or rel_rat < -0.25):
                targets[t, n] = 1.0
                masks[t, n] = 1.0
            elif ep_won > 0.75 and self_hp > 0.48:
                targets[t, n] = 0.0
                masks[t, n] = 1.0
            elif self_hp > 0.65 and rel_rat > -0.1:
                targets[t, n] = 0.0
                masks[t, n] = 0.6
    return targets, masks


@torch.no_grad()
def run_mech_probes(model: DogfightActorCritic, sample_obs: np.ndarray, device: torch.device) -> Dict[str, float]:
    """Live mechanistic interpretability + causal counterfactual probes on Brain 1 v2."""
    model.eval()
    obs_t = torch.from_numpy(sample_obs[:2048]).to(device)
    _, h1, h2 = model.actor_forward(obs_t)
    h1_np = h1.cpu().numpy()
    h2_np = h2.cpu().numpy()

    def eff_rank(mat: np.ndarray) -> float:
        m = mat - mat.mean(axis=0, keepdims=True)
        s = np.linalg.svd(m, compute_uv=False)
        p = (s * s) / (np.sum(s * s) + 1e-12)
        p = p[p > 1e-12]
        return float(np.exp(-np.sum(p * np.log(p))))

    dead_l1 = int(np.sum(h1_np.std(axis=0) < 0.02))
    dead_l2 = int(np.sum(h2_np.std(axis=0) < 0.02))
    sat_l1 = int(np.sum(np.mean(np.abs(h1_np) > 0.98, axis=0) > 0.90))
    sat_l2 = int(np.sum(np.mean(np.abs(h2_np) > 0.98, axis=0) > 0.90))

    # Build canonical probe batch (fast fighter vs equal opponent at 550u ahead)
    def base_vec() -> np.ndarray:
        v = np.zeros(OBS_DIM, dtype=np.float32)
        v[1] = 0.5; v[2] = 0.5; v[3] = 0.85; v[4] = 1.0; v[5] = 0.5; v[6] = 1.0; v[7] = 1.0
        v[8] = 0.6; v[9] = 0.7; v[10] = 0.8; v[11] = 1.0; v[14] = 0.6; v[15] = 0.75
        v[16] = 0.0; v[17] = 1.0; v[18] = 0.45; v[21] = 0.0; v[22] = 1.0; v[24] = -1.0
        v[25] = 0.85; v[26] = 1.0; v[27] = 0.0
        v[49] = 0.0; v[50] = -1.0; v[51] = 0.0; v[52] = 0.0; v[53] = 0.0
        return v

    def eval_v(v: np.ndarray) -> np.ndarray:
        return model.act_deterministic(torch.from_numpy(v[None, :]).to(device)).cpu().numpy()[0]

    # 1. Aim symmetry bias (target dead ahead)
    a_ahead = eval_v(base_vec())
    aim_bias = abs(float(a_ahead[0]))

    # 2. Bullet dodge causal delta (incoming urgent bullet slightly left vs slightly right)
    v_pl = base_vec()
    v_pl[34] = -0.08; v_pl[35] = 0.42; v_pl[36] = 0.15; v_pl[37] = -0.90; v_pl[38] = 0.92
    v_pr = base_vec()
    v_pr[34] = 0.08; v_pr[35] = 0.42; v_pr[36] = -0.15; v_pr[37] = -0.90; v_pr[38] = 0.92
    dodge_delta = abs(float(eval_v(v_pl)[0]) - float(eval_v(v_pr)[0]))

    # 3. Star corona peel-away (star slightly right-ahead at danger=0.95)
    v_star = base_vec()
    v_star[49] = 0.25; v_star[50] = 0.97; v_star[51] = 0.95; v_star[53] = 0.92
    a_star = eval_v(v_star)
    # Should peel LEFT (negative turn) away from star on right-ahead!
    corona_peel = -float(a_star[0])

    # 4. Outer perimeter peel-away (star behind-right -> perimeter ahead-left, perimDanger=0.95)
    v_per = base_vec()
    v_per[49] = 0.35; v_per[50] = -0.94; v_per[52] = 0.95; v_per[53] = 0.89
    a_per = eval_v(v_per)
    # Should turn RIGHT (positive turn) back toward the star!
    perim_peel = float(a_per[0])

    # 5. 2nd threat awareness (close aiming enemy on left vs right)
    v_t2l = base_vec()
    v_t2l[28] = -0.35; v_t2l[29] = 0.20; v_t2l[30] = 0.4; v_t2l[31] = -0.2; v_t2l[32] = 0.95; v_t2l[33] = 0.95
    v_t2r = base_vec()
    v_t2r[28] = 0.35; v_t2r[29] = 0.20; v_t2r[30] = -0.4; v_t2r[31] = -0.2; v_t2r[32] = 0.95; v_t2r[33] = 0.95
    thr2_delta = abs(float(eval_v(v_t2l)[0]) - float(eval_v(v_t2r)[0]))

    # 6. Disengage calibration (losing bad vs winning)
    v_lose = base_vec()
    v_lose[3] = 0.0; v_lose[4] = 0.20; v_lose[25] = 0.9; v_lose[26] = 1.0; v_lose[27] = -0.6
    v_win = base_vec()
    v_win[3] = 0.95; v_win[4] = 1.0; v_win[25] = 0.0; v_win[26] = 0.25; v_win[27] = 0.5
    dis_gap = float(eval_v(v_lose)[5]) - float(eval_v(v_win)[5])

    model.train()
    return {
        "eff_l1": eff_rank(h1_np),
        "eff_l2": eff_rank(h2_np),
        "dead": float(dead_l1 + dead_l2),
        "sat": float(sat_l1 + sat_l2),
        "aim_bias": aim_bias,
        "dodge_delta": dodge_delta,
        "corona_peel": corona_peel,
        "perim_peel": perim_peel,
        "thr2_delta": thr2_delta,
        "dis_gap": dis_gap,
    }


@torch.no_grad()
def evaluate_suite(
    model: DogfightActorCritic,
    device: torch.device,
    eval_workers: int = 4,
    envs_per_worker: int = 8,
    episodes_target: int = 48,
) -> Dict[str, float]:
    """Deterministic evaluation in REAL NovaJS ECS across 4 matchups."""
    model.eval()
    results: Dict[str, float] = {}
    matchups = [
        ("retail_heur", 1, 1 | 2, 1.0, 0.0, 0.0),   # forceRetail + forceHeuristic
        ("retail_kiter", 1, 1 | 4, 0.0, 1.0, 0.0),  # forceRetail + forceKiter
        ("retail_4ffa", 3, 1, 0.5, 0.5, 0.0),       # forceRetail 4-FFA (FollowAI + Kiter mix)
        ("synth_heur", 1, 2, 1.0, 0.0, 0.0),        # mixed/synth FollowAI
    ]
    for name, stage, flags, hp, kp, lp in matchups:
        pool = VecRealDogfightPool(eval_workers, envs_per_worker, stage, seed=900_000 + stage * 1000, flags=flags)
        pool.set_stage_all(stage, hp, kp, lp)
        obs = pool.reset_all(stage)
        wins = 0.0
        eps = 0
        dealt = 0.0
        taken = 0.0
        steps = 0
        max_steps = 520
        while eps < episodes_target and steps < max_steps:
            obs_t = torch.from_numpy(obs).to(device)
            act = model.act_deterministic(obs_t).cpu().numpy()
            obs, _, dones, ep_wins, dd, dt = pool.step(act)
            dealt += float(dd.sum())
            taken += float(dt.sum())
            done_idx = np.where(dones > 0.5)[0]
            if len(done_idx) > 0:
                eps += len(done_idx)
                wins += float(ep_wins[done_idx].sum())
            steps += 1
        pool.close()
        results[name] = wins / max(1, eps)
        results[f"{name}_ratio"] = dealt / max(1e-3, taken)
    model.train()
    return results


def bc_warmstart_symmetric(model: DogfightActorCritic, device: torch.device, samples: int = 80_000, epochs: int = 12) -> None:
    """
    100% Left-Right Symmetric, Causal-Confusion-Free Behavioral Cloning warm-start!
    Seeds rich, full-rank L1/L2 representations across ALL 54 features BEFORE real-ECS PPO:
      - Exact lead-aiming for forward guns & beams
      - Turret/broadside orbiting when `!hasForwardGun && hasTurret`
      - Perpendicular dodging of urgent incoming bullets/missiles (`obs[34..38]`)
      - Distinct star-corona outward peel (`obs[49..51]`) & perimeter inward peel (`obs[49..50,52]`)
      - 2nd FFA threat crossfire evasion (`obs[28..33]`)
      - Calibrated disengage risk (`act[5]`)
      - Decorrelated `primReady`/`secReady` (independent Uniform(0,1)) so ZERO causal confusion!
    Every single sample is mirrored (x -> -x, turn -> -turn), guaranteeing 0.000 directional bias!
    """
    rng = np.random.default_rng(12345)
    half = samples // 2
    obs = np.zeros((half, OBS_DIM), dtype=np.float32)
    act = np.zeros((half, ACT_DIM), dtype=np.float32)

    # Self kinematics & status (decorrelated primReady/secReady!)
    obs[:, 0] = rng.uniform(-0.8, 0.8, half)
    obs[:, 1] = rng.uniform(-0.5, 1.0, half)
    obs[:, 2] = np.clip(np.hypot(obs[:, 0], obs[:, 1]), 0, 1)
    obs[:, 3] = rng.uniform(0, 1, half)
    obs[:, 4] = rng.uniform(0.1, 1.0, half)
    obs[:, 5] = rng.uniform(0, 1, half)
    obs[:, 6] = rng.choice([0.0, 1.0], half)
    obs[:, 7] = rng.choice([0.0, 1.0], half)

    # Ship & weapon capabilities
    obs[:, 8] = rng.uniform(0.15, 1.35, half)
    obs[:, 9] = rng.uniform(0.15, 1.2, half)
    obs[:, 10] = rng.uniform(0.25, 1.1, half)
    has_fwd = (rng.random(half) < 0.78).astype(np.float32)
    has_tur = (rng.random(half) < 0.45).astype(np.float32)
    has_tur = np.where(has_fwd < 0.5, 1.0, has_tur)
    has_beam = (rng.random(half) < 0.25).astype(np.float32)
    prim_range = rng.uniform(0.32, 1.15, half)
    obs[:, 11] = has_fwd; obs[:, 12] = has_tur; obs[:, 13] = has_beam
    obs[:, 14] = prim_range; obs[:, 15] = rng.uniform(0.45, 1.1, half)

    # Primary opponent + exact lead bearing
    ang = rng.uniform(-math.pi, math.pi, half)
    dist_n = rng.uniform(0.08, 1.35, half)
    obs[:, 16] = np.sin(ang); obs[:, 17] = np.cos(ang); obs[:, 18] = dist_n
    obs[:, 19] = rng.uniform(-0.8, 0.8, half); obs[:, 20] = rng.uniform(-0.8, 0.8, half)
    lead_ang = ang + rng.normal(0, 0.18, half)
    obs[:, 21] = np.sin(lead_ang); obs[:, 22] = np.cos(lead_ang)
    rel_h = rng.uniform(-math.pi, math.pi, half)
    obs[:, 23] = np.sin(rel_h); obs[:, 24] = np.cos(rel_h)
    obs[:, 25] = rng.uniform(0, 1, half); obs[:, 26] = rng.uniform(0.05, 1, half)
    obs[:, 27] = rng.uniform(-1, 1, half)

    # 2nd FFA threat (present in 45% of samples)
    has_t2 = rng.random(half) < 0.45
    t2_ang = rng.uniform(-math.pi, math.pi, half)
    t2_d = rng.uniform(0.15, 1.0, half)
    obs[has_t2, 28] = (np.sin(t2_ang) * t2_d)[has_t2]
    obs[has_t2, 29] = (np.cos(t2_ang) * t2_d)[has_t2]
    obs[has_t2, 30] = rng.uniform(-0.7, 0.7, has_t2.sum())
    obs[has_t2, 31] = rng.uniform(-0.7, 0.7, has_t2.sum())
    obs[has_t2, 32] = rng.uniform(-1, 1, has_t2.sum())
    obs[has_t2, 33] = rng.uniform(0.1, 1, has_t2.sum())

    # Top 3 incoming projectiles (urgent bullet in slot 0 in 40% of samples)
    has_p0 = rng.random(half) < 0.45
    obs[has_p0, 34] = rng.uniform(-0.45, 0.45, has_p0.sum())
    obs[has_p0, 35] = rng.uniform(0.05, 0.85, has_p0.sum())
    obs[has_p0, 36] = rng.uniform(-0.5, 0.5, has_p0.sum())
    obs[has_p0, 37] = rng.uniform(-1.0, -0.35, has_p0.sum())
    obs[has_p0, 38] = rng.uniform(0.2, 1.0, has_p0.sum())

    # Hazards: 22% near star corona, 22% near outer perimeter, 56% open space
    s_ang = rng.uniform(-math.pi, math.pi, half)
    obs[:, 49] = np.sin(s_ang); obs[:, 50] = np.cos(s_ang)
    haz_r = rng.random(half)
    star_d = np.where(haz_r < 0.22, rng.uniform(0.45, 1.0, half), 0.0).astype(np.float32)
    perim_d = np.where((haz_r >= 0.22) & (haz_r < 0.44), rng.uniform(0.45, 1.0, half), 0.0).astype(np.float32)
    obs[:, 51] = star_d; obs[:, 52] = perim_d
    obs[:, 53] = np.clip(obs[:, 50] * star_d - obs[:, 50] * perim_d, -1.0, 1.0)

    # Expert target actions (100% left-right symmetric!)
    desired_err = np.arctan2(obs[:, 21], obs[:, 22])

    # Turret-only ships keep standoff tangent orbit symmetrically (away from opp side)
    turret_only = (has_fwd < 0.5) & (dist_n < prim_range * 0.72)
    side_sign = np.where(obs[:, 16] >= 0, -1.0, 1.0)
    desired_err = np.where(turret_only, np.arctan2(obs[:, 16], obs[:, 17]) + side_sign * (math.pi * 0.45), desired_err)

    # 2nd threat close & aiming at me -> angle slightly away from crossfire!
    t2_danger = has_t2 & (obs[:, 32] > 0.65) & (np.hypot(obs[:, 28], obs[:, 29]) < 0.45)
    t2_away = np.arctan2(-obs[:, 28], -obs[:, 29])
    desired_err = np.where(t2_danger, 0.55 * desired_err + 0.45 * t2_away, desired_err)

    # Urgent incoming projectile -> dodge perpendicular AWAY from bullet side!
    p_urg = has_p0 & (obs[:, 38] > 0.62) & (np.abs(obs[:, 34]) < 0.22)
    dodge_side = np.where(obs[:, 34] >= 0, -1.0, 1.0) # bullet on right -> turn LEFT (-1)!
    dodge_ang = dodge_side * 1.15
    desired_err = np.where(p_urg, dodge_ang, desired_err)

    # Star corona & perimeter overrides (highest priority!)
    star_escape = star_d > 0.52
    desired_err = np.where(star_escape, np.arctan2(-obs[:, 49], -obs[:, 50]), desired_err)
    perim_escape = perim_d > 0.52
    desired_err = np.where(perim_escape, np.arctan2(obs[:, 49], obs[:, 50]), desired_err)

    # Wrap to [-pi, pi]
    desired_err = (desired_err + math.pi) % (2 * math.pi) - math.pi

    act[:, 0] = np.clip(desired_err / 0.28, -1.0, 1.0)
    too_close = (dist_n < 0.16) & (obs[:, 1] > 0.4) & (~star_escape) & (~perim_escape)
    act[:, 1] = np.where((np.abs(desired_err) < 1.05) & (~too_close), 1.0, 0.0)
    act[:, 2] = np.where(too_close, 1.0, 0.0)
    lead_abs = np.abs(np.arctan2(obs[:, 21], obs[:, 22]))
    in_prim = dist_n <= (prim_range * 1.02)
    act[:, 3] = np.where(in_prim & ((has_fwd < 0.5) | (lead_abs < 0.28)), 1.0, 0.0)
    act[:, 4] = np.where((dist_n <= 0.95) & (np.abs(ang) < 0.95) & (obs[:, 5] > 0.05), 1.0, 0.0)
    self_hp = 0.5 * (obs[:, 3] + obs[:, 4])
    opp_hp = 0.5 * (obs[:, 25] + obs[:, 26])
    dis = ((self_hp < 0.34) & (opp_hp > self_hp + 0.12)) | ((obs[:, 27] < -0.35) & (self_hp < 0.60))
    act[:, 5] = dis.astype(np.float32)

    # Exact mirror copy -> 0.000 bias!
    m_obs = obs.copy()
    m_obs[:, MIRROR_OBS_IDX] = -m_obs[:, MIRROR_OBS_IDX]
    m_act = act.copy()
    m_act[:, 0] = -m_act[:, 0]
    X = torch.from_numpy(np.concatenate([obs, m_obs], axis=0)).to(device)
    Y = torch.from_numpy(np.concatenate([act, m_act], axis=0)).to(device)

    opt = torch.optim.Adam(model.parameters(), lr=2.5e-3)
    bs = 1024
    for ep in range(epochs):
        perm = torch.randperm(X.shape[0], device=device)
        for s in range(0, X.shape[0], bs):
            idx = perm[s : s + bs]
            logits, _, _ = model.actor_forward(X[idx])
            loss_t = F.mse_loss(torch.tanh(logits[:, 0]), Y[idx, 0])
            loss_b = F.binary_cross_entropy_with_logits(logits[:, 1:], Y[idx, 1:])
            loss = 2.0 * loss_t + loss_b
            opt.zero_grad(); loss.backward(); opt.step()
    with torch.no_grad():
        model.turn_log_std.fill_(-0.75)
    print(f"[BC Warm-Start] Finished {epochs} epochs on {X.shape[0]:,} symmetric samples (turn_std=0.47)", flush=True)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--workers", type=int, default=12)
    ap.add_argument("--envs-per-worker", type=int, default=8)
    ap.add_argument("--rollout-steps", type=int, default=128)
    ap.add_argument("--total-steps", type=int, default=16_000_000)
    ap.add_argument("--lr", type=float, default=3e-4)
    ap.add_argument("--gamma", type=float, default=0.992)
    ap.add_argument("--gae-lambda", type=float, default=0.95)
    ap.add_argument("--clip", type=float, default=0.2)
    ap.add_argument("--epochs", type=int, default=4)
    ap.add_argument("--minibatches", type=int, default=8)
    ap.add_argument("--eval-every", type=int, default=25)
    ap.add_argument("--league-every", type=int, default=20)
    ap.add_argument("--seed", type=int, default=2026)
    ap.add_argument("--resume", type=str, default="")
    ap.add_argument("--polish-mode", action="store_true", help="Resume from best.pt with balanced 50/50 1v1+4FFA + exact symmetry regularizer")
    ap.add_argument("--out-weights", type=str, default=str(WEIGHTS_OUT))
    args = ap.parse_args()

    if not WORKER_SCRIPT.exists():
        print(f"Missing {WORKER_SCRIPT} — run `bun tools/rl_dogfight/build_workers.mjs` first!", file=sys.stderr)
        sys.exit(1)

    torch.manual_seed(args.seed)
    np.random.seed(args.seed)
    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    CKPT_DIR.mkdir(parents=True, exist_ok=True)

    N = args.workers * args.envs_per_worker
    T = args.rollout_steps
    batch_size = N * T
    total_updates = max(1, args.total_steps // batch_size)

    print(
        f"[RealECS Dogfight PPO v2] device={device} workers={args.workers}x{args.envs_per_worker}={N} envs "
        f"T={T} batch={batch_size} total_steps={args.total_steps:,} ({total_updates} updates)",
        flush=True,
    )

    model = DogfightActorCritic().to(device)
    if not (args.resume and os.path.exists(args.resume)):
        bc_warmstart_symmetric(model, device)
        ev0 = evaluate_suite(model, device, eval_workers=4, envs_per_worker=8, episodes_target=48)
        pr0 = run_mech_probes(model, np.zeros((256, OBS_DIM), dtype=np.float32), device)
        print(
            f"  [EVAL upd    0 (BC)] RetailHeur={ev0['retail_heur']:5.1%} (dmgR={ev0['retail_heur_ratio']:.2f}) | "
            f"RetailKiter={ev0['retail_kiter']:5.1%} (dmgR={ev0['retail_kiter_ratio']:.2f}) | "
            f"Retail4FFA={ev0['retail_4ffa']:5.1%} | SynthHeur={ev0['synth_heur']:5.1%}",
            flush=True,
        )
        print(
            f"  [MECH upd    0 (BC)] bias={pr0['aim_bias']:.3f} dodgeΔ={pr0['dodge_delta']:.3f} "
            f"coronaPeel={pr0['corona_peel']:+.3f} perimPeel={pr0['perim_peel']:+.3f} "
            f"thr2Δ={pr0['thr2_delta']:.3f} disGap={pr0['dis_gap']:+.3f}",
            flush=True,
        )
    optimizer = torch.optim.Adam(model.parameters(), lr=args.lr, eps=1e-5)

    start_update = 1
    best_score = -1.0
    if args.resume and os.path.exists(args.resume):
        ckpt = torch.load(args.resume, map_location=device, weights_only=False)
        model.load_state_dict(ckpt["model"])
        if "optimizer" in ckpt and not args.polish_mode:
            optimizer.load_state_dict(ckpt["optimizer"])
        start_update = 1 if args.polish_mode else (ckpt.get("update", 0) + 1)
        best_score = ckpt.get("best_score", -1.0)
        if args.polish_mode:
            with torch.no_grad():
                model.turn_log_std.fill_(-1.15)  # std = 0.32 fresh exploration
        print(f"[Resume] Loaded {args.resume} @ upd={start_update-1} best_score={best_score:.3f} polish={args.polish_mode}", flush=True)

    pool = VecRealDogfightPool(args.workers, args.envs_per_worker, stage=1, seed=args.seed, flags=0)
    obs = pool.get_obs()

    obs_buf = np.zeros((T, N, OBS_DIM), dtype=np.float32)
    act_buf = np.zeros((T, N, ACT_DIM), dtype=np.float32)
    lp_buf = np.zeros((T, N), dtype=np.float32)
    rew_buf = np.zeros((T, N), dtype=np.float32)
    done_buf = np.zeros((T, N), dtype=np.float32)
    win_buf = np.zeros((T, N), dtype=np.float32)
    val_buf = np.zeros((T, N), dtype=np.float32)

    mirror_idx_t = torch.tensor(MIRROR_OBS_IDX, dtype=torch.long, device=device)

    league_next_slot = 0
    current_phase = 0
    t_start = time.perf_counter()
    env_steps = (start_update - 1) * batch_size

    try:
        for upd in range(start_update, total_updates + 1):
            frac = upd / total_updates

            # Curriculum (or balanced 50/50 1v1+4FFA polish mode with League+FollowAI+Kiter!)
            if args.polish_mode:
                if current_phase != 9:
                    current_phase = 9
                    pool.push_league_slot(league_next_slot % 12, model.flat_actor_weights())
                    league_next_slot += 1
                    specs = []
                    for wi in range(args.workers):
                        if wi % 2 == 0:
                            specs.append((2, 0.42, 0.28, 0.30))  # 1v1 Retail+Synth
                        else:
                            specs.append((3, 0.42, 0.28, 0.30))  # 4-FFA Retail+Synth
                    pool.set_mixed_stages(specs)
                    print(f"[Curriculum] POLISH MODE @ upd {upd}: 50% 1v1 + 50% 4-FFA (42% FollowAI, 28% Kiter, 30% League) + sym_loss", flush=True)
            elif frac < 0.25 and current_phase != 1:
                current_phase = 1
                pool.set_stage_all(1, 0.60, 0.40, 0.00)
                print(f"[Curriculum] Phase 1 @ upd {upd}: Retail+Synth 1v1 (60% FollowAI, 40% Kiter)", flush=True)
            elif 0.25 <= frac < 0.65 and current_phase != 2:
                current_phase = 2
                # Seed league slot 0 immediately before switching
                pool.push_league_slot(league_next_slot % 12, model.flat_actor_weights())
                league_next_slot += 1
                pool.set_stage_all(2, 0.30, 0.25, 0.45)
                print(f"[Curriculum] Phase 2 @ upd {upd}: Retail 1v1 Asymmetric + League (30% Heur, 25% Kiter, 45% League)", flush=True)
            elif frac >= 0.65 and current_phase != 3:
                current_phase = 3
                # Mix 65% Stage-3 4-FFA workers + 35% Stage-2 1v1 workers so 1v1 stays razor-sharp!
                specs = []
                for wi in range(args.workers):
                    if wi < int(round(args.workers * 0.65)):
                        specs.append((3, 0.25, 0.30, 0.45))
                    else:
                        specs.append((2, 0.25, 0.30, 0.45))
                pool.set_mixed_stages(specs)
                print(f"[Curriculum] Phase 3 @ upd {upd}: 65% Retail 4-FFA + 35% 1v1 vs League+Kiter+FollowAI", flush=True)

            # Linear LR anneal + well-calibrated entropy anneal (never drowns PG!)
            lr_now = args.lr * max(0.10, 1.0 - 0.90 * frac)
            for pg in optimizer.param_groups:
                pg["lr"] = lr_now
            ent_coef = 0.0032 * (1.0 - frac) + 0.0004 * frac

            # Rollout collection
            t_roll = time.perf_counter()
            ep_wins_sum = 0.0
            ep_cnt = 0
            dealt_sum = 0.0
            taken_sum = 0.0
            for t in range(T):
                obs_buf[t] = obs
                obs_t = torch.from_numpy(obs).to(device)
                env_act, raw_act, lp, val = model.act_stochastic_clean(obs_t)
                act_buf[t] = raw_act.cpu().numpy()
                lp_buf[t] = lp.cpu().numpy()
                val_buf[t] = val.cpu().numpy()

                obs, rew, done, won, dd, dt = pool.step(env_act.cpu().numpy())
                rew_buf[t] = rew
                done_buf[t] = done
                win_buf[t] = won
                dealt_sum += float(dd.sum())
                taken_sum += float(dt.sum())
                d_idx = np.where(done > 0.5)[0]
                if len(d_idx) > 0:
                    ep_cnt += len(d_idx)
                    ep_wins_sum += float(won[d_idx].sum())
            roll_sec = time.perf_counter() - t_roll
            env_steps += batch_size

            # GAE
            with torch.no_grad():
                next_val = model.value(torch.from_numpy(obs).to(device)).cpu().numpy()
            adv_buf = np.zeros((T, N), dtype=np.float32)
            last_gae = np.zeros(N, dtype=np.float32)
            for t in range(T - 1, -1, -1):
                non_term = 1.0 - done_buf[t]
                nv = next_val if t == T - 1 else val_buf[t + 1]
                delta = rew_buf[t] + args.gamma * nv * non_term - val_buf[t]
                last_gae = delta + args.gamma * args.gae_lambda * non_term * last_gae
                adv_buf[t] = last_gae
            ret_buf = adv_buf + val_buf

            # Hindsight disengage targets
            dis_tgt, dis_mask = compute_hindsight_disengage_targets(obs_buf, done_buf, win_buf)

            # Flatten & move to GPU
            b_obs = torch.from_numpy(obs_buf.reshape(-1, OBS_DIM)).to(device)
            b_act = torch.from_numpy(act_buf.reshape(-1, ACT_DIM)).to(device)
            b_lp = torch.from_numpy(lp_buf.reshape(-1)).to(device)
            b_adv = torch.from_numpy(adv_buf.reshape(-1)).to(device)
            b_ret = torch.from_numpy(ret_buf.reshape(-1)).to(device)
            b_dtgt = torch.from_numpy(dis_tgt.reshape(-1)).to(device)
            b_dmsk = torch.from_numpy(dis_mask.reshape(-1)).to(device)

            # EXACT Left-Right Mirror Symmetry Augmentation (2x effective batch, 0.000 directional bias!)
            m_obs = b_obs.clone()
            m_obs[:, mirror_idx_t] = -m_obs[:, mirror_idx_t]
            m_act = b_act.clone()
            m_act[:, 0] = -m_act[:, 0]

            all_obs = torch.cat([b_obs, m_obs], dim=0)
            all_act = torch.cat([b_act, m_act], dim=0)
            # Recompute mirrored old_lp once under current policy? Even cleaner: exact mirror is invariant
            # only once symmetric, so evaluate mirrored old_lp under the pre-update policy!
            with torch.no_grad():
                m_lp, _, _, _ = model.evaluate_actions(m_obs, m_act)
            all_lp = torch.cat([b_lp, m_lp], dim=0)
            all_adv = torch.cat([b_adv, b_adv], dim=0)
            all_adv = (all_adv - all_adv.mean()) / (all_adv.std() + 1e-8)
            all_ret = torch.cat([b_ret, b_ret], dim=0)
            all_dtgt = torch.cat([b_dtgt, b_dtgt], dim=0)
            all_dmsk = torch.cat([b_dmsk, b_dmsk], dim=0)

            total_samples = all_obs.shape[0]
            mb_size = total_samples // args.minibatches
            pg_losses, vf_losses, ent_vals, kl_vals, dis_losses = [], [], [], [], []

            for _ in range(args.epochs):
                perm = torch.randperm(total_samples, device=device)
                for start in range(0, total_samples, mb_size):
                    idx = perm[start : start + mb_size]
                    new_lp, ent, new_val, dis_logit = model.evaluate_actions(all_obs[idx], all_act[idx])
                    log_ratio = new_lp - all_lp[idx]
                    ratio = torch.exp(log_ratio)
                    with torch.no_grad():
                        kl = ((ratio - 1.0) - log_ratio).mean().item()
                    kl_vals.append(kl)

                    adv_i = all_adv[idx]
                    pg1 = -adv_i * ratio
                    pg2 = -adv_i * torch.clamp(ratio, 1.0 - args.clip, 1.0 + args.clip)
                    pg_loss = torch.max(pg1, pg2).mean()

                    vf_loss = 0.5 * F.mse_loss(new_val, all_ret[idx])
                    ent_loss = ent.mean()

                    # Hindsight disengage calibration loss
                    d_w = all_dmsk[idx]
                    d_bce = F.binary_cross_entropy_with_logits(dis_logit, all_dtgt[idx], reduction="none")
                    dis_loss = (d_bce * d_w).sum() / (d_w.sum() + 1.0)

                    # Exact Left-Right Antisymmetry / Invariance Regularizer (prevents right-circle cheese & keeps bias=0!)
                    logits_orig, _, _ = model.actor_forward(all_obs[idx])
                    obs_mir = all_obs[idx].clone()
                    obs_mir[:, mirror_idx_t] = -obs_mir[:, mirror_idx_t]
                    logits_mir, _, _ = model.actor_forward(obs_mir)
                    sym_loss = (
                        F.mse_loss(torch.tanh(logits_mir[:, 0]), -torch.tanh(logits_orig[:, 0]))
                        + F.mse_loss(torch.sigmoid(logits_mir[:, 1:]), torch.sigmoid(logits_orig[:, 1:]))
                    )

                    loss = pg_loss + 0.5 * vf_loss - ent_coef * ent_loss + 0.30 * dis_loss + 0.08 * sym_loss
                    optimizer.zero_grad()
                    loss.backward()
                    nn.utils.clip_grad_norm_(model.parameters(), 0.5)
                    optimizer.step()
                    # Prevent exploration std from collapsing below 0.22 during active training
                    with torch.no_grad():
                        model.turn_log_std.clamp_(-1.50, 0.10)

                    pg_losses.append(pg_loss.item())
                    vf_losses.append(vf_loss.item())
                    ent_vals.append(ent_loss.item())
                    dis_losses.append(dis_loss.item())

            if upd % args.league_every == 0 and current_phase >= 2:
                slot = league_next_slot % 12
                pool.push_league_slot(slot, model.flat_actor_weights())
                league_next_slot += 1

            sps = batch_size / max(1e-6, roll_sec)
            if upd % 5 == 0 or upd == 1:
                wr = ep_wins_sum / max(1, ep_cnt)
                d_ratio = dealt_sum / max(1e-3, taken_sum)
                t_std = float(torch.exp(model.turn_log_std.clamp(-2.0, 0.2)).item())
                print(
                    f"upd {upd:4d}/{total_updates} | steps={env_steps/1e6:5.2f}M | sps={sps:5.0f} | "
                    f"ph={current_phase} wr={wr:5.1%} eps={ep_cnt:3d} dmgR={d_ratio:4.2f} | "
                    f"rew={rew_buf.mean():+.4f} ent={np.mean(ent_vals):.2f} kl={np.mean(kl_vals):.4f} "
                    f"std={t_std:.2f} disL={np.mean(dis_losses):.3f}",
                    flush=True,
                )

            if upd % args.eval_every == 0 or upd == total_updates:
                ev = evaluate_suite(model, device, eval_workers=4, envs_per_worker=8, episodes_target=48)
                pr = run_mech_probes(model, obs_buf.reshape(-1, OBS_DIM), device)
                score = (
                    0.32 * ev["retail_heur"]
                    + 0.30 * ev["retail_kiter"]
                    + 0.28 * min(1.0, ev["retail_4ffa"] * 2.0)
                    + 0.10 * ev["synth_heur"]
                )
                print(
                    f"  [EVAL upd {upd:4d}] RetailHeur={ev['retail_heur']:5.1%} (dmgR={ev['retail_heur_ratio']:.2f}) | "
                    f"RetailKiter={ev['retail_kiter']:5.1%} (dmgR={ev['retail_kiter_ratio']:.2f}) | "
                    f"Retail4FFA={ev['retail_4ffa']:5.1%} | SynthHeur={ev['synth_heur']:5.1%} | SCORE={score:.3f}",
                    flush=True,
                )
                print(
                    f"  [MECH upd {upd:4d}] effRank=({pr['eff_l1']:.1f}/80, {pr['eff_l2']:.1f}/48) "
                    f"dead={int(pr['dead'])} sat={int(pr['sat'])} | bias={pr['aim_bias']:.3f} "
                    f"dodgeΔ={pr['dodge_delta']:.3f} coronaPeel={pr['corona_peel']:+.3f} "
                    f"perimPeel={pr['perim_peel']:+.3f} thr2Δ={pr['thr2_delta']:.3f} disGap={pr['dis_gap']:+.3f}",
                    flush=True,
                )

                meta = {
                    "steps": int(env_steps),
                    "retailWinRateVsFollowAi": round(ev["retail_heur"], 4),
                    "retailWinRateVsKiter": round(ev["retail_kiter"], 4),
                    "ffaWinRate": round(ev["retail_4ffa"], 4),
                    "winRateVsFollowAi": round(ev["synth_heur"], 4),
                    "score": round(score, 4),
                    "probes": {k: round(v, 4) for k, v in pr.items()},
                }
                torch.save(
                    {"model": model.state_dict(), "optimizer": optimizer.state_dict(), "update": upd, "best_score": max(best_score, score), "meta": meta},
                    CKPT_DIR / "latest.pt",
                )
                if score > best_score:
                    best_score = score
                    torch.save(
                        {"model": model.state_dict(), "optimizer": optimizer.state_dict(), "update": upd, "best_score": best_score, "meta": meta},
                        CKPT_DIR / "best.pt",
                    )
                    nbytes = model.export_json(Path(args.out_weights), meta)
                    print(f"  *** NEW BEST SCORE {best_score:.3f}! Exported {args.out_weights} ({nbytes/1024:.1f} KB) ***", flush=True)

    finally:
        pool.close()
        elapsed = time.perf_counter() - t_start
        print(f"[Done] Elapsed {elapsed/60:.1f} min | Best score={best_score:.3f}", flush=True)


if __name__ == "__main__":
    main()
