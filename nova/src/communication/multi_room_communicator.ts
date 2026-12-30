import { isLeft } from 'nova_ecs/either';
import * as t from 'io-ts';
import { set } from "nova_ecs/datatypes/set";
import { Communicator, MessageWithSource, Peers } from "nova_ecs/plugins/multiplayer_plugin";
import { DefaultMap } from "nova_ecs/utils";
import { BehaviorSubject, Observable, Subject } from "rxjs";

const RoomMessage = t.intersection([
    t.type({
        room: t.string,
    }),
    t.partial({
        message: t.unknown,
        peers: set(t.string),
        inRoom: t.boolean,
        getPeers: t.literal(true),
    })
]);
type RoomMessage = t.TypeOf<typeof RoomMessage>;

function decodeRoomMessageFast(raw: unknown): RoomMessage | undefined {
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        const obj = raw as Record<string, unknown>;
        if (
            typeof obj.room === 'string'
            && obj.peers === undefined
            && obj.inRoom === undefined
            && obj.getPeers === undefined
        ) {
            return 'message' in obj
                ? { room: obj.room, message: obj.message }
                : { room: obj.room };
        }
    }
    const maybeMessage = RoomMessage.decode(raw);
    if (isLeft(maybeMessage)) {
        console.warn(`Got invalid message ${JSON.stringify(maybeMessage, undefined, 2)}`);
        return undefined;
    }
    return maybeMessage.right;
}

class RoomCommunicator implements Communicator {
    constructor(private communicator: Communicator,
        public messages: Observable<MessageWithSource<unknown>>,
        public sendMessage: (message: unknown,
            destination?: string | Set<string>) => void,
        public peers: Peers,
        public servers: BehaviorSubject<Set<string>>,
        public connected: BehaviorSubject<boolean>) { }
    get uuid() {
        return this.communicator.uuid;
    }

    getPlayerToken(peer: string) {
        const tokenAwareCommunicator = this.communicator as
            Communicator & {
                getPlayerToken?: (peer: string) => string | undefined
            };
        return tokenAwareCommunicator.getPlayerToken?.(peer);
    }
}

export interface MultiRoomOptions {
    canJoinRoom?: (room: string, peer?: string) => boolean;
}

interface RoomDispatchEntry {
    readonly peers: Peers;
    readonly messages: Subject<MessageWithSource<unknown>>;
}

export class MultiRoom {
    private roomMap: DefaultMap<string, [Communicator, () => void]>;
    private roomDispatch = new Map<string, RoomDispatchEntry>();
    private roomPeers = new DefaultMap<string, Peers>(() =>
        new Peers(new BehaviorSubject(new Set())));
    private canJoinRoom?: (room: string, peer?: string) => boolean;
    readonly roomJoined = new Subject<{ room: string; peer: string }>();

