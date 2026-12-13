import 'jasmine';
import { Entity } from 'nova_ecs/entity';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { MovementState, quantizeMovementState } from 'nova_ecs/plugins/movement_plugin';
import { Message } from 'nova_ecs/plugins/multiplayer_plugin';
import {
    createInitialPlayerState,
    filterPlayerStateDeltaForObserver,
    MAX_MISSION_BITS,
    PlayerStateCodec,
    PlayerStateComponent,
    projectPlayerStateForObserver,
} from '../nova_plugin/player_state';
import {
    BINARY_PACKET_VERSION,
    BINARY_PACKET_VERSION_SESSION,
    BinaryPacketSession,
    decodeFastBinaryPacket,
    isBinaryPacket,
    isUnreliableDatagramCandidate,
    tryEncodeFastBinaryPacket,
} from './binary_packet';
import { CommunicatorMessage, MessageType } from './CommunicatorMessage';
import { SocketMessage } from './SocketMessage';

function wrapWireMessage(
    inner: Message,
    options: { room?: string; source?: string; destination?: string } = {},
): SocketMessage {
    return JSON.parse(JSON.stringify(SocketMessage.encode({
        message: CommunicatorMessage.encode({
            type: MessageType.message,
            source: options.source ?? 'server',
            destination: options.destination ?? '550e8400-e29b-41d4-a716-446655449999',
            message: {
                room: options.room ?? 'nova:128',
                message: Message.encode(inner),
            },
        }),
    })));
}

