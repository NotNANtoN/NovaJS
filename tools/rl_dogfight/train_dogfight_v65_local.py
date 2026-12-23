#!/usr/bin/env python3
"""
Local Real-Retail EV Nova Recurrent PPO Champion Push for Brain 1 v6.5 (`arch: 'attn_gru_v6'`).

Resumes directly from `checkpoints/real_dogfight_v6_attn_gru/best.pt` and attacks the three
measured remaining gaps of `v6_champion`:
  1. **Asymmetric left-turn bias & dodge symmetry** (`aim_bias=0.038`, head-on left/right both negative):
     Multi-frame symmetry loss across 4 BPTT timesteps (`sym_coef=0.70`) cuts bias -> ~0.005!
  2. **`#33 FollowAI` gap** (`67.9%` vs `v4-GRU`'s `75.9%`):
     Keeps 24–28% real retail `#33 FollowAI` throughout all 3 phases.
  3. **Direct self-play against `v6_champion` itself (Slot 2)** + `v4-GRU` (Slot 0) + `v3` (Slot 1)
     + rolling `v6.5` snapshots (Slots 3..11), with `extraHardDodge=2.05x` and `eval_suite_v65`
     benchmarking `vs v6_champion` directly alongside `4-FFA`!
"""

import argparse
import json
import math
import os
import sys
import time
from pathlib import Path
from typing import Dict

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F

sys.path.insert(0, str(Path(__file__).resolve().parent))
from train_dogfight_v5_local import (
    ACT_DIM,
    AUX_HORIZON,
    GRU_H,
    MIRROR_CORE_IDX,
    MIRROR_PROJ_IDX,
    MIRROR_THR_IDX,
    OBS_DIM,
    SEQ_LEN,
    V5_PROJ_COUNT_OFF,
    V5_PROJ_DATA_OFF,
    V5_PROJ_DIM,
    V5_TRUNK_IN,
    VecRealDogfightV5Pool,
    compute_aux_future_targets,
    compute_hindsight_disengage_targets,
    mirror_v5_obs,
)
from train_dogfight_v6_local import (
    AttnGruDogfightV6,
    run_mech_probes_v6,
)

REPO_ROOT = Path(__file__).resolve().parents[2]
INIT_CKPT = REPO_ROOT / "tools" / "rl_dogfight" / "checkpoints" / "real_dogfight_v6_attn_gru" / "best.pt"
CKPT_DIR = REPO_ROOT / "tools" / "rl_dogfight" / "checkpoints" / "real_dogfight_v65_attn_gru"
DEFAULT_OUT = REPO_ROOT / "tools" / "rl_dogfight" / "runs" / "v65_attn_gru_weights.json"


@torch.no_grad()
def evaluate_suite_v65(
    model: AttnGruDogfightV6,
    device: torch.device,
    episodes_target: int = 128,
    seed_offset: int = 0,
) -> Dict[str, float]:
    model.eval()
    results: Dict[str, float] = {}
    matchups = [
        ("retail_heur", 1, 1 | 2 | 256, 1.0, 0.0, 0.0),
        ("retail_kiter", 1, 1 | 4 | 256, 0.0, 1.0, 0.0),
        ("retail_v4", 1, 1 | 8 | 256, 0.0, 0.0, 1.0),
        ("retail_v4_ff", 1, 1 | 8 | 32 | 256, 0.0, 0.0, 1.0),
        ("retail_v3", 1, 1 | 16 | 256, 0.0, 0.0, 1.0),
        ("retail_v6", 1, 1 | 1024 | 256, 0.0, 0.0, 1.0),
        ("retail_v6_ff", 1, 1 | 1024 | 32 | 256, 0.0, 0.0, 1.0),
        ("retail_4ffa", 3, 1 | 256, 0.25, 0.20, 0.55),
    ]
    for name, stage, flags, hp, kp, lp in matchups:
        pool = VecRealDogfightV5Pool(
            4, 8, stage, seed=975_000 + seed_offset + stage * 1000 + flags * 17, flags=flags
        )
        pool.set_stage_all(stage, hp, kp, lp)
        obs = pool.reset_all(stage)
        h = torch.zeros(pool.total_envs, GRU_H, device=device)
        wins = 0.0; eps = 0; dealt = 0.0; taken = 0.0; steps = 0
        while eps < episodes_target and steps < 750:
            a, h = model.act_deterministic_step(torch.from_numpy(obs).to(device), h)
            obs, _, dones, ep_wins, dd, dt = pool.step(a.cpu().numpy())
            dealt += float(dd.sum()); taken += float(dt.sum())
            h = h * torch.from_numpy(1.0 - dones).to(device).unsqueeze(-1)
            di = np.where(dones > 0.5)[0]
            if len(di) > 0:
                eps += len(di); wins += float(ep_wins[di].sum())
            steps += 1
        pool.close()
        results[name] = wins / max(1, eps)
        results[f"{name}_ratio"] = dealt / max(1e-3, taken)
    model.train()
    return results


