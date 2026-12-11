import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, cp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildCliBundle, checkCliBundle } from "./cli-bundle.mjs";

/**
 * Builds the release folder: everything a user's machine needs, and nothing from this repository.
 *
 * The folder is also the install root `notched install` uses, because that is where the built hook bundle and the two
 * default settings files are. Change those paths and `notched install` from a release stops finding the hook.
 *
 *   node scripts/release/build.mjs [--out <folder>] [--desktop build|copy|skip] [--launchers include|skip] [--version <x>] [--rebuild-hook]
 *
 * `--desktop=skip` is for tests and machines without the Electron packaging output; a release built that way is not
 * something to hand to a user. `--launchers=skip` leaves out bin/ (the plugin build runs everything by path, and a
 * plugin with files in bin/ is refused by claude.ai's plugin directory). Nothing here writes to a user's Notched folder or to Claude Code's settings.
 */
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const options = parseArguments(process.argv.slice(2));
const version = options.version ?? JSON.parse(await readFile(join(root, "package.json"), "utf8")).version;
const out = resolve(options.out ?? join(root, "release"));
const RELEASE_MARKER = "release.json";
const DESKTOP_FOLDER = "Notched Desktop-win32-x64";

await refuseUnsafeOutput();
// Where the release comes from, read before anything is built and compared after: a commit made in a shared tree
// during the build would otherwise be recorded as the source of files built before it.
const sourceAtStart = sourceState();
const hookGuard = join(root, "scripts", "check-hook-build.mjs");
if (options.rebuildHook || !fresh(hookGuard)) step("building the hook bundle", [join(root, "scripts", "build-hook.mjs")]);
check("the hook bundle is fresh", [hookGuard]);
// Only the label: step() with no script would start an interactive node that waits on stdin.
process.stdout.write("[release] building the notched command\n");
await buildCliBundle(root);
const cli = await checkCliBundle(root);
if (!cli.ok) throw new Error(`the notched command is stale after building (${cli.detail}); run pnpm build:cli.`);
process.stdout.write("[release] the notched command is fresh\n");

const desktop = await prepareDesktop();
await removePreviousOutput();
const artifacts = [];

await writeTracked(join(out, "VERSION"), `${version}\n`);
for (const [name, mode] of options.launchers === "skip" ? [] : [["notched.cmd", undefined], ["notched", 0o755]]) {
  const target = join(out, "bin", name);
  await copyTracked(join(root, "scripts", "release", "launchers", name), target);
  if (mode !== undefined && process.platform !== "win32") await chmod(target, mode);
}
for (const name of ["notched.council.json", "notched.supervisor.json"]) await copyTracked(join(root, name), join(out, name));
await copyTreeTracked(join(root, "apps", "cli", "dist"), join(out, "apps", "cli", "dist"));
await copyTreeTracked(join(root, "apps", "claude-code-hook", "dist"), join(out, "apps", "claude-code-hook", "dist"));

let desktopManifest;
if (desktop) {
  const target = join(out, "apps", "desktop", DESKTOP_FOLDER);
  await mkdir(dirname(target), { recursive: true });
  await cp(desktop, target, { recursive: true });
  // `copy` takes an app packaged earlier (apps/desktop/release is not tracked by git), so nothing says what it was
  // built from; the installer build refuses it unless told otherwise.
  desktopManifest = { included: true, path: posix(relative(out, join(target, "Notched Desktop.exe"))), files: await countFiles(target), packaged: options.desktop === "build" ? "by this build" : "copied, source unknown" };
} else {
  desktopManifest = { included: false };
}

const manifest = {
  schemaVersion: 1,
  name: "notched",
  version,
  builtAt: new Date().toISOString(),
  builtWith: { node: process.version, platform: process.platform, arch: process.arch },
  source: sameSource(sourceAtStart, sourceState()),
  installRoot: true,
  layout: {
    cli: "apps/cli/dist/notched.mjs",
    hook: "apps/claude-code-hook/dist/hook.mjs",
    launchers: options.launchers === "skip" ? [] : ["bin/notched.cmd", "bin/notched"],
  },
  desktop: desktopManifest,
  artifacts,
};
await writeFile(join(out, RELEASE_MARKER), `${JSON.stringify(manifest, null, 2)}\n`);

process.stdout.write(`\n[release] ${out}\n`);
process.stdout.write(`[release] version ${version}; ${artifacts.length} files hashed; desktop ${desktop ? "included" : "not included"}\n`);
if (options.launchers !== "skip") process.stdout.write(`[release] check: notched doctor --project <a project folder>   (bin/ is the launcher folder)\n`);
if (manifest.source.uncommittedChanges !== false) {
  process.stdout.write(`[release] NOTE: built from ${manifest.source.commit ? `commit ${manifest.source.commit.slice(0, 12)} plus uncommitted changes` : "a folder git could not describe"}. Fine for local testing; build a release to hand out from a clean checkout of a tagged commit.\n`);
}

// ------------------------------------------------------------------ steps

/**
 * Where this release came from: the commit, and whether the working tree had changes git would show. The release is
 * built from the working tree, so uncommitted work ends up in it; this says so instead of passing it off as the commit.
 * `uncommittedChanges` is null when git could not tell.
 */
/** The source at the start, unless it changed during the build: then git cannot say which state the files came from. */
function sameSource(start, end) {
  return start.commit === end.commit && start.uncommittedChanges === end.uncommittedChanges ? start : { commit: end.commit, uncommittedChanges: null, changedDuringBuild: true };
}

