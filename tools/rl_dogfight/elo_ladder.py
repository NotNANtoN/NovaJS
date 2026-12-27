#!/usr/bin/env python3
"""
Objective Bradley-Terry Elo Rating Ladder for NovaJS `ffa_mega` RL Bots.

Computes exact Maximum-Likelihood Bradley-Terry Elo ratings (with 1,000-trial
bootstrap 95% confidence intervals) from symmetric 8v8 mirrored cage matches
(`h2h_8v8`), broken down Overall and per phase (Early / Midgame / Endgame).

Every +100 Elo has an exact, interpretable meaning:
    P(A beats B) = 1 / (1 + 10^((R_B - R_A) / 400))
    +50 Elo = 57.1%, +100 Elo = 64.0%, +200 Elo = 76.0%, +400 Elo = 90.9%.

Usage:
  # Print current Elo standings & pairwise win-rate matrix:
  tools/rl_dogfight/.venv/bin/python tools/rl_dogfight/elo_ladder.py --summary

  # Enter a new bot into the ladder (runs mirrored 8v8 cage matches vs top anchors):
  NOVA_REQUIRE_RETAIL=1 tools/rl_dogfight/.venv/bin/python tools/rl_dogfight/elo_ladder.py \
      --add-bot v13g_u048 /path/to/v13g_u048.json \
      --opponents v13f_u048,v13e_u072 --seeds-per-phase 8 --generation 6
"""
from __future__ import annotations

import argparse
import datetime
import json
import math
import sys
import time
from pathlib import Path
from typing import Any

import numpy as np

REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_DB = REPO_ROOT / "tools" / "rl_dogfight" / "elo_ladder.json"
PHASES = ("early", "midgame", "endgame")
ELO_SCALE = 400.0 / math.log(10.0)  # ~173.71779


def expected_win_prob(elo_a: float, elo_b: float) -> float:
    return 1.0 / (1.0 + 10.0 ** ((elo_b - elo_a) / 400.0))


def fit_bradley_terry_elo(
    bot_ids: list[str],
    pair_wins: dict[tuple[int, int], float],
    anchor_id: str,
    anchor_elo: float = 1500.0,
    prior_strength: float = 0.05,
    max_iter: int = 2000,
    tol: float = 1e-10,
) -> dict[str, float]:
    """
    Exact Bradley-Terry MLE via Hunter (2004) Minorization-Maximization (MM).
    Uses a tiny symmetric pseudo-count `prior_strength` to guarantee finite ratings
    even if a bot went undefeated in a single phase slice.
    """
    n = len(bot_ids)
    if n == 0:
        return {}
    wins = np.zeros(n, dtype=np.float64)
    games = np.zeros((n, n), dtype=np.float64)
    for (i, j), w_ij in pair_wins.items():
        if i == j or w_ij <= 0.0:
            continue
        wins[i] += w_ij
        games[i, j] += w_ij
        games[j, i] += w_ij

    # Tiny symmetric Dirichlet regularization only on played edges to avoid +/-inf on 100% sweeps
    played_mask = games > 0
    if prior_strength > 0.0:
        wins += prior_strength * played_mask.sum(axis=1)
        games += (2.0 * prior_strength) * played_mask

    p = np.ones(n, dtype=np.float64)
    for _ in range(max_iter):
        denom = (games / (p[:, None] + p[None, :] + 1e-30)).sum(axis=1)
        p_new = np.where(denom > 0, wins / np.maximum(denom, 1e-30), p)
        # Normalize geometric mean to 1 for numerical stability
        p_new = p_new / math.exp(float(np.mean(np.log(np.maximum(p_new, 1e-30)))))
        if float(np.max(np.abs(np.log(np.maximum(p_new, 1e-30)) - np.log(np.maximum(p, 1e-30))))) < tol:
            p = p_new
            break
        p = p_new

    raw_elo = ELO_SCALE * np.log(np.maximum(p, 1e-30))
    anchor_idx = bot_ids.index(anchor_id) if anchor_id in bot_ids else 0
    shift = anchor_elo - float(raw_elo[anchor_idx])
    return {bid: float(raw_elo[i] + shift) for i, bid in enumerate(bot_ids)}


