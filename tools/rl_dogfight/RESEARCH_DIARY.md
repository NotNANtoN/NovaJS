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
