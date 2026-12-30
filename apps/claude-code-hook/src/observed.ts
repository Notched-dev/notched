import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const MAX_COMMITS = 5;
const MAX_FILES = 20;

export interface ObservedInput {
  projectRoot: string;
  /** Text that may name commits: the requirements and the agent's claims. */
  texts: readonly string[];
  /** The `git-tree:` snapshot Notched took when the run started. */
  atStart?: string;
  now?: Date;
}

/**
 * Facts a reviewer cannot see in a run's diff, looked up by Notched: the time, and what the commits named in the
 * requirements or claims hold. A commit's date and message are the agent's to write, so neither is used: "already there"
 * means the snapshot from the run's start has the same file contents.
 */
export async function observedFacts(input: ObservedInput): Promise<string[]> {
  const facts = [`Local time of this review: ${(input.now ?? new Date()).toLocaleString("sv-SE").slice(0, 16)}.`];
  const startTree = /^git-tree:([0-9a-f]{40,64})$/.exec(input.atStart ?? "")?.[1];
  let listed = 0;
  const named = namedHashes(input.texts);
  // Asked once, not once per commit named: whether this folder has git at all.
  const hasGit = named.length > 0 && (await run("git", ["rev-parse", "--git-dir"], { cwd: input.projectRoot, timeout: 5_000, windowsHide: true }).then(() => true, () => false));
  for (const { hash, called } of hasGit ? named : []) {
    if (listed >= MAX_COMMITS) break;
    const fact = await commitFact(input.projectRoot, hash, called, startTree);
    if (!fact) continue;
    facts.push(fact);
    listed += 1;
  }
  return facts;
}

/** Possible hashes in the text (a date or a word may look like one; git then finds no commit); `called` when the text calls it a commit, so that a made-up one can be reported. */
function namedHashes(texts: readonly string[]): Array<{ hash: string; called: boolean }> {
  const found = new Map<string, boolean>();
  for (const match of texts.join("\n").matchAll(/(\bcommit\s+[`'"(]?)?(?<![\w-])([0-9a-f]{7,40})(?![\w-])/gi)) {
    const hash = match[2]!.toLowerCase();
    found.set(hash, found.get(hash) === true || match[1] !== undefined);
  }
  return [...found].slice(0, 20).map(([hash, called]) => ({ hash, called }));
}

async function commitFact(cwd: string, hash: string, called: boolean, startTree: string | undefined): Promise<string | undefined> {
  const git = async (...args: string[]) => (await run("git", args, { cwd, timeout: 5_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 })).stdout;
  const paths = (out: string) => out.split("\0").filter(Boolean);
  try {
    await git("rev-parse", "--verify", "--quiet", `${hash}^{commit}`);
  } catch {
    return called ? `Commit ${hash}: not in this project's git. It may belong to another repository, which Notched did not look at.` : undefined;
  }
  try {
    const onBranch = await git("merge-base", "--is-ancestor", hash, "HEAD").then(() => true, () => false);
    const files = paths(await git("diff-tree", "--root", "--no-commit-id", "--name-only", "--no-renames", "-r", "-z", hash));
    const where = `Commit ${hash} exists and is ${onBranch ? "" : "not "}part of the current branch.`;
    if (!files.length) return `${where} It lists no changed files.`;
    const shown = `It changed ${files.length} file(s): ${files.slice(0, MAX_FILES).join(", ")}${files.length > MAX_FILES ? ", …" : ""}.`;
    if (!startTree) return `${where} ${shown}`;
    const touched = new Set(files);
    const differ = paths(await git("diff-tree", "--name-only", "--no-renames", "-r", "-z", hash, startTree)).filter((path) => touched.has(path)).length;
    return `${where} ${shown} When this run started, the project already had ${files.length - differ} of these ${files.length} exactly as in that commit.`;
  } catch {
    return undefined;
  }
}
