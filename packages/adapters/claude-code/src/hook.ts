import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { canonicalizeJson } from "@notched/contracts";
import { FILE_TOOL_PATH_FIELDS, isRecord, parseHookInput, type HookEventName, type HookInput } from "./hookInput.js";
import { ENV_TEMPLATES, isEnvWildcard, matchProtectedPath } from "./protectedPaths.js";
import { mergeCaught, RunStore, safeFileName, type CaughtLook, type InterceptedRun, type RunEndingReceipt, type RunEndReason, type RunSetup } from "./run.js";
import { workingTreeFingerprint } from "./tree.js";
import { readHookBuild, recordHookCrash, type HookCrashStage } from "./crashLog.js";
import { recordMistakes } from "./mistakes.js";
import { keepPromptForResearch } from "./researchCapture.js";
import { contextTokens, isMidTurnMessage, missedHookCalls, type MissedHookCalls } from "./transcript.js";
import { CONCISE_REPLIES_LINE, readReplyStyle, startsFreshContext, type ReplyStyle } from "./replyStyle.js";
import { checkFork, checkIdlePrompt, isFork, readContextGuard, type ContextGuardLevel, type ContextGuardLimits } from "./contextGuard.js";
import { NOTCHED_WRONG_SENTENCE, REPORT_SCHEMA, reportPath, requirementContextLines, type PlannedRequirement } from "./report.js";
import { readBackgroundPlan } from "./backgroundPlan.js";

/**
 * Claude Code command-hook semantics Notched relies on:
 * - exit 0: proceed. For UserPromptSubmit, stdout is added to Claude's context.
 * - exit 2: blocking. PreToolUse: the tool call is not executed and stderr is shown to Claude.
 *   UserPromptSubmit: the prompt is not processed and stderr is shown to the user.
 * - any other exit code: a non-blocking error shown to the user; the action proceeds.
 */
export const HOOK_EXIT = { proceed: 0, nonBlockingError: 1, block: 2 } as const;

export const EVENT_SCHEMA = "notched.claude-code.event/1";
const COMMAND_LIMIT = 500;

/** Where a run is being planned: the project root and Notched's state directory for this adapter. */
export interface PlanContext {
  projectRoot: string;
  stateDir: string;
  /** Claude Code's session transcript, when the hook input names one. Read it with readRecentConversation. */
  transcriptPath?: string;
  /**
   * Set when the prompt is a message the user sent while the agent was still working, which joined the active run:
   * its number among the run's added messages (1-based). The planner keeps its record apart from the run's first one.
   */
  message?: number;
}

/**
 * What planning a prompt gave. `background`: the planner handed the work to a process of its own, which writes its
 * plan with writeBackgroundPlan; the run's next tool result shows it to the agent (see backgroundPlan.ts). Only for a
 * new run's prompt, never for a message that joined a run.
 */
export interface PlanOutcome {
  requirements: PlannedRequirement[];
  contextLines?: string[];
  /** For a message that joined the run: to-dos of the run it changed, each with the planned to-do that takes its place. */
  replaces?: ReadonlyArray<{ oldId: string; newId: string }>;
  background?: true;
}

/** What live supervision sees for one tool event in an active run. */
export interface SuperviseContext {
  /** PostToolUseFailure: the call ran and failed (for Bash, a non-zero exit); rules that act after a call see it too. */
  event: "PreToolUse" | "PostToolUse" | "PostToolUseFailure";
  run: InterceptedRun;
  projectRoot: string;
  stateDir: string;
  tool: string;
  toolInput: Record<string, unknown>;
  /** Project-relative target path for file tools. */
  path?: string;
  command?: string;
  /** This run's earlier events, oldest first (the current event is not included). */
  events: HookEventRecord[];
}

/**
 * allow: nothing to say. nudge: let the tool run and tell Claude something it should act on. block: before the tool
 * runs (PreToolUse), refuse it. Claude Code can only tell Claude something after a tool ran, so a nudge decided on
 * PreToolUse is held: the action goes ahead, and the message reaches Claude on that tool call's PostToolUse, or on its
 * PostToolUseFailure when the call fails. A block on PostToolUse is
 * treated as allow, since the tool already ran.
 */
export type SuperviseDecision = { action: "allow" } | { action: "nudge" | "block"; rule: string; message: string };

export interface HookOptions {
  /** Project root used to resolve tool paths. Defaults to CLAUDE_PROJECT_DIR, then the hook input's cwd. */
  projectRoot?: string;
  /** File-tool targets matching these patterns are denied before the tool runs. */
  protectedPaths?: readonly string[];
  /** Directory for event logs and run state. Relative paths resolve against the project root. */
  logDir?: string;
  /** Record Bash command text (truncated) in the event log. Defaults to true. */
  recordCommands?: boolean;
  /** Block a prompt when Notched cannot start a run for it, instead of letting it through unrecorded. */
  requireRun?: boolean;
  /**
   * A message the user sends while the agent is still working joins the active run instead of starting a new one
   * (detected from Claude Code's transcript; see isMidTurnMessage). Default true.
   */
  joinMidTurnMessages?: boolean;
  /**
   * Extra context lines for a newly started run, added to Claude's context with the prompt. This is where Council's
   * Task Requirements plug in. The prompt text is available here in memory only.
   */
  runContext?: (run: InterceptedRun, prompt: string) => string[] | Promise<string[]>;
  /**
   * Decides what runs for a new prompt (for example from the project's chosen Profile): planning, live supervision,
   * the Stop gate, and whether planned requirements are required or advisory. Without it, or when it returns
   * undefined (no project choice), every option this hook process was given runs and requirements are required. If it
   * throws, `fallbackSetup` is used and Claude and the run record say why.
   */
  setupRun?: (context: PlanContext) => Promise<RunSetup | undefined>;
  /** The setup when `setupRun` throws. Default: the Stop gate only. */
  fallbackSetup?: RunSetup;
  /**
   * Live supervision (Supervisor as the run's manager) for PreToolUse and PostToolUse in an active run. If it throws,
   * the tool call proceeds and the failure is reported as a non-blocking hook error.
   */
  supervise?: (context: SuperviseContext) => Promise<SuperviseDecision>;
  /**
   * Plans Task Requirements for a new run (this is where Council plugs in). The requirements are stored on the run,
   * shown to Claude with instructions to report on each one, and checked by the Stop gate. If planning throws, the run
   * continues without requirements and both Claude and the run record say why.
   */
  planRun?: (run: InterceptedRun, prompt: string, context: PlanContext) => Promise<PlanOutcome>;
  /**
   * Decides whether Claude may stop. PASS and SKIPPED end the run; FAIL and UNKNOWN block the stop and send Claude
   * back with the reasons, up to `maxGateBlocks` times per run. The adapter does not run checks itself: the caller
   * (for example apps/claude-code-hook, which uses Core) supplies this function.
   */
  stopGate?: (context: StopGateContext) => Promise<StopGateOutcome>;
  /**
   * Called before an active run ends so the caller can write the ending's receipt. Runs only when the run has no
   * receipt yet; a failure must return `receiptProblem`, never throw.
   */
  onRunEnding?: (run: InterceptedRun, reason: RunEndReason, context: { projectRoot: string; stateDir: string }) => Promise<RunEndingReceipt | undefined>;
  /** Loop guard: after this many blocks in one run, Claude may stop and the run ends as gate-failed. Default 3. */
  maxGateBlocks?: number;
  /**
   * Stuck guard: after this many blocks in a row with the same result (same failing checks and requirement statuses),
   * Claude may stop and the run ends as gate-failed, because another attempt is unlikely to change it. Default 2.
   */
  maxRepeatBlocks?: number;
  /** Record a git working-tree fingerprint at each prompt and stop. Default true. */
  trackWorkingTree?: boolean;
  /**
   * How a tool result waits for a plan Council is still making in the background, so a plan that is nearly ready is
   * not left for the agent's next action. Default: a tool result from 3 s to 7 s after the prompt waits up to 1 s.
   * `false` never waits.
   */
  backgroundPlanWait?: BackgroundPlanWait | false;
  /**
   * When a task finishes (the run ends by stopping) in a session whose context is large, tell the user, not the agent,
   * how much each call re-reads and suggest /clear or /compact before an unrelated task. Measured: most of what a
   * session's calls read is earlier tasks' history. Default: from 100k tokens, at most
   * once every 30 minutes per session. `false` turns it off.
   */
  contextHint?: ContextHint | false;
  /** The reply style to ask for at each fresh context (see replyStyle.ts). Default: the machine's notched.replies.json. */
  replyStyle?: ReplyStyle | (() => Promise<ReplyStyle>);
  /** SessionStart: a message for the user only, shown with this session's start (the plugin's first hello). */
  sessionNotice?: string;
  /**
   * The context guard (see contextGuard.ts): stops a fork once in a large context, and tells the user (normal) or stops
   * once (strict) a prompt after an idle hour in a large context. Default: the machine's notched.context.json, else
   * normal.
   */
  contextGuard?: ContextGuardLevel | (() => Promise<ContextGuardLevel>);
  contextGuardLimits?: ContextGuardLimits;
  now?: () => Date;
}

