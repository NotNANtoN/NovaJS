# NovaJS RL & Engine Research Diary

Concise, append-only bullet log of RL training experiments, Pure-BitNet ablations, and engine speedups.

## 2026-12-23
- **Live Stack Baseline (Macro v8 + Miner v7 + 1-bit STE Dogfighter):**
  - `Miner v7` (attention DeepSets + comet/swarm awareness, `16.2 KB`): unseen `128x500` `110.34 t/m`, `$478.9k/m`, solar hazard `1.95%` (−30% vs v5).
  - `Macro v8` (`13.9 KB`, dynamic market prices + station bonus): unseen `24x180s` full `ffa_mega` `6.97×` vs Heuristic, `1.19×` vs `v3RL`.
  - `W1A1-Bin-112 v2` (STE-trained 1-bit weights + 1-bit acts, `28.88 KB`, pure-JS `XNOR+Popcnt` `0.429 ms/tick` for 60 ships): unseen `n=384` `#33=72.9%`, `Kiter=81.8%`, `vsV4=57.4%`, `vsV3=57.4% (1.08×)`, `4FFA=27.8%`, `SC=0.621`.
- **Pure-BitNet v23.1 (ZERO STE, ZERO float 2D master weights) First Working Runs:**
  - Caught & worked around PyTorch `2.2.0` MPS `int16`/`int32` corruption bug (slammed counters to `32,767` by step 13).
  - **1-bit Binary Morris (`R=112`, `28.96 KB`, `XNOR+Popcnt`):** unseen `n=384` `#33=74.2%`, `vsSTE=48.9% (49.7% mirror FF)`, `vsV3=52.0% (1.06×)`, `SC=0.571`.
  - **1.58-bit Ternary Morris (`R=96`, `28.26 KB`, `46%` exact zeros, new pure-JS `SparseAddSub` kernel):** unseen `n=384` `vsV4=55.1%`, `4FFA=27.3%`, `bias=0.029`, `corona=+0.151`, `memΔ=0.134`, `SC=0.541`.
- **Python `3.14.3` + PyTorch `2.14.1` Upgrade (`tools/rl_dogfight/.venv`):**
  - `2.15.0`/`2.16.0` fail on macOS `14.8.9` Sonoma Metal 3.1; `2.14.1` is max compatible.
  - Native MPS `int16`/`int32` Morris bug is **fixed** in `2.14.1`; real Pure-BitNet PPO step sped up **2.6× on MPS** (`307 → 118 ms/iter`), while **1-thread CPU is fastest (`63 ms/iter`, 4.9× faster than old MPS)** for tiny 28 KB recurrent nets.
- **Single-Engine Speedup Round 1 & 2 (`bfdb0a36`, `262/262` tests, zero accuracy loss):**
  - Inverted-index `QueryCache` (O(1) root listeners), flat-array `SyncSubject`, pre-compiled query arg plans (no `.bind()` / `instanceof`), in-place collision AABBs, lazy broadphase entries.
  - Single-core ECS dogfight throughput jumped **1.8×** (`6,435 → 11,544 env-steps/s`); full 16-bot 48-asteroid retail `ffa_mega` server runs at **`1.11 ms/tick` (`45×` realtime)**; dogfight rollout split is now `SIM 39%` vs `NN 61%`.
- **6-Arm Pure-BitNet v23.1 RL Ablation (`ablate_pure_morris_rl.py`, `524k` real ECS frames/arm, `1.58-bit` `R=96`, zero STE):**
  - `D_linear_fsm` (16-bit **linear** `α=0` + PE-3 + 1-commit/rollout): **`SC=0.609`** (`#33=78.2%`, `v4=63.8%`, `STE=50.6%`, `v3=58.2%`, `cor=+0.25`, `mem=0.36`, `flip=0.35%`, `clip=1.0%`) in `2.5 min`!
  - `A_full_v23` (16-bit exp `α=-0.0002` + PE-3 + 1-commit): `SC=0.570` (`STE=52.1%`, `v3=61.9%`).
  - `C_8bit_fsm` (8-bit `M=127`): `SC=0.518` (`-0.052`, noisy RL needs 16-bit depth).
  - `F_soften_fsm35` (`0.35×` counter slash): `SC=0.517` (`flip=1.44%`, too noisy).
  - `E_mid_epoch` (4 commits/rollout): `SC=0.489` (`clip=7.9%` — 10× higher, breaks PPO trust region).
  - `B_no_pe3` (drop Polar Express): `SC=0.462` (`STE=33.6%`, `flip=0.10%` — single most essential component in RL!).
  - **Key Takeaway:** For non-stationary RL, **PE-3 + 16-bit depth + deferred 1-commit/rollout** are mandatory, and **linear 16-bit counters (`α=0`)** beat exponential damping (`+0.039 SC`) by keeping imitation-warm-started weights plastic under RL reward.
