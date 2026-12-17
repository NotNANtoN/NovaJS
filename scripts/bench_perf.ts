/**
 * Reproducible performance benchmark harness for NovaJS latency, bytes, and lag hillclimb.
 *
 * Measures:
 * 1. Crowded 60 Hz Server Simulation Step (avg/p50/p95/p99/max ms/tick, heap delta)
 * 2. ECS World Setup (topological sort), Query/Dispatch overhead & Event Fanout bugs
 * 3. Client Input Prediction / Reconciliation & Remote Movement Interpolation
 * 4. Multiplayer Delta Encoding, Binary Packet Serialization & Wire Bytes/Tick
 *
 * Usage: bun scripts/bench_perf.ts [--profile]
 */

import { performance } from 'node:perf_hooks';
import { MockGameData } from 'novadatainterface/MockGameData';
import { getDefaultPlanetData } from 'novadatainterface/PlanetData';
import { getDefaultShipData } from 'novadatainterface/ShipData';
import { getDefaultProjectileWeaponData } from 'novadatainterface/WeaponData';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Entity } from 'nova_ecs/entity';
import { Component } from 'nova_ecs/component';
import { Resource } from 'nova_ecs/resource';
import { Optional } from 'nova_ecs/optional';
import { Query } from 'nova_ecs/query';
import { System } from 'nova_ecs/system';
import { SingletonComponent, World } from 'nova_ecs/world';
import { DeltaPlugin } from 'nova_ecs/plugins/delta_plugin';
import {
    ClientPrediction,
    MovementCommand,
} from 'nova_ecs/plugins/input_prediction';
import {
    MovementPhysics,
    MovementPhysicsComponent,
    MovementPlugin,
    MovementState,
    MovementStateComponent,
    MovementType,
    queueRemoteMovementSnapshot,
    RemoteMovementPresentationComponent,
    RemoteMovementPresentationSystem,
} from 'nova_ecs/plugins/movement_plugin';
import {
    Communicator,
    multiplayer,
    MultiplayerData,
    Peers,
} from 'nova_ecs/plugins/multiplayer_plugin';
import { FIXED_TIME_STEP_MS, TimePlugin, TimeResource } from 'nova_ecs/plugins/time_plugin';
import { CommunicatorMessage, MessageType } from '../nova/src/communication/CommunicatorMessage';
import { SocketMessage } from '../nova/src/communication/SocketMessage';
import {
    BinaryPacketSession,
    decodeFastBinaryPacket,
    tryEncodeFastBinaryPacket,
} from '../nova/src/communication/binary_packet';
import { SmallMapControlSystem, SmallMapResource, SmallMap } from '../nova/src/display/small_map_plugin';
import { EcsControlEvent } from '../nova/src/nova_plugin/controls_plugin';
import { makeAsteroid, makeOre } from '../nova/src/nova_plugin/asteroid_plugin';
import {
    AURORAN_GOVT,
    CONQUEST_SOL_SYSTEM,
    ConquestBotComponent,
    FEDERATION_GOVT,
} from '../nova/src/nova_plugin/conquest_mode';
import { createEntityBudget, EntityBudgetResource } from '../nova/src/nova_plugin/entity_budget';
import { GameDataResource } from '../nova/src/nova_plugin/game_data_resource';
import { ArmorComponent, HealthPlugin, ShieldComponent } from '../nova/src/nova_plugin/health_plugin';
import { InitiateJumpEvent, JumpStateComponent } from '../nova/src/nova_plugin/jump_plugin';
import { makePlanet } from '../nova/src/nova_plugin/make_planet';
import { BoardingOutcomeEvent } from '../nova/src/nova_plugin/boarding_plugin';
import { MissionRuntimeResource } from '../nova/src/nova_plugin/mission_plugin';
import { MissionShipBoardedSystem } from '../nova/src/nova_plugin/mission_ship_plugin';
import { GovtComponent, NpcAIComponent } from '../nova/src/nova_plugin/npc_components';
import { PlatformResource } from '../nova/src/nova_plugin/platform_plugin';
import { createInitialPlayerState, PlayerStateComponent } from '../nova/src/nova_plugin/player_state';
import {
    ProjectileComponent,
    ProjectileDataComponent,
} from '../nova/src/nova_plugin/projectile_data';
import { ShipComponent, ShipDataComponent } from '../nova/src/nova_plugin/ship_plugin';
import { Stat } from '../nova/src/nova_plugin/stat';
import { SystemIdResource } from '../nova/src/nova_plugin/system_id_resource';
import { SystemPlugin } from '../nova/src/nova_plugin/system_plugin';
import { TargetComponent } from '../nova/src/nova_plugin/target_component';
import { OwnerComponent } from '../nova/src/nova_plugin/fire_weapon_plugin';
import { WeaponsStateComponent } from '../nova/src/nova_plugin/weapons_state';
import { BehaviorSubject, Subject } from 'rxjs';