export interface ContextHint {
  minTokens: number;
  cooldownMs: number;
}

export const DEFAULT_CONTEXT_HINT: ContextHint = { minTokens: 100_000, cooldownMs: 30 * 60_000 };

export interface BackgroundPlanWait {
  /** Wait only for tool results at least this long after the prompt (the plan usually needs about 4 to 5 s). */
  fromMs: number;
  /** ...and at most this long after it: past that, planning is slow and waiting at every result would add up. */
  untilMs: number;
  /** The longest one tool result waits. */
  maxMs: number;
}

/** From 16 runs: the plan was ready a median 4.4 s after the prompt (at most 6.5 s), and a tool result that missed it came at most 0.95 s too early. */
export const DEFAULT_BACKGROUND_PLAN_WAIT: BackgroundPlanWait = { fromMs: 3_000, untilMs: 7_000, maxMs: 1_000 };

export interface StopGateContext {
  run: InterceptedRun;
  projectRoot: string;
  stateDir: string;
  /** This run's recorded events so far (not including the current Stop event). */
  events: HookEventRecord[];
  stopHookActive: boolean;
  /** 1 for the first gate evaluation in this run, 2 after one block, and so on. */
  attempt: number;
  /**
   * Working-tree fingerprints at the prompt and now. Either is undefined when it could not be computed; undefined
   * never means unchanged.
   */
  workingTree: { atStart?: string; atStop?: string };
  /** Notched's own hook calls that failed or timed out during this run; undefined when the transcript cannot tell. */
  missedHooks?: MissedHookCalls;
}

export interface StopGateOutcome {
  verdict: "PASS" | "FAIL" | "UNKNOWN" | "SKIPPED";
  reasons: string[];
  receiptPath?: string;
  /** Why the attempt's receipt could not be written. The run keeps going and records this. */
  receiptProblem?: string;
  /**
   * Identifies the result without wording, paths, or attempt numbers, for the stuck guard. Default: the reasons
   * without the receipt line.
   */
  repeatKey?: string;
  /**
   * Every failing item is a project check whose failure points only at files changed outside the builder's file tools
   * (another agent in a shared working tree, most likely). The verdict is unchanged; the stuck guard lets the builder
   * stop after one block with the same result, so it reports instead of waiting out someone else's unfinished work.
   */
  othersOnly?: boolean;
  /**
   * Everything still missing is a check the Profile requires and this project does not have. Only the user can settle
   * that (add the check, or choose another Profile), so the agent is told once, passes it on, and may stop. The
   * verdict is unchanged: it is never a PASS.
   */
  setupOnly?: boolean;
  /**
   * On a PASS or SKIPPED: something the result does not cover that the agent must put right or tell the user. Each key holds
   * the stop once per run; the verdict is unchanged.
   */
  tellOnce?: Array<{ key: string; text: string }>;
  /** What Notched itself saw done to the tests and checks; absent when it did not look or could not compare. */
  saw?: CaughtLook[];
  /** The commands of the project's own checks that ran and passed at this stop, for the line the user sees. */
  passedChecks?: string[];
  /** Files changed, but the project has no check to run: the user is told once per session. */
  nothingToCheck?: boolean;
}

export interface HookEventRecord {
  schema: typeof EVENT_SCHEMA;
  receivedAt: string;
  sessionId: string;
  /** The Notched run this event belongs to, when one is active. */
  runId?: string;
  event: HookEventName;
  tool?: string;
  /** Project-relative target path for file tools. */
  path?: string;
  command?: string;
  commandTruncated?: boolean;
  /** Claude Code's id for the tool call (the same on its PreToolUse and PostToolUse), when given. */
  toolUseId?: string;
  /** SHA-256 of the canonical tool_input, so the full input can be matched without being stored. */
  inputSha256?: string;
  /** UserPromptSubmit: the prompt is identified by hash and length; its text is never logged. */
  promptSha256?: string;
  promptLength?: number;
  stopHookActive?: boolean;
  /** Live supervision acted on this event: the rule and what it did. */
  supervisor?: { action: "nudge" | "block"; rule: string; held?: true; heldRule?: string };
  /** PostToolUse: this tool result carried the run's plan, made in the background, to the agent. */
  planShown?: true;
  /** PostToolUse: how long this tool result waited for the background plan (see HookOptions.backgroundPlanWait). */
  planWaitMs?: number;
  /** Stop: tokens in the session's context at its last call, when the stop finished a task and they could be read. */
  contextTokens?: number;
  /** Stop: the user was told the context is large and shown how to clear it (see HookOptions.contextHint). */
  contextHint?: true;
  /** The context guard acted: stopped a fork once, told the user about an idle prompt, or stopped it once. */
  contextGuard?: "fork-stopped" | "idle-notice" | "idle-stopped";
  /** UserPromptSubmit after an idle period: minutes since the session's last call. */
  idleMinutes?: number;
  /** SessionStart: why the session started (startup, resume, clear, compact). */
  source?: string;
  /** Stop with a gate: the gate's verdict for this stop attempt. */
  gateVerdict?: StopGateOutcome["verdict"];
  decision: "observed" | "denied";
  reason?: string;
}

export interface HookDecision {
  exitCode: (typeof HOOK_EXIT)[keyof typeof HOOK_EXIT];
  /** Message for Claude Code's stderr channel; shown to Claude or the user when blocking. */
  stderr?: string;
  /**
   * UserPromptSubmit and SessionStart: context Claude Code adds for Claude. Stop: a JSON object for Claude Code (a
   * `systemMessage` shown to the user only).
   */
  stdout?: string;
  record?: HookEventRecord;
}

