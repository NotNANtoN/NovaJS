#!/usr/bin/env python3
"""
Pure-BitNet `W1A1-Bin-112 v2` PPO Push (local M1 Pro MPS).

Resumes `tools/rl_dogfight/runs/bitnet_ppo/best_w1a1_bin_112.pt` — which ALREADY smashed
EVERY 1v1 champion on `n=384` unseen real-retail (`vsV78=58.8%/61.6% FF`, `vsV4=56.7%/63.7% FF`,
`vsV3=55.4% (1.07x)`, `AceKiter=81.7%`!) — and fixes the 3 exact defects caught by mech probes:
  1. `bias = 0.111`   -> adds **4-frame left/right mirror-symmetry loss (`sym_coef=0.50`)**
  2. `memΔ = 0.000`   -> adds **`aux_loss` (`0.06`) + `hindsight disengage` loss (`0.30`)**
  3. `corona=-0.384` & `4FFA=21.3%` -> **60% 4-FFA** + corona-aware scoring + `180` updates!
"""

import argparse
import base64
import json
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
from exp_bitnet_dogfight import TEACHER_CKPT
from train_bitnet_ppo_local import BitNetActorCritic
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
    V7_TRUNK_IN,
    evaluate_suite_v7,
    run_mech_probes_v7,
)

REPO_ROOT = Path(__file__).resolve().parents[2]
INIT_CKPT = REPO_ROOT / "tools" / "rl_dogfight" / "runs" / "bitnet_ppo" / "best_w1a1_bin_112.pt"
OUT_DIR = REPO_ROOT / "tools" / "rl_dogfight" / "runs" / "bitnet_ppo"
OUT_JSON = OUT_DIR / "w1a1_bin_112_v2.json"


def export_bitnet_w1a1_json(model: BitNetActorCritic, path: Path, meta: dict) -> int:
    def q8(tensor):
        arr = tensor.detach().cpu().numpy().astype(np.float32).ravel()
        mx = float(np.max(np.abs(arr))); sc = mx / 127.0 if mx > 1e-8 else 1e-8
        q = np.clip(np.round(arr / sc), -127, 127).astype(np.int8)
        return base64.b64encode(q.tobytes()).decode("ascii"), round(sc, 9)

    def pack_w1(weight):
        w = weight.detach().cpu().numpy().astype(np.float32)
        out_d, in_d = w.shape
        words = math.ceil(in_d / 32)
        w_int = np.where(w >= 0, 1, -1).astype(np.int8)
        alpha = np.maximum(1e-6, np.mean(np.abs(w), axis=1)).astype(np.float32)
        packed = np.zeros((out_d, words), dtype="<u4")
        for r in range(out_d):
            for c in range(in_d):
                if w_int[r, c] > 0:
                    packed[r, c >> 5] |= np.uint32(1 << (c & 31))
        return base64.b64encode(packed.tobytes()).decode("ascii"), [round(float(x), 4) for x in alpha]

    r4 = lambda tensor: [round(float(x), 4) for x in tensor.detach().cpu().numpy().ravel()]
    p1, sp1 = q8(model.p1.weight); p2, sp2 = q8(model.p2.weight)
    t1, st1 = q8(model.t1.weight); t2, st2 = q8(model.t2.weight)
    w3, s3 = q8(model.fc3.weight); wsk, ssk = q8(model.fc_skip.weight)
    wgi, sgi = q8(model.gru.weight_ih); wgh, sgh = q8(model.gru.weight_hh)
    w1b, w1a = pack_w1(model.fc1.weight)
    w2b, w2a = pack_w1(model.fc2.weight)
    wgb, wga = pack_w1(model.fc_g.weight)
    payload = {
        "version": 11, "trained": True, "arch": "bitnet_w1a1_v1",
        "obsDim": 169, "hidden1": model.res_h, "hidden2": model.res_h, "gruDim": V7_GRU_H, "actDim": ACT_DIM,
        "scaleP1": sp1, "scaleP2": sp2, "scaleT1": st1, "scaleT2": st2,
        "scaleW3": s3, "scaleWskip": ssk, "scaleWgi": sgi, "scaleWgh": sgh,
        "p1": p1, "pb1": r4(model.p1.bias), "p2": p2, "pb2": r4(model.p2.bias), "pa": r4(model.pa.weight), "pab": r4(model.pa.bias),
        "t1": t1, "tb1": r4(model.t1.bias), "t2": t2, "tb2": r4(model.t2.bias), "ta": r4(model.ta.weight), "tab": round(float(model.ta.bias.item()), 4),
        "w1Bin": w1b, "w1Alpha": w1a, "b1": r4(model.fc1.bias),
        "w2Bin": w2b, "w2Alpha": w2a, "b2": r4(model.fc2.bias),
        "wGBin": wgb, "wGAlpha": wga,
        "wGi": wgi, "bGi": r4(model.gru.bias_ih), "wGh": wgh, "bGh": r4(model.gru.bias_hh),
        "w3": w3, "b3": r4(model.fc3.bias), "wSkip": wsk, "meta": meta,
    }
    path.parent.mkdir(parents=True, exist_ok=True)
    txt = json.dumps(payload, separators=(",", ":"))
    path.write_text(txt)
    return len(txt)


