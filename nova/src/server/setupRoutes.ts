import * as crypto from 'crypto';
import fs from 'fs';
import * as path from 'path';
import { brotliCompress, constants as zlibConstants, gzip } from 'zlib';
import { idsPath, dataPath, settingsPrefix } from '../common/GameDataPaths';
import { GameDataInterface } from '../../../novadatainterface/GameDataInterface';
import { NovaDataType } from '../../../novadatainterface/NovaDataInterface';
import { extractEncodedShipId, PlayerStore, publicPilotId } from './player_store';
import { EncodedEntity } from 'nova_ecs/plugins/serializer_plugin';
import {
    combatLedger,
    CombatShopRequest,
    copyCombatResources,
    isShipGrantSource,
    makePlayerDataWithCombatResources as makePlayerData,
    MAX_SHOP_BATCH_QUANTITY,
} from '../nova_plugin/combat_resources';
import { isArenaMode } from '../nova_plugin/conquest_config';
import { cloneEscorts } from '../nova_plugin/escort_terms';
import {
    createInitialPlayerState,
    decodePlayerState,
    PlayerState,
    PlayerStateCodec,
    toPersistentPlayerState,
} from '../nova_plugin/player_state';
import { syncFlightRecordRevision } from '../nova_plugin/server_plugin';
import {
    binaryResponse,
    emptyResponse,
    fileResponse,
    htmlResponse,
    HttpApp,
    HttpContext,
    jsonResponse,
    readJsonBody,
    readLimitedText,
    textResponse,
    toBodyInit,
} from './http_app';
import { negotiateEncoding, setupHttpLimiter, UNCOMPRESSIBLE_ASSET_PATTERN } from './http_limiter';
import { DebugRouteOptions, setupDebugRoutes } from './debug_routes';
import { LosslessWebPCache } from './lossless_webp';
import { summarizeSnapshot } from '../nova_plugin/player_data_projection';
import { normalizeRealmMode } from '../nova_plugin/realm';
import { PlanetBarChatStore } from './planet_bar_chat';
import { recordServerLog, redactPilotToken, redactSensitiveTokens } from './server_log_buffer';
import { injectPerfStatsMeta, isProductionEnv, perfStatsEnabledFromEnv } from '../common/perf_stats';
import { installPerfStats } from './perf_stats_route';

export { negotiateEncoding };

export interface SetupPerfStatsOptions {
    enabled?: boolean;
    env?: Record<string, string | undefined>;
    defaultDir?: string;
}

export const IMMUTABLE_ASSET_CACHE =
    'public, max-age=31536000, immutable';
export const REVALIDATE_METADATA_CACHE =
    'public, max-age=86400, stale-while-revalidate=604800';

const MIN_COMPRESSIBLE_BYTES = 256;
const PLAYER_JSON_MAX_BYTES = 10 * 1024 * 1024;
const CLIENT_ERROR_MAX_BYTES = 1024 * 1024;

export function gameDataCacheControl(requestPath: string): string {
    return /\.(?:png|webp|mp3)$/i.test(requestPath)
        ? IMMUTABLE_ASSET_CACHE
        : REVALIDATE_METADATA_CACHE;
}

function compressBuffer(
    data: Buffer,
    encoding: 'br' | 'gzip',
    maxCompression = false,
): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        if (encoding === 'br') {
            brotliCompress(data, {
                params: {
                    [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
                    [zlibConstants.BROTLI_PARAM_QUALITY]: maxCompression ? 11 : 4,
                    [zlibConstants.BROTLI_PARAM_SIZE_HINT]: data.length,
                },
            }, (err, res) => err ? reject(err) : resolve(res));
        } else {
            gzip(data, { level: maxCompression ? 9 : 6 }, (err, res) =>
                err ? reject(err) : resolve(res));
        }
    });
}

function stripWeakPrefix(tag: string): string {
    const trimmed = tag.trim();
    return trimmed.startsWith('W/') ? trimmed.slice(2) : trimmed;
}

/**
 * RFC 9110 §13.1.2 weak comparison for `If-None-Match` (`*`, comma-separated
 * lists, and `W/` weak ETag prefixes).
 */
export function ifNoneMatchMatches(
    headerValue: string | null | undefined,
    currentEtag: string,
): boolean {
    if (!headerValue) {
        return false;
    }
    const trimmed = headerValue.trim();
    if (!trimmed) {
        return false;
    }
    if (trimmed === '*') {
        return true;
    }
    const target = stripWeakPrefix(currentEtag);
    // Split on commas outside double quotes (ETags are opaque quoted strings).
    let inQuotes = false;
    let start = 0;
    for (let i = 0; i <= trimmed.length; i++) {
        const ch = trimmed[i];
        if (ch === '"') {
            inQuotes = !inQuotes;
        } else if ((!inQuotes && ch === ',') || i === trimmed.length) {
            const candidate = trimmed.slice(start, i).trim();
            if (candidate && stripWeakPrefix(candidate) === target) {
                return true;
            }
            start = i + 1;
        }
    }
    return false;
}

function appendVaryHeader(headers: Headers, value: string): void {
    const existing = headers.get('vary');
    if (!existing) {
        headers.set('vary', value);
        return;
    }
    const tokens = existing.split(',').map(v => v.trim().toLowerCase());
    if (!tokens.includes(value.toLowerCase())) {
        headers.set('vary', `${existing}, ${value}`);
    }
}

/**
 * Serves GameData and gameplay HTTP routes on a Bun-backed `HttpApp`.
 */
