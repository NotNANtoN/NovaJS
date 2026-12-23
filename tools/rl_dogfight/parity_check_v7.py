#!/usr/bin/env python3
"""Bit-exact 3-step recurrent PyTorch <-> TypeScript parity check for Brain 1 v7 (`dual_attn_gru28_v7`)."""

import json
import subprocess
import sys
import tempfile
from pathlib import Path
import numpy as np
import torch

sys.path.insert(0, str(Path(__file__).resolve().parent))
from train_dogfight_v7_local import DualAttnGru28DogfightV7, V7_GRU_H
from train_dogfight_v5_local import OBS_DIM, V5_PROJ_COUNT_OFF, V5_PROJ_DATA_OFF, V5_THR_COUNT_OFF, V5_THR_DATA_OFF

REPO_ROOT = Path(__file__).resolve().parents[2]


def main() -> None:
    torch.manual_seed(77)
    m = DualAttnGru28DogfightV7()
    m.eval()
    rng = np.random.default_rng(77)
    obs_seq = [rng.normal(0, 0.4, size=(1, OBS_DIM)).astype(np.float32) for _ in range(3)]
    for o in obs_seq:
        o[0, V5_PROJ_COUNT_OFF] = 7
        o[0, V5_THR_COUNT_OFF] = 3

    with tempfile.TemporaryDirectory() as td:
        wpath = Path(td) / "v7_test.json"
        nbytes = m.export_json(wpath, {"test": True})
        print(f"Exported test v7 JSON: {nbytes} bytes ({nbytes/1024:.2f} KB)")
        assert nbytes < 30_000, f"v7 JSON exceeded 30 KB: {nbytes}"

        # Reload exact quantized weights back into Python so we test pure forward-pass parity
        import base64
        d = json.loads(wpath.read_text())
        def dec(b64, sc):
            return np.frombuffer(base64.b64decode(b64), dtype=np.int8).astype(np.float32) * sc
        with torch.no_grad():
            for lyr, wk, sk, bk in [
                (m.p1, "p1", "scaleP1", "pb1"), (m.p2, "p2", "scaleP2", "pb2"),
                (m.t1, "t1", "scaleT1", "tb1"), (m.t2, "t2", "scaleT2", "tb2"),
                (m.fc1, "w1", "scaleW1", "b1"), (m.fc2, "w2", "scaleW2", "b2"), (m.fc3, "w3", "scaleW3", "b3"),
            ]:
                lyr.weight.copy_(torch.from_numpy(dec(d[wk], d[sk]).reshape(lyr.weight.shape)))
                lyr.bias.copy_(torch.tensor(d[bk], dtype=torch.float32))
            m.pa.weight.copy_(torch.tensor(d["pa"], dtype=torch.float32).reshape(m.pa.weight.shape))
            m.pa.bias.copy_(torch.tensor(d["pab"], dtype=torch.float32))
            m.ta.weight.copy_(torch.tensor(d["ta"], dtype=torch.float32).reshape(m.ta.weight.shape))
            m.ta.bias.fill_(float(d["tab"]))
            m.fc_skip.weight.copy_(torch.from_numpy(dec(d["wSkip"], d["scaleWskip"]).reshape(m.fc_skip.weight.shape)))
            m.fc_g.weight.copy_(torch.from_numpy(dec(d["wG"], d["scaleWg"]).reshape(m.fc_g.weight.shape)))
            m.gru.weight_ih.copy_(torch.from_numpy(dec(d["wGi"], d["scaleWgi"]).reshape(m.gru.weight_ih.shape)))
            m.gru.weight_hh.copy_(torch.from_numpy(dec(d["wGh"], d["scaleWgh"]).reshape(m.gru.weight_hh.shape)))
            m.gru.bias_ih.copy_(torch.tensor(d["bGi"], dtype=torch.float32))
            m.gru.bias_hh.copy_(torch.tensor(d["bGh"], dtype=torch.float32))

        h = torch.zeros(1, V7_GRU_H)
        py_acts = []
        for o in obs_seq:
            a, h = m.act_deterministic_step(torch.from_numpy(o), h)
            py_acts.append(a[0].numpy().tolist())
        py_h3 = h[0].numpy().tolist()

        ts_driver = Path(td) / "driver.ts"
        ts_mjs = Path(td) / "driver.mjs"
        ts_driver.write_text(f"""
import fs from 'node:fs';
import {{ loadDogfightWeights, evalDogfightPolicy }} from '{REPO_ROOT}/nova/src/nova_plugin/conquest/dogfight_mlp';
const raw = JSON.parse(fs.readFileSync('{wpath}', 'utf8'));
const rt = loadDogfightWeights(raw);
if (!rt) throw new Error('Failed to load v7 runtime!');
const obsSeq = {json.dumps([o[0].tolist() for o in obs_seq])};
const h = new Float32Array({V7_GRU_H});
const acts = [];
for (const o of obsSeq) {{
  const act = new Float32Array(6);
  evalDogfightPolicy(new Float32Array(o), act, rt, h);
  acts.push(Array.from(act));
}}
console.log(JSON.stringify({{ acts, h3: Array.from(h) }}));
""")
        subprocess.check_call(["npx", "esbuild", str(ts_driver), "--bundle", "--platform=node", "--format=esm", f"--outfile={ts_mjs}"], cwd=str(REPO_ROOT), stdout=subprocess.DEVNULL)
        out = json.loads(subprocess.check_output(["bun", str(ts_mjs)], cwd=str(REPO_ROOT), text=True))
        diffs = [float(np.max(np.abs(np.array(py_acts[i]) - np.array(out["acts"][i])))) for i in range(3)]
        hd = float(np.max(np.abs(np.array(py_h3) - np.array(out["h3"]))))
        print(f"Parity max |diff|: a1={diffs[0]:.2e}, a2={diffs[1]:.2e}, a3={diffs[2]:.2e}, h3={hd:.2e}")
        assert max(diffs) < 1e-5 and hd < 1e-5, f"Parity failed! {diffs} {hd}"
        print("v7 PARITY CHECK PASSED!")


if __name__ == "__main__":
    main()
