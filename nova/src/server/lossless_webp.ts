import sharp from 'sharp';

// NovaJS only encodes raster PNG buffers to WebP; block libvips SVG decoding
// as defense-in-depth against upstream librsvg vulnerabilities (GHSA-wq5f-xc86-pv6w).
sharp.block({ operation: ['VipsForeignLoadSvg'] });

export type WebPEncode = (png: Buffer) => Promise<Buffer>;

export async function encodeLosslessWebP(png: Buffer): Promise<Buffer> {
    return sharp(png)
        .webp({
            effort: 0,
            lossless: true,
        })
        .toBuffer();
}

export const DEFAULT_MAX_WEBP_CACHE_ENTRIES = 2_048;

export class LosslessWebPCache {
    private readonly encoded = new Map<string, Promise<Buffer>>();
    private queue = Promise.resolve();
    private readonly maxEntries: number;

    constructor(
        private readonly encode: WebPEncode = encodeLosslessWebP,
        maxEntries = DEFAULT_MAX_WEBP_CACHE_ENTRIES,
    ) {
        this.maxEntries = Math.max(1, Math.floor(maxEntries));
    }

    get size(): number {
        return this.encoded.size;
    }

    get(key: string, png: Buffer): Promise<Buffer> {
        const cached = this.encoded.get(key);
        if (cached) {
            // Refresh LRU order on hit.
            this.encoded.delete(key);
            this.encoded.set(key, cached);
            return cached;
        }

        while (this.encoded.size >= this.maxEntries) {
            const oldest = this.encoded.keys().next();
            if (oldest.done) break;
            this.encoded.delete(oldest.value);
        }

        const result = this.queue.then(() => this.encode(png));
        this.queue = result.then(() => undefined, () => undefined);
        this.encoded.set(key, result);
        void result.catch(() => {
            if (this.encoded.get(key) === result) {
                this.encoded.delete(key);
            }
        });
        return result;
    }
}
