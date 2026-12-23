#!/usr/bin/env python3
"""
Phase 2 Architectural Leap for Brain 1: `v10` (`Gated Dual-Attn + GRU-28 + Danger-Gated Reflex Skip`).

Why `v7.8` plateaued across 4 fine-tunes (`v8`, `v8.1`, `v9`, `v9.5`):
  - `v3 ResNet` has NO recurrent bottleneck — it delivers instant twitch reflex turns on raw projectiles.
  - `v7.8` routed ALL projectile attention through `fc1 -> GRU(28) -> fc2 -> fc3`.
  - **Fix (`+186` params, `+0.25 KB`, `+0.0005 ms/tick`):** add a **zero-initialized direct reflex skip**
    `gate(core) * (W_pskip @ [p_a0, p_a1])` straight into the 6 action logits, combining `v3`'s instant
    dodge reflex with `v7.8`'s 28-unit GRU memory!
  - **Selective `int16` export** on the 6 precision-critical tensors (`p1, p2, t1, t2, fc3, fc_skip`,
    only `1,152` weights = `+1.5 KB` -> **`29.5 KB < 30 KB`**, `256x` sharper than `int8`, `0.00 ms` extra CPU)!
  - Keeps `v7.8`'s exact **linear critic** + **4-frame symmetry** (zero `symlog` shock, zero `perim` collapse)!
"""

import argparse
import base64
import copy
import json
import math
import os
import sys
import time
from pathlib import Path
from typing import Dict, Tuple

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
    V5_CORE_DIM,
    VecRealDogfightV5Pool,
    compute_aux_future_targets,
    compute_hindsight_disengage_targets,
    mirror_v5_obs,
)
from train_dogfight_v7_local import (
    DualAttnGru28DogfightV7,
    V7_GRU_H,
    V7_PROJ_OUT,
    V7_RES_H,
    V7_SEQ_LEN,
    V7_TRUNK_IN,
    evaluate_suite_v7,
    rms_norm_silu,
    run_mech_probes_v7,
)

REPO_ROOT = Path(__file__).resolve().parents[2]
INIT_CKPT = REPO_ROOT / "tools" / "rl_dogfight" / "checkpoints" / "real_dogfight_v78_dual_attn_gru28" / "best.pt"
OUT_CKPT_DIR = REPO_ROOT / "tools" / "rl_dogfight" / "checkpoints" / "real_dogfight_v10_pskip"
DEFAULT_OUT = REPO_ROOT / "tools" / "rl_dogfight" / "runs" / "v10_pskip_weights.json"


