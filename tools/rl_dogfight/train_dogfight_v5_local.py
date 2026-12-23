#!/usr/bin/env python3
"""
Multi-Worker Real NovaJS ECS + Apple M1 Pro MPS Recurrent PPO Trainer for Brain 1 v5:
DeepSets Permutation-Invariant Multi-Entity Pooling + Active-Memory GRU + Auxiliary Future-Target Head
(`arch: 'deepsets_gru_v5'`, ~20.4k params, ~27.8 KB base64 int8 JSON, zero-GC per-ship hidden state).

Flat observation packet (169 floats):
  core[0..40]       41 floats: exact [0..27, 49..59, 66..67] subset of v3/v4 68-dim obs
  projCount[41]      1 float: integer count 0..12
  projs[42..125]    84 floats: 12 x 7 [px/600, py/600, pvx/900, pvy/900, missSign, ttiNorm, isGuided]
  thrCount[126]      1 float: integer count 0..6
  thrs[127..168]    42 floats:  6 x 7 [tx/1200, ty/1200, tvx/450, tvy/450, aimingAtMe, hpRatio, relRating]

Key v5 innovations over v4-GRU:
  1. Permutation-invariant DeepSets over ALL 12 nearby hostile projectiles (shared 7->20->12 MLP,
     maxPool + sumPool/3) and ALL 6 flanking hostile ships (shared 7->16->12 MLP, maxPool + sumPool/2).
     Zero fixed-slot overfitting! Handles massive missile salvos & 4-FFA dogpiles naturally.
  2. Active-memory 16-unit GRU trained with an **auxiliary 0.5s-ahead (10 ticks) target prediction head**
     (`Linear(16 -> 4) -> [leadX_f, leadY_f, oppAiming_f, oppHpDelta_f]`, strictly done-masked!)
     so the recurrent state MUST encode enemy maneuver momentum, feints, and firing cadence (`memΔ` ↑).
  3. Trains directly against FULL-STRENGTH recurrent frozen `v4-GRU` (Slot 0) + frozen `v3` (Slot 1)
     + `#33 FollowAI` + `Kiter` / `BoomZoomSniper` / `OrbitBroadsider` + rolling `v5` self-play league!
  4. Exact DeepSets mirror equivariance (`sym_coef = 0.45`) on core, projectiles, and threats simultaneously.
"""

import argparse
import base64
import json
import math
import os
import struct
import subprocess
import time
from pathlib import Path
from typing import Dict, List, Tuple

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F

V5_CORE_DIM = 41
V5_MAX_PROJS = 12
V5_PROJ_DIM = 7
V5_PROJ_H = 20
V5_PROJ_OUT = 12
V5_MAX_THREATS = 6
V5_THR_DIM = 7
V5_THR_H = 16
V5_THR_OUT = 12
V5_TRUNK_IN = V5_CORE_DIM + 2 * V5_PROJ_OUT + 2 * V5_THR_OUT  # 89
V5_PROJ_COUNT_OFF = V5_CORE_DIM  # 41
V5_PROJ_DATA_OFF = 42
V5_THR_COUNT_OFF = 126
V5_THR_DATA_OFF = 127
OBS_DIM = 169

RES_H = 64
GRU_H = 16
ACT_DIM = 6
SEQ_LEN = 16  # 0.8s truncated BPTT windows (must divide rollout_steps!)
AUX_HORIZON = 10  # 0.5s ahead prediction target at 20 Hz

MIRROR_CORE_IDX = [0, 16, 19, 21, 23, 28, 33, 35]
MIRROR_PROJ_IDX = [0, 2, 4]
MIRROR_THR_IDX = [0, 2]

REPO_ROOT = Path(__file__).resolve().parents[2]
WORKER_SCRIPT = REPO_ROOT / "tools" / "rl_dogfight" / "runs" / "dogfight_v5_worker.mjs"
DEFAULT_OUT = REPO_ROOT / "tools" / "rl_dogfight" / "runs" / "v5_deepsets_gru_weights.json"
CKPT_DIR = REPO_ROOT / "tools" / "rl_dogfight" / "checkpoints" / "real_dogfight_v5_deepsets_gru"


def rms_norm_silu(x: torch.Tensor) -> torch.Tensor:
    inv_rms = torch.rsqrt(x.pow(2).mean(dim=-1, keepdim=True) + 1e-5)
    return F.silu(x * inv_rms)


def mirror_v5_obs(obs: torch.Tensor, mc: torch.Tensor, mp: torch.Tensor, mt: torch.Tensor) -> torch.Tensor:
    m = obs.clone()
    m[..., mc] = -m[..., mc]
    p = m[..., V5_PROJ_DATA_OFF : V5_PROJ_DATA_OFF + V5_MAX_PROJS * V5_PROJ_DIM].view(*m.shape[:-1], V5_MAX_PROJS, V5_PROJ_DIM)
    p[..., mp] = -p[..., mp]
    t = m[..., V5_THR_DATA_OFF : V5_THR_DATA_OFF + V5_MAX_THREATS * V5_THR_DIM].view(*m.shape[:-1], V5_MAX_THREATS, V5_THR_DIM)
    t[..., mt] = -t[..., mt]
    return m


class WorkerProc:
    def __init__(self, worker_path: Path, num_envs: int, stage: int, seed: int, flags: int = 1):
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


class VecRealDogfightV5Pool:
    def __init__(self, num_workers: int, envs_per_worker: int, stage: int, seed: int, flags: int = 1):
        self.workers = [
            WorkerProc(WORKER_SCRIPT, envs_per_worker, stage, seed + i * 100_003, flags)
            for i in range(num_workers)
        ]
        self.envs_per_worker = envs_per_worker
        self.total_envs = num_workers * envs_per_worker

    def get_obs(self) -> np.ndarray:
        return np.concatenate([w.obs for w in self.workers], axis=0)

    def step(self, actions: np.ndarray) -> Tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
        e = self.envs_per_worker
        for i, w in enumerate(self.workers):
            w.send_step(actions[i * e : (i + 1) * e])
        obs_l, meta_l = [], []
        for w in self.workers:
            o, m = w.recv_step()
            obs_l.append(o)
            meta_l.append(m)
        obs = np.concatenate(obs_l, axis=0)
        meta = np.concatenate(meta_l, axis=0)
        return obs, meta[:, 0], meta[:, 1], meta[:, 2], meta[:, 3], meta[:, 4]

    def set_mixed_stages(self, stage_specs: List[Tuple[int, float, float, float]]) -> None:
        for i, w in enumerate(self.workers):
            st, hp, kp, lp = stage_specs[i % len(stage_specs)]
            w.set_stage(st, hp, kp, lp)

    def set_stage_all(self, stage: int, heur_p: float, kiter_p: float, league_p: float) -> None:
        for w in self.workers:
            w.set_stage(stage, heur_p, kiter_p, league_p)

    def push_league_slot(self, slot: int, flat_weights: np.ndarray) -> None:
        for w in self.workers:
            w.push_league_slot(slot, flat_weights)

    def reset_all(self, stage: int) -> np.ndarray:
        return np.concatenate([w.reset_all(stage) for w in self.workers], axis=0)

    def close(self) -> None:
        for w in self.workers:
            w.close()