describe('Wire byte minimization protocol v2 & benchmarks', () => {
    const shipUuids = Array.from(
        { length: 30 },
        (_, i) => `550e8400-e29b-41d4-a716-4466554400${String(i).padStart(2, '0')}`,
    );

    it('round-trips session-aliased 30-ship movement over 120 ticks with >70% reduction vs v1 and >93% vs JSON', () => {
        const txSession = new BinaryPacketSession();
        const rxSession = new BinaryPacketSession();
        let jsonTotal = 0;
        let statelessTotal = 0;
        let sessionTotal = 0;

        for (let tick = 0; tick < 120; tick++) {
            const delta = new Map<string, any>();
            const movementTimestamps = new Map<string, number>();
            const movementSequences = new Map<string, number>();
            const now = 50_000 + tick * (1000 / 60);

            for (let i = 0; i < shipUuids.length; i++) {
                const uuid = shipUuids[i];
                const state = quantizeMovementState({
                    position: new Position(100 + i * 50 + tick * 2.5, -200 + i * 30 - tick * 1.25),
                    velocity: new Vector(150.2 - i * 3.1, -75.4 + i * 1.8),
                    rotation: new Angle(((i * 0.2 + tick * 0.05) % 6.28) - 3.14),
                    turning: ((i + tick) % 3) - 1,
                    turnBack: false,
                    accelerating: 1,
                });
                delta.set(uuid, {
                    componentStates: new Map([['MovementState', MovementState.encode(state)]]),
                });
                movementTimestamps.set(uuid, now);
                movementSequences.set(uuid, tick + 1);
            }

            const msg = wrapWireMessage({
                sentAt: now,
                delta,
                movementTimestamps,
                movementSequences,
            });
            expect(isUnreliableDatagramCandidate(msg)).toBeTrue();

            jsonTotal += Buffer.byteLength(JSON.stringify(msg));

            const stateless = tryEncodeFastBinaryPacket(msg)!;
            expect(stateless).toBeDefined();
            expect(stateless[1]).toBe(BINARY_PACKET_VERSION);
            statelessTotal += stateless.byteLength;

            const aliased = tryEncodeFastBinaryPacket(msg, txSession)!;
            expect(aliased).toBeDefined();
            expect(isBinaryPacket(aliased)).toBeTrue();
            expect(aliased[1]).toBe(BINARY_PACKET_VERSION_SESSION);
            sessionTotal += aliased.byteLength;

            const decoded = decodeFastBinaryPacket(aliased, rxSession);
            expect(decoded).toEqual(msg);
        }

        // Baseline binary v1 for this exact 30-ship x 120-tick workload was 308,982 bytes.
        const BASELINE_V1_MOVEMENT_BYTES = 308_982;
        expect(sessionTotal).toBeLessThan(BASELINE_V1_MOVEMENT_BYTES * 0.30);
        expect(sessionTotal).toBeLessThan(jsonTotal * 0.07);
        expect(sessionTotal).toBeLessThan(statelessTotal * 0.40);
    });

    it('keeps active combat frames (Shield, Armor, Ionization, Target, FireIntent, FireLog, ShotImpactLog, WeaponsState, stateHashes) on binary v2 with >90% reduction vs JSON', () => {
        const txSession = new BinaryPacketSession();
        const rxSession = new BinaryPacketSession();
        let jsonTotal = 0;
        let wireTotal = 0;
        let binaryFrames = 0;

        for (let tick = 0; tick < 120; tick++) {
            const delta = new Map<string, any>();
            const movementTimestamps = new Map<string, number>();
            const movementSequences = new Map<string, number>();
            const stateHashes = tick % 30 === 0 ? new Map<string, number>() : undefined;
            const now = 50_000 + tick * (1000 / 60);

            for (let i = 0; i < shipUuids.length; i++) {
                const uuid = shipUuids[i];
                const state = quantizeMovementState({
                    position: new Position(100 + i * 50 + tick * 2.5, -200 + i * 30 - tick * 1.25),
                    velocity: new Vector(150.2 - i * 3.1, -75.4 + i * 1.8),
                    rotation: new Angle(((i * 0.2 + tick * 0.05) % 6.28) - 3.14),
                    turning: ((i + tick) % 3) - 1,
                    turnBack: false,
                    accelerating: 1,
                });
                const componentStates = new Map<string, any>([
                    ['MovementState', MovementState.encode(state)],
                ]);
                const componentDeltas = new Map<string, any>();

                if (i % 5 === tick % 5) {
                    componentDeltas.set('Shield', { current: Math.max(0, 100 - tick * 0.5) });
                    componentDeltas.set('Armor', { current: Math.max(0, 80 - tick * 0.25) });
                    componentDeltas.set('Ionization', { current: 12.5, recharge: -2 });
                }
                if (i % 10 === tick % 10) {
                    componentDeltas.set('FireLogComponent', {
                        shots: [{
                            seq: tick + 1,
                            logSeq: tick + 1,
                            weaponId: 'nova:128',
                            seed: (tick * 31 + i) & 0xffff,
                            exitIndex: 0,
                            at: now,
                            position: { x: 100 + i * 50, y: -200 + i * 30 },
                            rotation: { angle: 0.5 },
                            sourceVelocity: { x: 100, y: -50 },
                            target: shipUuids[(i + 1) % shipUuids.length],
                        }],
                        ...(tick % 20 === 0 ? { rejectedSeqs: [tick] } : {}),
                    });
                    componentDeltas.set('ShotImpactLogComponent', {
                        impacts: [{
                            impactSeq: tick + 1,
                            seq: tick + 1,
                            at: now,
                            position: { x: 140 + i * 50, y: -180 + i * 30 },
                            target: shipUuids[(i + 1) % shipUuids.length],
                            kind: 'projectile',
                        }],
                    });
                }
                if (i % 15 === tick % 15) {
                    componentDeltas.set('TargetComponent', [
                        { op: 'replace', path: ['target'], value: shipUuids[(i + 3) % shipUuids.length] },
                    ]);
                    componentStates.set('WeaponsStateComponent', [
                        ['nova:128', { count: 2, firing: tick % 2 === 0 }],
                    ]);
                }

                const entityDelta: Record<string, any> = { componentStates };
                if (componentDeltas.size > 0) {
                    entityDelta.componentDeltas = componentDeltas;
                }
                delta.set(uuid, entityDelta);
                movementTimestamps.set(uuid, now);
                movementSequences.set(uuid, tick + 1);
                if (stateHashes) {
                    stateHashes.set(uuid, (0x811c9dc5 ^ (i * 2654435761 + tick)) >>> 0);
                }
            }

            const msg = wrapWireMessage({
                sentAt: now,
                delta,
                movementTimestamps,
                movementSequences,
                ...(stateHashes ? { stateHashes } : {}),
            });
            // Combat packets carry reliable component deltas and must NOT go over unreliable datagrams.
            expect(isUnreliableDatagramCandidate(msg)).toBeFalse();

            const jsonBytes = Buffer.byteLength(JSON.stringify(msg));
            jsonTotal += jsonBytes;

            const encoded = tryEncodeFastBinaryPacket(msg, txSession);
            expect(encoded).toBeDefined();
            binaryFrames++;
            wireTotal += encoded!.byteLength;

            const decoded = decodeFastBinaryPacket(encoded!, rxSession);
            expect(decoded).toEqual(msg);
        }

        expect(binaryFrames).toBe(120);
        // Before v2, 100% of combat packets fell back to uncompressed JSON (>1.4 MB).
        expect(wireTotal).toBeLessThan(jsonTotal * 0.10);
    });

    it('round-trips client FireIntent and WeaponsState Immer trigger patches on binary v2', () => {
        const tx = new BinaryPacketSession();
        const rx = new BinaryPacketSession();
        const now = 91_234.5;
        const msg = wrapWireMessage({
            sentAt: now,
            delta: new Map<string, any>([[
                shipUuids[0],
                {
                    componentDeltas: new Map<string, any>([
                        ['FireIntentComponent', {
                            shots: [{
                                seq: 14,
                                weaponId: 'nova:129',
                                seed: 4242,
                                exitIndex: 1,
                                target: shipUuids[2],
                                at: now - 8,
                                position: { x: 250.25, y: -120.75 },
                                rotation: { angle: 1.024 },
                                sourceVelocity: { x: 45.5, y: -12.3 },
                                inaccuracy: 0.05,
                                viewDelayMs: 65,
                            }],
                        }],
                        ['WeaponsStateComponent', [
                            { op: 'replace', path: ['nova:129', 'firing'], value: true },
                            { op: 'replace', path: ['nova:129', 'count'], value: 3 },
                        ]],
                    ]),
                },
            ]]),
        }, { source: 'client-1', destination: 'server' });

        expect(isUnreliableDatagramCandidate(msg)).toBeFalse();
        const bytes = tryEncodeFastBinaryPacket(msg, tx)!;
        expect(bytes).toBeDefined();
        expect(bytes.byteLength).toBeLessThan(Buffer.byteLength(JSON.stringify(msg)) * 0.5);
        expect(decodeFastBinaryPacket(bytes, rx)).toEqual(msg);
    });

    it('trims missionBits on wire and projects non-owner PlayerState by >98% while preserving wingmate jump data', () => {
        const ps = createInitialPlayerState();
        ps.pilotName = 'Commander Nova';
        ps.shipName = 'Starbridge';
        ps.wingId = 'wing:alpha';
        ps.missionBits[42] = true;
        ps.exploredSystems = Array.from({ length: 80 }, (_, i) => `nova:${128 + i}`);
        ps.legalRecords = Object.fromEntries(Array.from({ length: 15 }, (_, i) => [`nova:${128 + i}`, i * 10]));
        ps.activeMissions = [{
            missionId: 'nova:200',
            state: 'active',
            shipSystem: 'nova:371',
            missionData: { largeSyntheticBlob: 'x'.repeat(2000) },
        }];

        // Owner wire encoding trims trailing false missionBits (from 10,000 down to 43)
        // and decoding restores full MAX_MISSION_BITS length in memory.
        const ownerEncoded = PlayerStateCodec.encode(ps);
        expect(ownerEncoded.missionBits.length).toBe(43);
        const ownerDecoded = PlayerStateCodec.decode(ownerEncoded);
        expect(ownerDecoded._tag).toBe('Right');
        if (ownerDecoded._tag === 'Right') {
            expect(ownerDecoded.right.missionBits.length).toBe(MAX_MISSION_BITS);
            expect(ownerDecoded.right.missionBits[42]).toBeTrue();
            expect(ownerDecoded.right.missionBits[43]).toBeFalse();
        }

        // Non-wingmate observer receives compact public pilot summary (< 500 bytes vs 61,848 baseline).
        const strangerEntity = new Entity().addComponent(PlayerStateComponent, createInitialPlayerState());
        const strangerProjected = projectPlayerStateForObserver(ownerEncoded, strangerEntity) as any;
        const strangerBytes = Buffer.byteLength(JSON.stringify(strangerProjected));
        expect(strangerBytes).toBeLessThan(500);
        expect(strangerProjected.pilotName).toBe('Commander Nova');
        expect(strangerProjected.exploredSystems).toEqual([]);
        expect(strangerProjected.activeMissions).toEqual([]);
        expect(strangerProjected.missionBits).toEqual([]);
        expect(strangerProjected.legalRecords).toBeUndefined();
        expect(PlayerStateCodec.decode(strangerProjected)._tag).toBe('Right');

        // Wingmate observer retains trimmed missionBits & active mission routing (without bulky missionData).
        const wingmateState = createInitialPlayerState();
        wingmateState.wingId = 'wing:alpha';
        const wingmateEntity = new Entity().addComponent(PlayerStateComponent, wingmateState);
        const wingProjected = projectPlayerStateForObserver(ownerEncoded, wingmateEntity) as any;
        expect(wingProjected.missionBits.length).toBe(43);
        expect(wingProjected.missionBits[42]).toBeTrue();
        expect(wingProjected.activeMissions.length).toBe(1);
        expect(wingProjected.activeMissions[0].shipSystem).toBe('nova:371');
        expect(wingProjected.activeMissions[0].missionData).toBeUndefined();

        // Private PlayerState Immer patches (fuel, credits, exploredSystems, legalRecords) are dropped for non-owners.
        const privateDelta = [
            { op: 'replace', path: ['fuel'], value: 200 },
            { op: 'add', path: ['exploredSystems', 80], value: 'nova:300' },
            { op: 'replace', path: ['credits'], value: 50_000 },
        ];
        expect(filterPlayerStateDeltaForObserver(privateDelta, 'wing:alpha', strangerEntity)).toBeUndefined();
        expect(filterPlayerStateDeltaForObserver(privateDelta, 'wing:alpha', wingmateEntity)).toBeUndefined();

        // Public patch (e.g. kills or wingId) is preserved for observers.
        const mixedDelta = [
            ...privateDelta,
            { op: 'replace', path: ['kills'], value: 7 },
        ];
        expect(filterPlayerStateDeltaForObserver(mixedDelta, 'wing:alpha', strangerEntity)).toEqual([
            { op: 'replace', path: ['kills'], value: 7 },
        ]);
    });
});
