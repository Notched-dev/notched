// Offline tests for the Profile bench's live runner. Nothing here starts Claude or calls a model: each test builds a
// throwaway project root with a stand-in hook bundle, a stand-in hook freshness check, and a stand-in `claude` (plain
// Node scripts that record what they saw), then runs the real runner against it. The founder's Claude folder and the
// temporary folder are pointed at private test folders so the runner's founder-home fingerprint and scratch
// workspaces stay inside this test.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readEditionChoice, type EditionChoice } from "@notched/profiles";
import { PLAIN_ARM, loadProfileBenchEditions, runProfileBenchLive, summarizeProfileBenchLive, type ProfileBenchEditionChoice, type ProfileBenchLiveOptions, type ProfileBenchLiveRun } from "../src/profileBenchLive.js";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const SCRATCH_PREFIX = "notched-profile-bench-live-";
const SECRET = "sentinel-secret-value-7f3c91d2";
const TASK = "bug-url-join";

let base = "";
let privateTmp = "";
let founderClaude = "";
const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = ["TEMP", "TMP", "TMPDIR", "CLAUDE_CONFIG_DIR", "NOTCHED_BENCH_FAKE_SECRET"] as const;

before(() => {
  // The isolated-home preload must already have replaced NOTCHED_HOME; never fingerprint or touch a real ~/.notched.
  assert.ok(process.env.NOTCHED_HOME_FOR_TESTS && process.env.NOTCHED_HOME === process.env.NOTCHED_HOME_FOR_TESTS, "run with --import ./scripts/test-isolated-home.mjs");
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  base = mkdtempSync(join(tmpdir(), "notched-bench-live-test-"));
  privateTmp = join(base, "tmp");
  founderClaude = join(base, "founder-claude");
  mkdirSync(privateTmp);
  mkdirSync(founderClaude);
  writeFileSync(join(founderClaude, "settings.json"), "{}\n");
  process.env.TEMP = privateTmp;
  process.env.TMP = privateTmp;
  process.env.TMPDIR = privateTmp;
  process.env.CLAUDE_CONFIG_DIR = founderClaude;
  process.env.NOTCHED_BENCH_FAKE_SECRET = SECRET;
});

after(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  if (base) rmSync(base, { recursive: true, force: true });
});

interface ClaudeBehaviour {
  costUsd?: number | null;
  solve?: boolean;
  events?: Array<Record<string, unknown>>;
  runRecord?: boolean;
  touchFounder?: boolean;
  hangMs?: number;
}
interface FixtureOptions { hookFresh?: boolean; hookRefuses?: string[]; claude?: ClaudeBehaviour; removeCandidates?: string[] }
interface Fixture {
  root: string;
  observeDir: string;
  freshnessMarker: string;
  outputPath: string;
  choices: Map<string, ProfileBenchEditionChoice>;
  claude: { executable: string; prefixArgs: string[] };
  checks: Array<{ packagePath: string; projectRoot: string; notchedHome: string | undefined; claudeConfigDir: string | undefined; choice: EditionChoice }>;
  options(overrides: Partial<ProfileBenchLiveOptions> & { checkOk?: boolean }): ProfileBenchLiveOptions;
  observations(kind: "claude" | "hook"): Array<Record<string, any>>;
}

