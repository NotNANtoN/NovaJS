import { rmSync } from 'node:fs';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { packedPngPlugin } from './packed_png_plugin.mjs';

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

async function testFiles(directory) {
    const entries = await readdir(directory, { withFileTypes: true });
    const files = [];
    for (const entry of entries) {
        const entryPath = path.join(directory, entry.name);
        if (entry.isDirectory() && entry.name !== 'node_modules'
            && entry.name !== 'dist') {
            files.push(...await testFiles(entryPath));
        } else if (entry.isFile() && entry.name.endsWith('_test.ts')) {
            files.push(entryPath);
        }
    }
    return files.sort();
}

const discoveredTests = await testFiles(root);
const skipReasons = new Map([
    ['/nova/src/display/display_plugin_test.ts', 'browser-only Pixi renderer'],
    ['/novaparse/test/NovaParse_test.ts', 'legacy lamejs loader'],
]);
const skippedTests = discoveredTests.filter(file =>
    [...skipReasons.keys()].some(suffix => file.endsWith(suffix)));
// Optional substring filters: `npm test -- jump_plugin sound_plugin`.
const filters = process.argv.slice(2);
const tests = discoveredTests.filter(file => !skippedTests.includes(file)
    && (filters.length === 0 || filters.some(filter => file.includes(filter))));
if (tests.length === 0) {
    throw new Error('No *_test.ts files found');
}
if (skippedTests.length > 0) {
    console.warn(`Skipped ${skippedTests.length} environment-specific test(s): ${
        skippedTests.map(file => `${path.relative(root, file)} (${
            [...skipReasons.entries()].find(([suffix]) => file.endsWith(suffix))?.[1]
        })`).join(', ')}`);
}

const runner = path.join(root, 'scripts/run_one_test.mjs');
const maxConcurrency = Math.max(2, Math.min(os.cpus().length, 6));
const envConcurrency = Number.parseInt(process.env.NOVA_TEST_CONCURRENCY ?? '', 10);
const requestedConcurrency = Number.isFinite(envConcurrency) && envConcurrency >= 1
    ? envConcurrency
    : maxConcurrency;
const concurrency = Math.min(requestedConcurrency, tests.length);

let failures = 0;
let completed = 0;
const timings = [];
const activeWorkers = new Set();

const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'novajs-tests-'));
let cleanedUp = false;
function cleanupSync() {
    if (cleanedUp) {
        return;
    }
    cleanedUp = true;
    for (const proc of activeWorkers) {
        try {
            proc.kill();
        } catch {}
    }
    try {
        rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
}

const onSigInt = () => {
    cleanupSync();
    process.exit(130);
};
const onSigTerm = () => {
    cleanupSync();
    process.exit(143);
};
process.on('SIGINT', onSigInt);
process.on('SIGTERM', onSigTerm);

const startTime = Date.now();
let bundleElapsedMs = 0;

function drainStream(stream, chunks) {
    const decoder = new TextDecoder();
    return (async () => {
        const reader = stream.getReader();
        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) {
                    break;
                }
                if (value) {
                    chunks.push(decoder.decode(value, { stream: true }));
                }
            }
        } catch {}
    })();
}

