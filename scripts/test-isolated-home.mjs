// Tests must never read the developer's real Notched folder (~/.notched): its keys or default edition would change
// what tests see. Every test process, and every hook subprocess a test starts, gets an empty folder instead.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (!process.env.NOTCHED_HOME_FOR_TESTS) {
  process.env.NOTCHED_HOME_FOR_TESTS = mkdtempSync(join(tmpdir(), "notched-test-home-"));
}
process.env.NOTCHED_HOME = process.env.NOTCHED_HOME_FOR_TESTS;
// Hook code prefers Claude Code's CLAUDE_PROJECT_DIR; tests that run inside a Claude Code session must not inherit it.
delete process.env.CLAUDE_PROJECT_DIR;

// Test repositories made once per run are copied from here (see test-repo.ts).
process.env.NOTCHED_TEST_REPOS ??= mkdtempSync(join(tmpdir(), "notched-test-repos-"));