    constructor(private communicator: Communicator, options?: MultiRoomOptions) {
        this.canJoinRoom = options?.canJoinRoom;
        const isServer = Boolean(
            communicator.uuid && communicator.servers.value.has(communicator.uuid),
        );

        // Single shared subscription on communicator.messages: decodes each
        // inbound RoomMessage once and dispatches in O(1) directly to the
        // target room instead of re-running io-ts decode across all R rooms.
        communicator.messages.subscribe(({ message: rawMessage, source }) => {
            const roomMessage = decodeRoomMessageFast(rawMessage);
            if (!roomMessage) {
                return;
            }

            if (isServer && 'inRoom' in roomMessage) {
                if (roomMessage.inRoom) {
                    const fromServer = source === communicator.uuid
                        || communicator.servers.value.has(source);
                    if (
                        !fromServer
                        && !this.roomMap.has(roomMessage.room)
                        && this.canJoinRoom
                        && !this.canJoinRoom(roomMessage.room, source)
                    ) {
                        return;
                    }
                    const peers = this.roomPeers.get(roomMessage.room);
                    const currentPeers = new Set([...peers.current.value]);
                    currentPeers.add(source);
                    peers.current.next(currentPeers);

                    communicator.sendMessage(RoomMessage.encode({
                        room: roomMessage.room,
                        peers: currentPeers,
                    }), currentPeers);

                    this.roomJoined.next({ room: roomMessage.room, peer: source });
                } else {
                    if (!this.roomPeers.has(roomMessage.room)) {
                        return;
                    }
                    const peers = this.roomPeers.get(roomMessage.room);
                    const currentPeers = new Set([...peers.current.value]);
                    currentPeers.delete(source);
                    peers.current.next(currentPeers);

                    if (currentPeers.size > 0) {
                        communicator.sendMessage(RoomMessage.encode({
                            room: roomMessage.room,
                            peers: currentPeers,
                        }), currentPeers);
                    } else if (!this.roomMap.has(roomMessage.room)) {
                        this.roomPeers.delete(roomMessage.room);
                    }
                }
            }

            const dispatch = this.roomDispatch.get(roomMessage.room);
            if (!dispatch) {
                return;
            }
            if (roomMessage.peers && communicator.servers.value.has(source)) {
                dispatch.peers.current.next(roomMessage.peers);
            }
            if ('message' in roomMessage) {
                dispatch.messages.next({ message: roomMessage.message, source });
            }
        });

        communicator.peers.leave.subscribe(peer => {
            // Notify system rooms before 'main room' so room-level disconnect
            // handlers can still resolve peer identity before ServerPlugin
            // unbinds the peer token.
            const entries = [...this.roomPeers.entries()];
            entries.sort(([a], [b]) => (a === 'main room' ? 1 : b === 'main room' ? -1 : 0));
            for (const [room, peers] of entries) {
                if (peers.current.value.has(peer)) {
                    const newPeers = new Set([...peers.current.value]);
                    newPeers.delete(peer);
                    peers.current.next(newPeers);
                    if (isServer && newPeers.size > 0) {
                        const nonServer = new Set<string>();
                        for (const remaining of newPeers) {
                            if (!communicator.servers.value.has(remaining)) {
                                nonServer.add(remaining);
                            }
                        }
                        if (nonServer.size > 0) {
                            communicator.sendMessage(RoomMessage.encode({
                                room,
                                peers: newPeers,
                            }), nonServer);
                        }
                    }
                    if (newPeers.size === 0 && !this.roomMap.has(room)) {
                        this.roomPeers.delete(room);
                    }
                }
            }
        });

        this.roomMap = new DefaultMap(key => {
            const roomMessagesSubject = new Subject<MessageWithSource<unknown>>();
            const peers = this.roomPeers.get(key);
            const dispatchEntry: RoomDispatchEntry = {
                peers,
                messages: roomMessagesSubject,
            };
            this.roomDispatch.set(key, dispatchEntry);

            let cleanedUp = false;
            const cleanup = () => {
                if (cleanedUp) {
                    return;
                }
                cleanedUp = true;
                if (this.roomDispatch.get(key) === dispatchEntry) {
                    this.roomDispatch.delete(key);
                }
                roomMessagesSubject.complete();
            };

            return [new RoomCommunicator(
                communicator,
                roomMessagesSubject.asObservable(),
                (message: unknown, destination?: string | Set<string>) => {
                    let destSet: string | Set<string>;
                    if (destination instanceof Set || typeof destination === 'string') {
                        destSet = destination;
                    } else {
                        const targets = new Set(peers.current.value);
                        // Don't send to self
                        targets.delete(communicator.uuid ?? '');
                        destSet = targets;
                    }
                    this.communicator.sendMessage({
                        message,
                        room: key,
                    }, destSet);
                },
                peers,
                communicator.servers,
                communicator.connected,
            ), cleanup];
        });

        communicator.connected.subscribe(connected => {
            if (connected) {
                this.joinCurrentRooms();
            }
        });
    }

    setCanJoinRoom(guard: ((room: string, peer?: string) => boolean) | undefined): void {
        this.canJoinRoom = guard;
    }

    join(room: string) {
        const [communicatorRoom] = this.roomMap.get(room);
        // Notify the server that we are in this room.
        this.communicator.sendMessage(RoomMessage.encode({
            room: room,
            inRoom: true,
        }), [...this.communicator.servers.value][0]);
        return communicatorRoom;
    }

    leave(room: string) {
        // Notify the server that we are not in this room.
        this.communicator.sendMessage(RoomMessage.encode({
            room: room,
            inRoom: false,
        }), [...this.communicator.servers.value][0]);
        const roomEntry = this.roomMap.has(room)
            ? this.roomMap.get(room)
            : undefined;
        this.roomPeers.delete(room);
        if (roomEntry) {
            this.roomMap.delete(room);
            roomEntry[1]();
        }
    }

    private joinCurrentRooms() {
        for (const [room] of this.roomMap) {
            this.join(room);
        }
    }
}