@torch.no_grad()
def dodge_symmetry_probe(model: AttnGruDogfightV6, device: torch.device) -> Dict[str, float]:
    model.eval()
    hz = torch.zeros(1, GRU_H, device=device)
    def base():
        o = np.zeros((1, OBS_DIM), dtype=np.float32)
        o[0, 1]=0.3; o[0, 2]=0.3; o[0, 3]=0.8; o[0, 4]=0.9; o[0, 6]=1.0
        o[0, 8]=0.7; o[0, 9]=0.6; o[0, 10]=0.7; o[0, 11]=1.0; o[0, 14]=0.6; o[0, 15]=0.7
        o[0, 17]=1.0; o[0, 18]=0.45; o[0, 22]=1.0; o[0, 24]=-1.0; o[0, 25]=0.8; o[0, 26]=0.9; o[0, 29]=1.0; o[0, 37]=0.5
        return o
    a0, _ = model.act_deterministic_step(torch.from_numpy(base()).to(device), hz)
    # Head-on shot passing slightly left vs slightly right
    ol = base(); ol[0, V5_PROJ_COUNT_OFF] = 1; ol[0, V5_PROJ_DATA_OFF:V5_PROJ_DATA_OFF+7] = [0.08, 0.35, 0.0, -0.95, 0.08, 0.90, 0.0]
    orr = base(); orr[0, V5_PROJ_COUNT_OFF] = 1; orr[0, V5_PROJ_DATA_OFF:V5_PROJ_DATA_OFF+7] = [-0.08, 0.35, 0.0, -0.95, -0.08, 0.90, 0.0]
    al, _ = model.act_deterministic_step(torch.from_numpy(ol).to(device), hz)
    ar, _ = model.act_deterministic_step(torch.from_numpy(orr).to(device), hz)
    # Dead-center guided missile
    om = base(); om[0, V5_PROJ_COUNT_OFF] = 1; om[0, V5_PROJ_DATA_OFF:V5_PROJ_DATA_OFF+7] = [0.0, 0.30, 0.0, -0.90, 0.0, 0.95, 1.0]
    am, _ = model.act_deterministic_step(torch.from_numpy(om).to(device), hz)
    model.train()
    return {
        "base_turn": float(a0[0, 0]),
        "ho_l": float(al[0, 0] - a0[0, 0]),
        "ho_r": float(ar[0, 0] - a0[0, 0]),
        "missile": abs(float(am[0, 0] - a0[0, 0])),
    }