export function setupRoutes(
    gameData: GameDataInterface,
    app: HttpApp,
    htmlPath: string,
    bundlePath: string,
    bundleMapPath: string,
    settingsPath: string,
    novaDataPath?: string,
    playerStore?: PlayerStore,
    debug: DebugRouteOptions = {},
    perfStats?: SetupPerfStatsOptions,
) {
    return new GameDataServer(
        gameData,
        app,
        htmlPath,
        bundlePath,
        bundleMapPath,
        settingsPath,
        novaDataPath,
        playerStore,
        debug,
        perfStats,
    );
}

interface CachedCompressedAsset {
    mtimeMs: number;
    raw: Buffer;
    gzip: Buffer;
    br: Buffer;
    etag: string;
}

// This is a helper class used by `setupRoutes`
class GameDataServer {
    private readonly losslessWebP = new LosslessWebPCache();
    private readonly barChat = new PlanetBarChatStore();
    private readonly compressedFileCache = new Map<string, Promise<CachedCompressedAsset>>();
    private readonly compressedFileMtime = new Map<string, number>();
    private preloadedBuffers?: Promise<{ json: Buffer; gzip: Buffer; br: Buffer; etag: string }>;
    private cachedIdsBuffers?: {
        idsRef: object;
        promise: Promise<{ json: Buffer; gzip: Buffer; br: Buffer; etag: string }>;
    };
    private cachedIndexHtml?: { htmlMtimeMs: number; bundleMtimeMs: number; html: string };
    private cachedIdsRef?: object;
    private cachedIdSets = new Map<string, Set<string>>();

    private async getCachedFile(filePath: string): Promise<CachedCompressedAsset> {
        const stat = await fs.promises.stat(filePath);
        const mtimeMs = stat.mtimeMs;
        const cached = this.compressedFileCache.get(filePath);
        if (cached && this.compressedFileMtime.get(filePath) === mtimeMs) {
            return cached;
        }
        this.compressedFileMtime.set(filePath, mtimeMs);
        const promise = (async (): Promise<CachedCompressedAsset> => {
            const raw = await fs.promises.readFile(filePath);
            const [gzipBuf, brBuf] = await Promise.all([
                compressBuffer(raw, 'gzip', true),
                compressBuffer(raw, 'br', true),
            ]);
            const hash = crypto.createHash('md5').update(raw).digest('hex');
            const etag = `"${raw.length.toString(16)}-${hash.slice(0, 16)}"`;
            return { mtimeMs, raw, gzip: gzipBuf, br: brBuf, etag };
        })();
        this.compressedFileCache.set(filePath, promise);
        void promise.catch(() => {
            if (this.compressedFileCache.get(filePath) === promise) {
                this.compressedFileCache.delete(filePath);
                this.compressedFileMtime.delete(filePath);
            }
        });
        return promise;
    }

    private sendNegotiatedBuffers(
        ctx: HttpContext,
        options: {
            raw: Buffer;
            gzip: Buffer;
            br: Buffer;
            etag: string;
            contentType: string;
            cacheControl?: string;
        },
    ): Response {
        const headers = new Headers();
        if (options.cacheControl !== undefined) {
            headers.set('Cache-Control', options.cacheControl);
        }
        headers.set('ETag', options.etag);
        headers.set('Vary', 'Accept-Encoding');

        if (ifNoneMatchMatches(ctx.req.headers.get('if-none-match'), options.etag)) {
            return new Response(null, { status: 304, headers });
        }

        const encoding = negotiateEncoding(ctx.req.headers.get('accept-encoding'));
        headers.set('Content-Type', options.contentType);
        let selected: Buffer;
        if (encoding === 'br' && options.br.length < options.raw.length) {
            headers.set('Content-Encoding', 'br');
            selected = options.br;
        } else if (encoding === 'gzip' && options.gzip.length < options.raw.length) {
            headers.set('Content-Encoding', 'gzip');
            selected = options.gzip;
        } else {
            selected = options.raw;
        }
        headers.set('Content-Length', String(selected.length));
        return new Response(ctx.method === 'HEAD' ? null : toBodyInit(selected), {
            status: 200,
            headers,
        });
    }

    private async serveCompressedAsset(
        ctx: HttpContext,
        filePath: string,
        contentType: string,
        cacheControl: (mtimeMs: number) => string,
    ): Promise<Response> {
        try {
            const asset = await this.getCachedFile(filePath);
            return this.sendNegotiatedBuffers(ctx, {
                raw: asset.raw,
                gzip: asset.gzip,
                br: asset.br,
                etag: asset.etag,
                contentType,
                cacheControl: cacheControl(asset.mtimeMs),
            });
        } catch {
            return textResponse('Not found', 404);
        }
    }

    private async getIdsBuffers(): Promise<{ json: Buffer; gzip: Buffer; br: Buffer; etag: string }> {
        const ids = await this.gameData.ids;
        const cached = this.cachedIdsBuffers;
        if (cached && cached.idsRef === ids) {
            return cached.promise;
        }
        const promise = (async () => {
            const json = Buffer.from(JSON.stringify(ids), 'utf8');
            const [gzipBuf, brBuf] = await Promise.all([
                compressBuffer(json, 'gzip', false),
                compressBuffer(json, 'br', false),
            ]);
            const hash = crypto.createHash('md5').update(json).digest('hex');
            const etag = `W/"${json.length.toString(16)}-${hash.slice(0, 16)}"`;
            return { json, gzip: gzipBuf, br: brBuf, etag };
        })();
        this.cachedIdsBuffers = { idsRef: ids, promise };
        void promise.catch(() => {
            if (this.cachedIdsBuffers?.promise === promise) {
                this.cachedIdsBuffers = undefined;
            }
        });
        return promise;
    }

