import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
    bunFile,
    BunServer,
    BunWebSocketHandler,
    serveBun,
} from './bun_runtime';
import { redactSensitiveTokens } from './server_log_buffer';

export interface HttpContext {
    readonly req: Request;
    readonly url: URL;
    readonly method: string;
    readonly path: string;
    readonly params: Record<string, string>;
    readonly remoteAddress: string;
    readonly ip: string;
}

export type HttpHandler = (ctx: HttpContext) => Response | Promise<Response>;
export type HttpWrapper = (
    ctx: HttpContext,
    next: () => Promise<Response>,
) => Response | Promise<Response>;

export interface RequestIpProvider {
    requestIP?(req: Request): { address: string } | null;
}

export class HttpBodyError extends Error {
    constructor(readonly status: number, message: string) {
        super(message);
    }
}

/**
 * Extracts client IP honoring a single trusted reverse-proxy hop (Caddy):
 * uses the rightmost non-empty entry in `X-Forwarded-For` when present,
 * falling back to the TCP socket remote address.
 */
export function resolveForwardedIp(
    req: Request,
    remoteAddress: string,
    trustProxyHops = 1,
): string {
    if (trustProxyHops > 0) {
        const forwarded = req.headers.get('x-forwarded-for');
        if (forwarded) {
            const parts = forwarded
                .split(',')
                .map(entry => entry.trim())
                .filter(Boolean);
            if (parts.length > 0) {
                const idx = Math.max(0, parts.length - trustProxyHops);
                return parts[idx]!;
            }
        }
    }
    return remoteAddress || 'unknown';
}

interface CompiledSegment {
    match(rawSegment: string, params: Record<string, string>): boolean;
}

function compilePatternSegments(pattern: string): CompiledSegment[] {
    const trimmed = pattern.replace(/^\/+|\/+$/g, '');
    if (!trimmed) {
        return [];
    }
    return trimmed.split('/').map(seg => {
        const paramMatch = /^:([A-Za-z0-9_]+)(\.[^/]+)?$/.exec(seg);
        if (paramMatch) {
            const paramName = paramMatch[1]!;
            const suffix = paramMatch[2] ?? '';
            return {
                match(rawSegment: string, params: Record<string, string>): boolean {
                    if (suffix) {
                        if (!rawSegment.endsWith(suffix)) {
                            return false;
                        }
                        const rawVal = rawSegment.slice(0, rawSegment.length - suffix.length);
                        if (!rawVal) {
                            return false;
                        }
                        params[paramName] = decodeURIComponent(rawVal);
                        return true;
                    }
                    if (!rawSegment) {
                        return false;
                    }
                    params[paramName] = decodeURIComponent(rawSegment);
                    return true;
                },
            };
        }
        const expectedEncoded = seg;
        let expectedDecoded = seg;
        try {
            expectedDecoded = decodeURIComponent(seg);
        } catch {
            // Keep literal segment
        }
        return {
            match(rawSegment: string): boolean {
                if (rawSegment === expectedEncoded) {
                    return true;
                }
                try {
                    return decodeURIComponent(rawSegment) === expectedDecoded;
                } catch {
                    return false;
                }
            },
        };
    });
}

interface RouteEntry {
    method: 'GET' | 'POST' | 'ALL';
    kind: 'exact' | 'prefix';
    prefix: string;
    segments?: CompiledSegment[];
    handler: HttpHandler;
}

/**
 * Lightweight, zero-dependency Web Request/Response router backed by Bun.serve.
 */
export class HttpApp {
    private readonly wrappers: HttpWrapper[] = [];
    private readonly routes: RouteEntry[] = [];
    private trustProxyHops = 1;

    setTrustProxy(hops: number): void {
        this.trustProxyHops = Math.max(0, Math.floor(hops));
    }

    /** Adds an onion wrapper around route handling (first added is outermost). */
    wrap(wrapper: HttpWrapper): void {
        this.wrappers.push(wrapper);
    }

    get(pattern: string, handler: HttpHandler): void {
        this.addExactRoute('GET', pattern, handler);
    }

    post(pattern: string, handler: HttpHandler): void {
        this.addExactRoute('POST', pattern, handler);
    }

    all(pattern: string, handler: HttpHandler): void {
        this.addExactRoute('ALL', pattern, handler);
    }

    /**
     * Mounts a prefix handler (Express `app.use(prefix, handler)` semantics):
     * matches `pathname === prefix` or `pathname.startsWith(prefix + '/')`
     * (and `'/'` matches every path).
     */
    use(prefix: string, handler: HttpHandler): void {
        const normalized = prefix === '/' ? '/' : prefix.replace(/\/+$/, '');
        this.routes.push({
            method: 'ALL',
            kind: 'prefix',
            prefix: normalized,
            handler,
        });
    }

    private addExactRoute(
        method: 'GET' | 'POST' | 'ALL',
        pattern: string,
        handler: HttpHandler,
    ): void {
        this.routes.push({
            method,
            kind: 'exact',
            prefix: pattern,
            segments: compilePatternSegments(pattern),
            handler,
        });
    }

