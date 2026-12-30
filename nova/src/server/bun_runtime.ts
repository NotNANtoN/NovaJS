/**
 * Minimal typed accessors for Bun's built-in server and file APIs.
 * Keeps TypeScript strict without pulling `@types/bun` globals that conflict
 * with the shared browser DOM `lib` in tsconfig.json.
 */

export interface BunSocketAddress {
    readonly address: string;
    readonly family: 'IPv4' | 'IPv6';
    readonly port: number;
}

export interface BunServerWebSocket<T = unknown> {
    readonly readyState: number;
    readonly data: T;
    readonly remoteAddress?: string;
    send(data: string | ArrayBufferView | ArrayBuffer, compress?: boolean): number;
    getBufferedAmount?(): number;
    close(code?: number, reason?: string): void;
    terminate(): void;
}

export interface BunWebSocketHandler<T = unknown> {
    maxPayloadLength?: number;
    idleTimeout?: number;
    backpressureLimit?: number;
    closeOnBackpressureLimit?: boolean;
    sendPings?: boolean;
    perMessageDeflate?: boolean;
    open?: (ws: BunServerWebSocket<T>) => void;
    message: (ws: BunServerWebSocket<T>, message: string | Buffer) => void;
    close?: (ws: BunServerWebSocket<T>, code: number, reason: string) => void;
    drain?: (ws: BunServerWebSocket<T>) => void;
}

export interface BunServer<T = unknown> {
    readonly port: number;
    readonly hostname: string;
    stop(closeActiveConnections?: boolean): void;
    upgrade(req: Request, options?: { data?: T; headers?: HeadersInit }): boolean;
    requestIP(req: Request): BunSocketAddress | null;
}

export interface BunServeOptions<T = unknown> {
    port?: number;
    hostname?: string;
    idleTimeout?: number;
    maxRequestBodySize?: number;
    fetch(req: Request, server: BunServer<T>): Response | undefined | Promise<Response | undefined>;
    websocket?: BunWebSocketHandler<T>;
}

export interface BunFileLike extends Blob {
    exists(): Promise<boolean>;
}

interface BunGlobal {
    serve<T = unknown>(options: BunServeOptions<T>): BunServer<T>;
    file(path: string): BunFileLike;
}

function getBun(): BunGlobal {
    const bun = (globalThis as { Bun?: BunGlobal }).Bun;
    if (!bun || typeof bun.serve !== 'function' || typeof bun.file !== 'function') {
        throw new Error('NovaJS server requires the Bun runtime (Bun.serve / Bun.file)');
    }
    return bun;
}

export function serveBun<T = unknown>(options: BunServeOptions<T>): BunServer<T> {
    return getBun().serve(options);
}

export function bunFile(filePath: string): BunFileLike {
    return getBun().file(filePath);
}
