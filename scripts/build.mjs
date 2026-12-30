import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { cp, mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execSync } from "node:child_process";
import { build, context } from "esbuild";
import { packedPngPlugin } from "./packed_png_plugin.mjs";

const watchMode = process.argv.includes("--watch");
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distPath = path.join(projectRoot, "dist");
const buildInfoFile = path.join(projectRoot, "nova/src/client/build_info.json");

if (!watchMode) {
    await rm(distPath, { recursive: true, force: true });
}
await mkdir(distPath, { recursive: true });
const sourceAssetsDir = path.join(projectRoot, "nova/assets");
if (existsSync(sourceAssetsDir)) {
    await cp(sourceAssetsDir, path.join(distPath, "assets"), { recursive: true });
}

let commitHash = process.env.BUILD_COMMIT || process.env.GITHUB_SHA?.slice(0, 7) || "";
let commitMessage = process.env.BUILD_MESSAGE || "";
let commitDate = process.env.BUILD_DATE || "";

// Try git first if available
try {
    if (!commitHash) {
        commitHash = execSync("git rev-parse --short HEAD", { cwd: projectRoot, encoding: "utf8" }).trim();
    }
    if (!commitMessage) {
        commitMessage = execSync('git log -1 --format="%s"', { cwd: projectRoot, encoding: "utf8" }).trim();
    }
    if (!commitDate) {
        commitDate = execSync('git log -1 --format="%cd" --date=format:"%Y-%m-%d %H:%M %z"', { cwd: projectRoot, encoding: "utf8" }).trim();
    }
    writeFileSync(buildInfoFile, JSON.stringify({ commit: commitHash, message: commitMessage, date: commitDate }, null, 2) + "\n");
} catch {}

// Fallback to a locally generated (gitignored) build_info.json when git is not
// available. Docker builds receive BUILD_* build args instead.
if ((!commitHash || commitHash === "dev" || !commitMessage || !commitDate) && existsSync(buildInfoFile)) {
    try {
        const cached = JSON.parse(readFileSync(buildInfoFile, "utf8"));
        commitHash = commitHash || cached.commit;
        commitMessage = commitMessage || cached.message;
        commitDate = commitDate || cached.date;
    } catch {}
}

commitHash = commitHash || "dev";
commitMessage = commitMessage || "local development";
if (!commitDate) {
    const now = new Date();
    commitDate = now.toISOString().replace("T", " ").slice(0, 16) + " UTC";
}


const browserOptimizationPlugin = {
    name: "browser-byte-minimization",
    setup(buildContext) {
        const pixiEntry = path.join(projectRoot, "scripts/pixi_browser_entry.mjs");
        const xmldomShim = path.join(projectRoot, "scripts/xmldom_browser_shim.mjs");

        buildContext.onResolve({ filter: /^pixi\.js$/ }, () => ({
            path: pixiEntry,
        }));
        buildContext.onResolve({ filter: /^@xmldom\/xmldom$/ }, () => ({
            path: xmldomShim,
        }));
    },
};

function watchTimingPlugin(label) {
    return {
        name: `watch-timing-${label}`,
        setup(buildContext) {
            let startedAt = 0;
            buildContext.onStart(() => {
                startedAt = Date.now();
            });
            buildContext.onEnd((result) => {
                const elapsedMs = Date.now() - startedAt;
                if (result.errors.length > 0) {
                    console.error(`[watch] ${label} failed (${result.errors.length} error(s)) in ${elapsedMs}ms`);
                } else {
                    console.log(`[watch] ${label} built in ${elapsedMs}ms`);
                }
            });
        },
    };
}

const commonOptions = {
    absWorkingDir: projectRoot,
    bundle: true,
    define: {
        __BUILD_COMMIT__: JSON.stringify(commitHash),
        __BUILD_MESSAGE__: JSON.stringify(commitMessage),
        __BUILD_DATE__: JSON.stringify(commitDate),
    },
    logLevel: watchMode ? "warning" : "info",
    plugins: [packedPngPlugin(projectRoot)],
    resolveExtensions: [".mjs", ".js", ".ts", ".tsx", ".jsx"],
    sourcemap: true,
    sourcesContent: process.env.NODE_ENV !== "production",
    target: "es2020",
    tsconfig: path.join(projectRoot, "tsconfig.json"),
};

const nodeBanner = {
    js: 'import { createRequire as __createRequire } from "node:module"; import { fileURLToPath as __fileURLToPath } from "node:url"; import { dirname as __dirnameFunc } from "node:path"; const require = __createRequire(import.meta.url); const __filename = __fileURLToPath(import.meta.url); const __dirname = __dirnameFunc(__filename);',
};

const browserOptions = {
    ...commonOptions,
    chunkNames: "chunks/[name]-[hash]",
    entryPoints: {
        browser_bundle: path.join(projectRoot, "nova/src/browser.ts"),
    },
    format: "esm",
    mainFields: ["browser", "module", "main"],
    minify: !watchMode,
    outdir: distPath,
    platform: "browser",
    plugins: [
        packedPngPlugin(projectRoot),
        browserOptimizationPlugin,
        ...(watchMode ? [watchTimingPlugin("browser_bundle")] : []),
    ],
    splitting: true,
};

const parseWorkerOptions = {
    ...commonOptions,
    entryPoints: [path.join(projectRoot, "nova/src/server/parsing/nova_parse_worker.ts")],
    external: ["lamejs"],
    format: "esm",
    banner: nodeBanner,
    keepNames: true,
    outfile: path.join(distPath, "nova_parse_worker.js"),
    platform: "node",
    plugins: [
        packedPngPlugin(projectRoot),
        ...(watchMode ? [watchTimingPlugin("nova_parse_worker")] : []),
    ],
};

const serverOptions = {
    ...commonOptions,
    entryPoints: [path.join(projectRoot, "nova/server.ts")],
    external: ["sharp", "bun:sqlite"],
    format: "esm",
    banner: nodeBanner,
    keepNames: true,
    outfile: path.join(distPath, "server.js"),
    platform: "node",
    plugins: [
        packedPngPlugin(projectRoot),
        ...(watchMode ? [watchTimingPlugin("server")] : []),
    ],
};

if (watchMode) {
    const settled = await Promise.allSettled([
        context(browserOptions),
        context(parseWorkerOptions),
        context(serverOptions),
    ]);
    const contexts = settled
        .filter(result => result.status === "fulfilled")
        .map(result => result.value);
    const firstFailure = settled.find(result => result.status === "rejected");
    if (firstFailure) {
        await Promise.allSettled(contexts.map(ctx => ctx.dispose()));
        throw firstFailure.reason;
    }
    try {
        await Promise.all(contexts.map(ctx => ctx.watch()));
    } catch (error) {
        await Promise.allSettled(contexts.map(ctx => ctx.dispose()));
        throw error;
    }
    console.log("[watch] Watching browser_bundle, nova_parse_worker, and server for changes...");

    let shuttingDown = false;
    const shutdown = async () => {
        if (shuttingDown) {
            return;
        }
        shuttingDown = true;
        try {
            await Promise.allSettled(contexts.map(ctx => ctx.dispose()));
        } finally {
            process.exit(0);
        }
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
} else {
    await Promise.all([
        build(browserOptions),
        build(parseWorkerOptions),
        build(serverOptions),
    ]);
}
