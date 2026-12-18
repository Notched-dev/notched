import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { FlowCondition, ModelKind } from "@notched/profiles";
import { isRecord } from "./hookInput.js";
import type { PlannedRequirement } from "./report.js";

/**
 * Run state for "normal agent, intercepted" mode. The user keeps running Claude Code as usual; every submitted prompt
 * starts a Notched run, and a Claude Code session is the flow that links those runs. A run ends when Claude stops,
 * when the session ends, or when a new prompt supersedes it.
 *
 * Grouping one prompt per run is a deliberate placeholder: deciding whether a prompt is a new task or a follow-up is
 * an open product question (a candidate for a cheap typed decision such as Jev).
 */
export const RUN_SCHEMA = "notched.claude-code.run/1";
export const SESSION_SCHEMA = "notched.claude-code.session/1";

export type RunEndReason = "stopped" | "session-ended" | "superseded" | "gate-failed";

/**
 * What runs for this prompt, decided when it arrives (for example from the project's chosen Profile and intensity).
 * The run record keeps it so every later hook event of the run follows the same choice.
 */
export interface RunSetup {
  /** The Profile and intensity this run follows. Absent when the hook's own flags decided (no project choice). */
  profile?: { profileId: string; version: string; intensityId: string; packageHash: string };
  /** Plan Task Requirements (Council). */
  plan: boolean;
  /** Live supervision of tool calls. */
  supervise: boolean;
  /** Run the Stop gate. */
  gate: boolean;
  /** required: the Gate holds the agent to every planned requirement. advisory: they guide; the Gate ignores them. */
  requirements: "required" | "advisory";
  /**
   * Supervisor's final review at the stop: it checks the builder's PASS claims against the evidence. A CONTRADICTED
   * claim always blocks; with `blockOn: "unverified"`, a claim the evidence does not support blocks too. `model` is the
   * Profile's choice for it (a kind, and maybe a preferred model); without one it uses the Supervisor's own model.
   */
  finalReview?: { blockOn: "contradicted" | "unverified"; /** The Profile step's id, which Notched Hosted uses to pick the Profile's model. */ step?: string; model?: { kind: ModelKind; prefer?: string } };
  /** Plain-words notes about this setup, shown to Claude and kept on the run. */
  notes?: string[];
  /**
   * v2 Profiles: this run follows a compiled flow. The flow itself is not stored on the run (it holds the Profile's
   * prompts); each hook process loads it again from the library and checks the package hash in `profile`.
   */
  flow?: "notched.profile/2";
  /** v2: the edition gives the agent its guidance with every prompt. */
  guidance?: boolean;
  /**
   * v2: live Supervisor rule settings by rule id, from the edition's supervisor-rules blocks without a condition
   * (merged in order, a later block wins per rule); rules not named keep today's defaults.
   */
  supervisorRules?: Record<string, SupervisorRuleSetting>;
  /**
   * v2, only when a supervisor-rules block has a `when`: every supervisor-rules block of the edition in order. At each
   * tool call the blocks whose condition holds (and those without one) apply, merged in order; when none applies, no
   * rule runs on that call. Absent: `supervisorRules` applies to every call.
   */
  supervisorRuleBlocks?: Array<{ block: string; when?: FlowCondition; rules: Record<string, SupervisorRuleSetting> }>;
  /**
   * v2: the edition's supervisor-model block. When a rule in `escalateOn` flags the run (any rule when empty), and
   * `when` holds at that call (when the block has one), a model looks once and its advice is added to the rule's
   * message. The prompt is reloaded from the package, never stored.
   */
  supervisorModel?: { block: string; escalateOn: string[]; when?: FlowCondition };
  /**
   * The Profile's checker (a v2 quick-check block, or a v1 live supervisor step's checker settings): which quick
   * yes/no probes run while the agent works, whether Jev answers first, the model kind that answers otherwise, and
   * whether it screens the agent's claims at the stop before the larger model looks.
   */
  quickCheck?: { step: string; jev: boolean; model: { kind: "fast" | "balanced" | "strong"; prefer?: string }; probes: string[]; screenClaims: boolean };
  /**
   * The Profile's steering (a v2 supervisor-model block with steer, or a v1 live supervisor step's steer settings): the
   * model that reads the diff when the run is flagged, and what it may do. `prompt` is the v2 block's prompt id,
   * reloaded from the package (hash-checked), never stored on the run.
   */
  steering?: { step: string; model: { kind: "fast" | "balanced" | "strong"; prefer?: string }; escalateOn: string[]; preventive: boolean; canStop: boolean; maxLooks: number; prompt?: string; when?: FlowCondition };
  /** v2: the edition's context block: how much of the conversation Council reads, and whether long messages are shortened. */
  contextFromProfile?: { conversationMessages?: number; shorten?: boolean; projectNotes?: boolean };
  /** v2: the edition's triage threshold, used instead of the one in Council's settings. */
  triageThreshold?: number;
  /**
   * v2: the Profile's own Council (personas, prompt ids, model kinds). Planning uses it: the planner reloads the
   * package (hash-checked) for the prompt texts, which are never stored on the run.
   */
  councilFromProfile?: {
    members: Array<{ persona: string; prompt: string; model: string }>;
    judge?: { prompt: string; model: string };
    maxTodos?: number;
  };
}

