/**
 * Reproducible multi-client multiplayer soak & stress benchmark for NovaJS.
 *
 * Boots a real local Bun.serve HTTP + WebSocket server with MultiRoom,
 * ServerPlugin (FFA Mega mode), PlayerStore (temp bun:sqlite WAL), and
 * ArenaStateStore, connects N concurrent simulated clients over real local
 * WebSockets, drives movement/turning/weapon-firing + periodic combat/cargo
 * saves + /api/galaxy/pilots directory queries, and verifies SQLite persistence
 * after clean flush + close + reopen.
 *
 * Usage:
 *   bun scripts/bench_multiplayer.ts [--clients=12] [--ticks=300] [--extra-rooms=6] [--history-pilots=250] [--json]
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { GameDataInterface } from 'novadatainterface/GameDataInterface';
import { Gettable } from 'novadatainterface/Gettable';
import { ALL_NOVA_DATA_TYPES, NovaDataInterface, NovaDataType } from 'novadatainterface/NovaDataInterface';
import { NovaIDs } from 'novadatainterface/NovaIDs';
import { getDefaultAsteroidData } from 'novadatainterface/AsteroidData';
import { getDefaultCharData } from 'novadatainterface/CharData';
import { getDefaultCicnData } from 'novadatainterface/CicnData';
import { getDefaultCronData } from 'novadatainterface/CronData';
import { getDefaultDudeData } from 'novadatainterface/DudeData';
import { getDefaultExplosionData } from 'novadatainterface/ExplosionData';
import { getDefaultGovtData } from 'novadatainterface/GovtData';
import { getDefaultJunkData } from 'novadatainterface/JunkData';
import { getDefaultMissionData } from 'novadatainterface/MissionData';
import { getDefaultNebulaData } from 'novadatainterface/NebulaData';
import { getDefaultOopsData } from 'novadatainterface/OopsData';
import { getDefaultOutfitData } from 'novadatainterface/OutfitData';
import { getDefaultPersData } from 'novadatainterface/PersData';
import { getDefaultPictData } from 'novadatainterface/PictData';
import { getDefaultPlanetData } from 'novadatainterface/PlanetData';
import { getDefaultRankData } from 'novadatainterface/RankData';
import { getDefaultShipData } from 'novadatainterface/ShipData';
import { getDefaultSoundFile } from 'novadatainterface/SoundFile';
import { getDefaultSpriteSheetData, getDefaultSpriteSheetFrames } from 'novadatainterface/SpriteSheetData';
import { getDefaultStatusBarData } from 'novadatainterface/StatusBarData';
import { getDefaultStringListData } from 'novadatainterface/StringListData';
import { getDefaultSystemData } from 'novadatainterface/SystemData';
import { getDefaultTargetCornersData } from 'novadatainterface/TargetCornersData';
import { getDefaultProjectileWeaponData } from 'novadatainterface/WeaponData';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Entity } from 'nova_ecs/entity';
import {
    MovementPhysics,
    MovementPhysicsComponent,
    MovementStateComponent,
    MovementType,
} from 'nova_ecs/plugins/movement_plugin';
import {
    multiplayer,
    MultiplayerData,
} from 'nova_ecs/plugins/multiplayer_plugin';
import { EncodedEntity } from 'nova_ecs/plugins/serializer_plugin';
import { FIXED_TIME_STEP_MS, TimeResource } from 'nova_ecs/plugins/time_plugin';
import { World } from 'nova_ecs/world';
import { CommunicatorClient } from '../nova/src/communication/CommunicatorClient';
import { CommunicatorServer } from '../nova/src/communication/CommunicatorServer';
import { MultiRoom } from '../nova/src/communication/multi_room_communicator';
import { SocketChannelClient } from '../nova/src/communication/SocketChannelClient';
import {
    extractPlayerTokenFromUrl,
    NovaWebSocketData,
    ServerWebSocketLike,
    SocketChannelServer,
} from '../nova/src/communication/SocketChannelServer';
import { ClientSystemPlugin } from '../nova/src/nova_plugin/client_system_plugin';
import {
    ALL_CONQUEST_UPGRADE_HULLS,
    CONQUEST_AURORA_PLANET,
    CONQUEST_AURORA_SYSTEM,
    CONQUEST_BOT_OUTFIT_IDS,
    CONQUEST_FRONTIER_SYSTEM,
    CONQUEST_SOL_PLANET,
    CONQUEST_SOL_SYSTEM,
} from '../nova/src/nova_plugin/conquest_config';
import { ArenaStateStoreResource } from '../nova/src/nova_plugin/conquest_match';
import { CompatibilityProfileResource } from '../nova/src/nova_plugin/entity_budget';
import { GameDataResource } from '../nova/src/nova_plugin/game_data_resource';
import { ArmorComponent, ShieldComponent } from '../nova/src/nova_plugin/health_plugin';
import { MultiRoomResource, NovaPlugin, SystemComponent } from '../nova/src/nova_plugin/nova_plugin';
import {
    createInitialPlayerState,
    PlayerStateComponent,
    PlayerStoreResource,
} from '../nova/src/nova_plugin/player_state';
import { ALL_REALM_MODES, RealmModeResource, realmRoomId } from '../nova/src/nova_plugin/realm';
import {
    ArenaAutoWarmRealmsResource,
    ServerPlugin,
} from '../nova/src/nova_plugin/server_plugin';
import { createBaseSystemWorld } from '../nova/src/nova_plugin/shared_system_plugins';
import { ShipComponent, ShipDataComponent } from '../nova/src/nova_plugin/ship_plugin';
import { Stat } from '../nova/src/nova_plugin/stat';
import { TargetComponent } from '../nova/src/nova_plugin/target_component';
import { WeaponsState, WeaponsStateComponent } from '../nova/src/nova_plugin/weapons_state';
import { ArenaStateStore } from '../nova/src/server/arena_state_store';
import { BunServer } from '../nova/src/server/bun_runtime';
import { HttpApp } from '../nova/src/server/http_app';
import { PlayerStore } from '../nova/src/server/player_store';
import { setupRoutes } from '../nova/src/server/setupRoutes';

interface LatencyStats {
    count: number;
    avgMs: number;
    p50Ms: number;
    p95Ms: number;
    p99Ms: number;
    maxMs: number;
}

interface BenchmarkReport {
    config: {
        clients: number;
        ticks: number;
        extraRooms: number;
        historyPilots: number;
        simSeconds: number;
    };
    serverTick: LatencyStats;
    outboundBandwidth: {
        totalBytes: number;
        totalFrames: number;
        bytesPerDeltaAvg: number;
        bytesPerDeltaMax: number;
        totalKBpsSim: number;
        perClientKBpsSim: number;
    };
    inbound: {
        totalFrames: number;
        totalBytes: number;
        framesPerSimSec: number;
        droppedBackpressure: number;
        evictedBackpressure: number;
        droppedRateLimit: number;
        droppedMalformed: number;
    };
    clientReceived: {
        totalFrames: number;
        totalBytes: number;
    };
    pilotDirectoryApi: {
        queries: number;
        entriesReturnedAvg: number;
        latency: LatencyStats;
    };
    sqlitePersistence: {
        saveCalls: number;
        flushLatency: LatencyStats;
        expectedRows: number;
        verifiedRowsAfterReopen: number;
        verifiedUpdatedPilots: number;
    };
    memoryMb: {
        rssBefore: number;
        rssAfter: number;
        rssDelta: number;
        heapUsedBefore: number;
        heapUsedAfter: number;
        heapUsedDelta: number;
    };
    wallElapsedMs: number;
}

function parseIntFlag(name: string, fallback: number): number {
    const prefix = `--${name}=`;
    for (const arg of process.argv.slice(2)) {
        if (arg.startsWith(prefix)) {
            const parsed = Number(arg.slice(prefix.length));
            if (Number.isInteger(parsed) && parsed > 0) {
                return parsed;
            }
        }
    }
    return fallback;
}

function summarizeMs(samples: number[]): LatencyStats {
    if (samples.length === 0) {
        return { count: 0, avgMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 };
    }
    const sorted = [...samples].sort((a, b) => a - b);
    let sum = 0;
    for (let i = 0; i < sorted.length; i++) {
        sum += sorted[i]!;
    }
    const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] ?? 0;
    return {
        count: sorted.length,
        avgMs: Number((sum / sorted.length).toFixed(3)),
        p50Ms: Number(at(0.5).toFixed(3)),
        p95Ms: Number(at(0.95).toFixed(3)),
        p99Ms: Number(at(0.99).toFixed(3)),
        maxMs: Number((sorted[sorted.length - 1] ?? 0).toFixed(3)),
    };
}

function payloadByteLength(data: string | ArrayBufferView | ArrayBuffer): number {
    if (typeof data === 'string') {
        return Buffer.byteLength(data, 'utf8');
    }
    return data.byteLength;
}

function maybeGc(): void {
    const g = globalThis as unknown as { gc?: () => void; Bun?: { gc?: (sync: boolean) => void } };
    if (g.Bun?.gc) {
        g.Bun.gc(true);
    } else if (g.gc) {
        g.gc();
    }
}

function makeRng(seed: number): () => number {
    let s = seed >>> 0;
    return () => {
        s = (Math.imul(1664525, s) + 1013904223) >>> 0;
        return s / 0x100000000;
    };
}

function sleepMs(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitUntil(
    predicate: () => boolean,
    timeoutMs: number,
    label: string,
): Promise<void> {
    const deadline = performance.now() + timeoutMs;
    while (!predicate()) {
        if (performance.now() >= deadline) {
            throw new Error(`Timed out waiting for ${label}`);
        }
        await sleepMs(5);
    }
}

class BenchGettable<T> extends Gettable<T> {
    readonly map = new Map<string, T>();
    constructor(private readonly defaultValue: T) {
        super(async () => defaultValue);
    }
    getIds(): string[] {
        return [...this.map.keys()];
    }
    override async get(id: string): Promise<T> {
        return this.map.get(id) ?? this.defaultValue;
    }
    override getCached(id: string): T | undefined {
        return this.map.get(id) ?? this.defaultValue;
    }
}

type BenchNovaData = {
    [P in keyof NovaDataInterface]-?: BenchGettable<
        NovaDataInterface[P] extends Gettable<infer T> ? T : never
    >;
};

class BenchGameData implements GameDataInterface {
    readonly data: BenchNovaData;

    constructor() {
        const emptyBuf = new ArrayBuffer(0);
        const defaults: Record<NovaDataType, unknown> = {
            [NovaDataType.Ship]: getDefaultShipData(),
            [NovaDataType.Outfit]: getDefaultOutfitData(),
            [NovaDataType.Weapon]: getDefaultProjectileWeaponData(),
            [NovaDataType.Pict]: getDefaultPictData(),
            [NovaDataType.PictImage]: emptyBuf,
            [NovaDataType.Cicn]: getDefaultCicnData(),
            [NovaDataType.CicnImage]: emptyBuf,
            [NovaDataType.Dude]: getDefaultDudeData(),
            [NovaDataType.Planet]: getDefaultPlanetData(),
            [NovaDataType.System]: getDefaultSystemData(),
            [NovaDataType.Mission]: getDefaultMissionData(),
            [NovaDataType.TargetCorners]: getDefaultTargetCornersData(),
            [NovaDataType.SpriteSheet]: getDefaultSpriteSheetData(),
            [NovaDataType.SpriteSheetImage]: emptyBuf,
            [NovaDataType.SpriteSheetFrames]: getDefaultSpriteSheetFrames(),
            [NovaDataType.StatusBar]: getDefaultStatusBarData(),
            [NovaDataType.Explosion]: getDefaultExplosionData(),
            [NovaDataType.Govt]: getDefaultGovtData(),
            [NovaDataType.SoundFile]: getDefaultSoundFile(),
            [NovaDataType.Asteroid]: getDefaultAsteroidData(),
            [NovaDataType.Nebula]: getDefaultNebulaData(),
            [NovaDataType.StringList]: getDefaultStringListData(),
            [NovaDataType.Junk]: getDefaultJunkData(),
            [NovaDataType.Pers]: getDefaultPersData(),
            [NovaDataType.Cron]: getDefaultCronData(),
            [NovaDataType.Rank]: getDefaultRankData(),
            [NovaDataType.Oops]: getDefaultOopsData(),
            [NovaDataType.Char]: getDefaultCharData(),
        };
        const raw = {} as Record<NovaDataType, BenchGettable<unknown>>;
        for (const type of ALL_NOVA_DATA_TYPES) {
            raw[type] = new BenchGettable(defaults[type]);
        }
        this.data = raw as BenchNovaData;
    }

    get ids(): Promise<NovaIDs> {
        const ids = {} as NovaIDs;
        for (const [key, val] of Object.entries(this.data)) {
            ids[key as keyof NovaDataInterface] = (val as BenchGettable<unknown>).getIds();
        }
        return Promise.resolve(ids);
    }
}

function buildBenchGameData(extraSystems: readonly string[]): BenchGameData {
    const gameData = new BenchGameData();

    const defaultWeapon = {
        ...getDefaultProjectileWeaponData(),
        id: 'nova:128',
        name: 'Light Blaster',
        fireRate: 4,
        shotSpeed: 900,
        duration: 1_100,
        shieldDamage: 14,
        armorDamage: 10,
        energy: 4,
    };
    gameData.data.Weapon.map.set('nova:128', defaultWeapon);

    for (const outfitId of CONQUEST_BOT_OUTFIT_IDS) {
        gameData.data.Outfit.map.set(outfitId, {
            ...getDefaultOutfitData(),
            id: outfitId,
            name: outfitId,
            price: 5_000,
        });
    }

    const hullIds = new Set<string>(['nova:128', ...ALL_CONQUEST_UPGRADE_HULLS]);
    for (const hullId of hullIds) {
        const base = getDefaultShipData();
        gameData.data.Ship.map.set(hullId, {
            ...base,
            id: hullId,
            name: `Ship ${hullId}`,
            fuelCapacity: 400,
            cargoCapacity: 40,
            physics: {
                ...base.physics,
                speed: 420,
                acceleration: 200,
                turnRate: 2.8,
                shield: 320,
                armor: 220,
                shieldRecharge: 10,
                armorRecharge: 2,
                energy: 250,
                energyRecharge: 18,
            },
            outfits: { 'nova:128': 2 },
        });
    }

    gameData.data.Planet.map.set(CONQUEST_SOL_PLANET, {
        ...getDefaultPlanetData(),
        id: CONQUEST_SOL_PLANET,
        name: 'Earth',
        position: [-450, -250],
        canLand: true,
    });
    gameData.data.Planet.map.set(CONQUEST_AURORA_PLANET, {
        ...getDefaultPlanetData(),
        id: CONQUEST_AURORA_PLANET,
        name: 'Aurora',
        position: [650, 350],
        canLand: true,
    });

    const solSystem = {
        ...getDefaultSystemData(),
        id: CONQUEST_SOL_SYSTEM,
        name: 'Sol',
        planets: [CONQUEST_SOL_PLANET],
        links: [CONQUEST_FRONTIER_SYSTEM],
    };
    const frontierSystem = {
        ...getDefaultSystemData(),
        id: CONQUEST_FRONTIER_SYSTEM,
        name: 'Alpha Centauri',
        planets: [],
        links: [CONQUEST_SOL_SYSTEM, CONQUEST_AURORA_SYSTEM],
    };
    const auroraSystem = {
        ...getDefaultSystemData(),
        id: CONQUEST_AURORA_SYSTEM,
        name: 'Aurora',
        planets: [CONQUEST_AURORA_PLANET],
        links: [CONQUEST_FRONTIER_SYSTEM],
    };
    gameData.data.System.map.set(CONQUEST_SOL_SYSTEM, solSystem);
    gameData.data.System.map.set(CONQUEST_FRONTIER_SYSTEM, frontierSystem);
    gameData.data.System.map.set(CONQUEST_AURORA_SYSTEM, auroraSystem);

    for (const sysId of extraSystems) {
        if (!gameData.data.System.map.has(sysId)) {
            gameData.data.System.map.set(sysId, {
                ...getDefaultSystemData(),
                id: sysId,
                name: `Sector ${sysId}`,
                planets: [],
                links: [CONQUEST_SOL_SYSTEM],
            });
        }
    }

    return gameData;
}

interface SimulatedClient {
    readonly index: number;
    readonly token: string;
    readonly channel: SocketChannelClient;
    readonly comm: CommunicatorClient;
    readonly multiRoom: MultiRoom;
    readonly world: World;
    readonly shipUuid: string;
    readonly shipEntity: Entity;
    readonly baseAngle: number;
    receivedFrames: number;
    receivedBytes: number;
}

async function createSimulatedClient(
    index: number,
    wsPort: number,
    roomId: string,
    gameData: BenchGameData,
    rng: () => number,
): Promise<SimulatedClient> {
    const token = `bench-pilot-${index}`;
    const wsUrl = `ws://127.0.0.1:${wsPort}/?playerToken=${encodeURIComponent(token)}`;
    const clientWs = new WebSocket(wsUrl);
    clientWs.binaryType = 'arraybuffer';

    let receivedFrames = 0;
    let receivedBytes = 0;
    clientWs.addEventListener('message', (ev: MessageEvent) => {
        receivedFrames++;
        const data = ev.data;
        if (typeof data === 'string') {
            receivedBytes += Buffer.byteLength(data, 'utf8');
        } else if (data instanceof ArrayBuffer) {
            receivedBytes += data.byteLength;
        } else if (ArrayBuffer.isView(data)) {
            receivedBytes += data.byteLength;
        }
    });

    const openPromise = new Promise<void>((resolve, reject) => {
        clientWs.addEventListener('open', () => resolve(), { once: true });
        clientWs.addEventListener('error', () => reject(new Error(`Client ${index} WS open failed`)), { once: true });
    });

    // Attach SocketChannelClient + CommunicatorClient BEFORE awaiting open so
    // the server's immediate uuid handshake frame is never missed on loopback.
    const channel = new SocketChannelClient({
        webSocket: clientWs,
        playerToken: token,
        timeout: 30_000,
        warn: () => {},
    });
    const comm = new CommunicatorClient(channel);
    const multiRoom = new MultiRoom(comm);

    await openPromise;
    await waitUntil(() => Boolean(comm.uuid), 5_000, `client-${index} uuid handshake`);

    multiRoom.join('main room');
    const roomComm = multiRoom.join(roomId);
    await waitUntil(
        () => roomComm.peers.current.value.has('server'),
        5_000,
        `client-${index} room join`,
    );

    const world = createBaseSystemWorld(CONQUEST_SOL_SYSTEM, gameData, 'modern');
    world.resources.set(RealmModeResource, 'ffa_mega');
    await world.addPlugin(ClientSystemPlugin);
    await world.addPlugin(multiplayer(roomComm, () => {}, { inputPrediction: true }));

    const time = world.resources.get(TimeResource);
    if (time) {
        time.fixedDelta_ms = FIXED_TIME_STEP_MS;
    }

    const shipData = await gameData.data.Ship.get('nova:128');
    const angle = (index / 12) * Math.PI * 2 + rng() * 0.25;
    const radius = 500 + (index % 5) * 180;
    const physics: MovementPhysics = {
        maxVelocity: shipData.physics.speed,
        turnRate: shipData.physics.turnRate,
        acceleration: shipData.physics.acceleration,
        movementType: MovementType.INERTIAL,
    };

    const pState = createInitialPlayerState();
    pState.pilotName = `BenchPilot-${index}`;
    pState.shipName = `Interceptor-${index}`;
    pState.gameMode = 'ffa_mega';
    pState.currentSystem = CONQUEST_SOL_SYSTEM;
    pState.credits = 20_000 + index * 1_000;

    const shipUuid = `bench-ship-${index}`;
    const weapons: WeaponsState = new Map([
        ['nova:128', {
            count: 2,
            firing: false,
        }],
    ]);
    const shipEntity = new Entity(shipUuid)
        .addComponent(ShipComponent, { id: 'nova:128' })
        .addComponent(ShipDataComponent, shipData)
        .addComponent(MovementStateComponent, {
            position: new Position(Math.cos(angle) * radius, Math.sin(angle) * radius),
            velocity: new Vector(-Math.sin(angle) * 140, Math.cos(angle) * 140),
            rotation: new Angle(angle + Math.PI * 0.5),
            accelerating: 1,
            turning: 0,
            turnBack: false,
        })
        .addComponent(MovementPhysicsComponent, physics)
        .addComponent(ShieldComponent, new Stat({ current: 320, max: 320, recharge: 10 }))
        .addComponent(ArmorComponent, new Stat({ current: 220, max: 220, recharge: 2 }))
        .addComponent(TargetComponent, { target: undefined })
        .addComponent(WeaponsStateComponent, weapons)
        .addComponent(PlayerStateComponent, pState)
        .addComponent(MultiplayerData, { owner: comm.uuid! });

    world.entities.set(shipUuid, shipEntity);

    return {
        index,
        token,
        channel,
        comm,
        multiRoom,
        world,
        shipUuid,
        shipEntity,
        baseAngle: angle,
        get receivedFrames() { return receivedFrames; },
        get receivedBytes() { return receivedBytes; },
    };
}

async function runBenchmark(): Promise<BenchmarkReport> {
    const clientCount = parseIntFlag('clients', 12);
    const totalTicks = parseIntFlag('ticks', 300);
    const extraRoomCount = parseIntFlag('extra-rooms', 6);
    const historyPilots = parseIntFlag('history-pilots', 250);
    const rng = makeRng(20261230);

    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'novajs-mp-bench-'));
    const playerDbPath = path.join(tempDir, 'players.sqlite');
    const arenaDbPath = path.join(tempDir, 'arena_state.sqlite');
    const dummyHtml = path.join(tempDir, 'index.html');
    const dummyBundle = path.join(tempDir, 'browser_bundle.js');
    const dummyMap = path.join(tempDir, 'browser_bundle.js.map');
    const dummySettings = path.join(tempDir, 'controls.json');
    await Promise.all([
        writeFile(dummyHtml, '<!doctype html><html><body>bench</body></html>'),
        writeFile(dummyBundle, 'console.log("bench");'),
        writeFile(dummyMap, '{}'),
        writeFile(dummySettings, '{}'),
    ]);

    const extraSystems = Array.from({ length: extraRoomCount }, (_, i) => `nova:${400 + i}`);
    const gameData = buildBenchGameData(extraSystems);

    const playerStore = new PlayerStore(playerDbPath);
    const arenaStateStore = new ArenaStateStore(arenaDbPath);
    await Promise.all([playerStore.ready, arenaStateStore.ready]);

    // Seed realistic historical pilots across realms + snapshots for active pilots
    const sampleShipSnapshot: EncodedEntity = {
        name: 'bench-ship-snap',
        components: [
            ['ShipComponent', { id: 'nova:128' }],
            ['MovementState', {
                position: { x: 100, y: -50 },
                velocity: { x: 10, y: 20 },
                rotation: { angle: 0.5 },
                turning: 0,
                turnBack: false,
                accelerating: 0,
            }],
        ],
    };

    for (let i = 0; i < historyPilots; i++) {
        const mode = ALL_REALM_MODES[i % ALL_REALM_MODES.length]!;
        const state = createInitialPlayerState();
        state.pilotName = `HistoryPilot-${i}`;
        state.shipName = `Vessel-${i}`;
        state.gameMode = mode;
        state.credits = 10_000 + Math.floor(rng() * 500_000);
        state.kills = Math.floor(rng() * 50);
        await playerStore.save(`history-pilot-${i}`, state);
    }
    for (let i = 0; i < clientCount; i++) {
        const token = `bench-pilot-${i}`;
        const state = createInitialPlayerState();
        state.pilotName = `BenchPilot-${i}`;
        state.shipName = `Interceptor-${i}`;
        state.gameMode = 'ffa_mega';
        state.currentSystem = CONQUEST_SOL_SYSTEM;
        state.credits = 20_000 + i * 1_000;
        state.kills = i;
        await playerStore.save(token, state, sampleShipSnapshot);
        // Attach 5 realistic landing snapshots to exercise snapshot retention on flight saves.
        for (let s = 0; s < 5; s++) {
            await playerStore.archiveSnapshot(token, { ...state, gameDate: s + 1 }, sampleShipSnapshot, 'landing');
        }
    }
    await playerStore.flush();

    const app = new HttpApp();
    setupRoutes(
        gameData,
        app,
        dummyHtml,
        dummyBundle,
        dummyMap,
        dummySettings,
        undefined,
        playerStore,
    );

    const channel = new SocketChannelServer({
        timeout: 30_000,
        warn: () => {},
    });

    // Instrument raw WebSocket wire bytes & frames (works before and after hardening).
    let outboundTotalBytes = 0;
    let outboundTotalFrames = 0;
    let outboundMaxBytes = 0;
    let inboundTotalFrames = 0;
    let inboundTotalBytes = 0;
    let measuring = false;
    const inspectFrames = process.argv.includes('--inspect-frames');
    let inspectedCount = 0;

    const baseHandler = channel.websocketHandler;
    const instrumentedWebsocketHandler = {
        ...baseHandler,
        open(ws: ServerWebSocketLike) {
            const origSend = ws.send.bind(ws);
            ws.send = (data: string | ArrayBufferView | ArrayBuffer, compress?: boolean) => {
                if (measuring) {
                    const size = payloadByteLength(data);
                    outboundTotalBytes += size;
                    outboundTotalFrames++;
                    if (size > outboundMaxBytes) {
                        outboundMaxBytes = size;
                    }
                    if (inspectFrames && size > 2000 && inspectedCount < 5) {
                        inspectedCount++;
                        console.error(
                            `[INSPECT FRAME #${inspectedCount}] type=${typeof data} size=${size} `
                            + (typeof data === 'string' ? `preview=${data.slice(0, 700)}` : 'BINARY'),
                        );
                    }
                }
                return origSend(data, compress);
            };
            baseHandler.open(ws);
        },
        message(ws: ServerWebSocketLike, data: string | Buffer) {
            if (measuring) {
                inboundTotalFrames++;
                inboundTotalBytes += payloadByteLength(data);
            }
            baseHandler.message(ws, data);
        },
        close(ws: ServerWebSocketLike) {
            baseHandler.close(ws);
        },
    };

    let bunServer: BunServer<NovaWebSocketData> | undefined;
    const clients: SimulatedClient[] = [];

    try {
        bunServer = app.listen<NovaWebSocketData>(0, {
            hostname: '127.0.0.1',
            idleTimeout: 120,
            websocket: instrumentedWebsocketHandler,
            onUpgrade: (req, server) => {
                const playerToken = extractPlayerTokenFromUrl(req.url);
                return server.upgrade(req, { data: { playerToken } });
            },
        });

        const communicator = new CommunicatorServer(channel);
        const multiRoom = new MultiRoom(communicator);

        const rootWorld = new World('bench-server-root');
        rootWorld.resources.set(GameDataResource, gameData);
        rootWorld.resources.set(PlayerStoreResource, playerStore);
        rootWorld.resources.set(ArenaStateStoreResource, arenaStateStore);
        rootWorld.resources.set(ArenaAutoWarmRealmsResource, ['ffa_mega']);
        rootWorld.resources.set(CompatibilityProfileResource, 'modern');
        await rootWorld.addPlugin(multiplayer(multiRoom.join('main room'), () => {}));
        rootWorld.resources.set(MultiRoomResource, multiRoom);
        await rootWorld.addPlugin(NovaPlugin);
        await rootWorld.addPlugin(ServerPlugin);

        // Open additional rooms on MultiRoom to emulate active multi-system/multi-realm servers.
        for (const sysId of extraSystems) {
            multiRoom.join(realmRoomId('story', sysId));
        }

        const ffaRoomId = realmRoomId('ffa_mega', CONQUEST_SOL_SYSTEM);
        await waitUntil(
            () => Boolean(rootWorld.entities.get(ffaRoomId)?.components.get(SystemComponent)),
            5_000,
            'ffa_mega room warm startup',
        );

        // Connect N concurrent simulated clients over real loopback WebSockets.
        const created = await Promise.all(
            Array.from({ length: clientCount }, (_, idx) =>
                createSimulatedClient(idx, bunServer!.port, ffaRoomId, gameData, rng)),
        );
        clients.push(...created);

        // Warmup (20 ticks) so initial states replicate and CombatAuthority binds cleanly.
        for (let w = 0; w < 20; w++) {
            for (const c of clients) {
                c.world.step();
            }
            await sleepMs(2);
            rootWorld.step();
            await sleepMs(2);
        }

        // Snapshot baseline memory and reset counters right before soak measurement.
        maybeGc();
        const memBefore = process.memoryUsage();
        const serverTickSamples: number[] = [];
        const flushLatencySamples: number[] = [];
        const directoryLatencySamples: number[] = [];
        const directoryEntryCounts: number[] = [];
        const expectedCredits = new Map<string, number>();
        const expectedKills = new Map<string, number>();
        let saveCalls = 0;

        // Track client bytes starting after warmup.
        const clientFramesStart = clients.reduce((acc, c) => acc + c.receivedFrames, 0);
        const clientBytesStart = clients.reduce((acc, c) => acc + c.receivedBytes, 0);

        const wallStart = performance.now();
        measuring = true;

        for (let tick = 0; tick < totalTicks; tick++) {
            // 1. Drive client controls (turn, thrust, weapon firing) and step client worlds.
            for (let i = 0; i < clients.length; i++) {
                const c = clients[i]!;
                const move = c.shipEntity.components.get(MovementStateComponent);
                if (move) {
                    const phase = (tick * 0.08) + c.baseAngle;
                    move.turning = Math.sin(phase) > 0.2 ? 1 : (Math.sin(phase) < -0.2 ? -1 : 0);
                    move.accelerating = (tick + i) % 10 < 7 ? 1 : 0;
                    move.turnBack = (tick + i) % 37 === 0;
                }
                const firingNow = (tick + i * 3) % 8 < 4;
                const weapons = c.shipEntity.components.get(WeaponsStateComponent);
                const primary = weapons?.get('nova:128');
                if (primary) {
                    primary.firing = firingNow;
                }
                c.world.step();
            }

            // Allow loopback TCP/WebSocket frames from clients to arrive on server.
            await sleepMs(1);

            // 2. Step authoritative server world and time exact tick cost.
            const tickStart = performance.now();
            rootWorld.step();
            const tickMs = performance.now() - tickStart;
            serverTickSamples.push(tickMs);

            // 3. Every 10 ticks, perform concurrent combat/cargo saves + SQLite flush + /api/galaxy/pilots queries.
            if ((tick + 1) % 10 === 0) {
                const wave = Math.floor((tick + 1) / 10);
                const savePromises: Promise<unknown>[] = [];
                for (let i = 0; i < clients.length; i++) {
                    const token = clients[i]!.token;
                    const credits = 20_000 + i * 1_000 + wave * 250;
                    const kills = i + wave;
                    expectedCredits.set(token, credits);
                    expectedKills.set(token, kills);
                    playerStore.saveCombatResources(
                        token,
                        {
                            shipId: 'nova:128',
                            fuel: Math.max(50, 400 - (wave % 200)),
                            ammo: { 'nova:128': Math.max(0, 100 - wave) },
                            revision: wave,
                        },
                        credits,
                        [{ commodity: 'Food', tons: (wave % 15) + 1, isMissionCargo: false }],
                        undefined,
                        'ffa_mega',
                        undefined,
                        40,
                        wave,
                        undefined,
                        kills,
                    );
                    saveCalls++;
                    // Exercise concurrent whole-state flight saves on docked/offline
                    // pilot records in parallel with online combat-ledger writes.
                    const historyToken = `history-pilot-${i % historyPilots}`;
                    const state = clients[i]!.shipEntity.components.get(PlayerStateComponent);
                    if (state) {
                        savePromises.push(playerStore.saveFlightState(historyToken, {
                            ...state,
                            pilotName: `HistoryPilot-${i % historyPilots}`,
                            gameDate: wave,
                            holds: [{ commodity: 'Food', tons: (wave % 10) + 1, isMissionCargo: false }],
                        }));
                        saveCalls++;
                    }
                }
                await Promise.all(savePromises);

                const flushStart = performance.now();
                await playerStore.flush();
                flushLatencySamples.push(performance.now() - flushStart);

                // Fire 4 concurrent /api/galaxy/pilots queries per wave.
                const dirUrl = `http://127.0.0.1:${bunServer.port}/api/galaxy/pilots?gameMode=ffa_mega`;
                const dirResults = await Promise.all(
                    Array.from({ length: 4 }, async () => {
                        const qStart = performance.now();
                        const res = await fetch(dirUrl);
                        if (!res.ok) {
                            throw new Error(`/api/galaxy/pilots failed with HTTP ${res.status}`);
                        }
                        const body = await res.json() as unknown[];
                        return { ms: performance.now() - qStart, count: body.length };
                    }),
                );
                for (const r of dirResults) {
                    directoryLatencySamples.push(r.ms);
                    directoryEntryCounts.push(r.count);
                }
            }
        }

        // Let final in-flight server->client frames land.
        await sleepMs(15);
        measuring = false;
        const wallElapsedMs = performance.now() - wallStart;

        const clientFramesDelta = clients.reduce((acc, c) => acc + c.receivedFrames, 0) - clientFramesStart;
        const clientBytesDelta = clients.reduce((acc, c) => acc + c.receivedBytes, 0) - clientBytesStart;

        maybeGc();
        const memAfter = process.memoryUsage();

        const channelStats = (channel as SocketChannelServer & {
            getStats?: () => {
                droppedBackpressure: number;
                evictedBackpressure: number;
                droppedRateLimit: number;
                droppedMalformed: number;
            };
        }).getStats?.();

        // Disconnect clients and cleanly flush + close + reopen SQLite to verify durability.
        for (const c of clients) {
            c.channel.disconnect();
        }
        await sleepMs(20);
        await Promise.all([playerStore.flush(), arenaStateStore.flush()]);
        await Promise.all([playerStore.close(), arenaStateStore.close()]);
        bunServer.stop(true);
        bunServer = undefined;

        const reopened = new PlayerStore(playerDbPath);
        await reopened.ready;
        const allReopened = await reopened.listAllPlayers();
        let verifiedUpdatedPilots = 0;
        for (const [token, credits] of expectedCredits) {
            const rec = await reopened.get(token);
            if (rec && rec.credits === credits && rec.kills === expectedKills.get(token)) {
                verifiedUpdatedPilots++;
            }
        }
        await reopened.close();

        const simSeconds = totalTicks / 60;
        const totalKBpsSim = (outboundTotalBytes / 1024) / simSeconds;
        const entriesReturnedAvg = directoryEntryCounts.length > 0
            ? directoryEntryCounts.reduce((a, b) => a + b, 0) / directoryEntryCounts.length
            : 0;

        return {
            config: {
                clients: clientCount,
                ticks: totalTicks,
                extraRooms: extraRoomCount,
                historyPilots,
                simSeconds: Number(simSeconds.toFixed(2)),
            },
            serverTick: summarizeMs(serverTickSamples),
            outboundBandwidth: {
                totalBytes: outboundTotalBytes,
                totalFrames: outboundTotalFrames,
                bytesPerDeltaAvg: outboundTotalFrames > 0
                    ? Number((outboundTotalBytes / outboundTotalFrames).toFixed(1))
                    : 0,
                bytesPerDeltaMax: outboundMaxBytes,
                totalKBpsSim: Number(totalKBpsSim.toFixed(2)),
                perClientKBpsSim: Number((totalKBpsSim / clientCount).toFixed(2)),
            },
            inbound: {
                totalFrames: inboundTotalFrames,
                totalBytes: inboundTotalBytes,
                framesPerSimSec: Number((inboundTotalFrames / simSeconds).toFixed(1)),
                droppedBackpressure: channelStats?.droppedBackpressure ?? 0,
                evictedBackpressure: channelStats?.evictedBackpressure ?? 0,
                droppedRateLimit: channelStats?.droppedRateLimit ?? 0,
                droppedMalformed: channelStats?.droppedMalformed ?? 0,
            },
            clientReceived: {
                totalFrames: clientFramesDelta,
                totalBytes: clientBytesDelta,
            },
            pilotDirectoryApi: {
                queries: directoryLatencySamples.length,
                entriesReturnedAvg: Number(entriesReturnedAvg.toFixed(1)),
                latency: summarizeMs(directoryLatencySamples),
            },
            sqlitePersistence: {
                saveCalls,
                flushLatency: summarizeMs(flushLatencySamples),
                expectedRows: historyPilots + clientCount,
                verifiedRowsAfterReopen: allReopened.length,
                verifiedUpdatedPilots,
            },
            memoryMb: {
                rssBefore: Number((memBefore.rss / (1024 * 1024)).toFixed(2)),
                rssAfter: Number((memAfter.rss / (1024 * 1024)).toFixed(2)),
                rssDelta: Number(((memAfter.rss - memBefore.rss) / (1024 * 1024)).toFixed(2)),
                heapUsedBefore: Number((memBefore.heapUsed / (1024 * 1024)).toFixed(2)),
                heapUsedAfter: Number((memAfter.heapUsed / (1024 * 1024)).toFixed(2)),
                heapUsedDelta: Number(((memAfter.heapUsed - memBefore.heapUsed) / (1024 * 1024)).toFixed(2)),
            },
            wallElapsedMs: Number(wallElapsedMs.toFixed(1)),
        };
    } finally {
        for (const c of clients) {
            try {
                c.channel.disconnect();
            } catch {}
        }
        try {
            bunServer?.stop(true);
        } catch {}
        try {
            playerStore.forceClose();
            arenaStateStore.forceClose();
        } catch {}
        await rm(tempDir, { recursive: true, force: true });
    }
}

const jsonOnly = process.argv.includes('--json');
const report = await runBenchmark();

if (jsonOnly) {
    console.log(JSON.stringify(report, null, 2));
} else {
    console.log('=== NovaJS Multiplayer Soak & Stress Benchmark ===');
    console.log(
        `Config: ${report.config.clients} clients, ${report.config.ticks} ticks (${report.config.simSeconds}s @ 60Hz), `
        + `${report.config.extraRooms} extra rooms, ${report.config.historyPilots} historical pilots`,
    );
    console.log(
        `Server Tick (ms):    avg=${report.serverTick.avgMs}  p95=${report.serverTick.p95Ms}  `
        + `p99=${report.serverTick.p99Ms}  max=${report.serverTick.maxMs}`,
    );
    console.log(
        `Outbound BW (60Hz):  total=${report.outboundBandwidth.totalKBpsSim} KB/s  `
        + `perClient=${report.outboundBandwidth.perClientKBpsSim} KB/s  `
        + `deltaAvg=${report.outboundBandwidth.bytesPerDeltaAvg}B  deltaMax=${report.outboundBandwidth.bytesPerDeltaMax}B  `
        + `frames=${report.outboundBandwidth.totalFrames}`,
    );
    console.log(
        `Inbound WS:          frames=${report.inbound.totalFrames} (${report.inbound.framesPerSimSec}/s)  `
        + `droppedBP=${report.inbound.droppedBackpressure}  evictedBP=${report.inbound.evictedBackpressure}  `
        + `rateLimited=${report.inbound.droppedRateLimit}  malformed=${report.inbound.droppedMalformed}`,
    );
    console.log(
        `Directory API (ms):  queries=${report.pilotDirectoryApi.queries} (rows=${report.pilotDirectoryApi.entriesReturnedAvg})  `
        + `avg=${report.pilotDirectoryApi.latency.avgMs}  p95=${report.pilotDirectoryApi.latency.p95Ms}  `
        + `max=${report.pilotDirectoryApi.latency.maxMs}`,
    );
    console.log(
        `SQLite Flush (ms):   saves=${report.sqlitePersistence.saveCalls}  `
        + `avg=${report.sqlitePersistence.flushLatency.avgMs}  p95=${report.sqlitePersistence.flushLatency.p95Ms}  `
        + `max=${report.sqlitePersistence.flushLatency.maxMs}  `
        + `verifiedRows=${report.sqlitePersistence.verifiedRowsAfterReopen}/${report.sqlitePersistence.expectedRows}  `
        + `verifiedPilots=${report.sqlitePersistence.verifiedUpdatedPilots}/${report.config.clients}`,
    );
    console.log(
        `Memory (MB):         rss=${report.memoryMb.rssBefore}->${report.memoryMb.rssAfter} (delta=${report.memoryMb.rssDelta >= 0 ? '+' : ''}${report.memoryMb.rssDelta})  `
        + `heap=${report.memoryMb.heapUsedBefore}->${report.memoryMb.heapUsedAfter} (delta=${report.memoryMb.heapUsedDelta >= 0 ? '+' : ''}${report.memoryMb.heapUsedDelta})`,
    );
    console.log(`Wall Elapsed:        ${report.wallElapsedMs} ms`);
    console.log('\n--- JSON ---');
    console.log(JSON.stringify(report, null, 2));
}

if (
    report.sqlitePersistence.verifiedRowsAfterReopen !== report.sqlitePersistence.expectedRows
    || report.sqlitePersistence.verifiedUpdatedPilots !== report.config.clients
) {
    console.error('SQLite persistence verification FAILED!');
    process.exit(1);
}
process.exit(0);
