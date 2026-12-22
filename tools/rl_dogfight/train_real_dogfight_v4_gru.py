#!/usr/bin/env python3
"""
Multi-Worker Real NovaJS ECS + GPU PyTorch Recurrent PPO Trainer for Brain 1 v4:
Residual + 16-unit GRU Memory + RMSNorm + SiLU + Direct Linear Skip (`arch: 'res_gru_silu'`).

Architecture (~18.5k params, ~25 KB base64 int8 JSON, zero-GC per-ship hidden state):
  h0 = RMSNorm(SiLU(W1 * obs + b1))                 [68 -> 64]
  h_next = GRUCell(h0, h_prev)                      [64 -> 16, gates r,z,n]
  h1 = h0 + RMSNorm(SiLU(W2 * h0 + b2))             [64 -> 64]
  h2 = h1 + RMSNorm(SiLU(W3 * h1 + Wg * h_next + b3)) [64 -> 64]
  logits = W4 * h2 + Wskip * obs + b4               [64 -> 6 + 68 -> 6]

Key v4 innovations over v3:
  1. True multi-second recurrent memory (chunked Truncated BPTT, seq_len=16 = 0.8s windows,
     exact episode-boundary hidden reset!) tracks enemy reload cadences, missile waves,
     head-on feints, and 3rd-party flanking across 20 Hz ticks!
  2. Trained 100% on REAL retail EV Nova (`NOVA_REQUIRE_RETAIL=1`, real ships/beams/bays/SAT hulls!)
  3. Full human-adversarial sparring suite (`#33 FollowAI` + `Kiter` + `BoomZoomSniper` + `OrbitBroadsider`)
     + frozen `v3 Champion` locked in League Slot 0 + rolling v4 self-play league!
  4. Hardened hazard discipline + `sym_loss = 0.45` so `bias < 0.05`, `coronaPeel > +0.60`,
     and `perimPeel > +0.75`!
"""

import argparse
import base64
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

OBS_DIM = 68
RES_H = 64
GRU_H = 16
ACT_DIM = 6
SEQ_LEN = 16  # 0.8s truncated BPTT windows (must divide rollout_steps!)

MIRROR_OBS_IDX = [0, 16, 19, 21, 23, 28, 30, 34, 36, 39, 41, 44, 46, 49, 54, 56, 60, 62, 64]

REPO_ROOT = Path(__file__).resolve().parents[2]
WORKER_SCRIPT = REPO_ROOT / "tools" / "rl_dogfight" / "runs" / "dogfight_worker.mjs"
WEIGHTS_OUT = REPO_ROOT / "nova" / "src" / "nova_plugin" / "conquest" / "dogfight_mlp_weights.json"
CKPT_DIR = REPO_ROOT / "tools" / "rl_dogfight" / "checkpoints" / "real_dogfight_v4_gru"


def rms_norm_silu(x: torch.Tensor) -> torch.Tensor:
    inv_rms = torch.rsqrt(x.pow(2).mean(dim=-1, keepdim=True) + 1e-5)
    return F.silu(x * inv_rms)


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
            obs_l.append(o); meta_l.append(m)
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


