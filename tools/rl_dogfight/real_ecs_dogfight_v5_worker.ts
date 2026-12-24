/**
 * Persistent-World Real NovaJS ECS Dogfight v5 Gym Worker (20 Hz, dt = 50ms).
 *
 * Trains Brain 1 v5 (`deepsets_gru_v5`: DeepSets over up to 12 projectiles + 6 threats
 * + 16-unit active-memory GRU + RMSNorm + SiLU + core(41) linear skip) DIRECTLY inside
 * the ACTUAL NovaJS TypeScript ECS using 100% REAL retail EV Nova ships, weapons,
 * SAT hitboxes, solar corona heat, perimeter, human-style archetypes, FULL-STRENGTH
 * recurrent frozen `v4-GRU` (Slot 0), frozen `v3` (Slot 1), and rolling `v5` self-play!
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
    copyDogfightCoreToV5,
    DOGFIGHT_ACT_DIM,
    DOGFIGHT_GRU_H,
    DOGFIGHT_OBS_DIM,
    DOGFIGHT_RES_H,
    DogfightMlpRuntime,
    DogfightMlpWeightsJson,
    DogfightObsInput,
    DogfightThreatSnapshot,
    evalDogfightPolicy,
    extractShipWeaponCapabilities,
    getOrCreateDogfightCache,
    loadDogfightWeights,
    packDogfightV5Proj,
    packDogfightV5Threat,
    SCRATCH_WEAPON_CAPS,
    updateDogfightTemporalCache,
    V5_CORE_DIM,
    V5_MAX_PROJS,
    V5_MAX_THREATS,
    V5_OBS_DIM,
    V5_PROJ_COUNT_OFF,
    V5_PROJ_DIM,
    V5_PROJ_H,
    V5_PROJ_OUT,
    V5_THR_COUNT_OFF,
    V5_THR_DIM,
    V5_THR_H,
    V5_THR_OUT,
    V5_TRUNK_IN,
    V7_GRU_H,
    V7_PROJ_H,
    V7_PROJ_HEADS,
    V7_PROJ_OUT,
    V7_RES_H,
    V7_THR_H,
    V7_THR_OUT,
    V7_TRUNK_IN,
} from '../../nova/src/nova_plugin/conquest/dogfight_mlp';
import fs from 'node:fs';
import path from 'node:path';
import { loadRetailGameDataSync } from './retail_game_data';

const STEP_MS = 50; // 20 Hz
const MAX_EPISODE_STEPS = 500; // 25s max bout

const RETAIL_TIERS: readonly (readonly string[])[] = [
    ['nova:128', 'nova:129', 'nova:155', 'nova:167'],
    ['nova:144', 'nova:135', 'nova:145', 'nova:156', 'nova:187'],
    ['nova:133', 'nova:137', 'nova:138', 'nova:157', 'nova:165'],
    ['nova:142', 'nova:152', 'nova:172', 'nova:139', 'nova:174'],
    ['nova:140', 'nova:141', 'nova:154', 'nova:175'],
    ['nova:143', 'nova:153'],
];

// Forward-gun agile ships (where v5 trails v4-GRU 14.1% vs 44.7% on Turret/Capital!)
const RETAIL_FAST_FIGHTERS: readonly string[] = [
    'nova:128', 'nova:129', 'nova:155', 'nova:167',
    'nova:144', 'nova:135', 'nova:145', 'nova:156', 'nova:187',
];

const SYNTHETIC_HULLS = [
    'nova:128', 'nova:187', 'nova:144', 'nova:133',
    'nova:137', 'nova:154', 'nova:141', 'nova:143',
] as const;

// Slot 0 = frozen v4-GRU champion, Slot 1 = frozen v3 champion, Slots 2..11 = rolling v5 self-play!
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
    gruHidden: Float32Array;
}

function computeKiterAction(obs: Float32Array, stepCount: number, ctrl: EnemyController, outAct: Float32Array): void {
    const dirX = obs[16]!, dirY = obs[17]!, dist = obs[18]! * 1_200;
    const leadX = obs[21]!, leadY = obs[22]!;
    const hasForward = obs[11]! > 0.5;
    const primRange = Math.max(350, obs[14]! * 1_200);
    const starDirX = obs[49]!, starDirY = obs[50]!, starDanger = obs[51]!, perimDanger = obs[52]!;
    if (stepCount >= ctrl.strafeFlipTick) {
        ctrl.strafeSign = -ctrl.strafeSign;
        ctrl.strafeFlipTick = stepCount + 18 + (stepCount % 17);
    }
    let desiredErr = Math.atan2(leadX, leadY);
    const leadAbs = Math.abs(desiredErr);
    if (starDanger > 0.45) desiredErr = Math.atan2(-starDirX, -starDirY);
    else if (perimDanger > 0.45) desiredErr = Math.atan2(starDirX, starDirY);
    else if (obs[38]! > 0.55) {
        const side = obs[34]! >= 0 ? -1 : 1;
        desiredErr = Math.atan2(-obs[37]! * side, obs[36]! * side);
    } else if (!hasForward || dist < primRange * 0.62) {
        const radial = clamp((dist - primRange * 0.68) / 260, -0.5, 0.5);
        desiredErr = Math.atan2(dirX, dirY) + ctrl.strafeSign * (Math.PI * 0.42 - radial);
    } else if (obs[6]! < 0.5) {
        desiredErr += ctrl.strafeSign * 0.28;
    }
    if (desiredErr > Math.PI) desiredErr -= 2 * Math.PI;
    if (desiredErr < -Math.PI) desiredErr += 2 * Math.PI;
    outAct[0] = clamp(desiredErr / 0.14, -1, 1);
    outAct[1] = Math.abs(desiredErr) < 1.15 ? 1 : 0;
    outAct[2] = 0;
    outAct[3] = (dist <= primRange * 1.02 && (!hasForward || leadAbs < 0.24)) ? 1 : 0;
    outAct[4] = (dist <= 1_100 && Math.abs(Math.atan2(dirX, dirY)) < 0.9) ? 1 : 0;
    outAct[5] = 0;
}

function computeSniperAction(obs: Float32Array, stepCount: number, ctrl: EnemyController, outAct: Float32Array): void {
    const dirX = obs[16]!, dirY = obs[17]!, dist = obs[18]! * 1_200;
    const leadX = obs[21]!, leadY = obs[22]!;
    const primReady = obs[6]! > 0.5, hasForward = obs[11]! > 0.5;
    const primRange = Math.max(420, obs[14]! * 1_200);
    const starDirX = obs[49]!, starDirY = obs[50]!, starDanger = obs[51]!, perimDanger = obs[52]!;
    const oppAiming = obs[57]!;
    if (stepCount >= ctrl.strafeFlipTick) {
        ctrl.strafeSign = -ctrl.strafeSign;
        ctrl.strafeFlipTick = stepCount + 28 + (stepCount % 19);
    }
    let desiredErr = Math.atan2(leadX, leadY);
    const leadAbs = Math.abs(desiredErr);
    let wantThrust = 1, wantBrake = 0;
    if (starDanger > 0.42) desiredErr = Math.atan2(-starDirX, -starDirY);
    else if (perimDanger > 0.42) desiredErr = Math.atan2(starDirX, starDirY);
    else if (obs[38]! > 0.50 || (oppAiming > 0.72 && dist < primRange * 0.75)) {
        desiredErr = Math.atan2(-dirX, -dirY) + ctrl.strafeSign * 0.55;
    } else if (dist < primRange * 0.48 && !primReady) {
        desiredErr = Math.atan2(-dirX, -dirY) + ctrl.strafeSign * 0.35;
    } else if (dist > primRange * 0.90) {
        desiredErr = Math.atan2(leadX, leadY);
    } else if (hasForward && leadAbs < 0.25 && oppAiming < 0.4) {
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

function computeOrbitAction(obs: Float32Array, stepCount: number, ctrl: EnemyController, outAct: Float32Array): void {
    const dirX = obs[16]!, dirY = obs[17]!, dist = obs[18]! * 1_200;
    const leadX = obs[21]!, leadY = obs[22]!;
    const hasForward = obs[11]! > 0.5, hasTurret = obs[12]! > 0.5;
    const primRange = Math.max(300, obs[14]! * 1_200);
    const starDirX = obs[49]!, starDirY = obs[50]!, starDanger = obs[51]!, perimDanger = obs[52]!;
    if (stepCount >= ctrl.strafeFlipTick) {
        ctrl.strafeSign = -ctrl.strafeSign;
        ctrl.strafeFlipTick = stepCount + 36 + (stepCount % 23);
    }
    const desiredOrbitDist = hasTurret ? Math.min(360, primRange * 0.55) : Math.min(440, primRange * 0.65);
    const radialBias = clamp((dist - desiredOrbitDist) / 280, -0.55, 0.55);
    let desiredErr = Math.atan2(dirX, dirY) + ctrl.strafeSign * (Math.PI * 0.48 - radialBias);
    if (starDanger > 0.42) desiredErr = Math.atan2(-starDirX, -starDirY);
    else if (perimDanger > 0.42) desiredErr = Math.atan2(starDirX, starDirY);
    else if (obs[38]! > 0.62) {
        const side = obs[34]! >= 0 ? -1 : 1;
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
const SCRATCH_OBS68 = new Float32Array(DOGFIGHT_OBS_DIM);
const SCRATCH_ENEMY_V5_OBS = new Float32Array(V5_OBS_DIM);
const SCRATCH_ENEMY_ACT = new Float32Array(DOGFIGHT_ACT_DIM);

// Zero-GC insertion buffers for v5 DeepSets packing
const SCRATCH_V5_PKEY = new Float64Array(V5_MAX_PROJS);
const SCRATCH_V5_PPX = new Float64Array(V5_MAX_PROJS);
const SCRATCH_V5_PPY = new Float64Array(V5_MAX_PROJS);
const SCRATCH_V5_PVX = new Float64Array(V5_MAX_PROJS);
const SCRATCH_V5_PVY = new Float64Array(V5_MAX_PROJS);
const SCRATCH_V5_PGD = new Uint8Array(V5_MAX_PROJS);
const SCRATCH_V5_TDSQ = new Float64Array(V5_MAX_THREATS);
const SCRATCH_V5_TIDS: string[] = new Array(V5_MAX_THREATS).fill('');

export class PersistentRealEcsDogfightV5Env {
    public world: World;
    public gameData: GameDataInterface;
    public agentUuid = 'agent-0';
    public enemies: EnemyController[] = [];
    public stage = 1;
    public heurProb = 0.35;
    public kiterProb = 0.35;
    public leagueProb = 0.30;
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
    private forceFastFighter = false;
    private fastFighterMix = false;
    private usePerpMiss = false;
    private v65LeagueMix = false;
    private v78LeagueMix = false;
    private champSelfPlayMix = false;
    private highMobilityFinisher = false;
    private hardDodgePenalty = 1.45;
    private forceOpponentKind: OpponentKind | null = null;
    private forceLeagueSlot = -1;

    constructor(
        seed: number,
        stage: number,
        retailData: GameDataInterface,
        synthData: GameDataInterface,
        hasRetail: boolean,
        options?: {
            forceRetailOnly?: boolean;
            forceFastFighter?: boolean;
            fastFighterMix?: boolean;
            usePerpMiss?: boolean;
            hardDodge?: boolean;
            extraHardDodge?: boolean;
            v65LeagueMix?: boolean;
            v78LeagueMix?: boolean;
            champSelfPlayMix?: boolean;
            highMobilityFinisher?: boolean;
            forceOpponentKind?: OpponentKind;
            forceLeagueSlot?: number;
        },
    ) {
        this.rng = mulberry32(seed);
        this.stage = stage;
        this.retailGameData = retailData;
        this.synthGameData = synthData;
        this.hasRetail = hasRetail;
        this.gameData = hasRetail ? retailData : synthData;
        this.forceRetailOnly = Boolean(options?.forceRetailOnly);
        this.forceFastFighter = Boolean(options?.forceFastFighter);
        this.fastFighterMix = Boolean(options?.fastFighterMix);
        this.usePerpMiss = Boolean(options?.usePerpMiss);
        this.v65LeagueMix = Boolean(options?.v65LeagueMix);
        this.v78LeagueMix = Boolean(options?.v78LeagueMix);
        this.champSelfPlayMix = Boolean(options?.champSelfPlayMix);
        this.highMobilityFinisher = Boolean(options?.highMobilityFinisher);
        this.hardDodgePenalty = options?.extraHardDodge ? 2.05 : (options?.hardDodge ? 1.85 : 1.45);
        this.forceOpponentKind = options?.forceOpponentKind ?? null;
        this.forceLeagueSlot = options?.forceLeagueSlot ?? -1;

        this.world = new World('rl-real-ecs-dogfight-v5');
        this.world.resources.set(GameDataResource, this.gameData);
        this.world.resources.set(SystemIdResource, 'nova:130');
        this.world.resources.set(PlatformResource, 'node');
        this.world.resources.set(RealmModeResource, 'ffa_mega');
        this.world.resources.set(EntityBudgetResource, createEntityBudget('modern'));

        const plugins = [
            TimePlugin, CreateTimePlugin, EntityBudgetPlugin, ReturnToQueuePlugin,
            PlatformPlugin, DeltaPlugin, ShipPlugin, AnimationPlugin, MegaSystemPlugin,
            MovementPlugin, DeathPlugin, FireWeaponPlugin, ProjectilePlugin, WeaponPlugin,
            OutfitPlugin, CollisionsPlugin, HealthPlugin, TargetPlugin, BeamPlugin,
            BlastPlugin, BayFighterAIPlugin,
        ];
        for (const p of plugins) this.world.addPlugin(p);
        this.world.addSystem(FollowAI);
        this.world.addSystem(ShootAllWeaponsAI);

        this.world.addSystem(new System({
            name: 'RlV5SyncHitbox',
            before: [CollisionSystem],
            args: [AnimationComponent, Optional(HitboxHullComponent), GameDataResource, GetEntity] as const,
            step(animation, existingHull, gd, entity) {
                if (existingHull || entity.components.has(ProjectileComponent)) return;
                const spriteSheet = gd.data.SpriteSheet.getCached(animation.images.baseImage.id);
                const frame0 = spriteSheet?.hulls[0];
                if (!frame0 || frame0.length === 0) return;
                entity.components.set(
                    HitboxHullComponent,
                    new CompositeHull(frame0.map(satPolygonFromConvexHull)),
                );
            },
        }));

        this.world.addSystem(new System({
            name: 'RlV5TrackMissedShots',
            events: [ProjectileExpireEvent],
            args: [Optional(SourceComponent)] as const,
            step: (src) => {
                if (src === this.agentUuid) this.missedShotsThisStep++;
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
        this.nowMs += 10_000;
        this.stallTicks = 0;
        this.totalDmgDealtNorm = 0;
        this.totalDmgTakenNorm = 0;
        this.missedShotsThisStep = 0;
        this.enemies = [];
        this.prevEnemyHp.clear();
        this.enemyMaxHp.clear();

        for (const key of [...this.world.entities.keys()]) {
            if (key === 'singleton') continue;
            this.world.entities.delete(key);
        }

        const useRetail = this.hasRetail && (this.forceRetailOnly || this.rng() < 0.90);
        this.gameData = useRetail ? this.retailGameData : this.synthGameData;
        this.world.resources.set(GameDataResource, this.gameData);
        this.world.resources.set(EntityBudgetResource, createEntityBudget('modern'));
        const time = this.world.resources.get(TimeResource)!;
        time.fixedDelta_ms = STEP_MS;
        time.time = this.nowMs;

        const numEnemies = stage >= 3 ? 3 : 1;

        let baseBucket = 0;
        let pickHullFromBucket: (bucket: number) => string;
        if (useRetail && (this.forceFastFighter || (this.fastFighterMix && this.rng() < 0.50))) {
            baseBucket = this.rng() < 0.5 ? 0 : 1;
            pickHullFromBucket = () => RETAIL_FAST_FIGHTERS[Math.floor(this.rng() * RETAIL_FAST_FIGHTERS.length)]!;
        } else if (useRetail) {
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

        const cAng = this.rng() * Math.PI * 2;
        const hazRoll = this.rng();
        let cRad: number;
        if (hazRoll < 0.22) cRad = 420 + this.rng() * 430;
        else if (hazRoll < 0.34) cRad = 3_850 + this.rng() * 600;
        else cRad = 1_050 + this.rng() * 2_350;
        const cx = Math.cos(cAng) * cRad;
        const cy = Math.sin(cAng) * cRad;
        const sepDist = 340 + this.rng() * 440;
        const a0 = this.rng() * Math.PI * 2;

        const spawnShip = (
            id: string, hullId: string, tier: number,
            x: number, y: number, heading: number, govtId: number, backend: 'rl' | 'heuristic',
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
            mov.velocity = new Vector((this.rng() - 0.5) * 40, (this.rng() - 0.5) * 40);
            applyConquestBotHullAndOutfitsSync(ent, shipData, undefined, this.gameData, {
                name: id, restoreHealth: true,
            });
            const botState: ConquestBotState = {
                callsign: id, botId: id, mode: 'attack', factionGovt: govtId,
                homeSystem: 'nova:130', tier, gatheredCredits: 0,
                lastModeSwitchAt: this.nowMs, upgradePending: false,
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
        const agentEnt = spawnShip(
            this.agentUuid, selfHull, baseBucket, ax, ay,
            Math.atan2(cx - ax, -(cy - ay)) + (this.rng() - 0.5) * 1.4,
            FEDERATION_GOVT, 'rl',
        );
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
            const eHull = stage === 1 && this.rng() < 0.5 ? selfHull : pickHullFromBucket(eBucket);
            const ea = a0 + ((e + 1) / (numEnemies + 1)) * Math.PI * 2 + (this.rng() - 0.5) * 0.25;
            const ex = cx + Math.cos(ea) * sepDist * 0.5;
            const ey = cy + Math.sin(ea) * sepDist * 0.5;
            const eUuid = `enemy-${this.episodeCounter}-${e}`;
            const eEnt = spawnShip(
                eUuid, eHull, eBucket, ex, ey,
                Math.atan2(cx - ex, -(cy - ey)) + (this.rng() - 0.5) * 1.4,
                AURORAN_GOVT + e, 'heuristic',
            );
            const es = eEnt.components.get(ShieldComponent)!;
            const ear = eEnt.components.get(ArmorComponent)!;
            this.enemyMaxHp.set(eUuid, Math.max(1, es.max + ear.max));
            this.prevEnemyHp.set(eUuid, es.current + ear.current);
            eEnt.components.set(TargetComponent, { target: this.agentUuid });

            let kind: OpponentKind = 'heuristic';
            let slot = -1;
            if (this.forceOpponentKind) {
                kind = this.forceOpponentKind;
                if (kind === 'league' && leagueCount > 0) {
                    slot = this.forceLeagueSlot >= 0 && leaguePolicies[this.forceLeagueSlot]
                        ? this.forceLeagueSlot
                        : Math.floor(this.rng() * leagueCount);
                } else if (kind === 'league') {
                    kind = 'heuristic';
                }
            } else {
                const roll = this.rng();
                if (leagueCount > 0 && roll < this.leagueProb) {
                    kind = 'league';
                    // Bias toward top champions so policy climbs monotonically without forgetting!
                    if (this.champSelfPlayMix && leagueCount >= 4) {
                        const lr = this.rng();
                        if (lr < 0.50 && leaguePolicies[3]) slot = 3;      // 50% live champion self-play!
                        else if (lr < 0.70 && leaguePolicies[2]) slot = 2; // 20% STE W1A1-112
                        else if (lr < 0.85 && leaguePolicies[1]) slot = 1; // 15% v3 ResNet
                        else slot = 0;                                     // 15% v4-GRU
                    } else if (this.v78LeagueMix && leagueCount >= 3) {
                        const lr = this.rng();
                        if (lr < 0.32 && leaguePolicies[1]) slot = 1;      // Heavy v3 ResNet pressure (fixes 44.9% hole!)
                        else if (lr < 0.57 && leaguePolicies[2]) slot = 2; // v6 champion
                        else if (lr < 0.77 && leaguePolicies[0]) slot = 0; // v4-GRU champion
                        else if (leagueCount > 3) slot = 3 + Math.floor(this.rng() * (leagueCount - 3));
                        else slot = 2;
                    } else if (this.v65LeagueMix && leagueCount >= 3) {
                        const lr = this.rng();
                        if (lr < 0.40 && leaguePolicies[2]) slot = 2;      // v6 champion
                        else if (lr < 0.65 && leaguePolicies[0]) slot = 0; // v4-GRU champion
                        else if (lr < 0.77 && leaguePolicies[1]) slot = 1; // v3 ResNet champion
                        else if (leagueCount > 3) slot = 3 + Math.floor(this.rng() * (leagueCount - 3));
                        else slot = 2;
                    } else if (leagueCount <= 2) {
                        slot = this.rng() < 0.72 ? 0 : 1;
                    } else if (this.rng() < 0.60 && leaguePolicies[0]) {
                        slot = 0; // Heavy pressure vs v4-GRU!
                    } else if (this.rng() < 0.25 && leaguePolicies[1]) {
                        slot = 1; // Keep pressure vs v3!
                    } else {
                        slot = 2 + Math.floor(this.rng() * (leagueCount - 2));
                    }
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
                uuid: eUuid, kind, leagueSlot: slot,
                strafeSign: this.rng() < 0.5 ? 1 : -1,
                strafeFlipTick: 15 + Math.floor(this.rng() * 20),
                gruHidden: new Float32Array(V7_GRU_H),
            });
        }

        agentEnt.components.set(TargetComponent, { target: this.enemies[0]!.uuid });
        this.world.step();
        return this.getV5ObservationFor(this.agentUuid);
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
        const maxHp = (sh?.max ?? 0) + (ar?.max ?? 0);
        const curHp = Math.max(0, sh?.current ?? 0) + Math.max(0, ar?.current ?? 0);
        const prof = evaluateShipCombatProfile({
            shipId: ent.components.get(ShipComponent)?.id,
            botTier: ent.components.get(ConquestBotComponent)?.tier,
            shipData: ent.components.get(ShipDataComponent),
            shield: sh, armor: ar,
            weapons: ent.components.get(WeaponsStateComponent),
            ownedOutfits: ent.components.get(ConquestBotComponent)?.ownedOutfits,
            movementPhysics: ent.components.get(MovementPhysicsComponent),
            gameData: this.gameData,
        });
        out.x = mov.position.x;
        out.y = mov.position.y;
        out.vx = mov.velocity.x;
        out.vy = mov.velocity.y;
        out.rotationRad = mov.rotation.angle;
        out.shieldRatio = sh && sh.max > 0 ? Math.max(0, sh.current / sh.max) : 0;
        out.armorRatio = ar && ar.max > 0 ? Math.max(0, ar.current / ar.max) : 0;
        out.hpRatio = maxHp > 0 ? curHp / maxHp : 0;
        out.combatRating = prof.combatRating;
        out.estWeaponRange = getEffectiveWeaponRange(ent.components.get(WeaponsStateComponent), this.gameData) ?? 700;
        return true;
    }

    /** Populates both SCRATCH_OBS68 (for v3/v4/archetypes) and optionally outV5 (169 floats). */
    public getObservationsFor(selfUuid: string, outObs68: Float32Array, outV5?: Float32Array, forcePerpMiss?: boolean): boolean {
        const selfEnt = this.world.entities.get(selfUuid);
        if (!selfEnt || !this.isShipAlive(selfUuid)) {
            outObs68.fill(0);
            if (outV5) outV5.fill(0);
            return false;
        }
        const mov = selfEnt.components.get(MovementStateComponent)!;
        const phys = selfEnt.components.get(MovementPhysicsComponent)!;
        const sh = selfEnt.components.get(ShieldComponent);
        const ar = selfEnt.components.get(ArmorComponent);
        const weapons = selfEnt.components.get(WeaponsStateComponent);
        const weaponsLocal = selfEnt.components.get(WeaponsComponent);
        const outfits = selfEnt.components.get(OutfitsStateComponent);

        const candidates = [this.agentUuid, ...this.enemies.map(e => e.uuid)];
        let best1: string | undefined;
        let best2: string | undefined;
        let d1Sq = Infinity, d2Sq = Infinity;
        for (let i = 0; i < candidates.length; i++) {
            const cid = candidates[i]!;
            if (cid === selfUuid || !this.isShipAlive(cid)) continue;
            const cMov = this.world.entities.get(cid)?.components.get(MovementStateComponent);
            if (!cMov) continue;
            const dx = wrappedDelta(mov.position.x, cMov.position.x);
            const dy = wrappedDelta(mov.position.y, cMov.position.y);
            const dSq = dx * dx + dy * dy;
            if (dSq < d1Sq) { best2 = best1; d2Sq = d1Sq; best1 = cid; d1Sq = dSq; }
            else if (dSq < d2Sq) { best2 = cid; d2Sq = dSq; }
        }
        if (!best1 || !this.buildSnapshotInto(best1, SCRATCH_OBS_IN.primaryTarget)) {
            outObs68.fill(0);
            if (outV5) outV5.fill(0);
            return false;
        }
        const cache = getOrCreateDogfightCache(selfEnt);
        updateDogfightTemporalCache(
            cache, best1,
            SCRATCH_OBS_IN.primaryTarget.vx, SCRATCH_OBS_IN.primaryTarget.vy,
            SCRATCH_OBS_IN.primaryTarget.rotationRad, this.nowMs, SCRATCH_OBS_IN.primaryTarget,
        );
        selfEnt.components.set(TargetComponent, { target: best1 });
        SCRATCH_OBS_IN.secondThreat = (best2 && this.buildSnapshotInto(best2, SCRATCH_SECOND))
            ? SCRATCH_SECOND
            : undefined;

        // Collect top-3 (for v3/v4) AND top-12 (for v5 DeepSets) incoming hostile projectiles in one pass!
        let tca0 = 2.01, tca1 = 2.01, tca2 = 2.01, pCount = 0;
        let vpCount = 0;
        for (const ent of this.world.entities.values()) {
            if (!ent.components.has(ProjectileComponent)) continue;
            const src = ent.components.get(SourceComponent);
            const own = ent.components.get(OwnerComponent)?.owner;
            if (src === selfUuid || own === selfUuid) continue;
            const pm = ent.components.get(MovementStateComponent);
            if (!pm) continue;
            const rx = wrappedDelta(mov.position.x, pm.position.x);
            const ry = wrappedDelta(mov.position.y, pm.position.y);
            const dSq = rx * rx + ry * ry;
            if (dSq > 950 * 950) continue;
            const rvx = pm.velocity.x - mov.velocity.x;
            const rvy = pm.velocity.y - mov.velocity.y;
            const vSq = rvx * rvx + rvy * rvy;
            const pWeap = this.gameData.data.Weapon.getCached(ent.components.get(ProjectileComponent)!.id);
            const isGuided = pWeap && pWeap.type === 'ProjectileWeaponData'
                && (pWeap.guidance === 'guided' || pWeap.guidance === 'rocket') ? 1 : 0;
            const closingDot = -(rx * rvx + ry * rvy);
            if (!isGuided && closingDot <= 0) continue;
            const tca = vSq > 1e-3 ? Math.max(0, closingDot / vSq) : 2.2;
            if (tca > 2.2) continue;
            const missDist = Math.hypot(rx + rvx * tca, ry + rvy * tca);
            if (!isGuided && missDist > 280) continue;

            if (outV5) {
                const key = isGuided ? tca * 0.55 : tca;
                if (vpCount < V5_MAX_PROJS || key < SCRATCH_V5_PKEY[V5_MAX_PROJS - 1]!) {
                    let pos = vpCount < V5_MAX_PROJS ? vpCount : V5_MAX_PROJS - 1;
                    if (vpCount < V5_MAX_PROJS) vpCount++;
                    while (pos > 0 && key < SCRATCH_V5_PKEY[pos - 1]!) {
                        SCRATCH_V5_PKEY[pos] = SCRATCH_V5_PKEY[pos - 1]!;
                        SCRATCH_V5_PPX[pos] = SCRATCH_V5_PPX[pos - 1]!;
                        SCRATCH_V5_PPY[pos] = SCRATCH_V5_PPY[pos - 1]!;
                        SCRATCH_V5_PVX[pos] = SCRATCH_V5_PVX[pos - 1]!;
                        SCRATCH_V5_PVY[pos] = SCRATCH_V5_PVY[pos - 1]!;
                        SCRATCH_V5_PGD[pos] = SCRATCH_V5_PGD[pos - 1]!;
                        pos--;
                    }
                    SCRATCH_V5_PKEY[pos] = key;
                    SCRATCH_V5_PPX[pos] = pm.position.x;
                    SCRATCH_V5_PPY[pos] = pm.position.y;
                    SCRATCH_V5_PVX[pos] = pm.velocity.x;
                    SCRATCH_V5_PVY[pos] = pm.velocity.y;
                    SCRATCH_V5_PGD[pos] = isGuided;
                }
            }

            if (dSq <= 900 * 900 && tca <= 2.0 && (isGuided || missDist <= 220)) {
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
        }

        let primReady = 0, secReady = 0;
        if (weapons) {
            for (const [wId, ws] of weapons) {
                if (ws.count <= 0) continue;
                const wd = this.gameData.data.Weapon.getCached(wId);
                if (!wd || wd.type === 'BayWeaponData') continue;
                const owed = weaponsLocal?.get(wId)?.shotsOwed ?? 1;
                const ready = owed >= 0.99 ? 1 : 0;
                if (wd.fireGroup === 'secondary') { if (ready > secReady) secReady = ready; }
                else if (ready > primReady) primReady = ready;
            }
        }

        const selfProf = evaluateShipCombatProfile({
            shipId: selfEnt.components.get(ShipComponent)?.id,
            botTier: selfEnt.components.get(ConquestBotComponent)?.tier,
            shipData: selfEnt.components.get(ShipDataComponent),
            shield: sh, armor: ar, weapons,
            ownedOutfits: selfEnt.components.get(ConquestBotComponent)?.ownedOutfits,
            movementPhysics: phys, gameData: this.gameData,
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
        buildDogfightObservation(SCRATCH_OBS_IN, outObs68);

        if (outV5) {
            copyDogfightCoreToV5(outObs68, outV5);
            const theta = mov.rotation.angle;
            const sinT = Math.sin(theta), cosT = Math.cos(theta);
            outV5[V5_PROJ_COUNT_OFF] = vpCount;
            const perp = forcePerpMiss ?? this.usePerpMiss;
            for (let k = 0; k < vpCount; k++) {
                packDogfightV5Proj(
                    outV5, k,
                    mov.position.x, mov.position.y, mov.velocity.x, mov.velocity.y, cosT, sinT,
                    SCRATCH_V5_PPX[k]!, SCRATCH_V5_PPY[k]!, SCRATCH_V5_PVX[k]!, SCRATCH_V5_PVY[k]!,
                    SCRATCH_V5_PGD[k]!,
                    perp,
                );
            }
            let vtCount = 0;
            for (let i = 0; i < candidates.length; i++) {
                const cid = candidates[i]!;
                if (cid === selfUuid || cid === best1 || !this.isShipAlive(cid)) continue;
                const cMov = this.world.entities.get(cid)?.components.get(MovementStateComponent);
                if (!cMov) continue;
                const dx = wrappedDelta(mov.position.x, cMov.position.x);
                const dy = wrappedDelta(mov.position.y, cMov.position.y);
                const dSq = dx * dx + dy * dy;
                if (vtCount < V5_MAX_THREATS || dSq < SCRATCH_V5_TDSQ[V5_MAX_THREATS - 1]!) {
                    let pos = vtCount < V5_MAX_THREATS ? vtCount : V5_MAX_THREATS - 1;
                    if (vtCount < V5_MAX_THREATS) vtCount++;
                    while (pos > 0 && dSq < SCRATCH_V5_TDSQ[pos - 1]!) {
                        SCRATCH_V5_TDSQ[pos] = SCRATCH_V5_TDSQ[pos - 1]!;
                        SCRATCH_V5_TIDS[pos] = SCRATCH_V5_TIDS[pos - 1]!;
                        pos--;
                    }
                    SCRATCH_V5_TDSQ[pos] = dSq;
                    SCRATCH_V5_TIDS[pos] = cid;
                }
            }
            outV5[V5_THR_COUNT_OFF] = vtCount;
            for (let k = 0; k < vtCount; k++) {
                if (this.buildSnapshotInto(SCRATCH_V5_TIDS[k]!, SCRATCH_SECOND)) {
                    packDogfightV5Threat(
                        outV5, k,
                        mov.position.x, mov.position.y, mov.velocity.x, mov.velocity.y, cosT, sinT,
                        SCRATCH_SECOND.x, SCRATCH_SECOND.y, SCRATCH_SECOND.vx, SCRATCH_SECOND.vy,
                        SCRATCH_SECOND.rotationRad, SCRATCH_SECOND.hpRatio,
                        selfProf.combatRating, SCRATCH_SECOND.combatRating,
                    );
                }
            }
        }
        return true;
    }

    public getV5ObservationFor(selfUuid: string, outV5 = new Float32Array(V5_OBS_DIM)): Float32Array {
        this.getObservationsFor(selfUuid, SCRATCH_OBS68, outV5);
        return outV5;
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
        obs: Float32Array; reward: number; done: boolean; won: number; dmgDealt: number; dmgTaken: number;
    } {
        this.missedShotsThisStep = 0;
        this.applyControlToEntity(this.agentUuid, actions);

        const livingIds = [this.agentUuid, ...this.enemies.map(e => e.uuid)].filter(id => this.isShipAlive(id));
        for (const ctrl of this.enemies) {
            if (!this.isShipAlive(ctrl.uuid)) continue;
            if (ctrl.kind === 'heuristic') {
                if (this.enemies.length > 1) {
                    const eEnt = this.world.entities.get(ctrl.uuid)!;
                    const eMov = eEnt.components.get(MovementStateComponent)!;
                    let bestId: string | undefined, bestDSq = Infinity;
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
            } else if (ctrl.kind === 'league' && ctrl.leagueSlot >= 0 && leaguePolicies[ctrl.leagueSlot]) {
                const pol = leaguePolicies[ctrl.leagueSlot]!;
                if (
                    pol.arch === 'deepsets_gru_v5'
                    || pol.arch === 'attn_gru_v6'
                    || pol.arch === 'dual_attn_gru28_v7'
                    || pol.arch === 'bitnet_w1a1_v1'
                    || pol.arch === 'bitnet_w158_v1'
                ) {
                    const usePerp = pol.arch !== 'deepsets_gru_v5';
                    this.getObservationsFor(ctrl.uuid, SCRATCH_OBS68, SCRATCH_ENEMY_V5_OBS, usePerp);
                    evalDogfightPolicy(SCRATCH_ENEMY_V5_OBS, SCRATCH_ENEMY_ACT, pol, ctrl.gruHidden);
                } else {
                    this.getObservationsFor(ctrl.uuid, SCRATCH_OBS68);
                    evalDogfightPolicy(SCRATCH_OBS68, SCRATCH_ENEMY_ACT, pol, ctrl.gruHidden);
                }
                this.applyControlToEntity(ctrl.uuid, SCRATCH_ENEMY_ACT);
            } else {
                this.getObservationsFor(ctrl.uuid, SCRATCH_OBS68);
                if (ctrl.kind === 'sniper') computeSniperAction(SCRATCH_OBS68, this.stepCount, ctrl, SCRATCH_ENEMY_ACT);
                else if (ctrl.kind === 'orbit') computeOrbitAction(SCRATCH_OBS68, this.stepCount, ctrl, SCRATCH_ENEMY_ACT);
                else computeKiterAction(SCRATCH_OBS68, this.stepCount, ctrl, SCRATCH_ENEMY_ACT);
                this.applyControlToEntity(ctrl.uuid, SCRATCH_ENEMY_ACT);
            }
        }

        this.nowMs += STEP_MS;
        this.world.resources.get(TimeResource)!.time = this.nowMs;
        this.world.step();
        this.stepCount++;

        let reward = 0, dmgDealtNorm = 0, dmgTakenNorm = 0;
        const selfAlive = this.isShipAlive(this.agentUuid);
        const agentAfter = this.world.entities.get(this.agentUuid);
        const curSelfHp = selfAlive && agentAfter
            ? Math.max(0, agentAfter.components.get(ShieldComponent)?.current ?? 0)
              + Math.max(0, agentAfter.components.get(ArmorComponent)?.current ?? 0)
            : 0;
        dmgTakenNorm = Math.max(0, this.prevSelfHp - curSelfHp) / this.selfMaxHp;
        reward -= this.hardDodgePenalty * dmgTakenNorm;
        this.prevSelfHp = curSelfHp;

        let aliveEnemies = 0, minEnemyDist = Infinity;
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
            if (prevHp > 0 && !alive) reward += 2.2;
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

        if (this.missedShotsThisStep > 0) {
            reward -= 0.002 * Math.min(3, this.missedShotsThisStep);
        }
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
                    const dotStar = Math.sin(selfMov.rotation.angle) * toStarX - Math.cos(selfMov.rotation.angle) * toStarY;
                    if (starD > 0.30 && dotStar > 0.10) reward -= 0.045 * starD * dotStar;
                    if (perimD > 0.30 && -dotStar > 0.10) reward -= 0.045 * perimD * (-dotStar);
                }
            }
            if (this.highMobilityFinisher && aliveEnemies > 0) {
                const spd = Math.hypot(selfMov.velocity.x, selfMov.velocity.y);
                const maxV = Math.max(40, agentAfter?.components.get(MovementPhysicsComponent)?.maxVelocity ?? 200);
                // Small penalty for turtling/stalling at low throttle/speed so agent finishes kills cleanly!
                if (minEnemyDist > 260 && (spd / maxV) < 0.55) {
                    reward -= 0.004 * (0.55 - spd / maxV);
                }
            }
            if (dmgDealtNorm > 0 || minEnemyDist <= 1_100) this.stallTicks = 0;
            else {
                this.stallTicks++;
                if (this.stallTicks > 160) reward -= 0.012;
            }
        }

        let done = false, won = 0;
        if (!selfAlive && aliveEnemies === 0) { reward -= 1.0; done = true; won = 0.5; }
        else if (!selfAlive) { reward -= 2.2; done = true; won = 0; }
        else if (aliveEnemies === 0) { done = true; won = 1; }
        else if (this.stepCount >= MAX_EPISODE_STEPS) {
            done = true;
            // In highMobilityFinisher mode, timeouts give NO free win — must actually finish the kill!
            won = this.highMobilityFinisher
                ? 0
                : (this.totalDmgDealtNorm > this.totalDmgTakenNorm + 0.05 ? 1 : 0);
        }

        const obs = done ? this.reset(this.stage) : this.getV5ObservationFor(this.agentUuid);
        return { obs, reward, done, won, dmgDealt: dmgDealtNorm, dmgTaken: dmgTakenNorm };
    }
}

