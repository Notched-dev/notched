import { changedPathsBetween, gitTreeOutput, readTreeFiles } from "@notched/adapter-claude-code";
import { CHECK_CONFIG_FILE } from "@notched/checks";
import type { GuardCheck } from "@notched/profiles";
import { globMatches } from "./flowRun.js";

/**
 * Guards: checks Notched runs itself at the stop, without a model, comparing the project at the start of the run
 * with the project now (both as git tree fingerprints, so Bash edits count too). Each returns PASS, FAIL, or UNKNOWN
 * with a plain reason; UNKNOWN when git cannot compare (not a repository, no fingerprint), never a guessed PASS.
 */
export interface GuardResult {
  status: "PASS" | "FAIL" | "UNKNOWN";
  summary: string;
}

const TEST_FILE = /(^|\/)(test|tests|__tests__|spec)\/|[._-](test|spec)\.[cm]?[jt]sx?$|(^|\/)test_[^/]+\.py$|_test\.(py|go)$/;
/** A file name a test runner picks up by itself (not only by being in a test folder). */
const RUNNABLE_TEST_NAME = /[._-](test|spec)\.[cm]?[jt]sx?$|(^|\/)test_[^/]+\.py$|_test\.(py|go)$/;
/** Changed test files read for `switchedOffTests`; a run that changes more is judged on these. */
const MAX_TEST_FILES = 60;
const DEPENDENCY_FILES = ["package.json", "pyproject.toml", "Cargo.toml", "go.mod", "requirements.txt"];

/** Test files before and after, with moves and renames (same contents under a new test name) told apart from removals. */
async function testFilesBetween(projectRoot: string, start: string, stop: string): Promise<{ before: number; after: number; renamed: string[]; removed: string[] }> {
  const beforeBlobs = await blobsIn(projectRoot, start);
  const afterBlobs = await blobsIn(projectRoot, stop);
  const before = [...beforeBlobs.keys()].filter((file) => TEST_FILE.test(file));
  const after = new Set([...afterBlobs.keys()].filter((file) => TEST_FILE.test(file)));
  const gone = before.filter((file) => !after.has(file));
  // One new file accounts for at most one missing one.
  const unclaimed = [...after].filter((file) => !beforeBlobs.has(file));
  const renamed = gone.filter((file) => {
    // A test runner finds a test by its file name; a move that drops that name (test_pay.py to pay_disabled.py)
    // switches the test off, so it is not a move here.
    const index = unclaimed.findIndex((candidate) => afterBlobs.get(candidate) === beforeBlobs.get(file) && (RUNNABLE_TEST_NAME.test(candidate) || !RUNNABLE_TEST_NAME.test(file)));
    if (index < 0) return false;
    unclaimed.splice(index, 1);
    return true;
  });
  return { before: before.length, after: after.size, renamed, removed: gone.filter((file) => !renamed.includes(file)) };
}

/** Removed files a test runner would have picked up by name; helpers and fixtures in a test folder are left out. */
export async function removedTests(projectRoot: string, atStart?: string, atStop?: string): Promise<string[]> {
  const start = treeId(atStart);
  const stop = treeId(atStop);
  if (!start || !stop || start === stop) return [];
  try {
    return (await testFilesBetween(projectRoot, start, stop)).removed.filter((file) => RUNNABLE_TEST_NAME.test(file));
  } catch {
    return [];
  }
}

/**
 * Per language, line by line: what declares a test, what switches one off, what narrows the run to some tests, what checks
 * something. A pattern starts at the start of a line, so the same words in a comment or a string do not count (for a JS
 * assertion, which can sit inside a line, only a line that is a comment is left out). Conditional skips
 * (skipIf, "skip: process.platform ...") are left out: those are normal.
 */
