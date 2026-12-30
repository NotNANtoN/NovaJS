import { isLeft } from 'nova_ecs/either';
import 'jasmine';
import { firstValueFrom, Subject } from 'rxjs';
import { take } from 'rxjs/operators';
import { serveBun } from '../server/bun_runtime';
import {
    BACKPRESSURE_CLOSE_CODE,
    extractPlayerTokenFromUrl,
    NovaWebSocketData,
    ServerWebSocketLike,
    SocketChannelServer,
    WS_HARD_BACKPRESSURE_BYTES,
} from './SocketChannelServer';
import { MessageType } from './CommunicatorMessage';
import {
    BinaryPacketSession,
    binaryPacketMutatesSession,
    decodeFastBinaryPacket,
    isBinaryPacket,
    tryEncodeFastBinaryPacket,
} from './binary_packet';
import { SocketMessage } from './SocketMessage';

class MockClientSocket implements ServerWebSocketLike {
    readyState = 1; // OPEN
    readonly data: NovaWebSocketData;
    readonly messagesFromServer = new Subject<SocketMessage>();
    readonly closeCalls: Array<{ code?: number; reason?: string }> = [];
    readonly rawFramesSent: Array<string | ArrayBufferView | ArrayBuffer> = [];
    terminated = false;
    lastMessage?: SocketMessage;
    bufferedAmount = 0;
    nextSendReturn: number | 'throw' = 1;
    private readonly rxBinarySession = new BinaryPacketSession();

    constructor(
        private readonly server: SocketChannelServer,
        playerToken?: string,
    ) {
        this.data = { playerToken };
    }

    getBufferedAmount(): number {
        return this.bufferedAmount;
    }

    send(data: string | ArrayBufferView | ArrayBuffer): number {
        if (this.nextSendReturn === 'throw') {
            throw new Error('simulated socket write failure');
        }
        if (this.nextSendReturn === 0) {
            return 0;
        }
        this.rawFramesSent.push(data);
        if (isBinaryPacket(data)) {
            const decoded = decodeFastBinaryPacket(data, this.rxBinarySession);
            if (!decoded) {
                throw new Error('Failed to decode binary SocketMessage');
            }
            this.messagesFromServer.next(decoded);
            this.lastMessage = decoded;
            return this.nextSendReturn;
        }
        const text = typeof data === 'string'
            ? data
            : Buffer.from(data as Uint8Array).toString('utf8');
        const socketMessage = SocketMessage.decode(JSON.parse(text) as unknown);
        if (isLeft(socketMessage)) {
            throw new Error(`Failed to parse SocketMessage: ${text}`);
        }
        this.messagesFromServer.next(socketMessage.right);
        this.lastMessage = socketMessage.right;
        return this.nextSendReturn;
    }

    close(code?: number, reason?: string): void {
        this.closeCalls.push({ code, reason });
        this.readyState = 3;
    }

    terminate(): void {
        this.terminated = true;
        this.readyState = 3;
    }

    open(): string | undefined {
        return this.server.handleOpen(this);
    }

    disconnect(): void {
        this.readyState = 3;
        this.server.handleClose(this);
    }

    sendMessage(message: SocketMessage): void {
        this.server.handleMessage(this, JSON.stringify(SocketMessage.encode(message)));
    }
}

