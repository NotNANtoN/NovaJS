import 'jasmine';
import { BehaviorSubject, Subject } from 'rxjs';
import { ChannelServer, MessageWithSourceType } from './Channel';
import { CommunicatorMessage, MessageType } from './CommunicatorMessage';
import { CommunicatorServer } from './CommunicatorServer';

class MockChannelServer implements ChannelServer {
    readonly message = new Subject<MessageWithSourceType<unknown>>();
    readonly clientConnect = new Subject<string>();
    readonly clientDisconnect = new Subject<string>();
    readonly connected = new BehaviorSubject(true);
    readonly sent: Array<{ destination: string; message: unknown }> = [];
    readonly activeClients = new Set<string>();
    clientsGetterCalls = 0;

    get clients(): Set<string> {
        this.clientsGetterCalls++;
        return new Set(this.activeClients);
    }

    hasClient(clientId: string): boolean {
        return this.activeClients.has(clientId);
    }

    send(destination: string, message: unknown): void {
        this.sent.push({ destination, message });
    }

    connect(clientId: string): void {
        this.activeClients.add(clientId);
        this.clientConnect.next(clientId);
    }

    disconnect(clientId: string): void {
        this.activeClients.delete(clientId);
        this.clientDisconnect.next(clientId);
    }
}

describe('CommunicatorServer security & hot-path', () => {
    it('blocks client-to-client relay and client-originated broadcasts', () => {
        const channel = new MockChannelServer();
        const server = new CommunicatorServer(channel);
        const serverInbox: Array<{ source: string; message: unknown }> = [];
        server.messages.subscribe(m => serverInbox.push(m));

        channel.connect('alice');
        channel.connect('bob');
        channel.sent.length = 0;

        // 1. Direct client-to-client relay attempt MUST be dropped (neither forwarded nor delivered to server).
        channel.message.next({
            source: 'alice',
            message: CommunicatorMessage.encode({
                type: MessageType.message,
                destination: 'bob',
                message: { forged: 'direct' },
            }),
        });
        expect(channel.sent).toEqual([]);
        expect(serverInbox).toEqual([]);

        // 2. Client-originated broadcast (no destination) delivers ONLY to server, never forwards to bob.
        channel.message.next({
            source: 'alice',
            message: CommunicatorMessage.encode({
                type: MessageType.message,
                message: { ping: 'broadcast' },
            }),
        });
        expect(channel.sent).toEqual([]);
        expect(serverInbox).toEqual([{ source: 'alice', message: { ping: 'broadcast' } }]);

        // 3. Destination Set containing both server and bob delivers ONLY to server, never forwards to bob.
        channel.message.next({
            source: 'alice',
            message: CommunicatorMessage.encode({
                type: MessageType.message,
                destination: new Set(['server', 'bob']),
                message: { room: 'story:nova:128', message: 'hi' },
            }),
        });
        expect(channel.sent).toEqual([]);
        expect(serverInbox.length).toBe(2);
    });

    it('never broadcasts server-wide global peer lists to clients on join or leave', () => {
        const channel = new MockChannelServer();
        new CommunicatorServer(channel);

        channel.connect('alice');
        channel.connect('bob');
        channel.disconnect('bob');

        const peerListMessages = channel.sent.filter(
            entry => (entry.message as { type?: MessageType })?.type === MessageType.peers,
        );
        expect(peerListMessages).toEqual([]);
    });

    it('uses channel.hasClient on hot sendMessage path instead of allocating channel.clients Set', () => {
        const channel = new MockChannelServer();
        const server = new CommunicatorServer(channel);
        channel.connect('alice');
        channel.connect('bob');

        const baselineGetterCalls = channel.clientsGetterCalls;
        channel.sent.length = 0;

        server.sendMessage({ tick: 1 }, 'alice');
        server.sendMessage({ tick: 2 }, new Set(['alice', 'bob']));

        expect(channel.clientsGetterCalls).toBe(baselineGetterCalls);
        expect(channel.sent.length).toBe(3);
    });

    it('rejects malformed MessageType.message envelopes with non-string source', () => {
        const channel = new MockChannelServer();
        const server = new CommunicatorServer(channel);
        const serverInbox: Array<{ source: string; message: unknown }> = [];
        server.messages.subscribe(m => serverInbox.push(m));
        const warnSpy = spyOn(console, 'warn');

        channel.connect('alice');
        channel.message.next({
            source: 'alice',
            message: {
                type: MessageType.message,
                source: 12345,
                destination: 'server',
                message: { forged: true },
            },
        });

        expect(serverInbox).toEqual([]);
        expect(warnSpy).toHaveBeenCalled();
    });
});