const SHOW_PROFILE = process.argv.includes('--profile');

function makeRng(seed: number) {
    let s = seed >>> 0;
    return () => {
        s = (Math.imul(1664525, s) + 1013904223) >>> 0;
        return s / 0x100000000;
    };
}

interface LatencyStats {
    avg: number;
    p50: number;
    p95: number;
    p99: number;
    max: number;
}

function summarize(samples: number[]): LatencyStats {
    const sorted = [...samples].sort((a, b) => a - b);
    const sum = sorted.reduce((acc, v) => acc + v, 0);
    const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] ?? 0;
    return {
        avg: sum / sorted.length,
        p50: at(0.5),
        p95: at(0.95),
        p99: at(0.99),
        max: sorted[sorted.length - 1] ?? 0,
    };
}

function maybeGc() {
    const g = globalThis as unknown as { gc?: () => void; Bun?: { gc?: (sync: boolean) => void } };
    if (g.Bun?.gc) {
        g.Bun.gc(true);
    } else if (g.gc) {
        g.gc();
    }
}

function makeShipEntity(
    uuid: string,
    x: number,
    y: number,
    vx: number,
    vy: number,
    angle: number,
    shipId: string,
    owner: string,
    physics: MovementPhysics,
): Entity {
    const shipData = {
        ...getDefaultShipData(),
        id: shipId,
        name: shipId,
        physics: {
            ...getDefaultShipData().physics,
            speed: physics.maxVelocity,
            acceleration: physics.acceleration,
            turnRate: physics.turnRate,
            shield: 300,
            armor: 200,
            shieldRecharge: 10,
            armorRecharge: 2,
            energy: 200,
            energyRecharge: 15,
            fuel: 400,
        },
    };
    const weapons = new Map([
        ['nova:128', {
            id: 'nova:128',
            count: 2,
            firing: true,
            secondary: false,
            weaponData: {
                ...getDefaultProjectileWeaponData(),
                id: 'nova:128',
                fireRate: 3,
                shotSpeed: 900,
                duration: 1200,
                shieldDamage: 15,
                armorDamage: 10,
            },
        }],
    ]);
    return new Entity(uuid)
        .addComponent(ShipComponent, { id: shipId })
        .addComponent(ShipDataComponent, shipData)
        .addComponent(MovementStateComponent, {
            position: new Position(x, y),
            velocity: new Vector(vx, vy),
            rotation: new Angle(angle),
            accelerating: 1,
            turning: 0,
            turnBack: false,
        })
        .addComponent(MovementPhysicsComponent, { ...physics })
        .addComponent(ShieldComponent, new Stat({ current: 300, max: 300, recharge: 10 }))
        .addComponent(ArmorComponent, new Stat({ current: 200, max: 200, recharge: 2 }))
        .addComponent(TargetComponent, { target: undefined })
        .addComponent(WeaponsStateComponent, weapons as never)
        .addComponent(MultiplayerData, { owner });
}