def main() -> None:
    os.environ["NOVA_REQUIRE_RETAIL"] = "1"
    ap = argparse.ArgumentParser()
    ap.add_argument("--updates", type=int, default=180)
    ap.add_argument("--workers", type=int, default=8)
    ap.add_argument("--epw", type=int, default=8)
    ap.add_argument("--lr", type=float, default=1.2e-4)
    ap.add_argument("--sym-coef", type=float, default=0.50)
    ap.add_argument("--aux-coef", type=float, default=0.06)
    ap.add_argument("--eval-every", type=int, default=30)
    ap.add_argument("--eval-n", type=int, default=256)
    ap.add_argument("--seed", type=int, default=21209)
    args = ap.parse_args()

    torch.manual_seed(args.seed); np.random.seed(args.seed)
    device = torch.device("mps" if torch.backends.mps.is_available() else "cpu")
    teacher = DualAttnGru28DogfightV7().to(device)
    teacher.load_state_dict(torch.load(TEACHER_CKPT, map_location=device)["model"])

    model = BitNetActorCritic(teacher, trunk_mode="w1a1_bin", res_h=112).to(device)
    model.aux_head = nn.Linear(V7_GRU_H, 4).to(device)
    ck = torch.load(INIT_CKPT, map_location=device)
    model.load_state_dict(ck["model"], strict=False)

    def calc_score(ev, pr):
        base = (
            0.14 * ev["retail_heur"]
            + 0.06 * ev["retail_kiter"]
            + 0.12 * ev["retail_v4"]
            + 0.06 * ev["retail_v4_ff"]
            + 0.18 * ev["retail_v3"]
            + 0.18 * ev["retail_v6"]
            + 0.08 * ev["retail_v6_ff"]
            + 0.18 * min(1.0, ev["retail_4ffa"] * 2.5)
        )
        # Small bonus for fixing inverted corona peel!
        return base + 0.03 * max(-0.4, min(0.4, pr["corona_peel"]))

    print(f"[W1A1-Bin-112 v2 SYM+AUX+60%4FFA] device={device} +{args.updates} upd sym={args.sym_coef}", flush=True)
    ev0 = evaluate_suite_v7(model, device, episodes_target=args.eval_n)
    pr0 = run_mech_probes_v7(model, device)
    best_sc = calc_score(ev0, pr0)
    print(f"  [BASE upd   0] #33={ev0['retail_heur']:5.1%} | vsV4={ev0['retail_v4']:5.1%} | vsV78={ev0['retail_v6']:5.1%} | vsV3={ev0['retail_v3']:5.1%} | 4FFA={ev0['retail_4ffa']:5.1%} | corona={pr0['corona_peel']:+.3f} bias={pr0['aim_bias']:.3f} | SC={best_sc:.3f}", flush=True)

    N = args.workers * args.epw; T = 128; seq_len = 32; K = T // seq_len
    params = [p for p in model.parameters() if p.requires_grad]
    opt = torch.optim.AdamW(params, lr=args.lr, eps=1e-5, weight_decay=1e-4)
    pool = VecRealDogfightV5Pool(args.workers, args.epw, stage=2, seed=args.seed, flags=1 | 64 | 128 | 256 | 8192)
    # 62.5% 4-FFA + 37.5% asymmetric 1v1!
    pool.set_mixed_stages([(3 if wi % 8 < 5 else 2, 0.22, 0.12, 0.66) for wi in range(args.workers)])
    obs = pool.get_obs(); h_cur = torch.zeros(N, V7_GRU_H, device=device)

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
    try:
        for upd in range(1, args.updates + 1):
            frac = upd / args.updates
            lr_now = args.lr * (0.12 + 0.88 * 0.5 * (1.0 + math.cos(math.pi * frac)))
            for pg in opt.param_groups: pg["lr"] = lr_now
            ent_coef = 0.0016 * (1.0 - frac) + 0.0003 * frac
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
            roll_sec = time.perf_counter() - t0
            with torch.no_grad():
                _, hn, zn = model.step_actor(torch.from_numpy(obs).to(device), h_cur)
                nv = model.value(zn, hn).cpu().numpy()
            adv = np.zeros((T, N), dtype=np.float32); gae = np.zeros(N, dtype=np.float32)
            for t in range(T - 1, -1, -1):
                nt = 1.0 - done_buf[t]
                gae = (rew_buf[t] + 0.992 * (nv if t == T - 1 else val_buf[t + 1]) * nt - val_buf[t]) + 0.992 * 0.95 * nt * gae
                adv[t] = gae
            ret = adv + val_buf
            dis_tgt, dis_msk = compute_hindsight_disengage_targets(obs_buf, done_buf, win_buf)
            aux_tgt, aux_msk = compute_aux_future_targets(obs_buf, done_buf, AUX_HORIZON)
            to_seq = lambda a: a.reshape(K, seq_len, N, *a.shape[2:]).transpose(1, 0, 2, *range(3, a.ndim + 1)).reshape(seq_len, K * N, *a.shape[2:])
            s_obs = torch.from_numpy(to_seq(obs_buf)).to(device)
            s_act = torch.from_numpy(to_seq(act_buf)).to(device)
            s_lp = torch.from_numpy(to_seq(lp_buf)).to(device)
            s_done = torch.from_numpy(to_seq(done_buf)).to(device)
            s_adv = torch.from_numpy(to_seq(adv)).to(device)
            s_adv = (s_adv - s_adv.mean()) / (s_adv.std() + 1e-8)
            s_ret = torch.from_numpy(to_seq(ret)).to(device)
            s_dtgt = torch.from_numpy(to_seq(dis_tgt)).to(device)
            s_dmsk = torch.from_numpy(to_seq(dis_msk)).to(device)
            s_atgt = torch.from_numpy(to_seq(aux_tgt)).to(device)
            s_amsk = torch.from_numpy(to_seq(aux_msk)).to(device)
            s_h0 = torch.from_numpy(h_buf[::seq_len].reshape(K * N, V7_GRU_H)).to(device)
            for _ in range(4):
                perm = torch.randperm(K * N, device=device)
                for st in range(0, K * N, 64):
                    idx = perm[st : st + 64]
                    oi, di_seq, h0i = s_obs[:, idx], s_done[:, idx], s_h0[idx]
                    lg, hs, zs = model.forward_seq(oi, di_seq, h0i)
                    vs = model.value(zs.reshape(-1, V7_TRUNK_IN), hs.reshape(-1, V7_GRU_H)).reshape(seq_len, -1)
                    dt = torch.distributions.Normal(torch.tanh(lg[:, :, 0]), torch.exp(model.turn_log_std.clamp(-1.60, -0.20)))
                    db = torch.distributions.Bernoulli(logits=lg[:, :, 1:5])
                    nlp = dt.log_prob(s_act[:, idx, 0]) + db.log_prob(s_act[:, idx, 1:5]).sum(dim=-1)
                    ent = dt.entropy() + db.entropy().sum(dim=-1)
                    rat = torch.exp(nlp - s_lp[:, idx]); ai = s_adv[:, idx]
                    pg = torch.max(-ai * rat, -ai * rat.clamp(0.8, 1.2)).mean()
                    vf = 0.5 * F.mse_loss(vs, s_ret[:, idx])
                    dw = s_dmsk[:, idx]
                    dis_l = (F.binary_cross_entropy_with_logits(lg[:, :, 5], s_dtgt[:, idx], reduction="none") * dw).sum() / (dw.sum() + 1.0)
                    aw = s_amsk[:, idx].unsqueeze(-1)
                    aux_l = ((model.aux_head(hs) - s_atgt[:, idx]).pow(2) * aw).sum() / (aw.sum() * 4.0 + 1e-6)
                    obs_sym = torch.cat([oi[ti] for ti in sym_steps], dim=0)
                    om_sym = mirror_v5_obs(obs_sym, mc_t, mp_t, mt_t)
                    hz_sym = torch.zeros(obs_sym.shape[0], V7_GRU_H, device=device)
                    lg_o, _, _ = model.step_actor(obs_sym, hz_sym)
                    lg_m, _, _ = model.step_actor(om_sym, hz_sym)
                    sym = F.mse_loss(torch.tanh(lg_m[:, 0]), -torch.tanh(lg_o[:, 0])) + F.mse_loss(torch.sigmoid(lg_m[:, 1:]), torch.sigmoid(lg_o[:, 1:]))
                    loss = pg + 0.5 * vf - ent_coef * ent.mean() + 0.30 * dis_l + args.aux_coef * aux_l + args.sym_coef * sym
                    opt.zero_grad(); loss.backward(); nn.utils.clip_grad_norm_(params, 0.5); opt.step()
            if upd % 15 == 0 or upd == 1:
                print(f"upd {upd:3d}/{args.updates} ({roll_sec:4.1f}s) | wr={ep_wins/max(1,ep_cnt):5.1%} dmgR={dd_s/max(1e-3,dt_s):4.2f} rew={rew_buf.mean():+.4f}", flush=True)
            if upd % args.eval_every == 0 or upd == args.updates:
                ev = evaluate_suite_v7(model, device, episodes_target=args.eval_n)
                pr = run_mech_probes_v7(model, device)
                sc = calc_score(ev, pr)
                tag = ""
                if sc > best_sc:
                    best_sc = sc
                    meta = {"arch": "bitnet_w1a1_v1", "resH": 112, "gruH": V7_GRU_H, "sc": round(sc, 4)}
                    torch.save({"model": model.state_dict(), "mode": "w1a1_bin", "res_h": 112, "ev": ev, "pr": pr, "sc": sc}, OUT_DIR / "best_w1a1_bin_112_v2.pt")
                    sz = export_bitnet_w1a1_json(model, OUT_JSON, meta)
                    tag = f" *** NEW BEST ({sz/1024:.2f} KB) ***"
                print(f"  [EVAL v2 upd {upd:3d}] #33={ev['retail_heur']:5.1%} | vsV4={ev['retail_v4']:5.1%} | vsV78={ev['retail_v6']:5.1%} | vsV78_FF={ev['retail_v6_ff']:5.1%} | vsV3={ev['retail_v3']:5.1%} ({ev['retail_v3_ratio']:.2f}x) | 4FFA={ev['retail_4ffa']:5.1%} | SC={sc:.3f}{tag}", flush=True)
                print(f"  [MECH v2 upd {upd:3d}] bias={pr['aim_bias']:.3f} permErr={pr['perm_err']:.1e} salvoΔ={pr['salvo_delta']:.3f} corona={pr['corona_peel']:+.3f} perim={pr['perim_peel']:+.3f} memΔ={pr['mem_delta']:.3f}", flush=True)
    finally:
        pool.close()


if __name__ == "__main__":
    main()