def ortho_init(layer: nn.Linear, gain: float = 1.0) -> nn.Linear:
    nn.init.orthogonal_(layer.weight, gain=gain)
    if layer.bias is not None:
        nn.init.zeros_(layer.bias)
    return layer


class DeepSetsGruDogfightV5(nn.Module):
    """Matches dogfight_mlp.ts v5 (`deepsets_gru_v5`) BIT-FOR-BIT!"""

    def __init__(self) -> None:
        super().__init__()
        # Projectile DeepSets encoder: 7 -> 20 (SiLU) -> 12 (SiLU)
        self.p1 = ortho_init(nn.Linear(V5_PROJ_DIM, V5_PROJ_H), gain=1.0)
        self.p2 = ortho_init(nn.Linear(V5_PROJ_H, V5_PROJ_OUT), gain=0.9)
        # Threat ship DeepSets encoder: 7 -> 16 (SiLU) -> 12 (SiLU)
        self.t1 = ortho_init(nn.Linear(V5_THR_DIM, V5_THR_H), gain=1.0)
        self.t2 = ortho_init(nn.Linear(V5_THR_H, V5_THR_OUT), gain=0.9)

        # Residual + Active-Memory GRU trunk
        self.fc1 = ortho_init(nn.Linear(V5_TRUNK_IN, RES_H), gain=1.0)
        self.gru = nn.GRUCell(RES_H, GRU_H)
        nn.init.orthogonal_(self.gru.weight_ih, gain=0.8)
        nn.init.orthogonal_(self.gru.weight_hh, gain=0.8)
        nn.init.zeros_(self.gru.bias_ih)
        nn.init.zeros_(self.gru.bias_hh)
        self.fc2 = ortho_init(nn.Linear(RES_H, RES_H), gain=0.7)
        self.fc3 = ortho_init(nn.Linear(RES_H, RES_H), gain=0.7)
        self.fc_g = ortho_init(nn.Linear(GRU_H, RES_H, bias=False), gain=0.55)
        self.fc4 = ortho_init(nn.Linear(RES_H, ACT_DIM), gain=0.05)
        self.fc_skip = ortho_init(nn.Linear(V5_CORE_DIM, ACT_DIM, bias=False), gain=0.02)
        with torch.no_grad():
            self.fc4.bias.copy_(torch.tensor([0.0, 0.4, -1.5, 0.2, -0.3, -1.5]))

        self.turn_log_std = nn.Parameter(torch.tensor([-0.60]))

        # Training-only auxiliary 0.5s-ahead target prediction head (zero prod cost!)
        self.aux_head = ortho_init(nn.Linear(GRU_H, 4), gain=0.5)

        # Asymmetric larger Critic (pooled trunk_in + GRU hidden -> value)
        self.v_in = ortho_init(nn.Linear(V5_TRUNK_IN + GRU_H, 160), gain=1.0)
        self.v_r1 = ortho_init(nn.Linear(160, 160), gain=0.7)
        self.v_r2 = ortho_init(nn.Linear(160, 160), gain=0.7)
        self.v_out = ortho_init(nn.Linear(160, 1), gain=0.5)

    def encode_trunk_in(self, obs: torch.Tensor) -> torch.Tensor:
        """obs: [B, 169] -> z: [B, 89]"""
        core = obs[:, :V5_CORE_DIM]
        B = obs.shape[0]

        # Projectile DeepSets
        p_cnt = obs[:, V5_PROJ_COUNT_OFF].clamp(0, V5_MAX_PROJS).long()
        projs = obs[:, V5_PROJ_DATA_OFF : V5_PROJ_DATA_OFF + V5_MAX_PROJS * V5_PROJ_DIM].view(B, V5_MAX_PROJS, V5_PROJ_DIM)
        p_idx = torch.arange(V5_MAX_PROJS, device=obs.device).unsqueeze(0)
        p_mask = p_idx < p_cnt.unsqueeze(1)  # [B, 12]
        p_emb = F.silu(self.p2(F.silu(self.p1(projs))))  # [B, 12, 12]
        p_any = (p_cnt > 0).unsqueeze(1).float()
        p_max = p_emb.masked_fill(~p_mask.unsqueeze(-1), -1e9).max(dim=1).values * p_any
        p_sum = (p_emb * p_mask.unsqueeze(-1).float()).sum(dim=1) * (1.0 / 3.0)

        # Threat Ship DeepSets
        t_cnt = obs[:, V5_THR_COUNT_OFF].clamp(0, V5_MAX_THREATS).long()
        thrs = obs[:, V5_THR_DATA_OFF : V5_THR_DATA_OFF + V5_MAX_THREATS * V5_THR_DIM].view(B, V5_MAX_THREATS, V5_THR_DIM)
        t_idx = torch.arange(V5_MAX_THREATS, device=obs.device).unsqueeze(0)
        t_mask = t_idx < t_cnt.unsqueeze(1)  # [B, 6]
        t_emb = F.silu(self.t2(F.silu(self.t1(thrs))))  # [B, 6, 12]
        t_any = (t_cnt > 0).unsqueeze(1).float()
        t_max = t_emb.masked_fill(~t_mask.unsqueeze(-1), -1e9).max(dim=1).values * t_any
        t_sum = (t_emb * t_mask.unsqueeze(-1).float()).sum(dim=1) * 0.5

        return torch.cat([core, p_max, p_sum, t_max, t_sum], dim=-1)

    def step_actor(self, obs: torch.Tensor, h_prev: torch.Tensor) -> Tuple[torch.Tensor, torch.Tensor, torch.Tensor]:
        z = self.encode_trunk_in(obs)
        h0 = rms_norm_silu(self.fc1(z))
        h_next = self.gru(h0, h_prev)
        h1 = h0 + rms_norm_silu(self.fc2(h0))
        h2 = h1 + rms_norm_silu(self.fc3(h1) + self.fc_g(h_next))
        logits = self.fc4(h2) + self.fc_skip(obs[:, :V5_CORE_DIM])
        return logits, h_next, z

    def value(self, z: torch.Tensor, h_next: torch.Tensor) -> torch.Tensor:
        vx = torch.cat([z.detach(), h_next.detach()], dim=-1)
        v0 = rms_norm_silu(self.v_in(vx))
        v1 = v0 + rms_norm_silu(self.v_r1(v0))
        v2 = v1 + rms_norm_silu(self.v_r2(v1))
        return self.v_out(v2).squeeze(-1)

    def forward_seq(
        self, obs_seq: torch.Tensor, done_seq: torch.Tensor, h0: torch.Tensor
    ) -> Tuple[torch.Tensor, torch.Tensor, torch.Tensor]:
        """obs_seq: [L, B, 169], done_seq: [L, B], h0: [B, 16]."""
        L = obs_seq.shape[0]
        h = h0
        logits_l, h_l, z_l = [], [], []
        for t in range(L):
            if t > 0:
                h = h * (1.0 - done_seq[t - 1].unsqueeze(-1))
            lg, h, z = self.step_actor(obs_seq[t], h)
            logits_l.append(lg)
            h_l.append(h)
            z_l.append(z)
        return torch.stack(logits_l, dim=0), torch.stack(h_l, dim=0), torch.stack(z_l, dim=0)

    @torch.no_grad()
    def act_stochastic_step(self, obs: torch.Tensor, h_prev: torch.Tensor):
        logits, h_next, z = self.step_actor(obs, h_prev)
        val = self.value(z, h_next)
        turn_mean = torch.tanh(logits[:, 0])
        turn_std = torch.exp(self.turn_log_std.clamp(-1.60, 0.12))
        d_turn = torch.distributions.Normal(turn_mean, turn_std)
        a_turn = d_turn.sample()
        d_bern = torch.distributions.Bernoulli(logits=logits[:, 1:5])
        a_bern = d_bern.sample()
        lp = d_turn.log_prob(a_turn) + d_bern.log_prob(a_bern).sum(dim=-1)
        dis_p = torch.sigmoid(logits[:, 5:6])
        raw = torch.cat([a_turn.unsqueeze(-1), a_bern, dis_p], dim=-1)
        env_a = torch.cat([a_turn.clamp(-1.0, 1.0).unsqueeze(-1), a_bern, dis_p], dim=-1)
        return env_a, raw, lp, val, h_next

    @torch.no_grad()
    def act_deterministic_step(self, obs: torch.Tensor, h_prev: torch.Tensor) -> Tuple[torch.Tensor, torch.Tensor]:
        logits, h_next, _ = self.step_actor(obs, h_prev)
        return torch.cat([torch.tanh(logits[:, 0:1]), torch.sigmoid(logits[:, 1:])], dim=-1), h_next

    def export_flat_actor_f32(self) -> np.ndarray:
        """Exact order expected by `decodeV5LeagueWeights` in real_ecs_dogfight_v5_worker.ts!"""
        parts = [
            self.p1.weight, self.p1.bias,
            self.p2.weight, self.p2.bias,
            self.t1.weight, self.t1.bias,
            self.t2.weight, self.t2.bias,
            self.fc1.weight, self.fc1.bias,
            self.gru.weight_ih, self.gru.bias_ih,
            self.gru.weight_hh, self.gru.bias_hh,
            self.fc2.weight, self.fc2.bias,
            self.fc3.weight, self.fc3.bias,
            self.fc_g.weight,
            self.fc4.weight, self.fc4.bias,
            self.fc_skip.weight,
        ]
        return np.concatenate([t.detach().cpu().numpy().astype(np.float32).ravel() for t in parts])

    def export_json(self, path: Path, meta: Dict) -> int:
        def q8_b64(arr: np.ndarray) -> Tuple[str, float]:
            mx = float(np.max(np.abs(arr)))
            scale = mx / 127.0 if mx > 1e-8 else 1e-8
            q = np.clip(np.round(arr / scale), -127, 127).astype(np.int8)
            return base64.b64encode(q.tobytes()).decode("ascii"), round(scale, 10)

        p1, sp1 = q8_b64(self.p1.weight.detach().cpu().numpy().ravel())
        p2, sp2 = q8_b64(self.p2.weight.detach().cpu().numpy().ravel())
        t1, st1 = q8_b64(self.t1.weight.detach().cpu().numpy().ravel())
        t2, st2 = q8_b64(self.t2.weight.detach().cpu().numpy().ravel())
        w1, s1 = q8_b64(self.fc1.weight.detach().cpu().numpy().ravel())
        w2, s2 = q8_b64(self.fc2.weight.detach().cpu().numpy().ravel())
        w3, s3 = q8_b64(self.fc3.weight.detach().cpu().numpy().ravel())
        w4, s4 = q8_b64(self.fc4.weight.detach().cpu().numpy().ravel())
        wsk, ssk = q8_b64(self.fc_skip.weight.detach().cpu().numpy().ravel())
        wgi, sgi = q8_b64(self.gru.weight_ih.detach().cpu().numpy().ravel())
        wgh, sgh = q8_b64(self.gru.weight_hh.detach().cpu().numpy().ravel())
        wg, sg = q8_b64(self.fc_g.weight.detach().cpu().numpy().ravel())
        r4 = lambda t: [round(float(x), 4) for x in t.detach().cpu().numpy().ravel()]
        payload = {
            "version": 5,
            "trained": True,
            "arch": "deepsets_gru_v5",
            "obsDim": OBS_DIM,
            "hidden1": RES_H,
            "hidden2": RES_H,
            "gruDim": GRU_H,
            "actDim": ACT_DIM,
            "scaleP1": sp1, "scaleP2": sp2, "scaleT1": st1, "scaleT2": st2,
            "scaleW1": s1, "scaleW2": s2, "scaleW3": s3, "scaleW4": s4, "scaleWskip": ssk,
            "scaleWgi": sgi, "scaleWgh": sgh, "scaleWg": sg,
            "p1": p1, "pb1": r4(self.p1.bias),
            "p2": p2, "pb2": r4(self.p2.bias),
            "t1": t1, "tb1": r4(self.t1.bias),
            "t2": t2, "tb2": r4(self.t2.bias),
            "w1": w1, "b1": r4(self.fc1.bias),
            "w2": w2, "b2": r4(self.fc2.bias),
            "w3": w3, "b3": r4(self.fc3.bias),
            "w4": w4, "b4": r4(self.fc4.bias),
            "wSkip": wsk,
            "wGi": wgi, "bGi": r4(self.gru.bias_ih),
            "wGh": wgh, "bGh": r4(self.gru.bias_hh),
            "wG": wg,
            "meta": meta,
        }
        path.parent.mkdir(parents=True, exist_ok=True)
        txt = json.dumps(payload, separators=(",", ":"))
        path.write_text(txt)
        return len(txt)


