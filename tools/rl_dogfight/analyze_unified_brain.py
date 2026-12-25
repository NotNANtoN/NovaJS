#!/usr/bin/env python3
"""
Interpretability, Feature Attribution, Action Usage & Tournament Benchmark
for Unified Zero-STE Pure-BitNet Brains (`unified_ffa_w1a1_v1` v2/v3/v4).

Measures:
  1. Pure-BitNet Morris counter & neuron health (sign balance, |fsm| saturation, scale floors, GRU memDelta).
  2. Exact gradient-based feature attribution (|dLoss/dx * x| & |dLogit/dx| std-weighted) grouped by semantic
     feature family AND top-15 individual most-used inputs for both Intent Head and Flight Head!
  3. Per-intent `fc_skip` top weights (showing which core features wire directly to turn/thrust/fire/land per intent).
  4. Optional 12-match unseen-seed 300s 4-way real-retail `ffa_mega` tournament benchmark.
"""

import argparse
import json
import sys
from pathlib import Path
from typing import Any

import numpy as np
import torch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import train_unified_ffa_local as tr


CORE_NAMES_68 = [
    "ego_vx", "ego_vy", "speed", "shieldR", "armorR", "minHp", "recentDps", "secAmmoR",
    "primReady", "secReady", "hasFwdGun", "hasTurret", "hasBeam", "primRange", "shotSpeed", "turnRate",
    "tier", "shipWorth", "credits", "cargoFill", "cargoVal", "canBuyHull", "canBuyOut", "credToHullR",
    "star_ux", "star_uy", "starDanger", "perimDanger",
    "mkt_dx", "mkt_dy", "mkt_dist", "mkt_inZone", "mkt_mult", "mkt_danger", "mkt_isStn",
    "safe_dx", "safe_dy", "safe_dist", "safe_inZone", "safe_danger", "harv_dist",
    "dockCooldown", "hasSellCargo", "totalWorth", "ffaRank",
    "host_lead_ux", "host_lead_uy", "host_inRng",
    "ast_lead_ux", "ast_lead_uy", "ast_dist",
    "ore_ux", "ore_uy", "ore_dist",
    "mkt_ux", "mkt_uy", "mkt_velAlign",
    "safe_ux", "safe_uy", "maxThreatRel",
    "inPortDef650", "hasCloakDev", "isCloaked", "hasEscapePod",
    "hasFighterBay", "harv_inZone", "harv_ux", "harv_uy",
]

INTENT_NAMES = ["GATHER", "HAUL", "HARVEST", "ATTACK", "RETREAT"]
ACT_NAMES = ["turn", "thrust", "brake", "fire_pri", "fire_sec", "land_harv", "cloak"]


def build_feature_groups(obs_dim: int, core_dim: int, max_planets: int, planet_dim: int) -> list[tuple[str, int, int]]:
    groups = [
        ("Self Kinematics & HP", 0, 7),
        ("Weapons & Ship Stats", 7, 16),
        ("Economy & Upgrades", 16, 24),
        ("Solar Corona & Perim", 24, 28),
        ("Market & Safe Planets", 28, 41),
        ("Cooldown/Cargo/Worth", 41, 45),
    ]
    if core_dim >= 60:
        groups.extend([
            ("Hostile Ballistic Lead", 45, 48),
            ("Asteroid Ballistic Lead", 48, 51),
            ("Best Ore Bearing", 51, 54),
            ("Planet Unit Bearings", 54, 59),
            ("Strongest Threat Rel", 59, 60),
        ])
    if core_dim >= 68:
        groups.extend([
            ("Hub Port/Cloak/Pod/Bay", 60, 65),
            ("Rich Harvest Bearing", 65, 68),
        ])
    off = core_dim
    ship_span = 1 + tr.UNIFIED_MAX_SHIPS * tr.UNIFIED_SHIP_DIM
    groups.append(("Ships Attention Set", off, off + ship_span))
    off += ship_span
    proj_span = 1 + tr.UNIFIED_MAX_PROJS * tr.UNIFIED_PROJ_DIM
    groups.append(("Projectiles Attn Set", off, off + proj_span))
    off += proj_span
    ast_span = 1 + tr.UNIFIED_MAX_ASTS * tr.UNIFIED_AST_DIM
    groups.append(("Asteroids Attn Set", off, off + ast_span))
    off += ast_span
    ore_span = 1 + tr.UNIFIED_MAX_ORES * tr.UNIFIED_ORE_DIM
    groups.append(("Floating Ore Attn Set", off, off + ore_span))
    off += ore_span
    if off < obs_dim:
        pl_span = 1 + max_planets * planet_dim
        if off + pl_span <= obs_dim:
            groups.append(("Hubs & Planets Attn Set", off, off + pl_span))
            off += pl_span
    if hasattr(tr, "UNIFIED_RADAR_DIM") and off < obs_dim:
        rad_span = tr.UNIFIED_RADAR_DIM
        if off + rad_span <= obs_dim:
            groups.append(("360 Polar Radar Ring", off, off + rad_span))
            off += rad_span
    return groups


