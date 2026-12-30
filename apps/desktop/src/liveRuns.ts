// Read-only view model for the real Claude Code run data recorded by Notched's hooks.
//
// Source of truth: <project root>/.notched/claude-code/ (sessions, runs, per-session JSONL event logs).
// This module only reads: it never writes, moves, or deletes runs or logs. Types and schema constants come from
// @notched/adapter-claude-code; nothing here redefines the adapter's record shapes.
import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import {
  EVENT_SCHEMA,
  HOOK_EVENTS,
  RUN_SCHEMA,
  SESSION_SCHEMA,
  isRecord,
  type HookEventName,
  type HookEventRecord,
  type InterceptedRun,
  type SessionState,
} from "@notched/adapter-claude-code";

const MAX_JSON_BYTES = 1_048_576;
const MAX_LOG_BYTES = 20_971_520;
const MAX_SESSIONS = 100;
const MAX_RUNS = 2_000;
const SHA256 = /^sha256:[0-9a-f]{64}$/;
const ISO_UTC = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/;
const END_REASONS = new Set(["stopped", "session-ended", "superseded", "gate-failed"]);
const EVENT_NAMES = new Set<string>(HOOK_EVENTS);
const TEST_LIKE = /\b(test|tests|typecheck|tsc|lint|vitest|jest|mocha|playwright)\b/i;

export interface LiveEventView {
  index: number;
  receivedAt: string;
  event: HookEventName;
  runId?: string;
  tool?: string;
  path?: string;
  command?: string;
  commandTruncated?: boolean;
  decision: "observed" | "denied";
  reason?: string;
  promptSha256?: string;
  promptLength?: number;
  stopHookActive?: boolean;
  inputSha256?: string;
  /** Claude Code's id for the tool call, when it gave one. */
  toolUseId?: string;
  /** Live supervision acted on this event: which rule and whether it nudged or blocked. */
  /** held: a nudge decided before the action, delivered on that call's PostToolUse (a second record). */
  supervisor?: { action: "nudge" | "block"; rule: string; held?: true };
}

export interface LiveRunView {
  runId: string;
  flowId: string;
  sessionId: string;
  status: "active" | "ended";
  startedAt: string;
  endedAt?: string;
  endReason?: string;
  durationMs: number;
  prompt: { sha256: string; length: number; shortHash: string };
  counts: { toolCalls: number; denials: number; testLikeCommands: number };
  events: LiveEventView[];
}

export interface LiveSessionView {
  sessionId: string;
  flowId: string;
  status: "active" | "ended";
  activeRunId: string | null;
  startedAt?: string;
  endedAt?: string;
  durationMs: number | null;
  runs: LiveRunView[];
  outsideEventCount: number;
}

export interface LiveOutsideEvent {
  sessionId: string;
  /** null means the event carried no run ID; a value means it named a run that has no record. */
  runId: string | null;
  event: LiveEventView;
}

export interface LiveRunsSnapshot {
  available: boolean;
  reason?: string;
  generatedAt: string;
  stateLocation: string;
  totals: {
    sessions: number;
    runs: number;
    activeRuns: number;
    events: number;
    deniedEvents: number;
    eventsOutsideRuns: number;
    testLikeCommands: number;
  };
  sessions: LiveSessionView[];
  unlistedRuns: LiveRunView[];
  outsideEvents: LiveOutsideEvent[];
  skipped: { files: number; lines: number; partialLines: number };
  notes: string[];
}

/**
 * Finds the project root by walking up from a start directory for repository markers, or from
 * NOTCHED_PROJECT_ROOT when set. Used only to locate `.notched/claude-code`; the Desktop never writes there.
 */