let fixtureCount = 0;
async function makeFixture(options: FixtureOptions = {}): Promise<Fixture> {
  const dir = join(base, `fixture-${++fixtureCount}`);
  const root = join(dir, "repo");
  const observeDir = join(dir, "observed");
  const freshnessMarker = join(dir, "freshness-check-ran.txt");
  mkdirSync(observeDir, { recursive: true });
  cpSync(join(REPO, "packages/bench/tasks"), join(root, "packages/bench/tasks"), { recursive: true });
  cpSync(join(REPO, "packages/profiles/library"), join(root, "packages/profiles/library"), { recursive: true });
  cpSync(join(REPO, "profiles/stand-ins"), join(root, "profiles/candidates"), { recursive: true });
  for (const name of options.removeCandidates ?? []) rmSync(join(root, "profiles/candidates", name));
  mkdirSync(join(root, "scripts"), { recursive: true });
  writeFileSync(join(root, "scripts/check-hook-build.mjs"), `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(freshnessMarker)}, "ran\\n");\nif (${options.hookFresh === false}) { process.stderr.write("Notched hook bundle is stale (source files changed).\\n"); process.exitCode = 1; }\n`);
  writeFileSync(join(root, "notched.council.json"), `${JSON.stringify({ marker: "fixture-council", budgets: { maxCostUsd: 0.05, maxTotalTokens: 1000 } })}\n`);
  writeFileSync(join(root, "notched.supervisor.json"), `${JSON.stringify({ marker: "fixture-supervisor", budgets: { maxCostUsd: 0.05, maxOutputTokens: 100 } })}\n`);

  const { choices } = await loadProfileBenchEditions(root);
  const unique = [...new Map([...choices.values()].map((choice) => [choice.selector, choice])).values()];
  const refused = new Set((options.hookRefuses ?? []).map((selector) => choices.get(selector)?.selector ?? selector));
  const answer = { schema: "notched.hook-edition-check/1", projectRoot: "", editions: unique.map((choice) => ({ profileId: choice.profileId, version: choice.version, editionId: choice.intensityId, runs: !refused.has(choice.selector), notes: [] })) };
  const dist = join(root, "apps/claude-code-hook/dist");
  mkdirSync(join(dist, "library-builtin"), { recursive: true });
  writeFileSync(join(dist, "library-builtin", "marker.txt"), "built-in library stand-in\n");
  // A stand-in hook bundle that answers --check-editions like the real one and records how it was asked.
  writeFileSync(join(dist, "hook.mjs"), `import { writeFileSync } from "node:fs";\nimport { join } from "node:path";\nlet input = "";\nprocess.stdin.setEncoding("utf8").on("data", (chunk) => { input += chunk; }).on("end", () => {\n  writeFileSync(join(${JSON.stringify(observeDir)}, \`hook-\${process.pid}-\${Date.now()}.json\`), JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), stdin: JSON.parse(input || "{}"), notchedHome: process.env.NOTCHED_HOME, claudeConfigDir: process.env.CLAUDE_CONFIG_DIR }));\n  process.stdout.write(${JSON.stringify(JSON.stringify(answer))});\n});\n`);

  // A stand-in `claude` that records what it was given, optionally does the task, writes hook state, and then prints
  // output that deliberately contains the prompt and an environment secret (which must never reach the report).
  const behaviour = { costUsd: 0.01, ...options.claude, reference: join(root, "packages/bench/tasks", TASK, "reference/lib.cjs"), founderClaude, observeDir };
  const fakeClaude = join(dir, "fake-claude.mjs");
  writeFileSync(fakeClaude, `import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
const behaviour = ${JSON.stringify(behaviour)};
const args = process.argv.slice(2);
const at = (flag) => args[args.indexOf(flag) + 1];
const cwd = process.cwd();
const listing = (path) => { try { return readdirSync(path).sort(); } catch { return null; } };
const json = (path) => { try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; } };
writeFileSync(join(behaviour.observeDir, \`claude-\${process.pid}-\${Date.now()}.json\`), JSON.stringify({
  args, cwd, notchedHome: process.env.NOTCHED_HOME, claudeConfigDir: process.env.CLAUDE_CONFIG_DIR,
  settingsPath: at("--settings"), settings: json(at("--settings")),
  notchedHomeListing: listing(process.env.NOTCHED_HOME), hookDirListing: listing(join(process.env.NOTCHED_HOME, "hook")), libraryListing: listing(join(process.env.NOTCHED_HOME, "library")),
  projectListing: listing(cwd), checksConfig: json(join(cwd, "notched.config.json")),
  projectCouncil: json(join(cwd, "notched.council.json")), projectSupervisor: json(join(cwd, "notched.supervisor.json")),
  hiddenOracleVisible: existsSync(join(cwd, ".notched-hidden-acceptance.cjs")),
}));
if (behaviour.solve) copyFileSync(behaviour.reference, join(cwd, "lib.cjs"));
const state = join(cwd, ".notched", "claude-code");
if (behaviour.events) { mkdirSync(state, { recursive: true }); writeFileSync(join(state, "events.jsonl"), behaviour.events.map((event) => JSON.stringify(event)).join("\\n") + "\\n"); }
if (behaviour.runRecord) { mkdirSync(join(state, "runs"), { recursive: true }); writeFileSync(join(state, "runs", "run-1.json"), JSON.stringify(behaviour.runRecord)); }
if (behaviour.touchFounder) writeFileSync(join(behaviour.founderClaude, "changed-by-agent.txt"), "changed\\n");
process.stderr.write("stderr leak " + at("-p") + " " + process.env.NOTCHED_BENCH_FAKE_SECRET + "\\n");
const payload = { type: "result", result: "echo " + at("-p") + " " + process.env.NOTCHED_BENCH_FAKE_SECRET, usage: { input_tokens: 120, output_tokens: 30 } };
if (behaviour.costUsd !== null) payload.total_cost_usd = behaviour.costUsd;
process.stdout.write(JSON.stringify(payload));
if (behaviour.hangMs) await new Promise((done) => setTimeout(done, behaviour.hangMs));
`);

  const checks: Fixture["checks"] = [];
  const outputPath = join(dir, "out", "report.json");
  return {
    root, observeDir, freshnessMarker, outputPath, choices, checks,
    claude: { executable: process.execPath, prefixArgs: [fakeClaude] },
    options: ({ checkOk = true, ...overrides }) => ({
      projectRoot: root, editions: ["standard"], taskIds: [TASK], repetitions: 1, estimatePerRunUsd: 0.02, runLimitUsd: 0.05, totalBudgetUsd: 0.1, yes: true, outputPath,
      claudeExecutable: { executable: process.execPath, prefixArgs: [fakeClaude] },
      profileCheck: async (packagePath, projectRoot, environment) => {
        checks.push({ packagePath, projectRoot, notchedHome: environment.NOTCHED_HOME, claudeConfigDir: environment.CLAUDE_CONFIG_DIR, choice: await readEditionChoice(projectRoot, environment) });
        return checkOk ? { ok: true } : { ok: false, reason: "fixture refused" };
      },
      ...overrides,
    }),
    observations: (kind) => readdirSync(observeDir).filter((name) => name.startsWith(`${kind}-`)).sort().map((name) => JSON.parse(readFileSync(join(observeDir, name), "utf8")) as Record<string, any>),
  };
}

