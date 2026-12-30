import { isLeft } from 'nova_ecs/either';
import { BehaviorSubject, Subject } from 'rxjs';
import { v4 } from 'uuid';
import {
    BinaryPacketSession,
    binaryPacketMutatesSession,
    decodeFastBinaryPacket,
    isBinaryPacket,
    tryEncodeFastBinaryPacket,
} from './binary_packet';
import { ChannelServer, MessageWithSourceType, SUPERSEDED_SESSION_CLOSE_CODE } from './Channel';
import { MessageType } from './CommunicatorMessage';
import { SocketMessage } from './SocketMessage';

export const WS_MAX_PAYLOAD_BYTES = 4 * 1024 * 1024;
const WS_SOFT_BACKPRESSURE_BYTES = 256 * 1024;
export const WS_HARD_BACKPRESSURE_BYTES = 1 * 1024 * 1024;
const WS_MAX_CONSECUTIVE_BACKPRESSURE_DROPS = 120;
const WS_MAX_INBOUND_MESSAGES_PER_SECOND = 240;
const WS_INBOUND_RATE_BURST = 300;
const WS_MAX_CONSECUTIVE_MALFORMED_FRAMES = 20;
export const BACKPRESSURE_CLOSE_CODE = 1008;
const WS_OPEN = 1;

export interface NovaWebSocketData {
    clientId?: string;
    playerToken?: string;
}

/**
 * Structural subset of Bun's `ServerWebSocket<NovaWebSocketData>` so unit tests
 * can drive `SocketChannelServer` directly without requiring an OS socket.
 */
export interface ServerWebSocketLike {
    readonly readyState: number;
    readonly data: NovaWebSocketData;
    send(data: string | ArrayBufferView | ArrayBuffer, compress?: boolean): unknown;
    getBufferedAmount?(): number;
    close(code?: number, reason?: string): void;
    terminate?(): void;
}

interface SocketChannelServerWebSocketHandler {
    maxPayloadLength: number;
    idleTimeout: number;
    backpressureLimit: number;
    closeOnBackpressureLimit: boolean;
    perMessageDeflate: boolean;
    open: (ws: ServerWebSocketLike) => void;
    message: (ws: ServerWebSocketLike, message: string | Buffer) => void;
    close: (ws: ServerWebSocketLike) => void;
    drain?: (ws: ServerWebSocketLike) => void;
}

interface SocketChannelServerOptions {
    warn?: (m: string) => void;
    timeout?: number;
    maxPayloadBytes?: number;
    softBackpressureBytes?: number;
    hardBackpressureBytes?: number;
    maxConsecutiveBackpressureDrops?: number;
    maxInboundMessagesPerSecond?: number;
    inboundRateBurst?: number;
    maxMalformedFrames?: number;
}

interface SocketChannelServerStats {
    readonly connectedClients: number;
    readonly sentMessages: number;
    readonly sentBytes: number;
    readonly receivedMessages: number;
    readonly receivedBytes: number;
    readonly droppedBackpressure: number;
    readonly evictedBackpressure: number;
    readonly droppedRateLimit: number;
    readonly droppedMalformed: number;
    readonly evictedMalformed: number;
}

interface Client {
    socket: ServerWebSocketLike;
    playerToken?: string;
    keepaliveTimeout?: NodeJS.Timeout;
    sawActivitySinceSchedule: boolean;
    awaitingPong: boolean;
    binarySession: BinaryPacketSession;
    consecutiveBackpressureDrops: number;
    consecutiveMalformedFrames: number;
    rateTokens: number;
    rateUpdatedAt: number;
}

function payloadByteLength(data: string | ArrayBuffer | ArrayBufferView): number {
    if (typeof data === 'string') {
        return Buffer.byteLength(data, 'utf8');
    }
    return data.byteLength;
}

function isMovementOnlyComponentSection(section: unknown): 'empty' | 'movement-only' | 'other' {
    if (section === undefined) {
        return 'empty';
    }
    if (section instanceof Map) {
        if (section.size === 0) {
            return 'empty';
        }
        for (const name of section.keys()) {
            if (name !== 'MovementState') {
                return 'other';
            }
        }
        return 'movement-only';
    }
    if (Array.isArray(section)) {
        if (section.length === 0) {
            return 'empty';
        }
        for (let i = 0; i < section.length; i++) {
            const pair = section[i];
            if (!Array.isArray(pair) || pair.length !== 2 || pair[0] !== 'MovementState') {
                return 'other';
            }
        }
        return 'movement-only';
    }
    return 'other';
}

