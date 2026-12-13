import { readFile } from "node:fs/promises";
import path from "node:path";

/**
 * The default PICT and RLED placeholders are PNG files that Bazel used to
 * turn into modules. Both the bundler and the test runner need them, so the
 * plugin lives here rather than being duplicated in either.
 */
export function packedPngPlugin(projectRoot) {
    return {
        name: "pack-bazel-pngs",
        setup(buildContext) {
            buildContext.onResolve(
                { filter: /^novadatainterface\/default_(pict|rled)$/ },
                ({ path: modulePath }) => ({
                    namespace: "packed-png",
                    path: path.join(projectRoot, `${modulePath}.png`),
                }));
            buildContext.onLoad(
                { filter: /\.png$/, namespace: "packed-png" },
                async ({ path: pngPath }) => {
                    const png = await readFile(pngPath);
                    const b64 = png.toString("base64");
                    return {
                        contents: `const b=${JSON.stringify(b64)};export default typeof Buffer!=="undefined"?new Uint8Array(Buffer.from(b,"base64")):Uint8Array.from(atob(b),c=>c.charCodeAt(0));`,
                        loader: "js",
                    };
                });
        },
    };
}
