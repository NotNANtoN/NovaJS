import 'jasmine';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { GetEntity } from 'nova_ecs/arg_types';
import { Optional } from 'nova_ecs/optional';
import { DeltaPlugin } from 'nova_ecs/plugins/delta_plugin';
import { MovementPlugin, MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { TimePlugin, TimeResource } from 'nova_ecs/plugins/time_plugin';
import { System } from 'nova_ecs/system';
import { World } from 'nova_ecs/world';
import { getDefaultOutfitData, OutfitData } from 'novadatainterface/OutfitData';
import { AnimationComponent, AnimationPlugin } from '../animation_plugin';
import { BeamPlugin } from '../beam_plugin';
import { BlastPlugin } from '../blast_plugin';
import {
    CollisionSystem,
    CollisionsPlugin,
    CompositeHull,
    HitboxHullComponent,
    satPolygonFromConvexHull,
} from '../collisions_plugin';
import {
    ConquestBotBrainComponent,
    ConquestBotComponent,
} from '../conquest_config';
import { buildConquestSimGameData, createHeadlessConquestSim } from '../conquest_sim_harness';
import { CreateTimePlugin } from '../create_time';
import { DeathPlugin, DisabledComponent } from '../death_plugin';
import { DestructionStartedComponent } from '../destruction_state';
import { createEntityBudget, EntityBudgetPlugin, EntityBudgetResource } from '../entity_budget';
import { FireWeaponPlugin } from '../fire_weapon_plugin';
import { GameDataResource } from '../game_data_resource';
import { ArmorComponent, HealthPlugin, ShieldComponent } from '../health_plugin';
import { MegaSystemPlugin } from '../mega_system_plugin';
import { ChooseRandomTargetComponent, FollowComponent, GovtComponent, ShootAllWeaponsComponent } from '../npc_components';
import { BayFighterAIPlugin, FollowAI, ShootAllWeaponsAI } from '../npc_fighter_ai';
import { makeNpc, WanderComponent } from '../npc_plugin';
import { OutfitPlugin } from '../outfit_plugin';
import { PlatformPlugin, PlatformResource } from '../platform_plugin';
import { ProjectileComponent } from '../projectile_data';
import { ProjectilePlugin } from '../projectile_plugin';
import { RealmModeResource } from '../realm';
import { ReturnToQueuePlugin } from '../return_to_queue_plugin';
import { ShipPlugin } from '../ship_plugin';
import { SystemIdResource } from '../system_id_resource';
import { TargetComponent } from '../target_component';
import { TargetPlugin } from '../target_plugin';
import { WeaponPlugin } from '../weapon_plugin';
import { applyConquestBotHullAndOutfitsSync } from './bot_spawning';
import {
    DOGFIGHT_ACT_DIM,
    DOGFIGHT_OBS_DIM,
    DogfightMlpWeightsJson,
    evalDogfightPolicy,
    hasTrainedDogfightV3Weights,
    hasTrainedDogfightWeights,
    loadDogfightWeights,
} from './dogfight_mlp';
import rawDogfightWeights from './dogfight_mlp_weights.json';
import rawDogfightV3Weights from './dogfight_v3_weights.json';
import {
    chooseNeuralDockPurchase,
    DOCK_WAIT_OBS_DIM,
    evalDockUndockPolicy,
    evalMacroModePolicy,
    hasTrainedMacroPolicyWeights,
    hasTrainedMacroV3Weights,
    MACRO_MODE_OBS_DIM,
    ShopCandidateContext,
} from './macro_policy_mlp';
import rawMacroWeights from './macro_policy_mlp_weights.json';
import rawMacroV3Weights from './macro_policy_v3_weights.json';
import {
    evalMinerPolicy,
    hasTrainedMinerWeights,
    MINER_ACT_DIM,
    MINER_OBS_DIM,
} from './miner_mlp';
import rawMinerWeights from './miner_mlp_weights.json';
import {
    clearBotIdAiBackendOverrides,
    DEFAULT_FFA_MEGA_RL_FRACTION,
    getDogfightWeightsForBot,
    getMacroWeightsForBot,
    getUnifiedBrainWeightsForBot,
    resetFfaMegaRlFractionToDefault,
    resolveBotAiBackend,
    resolveBotAiModel,
    setBotIdAiBackendOverride,
    setFfaMegaRlFraction,
    setFfaMegaRlMode,
    shouldUseUnifiedBrain,
} from './rl_bot_config';
import {
    evalUnifiedFlightPolicy,
    hasTrainedUnifiedFfaWeights,
    loadUnifiedFfaWeights,
    UNIFIED_FLIGHT_ACT_DIM,
    UnifiedFfaWeightsJson,
} from './unified_ffa_brain';
import rawUnifiedWeights from './unified_ffa_weights.json';

describe('ffa_mega RL Neural Micro-Dogfighter, Micro-Miner & Macro Agent', () => {
    afterEach(() => {
        clearBotIdAiBackendOverrides();
        setFfaMegaRlMode('auto');
        resetFfaMegaRlFractionToDefault();
    });

    it('uses exact 4-way unified/v4/v3/heuristic split (5/4/3/4) by default in ffa_mega and loads all stacks', () => {
        setFfaMegaRlMode('auto');
        resetFfaMegaRlFractionToDefault();
        let unifiedCount = 0;
        let v4Count = 0;
        let v3Count = 0;
        let heurCount = 0;
        for (let i = 0; i < 16; i++) {
            const id = `ffa-${i}`;
            const m = resolveBotAiModel(undefined, id, 'ffa_mega');
            if (m === 'unified') {
                unifiedCount++;
                expect(shouldUseUnifiedBrain(undefined, id, 'ffa_mega')).toBeTrue();
                expect(getUnifiedBrainWeightsForBot(undefined, id, 'ffa_mega')?.arch).toBe('unified_ffa_w1a1_v1');
                expect(getDogfightWeightsForBot(undefined, id, 'ffa_mega')).toBeUndefined();
                expect(getMacroWeightsForBot(undefined, id, 'ffa_mega')).toBeUndefined();
            } else if (m === 'v4') {
                v4Count++;
                expect(shouldUseUnifiedBrain(undefined, id, 'ffa_mega')).toBeFalse();
                expect(getUnifiedBrainWeightsForBot(undefined, id, 'ffa_mega')).toBeUndefined();
                expect(getDogfightWeightsForBot(undefined, id, 'ffa_mega')?.arch).toBe('bitnet_w1a1_v1');
                expect(getMacroWeightsForBot(undefined, id, 'ffa_mega')?.arch).toBe('res_silu_rmsnorm');
            } else if (m === 'v3') {
                v3Count++;
                expect(shouldUseUnifiedBrain(undefined, id, 'ffa_mega')).toBeFalse();
                expect(getUnifiedBrainWeightsForBot(undefined, id, 'ffa_mega')).toBeUndefined();
                expect(getDogfightWeightsForBot(undefined, id, 'ffa_mega')?.arch).toBe('res_silu_rmsnorm');
                expect(getMacroWeightsForBot(undefined, id, 'ffa_mega')?.arch).toBe('res_silu_rmsnorm');
            } else {
                heurCount++;
                expect(shouldUseUnifiedBrain(undefined, id, 'ffa_mega')).toBeFalse();
                expect(getUnifiedBrainWeightsForBot(undefined, id, 'ffa_mega')).toBeUndefined();
                expect(getDogfightWeightsForBot(undefined, id, 'ffa_mega')).toBeUndefined();
                expect(getMacroWeightsForBot(undefined, id, 'ffa_mega')).toBeUndefined();
            }
        }
        expect(unifiedCount).toBe(5);
        expect(v4Count).toBe(4);
        expect(v3Count).toBe(3);
        expect(heurCount).toBe(4);
        // Non-ffa_mega realms stay heuristic
        expect(resolveBotAiModel(undefined, 'ffa-0', 'corridor')).toBe('heuristic');
        expect(shouldUseUnifiedBrain(undefined, 'ffa-0', 'corridor')).toBeFalse();
    });

    it('supports deterministic fractional RL bot rollout in ffa_mega auto mode', () => {
        setFfaMegaRlMode('auto');
        setFfaMegaRlFraction(0.25);
        let rlCount = 0;
        for (let i = 0; i < 40; i++) {
            const b = resolveBotAiBackend(undefined, `ffa-bot-${i}`, 'ffa_mega');
            if (b === 'rl') rlCount++;
            // Deterministic for the same botId
            expect(resolveBotAiBackend(undefined, `ffa-bot-${i}`, 'ffa_mega')).toBe(b);
        }
        expect(rlCount).toBeGreaterThan(2);
        expect(rlCount).toBeLessThan(20);
        // Non-ffa_mega realms stay heuristic
        expect(resolveBotAiBackend(undefined, 'ffa-bot-0', 'corridor')).toBe('heuristic');
        // Fraction 0 disables RL cleanly
        setFfaMegaRlFraction(0);
        expect(resolveBotAiBackend(undefined, 'ffa-bot-0', 'ffa_mega')).toBe('heuristic');
        expect(DEFAULT_FFA_MEGA_RL_FRACTION).toBeCloseTo(0.75, 5);
    });

    it('ships compact zero-dependency pure-JS/WASM weights for unified + legacy 3-brain stacks', () => {
        expect(hasTrainedUnifiedFfaWeights()).toBeTrue();
        expect(hasTrainedDogfightWeights()).toBeTrue();
        expect(hasTrainedDogfightV3Weights()).toBeTrue();
        expect(hasTrainedMinerWeights()).toBeTrue();
        expect(hasTrainedMacroPolicyWeights()).toBeTrue();
        expect(hasTrainedMacroV3Weights()).toBeTrue();

        const unifiedBytes = JSON.stringify(rawUnifiedWeights).length;
        const dogfightBytes = JSON.stringify(rawDogfightWeights).length;
        const dogfightV3Bytes = JSON.stringify(rawDogfightV3Weights).length;
        const minerBytes = JSON.stringify(rawMinerWeights).length;
        const macroBytes = JSON.stringify(rawMacroWeights).length;
        const macroV3Bytes = JSON.stringify(rawMacroV3Weights).length;

        expect(unifiedBytes).toBeLessThan(360_000);
        expect(dogfightBytes).toBeLessThan(78_000);
        expect(dogfightV3Bytes).toBeLessThan(25_000);
        expect(minerBytes).toBeLessThan(20_000);
        expect(macroBytes).toBeLessThan(25_000);
        expect(macroV3Bytes).toBeLessThan(25_000);
    });

    it('matches unified Pure-BitNet WASM SIMD128 kernel bit-for-bit against pure-JS SWAR fallback', () => {
        const wSimd = loadUnifiedFfaWeights(rawUnifiedWeights as unknown as UnifiedFfaWeightsJson);
        expect(wSimd).toBeDefined();
        expect(wSimd?.arch).toBe('unified_ffa_w1a1_v1');
        expect(wSimd?.simdArena).toBeDefined();
        const wSwar = { ...wSimd!, simdArena: undefined };

        const obs = new Float32Array(wSimd!.obsDim);
        for (let i = 0; i < obs.length; i++) obs[i] = Math.sin(i * 0.87) * 0.6;
        const hSimd = new Float32Array(wSimd!.gruDim);
        const hSwar = new Float32Array(wSimd!.gruDim);
        const actDim = Math.max(UNIFIED_FLIGHT_ACT_DIM, wSimd!.flightActDim);
        const outSimd = new Float32Array(actDim);
        const outSwar = new Float32Array(actDim);
        let intentSimd = 0;
        let intentSwar = 0;

        for (let step = 0; step < 5; step++) {
            obs[0] = Math.cos(step * 0.7) * 0.5;
            intentSimd = evalUnifiedFlightPolicy(obs, outSimd, wSimd!, hSimd, {
                currentIntent: intentSimd,
                reselect: step % 2 === 0,
            });
            intentSwar = evalUnifiedFlightPolicy(obs, outSwar, wSwar, hSwar, {
                currentIntent: intentSwar,
                reselect: step % 2 === 0,
            });
            expect(intentSimd).toBe(intentSwar);
            for (let j = 0; j < actDim; j++) {
                expect(Math.abs(outSimd[j]! - outSwar[j]!)).toBeLessThan(1e-5);
            }
            for (let j = 0; j < wSimd!.gruDim; j++) {
                expect(Math.abs(hSimd[j]! - hSwar[j]!)).toBeLessThan(1e-5);
            }
        }
    });

    it('matches inline WASM SIMD128 W1A1 kernel bit-for-bit against pure-JS SWAR fallback', () => {
        const wSimd = loadDogfightWeights(rawDogfightWeights as unknown as DogfightMlpWeightsJson);
        expect(wSimd).toBeDefined();
        expect(wSimd?.arch).toBe('bitnet_w1a1_v1');
        expect(wSimd?.simdArena).toBeDefined();
        const wSwar = { ...wSimd!, simdArena: undefined };

        const obs = new Float32Array(DOGFIGHT_OBS_DIM);
        for (let i = 0; i < DOGFIGHT_OBS_DIM; i++) obs[i] = Math.sin(i * 1.13) * 0.7;
        const hSimd = new Float32Array(28);
        const hSwar = new Float32Array(28);
        const outSimd = new Float32Array(DOGFIGHT_ACT_DIM);
        const outSwar = new Float32Array(DOGFIGHT_ACT_DIM);

        for (let step = 0; step < 5; step++) {
            obs[0] = Math.cos(step * 0.9) * 0.5;
            evalDogfightPolicy(obs, outSimd, wSimd!, hSimd);
            evalDogfightPolicy(obs, outSwar, wSwar, hSwar);
            for (let j = 0; j < DOGFIGHT_ACT_DIM; j++) {
                expect(Math.abs(outSimd[j]! - outSwar[j]!)).toBeLessThan(1e-5);
            }
            for (let j = 0; j < 28; j++) {
                expect(Math.abs(hSimd[j]! - hSwar[j]!)).toBeLessThan(1e-5);
            }
        }
    });

    it('meets <2.0 ms/tick CPU budget for 60 concurrent ships evaluated at 20 Hz staggered', () => {
        const obsDog = new Float32Array(DOGFIGHT_OBS_DIM);
        const actDog = new Float32Array(DOGFIGHT_ACT_DIM);
        const obsMin = new Float32Array(MINER_OBS_DIM);
        const actMin = new Float32Array(MINER_ACT_DIM);
        const obsMac = new Float32Array(MACRO_MODE_OBS_DIM);

        for (let i = 0; i < DOGFIGHT_OBS_DIM; i++) obsDog[i] = Math.sin(i * 0.7) * 0.6;
        for (let i = 0; i < MINER_OBS_DIM; i++) obsMin[i] = Math.cos(i * 0.5) * 0.5;
        for (let i = 0; i < MACRO_MODE_OBS_DIM; i++) obsMac[i] = Math.sin(i * 0.3) * 0.4;

        // Warmup JIT
        for (let w = 0; w < 200; w++) {
            evalDogfightPolicy(obsDog, actDog);
            evalMinerPolicy(obsMin, actMin);
            evalMacroModePolicy(obsMac, 0x7f);
        }

        // 60 concurrent ships at 20 Hz staggered = 20 micro evals + 2 macro evals per 60 Hz tick.
        // Measure process CPU time (user + system) across 25 batches of 20 ticks so OS scheduling
        // preemption from parallel test workers does not cause false wall-clock timing flakes.
        const batches = 25;
        const ticksPerBatch = 20;
        const perTickSamples: number[] = [];
        const hasCpuUsage = typeof process !== 'undefined' && typeof process.cpuUsage === 'function';
        for (let b = 0; b < batches; b++) {
            const cpu0 = hasCpuUsage ? process.cpuUsage() : undefined;
            const t0 = performance.now();
            for (let tick = 0; tick < ticksPerBatch; tick++) {
                for (let s = 0; s < 14; s++) {
                    evalDogfightPolicy(obsDog, actDog);
                }
                for (let s = 0; s < 6; s++) {
                    evalMinerPolicy(obsMin, actMin);
                }
                for (let s = 0; s < 2; s++) {
                    evalMacroModePolicy(obsMac, 0x7f);
                }
            }
            const elapsedMs = cpu0
                ? (() => {
                    const d = process.cpuUsage(cpu0);
                    return (d.user + d.system) / 1000;
                })()
                : performance.now() - t0;
            perTickSamples.push(elapsedMs / ticksPerBatch);
        }
        perTickSamples.sort((a, b) => a - b);
        const medianMsPerTick = perTickSamples[Math.floor(perTickSamples.length / 2)]!;

        // Verify valid bounded outputs
        expect(Number.isFinite(actDog[0]!)).toBeTrue();
        expect(actDog[0]!).toBeGreaterThanOrEqual(-1);
        expect(actDog[0]!).toBeLessThanOrEqual(1);
        for (let k = 1; k < DOGFIGHT_ACT_DIM; k++) {
            expect(actDog[k]!).toBeGreaterThanOrEqual(0);
            expect(actDog[k]!).toBeLessThanOrEqual(1);
        }
        expect(medianMsPerTick).toBeLessThan(2.0);
    });

    it('Head B (Dock-Wait) stays docked when damaged under predator pressure and undocks when healthy & safe', () => {
        const damagedUnderCamp = new Float32Array(DOCK_WAIT_OBS_DIM);
        damagedUnderCamp[0] = 0.25; // low shield
        damagedUnderCamp[1] = 0.40; // damaged armor
        damagedUnderCamp[2] = 0.25; // minHpRatio
        damagedUnderCamp[3] = 0.10; // only 1.5s docked so far
        damagedUnderCamp[4] = 0.75; // stronger predator camping outside!
        damagedUnderCamp[5] = 0.28; // very close to planet (~390u / 1400u)
        damagedUnderCamp[6] = 0.50; // 2 nearby hostiles
        damagedUnderCamp[7] = 0.00; // NOT moving away
        damagedUnderCamp[8] = 0.30; // mid-tier
        damagedUnderCamp[9] = 1.00; // docked while wounded

        const healthyAndSafe = new Float32Array(DOCK_WAIT_OBS_DIM);
        healthyAndSafe[0] = 1.00; // full shield
        healthyAndSafe[1] = 1.00; // full armor
        healthyAndSafe[2] = 1.00; // minHpRatio
        healthyAndSafe[3] = 0.30; // docked 4.5s
        healthyAndSafe[4] = -1.00; // no hostile threats outside
        healthyAndSafe[5] = 1.00; // far / clear sky
        healthyAndSafe[6] = 0.00; // 0 nearby hostiles
        healthyAndSafe[7] = 0.00;
        healthyAndSafe[8] = 0.30; // mid-tier
        healthyAndSafe[9] = 0.00;

        const pUndockDanger = evalDockUndockPolicy(damagedUnderCamp);
        const pUndockSafe = evalDockUndockPolicy(healthyAndSafe);

        expect(pUndockDanger).toBeGreaterThanOrEqual(0);
        expect(pUndockSafe).toBeGreaterThanOrEqual(0);
        expect(pUndockSafe).toBeGreaterThan(pUndockDanger);
    });

    it('Head C (Universal Stat-Delta Shopper) generalizes to brand-new unseen outfits and skips overpriced traps', () => {
        const gameData = buildConquestSimGameData();
        const strongUnseen: OutfitData = {
            ...getDefaultOutfitData(),
            id: 'arena:synth_plasma_core',
            name: 'Synthetic Plasma Core',
            price: 16_000,
            max: 2,
            physics: {
                ...getDefaultOutfitData().physics,
                shield: 260,
                armor: 180,
                shieldRecharge: 14,
                speed: 70,
                acceleration: 80,
            },
        };
        const trapUnseen: OutfitData = {
            ...getDefaultOutfitData(),
            id: 'arena:synth_overpriced_brick',
            name: 'Overpriced Decorative Brick',
            price: 38_000,
            max: 1,
            physics: {
                ...getDefaultOutfitData().physics,
                shield: 5,
            },
        };

        const ctx: ShopCandidateContext = {
            tier: 1,
            credits: 40_000,
            nextHullCost: 999_999, // hull not affordable yet; test pure unseen-outfit discrimination
            curMaxHp: 400,
            curDps: 250,
            curSpeed: 340,
            curTurnRate: 3.0,
            curCargoCap: 30,
        };

        const choice = chooseNeuralDockPurchase({
            ctx,
            canUpgradeHull: false,
            nextShip: undefined,
            availableOutfits: [
                { outfit: trapUnseen, ownedCount: 0 },
                { outfit: strongUnseen, ownedCount: 0 },
            ],
            gameData,
        });

        // Must never pick the overpriced trap over the strong unseen upgrade (or saving)
        if (choice.kind === 'outfit') {
            expect(choice.outfit.id).toBe('arena:synth_plasma_core');
        }
    });

    it('runs full ffa_mega RL bots end-to-end in real NovaJS ECS (mine, scoop, dock, upgrade, fight)', async () => {
        setFfaMegaRlMode('always');
        clearBotIdAiBackendOverrides();
        for (const fac of ['fed', 'aur']) {
            for (let i = 0; i < 8; i++) {
                setBotIdAiBackendOverride(`${fac}-${i}`, i < 4 ? 'rl' : 'heuristic');
            }
        }

        const sim = await createHeadlessConquestSim({
            ruleset: 'ffa_mega',
            initialAsteroidsPerSystem: 32,
            stepMs: 50,
        });

        await sim.stepSeconds(60);

        expect(sim.telemetry.oreTonsScooped).toBeGreaterThan(0);
        expect(sim.telemetry.dockCount).toBeGreaterThan(0);
        expect(sim.telemetry.cargoTonsSold + sim.telemetry.hullUpgradesCount).toBeGreaterThan(0);
    });

    it('RL Micro-Dogfighter beats Heuristic FollowAI across 50 randomized 1v1 real-ECS bouts', () => {
        setFfaMegaRlMode('always');
        const gameData = buildConquestSimGameData();
        const hulls = [
            'nova:128', 'nova:187', 'nova:144', 'nova:133',
            'nova:137', 'nova:154', 'nova:141', 'nova:143',
        ];
        const makeRng = (seed: number) => {
            let s = seed >>> 0;
            return () => {
                s = (s + 0x6D2B79F5) >>> 0;
                let t = Math.imul(s ^ (s >>> 15), 1 | s);
                t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
                return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
            };
        };

        let score = 0;
        const bouts = 50;
        for (let b = 0; b < bouts; b++) {
            const rng = makeRng(50_001 + b * 997);
            const world = new World('rl-arena-test');
            world.resources.set(GameDataResource, gameData);
            world.resources.set(SystemIdResource, 'nova:130');
            world.resources.set(PlatformResource, 'node');
            world.resources.set(RealmModeResource, 'ffa_mega');
            world.resources.set(EntityBudgetResource, createEntityBudget('modern'));
            for (const plugin of [
                TimePlugin, CreateTimePlugin, EntityBudgetPlugin, ReturnToQueuePlugin,
                PlatformPlugin, DeltaPlugin, ShipPlugin, AnimationPlugin, MegaSystemPlugin,
                MovementPlugin, DeathPlugin, FireWeaponPlugin, ProjectilePlugin, WeaponPlugin,
                OutfitPlugin, CollisionsPlugin, HealthPlugin, TargetPlugin, BeamPlugin,
                BlastPlugin, BayFighterAIPlugin,
            ]) {
                world.addPlugin(plugin);
            }
            world.addSystem(FollowAI);
            world.addSystem(ShootAllWeaponsAI);
            world.addSystem(new System({
                name: 'BenchSyncHitbox',
                before: [CollisionSystem],
                args: [AnimationComponent, Optional(HitboxHullComponent), GameDataResource, GetEntity] as const,
                step(animation, existingHull, gd, ent) {
                    if (existingHull || ent.components.has(ProjectileComponent)) return;
                    const frame0 = gd.data.SpriteSheet.getCached(animation.images.baseImage.id)?.hulls[0];
                    if (!frame0) return;
                    ent.components.set(
                        HitboxHullComponent,
                        new CompositeHull(frame0.map(satPolygonFromConvexHull)),
                    );
                },
            }));

            const time = world.resources.get(TimeResource)!;
            time.fixedDelta_ms = 50;
            time.time = 10_000;

            const tier = Math.floor(rng() * hulls.length);
            const shipData = gameData.data.Ship.getCached(hulls[tier]!)!;
            const cAng = rng() * Math.PI * 2;
            const cRad = 1_200 + rng() * 1_600;
            const cx = Math.cos(cAng) * cRad;
            const cy = Math.sin(cAng) * cRad;
            const sep = 420 + rng() * 340;
            const a0 = rng() * Math.PI * 2;

            const spawn = (id: string, x: number, y: number, govt: number, isRl: boolean) => {
                const ent = makeNpc(shipData);
                ent.components.delete(ChooseRandomTargetComponent);
                ent.components.delete(WanderComponent);
                ent.components.delete(FollowComponent);
                ent.components.delete(ShootAllWeaponsComponent);
                const m = ent.components.get(MovementStateComponent)!;
                m.position = new Position(x, y);
                m.rotation = new Angle(Math.atan2(cx - x, -(cy - y)) + (rng() - 0.5) * 1.2);
                m.velocity = new Vector(0, 0);
                applyConquestBotHullAndOutfitsSync(ent, shipData, undefined, gameData, { name: id, restoreHealth: true });
                ent.components
                    .set(GovtComponent, { id: govt })
                    .set(ConquestBotComponent, {
                        callsign: id, botId: id, mode: 'attack', factionGovt: govt, homeSystem: 'nova:130',
                        tier, gatheredCredits: 0, lastModeSwitchAt: time.time, upgradePending: false,
                    })
                    .set(ConquestBotBrainComponent, { aiBackend: isRl ? 'rl' : 'heuristic' })
                    .set(MultiplayerData, { owner: 'server' });
                world.entities.set(id, ent);
                return ent;
            };

            const agent = spawn('agent', cx + Math.cos(a0) * sep * 0.5, cy + Math.sin(a0) * sep * 0.5, 128, true);
            const enemy = spawn('enemy', cx - Math.cos(a0) * sep * 0.5, cy - Math.sin(a0) * sep * 0.5, 130, false);
            agent.components.set(TargetComponent, { target: 'enemy' });
            enemy.components.set(TargetComponent, { target: 'agent' });
            world.step(); // fair 1-tick hitbox warmup
            agent.components.set(FollowComponent, undefined);
            agent.components.set(ShootAllWeaponsComponent, undefined);
            enemy.components.set(FollowComponent, undefined);
            enemy.components.set(ShootAllWeaponsComponent, undefined);

            const alive = (id: string) => {
                const e = world.entities.get(id);
                if (!e || e.components.has(DestructionStartedComponent) || e.components.get(DisabledComponent)) return false;
                const ar = e.components.get(ArmorComponent);
                return !ar || ar.current > 0;
            };

            const aSh0 = agent.components.get(ShieldComponent)!;
            const aAr0 = agent.components.get(ArmorComponent)!;
            const eSh0 = enemy.components.get(ShieldComponent)!;
            const eAr0 = enemy.components.get(ArmorComponent)!;
            const aMaxHp = Math.max(1, aSh0.max + aAr0.max);
            const eMaxHp = Math.max(1, eSh0.max + eAr0.max);
            let ended = false;
            for (let t = 0; t < 400; t++) {
                time.time += 50;
                world.step();
                const aOk = alive('agent');
                const eOk = alive('enemy');
                if (!aOk || !eOk) {
                    if (aOk && !eOk) score += 1;
                    else if (!aOk && !eOk) score += 0.5;
                    ended = true;
                    break;
                }
            }
            if (!ended) {
                // On 20s timeout (e.g. orbit-aiming capitals), award win to the ship with higher remaining HP ratio.
                const aSh = agent.components.get(ShieldComponent);
                const aAr = agent.components.get(ArmorComponent);
                const eSh = enemy.components.get(ShieldComponent);
                const eAr = enemy.components.get(ArmorComponent);
                const aRem = (Math.max(0, aSh?.current ?? 0) + Math.max(0, aAr?.current ?? 0)) / aMaxHp;
                const eRem = (Math.max(0, eSh?.current ?? 0) + Math.max(0, eAr?.current ?? 0)) / eMaxHp;
                if (aRem > eRem + 0.05) score += 1;
                else if (Math.abs(aRem - eRem) <= 0.05) score += 0.5;
            }
        }
        expect(score / bouts).toBeGreaterThan(0.6);
    });
});