function isEmptyComponentRemoval(removeComponents: unknown): boolean {
    if (removeComponents === undefined) {
        return true;
    }
    if (removeComponents instanceof Set) {
        return removeComponents.size === 0;
    }
    if (Array.isArray(removeComponents)) {
        return removeComponents.length === 0;
    }
    return false;
}

function isPureMovementEntityDelta(entityDelta: unknown): boolean {
    if (!entityDelta || typeof entityDelta !== 'object' || Array.isArray(entityDelta)) {
        return false;
    }
    const rec = entityDelta as Record<string, unknown>;
    if (!isEmptyComponentRemoval(rec.removeComponents)) {
        return false;
    }
    const statesKind = isMovementOnlyComponentSection(rec.componentStates);
    if (statesKind === 'other') {
        return false;
    }
    const deltasKind = isMovementOnlyComponentSection(rec.componentDeltas);
    if (deltasKind === 'other') {
        return false;
    }
    return statesKind === 'movement-only' || deltasKind === 'movement-only';
}

/**
 * Returns true ONLY for pure, self-healing `MovementState`-only delta updates
 * that can safely be shed before binary encoding when a slow client crosses
 * the soft backpressure watermark. Control frames (`ping`/`pong`/`uuid`/`peers`),
 * room membership updates, full `state`, `remove`, `chat`, `requestState`,
 * `clockProbe`, `clockReply`, `inputs`, `inputAcks`, and any non-`MovementState`
 * component delta (`PlayerState`, `Shield`, `Armor`, `WeaponsState`, removals,
 * etc.) are NEVER shed by the soft watermark.
 */
function isDroppableDeltaSocketMessage(socketMessage: SocketMessage): boolean {
    if (socketMessage.ping || socketMessage.pong) {
        return false;
    }
    const commMsg = socketMessage.message;
    if (!commMsg || typeof commMsg !== 'object') {
        return false;
    }
    const commRecord = commMsg as Record<string, unknown>;
    if (commRecord.type !== MessageType.message) {
        return false;
    }
    const roomMsg = commRecord.message;
    if (!roomMsg || typeof roomMsg !== 'object') {
        return false;
    }
    const roomRecord = roomMsg as Record<string, unknown>;
    if (
        typeof roomRecord.room !== 'string'
        || !('message' in roomRecord)
        || roomRecord.peers !== undefined
        || roomRecord.inRoom !== undefined
        || roomRecord.getPeers !== undefined
    ) {
        return false;
    }
    const inner = roomRecord.message;
    if (!inner || typeof inner !== 'object') {
        return false;
    }
    const msg = inner as Record<string, unknown>;
    if (
        msg.state !== undefined
        || msg.remove !== undefined
        || msg.chat !== undefined
        || msg.requestState !== undefined
        || msg.admins !== undefined
        || msg.peers !== undefined
        || msg.clockProbe !== undefined
        || msg.clockReply !== undefined
        || msg.inputs !== undefined
        || msg.inputAcks !== undefined
    ) {
        return false;
    }

    const delta = msg.delta;
    if (delta instanceof Map) {
        if (delta.size === 0) {
            return false;
        }
        for (const entityDelta of delta.values()) {
            if (!isPureMovementEntityDelta(entityDelta)) {
                return false;
            }
        }
        return true;
    }
    if (Array.isArray(delta)) {
        if (delta.length === 0) {
            return false;
        }
        for (let i = 0; i < delta.length; i++) {
            const pair = delta[i];
            if (!Array.isArray(pair) || pair.length !== 2 || !isPureMovementEntityDelta(pair[1])) {
                return false;
            }
        }
        return true;
    }
    return false;
}

export function extractPlayerTokenFromUrl(rawUrl: string | undefined): string | undefined {
    if (!rawUrl) {
        return undefined;
    }
    try {
        const url = rawUrl.startsWith('http://') || rawUrl.startsWith('https://')
            || rawUrl.startsWith('ws://') || rawUrl.startsWith('wss://')
            ? new URL(rawUrl)
            : new URL(rawUrl, 'http://localhost');
        return url.searchParams.get('playerToken') ?? undefined;
    } catch {
        return undefined;
    }
}

export class SocketChannelServer implements ChannelServer {
    readonly message = new Subject<MessageWithSourceType<unknown>>();
    readonly clientConnect = new Subject<string>();
    readonly clientDisconnect = new Subject<string>();
    readonly connected = new BehaviorSubject(true); // Server is always connected

