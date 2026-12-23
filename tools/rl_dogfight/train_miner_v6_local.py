#!/usr/bin/env python3
"""
Phase 1 Quick Update for Brain 2: `Miner v6` (`attn_deepsets_miner_v5` resumed on `858cc560`).

Resumes `real_miner_v5_local/best.pt` inside the NEW `858cc560` real-retail physics:
  - `flags = 1 | 2 | 4`: REAL streaking comets (`isComet`, 155-195 u/s, `$9.5k/t Superconducting Lattice`,
    no fragmenting), solar-slingshot clusters (`isSwarm`) curved by `MegaSystemPlugin` inverse-square
    solar gravity, AND ship solar gravity inside `850u`!
  - Adds direct `$/min` value bonus on top of the existing real-ECS mining reward so Brain 2 learns
    to intercept high-value comets & slingshot clusters without sacrificing belt throughput (`t/m`)!
"""

import argparse
import copy
import json
import math
import os
import struct
import subprocess
import sys
import time
from pathlib import Path

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F

sys.path.insert(0, str(Path(__file__).resolve().parent))
from train_miner_v5_local import (
    AttnDeepSetsMinerV5,
    MIRROR_V5_IDX,
    V5_OBS_DIM,
    WORKER_SCRIPT,
)
from train_real_miner_v3 import ACT_DIM

REPO_ROOT = Path(__file__).resolve().parents[2]
INIT_CKPT = REPO_ROOT / "tools" / "rl_dogfight" / "checkpoints" / "real_miner_v5_local" / "best.pt"
CKPT_DIR = REPO_ROOT / "tools" / "rl_dogfight" / "checkpoints" / "real_miner_v6_local"
DEFAULT_OUT = REPO_ROOT / "tools" / "rl_dogfight" / "runs" / "v6_miner_retail.json"


