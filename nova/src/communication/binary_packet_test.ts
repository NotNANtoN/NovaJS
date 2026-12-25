import 'jasmine';
import { isRight } from 'nova_ecs/either';
import { Message } from 'nova_ecs/plugins/multiplayer_plugin';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { MovementState, quantizeMovementState } from 'nova_ecs/plugins/movement_plugin';
import {
    BINARY_PACKET_MAGIC,
    BINARY_PACKET_VERSION_SESSION,
    BinaryPacketSession,
    decodeFastBinaryPacket,
    isBinaryPacket,
    tryEncodeFastBinaryPacket,
} from './binary_packet';
import { CommunicatorMessage, MessageType } from './CommunicatorMessage';
import { SocketChannelClient } from './SocketChannelClient';
import { SocketMessage } from './SocketMessage';
import { trackOn } from './test_utils';

function wrapGameMessage(
    inner: Message,
    options: { room?: string; source?: string; destination?: string | Set<string> } = {},
): SocketMessage {
    return JSON.parse(JSON.stringify(SocketMessage.encode({
        message: CommunicatorMessage.encode({
            type: MessageType.message,
            source: options.source ?? 'server',
            ...(options.destination !== undefined ? { destination: options.destination } : {}),
            message: {
                room: options.room ?? 'nova:128',
                message: Message.encode(inner),
            },
        }),
    })));
}