export interface SupervisorRuleSetting {
  action: "off" | "nudge" | "block" | "ask";
  limit?: number;
}

/** Stop-gate bookkeeping for one run. */
export interface RunGateState {
  /** How many times the gate has blocked Claude from stopping in this run. */
  blocks: number;
  /**
   * How many times the gate ran for this run, blocked or not; each attempt has its own receipt and evidence. Missing
   * in records from before 2026-12-04, when it equalled `blocks` (a run then never ran the gate after passing).
   */
  attempts?: number;
  /** Identifies the gate's result without wording or paths, to see when an attempt changed nothing. */
  repeatKey?: string;
  /** How many attempts in a row ended with this same repeatKey. */
  repeats?: number;
  lastVerdict: "PASS" | "FAIL" | "UNKNOWN" | "SKIPPED";
  reasons: string[];
  receiptPath?: string;
}

export interface InterceptedRun {
  schema: typeof RUN_SCHEMA;
  runId: string;
  flowId: string;
  sessionId: string;
  status: "active" | "ended";
  startedAt: string;
  endedAt?: string;
  endReason?: RunEndReason;
  /** The prompt is identified by hash and length only; its text is not stored. */
  prompt: { sha256: string; length: number };
  /** Working-tree fingerprint when the prompt arrived (see tree.ts), if it could be computed. */
  treeAtStart?: string;
  /** Task Requirements planned for this run (for example by Council), and why there are none if planning failed. */
  requirements?: PlannedRequirement[];
  planProblem?: string;
  setup?: RunSetup;
  /** Why the run's setup could not follow the project's choice; the run then used the hook's fallback. */
  setupProblem?: string;
  gate?: RunGateState;
  /** Why a receipt for how the run ended could not be written. The hook keeps going. */
  receiptProblem?: string;
  /** When a background task's result continued this run instead of starting a new one (see `continueRun`). */
  continuedAt?: string[];
  /**
   * Messages the user sent while the agent was still working, which joined this run instead of starting a new one
   * (see `addMessage`): when, the message by hash and length (never its text), and the ids of the to-dos it added.
   */
  messages?: Array<{ at: string; sha256: string; length: number; requirementIds: string[]; planProblem?: string }>;
  /**
   * Council planned this run in the background while the agent started (see backgroundPlan.ts): when it started, when
   * its plan was taken into the run, and when the agent was shown it. `notShown` says why it never reached the agent
   * (the run stopped first, or the plan never came).
   */
  backgroundPlan?: { startedAt: string; arrivedAt?: string; shownAt?: string; notShown?: "arrived-after-stop" | "not-finished-at-stop"; unusedRequirements?: number };
}

/** What ending a run produced for its receipt: the path, or why none could be written. */
export interface RunEndingReceipt {
  receiptPath?: string;
  receiptProblem?: string;
}

export interface RunStoreOptions {
  /**
   * Called before an active run is ended, so the caller (the hook entry, which has Core) can write the ending's
   * receipt. Return a receipt path or a problem; never throw for this to be safe.
   */
  onEnding?: (run: InterceptedRun, reason: RunEndReason) => Promise<RunEndingReceipt | undefined>;
}

export interface SessionState {
  schema: typeof SESSION_SCHEMA;
  sessionId: string;
  flowId: string;
  activeRunId?: string;
  runIds: string[];
  /**
   * Keys of the setup notes the agent's context already holds, so later prompts do not repeat them. Cleared when the
   * context is compacted or cleared (SessionStart with source compact or clear).
   */
  shownNotes?: string[];
  /** When Notched last suggested /clear at a finished task (see HookOptions.contextHint). */
  lastContextHintAt?: string;
}

