#!/usr/bin/env python3
from __future__ import annotations
"""
3-Stage PPO + Self-Play League Trainer for the NovaJS `ffa_mega` Micro-Dogfighter.

Architecture (exported to pure-JS Float32Array):
  Actor:  40 -> 64 (tanh) -> 32 (tanh) -> 6  (~4,902 params, < 25 KB JSON)
  Critic: 40 -> 128 (tanh) -> 64 (tanh) -> 1 (training-only)

Runs directly against our physics-parity-verified multi-threaded C++20 engine
(`libdogfight_sim.dylib`) at >500,000 env steps/sec on Apple Silicon.
"""
import argparse
import ctypes
import json
import math
import os
import time
from pathlib import Path

import numpy as np
import torch
import torch.nn as nn
from torch.distributions import Bernoulli, Normal

OBS_DIM = 40
H1 = 64
H2 = 32
ACT_DIM = 6
MAX_LEAGUE = 12

REPO_ROOT = Path(__file__).resolve().parents[2]
LIB_PATH = Path(__file__).resolve().parent / "native" / "libdogfight_sim.dylib"
WEIGHTS_OUT = REPO_ROOT / "nova" / "src" / "nova_plugin" / "conquest" / "dogfight_mlp_weights.json"
CKPT_DIR = Path(__file__).resolve().parent / "checkpoints"


def ortho_init(layer: nn.Linear, gain: float = math.sqrt(2.0)) -> nn.Linear:
    nn.init.orthogonal_(layer.weight, gain=gain)
    nn.init.constant_(layer.bias, 0.0)
    return layer


class DogfightActorCritic(nn.Module):
    def __init__(self):
        super().__init__()
        self.a_fc1 = ortho_init(nn.Linear(OBS_DIM, H1), math.sqrt(2.0))
        self.a_fc2 = ortho_init(nn.Linear(H1, H2), math.sqrt(2.0))
        self.a_out = ortho_init(nn.Linear(H2, ACT_DIM), 0.01)
        # Sensible flight priors: start thrusting & firing, rarely retro-braking
        with torch.no_grad():
            self.a_out.bias[1] = 1.0   # thrust ~ 73%
            self.a_out.bias[2] = -2.2  # brake  ~ 10%
            self.a_out.bias[3] = 0.5   # fire_primary ~ 62%
            self.a_out.bias[4] = -0.3  # fire_secondary ~ 42%
            self.a_out.bias[5] = -1.5  # disengage ~ 18%
        # Tighter continuous turn std so aiming isn't ruined by random +/-5 deg jitter
        self.turn_log_std = nn.Parameter(torch.tensor([-1.1], dtype=torch.float32))

        self.c_net = nn.Sequential(
            ortho_init(nn.Linear(OBS_DIM, 128), math.sqrt(2.0)),
            nn.Tanh(),
            ortho_init(nn.Linear(128, 64), math.sqrt(2.0)),
            nn.Tanh(),
            ortho_init(nn.Linear(64, 1), 1.0),
        )

    def actor_logits(self, obs: torch.Tensor) -> torch.Tensor:
        h = torch.tanh(self.a_fc1(obs))
        h = torch.tanh(self.a_fc2(h))
        return self.a_out(h)

    def value(self, obs: torch.Tensor) -> torch.Tensor:
        return self.c_net(obs).squeeze(-1)

    def get_action_and_value(
        self, obs: torch.Tensor, action: torch.Tensor | None = None
    ):
        logits = self.actor_logits(obs)
        turn_mean = torch.tanh(logits[:, 0])
        turn_std = torch.exp(self.turn_log_std.clamp(-2.8, -0.35)).expand_as(turn_mean)
        turn_dist = Normal(turn_mean, turn_std)

        # Actions 1..4 are Bernoulli (thrust, brake, fire_primary, fire_secondary)
        bern_logits = logits[:, 1:5]
        bern_dist = Bernoulli(logits=bern_logits)

        # Action 5 is disengage_signal probability (supervised + RL calibrated)
        dis_prob = torch.sigmoid(logits[:, 5])

        if action is None:
            # Keep unclamped sample in buffer for unbiased Normal.log_prob!
            a_turn = turn_dist.sample()
            a_bern = bern_dist.sample()
            action = torch.cat([a_turn.unsqueeze(-1), a_bern, dis_prob.detach().unsqueeze(-1)], dim=-1)

        log_prob = turn_dist.log_prob(action[:, 0]) + bern_dist.log_prob(action[:, 1:5]).sum(dim=-1)
        entropy = turn_dist.entropy() + bern_dist.entropy().sum(dim=-1)
        val = self.value(obs)
        return action, log_prob, entropy, val, logits[:, 5]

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


