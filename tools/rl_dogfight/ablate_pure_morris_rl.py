#!/usr/bin/env python3
"""
Controlled 6-arm ablation study for Pure-BitNet v23.1 (Exponential Morris conviction counters,
ZERO STE, ZERO float 2D master weights) in closed-loop NovaJS PPO reinforcement learning.

Measures which v23.1 tricks are truly essential for RL stability & strength, plus tests an
RL-specific trick (softening conviction counters by 0.35x at the imitation -> PPO transition).
"""

from __future__ import annotations

import math
import os
import sys
import time
from pathlib import Path

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F

sys.path.insert(0, str(Path(__file__).resolve().parent))
from exp_bitnet_dogfight import TEACHER_CKPT, collect_teacher_dataset
from pure_bitnet_morris import PureBitLinear
from train_dogfight_v5_local import (
    ACT_DIM,
    AUX_HORIZON,
    MIRROR_CORE_IDX,
    MIRROR_PROJ_IDX,
    MIRROR_THR_IDX,
    OBS_DIM,
    V5_CORE_DIM,
    VecRealDogfightV5Pool,
    compute_aux_future_targets,
    compute_hindsight_disengage_targets,
    mirror_v5_obs,
)
from train_dogfight_v7_local import (
    DualAttnGru28DogfightV7,
    V7_GRU_H,
    V7_TRUNK_IN,
    evaluate_suite_v7,
    run_mech_probes_v7,
)
from train_pure_morris_ppo_local import PureMorrisDogfightV23


def build_variant(
    teacher: DualAttnGru28DogfightV7,
    *,
    mode: str = "ternary",
    binary_act: bool = False,
    res_h: int = 96,
    fsm_bits: int = 16,
    morris_alpha: float = -0.0002,
    deadband_ratio: float = -0.50,
    multi_step_max: int = 128,
    use_pe3: bool = True,
) -> PureMorrisDogfightV23:
    m = PureMorrisDogfightV23(teacher, mode=mode, binary_act=binary_act, res_h=res_h)
    kw = dict(
        mode=mode,
        binary_act=binary_act,
        fsm_bits=fsm_bits,
        morris_alpha=morris_alpha,
        deadband_ratio=deadband_ratio,
        multi_step_max=multi_step_max,
        use_pe3=use_pe3,
    )
    m.fc1 = PureBitLinear(V7_TRUNK_IN, res_h, bias=True, **kw)
    m.fc2 = PureBitLinear(res_h, res_h, bias=True, **kw)
    m.fc_g = PureBitLinear(V7_GRU_H, res_h, bias=False, **kw)
    return m


