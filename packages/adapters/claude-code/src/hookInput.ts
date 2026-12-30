/**
 * Parsing for the JSON Claude Code writes to a command hook's stdin.
 *
 * Claude Code owns this format and adds fields over time, so unknown fields are ignored rather than rejected.
 * Only the fields Notched relies on are validated. If a required field is missing, parsing fails and the caller
 * decides how to fail (see hook.ts).
 */

/** PostToolUseFailure: Claude Code sends it instead of PostToolUse when a tool call fails (a command that exits non-zero). */
export const HOOK_EVENTS = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure", "Stop", "SubagentStop", "SessionEnd"] as const;
export type HookEventName = (typeof HOOK_EVENTS)[number];

export interface HookInput {
  sessionId: string;
  event: HookEventName;
  cwd: string;
  toolName?: string;
  toolInput?: Record<string, unknown>;
  /** PreToolUse/PostToolUse: Claude Code's id for this tool call, the same on both events, when given. */
  toolUseId?: string;
  /** Stop/SubagentStop: true when Claude is already continuing because a Stop hook blocked it. */
  stopHookActive?: boolean;
  /**
   * Stop: what the agent started in the background and is still running, one short line each. Newer Claude Code versions
   * only; absent means unknown. Kept in memory only; never written to logs.
   */
  stillRunning?: string[];
  /** UserPromptSubmit: the submitted prompt text. Kept in memory only; never written to logs. */
  prompt?: string;
  /**
   * Path of Claude Code's session transcript, when given. Notched reads it to plan a prompt, and at a stop or before a
   * tool call only for the size and time of the last call (token counts, never content).
   */
  transcriptPath?: string;
  /** SessionStart: why the session started (startup, resume, clear, compact), when given. */
  source?: string;
}

export type HookInputParse = { ok: true; input: HookInput } | { ok: false; error: string };

export function parseHookInput(raw: string): HookInputParse {
  let value: unknown;
  try {
    // Some Windows shells prepend a UTF-8 byte-order mark when piping text to a program.
    value = JSON.parse(raw.replace(/^﻿/, ""));
  } catch {
    return { ok: false, error: "Hook input is not valid JSON." };
  }
  if (!isRecord(value)) return { ok: false, error: "Hook input must be a JSON object." };
  const { session_id: sessionId, hook_event_name: event, cwd } = value;
  if (typeof sessionId !== "string" || sessionId.length === 0) return { ok: false, error: "Hook input has no session_id." };
  if (typeof event !== "string" || !(HOOK_EVENTS as readonly string[]).includes(event)) {
    return { ok: false, error: `Unsupported hook_event_name ${JSON.stringify(event)}.` };
  }
  if (typeof cwd !== "string" || cwd.length === 0) return { ok: false, error: "Hook input has no cwd." };

  const input: HookInput = { sessionId, event: event as HookEventName, cwd };
  // The failure's error text is not kept: it can hold file contents or secrets.
  if (event === "PreToolUse" || event === "PostToolUse" || event === "PostToolUseFailure") {
    if (typeof value.tool_name !== "string" || value.tool_name.length === 0) return { ok: false, error: `${event} input has no tool_name.` };
    if (!isRecord(value.tool_input)) return { ok: false, error: `${event} input has no tool_input object.` };
    input.toolName = value.tool_name;
    input.toolInput = value.tool_input;
    if (typeof value.tool_use_id === "string" && value.tool_use_id.length > 0 && value.tool_use_id.length <= 200) input.toolUseId = value.tool_use_id;
  }
  if (event === "UserPromptSubmit") {
    if (typeof value.prompt !== "string") return { ok: false, error: "UserPromptSubmit input has no prompt." };
    input.prompt = value.prompt;
  }
  if ((event === "UserPromptSubmit" || event === "Stop" || event === "PreToolUse") && typeof value.transcript_path === "string" && value.transcript_path.length > 0) input.transcriptPath = value.transcript_path;
  if (event === "SessionStart" && typeof value.source === "string" && value.source.length > 0 && value.source.length <= 40) input.source = value.source;
  if ((event === "Stop" || event === "SubagentStop") && typeof value.stop_hook_active === "boolean") {
    input.stopHookActive = value.stop_hook_active;
  }
  if (event === "Stop" && Array.isArray(value.background_tasks)) {
    const running = value.background_tasks.filter((task): task is Record<string, unknown> => isRecord(task) && task.status === "running").map(taskLine);
    if (running.length > 0) input.stillRunning = running;
  }
  return { ok: true, input };
}

function taskLine(task: Record<string, unknown>): string {
  const text = [task.description, task.type].find((value): value is string => typeof value === "string" && value.trim().length > 0) ?? "a background task";
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > 80 ? `${line.slice(0, 77)}...` : line;
}

/** File-oriented Claude Code tools and the tool_input field that names their target path. */
export const FILE_TOOL_PATH_FIELDS: Readonly<Record<string, string>> = {
  Read: "file_path",
  Write: "file_path",
  Edit: "file_path",
  MultiEdit: "file_path",
  NotebookEdit: "notebook_path",
};

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