function decodeV5LeagueWeights(buf: Float32Array): DogfightMlpRuntime {
    let off = 0;
    const take = (len: number) => {
        const arr = new Float32Array(len);
        arr.set(buf.subarray(off, off + len));
        off += len;
        return arr;
    };
    const v5Count =
        V5_PROJ_H * V5_PROJ_DIM + V5_PROJ_H + V5_PROJ_OUT * V5_PROJ_H + V5_PROJ_OUT
        + V5_THR_H * V5_THR_DIM + V5_THR_H + V5_THR_OUT * V5_THR_H + V5_THR_OUT
        + DOGFIGHT_RES_H * V5_TRUNK_IN + DOGFIGHT_RES_H
        + 3 * DOGFIGHT_GRU_H * DOGFIGHT_RES_H + 3 * DOGFIGHT_GRU_H
        + 3 * DOGFIGHT_GRU_H * DOGFIGHT_GRU_H + 3 * DOGFIGHT_GRU_H
        + DOGFIGHT_RES_H * DOGFIGHT_RES_H + DOGFIGHT_RES_H
        + DOGFIGHT_RES_H * DOGFIGHT_RES_H + DOGFIGHT_RES_H
        + DOGFIGHT_RES_H * DOGFIGHT_GRU_H
        + DOGFIGHT_ACT_DIM * DOGFIGHT_RES_H + DOGFIGHT_ACT_DIM
        + DOGFIGHT_ACT_DIM * V5_CORE_DIM;
    const v7Count =
        V7_PROJ_H * V5_PROJ_DIM + V7_PROJ_H + V7_PROJ_OUT * V7_PROJ_H + V7_PROJ_OUT
        + V7_PROJ_HEADS * V7_PROJ_OUT + V7_PROJ_HEADS
        + V7_THR_H * V5_THR_DIM + V7_THR_H + V7_THR_OUT * V7_THR_H + V7_THR_OUT
        + V7_THR_OUT + 1
        + V7_RES_H * V7_TRUNK_IN + V7_RES_H
        + 3 * V7_GRU_H * V7_RES_H + 3 * V7_GRU_H
        + 3 * V7_GRU_H * V7_GRU_H + 3 * V7_GRU_H
        + V7_RES_H * V7_RES_H + V7_RES_H
        + V7_RES_H * V7_GRU_H
        + DOGFIGHT_ACT_DIM * V7_RES_H + DOGFIGHT_ACT_DIM
        + DOGFIGHT_ACT_DIM * V5_CORE_DIM;
    if (buf.length === v7Count) {
        const p1 = take(V7_PROJ_H * V5_PROJ_DIM), pb1 = take(V7_PROJ_H);
        const p2 = take(V7_PROJ_OUT * V7_PROJ_H), pb2 = take(V7_PROJ_OUT);
        const pa = take(V7_PROJ_HEADS * V7_PROJ_OUT), pabVec = take(V7_PROJ_HEADS);
        const t1 = take(V7_THR_H * V5_THR_DIM), tb1 = take(V7_THR_H);
        const t2 = take(V7_THR_OUT * V7_THR_H), tb2 = take(V7_THR_OUT);
        const ta = take(V7_THR_OUT), tab = take(1)[0]!;
        const w1 = take(V7_RES_H * V7_TRUNK_IN), b1 = take(V7_RES_H);
        const wGi = take(3 * V7_GRU_H * V7_RES_H), bGi = take(3 * V7_GRU_H);
        const wGh = take(3 * V7_GRU_H * V7_GRU_H), bGh = take(3 * V7_GRU_H);
        const w2 = take(V7_RES_H * V7_RES_H), b2 = take(V7_RES_H);
        const wG = take(V7_RES_H * V7_GRU_H);
        const w3 = take(DOGFIGHT_ACT_DIM * V7_RES_H), b3 = take(DOGFIGHT_ACT_DIM);
        const wSkip = take(DOGFIGHT_ACT_DIM * V5_CORE_DIM);
        return {
            version: 7,
            arch: 'dual_attn_gru28_v7',
            trained: true,
            obsDim: V5_OBS_DIM,
            h1: V7_RES_H,
            h2: V7_RES_H,
            gruDim: V7_GRU_H,
            actDim: DOGFIGHT_ACT_DIM,
            p1, pb1, p2, pb2, pa, pabVec, t1, tb1, t2, tb2, ta, tab,
            w1, b1, wGi, bGi, wGh, bGh, w2, b2, wG, w3, b3, wSkip,
        };
    }
    const isV6 = buf.length === v5Count + V5_PROJ_OUT + 1 + V5_THR_OUT + 1;
    const p1 = take(V5_PROJ_H * V5_PROJ_DIM);
    const pb1 = take(V5_PROJ_H);
    const p2 = take(V5_PROJ_OUT * V5_PROJ_H);
    const pb2 = take(V5_PROJ_OUT);
    const pa = isV6 ? take(V5_PROJ_OUT) : undefined;
    const pab = isV6 ? take(1)[0]! : undefined;
    const t1 = take(V5_THR_H * V5_THR_DIM);
    const tb1 = take(V5_THR_H);
    const t2 = take(V5_THR_OUT * V5_THR_H);
    const tb2 = take(V5_THR_OUT);
    const ta = isV6 ? take(V5_THR_OUT) : undefined;
    const tab = isV6 ? take(1)[0]! : undefined;
    const w1 = take(DOGFIGHT_RES_H * V5_TRUNK_IN);
    const b1 = take(DOGFIGHT_RES_H);
    const wGi = take(3 * DOGFIGHT_GRU_H * DOGFIGHT_RES_H);
    const bGi = take(3 * DOGFIGHT_GRU_H);
    const wGh = take(3 * DOGFIGHT_GRU_H * DOGFIGHT_GRU_H);
    const bGh = take(3 * DOGFIGHT_GRU_H);
    const w2 = take(DOGFIGHT_RES_H * DOGFIGHT_RES_H);
    const b2 = take(DOGFIGHT_RES_H);
    const w3 = take(DOGFIGHT_RES_H * DOGFIGHT_RES_H);
    const b3 = take(DOGFIGHT_RES_H);
    const wG = take(DOGFIGHT_RES_H * DOGFIGHT_GRU_H);
    const w4 = take(DOGFIGHT_ACT_DIM * DOGFIGHT_RES_H);
    const b4 = take(DOGFIGHT_ACT_DIM);
    const wSkip = take(DOGFIGHT_ACT_DIM * V5_CORE_DIM);
    return {
        version: isV6 ? 6 : 5,
        arch: isV6 ? 'attn_gru_v6' : 'deepsets_gru_v5',
        trained: true,
        obsDim: V5_OBS_DIM,
        h1: DOGFIGHT_RES_H,
        h2: DOGFIGHT_RES_H,
        gruDim: DOGFIGHT_GRU_H,
        actDim: DOGFIGHT_ACT_DIM,
        p1, pb1, p2, pb2, pa, pab, t1, tb1, t2, tb2, ta, tab,
        w1, b1, wGi, bGi, wGh, bGh, w2, b2, w3, b3, wG, w4, b4, wSkip,
    };
}

