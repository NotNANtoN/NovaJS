#!/usr/bin/env python3
"""
Local 100%-Real-Retail PPO Trainer for Brain 2 `Miner v5` (`arch: 'attn_deepsets_miner_v5'`).

Brings the exact winning `v6 Attn-DeepSets` architecture breakthrough to asteroid mining:
  - Core `44` floats (exact reuse of production `buildMinerObservation`!)
  - Top `6` nearby asteroids (`6 x 6`: ego `rx, ry, rvx, rvy, hpRatio, inRange`)
    -> `a1(6->12, SiLU) -> a2(12->12, SiLU)` + learned softmax attention `aa(12->1)` + max pool (`24` floats)
  - Top `6` floating ore chunks within `1,200u` (`6 x 6`: ego `rx, ry, rvx, rvy, valSignedReady, distNorm`)
    -> `o1(6->12, SiLU) -> o2(12->12, SiLU)` + learned softmax attention `oa(12->1)` + max pool (`24` floats)
  - Trunk: `92 -> 64 (RMSNorm+SiLU) -> Res(64) -> 4 + LinearSkip(44->4)` (~11,054 params, ~15 KB int8 JSON!)

Directly benchmarked on the EXACT same 64-env real-retail suite against production `Miner v3` (`143.66 t/m`)!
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

sys.path.insert(0, str(Path(__file__).resolve().parent))
from train_real_miner_v3 import (
    ACT_DIM,
    MIRROR_OBS_IDX,
    OBS_DIM as CORE_DIM,
    RES_H,
    ResMinerActorCriticV3,
)
from train_miner_v35_local import load_v3_actor_from_json
from train_miner_v4_local import eval_miner_large

REPO_ROOT = Path(__file__).resolve().parents[2]
WORKER_SCRIPT = REPO_ROOT / "tools" / "rl_dogfight" / "runs" / "miner_worker.mjs"
PROD_MINER = REPO_ROOT / "nova" / "src" / "nova_plugin" / "conquest" / "miner_mlp_weights.json"
DEFAULT_OUT = REPO_ROOT / "tools" / "rl_dogfight" / "runs" / "v5_miner_retail.json"
CKPT_DIR = REPO_ROOT / "tools" / "rl_dogfight" / "checkpoints" / "real_miner_v5_local"

MAX_ASTS = 6
AST_DIM = 6
MAX_ORES = 6
ORE_DIM = 6
AST_CNT_OFF = CORE_DIM                  # 44
AST_DATA_OFF = CORE_DIM + 1             # 45..80
ORE_CNT_OFF = AST_DATA_OFF + MAX_ASTS * AST_DIM  # 81
ORE_DATA_OFF = ORE_CNT_OFF + 1          # 82..117
V5_OBS_DIM = ORE_DATA_OFF + MAX_ORES * ORE_DIM   # 118

SET_H = 12
SET_OUT = 12
TRUNK_IN = CORE_DIM + SET_OUT * 4       # 92

MIRROR_V5_IDX = (
    list(MIRROR_OBS_IDX)
    + [AST_DATA_OFF + k * AST_DIM + j for k in range(MAX_ASTS) for j in (0, 2)]
    + [ORE_DATA_OFF + k * ORE_DIM + j for k in range(MAX_ORES) for j in (0, 2)]
)


def ortho_init(layer: nn.Linear, gain: float = 1.0) -> nn.Linear:
    nn.init.orthogonal_(layer.weight, gain=gain)
    if layer.bias is not None:
        nn.init.zeros_(layer.bias)
    return layer


def rms_norm_silu(x: torch.Tensor, eps: float = 1e-5) -> torch.Tensor:
    return F.silu(x * torch.rsqrt(x.pow(2).mean(dim=-1, keepdim=True) + eps))


class _MinerV5Worker:
    def __init__(self, script: Path, num_envs: int, seed: int, flags: int = 1 | 2) -> None:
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
            raise RuntimeError("miner v5 worker EOF")
        ln = struct.unpack("<I", hdr)[0]
        chunks = []
        rem = ln
        while rem > 0:
            c = self.proc.stdout.read(rem)
            if not c:
                raise RuntimeError("miner v5 worker short read")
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
        meta = arr[n * V5_OBS_DIM :].reshape(n, 5).copy()
        return obs, meta[:, 0], meta[:, 1], meta[:, 2], meta[:, 3], meta[:, 4]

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


class VecMinerV5Pool:
    def __init__(self, workers: int, envs_per_worker: int, seed: int, flags: int = 1 | 2) -> None:
        self.workers = [
            _MinerV5Worker(WORKER_SCRIPT, envs_per_worker, seed + i * 100_003, flags)
            for i in range(workers)
        ]
        self.total_envs = workers * envs_per_worker
        self.epw = envs_per_worker

    def get_obs(self) -> np.ndarray:
        return np.concatenate([w.obs for w in self.workers], axis=0)

    def step(self, actions: np.ndarray):
        for i, w in enumerate(self.workers):
            w.send_step(actions[i * self.epw : (i + 1) * self.epw])
        parts = [w.recv_step() for w in self.workers]
        return tuple(np.concatenate([p[k] for p in parts], axis=0) for k in range(6))

    def step_heuristic(self):
        for w in self.workers:
            w.send_heur()
        parts = [w.recv_step() for w in self.workers]
        return tuple(np.concatenate([p[k] for p in parts], axis=0) for k in range(6))

    def close(self) -> None:
        for w in self.workers:
            w.close()


class AttnDeepSetsMinerV5(nn.Module):
    def __init__(self) -> None:
        super().__init__()
        self.a1 = ortho_init(nn.Linear(AST_DIM, SET_H), 1.0)
        self.a2 = ortho_init(nn.Linear(SET_H, SET_OUT), 0.9)
        self.aa = ortho_init(nn.Linear(SET_OUT, 1), 0.35)
        self.o1 = ortho_init(nn.Linear(ORE_DIM, SET_H), 1.0)
        self.o2 = ortho_init(nn.Linear(SET_H, SET_OUT), 0.9)
        self.oa = ortho_init(nn.Linear(SET_OUT, 1), 0.35)

        self.fc1 = ortho_init(nn.Linear(TRUNK_IN, RES_H), 1.0)
        self.fc2 = ortho_init(nn.Linear(RES_H, RES_H), 0.7)
        self.fc3 = ortho_init(nn.Linear(RES_H, ACT_DIM), 0.05)
        self.fc_skip = ortho_init(nn.Linear(CORE_DIM, ACT_DIM, bias=False), 0.02)
        self.turn_log_std = nn.Parameter(torch.tensor([-0.90]))

        self.v_in = ortho_init(nn.Linear(TRUNK_IN, 128), 1.0)
        self.v_r1 = ortho_init(nn.Linear(128, 128), 0.7)
        self.v_out = ortho_init(nn.Linear(128, 1), 0.5)

    def encode_trunk(self, obs: torch.Tensor) -> torch.Tensor:
        core = obs[:, :CORE_DIM]
        B = obs.shape[0]
        a_cnt = obs[:, AST_CNT_OFF].clamp(0, MAX_ASTS).long()
        asts = obs[:, AST_DATA_OFF : AST_DATA_OFF + MAX_ASTS * AST_DIM].view(B, MAX_ASTS, AST_DIM)
        a_msk = torch.arange(MAX_ASTS, device=obs.device).unsqueeze(0) < a_cnt.unsqueeze(1)
        a_emb = F.silu(self.a2(F.silu(self.a1(asts))))
        a_any = (a_cnt > 0).unsqueeze(1).float()
        a_max = a_emb.masked_fill(~a_msk.unsqueeze(-1), -1e9).max(dim=1).values * a_any
        a_w = torch.softmax(self.aa(a_emb).squeeze(-1).masked_fill(~a_msk, -1e9), dim=1) * a_msk.float()
        a_attn = (a_emb * a_w.unsqueeze(-1)).sum(dim=1) * a_any

        o_cnt = obs[:, ORE_CNT_OFF].clamp(0, MAX_ORES).long()
        ores = obs[:, ORE_DATA_OFF : ORE_DATA_OFF + MAX_ORES * ORE_DIM].view(B, MAX_ORES, ORE_DIM)
        o_msk = torch.arange(MAX_ORES, device=obs.device).unsqueeze(0) < o_cnt.unsqueeze(1)
        o_emb = F.silu(self.o2(F.silu(self.o1(ores))))
        o_any = (o_cnt > 0).unsqueeze(1).float()
        o_max = o_emb.masked_fill(~o_msk.unsqueeze(-1), -1e9).max(dim=1).values * o_any
        o_w = torch.softmax(self.oa(o_emb).squeeze(-1).masked_fill(~o_msk, -1e9), dim=1) * o_msk.float()
        o_attn = (o_emb * o_w.unsqueeze(-1)).sum(dim=1) * o_any

        return torch.cat([core, a_max, a_attn, o_max, o_attn], dim=-1)

    def actor_forward(self, obs: torch.Tensor):
        z = self.encode_trunk(obs)
        h1 = rms_norm_silu(self.fc1(z))
        h2 = h1 + rms_norm_silu(self.fc2(h1))
        lg = self.fc3(h2) + self.fc_skip(obs[:, :CORE_DIM])
        return lg, z

    def value_from_z(self, z: torch.Tensor) -> torch.Tensor:
        v0 = rms_norm_silu(self.v_in(z.detach()))
        v1 = v0 + rms_norm_silu(self.v_r1(v0))
        return self.v_out(v1).squeeze(-1)

    def value(self, obs: torch.Tensor) -> torch.Tensor:
        return self.value_from_z(self.encode_trunk(obs))

    @torch.no_grad()
    def act_stochastic(self, obs: torch.Tensor):
        lg, z = self.actor_forward(obs)
        val = self.value_from_z(z)
        dt = torch.distributions.Normal(torch.tanh(lg[:, 0]), torch.exp(self.turn_log_std.clamp(-1.80, -0.20)))
        at = dt.sample()
        db = torch.distributions.Bernoulli(logits=lg[:, 1:])
        ab = db.sample()
        lp = dt.log_prob(at) + db.log_prob(ab).sum(dim=-1)
        raw = torch.cat([at.unsqueeze(-1), ab], dim=-1)
        env_a = torch.cat([at.clamp(-1.0, 1.0).unsqueeze(-1), ab], dim=-1)
        return env_a, raw, lp, val

    def evaluate_actions(self, obs: torch.Tensor, raw_a: torch.Tensor):
        lg, z = self.actor_forward(obs)
        val = self.value_from_z(z)
        dt = torch.distributions.Normal(torch.tanh(lg[:, 0]), torch.exp(self.turn_log_std.clamp(-1.80, -0.20)))
        db = torch.distributions.Bernoulli(logits=lg[:, 1:])
        lp = dt.log_prob(raw_a[:, 0]) + db.log_prob(raw_a[:, 1:]).sum(dim=-1)
        ent = dt.entropy() + db.entropy().sum(dim=-1)
        return lp, ent, val

    @torch.no_grad()
    def act_deterministic(self, obs: torch.Tensor) -> torch.Tensor:
        lg, _ = self.actor_forward(obs)
        return torch.cat([torch.tanh(lg[:, 0:1]), torch.sigmoid(lg[:, 1:])], dim=-1)

    def export_json(self, path: Path, meta: Dict) -> int:
        def q8(t: torch.Tensor) -> Tuple[str, float]:
            arr = t.detach().cpu().numpy().astype(np.float32).ravel()
            mx = float(np.max(np.abs(arr)))
            sc = mx / 127.0 if mx > 1e-8 else 1e-8
            q = np.clip(np.round(arr / sc), -127, 127).astype(np.int8)
            return base64.b64encode(q.tobytes()).decode("ascii"), round(sc, 9)
        r4 = lambda t: [round(float(x), 4) for x in t.detach().cpu().numpy().ravel()]
        a1, sa1 = q8(self.a1.weight); a2, sa2 = q8(self.a2.weight)
        o1, so1 = q8(self.o1.weight); o2, so2 = q8(self.o2.weight)
        w1, s1 = q8(self.fc1.weight); w2, s2 = q8(self.fc2.weight)
        w3, s3 = q8(self.fc3.weight); wsk, ssk = q8(self.fc_skip.weight)
        payload = {
            "version": 5, "trained": True, "arch": "attn_deepsets_miner_v5",
            "obsDim": V5_OBS_DIM, "coreDim": CORE_DIM, "hidden1": RES_H, "hidden2": RES_H,
            "setH": SET_H, "setOut": SET_OUT, "actDim": ACT_DIM,
            "scaleA1": sa1, "scaleA2": sa2, "scaleO1": so1, "scaleO2": so2,
            "scaleW1": s1, "scaleW2": s2, "scaleW3": s3, "scaleWskip": ssk,
            "a1": a1, "ab1": r4(self.a1.bias), "a2": a2, "ab2": r4(self.a2.bias),
            "aa": r4(self.aa.weight), "aab": round(float(self.aa.bias.item()), 4),
            "o1": o1, "ob1": r4(self.o1.bias), "o2": o2, "ob2": r4(self.o2.bias),
            "oa": r4(self.oa.weight), "oab": round(float(self.oa.bias.item()), 4),
            "w1": w1, "b1": r4(self.fc1.bias), "w2": w2, "b2": r4(self.fc2.bias),
            "w3": w3, "b3": r4(self.fc3.bias), "wSkip": wsk,
            "meta": meta,
        }
        path.parent.mkdir(parents=True, exist_ok=True)
        txt = json.dumps(payload, separators=(",", ":"))
        path.write_text(txt)
        return len(txt)


@torch.no_grad()
def eval_miner_v5_large(model: AttnDeepSetsMinerV5, device: torch.device, workers: int = 4, envs: int = 16, steps: int = 420) -> Dict[str, float]:
    model.eval()
    p_rl = VecMinerV5Pool(workers, envs, seed=770_100, flags=1 | 2)
    obs = p_rl.get_obs()
    tons = 0.0; rocks = 0.0; haz = 0; tot = 0
    for _ in range(steps):
        a = model.act_deterministic(torch.from_numpy(obs).to(device)).cpu().numpy()
        obs, _, _, tg, rk, hz = p_rl.step(a)
        tons += float(tg.sum()); rocks += float(rk.sum()); haz += int((hz > 0.5).sum()); tot += len(obs)
    p_rl.close()
    mins = (tot * 0.05) / 60.0

    p_h = VecMinerV5Pool(workers, envs, seed=770_100, flags=1 | 2)
    htons = 0.0; htot = 0
    for _ in range(steps):
        _, _, _, tg, _, _ = p_h.step_heuristic()
        htons += float(tg.sum()); htot += envs * workers
    p_h.close()
    hmins = (htot * 0.05) / 60.0
    model.train()
    return {
        "rl_tpm": tons / mins, "rl_rpm": rocks / mins,
        "rl_haz": 100.0 * haz / max(1, tot),
        "heur_tpm": htons / hmins,
        "ratio": (tons / mins) / max(1e-3, htons / hmins),
    }


def warm_start_from_v3_teacher(model: AttnDeepSetsMinerV5, teacher: ResMinerActorCriticV3, device: torch.device, pool: VecMinerV5Pool, steps: int = 240) -> None:
    """Behavior-clone from production Miner v3 inside REAL retail fields so Miner v5 starts at ~140 t/m!"""
    teacher.eval()
    obs_chunks = []
    obs = pool.get_obs()
    for _ in range(36):
        obs_chunks.append(obs.copy())
        with torch.no_grad():
            a = teacher.act_deterministic(torch.from_numpy(obs[:, :CORE_DIM]).to(device)).cpu().numpy()
        obs, _, _, _, _, _ = pool.step(a)
    data = np.concatenate(obs_chunks, axis=0)
    with torch.no_grad():
        dt = torch.from_numpy(data[:, :CORE_DIM]).to(device)
        t_lg, _, _ = teacher.actor_forward(dt)
        tgt_turn = torch.tanh(t_lg[:, 0]).cpu().numpy()
        tgt_bern = torch.sigmoid(t_lg[:, 1:]).cpu().numpy()
    m_idx = torch.tensor(MIRROR_V5_IDX, dtype=torch.long, device=device)
    opt = torch.optim.AdamW(model.parameters(), lr=2.5e-3)
    N = data.shape[0]
    for _ in range(steps):
        ix = np.random.randint(0, N, size=256)
        x = torch.from_numpy(data[ix]).to(device)
        xm = x.clone(); xm[:, m_idx] = -xm[:, m_idx]
        tt = torch.from_numpy(tgt_turn[ix]).to(device)
        tb = torch.from_numpy(tgt_bern[ix]).to(device)
        lg, _ = model.actor_forward(torch.cat([x, xm], 0))
        loss = (
            F.mse_loss(torch.tanh(lg[:, 0]), torch.cat([tt, -tt], 0))
            + F.binary_cross_entropy_with_logits(lg[:, 1:], torch.cat([tb, tb], 0))
        )
        opt.zero_grad(); loss.backward(); opt.step()
    print(f"  [Teacher BC from Miner v3] samples={N} final_loss={float(loss.item()):.4f}", flush=True)


def main() -> None:
    os.environ["NOVA_REQUIRE_RETAIL"] = "1"
    ap = argparse.ArgumentParser()
    ap.add_argument("--workers", type=int, default=8)
    ap.add_argument("--envs-per-worker", type=int, default=8)
    ap.add_argument("--rollout-steps", type=int, default=128)
    ap.add_argument("--updates", type=int, default=320)
    ap.add_argument("--lr", type=float, default=2.2e-4)
    ap.add_argument("--eval-every", type=int, default=40)
    ap.add_argument("--seed", type=int, default=55188)
    ap.add_argument("--out-weights", type=str, default=str(DEFAULT_OUT))
    args = ap.parse_args()

    torch.manual_seed(args.seed); np.random.seed(args.seed)
    device = torch.device("mps" if torch.backends.mps.is_available() else "cpu")
    CKPT_DIR.mkdir(parents=True, exist_ok=True)
    N = args.workers * args.envs_per_worker; T = args.rollout_steps
    print(f"[Miner v5 Attn-DeepSets LOCAL] device={device} {args.workers}x{args.envs_per_worker}={N} updates={args.updates}", flush=True)

    teacher = ResMinerActorCriticV3().to(device)
    load_v3_actor_from_json(teacher, PROD_MINER)
    eb0 = eval_miner_large(teacher, device)
    base_score = eb0["rl_tpm"] - 8.0 * max(0.0, eb0["rl_haz"] - 0.5)
    print(f"  [PROD v3 BASE 64-env] {eb0['rl_tpm']:.2f} t/m ({eb0['rl_rpm']:.2f} r/m, haz={eb0['rl_haz']:.2f}%, {eb0['ratio']:.2f}x) SCORE={base_score:.2f}", flush=True)

    model = AttnDeepSetsMinerV5().to(device)
    pool = VecMinerV5Pool(args.workers, args.envs_per_worker, seed=args.seed, flags=1 | 2)
    warm_start_from_v3_teacher(model, teacher, device, pool, steps=260)
    with torch.no_grad():
        model.turn_log_std.fill_(-1.15)

    ev_bc = eval_miner_v5_large(model, device)
    print(f"  [BC INIT v5 64-env] {ev_bc['rl_tpm']:.2f} t/m ({ev_bc['rl_rpm']:.2f} r/m, haz={ev_bc['rl_haz']:.2f}%, {ev_bc['ratio']:.2f}x)", flush=True)

    opt = torch.optim.AdamW(model.parameters(), lr=args.lr, eps=1e-5, weight_decay=1e-4)
    obs = pool.get_obs()
    obs_buf = np.zeros((T, N, V5_OBS_DIM), np.float32)
    act_buf = np.zeros((T, N, ACT_DIM), np.float32)
    lp_buf = np.zeros((T, N), np.float32)
    rew_buf = np.zeros((T, N), np.float32)
    done_buf = np.zeros((T, N), np.float32)
    val_buf = np.zeros((T, N), np.float32)
    m_idx = torch.tensor(MIRROR_V5_IDX, dtype=torch.long, device=device)

    best_score = base_score
    try:
        for upd in range(1, args.updates + 1):
            frac = upd / args.updates
            lr_now = args.lr * (0.10 + 0.90 * 0.5 * (1.0 + math.cos(math.pi * frac)))
            for pg in opt.param_groups: pg["lr"] = lr_now
            ent_coef = 0.0028 * (1.0 - frac) + 0.0004 * frac

            t0 = time.perf_counter(); ts = 0.0; rs = 0.0
            for t in range(T):
                obs_buf[t] = obs
                ea, ra, lp, v = model.act_stochastic(torch.from_numpy(obs).to(device))
                act_buf[t] = ra.cpu().numpy(); lp_buf[t] = lp.cpu().numpy(); val_buf[t] = v.cpu().numpy()
                obs, rew, done, tg, rk, _ = pool.step(ea.cpu().numpy())
                rew_buf[t] = rew; done_buf[t] = done; ts += float(tg.sum()); rs += float(rk.sum())
            roll_sec = time.perf_counter() - t0

            with torch.no_grad():
                nv = model.value(torch.from_numpy(obs).to(device)).cpu().numpy()
            adv = np.zeros((T, N), np.float32); gae = np.zeros(N, np.float32)
            for t in range(T - 1, -1, -1):
                nt = 1.0 - done_buf[t]; nxt = nv if t == T - 1 else val_buf[t + 1]
                gae = (rew_buf[t] + 0.99 * nxt * nt - val_buf[t]) + 0.99 * 0.95 * nt * gae
                adv[t] = gae
            ret = adv + val_buf

            bo = torch.from_numpy(obs_buf.reshape(-1, V5_OBS_DIM)).to(device)
            ba = torch.from_numpy(act_buf.reshape(-1, ACT_DIM)).to(device)
            blp = torch.from_numpy(lp_buf.reshape(-1)).to(device)
            badv = torch.from_numpy(adv.reshape(-1)).to(device)
            bret = torch.from_numpy(ret.reshape(-1)).to(device)

            mo = bo.clone(); mo[:, m_idx] = -mo[:, m_idx]
            ma = ba.clone(); ma[:, 0] = -ma[:, 0]
            with torch.no_grad():
                mlp, _, _ = model.evaluate_actions(mo, ma)

            ao = torch.cat([bo, mo]); aa = torch.cat([ba, ma])
            alp = torch.cat([blp, mlp])
            aadv = torch.cat([badv, badv]); aadv = (aadv - aadv.mean()) / (aadv.std() + 1e-8)
            aret = torch.cat([bret, bret])
            mb = 1024; tot = ao.shape[0]
            for _ in range(3):
                perm = torch.randperm(tot, device=device)
                for st in range(0, tot, mb):
                    ix = perm[st:st+mb]
                    nlp, ent, val = model.evaluate_actions(ao[ix], aa[ix])
                    rat = torch.exp(nlp - alp[ix])
                    ai = aadv[ix]
                    pg = torch.max(-ai * rat, -ai * rat.clamp(0.8, 1.2)).mean()
                    vf = 0.5 * F.mse_loss(val, aret[ix])
                    loss = pg + 0.5 * vf - ent_coef * ent.mean()
                    opt.zero_grad(); loss.backward()
                    nn.utils.clip_grad_norm_(model.parameters(), 0.5); opt.step()
                    with torch.no_grad(): model.turn_log_std.clamp_(-1.75, -0.35)

            if upd % 20 == 0 or upd == 1:
                sps = (T * N) / max(1e-6, roll_sec); mins = (T * N * 0.05) / 60.0
                print(f"upd {upd:3d}/{args.updates} | sps={sps:5.0f} | roll={ts/mins:5.1f} t/m ({rs/mins:5.1f} r/m) | rew={rew_buf.mean():+.4f}", flush=True)

            if upd % args.eval_every == 0 or upd == args.updates:
                ev = eval_miner_v5_large(model, device)
                sc = ev["rl_tpm"] - 8.0 * max(0.0, ev["rl_haz"] - 0.5)
                print(f"  [EVAL v5 upd {upd:3d}] {ev['rl_tpm']:.2f} t/m ({ev['rl_rpm']:.2f} r/m, haz={ev['rl_haz']:.2f}%, {ev['ratio']:.2f}x) SCORE={sc:.2f}", flush=True)
                torch.save({"model": model.state_dict(), "ev": ev}, CKPT_DIR / "latest.pt")
                if sc > best_score:
                    best_score = sc
                    meta = {
                        "version": 5, "arch": "attn_deepsets_miner_v5",
                        "tonsPerMin": round(ev["rl_tpm"], 2),
                        "rocksPerMin": round(ev["rl_rpm"], 2),
                        "hazPct": round(ev["rl_haz"], 3),
                        "vsHeurRatio": round(ev["ratio"], 2),
                    }
                    torch.save({"model": model.state_dict(), "meta": meta}, CKPT_DIR / "best.pt")
                    nb = model.export_json(Path(args.out_weights), meta)
                    print(f"  *** NEW BEST MINER v5 {best_score:.2f} (vs v3 {base_score:.2f})! Exported {args.out_weights} ({nb/1024:.1f} KB) ***", flush=True)
    finally:
        pool.close()


if __name__ == "__main__":
    main()
