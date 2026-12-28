import 'jasmine';
import { NovaIDNotFoundError } from 'novadatainterface/NovaDataInterface';
import { getDefaultNovaIDs } from 'novadatainterface/NovaIDs';
import type { NovaParseWorkerRequest, NovaParseWorkerResponse } from './nova_parse_worker';
import { NovaParseWorkerClient, WorkerLike } from './nova_parse_worker_client';

class MockRpcWorker implements WorkerLike {
    onmessage: ((event: MessageEvent<NovaParseWorkerResponse>) => void) | null = null;
    onerror: ((event: Event | ErrorEvent) => void) | null = null;
    readonly sent: NovaParseWorkerRequest[] = [];
    terminated = false;

    constructor(
        private readonly responder: (
            req: NovaParseWorkerRequest,
            reply: (res: NovaParseWorkerResponse) => void,
        ) => void,
    ) {}

    postMessage(message: NovaParseWorkerRequest): void {
        this.sent.push(message);
        this.responder(message, (res) => {
            queueMicrotask(() => {
                this.onmessage?.({ data: res } as MessageEvent<NovaParseWorkerResponse>);
            });
        });
    }

    emitError(message: string): void {
        this.onerror?.({ message } as ErrorEvent);
    }

    terminate(): void {
        this.terminated = true;
    }
}

describe('NovaParseWorkerClient', () => {
    it('initializes, fetches ids, and resolves concurrent get requests out of order', async () => {
        const deferred: Array<() => void> = [];
        const mockWorker = new MockRpcWorker((req, reply) => {
            if (req.type === 'init') {
                reply({ id: req.id, ok: true, result: true });
            } else if (req.type === 'ids') {
                reply({ id: req.id, ok: true, result: { ...getDefaultNovaIDs(), Ship: ['nova:128', 'nova:129'] } });
            } else if (req.type === 'get') {
                // Reverse resolution order to verify correlation by request id
                deferred.push(() => reply({ id: req.id, ok: true, result: { id: req.itemId } }));
                if (deferred.length === 2) {
                    deferred[1]!();
                    deferred[0]!();
                }
            }
        });

        const client = await NovaParseWorkerClient.create(
            '/tmp/fake_worker.js',
            '/tmp/Nova_Data',
            () => mockWorker,
        );
        const ids = await client.ids;
        expect(ids.Ship).toEqual(['nova:128', 'nova:129']);

        const [s1, s2] = await Promise.all([
            client.data.Ship.get('nova:128'),
            client.data.Ship.get('nova:129'),
        ]);
        expect((s1 as unknown as { id: string }).id).toBe('nova:128');
        expect((s2 as unknown as { id: string }).id).toBe('nova:129');
        client.terminate();
        expect(mockWorker.terminated).toBeTrue();
    });

    it('reconstructs NovaIDNotFoundError and rejects pending calls on worker error', async () => {
        let holdReply = false;
        const mockWorker = new MockRpcWorker((req, reply) => {
            if (req.type === 'init') {
                reply({ id: req.id, ok: true, result: true });
            } else if (req.type === 'get' && req.itemId === 'missing') {
                reply({
                    id: req.id,
                    ok: false,
                    error: 'Not found: missing',
                    errorName: 'NovaIDNotFoundError',
                });
            } else if (req.type === 'get' && holdReply) {
                // intentionally left pending until error event
            }
        });

        const client = await NovaParseWorkerClient.create(
            '/tmp/fake_worker.js',
            '/tmp/Nova_Data',
            () => mockWorker,
        );

        await expectAsync(client.data.Ship.get('missing')).toBeRejectedWithError(NovaIDNotFoundError);

        holdReply = true;
        const pending = client.data.Ship.get('inflight');
        mockWorker.emitError('worker crashed');
        await expectAsync(pending).toBeRejectedWithError('worker crashed');
    });
});