export class RunStore {
  constructor(private readonly stateDir: string, private readonly options: RunStoreOptions = {}) {}

  async loadSession(sessionId: string): Promise<SessionState | undefined> {
    const value = await readJson(this.sessionPath(sessionId));
    if (!isRecord(value) || value.schema !== SESSION_SCHEMA || value.sessionId !== sessionId || !Array.isArray(value.runIds)) return undefined;
    return value as unknown as SessionState;
  }

  async loadRun(runId: string): Promise<InterceptedRun | undefined> {
    const value = await readJson(this.runPath(runId));
    if (!isRecord(value) || value.schema !== RUN_SCHEMA || value.runId !== runId) return undefined;
    return value as unknown as InterceptedRun;
  }

  /** Starts a run for a submitted prompt, ending any run the session still had open. */
  async startRun(sessionId: string, prompt: { sha256: string; length: number }, at: Date, treeAtStart?: string): Promise<InterceptedRun> {
    const session = (await this.loadSession(sessionId)) ?? {
      schema: SESSION_SCHEMA,
      sessionId,
      flowId: `claude-code-session:${sessionId}`,
      runIds: [],
    };
    if (session.activeRunId) await this.endRunById(session.activeRunId, "superseded", at);
    const run: InterceptedRun = {
      schema: RUN_SCHEMA,
      runId: randomUUID(),
      flowId: session.flowId,
      sessionId,
      status: "active",
      startedAt: at.toISOString(),
      prompt,
      ...(treeAtStart ? { treeAtStart } : {}),
    };
    await writeJsonAtomic(this.runPath(run.runId), run);
    await writeJsonAtomic(this.sessionPath(sessionId), { ...session, activeRunId: run.runId, runIds: [...session.runIds, run.runId] });
    return run;
  }

  /**
   * For a prompt that is only a background task's result (not the user's words): the run it belongs to. That is the
   * session's active run, or, when the agent had already stopped, the session's last run if it ended by stopping, which
   * is reopened so its Stop gate runs again over the work that follows. A run that ended any other way (superseded,
   * session ended, gate failed) is not reopened: the caller starts a new run, as for any prompt.
   */
  async continueRun(sessionId: string, at: Date): Promise<{ run: InterceptedRun; reopened: boolean } | undefined> {
    const session = await this.loadSession(sessionId);
    if (!session) return undefined;
    const runId = session.activeRunId ?? session.runIds.at(-1);
    const run = runId ? await this.loadRun(runId) : undefined;
    if (!run) return undefined;
    const continuedAt = [...(run.continuedAt ?? []), at.toISOString()];
    if (run.status === "active") {
      const updated: InterceptedRun = { ...run, continuedAt };
      await writeJsonAtomic(this.runPath(run.runId), updated);
      return { run: updated, reopened: false };
    }
    if (run.endReason !== "stopped") return undefined;
    const { endedAt: _endedAt, endReason: _endReason, ...rest } = run;
    const reopened: InterceptedRun = { ...rest, status: "active", continuedAt };
    await writeJsonAtomic(this.runPath(run.runId), reopened);
    await writeJsonAtomic(this.sessionPath(sessionId), { ...session, activeRunId: run.runId });
    return { run: reopened, reopened: true };
  }

  /**
   * For a message the user sent while the agent was still working: the session's active run, which the message joins.
   * Undefined when no run is active (the agent had already stopped), so the caller starts a new run as usual.
   */
  async addMessage(sessionId: string, prompt: { sha256: string; length: number }, at: Date): Promise<InterceptedRun | undefined> {
    const run = await this.activeRun(sessionId);
    if (!run || run.status !== "active") return undefined;
    const updated: InterceptedRun = { ...run, messages: [...(run.messages ?? []), { at: at.toISOString(), ...prompt, requirementIds: [] }] };
    await writeJsonAtomic(this.runPath(run.runId), updated);
    return updated;
  }

