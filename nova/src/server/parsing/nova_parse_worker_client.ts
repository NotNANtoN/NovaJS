import { pathToFileURL } from 'node:url';
import { GameDataInterface } from 'novadatainterface/GameDataInterface';
import { Gettable } from 'novadatainterface/Gettable';
import {
    ALL_NOVA_DATA_TYPES,
    NovaDataInterfaceWithMission,
    NovaDataType,
    NovaDataTypeMap,
    NovaIDNotFoundError,
} from 'novadatainterface/NovaDataInterface';
import { NovaIDs } from 'novadatainterface/NovaIDs';
import type {
    NovaParseWorkerRequest,
    NovaParseWorkerResponse,
} from './nova_parse_worker';

export interface WorkerLike {
    onmessage: ((event: MessageEvent<NovaParseWorkerResponse>) => void) | null;
    onerror: ((event: Event | ErrorEvent) => void) | null;
    onclose?: ((event: Event) => void) | null;
    addEventListener?: (type: string, listener: (event: Event) => void) => void;
    postMessage(message: NovaParseWorkerRequest, transfer?: Transferable[]): void;
    terminate(): void;
}

interface PendingRpc {
    resolve: (value: unknown) => void;
    reject: (reason: Error) => void;
}

/**
 * Main-thread GameDataInterface client for the native Web Worker running
 * `NovaParse`. Replaces Comlink + node:worker_threads so concurrent preload
 * requests run cleanly under Bun's native Worker implementation.
 */
export class NovaParseWorkerClient implements GameDataInterface {
    readonly data: NovaDataInterfaceWithMission;

    private readonly worker: WorkerLike;
    private readonly pending = new Map<number, PendingRpc>();
    private nextId = 1;
    private terminated = false;
    private idsPromise?: Promise<NovaIDs>;

    private constructor(worker: WorkerLike) {
        this.worker = worker;
        this.worker.onmessage = (event: MessageEvent<NovaParseWorkerResponse>) => {
            const response = event.data;
            const entry = this.pending.get(response.id);
            if (!entry) {
                return;
            }
            this.pending.delete(response.id);
            if (response.ok) {
                entry.resolve(response.result);
            } else if (response.errorName === 'NovaIDNotFoundError') {
                entry.reject(new NovaIDNotFoundError(response.error));
            } else {
                entry.reject(new Error(response.error));
            }
        };
        this.worker.onerror = (event: Event | ErrorEvent) => {
            const detail = 'message' in event && typeof event.message === 'string'
                ? event.message
                : 'NovaParse worker error';
            this.markClosed(new Error(detail));
        };
        const handleClose = () => {
            this.markClosed(new Error('NovaParse worker exited unexpectedly'));
        };
        if (typeof this.worker.addEventListener === 'function') {
            this.worker.addEventListener('close', handleClose);
        } else {
            this.worker.onclose = handleClose;
        }

        const data = {} as { [K in NovaDataType]: Gettable<NovaDataTypeMap[K]> };
        for (const dataType of ALL_NOVA_DATA_TYPES) {
            (data as Record<NovaDataType, Gettable<unknown>>)[dataType] = new Gettable(
                async (itemId: string) => this.call({ type: 'get', dataType, itemId }),
            );
        }
        this.data = data;
    }

    get ids(): Promise<NovaIDs> {
        if (!this.idsPromise) {
            const promise = this.call({ type: 'ids' }) as Promise<NovaIDs>;
            this.idsPromise = promise;
            void promise.catch(() => {
                if (this.idsPromise === promise) {
                    this.idsPromise = undefined;
                }
            });
        }
        return this.idsPromise;
    }

    static async create(
        workerPath: string,
        dataPath: string,
        createWorker: (url: string) => WorkerLike = (url) => new Worker(url) as unknown as WorkerLike,
    ): Promise<NovaParseWorkerClient> {
        const workerUrl = workerPath.startsWith('file://')
            ? workerPath
            : pathToFileURL(workerPath).href;
        const client = new NovaParseWorkerClient(createWorker(workerUrl));
        try {
            await client.call({ type: 'init', dataPath });
        } catch (error) {
            client.terminate();
            throw error;
        }
        return client;
    }

    private call(
        request:
            | { type: 'init'; dataPath: string }
            | { type: 'ids' }
            | { type: 'get'; dataType: NovaDataType; itemId: string },
    ): Promise<unknown> {
        if (this.terminated) {
            return Promise.reject(new Error('NovaParse worker has been terminated'));
        }
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            this.pending.set(id, { resolve, reject });
            try {
                this.worker.postMessage({ ...request, id }, []);
            } catch (error) {
                this.pending.delete(id);
                reject(error instanceof Error ? error : new Error(String(error)));
            }
        });
    }

    private markClosed(error: Error): void {
        if (this.terminated) {
            return;
        }
        this.terminated = true;
        this.failAllPending(error);
    }

    private failAllPending(error: Error): void {
        for (const entry of this.pending.values()) {
            entry.reject(error);
        }
        this.pending.clear();
    }

    terminate(): void {
        if (this.terminated) {
            return;
        }
        this.terminated = true;
        this.failAllPending(new Error('NovaParse worker terminated'));
        this.worker.terminate();
    }
}
