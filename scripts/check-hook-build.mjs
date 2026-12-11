import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { checkCliBundle } from "./release/cli-bundle.mjs";

const root = process.cwd();
const manifestPath = resolve(root, "apps/claude-code-hook/dist/hook-build.json");
const bundlePath = resolve(root, "apps/claude-code-hook/dist/hook.mjs");

/**
 * The built hook must match its sources before typecheck, tests, or a release: tests run the bundle, and a release
 * ships it. `--with-cli` also checks the `notched` command bundle, which only the release build needs.
 */
try {
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  await readFile(bundlePath);
  const hash = createHash("sha256");
  for (const file of manifest.trackedFiles) {
    hash.update(file);
    hash.update("\0");
    hash.update(await readFile(resolve(root, file)));
    hash.update("\0");
  }
  const current = `sha256:${hash.digest("hex")}`;
  if (manifest.schemaVersion !== 1 || current !== manifest.sourceHash) throw new Error("source files changed");
} catch (error) {
  const detail = error instanceof Error && error.code === "ENOENT" ? "the hook bundle or build manifest is missing" : error.message;
  process.stderr.write(`Notched hook bundle is stale (${detail}). Run pnpm build:hook before typecheck, tests, or install.\n`);
  process.exitCode = 1;
}

if (process.argv.includes("--with-cli")) {
  const cli = await checkCliBundle(root);
  if (!cli.ok) {
    process.stderr.write(`Notched command bundle is stale (${cli.detail}). Run pnpm build:cli before a release.\n`);
    process.exitCode = 1;
  }
}
