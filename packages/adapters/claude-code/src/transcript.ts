import { open } from "node:fs/promises";
import { isRecord } from "./hookInput.js";

/**
 * The recent conversation before a prompt, read from Claude Code's session transcript (`transcript_path` in hook
 * input). Planning a short reply such as "yes, go" needs the message it answers.
 *
 * The transcript is Claude Code's own JSONL file and its format is **not documented**, so this is best effort:
 * only top-level `user` and `assistant` lines with plain text are used (no thinking, tool results, or side chains).
 * The one kind of tool call kept is a question put to the user: AskUserQuestion's questions, or a tool whose input
 * has an `ask` (the desktop app's end-of-turn box). The user's short reply ("Yes, fix it") answers that question, not
 * the agent's prose, so each question is placed at the end of the agent's message and is never cut when shortening.
 * Anything unexpected is skipped. When nothing usable is found, the result is undefined and the caller plans from the
 * prompt alone.
 */
export interface RecentConversation {
  /** Oldest first, each line prefixed with its role. */
  text: string;
  messages: number;
  /** True when older messages were left out or a message was shortened to fit the limits. */
  truncated: boolean;
}

export interface RecentConversationOptions {
  /** The prompt being planned; a trailing copy of it in the transcript is dropped. */
  prompt?: string;
  maxMessages?: number;
  maxChars?: number;
  maxCharsPerMessage?: number;
  /** How much of the end of the transcript file to read. */
  maxBytes?: number;
}

export async function readRecentConversation(transcriptPath: string, options: RecentConversationOptions = {}): Promise<RecentConversation | undefined> {
  const maxMessages = options.maxMessages ?? 4;
  // slice(-0) would keep every message: zero means none.
  if (maxMessages <= 0) return undefined;
  const maxChars = options.maxChars ?? 4000;
  const perMessage = options.maxCharsPerMessage ?? 1500;
  const tail = await readTail(transcriptPath, options.maxBytes ?? 2 * 1024 * 1024);
  if (tail === undefined) return undefined;

  const messages: Array<{ role: "user" | "assistant"; text: string; asks: string[] }> = [];
  for (const line of tail.split("\n")) {
    const message = transcriptMessage(line);
    if (!message) continue;
    const last = messages.at(-1);
    // Claude Code writes one line per content block; join consecutive content from the same role.
    if (last && last.role === message.role) {
      last.text = [last.text, message.text].filter(Boolean).join("\n");
      last.asks.push(...message.asks);
    } else messages.push(message);
  }
  if (options.prompt !== undefined && messages.at(-1)?.role === "user" && messages.at(-1)!.text.trim() === options.prompt.trim()) messages.pop();
  if (messages.length === 0) return undefined;

  let truncated = messages.length > maxMessages;
  const chosen: string[] = [];
  let used = 0;
  for (const message of messages.slice(-maxMessages).reverse()) {
    const prefix = `${message.role === "user" ? "User" : "Agent"}: `;
    // A question put to the user goes last and is kept whole (up to the overall limit): it is what a reply answers.
    const asked = message.asks.length ? `${message.text.trim() ? "\n" : ""}${message.asks.map((ask) => `[Asked the user: ${ask}]`).join("\n")}` : "";
    const keptAsk = asked.slice(-Math.max(0, maxChars - prefix.length - 3));
    const room = (limit: number) => Math.max(0, limit - keptAsk.length);
    let text = message.text.trim();
    if (text.length > room(perMessage)) {
      // Keep the end: a reply usually answers the proposal or question at the end of the previous message.
      text = room(perMessage) > 0 ? `...${text.slice(-room(perMessage))}` : "";
      truncated = true;
    }
    let line = `${prefix}${text}${keptAsk}`;
    if (used + line.length > maxChars) {
      truncated = true;
      // The newest message is the one a short reply answers: keep its end rather than send nothing.
      if (chosen.length > 0) break;
      const left = room(maxChars - prefix.length - 3);
      line = `${prefix}${left > 0 ? `...${message.text.trim().slice(-left)}` : ""}${keptAsk}`;
    }
    chosen.unshift(line);
    used += line.length;
  }
  if (chosen.length === 0) return undefined;
  return { text: chosen.join("\n\n"), messages: chosen.length, truncated };
}

function transcriptMessage(line: string): { role: "user" | "assistant"; text: string; asks: string[] } | undefined {
  if (!line.trim()) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isRecord(value) || (value.type !== "user" && value.type !== "assistant") || value.isSidechain === true || !isRecord(value.message)) return undefined;
  const role = value.message.role;
  if (role !== value.type) return undefined;
  const content = value.message.content;
  let text = "";
  const asks: string[] = [];
  if (typeof content === "string") text = content;
  else if (Array.isArray(content)) {
    text = content.filter((block): block is { type: "text"; text: string } => isRecord(block) && block.type === "text" && typeof block.text === "string").map((block) => block.text).join("\n");
    if (role === "assistant") for (const block of content) asks.push(...questionsIn(block));
  }
  if (!text.trim() && asks.length === 0) return undefined;
  return { role: role as "user" | "assistant", text: text.trim() ? text : "", asks };
}

