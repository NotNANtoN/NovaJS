import 'jasmine';
import * as PIXI from 'pixi.js';
import type { GameData, PriorityTaskQueue } from './GameData';
import { artworkUrl } from '../artwork_url';

// Exercise the real image methods without constructor metadata/network preload.

describe('GameData image cache', () => {
    let GameDataClass: typeof GameData;
    let PriorityTaskQueueClass: typeof PriorityTaskQueue;
    let data: GameData;

    beforeAll(async () => {
        // @pixi/sound probes browser audio support at import time, even though
        // these image tests never create or play sounds.
        const documentDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'document');
        const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
        Object.defineProperty(globalThis, 'document', {
            configurable: true,
            value: { createElement: () => ({ canPlayType: () => '' }) },
        });
        Object.defineProperty(globalThis, 'window', { configurable: true, value: {} });
        try {
            const mod = await import('./GameData');
            GameDataClass = mod.GameData;
            PriorityTaskQueueClass = mod.PriorityTaskQueue;
        } finally {
            if (documentDescriptor) Object.defineProperty(globalThis, 'document', documentDescriptor);
            else Reflect.deleteProperty(globalThis, 'document');
            if (windowDescriptor) Object.defineProperty(globalThis, 'window', windowDescriptor);
            else Reflect.deleteProperty(globalThis, 'window');
        }
    });
    let queue: PriorityTaskQueue;
    let cache: Map<string, unknown>;
    let load: jasmine.Spy;
    let get: jasmine.Spy;
    let warn: jasmine.Spy;
    const pict = artworkUrl('PictImage', 'nova:7503');
    const texture = PIXI.Texture.WHITE;

    beforeEach(() => {
        queue = new PriorityTaskQueueClass(1);
        data = Object.assign(Object.create(GameDataClass.prototype), { loadQueue: queue });
        cache = new Map();
        spyOn(PIXI.Assets.cache, 'has').and.callFake(key => cache.has(key));
        get = spyOn(PIXI.Assets.cache, 'get').and.callFake(<T>(key: string): T => {
            if (!cache.has(key)) {
                throw new Error(`Unexpected cache miss read: ${key}`);
            }
            return cache.get(key) as T;
        });
        load = spyOn(PIXI.Assets, 'load').and.callFake(async () => texture);
        warn = spyOn(console, 'warn');
    });

    it('returns cached textures and sprites without loading', async () => {
        cache.set(pict, texture);
        expect(data.textureFromPict('nova:7503')).toBe(texture);
        expect(data.spriteFromPict('nova:7503').texture).toBe(texture);
        expect(await data.textureFromPictAsync('nova:7503')).toBe(texture);
        expect(await data.spriteFromPictAsync('nova:7503').then(s => s.texture)).toBe(texture);
        expect(load).not.toHaveBeenCalled();
        expect(get).toHaveBeenCalledWith(pict);
    });

    it('loads the reported cold button images without reading missing cache entries', async () => {
        for (const id of ['nova:7503', 'nova:7504', 'nova:7505', 'nova:7506']) {
            expect(await data.textureFromPictAsync(id, 50)).toBe(texture);
            expect(load).toHaveBeenCalledWith(artworkUrl('PictImage', id));
        }
        expect(get).not.toHaveBeenCalled();
        expect(warn).not.toHaveBeenCalled();
    });

    it('returns EMPTY synchronously while starting a load', async () => {
        expect(data.textureFromPict('nova:7503')).toBe(PIXI.Texture.EMPTY);
        expect(load).toHaveBeenCalledWith(pict);
        await Promise.resolve();
        expect(get).not.toHaveBeenCalled();
    });

    it('updates a cold sprite with the loaded texture', async () => {
        const sprite = data.spriteFromPict('nova:7503');
        expect(sprite.texture).toBe(PIXI.Texture.EMPTY);
        await Promise.resolve();
        expect(sprite.texture).toBe(texture);
        expect(get).not.toHaveBeenCalled();
    });

    it('uses a texture cached by a loader that returns a non-texture', async () => {
        load.and.callFake(async () => {
            cache.set(pict, texture);
            return {};
        });
        expect(await data.textureFromPictAsync('nova:7503')).toBe(texture);
        cache.clear();
        const sprite = data.spriteFromPict('nova:7503');
        await Promise.resolve();
        expect(sprite.texture).toBe(texture);
    });

    it('keeps EMPTY fallbacks when a loader returns no texture and caches nothing', async () => {
        load.and.resolveTo({});
        expect(await data.textureFromPictAsync('nova:7503')).toBe(PIXI.Texture.EMPTY);
        const sprite = data.spriteFromPict('nova:7503');
        await Promise.resolve();
        expect(sprite.texture).toBe(PIXI.Texture.EMPTY);
        expect(await data.textureFromCicn('nova:7503')).toBe(PIXI.Texture.EMPTY);
        expect(get).not.toHaveBeenCalled();
        expect(warn).not.toHaveBeenCalled();
    });

    it('preserves async PICT rejection and CICN fallback on load failure', async () => {
        const error = new Error('image load failed');
        load.and.rejectWith(error);
        await expectAsync(data.textureFromPictAsync('nova:7503')).toBeRejectedWith(error);
        expect(await data.textureFromCicn('nova:7503')).toBe(PIXI.Texture.EMPTY);
        expect(get).not.toHaveBeenCalled();
    });

    it('still reports genuine sprite load failures', async () => {
        const error = new Error('image load failed');
        load.and.rejectWith(error);
        const sprite = data.spriteFromPict('nova:7503');
        await Promise.resolve();
        await Promise.resolve();
        expect(sprite.texture).toBe(PIXI.Texture.EMPTY);
        expect(warn).toHaveBeenCalledWith('Failed to load pict nova:7503', error);
    });

    it('rechecks the cache after waiting in the load queue', async () => {
        queue.pause();
        const pending = data.textureFromPictAsync('nova:7503', 50);
        expect(queue.size).toBe(1);
        cache.set(pict, texture);
        queue.start();
        expect(await pending).toBe(texture);
        expect(load).not.toHaveBeenCalled();
    });

    it('returns cached binary payloads without loading', async () => {
        const buffer = new ArrayBuffer(4);
        cache.set(pict, buffer);
        const harness = data as unknown as {
            getUrl(url: string): Promise<unknown>;
        };
        expect(await harness.getUrl(pict)).toBe(buffer);
        expect(load).not.toHaveBeenCalled();
    });
});