try {
    // Schedule larger test files first (LPT) so heavy simulations start immediately
    // on dedicated workers instead of creating tail latency at the end of the run.
    const sizedEntries = await Promise.all(
        tests.map(async (test, index) => ({
            test,
            entryName: `test_${index}`,
            size: (await stat(test)).size,
        })),
    );
    sizedEntries.sort((a, b) => b.size - a.size);

    const entryPoints = {};
    const compiledEntries = sizedEntries.map(({ test, entryName }) => {
        entryPoints[entryName] = test;
        return {
            test,
            output: path.join(tmpDir, `${entryName}.mjs`),
        };
    });

    const bundleStart = Date.now();
    await build({
        entryPoints,
        bundle: true,
        splitting: true,
        outdir: tmpDir,
        outExtension: { '.js': '.mjs' },
        plugins: [packedPngPlugin(root)],
        format: 'esm',
        platform: 'node',
        target: 'node24',
        banner: {
            js: 'import { createRequire as __createRequire } from "node:module"; import { fileURLToPath as __fileURLToPath } from "node:url"; import { dirname as __dirnameFunc } from "node:path"; const require = __createRequire(import.meta.url); const __filename = __fileURLToPath(import.meta.url); const __dirname = __dirnameFunc(__filename);',
        },
        external: ['jasmine', 'sharp', 'esbuild', 'bun:sqlite', 'rxjs'],
        tsconfig: path.join(root, 'tsconfig.json'),
        logLevel: 'error',
    });
    bundleElapsedMs = Date.now() - bundleStart;

    const workerEnv = {
        ...process.env,
        NODE_PATH: path.join(root, 'node_modules'),
        NOVAJS_ROOT: root,
    };

    function spawnPersistentWorker() {
        let resolveNext = null;
        const stdoutChunks = [];
        const stderrChunks = [];
        const proc = Bun.spawn([process.execPath, runner, '--worker'], {
            cwd: root,
            env: workerEnv,
            stdout: 'pipe',
            stderr: 'pipe',
            ipc(msg) {
                if (resolveNext) {
                    const resolve = resolveNext;
                    resolveNext = null;
                    resolve(msg);
                }
            },
        });
        activeWorkers.add(proc);
        drainStream(proc.stdout, stdoutChunks);
        drainStream(proc.stderr, stderrChunks);

        const waitMessage = () => new Promise(resolve => {
            resolveNext = resolve;
            proc.exited.then(code => {
                activeWorkers.delete(proc);
                if (resolveNext === resolve) {
                    resolveNext = null;
                    resolve({
                        ok: false,
                        exited: true,
                        failures: [`Test worker exited unexpectedly with code ${code}`],
                    });
                }
            });
        });

        return {
            proc,
            stdoutChunks,
            stderrChunks,
            waitMessage,
            kill() {
                activeWorkers.delete(proc);
                try {
                    proc.kill();
                } catch {}
            },
        };
    }

    let nextIndex = 0;

    async function runWorkerPool() {
        let worker = null;
        try {
            while (nextIndex < compiledEntries.length) {
                const { test, output } = compiledEntries[nextIndex++];
                if (!worker) {
                    worker = spawnPersistentWorker();
                    const ready = await worker.waitMessage();
                    if (!ready?.ready) {
                        worker.kill();
                        worker = null;
                        throw new Error('Test worker failed to initialize');
                    }
                }

                worker.stdoutChunks.length = 0;
                worker.stderrChunks.length = 0;
                const testStart = Date.now();
                const responsePromise = worker.waitMessage();
                worker.proc.send({ file: output });
                const result = await responsePromise;
                const elapsedMs = Date.now() - testStart;

                timings.push({
                    file: path.relative(root, test),
                    ms: elapsedMs,
                });

                if (!result?.ok) {
                    failures++;
                    // Give buffered stdout/stderr pipes a brief moment to flush on failure.
                    await new Promise(resolve => setTimeout(resolve, 15));
                    console.error(`\nFAILED: ${path.relative(root, test)}`);
                    if (result?.failures?.length) {
                        for (const failure of result.failures) {
                            console.error(failure);
                        }
                    }
                    const stdout = worker.stdoutChunks.join('');
                    const stderr = worker.stderrChunks.join('');
                    if (stdout) {
                        console.log(stdout);
                    }
                    if (stderr) {
                        console.error(stderr);
                    }
                }

                if (result?.exited) {
                    worker.kill();
                    worker = null;
                }

                completed++;
                process.stdout.write(`\r[${completed}/${tests.length}] Running test suite...`);
            }
        } finally {
            worker?.kill();
        }
    }

    const workers = Array.from({ length: concurrency }, () => runWorkerPool());
    await Promise.all(workers);
} finally {
    process.off('SIGINT', onSigInt);
    process.off('SIGTERM', onSigTerm);
    cleanedUp = true;
    for (const proc of activeWorkers) {
        try {
            proc.kill();
        } catch {}
    }
    await rm(tmpDir, { recursive: true, force: true });
}

const elapsed = ((Date.now() - startTime) / 1000).toFixed(2);
console.log(`\nRan ${tests.length} test files in ${elapsed}s with ${concurrency} parallel workers; ${failures} failed.`);

const timingsFlag = process.env.NOVA_TEST_TIMINGS;
if (timingsFlag && timingsFlag !== '0' && timingsFlag !== 'false') {
    const parsed = Number.parseInt(timingsFlag, 10);
    const topCount = Number.isFinite(parsed) && parsed > 1 ? parsed : 3;
    const slowest = [...timings].sort((a, b) => b.ms - a.ms).slice(0, topCount);
    console.log(`Bundle time: ${(bundleElapsedMs / 1000).toFixed(2)}s`);
    console.log(`Top ${slowest.length} slowest test files:`);
    for (const entry of slowest) {
        console.log(`  ${(entry.ms / 1000).toFixed(2)}s  ${entry.file}`);
    }
}

process.exitCode = failures === 0 ? 0 : 1;
