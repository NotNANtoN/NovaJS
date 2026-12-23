import fs from 'node:fs';
import path from 'node:path';
import { MockGameData } from 'novadatainterface/MockGameData';
import { createHeadlessConquestSim } from '../../nova/src/nova_plugin/conquest_sim_harness';
import {
    DogfightMlpWeightsJson,
    loadDogfightWeights,
    setDogfightWeights,
} from '../../nova/src/nova_plugin/conquest/dogfight_mlp';
import {
    loadMacroPolicyWeights,
    MacroPolicyWeightsJson,
    setMacroPolicyWeights,
} from '../../nova/src/nova_plugin/conquest/macro_policy_mlp';
import {
    loadMinerWeights,
    MinerMlpWeightsJson,
    setMinerWeights,
} from '../../nova/src/nova_plugin/conquest/miner_mlp';
import {
    clearBotIdAiBackendOverrides,
    setBotIdAiBackendOverride,
    setFfaMegaRlMode,
} from '../../nova/src/nova_plugin/conquest/rl_bot_config';
import { upgradeCostForTier } from '../../nova/src/nova_plugin/conquest/runtime';
import { loadRetailGameDataSync } from './retail_game_data';

interface SideStats {
    bots: number;
    tierSum: number;
    maxTier: number;
    worthSum: number;
    creditsSum: number;
    outfitsSum: number;
    undocks: number;
    dwellSumMs: number;
    attacks: number;
    favorableAttacks: number;
    flees: number;
}

function emptyStats(): SideStats {
    return {
        bots: 0,
        tierSum: 0,
        maxTier: 0,
        worthSum: 0,
        creditsSum: 0,
        outfitsSum: 0,
        undocks: 0,
        dwellSumMs: 0,
        attacks: 0,
        favorableAttacks: 0,
        flees: 0,
    };
}

function hullCumulativeCost(tier: number): number {
    let total = 0;
    for (let t = 0; t < tier; t++) total += upgradeCostForTier(t);
    return total;
}

async function runHeadToHead(numMatches = 4, durationSec = 180, useRetail = false, allRl = false): Promise<void> {
    const rl = emptyStats();
    const heur = emptyStats();
    const retailLoaded = useRetail ? loadRetailGameDataSync() : undefined;

    setFfaMegaRlMode('always');

    for (let m = 0; m < numMatches; m++) {
        clearBotIdAiBackendOverrides();
        const rlSet = new Set<string>();
        const swap = m % 2 === 1;

        const sim = await createHeadlessConquestSim({
            ruleset: 'ffa_mega',
            initialAsteroidsPerSystem: 36,
            stepMs: 50,
            ...(retailLoaded?.isRetail ? { gameData: retailLoaded.gameData as MockGameData } : {}),
        });

        // Dynamically split the real roster 50/50 (or 100% RL when allRl=true)
        const initialRoster = sim.matchController.getRoster();
        for (let i = 0; i < initialRoster.length; i++) {
            const botId = initialRoster[i]!.botId;
            const isRl = allRl ? true : (swap ? (i % 2 === 1) : (i % 2 === 0));
            setBotIdAiBackendOverride(botId, isRl ? 'rl' : 'heuristic');
            if (isRl) rlSet.add(botId);
        }

        const sideFor = (botId: string): SideStats => (rlSet.has(botId) ? rl : heur);

        await sim.stepSeconds(durationSec);

        // Read final roster standings from the match controller
        const roster = sim.matchController.getRoster();
        for (const bot of roster) {
            const s = sideFor(bot.botId);
            s.bots++;
            s.tierSum += bot.tier;
            if (bot.tier > s.maxTier) s.maxTier = bot.tier;
            const outfitCount = Object.values(bot.ownedOutfits ?? {}).reduce((a, c) => a + c, 0);
            const outfitVal = outfitCount * 28_000;
            s.creditsSum += bot.gatheredCredits;
            s.outfitsSum += outfitCount;
            s.worthSum += bot.gatheredCredits + hullCumulativeCost(bot.tier) + outfitVal;
        }

        for (const rec of sim.telemetry.undockRecords) {
            const s = sideFor(rec.botId);
            s.undocks++;
            s.dwellSumMs += rec.dwellMs;
        }
        for (const rec of sim.telemetry.attackInitiations) {
            const s = sideFor(rec.botId);
            s.attacks++;
            if (rec.ratio >= 1.0) s.favorableAttacks++;
        }
        for (const rec of sim.telemetry.fleeInitiations) {
            sideFor(rec.botId).flees++;
        }

        console.log(
            `  [Match ${m + 1}/${numMatches}] asteroids=${sim.telemetry.asteroidsDestroyedByBots} `
            + `ore=${sim.telemetry.oreTonsScooped.toFixed(0)}t sales=${sim.telemetry.cargoSalesCount} `
            + `upgrades=${sim.telemetry.hullUpgradesCount} maxTier=T${sim.telemetry.maxTierReached} `
            + `kills=${sim.telemetry.shipKills} deaths=${sim.telemetry.botDeaths}`,
        );
    }

    clearBotIdAiBackendOverrides();
    setFfaMegaRlMode('auto');

    const fmt = (label: string, s: SideStats) => {
        const n = Math.max(1, s.bots);
        const avgTier = s.tierSum / n;
        const avgWorth = s.worthSum / n;
        const avgOutfits = s.outfitsSum / n;
        const avgDwell = s.undocks > 0 ? (s.dwellSumMs / s.undocks) / 1000 : 0;
        const favPct = s.attacks > 0 ? (s.favorableAttacks / s.attacks) * 100 : 0;
        console.log(
            `[${label}] avgTier=${avgTier.toFixed(2)} (max=T${s.maxTier}) | `
            + `avgWorth=${(avgWorth / 1000).toFixed(1)}k | `
            + `avgOutfits=${avgOutfits.toFixed(2)} | `
            + `undocks=${s.undocks} (avgDwell=${avgDwell.toFixed(2)}s) | `
            + `attacks=${s.attacks} (${favPct.toFixed(0)}% favorable) flees=${s.flees}`,
        );
    };

    const label = retailLoaded?.isRetail ? 'REAL RETAIL EV NOVA' : 'SYNTHETIC ARENA';
    const splitLabel = allRl ? '16 RL ALL-RL SELF-PLAY' : '8 RL vs 8 Heuristic';
    console.log(`\n=== FULL REAL NOVAJS ECS FFA_MEGA HEAD-TO-HEAD [${label}] (${numMatches} matches x ${durationSec}s, ${splitLabel}) ===`);
    fmt('RL AGENT ', rl);
    if (!allRl) fmt('HEURISTIC', heur);
}