function preloadChampions(): void {
    const load = (relPath: string, slot: number) => {
        try {
            const p = path.join(process.cwd(), relPath);
            if (!fs.existsSync(p)) return;
            const raw = JSON.parse(fs.readFileSync(p, 'utf8')) as DogfightMlpWeightsJson;
            const loaded = loadDogfightWeights(raw);
            if (loaded) {
                leaguePolicies[slot] = loaded;
                if (slot + 1 > leagueCount) leagueCount = slot + 1;
            }
        } catch {
            // ignore
        }
    };
    // Prefer explicit local snapshots so promoting a new champion into dogfight_mlp_weights.json
    // never silently overwrites Slot 0 (v4-GRU) or Slot 2 (v6)!
    const v4Path = fs.existsSync(path.join(process.cwd(), 'tools/rl_dogfight/runs/v4_gru_champion.json'))
        ? 'tools/rl_dogfight/runs/v4_gru_champion.json'
        : 'nova/src/nova_plugin/conquest/dogfight_mlp_weights.json';
    load(v4Path, 0);                                                      // v4-GRU champion
    load('nova/src/nova_plugin/conquest/dogfight_v3_weights.json', 1);    // v3 ResNet champion
    const slot2Path = fs.existsSync(path.join(process.cwd(), 'tools/rl_dogfight/runs/bitnet_ppo/w1a1_bin_112_v2.json'))
        ? 'tools/rl_dogfight/runs/bitnet_ppo/w1a1_bin_112_v2.json'
        : (fs.existsSync(path.join(process.cwd(), 'tools/rl_dogfight/runs/v78_champion.json'))
            ? 'tools/rl_dogfight/runs/v78_champion.json'
            : (fs.existsSync(path.join(process.cwd(), 'tools/rl_dogfight/runs/v6_champion.json'))
                ? 'tools/rl_dogfight/runs/v6_champion.json'
                : 'tools/rl_dogfight/runs/v55_deepsets_gru_weights.json'));
    load(slot2Path, 2);                                                   // Frozen STE W1A1-v2 champion
    load('nova/src/nova_plugin/conquest/dogfight_mlp_weights.json', 3);   // Current live Zero-STE Pure-BitNet champion
}