// ---------------------------------------------------------------------------
// 1. Crowded Server 60 Hz Simulation Step + Heap Pressure
// ---------------------------------------------------------------------------
async function benchCrowdedServerSimulation() {
    const rng = makeRng(42);
    const gameData = new MockGameData();
    const world = new World('bench-conquest-sol');
    world.resources.set(GameDataResource, gameData);
    world.resources.set(PlatformResource, 'node');
    world.resources.set(SystemIdResource, CONQUEST_SOL_SYSTEM);
    world.resources.set(EntityBudgetResource, createEntityBudget('modern'));
    await world.addPlugin(SystemPlugin);

    const time = world.resources.get(TimeResource)!;
    time.fixedDelta_ms = FIXED_TIME_STEP_MS;

    // 2 planets
    for (let i = 0; i < 2; i++) {
        const pd = {
            ...getDefaultPlanetData(),
            id: `nova:${128 + i}`,
            name: i === 0 ? 'Earth' : 'Mars',
            position: [i === 0 ? -400 : 800, i === 0 ? -200 : 500] as [number, number],
        };
        const p = makePlanet(pd);
        p.components.set(MultiplayerData, { owner: 'server' });
        world.entities.set(`planet-${i}`, p);
    }

    const basePhysics: MovementPhysics = {
        maxVelocity: 420,
        turnRate: 2.5,
        acceleration: 180,
        movementType: MovementType.INERTIAL,
    };

    // 4 player ships in Conquest mode
    for (let i = 0; i < 4; i++) {
        const pState = createInitialPlayerState();
        pState.gameMode = 'conquest';
        pState.currentSystem = CONQUEST_SOL_SYSTEM;
        pState.credits = 50_000;
        const ship = makeShipEntity(
            `player-${i}`,
            (rng() - 0.5) * 1600,
            (rng() - 0.5) * 1600,
            (rng() - 0.5) * 200,
            (rng() - 0.5) * 200,
            rng() * Math.PI * 2,
            'nova:128',
            `peer-${i}`,
            basePhysics,
        );
        ship.addComponent(PlayerStateComponent, pState);
        world.entities.set(`player-${i}`, ship);
    }

    // 16 Conquest bots (8 Federation + 8 Auroran)
    for (let i = 0; i < 16; i++) {
        const isFed = i < 8;
        const uuid = `cbot-${i}`;
        const ship = makeShipEntity(
            uuid,
            (isFed ? -600 : 600) + (rng() - 0.5) * 900,
            (rng() - 0.5) * 1400,
            (rng() - 0.5) * 180,
            (rng() - 0.5) * 180,
            rng() * Math.PI * 2,
            'nova:128',
            'server',
            basePhysics,
        );
        ship.addComponent(GovtComponent, { id: isFed ? FEDERATION_GOVT : AURORAN_GOVT });
        ship.addComponent(NpcAIComponent, {
            aiType: 'warship',
            combatRole: 'warship',
        } as never);
        ship.addComponent(ConquestBotComponent, {
            factionGovt: isFed ? FEDERATION_GOVT : AURORAN_GOVT,
            homeSystem: CONQUEST_SOL_SYSTEM,
            tier: i % 3,
            credits: 15_000,
            mode: i % 4 === 0 ? 'gather' : 'attack',
            callsign: `Bot-${i}`,
            archetype: 'brawler',
            garrison: i % 5 === 0,
            spawnedAt: 0,
            idleSince: 0,
        } as never);
        world.entities.set(uuid, ship);
    }

    // 24 regular NPC ships (traders/warships)
    for (let i = 0; i < 24; i++) {
        const uuid = `npc-${i}`;
        const ship = makeShipEntity(
            uuid,
            (rng() - 0.5) * 3200,
            (rng() - 0.5) * 3200,
            (rng() - 0.5) * 220,
            (rng() - 0.5) * 220,
            rng() * Math.PI * 2,
            'nova:128',
            'server',
            basePhysics,
        );
        ship.addComponent(GovtComponent, { id: i % 2 === 0 ? FEDERATION_GOVT : AURORAN_GOVT });
        ship.addComponent(NpcAIComponent, {
            aiType: 'warship',
            combatRole: 'warship',
        } as never);
        ship.components.get(TargetComponent)!.target = `npc-${(i + 1) % 24}`;
        world.entities.set(uuid, ship);
    }

    // 16 asteroids + 8 ores
    for (let i = 0; i < 16; i++) {
        const a = makeAsteroid('nova:128', new Position((rng() - 0.5) * 3000, (rng() - 0.5) * 3000));
        a.components.set(MultiplayerData, { owner: 'server' });
        world.entities.set(`ast-${i}`, a);
    }
    for (let i = 0; i < 8; i++) {
        const o = makeOre('nova:140', 'Crystal', 2, new Position((rng() - 0.5) * 2000, (rng() - 0.5) * 2000));
        o.components.set(MultiplayerData, { owner: 'server' });
        world.entities.set(`ore-${i}`, o);
    }

    // 24 active projectiles
    const projData = {
        ...getDefaultProjectileWeaponData(),
        id: 'nova:128',
        shotSpeed: 850,
        duration: 20_000,
        shieldDamage: 12,
        armorDamage: 8,
    };
    for (let i = 0; i < 24; i++) {
        const angle = rng() * Math.PI * 2;
        const proj = new Entity(`proj-${i}`)
            .addComponent(ProjectileComponent, { id: 'nova:128', source: `cbot-${i % 16}` })
            .addComponent(ProjectileDataComponent, projData)
            .addComponent(OwnerComponent, { owner: `cbot-${i % 16}` })
            .addComponent(MovementStateComponent, {
                position: new Position((rng() - 0.5) * 1800, (rng() - 0.5) * 1800),
                velocity: new Vector(Math.sin(angle) * 850, -Math.cos(angle) * 850),
                rotation: new Angle(angle),
                accelerating: 0,
                turning: 0,
                turnBack: false,
            })
            .addComponent(MovementPhysicsComponent, {
                maxVelocity: 850,
                turnRate: 0,
                acceleration: 0,
                movementType: MovementType.INERTIAL,
            })
            .addComponent(MultiplayerData, { owner: 'server' });
        world.entities.set(`proj-${i}`, proj);
    }

    // Warmup 60 ticks
    for (let i = 0; i < 60; i++) {
        world.step();
    }

    maybeGc();
    const heapBefore = process.memoryUsage().heapUsed;
    let totalAllocDelta = 0;
    let prevHeap = heapBefore;

    const TICKS = 600;
    const samples: number[] = new Array(TICKS);
    for (let i = 0; i < TICKS; i++) {
        const t0 = performance.now();
        world.step();
        samples[i] = performance.now() - t0;
        const curHeap = process.memoryUsage().heapUsed;
        if (curHeap > prevHeap) {
            totalAllocDelta += curHeap - prevHeap;
        }
        prevHeap = curHeap;
    }

    const heapAfter = process.memoryUsage().heapUsed;

    // Optional per-system breakdown over 60 ticks
    const systemTimings = new Map<string, { totalMs: number; calls: number }>();
    if (SHOW_PROFILE) {
        const sysList = (world as unknown as { systems: System[] }).systems;
        const originals = new Map<System, System['step']>();
        for (const s of sysList) {
            const orig = s.step;
            originals.set(s, orig);
            const stat = { totalMs: 0, calls: 0 };
            systemTimings.set(s.name, stat);
            (s as { step: (...args: unknown[]) => void }).step = function (...args: unknown[]) {
                const t0 = performance.now();
                orig.apply(this, args as never);
                stat.totalMs += performance.now() - t0;
                stat.calls++;
            };
        }
        for (let i = 0; i < 60; i++) {
            world.step();
        }
        for (const [s, orig] of originals) {
            (s as { step: System['step'] }).step = orig;
        }
    }

    return {
        entityCount: world.entities.size,
        stats: summarize(samples),
        heapAllocMB: totalAllocDelta / (1024 * 1024),
        heapAllocKBPerTick: totalAllocDelta / TICKS / 1024,
        heapNetDeltaMB: (heapAfter - heapBefore) / (1024 * 1024),
        systemTimings,
    };
}

