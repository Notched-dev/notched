import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadProviderEnvironment } from "../src/env.js";

test("provider environment loader reads only named local settings and preserves process env precedence", async () => {
  const root = await mkdtemp(join(tmpdir(), "notched-provider-env-"));
  try {
    await writeFile(join(root, ".env.local"), "OPENROUTER_API_KEY='file-key'\nJEV_API_KEY=file-jev\nJEV_BASE_URL=https://example.test\nUNRELATED_SECRET=not-loaded\n");
    const env = await loadProviderEnvironment(root, { OPENROUTER_API_KEY: "process-key", NOTCHED_HOME: join(root, "no-home") });
    assert.deepEqual(env, { OPENROUTER_API_KEY: "process-key", JEV_API_KEY: "file-jev", JEV_BASE_URL: "https://example.test" });
    assert.ok(!JSON.stringify(env).includes("not-loaded"));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("a key set up once in Notched's per-machine folder is used by every project; the project's own file wins", async () => {
  const root = await mkdtemp(join(tmpdir(), "notched-provider-env-"));
  try {
    const home = join(root, "home");
    const project = join(root, "project");
    await mkdir(home);
    await mkdir(project);
    await writeFile(join(home, ".env.local"), "OPENROUTER_API_KEY=machine-key\nJEV_API_KEY=machine-jev\n");
    assert.deepEqual(await loadProviderEnvironment(project, { NOTCHED_HOME: home }), { OPENROUTER_API_KEY: "machine-key", JEV_API_KEY: "machine-jev" });
    await writeFile(join(project, ".env.local"), "OPENROUTER_API_KEY=project-key\n");
    assert.deepEqual(await loadProviderEnvironment(project, { NOTCHED_HOME: home }), { OPENROUTER_API_KEY: "project-key", JEV_API_KEY: "machine-jev" });
  } finally { await rm(root, { recursive: true, force: true }); }
});
