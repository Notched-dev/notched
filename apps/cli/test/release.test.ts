import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, delimiter } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

/**
 * The release is what a user installs: no repository, no node_modules, no TypeScript loader. This builds one (without
 * the Electron app, which needs its own packaging run) and drives it from scratch folders only. The machine's real
 * `~/.claude` and `~/.notched` are never used: CLAUDE_CONFIG_DIR and NOTCHED_HOME point into the scratch folder.
 */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const buildScript = join(repoRoot, "scripts", "release", "build.mjs");
const version = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")).version as string;

interface Scratch {
  root: string;
  project: string;
  home: string;
  claude: string;
  release: string;
  environment: NodeJS.ProcessEnv;
}

function scratch(t: { after: (fn: () => void) => void }): Scratch {
  const root = mkdtempSync(join(tmpdir(), "notched-release-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, "project");
  const home = join(root, "home");
  const claude = join(root, "claude");
  const release = join(root, "release");
  mkdirSync(project);
  mkdirSync(home);
  mkdirSync(claude);
  writeFileSync(join(project, "package.json"), JSON.stringify({ name: "demo", scripts: { test: "node -e \"\"" } }));
  const environment: NodeJS.ProcessEnv = { ...process.env, NOTCHED_HOME: home, CLAUDE_CONFIG_DIR: claude };
  return { root, project, home, claude, release, environment };
}

function buildRelease(release: string, extra: string[] = []) {
  return spawnSync(process.execPath, [buildScript, `--out=${release}`, "--desktop=skip", ...extra], { cwd: repoRoot, encoding: "utf8" });
}

const command = (release: string) => join(release, "apps", "cli", "dist", "notched.mjs");

function run(s: Scratch, args: string[]) {
  return spawnSync(process.execPath, [command(s.release), ...args], { cwd: s.project, env: s.environment, encoding: "utf8" });
}

/**
 * A copy of an environment with the release's launcher folder first on PATH.
 *
 * On Windows the variable is spelled `Path`, and a plain object spread does not keep `process.env`'s
 * case-insensitive lookup, so `environment.PATH` can be undefined while `environment.Path` holds the real value.
 */
function withLauncherOnPath(environment: NodeJS.ProcessEnv, bin: string): NodeJS.ProcessEnv {
  const current = environment.PATH ?? environment.Path ?? "";
  const next: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(environment)) if (key.toLowerCase() !== "path") next[key] = value;
  next.PATH = `${bin}${delimiter}${current}`;
  return next;
}

test("a release builds from the repository and notched works from a scratch folder outside it", { timeout: 240_000 }, (t) => {
  const s = scratch(t);
  const built = buildRelease(s.release);
  assert.equal(built.status, 0, `${built.stdout}\n${built.stderr}`);

  // What the release folder holds, and that it says what it is.
  assert.equal(readFileSync(join(s.release, "VERSION"), "utf8"), `${version}\n`);
  const manifest = JSON.parse(readFileSync(join(s.release, "release.json"), "utf8"));
  assert.equal(manifest.version, version);
  assert.equal(manifest.installRoot, true, "the release folder is the root notched install reads");
  assert.deepEqual(manifest.desktop, { included: false });
  // Where it came from: the commit, and whether uncommitted work went into it (git decides; null when it cannot).
  assert.match(String(manifest.source?.commit), /^[0-9a-f]{40}$/);
  assert.ok([true, false].includes(manifest.source?.uncommittedChanges), JSON.stringify(manifest.source));
  if (manifest.source.uncommittedChanges) assert.match(built.stdout, /plus uncommitted changes/);
  assert.ok(manifest.artifacts.length >= 10, `hashed artifacts: ${manifest.artifacts.length}`);
  for (const artifact of manifest.artifacts) {
    assert.match(artifact.sha256, /^sha256:[0-9a-f]{64}$/);
    assert.ok(existsSync(join(s.release, artifact.path)), `${artifact.path} is in the release`);
  }
  for (const path of ["bin/notched.cmd", "bin/notched", "apps/cli/dist/notched.mjs", "apps/claude-code-hook/dist/hook.mjs", "notched.council.json", "notched.supervisor.json"]) {
    assert.ok(existsSync(join(s.release, path)), `${path} is in the release`);
  }
  assert.ok(readdirSync(join(s.release, "apps", "claude-code-hook", "dist", "library-builtin")).some((name) => name.endsWith(".json")), "the built-in Profiles travel with the hook");
  assert.ok(readdirSync(join(s.release, "apps", "cli", "dist", "library-builtin")).some((name) => name.endsWith(".json")), "and with the command");

  // `notched doctor` with no --project uses the current folder, and says Notched does not run there yet.
  const before = run(s, ["doctor"]);
  assert.equal(before.status, 1, before.stdout + before.stderr);
  assert.ok(before.stdout.startsWith(`Notched in ${s.project}:`), before.stdout);
  assert.match(before.stdout, /Hooks: not installed/);
  // An installed Notched is the `notched` command; `pnpm notched` only works inside the repository.
  assert.match(before.stdout, /Run `notched install` to see the change/);
  assert.doesNotMatch(before.stdout, /pnpm notched/);

  // The install preview writes nothing, and finds the hook inside the release rather than a repository build.
  const preview = run(s, ["install"]);
  assert.equal(preview.status, 0, preview.stdout + preview.stderr);
  assert.match(preview.stdout, /Nothing written\. Run again with --yes to apply\./);
  assert.match(preview.stdout, /copy the built hook from .*apps[\\/]claude-code-hook[\\/]dist/);
  assert.ok(preview.stdout.includes(s.release), "the hook comes from this release");
  assert.doesNotMatch(preview.stdout, /pnpm notched/);
  assert.equal(existsSync(join(s.claude, "settings.json")), false, "a preview writes no settings");
  assert.deepEqual(readdirSync(s.home), [], "a preview writes nothing into Notched's folder");

  // Applying it copies the release's hook and points Claude Code's settings at that copy.
  const applied = run(s, ["install", "--yes"]);
  assert.equal(applied.status, 0, applied.stdout + applied.stderr);
  assert.equal(readFileSync(join(s.home, "hook", "notched-hook.mjs"), "utf8"), readFileSync(join(s.release, "apps", "claude-code-hook", "dist", "hook.mjs"), "utf8"));
  const settings = JSON.parse(readFileSync(join(s.claude, "settings.json"), "utf8"));
  const commands = Object.values(settings.hooks).flatMap((entries: any) => entries.flatMap((entry: any) => entry.hooks.map((hook: any) => hook.command)));
  // One entry per hook event Notched uses, PostToolUseFailure included.
  assert.equal(commands.length, 8);
  for (const command of commands) assert.ok(command.includes(join(s.home, "hook", "notched-hook.mjs").replaceAll("\\", "/")), command);

  const after = run(s, ["doctor"]);
  assert.equal(after.status, 0, after.stdout + after.stderr);
  assert.match(after.stdout, /Hooks: installed for this machine; they run in this project/);

  // The launcher on PATH is the same command, from the same folder.
  const launcherEnvironment = withLauncherOnPath(s.environment, join(s.release, "bin"));
  const launcher = process.platform === "win32"
    ? spawnSync("cmd.exe", ["/d", "/c", "notched doctor"], { cwd: s.project, env: launcherEnvironment, encoding: "utf8" })
    : spawnSync(join(s.release, "bin", "notched"), ["doctor"], { cwd: s.project, env: launcherEnvironment, encoding: "utf8" });
  assert.equal(launcher.status, 0, `${launcher.error?.message ?? ""} ${launcher.signal ?? ""}\n${launcher.stdout}${launcher.stderr}`);
  assert.ok(launcher.stdout.startsWith(`Notched in ${s.project}:`), launcher.stdout);
  assert.match(launcher.stdout, /Hooks: installed for this machine/);

  // Node is not bundled. Without it on PATH, the Windows launcher says what is missing instead of cmd's
  // "'node' is not recognized" (seen on 2026-12-05 when running a release with Node hidden).
  if (process.platform === "win32") {
    const system32 = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
    const noNode = withLauncherOnPath({ ...launcherEnvironment, PATH: system32, Path: system32 }, join(s.release, "bin"));
    const missing = spawnSync(join(system32, "cmd.exe"), ["/d", "/c", "notched doctor"], { cwd: s.project, env: noNode, encoding: "utf8" });
    assert.equal(missing.status, 9009, missing.stdout + missing.stderr);
    assert.match(missing.stderr, /Notched needs Node\.js 22 or newer, and no "node" was found on PATH\./);
    assert.doesNotMatch(missing.stderr, /is not recognized/);
  }

  // Removing takes out only Notched's hooks.
  const removed = run(s, ["install", "--remove", "--yes"]);
  assert.equal(removed.status, 0, removed.stdout + removed.stderr);
  const cleaned = JSON.parse(readFileSync(join(s.claude, "settings.json"), "utf8"));
  assert.equal(cleaned.hooks, undefined);
});

test("the release build refuses to delete a folder it did not make", { timeout: 120_000 }, (t) => {
  const s = scratch(t);
  mkdirSync(s.release);
  writeFileSync(join(s.release, "someones-folder.txt"), "not ours\n");
  const built = buildRelease(s.release);
  assert.equal(built.status, 1);
  assert.match(built.stderr, /refusing to delete a folder this build did not make/);
  assert.ok(existsSync(join(s.release, "someones-folder.txt")));
});

test("an incomplete release cannot be written by accident", { timeout: 60_000 }, () => {
  const built = spawnSync(process.execPath, [buildScript, "--desktop=skip"], { cwd: repoRoot, encoding: "utf8" });
  assert.equal(built.status, 1);
  assert.match(built.stderr, /--desktop=skip writes a release that is not complete/);
});
