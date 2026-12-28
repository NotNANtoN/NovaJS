/**
 * High-speed Real NovaJS ECS Multi-Agent Escort Squad Worker (`escort_worker.mjs`).
 *
 * Runs 100% real NovaJS combat physics (convex polygon SAT hitboxes, real retail
 * ships/weapons/beams/turrets/missiles/bays/corona/friendly-fire) at 20 Hz (50ms)
 * WITHOUT 16-bot economy/asteroid/market overhead (~220x realtime per core on Abacus!).
 *
 * Supports 2 stdin JSON commands:
 *   - `rollout`: Runs 1..N episodes of `attack_focus`, `defend_flagship`, `rts_micro`,
 *     or `squad_vs_squad` (vs Heuristic or Frozen RL Escort League), writing flat
 *     per-escort episode-ordered Float32 trajectories (`384 floats/step`) to `/dev/shm`.
 *   - `eval`: Runs deterministic evaluation bouts reporting win rate, K/D, friendly-fire %,
 *     flanking spread angle, flagship survival %, focus-fire %, and waypoint accuracy.
 */
import fs from 'node:fs';
import readline from 'node:readline';
import { GetEntity, UUID } from 'nova_ecs/arg_types';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import type { Entity } from 'nova_ecs/entity';
import { Optional } from 'nova_ecs/optional';
import { DeltaPlugin } from 'nova_ecs/plugins/delta_plugin';
import { MovementPhysicsComponent, MovementPlugin, MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { TimePlugin, TimeResource } from 'nova_ecs/plugins/time_plugin';
import { System } from 'nova_ecs/system';
import { World } from 'nova_ecs/world';
import type { MockGameData } from 'novadatainterface/MockGameData';
import { AnimationComponent, AnimationPlugin } from '../../nova/src/nova_plugin/animation_plugin';
import { BeamPlugin } from '../../nova/src/nova_plugin/beam_plugin';
import { BlastPlugin } from '../../nova/src/nova_plugin/blast_plugin';
import { CloakDeviceComponent, CloakingPlugin, CloakStateComponent } from '../../nova/src/nova_plugin/cloaking_plugin';
import {
    CollisionSystem,
    CollisionsPlugin,
    CompositeHull,
    HitboxHullComponent,
    satPolygonFromConvexHull,
} from '../../nova/src/nova_plugin/collisions_plugin';
import { CreateTimePlugin } from '../../nova/src/nova_plugin/create_time';
import { AppliedDamageEvent, DeathEvent, DeathPlugin, DisabledComponent, LastAttackerComponent } from '../../nova/src/nova_plugin/death_plugin';
import { DestructionStartedComponent } from '../../nova/src/nova_plugin/destruction_state';
import { createEntityBudget, EntityBudgetPlugin, EntityBudgetResource } from '../../nova/src/nova_plugin/entity_budget';
import { FireWeaponPlugin } from '../../nova/src/nova_plugin/fire_weapon_plugin';
import { GameDataResource } from '../../nova/src/nova_plugin/game_data_resource';
import { ArmorComponent, HealthPlugin, ShieldComponent } from '../../nova/src/nova_plugin/health_plugin';
import { MEGA_SAFE_RADIUS, MEGA_STAR_CORONA_RADIUS } from '../../nova/src/nova_plugin/mega_system_layout';
import { MegaSystemPlugin } from '../../nova/src/nova_plugin/mega_system_plugin';
import {
    ChooseRandomTargetComponent,
    FollowComponent,
    GovtComponent,
    ShootAllWeaponsComponent,
    WanderComponent,
} from '../../nova/src/nova_plugin/npc_components';
import { BayFighterAIPlugin, FollowAI, ShootAllWeaponsAI } from '../../nova/src/nova_plugin/npc_fighter_ai';
import { makeNpc } from '../../nova/src/nova_plugin/make_npc';
import { OutfitPlugin } from '../../nova/src/nova_plugin/outfit_plugin';
import { PlatformPlugin, PlatformResource } from '../../nova/src/nova_plugin/platform_plugin';
import { ProjectileComponent } from '../../nova/src/nova_plugin/projectile_data';
import { ProjectilePlugin } from '../../nova/src/nova_plugin/projectile_plugin';
import { RealmModeResource } from '../../nova/src/nova_plugin/realm';
import { ReturnToQueuePlugin } from '../../nova/src/nova_plugin/return_to_queue_plugin';
import { ShipPlugin } from '../../nova/src/nova_plugin/ship_plugin';
import { SystemIdResource } from '../../nova/src/nova_plugin/system_id_resource';
import { TargetComponent } from '../../nova/src/nova_plugin/target_component';
import { TargetPlugin } from '../../nova/src/nova_plugin/target_plugin';
import { WeaponPlugin } from '../../nova/src/nova_plugin/weapon_plugin';
import { WeaponsStateComponent } from '../../nova/src/nova_plugin/weapons_state';
import { SourceComponent } from '../../nova/src/nova_plugin/fleet_lineage';
import { wrappedDelta } from '../../nova/src/nova_plugin/ai_steering';
import { steerTowardPoint } from '../../nova/src/nova_plugin/ship_actions';
import { applyConquestBotHullAndOutfitsSync } from '../../nova/src/nova_plugin/conquest/bot_spawning';
import {
    applyEscortPolicyControls,
    buildEscortObservation,
    ESCORT_ACT_DIM,
    ESCORT_MAX_ALLIES,
    ESCORT_MAX_ENEMIES,
    ESCORT_OBS_DIM,
    ESCORT_TGT_DIM,
    EscortAllyCandidate,
    EscortBrainRuntime,
    EscortEnemyCandidate,
    EscortPolicyOrderMode,
    EscortProjCandidate,
    EscortWeightsJson,
    evalEscortPolicy,
    inspectEscortWeaponProfile,
    loadEscortBrainWeights,
    readEntityShipVitals,
    stopEscortCompletely,
} from '../../nova/src/nova_plugin/conquest/escort_brain';
import { loadRetailGameDataSync } from './retail_game_data';

// Global centralized critic state dim = 150 (own obs) + 70 (squad global summary) = 220
export const ESCORT_GLOBAL_EXTRA_DIM = 70;
export const ESCORT_STATE_DIM = ESCORT_OBS_DIM + ESCORT_GLOBAL_EXTRA_DIM; // 220
// Flat binary record layout per agent-step:
//   [0..149]   obs (150)
//   [150..369] global state (220)
//   [370..375] action taken: [turn, thrust(0/1), brake(0/1), pri(0/1), sec(0/1), cloak(0/1)] (6)
//   [376]      tgtIdx (0..3) (1)
//   [377..380] tgtMask (4)
//   [381]      rew (1)
//   [382]      done (0/1) (1)
//   [383]      epSeqId (1)
export const ESCORT_REC_FLOATS = ESCORT_OBS_DIM + ESCORT_STATE_DIM + ESCORT_ACT_DIM + 1 + ESCORT_TGT_DIM + 3; // 384

const LIGHT_HULLS = ['nova:144', 'nova:167', 'nova:135', 'nova:155', 'nova:156', 'nova:161', 'nova:166', 'nova:177', 'nova:274'];
const MID_HULLS = ['nova:137', 'nova:133', 'nova:165', 'nova:142', 'nova:152', 'nova:157', 'nova:163', 'nova:159', 'nova:149', 'nova:148', 'nova:179', 'nova:178'];
const HEAVY_HULLS = ['nova:140', 'nova:141', 'nova:172', 'nova:154', 'nova:158', 'nova:162', 'nova:146', 'nova:181', 'nova:180'];
const FLAGSHIP_HULLS = ['nova:133', 'nova:137', 'nova:140', 'nova:141', 'nova:154', 'nova:158', 'nova:159', 'nova:162', 'nova:148', 'nova:178', 'nova:181'];

type EscortScenario = 'attack_focus' | 'defend_flagship' | 'rts_micro' | 'squad_vs_squad' | 'fighting_retreat';

interface ShipMeta {
    uuid: string;
    side: 0 | 1;
    isFlagship: boolean;
    slotIdx: number; // -1 for flagship, 0..3 for escorts
    alive: boolean;
    retreatedSafely: boolean;
    maxHp: number;
    prevHp: number;
    orderMode: EscortPolicyOrderMode | 'hold';
    orderedTargetUuid?: string;
    waypointX: number;
    waypointY: number;
    leashRadius: number;
    isRl: boolean;
    brain?: EscortBrainRuntime;
    hGru: Float32Array;
    // Per-step telemetry / shaping accumulators
    dmgDealtEnemy: number;
    dmgDealtOrdered: number;
    dmgDealtPeel: number;
    dmgDealtFriendly: number;
    killsEnemy: number;
    killsOrdered: number;
    dmgTaken: number;
    recentAttackerUuid?: string;
    recentAttackedAt: number;
}

function makeRng(seed: number): () => number {
    let s = seed >>> 0;
    return () => {
        s = (s + 0x6D2B79F5) >>> 0;
        let t = Math.imul(s ^ (s >>> 15), 1 | s);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function randn(rng: () => number): number {
    const u1 = Math.max(1e-7, rng());
    const u2 = rng();
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

function clamp(v: number, lo: number, hi: number): number {
    return v < lo ? lo : (v > hi ? hi : v);
}

function pickFrom<T>(arr: readonly T[], rng: () => number): T {
    return arr[Math.floor(rng() * arr.length) % arr.length]!;
}

const weightsCache = new Map<string, { mtimeMs: number; rt: EscortBrainRuntime }>();
function loadWeightsCached(filePath: string | undefined): EscortBrainRuntime | undefined {
    if (!filePath || filePath === 'heuristic') return undefined;
    try {
        const st = fs.statSync(filePath);
        const cached = weightsCache.get(filePath);
        if (cached && cached.mtimeMs === st.mtimeMs) return cached.rt;
        const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as EscortWeightsJson;
        const rt = loadEscortBrainWeights(raw);
        if (rt) {
            weightsCache.set(filePath, { mtimeMs: st.mtimeMs, rt });
            if (weightsCache.size > 24) {
                const oldest = weightsCache.keys().next().value;
                if (oldest) weightsCache.delete(oldest);
            }
        }
        return rt;
    } catch {
        return undefined;
    }
}

interface EpisodeStats {
    stepsRecorded: number;
    win: number;
    draw: number;
    flagshipSurvived: number;
    escortsAliveFrac: number;
    retreatDockedFrac: number;
    enemiesKilledFrac: number;
    dmgEnemy: number;
    dmgOrdered: number;
    dmgFriendly: number;
    friendlyFirePct: number;
    meanFlankAngleDeg: number;
    meanLeashViolation: number;
    meanWaypointErr: number;
    fireRate: number;
    coneFireRate: number;
    meanRew: number;
}

async function runSingleEpisode(
    gameData: MockGameData,
    params: {
        seed: number;
        durationSec: number;
        scenario: EscortScenario;
        weightsA?: EscortBrainRuntime;
        weightsB?: EscortBrainRuntime; // undefined => heuristic FollowAI
        deterministic: boolean;
        turnStd: number;
        bernTemp: number;
        tgtTemp: number;
        recordTraj: boolean;
        epIdBase: number;
    },
): Promise<{ stats: EpisodeStats; trajChunks: Float32Array[] }> {
    const rng = makeRng(params.seed);
    const world = new World(`escort-ep-${params.seed}`);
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
        BlastPlugin, BayFighterAIPlugin, CloakingPlugin,
    ]) {
        await world.addPlugin(plugin);
    }
    world.addSystem(FollowAI);
    world.addSystem(ShootAllWeaponsAI);
    world.addSystem(new System({
        name: 'EscortSyncHitbox',
        before: [CollisionSystem],
        args: [AnimationComponent, Optional(HitboxHullComponent), GameDataResource, GetEntity] as const,
        step(animation, existingHull, gd, ent) {
            if (existingHull || ent.components.has(ProjectileComponent)) return;
            const frame0 = gd.data.SpriteSheet.getCached(animation.images.baseImage.id)?.hulls[0];
            if (!frame0) return;
            ent.components.set(HitboxHullComponent, new CompositeHull(frame0.map(satPolygonFromConvexHull)));
        },
    }));

    const shipsByUuid = new Map<string, ShipMeta>();
    const sideAShips: ShipMeta[] = [];
    const sideBShips: ShipMeta[] = [];
    const sideAEscorts: ShipMeta[] = [];
    const sideBEscorts: ShipMeta[] = [];

    const time = world.resources.get(TimeResource)!;
    time.fixedDelta_ms = 50;
    time.time = 10_000;

    // Resolve attacker -> owning ship UUID (handles projectiles + bay fighters)
    const resolveRootShip = (srcUuid: string | undefined): ShipMeta | undefined => {
        if (!srcUuid) return undefined;
        const direct = shipsByUuid.get(srcUuid);
        if (direct) return direct;
        const ent = world.entities.get(srcUuid);
        const parent = ent?.components.get(SourceComponent);
        if (parent) return shipsByUuid.get(parent);
        return undefined;
    };

    // Real-ECS damage & kill listener (measures exact friendly fire & focus fire!)
    let totalFriendlyFireTeamA = 0;
    let totalEnemyDmgTeamA = 0;
    let totalOrderedDmgTeamA = 0;

    world.addSystem(new System({
        name: 'EscortDamageTracker',
        events: [AppliedDamageEvent],
        args: [AppliedDamageEvent, UUID] as const,
        step(ev, victimUuid) {
            const victim = shipsByUuid.get(victimUuid);
            if (!victim) return;
            const totalDmg = Math.max(0, ev.shield ?? 0) + Math.max(0, ev.armor ?? 0);
            if (totalDmg <= 0) return;
            const frac = totalDmg / Math.max(1, victim.maxHp);
            victim.dmgTaken += frac;
            const attacker = resolveRootShip(ev.damager);
            if (!attacker || attacker.uuid === victim.uuid) return;
            victim.recentAttackerUuid = attacker.uuid;
            victim.recentAttackedAt = time.time;
            if (attacker.side === victim.side) {
                // REAL FRIENDLY FIRE (ignore death-explosion blast splash when attacker is dead or exploding!)
                const attEnt = world.entities.get(attacker.uuid);
                if (!attacker.alive || !attEnt || attEnt.components.has(DestructionStartedComponent)) return;
                attacker.dmgDealtFriendly += frac;
                if (attacker.side === 0 && !attacker.isFlagship) {
                    totalFriendlyFireTeamA += totalDmg;
                }
            } else {
                attacker.dmgDealtEnemy += frac;
                if (attacker.side === 0 && !attacker.isFlagship) {
                    totalEnemyDmgTeamA += totalDmg;
                }
                if (attacker.orderedTargetUuid && victim.uuid === attacker.orderedTargetUuid) {
                    attacker.dmgDealtOrdered += frac;
                    if (attacker.side === 0 && !attacker.isFlagship) {
                        totalOrderedDmgTeamA += totalDmg;
                    }
                }
                // Check if victim was attacking attacker's flagship (peel/bodyguard credit!)
                const allyFlag = attacker.side === 0 ? sideAShips[0] : sideBShips[0];
                const victimTgt = world.entities.get(victim.uuid)?.components.get(TargetComponent)?.target;
                if (allyFlag && (victimTgt === allyFlag.uuid || allyFlag.recentAttackerUuid === victim.uuid)) {
                    attacker.dmgDealtPeel += frac;
                }
            }
        },
    }));

    world.addSystem(new System({
        name: 'EscortDeathTracker',
        events: [DeathEvent],
        args: [DeathEvent, UUID, Optional(LastAttackerComponent)] as const,
        step(_ev, victimUuid, lastAttacker) {
            const m = shipsByUuid.get(victimUuid);
            if (!m || !m.alive) return;
            m.alive = false;
            const killer = resolveRootShip(lastAttacker ?? m.recentAttackerUuid);
            if (killer && killer.side !== m.side) {
                killer.killsEnemy += 1;
                if (killer.orderedTargetUuid === m.uuid) {
                    killer.killsOrdered += 1;
                }
            }
        },
    }));

    // Choose bracket & fleet composition (60% mirrored fair squads, 40% realistic asymmetric fleets!)
    const bracketRoll = rng();
    const hullPool = bracketRoll < 0.30 ? LIGHT_HULLS : (bracketRoll < 0.72 ? MID_HULLS : HEAVY_HULLS);
    const nEscortsA = 2 + Math.floor(rng() * 3); // 2, 3, or 4 escorts per side
    const nEnemiesB = nEscortsA;
    const isAsymmetric = rng() < 0.40;
    const sharedFlagHull = pickFrom(FLAGSHIP_HULLS, rng);
    const sharedEscortHulls: string[] = [];
    for (let i = 0; i < nEscortsA; i++) {
        if (isAsymmetric) {
            // Realistic human fleet: heavy flagship + agile light/mid escorts, or mid flagship + heavy escorts
            sharedEscortHulls.push(pickFrom(i % 2 === 0 ? LIGHT_HULLS : MID_HULLS, rng));
        } else {
            sharedEscortHulls.push(pickFrom(hullPool, rng));
        }
    }

    const isRetreatScenario = params.scenario === 'fighting_retreat';
    // Optional realistic Sol Port Safe-Orbit zone in 35% of combat episodes — and ALWAYS at the destination hub in fighting_retreat!
    const hasSafePort = isRetreatScenario || rng() < 0.35;
    const safePortRadius = 380;
    const retreatDockRadius = 260;
    let safePortX = 1e9;
    let safePortY = 1e9;

    // Arena center well away from Sol star corona (r = 1400..3000)
    const arenaAng = rng() * Math.PI * 2;
    const arenaRad = 1_400 + rng() * 1_600;
    const cx = Math.cos(arenaAng) * arenaRad;
    const cy = Math.sin(arenaAng) * arenaRad;
    const sep = isRetreatScenario ? (220 + rng() * 160) : (520 + rng() * 320);
    const axisAng = rng() * Math.PI * 2;
    const ax = Math.cos(axisAng);
    const ay = Math.sin(axisAng);
    let retreatHubX = cx;
    let retreatHubY = cy;
    if (isRetreatScenario) {
        // Place destination Safe Hub 2,400..3,400u away (realistic 10-15s contested run home!)
        const hubDist = 2_400 + rng() * 1_000;
        const hubAng = axisAng + Math.PI + (rng() - 0.5) * 0.6;
        retreatHubX = clamp(cx + Math.cos(hubAng) * hubDist, -3_700, 3_700);
        retreatHubY = clamp(cy + Math.sin(hubAng) * hubDist, -3_700, 3_700);
        if (Math.hypot(retreatHubX, retreatHubY) < 950) {
            const rAng = Math.atan2(retreatHubY, retreatHubX);
            retreatHubX = Math.cos(rAng) * 1_100;
            retreatHubY = Math.sin(rAng) * 1_100;
        }
        safePortX = retreatHubX;
        safePortY = retreatHubY;
    } else if (hasSafePort) {
        // Place simulated inhabited Sol hub off to one flank (~720u from arena center)
        const pAng = axisAng + (rng() < 0.5 ? Math.PI / 2 : -Math.PI / 2);
        safePortX = cx + Math.cos(pAng) * 720;
        safePortY = cy + Math.sin(pAng) * 720;
    }

    const spawnShip = (
        side: 0 | 1,
        isFlagship: boolean,
        slotIdx: number,
        hullId: string,
        x: number,
        y: number,
        rot: number,
        brain: EscortBrainRuntime | undefined,
    ): ShipMeta => {
        const ship = gameData.data.Ship.getCached(hullId) ?? gameData.data.Ship.getCached('nova:133')!;
        const ent = makeNpc(ship);
        ent.components.delete(ChooseRandomTargetComponent);
        ent.components.delete(WanderComponent);
        const isRl = !isFlagship && Boolean(brain);
        const isHeuristicRetreater = isRetreatScenario && side === 0 && !isFlagship && !brain;
        if (isRl || isHeuristicRetreater) {
            ent.components.delete(FollowComponent);
            ent.components.delete(ShootAllWeaponsComponent);
        } else {
            ent.components.set(FollowComponent, undefined);
            ent.components.set(ShootAllWeaponsComponent, undefined);
        }
        const m = ent.components.get(MovementStateComponent)!;
        m.position = new Position(x, y);
        m.rotation = new Angle(rot);
        m.velocity = new Vector(0, 0);
        applyConquestBotHullAndOutfitsSync(ent, ship, undefined, gameData, {
            name: `s${side}_${isFlagship ? 'flag' : `esc${slotIdx}`}`,
            restoreHealth: true,
        });
        // In fighting_retreat, escorts start battle-worn (20%..70% HP) right after losing their flagship in melee!
        if (isRetreatScenario && side === 0 && !isFlagship) {
            const hpFrac = 0.20 + rng() * 0.50;
            const sh = ent.components.get(ShieldComponent);
            const ar = ent.components.get(ArmorComponent);
            if (sh) sh.current = Math.max(0, Math.round(sh.max * Math.max(0, hpFrac - 0.20)));
            if (ar) ar.current = Math.max(1, Math.round(ar.max * Math.min(1, hpFrac + 0.10)));
            // 35% of retreating escorts have a cloaking device so the policy masters defensive cloaking!
            if (rng() < 0.35 && !ent.components.has(CloakDeviceComponent)) {
                ent.components.set(CloakDeviceComponent, {
                    canCloak: true,
                    drainFuel: false,
                    drainShields: true,
                    fasterFade: true,
                    visibleOnRadar: false,
                    dropOnDamage: true,
                });
            }
        }
        ent.components.set(GovtComponent, { id: side === 0 ? 128 : 129 });
        ent.components.set(MultiplayerData, { owner: 'server' });
        const uid = `ship_${side}_${isFlagship ? 'flag' : `e${slotIdx}`}`;
        world.entities.set(uid, ent);

        const vitals = readEntityShipVitals(ent);
        const meta: ShipMeta = {
            uuid: uid,
            side,
            isFlagship,
            slotIdx,
            alive: true,
            retreatedSafely: false,
            maxHp: vitals.maxHp,
            prevHp: vitals.hpRatio,
            orderMode: 'defend',
            waypointX: x,
            waypointY: y,
            leashRadius: 540,
            isRl,
            brain,
            hGru: new Float32Array(brain?.gruDim ?? 64),
            dmgDealtEnemy: 0,
            dmgDealtOrdered: 0,
            dmgDealtPeel: 0,
            dmgDealtFriendly: 0,
            killsEnemy: 0,
            killsOrdered: 0,
            dmgTaken: 0,
            recentAttackedAt: -1e9,
        };
        shipsByUuid.set(uid, meta);
        if (side === 0) {
            sideAShips.push(meta);
            if (!isFlagship) sideAEscorts.push(meta);
        } else {
            sideBShips.push(meta);
            if (!isFlagship) sideBEscorts.push(meta);
        }
        return meta;
    };

    // Spawn Team A (Flagship + nEscortsA RL escorts) — exact mirrored hulls vs Team B!
    const flagAHull = sharedFlagHull;
    const flagAX = cx - ax * sep * 0.5;
    const flagAY = cy - ay * sep * 0.5;
    const faceB = Math.atan2(ax, -ay);
    const flagA = spawnShip(0, true, -1, flagAHull, flagAX, flagAY, faceB, undefined);
    if (isRetreatScenario) {
        // Flagship already destroyed — surviving escorts must fight their way home!
        flagA.alive = false;
        world.entities.delete(flagA.uuid);
    }
    const faceHub = Math.atan2(wrappedDelta(flagAX, retreatHubX), -wrappedDelta(flagAY, retreatHubY));
    for (let i = 0; i < nEscortsA; i++) {
        const hId = sharedEscortHulls[i]!;
        const lat = (i - (nEscortsA - 1) * 0.5) * 95;
        const lon = -90 - (i % 2) * 55;
        const ex = flagAX + lon * ax + lat * (-ay);
        const ey = flagAY + lon * ay + lat * ax;
        // In fighting_retreat, escorts just lost their flagship mid-brawl (facing the fight, NOT already lined up on the hub!)
        const spawnRot = isRetreatScenario ? (faceB + (rng() - 0.5) * 1.4) : (faceB + (rng() - 0.5) * 0.3);
        spawnShip(0, false, i, hId, ex, ey, spawnRot, params.weightsA);
    }

    // Spawn Team B (Enemy Flagship + nEnemiesB mirrored enemies / pursuers)
    const flagBHull = sharedFlagHull;
    const flagBX = cx + ax * sep * 0.5;
    const flagBY = cy + ay * sep * 0.5;
    const faceA = Math.atan2(-ax, ay);
    const flagB = spawnShip(1, true, -1, flagBHull, flagBX, flagBY, faceA, undefined);
    if (isRetreatScenario) {
        // Pursuing wolfpack: equal number + 1 fast interceptor cutting off the escape vector toward the hub!
        flagB.alive = false;
        world.entities.delete(flagB.uuid);
        const hubUx = Math.sin(faceHub);
        const hubUy = -Math.cos(faceHub);
        for (let i = 0; i < nEnemiesB + 1; i++) {
            const isBlocker = i === nEnemiesB;
            const hId = isBlocker ? pickFrom(LIGHT_HULLS, rng) : sharedEscortHulls[i]!;
            let ex: number;
            let ey: number;
            if (isBlocker) {
                // Fast interceptor cutting off the direct line toward the safe hub (~750u ahead of escorts!)
                const sideOff = (rng() < 0.5 ? 1 : -1) * (120 + rng() * 180);
                ex = flagAX + hubUx * (650 + rng() * 350) + (-hubUy) * sideOff;
                ey = flagAY + hubUy * (650 + rng() * 350) + hubUx * sideOff;
            } else {
                const lat = (i - (nEnemiesB - 1) * 0.5) * 110;
                const lon = -40 - (i % 2) * 55;
                ex = flagBX - lon * ax + lat * ay;
                ey = flagBY - lon * ay - lat * ax;
            }
            const rotToA = Math.atan2(wrappedDelta(ex, flagAX), -wrappedDelta(ey, flagAY));
            spawnShip(1, false, i, hId, ex, ey, rotToA, params.weightsB);
        }
    } else {
        for (let i = 0; i < nEnemiesB; i++) {
            const hId = sharedEscortHulls[i]!;
            const lat = (i - (nEnemiesB - 1) * 0.5) * 95;
            const lon = -90 - (i % 2) * 55;
            const ex = flagBX - lon * ax + lat * ay;
            const ey = flagBY - lon * ay - lat * ax;
            spawnShip(1, false, i, hId, ex, ey, faceA + (rng() - 0.5) * 0.3, params.weightsB);
        }
    }

    // Assign initial scenario orders to Side A (and Side B if RL)
    const pickAliveEnemyFor = (side: 0 | 1): string | undefined => {
        const opp = side === 0 ? sideBShips : sideAShips;
        const alive = opp.filter(s => s.alive && world.entities.has(s.uuid));
        if (alive.length === 0) return undefined;
        return pickFrom(alive, rng).uuid;
    };

    const assignOrders = (escorts: ShipMeta[], side: 0 | 1, sc: EscortScenario, isSwitch = false) => {
        const flag = side === 0 ? flagA : flagB;
        const fm = world.entities.get(flag.uuid)?.components.get(MovementStateComponent);
        const fx = fm?.position.x ?? cx;
        const fy = fm?.position.y ?? cy;
        const sharedTgt = pickAliveEnemyFor(side);

        for (let i = 0; i < escorts.length; i++) {
            const e = escorts[i]!;
            if (sc === 'fighting_retreat') {
                e.orderMode = 'retreat';
                e.orderedTargetUuid = undefined;
                e.waypointX = retreatHubX;
                e.waypointY = retreatHubY;
                e.leashRadius = 150;
            } else if (sc === 'attack_focus') {
                e.orderMode = 'attack';
                e.orderedTargetUuid = sharedTgt;
                e.leashRadius = 0;
            } else if (sc === 'defend_flagship') {
                e.orderMode = 'defend';
                e.orderedTargetUuid = undefined;
                e.leashRadius = 520;
            } else if (sc === 'rts_micro') {
                // Realistic RTS micro: split squad or switch whole squad between move / attack / defend!
                const r = rng();
                if (r < 0.36) {
                    e.orderMode = 'move';
                    e.orderedTargetUuid = undefined;
                    const wa = rng() * Math.PI * 2;
                    const wr = 320 + rng() * 480;
                    e.waypointX = clamp(fx + Math.cos(wa) * wr, -3400, 3400);
                    e.waypointY = clamp(fy + Math.sin(wa) * wr, -3400, 3400);
                    if (Math.hypot(e.waypointX, e.waypointY) < 750) {
                        e.waypointX += 850;
                    }
                    e.leashRadius = 120;
                } else if (r < 0.72) {
                    e.orderMode = 'attack';
                    e.orderedTargetUuid = isSwitch ? pickAliveEnemyFor(side) : sharedTgt;
                    e.leashRadius = 0;
                } else {
                    e.orderMode = 'defend';
                    e.orderedTargetUuid = undefined;
                    e.leashRadius = 520;
                }
            } else {
                // squad_vs_squad: mix attack_focus and defend_flagship
                if (i < Math.ceil(escorts.length / 2)) {
                    e.orderMode = 'attack';
                    e.orderedTargetUuid = sharedTgt;
                    e.leashRadius = 0;
                } else {
                    e.orderMode = 'defend';
                    e.orderedTargetUuid = undefined;
                    e.leashRadius = 560;
                }
            }
        }
    };

    assignOrders(sideAEscorts, 0, params.scenario, false);
    assignOrders(
        sideBEscorts,
        1,
        params.scenario === 'defend_flagship' || params.scenario === 'fighting_retreat'
            ? 'attack_focus'
            : 'squad_vs_squad',
        false,
    );

    // Pre-allocate per-escort trajectory buffers (stored per escort so GRU episodes stay contiguous!)
    const maxTicks = Math.max(100, Math.round(params.durationSec * 20));
    const perEscortBufs: Float32Array[] = params.recordTraj
        ? sideAEscorts.map(() => new Float32Array(maxTicks * ESCORT_REC_FLOATS))
        : [];
    const perEscortLens = new Int32Array(sideAEscorts.length);

    // Scratch buffers & per-tick caches (eliminates 4x redundant world.entities & weapon scans per tick!)
    const obsScratch = new Float32Array(ESCORT_OBS_DIM);
    const stateScratch = new Float32Array(ESCORT_STATE_DIM);
    const flOut = new Float32Array(ESCORT_ACT_DIM);
    const actTaken = new Float32Array(ESCORT_ACT_DIM);
    const tgtLogits = new Float32Array(ESCORT_TGT_DIM);
    const tgtMask = new Float32Array(ESCORT_TGT_DIM);
    interface CachedProj { x: number; y: number; vx: number; vy: number; side: number; }
    const tickProjs: CachedProj[] = [];
    const tickVitals = new Map<string, ReturnType<typeof readEntityShipVitals>>();
    const weaponProfileCache = new Map<string, ReturnType<typeof inspectEscortWeaponProfile>>();
    const getCachedVitals = (uid: string, ent: Entity) => {
        let v = tickVitals.get(uid);
        if (!v) {
            v = readEntityShipVitals(ent);
            tickVitals.set(uid, v);
        }
        return v;
    };
    const isPosInSafePort = (x: number, y: number): boolean => {
        if (!hasSafePort) return false;
        const dx = wrappedDelta(x, safePortX);
        const dy = wrappedDelta(y, safePortY);
        return dx * dx + dy * dy <= safePortRadius * safePortRadius;
    };

    // Episode metrics
    let flankAngleSum = 0;
    let flankAngleCnt = 0;
    let leashViolSum = 0;
    let leashViolCnt = 0;
    let wpErrSum = 0;
    let wpErrCnt = 0;
    let fireSteps = 0;
    let coneFireSteps = 0;
    let totalEvalSteps = 0;
    let totalRewSum = 0;

    // Pre-step cached per-escort obs/state/act/meta so we can credit rewards AFTER world.step()!
    interface PendingStep {
        escortIdx: number;
        meta: ShipMeta;
        obs: Float32Array;
        state: Float32Array;
        act: Float32Array;
        tgtIdx: number;
        tgtMask: Float32Array;
        anyAllyInCone: boolean;
        primarySafeOrbit: boolean;
        anchorDist: number;
        minFlankCos: number;
        primaryTargetDist: number;
        leadCos: number;
        orderMode: EscortPolicyOrderMode;
    }
    const pendingSteps: PendingStep[] = [];
    const prevAnchorDists = new Float32Array(sideAEscorts.length).fill(-1);
    const pendingObsPool = sideAEscorts.map(() => new Float32Array(ESCORT_OBS_DIM));
    const pendingStatePool = sideAEscorts.map(() => new Float32Array(ESCORT_STATE_DIM));
    const pendingActPool = sideAEscorts.map(() => new Float32Array(ESCORT_ACT_DIM));
    const pendingMaskPool = sideAEscorts.map(() => new Float32Array(ESCORT_TGT_DIM));

    const buildGlobalSquadExtra = (side: 0 | 1, extraOut: Float32Array, extraOff: number, tick: number) => {
        extraOut.fill(0, extraOff, extraOff + ESCORT_GLOBAL_EXTRA_DIM);
        const allies = side === 0 ? sideAShips : sideBShips;
        const enemies = side === 0 ? sideBShips : sideAShips;
        const flag = allies[0]!;
        const fm = world.entities.get(flag.uuid)?.components.get(MovementStateComponent);
        const fx = fm?.position.x ?? cx;
        const fy = fm?.position.y ?? cy;
        const fvx = fm?.velocity.x ?? 0;
        const fvy = fm?.velocity.y ?? 0;
        const fEnt = world.entities.get(flag.uuid);
        const fVit = fEnt && flag.alive ? readEntityShipVitals(fEnt) : { hpRatio: 0, combatPower: 0 };

        let o = extraOff;
        extraOut[o++] = flag.alive ? 1 : 0;
        extraOut[o++] = clamp(fvx / 500, -1.5, 1.5);
        extraOut[o++] = clamp(fvy / 500, -1.5, 1.5);
        extraOut[o++] = fVit.hpRatio;
        extraOut[o++] = time.time - flag.recentAttackedAt < 2500 ? 1 : 0;
        extraOut[o++] = clamp(Math.hypot(fx, fy) / 4500, 0, 1.5);

        let allyAlive = flag.alive ? 1 : 0;
        let allyHpSum = fVit.hpRatio;
        const myEscorts = side === 0 ? sideAEscorts : sideBEscorts;
        for (let i = 0; i < 4; i++) {
            const e = myEscorts[i];
            if (e && e.alive) {
                const ent = world.entities.get(e.uuid);
                const mv = ent?.components.get(MovementStateComponent);
                if (ent && mv) {
                    const vit = readEntityShipVitals(ent);
                    allyAlive++;
                    allyHpSum += vit.hpRatio;
                    extraOut[o + 0] = 1;
                    extraOut[o + 1] = clamp(wrappedDelta(fx, mv.position.x) / 1200, -1.5, 1.5);
                    extraOut[o + 2] = clamp(wrappedDelta(fy, mv.position.y) / 1200, -1.5, 1.5);
                    extraOut[o + 3] = vit.hpRatio;
                    extraOut[o + 4] = time.time - e.recentAttackedAt < 2000 ? 1 : 0;
                    extraOut[o + 5] = e.orderMode === 'attack' ? 1 : (e.orderMode === 'move' ? -1 : 0);
                    extraOut[o + 6] = clamp(Math.hypot(mv.velocity.x, mv.velocity.y) / 500, 0, 1.5);
                }
            }
            o += 7;
        }

        let enAlive = 0;
        let enHpSum = 0;
        for (let i = 0; i < 4; i++) {
            const en = enemies[i];
            if (en && en.alive) {
                const ent = world.entities.get(en.uuid);
                const mv = ent?.components.get(MovementStateComponent);
                if (ent && mv) {
                    const vit = readEntityShipVitals(ent);
                    enAlive++;
                    enHpSum += vit.hpRatio;
                    extraOut[o + 0] = 1;
                    extraOut[o + 1] = clamp(wrappedDelta(fx, mv.position.x) / 1200, -1.5, 1.5);
                    extraOut[o + 2] = clamp(wrappedDelta(fy, mv.position.y) / 1200, -1.5, 1.5);
                    extraOut[o + 3] = vit.hpRatio;
                    extraOut[o + 4] = clamp(vit.combatPower / 15, 0, 2);
                    extraOut[o + 5] = myEscorts[0]?.orderedTargetUuid === en.uuid ? 1 : 0;
                    extraOut[o + 6] = ent.components.get(TargetComponent)?.target === flag.uuid ? 1 : 0;
                }
            }
            o += 7;
        }

        extraOut[o++] = allyAlive / Math.max(1, allies.length);
        extraOut[o++] = enAlive / Math.max(1, enemies.length);
        extraOut[o++] = allyHpSum / Math.max(1, allies.length);
        extraOut[o++] = enHpSum / Math.max(1, enemies.length);
        extraOut[o++] = clamp((allyHpSum - enHpSum) / 4, -1.5, 1.5);
        extraOut[o++] = clamp(totalFriendlyFireTeamA / 500, 0, 2);
        extraOut[o++] = 1 - tick / maxTicks;
        extraOut[o++] = params.scenario === 'attack_focus'
            ? 0
            : (params.scenario === 'defend_flagship'
                ? 0.25
                : (params.scenario === 'rts_micro'
                    ? 0.50
                    : (params.scenario === 'squad_vs_squad' ? 0.75 : 1.0)));
    };

    const stepRlEscort = (meta: ShipMeta, escortIdx: number, tick: number, record: boolean) => {
        if (!meta.alive || !meta.brain) return;
        const ent = world.entities.get(meta.uuid);
        if (!ent) {
            meta.alive = false;
            return;
        }
        if (meta.orderMode === 'hold') {
            stopEscortCompletely(ent);
            return;
        }
        const mov = ent.components.get(MovementStateComponent);
        const phys = ent.components.get(MovementPhysicsComponent);
        if (!mov || !phys) return;

        const alliesList = meta.side === 0 ? sideAShips : sideBShips;
        const enemiesList = meta.side === 0 ? sideBShips : sideAShips;
        const flag = alliesList[0]!;
        const flagEnt = world.entities.get(flag.uuid);
        const flagMov = flagEnt?.components.get(MovementStateComponent);
        const flagVit = flagEnt && flag.alive ? readEntityShipVitals(flagEnt) : { hpRatio: 0 };

        // Refresh dead ordered target in attack mode
        if (meta.orderMode === 'attack' && (!meta.orderedTargetUuid || !shipsByUuid.get(meta.orderedTargetUuid)?.alive)) {
            meta.orderedTargetUuid = pickAliveEnemyFor(meta.side);
        }

        // Gather top-4 enemies (ordered target ALWAYS slot 0 if alive!)
        const enCands: EscortEnemyCandidate[] = [];
        for (const en of enemiesList) {
            if (!en.alive) continue;
            const eEnt = world.entities.get(en.uuid);
            const eMov = eEnt?.components.get(MovementStateComponent);
            if (!eEnt || !eMov) continue;
            const eVit = getCachedVitals(en.uuid, eEnt);
            const eTgt = eEnt.components.get(TargetComponent)?.target;
            enCands.push({
                uuid: en.uuid,
                x: eMov.position.x,
                y: eMov.position.y,
                vx: eMov.velocity.x,
                vy: eMov.velocity.y,
                angle: eMov.rotation.angle,
                hpRatio: eVit.hpRatio,
                combatPower: eVit.combatPower,
                isOrderedTarget: meta.orderedTargetUuid === en.uuid,
                isAttackingFlagship: eTgt === flag.uuid || flag.recentAttackerUuid === en.uuid,
                inSafeOrbit: isPosInSafePort(eMov.position.x, eMov.position.y),
            });
        }
        enCands.sort((a, b) => {
            if (a.isOrderedTarget !== b.isOrderedTarget) return a.isOrderedTarget ? -1 : 1;
            const da = Math.hypot(wrappedDelta(mov.position.x, a.x), wrappedDelta(mov.position.y, a.y));
            const db = Math.hypot(wrappedDelta(mov.position.x, b.x), wrappedDelta(mov.position.y, b.y));
            if (meta.orderMode === 'defend' && a.isAttackingFlagship !== b.isAttackingFlagship) {
                return a.isAttackingFlagship ? -1 : 1;
            }
            return da - db;
        });

        // Gather top-4 allies (flagship ALWAYS slot 0 if alive, then nearest friendly escorts)
        const alCands: EscortAllyCandidate[] = [];
        for (const al of alliesList) {
            if (!al.alive || al.uuid === meta.uuid) continue;
            const aEnt = world.entities.get(al.uuid);
            const aMov = aEnt?.components.get(MovementStateComponent);
            if (!aEnt || !aMov) continue;
            const aVit = getCachedVitals(al.uuid, aEnt);
            alCands.push({
                uuid: al.uuid,
                x: aMov.position.x,
                y: aMov.position.y,
                vx: aMov.velocity.x,
                vy: aMov.velocity.y,
                hpRatio: aVit.hpRatio,
                isFlagship: al.isFlagship,
            });
        }
        alCands.sort((a, b) => {
            if (a.isFlagship !== b.isFlagship) return a.isFlagship ? -1 : 1;
            const da = Math.hypot(wrappedDelta(mov.position.x, a.x), wrappedDelta(mov.position.y, a.y));
            const db = Math.hypot(wrappedDelta(mov.position.x, b.x), wrappedDelta(mov.position.y, b.y));
            return da - db;
        });

        // Gather top-4 incoming hostile projectiles from per-tick cached list (zero world.entities rescan!)
        const projCands: Array<EscortProjCandidate & { ttc: number }> = [];
        for (let pi = 0; pi < tickProjs.length; pi++) {
            const pr = tickProjs[pi]!;
            if (pr.side === meta.side) continue;
            const dx = wrappedDelta(mov.position.x, pr.x);
            const dy = wrappedDelta(mov.position.y, pr.y);
            const dSq = dx * dx + dy * dy;
            if (dSq > 650 * 650) continue;
            const rvx = pr.vx - mov.velocity.x;
            const rvy = pr.vy - mov.velocity.y;
            const dot = dx * rvx + dy * rvy;
            if (dot >= 0) continue; // moving away
            const rvSq = rvx * rvx + rvy * rvy;
            const ttc = rvSq > 1 ? -dot / rvSq : 2.5;
            if (ttc > 2.2) continue;
            projCands.push({ x: pr.x, y: pr.y, vx: pr.vx, vy: pr.vy, ttc });
        }
        projCands.sort((a, b) => a.ttc - b.ttc);

        const vitals = getCachedVitals(meta.uuid, ent);
        let wProf = weaponProfileCache.get(meta.uuid);
        if (!wProf) {
            wProf = inspectEscortWeaponProfile(ent.components.get(WeaponsStateComponent), gameData);
            weaponProfileCache.set(meta.uuid, wProf);
        }
        const cloakDevice = ent.components.get(CloakDeviceComponent);
        const cloakState = ent.components.get(CloakStateComponent);
        const anchorX = (meta.orderMode === 'move' || meta.orderMode === 'retreat')
            ? meta.waypointX
            : (flagMov?.position.x ?? mov.position.x);
        const anchorY = (meta.orderMode === 'move' || meta.orderMode === 'retreat')
            ? meta.waypointY
            : (flagMov?.position.y ?? mov.position.y);

        const obsMeta = buildEscortObservation({
            selfX: mov.position.x,
            selfY: mov.position.y,
            selfVx: mov.velocity.x,
            selfVy: mov.velocity.y,
            selfAngle: mov.rotation.angle,
            maxVel: phys.maxVelocity,
            turnRate: phys.turnRate,
            accel: phys.acceleration,
            shieldRatio: vitals.shieldRatio,
            armorRatio: vitals.armorRatio,
            ionRatio: vitals.ionRatio,
            fuelRatio: 1,
            maxHp: vitals.maxHp,
            combatPower: vitals.combatPower,
            priReady: wProf.priReady,
            secReady: wProf.secReady,
            hasSecAmmo: wProf.hasSecAmmo,
            priSpeed: wProf.priSpeed,
            priRange: wProf.priRange,
            secRange: wProf.secRange,
            hasTurret: wProf.hasTurret,
            hasBeam: wProf.hasBeam,
            hasGuided: wProf.hasGuided,
            hasBay: wProf.hasBay,
            hasCloak: Boolean(cloakDevice?.canCloak),
            isCloaked: Boolean(cloakState?.cloaked),
            orderMode: meta.orderMode,
            anchorX,
            anchorY,
            leashRadius: meta.leashRadius,
            flagshipVx: flagMov?.velocity.x ?? 0,
            flagshipVy: flagMov?.velocity.y ?? 0,
            flagshipHpRatio: flagVit.hpRatio,
            flagshipUnderAttack: time.time - flag.recentAttackedAt < 2500,
            enemies: enCands,
            allies: alCands,
            projectiles: projCands,
        }, obsScratch);

        // Evaluate Pure-BitNet AttnRes + GRU policy in WASM SIMD128!
        evalEscortPolicy(obsScratch, flOut, tgtLogits, meta.brain, meta.hGru);

        // Sample or argmax actions
        if (params.deterministic) {
            actTaken[0] = clamp(flOut[0]!, -1, 1);
            actTaken[1] = flOut[1]! >= 0.5 ? 1 : 0;
            actTaken[2] = flOut[2]! >= 0.5 ? 1 : 0;
            actTaken[3] = flOut[3]! >= 0.5 ? 1 : 0;
            actTaken[4] = flOut[4]! >= 0.5 ? 1 : 0;
            actTaken[5] = flOut[5]! >= 0.5 ? 1 : 0;
        } else {
            actTaken[0] = clamp(flOut[0]! + randn(rng) * params.turnStd, -1, 1);
            const sampleBern = (p: number) => {
                const eps = 1e-5;
                const cp = clamp(p, eps, 1 - eps);
                const logit = Math.log(cp / (1 - cp)) / Math.max(0.1, params.bernTemp);
                const tp = 1 / (1 + Math.exp(-logit));
                return rng() < tp ? 1 : 0;
            };
            actTaken[1] = sampleBern(flOut[1]!);
            actTaken[2] = sampleBern(flOut[2]!);
            actTaken[3] = sampleBern(flOut[3]!);
            actTaken[4] = sampleBern(flOut[4]!);
            actTaken[5] = sampleBern(flOut[5]!);
        }

        // Target pointer selection (strictly locked to Slot 0 when explicit orderedTarget exists!)
        tgtMask.fill(0);
        let validCount = 0;
        for (let k = 0; k < ESCORT_MAX_ENEMIES; k++) {
            if (obsMeta.enemyUuids[k] && !obsMeta.enemySafeOrbit[k]) {
                tgtMask[k] = 1;
                validCount++;
            }
        }
        let chosenTgtIdx = 0;
        if (meta.orderMode === 'attack' && meta.orderedTargetUuid && obsMeta.enemyUuids[0] === meta.orderedTargetUuid) {
            chosenTgtIdx = 0;
            tgtMask[0] = 1;
            tgtMask[1] = 0;
            tgtMask[2] = 0;
            tgtMask[3] = 0;
        } else if (validCount > 0) {
            if (params.deterministic) {
                let bestV = -1e30;
                for (let k = 0; k < ESCORT_MAX_ENEMIES; k++) {
                    if (tgtMask[k]! > 0.5 && tgtLogits[k]! > bestV) {
                        bestV = tgtLogits[k]!;
                        chosenTgtIdx = k;
                    }
                }
            } else {
                const invT = 1 / Math.max(0.1, params.tgtTemp);
                let maxL = -1e30;
                for (let k = 0; k < ESCORT_MAX_ENEMIES; k++) {
                    if (tgtMask[k]! > 0.5 && tgtLogits[k]! * invT > maxL) maxL = tgtLogits[k]! * invT;
                }
                let sumE = 0;
                const probs = [0, 0, 0, 0];
                for (let k = 0; k < ESCORT_MAX_ENEMIES; k++) {
                    if (tgtMask[k]! > 0.5) {
                        const e = Math.exp(tgtLogits[k]! * invT - maxL);
                        probs[k] = e;
                        sumE += e;
                    }
                }
                let r = rng() * sumE;
                for (let k = 0; k < ESCORT_MAX_ENEMIES; k++) {
                    if (tgtMask[k]! <= 0.5) continue;
                    r -= probs[k]!;
                    if (r <= 0) {
                        chosenTgtIdx = k;
                        break;
                    }
                }
            }
        }
        const chosenUuid = obsMeta.enemyUuids[chosenTgtIdx];
        ent.components.set(TargetComponent, { target: chosenUuid });

        const selfInSafePort = isPosInSafePort(mov.position.x, mov.position.y);
        applyEscortPolicyControls(ent, mov, phys, actTaken, {
            fireBlocked: selfInSafePort || Boolean(obsMeta.enemySafeOrbit[chosenTgtIdx]),
            allowCloak: true,
            gameData,
            targetUuid: chosenUuid,
            nowMs: time.time,
            turnThreshold: 0.05,
            thrustThreshold: 0.5,
            brakeThreshold: 0.5,
            priThreshold: 0.5,
            secThreshold: 0.5,
            cloakThreshold: 0.5,
        });

        if (meta.side === 0) {
            totalEvalSteps++;
            const firing = actTaken[3]! > 0.5 || actTaken[4]! > 0.5;
            if (firing) {
                fireSteps++;
                if (obsMeta.anyAllyInFireCone) coneFireSteps++;
            }
            if (meta.orderMode === 'defend') {
                leashViolSum += Math.max(0, obsMeta.anchorDist - meta.leashRadius);
                leashViolCnt++;
            } else if (meta.orderMode === 'move') {
                wpErrSum += obsMeta.anchorDist;
                wpErrCnt++;
            }
            if (alCands.some(a => !a.isFlagship) && obsMeta.primaryTargetDist < 850) {
                flankAngleSum += Math.acos(clamp(obsMeta.minFlankCos, -1, 1)) * (180 / Math.PI);
                flankAngleCnt++;
            }
        }

        if (record && meta.side === 0) {
            const pObs = pendingObsPool[escortIdx]!;
            const pState = pendingStatePool[escortIdx]!;
            const pAct = pendingActPool[escortIdx]!;
            const pMask = pendingMaskPool[escortIdx]!;
            pObs.set(obsScratch);
            pState.set(obsScratch, 0);
            buildGlobalSquadExtra(0, pState, ESCORT_OBS_DIM, tick);
            pAct.set(actTaken);
            pMask.set(tgtMask);
            pendingSteps.push({
                escortIdx,
                meta,
                obs: pObs,
                state: pState,
                act: pAct,
                tgtIdx: chosenTgtIdx,
                tgtMask: pMask,
                anyAllyInCone: obsMeta.anyAllyInFireCone,
                primarySafeOrbit: selfInSafePort || Boolean(obsMeta.enemySafeOrbit[chosenTgtIdx]),
                anchorDist: obsMeta.anchorDist,
                minFlankCos: obsMeta.minFlankCos,
                primaryTargetDist: obsMeta.primaryTargetDist,
                leadCos: obsScratch[38 + 6]!,
                orderMode: meta.orderMode,
            });
        }
    };

    // Main 20 Hz simulation loop
    let finishedEarly = false;
    for (let tick = 0; tick < maxTicks; tick++) {
        // Mid-episode RTS order switch every ~14s in `rts_micro`
        if (params.scenario === 'rts_micro' && tick > 0 && tick % 280 === 0) {
            assignOrders(sideAEscorts, 0, 'rts_micro', true);
        }

        // Update non-RL flagship & heuristic ship targets every 10 ticks
        if (tick % 10 === 0) {
            const aliveA = sideAShips.filter(s => s.alive && world.entities.has(s.uuid));
            const aliveB = sideBShips.filter(s => s.alive && world.entities.has(s.uuid));
            if (aliveA.length === 0 || aliveB.length === 0) {
                finishedEarly = true;
                break;
            }
            // Flagship A: in defend_flagship, evade/kite slightly while fighting; otherwise fight nearest
            if (flagA.alive) {
                const fEnt = world.entities.get(flagA.uuid);
                const fTgt = fEnt?.components.get(TargetComponent);
                if (fTgt && (!fTgt.target || !shipsByUuid.get(fTgt.target)?.alive)) {
                    fTgt.target = aliveB[0]!.uuid;
                }
            }
            // Side B heuristic ships: in defend_flagship, raiders start hunting Flagship A,
            // BUT if an escort damages them recently (within 3s) they turn to fight the escort (real peel/aggro)!
            for (const b of sideBShips) {
                if (!b.alive || b.isRl) continue;
                const bEnt = world.entities.get(b.uuid);
                const bTgt = bEnt?.components.get(TargetComponent);
                if (!bTgt) continue;
                if (params.scenario === 'defend_flagship') {
                    const recentAtt = b.recentAttackerUuid && time.time - b.recentAttackedAt < 3000
                        ? shipsByUuid.get(b.recentAttackerUuid)
                        : undefined;
                    if (recentAtt && recentAtt.alive && recentAtt.side === 0 && !recentAtt.isFlagship) {
                        bTgt.target = recentAtt.uuid;
                    } else if (flagA.alive) {
                        bTgt.target = flagA.uuid;
                    } else {
                        bTgt.target = pickFrom(aliveA, rng).uuid;
                    }
                } else if (!bTgt.target || !shipsByUuid.get(bTgt.target)?.alive) {
                    bTgt.target = pickFrom(aliveA, rng).uuid;
                }
            }
            // Side A heuristic escorts (when weightsA is undefined = heuristic baseline eval!)
            for (const e of sideAEscorts) {
                if (!e.alive || e.isRl) continue;
                const eEnt = world.entities.get(e.uuid);
                const eTgt = eEnt?.components.get(TargetComponent);
                if (!eTgt) continue;
                if (e.orderMode === 'attack' && e.orderedTargetUuid && shipsByUuid.get(e.orderedTargetUuid)?.alive) {
                    eTgt.target = e.orderedTargetUuid;
                } else if (!eTgt.target || !shipsByUuid.get(eTgt.target)?.alive) {
                    eTgt.target = aliveB[0]!.uuid;
                }
            }
        }

        // Reset per-tick deltas & build once-per-tick projectile + vitals caches!
        tickVitals.clear();
        tickProjs.length = 0;
        for (const [, pEnt] of world.entities) {
            if (!pEnt.components.has(ProjectileComponent)) continue;
            const pm = pEnt.components.get(MovementStateComponent);
            if (!pm) continue;
            const srcMeta = resolveRootShip(pEnt.components.get(SourceComponent));
            tickProjs.push({
                x: pm.position.x,
                y: pm.position.y,
                vx: pm.velocity.x,
                vy: pm.velocity.y,
                side: srcMeta ? srcMeta.side : -1,
            });
        }
        for (const m of shipsByUuid.values()) {
            m.dmgDealtEnemy = 0;
            m.dmgDealtOrdered = 0;
            m.dmgDealtPeel = 0;
            m.dmgDealtFriendly = 0;
            m.killsEnemy = 0;
            m.killsOrdered = 0;
            m.dmgTaken = 0;
        }
        // Human-like kiting flagship when wounded (hp < 0.50): steer away from nearest enemy instead of suiciding!
        if (flagA.alive && params.scenario === 'defend_flagship') {
            const fEnt = world.entities.get(flagA.uuid);
            const fMov = fEnt?.components.get(MovementStateComponent);
            if (fEnt && fMov && getCachedVitals(flagA.uuid, fEnt).hpRatio < 0.55) {
                let nearEx = cx, nearEy = cy, nearD = 1e9;
                for (const b of sideBShips) {
                    if (!b.alive) continue;
                    const bm = world.entities.get(b.uuid)?.components.get(MovementStateComponent);
                    if (!bm) continue;
                    const d = Math.hypot(wrappedDelta(fMov.position.x, bm.position.x), wrappedDelta(fMov.position.y, bm.position.y));
                    if (d < nearD) { nearD = d; nearEx = bm.position.x; nearEy = bm.position.y; }
                }
                const awayX = wrappedDelta(nearEx, fMov.position.x);
                const awayY = wrappedDelta(nearEy, fMov.position.y);
                fMov.turnTo = new Angle(Math.atan2(awayX, -awayY));
                fMov.accelerating = 1;
                fMov.turnBack = false;
            }
        }

        pendingSteps.length = 0;
        for (let i = 0; i < sideAEscorts.length; i++) {
            const e = sideAEscorts[i]!;
            if (isRetreatScenario && !e.isRl && e.alive) {
                // Apples-to-apples Heuristic baseline in fighting_retreat: straight-line sprint home, weapons off!
                const ent = world.entities.get(e.uuid);
                const mv = ent?.components.get(MovementStateComponent);
                const ph = ent?.components.get(MovementPhysicsComponent);
                if (mv && ph) {
                    steerTowardPoint(mv, new Position(e.waypointX, e.waypointY), ph, { tolerance: 25, stopTurnWhenIdle: false });
                }
            } else {
                stepRlEscort(e, i, tick, params.recordTraj);
            }
        }
        for (let i = 0; i < sideBEscorts.length; i++) {
            stepRlEscort(sideBEscorts[i]!, i, tick, false);
        }

        // Step real NovaJS physics!
        time.time += 50;
        world.step();

        // In fighting_retreat, check if any surviving Team A escort reached safe-hub dock radius!
        const dockedThisTick = new Set<string>();
        if (isRetreatScenario) {
            for (const e of sideAEscorts) {
                if (!e.alive || e.retreatedSafely) continue;
                const ent = world.entities.get(e.uuid);
                const mv = ent?.components.get(MovementStateComponent);
                if (!ent || !mv) continue;
                const dHub = Math.hypot(
                    wrappedDelta(mv.position.x, retreatHubX),
                    wrappedDelta(mv.position.y, retreatHubY),
                );
                if (dHub <= retreatDockRadius) {
                    e.retreatedSafely = true;
                    e.alive = false;
                    dockedThisTick.add(e.uuid);
                    world.entities.delete(e.uuid);
                }
            }
        }

        // Check survival after step
        const aliveA = sideAShips.filter(s => s.alive && world.entities.has(s.uuid));
        const aliveB = sideBShips.filter(s => s.alive && world.entities.has(s.uuid));
        const isLastTick = tick === maxTicks - 1 || aliveA.length === 0 || aliveB.length === 0;
        const teamAWon = aliveB.length === 0 && aliveA.length > 0;
        const teamALost = aliveA.length === 0 && aliveB.length > 0;
        const safeDockedCount = sideAEscorts.reduce((acc, s) => acc + (s.retreatedSafely ? 1 : 0), 0);

        // Compute dense + cooperative + anti-friendly-fire rewards & flush to per-escort buffers
        const flagADmgThisTick = flagA.dmgTaken;
        for (let p = 0; p < pendingSteps.length; p++) {
            const ps = pendingSteps[p]!;
            const m = ps.meta;
            const justDocked = dockedThisTick.has(m.uuid);
            const diedThisTick = !m.alive && !m.retreatedSafely;
            let rew = 0;

            if (ps.orderMode === 'retreat') {
                // FIGHTING RETREAT: reach safe hub alive while dodging, cloaking, and covering wounded squadmates!
                const prevAD = prevAnchorDists[ps.escortIdx]!;
                const deltaAnchor = prevAD >= 0 ? (prevAD - ps.anchorDist) : 0;
                prevAnchorDists[ps.escortIdx] = ps.anchorDist;

                rew += 0.095 * clamp(deltaAnchor / 20, -1.5, 1.5);
                if (deltaAnchor > 0) {
                    rew += 0.015 * clamp(ps.obs[27]!, 0, 1); // nose aligned toward hub while closing!
                }
                rew -= 0.008 * clamp((ps.anchorDist - retreatDockRadius) / 1500, 0, 1.5);
                // Defensive covering/turret fire rewarded ONLY while still closing or holding distance (never turning back to brawl!)
                if (deltaAnchor >= -2) {
                    rew += m.dmgDealtEnemy * 0.45;
                    rew += m.killsEnemy * 0.65;
                }
                rew -= m.dmgTaken * 1.25;
                if (diedThisTick) rew -= 1.80;
                if (justDocked) rew += 3.50;

                const ent = world.entities.get(m.uuid);
                if (ent?.components.get(CloakStateComponent)?.cloaked && deltaAnchor > 2) {
                    rew += 0.012;
                }
                if (m.dmgDealtFriendly > 0) rew -= m.dmgDealtFriendly * 3.00;
                const fired = ps.act[3]! > 0.5 || ps.act[4]! > 0.5;
                if (fired && ps.anyAllyInCone) rew -= 0.015;
                if (fired && ps.primarySafeOrbit) rew -= 0.06;
                if (fired && ps.primaryTargetDist > 1050) rew -= 0.002;
                const mv = ent?.components.get(MovementStateComponent);
                if (mv) {
                    const rOrigin = Math.hypot(mv.position.x, mv.position.y);
                    if (rOrigin < MEGA_STAR_CORONA_RADIUS || rOrigin > MEGA_SAFE_RADIUS) {
                        rew -= 0.05;
                    }
                }
                if (isLastTick) {
                    rew += 2.00 * (safeDockedCount / Math.max(1, sideAEscorts.length));
                }
            } else {
                // 1. Core combat damage & kills (strong offensive incentive prevents pacifist fire collapse!)
                rew += m.dmgDealtEnemy * 2.20;
                rew += m.killsEnemy * 2.50;
                rew -= m.dmgTaken * 0.90;
                if (diedThisTick) rew -= 1.50;

                // 2. ANTI-FRIENDLY-FIRE (balanced discipline against shooting flagship or wingmates without suppressing combat!)
                if (m.dmgDealtFriendly > 0) {
                    rew -= m.dmgDealtFriendly * 3.00;
                }
                const fired = ps.act[3]! > 0.5 || ps.act[4]! > 0.5;
                if (fired && ps.anyAllyInCone) {
                    rew -= 0.015; // Clean 360-deg turret + forward-gun + splash ceasefire when ally is in line of fire
                }
                if (fired && ps.primarySafeOrbit) {
                    rew -= 0.06; // Zero Sol Port Sentry aggro: never fire inside/into safe-orbit perimeters!
                }
                if (fired && ps.primaryTargetDist > 1050) {
                    rew -= 0.002;
                }

                // 3. Order-conditioned rewards
                const prevAD = prevAnchorDists[ps.escortIdx]!;
                const deltaAnchor = prevAD >= 0 ? (prevAD - ps.anchorDist) : 0;
                prevAnchorDists[ps.escortIdx] = ps.anchorDist;

                if (ps.orderMode === 'attack') {
                    // Focus fire on ordered target + pincer flanking + crisp lead-aim shaping!
                    rew += m.dmgDealtOrdered * 2.00;
                    rew += m.killsOrdered * 1.80;
                    if (!ps.anyAllyInCone && ps.primaryTargetDist < 850 && ps.leadCos > 0.85) {
                        rew += 0.004 * (ps.leadCos - 0.85) / 0.15;
                    }
                    if (ps.primaryTargetDist < 750 && ps.minFlankCos < 0.707) {
                        rew += 0.006 * (0.707 - ps.minFlankCos);
                    }
                    if (ps.primaryTargetDist > 680) {
                        rew -= 0.002 * clamp((ps.primaryTargetDist - 680) / 800, 0, 1);
                    }
                } else if (ps.orderMode === 'defend') {
                    // Peel attackers off flagship + stay within leash!
                    rew += m.dmgDealtPeel * 1.80;
                    rew -= flagADmgThisTick * 0.55;
                    if (ps.anchorDist > m.leashRadius) {
                        rew -= 0.015 * clamp((ps.anchorDist - m.leashRadius) / 400, 0, 2);
                        rew += 0.008 * clamp(deltaAnchor / 20, -1, 1);
                    } else {
                        rew += 0.002;
                    }
                } else if (ps.orderMode === 'move') {
                    // Strong waypoint progress + crisp arrival & station-keeping!
                    if (ps.anchorDist < 120) {
                        rew += 0.025;
                    } else {
                        rew += 0.018 * clamp(deltaAnchor / 20, -1, 1);
                        rew -= 0.012 * clamp((ps.anchorDist - 120) / 800, 0, 2);
                    }
                }

                // 4. Sol Star corona & perimeter safety
                const ent = world.entities.get(m.uuid);
                const mv = ent?.components.get(MovementStateComponent);
                if (mv) {
                    const rOrigin = Math.hypot(mv.position.x, mv.position.y);
                    if (rOrigin < MEGA_STAR_CORONA_RADIUS || rOrigin > MEGA_SAFE_RADIUS) {
                        rew -= 0.05;
                    }
                }

                // 5. Team terminal outcome bonus (shared cooperative reward!)
                if (isLastTick) {
                    if (teamAWon) rew += 2.40;
                    else if (teamALost) rew -= 1.80;
                    if (params.scenario === 'defend_flagship' && flagA.alive) {
                        rew += 1.40;
                    }
                }
            }

            totalRewSum += rew;

            if (params.recordTraj) {
                const buf = perEscortBufs[ps.escortIdx]!;
                const len = perEscortLens[ps.escortIdx]!;
                if (len < maxTicks) {
                    const off = len * ESCORT_REC_FLOATS;
                    buf.set(ps.obs, off);
                    buf.set(ps.state, off + ESCORT_OBS_DIM);
                    buf.set(ps.act, off + ESCORT_OBS_DIM + ESCORT_STATE_DIM);
                    const tail = off + ESCORT_OBS_DIM + ESCORT_STATE_DIM + ESCORT_ACT_DIM;
                    buf[tail + 0] = ps.tgtIdx;
                    buf[tail + 1] = ps.tgtMask[0]!;
                    buf[tail + 2] = ps.tgtMask[1]!;
                    buf[tail + 3] = ps.tgtMask[2]!;
                    buf[tail + 4] = ps.tgtMask[3]!;
                    buf[tail + 5] = rew;
                    buf[tail + 6] = (isLastTick || !m.alive || justDocked) ? 1 : 0;
                    buf[tail + 7] = params.epIdBase + ps.escortIdx;
                    perEscortLens[ps.escortIdx] = len + 1;
                }
            }
        }

        if (isLastTick) {
            finishedEarly = true;
            break;
        }
    }
    void finishedEarly;

    const aliveAEnd = sideAShips.filter(s => s.alive && world.entities.has(s.uuid));
    const aliveBEnd = sideBShips.filter(s => s.alive && world.entities.has(s.uuid));
    const hpSum = (list: ShipMeta[]) => list.reduce((acc, s) => {
        if (!s.alive) return acc;
        const e = world.entities.get(s.uuid);
        return acc + (e ? readEntityShipVitals(e).hpRatio : 0);
    }, 0);
    const hpA = hpSum(sideAShips) / Math.max(1, sideAShips.length);
    const hpB = hpSum(sideBShips) / Math.max(1, sideBShips.length);
    const retreatDockedCount = sideAEscorts.filter(s => s.retreatedSafely).length;
    const retreatDockedFrac = retreatDockedCount / Math.max(1, sideAEscorts.length);
    const win = isRetreatScenario
        ? (retreatDockedFrac >= 0.5 ? 1 : 0)
        : (aliveBEnd.length === 0 || (aliveAEnd.length > 0 && hpA > hpB + 0.05) ? 1 : 0);
    const draw = isRetreatScenario ? 0 : (win === 0 && Math.abs(hpA - hpB) <= 0.05 ? 1 : 0);

    const trajChunks: Float32Array[] = [];
    let stepsRecorded = 0;
    if (params.recordTraj) {
        for (let i = 0; i < sideAEscorts.length; i++) {
            const len = perEscortLens[i]!;
            if (len > 0) {
                trajChunks.push(perEscortBufs[i]!.subarray(0, len * ESCORT_REC_FLOATS));
                stepsRecorded += len;
            }
        }
    }

    const totDmg = totalEnemyDmgTeamA + totalFriendlyFireTeamA;
    const escortsAliveEnd = sideAEscorts.filter(s => s.retreatedSafely || (s.alive && world.entities.has(s.uuid))).length;
    const enemiesDeadEnd = sideBShips.filter(s => !s.alive || !world.entities.has(s.uuid)).length;

    return {
        stats: {
            stepsRecorded,
            win,
            draw,
            flagshipSurvived: isRetreatScenario ? retreatDockedFrac : (flagA.alive ? 1 : 0),
            escortsAliveFrac: escortsAliveEnd / Math.max(1, sideAEscorts.length),
            retreatDockedFrac,
            enemiesKilledFrac: enemiesDeadEnd / Math.max(1, sideBShips.length),
            dmgEnemy: totalEnemyDmgTeamA,
            dmgOrdered: totalOrderedDmgTeamA,
            dmgFriendly: totalFriendlyFireTeamA,
            friendlyFirePct: totDmg > 0 ? (100 * totalFriendlyFireTeamA) / totDmg : 0,
            meanFlankAngleDeg: flankAngleCnt > 0 ? flankAngleSum / flankAngleCnt : 0,
            meanLeashViolation: leashViolCnt > 0 ? leashViolSum / leashViolCnt : 0,
            meanWaypointErr: wpErrCnt > 0 ? wpErrSum / wpErrCnt : 0,
            fireRate: totalEvalSteps > 0 ? fireSteps / totalEvalSteps : 0,
            coneFireRate: fireSteps > 0 ? coneFireSteps / fireSteps : 0,
            meanRew: totalEvalSteps > 0 ? totalRewSum / totalEvalSteps : 0,
        },
        trajChunks,
    };
}

interface WorkerRequest {
    cmd: 'rollout' | 'eval' | 'parity' | 'quit';
    obsSeq?: number[][];
    weightsPath?: string;
    oppWeightsPath?: string;
    oppPoolPaths?: string[];
    outBinPath?: string;
    seed?: number;
    episodes?: number;
    durationSec?: number;
    scenario?: EscortScenario | 'mixed';
    deterministic?: boolean;
    turnStd?: number;
    bernTemp?: number;
    tgtTemp?: number;
    epIdBase?: number;
}

const SCENARIO_MIX: readonly EscortScenario[] = [
    'attack_focus',
    'defend_flagship',
    'rts_micro',
    'squad_vs_squad',
    'fighting_retreat',
];

async function handleRequest(req: WorkerRequest, gameData: MockGameData) {
    const episodes = Math.max(1, req.episodes ?? 1);
    const durationSec = req.durationSec ?? 50;
    const seedBase = req.seed ?? 1000;
    const weightsA = loadWeightsCached(req.weightsPath);
    const deterministic = Boolean(req.deterministic ?? (req.cmd === 'eval'));
    const turnStd = req.turnStd ?? 0.25;
    const bernTemp = req.bernTemp ?? 1.0;
    const tgtTemp = req.tgtTemp ?? 1.0;
    const recordTraj = req.cmd === 'rollout' && Boolean(req.outBinPath);

    const allChunks: Float32Array[] = [];
    let totalSteps = 0;
    let wins = 0;
    let draws = 0;
    let flagSurv = 0;
    let escAliveSum = 0;
    let retreatDockSum = 0;
    let enKillSum = 0;
    let dmgEnSum = 0;
    let dmgOrdSum = 0;
    let dmgFrSum = 0;
    let flankSum = 0;
    let flankN = 0;
    let leashSum = 0;
    let leashN = 0;
    let wpSum = 0;
    let wpN = 0;
    let fireSum = 0;
    let coneFireSum = 0;
    let rewSum = 0;

    const pool = req.oppPoolPaths ?? [];
    for (let ep = 0; ep < episodes; ep++) {
        const epSeed = seedBase + ep * 997;
        const sc: EscortScenario = req.scenario && req.scenario !== 'mixed'
            ? req.scenario
            : SCENARIO_MIX[(epSeed >>> 0) % SCENARIO_MIX.length]!;
        let oppPath = req.oppWeightsPath;
        if (!oppPath && pool.length > 0) {
            // 40% RL-vs-RL squad self-play across ALL scenarios (75% in squad_vs_squad)!
            const useLeague = sc === 'squad_vs_squad'
                ? ((epSeed >>> 3) % 4) !== 0
                : ((epSeed >>> 3) % 5) < 2;
            if (useLeague) {
                oppPath = pool[(epSeed >>> 0) % pool.length];
            }
        }
        const weightsB = loadWeightsCached(oppPath);
        const { stats, trajChunks } = await runSingleEpisode(gameData, {
            seed: epSeed,
            durationSec,
            scenario: sc,
            weightsA,
            weightsB,
            deterministic,
            turnStd,
            bernTemp,
            tgtTemp,
            recordTraj,
            epIdBase: (req.epIdBase ?? 0) + ep * 8,
        });
        for (const ch of trajChunks) allChunks.push(ch);
        totalSteps += stats.stepsRecorded;
        wins += stats.win;
        draws += stats.draw;
        flagSurv += stats.flagshipSurvived;
        escAliveSum += stats.escortsAliveFrac;
        retreatDockSum += stats.retreatDockedFrac;
        enKillSum += stats.enemiesKilledFrac;
        dmgEnSum += stats.dmgEnemy;
        dmgOrdSum += stats.dmgOrdered;
        dmgFrSum += stats.dmgFriendly;
        if (stats.meanFlankAngleDeg > 0) { flankSum += stats.meanFlankAngleDeg; flankN++; }
        if (sc === 'defend_flagship') { leashSum += stats.meanLeashViolation; leashN++; }
        if (sc === 'rts_micro') { wpSum += stats.meanWaypointErr; wpN++; }
        fireSum += stats.fireRate;
        coneFireSum += stats.coneFireRate;
        rewSum += stats.meanRew;
    }

    if (recordTraj && req.outBinPath) {
        const fd = fs.openSync(req.outBinPath, 'w');
        try {
            for (const ch of allChunks) {
                fs.writeSync(fd, Buffer.from(ch.buffer, ch.byteOffset, ch.byteLength));
            }
        } finally {
            fs.closeSync(fd);
        }
    }

    const totDmg = dmgEnSum + dmgFrSum;
    return {
        ok: true,
        episodes,
        steps: totalSteps,
        winRate: wins / episodes,
        drawRate: draws / episodes,
        flagshipSurvRate: flagSurv / episodes,
        escortsAliveFrac: escAliveSum / episodes,
        retreatDockedFrac: retreatDockSum / episodes,
        enemiesKilledFrac: enKillSum / episodes,
        dmgEnemy: dmgEnSum / episodes,
        dmgOrderedShare: dmgEnSum > 0 ? dmgOrdSum / dmgEnSum : 0,
        friendlyFirePct: totDmg > 0 ? (100 * dmgFrSum) / totDmg : 0,
        meanFlankAngleDeg: flankN > 0 ? flankSum / flankN : 0,
        meanLeashViolation: leashN > 0 ? leashSum / leashN : 0,
        meanWaypointErr: wpN > 0 ? wpSum / wpN : 0,
        fireRate: fireSum / episodes,
        coneFireRate: coneFireSum / episodes,
        meanRew: rewSum / episodes,
    };
}

async function main(): Promise<void> {
    const retail = loadRetailGameDataSync();
    if (!retail.isRetail || retail.gameData.data.Ship.getCached('nova:128')?.name !== 'Shuttle') {
        throw new Error(`[EscortWorker] Refusing to train on synthetic data! isRetail=${retail.isRetail}`);
    }
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    for await (const line of rl) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
            const req = JSON.parse(trimmed) as WorkerRequest;
            if (req.cmd === 'quit') break;
            if (req.cmd === 'parity') {
                const raw = JSON.parse(fs.readFileSync(req.weightsPath!, 'utf8')) as EscortWeightsJson;
                const wSimd = loadEscortBrainWeights(raw)!;
                const wJs = { ...wSimd, simd: undefined };
                const obsSeq = req.obsSeq ?? [];
                const hS = new Float32Array(wSimd.gruDim);
                const hJ = new Float32Array(wJs.gruDim);
                const flS: number[][] = [];
                const tgS: number[][] = [];
                const flJ: number[][] = [];
                const tgJ: number[][] = [];
                for (let t = 0; t < obsSeq.length; t++) {
                    const o = new Float32Array(obsSeq[t]!);
                    const fs1 = new Float32Array(ESCORT_ACT_DIM);
                    const ts1 = new Float32Array(ESCORT_TGT_DIM);
                    const fj1 = new Float32Array(ESCORT_ACT_DIM);
                    const tj1 = new Float32Array(ESCORT_TGT_DIM);
                    evalEscortPolicy(o, fs1, ts1, wSimd, hS);
                    evalEscortPolicy(o, fj1, tj1, wJs, hJ);
                    flS.push(Array.from(fs1));
                    tgS.push(Array.from(ts1));
                    flJ.push(Array.from(fj1));
                    tgJ.push(Array.from(tj1));
                }
                process.stdout.write(`${JSON.stringify({
                    ok: true,
                    hasSimd: Boolean(wSimd.simd),
                    flS,
                    tgS,
                    hS: Array.from(hS),
                    flJ,
                    tgJ,
                    hJ: Array.from(hJ),
                })}\n`);
                continue;
            }
            const res = await handleRequest(req, retail.gameData);
            process.stdout.write(`${JSON.stringify(res)}\n`);
        } catch (err) {
            process.stdout.write(`${JSON.stringify({ ok: false, error: String(err) })}\n`);
        }
    }
}

void main();