// ---------------------------------------------------------------------------
// 2. ECS World Build (Topo Sort), Pure Dispatch & Fanout Checks
// ---------------------------------------------------------------------------
async function benchEcsCoreAndFanout() {
    // 2a. World setup time (addSystem / topological sort) across 10 builds
    const buildTimes: number[] = [];
    for (let i = 0; i < 10; i++) {
        const w = new World(`build-${i}`);
        w.resources.set(GameDataResource, new MockGameData());
        w.resources.set(PlatformResource, 'node');
        w.resources.set(SystemIdResource, CONQUEST_SOL_SYSTEM);
        w.resources.set(EntityBudgetResource, createEntityBudget('modern'));
        const t0 = performance.now();
        await w.addPlugin(SystemPlugin);
        buildTimes.push(performance.now() - t0);
    }

    // 2b. Pure ECS dispatch & query overhead (60 systems, 80 entities, 600 ticks)
    const CompA = new Component<{ v: number }>('BenchCompA');
    const CompB = new Component<{ v: number }>('BenchCompB');
    const CompC = new Component<{ v: number }>('BenchCompC');
    const Res1 = new Resource<{ tick: number }>('BenchRes1');

    const ecsWorld = new World('bench-ecs');
    ecsWorld.resources.set(Res1, { tick: 0 });
    const sharedQ = new Query([CompA, Optional(CompB)] as const, 'BenchSharedQ');

    for (let s = 0; s < 40; s++) {
        ecsWorld.addSystem(new System({
            name: `BenchSys_${s}`,
            args: [CompA, Optional(CompB), Res1] as const,
            step(a, b, r) {
                a.v += (b?.v ?? 1) * 0.001;
                if (r.tick < 0) a.v += r.tick;
            },
        }));
    }
    for (let s = 0; s < 20; s++) {
        ecsWorld.addSystem(new System({
            name: `BenchSingletonSys_${s}`,
            args: [SingletonComponent, sharedQ, Res1] as const,
            step(_s, rows, r) {
                if (rows.length < 0) r.tick += rows.length;
            },
        }));
    }
    for (let e = 0; e < 80; e++) {
        const ent = new Entity(`e-${e}`).addComponent(CompA, { v: e });
        if (e % 2 === 0) ent.addComponent(CompB, { v: e + 1 });
        if (e % 3 === 0) ent.addComponent(CompC, { v: e + 2 });
        ecsWorld.entities.set(`e-${e}`, ent);
    }
    for (let i = 0; i < 60; i++) ecsWorld.step();
    const ecsSamples: number[] = new Array(600);
    for (let i = 0; i < 600; i++) {
        const t0 = performance.now();
        ecsWorld.step();
        ecsSamples[i] = performance.now() - t0;
    }

    // 2c. Event fanout audit on SmallMapControlSystem & MissionShipBoardedSystem & InitiateJump
    const fanoutWorld = new World('bench-fanout');
    let smallMapToggles = 0;
    fanoutWorld.resources.set(SmallMapResource, {
        toggle() { smallMapToggles++; },
    } as unknown as SmallMap);
    fanoutWorld.addSystem(SmallMapControlSystem);
    for (let i = 0; i < 60; i++) {
        fanoutWorld.entities.set(`ent-${i}`, new Entity(`ent-${i}`));
    }
    fanoutWorld.emit(EcsControlEvent, [{ action: 'smallMap', state: 'start' } as never]);
    fanoutWorld.step();

    // Check MissionShipBoardedSystem fanout
    const boardWorld = new World('bench-board-fanout');
    boardWorld.resources.set(PlatformResource, 'node');
    boardWorld.resources.set(MissionRuntimeResource, {} as never);
    let boardedStepCalls = 0;
    const origBoardedStep = MissionShipBoardedSystem.step;
    (MissionShipBoardedSystem as { step: typeof origBoardedStep }).step = function (...args) {
        boardedStepCalls++;
        return origBoardedStep.apply(this, args);
    };
    boardWorld.addSystem(MissionShipBoardedSystem);
    for (let i = 0; i < 60; i++) {
        boardWorld.entities.set(`ent-${i}`, new Entity(`ent-${i}`));
    }
    boardWorld.emit(BoardingOutcomeEvent, {
        boarder: 'ent-0',
        target: 'ent-1',
        outcome: 'looted',
    } as never);
    boardWorld.step();
    (MissionShipBoardedSystem as { step: typeof origBoardedStep }).step = origBoardedStep;

    // Check InitiateJumpSystem fanout
    const jumpWorld = new World('bench-jump-fanout');
    jumpWorld.resources.set(GameDataResource, new MockGameData());
    jumpWorld.resources.set(PlatformResource, 'node');
    jumpWorld.resources.set(SystemIdResource, CONQUEST_SOL_SYSTEM);
    jumpWorld.resources.set(EntityBudgetResource, createEntityBudget('modern'));
    await jumpWorld.addPlugin(SystemPlugin);
    for (let i = 0; i < 60; i++) {
        jumpWorld.entities.set(`nonship-${i}`, new Entity(`nonship-${i}`));
    }
    jumpWorld.emit(InitiateJumpEvent, { to: 'nova:129' });
    jumpWorld.step();
    let entitiesWithJumpState = 0;
    for (const ent of jumpWorld.entities.values()) {
        if (ent.components.has(JumpStateComponent)) entitiesWithJumpState++;
    }

    return {
        worldBuildAvgMs: summarize(buildTimes).avg,
        ecsStepStats: summarize(ecsSamples),
        fanout: {
            smallMapTogglesPer1Event: smallMapToggles,
            missionBoardedCallsPer1Event: boardedStepCalls,
            unscopedJumpAttachedCount: entitiesWithJumpState,
        },
    };
}

