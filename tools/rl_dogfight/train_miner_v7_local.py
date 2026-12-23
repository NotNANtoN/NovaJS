#!/usr/bin/env python3
"""
Phase 2 Breakthrough for Brain 2: `Miner v7` (`attn_deepsets_miner_v7` Comet-Hunter).

Upgrades over `Miner v6`:
  1. **Explicit `isComet` + `isSwarm` features** (`AST_DIM: 6 -> 8`, `+24 B` total, `130`-float obs!)
     and prioritizes `$9.5k/t` streaking comets inside `1,650u` in the top-6 attention window!
  2. **Strong solar corona discipline:** adds `-0.30/tick` extra penalty on every hazard tick
     (on top of worker's `-0.08/tick` = `-0.38/tick`) AND scores checkpoints with `-2500 * haz`
     so Brain 2 slashes hazard from `4.77%` down `< 1.0%` while crushing `$/min`!
  3. **Zero-padded warm start from `Miner v6/best.pt`** (exact Step-0 parity, zero cold start!).
"""

import argparse
import base64
import copy
import json
import math
import os
import struct
import subprocess
import sys
import time
from pathlib import Path
from typing import Dict, Tuple

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F

sys.path.insert(0, str(Path(__file__).resolve().parent))
from train_miner_v5_local import (
    AST_CNT_OFF,
    AST_DATA_OFF,
    MAX_ASTS,
    MAX_ORES,
    ORE_DIM,
    SET_H,
    SET_OUT,
    TRUNK_IN,
    WORKER_SCRIPT,
    ortho_init,
    rms_norm_silu,
)
from train_real_miner_v3 import ACT_DIM, MIRROR_OBS_IDX, OBS_DIM as CORE_DIM, RES_H

V7_AST_DIM = 8
V7_ORE_CNT_OFF = AST_DATA_OFF + MAX_ASTS * V7_AST_DIM  # 93
V7_ORE_DATA_OFF = V7_ORE_CNT_OFF + 1                   # 94..129
V7_OBS_DIM = V7_ORE_DATA_OFF + MAX_ORES * ORE_DIM      # 130

MIRROR_V7_IDX = (
    list(MIRROR_OBS_IDX)
    + [AST_DATA_OFF + k * V7_AST_DIM + j for k in range(MAX_ASTS) for j in (0, 2)]
    + [V7_ORE_DATA_OFF + k * ORE_DIM + j for k in range(MAX_ORES) for j in (0, 2)]
)

REPO_ROOT = Path(__file__).resolve().parents[2]
INIT_CKPT = REPO_ROOT / "tools" / "rl_dogfight" / "checkpoints" / "real_miner_v6_local" / "best.pt"
CKPT_DIR = REPO_ROOT / "tools" / "rl_dogfight" / "checkpoints" / "real_miner_v7_local"
DEFAULT_OUT = REPO_ROOT / "tools" / "rl_dogfight" / "runs" / "v7_miner_retail.json"