    private clientMap = new Map<string, Client>();
    private warn: (m: string) => void = console.warn;

    // Send a ping if a packet hasn't been received in this long.
    // If the ping doesn't get back in this much time, disconnect them.
    readonly timeout: number;
    readonly maxPayloadBytes: number;
    readonly softBackpressureBytes: number;
    readonly hardBackpressureBytes: number;
    readonly maxConsecutiveBackpressureDrops: number;
    readonly maxInboundMessagesPerSecond: number;
    readonly inboundRateBurst: number;
    readonly maxMalformedFrames: number;

    private sentMessages = 0;
    private sentBytes = 0;
    private receivedMessages = 0;
    private receivedBytes = 0;
    private droppedBackpressure = 0;
    private evictedBackpressure = 0;
    private droppedRateLimit = 0;
    private droppedMalformed = 0;
    private evictedMalformed = 0;

    /** Native Bun.serve `websocket` handler bound to this channel server. */
    readonly websocketHandler: SocketChannelServerWebSocketHandler;

    constructor({
        warn,
        timeout,
        maxPayloadBytes,
        softBackpressureBytes,
        hardBackpressureBytes,
        maxConsecutiveBackpressureDrops,
        maxInboundMessagesPerSecond,
        inboundRateBurst,
        maxMalformedFrames,
    }: SocketChannelServerOptions = {}) {
        if (warn) {
            this.warn = warn;
        }
        this.timeout = timeout ?? 30_000;
        this.maxPayloadBytes = maxPayloadBytes ?? WS_MAX_PAYLOAD_BYTES;
        this.hardBackpressureBytes = hardBackpressureBytes ?? WS_HARD_BACKPRESSURE_BYTES;
        this.softBackpressureBytes = Math.min(
            softBackpressureBytes ?? WS_SOFT_BACKPRESSURE_BYTES,
            this.hardBackpressureBytes,
        );
        this.maxConsecutiveBackpressureDrops =
            maxConsecutiveBackpressureDrops ?? WS_MAX_CONSECUTIVE_BACKPRESSURE_DROPS;
        this.maxInboundMessagesPerSecond =
            maxInboundMessagesPerSecond ?? WS_MAX_INBOUND_MESSAGES_PER_SECOND;
        this.inboundRateBurst = Math.max(
            1,
            inboundRateBurst ?? WS_INBOUND_RATE_BURST,
        );
        this.maxMalformedFrames = Math.max(
            1,
            maxMalformedFrames ?? WS_MAX_CONSECUTIVE_MALFORMED_FRAMES,
        );
        this.websocketHandler = {
            maxPayloadLength: this.maxPayloadBytes,
            idleTimeout: Math.min(960, Math.max(120, Math.ceil((this.timeout * 3) / 1000))),
            backpressureLimit: this.hardBackpressureBytes,
            closeOnBackpressureLimit: true,
            perMessageDeflate: false,
            open: (ws) => this.handleOpen(ws),
            message: (ws, data) => this.handleMessage(ws, data),
            close: (ws) => this.handleClose(ws),
            drain: (ws) => this.handleDrain(ws),
        };
    }

    get clients() {
        return new Set(this.clientMap.keys());
    }

    hasClient(clientId: string): boolean {
        return this.clientMap.has(clientId);
    }

    getStats(): SocketChannelServerStats {
        return {
            connectedClients: this.clientMap.size,
            sentMessages: this.sentMessages,
            sentBytes: this.sentBytes,
            receivedMessages: this.receivedMessages,
            receivedBytes: this.receivedBytes,
            droppedBackpressure: this.droppedBackpressure,
            evictedBackpressure: this.evictedBackpressure,
            droppedRateLimit: this.droppedRateLimit,
            droppedMalformed: this.droppedMalformed,
            evictedMalformed: this.evictedMalformed,
        };
    }

    private evictClientSocket(
        uuid: string,
        code: number,
        reason: string,
        terminateFallback = true,
    ): void {
        const client = this.clientMap.get(uuid);
        if (!client) {
            return;
        }
        this.handleClientClose(uuid);
        try {
            client.socket.close(code, reason);
        } catch {
            if (terminateFallback) {
                try {
                    client.socket.terminate?.();
                } catch {}
            }
        }
    }

