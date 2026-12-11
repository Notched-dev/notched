import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { notchedHome } from "@notched/home";
import { lastCall } from "./transcript.js";

/**
 * Context guard: catches the two moments where measured sessions spent most on re-reading context they did not need
 * (measured on real sessions).
 *
 * - A fork (a subagent that inherits the whole conversation) started in a large context. Forks were 18.7% of one
 *   session's cost; their first call held a median 713k tokens against 52k for a fresh subagent. Claude Code adds a
 *   PreToolUse hook's context only alongside the tool's result, after the fork has already copied the conversation, so
 *   the guard stops the fork once and tells the agent why. The same call sent again goes through: the agent decides.
 * - A prompt after an idle hour in a large context. The prompt cache has expired, so that call writes the whole
 *   context again at 2x the input price, and every later call re-reads it. "normal" tells the user (a systemMessage,
 *   nothing for the agent); "strict" stops the prompt once and asks for /clear, and the same prompt sent again goes
 *   through.
 *
 * Only token counts and timestamps are read from the transcript, never content. The prompt is kept as a hash.
 */
export type ContextGuardLevel = "off" | "normal" | "strict";
export const CONTEXT_GUARD_FILE = "notched.context.json";
export const CONTEXT_GUARD_SCHEMA = "notched.context/1";

export interface ContextGuardLimits {
  /** A fork is stopped once from this context size. */
  forkTokens: number;
  /** A prompt counts as after an idle period when the last call was at least this long ago... */
  idleMs: number;
  /** ...and the context is at least this large. */
  idleTokens: number;
}

/** 150k: the point above which /clear saved 25 to 32% in the measured sessions. 1 hour: Claude Code's cache lifetime. */
export const DEFAULT_CONTEXT_GUARD_LIMITS: ContextGuardLimits = { forkTokens: 150_000, idleMs: 60 * 60_000, idleTokens: 150_000 };

export function contextGuardPath(environment: NodeJS.ProcessEnv = process.env): string {
  return join(notchedHome(environment), CONTEXT_GUARD_FILE);
}

/** The machine's guard level. A missing or unreadable file is "normal"; only a valid file turns it off or makes it strict. */
export async function readContextGuard(environment: NodeJS.ProcessEnv = process.env): Promise<ContextGuardLevel> {
  try {
    const value = JSON.parse(await readFile(contextGuardPath(environment), "utf8")) as Record<string, unknown>;
    if (value?.schema === CONTEXT_GUARD_SCHEMA && (value.level === "off" || value.level === "strict" || value.level === "normal")) return value.level;
  } catch {
    // Not set: normal.
  }
  return "normal";
}

export async function writeContextGuard(level: ContextGuardLevel, environment: NodeJS.ProcessEnv = process.env): Promise<string> {
  const path = contextGuardPath(environment);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify({ schema: CONTEXT_GUARD_SCHEMA, level }, null, 2)}\n`, "utf8");
  return path;
}

/** Claude Code's subagent tool (named Task in older versions) asked to fork the conversation. */
export function isFork(toolName: string | undefined, toolInput: Record<string, unknown> | undefined): boolean {
  return (toolName === "Agent" || toolName === "Task") && toolInput?.subagent_type === "fork";
}

/** What the guard already let through in a session, so a repeated fork call or prompt is not stopped twice. */
interface GuardState {
  allowedForks?: string[];
  allowedPrompts?: string[];
}

function statePath(stateDir: string, sessionFile: string): string {
  return join(stateDir, `${sessionFile}.guard.json`);
}

async function loadState(path: string): Promise<GuardState> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as GuardState;
  } catch {
    return {};
  }
}

/** Records the key, and says whether it was already there. Keeps the last 20 keys of each kind. */
async function seenBefore(path: string, kind: keyof GuardState, key: string): Promise<boolean> {
  const state = await loadState(path);
  const keys = state[kind] ?? [];
  if (keys.includes(key)) return true;
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify({ ...state, [kind]: [...keys, key].slice(-20) })}\n`, "utf8");
  return false;
}

const thousands = (tokens: number): string => `${Math.round(tokens / 1000)}k`;

export interface ForkCheck {
  tokens: number;
  /** Set when the fork is stopped: the message for the agent. */
  stop?: string;
}

/** PreToolUse for a fork: stop it once when the context is large. Undefined when there is nothing to check. */
export async function checkFork(options: { transcriptPath: string; stateDir: string; sessionFile: string; inputSha256: string; limits?: ContextGuardLimits }): Promise<ForkCheck | undefined> {
  const limits = options.limits ?? DEFAULT_CONTEXT_GUARD_LIMITS;
  const call = await lastCall(options.transcriptPath);
  if (!call) return undefined;
  if (call.tokens < limits.forkTokens) return { tokens: call.tokens };
  if (await seenBefore(statePath(options.stateDir, options.sessionFile), "allowedForks", options.inputSha256)) return { tokens: call.tokens };
  return {
    tokens: call.tokens,
    stop: `Notched context guard: a fork copies this whole conversation (about ${thousands(call.tokens)} tokens) and re-reads it on every one of its calls; measured, forks cost about 4.6 times more per call than a fresh subagent. If the task does not need this conversation, start a fresh subagent with a short, complete brief instead. If it does, send the same fork call again and it goes through.`,
  };
}

export interface IdleCheck {
  tokens: number;
  idleMinutes: number;
  /** strict: stop the prompt with this message for the user. */
  stop?: string;
  /** normal: show the user this message and let the prompt through. */
  notice?: string;
}

/** UserPromptSubmit: a prompt after an idle period in a large context. Undefined when not idle or not large. */
export async function checkIdlePrompt(options: { level: ContextGuardLevel; transcriptPath: string; stateDir: string; sessionFile: string; promptSha256: string; now: Date; limits?: ContextGuardLimits }): Promise<IdleCheck | undefined> {
  if (options.level === "off") return undefined;
  const limits = options.limits ?? DEFAULT_CONTEXT_GUARD_LIMITS;
  const call = await lastCall(options.transcriptPath);
  if (!call?.at || call.tokens < limits.idleTokens) return undefined;
  const idleMs = options.now.getTime() - call.at.getTime();
  if (idleMs < limits.idleMs) return undefined;
  const idleMinutes = Math.round(idleMs / 60_000);
  const idle = idleMinutes >= 120 ? `${Math.round(idleMinutes / 60)} hours` : idleMinutes >= 60 ? "an hour" : `${idleMinutes} minutes`;
  const facts = `this session was idle for ${idle} and holds about ${thousands(call.tokens)} tokens. Its prompt cache has expired, so this prompt writes all of it again (at twice the input price) and every later call re-reads it.`;
  if (options.level === "strict") {
    // Sent again after a stop: the user chose to continue here, so nothing more is said.
    if (await seenBefore(statePath(options.stateDir, options.sessionFile), "allowedPrompts", options.promptSha256)) return { tokens: call.tokens, idleMinutes };
    return { tokens: call.tokens, idleMinutes, stop: `Notched context guard stopped this prompt: ${facts} If it is a new task, run /clear and send it again. To continue in this session anyway, send the same prompt again.` };
  }
  return { tokens: call.tokens, idleMinutes, notice: `Notched: ${facts} If this is a new task, press Esc and run /clear first.` };
}
