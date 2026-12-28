import { build } from 'esbuild';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { packedPngPlugin } from '../../scripts/packed_png_plugin.mjs';

const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const outDir = path.join(root, 'tools/rl_dogfight/runs');
mkdirSync(outDir, { recursive: true });

const defaultTargets = [
    ['tools/rl_dogfight/real_ecs_dogfight_worker.ts', 'dogfight_worker.mjs'],
    ['tools/rl_dogfight/real_ecs_dogfight_v5_worker.ts', 'dogfight_v5_worker.mjs'],
    ['tools/rl_dogfight/real_ecs_miner_worker.ts', 'miner_worker.mjs'],
    ['tools/rl_dogfight/real_ecs_macro_worker.ts', 'macro_worker.mjs'],
    ['tools/rl_dogfight/real_ecs_unified_worker.ts', 'unified_worker.mjs'],
    ['tools/rl_dogfight/real_ecs_escort_worker.ts', 'escort_worker.mjs'],
];

const requested = process.argv.slice(2);
const targets = requested.length > 0
    ? requested.map((f) => [f, `${path.basename(f, '.ts')}.mjs`])
    : defaultTargets.filter(([src]) => existsSync(path.join(root, src)));

await Promise.all(
    targets.map(async ([src, outName]) => {
        const entry = path.join(root, src);
        const outfile = path.join(outDir, outName);
        const t0 = performance.now();
        await build({
            entryPoints: [entry],
            bundle: true,
            plugins: [packedPngPlugin(root)],
            format: 'esm',
            platform: 'node',
            target: 'es2022',
            external: ['bun:ffi', 'sharp'],
            outfile,
            tsconfig: path.join(root, 'tsconfig.json'),
            logLevel: 'error',
        });
        console.log(`[build_workers] ${src} -> ${outName} (${(performance.now() - t0).toFixed(0)} ms)`);
    }),
);
