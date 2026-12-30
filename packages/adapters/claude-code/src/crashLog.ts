/**
 * Hook crash log. The hook never blocks Claude Code because Notched itself failed (by design: no
 * `onFailure: "block"`), so a crash must at least be visible: each one appends a small record to
 * `<state dir>/crashes/hook.jsonl` (by default `.notched/claude-code/crashes/hook.jsonl`), which `notched doctor` and
 * Desktop report.
 *
 * A record holds when, which event and stage, the session and run ids, the error's name, code, and a shortened message,
 * and the built hook's source hash when it runs from a build. Never prompt text, tool input, file contents, environment
 * values, or keys: the message is cut short, anything it quotes from the hook input is replaced, and anything that
 * looks like a secret is redacted. The log sits in a subfolder so tools that read the session logs
 * (`<state dir>/*.jsonl`) do not take a crash for an event.
 *
 * Recording is best effort: it never throws and never changes the hook's exit code.
 */
import { appendFile, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { isNonProjectFolder } from "@notched/home";
import { HOOK_EVENTS, isRecord } from "./hookInput.js";
import { RunStore } from "./run.js";

export const HOOK_CRASH_SCHEMA = "notched.claude-code.crash/1";
/** Where in the hook it failed: the hook process as a whole, run state, the Stop gate, or live supervision. */
export type HookCrashStage = "hook" | "run-state" | "stop-gate" | "supervise";

export interface HookCrashRecord {
  schema: typeof HOOK_CRASH_SCHEMA;
  at: string;
  stage: HookCrashStage;
  event?: string;
  sessionId?: string;
  runId?: string;
  error: { name: string; code?: string; message: string };
  /** The built hook's source hash (hook-build.json next to hook.mjs); absent when the hook runs from source. */
  hookBuild?: string;
}

export interface HookCrashInput {
  error: unknown;
  stage: HookCrashStage;
  event?: string;
  sessionId?: string;
  runId?: string;
  /** The raw hook stdin. Used only to keep its text out of the record, never stored. */
  stdin?: string;
  environment?: NodeJS.ProcessEnv;
  now?: Date;
}

const MESSAGE_LIMIT = 300;
/** How much of a message is read for redaction before it is shortened to MESSAGE_LIMIT. */
const REDACT_LIMIT = 4000;
/** Rotated to hook.old.jsonl past this size, so a crash on every event cannot grow the log without bound. */
const LOG_LIMIT_BYTES = 512 * 1024;
const READ_LIMIT_BYTES = 2 * 1024 * 1024;
const QUOTE_WINDOW = 24;
const INPUT_KEYS_NOT_SENSITIVE = new Set(["hook_event_name", "session_id", "cwd", "transcript_path", "permission_mode", "tool_name", "tool_use_id"]);

export function hookCrashLogPath(stateDir: string): string {
  return join(stateDir, "crashes", "hook.jsonl");
}

/** Builds the record. Pure apart from reading `environment` for secret values to redact. */
export function buildHookCrashRecord(input: HookCrashInput, hookBuild?: string): HookCrashRecord {
  const error = input.error;
  const rawName = error instanceof Error ? error.name : "Thrown";
  const name = /^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(rawName) ? rawName : "Error";
  const rawCode = isRecord(error) ? error.code : undefined;
  const code = typeof rawCode === "string" && /^[A-Z][A-Z0-9_]{1,39}$/.test(rawCode) ? rawCode : undefined;
  let rawMessage: string;
  try {
    rawMessage = error instanceof Error ? error.message : String(error);
  } catch {
    rawMessage = "(the thrown value could not be described)";
  }
  const message = cleanCrashMessage(rawMessage, sensitiveStrings(input.stdin), input.environment ?? process.env);
  const event = input.event && ((HOOK_EVENTS as readonly string[]).includes(input.event) || /^[A-Za-z]{1,40}$/.test(input.event)) ? input.event : undefined;
  return {
    schema: HOOK_CRASH_SCHEMA,
    at: (input.now ?? new Date()).toISOString(),
    stage: input.stage,
    ...(event ? { event } : {}),
    ...(safeId(input.sessionId) ? { sessionId: input.sessionId! } : {}),
    ...(safeId(input.runId) ? { runId: input.runId! } : {}),
    error: { name, ...(code ? { code } : {}), message },
    ...(hookBuild ? { hookBuild } : {}),
  };
}

/** Appends one crash record to `<stateDir>/crashes/hook.jsonl`. Never throws. */
export async function recordHookCrash(stateDir: string, input: HookCrashInput): Promise<void> {
  try {
    const record = buildHookCrashRecord(input, await readHookBuild());
    const file = hookCrashLogPath(stateDir);
    await mkdir(dirname(file), { recursive: true });
    const size = await stat(file).then((info) => info.size, () => 0);
    if (size > LOG_LIMIT_BYTES) await rename(file, join(dirname(file), "hook.old.jsonl"));
    await appendFile(file, `${JSON.stringify(record)}\n`, "utf8");
  } catch {
    // Best effort: a crash log that cannot be written must not become a second failure.
  }
}

/**
 * For a crash outside the adapter's own handling (the hook process as a whole): finds the event, session, project, and
 * active run from the raw stdin as far as it can, then records. Writes nothing when no project folder is known, or in
 * a folder Notched stays out of (home folder, drive root, Notched's own folder). Never throws.
 */
export async function recordHookProcessCrash(input: {
  error: unknown;
  stdin?: string;
  logDir?: string;
  projectRoot?: string;
  environment?: NodeJS.ProcessEnv;
  now?: Date;
}): Promise<void> {
  try {
    const environment = input.environment ?? process.env;
    let value: unknown;
    try {
      value = input.stdin ? JSON.parse(input.stdin.replace(/^﻿/, "")) : undefined;
    } catch {
      value = undefined;
    }
    const fields = isRecord(value) ? value : {};
    const event = typeof fields.hook_event_name === "string" ? fields.hook_event_name : undefined;
    const sessionId = typeof fields.session_id === "string" ? fields.session_id : undefined;
    const cwd = typeof fields.cwd === "string" && fields.cwd ? fields.cwd : undefined;
    // The same rule as the rest of the hook: Claude Code's CLAUDE_PROJECT_DIR, else the input's cwd.
    const fromClaude = environment.CLAUDE_PROJECT_DIR?.trim() ? environment.CLAUDE_PROJECT_DIR : undefined;
    const root = input.projectRoot ?? fromClaude ?? cwd;
    if (!root) return;
    const projectRoot = resolve(root);
    if (isNonProjectFolder(projectRoot, environment)) return;
    const stateDir = resolve(projectRoot, input.logDir ?? ".notched/claude-code");
    if (input.logDir === undefined) await keepNotchedFolderIgnored(projectRoot);
    let runId: string | undefined;
    if (sessionId) runId = await new RunStore(stateDir).loadSession(sessionId).then((session) => session?.activeRunId, () => undefined);
    await recordHookCrash(stateDir, {
      error: input.error,
      stage: "hook",
      ...(event ? { event } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(runId ? { runId } : {}),
      ...(input.stdin !== undefined ? { stdin: input.stdin } : {}),
      environment,
      ...(input.now ? { now: input.now } : {}),
    });
  } catch {
    // Best effort, as above.
  }
}

export interface HookCrashSummary {
  /** Crashes recorded within the window. */
  count: number;
  days: number;
  /** The newest crash within the window. */
  latest?: HookCrashRecord;
  /** The crash log, for pointing the user at it. */
  path: string;
  /** Lines that were not crash records (corrupt or partial). */
  unreadable: number;
}

/** Counts the crashes recorded in the last `days` days (default 7). A missing log is zero crashes. Never throws. */
export async function readHookCrashes(stateDir: string, options: { now?: Date; days?: number } = {}): Promise<HookCrashSummary> {
  const days = options.days ?? 7;
  const since = (options.now ?? new Date()).getTime() - days * 24 * 60 * 60 * 1000;
  const path = hookCrashLogPath(stateDir);
  const summary: HookCrashSummary = { count: 0, days, path, unreadable: 0 };
  for (const file of [join(dirname(path), "hook.old.jsonl"), path]) {
    let text: string;
    try {
      if ((await stat(file)).size > READ_LIMIT_BYTES) {
        summary.unreadable += 1;
        continue;
      }
      text = await readFile(file, "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        summary.unreadable += 1;
        continue;
      }
      if (!isCrashRecord(value)) {
        summary.unreadable += 1;
        continue;
      }
      const at = Date.parse(value.at);
      if (!(at >= since)) continue;
      summary.count += 1;
      if (!summary.latest || at >= Date.parse(summary.latest.at)) summary.latest = value;
    }
  }
  return summary;
}

/** One plain sentence about recent crashes, or undefined when there were none. */
export function describeHookCrashes(summary: HookCrashSummary): string | undefined {
  if (summary.count === 0 || !summary.latest) return undefined;
  const latest = summary.latest;
  const where = [latest.event ? `${latest.event} event` : undefined, latest.stage !== "hook" ? stageName(latest.stage) : undefined].filter(Boolean).join(", ");
  const times = summary.count === 1 ? "once" : `${summary.count} times`;
  return `Notched's Claude Code hook crashed ${times} here in the last ${summary.days} days; Claude Code carried on each time without Notched's check. Latest: ${latest.at}${where ? ` (${where})` : ""}: ${latest.error.name}${latest.error.code ? ` ${latest.error.code}` : ""}: ${latest.error.message}. Details: ${summary.path}.`;
}

function stageName(stage: HookCrashStage): string {
  return { hook: "the hook", "run-state": "run state", "stop-gate": "the Stop gate", supervise: "live supervision" }[stage];
}

function isCrashRecord(value: unknown): value is HookCrashRecord {
  return isRecord(value) && value.schema === HOOK_CRASH_SCHEMA && typeof value.at === "string" && typeof value.stage === "string"
    && isRecord(value.error) && typeof value.error.name === "string" && typeof value.error.message === "string";
}

function safeId(value: string | undefined): boolean {
  return typeof value === "string" && /^[A-Za-z0-9._-]{1,128}$/.test(value);
}

/**
 * Shortens an error message and removes what must not be stored: text quoted from the hook input (prompt, tool input,
 * file contents), values of secret-looking environment variables, and anything shaped like a key or token.
 */
export function cleanCrashMessage(message: string, sensitive: readonly string[] = [], environment: NodeJS.ProcessEnv = process.env): string {
  // Redact first and shorten after: a secret cut in half is no longer a whole value, so it would slip past the
  // replacements below, and shrinking earlier text could then pull the piece inside the final limit. Very long messages
  // are cut first (redaction reads the text several times), and the possibly cut last word goes with the rest.
  let text = message;
  if (text.length > REDACT_LIMIT) text = text.slice(0, REDACT_LIMIT).replace(/[^\s"'`,;()[\]{}<>]*$/, "");
  for (const value of sensitive) if (value.length >= 8) text = text.split(value).join("[hook input]");
  text = replaceQuotedSpans(text, sensitive.filter((value) => value.length >= QUOTE_WINDOW));
  for (const [name, value] of Object.entries(environment)) {
    if (value && value.length >= 6 && /KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|COOKIE/i.test(name)) text = text.split(value).join("[redacted]");
  }
  text = redactSecrets(text).replace(/[\r\n\t]+/g, " ").trim();
  return text.length > MESSAGE_LIMIT ? `${text.slice(0, MESSAGE_LIMIT - 1)}…` : text || "(no message)";
}

/** Redacts text shaped like a key, token, password assignment, or private key. */
export function redactSecrets(text: string): string {
  return text
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[redacted]")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [redacted]")
    .replace(/\b([A-Za-z0-9_.-]*(?:key|token|secret|password|passwd|pwd|auth|credential)[A-Za-z0-9_.-]*)(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/gi, "$1$2[redacted]")
    .replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{12,}/g, "[redacted]")
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,})/g, "[redacted]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)?/g, "[redacted]")
    .replace(/(?=[A-Za-z0-9+_-]*\d)(?=[A-Za-z0-9+_-]*[A-Za-z])[A-Za-z0-9+_-]{40,}={0,2}/g, "[redacted]");
}

/** Replaces every run of the message that quotes at least QUOTE_WINDOW characters of a sensitive string. */
function replaceQuotedSpans(text: string, sensitive: readonly string[]): string {
  if (sensitive.length === 0 || text.length < QUOTE_WINDOW) return text;
  const covered = new Array<boolean>(text.length).fill(false);
  for (let start = 0; start + QUOTE_WINDOW <= text.length; start += 1) {
    const window = text.slice(start, start + QUOTE_WINDOW);
    if (sensitive.some((value) => value.includes(window))) covered.fill(true, start, start + QUOTE_WINDOW);
  }
  let out = "";
  for (let index = 0; index < text.length; index += 1) {
    if (!covered[index]) out += text[index];
    else if (index === 0 || !covered[index - 1]) out += "[hook input]";
  }
  return out;
}

/** The strings in the hook input that must not reach the record: prompt, tool input, and so on. */
function sensitiveStrings(stdin: string | undefined): string[] {
  if (!stdin) return [];
  let value: unknown;
  try {
    value = JSON.parse(stdin.replace(/^﻿/, ""));
  } catch {
    return [stdin];
  }
  const found: string[] = [];
  const visit = (item: unknown, key: string | undefined, depth: number): void => {
    if (typeof item === "string") {
      if (item.length >= 8 && !(key !== undefined && depth === 1 && INPUT_KEYS_NOT_SENSITIVE.has(key))) found.push(item);
    } else if (Array.isArray(item)) {
      if (depth < 8) for (const entry of item) visit(entry, undefined, depth + 1);
    } else if (isRecord(item)) {
      if (depth < 8) for (const [name, entry] of Object.entries(item)) visit(entry, name, depth + 1);
    }
  };
  visit(value, undefined, 0);
  return found;
}

/** The source hash of the built hook running this process, from hook-build.json next to hook.mjs. */
export async function readHookBuild(): Promise<string | undefined> {
  try {
    const script = process.argv[1];
    if (!script || basename(script) !== "hook.mjs") return undefined;
    const manifest: unknown = JSON.parse(await readFile(join(dirname(script), "hook-build.json"), "utf8"));
    const hash = isRecord(manifest) ? manifest.sourceHash : undefined;
    return typeof hash === "string" && /^sha256:[0-9a-f]{64}$/.test(hash) ? hash : undefined;
  } catch {
    return undefined;
  }
}

/** Same as hook.ts keepStateOutOfGit, kept here so this module does not import hook.ts. */
async function keepNotchedFolderIgnored(projectRoot: string): Promise<void> {
  try {
    await mkdir(join(projectRoot, ".notched"), { recursive: true });
    await writeFile(join(projectRoot, ".notched", ".gitignore"), "# Notched's local run records. Never committed.\n*\n", { flag: "wx" });
  } catch {
    // Already there, or the folder is not writable.
  }
}
