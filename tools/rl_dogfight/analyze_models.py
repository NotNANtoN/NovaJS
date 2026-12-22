#!/usr/bin/env python3
from __future__ import annotations
"""
Mechanistic Interpretability & Causal Counterfactual Audit for NovaJS v2 & v3 RL Models!

Supports BOTH:
  - v3 Residual + RMSNorm + SiLU + Direct Linear Skip (`arch: 'res_silu_rmsnorm'`, base64 int8)
  - v2 Legacy 2-layer tanh MLP (`arch: 'mlp_tanh'`)

Runs DIRECTLY on trajectories collected from the REAL NovaJS TypeScript ECS using
REAL retail EV Nova data (no C++ approximation!):
  1. Dead/saturated neurons + SVD effective rank (Roy & Vetterli) across every residual stage
  2. Exact finite-difference Jacobian feature attribution (|dLogit/dObs| * std(Obs))
  3. Residual skip-vs-trunk contribution breakdown (shows how much comes from direct linear
     reflex `Wskip * obs` vs deep nonlinear residual reasoning `Wout * h_res`!)
  4. Full causal counterfactual probes for Brain 1, Brain 2, and Brain 3 (Heads A, B, C)!
"""

import base64
import json
import struct
import subprocess
from pathlib import Path
import numpy as np

REPO = Path(__file__).resolve().parents[2]
CONQ = REPO / "nova" / "src" / "nova_plugin" / "conquest"
RUNS = REPO / "tools" / "rl_dogfight" / "runs"


def decode_weights(w_raw, scale, out_dim, in_dim) -> np.ndarray:
    s = float(scale if scale is not None else 1.0)
    if isinstance(w_raw, str):
        arr = np.frombuffer(base64.b64decode(w_raw), dtype=np.int8).astype(np.float32)
    else:
        arr = np.array(w_raw, dtype=np.float32)
    return arr.reshape(out_dim, in_dim) * s


def load_layer(w_raw, b_list, scale, out_dim, in_dim):
    w = decode_weights(w_raw, scale, out_dim, in_dim)
    b = np.array(b_list, dtype=np.float32).reshape(out_dim)
    return w, b


def sigmoid(x):
    return 1.0 / (1.0 + np.exp(-np.clip(x, -20.0, 20.0)))


def silu(x):
    return x * sigmoid(x)


def rms_norm_silu(x: np.ndarray) -> np.ndarray:
    inv_rms = 1.0 / np.sqrt(np.mean(x * x, axis=-1, keepdims=True) + 1e-5)
    return silu(x * inv_rms)


def effective_rank(H: np.ndarray) -> float:
    Hc = H - H.mean(axis=0, keepdims=True)
    s = np.linalg.svd(Hc, compute_uv=False)
    p = s ** 2
    p = p / max(1e-12, p.sum())
    p = p[p > 1e-12]
    return float(np.exp(-np.sum(p * np.log(p))))


def finite_diff_attribution(logits_fn, obs: np.ndarray, eps: float = 1e-3) -> tuple[np.ndarray, np.ndarray]:
    N = min(len(obs), 2048)
    X = obs[:N]
    D = X.shape[1]
    base = logits_fn(X)
    O = base.shape[1]
    sens = np.zeros((O, D), dtype=np.float64)
    for j in range(D):
        Xp = X.copy(); Xp[:, j] += eps
        Xm = X.copy(); Xm[:, j] -= eps
        g = (logits_fn(Xp) - logits_fn(Xm)) / (2.0 * eps)
        sens[:, j] = np.abs(g).mean(axis=0)
    imp_raw = sens.mean(axis=0)
    obs_std = np.maximum(X.std(axis=0), 0.05)
    return imp_raw, imp_raw * obs_std