    private matchRoute(
        method: string,
        rawPathname: string,
    ): { route: RouteEntry; params: Record<string, string> } | 'bad_uri' | undefined {
        const trimmed = rawPathname.replace(/^\/+|\/+$/g, '');
        const rawSegments = trimmed ? trimmed.split('/') : [];

        for (const route of this.routes) {
            if (route.method !== 'ALL') {
                const matchesMethod = route.method === method
                    || (route.method === 'GET' && method === 'HEAD');
                if (!matchesMethod) {
                    continue;
                }
            }

            if (route.kind === 'prefix') {
                if (
                    route.prefix === '/'
                    || rawPathname === route.prefix
                    || rawPathname.startsWith(`${route.prefix}/`)
                ) {
                    return { route, params: {} };
                }
                continue;
            }

            const segments = route.segments!;
            if (segments.length !== rawSegments.length) {
                continue;
            }
            const params: Record<string, string> = {};
            let matched = true;
            try {
                for (let i = 0; i < segments.length; i++) {
                    if (!segments[i]!.match(rawSegments[i]!, params)) {
                        matched = false;
                        break;
                    }
                }
            } catch (error) {
                if (error instanceof URIError) {
                    return 'bad_uri';
                }
                throw error;
            }
            if (matched) {
                return { route, params };
            }
        }
        return undefined;
    }

    async fetch(req: Request, server?: RequestIpProvider): Promise<Response> {
        let url: URL;
        try {
            url = new URL(req.url);
        } catch {
            return textResponse('Bad Request', 400);
        }

        const remoteAddress = server?.requestIP?.(req)?.address ?? 'unknown';
        const ip = resolveForwardedIp(req, remoteAddress, this.trustProxyHops);
        const method = req.method.toUpperCase();

        const dispatch = async (ctx: HttpContext): Promise<Response> => {
            const matched = this.matchRoute(ctx.method, ctx.url.pathname);
            if (matched === 'bad_uri') {
                return textResponse('Bad Request', 400);
            }
            if (!matched) {
                return textResponse('Not found', 404);
            }
            const routeCtx: HttpContext = {
                ...ctx,
                params: matched.params,
            };
            try {
                return await matched.route.handler(routeCtx);
            } catch (error) {
                if (error instanceof HttpBodyError) {
                    return textResponse(error.message, error.status);
                }
                console.error(
                    `[HTTP ERROR] ${ctx.method} ${redactSensitiveTokens(ctx.url.pathname + ctx.url.search)}`,
                    error,
                );
                return textResponse('Internal Server Error', 500);
            }
        };

        const baseCtx: HttpContext = {
            req,
            url,
            method,
            path: url.pathname,
            params: {},
            remoteAddress,
            ip,
        };

        let index = 0;
        const runNext = async (): Promise<Response> => {
            if (index < this.wrappers.length) {
                const wrapper = this.wrappers[index++]!;
                return await wrapper(baseCtx, runNext);
            }
            return await dispatch(baseCtx);
        };

        try {
            const response = await runNext();
            if (method === 'HEAD' && response.body !== null) {
                try {
                    await response.body.cancel();
                } catch {}
                return new Response(null, {
                    status: response.status,
                    statusText: response.statusText,
                    headers: response.headers,
                });
            }
            return response;
        } catch (error) {
            if (error instanceof HttpBodyError) {
                return textResponse(error.message, error.status);
            }
            console.error('[HTTP ERROR]', error);
            return textResponse('Internal Server Error', 500);
        }
    }

    listen<T = unknown>(
        port: number,
        options?: {
            hostname?: string;
            idleTimeout?: number;
            maxRequestBodySize?: number;
            websocket?: BunWebSocketHandler<T>;
            onUpgrade?: (req: Request, server: BunServer<T>) => boolean;
        },
    ): BunServer<T> {
        return serveBun<T>({
            port,
            hostname: options?.hostname,
            idleTimeout: options?.idleTimeout ?? 120,
            maxRequestBodySize: options?.maxRequestBodySize ?? 12 * 1024 * 1024,
            fetch: (req, server) => {
                if (
                    options?.websocket
                    && options?.onUpgrade
                    && req.headers.get('upgrade')?.toLowerCase() === 'websocket'
                ) {
                    if (options.onUpgrade(req, server)) {
                        return undefined;
                    }
                    return textResponse('WebSocket upgrade failed', 400);
                }
                return this.fetch(req, server);
            },
            websocket: options?.websocket,
        });
    }
}

export function toBodyInit(data: Uint8Array): BodyInit {
    return data as unknown as BodyInit;
}

export function textResponse(
    text: string,
    status = 200,
    extraHeaders?: Record<string, string>,
): Response {
    const buf = Buffer.from(text, 'utf8');
    const headers = new Headers(extraHeaders);
    if (!headers.has('content-type')) {
        headers.set('content-type', 'text/plain; charset=utf-8');
    }
    headers.set('content-length', String(buf.byteLength));
    return new Response(toBodyInit(buf), { status, headers });
}

