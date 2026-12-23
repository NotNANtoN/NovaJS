#!/usr/bin/env python3
"""
Surgical INT8-QAT + 60% 4-FFA Polish for Brain 1: `v9.5` (`dual_attn_gru28_v7`, local M1 Pro).

Fixes the two exact causes diagnosed from `v9` (`task-2746`):
  1. Keeps `v7.8`'s **linear critic** (NO `symlog` shock on a warm-started checkpoint!).
  2. Keeps `v7.8`'s **4-frame symmetry** (NO 12-step overwrite that crushed `salvoΔ` and `perim`!).
  3. Uses **gentle `qat_coef=0.06`** (aligns INT8 JSON outputs toward FP32 without destroying reactivity!).
  4. Boosts **4-FFA to 60%** (4-FFA / asymmetric 1v1 mix) + `kl_coef=0.035` to `v7.8`!
"""

import argparse
import copy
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
from train_dogfight_v5_local import (
    ACT_DIM,
    AUX_HORIZON,
    MIRROR_CORE_IDX,
    MIRROR_PROJ_IDX,
    MIRROR_THR_IDX,
    OBS_DIM,
    VecRealDogfightV5Pool,
    compute_aux_future_targets,
    compute_hindsight_disengage_targets,
    mirror_v5_obs,
)
from train_dogfight_v7_local import (
    DualAttnGru28DogfightV7,
    V7_GRU_H,
    V7_SEQ_LEN,
    V7_TRUNK_IN,
    evaluate_suite_v7,
    run_mech_probes_v7,
)
from train_dogfight_v9_local import clone_int8_model

REPO_ROOT = Path(__file__).resolve().parents[2]
INIT_CKPT = REPO_ROOT / "tools" / "rl_dogfight" / "checkpoints" / "real_dogfight_v78_dual_attn_gru28" / "best.pt"
OUT_CKPT_DIR = REPO_ROOT / "tools" / "rl_dogfight" / "checkpoints" / "real_dogfight_v95_dual_attn_gru28"
DEFAULT_OUT = REPO_ROOT / "tools" / "rl_dogfight" / "runs" / "v95_dual_attn_gru28_weights.json"


