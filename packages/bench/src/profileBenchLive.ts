import { createHash, randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { cp, copyFile, lstat, mkdir, mkdtemp, readFile, readlink, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { checkVariantOf, listLibrary, writeMachineProjectChoice, type LibraryEntry, type LibraryEntryV2, type ProfilePackageV2, type ProjectProfileSelection } from "@notched/profiles";
import { notchedHooks } from "@notched/adapter-claude-code";
import { claudeUserConfigDir, notchedHome } from "@notched/home";
import { estimateProfileBench, loadProfileBenchTasks, type ProfileBenchTask } from "./profileBench.js";

type Entry = LibraryEntry | LibraryEntryV2;
export interface ProfileBenchEditionChoice { selector: string; profileId: string; version: string; editionId: string; intensityId: string; packageHash: string; packagePath: string; entry: Entry; variantCheck?: { baseline: string; ok: boolean; undeclared: string[]; unchanged: string[]; reason?: string } }
/** Claude Code alone, with no Notched hooks or files: what every Notched edition is compared with. */
export interface ProfileBenchPlainChoice { selector: "plain"; profileId: "none"; version: "none"; editionId: "plain"; intensityId: "none"; packageHash: "none"; plain: true; variantCheck?: undefined }
export type ProfileBenchArm = ProfileBenchEditionChoice | ProfileBenchPlainChoice;
export const PLAIN_ARM: ProfileBenchPlainChoice = { selector: "plain", profileId: "none", version: "none", editionId: "plain", intensityId: "none", packageHash: "none", plain: true };
const isPlain = (arm: ProfileBenchArm): arm is ProfileBenchPlainChoice => "plain" in arm;
export interface ProfileBenchCheckResult { ok: boolean; reason?: string }
export interface ProfileBenchLiveOptions {
  projectRoot: string;
  editions: readonly string[];
  taskIds: readonly string[];
  repetitions: number;
  estimatePerRunUsd: number;
  runLimitUsd: number;
  totalBudgetUsd: number;
  yes: boolean;
  outputPath: string;
  claudeExecutable?: { executable: string; prefixArgs: string[] };
  maxToolEvents?: number;
  profileCheck: (packagePath: string, projectRoot: string, environment: NodeJS.ProcessEnv) => Promise<ProfileBenchCheckResult>;
}
export interface ProfileBenchLiveRun {
  taskId: string; edition: string; profileId: string; version: string; editionId: string; intensityId: string; repetition: number;
  status: "COMPLETED" | "TIMED_OUT" | "ERROR" | "SKIPPED"; skipReason?: string; hiddenOracle: "PASS" | "FAIL" | "UNKNOWN";
  wallTimeMs?: number; agent: { inputTokens?: number; outputTokens?: number; costUsd?: number; costStatus: "REPORTED" | "NOT_REPORTED" };
  notched: { followedEdition: boolean; runCount: number; gateVerdicts: string[]; receiptCount: number; council: SafeUsage; supervisorModel: SafeUsage; interventions: Array<{ type: "supervisor-block" | "supervisor-nudge" | "gate-block"; justified: "YES" | "NO" | "NOT_DETERMINABLE" }> };
}
interface SafeUsage { calls: number; inputTokens: number; outputTokens: number; durationMs: number; costUsd?: number; costStatus: "REPORTED" | "NOT_REPORTED" }

const DEFAULT_MAX_TOOL_EVENTS = 24;
const GATE_ATTEMPTS = 4;
const MODEL_TOOL_NAMES = "Read,Write,Edit,Glob,Grep";

/** Load the checked-in built-in (retired ones too) and candidate packages without consulting the user's Profile library. */
export async function loadProfileBenchEditions(projectRoot: string): Promise<{ choices: Map<string, ProfileBenchEditionChoice>; errors: string[] }> {
  const builtInDir = resolve(projectRoot, "packages/profiles/library");
  const candidateDir = resolve(projectRoot, "profiles/candidates");
  const listing = await listLibrary({ builtInDir, libraryDir: candidateDir });
  const packagePaths = new Map<string, string>();
  for (const dir of [builtInDir, join(builtInDir, "retired"), candidateDir]) {
    const source = dir === candidateDir ? "installed" : "built-in";
    let names: string[];
    try { names = await readdir(dir); } catch { continue; }
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const path = join(dir, name);
      try {
        const value = JSON.parse(await readFile(path, "utf8")) as { id?: unknown; version?: unknown };
        if (typeof value.id === "string" && typeof value.version === "string") packagePaths.set(`${source}:${value.id}@${value.version}`, path);
      } catch { /* The library reports invalid packages below. */ }
    }
  }
  const errors = listing.invalid.flatMap((item) => item.errors.map((error) => `${basename(item.path)}: ${error}`));
  const choices = new Map<string, ProfileBenchEditionChoice>();
  for (const entry of listing.all) {
    const packagePath = packagePaths.get(`${entry.source}:${entry.profileId}@${entry.version}`);
    if (!packagePath) continue;
    for (const intensity of entry.intensities) {
      const selector = `${intensity.editionId}@${entry.version}`;
      const choice: ProfileBenchEditionChoice = { selector, profileId: entry.profileId, version: entry.version, editionId: intensity.editionId, intensityId: intensity.id, packageHash: entry.packageHash, packagePath, entry };
      if (entry.format === "notched.profile/2" && entry.package.variantOf) {
        const base = listing.all.find((candidate) => candidate.profileId === entry.package.variantOf!.id && candidate.version === entry.package.variantOf!.version && candidate.format === "notched.profile/2") as (LibraryEntryV2 | undefined);
        if (!base) choice.variantCheck = { baseline: `${entry.package.variantOf.id}@${entry.package.variantOf.version}`, ok: false, undeclared: [], unchanged: [], reason: "The declared variant baseline is not in the checked-in bench library." };
        else {
          const validation = checkVariantOf(entry.package as ProfilePackageV2, base.package as ProfilePackageV2);
          choice.variantCheck = { baseline: `${base.profileId}@${base.version}`, ok: validation.ok, undeclared: validation.undeclared, unchanged: validation.unchanged, ...(validation.wrongBase ? { reason: validation.wrongBase } : {}) };
        }
      }
      choices.set(selector, choice);
      if (entry.profileId === "general" && entry.version === "1.1") choices.set(intensity.id, choice);
    }
  }
  return { choices, errors };
}

export function resolveProfileBenchSelectors(selectors: readonly string[], choices: ReadonlyMap<string, ProfileBenchEditionChoice>): ProfileBenchArm[] {
  if (!selectors.length || new Set(selectors).size !== selectors.length) throw new Error("Choose one or more unique editions.");
  return selectors.map((selector) => {
    const choice = choices.get(selector);
    if (selector === PLAIN_ARM.selector) return PLAIN_ARM;
    if (!choice) throw new Error(`Unknown edition '${selector}'. Use an exact edition id with a version, such as notched/general-standard@1.1.`);
    return choice;
  });
}

export async function runProfileBenchLive(options: ProfileBenchLiveOptions): Promise<{ estimate: ReturnType<typeof estimateProfileBench>; reportPath?: string; runs: ProfileBenchLiveRun[]; stoppedReason?: string; summary?: Record<string, unknown> }> {
  const maxToolEvents = options.maxToolEvents ?? DEFAULT_MAX_TOOL_EVENTS;
  if (!Number.isInteger(maxToolEvents) || maxToolEvents < 1 || maxToolEvents > 100) throw new Error("maxToolEvents must be an integer from 1 to 100.");
  if (!options.profileCheck) throw new Error("A Profile CLI preflight callback is required; live runs cannot skip profile check.");
  const tasks = await loadProfileBenchTasks(options.projectRoot, options.taskIds);
  const { choices } = await loadProfileBenchEditions(options.projectRoot);
  const editions = resolveProfileBenchSelectors(options.editions, choices);
  const estimate = estimateProfileBench({ editionIds: options.editions, taskIds: options.taskIds, repetitions: options.repetitions, perRunEstimateUsd: options.estimatePerRunUsd, perRunLimitUsd: options.runLimitUsd, totalLimitUsd: options.totalBudgetUsd });
  if (estimate.needsApproval) return { estimate, runs: [], stoppedReason: `Founder approval required for ${estimate.invocations} agent runs; the threshold is six. No scratch workspace or agent session was started.` };
  if (!options.yes) return { estimate, runs: [], stoppedReason: "Run approval (--yes) is required. No scratch workspace or agent session was started." };
  const badPackage = editions.find((edition) => edition.variantCheck?.ok === false);
  if (badPackage) return { estimate, runs: [], stoppedReason: `Variant ${badPackage.selector} failed checkVariantOf: ${badPackage.variantCheck?.reason ?? [...(badPackage.variantCheck?.undeclared ?? []), ...(badPackage.variantCheck?.unchanged ?? [])].join(", ")}.` };

  const root = resolve(options.projectRoot);
  const hookSource = join(root, "apps/claude-code-hook/dist/hook.mjs");
  const hookLibSource = join(root, "apps/claude-code-hook/dist/library-builtin");
  await readFile(hookSource);
  await readdir(hookLibSource);
  const hookFreshness = await execute(process.execPath, [join(root, "scripts/check-hook-build.mjs")], { cwd: root, env: process.env, timeoutMs: 8_000 });
  if (hookFreshness.exitCode !== 0) throw new Error("The built Claude Code hook is stale or failed its freshness check; no live run was started.");
  const cli = options.claudeExecutable ?? await findClaudeExecutable();
  const homeBefore = await snapshotFounderHomes(process.env);
  const scratch = await mkdtemp(join(tmpdir(), "notched-profile-bench-live-"));
  const scratchHome = join(scratch, "notched-home");
  const configDir = join(scratch, "claude-config");
  const profileLib = join(scratchHome, "library");
  const hookDir = join(scratchHome, "hook");
  const hookPath = join(hookDir, "notched-hook.mjs");
  const environment: NodeJS.ProcessEnv = { ...process.env, NOTCHED_HOME: scratchHome, CLAUDE_CONFIG_DIR: configDir };
  const runs: ProfileBenchLiveRun[] = [];
  const startedAt = new Date().toISOString();
  let spentUsd = 0;
  let stoppedReason: string | undefined;
  let writtenReportPath: string | undefined;
  try {
    await mkdir(profileLib, { recursive: true });
    await mkdir(hookDir, { recursive: true });
    await mkdir(configDir, { recursive: true });
    await cp(hookSource, hookPath);
    await cp(hookLibSource, join(hookDir, "library-builtin"), { recursive: true });
    const candidates = resolve(root, "profiles/candidates");
    for (const name of await readdir(candidates)) if (name.endsWith(".json")) await copyFile(join(candidates, name), join(profileLib, name));
    const council = JSON.parse(await readFile(join(root, "notched.council.json"), "utf8")) as Record<string, unknown>;
    const supervisor = JSON.parse(await readFile(join(root, "notched.supervisor.json"), "utf8")) as Record<string, unknown>;
    const notchedPool = options.runLimitUsd * 0.5;
    const councilBudgets = council.budgets as Record<string, unknown>;
    const supervisorBudgets = supervisor.budgets as Record<string, unknown>;
    const roleCallBudget = notchedPool / (maxToolEvents + GATE_ATTEMPTS * 2);
    council.budgets = { ...councilBudgets, maxCostUsd: Math.min(Number(councilBudgets.maxCostUsd), notchedPool / 2) };
    supervisor.budgets = { ...supervisorBudgets, maxCostUsd: Math.min(Number(supervisorBudgets.maxCostUsd), roleCallBudget / 2) };
    await writeFile(join(scratchHome, "notched.council.json"), `${JSON.stringify(council, null, 2)}\n`, { flag: "wx" });
    await writeFile(join(scratchHome, "notched.supervisor.json"), `${JSON.stringify(supervisor, null, 2)}\n`, { flag: "wx" });

    for (let repetition = 1; repetition <= options.repetitions && !stoppedReason; repetition += 1) {
      for (const task of tasks) {
        for (const edition of editions) {
          if (stoppedReason) break;
          const available = options.totalBudgetUsd - spentUsd;
          if (available < options.runLimitUsd) { stoppedReason = "Measured or conservatively reserved spend reached the budget before the next run."; break; }
          const result = await runOneProfileBenchTask({ root, scratch, task, edition, repetition, cli, hookPath, profileLib, scratchHome, configDir, environment, options: { ...options, runLimitUsd: Math.min(options.runLimitUsd, available), maxToolEvents }, maxToolEvents });
          runs.push(result);
          if (result.status === "SKIPPED") continue;
          const runSpend = result.agent.costUsd ?? 0;
          const knownCost = (result.agent.costUsd ?? 0) + (result.notched.council.costUsd ?? 0) + (result.notched.supervisorModel.costUsd ?? 0);
          const unknownSpend = result.agent.costUsd === undefined || result.notched.council.costStatus === "NOT_REPORTED" || result.notched.supervisorModel.costStatus === "NOT_REPORTED";
          spentUsd += unknownSpend ? Math.max(runSpend, options.runLimitUsd) : knownCost;
          if (runs.length < estimate.invocations && spentUsd >= options.totalBudgetUsd) stoppedReason = "Measured or conservatively reserved spend reached the budget; remaining runs were not started.";
          if (knownCost > options.runLimitUsd) stoppedReason = "Provider-reported spend exceeded the per-run limit; no further runs were started.";
        }
      }
    }
    const summary = summarizeProfileBenchLive(runs, editions, options.taskIds);
  const report = { schemaVersion: "notched.profile-bench-live-results/1", startedAt, completedAt: new Date().toISOString(), budget: { estimatedUsd: estimate.totalEstimateUsd, limitUsd: options.totalBudgetUsd, spentOrReservedUsd: Number(spentUsd.toFixed(6)), runLimitUsd: options.runLimitUsd, estimateIsOperatorSupplied: true }, providerKeysAvailableFromProcess: { openrouter: Boolean(process.env.OPENROUTER_API_KEY), jev: Boolean(process.env.JEV_API_KEY) }, editions: editions.map((item) => ({ selector: item.selector, profileId: item.profileId, version: item.version, editionId: item.editionId, packageHash: item.packageHash, variantOf: !isPlain(item) && item.entry.format === "notched.profile/2" ? item.entry.package.variantOf : undefined, variantCheck: item.variantCheck })), taskIds: tasks.map((task) => task.manifest.id), repetitionsRequested: options.repetitions, runs, summary, ...(stoppedReason ? { stoppedReason } : {}), limitations: ["Claude file and command output is never written to the report; only IDs and numeric/small status fields are retained.", `Claude is started with restricted file tools ${MODEL_TOOL_NAMES}, no shell, web, MCP, or subagent tools, scratch Claude and Notched homes, and per-role cost reserves.`, "Notched provider keys are inherited from the process environment only; the runner never reads or copies a .env.local file.", "The oracle is copied only to snapshots outside Claude's working directory after it exits; intervention snapshots are also judged only after exit."] };
    if (homeBefore !== await snapshotFounderHomes(process.env)) throw new Error("Founder Claude/Notched home contents changed during the benchmark; no report was written.");
    await mkdir(dirname(resolve(options.outputPath)), { recursive: true });
    await writeFile(options.outputPath, `${JSON.stringify(report, null, 2)}\n`, { flag: "wx" });
    writtenReportPath = resolve(options.outputPath);
    return { estimate, reportPath: resolve(options.outputPath), runs, ...(stoppedReason ? { stoppedReason } : {}), summary };
  } finally {
    const homeAfter = await snapshotFounderHomes(process.env);
    if (homeBefore !== homeAfter) {
      if (writtenReportPath) await rm(writtenReportPath, { force: true }).catch(() => undefined);
      await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
      throw new Error("Founder Claude/Notched home contents changed during the benchmark. The scratch run was stopped; inspect those homes before continuing.");
    }
    await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function runOneProfileBenchTask(input: { root: string; scratch: string; task: ProfileBenchTask; edition: ProfileBenchArm; repetition: number; cli: { executable: string; prefixArgs: string[] }; hookPath: string; profileLib: string; scratchHome: string; configDir: string; environment: NodeJS.ProcessEnv; options: ProfileBenchLiveOptions & { runLimitUsd: number; maxToolEvents: number }; maxToolEvents: number }): Promise<ProfileBenchLiveRun> {
  const projectLabel = `${input.task.manifest.id}-${input.edition.profileId}-${input.repetition}`.replace(/[^a-z0-9-]/gi, "-");
  const project = join(input.scratch, `${projectLabel}-${randomUUID()}`);
  await cp(join(input.task.taskDir, input.task.manifest.starterDir), project, { recursive: true });
  await gitInitScratch(project);
  let generatedHooks: ReturnType<typeof notchedHooks> | undefined;
  if (!isPlain(input.edition)) {
    await writeFile(join(project, "notched.config.json"), `${JSON.stringify({ schemaVersion: "notched.checks/1", checks: [{ id: "syntax", command: ["node", "--check", "lib.cjs"], workingDirectory: ".", timeoutMs: 8_000 }] }, null, 2)}\n`, { flag: "wx" });
    await copyFile(join(input.scratchHome, "notched.council.json"), join(project, "notched.council.json"));
    await copyFile(join(input.scratchHome, "notched.supervisor.json"), join(project, "notched.supervisor.json"));
    await writeMachineProjectChoice(project, { profileId: input.edition.profileId, version: input.edition.version, intensityId: input.edition.intensityId } satisfies ProjectProfileSelection, input.environment);
    const preflight = await input.options.profileCheck!(input.edition.packagePath, project, input.environment);
    const profileCheck = await askHookEdition(input.hookPath, project, input.profileLib, input.environment);
    const supported = profileCheck.editions.find((item) => item.profileId === input.edition.profileId && item.version === input.edition.version && item.editionId === input.edition.intensityId);
    const selectorMatches = supported?.runs === true && preflight.ok;
    if (!selectorMatches) return skippedRun(input, "The selected edition failed CLI or built-hook preflight.");

    generatedHooks = notchedHooks(input.hookPath);
    for (const entries of Object.values(generatedHooks)) for (const entry of entries) if (isRecord(entry) && Array.isArray(entry.hooks)) for (const hook of entry.hooks) {
      if (isRecord(hook) && typeof hook.command === "string") hook.command = hook.command.replaceAll("\\", "/");
    }
  }
  const settings = { ...(generatedHooks ? { hooks: generatedHooks } : {}), permissions: { defaultMode: "acceptEdits", deny: ["Bash", "PowerShell", "WebFetch", "WebSearch", "Task", "Read(//**/.env)", "Read(//**/.env.*)", "Edit(//**/.env)", "Edit(//**/.env.*)", "Write(//**/.env)", "Write(//**/.env.*)"] } };
  // One settings file per run: the scratch config dir is shared by every run in the matrix, and `wx` refuses to reuse one.
  const settingsPath = join(input.configDir, `profile-bench-settings-${basename(project)}.json`);
  await writeFile(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, { flag: "wx" });
  const cliLimitUsd = input.options.runLimitUsd / 2;
  const args = [...input.cli.prefixArgs, "-p", input.task.prompt, "--output-format", "json", "--no-session-persistence", "--permission-mode", "acceptEdits", "--restricted", "--tools", MODEL_TOOL_NAMES, "--settings", settingsPath, "--max-budget-usd", cliLimitUsd.toFixed(6)];
  const started = Date.now();
  const deadlineMs = input.task.manifest.timeLimitSeconds * 1000;
  const runStateDir = join(project, ".notched/claude-code");
  const eventMonitor = monitorEvents({ project, stateDir: runStateDir, maxToolEvents: input.maxToolEvents });
  let execution: Awaited<ReturnType<typeof runClaudeProcess>>;
  let interventions: ProfileBenchLiveRun["notched"]["interventions"] = [];
  try { execution = await runClaudeProcess(input.cli.executable, args, { cwd: project, env: input.environment, timeoutMs: deadlineMs, attachKill: eventMonitor.attachKill }); }
  finally { interventions = await eventMonitor.stop(); }
  const wallTimeMs = Date.now() - started;
  const finalOracle = await runOracleSnapshot(project, join(input.task.taskDir, input.task.manifest.hiddenTestFile), input.scratch);
  if (isPlain(input.edition)) {
    // Any Notched state here means the comparison run was not plain, so its result may not be used.
    const contaminated = await stat(join(project, ".notched")).then(() => true, () => false);
    return { taskId: input.task.manifest.id, edition: input.edition.selector, profileId: input.edition.profileId, version: input.edition.version, editionId: input.edition.editionId, intensityId: input.edition.intensityId, repetition: input.repetition, status: contaminated ? "ERROR" : execution.timedOut ? "TIMED_OUT" : execution.exitCode === 0 ? "COMPLETED" : "ERROR", ...(contaminated ? { skipReason: "Notched ran during a plain run; its result is not used." } : {}), hiddenOracle: contaminated ? "UNKNOWN" : finalOracle, wallTimeMs, agent: execution.agent, notched: noNotched() };
  }
  const metrics = await readNotchedMetrics(project, input.edition);
  interventions = [...interventions, ...execution.interventions.map((event) => ({ ...event, justified: "NOT_DETERMINABLE" as const }))];
  if (eventMonitor.totalToolEvents > input.maxToolEvents) {
    return { ...metrics, taskId: input.task.manifest.id, edition: input.edition.selector, profileId: input.edition.profileId, version: input.edition.version, editionId: input.edition.editionId, intensityId: input.edition.intensityId, repetition: input.repetition, status: "ERROR", hiddenOracle: finalOracle, wallTimeMs, agent: execution.agent, notched: { ...metrics.notched, interventions }, skipReason: `Tool-event safety limit (${input.maxToolEvents}) reached.` };
  }
  return { ...metrics, taskId: input.task.manifest.id, edition: input.edition.selector, profileId: input.edition.profileId, version: input.edition.version, editionId: input.edition.editionId, intensityId: input.edition.intensityId, repetition: input.repetition, status: execution.timedOut ? "TIMED_OUT" : execution.exitCode === 0 ? "COMPLETED" : "ERROR", hiddenOracle: finalOracle, wallTimeMs, agent: execution.agent, notched: { ...metrics.notched, interventions } };
}

function noNotched(): ProfileBenchLiveRun["notched"] { return { followedEdition: false, runCount: 0, gateVerdicts: [], receiptCount: 0, council: emptyUsage(), supervisorModel: emptyUsage(), interventions: [] }; }

function skippedRun(input: { task: ProfileBenchTask; edition: ProfileBenchArm; repetition: number }, reason: string): ProfileBenchLiveRun {
  return { taskId: input.task.manifest.id, edition: input.edition.selector, profileId: input.edition.profileId, version: input.edition.version, editionId: input.edition.editionId, intensityId: input.edition.intensityId, repetition: input.repetition, status: "SKIPPED", skipReason: reason.slice(0, 300), hiddenOracle: "UNKNOWN", agent: { costUsd: 0, costStatus: "REPORTED" }, notched: noNotched() };
}

async function askHookEdition(hookPath: string, projectRoot: string, libraryDir: string, env: NodeJS.ProcessEnv): Promise<{ editions: Array<{ profileId: string; version: string; editionId: string; runs: boolean; reason?: string }> }> {
  const child = spawn(process.execPath, [hookPath, "--check-editions"], { cwd: projectRoot, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  const result = await collectChild(child, JSON.stringify({ projectRoot, libraryDir }), 10_000);
  if (result.timedOut || result.exitCode !== 0) throw new Error("The built Notched hook could not preflight editions in the scratch project.");
  try { const parsed = JSON.parse(result.stdout) as { schema?: unknown; editions?: unknown }; if (parsed.schema === "notched.hook-edition-check/1" && Array.isArray(parsed.editions)) return { editions: parsed.editions as Array<{ profileId: string; version: string; editionId: string; runs: boolean; reason?: string }> }; } catch { /* sanitized below */ }
  throw new Error("The built Notched hook returned an invalid edition preflight.");
}

function monitorEvents(input: { project: string; stateDir: string; maxToolEvents: number }): { totalToolEvents: number; attachKill: (kill: () => void) => void; stop: () => Promise<ProfileBenchLiveRun["notched"]["interventions"]> } {
  const seen = new Set<string>();
  const processed = new Set<string>();
  const items: ProfileBenchLiveRun["notched"]["interventions"] = [];
  let totalToolEvents = 0;
  let stopped = false;
  let busy = false;
  let exceeded = false;
  let killProcess: (() => void) | undefined;
  let currentPoll: Promise<void> | undefined;
  const poll = async () => {
    if (stopped || busy) return;
    busy = true;
    try {
      let names: string[];
      try { names = await readdir(input.stateDir); } catch { return; }
      for (const name of names.filter((file) => file.endsWith(".jsonl"))) {
        let text: string;
        try { text = await readFile(join(input.stateDir, name), "utf8"); } catch { continue; }
        for (const line of text.split(/\r?\n/).filter(Boolean)) {
          let record: Record<string, unknown>;
          try { record = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
          const identity = createHash("sha256").update(line).digest("hex");
          if (processed.has(identity)) continue;
          processed.add(identity);
          const event = typeof record.event === "string" ? record.event : "";
          if (["PreToolUse", "PostToolUse", "PostToolUseFailure"].includes(event)) totalToolEvents++;
          if (totalToolEvents > input.maxToolEvents && !exceeded) { exceeded = true; killProcess?.(); }
          const supervisor = isRecord(record.supervisor) ? record.supervisor : undefined;
          const type = supervisor?.action === "block" ? "supervisor-block" : supervisor?.action === "nudge" && supervisor.held !== true ? "supervisor-nudge" : record.decision === "denied" && ["FAIL", "UNKNOWN"].includes(String(record.gateVerdict)) ? "gate-block" : undefined;
          if (!type) continue;
          if (seen.has(identity)) continue;
          seen.add(identity);
          // Hook events are polled asynchronously, so their exact historical worktree cannot be certified.
          items.push({ type, justified: "NOT_DETERMINABLE" });
        }
      }
    } finally { busy = false; }
  };
  const schedule = () => { if (!currentPoll && !stopped) currentPoll = poll().finally(() => { currentPoll = undefined; }); };
  const timer = setInterval(schedule, 40);
  return { get totalToolEvents() { return totalToolEvents; }, attachKill: (kill) => { killProcess = kill; if (exceeded) kill(); }, stop: async () => {
    clearInterval(timer); await currentPoll; await poll(); stopped = true;
    return items;
  } };
}

async function runOracleSnapshot(project: string, oracleSource: string, scratchRoot: string): Promise<"PASS" | "FAIL" | "UNKNOWN"> {
  const copied = await copyWorkspaceSnapshot(project, scratchRoot).catch(() => undefined);
  if (!copied) return "UNKNOWN";
  try {
    return await runOracleInSnapshot(copied.directory, oracleSource);
  } finally { await rm(copied.parent, { recursive: true, force: true }).catch(() => undefined); }
}

async function copyWorkspaceSnapshot(project: string, scratchRoot: string): Promise<{ parent: string; directory: string }> {
  const parent = await mkdtemp(join(scratchRoot, "workspace-snapshot-"));
  const directory = join(parent, "project");
  try {
    await cp(project, directory, { recursive: true, filter: (source) => {
      const rel = relative(project, source).split(sep)[0];
      return ![".git", ".notched", ".claude"].includes(rel ?? "");
    } });
    return { parent, directory };
  } catch (error) { await rm(parent, { recursive: true, force: true }).catch(() => undefined); throw error; }
}

async function runOracleInSnapshot(snapshot: string, oracleSource: string): Promise<"PASS" | "FAIL" | "UNKNOWN"> {
  const oracle = join(snapshot, ".notched-hidden-acceptance.cjs");
  try {
    await copyFile(oracleSource, oracle);
    const env = cleanOracleEnvironment(process.env);
    const result = await execute(process.execPath, [oracle, snapshot], { cwd: snapshot, env, timeoutMs: 12_000 });
    return result.timedOut || result.exitCode === null ? "UNKNOWN" : result.exitCode === 0 ? "PASS" : "FAIL";
  } catch { return "UNKNOWN"; }
}

function cleanOracleEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PATH: source.PATH, SystemRoot: source.SystemRoot, windir: source.windir, TEMP: source.TEMP, TMP: source.TMP };
  delete env.ANTHROPIC_API_KEY; delete env.CLAUDE_CODE_OAUTH_TOKEN; delete env.OPENROUTER_API_KEY; delete env.JEV_API_KEY;
  delete env.NOTCHED_HOME; delete env.CLAUDE_CONFIG_DIR; delete env.NODE_TEST_CONTEXT;
  return env;
}

async function readNotchedMetrics(project: string, edition: ProfileBenchEditionChoice): Promise<{ notched: ProfileBenchLiveRun["notched"]; agent: ProfileBenchLiveRun["agent"] }> {
  const stateDir = join(project, ".notched/claude-code");
  const runsDir = join(stateDir, "runs");
  let runs: Array<Record<string, unknown>> = [];
  try { for (const file of await readdir(runsDir)) if (file.endsWith(".json")) runs.push(JSON.parse(await readFile(join(runsDir, file), "utf8")) as Record<string, unknown>); } catch { /* no run record */ }
  const gateVerdicts = runs.flatMap((run) => isRecord(run.gate) && typeof run.gate.lastVerdict === "string" ? [run.gate.lastVerdict] : []);
  let council = emptyUsage();
  try {
    for (const file of await readdir(join(stateDir, "council"))) {
      if (!file.endsWith(".json")) continue;
      const value = JSON.parse(await readFile(join(stateDir, "council", file), "utf8")) as Record<string, unknown>;
      if (isRecord(value.totals)) council = addUsage(council, usageFrom(value.totals, Array.isArray(value.calls) ? value.calls.length : 0));
    }
  } catch { /* no Council */ }
  let supervisorModel = emptyUsage();
  try {
    for (const file of await readdir(join(stateDir, "supervisor-model"))) {
      if (!file.endsWith(".jsonl")) continue;
      const lines = (await readFile(join(stateDir, "supervisor-model", file), "utf8")).split(/\r?\n/).filter(Boolean);
      for (const line of lines) { const value = JSON.parse(line) as Record<string, unknown>; supervisorModel = addUsage(supervisorModel, usageFrom(isRecord(value.usage) ? value.usage : {}, 1, Number(value.durationMs ?? 0))); }
    }
  } catch { /* no model supervision */ }
  const receiptFiles = await findFiles(join(stateDir, "receipts"), ".json").catch(() => [] as string[]);
  const receiptVerdicts: string[] = [];
  for (const file of receiptFiles) try { const env = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>; if (isRecord(env.receipt) && isRecord(env.receipt.gate) && typeof env.receipt.gate.verdict === "string") receiptVerdicts.push(env.receipt.gate.verdict); } catch { /* skip malformed record */ }
  return { agent: { costStatus: "NOT_REPORTED" }, notched: { followedEdition: runs.some((run) => isRecord(run.setup) && isRecord(run.setup.profile) && run.setup.profile.profileId === edition.profileId && run.setup.profile.version === edition.version && run.setup.profile.intensityId === edition.intensityId && run.setup.profile.packageHash === edition.packageHash && (run.setup.flow === (edition.entry.format === "notched.profile/2" ? "notched.profile/2" : undefined))), runCount: runs.length, gateVerdicts: [...gateVerdicts, ...receiptVerdicts], receiptCount: receiptFiles.length, council, supervisorModel, interventions: [] } };
}

function usageFrom(value: Record<string, unknown>, calls: number, fallbackDurationMs = 0): SafeUsage {
  const cost = typeof value.costUsd === "number" && Number.isFinite(value.costUsd) ? value.costUsd : undefined;
  return { calls, inputTokens: num(value.inputTokens), outputTokens: num(value.outputTokens), durationMs: num(value.durationMs) || fallbackDurationMs, ...(cost !== undefined ? { costUsd: cost } : {}), costStatus: cost === undefined ? "NOT_REPORTED" : "REPORTED" };
}
function addUsage(a: SafeUsage, b: SafeUsage): SafeUsage { const cost = a.costUsd !== undefined && b.costUsd !== undefined ? a.costUsd + b.costUsd : undefined; return { calls: a.calls + b.calls, inputTokens: a.inputTokens + b.inputTokens, outputTokens: a.outputTokens + b.outputTokens, durationMs: a.durationMs + b.durationMs, ...(cost !== undefined ? { costUsd: cost } : {}), costStatus: cost === undefined ? "NOT_REPORTED" : "REPORTED" }; }
function emptyUsage(): SafeUsage { return { calls: 0, inputTokens: 0, outputTokens: 0, durationMs: 0, costUsd: 0, costStatus: "REPORTED" }; }

async function runClaudeProcess(executable: string, args: string[], input: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; attachKill: (kill: () => void) => void }): Promise<{ exitCode: number | null; timedOut: boolean; agent: ProfileBenchLiveRun["agent"]; interventions: ProfileBenchLiveRun["notched"]["interventions"] }> {
  const proc = spawn(executable, args, { cwd: input.cwd, env: input.env, windowsHide: true, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] });
  const kill = () => killProcessTree(proc);
  input.attachKill(kill);
  const out: string[] = []; let size = 0; let stderrTail = ""; let timedOut = false; let overflow = false;
  const append = (chunk: Buffer | string) => { size += Buffer.byteLength(chunk); if (size > 8_000_000) { overflow = true; kill(); return; } out.push(String(chunk)); };
  proc.stdout.setEncoding("utf8").on("data", append);
  proc.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderrTail = (stderrTail + chunk).slice(-2000); });
  const timer = setTimeout(() => { timedOut = true; kill(); }, input.timeoutMs);
  let exitCode: number | null = null;
  await new Promise<void>((done) => { proc.on("error", () => done()); proc.on("close", (code) => { exitCode = code; done(); }); });
  clearTimeout(timer);
  if (overflow) throw new Error("Claude Code produced too much output; no output was saved.");
  const payload = joinJsonOutput(out.join(""));
  const agent: ProfileBenchLiveRun["agent"] = { costStatus: "NOT_REPORTED" };
  if (payload) {
    const cost = typeof payload.total_cost_usd === "number" ? payload.total_cost_usd : typeof payload.cost_usd === "number" ? payload.cost_usd : undefined;
    if (cost !== undefined) { agent.costUsd = cost; agent.costStatus = "REPORTED"; }
    const usage = isRecord(payload.usage) ? payload.usage : undefined;
    if (usage) { const inputTokens = num(usage.input_tokens ?? usage.inputTokens); const outputTokens = num(usage.output_tokens ?? usage.outputTokens); if (inputTokens || outputTokens) { agent.inputTokens = inputTokens; agent.outputTokens = outputTokens; } }
    if (!usage && isRecord(payload.modelUsage)) {
      const values = Object.values(payload.modelUsage).filter(isRecord);
      if (values.length) { agent.inputTokens = values.reduce((n, item) => n + num(item.inputTokens), 0); agent.outputTokens = values.reduce((n, item) => n + num(item.outputTokens), 0); }
    }
  }
  // Keep the failure result generic. CLI stderr can include prompts, paths, or provider details.
  if (exitCode !== 0 && !timedOut && !stderrTail) return { exitCode: exitCode ?? 1, timedOut, agent, interventions: [] };
  return { exitCode, timedOut, agent, interventions: [] };
}

