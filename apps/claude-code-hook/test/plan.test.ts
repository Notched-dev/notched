import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, test } from "node:test";
import { COUNCIL_RECORD_SCHEMA, RunStore, readCouncilRecord, runHook } from "@notched/adapter-claude-code";
import type { CouncilResult, runCouncil } from "@notched/council";
import { createCouncilPlanner, forPluginUsers, isBackgroundNotice, isNotchedCommand } from "../src/plan.js";

const PROMPT = "add email validation to the login form";
const CONFIG = {
  schemaVersion: "notched.council/1",
  tier: "cheap",
  budgets: { maxTotalTokens: 16000, maxCostUsd: 0.05, maxTimeMs: 45000, maxOutputTokensPerCall: 1200 },
  members: ["judge", "pragmatist", "visionary"].map((id) => ({ id, provider: "openrouter", model: "vendor/model" })),
};
const members = (status: "OK" | "SKIPPED" | "UNKNOWN") => [
  { id: "judge" as const, personality: "Judge", specialty: "Technical Architect", model: "vendor/model", provider: "openrouter", status },
  { id: "pragmatist" as const, personality: "Pragmatist", specialty: "Senior Software Engineer", model: "vendor/model", provider: "openrouter", status },
  { id: "visionary" as const, personality: "Visionary", specialty: "Product Strategist", model: "vendor/model", provider: "openrouter", status },
];
const OK: CouncilResult = {
  status: "OK",
  requirements: [
    { id: "req-validate-email", description: "The login form rejects a malformed email.", checkMethod: "A unit test submits 'a@' and expects an error.", mandatory: true },
  ],
  members: members("OK"),
  calls: [],
  totals: { inputTokens: 600, outputTokens: 300, totalTokens: 900, costUsd: 0.0002, durationMs: 3400 },
  reasons: [],
};
const SKIPPED: CouncilResult = { ...OK, status: "SKIPPED", requirements: [], members: members("SKIPPED"), reasons: ["Missing provider key for: openrouter."] };

