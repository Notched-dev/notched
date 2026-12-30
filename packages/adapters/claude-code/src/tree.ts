import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, type Dirent } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { redactSecrets } from "./crashLog.js";
import { gitTreeOutput } from "./gitObjects.js";

const run = promisify(execFile);

/**
 * A fingerprint of the project's working tree, as git sees it: tracked and untracked files, with .gitignore
 * respected and Notched's own `.notched/` directory excluded. It is a git tree ID built in a temporary index, so the user's real index is never touched.
 *
 * Comparing the fingerprint at prompt time with the one at stop time shows whether anything changed during the run,
 * including changes made through Bash. In a shared working tree it also counts other agents' changes.
 *
 * A project folder that git does not cover gets a weaker fingerprint instead:
 * - `git-sub:<folder>:<tree>` when exactly one folder up to two below is a repository: only that folder is seen.
 * - `files:<hash>` otherwise: the paths, sizes and modified times of the files. It says whether something changed,
 *   never what.
 *
 * Returns undefined when none can be computed (git failing in a repository, too many files, timeout). Callers fall back
 * to other signals and must not treat undefined as "unchanged".
 */
export async function workingTreeFingerprint(projectRoot: string, scratchDir: string, timeoutMs = 20_000): Promise<string | undefined> {
  const inRepository = await run("git", ["rev-parse", "--is-inside-work-tree"], { cwd: projectRoot, timeout: timeoutMs, windowsHide: true }).then(({ stdout }) => stdout.trim() === "true", () => false);
  if (inRepository) {
    const tree = await gitTree(projectRoot, scratchDir, timeoutMs);
    return tree === undefined ? undefined : `git-tree:${tree}`;
  }
  const [only, ...others] = await repositoriesBelow(projectRoot);
  if (only !== undefined && others.length === 0) {
    const tree = await gitTree(join(projectRoot, only), scratchDir, timeoutMs);
    if (tree !== undefined) return `git-sub:${encodeURIComponent(only)}:${tree}`;
  }
  return filesFingerprint(projectRoot, scratchDir);
}

/**
 * Whether Notched can see changes in this folder at all: git covers it or exactly one folder below it, or it is small
 * enough to watch by files' sizes and times. Writes nothing in the project.
 */