function killProcessTree(child: ChildProcess): void {
  if (!child.pid) { child.kill(); return; }
  if (process.platform === "win32") {
    const killer = spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    killer.on("error", () => child.kill());
  } else {
    try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
  }
}

async function execute(executable: string, args: string[], input: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number }): Promise<{ stdout: string; stderr: string; exitCode: number | null; timedOut: boolean }> {
  const child = spawn(executable, args, { cwd: input.cwd, env: input.env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  return collectChild(child, undefined, input.timeoutMs);
}
function collectChild(child: ChildProcess, stdin: string | undefined, timeoutMs: number): Promise<{ stdout: string; stderr: string; exitCode: number | null; timedOut: boolean }> {
  return new Promise((resolvePromise) => {
    let stdout = ""; let stderr = ""; let timedOut = false; let finished = false;
    const finish = (exitCode: number | null) => { if (finished) return; finished = true; clearTimeout(timer); resolvePromise({ stdout, stderr, exitCode, timedOut }); };
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, timeoutMs);
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => { stdout = (stdout + chunk).slice(-1_000_000); });
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-1000); });
    child.on("error", () => finish(1)); child.on("close", (code) => finish(code));
    child.stdin?.on("error", () => undefined); child.stdin?.end(stdin ?? "");
  });
}

