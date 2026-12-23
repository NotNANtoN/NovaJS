import * as crypto from 'crypto';
import * as express from "express";
import { Express } from "express";
import fs from 'fs';
import * as path from 'path';
import { brotliCompress, constants as zlibConstants, gzip } from "zlib";
import { idsPath, dataPath, settingsPrefix } from "../common/GameDataPaths";
import { GameDataInterface } from "../../../novadatainterface/GameDataInterface";
import { NovaDataType } from "../../../novadatainterface/NovaDataInterface";
import { PlayerStore, publicPilotId } from "./player_store";
import { combatLedger, CombatShopRequest, isShipGrantSource,
    makePlayerDataWithCombatResources as makePlayerData } from '../nova_plugin/combat_resources';
import { createInitialPlayerState, decodePlayerState, PlayerState, PlayerStateCodec } from '../nova_plugin/player_state';
import { setupHttpLimiter } from './http_limiter';
import { DebugRouteOptions, setupDebugRoutes } from './debug_routes';
import { LosslessWebPCache } from './lossless_webp';
import {
    summarizeSnapshot,
} from '../nova_plugin/player_data_projection';
import { normalizeRealmMode } from '../nova_plugin/realm';
import { PlanetBarChatStore } from './planet_bar_chat';
import { recordServerLog, redactPilotToken, redactSensitiveTokens } from './server_log_buffer';
import { injectPerfStatsMeta, isProductionEnv, perfStatsEnabledFromEnv } from '../common/perf_stats';
import { installPerfStats } from './perf_stats_route';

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

export function gameDataCacheControl(requestPath: string): string {
    return /\.(?:png|webp|mp3)$/i.test(requestPath)
        ? IMMUTABLE_ASSET_CACHE
        : REVALIDATE_METADATA_CACHE;
}

