import { isLeft } from 'nova_ecs/either';
import { BehaviorSubject, Subject } from 'rxjs';
import { v4 } from 'uuid';
import {
    BinaryPacketSession,
    decodeFastBinaryPacket,
    isBinaryPacket,
    tryEncodeFastBinaryPacket,
} from './binary_packet';
import { ChannelServer, MessageWithSourceType, SUPERSEDED_SESSION_CLOSE_CODE } from './Channel';
import { SocketMessage } from './SocketMessage';

export const WS_MAX_PAYLOAD_BYTES = 4 * 1024 * 1024;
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
    close(code?: number, reason?: string): void;
    terminate?(): void;
}

export interface SocketChannelServerWebSocketHandler {
    maxPayloadLength: number;
    idleTimeout: number;
    backpressureLimit: number;
    closeOnBackpressureLimit: boolean;
    perMessageDeflate: boolean;
    open: (ws: ServerWebSocketLike) => void;
    message: (ws: ServerWebSocketLike, message: string | Buffer) => void;
    close: (ws: ServerWebSocketLike) => void;
}

interface Client {
    socket: ServerWebSocketLike;
    playerToken?: string;
    keepaliveTimeout?: NodeJS.Timeout;
    binarySession: BinaryPacketSession;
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

    /** Native Bun.serve `websocket` handler bound to this channel server. */
    readonly websocketHandler: SocketChannelServerWebSocketHandler;

    constructor({ warn, timeout }: {
        warn?: (m: string) => void;
        timeout?: number;
    } = {}) {
        if (warn) {
            this.warn = warn;
        }
        this.timeout = timeout ?? 30_000;
        this.websocketHandler = {
            maxPayloadLength: WS_MAX_PAYLOAD_BYTES,
            idleTimeout: Math.min(960, Math.max(120, Math.ceil((this.timeout * 3) / 1000))),
            backpressureLimit: WS_MAX_PAYLOAD_BYTES,
            closeOnBackpressureLimit: true,
            perMessageDeflate: false,
            open: (ws) => this.handleOpen(ws),
            message: (ws, data) => this.handleMessage(ws, data),
            close: (ws) => this.handleClose(ws),
        };
    }

    get clients() {
        return new Set(this.clientMap.keys());
    }

    hasClient(clientId: string): boolean {
        return this.clientMap.has(clientId);
    }

    private sendRawIfOpen(
        destination: string,
        socketMessage: SocketMessage,
    ): boolean {
        const client = this.clientMap.get(destination);
        if (!client) {
            this.warn(`No such client ${destination}`);
        } else if (client.socket.readyState === WS_OPEN) {
            const binary = tryEncodeFastBinaryPacket(socketMessage, client.binarySession);
            client.socket.send(binary ?? JSON.stringify(socketMessage));
            return true;
        }
        return false;
    }

    send(destination: string, message: unknown) {
        return this.sendRawIfOpen(destination, { message });
    }

    private resetClientTimeout(uuid: string) {
        const client = this.clientMap.get(uuid);
        if (!client) {
            throw new Error(`Tried to reset keepalive timeout`
                + ` of nonexistant client ${uuid}`);
        }

        if (client.keepaliveTimeout) {
            clearTimeout(client.keepaliveTimeout);
        }

        client.keepaliveTimeout = setTimeout(() => {
            // Send the client a ping
            this.sendRawIfOpen(uuid, { ping: true });
            client.keepaliveTimeout = setTimeout(() => {
                // Remove the client if it hasn't responded. Terminate the
                // socket too; otherwise a half-open TCP connection leaks.
                try {
                    if (client.socket.terminate) {
                        client.socket.terminate();
                    } else {
                        client.socket.close();
                    }
                } catch {}
                this.handleClientClose(uuid);
            }, this.timeout);
        }, this.timeout);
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

        const client: Client = {
            socket: webSocket,
            playerToken,
            binarySession: new BinaryPacketSession(),
        };
        this.clientMap.set(clientUUID, client);
        this.resetClientTimeout(clientUUID);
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

    // Handles messages received from clients. Forwards messages to their destination.
    private handleMessageFromClient(
        clientUUID: string,
        serialized: string | ArrayBuffer | ArrayBufferView,
    ) {
        this.resetClientTimeout(clientUUID);
        const client = this.clientMap.get(clientUUID);
        if (!client) {
            throw new Error(`Missing client object for ${clientUUID}`);
        }

        let socketMessage: SocketMessage;
        if (isBinaryPacket(serialized)) {
            const decodedBinary = decodeFastBinaryPacket(serialized, client.binarySession);
            if (!decodedBinary) {
                this.warn(`Received invalid binary packet from client ${clientUUID}`);
                return;
            }
            socketMessage = decodedBinary;
        } else {
            let parsed: unknown;
            try {
                parsed = JSON.parse(String(serialized));
            } catch {
                this.warn(`Received invalid JSON from client ${clientUUID}`);
                return;
            }
            const maybeSocketMessage = SocketMessage.decode(parsed);

            if (isLeft(maybeSocketMessage)) {
                console.warn(`Received bad message from client ${clientUUID}: ${maybeSocketMessage.left}`);
                return;
            }
            socketMessage = maybeSocketMessage.right;
        }
        if (socketMessage.pong) {
            // We already reset the client timeout above.
            // No need to do anything if it's a pong.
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
        }

        this.clientMap.delete(clientUUID);
        this.clientDisconnect.next(clientUUID);
    }
}
