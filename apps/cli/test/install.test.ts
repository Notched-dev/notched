import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { applyInstall, planInstall, withoutNotchedHooks } from "@notched/adapter-claude-code";
import { BUILT_IN_LIBRARY_DIR } from "@notched/profiles";

function scratch(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), "notched-install-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const claude = join(root, "claude");
  const home = join(root, "notched-home");
  const repo = join(root, "repo");
  mkdirSync(repo);
  mkdirSync(join(repo, "apps", "claude-code-hook", "dist"), { recursive: true });
  writeFileSync(join(repo, "apps", "claude-code-hook", "dist", "hook.mjs"), "// fixture bundle\n");
  writeFileSync(join(repo, "notched.council.json"), '{"council": true}\n');
  writeFileSync(join(repo, "notched.supervisor.json"), '{"supervisor": true}\n');
  return { root, claude, home, repo, environment: { CLAUDE_CONFIG_DIR: claude, NOTCHED_HOME: home } };
}

test("install previews first, then adds hooks for every project and the machine defaults, keeping other settings", async (t) => {
  const s = scratch(t);
  mkdirSync(s.claude);
  const other = { type: "command", command: "my-formatter" };
  writeFileSync(join(s.claude, "settings.json"), JSON.stringify({ theme: "dark", hooks: { PostToolUse: [{ matcher: "Edit", hooks: [other] }] } }));
  const plan = await planInstall({ environment: s.environment, repoRoot: s.repo });
  assert.equal(JSON.parse(readFileSync(join(s.claude, "settings.json"), "utf8")).hooks.Stop, undefined, "planning writes nothing");
  assert.deepEqual(plan.machineFiles.map((file) => file.action), ["create", "create", "create"]);

  const done = await applyInstall(plan);
  const settings = JSON.parse(readFileSync(join(s.claude, "settings.json"), "utf8"));
  assert.equal(settings.theme, "dark");
  assert.deepEqual(settings.hooks.PostToolUse[0].hooks[0], other, "other tools' hooks stay first and unchanged");
  assert.match(settings.hooks.PostToolUse[1].hooks[0].command, /notched-home\/hook\/notched-hook\.mjs/, "hooks run the installed copy, not the repository build");
  assert.equal(readFileSync(join(s.home, "hook", "notched-hook.mjs"), "utf8"), "// fixture bundle\n");
  assert.doesNotMatch(settings.hooks.PostToolUse[1].hooks[0].command, /tsx/);
  assert.equal(settings.hooks.Stop[0].hooks[0].timeout, 600);
  assert.doesNotMatch(JSON.stringify(settings), /--council|--supervise/, "the edition decides, not per-feature flags");
  assert.ok(done.some((line) => /Saved the previous settings/.test(line)));
  assert.ok(readdirSync(s.claude).some((name) => name.startsWith("settings.json.before-notched-")));
  assert.equal(readFileSync(join(s.home, "notched.council.json"), "utf8"), '{"council": true}\n');
  assert.match(readFileSync(join(s.home, "notched.profile.json"), "utf8"), /"intensityId": "standard"/);
  // A new machine starts on the newest built-in General, not on an older version the Library marks as older.
  const newest = readdirSync(BUILT_IN_LIBRARY_DIR).filter((name) => /^general-\d+\.\d+\.json$/.test(name)).map((name) => name.slice(8, -5)).sort((a, b) => Number(a.split(".")[0]) - Number(b.split(".")[0]) || Number(a.split(".")[1]) - Number(b.split(".")[1])).at(-1);
  assert.equal(JSON.parse(readFileSync(join(s.home, "notched.profile.json"), "utf8")).version, newest);
  assert.equal(readdirSync(s.home).includes(".env.local"), false, "keys are never written");
});

test("installing twice replaces Notched's hooks instead of duplicating them, and keeps existing machine files", async (t) => {
  const s = scratch(t);
  await applyInstall(await planInstall({ environment: s.environment, repoRoot: s.repo }));
  writeFileSync(join(s.home, "notched.council.json"), '{"mine": true}\n');
  const again = await planInstall({ environment: s.environment, repoRoot: s.repo });
  assert.equal(again.replacedEntries, 8);
  assert.deepEqual(again.machineFiles.map((file) => file.action), ["keep", "keep", "keep"]);
  await applyInstall(again);
  const settings = JSON.parse(readFileSync(join(s.claude, "settings.json"), "utf8"));
  assert.equal(settings.hooks.Stop.length, 1);
  assert.equal(readFileSync(join(s.home, "notched.council.json"), "utf8"), '{"mine": true}\n');
});