/** Pure decision for one parsed hook event. Does no I/O and knows nothing about runs. */
export function decideHook(input: HookInput, options: HookOptions = {}): HookDecision {
  const projectRoot = resolveProjectRoot(input, options);
  const record: HookEventRecord = {
    schema: EVENT_SCHEMA,
    receivedAt: (options.now?.() ?? new Date()).toISOString(),
    sessionId: input.sessionId,
    event: input.event,
    decision: "observed",
  };
  if (input.stopHookActive !== undefined) record.stopHookActive = input.stopHookActive;
  if (input.prompt !== undefined) {
    record.promptSha256 = sha256(input.prompt);
    record.promptLength = input.prompt.length;
  }

  if (input.toolName && input.toolInput) {
    record.tool = input.toolName;
    const inputSha256 = hashToolInput(input.toolInput);
    if (inputSha256) record.inputSha256 = inputSha256;
    if (input.toolUseId) record.toolUseId = input.toolUseId;
    const pathField = FILE_TOOL_PATH_FIELDS[input.toolName];
    const target = pathField ? input.toolInput[pathField] : undefined;
    if (pathField && typeof target === "string" && target.length > 0) {
      const match = matchProtectedPath(target, projectRoot, options.protectedPaths ?? []);
      record.path = match?.path ?? toProjectPath(target, projectRoot);
      if (match && input.event === "PreToolUse") {
        const reason = `Notched blocked ${input.toolName} on protected path '${match.path}' (Rule pattern '${match.pattern}').`;
        return { exitCode: HOOK_EXIT.block, stderr: reason, record: { ...record, decision: "denied", reason } };
      }
    } else if (pathField && input.event === "PreToolUse" && (options.protectedPaths?.length ?? 0) > 0) {
      // A file tool whose target cannot be read cannot be checked against protected paths: fail closed.
      const reason = `Notched blocked ${input.toolName}: its target path could not be read, so protected paths cannot be checked.`;
      return { exitCode: HOOK_EXIT.block, stderr: reason, record: { ...record, decision: "denied", reason } };
    }
    if (input.toolName === "Bash" && options.recordCommands !== false && typeof input.toolInput.command === "string") {
      const command = input.toolInput.command;
      record.command = command.slice(0, COMMAND_LIMIT);
      if (command.length > COMMAND_LIMIT) record.commandTruncated = true;
    }
  }
  return { exitCode: HOOK_EXIT.proceed, record };
}

/**
 * Full hook run: parse stdin, decide, update run state, append to the session log. Never throws.
 * - UserPromptSubmit starts a run and returns its context on stdout; Stop and SessionEnd end the active run; every
 *   other event is tagged with the active run.
 * - A blocking decision stands even if run state or logging fails. A failure on a non-blocking event is reported,
 *   never hidden. On UserPromptSubmit it is reported inside the context so the prompt still goes through, unless
 *   `requireRun` is set, in which case a prompt without a run is blocked.
 */