class _MinerV7Worker:
    def __init__(self, script: Path, num_envs: int, seed: int, flags: int = 1 | 2 | 4 | 8) -> None:
        self.num_envs = num_envs
        self.proc = subprocess.Popen(
            ["bun", str(script), "--worker"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, cwd=str(REPO_ROOT),
        )
        self._send(struct.pack("<BIII", 1, num_envs, seed, flags))
        self.obs = np.frombuffer(self._recv(), dtype=np.float32).reshape(num_envs, V7_OBS_DIM).copy()

    def _send(self, b: bytes) -> None:
        self.proc.stdin.write(struct.pack("<I", len(b)) + b); self.proc.stdin.flush()

    def _recv(self) -> bytes:
        ln = struct.unpack("<I", self.proc.stdout.read(4))[0]
        chunks = []; rem = ln
        while rem > 0:
            c = self.proc.stdout.read(rem)
            if not c: raise RuntimeError("miner v7 worker EOF")
            chunks.append(c); rem -= len(c)
        return b"".join(chunks)

    def send_step(self, a: np.ndarray) -> None:
        self._send(b"\x03" + np.ascontiguousarray(a, dtype=np.float32).tobytes())

    def recv_step(self):
        arr = np.frombuffer(self._recv(), dtype=np.float32)
        n = self.num_envs
        obs = arr[: n * V7_OBS_DIM].reshape(n, V7_OBS_DIM).copy()
        meta = arr[n * V7_OBS_DIM :].reshape(n, 6).copy()
        return obs, meta[:, 0], meta[:, 1], meta[:, 2], meta[:, 3], meta[:, 4], meta[:, 5]

    def close(self) -> None:
        try: self._send(b"\x04")
        except Exception: pass
        try: self.proc.terminate(); self.proc.wait(timeout=3)
        except Exception: pass


class VecMinerV7Pool:
    def __init__(self, workers: int, epw: int, seed: int) -> None:
        self.workers = [_MinerV7Worker(WORKER_SCRIPT, epw, seed + i * 100_003) for i in range(workers)]
        self.epw = epw

    def get_obs(self) -> np.ndarray:
        return np.concatenate([w.obs for w in self.workers], axis=0)

    def step(self, a: np.ndarray):
        for i, w in enumerate(self.workers):
            w.send_step(a[i * self.epw : (i + 1) * self.epw])
        parts = [w.recv_step() for w in self.workers]
        return tuple(np.concatenate([p[k] for p in parts], axis=0) for k in range(7))

    def close(self) -> None:
        for w in self.workers: w.close()


class AttnDeepSetsMinerV7(nn.Module):
    def __init__(self) -> None:
        super().__init__()
        self.a1 = ortho_init(nn.Linear(V7_AST_DIM, SET_H), 1.0)
        self.a2 = ortho_init(nn.Linear(SET_H, SET_OUT), 0.9)
        self.aa = ortho_init(nn.Linear(SET_OUT, 1), 0.35)
        self.o1 = ortho_init(nn.Linear(ORE_DIM, SET_H), 1.0)
        self.o2 = ortho_init(nn.Linear(SET_H, SET_OUT), 0.9)
        self.oa = ortho_init(nn.Linear(SET_OUT, 1), 0.35)

        self.fc1 = ortho_init(nn.Linear(TRUNK_IN, RES_H), 1.0)
        self.fc2 = ortho_init(nn.Linear(RES_H, RES_H), 0.7)
        self.fc3 = ortho_init(nn.Linear(RES_H, ACT_DIM), 0.05)
        self.fc_skip = ortho_init(nn.Linear(CORE_DIM, ACT_DIM, bias=False), 0.02)
        self.turn_log_std = nn.Parameter(torch.tensor([-0.95]))

        self.v_in = ortho_init(nn.Linear(TRUNK_IN, 128), 1.0)
        self.v_r1 = ortho_init(nn.Linear(128, 128), 0.7)
        self.v_out = ortho_init(nn.Linear(128, 1), 0.5)

    @torch.no_grad()
    def init_from_v6_state(self, sd: Dict[str, torch.Tensor]) -> None:
        for k, v in sd.items():
            if k == "a1.weight":
                self.a1.weight.zero_()
                self.a1.weight[:, :6].copy_(v)
            else:
                tgt = dict(self.named_parameters()).get(k)
                if tgt is not None and tgt.shape == v.shape:
                    tgt.copy_(v)

    def encode_trunk(self, obs: torch.Tensor) -> torch.Tensor:
        core = obs[:, :CORE_DIM]
        B = obs.shape[0]
        a_cnt = obs[:, AST_CNT_OFF].clamp(0, MAX_ASTS).long()
        asts = obs[:, AST_DATA_OFF : AST_DATA_OFF + MAX_ASTS * V7_AST_DIM].view(B, MAX_ASTS, V7_AST_DIM)
        a_msk = torch.arange(MAX_ASTS, device=obs.device).unsqueeze(0) < a_cnt.unsqueeze(1)
        a_emb = F.silu(self.a2(F.silu(self.a1(asts))))
        a_any = (a_cnt > 0).unsqueeze(1).float()
        a_max = a_emb.masked_fill(~a_msk.unsqueeze(-1), -1e9).max(dim=1).values * a_any
        a_w = torch.softmax(self.aa(a_emb).squeeze(-1).masked_fill(~a_msk, -1e9), dim=1) * a_msk.float()
        a_attn = (a_emb * a_w.unsqueeze(-1)).sum(dim=1) * a_any

        o_cnt = obs[:, V7_ORE_CNT_OFF].clamp(0, MAX_ORES).long()
        ores = obs[:, V7_ORE_DATA_OFF : V7_ORE_DATA_OFF + MAX_ORES * ORE_DIM].view(B, MAX_ORES, ORE_DIM)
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
        return self.fc3(h2) + self.fc_skip(obs[:, :CORE_DIM]), z

    def value_from_z(self, z: torch.Tensor) -> torch.Tensor:
        v0 = rms_norm_silu(self.v_in(z.detach()))
        return self.v_out(v0 + rms_norm_silu(self.v_r1(v0))).squeeze(-1)

    def value(self, obs: torch.Tensor) -> torch.Tensor:
        return self.value_from_z(self.encode_trunk(obs))

    @torch.no_grad()
    def act_stochastic(self, obs: torch.Tensor):
        lg, z = self.actor_forward(obs)
        val = self.value_from_z(z)
        dt = torch.distributions.Normal(torch.tanh(lg[:, 0]), torch.exp(self.turn_log_std.clamp(-1.8, -0.2)))
        at = dt.sample()
        db = torch.distributions.Bernoulli(logits=lg[:, 1:])
        ab = db.sample()
        lp = dt.log_prob(at) + db.log_prob(ab).sum(dim=-1)
        return torch.cat([at.clamp(-1, 1).unsqueeze(-1), ab], dim=-1), torch.cat([at.unsqueeze(-1), ab], dim=-1), lp, val

    def evaluate_actions(self, obs: torch.Tensor, raw_a: torch.Tensor):
        lg, z = self.actor_forward(obs)
        val = self.value_from_z(z)
        dt = torch.distributions.Normal(torch.tanh(lg[:, 0]), torch.exp(self.turn_log_std.clamp(-1.8, -0.2)))
        db = torch.distributions.Bernoulli(logits=lg[:, 1:])
        return dt.log_prob(raw_a[:, 0]) + db.log_prob(raw_a[:, 1:]).sum(dim=-1), dt.entropy() + db.entropy().sum(dim=-1), val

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
            "version": 7, "trained": True, "arch": "attn_deepsets_miner_v7",
            "obsDim": V7_OBS_DIM, "coreDim": CORE_DIM, "hidden1": RES_H, "hidden2": RES_H,
            "setH": SET_H, "setOut": SET_OUT, "actDim": ACT_DIM,
            "scaleA1": sa1, "scaleA2": sa2, "scaleO1": so1, "scaleO2": so2,
            "scaleW1": s1, "scaleW2": s2, "scaleW3": s3, "scaleWskip": ssk,
            "a1": a1, "ab1": r4(self.a1.bias), "a2": a2, "ab2": r4(self.a2.bias),
            "aa": r4(self.aa.weight), "aab": round(float(self.aa.bias.item()), 4),
            "o1": o1, "ob1": r4(self.o1.bias), "o2": o2, "ob2": r4(self.o2.bias),
            "oa": r4(self.oa.weight), "oab": round(float(self.oa.bias.item()), 4),
            "w1": w1, "b1": r4(self.fc1.bias), "w2": w2, "b2": r4(self.fc2.bias),
            "w3": w3, "b3": r4(self.fc3.bias), "wSkip": wsk, "meta": meta,
        }
        path.parent.mkdir(parents=True, exist_ok=True)
        txt = json.dumps(payload, separators=(",", ":"))
        path.write_text(txt)
        return len(txt)


