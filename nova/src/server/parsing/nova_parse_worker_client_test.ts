import { build } from 'esbuild';
import 'jasmine';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { NovaDataType, NovaIDNotFoundError } from 'novadatainterface/NovaDataInterface';
import { getDefaultNovaIDs } from 'novadatainterface/NovaIDs';
import type { NovaParseWorkerRequest, NovaParseWorkerResponse } from './nova_parse_worker';
import { NovaParseWorkerClient, WorkerLike } from './nova_parse_worker_client';

class MockRpcWorker implements WorkerLike {
    onmessage: ((event: MessageEvent<NovaParseWorkerResponse>) => void) | null = null;
    onerror: ((event: Event | ErrorEvent) => void) | null = null;
    onclose: ((event: Event) => void) | null = null;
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

    emitClose(): void {
        this.onclose?.({} as Event);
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

    it('rejects both in-flight and subsequent RPC calls immediately after worker error or close', async () => {
        let holdReply = false;
        const mockWorker = new MockRpcWorker((req, reply) => {
            if (req.type === 'init') {
                reply({ id: req.id, ok: true, result: true });
            } else if (req.type === 'get' && holdReply) {
                // intentionally left pending until error/close event
            }
        });

        const client = await NovaParseWorkerClient.create(
            '/tmp/fake_worker.js',
            '/tmp/Nova_Data',
            () => mockWorker,
        );

        holdReply = true;
        const pending = client.data.Ship.get('inflight');
        mockWorker.emitError('worker crashed');
        await expectAsync(pending).toBeRejectedWithError('worker crashed');

        // Post-crash calls must reject immediately instead of hanging in pending map.
        const sentBefore = mockWorker.sent.length;
        await expectAsync(client.data.Ship.get('after-crash')).toBeRejectedWithError(/terminated/i);
        await expectAsync(client.ids).toBeRejectedWithError(/terminated/i);
        expect(mockWorker.sent.length).toBe(sentBefore);

        // Also verify unexpected clean close without error event rejects in-flight and future calls.
        const mockWorker2 = new MockRpcWorker((req, reply) => {
            if (req.type === 'init') {
                reply({ id: req.id, ok: true, result: true });
            }
        });
        const client2 = await NovaParseWorkerClient.create(
            '/tmp/fake_worker.js',
            '/tmp/Nova_Data',
            () => mockWorker2,
        );
        const pending2 = client2.data.Ship.get('hang-before-close');
        mockWorker2.emitClose();
        await expectAsync(pending2).toBeRejectedWithError(/exited unexpectedly/i);
        await expectAsync(client2.data.Ship.get('after-close')).toBeRejectedWithError(/terminated/i);
    });

    it('runs the real nova_parse_worker bundle end-to-end: preserves NovaIDNotFoundError and never detaches worker ArrayBuffer cache', async () => {
        const root = process.env.NOVAJS_ROOT ?? process.cwd();
        const dir = await mkdtemp(path.join(tmpdir(), 'novajs-worker-e2e-'));
        const dataDir = path.join(dir, 'Nova_Data');
        await mkdir(path.join(dataDir, 'Nova Files'), { recursive: true });
        await mkdir(path.join(dataDir, 'Plug-ins'), { recursive: true });
        const workerOut = path.join(dir, 'nova_parse_worker.mjs');

        // Bundle the real nova_parse_worker.ts with the exact production PNG plugin.
        const { packedPngPlugin } = await import(
            pathToFileURL(path.join(root, 'scripts/packed_png_plugin.mjs')).href
        ) as { packedPngPlugin: (rootDir: string) => unknown };
        await build({
            entryPoints: [path.join(root, 'nova/src/server/parsing/nova_parse_worker.ts')],
            bundle: true,
            plugins: [packedPngPlugin(root) as never],
            format: 'esm',
            platform: 'node',
            target: 'es2022',
            external: ['lamejs'],
            outfile: workerOut,
            tsconfig: path.join(root, 'tsconfig.json'),
            logLevel: 'error',
        });

        let client: NovaParseWorkerClient | undefined;
        let rawWorker: Worker | undefined;
        try {
            client = await NovaParseWorkerClient.create(workerOut, dataDir);
            const ids = await client.ids;
            expect(Array.isArray(ids.Ship)).toBeTrue();

            // Missing resource must propagate a genuine NovaIDNotFoundError across worker boundary.
            await expectAsync(client.data.Ship.get('nova:999999'))
                .toBeRejectedWithError(NovaIDNotFoundError);

            // Repeated ArrayBuffer fetches on the real worker must never detach the worker's Gettable cache.
            rawWorker = new Worker(pathToFileURL(workerOut).href);
            const rpc = (msg: NovaParseWorkerRequest) => new Promise<NovaParseWorkerResponse>((resolve, reject) => {
                const onMsg = (ev: MessageEvent<NovaParseWorkerResponse>) => {
                    if (ev.data.id === msg.id) {
                        rawWorker!.removeEventListener('message', onMsg as EventListener);
                        resolve(ev.data);
                    }
                };
                rawWorker!.addEventListener('message', onMsg as EventListener);
                rawWorker!.addEventListener('error', (err) => reject(err), { once: true });
                rawWorker!.postMessage(msg, []);
            });

            const initRes = await rpc({ id: 1, type: 'init', dataPath: dataDir });
            expect(initRes.ok).toBeTrue();
            const first = await rpc({ id: 2, type: 'get', dataType: NovaDataType.CicnImage, itemId: 'any' });
            const second = await rpc({ id: 3, type: 'get', dataType: NovaDataType.CicnImage, itemId: 'any' });
            expect(first.ok).toBeTrue();
            expect(second.ok).toBeTrue();
            if (first.ok && second.ok) {
                expect(first.result instanceof ArrayBuffer).toBeTrue();
                expect(second.result instanceof ArrayBuffer).toBeTrue();
                const len1 = (first.result as ArrayBuffer).byteLength;
                const len2 = (second.result as ArrayBuffer).byteLength;
                expect(len1).toBeGreaterThan(0);
                expect(len2).toBe(len1);
            }
        } finally {
            client?.terminate();
            rawWorker?.terminate();
            await rm(dir, { recursive: true, force: true });
        }
    });
});
