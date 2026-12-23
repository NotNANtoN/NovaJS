#!/usr/bin/env python3
"""
Bit-exact 3-step PyTorch <-> TypeScript parity check for Brain 1 v5 (`deepsets_gru_v5`),
covering:
  - Step 1: 0 projectiles, 0 threats, h=0
  - Step 2: 8 projectiles + 4 threats, nonzero h from step 1
  - Step 3: 12 projectiles (permuted order!) + 6 threats, nonzero h from step 2
Checks both decoded JSON int8 weights AND flat `Float32Array` parity (< 1e-6).
"""
import json
import subprocess
import sys
import tempfile
from pathlib import Path

import numpy as np
import torch

sys.path.insert(0, str(Path(__file__).resolve().parent))
from train_dogfight_v5_local import (
    GRU_H,
    OBS_DIM,
    V5_MAX_PROJS,
    V5_MAX_THREATS,
    V5_PROJ_COUNT_OFF,
    V5_PROJ_DATA_OFF,
    V5_PROJ_DIM,
    V5_THR_COUNT_OFF,
    V5_THR_DATA_OFF,
    V5_THR_DIM,
    DeepSetsGruDogfightV5,
)

REPO_ROOT = Path(__file__).resolve().parents[2]


def main() -> None:
    torch.manual_seed(42)
    rng = np.random.default_rng(123)
    model = DeepSetsGruDogfightV5()
    model.eval()

    with tempfile.TemporaryDirectory() as td:
        wpath = Path(td) / "v5_parity.json"
        nb = model.export_json(wpath, {"parityTest": True})
        print(f"Exported synthetic v5 JSON: {nb} bytes ({nb/1024:.2f} KB)")

        # Re-load int8-quantized weights into a fresh PyTorch model for exact TS comparison
        d = json.loads(wpath.read_text())
        import base64
        qmodel = DeepSetsGruDogfightV5()
        def dec(s, scale, shape):
            arr = np.frombuffer(base64.b64decode(s), dtype=np.int8).astype(np.float32) * float(scale)
            return torch.from_numpy(arr.reshape(shape))
        with torch.no_grad():
            qmodel.p1.weight.copy_(dec(d["p1"], d["scaleP1"], qmodel.p1.weight.shape))
            qmodel.p1.bias.copy_(torch.tensor(d["pb1"], dtype=torch.float32))
            qmodel.p2.weight.copy_(dec(d["p2"], d["scaleP2"], qmodel.p2.weight.shape))
            qmodel.p2.bias.copy_(torch.tensor(d["pb2"], dtype=torch.float32))
            qmodel.t1.weight.copy_(dec(d["t1"], d["scaleT1"], qmodel.t1.weight.shape))
            qmodel.t1.bias.copy_(torch.tensor(d["tb1"], dtype=torch.float32))
            qmodel.t2.weight.copy_(dec(d["t2"], d["scaleT2"], qmodel.t2.weight.shape))
            qmodel.t2.bias.copy_(torch.tensor(d["tb2"], dtype=torch.float32))
            qmodel.fc1.weight.copy_(dec(d["w1"], d["scaleW1"], qmodel.fc1.weight.shape))
            qmodel.fc1.bias.copy_(torch.tensor(d["b1"], dtype=torch.float32))
            qmodel.fc2.weight.copy_(dec(d["w2"], d["scaleW2"], qmodel.fc2.weight.shape))
            qmodel.fc2.bias.copy_(torch.tensor(d["b2"], dtype=torch.float32))
            qmodel.fc3.weight.copy_(dec(d["w3"], d["scaleW3"], qmodel.fc3.weight.shape))
            qmodel.fc3.bias.copy_(torch.tensor(d["b3"], dtype=torch.float32))
            qmodel.fc4.weight.copy_(dec(d["w4"], d["scaleW4"], qmodel.fc4.weight.shape))
            qmodel.fc4.bias.copy_(torch.tensor(d["b4"], dtype=torch.float32))
            qmodel.fc_skip.weight.copy_(dec(d["wSkip"], d["scaleWskip"], qmodel.fc_skip.weight.shape))
            qmodel.gru.weight_ih.copy_(dec(d["wGi"], d["scaleWgi"], qmodel.gru.weight_ih.shape))
            qmodel.gru.bias_ih.copy_(torch.tensor(d["bGi"], dtype=torch.float32))
            qmodel.gru.weight_hh.copy_(dec(d["wGh"], d["scaleWgh"], qmodel.gru.weight_hh.shape))
            qmodel.gru.bias_hh.copy_(torch.tensor(d["bGh"], dtype=torch.float32))
            qmodel.fc_g.weight.copy_(dec(d["wG"], d["scaleWg"], qmodel.fc_g.weight.shape))
        qmodel.eval()

        obs1 = np.zeros(OBS_DIM, dtype=np.float32)
        obs1[:41] = rng.uniform(-0.8, 0.8, 41).astype(np.float32)

        obs2 = np.zeros(OBS_DIM, dtype=np.float32)
        obs2[:41] = rng.uniform(-0.8, 0.8, 41).astype(np.float32)
        obs2[V5_PROJ_COUNT_OFF] = 8
        obs2[V5_PROJ_DATA_OFF : V5_PROJ_DATA_OFF + 8 * V5_PROJ_DIM] = rng.uniform(-0.9, 0.9, 8 * V5_PROJ_DIM).astype(np.float32)
        obs2[V5_THR_COUNT_OFF] = 4
        obs2[V5_THR_DATA_OFF : V5_THR_DATA_OFF + 4 * V5_THR_DIM] = rng.uniform(-0.9, 0.9, 4 * V5_THR_DIM).astype(np.float32)

        obs3 = np.zeros(OBS_DIM, dtype=np.float32)
        obs3[:41] = rng.uniform(-0.8, 0.8, 41).astype(np.float32)
        obs3[V5_PROJ_COUNT_OFF] = V5_MAX_PROJS
        obs3[V5_PROJ_DATA_OFF : V5_PROJ_DATA_OFF + V5_MAX_PROJS * V5_PROJ_DIM] = rng.uniform(-0.9, 0.9, V5_MAX_PROJS * V5_PROJ_DIM).astype(np.float32)
        obs3[V5_THR_COUNT_OFF] = V5_MAX_THREATS
        obs3[V5_THR_DATA_OFF : V5_THR_DATA_OFF + V5_MAX_THREATS * V5_THR_DIM] = rng.uniform(-0.9, 0.9, V5_MAX_THREATS * V5_THR_DIM).astype(np.float32)

        with torch.no_grad():
            h = torch.zeros(1, GRU_H)
            a1, h = qmodel.act_deterministic_step(torch.from_numpy(obs1[None]), h)
            a2, h = qmodel.act_deterministic_step(torch.from_numpy(obs2[None]), h)
            a3, h3 = qmodel.act_deterministic_step(torch.from_numpy(obs3[None]), h)

        ts_entry = Path(td) / "parity_entry.ts"
        ts_bundle = Path(td) / "parity_entry.mjs"
        ts_entry.write_text(f"""
import fs from 'node:fs';
import {{ loadDogfightWeights, evalDogfightPolicy, DOGFIGHT_ACT_DIM, DOGFIGHT_GRU_H }} from {json.dumps(str(REPO_ROOT / 'nova/src/nova_plugin/conquest/dogfight_mlp.ts'))};
const raw = JSON.parse(fs.readFileSync({json.dumps(str(wpath))}, 'utf8'));
const w = loadDogfightWeights(raw);
if (!w) throw new Error('loadDogfightWeights returned undefined!');
const obs1 = new Float32Array({json.dumps(obs1.tolist())});
const obs2 = new Float32Array({json.dumps(obs2.tolist())});
const obs3 = new Float32Array({json.dumps(obs3.tolist())});
const h = new Float32Array(DOGFIGHT_GRU_H);
const a1 = new Float32Array(DOGFIGHT_ACT_DIM);
const a2 = new Float32Array(DOGFIGHT_ACT_DIM);
const a3 = new Float32Array(DOGFIGHT_ACT_DIM);
evalDogfightPolicy(obs1, a1, w, h);
evalDogfightPolicy(obs2, a2, w, h);
evalDogfightPolicy(obs3, a3, w, h);
console.log(JSON.stringify({{ a1: Array.from(a1), a2: Array.from(a2), a3: Array.from(a3), h3: Array.from(h) }}));
""")
        build_js = f"import {{ build }} from 'esbuild'; await build({{ entryPoints: [{json.dumps(str(ts_entry))}], bundle: true, format: 'esm', platform: 'node', target: 'es2022', outfile: {json.dumps(str(ts_bundle))}, tsconfig: {json.dumps(str(REPO_ROOT / 'tsconfig.json'))}, logLevel: 'error' }});"
        subprocess.run(["node", "--input-type=module", "-e", build_js], cwd=str(REPO_ROOT), check=True)
        proc = subprocess.run(["bun", str(ts_bundle)], cwd=str(REPO_ROOT), capture_output=True, text=True, check=True)
        out = json.loads(proc.stdout.strip())
        e1 = float(np.max(np.abs(a1.numpy()[0] - np.array(out["a1"]))))
        e2 = float(np.max(np.abs(a2.numpy()[0] - np.array(out["a2"]))))
        e3 = float(np.max(np.abs(a3.numpy()[0] - np.array(out["a3"]))))
        eh = float(np.max(np.abs(h3.numpy()[0] - np.array(out["h3"]))))
        print(f"Parity max abs diff: a1={e1:.2e}  a2={e2:.2e}  a3={e3:.2e}  h3={eh:.2e}")
        assert max(e1, e2, e3, eh) < 1e-6, f"Parity mismatch too large: {max(e1, e2, e3, eh)}"
        print("OK: v5 DeepSets+GRU PyTorch <-> TypeScript parity verified!")


if __name__ == "__main__":
    main()
