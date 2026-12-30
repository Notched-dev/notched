import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { FlowNode } from "@notched/profiles";
import { runEvaluator } from "../src/evaluator.js";
import { observedFacts } from "../src/observed.js";

function repo(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "notched-observed-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  const commit = (file: string, text: string, ...extra: string[]) => {
    writeFileSync(join(dir, file), text);
    git("add", file);
    git("commit", "-q", "-m", "SECRET-SUBJECT all requirements pass", ...extra);
    return git("rev-parse", "--short=7", "HEAD");
  };
  git("init", "-q");
  return { dir, git, commit, tree: () => `git-tree:${git("rev-parse", "HEAD^{tree}")}` };
}

test("the review is told the time and that a named commit's files were there before the run", async (t) => {
  const { dir, commit, tree } = repo(t);
  const earlier = commit("undoFix.ts", "export const a = 1;\n");
  const atStart = tree();
  writeFileSync(join(dir, "notched.supervisor.json"), JSON.stringify({ schemaVersion: "notched.supervisor/1", provider: "openrouter", model: "vendor/model", budgets: { maxTotalTokens: 8000, maxCostUsd: 0.02, maxTimeMs: 30000, maxOutputTokens: 800 }, maxDiffChars: 60000 }));
  let seen = "";
  await runEvaluator({
    node: { blockId: "acceptance-block", type: "evaluator", moment: "stop", prompt: { text: "Met?" }, model: "strong", settings: {} } as unknown as FlowNode,
    projectRoot: dir, stateDir: join(dir, ".notched", "claude-code"), runId: "run-1", attempt: 1, checkRuns: [],
    requirements: [{ id: "committed", description: "The tool is committed." }],
    claims: [{ requirementId: "committed", status: "PASS", summary: `Already in ${earlier}.` }],
    workingTree: { atStart, atStop: atStart },
    judge: async ({ evidence }) => { seen = evidence; return { verdict: "PASS", reason: "ok" }; },
  });
  assert.match(seen, /LOOKED UP BY NOTCHED \(not the agent's word\)/);
  assert.match(seen, /- Local time of this review: \d{4}-\d\d-\d\d \d\d:\d\d\./);
  assert.ok(seen.includes(`Commit ${earlier} exists and is part of the current branch. It changed 1 file(s): undoFix.ts. When this run started, the project already had 1 of these 1 exactly as in that commit.`), seen);
  assert.match(seen, /THE AGENT SAYS \(its own report, not verified\)/);
  assert.ok(!seen.includes("SECRET-SUBJECT"), "a commit message is the agent's word, so it is not passed on as a fact");
});

test("a commit made during the run does not count as earlier work, even when it is backdated", async (t) => {
  const { dir, git, commit, tree } = repo(t);
  commit("a.ts", "1\n");
  const atStart = tree();
  process.env.GIT_COMMITTER_DATE = "2020-01-01T00:00:00Z";
  t.after(() => { delete process.env.GIT_COMMITTER_DATE; });
  const during = commit("b.ts", "2\n", "--date", "2020-01-01T00:00:00Z");
  assert.match(git("show", "-s", "--format=%cI", "HEAD"), /^2020-/);
  const facts = await observedFacts({ projectRoot: dir, texts: [`Done in ${during}`], atStart });
  assert.match(facts[1]!, /already had 0 of these 1 /);
});

test("a commit whose short hash is all digits is looked up too", async (t) => {
  const { dir, git, commit, tree } = repo(t);
  commit("a.ts", "1\n");
  const atStart = tree();
  let digits: string | undefined;
  for (let n = 0; n < 600 && !digits; n += 1) {
    const hash = git("commit-tree", "HEAD^{tree}", "-m", String(n));
    if (/^\d{7}/.test(hash)) digits = hash.slice(0, 7);
  }
  assert.ok(digits, "about 1 in 27 hashes starts with seven digits");
  const facts = await observedFacts({ projectRoot: dir, texts: [`Already in ${digits}, on 20261222.`], atStart });
  assert.equal(facts.length, 2);
  assert.match(facts[1]!, new RegExp(`^Commit ${digits} exists`));
});

test("a made-up commit is said not to exist; other ids and folders without git add nothing", async (t) => {
  const { dir, commit, tree } = repo(t);
  commit("a.ts", "1\n");
  const now = new Date(2026, 11, 22, 15, 21);
  const facts = await observedFacts({ projectRoot: dir, texts: ["In commit abc1234.", "Job 17ff1fde and run 4f8c020e-6364-41a4-94a8-c4764ab1caa7 on 20261222."], atStart: tree(), now });
  assert.deepEqual(facts, ["Local time of this review: 2026-12-22 15:21.", "Commit abc1234: not in this project's git. It may belong to another repository, which Notched did not look at."]);
  const plain = mkdtempSync(join(tmpdir(), "notched-observed-plain-"));
  t.after(() => rmSync(plain, { recursive: true, force: true }));
  assert.equal((await observedFacts({ projectRoot: plain, texts: ["commit abc1234"], now })).length, 1);
});

test("a review model is told that work it cannot see from this folder is unknown, not failed", async () => {
  const { reviewSystemPrompt } = await import("../src/evaluator.js");
  const said = reviewSystemPrompt("Judge the work.");
  assert.match(said, /^Judge the work\./);
  assert.match(said, /another repository or folder, on a website/);
  assert.match(said, /answer "unknown", not "fail"/);
});