test("remove takes out only Notched's hooks", async (t) => {
  const s = scratch(t);
  await applyInstall(await planInstall({ environment: s.environment, repoRoot: s.repo }));
  await applyInstall(await planInstall({ environment: s.environment, repoRoot: s.repo, remove: true }));
  const settings = JSON.parse(readFileSync(join(s.claude, "settings.json"), "utf8"));
  assert.equal(settings.hooks, undefined);
});

test("a settings file that changed after the preview is not overwritten", async (t) => {
  const s = scratch(t);
  mkdirSync(s.claude);
  writeFileSync(join(s.claude, "settings.json"), "{}");
  const plan = await planInstall({ environment: s.environment, repoRoot: s.repo });
  writeFileSync(join(s.claude, "settings.json"), '{"changed": true}');
  await assert.rejects(applyInstall(plan), /changed since it was read/);
  assert.equal(readFileSync(join(s.claude, "settings.json"), "utf8"), '{"changed": true}');
});

test("project-level Notched hooks are flagged: they keep deciding there", async (t) => {
  const s = scratch(t);
  const project = join(s.root, "project");
  mkdirSync(join(project, ".claude"), { recursive: true });
  writeFileSync(join(project, ".claude", "settings.local.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "node x/apps/claude-code-hook/src/main.ts" }] }] } }));
  const plan = await planInstall({ environment: s.environment, repoRoot: s.repo, projectRoot: project });
  assert.equal(plan.duplicateWarnings.length, 1);
  assert.match(plan.duplicateWarnings[0]!, /machine hooks step aside/);
});

test("install refuses to plan hooks when the built hook bundle is missing", async (t) => {
  const s = scratch(t);
  rmSync(join(s.repo, "apps", "claude-code-hook", "dist", "hook.mjs"));
  await assert.rejects(planInstall({ environment: s.environment, repoRoot: s.repo }), /Built Notched Claude Code hook is missing.*pnpm build:hook/);
});

test("re-install replaces an older tsx machine command with the built hook", async (t) => {
  const s = scratch(t);
  mkdirSync(s.claude, { recursive: true });
  writeFileSync(join(s.claude, "settings.json"), JSON.stringify({ hooks: {
    PostToolUse: [{ hooks: [{ type: "command", command: 'node "x/node_modules/tsx/dist/cli.mjs" "x/apps/claude-code-hook/src/main.ts" --machine' }] }],
  } }));
  const plan = await planInstall({ environment: s.environment, repoRoot: s.repo });
  const commands = Object.values(JSON.parse(plan.settingsAfter).hooks).flatMap((entries: any) => entries.flatMap((entry: any) => entry.hooks.map((hook: any) => hook.command)));
  assert.equal(commands.some((command: string) => command.includes("tsx")), false);
  assert.ok(commands.some((command: string) => command.includes("hook/notched-hook.mjs")));
});

test("withoutNotchedHooks leaves a settings object without hooks alone", () => {
  assert.deepEqual(withoutNotchedHooks({ a: 1 }), { settings: { a: 1 }, removed: 0 });
});

test("rebuilding the repository does not change the installed hook until the next install, which replaces it whole", async (t) => {
  const s = scratch(t);
  mkdirSync(join(s.repo, "apps", "claude-code-hook", "dist", "library-builtin"), { recursive: true });
  writeFileSync(join(s.repo, "apps", "claude-code-hook", "dist", "library-builtin", "core-1.0.json"), "{}\n");
  await applyInstall(await planInstall({ environment: s.environment, repoRoot: s.repo }));
  writeFileSync(join(s.repo, "apps", "claude-code-hook", "dist", "hook.mjs"), "// rebuilt with unfinished work\n");
  assert.equal(readFileSync(join(s.home, "hook", "notched-hook.mjs"), "utf8"), "// fixture bundle\n", "a rebuild alone changes nothing that runs");
  assert.equal(readFileSync(join(s.home, "hook", "library-builtin", "core-1.0.json"), "utf8"), "{}\n", "built-in Profiles travel with the hook");
  await applyInstall(await planInstall({ environment: s.environment, repoRoot: s.repo }));
  assert.equal(readFileSync(join(s.home, "hook", "notched-hook.mjs"), "utf8"), "// rebuilt with unfinished work\n");
  assert.deepEqual(readdirSync(s.home).filter((name) => name.startsWith("hook.")), [], "no staged or old copies left behind");
});
