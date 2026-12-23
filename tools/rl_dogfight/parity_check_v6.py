#!/usr/bin/env python3
"""Bit-exact 3-step PyTorch <-> TypeScript parity check for Brain 1 v6 (`attn_gru_v6`)."""
import base64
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
)
from train_dogfight_v6_local import AttnGruDogfightV6

REPO_ROOT = Path(__file__).resolve().parents[2]


def main() -> None:
    torch.manual_seed(99)
    rng = np.random.default_rng(777)
    m = AttnGruDogfightV6()
    m.eval()
    with tempfile.TemporaryDirectory() as td:
        wp = Path(td) / "v6_parity.json"
        nb = m.export_json(wp, {"arch": "attn_gru_v6", "score": 0.55})
        print(f"Exported synthetic v6 JSON: {nb} bytes ({nb/1024:.2f} KB)")
        d = json.loads(wp.read_text())
        qm = AttnGruDogfightV6()
        dec = lambda s, sc, sh: torch.from_numpy(np.frombuffer(base64.b64decode(s), dtype=np.int8).astype(np.float32) * float(sc)).reshape(sh)
        with torch.no_grad():
            qm.p1.weight.copy_(dec(d["p1"], d["scaleP1"], qm.p1.weight.shape)); qm.p1.bias.copy_(torch.tensor(d["pb1"]))
            qm.p2.weight.copy_(dec(d["p2"], d["scaleP2"], qm.p2.weight.shape)); qm.p2.bias.copy_(torch.tensor(d["pb2"]))
            qm.pa.weight.copy_(torch.tensor([d["pa"]])); qm.pa.bias.copy_(torch.tensor([d["pab"]]))
            qm.t1.weight.copy_(dec(d["t1"], d["scaleT1"], qm.t1.weight.shape)); qm.t1.bias.copy_(torch.tensor(d["tb1"]))
            qm.t2.weight.copy_(dec(d["t2"], d["scaleT2"], qm.t2.weight.shape)); qm.t2.bias.copy_(torch.tensor(d["tb2"]))
            qm.ta.weight.copy_(torch.tensor([d["ta"]])); qm.ta.bias.copy_(torch.tensor([d["tab"]]))
            qm.fc1.weight.copy_(dec(d["w1"], d["scaleW1"], qm.fc1.weight.shape)); qm.fc1.bias.copy_(torch.tensor(d["b1"]))
            qm.fc2.weight.copy_(dec(d["w2"], d["scaleW2"], qm.fc2.weight.shape)); qm.fc2.bias.copy_(torch.tensor(d["b2"]))
            qm.fc3.weight.copy_(dec(d["w3"], d["scaleW3"], qm.fc3.weight.shape)); qm.fc3.bias.copy_(torch.tensor(d["b3"]))
            qm.fc4.weight.copy_(dec(d["w4"], d["scaleW4"], qm.fc4.weight.shape)); qm.fc4.bias.copy_(torch.tensor(d["b4"]))
            qm.fc_skip.weight.copy_(dec(d["wSkip"], d["scaleWskip"], qm.fc_skip.weight.shape))
            qm.gru.weight_ih.copy_(dec(d["wGi"], d["scaleWgi"], qm.gru.weight_ih.shape)); qm.gru.bias_ih.copy_(torch.tensor(d["bGi"]))
            qm.gru.weight_hh.copy_(dec(d["wGh"], d["scaleWgh"], qm.gru.weight_hh.shape)); qm.gru.bias_hh.copy_(torch.tensor(d["bGh"]))
            qm.fc_g.weight.copy_(dec(d["wG"], d["scaleWg"], qm.fc_g.weight.shape))
        qm.eval()
        o1 = np.zeros(OBS_DIM, np.float32); o1[:41] = rng.uniform(-0.8, 0.8, 41)
        o2 = np.zeros(OBS_DIM, np.float32); o2[:41] = rng.uniform(-0.8, 0.8, 41); o2[V5_PROJ_COUNT_OFF] = 9; o2[V5_PROJ_DATA_OFF:V5_PROJ_DATA_OFF+9*7] = rng.uniform(-0.9, 0.9, 9*7); o2[V5_THR_COUNT_OFF] = 5; o2[V5_THR_DATA_OFF:V5_THR_DATA_OFF+5*7] = rng.uniform(-0.9, 0.9, 5*7)
        o3 = np.zeros(OBS_DIM, np.float32); o3[:41] = rng.uniform(-0.8, 0.8, 41); o3[V5_PROJ_COUNT_OFF] = V5_MAX_PROJS; o3[V5_PROJ_DATA_OFF:V5_PROJ_DATA_OFF+V5_MAX_PROJS*7] = rng.uniform(-0.9, 0.9, V5_MAX_PROJS*7); o3[V5_THR_COUNT_OFF] = V5_MAX_THREATS; o3[V5_THR_DATA_OFF:V5_THR_DATA_OFF+V5_MAX_THREATS*7] = rng.uniform(-0.9, 0.9, V5_MAX_THREATS*7)
        with torch.no_grad():
            h = torch.zeros(1, GRU_H)
            a1, h = qm.act_deterministic_step(torch.from_numpy(o1[None]), h)
            a2, h = qm.act_deterministic_step(torch.from_numpy(o2[None]), h)
            a3, h3 = qm.act_deterministic_step(torch.from_numpy(o3[None]), h)
        te = Path(td) / "pe.ts"; tb = Path(td) / "pe.mjs"
        te.write_text(f"""
import fs from 'node:fs';
import {{ loadDogfightWeights, evalDogfightPolicy, DOGFIGHT_ACT_DIM, DOGFIGHT_GRU_H }} from {json.dumps(str(REPO_ROOT / 'nova/src/nova_plugin/conquest/dogfight_mlp.ts'))};
const w = loadDogfightWeights(JSON.parse(fs.readFileSync({json.dumps(str(wp))}, 'utf8')));
if (!w || w.arch !== 'attn_gru_v6') throw new Error('failed load v6');
const h = new Float32Array(DOGFIGHT_GRU_H);
const a1 = new Float32Array(DOGFIGHT_ACT_DIM), a2 = new Float32Array(DOGFIGHT_ACT_DIM), a3 = new Float32Array(DOGFIGHT_ACT_DIM);
evalDogfightPolicy(new Float32Array({json.dumps(o1.tolist())}), a1, w, h);
evalDogfightPolicy(new Float32Array({json.dumps(o2.tolist())}), a2, w, h);
evalDogfightPolicy(new Float32Array({json.dumps(o3.tolist())}), a3, w, h);
console.log(JSON.stringify({{ a1: Array.from(a1), a2: Array.from(a2), a3: Array.from(a3), h3: Array.from(h) }}));
""")
        bjs = f"import {{ build }} from 'esbuild'; await build({{ entryPoints: [{json.dumps(str(te))}], bundle: true, format: 'esm', platform: 'node', target: 'es2022', outfile: {json.dumps(str(tb))}, tsconfig: {json.dumps(str(REPO_ROOT / 'tsconfig.json'))}, logLevel: 'error' }});"
        subprocess.run(["node", "--input-type=module", "-e", bjs], cwd=str(REPO_ROOT), check=True)
        out = json.loads(subprocess.run(["bun", str(tb)], cwd=str(REPO_ROOT), capture_output=True, text=True, check=True).stdout.strip())
        e1 = float(np.max(np.abs(a1.numpy()[0] - np.array(out["a1"]))))
        e2 = float(np.max(np.abs(a2.numpy()[0] - np.array(out["a2"]))))
        e3 = float(np.max(np.abs(a3.numpy()[0] - np.array(out["a3"]))))
        eh = float(np.max(np.abs(h3.numpy()[0] - np.array(out["h3"]))))
        print(f"Parity max abs diff: a1={e1:.2e}  a2={e2:.2e}  a3={e3:.2e}  h3={eh:.2e}")
        assert max(e1, e2, e3, eh) < 1e-6, f"Mismatch {max(e1, e2, e3, eh)}"
        print("OK: v6 Attn-DeepSets+GRU PyTorch <-> TypeScript parity verified!")


if __name__ == "__main__":
    main()