def collect_pair_wins(
    db: dict[str, Any],
    metric: str = "team",
    phase_filter: str | None = None,
) -> tuple[list[str], dict[tuple[int, int], float], list[tuple[int, int, float, float]]]:
    """Return (bot_ids, pair_wins_dict, raw_edges[(i, j, w_ij, w_ji)])."""
    bot_ids = list(db["bots"].keys())
    idx_of = {b: i for i, b in enumerate(bot_ids)}
    pair_wins: dict[tuple[int, int], float] = {}
    edges: list[tuple[int, int, float, float]] = []
    ka, kb = ("tm_a", "tm_b") if metric == "team" else ("w1_a", "w1_b")
    for m in db["matches"]:
        ia, ib = idx_of[m["bot_a"]], idx_of[m["bot_b"]]
        wa = wb = 0.0
        for ph, d in m["phases"].items():
            if phase_filter is not None and ph != phase_filter:
                continue
            wa += float(d[ka])
            wb += float(d[kb])
        if wa + wb <= 0:
            continue
        pair_wins[(ia, ib)] = pair_wins.get((ia, ib), 0.0) + wa
        pair_wins[(ib, ia)] = pair_wins.get((ib, ia), 0.0) + wb
        edges.append((ia, ib, wa, wb))
    return bot_ids, pair_wins, edges