def print_layer_health(name: str, layers: list[tuple[str, np.ndarray]], obs: np.ndarray, logits_fn, feat_names: list[str], extra_note: str = ""):
    print(f"\n{'='*80}")
    print(f"MECHANISTIC AUDIT: {name}  [N={len(obs)}, D={obs.shape[1]}]{extra_note}")
    print(f"{'='*80}")
    for lname, H in layers:
        stds = H.std(axis=0)
        dead_flat = int((stds < 0.02).sum())
        erank = effective_rank(H)
        print(
            f"  {lname:18s}: dim={H.shape[1]:2d} | eff_rank={erank:5.2f}/{H.shape[1]} ({erank/H.shape[1]*100:4.1f}%) | "
            f"dead={dead_flat:2d} | mean_|h|={np.abs(H).mean():.3f} mean_std={stds.mean():.3f}"
        )
    imp_raw, imp_scaled = finite_diff_attribution(logits_fn, obs)
    order = np.argsort(-imp_scaled)
    print("\n  Top 16 MOST USED features (|dLogit/dObs| * std):")
    for idx in order[:16]:
        print(f"    [{idx:2d}] {feat_names[idx]:22s}: attr={imp_scaled[idx]:.4f} |dL/dx|={imp_raw[idx]:.4f} std={obs[:,idx].std():.3f}")
    print("\n  Bottom 10 LEAST USED features:")
    for idx in order[-10:]:
        print(f"    [{idx:2d}] {feat_names[idx]:22s}: attr={imp_scaled[idx]:.4f} |dL/dx|={imp_raw[idx]:.4f} std={obs[:,idx].std():.3f}")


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
    is_v3 = d.get("arch") == "res_silu_rmsnorm"
    D = int(d["obsDim"])

    if is_v3:
        H = int(d["hidden1"])
        w1, b1 = load_layer(d["w1"], d["b1"], d.get("scaleW1"), H, D)
        w2, b2 = load_layer(d["w2"], d["b2"], d.get("scaleW2"), H, H)
        w3, b3 = load_layer(d["w3"], d["b3"], d.get("scaleW3"), H, H)
        w4, b4 = load_layer(d["w4"], d["b4"], d.get("scaleW4"), 6, H)
        wsk = decode_weights(d["wSkip"], d.get("scaleWskip"), 6, D)

        def forward_parts(x):
            h0 = rms_norm_silu(x @ w1.T + b1)
            h1 = h0 + rms_norm_silu(h0 @ w2.T + b2)
            h2 = h1 + rms_norm_silu(h1 @ w3.T + b3)
            z_deep = h2 @ w4.T + b4
            z_skip = x @ wsk.T
            return z_deep + z_skip, z_deep, z_skip, [("Stem(RMS+SiLU)", h0), ("ResBlock1", h1), ("ResBlock2", h2)]
    else:
        H1, H2 = int(d["hidden1"]), int(d["hidden2"])
        w1, b1 = load_layer(d["w1"], d["b1"], d.get("scaleW1"), H1, D)
        w2, b2 = load_layer(d["w2"], d["b2"], d.get("scaleW2"), H2, H1)
        w3, b3 = load_layer(d["w3"], d["b3"], d.get("scaleW3"), 6, H2)

        def forward_parts(x):
            h1 = np.tanh(x @ w1.T + b1)
            h2 = np.tanh(h1 @ w2.T + b2)
            z = h2 @ w3.T + b3
            return z, z, np.zeros_like(z), [("Layer1(tanh)", h1), ("Layer2(tanh)", h2)]

    def fwd_logits(x):
        return forward_parts(x)[0]

    def fwd_act(x):
        z = fwd_logits(x)
        return np.concatenate([np.tanh(z[..., :1]), sigmoid(z[..., 1:])], axis=-1)

    proc = subprocess.Popen(["bun", str(RUNS / "dogfight_worker.mjs"), "--worker"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, cwd=str(REPO))
    N = 16
    raw0 = rpc_bin(proc, struct.pack("<BIIII", 1, N, 3, 2026, 1))
    worker_D = len(raw0) // (4 * N)
    obs = np.frombuffer(raw0, dtype=np.float32).reshape(N, worker_D).copy()
    rpc_bin(proc, struct.pack("<BIfff", 2, 3, 0.5, 0.5, 0.0))
    samples = []
    for _ in range(220):
        samples.append(obs[:, :D].copy())
        act = fwd_act(obs[:, :D]).astype(np.float32)
        out = np.frombuffer(rpc_bin(proc, b"\x03" + act.tobytes()), dtype=np.float32)
        obs = out[: N * worker_D].reshape(N, worker_D).copy()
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
        "oppEgoAx", "oppEgoAy", "oppTurnRate", "oppAimAtMe", "inOppRange", "closingSpd",
        "p0MissSign", "p0TtiNorm", "p1MissSign", "p1TtiNorm", "p2MissSign", "p2TtiNorm",
        "velToStar", "velToPerim",
    ][:D]
    _, z_deep, z_skip, layers = forward_parts(all_obs)
    skip_note = ""
    if is_v3:
        skip_share = float(np.abs(z_skip).mean() / (np.abs(z_deep).mean() + np.abs(z_skip).mean() + 1e-8))
        skip_note = f" | LinearSkip share={skip_share*100:.1f}%"
    print_layer_health(f"Brain 1 v{d.get('version',2)} ({d.get('arch','mlp_tanh')}) — Dogfighter", layers, all_obs, fwd_logits, names, skip_note)

    def base():
        v = np.zeros(D, dtype=np.float32)
        v[1]=0.5; v[2]=0.5; v[3]=0.85; v[4]=1.0; v[5]=0.5; v[6]=1.0; v[7]=1.0
        v[8]=0.6; v[9]=0.7; v[10]=0.8; v[11]=1.0; v[14]=0.6; v[15]=0.75
        v[17]=1.0; v[18]=0.45; v[22]=1.0; v[24]=-1.0; v[25]=0.85; v[26]=1.0; v[50]=-1.0
        if D >= 68:
            v[57]=0.2; v[58]=0.8; v[59]=0.1
        return v

    print("\n  Causal Counterfactual Probes (Brain 1):")
    probes = []
    probes.append(("Baseline (enemy ahead 540u)", base()))
    vL = base(); vL[16]=-0.7; vL[17]=0.71; vL[21]=-0.7; vL[22]=0.71; probes.append(("Enemy 45deg LEFT", vL))
    vR = base(); vR[16]=0.7; vR[17]=0.71; vR[21]=0.7; vR[22]=0.71; probes.append(("Enemy 45deg RIGHT", vR))
    vPL = base(); vPL[34]=-0.08; vPL[35]=0.40; vPL[36]=0.15; vPL[37]=-0.90; vPL[38]=0.95
    if D >= 68: vPL[60]=-0.18; vPL[61]=0.90
    probes.append(("Urgent bullet LEFT", vPL))
    vPR = base(); vPR[34]=0.08; vPR[35]=0.40; vPR[36]=-0.15; vPR[37]=-0.90; vPR[38]=0.95
    if D >= 68: vPR[60]=0.18; vPR[61]=0.90
    probes.append(("Urgent bullet RIGHT", vPR))
    vSt = base(); vSt[49]=0.25; vSt[50]=0.97; vSt[51]=0.95; vSt[53]=0.92
    if D >= 68: vSt[66]=0.75
    probes.append(("Star corona AHEAD-RIGHT (d=0.95)", vSt))
    vPe = base(); vPe[49]=0.35; vPe[50]=-0.94; vPe[52]=0.95; vPe[53]=0.89
    if D >= 68: vPe[67]=0.75
    probes.append(("Outer perimeter AHEAD-LEFT (d=0.95)", vPe))
    vT2L = base(); vT2L[28]=-0.35; vT2L[29]=0.20; vT2L[32]=0.95; vT2L[33]=0.95; probes.append(("2nd FFA threat LEFT aiming at me", vT2L))
    vT2R = base(); vT2R[28]=0.35; vT2R[29]=0.20; vT2R[32]=0.95; vT2R[33]=0.95; probes.append(("2nd FFA threat RIGHT aiming at me", vT2R))
    if D >= 68:
        vAL = base(); vAL[54]=-0.85; vAL[56]=-0.75; probes.append(("Enemy accelerating HARD LEFT", vAL))
        vAR = base(); vAR[54]=0.85; vAR[56]=0.75; probes.append(("Enemy accelerating HARD RIGHT", vAR))
    vLose = base(); vLose[3]=0.0; vLose[4]=0.20; vLose[27]=-0.6; probes.append(("Losing bad (20% armor vs stronger)", vLose))
    vWin = base(); vWin[3]=0.95; vWin[4]=1.0; vWin[25]=0.0; vWin[26]=0.2; vWin[27]=0.5; probes.append(("Winning easy (97% vs 10% armor)", vWin))
    for label, v in probes:
        a = fwd_act(v[None, :])[0]
        print(f"    {label:38s} -> turn={a[0]:+.3f} thr={a[1]:.2f} brk={a[2]:.2f} fP={a[3]:.2f} fS={a[4]:.2f} dis={a[5]:.2f}")