function sourceState() {
  const git = (args) => spawnSync("git", args, { cwd: root, encoding: "utf8" });
  const head = git(["rev-parse", "HEAD"]);
  const status = git(["status", "--porcelain", "--untracked-files=normal"]);
  const commit = head.status === 0 ? head.stdout.trim() : null;
  const uncommittedChanges = status.status === 0 ? status.stdout.trim().length > 0 : null;
  return { commit, uncommittedChanges };
}

function parseArguments(args) {
  const parsed = { desktop: "build", launchers: "include" };
  const known = new Set(["--out", "--version", "--desktop", "--launchers"]);
  for (let index = 0; index < args.length; index += 1) {
    let argument = args[index];
    let value;
    const equals = argument.indexOf("=");
    if (argument.startsWith("--") && equals > 0) {
      value = argument.slice(equals + 1);
      argument = argument.slice(0, equals);
    }
    if (known.has(argument)) {
      const final = value ?? args[++index];
      if (final === undefined) throw new Error(`${argument} needs a value.`);
      if (argument === "--out") parsed.out = final;
      else if (argument === "--version") parsed.version = final;
      else if (argument === "--launchers") parsed.launchers = final;
      else parsed.desktop = final;
    } else if (argument === "--rebuild-hook") parsed.rebuildHook = true;
    else if (argument === "--help" || argument === "-h") {
      process.stdout.write("Usage: node scripts/release/build.mjs [--out <folder>] [--desktop build|copy|skip] [--launchers include|skip] [--version <x>] [--rebuild-hook]\n");
      process.exit(0);
    } else throw new Error(`Unknown option '${argument}'. Try --help.`);
  }
  if (!["build", "copy", "skip"].includes(parsed.desktop)) throw new Error("--desktop must be build, copy, or skip.");
  if (!["include", "skip"].includes(parsed.launchers)) throw new Error("--launchers must be include or skip.");
  if (!parsed.out && parsed.desktop === "skip") throw new Error("--desktop=skip writes a release that is not complete; pass --out so it is not mistaken for one.");
  return parsed;
}

async function refuseUnsafeOutput() {
  if (out === root) throw new Error("Refusing to build the release over the repository itself; pass --out.");
  if (!existsSync(out)) return;
  const entries = await readdir(out);
  if (entries.length > 0 && !entries.includes(RELEASE_MARKER)) {
    throw new Error(`${out} already has files but no ${RELEASE_MARKER}; refusing to delete a folder this build did not make. Pass a new --out.`);
  }
}

async function removePreviousOutput() {
  await rm(out, { recursive: true, force: true });
  await mkdir(out, { recursive: true });
}

/** The Desktop app as today's packaging produces it, or nothing when the build is asked to leave it out. */
async function prepareDesktop() {
  if (options.desktop === "skip") {
    process.stdout.write("[release] desktop: skipped (this release is incomplete)\n");
    return undefined;
  }
  if (options.desktop === "build") {
    step("building the Desktop server bundle", [join(root, "apps", "desktop", "scripts", "build-server.mjs")]);
    step("packaging the Desktop app", [join(root, "apps", "desktop", "scripts", "package-app.mjs")], join(root, "apps", "desktop"));
  }
  const packaged = join(root, "apps", "desktop", "release", DESKTOP_FOLDER);
  if (!existsSync(packaged)) throw new Error(`The packaged Desktop app is missing at ${packaged}. Run apps/desktop/scripts/package-app.mjs, or build with --desktop build.`);
  return packaged;
}

async function writeTracked(path, text) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
  const bytes = Buffer.from(text);
  artifacts.push({ path: posix(relative(out, path)), bytes: bytes.length, sha256: hash(bytes) });
}

async function copyTracked(from, to) {
  const bytes = await readFile(from);
  await mkdir(dirname(to), { recursive: true });
  await writeFile(to, bytes);
  artifacts.push({ path: posix(relative(out, to)), bytes: bytes.length, sha256: hash(bytes) });
}

async function copyTreeTracked(from, to) {
  const entries = await readdir(from, { withFileTypes: true });
  for (const entry of entries) {
    const source = join(from, entry.name);
    const target = join(to, entry.name);
    if (entry.isDirectory()) await copyTreeTracked(source, target);
    else await copyTracked(source, target);
  }
}

async function countFiles(folder) {
  let total = 0;
  for (const entry of await readdir(folder, { withFileTypes: true })) total += entry.isDirectory() ? await countFiles(join(folder, entry.name)) : 1;
  return total;
}

function hash(bytes) {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function posix(path) {
  return path.replaceAll("\\", "/");
}

function step(label, script, cwd = root) {
  process.stdout.write(`[release] ${label}\n`);
  const result = spawnSync(process.execPath, script, { cwd, stdio: "inherit" });
  if (result.status !== 0) throw new Error(`${label} failed with exit code ${result.status}.`);
}

function check(label, script) {
  const result = spawnSync(process.execPath, script, { cwd: root, stdio: "inherit" });
  if (result.status !== 0) throw new Error(`${label} check failed (exit ${result.status}); run pnpm build:hook and pnpm build:cli.`);
}

/** Whether a build manifest still matches its sources, without printing the guard's complaint while we decide. */
function fresh(script) {
  return spawnSync(process.execPath, [script], { cwd: root, stdio: "ignore" }).status === 0;
}