export function htmlResponse(
    html: string,
    status = 200,
    extraHeaders?: Record<string, string>,
): Response {
    const buf = Buffer.from(html, 'utf8');
    const headers = new Headers(extraHeaders);
    headers.set('content-type', 'text/html; charset=utf-8');
    headers.set('content-length', String(buf.byteLength));
    return new Response(toBodyInit(buf), { status, headers });
}

export function jsonResponse(
    value: unknown,
    status = 200,
    extraHeaders?: Record<string, string>,
): Response {
    const buf = Buffer.from(JSON.stringify(value), 'utf8');
    const headers = new Headers(extraHeaders);
    headers.set('content-type', 'application/json; charset=utf-8');
    headers.set('content-length', String(buf.byteLength));
    return new Response(toBodyInit(buf), { status, headers });
}

export function binaryResponse(
    data: Buffer | Uint8Array,
    contentType: string,
    status = 200,
    extraHeaders?: Record<string, string>,
): Response {
    const headers = new Headers(extraHeaders);
    headers.set('content-type', contentType);
    headers.set('content-length', String(data.byteLength));
    return new Response(toBodyInit(data), { status, headers });
}

export function emptyResponse(
    status = 204,
    extraHeaders?: Record<string, string>,
): Response {
    const headers = new Headers(extraHeaders);
    return new Response(null, { status, headers });
}

const EXTENSION_CONTENT_TYPES: Record<string, string> = {
    '.json': 'application/json; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.png': 'image/png',
    '.webp': 'image/webp',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.mp3': 'audio/mpeg',
    '.svg': 'image/svg+xml',
    '.txt': 'text/plain; charset=utf-8',
};

export function contentTypeForPath(filePath: string): string {
    const ext = path.extname(filePath).toLowerCase();
    return EXTENSION_CONTENT_TYPES[ext] ?? 'application/octet-stream';
}

/**
 * Serves a file directly through `Bun.file` (zero-copy `sendfile`) with an
 * explicit `Content-Length` header so the HTTP byte limiter can enforce caps
 * before any bytes are streamed.
 */
export async function fileResponse(
    filePath: string,
    extraHeaders?: Record<string, string>,
    contentType?: string,
): Promise<Response | undefined> {
    try {
        const stat = await fs.stat(filePath);
        if (!stat.isFile()) {
            return undefined;
        }
        const file = bunFile(filePath);
        const headers = new Headers(extraHeaders);
        if (!headers.has('content-type')) {
            headers.set('content-type', contentType ?? contentTypeForPath(filePath));
        }
        headers.set('content-length', String(stat.size));
        return new Response(file, { status: 200, headers });
    } catch {
        return undefined;
    }
}

/**
 * Reads a request body as raw bytes with a strict upper bound so oversized
 * payloads (including chunked requests without `Content-Length`) are rejected
 * immediately with HTTP 413.
 */
export async function readLimitedBytes(
    req: Request,
    maxBytes: number,
): Promise<Uint8Array> {
    const contentLengthHeader = req.headers.get('content-length');
    if (contentLengthHeader !== null) {
        const declared = Number(contentLengthHeader);
        if (Number.isFinite(declared) && declared > maxBytes) {
            throw new HttpBodyError(413, 'Payload too large');
        }
    }
    if (!req.body) {
        return new Uint8Array(0);
    }
    const reader = req.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) {
                break;
            }
            if (value) {
                total += value.byteLength;
                if (total > maxBytes) {
                    try {
                        await reader.cancel();
                    } catch {}
                    throw new HttpBodyError(413, 'Payload too large');
                }
                chunks.push(value);
            }
        }
    } finally {
        reader.releaseLock();
    }
    if (chunks.length === 0) {
        return new Uint8Array(0);
    }
    if (chunks.length === 1) {
        return chunks[0]!;
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return merged;
}

export async function readLimitedText(
    req: Request,
    maxBytes: number,
): Promise<string> {
    const bytes = await readLimitedBytes(req, maxBytes);
    return new TextDecoder('utf-8').decode(bytes);
}

export async function readJsonBody(
    req: Request,
    maxBytes: number,
    options?: {
        strict?: boolean;
        allowedContentTypes?: readonly string[];
    },
): Promise<unknown> {
    if (options?.allowedContentTypes) {
        const rawType = req.headers.get('content-type') ?? '';
        const mime = rawType.split(';')[0]?.trim().toLowerCase() ?? '';
        if (!options.allowedContentTypes.includes(mime)) {
            throw new HttpBodyError(400, 'Unsupported content type');
        }
    }
    const text = await readLimitedText(req, maxBytes);
    if (!text.trim()) {
        if (options?.strict) {
            throw new HttpBodyError(400, 'Empty JSON body');
        }
        return {};
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        throw new HttpBodyError(400, 'Invalid JSON body');
    }
    if (options?.strict && (parsed === null || typeof parsed !== 'object')) {
        throw new HttpBodyError(400, 'JSON root must be an object or array');
    }
    return parsed;
}
