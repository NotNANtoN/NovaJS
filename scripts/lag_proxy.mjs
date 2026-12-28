/** Local-only test proxy: delay real WebSocket frames without delaying asset loads. */

export async function startLagProxy({ target, latencyMs = 25, jitterMs = 0 }) {
    if (![latencyMs, jitterMs].every(value => Number.isFinite(value) && value >= 0 && value <= 1000)) {
        throw new Error('Test latency/jitter must be between 0 and 1000 milliseconds');
    }
    const origin = new URL(target);
    const timers = new Set();
    const pairs = new Set();
    const stats = { frames: 0, bytes: 0 };

    function byteLengthOf(data) {
        if (typeof data === 'string') return Buffer.byteLength(data);
        if (data instanceof ArrayBuffer) return data.byteLength;
        if (ArrayBuffer.isView(data)) return data.byteLength;
        return 0;
    }

    const server = Bun.serve({
        port: 0,
        hostname: '127.0.0.1',
        async fetch(req, srv) {
            if (req.headers.get('upgrade')?.toLowerCase() === 'websocket') {
                const reqUrl = new URL(req.url);
                const destination = new URL(reqUrl.pathname + reqUrl.search, origin);
                destination.protocol = origin.protocol === 'https:' ? 'wss:' : 'ws:';
                destination.host = origin.host;
                if (srv.upgrade(req, { data: { destination: destination.href } })) {
                    return undefined;
                }
                return new Response('Upgrade failed', { status: 400 });
            }
            const reqUrl = new URL(req.url);
            const upstreamUrl = new URL(reqUrl.pathname + reqUrl.search, origin);
            const headers = new Headers(req.headers);
            headers.set('host', origin.host);
            headers.set('accept-encoding', 'identity');
            try {
                const upstreamRes = await fetch(upstreamUrl, {
                    method: req.method,
                    headers,
                    body: req.method === 'GET' || req.method === 'HEAD' ? undefined : req.body,
                });
                const resHeaders = new Headers(upstreamRes.headers);
                resHeaders.delete('content-encoding');
                resHeaders.delete('content-length');
                return new Response(upstreamRes.body, {
                    status: upstreamRes.status,
                    statusText: upstreamRes.statusText,
                    headers: resHeaders,
                });
            } catch {
                return new Response(null, { status: 502 });
            }
        },
        websocket: {
            perMessageDeflate: false,
            open(downstream) {
                const upstream = new WebSocket(downstream.data.destination);
                upstream.binaryType = 'arraybuffer';
                const pairTimers = new Set();
                let closed = false;
                let downIndex = 0;
                let downLastDue = 0;
                let upIndex = 0;
                let upLastDue = 0;
                const waitingForUpstream = [];

                const close = () => {
                    if (closed) return;
                    closed = true;
                    for (const timer of pairTimers) {
                        clearTimeout(timer);
                        timers.delete(timer);
                    }
                    pairTimers.clear();
                    pairs.delete(pair);
                    try { downstream.close(); } catch {}
                    try { upstream.close(); } catch {}
                };

                const sendToUpstream = (data) => {
                    if (closed) return;
                    if (upstream.readyState === WebSocket.OPEN) upstream.send(data);
                    else if (upstream.readyState === WebSocket.CONNECTING) waitingForUpstream.push(data);
                };

                const schedule = (data, isDownToUp) => {
                    const idx = isDownToUp ? downIndex++ : upIndex++;
                    const jitter = [0, -1, 1, -0.5, 0.5][idx % 5] * jitterMs;
                    const now = performance.now();
                    const prevDue = isDownToUp ? downLastDue : upLastDue;
                    // Preserve TCP/WebSocket ordering even when delays vary.
                    const due = Math.max(prevDue, now + Math.max(0, latencyMs + jitter));
                    if (isDownToUp) downLastDue = due;
                    else upLastDue = due;
                    stats.frames++;
                    stats.bytes += byteLengthOf(data);
                    const timer = setTimeout(() => {
                        timers.delete(timer);
                        pairTimers.delete(timer);
                        if (closed) return;
                        if (isDownToUp) {
                            sendToUpstream(data);
                        } else if (downstream.readyState === 1) {
                            downstream.send(data);
                        }
                    }, Math.max(0, due - now));
                    timers.add(timer);
                    pairTimers.add(timer);
                };

                const pair = { close, scheduleDownToUp: (data) => schedule(data, true) };
                downstream.data.pair = pair;
                pairs.add(pair);

                upstream.addEventListener('open', () => {
                    for (const data of waitingForUpstream) sendToUpstream(data);
                    waitingForUpstream.length = 0;
                });
                upstream.addEventListener('message', event => {
                    schedule(event.data, false);
                });
                upstream.addEventListener('error', close);
                upstream.addEventListener('close', close);
            },
            message(downstream, message) {
                const payload = typeof message === 'string'
                    ? message
                    : new Uint8Array(message.buffer, message.byteOffset, message.byteLength).slice();
                downstream.data.pair?.scheduleDownToUp(payload);
            },
            close(downstream) {
                downstream.data.pair?.close();
            },
        },
    });

    return {
        url: `http://127.0.0.1:${server.port}`,
        stats,
        async close() {
            for (const timer of timers) clearTimeout(timer);
            timers.clear();
            for (const pair of [...pairs]) pair.close();
            server.stop(true);
        },
    };
}