const useRetailFlag = process.argv.includes('--retail');
const allRlFlag = process.argv.includes('--all-rl');
const useV2Baseline = process.argv.includes('--v2-baseline');
const dogfightPathIdx = process.argv.indexOf('--dogfight-weights');
const minerPathIdx = process.argv.indexOf('--miner-weights');
const matchesArgIdx = process.argv.indexOf('--matches');
const numMatchesArg = matchesArgIdx >= 0 ? Math.max(1, Number(process.argv[matchesArgIdx + 1]) || 4) : 4;
const durArgIdx = process.argv.indexOf('--duration');
const durationArg = durArgIdx >= 0 ? Math.max(30, Number(process.argv[durArgIdx + 1]) || 180) : 180;

if (useV2Baseline) {
    const ckptDir = path.join(process.cwd(), 'tools/rl_dogfight/checkpoints');
    const dw = loadDogfightWeights(JSON.parse(fs.readFileSync(path.join(ckptDir, 'v2_champion_dogfight.json'), 'utf8')) as DogfightMlpWeightsJson);
    const mw = loadMinerWeights(JSON.parse(fs.readFileSync(path.join(ckptDir, 'v2_champion_miner.json'), 'utf8')) as MinerMlpWeightsJson);
    const pw = loadMacroPolicyWeights(JSON.parse(fs.readFileSync(path.join(ckptDir, 'v2_champion_macro.json'), 'utf8')) as MacroPolicyWeightsJson);
    if (dw) setDogfightWeights(dw);
    if (mw) setMinerWeights(mw);
    if (pw) setMacroPolicyWeights(pw);
    console.log('[eval_full_ffa_mega_ecs] Loaded frozen v2 champion weights for apples-to-apples baseline!');
}
if (dogfightPathIdx >= 0 && process.argv[dogfightPathIdx + 1]) {
    const dp = path.resolve(process.argv[dogfightPathIdx + 1]!);
    const dw = loadDogfightWeights(JSON.parse(fs.readFileSync(dp, 'utf8')) as DogfightMlpWeightsJson);
    if (!dw) throw new Error(`Failed to load dogfight weights from ${dp}`);
    setDogfightWeights(dw);
    console.log(`[eval_full_ffa_mega_ecs] Loaded dogfight weights (${dw.arch}) from ${dp}`);
}
if (minerPathIdx >= 0 && process.argv[minerPathIdx + 1]) {
    const mp = path.resolve(process.argv[minerPathIdx + 1]!);
    const mw = loadMinerWeights(JSON.parse(fs.readFileSync(mp, 'utf8')) as MinerMlpWeightsJson);
    if (!mw) throw new Error(`Failed to load miner weights from ${mp}`);
    setMinerWeights(mw);
    console.log(`[eval_full_ffa_mega_ecs] Loaded miner weights (${mw.arch}) from ${mp}`);
}

await runHeadToHead(numMatchesArg, durationArg, useRetailFlag, allRlFlag);