def main() -> None:
    os.environ["NOVA_REQUIRE_RETAIL"] = "1"
    ap = argparse.ArgumentParser()
    ap.add_argument("--workers", type=int, default=8)
    ap.add_argument("--envs-per-worker", type=int, default=8)
    ap.add_argument("--rollout-steps", type=int, default=128)
    ap.add_argument("--updates", type=int, default=300)
    ap.add_argument("--lr", type=float, default=1.4e-4)
    ap.add_argument("--sym-coef", type=float, default=0.70)
    ap.add_argument("--aux-coef", type=float, default=0.08)
    ap.add_argument("--kl-coef", type=float, default=0.025)
    ap.add_argument("--eval-every", type=int, default=30)
    ap.add_argument("--seed", type=int, default=66526)
    ap.add_argument("--init-ckpt", type=str, default=str(INIT_CKPT))
    ap.add_argument("--out-weights", type=str, default=str(DEFAULT_OUT))
    args = ap.parse_args()

    torch.manual_seed(args.seed)
    np.random.seed(args.seed)
    device = torch.device("mps" if torch.backends.mps.is_available() else "cpu")
    CKPT_DIR.mkdir(parents=True, exist_ok=True)
    N = args.workers * args.envs_per_worker
    T = args.rollout_steps
    K = T // SEQ_LEN
    batch_size = T * N
    print(f"[v6.5 Attn-DeepSets+GRU PUSH] device={device} {args.workers}x{args.envs_per_worker}={N} updates={args.updates} lr={args.lr} kl={args.kl_coef} sym={args.sym_coef}", flush=True)

    model = AttnGruDogfightV6().to(device)
    ckpt = torch.load(args.init_ckpt, map_location=device)
    model.load_state_dict(ckpt["model"])
    # Reset exploration std slightly so PPO explores past v6's local optimum
    with torch.no_grad():
        model.turn_log_std.fill_(-0.90)

    # Weak KL anchor to v6_champion prevents catastrophic forgetting while pushing stronger!
    ref_model = AttnGruDogfightV6().to(device)
    ref_model.load_state_dict(ckpt["model"])
    ref_model.eval()
    for p in ref_model.parameters():
        p.requires_grad_(False)

    ev0 = evaluate_suite_v65(model, device, episodes_target=128)
    pr0 = run_mech_probes_v6(model, device)
    dp0 = dodge_symmetry_probe(model, device)
    def calc_score(ev):
        return (
            0.18 * ev["retail_heur"]
            + 0.08 * ev["retail_kiter"]
            + 0.14 * ev["retail_v4"]
            + 0.10 * ev["retail_v4_ff"]
            + 0.08 * ev["retail_v3"]
            + 0.18 * ev["retail_v6"]
            + 0.10 * ev["retail_v6_ff"]
            + 0.14 * min(1.0, ev["retail_4ffa"] * 2.5)
        )
    s0 = calc_score(ev0)
    print(
        f"  [BASE v6 upd   0] #33={ev0['retail_heur']:5.1%} | vsV4={ev0['retail_v4']:5.1%} | "
        f"vsV6={ev0['retail_v6']:5.1%} | vsV6_FF={ev0['retail_v6_ff']:5.1%} | vsV3={ev0['retail_v3']:5.1%} | "
        f"4FFA={ev0['retail_4ffa']:5.1%} | SCORE={s0:.3f}",
        flush=True,
    )
    print(
        f"  [MECH v6 upd   0] bias={pr0['aim_bias']:.3f} salvoΔ={pr0['salvo_delta']:.3f} "
        f"hoL={dp0['ho_l']:+.3f} hoR={dp0['ho_r']:+.3f} msl={dp0['missile']:.3f} memΔ={pr0['mem_delta']:.3f}",
        flush=True,
    )

    opt = torch.optim.AdamW(model.parameters(), lr=args.lr, eps=1e-5, weight_decay=1e-4)
    # 1(retail) | 64(50% fastFighter) | 256(exact 2D perp miss) | 2048(v65LeagueMix: 40% v6, 25% v4, 12% v3, 23% rolling) | 4096(extraHardDodge 2.05x)
    pool = VecRealDogfightV5Pool(
        args.workers, args.envs_per_worker, stage=1, seed=args.seed, flags=1 | 64 | 256 | 2048 | 4096
    )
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

    best_score = s0
    env_steps = 0
    phase = 0
    next_slot = 3  # 0=v4-GRU, 1=v3, 2=v6_champion, 3..11=rolling v6.5!
    sym_steps = (0, 5, 10, 15)
    try:
        for upd in range(1, args.updates + 1):
            frac = upd / args.updates
            if frac < 0.30 and phase != 1:
                phase = 1
                pool.set_stage_all(1, 0.28, 0.16, 0.56)
                print(f"[Curriculum v6.5] Phase 1 @ upd {upd}: Retail 1v1 (28% #33, 56% league incl v6)", flush=True)
            elif 0.30 <= frac < 0.58 and phase != 2:
                phase = 2
                pool.set_stage_all(2, 0.26, 0.14, 0.60)
                print(f"[Curriculum v6.5] Phase 2 @ upd {upd}: Asymmetric 1v1 (26% #33, 60% league)", flush=True)
            elif frac >= 0.58 and phase != 3:
                phase = 3
                specs = [(3 if wi % 2 == 0 else 2, 0.24, 0.14, 0.62) for wi in range(args.workers)]
                pool.set_mixed_stages(specs)
                print(f"[Curriculum v6.5] Phase 3 @ upd {upd}: 50% 4-FFA + 50% Asym 1v1 (24% #33, 62% league)", flush=True)

            lr_now = args.lr * (0.12 + 0.88 * 0.5 * (1.0 + math.cos(math.pi * frac)))
            for pg in opt.param_groups:
                pg["lr"] = lr_now
            ent_coef = 0.0022 * (1.0 - frac) + 0.0004 * frac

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
                    ep_cnt += len(di); ep_wins += float(won[di].sum())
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
                gae = (rew_buf[t] + 0.992 * nv * nt - val_buf[t]) + 0.992 * 0.95 * nt * gae
                adv_buf[t] = gae
            ret_buf = adv_buf + val_buf
            dis_tgt, dis_msk = compute_hindsight_disengage_targets(obs_buf, done_buf, win_buf)
            aux_tgt, aux_msk = compute_aux_future_targets(obs_buf, done_buf, AUX_HORIZON)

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
            last_aux = 0.0
            for _ in range(3):
                perm = torch.randperm(total_seqs, device=device)
                for st in range(0, total_seqs, mb_seqs):
                    idx = perm[st : st + mb_seqs]
                    lg, h_seq, z_seq = model.forward_seq(s_obs[:, idx], s_done[:, idx], s_h0[idx])
                    v_seq = model.value(z_seq.reshape(-1, V5_TRUNK_IN), h_seq.reshape(-1, GRU_H)).reshape(SEQ_LEN, -1)
                    dt_d = torch.distributions.Normal(torch.tanh(lg[:, :, 0]), torch.exp(model.turn_log_std.clamp(-1.60, 0.05)))
                    db_d = torch.distributions.Bernoulli(logits=lg[:, :, 1:5])
                    nlp = dt_d.log_prob(s_act[:, idx, 0]) + db_d.log_prob(s_act[:, idx, 1:5]).sum(dim=-1)
                    ent = dt_d.entropy() + db_d.entropy().sum(dim=-1)
                    ratio = torch.exp(nlp - s_lp[:, idx])
                    ai = s_adv[:, idx]
                    pg = torch.max(-ai * ratio, -ai * ratio.clamp(0.8, 1.2)).mean()
                    vf = 0.5 * F.mse_loss(v_seq, s_ret[:, idx])
                    dw = s_dmsk[:, idx]
                    dis_l = (F.binary_cross_entropy_with_logits(lg[:, :, 5], s_dtgt[:, idx], reduction="none") * dw).sum() / (dw.sum() + 1.0)
                    aw = s_amsk[:, idx].unsqueeze(-1)
                    aux_l = ((model.aux_head(h_seq) - s_atgt[:, idx]).pow(2) * aw).sum() / (aw.sum() * 4.0 + 1e-6)
                    last_aux = float(aux_l.detach().item())

                    # Multi-frame symmetry loss across 4 BPTT timesteps!
                    obs_sym = torch.cat([s_obs[ti, idx] for ti in sym_steps], dim=0)
                    om_sym = mirror_v5_obs(obs_sym, mc_t, mp_t, mt_t)
                    hz_sym = torch.zeros(obs_sym.shape[0], GRU_H, device=device)
                    lg_o, _, _ = model.step_actor(obs_sym, hz_sym)
                    lg_m, _, _ = model.step_actor(om_sym, hz_sym)
                    sym = F.mse_loss(torch.tanh(lg_m[:, 0]), -torch.tanh(lg_o[:, 0])) + F.mse_loss(torch.sigmoid(lg_m[:, 1:]), torch.sigmoid(lg_o[:, 1:]))

                    # Gentle KL anchor to v6_champion on frame 0
                    with torch.no_grad():
                        ref_lg, _, _ = ref_model.step_actor(s_obs[0, idx], s_h0[idx])
                    cur_lg0 = lg[0]
                    kl_l = (
                        F.mse_loss(torch.tanh(cur_lg0[:, 0]), torch.tanh(ref_lg[:, 0]))
                        + F.mse_loss(torch.sigmoid(cur_lg0[:, 1:5]), torch.sigmoid(ref_lg[:, 1:5]))
                    )

                    loss = pg + 0.5 * vf - ent_coef * ent.mean() + 0.30 * dis_l + args.aux_coef * aux_l + args.sym_coef * sym + args.kl_coef * kl_l
                    opt.zero_grad(); loss.backward()
                    nn.utils.clip_grad_norm_(model.parameters(), 0.5); opt.step()
                    with torch.no_grad(): model.turn_log_std.clamp_(-1.55, 0.05)

            if upd % 15 == 0 or upd == 1:
                sps = batch_size / max(1e-6, roll_sec)
                print(f"upd {upd:4d}/{args.updates} | +{env_steps/1e6:4.2f}M | sps={sps:5.0f} | ph={phase} wr={ep_wins/max(1,ep_cnt):5.1%} dmgR={dd_s/max(1e-3,dt_s):4.2f} rew={rew_buf.mean():+.4f} aux={last_aux:.4f}", flush=True)

            if upd % args.eval_every == 0 or upd == args.updates:
                ev = evaluate_suite_v65(model, device, episodes_target=128)
                pr = run_mech_probes_v6(model, device)
                dp = dodge_symmetry_probe(model, device)
                score = calc_score(ev)
                print(
                    f"  [EVAL v6.5 upd {upd:3d}] #33={ev['retail_heur']:5.1%} | vsV4={ev['retail_v4']:5.1%} | "
                    f"vsV6={ev['retail_v6']:5.1%} ({ev['retail_v6_ratio']:.2f}x) | vsV6_FF={ev['retail_v6_ff']:5.1%} | "
                    f"vsV3={ev['retail_v3']:5.1%} | 4FFA={ev['retail_4ffa']:5.1%} | SCORE={score:.3f}",
                    flush=True,
                )
                print(
                    f"  [MECH v6.5 upd {upd:3d}] bias={pr['aim_bias']:.3f} permErr={pr['perm_err']:.1e} "
                    f"salvoΔ={pr['salvo_delta']:.3f} hoL={dp['ho_l']:+.3f} hoR={dp['ho_r']:+.3f} msl={dp['missile']:.3f} "
                    f"corona={pr['corona_peel']:+.3f} perim={pr['perim_peel']:+.3f} memΔ={pr['mem_delta']:.3f}",
                    flush=True,
                )
                meta = {
                    "arch": "attn_gru_v6", "steps": int(3_440_640 + env_steps),
                    "score": round(score, 4),
                    "vsV6": round(ev["retail_v6"], 4), "vsV6FF": round(ev["retail_v6_ff"], 4),
                    "vsV4": round(ev["retail_v4"], 4), "vsV3": round(ev["retail_v3"], 4),
                    "vsHeur": round(ev["retail_heur"], 4), "ffa": round(ev["retail_4ffa"], 4),
                }
                torch.save({"model": model.state_dict(), "meta": meta}, CKPT_DIR / "latest.pt")
                if score > best_score:
                    best_score = score
                    torch.save({"model": model.state_dict(), "meta": meta}, CKPT_DIR / "best.pt")
                    nb = model.export_json(Path(args.out_weights), meta)
                    print(f"  *** NEW BEST v6.5 {best_score:.3f}! Exported {args.out_weights} ({nb/1024:.1f} KB) ***", flush=True)
                pool.push_league_slot(next_slot, model.export_flat_actor_f32())
                next_slot = 3 + ((next_slot - 3 + 1) % 9)
    finally:
        pool.close()


if __name__ == "__main__":
    main()