def compute_hindsight_disengage_targets(
    obs_buf: np.ndarray, dones_buf: np.ndarray, wins_buf: np.ndarray
) -> Tuple[np.ndarray, np.ndarray]:
    T, N = dones_buf.shape
    targets = np.zeros((T, N), dtype=np.float32)
    masks = np.zeros((T, N), dtype=np.float32)
    for n in range(N):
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
                targets[t, n] = 1.0; masks[t, n] = 1.0
            elif self_hp < 0.32 and (opp_hp > self_hp + 0.12 or rel_rat < -0.25):
                targets[t, n] = 1.0; masks[t, n] = 1.0
            elif ep_won > 0.75 and self_hp > 0.48:
                targets[t, n] = 0.0; masks[t, n] = 1.0
            elif self_hp > 0.65 and rel_rat > -0.1:
                targets[t, n] = 0.0; masks[t, n] = 0.6
    return targets, masks


def compute_aux_future_targets(obs_buf: np.ndarray, dones_buf: np.ndarray, horizon: int = AUX_HORIZON) -> Tuple[np.ndarray, np.ndarray]:
    """
    0.5s-ahead (10 ticks) target prediction labels for the 16-unit GRU:
      [leadX(t+H), leadY(t+H), oppAimingAtMe(t+H), clamp(4*(oppHp(t+H) - oppHp(t)), -1, 1)]
    Strictly masked to 0 whenever an episode boundary falls in [t, t+H-1].
    """
    T, N, _ = obs_buf.shape
    tgt = np.zeros((T, N, 4), dtype=np.float32)
    msk = np.zeros((T, N), dtype=np.float32)
    if T <= horizon:
        return tgt, msk
    # Check no done in [t .. t+horizon-1]
    valid = np.ones((T - horizon, N), dtype=np.float32)
    for k in range(horizon):
        valid *= (1.0 - dones_buf[k : T - horizon + k])
    cur = obs_buf[: T - horizon]
    fut = obs_buf[horizon:]
    tgt[: T - horizon, :, 0] = fut[:, :, 21]  # leadX
    tgt[: T - horizon, :, 1] = fut[:, :, 22]  # leadY
    tgt[: T - horizon, :, 2] = fut[:, :, 36]  # oppAimingAtMe (was 57 in 68-dim)
    hp_now = 0.5 * (cur[:, :, 25] + cur[:, :, 26])
    hp_fut = 0.5 * (fut[:, :, 25] + fut[:, :, 26])
    tgt[: T - horizon, :, 3] = np.clip((hp_fut - hp_now) * 4.0, -1.0, 1.0)
    msk[: T - horizon] = valid
    return tgt, msk