export async function canSeeChanges(projectRoot: string): Promise<boolean> {
  const inRepository = await run("git", ["rev-parse", "--is-inside-work-tree"], { cwd: projectRoot, timeout: 20_000, windowsHide: true }).then(({ stdout }) => stdout.trim() === "true", () => false);
  if (inRepository || (await repositoriesBelow(projectRoot)).length === 1) return true;
  const scratch = await mkdtemp(join(tmpdir(), "notched-see-"));
  try {
    return (await filesFingerprint(projectRoot, scratch)) !== undefined;
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Folders that hold what tools make, not the project's own files. */
const UNWATCHED = new Set([".git", ".notched", "node_modules", "dist", "build", "out", ".next", "coverage", ".venv", "venv", "target", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache"]);
/**
 * A local Postgres database's own files: tens of thousands, changing by themselves, and never project work. All of these
 * names must be there, so a folder is not skipped for looking a little like one.
 */
const POSTGRES_DATA = ["PG_VERSION", "base", "global", "pg_wal"];
/** Past this many files, or this long, there is no fingerprint: a partial one would call a changed folder unchanged. */
const MAX_WATCHED_FILES = 10_000;
const FILES_TIMEOUT_MS = 2_000;
const STATS_AT_ONCE = 64;

/** Folders up to two below the root that are git repositories of their own. */
async function repositoriesBelow(root: string, limit = 2_000): Promise<string[]> {
  const found: string[] = [];
  let seen = 0;
  const walk = async (folder: string, depth: number): Promise<void> => {
    const entries: Dirent[] = await readdir(join(root, folder), { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory() || UNWATCHED.has(entry.name.toLowerCase()) || ++seen > limit) continue;
      const child = folder ? `${folder}/${entry.name}` : entry.name;
      if (existsSync(join(root, child, ".git"))) found.push(child);
      else if (depth < 2) await walk(child, depth + 1);
    }
  };
  await walk("", 1);
  return found;
}

/** The file lists behind `files:` fingerprints, so two of them can say which files changed. The newest are kept. */
const FILE_LISTS = "files";
const FILE_LISTS_KEPT = 40;

async function keepFileList(scratchDir: string, hash: string, lines: readonly string[]): Promise<void> {
  try {
    const dir = join(scratchDir, FILE_LISTS);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, `${hash}.txt`), lines.join("\n"), { flag: "wx" });
    const all = await Promise.all((await readdir(dir)).map(async (name) => ({ name, at: (await stat(join(dir, name))).mtimeMs })));
    for (const old of all.sort((a, b) => b.at - a.at).slice(FILE_LISTS_KEPT)) await rm(join(dir, old.name), { force: true });
  } catch {
    // Without the list only "which files" is unknown; the fingerprint still says whether something changed.
  }
}

async function fileList(projectRoot: string, fingerprint: string): Promise<Map<string, string> | undefined> {
  const hash = /^files:([0-9a-f]{64})$/.exec(fingerprint)?.[1];
  if (!hash) return undefined;
  try {
    const body = await readFile(join(projectRoot, ".notched", "claude-code", FILE_LISTS, `${hash}.txt`), "utf8");
    return new Map(body.split("\n").filter(Boolean).map((line) => [line.slice(0, line.indexOf("\0")), line]));
  } catch {
    return undefined;
  }
}

/** Never sent to a reviewing model: without git there is no .gitignore keeping these out. */
const SECRET_FILE = /(?:^|\/)(?:\.env[^/]*|\.npmrc|\.netrc|id_[a-z0-9]+|[^/]*(?:secret|credential|passw|token|apikey|api_key)[^/]*|[^/]*\.(?:pem|key|pfx|p12|keystore|jks|ppk|kdbx|sqlite3?|db))$/i;
const MAX_FILE_BYTES = 200_000;

/**
 * What a reviewer can be shown of a run: the diff where git has one. In a folder without git, the files that changed
 * with their current contents (what they held before is not known), leaving out files that look like secrets.
 */
export async function reviewDiff(projectRoot: string, from: string, to: string, maxChars: number): Promise<{ diff: string; truncated: boolean } | undefined> {
  const diff = await diffBetween(projectRoot, from, to, maxChars);
  if (diff || !from.startsWith("files:")) return diff;
  const changed = await changedPathsBetween(projectRoot, from, to);
  if (!changed?.length) return undefined;
  let out = "There is no git here, so this is not a diff: each file that changed during the run, as it is now. What it held before is not known, so not every line below is new.\n";
  let truncated = false;
  for (const file of changed) {
    if (out.length >= maxChars) { truncated = true; break; }
    let body: string;
    if (SECRET_FILE.test(file)) body = "(not shown: it looks like it may hold secrets)";
    else {
      try {
        const info = await stat(join(projectRoot, file));
        if (info.size > MAX_FILE_BYTES) body = `(not shown: ${info.size} bytes)`;
        else {
          const text = await readFile(join(projectRoot, file), "utf8");
          body = text.includes("\0") ? "(not shown: not a text file)" : redactSecrets(text);
        }
      } catch {
        body = "(removed during the run)";
      }
    }
    out += `\n=== ${file} ===\n${body}\n`;
  }
  return out.length > maxChars ? { diff: out.slice(0, maxChars), truncated: true } : { diff: out, truncated };
}

async function filesFingerprint(root: string, scratchDir: string): Promise<string | undefined> {
  const deadline = Date.now() + FILES_TIMEOUT_MS;
  const files: string[] = [];
  const folders = [""];
  while (folders.length > 0) {
    const folder = folders.pop()!;
    let entries: Dirent[];
    try {
      entries = await readdir(join(root, folder), { withFileTypes: true });
    } catch {
      if (folder === "") return undefined;
      continue;
    }
    if (folder !== "" && POSTGRES_DATA.every((name) => entries.some((entry) => entry.name === name))) continue;
    for (const entry of entries) {
      const path = folder ? `${folder}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!UNWATCHED.has(entry.name.toLowerCase())) folders.push(path);
      } else if (entry.isFile()) files.push(path);
    }
    if (files.length > MAX_WATCHED_FILES || Date.now() > deadline) return undefined;
  }
  files.sort();
  const lines = new Array<string>(files.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < files.length && Date.now() <= deadline) {
      const index = next++;
      const info = await stat(join(root, files[index]!)).catch(() => undefined);
      lines[index] = `${files[index]}\0${info ? `${info.size}\0${info.mtimeMs}` : "gone"}`;
    }
  };
  await Promise.all(Array.from({ length: STATS_AT_ONCE }, worker));
  if (Date.now() > deadline) return undefined;
  const hash = createHash("sha256").update(lines.join("\n")).digest("hex");
  await keepFileList(scratchDir, hash, lines);
  return `files:${hash}`;
}

/** For the receipt of a run whose changes could not be seen: a reviewer without them has little to go on. */
export const CHANGES_NOT_SEEN = "Notched could not see which files changed in this run: git could not be used here, and the folder could not be watched instead (it may hold too many files). A reviewer saw no changes.";

/** What a fingerprint does not see, for the receipt; undefined when git covers the whole project. */
export function fingerprintLimit(fingerprint: string | undefined): string | undefined {
  const sub = /^git-sub:([^:]+):/.exec(fingerprint ?? "")?.[1];
  if (sub) return `Git is only in ${decodeURIComponent(sub)}/, so only changes there were compared; a change made through a command elsewhere in this folder is not seen, and guards that compare with git could not run.`;
  if (fingerprint?.startsWith("files:")) return "Notched could not use git here, so changes were seen from files' sizes and times. A reviewer saw the changed files as they are now, not a diff, and guards that compare with git could not run.";
  return undefined;
}

async function gitTree(projectRoot: string, scratchDir: string, timeoutMs: number): Promise<string | undefined> {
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
    return /^[0-9a-f]{40,64}$/.test(tree) ? tree : undefined;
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
  // Two equal weak fingerprints do not show that no file changed, so there is no list: callers use what else they saw.
  if (from === to) return from.startsWith("git-tree:") ? [] : undefined;
  if (from.startsWith("files:")) {
    const [before, after] = [await fileList(projectRoot, from), await fileList(projectRoot, to)];
    if (!before || !after) return undefined;
    return [...new Set([...before.keys(), ...after.keys()])].filter((file) => before.get(file) !== after.get(file)).sort();
  }
  const pair = treePair(projectRoot, from, to);
  if (!pair) return undefined;
  const { cwd, prefix, a, b } = pair;
  if (a === b) return prefix ? undefined : [];
  try {
    const stdout = await gitTreeOutput(cwd, ["diff-tree", "-r", "--name-only", "--no-renames", "-z", a, b], timeoutMs);
    return stdout.split("\0").filter(Boolean).map((file) => prefix + file);
  } catch {
    return undefined;
  }
}

/**
 * The unified diff between two working-tree fingerprints, cut to `maxChars`, or undefined when git cannot compare
 * them. Like changedPathsBetween, in a shared working tree it includes other agents' changes in the same period.
 */
export async function diffBetween(projectRoot: string, from: string, to: string, maxChars: number, timeoutMs = 20_000): Promise<{ diff: string; truncated: boolean } | undefined> {
  if (from === to) return from.startsWith("git-tree:") ? { diff: "", truncated: false } : undefined;
  const pair = treePair(projectRoot, from, to);
  if (!pair) return undefined;
  const { cwd, prefix, a, b } = pair;
  if (a === b) return prefix ? undefined : { diff: "", truncated: false };
  try {
    const { stdout } = await run("git", ["diff-tree", "-r", "-p", "--no-renames", "--no-color", `--src-prefix=a/${prefix}`, `--dst-prefix=b/${prefix}`, a, b], { cwd, timeout: timeoutMs, windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
    return stdout.length > maxChars ? { diff: stdout.slice(0, maxChars), truncated: true } : { diff: stdout, truncated: false };
  } catch {
    return undefined;
  }
}

/** The two trees to compare and where git holds them; undefined unless both come from the same repository. */
function treePair(projectRoot: string, from: string, to: string): { cwd: string; prefix: string; a: string; b: string } | undefined {
  const parse = (value: string) => /^git-(?:tree|sub:([^:]+)):([0-9a-f]{40,64})$/.exec(value);
  const a = parse(from);
  const b = parse(to);
  if (!a || !b || a[1] !== b[1]) return undefined;
  const folder = a[1] === undefined ? undefined : decodeURIComponent(a[1]);
  return { cwd: folder ? join(projectRoot, folder) : projectRoot, prefix: folder ? `${folder}/` : "", a: a[2]!, b: b[2]! };
}
