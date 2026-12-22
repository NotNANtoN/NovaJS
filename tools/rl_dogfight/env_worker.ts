/**
 * Real NovaJS Headless ECS Dogfight Gym Worker (20 Hz, `dt = 50ms`).
 *
 * Uses the exact real NovaJS `World` + `MovementPlugin` + `WeaponPlugin` +
 * `ProjectilePlugin` + `CollisionsPlugin` + `HealthPlugin` + `DeathPlugin` +
 * `BlastPlugin` + `MegaSystemPlugin` so training/evaluation can run directly
 * against ground-truth NovaJS physics and verify zero sim-to-real gap.
 *
 * Binary framing protocol over stdin/stdout (little-endian):
 *   Request:  [uint32 byteLen][uint8 cmd][payload...]
 *     cmd 1 = INIT  (uint32 numEnvs, uint32 stage, uint32 seed)
 *     cmd 2 = RESET (uint32 envMaskOrAll, uint32 stage) -> returns obs[N * 40] float32
 *     cmd 3 = STEP  (float32 actions[N * 6])            -> returns obs[N*40], rew[N], done[N], info[N*4]
 *     cmd 4 = CLOSE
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
    MovementStateComponent,
} from 'nova_ecs/plugins/movement_plugin';
import { MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { TimePlugin, TimeResource } from 'nova_ecs/plugins/time_plugin';
import { System } from 'nova_ecs/system';
import { World } from 'nova_ecs/world';
import { GetEntity } from 'nova_ecs/arg_types';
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
import {
    DeathPlugin,
    DisabledComponent,
} from '../../nova/src/nova_plugin/death_plugin';
import { DestructionStartedComponent } from '../../nova/src/nova_plugin/destruction_state';
import {
    createEntityBudget,
    EntityBudgetPlugin,
    EntityBudgetResource,
} from '../../nova/src/nova_plugin/entity_budget';
import { FireWeaponPlugin, OwnerComponent, SourceComponent, WeaponsComponent } from '../../nova/src/nova_plugin/fire_weapon_plugin';
import { GameDataResource } from '../../nova/src/nova_plugin/game_data_resource';
import { ArmorComponent, HealthPlugin, ShieldComponent } from '../../nova/src/nova_plugin/health_plugin';
import {
    MEGA_SAFE_RADIUS,
    MEGA_STAR_CORONA_RADIUS,
} from '../../nova/src/nova_plugin/mega_system_layout';
import { MegaSystemPlugin } from '../../nova/src/nova_plugin/mega_system_plugin';
import {
    BayFighterAIPlugin,
} from '../../nova/src/nova_plugin/npc_fighter_ai';
import {
    ChooseRandomTargetComponent,
    FollowComponent,
    GovtComponent,
    ShootAllWeaponsComponent,
} from '../../nova/src/nova_plugin/npc_components';
import { makeNpc, WanderComponent } from '../../nova/src/nova_plugin/npc_plugin';
import { OutfitPlugin, OutfitsStateComponent } from '../../nova/src/nova_plugin/outfit_plugin';
import { PlatformPlugin, PlatformResource } from '../../nova/src/nova_plugin/platform_plugin';
import { ProjectileComponent } from '../../nova/src/nova_plugin/projectile_data';
import { ProjectilePlugin } from '../../nova/src/nova_plugin/projectile_plugin';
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
    DogfightThreatSnapshot,
} from '../../nova/src/nova_plugin/conquest/dogfight_mlp';
import { wrappedDelta } from '../../nova/src/nova_plugin/ai_steering';

const STEP_MS = 50; // 20 Hz
const MAX_EPISODE_STEPS = 600; // 30 seconds
const ARENA_HULLS = [
    'nova:128', // Tier 0: Shuttle
    'nova:187', // Tier 1: Fed Scout
    'nova:144', // Tier 2: Fed Viper
    'nova:133', // Tier 3: Starbridge
    'nova:137', // Tier 4: Valkyrie
    'nova:154', // Tier 5: Aurora Cruiser
    'nova:141', // Tier 6: Fed Destroyer
    'nova:143', // Tier 7: Fed Carrier
] as const;

const sharedGameData = buildConquestSimGameData();

function mulberry32(seed: number): () => number {
    let s = seed >>> 0;
    return () => {
        s = (s + 0x6D2B79F5) >>> 0;
        let t = Math.imul(s ^ (s >>> 15), 1 | s);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function makeSyncHitboxSystem(): System {
    return new System({
        name: 'RlSyncHitbox',
        before: [CollisionSystem],
        args: [
            AnimationComponent,
            Optional(HitboxHullComponent),
            GameDataResource,
            GetEntity,
        ] as const,
        step(animation, existingHull, gameData, entity) {
            if (existingHull || entity.components.has(ProjectileComponent)) return;
            const spriteId = animation.images.baseImage.id;
            const spriteSheet = gameData.data.SpriteSheet.getCached(spriteId);
            const frame0 = spriteSheet?.hulls[0];
            if (!frame0) return;
            entity.components.set(
                HitboxHullComponent,
                new CompositeHull(frame0.map(satPolygonFromConvexHull)),
            );
        },
    });
}

export class RealEcsDogfightEnv {
    public world!: World;
    public agentUuid = 'agent-0';
    public enemyUuids: string[] = [];
    public stage = 1;
    public stepCount = 0;
    public nowMs = 10_000;
    public rng: () => number;
    private prevSelfHp = 1;
    private prevEnemyHp = new Map<string, number>();
    private enemyMaxHp = new Map<string, number>();
    private selfMaxHp = 1;
    private stallTicks = 0;

    constructor(seed: number, stage = 1) {
        this.rng = mulberry32(seed);
        this.stage = stage;
        this.reset(stage);
    }

    public reset(stage = this.stage): Float32Array {
        this.stage = stage;
        this.stepCount = 0;
        this.nowMs = 10_000;
        this.stallTicks = 0;
        this.enemyUuids = [];
        this.prevEnemyHp.clear();
        this.enemyMaxHp.clear();

        const world = new World('rl-dogfight');
        world.resources.set(GameDataResource, sharedGameData);
        world.resources.set(SystemIdResource, 'nova:130');
        world.resources.set(PlatformResource, 'node');
        world.resources.set(RealmModeResource, 'ffa_mega');
        world.resources.set(EntityBudgetResource, createEntityBudget('modern'));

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
            world.addPlugin(p);
        }
        world.addSystem(makeSyncHitboxSystem());

        const time = world.resources.get(TimeResource)!;
        time.fixedDelta_ms = STEP_MS;
        time.time = this.nowMs;

        const numEnemies = stage >= 3 ? 3 : 1;
        // Pick hull tiers: matched or +/- 1 tier in stage 1/2/3
        const baseTier = Math.floor(this.rng() * ARENA_HULLS.length);
        const selfHull = ARENA_HULLS[baseTier]!;

        const spawnCenterAngle = this.rng() * Math.PI * 2;
        const spawnCenterR = stage >= 3
            ? 650 + this.rng() * 3_500
            : 1_200 + this.rng() * 1_600;
        const cx = Math.cos(spawnCenterAngle) * spawnCenterR;
        const cy = Math.sin(spawnCenterAngle) * spawnCenterR;

        const spawnShip = (
            id: string,
            hullId: string,
            tier: number,
            x: number,
            y: number,
            heading: number,
            isRlAgent: boolean,
            govtId: number,
        ): Entity => {
            const shipData = sharedGameData.data.Ship.getCached(hullId)!;
            const ent = makeNpc(shipData);
            ent.components.delete(ChooseRandomTargetComponent);
            ent.components.delete(WanderComponent);
            // Remove combat AI during the 1-tick hitbox warmup so enemies never get
            // a 1-tick head start over the RL agent!
            ent.components.delete(FollowComponent);
            ent.components.delete(ShootAllWeaponsComponent);
            const mov = ent.components.get(MovementStateComponent)!;
            mov.position = new Position(x, y);
            mov.rotation = new Angle(heading);
            mov.velocity = new Vector(0, 0);

            applyConquestBotHullAndOutfitsSync(ent, shipData, undefined, sharedGameData, {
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
                .set(ConquestBotBrainComponent, {
                    aiBackend: isRlAgent ? 'rl' : 'heuristic',
                })
                .set(MultiplayerData, { owner: 'server' });
            world.entities.set(id, ent);
            return ent;
        };

        const sepDist = 420 + this.rng() * 340;
        const a0 = this.rng() * Math.PI * 2;
        const ax = cx + Math.cos(a0) * sepDist * 0.5;
        const ay = cy + Math.sin(a0) * sepDist * 0.5;
        const agentEnt = spawnShip(
            this.agentUuid,
            selfHull,
            baseTier,
            ax,
            ay,
            Math.atan2(cx - ax, -(cy - ay)) + (this.rng() - 0.5) * 1.2,
            true,
            FEDERATION_GOVT,
        );
        const sShield = agentEnt.components.get(ShieldComponent)!;
        const sArmor = agentEnt.components.get(ArmorComponent)!;
        this.selfMaxHp = Math.max(1, sShield.max + sArmor.max);
        this.prevSelfHp = sShield.current + sArmor.current;

        for (let e = 0; e < numEnemies; e++) {
            const deltaTier = stage >= 2 ? Math.floor(this.rng() * 3) - 1 : 0;
            const eTier = Math.max(0, Math.min(ARENA_HULLS.length - 1, baseTier + deltaTier));
            const eHull = ARENA_HULLS[eTier]!;
            const ea = a0 + ((e + 1) / (numEnemies + 1)) * Math.PI * 2;
            const ex = cx + Math.cos(ea) * sepDist * 0.5;
            const ey = cy + Math.sin(ea) * sepDist * 0.5;
            const eUuid = `enemy-${e}`;
            const eEnt = spawnShip(
                eUuid,
                eHull,
                eTier,
                ex,
                ey,
                Math.atan2(cx - ex, -(cy - ey)) + (this.rng() - 0.5) * 1.2,
                false,
                AURORAN_GOVT + e,
            );
            this.enemyUuids.push(eUuid);
            const es = eEnt.components.get(ShieldComponent)!;
            const eaComp = eEnt.components.get(ArmorComponent)!;
            const maxHp = Math.max(1, es.max + eaComp.max);
            this.enemyMaxHp.set(eUuid, maxHp);
            this.prevEnemyHp.set(eUuid, es.current + eaComp.current);
            // Set enemy target to nearest other ship (initially agent)
            eEnt.components.set(TargetComponent, { target: this.agentUuid });
        }

        agentEnt.components.set(TargetComponent, { target: this.enemyUuids[0] });
        this.world = world;
        // 1 warmup step with combat AI paused to populate hitboxes & weapon entries fairly
        this.world.step();
        for (const eUuid of this.enemyUuids) {
            const eEnt = this.world.entities.get(eUuid);
            if (eEnt) {
                eEnt.components.set(FollowComponent, undefined);
                eEnt.components.set(ShootAllWeaponsComponent, undefined);
            }
        }
        return this.getObservation();
    }

    private isShipAlive(uuid: string): boolean {
        const ent = this.world.entities.get(uuid);
        if (!ent) return false;
        if (ent.components.has(DestructionStartedComponent)) return false;
        if (ent.components.get(DisabledComponent) === true) return false;
        const armor = ent.components.get(ArmorComponent);
        return !armor || armor.current > 0;
    }

    private buildSnapshot(uuid: string): DogfightThreatSnapshot | undefined {
        const ent = this.world.entities.get(uuid);
        if (!ent) return undefined;
        const mov = ent.components.get(MovementStateComponent);
        if (!mov) return undefined;
        const shield = ent.components.get(ShieldComponent);
        const armor = ent.components.get(ArmorComponent);
        const sRatio = shield && shield.max > 0 ? Math.max(0, shield.current / shield.max) : 0;
        const aRatio = armor && armor.max > 0 ? Math.max(0, armor.current / armor.max) : 0;
        const maxHp = (shield?.max ?? 0) + (armor?.max ?? 0);
        const curHp = Math.max(0, shield?.current ?? 0) + Math.max(0, armor?.current ?? 0);
        const profile = evaluateShipCombatProfile({
            shipId: ent.components.get(ShipComponent)?.id,
            botTier: ent.components.get(ConquestBotComponent)?.tier,
            shipData: ent.components.get(ShipDataComponent),
            shield,
            armor,
            weapons: ent.components.get(WeaponsStateComponent),
            outfits: ent.components.get(OutfitsStateComponent),
            movementPhysics: ent.components.get(MovementPhysicsComponent),
            gameData: sharedGameData,
        });
        return {
            x: mov.position.x,
            y: mov.position.y,
            vx: mov.velocity.x,
            vy: mov.velocity.y,
            rotationRad: mov.rotation.angle,
            shieldRatio: sRatio,
            armorRatio: aRatio,
            hpRatio: maxHp > 0 ? curHp / maxHp : 0,
            combatRating: profile.combatRating,
        };
    }

    public getObservation(out = new Float32Array(DOGFIGHT_OBS_DIM)): Float32Array {
        const agent = this.world.entities.get(this.agentUuid);
        if (!agent) {
            out.fill(0);
            return out;
        }
        const mov = agent.components.get(MovementStateComponent)!;
        const phys = agent.components.get(MovementPhysicsComponent)!;
        const shield = agent.components.get(ShieldComponent);
        const armor = agent.components.get(ArmorComponent);
        const weapons = agent.components.get(WeaponsStateComponent);
        const weaponsLocal = agent.components.get(WeaponsComponent);

        // Find primary (nearest alive) and second nearest alive enemy
        const living: Array<{ uuid: string; distSq: number; snap: DogfightThreatSnapshot }> = [];
        for (const eUuid of this.enemyUuids) {
            if (!this.isShipAlive(eUuid)) continue;
            const snap = this.buildSnapshot(eUuid);
            if (!snap) continue;
            const dx = wrappedDelta(mov.position.x, snap.x);
            const dy = wrappedDelta(mov.position.y, snap.y);
            living.push({ uuid: eUuid, distSq: dx * dx + dy * dy, snap });
        }
        living.sort((a, b) => a.distSq - b.distSq);

        if (living.length === 0) {
            out.fill(0);
            return out;
        }
        agent.components.set(TargetComponent, { target: living[0]!.uuid });

        // Top 3 closest incoming hostile projectiles sorted by TCA
        const projs: Array<{ tca: number; x: number; y: number; vx: number; vy: number }> = [];
        for (const ent of this.world.entities.values()) {
            if (!ent.components.has(ProjectileComponent)) continue;
            const src = ent.components.get(SourceComponent);
            const owner = ent.components.get(OwnerComponent)?.owner;
            if (src === this.agentUuid || owner === this.agentUuid) continue;
            const pmov = ent.components.get(MovementStateComponent);
            if (!pmov) continue;
            const rx = wrappedDelta(mov.position.x, pmov.position.x);
            const ry = wrappedDelta(mov.position.y, pmov.position.y);
            if (rx * rx + ry * ry > 900 * 900) continue;
            const rvx = pmov.velocity.x - mov.velocity.x;
            const rvy = pmov.velocity.y - mov.velocity.y;
            const vSq = rvx * rvx + rvy * rvy;
            const tca = vSq > 1e-3 ? Math.max(0, -(rx * rvx + ry * rvy) / vSq) : 2.0;
            if (tca > 2.0) continue;
            projs.push({ tca, x: pmov.position.x, y: pmov.position.y, vx: pmov.velocity.x, vy: pmov.velocity.y });
        }
        projs.sort((a, b) => a.tca - b.tca);

        let primaryReady = 0;
        let secondaryReady = 0;
        if (weapons) {
            for (const [wId, wState] of weapons) {
                if (wState.count <= 0) continue;
                const wData = sharedGameData.data.Weapon.getCached(wId);
                if (!wData) continue;
                const owed = weaponsLocal?.get(wId)?.shotsOwed ?? 1;
                const ready = owed >= 0.99 ? 1 : 0;
                if (wData.fireGroup === 'secondary') {
                    secondaryReady = Math.max(secondaryReady, ready);
                } else {
                    primaryReady = Math.max(primaryReady, ready);
                }
            }
        }

        const selfProfile = evaluateShipCombatProfile({
            shipId: agent.components.get(ShipComponent)?.id,
            botTier: agent.components.get(ConquestBotComponent)?.tier,
            shipData: agent.components.get(ShipDataComponent),
            shield,
            armor,
            weapons,
            outfits: agent.components.get(OutfitsStateComponent),
            movementPhysics: phys,
            gameData: sharedGameData,
        });

        const p0 = projs[0];
        const p1 = projs[1];
        const p2 = projs[2];
        return buildDogfightObservation({
            selfX: mov.position.x,
            selfY: mov.position.y,
            selfVx: mov.velocity.x,
            selfVy: mov.velocity.y,
            selfRotationRad: mov.rotation.angle,
            selfMaxVelocity: phys.maxVelocity,
            selfShieldRatio: shield && shield.max > 0 ? Math.max(0, shield.current / shield.max) : 0,
            selfArmorRatio: armor && armor.max > 0 ? Math.max(0, armor.current / armor.max) : 0,
            selfEnergyRatio: 1,
            primaryReady,
            secondaryReady,
            selfCombatRating: selfProfile.combatRating,
            primaryTarget: living[0]!.snap,
            secondThreat: living[1]?.snap,
            projCount: Math.min(3, projs.length),
            projX0: p0?.x ?? 0, projY0: p0?.y ?? 0, projVx0: p0?.vx ?? 0, projVy0: p0?.vy ?? 0,
            projX1: p1?.x ?? 0, projY1: p1?.y ?? 0, projVx1: p1?.vx ?? 0, projVy1: p1?.vy ?? 0,
            projX2: p2?.x ?? 0, projY2: p2?.y ?? 0, projVx2: p2?.vx ?? 0, projVy2: p2?.vy ?? 0,
        }, out);
    }

    public step(actions: Float32Array): {
        obs: Float32Array;
        reward: number;
        done: boolean;
        won: number;
        dmgDealt: number;
        dmgTaken: number;
    } {
        const agent = this.world.entities.get(this.agentUuid);
        if (agent && this.isShipAlive(this.agentUuid)) {
            const mov = agent.components.get(MovementStateComponent)!;
            const phys = agent.components.get(MovementPhysicsComponent)!;
            const weapons = agent.components.get(WeaponsStateComponent);
            const tgtUuid = agent.components.get(TargetComponent)?.target;
            const tgtEnt = tgtUuid ? this.world.entities.get(tgtUuid) : undefined;
            const tgtMov = tgtEnt?.components.get(MovementStateComponent);
            const dist = tgtMov
                ? Math.hypot(
                    wrappedDelta(mov.position.x, tgtMov.position.x),
                    wrappedDelta(mov.position.y, tgtMov.position.y),
                )
                : 9999;

            applyDogfightFlightAction(mov, phys, actions);
            applyDogfightWeaponAction(weapons, sharedGameData, tgtUuid, dist, actions);
        }

        // Retarget FFA enemies toward nearest living rival
        if (this.enemyUuids.length > 1) {
            const allShips = [this.agentUuid, ...this.enemyUuids].filter(id => this.isShipAlive(id));
            for (const eUuid of this.enemyUuids) {
                if (!this.isShipAlive(eUuid)) continue;
                const eEnt = this.world.entities.get(eUuid)!;
                const eMov = eEnt.components.get(MovementStateComponent)!;
                let bestId: string | undefined;
                let bestDistSq = Infinity;
                for (const otherId of allShips) {
                    if (otherId === eUuid) continue;
                    const oMov = this.world.entities.get(otherId)?.components.get(MovementStateComponent);
                    if (!oMov) continue;
                    const dx = wrappedDelta(eMov.position.x, oMov.position.x);
                    const dy = wrappedDelta(eMov.position.y, oMov.position.y);
                    const dSq = dx * dx + dy * dy;
                    if (dSq < bestDistSq) {
                        bestDistSq = dSq;
                        bestId = otherId;
                    }
                }
                eEnt.components.set(TargetComponent, { target: bestId });
            }
        }

        this.nowMs += STEP_MS;
        this.world.resources.get(TimeResource)!.time = this.nowMs;
        this.world.step();
        this.stepCount++;

        let reward = 0;
        let dmgDealtNorm = 0;
        let dmgTakenNorm = 0;

        // Compute own HP delta
        const selfAlive = this.isShipAlive(this.agentUuid);
        const agentAfter = this.world.entities.get(this.agentUuid);
        const curSelfHp = selfAlive && agentAfter
            ? Math.max(0, agentAfter.components.get(ShieldComponent)?.current ?? 0)
              + Math.max(0, agentAfter.components.get(ArmorComponent)?.current ?? 0)
            : 0;
        const hpLost = Math.max(0, this.prevSelfHp - curSelfHp);
        dmgTakenNorm = hpLost / this.selfMaxHp;
        reward -= dmgTakenNorm;
        this.prevSelfHp = curSelfHp;

        // Compute enemy HP deltas and kills
        let aliveEnemies = 0;
        let minEnemyDist = Infinity;
        const selfMov = agentAfter?.components.get(MovementStateComponent);

        for (const eUuid of this.enemyUuids) {
            const alive = this.isShipAlive(eUuid);
            const prevHp = this.prevEnemyHp.get(eUuid) ?? 0;
            const maxHp = this.enemyMaxHp.get(eUuid) ?? 1;
            let curHp = 0;
            if (alive) {
                aliveEnemies++;
                const eEnt = this.world.entities.get(eUuid)!;
                curHp = Math.max(0, eEnt.components.get(ShieldComponent)?.current ?? 0)
                    + Math.max(0, eEnt.components.get(ArmorComponent)?.current ?? 0);
                const eMov = eEnt.components.get(MovementStateComponent);
                if (selfMov && eMov) {
                    const d = Math.hypot(
                        wrappedDelta(selfMov.position.x, eMov.position.x),
                        wrappedDelta(selfMov.position.y, eMov.position.y),
                    );
                    if (d < minEnemyDist) minEnemyDist = d;
                }
            }
            const dealt = Math.max(0, prevHp - curHp);
            if (dealt > 0) {
                const norm = dealt / maxHp;
                dmgDealtNorm += norm;
                reward += norm;
            }
            if (prevHp > 0 && !alive) {
                reward += 2.0; // kill bonus
            }
            this.prevEnemyHp.set(eUuid, curHp);
        }

        // Hazard penalties
        if (selfAlive && selfMov) {
            const rOrigin = Math.hypot(selfMov.position.x, selfMov.position.y);
            if (rOrigin < MEGA_STAR_CORONA_RADIUS || rOrigin > MEGA_SAFE_RADIUS) {
                reward -= 0.05;
            }
            if (dmgDealtNorm > 0 || minEnemyDist <= 1_000) {
                this.stallTicks = 0;
            } else {
                this.stallTicks++;
                if (this.stallTicks > 160) {
                    reward -= 0.01;
                }
            }
        }

        let done = false;
        let won = 0;
        if (!selfAlive && aliveEnemies === 0) {
            // Simultaneous mutual kill on the same tick -> 0.5 draw (not a full loss!)
            reward -= 1.0;
            done = true;
            won = 0.5;
        } else if (!selfAlive) {
            reward -= 2.0;
            done = true;
            won = 0;
        } else if (aliveEnemies === 0) {
            done = true;
            won = 1;
        } else if (this.stepCount >= MAX_EPISODE_STEPS) {
            done = true;
            won = dmgDealtNorm > dmgTakenNorm ? 1 : 0;
        }

        const obs = done ? this.reset(this.stage) : this.getObservation();
        return { obs, reward, done, won, dmgDealt: dmgDealtNorm, dmgTaken: dmgTakenNorm };
    }
}

// Binary stdin/stdout server mode when launched with `--worker`
if (process.argv.includes('--worker')) {
    let envs: RealEcsDogfightEnv[] = [];
    const stdin = process.stdin;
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
            const numEnvs = msg.readUInt32LE(1);
            const stage = msg.readUInt32LE(5);
            const seed = msg.readUInt32LE(9);
            envs = [];
            const obsAll = new Float32Array(numEnvs * DOGFIGHT_OBS_DIM);
            for (let i = 0; i < numEnvs; i++) {
                const env = new RealEcsDogfightEnv(seed + i * 7919, stage);
                envs.push(env);
                obsAll.set(env.getObservation(), i * DOGFIGHT_OBS_DIM);
            }
            writeFrame(new Uint8Array(obsAll.buffer));
        } else if (cmd === 2) {
            const stage = msg.readUInt32LE(1);
            const obsAll = new Float32Array(envs.length * DOGFIGHT_OBS_DIM);
            for (let i = 0; i < envs.length; i++) {
                obsAll.set(envs[i]!.reset(stage), i * DOGFIGHT_OBS_DIM);
            }
            writeFrame(new Uint8Array(obsAll.buffer));
        } else if (cmd === 3) {
            const n = envs.length;
            const actView = new Float32Array(
                msg.buffer,
                msg.byteOffset + 1,
                n * DOGFIGHT_ACT_DIM,
            );
            // Response: obs[n*40] + rew[n] + done[n] + won[n] + dmgDealt[n] + dmgTaken[n]
            const outFloats = new Float32Array(n * (DOGFIGHT_OBS_DIM + 5));
            const actSlice = new Float32Array(DOGFIGHT_ACT_DIM);
            for (let i = 0; i < n; i++) {
                const baseA = i * DOGFIGHT_ACT_DIM;
                for (let k = 0; k < DOGFIGHT_ACT_DIM; k++) {
                    actSlice[k] = actView[baseA + k]!;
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
        }
    };

    stdin.on('data', (chunk: Buffer) => {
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
