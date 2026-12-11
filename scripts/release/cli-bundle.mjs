import { createHash } from "node:crypto";
import { cp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

/**
 * Builds the `notched` command as one file run by Node, the same way `scripts/build-hook.mjs` builds the hook.
 *
 * The bundle carries the Core packages, so an installed Notched needs no `node_modules`, no TypeScript loader, and no
 * checkout. The built-in Profile library is copied next to the bundle (`library-builtin/`), which is where the library
 * looks for it, and the build manifest records the sources it came from so `scripts/check-hook-build.mjs --with-cli`
 * can refuse a stale bundle.
 */
export const CLI_BUNDLE = "apps/cli/dist/notched.mjs";
export const CLI_MANIFEST = "apps/cli/dist/cli-build.json";
export const CLI_LIBRARY = "apps/cli/dist/library-builtin";
export const CLI_BUILD_SCRIPT = "scripts/release/cli-bundle.mjs";
export const CLI_BUILD_SCHEMA = 1;

const LIBRARY_SOURCE = "packages/profiles/library";

export async function buildCliBundle(root = process.cwd()) {
  const bundlePath = resolve(root, CLI_BUNDLE);
  const manifestPath = resolve(root, CLI_MANIFEST);
  const result = await build({
    absWorkingDir: root,
    entryPoints: ["apps/cli/src/index.ts"],
    outfile: bundlePath,
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    packages: "bundle",
    minify: true,
    metafile: true,
    logLevel: "warning",
  });

  const libraryDir = resolve(root, LIBRARY_SOURCE);
  const libraryTarget = resolve(root, CLI_LIBRARY);
  await rm(libraryTarget, { recursive: true, force: true });
  await cp(libraryDir, libraryTarget, { recursive: true });
  const libraryFiles = (await readdir(libraryDir, { recursive: true })).filter((name) => name.endsWith(".json")).map((name) => `${LIBRARY_SOURCE}/${name.replaceAll("\\", "/")}`);

  const inputFiles = Object.keys(result.metafile.inputs).sort();
  const trackedFiles = [...new Set([
    ...inputFiles,
    ...libraryFiles,
    CLI_BUILD_SCRIPT,
    "package.json",
    "pnpm-lock.yaml",
    "tsconfig.json",
    ...inputFiles.map(workspaceManifest).filter(Boolean),
  ])].sort();
  const sourceHash = await hashFiles(root, trackedFiles);
  await mkdir(dirname(manifestPath), { recursive: true });
  await writeFile(manifestPath, `${JSON.stringify({ schemaVersion: CLI_BUILD_SCHEMA, sourceHash, trackedFiles }, null, 2)}\n`);
  return { bundlePath, manifestPath, sourceHash, trackedFiles };
}

/** Whether the built command still matches its sources; a stale bundle must be rebuilt, never shipped. */
export async function checkCliBundle(root = process.cwd()) {
  const bundlePath = resolve(root, CLI_BUNDLE);
  const manifestPath = resolve(root, CLI_MANIFEST);
  let manifest;
  try {
    manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    await readFile(bundlePath);
  } catch (error) {
    const detail = error instanceof Error && error.code === "ENOENT" ? "the command bundle or build manifest is missing" : error.message;
    return { ok: false, detail };
  }
  try {
    const current = await hashFiles(root, manifest.trackedFiles);
    if (manifest.schemaVersion !== CLI_BUILD_SCHEMA || current !== manifest.sourceHash) return { ok: false, detail: "source files changed" };
    return { ok: true, sourceHash: manifest.sourceHash };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
}

function workspaceManifest(file) {
  const normalized = file.replaceAll("\\", "/");
  const parts = normalized.split("/");
  if (parts[0] === "apps" && parts[1]) return `apps/${parts[1]}/package.json`;
  if (parts[0] !== "packages") return undefined;
  if (parts[1] === "adapters" && parts[2]) return `packages/adapters/${parts[2]}/package.json`;
  return parts[1] ? `packages/${parts[1]}/package.json` : undefined;
}

async function hashFiles(root, files) {
  const hash = createHash("sha256");
  for (const file of files) {
    hash.update(file);
    hash.update("\0");
    hash.update(await readFile(resolve(root, file)));
    hash.update("\0");
  }
  return `sha256:${hash.digest("hex")}`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const built = await buildCliBundle();
  process.stdout.write(`Built ${built.bundlePath}\nTracked ${built.trackedFiles.length} build inputs; source hash ${built.sourceHash}\n`);
}
