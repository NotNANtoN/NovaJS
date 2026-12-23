#!/usr/bin/env node
// Summarizes development-only performance telemetry JSONL files or JSON exports.
//
//   node scripts/perf_stats_report.mjs [file-or-dir ...] [--json] [--stalls N]
//   bun scripts/perf_stats_report.mjs [file-or-dir ...] [--json] [--stalls N]
//
// Defaults to reading ./perf_stats/.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'novajs-perf-report-'));
const bundlePath = path.join(tmpDir, 'report.mjs');

try {
    await build({
        entryPoints: [path.join(root, 'nova/src/server/perf_stats_report.ts')],
        bundle: true,
        format: 'esm',
        platform: 'node',
        target: 'node24',
        outfile: bundlePath,
        tsconfig: path.join(root, 'tsconfig.json'),
        logLevel: 'error',
    });

    const { parsePerfStats, buildPerfReport, formatPerfReport } = await import(
        pathToFileURL(bundlePath).href
    );

    const args = process.argv.slice(2);
    const asJson = args.includes('--json');
    let stallLimit = 15;
    const inputs = [];
    for (let i = 0; i < args.length; i++) {
        if (args[i] === '--json') {
            continue;
        }
        if (args[i] === '--stalls') {
            const parsed = Number(args[++i]);
            if (Number.isFinite(parsed) && parsed >= 0) {
                stallLimit = Math.floor(parsed);
            }
            continue;
        }
        inputs.push(args[i]);
    }
    if (inputs.length === 0) {
        inputs.push(path.join(root, 'perf_stats'));
    }

    const files = [];
    for (const input of inputs) {
        if (!fs.existsSync(input)) {
            console.error(`no such file or directory: ${input}`);
            process.exitCode = 2;
            break;
        }
        if (fs.statSync(input).isDirectory()) {
            for (const name of fs.readdirSync(input).sort()) {
                if (name.endsWith('.jsonl') || name.endsWith('.json')) {
                    files.push(path.join(input, name));
                }
            }
        } else {
            files.push(input);
        }
    }

    if (!process.exitCode) {
        const samples = [];
        let skipped = 0;
        for (const file of files) {
            const parsed = parsePerfStats(fs.readFileSync(file, 'utf8'));
            samples.push(...parsed.samples);
            skipped += parsed.skipped;
        }
        const report = buildPerfReport(samples, skipped, stallLimit);
        console.log(asJson ? JSON.stringify(report, null, 2) : formatPerfReport(report));
    }
} finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
}