export async function findProjectRoot(startDir: string): Promise<string> {
  const override = process.env["NOTCHED_PROJECT_ROOT"];
  if (override && override.trim().length > 0) return resolve(override);
  let directory = resolve(startDir);
  for (let depth = 0; depth < 10; depth += 1) {
    if ((await exists(join(directory, ".git"))) || (await exists(join(directory, "pnpm-workspace.yaml")))) return directory;
    const parent = resolve(directory, "..");
    if (parent === directory) break;
    directory = parent;
  }
  return process.cwd();
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

function within(base: string, target: string): boolean {
  return target === base || target.startsWith(`${base}${sep}`);
}

/** Resolves the real path of an existing entry; undefined when it does not exist or cannot be resolved. */
async function realOrUndefined(path: string): Promise<string | undefined> {
  try {
    return await realpath(path);
  } catch {
    return undefined;
  }
}

function isIso(value: unknown): value is string {
  return typeof value === "string" && ISO_UTC.test(value) && Number.isFinite(Date.parse(value));
}

function isNonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function optionalNonEmpty(value: unknown): boolean {
  return value === undefined || isNonEmpty(value);
}

function optionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

function optionalBoolean(value: unknown): boolean {
  return value === undefined || typeof value === "boolean";
}

function parseSession(value: unknown): SessionState | undefined {
  if (!isRecord(value) || value.schema !== SESSION_SCHEMA) return undefined;
  if (!isNonEmpty(value.sessionId) || !isNonEmpty(value.flowId)) return undefined;
  if (!Array.isArray(value.runIds) || !value.runIds.every(isNonEmpty)) return undefined;
  if (!optionalNonEmpty(value.activeRunId)) return undefined;
  return value as unknown as SessionState;
}

function parseRun(value: unknown): InterceptedRun | undefined {
  if (!isRecord(value) || value.schema !== RUN_SCHEMA) return undefined;
  if (!isNonEmpty(value.runId) || !isNonEmpty(value.flowId) || !isNonEmpty(value.sessionId)) return undefined;
  if (value.status !== "active" && value.status !== "ended") return undefined;
  if (!isIso(value.startedAt)) return undefined;
  const prompt = value.prompt;
  if (!isRecord(prompt) || !SHA256.test(String(prompt.sha256)) || !Number.isInteger(prompt.length) || (prompt.length as number) < 0) {
    return undefined;
  }
  if (value.status === "ended") {
    if (!isIso(value.endedAt) || !isNonEmpty(value.endReason) || !END_REASONS.has(value.endReason)) return undefined;
  } else if (value.endedAt !== undefined || value.endReason !== undefined) {
    return undefined;
  }
  return value as unknown as InterceptedRun;
}

function parseEvent(value: unknown): HookEventRecord | undefined {
  if (!isRecord(value) || value.schema !== EVENT_SCHEMA) return undefined;
  if (!isNonEmpty(value.sessionId) || !isIso(value.receivedAt)) return undefined;
  if (typeof value.event !== "string" || !EVENT_NAMES.has(value.event)) return undefined;
  if (value.decision !== "observed" && value.decision !== "denied") return undefined;
  if (value.decision === "denied" && !isNonEmpty(value.reason)) return undefined;
  if (!optionalNonEmpty(value.runId)) return undefined;
  if (!optionalString(value.tool) || !optionalString(value.path) || !optionalString(value.command)) return undefined;
  if (!optionalString(value.reason)) return undefined;
  if (!optionalBoolean(value.commandTruncated) || !optionalBoolean(value.stopHookActive)) return undefined;
  if (value.inputSha256 !== undefined && !SHA256.test(String(value.inputSha256))) return undefined;
  if (value.promptSha256 !== undefined && !SHA256.test(String(value.promptSha256))) return undefined;
  if (value.promptLength !== undefined && (!Number.isInteger(value.promptLength) || (value.promptLength as number) < 0)) return undefined;
  if (value.supervisor !== undefined) {
    const supervisor = value.supervisor;
    if (!isRecord(supervisor)) return undefined;
    if (supervisor["action"] !== "nudge" && supervisor["action"] !== "block") return undefined;
    if (typeof supervisor["rule"] !== "string" || supervisor["rule"].trim().length === 0 || supervisor["rule"].length > 200) return undefined;
  }
  return value as unknown as HookEventRecord;
}

function toEventView(record: HookEventRecord, index: number): LiveEventView {
  return {
    index,
    receivedAt: record.receivedAt,
    event: record.event,
    ...(record.runId ? { runId: record.runId } : {}),
    ...(record.tool ? { tool: record.tool } : {}),
    ...(record.path ? { path: record.path } : {}),
    ...(record.command ? { command: record.command, ...(record.commandTruncated ? { commandTruncated: true } : {}) } : {}),
    decision: record.decision,
    ...(record.reason ? { reason: record.reason } : {}),
    ...(record.promptSha256 ? { promptSha256: record.promptSha256 } : {}),
    ...(record.promptLength !== undefined ? { promptLength: record.promptLength } : {}),
    ...(record.stopHookActive !== undefined ? { stopHookActive: record.stopHookActive } : {}),
    ...(record.inputSha256 ? { inputSha256: record.inputSha256 } : {}),
    ...(typeof record.toolUseId === "string" && record.toolUseId.length <= 200 ? { toolUseId: record.toolUseId } : {}),
    ...(record.supervisor ? { supervisor: { action: record.supervisor.action, rule: record.supervisor.rule, ...(record.supervisor.held ? { held: true as const } : {}) } } : {}),
  };
}

/** An action Notched stopped. A denied Stop is the gate holding the agent, which the attempts show. */
function isDeniedAction(event: LiveEventView): boolean {
  return event.decision === "denied" && event.event !== "Stop";
}

function countTestLike(events: LiveEventView[]): number {
  return events.filter((event) => event.tool === "Bash" && event.command !== undefined && TEST_LIKE.test(event.command)).length;
}

function toRunView(run: InterceptedRun, events: LiveEventView[]): LiveRunView {
  const end = run.endedAt ?? new Date().toISOString();
  const durationMs = Math.max(0, Date.parse(end) - Date.parse(run.startedAt));
  return {
    runId: run.runId,
    flowId: run.flowId,
    sessionId: run.sessionId,
    status: run.status,
    startedAt: run.startedAt,
    ...(run.endedAt ? { endedAt: run.endedAt } : {}),
    ...(run.endReason ? { endReason: run.endReason } : {}),
    durationMs,
    prompt: { sha256: run.prompt.sha256, length: run.prompt.length, shortHash: `${run.prompt.sha256.slice(0, 19)}…` },
    counts: {
      toolCalls: events.filter((event) => event.tool !== undefined).length,
      denials: events.filter(isDeniedAction).length,
      testLikeCommands: countTestLike(events),
    },
    events,
  };
}

/** Finished runs already read by this process. A record is read again when its file's size or modified time changes. */
const endedRuns = new Map<string, { stamp: string; run: InterceptedRun }>();

export async function loadLiveRuns(startDir: string): Promise<LiveRunsSnapshot> {
  const generatedAt = new Date().toISOString();
  const notes = [
    "Prompt text is never stored. Each run records only a shortened SHA-256 and the prompt length.",
    "Test-like command counts are a simple text match on recorded Bash commands; they are not evidence that a check passed.",
    "These events were recorded by Notched's Claude Code hooks. They are real run data, not the simulated sample runs.",
    "Everything here is read-only. The Desktop never writes, moves, or deletes run data.",
  ];
  const root = await findProjectRoot(startDir);
  const rootReal = await realOrUndefined(root);
  const statePath = join(root, ".notched", "claude-code");
  const stateReal = await realOrUndefined(statePath);
  if (!rootReal || !stateReal || !within(rootReal, stateReal)) {
    return {
      available: false,
      reason: `No readable Claude Code state under ${join(".notched", "claude-code")} for this project. The hooks may not be installed, or no session has run yet.`,
      generatedAt,
      stateLocation: join(".notched", "claude-code"),
      totals: { sessions: 0, runs: 0, activeRuns: 0, events: 0, deniedEvents: 0, eventsOutsideRuns: 0, testLikeCommands: 0 },
      sessions: [],
      unlistedRuns: [],
      outsideEvents: [],
      skipped: { files: 0, lines: 0, partialLines: 0 },
      notes,
    };
  }

  const skipped = { files: 0, lines: 0, partialLines: 0 };
  const sessions = new Map<string, SessionState>();
  const runs = new Map<string, InterceptedRun>();
  const eventsByRun = new Map<string, LiveEventView[]>();
  const outsideEvents: LiveOutsideEvent[] = [];
  const allEvents: Array<{ sessionId: string; event: LiveEventView }> = [];

  const sessionDir = join(stateReal, "sessions");
  for (const entry of await safeDirectory(sessionDir, MAX_SESSIONS, skipped)) {
    if (!entry.endsWith(".json")) continue;
    const value = await readJsonFile(join(sessionDir, entry), stateReal, skipped);
    if (value === undefined) continue;
    const session = parseSession(value);
    if (!session || session.sessionId !== entry.slice(0, -".json".length)) {
      skipped.files += 1;
      continue;
    }
    sessions.set(session.sessionId, session);
  }

  const runDir = join(stateReal, "runs");
  for (const entry of await safeDirectory(runDir, MAX_RUNS, skipped)) {
    if (!entry.endsWith(".json")) continue;
    const path = join(runDir, entry);
    const stamp = await lstat(path).then((info) => `${info.mtimeMs}:${info.size}`, () => undefined);
    const kept = endedRuns.get(path);
    if (kept && kept.stamp === stamp) {
      runs.set(kept.run.runId, kept.run);
      continue;
    }
    const value = await readJsonFile(path, stateReal, skipped);
    if (value === undefined) continue;
    const run = parseRun(value);
    if (!run || run.runId !== entry.slice(0, -".json".length)) {
      skipped.files += 1;
      continue;
    }
    runs.set(run.runId, run);
    // Stamped before the read, so a file written while it was read is read again next time.
    if (run.status === "ended" && stamp) endedRuns.set(path, { stamp, run });
  }

  for (const entry of await safeDirectory(stateReal, MAX_SESSIONS * 4, skipped)) {
    if (!entry.endsWith(".jsonl")) continue;
    const filePath = join(stateReal, entry);
    const fileReal = await realOrUndefined(filePath);
    if (!fileReal || !within(stateReal, fileReal)) {
      skipped.files += 1;
      continue;
    }
    const info = await lstat(filePath).catch(() => undefined);
    if (!info || !info.isFile()) {
      skipped.files += 1;
      continue;
    }
    if (info.size > MAX_LOG_BYTES) {
      skipped.files += 1;
      continue;
    }
    let text: string;
    try {
      text = await readFile(filePath, "utf8");
    } catch {
      skipped.files += 1;
      continue;
    }
    const segments = text.split("\n");
    const endsWithNewline = text.endsWith("\n");
    for (let index = 0; index < segments.length; index += 1) {
      const line = segments[index]!;
      if (line.trim().length === 0) continue;
      const isFinalSegment = index === segments.length - 1 && !endsWithNewline;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        if (isFinalSegment) skipped.partialLines += 1;
        else skipped.lines += 1;
        continue;
      }
      const record = parseEvent(parsed);
      if (!record) {
        skipped.lines += 1;
        continue;
      }
      allEvents.push({ sessionId: record.sessionId, event: toEventView(record, index) });
    }
  }

  for (const { sessionId, event } of allEvents) {
    const runId = event.runId;
    if (runId && runs.has(runId) && runs.get(runId)!.sessionId === sessionId) {
      const list = eventsByRun.get(runId) ?? [];
      list.push(event);
      eventsByRun.set(runId, list);
    } else {
      outsideEvents.push({ sessionId, runId: runId ?? null, event });
    }
  }

  const sessionViews: LiveSessionView[] = [];
  const listedRunIds = new Set<string>();
  for (const session of sessions.values()) {
    const sessionRuns: InterceptedRun[] = [];
    for (const runId of session.runIds) {
      const run = runs.get(runId);
      if (run && run.sessionId === session.sessionId) {
        sessionRuns.push(run);
        listedRunIds.add(run.runId);
      }
    }
    for (const run of runs.values()) {
      if (run.sessionId === session.sessionId && !listedRunIds.has(run.runId)) {
        sessionRuns.push(run);
        listedRunIds.add(run.runId);
      }
    }
    sessionRuns.sort((left, right) => Date.parse(left.startedAt) - Date.parse(right.startedAt));
    const runViews = sessionRuns.map((run) => toRunView(run, eventsByRun.get(run.runId) ?? []));
    const outsideForSession = outsideEvents.filter((event) => event.sessionId === session.sessionId).length;
    const starts = runViews.map((run) => Date.parse(run.startedAt));
    const ends = runViews.map((run) => Date.parse(run.endedAt ?? new Date().toISOString()));
    sessionViews.push({
      sessionId: session.sessionId,
      flowId: session.flowId,
      status: runViews.some((run) => run.status === "active") ? "active" : "ended",
      activeRunId: session.activeRunId ?? null,
      ...(starts.length > 0 ? { startedAt: new Date(Math.min(...starts)).toISOString() } : {}),
      ...(ends.length > 0 ? { endedAt: new Date(Math.max(...ends)).toISOString() } : {}),
      durationMs: starts.length > 0 ? Math.max(0, Math.max(...ends) - Math.min(...starts)) : null,
      runs: runViews,
      outsideEventCount: outsideForSession,
    });
  }
  sessionViews.sort((left, right) => Date.parse(right.endedAt ?? right.startedAt ?? generatedAt) - Date.parse(left.endedAt ?? left.startedAt ?? generatedAt));

  const unlistedRuns = [...runs.values()]
    .filter((run) => !listedRunIds.has(run.runId))
    .sort((left, right) => Date.parse(left.startedAt) - Date.parse(right.startedAt))
    .map((run) => toRunView(run, eventsByRun.get(run.runId) ?? []));

  const runViewsAll = [...sessionViews.flatMap((session) => session.runs), ...unlistedRuns];
  const eventCount = allEvents.length;
  const deniedEvents = runViewsAll.reduce((total, run) => total + run.counts.denials, 0)
    + outsideEvents.filter((entry) => isDeniedAction(entry.event)).length;
  const testLikeCommands = runViewsAll.reduce((total, run) => total + run.counts.testLikeCommands, 0);

  return {
    available: true,
    generatedAt,
    stateLocation: join(".notched", "claude-code"),
    totals: {
      sessions: sessionViews.length,
      runs: runViewsAll.length,
      activeRuns: runViewsAll.filter((run) => run.status === "active").length,
      events: eventCount,
      deniedEvents,
      eventsOutsideRuns: outsideEvents.length,
      testLikeCommands,
    },
    sessions: sessionViews,
    unlistedRuns,
    outsideEvents: outsideEvents.sort((left, right) => Date.parse(left.event.receivedAt) - Date.parse(right.event.receivedAt)),
    skipped,
    notes,
  };
}

async function safeDirectory(path: string, limit: number, skipped: { files: number }): Promise<string[]> {
  const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
  const names: string[] = [];
  for (const entry of entries) {
    if (names.length >= limit) {
      skipped.files += 1;
      continue;
    }
    if (!entry.isFile()) continue;
    names.push(entry.name);
  }
  return names.sort();
}

async function readJsonFile(path: string, stateReal: string, skipped: { files: number }): Promise<unknown> {
  const fileReal = await realOrUndefined(path);
  if (!fileReal || !within(stateReal, fileReal)) {
    skipped.files += 1;
    return undefined;
  }
  const info = await lstat(path).catch(() => undefined);
  if (!info || !info.isFile() || info.size > MAX_JSON_BYTES) {
    skipped.files += 1;
    return undefined;
  }
  try {
    return JSON.parse(await readFile(path, "utf8")) as unknown;
  } catch {
    skipped.files += 1;
    return undefined;
  }
}