def main() -> None:
    os.environ["NOVA_REQUIRE_RETAIL"] = "1"
    ap = argparse.ArgumentParser()
    ap.add_argument("--workers", type=int, default=8)
    ap.add_argument("--envs-per-worker", type=int, default=8)
    ap.add_argument("--rollout-steps", type=int, default=128)
    ap.add_argument("--updates", type=int, default=150)
    ap.add_argument("--lr", type=float, default=6.0e-5)
    ap.add_argument("--kl-coef", type=float, default=0.035)
    ap.add_argument("--qat-coef", type=float, default=0.06)
    ap.add_argument("--sym-coef", type=float, default=0.55)
    ap.add_argument("--aux-coef", type=float, default=0.06)
    ap.add_argument("--eval-every", type=int, default=30)
    ap.add_argument("--eval-n", type=int, default=256)
    ap.add_argument("--seed", type=int, default=95041)
    ap.add_argument("--out-weights", type=str, default=str(DEFAULT_OUT))
    args = ap.parse_args()

    torch.manual_seed(args.seed); np.random.seed(args.seed)
    device = torch.device("mps" if torch.backends.mps.is_available() else "cpu")
    OUT_CKPT_DIR.mkdir(parents=True, exist_ok=True)
    N = args.workers * args.envs_per_worker; T = args.rollout_steps
    K = T // V7_SEQ_LEN; batch_size = T * N

    model = DualAttnGru28DogfightV7().to(device)
    ckpt = torch.load(INIT_CKPT, map_location=device)
    model.load_state_dict(ckpt["model"])
    base_steps = int(ckpt.get("meta", {}).get("steps", 5_590_000))
    with torch.no_grad():
        model.turn_log_std.clamp_(-1.25, -0.85)
    anchor = copy.deepcopy(model).eval()
    for p in anchor.parameters(): p.requires_grad_(False)

    def calc_score(ev):
        return (
            0.14 * ev["retail_heur"]
            + 0.06 * ev["retail_kiter"]
            + 0.12 * ev["retail_v4"]
            + 0.06 * ev["retail_v4_ff"]
            + 0.16 * ev["retail_v3"]
            + 0.20 * ev["retail_v6"]
            + 0.10 * ev["retail_v6_ff"]
            + 0.16 * min(1.0, ev["retail_4ffa"] * 2.5)
        )

    print(f"[v9.5 SURGICAL QAT+60% 4FFA] device={device} {args.workers}x{args.envs_per_worker}={N} +{args.updates} upd qat={args.qat_coef} kl={args.kl_coef}", flush=True)
    q0 = clone_int8_model(model, device)
    ev0 = evaluate_suite_v7(q0, device, episodes_target=args.eval_n)
    best_score = calc_score(ev0)
    print(
        f"  [BASE INT8 v7.8 upd   0] #33={ev0['retail_heur']:5.1%} | vsV4={ev0['retail_v4']:5.1%} | "
        f"vsV78={ev0['retail_v6']:5.1%} | vsV78_FF={ev0['retail_v6_ff']:5.1%} | "
        f"vsV3={ev0['retail_v3']:5.1%} | 4FFA={ev0['retail_4ffa']:5.1%} | SCORE={best_score:.3f}",
        flush=True,
    )

    opt = torch.optim.AdamW(model.parameters(), lr=args.lr, eps=1e-5, weight_decay=1e-4)
    pool = VecRealDogfightV5Pool(args.workers, args.envs_per_worker, stage=2, seed=args.seed, flags=1 | 64 | 128 | 256 | 8192)
    # 5/8 = 62.5% 4-FFA + 3/8 asymmetric 1v1!
    specs = [(3 if wi % 8 < 5 else 2, 0.22, 0.12, 0.66) for wi in range(args.workers)]
    pool.set_mixed_stages(specs)
    pool.push_league_slot(3, q0.export_flat_actor_f32())
    obs = pool.get_obs(); h_cur = torch.zeros(N, V7_GRU_H, device=device)

    obs_buf = np.zeros((T, N, OBS_DIM), dtype=np.float32)
    h_buf = np.zeros((T, N, V7_GRU_H), dtype=np.float32)
    act_buf = np.zeros((T, N, ACT_DIM), dtype=np.float32)
    lp_buf = np.zeros((T, N), dtype=np.float32)
    rew_buf = np.zeros((T, N), dtype=np.float32)
    done_buf = np.zeros((T, N), dtype=np.float32)
    win_buf = np.zeros((T, N), dtype=np.float32)
    val_buf = np.zeros((T, N), dtype=np.float32)

    mc_t = torch.tensor(MIRROR_CORE_IDX, dtype=torch.long, device=device)
    mp_t = torch.tensor(MIRROR_PROJ_IDX, dtype=torch.long, device=device)
    mt_t = torch.tensor(MIRROR_THR_IDX, dtype=torch.long, device=device)
    sym_steps = (0, 8, 16, 24)
    env_steps = 0; next_slot = 4

    try:
        for upd in range(1, args.updates + 1):
            frac = upd / args.updates
            lr_now = args.lr * (0.12 + 0.88 * 0.5 * (1.0 + math.cos(math.pi * frac)))
            for pg in opt.param_groups: pg["lr"] = lr_now
            ent_coef = 0.0012 * (1.0 - frac) + 0.00025 * frac

            t0 = time.perf_counter()
            ep_wins = 0.0; ep_cnt = 0; dd_s = 0.0; dt_s = 0.0
            for t in range(T):
                obs_buf[t] = obs; h_buf[t] = h_cur.cpu().numpy()
                env_a, raw_a, lp, val, h_next = model.act_stochastic_step(torch.from_numpy(obs).to(device), h_cur)
                act_buf[t] = raw_a.cpu().numpy(); lp_buf[t] = lp.cpu().numpy(); val_buf[t] = val.cpu().numpy()
                obs, rew, done, won, dd, dt = pool.step(env_a.cpu().numpy())
                rew_buf[t] = rew; done_buf[t] = done; win_buf[t] = won
                dd_s += float(dd.sum()); dt_s += float(dt.sum())
                h_cur = h_next * torch.from_numpy(1.0 - done).to(device).unsqueeze(-1)
                di = np.where(done > 0.5)[0]
                if len(di) > 0: ep_cnt += len(di); ep_wins += float(won[di].sum())
            roll_sec = time.perf_counter() - t0; env_steps += batch_size

            with torch.no_grad():
                _, h_nv, z_nv = model.step_actor(torch.from_numpy(obs).to(device), h_cur)
                next_val = model.value(z_nv, h_nv).cpu().numpy()
            adv_buf = np.zeros((T, N), dtype=np.float32); gae = np.zeros(N, dtype=np.float32)
            for t in range(T - 1, -1, -1):
                nt = 1.0 - done_buf[t]; nv = next_val if t == T - 1 else val_buf[t + 1]
                gae = (rew_buf[t] + 0.992 * nv * nt - val_buf[t]) + 0.992 * 0.95 * nt * gae
                adv_buf[t] = gae
            ret_buf = adv_buf + val_buf
            dis_tgt, dis_msk = compute_hindsight_disengage_targets(obs_buf, done_buf, win_buf)
            aux_tgt, aux_msk = compute_aux_future_targets(obs_buf, done_buf, AUX_HORIZON)

            to_seq = lambda a: a.reshape(K, V7_SEQ_LEN, N, *a.shape[2:]).transpose(1, 0, 2, *range(3, a.ndim + 1)).reshape(V7_SEQ_LEN, K * N, *a.shape[2:])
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
            s_h0 = torch.from_numpy(h_buf[::V7_SEQ_LEN].reshape(K * N, V7_GRU_H)).to(device)

            total_seqs = K * N; mb_seqs = 64
            for _ in range(4):
                qm_ep = clone_int8_model(model, device) if args.qat_coef > 0 else None
                perm = torch.randperm(total_seqs, device=device)
                for st in range(0, total_seqs, mb_seqs):
                    idx = perm[st : st + mb_seqs]
                    oi, di_seq, h0i = s_obs[:, idx], s_done[:, idx], s_h0[idx]
                    lg, h_seq, z_seq = model.forward_seq(oi, di_seq, h0i)
                    v_seq = model.value(z_seq.reshape(-1, V7_TRUNK_IN), h_seq.reshape(-1, V7_GRU_H)).reshape(V7_SEQ_LEN, -1)
                    dt_d = torch.distributions.Normal(torch.tanh(lg[:, :, 0]), torch.exp(model.turn_log_std.clamp(-1.60, 0.05)))
                    db_d = torch.distributions.Bernoulli(logits=lg[:, :, 1:5])
                    nlp = dt_d.log_prob(s_act[:, idx, 0]) + db_d.log_prob(s_act[:, idx, 1:5]).sum(dim=-1)
                    ent = dt_d.entropy() + db_d.entropy().sum(dim=-1)
                    ratio = torch.exp(nlp - s_lp[:, idx]); ai = s_adv[:, idx]
                    pg = torch.max(-ai * ratio, -ai * ratio.clamp(0.8, 1.2)).mean()
                    # Standard LINEAR critic MSE (exact continuity with v7.8!)
                    vf = 0.5 * F.mse_loss(v_seq, s_ret[:, idx])
                    dw = s_dmsk[:, idx]
                    dis_l = (F.binary_cross_entropy_with_logits(lg[:, :, 5], s_dtgt[:, idx], reduction="none") * dw).sum() / (dw.sum() + 1.0)
                    aw = s_amsk[:, idx].unsqueeze(-1)
                    aux_l = ((model.aux_head(h_seq) - s_atgt[:, idx]).pow(2) * aw).sum() / (aw.sum() * 4.0 + 1e-6)
                    obs_sym = torch.cat([oi[ti] for ti in sym_steps], dim=0)
                    om_sym = mirror_v5_obs(obs_sym, mc_t, mp_t, mt_t)
                    hz_sym = torch.zeros(obs_sym.shape[0], V7_GRU_H, device=device)
                    lg_o, _, _ = model.step_actor(obs_sym, hz_sym)
                    lg_m, _, _ = model.step_actor(om_sym, hz_sym)
                    sym = F.mse_loss(torch.tanh(lg_m[:, 0]), -torch.tanh(lg_o[:, 0])) + F.mse_loss(torch.sigmoid(lg_m[:, 1:]), torch.sigmoid(lg_o[:, 1:]))
                    q_distill = torch.tensor(0.0, device=device)
                    if qm_ep is not None:
                        with torch.no_grad():
                            q_lg, _, _ = qm_ep.step_actor(oi[0], h0i)
                        q_distill = F.mse_loss(torch.tanh(lg[0, :, 0]), torch.tanh(q_lg[:, 0])) + F.mse_loss(torch.sigmoid(lg[0, :, 1:5]), torch.sigmoid(q_lg[:, 1:5]))
                    with torch.no_grad():
                        ref_lg, _, _ = anchor.step_actor(oi[0], h0i)
                    kl_l = F.mse_loss(torch.tanh(lg[0, :, 0]), torch.tanh(ref_lg[:, 0])) + F.mse_loss(torch.sigmoid(lg[0, :, 1:5]), torch.sigmoid(ref_lg[:, 1:5]))
                    loss = pg + 0.5 * vf - ent_coef * ent.mean() + 0.30 * dis_l + args.aux_coef * aux_l + args.sym_coef * sym + args.qat_coef * q_distill + args.kl_coef * kl_l
                    opt.zero_grad(); loss.backward(); nn.utils.clip_grad_norm_(model.parameters(), 0.5); opt.step()
                    with torch.no_grad(): model.turn_log_std.clamp_(-1.55, 0.05)

            if upd % 15 == 0 or upd == 1:
                print(f"upd {upd:3d}/{args.updates} | tot={(base_steps+env_steps)/1e6:5.2f}M | sps={batch_size/max(1e-6,roll_sec):5.0f} | wr={ep_wins/max(1,ep_cnt):5.1%} dmgR={dd_s/max(1e-3,dt_s):4.2f} rew={rew_buf.mean():+.4f}", flush=True)

            if upd % args.eval_every == 0 or upd == args.updates:
                qm_ev = clone_int8_model(model, device)
                ev = evaluate_suite_v7(qm_ev, device, episodes_target=args.eval_n)
                pr = run_mech_probes_v7(qm_ev, device)
                score = calc_score(ev)
                print(
                    f"  [EVAL INT8 v9.5 upd {upd:3d}] #33={ev['retail_heur']:5.1%} | vsV4={ev['retail_v4']:5.1%} | "
                    f"vsV78={ev['retail_v6']:5.1%} | vsV78_FF={ev['retail_v6_ff']:5.1%} | "
                    f"vsV3={ev['retail_v3']:5.1%} ({ev['retail_v3_ratio']:.2f}x) | 4FFA={ev['retail_4ffa']:5.1%} | SCORE={score:.3f}",
                    flush=True,
                )
                print(
                    f"  [MECH INT8 v9.5 upd {upd:3d}] bias={pr['aim_bias']:.3f} permErr={pr['perm_err']:.1e} "
                    f"salvoΔ={pr['salvo_delta']:.3f} corona={pr['corona_peel']:+.3f} perim={pr['perim_peel']:+.3f} memΔ={pr['mem_delta']:.3f}",
                    flush=True,
                )
                meta = {"arch": "dual_attn_gru28_v7", "steps": int(base_steps + env_steps), "score": round(score, 4), "qat": True}
                torch.save({"model": model.state_dict(), "meta": meta}, OUT_CKPT_DIR / "latest.pt")
                if score > best_score:
                    best_score = score
                    torch.save({"model": model.state_dict(), "meta": meta}, OUT_CKPT_DIR / "best.pt")
                    nb = model.export_json(Path(args.out_weights), meta)
                    print(f"  *** NEW BEST INT8 v9.5 {best_score:.3f}! Exported {args.out_weights} ({nb/1024:.1f} KB) ***", flush=True)
                pool.push_league_slot(next_slot, qm_ev.export_flat_actor_f32())
                next_slot = 3 + ((next_slot - 3 + 1) % 9)
    finally:
        pool.close()


if __name__ == "__main__":
    main()