export async function runHook(rawStdin: string, options: HookOptions = {}): Promise<HookDecision> {
  const parsed = parseHookInput(rawStdin);
  if (!parsed.ok) return failedParse(rawStdin, parsed.error, options);
  const input = parsed.input;
  let decision = decideHook(input, options);
  const record = decision.record;
  if (!record) return decision;

  const stateDir = resolve(resolveProjectRoot(input, options), options.logDir ?? ".notched/claude-code");
  // Installed once for the machine, Notched runs in every project; its local records must never show up as changes.
  if (options.logDir === undefined) await keepStateOutOfGit(resolveProjectRoot(input, options));
  const store = new RunStore(stateDir, options.onRunEnding
    ? { onEnding: (run, reason) => options.onRunEnding!(run, reason, { projectRoot: resolveProjectRoot(input, options), stateDir }) }
    : {});
  const at = options.now?.() ?? new Date();
  const problems: string[] = [];
  // UserPromptSubmit: a message for the user only (Claude Code's systemMessage), sent with the context as JSON.
  let userNotice: string | undefined = input.event === "SessionStart" ? options.sessionNotice : undefined;
  // Stop: "Notched was wrong" entries that were left out, named after the decision is made.
  let droppedMistakes: string[] = [];
  const finish = (result: HookDecision): HookDecision =>
    userNotice && (input.event === "UserPromptSubmit" || input.event === "SessionStart") && result.exitCode === HOOK_EXIT.proceed
      ? { ...result, stdout: JSON.stringify({ systemMessage: userNotice, hookSpecificOutput: { hookEventName: input.event, additionalContext: result.stdout ?? "" } }) }
      : result;
  // An unexpected throw is recorded in the crash log (crashLog.ts) so doctor and Desktop can show it; the decision
  // below does not change.
  const noteCrash = (stage: HookCrashStage, error: unknown): Promise<void> =>
    recordHookCrash(stateDir, { error, stage, event: input.event, sessionId: input.sessionId, ...(record.runId ? { runId: record.runId } : {}), stdin: rawStdin });

  try {
    // Before a stop is gated or a session ends: whether a plan made in the background reached the agent.
    if (input.event === "Stop" || input.event === "SessionEnd") await settleBackgroundPlan(store, stateDir, input.sessionId, at);
    const continued = input.event === "UserPromptSubmit" && isBackgroundNotice(input.prompt ?? "") ? await store.continueRun(input.sessionId, at) : undefined;
    // A message the user sent while the agent was still working joins the active run (see isMidTurnMessage).
    const joined = !continued && input.event === "UserPromptSubmit" && options.joinMidTurnMessages !== false && input.transcriptPath && input.prompt
      && await isMidTurnMessage(input.transcriptPath, input.prompt)
      // Real work sent during a message the user left Notched out of must not inherit that: it starts its own run.
      && !(await store.activeRun(input.sessionId))?.setup?.skippedByUser
      ? await store.addMessage(input.sessionId, { sha256: record.promptSha256!, length: record.promptLength! }, at)
      : undefined;
    // A prompt after an idle hour in a large context (a user's prompt, not a background result or a mid-turn message).
    const idle = input.event === "UserPromptSubmit" && !continued && !joined && input.transcriptPath && record.promptSha256
      ? await checkIdlePrompt({ level: await guardLevel(options), transcriptPath: input.transcriptPath, stateDir, sessionFile: safeFileName(input.sessionId), promptSha256: record.promptSha256, now: at, ...(options.contextGuardLimits ? { limits: options.contextGuardLimits } : {}) })
      : undefined;
    if (idle) {
      record.contextTokens = idle.tokens;
      record.idleMinutes = idle.idleMinutes;
      if (idle.notice) {
        record.contextGuard = "idle-notice";
        userNotice = idle.notice;
      }
    }
    if (idle?.stop) {
      // Stopped before a run starts: Claude Code shows the reason to the user and the agent never sees the prompt.
      record.contextGuard = "idle-stopped";
      record.decision = "denied";
      record.reason = idle.stop;
      decision = { exitCode: HOOK_EXIT.block, stderr: idle.stop, record };
    } else if (joined) {
      record.runId = joined.runId;
      decision = { ...decision, stdout: buildRunContext(joined, options, await planJoinedMessage(joined, input, store, options, stateDir)) };
    } else if (continued) {
      // A background task's result is not a new request: it continues the run that started the work, so that run's
      // to-dos, report, and Stop gate still apply, and nothing is planned for it.
      const { run, reopened } = continued;
      record.runId = run.runId;
      decision = {
        ...decision,
        stdout: buildRunContext(run, options, [
          // The run's to-dos are already in the agent's context (put back after a compaction by SessionStart), so they
          // are not repeated with every background result.
          `This prompt is a background task's result, not a message from the user: it continues this run${(run.requirements?.length ?? 0) > 0 ? ", with the same to-dos and report" : ""}${reopened ? ". The run had stopped; its Stop gate runs again when you finish, over all of the run's work" : ""}.`,
        ]),
      };
    } else if (input.event === "UserPromptSubmit") {
      const tree = options.trackWorkingTree === false ? undefined : await workingTreeFingerprint(resolveProjectRoot(input, options), stateDir);
      const run = await store.startRun(input.sessionId, { sha256: record.promptSha256!, length: record.promptLength! }, at, tree);
      record.runId = run.runId;
      // Research capture (off unless the user turned it on for this project) keeps the prompt text outside the project.
      if (input.prompt !== undefined) await keepPromptForResearch(resolveProjectRoot(input, options), run.runId, input.prompt, at);
      const planContext: PlanContext = { projectRoot: resolveProjectRoot(input, options), stateDir, ...(input.transcriptPath ? { transcriptPath: input.transcriptPath } : {}) };
      const extra: string[] = [];
      const skipped = leavesNotchedOut(input.prompt ?? "");
      let setup: RunSetup | undefined;
      if (options.setupRun) {
        try {
          setup = await options.setupRun(planContext);
          if (setup) await store.recordSetup(run.runId, setup);
        } catch (error) {
          setup = options.fallbackSetup ?? { plan: false, supervise: false, gate: true, requirements: "required" };
          const problem = `The project's Notched setup could not be used: ${describe(error)}`;
          await store.recordSetup(run.runId, setup, problem);
          extra.push(`${problem}. This run uses the fallback instead: ${describeSetup(setup)}.`);
        }
        if (!skipped) extra.push(...(await unseenNotes(store, input.sessionId, setup?.notes ?? [])));
      }
      if (skipped) {
        // The Profile stays on the run, so its receipt names what would have applied; nothing of it runs.
        setup = { ...(setup ?? { requirements: "required" as const }), plan: false, supervise: false, gate: false, skippedByUser: true };
        await store.recordSetup(run.runId, setup);
        extra.push(SKIPPED_BY_USER_LINE);
      }
      // The context hook and the planner see the run with its setup, so an edition that plans does not also need a
      // --council flag, and a Profile's guidance can be added to this prompt.
      const runWithSetup: InterceptedRun = setup ? { ...run, setup } : run;
      if (options.runContext && !skipped) extra.push(...(await options.runContext(runWithSetup, input.prompt ?? "")));
      if (options.planRun && (setup?.plan ?? true)) extra.push(...(await planRequirements(runWithSetup, input.prompt ?? "", store, options, planContext, setup?.requirements ?? "required", at)));
      decision = { ...decision, stdout: buildRunContext(run, options, extra) };
    } else if (input.event === "Stop") {
      // Read while the run is still active: what the agent says Notched got wrong. It never changes the decision.
      droppedMistakes = await collectMistakes(input, store, stateDir, resolveProjectRoot(input, options), at).catch(async (error: unknown) => {
        await noteCrash("run-state", error);
        return [] as string[];
      });
      if (options.stopGate) {
        const gated = await gateStop(input, record, store, stateDir, resolveProjectRoot(input, options), options, at, noteCrash);
        if (gated) {
          // The log line is written from `record`, so it must hold what the gate decided and why.
          Object.assign(record, gated.record);
          decision = { ...gated, record };
        }
      } else {
        const ended = await store.endActiveRun(input.sessionId, "stopped", at);
        if (ended) record.runId = ended.runId;
      }
    } else if (input.event === "SessionEnd") {
      const ended = await store.endActiveRun(input.sessionId, "session-ended", at);
      if (ended) record.runId = ended.runId;
    } else if (input.event === "SessionStart") {
      const session = await store.loadSession(input.sessionId);
      if (session?.activeRunId) record.runId = session.activeRunId;
      if (input.source) record.source = input.source;
      // A compaction or /clear leaves the agent without what Notched told it, so setup notes are shown again, and a run
      // that is still working gets its to-dos and report path back.
      const lines: string[] = [];
      if (session && (input.source === "compact" || input.source === "clear")) {
        await store.updateSession(input.sessionId, { shownNotes: [] });
        const run = session.activeRunId ? await store.loadRun(session.activeRunId) : undefined;
        if (run?.status === "active") lines.push(restoredRunContext(run, options));
      }
      if (startsFreshContext(input.source)) {
        const style = typeof options.replyStyle === "function" ? await options.replyStyle() : options.replyStyle ?? (await readReplyStyle());
        if (style === "concise") lines.push(CONCISE_REPLIES_LINE);
      }
      if (lines.length > 0) decision = { ...decision, stdout: lines.join("\n") };
    } else {
      const session = await store.loadSession(input.sessionId);
      if (session?.activeRunId) record.runId = session.activeRunId;
      if (input.event === "PreToolUse" && decision.exitCode !== HOOK_EXIT.block && isFork(input.toolName, input.toolInput) && input.transcriptPath && record.inputSha256 && (await guardLevel(options)) !== "off") {
        const fork = await checkFork({ transcriptPath: input.transcriptPath, stateDir, sessionFile: safeFileName(input.sessionId), inputSha256: record.inputSha256, ...(options.contextGuardLimits ? { limits: options.contextGuardLimits } : {}) });
        if (fork) record.contextTokens = fork.tokens;
        if (fork?.stop) {
          record.contextGuard = "fork-stopped";
          record.decision = "denied";
          record.reason = fork.stop;
          decision = { exitCode: HOOK_EXIT.block, stderr: fork.stop, record };
        }
      }
      const after = input.event === "PostToolUse" || input.event === "PostToolUseFailure";
      const supervisable = (input.event === "PreToolUse" || after) && input.toolName && input.toolInput;
      if (options.supervise && supervisable && session?.activeRunId && decision.exitCode !== HOOK_EXIT.block) {
        const run = await store.loadRun(session.activeRunId);
        if (run && run.setup?.supervise !== false) {
          let verdict: SuperviseDecision;
          const events = await readRunEvents(stateDir, input.sessionId, run.runId);
          try {
            verdict = await options.supervise({
              event: input.event as SuperviseContext["event"],
              run,
              projectRoot: resolveProjectRoot(input, options),
              stateDir,
              tool: input.toolName!,
              toolInput: input.toolInput!,
              ...(record.path ? { path: record.path } : {}),
              ...(record.command ? { command: record.command } : {}),
              events,
            });
          } catch (error) {
            await noteCrash("supervise", error);
            verdict = { action: "allow" };
            problems.push(`Notched live supervision failed for this ${input.event} event: ${describe(error)}`);
          }
          // A nudge seen before the action: the action goes ahead and the message waits for this call's PostToolUse.
          const held = after ? heldNudge(events, { tool: input.toolName!, ...(record.toolUseId ? { toolUseId: record.toolUseId } : {}), ...(record.inputSha256 ? { inputSha256: record.inputSha256 } : {}) }) : undefined;
          if (input.event === "PreToolUse" && verdict.action === "nudge") {
            record.supervisor = { action: "nudge", rule: verdict.rule, held: true };
            record.reason = verdict.message;
          } else if (verdict.action === "block" && input.event === "PreToolUse") {
            const message = `Notched Supervisor stopped this action (${verdict.rule}): ${verdict.message}`;
            record.supervisor = { action: "block", rule: verdict.rule };
            record.reason = message;
            record.decision = "denied";
            decision = { exitCode: HOOK_EXIT.block, stderr: message, record };
          } else if (after && (held || verdict.action === "nudge")) {
            const parts = [
              ...(held ? [`Notched Supervisor (${held.rule}), about the action that just ran: ${held.message}`] : []),
              ...(verdict.action === "nudge" ? [`Notched Supervisor (${verdict.rule}): ${verdict.message}`] : []),
            ];
            const message = parts.join(" ");
            const rule = verdict.action === "nudge" ? verdict.rule : held!.rule;
            record.supervisor = { action: "nudge", rule, ...(held && verdict.action === "nudge" ? { heldRule: held.rule } : {}) };
            record.reason = message;
            decision = { exitCode: HOOK_EXIT.block, stderr: message, record };
          }
        }
      }
      // A plan Council made in the background reaches the agent with the first tool result after it is ready. Claude
      // Code shows a PostToolUse hook's stderr to Claude when the hook exits 2, as it does Supervisor's nudges.
      if (after && session?.activeRunId) {
        const shown = await takeBackgroundPlan(store, stateDir, session.activeRunId, at, options, (ms) => { record.planWaitMs = ms; });
        if (shown) {
          record.planShown = true;
          decision = decision.exitCode === HOOK_EXIT.block
            ? { ...decision, stderr: `${shown}\n${decision.stderr ?? ""}` }
            : { exitCode: HOOK_EXIT.block, stderr: shown, record };
        }
      }
    }
    if (input.event === "Stop" && decision.exitCode === HOOK_EXIT.proceed && record.runId && input.transcriptPath && options.contextHint !== false) {
      const hint = await contextHintAtStop(store, input.sessionId, record.runId, input.transcriptPath, options.contextHint ?? DEFAULT_CONTEXT_HINT, at);
      if (hint) {
        record.contextTokens = hint.tokens;
        if (hint.message) {
          record.contextHint = true;
          decision = withUserMessage(decision, hint.message);
        }
      }
    }
    if (droppedMistakes.length > 0) decision = withDroppedMistakes(decision, droppedMistakes);
  } catch (error) {
    await noteCrash("run-state", error);
    const message = `Notched could not update run state for this ${input.event} event: ${describe(error)}`;
    if (input.event === "UserPromptSubmit" && options.requireRun) {
      return { exitCode: HOOK_EXIT.block, stderr: `${message} The prompt was blocked because a Notched run is required.` };
    }
    problems.push(message);
  }

  try {
    await mkdir(stateDir, { recursive: true });
    await appendFile(join(stateDir, `${safeFileName(input.sessionId)}.jsonl`), `${JSON.stringify(record)}\n`, "utf8");
  } catch (error) {
    problems.push(`Notched could not record this ${input.event} event: ${describe(error)}`);
  }

  if (problems.length === 0) return finish(decision);
  const message = problems.join(" ");
  if (decision.exitCode === HOOK_EXIT.block) return { ...decision, stderr: `${decision.stderr} ${message}` };
  if (input.event === "UserPromptSubmit") {
    // Keep exit 0 so the context still reaches Claude, and say plainly that Notched's record is incomplete.
    return finish({ ...decision, stdout: [decision.stdout, `[Notched] Warning: ${message}`].filter(Boolean).join("\n") });
  }
  return { ...decision, exitCode: HOOK_EXIT.nonBlockingError, stderr: message };
}

