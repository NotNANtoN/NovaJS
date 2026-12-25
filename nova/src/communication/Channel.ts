import { BehaviorSubject, Subject } from "rxjs";

/**
 * Custom WebSocket close code sent when a newer connection with the same
 * persistent player token supersedes an older live session. Clients must not
 * auto-reconnect on this code to avoid ping-ponging between two tabs.
 */
export const SUPERSEDED_SESSION_CLOSE_CODE = 4000;

export interface MessageWithSourceType<M> {
    message: M;
    source: string;
}

/** 
 * This is a basic communication channel. It isn't supposed
 * to be fancy. Other fancier abstractions use it to make
 * interfaces with, for example, multiple different rooms.
 */
export interface ChannelServer {
    send(destination: string, message: unknown): void;

    readonly message: Subject<MessageWithSourceType<unknown>>;
    readonly clientConnect: Subject<string>;
    readonly clientDisconnect: Subject<string>;
    readonly clients: Set<string>;
    readonly hasClient?: (clientId: string) => boolean;
    readonly connected: BehaviorSubject<boolean>;
    /** Optional because non-WebSocket channels may not have a token. */
    readonly getPlayerToken?: (clientId: string) => string | undefined;
}

export interface ChannelClient {
    send(message: unknown): void,
    disconnect(): void
    readonly connected: BehaviorSubject<boolean>;

    readonly message: Subject<unknown>;
}


