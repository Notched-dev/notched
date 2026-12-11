import { createHash } from "node:crypto";
import { cp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { build } from "esbuild";

const root = process.cwd();
const output = resolve(root, "apps/claude-code-hook/dist/hook.mjs");
const manifestPath = resolve(root, "apps/claude-code-hook/dist/hook-build.json");
const buildScript = "scripts/build-hook.mjs";
const result = await build({
  absWorkingDir: root,
  entryPoints: ["apps/claude-code-hook/src/main.ts"],
  outfile: output,
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  packages: "bundle",
  minify: true,
  metafile: true,
  logLevel: "warning",
});

// The built hook finds built-in Profiles in library-builtin/ next to itself (see BUILT_IN_LIBRARY_DIR).
const libraryDir = resolve(root, "packages/profiles/library");
const builtInCopy = resolve(root, "apps/claude-code-hook/dist/library-builtin");
await rm(builtInCopy, { recursive: true, force: true });
await cp(libraryDir, builtInCopy, { recursive: true });
const libraryFiles = (await readdir(libraryDir, { recursive: true })).filter((name) => name.endsWith(".json")).map((name) => `packages/profiles/library/${name.replaceAll("\\", "/")}`);

const inputFiles = Object.keys(result.metafile.inputs).sort();
const trackedFiles = [...new Set([
  ...inputFiles,
  ...libraryFiles,
  buildScript,
  "package.json",
  "pnpm-lock.yaml",
  "tsconfig.json",
  ...inputFiles.map(workspaceManifest).filter(Boolean),
])].sort();
const sourceHash = await hashFiles(trackedFiles);
await mkdir(dirname(manifestPath), { recursive: true });
await writeFile(manifestPath, `${JSON.stringify({ schemaVersion: 1, sourceHash, trackedFiles }, null, 2)}\n`, { flag: "w" });
process.stdout.write(`Built ${output}\nTracked ${trackedFiles.length} build inputs; source hash ${sourceHash}\n`);

function workspaceManifest(file) {
  const normalized = file.replaceAll("\\", "/");
  const parts = normalized.split("/");
  if (parts[0] === "apps" && parts[1]) return `apps/${parts[1]}/package.json`;
  if (parts[0] !== "packages") return undefined;
  if (parts[1] === "adapters" && parts[2]) return `packages/adapters/${parts[2]}/package.json`;
  return parts[1] ? `packages/${parts[1]}/package.json` : undefined;
}

async function hashFiles(files) {
  const hash = createHash("sha256");
  for (const file of files) {
    hash.update(file);
    hash.update("\0");
    hash.update(await readFile(resolve(root, file)));
    hash.update("\0");
  }
  return `sha256:${hash.digest("hex")}`;
}