    private sendRawIfOpen(
        destination: string,
        socketMessage: SocketMessage,
    ): boolean {
        const client = this.clientMap.get(destination);
        if (!client) {
            this.warn(`No such client ${destination}`);
            return false;
        }
        if (client.socket.readyState !== WS_OPEN) {
            return false;
        }

        // Check WebSocket send buffer BEFORE binary encoding so dropping or
        // evicting a wedged client never mutates `client.binarySession.txAliases`.
        const buffered = client.socket.getBufferedAmount?.() ?? 0;
        if (buffered >= this.hardBackpressureBytes) {
            this.evictedBackpressure++;
            this.warn(
                `Evicting slow client ${destination}: bufferedAmount=${buffered}B `
                + `exceeds hard limit ${this.hardBackpressureBytes}B`,
            );
            this.evictClientSocket(destination, BACKPRESSURE_CLOSE_CODE, 'Slow consumer');
            return false;
        }
        if (
            buffered >= this.softBackpressureBytes
            && isDroppableDeltaSocketMessage(socketMessage)
        ) {
            this.droppedBackpressure++;
            client.consecutiveBackpressureDrops++;
            if (client.consecutiveBackpressureDrops >= this.maxConsecutiveBackpressureDrops) {
                this.evictedBackpressure++;
                this.warn(
                    `Evicting stalled client ${destination}: `
                    + `${client.consecutiveBackpressureDrops} consecutive backpressured sends`,
                );
                this.evictClientSocket(destination, BACKPRESSURE_CLOSE_CODE, 'Stalled consumer');
            }
            return false;
        }

        const binary = tryEncodeFastBinaryPacket(socketMessage, client.binarySession);
        const wirePayload = binary ?? JSON.stringify(socketMessage);
        let sendResult: unknown;
        try {
            sendResult = client.socket.send(wirePayload);
        } catch {
            this.evictedBackpressure++;
            this.warn(`WebSocket send threw for client ${destination}; closing session`);
            this.evictClientSocket(destination, BACKPRESSURE_CLOSE_CODE, 'Send failed');
            return false;
        }
        // Bun's ServerWebSocket.send() returns 0 when a frame is dropped (closed
        // or backpressureLimit exceeded), -1 when queued under backpressure, and
        // > 0 for bytes transmitted. A dropped frame desyncs the session binary
        // alias table, so disconnect cleanly to force a fresh reconnect.
        if (sendResult === 0) {
            this.evictedBackpressure++;
            this.warn(`WebSocket send dropped frame for client ${destination}; closing session`);
            this.evictClientSocket(destination, BACKPRESSURE_CLOSE_CODE, 'Backpressure drop');
            return false;
        }

        if (sendResult === -1) {
            const bufferedAfterSend =
                client.socket.getBufferedAmount?.() ?? this.softBackpressureBytes;
            if (bufferedAfterSend >= this.softBackpressureBytes) {
                client.consecutiveBackpressureDrops++;
                if (client.consecutiveBackpressureDrops >= this.maxConsecutiveBackpressureDrops) {
                    this.evictedBackpressure++;
                    this.warn(`Evicting backpressured client ${destination} after sustained send=-1`);
                    this.evictClientSocket(destination, BACKPRESSURE_CLOSE_CODE, 'Sustained backpressure');
                    return false;
                }
            } else {
                client.consecutiveBackpressureDrops = 0;
            }
        } else {
            client.consecutiveBackpressureDrops = 0;
        }

        this.sentMessages++;
        this.sentBytes += payloadByteLength(wirePayload);
        return true;
    }

    send(destination: string, message: unknown) {
        return this.sendRawIfOpen(destination, { message });
    }

    /**
     * Schedules a single keepalive timer per client instead of churning
     * `clearTimeout`/`setTimeout` on every 60 Hz inbound packet.
     */
    private scheduleClientKeepalive(uuid: string): void {
        const client = this.clientMap.get(uuid);
        if (!client) {
            return;
        }
        if (client.keepaliveTimeout !== undefined) {
            clearTimeout(client.keepaliveTimeout);
        }
        client.sawActivitySinceSchedule = false;
        client.keepaliveTimeout = setTimeout(() => {
            client.keepaliveTimeout = undefined;
            const current = this.clientMap.get(uuid);
            if (!current) {
                return;
            }
            if (current.sawActivitySinceSchedule) {
                current.awaitingPong = false;
                this.scheduleClientKeepalive(uuid);
                return;
            }
            if (!current.awaitingPong) {
                current.awaitingPong = true;
                this.sendRawIfOpen(uuid, { ping: true });
                // Re-check existence in case sendRawIfOpen evicted the client.
                if (this.clientMap.has(uuid)) {
                    this.scheduleClientKeepalive(uuid);
                }
                return;
            }
            // Awaiting pong and no valid traffic arrived in the timeout window:
            // terminate the socket so half-open TCP connections cannot leak.
            try {
                if (current.socket.terminate) {
                    current.socket.terminate();
                } else {
                    current.socket.close();
                }
            } catch {}
            this.handleClientClose(uuid);
        }, this.timeout);
    }

