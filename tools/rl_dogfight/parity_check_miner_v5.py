#!/usr/bin/env python3
"""Bit-exact PyTorch <-> TypeScript parity check for Brain 2 `Miner v5` (`attn_deepsets_miner_v5`)."""

import base64
import json
import subprocess
import sys
import tempfile
from pathlib import Path
import numpy as np
import torch

sys.path.insert(0, str(Path(__file__).resolve().parent))
from train_miner_v5_local import AttnDeepSetsMinerV5, V5_OBS_DIM, AST_CNT_OFF, ORE_CNT_OFF

REPO_ROOT = Path(__file__).resolve().parents[2]
W_PATH = REPO_ROOT / "tools" / "rl_dogfight" / "runs" / "v5_miner_retail.json"


def main() -> None:
    d = json.loads(W_PATH.read_text())
    m = AttnDeepSetsMinerV5()
    def dec(b64, sc):
        return np.frombuffer(base64.b64decode(b64), dtype=np.int8).astype(np.float32) * sc
    with torch.no_grad():
        for lyr, wk, sk, bk in [
            (m.a1, "a1", "scaleA1", "ab1"), (m.a2, "a2", "scaleA2", "ab2"),
            (m.o1, "o1", "scaleO1", "ob1"), (m.o2, "o2", "scaleO2", "ob2"),
            (m.fc1, "w1", "scaleW1", "b1"), (m.fc2, "w2", "scaleW2", "b2"), (m.fc3, "w3", "scaleW3", "b3"),
        ]:
            lyr.weight.copy_(torch.from_numpy(dec(d[wk], d[sk]).reshape(lyr.weight.shape)))
            lyr.bias.copy_(torch.tensor(d[bk], dtype=torch.float32))
        m.aa.weight.copy_(torch.tensor(d["aa"], dtype=torch.float32).reshape(m.aa.weight.shape))
        m.aa.bias.fill_(float(d["aab"]))
        m.oa.weight.copy_(torch.tensor(d["oa"], dtype=torch.float32).reshape(m.oa.weight.shape))
        m.oa.bias.fill_(float(d["oab"]))
        m.fc_skip.weight.copy_(torch.from_numpy(dec(d["wSkip"], d["scaleWskip"]).reshape(m.fc_skip.weight.shape)))
    m.eval()

    rng = np.random.default_rng(55)
    obs = rng.normal(0, 0.35, size=(3, V5_OBS_DIM)).astype(np.float32)
    obs[0, AST_CNT_OFF] = 6; obs[0, ORE_CNT_OFF] = 5
    obs[1, AST_CNT_OFF] = 2; obs[1, ORE_CNT_OFF] = 0
    obs[2, AST_CNT_OFF] = 0; obs[2, ORE_CNT_OFF] = 6
    py_acts = m.act_deterministic(torch.from_numpy(obs)).numpy()

    with tempfile.TemporaryDirectory() as td:
        td_p = Path(td)
        drv = td_p / "drv.ts"
        mjs = td_p / "drv.mjs"
        drv.write_text(f"""
import fs from 'node:fs';
import {{ loadMinerWeights, evalMinerPolicy }} from '{REPO_ROOT}/nova/src/nova_plugin/conquest/miner_mlp';
const rt = loadMinerWeights(JSON.parse(fs.readFileSync('{W_PATH}', 'utf8')));
if (!rt) throw new Error('load failed');
const obsList = {json.dumps(obs.tolist())};
const acts = obsList.map(o => {{ const a = new Float32Array(4); evalMinerPolicy(new Float32Array(o), a, rt); return Array.from(a); }});
console.log(JSON.stringify(acts));
""")
        subprocess.check_call(["npx", "esbuild", str(drv), "--bundle", "--platform=node", "--format=esm", f"--outfile={mjs}"], cwd=str(REPO_ROOT), stdout=subprocess.DEVNULL)
        ts_acts = np.array(json.loads(subprocess.check_output(["bun", str(mjs)], cwd=str(REPO_ROOT), text=True)))
    diff = float(np.max(np.abs(py_acts - ts_acts)))
    print(f"Miner v5 JSON={W_PATH.stat().st_size} B ({W_PATH.stat().st_size/1024:.2f} KB) | max |diff|={diff:.2e}")
    assert diff < 1e-5, f"Parity failed: {diff}"
    print("MINER v5 PARITY CHECK PASSED!")


if __name__ == "__main__":
    main()
