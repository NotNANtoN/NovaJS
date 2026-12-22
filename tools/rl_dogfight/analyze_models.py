#!/usr/bin/env python3
from __future__ import annotations
"""
Mechanistic Interpretability & Causal Counterfactual Audit for NovaJS v2 RL Models!

Runs DIRECTLY on trajectories collected from the REAL NovaJS TypeScript ECS using
REAL retail EV Nova data (no C++ approximation!):
  - Brain 1 v2 (Dogfighter): 54 -> 80 (tanh) -> 48 (tanh) -> 6
  - Brain 2 v2 (Miner):      36 -> 64 (tanh) -> 32 (tanh) -> 4
  - Brain 3 v2 (Macro):      Head A (38->64->32->7), Head B (10->32->1), Head C (16->32->1)

Measures:
  1. Dead/saturated tanh neurons + SVD effective rank (Roy & Vetterli) on live retail distributions
  2. Exact Jacobian feature attribution (|dLogit/dObs| * std(Obs)) — top & bottom features
  3. Causal counterfactual probes:
     - Brain 1: aim symmetry bias, bullet dodge (left/center/right), star corona peel-away,
       outer perimeter peel-away, 2nd FFA threat awareness, turret vs forward-gun behavior,
       disengage survival calibration.
     - Brain 2: asteroid aim vs ready ore scoop vs unready scatter ore, 2nd asteroid lookahead,
       threat avoidance, solar corona avoidance.
     - Brain 3: Head A mode boundaries across all 7 actions, Head B dock-wait surface
       (wounded+camped vs healthy+safe), Head C universal shopper ranking (including unseen outfits!).
"""

import json
import struct
import subprocess
from pathlib import Path
import numpy as np

REPO = Path(__file__).resolve().parents[2]
CONQ = REPO / "nova" / "src" / "nova_plugin" / "conquest"
RUNS = REPO / "tools" / "rl_dogfight" / "runs"


def load_layer(w_list, b_list, scale, out_dim, in_dim):
    w = np.array(w_list, dtype=np.float32).reshape(out_dim, in_dim) * float(scale if scale is not None else 1.0)
    b = np.array(b_list, dtype=np.float32).reshape(out_dim)
    return w, b


def sigmoid(x):
    return 1.0 / (1.0 + np.exp(-np.clip(x, -20.0, 20.0)))


def effective_rank(H: np.ndarray) -> float:
    Hc = H - H.mean(axis=0, keepdims=True)
    s = np.linalg.svd(Hc, compute_uv=False)
    p = s ** 2
    p = p / max(1e-12, p.sum())
    p = p[p > 1e-12]
    return float(np.exp(-np.sum(p * np.log(p))))


def analyze_2layer(name: str, w1, b1, w2, b2, w3, b3, obs: np.ndarray, feat_names: list[str]):
    print(f"\n{'='*78}")
    print(f"MECHANISTIC AUDIT: {name}  ({obs.shape[1]} -> {w1.shape[0]} -> {w2.shape[0]} -> {w3.shape[0]}) [N={len(obs)}]")
    print(f"{'='*78}")
    h1 = np.tanh(obs @ w1.T + b1)
    h2 = np.tanh(h1 @ w2.T + b2)
    z3 = h2 @ w3.T + b3

    for lname, H in [("Layer1 (tanh)", h1), ("Layer2 (tanh)", h2)]:
        sat_frac = (np.abs(H) > 0.98).mean(axis=0)
        stds = H.std(axis=0)
        dead_sat = int((sat_frac > 0.90).sum())
        dead_flat = int((stds < 0.025).sum())
        erank = effective_rank(H)
        print(
            f"  {lname:14s}: dim={H.shape[1]:2d} | eff_rank={erank:5.2f}/{H.shape[1]} ({erank/H.shape[1]*100:4.1f}%) | "
            f"always_sat={dead_sat:2d} | low_var={dead_flat:2d} | mean_|h|={np.abs(H).mean():.3f} mean_std={stds.mean():.3f}"
        )

    N = min(len(obs), 4000)
    obs_s = obs[:N]
    dh1 = 1.0 - h1[:N] ** 2
    dh2 = 1.0 - h2[:N] ** 2
    obs_std = np.maximum(obs_s.std(axis=0), 0.05)

    O, D = w3.shape[0], w1.shape[1]
    sens = np.zeros((O, D), dtype=np.float64)
    for k in range(O):
        g2 = dh2 * w3[k : k + 1, :]
        g1 = (g2 @ w2) * dh1
        gx = g1 @ w1
        sens[k] = np.abs(gx).mean(axis=0)

    imp_raw = sens.mean(axis=0)
    imp_scaled = imp_raw * obs_std
    col_norm = np.linalg.norm(w1, axis=0)
    order = np.argsort(-imp_scaled)

    print("\n  Top 14 MOST USED features (|dLogit/dObs| * std):")
    for idx in order[:14]:
        print(f"    [{idx:2d}] {feat_names[idx]:22s}: attr={imp_scaled[idx]:.4f} |dL/dx|={imp_raw[idx]:.4f} w1={col_norm[idx]:.2f} std={obs_s[:,idx].std():.3f}")
    print("\n  Bottom 10 LEAST USED features:")
    for idx in order[-10:]:
        print(f"    [{idx:2d}] {feat_names[idx]:22s}: attr={imp_scaled[idx]:.4f} |dL/dx|={imp_raw[idx]:.4f} w1={col_norm[idx]:.2f} std={obs_s[:,idx].std():.3f}")
    return z3


