import * as crypto from 'crypto';
import * as express from "express";
import { Express } from "express";
import fs from 'fs';
import * as path from 'path';
import { gzip } from "zlib";
import { idsPath, dataPath, settingsPrefix } from "../common/GameDataPaths";
import { GameDataInterface } from "../../../novadatainterface/GameDataInterface";
import { NovaDataType } from "../../../novadatainterface/NovaDataInterface";
import { PlayerStore } from "./player_store";
import { combatLedger, CombatShopRequest, isShipGrantSource,
    makePlayerDataWithCombatResources as makePlayerData } from '../nova_plugin/combat_resources';
import { createInitialPlayerState, decodePlayerState, PlayerState, PlayerStateCodec } from '../nova_plugin/player_state';
import { setupHttpLimiter } from './http_limiter';
import { DebugRouteOptions, setupDebugRoutes } from './debug_routes';
import { LosslessWebPCache } from './lossless_webp';
import {
    summarizeSnapshot,
} from '../nova_plugin/player_data_projection';

export const IMMUTABLE_ASSET_CACHE =
    'public, max-age=31536000, immutable';
export const REVALIDATE_METADATA_CACHE =
    'public, max-age=86400, stale-while-revalidate=604800';

export function gameDataCacheControl(requestPath: string): string {
    return /\.(?:png|webp|mp3)$/i.test(requestPath)
        ? IMMUTABLE_ASSET_CACHE
        : REVALIDATE_METADATA_CACHE;
}

/**
 * Serves GameData to the client
 * Maybe consider https://github.com/RioloGiuseppe/byte-serializer in the future?
 */
export function setupRoutes(gameData: GameDataInterface, app: Express, htmlPath: string, bundlePath: string, bundleMapPath: string, settingsPath: string, novaDataPath?: string, playerStore?: PlayerStore, debug: DebugRouteOptions = {}) {
    return new GameDataServer(gameData, app, htmlPath, bundlePath, bundleMapPath, settingsPath, novaDataPath, playerStore, debug);
}

function gzipMiddleware(req: express.Request, res: express.Response,
    next: express.NextFunction) {
    const acceptedEncoding = req.headers['accept-encoding'];
    if (typeof acceptedEncoding !== 'string'
        || !/\bgzip\b/i.test(acceptedEncoding)
        || /\.(?:png|webp|mp3)(?:$|\?)/i.test(req.path)) {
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
        if (!compressible || body.length === 0
            || res.getHeader('Content-Encoding')) {
            (originalEnd as any)(body, endCallback);
            return res;
        }

        gzip(body, (error, compressed) => {
            if (error) {
                (originalEnd as any)(body, endCallback);
                return;
            }
            res.setHeader('Content-Encoding', 'gzip');
            res.vary('Accept-Encoding');
            res.removeHeader('Content-Length');
            (originalEnd as any)(compressed, endCallback);
        });
        return res;
    }) as typeof res.end;

    next();
}

// This is a helper class used by `setupRoutes`
class GameDataServer {
    private readonly losslessWebP = new LosslessWebPCache();
    private preloadedJsonBuffer?: Buffer;
    private preloadedGzipBuffer?: Buffer;
    private preloadedEtag?: string;

    private async getPreloadedBuffers(): Promise<{ json: Buffer; gzip: Buffer; etag: string }> {
        if (!this.preloadedJsonBuffer || !this.preloadedGzipBuffer || !this.preloadedEtag) {
            const data = this.gameData.preloadData ? await this.gameData.preloadData : {};
            const jsonString = JSON.stringify(data);
            this.preloadedJsonBuffer = Buffer.from(jsonString, 'utf8');
            this.preloadedGzipBuffer = await new Promise<Buffer>((resolve, reject) => {
                gzip(this.preloadedJsonBuffer!, (err, res) => err ? reject(err) : resolve(res));
            });
            const hash = crypto.createHash('md5').update(this.preloadedJsonBuffer).digest('hex');
            this.preloadedEtag = `W/"${this.preloadedJsonBuffer.length.toString(16)}-${hash.slice(0, 16)}"`;
        }
        return {
            json: this.preloadedJsonBuffer,
            gzip: this.preloadedGzipBuffer,
            etag: this.preloadedEtag,
        };
    }

    constructor(
        private readonly gameData: GameDataInterface,
        private readonly app: Express,
        private readonly htmlPath: string,
        private readonly bundlePath: string,
        private readonly bundleMapPath: string,
        private readonly settingsPath: string,
        private readonly novaDataPath?: string,
        private readonly playerStore?: PlayerStore,
        private readonly debug: DebugRouteOptions = {}) {
        this.setupRoutes();
    }

