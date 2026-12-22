#!/usr/bin/env python3
"""
Multi-Worker Real NovaJS ECS + GPU PyTorch PPO Trainer for Brain 2 v2 (`36 -> 64 -> 32 -> 4`).

Trains Micro-Miner & Ore Scooper DIRECTLY inside the REAL NovaJS TypeScript ECS using
REAL `AsteroidPlugin`, REAL retail EV Nova ships & asteroids, REAL 650ms scatter delay,
REAL damped magnetic tractor beam, roaming hostile threats, solar corona & outer perimeter!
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

OBS_DIM = 36
H1 = 64
H2 = 32
ACT_DIM = 4

# Exact left-right ego mirror indices for miner obs[0..35]
MIRROR_OBS_IDX = [0, 10, 13, 16, 19, 21, 24, 26, 29, 32]

REPO_ROOT = Path(__file__).resolve().parents[2]
WORKER_SCRIPT = REPO_ROOT / "tools" / "rl_dogfight" / "runs" / "miner_worker.mjs"
WEIGHTS_OUT = REPO_ROOT / "nova" / "src" / "nova_plugin" / "conquest" / "miner_mlp_weights.json"
CKPT_DIR = REPO_ROOT / "tools" / "rl_dogfight" / "checkpoints" / "real_miner_v2"


class MinerWorkerProc:
    def __init__(self, worker_path: Path, num_envs: int, seed: int, flags: int = 0):
        self.num_envs = num_envs
        self.proc = subprocess.Popen(
            ["bun", str(worker_path), "--worker"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            cwd=str(REPO_ROOT),
        )
        assert self.proc.stdin is not None and self.proc.stdout is not None
        self._send(struct.pack("<BIII", 1, num_envs, seed, flags))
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
                raise RuntimeError(f"Miner worker EOF (rc={self.proc.poll()})")
            buf.extend(chunk)
        return bytes(buf)

    def send_step(self, actions: np.ndarray) -> None:
        self._send(b"\x03" + np.ascontiguousarray(actions, dtype=np.float32).tobytes())

    def send_step_heuristic(self) -> None:
        self._send(b"\x07")

    def recv_step(self) -> Tuple[np.ndarray, np.ndarray]:
        raw = self._recv()
        arr = np.frombuffer(raw, dtype=np.float32)
        n = self.num_envs
        obs = arr[: n * OBS_DIM].reshape(n, OBS_DIM).copy()
        meta = arr[n * OBS_DIM :].reshape(n, 5).copy()
        self.obs = obs
        return obs, meta

    def reset_all(self) -> np.ndarray:
        self._send(b"\x06")
        raw = self._recv()
        self.obs = np.frombuffer(raw, dtype=np.float32).reshape(self.num_envs, OBS_DIM).copy()
        return self.obs

    def close(self) -> None:
        try:
            self._send(b"\x04")
            self.proc.wait(timeout=3)
        except Exception:
            self.proc.kill()


class VecRealMinerPool:
    def __init__(self, num_workers: int, envs_per_worker: int, seed: int, flags: int = 0):
        self.workers = [
            MinerWorkerProc(WORKER_SCRIPT, envs_per_worker, seed + i * 100_003, flags)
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

    def step_heuristic(self) -> Tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
        for w in self.workers:
            w.send_step_heuristic()
        obs_l, meta_l = [], []
        for w in self.workers:
            o, m = w.recv_step()
            obs_l.append(o)
            meta_l.append(m)
        obs = np.concatenate(obs_l, axis=0)
        meta = np.concatenate(meta_l, axis=0)
        return obs, meta[:, 0], meta[:, 1], meta[:, 2], meta[:, 3], meta[:, 4]

    def reset_all(self) -> np.ndarray:
        return np.concatenate([w.reset_all() for w in self.workers], axis=0)

    def close(self) -> None:
        for w in self.workers:
            w.close()


def ortho_init(layer: nn.Linear, gain: float = 1.0) -> nn.Linear:
    nn.init.orthogonal_(layer.weight, gain=gain)
    nn.init.zeros_(layer.bias)
    return layer


class MinerActorCritic(nn.Module):
    """Matches miner_mlp.ts (`36 -> 64 -> 32 -> 4`) bit-for-bit."""

    def __init__(self) -> None:
        super().__init__()
        self.fc1 = ortho_init(nn.Linear(OBS_DIM, H1), gain=1.0)
        self.fc2 = ortho_init(nn.Linear(H1, H2), gain=1.0)
        self.fc3 = ortho_init(nn.Linear(H2, ACT_DIM), gain=0.05)
        with torch.no_grad():
            self.fc3.bias.copy_(torch.tensor([0.0, 0.4, -1.5, 0.2]))
        self.turn_log_std = nn.Parameter(torch.tensor([-0.35]))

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
        return self.fc3(h2), h1, h2

    def value(self, obs: torch.Tensor) -> torch.Tensor:
        return self.v_net(obs).squeeze(-1)

    @torch.no_grad()
    def act_stochastic(self, obs: torch.Tensor) -> Tuple[torch.Tensor, torch.Tensor, torch.Tensor, torch.Tensor]:
        logits, _, _ = self.actor_forward(obs)
        val = self.value(obs)
        turn_mean = torch.tanh(logits[:, 0])
        turn_std = torch.exp(self.turn_log_std.clamp(-2.0, 0.2))
        d_turn = torch.distributions.Normal(turn_mean, turn_std)
        a_turn = d_turn.sample()
        d_bern = torch.distributions.Bernoulli(logits=logits[:, 1:])
        a_bern = d_bern.sample()
        lp = d_turn.log_prob(a_turn) + d_bern.log_prob(a_bern).sum(dim=-1)
        raw = torch.cat([a_turn.unsqueeze(-1), a_bern], dim=-1)
        env_a = torch.cat([a_turn.clamp(-1.0, 1.0).unsqueeze(-1), a_bern], dim=-1)
        return env_a, raw, lp, val

    @torch.no_grad()
    def act_deterministic(self, obs: torch.Tensor) -> torch.Tensor:
        logits, _, _ = self.actor_forward(obs)
        return torch.cat([torch.tanh(logits[:, 0:1]), torch.sigmoid(logits[:, 1:])], dim=-1)

    def evaluate_actions(self, obs: torch.Tensor, raw_act: torch.Tensor) -> Tuple[torch.Tensor, torch.Tensor, torch.Tensor]:
        logits, _, _ = self.actor_forward(obs)
        val = self.value(obs)
        turn_mean = torch.tanh(logits[:, 0])
        turn_std = torch.exp(self.turn_log_std.clamp(-2.0, 0.2))
        d_turn = torch.distributions.Normal(turn_mean, turn_std)
        d_bern = torch.distributions.Bernoulli(logits=logits[:, 1:])
        lp = d_turn.log_prob(raw_act[:, 0]) + d_bern.log_prob(raw_act[:, 1:]).sum(dim=-1)
        ent = d_turn.entropy() + d_bern.entropy().sum(dim=-1)
        return lp, ent, val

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


@torch.no_grad()
def eval_miner(model: MinerActorCritic, device: torch.device, workers: int = 4, envs: int = 8) -> Dict[str, float]:
    model.eval()
    # Evaluate RL and Heuristic on identical seeds in retail ECS!
    pool_rl = VecRealMinerPool(workers, envs, seed=777_000, flags=1)
    obs = pool_rl.get_obs()
    rl_tons = 0.0; rl_rocks = 0.0; rl_haz = 0.0
    EVAL_STEPS = 400  # 20s per env * 32 envs = 640s total
    for _ in range(EVAL_STEPS):
        act = model.act_deterministic(torch.from_numpy(obs).to(device)).cpu().numpy()
        obs, _, _, tg, rk, hz = pool_rl.step(act)
        rl_tons += float(tg.sum()); rl_rocks += float(rk.sum()); rl_haz += float(hz.sum())
    pool_rl.close()

    pool_h = VecRealMinerPool(workers, envs, seed=777_000, flags=1)
    h_tons = 0.0; h_rocks = 0.0; h_haz = 0.0
    for _ in range(EVAL_STEPS):
        _, _, _, tg, rk, hz = pool_h.step_heuristic()
        h_tons += float(tg.sum()); h_rocks += float(rk.sum()); h_haz += float(hz.sum())
    pool_h.close()

    total_min = (workers * envs * EVAL_STEPS * 0.05) / 60.0
    model.train()
    return {
        "rl_tons_per_min": rl_tons / total_min,
        "rl_rocks_per_min": rl_rocks / total_min,
        "rl_haz_pct": 100.0 * rl_haz / (workers * envs * EVAL_STEPS),
        "heur_tons_per_min": h_tons / total_min,
        "heur_rocks_per_min": h_rocks / total_min,
    }


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--workers", type=int, default=16)
    ap.add_argument("--envs-per-worker", type=int, default=8)
    ap.add_argument("--rollout-steps", type=int, default=128)
    ap.add_argument("--total-steps", type=int, default=6_000_000)
    ap.add_argument("--lr", type=float, default=3e-4)
    ap.add_argument("--eval-every", type=int, default=20)
    ap.add_argument("--seed", type=int, default=3026)
    ap.add_argument("--out-weights", type=str, default=str(WEIGHTS_OUT))
    args = ap.parse_args()

    torch.manual_seed(args.seed)
    np.random.seed(args.seed)
    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    CKPT_DIR.mkdir(parents=True, exist_ok=True)

    N = args.workers * args.envs_per_worker
    T = args.rollout_steps
    batch_size = N * T
    total_updates = max(1, args.total_steps // batch_size)
    print(f"[RealECS Miner PPO v2] device={device} workers={args.workers}x{args.envs_per_worker}={N} total_steps={args.total_steps:,}", flush=True)

    model = MinerActorCritic().to(device)
    optimizer = torch.optim.Adam(model.parameters(), lr=args.lr, eps=1e-5)
    pool = VecRealMinerPool(args.workers, args.envs_per_worker, seed=args.seed, flags=0)
    obs = pool.get_obs()

    obs_buf = np.zeros((T, N, OBS_DIM), dtype=np.float32)
    act_buf = np.zeros((T, N, ACT_DIM), dtype=np.float32)
    lp_buf = np.zeros((T, N), dtype=np.float32)
    rew_buf = np.zeros((T, N), dtype=np.float32)
    done_buf = np.zeros((T, N), dtype=np.float32)
    val_buf = np.zeros((T, N), dtype=np.float32)
    mirror_idx_t = torch.tensor(MIRROR_OBS_IDX, dtype=torch.long, device=device)

    best_tpm = -1.0
    env_steps = 0
    try:
        for upd in range(1, total_updates + 1):
            frac = upd / total_updates
            for pg in optimizer.param_groups:
                pg["lr"] = args.lr * max(0.12, 1.0 - 0.88 * frac)
            ent_coef = 0.008 * (1.0 - frac) + 0.0015 * frac

            t0 = time.perf_counter()
            tons_s = 0.0; rocks_s = 0.0
            for t in range(T):
                obs_buf[t] = obs
                env_a, raw_a, lp, val = model.act_stochastic(torch.from_numpy(obs).to(device))
                act_buf[t] = raw_a.cpu().numpy()
                lp_buf[t] = lp.cpu().numpy()
                val_buf[t] = val.cpu().numpy()
                obs, rew, done, tg, rk, _ = pool.step(env_a.cpu().numpy())
                rew_buf[t] = rew
                done_buf[t] = done
                tons_s += float(tg.sum()); rocks_s += float(rk.sum())
            roll_sec = time.perf_counter() - t0
            env_steps += batch_size

            with torch.no_grad():
                nv = model.value(torch.from_numpy(obs).to(device)).cpu().numpy()
            adv_buf = np.zeros((T, N), dtype=np.float32)
            gae = np.zeros(N, dtype=np.float32)
            for t in range(T - 1, -1, -1):
                nt = 1.0 - done_buf[t]
                nxt = nv if t == T - 1 else val_buf[t + 1]
                delta = rew_buf[t] + 0.99 * nxt * nt - val_buf[t]
                gae = delta + 0.99 * 0.95 * nt * gae
                adv_buf[t] = gae
            ret_buf = adv_buf + val_buf

            b_obs = torch.from_numpy(obs_buf.reshape(-1, OBS_DIM)).to(device)
            b_act = torch.from_numpy(act_buf.reshape(-1, ACT_DIM)).to(device)
            b_lp = torch.from_numpy(lp_buf.reshape(-1)).to(device)
            b_adv = torch.from_numpy(adv_buf.reshape(-1)).to(device)
            b_ret = torch.from_numpy(ret_buf.reshape(-1)).to(device)

            m_obs = b_obs.clone(); m_obs[:, mirror_idx_t] = -m_obs[:, mirror_idx_t]
            m_act = b_act.clone(); m_act[:, 0] = -m_act[:, 0]
            with torch.no_grad():
                m_lp, _, _ = model.evaluate_actions(m_obs, m_act)

            all_obs = torch.cat([b_obs, m_obs], dim=0)
            all_act = torch.cat([b_act, m_act], dim=0)
            all_lp = torch.cat([b_lp, m_lp], dim=0)
            all_adv = torch.cat([b_adv, b_adv], dim=0)
            all_adv = (all_adv - all_adv.mean()) / (all_adv.std() + 1e-8)
            all_ret = torch.cat([b_ret, b_ret], dim=0)

            tot = all_obs.shape[0]
            mb = tot // 8
            for _ in range(4):
                perm = torch.randperm(tot, device=device)
                for s in range(0, tot, mb):
                    idx = perm[s : s + mb]
                    nlp, ent, nval = model.evaluate_actions(all_obs[idx], all_act[idx])
                    ratio = torch.exp(nlp - all_lp[idx])
                    adv_i = all_adv[idx]
                    pg = torch.max(-adv_i * ratio, -adv_i * ratio.clamp(0.8, 1.2)).mean()
                    vf = 0.5 * F.mse_loss(nval, all_ret[idx])
                    loss = pg + 0.5 * vf - ent_coef * ent.mean()
                    optimizer.zero_grad()
                    loss.backward()
                    nn.utils.clip_grad_norm_(model.parameters(), 0.5)
                    optimizer.step()

            if upd % 5 == 0 or upd == 1:
                min_s = (batch_size * 0.05) / 60.0
                print(
                    f"upd {upd:4d}/{total_updates} | steps={env_steps/1e6:4.2f}M | sps={batch_size/roll_sec:5.0f} | "
                    f"ore={tons_s/min_s:5.1f} t/m | rocks={rocks_s/min_s:4.1f}/m | rew={rew_buf.mean():+.4f}",
                    flush=True,
                )

            if upd % args.eval_every == 0 or upd == total_updates:
                ev = eval_miner(model, device)
                print(
                    f"  [EVAL upd {upd:4d}] RL={ev['rl_tons_per_min']:5.1f} t/m ({ev['rl_rocks_per_min']:4.1f} rocks/m, haz={ev['rl_haz_pct']:.2f}%) "
                    f"vs Heur={ev['heur_tons_per_min']:5.1f} t/m ({ev['heur_rocks_per_min']:4.1f} rocks/m) "
                    f"ratio={ev['rl_tons_per_min']/max(0.1, ev['heur_tons_per_min']):.2f}x",
                    flush=True,
                )
                meta = {
                    "steps": int(env_steps),
                    "meanOrePerMin": round(ev["rl_tons_per_min"], 2),
                    "meanRocksPerMin": round(ev["rl_rocks_per_min"], 2),
                    "heurOrePerMin": round(ev["heur_tons_per_min"], 2),
                }
                if ev["rl_tons_per_min"] > best_tpm:
                    best_tpm = ev["rl_tons_per_min"]
                    torch.save({"model": model.state_dict(), "meta": meta}, CKPT_DIR / "best.pt")
                    nb = model.export_json(Path(args.out_weights), meta)
                    print(f"  *** NEW BEST MINER {best_tpm:.1f} t/m! Exported {args.out_weights} ({nb/1024:.1f} KB) ***", flush=True)
    finally:
        pool.close()


if __name__ == "__main__":
    main()
