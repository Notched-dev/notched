// Bundles the local HTTP server (and the workspace Core packages it imports) into build/server.mjs so the
// Electron shell can run it in-process without a TypeScript loader or nested node_modules at runtime.
import { build } from "esbuild";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const desktopDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const outfile = join(desktopDir, "dist", "server.mjs");

await mkdir(dirname(outfile), { recursive: true });

const result = await build({
  entryPoints: [join(desktopDir, "src", "server.ts")],
  outfile,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  tsconfig: join(desktopDir, "..", "..", "tsconfig.json"),
  sourcemap: false,
  legalComments: "none",
  logLevel: "info",
  banner: { js: "// Bundled from apps/desktop/src/server.ts by scripts/build-server.mjs. Rebuild, do not edit." },
});

if (result.errors.length > 0) process.exitCode = 1;
process.stdout.write(`[build] server bundle written to ${outfile}\n`);
