/**
 * Real NovaJS TypeScript ECS Dogfight Evaluator:
 * Evaluates the exported `dogfight_mlp_weights.json` directly inside the real
 * NovaJS ECS (`RealEcsDogfightEnv`) against the real heuristic `FollowAI` +
 * `ShootAllWeaponsAI` across randomized 1v1 and 4-ship FFA bouts!
 */
import {
    DOGFIGHT_ACT_DIM,
    evalDogfightPolicy,
    hasTrainedDogfightWeights,
} from '../../nova/src/nova_plugin/conquest/dogfight_mlp';
import { RealEcsDogfightEnv } from './env_worker';

function runArenaEval(stage: number, bouts: number, seedBase: number) {
    let score = 0;
    let pureWins = 0;
    let draws = 0;
    let losses = 0;
    let totalDmgDealt = 0;
    let totalDmgTaken = 0;
    let totalTicks = 0;

    const actions = new Float32Array(DOGFIGHT_ACT_DIM);
    for (let b = 0; b < bouts; b++) {
        const env = new RealEcsDogfightEnv(seedBase + b * 997, stage);
        let obs = env.getObservation();
        for (let t = 0; t < 600; t++) {
            evalDogfightPolicy(obs, actions);
            const res = env.step(actions);
            obs = res.obs;
            totalDmgDealt += res.dmgDealt;
            totalDmgTaken += res.dmgTaken;
            totalTicks++;
            if (res.done) {
                score += res.won;
                if (res.won > 0.75) pureWins++;
                else if (res.won > 0.25) draws++;
                else losses++;
                break;
            }
        }
    }
    return {
        bouts,
        score,
        pureWins,
        draws,
        losses,
        winRate: score / bouts,
        avgDmgDealt: totalDmgDealt / bouts,
        avgDmgTaken: totalDmgTaken / bouts,
        avgSec: (totalTicks / bouts) * 0.05,
    };
}

if (!hasTrainedDogfightWeights()) {
    console.error('No trained dogfight weights loaded!');
    process.exit(1);
}

const r1 = runArenaEval(1, 100, 10_001);
console.log(
    `[Real NovaJS ECS 1v1 vs FollowAI] ${r1.pureWins}W/${r1.draws}D/${r1.losses}L (${(r1.winRate * 100).toFixed(1)}% score) | `
    + `avgDmgDealt=${r1.avgDmgDealt.toFixed(2)} avgDmgTaken=${r1.avgDmgTaken.toFixed(2)} avgLen=${r1.avgSec.toFixed(1)}s`,
);

const r3 = runArenaEval(3, 60, 20_001);
console.log(
    `[Real NovaJS ECS 4-Ship FFA vs FollowAI] ${r3.pureWins}W/${r3.draws}D/${r3.losses}L (${(r3.winRate * 100).toFixed(1)}% score) | `
    + `avgDmgDealt=${r3.avgDmgDealt.toFixed(2)} avgDmgTaken=${r3.avgDmgTaken.toFixed(2)} avgLen=${r3.avgSec.toFixed(1)}s`,
);