class NativeDogfightEnv:
    def __init__(self, num_envs: int, stage: int = 1, seed: int = 42, threads: int = 8):
        self.lib = ctypes.CDLL(str(LIB_PATH))
        self.lib.df_create.restype = ctypes.c_void_p
        self.lib.df_create.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_uint64, ctypes.c_int]
        self.lib.df_destroy.argtypes = [ctypes.c_void_p]
        self.lib.df_set_stage.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_float]
        self.lib.df_reset_all.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_void_p]
        self.lib.df_set_league_policy.argtypes = [
            ctypes.c_void_p, ctypes.c_int,
            ctypes.c_void_p, ctypes.c_void_p,
            ctypes.c_void_p, ctypes.c_void_p,
            ctypes.c_void_p, ctypes.c_void_p,
        ]
        self.lib.df_step_batch.argtypes = [
            ctypes.c_void_p, ctypes.c_void_p,
            ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p,
            ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p,
        ]
        self.lib.df_collect_expert_data.argtypes = [
            ctypes.c_int, ctypes.c_uint64, ctypes.c_void_p, ctypes.c_void_p,
        ]

        self.num_envs = num_envs
        self.handle = self.lib.df_create(num_envs, stage, seed, threads)
        self.obs = np.zeros((num_envs, OBS_DIM), dtype=np.float32)
        self.rew = np.zeros(num_envs, dtype=np.float32)
        self.done = np.zeros(num_envs, dtype=np.float32)
        self.won = np.zeros(num_envs, dtype=np.float32)
        self.dmg_dealt = np.zeros(num_envs, dtype=np.float32)
        self.dmg_taken = np.zeros(num_envs, dtype=np.float32)
        self.reset_all(stage)

    def reset_all(self, stage: int) -> np.ndarray:
        self.lib.df_reset_all(self.handle, stage, self.obs.ctypes.data)
        return self.obs

    def set_stage(self, stage: int, heuristic_prob: float):
        self.lib.df_set_stage(self.handle, stage, ctypes.c_float(heuristic_prob))

    def set_league_slot(self, slot: int, model: DogfightActorCritic):
        w1, b1, w2, b2, w3, b3 = model.extract_numpy_weights()
        self.lib.df_set_league_policy(
            self.handle, slot,
            w1.ctypes.data, b1.ctypes.data,
            w2.ctypes.data, b2.ctypes.data,
            w3.ctypes.data, b3.ctypes.data,
        )

    def step(self, actions: np.ndarray):
        act = np.ascontiguousarray(actions, dtype=np.float32)
        self.lib.df_step_batch(
            self.handle,
            act.ctypes.data,
            self.obs.ctypes.data,
            self.rew.ctypes.data,
            self.done.ctypes.data,
            self.won.ctypes.data,
            self.dmg_dealt.ctypes.data,
            self.dmg_taken.ctypes.data,
        )
        return self.obs, self.rew, self.done, self.won, self.dmg_dealt, self.dmg_taken

    def close(self):
        if self.handle:
            self.lib.df_destroy(self.handle)
            self.handle = None


