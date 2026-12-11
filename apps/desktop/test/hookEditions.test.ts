import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { cannotRunLine, forgetHookEditions, hookEditions } from "../src/hookEditions.js";
import { planEditionChange } from "../src/editions.js";
import { libraryInstallRoutes } from "../src/libraryInstall.js";
import { call, makeHelpers, scratchProject, scratchWorld, type Scratch } from "./harness.js";

let world: Scratch;
let project: string;
before(() => {
  world = scratchWorld();
  project = scratchProject(world, "project");
});
after(() => world.restore());

const hookFile = () => join(world.home, "hook", "notched-hook.mjs");

/** A stand-in for the installed hook: prints `answer` for `--check-editions`, as the real one does. */
function fakeHook(answer: unknown): void {
  mkdirSync(join(world.home, "hook"), { recursive: true });
  const text = answer === undefined ? "process.stdin.resume();\n" : `process.stdin.resume(); process.stdin.on("end", () => console.log(${JSON.stringify(JSON.stringify(answer))}));\n`;
  writeFileSync(hookFile(), text);
  forgetHookEditions();
}

test("without an installed hook, Desktop says no edition runs in Claude Code yet", async () => {
  rmSync(join(world.home, "hook"), { recursive: true, force: true });
  forgetHookEditions();
  const view = await hookEditions(project);
  assert.equal(view.state, "not-installed");
  assert.match(cannotRunLine(view, "x", "1.0", "standard")!, /not connected to Claude Code/);
});

test("an older installed hook that cannot answer is reported as needing an update, never as running", async () => {
  fakeHook(undefined);
  const view = await hookEditions(project);
  assert.equal(view.state, "outdated");
  assert.match((view as { message: string }).message, /Update it \(Connections in Desktop/);
});

test("the installed hook's answer decides: an edition it cannot run is refused when chosen, with its reason", async () => {
  fakeHook({
    schema: "notched.hook-edition-check/1",
    projectRoot: project,
    editions: [
      { profileId: "core", version: "1.0", editionId: "standard", runs: true, notes: [] },
      { profileId: "core", version: "1.0", editionId: "strict", runs: false, reason: "Block 'inspect' (supervisor-model) needs a model to watch the work while it happens." },
    ],
  });
  const view = await hookEditions(project);
  assert.equal(view.state, "ok");
  assert.equal(cannotRunLine(view, "core", "1.0", "standard"), undefined);
  assert.match(cannotRunLine(view, "core", "1.0", "strict")!, /^Claude Code can't run this Profile here: Block 'inspect'/);
  assert.match(cannotRunLine(view, "core", "1.0", "light")!, /did not report this Profile/);
  await assert.rejects(planEditionChange({ scope: "project", projectRoot: project, selection: { profileId: "core", version: "1.0", intensityId: "strict" } }), /can't run this Profile here/);
});

test("the install preview lists the editions the installed hook cannot run", async () => {
  const pkg = JSON.parse(readFileSync(resolve("profiles", "stand-ins", "bugfix-reproduce-then-diff-1.0.json"), "utf8")) as { id: string; version: string };
  fakeHook({
    schema: "notched.hook-edition-check/1",
    projectRoot: world.home,
    editions: [
      { profileId: pkg.id, version: pkg.version, editionId: "standard", runs: true, notes: [] },
      { profileId: pkg.id, version: pkg.version, editionId: "verified", runs: false, reason: "Block 'inspect' (supervisor-model) needs a model." },
    ],
  });
  const preview = await call(libraryInstallRoutes, makeHelpers(project, world.repo), "POST", "/api/library/install/preview", { package: pkg });
  assert.equal(preview.status, 200);
  const warnings = (preview.body as { preview: { warnings: string[] } }).preview.warnings;
  assert.ok(warnings.some((line) => /: Claude Code can't run this Profile here: Block 'inspect'/.test(line)), warnings.join("\n"));
  assert.ok(!warnings.some((line) => /Standard: /.test(line)), "an edition that runs gets no warning");
  assert.ok(!warnings.some((line) => /after the hook is updated/.test(line)), "no blanket warning");
});

/** A stand-in hook with exactly this source. */
function rawHook(source: string): void {
  mkdirSync(join(world.home, "hook"), { recursive: true });
  writeFileSync(hookFile(), source);
  forgetHookEditions();
}

test("a hook from before the check (it rejects the flag) is outdated; a crash is a failure with its reason, not 'outdated'", async () => {
  rawHook(`process.stderr.write("Notched hook is misconfigured: Unknown argument '--check-editions'."); process.exit(1);\n`);
  assert.equal((await hookEditions(project)).state, "outdated");
  rawHook(`process.stderr.write("Error: the library folder is unreadable"); process.exit(3);\n`);
  const crashed = await hookEditions(project);
  assert.equal(crashed.state, "failed");
  assert.match((crashed as { message: string }).message, /the library folder is unreadable/);
});

test("the hook is run as plain Node even from inside Desktop's Electron app", async () => {
  rawHook(`process.stdin.resume(); process.stdin.on("end", () => { if (process.env.ELECTRON_RUN_AS_NODE === "1") console.log(JSON.stringify({ schema: "notched.hook-edition-check/1", projectRoot: "", editions: [] })); });\n`);
  assert.equal((await hookEditions(project)).state, "ok");
});
