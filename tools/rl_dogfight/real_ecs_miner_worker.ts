/**
 * Persistent-World Real NovaJS ECS Micro-Miner & Ore Scooper Gym Worker (v2, 20 Hz, dt = 50ms).
 *
 * Trains Brain 2 (`36 -> 64 (tanh) -> 32 (tanh) -> 4`) DIRECTLY inside the ACTUAL
 * NovaJS TypeScript ECS using REAL `AsteroidPlugin`, REAL retail EV Nova ships &
 * asteroids & weapons/beams/turrets, REAL 650ms ore scatter delay, REAL damped
 * magnetic tractor beam pull, roaming hostile threats, solar corona, and outer perimeter!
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
    MovementType,
} from 'nova_ecs/plugins/movement_plugin';
import { MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { TimePlugin, TimeResource } from 'nova_ecs/plugins/time_plugin';
import { System } from 'nova_ecs/system';
import { World } from 'nova_ecs/world';
import { GetEntity } from 'nova_ecs/arg_types';
import { GameDataInterface } from 'novadatainterface/GameDataInterface';
import { wrappedDelta } from '../../nova/src/nova_plugin/ai_steering';
import { AnimationComponent, AnimationPlugin } from '../../nova/src/nova_plugin/animation_plugin';
import {
    AsteroidComponent,
    AsteroidDataComponent,
    AsteroidPlugin,
    CargoScoopOutfitComponent,
    computeShipPickupRadius,
    makeAsteroid,
    OreComponent,
} from '../../nova/src/nova_plugin/asteroid_plugin';
import { BeamPlugin } from '../../nova/src/nova_plugin/beam_plugin';
import { BlastPlugin } from '../../nova/src/nova_plugin/blast_plugin';
import { CollisionVulnerabilityComponent } from '../../nova/src/nova_plugin/collision_interaction';
import {
    CollisionsPlugin,
    CollisionSystem,
    CompositeHull,
    HitboxHullComponent,
    satPolygonFromConvexHull,
} from '../../nova/src/nova_plugin/collisions_plugin';
import { conquestCargoUnitPrice } from '../../nova/src/nova_plugin/conquest_cargo';
import {
    CONQUEST_BASE_MAGNET_RADIUS,
    CONQUEST_ORE_SCATTER_DELAY_MS,
    CONQUEST_UPGRADED_MAGNET_RADIUS,
    ConquestBotComponent,
    ConquestBotState,
    evaluateShipCombatProfile,
    FEDERATION_GOVT,
    AURORAN_GOVT,
} from '../../nova/src/nova_plugin/conquest_config';
import { buildConquestSimGameData } from '../../nova/src/nova_plugin/conquest_sim_harness';
import { CreateTimePlugin } from '../../nova/src/nova_plugin/create_time';
import { DeathPlugin, DisabledComponent } from '../../nova/src/nova_plugin/death_plugin';
import { DestructionStartedComponent } from '../../nova/src/nova_plugin/destruction_state';
import {
    createEntityBudget,
    EntityBudgetPlugin,
    EntityBudgetResource,
    reserveEntity,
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
    MEGA_COMET_MAX_SPEED,
    MEGA_COMET_MIN_SPEED,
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
import { makeNpc, WanderComponent } from '../../nova/src/nova_plugin/npc_plugin';
import { OutfitPlugin, OutfitsStateComponent } from '../../nova/src/nova_plugin/outfit_plugin';
import { PlatformPlugin, PlatformResource } from '../../nova/src/nova_plugin/platform_plugin';
import {
    cargoTons,
    createInitialPlayerState,
    PlayerStateComponent,
} from '../../nova/src/nova_plugin/player_state';
import { ProjectileComponent } from '../../nova/src/nova_plugin/projectile_data';
import { ProjectileExpireEvent, ProjectilePlugin } from '../../nova/src/nova_plugin/projectile_plugin';
import { RealmModeResource } from '../../nova/src/nova_plugin/realm';
import { ReturnToQueuePlugin } from '../../nova/src/nova_plugin/return_to_queue_plugin';
import { ShipComponent, ShipDataComponent, ShipPlugin } from '../../nova/src/nova_plugin/ship_plugin';
import { Stat } from '../../nova/src/nova_plugin/stat';
import { SystemIdResource } from '../../nova/src/nova_plugin/system_id_resource';
import { TargetComponent } from '../../nova/src/nova_plugin/target_component';
import { TargetPlugin } from '../../nova/src/nova_plugin/target_plugin';
import { WeaponPlugin } from '../../nova/src/nova_plugin/weapon_plugin';
import { WeaponsStateComponent } from '../../nova/src/nova_plugin/weapons_state';
import { applyConquestBotHullAndOutfitsSync } from '../../nova/src/nova_plugin/conquest/bot_spawning';
import {
    extractShipWeaponCapabilities,
    SCRATCH_WEAPON_CAPS,
} from '../../nova/src/nova_plugin/conquest/dogfight_mlp';
import {
    applyMinerActionToShip,
    buildMinerObservation,
    MINER_ACT_DIM,
    MINER_OBS_DIM,
    MinerObsInput,
} from '../../nova/src/nova_plugin/conquest/miner_mlp';
import { loadRetailGameDataSync } from './retail_game_data';

const STEP_MS = 50; // 20 Hz
const MAX_EPISODE_STEPS = 800; // 40s intense mining bout

export const MINER_V5_MAX_ASTS = 6;
export const MINER_V5_AST_DIM = 6;
export const MINER_V5_MAX_ORES = 6;
export const MINER_V5_ORE_DIM = 6;
export const MINER_V5_AST_CNT_OFF = MINER_OBS_DIM; // 44
export const MINER_V5_AST_DATA_OFF = MINER_OBS_DIM + 1; // 45..80
export const MINER_V5_ORE_CNT_OFF = MINER_V5_AST_DATA_OFF + MINER_V5_MAX_ASTS * MINER_V5_AST_DIM; // 81
export const MINER_V5_ORE_DATA_OFF = MINER_V5_ORE_CNT_OFF + 1; // 82..117
export const MINER_V5_OBS_DIM = MINER_V5_ORE_DATA_OFF + MINER_V5_MAX_ORES * MINER_V5_ORE_DIM; // 118
export const MINER_V7_AST_DIM = 8;
export const MINER_V7_ORE_CNT_OFF = MINER_V5_AST_DATA_OFF + MINER_V5_MAX_ASTS * MINER_V7_AST_DIM; // 93
export const MINER_V7_ORE_DATA_OFF = MINER_V7_ORE_CNT_OFF + 1; // 94..129
export const MINER_V7_OBS_DIM = MINER_V7_ORE_DATA_OFF + MINER_V5_MAX_ORES * MINER_V5_ORE_DIM; // 130

// Retail mining-capable hulls from light shuttles to heavy gunships & cruisers
const RETAIL_MINER_HULLS = [
    'nova:128', 'nova:129', 'nova:144', 'nova:135', 'nova:145',
    'nova:156', 'nova:187', 'nova:133', 'nova:137', 'nova:138',
    'nova:157', 'nova:165', 'nova:142', 'nova:152', 'nova:140',
    'nova:141', 'nova:154',
] as const;

const SYNTH_MINER_HULLS = [
    'nova:128', 'nova:187', 'nova:144', 'nova:133', 'nova:137', 'nova:154',
] as const;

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

const SCRATCH_MINER_IN: MinerObsInput = {
    selfX: 0, selfY: 0, selfVx: 0, selfVy: 0, selfRotationRad: 0,
    selfMaxVelocity: 150, selfTurnRate: 2.5,
    cargoFreeRatio: 1, magnetRadius: 120, primaryReady: 1,
    hasTurret: 0, primaryRange: 650,
    hasAsteroid: false, astX: 0, astY: 0, astVx: 0, astVy: 0, astHpRatio: 1,
    hasAsteroid2: false, ast2X: 0, ast2Y: 0,
    oreCount: 0,
    oreX0: 0, oreY0: 0, oreVx0: 0, oreVy0: 0, oreVal0: 0,
    oreX1: 0, oreY1: 0, oreVx1: 0, oreVy1: 0, oreVal1: 0,
    hasThreat: false, threatX: 0, threatY: 0, threatRelRating: 0,
};

export class PersistentRealEcsMinerEnv {
    public world: World;
    public gameData: GameDataInterface;
    public agentUuid = 'miner-0';
    public threatUuid: string | undefined;
    public nowMs = 1_000_000;
    public stepCount = 0;

    private rng: () => number;
    private retailGameData: GameDataInterface;
    private synthGameData: GameDataInterface;
    private hasRetail: boolean;
    private forceRetailOnly: boolean;
    private enableCometsAndSwarms: boolean;
    private retailAsteroidIds: string[];
    private synthAsteroidIds: string[];

    private centerX = 0;
    private centerY = 0;
    private targetRocks = 8;
    private episodeCounter = 0;
    private asteroidCounter = 0;
    private prevRockHp = new Map<string, number>();
    private prevRockMaxHp = new Map<string, number>();
    private prevCargoTons = 0;
    private prevCargoValue = 0;
    private prevSelfHp = 100;
    private selfMaxHp = 100;
    private magnetRadius = CONQUEST_BASE_MAGNET_RADIUS;
    private cargoCap = 40;
    private missedShotsThisStep = 0;
    private currentAstUuid: string | undefined;

    constructor(
        seed: number,
        retailGameData: GameDataInterface,
        synthGameData: GameDataInterface,
        hasRetail: boolean,
        forceRetailOnly = false,
        enableCometsAndSwarms = false,
    ) {
        this.rng = mulberry32(seed);
        this.retailGameData = retailGameData;
        this.synthGameData = synthGameData;
        this.hasRetail = hasRetail;
        this.forceRetailOnly = forceRetailOnly;
        this.enableCometsAndSwarms = enableCometsAndSwarms;
        this.gameData = hasRetail ? retailGameData : synthGameData;

        const rAst = Object.keys((retailGameData.data.Asteroid as { gotten?: Record<string, unknown> }).gotten ?? {});
        const sAst = Object.keys((synthGameData.data.Asteroid as { gotten?: Record<string, unknown> }).gotten ?? {});
        this.retailAsteroidIds = rAst.length > 0 ? rAst : ['nova:128'];
        this.synthAsteroidIds = sAst.length > 0 ? sAst : ['nova:128'];

        this.world = this.buildPersistentWorld();
        this.reset();
    }

    private buildPersistentWorld(): World {
        const world = new World('real-ecs-miner');
        // Set core resources BEFORE adding plugins (ShipPlugin, WeaponPlugin, AsteroidPlugin read them in build!)
        world.resources.set(PlatformResource, 'node');
        world.resources.set(GameDataResource, this.gameData);
        world.resources.set(RealmModeResource, 'ffa_mega');
        world.resources.set(SystemIdResource, 'nova:130');
        world.resources.set(EntityBudgetResource, createEntityBudget('modern'));

        world.addPlugin(TimePlugin);
        world.addPlugin(CreateTimePlugin);
        world.addPlugin(EntityBudgetPlugin);
        world.addPlugin(ReturnToQueuePlugin);
        world.addPlugin(PlatformPlugin);
        world.addPlugin(DeltaPlugin);
        world.addPlugin(ShipPlugin);
        world.addPlugin(AnimationPlugin);
        world.addPlugin(MegaSystemPlugin);
        world.addPlugin(MovementPlugin);
        world.addPlugin(DeathPlugin);
        world.addPlugin(FireWeaponPlugin);
        world.addPlugin(ProjectilePlugin);
        world.addPlugin(WeaponPlugin);
        world.addPlugin(OutfitPlugin);
        world.addPlugin(CollisionsPlugin);
        world.addPlugin(HealthPlugin);
        world.addPlugin(TargetPlugin);
        world.addPlugin(BeamPlugin);
        world.addPlugin(BlastPlugin);
        world.addPlugin(AsteroidPlugin);

        const time = world.resources.get(TimeResource)!;
        time.fixedDelta_ms = STEP_MS;
        time.time = this.nowMs;

        // Synchronous SAT convex-hull provider for ships and asteroids (never projectiles or ore!)
        const SyncHitboxProvider = new System({
            name: 'MinerSyncHitboxProvider',
            before: [CollisionSystem],
            args: [
                AnimationComponent,
                GameDataResource,
                Optional(HitboxHullComponent),
                Optional(ProjectileComponent),
                Optional(OreComponent),
                GetEntity,
            ] as const,
            step: (anim, gd, existing, proj, ore, ent) => {
                if (existing || proj || ore) return;
                const spriteId = anim.images?.baseImage?.id;
                if (!spriteId) return;
                const sheet = gd.data.SpriteSheet.getCached?.(spriteId);
                const frame0 = sheet?.hulls?.[0];
                if (!frame0 || frame0.length === 0) return;
                const hull = new CompositeHull(frame0.map(satPolygonFromConvexHull));
                ent.components.set(HitboxHullComponent, hull);
            },
        });
        world.addSystem(SyncHitboxProvider);

        const MissedShotTracker = new System({
            name: 'MinerMissedShotTracker',
            events: [ProjectileExpireEvent],
            args: [Optional(SourceComponent)] as const,
            step: (src) => {
                if (src === this.agentUuid) {
                    this.missedShotsThisStep++;
                }
            },
        });
        world.addSystem(MissedShotTracker);

        return world;
    }

    private isAlive(uuid: string): boolean {
        const ent = this.world.entities.get(uuid);
        if (!ent) return false;
        if (ent.components.has(DestructionStartedComponent)) return false;
        if (ent.components.has(DisabledComponent)) return false;
        const ar = ent.components.get(ArmorComponent);
        return !ar || ar.current > 0;
    }

    private spawnBeltAsteroid(
        nearX: number,
        nearY: number,
        minDist = 180,
        maxDist = 780,
        kind: 'belt' | 'comet' | 'swarm' = 'belt',
    ): void {
        const ids = this.gameData === this.retailGameData ? this.retailAsteroidIds : this.synthAsteroidIds;
        const astId = ids[Math.floor(this.rng() * ids.length)]!;
        const data = this.gameData.data.Asteroid.getCached(astId);
        if (!data) return;

        let x = nearX;
        let y = nearY;
        for (let tries = 0; tries < 8; tries++) {
            const ang = this.rng() * Math.PI * 2;
            const d = minDist + this.rng() * (maxDist - minDist);
            const cx = nearX + Math.cos(ang) * d;
            const cy = nearY + Math.sin(ang) * d;
            const r = Math.hypot(cx, cy);
            if (r > MEGA_STAR_CORONA_RADIUS + 80 && r < MEGA_SAFE_RADIUS - 120) {
                x = cx;
                y = cy;
                break;
            }
        }
        const isComet = kind === 'comet';
        const isSwarm = kind === 'swarm';
        let vx: number;
        let vy: number;
        if (isComet) {
            const r = Math.max(1, Math.hypot(x, y));
            const tangSign = this.rng() < 0.5 ? 1 : -1;
            const tx = (-y / r) * tangSign;
            const ty = (x / r) * tangSign;
            const rx = -x / r;
            const ry = -y / r;
            const radialBias = (this.rng() - 0.5) * 0.45;
            const norm = Math.hypot(tx + rx * radialBias, ty + ry * radialBias);
            const spd = MEGA_COMET_MIN_SPEED + this.rng() * (MEGA_COMET_MAX_SPEED - MEGA_COMET_MIN_SPEED);
            vx = ((tx + rx * radialBias) / norm) * spd;
            vy = ((ty + ry * radialBias) / norm) * spd;
        } else if (isSwarm) {
            const r = Math.max(1, Math.hypot(x, y));
            const tangSign = this.rng() < 0.5 ? 1 : -1;
            const spd = 110 + this.rng() * 55;
            vx = (-y / r) * tangSign * spd;
            vy = (x / r) * tangSign * spd;
        } else {
            const driftAng = this.rng() * Math.PI * 2;
            const driftSpd = 15 + this.rng() * 55;
            vx = Math.cos(driftAng) * driftSpd;
            vy = Math.sin(driftAng) * driftSpd;
        }
        const ast = makeAsteroid(astId, new Position(x, y), new Vector(vx, vy), isComet, isSwarm);
        // Populate sync components immediately so the rock is shootable on tick 1!
        const strength = Math.max(18, Math.min(130, data.strength || 40));
        ast.components.set(AsteroidDataComponent, data);
        ast.components.set(AnimationComponent, data.animation);
        ast.components.set(ArmorComponent, new Stat({ current: strength, max: strength, min: 0, recharge: 0 }));
        ast.components.set(MovementPhysicsComponent, {
            acceleration: 0,
            maxVelocity: isComet ? 240 : isSwarm ? 200 : 90,
            movementType: MovementType.INERTIAL,
            turnRate: 0.4,
        });
        ast.components.set(CollisionVulnerabilityComponent, { vulnerableTo: new Set(['normal', 'asteroid']) });
        ast.components.set(MultiplayerData, { owner: 'server' });

        const budget = this.world.resources.get(EntityBudgetResource);
        if (budget) reserveEntity(budget, ast, 'asteroid');

        const uid = `${isComet ? 'comet' : isSwarm ? 'swarm' : 'ast'}-${++this.asteroidCounter}`;
        this.world.entities.set(uid, ast);
        this.prevRockHp.set(uid, strength);
        this.prevRockMaxHp.set(uid, strength);
    }

    public reset(): Float32Array {
        this.stepCount = 0;
        this.episodeCounter++;
        this.agentUuid = `miner-${this.episodeCounter}`;
        this.nowMs += 10_000;
        this.missedShotsThisStep = 0;
        this.threatUuid = undefined;
        this.currentAstUuid = undefined;
        this.prevRockHp.clear();
        this.prevRockMaxHp.clear();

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

        // Place belt patch across full Mega-System: inner rich belt (near corona!), mid belt, and outer perimeter!
        const beltRoll = this.rng();
        let cRad: number;
        if (beltRoll < 0.28) {
            cRad = 520 + this.rng() * 440; // rich inner belt near solar corona
        } else if (beltRoll < 0.48) {
            cRad = 3_550 + this.rng() * 750; // outer belt near perimeter
        } else {
            cRad = 1_100 + this.rng() * 2_200; // main mid belt
        }
        const cAng = this.rng() * Math.PI * 2;
        this.centerX = Math.cos(cAng) * cRad;
        this.centerY = Math.sin(cAng) * cRad;

        const hulls = useRetail ? RETAIL_MINER_HULLS : SYNTH_MINER_HULLS;
        const hullId = hulls[Math.floor(this.rng() * hulls.length)]!;
        const shipData = this.gameData.data.Ship.getCached(hullId) ?? this.gameData.data.Ship.getCached('nova:128')!;

        const agent = makeNpc(shipData);
        agent.components.delete(ChooseRandomTargetComponent);
        agent.components.delete(WanderComponent);
        agent.components.delete(FollowComponent);
        agent.components.delete(ShootAllWeaponsComponent);

        const mov = agent.components.get(MovementStateComponent)!;
        mov.position = new Position(this.centerX, this.centerY);
        mov.rotation = new Angle(this.rng() * Math.PI * 2);
        mov.velocity = new Vector((this.rng() - 0.5) * 30, (this.rng() - 0.5) * 30);

        const hasTractor = this.rng() < 0.5;
        const tier = Math.floor(this.rng() * 4);
        const ownedOutfits = hasTractor ? { 'conquest:mining_tractor': 1 } : undefined;
        applyConquestBotHullAndOutfitsSync(agent, shipData, ownedOutfits, this.gameData, {
            name: 'miner-0',
            restoreHealth: true,
        });

        // Attach PlayerStateComponent (gameMode: 'ffa_mega') so REAL AsteroidPlugin OrePickupSystem
        // pulls & scoops ore with exact scatter delay & damped tractor physics!
        const ps = createInitialPlayerState();
        this.cargoCap = Math.max(24, Math.min(120, Math.round(24 + this.rng() * 76)));
        ps.gameMode = 'ffa_mega';
        ps.shipId = hullId;
        ps.cargoCapacity = this.cargoCap;
        ps.holds = [];
        agent.components.set(PlayerStateComponent, ps);
        agent.components.set(CargoScoopOutfitComponent, { enabled: hasTractor });
        agent.components.set(GovtComponent, { id: FEDERATION_GOVT });
        const botState: ConquestBotState = {
            callsign: 'miner-0',
            botId: 'miner-0',
            mode: 'gather',
            factionGovt: FEDERATION_GOVT,
            homeSystem: 'nova:130',
            tier,
            gatheredCredits: 0,
            lastModeSwitchAt: this.nowMs,
            upgradePending: false,
            ownedOutfits,
        };
        agent.components.set(ConquestBotComponent, botState);
        agent.components.set(MultiplayerData, { owner: 'server' });
        this.world.entities.set(this.agentUuid, agent);

        const pickupRadius = computeShipPickupRadius(agent);
        this.magnetRadius = Math.max(
            pickupRadius + 20,
            hasTractor ? CONQUEST_UPGRADED_MAGNET_RADIUS : CONQUEST_BASE_MAGNET_RADIUS + tier * 12,
        );
        const sh = agent.components.get(ShieldComponent);
        const ar = agent.components.get(ArmorComponent);
        this.selfMaxHp = Math.max(1, (sh?.max ?? 0) + (ar?.max ?? 0));
        this.prevSelfHp = this.selfMaxHp;
        this.prevCargoTons = 0;
        this.prevCargoValue = 0;

        // Spawn belt asteroids (plus comets & solar-slingshot rocks when enabled via flags & 4)
        this.targetRocks = 7 + Math.floor(this.rng() * 4);
        for (let i = 0; i < this.targetRocks; i++) {
            let kind: 'belt' | 'comet' | 'swarm' = 'belt';
            if (this.enableCometsAndSwarms) {
                if (i === 0) kind = 'comet';
                else if (i <= 2 && this.rng() < 0.65) kind = 'swarm';
            }
            this.spawnBeltAsteroid(this.centerX, this.centerY, 150, 720, kind);
        }

        // 50% of episodes: spawn a roaming rival/predator ship nearby so Brain 2 learns
        // threat awareness (obs[29..31])!
        if (this.rng() < 0.5) {
            const threatHullId = hulls[Math.floor(this.rng() * hulls.length)]!;
            const threatData = this.gameData.data.Ship.getCached(threatHullId) ?? shipData;
            const tAng = this.rng() * Math.PI * 2;
            const tDist = 520 + this.rng() * 360;
            const threat = makeNpc(threatData);
            threat.components.delete(ChooseRandomTargetComponent);
            threat.components.delete(WanderComponent);
            threat.components.delete(FollowComponent);
            threat.components.delete(ShootAllWeaponsComponent);
            const tMov = threat.components.get(MovementStateComponent)!;
            tMov.position = new Position(
                this.centerX + Math.cos(tAng) * tDist,
                this.centerY + Math.sin(tAng) * tDist,
            );
            tMov.rotation = new Angle(tAng + Math.PI * 0.5);
            tMov.velocity = new Vector(
                -Math.sin(tAng) * 70,
                Math.cos(tAng) * 70,
            );
            applyConquestBotHullAndOutfitsSync(threat, threatData, undefined, this.gameData, {
                name: 'threat-0',
                restoreHealth: true,
            });
            threat.components.set(GovtComponent, { id: AURORAN_GOVT });
            threat.components.set(MultiplayerData, { owner: 'server' });
            this.threatUuid = `threat-${this.episodeCounter}`;
            this.world.entities.set(this.threatUuid, threat);
        }

        // Warm 1 step so hitboxes & physics settle
        this.nowMs += STEP_MS;
        this.world.resources.get(TimeResource)!.time = this.nowMs;
        this.world.step();

        return this.getObservation();
    }

    public getObservation(out?: Float32Array): Float32Array {
        const res = out ?? new Float32Array(MINER_OBS_DIM);
        const agent = this.world.entities.get(this.agentUuid);
        if (!agent || !this.isAlive(this.agentUuid)) {
            res.fill(0);
            return res;
        }
        const mov = agent.components.get(MovementStateComponent)!;
        const phys = agent.components.get(MovementPhysicsComponent)!;
        const weapons = agent.components.get(WeaponsStateComponent);
        const weaponsLocal = agent.components.get(WeaponsComponent);
        const outfits = agent.components.get(OutfitsStateComponent);
        const ps = agent.components.get(PlayerStateComponent)!;
        const posX = mov.position.x;
        const posY = mov.position.y;

        // Primary weapon ready
        let primReady = 1;
        if (weapons && weaponsLocal) {
            primReady = 0;
            for (const [wId, ws] of weapons) {
                if (ws.count <= 0) continue;
                const owed = weaponsLocal.get(wId)?.shotsOwed ?? 1;
                if (owed >= 0.99) { primReady = 1; break; }
            }
        }

        // Find nearest & 2nd nearest asteroid
        let ast1Uuid: string | undefined;
        let ast1Mov: MovementState | undefined;
        let ast1Hp = 1;
        let d1Sq = Infinity;
        let ast2Mov: MovementState | undefined;
        let d2Sq = Infinity;

        // Also find top 2 floating ores by value / distance
        let oreCount = 0;
        let s0 = -Infinity, s1 = -Infinity;
        let ox0 = 0, oy0 = 0, ovx0 = 0, ovy0 = 0, ov0 = 0;
        let ox1 = 0, oy1 = 0, ovx1 = 0, ovy1 = 0, ov1 = 0;

        for (const [uid, ent] of this.world.entities) {
            if (ent.components.has(AsteroidComponent)) {
                const am = ent.components.get(MovementStateComponent);
                if (!am) continue;
                const dx = wrappedDelta(posX, am.position.x);
                const dy = wrappedDelta(posY, am.position.y);
                const dSq = dx * dx + dy * dy;
                if (dSq < d1Sq) {
                    d2Sq = d1Sq; ast2Mov = ast1Mov;
                    d1Sq = dSq; ast1Uuid = uid; ast1Mov = am;
                    const aa = ent.components.get(ArmorComponent);
                    ast1Hp = aa && aa.max > 0 ? clamp(aa.current / aa.max, 0, 1) : 1;
                } else if (dSq < d2Sq) {
                    d2Sq = dSq; ast2Mov = am;
                }
            } else if (ent.components.has(OreComponent)) {
                const ore = ent.components.get(OreComponent)!;
                const om = ent.components.get(MovementStateComponent);
                if (!om || Math.floor(ore.tons) < 1) continue;
                const dx = wrappedDelta(posX, om.position.x);
                const dy = wrappedDelta(posY, om.position.y);
                const dSq = dx * dx + dy * dy;
                if (dSq > 850 * 850) continue;
                const ready = ore.spawnedAt === undefined || (this.nowMs - ore.spawnedAt) >= CONQUEST_ORE_SCATTER_DELAY_MS;
                const price = conquestCargoUnitPrice(ore.commodity);
                const valW = price >= 8_000 ? 10 : price >= 4_000 ? 5 : price >= 1_800 ? 2 : 1;
                const sc = (valW * (ready ? 1 : 0.45)) / (Math.sqrt(dSq) + 90);
                const valNorm = (valW / 10) * (ready ? 1 : -0.5);
                if (sc > s0) {
                    s1 = s0; ox1 = ox0; oy1 = oy0; ovx1 = ovx0; ovy1 = ovy0; ov1 = ov0;
                    s0 = sc; ox0 = om.position.x; oy0 = om.position.y; ovx0 = om.velocity.x; ovy0 = om.velocity.y; ov0 = valNorm;
                    if (oreCount < 2) oreCount++;
                } else if (sc > s1) {
                    s1 = sc; ox1 = om.position.x; oy1 = om.position.y; ovx1 = om.velocity.x; ovy1 = om.velocity.y; ov1 = valNorm;
                    if (oreCount < 2) oreCount++;
                }
            }
        }
        this.currentAstUuid = ast1Uuid;
        if (ast1Uuid) {
            agent.components.set(TargetComponent, { target: ast1Uuid });
        }

        // Threat ship snapshot
        let hasThreat = false;
        let threatX = 0, threatY = 0, threatVx = 0, threatVy = 0, threatRelRating = 0;
        if (this.threatUuid && this.isAlive(this.threatUuid)) {
            const tEnt = this.world.entities.get(this.threatUuid)!;
            const tm = tEnt.components.get(MovementStateComponent);
            if (tm) {
                const dx = wrappedDelta(posX, tm.position.x);
                const dy = wrappedDelta(posY, tm.position.y);
                if (dx * dx + dy * dy <= 1_000 * 1_000) {
                    hasThreat = true;
                    threatX = tm.position.x;
                    threatY = tm.position.y;
                    threatVx = tm.velocity.x;
                    threatVy = tm.velocity.y;
                    const selfProf = evaluateShipCombatProfile({
                        shipId: agent.components.get(ShipComponent)?.id,
                        shipData: agent.components.get(ShipDataComponent),
                        weapons,
                        outfits,
                        movementPhysics: phys,
                        gameData: this.gameData,
                    });
                    const tProf = evaluateShipCombatProfile({
                        shipId: tEnt.components.get(ShipComponent)?.id,
                        shipData: tEnt.components.get(ShipDataComponent),
                        weapons: tEnt.components.get(WeaponsStateComponent),
                        movementPhysics: tEnt.components.get(MovementPhysicsComponent),
                        gameData: this.gameData,
                    });
                    threatRelRating = clamp(
                        Math.log2(Math.max(1, tProf.combatRating) / Math.max(1, selfProf.combatRating)) * 0.5,
                        -1,
                        1,
                    );
                }
            }
        }

        const caps = extractShipWeaponCapabilities(weapons, this.gameData, SCRATCH_WEAPON_CAPS, outfits);
        const usedTons = cargoTons(ps);
        SCRATCH_MINER_IN.selfX = posX;
        SCRATCH_MINER_IN.selfY = posY;
        SCRATCH_MINER_IN.selfVx = mov.velocity.x;
        SCRATCH_MINER_IN.selfVy = mov.velocity.y;
        SCRATCH_MINER_IN.selfRotationRad = mov.rotation.angle;
        SCRATCH_MINER_IN.selfMaxVelocity = phys.maxVelocity;
        SCRATCH_MINER_IN.selfTurnRate = phys.turnRate;
        SCRATCH_MINER_IN.cargoFreeRatio = this.cargoCap > 0 ? clamp((this.cargoCap - usedTons) / this.cargoCap, 0, 1) : 0;
        SCRATCH_MINER_IN.magnetRadius = this.magnetRadius;
        SCRATCH_MINER_IN.primaryReady = primReady;
        SCRATCH_MINER_IN.hasTurret = caps.hasTurret;
        SCRATCH_MINER_IN.primaryRange = caps.primaryRange;
        SCRATCH_MINER_IN.primaryShotSpeed = caps.primaryShotSpeed;
        SCRATCH_MINER_IN.hasAsteroid = Boolean(ast1Uuid && ast1Mov);
        SCRATCH_MINER_IN.astX = ast1Mov?.position.x ?? 0;
        SCRATCH_MINER_IN.astY = ast1Mov?.position.y ?? 0;
        SCRATCH_MINER_IN.astVx = ast1Mov?.velocity.x ?? 0;
        SCRATCH_MINER_IN.astVy = ast1Mov?.velocity.y ?? 0;
        SCRATCH_MINER_IN.astHpRatio = ast1Hp;
        SCRATCH_MINER_IN.hasAsteroid2 = Boolean(ast2Mov);
        SCRATCH_MINER_IN.ast2X = ast2Mov?.position.x ?? 0;
        SCRATCH_MINER_IN.ast2Y = ast2Mov?.position.y ?? 0;
        SCRATCH_MINER_IN.oreCount = oreCount;
        SCRATCH_MINER_IN.oreX0 = ox0; SCRATCH_MINER_IN.oreY0 = oy0;
        SCRATCH_MINER_IN.oreVx0 = ovx0; SCRATCH_MINER_IN.oreVy0 = ovy0; SCRATCH_MINER_IN.oreVal0 = ov0;
        SCRATCH_MINER_IN.oreX1 = ox1; SCRATCH_MINER_IN.oreY1 = oy1;
        SCRATCH_MINER_IN.oreVx1 = ovx1; SCRATCH_MINER_IN.oreVy1 = ovy1; SCRATCH_MINER_IN.oreVal1 = ov1;
        SCRATCH_MINER_IN.hasThreat = hasThreat;
        SCRATCH_MINER_IN.threatX = threatX;
        SCRATCH_MINER_IN.threatY = threatY;
        SCRATCH_MINER_IN.threatVx = threatVx;
        SCRATCH_MINER_IN.threatVy = threatVy;
        SCRATCH_MINER_IN.threatRelRating = threatRelRating;

        return buildMinerObservation(SCRATCH_MINER_IN, res);
    }

    public getV5Observation(out?: Float32Array, v7 = false): Float32Array {
        const obsDim = v7 ? MINER_V7_OBS_DIM : MINER_V5_OBS_DIM;
        const astDim = v7 ? MINER_V7_AST_DIM : MINER_V5_AST_DIM;
        const oreCntOff = v7 ? MINER_V7_ORE_CNT_OFF : MINER_V5_ORE_CNT_OFF;
        const oreDataOff = v7 ? MINER_V7_ORE_DATA_OFF : MINER_V5_ORE_DATA_OFF;
        const res = out ?? new Float32Array(obsDim);
        res.fill(0);
        this.getObservation(res.subarray(0, MINER_OBS_DIM));
        const agent = this.world.entities.get(this.agentUuid);
        if (!agent || !this.isAlive(this.agentUuid)) return res;
        const mov = agent.components.get(MovementStateComponent)!;
        const weapons = agent.components.get(WeaponsStateComponent);
        const outfits = agent.components.get(OutfitsStateComponent);
        const caps = extractShipWeaponCapabilities(weapons, this.gameData, SCRATCH_WEAPON_CAPS, outfits);
        const primRange = Math.max(250, caps.primaryRange);
        const posX = mov.position.x, posY = mov.position.y;
        const svx = mov.velocity.x, svy = mov.velocity.y;
        const cosT = Math.cos(mov.rotation.angle), sinT = Math.sin(mov.rotation.angle);
        const maxAstRange = v7 ? 1_650 : 1_400;

        const asts: Array<{ prioSq: number; dSq: number; dx: number; dy: number; vx: number; vy: number; hp: number; isComet: number; isSwarm: number }> = [];
        const ores: Array<{ sc: number; d: number; dx: number; dy: number; vx: number; vy: number; valNorm: number }> = [];
        for (const [, ent] of this.world.entities) {
            if (ent.components.has(AsteroidComponent)) {
                const ast = ent.components.get(AsteroidComponent)!;
                const am = ent.components.get(MovementStateComponent);
                if (!am) continue;
                const dx = wrappedDelta(posX, am.position.x);
                const dy = wrappedDelta(posY, am.position.y);
                const dSq = dx * dx + dy * dy;
                if (dSq > maxAstRange * maxAstRange) continue;
                const aa = ent.components.get(ArmorComponent);
                const hp = aa && aa.max > 0 ? clamp(aa.current / aa.max, 0, 1) : 1;
                const isComet = ast.isComet ? 1 : 0;
                const isSwarm = ast.isSwarm ? 1 : 0;
                const prioSq = v7 ? (isComet ? dSq * 0.20 : isSwarm ? dSq * 0.50 : dSq) : dSq;
                asts.push({ prioSq, dSq, dx, dy, vx: am.velocity.x, vy: am.velocity.y, hp, isComet, isSwarm });
            } else if (ent.components.has(OreComponent)) {
                const ore = ent.components.get(OreComponent)!;
                const om = ent.components.get(MovementStateComponent);
                if (!om || Math.floor(ore.tons) < 1) continue;
                const dx = wrappedDelta(posX, om.position.x);
                const dy = wrappedDelta(posY, om.position.y);
                const dSq = dx * dx + dy * dy;
                if (dSq > 1_200 * 1_200) continue;
                const d = Math.sqrt(dSq);
                const ready = ore.spawnedAt === undefined || (this.nowMs - ore.spawnedAt) >= CONQUEST_ORE_SCATTER_DELAY_MS;
                const price = conquestCargoUnitPrice(ore.commodity);
                const valW = price >= 8_000 ? 10 : price >= 4_000 ? 5 : price >= 1_800 ? 2 : 1;
                const sc = (valW * (ready ? 1 : 0.45)) / (d + 90);
                const valNorm = (valW / 10) * (ready ? 1 : -0.5);
                ores.push({ sc, d, dx, dy, vx: om.velocity.x, vy: om.velocity.y, valNorm });
            }
        }
        asts.sort((a, b) => a.prioSq - b.prioSq);
        ores.sort((a, b) => b.sc - a.sc);
        const aCnt = Math.min(MINER_V5_MAX_ASTS, asts.length);
        res[MINER_V5_AST_CNT_OFF] = aCnt;
        for (let k = 0; k < aCnt; k++) {
            const a = asts[k]!;
            const off = MINER_V5_AST_DATA_OFF + k * astDim;
            const dvx = a.vx - svx, dvy = a.vy - svy;
            res[off] = clamp((a.dx * cosT + a.dy * sinT) / 900, -1.5, 1.5);
            res[off + 1] = clamp((a.dx * sinT - a.dy * cosT) / 900, -1.5, 1.5);
            res[off + 2] = clamp((dvx * cosT + dvy * sinT) / 250, -1.5, 1.5);
            res[off + 3] = clamp((dvx * sinT - dvy * cosT) / 250, -1.5, 1.5);
            res[off + 4] = a.hp;
            res[off + 5] = Math.sqrt(a.dSq) <= primRange * 0.95 ? 1 : 0;
            if (v7) {
                res[off + 6] = a.isComet;
                res[off + 7] = a.isSwarm;
            }
        }
        const oCnt = Math.min(MINER_V5_MAX_ORES, ores.length);
        res[oreCntOff] = oCnt;
        for (let k = 0; k < oCnt; k++) {
            const o = ores[k]!;
            const off = oreDataOff + k * MINER_V5_ORE_DIM;
            const dvx = o.vx - svx, dvy = o.vy - svy;
            res[off] = clamp((o.dx * cosT + o.dy * sinT) / 650, -1.5, 1.5);
            res[off + 1] = clamp((o.dx * sinT - o.dy * cosT) / 650, -1.5, 1.5);
            res[off + 2] = clamp((dvx * cosT + dvy * sinT) / 250, -1.5, 1.5);
            res[off + 3] = clamp((dvx * sinT - dvy * cosT) / 250, -1.5, 1.5);
            res[off + 4] = o.valNorm;
            res[off + 5] = clamp(o.d / 1_200, 0, 1);
        }
        return res;
    }

    /** Heuristic NovaJS miner baseline for direct side-by-side comparison. */
    public computeHeuristicAction(obs: Float32Array, out: Float32Array): void {
        const starDanger = obs[34]!;
        const perimDanger = obs[35]!;
        let desiredErr = 0;
        let fire = 0;
        let thrust = 1;
        let brake = 0;

        if (starDanger > 0.55) {
            desiredErr = Math.atan2(-obs[32]!, -obs[33]!);
        } else if (perimDanger > 0.55) {
            desiredErr = Math.atan2(obs[32]!, obs[33]!);
        } else if (obs[23]! > 0.05) {
            // Ready floating ore: fly straight to scoop it
            desiredErr = Math.atan2(obs[19]!, obs[20]!);
            const oreD = Math.hypot(obs[19]!, obs[20]!) * 650;
            if (oreD < 100 && obs[2]! > 0.6) { thrust = 0; brake = 1; }
        } else if (obs[15]! > 0.01) {
            // Shoot nearest asteroid
            desiredErr = Math.atan2(obs[10]!, obs[11]!);
            const astD = obs[12]! * 900;
            const range = Math.max(300, obs[9]! * 1_000);
            if (astD < range * 0.85 && Math.abs(desiredErr) < 0.25) fire = 1;
            if (astD < 180) { thrust = 0; brake = obs[2]! > 0.45 ? 1 : 0; }
        }
        out[0] = clamp(desiredErr / 0.14, -1, 1);
        out[1] = thrust && Math.abs(desiredErr) < 1.1 ? 1 : 0;
        out[2] = brake;
        out[3] = fire;
    }

    public step(actions: Float32Array): {
        obs: Float32Array;
        reward: number;
        done: boolean;
        tonsGain: number;
        rocksShattered: number;
        hazardTick: number;
        creditsGain: number;
    } {
        this.missedShotsThisStep = 0;
        const agent = this.world.entities.get(this.agentUuid);
        if (agent && this.isAlive(this.agentUuid)) {
            const mov = agent.components.get(MovementStateComponent)!;
            const phys = agent.components.get(MovementPhysicsComponent)!;
            const weapons = agent.components.get(WeaponsStateComponent);
            const astMov = this.currentAstUuid
                ? this.world.entities.get(this.currentAstUuid)?.components.get(MovementStateComponent)
                : undefined;
            const astDist = astMov
                ? Math.hypot(wrappedDelta(mov.position.x, astMov.position.x), wrappedDelta(mov.position.y, astMov.position.y))
                : 9_999;
            applyMinerActionToShip(mov, phys, weapons, this.gameData, this.currentAstUuid, astDist, actions);
        }

        // Patrol the roaming threat ship in a gentle circle around the belt; fire if miner gets very close (< 340u)
        if (this.threatUuid && this.isAlive(this.threatUuid) && agent && this.isAlive(this.agentUuid)) {
            const tEnt = this.world.entities.get(this.threatUuid)!;
            const tm = tEnt.components.get(MovementStateComponent)!;
            const am = agent.components.get(MovementStateComponent)!;
            const dx = wrappedDelta(tm.position.x, am.position.x);
            const dy = wrappedDelta(tm.position.y, am.position.y);
            const d = Math.hypot(dx, dy);
            const desiredX = d < 420 ? dx : (this.centerX - tm.position.x) - (tm.position.y - this.centerY) * 0.6;
            const desiredY = d < 420 ? dy : (this.centerY - tm.position.y) + (tm.position.x - this.centerX) * 0.6;
            const tgtHeading = Math.atan2(desiredX, -desiredY);
            tm.turnTo = new Angle(tgtHeading);
            tm.accelerating = 0.6;
            const tw = tEnt.components.get(WeaponsStateComponent);
            if (tw) {
                const shoot = d < 340;
                for (const ws of tw.values()) ws.firing = shoot;
            }
        }

        // Step REAL NovaJS ECS (movement, weapons, projectiles, beams, collisions, AsteroidPlugin, OrePickupSystem, MegaSystemPlugin!)
        this.nowMs += STEP_MS;
        this.world.resources.get(TimeResource)!.time = this.nowMs;
        this.world.step();
        this.stepCount++;

        let reward = 0;
        let tonsGain = 0;
        let creditsGain = 0;
        let rocksShattered = 0;
        let hazardTick = 0;

        // Track asteroid damage & shatters
        let activeRocks = 0;
        const aliveRockIds = new Set<string>();
        for (const [uid, ent] of this.world.entities) {
            if (!ent.components.has(AsteroidComponent)) continue;
            activeRocks++;
            aliveRockIds.add(uid);
            const ar = ent.components.get(ArmorComponent);
            const cur = ar ? Math.max(0, ar.current) : 0;
            const prev = this.prevRockHp.get(uid) ?? cur;
            const max = this.prevRockMaxHp.get(uid) ?? Math.max(1, ar?.max ?? 40);
            if (cur < prev) {
                reward += 0.14 * ((prev - cur) / max);
            }
            this.prevRockHp.set(uid, cur);
        }
        for (const [uid, prev] of [...this.prevRockHp.entries()]) {
            if (!aliveRockIds.has(uid)) {
                if (prev > 0) {
                    rocksShattered++;
                    reward += 0.22;
                }
                this.prevRockHp.delete(uid);
                this.prevRockMaxHp.delete(uid);
            }
        }

        // Track ore scooped via REAL AsteroidPlugin OrePickupSystem!
        const agentAfter = this.world.entities.get(this.agentUuid);
        const selfAlive = this.isAlive(this.agentUuid);
        if (selfAlive && agentAfter) {
            const ps = agentAfter.components.get(PlayerStateComponent)!;
            const nowTons = cargoTons(ps);
            let nowVal = 0;
            for (const c of ps.holds) {
                nowVal += c.tons * conquestCargoUnitPrice(c.commodity);
            }
            tonsGain = Math.max(0, nowTons - this.prevCargoTons);
            const valGain = Math.max(0, nowVal - this.prevCargoValue);
            creditsGain = valGain;
            if (tonsGain > 0) {
                const avgPrice = valGain / Math.max(1, tonsGain);
                const rarityMult = avgPrice >= 8_000 ? 2.5 : avgPrice >= 4_000 ? 1.8 : avgPrice >= 1_800 ? 1.3 : 1.0;
                reward += 0.45 * tonsGain * rarityMult;
            }
            this.prevCargoTons = nowTons;
            this.prevCargoValue = nowVal;

            // Keep mining smoothly even if hold reaches 85%: clear hold so episode tests continuous throughput!
            if (nowTons >= Math.max(12, this.cargoCap - 2)) {
                ps.holds = [];
                this.prevCargoTons = 0;
                this.prevCargoValue = 0;
            }

            // Damage taken penalty (corona heat or roaming threat fire)
            const sh = agentAfter.components.get(ShieldComponent);
            const ar = agentAfter.components.get(ArmorComponent);
            const curHp = Math.max(0, sh?.current ?? 0) + Math.max(0, ar?.current ?? 0);
            const hpLost = Math.max(0, this.prevSelfHp - curHp);
            if (hpLost > 0) {
                reward -= 1.8 * (hpLost / this.selfMaxHp);
            }
            this.prevSelfHp = curHp;

            // Solar corona & outer perimeter discipline
            const am = agentAfter.components.get(MovementStateComponent)!;
            const rOrig = Math.hypot(am.position.x, am.position.y);
            if (rOrig < MEGA_STAR_CORONA_RADIUS || rOrig > MEGA_SAFE_RADIUS) {
                reward -= 0.08;
                hazardTick = 1;
            } else {
                const starD = clamp((950 - rOrig) / (950 - MEGA_STAR_CORONA_RADIUS), 0, 1);
                const perimD = clamp((rOrig - 3_400) / (MEGA_SAFE_RADIUS - 3_400), 0, 1);
                if ((starD > 0.5 || perimD > 0.5) && rOrig > 1) {
                    const toStarX = -am.position.x / rOrig;
                    const toStarY = -am.position.y / rOrig;
                    const fwdX = Math.sin(am.rotation.angle);
                    const fwdY = -Math.cos(am.rotation.angle);
                    const dot = fwdX * toStarX + fwdY * toStarY;
                    const into = dot * starD + (-dot) * perimD;
                    if (into > 0.25) reward -= 0.015 * into;
                }
            }

            // Replenish belt around agent so there are always fresh rocks to chain!
            let activeComets = 0;
            if (this.enableCometsAndSwarms) {
                for (const [, ent] of this.world.entities) {
                    const a = ent.components.get(AsteroidComponent);
                    if (a?.isComet) activeComets++;
                }
            }
            while (activeRocks < this.targetRocks) {
                let kind: 'belt' | 'comet' | 'swarm' = 'belt';
                if (this.enableCometsAndSwarms) {
                    if (activeComets < 1) { kind = 'comet'; activeComets++; }
                    else if (this.rng() < 0.22) kind = 'swarm';
                }
                this.spawnBeltAsteroid(am.position.x, am.position.y, 240, 720, kind);
                activeRocks++;
            }
        }

        if (this.missedShotsThisStep > 0) {
            reward -= 0.002 * Math.min(3, this.missedShotsThisStep);
        }

        let done = false;
        if (!selfAlive) {
            reward -= 2.5;
            done = true;
        } else if (this.stepCount >= MAX_EPISODE_STEPS) {
            done = true;
        }

        const obs = done ? this.reset() : this.getObservation();
        return { obs, reward, done, tonsGain, rocksShattered, hazardTick, creditsGain };
    }
}