    private getPreloadedBuffers(): Promise<{ json: Buffer; gzip: Buffer; br: Buffer; etag: string }> {
        if (!this.preloadedBuffers) {
            const promise = (async () => {
                const data = this.gameData.preloadData ? await this.gameData.preloadData : {};
                const jsonString = JSON.stringify(data);
                const json = Buffer.from(jsonString, 'utf8');
                const [gzipBuf, brBuf] = await Promise.all([
                    compressBuffer(json, 'gzip', true),
                    compressBuffer(json, 'br', true),
                ]);
                const hash = crypto.createHash('md5').update(json).digest('hex');
                const etag = `W/"${json.length.toString(16)}-${hash.slice(0, 16)}"`;
                return { json, gzip: gzipBuf, br: brBuf, etag };
            })();
            this.preloadedBuffers = promise;
            void promise.catch(() => {
                if (this.preloadedBuffers === promise) {
                    this.preloadedBuffers = undefined;
                }
            });
        }
        return this.preloadedBuffers;
    }

    private async getIndexHtml(): Promise<string> {
        const [htmlStat, bundleStat] = await Promise.all([
            fs.promises.stat(this.htmlPath),
            fs.promises.stat(this.bundlePath),
        ]);
        const cached = this.cachedIndexHtml;
        if (
            cached
            && cached.htmlMtimeMs === htmlStat.mtimeMs
            && cached.bundleMtimeMs === bundleStat.mtimeMs
        ) {
            return cached.html;
        }
        const rawHtml = await fs.promises.readFile(this.htmlPath, 'utf8');
        const bundleVersion = Math.floor(bundleStat.mtimeMs);
        let html = rawHtml.replace(
            'browser_bundle.js',
            `browser_bundle.js?v=${bundleVersion}`,
        );
        html = injectPerfStatsMeta(html, this.perfStatsEnabled);
        this.cachedIndexHtml = {
            htmlMtimeMs: htmlStat.mtimeMs,
            bundleMtimeMs: bundleStat.mtimeMs,
            html,
        };
        return html;
    }

    private async validIdsForType(name: string): Promise<Set<string> | undefined> {
        const ids = await this.gameData.ids;
        if (this.cachedIdsRef !== ids) {
            this.cachedIdsRef = ids;
            this.cachedIdSets.clear();
        }
        let idSet = this.cachedIdSets.get(name);
        if (!idSet) {
            const list = (ids as Record<string, unknown>)[name];
            if (!Array.isArray(list)) {
                return undefined;
            }
            idSet = new Set(list as string[]);
            this.cachedIdSets.set(name, idSet);
        }
        return idSet;
    }

    private readonly perfStatsEnabled: boolean;
    readonly perfStatsStatus: string;

    constructor(
        private readonly gameData: GameDataInterface,
        private readonly app: HttpApp,
        private readonly htmlPath: string,
        private readonly bundlePath: string,
        private readonly bundleMapPath: string,
        private readonly settingsPath: string,
        private readonly novaDataPath?: string,
        private readonly playerStore?: PlayerStore,
        private readonly debug: DebugRouteOptions = {},
        private readonly perfStatsOptions: SetupPerfStatsOptions = {},
    ) {
        const env = perfStatsOptions.env ?? process.env;
        this.perfStatsEnabled = isProductionEnv(env)
            ? false
            : (perfStatsOptions.enabled ?? perfStatsEnabledFromEnv(env));
        this.perfStatsStatus = this.setupRoutes(env);
    }