def compute_ladder_ratings(
    db: dict[str, Any],
    n_bootstrap: int = 1000,
    seed: int = 20261227,
) -> dict[str, Any]:
    anchor_bot = db.get("anchor_bot", next(iter(db["bots"])))
    anchor_elo = float(db.get("anchor_elo", 1500.0))

    bot_ids, pw_team, edges_team = collect_pair_wins(db, metric="team", phase_filter=None)
    _, pw_w1, _ = collect_pair_wins(db, metric="w1", phase_filter=None)

    elo_team = fit_bradley_terry_elo(bot_ids, pw_team, anchor_bot, anchor_elo)
    elo_w1 = fit_bradley_terry_elo(bot_ids, pw_w1, anchor_bot, anchor_elo)

    phase_elos: dict[str, dict[str, float]] = {}
    for ph in PHASES:
        _, pw_ph, _ = collect_pair_wins(db, metric="team", phase_filter=ph)
        phase_elos[ph] = fit_bradley_terry_elo(bot_ids, pw_ph, anchor_bot, anchor_elo)

    # Parametric binomial bootstrap for 95% confidence intervals on Overall Team Elo
    rng = np.random.default_rng(seed)
    boot_samples: dict[str, list[float]] = {b: [] for b in bot_ids}
    for _ in range(n_bootstrap):
        b_pw: dict[tuple[int, int], float] = {}
        for ia, ib, wa, wb in edges_team:
            n_tot = int(round(wa + wb))
            if n_tot <= 0:
                continue
            p_hat = min(0.999, max(0.001, wa / (wa + wb)))
            w_draw = float(rng.binomial(n_tot, p_hat))
            b_pw[(ia, ib)] = b_pw.get((ia, ib), 0.0) + w_draw
            b_pw[(ib, ia)] = b_pw.get((ib, ia), 0.0) + (n_tot - w_draw)
        b_elo = fit_bradley_terry_elo(bot_ids, b_pw, anchor_bot, anchor_elo)
        for b in bot_ids:
            boot_samples[b].append(b_elo[b])

    # Aggregate raw W-L totals per bot
    totals = {b: {"tm_w": 0.0, "tm_l": 0.0, "w1_w": 0, "w1_l": 0, "games": 0} for b in bot_ids}
    for m in db["matches"]:
        a, b = m["bot_a"], m["bot_b"]
        for d in m["phases"].values():
            totals[a]["tm_w"] += float(d["tm_a"])
            totals[a]["tm_l"] += float(d["tm_b"])
            totals[b]["tm_w"] += float(d["tm_b"])
            totals[b]["tm_l"] += float(d["tm_a"])
            totals[a]["w1_w"] += int(d["w1_a"])
            totals[a]["w1_l"] += int(d["w1_b"])
            totals[b]["w1_w"] += int(d["w1_b"])
            totals[b]["w1_l"] += int(d["w1_a"])
            totals[a]["games"] += int(d["n"])
            totals[b]["games"] += int(d["n"])

    rows = []
    for b in bot_ids:
        arr = np.array(boot_samples[b], dtype=np.float64)
        lo, hi = float(np.percentile(arr, 2.5)), float(np.percentile(arr, 97.5))
        meta = db["bots"][b]
        rows.append({
            "id": b,
            "label": meta.get("label", b),
            "generation": int(meta.get("generation", 0)),
            "date": meta.get("date", ""),
            "deployed_live": bool(meta.get("deployed_live", False)),
            "is_current_live": bool(meta.get("is_current_live", False)),
            "gauntlet": meta.get("gauntlet", ""),
            "highlight": meta.get("highlight", ""),
            "elo": round(elo_team[b], 1),
            "elo_lo": round(lo, 1),
            "elo_hi": round(hi, 1),
            "elo_w1": round(elo_w1[b], 1),
            "elo_early": round(phase_elos["early"][b], 1),
            "elo_midgame": round(phase_elos["midgame"][b], 1),
            "elo_endgame": round(phase_elos["endgame"][b], 1),
            "games": totals[b]["games"],
            "tm_w": totals[b]["tm_w"],
            "tm_l": totals[b]["tm_l"],
            "w1_w": totals[b]["w1_w"],
            "w1_l": totals[b]["w1_l"],
            "vs_anchor_pct": round(100.0 * expected_win_prob(elo_team[b], anchor_elo), 1),
        })
    rows.sort(key=lambda r: -r["elo"])

    # Observed + Elo-predicted pairwise matrix
    obs_pairs: dict[str, dict[str, dict[str, float]]] = {b: {} for b in bot_ids}
    for m in db["matches"]:
        a, b = m["bot_a"], m["bot_b"]
        wa = sum(float(d["tm_a"]) for d in m["phases"].values())
        wb = sum(float(d["tm_b"]) for d in m["phases"].values())
        w1a = sum(int(d["w1_a"]) for d in m["phases"].values())
        w1b = sum(int(d["w1_b"]) for d in m["phases"].values())
        n_m = sum(int(d["n"]) for d in m["phases"].values())
        for x, y, wx, wy, x1, y1 in ((a, b, wa, wb, w1a, w1b), (b, a, wb, wa, w1b, w1a)):
            prev = obs_pairs[x].get(y, {"tm_w": 0.0, "tm_l": 0.0, "w1_w": 0, "w1_l": 0, "n": 0})
            prev["tm_w"] += wx
            prev["tm_l"] += wy
            prev["w1_w"] += x1
            prev["w1_l"] += y1
            prev["n"] += n_m
            obs_pairs[x][y] = prev

    return {
        "anchor_bot": anchor_bot,
        "anchor_elo": anchor_elo,
        "total_h2h_matches": int(sum(sum(int(d["n"]) for d in m["phases"].values()) for m in db["matches"])),
        "rows": rows,
        "obs_pairs": obs_pairs,
    }


def resolve_weights_path(raw: str) -> Path:
    p = Path(raw)
    if p.is_absolute():
        return p
    return (REPO_ROOT / p).resolve()


