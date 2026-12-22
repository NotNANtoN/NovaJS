#!/usr/bin/env python3
from __future__ import annotations
"""
PPO Trainer for Brain 2: NovaJS `ffa_mega` Micro-Miner & Ore Scooper.
Architecture: 28 -> 48 (tanh) -> 24 (tanh) -> 4 (~2,668 params, ~11 KB JSON).
"""
import argparse
import ctypes
import json
import math
import time
from pathlib import Path

import numpy as np
import torch
import torch.nn as nn
from torch.distributions import Bernoulli, Normal

OBS_DIM = 28
H1 = 48
H2 = 24
ACT_DIM = 4

REPO_ROOT = Path(__file__).resolve().parents[2]
LIB_PATH = Path(__file__).resolve().parent / "native" / "libminer_sim.dylib"
WEIGHTS_OUT = REPO_ROOT / "nova" / "src" / "nova_plugin" / "conquest" / "miner_mlp_weights.json"
CKPT_DIR = Path(__file__).resolve().parent / "checkpoints"


def ortho_init(layer: nn.Linear, gain: float = math.sqrt(2.0)) -> nn.Linear:
    nn.init.orthogonal_(layer.weight, gain=gain)
    nn.init.constant_(layer.bias, 0.0)
    return layer


class MinerActorCritic(nn.Module):
    def __init__(self):
        super().__init__()
        self.a_fc1 = ortho_init(nn.Linear(OBS_DIM, H1), math.sqrt(2.0))
        self.a_fc2 = ortho_init(nn.Linear(H1, H2), math.sqrt(2.0))
        self.a_out = ortho_init(nn.Linear(H2, ACT_DIM), 0.01)
        with torch.no_grad():
            self.a_out.bias[1] = 0.8
            self.a_out.bias[2] = -2.2
            self.a_out.bias[3] = 0.3
        self.turn_log_std = nn.Parameter(torch.tensor([-1.1], dtype=torch.float32))

        self.c_net = nn.Sequential(
            ortho_init(nn.Linear(OBS_DIM, 96), math.sqrt(2.0)),
            nn.Tanh(),
            ortho_init(nn.Linear(96, 48), math.sqrt(2.0)),
            nn.Tanh(),
            ortho_init(nn.Linear(48, 1), 1.0),
        )

    def actor_logits(self, obs: torch.Tensor) -> torch.Tensor:
        h = torch.tanh(self.a_fc1(obs))
        h = torch.tanh(self.a_fc2(h))
        return self.a_out(h)

    def value(self, obs: torch.Tensor) -> torch.Tensor:
        return self.c_net(obs).squeeze(-1)

    def get_action_and_value(self, obs: torch.Tensor, action: torch.Tensor | None = None):
        logits = self.actor_logits(obs)
        turn_mean = torch.tanh(logits[:, 0])
        turn_std = torch.exp(self.turn_log_std.clamp(-2.8, -0.35)).expand_as(turn_mean)
        turn_dist = Normal(turn_mean, turn_std)
        bern_dist = Bernoulli(logits=logits[:, 1:4])

        if action is None:
            a_turn = turn_dist.sample()
            a_bern = bern_dist.sample()
            action = torch.cat([a_turn.unsqueeze(-1), a_bern], dim=-1)

        log_prob = turn_dist.log_prob(action[:, 0]) + bern_dist.log_prob(action[:, 1:4]).sum(dim=-1)
        entropy = turn_dist.entropy() + bern_dist.entropy().sum(dim=-1)
        return action, log_prob, entropy, self.value(obs)

    @torch.no_grad()
    def extract_numpy_weights(self):
        return (
            np.ascontiguousarray(self.a_fc1.weight.cpu().numpy(), dtype=np.float32),
            np.ascontiguousarray(self.a_fc1.bias.cpu().numpy(), dtype=np.float32),
            np.ascontiguousarray(self.a_fc2.weight.cpu().numpy(), dtype=np.float32),
            np.ascontiguousarray(self.a_fc2.bias.cpu().numpy(), dtype=np.float32),
            np.ascontiguousarray(self.a_out.weight.cpu().numpy(), dtype=np.float32),
            np.ascontiguousarray(self.a_out.bias.cpu().numpy(), dtype=np.float32),
        )