    private setupRoutes(env: Record<string, string | undefined>): string {
        // The order in which wrappers and routes are set up matters.
        // Outermost wrapper: HTTP rate & wire-byte limiter (measures compressed wire bytes).
        setupHttpLimiter(this.app);

        // Access logging wrapper
        this.app.wrap(async (ctx, next) => {
            const start = Date.now();
            const res = await next();
            const duration = Date.now() - start;
            if (
                res.status >= 400
                || ctx.path.startsWith('/player')
                || ctx.path.startsWith('/api')
                || ctx.path === '/client-error'
                || duration > 150
            ) {
                // Never write debug or player tokens to the access log.
                const url = redactSensitiveTokens(ctx.url.pathname + ctx.url.search);
                const level = res.status >= 500 ? 'ERROR' : res.status >= 400 ? 'WARN' : 'INFO';
                console.log(`[${new Date().toISOString()}] [${level}] [HTTP] ${ctx.method} ${url} ${res.status} (${duration}ms)`);
                if (res.status >= 400) {
                    recordServerLog(
                        res.status >= 500 ? 'error' : 'warn',
                        'http',
                        `${ctx.method} ${url} ${res.status} (${duration}ms)`,
                    );
                }
            }
            return res;
        });

        // Dynamic text/JSON response compression wrapper (Brotli / Gzip)
        this.app.wrap(async (ctx, next) => {
            const preferred = negotiateEncoding(ctx.req.headers.get('accept-encoding'));
            if (!preferred || UNCOMPRESSIBLE_ASSET_PATTERN.test(ctx.path)) {
                return next();
            }
            const res = await next();
            if (
                res.status === 204
                || res.status === 304
                || res.headers.has('content-encoding')
                || res.body === null
            ) {
                return res;
            }
            const contentType = res.headers.get('content-type') ?? '';
            const compressible = /^(text\/|application\/(json|javascript|xml)|image\/svg\+xml)/
                .test(contentType);
            if (!compressible) {
                return res;
            }
            const declaredLength = res.headers.get('content-length');
            if (declaredLength !== null && Number(declaredLength) < MIN_COMPRESSIBLE_BYTES) {
                return res;
            }

            const raw = Buffer.from(await res.arrayBuffer());
            if (raw.length < MIN_COMPRESSIBLE_BYTES) {
                const headers = new Headers(res.headers);
                headers.set('content-length', String(raw.length));
                return new Response(ctx.method === 'HEAD' ? null : toBodyInit(raw), {
                    status: res.status,
                    statusText: res.statusText,
                    headers,
                });
            }

            try {
                const compressed = await compressBuffer(raw, preferred, false);
                const headers = new Headers(res.headers);
                if (compressed.length < raw.length) {
                    headers.set('Content-Encoding', preferred);
                    appendVaryHeader(headers, 'Accept-Encoding');
                    headers.set('Content-Length', String(compressed.length));
                    return new Response(ctx.method === 'HEAD' ? null : toBodyInit(compressed), {
                        status: res.status,
                        statusText: res.statusText,
                        headers,
                    });
                }
                headers.set('Content-Length', String(raw.length));
                return new Response(ctx.method === 'HEAD' ? null : toBodyInit(raw), {
                    status: res.status,
                    statusText: res.statusText,
                    headers,
                });
            } catch {
                const headers = new Headers(res.headers);
                headers.set('Content-Length', String(raw.length));
                return new Response(ctx.method === 'HEAD' ? null : toBodyInit(raw), {
                    status: res.status,
                    statusText: res.statusText,
                    headers,
                });
            }
        });

        this.app.get(path.posix.join(dataPath, ':name/:item.png'), ctx => this.requestFulfiller(ctx));
        this.app.get(path.posix.join(dataPath, ':name/:item.webp'), ctx => this.requestFulfiller(ctx));
        this.app.get(path.posix.join(dataPath, ':name/:item.json'), ctx => this.requestFulfiller(ctx));
        this.app.get(path.posix.join(dataPath, ':name/:item.mp3'), ctx => this.requestFulfiller(ctx));
        this.app.get(path.posix.join(dataPath, ':name/:item'), ctx => this.requestFulfiller(ctx));
        this.app.get(idsPath + '.json', async ctx => {
            const { json, gzip: gzipBuf, br: brBuf, etag } = await this.getIdsBuffers();
            return this.sendNegotiatedBuffers(ctx, {
                raw: json,
                gzip: gzipBuf,
                br: brBuf,
                etag,
                contentType: 'application/json; charset=utf-8',
                cacheControl: REVALIDATE_METADATA_CACHE,
            });
        });

        if (this.novaDataPath) {
            this.app.get('/music/Nova%20Music.mp3', async () => {
                const filePath = path.join(this.novaDataPath!, 'Nova Files', 'Nova Music.mp3');
                const res = await fileResponse(filePath, {
                    'Cache-Control': IMMUTABLE_ASSET_CACHE,
                }, 'audio/mpeg');
                return res ?? textResponse('Not found', 404);
            });
        }

        this.app.all('/preloadData.json', async ctx => {
            try {
                const { json, gzip: gzipBuf, br: brBuf, etag } = await this.getPreloadedBuffers();
                return this.sendNegotiatedBuffers(ctx, {
                    raw: json,
                    gzip: gzipBuf,
                    br: brBuf,
                    etag,
                    contentType: 'application/json; charset=utf-8',
                    cacheControl: REVALIDATE_METADATA_CACHE,
                });
            } catch {
                return textResponse('Failed to serve preload data', 500);
            }
        });

        // Serve controls.json directly from settingsPath (honors custom paths in tests)
        this.app.get('/settings/controls.json', async () => {
            const res = await fileResponse(this.settingsPath, {
                'Cache-Control': 'no-cache',
            }, 'application/json; charset=utf-8');
            return res ?? textResponse('Not found', 404);
        });

        const settingsDir = path.resolve(path.dirname(this.settingsPath));
        this.app.use(settingsPrefix, async ctx => {
            if (ctx.method !== 'GET' && ctx.method !== 'HEAD') {
                return textResponse('Not found', 404);
            }
            const prefixWithSlash = settingsPrefix.endsWith('/') ? settingsPrefix : `${settingsPrefix}/`;
            if (!ctx.path.startsWith(prefixWithSlash)) {
                return textResponse('Not found', 404);
            }
            let relPath: string;
            try {
                relPath = decodeURIComponent(ctx.path.slice(prefixWithSlash.length));
            } catch {
                return textResponse('Bad Request', 400);
            }
            if (!relPath || relPath.includes('\0')) {
                return textResponse('Not found', 404);
            }
            const resolved = path.resolve(settingsDir, relPath);
            if (!resolved.startsWith(settingsDir + path.sep)) {
                return textResponse('Not found', 404);
            }
            const res = await fileResponse(resolved, { 'Cache-Control': 'no-cache' });
            return res ?? textResponse('Not found', 404);
        });

        this.app.post('/client-error', async ctx => {
            const rawText = await readLimitedText(ctx.req, CLIENT_ERROR_MAX_BYTES);
            let payload: unknown = rawText;
            try {
                payload = JSON.parse(rawText);
            } catch {}
            const obj = (payload && typeof payload === 'object')
                ? payload as Record<string, unknown>
                : { message: String(payload) };
            const pilotTag = obj.playerToken
                ? `[${redactPilotToken(String(obj.playerToken))}] `
                : '';
            const detail = redactSensitiveTokens(
                `[sys:${obj.systemId || 'none'}] [ctx:${obj.context || 'general'}] ${pilotTag}${obj.message}${obj.url ? ` (at ${obj.url})` : ''}${obj.stack ? `\nStack: ${obj.stack}` : ''}`,
            );
            recordServerLog('error', 'client-error', detail);
            console.error(`[CLIENT TELEMETRY] [${new Date().toISOString()}] ${detail}`);
            return emptyResponse(204);
        });

        // Mount /perf_stats BEFORE player routes and before the '/' catch-all
        // so production 404s without reading the body and dev enforces its own
        // 16 KB limit and pre-parse rate limiter.
        const perfStatsDefaultDir = this.perfStatsOptions.defaultDir
            ?? path.resolve(path.dirname(this.bundlePath), '..', 'perf_stats');
        const perfStatsStatus = installPerfStats(this.app, {
            enabled: this.perfStatsEnabled,
            env,
            defaultDir: perfStatsDefaultDir,
        });

        if (this.playerStore) {
            this.app.post('/player/combat/shop', async ctx => {
                const rawBody = await readJsonBody(ctx.req, PLAYER_JSON_MAX_BYTES);
                const body = (rawBody && typeof rawBody === 'object')
                    ? rawBody as Record<string, any>
                    : undefined;
                const token = body?.token;
                const decoded = decodePlayerState(body?.state);
                const validActions = [
                    'open', 'close', 'buy', 'sell', 'ship', 'refuel', 'recover', 'sync', 'grant', 'sell_hangar', 'hire_escort',
                    'fleet_buy_ship', 'fleet_sell_ship', 'fleet_swap_flagship', 'fleet_buy_outfit', 'fleet_sell_outfit', 'fleet_refill_ammo',
                ];
                const validResolveActions = [
                    'open', 'close', 'buy', 'sell', 'ship', 'refuel', 'grant', 'sell_hangar', 'hire_escort',
                    'fleet_buy_ship', 'fleet_sell_ship', 'fleet_swap_flagship', 'fleet_buy_outfit', 'fleet_sell_outfit', 'fleet_refill_ammo',
                ];
                const itemRequiredActions = [
                    'sell_hangar', 'hire_escort', 'fleet_buy_ship', 'fleet_sell_ship', 'fleet_swap_flagship',
                    'fleet_buy_outfit', 'fleet_sell_outfit', 'fleet_refill_ammo',
                ];
                if (
                    typeof token !== 'string' || decoded._tag === 'Left'
                    || typeof body?.planet !== 'string'
                    || !Number.isSafeInteger(body?.revision)
                    || !validActions.includes(body?.action)
                    || body?.item !== undefined && typeof body.item !== 'string'
                    || body?.escortId !== undefined && typeof body.escortId !== 'string'
                    || body?.quantity !== undefined && (!Number.isSafeInteger(body.quantity) || body.quantity <= 0)
                    || (body?.action === 'buy' || body?.action === 'sell' || body?.action === 'fleet_buy_outfit' || body?.action === 'fleet_sell_outfit')
                        && body?.quantity !== undefined
                        && body.quantity > MAX_SHOP_BATCH_QUANTITY
                    || itemRequiredActions.includes(body?.action) && typeof body?.item !== 'string'
                    || (body?.action === 'fleet_buy_outfit' || body?.action === 'fleet_sell_outfit') && typeof body?.escortId !== 'string'
                    || body?.action === 'grant' && (typeof body?.item !== 'string' || !isShipGrantSource(body?.source))
                    || body?.source !== undefined && !isShipGrantSource(body?.source)
                    || body?.resolveAction !== undefined && !validResolveActions.includes(body.resolveAction)
                ) {
                    return textResponse('Invalid combat transaction', 400);
                }
                try {
                    const result = await combatLedger(this.playerStore!, this.gameData).transact(token, {
                        action: body.action,
                        planet: body.planet,
                        revision: body.revision,
                        item: body.item,
                        escortId: body.escortId,
                        quantity: body.quantity,
                        outfits: body.outfits,
                        resolveAction: body.resolveAction,
                        source: body.source,
                        state: decoded.right,
                    } as CombatShopRequest);
                    return jsonResponse(result);
                } catch (error) {
                    return textResponse(
                        error instanceof Error ? error.message : 'Combat transaction rejected',
                        409,
                    );
                }
            });

            this.app.get('/player/state', async ctx => {
                const token = ctx.url.searchParams.get('token') ?? undefined;
                if (!token) {
                    return textResponse('Missing player token', 400);
                }
                const [player, quarantine] = await Promise.all([
                    this.playerStore!.get(token),
                    this.playerStore!.quarantine?.(token)
                        ?? Promise.resolve('none' as const),
                ]);
                if (!player && quarantine === 'none') {
                    return textResponse('Player not found', 404);
                }
                return jsonResponse(makePlayerData('persisted', {
                    pilotId: publicPilotId(token),
                    ...(player === undefined ? {} : {
                        state: player,
                        savedAt: player.savedAt,
                        ship: player.ship,
                        snapshots: player.snapshots,
                    }),
                    quarantine,
                }));
            });

            // The server's template for a brand-new pilot (default chär).
            this.app.get('/player/new-pilot', async () => jsonResponse(
                PlayerStateCodec.encode(
                    await this.playerStore!.startingState() as PlayerState,
                ),
            ));

            this.app.get('/player/snapshots', async ctx => {
                const token = ctx.url.searchParams.get('token') ?? undefined;
                if (!token) {
                    return textResponse('Missing player token', 400);
                }
                const snapshots = await this.playerStore!.getSnapshots(token);
                return jsonResponse(snapshots.map(summarizeSnapshot));
            });

            this.app.post('/player/snapshots', async ctx => {
                const rawBody = await readJsonBody(ctx.req, PLAYER_JSON_MAX_BYTES);
                const body = (rawBody && typeof rawBody === 'object')
                    ? rawBody as Record<string, any>
                    : undefined;
                const token = typeof body?.token === 'string'
                    ? body.token : undefined;
                if (!token) {
                    return textResponse('Missing player token', 400);
                }
                const state = body?.state;
                if (!state || typeof state !== 'object') {
                    return textResponse('Missing pilot state', 400);
                }
                const reason = body?.reason === 'landing'
                    || body?.reason === 'manual'
                    ? body.reason
                    : 'manual';
                const existing = await this.playerStore!.get(token);
                const baseline = existing ?? await this.playerStore!.startingState();
                // Before the first flight migration, only the existing disk
                // record is a trusted legacy ammo seed, never an HTTP upload.
                const protectedState = {
                    ...state,
                    fuel: baseline.fuel,
                    shipId: baseline.shipId,
                    ...(isArenaMode(baseline)
                        ? {
                            credits: baseline.credits,
                            kills: baseline.kills,
                            holds: baseline.holds,
                            cargoCapacity: baseline.cargoCapacity,
                            escorts: cloneEscorts(baseline.escorts),
                            gameDate: baseline.gameDate,
                            ...(baseline.installedOutfits !== undefined
                                ? { installedOutfits: { ...baseline.installedOutfits } }
                                : {}),
                        }
                        : {}),
                    combatResources: existing?.combatResources,
                };
                const ship = body?.ship;
                let decodedShip: EncodedEntity | undefined;
                if (ship !== undefined) {
                    const shipResult = EncodedEntity.decode(ship);
                    if (shipResult._tag === 'Left') {
                        return textResponse('Invalid ship snapshot', 400);
                    }
                    decodedShip = shipResult.right;
                }
                const replaceCurrent = body?.replaceCurrent;
                const replaceShip = body?.replaceShip;
                let decodedReplaceShip: EncodedEntity | undefined;
                if (replaceCurrent && typeof replaceCurrent === 'object' && replaceShip !== undefined) {
                    const replaceShipResult = EncodedEntity.decode(replaceShip);
                    if (replaceShipResult._tag === 'Left') {
                        return textResponse('Invalid replacement ship', 400);
                    }
                    decodedReplaceShip = replaceShipResult.right;
                }
                const matchesBaselineHull = (candidate: EncodedEntity | undefined): EncodedEntity | undefined => {
                    if (!candidate) return undefined;
                    const candidateHull = extractEncodedShipId(candidate);
                    if (candidateHull !== undefined && candidateHull !== baseline.shipId) {
                        return undefined;
                    }
                    return candidate;
                };
                const encodedShip = existing?.combatResources
                    ? matchesBaselineHull(decodedShip)
                    : existing?.ship;
                try {
                    await this.playerStore!.archiveSnapshot(
                        token,
                        protectedState,
                        encodedShip,
                        reason,
                    );
                } catch (error) {
                    console.error('Pilot archive failed', error);
                    return textResponse('Pilot archive failed', 500);
                }
                if (replaceCurrent && typeof replaceCurrent === 'object') {
                    const encodedReplaceShip = isArenaMode(baseline)
                        ? existing?.ship
                        : (existing?.combatResources
                            ? matchesBaselineHull(decodedReplaceShip)
                            : existing?.ship);
                    try {
                        const decoded = decodePlayerState(replaceCurrent);
                        if (decoded._tag === 'Left') throw new Error('Invalid replacement pilot');
                        const defaults = createInitialPlayerState();
                        const starting = await this.playerStore!.startingState();
                        const isFreshPilot = [defaults, starting].some(template =>
                            replaceCurrent.shipId === template.shipId
                            && replaceCurrent.gameDate === template.gameDate);
                        if (!replaceCurrent.combatResources && !replaceShip && isFreshPilot) {
                            // Explicit New Pilot resets the entire economy to
                            // server defaults, retaining only identity choices.
                            await combatLedger(this.playerStore!, this.gameData).startNewPilot(token, {
                                pilotName: decoded.right.pilotName,
                                shipName: decoded.right.shipName,
                                gender: decoded.right.gender,
                                ...(decoded.right.gameMode ? { gameMode: decoded.right.gameMode } : {}),
                                ...(decoded.right.conquestFaction ? { conquestFaction: decoded.right.conquestFaction } : {}),
                            });
                        } else {
                            const nextSavedState = {
                                ...toPersistentPlayerState(decoded.right),
                                fuel: baseline.fuel,
                                shipId: baseline.shipId,
                                credits: baseline.credits,
                                kills: baseline.kills,
                                gameMode: baseline.gameMode,
                                ...(isArenaMode(baseline)
                                    ? {
                                        holds: baseline.holds,
                                        cargoCapacity: baseline.cargoCapacity,
                                        escorts: cloneEscorts(baseline.escorts),
                                        gameDate: baseline.gameDate,
                                        ...(baseline.installedOutfits !== undefined
                                            ? { installedOutfits: { ...baseline.installedOutfits } }
                                            : {}),
                                    }
                                    : (existing?.combatResources
                                        ? {
                                            cargoCapacity: baseline.cargoCapacity,
                                            escorts: baseline.escorts !== undefined
                                                ? cloneEscorts(baseline.escorts)
                                                : undefined,
                                        }
                                        : {})),
                                ...(existing?.planetHangar !== undefined
                                    ? { planetHangar: existing.planetHangar }
                                    : {}),
                                combatResources: existing?.combatResources,
                            };
                            const savedRevision = await this.playerStore!.save(
                                token,
                                nextSavedState,
                                encodedReplaceShip,
                            );
                            const sanitizedPersisted = await this.playerStore!.get(token);
                            const liveAuthority = combatLedger(this.playerStore!, this.gameData).getSync(token);
                            if (liveAuthority && !liveAuthority.retired) {
                                liveAuthority.state = (sanitizedPersisted
                                    ? toPersistentPlayerState(sanitizedPersisted)
                                    : nextSavedState) as PlayerState;
                                liveAuthority.storeRevision = savedRevision;
                                syncFlightRecordRevision(liveAuthority, savedRevision);
                            }
                        }
                    } catch (error) {
                        console.error('Pilot switch save failed', error);
                        return textResponse('Pilot switch save failed', 500);
                    }
                }
                const snapshots = await this.playerStore!.getSnapshots(token);
                return jsonResponse(snapshots.map(summarizeSnapshot));
            });

            this.app.post('/player/snapshots/:snapshotId/restore', async ctx => {
                const rawBody = await readJsonBody(ctx.req, PLAYER_JSON_MAX_BYTES);
                const body = (rawBody && typeof rawBody === 'object')
                    ? rawBody as Record<string, unknown>
                    : undefined;
                const token = typeof body?.token === 'string'
                    ? body.token : undefined;
                if (!token) {
                    return textResponse('Missing player token', 400);
                }
                const snapshotId = ctx.params.snapshotId ?? '';
                const player = await this.playerStore!.restoreSnapshot(token, snapshotId);
                if (!player) {
                    return textResponse('Snapshot not found', 404);
                }
                const liveAuthority = combatLedger(this.playerStore!, this.gameData).getSync(token);
                if (liveAuthority && !liveAuthority.retired) {
                    const synced = toPersistentPlayerState(player) as PlayerState;
                    synced.combatResources = copyCombatResources(liveAuthority.balance);
                    synced.fuel = liveAuthority.balance.fuel;
                    synced.shipId = liveAuthority.balance.shipId;
                    synced.credits = player.credits;
                    liveAuthority.state = synced;
                    liveAuthority.clearLandingState();
                    liveAuthority.receipts.clear();
                    syncFlightRecordRevision(liveAuthority, player.revision);
                }
                return jsonResponse(makePlayerData('persisted', {
                    pilotId: publicPilotId(token),
                    state: player,
                    savedAt: player.savedAt,
                    ship: player.ship,
                    snapshots: player.snapshots,
                }));
            });

            this.app.get('/api/galaxy/pilots', async ctx => {
                try {
                    const rawMode = ctx.url.searchParams.get('gameMode') ?? undefined;
                    const gameMode = rawMode ? normalizeRealmMode(rawMode) : undefined;
                    const list = await this.playerStore!.getAllPilotsSummary?.(gameMode) ?? [];
                    return jsonResponse(list);
                } catch (error) {
                    console.error('Failed to get pilot directory', error);
                    return textResponse('Failed to get pilot directory', 500);
                }
            });

            this.app.get('/api/bar/chat', async ctx => {
                const rawPlanetId = ctx.url.searchParams.get('planetId')?.trim() ?? '';
                if (!rawPlanetId || rawPlanetId.length > 64) {
                    return textResponse('Missing or invalid planetId', 400);
                }
                const gameMode = normalizeRealmMode(
                    ctx.url.searchParams.get('gameMode') ?? undefined,
                );
                const headerToken = ctx.req.headers.get('x-nova-player-token')?.trim();
                if (headerToken) {
                    const stored = await this.playerStore!.get(headerToken);
                    if (stored) {
                        const snapshot = this.barChat.heartbeat(gameMode, rawPlanetId, {
                            pilotId: publicPilotId(headerToken),
                            pilotName: stored.pilotName,
                            shipId: stored.shipId,
                        });
                        return jsonResponse(snapshot);
                    }
                }
                return jsonResponse(this.barChat.snapshot(gameMode, rawPlanetId));
            });

            this.app.post('/api/bar/chat', async ctx => {
                const rawBody = await readJsonBody(ctx.req, PLAYER_JSON_MAX_BYTES);
                const body = (rawBody && typeof rawBody === 'object')
                    ? rawBody as Record<string, unknown>
                    : undefined;
                const token = typeof body?.token === 'string' ? body.token.trim() : '';
                const planetId = typeof body?.planetId === 'string' ? body.planetId.trim() : '';
                if (!token) {
                    return textResponse('Missing player token', 401);
                }
                if (!planetId || planetId.length > 64) {
                    return textResponse('Missing or invalid planetId', 400);
                }
                const stored = await this.playerStore!.get(token);
                if (!stored) {
                    return textResponse('Unknown pilot session', 401);
                }
                const gameMode = normalizeRealmMode(body?.gameMode ?? stored.gameMode);
                const result = this.barChat.postMessage(
                    gameMode,
                    planetId,
                    {
                        pilotId: publicPilotId(token),
                        pilotName: stored.pilotName,
                        shipId: stored.shipId,
                    },
                    body?.text,
                );
                if (!result.ok) {
                    return textResponse(result.error, result.status);
                }
                return jsonResponse({
                    message: result.message,
                    snapshot: result.snapshot,
                });
            });

            this.app.post('/api/bar/leave', async ctx => {
                const rawBody = await readJsonBody(ctx.req, PLAYER_JSON_MAX_BYTES);
                const body = (rawBody && typeof rawBody === 'object')
                    ? rawBody as Record<string, unknown>
                    : undefined;
                const token = typeof body?.token === 'string' ? body.token.trim() : '';
                const planetId = typeof body?.planetId === 'string' ? body.planetId.trim() : '';
                if (!token || !planetId || planetId.length > 64) {
                    return emptyResponse(204);
                }
                const gameMode = normalizeRealmMode(body?.gameMode);
                this.barChat.leave(gameMode, planetId, publicPilotId(token));
                return emptyResponse(204);
            });
        }

        setupDebugRoutes(
            this.app,
            this.gameData,
            this.playerStore,
            this.debug,
            64 * 1024,
        );

        const chunksDir = path.join(path.dirname(this.bundlePath), 'chunks');
        this.app.get('/chunks/:chunkFile', async ctx => {
            const rawName = ctx.params.chunkFile ?? '';
            if (!/^[A-Za-z0-9._-]+\.js(?:\.map)?$/.test(rawName)) {
                return textResponse('Invalid chunk name', 400);
            }
            const chunkPath = path.join(chunksDir, rawName);
            const contentType = rawName.endsWith('.map')
                ? 'application/json; charset=utf-8'
                : 'application/javascript; charset=utf-8';
            return this.serveCompressedAsset(
                ctx,
                chunkPath,
                contentType,
                () => IMMUTABLE_ASSET_CACHE,
            );
        });

        const assetsDir = path.join(path.dirname(this.bundlePath), 'assets');
        this.app.get('/assets/:assetFile', async ctx => {
            const rawName = ctx.params.assetFile ?? '';
            if (!/^[A-Za-z0-9._-]+\.(?:webp|png|jpg|jpeg)$/.test(rawName)) {
                return textResponse('Invalid asset name', 400);
            }
            const assetPath = path.join(assetsDir, rawName);
            const res = await fileResponse(assetPath, {
                'Cache-Control': 'public, max-age=86400',
            });
            return res ?? textResponse('Asset not found', 404);
        });

        this.app.use('/browser_bundle.js', async ctx => this.serveCompressedAsset(
            ctx,
            this.bundlePath,
            'application/javascript; charset=utf-8',
            mtimeMs => ctx.url.searchParams.get('v') === String(Math.floor(mtimeMs))
                ? IMMUTABLE_ASSET_CACHE
                : 'no-cache',
        ));

        this.app.use('/browser_bundle.js.map', async ctx => this.serveCompressedAsset(
            ctx,
            this.bundleMapPath,
            'application/json; charset=utf-8',
            () => 'no-cache',
        ));

        this.app.use('/', async () => {
            try {
                const html = await this.getIndexHtml();
                return htmlResponse(html, 200, { 'Cache-Control': 'no-cache' });
            } catch {
                return textResponse('Failed to load index', 500);
            }
        });
        return perfStatsStatus;
    }