export function negotiateEncoding(
    acceptEncoding: string | string[] | undefined,
): 'br' | 'gzip' | undefined {
    const header = Array.isArray(acceptEncoding)
        ? acceptEncoding.join(',')
        : (acceptEncoding ?? '');
    if (/\bbr\b/i.test(header)) return 'br';
    if (/\bgzip\b/i.test(header)) return 'gzip';
    return undefined;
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

/**
 * Serves GameData to the client
 * Maybe consider https://github.com/RioloGiuseppe/byte-serializer in the future?
 */
export function setupRoutes(gameData: GameDataInterface, app: Express, htmlPath: string, bundlePath: string, bundleMapPath: string, settingsPath: string, novaDataPath?: string, playerStore?: PlayerStore, debug: DebugRouteOptions = {}, perfStats?: SetupPerfStatsOptions) {
    return new GameDataServer(gameData, app, htmlPath, bundlePath, bundleMapPath, settingsPath, novaDataPath, playerStore, debug, perfStats);
}

function compressionMiddleware(req: express.Request, res: express.Response,
    next: express.NextFunction) {
    const preferred = negotiateEncoding(req.headers['accept-encoding']);
    if (!preferred || /\.(?:png|webp|mp3)(?:$|\?)/i.test(req.path)) {
        next();
        return;
    }

    const chunks: Buffer[] = [];
    const append = (chunk: any, encoding?: BufferEncoding) => {
        if (chunk !== undefined && chunk !== null) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
        }
    };
    const originalEnd = res.end.bind(res);

    res.write = ((chunk: any, encoding?: any, callback?: any) => {
        const writeCallback = typeof encoding === 'function' ? encoding : callback;
        append(chunk, typeof encoding === 'string' ? encoding as BufferEncoding : undefined);
        if (typeof writeCallback === 'function') {
            writeCallback();
        }
        return true;
    }) as typeof res.write;
    res.end = ((chunk?: any, encoding?: any, callback?: any) => {
        let endCallback = callback;
        if (typeof chunk === 'function') {
            endCallback = chunk;
            chunk = undefined;
        } else if (typeof encoding === 'function') {
            endCallback = encoding;
        }
        append(chunk, typeof encoding === 'string' ? encoding as BufferEncoding : undefined);

        const body = Buffer.concat(chunks);
        const contentType = String(res.getHeader('Content-Type') ?? '');
        const compressible = /^(text\/|application\/(json|javascript|xml)|image\/svg\+xml)/
            .test(contentType);
        if (!compressible || body.length < MIN_COMPRESSIBLE_BYTES
            || res.getHeader('Content-Encoding')) {
            (originalEnd as any)(body, endCallback);
            return res;
        }

        void compressBuffer(body, preferred, false).then(compressed => {
            if (compressed.length >= body.length) {
                (originalEnd as any)(body, endCallback);
                return;
            }
            res.setHeader('Content-Encoding', preferred);
            res.vary('Accept-Encoding');
            res.removeHeader('Content-Length');
            (originalEnd as any)(compressed, endCallback);
        }, () => {
            (originalEnd as any)(body, endCallback);
        });
        return res;
    }) as typeof res.end;

    next();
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

    private getCachedFile(filePath: string): Promise<CachedCompressedAsset> {
        const mtimeMs = fs.statSync(filePath).mtimeMs;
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
        return promise;
    }

    private async serveCompressedAsset(
        req: express.Request,
        res: express.Response,
        filePath: string,
        contentType: string,
        cacheControl: (mtimeMs: number) => string,
    ): Promise<void> {
        try {
            const asset = await this.getCachedFile(filePath);
            res.setHeader('Cache-Control', cacheControl(asset.mtimeMs));
            res.setHeader('ETag', asset.etag);
            res.setHeader('Vary', 'Accept-Encoding');

            if (req.headers['if-none-match'] === asset.etag) {
                res.status(304).end();
                return;
            }

            const encoding = negotiateEncoding(req.headers['accept-encoding']);
            res.setHeader('Content-Type', contentType);
            if (encoding === 'br' && asset.br.length < asset.raw.length) {
                res.setHeader('Content-Encoding', 'br');
                res.setHeader('Content-Length', asset.br.length);
                res.end(req.method === 'HEAD' ? undefined : asset.br);
            } else if (encoding === 'gzip' && asset.gzip.length < asset.raw.length) {
                res.setHeader('Content-Encoding', 'gzip');
                res.setHeader('Content-Length', asset.gzip.length);
                res.end(req.method === 'HEAD' ? undefined : asset.gzip);
            } else {
                res.setHeader('Content-Length', asset.raw.length);
                res.end(req.method === 'HEAD' ? undefined : asset.raw);
            }
        } catch {
            res.status(404).send('Not found');
        }
    }

    private getPreloadedBuffers(): Promise<{ json: Buffer; gzip: Buffer; br: Buffer; etag: string }> {
        if (!this.preloadedBuffers) {
            this.preloadedBuffers = (async () => {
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
        }
        return this.preloadedBuffers;
    }

    private readonly perfStatsEnabled: boolean;
    readonly perfStatsStatus: string;

    constructor(
        private readonly gameData: GameDataInterface,
        private readonly app: Express,
        private readonly htmlPath: string,
        private readonly bundlePath: string,
        private readonly bundleMapPath: string,
        private readonly settingsPath: string,
        private readonly novaDataPath?: string,
        private readonly playerStore?: PlayerStore,
        private readonly debug: DebugRouteOptions = {},
        private readonly perfStatsOptions: SetupPerfStatsOptions = {}) {
        const env = perfStatsOptions.env ?? process.env;
        this.perfStatsEnabled = isProductionEnv(env)
            ? false
            : (perfStatsOptions.enabled ?? perfStatsEnabledFromEnv(env));
        this.perfStatsStatus = this.setupRoutes(env);
    }

    private setupRoutes(env: Record<string, string | undefined>): string {
        // The order in which these routes are set up matters.
        // Earlier routes take precedence over later ones.
        // NOTE: This can not be converted to RPCs because PIXI.js
        // expects assets to be loaded from URLs.

        setupHttpLimiter(this.app);
        this.app.use((req, res, next) => {
            const start = Date.now();
            res.on('finish', () => {
                const duration = Date.now() - start;
                // Log non-200 responses, API endpoints, error posts, or slow requests (> 150ms)
                if (res.statusCode >= 400 || req.path.startsWith('/player') || req.path.startsWith('/api') || req.path === '/client-error' || duration > 150) {
                    // Never write debug or player tokens to the access log.
                    const url = redactSensitiveTokens(req.originalUrl || req.url);
                    const level = res.statusCode >= 500 ? 'ERROR' : res.statusCode >= 400 ? 'WARN' : 'INFO';
                    console.log(`[${new Date().toISOString()}] [${level}] [HTTP] ${req.method} ${url} ${res.statusCode} (${duration}ms)`);
                    if (res.statusCode >= 400) {
                        recordServerLog(
                            res.statusCode >= 500 ? 'error' : 'warn',
                            'http',
                            `${req.method} ${url} ${res.statusCode} (${duration}ms)`,
                        );
                    }
                }
            });
            next();
        });
        this.app.use(compressionMiddleware);
        this.app.use(dataPath, (req, res, next) => {
            res.setHeader('Cache-Control', gameDataCacheControl(req.path));
            next();
        });

        this.app.get(path.join(dataPath, ":name/:item.png"), this.requestFulfiller.bind(this));
        this.app.get(path.join(dataPath, ":name/:item.webp"),
            this.requestFulfiller.bind(this));
        this.app.get(path.join(dataPath, ":name/:item.json"), this.requestFulfiller.bind(this));
        this.app.get(path.join(dataPath, ":name/:item.mp3"), this.requestFulfiller.bind(this));
        this.app.get(path.join(dataPath, ":name/:item"), this.requestFulfiller.bind(this));
        this.app.get(idsPath + ".json", (_req, res, next) => {
            res.setHeader('Cache-Control', REVALIDATE_METADATA_CACHE);
            next();
        }, this.idRequestFulfiller.bind(this));

        if (this.novaDataPath) {
            this.app.get("/music/Nova%20Music.mp3", (_req, res) => {
                res.setHeader('Cache-Control', IMMUTABLE_ASSET_CACHE);
                res.sendFile(path.join(this.novaDataPath!, "Nova Files",
                    "Nova Music.mp3"));
            });
        }

        this.app.all('/preloadData.json', async (req, res) => {
            res.setHeader('Cache-Control', REVALIDATE_METADATA_CACHE);
            try {
                const { json, gzip: gzipBuf, br: brBuf, etag } = await this.getPreloadedBuffers();
                res.setHeader('ETag', etag);
                res.setHeader('Vary', 'Accept-Encoding');

                if (req.headers['if-none-match'] === etag) {
                    res.status(304).end();
                    return;
                }

                const encoding = negotiateEncoding(req.headers['accept-encoding']);
                res.setHeader('Content-Type', 'application/json; charset=utf-8');
                if (encoding === 'br' && brBuf.length < json.length) {
                    res.setHeader('Content-Encoding', 'br');
                    res.setHeader('Content-Length', brBuf.length);
                    res.status(200).end(req.method === 'HEAD' ? undefined : brBuf);
                } else if (encoding === 'gzip' && gzipBuf.length < json.length) {
                    res.setHeader('Content-Encoding', 'gzip');
                    res.setHeader('Content-Length', gzipBuf.length);
                    res.status(200).end(req.method === 'HEAD' ? undefined : gzipBuf);
                } else {
                    res.setHeader('Content-Length', json.length);
                    res.status(200).end(req.method === 'HEAD' ? undefined : json);
                }
            } catch (err) {
                res.status(500).send('Failed to serve preload data');
            }
        });

        this.app.use(settingsPrefix, (_req, res, next) => {
            res.setHeader('Cache-Control', 'no-cache');
            next();
        },
            express.static(path.dirname(this.settingsPath)));

        this.app.post('/client-error', express.text({ type: '*/*' }), (req, res) => {
            let payload: any = req.body;
            if (typeof payload === 'string') {
                try { payload = JSON.parse(payload); } catch {}
            }
            const { message, stack, context, systemId, url, playerToken } =
                (payload && typeof payload === 'object') ? payload : { message: String(payload) };
            const pilotTag = playerToken ? `[${redactPilotToken(String(playerToken))}] ` : '';
            const detail = redactSensitiveTokens(
                `[sys:${systemId || 'none'}] [ctx:${context || 'general'}] ${pilotTag}${message}${url ? ` (at ${url})` : ''}${stack ? `\nStack: ${stack}` : ''}`,
            );
            recordServerLog('error', 'client-error', detail);
            console.error(`[CLIENT TELEMETRY] [${new Date().toISOString()}] ${detail}`);
            res.status(204).end();
        });

        // Mount /perf_stats BEFORE any global express.json() body parser (and
        // before the '/' catch-all) so production 404s without reading the body
        // and dev enforces its own 16 KB limit and pre-parse rate limiter.
        const perfStatsDefaultDir = this.perfStatsOptions.defaultDir
            ?? path.resolve(path.dirname(this.bundlePath), '..', 'perf_stats');
        const perfStatsStatus = installPerfStats(this.app, {
            enabled: this.perfStatsEnabled,
            env,
            defaultDir: perfStatsDefaultDir,
        });

        if (this.playerStore) {
            this.app.use(express.json({ limit: '10mb' }));
            this.app.post('/player/combat/shop', async (req, res) => {
                const token = req.body?.token;
                const decoded = decodePlayerState(req.body?.state);
                if (typeof token !== 'string' || decoded._tag === 'Left'
                    || typeof req.body?.planet !== 'string'
                    || !Number.isSafeInteger(req.body?.revision)
                    || !['open', 'close', 'buy', 'sell', 'ship', 'refuel', 'recover', 'sync', 'grant', 'sell_hangar'].includes(req.body?.action)
                    || req.body?.item !== undefined && typeof req.body.item !== 'string'
                    || req.body?.quantity !== undefined && (!Number.isSafeInteger(req.body.quantity) || req.body.quantity <= 0)
                    || req.body?.action === 'sell_hangar' && typeof req.body?.item !== 'string'
                    || req.body?.action === 'grant' && (typeof req.body?.item !== 'string' || !isShipGrantSource(req.body?.source))
                    || req.body?.source !== undefined && !isShipGrantSource(req.body.source)
                    || req.body?.resolveAction !== undefined && !['open', 'close', 'buy', 'sell', 'ship', 'refuel', 'grant', 'sell_hangar'].includes(req.body.resolveAction)) {
                    res.status(400).send('Invalid combat transaction');
                    return;
                }
                try {
                    const result = await combatLedger(this.playerStore!, this.gameData).transact(token, {
                        action: req.body.action, planet: req.body.planet, revision: req.body.revision,
                        item: req.body.item, quantity: req.body.quantity, outfits: req.body.outfits,
                        resolveAction: req.body.resolveAction, source: req.body.source, state: decoded.right,
                    } as CombatShopRequest);
                    res.send(result);
                } catch (error) {
                    res.status(409).send(error instanceof Error ? error.message : 'Combat transaction rejected');
                }
            });
            this.app.get('/player/state', async (req, res) => {
                const token = typeof req.query.token === 'string'
                    ? req.query.token : undefined;
                if (!token) {
                    res.status(400).send('Missing player token');
                    return;
                }
                const [player, quarantine] = await Promise.all([
                    this.playerStore!.get(token),
                    this.playerStore!.quarantine?.(token)
                        ?? Promise.resolve('none' as const),
                ]);
                if (!player && quarantine === 'none') {
                    res.status(404).send('Player not found');
                    return;
                }
                res.send(makePlayerData('persisted', {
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
            // Clients should build New Pilot state from this rather than from
            // createInitialPlayerState, so start system, date and legal
            // records match what the server grants.
            this.app.get('/player/new-pilot', async (_req, res) => {
                res.send(PlayerStateCodec.encode(
                    await this.playerStore!.startingState() as PlayerState));
            });
            this.app.get('/player/snapshots', async (req, res) => {
                const token = typeof req.query.token === 'string'
                    ? req.query.token : undefined;
                if (!token) {
                    res.status(400).send('Missing player token');
                    return;
                }
                const snapshots = await this.playerStore!.getSnapshots(token);
                res.send(snapshots.map(summarizeSnapshot));
            });
            this.app.post('/player/snapshots', async (req, res) => {
                const token = typeof req.body?.token === 'string'
                    ? req.body.token : undefined;
                if (!token) {
                    res.status(400).send('Missing player token');
                    return;
                }
                const state = req.body?.state;
                if (!state || typeof state !== 'object') {
                    res.status(400).send('Missing pilot state');
                    return;
                }
                const reason = req.body?.reason === 'landing'
                    || req.body?.reason === 'manual'
                    ? req.body.reason
                    : 'manual';
                const existing = await this.playerStore!.get(token);
                const baseline = existing ?? await this.playerStore!.startingState();
                // Before the first flight migration, only the existing disk
                // record is a trusted legacy ammo seed, never an HTTP upload.
                const protectedState = { ...state, fuel: baseline.fuel,
                    shipId: baseline.shipId, combatResources: existing?.combatResources };
                const ship = req.body?.ship;
                const encodedShip = existing?.combatResources
                    ? ship && typeof ship === 'object' ? ship : undefined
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
                    res.status(500).send('Pilot archive failed');
                    return;
                }
                const replaceCurrent = req.body?.replaceCurrent;
                if (replaceCurrent && typeof replaceCurrent === 'object') {
                    const replaceShip = req.body?.replaceShip;
                    const encodedReplaceShip = existing?.combatResources
                        ? replaceShip && typeof replaceShip === 'object' ? replaceShip : undefined
                        : existing?.ship;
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
                            await this.playerStore!.save(
                                token,
                                { ...replaceCurrent, fuel: baseline.fuel,
                                    shipId: baseline.shipId, combatResources: existing?.combatResources },
                                encodedReplaceShip,
                            );
                        }
                    } catch (error) {
                        console.error('Pilot switch save failed', error);
                        res.status(500).send('Pilot switch save failed');
                        return;
                    }
                }
                const snapshots = await this.playerStore!.getSnapshots(token);
                res.send(snapshots.map(summarizeSnapshot));
            });
            this.app.post('/player/snapshots/:snapshotId/restore',
                async (req, res) => {
                    const token = typeof req.body?.token === 'string'
                        ? req.body.token : undefined;
                    if (!token) {
                        res.status(400).send('Missing player token');
                        return;
                    }
                    const snapshotId = Array.isArray(req.params.snapshotId)
                        ? req.params.snapshotId[0]
                        : req.params.snapshotId;
                    const player = await this.playerStore!.restoreSnapshot(
                        token, snapshotId);
                    if (!player) {
                        res.status(404).send('Snapshot not found');
                        return;
                    }
                    res.send(makePlayerData('persisted', {
                        pilotId: publicPilotId(token),
                        state: player,
                        savedAt: player.savedAt,
                        ship: player.ship,
                        snapshots: player.snapshots,
                    }));
                });
            this.app.get('/api/galaxy/pilots', async (req, res) => {
                try {
                    const rawMode = typeof req.query.gameMode === 'string'
                        ? req.query.gameMode
                        : undefined;
                    const gameMode = rawMode ? normalizeRealmMode(rawMode) : undefined;
                    const list = await this.playerStore!.getAllPilotsSummary?.(gameMode) ?? [];
                    res.json(list);
                } catch (error) {
                    console.error('Failed to get pilot directory', error);
                    res.status(500).send('Failed to get pilot directory');
                }
            });
            this.app.get('/api/bar/chat', async (req, res) => {
                const rawPlanetId = typeof req.query.planetId === 'string'
                    ? req.query.planetId.trim()
                    : '';
                if (!rawPlanetId || rawPlanetId.length > 64) {
                    res.status(400).send('Missing or invalid planetId');
                    return;
                }
                const gameMode = normalizeRealmMode(
                    typeof req.query.gameMode === 'string' ? req.query.gameMode : undefined,
                );
                const headerToken = req.header('X-Nova-Player-Token')?.trim();
                if (headerToken) {
                    const stored = await this.playerStore!.get(headerToken);
                    if (stored) {
                        const snapshot = this.barChat.heartbeat(gameMode, rawPlanetId, {
                            pilotId: publicPilotId(headerToken),
                            pilotName: stored.pilotName,
                            shipId: stored.shipId,
                        });
                        res.json(snapshot);
                        return;
                    }
                }
                res.json(this.barChat.snapshot(gameMode, rawPlanetId));
            });
            this.app.post('/api/bar/chat', async (req, res) => {
                const token = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
                const planetId = typeof req.body?.planetId === 'string' ? req.body.planetId.trim() : '';
                if (!token) {
                    res.status(401).send('Missing player token');
                    return;
                }
                if (!planetId || planetId.length > 64) {
                    res.status(400).send('Missing or invalid planetId');
                    return;
                }
                const stored = await this.playerStore!.get(token);
                if (!stored) {
                    res.status(401).send('Unknown pilot session');
                    return;
                }
                const gameMode = normalizeRealmMode(req.body?.gameMode ?? stored.gameMode);
                const result = this.barChat.postMessage(
                    gameMode,
                    planetId,
                    {
                        pilotId: publicPilotId(token),
                        pilotName: stored.pilotName,
                        shipId: stored.shipId,
                    },
                    req.body?.text,
                );
                if (!result.ok) {
                    res.status(result.status).send(result.error);
                    return;
                }
                res.json({
                    message: result.message,
                    snapshot: result.snapshot,
                });
            });
            this.app.post('/api/bar/leave', (req, res) => {
                const token = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
                const planetId = typeof req.body?.planetId === 'string' ? req.body.planetId.trim() : '';
                if (!token || !planetId || planetId.length > 64) {
                    res.status(204).end();
                    return;
                }
                const gameMode = normalizeRealmMode(req.body?.gameMode);
                this.barChat.leave(gameMode, planetId, publicPilotId(token));
                res.status(204).end();
            });
        }
        if (!this.playerStore) this.app.use(express.json({ limit: '64kb' }));
        setupDebugRoutes(this.app, this.gameData, this.playerStore, this.debug);

        //        // This has to be here or else sourcemaps don't work!
        //        const staticPath = path.join(this.appRoot, "build", "static");
        //        this.app.use("/static", express.static(staticPath));
        this.app.use("/settings/controls.json", (_req: express.Request, res: express.Response) => {
            res.setHeader('Cache-Control', 'no-cache');
            res.sendFile(this.settingsPath);
        });

        const chunksDir = path.join(path.dirname(this.bundlePath), 'chunks');
        this.app.get('/chunks/:chunkFile', async (req: express.Request, res: express.Response) => {
            const rawName = Array.isArray(req.params.chunkFile)
                ? req.params.chunkFile[0]
                : req.params.chunkFile;
            if (!/^[A-Za-z0-9._-]+\.js(?:\.map)?$/.test(rawName)) {
                res.status(400).send('Invalid chunk name');
                return;
            }
            const chunkPath = path.join(chunksDir, rawName);
            const contentType = rawName.endsWith('.map')
                ? 'application/json; charset=utf-8'
                : 'application/javascript; charset=utf-8';
            await this.serveCompressedAsset(
                req,
                res,
                chunkPath,
                contentType,
                () => IMMUTABLE_ASSET_CACHE,
            );
        });

        const assetsDir = path.join(path.dirname(this.bundlePath), 'assets');
        this.app.get('/assets/:assetFile', (req: express.Request, res: express.Response) => {
            const rawName = Array.isArray(req.params.assetFile)
                ? req.params.assetFile[0]
                : req.params.assetFile;
            if (!/^[A-Za-z0-9._-]+\.(?:webp|png|jpg|jpeg)$/.test(rawName)) {
                res.status(400).send('Invalid asset name');
                return;
            }
            const assetPath = path.join(assetsDir, rawName);
            res.setHeader('Cache-Control', 'public, max-age=86400');
            res.sendFile(assetPath, err => {
                if (err && !res.headersSent) {
                    res.status(404).send('Asset not found');
                }
            });
        });

        this.app.use("/browser_bundle.js", async (req: express.Request, res: express.Response) => {
            await this.serveCompressedAsset(
                req,
                res,
                this.bundlePath,
                'application/javascript; charset=utf-8',
                mtimeMs => req.query.v === String(Math.floor(mtimeMs))
                    ? IMMUTABLE_ASSET_CACHE
                    : 'no-cache',
            );
        });

        this.app.use("/browser_bundle.js.map", async (req: express.Request, res: express.Response) => {
            await this.serveCompressedAsset(
                req,
                res,
                this.bundleMapPath,
                'application/json; charset=utf-8',
                () => 'no-cache',
            );
        });

        this.app.use("/", (_req: express.Request, res: express.Response) => {
            res.setHeader('Cache-Control', 'no-cache');
            let html = fs.readFileSync(this.htmlPath, 'utf8');
            const bundleVersion = Math.floor(
                fs.statSync(this.bundlePath).mtimeMs);
            html = html.replace(
                'browser_bundle.js',
                `browser_bundle.js?v=${bundleVersion}`);
            html = injectPerfStatsMeta(html, this.perfStatsEnabled);
            res.type('html').send(html);
        });
        return perfStatsStatus;
    }

    private async requestFulfiller(req: express.Request, res: express.Response): Promise<void> {
        const name: string = Array.isArray(req.params.name) ? req.params.name[0] : req.params.name;
        const item: string = Array.isArray(req.params.item) ? req.params.item[0] : req.params.item;
        const wantsWebP = /\.webp$/i.test(req.path);

        // TODO: Replace with protobufs
        var dataGettable = this.gameData.data[name as NovaDataType];

        if (dataGettable) {
            let data = await dataGettable.get(item);
            if (data instanceof ArrayBuffer) {
                const buffer = Buffer.from(data);
                if (wantsWebP) {
                    const webP = await this.losslessWebP.get(
                        `${name}\0${item}`,
                        buffer,
                    );
                    res.type('webp').send(webP);
                } else if (name === 'SoundFile' || /\.mp3$/i.test(req.path)) {
                    if (buffer.length === 0) {
                        res.status(404).send('Sound file empty');
                    } else {
                        res.type('audio/mpeg').send(buffer);
                    }
                } else {
                    res.type('png').send(buffer);
                }
            }
            else {
                res.send(data);
            }
        }
        else {
            res.send("Unknown data type " + name);
        }
    }

    private async idRequestFulfiller(_req: express.Request, res: express.Response): Promise<void> {
        res.send(await this.gameData.ids);
    }
}