class DualAttnGru28ReflexV10(DualAttnGru28DogfightV7):
    """Exact v7.8 backbone + zero-init danger-gated projectile-attention reflex skip (+186 params)."""

    def __init__(self) -> None:
        super().__init__()
        self.p_skip = nn.Linear(2 * V7_PROJ_OUT, ACT_DIM, bias=False)
        self.p_gate = nn.Linear(V5_CORE_DIM, 1)
        nn.init.zeros_(self.p_skip.weight)
        nn.init.zeros_(self.p_gate.weight)
        nn.init.constant_(self.p_gate.bias, -0.5)

    def _reflex_skip(self, obs: torch.Tensor, z: torch.Tensor) -> torch.Tensor:
        # z = [core(41), p_max(12), p_a0(12), p_a1(12), t_max(12), t_attn(12)]
        p_attn_cat = z[:, V5_CORE_DIM + V7_PROJ_OUT : V5_CORE_DIM + 3 * V7_PROJ_OUT]
        gate = torch.sigmoid(self.p_gate(obs[:, :V5_CORE_DIM]))
        return gate * self.p_skip(p_attn_cat)

    def step_actor(self, obs: torch.Tensor, h_prev: torch.Tensor):
        z = self.encode_trunk(obs)
        h1 = rms_norm_silu(self.fc1(z))
        h_next = self.gru(h1, h_prev)
        h2 = h1 + rms_norm_silu(self.fc2(h1) + self.fc_g(h_next))
        lg = self.fc3(h2) + self.fc_skip(obs[:, :V5_CORE_DIM]) + self._reflex_skip(obs, z)
        return lg, h_next, z

    def forward_seq(self, obs_seq: torch.Tensor, done_seq: torch.Tensor, h0: torch.Tensor):
        T_s = obs_seq.shape[0]
        h = h0
        lgs, hs, zs = [], [], []
        for t in range(T_s):
            if t > 0:
                h = h * (1.0 - done_seq[t - 1]).unsqueeze(-1)
            lg, h, z = self.step_actor(obs_seq[t], h)
            lgs.append(lg); hs.append(h); zs.append(z)
        return torch.stack(lgs, 0), torch.stack(hs, 0), torch.stack(zs, 0)

    @torch.no_grad()
    def init_from_v78(self, sd: Dict[str, torch.Tensor]) -> None:
        self.load_state_dict(sd, strict=False)
        nn.init.zeros_(self.p_skip.weight)
        nn.init.zeros_(self.p_gate.weight)
        nn.init.constant_(self.p_gate.bias, -0.5)

    def export_json_v10(self, path: Path, meta: Dict, selective_int16: bool = True) -> int:
        def q8(t: torch.Tensor) -> Tuple[str, float]:
            arr = t.detach().cpu().numpy().astype(np.float32).ravel()
            mx = float(np.max(np.abs(arr)))
            sc = mx / 127.0 if mx > 1e-8 else 1e-8
            q = np.clip(np.round(arr / sc), -127, 127).astype(np.int8)
            return base64.b64encode(q.tobytes()).decode("ascii"), round(sc, 9)

        def q16(t: torch.Tensor) -> Tuple[str, float]:
            arr = t.detach().cpu().numpy().astype(np.float32).ravel()
            mx = float(np.max(np.abs(arr)))
            sc = mx / 32767.0 if mx > 1e-8 else 1e-8
            q = np.clip(np.round(arr / sc), -32767, 32767).astype("<i2")
            return base64.b64encode(q.tobytes()).decode("ascii"), round(sc, 10)

        enc_crit = q16 if selective_int16 else q8
        r4 = lambda t: [round(float(x), 4) for x in t.detach().cpu().numpy().ravel()]
        p1, sp1 = enc_crit(self.p1.weight); p2, sp2 = enc_crit(self.p2.weight)
        t1, st1 = enc_crit(self.t1.weight); t2, st2 = enc_crit(self.t2.weight)
        w3, s3 = enc_crit(self.fc3.weight); wsk, ssk = enc_crit(self.fc_skip.weight)
        w1, s1 = q8(self.fc1.weight); w2, s2 = q8(self.fc2.weight)
        wgi, sgi = q8(self.gru.weight_ih); wgh, sgh = q8(self.gru.weight_hh); wg, sg = q8(self.fc_g.weight)
        payload = {
            "version": 10, "trained": True, "arch": "dual_attn_gru28_v7",
            "obsDim": OBS_DIM, "hidden1": V7_RES_H, "hidden2": V7_RES_H, "gruDim": V7_GRU_H, "actDim": ACT_DIM,
            "scaleP1": sp1, "scaleP2": sp2, "scaleT1": st1, "scaleT2": st2,
            "scaleW1": s1, "scaleW2": s2, "scaleW3": s3, "scaleWskip": ssk,
            "scaleWgi": sgi, "scaleWgh": sgh, "scaleWg": sg,
            "p1": p1, "pb1": r4(self.p1.bias), "p2": p2, "pb2": r4(self.p2.bias),
            "pa": r4(self.pa.weight), "pab": r4(self.pa.bias),
            "t1": t1, "tb1": r4(self.t1.bias), "t2": t2, "tb2": r4(self.t2.bias),
            "ta": r4(self.ta.weight), "tab": round(float(self.ta.bias.item()), 4),
            "w1": w1, "b1": r4(self.fc1.bias), "w2": w2, "b2": r4(self.fc2.bias),
            "w3": w3, "b3": r4(self.fc3.bias), "wSkip": wsk,
            "wGi": wgi, "bGi": r4(self.gru.bias_ih), "wGh": wgh, "bGh": r4(self.gru.bias_hh),
            "wG": wg,
            "pSkip": r4(self.p_skip.weight),
            "pGate": r4(self.p_gate.weight),
            "pGateB": round(float(self.p_gate.bias.item()), 4),
            "quant16": ["p1", "p2", "t1", "t2", "w3", "wSkip"] if selective_int16 else [],
            "meta": meta,
        }
        path.parent.mkdir(parents=True, exist_ok=True)
        txt = json.dumps(payload, separators=(",", ":"))
        path.write_text(txt)
        return len(txt)


