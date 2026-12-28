import 'jasmine';
import { SUPERSEDED_SESSION_CLOSE_CODE } from './Channel';
import {
    NovaWebSocketData,
    ServerWebSocketLike,
    SocketChannelServer,
} from './SocketChannelServer';

class MockWsSocket implements ServerWebSocketLike {
    readyState = 1; // OPEN
    readonly data: NovaWebSocketData;
    readonly closeCalls: Array<{ code?: number; reason?: string }> = [];
    terminated = false;

    constructor(playerToken?: string) {
        this.data = { playerToken };
    }

    send() {}

    close(code?: number, reason?: string) {
        this.closeCalls.push({ code, reason });
        this.readyState = 3; // CLOSED
    }

    terminate() {
        this.terminated = true;
        this.readyState = 3; // CLOSED
    }
}

describe('SocketChannelServer duplicate-token session eviction', () => {
    it('evicts an active session with the same playerToken before admitting the replacement connection', () => {
        const server = new SocketChannelServer({
            timeout: 30_000,
            warn: () => {},
        });

        const events: string[] = [];
        server.clientConnect.subscribe(id => events.push(`connect:${id}`));
        server.clientDisconnect.subscribe(id => events.push(`disconnect:${id}`));

        const ws1 = new MockWsSocket('secret-token-dup');
        const firstId = server.handleOpen(ws1)!;
        expect(server.clients.size).toBe(1);
        expect(server.getPlayerToken(firstId)).toBe('secret-token-dup');

        const ws2 = new MockWsSocket('secret-token-dup');
        const secondId = server.handleOpen(ws2)!;

        expect(ws1.closeCalls).toEqual([{
            code: SUPERSEDED_SESSION_CLOSE_CODE,
            reason: 'Superseded by newer session',
        }]);
        expect(server.clients.size).toBe(1);
        expect(secondId).not.toBe(firstId);
        expect(server.getPlayerToken(secondId)).toBe('secret-token-dup');
        expect(events).toEqual([
            `connect:${firstId}`,
            `disconnect:${firstId}`,
            `connect:${secondId}`,
        ]);

        // Trigger close on ws2 so its keepalive timer is cleared cleanly.
        server.handleClose(ws2);
        expect(server.clients.size).toBe(0);
    });

    it('absorbs errors thrown while closing an evicted session', () => {
        const server = new SocketChannelServer({
            timeout: 30_000,
            warn: () => {},
        });

        const ws1 = new MockWsSocket('secret-token-err');
        ws1.close = function(code?: number, reason?: string) {
            this.closeCalls.push({ code, reason });
            this.readyState = 3;
            throw new Error('EPIPE during evicted socket teardown');
        };
        server.handleOpen(ws1);

        const ws2 = new MockWsSocket('secret-token-err');
        expect(() => {
            server.handleOpen(ws2);
        }).not.toThrow();

        expect(ws1.terminated).toBeTrue();
        expect(server.clients.size).toBe(1);
        server.handleClose(ws2);
        expect(server.clients.size).toBe(0);
    });

    it('ignores incoming sockets already in CLOSING or CLOSED state without throwing, leaking, or evicting live sessions', () => {
        const warn = jasmine.createSpy('warn');
        const server = new SocketChannelServer({
            timeout: 30_000,
            warn,
        });

        const liveWs = new MockWsSocket('live-pilot-token');
        const liveId = server.handleOpen(liveWs)!;
        expect(server.hasClient(liveId)).toBeTrue();

        const closedWs = new MockWsSocket('live-pilot-token');
        closedWs.readyState = 3; // CLOSED
        expect(() => {
            server.handleOpen(closedWs);
        }).not.toThrow();

        const closingWs = new MockWsSocket('live-pilot-token');
        closingWs.readyState = 2; // CLOSING
        expect(() => {
            server.handleOpen(closingWs);
        }).not.toThrow();

        expect(server.clients.size).toBe(1);
        expect(server.hasClient(liveId)).toBeTrue();
        expect(liveWs.closeCalls).toEqual([]);

        server.handleClose(liveWs);
        expect(server.hasClient(liveId)).toBeFalse();
    });
});
