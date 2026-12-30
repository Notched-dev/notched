/**
 * Claude Code hook entry with the Core-backed Stop gate. Same arguments as the adapter's basic hookEntry, plus:
 *
 *   --max-gate-blocks <n>   loop guard (default 3)
 *   --gate-every-stop       run checks even when the run used no file-editing tool
 *   --council               plan each prompt's Task Requirements with Council (needs notched.council.json and a key)
 *   --supervise             live supervision of tool calls (Supervisor rules: block or nudge; see supervise.ts)
 *   --machine               installed for the whole machine (`notched install`): steps aside in a project that has
 *                           its own Notched hooks (so nothing runs twice), and in the home folder, a drive root, or
 *                           ~/.notched (not project work)
 *   --plugin                run as the Claude Code plugin: the key from the plugin's settings, steps aside where
 *                           `notched install` is also present (saying so) and where --machine would, and sets up the
 *                           per-machine defaults on first use (see machine.ts, pluginStepsAside)
 *   --plan-before-start    plan every prompt before the agent starts; by default, a run whose to-dos are guidance
 *                           (an advisory Profile intensity) is planned in the background while the agent starts
 *   --plan-in-background    internal: the background planner process (reads its job on stdin; see backgroundPlanner.ts)
 *   --check-editions        no hook event: reads { "projectRoot" } from stdin and prints, as JSON, which library
 *                           editions this hook runs there and why not (Desktop asks the installed hook this)
 *
 * v2 Profiles (a flow of blocks) run their edition: guidance with each prompt, the edition's Supervisor rule settings,
 * and its stop steps (required checks, guards, evaluators) before the gate. See flowRun.ts.
 *
 * When the project has chosen a Profile (notched.profile.json), the chosen intensity decides whether Council plans,
 * whether Supervisor watches, and whether planned requirements are required or advisory; `--council` and
 * `--supervise` then do not matter. Without a choice, these flags decide per hook process, as before.
 */
import { HOOK_EXIT, parseHookArgs, readStdin, recordHookProcessCrash, runHookProcess } from "@notched/adapter-claude-code";
import { createCoreStopGate } from "./gate.js";
import { writeEndingReceipt } from "./endingReceipt.js";
import { createCouncilPlanner } from "./plan.js";
import { createProfileSetup } from "./setup.js";
import { createLiveSupervisor } from "./supervise.js";
import { createSupervisorModel } from "./supervisorModel.js";
import { createJevProbe } from "./jevProbe.js";
import { createSteering } from "./steer.js";
import { createProfileGuidance } from "./flowRun.js";
import { hookProjectRoot, isPromptEvent, pluginStepsAside, projectHasOwnNotchedHooks } from "./machine.js";
import { powerAnswer } from "./power.js";
import { isNonProjectFolder, recordProjectSeen } from "@notched/home";
import { runCheckEditions } from "./checkEditions.js";
import { BACKGROUND_PLAN_FLAG, runBackgroundPlan, startBackgroundPlan } from "./backgroundPlanner.js";

// What the crash log needs if main() throws on a hook event (see the adapter's crashLog.ts).
const crash: { event: boolean; stdin?: string; logDir?: string } = { event: false };