def main() -> None:
    os.environ["NOVA_REQUIRE_RETAIL"] = "1"
    ap = argparse.ArgumentParser()
    ap.add_argument("--workers", type=int, default=8)
    ap.add_argument("--envs-per-worker", type=int, default=8)
    ap.add_argument("--rollout-steps", type=int, default=128)
    ap.add_argument("--updates", type=int, default=160)
    ap.add_argument("--lr", type=float, default=1.0e-4)
    ap.add_argument("--kl-coef", type=float, default=0.02)
    ap.add_argument("--sym-coef", type=float, default=0.55)
    ap.add_argument("--aux-coef", type=float, default=0.06)
    ap.add_argument("--eval-every", type=int, default=32)
    ap.add_argument("--eval-n", type=int, default=256)
    ap.add_argument("--seed", type=int, default=10037)
    ap.add_argument("--out-weights", type=str, default=str(DEFAULT_OUT))
    args = ap.parse_args()

    torch.manual_seed(args.seed); np.random.seed(args.seed)
    device = torch.device("mps" if torch.backends.mps.is_available() else "cpu")
    OUT_CKPT_DIR.mkdir(parents=True, exist_ok=True)
    N = args.workers * args.envs_per_worker; T = args.rollout_steps
    K = T // V7_SEQ_LEN; batch_size = T * N

    model = DualAttnGru28ReflexV10().to(device)
    ckpt = torch.load(INIT_CKPT, map_location=device)
    model.init_from_v78(ckpt["model"])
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
            + 0.18 * ev["retail_v3"]
            + 0.20 * ev["retail_v6"]
            + 0.10 * ev["retail_v6_ff"]
            + 0.14 * min(1.0, ev["retail_4ffa"] * 2.5)
        )

    print(f"[v10 REFLEX-SKIP + SELECTIVE INT16] device={device} {args.workers}x{args.envs_per_worker}={N} +{args.updates} upd", flush=True)
    ev0 = evaluate_suite_v7(model, device, episodes_target=args.eval_n)
    best_score = calc_score(ev0)
    print(
        f"  [BASE v7.8 FP32 upd   0] #33={ev0['retail_heur']:5.1%} | vsV4={ev0['retail_v4']:5.1%} | "
        f"vsV78={ev0['retail_v6']:5.1%} | vsV78_FF={ev0['retail_v6_ff']:5.1%} | "
        f"vsV3={ev0['retail_v3']:5.1%} | 4FFA={ev0['retail_4ffa']:5.1%} | SCORE={best_score:.3f}",
        flush=True,
    )

    # Give the new reflex skip head 3x higher LR so it wakes up quickly!
    skip_params = list(model.p_skip.parameters()) + list(model.p_gate.parameters())
    skip_ids = {id(p) for p in skip_params}
    rest_params = [p for p in model.parameters() if id(p) not in skip_ids]
    opt = torch.optim.AdamW([
        {"params": rest_params, "lr": args.lr},
        {"params": skip_params, "lr": args.lr * 4.0},
    ], eps=1e-5, weight_decay=1e-4)

    pool = VecRealDogfightV5Pool(args.workers, args.envs_per_worker, stage=2, seed=args.seed, flags=1 | 64 | 128 | 256 | 8192)
    specs = [(3 if wi % 2 == 0 else 2, 0.22, 0.12, 0.66) for wi in range(args.workers)]
    pool.set_mixed_stages(specs)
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
    env_steps = 0

    try:
        for upd in range(1, args.updates + 1):
            frac = upd / args.updates
            mult = 0.12 + 0.88 * 0.5 * (1.0 + math.cos(math.pi * frac))
            opt.param_groups[0]["lr"] = args.lr * mult
            opt.param_groups[1]["lr"] = args.lr * 4.0 * mult
            ent_coef = 0.0014 * (1.0 - frac) + 0.00025 * frac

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
                    with torch.no_grad():
                        ref_lg, _, _ = anchor.step_actor(oi[0], h0i)
                    kl_l = F.mse_loss(torch.tanh(lg[0, :, 0]), torch.tanh(ref_lg[:, 0])) + F.mse_loss(torch.sigmoid(lg[0, :, 1:5]), torch.sigmoid(ref_lg[:, 1:5]))
                    loss = pg + 0.5 * vf - ent_coef * ent.mean() + 0.30 * dis_l + args.aux_coef * aux_l + args.sym_coef * sym + args.kl_coef * kl_l
                    opt.zero_grad(); loss.backward(); nn.utils.clip_grad_norm_(model.parameters(), 0.5); opt.step()
                    with torch.no_grad(): model.turn_log_std.clamp_(-1.55, 0.05)

            if upd % 16 == 0 or upd == 1:
                ps_norm = float(model.p_skip.weight.norm().item())
                print(f"upd {upd:3d}/{args.updates} | tot={(base_steps+env_steps)/1e6:5.2f}M | pSkipNorm={ps_norm:.3f} | wr={ep_wins/max(1,ep_cnt):5.1%} dmgR={dd_s/max(1e-3,dt_s):4.2f}", flush=True)

            if upd % args.eval_every == 0 or upd == args.updates:
                ev = evaluate_suite_v7(model, device, episodes_target=args.eval_n)
                pr = run_mech_probes_v7(model, device)
                score = calc_score(ev)
                print(
                    f"  [EVAL v10 upd {upd:3d}] #33={ev['retail_heur']:5.1%} | vsV4={ev['retail_v4']:5.1%} | "
                    f"vsV78={ev['retail_v6']:5.1%} | vsV78_FF={ev['retail_v6_ff']:5.1%} | "
                    f"vsV3={ev['retail_v3']:5.1%} ({ev['retail_v3_ratio']:.2f}x) | 4FFA={ev['retail_4ffa']:5.1%} | SCORE={score:.3f}",
                    flush=True,
                )
                print(
                    f"  [MECH v10 upd {upd:3d}] bias={pr['aim_bias']:.3f} permErr={pr['perm_err']:.1e} "
                    f"salvoΔ={pr['salvo_delta']:.3f} corona={pr['corona_peel']:+.3f} perim={pr['perim_peel']:+.3f} memΔ={pr['mem_delta']:.3f}",
                    flush=True,
                )
                meta = {"arch": "dual_attn_gru28_v7", "reflexSkip": True, "steps": int(base_steps + env_steps), "score": round(score, 4)}
                torch.save({"model": model.state_dict(), "meta": meta}, OUT_CKPT_DIR / "latest.pt")
                if score > best_score:
                    best_score = score
                    torch.save({"model": model.state_dict(), "meta": meta}, OUT_CKPT_DIR / "best.pt")
                    nb = model.export_json_v10(Path(args.out_weights), meta, selective_int16=True)
                    print(f"  *** NEW BEST v10 {best_score:.3f}! Exported {args.out_weights} ({nb/1024:.1f} KB) ***", flush=True)
    finally:
        pool.close()


if __name__ == "__main__":
    main()
