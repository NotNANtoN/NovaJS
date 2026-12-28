import { ALL_NOVA_DATA_TYPES, NovaDataType, NovaIDNotFoundError } from 'novadatainterface/NovaDataInterface';
import { NovaParse } from 'novaparse/NovaParse';

export type NovaParseWorkerRequest =
    | { id: number; type: 'init'; dataPath: string }
    | { id: number; type: 'ids' }
    | { id: number; type: 'get'; dataType: NovaDataType; itemId: string };

export type NovaParseWorkerResponse =
    | { id: number; ok: true; result: unknown }
    | { id: number; ok: false; error: string; errorName?: string };

const VALID_DATA_TYPES = new Set<string>(ALL_NOVA_DATA_TYPES);

interface WorkerGlobalLike {
    onmessage: ((event: MessageEvent<NovaParseWorkerRequest>) => void) | null;
    postMessage(message: NovaParseWorkerResponse, transfer?: Transferable[]): void;
}

const workerScope = globalThis as unknown as WorkerGlobalLike;

let novaParse: NovaParse | undefined;

async function handleRequest(request: NovaParseWorkerRequest): Promise<void> {
    try {
        if (request.type === 'init') {
            novaParse = new NovaParse(request.dataPath, false);
            workerScope.postMessage({ id: request.id, ok: true, result: true }, []);
            return;
        }
        if (!novaParse) {
            throw new Error('NovaParse worker not initialized');
        }
        if (request.type === 'ids') {
            const ids = await novaParse.ids;
            workerScope.postMessage({ id: request.id, ok: true, result: ids }, []);
            return;
        }
        if (request.type === 'get') {
            if (!VALID_DATA_TYPES.has(request.dataType)) {
                throw new Error(`Unknown NovaDataType: ${request.dataType}`);
            }
            const gettable = novaParse.data[request.dataType];
            if (!gettable) {
                throw new Error(`Missing Gettable for ${request.dataType}`);
            }
            const value = await gettable.get(request.itemId);
            if (value instanceof ArrayBuffer) {
                // Copy before transferring so the worker-side Gettable cache
                // never holds a detached ArrayBuffer.
                const copy = value.slice(0);
                workerScope.postMessage(
                    { id: request.id, ok: true, result: copy },
                    [copy],
                );
                return;
            }
            workerScope.postMessage({ id: request.id, ok: true, result: value }, []);
            return;
        }
        throw new Error(`Unknown worker request type`);
    } catch (error) {
        workerScope.postMessage({
            id: request.id,
            ok: false,
            error: error instanceof Error ? error.message : String(error),
            errorName: error instanceof NovaIDNotFoundError
                ? 'NovaIDNotFoundError'
                : (error instanceof Error ? error.name : undefined),
        }, []);
    }
}

workerScope.onmessage = (event: MessageEvent<NovaParseWorkerRequest>) => {
    void handleRequest(event.data);
};