// ---------------------------------------------------------------------------
// 3. Client Input Prediction / Reconciliation & Remote Movement Interpolation
// ---------------------------------------------------------------------------
function benchClientPredictionAndRemoteInterp() {
    const physics: MovementPhysics = {
        maxVelocity: 450,
        turnRate: 2.8,
        acceleration: 200,
        movementType: MovementType.INERTIAL,
    };
    const emptyEntities = new World('pred').entities;
    let seq = 0;
    const prediction = new ClientPrediction(() => ++seq);
    const state: MovementState = {
        position: new Position(0, 0),
        velocity: new Vector(120, -40),
        rotation: new Angle(0.5),
        accelerating: 1,
        turning: 1,
        turnBack: false,
    };

    // Build initial pending queue (~12 frames = 200ms RTT)
    for (let i = 0; i < 15; i++) {
        prediction.predict(state, physics, FIXED_TIME_STEP_MS, emptyEntities);
    }

    const predSamples: number[] = new Array(600);
    for (let i = 0; i < 600; i++) {
        state.turning = (i % 60) < 30 ? 1 : -1;
        state.accelerating = (i % 40) < 30 ? 1 : 0;
        const dtMs = 15.5 + (i % 5) * 0.6;
        const t0 = performance.now();
        prediction.predict(state, physics, dtMs, emptyEntities);
        if (i % 3 === 0 && prediction.pending.length > 12) {
            const ackSeq = prediction.pending[prediction.pending.length - 12].seq;
            prediction.reconcile(
                {
                    seq: ackSeq,
                    state: {
                        position: new Position(state.position.x - 1.5, state.position.y + 0.8),
                        velocity: new Vector(state.velocity.x, state.velocity.y),
                        rotation: new Angle(state.rotation.angle + 0.01),
                        accelerating: state.accelerating,
                        turning: state.turning,
                        turnBack: false,
                    },
                },
                state,
                physics,
                emptyEntities,
            );
        }
        predSamples[i] = performance.now() - t0;
    }

    // Remote movement interpolation across 40 remote ships
    const interpWorld = new World('remote-interp');
    interpWorld.addPlugin(TimePlugin);
    const interpTime = interpWorld.resources.get(TimeResource)!;
    interpTime.fixedDelta_ms = FIXED_TIME_STEP_MS;
    interpWorld.addSystem(RemoteMovementPresentationSystem);

    const rng = makeRng(99);
    const remoteShips: Entity[] = [];
    for (let i = 0; i < 40; i++) {
        const s: MovementState = {
            position: new Position((rng() - 0.5) * 2000, (rng() - 0.5) * 2000),
            velocity: new Vector((rng() - 0.5) * 300, (rng() - 0.5) * 300),
            rotation: new Angle(rng() * Math.PI * 2),
            accelerating: i % 2,
            turning: (i % 3) - 1,
            turnBack: false,
        };
        const pres = { snapshots: [] };
        queueRemoteMovementSnapshot(pres, s, 0, 1);
        queueRemoteMovementSnapshot(pres, s, 50, 2);
        const e = new Entity(`rem-${i}`)
            .addComponent(MovementStateComponent, s)
            .addComponent(MovementPhysicsComponent, { ...physics })
            .addComponent(RemoteMovementPresentationComponent, pres);
        interpWorld.entities.set(`rem-${i}`, e);
        remoteShips.push(e);
    }

    for (let f = 0; f < 30; f++) {
        interpWorld.step();
    }

    const interpSamples: number[] = new Array(600);
    let snapSeq = 3;
    for (let f = 0; f < 600; f++) {
        const t0 = performance.now();
        if (f % 3 === 0) {
            const srvTime = interpTime.time + 50;
            for (const e of remoteShips) {
                const pres = e.components.get(RemoteMovementPresentationComponent)!;
                const ms = e.components.get(MovementStateComponent)!;
                queueRemoteMovementSnapshot(pres, ms, srvTime, snapSeq);
            }
            snapSeq++;
        }
        interpWorld.step();
        interpSamples[f] = performance.now() - t0;
    }

    return {
        predictionStats: summarize(predSamples),
        remoteInterpStats: summarize(interpSamples),
    };
}