  /**
   * Adds the to-dos planned for the run's latest message to the ones it already has. An id the run already uses gets
   * a numbered suffix, so the report and the gate keep each to-do apart. Returns the run and the added to-dos as stored.
   */
  async addMessagePlan(runId: string, plan: { requirements: PlannedRequirement[] } | { problem: string }): Promise<{ run: InterceptedRun; added: PlannedRequirement[] }> {
    const run = await this.loadRun(runId);
    if (!run) throw new Error(`Run '${runId}' not found.`);
    const messages = [...(run.messages ?? [])];
    const last = messages.at(-1);
    if (!last) throw new Error(`Run '${runId}' has no added message to plan.`);
    if ("problem" in plan) {
      messages[messages.length - 1] = { ...last, planProblem: plan.problem };
      const updated: InterceptedRun = { ...run, messages };
      await writeJsonAtomic(this.runPath(runId), updated);
      return { run: updated, added: [] };
    }
    const used = new Set((run.requirements ?? []).map((item) => item.id));
    const added = plan.requirements.map((item) => {
      let id = item.id;
      for (let n = 2; used.has(id); n++) id = `${item.id}-${n}`;
      used.add(id);
      return { ...item, id };
    });
    messages[messages.length - 1] = { ...last, requirementIds: added.map((item) => item.id) };
    const updated: InterceptedRun = { ...run, requirements: [...(run.requirements ?? []), ...added], messages };
    await writeJsonAtomic(this.runPath(runId), updated);
    return { run: updated, added };
  }

  /** Changes the session's notes about its context: the setup notes shown, the last /clear hint. */
  async updateSession(sessionId: string, patch: { shownNotes?: string[]; lastContextHintAt?: string }): Promise<void> {
    const session = await this.loadSession(sessionId);
    if (!session) return;
    await writeJsonAtomic(this.sessionPath(sessionId), { ...session, ...patch });
  }

  /** The session's active run, if any. */
  async activeRun(sessionId: string): Promise<InterceptedRun | undefined> {
    const session = await this.loadSession(sessionId);
    return session?.activeRunId ? this.loadRun(session.activeRunId) : undefined;
  }

  /** Records the run's planned requirements, or why planning failed. */
  async recordPlan(runId: string, plan: { requirements: PlannedRequirement[] } | { problem: string }): Promise<InterceptedRun> {
    const run = await this.loadRun(runId);
    if (!run) throw new Error(`Run '${runId}' not found.`);
    const updated: InterceptedRun = "problem" in plan ? { ...run, planProblem: plan.problem } : { ...run, requirements: plan.requirements };
    await writeJsonAtomic(this.runPath(runId), updated);
    return updated;
  }

  /** Marks the run as being planned in the background, from `at`. */
  async recordBackgroundPlanStarted(runId: string, at: Date): Promise<InterceptedRun> {
    const run = await this.loadRun(runId);
    if (!run) throw new Error(`Run '${runId}' not found.`);
    const updated: InterceptedRun = { ...run, backgroundPlan: { startedAt: at.toISOString() } };
    await writeJsonAtomic(this.runPath(runId), updated);
    return updated;
  }

  /**
   * Takes a finished background plan into the run. Shown to the agent: its to-dos become the run's (a message that
   * joined meanwhile keeps its own), or its problem is recorded. Arrived after the agent stopped: the run keeps only
   * that it came and how many to-dos it had, since the agent never saw them and cannot have reported on them.
   */
  async adoptBackgroundPlan(runId: string, plan: { requirements: PlannedRequirement[] } | { problem: string }, at: Date, delivery: { shown: true } | { notShown: "arrived-after-stop" }): Promise<InterceptedRun> {
    const run = await this.loadRun(runId);
    if (!run) throw new Error(`Run '${runId}' not found.`);
    const startedAt = run.backgroundPlan?.startedAt ?? at.toISOString();
    if ("notShown" in delivery) {
      const unused = "problem" in plan ? {} : { unusedRequirements: plan.requirements.length };
      const updated: InterceptedRun = { ...run, backgroundPlan: { startedAt, arrivedAt: at.toISOString(), notShown: delivery.notShown, ...unused } };
      await writeJsonAtomic(this.runPath(runId), updated);
      return updated;
    }
    const backgroundPlan = { startedAt, arrivedAt: at.toISOString(), shownAt: at.toISOString() };
    // A message that joined while Council planned already added its to-dos; theirs keep their ids.
    const used = new Set((run.requirements ?? []).map((item) => item.id));
    const planned = "problem" in plan ? [] : plan.requirements.map((item) => {
      let id = item.id;
      for (let n = 2; used.has(id); n++) id = `${item.id}-${n}`;
      used.add(id);
      return { ...item, id };
    });
    const updated: InterceptedRun = "problem" in plan
      ? { ...run, planProblem: plan.problem, backgroundPlan }
      : { ...run, requirements: [...planned, ...(run.requirements ?? [])], backgroundPlan };
    await writeJsonAtomic(this.runPath(runId), updated);
    return updated;
  }