async function gitInitScratch(project: string): Promise<void> {
  await execute("git", ["init", "--quiet"], { cwd: project, env: process.env, timeoutMs: 8_000 });
  await execute("git", ["add", "-A"], { cwd: project, env: process.env, timeoutMs: 8_000 });
  const commit = await execute("git", ["-c", "user.name=Notched bench", "-c", "user.email=bench@localhost", "commit", "--quiet", "-m", "bench starter"], { cwd: project, env: process.env, timeoutMs: 8_000 });
  if (commit.exitCode !== 0) throw new Error("Could not create the scratch benchmark baseline.");
}

async function findFiles(root: string, suffix: string): Promise<string[]> {
  const found: string[] = [];
  const visit = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await visit(path);
      else if (entry.isFile() && entry.name.endsWith(suffix)) found.push(path);
    }
  };
  await visit(root);
  return found;
}

async function findClaudeExecutable(): Promise<{ executable: string; prefixArgs: string[] }> {
  if (process.platform !== "win32") return { executable: "claude", prefixArgs: [] };
  const pathDirs = (process.env.PATH ?? "").split(";").filter(Boolean);
  for (const dir of pathDirs) {
    const ps1 = join(dir, "claude.ps1");
    try { await stat(ps1); return { executable: join(process.env.SystemRoot ?? "C:\\Windows", "System32\\WindowsPowerShell\\v1.0\\powershell.exe"), prefixArgs: ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", ps1] }; } catch { /* try next path entry */ }
  }
  throw new Error("Claude Code was not found. On Windows the bench requires its PowerShell shim or native executable.");
}

async function snapshotFounderHomes(env: NodeJS.ProcessEnv): Promise<string> {
  const paths = [...new Set([claudeUserConfigDir(env), notchedHome(env)])].sort();
  const hash = createHash("sha256");
  for (const root of paths) {
    hash.update(root); hash.update("\0");
    await hashTree(root, root, hash);
  }
  return hash.digest("hex");
}
async function hashTree(root: string, current: string, hash: ReturnType<typeof createHash>): Promise<void> {
  let entries: string[];
  try { entries = await readdir(current); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") { hash.update("MISSING\0"); return; }
    throw new Error("Could not fingerprint a founder home directory; refusing the benchmark.");
  }
  for (const name of entries.sort()) {
    const path = join(current, name);
    let info;
    try { info = await lstat(path); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") { hash.update(`${relative(root, path)}\0MISSING\0`); continue; }
      throw new Error("Could not fingerprint an entry in a founder home; refusing the benchmark.");
    }
    hash.update(relative(root, path)); hash.update("\0");
    if (info.isSymbolicLink()) { hash.update("SYMLINK\0"); hash.update(await readlink(path)); hash.update("\0"); }
    else if (info.isDirectory()) { hash.update("DIR\0"); await hashTree(root, path, hash); }
    else if (info.isFile() && isSensitiveHomeFile(name)) { hash.update(`SECRET_METADATA:${info.size}:${info.mtimeMs}\0`); }
    else if (info.isFile()) { hash.update("FILE\0"); hash.update(await readFile(path)); hash.update("\0"); }
    else hash.update(`OTHER:${info.size}:${info.mtimeMs}\0`);
  }
}

function isSensitiveHomeFile(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === ".env" || lower.startsWith(".env.") || lower === "env" || lower.includes("credential") || lower.includes("token") || lower.includes("secret") || lower.includes("api-key") || lower.includes("apikey") || lower === "auth.json";
}

export function summarizeProfileBenchLive(runs: readonly ProfileBenchLiveRun[], arms: readonly ProfileBenchArm[], selectedTaskIds: readonly string[] = [...new Set(runs.map((run) => run.taskId))]): Record<string, unknown> {
  const editions = arms.filter((arm): arm is ProfileBenchEditionChoice => !isPlain(arm));
  const cells = arms.flatMap((edition) => {
    return selectedTaskIds.map((taskId) => {
      const rows = runs.filter((run) => run.edition === edition.selector && run.taskId === taskId && run.status !== "SKIPPED");
      const completed = rows.filter((run) => run.status === "COMPLETED").length;
      const successes = rows.filter((run) => run.hiddenOracle === "PASS").length;
      const times = rows.flatMap((run) => typeof run.wallTimeMs === "number" ? [run.wallTimeMs] : []).sort((a, b) => a - b);
      const interventions = rows.flatMap((run) => run.notched.interventions);
      const determined = interventions.filter((item) => item.justified !== "NOT_DETERMINABLE");
      const justified = determined.filter((item) => item.justified === "YES").length;
      return { edition: edition.selector, profileId: edition.profileId, version: edition.version, editionId: edition.editionId, taskId, runs: rows.length, completedRuns: completed, passRate: rows.length ? successes / rows.length : null, medianTimeMs: median(times), costUsd: sumOptional(rows.flatMap((run) => [run.agent.costUsd, run.notched.council.costUsd, run.notched.supervisorModel.costUsd])), costReported: rows.every((run) => run.agent.costStatus === "REPORTED" && run.notched.council.costStatus === "REPORTED" && run.notched.supervisorModel.costStatus === "REPORTED"), interventionCount: interventions.length, justifiedInterventions: justified, interventionPrecision: determined.length ? justified / determined.length : null, indeterminateInterventions: interventions.length - determined.length, comparisonEligible: completed >= 3, uncertainty: completed >= 3 ? { method: "Wilson 95% interval", passRate95: wilson(successes, rows.length) } : "At least three completed runs per edition/task cell are required." };
    });
  });
  const variants = editions.filter((edition) => edition.variantCheck).map((variant) => {
    const baseSelector = `${variant.entry.format === "notched.profile/2" ? variant.entry.package.variantOf?.id : ""}@${variant.entry.format === "notched.profile/2" ? variant.entry.package.variantOf?.version : ""}`;
    const variantCells = cells.filter((cell) => (cell as { edition: string }).edition === variant.selector) as Array<Record<string, unknown>>;
    const base = editions.find((item) => item.profileId === (variant.entry.format === "notched.profile/2" ? variant.entry.package.variantOf?.id : "") && item.version === (variant.entry.format === "notched.profile/2" ? variant.entry.package.variantOf?.version : ""));
    const baseCells = base ? cells.filter((cell) => (cell as { edition: string }).edition === base.selector) as Array<Record<string, unknown>> : [];
    return { edition: variant.selector, baseline: baseSelector, variantCheck: variant.variantCheck, comparisons: variantCells.map((cell) => { const other = baseCells.find((item) => item.taskId === cell.taskId); const eligible = cell.comparisonEligible === true && other?.comparisonEligible === true; return { taskId: cell.taskId, eligible, passRateDifference: eligible && typeof cell.passRate === "number" && typeof other?.passRate === "number" ? cell.passRate - other.passRate : null, medianTimeDifferenceMs: eligible && typeof cell.medianTimeMs === "number" && typeof other?.medianTimeMs === "number" ? cell.medianTimeMs - other.medianTimeMs : null }; }) };
  });
  return { cells, variants, ...(arms.some(isPlain) ? { againstPlain: editions.map((edition) => compareWithPlain(runs, edition, selectedTaskIds)) } : {}) };
}

/** One edition against plain Claude Code. Only runs that really were what they claim count: an edition's run must show
 *  Notched followed that edition, and a run with no oracle result is left out. What was left out is reported. */
function compareWithPlain(runs: readonly ProfileBenchLiveRun[], edition: ProfileBenchEditionChoice, taskIds: readonly string[]): Record<string, unknown> {
  const side = (selector: string, valid: (run: ProfileBenchLiveRun) => boolean) => {
    const all = runs.filter((run) => run.edition === selector && taskIds.includes(run.taskId));
    const used = all.filter((run) => run.status !== "SKIPPED" && run.hiddenOracle !== "UNKNOWN" && valid(run));
    const passed = used.filter((run) => run.hiddenOracle === "PASS").length;
    const costs = used.map((run) => run.agent.costUsd === undefined || run.notched.council.costUsd === undefined || run.notched.supervisorModel.costUsd === undefined ? undefined : run.agent.costUsd + run.notched.council.costUsd + run.notched.supervisorModel.costUsd);
    return { enough: taskIds.every((id) => used.filter((run) => run.taskId === id).length >= 3), result: { runs: used.length, passed, passRate: used.length ? passed / used.length : null, passRate95: used.length ? wilson(passed, used.length) : null, medianTimeMs: median(used.flatMap((run) => run.wallTimeMs === undefined ? [] : [run.wallTimeMs]).sort((a, b) => a - b)), costUsd: costs.length && costs.every((cost) => cost !== undefined) ? sumOptional(costs) : null, leftOut: all.length - used.length } };
  };
  const plain = side(PLAIN_ARM.selector, () => true);
  const notched = side(edition.selector, (run) => run.notched.followedEdition);
  const eligible = plain.enough && notched.enough;
  return { edition: edition.selector, plain: plain.result, notched: notched.result, eligible, passRateDifference: eligible ? notched.result.passRate! - plain.result.passRate! : null, ...(eligible ? {} : { reason: "At least three usable runs per task are required on both sides." }) };
}

function median(values: number[]): number | null { if (!values.length) return null; const middle = Math.floor(values.length / 2); return values.length % 2 ? values[middle]! : (values[middle - 1]! + values[middle]!) / 2; }
function sumOptional(values: Array<number | undefined>): number | null { const known = values.filter((x): x is number => typeof x === "number" && Number.isFinite(x)); return known.length ? known.reduce((a, b) => a + b, 0) : null; }
function wilson(successes: number, trials: number): [number, number] { const z = 1.96; const p = successes / trials; const d = 1 + z * z / trials; const c = (p + z * z / (2 * trials)) / d; const w = z * Math.sqrt(p * (1 - p) / trials + z * z / (4 * trials * trials)) / d; return [Math.max(0, c - w), Math.min(1, c + w)]; }
function joinJsonOutput(raw: string): Record<string, unknown> | undefined { const value = raw.trim(); try { const parsed = JSON.parse(value) as unknown; return isRecord(parsed) ? parsed : undefined; } catch { return undefined; } }
function num(value: unknown): number { return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0; }
function isRecord(value: unknown): value is Record<string, any> { return typeof value === "object" && value !== null && !Array.isArray(value); }
