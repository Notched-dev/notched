import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { planInstall } from "../src/index.js";

/** A checkout whose built hook records `recorded` as the fingerprint of source file a.ts. */
function checkout(t: { after: (fn: () => void) => void }, recorded: "match" | "stale" | "no-sources") {
  const root = mkdtempSync(join(tmpdir(), "notched-install-build-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  mkdirSync(join(repo, "apps", "claude-code-hook", "dist"), { recursive: true });
  writeFileSync(join(repo, "apps", "claude-code-hook", "dist", "hook.mjs"), "// bundle\n");
  writeFileSync(join(repo, "notched.council.json"), "{}");
  writeFileSync(join(repo, "notched.supervisor.json"), "{}");
  if (recorded !== "no-sources") writeFileSync(join(repo, "a.ts"), "export const a = 1;\n");
  const hash = createHash("sha256").update("a.ts").update("\0").update("export const a = 1;\n").update("\0").digest("hex");
  writeFileSync(join(repo, "apps", "claude-code-hook", "dist", "hook-build.json"), JSON.stringify({ schemaVersion: 1, sourceHash: recorded === "stale" ? "sha256:older" : `sha256:${hash}`, trackedFiles: ["a.ts"] }));
  return { repoRoot: repo, environment: { CLAUDE_CONFIG_DIR: join(root, "claude"), NOTCHED_HOME: join(root, "home") } };
}

test("install refuses a hook build older than its sources; a current build, or a release without sources, installs", async (t) => {
  await assert.rejects(planInstall(checkout(t, "stale")), /older than its sources\. Run pnpm build:hook/);
  await planInstall(checkout(t, "match"));
  await planInstall(checkout(t, "no-sources"));
});