def feature_name(idx: int, obs_dim: int, core_dim: int, max_planets: int, planet_dim: int) -> str:
    if idx < len(CORE_NAMES_68) and idx < core_dim:
        return CORE_NAMES_68[idx]
    for gname, lo, hi in build_feature_groups(obs_dim, core_dim, max_planets, planet_dim):
        if lo <= idx < hi:
            return f"{gname}[{idx - lo}]"
    return f"obs[{idx}]"


def analyze_checkpoint(
    ckpt_path: Path,
    weights_path: Path,
    demo_bin: Path,
    eval_matches: int = 0,
    eval_sec: int = 300,
    seed_base: int = 90000,
    opp_mode: str = "four_way",
):
    ckpt = torch.load(ckpt_path, map_location="cpu", weights_only=False)
    res_h = int(ckpt.get("res_h", 256))
    depth = int(ckpt.get("depth", 3 if "fc2c.w_int" in ckpt["model"] else 2))
    gru_h = int(ckpt.get("gru_h", 32))
    dock_h = int(ckpt.get("dock_h", 24))
    shop_h = int(ckpt.get("shop_h", 24))
    signed_enc = bool(ckpt.get("signed_enc", "z_bias" in ckpt["model"]))
    is_v12 = bool(ckpt.get("v12", ckpt["model"]["core_enc.weight"].shape[1] >= 68))
    m = tr.UnifiedFfaPureBitNet(
        res_h=res_h,
        depth=depth,
        gru_h=gru_h,
        dock_h=dock_h,
        shop_h=shop_h,
        signed_enc=signed_enc,
        v12=is_v12,
    )
    m.load_state_dict(ckpt["model"], strict=False)
    m.eval()

    upd = ckpt.get("update", "?")
    sz = weights_path.stat().st_size if weights_path.exists() else 0
    tag = "v12" if is_v12 else "v11"
    print(f"=== UNIFIED PURE-BITNET INTERPRETABILITY REPORT ({ckpt_path.parent.name}, {tag}, upd={upd}, {sz:,} B) ===")

    # 1. Pure-BitNet Morris counter & neuron health
    print("\n1) Pure-BitNet 16-bit Morris Counter & Scale Health:")
    m_layers = [("fc1", m.fc1), ("gru_ih", m.gru_ih), ("fc2", m.fc2), ("fc_g", m.fc_g), ("fc2b", m.fc2b)]
    if getattr(m, "fc2c", None) is not None:
        m_layers.append(("fc2c", m.fc2c))
    for name, layer in m_layers:
        fsm = layer.fsm.float()
        sc = layer.scale.detach()
        pos_pct = float((layer.w_int > 0).float().mean()) * 100
        sat_pct = float((fsm.abs() >= 32000).float().mean()) * 100
        low_sc = int((sc <= 0.015).sum())
        print(
            f"  {name:6s}: w+={pos_pct:5.1f}% | |fsm| mean={fsm.abs().mean():7.1f} sat={sat_pct:4.1f}% | "
            f"scale min={sc.min():.4f} med={sc.median():.4f} max={sc.max():.4f} floor={low_sc}"
        )

    # 2. Load real-retail states from rollout/demo bin for attribution + GRU memDelta + fc1 sign(z) health
    fl, _, sh = tr.read_binary_dataset(demo_bin)
    n_sample = min(2048, len(fl))
    rng = np.random.default_rng(42)
    idx = rng.choice(len(fl), size=n_sample, replace=False)
    obs_np = fl[idx, : m.obs_dim].astype(np.float32)

    # Check fc1 sign(z) stuck-bit health across all 288 trunk inputs!
    with torch.no_grad():
        z_chk = m.encode_trunk(torch.from_numpy(obs_np))
        pos_frac = (z_chk >= 0).float().mean(dim=0)
        stuck_core = int(((pos_frac[:64] > 0.95) | (pos_frac[:64] < 0.05)).sum())
        stuck_enc = int(((pos_frac[64:] > 0.95) | (pos_frac[64:] < 0.05)).sum())
        stuck_proj = int(((pos_frac[112:160] > 0.95) | (pos_frac[112:160] < 0.05)).sum())
        print(
            f"\n1b) fc1 Input Sign Health (288 bits): mean(z>=0)={float(pos_frac.mean()):.3f} | "
            f"stuck core={stuck_core}/64, enc+radar={stuck_enc}/224, projs={stuck_proj}/48"
        )

    # GRU memory sensitivity (memDelta): compare output with real h_prev vs zeroed h_prev
    demo_gru_h = fl.shape[1] - m.obs_dim - 2 * m.flight_act_dim - 6
    fl_tail_demo = m.obs_dim + demo_gru_h + 2 * m.flight_act_dim
    # Build realistic GRU states by running a short sequential rollout on first 512 contiguous steps
    with torch.no_grad():
        seq_obs = torch.from_numpy(fl[:512, : m.obs_dim]).view(16, 32, m.obs_dim)
        seq_new = torch.from_numpy(fl[:512, fl_tail_demo + 3]).view(16, 32)
        h_zero = torch.zeros(16, m.gru_h)
        lg_real, ilg_real, hs_real, _ = m.forward_flight_seq(seq_obs, seq_new, h_zero)
        # Re-eval last step with zeroed h vs real h
        lg_z, ilg_z, _, _ = m.step_flight(seq_obs[:, -1], torch.zeros(16, m.gru_h))
        lg_r, ilg_r, _, _ = m.step_flight(seq_obs[:, -1], hs_real[:, -2])
        mem_delta_fl = float((torch.tanh(lg_r[:, 0]) - torch.tanh(lg_z[:, 0])).abs().mean())
        mem_delta_int = float((torch.softmax(ilg_r, -1) - torch.softmax(ilg_z, -1)).abs().mean())
        h_rms = float(hs_real.pow(2).mean().sqrt())
        print(f"\n2) GRU-{m.gru_h} Memory Usage: rms(h)={h_rms:.4f}, turn memDelta={mem_delta_fl:.4f}, intent memDelta={mem_delta_int:.4f}")

    # 3. Exact permutation-ablation importance
    print("\n3) Feature Group Importance (Permutation Ablation — Exact for 1-Bit Binary Activations!):")
    h_pool = hs_real.reshape(-1, m.gru_h)
    h_batch = h_pool[torch.randint(0, h_pool.shape[0], (n_sample,))]

    with torch.no_grad():
        obs_base = torch.from_numpy(obs_np)
        base_lg, base_ilg, _, _ = m.step_flight(obs_base, h_batch)
        base_act = torch.cat([torch.tanh(base_lg[:, 0:1]), torch.sigmoid(base_lg[:, 1:])], dim=-1)
        base_int_p = torch.softmax(base_ilg, dim=-1)

        # Print predicted intent & action distribution on real states
        pred_int = base_ilg.argmax(dim=-1).numpy()
        int_pcts = [round(100.0 * float((pred_int == k).mean()), 1) for k in range(tr.UNIFIED_INTENT_DIM)]
        print(f"  Predicted Intent Mix [GATHER,HAUL,HARV,ATK,RET]: {int_pcts}")
        print(
            f"  Predicted Actions: |turn|={float(base_act[:,0].abs().mean()):.3f}, "
            + ", ".join(f"{ACT_NAMES[k]}={float((base_act[:,k]>=0.5).float().mean()):.3f}" for k in range(1, m.flight_act_dim))
        )

        groups = build_feature_groups(m.obs_dim, m.core_dim, m.max_planets, m.planet_dim)
        rows = []
        for gname, lo, hi in groups:
            obs_perm = obs_base.clone()
            perm_i = torch.randperm(n_sample)
            obs_perm[:, lo:hi] = obs_base[perm_i, lo:hi]
            lg_p, ilg_p, _, _ = m.step_flight(obs_perm, h_batch)
            act_p = torch.cat([torch.tanh(lg_p[:, 0:1]), torch.sigmoid(lg_p[:, 1:])], dim=-1)
            int_p = torch.softmax(ilg_p, dim=-1)
            d_turn = float((act_p[:, 0] - base_act[:, 0]).abs().mean())
            d_fire = float((act_p[:, 3] - base_act[:, 3]).abs().mean())
            d_land = float((act_p[:, 5] - base_act[:, 5]).abs().mean())
            d_fl = float((act_p - base_act).abs().mean())
            d_int = float((int_p - base_int_p).abs().sum(dim=-1).mean() * 0.5)
            rows.append((d_fl + d_int, gname, d_int, d_fl, d_turn, d_fire, d_land))
        rows.sort(reverse=True)
        print(f"  {'Feature Group':26s} | {'ΔIntent':>8s} | {'ΔFlight':>8s} | {'ΔTurn':>7s} | {'ΔFire':>7s} | {'ΔLand':>7s}")
        print("  " + "-" * 74)
        for _, gname, di, dfl, dt, dfi, dl in rows:
            print(f"  {gname:26s} | {di:8.4f} | {dfl:8.4f} | {dt:7.4f} | {dfi:7.4f} | {dl:7.4f}")

        # Top-15 individual core features by permutation sensitivity
        core_scores = []
        for c in range(m.core_dim):
            if float(obs_base[:, c].std()) < 1e-5:
                continue
            obs_perm = obs_base.clone()
            obs_perm[:, c] = obs_base[torch.randperm(n_sample), c]
            lg_p, ilg_p, _, _ = m.step_flight(obs_perm, h_batch)
            act_p = torch.cat([torch.tanh(lg_p[:, 0:1]), torch.sigmoid(lg_p[:, 1:])], dim=-1)
            int_p = torch.softmax(ilg_p, dim=-1)
            d_fl = float((act_p - base_act).abs().mean())
            d_int = float((int_p - base_int_p).abs().sum(dim=-1).mean() * 0.5)
            core_scores.append((d_fl + d_int, c, d_int, d_fl))
        core_scores.sort(reverse=True)
        print("\n4) Top-15 Individual Core Inputs Used Most:")
        for tot, c, di, dfl in core_scores[:15]:
            print(
                f"  [{c:2d}] {feature_name(c, m.obs_dim, m.core_dim, m.max_planets, m.planet_dim):16s}: "
                f"ΔIntent={di:.4f}, ΔFlight={dfl:.4f}"
            )

        # Direct fc_skip top weights for turn & fire_pri per intent
        print("\n5) Direct Per-Intent `fc_skip` Top Wiring (turn / fire_pri / land):")
        w_skip = m.fc_skip.detach().numpy()  # [5, act_dim, core_dim]
        for it_i in (0, 1, 2, 3, 4):
            top_turn = np.argsort(-np.abs(w_skip[it_i, 0]))[:4]
            top_fire = np.argsort(-np.abs(w_skip[it_i, 3]))[:3]
            top_land = np.argsort(-np.abs(w_skip[it_i, 5]))[:2]
            t_str = ", ".join(
                f"{feature_name(int(k), m.obs_dim, m.core_dim, m.max_planets, m.planet_dim)}({w_skip[it_i,0,k]:+.2f})"
                for k in top_turn
            )
            f_str = ", ".join(
                f"{feature_name(int(k), m.obs_dim, m.core_dim, m.max_planets, m.planet_dim)}({w_skip[it_i,3,k]:+.2f})"
                for k in top_fire
            )
            l_str = ", ".join(
                f"{feature_name(int(k), m.obs_dim, m.core_dim, m.max_planets, m.planet_dim)}({w_skip[it_i,5,k]:+.2f})"
                for k in top_land
            )
            print(f"  {INTENT_NAMES[it_i]:7s} | turn: {t_str} | pri: {f_str} | land: {l_str}")

        # Shopper summary on recorded shop transitions (if any)
        if sh.shape[0] > 0:
            nc_col = demo_gru_h + m.max_shop_cands * m.shop_dim
            act_col = nc_col + 1
            chosen = sh[:, act_col].astype(np.int64)
            n_save = int((chosen == 0).sum())
            # Candidate feature[0]=isHull, [1]=isOutfit, [18]=isPod, [19]=isCloakOrLic, [20]=isBayOrTurret
            n_hull = n_out = n_pod = n_clk = n_bay = 0
            for r in range(sh.shape[0]):
                a = int(chosen[r])
                if a <= 0 or a >= m.max_shop_cands:
                    continue
                f0 = demo_gru_h + a * m.shop_dim
                if sh[r, f0 + 0] > 0.5:
                    n_save += 1
                elif sh[r, f0 + 1] > 0.5:
                    n_hull += 1
                else:
                    n_out += 1
                if m.shop_dim >= 22:
                    if sh[r, f0 + 18] > 0.5:
                        n_pod += 1
                    if sh[r, f0 + 19] > 0.5:
                        n_clk += 1
                    if sh[r, f0 + 20] > 0.5:
                        n_bay += 1
            print(
                f"\n5b) Shopper Purchases in Bin (N={sh.shape[0]}): "
                f"Save={n_save}, Hull={n_hull}, Outfit={n_out}"
                + (f" (Pod={n_pod}, Cloak/Lic={n_clk}, Bay/Tur={n_bay})" if m.shop_dim >= 22 else "")
            )

    # 6. Optional unbiased tournament evaluation
    if eval_matches > 0 and weights_path.exists():
        pool = tr.UnifiedWorkerPool(min(6, eval_matches))
        try:
            ev = tr.evaluate_unified_tournament(
                pool, weights_path, n_matches=eval_matches, duration_sec=eval_sec, seed_base=seed_base, opp_mode=opp_mode
            )
            label = "Head-to-Head vs UNI v3 + C5 + STE" if opp_mode == "vs_v3" else "4-Way Tournament"
            print(f"\n6) {eval_matches}-Match Unseen-Seed {eval_sec}s {label} ({eval_matches*4} bot-matches/group):")
            print("  " + tr.format_eval_summary(ev))
            print(json.dumps(ev, indent=2))
        finally:
            pool.close()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--ckpt", type=str, required=True)
    ap.add_argument("--weights", type=str, required=True)
    ap.add_argument("--demo-bin", type=str, required=True)
    ap.add_argument("--eval-matches", type=int, default=12)
    ap.add_argument("--eval-sec", type=int, default=300)
    ap.add_argument("--seed-base", type=int, default=90000)
    ap.add_argument("--opp-mode", type=str, default="four_way")
    args = ap.parse_args()
    analyze_checkpoint(
        Path(args.ckpt),
        Path(args.weights),
        Path(args.demo_bin),
        eval_matches=args.eval_matches,
        eval_sec=args.eval_sec,
        seed_base=args.seed_base,
        opp_mode=args.opp_mode,
    )


if __name__ == "__main__":
    main()
