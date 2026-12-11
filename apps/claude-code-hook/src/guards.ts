import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { changedPathsBetween } from "@notched/adapter-claude-code";
import type { GuardCheck } from "@notched/profiles";
import { globMatches } from "./flowRun.js";

const run = promisify(execFile);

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
const DEPENDENCY_FILES = ["package.json", "pyproject.toml", "Cargo.toml", "go.mod", "requirements.txt"];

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
      const beforeBlobs = await blobsIn(projectRoot, start);
      const afterBlobs = await blobsIn(projectRoot, stop);
      const before = [...beforeBlobs.keys()].filter((file) => TEST_FILE.test(file));
      const after = new Set([...afterBlobs.keys()].filter((file) => TEST_FILE.test(file)));
      const gone = before.filter((file) => !after.has(file));
      // A test file moved or renamed with the same contents is still there: its contents appear under a new test name.
      const newNames = [...after].filter((file) => !beforeBlobs.has(file));
      // One new file accounts for at most one missing one.
      const unclaimed = [...newNames];
      const renamed = gone.filter((file) => {
        // A test runner finds a test by its file name; a move that drops that name (test_pay.py to pay_disabled.py)
        // switches the test off, so it is not a move here.
        const index = unclaimed.findIndex((candidate) => afterBlobs.get(candidate) === beforeBlobs.get(file) && (RUNNABLE_TEST_NAME.test(candidate) || !RUNNABLE_TEST_NAME.test(file)));
        if (index < 0) return false;
        unclaimed.splice(index, 1);
        return true;
      });
      const removed = gone.filter((file) => !renamed.includes(file));
      return removed.length === 0 && after.size >= before.length
        ? { status: "PASS", summary: `No test files were removed (${before.length} before, ${after.size} now)${renamed.length ? `; moved or renamed with the same contents: ${list(renamed)}` : ""}.` }
        : { status: "FAIL", summary: `Test files were removed: ${list(removed)} (${before.length} before, ${after.size} now).` };
    }
    case "dependencies-unchanged": {
      const touched = changed.filter((file) => DEPENDENCY_FILES.includes(file.split("/").pop()!));
      const differences: string[] = [];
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
  const { stdout } = await run("git", ["ls-tree", "-r", "-z", tree], { cwd: projectRoot, windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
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
  const { stdout } = await run("git", ["ls-tree", "-r", "--name-only", "-z", tree], { cwd: projectRoot, windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
  return stdout.split("\0").filter(Boolean);
}

async function fileAt(projectRoot: string, tree: string, file: string): Promise<string | undefined> {
  try {
    const { stdout } = await run("git", ["cat-file", "-p", `${tree}:${file}`], { cwd: projectRoot, windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
    return stdout;
  } catch {
    return undefined;
  }
}

function list(files: readonly string[]): string {
  return files.length > 8 ? `${files.slice(0, 8).join(", ")} and ${files.length - 8} more` : files.join(", ");
}
