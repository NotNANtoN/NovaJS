/**
 * Real NovaJS ECS Full 16-Bot Retail `ffa_mega` Match Worker for Brain 3 v2!
 *
 * Runs ACTUAL 16-bot `ffa_mega` matches inside `createHeadlessConquestSim` using
 * REAL retail EV Nova data + LIVE Brain 1 v2 (Dogfighter) + LIVE Brain 2 v2 (Miner).
 *
 * Uses the zero-overhead `setMacroTrainingHook` to sample & record exact production
 * trajectories for ALL 3 Brain 3 heads simultaneously across every RL bot in the match:
 *   - Head A (Strategic Mode Selector): `38 -> 64 -> 32 -> 7`
 *   - Head B (Docked Stay-vs-Undock):   `10 -> 32 -> 1`
 *   - Head C (Universal Stat-Delta Shopper): `16 -> 32 -> 1`
 *
 * Protocol (JSON frames over stdin/stdout — 1 frame per full match rollout, negligible overhead):
 *   cmd "run": { weights, seed, durationSec, rlFraction, temp, deterministic, forceRetail }
 *     -> returns { modeTransitions, dockTransitions, shopTransitions, stats }
 */
import fs from 'node:fs';
import path from 'node:path';
import { MockGameData } from 'novadatainterface/MockGameData';
import {
    createHeadlessConquestSim,
    buildConquestSimGameData,
} from '../../nova/src/nova_plugin/conquest_sim_harness';
import { conquestCargoUnitPrice } from '../../nova/src/nova_plugin/conquest_cargo';
import {
    DogfightMlpWeightsJson,
    loadDogfightWeights,
    setDogfightWeights,
} from '../../nova/src/nova_plugin/conquest/dogfight_mlp';
import {
    loadMinerWeights,
    MinerMlpWeightsJson,
    setMinerWeights,
} from '../../nova/src/nova_plugin/conquest/miner_mlp';
import {
    DOCK_WAIT_H1,
    DOCK_WAIT_OBS_DIM,
    loadMacroPolicyWeights,
    MACRO_MODE_ACT_DIM,
    MACRO_MODE_H1,
    MACRO_MODE_H2,
    MACRO_MODE_OBS_DIM,
    MacroModeAction,
    MacroPolicyWeightsJson,
    setMacroPolicyWeights,
    setMacroTrainingHook,
    setMacroV3Weights,
    SHOPPER_FEAT_DIM,
    SHOPPER_H1,
} from '../../nova/src/nova_plugin/conquest/macro_policy_mlp';
import {
    clearBotIdAiBackendOverrides,
    setBotIdAiBackendOverride,
    setBotIdAiModelOverride,
    setFfaMegaRlMode,
} from '../../nova/src/nova_plugin/conquest/rl_bot_config';
import { upgradeCostForTier } from '../../nova/src/nova_plugin/conquest/runtime';
import { loadRetailGameDataSync } from './retail_game_data';

const REPO_ROOT = process.cwd();
const DOGFIGHT_WEIGHTS_PATH = path.join(REPO_ROOT, 'nova/src/nova_plugin/conquest/dogfight_mlp_weights.json');
const MINER_WEIGHTS_PATH = path.join(REPO_ROOT, 'nova/src/nova_plugin/conquest/miner_mlp_weights.json');

