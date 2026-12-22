#!/usr/bin/env python3
from __future__ import annotations
"""
Joint Multi-Head PPO Trainer for Brain 3:
  - Head A: Strategic Mode Selector (32 -> 48 -> 24 -> 7)
  - Head B: Docked Stay-vs-Undock Controller (10 -> 24 -> 1)
  - Head C: Universal Stat-Delta Shopper (14 -> 24 -> 1, shared across any candidates)

Trains in full 180s 16-bot `ffa_mega` matches (RL bots competing head-to-head
against NovaJS baseline heuristic bots!) and exports `macro_policy_mlp_weights.json`.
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
from torch.distributions import Bernoulli, Categorical

MODE_OBS_DIM = 32
MODE_H1 = 48
MODE_H2 = 24
MODE_ACT_DIM = 7

DOCK_OBS_DIM = 10
DOCK_H1 = 24

SHOP_FEAT_DIM = 14
SHOP_H1 = 24
MAX_SHOP_ITEMS = 8

REPO_ROOT = Path(__file__).resolve().parents[2]
LIB_PATH = Path(__file__).resolve().parent / "native" / "libmacro_mega_sim.dylib"
WEIGHTS_OUT = REPO_ROOT / "nova" / "src" / "nova_plugin" / "conquest" / "macro_policy_mlp_weights.json"
CKPT_DIR = Path(__file__).resolve().parent / "checkpoints"


def ortho_init(layer: nn.Linear, gain: float = math.sqrt(2.0)) -> nn.Linear:
    nn.init.orthogonal_(layer.weight, gain=gain)
    nn.init.constant_(layer.bias, 0.0)
    return layer


class MacroPolicyActorCritic(nn.Module):
    def __init__(self):
        super().__init__()
        # Head A: Mode selector
        self.m_fc1 = ortho_init(nn.Linear(MODE_OBS_DIM, MODE_H1))
        self.m_fc2 = ortho_init(nn.Linear(MODE_H1, MODE_H2))
        self.m_out = ortho_init(nn.Linear(MODE_H2, MODE_ACT_DIM), 0.01)

        # Head B: Docked stay-vs-undock
        self.d_fc1 = ortho_init(nn.Linear(DOCK_OBS_DIM, DOCK_H1))
        self.d_out = ortho_init(nn.Linear(DOCK_H1, 1), 0.01)

        # Head C: Universal stat-delta candidate scorer (shared weights!)
        self.s_fc1 = ortho_init(nn.Linear(SHOP_FEAT_DIM, SHOP_H1))
        self.s_out = ortho_init(nn.Linear(SHOP_H1, 1), 0.01)

        # Combined Critic (takes mode_obs + dock_obs + is_docked)
        self.critic = nn.Sequential(
            ortho_init(nn.Linear(MODE_OBS_DIM + DOCK_OBS_DIM + 1, 128)),
            nn.Tanh(),
            ortho_init(nn.Linear(128, 64)),
            nn.Tanh(),
            ortho_init(nn.Linear(64, 1), 1.0),
        )

    def mode_logits(self, obs: torch.Tensor) -> torch.Tensor:
        h = torch.tanh(self.m_fc1(obs))
        h = torch.tanh(self.m_fc2(h))
        return self.m_out(h)

    def dock_logit(self, dock_obs: torch.Tensor) -> torch.Tensor:
        h = torch.tanh(self.d_fc1(dock_obs))
        return self.d_out(h).squeeze(-1)

    def shop_logits(self, shop_feats: torch.Tensor) -> torch.Tensor:
        # shop_feats: [B, MAX_SHOP_ITEMS, SHOP_FEAT_DIM] -> [B, MAX_SHOP_ITEMS]
        h = torch.tanh(self.s_fc1(shop_feats))
        return self.s_out(h).squeeze(-1)

    def value(self, mode_obs: torch.Tensor, dock_obs: torch.Tensor, is_docked: torch.Tensor) -> torch.Tensor:
        x = torch.cat([mode_obs, dock_obs, is_docked.unsqueeze(-1)], dim=-1)
        return self.critic(x).squeeze(-1)

    def forward_all(
        self,
        mode_obs: torch.Tensor,
        mode_mask_bits: torch.Tensor,
        dock_obs: torch.Tensor,
        is_docked: torch.Tensor,
        is_alive: torch.Tensor,
        shop_feats: torch.Tensor,
        shop_mask_bits: torch.Tensor,
        need_shop: torch.Tensor,
        mode_act: torch.Tensor | None = None,
        dock_act: torch.Tensor | None = None,
        shop_act: torch.Tensor | None = None,
    ):
        # Masked mode distribution
        ml = self.mode_logits(mode_obs)
        bit_idx_m = torch.arange(MODE_ACT_DIM, device=ml.device)
        m_valid = ((mode_mask_bits.unsqueeze(-1) >> bit_idx_m) & 1).bool()
        ml_masked = ml.masked_fill(~m_valid, -1e8)
        m_dist = Categorical(logits=ml_masked)

        # Dock undock distribution
        dl = self.dock_logit(dock_obs)
        d_dist = Bernoulli(logits=dl)

        # Masked universal shopper distribution
        sl = self.shop_logits(shop_feats)
        bit_idx_s = torch.arange(MAX_SHOP_ITEMS, device=sl.device)
        s_valid = ((shop_mask_bits.unsqueeze(-1) >> bit_idx_s) & 1).bool()
        sl_masked = sl.masked_fill(~s_valid, -1e8)
        s_dist = Categorical(logits=sl_masked)

        if mode_act is None:
            mode_act = m_dist.sample()
            dock_act = d_dist.sample()
            shop_act = s_dist.sample()

        # Only include log-prob & entropy of active heads for each agent on each tick!
        in_space = is_alive * (1.0 - is_docked)
        docked_active = is_alive * is_docked
        shop_active = need_shop * (s_valid.sum(dim=-1) > 1).float()

        logp = (
            in_space * m_dist.log_prob(mode_act)
            + docked_active * d_dist.log_prob(dock_act)
            + shop_active * s_dist.log_prob(shop_act)
        )
        ent = (
            in_space * m_dist.entropy()
            + docked_active * d_dist.entropy()
            + shop_active * s_dist.entropy()
        )
        val = self.value(mode_obs, dock_obs, is_docked)
        return mode_act, dock_act, shop_act, logp, ent, val


def export_macro_json(model: MacroPolicyActorCritic, path: Path, meta: dict):
    def q16(tensor: torch.Tensor):
        arr = tensor.detach().cpu().numpy().reshape(-1).astype(np.float32)
        scale = max(float(np.max(np.abs(arr))) / 32767.0, 1e-8)
        q = np.clip(np.round(arr / scale), -32767, 32767).astype(np.int32).tolist()
        return q, round(scale, 8)

    def f_bias(tensor: torch.Tensor):
        return [round(float(x), 5) for x in tensor.detach().cpu().numpy().reshape(-1)]

    mw1, msw1 = q16(model.m_fc1.weight)
    mw2, msw2 = q16(model.m_fc2.weight)
    mw3, msw3 = q16(model.m_out.weight)
    dw1, dsw1 = q16(model.d_fc1.weight)
    dw2, dsw2 = q16(model.d_out.weight)
    sw1, ssw1 = q16(model.s_fc1.weight)
    sw2, ssw2 = q16(model.s_out.weight)

    payload = {
        "version": 1,
        "trained": True,
        "mode": {
            "obsDim": MODE_OBS_DIM, "h1": MODE_H1, "h2": MODE_H2, "actDim": MODE_ACT_DIM,
            "scaleW1": msw1, "scaleW2": msw2, "scaleW3": msw3,
            "w1": mw1, "b1": f_bias(model.m_fc1.bias),
            "w2": mw2, "b2": f_bias(model.m_fc2.bias),
            "w3": mw3, "b3": f_bias(model.m_out.bias),
        },
        "dock": {
            "obsDim": DOCK_OBS_DIM, "h1": DOCK_H1,
            "scaleW1": dsw1, "scaleW2": dsw2,
            "w1": dw1, "b1": f_bias(model.d_fc1.bias),
            "w2": dw2, "b2": f_bias(model.d_out.bias),
        },
        "shopper": {
            "featDim": SHOP_FEAT_DIM, "h1": SHOP_H1,
            "scaleW1": ssw1, "scaleW2": ssw2,
            "w1": sw1, "b1": f_bias(model.s_fc1.bias),
            "w2": sw2, "b2": f_bias(model.s_out.bias),
        },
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
    lib.macro_create.restype = ctypes.c_void_p
    lib.macro_create.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_uint64, ctypes.c_int]
    lib.macro_destroy.argtypes = [ctypes.c_void_p]
    lib.macro_get_obs.argtypes = [
        ctypes.c_void_p,
        ctypes.c_void_p, ctypes.c_void_p,
        ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p,
        ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p,
    ]
    lib.macro_step_batch.argtypes = [
        ctypes.c_void_p,
        ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p,
        ctypes.c_void_p, ctypes.c_void_p,
        ctypes.c_void_p, ctypes.c_void_p,
        ctypes.c_void_p, ctypes.c_void_p,
        ctypes.c_void_p, ctypes.c_void_p,
        ctypes.c_void_p, ctypes.c_void_p,
    ]

    A = args.num_arenas
    R = args.rl_per_arena
    N = A * R  # total RL agents stepping in parallel
    T = args.rollout_steps
    batch_size = N * T

    handle = lib.macro_create(A, R, args.seed, 8)
    model = MacroPolicyActorCritic()
    optimizer = torch.optim.Adam(model.parameters(), lr=3e-4, eps=1e-5)

    # Shared numpy buffers
    m_obs = np.zeros((N, MODE_OBS_DIM), dtype=np.float32)
    m_mask = np.zeros(N, dtype=np.uint32)
    d_obs = np.zeros((N, DOCK_OBS_DIM), dtype=np.float32)
    is_dock = np.zeros(N, dtype=np.uint8)
    is_alive = np.zeros(N, dtype=np.uint8)
    s_feat = np.zeros((N, MAX_SHOP_ITEMS, SHOP_FEAT_DIM), dtype=np.float32)
    s_mask = np.zeros(N, dtype=np.uint32)
    need_shop = np.zeros(N, dtype=np.uint8)

    rew_np = np.zeros(N, dtype=np.float32)
    done_np = np.zeros(N, dtype=np.float32)
    rl_tier = np.zeros(A, dtype=np.float32)
    h_tier = np.zeros(A, dtype=np.float32)
    rl_worth = np.zeros(A, dtype=np.float32)
    h_worth = np.zeros(A, dtype=np.float32)
    rl_kills = np.zeros(A, dtype=np.float32)
    h_kills = np.zeros(A, dtype=np.float32)
    rl_deaths = np.zeros(A, dtype=np.float32)
    h_deaths = np.zeros(A, dtype=np.float32)

    # Rollout buffers
    buf_m_obs = torch.zeros((T, N, MODE_OBS_DIM), dtype=torch.float32)
    buf_m_mask = torch.zeros((T, N), dtype=torch.int64)
    buf_d_obs = torch.zeros((T, N, DOCK_OBS_DIM), dtype=torch.float32)
    buf_docked = torch.zeros((T, N), dtype=torch.float32)
    buf_alive = torch.zeros((T, N), dtype=torch.float32)
    buf_s_feat = torch.zeros((T, N, MAX_SHOP_ITEMS, SHOP_FEAT_DIM), dtype=torch.float32)
    buf_s_mask = torch.zeros((T, N), dtype=torch.int64)
    buf_need_s = torch.zeros((T, N), dtype=torch.float32)
    buf_m_act = torch.zeros((T, N), dtype=torch.int64)
    buf_d_act = torch.zeros((T, N), dtype=torch.float32)
    buf_s_act = torch.zeros((T, N), dtype=torch.int64)
    buf_logp = torch.zeros((T, N), dtype=torch.float32)
    buf_rew = torch.zeros((T, N), dtype=torch.float32)
    buf_done = torch.zeros((T, N), dtype=torch.float32)
    buf_val = torch.zeros((T, N), dtype=torch.float32)

    def fetch_obs():
        lib.macro_get_obs(
            handle,
            m_obs.ctypes.data, m_mask.ctypes.data,
            d_obs.ctypes.data, is_dock.ctypes.data, is_alive.ctypes.data,
            s_feat.ctypes.data, s_mask.ctypes.data, need_shop.ctypes.data,
        )

    fetch_obs()
    num_updates = max(1, args.total_steps // batch_size)
    best_tier_margin = -999.0
    t0 = time.perf_counter()

    for upd in range(1, num_updates + 1):
        frac = (upd - 1) / max(1, num_updates)
        lr_now = 3e-4 * (1.0 - 0.75 * frac)
        ent_coef = 0.015 + (0.002 - 0.015) * frac
        for pg in optimizer.param_groups:
            pg["lr"] = lr_now

        match_rl_t, match_h_t = [], []
        match_rl_w, match_h_w = [], []
        match_rl_k, match_h_k = [], []
        match_rl_d, match_h_d = [], []

        with torch.no_grad():
            for step in range(T):
                t_mo = torch.from_numpy(m_obs.copy())
                t_mm = torch.from_numpy(m_mask.astype(np.int64))
                t_do = torch.from_numpy(d_obs.copy())
                t_dk = torch.from_numpy(is_dock.astype(np.float32))
                t_al = torch.from_numpy(is_alive.astype(np.float32))
                t_sf = torch.from_numpy(s_feat.copy())
                t_sm = torch.from_numpy(s_mask.astype(np.int64))
                t_ns = torch.from_numpy(need_shop.astype(np.float32))

                buf_m_obs[step] = t_mo
                buf_m_mask[step] = t_mm
                buf_d_obs[step] = t_do
                buf_docked[step] = t_dk
                buf_alive[step] = t_al
                buf_s_feat[step] = t_sf
                buf_s_mask[step] = t_sm
                buf_need_s[step] = t_ns

                ma, da, sa, logp, _ent, val = model.forward_all(
                    t_mo, t_mm, t_do, t_dk, t_al, t_sf, t_sm, t_ns
                )
                buf_m_act[step] = ma
                buf_d_act[step] = da
                buf_s_act[step] = sa
                buf_logp[step] = logp
                buf_val[step] = val

                ma_np = np.ascontiguousarray(ma.numpy(), dtype=np.int32)
                da_np = np.ascontiguousarray(da.numpy(), dtype=np.int32)
                sa_np = np.ascontiguousarray(sa.numpy(), dtype=np.int32)
                lib.macro_step_batch(
                    handle,
                    ma_np.ctypes.data, da_np.ctypes.data, sa_np.ctypes.data,
                    rew_np.ctypes.data, done_np.ctypes.data,
                    rl_tier.ctypes.data, h_tier.ctypes.data,
                    rl_worth.ctypes.data, h_worth.ctypes.data,
                    rl_kills.ctypes.data, h_kills.ctypes.data,
                    rl_deaths.ctypes.data, h_deaths.ctypes.data,
                )
                buf_rew[step] = torch.from_numpy(rew_np)
                buf_done[step] = torch.from_numpy(done_np)

                if done_np[0] > 0.5:
                    match_rl_t.append(float(rl_tier.mean()))
                    match_h_t.append(float(h_tier.mean()))
                    match_rl_w.append(float(rl_worth.mean()))
                    match_h_w.append(float(h_worth.mean()))
                    match_rl_k.append(float(rl_kills.mean()))
                    match_h_k.append(float(h_kills.mean()))
                    match_rl_d.append(float(rl_deaths.mean()))
                    match_h_d.append(float(h_deaths.mean()))

                fetch_obs()

            next_val = model.value(
                torch.from_numpy(m_obs.copy()),
                torch.from_numpy(d_obs.copy()),
                torch.from_numpy(is_dock.astype(np.float32)),
            )

        adv = torch.zeros((T, N), dtype=torch.float32)
        last_gae = torch.zeros(N, dtype=torch.float32)
        for t in reversed(range(T)):
            nt = 1.0 - buf_done[t]
            nv = next_val if t == T - 1 else buf_val[t + 1]
            delta = buf_rew[t] + 0.995 * nv * nt - buf_val[t]
            last_gae = delta + 0.995 * 0.95 * nt * last_gae
            adv[t] = last_gae
        ret = adv + buf_val

        # Flatten
        b_mo = buf_m_obs.reshape(-1, MODE_OBS_DIM)
        b_mm = buf_m_mask.reshape(-1)
        b_do = buf_d_obs.reshape(-1, DOCK_OBS_DIM)
        b_dk = buf_docked.reshape(-1)
        b_al = buf_alive.reshape(-1)
        b_sf = buf_s_feat.reshape(-1, MAX_SHOP_ITEMS, SHOP_FEAT_DIM)
        b_sm = buf_s_mask.reshape(-1)
        b_ns = buf_need_s.reshape(-1)
        b_ma = buf_m_act.reshape(-1)
        b_da = buf_d_act.reshape(-1)
        b_sa = buf_s_act.reshape(-1)
        b_lp = buf_logp.reshape(-1)
        b_adv = adv.reshape(-1)
        b_ret = ret.reshape(-1)

        inds = np.arange(batch_size)
        for _ in range(4):
            np.random.shuffle(inds)
            for s in range(0, batch_size, 4096):
                mb = inds[s : s + 4096]
                _, _, _, nlp, ent, nval = model.forward_all(
                    b_mo[mb], b_mm[mb], b_do[mb], b_dk[mb], b_al[mb],
                    b_sf[mb], b_sm[mb], b_ns[mb],
                    b_ma[mb], b_da[mb], b_sa[mb],
                )
                ratio = (nlp - b_lp[mb]).exp()
                m_adv = (b_adv[mb] - b_adv[mb].mean()) / (b_adv[mb].std() + 1e-8)
                pg = torch.max(-m_adv * ratio, -m_adv * ratio.clamp(0.8, 1.2)).mean()
                vf = 0.5 * ((nval - b_ret[mb]) ** 2).mean()
                loss = pg - ent_coef * ent.mean() + 0.5 * vf
                optimizer.zero_grad(set_to_none=True)
                loss.backward()
                nn.utils.clip_grad_norm_(model.parameters(), 0.5)
                optimizer.step()

        if match_rl_t and (upd % 4 == 0 or upd == num_updates):
            steps = upd * batch_size
            sps = steps / max(1e-3, time.perf_counter() - t0)
            # Fast deterministic 32-arena evaluation (exact production argmax / threshold >= 0.5)
            ea = 32
            er_per = R
            en = ea * er_per
            eh = lib.macro_create(ea, er_per, 77777 + upd, 8)
            emo = np.zeros((en, MODE_OBS_DIM), dtype=np.float32)
            emm = np.zeros(en, dtype=np.uint32)
            edo = np.zeros((en, DOCK_OBS_DIM), dtype=np.float32)
            edk = np.zeros(en, dtype=np.uint8)
            eal = np.zeros(en, dtype=np.uint8)
            esf = np.zeros((en, MAX_SHOP_ITEMS, SHOP_FEAT_DIM), dtype=np.float32)
            esm = np.zeros(en, dtype=np.uint32)
            ens = np.zeros(en, dtype=np.uint8)
            erew = np.zeros(en, dtype=np.float32)
            edone = np.zeros(en, dtype=np.float32)
            e_rt, e_ht = np.zeros(ea, dtype=np.float32), np.zeros(ea, dtype=np.float32)
            e_rw, e_hw = np.zeros(ea, dtype=np.float32), np.zeros(ea, dtype=np.float32)
            e_rk, e_hk = np.zeros(ea, dtype=np.float32), np.zeros(ea, dtype=np.float32)
            e_rd, e_hd = np.zeros(ea, dtype=np.float32), np.zeros(ea, dtype=np.float32)
            lib.macro_get_obs(eh, emo.ctypes.data, emm.ctypes.data, edo.ctypes.data, edk.ctypes.data, eal.ctypes.data, esf.ctypes.data, esm.ctypes.data, ens.ctypes.data)
            with torch.no_grad():
                bit_m = torch.arange(MODE_ACT_DIM)
                bit_s = torch.arange(MAX_SHOP_ITEMS)
                for _st in range(360):
                    ml = model.mode_logits(torch.from_numpy(emo))
                    mv = ((torch.from_numpy(emm.astype(np.int64)).unsqueeze(-1) >> bit_m) & 1).bool()
                    ema = ml.masked_fill(~mv, -1e8).argmax(dim=-1).numpy().astype(np.int32)
                    dl = model.dock_logit(torch.from_numpy(edo))
                    eda = (torch.sigmoid(dl) >= 0.5).numpy().astype(np.int32)
                    sl = model.shop_logits(torch.from_numpy(esf))
                    sv = ((torch.from_numpy(esm.astype(np.int64)).unsqueeze(-1) >> bit_s) & 1).bool()
                    esa = sl.masked_fill(~sv, -1e8).argmax(dim=-1).numpy().astype(np.int32)
                    lib.macro_step_batch(
                        eh, np.ascontiguousarray(ema).ctypes.data, np.ascontiguousarray(eda).ctypes.data, np.ascontiguousarray(esa).ctypes.data,
                        erew.ctypes.data, edone.ctypes.data,
                        e_rt.ctypes.data, e_ht.ctypes.data, e_rw.ctypes.data, e_hw.ctypes.data,
                        e_rk.ctypes.data, e_hk.ctypes.data, e_rd.ctypes.data, e_hd.ctypes.data,
                    )
                    lib.macro_get_obs(eh, emo.ctypes.data, emm.ctypes.data, edo.ctypes.data, edk.ctypes.data, eal.ctypes.data, esf.ctypes.data, esm.ctypes.data, ens.ctypes.data)
            lib.macro_destroy(eh)
            rt, ht = float(e_rt.mean()), float(e_ht.mean())
            rw, hw = float(e_rw.mean()), float(e_hw.mean())
            rk, hk = float(e_rk.mean()), float(e_hk.mean())
            rd, hd = float(e_rd.mean()), float(e_hd.mean())
            print(
                f"[Macro {upd:3d}/{num_updates}] steps={steps/1e6:5.2f}M sps={sps/1e3:5.1f}k | "
                f"DetTier RL={rt:.2f} vs Heur={ht:.2f} | "
                f"Worth RL={rw/1e3:.0f}k vs Heur={hw/1e3:.0f}k | "
                f"K/D RL={rk:.2f}/{rd:.2f} vs Heur={hk:.2f}/{hd:.2f}"
            )
            margin = (rt - ht) + (rw - hw) / 200000.0 + 0.15 * ((rk - rd) - (hk - hd))
            if margin > best_tier_margin:
                best_tier_margin = margin
                torch.save(model.state_dict(), CKPT_DIR / "macro_best.pt")
                export_macro_json(model, WEIGHTS_OUT, {
                    "steps": steps,
                    "rlAvgMaxTier": round(rt, 3),
                    "heurAvgMaxTier": round(ht, 3),
                    "rlAvgNetWorth": round(rw, 1),
                    "heurAvgNetWorth": round(hw, 1),
                })

    lib.macro_destroy(handle)


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("--num-arenas", type=int, default=128)
    p.add_argument("--rl-per-arena", type=int, default=4)
    p.add_argument("--rollout-steps", type=int, default=180)
    p.add_argument("--total-steps", type=int, default=12_000_000)
    p.add_argument("--seed", type=int, default=2026)
    train(p.parse_args())
