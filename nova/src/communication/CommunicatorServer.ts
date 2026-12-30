import { isLeft } from 'nova_ecs/either';
import { Communicator, Peers } from "nova_ecs/plugins/multiplayer_plugin";
import { BehaviorSubject, Subject } from "rxjs";
import { ChannelServer } from "./Channel";
import { CommunicatorMessage, MessageType } from "./CommunicatorMessage";


export class CommunicatorServer implements Communicator {
    readonly messages = new Subject<{ source: string, message: unknown }>();
    readonly peers: Peers;
    readonly servers: BehaviorSubject<Set<string>>;
    readonly connected: BehaviorSubject<boolean>;

    constructor(private channel: ChannelServer, public uuid = 'server') {
        this.connected = channel.connected;
        const peerJoin = new Subject<string>();
        const peerLeave = new Subject<string>();
        this.peers = new Peers({
            join: peerJoin,
            leave: peerLeave,
            initial: channel.clients,
        });
        for (const peer of this.peers.current.value) {
            this.sendUuid(peer);
        }
        if (uuid !== 'server') {
            throw new Error('UUIDs other than \'server\' are not yet supported');
        }

        this.servers = new BehaviorSubject(new Set([uuid]));

        // Handle messages from the channel
        channel.message.subscribe(({ message: commMessage, source }) => {
            // Fast path for the 99.9% hot-path client -> server message shape,
            // avoiding per-packet io-ts union/intersection combinator overhead.
            if (commMessage && typeof commMessage === 'object' && !Array.isArray(commMessage)) {
                const raw = commMessage as Record<string, unknown>;
                if (
                    raw.type === MessageType.message
                    && 'message' in raw
                    && (raw.source === undefined || typeof raw.source === 'string')
                ) {
                    const dest = raw.destination;
                    if (dest === undefined) {
                        this.messages.next({ message: raw.message, source });
                        return;
                    }
                    if (typeof dest === 'string') {
                        if (dest === this.uuid) {
                            this.messages.next({ message: raw.message, source });
                        }
                        return;
                    }
                    if (Array.isArray(dest)) {
                        let validStrings = true;
                        let targetsServer = false;
                        for (let i = 0; i < dest.length; i++) {
                            const entry = dest[i];
                            if (typeof entry !== 'string') {
                                validStrings = false;
                                break;
                            }
                            if (entry === this.uuid) {
                                targetsServer = true;
                            }
                        }
                        if (validStrings) {
                            if (targetsServer) {
                                this.messages.next({ message: raw.message, source });
                            }
                            return;
                        }
                    }
                }
            }

            const maybeMessage = CommunicatorMessage.decode(commMessage);
            if (isLeft(maybeMessage)) {
                console.warn(`Failed to decode message from ${source}`);
                return;
            }
            switch (maybeMessage.right.type) {
                case MessageType.uuid:
                    console.warn(`${source} tried to change server uuid`);
                    return;
                case MessageType.peers:
                    console.warn(`${source} tried to change server peers`);
                    return;
                case MessageType.message: {
                    const message = maybeMessage.right.message;
                    const destination = maybeMessage.right.destination;
                    // Never allow clients to relay messages directly to other
                    // client sockets or trigger server-wide broadcasts. All
                    // client-originated traffic may only target the server.
                    if (destination !== undefined) {
                        if (typeof destination === 'string') {
                            if (destination !== this.uuid) {
                                return;
                            }
                        } else if (!destination.has(this.uuid)) {
                            return;
                        }
                    }
                    this.messages.next({ message, source });
                    return;
                }
            }
        });

        // Send new clients a uuid
        channel.clientConnect.subscribe((clientId) => {
            // Notify the peer of its uuid
            this.sendUuid(clientId);
            peerJoin.next(clientId);
        });

        channel.clientDisconnect.subscribe(peerLeave);
    }

    getPlayerToken(peer: string) {
        return this.channel.getPlayerToken?.(peer);
    }

    private hasClient(id: string): boolean {
        return this.channel.hasClient
            ? this.channel.hasClient(id)
            : this.channel.clients.has(id);
    }

    private sendUuid(uuid: string) {
        this.channel.send(uuid, {
            type: MessageType.uuid,
            uuid,
        });
    }

    sendMessage(message: unknown, destination?: string | Set<string>) {
        if (typeof destination === 'string') {
            if (destination === this.uuid) {
                this.messages.next({ message, source: this.uuid });
            } else if (this.hasClient(destination)) {
                this.channel.send(destination, {
                    type: MessageType.message,
                    message,
                    source: this.uuid,
                });
            }
            return;
        }

        const wireMessage = {
            type: MessageType.message,
            message,
            source: this.uuid,
        };
        if (destination instanceof Set) {
            for (const dest of destination) {
                if (dest === this.uuid) {
                    this.messages.next({ message, source: this.uuid });
                } else if (this.hasClient(dest)) {
                    this.channel.send(dest, wireMessage);
                }
            }
            return;
        }

        this.messages.next({ message, source: this.uuid });
        for (const dest of this.peers.current.value) {
            if (dest !== this.uuid && this.hasClient(dest)) {
                this.channel.send(dest, wireMessage);
            }
        }
    }
}

