import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { recordProjectSeen } from "@notched/home";
import { homeRoutes } from "../src/home.js";
import { receiptRoutes } from "../src/receiptsList.js";
import { call, makeHelpers, scratchProject, scratchWorld, writeRun, type Scratch } from "./harness.js";

let world: Scratch;
let project: string;
let other: string;
const ids = { passed: "", failed: "", quiet: "", running: "" };
const verdicts: Record<string, string | undefined> = {};

before(async () => {
  world = scratchWorld();
  project = scratchProject(world, "app");
  other = scratchProject(world, "other");
  const now = Date.now();
  const at = (minutesAgo: number) => new Date(now - minutesAgo * 60_000);
  const passed = await writeRun(project, "s1", { startedAt: at(50), receipt: "PASS", gate: { blocks: 0, lastVerdict: "PASS", reasons: [] } });
  const failed = await writeRun(project, "s1", { startedAt: at(40), receipt: "FAIL", gate: { blocks: 2, lastVerdict: "FAIL", reasons: ["Check 'unit' failed."] } });
  const quiet = await writeRun(project, "s1", { startedAt: at(30), gate: { blocks: 0, lastVerdict: "SKIPPED", reasons: ["The working tree did not change during this run, so checks were not run."] } });
  const running = await writeRun(project, "s1", { startedAt: at(5), active: true });
  ids.passed = passed.runId;
  ids.failed = failed.runId;
  ids.quiet = quiet.runId;
  ids.running = running.runId;
  verdicts.passed = passed.verdict;
  verdicts.failed = failed.verdict;
  await recordProjectSeen(project, at(5));
  await recordProjectSeen(other, at(60));
  await recordProjectSeen(join(world.root, "deleted-project"), at(70));
});

after(() => world.restore());

test("fixture receipts carry the verdicts the tests rely on", () => {
  assert.equal(verdicts.passed, "PASS");
  assert.equal(verdicts.failed, "FAIL");
});

test("/api/home counts every task, what was checked, and the problems caught, across seen projects", async () => {
  const result = await call(homeRoutes, makeHelpers(project, world.repo), "GET", "/api/home?period=7d");
  assert.equal(result.status, 200, result.raw);
  const home = result.body as { totals: Record<string, number>; caught: { count: number; items: Array<{ runId: string; attempts: number }> }; feedback: unknown; projects: Array<{ path: string }>; notes: string[] };
  assert.deepEqual(home.totals, { tasks: 4, checked: 2, passed: 1, failed: 1, notSure: 0, notChecked: 2 });
  assert.equal(home.caught.count, 2, "each blocked stop attempt counts once");
  assert.equal(home.caught.items.length, 1);
  assert.equal(home.caught.items[0]!.runId, ids.failed);
  assert.equal(home.caught.items[0]!.attempts, 2);
  assert.equal(home.feedback, null, "no answers means no rate, not 0%");
  const paths = home.projects.map((item) => item.path);
  assert.ok(paths.includes(project) && paths.includes(other));
  assert.equal(paths.some((path) => path.includes("deleted-project")), false, "a folder that no longer exists is skipped");
});

test("/api/home refuses an unknown period", async () => {
  const result = await call(homeRoutes, makeHelpers(project, world.repo), "GET", "/api/home?period=year");
  assert.equal(result.status, 400);
  assert.match((result.body as { error: string }).error, /period must be/);
});

test("/api/receipts lists every run, with a plain reason when there is no receipt", async () => {
  const result = await call(receiptRoutes, makeHelpers(project, world.repo), "GET", "/api/receipts?period=7d");
  assert.equal(result.status, 200, result.raw);
  const rows = (result.body as { rows: Array<{ runId: string; verdict: string | null; why: string | null; running: boolean; receiptPath: string | null }> }).rows;
  const byId = new Map(rows.map((row) => [row.runId, row]));
  for (const id of Object.values(ids)) assert.ok(byId.has(id), `run ${id} is listed`);
  assert.equal(byId.get(ids.passed)!.verdict, "PASS");
  assert.equal(byId.get(ids.failed)!.verdict, "FAIL");
  assert.equal(byId.get(ids.quiet)!.verdict, null);
  assert.equal(byId.get(ids.quiet)!.receiptPath, null);
  assert.match(byId.get(ids.quiet)!.why ?? "", /nothing changed|did not change|no change/i);
  assert.equal(byId.get(ids.running)!.running, true);
  assert.ok(byId.get(ids.running)!.why, "a running task says why it has no receipt yet");
});

test("/api/receipts/one reads a receipt as a report and refuses unseen projects and unsafe run ids", async () => {
  const helpers = makeHelpers(project, world.repo);
  const ok = await call(receiptRoutes, helpers, "GET", `/api/receipts/one?project=${encodeURIComponent(project)}&runId=${ids.failed}`);
  assert.equal(ok.status, 200, ok.raw);
  assert.match(ok.raw, /FAIL/);
  const unseen = await call(receiptRoutes, helpers, "GET", `/api/receipts/one?project=${encodeURIComponent(join(world.root, "nowhere"))}&runId=${ids.failed}`);
  assert.equal(unseen.status, 400);
  assert.match((unseen.body as { error: string }).error, /one of the projects/);
  const unsafe = await call(receiptRoutes, helpers, "GET", `/api/receipts/one?project=${encodeURIComponent(project)}&runId=${encodeURIComponent("../../etc")}`);
  assert.equal(unsafe.status, 400);
  assert.match((unsafe.body as { error: string }).error, /not a valid run id/);
});