  /** The run stopped while Council was still planning in the background: whatever it plans is not used. */
  async recordBackgroundPlanUnfinished(runId: string): Promise<InterceptedRun> {
    const run = await this.loadRun(runId);
    if (!run) throw new Error(`Run '${runId}' not found.`);
    const updated: InterceptedRun = { ...run, backgroundPlan: { startedAt: run.backgroundPlan?.startedAt ?? new Date().toISOString(), notShown: "not-finished-at-stop" } };
    await writeJsonAtomic(this.runPath(runId), updated);
    return updated;
  }

  /** Records what runs for this prompt, or why the project's choice could not be used. */
  async recordSetup(runId: string, setup: RunSetup, problem?: string): Promise<InterceptedRun> {
    const run = await this.loadRun(runId);
    if (!run) throw new Error(`Run '${runId}' not found.`);
    const updated: InterceptedRun = { ...run, setup, ...(problem ? { setupProblem: problem } : {}) };
    await writeJsonAtomic(this.runPath(runId), updated);
    return updated;
  }

  /** Records stop-gate state on a run that stays active (the gate blocked the stop). */
  async recordGate(runId: string, gate: RunGateState): Promise<void> {
    const run = await this.loadRun(runId);
    if (!run) throw new Error(`Run '${runId}' not found.`);
    await writeJsonAtomic(this.runPath(runId), { ...run, gate });
  }

  /** Ends the session's active run, if any, and returns it. */
  async endActiveRun(sessionId: string, reason: RunEndReason, at: Date, gate?: RunGateState, receiptProblem?: string): Promise<InterceptedRun | undefined> {
    const session = await this.loadSession(sessionId);
    if (!session?.activeRunId) return undefined;
    const ended = await this.endRunById(session.activeRunId, reason, at, gate, receiptProblem);
    const { activeRunId: _ended, ...rest } = session;
    await writeJsonAtomic(this.sessionPath(sessionId), rest);
    return ended;
  }

  private async endRunById(runId: string, reason: RunEndReason, at: Date, gate?: RunGateState, receiptProblem?: string): Promise<InterceptedRun | undefined> {
    const run = await this.loadRun(runId);
    if (!run || run.status === "ended") return run;
    // A run that already has a receipt (a gated attempt, or an ending already recorded) keeps it: never a second one.
    let ending: RunEndingReceipt | undefined;
    if (this.options.onEnding && !gate?.receiptPath && !run.gate?.receiptPath) {
      try {
        ending = await this.options.onEnding(run, reason);
      } catch (error) {
        ending = { receiptProblem: `The receipt for this run could not be written: ${error instanceof Error ? error.message : String(error)}` };
      }
    }
    const nextGate: RunGateState | undefined = ending?.receiptPath
      ? { ...(gate ?? { blocks: 0, lastVerdict: "SKIPPED", reasons: ["This run was not checked."] }), receiptPath: ending.receiptPath }
      : gate;
    const endingProblem = receiptProblem ?? ending?.receiptProblem;
    const ended: InterceptedRun = {
      ...run,
      status: "ended",
      endedAt: at.toISOString(),
      endReason: reason,
      ...(nextGate ? { gate: nextGate } : {}),
      ...(endingProblem ? { receiptProblem: endingProblem } : {}),
    };
    await writeJsonAtomic(this.runPath(runId), ended);
    return ended;
  }

  private sessionPath(sessionId: string): string {
    return join(this.stateDir, "sessions", `${safeFileName(sessionId)}.json`);
  }

  private runPath(runId: string): string {
    return join(this.stateDir, "runs", `${safeFileName(runId)}.json`);
  }
}

export function safeFileName(id: string): string {
  return id.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 128) || "session";
}

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  // On Windows a rename onto a file another process is reading or replacing at that moment fails briefly with
  // EPERM, EACCES, or EBUSY. Retry a few times before giving up; leave no temporary file behind.
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(temporary, path);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 8 || (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY")) {
        await rm(temporary, { force: true }).catch(() => undefined);
        throw error;
      }
      await new Promise((done) => setTimeout(done, 15 * (attempt + 1)));
    }
  }
}