async function main(): Promise<void> {
  if (process.argv[2] === "--check-editions") return runCheckEditions(await readStdin());
  if (process.argv[2] === BACKGROUND_PLAN_FLAG) return runBackgroundPlan(createCouncilPlanner());
  crash.event = true;
  const parsed = parseHookArgs(process.argv.slice(2), { "--max-gate-blocks": 1, "--gate-every-stop": 0, "--council": 0, "--supervise": 0, "--machine": 0, "--plugin": 0, "--plan-before-start": 0 });
  if (typeof parsed !== "string" && parsed.options.logDir !== undefined) crash.logDir = parsed.options.logDir;
  const stdin = await readStdin();
  crash.stdin = stdin;
  if (typeof parsed === "string") return runHookProcess(stdin, parsed);
  if (parsed.extra["--machine"] !== undefined) {
    const root = hookProjectRoot(stdin);
    if (root && (isNonProjectFolder(root) || (await projectHasOwnNotchedHooks(root)))) return;
  }
  // Switched off on this machine: nothing below runs.
  const power = await powerAnswer(stdin, { plugin: parsed.extra["--plugin"] !== undefined });
  if (power !== undefined) {
    if (power) process.stdout.write(power);
    return;
  }
  let said: string | undefined;
  if (parsed.extra["--plugin"] !== undefined && (await pluginStepsAside(stdin, (json) => { said = json; }))) {
    if (said) process.stdout.write(said);
    return;
  }
  // Remember where Notched runs, for Desktop's Projects screen (folder and time only).
  const promptRoot = isPromptEvent(stdin) ? hookProjectRoot(stdin) : undefined;
  if (promptRoot && !isNonProjectFolder(promptRoot)) await recordProjectSeen(promptRoot);
  const max = parsed.extra["--max-gate-blocks"]?.[0];
  if (max !== undefined && !/^\d+$/.test(max)) return runHookProcess(stdin, "--max-gate-blocks needs a whole number.");
  const flags = { council: parsed.extra["--council"] !== undefined, supervise: parsed.extra["--supervise"] !== undefined };
  // Council plans a run whose to-dos are guidance in a process of its own, so the prompt does not wait on it.
  const planner = createCouncilPlanner(parsed.extra["--plan-before-start"] !== undefined ? {} : { background: (job) => startBackgroundPlan(job) });
  const supervisor = createLiveSupervisor(parsed.options.logDir ? { logDir: parsed.options.logDir } : {});
  // An edition's supervisor-model block: a model looks once when a rule it names flags the run.
  const escalate = createSupervisorModel();
  // Jev looks at milestones while Claude works (with a Jev key and to-dos); a confident "this is off task" is a nudge.
  const probe = createJevProbe();
  // Supervisor's larger model steers: it looks at the diff when a quick probe flags the run (and once at the first
  // milestone), and can nudge, hold the next step once, or leave questions for the quick probe to watch.
  const steer = createSteering();
  await runHookProcess(stdin, {
    ...parsed.options,
    // One JSON answer per hook run: the hello goes out together with whatever else this session's start says.
    ...(said ? { sessionNotice: (JSON.parse(said) as { systemMessage: string }).systemMessage } : {}),
    stopGate: createCoreStopGate({ gateEveryStop: parsed.extra["--gate-every-stop"] !== undefined }),
    ...(max !== undefined ? { maxGateBlocks: Number(max) } : {}),
    setupRun: createProfileSetup(),
    // v2 editions: the Profile's guidance is added to the agent's context with each prompt.
    runContext: createProfileGuidance(),
    // A run with a setup follows its Profile (the adapter checks setup.plan and setup.supervise). A run without one
    // follows this process's flags.
    planRun: async (run, prompt, context) => (run.setup || flags.council ? planner(run, prompt, context) : { requirements: [] }),
    supervise: async (context) => (context.run.setup || flags.supervise ? escalate(context, await steer(context, await probe(context, await supervisor(context)))) : { action: "allow" }),
    // Every ending gets a receipt: gated stops write theirs in the gate, and these endings write a not-checked one.
    onRunEnding: async (run, reason, context) => {
      if (reason === "session-ended") return writeEndingReceipt({ ...context, run, reason: "session-ended" });
      if (reason === "superseded") return writeEndingReceipt({ ...context, run, reason: "superseded" });
      if (reason === "stopped" && run.setup?.gate === false) return writeEndingReceipt({ ...context, run, reason: "no-gate-step" });
      return undefined;
    },
  });
  // A tool call waits on this process's exit. Everything above is awaited, so once the answer is flushed nothing is
  // left but, possibly, a model request past its deadline (supervisorModel.ts); it must not hold the tool call.
  if (isToolEvent(stdin)) await exitWhenFlushed();
}

function isToolEvent(stdin: string): boolean {
  try {
    const event = (JSON.parse(stdin.replace(/^﻿/, "")) as { hook_event_name?: unknown }).hook_event_name;
    return event === "PreToolUse" || event === "PostToolUse" || event === "PostToolUseFailure";
  } catch {
    return false;
  }
}

async function exitWhenFlushed(): Promise<never> {
  await new Promise<void>((resolve) => process.stdout.write("", () => resolve()));
  await new Promise<void>((resolve) => process.stderr.write("", () => resolve()));
  process.exit(process.exitCode ?? 0);
}

main().catch(async (error: unknown) => {
  process.stderr.write(`Notched hook failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = HOOK_EXIT.nonBlockingError;
  // Claude Code carries on (no onFailure "block"); the crash is recorded so doctor and Desktop can show it. This
  // never throws and leaves the exit code as set above.
  if (crash.event) await recordHookProcessCrash({ error, ...(crash.stdin !== undefined ? { stdin: crash.stdin } : {}), ...(crash.logDir !== undefined ? { logDir: crash.logDir } : {}) });
});
