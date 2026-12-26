#!/usr/bin/env python3
"""
Controlled Short-Scale (12-Update) RL Algorithm Ablation Runner on Real Retail `ffa_mega`.

Benchmarks 5 apples-to-apples arms starting from the exact same `v12r/best_unified.pt`
checkpoint on identical 2x300s Early + 2x240s Endgame real-retail rollouts (~6-7 min/arm):

  - B0_ppo_baseline : Current vanilla Clip-PPO + scalar MSE critic (reference baseline)
  - A1_hlgauss_dtvb : 51-bin Symlog HL-Gauss + DTVB-SMDP (dual-horizon V_fast/V_slow +
                      exact truncation bootstrap + value bridge + intra-dock chaining +
                      pre-dock residualization + per-phase norm)
  - A2_aspo_cispo   : Action-group factorized Asymmetric SPO (eps_hi=0.28, Dual-Clip) +
                      CISPO Shopper + exact analytical KL
  - A3_bitnet_opt   : Flip-Then-Project PPO (discrete-first linear-KL commit + float
                      co-adaptation) + BL-SIGN (scale-covariant boundary kernel + active
                      encoder equilibrium) + Morris split-half SNR hygiene + unfused gru_ih pe3
  - A4_twin_r2d2    : TSMC-ACE Paired-Seed Twin-Match CRN + 100%-data critic +
                      Event-Stratified priority sampling + R2D2 GRU burn-in (T=24, K=8)
"""

import json
import os
import subprocess
import sys
import time
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
PY = str(REPO_ROOT / "tools/rl_dogfight/.venv/bin/python")
TRAINER = str(REPO_ROOT / "tools/rl_dogfight/train_unified_ffa_local.py")
BASE_PT = str(REPO_ROOT / "tools/rl_dogfight/runs/unified_ffa_v12r_dc_free_sovereign_real_retail/best_unified.pt")
OUT_ROOT = REPO_ROOT / "tools/rl_dogfight/runs/short_ablations_v12"

COMMON_ARGS = [
    "--res-h", "512", "--depth", "3", "--gru-h", "64", "--dock-h", "32", "--shop-h", "32",
    "--signed-enc", "--v12",
    "--resume-pt", BASE_PT,
    "--zero-mean-heads", "--reset-best", "--skip-phase0",
    "--workers", "4", "--matches-per-update", "4", "--unified-per-match", "6",
    "--rollout-sec", "300",
    "--midgame-workers", "0",
    "--endgame-workers", "2", "--endgame-sec", "240",
    "--tau-flight", "65.0", "--tau-shop", "240.0",
    "--max-fl-samples", "49152", "--minibatch-size", "1024", "--target-kl", "0.035",
    "--ppo-updates", "12", "--critic-warmup", "3", "--curriculum-updates", "0",
    "--ppo-lr", "1.4e-4", "--enc-lr-mult", "1.5", "--shop-lr", "4.5e-4", "--critic-lr", "1.2e-3",
    "--ppo-sr", "12.0",
    "--turn-std-start", "0.24", "--turn-std-end", "0.14",
    "--bern-temp-start", "0.85", "--bern-temp-end", "0.60",
    "--ent-start", "0.004", "--ent-end", "0.002",
    "--eval-every", "12", "--eval-matches", "8", "--eval-sec", "300",
    "--eval-midgame-matches", "4", "--eval-midgame-sec", "180",
    "--eval-endgame-matches", "4", "--eval-endgame-sec", "240",
    "--eval-opp-mode", "pure_rl_eval", "--rollout-opp-mode", "pure_rl_league",
    "--league-save-every", "12", "--league-max-pool", "16",
]

ARMS = [
    ("B0_ppo_baseline", []),
    ("A1_hlgauss_dtvb", ["--hl-gauss", "--dtvb-smdp"]),
    ("A2_aspo_cispo",   ["--aspo-cispo"]),
    ("A3_bitnet_opt",   ["--flip-then-project", "--bl-sign", "--morris-snr"]),
    ("A4_twin_r2d2",    ["--twin-crn", "--stratified-r2d2", "--burn-in", "8", "--ppo-seq-len", "24"]),
]


def main():
    OUT_ROOT.mkdir(parents=True, exist_ok=True)
    env = os.environ.copy()
    env["PYTHONUNBUFFERED"] = "1"
    env["NOVA_REQUIRE_RETAIL"] = "1"
    only = set(sys.argv[1:])

    summary_rows = []
    for name, extra in ARMS:
        if only and name not in only:
            continue
        arm_dir = OUT_ROOT / name
        log_path = arm_dir / "train.log"
        arm_dir.mkdir(parents=True, exist_ok=True)
        cmd = [PY, TRAINER, "--out-dir", str(arm_dir), *COMMON_ARGS, *extra]
        print(f"\n==================== STARTING {name} ({' '.join(extra) or 'baseline'}) ====================", flush=True)
        t0 = time.time()
        with open(log_path, "w") as lf:
            proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, env=env)
            assert proc.stdout is not None
            for line in proc.stdout:
                sys.stdout.write(f"[{name}] {line}")
                sys.stdout.flush()
                lf.write(line)
                lf.flush()
            rc = proc.wait()
        dt = time.time() - t0
        best_json = arm_dir / "unified_ffa_weights.json"
        row = {"arm": name, "rc": rc, "elapsed_sec": round(dt, 1)}
        if best_json.exists():
            meta = json.loads(best_json.read_text()).get("meta", {})
            for k in ("eval", "eval_mid", "eval_endg"):
                if k in meta and meta[k]:
                    u = meta[k]["unified"]
                    row[k] = {
                        "sc": round(u["avgScore"], 1),
                        "w_k": round(u["avgWorth"] / 1000.0, 1),
                        "kd": round(u["kd"], 2),
                        "wins": f"{u['wins']}/{meta[k]['nMatches']}",
                        "pD": meta[k].get("portDeaths", 0),
                        "wpnO": meta[k].get("wpnOutfitCount", 0),
                        "cap": meta[k].get("capitalCount", 0),
                    }
        summary_rows.append(row)
        (OUT_ROOT / "summary.json").write_text(json.dumps(summary_rows, indent=2))
        print(f"==================== FINISHED {name} in {dt:.1f}s (rc={rc}) ====================", flush=True)

    print("\n================ SHORT-SCALE ABLATION SCOREBOARD ================", flush=True)
    for r in summary_rows:
        e = r.get("eval", {})
        m = r.get("eval_mid", {})
        g = r.get("eval_endg", {})
        print(
            f"{r['arm']:18s} ({r['elapsed_sec']:5.1f}s) | "
            f"EARLY sc={e.get('sc')} w={e.get('w_k')}k KD={e.get('kd')} win={e.get('wins')} pD={e.get('pD')} wpnO={e.get('wpnO')} | "
            f"MIDG sc={m.get('sc')} KD={m.get('kd')} win={m.get('wins')} wpnO={m.get('wpnO')} cap={m.get('cap')} | "
            f"ENDG sc={g.get('sc')} w={g.get('w_k')}k KD={g.get('kd')} win={g.get('wins')} wpnO={g.get('wpnO')} cap={g.get('cap')}",
            flush=True,
        )


if __name__ == "__main__":
    main()