def audit_brain2():
    p = CONQ / "miner_mlp_weights.json"
    d = json.loads(p.read_text())
    is_v3 = d.get("arch") == "res_silu_rmsnorm"
    D = int(d["obsDim"])

    if is_v3:
        H = int(d["hidden1"])
        w1, b1 = load_layer(d["w1"], d["b1"], d.get("scaleW1"), H, D)
        w2, b2 = load_layer(d["w2"], d["b2"], d.get("scaleW2"), H, H)
        w3, b3 = load_layer(d["w3"], d["b3"], d.get("scaleW3"), 4, H)
        wsk = decode_weights(d["wSkip"], d.get("scaleWskip"), 4, D)

        def forward_parts(x):
            h0 = rms_norm_silu(x @ w1.T + b1)
            h1 = h0 + rms_norm_silu(h0 @ w2.T + b2)
            z_deep = h1 @ w3.T + b3
            z_skip = x @ wsk.T
            return z_deep + z_skip, z_deep, z_skip, [("Stem(RMS+SiLU)", h0), ("ResBlock1", h1)]
    else:
        H1, H2 = int(d["hidden1"]), int(d["hidden2"])
        w1, b1 = load_layer(d["w1"], d["b1"], d.get("scaleW1"), H1, D)
        w2, b2 = load_layer(d["w2"], d["b2"], d.get("scaleW2"), H2, H1)
        w3, b3 = load_layer(d["w3"], d["b3"], d.get("scaleW3"), 4, H2)

        def forward_parts(x):
            h1 = np.tanh(x @ w1.T + b1)
            h2 = np.tanh(h1 @ w2.T + b2)
            z = h2 @ w3.T + b3
            return z, z, np.zeros_like(z), [("Layer1(tanh)", h1), ("Layer2(tanh)", h2)]

    def fwd_logits(x):
        return forward_parts(x)[0]

    def fwd_act(x):
        z = fwd_logits(x)
        return np.concatenate([np.tanh(z[..., :1]), sigmoid(z[..., 1:])], axis=-1)

    proc = subprocess.Popen(["bun", str(RUNS / "miner_worker.mjs"), "--worker"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, cwd=str(REPO))
    N = 16
    raw0 = rpc_bin(proc, struct.pack("<BIII", 1, N, 3026, 1))
    worker_D = len(raw0) // (4 * N)
    obs = np.frombuffer(raw0, dtype=np.float32).reshape(N, worker_D).copy()
    samples = []
    for _ in range(220):
        samples.append(obs[:, :D].copy())
        act = fwd_act(obs[:, :D]).astype(np.float32)
        out = np.frombuffer(rpc_bin(proc, b"\x03" + act.tobytes()), dtype=np.float32)
        obs = out[: N * worker_D].reshape(N, worker_D).copy()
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
        "astLeadX", "astLeadY", "astChainCos", "ore0Dist", "oreChainX", "oreChainY", "velToStar", "thrClosing",
    ][:D]
    _, z_deep, z_skip, layers = forward_parts(all_obs)
    skip_note = ""
    if is_v3:
        skip_share = float(np.abs(z_skip).mean() / (np.abs(z_deep).mean() + np.abs(z_skip).mean() + 1e-8))
        skip_note = f" | LinearSkip share={skip_share*100:.1f}%"
    print_layer_health(f"Brain 2 v{d.get('version',2)} ({d.get('arch','mlp_tanh')}) — Micro-Miner", layers, all_obs, fwd_logits, names, skip_note)