function mulberry32(seed: number): () => number {
    let s = seed >>> 0;
    return () => {
        s = (s + 0x6D2B79F5) >>> 0;
        let t = Math.imul(s ^ (s >>> 15), 1 | s);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function hullCumulativeCost(tier: number): number {
    let total = 0;
    for (let t = 0; t < tier; t++) total += upgradeCostForTier(t);
    return total;
}

function reloadMicroBrains(): void {
    try {
        if (fs.existsSync(DOGFIGHT_WEIGHTS_PATH)) {
            const raw = JSON.parse(fs.readFileSync(DOGFIGHT_WEIGHTS_PATH, 'utf8')) as DogfightMlpWeightsJson;
            const loaded = loadDogfightWeights(raw);
            if (loaded) setDogfightWeights(loaded);
        }
    } catch {
        // Keep current weights
    }
    try {
        if (fs.existsSync(MINER_WEIGHTS_PATH)) {
            const raw = JSON.parse(fs.readFileSync(MINER_WEIGHTS_PATH, 'utf8')) as MinerMlpWeightsJson;
            const loaded = loadMinerWeights(raw);
            if (loaded) setMinerWeights(loaded);
        }
    } catch {
        // Keep current weights
    }
}

interface ModeRec {
    obs: number[];
    mask: number;
    act: number;
    rew: number;
    done: number;
    timeMs: number;
}

interface DockRec {
    obs: number[];
    act: number; // 0 = stay, 1 = undock
    rew: number;
    timeMs: number;
}

interface ShopRec {
    cands: number[][]; // C x 16
    act: number;
    rew: number;
    timeMs: number;
}

interface BotTrack {
    lastWorth: number;
    lastTier: number;
    lastOutfits: number;
    lastDeaths: number;
    lastKills: number;
    lastDockEvalMs: number;
    lastDockAction: number;
    lastUndockMs: number;
    lastUndockRecIdx: number;
    modeRecs: ModeRec[];
    dockRecs: DockRec[];
    shopRecs: ShopRec[];
}

function sampleMaskedCategorical(
    logits: Float32Array,
    validMask: number,
    temp: number,
    deterministic: boolean,
    rng: () => number,
): number {
    if (deterministic) {
        let best = 0;
        let bestV = -Infinity;
        for (let i = 0; i < MACRO_MODE_ACT_DIM; i++) {
            if (((validMask >>> i) & 1) !== 0 && logits[i]! > bestV) {
                bestV = logits[i]!;
                best = i;
            }
        }
        return best;
    }
    const invT = 1 / Math.max(0.15, temp);
    let maxL = -Infinity;
    for (let i = 0; i < MACRO_MODE_ACT_DIM; i++) {
        if (((validMask >>> i) & 1) !== 0) {
            const v = logits[i]! * invT;
            if (v > maxL) maxL = v;
        }
    }
    const probs = new Float64Array(MACRO_MODE_ACT_DIM);
    let sum = 0;
    for (let i = 0; i < MACRO_MODE_ACT_DIM; i++) {
        if (((validMask >>> i) & 1) !== 0) {
            const p = Math.exp(Math.max(-30, logits[i]! * invT - maxL));
            probs[i] = p;
            sum += p;
        }
    }
    let u = rng() * sum;
    for (let i = 0; i < MACRO_MODE_ACT_DIM; i++) {
        if (probs[i]! > 0) {
            u -= probs[i]!;
            if (u <= 0) return i;
        }
    }
    for (let i = 0; i < MACRO_MODE_ACT_DIM; i++) {
        if (((validMask >>> i) & 1) !== 0) return i;
    }
    return 0;
}

function sampleSoftmax(scores: number[], temp: number, deterministic: boolean, rng: () => number): number {
    if (scores.length <= 1) return 0;
    if (deterministic) {
        let best = 0;
        for (let i = 1; i < scores.length; i++) {
            if (scores[i]! > scores[best]!) best = i;
        }
        return best;
    }
    const invT = 1 / Math.max(0.15, temp);
    let maxS = -Infinity;
    for (let i = 0; i < scores.length; i++) {
        const v = scores[i]! * invT;
        if (v > maxS) maxS = v;
    }
    let sum = 0;
    const probs: number[] = new Array(scores.length);
    for (let i = 0; i < scores.length; i++) {
        const p = Math.exp(Math.max(-30, scores[i]! * invT - maxS));
        probs[i] = p;
        sum += p;
    }
    let u = rng() * sum;
    for (let i = 0; i < scores.length; i++) {
        u -= probs[i]!;
        if (u <= 0) return i;
    }
    return scores.length - 1;
}

interface RunRequest {
    cmd: 'run' | 'reload_micro' | 'quit';
    weights?: MacroPolicyWeightsJson;
    oppWeights?: MacroPolicyWeightsJson;
    seed?: number;
    durationSec?: number;
    rlFraction?: number;
    opponentMode?: 'heuristic' | 'v3' | 'mixed';
    temp?: number;
    deterministic?: boolean;
    forceRetail?: boolean;
    dogfightWeightsPath?: string;
}

async function runOneMatch(
    req: RunRequest,
    retailGameData: MockGameData,
    hasRetail: boolean,
): Promise<Record<string, unknown>> {
    const seed = req.seed ?? 42;
    const durationSec = req.durationSec ?? 180;
    const rlFraction = req.rlFraction ?? 0.5;
    const opponentMode = req.opponentMode ?? 'heuristic';
    const temp = req.temp ?? 1.0;
    const deterministic = Boolean(req.deterministic);
    const rng = mulberry32(seed);

    if (req.weights) {
        const loaded = loadMacroPolicyWeights(req.weights);
        if (loaded) setMacroPolicyWeights(loaded);
    }
    if (req.oppWeights) {
        const loadedOpp = loadMacroPolicyWeights(req.oppWeights);
        if (loadedOpp) setMacroV3Weights(loadedOpp);
    }

    const useRetail = hasRetail && (req.forceRetail || rng() < 0.90);
    const gameData = useRetail ? retailGameData : buildConquestSimGameData();

    setFfaMegaRlMode('always');
    clearBotIdAiBackendOverrides();

    const sim = await createHeadlessConquestSim({
        ruleset: 'ffa_mega',
        initialAsteroidsPerSystem: 36,
        stepMs: 50,
        gameData,
    });

    const initialRoster = sim.matchController.getRoster();
    const rlSet = new Set<string>();
    const tracks = new Map<string, BotTrack>();
    const numRl = Math.max(1, Math.min(initialRoster.length, Math.round(initialRoster.length * rlFraction)));
    const swap = (seed & 1) === 1;

    for (let i = 0; i < initialRoster.length; i++) {
        const botId = initialRoster[i]!.botId;
        const idx = swap ? (initialRoster.length - 1 - i) : i;
        const isRl = idx < numRl;
        if (isRl) {
            setBotIdAiModelOverride(botId, 'v4');
            rlSet.add(botId);
            tracks.set(botId, {
                lastWorth: 0,
                lastTier: 0,
                lastOutfits: 0,
                lastDeaths: 0,
                lastKills: 0,
                lastDockEvalMs: -Infinity,
                lastDockAction: 0,
                lastUndockMs: -Infinity,
                lastUndockRecIdx: -1,
                modeRecs: [],
                dockRecs: [],
                shopRecs: [],
            });
        } else if (opponentMode === 'v3') {
            setBotIdAiModelOverride(botId, 'v3');
        } else if (opponentMode === 'mixed') {
            setBotIdAiModelOverride(botId, (idx % 2 === 0) ? 'v3' : 'heuristic');
        } else {
            setBotIdAiBackendOverride(botId, 'heuristic');
        }
    }

    const deathCounts = new Map<string, number>();
    const killCounts = new Map<string, number>();
    for (const [sysId, w] of sim.worlds) {
        w.addSystem(new System({
            name: `MacroWorkerDeathTracker_${sysId}`,
            events: [DeathEvent],
            args: [UUID, Optional(ShipComponent), Optional(ConquestBotComponent), Optional(LastAttackerComponent)] as const,
            step(_uid, ship, bot, lastAttacker) {
                if (!ship) return;
                if (bot) {
                    deathCounts.set(bot.botId, (deathCounts.get(bot.botId) ?? 0) + 1);
                }
                if (lastAttacker) {
                    const killerEnt = w.entities.get(lastAttacker);
                    const killerBot = killerEnt?.components.get(ConquestBotComponent);
                    if (killerBot) {
                        killCounts.set(killerBot.botId, (killCounts.get(killerBot.botId) ?? 0) + 1);
                    }
                }
            },
        }));
    }

    const computeBotWorth = (botId: string): { worth: number; tier: number; outfits: number; deaths: number; kills: number } => {
        const rb = sim.matchController.getRosterBot(botId);
        if (!rb) return { worth: 0, tier: 0, outfits: 0, deaths: 0, kills: 0 };
        const outfitCount = Object.values(rb.ownedOutfits ?? {}).reduce((a, c) => a + c, 0);
        // Find live entity cargo value if in space
        let cargoVal = 0;
        const live = sim.getLiveBots().find(b => b.entity.components.get(ConquestBotComponent)?.botId === botId);
        if (live) {
            const bs = live.entity.components.get(ConquestBotComponent);
            if (bs?.carriedCargo) {
                for (const c of bs.carriedCargo) {
                    cargoVal += c.tons * conquestCargoUnitPrice(c.commodity);
                }
            }
        }
        // Value unsold cargo at 0.15x so +85% of economic reward is realized ONLY upon
        // docking & selling (strongly incentivizing HAUL_DOCK & cross-planet sales!).
        const worth = rb.gatheredCredits + cargoVal * 0.15 + hullCumulativeCost(rb.tier) + outfitCount * 26_000;
        return {
            worth,
            tier: rb.tier,
            outfits: outfitCount,
            deaths: deathCounts.get(botId) ?? (rb.deaths ?? 0),
            kills: killCounts.get(botId) ?? (rb.kills ?? 0),
        };
    };

    const modeActionCounts = new Array<number>(MACRO_MODE_ACT_DIM).fill(0);
    let shopBuys = { save: 0, hull: 0, outfit: 0 };

    setMacroTrainingHook({
        onModeDecision(botId, obs, validMask, logits) {
            const act = sampleMaskedCategorical(logits, validMask, temp, deterministic, rng);
            if (botId && rlSet.has(botId)) {
                modeActionCounts[act]!++;
                const tr = tracks.get(botId)!;
                const snap = computeBotWorth(botId);
                // Credit previous mode decision with exact economic + tier + survival delta!
                if (tr.modeRecs.length > 0) {
                    const prev = tr.modeRecs[tr.modeRecs.length - 1]!;
                    const dWorth = (snap.worth - tr.lastWorth) / 18_000;
                    const dTier = Math.max(0, snap.tier - tr.lastTier);
                    const dOutfits = Math.max(0, snap.outfits - tr.lastOutfits);
                    const dDeaths = Math.max(0, snap.deaths - tr.lastDeaths);
                    const dKills = Math.max(0, snap.kills - tr.lastKills);
                    // Bridge the 5-10s flight delay when choosing HAUL_DOCK with ready cargo/upgrade,
                    // and gently discourage mining in place with a completely full hold or unspent upgrade!
                    let haulProgress = 0;
                    const readyToCashIn = prev.obs[6]! >= 0.72 || prev.obs[8]! >= 0.98 || prev.obs[9]! >= 0.98 || (prev.obs[38]! > 0.5 && prev.obs[14]! < 0.45);
                    if (prev.act === MacroModeAction.HAUL_DOCK) {
                        const prevSafeDist = prev.obs[14]!;
                        const curSafeDist = obs[14]!;
                        if (readyToCashIn && curSafeDist < prevSafeDist) {
                            haulProgress = Math.min(0.08, (prevSafeDist - curSafeDist) * 0.55);
                        }
                    } else if (
                        (prev.act === MacroModeAction.MINE_SAFE || prev.act === MacroModeAction.MINE_RICH)
                        && prev.obs[6]! >= 0.92
                    ) {
                        haulProgress = -0.04; // full cargo hold -> go sell!
                    }
                    prev.rew += dWorth + dTier * 1.5 + dOutfits * 0.28 + dKills * 0.65 - dDeaths * 2.5 + haulProgress;
                    if (dDeaths > 0) {
                        prev.done = 1;
                        // If died within 14s of undocking, penalize that Head B undock decision!
                        if (tr.lastUndockRecIdx >= 0 && (sim.nowMs - tr.lastUndockMs) <= 14_000) {
                            tr.dockRecs[tr.lastUndockRecIdx]!.rew -= 2.5;
                            tr.lastUndockRecIdx = -1;
                        }
                    }
                }
                tr.lastWorth = snap.worth;
                tr.lastTier = snap.tier;
                tr.lastOutfits = snap.outfits;
                tr.lastDeaths = snap.deaths;
                tr.lastKills = snap.kills;

                tr.modeRecs.push({
                    obs: Array.from(obs),
                    mask: validMask,
                    act,
                    rew: 0,
                    done: 0,
                    timeMs: sim.nowMs,
                });
            }
            return act as MacroModeAction;
        },

        onDockDecision(botId, dockObs, logit) {
            const prob = 1 / (1 + Math.exp(-Math.max(-15, Math.min(15, logit / Math.max(0.25, temp)))));
            if (!botId || !rlSet.has(botId)) {
                return deterministic ? (logit >= 0 ? 1 : 0) : (rng() < prob ? 1 : 0);
            }
            const tr = tracks.get(botId)!;
            // Sample Head B at crisp 2 Hz (every 500ms) to avoid 20 Hz sticky-tick spam
            if (sim.nowMs - tr.lastDockEvalMs < 500) {
                return tr.lastDockAction;
            }
            tr.lastDockEvalMs = sim.nowMs;
            const act = deterministic ? (logit >= 0 ? 1 : 0) : (rng() < prob ? 1 : 0);
            tr.lastDockAction = act;

            // Balanced Head B reward:
            // - Staying docked while wounded (<0.80) or under a stronger camper (<850u) is rewarded (+0.12)
            // - Staying docked while healthy (>=0.82) & safe is HARSHLY penalized (-0.30/tick -> never camp AFK!)
            // - Undocking while healthy & safe is strongly rewarded (+0.65!)
            // - Undocking while heavily damaged (<0.50) or into a stronger camper is penalized (-0.55)
            const minHp = dockObs[2]!;
            const elapsedNorm = dockObs[3]!;
            const hostileRel = dockObs[4]!;
            const hostileDist = dockObs[5]!;
            const movingAway = dockObs[7]!;
            const dangerCamp = hostileRel > 0.05 && hostileDist < 0.65 && movingAway < 0.5;
            let rew = 0;
            if (act === 0) {
                if (minHp < 0.80) rew += 0.12;
                else if (dangerCamp && elapsedNorm < 0.75) rew += 0.10;
                else rew -= 0.30; // healthy & safe -> STOP sitting idle in dock!
            } else {
                if (minHp >= 0.80 && !dangerCamp) rew += 0.65;
                else if (minHp >= 0.85 && elapsedNorm >= 0.70) rew += 0.35;
                else if (minHp < 0.50) rew -= 0.60;
                else if (dangerCamp) rew -= 0.45;
                else rew += 0.05;
                tr.lastUndockMs = sim.nowMs;
                tr.lastUndockRecIdx = tr.dockRecs.length;
            }
            tr.dockRecs.push({
                obs: Array.from(dockObs),
                act,
                rew,
                timeMs: sim.nowMs,
            });
            return act;
        },

        onShopDecision(botId, candidateFeats, scores) {
            if (candidateFeats.length <= 1) return 0;
            const act = sampleSoftmax(scores, temp, deterministic, rng);
            if (botId && rlSet.has(botId)) {
                const chosenFeat = candidateFeats[act]!;
                if (chosenFeat[0]! > 0.5) shopBuys.save++;
                else if (chosenFeat[1]! > 0.5) shopBuys.hull++;
                else shopBuys.outfit++;

                const tr = tracks.get(botId)!;
                tr.shopRecs.push({
                    cands: candidateFeats.map(f => Array.from(f)),
                    act,
                    rew: 0,
                    timeMs: sim.nowMs,
                });
            }
            return act;
        },
    });

    try {
        await sim.stepSeconds(durationSec);
    } finally {
        setMacroTrainingHook(undefined);
        clearBotIdAiBackendOverrides();
        setFfaMegaRlMode('auto');
    }

    // Finalize terminal rewards for Head A, Head B, and 60s forward ROI credit for Head C!
    const allMode: ModeRec[] = [];
    const allDock: DockRec[] = [];
    const allShop: ShopRec[] = [];

    for (const [botId, tr] of tracks) {
        const snap = computeBotWorth(botId);
        if (tr.modeRecs.length > 0) {
            const last = tr.modeRecs[tr.modeRecs.length - 1]!;
            const dWorth = (snap.worth - tr.lastWorth) / 18_000;
            const dTier = Math.max(0, snap.tier - tr.lastTier);
            const dOutfits = Math.max(0, snap.outfits - tr.lastOutfits);
            const dDeaths = Math.max(0, snap.deaths - tr.lastDeaths);
            const dKills = Math.max(0, snap.kills - tr.lastKills);
            last.rew += dWorth + dTier * 1.5 + dOutfits * 0.25 + dKills * 0.55 - dDeaths * 2.5;
            last.done = 1;
        }
        // Assign Head C (Shopper) exact empirical 90-second forward match return from Head A rewards!
        for (const sRec of tr.shopRecs) {
            let fwdRet = 0;
            let gammaPow = 1.0;
            for (const mRec of tr.modeRecs) {
                if (mRec.timeMs > sRec.timeMs && mRec.timeMs <= sRec.timeMs + 90_000) {
                    fwdRet += gammaPow * mRec.rew;
                    gammaPow *= 0.99;
                }
            }
            // Add final match standing bonus so long-horizon compounding outfits/hulls win!
            sRec.rew = fwdRet + (snap.worth / 120_000) * 0.50 + snap.tier * 0.35;
        }

        // If bot survived >= 12s after its last undock, reward that Head B undock!
        if (tr.lastUndockRecIdx >= 0 && (sim.nowMs - tr.lastUndockMs) >= 12_000) {
            tr.dockRecs[tr.lastUndockRecIdx]!.rew += 0.35;
        }

        allMode.push(...tr.modeRecs);
        allDock.push(...tr.dockRecs);
        allShop.push(...tr.shopRecs);
    }

    // Aggregate RL vs Heuristic standings
    let rlTier = 0, rlMaxT = 0, rlWorth = 0, rlOutfits = 0, rlKills = 0, rlDeaths = 0, rlN = 0;
    let hTier = 0, hMaxT = 0, hWorth = 0, hOutfits = 0, hKills = 0, hDeaths = 0, hN = 0;
    for (const rb of sim.matchController.getRoster()) {
        const oc = Object.values(rb.ownedOutfits ?? {}).reduce((a, c) => a + c, 0);
        const w = rb.gatheredCredits + hullCumulativeCost(rb.tier) + oc * 24_000;
        if (rlSet.has(rb.botId)) {
            rlN++; rlTier += rb.tier; if (rb.tier > rlMaxT) rlMaxT = rb.tier;
            rlWorth += w; rlOutfits += oc; rlKills += killCounts.get(rb.botId) ?? (rb.kills ?? 0); rlDeaths += deathCounts.get(rb.botId) ?? (rb.deaths ?? 0);
        } else {
            hN++; hTier += rb.tier; if (rb.tier > hMaxT) hMaxT = rb.tier;
            hWorth += w; hOutfits += oc; hKills += killCounts.get(rb.botId) ?? (rb.kills ?? 0); hDeaths += deathCounts.get(rb.botId) ?? (rb.deaths ?? 0);
        }
    }

    return {
        mode: allMode,
        dock: allDock,
        shop: allShop,
        stats: {
            retail: useRetail,
            rlAvgTier: rlTier / Math.max(1, rlN),
            rlMaxTier: rlMaxT,
            rlAvgWorth: rlWorth / Math.max(1, rlN),
            rlAvgOutfits: rlOutfits / Math.max(1, rlN),
            rlKills,
            rlDeaths,
            heurAvgTier: hTier / Math.max(1, hN),
            heurMaxTier: hMaxT,
            heurAvgWorth: hWorth / Math.max(1, hN),
            heurAvgOutfits: hOutfits / Math.max(1, hN),
            heurKills: hKills,
            heurDeaths: hDeaths,
            modeCounts: modeActionCounts,
            shopBuys,
            sales: sim.telemetry.cargoSalesCount,
            harvests: sim.telemetry.planetHarvestEvents,
            asteroids: sim.telemetry.asteroidsDestroyedByBots,
        },
    };
}

import { DeathEvent, LastAttackerComponent } from '../../nova/src/nova_plugin/death_plugin';
import { System } from 'nova_ecs/system';
import { Optional } from 'nova_ecs/optional';
import { UUID } from 'nova_ecs/arg_types';
import { ShipComponent } from '../../nova/src/nova_plugin/ship_plugin';
import { ConquestBotComponent } from '../../nova/src/nova_plugin/conquest_config';

if (process.argv.includes('--worker')) {
    const retailLoaded = loadRetailGameDataSync();
    reloadMicroBrains();

    let buf = Buffer.alloc(0);
    const writeFrame = (obj: unknown) => {
        const payload = Buffer.from(JSON.stringify(obj), 'utf8');
        const hdr = Buffer.allocUnsafe(4);
        hdr.writeUInt32LE(payload.byteLength, 0);
        process.stdout.write(hdr);
        process.stdout.write(payload);
    };

    const queue: Buffer[] = [];
    let busy = false;
    const drain = async () => {
        if (busy) return;
        busy = true;
        while (queue.length > 0) {
            const msg = queue.shift()!;
            const req = JSON.parse(msg.toString('utf8')) as RunRequest;
            if (req.cmd === 'quit') {
                process.exit(0);
            } else if (req.cmd === 'reload_micro') {
                if (req.dogfightWeightsPath && fs.existsSync(req.dogfightWeightsPath)) {
                    try {
                        const raw = JSON.parse(fs.readFileSync(req.dogfightWeightsPath, 'utf8')) as DogfightMlpWeightsJson;
                        const loaded = loadDogfightWeights(raw);
                        if (loaded) setDogfightWeights(loaded);
                    } catch {
                        // keep existing
                    }
                } else {
                    reloadMicroBrains();
                }
                writeFrame({ ok: true });
            } else if (req.cmd === 'run') {
                const res = await runOneMatch(req, retailLoaded.gameData as MockGameData, retailLoaded.isRetail);
                writeFrame(res);
            }
        }
        busy = false;
    };

    process.stdin.on('data', (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 4) {
            const len = buf.readUInt32LE(0);
            if (buf.length < 4 + len) break;
            const msg = buf.subarray(4, 4 + len);
            buf = buf.subarray(4 + len);
            queue.push(msg);
        }
        void drain();
    });
}