@torch.no_grad()
def evaluate_suite_v5(model: DeepSetsGruDogfightV5, device: torch.device, episodes_target: int = 64) -> Dict[str, float]:
    model.eval()
    results: Dict[str, float] = {}
    matchups = [
        ("retail_heur", 1, 1 | 2, 1.0, 0.0, 0.0),         # #33 FollowAI
        ("retail_kiter", 1, 1 | 4, 0.0, 1.0, 0.0),        # AceKiter
        ("retail_v4", 1, 1 | 8, 0.0, 0.0, 1.0),           # FULL-STRENGTH recurrent v4-GRU champion!
        ("retail_v4_ff", 1, 1 | 8 | 32, 0.0, 0.0, 1.0),   # Forward-gun agile fighters vs v4-GRU!
        ("retail_v3", 1, 1 | 16, 0.0, 0.0, 1.0),          # v3 ResNet champion!
        ("retail_4ffa", 3, 1, 0.30, 0.30, 0.40),          # Retail 4-FFA!
    ]
    for name, stage, flags, hp, kp, lp in matchups:
        pool = VecRealDogfightV5Pool(4, 8, stage, seed=950_000 + stage * 1000 + flags * 17, flags=flags)
        pool.set_stage_all(stage, hp, kp, lp)
        obs = pool.reset_all(stage)
        h = torch.zeros(pool.total_envs, GRU_H, device=device)
        wins = 0.0
        eps = 0
        dealt = 0.0
        taken = 0.0
        steps = 0
        while eps < episodes_target and steps < 520:
            act_t, h = model.act_deterministic_step(torch.from_numpy(obs).to(device), h)
            obs, _, dones, ep_wins, dd, dt = pool.step(act_t.cpu().numpy())
            dealt += float(dd.sum())
            taken += float(dt.sum())
            h = h * torch.from_numpy(1.0 - dones).to(device).unsqueeze(-1)
            di = np.where(dones > 0.5)[0]
            if len(di) > 0:
                eps += len(di)
                wins += float(ep_wins[di].sum())
            steps += 1
        pool.close()
        results[name] = wins / max(1, eps)
        results[f"{name}_ratio"] = dealt / max(1e-3, taken)
    model.train()
    return results


@torch.no_grad()
def run_mech_probes_v5(model: DeepSetsGruDogfightV5, device: torch.device) -> Dict[str, float]:
    model.eval()
    hz = torch.zeros(1, GRU_H, device=device)

    def make_base() -> np.ndarray:
        o = np.zeros((1, OBS_DIM), dtype=np.float32)
        o[0, 1] = 0.3; o[0, 2] = 0.3; o[0, 3] = 0.8; o[0, 4] = 0.9
        o[0, 6] = 1.0; o[0, 8] = 0.7; o[0, 9] = 0.6; o[0, 10] = 0.7
        o[0, 11] = 1.0; o[0, 14] = 0.6; o[0, 15] = 0.7
        o[0, 17] = 1.0; o[0, 18] = 0.45; o[0, 22] = 1.0; o[0, 24] = -1.0
        o[0, 25] = 0.8; o[0, 26] = 0.9; o[0, 29] = 1.0; o[0, 37] = 0.5
        return o

    # 1. Mirror aim bias across lead angles
    diffs = []
    for ang in [-0.8, -0.4, -0.15, 0.0, 0.15, 0.4, 0.8]:
        o = make_base()
        o[0, 16] = math.sin(ang); o[0, 17] = math.cos(ang)
        o[0, 21] = math.sin(ang); o[0, 22] = math.cos(ang)
        a0, _ = model.act_deterministic_step(torch.from_numpy(o).to(device), hz)
        om = o.copy()
        om[0, MIRROR_CORE_IDX] = -om[0, MIRROR_CORE_IDX]
        am, _ = model.act_deterministic_step(torch.from_numpy(om).to(device), hz)
        diffs.append(abs(float(a0[0, 0] + am[0, 0])))
    aim_bias = float(np.mean(diffs))

    # 2. Multi-projectile salvo dodge response (0 vs 1 vs 8 simultaneous missiles on right!)
    o0 = make_base()
    a_no, _ = model.act_deterministic_step(torch.from_numpy(o0).to(device), hz)
    o1 = make_base()
    o1[0, V5_PROJ_COUNT_OFF] = 1
    o1[0, V5_PROJ_DATA_OFF : V5_PROJ_DATA_OFF + 7] = [0.12, 0.35, -0.05, -0.95, 0.2, 0.85, 1.0]
    a_1, _ = model.act_deterministic_step(torch.from_numpy(o1).to(device), hz)
    o8 = make_base()
    o8[0, V5_PROJ_COUNT_OFF] = 8
    for k in range(8):
        off = V5_PROJ_DATA_OFF + k * V5_PROJ_DIM
        o8[0, off : off + 7] = [0.08 + 0.04 * k, 0.28 + 0.05 * k, -0.04, -0.92, 0.15 + 0.03 * k, 0.88 - 0.04 * k, 1.0 if k < 4 else 0.0]
    a_8, _ = model.act_deterministic_step(torch.from_numpy(o8).to(device), hz)
    dodge_delta = abs(float(a_1[0, 0] - a_no[0, 0]))
    salvo_delta = abs(float(a_8[0, 0] - a_no[0, 0]))

    # 3. Crowd/flanking threat response (0 vs 4 flanking ships on the right!)
    ot = make_base()
    ot[0, V5_THR_COUNT_OFF] = 4
    for k in range(4):
        off = V5_THR_DATA_OFF + k * V5_THR_DIM
        ot[0, off : off + 7] = [0.30 + 0.10 * k, 0.10 - 0.08 * k, -0.3, 0.0, 0.9, 0.9, -0.3]
    a_thr, _ = model.act_deterministic_step(torch.from_numpy(ot).to(device), hz)
    crowd_delta = float(torch.norm(a_thr[0, :4] - a_no[0, :4]).item())

    # 4. Exact permutation invariance sanity check (reversing 8 projectiles -> identical output!)
    o8_rev = o8.copy()
    pv = o8_rev[0, V5_PROJ_DATA_OFF : V5_PROJ_DATA_OFF + 8 * V5_PROJ_DIM].reshape(8, V5_PROJ_DIM)
    o8_rev[0, V5_PROJ_DATA_OFF : V5_PROJ_DATA_OFF + 8 * V5_PROJ_DIM] = pv[::-1].ravel()
    a_rev, _ = model.act_deterministic_step(torch.from_numpy(o8_rev).to(device), hz)
    perm_err = float(torch.max(torch.abs(a_8 - a_rev)).item())

    # 5. Corona & perimeter peel
    oc = make_base()
    oc[0, 28] = 0.25; oc[0, 29] = 0.97; oc[0, 30] = 0.92; oc[0, 32] = 0.92; oc[0, 39] = 0.7
    ac, _ = model.act_deterministic_step(torch.from_numpy(oc).to(device), hz)
    corona_peel = -float(ac[0, 0])

    # starDir=(+0.25, -0.97) is behind-right; turning right (+turn) is the shortest turn back inward!
    op = make_base()
    op[0, 28] = 0.25; op[0, 29] = -0.97; op[0, 31] = 0.92; op[0, 32] = 0.92; op[0, 40] = 0.7
    ap, _ = model.act_deterministic_step(torch.from_numpy(op).to(device), hz)
    perim_peel = float(ap[0, 0])

    # 6. Memory sensitivity (left-feint vs right-feint 6-tick history -> same final frame!)
    h_l = torch.zeros(1, GRU_H, device=device)
    h_r = torch.zeros(1, GRU_H, device=device)
    for t in range(6):
        ol = make_base(); ol[0, 16] = -0.6; ol[0, 19] = -0.5; ol[0, 33] = -0.6; ol[0, 35] = -0.5
        or_ = make_base(); or_[0, 16] = 0.6; or_[0, 19] = 0.5; or_[0, 33] = 0.6; or_[0, 35] = 0.5
        _, h_l = model.act_deterministic_step(torch.from_numpy(ol).to(device), h_l)
        _, h_r = model.act_deterministic_step(torch.from_numpy(or_).to(device), h_r)
    of = make_base()
    al, _ = model.act_deterministic_step(torch.from_numpy(of).to(device), h_l)
    ar, _ = model.act_deterministic_step(torch.from_numpy(of).to(device), h_r)
    mem_delta = float(torch.norm(al[0, :5] - ar[0, :5]).item())

    # 7. Disengage calibration gap
    ow = make_base(); ow[0, 3] = 0.9; ow[0, 4] = 0.9; ow[0, 25] = 0.2; ow[0, 26] = 0.2; ow[0, 27] = 0.6
    od = make_base(); od[0, 3] = 0.1; od[0, 4] = 0.15; od[0, 25] = 0.95; od[0, 26] = 0.95; od[0, 27] = -0.8
    aw, _ = model.act_deterministic_step(torch.from_numpy(ow).to(device), hz)
    ad, _ = model.act_deterministic_step(torch.from_numpy(od).to(device), hz)
    dis_gap = float(ad[0, 5] - aw[0, 5])

    model.train()
    return {
        "aim_bias": aim_bias,
        "dodge_delta": dodge_delta,
        "salvo_delta": salvo_delta,
        "crowd_delta": crowd_delta,
        "perm_err": perm_err,
        "corona_peel": corona_peel,
        "perim_peel": perim_peel,
        "mem_delta": mem_delta,
        "dis_gap": dis_gap,
    }