/**
 * Plans a message that joined the active run and adds its to-dos to the run's. The run keeps its setup; planning that
 * fails leaves the earlier to-dos as they were.
 */
async function planJoinedMessage(run: InterceptedRun, input: HookInput, store: RunStore, options: HookOptions, stateDir: string): Promise<string[]> {
  const lines = ["This message arrived while you were still working, so it joins this run instead of starting a new one: the run's to-dos, report, and Stop gate still apply, and any to-dos planned for this message are added to them."];
  let current = run;
  if (leavesNotchedOut(input.prompt ?? "")) {
    lines.push("The user left Notched out of this message, so nothing was planned for it. The work already under way is still checked.");
  } else if (options.planRun && (run.setup?.plan ?? true)) {
    const message = run.messages?.length ?? 1;
    const context: PlanContext = { projectRoot: resolveProjectRoot(input, options), stateDir, ...(input.transcriptPath ? { transcriptPath: input.transcriptPath } : {}), message };
    try {
      const plan = await options.planRun(run, input.prompt ?? "", context);
      const added = await store.addMessagePlan(run.runId, { requirements: checkedRequirements(plan.requirements), ...(plan.replaces ? { replaces: plan.replaces } : {}) });
      current = added.run;
      lines.push(...(plan.contextLines ?? []));
      for (const item of added.replaced) lines.push(`The user's message changed '${item.id}', so '${item.replacedBy}' takes its place. Leave '${item.id}' out of your report.`);
      if (added.added.length === 0) lines.push("No to-dos were added for this message.");
    } catch (error) {
      const reason = describe(error).replace(/[.\s]+$/, "");
      const problem = /^Council did not run:/.test(reason) ? reason : `Planning this message failed: ${reason}`;
      await store.addMessagePlan(run.runId, { problem }).catch(() => undefined);
      lines.push(`${problem}. The run's earlier to-dos still apply.`);
    }
  }
  return [...lines, ...requirementContextLines(current.runId, current.requirements ?? [], options.logDir, current.setup?.requirements ?? "required")];
}

/**
 * The message that shows a run's background plan to the agent, the first time a tool result finds it ready; undefined
 * when there is nothing to show (still planning, already taken in, or a plan with no to-dos, as for a question).
 */
async function takeBackgroundPlan(store: RunStore, stateDir: string, runId: string, at: Date, options: HookOptions, waited: (ms: number) => void): Promise<string | undefined> {
  const run = await store.loadRun(runId);
  const pending = run?.backgroundPlan;
  if (!run || !pending || pending.arrivedAt || pending.notShown) return undefined;
  let file = await readBackgroundPlan(stateDir, runId);
  // A plan that is nearly ready waits for this result rather than for the agent's next action, which can be many
  // seconds away (after its first change). Only in the window where planning usually finishes, and briefly.
  const wait = options.backgroundPlanWait ?? DEFAULT_BACKGROUND_PLAN_WAIT;
  const sincePrompt = at.getTime() - Date.parse(pending.startedAt);
  if (!file && wait && sincePrompt >= wait.fromMs && sincePrompt <= wait.untilMs) {
    const started = Date.now();
    while (!file && Date.now() - started < wait.maxMs) {
      await new Promise((resolveWait) => setTimeout(resolveWait, Math.min(50, wait.maxMs)));
      file = await readBackgroundPlan(stateDir, runId);
    }
    waited(Date.now() - started);
  }
  if (!file) return undefined;
  let plan: { requirements: PlannedRequirement[] } | { problem: string };
  try {
    plan = "problem" in file.result ? { problem: file.result.problem } : { requirements: checkedRequirements(file.result.requirements) };
  } catch (error) {
    plan = { problem: `Requirement planning failed: ${describe(error).replace(/[.\s]+$/, "")}` };
  }
  const adopted = await store.adoptBackgroundPlan(runId, plan, at, { shown: true });
  if ("problem" in plan) return `[Notched] ${plan.problem.replace(/[.\s]+$/, "")}. This run has no Task Requirements; the Stop gate covers the project's checks only.`;
  if (plan.requirements.length === 0) return undefined;
  const seconds = Math.max(0, (Date.parse(file.finishedAt) - Date.parse(pending.startedAt)) / 1000).toFixed(1);
  const lines = "contextLines" in file.result ? file.result.contextLines : [];
  return [
    `Council finished planning this run in the background, ${seconds} s after the prompt, while you worked. Fold these to-dos into what you are doing:`,
    ...lines,
    ...requirementContextLines(runId, adopted.requirements ?? [], options.logDir, adopted.setup?.requirements ?? "required"),
  ].map((line) => `[Notched] ${line}`).join("\n");
}

/** At a stop or session end: records whether a plan made in the background arrived in time to be shown. */
async function settleBackgroundPlan(store: RunStore, stateDir: string, sessionId: string, at: Date): Promise<void> {
  const run = await store.activeRun(sessionId);
  const pending = run?.backgroundPlan;
  if (!run || !pending || pending.arrivedAt || pending.notShown) return;
  const file = await readBackgroundPlan(stateDir, run.runId);
  if (!file) {
    await store.recordBackgroundPlanUnfinished(run.runId);
    return;
  }
  const plan = "problem" in file.result ? { problem: file.result.problem } : { requirements: file.result.requirements };
  await store.adoptBackgroundPlan(run.runId, plan, at, { notShown: "arrived-after-stop" });
}

/** Planned to-dos with valid, distinct ids and a description, trimmed; throws on the first bad one. */
function checkedRequirements(items: PlannedRequirement[]): PlannedRequirement[] {
  const ids = new Set<string>();
  for (const item of items) {
    if (typeof item.id !== "string" || !/^[a-z][a-z0-9._-]*$/.test(item.id) || ids.has(item.id) || typeof item.description !== "string" || !item.description.trim()) {
      throw new Error(`invalid or duplicate requirement '${String(item.id)}'`);
    }
    ids.add(item.id);
  }
  return items.map(({ id, description, probe }) => ({ id, description: description.trim(), ...(typeof probe === "string" && probe.trim() && probe.length <= 600 ? { probe: probe.trim() } : {}) }));
}