def run_mirrored_h2h_entry(
    db: dict[str, Any],
    bot_id: str,
    weights_spec: str,
    opponent_ids: list[str],
    seeds_per_phase: int = 8,
    workers: int = 4,
    ruleset_tag: str = "ffa_mega_v13_3state_sentry",
) -> None:
    """Run mirrored slot-swapped 8v8 cage matches against selected ladder opponents and append to `db`.
    Supports `'heuristic'` as either contender or opponent (swapping candidate/opponent order automatically
    when `'heuristic'` is entered against a Unified RL anchor)."""
    sys.path.insert(0, str(REPO_ROOT / "tools" / "rl_dogfight"))
    from train_unified_ffa_local import UnifiedWorkerPool

    pool = UnifiedWorkerPool(workers)
    today = datetime.date.today().isoformat()
    try:
        for opp_id in opponent_ids:
            if opp_id not in db["bots"]:
                raise ValueError(f"Unknown opponent '{opp_id}'. Available: {list(db['bots'].keys())}")
            opp_raw = db["bots"][opp_id]["weights_path"]
            opp_spec = "heuristic" if opp_raw == "heuristic" else str(resolve_weights_path(opp_raw))
            if opp_spec != "heuristic" and not Path(opp_spec).exists():
                raise FileNotFoundError(f"Opponent weights JSON not found: {opp_spec}")
            if weights_spec == "heuristic" and opp_spec == "heuristic":
                raise ValueError("Cannot pair heuristic against heuristic")
            t0 = time.time()
            print(f"\n[Elo Cage Match] {bot_id} vs {opp_id} ({seeds_per_phase * 2} mirrored 8v8 per phase)...", flush=True)
            phases_rec: dict[str, dict[str, Any]] = {}
            for phase, base_seed, dur in [("early", 9950, 300), ("midgame", 19950, 180), ("endgame", 29950, 240)]:
                reqs = []
                swapped_heur = (weights_spec == "heuristic")
                w_uni = opp_spec if swapped_heur else weights_spec
                w_opp = "heuristic" if swapped_heur else opp_spec
                for i in range(seeds_per_phase):
                    if swapped_heur or w_opp == "heuristic":
                        # Worker expects Unified weights in weightsPath and 'heuristic' in leaguePoolPaths
                        reqs.append(dict(cmd="eval", weightsPath=w_uni, leaguePoolPaths=["heuristic"], seed=base_seed + i, durationSec=dur, oppMode="h2h_8v8", startPhase=phase, deterministic=True))
                        reqs.append(dict(cmd="eval", weightsPath=w_uni, leaguePoolPaths=["heuristic"], seed=base_seed + 100 + i, durationSec=dur, oppMode="h2h_8v8", startPhase=phase, deterministic=True))
                    else:
                        reqs.append(dict(cmd="eval", weightsPath=w_uni, leaguePoolPaths=[w_opp], seed=base_seed + i, durationSec=dur, oppMode="h2h_8v8", startPhase=phase, deterministic=True))
                        reqs.append(dict(cmd="eval", weightsPath=w_opp, leaguePoolPaths=[w_uni], seed=base_seed + i, durationSec=dur, oppMode="h2h_8v8", startPhase=phase, deterministic=True))
                res = pool.map_requests(reqs)
                a_rows, b_rows = [], []
                for idx, r in enumerate(res):
                    if swapped_heur:
                        a_rows.append(r["heurStats"] if r.get("heurStats") else r["steStats"])
                        b_rows.append(r["unifiedStats"])
                    elif w_opp == "heuristic":
                        a_rows.append(r["unifiedStats"])
                        b_rows.append(r["heurStats"] if r.get("heurStats") else r["steStats"])
                    elif idx % 2 == 0:
                        a_rows.append(r["unifiedStats"])
                        b_rows.append(r["steStats"])
                    else:
                        a_rows.append(r["steStats"])
                        b_rows.append(r["unifiedStats"])
                w1_a = int(sum(x["win"] for x in a_rows))
                w1_b = int(sum(x["win"] for x in b_rows))
                tm_a = sum(1.0 if a["avgScore"] > b["avgScore"] else (0.5 if a["avgScore"] == b["avgScore"] else 0.0) for a, b in zip(a_rows, b_rows))
                tm_b = float(len(a_rows)) - tm_a
                phases_rec[phase] = {"n": len(a_rows), "tm_a": tm_a, "tm_b": tm_b, "w1_a": w1_a, "w1_b": w1_b}
                print(f"  {phase:7s}({len(a_rows):2d}): team={tm_a:.1f}-{tm_b:.1f} | #1={w1_a:2d}-{w1_b:2d}", flush=True)
            db["matches"].append({
                "id": f"{bot_id}_vs_{opp_id}_{today.replace('-', '')}",
                "date": today,
                "bot_a": bot_id,
                "bot_b": opp_id,
                "ruleset": ruleset_tag,
                "mirrored": True,
                "phases": phases_rec,
            })
            print(f"  Completed in {time.time() - t0:.1f}s.", flush=True)
    finally:
        pool.close()