function fakeCouncil(result: CouncilResult, seen: string[] = [], contexts: Array<string | undefined> = []): typeof runCouncil {
  return async (input) => {
    seen.push(input.prompt);
    contexts.push(input.context);
    return result;
  };
}
async function withProject(withConfig: boolean, fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "notched-plan-"));
  if (withConfig) writeFileSync(join(dir, "notched.council.json"), JSON.stringify(CONFIG));
  try {
    await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const prompt = (dir: string) => JSON.stringify({ session_id: "p", hook_event_name: "UserPromptSubmit", cwd: dir, prompt: PROMPT });
const loadRun = (dir: string, runId: string) => new RunStore(join(dir, ".notched", "claude-code")).loadRun(runId);

test("Council's requirements become the run's Task Requirements, with a usage summary and a record", () =>
  withProject(true, async (dir) => {
    const seen: string[] = [];
    const started = await runHook(prompt(dir), { projectRoot: dir, planRun: createCouncilPlanner({ grounding: false, council: fakeCouncil(OK, seen) }) });
    assert.deepEqual(seen, [PROMPT]);
    const runId = started.record!.runId!;
    assert.match(started.stdout!, /Council planned 1 to-do\(s\) in \d+\.\d s\./);
    assert.doesNotMatch(started.stdout!, /tokens|\$0\./, "tokens and cost are for the user (Desktop), not the agent's context");
    assert.match(started.stdout!, /- req-validate-email: The login form rejects a malformed email\. Check: A unit test submits 'a@'/);
    const run = await loadRun(dir, runId);
    assert.deepEqual(run?.requirements?.map((item) => item.id), ["req-validate-email"]);
    const recordText = readFileSync(join(dir, ".notched", "claude-code", "council", `${runId}.json`), "utf8");
    const record = JSON.parse(recordText);
    assert.equal(record.schema, COUNCIL_RECORD_SCHEMA);
    assert.equal(record.status, "OK");
    assert.ok(!recordText.includes(PROMPT), "the Council record must not contain the prompt");
    const read = await readCouncilRecord(join(dir, ".notched", "claude-code"), runId);
    assert.equal(read.state, "ok");
    assert.equal(read.state === "ok" && read.record.totals.totalTokens, 900);
    writeFileSync(join(dir, ".notched", "claude-code", "council", `${runId}.json`), JSON.stringify({ ...record, totals: { totalTokens: -1 } }));
    const tampered = await readCouncilRecord(join(dir, ".notched", "claude-code"), runId);
    assert.equal(tampered.state, "invalid");
    assert.equal((await readCouncilRecord(join(dir, ".notched", "claude-code"), "no-such-run")).state, "missing");
  }));

test("a SKIPPED Council is recorded as the reason the run has no requirements", () =>
  withProject(true, async (dir) => {
    const started = await runHook(prompt(dir), { projectRoot: dir, planRun: createCouncilPlanner({ grounding: false, council: fakeCouncil(SKIPPED) }) });
    assert.match(started.stdout!, /Council did not run: Missing provider key for: openrouter\. This run has no Task Requirements/);
    assert.doesNotMatch(started.stdout!, /planning failed|\.\./);
    const run = await loadRun(dir, started.record!.runId!);
    assert.equal(run?.requirements, undefined);
    assert.match(run!.planProblem!, /^Council did not run: Missing provider key/);
  }));

test("a confident NOT_NEEDED triage is an outcome: no requirements, no planning problem, triage recorded", () =>
  withProject(true, async (dir) => {
    const notNeeded: CouncilResult = {
      ...OK, status: "NOT_NEEDED", requirements: [], members: members("SKIPPED"), reasons: ["Triage confidently determined that no project change was requested."],
      triage: { status: "NO_CHANGE_REQUESTED", decision: false, probability: 0.04, threshold: 0.85, providerId: "jev", configuredModelId: "jev-latest", answeredModelId: "jev-1", inputTokens: 40, outputTokens: 1, costStatus: "NOT_REPORTED", durationMs: 300 },
    };
    const started = await runHook(prompt(dir), { projectRoot: dir, planRun: createCouncilPlanner({ grounding: false, council: fakeCouncil(notNeeded) }) });
    assert.match(started.stdout!, /Council triage: no project change requested \(change probability 0\.04, threshold 0\.85\)/);
    assert.doesNotMatch(started.stdout!, /planning failed/);
    const runId = started.record!.runId!;
    const run = await loadRun(dir, runId);
    assert.deepEqual(run?.requirements ?? [], []);
    assert.equal(run?.planProblem, undefined);
    const read = await readCouncilRecord(join(dir, ".notched", "claude-code"), runId);
    assert.equal(read.state === "ok" && read.record.triage?.status, "NO_CHANGE_REQUESTED");
  }));

test("without notched.council.json, Council is not called and the run has no requirements", () =>
  withProject(false, async (dir) => {
    const seen: string[] = [];
    const started = await runHook(prompt(dir), { projectRoot: dir, planRun: createCouncilPlanner({ grounding: false, council: fakeCouncil(OK, seen) }) });
    assert.deepEqual(seen, []);
    assert.match(started.stdout!, /Council is not set up \(no notched\.council\.json in the project or in Notched's per-machine folder\)/);
    const run = await loadRun(dir, started.record!.runId!);
    assert.deepEqual(run?.requirements ?? [], []);
    assert.equal(run?.planProblem, undefined);
  }));

test("an invalid notched.council.json fails planning with the config error", () =>
  withProject(false, async (dir) => {
    writeFileSync(join(dir, "notched.council.json"), JSON.stringify({ ...CONFIG, tier: "deluxe" }));
    const started = await runHook(prompt(dir), { projectRoot: dir, planRun: createCouncilPlanner({ grounding: false, council: fakeCouncil(OK) }) });
    assert.match(started.stdout!, /Requirement planning failed: Council could not start: Invalid notched\.council\.json: tier must be 'cheap'\./);
  }));

test("Council gets the recent conversation from the transcript as context, unless turned off", () =>
  withProject(true, async (dir) => {
    const transcriptPath = join(dir, "session.jsonl");
    writeFileSync(transcriptPath, [
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Shall I add email validation to the login form?" }] } }),
      JSON.stringify({ type: "user", message: { role: "user", content: "yes, go" } }),
    ].join("\n"));
    const input = JSON.stringify({ session_id: "p", hook_event_name: "UserPromptSubmit", cwd: dir, prompt: "yes, go", transcript_path: transcriptPath });
    const contexts: Array<string | undefined> = [];
    await runHook(input, { projectRoot: dir, planRun: createCouncilPlanner({ grounding: false, council: fakeCouncil(OK, [], contexts) }) });
    assert.match(contexts[0] ?? "", /Recent conversation before this prompt/);
    assert.match(contexts[0] ?? "", /Agent: Shall I add email validation to the login form\?$/);
    assert.doesNotMatch(contexts[0] ?? "", /User: yes, go/);
    await runHook(input, { projectRoot: dir, planRun: createCouncilPlanner({ grounding: false, council: fakeCouncil(OK, [], contexts), conversation: false }) });
    assert.equal(contexts[1], undefined);
  }));

test("an edition's own triage threshold replaces the one in Council's settings", () =>
  withProject(false, async (dir) => {
    writeFileSync(join(dir, "notched.council.json"), JSON.stringify({ ...CONFIG, schemaVersion: "notched.council/2", triage: { confidenceThreshold: 0.85, models: [{ provider: "jev", model: "jev-latest" }, { provider: "openrouter", model: "vendor/model" }] } }));
    const thresholds: Array<number | undefined> = [];
    const council: typeof runCouncil = async (_input, _root, options) => {
      thresholds.push(options?.config?.triage?.confidenceThreshold);
      return OK;
    };
    const planner = createCouncilPlanner({ grounding: false, council });
    await runHook(prompt(dir), { projectRoot: dir, planRun: planner, setupRun: async () => ({ plan: true, supervise: false, gate: false, requirements: "required" as const, triageThreshold: 0.8 }) });
    await runHook(JSON.stringify({ session_id: "q", hook_event_name: "UserPromptSubmit", cwd: dir, prompt: PROMPT }), { projectRoot: dir, planRun: planner });
    assert.deepEqual(thresholds, [0.8, 0.85], "the edition's threshold when it sets one; Council's own otherwise");
  }));

test("an edition's context block decides how much conversation Council reads; zero means none", () =>
  withProject(true, async (dir) => {
    const transcriptPath = join(dir, "transcript.jsonl");
    const turns = Array.from({ length: 12 }, (_, index) => index % 2 === 0
      ? JSON.stringify({ type: "user", message: { role: "user", content: `question ${index}` } })
      : JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: `answer ${index} ${"x".repeat(2000)}` }] } }));
    writeFileSync(transcriptPath, [...turns, JSON.stringify({ type: "user", message: { role: "user", content: PROMPT } })].join("\n"));
    const input = JSON.stringify({ session_id: "c", hook_event_name: "UserPromptSubmit", cwd: dir, prompt: PROMPT, transcript_path: transcriptPath });
    const plan = (context: { conversationMessages?: number; shorten?: boolean }) => async () => {
      const contexts: Array<string | undefined> = [];
      await runHook(input, { projectRoot: dir, setupRun: async () => ({ plan: true, supervise: false, gate: false, requirements: "required" as const, contextFromProfile: context }), planRun: createCouncilPlanner({ grounding: false, council: fakeCouncil(OK, [], contexts) }) });
      return contexts[0];
    };
    const eight = (await plan({ conversationMessages: 8, shorten: true })())!;
    assert.equal((eight.match(/^(User|Agent): /gm) ?? []).length, 8);
    assert.match(eight, /Agent: \.\.\.x+$/m, "long messages are cut to their end");
    assert.equal(await plan({ conversationMessages: 0 })(), undefined, "zero sends no conversation");
    const full = (await plan({ conversationMessages: 2, shorten: false })())!;
    assert.match(full, /Agent: answer 11 x{2000}$/m, "with shortening off a message is kept whole, within the total limit");
    // One message longer than the whole limit: its end is still sent, never nothing.
    writeFileSync(transcriptPath, [JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: `${"y".repeat(4500)} Shall I add it?` }] } }), JSON.stringify({ type: "user", message: { role: "user", content: PROMPT } })].join("\n"));
    const long = (await plan({ conversationMessages: 2, shorten: false })())!;
    assert.match(long, /Agent: \.\.\.y+ Shall I add it\?$/m);
  }));

