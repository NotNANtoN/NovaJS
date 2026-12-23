import fs from 'node:fs';
import {
    DOGFIGHT_ACT_DIM,
    DOGFIGHT_GRU_H,
    DogfightMlpWeightsJson,
    evalDogfightPolicy,
    loadDogfightWeights,
    V5_MAX_PROJS,
    V5_MAX_THREATS,
    V5_OBS_DIM,
    V5_PROJ_COUNT_OFF,
    V5_PROJ_DATA_OFF,
    V5_PROJ_DIM,
    V5_THR_COUNT_OFF,
    V5_THR_DATA_OFF,
    V5_THR_DIM,
} from '../../nova/src/nova_plugin/conquest/dogfight_mlp';
import { evalMacroModePolicy, MACRO_MODE_OBS_DIM } from '../../nova/src/nova_plugin/conquest/macro_policy_mlp';
import { evalMinerPolicy, MINER_ACT_DIM, MINER_OBS_DIM } from '../../nova/src/nova_plugin/conquest/miner_mlp';

const weightsPath = process.argv[2];
if (!weightsPath) {
    console.error('Usage: bench_v5_cpu.ts <weights.json>');
    process.exit(1);
}
const raw = JSON.parse(fs.readFileSync(weightsPath, 'utf8')) as DogfightMlpWeightsJson;
const w = loadDogfightWeights(raw);
if (!w) throw new Error('Failed to load weights');

const obsV5 = new Float32Array(V5_OBS_DIM);
for (let i = 0; i < 41; i++) obsV5[i] = Math.sin(i * 0.7) * 0.6;
obsV5[V5_PROJ_COUNT_OFF] = 6; // typical heavy firefight
for (let k = 0; k < 6; k++) {
    const off = V5_PROJ_DATA_OFF + k * V5_PROJ_DIM;
    obsV5[off] = 0.2 * (k - 2.5);
    obsV5[off + 1] = 0.3;
    obsV5[off + 2] = -0.05;
    obsV5[off + 3] = -0.8;
    obsV5[off + 4] = 0.1 * k;
    obsV5[off + 5] = 0.7;
    obsV5[off + 6] = k < 2 ? 1 : 0;
}
obsV5[V5_THR_COUNT_OFF] = 3; // typical 4-FFA skirmish
for (let k = 0; k < 3; k++) {
    const off = V5_THR_DATA_OFF + k * V5_THR_DIM;
    obsV5[off] = 0.3 * (k - 1);
    obsV5[off + 1] = 0.4;
    obsV5[off + 4] = 0.8;
    obsV5[off + 5] = 0.7;
}
const act = new Float32Array(DOGFIGHT_ACT_DIM);
const gru = new Float32Array(DOGFIGHT_GRU_H);
const obsMin = new Float32Array(MINER_OBS_DIM);
const actMin = new Float32Array(MINER_ACT_DIM);
const obsMac = new Float32Array(MACRO_MODE_OBS_DIM);

// Test worst-case too (12 projs, 6 threats)
const obsMax = new Float32Array(obsV5);
obsMax[V5_PROJ_COUNT_OFF] = V5_MAX_PROJS;
obsMax[V5_THR_COUNT_OFF] = V5_MAX_THREATS;

for (let i = 0; i < 400; i++) {
    evalDogfightPolicy(obsV5, act, w, gru);
    evalMinerPolicy(obsMin, actMin);
    evalMacroModePolicy(obsMac, 0x7f);
}

function measure(label: string, obs: Float32Array): void {
    const batches = 30;
    const ticksPerBatch = 40;
    const samples: number[] = [];
    for (let b = 0; b < batches; b++) {
        const t0 = performance.now();
        for (let tick = 0; tick < ticksPerBatch; tick++) {
            for (let s = 0; s < 14; s++) evalDogfightPolicy(obs, act, w, gru);
            for (let s = 0; s < 6; s++) evalMinerPolicy(obsMin, actMin);
            for (let s = 0; s < 2; s++) evalMacroModePolicy(obsMac, 0x7f);
        }
        samples.push((performance.now() - t0) / ticksPerBatch);
    }
    samples.sort((a, b) => a - b);
    const med = samples[Math.floor(samples.length / 2)]!;
    const p95 = samples[Math.floor(samples.length * 0.95)]!;
    console.log(`[CPU ${label}] arch=${w!.arch} median=${med.toFixed(4)} ms/tick  p95=${p95.toFixed(4)} ms/tick  (budget <0.5000 ms/tick)`);
}

measure('6p+3t typical', obsV5);
measure('12p+6t worst-case', obsMax);