    private markClientActivity(client: Client): void {
        client.sawActivitySinceSchedule = true;
        client.awaitingPong = false;
        client.consecutiveMalformedFrames = 0;
    }

    getPlayerToken(clientId: string) {
        return this.clientMap.get(clientId)?.playerToken;
    }

    /** Handles a newly opened WebSocket connection. */
    handleOpen(webSocket: ServerWebSocketLike): string | undefined {
        // Guard against already-closing/closed incoming sockets before evicting
        // existing sessions, mutating clientMap, or starting keepalive timers.
        if (webSocket.readyState !== WS_OPEN) {
            const state = webSocket.readyState === 2 ? 'CLOSING' : 'CLOSED';
            this.warn(`Ignoring incoming socket in ${state} state`);
            return undefined;
        }

        // This uuid is used only for communication and
        // has nothing to do with the game engine's uuids.
        const clientUUID = v4();
        const playerToken = webSocket.data?.playerToken;
        if (playerToken) {
            this.evictDuplicateToken(playerToken);
        }

        if (webSocket.data) {
            webSocket.data.clientId = clientUUID;
        }

        const now = Date.now();
        const client: Client = {
            socket: webSocket,
            playerToken,
            sawActivitySinceSchedule: false,
            awaitingPong: false,
            binarySession: new BinaryPacketSession(),
            consecutiveBackpressureDrops: 0,
            consecutiveMalformedFrames: 0,
            rateTokens: this.inboundRateBurst,
            rateUpdatedAt: now,
        };
        this.clientMap.set(clientUUID, client);
        this.scheduleClientKeepalive(clientUUID);
        this.clientConnect.next(clientUUID);
        return clientUUID;
    }

    handleMessage(
        webSocket: ServerWebSocketLike,
        serialized: string | ArrayBuffer | ArrayBufferView,
    ): void {
        const clientUUID = webSocket.data?.clientId;
        if (!clientUUID || !this.clientMap.has(clientUUID)) {
            return;
        }
        this.handleMessageFromClient(clientUUID, serialized);
    }

    handleDrain(webSocket: ServerWebSocketLike): void {
        const clientUUID = webSocket.data?.clientId;
        if (!clientUUID) {
            return;
        }
        const client = this.clientMap.get(clientUUID);
        if (client) {
            client.consecutiveBackpressureDrops = 0;
        }
    }

    handleClose(webSocket: ServerWebSocketLike): void {
        const clientUUID = webSocket.data?.clientId;
        if (!clientUUID) {
            return;
        }
        this.handleClientClose(clientUUID);
    }

    private evictDuplicateToken(playerToken: string) {
        for (const [existingId, existingClient] of [...this.clientMap]) {
            if (existingClient.playerToken !== playerToken) {
                continue;
            }
            this.warn(`Evicting duplicate session ${existingId} for player token`);
            // Emit disconnect before admitting the replacement peer so the
            // server removes the older ship and releases its CombatAuthority first.
            this.handleClientClose(existingId);
            try {
                existingClient.socket.close(
                    SUPERSEDED_SESSION_CLOSE_CODE,
                    'Superseded by newer session',
                );
            } catch {
                try {
                    existingClient.socket.terminate?.();
                } catch {}
            }
        }
    }

    private recordMalformedFrame(clientUUID: string, client: Client, reason: string): void {
        this.droppedMalformed++;
        client.consecutiveMalformedFrames++;
        if (client.consecutiveMalformedFrames <= 3
            || client.consecutiveMalformedFrames >= this.maxMalformedFrames) {
            this.warn(reason);
        }
        if (client.consecutiveMalformedFrames >= this.maxMalformedFrames) {
            this.evictedMalformed++;
            this.warn(
                `Evicting client ${clientUUID}: ${client.consecutiveMalformedFrames} `
                + `consecutive malformed frames`,
            );
            this.evictClientSocket(clientUUID, BACKPRESSURE_CLOSE_CODE, 'Malformed frames');
        }
    }