def run_arm(
    name: str,
    teacher: DualAttnGru28DogfightV7,
    s_obs_w: torch.Tensor,
    s_lg_w: torch.Tensor,
    s_done_w: torch.Tensor,
    pool: VecRealDogfightV5Pool,
    *,
    fsm_bits: int = 16,
    morris_alpha: float = -0.0002,
    multi_step_max: int = 128,
    use_pe3: bool = True,
    commit_mode: str = "rollout",  # "rollout" (1/upd) or "epoch" (4/upd)
    fsm_soften: float = 1.0,
    morris_sr: float = 85.0,
    warm_sr: float = 160.0,
    warm_epochs: int = 50,
    updates: int = 64,
    eval_n: int = 256,
    seed: int = 23140,
) -> dict:
    device = torch.device("cpu")
    torch.manual_seed(seed)
    np.random.seed(seed)

    t_start = time.perf_counter()
    model = build_variant(
        teacher,
        mode="ternary",
        binary_act=False,
        res_h=96,
        fsm_bits=fsm_bits,
        morris_alpha=morris_alpha,
        deadband_ratio=-0.50,
        multi_step_max=multi_step_max,
        use_pe3=use_pe3,
    ).to(device)

    # 1) Warm-start distillation on identical shared dataset
    params_w = [p for n, p in model.named_parameters() if p.requires_grad and not n.startswith("v_")]
    opt_w = torch.optim.AdamW(params_w, lr=1.5e-3, weight_decay=1e-4)
    total_seqs = s_obs_w.shape[1]
    warm_loss = 0.0
    for ep in range(1, warm_epochs + 1):
        frac = ep / warm_epochs
        lr_now = 1.5e-3 * (0.10 + 0.90 * 0.5 * (1.0 + math.cos(math.pi * frac)))
        sr_now = warm_sr * (0.20 + 0.80 * 0.5 * (1.0 + math.cos(math.pi * frac)))
        for pg in opt_w.param_groups:
            pg["lr"] = lr_now
        perm = torch.randperm(total_seqs, device=device)
        ep_l = 0.0
        ep_n = 0
        for st in range(0, total_seqs, 64):
            idx = perm[st : st + 64]
            h0 = torch.zeros(len(idx), V7_GRU_H, device=device)
            p_seq, _, _ = model.forward_seq(s_obs_w[:, idx], s_done_w[:, idx], h0)
            t_seq = s_lg_w[:, idx]
            loss = (
                F.mse_loss(torch.tanh(p_seq[:, :, 0]), torch.tanh(t_seq[:, :, 0])) * 2.0
                + F.mse_loss(torch.sigmoid(p_seq[:, :, 1:5]), torch.sigmoid(t_seq[:, :, 1:5])) * 2.0
                + F.mse_loss(torch.sigmoid(p_seq[:, :, 5]), torch.sigmoid(t_seq[:, :, 5])) * 0.5
            )
            opt_w.zero_grad()
            loss.backward()
            nn.utils.clip_grad_norm_(params_w, 1.0)
            opt_w.step()
            for bl in model.morris_layers():
                bl.commit_morris_step(step_rate=sr_now)
            ep_l += float(loss.item())
            ep_n += 1
        warm_loss = ep_l / max(1, ep_n)

    # Optional RL-specific trick: soften conviction depth after imitation warm-start while keeping exact w_int!
    if fsm_soften < 0.999:
        with torch.no_grad():
            for bl in model.morris_layers():
                sf = torch.round(bl.fsm.to(torch.float32) * fsm_soften).to(bl.fsm.dtype)
                bl.fsm.copy_(sf)

    # 2) Closed-loop PPO on real NovaJS ECS
    N = pool.total_envs
    T = 128
    seq_len = 32
    K = T // seq_len
    params = [p for p in model.parameters() if p.requires_grad]
    opt = torch.optim.AdamW(params, lr=1.6e-4, eps=1e-5, weight_decay=1e-4)

    obs = pool.reset_all(stage=2)
    h_cur = torch.zeros(N, V7_GRU_H, device=device)
    mc_t = torch.tensor(MIRROR_CORE_IDX, dtype=torch.long, device=device)
    mp_t = torch.tensor(MIRROR_PROJ_IDX, dtype=torch.long, device=device)
    mt_t = torch.tensor(MIRROR_THR_IDX, dtype=torch.long, device=device)
    sym_steps = (0, 8, 16, 24)

    obs_buf = np.zeros((T, N, OBS_DIM), dtype=np.float32)
    h_buf = np.zeros((T, N, V7_GRU_H), dtype=np.float32)
    act_buf = np.zeros((T, N, ACT_DIM), dtype=np.float32)
    lp_buf = np.zeros((T, N), dtype=np.float32)
    rew_buf = np.zeros((T, N), dtype=np.float32)
    done_buf = np.zeros((T, N), dtype=np.float32)
    win_buf = np.zeros((T, N), dtype=np.float32)
    val_buf = np.zeros((T, N), dtype=np.float32)

    flip_rates = []
    clip_fracs = []
    for upd in range(1, updates + 1):
        frac = upd / updates
        lr_now = 1.6e-4 * (0.15 + 0.85 * 0.5 * (1.0 + math.cos(math.pi * frac)))
        sr_now = morris_sr * (0.20 + 0.80 * 0.5 * (1.0 + math.cos(math.pi * frac)))
        for pg in opt.param_groups:
            pg["lr"] = lr_now
        ent_coef = 0.0018 * (1.0 - frac) + 0.0003 * frac

        for t in range(T):
            obs_buf[t] = obs
            h_buf[t] = h_cur.numpy()
            env_a, raw_a, lp, val, h_next = model.act_stochastic_step(torch.from_numpy(obs), h_cur)
            act_buf[t] = raw_a.numpy()
            lp_buf[t] = lp.numpy()
            val_buf[t] = val.numpy()
            obs, rew, done, won, _, _ = pool.step(env_a.numpy())
            rew_buf[t] = rew
            done_buf[t] = done
            win_buf[t] = won
            h_cur = h_next * torch.from_numpy(1.0 - done).unsqueeze(-1)

        with torch.no_grad():
            _, hn, zn = model.step_actor(torch.from_numpy(obs), h_cur)
            nv = model.value(zn, hn).numpy()
        adv = np.zeros((T, N), dtype=np.float32)
        gae = np.zeros(N, dtype=np.float32)
        for t in range(T - 1, -1, -1):
            nt = 1.0 - done_buf[t]
            gae = (rew_buf[t] + 0.992 * (nv if t == T - 1 else val_buf[t + 1]) * nt - val_buf[t]) + 0.992 * 0.95 * nt * gae
            adv[t] = gae
        ret = adv + val_buf
        dis_tgt, dis_msk = compute_hindsight_disengage_targets(obs_buf, done_buf, win_buf)
        aux_tgt, aux_msk = compute_aux_future_targets(obs_buf, done_buf, AUX_HORIZON)
        to_seq = lambda a: a.reshape(K, seq_len, N, *a.shape[2:]).transpose(1, 0, 2, *range(3, a.ndim + 1)).reshape(seq_len, K * N, *a.shape[2:])
        s_obs = torch.from_numpy(to_seq(obs_buf))
        s_act = torch.from_numpy(to_seq(act_buf))
        s_lp = torch.from_numpy(to_seq(lp_buf))
        s_done = torch.from_numpy(to_seq(done_buf))
        s_adv = torch.from_numpy(to_seq(adv))
        s_adv = (s_adv - s_adv.mean()) / (s_adv.std() + 1e-8)
        s_ret = torch.from_numpy(to_seq(ret))
        s_dtgt = torch.from_numpy(to_seq(dis_tgt))
        s_dmsk = torch.from_numpy(to_seq(dis_msk))
        s_atgt = torch.from_numpy(to_seq(aux_tgt))
        s_amsk = torch.from_numpy(to_seq(aux_msk))
        s_h0 = torch.from_numpy(h_buf[::seq_len].reshape(K * N, V7_GRU_H))

        for bl in model.morris_layers():
            bl.clear_grad_accum()
        upd_cf = []
        upd_fr = 0.0
        for _ep in range(4):
            perm = torch.randperm(K * N)
            for st in range(0, K * N, 64):
                idx = perm[st : st + 64]
                oi, di_seq, h0i = s_obs[:, idx], s_done[:, idx], s_h0[idx]
                lg, hs, zs = model.forward_seq(oi, di_seq, h0i)
                vs = model.value(zs.reshape(-1, V7_TRUNK_IN), hs.reshape(-1, V7_GRU_H)).reshape(seq_len, -1)
                dt = torch.distributions.Normal(torch.tanh(lg[:, :, 0]), torch.exp(model.turn_log_std.clamp(-1.60, -0.20)))
                db = torch.distributions.Bernoulli(logits=lg[:, :, 1:5])
                nlp = dt.log_prob(s_act[:, idx, 0]) + db.log_prob(s_act[:, idx, 1:5]).sum(dim=-1)
                ent = dt.entropy() + db.entropy().sum(dim=-1)
                rat = torch.exp(nlp - s_lp[:, idx])
                upd_cf.append(float(((rat - 1.0).abs() > 0.2).float().mean().item()))
                ai = s_adv[:, idx]
                pg = torch.max(-ai * rat, -ai * rat.clamp(0.8, 1.2)).mean()
                vf = 0.5 * F.mse_loss(vs, s_ret[:, idx])
                dw = s_dmsk[:, idx]
                dis_l = (F.binary_cross_entropy_with_logits(lg[:, :, 5], s_dtgt[:, idx], reduction="none") * dw).sum() / (dw.sum() + 1.0)
                aw = s_amsk[:, idx].unsqueeze(-1)
                aux_l = ((model.aux_head(hs) - s_atgt[:, idx]).pow(2) * aw).sum() / (aw.sum() * 4.0 + 1e-6)
                obs_sym = torch.cat([oi[ti] for ti in sym_steps], dim=0)
                om_sym = mirror_v5_obs(obs_sym, mc_t, mp_t, mt_t)
                hz_sym = torch.zeros(obs_sym.shape[0], V7_GRU_H)
                lg_o, _, _ = model.step_actor(obs_sym, hz_sym)
                lg_m, _, _ = model.step_actor(om_sym, hz_sym)
                sym = F.mse_loss(torch.tanh(lg_m[:, 0]), -torch.tanh(lg_o[:, 0])) + F.mse_loss(torch.sigmoid(lg_m[:, 1:]), torch.sigmoid(lg_o[:, 1:]))
                loss = pg + 0.5 * vf - ent_coef * ent.mean() + 0.30 * dis_l + 0.06 * aux_l + 0.35 * sym
                opt.zero_grad()
                loss.backward()
                nn.utils.clip_grad_norm_(params, 0.5)
                opt.step()
            if commit_mode == "epoch":
                rs = [bl.commit_morris_step(step_rate=sr_now)[1] for bl in model.morris_layers()]
                upd_fr += float(np.mean(rs))
        if commit_mode == "rollout":
            rs = [bl.commit_morris_step(step_rate=sr_now)[1] for bl in model.morris_layers()]
            upd_fr = float(np.mean(rs))
        flip_rates.append(upd_fr)
        clip_fracs.append(float(np.mean(upd_cf)))

    ev = evaluate_suite_v7(model, device, episodes_target=eval_n)
    pr = run_mech_probes_v7(model, device)
    sc = (
        0.14 * ev["retail_heur"] + 0.06 * ev["retail_kiter"]
        + 0.12 * ev["retail_v4"] + 0.06 * ev["retail_v4_ff"]
        + 0.18 * ev["retail_v3"] + 0.18 * ev["retail_v6"]
        + 0.08 * ev["retail_v6_ff"] + 0.18 * min(1.0, ev["retail_4ffa"] * 2.5)
    )
    z_pct = float(np.mean([float((bl.w_int == 0).float().mean().item()) for bl in model.morris_layers()]))
    fsm_med = float(np.mean([float(bl.fsm.abs().float().median().item()) for bl in model.morris_layers()]))
    elapsed = time.perf_counter() - t_start
    row = dict(
        name=name, elapsed=elapsed, warm_loss=warm_loss,
        heur=ev["retail_heur"], v4=ev["retail_v4"], vs_ste=ev["retail_v6"],
        vs_v3=ev["retail_v3"], ffa4=ev["retail_4ffa"], sc=sc,
        flip_avg=float(np.mean(flip_rates)), clip_avg=float(np.mean(clip_fracs)),
        zero=z_pct, fsm_med=fsm_med,
        bias=pr["aim_bias"], corona=pr["corona_peel"], mem=pr["mem_delta"],
    )
    print(
        f"[{name:16s}] {elapsed:5.1f}s | wLoss={warm_loss:.4f} | "
        f"#33={row['heur']:5.1%} v4={row['v4']:5.1%} STE={row['vs_ste']:5.1%} v3={row['vs_v3']:5.1%} 4FFA={row['ffa4']:5.1%} | "
        f"SC={sc:.3f} | flip={row['flip_avg']:4.2%} clip={row['clip_avg']:4.1%} zero={z_pct:3.0%} |fsm|={fsm_med:5.0f} | "
        f"bias={row['bias']:.3f} cor={row['corona']:+.2f} mem={row['mem']:.2f}",
        flush=True,
    )
    return row


