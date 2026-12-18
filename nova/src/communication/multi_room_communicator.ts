import { isLeft } from 'nova_ecs/either';
import * as t from 'io-ts';
import { set } from "nova_ecs/datatypes/set";
import { Communicator, MessageWithSource, Peers } from "nova_ecs/plugins/multiplayer_plugin";
import { DefaultMap } from "nova_ecs/utils";
import { BehaviorSubject, EMPTY, Observable, of, Subject, Subscription } from "rxjs";
import { filter, map, mergeMap, takeUntil, tap } from "rxjs/operators";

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

export class MultiRoom {
    private roomMap: DefaultMap<string, [Communicator, () => void]>;
    private roomPeers = new DefaultMap<string, Peers>(() =>
        new Peers(new BehaviorSubject(new Set())));
    readonly roomJoined = new Subject<{ room: string; peer: string }>();

    constructor(private communicator: Communicator) {
        const messages = communicator.messages.pipe(
            map(({ message, source }) => ({
                maybeMessage: RoomMessage.decode(message),
                source,
            })),
            tap(({ maybeMessage }) => {
                if (isLeft(maybeMessage)) {
                    console.warn(`Got invalid message ${JSON.stringify(maybeMessage, undefined, 2)}`);
                }
            }),
            mergeMap(({ maybeMessage, source }) => {
                if (isLeft(maybeMessage)) {
                    return EMPTY;
                } else {
                    return of({
                        message: maybeMessage.right,
                        source
                    })
                }
            }));


        if (communicator.uuid && communicator.servers.value.has(communicator.uuid)) {
            // We are a server. Keep track of all peers for each room.
            messages.pipe(
                filter(({ message }) => 'inRoom' in message)
            ).subscribe(({ message, source }) => {
                const peers = this.roomPeers.get(message.room);
                const currentPeers = new Set([...peers.current.value]);
                if (message.inRoom) {
                    currentPeers.add(source);
                    peers.current.next(currentPeers);
                } else {
                    currentPeers.delete(source);
                    peers.current.next(currentPeers);
                }

                communicator.sendMessage(RoomMessage.encode({
                    room: message.room,
                    peers: currentPeers,
                }), currentPeers);

                if (message.inRoom) {
                    this.roomJoined.next({ room: message.room, peer: source });
                }
            });
        }

        communicator.peers.leave.subscribe(peer => {
            // Notify system rooms before 'main room' so room-level disconnect
            // handlers can still resolve peer identity before ServerPlugin
            // unbinds the peer token.
            const entries = [...this.roomPeers.entries()];
            entries.sort(([a], [b]) => (a === 'main room' ? 1 : b === 'main room' ? -1 : 0));
            for (const [, peers] of entries) {
                if (peers.current.value.has(peer)) {
                    const newPeers = new Set([...peers.current.value]);
                    newPeers.delete(peer);
                    peers.current.next(newPeers);
                }
            }
        });

        this.roomMap = new DefaultMap(key => {
            const finish = new Subject<void>();
            const subscriptions = new Subscription();
            let cleanedUp = false;
            const cleanup = () => {
                if (cleanedUp) {
                    return;
                }
                cleanedUp = true;
                // Notify consumers before unsubscribing this room's
                // subscriptions.
                finish.next();
                finish.complete();
                subscriptions.unsubscribe();
            }

            const roomMessages = messages.pipe(
                takeUntil(finish),
                filter(({ message }) => message.room === key)
            );

            const peers = this.roomPeers.get(key);
            subscriptions.add(roomMessages.pipe(
                takeUntil(finish),
                filter(({ message }) => Boolean(message.peers)),
                filter(({ source }) => communicator.servers.value.has(source))
            ).subscribe(({ message }) => {
                peers.current.next(message.peers!);
            }));

            return [new RoomCommunicator(
                communicator,
                roomMessages.pipe(
                    takeUntil(finish),
                    filter(({ message }) => 'message' in message),
                    map(({ message, source }) => ({ message: message.message, source }))
                ),
                (message: unknown, destination?: string | Set<string>) => {
                    let destSet: Set<string>;
                    if (destination instanceof Set) {
                        destSet = destination;
                    } else if (typeof destination === 'string') {
                        destSet = new Set([destination]);
                    } else {
                        destSet = new Set(peers.current.value);
                        // Don't send to self
                        destSet.delete(communicator.uuid ?? '');
                    }
                    this.communicator.sendMessage(RoomMessage.encode({
                        message,
                        room: key,
                    }), destSet);
                },
                peers,
                communicator.servers,
                communicator.connected,
            ), cleanup];
        });

        if (communicator.connected.value) {
            this.joinCurrentRooms();
        }

        communicator.connected.subscribe(connected => {
            if (connected) {
                this.joinCurrentRooms();
            }
        });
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
