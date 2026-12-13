import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execSync } from "node:child_process";
import { build } from "esbuild";
import { packedPngPlugin } from "./packed_png_plugin.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distPath = path.join(projectRoot, "dist");
const buildInfoFile = path.join(projectRoot, "nova/src/client/build_info.json");

await rm(path.join(distPath, "chunks"), { recursive: true, force: true });
await mkdir(distPath, { recursive: true });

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


// Bun/npm may install a second copy of the @pixi/* packages nested inside
// node_modules/pixi.js/node_modules. Both copies then register handlers on
// the single shared @pixi/extensions registry, which throws "Extension type
// renderer already has a handler" at startup. Canonicalize every @pixi/*
// import to the top-level copy so exactly one instance is bundled.
const dedupePixiPlugin = {
    name: "dedupe-pixi",
    setup(buildContext) {
        buildContext.onResolve({ filter: /^@pixi\// }, args => {
            const [scope, name] = args.path.split("/");
            const rest = args.path.split("/").slice(2).join("/");
            // Prefer the version-consistent set pinned by pixi.js itself.
            const nested = path.join(
                projectRoot, "node_modules", "pixi.js", "node_modules", scope, name);
            const top = path.join(projectRoot, "node_modules", scope, name);
            const pkgRoot = existsSync(nested) ? nested : top;
            const pkg = JSON.parse(
                readFileSync(path.join(pkgRoot, "package.json"), "utf8"));
            let subPath;
            if (rest) {
                subPath = rest;
            } else {
                const exp = pkg.exports?.["."];
                subPath = exp?.import?.default ?? exp?.import ?? pkg.module ?? pkg.main;
            }
            return { path: path.join(pkgRoot, subPath) };
        });
    },
};

const browserOptimizationPlugin = {
    name: "browser-byte-minimization",
    setup(buildContext) {
        const pixiEntry = path.join(projectRoot, "scripts/pixi_browser_entry.mjs");
        const xmldomShim = path.join(projectRoot, "scripts/xmldom_browser_shim.mjs");
        const npcShim = path.join(projectRoot, "scripts/npc_plugin_browser_shim.mjs");
        const trackerShim = path.join(projectRoot, "scripts/system_state_tracker_browser_shim.mjs");

        buildContext.onResolve({ filter: /^pixi\.js$/ }, () => ({
            path: pixiEntry,
        }));
        buildContext.onResolve({ filter: /^@xmldom\/xmldom$/ }, () => ({
            path: xmldomShim,
        }));
        buildContext.onResolve({ filter: /^\.\/npc_plugin$/ }, args => {
            if (args.resolveDir.endsWith(path.join("nova", "src", "nova_plugin"))) {
                return { path: npcShim };
            }
            return undefined;
        });
        buildContext.onResolve({ filter: /^\.\/system_state_tracker$/ }, args => {
            if (args.resolveDir.endsWith(path.join("nova", "src", "nova_plugin"))) {
                return { path: trackerShim };
            }
            return undefined;
        });
    },
};

const commonOptions = {
    absWorkingDir: projectRoot,
    bundle: true,
    define: {
        __BUILD_COMMIT__: JSON.stringify(commitHash),
        __BUILD_MESSAGE__: JSON.stringify(commitMessage),
        __BUILD_DATE__: JSON.stringify(commitDate),
    },
    logLevel: "info",
    plugins: [packedPngPlugin(projectRoot)],
    resolveExtensions: [".mjs", ".js", ".ts", ".tsx", ".jsx"],
    sourcemap: true,
    sourcesContent: true,
    target: "es2020",
    tsconfig: path.join(projectRoot, "tsconfig.json"),
};

await Promise.all([
    build({
        ...commonOptions,
        alias: {
            path: "path-browserify",
        },
        chunkNames: "chunks/[name]-[hash]",
        entryPoints: {
            browser_bundle: path.join(projectRoot, "nova/src/browser.ts"),
        },
        format: "esm",
        mainFields: ["browser", "module", "main"],
        minify: true,
        outdir: distPath,
        platform: "browser",
        plugins: [packedPngPlugin(projectRoot), browserOptimizationPlugin],
        splitting: true,
    }),
    build({
        ...commonOptions,
        entryPoints: [path.join(projectRoot, "nova/src/server/parsing/nova_parse_worker.ts")],
        external: ["lamejs"],
        format: "esm",
        banner: {
            js: 'import { createRequire as __createRequire } from "node:module"; import { fileURLToPath as __fileURLToPath } from "node:url"; import { dirname as __dirnameFunc } from "node:path"; const require = __createRequire(import.meta.url); const __filename = __fileURLToPath(import.meta.url); const __dirname = __dirnameFunc(__filename);',
        },
        keepNames: true,
        outfile: path.join(distPath, "nova_parse_worker.js"),
        platform: "node",
    }),
    build({
        ...commonOptions,
        entryPoints: [path.join(projectRoot, "nova/server.ts")],
        external: ["sharp", "ws"],
        format: "esm",
        banner: {
            js: 'import { createRequire as __createRequire } from "node:module"; import { fileURLToPath as __fileURLToPath } from "node:url"; import { dirname as __dirnameFunc } from "node:path"; const require = __createRequire(import.meta.url); const __filename = __fileURLToPath(import.meta.url); const __dirname = __dirnameFunc(__filename);',
        },
        keepNames: true,
        outfile: path.join(distPath, "server.js"),
        platform: "node",
    }),
]);