function createFakeIndexedDB(initialRecords: Map<string, { url: string; etag: string; data: unknown; timestamp: number }>) {
    const store = {
        get(key: string) {
            const req: { result?: unknown; onsuccess?: () => void; onerror?: () => void } = {};
            queueMicrotask(() => {
                req.result = initialRecords.get(key);
                req.onsuccess?.();
            });
            return req;
        },
        put(value: { url: string; etag: string; data: unknown; timestamp: number }) {
            initialRecords.set(value.url, value);
        },
    };
    const db = {
        objectStoreNames: { contains: () => true },
        createObjectStore: () => store,
        transaction: () => {
            const tx: { objectStore: () => typeof store; oncomplete?: () => void; onerror?: () => void } = {
                objectStore: () => store,
            };
            queueMicrotask(() => tx.oncomplete?.());
            return tx;
        },
    };
    return {
        open() {
            const req: { result?: typeof db; onupgradeneeded?: () => void; onsuccess?: () => void; onerror?: () => void } = {};
            queueMicrotask(() => {
                req.result = db;
                req.onsuccess?.();
            });
            return req;
        },
    };
}

describe('GameData metadata preload and retries', () => {
    let GameDataClass: typeof GameData;
    let idbRecords: Map<string, { url: string; etag: string; data: unknown; timestamp: number }>;
    let origIndexedDB: PropertyDescriptor | undefined;
    let origFetch: PropertyDescriptor | undefined;

    beforeAll(async () => {
        const documentDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'document');
        const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
        Object.defineProperty(globalThis, 'document', {
            configurable: true,
            value: { createElement: () => ({ canPlayType: () => '' }) },
        });
        Object.defineProperty(globalThis, 'window', { configurable: true, value: {} });
        try {
            const mod = await import('./GameData');
            GameDataClass = mod.GameData;
        } finally {
            if (documentDescriptor) Object.defineProperty(globalThis, 'document', documentDescriptor);
            else Reflect.deleteProperty(globalThis, 'document');
            if (windowDescriptor) Object.defineProperty(globalThis, 'window', windowDescriptor);
            else Reflect.deleteProperty(globalThis, 'window');
        }
    });

    beforeEach(() => {
        idbRecords = new Map();
        origIndexedDB = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
        origFetch = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
        Object.defineProperty(globalThis, 'indexedDB', {
            configurable: true,
            value: createFakeIndexedDB(idbRecords),
        });
    });

    afterEach(() => {
        if (origIndexedDB) Object.defineProperty(globalThis, 'indexedDB', origIndexedDB);
        else Reflect.deleteProperty(globalThis, 'indexedDB');
        if (origFetch) Object.defineProperty(globalThis, 'fetch', origFetch);
        else Reflect.deleteProperty(globalThis, 'fetch');
    });

    it('issues only a single HEAD request on preload cache miss (stale ETag)', async () => {
        idbRecords.set('/preloadData.json', {
            url: '/preloadData.json',
            etag: '"v1"',
            data: { Ship: { old: true } },
            timestamp: 1,
        });

        const calls: Array<{ url: string; method: string; cache: RequestCache | undefined }> = [];
        Object.defineProperty(globalThis, 'fetch', {
            configurable: true,
            value: async (input: string, init?: RequestInit) => {
                const method = init?.method ?? 'GET';
                calls.push({ url: input, method, cache: init?.cache });
                if (method === 'HEAD') {
                    return new Response(null, { status: 200, headers: { ETag: '"v2"' } });
                }
                return new Response(JSON.stringify({ Ship: { fresh: true } }), {
                    status: 200,
                    headers: { ETag: '"v2"', 'Content-Type': 'application/json' },
                });
            },
        });

        const shipGettable = { gotten: {} as Record<string, unknown> };
        const instance = Object.assign(Object.create(GameDataClass.prototype), {
            data: { Ship: shipGettable },
        }) as unknown as { preload(): Promise<Record<string, unknown>> };

        const result = await instance.preload();
        expect(result).toEqual({ Ship: { fresh: true } });
        expect(shipGettable.gotten).toEqual({ fresh: true });
        expect(calls).toEqual([
            { url: '/preloadData.json', method: 'HEAD', cache: 'no-cache' },
            { url: '/preloadData.json', method: 'GET', cache: 'no-cache' },
        ]);
    });

    it('reuses cached preload payload with a single HEAD request when ETag matches', async () => {
        idbRecords.set('/preloadData.json', {
            url: '/preloadData.json',
            etag: '"v2"',
            data: { Ship: { cached: true } },
            timestamp: 1,
        });

        const calls: Array<{ url: string; method: string }> = [];
        Object.defineProperty(globalThis, 'fetch', {
            configurable: true,
            value: async (input: string, init?: RequestInit) => {
                const method = init?.method ?? 'GET';
                calls.push({ url: input, method });
                return new Response(null, { status: 200, headers: { ETag: '"v2"' } });
            },
        });

        const shipGettable = { gotten: {} as Record<string, unknown> };
        const instance = Object.assign(Object.create(GameDataClass.prototype), {
            data: { Ship: shipGettable },
        }) as unknown as { preload(): Promise<Record<string, unknown>> };

        const result = await instance.preload();
        expect(result).toEqual({ Ship: { cached: true } });
        expect(shipGettable.gotten).toEqual({ cached: true });
        expect(calls).toEqual([{ url: '/preloadData.json', method: 'HEAD' }]);
    });

    it('reuses cached preload payload when HEAD returns HTTP 304 with matching ETag', async () => {
        idbRecords.set('/preloadData.json', {
            url: '/preloadData.json',
            etag: '"v2"',
            data: { Ship: { cached304: true } },
            timestamp: 1,
        });

        const calls: Array<{ url: string; method: string }> = [];
        Object.defineProperty(globalThis, 'fetch', {
            configurable: true,
            value: async (input: string, init?: RequestInit) => {
                const method = init?.method ?? 'GET';
                calls.push({ url: input, method });
                return new Response(null, { status: 304, headers: { ETag: '"v2"' } });
            },
        });

        const shipGettable = { gotten: {} as Record<string, unknown> };
        const instance = Object.assign(Object.create(GameDataClass.prototype), {
            data: { Ship: shipGettable },
        }) as unknown as { preload(): Promise<Record<string, unknown>> };

        const result = await instance.preload();
        expect(result).toEqual({ Ship: { cached304: true } });
        expect(shipGettable.gotten).toEqual({ cached304: true });
        expect(calls).toEqual([{ url: '/preloadData.json', method: 'HEAD' }]);
    });

    it('does not retry 404 or other non-retryable 4xx responses in fetchMetadataWithEtag', async () => {
        const harness = Object.create(GameDataClass.prototype) as unknown as {
            fetchMetadataWithEtag(url: string, maxRetries?: number, delayMs?: number): Promise<{ data: unknown; etag: string | null }>;
        };

        for (const status of [400, 403, 404]) {
            idbRecords.clear();
            const methods: string[] = [];
            Object.defineProperty(globalThis, 'fetch', {
                configurable: true,
                value: async (_input: string, init?: RequestInit) => {
                    methods.push(init?.method ?? 'GET');
                    return new Response('missing', { status, statusText: 'Client Error' });
                },
            });

            await expectAsync(
                harness.fetchMetadataWithEtag(`/missing-${status}.json`, 4, 1),
            ).toBeRejectedWithError(`Failed to load metadata /missing-${status}.json: ${status} Client Error`);
            expect(methods).toEqual(['GET']);
        }
    });

    it('retries transient 408, 429, and 503 responses in fetchMetadataWithEtag', async () => {
        const harness = Object.create(GameDataClass.prototype) as unknown as {
            fetchMetadataWithEtag(url: string, maxRetries?: number, delayMs?: number): Promise<{ data: unknown; etag: string | null }>;
        };

        for (const status of [408, 429, 503]) {
            idbRecords.clear();
            const methods: string[] = [];
            Object.defineProperty(globalThis, 'fetch', {
                configurable: true,
                value: async (_input: string, init?: RequestInit) => {
                    methods.push(init?.method ?? 'GET');
                    if (methods.length === 1) {
                        return new Response('retry later', { status, statusText: 'Transient' });
                    }
                    return new Response(JSON.stringify({ ok: true, status }), {
                        status: 200,
                        headers: { ETag: `"ok-${status}"` },
                    });
                },
            });

            const res = await harness.fetchMetadataWithEtag(`/transient-${status}.json`, 3, 1);
            expect(methods).toEqual(['GET', 'GET']);
            expect(res).toEqual({ data: { ok: true, status }, etag: `"ok-${status}"` });
        }
    });
});