@torch.no_grad()
def evaluate_vs_heuristic(model: DogfightActorCritic, stage: int, episodes: int = 256, seed: int = 999):
    # In eval: test on FULL mixed-tier Arena (stage=2 with 100% FollowAI, matched tiers)
    # so eval reflects BOTH fixed-gun T0..T5 AND turret capital T6..T7!
    env = NativeDogfightEnv(episodes, stage=stage, seed=seed, threads=8)
    env.set_stage(stage, 1.0)  # 100% FollowAI heuristic opponents
    obs = env.reset_all(stage)
    finished = np.zeros(episodes, dtype=bool)
    wins = np.zeros(episodes, dtype=np.float32)
    dmg_d = np.zeros(episodes, dtype=np.float32)
    dmg_t = np.zeros(episodes, dtype=np.float32)
    steps_taken = np.zeros(episodes, dtype=np.float32)

    for _ in range(620):
        obs_t = torch.from_numpy(obs)
        logits = model.actor_logits(obs_t)
        act = torch.empty((episodes, ACT_DIM), dtype=torch.float32)
        act[:, 0] = torch.tanh(logits[:, 0])
        act[:, 1:6] = torch.sigmoid(logits[:, 1:6])
        obs, _rew, done, won, dd, dt = env.step(act.numpy())
        active = ~finished
        dmg_d[active] += dd[active]
        dmg_t[active] += dt[active]
        steps_taken[active] += 1
        newly_done = active & (done > 0.5)
        if newly_done.any():
            wins[newly_done] = won[newly_done]
            finished[newly_done] = True
            if finished.all():
                break

    env.close()
    return {
        "win_rate": float(wins.mean()),
        "mean_dmg_dealt": float(dmg_d.mean()),
        "mean_dmg_taken": float(dmg_t.mean()),
        "mean_len_sec": float(steps_taken.mean() * 0.05),
    }


def export_weights_json(model: DogfightActorCritic, path: Path, meta: dict):
    w1, b1, w2, b2, w3, b3 = model.extract_numpy_weights()

    def quantize_i16(arr: np.ndarray):
        flat = arr.reshape(-1)
        max_abs = float(np.max(np.abs(flat)))
        scale = max(max_abs / 32767.0, 1e-8)
        q = np.clip(np.round(flat / scale), -32767, 32767).astype(np.int32).tolist()
        return q, round(scale, 8)

    qw1, sw1 = quantize_i16(w1)
    qw2, sw2 = quantize_i16(w2)
    qw3, sw3 = quantize_i16(w3)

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
    size_kb = len(text.encode("utf-8")) / 1024.0
    print(f"[Export] Wrote {path} ({size_kb:.2f} KB)")


def bc_warmstart(model: DogfightActorCritic, env: NativeDogfightEnv, samples: int = 240_000, epochs: int = 25):
    print(f"\n=== Phase 0: Behavior Cloning Warm-Start ({samples:,} expert samples, {epochs} epochs) ===")
    t0 = time.perf_counter()
    obs_np = np.zeros((samples, OBS_DIM), dtype=np.float32)
    act_np = np.zeros((samples, ACT_DIM), dtype=np.float32)
    env.lib.df_collect_expert_data(samples, 424242, obs_np.ctypes.data, act_np.ctypes.data)
    print(f"  Collected {samples:,} expert transitions in {time.perf_counter() - t0:.2f}s")

    obs_t = torch.from_numpy(obs_np)
    act_t = torch.from_numpy(act_np)
    opt = torch.optim.Adam(
        list(model.a_fc1.parameters()) + list(model.a_fc2.parameters()) + list(model.a_out.parameters()),
        lr=4e-3,
    )
    bs = 4096
    inds = np.arange(samples)
    for ep in range(1, epochs + 1):
        lr_ep = 4e-3 * (0.15 + 0.85 * 0.5 * (1.0 + math.cos(math.pi * (ep - 1) / max(1, epochs))))
        for pg in opt.param_groups:
            pg["lr"] = lr_ep
        np.random.shuffle(inds)
        tot_loss = 0.0
        batches = 0
        for s in range(0, samples, bs):
            mb = inds[s : s + bs]
            mb_obs = obs_t[mb].clone()
            # Decorrelate weapon-ready flags (obs[6], obs[7]) during BC to prevent
            # causal confusion (otherwise BC learns fire = 1 - primReady and never fires!)
            mb_obs[:, 6] = torch.randint(0, 2, (len(mb),), dtype=torch.float32)
            mb_obs[:, 7] = torch.randint(0, 2, (len(mb),), dtype=torch.float32)
            logits = model.actor_logits(mb_obs)
            pred_turn = torch.tanh(logits[:, 0])
            loss_turn = nn.functional.mse_loss(pred_turn, act_t[mb, 0])
            loss_bern = nn.functional.binary_cross_entropy_with_logits(logits[:, 1:6], act_t[mb, 1:6])
            loss = 2.0 * loss_turn + loss_bern
            opt.zero_grad(set_to_none=True)
            loss.backward()
            opt.step()
            tot_loss += float(loss.item())
            batches += 1
        if ep in (1, 10, epochs):
            print(f"  [BC ep {ep:2d}/{epochs}] loss={tot_loss / max(1, batches):.4f}")

    e1 = evaluate_vs_heuristic(model, stage=1, episodes=160, seed=1001)
    e2 = evaluate_vs_heuristic(model, stage=2, episodes=160, seed=1501)
    e3 = evaluate_vs_heuristic(model, stage=3, episodes=128, seed=2002)
    print(
        f"  [After BC Warm-Start ({time.perf_counter()-t0:.1f}s)] "
        f"Gun1v1={e1['win_rate']*100:.1f}% All1v1={e2['win_rate']*100:.1f}% 4FFA={e3['win_rate']*100:.1f}%"
    )
    return 0.35 * e1["win_rate"] + 0.40 * e2["win_rate"] + 0.25 * e3["win_rate"], e1, e2, e3


