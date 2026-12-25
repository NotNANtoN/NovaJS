import 'jasmine';
import { EventEmitter } from 'node:events';
import type http from 'node:http';
import type { WebSocket, WebSocketServer } from 'ws';
import { SUPERSEDED_SESSION_CLOSE_CODE } from './Channel';
import { SocketChannelServer } from './SocketChannelServer';

class MockWsSocket extends EventEmitter {
    readyState = 1; // OPEN
    readonly closeCalls: Array<{ code?: number; reason?: string }> = [];
    terminated = false;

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
        const wss = new EventEmitter();
        const server = new SocketChannelServer({
            wss: wss as unknown as WebSocketServer,
            timeout: 30_000,
            warn: () => {},
        });

        const events: string[] = [];
        server.clientConnect.subscribe(id => events.push(`connect:${id}`));
        server.clientDisconnect.subscribe(id => events.push(`disconnect:${id}`));

        const ws1 = new MockWsSocket();
        const req1 = {
            url: '/?playerToken=secret-token-dup',
            headers: { host: 'localhost' },
        } as http.IncomingMessage;
        wss.emit('connection', ws1 as unknown as WebSocket, req1);
        expect(server.clients.size).toBe(1);
        const firstId = [...server.clients][0]!;
        expect(server.getPlayerToken(firstId)).toBe('secret-token-dup');

        const ws2 = new MockWsSocket();
        const req2 = {
            url: '/?playerToken=secret-token-dup',
            headers: { host: 'localhost' },
        } as http.IncomingMessage;
        wss.emit('connection', ws2 as unknown as WebSocket, req2);

        expect(ws1.closeCalls).toEqual([{
            code: SUPERSEDED_SESSION_CLOSE_CODE,
            reason: 'Superseded by newer session',
        }]);
        expect(server.clients.size).toBe(1);
        const secondId = [...server.clients][0]!;
        expect(secondId).not.toBe(firstId);
        expect(server.getPlayerToken(secondId)).toBe('secret-token-dup');
        expect(events).toEqual([
            `connect:${firstId}`,
            `disconnect:${firstId}`,
            `connect:${secondId}`,
        ]);

        // Trigger close on ws2 so its keepalive timer is cleared cleanly.
        ws2.emit('close');
        expect(server.clients.size).toBe(0);
    });

    it('absorbs socket error events emitted while closing an evicted session', () => {
        const wss = new EventEmitter();
        const server = new SocketChannelServer({
            wss: wss as unknown as WebSocketServer,
            timeout: 30_000,
            warn: () => {},
        });

        const ws1 = new MockWsSocket();
        ws1.close = function(code?: number, reason?: string) {
            this.closeCalls.push({ code, reason });
            this.readyState = 3;
            this.emit('error', new Error('EPIPE during evicted socket teardown'));
        };
        const req1 = {
            url: '/?playerToken=secret-token-err',
            headers: { host: 'localhost' },
        } as http.IncomingMessage;
        wss.emit('connection', ws1 as unknown as WebSocket, req1);

        const ws2 = new MockWsSocket();
        const req2 = {
            url: '/?playerToken=secret-token-err',
            headers: { host: 'localhost' },
        } as http.IncomingMessage;
        expect(() => {
            wss.emit('connection', ws2 as unknown as WebSocket, req2);
        }).not.toThrow();

        expect(server.clients.size).toBe(1);
        ws2.emit('close');
        expect(server.clients.size).toBe(0);
    });

    it('ignores incoming sockets already in CLOSING or CLOSED state without throwing, leaking, or evicting live sessions', () => {
        const wss = new EventEmitter();
        const warn = jasmine.createSpy('warn');
        const server = new SocketChannelServer({
            wss: wss as unknown as WebSocketServer,
            timeout: 30_000,
            warn,
        });

        const liveWs = new MockWsSocket();
        const req = {
            url: '/?playerToken=live-pilot-token',
            headers: { host: 'localhost' },
        } as http.IncomingMessage;
        wss.emit('connection', liveWs as unknown as WebSocket, req);
        const liveId = [...server.clients][0]!;
        expect(server.hasClient(liveId)).toBeTrue();

        const closedWs = new MockWsSocket();
        closedWs.readyState = 3; // CLOSED
        expect(() => {
            wss.emit('connection', closedWs as unknown as WebSocket, req);
        }).not.toThrow();

        const closingWs = new MockWsSocket();
        closingWs.readyState = 2; // CLOSING
        expect(() => {
            wss.emit('connection', closingWs as unknown as WebSocket, req);
        }).not.toThrow();

        expect(server.clients.size).toBe(1);
        expect(server.hasClient(liveId)).toBeTrue();
        expect(liveWs.closeCalls).toEqual([]);

        liveWs.emit('close');
        expect(server.hasClient(liveId)).toBeFalse();
    });
});