    private consumeInboundRateToken(client: Client, now: number): boolean {
        if (this.maxInboundMessagesPerSecond <= 0) {
            return true;
        }
        const elapsedMs = Math.max(0, now - client.rateUpdatedAt);
        if (elapsedMs > 0) {
            const refill = (elapsedMs * this.maxInboundMessagesPerSecond) / 1000;
            client.rateTokens = Math.min(this.inboundRateBurst, client.rateTokens + refill);
            client.rateUpdatedAt = now;
        }
        if (client.rateTokens < 1) {
            return false;
        }
        client.rateTokens -= 1;
        return true;
    }

    // Handles messages received from clients. Forwards messages to their destination.
    private handleMessageFromClient(
        clientUUID: string,
        serialized: string | ArrayBuffer | ArrayBufferView,
    ) {
        const client = this.clientMap.get(clientUUID);
        if (!client) {
            throw new Error(`Missing client object for ${clientUUID}`);
        }

        const now = Date.now();
        const byteLen = payloadByteLength(serialized);
        if (byteLen > this.maxPayloadBytes) {
            if (isBinaryPacket(serialized) && binaryPacketMutatesSession(serialized)) {
                this.droppedMalformed++;
                this.evictedMalformed++;
                this.warn(
                    `Evicting client ${clientUUID}: oversized session-mutating binary frame `
                    + `(${byteLen}B > ${this.maxPayloadBytes}B)`,
                );
                this.evictClientSocket(clientUUID, BACKPRESSURE_CLOSE_CODE, 'Oversized binary frame');
                return;
            }
            this.recordMalformedFrame(
                clientUUID,
                client,
                `Rejected oversized payload (${byteLen}B > ${this.maxPayloadBytes}B) from client ${clientUUID}`,
            );
            return;
        }

        if (!this.consumeInboundRateToken(client, now)) {
            this.droppedRateLimit++;
            // Dropping a binary frame that resets or appends to rxStrings would
            // silently desynchronize all subsequent alias lookups; evict so the
            // client reconnects with a fresh BinaryPacketSession.
            if (isBinaryPacket(serialized) && binaryPacketMutatesSession(serialized)) {
                this.evictedBackpressure++;
                this.warn(
                    `Evicting client ${clientUUID}: rate-limited session-mutating binary frame`,
                );
                this.evictClientSocket(clientUUID, BACKPRESSURE_CLOSE_CODE, 'Rate limit exceeded');
            }
            return;
        }

        this.receivedMessages++;
        this.receivedBytes += byteLen;

        let socketMessage: SocketMessage;
        if (isBinaryPacket(serialized)) {
            let decodedBinary: SocketMessage | undefined;
            try {
                decodedBinary = decodeFastBinaryPacket(serialized, client.binarySession);
            } catch {
                decodedBinary = undefined;
            }
            if (!decodedBinary) {
                this.recordMalformedFrame(
                    clientUUID,
                    client,
                    `Received invalid binary packet from client ${clientUUID}`,
                );
                return;
            }
            socketMessage = decodedBinary;
        } else {
            let parsed: unknown;
            try {
                parsed = JSON.parse(String(serialized));
            } catch {
                this.recordMalformedFrame(
                    clientUUID,
                    client,
                    `Received invalid JSON from client ${clientUUID}`,
                );
                return;
            }
            const maybeSocketMessage = SocketMessage.decode(parsed);

            if (isLeft(maybeSocketMessage)) {
                this.recordMalformedFrame(
                    clientUUID,
                    client,
                    `Received bad message from client ${clientUUID}: ${maybeSocketMessage.left}`,
                );
                return;
            }
            socketMessage = maybeSocketMessage.right;
        }

        // Only reset keepalive and malformed streak after a valid frame decodes.
        this.markClientActivity(client);

        if (socketMessage.pong) {
            return;
        }

        if (socketMessage.ping) {
            this.sendRawIfOpen(clientUUID, { pong: true });
            return;
        }

        if (!socketMessage.message) {
            this.warn(`Message from ${clientUUID} had no data`);
            return;
        }

        this.message.next({
            message: socketMessage.message,
            source: clientUUID,
        });
    }

    private handleClientClose(clientUUID: string) {
        const client = this.clientMap.get(clientUUID);
        if (!client) {
            // The keepalive timeout and the socket close event can both
            // arrive for the same client.
            return;
        }

        if (client.keepaliveTimeout !== undefined) {
            clearTimeout(client.keepaliveTimeout);
            client.keepaliveTimeout = undefined;
        }

        this.clientMap.delete(clientUUID);
        this.clientDisconnect.next(clientUUID);
    }
}