if (process.argv.includes('--worker')) {
    preloadChampions();
    const retailLoaded = loadRetailGameDataSync();
    const synthData = buildConquestSimGameData();
    let envs: PersistentRealEcsDogfightV5Env[] = [];
    let buf = Buffer.alloc(0);

    let stepOutBuf = Buffer.allocUnsafe(4);
    let stepOutFloats = new Float32Array(0);
    const actSlice = new Float32Array(DOGFIGHT_ACT_DIM);

    const writeFrame = (payload: Uint8Array) => {
        const frame = Buffer.allocUnsafe(4 + payload.byteLength);
        frame.writeUInt32LE(payload.byteLength, 0);
        frame.set(payload, 4);
        process.stdout.write(frame);
    };

    const handleMsg = (msg: Buffer) => {
        const cmd = msg.readUInt8(0);
        if (cmd === 1) {
            const numEnvs = msg.readUInt32LE(1);
            const stage = msg.readUInt32LE(5);
            const seed = msg.readUInt32LE(9);
            const flags = msg.length >= 17 ? msg.readUInt32LE(13) : 0;
            const forceRetail = (flags & 1) !== 0;
            const forceHeur = (flags & 2) !== 0;
            const forceKiter = (flags & 4) !== 0;
            const forceV4 = (flags & 8) !== 0;
            const forceV3 = (flags & 16) !== 0;
            const forceFastFighter = (flags & 32) !== 0;
            const fastFighterMix = (flags & 64) !== 0;
            const hardDodge = (flags & 128) !== 0;
            const usePerpMiss = (flags & 256) !== 0;
            const forceV55 = (flags & 512) !== 0;
            const forceV6 = (flags & 1024) !== 0;
            const v65LeagueMix = (flags & 2048) !== 0;
            const extraHardDodge = (flags & 4096) !== 0;
            const v78LeagueMix = (flags & 8192) !== 0;
            const highMobilityFinisher = (flags & 16384) !== 0;
            const forceSlot3 = (flags & 32768) !== 0;
            const champSelfPlayMix = (flags & 65536) !== 0;
            envs = [];
            const obsAll = new Float32Array(numEnvs * V5_OBS_DIM);
            for (let i = 0; i < numEnvs; i++) {
                const env = new PersistentRealEcsDogfightV5Env(
                    seed + i * 7919, stage,
                    retailLoaded.gameData, synthData, retailLoaded.isRetail,
                    {
                        forceRetailOnly: forceRetail,
                        forceFastFighter,
                        fastFighterMix,
                        usePerpMiss,
                        hardDodge,
                        extraHardDodge,
                        v65LeagueMix,
                        v78LeagueMix,
                        champSelfPlayMix,
                        highMobilityFinisher,
                        forceOpponentKind: forceHeur ? 'heuristic' : (forceKiter ? 'kiter' : ((forceV4 || forceV3 || forceV55 || forceV6 || forceSlot3) ? 'league' : undefined)),
                        forceLeagueSlot: forceV4 ? 0 : (forceV3 ? 1 : ((forceV55 || forceV6) ? 2 : (forceSlot3 ? 3 : -1))),
                    },
                );
                envs.push(env);
                obsAll.set(env.getV5ObservationFor(env.agentUuid), i * V5_OBS_DIM);
            }
            writeFrame(new Uint8Array(obsAll.buffer));
        } else if (cmd === 2) {
            const stage = msg.readUInt32LE(1);
            const hp = msg.readFloatLE(5), kp = msg.readFloatLE(9), lp = msg.readFloatLE(13);
            for (const env of envs) env.setMix(stage, hp, kp, lp);
            writeFrame(new Uint8Array([1]));
        } else if (cmd === 3) {
            const n = envs.length;
            const totalFloats = n * (V5_OBS_DIM + 5);
            if (stepOutFloats.length !== totalFloats) {
                stepOutBuf = Buffer.allocUnsafe(4 + totalFloats * 4);
                stepOutBuf.writeUInt32LE(totalFloats * 4, 0);
                stepOutFloats = new Float32Array(stepOutBuf.buffer, stepOutBuf.byteOffset + 4, totalFloats);
            }
            const dv = new DataView(msg.buffer, msg.byteOffset, msg.byteLength);
            for (let i = 0; i < n; i++) {
                const byteBase = 1 + i * DOGFIGHT_ACT_DIM * 4;
                for (let k = 0; k < DOGFIGHT_ACT_DIM; k++) {
                    actSlice[k] = dv.getFloat32(byteBase + k * 4, true);
                }
                const res = envs[i]!.step(actSlice);
                stepOutFloats.set(res.obs, i * V5_OBS_DIM);
                const metaBase = n * V5_OBS_DIM + i * 5;
                stepOutFloats[metaBase] = res.reward;
                stepOutFloats[metaBase + 1] = res.done ? 1 : 0;
                stepOutFloats[metaBase + 2] = res.won;
                stepOutFloats[metaBase + 3] = res.dmgDealt;
                stepOutFloats[metaBase + 4] = res.dmgTaken;
            }
            process.stdout.write(stepOutBuf);
        } else if (cmd === 4) {
            process.exit(0);
        } else if (cmd === 5) {
            const slot = msg.readUInt32LE(1);
            const count = Math.floor((msg.byteLength - 5) / 4);
            const floats = new Float32Array(count);
            for (let i = 0; i < count; i++) floats[i] = msg.readFloatLE(5 + i * 4);
            if (slot >= 2 && slot < MAX_LEAGUE_SLOTS) {
                leaguePolicies[slot] = decodeV5LeagueWeights(floats);
                if (slot + 1 > leagueCount) leagueCount = slot + 1;
            }
            writeFrame(new Uint8Array([1]));
        } else if (cmd === 6) {
            const stage = msg.readUInt32LE(1);
            const obsAll = new Float32Array(envs.length * V5_OBS_DIM);
            for (let i = 0; i < envs.length; i++) {
                obsAll.set(envs[i]!.reset(stage), i * V5_OBS_DIM);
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