class _MinerV6Worker:
    def __init__(self, script: Path, num_envs: int, seed: int, flags: int = 1 | 2 | 4) -> None:
        self.num_envs = num_envs
        self.proc = subprocess.Popen(
            ["bun", str(script), "--worker"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            cwd=str(REPO_ROOT),
        )
        assert self.proc.stdin and self.proc.stdout
        self._send(struct.pack("<BIII", 1, num_envs, seed, flags))
        self.obs = np.frombuffer(self._recv(), dtype=np.float32).reshape(num_envs, V5_OBS_DIM).copy()

    def _send(self, payload: bytes) -> None:
        assert self.proc.stdin
        self.proc.stdin.write(struct.pack("<I", len(payload)) + payload)
        self.proc.stdin.flush()

    def _recv(self) -> bytes:
        assert self.proc.stdout
        hdr = self.proc.stdout.read(4)
        if len(hdr) < 4:
            raise RuntimeError("miner v6 worker EOF")
        ln = struct.unpack("<I", hdr)[0]
        chunks = []
        rem = ln
        while rem > 0:
            c = self.proc.stdout.read(rem)
            if not c:
                raise RuntimeError("miner v6 worker short read")
            chunks.append(c); rem -= len(c)
        return b"".join(chunks)

    def send_step(self, actions: np.ndarray) -> None:
        self._send(b"\x03" + np.ascontiguousarray(actions, dtype=np.float32).tobytes())

    def send_heur(self) -> None:
        self._send(b"\x07")

    def recv_step(self):
        arr = np.frombuffer(self._recv(), dtype=np.float32)
        n = self.num_envs
        obs = arr[: n * V5_OBS_DIM].reshape(n, V5_OBS_DIM).copy()
        meta = arr[n * V5_OBS_DIM :].reshape(n, 6).copy()
        return obs, meta[:, 0], meta[:, 1], meta[:, 2], meta[:, 3], meta[:, 4], meta[:, 5]

    def close(self) -> None:
        try:
            self._send(b"\x04")
        except Exception:
            pass
        try:
            self.proc.terminate()
            self.proc.wait(timeout=3)
        except Exception:
            pass


class VecMinerV6Pool:
    def __init__(self, workers: int, epw: int, seed: int, flags: int = 1 | 2 | 4) -> None:
        self.workers = [_MinerV6Worker(WORKER_SCRIPT, epw, seed + i * 100_003, flags) for i in range(workers)]
        self.total_envs = workers * epw
        self.epw = epw

    def get_obs(self) -> np.ndarray:
        return np.concatenate([w.obs for w in self.workers], axis=0)

    def step(self, actions: np.ndarray):
        for i, w in enumerate(self.workers):
            w.send_step(actions[i * self.epw : (i + 1) * self.epw])
        parts = [w.recv_step() for w in self.workers]
        return tuple(np.concatenate([p[k] for p in parts], axis=0) for k in range(7))

    def step_heur(self):
        for w in self.workers:
            w.send_heur()
        parts = [w.recv_step() for w in self.workers]
        return tuple(np.concatenate([p[k] for p in parts], axis=0) for k in range(7))

    def close(self) -> None:
        for w in self.workers:
            w.close()


def eval_miner_v6(model, device, workers: int = 8, epw: int = 16, steps: int = 500, seed: int = 920_000):
    pool = VecMinerV6Pool(workers, epw, seed=seed)
    obs = pool.get_obs()
    tons = rocks = haz = creds = 0.0
    try:
        for _ in range(steps):
            with torch.no_grad():
                a = model.act_deterministic(torch.from_numpy(obs).to(device)).cpu().numpy()
            obs, _, _, tg, rs, hz, cg = pool.step(a)
            tons += float(tg.sum()); rocks += float(rs.sum()); haz += float(hz.sum()); creds += float(cg.sum())
    finally:
        pool.close()
    tot_env_min = (workers * epw * steps * 0.05) / 60.0
    tot_steps = workers * epw * steps
    return {
        "tpm": tons / tot_env_min,
        "cpm": creds / tot_env_min,
        "rpm": rocks / tot_env_min,
        "haz": haz / tot_steps,
    }


def main() -> None:
    os.environ["NOVA_REQUIRE_RETAIL"] = "1"
    ap = argparse.ArgumentParser()
    ap.add_argument("--workers", type=int, default=8)
    ap.add_argument("--epw", type=int, default=16)
    ap.add_argument("--rollout-steps", type=int, default=128)
    ap.add_argument("--updates", type=int, default=120)
    ap.add_argument("--lr", type=float, default=1.4e-4)
    ap.add_argument("--kl-coef", type=float, default=0.02)
    ap.add_argument("--sym-coef", type=float, default=0.45)
    ap.add_argument("--eval-every", type=int, default=20)
    ap.add_argument("--seed", type=int, default=66021)
    ap.add_argument("--out-weights", type=str, default=str(DEFAULT_OUT))
    args = ap.parse_args()

    torch.manual_seed(args.seed); np.random.seed(args.seed)
    device = torch.device("mps" if torch.backends.mps.is_available() else "cpu")
    CKPT_DIR.mkdir(parents=True, exist_ok=True)
    N = args.workers * args.epw; T = args.rollout_steps; batch_size = N * T

    model = AttnDeepSetsMinerV5().to(device)
    ck = torch.load(INIT_CKPT, map_location=device)
    model.load_state_dict(ck["model"])
    base_steps = int(ck.get("meta", {}).get("steps", 0))
    anchor = copy.deepcopy(model).eval()
    for p in anchor.parameters(): p.requires_grad_(False)

    print(f"[Miner v6 Comets+Slingshot LOCAL] device={device} {args.workers}x{args.epw}={N} +{args.updates} upd", flush=True)
    ev0 = eval_miner_v6(model, device)
    best_sc = ev0["cpm"] / 1000.0 + ev0["tpm"] * 1.5 - ev0["haz"] * 600.0
    print(f"  [BASE v5] {ev0['tpm']:6.2f} t/m | ${ev0['cpm']/1e3:6.1f}k/m | {ev0['rpm']:5.2f} r/m | haz={ev0['haz']:5.2%} | sc={best_sc:.1f}", flush=True)

    opt = torch.optim.AdamW(model.parameters(), lr=args.lr, eps=1e-5, weight_decay=1e-4)
    pool = VecMinerV6Pool(args.workers, args.epw, seed=args.seed)
    obs = pool.get_obs()
    mirror_idx = torch.tensor(MIRROR_V5_IDX, dtype=torch.long, device=device)

    obs_buf = np.zeros((T, N, V5_OBS_DIM), dtype=np.float32)
    act_buf = np.zeros((T, N, ACT_DIM), dtype=np.float32)
    lp_buf = np.zeros((T, N), dtype=np.float32)
    rew_buf = np.zeros((T, N), dtype=np.float32)
    done_buf = np.zeros((T, N), dtype=np.float32)
    val_buf = np.zeros((T, N), dtype=np.float32)
    env_steps = 0

    try:
        for upd in range(1, args.updates + 1):
            frac = upd / args.updates
            lr_now = args.lr * (0.12 + 0.88 * 0.5 * (1.0 + math.cos(math.pi * frac)))
            for pg in opt.param_groups: pg["lr"] = lr_now
            ent_coef = 0.004 * (1.0 - frac) + 0.0008 * frac

            t0 = time.perf_counter()
            tons_s = creds_s = rocks_s = haz_s = 0.0
            for t in range(T):
                obs_buf[t] = obs
                with torch.no_grad():
                    ot = torch.from_numpy(obs).to(device)
                    env_a, raw_a, lp, val = model.act_stochastic(ot)
                act_buf[t] = raw_a.cpu().numpy(); lp_buf[t] = lp.cpu().numpy(); val_buf[t] = val.cpu().numpy()
                obs, rew, done, tg, rs, hz, cg = pool.step(env_a.cpu().numpy())
                # Extra $/min signal: reward high-value comet lattice ($9.5k/t) smoothly!
                rew_buf[t] = rew + np.clip(cg / 12_000.0, 0.0, 6.0)
                done_buf[t] = done
                tons_s += float(tg.sum()); creds_s += float(cg.sum()); rocks_s += float(rs.sum()); haz_s += float(hz.sum())
            roll_sec = time.perf_counter() - t0
            env_steps += batch_size

            with torch.no_grad():
                nv = model.value(torch.from_numpy(obs).to(device)).cpu().numpy()
            adv = np.zeros((T, N), dtype=np.float32)
            gae = np.zeros(N, dtype=np.float32)
            for t in range(T - 1, -1, -1):
                nt = 1.0 - done_buf[t]
                nv_t = nv if t == T - 1 else val_buf[t + 1]
                gae = (rew_buf[t] + 0.99 * nv_t * nt - val_buf[t]) + 0.99 * 0.95 * nt * gae
                adv[t] = gae
            ret = adv + val_buf

            b_obs = torch.from_numpy(obs_buf.reshape(batch_size, V5_OBS_DIM)).to(device)
            b_act = torch.from_numpy(act_buf.reshape(batch_size, ACT_DIM)).to(device)
            b_lp = torch.from_numpy(lp_buf.reshape(batch_size)).to(device)
            b_adv = torch.from_numpy(adv.reshape(batch_size)).to(device)
            b_ret = torch.from_numpy(ret.reshape(batch_size)).to(device)
            b_adv = (b_adv - b_adv.mean()) / (b_adv.std() + 1e-8)

            mb = 1024
            for _ in range(4):
                perm = torch.randperm(batch_size, device=device)
                for s in range(0, batch_size, mb):
                    idx = perm[s : s + mb]
                    oi, ai, lpi, advi, reti = b_obs[idx], b_act[idx], b_lp[idx], b_adv[idx], b_ret[idx]
                    nlp, ent, val = model.evaluate_actions(oi, ai)
                    ratio = torch.exp(nlp - lpi)
                    pg = torch.max(-advi * ratio, -advi * ratio.clamp(0.8, 1.2)).mean()
                    vf = 0.5 * F.mse_loss(val, reti)
                    # Left-right mirror symmetry loss on turn mean & logits
                    m_oi = oi.clone(); m_oi[:, mirror_idx] = -m_oi[:, mirror_idx]
                    lg, _ = model.actor_forward(oi)
                    m_lg, _ = model.actor_forward(m_oi)
                    sym = F.mse_loss(torch.tanh(lg[:, 0]), -torch.tanh(m_lg[:, 0])) + F.mse_loss(lg[:, 1:], m_lg[:, 1:])
                    # Gentle KL anchor to Miner v5
                    with torch.no_grad():
                        a_lg, _ = anchor.actor_forward(oi)
                    kl = F.mse_loss(torch.tanh(lg[:, 0]), torch.tanh(a_lg[:, 0])) + F.mse_loss(lg[:, 1:], a_lg[:, 1:])
                    loss = pg + 0.5 * vf - ent_coef * ent.mean() + args.sym_coef * sym + args.kl_coef * kl
                    opt.zero_grad(); loss.backward(); nn.utils.clip_grad_norm_(model.parameters(), 0.5); opt.step()

            if upd % 10 == 0 or upd == 1:
                emin = (batch_size * 0.05) / 60.0
                print(f"upd {upd:3d}/{args.updates} ({roll_sec:4.1f}s, {int(batch_size/roll_sec)} sps) | {tons_s/emin:6.2f} t/m | ${creds_s/emin/1e3:6.1f}k/m | haz={haz_s/batch_size:5.2%}", flush=True)

            if upd % args.eval_every == 0 or upd == args.updates:
                ev = eval_miner_v6(model, device)
                sc = ev["cpm"] / 1000.0 + ev["tpm"] * 1.5 - ev["haz"] * 600.0
                tag = ""
                if sc > best_sc:
                    best_sc = sc
                    meta = {"arch": "attn_deepsets_miner_v5", "steps": base_steps + env_steps, "tpm": round(ev["tpm"], 2), "cpm": round(ev["cpm"], 0)}
                    torch.save({"model": model.state_dict(), "meta": meta}, CKPT_DIR / "best.pt")
                    sz = model.export_json(Path(args.out_weights), meta)
                    tag = f" *** NEW BEST ({sz/1024:.1f} KB) ***"
                print(f"  [EVAL upd {upd:3d}] {ev['tpm']:6.2f} t/m | ${ev['cpm']/1e3:6.1f}k/m | {ev['rpm']:5.2f} r/m | haz={ev['haz']:5.2%} | sc={sc:.1f}{tag}", flush=True)
    finally:
        pool.close()


if __name__ == "__main__":
    main()