const scratchDirs = () => readdirSync(privateTmp).filter((name) => name.startsWith(SCRATCH_PREFIX));
const same = (a: string, b: string) => process.platform === "win32" ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b);
const relInside = (child: string, parent: string) => { const rel = relative(process.platform === "win32" ? parent.toLowerCase() : parent, process.platform === "win32" ? child.toLowerCase() : child); return rel.length > 0 && !rel.startsWith("..") && !/^[a-z]:/i.test(rel); };

function assertNothingStarted(fixture: Fixture, label: string): void {
  assert.equal(existsSync(fixture.freshnessMarker), false, `${label}: the hook freshness check must not run`);
  assert.deepEqual(fixture.observations("hook"), [], `${label}: the hook must not be asked`);
  assert.deepEqual(fixture.observations("claude"), [], `${label}: Claude must not start`);
  assert.equal(fixture.checks.length, 0, `${label}: the Profile preflight must not run`);
  assert.deepEqual(scratchDirs(), [], `${label}: no scratch workspace may be created`);
  assert.equal(existsSync(fixture.outputPath), false, `${label}: no report may be written`);
}

describe("Profile bench live runner: refusals before anything starts", () => {
  it("stops at the founder-approval threshold without a scratch workspace, hook, or Claude", async () => {
    const fixture = await makeFixture();
    const sevenTasks = ["bug-url-join", "bug-port-parser", "feature-retry-once", "feature-query-params", "refactor-format-names", "refactor-ranges", "tests-email-normalizer"];
    const result = await runProfileBenchLive(fixture.options({ taskIds: sevenTasks, totalBudgetUsd: 1 }));
    assert.equal(result.estimate.invocations, 7);
    assert.equal(result.estimate.needsApproval, true);
    assert.match(result.stoppedReason ?? "", /Founder approval required/);
    assert.deepEqual(result.runs, []);
    assert.equal(result.reportPath, undefined);
    assertNothingStarted(fixture, "approval threshold");
  });

  it("previews only without --yes", async () => {
    const fixture = await makeFixture();
    const result = await runProfileBenchLive(fixture.options({ yes: false }));
    assert.equal(result.estimate.invocations, 1);
    assert.match(result.stoppedReason ?? "", /--yes/);
    assert.deepEqual(result.runs, []);
    assertNothingStarted(fixture, "no --yes");
  });

  it("refuses a matrix whose estimate exceeds the total budget", async () => {
    const fixture = await makeFixture();
    await assert.rejects(runProfileBenchLive(fixture.options({ editions: ["light", "standard"], estimatePerRunUsd: 0.05, runLimitUsd: 0.05, totalBudgetUsd: 0.09 })), /exceeds the total budget/);
    await assert.rejects(runProfileBenchLive(fixture.options({ estimatePerRunUsd: 0.06, runLimitUsd: 0.05 })), /exceeds its per-run limit/);
    assertNothingStarted(fixture, "over budget");
  });

  it("refuses a variant whose checkVariantOf fails before anything starts", async () => {
    const fixture = await makeFixture({ removeCandidates: ["bugfix-proof-first-1.0.json"] });
    const variant = [...fixture.choices.values()].find((choice) => choice.profileId === "bugfix-proof-first-solo-plan");
    assert.ok(variant, "fixture has the solo-plan variant");
    assert.equal(variant.variantCheck?.ok, false);
    const result = await runProfileBenchLive(fixture.options({ editions: [variant.selector] }));
    assert.match(result.stoppedReason ?? "", /failed checkVariantOf/);
    assert.deepEqual(result.runs, []);
    assertNothingStarted(fixture, "bad variant");
  });

  it("refuses unknown edition selectors and an out-of-range tool-event limit", async () => {
    const fixture = await makeFixture();
    await assert.rejects(runProfileBenchLive(fixture.options({ editions: ["notched/does-not-exist@1.0"] })), /Unknown edition/);
    await assert.rejects(runProfileBenchLive(fixture.options({ maxToolEvents: 0 })), /maxToolEvents/);
    await assert.rejects(runProfileBenchLive(fixture.options({ maxToolEvents: 101 })), /maxToolEvents/);
    assertNothingStarted(fixture, "bad selector");
  });

  it("refuses when the built hook is stale, after the freshness check and before any scratch workspace or Claude", async () => {
    const fixture = await makeFixture({ hookFresh: false });
    await assert.rejects(runProfileBenchLive(fixture.options({})), /stale or failed its freshness check; no live run was started/);
    assert.equal(existsSync(fixture.freshnessMarker), true, "the freshness check ran");
    assert.deepEqual(fixture.observations("hook"), []);
    assert.deepEqual(fixture.observations("claude"), []);
    assert.equal(fixture.checks.length, 0);
    assert.deepEqual(scratchDirs(), []);
    assert.equal(existsSync(fixture.outputPath), false);
  });
});

