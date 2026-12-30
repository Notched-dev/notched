import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);

/**
 * "Undo the fix: does the new test fail?" Takes a commit, puts its code back as it was in a private copy of the
 * repository, keeps its tests, and runs them. A new test that still passes did not need the change. That is a question
 * to ask about the test, not proof that it is worthless: a test may be there to pin what must stay the same.
 *
 * Reads tests run by Node's own test runner only.
 */
export type NewTestVerdict = "needs-the-change" | "passes-without-it" | "file-did-not-load" | "cannot-tell";

export interface NewTest {
  file: string;
  name: string;
  verdict: NewTestVerdict;
}

export type TestResults = Map<string, "pass" | "fail">;

const TEST_FILE = /(^|\/)(test|tests|__tests__|spec)\/|[._-](test|spec)\.[cm]?[jt]sx?$/;
const RUNNABLE = /\.test\.[cm]?[jt]s$/;
/** Never put back: without its dependencies and settings the old code would fail for a reason of its own. */
const KEPT = /(^|\/)(package\.json|pnpm-lock\.yaml|package-lock\.json|yarn\.lock|tsconfig[^/]*\.json|pnpm-workspace\.yaml)$|\.md$/;

const key = (file: string, name: string): string => `${file}\n${name}`;

/** Compares three runs of the same test files: before the commit, with it, and with its code put back. */
export function judgeNewTests(before: TestResults, withChange: TestResults, without: TestResults, loadedWithout: ReadonlySet<string>): NewTest[] {
  const tests: NewTest[] = [];
  for (const [id, result] of withChange) {
    if (before.has(id)) continue;
    const [file, name] = id.split("\n") as [string, string];
    const verdict: NewTestVerdict = result !== "pass" ? "cannot-tell"
      : !loadedWithout.has(file) ? "file-did-not-load"
      : without.get(id) === "pass" ? "passes-without-it"
      // Only a test that ran and failed needs the change; one with no result says nothing.
      : without.get(id) === "fail" ? "needs-the-change"
      : "cannot-tell";
    tests.push({ file, name, verdict });
  }
  return tests;
}

const REPORTER = `import { relative } from "node:path";
export default async function* (events) {
  for await (const { type, data } of events) {
    if ((type !== "test:pass" && type !== "test:fail") || data.details?.type === "suite" || data.skip !== undefined || data.todo !== undefined) continue;
    yield JSON.stringify({ file: data.file ? relative(process.cwd(), data.file).replaceAll("\\\\", "/") : "", name: data.name, ok: type === "test:pass" }) + "\\n";
  }
}`;

export interface UndoFixOptions {
  /** A private copy of the repository (a clone), never the user's folder: files in it are replaced. */
  copy: string;
  commit: string;
  /** Called after each checkout, to install dependencies in the copy. */
  prepare?: (copy: string) => Promise<void>;
  /** Extra arguments for node, such as a TypeScript loader. */
  nodeArgs?: readonly string[];
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

export async function undoFix(options: UndoFixOptions): Promise<NewTest[]> {
  const { copy, commit } = options;
  const git = async (...args: string[]) => (await run("git", args, { cwd: copy, windowsHide: true, maxBuffer: 32 * 1024 * 1024 })).stdout;
  const changed = (await git("diff-tree", "-r", "--no-renames", "--name-status", "-z", `${commit}^`, commit)).split("\0").filter(Boolean);
  const files: Array<{ status: string; path: string }> = [];
  for (let index = 0; index + 1 < changed.length; index += 2) files.push({ status: changed[index]!, path: changed[index + 1]! });
  const testFiles = files.filter((file) => RUNNABLE.test(file.path) && file.status !== "D");
  const code = files.filter((file) => !TEST_FILE.test(file.path) && !KEPT.test(file.path));
  if (testFiles.length === 0 || code.length === 0) return [];
  const scratch = await mkdtemp(join(tmpdir(), "undo-fix-"));
  try {
    const reporter = join(scratch, "reporter.mjs");
    await writeFile(reporter, REPORTER);
    const test = async (paths: string[]): Promise<{ results: TestResults; loaded: Set<string> }> => {
      const results: TestResults = new Map();
      const loaded = new Set<string>();
      if (paths.length === 0) return { results, loaded };
      const out = join(scratch, "out.jsonl");
      await rm(out, { force: true });
      await run(process.execPath, [...(options.nodeArgs ?? []), "--test", `--test-reporter=${pathToFileURL(reporter).href}`, `--test-reporter-destination=${out}`, ...paths], {
        cwd: copy, env: options.env ?? process.env, timeout: options.timeoutMs ?? 300_000, windowsHide: true, maxBuffer: 32 * 1024 * 1024,
      }).catch((error: { killed?: boolean }) => {
        // Failing tests exit 1, and what ran is in the report. A run cut off by the time limit is not a result.
        if (error.killed) throw new Error("the tests did not finish within the time limit");
      });
      for (const line of (await readFile(out, "utf8").catch(() => "")).split("\n").filter(Boolean)) {
        const item = JSON.parse(line) as { file: string; name: string; ok: boolean };
        // A file that crashes while loading is reported as one test named after the file.
        if (item.name.replaceAll("\\", "/").endsWith(item.file)) continue;
        loaded.add(item.file);
        const id = key(item.file, item.name);
        results.set(id, item.ok && results.get(id) !== "fail" ? "pass" : "fail");
      }
      return { results, loaded };
    };
    const at = async (ref: string) => { await git("checkout", "-q", "-f", "--detach", ref); await options.prepare?.(copy); };
    await at(`${commit}^`);
    const before = await test(testFiles.filter((file) => file.status !== "A").map((file) => file.path));
    await at(commit);
    const withChange = await test(testFiles.map((file) => file.path));
    const added = code.filter((file) => file.status === "A").map((file) => file.path);
    const existed = code.filter((file) => file.status !== "A").map((file) => file.path);
    if (existed.length) await git("checkout", "-q", `${commit}^`, "--", ...existed);
    for (const path of added) await rm(join(copy, path), { force: true });
    const without = await test(testFiles.map((file) => file.path));
    return judgeNewTests(before.results, withChange.results, without.results, without.loaded);
  } finally {
    await git("checkout", "-q", "-f", "--detach", commit).catch(() => undefined);
    await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
  }
}