def export_miner_json(model: MinerActorCritic, path: Path, meta: dict):
    w1, b1, w2, b2, w3, b3 = model.extract_numpy_weights()

    def q16(arr: np.ndarray):
        flat = arr.reshape(-1)
        scale = max(float(np.max(np.abs(flat))) / 32767.0, 1e-8)
        return np.clip(np.round(flat / scale), -32767, 32767).astype(np.int32).tolist(), round(scale, 8)

    qw1, sw1 = q16(w1)
    qw2, sw2 = q16(w2)
    qw3, sw3 = q16(w3)
    payload = {
        "version": 1,
        "trained": True,
        "obsDim": OBS_DIM,
        "hidden1": H1,
        "hidden2": H2,
        "actDim": ACT_DIM,
        "scaleW1": sw1,
        "scaleW2": sw2,
        "scaleW3": sw3,
        "w1": qw1,
        "b1": [round(float(x), 5) for x in b1.reshape(-1)],
        "w2": qw2,
        "b2": [round(float(x), 5) for x in b2.reshape(-1)],
        "w3": qw3,
        "b3": [round(float(x), 5) for x in b3.reshape(-1)],
        "meta": meta,
    }
    text = json.dumps(payload, separators=(",", ":"))
    path.write_text(text, encoding="utf-8")
    print(f"[Export] Wrote {path} ({len(text.encode('utf-8')) / 1024.0:.2f} KB)")