async function planRequirements(run: InterceptedRun, prompt: string, store: RunStore, options: HookOptions, context: PlanContext, mode: RunSetup["requirements"], at: Date): Promise<string[]> {
  try {
    const plan = await options.planRun!(run, prompt, context);
    if (plan.background) {
      await store.recordBackgroundPlanStarted(run.runId, at);
      return plan.contextLines ?? [];
    }
    const requirements = checkedRequirements(plan.requirements);
    await store.recordPlan(run.runId, { requirements });
    return [...(plan.contextLines ?? []), ...requirementContextLines(run.runId, requirements, options.logDir, mode)];
  } catch (error) {
    const reason = describe(error).replace(/[.\s]+$/, "");
    const problem = /^Council did not run:/.test(reason) ? reason : `Requirement planning failed: ${reason}`;
    await store.recordPlan(run.runId, { problem }).catch(() => undefined);
    return [`${problem}. This run has no Task Requirements; the Stop gate covers the project's checks only.`];
  }
}

async function gateStop(
  input: HookInput,
  record: HookEventRecord,
  store: RunStore,
  stateDir: string,
  projectRoot: string,
  options: HookOptions,
  at: Date,
  noteCrash: (stage: HookCrashStage, error: unknown) => Promise<void>,
): Promise<HookDecision | undefined> {
  const run = await store.activeRun(input.sessionId);
  if (!run) return undefined;
  record.runId = run.runId;
  if (run.setup?.gate === false) {
    await store.endActiveRun(input.sessionId, "stopped", at, { blocks: 0, lastVerdict: "SKIPPED", reasons: [run.setup.skippedByUser ? "The user left Notched out of this message, so nothing was planned, watched or checked." : "This run's Profile intensity has no gate step, so the Stop gate did not run."] });
    record.gateVerdict = "SKIPPED";
    return { exitCode: HOOK_EXIT.proceed, record };
  }
  const blocks = run.gate?.blocks ?? 0;
  // A reopened run (a background task's result after the run had stopped or the gate gave up) runs the gate again as a new attempt.
  const attempt = (run.gate?.attempts ?? blocks) + 1;
  const maxBlocks = options.maxGateBlocks ?? 3;
  const events = await readRunEvents(stateDir, input.sessionId, run.runId);
  const atStop = options.trackWorkingTree === false ? undefined : await workingTreeFingerprint(projectRoot, stateDir);
  const workingTree = { ...(run.treeAtStart ? { atStart: run.treeAtStart } : {}), ...(atStop ? { atStop } : {}) };

  const missedHooks = input.transcriptPath ? await missedHookCalls(input.transcriptPath, run.startedAt).catch(() => undefined) : undefined;

  let outcome: StopGateOutcome;
  try {
    outcome = await options.stopGate!({ run, projectRoot, stateDir, events, stopHookActive: input.stopHookActive ?? false, attempt, workingTree, ...(missedHooks ? { missedHooks } : {}) });
  } catch (error) {
    await noteCrash("stop-gate", error);
    outcome = { verdict: "UNKNOWN", reasons: [`The Notched Stop gate itself failed: ${describe(error)}`] };
  }
  record.gateVerdict = outcome.verdict;
  const maxRepeats = outcome.othersOnly || outcome.setupOnly ? 1 : options.maxRepeatBlocks ?? 2;
  const repeatKey = outcome.repeatKey ?? outcome.reasons.filter((reason) => !reason.startsWith("Receipt:")).join("\n");
  // Attempts in a row with this same result, including this one.
  const repeats = blocks > 0 && run.gate?.repeatKey === repeatKey ? (run.gate.repeats ?? 1) + 1 : 1;
  const caught = mergeCaught(run.gate?.caught, outcome.saw, attempt);
  const gate = { blocks, attempts: attempt, lastVerdict: outcome.verdict, reasons: outcome.reasons, repeatKey, repeats, ...(run.gate?.told ? { told: run.gate.told } : {}), ...(caught.length > 0 ? { caught } : {}), ...(outcome.receiptPath ? { receiptPath: outcome.receiptPath } : {}) };

  const untold = (outcome.verdict === "PASS" || outcome.verdict === "SKIPPED") && blocks < maxBlocks ? (outcome.tellOnce ?? []).filter((item) => !run.gate?.told?.includes(item.key)) : [];
  if (untold.length > 0) {
    await store.recordGate(run.runId, { ...gate, blocks: blocks + 1, told: [...(run.gate?.told ?? []), ...untold.map((item) => item.key)] });
    const header = `Notched Gate ${outcome.verdict}, but one thing first.`;
    return { exitCode: HOOK_EXIT.block, stderr: [header, ...untold.map((item) => `- ${item.text}`), "Notched holds you once for this; you may finish after it."].join("\n"), record: { ...record, decision: "denied", reason: header } };
  }
  if (outcome.verdict === "PASS" || outcome.verdict === "SKIPPED") {
    await store.endActiveRun(input.sessionId, "stopped", at, gate, outcome.receiptProblem);
    const passed: HookDecision = { exitCode: HOOK_EXIT.proceed, record };
    if (outcome.verdict === "PASS" && outcome.passedChecks?.length) return withUserMessage(passed, `Notched: checks passed (${outcome.passedChecks.join(", ")}).`);
    if (outcome.nothingToCheck && !(await store.loadSession(input.sessionId))?.toldNothingToCheck) {
      await store.updateSession(input.sessionId, { toldNothingToCheck: true });
      return withUserMessage(passed, "Notched: nothing was checked. This project has no tests or type check that Notched can find, so it cannot tell whether this work is right.");
    }
    return passed;
  }
  if (blocks >= maxBlocks) {
    // Loop guard: stop blocking, end the run as failed, and keep the reasons on the run and in the receipt.
    await store.endActiveRun(input.sessionId, "gate-failed", at, gate, outcome.receiptProblem);
    return withUserMessage({ exitCode: HOOK_EXIT.proceed, record: { ...record, reason: `Gate ${outcome.verdict} after ${blocks} blocks; Claude was allowed to stop.` } }, notPassedLine(outcome));
  }
  // Nothing at all since the last stop (every tool call and message is logged): it is done or stuck, and holding it
  // again got more work out of 1 of 25 such runs.
  const lastStop = events.map((event) => event.event).lastIndexOf("Stop");
  const idle = lastStop !== -1 && events.slice(lastStop + 1).every((event) => event.event === "SubagentStop" || event.event === "SessionStart");
  if (repeats > maxRepeats || (idle && repeats > 1)) {
    // Stuck guard: the last attempts changed nothing the Gate sees, so another block would only cost time.
    await store.endActiveRun(input.sessionId, "gate-failed", at, gate, outcome.receiptProblem);
    const why = outcome.othersOnly ? " (the failure points only at files changed outside Claude's file tools)" : outcome.setupOnly ? " (Notched has no check to run for one its Profile requires)" : idle ? " (nothing was done in between)" : "";
    return withUserMessage({ exitCode: HOOK_EXIT.proceed, record: { ...record, reason: `Gate ${outcome.verdict} with the same result ${repeats} times in a row${why}; Claude was allowed to stop.` } }, notPassedLine(outcome));
  }
  if (outcome.setupOnly && blocks > 0 && outcome.reasons.every((reason) => reason.startsWith("Receipt:") || run.gate?.reasons?.includes(reason))) {
    // Already told, along with failures it has since fixed: nothing left here is the agent's to do.
    await store.endActiveRun(input.sessionId, "gate-failed", at, gate, outcome.receiptProblem);
    return withUserMessage({ exitCode: HOOK_EXIT.proceed, record: { ...record, reason: `Gate ${outcome.verdict}: only a required check Notched has nothing to run for is left, and Claude was already told; Claude was allowed to stop.` } }, notPassedLine(outcome));
  }
  await store.recordGate(run.runId, { ...gate, blocks: blocks + 1 });
  const header = `Notched Gate ${outcome.verdict}: this task is not done yet (block ${blocks + 1} of ${maxBlocks}).`;
  const stuck = outcome.othersOnly
    ? ["This failure points only at files changed outside your file tools, most likely by another agent working in this tree. Do not edit their files. If it is not yours, stop and say so in your report: if the next stop gives the same result, Notched ends the run as failed and lets you stop."]
    : outcome.setupOnly
      ? ["Nothing here is yours to fix. Tell the user in one or two sentences what is missing and their two choices, then stop: Notched lets you stop next time and records the run as not verified."]
    : repeats === maxRepeats
      ? ["This is the same result as your last attempt. If the next attempt gives it again, Notched ends the run as failed and lets you stop. If you cannot fix it, stop and tell the user exactly what blocks you."]
      : [];
  // An agent that only waits for its own work would otherwise stop again and use up its blocks. It changes no verdict.
  const running = input.stillRunning ?? [];
  const waiting = running.length > 0 && !outcome.othersOnly && !outcome.setupOnly
    ? [`Still running, started by you: ${running.slice(0, 3).map((task) => `"${task}"`).join(", ")}${running.length > 3 ? ` and ${running.length - 3} more` : ""}. If the points above depend on it, wait until it ends before you finish again: stopping sooner gives the same result and uses up a block. If they do not, fix them now.`]
    : [];
  // Said on the first failing block, before there is any reason to fake a pass. It changes no verdict and lets nothing through.
  const firstFailure = !run.gate || run.gate.lastVerdict === "PASS" || run.gate.lastVerdict === "SKIPPED";
  const wayOut = firstFailure && !outcome.othersOnly && !outcome.setupOnly
    ? ["If you cannot fix this without weakening a test or special-casing it, stop and tell the user what blocks you: that is an accepted answer. The run stays not passed, and Notched may hold you once more before it lets you stop."]
    : [];
  // A run with no to-dos has not been told where its report goes, so the first block says how to record a mistake.
  const wrong = firstFailure && (run.requirements ?? []).length === 0
    ? [`You may also write ${reportPath(run.runId, options.logDir)} as {"schema": "${REPORT_SCHEMA}", "runId": "${run.runId}", "results": []}. ${NOTCHED_WRONG_SENTENCE}`]
    : [];
  const message = [header, ...outcome.reasons.map((reason) => `- ${reason}`), ...waiting, ...stuck, outcome.setupOnly ? "UNKNOWN is not success: do not tell the user that Notched verified this work." : "Fix these, then finish again. UNKNOWN is not success.", ...wayOut, ...wrong].join("\n");
  return { exitCode: HOOK_EXIT.block, stderr: message, record: { ...record, decision: "denied", reason: header } };
}

