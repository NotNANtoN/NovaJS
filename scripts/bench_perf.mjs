#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { packedPngPlugin } from './packed_png_plugin.mjs';

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'novajs-bench-'));
const outfile = path.join(tmpDir, 'bench_perf.mjs');

await build({
    entryPoints: [path.join(root, 'scripts/bench_perf.ts')],
    bundle: true,
    plugins: [packedPngPlugin(root)],
    format: 'esm',
    platform: 'node',
    target: 'node24',
    banner: {
        js: 'import { createRequire as __createRequire } from "node:module"; import { fileURLToPath as __fileURLToPath } from "node:url"; import { dirname as __dirnameFunc } from "node:path"; const require = __createRequire(import.meta.url); const __filename = __fileURLToPath(import.meta.url); const __dirname = __dirnameFunc(__filename);',
    },
    external: ['sharp'],
    outfile,
    tsconfig: path.join(root, 'tsconfig.json'),
    logLevel: 'error',
});

const args = process.argv.slice(2);
const execArgs = process.versions.bun ? [outfile, ...args] : ['--expose-gc', outfile, ...args];
const child = spawn(process.execPath, execArgs, {
    cwd: root,
    env: { ...process.env, NODE_PATH: path.join(root, 'node_modules'), NOVAJS_ROOT: root },
    stdio: 'inherit',
});

child.on('exit', code => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    process.exit(code ?? 1);
});