def warm_start_bc(model, device: torch.device, steps: int = 320, gru_h: int = GRU_H, perp_miss: bool = False) -> None:
    """Symmetric BC warm-start covering exact lead, missile salvos, flanking crowds, and hazard peel."""
    opt = torch.optim.AdamW(model.parameters(), lr=2.5e-3)
    rng = np.random.default_rng(5050)
    B = 256
    for _ in range(steps):
        obs = np.zeros((B, OBS_DIM), dtype=np.float32)
        obs[:, 0] = rng.uniform(-0.8, 0.8, B)
        obs[:, 1] = rng.uniform(-0.6, 0.9, B)
        obs[:, 2] = np.clip(np.hypot(obs[:, 0], obs[:, 1]), 0, 1)
        obs[:, 3] = rng.uniform(0.1, 1.0, B)
        obs[:, 4] = rng.uniform(0.1, 1.0, B)
        obs[:, 6] = rng.choice([0.0, 1.0], B)
        obs[:, 8] = rng.uniform(0.35, 1.2, B)
        obs[:, 9] = rng.uniform(0.25, 1.2, B)
        obs[:, 10] = rng.uniform(0.25, 1.2, B)
        obs[:, 11] = rng.choice([0.0, 1.0], B, p=[0.2, 0.8])
        obs[:, 12] = rng.choice([0.0, 1.0], B, p=[0.5, 0.5])
        obs[:, 14] = rng.uniform(0.35, 1.0, B)
        obs[:, 15] = rng.uniform(0.45, 1.2, B)

        ang = rng.uniform(-math.pi, math.pi, B)
        obs[:, 16] = np.sin(ang); obs[:, 17] = np.cos(ang)
        obs[:, 18] = rng.uniform(0.12, 1.15, B)
        obs[:, 19] = rng.uniform(-0.6, 0.6, B); obs[:, 20] = rng.uniform(-0.6, 0.6, B)
        lead_a = ang + rng.uniform(-0.35, 0.35, B)
        obs[:, 21] = np.sin(lead_a); obs[:, 22] = np.cos(lead_a)
        rh = rng.uniform(-math.pi, math.pi, B)
        obs[:, 23] = np.sin(rh); obs[:, 24] = np.cos(rh)
        obs[:, 25] = rng.uniform(0.0, 1.0, B); obs[:, 26] = rng.uniform(0.0, 1.0, B)
        obs[:, 27] = rng.uniform(-0.8, 0.8, B)

        # Random hazards
        s_ang = rng.uniform(-math.pi, math.pi, B)
        obs[:, 28] = np.sin(s_ang); obs[:, 29] = np.cos(s_ang)
        obs[:, 30] = np.where(rng.random(B) < 0.25, rng.uniform(0.35, 1.0, B), 0.0)
        obs[:, 31] = np.where(rng.random(B) < 0.25, rng.uniform(0.35, 1.0, B), 0.0)
        obs[:, 32] = np.clip(obs[:, 29] * obs[:, 30] - obs[:, 29] * obs[:, 31], -1, 1)

        # Random projectile salvos (0..10)
        n_projs = rng.choice([0, 1, 2, 4, 8, 10], B)
        obs[:, V5_PROJ_COUNT_OFF] = n_projs
        for i in range(B):
            if n_projs[i] > 0:
                px = rng.uniform(-0.6, 0.6, n_projs[i])
                py = rng.uniform(0.05, 0.8, n_projs[i])
                miss = rng.uniform(-0.8, 0.8, n_projs[i])
                tti = rng.uniform(0.2, 1.0, n_projs[i])
                gd = rng.choice([0.0, 1.0], n_projs[i], p=[0.6, 0.4])
                for k in range(n_projs[i]):
                    off = V5_PROJ_DATA_OFF + k * V5_PROJ_DIM
                    obs[i, off : off + 7] = [px[k], py[k], -0.1, -0.8, miss[k], tti[k], gd[k]]

        # Random flanking threats (0..5)
        n_thrs = rng.choice([0, 1, 2, 3, 5], B)
        obs[:, V5_THR_COUNT_OFF] = n_thrs
        for i in range(B):
            for k in range(n_thrs[i]):
                off = V5_THR_DATA_OFF + k * V5_THR_DIM
                obs[i, off : off + 7] = [
                    rng.uniform(-0.9, 0.9), rng.uniform(-0.9, 0.9),
                    rng.uniform(-0.5, 0.5), rng.uniform(-0.5, 0.5),
                    rng.uniform(-1.0, 1.0), rng.uniform(0.1, 1.0), rng.uniform(-0.8, 0.8),
                ]

        # Symmetric teacher target
        err = lead_a.copy()
        star_m = obs[:, 30] > 0.48
        perim_m = (obs[:, 31] > 0.48) & (~star_m)
        err[star_m] = np.arctan2(-obs[star_m, 28], -obs[star_m, 29])
        err[perim_m] = np.arctan2(obs[perim_m, 28], obs[perim_m, 29])
        # Dodge strongest urgent projectile away from miss side
        for i in range(B):
            if not star_m[i] and not perim_m[i] and n_projs[i] > 0:
                best_k = 0
                best_s = -1.0
                for k in range(n_projs[i]):
                    off = V5_PROJ_DATA_OFF + k * V5_PROJ_DIM
                    s = obs[i, off + 5] + 0.4 * obs[i, off + 6]
                    if s > best_s:
                        best_s = s
                        best_k = k
                if best_s > 0.85:
                    off = V5_PROJ_DATA_OFF + best_k * V5_PROJ_DIM
                    if perp_miss:
                        # Exact 2D perp miss: turn perpendicular away from lethal shot!
                        pvx, pvy = obs[i, off + 2], obs[i, off + 3]
                        miss_s = obs[i, off + 4]
                        side = -1.0 if miss_s >= 0 else 1.0
                        err[i] = math.atan2(-pvy * side, pvx * side)
                    else:
                        side = -1.0 if obs[i, off] >= 0 else 1.0
                        err[i] = side * 1.1

        err = (err + math.pi) % (2 * math.pi) - math.pi
        tgt_turn = np.clip(err / 0.25, -1.0, 1.0).astype(np.float32)
        tgt_thr = (np.abs(err) < 1.3).astype(np.float32)
        tgt_brk = np.zeros(B, dtype=np.float32)
        tgt_fire = ((obs[:, 18] <= obs[:, 14] * 1.02) & ((obs[:, 11] < 0.5) | (np.abs(lead_a) < 0.28))).astype(np.float32)
        tgt_sec = ((obs[:, 18] <= 0.95) & (np.abs(ang) < 0.9)).astype(np.float32)
        tgt_dis = ((0.5 * (obs[:, 3] + obs[:, 4]) < 0.30) & (obs[:, 27] < -0.25)).astype(np.float32)

        # Stack original + exact mirror for zero initial bias
        obs_t = torch.from_numpy(obs).to(device)
        mc = torch.tensor(MIRROR_CORE_IDX, dtype=torch.long, device=device)
        mp = torch.tensor(MIRROR_PROJ_IDX, dtype=torch.long, device=device)
        mt = torch.tensor(MIRROR_THR_IDX, dtype=torch.long, device=device)
        obs_m = mirror_v5_obs(obs_t, mc, mp, mt)
        x = torch.cat([obs_t, obs_m], dim=0)
        tt = torch.from_numpy(np.concatenate([tgt_turn, -tgt_turn]).astype(np.float32)).to(device)
        tb = torch.from_numpy(np.tile(np.stack([tgt_thr, tgt_brk, tgt_fire, tgt_sec, tgt_dis], axis=1).astype(np.float32), (2, 1))).to(device)
        hz = torch.zeros(x.shape[0], gru_h, device=device)
        lg, _, _ = model.step_actor(x, hz)
        loss = F.mse_loss(torch.tanh(lg[:, 0]), tt) + F.binary_cross_entropy_with_logits(lg[:, 1:], tb)
        opt.zero_grad()
        loss.backward()
        opt.step()


