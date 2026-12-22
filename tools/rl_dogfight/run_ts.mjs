import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { packedPngPlugin } from '../../scripts/packed_png_plugin.mjs';

const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const entry = path.resolve(process.argv[2]);
const outFile = path.join('/tmp', `novajs-rl-${path.basename(entry, '.ts')}-${process.pid}.mjs`);

await build({
    entryPoints: [entry],
    bundle: true,
    plugins: [packedPngPlugin(root)],
    format: 'esm',
    platform: 'node',
    target: 'node24',
    external: ['bun:ffi', 'sharp'],
    outfile: outFile,
    tsconfig: path.join(root, 'tsconfig.json'),
    logLevel: 'error',
});

const res = spawnSync(process.execPath, [outFile, ...process.argv.slice(3)], {
    cwd: root,
    stdio: 'inherit',
});
process.exit(res.status ?? 1);