def print_summary(result: dict[str, Any]) -> None:
    print(f"\n=== NovaJS ffa_mega Bradley-Terry Elo Ladder ({result['total_h2h_matches']} symmetric 8v8 matches) ===")
    print(f"Anchor: {result['anchor_bot']} = {result['anchor_elo']:.0f} (+100 Elo = 64% H2H, +200 = 76%, +400 = 91%)\n")
    hdr = f"{'Rank':<4} {'Bot':<11} {'Live':<6} {'Elo (95% CI)':<21} {'#1 Elo':<7} {'Early':<6} {'Midg':<6} {'Endg':<6} {'vs 1500':<8} {'Gauntlet':<8}"
    print(hdr)
    print("-" * len(hdr))
    for i, r in enumerate(result["rows"], 1):
        live = "LIVE*" if r["is_current_live"] else ("prev" if r["deployed_live"] else "-")
        ci = f"{r['elo']:.0f} [{r['elo_lo']:.0f}-{r['elo_hi']:.0f}]"
        print(
            f"#{i:<3} {r['label']:<11} {live:<6} {ci:<21} {r['elo_w1']:<7.0f} "
            f"{r['elo_early']:<6.0f} {r['elo_midgame']:<6.0f} {r['elo_endgame']:<6.0f} "
            f"{r['vs_anchor_pct']:>5.1f}%   {r['gauntlet']:<8}"
        )


def main() -> None:
    ap = argparse.ArgumentParser(description="Bradley-Terry Elo rating ladder for NovaJS RL bots")
    ap.add_argument("--db", type=Path, default=DEFAULT_DB)
    ap.add_argument("--summary", action="store_true", help="Print Elo standings table")
    ap.add_argument("--json-out", type=Path, default=None, help="Write computed Elo summary JSON")
    ap.add_argument("--add-bot", nargs=2, metavar=("BOT_ID", "WEIGHTS_JSON"), help="Evaluate & add a new bot")
    ap.add_argument("--opponents", type=str, default="", help="Comma-separated anchor opponent IDs (default: top 2)")
    ap.add_argument("--seeds-per-phase", type=int, default=8)
    ap.add_argument("--workers", type=int, default=4)
    ap.add_argument("--generation", type=int, default=6)
    ap.add_argument("--label", type=str, default="")
    ap.add_argument("--gauntlet", type=str, default="")
    ap.add_argument("--highlight", type=str, default="")
    ap.add_argument("--mark-live", action="store_true")
    args = ap.parse_args()

    db = json.loads(args.db.read_text())

    if args.add_bot:
        bot_id, w_str = args.add_bot
        if w_str == "heuristic":
            w_spec = "heuristic"
            rel_w = "heuristic"
        else:
            w_path = resolve_weights_path(w_str)
            if not w_path.exists():
                raise FileNotFoundError(f"Weights JSON not found: {w_path}")
            w_spec = str(w_path)
            rel_w = str(w_path.relative_to(REPO_ROOT)) if w_path.is_relative_to(REPO_ROOT) else str(w_path)
        if args.mark_live:
            for meta in db["bots"].values():
                meta["is_current_live"] = False
        db["bots"][bot_id] = {
            "label": args.label or bot_id.replace("_", "-"),
            "generation": args.generation,
            "date": datetime.date.today().isoformat(),
            "deployed_live": bool(args.mark_live),
            "is_current_live": bool(args.mark_live),
            "gauntlet": args.gauntlet,
            "weights_path": rel_w,
            "highlight": args.highlight,
        }
        cur_res = compute_ladder_ratings(db, n_bootstrap=200)
        if args.opponents:
            opps = [x.strip() for x in args.opponents.split(",") if x.strip()]
        else:
            opps = [r["id"] for r in cur_res["rows"] if r["id"] != bot_id and r["deployed_live"]][:2]
        run_mirrored_h2h_entry(db, bot_id, w_spec, opps, seeds_per_phase=args.seeds_per_phase, workers=args.workers)
        args.db.write_text(json.dumps(db, indent=2) + "\n")
        print(f"\nUpdated {args.db} with {bot_id} vs {opps}!", flush=True)

    result = compute_ladder_ratings(db, n_bootstrap=1000)
    if args.json_out:
        args.json_out.write_text(json.dumps(result, indent=2) + "\n")
    if args.summary or not args.json_out:
        print_summary(result)


if __name__ == "__main__":
    main()