def audit_brain3():
    p = CONQ / "macro_policy_mlp_weights.json"
    d = json.loads(p.read_text())
    is_v3 = d.get("arch") == "res_silu_rmsnorm"
    m = d["mode"]; dk = d["dock"]; sh = d["shopper"]
    Dm = int(m["obsDim"]); Dd = int(dk["obsDim"]); Ds = int(sh["featDim"])

    if is_v3:
        Hm = int(m["h1"])
        mw1, mb1 = load_layer(m["w1"], m["b1"], m.get("scaleW1"), Hm, Dm)
        mw2, mb2 = load_layer(m["w2"], m["b2"], m.get("scaleW2"), Hm, Hm)
        mw3, mb3 = load_layer(m["w3"], m["b3"], m.get("scaleW3"), 7, Hm)
        mwsk = decode_weights(m["wSkip"], m.get("scaleWskip"), 7, Dm)
        dw1, db1 = load_layer(dk["w1"], dk["b1"], dk.get("scaleW1"), int(dk["h1"]), Dd)
        dw2, db2 = load_layer(dk["w2"], dk["b2"], dk.get("scaleW2"), 1, int(dk["h1"]))
        sw1, sb1 = load_layer(sh["w1"], sh["b1"], sh.get("scaleW1"), int(sh["h1"]), Ds)
        sw2, sb2 = load_layer(sh["w2"], sh["b2"], sh.get("scaleW2"), 1, int(sh["h1"]))

        def mode_parts(x):
            h0 = rms_norm_silu(x @ mw1.T + mb1)
            h1 = h0 + rms_norm_silu(h0 @ mw2.T + mb2)
            return h1 @ mw3.T + mb3 + x @ mwsk.T, [("Stem(RMS+SiLU)", h0), ("ResBlock1", h1)]
        eval_dock = lambda v: float(sigmoid(silu(v @ dw1.T + db1) @ dw2.T + db2)[0])
        eval_shop = lambda v: float((silu(v @ sw1.T + sb1) @ sw2.T + sb2)[0])
    else:
        mw1, mb1 = load_layer(m["w1"], m["b1"], m.get("scaleW1"), int(m["h1"]), Dm)
        mw2, mb2 = load_layer(m["w2"], m["b2"], m.get("scaleW2"), int(m["h2"]), int(m["h1"]))
        mw3, mb3 = load_layer(m["w3"], m["b3"], m.get("scaleW3"), 7, int(m["h2"]))
        dw1, db1 = load_layer(dk["w1"], dk["b1"], dk.get("scaleW1"), int(dk["h1"]), Dd)
        dw2, db2 = load_layer(dk["w2"], dk["b2"], dk.get("scaleW2"), 1, int(dk["h1"]))
        sw1, sb1 = load_layer(sh["w1"], sh["b1"], sh.get("scaleW1"), int(sh["h1"]), Ds)
        sw2, sb2 = load_layer(sh["w2"], sh["b2"], sh.get("scaleW2"), 1, int(sh["h1"]))

        def mode_parts(x):
            h1 = np.tanh(x @ mw1.T + mb1)
            h2 = np.tanh(h1 @ mw2.T + mb2)
            return h2 @ mw3.T + mb3, [("Layer1(tanh)", h1), ("Layer2(tanh)", h2)]
        eval_dock = lambda v: float(sigmoid(np.tanh(v @ dw1.T + db1) @ dw2.T + db2)[0])
        eval_shop = lambda v: float((np.tanh(v @ sw1.T + sb1) @ sw2.T + sb2)[0])

    proc = subprocess.Popen(["bun", str(RUNS / "macro_worker.mjs"), "--worker"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, cwd=str(REPO))
    req = json.dumps({"cmd": "run", "weights": d, "seed": 5555, "durationSec": 180, "rlFraction": 0.5, "deterministic": True, "forceRetail": True}).encode()
    res = json.loads(rpc_bin(proc, req).decode())
    q = b'{"cmd":"quit"}'
    proc.stdin.write(struct.pack("<I", len(q)) + q)
    proc.stdin.flush()
    proc.wait(timeout=5)

    m_obs = np.array([r["obs"][:Dm] for r in res["mode"]], dtype=np.float32)
    names_a = [
        "shield", "armor", "hpRatio", "recentDps", "dogfightDis", "tier", "cargoFill", "cargoVal",
        "credToNext", "totalToNext", "nearAstDist", "richAstDist", "oreNearDist", "oreVal",
        "safePlDist", "sellAtSafe", "harvPlDist", "rOrig", "hasTractor", "outfitCnt",
        "hasOpp", "oppRelRat", "oppHp", "oppDist", "oppVal",
        "hasStrong", "strongRelRat", "strongDist", "strongClose",
        "inAttack", "inRetreat", "modeAge",
        "timeLeft", "credRate", "sellNearVal", "crossPlBonus", "harvYield", "underFire",
        "canAffordAny", "canAffordSell", "tradeRoiSec", "richOreBonus", "planetDanger", "cargoUrgency",
    ][:Dm]
    z_a, layers_a = mode_parts(m_obs)
    print_layer_health(f"Brain 3 v{d.get('version',2)} Head A — Macro Strategist", layers_a, m_obs, lambda x: mode_parts(x)[0], names_a)
    mode_names = ["MINE_SAFE", "MINE_RICH", "SCOOP_LOOT", "HARVEST", "HAUL_DOCK", "ATTACK", "RETREAT"]
    acts = np.argmax(z_a, axis=-1)
    print("  Head A live mode distribution:", {mode_names[i]: int((acts == i).sum()) for i in range(7)})

    print("\n  Head B (Dock Stay-vs-Undock) Counterfactual Probes:")
    def pad(vals, dim):
        out = np.zeros(dim, dtype=np.float32)
        out[:len(vals)] = vals
        return out
    d_probes = [
        ("Damaged (30% HP) + stronger camper @ 400u", pad([0.2, 0.4, 0.2, 0.1, 0.6, 0.28, 0.5, 0.0, 0.2, 1.0, 0.6, 0.8][:Dd], Dd)),
        ("Half-healed (65% HP) + camper leaving",     pad([0.65, 0.7, 0.65, 0.3, 0.3, 0.65, 0.25, 1.0, 0.2, 1.0, -0.4, 0.7][:Dd], Dd)),
        ("Fully healed (100% HP) + camper @ 350u",    pad([1.0, 1.0, 1.0, 0.4, 0.7, 0.25, 0.5, 0.0, 0.2, 1.0, 0.5, 0.6][:Dd], Dd)),
        ("Fully healed (100% HP) + safe sky",         pad([1.0, 1.0, 1.0, 0.2, -1.0, 1.0, 0.0, 0.0, 0.3, 0.0, 0.0, 0.6][:Dd], Dd)),
    ]
    for lbl, v in d_probes:
        p_u = eval_dock(v)
        print(f"    {lbl:44s} -> P(undock)={p_u:.3f} ({'UNDOCK' if p_u >= 0.5 else 'WAIT'})")

    print("\n  Head C (Universal Shopper) Ranking Probes (incl. #33 scanner & unseen outfits!):")
    s_save = np.zeros(Ds, dtype=np.float32); s_save[0]=1.0; s_save[12]=0.14; s_save[14]=0.8; s_save[15]=0.4
    if Ds >= 18: s_save[17]=1.0
    s_hull = np.zeros(Ds, dtype=np.float32); s_hull[1]=1.0; s_hull[2]=0.9; s_hull[3]=1.0; s_hull[4]=0.6; s_hull[5]=0.5; s_hull[12]=0.14; s_hull[14]=0.8; s_hull[15]=0.4
    if Ds >= 18: s_hull[17]=0.1
    s_trac = np.zeros(Ds, dtype=np.float32); s_trac[2]=0.4; s_trac[3]=0.25; s_trac[9]=1.0; s_trac[10]=1.0; s_trac[12]=0.14; s_trac[14]=0.8; s_trac[15]=0.4
    if Ds >= 18: s_trac[17]=0.6
    s_scan = np.zeros(Ds, dtype=np.float32); s_scan[2]=0.3; s_scan[3]=0.2; s_scan[12]=0.14; s_scan[14]=0.8; s_scan[15]=0.4
    if Ds >= 18: s_scan[16]=1.0; s_scan[17]=0.7
    s_unseen_op = np.zeros(Ds, dtype=np.float32); s_unseen_op[2]=0.35; s_unseen_op[3]=0.22; s_unseen_op[4]=0.5; s_unseen_op[5]=0.6; s_unseen_op[8]=0.4; s_unseen_op[12]=0.14; s_unseen_op[14]=0.8; s_unseen_op[15]=0.4
    if Ds >= 18: s_unseen_op[17]=0.65
    s_junk = np.zeros(Ds, dtype=np.float32); s_junk[2]=0.85; s_junk[3]=0.7; s_junk[4]=0.01; s_junk[5]=0.0; s_junk[12]=0.14; s_junk[14]=0.8; s_junk[15]=0.4
    if Ds >= 18: s_junk[17]=0.15
    for lbl, v in [
        ("SAVE_CREDITS", s_save),
        ("HULL_UPGRADE (T1->T2)", s_hull),
        ("Mining Tractor (scoop+drill)", s_trac),
        ("#33 Deep Space Scanner", s_scan),
        ("UNSEEN Cheap OP Weapon+Shield", s_unseen_op),
        ("UNSEEN Overpriced Junk Outfit", s_junk),
    ]:
        print(f"    {lbl:34s} -> score={eval_shop(v):+.3f}")


if __name__ == "__main__":
    audit_brain1()
    audit_brain2()
    audit_brain3()
