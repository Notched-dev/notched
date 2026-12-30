import { readFile, writeFile } from "node:fs/promises";
import { describeCodexAdapter } from "@notched/adapter-codex";
import type { AdapterDescriptor } from "@notched/contracts";
import { evaluateGate, type GateEvaluationInput } from "@notched/verification";
import { completeLocalRun, evaluatePreflight, prepareLocalRun, type LocalRunReport } from "@notched/core";
import { clearMachineProjectChoice, listLibrary, PROJECT_PROFILE_FILE, readEditionChoice, projectProfileFileText, resolveProfileSelection, writeMachineDefaultChoice, writeMachineProjectChoice, validateProfilePackage, isProfilePackageV2, validateProfilePackageV2, type LibraryEntry, type ProfilePackage, type ProfileSelectionRequest } from "@notched/profiles";
import { applyModelSource, pickEdition, planModelSource, readModelSource } from "@notched/picker";
import { createLocalReceipt, receiptEnvelopeV2FromLocal, ed25519Verifier, receiptV2JsonSchema, verifyLocalReceipt, verifyReceiptV2, type LocalReceiptEnvelope } from "@notched/receipts";
import { councilContextLines, detectProjectFacts, loadCouncilConfig, plannerThinkingPath, readPlannerThinking, runCouncil, writePlannerThinking, type CouncilInput } from "@notched/council";
import { loadCases, loadBenchConfig, runBench, estimateCost, selectBenchConfiguration, writeBenchResults, loadProfileBenchTasks, verifyProfileBenchTasks, estimateProfileBench, loadProfileBenchEditions, resolveProfileBenchSelectors, runProfileBenchLive, planResearch, runResearch, researchTables, researchResultName, suiteName } from "@notched/bench";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { readProfileFileSnapshot, writeProfileFileIfUnchanged } from "./profilePick.js";
import { applyInstall, askInstalledHookEditions, cannotRunLine, notchedHooks, planInstall, readReplyStyle, replyStylePath, writeReplyStyle, readContextGuard, contextGuardPath, writeContextGuard, readPluginState, describeMistakes, readMistakes, setMistakeState, type ContextGuardLevel } from "@notched/adapter-claude-code";
import { editionInCurrentProfile, findEdition } from "./findEdition.js";
import { checkProfiles, describeProfileCheck } from "./profileCheck.js";
import { diagnose } from "./doctor.js";
import { statusLines } from "./status.js";
import { runResearchCaptureCommand } from "./researchCapture.js";
import { applyKindChange, describeSupervisorKinds, planKindChange, readSupervisorKinds } from "./models.js";
import { SUPERVISOR_CONFIG_FILE } from "@notched/supervisor";
import { inCommandWording, installationRoot } from "./installRoot.js";
import { notchedHome, notchedIsOn, powerLine, readSeenProjects, switchNotched } from "@notched/home";
import { editionNeeds } from "@notched/picker";

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, "utf8")) as T;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readCodexAdapterConfiguration(value: unknown): {
  version: string;
  runtimeVersion: string;
  observedCapabilities: string[];
} {
  if (!isRecord(value)) throw new TypeError("Codex adapter input must be a JSON object.");
  if (typeof value.version !== "string" || !value.version.trim()) throw new TypeError("Codex adapter version is required.");
  if (typeof value.runtimeVersion !== "string" || !value.runtimeVersion.trim()) {
    throw new TypeError("Codex runtimeVersion is required.");
  }
  if (!Array.isArray(value.observedCapabilities) || !value.observedCapabilities.every((item) => typeof item === "string" && item.trim())) {
    throw new TypeError("observedCapabilities must be an array of non-empty strings.");
  }
  return {
    version: value.version,
    runtimeVersion: value.runtimeVersion,
    observedCapabilities: value.observedCapabilities,
  };
}

/** The app modules a bench suite runs through: grounding for planning with grounding on, the hook's live supervisor. */
async function benchModules(suite: string, selected: import("@notched/bench").BenchRunConfiguration): Promise<Pick<import("@notched/bench").BenchDependencies, "grounding" | "liveSupervisor">> {
  const modules: Pick<import("@notched/bench").BenchDependencies, "grounding" | "liveSupervisor"> = {};
  const groundingModule = arg("--grounding-module") ?? (suite === "planning" && selected.grounding === "on" ? "apps/claude-code-hook/src/grounding.ts" : undefined);
  if (groundingModule) {
    const moduleValue = await import(pathToFileURL(resolve(groundingModule)).href) as { checkGrounding?: import("@notched/bench").BenchDependencies["grounding"] };
    if (typeof moduleValue.checkGrounding !== "function") throw new Error("--grounding-module must export checkGrounding.");
    modules.grounding = moduleValue.checkGrounding;
  }
  const liveModule = arg("--live-supervisor-module") ?? (suite === "live-supervision" ? "apps/claude-code-hook/src/supervise.ts" : undefined);
  if (liveModule) {
    const moduleValue = await import(pathToFileURL(resolve(liveModule)).href) as { superviseEvent?: (context: import("@notched/adapter-claude-code").SuperviseContext) => import("@notched/adapter-claude-code").SuperviseDecision | Promise<import("@notched/adapter-claude-code").SuperviseDecision> };
    if (typeof moduleValue.superviseEvent !== "function") throw new Error("--live-supervisor-module must export superviseEvent.");
    modules.liveSupervisor = moduleValue.superviseEvent;
  }
  if (suite === "live-supervision" && !modules.liveSupervisor) throw new Error("live-supervision requires --live-supervisor-module.");
  return modules;
}