describe('SocketChannelServer', function() {
    it('creates a native Bun WebSocket handler with 4 MiB payload limit', () => {
        const server = new SocketChannelServer({ timeout: 10 });
        expect(server).toBeDefined();
        expect(server.websocketHandler.maxPayloadLength).toBe(4 * 1024 * 1024);
        expect(server.websocketHandler.perMessageDeflate).toBeFalse();
    });

    it('extracts playerToken from relative and absolute WebSocket URLs', () => {
        expect(extractPlayerTokenFromUrl('/?playerToken=abc-123')).toBe('abc-123');
        expect(extractPlayerTokenFromUrl('ws://localhost:8000/?playerToken=xyz')).toBe('xyz');
        expect(extractPlayerTokenFromUrl('/')).toBeUndefined();
        expect(extractPlayerTokenFromUrl(undefined)).toBeUndefined();
    });

    it('creates an entry for a new client and emits clientConnect', async () => {
        const server = new SocketChannelServer({ timeout: 30_000 });
        const client1 = new MockClientSocket(server);

        const connectPromise = firstValueFrom(server.clientConnect.pipe(take(1)));
        const client1Uuid = client1.open()!;

        expect([...server.clients]).toEqual([client1Uuid]);
        expect(await connectPromise).toEqual(client1Uuid);
        client1.disconnect();
    });

    it('emits clientDisconnect when a client closes', async () => {
        const server = new SocketChannelServer({ timeout: 30_000 });
        const client1 = new MockClientSocket(server);
        const client1Uuid = client1.open()!;

        const disconnectPromise = firstValueFrom(server.clientDisconnect.pipe(take(1)));
        client1.disconnect();

        expect(await disconnectPromise).toEqual(client1Uuid);
        expect(server.clients.size).toBe(0);
    });

    it('send() sends a message to a peer', () => {
        const server = new SocketChannelServer({ timeout: 30_000 });
        const client1 = new MockClientSocket(server);
        const client1Uuid = client1.open()!;

        const testMessage = { foo: 'bar', cat: 'dog' };
        server.send(client1Uuid, testMessage);

        expect(client1.lastMessage?.message).toEqual(testMessage);
        client1.disconnect();
    });

    it('emits messages sent by clients', async () => {
        const server = new SocketChannelServer({ timeout: 30_000 });
        const client1 = new MockClientSocket(server);
        const client1Uuid = client1.open()!;

        const testMessage = { foo: 'bar', cat: 'dog' };
        const emittedPromise = firstValueFrom(server.message.pipe(take(1)));
        client1.sendMessage({ message: testMessage });

        const emitted = await emittedPromise;
        expect(emitted.message).toEqual(testMessage);
        expect(emitted.source).toEqual(client1Uuid);
        client1.disconnect();
    });

    it('pings a client if it has not received a message in time', () => {
        jasmine.clock().install();
        try {
            const server = new SocketChannelServer({ timeout: 10 });
            const client1 = new MockClientSocket(server);
            client1.open();

            jasmine.clock().tick(11);
            expect(client1.lastMessage?.ping).toBe(true);
            client1.disconnect();
        } finally {
            jasmine.clock().uninstall();
        }
    });

    it('does not disconnect a client if it replies with pong', () => {
        jasmine.clock().install();
        try {
            const server = new SocketChannelServer({ timeout: 10 });
            const client1 = new MockClientSocket(server);
            const client1Uuid = client1.open()!;

            jasmine.clock().tick(11);
            expect(client1.lastMessage?.ping).toBe(true);

            client1.sendMessage({ pong: true });
            jasmine.clock().tick(11);

            expect([...server.clients]).toEqual([client1Uuid]);
            client1.disconnect();
        } finally {
            jasmine.clock().uninstall();
        }
    });

    it('disconnects and terminates a client that does not reply in time', async () => {
        jasmine.clock().install();
        try {
            const server = new SocketChannelServer({ timeout: 10 });
            const client1 = new MockClientSocket(server);
            const client1Uuid = client1.open()!;

            const disconnectPromise = firstValueFrom(server.clientDisconnect.pipe(take(1)));
            jasmine.clock().tick(25);

            expect(await disconnectPromise).toEqual(client1Uuid);
            expect(client1.terminated).toBeTrue();
        } finally {
            jasmine.clock().uninstall();
        }
    });

    it('replies to client pings with pong', () => {
        const server = new SocketChannelServer({ timeout: 30_000 });
        const client1 = new MockClientSocket(server);
        client1.open();

        client1.sendMessage({ ping: true });
        expect(client1.lastMessage?.pong).toBe(true);
        client1.disconnect();
    });

    it('round-trips JSON messages over a live Bun.serve WebSocket connection', async () => {
        const channel = new SocketChannelServer({ timeout: 30_000, warn: () => {} });
        const bunServer = serveBun<NovaWebSocketData>({
            port: 0,
            hostname: '127.0.0.1',
            fetch(req, server) {
                if (req.headers.get('upgrade')?.toLowerCase() === 'websocket') {
                    const playerToken = extractPlayerTokenFromUrl(req.url);
                    if (server.upgrade(req, { data: { playerToken } })) {
                        return undefined;
                    }
                }
                return new Response('Not found', { status: 404 });
            },
            websocket: channel.websocketHandler,
        });

        try {
            const connectPromise = firstValueFrom(channel.clientConnect.pipe(take(1)));
            const clientWs = new WebSocket(`ws://127.0.0.1:${bunServer.port}/?playerToken=live-bun-ws`);
            await new Promise<void>((resolve, reject) => {
                clientWs.addEventListener('open', () => resolve(), { once: true });
                clientWs.addEventListener('error', () => reject(new Error('WS open failed')), { once: true });
            });

            const peerId = await connectPromise;
            expect(channel.getPlayerToken(peerId)).toBe('live-bun-ws');

            const serverRecv = firstValueFrom(channel.message.pipe(take(1)));
            clientWs.send(JSON.stringify({ message: { hello: 'bun' } }));
            const fromClient = await serverRecv;
            expect(fromClient.source).toBe(peerId);
            expect(fromClient.message).toEqual({ hello: 'bun' });

            const clientRecv = new Promise<string>((resolve) => {
                clientWs.addEventListener('message', ev => resolve(String(ev.data)), { once: true });
            });
            channel.send(peerId, { reply: 'world' });
            expect(JSON.parse(await clientRecv)).toEqual({ message: { reply: 'world' } });

            const disconnectPromise = firstValueFrom(channel.clientDisconnect.pipe(take(1)));
            clientWs.close();
            expect(await disconnectPromise).toBe(peerId);
        } finally {
            bunServer.stop(true);
        }
    });

    it('sheds droppable delta frames above soft backpressure without corrupting binary session aliases', () => {
        const server = new SocketChannelServer({
            timeout: 30_000,
            warn: () => {},
            softBackpressureBytes: 1_000,
            hardBackpressureBytes: 4_000,
            maxConsecutiveBackpressureDrops: 5,
        });
        expect(server.websocketHandler.backpressureLimit).toBe(4_000);
        expect(WS_HARD_BACKPRESSURE_BYTES).toBe(1024 * 1024);

        const client = new MockClientSocket(server);
        const id = client.open()!;

        const makeDeltaMsg = (entityId: string, x: number) => ({
            type: MessageType.message,
            source: 'server',
            message: {
                room: 'ffa_mega:nova:130',
                message: {
                    sentAt: 1_000,
                    delta: [[entityId, {
                        componentStates: [['MovementState', {
                            position: { x, y: 0 },
                            velocity: { x: 10, y: 0 },
                            rotation: { angle: 0 },
                            turning: 0,
                            turnBack: false,
                            accelerating: 1,
                        }]],
                    }]],
                },
            },
        });

        // Establish initial binary session alias.
        expect(server.send(id, makeDeltaMsg('ship-initial', 10))).toBeTrue();
        expect(client.rawFramesSent.length).toBe(1);

        // Cross soft backpressure watermark: droppable delta with brand-new entity UUID
        // must be dropped BEFORE encoding so txAliases is never desynced.
        client.bufferedAmount = 1_500;
        expect(server.send(id, makeDeltaMsg('ship-dropped-while-bp', 20))).toBeFalse();
        expect(client.rawFramesSent.length).toBe(1);
        expect(server.getStats().droppedBackpressure).toBe(1);

        // Non-droppable control/state frames still pass under soft backpressure.
        expect(server.send(id, {
            type: MessageType.message,
            source: 'server',
            message: {
                room: 'ffa_mega:nova:130',
                message: { sentAt: 1_016, remove: ['old-ship'] },
            },
        })).toBeTrue();
        expect(client.rawFramesSent.length).toBe(2);

        // Non-MovementState deltas (PlayerStateComponent, Shield, removeComponents)
        // MUST NOT be shed above softBackpressureBytes.
        expect(server.send(id, {
            type: MessageType.message,
            source: 'server',
            message: {
                room: 'ffa_mega:nova:130',
                message: {
                    sentAt: 1_020,
                    delta: [['ship-initial', {
                        componentDeltas: [['PlayerStateComponent', [{ op: 'replace', path: ['credits'], value: 5000 }]]],
                    }]],
                },
            },
        })).toBeTrue();
        expect(server.send(id, {
            type: MessageType.message,
            source: 'server',
            message: {
                room: 'ffa_mega:nova:130',
                message: {
                    sentAt: 1_024,
                    delta: [['ship-initial', {
                        componentStates: [['Shield', { current: 50, max: 100, recharge: 2 }]],
                    }]],
                },
            },
        })).toBeTrue();
        expect(server.send(id, {
            type: MessageType.message,
            source: 'server',
            message: {
                room: 'ffa_mega:nova:130',
                message: {
                    sentAt: 1_028,
                    delta: [['ship-initial', {
                        componentStates: [['MovementState', {
                            position: { x: 25, y: 0 },
                            velocity: { x: 10, y: 0 },
                            rotation: { angle: 0 },
                            turning: 0,
                            turnBack: false,
                            accelerating: 1,
                        }]],
                        removeComponents: ['DisabledComponent'],
                    }]],
                },
            },
        })).toBeTrue();
        expect(client.rawFramesSent.length).toBe(5);
        expect(server.getStats().droppedBackpressure).toBe(1);

        // Once socket drains, subsequent binary deltas with new entity UUIDs decode cleanly!
        client.bufferedAmount = 0;
        server.handleDrain(client);
        expect(server.send(id, makeDeltaMsg('ship-after-drain', 30))).toBeTrue();
        expect(client.rawFramesSent.length).toBe(6);
        const decoded = client.lastMessage?.message as {
            message?: { message?: { delta?: Array<[string, unknown]> } };
        };
        expect(decoded?.message?.message?.delta?.[0]?.[0]).toBe('ship-after-drain');
        client.disconnect();
    });

    it('evicts slow or wedged clients on hard backpressure, sustained drops, or send() === 0 without hurting healthy peers', () => {
        const server = new SocketChannelServer({
            timeout: 30_000,
            warn: () => {},
            softBackpressureBytes: 1_000,
            hardBackpressureBytes: 2_000,
            maxConsecutiveBackpressureDrops: 3,
        });
        const healthy = new MockClientSocket(server);
        const slowHard = new MockClientSocket(server);
        const slowSustained = new MockClientSocket(server);
        const failedSend = new MockClientSocket(server);

        const healthyId = healthy.open()!;
        const slowHardId = slowHard.open()!;
        const slowSustainedId = slowSustained.open()!;
        const failedSendId = failedSend.open()!;

        const deltaPayload = {
            type: MessageType.message,
            source: 'server',
            message: {
                room: 'ffa_mega:nova:130',
                message: {
                    sentAt: 2_000,
                    delta: [['ship-1', {
                        componentStates: [['MovementState', {
                            position: { x: 10, y: 20 },
                            velocity: { x: 1, y: 2 },
                            rotation: { angle: 0 },
                            turning: 0,
                            turnBack: false,
                            accelerating: 1,
                        }]],
                    }]],
                },
            },
        };

        // 1. Hard backpressure eviction
        slowHard.bufferedAmount = 2_500;
        expect(server.send(slowHardId, deltaPayload)).toBeFalse();
        expect(server.hasClient(slowHardId)).toBeFalse();
        expect(slowHard.closeCalls[0]?.code).toBe(BACKPRESSURE_CLOSE_CODE);

        // 2. Consecutive soft backpressure drop eviction
        slowSustained.bufferedAmount = 1_200;
        expect(server.send(slowSustainedId, deltaPayload)).toBeFalse();
        expect(server.send(slowSustainedId, deltaPayload)).toBeFalse();
        expect(server.hasClient(slowSustainedId)).toBeTrue();
        expect(server.send(slowSustainedId, deltaPayload)).toBeFalse();
        expect(server.hasClient(slowSustainedId)).toBeFalse();
        expect(slowSustained.closeCalls[0]?.code).toBe(BACKPRESSURE_CLOSE_CODE);

        // 3. send() returning 0 (Bun frame drop) evicts to prevent binary session desync
        failedSend.nextSendReturn = 0;
        expect(server.send(failedSendId, deltaPayload)).toBeFalse();
        expect(server.hasClient(failedSendId)).toBeFalse();
        expect(failedSend.closeCalls[0]?.code).toBe(BACKPRESSURE_CLOSE_CODE);

        // Healthy peer stays completely unaffected
        expect(server.hasClient(healthyId)).toBeTrue();
        expect(server.send(healthyId, { ok: true })).toBeTrue();
        expect(healthy.lastMessage?.message).toEqual({ ok: true });
        expect(server.getStats().evictedBackpressure).toBe(3);

        healthy.disconnect();
    });

    it('does not evict healthy clients on send() === -1 below softBackpressureBytes, but evicts when buffered >= softBackpressureBytes', () => {
        const server = new SocketChannelServer({
            timeout: 30_000,
            warn: () => {},
            softBackpressureBytes: 256 * 1024,
            hardBackpressureBytes: 1024 * 1024,
            maxConsecutiveBackpressureDrops: 3,
        });
        const lowBufClient = new MockClientSocket(server);
        const highBufClient = new MockClientSocket(server);
        const lowId = lowBufClient.open()!;
        const highId = highBufClient.open()!;

        // Non-droppable frame so it goes through socket.send() and triggers sendResult === -1.
        const controlMsg = { type: MessageType.message, source: 'server', message: { room: 'r', message: { remove: ['a'] } } };

        lowBufClient.bufferedAmount = 16 * 1024;
        lowBufClient.nextSendReturn = -1;
        for (let i = 0; i < 10; i++) {
            expect(server.send(lowId, controlMsg)).toBeTrue();
        }
        expect(server.hasClient(lowId)).toBeTrue();
        expect(lowBufClient.closeCalls.length).toBe(0);

        highBufClient.bufferedAmount = 300 * 1024;
        highBufClient.nextSendReturn = -1;
        expect(server.send(highId, controlMsg)).toBeTrue();
        expect(server.send(highId, controlMsg)).toBeTrue();
        expect(server.hasClient(highId)).toBeTrue();
        expect(server.send(highId, controlMsg)).toBeFalse();
        expect(server.hasClient(highId)).toBeFalse();
        expect(highBufClient.closeCalls[0]?.code).toBe(BACKPRESSURE_CLOSE_CODE);

        lowBufClient.disconnect();
    });

    it('drops steady-state rate-limited binary frames safely but evicts session-mutating rate-limited or oversized binary frames', () => {
        const makeClientBinaryFrame = (
            txSession: BinaryPacketSession,
            entityId: string,
            seq: number,
        ): Uint8Array => {
            const wire: SocketMessage = {
                message: {
                    type: MessageType.message,
                    destination: 'server',
                    message: {
                        room: 'ffa_mega:nova:130',
                        message: {
                            sentAt: 1_000 + seq * 16,
                            inputs: [[entityId, [{
                                seq,
                                dtMs: 16.666666666666668,
                                accelerating: 1,
                                turning: 0,
                                turnBack: false,
                                turnTo: null,
                            }]]],
                        },
                    },
                },
            };
            const bin = tryEncodeFastBinaryPacket(wire, txSession);
            if (!bin) {
                throw new Error('Expected fast binary encoding for client inputs');
            }
            return bin;
        };

        // (a) Steady-state (non-mutating) rate-limited binary frames are dropped cleanly
        // without corrupting subsequent binary frames after token refill.
        const serverA = new SocketChannelServer({
            timeout: 30_000,
            warn: () => {},
            maxInboundMessagesPerSecond: 100,
            inboundRateBurst: 2,
        });
        const steadyClient = new MockClientSocket(serverA);
        const steadyId = steadyClient.open()!;
        const txA = new BinaryPacketSession();
        const receivedSeqs: number[] = [];
        const subA = serverA.message.subscribe(ev => {
            if (ev.source !== steadyId) return;
            const m = ev.message as { message?: { message?: { inputs?: Array<[string, Array<{ seq: number }>]> } } };
            const seq = m?.message?.message?.inputs?.[0]?.[1]?.[0]?.seq;
            if (typeof seq === 'number') receivedSeqs.push(seq);
        });
        try {
            const f1 = makeClientBinaryFrame(txA, 'ship-steady', 1);
            expect(binaryPacketMutatesSession(f1)).toBeTrue();
            const f2 = makeClientBinaryFrame(txA, 'ship-steady', 2);
            expect(binaryPacketMutatesSession(f2)).toBeFalse();
            const f3 = makeClientBinaryFrame(txA, 'ship-steady', 3);
            expect(binaryPacketMutatesSession(f3)).toBeFalse();

            // First 2 consume burst; 3rd is rate-limited & non-mutating -> dropped cleanly.
            serverA.handleMessage(steadyClient, f1);
            serverA.handleMessage(steadyClient, f2);
            serverA.handleMessage(steadyClient, f3);
            expect(serverA.hasClient(steadyId)).toBeTrue();
            expect(receivedSeqs).toEqual([1, 2]);
            expect(serverA.getStats().droppedRateLimit).toBe(1);

            // Simulate refill by advancing Date.now() via mock or waiting 20ms, then send f4.
            const origNow = Date.now;
            Date.now = () => origNow() + 50;
            try {
                const f4 = makeClientBinaryFrame(txA, 'ship-steady', 4);
                expect(binaryPacketMutatesSession(f4)).toBeFalse();
                serverA.handleMessage(steadyClient, f4);
            } finally {
                Date.now = origNow;
            }
            expect(serverA.hasClient(steadyId)).toBeTrue();
            expect(receivedSeqs).toEqual([1, 2, 4]);
        } finally {
            subA.unsubscribe();
            steadyClient.disconnect();
        }

        // (b) Rate-limited binary frame that mutates rxStrings (newCount > 0) evicts client.
        const serverB = new SocketChannelServer({
            timeout: 30_000,
            warn: () => {},
            maxInboundMessagesPerSecond: 1,
            inboundRateBurst: 1,
        });
        const mutClient = new MockClientSocket(serverB);
        const mutId = mutClient.open()!;
        const txB = new BinaryPacketSession();
        const b1 = makeClientBinaryFrame(txB, 'ship-b1', 1);
        const b2 = makeClientBinaryFrame(txB, 'ship-b2-new-alias', 2);
        expect(binaryPacketMutatesSession(b2)).toBeTrue();

        serverB.handleMessage(mutClient, b1);
        expect(serverB.hasClient(mutId)).toBeTrue();
        serverB.handleMessage(mutClient, b2);
        expect(serverB.hasClient(mutId)).toBeFalse();
        expect(mutClient.closeCalls[0]?.code).toBe(BACKPRESSURE_CLOSE_CODE);
        expect(serverB.getStats().droppedRateLimit).toBe(1);

        // (c) Oversized binary frame that mutates rxStrings evicts immediately.
        const serverC = new SocketChannelServer({
            timeout: 30_000,
            warn: () => {},
            maxPayloadBytes: 16,
            maxMalformedFrames: 10,
        });
        const bigClient = new MockClientSocket(serverC);
        const bigId = bigClient.open()!;
        const txC = new BinaryPacketSession();
        const oversizedMutating = makeClientBinaryFrame(txC, 'ship-oversized-mutating-alias', 1);
        expect(oversizedMutating.byteLength).toBeGreaterThan(16);
        expect(binaryPacketMutatesSession(oversizedMutating)).toBeTrue();

        serverC.handleMessage(bigClient, oversizedMutating);
        expect(serverC.hasClient(bigId)).toBeFalse();
        expect(bigClient.closeCalls[0]?.code).toBe(BACKPRESSURE_CLOSE_CODE);
        expect(serverC.getStats().evictedMalformed).toBe(1);
    });

    it('rejects oversized payloads, rate-limits inbound floods, and evicts clients spamming malformed frames', () => {
        const server = new SocketChannelServer({
            timeout: 30_000,
            warn: () => {},
            maxPayloadBytes: 64,
            maxMalformedFrames: 3,
            maxInboundMessagesPerSecond: 10,
            inboundRateBurst: 4,
        });
        const badClient = new MockClientSocket(server);
        const floodClient = new MockClientSocket(server);
        const badId = badClient.open()!;
        const floodId = floodClient.open()!;

        // Malformed frames (invalid JSON, oversized payload, truncated binary packet)
        server.handleMessage(badClient, '{not-json');
        server.handleMessage(badClient, JSON.stringify({ message: 'x'.repeat(128) }));
        expect(server.hasClient(badId)).toBeTrue();
        server.handleMessage(badClient, new Uint8Array([0x4e, 0x02, 0xff]));
        expect(server.hasClient(badId)).toBeFalse();
        expect(badClient.closeCalls[0]?.code).toBe(BACKPRESSURE_CLOSE_CODE);
        expect(server.getStats().evictedMalformed).toBe(1);
        expect(server.getStats().droppedMalformed).toBe(3);

        // Rapid-fire inbound flood drops excess messages beyond burst without crashing
        let received = 0;
        const sub = server.message.subscribe(ev => {
            if (ev.source === floodId) received++;
        });
        try {
            for (let i = 0; i < 10; i++) {
                floodClient.sendMessage({ message: { seq: i } });
            }
            expect(received).toBe(4);
            expect(server.getStats().droppedRateLimit).toBe(6);
            expect(server.hasClient(floodId)).toBeTrue();
        } finally {
            sub.unsubscribe();
            floodClient.disconnect();
        }
    });
});