if (process.argv.includes('--worker')) {
    const retailLoaded = loadRetailGameDataSync();
    const synthData = buildConquestSimGameData();
    let envs: PersistentRealEcsMinerEnv[] = [];
    let emitV5Obs = false;
    let emitV7Obs = false;
    let emitCreditsMetric = false;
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
            // INIT(numEnvs, seed, flags)
            const numEnvs = msg.readUInt32LE(1);
            const seed = msg.readUInt32LE(5);
            const flags = msg.length >= 13 ? msg.readUInt32LE(9) : 0;
            const forceRetail = (flags & 1) !== 0;
            emitV5Obs = (flags & 2) !== 0;
            const enableComets = (flags & 4) !== 0;
            emitV7Obs = (flags & 8) !== 0;
            emitCreditsMetric = enableComets;
            const dim = emitV7Obs ? MINER_V7_OBS_DIM : (emitV5Obs ? MINER_V5_OBS_DIM : MINER_OBS_DIM);
            envs = [];
            const obsAll = new Float32Array(numEnvs * dim);
            for (let i = 0; i < numEnvs; i++) {
                const env = new PersistentRealEcsMinerEnv(
                    seed + i * 7919,
                    retailLoaded.gameData,
                    synthData,
                    retailLoaded.isRetail,
                    forceRetail,
                    enableComets,
                );
                envs.push(env);
                obsAll.set(emitV7Obs ? env.getV5Observation(undefined, true) : (emitV5Obs ? env.getV5Observation() : env.getObservation()), i * dim);
            }
            writeFrame(new Uint8Array(obsAll.buffer));
        } else if (cmd === 3) {
            // STEP(actions[N * 4]) or heuristic baseline if flags==1 in cmd 7
            const n = envs.length;
            const dim = emitV7Obs ? MINER_V7_OBS_DIM : (emitV5Obs ? MINER_V5_OBS_DIM : MINER_OBS_DIM);
            const mStride = emitCreditsMetric ? 6 : 5;
            const outFloats = new Float32Array(n * (dim + mStride));
            const actSlice = new Float32Array(MINER_ACT_DIM);
            for (let i = 0; i < n; i++) {
                const base = 1 + i * MINER_ACT_DIM * 4;
                for (let k = 0; k < MINER_ACT_DIM; k++) {
                    actSlice[k] = msg.readFloatLE(base + k * 4);
                }
                const res = envs[i]!.step(actSlice);
                outFloats.set(emitV7Obs ? envs[i]!.getV5Observation(undefined, true) : (emitV5Obs ? envs[i]!.getV5Observation() : res.obs), i * dim);
                const mBase = n * dim + i * mStride;
                outFloats[mBase] = res.reward;
                outFloats[mBase + 1] = res.done ? 1 : 0;
                outFloats[mBase + 2] = res.tonsGain;
                outFloats[mBase + 3] = res.rocksShattered;
                outFloats[mBase + 4] = res.hazardTick;
                if (emitCreditsMetric) outFloats[mBase + 5] = res.creditsGain;
            }
            writeFrame(new Uint8Array(outFloats.buffer));
        } else if (cmd === 7) {
            // STEP_HEURISTIC() — steps all envs with the built-in heuristic miner for exact apples-to-apples benchmark!
            const n = envs.length;
            const dim = emitV7Obs ? MINER_V7_OBS_DIM : (emitV5Obs ? MINER_V5_OBS_DIM : MINER_OBS_DIM);
            const mStride = emitCreditsMetric ? 6 : 5;
            const outFloats = new Float32Array(n * (dim + mStride));
            const obsSlice = new Float32Array(MINER_OBS_DIM);
            const actSlice = new Float32Array(MINER_ACT_DIM);
            for (let i = 0; i < n; i++) {
                envs[i]!.getObservation(obsSlice);
                envs[i]!.computeHeuristicAction(obsSlice, actSlice);
                const res = envs[i]!.step(actSlice);
                outFloats.set(emitV7Obs ? envs[i]!.getV5Observation(undefined, true) : (emitV5Obs ? envs[i]!.getV5Observation() : res.obs), i * dim);
                const mBase = n * dim + i * mStride;
                outFloats[mBase] = res.reward;
                outFloats[mBase + 1] = res.done ? 1 : 0;
                outFloats[mBase + 2] = res.tonsGain;
                outFloats[mBase + 3] = res.rocksShattered;
                outFloats[mBase + 4] = res.hazardTick;
                if (emitCreditsMetric) outFloats[mBase + 5] = res.creditsGain;
            }
            writeFrame(new Uint8Array(outFloats.buffer));
        } else if (cmd === 6) {
            // RESET_ALL()
            const dim = emitV7Obs ? MINER_V7_OBS_DIM : (emitV5Obs ? MINER_V5_OBS_DIM : MINER_OBS_DIM);
            const obsAll = new Float32Array(envs.length * dim);
            for (let i = 0; i < envs.length; i++) {
                envs[i]!.reset();
                obsAll.set(emitV7Obs ? envs[i]!.getV5Observation(undefined, true) : (emitV5Obs ? envs[i]!.getV5Observation() : envs[i]!.getObservation()), i * dim);
            }
            writeFrame(new Uint8Array(obsAll.buffer));
        } else if (cmd === 4) {
            process.exit(0);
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