- **Single-Engine Speedup Round 3 (Zero-Closure Entity Hooks + Sweep-and-Prune Broadphase + `UniformSpatialGrid` + Native FFI Benchmark):**
  - Replaced 6 per-entity closure subscriptions with direct `Entity ↔ EntityMapWithEvents` fast hooks + lazy `EventMap.events` + inline `getStepResult` row cache + 1D Sweep-and-Prune `AabbBroadphase` (with swappable `AabbBroadphaseBackend` hook) + `UniformSpatialGrid`.
  - **Full 16-bot 48-asteroid retail `ffa_mega` Linode server sim:** dropped **`1.108 → 0.520 ms/tick`** (**2.13× faster** in Round 3 alone, **`96.1×` realtime**, ~1% of one core!).
  - **150×250 crowded FFA collision broadphase:** Brute-Force TS `59.2 µs` → **Sweep-and-Prune TS `5.4 µs` (`11.0×` faster!)** vs Native C FFI `5.7 µs` (`10.3×` — pure-TS FTL JIT ties/beats native FFI once the algorithm is $O(N \log N)$!).
  - **60-ship `W1A1 XNOR+Popcnt` matvec (Pure-JS SWAR vs Native ARM64 `popcnt` via `bun:ffi`):** `R=112`: `36.2 → 12.4 µs` (`2.9×`), **`R=256`: `218.6 → 40.9 µs` (`5.4×`)**, **`R=512`: `799.3 → 148.3 µs` (`5.4×`)** — native/WASM SIMD `popcnt` pays off heavily once we scale Pure-BitNet networks 2×–4× wider!

## 2026-12-24
- **Zero-Dependency Inline 318-Byte WASM SIMD128 (`i8x16.popcnt`) Kernel (`nova/src/nova_plugin/conquest/bitnet_simd_wasm.ts`):**
  - Compiles in `<0.2 ms` at startup across Browser + Bun + Linode with automatic Pure-JS SWAR fallback (`max|diff| < 1e-5` bit-exact).
  - Pure matvec speedup over JS SWAR (60 ships): `R=112` `68.2 → 12.4 µs` (`5.5×`), `R=192` `812.8 → 25.9 µs` (`31.4×`), **`R=256` `1724.2 → 34.4 µs` (`50.2×`)**, `R=512` `6807.5 → 103.7 µs` (`65.7×`).
  - Full `R=224 + 1b-GRU` dogfighter runs 60 ships in **`0.247 ms/tick`** at 20 Hz staggered (`33.85 KB` JSON) — faster than the narrower `R=112` model!
- **Wide & Longer Zero-STE Pure-BitNet Training (`224` PPO updates = `1.84M` real retail ECS frames, 16-bit Linear Morris `α=0` + PE-3 + 1-commit/rollout, 1-thread CPU PyTorch `2.14.1` `3.9×` faster than MPS):**
  - **NEW CHAMPION — Zero-STE `W1A1 R=224 + 1b-GRU` (`33.85 KB`, WASM SIMD128 `0.247 ms/tick`):** monotonic climb every eval (`0.537 → 0.644`), unseen `n=512` shootout (`4,096` real episodes): **`SC=0.655`** (vs live STE `0.621`), **`59.0%` overall / `65.2%` fair-fight vs live STE** (`+15.2%`, `6.8σ`), `vsV4=60.3% (FF=66.0%)`, `vsV3=55.2% (1.06×)`, `#33=71.5%`, **`4FFA=30.1%`**. Full 8×180s retail `ffa_mega` showdown: `avgTier=1.58` (max `T7`, `484` kills vs `441` for live STE, `3.5×` Heuristic tier). **Promoted to `dogfight_mlp_weights.json`!**
  - **Zero-STE `W1.58 Ternary R=128` (`36.84 KB`, `39%` zeros, JS `SparseAddSub` `0.624 ms/tick`):** unseen `n=512` `SC=0.600`, `#33=72.5%`, `vsV4=58.4% (FF=64.6%)`, `vsLiveSTE=45.5% (FF=44.8%)`, `vsV3=53.8%`, `4FFA=27.8%`, stronger `corona=+0.051` & `memΔ=0.407`, but trailed `W1A1 R=224` by `-0.055 SC` and `-20.4%` fair-fight vs live STE.
  - **Key Takeaway:** Scaling **Zero-STE 1-bit `W1A1`** width (`R=112 → 224` + 1-bit `GRU-ih`) with linear 16-bit Morris counters (`α=0`) + Polar Express `pe3` + WASM SIMD128 delivers our strongest AND fastest NovaJS dogfighter ever — beating STE decisively (`65.2%` fair-fight) with zero float 2D master weights and still climbing at `upd 224`!