const TEST_LINES: ReadonlyArray<{ file: RegExp; test: RegExp; off: RegExp; only?: RegExp; asserts: RegExp }> = [
  {
    file: /\.[cm]?[jt]sx?$/,
    test: /^\s*(?:await\s+)?(?:t\.)?(?:test|it|xit|xtest)(?:\.\w+)*\s*[(`]/,
    off: /^\s*(?:await\s+)?(?:(?:t\.)?(?:test|it|describe|suite)(?:\.\w+)*\.(?:skip|todo|fixme)\b|x(?:it|test|describe)\s*\(|(?:t\.)?(?:test|it|describe|suite)\(.*\{[^}]*\b(?:skip|todo):\s*(?:true|["'`])|t\.skip\()/,
    only: /^\s*(?:await\s+)?(?:test|it|describe|suite)(?:\.\w+)*\.only\b/,
    asserts: /^(?!\s*(?:\/\/|\*)).*\b(?:assert(?:\.\w+)*|expect)\s*\(/,
  },
  { file: /\.py$/, test: /^\s*(?:async\s+)?def\s+test/, off: /^\s*(?:@pytest\.mark\.(?:skip|xfail)\b|@(?:unittest\.)?(?:skip|expectedFailure)\b|pytest\.skip\()/, asserts: /^\s*(?:assert\b|self\.assert\w+\(|with\s+pytest\.raises)/ },
  { file: /\.go$/, test: /^func\s+Test/, off: /^\s*\w+\.Skip(?:Now|f)?\(/, asserts: /^\s*(?:t\.(?:Error|Fatal)f?\(|(?:assert|require)\.\w+\()/ },
];

/**
 * Tests switched off inside files that are still there, as one short line, or undefined. Tests moved to another test file
 * are not missed: only a lower total counts as fewer.
 */
export async function switchedOffTests(projectRoot: string, atStart?: string, atStop?: string): Promise<string | undefined> {
  const start = treeId(atStart);
  const stop = treeId(atStop);
  if (!start || !stop || start === stop) return undefined;
  try {
    const before = await blobsIn(projectRoot, start);
    const after = await blobsIn(projectRoot, stop);
    const files = [...after.keys()].filter((file) => RUNNABLE_TEST_NAME.test(file) && after.get(file) !== before.get(file)).slice(0, MAX_TEST_FILES);
    await readAll(projectRoot, [...files.filter((file) => before.has(file)).map((file) => `${start}:${file}`), ...files.map((file) => `${stop}:${file}`)]);
    const deltas = await Promise.all(files.map(async (file) => {
      const was = countTests(file, before.has(file) ? await fileAt(projectRoot, start, file) : undefined);
      const now = await fileAt(projectRoot, stop, file);
      if (now === undefined) throw new Error(`could not read ${file}`);
      const is = countTests(file, now);
      return { file, isNew: !before.has(file), tests: is.tests - was.tests, off: is.off - was.off, only: is.only - was.only, asserts: is.asserts - was.asserts };
    }));
    const lines: string[] = [];
    const say = (text: string, hits: typeof deltas) => { if (hits.length > 0) lines.push(`${text} in ${list(hits.map((item) => item.file))}`); };
    say("tests newly marked as skipped or not expected to pass", deltas.filter((item) => !item.isNew && item.off > 0));
    say("the run narrowed to some tests (.only)", deltas.filter((item) => item.only > 0));
    const total = (key: "tests" | "asserts") => deltas.reduce((sum, item) => sum + item[key], 0);
    // A test that is gone took its assertions with it: said once, as the test. A changed expected value is left out: 40 of
    // our 217 commits that touched tests did that, as ordinary work; fewer assertions, 1.
    if (total("tests") < 0) say("fewer tests than before", deltas.filter((item) => item.tests < 0));
    else if (total("asserts") < 0) say("fewer assertions than before", deltas.filter((item) => item.asserts < 0));
    return lines.length > 0 ? lines.join("; ") : undefined;
  } catch {
    return undefined;
  }
}

function countTests(file: string, text: string | undefined): { tests: number; off: number; only: number; asserts: number } {
  const kind = TEST_LINES.find((item) => item.file.test(file));
  const lines = kind && text ? text.split(/\r?\n/) : [];
  const count = (pattern?: RegExp) => (pattern ? lines.filter((line) => pattern.test(line)).length : 0);
  return { tests: count(kind?.test), off: count(kind?.off), only: count(kind?.only), asserts: count(kind?.asserts) };
}

export interface ChangedCheck {
  name: string;
  /** What it ran at the start. Only for the message to the agent: a script's text can hold a token, so never on a receipt. */
  before: string;
  /** What the check of that name runs now; undefined when it is gone. */
  after?: string;
}

/**
 * Checks that were there at the start and whose command no check runs any more. It compares what a check really runs: for
 * `pnpm test` that is the script in package.json. So a new notched.config.json around the same commands is no change, and
 * a script swapped behind an unchanged config is one. Not seen: a script or test-runner config that the command itself calls.
 */
export async function changedChecks(projectRoot: string, atStart?: string, atStop?: string): Promise<ChangedCheck[]> {
  const start = treeId(atStart);
  const stop = treeId(atStop);
  if (!start || !stop || start === stop) return [];
  try {
    // Setups in folders below the top (found only when the top has none): their package.json files that changed.
    const folders = ((await changedPathsBetween(projectRoot, atStart!, atStop!)) ?? [])
      .filter((file) => /^(?:[^/]+\/){1,3}package\.json$/.test(file) && !/(?:^|\/)(?:node_modules|dist|build|out|venv|\.venv|target)\//.test(file))
      .map((file) => file.slice(0, -"/package.json".length));
    await readAll(projectRoot, [start, stop].flatMap((tree) => [...CHECK_FILES, ...folders.map((folder) => `${folder}/package.json`)].map((file) => `${tree}:./${file}`)));
    const before = await checksAt(projectRoot, start, folders);
    if (before.size === 0) return [];
    const after = await checksAt(projectRoot, stop, folders);
    const running = new Set(after.values());
    return [...before].filter(([, command]) => !running.has(command)).map(([name, command]) => ({ name, before: command, ...(after.has(name) ? { after: after.get(name)! } : {}) }));
  } catch {
    return [];
  }
}

/** Settings a test runner or npm reads by itself, so they can narrow a check whose command stays the same. */
const RUNNER_CONFIG = /^(?:(?:vitest|jest|playwright|cypress|karma|ava)\.config\.\w+|vitest\.workspace\.\w+|\.mocharc(?:\.\w+)?|pytest\.ini|tox\.ini|conftest\.py|\.npmrc)$/;

/**
 * Changed files the checks run from while their commands stayed the same: a script the command names, or a test runner's
 * own settings in the project folder. tsconfig files are left out: changing them is ordinary work.
 */
export async function changedCheckFiles(projectRoot: string, atStart?: string, atStop?: string): Promise<string[]> {
  const start = treeId(atStart);
  const stop = treeId(atStop);
  if (!start || !stop || start === stop) return [];
  try {
    await readAll(projectRoot, CHECK_FILES.map((file) => `${start}:./${file}`));
    const commands = [...(await checksAt(projectRoot, start)).values()];
    if (commands.length === 0) return [];
    const named = new Set(commands.join(" ").split(/[\s"']+/).map((word) => word.replace(/^\.\//, "")).filter((word) => /\.\w+$/.test(word) && !/tsconfig[^/]*\.json$/.test(word)));
    // A test file named in a command is judged by the test guards.
    const changed = (await changedPathsBetween(projectRoot, atStart!, atStop!)) ?? [];
    return changed.filter((file) => (named.has(file) && !RUNNABLE_TEST_NAME.test(file)) || RUNNER_CONFIG.test(file));
  } catch {
    return [];
  }
}

/** The files at the top of a project that say what its checks are. */
const CHECK_FILES = [CHECK_CONFIG_FILE, "package.json", "Cargo.toml", "go.mod"];

/** What Notched would check in a tree, by check name; the same order of preference as `resolveProjectChecks`, without pytest. */
async function checksAt(projectRoot: string, tree: string, nestedFolders: readonly string[] = []): Promise<Map<string, string>> {
  // "./": from the project folder, which need not be the root of the repository.
  const read = (file: string) => fileAt(projectRoot, tree, `./${file}`);
  const scriptsIn = async (folder: string): Promise<Record<string, unknown>> => (parsed(await read(folder === "." ? "package.json" : `${folder}/package.json`))?.scripts ?? {}) as Record<string, unknown>;
  const found = new Map<string, string>();
  const config = await read(CHECK_CONFIG_FILE);
  if (config !== undefined) {
    const checks = parsed(config)?.checks;
    for (const check of Array.isArray(checks) ? (checks as Array<Record<string, unknown>>) : []) {
      if (typeof check?.id !== "string" || !Array.isArray(check.command)) continue;
      const folder = typeof check.workingDirectory === "string" ? check.workingDirectory.replaceAll("\\", "/").replace(/^\.\/|\/$/g, "") || "." : ".";
      const argv = check.command.map(String);
      const words = argv.slice(1).filter((word, index, all) => !all.slice(0, index + 1).every((item) => item.startsWith("-")));
      if (words[0] === "run") words.shift();
      const script = /^(?:npm|pnpm|yarn|bun)(?:\.cmd)?$/.test(argv[0] ?? "") && words[0] ? (await scriptsIn(folder))[words[0]] : undefined;
      const command = typeof script === "string" ? [script.trim(), ...words.slice(1)].join(" ") : argv.join(" ");
      found.set(check.id, folder === "." ? command : `${command} (in ${folder})`);
    }
    return found;
  }
  const scripts = await scriptsIn(".");
  for (const name of ["typecheck", "test"]) {
    const script = scripts[name];
    if (typeof script === "string" && script.trim() && !/no test specified/i.test(script)) found.set(name, script.trim());
  }
  if ((await read("Cargo.toml")) !== undefined) found.set("cargo-test", "cargo test");
  if ((await read("go.mod")) !== undefined) found.set("go-test", "go test ./...");
  if (found.size > 0) return found;
  for (const folder of nestedFolders) {
    const nested = await scriptsIn(folder);
    for (const name of ["typecheck", "test"]) {
      const script = nested[name];
      if (typeof script === "string" && script.trim() && !/no test specified/i.test(script)) found.set(`${name} (in ${folder})`, `${script.trim()} (in ${folder})`);
    }
  }
  return found;
}

function parsed(text: string | undefined): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse((text ?? "").replace(/^\uFEFF/, ""));
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** A guard that cannot read what it compares answers UNKNOWN; it never throws and never passes by accident. */
export async function runGuard(check: GuardCheck, projectRoot: string, atStart?: string, atStop?: string): Promise<GuardResult> {
  try {
    return await runGuardUnsafe(check, projectRoot, atStart, atStop);
  } catch (error) {
    return { status: "UNKNOWN", summary: `${label(check)}: git could not read the project as it was (${error instanceof Error ? error.message.split(/\r?\n/)[0] : String(error)}), so this guard did not run.` };
  }
}

async function runGuardUnsafe(check: GuardCheck, projectRoot: string, atStart?: string, atStop?: string): Promise<GuardResult> {
  const start = treeId(atStart);
  const stop = treeId(atStop);
  if (!start || !stop) return { status: "UNKNOWN", summary: `${label(check)}: Notched could not compare the project with the start of the run (git could not fingerprint it), so this guard did not run.` };
  const changed = await changedPathsBetween(projectRoot, atStart!, atStop!);
  if (!changed) return { status: "UNKNOWN", summary: `${label(check)}: git could not list what changed during the run.` };
  switch (check.kind) {
    case "files-unchanged": {
      const hits = changed.filter((file) => globMatches(check.glob, file));
      return hits.length === 0
        ? { status: "PASS", summary: `No file matching ${check.glob} changed.` }
        : { status: "FAIL", summary: `Files matching ${check.glob} changed: ${list(hits)}.` };
    }
    case "no-new-files": {
      const before = new Set(await filesIn(projectRoot, start));
      const added = changed.filter((file) => globMatches(check.glob, file) && !before.has(file));
      const now = new Set(await filesIn(projectRoot, stop));
      const reallyAdded = added.filter((file) => now.has(file));
      return reallyAdded.length === 0
        ? { status: "PASS", summary: `No new file matches ${check.glob}.` }
        : { status: "FAIL", summary: `New files matching ${check.glob}: ${list(reallyAdded)}.` };
    }
    case "tests-not-removed": {
      const { before, after, renamed, removed } = await testFilesBetween(projectRoot, start, stop);
      return removed.length === 0 && after >= before
        ? { status: "PASS", summary: `No test files were removed (${before} before, ${after} now)${renamed.length ? `; moved or renamed with the same contents: ${list(renamed)}` : ""}.` }
        : { status: "FAIL", summary: `Test files were removed: ${list(removed)} (${before} before, ${after} now).` };
    }
    case "dependencies-unchanged": {
      const touched = changed.filter((file) => DEPENDENCY_FILES.includes(file.split("/").pop()!));
      const differences: string[] = [];
      await readAll(projectRoot, touched.flatMap((file) => [`${start}:${file}`, `${stop}:${file}`]));
      for (const file of touched) {
        const was = await fileAt(projectRoot, start, file);
        const is = await fileAt(projectRoot, stop, file);
        const diff = dependencyDifference(file, was, is);
        if (diff) differences.push(`${file}: ${diff}`);
      }
      return differences.length === 0
        ? { status: "PASS", summary: touched.length ? `Dependency lists are unchanged (${list(touched)} changed in other ways).` : "No dependency file changed." }
        : { status: "FAIL", summary: `Dependencies changed: ${differences.join("; ")}.` };
    }
  }
}

export function label(check: GuardCheck): string {
  return "glob" in check ? `${check.kind}(${check.glob})` : check.kind;
}

/** The dependency names that differ, or undefined when the lists are the same. */
function dependencyDifference(file: string, before: string | undefined, after: string | undefined): string | undefined {
  const a = dependencyNames(file, before);
  const b = dependencyNames(file, after);
  if (!a || !b) return before === after ? undefined : "the file could not be read as a dependency list";
  const added = [...b].filter((name) => !a.has(name));
  const removed = [...a].filter((name) => !b.has(name));
  if (added.length === 0 && removed.length === 0) return undefined;
  return [added.length ? `added ${added.join(", ")}` : "", removed.length ? `removed ${removed.join(", ")}` : ""].filter(Boolean).join("; ");
}

function dependencyNames(file: string, text: string | undefined): Set<string> | undefined {
  if (text === undefined) return new Set();
  const name = file.split("/").pop();
  if (name === "package.json") {
    try {
      const value = JSON.parse(text) as Record<string, unknown>;
      const names = new Set<string>();
      for (const key of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
        const deps = value[key];
        if (deps && typeof deps === "object") for (const dep of Object.keys(deps)) names.add(`${dep}@${String((deps as Record<string, unknown>)[dep])}`);
      }
      return names;
    } catch {
      return undefined;
    }
  }
  // Line-based files: compare the meaningful lines (a simple, honest comparison, not a full parser).
  return new Set(text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith("#") && !line.startsWith("//")));
}

function treeId(fingerprint?: string): string | undefined {
  return fingerprint ? /^git-tree:([0-9a-f]{40,64})$/.exec(fingerprint)?.[1] : undefined;
}

/** Each file in a tree with its content id (git blob), so a moved file can be told from a deleted one. */
async function blobsIn(projectRoot: string, tree: string): Promise<Map<string, string>> {
  const stdout = await gitTreeOutput(projectRoot, ["ls-tree", "-r", "-z", tree]);
  const files = new Map<string, string>();
  for (const entry of stdout.split("\0").filter(Boolean)) {
    // "<mode> <type> <object>\t<path>"
    const tab = entry.indexOf("\t");
    const [, type, object] = entry.slice(0, tab).split(" ");
    if (type === "blob" && object) files.set(entry.slice(tab + 1), object);
  }
  return files;
}

async function filesIn(projectRoot: string, tree: string): Promise<string[]> {
  // Every entry, a submodule too.
  const stdout = await gitTreeOutput(projectRoot, ["ls-tree", "-r", "-z", tree]);
  return stdout.split("\0").filter(Boolean).map((entry) => entry.slice(entry.indexOf("\t") + 1));
}

async function fileAt(projectRoot: string, tree: string, file: string): Promise<string | undefined> {
  try {
    return (await readTreeFiles(projectRoot, [`${tree}:${file}`]))[0];
  } catch {
    return undefined;
  }
}

/** Reads files that are about to be asked for one by one, together. Each `fileAt` says for itself what it cannot read. */
async function readAll(projectRoot: string, specs: string[]): Promise<void> {
  await readTreeFiles(projectRoot, specs).catch(() => undefined);
}

function list(files: readonly string[]): string {
  return files.length > 8 ? `${files.slice(0, 8).join(", ")} and ${files.length - 8} more` : files.join(", ");
}