// ---------------------------------------------------------------------------
// 4. Multiplayer Delta Encoding, Interest & Binary Packet Wire Bytes
// ---------------------------------------------------------------------------
class CapturingCommunicator implements Communicator {
    uuid = 'server';
    peers = new Peers(new BehaviorSubject(new Set<string>(['client-0', 'client-1', 'client-2', 'client-3'])));
    servers = new BehaviorSubject(new Set<string>(['server']));
    connected = new BehaviorSubject<boolean>(true);
    messages = new Subject<{ message: unknown; source: string }>();
    sentPackets: Array<{ message: unknown; destination?: string }> = [];

    sendMessage(message: unknown, destination?: string): void {
        this.sentPackets.push({ message, destination });
    }
}

async function benchMultiplayerDeltaAndWireBytes() {
    const rng = makeRng(777);
    const comm = new CapturingCommunicator();
    const world = new World('bench-mp');
    world.addPlugin(TimePlugin);
    const time = world.resources.get(TimeResource)!;
    time.fixedDelta_ms = FIXED_TIME_STEP_MS;
    world.addPlugin(DeltaPlugin);
    world.addPlugin(MovementPlugin);
    world.addPlugin(HealthPlugin);
    world.addPlugin(multiplayer(comm, () => {}));

    const physics: MovementPhysics = {
        maxVelocity: 450,
        turnRate: 2.5,
        acceleration: 180,
        movementType: MovementType.INERTIAL,
    };

    // 4 client-owned ships at origin + 36 server-owned ships (20 near, 16 far outside interest radius)
    for (let i = 0; i < 4; i++) {
        const e = new Entity(`client-ship-${i}`)
            .addComponent(MultiplayerData, { owner: `client-${i}` })
            .addComponent(MovementPhysicsComponent, { ...physics })
            .addComponent(ShieldComponent, new Stat({ current: 300, max: 300, recharge: 10 }))
            .addComponent(ArmorComponent, new Stat({ current: 200, max: 200, recharge: 2 }))
            .addComponent(MovementStateComponent, {
                position: new Position(i * 100, 0),
                velocity: new Vector(80, 20),
                rotation: new Angle(0.2 * i),
                accelerating: 1,
                turning: 0,
                turnBack: false,
            });
        world.entities.set(`client-ship-${i}`, e);
    }
    const serverShips: Entity[] = [];
    for (let i = 0; i < 36; i++) {
        const near = i < 20;
        const r = near ? 600 + i * 200 : 7500 + (i - 20) * 120;
        const a = i * 2.39996;
        const e = new Entity(`srv-ship-${i}`)
            .addComponent(MultiplayerData, { owner: 'server' })
            .addComponent(MovementPhysicsComponent, { ...physics })
            .addComponent(ShieldComponent, new Stat({ current: 300, max: 300, recharge: 10 }))
            .addComponent(ArmorComponent, new Stat({ current: 200, max: 200, recharge: 2 }))
            .addComponent(MovementStateComponent, {
                position: new Position(Math.cos(a) * r, Math.sin(a) * r),
                velocity: new Vector((rng() - 0.5) * 200, (rng() - 0.5) * 200),
                rotation: new Angle(a),
                accelerating: i % 2,
                turning: (i % 3) - 1,
                turnBack: false,
            });
        world.entities.set(`srv-ship-${i}`, e);
        serverShips.push(e);
    }

    // Warmup 30 ticks so initial full state sync completes
    for (let i = 0; i < 30; i++) {
        world.step();
    }
    comm.sentPackets.length = 0;

    const TICKS = 300;
    const stepSamples: number[] = new Array(TICKS);
    const encodeSamples: number[] = [];
    const decodeSamples: number[] = [];
    const txSessions = new Map<string, BinaryPacketSession>();
    const rxSessions = new Map<string, BinaryPacketSession>();
    let totalWireBytes = 0;
    let totalJsonBytes = 0;
    let totalPackets = 0;
    let binaryPackets = 0;

    for (let tick = 0; tick < TICKS; tick++) {
        // Simulate realistic control changes + combat shield hits on a subset of ships
        for (let i = 0; i < serverShips.length; i++) {
            if ((tick + i) % 15 === 0) {
                const ms = serverShips[i].components.get(MovementStateComponent)!;
                ms.turning = ((tick + i) % 3) - 1;
                ms.accelerating = ((tick + i) % 4) === 0 ? 0 : 1;
            }
            if ((tick + i) % 30 === 0 && i < 12) {
                const sh = serverShips[i].components.get(ShieldComponent)!;
                sh.current = Math.max(20, sh.current - 15);
            }
        }
        comm.sentPackets.length = 0;
        const t0 = performance.now();
        world.step();
        stepSamples[tick] = performance.now() - t0;

        for (const pkt of comm.sentPackets) {
            totalPackets++;
            const sockMsg: SocketMessage = SocketMessage.encode({
                message: CommunicatorMessage.encode({
                    type: MessageType.message,
                    source: 'server',
                    ...(pkt.destination ? { destination: pkt.destination } : {}),
                    message: {
                        room: CONQUEST_SOL_SYSTEM,
                        message: pkt.message,
                    },
                }),
            });
            const jsonStr = JSON.stringify(sockMsg);
            const jsonLen = Buffer.byteLength(jsonStr);
            totalJsonBytes += jsonLen;

            const sessionKey = pkt.destination ?? '__broadcast__';
            let txSession = txSessions.get(sessionKey);
            let rxSession = rxSessions.get(sessionKey);
            if (!txSession || !rxSession) {
                txSession = new BinaryPacketSession();
                rxSession = new BinaryPacketSession();
                txSessions.set(sessionKey, txSession);
                rxSessions.set(sessionKey, rxSession);
            }

            const te0 = performance.now();
            const bin = tryEncodeFastBinaryPacket(sockMsg, txSession);
            encodeSamples.push(performance.now() - te0);
            if (bin) {
                binaryPackets++;
                totalWireBytes += bin.byteLength;
                const td0 = performance.now();
                decodeFastBinaryPacket(bin, rxSession);
                decodeSamples.push(performance.now() - td0);
            } else {
                totalWireBytes += jsonLen;
            }
        }
    }

    return {
        mpStepStats: summarize(stepSamples),
        binEncodeStats: encodeSamples.length ? summarize(encodeSamples) : { avg: 0, p50: 0, p95: 0, p99: 0, max: 0 },
        binDecodeStats: decodeSamples.length ? summarize(decodeSamples) : { avg: 0, p50: 0, p95: 0, p99: 0, max: 0 },
        totalPackets,
        binaryHitRatePct: totalPackets > 0 ? (binaryPackets / totalPackets) * 100 : 0,
        wireBytesPerTick: totalWireBytes / TICKS,
        jsonBytesPerTick: totalJsonBytes / TICKS,
        wireBytesPerClientPerSec: (totalWireBytes / TICKS) * 60 / 4,
    };
}