    private setupRoutes() {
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
                    const url = (req.originalUrl || req.url).replace(/([?&](?:token|playerToken)=)[^&]*/g, '$1***');
                    const level = res.statusCode >= 500 ? 'ERROR' : res.statusCode >= 400 ? 'WARN' : 'INFO';
                    console.log(`[${new Date().toISOString()}] [${level}] [HTTP] ${req.method} ${url} ${res.statusCode} (${duration}ms)`);
                }
            });
            next();
        });
        this.app.use(gzipMiddleware);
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
                const { json, gzip, etag } = await this.getPreloadedBuffers();
                res.setHeader('ETag', etag);

                if (req.headers['if-none-match'] === etag) {
                    res.status(304).end();
                    return;
                }

                if (req.method === 'HEAD') {
                    res.setHeader('Content-Type', 'application/json; charset=utf-8');
                    res.setHeader('Content-Length', json.length);
                    res.status(200).end();
                    return;
                }

                const acceptEncoding = String(req.headers['accept-encoding'] || '');
                if (/\bgzip\b/i.test(acceptEncoding)) {
                    res.setHeader('Content-Type', 'application/json; charset=utf-8');
                    res.setHeader('Content-Encoding', 'gzip');
                    res.setHeader('Vary', 'Accept-Encoding');
                    res.setHeader('Content-Length', gzip.length);
                    res.end(gzip);
                } else {
                    res.setHeader('Content-Type', 'application/json; charset=utf-8');
                    res.setHeader('Content-Length', json.length);
                    res.end(json);
                }
            } catch (err) {
                res.status(500).send('Failed to serve preload data');
            }
        });

        this.app.use(settingsPrefix, (_req, res, next) => {
            res.setHeader('Cache-Control', REVALIDATE_METADATA_CACHE);
            next();
        },
            express.static(path.dirname(this.settingsPath)));

        this.app.post('/client-error', express.text({ type: '*/*' }), (req, res) => {
            let payload: any = req.body;
            if (typeof payload === 'string') {
                try { payload = JSON.parse(payload); } catch {}
            }
            const { message, stack, context, systemId, url, userAgent, playerToken } =
                (payload && typeof payload === 'object') ? payload : { message: String(payload) };
            const pilotTag = playerToken ? `[pilot:${String(playerToken).slice(0, 8)}] ` : '';
            console.error(`[CLIENT TELEMETRY] [${new Date().toISOString()}] [sys:${systemId || 'none'}] [ctx:${context || 'general'}] ${pilotTag}${message}${url ? ` (at ${url})` : ''}${stack ? `\nStack: ${stack}` : ''}`);
            res.status(204).end();
        });

        if (this.playerStore) {
            this.app.use(express.json({ limit: '10mb' }));
            this.app.post('/player/combat/shop', async (req, res) => {
                const token = req.body?.token;
                const decoded = decodePlayerState(req.body?.state);
                if (typeof token !== 'string' || decoded._tag === 'Left'
                    || typeof req.body?.planet !== 'string'
                    || !Number.isSafeInteger(req.body?.revision)
                    || !['open', 'close', 'buy', 'sell', 'ship', 'refuel', 'recover', 'sync', 'grant'].includes(req.body?.action)
                    || req.body?.item !== undefined && typeof req.body.item !== 'string'
                    || req.body?.action === 'grant' && (typeof req.body?.item !== 'string' || !isShipGrantSource(req.body?.source))
                    || req.body?.source !== undefined && !isShipGrantSource(req.body.source)
                    || req.body?.resolveAction !== undefined && !['open', 'close', 'buy', 'sell', 'ship', 'refuel', 'grant'].includes(req.body.resolveAction)) {
                    res.status(400).send('Invalid combat transaction');
                    return;
                }
                try {
                    const result = await combatLedger(this.playerStore!, this.gameData).transact(token, {
                        action: req.body.action, planet: req.body.planet, revision: req.body.revision,
                        item: req.body.item, outfits: req.body.outfits, resolveAction: req.body.resolveAction,
                        source: req.body.source, state: decoded.right,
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
                    const gameMode = rawMode === 'story'
                        || rawMode === 'sandbox'
                        || rawMode === 'conquest'
                        ? rawMode
                        : undefined;
                    const list = await this.playerStore!.getAllPilotsSummary?.(gameMode) ?? [];
                    res.json(list);
                } catch (error) {
                    console.error('Failed to get pilot directory', error);
                    res.status(500).send('Failed to get pilot directory');
                }
            });
        }
        // Registered before the index.html catch-all so a disabled menu 404s.
        if (!this.playerStore) this.app.use(express.json({ limit: '64kb' }));
        setupDebugRoutes(this.app, this.gameData, this.playerStore, this.debug);

        //        // This has to be here or else sourcemaps don't work!
        //        const staticPath = path.join(this.appRoot, "build", "static");
        //        this.app.use("/static", express.static(staticPath));
        this.app.use("/settings/controls.json", (_req: express.Request, res: express.Response) => {
            res.setHeader('Cache-Control', REVALIDATE_METADATA_CACHE);
            res.sendFile(this.settingsPath);
        });

        this.app.use("/browser_bundle.js", (_req: express.Request, res: express.Response) => {
            res.setHeader('Cache-Control', 'no-cache');
            res.sendFile(this.bundlePath);
        });

        this.app.use("/browser_bundle.js.map", (_req: express.Request, res: express.Response) => {
            res.setHeader('Cache-Control', 'no-cache');
            res.sendFile(this.bundleMapPath);
        });

        this.app.use("/", (_req: express.Request, res: express.Response) => {
            res.setHeader('Cache-Control', 'no-cache');
            let html = fs.readFileSync(this.htmlPath, 'utf8');
            const bundleVersion = Math.floor(
                fs.statSync(this.bundlePath).mtimeMs);
            html = html.replace(
                'browser_bundle.js',
                `browser_bundle.js?v=${bundleVersion}`);
            res.type('html').send(html);
        });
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