def train(args):
    torch.set_num_threads(8)
    torch.manual_seed(args.seed)
    np.random.seed(args.seed)
    CKPT_DIR.mkdir(parents=True, exist_ok=True)

    lib = ctypes.CDLL(str(LIB_PATH))
    lib.miner_create.restype = ctypes.c_void_p
    lib.miner_create.argtypes = [ctypes.c_int, ctypes.c_uint64, ctypes.c_int]
    lib.miner_destroy.argtypes = [ctypes.c_void_p]
    lib.miner_reset_all.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
    lib.miner_step_batch.argtypes = [
        ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p,
        ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p,
    ]

    N = args.num_envs
    T = args.rollout_steps
    batch_size = N * T
    handle = lib.miner_create(N, args.seed, 8)
    obs_np = np.zeros((N, OBS_DIM), dtype=np.float32)
    rew_np = np.zeros(N, dtype=np.float32)
    done_np = np.zeros(N, dtype=np.float32)
    tons_np = np.zeros(N, dtype=np.float32)
    rocks_np = np.zeros(N, dtype=np.float32)
    lib.miner_reset_all(handle, obs_np.ctypes.data)

    model = MinerActorCritic()
    optimizer = torch.optim.Adam(model.parameters(), lr=3e-4, eps=1e-5)

    obs_buf = torch.zeros((T, N, OBS_DIM), dtype=torch.float32)
    act_buf = torch.zeros((T, N, ACT_DIM), dtype=torch.float32)
    logp_buf = torch.zeros((T, N), dtype=torch.float32)
    rew_buf = torch.zeros((T, N), dtype=torch.float32)
    done_buf = torch.zeros((T, N), dtype=torch.float32)
    val_buf = torch.zeros((T, N), dtype=torch.float32)

    num_updates = max(1, args.total_steps // batch_size)
    best_tons_per_min = -1.0
    t0 = time.perf_counter()
    ep_steps = np.zeros(N, dtype=np.float32)

    for upd in range(1, num_updates + 1):
        frac = (upd - 1) / max(1, num_updates)
        lr_now = 3e-4 * (1.0 - 0.8 * frac)
        ent_coef = 0.006 + (0.0005 - 0.006) * frac
        for pg in optimizer.param_groups:
            pg["lr"] = lr_now

        done_tons_rate = []
        done_rocks_rate = []

        with torch.no_grad():
            for step in range(T):
                obs_t = torch.from_numpy(obs_np.copy())
                obs_buf[step] = obs_t
                action, logp, _ent, val = model.get_action_and_value(obs_t)
                act_buf[step] = action
                logp_buf[step] = logp
                val_buf[step] = val

                act_arr = np.ascontiguousarray(action.numpy(), dtype=np.float32)
                act_arr[:, 0] = np.clip(act_arr[:, 0], -1.0, 1.0)
                lib.miner_step_batch(
                    handle, act_arr.ctypes.data, obs_np.ctypes.data,
                    rew_np.ctypes.data, done_np.ctypes.data,
                    tons_np.ctypes.data, rocks_np.ctypes.data,
                )
                rew_buf[step] = torch.from_numpy(rew_np)
                done_buf[step] = torch.from_numpy(done_np)
                ep_steps += 1.0
                dm = done_np > 0.5
                if dm.any():
                    mins = np.maximum(0.05, ep_steps[dm] * 0.05 / 60.0)
                    done_tons_rate.extend((tons_np[dm] / mins).tolist())
                    done_rocks_rate.extend((rocks_np[dm] / mins).tolist())
                    ep_steps[dm] = 0.0
            next_val = model.value(torch.from_numpy(obs_np.copy()))

        adv_buf = torch.zeros((T, N), dtype=torch.float32)
        last_gae = torch.zeros(N, dtype=torch.float32)
        for t in reversed(range(T)):
            nonterm = 1.0 - done_buf[t]
            nv = next_val if t == T - 1 else val_buf[t + 1]
            delta = rew_buf[t] + 0.99 * nv * nonterm - val_buf[t]
            last_gae = delta + 0.99 * 0.95 * nonterm * last_gae
            adv_buf[t] = last_gae
        ret_buf = adv_buf + val_buf

        b_obs = obs_buf.reshape(-1, OBS_DIM)
        b_act = act_buf.reshape(-1, ACT_DIM)
        b_logp = logp_buf.reshape(-1)
        b_adv = adv_buf.reshape(-1)
        b_ret = ret_buf.reshape(-1)

        inds = np.arange(batch_size)
        for _ in range(4):
            np.random.shuffle(inds)
            for s in range(0, batch_size, 4096):
                mb = inds[s : s + 4096]
                _, nlogp, ent, nval = model.get_action_and_value(b_obs[mb], b_act[mb])
                ratio = (nlogp - b_logp[mb]).exp()
                adv = (b_adv[mb] - b_adv[mb].mean()) / (b_adv[mb].std() + 1e-8)
                pg = torch.max(-adv * ratio, -adv * ratio.clamp(0.8, 1.2)).mean()
                vf = 0.5 * ((nval - b_ret[mb]) ** 2).mean()
                loss = pg - ent_coef * ent.mean() + 0.5 * vf
                optimizer.zero_grad(set_to_none=True)
                loss.backward()
                nn.utils.clip_grad_norm_(model.parameters(), 0.5)
                optimizer.step()

        if upd % 10 == 0 or upd == num_updates:
            steps = upd * batch_size
            sps = steps / max(1e-3, time.perf_counter() - t0)
            tpm = float(np.mean(done_tons_rate)) if done_tons_rate else 0.0
            rpm = float(np.mean(done_rocks_rate)) if done_rocks_rate else 0.0
            # Deterministic evaluation (exact production inference)
            eval_n = 128
            eh = lib.miner_create(eval_n, 9090 + upd, 8)
            eo = np.zeros((eval_n, OBS_DIM), dtype=np.float32)
            er = np.zeros(eval_n, dtype=np.float32)
            ed = np.zeros(eval_n, dtype=np.float32)
            et = np.zeros(eval_n, dtype=np.float32)
            erk = np.zeros(eval_n, dtype=np.float32)
            lib.miner_reset_all(eh, eo.ctypes.data)
            efin = np.zeros(eval_n, dtype=bool)
            e_tpm = np.zeros(eval_n, dtype=np.float32)
            e_rpm = np.zeros(eval_n, dtype=np.float32)
            with torch.no_grad():
                for st in range(1, 805):
                    lg = model.actor_logits(torch.from_numpy(eo))
                    ea = np.empty((eval_n, ACT_DIM), dtype=np.float32)
                    ea[:, 0] = torch.tanh(lg[:, 0]).numpy()
                    ea[:, 1:4] = torch.sigmoid(lg[:, 1:4]).numpy()
                    lib.miner_step_batch(eh, ea.ctypes.data, eo.ctypes.data, er.ctypes.data, ed.ctypes.data, et.ctypes.data, erk.ctypes.data)
                    nd = (~efin) & (ed > 0.5)
                    if nd.any():
                        mins = max(0.05, st * 0.05 / 60.0)
                        e_tpm[nd] = et[nd] / mins
                        e_rpm[nd] = erk[nd] / mins
                        efin[nd] = True
                        if efin.all():
                            break
            lib.miner_destroy(eh)
            det_tpm = float(e_tpm.mean())
            det_rpm = float(e_rpm.mean())
            print(
                f"[Miner {upd:3d}/{num_updates}] steps={steps/1e6:5.2f}M sps={sps/1e3:5.1f}k | "
                f"train={tpm:5.1f} t/m ({rpm:4.1f} r/m) | detEval={det_tpm:5.1f} t/m ({det_rpm:4.1f} r/m)"
            )
            if det_tpm > best_tons_per_min:
                best_tons_per_min = det_tpm
                torch.save(model.state_dict(), CKPT_DIR / "miner_best.pt")
                export_miner_json(model, WEIGHTS_OUT, {
                    "steps": steps,
                    "meanOrePerMin": round(det_tpm, 2),
                    "meanRocksPerMin": round(det_rpm, 2),
                })

    lib.miner_destroy(handle)


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("--num-envs", type=int, default=1024)
    p.add_argument("--rollout-steps", type=int, default=128)
    p.add_argument("--total-steps", type=int, default=16_000_000)
    p.add_argument("--seed", type=int, default=77)
    train(p.parse_args())
