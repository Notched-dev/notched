// Ready-made git repositories for tests that need one but are not about git: making a repository once and copying its
// .git folder starts far fewer git processes, each of which Windows' virus scanner checks.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

// One folder for the whole test run (set by test-isolated-home.mjs), so test files share what they make.
const kept = (process.env.NOTCHED_TEST_REPOS ??= mkdtempSync(join(tmpdir(), "notched-test-repos-")));

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, windowsHide: true, stdio: "ignore" });

/** `git init` in `dir`. */
export function initRepo(dir: string): void {
  reuse(dir, "empty", () => git(dir, "init", "-q", "--template="));
}

/** `git init`, then one commit, "init", of every file now in `dir`. */
export function commitAll(dir: string): void {
  const hash = createHash("sha256");
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true }).filter((item) => item.isFile()).map((item) => join(item.parentPath, item.name)).sort()) {
    hash.update(`${relative(dir, entry).replaceAll("\\", "/")}\0`).update(readFileSync(entry)).update("\0");
  }
  reuse(dir, hash.digest("hex").slice(0, 32), () => {
    initRepo(dir);
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "init");
  });
}

/** Copies the kept .git folder of this name into `dir`, or makes it there with `make` and keeps a copy. */
function reuse(dir: string, name: string, make: () => void): void {
  const ready = join(kept, name);
  if (existsSync(ready)) {
    cpSync(ready, join(dir, ".git"), { recursive: true });
    return;
  }
  make();
  const partial = mkdtempSync(join(kept, "new-"));
  cpSync(join(dir, ".git"), partial, { recursive: true });
  try {
    // Whole or not at all: test files run at the same time.
    renameSync(partial, ready);
  } catch {
    rmSync(partial, { recursive: true, force: true });
  }
}