describe('Binary packet codec (v2 session-aliased)', () => {
    it('round-trips client input command batches and clock probes with zero precision loss', () => {
        const tx = new BinaryPacketSession();
        const rx = new BinaryPacketSession();
        const original = wrapGameMessage({
            sentAt: 1712345678.125,
            clockProbe: { id: 42 },
            inputs: new Map([
                [
                    '550e8400-e29b-41d4-a716-446655440000',
                    [
                        {
                            seq: 101,
                            dtMs: 1000 / 60,
                            accelerating: 1,
                            turning: -1,
                            turnBack: false,
                            turnTo: null,
                        },
                        {
                            seq: 102,
                            dtMs: 1000 / 60,
                            accelerating: 0.75,
                            turning: 0.25,
                            turnBack: true,
                            turnTo: new Angle(1.23456789),
                        },
                        {
                            seq: 103,
                            dtMs: 1000 / 60,
                            accelerating: 0,
                            turning: 0,
                            turnBack: false,
                            turnTo: 'target-ship-uuid-99',
                        },
                    ],
                ],
            ]),
        }, { source: 'client-1', destination: 'server' });

        const bytes = tryEncodeFastBinaryPacket(original, tx);
        expect(bytes).toBeDefined();
        expect(isBinaryPacket(bytes)).toBeTrue();
        expect(bytes![0]).toBe(BINARY_PACKET_MAGIC);
        expect(bytes![1]).toBe(BINARY_PACKET_VERSION_SESSION);

        const jsonBytes = Buffer.byteLength(JSON.stringify(original));
        expect(bytes!.byteLength).toBeLessThan(jsonBytes * 0.6);

        const decoded = decodeFastBinaryPacket(bytes!, rx);
        expect(decoded).toEqual(original);
    });

    it('reuses v2 session string aliases with zero new strings on subsequent packets', () => {
        const tx = new BinaryPacketSession();
        const rx = new BinaryPacketSession();
        const makePacket = (seq: number) => wrapGameMessage({
            sentAt: 10_000 + seq * 16.666666666666668,
            inputs: new Map([[
                '550e8400-e29b-41d4-a716-446655440000',
                [{
                    seq,
                    dtMs: 1000 / 60,
                    accelerating: 1,
                    turning: 0,
                    turnBack: false,
                    turnTo: null,
                }],
            ]]),
        }, { source: 'client-1', destination: 'server', room: 'nova:128' });

        const pkt1 = tryEncodeFastBinaryPacket(makePacket(1), tx)!;
        const pkt2 = tryEncodeFastBinaryPacket(makePacket(2), tx)!;
        expect(pkt1[2]).toBe(0); // no reset flag
        expect(pkt1[3]).toBeGreaterThan(0); // first packet interns room, source, dest, entity UUID
        expect(pkt2[2]).toBe(0);
        expect(pkt2[3]).toBe(0); // second packet reuses all aliases -> 0 new strings
        expect(pkt2.byteLength).toBeLessThan(pkt1.byteLength * 0.5);

        expect(decodeFastBinaryPacket(pkt1, rx)).toEqual(makePacket(1));
        expect(decodeFastBinaryPacket(pkt2, rx)).toEqual(makePacket(2));
        expect(rx.rxStrings.length).toBe(tx.txAliases.size);
    });

    it('emits SESSION_FLAG_RESET when txAliases reaches MAX_SESSION_ALIASES and resynchronizes rx', () => {
        const tx = new BinaryPacketSession();
        const rx = new BinaryPacketSession();
        for (let i = 0; i < 60_000; i++) {
            const s = `stale-${i}`;
            tx.txAliases.set(s, i);
            rx.rxStrings.push(s);
        }

        const msg = wrapGameMessage({
            sentAt: 42_000,
            clockProbe: { id: 99 },
        }, { source: 'client-1', destination: 'server', room: 'nova:128' });

        const bytes = tryEncodeFastBinaryPacket(msg, tx)!;
        expect(bytes).toBeDefined();
        expect(bytes[2] & 1).toBe(1); // SESSION_FLAG_RESET set
        expect(tx.txAliases.size).toBe(3); // room, source, destination

        const decoded = decodeFastBinaryPacket(bytes, rx);
        expect(decoded).toEqual(msg);
        expect(rx.rxStrings.length).toBe(3);
    });

    it('round-trips server inputAcks and clock replies with exact IEEE-754 float64 fidelity', () => {
        const tx = new BinaryPacketSession();
        const rx = new BinaryPacketSession();
        const original = wrapGameMessage({
            sentAt: 987654.321,
            clockReply: { id: 7, receivedAt: 987650.1, sentAt: 987654.321 },
            inputAcks: new Map([
                [
                    'player-ship-1',
                    {
                        seq: 512,
                        state: {
                            position: new Position(1234.567890123, -9876.543210987),
                            velocity: new Vector(234.56789, -111.222333),
                            rotation: new Angle(-2.718281828),
                            turning: 1,
                            turnBack: false,
                            accelerating: 1,
                            targetSpeed: 300.125,
                        },
                    },
                ],
            ]),
        });

        const bytes = tryEncodeFastBinaryPacket(original, tx)!;
        expect(bytes).toBeDefined();
        const decoded = decodeFastBinaryPacket(bytes, rx)!;
        expect(decoded).toEqual(original);
    });

    it('compresses multi-ship quantized movement snapshots by >60% compared to JSON', () => {
        const tx = new BinaryPacketSession();
        const rx = new BinaryPacketSession();
        const delta = new Map<string, any>();
        const movementTimestamps = new Map<string, number>();
        const movementSequences = new Map<string, number>();

        for (let i = 0; i < 12; i++) {
            const uuid = `550e8400-e29b-41d4-a716-4466554400${String(i).padStart(2, '0')}`;
            const state = quantizeMovementState({
                position: new Position(1000.25 + i * 37.5, -2000.75 + i * 19.25),
                velocity: new Vector(120.3 - i * 4.1, -85.7 + i * 2.2),
                rotation: new Angle(-1.571 + i * 0.125),
                turning: i % 3 === 0 ? 1 : i % 3 === 1 ? -1 : 0,
                turnBack: i % 4 === 0,
                accelerating: i % 2,
            });
            delta.set(uuid, {
                componentStates: new Map([['MovementState', MovementState.encode(state)]]),
            });
            movementTimestamps.set(uuid, 50000 + i * 16.666666666666668);
            movementSequences.set(uuid, 1000 + i);
        }

        const original = wrapGameMessage({
            sentAt: 50200,
            delta,
            movementTimestamps,
            movementSequences,
        });

        const jsonBytes = Buffer.byteLength(JSON.stringify(original));
        const binary = tryEncodeFastBinaryPacket(original, tx)!;
        expect(binary).toBeDefined();
        expect(binary.byteLength).toBeLessThan(jsonBytes * 0.4);

        const decoded = decodeFastBinaryPacket(binary, rx)!;
        expect(decoded).toEqual(original);
        const commDecoded = CommunicatorMessage.decode(decoded.message);
        expect(isRight(commDecoded)).toBeTrue();
        if (isRight(commDecoded) && commDecoded.right.type === MessageType.message) {
            const roomMsg = commDecoded.right.message as { room: string; message: unknown };
            const msgDecoded = Message.decode(roomMsg.message);
            expect(isRight(msgDecoded)).toBeTrue();
        }
    });

    it('keeps reliable messages (full state, chat, pings) on the JSON reliable path', () => {
        const tx = new BinaryPacketSession();
        const pingMsg: SocketMessage = { ping: true };
        expect(tryEncodeFastBinaryPacket(pingMsg, tx)).toBeUndefined();

        const chatMsg = wrapGameMessage({
            sentAt: 1000,
            chat: [{
                id: 'c1',
                from: 'p1',
                fromName: 'Pilot',
                to: 'all',
                text: 'Hello Frankfurt!',
                time: 1000,
            }],
        });
        expect(tryEncodeFastBinaryPacket(chatMsg, tx)).toBeUndefined();
    });

    it('binary-encodes mixed deltas and stateHashes over reliable WebSocket', () => {
        const tx = new BinaryPacketSession();
        const rx = new BinaryPacketSession();
        const delta = new Map<string, any>([
            [
                '550e8400-e29b-41d4-a716-446655440001',
                {
                    componentStates: new Map<string, unknown>([
                        [
                            'MovementState',
                            MovementState.encode(quantizeMovementState({
                                position: new Position(420.5, -180.25),
                                velocity: new Vector(55.2, -33.4),
                                rotation: new Angle(0.785),
                                turning: 0,
                                turnBack: false,
                                accelerating: 1,
                            })),
                        ],
                        ['Shield', { current: 85.5, max: 100 }],
                    ]),
                    removeComponents: new Set(['Cloaked']),
                },
            ],
        ]);
        const original = wrapGameMessage({
            sentAt: 123456.5,
            delta,
            movementTimestamps: new Map([
                ['550e8400-e29b-41d4-a716-446655440001', 123456.5],
            ]),
            movementSequences: new Map([
                ['550e8400-e29b-41d4-a716-446655440001', 9001],
            ]),
            stateHashes: new Map([
                ['550e8400-e29b-41d4-a716-446655440001', 0xdeadbeef],
            ]),
        });

        const bytes = tryEncodeFastBinaryPacket(original, tx);
        expect(bytes).toBeDefined();
        const decoded = decodeFastBinaryPacket(bytes!, rx);
        expect(decoded).toEqual(original);
    });

    it('rejects obsolete binary protocol v1 frames cleanly', () => {
        const rx = new BinaryPacketSession();
        const obsoleteV1 = new Uint8Array([BINARY_PACKET_MAGIC, 0x01, 0x00, 0x00]);
        expect(isBinaryPacket(obsoleteV1)).toBeFalse();
        expect(decodeFastBinaryPacket(obsoleteV1, rx)).toBeUndefined();
    });

    it('sends fast binary v2 frames over WebSocket, falls back to JSON for control packets, and resets binarySession on reconnect', () => {
        const makeMockSocket = () => {
            const [callbacks, on] = trackOn();
            const ws = jasmine.createSpyObj<WebSocket>(
                'webSocketSpy',
                ['addEventListener', 'send', 'close', 'removeEventListener'],
                {
                    CONNECTING: 0,
                    OPEN: 1,
                    CLOSING: 2,
                    CLOSED: 3,
                    readyState: 1,
                },
            );
            ws.addEventListener.and.callFake(on);
            return { ws, callbacks };
        };

        const first = makeMockSocket();
        const second = makeMockSocket();
        const client = new SocketChannelClient({
            webSocket: first.ws,
            webSocketFactory: () => second.ws,
            warn: () => {},
        });
        const received: unknown[] = [];
        client.message.subscribe(m => received.push(m));

        // 1. Fast gameplay packet is encoded as a binary v2 frame on WebSocket
        const fastMsg = wrapGameMessage({
            sentAt: 100,
            clockProbe: { id: 1 },
        });
        client.send(fastMsg.message);
        expect(first.ws.send).toHaveBeenCalledTimes(1);
        const sentBinary = first.ws.send.calls.mostRecent().args[0] as Uint8Array;
        expect(sentBinary).toBeInstanceOf(Uint8Array);
        expect(isBinaryPacket(sentBinary)).toBeTrue();

        // 2. Receiving a binary v2 frame over WebSocket decodes and emits the message
        first.callbacks.message[0]({ data: sentBinary } as MessageEvent);
        expect(received.length).toBe(1);
        expect(received[0]).toEqual(fastMsg.message);

        // 3. Control packet (e.g. room join) goes through WebSocket as JSON
        client.send({ type: MessageType.message, message: { room: 'nova:128', inRoom: true } });
        expect(first.ws.send).toHaveBeenCalledTimes(2);
        expect(typeof first.ws.send.calls.mostRecent().args[0]).toBe('string');

        // 4. Reconnecting resets binarySession so a fresh server session can decode the next packet
        client.reconnect();
        const fastMsg2 = wrapGameMessage({
            sentAt: 200,
            clockProbe: { id: 2 },
        });
        client.send(fastMsg2.message);
        const postReconnectFrame = second.ws.send.calls.mostRecent().args[0] as Uint8Array;
        expect(postReconnectFrame).toBeInstanceOf(Uint8Array);
        expect(postReconnectFrame[3]).toBeGreaterThan(0); // strings re-emitted after session reset
        const freshServerRx = new BinaryPacketSession();
        expect(decodeFastBinaryPacket(postReconnectFrame, freshServerRx)).toEqual(fastMsg2);

        client.disconnect();
    });

    it('rejects crafted oversized varuint counts without OOM and never mutates rxStrings on malformed frames', () => {
        const rx = new BinaryPacketSession();
        rx.rxStrings.push('existing-room', 'existing-entity');

        // 1. Huge newCount varuint (0x0fffffff) with only 2 trailing bytes -> bounded rejection, rxStrings untouched.
        const hugeNewCount = new Uint8Array([
            BINARY_PACKET_MAGIC,
            BINARY_PACKET_VERSION_SESSION,
            0x00, // no reset
            0xff, 0xff, 0xff, 0x7f, // varuint = 268,435,455
            0x00, 0x00,
        ]);
        expect(decodeFastBinaryPacket(hugeNewCount, rx)).toBeUndefined();
        expect(rx.rxStrings).toEqual(['existing-room', 'existing-entity']);

        // 2. Truncated packet with SESSION_FLAG_RESET + 1 valid new string -> must NOT clear or append rxStrings!
        const resetThenTruncated = new Uint8Array([
            BINARY_PACKET_MAGIC,
            BINARY_PACKET_VERSION_SESSION,
            0x01, // SESSION_FLAG_RESET
            0x01, // newCount = 1
            0x03, 0x66, 0x6f, 0x6f, // "foo"
            // Missing flags1 / body -> truncated!
        ]);
        expect(decodeFastBinaryPacket(resetThenTruncated, rx)).toBeUndefined();
        expect(rx.rxStrings).toEqual(['existing-room', 'existing-entity']);

        // 3. Huge delta count varuint inside a frame with valid header -> bounded rejection without allocating huge array.
        const hugeDeltaCount = new Uint8Array([
            BINARY_PACKET_MAGIC,
            BINARY_PACKET_VERSION_SESSION,
            0x00, // no reset
            0x00, // 0 new strings
            0x80, // flags1 = FLAG_HAS_SECTION_2
            0x02, // flags2 = FLAG2_HAS_DELTAS
            0x00, // room ref 0 ("existing-room")
            0xff, 0xff, 0xff, 0x7f, // delta count = 268,435,455
        ]);
        expect(decodeFastBinaryPacket(hugeDeltaCount, rx)).toBeUndefined();
        expect(rx.rxStrings).toEqual(['existing-room', 'existing-entity']);

        // 4. Enforces MAX_SESSION_ALIASES on RX when base + newCount exceeds limit.
        const fullRx = new BinaryPacketSession();
        for (let i = 0; i < 60_000; i++) {
            fullRx.rxStrings.push(`s${i}`);
        }
        const overflowFrame = new Uint8Array([
            BINARY_PACKET_MAGIC,
            BINARY_PACKET_VERSION_SESSION,
            0x00, // no reset
            0x01, // +1 string pushes rxStrings to 60,001 > MAX_SESSION_ALIASES
            0x01, 0x78, // "x"
            0x08, // flags1 = FLAG_HAS_SENT_AT
            0x00, // room ref 0
            0, 0, 0, 0, 0, 0, 0, 0, // sentAt f64
        ]);
        expect(decodeFastBinaryPacket(overflowFrame, fullRx)).toBeUndefined();
        expect(fullRx.rxStrings.length).toBe(60_000);
    });
});