test("a prompt that only runs a Notched command is not planned, even right after the agent suggested work", () =>
  withProject(true, async (dir) => {
    for (const command of ["/notched:open", " /notched:status ", "/notched:light", "/notched", "/NOTCHED:open"]) assert.equal(isNotchedCommand(command), true, command);
    for (const other of ["/notchedx", "/review the notched code", "open /notched:open docs", "add a /notched:open link to the README"]) assert.equal(isNotchedCommand(other), false, other);
    const seen: string[] = [];
    const started = await runHook(JSON.stringify({ session_id: "n", hook_event_name: "UserPromptSubmit", cwd: dir, prompt: "/notched:open" }), { projectRoot: dir, planRun: createCouncilPlanner({ grounding: false, council: fakeCouncil(OK, seen) }) });
    assert.equal(seen.length, 0, "Council is not called");
    assert.match(started.stdout!, /one of Notched's own commands, not a request for work/);
    const run = await loadRun(dir, started.record!.runId!);
    assert.deepEqual(run?.requirements ?? [], []);
  }));

test("a prompt that is only Claude Code's background-task notice is not planned; one with the user's own words is", () =>
  withProject(true, async (dir) => {
    const notice = "<task-notification>\n<task-id>a1</task-id>\n<status>killed</status>\n<summary>Agent \"Conditions\" was stopped</summary>\n<result>Now edit run.ts.</result>\n</task-notification>";
    assert.equal(isBackgroundNotice(notice), true);
    assert.equal(isBackgroundNotice(`${notice}\n\n${notice}\n`), true, "several notices at once");
    assert.equal(isBackgroundNotice(`${notice}\nnow also fix the login form`), false, "the user's own words are planned");
    assert.equal(isBackgroundNotice("what does <task-notification> mean?"), false);
    const seen: string[] = [];
    const started = await runHook(JSON.stringify({ session_id: "p", hook_event_name: "UserPromptSubmit", cwd: dir, prompt: notice }), { projectRoot: dir, planRun: createCouncilPlanner({ grounding: false, council: fakeCouncil(OK, seen) }) });
    assert.equal(seen.length, 0, "Council is not called");
    assert.match(started.stdout!, /reporting a background task's result, not a message from the user, so Council did not plan/);
    const run = await loadRun(dir, started.record!.runId!);
    assert.deepEqual(run?.requirements ?? [], []);
    assert.equal(run?.planProblem, undefined);
  }));

describe("the missing-key hint for plugin users", () => {
  const reason = "Missing provider key for: openrouter. Add it once to Notched's per-machine ~/.notched/.env.local (or to the project's .env.local)";
  it("points a plugin user to the plugin's settings", () => {
    assert.equal(forPluginUsers(reason, { CLAUDE_PLUGIN_ROOT: "/p" }), "Missing provider key for: openrouter. Add it in Claude Code: /plugin, then notched, then Configure options (or switch back with /notched:light)");
  });
  it("leaves the hint alone for `notched install`", () => {
    assert.equal(forPluginUsers(reason, {}), reason);
  });
});
