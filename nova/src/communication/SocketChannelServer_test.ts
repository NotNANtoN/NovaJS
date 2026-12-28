import { isLeft } from 'nova_ecs/either';
import 'jasmine';
import { firstValueFrom, Subject } from 'rxjs';
import { take } from 'rxjs/operators';
import { serveBun } from '../server/bun_runtime';
import {
    extractPlayerTokenFromUrl,
    NovaWebSocketData,
    ServerWebSocketLike,
    SocketChannelServer,
} from './SocketChannelServer';
import { SocketMessage } from './SocketMessage';

class MockClientSocket implements ServerWebSocketLike {
    readyState = 1; // OPEN
    readonly data: NovaWebSocketData;
    readonly messagesFromServer = new Subject<SocketMessage>();
    readonly closeCalls: Array<{ code?: number; reason?: string }> = [];
    terminated = false;
    lastMessage?: SocketMessage;

    constructor(
        private readonly server: SocketChannelServer,
        playerToken?: string,
    ) {
        this.data = { playerToken };
    }

    send(data: string | ArrayBufferView | ArrayBuffer): void {
        const text = typeof data === 'string'
            ? data
            : Buffer.from(
                ArrayBuffer.isView(data)
                    ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
                    : new Uint8Array(data),
            ).toString('utf8');
        const socketMessage = SocketMessage.decode(JSON.parse(text) as unknown);
        if (isLeft(socketMessage)) {
            throw new Error(`Failed to parse SocketMessage: ${text}`);
        }
        this.messagesFromServer.next(socketMessage.right);
        this.lastMessage = socketMessage.right;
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
});