test("/api/receipts/raw downloads the receipt as an attachment; a run without one answers 404", async () => {
  const helpers = makeHelpers(project, world.repo);
  const raw = await call(receiptRoutes, helpers, "GET", `/api/receipts/raw?project=${encodeURIComponent(project)}&runId=${ids.passed}`);
  assert.equal(raw.status, 200);
  assert.match(raw.headers["content-disposition"] ?? "", /^attachment; filename=".+\.receipt\.json"$/);
  assert.equal((JSON.parse(raw.raw) as { receipt: { gate: { verdict: string } } }).receipt.gate.verdict, "PASS");
  const none = await call(receiptRoutes, helpers, "GET", `/api/receipts/raw?project=${encodeURIComponent(project)}&runId=${ids.quiet}`);
  assert.equal(none.status, 404);
});

test("/api/receipts refuses an unknown period", async () => {
  const result = await call(receiptRoutes, makeHelpers(project, world.repo), "GET", "/api/receipts?period=forever");
  assert.equal(result.status, 400);
});

test("/api/home: a Council that never reached a model (no key) adds no planning time and no unpriced call", async () => {
  const fresh = scratchProject(world, "no-key");
  const { runId } = await writeRun(fresh, "s9", { startedAt: new Date(Date.now() - 2 * 60_000), gate: { blocks: 0, lastVerdict: "PASS", reasons: [] } });
  const councilDir = join(fresh, ".notched", "claude-code", "council");
  mkdirSync(councilDir, { recursive: true });
  // What Council writes when the OpenRouter key is missing (as seen on a fresh install): skipped, no calls, the quick
  // check failed before calling anything.
  writeFileSync(join(councilDir, `${runId}.json`), JSON.stringify({
    schema: "notched.claude-code.council/1", runId, status: "SKIPPED", requirements: [], members: [], calls: [],
    totals: { inputTokens: 0, outputTokens: 0, totalTokens: 0, durationMs: 3 },
    triage: { status: "FAILED", decision: null, probability: null, threshold: 0.85, providerId: "openrouter", configuredModelId: "google/gemini-3.1-flash-lite", answeredModelId: null, inputTokens: 0, outputTokens: 0, costStatus: "NOT_REPORTED", durationMs: 1, reason: "Jev key is unavailable." },
    reasons: ["Missing provider key for: openrouter."],
  }));
  await recordProjectSeen(fresh, new Date());
  const result = await call(homeRoutes, makeHelpers(fresh, world.repo), "GET", "/api/home?period=7d");
  assert.equal(result.status, 200, result.raw);
  const cost = (result.body as { cost: { callsWithoutCost: number; councilRuns: number; councilMedianSeconds: number | null } }).cost;
  assert.equal(cost.callsWithoutCost, 0, "no call was made, so none went unpriced");
  assert.equal(cost.councilRuns, 0, "a skipped Council is not a planning time");
  assert.equal(cost.councilMedianSeconds, null);
});

test("/api/home: a call on Notched Hosted is never counted as the user's own key", async () => {
  const mixed = scratchProject(world, "mixed");
  const { runId } = await writeRun(mixed, "s10", { startedAt: new Date(Date.now() - 2 * 60_000), gate: { blocks: 0, lastVerdict: "PASS", reasons: [] } });
  const councilDir = join(mixed, ".notched", "claude-code", "council");
  mkdirSync(councilDir, { recursive: true });
  const member = (memberId: string, more: object) => ({ memberId, attempt: 1, configuredModelId: "m", answeredModelId: "m", durationMs: 5, ...more });
  writeFileSync(join(councilDir, `${runId}.json`), JSON.stringify({
    schema: "notched.claude-code.council/1", runId, status: "NOT_NEEDED", requirements: [], members: [],
    calls: [member("a", { providerId: "hosted", allowanceShare: 0.001 }), member("b", { providerId: "openrouter", inputTokens: 1, outputTokens: 1, costUsd: 0.25 }), member("c", { providerId: "openai", inputTokens: 1, outputTokens: 1 })],
    totals: { inputTokens: 2, outputTokens: 2, totalTokens: 4, durationMs: 3 }, reasons: [],
  }));
  await recordProjectSeen(mixed, new Date());
  for (const period of ["7d", "30d"]) {
    const result = await call(homeRoutes, makeHelpers(mixed, world.repo), "GET", `/api/home?period=${period}`);
    const { userPaidUsd, callsWithCost, callsWithoutCost, hostedCalls } = (result.body as { cost: Record<string, number> }).cost;
    assert.deepEqual({ userPaidUsd, callsWithCost, callsWithoutCost, hostedCalls }, { userPaidUsd: 0.25, callsWithCost: 1, callsWithoutCost: 1, hostedCalls: 1 }, period);
  }
});

test("/api/home?quick=1 answers from memory, says so, and every period is ready after the first; without it the numbers are read again", async () => {
  const helpers = makeHelpers(project, world.repo);
  const ask = async (query: string) => (await call(homeRoutes, helpers, "GET", `/api/home?${query}`)).body as { remembered?: boolean; period: string; totals: { tasks: number } };
  await ask("period=7d");
  await ask("period=7d&quick=1");
  const deadline = Date.now() + 10_000;
  const ready = async (period: string) => (await ask(`period=${period}&quick=1`)).remembered === true;
  while (!(await ready("all")) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  const before = await ask("period=7d&quick=1");
  assert.equal(before.remembered, true);
  await writeRun(project, "s1", { startedAt: new Date(), gate: { blocks: 0, lastVerdict: "SKIPPED", reasons: [] } });
  assert.equal((await ask("period=7d&quick=1")).totals.tasks, before.totals.tasks, "memory");
  const fresh = await ask("period=7d");
  assert.equal(fresh.remembered, undefined);
  assert.equal(fresh.totals.tasks, before.totals.tasks + 1, "read again");
  assert.equal((await ask("period=7d&quick=1")).totals.tasks, fresh.totals.tasks, "and remembered");
});
