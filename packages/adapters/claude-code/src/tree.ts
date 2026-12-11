import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/**
 * A fingerprint of the project's working tree, as git sees it: tracked and untracked files, with .gitignore
 * respected and Notched's own `.notched/` directory excluded. It is a git tree ID built in a temporary index, so the user's real index is never touched.
 *
 * Comparing the fingerprint at prompt time with the one at stop time shows whether anything changed during the run,
 * including changes made through Bash. In a shared working tree it also counts other agents' changes.
 *
 * Returns undefined when it cannot be computed (not a git repository, git missing, timeout). Callers fall back to
 * other signals and must not treat undefined as "unchanged".
 */
export async function workingTreeFingerprint(projectRoot: string, scratchDir: string, timeoutMs = 20_000): Promise<string | undefined> {
  const indexDir = join(scratchDir, "tmp");
  const indexFile = join(indexDir, `index-${process.pid}-${randomUUID()}`);
  const env = { ...process.env, GIT_INDEX_FILE: indexFile, GIT_OPTIONAL_LOCKS: "0" };
  const git = (args: string[]) => run("git", args, { cwd: projectRoot, env, timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 });
  try {
    await mkdir(indexDir, { recursive: true });
    try {
      await git(["read-tree", "HEAD"]);
    } catch {
      await git(["read-tree", "--empty"]);
    }
    // Notched's own state (run files, event logs, evidence, receipts) changes during every run; exclude it so the
    // fingerprint reflects only project changes, even in projects that do not gitignore .notched/.
    // When .gitignore already covers .notched/, naming it in an exclude pathspec makes `git add` exit 1 ("paths are
    // ignored"), so only add the exclusion when git does not ignore it.
    const ignored = await git(["check-ignore", "-q", ".notched/"]).then(() => true, () => false);
    await git(ignored ? ["add", "-A", "--", "."] : ["add", "-A", "--", ".", ":(exclude).notched"]);
    const { stdout } = await git(["write-tree"]);
    const tree = stdout.trim();
    return /^[0-9a-f]{40,64}$/.test(tree) ? `git-tree:${tree}` : undefined;
  } catch {
    return undefined;
  } finally {
    await rm(indexFile, { force: true }).catch(() => undefined);
    await rm(`${indexFile}.lock`, { force: true }).catch(() => undefined);
  }
}

/**
 * Project-relative paths (forward slashes) that differ between two working-tree fingerprints, or undefined when git
 * cannot compare them. In a shared working tree this includes other agents' changes made during the same period.
 */
export async function changedPathsBetween(projectRoot: string, from: string, to: string, timeoutMs = 20_000): Promise<string[] | undefined> {
  const tree = (value: string) => /^git-tree:([0-9a-f]{40,64})$/.exec(value)?.[1];
  const a = tree(from);
  const b = tree(to);
  if (!a || !b) return undefined;
  if (a === b) return [];
  try {
    const { stdout } = await run("git", ["diff-tree", "-r", "--name-only", "--no-renames", "-z", a, b], { cwd: projectRoot, timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
    return stdout.split("\0").filter(Boolean);
  } catch {
    return undefined;
  }
}

/**
 * The unified diff between two working-tree fingerprints, cut to `maxChars`, or undefined when git cannot compare
 * them. Like changedPathsBetween, in a shared working tree it includes other agents' changes in the same period.
 */
export async function diffBetween(projectRoot: string, from: string, to: string, maxChars: number, timeoutMs = 20_000): Promise<{ diff: string; truncated: boolean } | undefined> {
  const tree = (value: string) => /^git-tree:([0-9a-f]{40,64})$/.exec(value)?.[1];
  const a = tree(from);
  const b = tree(to);
  if (!a || !b) return undefined;
  if (a === b) return { diff: "", truncated: false };
  try {
    const { stdout } = await run("git", ["diff-tree", "-r", "-p", "--no-renames", "--no-color", a, b], { cwd: projectRoot, timeout: timeoutMs, windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
    return stdout.length > maxChars ? { diff: stdout.slice(0, maxChars), truncated: true } : { diff: stdout, truncated: false };
  } catch {
    return undefined;
  }
}