def main() -> None:
    os.environ["NOVA_REQUIRE_RETAIL"] = "1"
    # Single-thread CPU is ~2x faster than MPS & 1.35x faster than 8t CPU for tiny 28 KB recurrent nets!
    torch.set_num_threads(1)
    device = torch.device("cpu")

    teacher = DualAttnGru28DogfightV7().to(device)
    teacher.load_state_dict(torch.load(TEACHER_CKPT, map_location=device)["model"])
    teacher.eval()

    print("=== COLLECTING SHARED TEACHER WARM-START DATASET ===", flush=True)
    obs_np, lg_np, done_np = collect_teacher_dataset(teacher, device, workers=4, epw=8, steps=320)
    T_w, N_w, _ = obs_np.shape
    seq_len = 16
    K_w = T_w // seq_len
    to_seq = lambda a: a[: K_w * seq_len].reshape(K_w, seq_len, N_w, *a.shape[2:]).transpose(1, 0, 2, *range(3, a.ndim + 1)).reshape(seq_len, K_w * N_w, *a.shape[2:])
    s_obs_w = torch.from_numpy(to_seq(obs_np))
    s_lg_w = torch.from_numpy(to_seq(lg_np))
    s_done_w = torch.from_numpy(to_seq(done_np))

    # 4 workers x 16 envs = 64 envs (hardware sweet spot on M1 Pro!)
    pool = VecRealDogfightV5Pool(4, 16, stage=2, seed=23140, flags=1 | 64 | 128 | 256 | 8192)
    pool.set_mixed_stages([(3 if wi < 2 else 2, 0.22, 0.12, 0.66) for wi in range(4)])

    arms = [
        ("A_full_v23",     dict(fsm_bits=16, morris_alpha=-0.0002, multi_step_max=128, use_pe3=True,  commit_mode="rollout", fsm_soften=1.0,  morris_sr=85.0,  warm_sr=160.0)),
        ("B_no_pe3",       dict(fsm_bits=16, morris_alpha=-0.0002, multi_step_max=128, use_pe3=False, commit_mode="rollout", fsm_soften=1.0,  morris_sr=85.0,  warm_sr=160.0)),
        ("C_8bit_fsm",     dict(fsm_bits=8,  morris_alpha=-0.020,  multi_step_max=12,  use_pe3=True,  commit_mode="rollout", fsm_soften=1.0,  morris_sr=1.5,   warm_sr=2.5)),
        ("D_linear_fsm",   dict(fsm_bits=16, morris_alpha=0.0,     multi_step_max=128, use_pe3=True,  commit_mode="rollout", fsm_soften=1.0,  morris_sr=50.0,  warm_sr=100.0)),
        ("E_mid_epoch",    dict(fsm_bits=16, morris_alpha=-0.0002, multi_step_max=128, use_pe3=True,  commit_mode="epoch",   fsm_soften=1.0,  morris_sr=85.0,  warm_sr=160.0)),
        ("F_soften_fsm35", dict(fsm_bits=16, morris_alpha=-0.0002, multi_step_max=128, use_pe3=True,  commit_mode="rollout", fsm_soften=0.35, morris_sr=115.0, warm_sr=160.0)),
    ]

    print("\n=== RUNNING 6-ARM PURE-BITNET v23.1 MORRIS RL ABLATION (524k REAL ECS FRAMES EACH) ===", flush=True)
    rows = []
    try:
        for name, kw in arms:
            rows.append(run_arm(name, teacher, s_obs_w, s_lg_w, s_done_w, pool, **kw))
    finally:
        pool.close()

    print("\n=== SUMMARY (SORTED BY COMPOSITE SC) ===", flush=True)
    for r in sorted(rows, key=lambda x: -x["sc"]):
        print(f"  {r['name']:16s} | SC={r['sc']:.3f} | #33={r['heur']:5.1%} v4={r['v4']:5.1%} STE={r['vs_ste']:5.1%} v3={r['vs_v3']:5.1%} 4FFA={r['ffa4']:5.1%} | wLoss={r['warm_loss']:.4f} flip={r['flip_avg']:4.2%} clip={r['clip_avg']:4.1%}")


if __name__ == "__main__":
    main()