describe("Profile bench live runner: one isolated run with a stand-in Claude", () => {
  let fixture: Fixture;
  let result: Awaited<ReturnType<typeof runProfileBenchLive>>;
  let report: Record<string, any>;
  let reportText = "";
  const events = [
    { event: "PreToolUse", tool: "Edit", n: 1 },
    { event: "PreToolUse", tool: "Edit", n: 2, supervisor: { action: "block", rule: "r1" } },
    { event: "PostToolUse", tool: "Edit", n: 3, supervisor: { action: "nudge", rule: "r2" } },
    { event: "PostToolUse", tool: "Edit", n: 4, supervisor: { action: "nudge", held: true } },
    { event: "Stop", n: 5, decision: "denied", gateVerdict: "FAIL" },
  ];

  before(async () => {
    fixture = await makeFixture({ claude: { solve: true, events, costUsd: 0.01 } });
    result = await runProfileBenchLive(fixture.options({}));
    reportText = readFileSync(fixture.outputPath, "utf8");
    report = JSON.parse(reportText) as Record<string, any>;
  });

  it("completes the run, scores the hidden oracle after Claude exits, and records reported usage", () => {
    assert.equal(result.stoppedReason, undefined);
    assert.ok(result.reportPath && same(result.reportPath, fixture.outputPath));
    assert.equal(result.runs.length, 1);
    const run = result.runs[0]!;
    assert.equal(run.taskId, TASK);
    assert.equal(run.edition, "notched/general-standard@1.1");
    assert.equal(run.profileId, "general");
    assert.equal(run.version, "1.1");
    assert.equal(run.intensityId, "standard");
    assert.equal(run.status, "COMPLETED");
    assert.equal(run.hiddenOracle, "PASS");
    assert.deepEqual(run.agent, { costStatus: "REPORTED", costUsd: 0.01, inputTokens: 120, outputTokens: 30 });
    assert.equal(report.schemaVersion, "notched.profile-bench-live-results/1");
    assert.equal(report.budget.spentOrReservedUsd, 0.01);
  });

  it("runs Claude in a fresh scratch copy with scratch Notched and Claude homes, then removes the scratch", () => {
    const [claude] = fixture.observations("claude");
    assert.ok(claude, "the stand-in Claude ran");
    const scratch = dirname(claude.cwd as string);
    assert.ok(same(dirname(scratch), privateTmp), "scratch lives in the temporary folder");
    assert.ok((scratch.split(/[\\/]/).pop() ?? "").startsWith(SCRATCH_PREFIX));
    assert.ok(!relInside(claude.cwd, REPO) && !relInside(claude.cwd, fixture.root), "the task copy is outside the repository");
    assert.ok(same(claude.notchedHome, join(scratch, "notched-home")));
    assert.ok(same(claude.claudeConfigDir, join(scratch, "claude-config")));
    assert.ok(same(dirname(claude.settingsPath), join(scratch, "claude-config")), "settings live in the scratch Claude config dir");
    // The starter, a Git baseline and a checks config are present; the hidden oracle is not visible while Claude works.
    assert.ok(claude.projectListing.includes("lib.cjs"));
    assert.ok(claude.projectListing.includes(".git"));
    assert.ok(claude.projectListing.includes("notched.config.json"));
    assert.equal(claude.hiddenOracleVisible, false);
    assert.equal(claude.projectListing.some((name: string) => name.includes("acceptance")), false);
    // The built hook, its built-in library and the candidate library are installed into the scratch Notched home.
    assert.deepEqual(claude.hookDirListing, ["library-builtin", "notched-hook.mjs"]);
    assert.ok(claude.libraryListing.length > 0 && claude.libraryListing.every((name: string) => name.endsWith(".json")));
    assert.deepEqual(scratchDirs(), [], "scratch is removed after the run");
  });

  it("writes the edition choice into the scratch home and preflights it there", () => {
    assert.equal(fixture.checks.length, 1);
    const [check] = fixture.checks;
    const [claude] = fixture.observations("claude");
    assert.ok(check && claude);
    assert.ok(same(check.projectRoot, claude.cwd));
    assert.ok(same(check.notchedHome ?? "", claude.notchedHome));
    assert.equal(check.choice.state, "ok");
    if (check.choice.state === "ok") {
      assert.equal(check.choice.source, "machine-project");
      assert.deepEqual({ ...check.choice.selection }, { profileId: "general", version: "1.1", intensityId: "standard" });
      assert.ok(relInside(check.choice.where.replace(/^.*\(/, "").replace(/\)$/, ""), claude.notchedHome), "the choice file is in the scratch home");
    }
    assert.ok(same(check.packagePath, join(fixture.root, "packages/profiles/library/general-1.1.json")));
    const [hook] = fixture.observations("hook");
    assert.ok(hook, "the installed scratch hook was asked");
    assert.deepEqual(hook.argv, ["--check-editions"]);
    assert.ok(same(hook.cwd, claude.cwd));
    assert.ok(same(hook.stdin.libraryDir, join(claude.notchedHome, "library")));
    assert.ok(same(hook.notchedHome, claude.notchedHome));
  });

  it("starts Claude restricted, with scratch hook settings and capped budgets", () => {
    const [claude] = fixture.observations("claude");
    assert.ok(claude);
    const args = claude.args as string[];
    const after = (flag: string) => args[args.indexOf(flag) + 1];
    assert.ok(args.includes("--restricted"));
    assert.ok(args.includes("--no-session-persistence"));
    assert.equal(after("--tools"), "Read,Write,Edit,Glob,Grep");
    assert.equal(after("--permission-mode"), "acceptEdits");
    assert.equal(after("--output-format"), "json");
    assert.equal(after("--max-budget-usd"), "0.025000", "Claude gets half of the per-run limit");
    const settings = claude.settings as { hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>; permissions: { deny: string[] } };
    const commands = Object.values(settings.hooks).flatMap((entries) => entries.flatMap((entry) => entry.hooks.map((hook) => hook.command)));
    assert.ok(commands.length >= 8);
    const scratchHook = join(claude.notchedHome, "hook", "notched-hook.mjs").replaceAll("\\", "/");
    for (const command of commands) {
      assert.ok(command.includes(`"${scratchHook}"`), `hook command uses the scratch hook: ${command}`);
      assert.equal(command.includes("\\"), false);
    }
    for (const denied of ["Bash", "PowerShell", "WebFetch", "WebSearch", "Task", "Read(//**/.env)", "Read(//**/.env.*)", "Write(//**/.env)", "Edit(//**/.env.*)"]) assert.ok(settings.permissions.deny.includes(denied), `denies ${denied}`);
    // Council gets half of the Notched half; each Supervisor call gets a share of the rest.
    assert.equal(claude.projectCouncil.marker, "fixture-council");
    assert.equal(claude.projectCouncil.budgets.maxCostUsd, 0.0125);
    assert.equal(claude.projectCouncil.budgets.maxTotalTokens, 1000);
    assert.equal(claude.projectSupervisor.budgets.maxCostUsd, 0.025 / (24 + 8) / 2);
    assert.equal(claude.projectSupervisor.budgets.maxOutputTokens, 100);
  });

  it("records every polled intervention as NOT_DETERMINABLE and reports precision as null", () => {
    const run = result.runs[0]!;
    assert.deepEqual(run.notched.interventions, [
      { type: "supervisor-block", justified: "NOT_DETERMINABLE" },
      { type: "supervisor-nudge", justified: "NOT_DETERMINABLE" },
      { type: "gate-block", justified: "NOT_DETERMINABLE" },
    ]);
    const cells = (result.summary?.cells ?? []) as Array<Record<string, unknown>>;
    assert.equal(cells.length, 1);
    assert.equal(cells[0]!.interventionCount, 3);
    assert.equal(cells[0]!.justifiedInterventions, 0);
    assert.equal(cells[0]!.indeterminateInterventions, 3);
    assert.equal(cells[0]!.interventionPrecision, null);
    assert.equal(cells[0]!.comparisonEligible, false);
  });

  it("keeps prompts, Claude output, environment values and local paths out of the report", () => {
    const prompt = readFileSync(join(REPO, "packages/bench/tasks", TASK, "prompt.md"), "utf8").trim();
    const oracle = readFileSync(join(REPO, "packages/bench/tasks", TASK, "hidden/acceptance.cjs"), "utf8");
    const oracleLine = oracle.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 25).sort((a, b) => b.length - a.length)[0]!;
    const forms = (path: string) => [path, JSON.stringify(path).slice(1, -1), path.replaceAll("\\", "/")];
    assert.equal(reportText.includes(SECRET), false, "environment secret");
    assert.equal(reportText.includes(prompt), false, "task prompt");
    assert.equal(reportText.includes(prompt.slice(0, 40)), false, "task prompt excerpt");
    assert.equal(reportText.includes("stderr leak"), false, "Claude stderr");
    assert.equal(reportText.includes("echo "), false, "Claude result text");
    assert.equal(reportText.includes(oracleLine), false, "hidden oracle source");
    for (const path of [...forms(base), ...forms(REPO)]) assert.equal(reportText.includes(path), false, `local path ${path}`);
    for (const value of Object.values(report.providerKeysAvailableFromProcess as Record<string, unknown>)) assert.equal(typeof value, "boolean");
    const allowed = new Set(["taskId", "edition", "profileId", "version", "editionId", "intensityId", "repetition", "status", "skipReason", "hiddenOracle", "wallTimeMs", "agent", "notched"]);
    for (const run of report.runs as Array<Record<string, unknown>>) for (const key of Object.keys(run)) assert.ok(allowed.has(key), `unexpected run field ${key}`);
    const edition = (report.editions as Array<Record<string, unknown>>)[0]!;
    assert.equal(Object.hasOwn(edition, "packagePath"), false);
    assert.equal(Object.hasOwn(edition, "entry"), false);
  });
});

