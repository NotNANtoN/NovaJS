/**
 * Persistent-World Real NovaJS ECS Dogfight Gym Worker (v2, 20 Hz, dt = 50ms).
 *
 * Trains Brain 1 (`54 -> 80 (tanh) -> 48 (tanh) -> 6`) DIRECTLY inside the
 * ACTUAL NovaJS TypeScript ECS using REAL retail EV Nova ships, weapons
 * (unguided, frontQuadrant, turrets, beams, guided missiles, rockets,
 * pointDefense, fighter bays), exact convex polygon SAT hitboxes, real solar
 * corona heat, real outer perimeter, real FollowAI, human-style Kiter/Strafer
 * opponents, and hot-reloaded frozen Self-Play League checkpoints!
 */
import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Entity } from 'nova_ecs/entity';
import { Optional } from 'nova_ecs/optional';
import { DeltaPlugin } from 'nova_ecs/plugins/delta_plugin';
import {
    MovementPhysicsComponent,
    MovementPlugin,
    MovementState,
    MovementStateComponent,
} from 'nova_ecs/plugins/movement_plugin';
import { MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { TimePlugin, TimeResource } from 'nova_ecs/plugins/time_plugin';
import { System } from 'nova_ecs/system';
import { World } from 'nova_ecs/world';
import { GetEntity } from 'nova_ecs/arg_types';
import { GameDataInterface } from 'novadatainterface/GameDataInterface';
import { wrappedDelta } from '../../nova/src/nova_plugin/ai_steering';
import { AnimationComponent, AnimationPlugin } from '../../nova/src/nova_plugin/animation_plugin';
import { BeamPlugin } from '../../nova/src/nova_plugin/beam_plugin';
import { BlastPlugin } from '../../nova/src/nova_plugin/blast_plugin';
import {
    CollisionsPlugin,
    CollisionSystem,
    CompositeHull,
    HitboxHullComponent,
    satPolygonFromConvexHull,
} from '../../nova/src/nova_plugin/collisions_plugin';
import {
    ALL_CONQUEST_UPGRADE_HULLS,
    AURORAN_GOVT,
    ConquestBotBrainComponent,
    ConquestBotComponent,
    ConquestBotState,
    evaluateShipCombatProfile,
    FEDERATION_GOVT,
} from '../../nova/src/nova_plugin/conquest_config';
import { buildConquestSimGameData } from '../../nova/src/nova_plugin/conquest_sim_harness';
import { CreateTimePlugin } from '../../nova/src/nova_plugin/create_time';
import { DeathPlugin, DisabledComponent } from '../../nova/src/nova_plugin/death_plugin';
import { DestructionStartedComponent } from '../../nova/src/nova_plugin/destruction_state';
import {
    createEntityBudget,
    EntityBudgetPlugin,
    EntityBudgetResource,
} from '../../nova/src/nova_plugin/entity_budget';
import {
    FireWeaponPlugin,
    OwnerComponent,
    SourceComponent,
    WeaponsComponent,
} from '../../nova/src/nova_plugin/fire_weapon_plugin';
import { GameDataResource } from '../../nova/src/nova_plugin/game_data_resource';
import { ArmorComponent, HealthPlugin, ShieldComponent } from '../../nova/src/nova_plugin/health_plugin';
import {
    MEGA_SAFE_RADIUS,
    MEGA_STAR_CORONA_RADIUS,
} from '../../nova/src/nova_plugin/mega_system_layout';
import { MegaSystemPlugin } from '../../nova/src/nova_plugin/mega_system_plugin';
import {
    ChooseRandomTargetComponent,
    FollowComponent,
    GovtComponent,
    ShootAllWeaponsComponent,
} from '../../nova/src/nova_plugin/npc_components';
import {
    BayFighterAIPlugin,
    FollowAI,
    getEffectiveWeaponRange,
    ShootAllWeaponsAI,
} from '../../nova/src/nova_plugin/npc_fighter_ai';
import { makeNpc, WanderComponent } from '../../nova/src/nova_plugin/npc_plugin';
import { OutfitPlugin, OutfitsStateComponent } from '../../nova/src/nova_plugin/outfit_plugin';
import { PlatformPlugin, PlatformResource } from '../../nova/src/nova_plugin/platform_plugin';
import { ProjectileComponent } from '../../nova/src/nova_plugin/projectile_data';
import { ProjectileExpireEvent, ProjectilePlugin } from '../../nova/src/nova_plugin/projectile_plugin';
import { RealmModeResource } from '../../nova/src/nova_plugin/realm';
import { ReturnToQueuePlugin } from '../../nova/src/nova_plugin/return_to_queue_plugin';
import { ShipComponent, ShipDataComponent, ShipPlugin } from '../../nova/src/nova_plugin/ship_plugin';
import { SystemIdResource } from '../../nova/src/nova_plugin/system_id_resource';
import { TargetComponent } from '../../nova/src/nova_plugin/target_component';
import { TargetPlugin } from '../../nova/src/nova_plugin/target_plugin';
import { WeaponPlugin } from '../../nova/src/nova_plugin/weapon_plugin';
import { WeaponsStateComponent } from '../../nova/src/nova_plugin/weapons_state';
import { applyConquestBotHullAndOutfitsSync } from '../../nova/src/nova_plugin/conquest/bot_spawning';
import {
    applyDogfightFlightAction,
    applyDogfightWeaponAction,
    buildDogfightObservation,
    DOGFIGHT_ACT_DIM,
    DOGFIGHT_OBS_DIM,
    DOGFIGHT_RES_H,
    DOGFIGHT_V2_H1,
    DOGFIGHT_V2_H2,
    DOGFIGHT_V2_OBS_DIM,
    DogfightMlpRuntime,
    DogfightMlpWeightsJson,
    DogfightObsInput,
    DogfightThreatSnapshot,
    evalDogfightPolicy,
    extractShipWeaponCapabilities,
    getOrCreateDogfightCache,
    loadDogfightWeights,
    SCRATCH_WEAPON_CAPS,
    updateDogfightTemporalCache,
} from '../../nova/src/nova_plugin/conquest/dogfight_mlp';
import fs from 'node:fs';
import path from 'node:path';
import { loadRetailGameDataSync } from './retail_game_data';

const STEP_MS = 50; // 20 Hz
const MAX_EPISODE_STEPS = 500; // 25s max bout

const SYNTHETIC_HULLS = [
    'nova:128', 'nova:187', 'nova:144', 'nova:133',
    'nova:137', 'nova:154', 'nova:141', 'nova:143',
] as const;

// Power-sorted buckets of real retail hulls so 1v1 matchups are competitive & varied!
// (Tier 0 light -> Tier 3 heavy capitals, including beams, bays, turrets, railguns, missiles)
const RETAIL_TIERS: readonly (readonly string[])[] = [
    ['nova:128', 'nova:129', 'nova:155', 'nova:167'],                         // Light fighters / shuttles
    ['nova:144', 'nova:135', 'nova:145', 'nova:156', 'nova:187'],            // Interceptors & gunships
    ['nova:133', 'nova:137', 'nova:138', 'nova:157', 'nova:165'],            // Medium warships (blasters, beams, missiles)
    ['nova:142', 'nova:152', 'nova:172', 'nova:139', 'nova:174'],            // Heavy gunships & Vell-os Arrow
    ['nova:140', 'nova:141', 'nova:154', 'nova:175'],                        // Frigates, Destroyers, Cruisers, Javelin
    ['nova:143', 'nova:153'],                                                // Carriers with bays & heavy turrets
];

const MAX_LEAGUE_SLOTS = 12;
const leaguePolicies: Array<DogfightMlpRuntime | undefined> = new Array(MAX_LEAGUE_SLOTS).fill(undefined);
let leagueCount = 0;

function mulberry32(seed: number): () => number {
    let s = seed >>> 0;
    return () => {
        s = (s + 0x6D2B79F5) >>> 0;
        let t = Math.imul(s ^ (s >>> 15), 1 | s);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function clamp(v: number, lo: number, hi: number): number {
    return v < lo ? lo : v > hi ? hi : v;
}

type OpponentKind = 'heuristic' | 'kiter' | 'sniper' | 'orbit' | 'league';

interface EnemyController {
    uuid: string;
    kind: OpponentKind;
    leagueSlot: number;
    strafeSign: number;
    strafeFlipTick: number;
}

/**
 * Human-style Kiter/Strafer pilot: weaves laterally at standoff range to evade
 * linear-lead shots, avoids corona/perimeter, and snaps accurate bursts!
 */
function computeKiterAction(
    obs: Float32Array,
    stepCount: number,
    ctrl: EnemyController,
    outAct: Float32Array,
): void {
    const dirX = obs[16]!;
    const dirY = obs[17]!;
    const dist = obs[18]! * 1_200;
    const leadX = obs[21]!;
    const leadY = obs[22]!;
    const hasForward = obs[11]! > 0.5;
    const primRange = Math.max(350, obs[14]! * 1_200);
    const starDirX = obs[49]!;
    const starDirY = obs[50]!;
    const starDanger = obs[51]!;
    const perimDanger = obs[52]!;

    if (stepCount >= ctrl.strafeFlipTick) {
        ctrl.strafeSign = -ctrl.strafeSign;
        ctrl.strafeFlipTick = stepCount + 18 + (stepCount % 17);
    }

    let desiredErr = Math.atan2(leadX, leadY);
    const leadAbs = Math.abs(desiredErr);

    // Hazard avoidance overrides first
    if (starDanger > 0.45) {
        desiredErr = Math.atan2(-starDirX, -starDirY);
    } else if (perimDanger > 0.45) {
        desiredErr = Math.atan2(starDirX, starDirY);
    } else if (obs[38]! > 0.55) {
        // Urgent incoming bullet/missile: dodge perpendicular to projectile vector!
        const pvx = obs[36]!;
        const pvy = obs[37]!;
        const px = obs[34]!;
        const side = px >= 0 ? -1 : 1;
        desiredErr = Math.atan2(-pvy * side, pvx * side);
    } else if (!hasForward || dist < primRange * 0.62) {
        // Orbit / kite laterally at optimal standoff
        const radial = clamp((dist - primRange * 0.68) / 260, -0.5, 0.5);
        desiredErr = Math.atan2(dirX, dirY) + ctrl.strafeSign * (Math.PI * 0.42 - radial);
    } else {
        // Weave slightly between primary shots while keeping lead close
        const weave = obs[6]! < 0.5 ? ctrl.strafeSign * 0.28 : 0;
        desiredErr += weave;
    }

    // Wrap to [-pi, pi]
    if (desiredErr > Math.PI) desiredErr -= 2 * Math.PI;
    if (desiredErr < -Math.PI) desiredErr += 2 * Math.PI;

    outAct[0] = clamp(desiredErr / 0.14, -1, 1);
    outAct[1] = Math.abs(desiredErr) < 1.15 ? 1 : 0;
    outAct[2] = 0;
    outAct[3] = (dist <= primRange * 1.02 && (!hasForward || leadAbs < 0.24)) ? 1 : 0;
    outAct[4] = (dist <= 1_100 && Math.abs(Math.atan2(dirX, dirY)) < 0.9) ? 1 : 0;
    outAct[5] = 0;
}

/**
 * Human-style Boom-and-Zoom Sniper: opens distance while reloading or being aimed at,
 * then whips back onto lead bearing at standoff range to dump high-accuracy bursts!
 */
function computeSniperAction(
    obs: Float32Array,
    stepCount: number,
    ctrl: EnemyController,
    outAct: Float32Array,
): void {
    const dirX = obs[16]!;
    const dirY = obs[17]!;
    const dist = obs[18]! * 1_200;
    const leadX = obs[21]!;
    const leadY = obs[22]!;
    const primReady = obs[6]! > 0.5;
    const hasForward = obs[11]! > 0.5;
    const primRange = Math.max(420, obs[14]! * 1_200);
    const starDirX = obs[49]!;
    const starDirY = obs[50]!;
    const starDanger = obs[51]!;
    const perimDanger = obs[52]!;
    const oppAiming = obs[57]!;

    if (stepCount >= ctrl.strafeFlipTick) {
        ctrl.strafeSign = -ctrl.strafeSign;
        ctrl.strafeFlipTick = stepCount + 28 + (stepCount % 19);
    }

    let desiredErr = Math.atan2(leadX, leadY);
    const leadAbs = Math.abs(desiredErr);
    let wantThrust = 1;
    let wantBrake = 0;

    if (starDanger > 0.42) {
        desiredErr = Math.atan2(-starDirX, -starDirY);
    } else if (perimDanger > 0.42) {
        desiredErr = Math.atan2(starDirX, starDirY);
    } else if (obs[38]! > 0.50 || (oppAiming > 0.72 && dist < primRange * 0.75)) {
        // Snap perpendicular/away when opponent gets a clean bead or bullet is incoming
        desiredErr = Math.atan2(-dirX, -dirY) + ctrl.strafeSign * 0.55;
    } else if (dist < primRange * 0.48 && !primReady) {
        // Boost out after firing a volley so opponent never trades freely close up
        desiredErr = Math.atan2(-dirX, -dirY) + ctrl.strafeSign * 0.35;
    } else if (dist > primRange * 0.90) {
        // Close rapidly on lead vector
        desiredErr = Math.atan2(leadX, leadY);
    } else if (hasForward && leadAbs < 0.25 && oppAiming < 0.4) {
        // Hold steady bead & retro-brake slightly for tight accuracy
        wantThrust = 0.25;
        wantBrake = dist < primRange * 0.55 ? 1 : 0;
    }

    if (desiredErr > Math.PI) desiredErr -= 2 * Math.PI;
    if (desiredErr < -Math.PI) desiredErr += 2 * Math.PI;

    outAct[0] = clamp(desiredErr / 0.13, -1, 1);
    outAct[1] = wantThrust > 0.5 && Math.abs(desiredErr) < 1.2 ? 1 : 0;
    outAct[2] = wantBrake;
    outAct[3] = (dist <= primRange * 1.05 && (!hasForward || leadAbs < 0.22)) ? 1 : 0;
    outAct[4] = (dist <= 1_150 && Math.abs(Math.atan2(dirX, dirY)) < 0.85) ? 1 : 0;
    outAct[5] = 0;
}

/**
 * Human-style Tight Orbital Broadsider: circles aggressively perpendicular to the target
 * to out-turn forward guns while melting them with turrets/beams/missiles!
 */
function computeOrbitAction(
    obs: Float32Array,
    stepCount: number,
    ctrl: EnemyController,
    outAct: Float32Array,
): void {
    const dirX = obs[16]!;
    const dirY = obs[17]!;
    const dist = obs[18]! * 1_200;
    const leadX = obs[21]!;
    const leadY = obs[22]!;
    const hasForward = obs[11]! > 0.5;
    const hasTurret = obs[12]! > 0.5;
    const primRange = Math.max(300, obs[14]! * 1_200);
    const starDirX = obs[49]!;
    const starDirY = obs[50]!;
    const starDanger = obs[51]!;
    const perimDanger = obs[52]!;

    if (stepCount >= ctrl.strafeFlipTick) {
        ctrl.strafeSign = -ctrl.strafeSign;
        ctrl.strafeFlipTick = stepCount + 36 + (stepCount % 23);
    }

    const desiredOrbitDist = hasTurret ? Math.min(360, primRange * 0.55) : Math.min(440, primRange * 0.65);
    const radialBias = clamp((dist - desiredOrbitDist) / 280, -0.55, 0.55);
    let desiredErr = Math.atan2(dirX, dirY) + ctrl.strafeSign * (Math.PI * 0.48 - radialBias);

    if (starDanger > 0.42) {
        desiredErr = Math.atan2(-starDirX, -starDirY);
    } else if (perimDanger > 0.42) {
        desiredErr = Math.atan2(starDirX, starDirY);
    } else if (obs[38]! > 0.62) {
        const px = obs[34]!;
        const side = px >= 0 ? -1 : 1;
        desiredErr = Math.atan2(-obs[37]! * side, obs[36]! * side);
    }

    if (desiredErr > Math.PI) desiredErr -= 2 * Math.PI;
    if (desiredErr < -Math.PI) desiredErr += 2 * Math.PI;

    const leadAbs = Math.abs(Math.atan2(leadX, leadY));
    outAct[0] = clamp(desiredErr / 0.14, -1, 1);
    outAct[1] = 1;
    outAct[2] = 0;
    outAct[3] = (dist <= primRange * 1.02 && (hasTurret || !hasForward || leadAbs < 0.28)) ? 1 : 0;
    outAct[4] = (dist <= 1_050 && Math.abs(Math.atan2(dirX, dirY)) < 1.1) ? 1 : 0;
    outAct[5] = 0;
}

const SCRATCH_OBS_IN: DogfightObsInput = {
    selfX: 0, selfY: 0, selfVx: 0, selfVy: 0, selfRotationRad: 0,
    selfMaxVelocity: 150, selfAccel: 150, selfTurnRate: 2.5,
    selfShieldRatio: 1, selfArmorRatio: 1, secAmmoRatio: 0,
    primaryReady: 1, secondaryReady: 0, selfCombatRating: 50,
    hasForwardGun: 1, hasTurret: 0, hasBeam: 0, primaryRange: 650, primaryShotSpeed: 850,
    primaryTarget: {
        x: 0, y: 0, vx: 0, vy: 0, rotationRad: 0,
        shieldRatio: 1, armorRatio: 1, hpRatio: 1, combatRating: 50,
    },
    secondThreat: undefined,
    projCount: 0,
    projX0: 0, projY0: 0, projVx0: 0, projVy0: 0, projUrg0: 0,
    projX1: 0, projY1: 0, projVx1: 0, projVy1: 0, projUrg1: 0,
    projX2: 0, projY2: 0, projVx2: 0, projVy2: 0, projUrg2: 0,
};
const SCRATCH_SECOND: DogfightThreatSnapshot = {
    x: 0, y: 0, vx: 0, vy: 0, rotationRad: 0,
    shieldRatio: 1, armorRatio: 1, hpRatio: 1, combatRating: 50,
};
const SCRATCH_ENEMY_OBS = new Float32Array(DOGFIGHT_OBS_DIM);
const SCRATCH_ENEMY_ACT = new Float32Array(DOGFIGHT_ACT_DIM);

export class PersistentRealEcsDogfightEnv {
    public world: World;
    public gameData: GameDataInterface;
    public agentUuid = 'agent-0';
    public enemies: EnemyController[] = [];
    public stage = 1;
    public heurProb = 0.55;
    public kiterProb = 0.25;
    public leagueProb = 0.20;
    public stepCount = 0;
    public nowMs = 10_000;
    public rng: () => number;

    private episodeCounter = 0;
    private retailGameData: GameDataInterface;
    private synthGameData: GameDataInterface;
    private hasRetail: boolean;
    private prevSelfHp = 1;
    private selfMaxHp = 1;
    private prevEnemyHp = new Map<string, number>();
    private enemyMaxHp = new Map<string, number>();
    private totalDmgDealtNorm = 0;
    private totalDmgTakenNorm = 0;
    private stallTicks = 0;
    private missedShotsThisStep = 0;
    private forceRetailOnly = false;
    private forceOpponentKind: OpponentKind | null = null;
    private forceLeagueSlot = -1;

    constructor(
        seed: number,
        stage: number,
        retailData: GameDataInterface,
        synthData: GameDataInterface,
        hasRetail: boolean,
        options?: { forceRetailOnly?: boolean; forceOpponentKind?: OpponentKind; forceLeagueSlot?: number },
    ) {
        this.rng = mulberry32(seed);
        this.stage = stage;
        this.retailGameData = retailData;
        this.synthGameData = synthData;
        this.hasRetail = hasRetail;
        this.gameData = hasRetail ? retailData : synthData;
        this.forceRetailOnly = Boolean(options?.forceRetailOnly);
        this.forceOpponentKind = options?.forceOpponentKind ?? null;
        this.forceLeagueSlot = options?.forceLeagueSlot ?? -1;

        this.world = new World('rl-real-ecs-dogfight');
        this.world.resources.set(GameDataResource, this.gameData);
        this.world.resources.set(SystemIdResource, 'nova:130');
        this.world.resources.set(PlatformResource, 'node');
        this.world.resources.set(RealmModeResource, 'ffa_mega');
        this.world.resources.set(EntityBudgetResource, createEntityBudget('modern'));

        const plugins = [
            TimePlugin,
            CreateTimePlugin,
            EntityBudgetPlugin,
            ReturnToQueuePlugin,
            PlatformPlugin,
            DeltaPlugin,
            ShipPlugin,
            AnimationPlugin,
            MegaSystemPlugin,
            MovementPlugin,
            DeathPlugin,
            FireWeaponPlugin,
            ProjectilePlugin,
            WeaponPlugin,
            OutfitPlugin,
            CollisionsPlugin,
            HealthPlugin,
            TargetPlugin,
            BeamPlugin,
            BlastPlugin,
            BayFighterAIPlugin,
        ];
        for (const p of plugins) {
            this.world.addPlugin(p);
        }
        // Register the REAL NovaJS FollowAI and ShootAllWeaponsAI systems so
        // heuristic opponents actually fight using production NovaJS AI!
        this.world.addSystem(FollowAI);
        this.world.addSystem(ShootAllWeaponsAI);

        // Sync convex hull hitboxes for non-projectile entities (real retail SAT hulls!)
        this.world.addSystem(new System({
            name: 'RlRealSyncHitbox',
            before: [CollisionSystem],
            args: [
                AnimationComponent,
                Optional(HitboxHullComponent),
                GameDataResource,
                GetEntity,
            ] as const,
            step(animation, existingHull, gd, entity) {
                if (existingHull || entity.components.has(ProjectileComponent)) return;
                const spriteId = animation.images.baseImage.id;
                const spriteSheet = gd.data.SpriteSheet.getCached(spriteId);
                const frame0 = spriteSheet?.hulls[0];
                if (!frame0 || frame0.length === 0) return;
                entity.components.set(
                    HitboxHullComponent,
                    new CompositeHull(frame0.map(satPolygonFromConvexHull)),
                );
            },
        }));

        // Track true missed shots (expired projectiles without hitting an enemy)
        this.world.addSystem(new System({
            name: 'RlTrackMissedShots',
            events: [ProjectileExpireEvent],
            args: [Optional(SourceComponent)] as const,
            step: (src) => {
                if (src === this.agentUuid) {
                    this.missedShotsThisStep++;
                }
            },
        }));

        this.reset(stage);
    }

    public setMix(stage: number, heurProb: number, kiterProb: number, leagueProb: number): void {
        this.stage = stage;
        this.heurProb = heurProb;
        this.kiterProb = kiterProb;
        this.leagueProb = leagueProb;
    }

    public reset(stage = this.stage): Float32Array {
        this.stage = stage;
        this.stepCount = 0;
        this.episodeCounter++;
        this.agentUuid = `agent-${this.episodeCounter}`;
        // Always advance world clock monotonically (never rewind TimeResource!)
        this.nowMs += 10_000;
        this.stallTicks = 0;
        this.totalDmgDealtNorm = 0;
        this.totalDmgTakenNorm = 0;
        this.missedShotsThisStep = 0;
        this.enemies = [];
        this.prevEnemyHp.clear();
        this.enemyMaxHp.clear();

        // Clear all non-singleton entities in-place (keeps World + 22 plugins warm — 4x faster than rebuilding!)
        for (const key of [...this.world.entities.keys()]) {
            if (key === 'singleton') continue;
            this.world.entities.delete(key);
        }

        const useRetail = this.hasRetail && (this.forceRetailOnly || this.rng() < 0.85);
        this.gameData = useRetail ? this.retailGameData : this.synthGameData;
        this.world.resources.set(GameDataResource, this.gameData);
        this.world.resources.set(EntityBudgetResource, createEntityBudget('modern'));
        const time = this.world.resources.get(TimeResource)!;
        time.fixedDelta_ms = STEP_MS;
        time.time = this.nowMs;

        const numEnemies = stage >= 3 ? 3 : 1;

        // Pick competitive hull bucket
        let baseBucket = 0;
        let pickHullFromBucket: (bucket: number) => string;
        if (useRetail) {
            baseBucket = Math.floor(this.rng() * RETAIL_TIERS.length);
            pickHullFromBucket = (b: number) => {
                const list = RETAIL_TIERS[Math.max(0, Math.min(RETAIL_TIERS.length - 1, b))]!;
                return list[Math.floor(this.rng() * list.length)]!;
            };
        } else {
            baseBucket = Math.floor(this.rng() * SYNTHETIC_HULLS.length);
            pickHullFromBucket = (b: number) => SYNTHETIC_HULLS[Math.max(0, Math.min(SYNTHETIC_HULLS.length - 1, b))]!;
        }

        const selfHull = pickHullFromBucket(baseBucket);

        // Include deliberate near-star-corona and near-perimeter spawns across ALL stages
        // so Brain 1 actively masters hazard avoidance instead of ignoring obs[49..53]!
        const cAng = this.rng() * Math.PI * 2;
        const hazRoll = this.rng();
        let cRad: number;
        if (hazRoll < 0.14) {
            cRad = 460 + this.rng() * 380; // near solar corona (r = 460..840)
        } else if (hazRoll < 0.28) {
            cRad = 3_850 + this.rng() * 600; // near outer perimeter (r = 3850..4450)
        } else {
            cRad = 1_050 + this.rng() * 2_350; // open arena (72% clean combat)
        }
        const cx = Math.cos(cAng) * cRad;
        const cy = Math.sin(cAng) * cRad;
        const sepDist = 340 + this.rng() * 440;
        const a0 = this.rng() * Math.PI * 2;

        const spawnShip = (
            id: string,
            hullId: string,
            tier: number,
            x: number,
            y: number,
            heading: number,
            govtId: number,
            backend: 'rl' | 'heuristic',
        ): Entity => {
            const shipData = this.gameData.data.Ship.getCached(hullId)
                ?? this.gameData.data.Ship.getCached('nova:128')!;
            const ent = makeNpc(shipData);
            ent.components.delete(ChooseRandomTargetComponent);
            ent.components.delete(WanderComponent);
            ent.components.delete(FollowComponent);
            ent.components.delete(ShootAllWeaponsComponent);

            const mov = ent.components.get(MovementStateComponent)!;
            mov.position = new Position(x, y);
            mov.rotation = new Angle(heading);
            mov.velocity = new Vector(
                (this.rng() - 0.5) * 40,
                (this.rng() - 0.5) * 40,
            );

            applyConquestBotHullAndOutfitsSync(ent, shipData, undefined, this.gameData, {
                name: id,
                restoreHealth: true,
            });
            const botState: ConquestBotState = {
                callsign: id,
                botId: id,
                mode: 'attack',
                factionGovt: govtId,
                homeSystem: 'nova:130',
                tier,
                gatheredCredits: 0,
                lastModeSwitchAt: this.nowMs,
                upgradePending: false,
            };
            ent.components
                .set(GovtComponent, { id: govtId })
                .set(ConquestBotComponent, botState)
                .set(ConquestBotBrainComponent, { aiBackend: backend })
                .set(MultiplayerData, { owner: 'server' });
            this.world.entities.set(id, ent);
            return ent;
        };

        const ax = cx + Math.cos(a0) * sepDist * 0.5;
        const ay = cy + Math.sin(a0) * sepDist * 0.5;
        const agentHeading = Math.atan2(cx - ax, -(cy - ay)) + (this.rng() - 0.5) * 1.4;
        const agentEnt = spawnShip(this.agentUuid, selfHull, baseBucket, ax, ay, agentHeading, FEDERATION_GOVT, 'rl');
        const sSh = agentEnt.components.get(ShieldComponent)!;
        const sAr = agentEnt.components.get(ArmorComponent)!;
        this.selfMaxHp = Math.max(1, sSh.max + sAr.max);
        this.prevSelfHp = sSh.current + sAr.current;

        for (let e = 0; e < numEnemies; e++) {
            let eBucket = baseBucket;
            if (stage >= 2) {
                const r = this.rng();
                if (r < 0.22) eBucket = Math.max(0, baseBucket - 1);
                else if (r < 0.44) eBucket = baseBucket + 1;
            }
            const eHull = stage === 1 && !useRetail
                ? selfHull
                : (stage === 1 && this.rng() < 0.5 ? selfHull : pickHullFromBucket(eBucket));
            const ea = a0 + ((e + 1) / (numEnemies + 1)) * Math.PI * 2 + (this.rng() - 0.5) * 0.25;
            const ex = cx + Math.cos(ea) * sepDist * 0.5;
            const ey = cy + Math.sin(ea) * sepDist * 0.5;
            const eUuid = `enemy-${this.episodeCounter}-${e}`;
            const eEnt = spawnShip(
                eUuid,
                eHull,
                eBucket,
                ex,
                ey,
                Math.atan2(cx - ex, -(cy - ey)) + (this.rng() - 0.5) * 1.4,
                AURORAN_GOVT + e,
                'heuristic',
            );
            const es = eEnt.components.get(ShieldComponent)!;
            const ear = eEnt.components.get(ArmorComponent)!;
            const maxHp = Math.max(1, es.max + ear.max);
            this.enemyMaxHp.set(eUuid, maxHp);
            this.prevEnemyHp.set(eUuid, es.current + ear.current);
            eEnt.components.set(TargetComponent, { target: this.agentUuid });

            // Choose opponent AI archetype
            let kind: OpponentKind = 'heuristic';
            let slot = -1;
            if (this.forceOpponentKind) {
                kind = this.forceOpponentKind;
                if (kind === 'league' && leagueCount > 0) {
                    if (this.forceLeagueSlot >= 0 && leaguePolicies[this.forceLeagueSlot]) {
                        slot = this.forceLeagueSlot;
                    } else {
                        slot = Math.floor(this.rng() * leagueCount);
                    }
                } else if (kind === 'league') {
                    kind = 'heuristic';
                }
            } else {
                const roll = this.rng();
                if (leagueCount > 0 && roll < this.leagueProb) {
                    kind = 'league';
                    slot = Math.floor(this.rng() * leagueCount);
                } else if (roll < this.leagueProb + this.kiterProb) {
                    const sub = this.rng();
                    kind = sub < 0.45 ? 'kiter' : (sub < 0.72 ? 'sniper' : 'orbit');
                } else {
                    kind = 'heuristic';
                }
            }

            if (kind === 'heuristic') {
                eEnt.components.set(FollowComponent, undefined);
                eEnt.components.set(ShootAllWeaponsComponent, undefined);
            }
            this.enemies.push({
                uuid: eUuid,
                kind,
                leagueSlot: slot,
                strafeSign: this.rng() < 0.5 ? 1 : -1,
                strafeFlipTick: 15 + Math.floor(this.rng() * 20),
            });
        }

        agentEnt.components.set(TargetComponent, { target: this.enemies[0]!.uuid });

        // Fair 1-tick hitbox warmup
        this.world.step();
        return this.getObservationFor(this.agentUuid);
    }

    private isShipAlive(uuid: string): boolean {
        const ent = this.world.entities.get(uuid);
        if (!ent) return false;
        if (ent.components.has(DestructionStartedComponent)) return false;
        if (ent.components.get(DisabledComponent) === true) return false;
        const armor = ent.components.get(ArmorComponent);
        return !armor || armor.current > 0;
    }

    private buildSnapshotInto(uuid: string, out: DogfightThreatSnapshot): boolean {
        const ent = this.world.entities.get(uuid);
        if (!ent) return false;
        const mov = ent.components.get(MovementStateComponent);
        if (!mov) return false;
        const sh = ent.components.get(ShieldComponent);
        const ar = ent.components.get(ArmorComponent);
        const sRatio = sh && sh.max > 0 ? Math.max(0, sh.current / sh.max) : 0;
        const aRatio = ar && ar.max > 0 ? Math.max(0, ar.current / ar.max) : 0;
        const maxHp = (sh?.max ?? 0) + (ar?.max ?? 0);
        const curHp = Math.max(0, sh?.current ?? 0) + Math.max(0, ar?.current ?? 0);
        const prof = evaluateShipCombatProfile({
            shipId: ent.components.get(ShipComponent)?.id,
            botTier: ent.components.get(ConquestBotComponent)?.tier,
            shipData: ent.components.get(ShipDataComponent),
            shield: sh,
            armor: ar,
            weapons: ent.components.get(WeaponsStateComponent),
            outfits: ent.components.get(OutfitsStateComponent),
            movementPhysics: ent.components.get(MovementPhysicsComponent),
            gameData: this.gameData,
        });
        out.x = mov.position.x;
        out.y = mov.position.y;
        out.vx = mov.velocity.x;
        out.vy = mov.velocity.y;
        out.rotationRad = mov.rotation.angle;
        out.shieldRatio = sRatio;
        out.armorRatio = aRatio;
        out.hpRatio = maxHp > 0 ? curHp / maxHp : 0;
        out.combatRating = prof.combatRating;
        out.estWeaponRange = getEffectiveWeaponRange(ent.components.get(WeaponsStateComponent), this.gameData) ?? 700;
        return true;
    }

    public getObservationFor(selfUuid: string, out = new Float32Array(DOGFIGHT_OBS_DIM)): Float32Array {
        const selfEnt = this.world.entities.get(selfUuid);
        if (!selfEnt || !this.isShipAlive(selfUuid)) {
            out.fill(0);
            return out;
        }
        const mov = selfEnt.components.get(MovementStateComponent)!;
        const phys = selfEnt.components.get(MovementPhysicsComponent)!;
        const sh = selfEnt.components.get(ShieldComponent);
        const ar = selfEnt.components.get(ArmorComponent);
        const weapons = selfEnt.components.get(WeaponsStateComponent);
        const weaponsLocal = selfEnt.components.get(WeaponsComponent);
        const outfits = selfEnt.components.get(OutfitsStateComponent);

        // Find nearest & 2nd nearest living enemy ship (excluding bay fighters owned by self)
        let best1: string | undefined;
        let best2: string | undefined;
        let d1Sq = Infinity;
        let d2Sq = Infinity;
        const candidates = [this.agentUuid, ...this.enemies.map(e => e.uuid)];
        for (let i = 0; i < candidates.length; i++) {
            const cid = candidates[i]!;
            if (cid === selfUuid || !this.isShipAlive(cid)) continue;
            const cMov = this.world.entities.get(cid)?.components.get(MovementStateComponent);
            if (!cMov) continue;
            const dx = wrappedDelta(mov.position.x, cMov.position.x);
            const dy = wrappedDelta(mov.position.y, cMov.position.y);
            const dSq = dx * dx + dy * dy;
            if (dSq < d1Sq) {
                best2 = best1; d2Sq = d1Sq;
                best1 = cid; d1Sq = dSq;
            } else if (dSq < d2Sq) {
                best2 = cid; d2Sq = dSq;
            }
        }
        if (!best1 || !this.buildSnapshotInto(best1, SCRATCH_OBS_IN.primaryTarget)) {
            out.fill(0);
            return out;
        }
        const cache = getOrCreateDogfightCache(selfEnt);
        updateDogfightTemporalCache(
            cache,
            best1,
            SCRATCH_OBS_IN.primaryTarget.vx,
            SCRATCH_OBS_IN.primaryTarget.vy,
            SCRATCH_OBS_IN.primaryTarget.rotationRad,
            this.nowMs,
            SCRATCH_OBS_IN.primaryTarget,
        );
        selfEnt.components.set(TargetComponent, { target: best1 });

        if (best2 && this.buildSnapshotInto(best2, SCRATCH_SECOND)) {
            SCRATCH_OBS_IN.secondThreat = SCRATCH_SECOND;
        } else {
            SCRATCH_OBS_IN.secondThreat = undefined;
        }

        // Top 3 incoming hostile projectiles sorted by TCA with guided/urgency score
        let tca0 = 2.01, tca1 = 2.01, tca2 = 2.01;
        let pCount = 0;
        for (const ent of this.world.entities.values()) {
            if (!ent.components.has(ProjectileComponent)) continue;
            const src = ent.components.get(SourceComponent);
            const own = ent.components.get(OwnerComponent)?.owner;
            if (src === selfUuid || own === selfUuid) continue;
            const pm = ent.components.get(MovementStateComponent);
            if (!pm) continue;
            const rx = wrappedDelta(mov.position.x, pm.position.x);
            const ry = wrappedDelta(mov.position.y, pm.position.y);
            if (rx * rx + ry * ry > 900 * 900) continue;
            const rvx = pm.velocity.x - mov.velocity.x;
            const rvy = pm.velocity.y - mov.velocity.y;
            const vSq = rvx * rvx + rvy * rvy;
            const pId = ent.components.get(ProjectileComponent)!.id;
            const pWeap = this.gameData.data.Weapon.getCached(pId);
            const isGuided = Boolean(
                pWeap && pWeap.type === 'ProjectileWeaponData'
                && (pWeap.guidance === 'guided' || pWeap.guidance === 'rocket'),
            );
            const closingDot = -(rx * rvx + ry * rvy);
            if (!isGuided && closingDot <= 0) continue; // receding bullet
            const tca = vSq > 1e-3 ? Math.max(0, closingDot / vSq) : 2.0;
            if (tca > 2.0) continue;
            const missX = rx + rvx * tca;
            const missY = ry + rvy * tca;
            const missDist = Math.hypot(missX, missY);
            if (!isGuided && missDist > 220) continue; // wide miss
            const hitProx = Math.max(0, 1 - missDist / 160);
            const urg = isGuided ? 1.0 : clamp((1 - tca / 1.5) * (0.35 + 0.65 * hitProx), 0, 1);

            if (tca < tca0) {
                tca2 = tca1;
                SCRATCH_OBS_IN.projX2 = SCRATCH_OBS_IN.projX1; SCRATCH_OBS_IN.projY2 = SCRATCH_OBS_IN.projY1;
                SCRATCH_OBS_IN.projVx2 = SCRATCH_OBS_IN.projVx1; SCRATCH_OBS_IN.projVy2 = SCRATCH_OBS_IN.projVy1;
                SCRATCH_OBS_IN.projUrg2 = SCRATCH_OBS_IN.projUrg1;
                tca1 = tca0;
                SCRATCH_OBS_IN.projX1 = SCRATCH_OBS_IN.projX0; SCRATCH_OBS_IN.projY1 = SCRATCH_OBS_IN.projY0;
                SCRATCH_OBS_IN.projVx1 = SCRATCH_OBS_IN.projVx0; SCRATCH_OBS_IN.projVy1 = SCRATCH_OBS_IN.projVy0;
                SCRATCH_OBS_IN.projUrg1 = SCRATCH_OBS_IN.projUrg0;
                tca0 = tca;
                SCRATCH_OBS_IN.projX0 = pm.position.x; SCRATCH_OBS_IN.projY0 = pm.position.y;
                SCRATCH_OBS_IN.projVx0 = pm.velocity.x; SCRATCH_OBS_IN.projVy0 = pm.velocity.y;
                SCRATCH_OBS_IN.projUrg0 = urg;
                if (pCount < 3) pCount++;
            } else if (tca < tca1) {
                tca2 = tca1;
                SCRATCH_OBS_IN.projX2 = SCRATCH_OBS_IN.projX1; SCRATCH_OBS_IN.projY2 = SCRATCH_OBS_IN.projY1;
                SCRATCH_OBS_IN.projVx2 = SCRATCH_OBS_IN.projVx1; SCRATCH_OBS_IN.projVy2 = SCRATCH_OBS_IN.projVy1;
                SCRATCH_OBS_IN.projUrg2 = SCRATCH_OBS_IN.projUrg1;
                tca1 = tca;
                SCRATCH_OBS_IN.projX1 = pm.position.x; SCRATCH_OBS_IN.projY1 = pm.position.y;
                SCRATCH_OBS_IN.projVx1 = pm.velocity.x; SCRATCH_OBS_IN.projVy1 = pm.velocity.y;
                SCRATCH_OBS_IN.projUrg1 = urg;
                if (pCount < 3) pCount++;
            } else if (tca < tca2) {
                tca2 = tca;
                SCRATCH_OBS_IN.projX2 = pm.position.x; SCRATCH_OBS_IN.projY2 = pm.position.y;
                SCRATCH_OBS_IN.projVx2 = pm.velocity.x; SCRATCH_OBS_IN.projVy2 = pm.velocity.y;
                SCRATCH_OBS_IN.projUrg2 = urg;
                if (pCount < 3) pCount++;
            }
        }

        let primReady = 0;
        let secReady = 0;
        if (weapons) {
            for (const [wId, ws] of weapons) {
                if (ws.count <= 0) continue;
                const wd = this.gameData.data.Weapon.getCached(wId);
                if (!wd || wd.type === 'BayWeaponData') continue;
                const owed = weaponsLocal?.get(wId)?.shotsOwed ?? 1;
                const ready = owed >= 0.99 ? 1 : 0;
                if (wd.fireGroup === 'secondary') {
                    if (ready > secReady) secReady = ready;
                } else if (ready > primReady) {
                    primReady = ready;
                }
            }
        }

        const selfProf = evaluateShipCombatProfile({
            shipId: selfEnt.components.get(ShipComponent)?.id,
            botTier: selfEnt.components.get(ConquestBotComponent)?.tier,
            shipData: selfEnt.components.get(ShipDataComponent),
            shield: sh,
            armor: ar,
            weapons,
            outfits,
            movementPhysics: phys,
            gameData: this.gameData,
        });
        const caps = extractShipWeaponCapabilities(weapons, this.gameData, SCRATCH_WEAPON_CAPS, outfits);

        SCRATCH_OBS_IN.selfX = mov.position.x;
        SCRATCH_OBS_IN.selfY = mov.position.y;
        SCRATCH_OBS_IN.selfVx = mov.velocity.x;
        SCRATCH_OBS_IN.selfVy = mov.velocity.y;
        SCRATCH_OBS_IN.selfRotationRad = mov.rotation.angle;
        SCRATCH_OBS_IN.selfMaxVelocity = phys.maxVelocity;
        SCRATCH_OBS_IN.selfAccel = phys.acceleration;
        SCRATCH_OBS_IN.selfTurnRate = phys.turnRate;
        SCRATCH_OBS_IN.selfShieldRatio = sh && sh.max > 0 ? Math.max(0, sh.current / sh.max) : 0;
        SCRATCH_OBS_IN.selfArmorRatio = ar && ar.max > 0 ? Math.max(0, ar.current / ar.max) : 0;
        SCRATCH_OBS_IN.secAmmoRatio = caps.secAmmoRatio;
        SCRATCH_OBS_IN.primaryReady = primReady;
        SCRATCH_OBS_IN.secondaryReady = secReady;
        SCRATCH_OBS_IN.selfCombatRating = selfProf.combatRating;
        SCRATCH_OBS_IN.hasForwardGun = caps.hasForwardGun;
        SCRATCH_OBS_IN.hasTurret = caps.hasTurret;
        SCRATCH_OBS_IN.hasBeam = caps.hasBeam;
        SCRATCH_OBS_IN.primaryRange = caps.primaryRange;
        SCRATCH_OBS_IN.primaryShotSpeed = caps.primaryShotSpeed;
        SCRATCH_OBS_IN.projCount = pCount;

        return buildDogfightObservation(SCRATCH_OBS_IN, out);
    }

    private applyControlToEntity(uuid: string, actions: Float32Array): void {
        const ent = this.world.entities.get(uuid);
        if (!ent || !this.isShipAlive(uuid)) return;
        const mov = ent.components.get(MovementStateComponent)!;
        const phys = ent.components.get(MovementPhysicsComponent)!;
        const weapons = ent.components.get(WeaponsStateComponent);
        const tgtUuid = ent.components.get(TargetComponent)?.target;
        const tgtMov = tgtUuid ? this.world.entities.get(tgtUuid)?.components.get(MovementStateComponent) : undefined;
        const dist = tgtMov
            ? Math.hypot(wrappedDelta(mov.position.x, tgtMov.position.x), wrappedDelta(mov.position.y, tgtMov.position.y))
            : 9_999;
        applyDogfightFlightAction(mov, phys, actions);
        applyDogfightWeaponAction(weapons, this.gameData, tgtUuid, dist, actions);
    }

    public step(actions: Float32Array): {
        obs: Float32Array;
        reward: number;
        done: boolean;
        won: number;
        dmgDealt: number;
        dmgTaken: number;
    } {
        this.missedShotsThisStep = 0;

        // 1. Apply RL agent action
        this.applyControlToEntity(this.agentUuid, actions);

        // 2. Drive non-heuristic enemies (Kiter/Strafer & Self-Play League!) and retarget FFA enemies
        const livingIds = [this.agentUuid, ...this.enemies.map(e => e.uuid)].filter(id => this.isShipAlive(id));
        for (const ctrl of this.enemies) {
            if (!this.isShipAlive(ctrl.uuid)) continue;
            if (ctrl.kind === 'heuristic') {
                if (this.enemies.length > 1) {
                    const eEnt = this.world.entities.get(ctrl.uuid)!;
                    const eMov = eEnt.components.get(MovementStateComponent)!;
                    let bestId: string | undefined;
                    let bestDSq = Infinity;
                    for (const oid of livingIds) {
                        if (oid === ctrl.uuid) continue;
                        const om = this.world.entities.get(oid)?.components.get(MovementStateComponent);
                        if (!om) continue;
                        const dx = wrappedDelta(eMov.position.x, om.position.x);
                        const dy = wrappedDelta(eMov.position.y, om.position.y);
                        const dSq = dx * dx + dy * dy;
                        if (dSq < bestDSq) { bestDSq = dSq; bestId = oid; }
                    }
                    eEnt.components.set(TargetComponent, { target: bestId });
                }
            } else {
                this.getObservationFor(ctrl.uuid, SCRATCH_ENEMY_OBS);
                if (ctrl.kind === 'league' && ctrl.leagueSlot >= 0 && leaguePolicies[ctrl.leagueSlot]) {
                    evalDogfightPolicy(SCRATCH_ENEMY_OBS, SCRATCH_ENEMY_ACT, leaguePolicies[ctrl.leagueSlot]);
                } else if (ctrl.kind === 'sniper') {
                    computeSniperAction(SCRATCH_ENEMY_OBS, this.stepCount, ctrl, SCRATCH_ENEMY_ACT);
                } else if (ctrl.kind === 'orbit') {
                    computeOrbitAction(SCRATCH_ENEMY_OBS, this.stepCount, ctrl, SCRATCH_ENEMY_ACT);
                } else {
                    computeKiterAction(SCRATCH_ENEMY_OBS, this.stepCount, ctrl, SCRATCH_ENEMY_ACT);
                }
                this.applyControlToEntity(ctrl.uuid, SCRATCH_ENEMY_ACT);
            }
        }

        // 3. Step real NovaJS ECS physics!
        this.nowMs += STEP_MS;
        this.world.resources.get(TimeResource)!.time = this.nowMs;
        this.world.step();
        this.stepCount++;

        // 4. Compute rewards
        let reward = 0;
        let dmgDealtNorm = 0;
        let dmgTakenNorm = 0;

        const selfAlive = this.isShipAlive(this.agentUuid);
        const agentAfter = this.world.entities.get(this.agentUuid);
        const curSelfHp = selfAlive && agentAfter
            ? Math.max(0, agentAfter.components.get(ShieldComponent)?.current ?? 0)
              + Math.max(0, agentAfter.components.get(ArmorComponent)?.current ?? 0)
            : 0;
        const hpLost = Math.max(0, this.prevSelfHp - curSelfHp);
        dmgTakenNorm = hpLost / this.selfMaxHp;
        // Stronger damage-taken penalty (-1.45x) breaks head-on jousting & rewards real dodging!
        reward -= 1.45 * dmgTakenNorm;
        this.prevSelfHp = curSelfHp;

        let aliveEnemies = 0;
        let minEnemyDist = Infinity;
        const selfMov: MovementState | undefined = agentAfter?.components.get(MovementStateComponent);

        for (const ctrl of this.enemies) {
            const eUuid = ctrl.uuid;
            const alive = this.isShipAlive(eUuid);
            const eEnt = this.world.entities.get(eUuid);
            const curHp = alive && eEnt
                ? Math.max(0, eEnt.components.get(ShieldComponent)?.current ?? 0)
                  + Math.max(0, eEnt.components.get(ArmorComponent)?.current ?? 0)
                : 0;
            const prevHp = this.prevEnemyHp.get(eUuid) ?? 0;
            const maxHp = this.enemyMaxHp.get(eUuid) ?? 1;
            const dealt = Math.max(0, prevHp - curHp);
            if (dealt > 0) {
                const norm = dealt / maxHp;
                dmgDealtNorm += norm;
                reward += norm;
            }
            if (prevHp > 0 && !alive) {
                reward += 2.2; // Kill bonus
            }
            this.prevEnemyHp.set(eUuid, curHp);
            if (alive) {
                aliveEnemies++;
                if (selfMov) {
                    const em = eEnt?.components.get(MovementStateComponent);
                    if (em) {
                        const d = Math.hypot(
                            wrappedDelta(selfMov.position.x, em.position.x),
                            wrappedDelta(selfMov.position.y, em.position.y),
                        );
                        if (d < minEnemyDist) minEnemyDist = d;
                    }
                }
            }
        }
        this.totalDmgDealtNorm += dmgDealtNorm;
        this.totalDmgTakenNorm += dmgTakenNorm;

        // True missed-shot penalty (only expired misses)
        if (this.missedShotsThisStep > 0) {
            reward -= 0.002 * Math.min(3, this.missedShotsThisStep);
        }

        // Solar corona & outer perimeter hazard discipline (hardened for #32 strict guardian perimeter!)
        if (selfAlive && selfMov) {
            const rOrig = Math.hypot(selfMov.position.x, selfMov.position.y);
            if (rOrig < MEGA_STAR_CORONA_RADIUS || rOrig > MEGA_SAFE_RADIUS) {
                reward -= 0.14;
            } else {
                const starD = clamp((950 - rOrig) / (950 - MEGA_STAR_CORONA_RADIUS), 0, 1);
                const perimD = clamp((rOrig - 3_400) / (MEGA_SAFE_RADIUS - 3_400), 0, 1);
                if (rOrig > 1) {
                    const toStarX = -selfMov.position.x / rOrig;
                    const toStarY = -selfMov.position.y / rOrig;
                    const fwdX = Math.sin(selfMov.rotation.angle);
                    const fwdY = -Math.cos(selfMov.rotation.angle);
                    const dotStar = fwdX * toStarX + fwdY * toStarY;
                    if (starD > 0.30 && dotStar > 0.10) {
                        reward -= 0.045 * starD * dotStar;
                    }
                    if (perimD > 0.30 && -dotStar > 0.10) {
                        reward -= 0.045 * perimD * (-dotStar);
                    }
                }
            }
            if (dmgDealtNorm > 0 || minEnemyDist <= 1_100) {
                this.stallTicks = 0;
            } else {
                this.stallTicks++;
                if (this.stallTicks > 160) reward -= 0.012;
            }
        }

        let done = false;
        let won = 0;
        if (!selfAlive && aliveEnemies === 0) {
            reward -= 1.0;
            done = true;
            won = 0.5;
        } else if (!selfAlive) {
            reward -= 2.2;
            done = true;
            won = 0;
        } else if (aliveEnemies === 0) {
            done = true;
            won = 1;
        } else if (this.stepCount >= MAX_EPISODE_STEPS) {
            done = true;
            won = this.totalDmgDealtNorm > this.totalDmgTakenNorm + 0.05 ? 1 : 0;
        }

        const obs = done ? this.reset(this.stage) : this.getObservationFor(this.agentUuid);
        return { obs, reward, done, won, dmgDealt: dmgDealtNorm, dmgTaken: dmgTakenNorm };
    }
}

function decodeLeagueWeights(buf: Float32Array): DogfightMlpRuntime {
    let off = 0;
    const take = (len: number) => {
        const arr = new Float32Array(len);
        arr.set(buf.subarray(off, off + len));
        off += len;
        return arr;
    };
    const v3Count =
        DOGFIGHT_RES_H * DOGFIGHT_OBS_DIM + DOGFIGHT_RES_H
        + DOGFIGHT_RES_H * DOGFIGHT_RES_H + DOGFIGHT_RES_H
        + DOGFIGHT_RES_H * DOGFIGHT_RES_H + DOGFIGHT_RES_H
        + DOGFIGHT_ACT_DIM * DOGFIGHT_RES_H + DOGFIGHT_ACT_DIM
        + DOGFIGHT_ACT_DIM * DOGFIGHT_OBS_DIM;

    if (buf.length === v3Count) {
        const w1 = take(DOGFIGHT_RES_H * DOGFIGHT_OBS_DIM);
        const b1 = take(DOGFIGHT_RES_H);
        const w2 = take(DOGFIGHT_RES_H * DOGFIGHT_RES_H);
        const b2 = take(DOGFIGHT_RES_H);
        const w3 = take(DOGFIGHT_RES_H * DOGFIGHT_RES_H);
        const b3 = take(DOGFIGHT_RES_H);
        const w4 = take(DOGFIGHT_ACT_DIM * DOGFIGHT_RES_H);
        const b4 = take(DOGFIGHT_ACT_DIM);
        const wSkip = take(DOGFIGHT_ACT_DIM * DOGFIGHT_OBS_DIM);
        return {
            version: 3,
            arch: 'res_silu_rmsnorm',
            trained: true,
            obsDim: DOGFIGHT_OBS_DIM,
            h1: DOGFIGHT_RES_H,
            h2: DOGFIGHT_RES_H,
            actDim: DOGFIGHT_ACT_DIM,
            w1, b1, w2, b2, w3, b3, w4, b4, wSkip,
        };
    }

    const w1 = take(DOGFIGHT_V2_H1 * DOGFIGHT_V2_OBS_DIM);
    const b1 = take(DOGFIGHT_V2_H1);
    const w2 = take(DOGFIGHT_V2_H2 * DOGFIGHT_V2_H1);
    const b2 = take(DOGFIGHT_V2_H2);
    const w3 = take(DOGFIGHT_ACT_DIM * DOGFIGHT_V2_H2);
    const b3 = take(DOGFIGHT_ACT_DIM);
    return {
        version: 2,
        arch: 'mlp_tanh',
        trained: true,
        obsDim: DOGFIGHT_V2_OBS_DIM,
        h1: DOGFIGHT_V2_H1,
        h2: DOGFIGHT_V2_H2,
        actDim: DOGFIGHT_ACT_DIM,
        w1, b1, w2, b2, w3, b3,
    };
}

// Pre-seed League Slot 0 with the immutable v2 champion weights (or fallback to current committed weights)
// so v3 trains directly to beat v2 alongside #33 FollowAI and AceKiter!
function preloadChampionIntoSlot0(): void {
    try {
        const v3Snap = path.join(process.cwd(), 'tools/rl_dogfight/checkpoints/v3_champion_dogfight.json');
        const v2Snap = path.join(process.cwd(), 'tools/rl_dogfight/checkpoints/v2_champion_dogfight.json');
        const fallback = path.join(process.cwd(), 'nova/src/nova_plugin/conquest/dogfight_mlp_weights.json');
        const p = fs.existsSync(v3Snap) ? v3Snap : (fs.existsSync(v2Snap) ? v2Snap : fallback);
        if (fs.existsSync(p)) {
            const raw = JSON.parse(fs.readFileSync(p, 'utf8')) as DogfightMlpWeightsJson;
            const loaded = loadDogfightWeights(raw);
            if (loaded) {
                leaguePolicies[0] = loaded;
                if (leagueCount < 1) leagueCount = 1;
            }
        }
    } catch {
        // Ignore
    }
}

// Binary stdin/stdout worker loop
if (process.argv.includes('--worker')) {
    preloadChampionIntoSlot0();
    const retailLoaded = loadRetailGameDataSync();
    const synthData = buildConquestSimGameData();
    let envs: PersistentRealEcsDogfightEnv[] = [];
    let buf = Buffer.alloc(0);

    const writeFrame = (payload: Uint8Array) => {
        const hdr = Buffer.allocUnsafe(4);
        hdr.writeUInt32LE(payload.byteLength, 0);
        process.stdout.write(hdr);
        process.stdout.write(payload);
    };

    const handleMsg = (msg: Buffer) => {
        const cmd = msg.readUInt8(0);
        if (cmd === 1) {
            // INIT(numEnvs, stage, seed, forceRetailOnly)
            const numEnvs = msg.readUInt32LE(1);
            const stage = msg.readUInt32LE(5);
            const seed = msg.readUInt32LE(9);
            const flags = msg.length >= 17 ? msg.readUInt32LE(13) : 0;
            const forceRetail = (flags & 1) !== 0;
            const forceHeur = (flags & 2) !== 0;
            const forceKiter = (flags & 4) !== 0;
            const forceChamp = (flags & 8) !== 0;
            envs = [];
            const obsAll = new Float32Array(numEnvs * DOGFIGHT_OBS_DIM);
            for (let i = 0; i < numEnvs; i++) {
                const env = new PersistentRealEcsDogfightEnv(
                    seed + i * 7919,
                    stage,
                    retailLoaded.gameData,
                    synthData,
                    retailLoaded.isRetail,
                    {
                        forceRetailOnly: forceRetail,
                        forceOpponentKind: forceHeur ? 'heuristic' : (forceKiter ? 'kiter' : (forceChamp ? 'league' : undefined)),
                        forceLeagueSlot: forceChamp ? 0 : -1,
                    },
                );
                envs.push(env);
                obsAll.set(env.getObservationFor(env.agentUuid), i * DOGFIGHT_OBS_DIM);
            }
            writeFrame(new Uint8Array(obsAll.buffer));
        } else if (cmd === 2) {
            // SET_STAGE(stage, heurProb, kiterProb, leagueProb)
            const stage = msg.readUInt32LE(1);
            const heurProb = msg.readFloatLE(5);
            const kiterProb = msg.readFloatLE(9);
            const leagueProb = msg.readFloatLE(13);
            for (const env of envs) env.setMix(stage, heurProb, kiterProb, leagueProb);
            writeFrame(new Uint8Array([1]));
        } else if (cmd === 3) {
            // STEP(actions[N * 6])
            const n = envs.length;
            const outFloats = new Float32Array(n * (DOGFIGHT_OBS_DIM + 5));
            const actSlice = new Float32Array(DOGFIGHT_ACT_DIM);
            for (let i = 0; i < n; i++) {
                const byteBase = 1 + i * DOGFIGHT_ACT_DIM * 4;
                for (let k = 0; k < DOGFIGHT_ACT_DIM; k++) {
                    actSlice[k] = msg.readFloatLE(byteBase + k * 4);
                }
                const res = envs[i]!.step(actSlice);
                outFloats.set(res.obs, i * DOGFIGHT_OBS_DIM);
                const metaBase = n * DOGFIGHT_OBS_DIM + i * 5;
                outFloats[metaBase] = res.reward;
                outFloats[metaBase + 1] = res.done ? 1 : 0;
                outFloats[metaBase + 2] = res.won;
                outFloats[metaBase + 3] = res.dmgDealt;
                outFloats[metaBase + 4] = res.dmgTaken;
            }
            writeFrame(new Uint8Array(outFloats.buffer));
        } else if (cmd === 4) {
            process.exit(0);
        } else if (cmd === 5) {
            // SET_LEAGUE_SLOT(uint32 slot, float32 weights[])
            const slot = msg.readUInt32LE(1);
            const count = Math.floor((msg.byteLength - 5) / 4);
            const floats = new Float32Array(count);
            for (let i = 0; i < count; i++) {
                floats[i] = msg.readFloatLE(5 + i * 4);
            }
            if (slot >= 0 && slot < MAX_LEAGUE_SLOTS) {
                leaguePolicies[slot] = decodeLeagueWeights(floats);
                if (slot + 1 > leagueCount) leagueCount = slot + 1;
            }
            writeFrame(new Uint8Array([1]));
        } else if (cmd === 6) {
            // RESET_ALL(stage)
            const stage = msg.readUInt32LE(1);
            const obsAll = new Float32Array(envs.length * DOGFIGHT_OBS_DIM);
            for (let i = 0; i < envs.length; i++) {
                obsAll.set(envs[i]!.reset(stage), i * DOGFIGHT_OBS_DIM);
            }
            writeFrame(new Uint8Array(obsAll.buffer));
        }
    };

    process.stdin.on('data', (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 4) {
            const len = buf.readUInt32LE(0);
            if (buf.length < 4 + len) break;
            const msg = buf.subarray(4, 4 + len);
            buf = buf.subarray(4 + len);
            handleMsg(msg);
        }
    });
}