class ResGruDogfightV4(nn.Module):
    """Matches dogfight_mlp.ts v4 (`res_gru_silu`) BIT-FOR-BIT!"""

    def __init__(self) -> None:
        super().__init__()
        self.fc1 = ortho_init(nn.Linear(OBS_DIM, RES_H), gain=1.0)
        self.gru = nn.GRUCell(RES_H, GRU_H)
        nn.init.orthogonal_(self.gru.weight_ih, gain=0.8)
        nn.init.orthogonal_(self.gru.weight_hh, gain=0.8)
        nn.init.zeros_(self.gru.bias_ih)
        nn.init.zeros_(self.gru.bias_hh)
        self.fc2 = ortho_init(nn.Linear(RES_H, RES_H), gain=0.7)
        self.fc3 = ortho_init(nn.Linear(RES_H, RES_H), gain=0.7)
        self.fc_g = ortho_init(nn.Linear(GRU_H, RES_H, bias=False), gain=0.35)
        self.fc4 = ortho_init(nn.Linear(RES_H, ACT_DIM), gain=0.05)
        self.fc_skip = ortho_init(nn.Linear(OBS_DIM, ACT_DIM, bias=False), gain=0.02)
        with torch.no_grad():
            self.fc4.bias.copy_(torch.tensor([0.0, 0.4, -1.5, 0.2, -0.3, -1.5]))

        self.turn_log_std = nn.Parameter(torch.tensor([-0.60]))

        # Asymmetric larger Critic (obs + GRU state -> value!)
        self.v_in = ortho_init(nn.Linear(OBS_DIM + GRU_H, 160), gain=1.0)
        self.v_r1 = ortho_init(nn.Linear(160, 160), gain=0.7)
        self.v_r2 = ortho_init(nn.Linear(160, 160), gain=0.7)
        self.v_out = ortho_init(nn.Linear(160, 1), gain=0.5)

    def step_actor(self, obs: torch.Tensor, h_prev: torch.Tensor) -> Tuple[torch.Tensor, torch.Tensor]:
        h0 = rms_norm_silu(self.fc1(obs))
        h_next = self.gru(h0, h_prev)
        h1 = h0 + rms_norm_silu(self.fc2(h0))
        h2 = h1 + rms_norm_silu(self.fc3(h1) + self.fc_g(h_next))
        logits = self.fc4(h2) + self.fc_skip(obs)
        return logits, h_next

    def value(self, obs: torch.Tensor, h_next: torch.Tensor) -> torch.Tensor:
        vx = torch.cat([obs, h_next.detach()], dim=-1)
        v0 = rms_norm_silu(self.v_in(vx))
        v1 = v0 + rms_norm_silu(self.v_r1(v0))
        v2 = v1 + rms_norm_silu(self.v_r2(v1))
        return self.v_out(v2).squeeze(-1)

    def forward_seq(
        self, obs_seq: torch.Tensor, done_seq: torch.Tensor, h0: torch.Tensor
    ) -> Tuple[torch.Tensor, torch.Tensor]:
        """obs_seq: [L, B, D], done_seq: [L, B] (1 if previous step ended ep), h0: [B, G]."""
        L = obs_seq.shape[0]
        h = h0
        logits_list, h_list = [], []
        for t in range(L):
            if t > 0:
                h = h * (1.0 - done_seq[t - 1].unsqueeze(-1))
            lg, h = self.step_actor(obs_seq[t], h)
            logits_list.append(lg)
            h_list.append(h)
        return torch.stack(logits_list, dim=0), torch.stack(h_list, dim=0)

    @torch.no_grad()
    def act_stochastic_step(self, obs: torch.Tensor, h_prev: torch.Tensor) -> Tuple[torch.Tensor, torch.Tensor, torch.Tensor, torch.Tensor, torch.Tensor]:
        logits, h_next = self.step_actor(obs, h_prev)
        val = self.value(obs, h_next)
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
        logits, h_next = self.step_actor(obs, h_prev)
        return torch.cat([torch.tanh(logits[:, 0:1]), torch.sigmoid(logits[:, 1:])], dim=-1), h_next

    def export_json(self, path: Path, meta: Dict) -> int:
        def q8_b64(arr: np.ndarray) -> Tuple[str, float]:
            mx = float(np.max(np.abs(arr)))
            scale = mx / 127.0 if mx > 1e-8 else 1e-8
            q = np.clip(np.round(arr / scale), -127, 127).astype(np.int8)
            return base64.b64encode(q.tobytes()).decode("ascii"), round(scale, 10)

        w1, s1 = q8_b64(self.fc1.weight.detach().cpu().numpy().ravel())
        w2, s2 = q8_b64(self.fc2.weight.detach().cpu().numpy().ravel())
        w3, s3 = q8_b64(self.fc3.weight.detach().cpu().numpy().ravel())
        w4, s4 = q8_b64(self.fc4.weight.detach().cpu().numpy().ravel())
        wsk, ssk = q8_b64(self.fc_skip.weight.detach().cpu().numpy().ravel())
        wgi, sgi = q8_b64(self.gru.weight_ih.detach().cpu().numpy().ravel())
        wgh, sgh = q8_b64(self.gru.weight_hh.detach().cpu().numpy().ravel())
        wg, sg = q8_b64(self.fc_g.weight.detach().cpu().numpy().ravel())
        r6 = lambda t: [round(float(x), 6) for x in t.detach().cpu().numpy().ravel()]
        payload = {
            "version": 4,
            "trained": True,
            "arch": "res_gru_silu",
            "obsDim": OBS_DIM,
            "hidden1": RES_H,
            "hidden2": RES_H,
            "gruDim": GRU_H,
            "actDim": ACT_DIM,
            "scaleW1": s1, "scaleW2": s2, "scaleW3": s3, "scaleW4": s4, "scaleWskip": ssk,
            "scaleWgi": sgi, "scaleWgh": sgh, "scaleWg": sg,
            "w1": w1, "b1": r6(self.fc1.bias),
            "w2": w2, "b2": r6(self.fc2.bias),
            "w3": w3, "b3": r6(self.fc3.bias),
            "w4": w4, "b4": r6(self.fc4.bias),
            "wSkip": wsk,
            "wGi": wgi, "bGi": r6(self.gru.bias_ih),
            "wGh": wgh, "bGh": r6(self.gru.bias_hh),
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
        steps_to_death = 999; ep_won = -1.0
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


@torch.no_grad()
def evaluate_suite_v4(model: ResGruDogfightV4, device: torch.device, episodes_target: int = 64) -> Dict[str, float]:
    model.eval()
    results: Dict[str, float] = {}
    matchups = [
        ("retail_heur", 1, 1 | 2, 1.0, 0.0, 0.0),    # #33 FollowAI
        ("retail_kiter", 1, 1 | 4, 0.0, 1.0, 0.0),   # AceKiter
        ("retail_champ", 1, 1 | 8, 0.0, 0.0, 1.0),   # Frozen v3/v3.5 Champion in Slot 0!
        ("retail_4ffa", 3, 1, 0.35, 0.35, 0.30),     # Retail 4-FFA!
    ]
    for name, stage, flags, hp, kp, lp in matchups:
        pool = VecRealDogfightPool(4, 8, stage, seed=940_000 + stage * 1000 + flags * 17, flags=flags)
        pool.set_stage_all(stage, hp, kp, lp)
        obs = pool.reset_all(stage)
        h = torch.zeros(pool.total_envs, GRU_H, device=device)
        wins = 0.0; eps = 0; dealt = 0.0; taken = 0.0; steps = 0
        while eps < episodes_target and steps < 520:
            act_t, h = model.act_deterministic_step(torch.from_numpy(obs).to(device), h)
            obs, _, dones, ep_wins, dd, dt = pool.step(act_t.cpu().numpy())
            dealt += float(dd.sum()); taken += float(dt.sum())
            d_mask = torch.from_numpy(1.0 - dones).to(device).unsqueeze(-1)
            h = h * d_mask
            d_idx = np.where(dones > 0.5)[0]
            if len(d_idx) > 0:
                eps += len(d_idx); wins += float(ep_wins[d_idx].sum())
            steps += 1
        pool.close()
        results[name] = wins / max(1, eps)
        results[f"{name}_ratio"] = dealt / max(1e-3, taken)
    model.train()
    return results


@torch.no_grad()
def run_mech_probes_v4(model: ResGruDogfightV4, device: torch.device) -> Dict[str, float]:
    model.eval()
    def base_vec():
        v = np.zeros(OBS_DIM, dtype=np.float32)
        v[1]=0.5; v[2]=0.5; v[3]=0.85; v[4]=1.0; v[5]=0.5; v[6]=1.0; v[7]=1.0
        v[8]=0.6; v[9]=0.7; v[10]=0.8; v[11]=1.0; v[14]=0.6; v[15]=0.75
        v[17]=1.0; v[18]=0.45; v[22]=1.0; v[24]=-1.0; v[25]=0.85; v[26]=1.0; v[50]=-1.0
        v[57]=0.2; v[58]=0.8; v[59]=0.1
        return v
    def eval_v(v, h=None):
        ht = torch.zeros(1, GRU_H, device=device) if h is None else h
        a, hn = model.act_deterministic_step(torch.from_numpy(v[None, :]).to(device), ht)
        return a.cpu().numpy()[0], hn

    aim_bias = abs(float(eval_v(base_vec())[0][0]))
    v_pl = base_vec(); v_pl[34]=-0.08; v_pl[35]=0.42; v_pl[36]=0.15; v_pl[37]=-0.90; v_pl[38]=0.92; v_pl[60]=-0.18; v_pl[61]=0.88
    v_pr = base_vec(); v_pr[34]=0.08; v_pr[35]=0.42; v_pr[36]=-0.15; v_pr[37]=-0.90; v_pr[38]=0.92; v_pr[60]=0.18; v_pr[61]=0.88
    dodge_delta = abs(float(eval_v(v_pl)[0][0]) - float(eval_v(v_pr)[0][0]))
    v_star = base_vec(); v_star[49]=0.25; v_star[50]=0.97; v_star[51]=0.95; v_star[53]=0.92; v_star[66]=0.75
    corona_peel = -float(eval_v(v_star)[0][0])
    v_per = base_vec(); v_per[49]=0.35; v_per[50]=-0.94; v_per[52]=0.95; v_per[53]=0.89; v_per[67]=0.75
    perim_peel = float(eval_v(v_per)[0][0])
    # Memory sensitivity probe: does GRU hidden state from a left-flanking bullet persist 3 ticks later?
    _, h_mem_l = eval_v(v_pl)
    _, h_mem_r = eval_v(v_pr)
    mem_delta = abs(float(eval_v(base_vec(), h_mem_l)[0][0]) - float(eval_v(base_vec(), h_mem_r)[0][0]))
    v_lose = base_vec(); v_lose[3]=0.0; v_lose[4]=0.20; v_lose[27]=-0.6
    v_win = base_vec(); v_win[3]=0.95; v_win[4]=1.0; v_win[25]=0.0; v_win[26]=0.25; v_win[27]=0.5
    dis_gap = float(eval_v(v_lose)[0][5]) - float(eval_v(v_win)[0][5])
    model.train()
    return {
        "aim_bias": aim_bias, "dodge_delta": dodge_delta,
        "corona_peel": corona_peel, "perim_peel": perim_peel,
        "mem_delta": mem_delta, "dis_gap": dis_gap,
    }


def warmstart_gru_v4(model: ResGruDogfightV4, device: torch.device, samples: int = 80_000, epochs: int = 12) -> None:
    rng = np.random.default_rng(40426)
    half = samples // 2
    obs = np.zeros((half, OBS_DIM), dtype=np.float32)
    act = np.zeros((half, ACT_DIM), dtype=np.float32)
    obs[:, 0]=rng.uniform(-0.8, 0.8, half); obs[:, 1]=rng.uniform(-0.5, 1.0, half); obs[:, 2]=np.clip(np.hypot(obs[:, 0], obs[:, 1]), 0, 1)
    obs[:, 3]=rng.uniform(0, 1, half); obs[:, 4]=rng.uniform(0.1, 1.0, half); obs[:, 5]=rng.uniform(0, 1, half)
    obs[:, 6]=rng.choice([0.0, 1.0], half); obs[:, 7]=rng.choice([0.0, 1.0], half)
    obs[:, 8]=rng.uniform(0.15, 1.35, half); obs[:, 9]=rng.uniform(0.15, 1.2, half); obs[:, 10]=rng.uniform(0.25, 1.1, half)
    has_fwd = (rng.random(half) < 0.78).astype(np.float32)
    has_tur = np.where(has_fwd < 0.5, 1.0, (rng.random(half) < 0.45).astype(np.float32))
    prim_range = rng.uniform(0.32, 1.15, half)
    obs[:, 11]=has_fwd; obs[:, 12]=has_tur; obs[:, 13]=(rng.random(half) < 0.25).astype(np.float32)
    obs[:, 14]=prim_range; obs[:, 15]=rng.uniform(0.45, 1.1, half)
    ang = rng.uniform(-math.pi, math.pi, half); dist_n = rng.uniform(0.08, 1.35, half)
    obs[:, 16]=np.sin(ang); obs[:, 17]=np.cos(ang); obs[:, 18]=dist_n
    obs[:, 19]=rng.uniform(-0.8, 0.8, half); obs[:, 20]=rng.uniform(-0.8, 0.8, half)
    la = ang + rng.normal(0, 0.18, half); obs[:, 21]=np.sin(la); obs[:, 22]=np.cos(la)
    rh = rng.uniform(-math.pi, math.pi, half); obs[:, 23]=np.sin(rh); obs[:, 24]=np.cos(rh)
    obs[:, 25]=rng.uniform(0, 1, half); obs[:, 26]=rng.uniform(0.05, 1, half); obs[:, 27]=rng.uniform(-1, 1, half)
    has_p0 = rng.random(half) < 0.5
    obs[has_p0, 34]=rng.uniform(-0.45, 0.45, has_p0.sum()); obs[has_p0, 35]=rng.uniform(0.05, 0.85, has_p0.sum())
    obs[has_p0, 36]=rng.uniform(-0.5, 0.5, has_p0.sum()); obs[has_p0, 37]=rng.uniform(-1.0, -0.35, has_p0.sum())
    obs[has_p0, 38]=rng.uniform(0.2, 1.0, has_p0.sum())
    obs[has_p0, 60]=np.clip(obs[has_p0, 34]*1.4, -1, 1); obs[has_p0, 61]=obs[has_p0, 38]
    sa = rng.uniform(-math.pi, math.pi, half); obs[:, 49]=np.sin(sa); obs[:, 50]=np.cos(sa)
    hr = rng.random(half)
    star_d = np.where(hr < 0.25, rng.uniform(0.40, 1.0, half), 0.0).astype(np.float32)
    perim_d = np.where((hr >= 0.25) & (hr < 0.50), rng.uniform(0.40, 1.0, half), 0.0).astype(np.float32)
    obs[:, 51]=star_d; obs[:, 52]=perim_d; obs[:, 53]=np.clip(obs[:, 50]*star_d - obs[:, 50]*perim_d, -1, 1)
    obs[:, 66]=np.clip(obs[:, 0]*obs[:, 49] + obs[:, 1]*obs[:, 50], -1, 1); obs[:, 67]=-obs[:, 66]
    obs[:, 54]=rng.uniform(-0.9, 0.9, half); obs[:, 56]=rng.uniform(-0.9, 0.9, half)

    de = np.arctan2(obs[:, 21], obs[:, 22]) + 0.14 * obs[:, 54] * np.clip(dist_n, 0.2, 1.0)
    p_urg = has_p0 & (obs[:, 61] > 0.55) & (np.abs(obs[:, 60]) < 0.42)
    de = np.where(p_urg, np.where(obs[:, 60] >= 0, -1.0, 1.0) * 1.18, de)
    star_esc = (star_d > 0.42) | ((star_d > 0.22) & (obs[:, 66] > 0.40))
    de = np.where(star_esc, np.arctan2(-obs[:, 49], -obs[:, 50]), de)
    per_esc = (perim_d > 0.42) | ((perim_d > 0.22) & (obs[:, 67] > 0.40))
    de = np.where(per_esc, np.arctan2(obs[:, 49], obs[:, 50]), de)
    de = (de + math.pi) % (2 * math.pi) - math.pi
    act[:, 0]=np.clip(de/0.28, -1, 1)
    tc = (dist_n < 0.16) & (obs[:, 1] > 0.4) & (~star_esc) & (~per_esc)
    act[:, 1]=np.where((np.abs(de) < 1.05) & (~tc), 1.0, 0.0)
    act[:, 2]=np.where(tc, 1.0, 0.0)
    act[:, 3]=np.where((dist_n <= prim_range*1.02) & ((has_fwd < 0.5) | (np.abs(la) < 0.28)), 1.0, 0.0)
    act[:, 4]=np.where((dist_n <= 0.95) & (np.abs(ang) < 0.95) & (obs[:, 5] > 0.05), 1.0, 0.0)
    sh = 0.5*(obs[:, 3]+obs[:, 4]); oh = 0.5*(obs[:, 25]+obs[:, 26])
    act[:, 5]=(((sh < 0.34) & (oh > sh + 0.12)) | ((obs[:, 27] < -0.35) & (sh < 0.60))).astype(np.float32)

    mo = obs.copy(); mo[:, MIRROR_OBS_IDX] = -mo[:, MIRROR_OBS_IDX]
    ma = act.copy(); ma[:, 0] = -ma[:, 0]
    X = torch.from_numpy(np.concatenate([obs, mo], axis=0)).to(device)
    Y = torch.from_numpy(np.concatenate([act, ma], axis=0)).to(device)
    opt = torch.optim.AdamW(model.parameters(), lr=2.5e-3, weight_decay=1e-4)
    hz = torch.zeros(1024, GRU_H, device=device)
    for _ in range(epochs):
        perm = torch.randperm(X.shape[0], device=device)
        for s in range(0, X.shape[0], 1024):
            idx = perm[s : s + 1024]
            lg, _ = model.step_actor(X[idx], hz[: len(idx)])
            loss = 2.0 * F.mse_loss(torch.tanh(lg[:, 0]), Y[idx, 0]) + F.binary_cross_entropy_with_logits(lg[:, 1:], Y[idx, 1:])
            opt.zero_grad(); loss.backward(); opt.step()
    with torch.no_grad():
        model.turn_log_std.fill_(-0.78)
    print(f"[BC Warm-Start v4 GRU] Done ({epochs} epochs on {X.shape[0]:,} symmetric samples)", flush=True)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--workers", type=int, default=16)
    ap.add_argument("--envs-per-worker", type=int, default=8)
    ap.add_argument("--rollout-steps", type=int, default=128)
    ap.add_argument("--total-steps", type=int, default=12_000_000)
    ap.add_argument("--lr", type=float, default=2.8e-4)
    ap.add_argument("--sym-coef", type=float, default=0.45)
    ap.add_argument("--eval-every", type=int, default=25)
    ap.add_argument("--seed", type=int, default=4046)
    ap.add_argument("--out-weights", type=str, default=str(WEIGHTS_OUT))
    args = ap.parse_args()

    assert args.rollout_steps % SEQ_LEN == 0
    torch.manual_seed(args.seed); np.random.seed(args.seed)
    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    CKPT_DIR.mkdir(parents=True, exist_ok=True)

    N = args.workers * args.envs_per_worker
    T = args.rollout_steps
    K = T // SEQ_LEN
    batch_size = N * T
    total_updates = max(1, args.total_steps // batch_size)
    print(f"[RealECS Dogfight v4 RES+GRU-16 PPO (100% REAL RETAIL)] device={device} N={N} T={T} seq={SEQ_LEN} steps={args.total_steps:,}", flush=True)

    model = ResGruDogfightV4().to(device)
    warmstart_gru_v4(model, device)
    optimizer = torch.optim.AdamW(model.parameters(), lr=args.lr, eps=1e-5, weight_decay=1e-4)

    pool = VecRealDogfightPool(args.workers, args.envs_per_worker, stage=1, seed=args.seed, flags=1)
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
    mirror_idx_t = torch.tensor(MIRROR_OBS_IDX, dtype=torch.long, device=device)

    best_score = -1.0
    env_steps = 0
    phase = 0
    try:
        for upd in range(1, total_updates + 1):
            frac = upd / total_updates
            if frac < 0.25 and phase != 1:
                phase = 1
                pool.set_stage_all(1, 0.40, 0.40, 0.20)
                print(f"[Curriculum v4] Phase 1 @ upd {upd}: Retail 1v1 (40% #33Heur, 40% Kiter/Sniper/Orbit, 20% Champ)", flush=True)
            elif 0.25 <= frac < 0.60 and phase != 2:
                phase = 2
                pool.set_stage_all(2, 0.28, 0.37, 0.35)
                print(f"[Curriculum v4] Phase 2 @ upd {upd}: Asymmetric Retail 1v1 (28% #33Heur, 37% Archetypes, 35% Champ)", flush=True)
            elif frac >= 0.60 and phase != 3:
                phase = 3
                specs = [(3 if wi % 2 == 0 else 2, 0.28, 0.37, 0.35) for wi in range(args.workers)]
                pool.set_mixed_stages(specs)
                print(f"[Curriculum v4] Phase 3 @ upd {upd}: 50% Retail 4-FFA + 50% Retail 1v1", flush=True)

            lr_now = args.lr * (0.12 + 0.88 * 0.5 * (1.0 + math.cos(math.pi * frac)))
            for pg in optimizer.param_groups: pg["lr"] = lr_now
            ent_coef = 0.0028 * (1.0 - frac) + 0.0004 * frac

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
                if len(di) > 0: ep_cnt += len(di); ep_wins += float(won[di].sum())
            roll_sec = time.perf_counter() - t0
            env_steps += batch_size

            with torch.no_grad():
                _, h_nv = model.step_actor(torch.from_numpy(obs).to(device), h_cur)
                next_val = model.value(torch.from_numpy(obs).to(device), h_nv).cpu().numpy()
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

            # Reshape into K*N continuous truncated-BPTT sequences of length SEQ_LEN!
            # [T, N, ...] -> [K, SEQ_LEN, N, ...] -> [SEQ_LEN, K*N, ...]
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
            s_h0 = torch.from_numpy(h_buf[::SEQ_LEN].reshape(K * N, GRU_H)).to(device)

            total_seqs = K * N
            mb_seqs = max(32, total_seqs // 8)
            for _ in range(3):
                perm = torch.randperm(total_seqs, device=device)
                for st in range(0, total_seqs, mb_seqs):
                    idx = perm[st : st + mb_seqs]
                    lg, h_seq = model.forward_seq(s_obs[:, idx], s_done[:, idx], s_h0[idx])
                    v_seq = model.value(s_obs[:, idx].reshape(-1, OBS_DIM), h_seq.reshape(-1, GRU_H)).reshape(SEQ_LEN, -1)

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

                    # Instantaneous mirror antisymmetry from zero hidden state (preserves real GRU memory!)
                    obs0 = s_obs[0, idx]; om0 = obs0.clone(); om0[:, mirror_idx_t] = -om0[:, mirror_idx_t]
                    hz0 = torch.zeros_like(s_h0[idx])
                    lg_o, _ = model.step_actor(obs0, hz0)
                    lg_m, _ = model.step_actor(om0, hz0)
                    sym = F.mse_loss(torch.tanh(lg_m[:, 0]), -torch.tanh(lg_o[:, 0])) + F.mse_loss(torch.sigmoid(lg_m[:, 1:]), torch.sigmoid(lg_o[:, 1:]))

                    loss = pg + 0.5 * vf - ent_coef * ent.mean() + 0.30 * dis_l + args.sym_coef * sym
                    optimizer.zero_grad(); loss.backward()
                    nn.utils.clip_grad_norm_(model.parameters(), 0.5); optimizer.step()
                    with torch.no_grad(): model.turn_log_std.clamp_(-1.55, 0.10)

            if upd % 10 == 0 or upd == 1:
                sps = batch_size / max(1e-6, roll_sec)
                print(f"upd {upd:4d}/{total_updates} | steps={env_steps/1e6:5.2f}M | sps={sps:5.0f} | ph={phase} wr={ep_wins/max(1,ep_cnt):5.1%} dmgR={dd_s/max(1e-3,dt_s):4.2f} rew={rew_buf.mean():+.4f}", flush=True)

            if upd % args.eval_every == 0 or upd == total_updates:
                ev = evaluate_suite_v4(model, device, episodes_target=64)
                pr = run_mech_probes_v4(model, device)
                score = 0.28 * ev["retail_heur"] + 0.22 * ev["retail_kiter"] + 0.28 * ev["retail_champ"] + 0.22 * min(1.0, ev["retail_4ffa"] * 2.0)
                print(
                    f"  [EVAL v4-GRU upd {upd:4d}] #33Heur={ev['retail_heur']:5.1%} ({ev['retail_heur_ratio']:.2f}x) | "
                    f"Kiter={ev['retail_kiter']:5.1%} ({ev['retail_kiter_ratio']:.2f}x) | "
                    f"vsChamp={ev['retail_champ']:5.1%} ({ev['retail_champ_ratio']:.2f}x) | "
                    f"4FFA={ev['retail_4ffa']:5.1%} | SCORE={score:.3f}",
                    flush=True,
                )
                print(
                    f"  [MECH v4-GRU upd {upd:4d}] bias={pr['aim_bias']:.3f} dodgeΔ={pr['dodge_delta']:.3f} "
                    f"corona={pr['corona_peel']:+.3f} perim={pr['perim_peel']:+.3f} memΔ={pr['mem_delta']:.3f} disGap={pr['dis_gap']:+.3f}",
                    flush=True,
                )
                meta = {
                    "arch": "res_gru_silu", "steps": int(env_steps),
                    "retailWinRateVsFollowAi": round(ev["retail_heur"], 4),
                    "retailWinRateVsKiter": round(ev["retail_kiter"], 4),
                    "retailWinRateVsV3Champion": round(ev["retail_champ"], 4),
                    "ffaWinRate": round(ev["retail_4ffa"], 4),
                    "score": round(score, 4),
                    "probes": {k: round(v, 4) for k, v in pr.items()},
                }
                torch.save({"model": model.state_dict(), "meta": meta}, CKPT_DIR / "latest.pt")
                if score > best_score:
                    best_score = score
                    torch.save({"model": model.state_dict(), "meta": meta}, CKPT_DIR / "best.pt")
                    nb = model.export_json(Path(args.out_weights), meta)
                    print(f"  *** NEW BEST v4-GRU {best_score:.3f}! Exported {args.out_weights} ({nb/1024:.1f} KB) ***", flush=True)
    finally:
        pool.close()


if __name__ == "__main__":
    main()