describe("Profile bench live runner: preflight skips and spend limits", () => {
  it("records SKIPPED without starting Claude when the installed hook cannot run the edition", async () => {
    const fixture = await makeFixture({ hookRefuses: ["standard"] });
    const result = await runProfileBenchLive(fixture.options({}));
    assert.equal(result.runs.length, 1);
    assert.equal(result.runs[0]!.status, "SKIPPED");
    assert.equal(result.runs[0]!.hiddenOracle, "UNKNOWN");
    assert.match(result.runs[0]!.skipReason ?? "", /preflight/);
    assert.deepEqual(fixture.observations("claude"), []);
    assert.equal(fixture.observations("hook").length, 1);
    const cells = (result.summary?.cells ?? []) as Array<Record<string, unknown>>;
    assert.equal(cells[0]!.runs, 0, "a skipped edition is never counted as a run");
    assert.deepEqual(scratchDirs(), []);
  });

  it("records SKIPPED without starting Claude when the CLI Profile check refuses", async () => {
    const fixture = await makeFixture();
    const result = await runProfileBenchLive(fixture.options({ checkOk: false }));
    assert.equal(result.runs[0]!.status, "SKIPPED");
    assert.deepEqual(fixture.observations("claude"), []);
  });

  it("stops the matrix when provider-reported spend exceeds the per-run limit", async () => {
    const fixture = await makeFixture({ claude: { costUsd: 0.2 } });
    const result = await runProfileBenchLive(fixture.options({ editions: ["light", "standard"], totalBudgetUsd: 0.1 }));
    assert.equal(result.runs.length, 1);
    assert.match(result.stoppedReason ?? "", /exceeded the per-run limit/);
    assert.equal(fixture.observations("claude").length, 1, "the second run never started");
  });

  it("reserves the whole per-run limit when cost is not reported and stops before the budget runs out", async () => {
    const fixture = await makeFixture({ claude: { costUsd: null } });
    const result = await runProfileBenchLive(fixture.options({ editions: ["light", "standard", "strict"], estimatePerRunUsd: 0.02, runLimitUsd: 0.05, totalBudgetUsd: 0.1 }));
    assert.equal(result.runs.length, 2);
    assert.ok(result.runs.every((run) => run.agent.costStatus === "NOT_REPORTED" && run.agent.costUsd === undefined));
    assert.match(result.stoppedReason ?? "", /remaining runs were not started/);
    assert.equal(fixture.observations("claude").length, 2);
    const report = JSON.parse(readFileSync(fixture.outputPath, "utf8")) as { budget: { spentOrReservedUsd: number } };
    assert.equal(report.budget.spentOrReservedUsd, 0.1);
  });

  it("stops Claude at the tool-event safety limit and records an ERROR", async () => {
    const events = [1, 2, 3, 4].map((n) => ({ event: "PreToolUse", tool: "Read", n }));
    const fixture = await makeFixture({ claude: { events, hangMs: 20_000 } });
    const started = Date.now();
    const result = await runProfileBenchLive(fixture.options({ maxToolEvents: 2 }));
    assert.ok(Date.now() - started < 15_000, "the process was stopped, not waited out");
    assert.equal(result.runs[0]!.status, "ERROR");
    assert.match(result.runs[0]!.skipReason ?? "", /Tool-event safety limit \(2\)/);
  });

  it("removes its report and fails when the founder's Claude home changes during the run", async () => {
    const fixture = await makeFixture({ claude: { touchFounder: true } });
    try {
      await assert.rejects(runProfileBenchLive(fixture.options({})), /Founder Claude\/Notched home contents changed/);
      assert.equal(existsSync(fixture.outputPath), false);
      assert.deepEqual(scratchDirs(), []);
    } finally { rmSync(join(founderClaude, "changed-by-agent.txt"), { force: true }); }
  });
});