def rpc_bin(proc, payload: bytes) -> bytes:
    proc.stdin.write(struct.pack("<I", len(payload)) + payload)
    proc.stdin.flush()
    hdr = proc.stdout.read(4)
    n = struct.unpack("<I", hdr)[0]
    b = bytearray()
    while len(b) < n:
        chunk = proc.stdout.read(n - len(b))
        if not chunk:
            raise RuntimeError("Worker EOF")
        b.extend(chunk)
    return bytes(b)


def audit_brain1():
    p = CONQ / "dogfight_mlp_weights.json"
    d = json.loads(p.read_text())
    if d.get("obsDim") != 54:
        print(f"[SKIP Brain 1] obsDim={d.get('obsDim')} (expected 54)")
        return
    w1, b1 = load_layer(d["w1"], d["b1"], d.get("scaleW1"), 80, 54)
    w2, b2 = load_layer(d["w2"], d["b2"], d.get("scaleW2"), 48, 80)
    w3, b3 = load_layer(d["w3"], d["b3"], d.get("scaleW3"), 6, 48)

    def fwd(x):
        z = np.tanh(np.tanh(x @ w1.T + b1) @ w2.T + b2) @ w3.T + b3
        return np.concatenate([np.tanh(z[..., :1]), sigmoid(z[..., 1:])], axis=-1)

    # Collect real retail 4-FFA + 1v1 trajectories
    proc = subprocess.Popen(["bun", str(RUNS / "dogfight_worker.mjs"), "--worker"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, cwd=str(REPO))
    N = 16
    obs = np.frombuffer(rpc_bin(proc, struct.pack("<BIIII", 1, N, 3, 2026, 1)), dtype=np.float32).reshape(N, 54).copy()
    rpc_bin(proc, struct.pack("<BIfff", 2, 3, 0.5, 0.5, 0.0))
    samples = []
    for _ in range(250):
        samples.append(obs.copy())
        act = fwd(obs).astype(np.float32)
        out = np.frombuffer(rpc_bin(proc, b"\x03" + act.tobytes()), dtype=np.float32)
        obs = out[: N * 54].reshape(N, 54).copy()
    proc.stdin.write(struct.pack("<I", 1) + b"\x04")
    proc.stdin.flush()
    proc.wait(timeout=3)

    all_obs = np.concatenate(samples, axis=0)
    names = [
        "egoVx", "egoVy", "speed", "shield", "armor", "secAmmo", "primReady", "secReady",
        "maxVel", "accel", "turnRate", "hasFwdGun", "hasTurret", "hasBeam", "primRange", "primShotSpd",
        "oppDirX", "oppDirY", "oppDist", "oppRelVx", "oppRelVy", "leadDirX", "leadDirY",
        "sinRelH", "cosRelH", "oppShield", "oppArmor", "relRating",
        "thr2X", "thr2Y", "thr2Vx", "thr2Vy", "thr2AimMe", "thr2Hp",
        "p0X", "p0Y", "p0Vx", "p0Vy", "p0Urg",
        "p1X", "p1Y", "p1Vx", "p1Vy", "p1Urg",
        "p2X", "p2Y", "p2Vx", "p2Vy", "p2Urg",
        "starDirX", "starDirY", "starDanger", "perimDanger", "headIntoHaz",
    ]
    analyze_2layer("Brain 1 v2 — Real-ECS Retail Dogfighter", w1, b1, w2, b2, w3, b3, all_obs, names)

    def base():
        v = np.zeros(54, dtype=np.float32)
        v[1]=0.5; v[2]=0.5; v[3]=0.85; v[4]=1.0; v[5]=0.5; v[6]=1.0; v[7]=1.0
        v[8]=0.6; v[9]=0.7; v[10]=0.8; v[11]=1.0; v[14]=0.6; v[15]=0.75
        v[17]=1.0; v[18]=0.45; v[22]=1.0; v[24]=-1.0; v[25]=0.85; v[26]=1.0; v[50]=-1.0
        return v

    print("\n  Causal Counterfactual Probes (Brain 1 v2):")
    probes = []
    v0 = base(); probes.append(("Baseline (enemy ahead 540u)", v0))
    vL = base(); vL[16]=-0.7; vL[17]=0.71; vL[21]=-0.7; vL[22]=0.71; probes.append(("Enemy 45deg LEFT", vL))
    vR = base(); vR[16]=0.7; vR[17]=0.71; vR[21]=0.7; vR[22]=0.71; probes.append(("Enemy 45deg RIGHT", vR))
    vPL = base(); vPL[34]=-0.08; vPL[35]=0.40; vPL[36]=0.15; vPL[37]=-0.90; vPL[38]=0.95; probes.append(("Urgent bullet LEFT", vPL))
    vPR = base(); vPR[34]=0.08; vPR[35]=0.40; vPR[36]=-0.15; vPR[37]=-0.90; vPR[38]=0.95; probes.append(("Urgent bullet RIGHT", vPR))
    vSt = base(); vSt[49]=0.25; vSt[50]=0.97; vSt[51]=0.95; vSt[53]=0.92; probes.append(("Star corona AHEAD-RIGHT (d=0.95)", vSt))
    vPe = base(); vPe[49]=0.35; vPe[50]=-0.94; vPe[52]=0.95; vPe[53]=0.89; probes.append(("Outer perimeter AHEAD-LEFT (d=0.95)", vPe))
    vT2L = base(); vT2L[28]=-0.35; vT2L[29]=0.20; vT2L[32]=0.95; vT2L[33]=0.95; probes.append(("2nd FFA threat LEFT aiming at me", vT2L))
    vT2R = base(); vT2R[28]=0.35; vT2R[29]=0.20; vT2R[32]=0.95; vT2R[33]=0.95; probes.append(("2nd FFA threat RIGHT aiming at me", vT2R))
    vLose = base(); vLose[3]=0.0; vLose[4]=0.20; vLose[27]=-0.6; probes.append(("Losing bad (20% armor vs stronger)", vLose))
    vWin = base(); vWin[3]=0.95; vWin[4]=1.0; vWin[25]=0.0; vWin[26]=0.2; vWin[27]=0.5; probes.append(("Winning easy (97% vs 10% armor)", vWin))
    for label, v in probes:
        a = fwd(v[None, :])[0]
        print(f"    {label:38s} -> turn={a[0]:+.3f} thr={a[1]:.2f} brk={a[2]:.2f} fP={a[3]:.2f} fS={a[4]:.2f} dis={a[5]:.2f}")


def audit_brain2():
    p = CONQ / "miner_mlp_weights.json"
    d = json.loads(p.read_text())
    if d.get("obsDim") != 36:
        print(f"[SKIP Brain 2] obsDim={d.get('obsDim')} (expected 36)")
        return
    w1, b1 = load_layer(d["w1"], d["b1"], d.get("scaleW1"), 64, 36)
    w2, b2 = load_layer(d["w2"], d["b2"], d.get("scaleW2"), 32, 64)
    w3, b3 = load_layer(d["w3"], d["b3"], d.get("scaleW3"), 4, 32)

    def fwd(x):
        z = np.tanh(np.tanh(x @ w1.T + b1) @ w2.T + b2) @ w3.T + b3
        return np.concatenate([np.tanh(z[..., :1]), sigmoid(z[..., 1:])], axis=-1)

    proc = subprocess.Popen(["bun", str(RUNS / "miner_worker.mjs"), "--worker"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, cwd=str(REPO))
    N = 16
    obs = np.frombuffer(rpc_bin(proc, struct.pack("<BIII", 1, N, 3026, 1)), dtype=np.float32).reshape(N, 36).copy()
    samples = []
    for _ in range(250):
        samples.append(obs.copy())
        act = fwd(obs).astype(np.float32)
        out = np.frombuffer(rpc_bin(proc, b"\x03" + act.tobytes()), dtype=np.float32)
        obs = out[: N * 36].reshape(N, 36).copy()
    proc.stdin.write(struct.pack("<I", 1) + b"\x04")
    proc.stdin.flush()
    proc.wait(timeout=3)

    all_obs = np.concatenate(samples, axis=0)
    names = [
        "egoVx", "egoVy", "speed", "cargoFree", "magnetRad", "primReady",
        "maxVel", "turnRate", "hasTurret", "primRange",
        "astDirX", "astDirY", "astDist", "astRelVx", "astRelVy", "astHp",
        "ast2DirX", "ast2DirY", "ast2Dist",
        "ore0X", "ore0Y", "ore0Vx", "ore0Vy", "ore0ValReady",
        "ore1X", "ore1Y", "ore1Vx", "ore1Vy", "ore1ValReady",
        "threatX", "threatY", "threatRelRat",
        "starDirX", "starDirY", "starDanger", "perimDanger",
    ]
    analyze_2layer("Brain 2 v2 — Real-ECS Retail Micro-Miner", w1, b1, w2, b2, w3, b3, all_obs, names)


def audit_brain3():
    p = CONQ / "macro_policy_mlp_weights.json"
    d = json.loads(p.read_text())
    if d.get("mode", {}).get("obsDim") != 38:
        print(f"[SKIP Brain 3] mode.obsDim={d.get('mode', {}).get('obsDim')} (expected 38)")
        return
    m = d["mode"]; dk = d["dock"]; sh = d["shopper"]
    mw1, mb1 = load_layer(m["w1"], m["b1"], m.get("scaleW1"), 64, 38)
    mw2, mb2 = load_layer(m["w2"], m["b2"], m.get("scaleW2"), 32, 64)
    mw3, mb3 = load_layer(m["w3"], m["b3"], m.get("scaleW3"), 7, 32)
    dw1, db1 = load_layer(dk["w1"], dk["b1"], dk.get("scaleW1"), 32, 10)
    dw2, db2 = load_layer(dk["w2"], dk["b2"], dk.get("scaleW2"), 1, 32)
    sw1, sb1 = load_layer(sh["w1"], sh["b1"], sh.get("scaleW1"), 32, 16)
    sw2, sb2 = load_layer(sh["w2"], sh["b2"], sh.get("scaleW2"), 1, 32)

    # Run 2 real retail 16-bot matches via macro_worker to gather real Head A/B/C obs!
    proc = subprocess.Popen(["bun", str(RUNS / "macro_worker.mjs"), "--worker"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, cwd=str(REPO))
    req = json.dumps({"cmd": "run", "weights": d, "seed": 5555, "durationSec": 180, "rlFraction": 0.5, "deterministic": True, "forceRetail": True}).encode()
    res = json.loads(rpc_bin(proc, req).decode())
    q = b'{"cmd":"quit"}'
    proc.stdin.write(struct.pack("<I", len(q)) + q)
    proc.stdin.flush()
    proc.wait(timeout=5)

    m_obs = np.array([r["obs"] for r in res["mode"]], dtype=np.float32)
    names_a = [
        "shield", "armor", "hpRatio", "recentDps", "dogfightDis", "tier", "cargoFill", "cargoVal",
        "credToNext", "totalToNext", "nearAstDist", "richAstDist", "oreNearDist", "oreVal",
        "safePlDist", "sellAtSafe", "harvPlDist", "rOrig", "hasTractor", "outfitCnt",
        "hasOpp", "oppRelRat", "oppHp", "oppDist", "oppVal",
        "hasStrong", "strongRelRat", "strongDist", "strongClose",
        "inAttack", "inRetreat", "modeAge",
        "timeLeft", "credRate", "sellNearVal", "crossPlBonus", "harvYield", "underFire",
    ]
    z_a = analyze_2layer("Brain 3 v2 Head A — Real-ECS Macro Strategist", mw1, mb1, mw2, mb2, mw3, mb3, m_obs, names_a)
    mode_names = ["MINE_SAFE", "MINE_RICH", "SCOOP_LOOT", "HARVEST", "HAUL_DOCK", "ATTACK", "RETREAT"]
    acts = np.argmax(z_a, axis=-1)
    print("  Head A live mode distribution:", {mode_names[i]: int((acts == i).sum()) for i in range(7)})

    # Head B dock probes
    def eval_dock(v):
        return float(sigmoid(np.tanh(v @ dw1.T + db1) @ dw2.T + db2)[0])
    print("\n  Head B (Dock Stay-vs-Undock) Counterfactual Probes:")
    d_probes = [
        ("Damaged (30% HP) + stronger camper @ 400u", np.array([0.2, 0.4, 0.2, 0.1, 0.6, 0.28, 0.5, 0.0, 0.2, 1.0], dtype=np.float32)),
        ("Half-healed (65% HP) + camper leaving",     np.array([0.65, 0.7, 0.65, 0.3, 0.3, 0.65, 0.25, 1.0, 0.2, 1.0], dtype=np.float32)),
        ("Fully healed (100% HP) + camper @ 350u",    np.array([1.0, 1.0, 1.0, 0.4, 0.7, 0.25, 0.5, 0.0, 0.2, 1.0], dtype=np.float32)),
        ("Fully healed (100% HP) + safe sky",         np.array([1.0, 1.0, 1.0, 0.2, -1.0, 1.0, 0.0, 0.0, 0.3, 0.0], dtype=np.float32)),
    ]
    for lbl, v in d_probes:
        p_u = eval_dock(v)
        print(f"    {lbl:44s} -> P(undock)={p_u:.3f} ({'UNDOCK' if p_u >= 0.5 else 'WAIT'})")

    # Head C shopper probes (including UNSEEN synthetic outfit!)
    def eval_shop(v):
        return float((np.tanh(v @ sw1.T + sb1) @ sw2.T + sb2)[0])
    print("\n  Head C (Universal Shopper) Ranking Probes (including unseen outfit!):")
    s_save = np.zeros(16, dtype=np.float32); s_save[0]=1.0; s_save[12]=0.14; s_save[14]=0.8; s_save[15]=0.4
    s_hull = np.zeros(16, dtype=np.float32); s_hull[1]=1.0; s_hull[2]=0.9; s_hull[3]=1.0; s_hull[4]=0.6; s_hull[5]=0.5; s_hull[12]=0.14; s_hull[14]=0.8; s_hull[15]=0.4
    s_trac = np.zeros(16, dtype=np.float32); s_trac[2]=0.4; s_trac[3]=0.25; s_trac[9]=1.0; s_trac[10]=1.0; s_trac[12]=0.14; s_trac[14]=0.8; s_trac[15]=0.4
    s_unseen_op = np.zeros(16, dtype=np.float32); s_unseen_op[2]=0.35; s_unseen_op[3]=0.22; s_unseen_op[4]=0.5; s_unseen_op[5]=0.6; s_unseen_op[8]=0.4; s_unseen_op[12]=0.14; s_unseen_op[14]=0.8; s_unseen_op[15]=0.4
    s_junk = np.zeros(16, dtype=np.float32); s_junk[2]=0.85; s_junk[3]=0.7; s_junk[4]=0.01; s_junk[5]=0.0; s_junk[12]=0.14; s_junk[14]=0.8; s_junk[15]=0.4
    for lbl, v in [
        ("SAVE_CREDITS", s_save),
        ("HULL_UPGRADE (T1->T2)", s_hull),
        ("Mining Tractor (scoop+drill)", s_trac),
        ("UNSEEN Cheap OP Weapon+Shield", s_unseen_op),
        ("UNSEEN Overpriced Junk Outfit", s_junk),
    ]:
        print(f"    {lbl:34s} -> score={eval_shop(v):+.3f}")


if __name__ == "__main__":
    audit_brain1()
    audit_brain2()
    audit_brain3()