def train(args):
    torch.set_num_threads(8)
    torch.manual_seed(args.seed)
    np.random.seed(args.seed)
    CKPT_DIR.mkdir(parents=True, exist_ok=True)

    N = args.num_envs
    T = args.rollout_steps
    batch_size = N * T
    minibatch_size = args.minibatch_size

    stages = [
        ("Stage1_Gun_PPO",      1, args.stage1_steps, 1.00, 0.004, 0.001, 2.0e-4),
        ("Stage2_1v1_SelfPlay", 2, args.stage2_steps, 0.30, 0.003, 0.0008, 1.5e-4),
        ("Stage3_4Ship_FFA",    3, args.stage3_steps, 0.30, 0.002, 0.0004, 1.0e-4),
    ]

    model = DogfightActorCritic()
    optimizer = torch.optim.Adam(model.parameters(), lr=3e-4, eps=1e-5)
    env = NativeDogfightEnv(N, stage=1, seed=args.seed, threads=8)

    if args.bc_epochs > 0:
        bc_score, e1_bc, e2_bc, e3_bc = bc_warmstart(model, env, samples=260_000, epochs=args.bc_epochs)
        best_combined_score = bc_score
        torch.save(model.state_dict(), CKPT_DIR / "dogfight_best.pt")
        export_weights_json(
            model,
            WEIGHTS_OUT,
            {
                "steps": 0,
                "winRateVsFollowAi": round(e2_bc["win_rate"], 4),
                "gunWinRateVsFollowAi": round(e1_bc["win_rate"], 4),
                "ffaWinRate": round(e3_bc["win_rate"], 4),
            },
        )
        # Initialize critic for 5 fast warmup rollouts? No, PPO's first few updates adapt critic fast with lower actor lr!
        with torch.no_grad():
            model.turn_log_std.fill_(-1.4)  # tight std=0.25 to preserve BC precision during RL!
    else:
        best_combined_score = -1.0

    obs_buf = torch.zeros((T, N, OBS_DIM), dtype=torch.float32)
    act_buf = torch.zeros((T, N, ACT_DIM), dtype=torch.float32)
    logp_buf = torch.zeros((T, N), dtype=torch.float32)
    rew_buf = torch.zeros((T, N), dtype=torch.float32)
    done_buf = torch.zeros((T, N), dtype=torch.float32)
    val_buf = torch.zeros((T, N), dtype=torch.float32)

    global_steps = 0
    league_idx = 0
    t_start = time.perf_counter()

    for stage_name, stage_id, stage_steps, heur_prob, ent_start, ent_end, stage_lr in stages:
        print(f"\n=== Starting {stage_name} (stage={stage_id}, steps={stage_steps:,}, heur_prob={heur_prob}) ===")
        env.set_stage(stage_id, heur_prob)
        obs_np = env.reset_all(stage_id)
        num_updates = max(1, stage_steps // batch_size)

        # Seed league slot 0 at start of stage 2/3 with current policy
        if stage_id >= 2:
            env.set_league_slot(league_idx % MAX_LEAGUE, model)
            league_idx += 1

        for upd in range(1, num_updates + 1):
            frac = (upd - 1) / max(1, num_updates)
            lr_now = stage_lr * (1.0 - 0.75 * frac)
            ent_coef = ent_start + (ent_end - ent_start) * frac
            for pg in optimizer.param_groups:
                pg["lr"] = lr_now

            ep_wins = []
            ep_rews = np.zeros(N, dtype=np.float32)
            completed_rews = []

            # Rollout
            with torch.no_grad():
                for step in range(T):
                    obs_t = torch.from_numpy(obs_np.copy())
                    obs_buf[step] = obs_t
                    action, logp, _ent, val, _dis = model.get_action_and_value(obs_t)
                    act_buf[step] = action
                    logp_buf[step] = logp
                    val_buf[step] = val

                    act_for_env = action.numpy()
                    act_for_env[:, 0] = np.clip(act_for_env[:, 0], -1.0, 1.0)
                    obs_np, rew_np, done_np, won_np, _dd, _dt = env.step(act_for_env)
                    rew_buf[step] = torch.from_numpy(rew_np)
                    done_buf[step] = torch.from_numpy(done_np)
                    ep_rews += rew_np

                    done_mask = done_np > 0.5
                    if done_mask.any():
                        ep_wins.extend(won_np[done_mask].tolist())
                        completed_rews.extend(ep_rews[done_mask].tolist())
                        ep_rews[done_mask] = 0.0

                next_val = model.value(torch.from_numpy(obs_np.copy()))

            global_steps += batch_size

            # GAE
            adv_buf = torch.zeros((T, N), dtype=torch.float32)
            last_gae = torch.zeros(N, dtype=torch.float32)
            gamma = 0.99
            gae_lambda = 0.95
            for t in reversed(range(T)):
                next_nonterm = 1.0 - done_buf[t]
                next_v = next_val if t == T - 1 else val_buf[t + 1]
                delta = rew_buf[t] + gamma * next_v * next_nonterm - val_buf[t]
                last_gae = delta + gamma * gae_lambda * next_nonterm * last_gae
                adv_buf[t] = last_gae
            ret_buf = adv_buf + val_buf

            b_obs = obs_buf.reshape(-1, OBS_DIM)
            b_act = act_buf.reshape(-1, ACT_DIM)
            b_logp = logp_buf.reshape(-1)
            b_adv = adv_buf.reshape(-1)
            b_ret = ret_buf.reshape(-1)
            b_val = val_buf.reshape(-1)

            # Supervised disengage target from observation features:
            # obs[3]=selfShield, obs[4]=selfArmor, obs[17]=clamp(log2(selfR/oppR)*0.5, -1, 1)
            # oppR > 1.35 * selfR => log2(selfR/oppR)*0.5 < -0.216
            self_hp_proxy = 0.5 * (b_obs[:, 3] + b_obs[:, 4])
            rel_rating = b_obs[:, 17]
            dis_target = ((rel_rating < -0.22) | ((self_hp_proxy < 0.30) & (rel_rating < 0.05))).float()

            # PPO epochs
            inds = np.arange(batch_size)
            for _ep in range(args.ppo_epochs):
                np.random.shuffle(inds)
                for start in range(0, batch_size, minibatch_size):
                    mb = inds[start : start + minibatch_size]
                    _, new_logp, ent, new_val, dis_logit = model.get_action_and_value(b_obs[mb], b_act[mb])
                    logratio = new_logp - b_logp[mb]
                    ratio = logratio.exp()

                    mb_adv = b_adv[mb]
                    mb_adv = (mb_adv - mb_adv.mean()) / (mb_adv.std() + 1e-8)

                    pg1 = -mb_adv * ratio
                    pg2 = -mb_adv * torch.clamp(ratio, 1.0 - 0.2, 1.0 + 0.2)
                    pg_loss = torch.max(pg1, pg2).mean()

                    v_loss = 0.5 * ((new_val - b_ret[mb]) ** 2).mean()
                    ent_loss = ent.mean()
                    dis_loss = nn.functional.binary_cross_entropy_with_logits(dis_logit, dis_target[mb])

                    if stage_id == 1 and args.bc_epochs > 0 and upd <= 5:
                        # Critic warmup: fit value function before updating BC-initialized actor!
                        loss = 0.5 * v_loss
                    else:
                        loss = pg_loss - ent_coef * ent_loss + 0.5 * v_loss + 0.15 * dis_loss

                    optimizer.zero_grad(set_to_none=True)
                    loss.backward()
                    nn.utils.clip_grad_norm_(model.parameters(), 0.5)
                    optimizer.step()

            # Update self-play league every 12 updates in Stage 2/3
            if stage_id >= 2 and upd % 12 == 0:
                env.set_league_slot(league_idx % MAX_LEAGUE, model)
                league_idx += 1

            if upd % 15 == 0 or upd == num_updates:
                sps = global_steps / max(1e-3, time.perf_counter() - t_start)
                wr_train = float(np.mean(ep_wins)) if ep_wins else 0.0
                rm_train = float(np.mean(completed_rews)) if completed_rews else 0.0
                e1 = evaluate_vs_heuristic(model, stage=1, episodes=160, seed=1001)
                e2 = evaluate_vs_heuristic(model, stage=2, episodes=160, seed=1501)
                e3 = evaluate_vs_heuristic(model, stage=3, episodes=128, seed=2002)
                combined = 0.35 * e1["win_rate"] + 0.40 * e2["win_rate"] + 0.25 * e3["win_rate"]
                print(
                    f"[{stage_name} {upd:3d}/{num_updates}] steps={global_steps/1e6:5.2f}M "
                    f"sps={sps/1e3:5.1f}k | trainWR={wr_train*100:5.1f}% rew={rm_train:+5.2f} | "
                    f"Gun1v1={e1['win_rate']*100:5.1f}% All1v1={e2['win_rate']*100:5.1f}% "
                    f"(dd={e2['mean_dmg_dealt']:.2f}/dt={e2['mean_dmg_taken']:.2f}) | "
                    f"4FFA={e3['win_rate']*100:5.1f}%"
                )
                if combined > best_combined_score:
                    best_combined_score = combined
                    torch.save(model.state_dict(), CKPT_DIR / "dogfight_best.pt")
                    export_weights_json(
                        model,
                        WEIGHTS_OUT,
                        {
                            "steps": global_steps,
                            "winRateVsFollowAi": round(e2["win_rate"], 4),
                            "gunWinRateVsFollowAi": round(e1["win_rate"], 4),
                            "ffaWinRate": round(e3["win_rate"], 4),
                        },
                    )

    env.close()
    # Final load best checkpoint & evaluate
    best_path = CKPT_DIR / "dogfight_best.pt"
    if best_path.exists():
        model.load_state_dict(torch.load(best_path, map_location="cpu"))
    e1_final = evaluate_vs_heuristic(model, stage=1, episodes=300, seed=7777)
    e2_final = evaluate_vs_heuristic(model, stage=2, episodes=300, seed=7999)
    e3_final = evaluate_vs_heuristic(model, stage=3, episodes=240, seed=8888)
    print(f"\n=== FINAL DOGFIGHTER EVALUATION (C++ Parity Sim) ===")
    print(f"  Gun1v1 vs FollowAI (300 bouts): {e1_final['win_rate']*100:.1f}% win rate "
          f"(dmgDealt={e1_final['mean_dmg_dealt']:.2f}, dmgTaken={e1_final['mean_dmg_taken']:.2f}, len={e1_final['mean_len_sec']:.1f}s)")
    print(f"  All1v1 vs FollowAI (300 bouts): {e2_final['win_rate']*100:.1f}% win rate "
          f"(dmgDealt={e2_final['mean_dmg_dealt']:.2f}, dmgTaken={e2_final['mean_dmg_taken']:.2f}, len={e2_final['mean_len_sec']:.1f}s)")
    print(f"  4-Ship FFA vs FollowAI (240 bouts): {e3_final['win_rate']*100:.1f}% win rate "
          f"(dmgDealt={e3_final['mean_dmg_dealt']:.2f}, dmgTaken={e3_final['mean_dmg_taken']:.2f}, len={e3_final['mean_len_sec']:.1f}s)")
    export_weights_json(
        model,
        WEIGHTS_OUT,
        {
            "steps": global_steps,
            "winRateVsFollowAi": round(e2_final["win_rate"], 4),
            "gunWinRateVsFollowAi": round(e1_final["win_rate"], 4),
            "ffaWinRate": round(e3_final["win_rate"], 4),
        },
    )


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("--num-envs", type=int, default=1024)
    p.add_argument("--rollout-steps", type=int, default=128)
    p.add_argument("--minibatch-size", type=int, default=4096)
    p.add_argument("--ppo-epochs", type=int, default=4)
    p.add_argument("--stage1-steps", type=int, default=12_000_000)
    p.add_argument("--stage2-steps", type=int, default=20_000_000)
    p.add_argument("--stage3-steps", type=int, default=18_000_000)
    p.add_argument("--bc-epochs", type=int, default=30)
    p.add_argument("--seed", type=int, default=42)
    train(p.parse_args())