    private async requestFulfiller(ctx: HttpContext): Promise<Response> {
        const name = ctx.params.name ?? '';
        const item = ctx.params.item ?? '';
        const wantsWebP = /\.webp$/i.test(ctx.path);
        const cacheHeaders = { 'Cache-Control': gameDataCacheControl(ctx.path) };

        const dataGettable = Object.prototype.hasOwnProperty.call(this.gameData.data, name)
            ? this.gameData.data[name as NovaDataType]
            : undefined;

        if (!dataGettable) {
            return textResponse('Unknown data type ' + name, 404, cacheHeaders);
        }

        try {
            const validIds = await this.validIdsForType(name);
            if (!validIds || !validIds.has(item)) {
                return textResponse('Not found', 404, cacheHeaders);
            }

            const data = await dataGettable.get(item);
            if (data instanceof ArrayBuffer) {
                const buffer = Buffer.from(data);
                if (wantsWebP) {
                    const webP = await this.losslessWebP.get(
                        `${name}\0${item}`,
                        buffer,
                    );
                    return binaryResponse(webP, 'image/webp', 200, cacheHeaders);
                }
                if (name === 'SoundFile' || /\.mp3$/i.test(ctx.path)) {
                    if (buffer.length === 0) {
                        return textResponse('Sound file empty', 404, cacheHeaders);
                    }
                    return binaryResponse(buffer, 'audio/mpeg', 200, cacheHeaders);
                }
                return binaryResponse(buffer, 'image/png', 200, cacheHeaders);
            }
            if (typeof data === 'string') {
                return textResponse(data, 200, cacheHeaders);
            }
            return jsonResponse(data, 200, cacheHeaders);
        } catch {
            return textResponse('Not found', 404, cacheHeaders);
        }
    }
}