def eval_miner_v7(model, device, workers=8, epw=16, steps=500, seed=720_000):
    pool = VecMinerV7Pool(workers, epw, seed=seed)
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
    emin = (workers * epw * steps * 0.05) / 60.0
    return {"tpm": tons / emin, "cpm": creds / emin, "rpm": rocks / emin, "haz": haz / (workers * epw * steps)}


def main() -> None:
    os.environ["NOVA_REQUIRE_RETAIL"] = "1"
    ap = argparse.ArgumentParser()
    ap.add_argument("--workers", type=int, default=8)
    ap.add_argument("--epw", type=int, default=16)
    ap.add_argument("--rollout-steps", type=int, default=128)
    ap.add_argument("--updates", type=int, default=140)
    ap.add_argument("--lr", type=float, default=1.4e-4)
    ap.add_argument("--sym-coef", type=float, default=0.50)
    ap.add_argument("--haz-pen", type=float, default=0.30)
    ap.add_argument("--eval-every", type=int, default=20)
    ap.add_argument("--seed", type=int, default=77031)
    ap.add_argument("--out-weights", type=str, default=str(DEFAULT_OUT))
    args = ap.parse_args()

    torch.manual_seed(args.seed); np.random.seed(args.seed)
    device = torch.device("mps" if torch.backends.mps.is_available() else "cpu")
    CKPT_DIR.mkdir(parents=True, exist_ok=True)
    N = args.workers * args.epw; T = args.rollout_steps; batch_size = N * T

    model = AttnDeepSetsMinerV7().to(device)
    ck = torch.load(INIT_CKPT, map_location=device)
    model.init_from_v6_state(ck["model"])
    base_steps = int(ck.get("meta", {}).get("steps", 0))

    print(f"[Miner v7 Comet-Hunter + Corona Discipline] device={device} {args.workers}x{args.epw}={N} +{args.updates} upd hazPen=-{args.haz_pen}", flush=True)
    ev0 = eval_miner_v7(model, device)
    best_sc = ev0["cpm"] / 1000.0 + ev0["tpm"] * 1.5 - ev0["haz"] * 2500.0
    print(f"  [BASE v6] {ev0['tpm']:6.2f} t/m | ${ev0['cpm']/1e3:6.1f}k/m | {ev0['rpm']:5.2f} r/m | haz={ev0['haz']:5.2%} | sc={best_sc:.1f}", flush=True)

    opt = torch.optim.AdamW(model.parameters(), lr=args.lr, eps=1e-5, weight_decay=1e-4)
    pool = VecMinerV7Pool(args.workers, args.epw, seed=args.seed)
    obs = pool.get_obs()
    mirror_idx = torch.tensor(MIRROR_V7_IDX, dtype=torch.long, device=device)

    obs_buf = np.zeros((T, N, V7_OBS_DIM), dtype=np.float32)
    act_buf = np.zeros((T, N, ACT_DIM), dtype=np.float32)
    lp_buf = np.zeros((T, N), dtype=np.float32)
    rew_buf = np.zeros((T, N), dtype=np.float32)
    done_buf = np.zeros((T, N), dtype=np.float32)
    val_buf = np.zeros((T, N), dtype=np.float32)
    env_steps = 0

    try:
        for upd in range(1, args.updates + 1):
            frac = upd / args.updates
            lr_now = args.lr * (0.10 + 0.90 * 0.5 * (1.0 + math.cos(math.pi * frac)))
            for pg in opt.param_groups: pg["lr"] = lr_now
            ent_coef = 0.0035 * (1.0 - frac) + 0.0007 * frac

            t0 = time.perf_counter()
            tons_s = creds_s = haz_s = 0.0
            for t in range(T):
                obs_buf[t] = obs
                with torch.no_grad():
                    env_a, raw_a, lp, val = model.act_stochastic(torch.from_numpy(obs).to(device))
                act_buf[t] = raw_a.cpu().numpy(); lp_buf[t] = lp.cpu().numpy(); val_buf[t] = val.cpu().numpy()
                obs, rew, done, tg, rs, hz, cg = pool.step(env_a.cpu().numpy())
                # Strong comet value bonus + strict solar corona discipline!
                rew_buf[t] = rew + np.clip(cg / 14_000.0, 0.0, 5.0) - args.haz_pen * hz
                done_buf[t] = done
                tons_s += float(tg.sum()); creds_s += float(cg.sum()); haz_s += float(hz.sum())
            roll_sec = time.perf_counter() - t0
            env_steps += batch_size

            with torch.no_grad():
                nv = model.value(torch.from_numpy(obs).to(device)).cpu().numpy()
            adv = np.zeros((T, N), dtype=np.float32); gae = np.zeros(N, dtype=np.float32)
            for t in range(T - 1, -1, -1):
                nt = 1.0 - done_buf[t]
                gae = (rew_buf[t] + 0.99 * (nv if t == T - 1 else val_buf[t + 1]) * nt - val_buf[t]) + 0.99 * 0.95 * nt * gae
                adv[t] = gae
            ret = adv + val_buf

            b_obs = torch.from_numpy(obs_buf.reshape(batch_size, V7_OBS_DIM)).to(device)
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
                    m_oi = oi.clone(); m_oi[:, mirror_idx] = -m_oi[:, mirror_idx]
                    lg, _ = model.actor_forward(oi)
                    m_lg, _ = model.actor_forward(m_oi)
                    sym = F.mse_loss(torch.tanh(lg[:, 0]), -torch.tanh(m_lg[:, 0])) + F.mse_loss(lg[:, 1:], m_lg[:, 1:])
                    loss = pg + 0.5 * vf - ent_coef * ent.mean() + args.sym_coef * sym
                    opt.zero_grad(); loss.backward(); nn.utils.clip_grad_norm_(model.parameters(), 0.5); opt.step()

            if upd % 10 == 0 or upd == 1:
                emin = (batch_size * 0.05) / 60.0
                print(f"upd {upd:3d}/{args.updates} ({roll_sec:4.1f}s) | {tons_s/emin:6.2f} t/m | ${creds_s/emin/1e3:6.1f}k/m | haz={haz_s/batch_size:5.2%}", flush=True)

            if upd % args.eval_every == 0 or upd == args.updates:
                ev = eval_miner_v7(model, device)
                sc = ev["cpm"] / 1000.0 + ev["tpm"] * 1.5 - ev["haz"] * 2500.0
                tag = ""
                if sc > best_sc:
                    best_sc = sc
                    meta = {"arch": "attn_deepsets_miner_v7", "steps": base_steps + env_steps, "tpm": round(ev["tpm"], 2), "cpm": round(ev["cpm"], 0), "haz": round(ev["haz"], 4)}
                    torch.save({"model": model.state_dict(), "meta": meta}, CKPT_DIR / "best.pt")
                    sz = model.export_json(Path(args.out_weights), meta)
                    tag = f" *** NEW BEST ({sz/1024:.1f} KB) ***"
                print(f"  [EVAL v7 upd {upd:3d}] {ev['tpm']:6.2f} t/m | ${ev['cpm']/1e3:6.1f}k/m | {ev['rpm']:5.2f} r/m | haz={ev['haz']:5.2%} | sc={sc:.1f}{tag}", flush=True)
    finally:
        pool.close()


if __name__ == "__main__":
    main()