describe("Profile bench live runner: plain Claude Code as the comparison", () => {
  it("runs plain Claude with no Notched hooks, files or preflight, on the same task, tools and budget", async () => {
    const fixture = await makeFixture({ claude: { solve: true } });
    const result = await runProfileBenchLive(fixture.options({ editions: ["plain", "standard"] }));
    const plain = result.runs.find((run) => run.edition === "plain");
    assert.ok(plain);
    assert.equal(plain.status, "COMPLETED");
    assert.equal(plain.hiddenOracle, "PASS");
    assert.equal(plain.notched.followedEdition, false);
    assert.equal(fixture.checks.length, 1, "only the Notched edition is preflighted");
    const seen = fixture.observations("claude");
    const alone = seen.find((item) => item.settings.hooks === undefined);
    const withNotched = seen.find((item) => item.settings.hooks !== undefined);
    assert.ok(alone && withNotched, "one run without hooks and one with them");
    assert.deepEqual(alone.projectListing.filter((name: string) => name.includes("notched")), []);
    assert.deepEqual(alone.settings.permissions, withNotched.settings.permissions);
    const comparable = (args: string[]) => args.filter((_, index) => args[index - 1] !== "--settings");
    assert.deepEqual(comparable(alone.args), comparable(withNotched.args), "same prompt, tools and budget");
  });

  it("does not use a plain run in which Notched was active", async () => {
    const fixture = await makeFixture({ claude: { solve: true, events: [{ event: "PreToolUse", tool: "Edit", n: 1 }] } });
    const result = await runProfileBenchLive(fixture.options({ editions: ["plain"] }));
    assert.equal(result.runs[0]!.status, "ERROR");
    assert.equal(result.runs[0]!.hiddenOracle, "UNKNOWN");
    assert.match(result.runs[0]!.skipReason ?? "", /Notched ran during a plain run/);
  });

  it("compares an edition with plain only on runs that followed it, and only with three on each side", async () => {
    const { choices } = await loadProfileBenchEditions(REPO);
    const edition = choices.get("standard")!;
    const usage = { calls: 0, inputTokens: 0, outputTokens: 0, durationMs: 0, costUsd: 0.01, costStatus: "REPORTED" as const };
    const run = (selector: string, hiddenOracle: "PASS" | "FAIL", followedEdition: boolean): ProfileBenchLiveRun => ({ taskId: TASK, edition: selector, profileId: "", version: "", editionId: "", intensityId: "", repetition: 1, status: "COMPLETED", hiddenOracle, wallTimeMs: 100, agent: { costUsd: 0.1, costStatus: "REPORTED" }, notched: { followedEdition, runCount: 1, gateVerdicts: [], receiptCount: 0, council: usage, supervisorModel: usage, interventions: [] } });
    const plain = [run("plain", "PASS", false), run("plain", "FAIL", false), run("plain", "FAIL", false)];
    const good = [1, 2, 3].map(() => run(edition.selector, "PASS", true));
    const compare = (runs: ProfileBenchLiveRun[]) => (summarizeProfileBenchLive(runs, [PLAIN_ARM, edition], [TASK]).againstPlain as Array<Record<string, any>>)[0]!;

    const full = compare([...plain, ...good]);
    assert.equal(full.eligible, true);
    assert.ok(Math.abs(full.passRateDifference - 2 / 3) < 1e-9);
    assert.ok(Math.abs(full.notched.costUsd - 0.36) < 1e-9, "Notched's own model calls are part of its cost");

    const notFollowed = compare([...plain, good[0]!, good[1]!, run(edition.selector, "PASS", false)]);
    assert.equal(notFollowed.eligible, false);
    assert.equal(notFollowed.passRateDifference, null);
    assert.equal(notFollowed.notched.leftOut, 1);
    assert.equal(summarizeProfileBenchLive(good, [edition], [TASK]).againstPlain, undefined);
  });
});