def main() -> None:
    os.environ["NOVA_REQUIRE_RETAIL"] = "1"
    ap = argparse.ArgumentParser()
    ap.add_argument("--workers", type=int, default=8)
    ap.add_argument("--envs-per-worker", type=int, default=8)
    ap.add_argument("--rollout-steps", type=int, default=128)
    ap.add_argument("--updates", type=int, default=220)
    ap.add_argument("--lr", type=float, default=3.2e-4)
    ap.add_argument("--sym-coef", type=float, default=0.45)
    ap.add_argument("--aux-coef", type=float, default=0.20)
    ap.add_argument("--eval-every", type=int, default=20)
    ap.add_argument("--seed", type=int, default=55026)
    ap.add_argument("--resume", type=str, default="")
    ap.add_argument("--resume-log-std", type=float, default=-0.85)
    ap.add_argument("--ent-start", type=float, default=0.0028)
    ap.add_argument("--ent-end", type=float, default=0.0004)
    ap.add_argument("--league-heavy", action="store_true")
    ap.add_argument("--fast-fighter-boost", action="store_true")
    ap.add_argument("--hard-dodge", action="store_true")
    ap.add_argument("--reset-best", action="store_true")
    ap.add_argument("--out-weights", type=str, default=str(DEFAULT_OUT))
    args = ap.parse_args()

    assert args.rollout_steps % SEQ_LEN == 0, "rollout_steps must be divisible by SEQ_LEN"
    torch.manual_seed(args.seed)
    np.random.seed(args.seed)
    device = torch.device("mps" if torch.backends.mps.is_available() else ("cuda" if torch.cuda.is_available() else "cpu"))

    N = args.workers * args.envs_per_worker
    T = args.rollout_steps
    K = T // SEQ_LEN
    batch_size = T * N
    total_updates = args.updates
    CKPT_DIR.mkdir(parents=True, exist_ok=True)

    print(
        f"[v5 DeepSets+GRU LOCAL REAL-RETAIL] device={device} workers={args.workers}x{args.envs_per_worker}={N} "
        f"T={T} seq={SEQ_LEN} aux_horizon={AUX_HORIZON} updates={total_updates} resume={bool(args.resume)}",
        flush=True,
    )

    model = DeepSetsGruDogfightV5().to(device)
    env_steps = 0
    best_score = -1.0
    if args.resume:
        ckpt = torch.load(args.resume, map_location=device)
        model.load_state_dict(ckpt["model"])
        meta0 = ckpt.get("meta", {})
        env_steps = int(meta0.get("steps", 0))
        best_score = -1.0 if args.reset_best else float(meta0.get("score", -1.0))
        with torch.no_grad():
            model.turn_log_std.fill_(args.resume_log_std)
        pr0 = run_mech_probes_v5(model, device)
        print(
            f"  [Resumed {args.resume} steps={env_steps/1e6:.2f}M best={best_score:.3f}] "
            f"bias={pr0['aim_bias']:.3f} dodgeΔ={pr0['dodge_delta']:.3f} salvoΔ={pr0['salvo_delta']:.3f} "
            f"corona={pr0['corona_peel']:+.3f} perim={pr0['perim_peel']:+.3f} memΔ={pr0['mem_delta']:.3f} disGap={pr0['dis_gap']:+.3f}",
            flush=True,
        )
    else:
        n_params = sum(p.numel() for p in model.fc1.parameters()) + sum(p.numel() for p in model.p1.parameters())
        print(f"Warm-starting DeepSets+GRU v5 via symmetric BC (total actor params ~20.4k, fc1+p1={n_params})...", flush=True)
        warm_start_bc(model, device, steps=320)
        pr0 = run_mech_probes_v5(model, device)
        print(
            f"  [BC Init] bias={pr0['aim_bias']:.3f} permErr={pr0['perm_err']:.1e} "
            f"dodgeΔ={pr0['dodge_delta']:.3f} salvoΔ={pr0['salvo_delta']:.3f} crowdΔ={pr0['crowd_delta']:.3f} "
            f"corona={pr0['corona_peel']:+.3f} perim={pr0['perim_peel']:+.3f}",
            flush=True,
        )

    opt = torch.optim.AdamW(model.parameters(), lr=args.lr, eps=1e-5, weight_decay=1e-4)
    init_flags = 1 | (64 if args.fast_fighter_boost else 0) | (128 if args.hard_dodge else 0)
    pool = VecRealDogfightV5Pool(args.workers, args.envs_per_worker, stage=1, seed=args.seed, flags=init_flags)
    obs = pool.get_obs()
    h_cur = torch.zeros(N, GRU_H, device=device)

    obs_buf = np.zeros((T, N, OBS_DIM), dtype=np.float32)
    h_buf = np.zeros((T, N, GRU_H), dtype=np.float32)
    act_buf = np.zeros((T, N, ACT_DIM), dtype=np.float32)
    lp_buf = np.zeros((T, N), dtype=np.float32)
    rew_buf = np.zeros((T, N), dtype=np.float32)
    done_buf = np.zeros((T, N), dtype=np.float32)
    win_buf = np.zeros((T, N), dtype=np.float32)
    val_buf = np.zeros((T, N), dtype=np.float32)

    mc_t = torch.tensor(MIRROR_CORE_IDX, dtype=torch.long, device=device)
    mp_t = torch.tensor(MIRROR_PROJ_IDX, dtype=torch.long, device=device)
    mt_t = torch.tensor(MIRROR_THR_IDX, dtype=torch.long, device=device)

    phase = 0
    next_league_slot = 2  # Slot 0 = v4-GRU, Slot 1 = v3, Slots 2..11 = rolling v5!
    if args.resume:
        # Pre-seed slot 2 with resumed self so league starts strong immediately
        pool.push_league_slot(2, model.export_flat_actor_f32())
        next_league_slot = 3
    try:
        for upd in range(1, total_updates + 1):
            frac = upd / total_updates
            if args.league_heavy:
                if phase != 3:
                    phase = 3
                    specs = [(3 if wi % 2 == 0 else 2, 0.20, 0.25, 0.55) for wi in range(args.workers)]
                    pool.set_mixed_stages(specs)
                    print(f"[Curriculum v5 Stage 2] Mixed 50% Retail 4-FFA + 50% Retail 1v1 (55% v4/v3/v5 League, 25% Archetypes, 20% #33Heur)", flush=True)
            elif frac < 0.25 and phase != 1:
                phase = 1
                pool.set_stage_all(1, 0.35, 0.35, 0.30)
                print(f"[Curriculum v5] Phase 1 @ upd {upd}: Retail 1v1 (35% #33Heur, 35% Archetypes, 30% v4/v3)", flush=True)
            elif 0.25 <= frac < 0.58 and phase != 2:
                phase = 2
                pool.set_stage_all(2, 0.22, 0.33, 0.45)
                print(f"[Curriculum v5] Phase 2 @ upd {upd}: Asymmetric Retail 1v1 (22% #33Heur, 33% Archetypes, 45% v4/v3/v5)", flush=True)
            elif frac >= 0.58 and phase != 3:
                phase = 3
                specs = [(3 if wi % 2 == 0 else 2, 0.20, 0.30, 0.50) for wi in range(args.workers)]
                pool.set_mixed_stages(specs)
                print(f"[Curriculum v5] Phase 3 @ upd {upd}: 50% Retail 4-FFA + 50% Retail 1v1 (50% v4/v3/v5 League)", flush=True)

            lr_now = args.lr * (0.12 + 0.88 * 0.5 * (1.0 + math.cos(math.pi * frac)))
            for pg in opt.param_groups:
                pg["lr"] = lr_now
            ent_coef = args.ent_start * (1.0 - frac) + args.ent_end * frac

            t0 = time.perf_counter()
            ep_wins = 0.0; ep_cnt = 0; dd_s = 0.0; dt_s = 0.0
            for t in range(T):
                obs_buf[t] = obs
                h_buf[t] = h_cur.cpu().numpy()
                env_a, raw_a, lp, val, h_next = model.act_stochastic_step(torch.from_numpy(obs).to(device), h_cur)
                act_buf[t] = raw_a.cpu().numpy()
                lp_buf[t] = lp.cpu().numpy()
                val_buf[t] = val.cpu().numpy()
                obs, rew, done, won, dd, dt = pool.step(env_a.cpu().numpy())
                rew_buf[t] = rew; done_buf[t] = done; win_buf[t] = won
                dd_s += float(dd.sum()); dt_s += float(dt.sum())
                h_cur = h_next * torch.from_numpy(1.0 - done).to(device).unsqueeze(-1)
                di = np.where(done > 0.5)[0]
                if len(di) > 0:
                    ep_cnt += len(di)
                    ep_wins += float(won[di].sum())
            roll_sec = time.perf_counter() - t0
            env_steps += batch_size

            with torch.no_grad():
                _, h_nv, z_nv = model.step_actor(torch.from_numpy(obs).to(device), h_cur)
                next_val = model.value(z_nv, h_nv).cpu().numpy()

            adv_buf = np.zeros((T, N), dtype=np.float32)
            gae = np.zeros(N, dtype=np.float32)
            for t in range(T - 1, -1, -1):
                nt = 1.0 - done_buf[t]
                nv = next_val if t == T - 1 else val_buf[t + 1]
                delta = rew_buf[t] + 0.992 * nv * nt - val_buf[t]
                gae = delta + 0.992 * 0.95 * nt * gae
                adv_buf[t] = gae
            ret_buf = adv_buf + val_buf
            dis_tgt, dis_msk = compute_hindsight_disengage_targets(obs_buf, done_buf, win_buf)
            aux_tgt, aux_msk = compute_aux_future_targets(obs_buf, done_buf, AUX_HORIZON)

            # Reshape [T, N, ...] -> [SEQ_LEN, K*N, ...]
            to_seq = lambda a: a.reshape(K, SEQ_LEN, N, *a.shape[2:]).transpose(1, 0, 2, *range(3, a.ndim + 1)).reshape(SEQ_LEN, K * N, *a.shape[2:])
            s_obs = torch.from_numpy(to_seq(obs_buf)).to(device)
            s_act = torch.from_numpy(to_seq(act_buf)).to(device)
            s_lp = torch.from_numpy(to_seq(lp_buf)).to(device)
            s_done = torch.from_numpy(to_seq(done_buf)).to(device)
            s_adv = torch.from_numpy(to_seq(adv_buf)).to(device)
            s_adv = (s_adv - s_adv.mean()) / (s_adv.std() + 1e-8)
            s_ret = torch.from_numpy(to_seq(ret_buf)).to(device)
            s_dtgt = torch.from_numpy(to_seq(dis_tgt)).to(device)
            s_dmsk = torch.from_numpy(to_seq(dis_msk)).to(device)
            s_atgt = torch.from_numpy(to_seq(aux_tgt)).to(device)
            s_amsk = torch.from_numpy(to_seq(aux_msk)).to(device)
            s_h0 = torch.from_numpy(h_buf[::SEQ_LEN].reshape(K * N, GRU_H)).to(device)

            total_seqs = K * N
            mb_seqs = max(32, total_seqs // 8)
            last_aux_mse = 0.0
            for _ in range(3):
                perm = torch.randperm(total_seqs, device=device)
                for st in range(0, total_seqs, mb_seqs):
                    idx = perm[st : st + mb_seqs]
                    lg, h_seq, z_seq = model.forward_seq(s_obs[:, idx], s_done[:, idx], s_h0[idx])
                    v_seq = model.value(z_seq.reshape(-1, V5_TRUNK_IN), h_seq.reshape(-1, GRU_H)).reshape(SEQ_LEN, -1)

                    turn_m = torch.tanh(lg[:, :, 0])
                    turn_s = torch.exp(model.turn_log_std.clamp(-1.60, 0.12))
                    dt_d = torch.distributions.Normal(turn_m, turn_s)
                    db_d = torch.distributions.Bernoulli(logits=lg[:, :, 1:5])
                    nlp = dt_d.log_prob(s_act[:, idx, 0]) + db_d.log_prob(s_act[:, idx, 1:5]).sum(dim=-1)
                    ent = dt_d.entropy() + db_d.entropy().sum(dim=-1)

                    ratio = torch.exp(nlp - s_lp[:, idx])
                    ai = s_adv[:, idx]
                    pg = torch.max(-ai * ratio, -ai * ratio.clamp(0.8, 1.2)).mean()
                    vf = 0.5 * F.mse_loss(v_seq, s_ret[:, idx])

                    dw = s_dmsk[:, idx]
                    dis_l = (F.binary_cross_entropy_with_logits(lg[:, :, 5], s_dtgt[:, idx], reduction="none") * dw).sum() / (dw.sum() + 1.0)

                    # Auxiliary 0.5s-ahead target prediction loss (directly trains GRU memory!)
                    pred_aux = model.aux_head(h_seq)
                    aw = s_amsk[:, idx].unsqueeze(-1)
                    aux_l = ((pred_aux - s_atgt[:, idx]).pow(2) * aw).sum() / (aw.sum() * 4.0 + 1e-6)
                    last_aux_mse = float(aux_l.detach().item())

                    # Instantaneous mirror equivariance across core + projectiles + threats!
                    obs0 = s_obs[0, idx]
                    om0 = mirror_v5_obs(obs0, mc_t, mp_t, mt_t)
                    hz0 = torch.zeros_like(s_h0[idx])
                    lg_o, _, _ = model.step_actor(obs0, hz0)
                    lg_m, _, _ = model.step_actor(om0, hz0)
                    sym = F.mse_loss(torch.tanh(lg_m[:, 0]), -torch.tanh(lg_o[:, 0])) + F.mse_loss(torch.sigmoid(lg_m[:, 1:]), torch.sigmoid(lg_o[:, 1:]))

                    loss = pg + 0.5 * vf - ent_coef * ent.mean() + 0.30 * dis_l + args.aux_coef * aux_l + args.sym_coef * sym
                    opt.zero_grad()
                    loss.backward()
                    nn.utils.clip_grad_norm_(model.parameters(), 0.5)
                    opt.step()
                    with torch.no_grad():
                        model.turn_log_std.clamp_(-1.55, 0.10)

            if upd % 10 == 0 or upd == 1:
                sps = batch_size / max(1e-6, roll_sec)
                print(
                    f"upd {upd:4d}/{total_updates} | steps={env_steps/1e6:5.2f}M | sps={sps:5.0f} | "
                    f"ph={phase} wr={ep_wins/max(1,ep_cnt):5.1%} dmgR={dd_s/max(1e-3,dt_s):4.2f} "
                    f"rew={rew_buf.mean():+.4f} auxMSE={last_aux_mse:.4f}",
                    flush=True,
                )

            if upd % args.eval_every == 0 or upd == total_updates:
                ev = evaluate_suite_v5(model, device, episodes_target=96)
                pr = run_mech_probes_v5(model, device)
                score = (
                    0.18 * ev["retail_heur"]
                    + 0.12 * ev["retail_kiter"]
                    + 0.25 * ev["retail_v4"]
                    + 0.17 * ev["retail_v4_ff"]
                    + 0.13 * ev["retail_v3"]
                    + 0.15 * min(1.0, ev["retail_4ffa"] * 2.0)
                )
                print(
                    f"  [EVAL v5-DS-GRU upd {upd:4d}] #33={ev['retail_heur']:5.1%} | Kiter={ev['retail_kiter']:5.1%} | "
                    f"vsV4={ev['retail_v4']:5.1%} ({ev['retail_v4_ratio']:.2f}x) | vsV4_FF={ev['retail_v4_ff']:5.1%} ({ev['retail_v4_ff_ratio']:.2f}x) | "
                    f"vsV3={ev['retail_v3']:5.1%} | 4FFA={ev['retail_4ffa']:5.1%} | SCORE={score:.3f}",
                    flush=True,
                )
                print(
                    f"  [MECH v5-DS-GRU upd {upd:4d}] bias={pr['aim_bias']:.3f} permErr={pr['perm_err']:.1e} "
                    f"dodgeΔ={pr['dodge_delta']:.3f} salvoΔ={pr['salvo_delta']:.3f} crowdΔ={pr['crowd_delta']:.3f} "
                    f"corona={pr['corona_peel']:+.3f} perim={pr['perim_peel']:+.3f} memΔ={pr['mem_delta']:.3f} disGap={pr['dis_gap']:+.3f}",
                    flush=True,
                )
                meta = {
                    "arch": "deepsets_gru_v5",
                    "steps": int(env_steps),
                    "retailWinRateVsFollowAi": round(ev["retail_heur"], 4),
                    "retailWinRateVsKiter": round(ev["retail_kiter"], 4),
                    "retailWinRateVsV4Gru": round(ev["retail_v4"], 4),
                    "retailWinRateVsV3": round(ev["retail_v3"], 4),
                    "ffaWinRate": round(ev["retail_4ffa"], 4),
                    "score": round(score, 4),
                    "auxMse": round(last_aux_mse, 5),
                    "probes": {k: round(v, 4) for k, v in pr.items()},
                }
                torch.save({"model": model.state_dict(), "meta": meta}, CKPT_DIR / "latest.pt")
                if score > best_score:
                    best_score = score
                    torch.save({"model": model.state_dict(), "meta": meta}, CKPT_DIR / "best_v55.pt" if args.reset_best else CKPT_DIR / "best.pt")
                    nb = model.export_json(Path(args.out_weights), meta)
                    print(f"  *** NEW BEST v5-DS-GRU {best_score:.3f}! Exported {args.out_weights} ({nb/1024:.1f} KB) ***", flush=True)
                # Push checkpoint into rolling v5 self-play league (slots 2..11)
                pool.push_league_slot(next_league_slot, model.export_flat_actor_f32())
                next_league_slot = 2 + ((next_league_slot - 2 + 1) % 10)
    finally:
        pool.close()


if __name__ == "__main__":
    main()