- **Lossless Continuation Training + Width Scaling (`R=224` Continued `+448` upd vs Scaled `R=320` `448` upd, Zero STE, Slot 3 = `R=224 v1` self-play):**
  - Added lossless checkpointing (`best_*.pt` + `last_*.pt` with full `int16 fsm`, `int8 mom_q`, `v_row`, `AdamW` `opt`, `total_updates`, `--tag-suffix`) in `train_pure_morris_ppo_local.py` and added `R=224 v1` to self-play Slot 3 in `real_ecs_dogfight_v5_worker.ts`.
  - **NEW CHAMPION — Continued Zero-STE `W1A1 R=224 + 1b-GRU` (`+448` upd resumed from `224` → peak at `tot 608`, `27m 56s`, `34,685` B, `0.247 ms/tick`):** unseen `n=512` 3-way shootout (`15,360` total real episodes, tougher 4FFA with `R=224 v1` in Slot 3): **`SC=0.677`** (vs `Live R=224 v1` `0.632`), **`vsR224v1=56.8%` (`52.2%` FF)**, **`vsV4=66.7%` (`74.5%` FF)**, **`vsV3=72.6%` (`1.09×`)**, `vsSTE=56.3%` (`58.2%` FF), `#33=70.0%`, **`4FFA=28.4%`**. Full 8×180s retail `ffa_mega`: `avgTier=1.59` vs Heuristic `0.13` (`12.2×`), `avgWorth=103.5k` vs `5.8k` (`17.8×`), `100%` favorable attacks, `489` kills. **Promoted to `dogfight_mlp_weights.json`!**
  - **Scaled Zero-STE `W1A1 R=320 + 1b-GRU` (`448` upd from scratch → peak at `tot 320`, `31m 40s`, `51,483` B, `0.278 ms/tick` via WASM SIMD128):** warm-start loss `0.03744` (lower than `R=224`'s `0.04242`), unseen `n=512` **`SC=0.667`**, `vsR224v1=54.5%` (`49.2%` FF), `vsV4=65.1%` (`70.9%` FF), `vsV3=66.0%`, `vsSTE=58.0%` (`61.3%` FF), `#33=71.7%`, `4FFA=27.8%`, cleaner `bias=0.094` (vs `0.206` on `R=224 v2`). Resumable checkpoint saved at `best_morris16_lin_binary_w1a1_320_bgru_448.pt` / `last_*`.
  - **Key Takeaway:** Lossless continuation of `R=224` (`608` updates total) beats both `R=224 v1` (`+0.045 SC`, `56.8%` H2H) and `R=320` at `320` updates (`+0.010 SC`) while staying compact (`34,685` B, `0.247 ms/tick`); `R=320` trained from scratch reached `SC=0.667` in only `320` updates with half the aim bias and is ready to be continued too.
- **Cycle 1 (`2×` Doubling): Continued `R=320 + 1b-GRU` (`+896` upd resumed from `320` → peak `tot 1,104`, `46m 41s`, `51,491` B, `0.278 ms/tick`, Slot 3 = `R=224 v2`):**
  - **NEW CHAMPION (`unseen n=512`, `10,240` episodes):** **`SC=0.683`** (vs `Live R=224 v2` `0.667`, **`+0.016`**!), `#33=74.4%`, **`vsV4=65.4%` (`75.4%` FF)**, **`vsSTE=58.7%` (`58.8%` FF)**, `vsV3=69.0% (1.10×)`, **`vsLiveR224v2=52.4%` (`53.9%` FF)**, `4FFA=28.6%`. Full 8×180s retail `ffa_mega`: `523` kills (vs `489` for `R=224 v2`), `avgTier=1.44` vs Heuristic `0.22` (`6.5×`), `avgWorth=99.0k` vs `11.8k` (`8.4×`), `100%` favorable attacks. **Promoted to `dogfight_mlp_weights.json`!**
  - **Diagnosis:** Counters still unsaturated (`>30k`: `0.4%–2.8%`, med `|fsm|=3523–5024`), `bias=0.0945` (less than half of `R=224 v2`'s `0.2060`), `salvoΔ=0.0321` (`1.7×` stronger), `0/28` dead GRU units (`mean|h|=0.626`). **Watch items for Cycle 2:** `h1` sign-locked `21.9%` (`70/320`), `h2` sign-locked `18.1%` (`58/320`), `fc2` tiny scales `22/320`, `memΔ=0.0000`, `corona=-0.2879`. Still climbing cleanly (`0.632 → 0.667 → 0.683`), so proceeding to Cycle 2 (`2×` again = `+1,792` upd) before any architecture edits.