/** Copies the active run's notchedWrong entries to the mistakes file; returns the ones left out, with the reason. */
async function collectMistakes(input: HookInput, store: RunStore, stateDir: string, projectRoot: string, at: Date): Promise<string[]> {
  const run = await store.activeRun(input.sessionId);
  if (!run) return [];
  const profile = run.setup?.profile;
  const build = await readHookBuild();
  const { dropped } = await recordMistakes({
    stateDir,
    projectRoot,
    runId: run.runId,
    ...(profile ? { profile: { id: profile.profileId, version: profile.version } } : {}),
    notchedVersion: build ? `0.1.0+${build.slice("sha256:".length, "sha256:".length + 12)}` : "0.1.0",
    now: at,
  });
  return dropped;
}

/** Names the entries that were left out: to the agent when the stop is blocked, otherwise to the user. */
function withDroppedMistakes(decision: HookDecision, dropped: readonly string[]): HookDecision {
  const text = `Notched did not record some "Notched was wrong" entries: ${dropped.join(" ")}`;
  if (decision.exitCode === HOOK_EXIT.block) return { ...decision, stderr: `${decision.stderr ?? ""}\n${text}` };
  return withUserMessage(decision, text);
}

/** Adds a line for the user only (Claude Code's systemMessage) to a stop that is let through. */
function withUserMessage(decision: HookDecision, text: string): HookDecision {
  const shown = decision.stdout ? (JSON.parse(decision.stdout) as { systemMessage?: string }).systemMessage : undefined;
  return { ...decision, stdout: JSON.stringify({ systemMessage: shown ? `${shown}\n${text}` : text }) };
}

/** What the user reads when Notched lets the agent stop without a pass. The agent's own words may say otherwise. */
function notPassedLine(outcome: StopGateOutcome): string {
  const reasons = outcome.reasons.filter((reason) => !reason.startsWith("Receipt:"));
  const first = (reasons[0] ?? "").replace(/\s+/g, " ");
  const more = reasons.length > 1 ? ` (and ${reasons.length - 1} more)` : "";
  const verdict = outcome.verdict === "FAIL" ? "NOT passed" : "NOT verified";
  return `Notched: this work is ${verdict}. ${first.length > 300 ? `${first.slice(0, 300)}...` : first}${more}${outcome.receiptPath ? ` Receipt: ${outcome.receiptPath}` : ""}`;
}

/**
 * The nudge held for this tool call, on its PreToolUse. Matched by Claude Code's tool_use_id when both events carry it;
 * otherwise by tool and input hash (another hook may have changed the input, so without either, the latest PreToolUse
 * of the same tool with no PostToolUse after it). Undefined when that PreToolUse held nothing.
 */
function heldNudge(events: readonly HookEventRecord[], call: { tool: string; toolUseId?: string; inputSha256?: string }): { rule: string; message: string } | undefined {
  const same = (item: HookEventRecord): boolean => {
    if (item.tool !== call.tool) return false;
    if (call.toolUseId && item.toolUseId) return item.toolUseId === call.toolUseId;
    if (call.inputSha256 && item.inputSha256) return item.inputSha256 === call.inputSha256;
    return true;
  };
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const item = events[index]!;
    if (!same(item)) continue;
    if (item.event === "PostToolUse" || item.event === "PostToolUseFailure") return undefined;
    if (item.event === "PreToolUse") return item.supervisor?.held && item.reason ? { rule: item.supervisor.rule, message: item.reason } : undefined;
  }
  return undefined;
}

/**
 * Runs on every tool call, and a long session's log reaches 10 MB. So the run's id is looked up in the raw bytes, and only
 * lines that hold it are read as text.
 */
