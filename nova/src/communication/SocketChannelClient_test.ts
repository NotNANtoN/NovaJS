import { isLeft } from 'nova_ecs/either';
import { SocketChannelClient } from "./SocketChannelClient";
import { SocketMessage } from "./SocketMessage";
import { take } from "rxjs/operators";
import { Callbacks, On, trackOn } from "./test_utils";

describe("SocketChannelClient", function() {
    let webSocket: jasmine.SpyObj<WebSocket>;
    let warn: jasmine.Spy<(m: string) => void>;
    let callbacks: Callbacks;
    let clock: jasmine.Clock;

    beforeEach(() => {
        clock = jasmine.clock();
        clock.install();

        webSocket = jasmine.createSpyObj<WebSocket>("webSocketSpy",
            ["addEventListener", "send", "close", "removeEventListener"], {
            CONNECTING: 0,
            OPEN: 1,
            CLOSING: 2,
            CLOSED: 3,
            readyState: 1, // OPEN
        });
        warn = jasmine.createSpy<(m: string) => void>("mockWarn");

        let on: On;
        [callbacks, on] = trackOn();
        webSocket.addEventListener.and.callFake(on);
    });
    afterEach(() => {
        clock.uninstall();
    });

    it("can be instantiated", () => {
        const client = new SocketChannelClient({ webSocket, warn });
    });

    it("binds a listener to 'message'", () => {
        const client = new SocketChannelClient({ webSocket, warn });
        expect(webSocket.addEventListener).toHaveBeenCalledTimes(4);
        expect(webSocket.addEventListener).toHaveBeenCalledWith('message', jasmine.any(Function));
    });

    it('flushes queued messages as soon as the socket opens', () => {
        const state = Object.getOwnPropertyDescriptor(webSocket, 'readyState')!.get as jasmine.Spy;
        state.and.returnValue(webSocket.CONNECTING);
        const client = new SocketChannelClient({ webSocket, warn });
        client.send({ hello: 'room' });
        expect(webSocket.send).not.toHaveBeenCalled();
        state.and.returnValue(webSocket.OPEN);
        callbacks.open[0]({} as Event);
        expect(webSocket.send).toHaveBeenCalledTimes(1);
        expect(JSON.parse(webSocket.send.calls.mostRecent().args[0] as string))
            .toEqual({ message: { hello: 'room' } });
    });

    it('drops messages queued for a lost session instead of replaying them', () => {
        const state = Object.getOwnPropertyDescriptor(webSocket, 'readyState')!.get as jasmine.Spy;
        state.and.returnValue(webSocket.CONNECTING);
        const client = new SocketChannelClient({ webSocket, warn });
        client.send({ stale: 'movement' });
        callbacks.close[0]({} as Event);
        state.and.returnValue(webSocket.OPEN);
        callbacks.open[0]({} as Event);
        expect(webSocket.send).not.toHaveBeenCalledWith(
            jasmine.stringMatching('stale'));
    });

    it('marks an unexpected socket close disconnected immediately', () => {
        const client = new SocketChannelClient({ webSocket, warn });
        client.connected.next(true);
        callbacks.close[0]({} as Event);
        expect(client.connected.value).toBeFalse();
    });

    it('does not throw on malformed JSON', () => {
        new SocketChannelClient({ webSocket, warn });
        expect(() => callbacks.message[0]({ data: '{' } as MessageEvent)).not.toThrow();
        expect(warn).toHaveBeenCalledWith(jasmine.stringMatching('invalid JSON'));
    });

    it('does not reconnect after an explicit disconnect', () => {
        const factory = jasmine.createSpy('factory').and.returnValue(webSocket);
        const client = new SocketChannelClient({ webSocket, warn, timeout: 10, webSocketFactory: factory });
        client.disconnect();
        clock.tick(1000);
        expect(factory).not.toHaveBeenCalled();
    });

    it("warns if it can't decode a received message", async () => {
        const client = new SocketChannelClient({ webSocket, warn });
        let sendMessage = callbacks["message"][0];
        expect(sendMessage).toBeTruthy();

        const badMessage = "foobar";
        const messageEvent = {
            type: "testMessage",
            data: JSON.stringify(badMessage)
        } as MessageEvent<string>;

        let warnPromise = new Promise((resolve) => {
            warn.and.callFake(resolve);
        });
        sendMessage(messageEvent);
        await warnPromise;

        expect(warn).toHaveBeenCalled();
        expect(warn.calls.mostRecent().args[0])
            .toMatch("Failed to deserialize");
    });

    it("warns if the message has no body", async () => {
        const client = new SocketChannelClient({ webSocket, warn });
        let sendMessage = callbacks["message"][0];
        expect(sendMessage).toBeTruthy();

        const badMessage = { foo: 'bar' };
        const messageEvent = {
            type: "testMessage",
            data: JSON.stringify(badMessage)
        } as MessageEvent<string>;

        let warnPromise = new Promise((resolve) => {
            warn.and.callFake(resolve);
        });
        sendMessage(messageEvent);
        await warnPromise;

        expect(warn).toHaveBeenCalled();
        expect(warn.calls.mostRecent().args[0])
            .toMatch("Message had no body");
    });


    it("emits when it receives a valid message", async () => {
        const client = new SocketChannelClient({ webSocket, warn });
        let sendMessage = callbacks["message"][0];
        expect(sendMessage).toBeTruthy();

        const testMessage = {
            foo: 'foo message',
            bar: 'bar message',
        };

        const message = SocketMessage.encode({ message: testMessage });
        const messageEvent = {
            type: "testMessage",
            data: JSON.stringify(message)
        } as MessageEvent<string>;

        const messagePromise = client.message.pipe(take(1)).toPromise();
        sendMessage(messageEvent);

        const messageReceived = await messagePromise;
        expect(messageReceived).toEqual(testMessage);
    });

    it("replies to pings", async () => {
        const client = new SocketChannelClient({ webSocket, warn });
        let sendMessage = callbacks["message"][0];
        expect(sendMessage).toBeTruthy();

        const message = SocketMessage.encode({ ping: true });
        const messageEvent = {
            type: "testMessage",
            data: JSON.stringify(message),
        } as MessageEvent<string>;

        const pongPromise = new Promise<unknown>((resolve) => {
            webSocket.send.and.callFake(resolve);
        });

        sendMessage(messageEvent);
        const pong = await pongPromise;
        const pongMessage = SocketMessage.decode(JSON.parse(pong as string) as unknown);
        if (isLeft(pongMessage)) {
            throw new Error("pongPromise was not a SocketMessage");
        }
        expect(pongMessage.right.pong).toBe(true);
    });

    it("sends a ping if it hasn't heard from the server", async () => {
        const client = new SocketChannelClient({
            webSocket,
            warn,
            timeout: 10,
        });

        clock.mockDate(new Date(100));

        const pingPromise = new Promise<unknown>((resolve) => {
            webSocket.send.and.callFake(resolve);
        });

        clock.tick(11);
        const ping = await pingPromise;
        const pingMessage = SocketMessage.decode(JSON.parse(ping as string) as unknown);
        if (isLeft(pingMessage)) {
            throw new Error("pingPromise was not a SocketMessage");
        }
        expect(pingMessage.right.ping).toBe(true);

        clock.uninstall();
    });

    it("attempts to reconnect if there is no pong", () => {
        const webSocketFactory = jasmine.createSpy(
            'mockWebSocketFactory', () => webSocket);
        webSocketFactory.and.callThrough();

        const client = new SocketChannelClient({
            webSocket,
            warn,
            timeout: 10,
            webSocketFactory,
            maxPings: 0,
        });

        clock.tick(21);

        expect(webSocket.close).toHaveBeenCalled();
        expect(webSocketFactory).toHaveBeenCalled();

        clock.uninstall();
    });

    it("does not reconnect when closed as superseded (code 4000)", () => {
        const webSocketFactory = jasmine.createSpy(
            'mockWebSocketFactory', () => webSocket);
        webSocketFactory.and.callThrough();

        const client = new SocketChannelClient({
            webSocket,
            warn,
            timeout: 10,
            webSocketFactory,
            playerToken: 'pilot-a',
        });
        expect(client.playerToken).toBe('pilot-a');

        callbacks["close"][0]({ code: 4000 });
        clock.tick(10_000);

        expect(webSocketFactory).not.toHaveBeenCalled();
        expect(client.connected.value).toBeFalse();
    });

    it("updates playerToken and reconnects on setPlayerToken", () => {
        const webSocketFactory = jasmine.createSpy(
            'mockWebSocketFactory', () => webSocket);
        webSocketFactory.and.callThrough();

        const client = new SocketChannelClient({
            webSocket,
            warn,
            timeout: 10,
            webSocketFactory,
            playerToken: 'story-token',
        });

        expect(client.setPlayerToken('story-token')).toBeFalse();
        expect(webSocketFactory).not.toHaveBeenCalled();

        expect(client.setPlayerToken('conquest-token')).toBeTrue();
        expect(client.playerToken).toBe('conquest-token');
        expect(webSocketFactory).toHaveBeenCalledTimes(1);
    });

    it("revives an evicted (code 4000) session when setPlayerToken is called again with the same token", () => {
        const nextSocket = jasmine.createSpyObj<WebSocket>("nextWebSocketSpy",
            ["addEventListener", "send", "close", "removeEventListener"], {
            CONNECTING: 0,
            OPEN: 1,
            CLOSING: 2,
            CLOSED: 3,
            readyState: 1,
        });
        const webSocketFactory = jasmine.createSpy(
            'mockWebSocketFactory', () => nextSocket);
        webSocketFactory.and.callThrough();

        const client = new SocketChannelClient({
            webSocket,
            warn,
            timeout: 10,
            webSocketFactory,
            playerToken: 'pilot-a',
        });

        callbacks["close"][0]({ code: 4000 });
        expect(client.connected.value).toBeFalse();
        expect(webSocketFactory).not.toHaveBeenCalled();

        // Explicit retry with the same token must clear isExplicitlyDisconnected and reconnect.
        expect(client.setPlayerToken('pilot-a')).toBeTrue();
        expect(webSocketFactory).toHaveBeenCalledTimes(1);
    });

    it("clears queued messages and emits connected=false when reconnecting with a new token", () => {
        const state = Object.getOwnPropertyDescriptor(webSocket, 'readyState')!.get as jasmine.Spy;
        state.and.returnValue(webSocket.CONNECTING);

        let nextCallbacks: Callbacks;
        let nextOn: On;
        [nextCallbacks, nextOn] = trackOn();
        const nextSocket = jasmine.createSpyObj<WebSocket>("nextWebSocketSpy",
            ["addEventListener", "send", "close", "removeEventListener"], {
            CONNECTING: 0,
            OPEN: 1,
            CLOSING: 2,
            CLOSED: 3,
            readyState: 1,
        });
        nextSocket.addEventListener.and.callFake(nextOn);
        const webSocketFactory = jasmine.createSpy(
            'mockWebSocketFactory', () => nextSocket);
        webSocketFactory.and.callThrough();

        const client = new SocketChannelClient({
            webSocket,
            warn,
            timeout: 10,
            webSocketFactory,
            playerToken: 'story-token',
        });
        client.connected.next(true);
        client.send({ staleRealm: 'story-only' });

        const transitions: boolean[] = [];
        client.connected.subscribe(value => transitions.push(value));

        expect(client.setPlayerToken('conquest-token')).toBeTrue();
        expect(client.connected.value).toBeFalse();
        expect(transitions).toContain(false);

        nextCallbacks.open[0]({} as Event);
        expect(nextSocket.send).not.toHaveBeenCalledWith(
            jasmine.stringMatching('staleRealm'));
    });
});