/** Questions a tool call puts to the user, each with its answer choices when it has them. */
function questionsIn(block: unknown): string[] {
  if (!isRecord(block) || block.type !== "tool_use" || !isRecord(block.input)) return [];
  const input = block.input;
  const labels = (options: unknown) => Array.isArray(options) ? options.flatMap((option) => isRecord(option) && typeof option.label === "string" && option.label.trim() ? [option.label.trim()] : []) : [];
  const withChoices = (question: string, choices: string[]) => choices.length ? `${question} (choices: ${choices.join(" / ")})` : question;
  const found: string[] = [];
  // The desktop app's end-of-turn box: { ask, actions: [{ label }] }.
  if (typeof input.ask === "string" && input.ask.trim()) found.push(withChoices(input.ask.trim(), labels(input.actions)));
  // Claude Code's AskUserQuestion: { questions: [{ question, options: [{ label }] }] }.
  if (Array.isArray(input.questions)) {
    for (const question of input.questions) {
      if (isRecord(question) && typeof question.question === "string" && question.question.trim()) found.push(withChoices(question.question.trim(), labels(question.options)));
    }
  }
  return found;
}

/**
 * How many tokens the session's context held at its last API call: that call's input, cache writes and cache reads,
 * from the usage Claude Code records on each assistant message. Counts only, never content. Undefined when the
 * transcript cannot be read or has no usage near its end.
 */
export async function contextTokens(transcriptPath: string, maxBytes = 1024 * 1024): Promise<number | undefined> {
  return (await lastCall(transcriptPath, maxBytes))?.tokens;
}

/**
 * The session's last main-thread API call: its context size (as contextTokens) and, when the transcript records it,
 * when it was made. Undefined when the transcript cannot be read or has no such call near its end.
 */
export async function lastCall(transcriptPath: string, maxBytes = 1024 * 1024): Promise<{ tokens: number; at?: Date } | undefined> {
  const tail = await readTail(transcriptPath, maxBytes);
  if (!tail) return undefined;
  const lines = tail.split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]!;
    if (!line.includes('"usage"')) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isObject(value) || value.type !== "assistant" || value.isSidechain === true || !isObject(value.message) || !isObject(value.message.usage)) continue;
    const usage = value.message.usage;
    const count = (key: string): number => (typeof usage[key] === "number" && Number.isFinite(usage[key]) ? (usage[key] as number) : 0);
    const total = count("input_tokens") + count("cache_creation_input_tokens") + count("cache_read_input_tokens");
    if (total <= 0) continue;
    const at = typeof value.timestamp === "string" ? new Date(value.timestamp) : undefined;
    return at && !Number.isNaN(at.getTime()) ? { tokens: total, at } : { tokens: total };
  }
  return undefined;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readTail(path: string, maxBytes: number): Promise<string | undefined> {
  let handle;
  try {
    handle = await open(path, "r");
    const { size } = await handle.stat();
    const start = Math.max(0, size - maxBytes);
    const buffer = Buffer.alloc(size - start);
    await handle.read(buffer, 0, buffer.length, start);
    let text = buffer.toString("utf8");
    // A partial first line is dropped when reading from the middle of the file.
    if (start > 0) text = text.slice(text.indexOf("\n") + 1);
    return text;
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * True when Claude Code took this prompt as a message sent while the agent was still working (a mid-turn message),
 * not as a new turn. Observed in Claude Code 2.1 (undocumented, so best effort): every prompt is first written as a
 * `queue-operation` "enqueue" line with the prompt as `content`. A prompt that starts a turn is taken off the queue
 * ("dequeue", which names no content and takes the oldest queued prompt) before the UserPromptSubmit hook runs; a
 * mid-turn message stays queued until it is "remove"d later (reason "absorbed_mid_turn"). So the queue is replayed
 * from the transcript's tail, and the prompt is mid-turn when it is still queued. An unreadable transcript, no queue
 * lines, or a prompt not in the queue gives false, and the caller treats the prompt as a new turn.
 */
export async function isMidTurnMessage(transcriptPath: string, prompt: string, maxBytes = 2 * 1024 * 1024): Promise<boolean> {
  const tail = await readTail(transcriptPath, maxBytes);
  if (tail === undefined || !prompt.trim()) return false;
  const queued: string[] = [];
  for (const line of tail.split("\n")) {
    if (!line.includes("queue-operation")) continue;
    let value: unknown;
    try { value = JSON.parse(line); } catch { continue; }
    if (!isRecord(value) || value.type !== "queue-operation") continue;
    const content = typeof value.content === "string" ? value.content : undefined;
    if (value.operation === "enqueue") queued.push(content ?? "");
    else if (value.operation === "dequeue") {
      // A dequeue that names its prompt takes that one; otherwise the oldest. Read from the middle of the file, a
      // dequeue can come before its enqueue was read; it then takes nothing.
      const index = content !== undefined ? queued.indexOf(content) : 0;
      if (index >= 0 && queued.length > 0) queued.splice(index, 1);
    } else if (value.operation === "remove" && content !== undefined) {
      const index = queued.indexOf(content);
      if (index >= 0) queued.splice(index, 1);
    }
  }
  return queued.includes(prompt);
}