async function main(): Promise<void> {
  const [area, command, action] = process.argv.slice(2);
  if (area === "bench" && command === "run") {
    const suitePath = arg("--suite");
    const configPath = arg("--config");
    const output = arg("--out");
    if (!suitePath || !configPath) throw new Error("bench run requires --suite and --config.");
    const cases = await loadCases(suitePath);
    if (cases.suite !== "live-supervision" && !process.argv.includes("--network")) throw new Error("Bench model runs require explicit --network opt-in.");
    const benchConfig = await loadBenchConfig(configPath);
    const selected = selectBenchConfiguration(benchConfig, arg("--configuration"));
    const requestedMax = arg("--max-cost") === undefined ? benchConfig.maxCostUsd : Number(arg("--max-cost"));
    if (!Number.isFinite(requestedMax) || requestedMax <= 0) throw new Error("--max-cost must be a positive USD amount.");
    const estimate = estimateCost(cases.suite, cases.cases.length, benchConfig);
    process.stdout.write(`Estimated maximum: $${estimate.toFixed(4)}; configured limit: $${Math.min(requestedMax, benchConfig.maxCostUsd).toFixed(4)}.\n`);
    if (estimate > Math.min(requestedMax, benchConfig.maxCostUsd)) throw new Error("Estimated run exceeds --max-cost or config limit; no provider calls were made.");
    const dependencies: import("@notched/bench").BenchDependencies = { projectRoot: process.cwd(), maxCostUsd: Math.min(requestedMax, benchConfig.maxCostUsd), ...(await benchModules(cases.suite, selected)) };
    const result = await runBench(cases, benchConfig, selected, dependencies);
    if ((result.usage.costUsd ?? 0) > Math.min(requestedMax, benchConfig.maxCostUsd)) throw new Error("Provider-reported cost exceeded the configured cap; result was not written.");
    if (output) { await mkdir(dirname(resolve(output)), { recursive: true }); await writeBenchResults(output, result); }
    process.stdout.write(`${JSON.stringify({ suite: result.suite, configurationId: result.configurationId, totalCases: result.totalCases, summary: result.summary, usage: result.usage, output: output ?? "stdout only" }, null, 2)}\n`);
    return;
  }
  // Research capture: keep chosen projects' full run evidence for a while, read it, and turn runs into bench cases.
  if (area === "research" && command !== undefined && ["capture", "captures", "show", "case", "purge"].includes(command)) {
    const words = process.argv.slice(4).filter((word, index, all) => !word.startsWith("--") && !(index > 0 && all[index - 1]!.startsWith("--") && !["--all", "--full"].includes(all[index - 1]!)));
    process.stdout.write(`${await runResearchCaptureCommand({ command, words, option: arg, flag: (name) => process.argv.includes(name), cwd: process.cwd() })}\n`);
    return;
  }
  // `notched research run`: every configuration against every suite, one shared cap, compared side by side. It never
  // writes Notched's live settings; switching to a winner stays the user's command.
  if (area === "research" && command === "run") {
    const configPath = arg("--config") ?? "notched.bench.json";
    const suitePaths = (arg("--suites") ?? "").split(",").map((item) => item.trim()).filter(Boolean);
    if (suitePaths.length === 0) throw new Error("research run requires --suites with one or more case files, comma-separated.");
    const cap = Number(arg("--cap-usd"));
    if (!Number.isFinite(cap) || cap <= 0) throw new Error("research run requires --cap-usd, a positive USD amount.");
    const benchConfig = await loadBenchConfig(configPath);
    const suites = await Promise.all(suitePaths.map(async (path) => ({ name: suiteName(path), file: await loadCases(path) })));
    const reps = arg("--reps") === undefined ? 1 : Number(arg("--reps"));
    const plan = planResearch(suites, benchConfig, arg("--configurations")?.split(",").map((item) => item.trim()).filter(Boolean), reps);
    process.stdout.write(`${plan.jobs.length} runs: ${suites.length} suite(s) x ${new Set(plan.jobs.map((job) => job.configuration.id)).size} configuration(s)${plan.reps > 1 ? ` x ${plan.reps} repeats` : ""}. Estimated maximum $${plan.estimateUsd.toFixed(4)}; cap $${cap.toFixed(4)}.\n`);
    const paid = suites.some((suite) => suite.file.suite !== "live-supervision");
    if (paid && !process.argv.includes("--network")) return void process.stdout.write("Nothing ran. Model calls cost money: run again with --network to start.\n");
    if (plan.estimateUsd > cap) process.stdout.write("The estimate is above the cap: runs after the cap is spent are skipped.\n");
    const out = arg("--out");
    if (out) await mkdir(resolve(out), { recursive: true });
    const run = await runResearch(plan, benchConfig, cap, async (job) => ({ projectRoot: process.cwd(), ...(await benchModules(job.suite.file.suite, job.configuration)) }), runBench, async (outcome, spent) => {
      process.stderr.write(`${outcome.job.suite.name} / ${outcome.job.configuration.id}${plan.reps > 1 ? ` #${outcome.job.rep}` : ""}: ${outcome.result ? "done" : outcome.skipped ? "skipped" : `failed: ${outcome.error}`}  ($${spent.toFixed(4)} of $${cap})\n`);
      if (out && outcome.result) await writeBenchResults(resolve(out, researchResultName(outcome.job, plan.reps)), outcome.result);
    });
    const tables = researchTables(run);
    if (out) await writeFile(resolve(out, "research.md"), `# Research run ${new Date().toISOString()}\n\nBench config: ${configPath}. Cap $${cap}; spent about $${run.spentUsd.toFixed(4)}.\n\n${tables}\n`, { flag: "wx" });
    process.stdout.write(`\n${tables}\n\nSpent about $${run.spentUsd.toFixed(4)} of the $${cap} cap.${out ? ` Results in ${resolve(out)}.` : ""}\nNothing in Notched's live settings changed. To switch, use \`notched models set\` or \`notched use\`.\n`);
    return;
  }
  if (area === "profile-bench" && command === "verify") {
    const taskIds = arg("--tasks")?.split(/[\s,]+/).map((id) => id.trim()).filter(Boolean);
    const result = await verifyProfileBenchTasks(process.cwd(), taskIds);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if (result.referencePassed !== result.total || result.starterFailed !== result.total) process.exitCode = 2;
    return;
  }
  if (area === "profile-bench" && (command === "estimate" || command === "run")) {
    const editions = (arg("--editions") ?? "light,standard").split(/[\s,]+/).map((id) => id.trim()).filter(Boolean);
    const selectedIds = arg("--tasks")?.split(/[\s,]+/).map((id) => id.trim()).filter(Boolean);
    const tasks = await loadProfileBenchTasks(process.cwd(), selectedIds);
    const estimatePerRun = Number(arg("--estimate-per-run"));
    const runLimit = Number(arg("--run-limit"));
    const totalLimit = Number(arg("--budget"));
    if (!arg("--estimate-per-run") || !arg("--run-limit") || !arg("--budget")) throw new Error("profile-bench estimate requires --estimate-per-run, --run-limit, and --budget (USD). These are explicit planning assumptions, not promised billing rates.");
    const repetitions = Number(arg("--runs") ?? "3");
    const estimate = estimateProfileBench({ editionIds: editions, taskIds: tasks.map((task) => task.manifest.id), repetitions, perRunEstimateUsd: estimatePerRun, perRunLimitUsd: runLimit, totalLimitUsd: totalLimit });
    const { choices } = await loadProfileBenchEditions(process.cwd());
    resolveProfileBenchSelectors(editions, choices);
    process.stdout.write(`${JSON.stringify({ ...estimate, estimatedMaximum: `$${estimate.totalEstimateUsd.toFixed(4)}`, perRunMaximum: `$${estimate.perRunLimitUsd.toFixed(4)}`, budget: `$${estimate.totalLimitUsd.toFixed(4)}`, taskKinds: Object.fromEntries([...new Set(tasks.map((task) => task.manifest.kind))].map((kind) => [kind, tasks.filter((task) => task.manifest.kind === kind).length])), liveRunnerImplemented: command === "run" }, null, 2)}\n`);
    if (estimate.needsApproval) {
      process.stdout.write(`Founder approval required: this matrix has ${estimate.invocations} agent runs (maximum 6 without approval). No agent sessions or scratch workspaces were started.\n`);
      return;
    }
    if (command === "estimate") return;
    if (!process.argv.includes("--yes")) {
      process.stdout.write("No Claude run started. Repeat with --yes to approve this displayed budget and run matrix.\n");
      return;
    }
    const result = await runProfileBenchLive({
      projectRoot: process.cwd(), editions, taskIds: tasks.map((task) => task.manifest.id), repetitions,
      estimatePerRunUsd: estimatePerRun, runLimitUsd: runLimit, totalBudgetUsd: totalLimit, yes: true,
      outputPath: resolve("docs/bench-results", `profile-bench-${Date.now()}.json`),
      ...(arg("--max-tool-events") ? { maxToolEvents: Number(arg("--max-tool-events")) } : {}),
      profileCheck: async (packagePath, projectRoot, environment) => {
        const selected = await readEditionChoice(projectRoot, environment);
        if (selected.state !== "ok") return { ok: false, reason: "The scratch project's Profile choice did not validate." };
        const result = await checkProfiles(packagePath, projectRoot);
        const profile = result.packages.find((item) => item.profileId === selected.selection.profileId && item.version === selected.selection.version);
        // The choice stores the short edition id (`standard`); editionId is the full one.
        const edition = profile?.editions.find((item) => item.intensityId === selected.selection.intensityId);
        // A live run needs the edition to run here now: a setup gap (needs-setup) is not enough.
        if (edition?.state === "runs") return { ok: true };
        return { ok: false, reason: edition?.reason ?? edition?.setupNote ?? "The CLI Profile preflight could not confirm this exact Profile and notch." };
      },
    });
    process.stdout.write(`${JSON.stringify({ reportPath: result.reportPath ?? null, stoppedReason: result.stoppedReason ?? null, summary: result.summary ?? null, runs: result.runs.map((run) => ({ taskId: run.taskId, edition: run.edition, repetition: run.repetition, status: run.status, hiddenOracle: run.hiddenOracle, wallTimeMs: run.wallTimeMs, agentCostUsd: run.agent.costUsd ?? null, notchedCostUsd: run.notched.council.costUsd === undefined || run.notched.supervisorModel.costUsd === undefined ? null : run.notched.council.costUsd + run.notched.supervisorModel.costUsd })) }, null, 2)}\n`);
    return;
  }
  if (area === "council" && command === "run") {
    const inputPath = arg("--input");
    if (!inputPath) throw new Error("--input is required.");
    const input: unknown = await readJson(inputPath);
    if (!isRecord(input) || Object.keys(input).some((key) => !["prompt", "context"].includes(key)) || typeof input.prompt !== "string" || (input.context !== undefined && typeof input.context !== "string")) {
      throw new TypeError("Council input must contain a prompt string and optional context string only.");
    }
    const config = await loadCouncilConfig(process.cwd());
    const project = detectProjectFacts(process.cwd());
    const result = await runCouncil({ prompt: input.prompt as string, ...(typeof input.context === "string" ? { context: input.context } : {}), ...(project ? { project } : {}) }, process.cwd(), { config });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    for (const line of councilContextLines(result)) process.stdout.write(`${line}\n`);
    if (result.status === "SKIPPED" || result.status === "UNKNOWN") process.exitCode = 2;
    return;
  }
  if (area === "adapter" && command === "codex" && action === "describe") {
    const inputPath = arg("--input");
    if (!inputPath) throw new Error("--input is required.");
    const configuration = readCodexAdapterConfiguration(await readJson<unknown>(inputPath));
    const descriptor = describeCodexAdapter(configuration);
    process.stdout.write(`${JSON.stringify(descriptor, null, 2)}\n`);
    return;
  }
  if (area === "receipt" && command === "create") {
    const inputPath = arg("--input");
    const outputPath = arg("--out");
    if (!inputPath || !outputPath) throw new Error("Both --input and --out are required.");
    // Validated with the 1.x rules for caller receipts, written as receipt 2.0.
    const result = receiptEnvelopeV2FromLocal(createLocalReceipt(await readJson(inputPath)).receipt);
    await writeFile(outputPath, `${JSON.stringify(result, null, 2)}\n`, { flag: "wx" });
    process.stdout.write(
      `Created receipt ${result.receipt.schemaVersion} for run ${result.receipt.run.id}\n${result.integrity.digest}\nGate verdict: ${result.receipt.gate.verdict} (caller-supplied; not recomputed by Core)\nSignatures: none\n`,
    );
    return;
  }

  if (area === "local" && command === "complete") {
    const inputPath = arg("--input");
    const outputPath = arg("--out");
    if (!inputPath || !outputPath) throw new Error("Both --input and --out are required.");
    const input = await readJson<{
      profile: ProfilePackage;
      selection: ProfileSelectionRequest;
      adapter: AdapterDescriptor;
      flowId?: string;
      runId?: string;
      startedAt?: string;
      report: LocalRunReport;
    }>(inputPath);
    const prepared = prepareLocalRun({
      profile: input.profile,
      selection: input.selection,
      adapter: input.adapter,
      ...(input.flowId ? { flowId: input.flowId } : {}),
      ...(input.runId ? { runId: input.runId } : {}),
      ...(input.startedAt ? { startedAt: input.startedAt } : {}),
    });
    if (!prepared.ready) {
      process.stdout.write(`${JSON.stringify(prepared.preflight, null, 2)}\n`);
      process.exitCode = 2;
      return;
    }
    const envelope = receiptEnvelopeV2FromLocal((await completeLocalRun(prepared, input.report, process.cwd())).receipt);
    await writeFile(outputPath, `${JSON.stringify(envelope, null, 2)}\n`, { flag: "wx" });
    process.stdout.write(`Created receipt ${envelope.receipt.schemaVersion} for run ${envelope.receipt.run.id}\n${envelope.integrity.digest}\nGate verdict: ${envelope.receipt.gate.verdict}\nChecks: ${envelope.receipt.verification.map((item) => `${item.id}=${item.status}`).join(", ")}\nSignatures: none\n`);
    if (envelope.receipt.gate.verdict !== "PASS") process.exitCode = 2;
    return;
  }

  // The receipt 2 format as JSON Schema, generated from the same spec the validator uses.
  if (area === "receipt" && command === "schema") {
    const out = arg("--out");
    const text = `${JSON.stringify(receiptV2JsonSchema(), null, 2)}\n`;
    if (out) await writeFile(resolve(out), text);
    else process.stdout.write(text);
    return;
  }
  if (area === "receipt" && command === "verify") {
    const inputPath = arg("--input");
    if (!inputPath) throw new Error("--input is required.");
    const envelope = await readJson<LocalReceiptEnvelope>(inputPath);
    if ((envelope as { format?: unknown }).format === "notched.receipt/2") {
      // --keys: a JSON file of { "<keyId>": "<PEM public key>" } to check signatures with. Unknown keys are not-checked.
      const keysPath = arg("--keys");
      const verifier = keysPath ? ed25519Verifier(await readJson<Record<string, string>>(keysPath)) : undefined;
      const v2 = await verifyReceiptV2(envelope, verifier ? { verifySignature: verifier } : {});
      process.stdout.write(`${v2.valid ? "VALID" : "INVALID"} (receipt ${v2.schemaVersion ?? "?"}, understood: ${v2.understood}, verdict as read here: ${v2.verdictForReader}): ${v2.reason}\n`);
      for (const signature of v2.signatures) process.stdout.write(`Signature by ${signature.issuer.kind} ${signature.issuer.id} (key ${signature.keyId}, says ${signature.signedAt}): ${signature.result}\n`);
      if (v2.notUnderstood.length > 0) process.stdout.write(`Not understood by this version: ${v2.notUnderstood.join("; ")}\n`);
      if (!v2.valid) process.exitCode = 2;
      return;
    }
    const result = verifyLocalReceipt(envelope);
    process.stdout.write(`${result.valid ? "VALID" : "INVALID"}: ${result.reason}\n`);
    if (result.evidenceProvenance) process.stdout.write(`Evidence provenance: ${JSON.stringify(result.evidenceProvenance)}\n`);
    if (!result.valid) process.exitCode = 2;
    return;
  }

  // `notched doctor`: what Notched will do in this project and why. Never prints keys.
  // `notched mistakes [confirm|reject <id>]`: what agents said Notched got wrong, on this computer.
  if (area === "mistakes") {
    if (command === undefined) {
      process.stdout.write(`${describeMistakes(await readMistakes()).join("\n")}\n`);
      return;
    }
    const id = process.argv[4];
    if ((command !== "confirm" && command !== "reject") || !id) throw new Error("Use: notched mistakes [confirm <id> | reject <id>]");
    const state = command === "confirm" ? "confirmed" : "rejected";
    if (!(await setMistakeState(id, state))) throw new Error(`No recorded mistake has the id '${id}'. See: notched mistakes`);
    process.stdout.write(`${id} is now ${state}.\n`);
    return;
  }

  if (area === "doctor") {
    const projectRoot = resolve(arg("--project") ?? process.cwd());
    const marks = { ok: "ok  ", warn: "note", problem: "FIX " } as const;
    process.stdout.write(`Notched in ${projectRoot}:\n`);
    const lines = await diagnose(projectRoot);
    for (const line of lines) process.stdout.write(`${marks[line.level]} ${line.text}\n`);
    if (lines.some((line) => line.level === "problem")) process.exitCode = 1;
    return;
  }

  // `notched status [--plugin]`: edition, key and connection in a few lines (the plugin's /notched shows this).
  if (area === "status") {
    const lines = await statusLines(resolve(arg("--project") ?? process.cwd()), { plugin: process.argv.includes("--plugin") });
    process.stdout.write(`${lines.join("\n")}\n`);
    return;
  }

  // `notched replies [concise|normal]`: ask the agent for concise replies at each new session, /clear or compaction.
  if (area === "replies") {
    if (command === undefined) {
      const style = await readReplyStyle();
      process.stdout.write(`Replies: ${style}${style === "concise" ? " (Notched asks the agent for concise replies when a session starts, is cleared or is compacted)" : ""}. File: ${replyStylePath()}\nChange it with: notched replies concise | notched replies normal\n`);
      return;
    }
    if (command !== "concise" && command !== "normal") throw new Error("Use: notched replies [concise|normal]");
    const path = await writeReplyStyle(command);
    process.stdout.write(`Replies: ${command}. Saved in ${path}. It applies from the next new session, /clear or compaction.\n`);
    return;
  }

  // `notched off` and `notched on`: the switch for this whole machine, the same one as in Desktop.
  if (area === "off" || area === "on") {
    if (command !== undefined) throw new Error(`Use: notched ${area}. It switches Notched ${area} for every project on this computer.`);
    await switchNotched(area === "on");
    process.stdout.write(`${powerLine(await notchedIsOn())}${area === "off" ? " Switch it on with: notched on" : ""}\n`);
    return;
  }

  // `notched thinking [low|normal]`: how long Council's planning members think, on this machine (see council/thinking.ts).
  if (area === "thinking") {
    if (command === undefined) {
      process.stdout.write(`Planner thinking: ${await readPlannerThinking()}. File: ${plannerThinkingPath()}\nChange it with: notched thinking low | normal\n`);
      return;
    }
    if (command !== "low" && command !== "normal") throw new Error("Use: notched thinking [low|normal]");
    const path = await writePlannerThinking(command);
    process.stdout.write(`Planner thinking: ${command}. Saved in ${path}. It applies from the next prompt, to planning models called through OpenRouter.\n`);
    return;
  }

  // `notched context-guard [off|normal|strict]`: forks and idle prompts in a large context (see contextGuard.ts).
  if (area === "context-guard") {
    const describeLevel: Record<ContextGuardLevel, string> = {
      off: "Notched does not check forks or idle prompts",
      normal: "a fork in a context over 150k tokens is stopped once with the reason, and after an idle hour in such a context you are told that /clear is cheapest now",
      strict: "as normal, and a prompt after an idle hour in a context over 150k tokens is stopped once; send it again to continue, or /clear first",
    };
    if (command === undefined) {
      const level = await readContextGuard();
      process.stdout.write(`Context guard: ${level} (${describeLevel[level]}). File: ${contextGuardPath()}\nChange it with: notched context-guard off | normal | strict\n`);
      return;
    }
    if (command !== "off" && command !== "normal" && command !== "strict") throw new Error("Use: notched context-guard [off|normal|strict]");
    const path = await writeContextGuard(command);
    process.stdout.write(`Context guard: ${command} (${describeLevel[command]}). Saved in ${path}. It applies from the next prompt.\n`);
    return;
  }

  // `notched models`: what each model kind means for a Profile's review; `set`/`clear` change it, writing only with --yes.
  if (area === "models") {
    const projectRoot = resolve(arg("--project") ?? process.cwd());
    if (!command || command.startsWith("--")) {
      const source = await readModelSource(projectRoot);
      if (source.source !== "none") process.stdout.write(`Models run on: ${source.label}${source.decidedBy === "project" ? " (this project's own settings files)" : ""}. Switch with \`notched models use own|hosted\`.\n`);
      for (const fix of source.fixes) process.stdout.write(`  Missing for ${fix.users.join(" and ")}: ${fix.kind === "hosted" ? "a Notched Hosted account (sign in in Notched Desktop, Account)" : `${fix.variables.join(" and ")} (${fix.action} in Notched Desktop, Settings)`}\n`);
      const view = await readSupervisorKinds(projectRoot);
      if (!view) return void process.stdout.write(inCommandWording(`No ${SUPERVISOR_CONFIG_FILE} here or on this machine. Run \`pnpm notched install\` first.\n`));
      for (const line of describeSupervisorKinds(view)) process.stdout.write(`${line}\n`);
      return;
    }
    // `notched models use own|hosted`: every Profile's Council and Supervisor on your own keys or on Notched Hosted.
    if (command === "use") {
      const target = process.argv[4];
      if (target !== "own" && target !== "hosted") throw new Error(inCommandWording("Usage: pnpm notched models use <own|hosted> [--yes]"));
      const now = await readModelSource(projectRoot);
      const plan = await planModelSource(target, { projectRoot });
      process.stdout.write(`Models run on ${target === "hosted" ? "Notched Hosted" : "your own keys"} for every Profile on this machine:\n`);
      for (const change of plan.changes) process.stdout.write(`  ${change}\n`);
      if (now.decidedBy === "project") process.stdout.write(`  This project has its own settings files, so it stays on ${now.label}.\n`);
      for (const fix of plan.fixes) {
        process.stdout.write(fix.kind === "hosted"
          ? `  Still needed: a Notched Hosted account. Sign in in Notched Desktop (Account), or make a token on notched.dev (Account) and add ${fix.variables.map((name) => `${name}=...`).join(" and ")} to ~/.notched/.env.local.\n`
          : `  Still needed for ${fix.users.join(" and ")}: ${fix.variables.join(" and ")} (add to ~/.notched/.env.local, or ${fix.action} in Notched Desktop, Settings).\n`);
      }
      if (!process.argv.includes("--yes")) return void process.stdout.write("Nothing written. Run again with --yes to apply.\n");
      for (const line of await applyModelSource(plan)) process.stdout.write(`${line}\n`);
      process.stdout.write("Applies from the next prompt.\n");
      return;
    }
    if (command !== "set" && command !== "clear") throw new Error(inCommandWording("Usage: pnpm notched models [--project <dir>] | pnpm notched models use <own|hosted> [--yes] | pnpm notched models set <fast|balanced|strong> <model id> [--yes] | pnpm notched models clear <kind> [--yes]"));
    const kind = process.argv[4];
    const model = command === "set" ? process.argv[5] : undefined;
    if (!kind || (command === "set" && (!model || model.startsWith("--")))) throw new Error(inCommandWording("Usage: pnpm notched models set <fast|balanced|strong> <model id> [--yes]"));
    const change = await planKindChange(projectRoot, kind, model);
    process.stdout.write(`${change.path}: ${change.kind} ${change.before ?? "(not set)"} -> ${change.after ?? "(not set; the Supervisor's own model)"}\n`);
    if (!process.argv.includes("--yes")) return void process.stdout.write("Nothing written. Run again with --yes to apply.\n");
    await applyKindChange(change);
    process.stdout.write("Written. Applies from the next review; nothing needs a restart.\n");
    return;
  }

  // `notched projects`: where Notched has run on this machine, and the edition each project follows.
  if (area === "projects") {
    const seen = await readSeenProjects();
    if (seen.length === 0) return void process.stdout.write("Notched has not run in any project on this machine yet (or it ran before projects were recorded).\n");
    const library = await listLibrary();
    for (const project of seen) {
      const choice = await readEditionChoice(project.path);
      let edition = "no Profile (the hook's own flags decide)";
      if (choice.state === "invalid") edition = `invalid choice in ${choice.where}`;
      if (choice.state === "ok") {
        const entry = library.all.find((item) => item.profileId === choice.selection.profileId && item.version === choice.selection.version);
        const name = entry?.intensities.find((item) => item.id === choice.selection.intensityId)?.editionName ?? `${choice.selection.profileId}@${choice.selection.version} ${choice.selection.intensityId} (not in the library)`;
        const from = choice.source === "project" ? "the project's own file" : choice.source === "machine-project" ? "chosen for this project" : "machine default";
        edition = `${name} (${from})`;
      }
      if (!existsSync(project.path)) {
        process.stdout.write(`${project.path}\n  last run ${project.lastRunAt} · folder no longer exists\n`);
        continue;
      }
      process.stdout.write(`${project.path}\n  last run ${project.lastRunAt} · ${edition}\n`);
    }
    return;
  }

  // `notched install`: once per machine. Shows the plan; writes only with --yes. `--remove` takes Notched's hooks out.
  if (area === "install") {
    const remove = process.argv.includes("--remove");
    const plan = await planInstall({ remove, projectRoot: resolve(arg("--project") ?? process.cwd()), repoRoot: installationRoot() });
    const changesSettings = plan.settingsAfter !== plan.settingsBefore;
    process.stdout.write(remove ? "Remove Notched from this machine's Claude Code settings:\n" : "Set up Notched once for this machine:\n");
    process.stdout.write(`- ${plan.settingsPath}: ${changesSettings ? (remove ? `remove ${plan.replacedEntries} Notched hook entries` : `${plan.replacedEntries > 0 ? `replace ${plan.replacedEntries} earlier Notched hook entries with` : "add"} Notched's hooks for every project (other settings and hooks are kept)`) : "no change"}\n`);
    if (!remove) {
      process.stdout.write("Built Node hook commands (preview):\n");
      for (const [event, entries] of Object.entries(notchedHooks())) {
        const command = (entries[0] as { hooks: Array<{ command: string }> }).hooks[0]!.command;
        process.stdout.write(`  ${event}: ${command}\n`);
      }
    }
    for (const file of plan.machineFiles) process.stdout.write(`- ${file.path}: ${file.action === "keep" ? "already there, kept" : file.from ? `create from ${file.from}` : `create (default Profile: General${file.edition ? ` ${file.edition.version}` : ""} · Notch 2)`}\n`);
    if (plan.hookCopy) process.stdout.write(`- ${plan.hookCopy.to}: copy the built hook from ${plan.hookCopy.from} (what runs in your projects; a newer Notched changes it only when you run install again)\n`);
    for (const warning of plan.duplicateWarnings) process.stdout.write(`! ${warning}\n`);
    if (!remove) process.stdout.write(inCommandWording("Once you add a key, Notched sends prompts (and, at Notch 3, diffs and check output) from every project you open to the model providers in these settings. `pnpm notched doctor` in a project shows exactly what goes where. Notched stays out of sessions opened in your home folder itself or at a drive root.\n"));
    if (!process.argv.includes("--yes")) {
      process.stdout.write("Nothing written. Run again with --yes to apply.\n");
      return;
    }
    for (const line of await applyInstall(plan)) process.stdout.write(`${line}\n`);
    if (!remove) {
      process.stdout.write("Next: put the key for the model provider your Council and Supervisor settings use in ~/.notched/.env.local (OpenRouter by default: OPENROUTER_API_KEY=...; Anthropic, OpenAI, Gemini, Jev and any OpenAI-compatible address work too, and `notched doctor` names the one needed). Notched never writes or prints keys. Claude Code picks up the hooks in new sessions.\n");
    }
    return;
  }

  // `notched use <edition>`: this machine's edition for a project, kept in ~/.notched, so the project is not touched.
  if (area === "use") {
    const projectRoot = resolve(arg("--project") ?? process.cwd());
    const confirm = process.argv.includes("--yes");
    if (process.argv.includes("--clear")) {
      process.stdout.write(`${projectRoot} will follow this machine's default Profile again (its choice in ~/.notched is removed).\n`);
      if (!confirm) return void process.stdout.write("Nothing written. Run again with --yes to apply.\n");
      process.stdout.write((await clearMachineProjectChoice(projectRoot)) ? "Removed. Applies from the next prompt.\n" : "This project had no machine choice; nothing changed.\n");
      return;
    }
    const library = await listLibrary();
    const current = await readEditionChoice(projectRoot);
    // `--edition <id>`: another edition of the Profile this project already follows (the plugin's /notched:strict).
    const editionKind = arg("--edition");
    let editionArg = command;
    if (editionKind) {
      const target = editionInCurrentProfile(library.all, current.state === "ok" ? current.selection : undefined, editionKind);
      if (!target) throw new Error(`No '${editionKind}' edition here: neither the project's Profile nor General has one.`);
      if (target.note) process.stdout.write(`${target.note}
`);
      editionArg = target.arg;
    }
    if (!editionArg || editionArg.startsWith("--")) throw new Error(inCommandWording("Usage: pnpm notched use <Profile id, e.g. notched/general-standard>[@<version>] [--project <dir>] [--default] [--yes] | pnpm notched use --edition <light|standard|strict|...> [--project <dir>] [--yes] | pnpm notched use --clear [--project <dir>] [--yes]"));
    const match = findEdition(library.all, editionArg);
    if (!match) throw new Error(`No Profile '${editionArg}' in the library. Profiles: ${[...new Set(library.all.flatMap((entry) => entry.intensities.map((item) => item.editionId)))].join(", ")}`);
    const asDefault = process.argv.includes("--default");
    // The project's own notched.profile.json wins over a choice kept on this machine, so saving one would change nothing.
    if (!asDefault && current.state !== "none" && current.source === "project") throw new Error(`This project has its own ${PROJECT_PROFILE_FILE}, which wins over a choice kept on this machine. To switch, change that file (it names profileId, version and intensityId). Nothing was written.`);
    const label = `${match.item.editionName} (${match.item.editionId}, version ${match.entry.version})`;
    process.stdout.write(asDefault
      ? `This machine's default Profile becomes ${label}: every project without a choice of its own follows it.\n`
      : `${projectRoot} will follow ${label}, recorded in Notched's per-machine folder; the project itself is not changed.\n`);
    if (match.otherVersions.length > 0) process.stdout.write(`  (Also in the library: version ${match.otherVersions.join(", ")}. Name one with ${match.item.editionId}@<version>.)\n`);
    // Whether it runs is the installed hook's own answer; an edition it cannot run is refused, never saved to fall back.
    // A machine default applies to every project, so it is checked against this machine's settings.
    const hook = await askInstalledHookEditions({ projectRoot: asDefault ? notchedHome() : projectRoot });
    const cannot = cannotRunLine(hook, match.entry.profileId, match.entry.version, match.item.id);
    if (hook.state === "ok" && cannot) throw new Error(`${cannot} Nothing was written.`);
    if (cannot) process.stdout.write(`! ${cannot}\n`);
    const pluginVariables = (await readPluginState())?.pluginSettings ?? [];
    if (match.entry.format !== "notched.profile/2") for (const need of await editionNeeds(match.entry as LibraryEntry, match.item.id, projectRoot, process.env, { pluginVariables })) process.stdout.write(`! ${need}\n`);
    if (!confirm) return void process.stdout.write("Nothing written. Run again with --yes to apply.\n");
    const selection = { profileId: match.entry.profileId, version: match.entry.version, intensityId: match.item.id };
    const written = asDefault ? await writeMachineDefaultChoice(selection) : await writeMachineProjectChoice(projectRoot, selection);
    process.stdout.write(`Recorded in ${written}. Applies from the next prompt.\n`);
    return;
  }

  if (area === "profile" && command === "pick") {
    const projectRoot = resolve(arg("--project") ?? process.cwd());
    const shouldPreviewWrite = process.argv.includes("--write");
    const confirmWrite = process.argv.includes("--yes");
    if (confirmWrite && !shouldPreviewWrite && !process.argv.includes("--this-machine")) throw new Error("--yes requires --write or --this-machine.");
    if (shouldPreviewWrite && process.argv.includes("--this-machine")) throw new Error("Choose one: --write (the project's notched.profile.json) or --this-machine (~/.notched).");
    const originalProfileContents = shouldPreviewWrite ? await readProfileFileSnapshot(projectRoot) : undefined;
    const library = await listLibrary();
    const result = await pickEdition({ projectRoot, entries: library.entries });
    if (result.recommendations.length === 0) throw new Error("No valid Profiles are available in the local library.");
    process.stdout.write(`Pick for me — ${result.signals.ruleNotice}\n`);
    result.recommendations.forEach((recommendation, index) => {
      process.stdout.write(`${index === 0 ? "Recommended" : `Alternative ${index}`}: ${recommendation.editionId} (${recommendation.profileId}@${recommendation.version}, ${recommendation.intensityId}; score ${recommendation.score})\n`);
      for (const reason of recommendation.reasons) process.stdout.write(`  - ${reason}\n`);
    });
    process.stdout.write(`Project signals: ${JSON.stringify(result.signals)}\n`);
    if (process.argv.includes("--this-machine")) {
      // Saves the pick as this machine's choice for the project (~/.notched/projects.json); the project is not touched.
      const recommendation = result.recommendations[0]!;
      const selection = { profileId: recommendation.profileId, version: recommendation.version, intensityId: recommendation.intensityId };
      process.stdout.write(`\nWould record ${recommendation.editionId} as this machine's edition for ${projectRoot} (the project itself is not changed).\n`);
      if (confirmWrite) process.stdout.write(`Recorded in ${await writeMachineProjectChoice(projectRoot, selection)}. Applies from the next prompt.\n`);
      else process.stdout.write("Nothing written. Re-run with --this-machine --yes to save this choice.\n");
      return;
    }
    if (shouldPreviewWrite) {
      const recommendation = result.recommendations[0]!;
      const text = projectProfileFileText({ profileId: recommendation.profileId, version: recommendation.version, intensityId: recommendation.intensityId });
      process.stdout.write(`\nWould write ${resolve(projectRoot, "notched.profile.json")}:\n${text}`);
      if (confirmWrite) {
        await writeProfileFileIfUnchanged(projectRoot, originalProfileContents, text);
        process.stdout.write("Wrote notched.profile.json.\n");
      } else process.stdout.write("Nothing written. Re-run with --write --yes to save this choice.\n");
    }
    return;
  }

  // `profile check <file|folder>`: valid, and can the Claude Code hook run each edition? Exit 2 when a package is
  // invalid or an edition cannot run; an edition that only needs settings this machine lacks still exits 0.
  if (area === "profile" && command === "check") {
    const target = process.argv[4];
    if (!target || target.startsWith("--")) throw new Error(inCommandWording("Usage: pnpm notched profile check <package.json | folder of packages> [--project <dir>] [--json]"));
    const result = await checkProfiles(resolve(target), resolve(arg("--project") ?? notchedHome()));
    const lines = process.argv.includes("--json") ? [JSON.stringify(result, null, 2)] : describeProfileCheck(result);
    process.stdout.write(`${lines.join("\n")}\n`);
    if (!result.ok) process.exitCode = 2;
    return;
  }

  if (area === "profile" && command === "validate") {
    const inputPath = arg("--input");
    if (!inputPath) throw new Error("--input is required.");
    const value = await readJson<unknown>(inputPath);
    const validation = isProfilePackageV2(value) ? validateProfilePackageV2(value) : validateProfilePackage(value as ProfilePackage);
    process.stdout.write(`${JSON.stringify(validation, null, 2)}\n`);
    if (!validation.valid) process.exitCode = 2;
    return;
  }

  if (area === "preflight" && command === "evaluate") {
    const inputPath = arg("--input");
    if (!inputPath) throw new Error("--input is required.");
    const input = await readJson<{
      profile: ProfilePackage;
      selection: ProfileSelectionRequest;
      adapter: Parameters<typeof evaluatePreflight>[1];
    }>(inputPath);
    const resolved = resolveProfileSelection(input.selection, input.profile);
    const capabilityPreflight = evaluatePreflight(resolved.intensity, input.adapter);
    const blockingReasons = [
      ...capabilityPreflight.issues.map((issue) => issue.message),
      ...(input.adapter.executionMode === "local"
        ? []
        : [`Execution mode '${input.adapter.executionMode}' is not supported by the current local Core.`]),
    ];
    const result = {
      ...capabilityPreflight,
      ready: blockingReasons.length === 0,
      blockingReasons,
    };
    process.stdout.write(`${JSON.stringify({ profile: {
      id: resolved.profileId,
      version: resolved.version,
      intensityId: resolved.intensityId,
      packageHash: resolved.packageHash,
    }, preflight: result }, null, 2)}\n`);
    if (!result.ready) process.exitCode = 2;
    return;
  }

  if (area === "gate" && command === "evaluate") {
    const inputPath = arg("--input");
    if (!inputPath) throw new Error("--input is required.");
    const result = evaluateGate(await readJson<GateEvaluationInput>(inputPath));
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if (result.verdict !== "PASS") process.exitCode = 2;
    return;
  }

  // No command, or help: the short list a new user needs. An unknown command gets the same list and fails.
  const known = !area || area === "help" || area === "--help" || area === "-h";
  if (!known) process.stderr.write(`Unknown command: ${[area, command].filter(Boolean).join(" ")}

`);
  (known ? process.stdout : process.stderr).write(inCommandWording(HELP));
  if (!known) process.exitCode = 1;
}

const HELP = `Notched plans, watches and checks your coding agent's work, on this machine.

Getting started
  pnpm notched install            Connect Claude Code for every project (shows the change; add --yes to apply)
  pnpm notched doctor             What Notched will do in this project, what is missing, and what is sent where
  pnpm notched use <profile>      Choose a Profile and notch, e.g. notched/general-strict (--yes to apply)
  pnpm notched profile pick       Which Profile fits this project, and why

Everyday
  pnpm notched off                Switch Notched off on this computer, for every project; "notched on" switches it on
  pnpm notched projects           Projects Notched has run in, and the Profile each uses
  pnpm notched models             Your own keys or Notched Hosted, and the models in use (models use <own|hosted>)
  pnpm notched replies concise    Ask the agent for shorter replies (fewer tokens); "replies normal" turns it off
  pnpm notched thinking low       Faster plans: the planning models think less; "thinking normal" turns it off
  pnpm notched status             Which edition runs here, whether a key is found, how Claude Code is connected
  pnpm notched context-guard  Forks and idle prompts in a large context: off, normal (default) or strict
  pnpm notched receipt verify     Check a receipt file (--input <file>)
  pnpm notched install --remove   Take Notched's hooks out of Claude Code (shows the change; add --yes to apply)

More: profile validate|check, research capture|captures|show|purge|run, council run, gate evaluate, preflight evaluate,
receipt create|schema, bench run, profile-bench verify|estimate, adapter codex describe, local complete.
Desktop shows the same on screen: runs, receipts, the Library, connections and settings.
`;

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