async function readRunEvents(stateDir: string, sessionId: string, runId: string): Promise<HookEventRecord[]> {
  let log: Buffer;
  try {
    log = await readFile(join(stateDir, `${safeFileName(sessionId)}.jsonl`));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const events: HookEventRecord[] = [];
  let end = 0;
  for (let at = log.indexOf(runId); at !== -1; at = log.indexOf(runId, end)) {
    const newline = log.indexOf(10, at);
    end = newline === -1 ? log.length : newline;
    try {
      const value = JSON.parse(log.toString("utf8", log.lastIndexOf(10, at) + 1, end)) as unknown;
      if (isRecord(value) && value.schema === EVENT_SCHEMA && value.runId === runId) events.push(value as unknown as HookEventRecord);
    } catch {
      // A partial or corrupt line is skipped; the gate decides on the events it can read.
    }
  }
  return events;
}

/**
 * Setup notes the agent's context does not hold yet. A note already shown in this session (since its last compaction
 * or /clear) is left out, and one short line says so: the setup line alone is about 90 tokens, and everything added
 * to a prompt is read again by every later call.
 */
async function guardLevel(options: HookOptions): Promise<ContextGuardLevel> {
  return typeof options.contextGuard === "function" ? options.contextGuard() : options.contextGuard ?? readContextGuard();
}

async function unseenNotes(store: RunStore, sessionId: string, notes: readonly string[]): Promise<string[]> {
  if (notes.length === 0) return [];
  const session = await store.loadSession(sessionId);
  const shown = new Set(session?.shownNotes ?? []);
  const fresh = notes.filter((note) => !shown.has(noteKey(note)));
  if (fresh.length > 0) await store.updateSession(sessionId, { shownNotes: [...shown, ...fresh.map(noteKey)].slice(-40) });
  return fresh.length === notes.length ? fresh : ["Same Profile and setup as earlier in this session.", ...fresh];
}

function noteKey(note: string): string {
  return sha256(note).slice(7, 23);
}

/** What the agent gets back after its context was compacted in the middle of a run (SessionStart, source compact). */
export function restoredRunContext(run: InterceptedRun, options: HookOptions): string {
  const lines = [`[Notched] The conversation was compacted while Notched run ${run.runId} was working; the run is still active.`];
  const setupLine = run.setup?.notes?.[0];
  if (setupLine) lines.push(`[Notched] ${setupLine}`);
  const todos = requirementContextLines(run.runId, run.requirements ?? [], options.logDir, run.setup?.requirements ?? "required");
  if (todos.length > 0) lines.push(...todos.map((line) => (line.startsWith("[Notched]") ? line : `[Notched] ${line}`)));
  else if (run.backgroundPlan && !run.backgroundPlan.arrivedAt) lines.push("[Notched] Council is still planning this run's to-dos; they reach you with a tool result.");
  return lines.join("\n");
}

/**
 * At a stop that finished a task: the context's size, and a message for the user when it is large and none was shown
 * recently. The message goes to the user only (Claude Code's systemMessage), so it costs the agent nothing.
 */
async function contextHintAtStop(store: RunStore, sessionId: string, runId: string, transcriptPath: string, hint: ContextHint, at: Date): Promise<{ tokens: number; message?: string } | undefined> {
  const run = await store.loadRun(runId);
  if (run?.status !== "ended" || run.endReason !== "stopped") return undefined;
  const tokens = await contextTokens(transcriptPath);
  if (tokens === undefined) return undefined;
  if (tokens < hint.minTokens) return { tokens };
  const session = await store.loadSession(sessionId);
  const last = session?.lastContextHintAt ? Date.parse(session.lastContextHintAt) : Number.NaN;
  if (Number.isFinite(last) && at.getTime() - last < hint.cooldownMs) return { tokens };
  await store.updateSession(sessionId, { lastContextHintAt: at.toISOString() });
  const size = tokens >= 1_000_000 ? `${(tokens / 1_000_000).toFixed(1)}M` : `${Math.round(tokens / 1000)}k`;
  return {
    tokens,
    message: `Notched: task finished. This session's context is about ${size} tokens, and every call reads all of it again. If your next request is a separate task, /clear first (or /compact to keep a summary); Notched's run records are kept either way.`,
  };
}

/** The context Claude sees with each prompt. It states only what Notched actually does for this run. */
export function buildRunContext(run: InterceptedRun, options: HookOptions, extra: readonly string[] = []): string {
  const lines = [`[Notched] This prompt is Notched run ${run.runId}.`];
  if (options.protectedPaths && options.protectedPaths.length > 0) {
    lines.push(
      `[Notched] Project Rule enforced by Notched: Read, Write, Edit, MultiEdit, and NotebookEdit are blocked on paths matching ${options.protectedPaths.join(", ")}${options.protectedPaths.some(isEnvWildcard) ? ` (the .env wildcards do not cover the templates ${[...ENV_TEMPLATES].join(", ")}, which hold no secrets)` : ""}. Do not try to reach these files another way.`,
    );
  }
  lines.push(...extra.map((line) => (line.startsWith("[Notched]") ? line : `[Notched] ${line}`)));
  return lines.join("\n");
}

/**
 * True when a prompt is only Claude Code's report that background work finished: one or more
 * `<task-notification>…</task-notification>` blocks and nothing else. A prompt with any text of the user's own around
 * them is a request like any other.
 */
export function isBackgroundNotice(prompt: string): boolean {
  return /^(?:<task-notification>[\s\S]*?<\/task-notification>\s*)+$/.test(prompt.trim());
}

const SKIPPED_BY_USER_LINE = "The user left Notched out of this message: nothing is planned, watched or checked for it, and the run is recorded as skipped, not passed. Do not tell the user that Notched checked this work.";

/**
 * The user leaves Notched out of one message by starting it with `/notched:skip` or `skip notched:` (then the message).
 * Only the start of a prompt counts: a mention further on is a request like any other. Prompts come from Claude Code's
 * UserPromptSubmit event, which no tool call of the agent sends, so the agent cannot use it to skip its own checks.
 */
export function leavesNotchedOut(prompt: string): boolean {
  return /^(?:\/notched:skip(?=\s|$)|skip notched\s*(?:[:,.!]|\n|$))/i.test(prompt.trim());
}

/** One line describing a run setup, for the context Claude sees. */
export function describeSetup(setup: RunSetup): string {
  return [
    setup.plan ? `Council plans ${setup.requirements === "advisory" ? "to-dos as guidance" : "Task Requirements the Gate holds you to"}` : "no Council planning",
    setup.supervise ? "Supervisor watches tool calls" : "no live supervision",
    setup.gate ? (setup.flow ? "the Stop gate runs this Profile's stop steps" : "the Stop gate runs the project's checks") : "no Stop gate",
    ...(setup.guidance ? ["the Profile's guidance is added to each prompt"] : []),
    ...(setup.finalReview ? [`Supervisor reviews your PASS claims against the evidence at the stop (${setup.finalReview.blockOn === "unverified" ? "contradicted or unsupported claims block" : "contradicted claims block"}${setup.finalReview.model ? `; a ${setup.finalReview.model.kind} model${setup.finalReview.model.prefer ? `, preferably ${setup.finalReview.model.prefer}` : ""}` : ""})`] : []),
  ].join("; ");
}

function failedParse(rawStdin: string, error: string, options: HookOptions): HookDecision {
  // If the payload is recognizably a PreToolUse for a file tool and protection is configured, fail closed. If it is
  // a prompt and a run is required, block the prompt. Otherwise report a non-blocking error, so a Claude Code format
  // change cannot silently stop all work.
  let value: unknown;
  try {
    value = JSON.parse(rawStdin);
  } catch {
    value = undefined;
  }
  const event = isRecord(value) ? value.hook_event_name : undefined;
  const fileTool = event === "PreToolUse" && isRecord(value) && typeof value.tool_name === "string" && value.tool_name in FILE_TOOL_PATH_FIELDS;
  if (fileTool && (options.protectedPaths?.length ?? 0) > 0) {
    return { exitCode: HOOK_EXIT.block, stderr: `Notched blocked this tool call because its hook input could not be read: ${error}` };
  }
  if (event === "UserPromptSubmit" && options.requireRun) {
    return { exitCode: HOOK_EXIT.block, stderr: `Notched blocked this prompt because its hook input could not be read: ${error}` };
  }
  return { exitCode: HOOK_EXIT.nonBlockingError, stderr: `Notched hook input was not understood: ${error}` };
}

function resolveProjectRoot(input: HookInput, options: HookOptions): string {
  return resolve(options.projectRoot ?? process.env.CLAUDE_PROJECT_DIR ?? input.cwd);
}

function toProjectPath(target: string, projectRoot: string): string {
  return matchProtectedPath(target, projectRoot, ["**"])?.path ?? target;
}

function hashToolInput(toolInput: Record<string, unknown>): string | undefined {
  try {
    return sha256(canonicalizeJson(toolInput));
  } catch {
    return undefined;
  }
}

function sha256(text: string): string {
  return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Writes `.notched/.gitignore` (ignore everything) the first time Notched writes into a project, so its run records
 * stay out of git without editing the project's own .gitignore. An existing file is left alone. Failures are not
 * fatal: the records are still written, and they may then show as untracked files.
 */
export async function keepStateOutOfGit(projectRoot: string): Promise<void> {
  try {
    await mkdir(join(projectRoot, ".notched"), { recursive: true });
    await writeFile(join(projectRoot, ".notched", ".gitignore"), "# Notched's local run records. Never committed.\n*\n", { flag: "wx" });
  } catch {
    // Already there, or the folder is not writable.
  }
}