async function main() {
    const fmt = (n: number, digits = 3) => n.toFixed(digits);
    console.log('=== NovaJS Performance Hillclimb Benchmark ===');

    const serverRes = await benchCrowdedServerSimulation();
    console.log(`\n1. Crowded Server 60 Hz Sim (${serverRes.entityCount} entities, 600 ticks):`);
    console.log(`   step latency : avg=${fmt(serverRes.stats.avg)} ms  p50=${fmt(serverRes.stats.p50)} ms  p95=${fmt(serverRes.stats.p95)} ms  p99=${fmt(serverRes.stats.p99)} ms  max=${fmt(serverRes.stats.max)} ms`);
    console.log(`   heap pressure: alloc=${fmt(serverRes.heapAllocMB, 2)} MB/600t (${fmt(serverRes.heapAllocKBPerTick, 2)} KB/tick)  netDelta=${fmt(serverRes.heapNetDeltaMB, 2)} MB`);

    if (SHOW_PROFILE && serverRes.systemTimings.size > 0) {
        console.log('\n   Top 15 Systems (60-tick profile):');
        const ranked = [...serverRes.systemTimings.entries()]
            .sort((a, b) => b[1].totalMs - a[1].totalMs)
            .slice(0, 15);
        for (const [name, s] of ranked) {
            console.log(`     ${name.padEnd(38)} avg=${fmt(s.totalMs / 60, 4)} ms/tick  calls/tick=${(s.calls / 60).toFixed(1)}`);
        }
    }

    const ecsRes = await benchEcsCoreAndFanout();
    console.log('\n2. ECS Core, Build & Event Fanout:');
    console.log(`   world build  : avg=${fmt(ecsRes.worldBuildAvgMs)} ms (SystemPlugin topological sort)`);
    console.log(`   pure ECS step: avg=${fmt(ecsRes.ecsStepStats.avg)} ms  p95=${fmt(ecsRes.ecsStepStats.p95)} ms  p99=${fmt(ecsRes.ecsStepStats.p99)} ms`);
    console.log(`   fanout bugs  : smallMapToggles=${ecsRes.fanout.smallMapTogglesPer1Event}  missionBoardedCalls=${ecsRes.fanout.missionBoardedCallsPer1Event}  unscopedJumpAttached=${ecsRes.fanout.unscopedJumpAttachedCount}`);

    const clientRes = benchClientPredictionAndRemoteInterp();
    console.log('\n3. Client Prediction / Reconciliation & Remote Interpolation:');
    console.log(`   predict+recon: avg=${fmt(clientRes.predictionStats.avg)} ms  p95=${fmt(clientRes.predictionStats.p95)} ms  p99=${fmt(clientRes.predictionStats.p99)} ms`);
    console.log(`   remote interp: avg=${fmt(clientRes.remoteInterpStats.avg)} ms  p95=${fmt(clientRes.remoteInterpStats.p95)} ms  p99=${fmt(clientRes.remoteInterpStats.p99)} ms (40 ships)`);

    const mpRes = await benchMultiplayerDeltaAndWireBytes();
    console.log('\n4. Multiplayer Delta & Binary Wire Serialization (40 ships, 4 clients):');
    console.log(`   mp world step: avg=${fmt(mpRes.mpStepStats.avg)} ms  p95=${fmt(mpRes.mpStepStats.p95)} ms  p99=${fmt(mpRes.mpStepStats.p99)} ms`);
    console.log(`   binary codec : encode=${fmt(mpRes.binEncodeStats.avg)} ms  decode=${fmt(mpRes.binDecodeStats.avg)} ms  hitRate=${fmt(mpRes.binaryHitRatePct, 1)}% (${mpRes.totalPackets} pkts)`);
    console.log(`   wire bytes   : ${fmt(mpRes.wireBytesPerTick, 1)} B/tick (JSON equiv: ${fmt(mpRes.jsonBytesPerTick, 1)} B/tick)  perClient=${fmt(mpRes.wireBytesPerClientPerSec / 1024, 2)} KB/s`);
    process.exit(0);
}

main().catch(err => {
    console.error(err);
    process.exit(1);
});
