import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { notchedHome } from "@notched/home";

/**
 * Reply style: an opt-in request that the agent write its replies to the user concisely. Off by default.
 *
 * Why: in measured sessions output is 10 to 18% of the price-weighted cost, and the
 * caveman project's own benchmark found a plain "be concise" instruction gets nearly all of its terse-mode savings in
 * reply text. Notched asks once per context (at SessionStart: a new session, /clear, or a compaction), never with every
 * prompt, so the request itself is read cheaply from the cache.
 *
 * It is a request, not enforcement: Notched does not check or rewrite replies. Code, commands, paths, errors and
 * anything written to files stay as they would be.
 */
export const REPLY_STYLE_FILE = "notched.replies.json";
export const REPLY_STYLE_SCHEMA = "notched.replies/1";
export type ReplyStyle = "normal" | "concise";

export const CONCISE_REPLIES_LINE =
  "[Notched] The user turned on concise replies. In what you write to the user: no filler, pleasantries, or restating the request; say each thing once; short sentences and lists are fine. Keep code, commands, paths, error text, numbers and negations exact. Write fully and plainly for security warnings, irreversible actions, ordered steps, and anything saved to files (code, comments, commits, docs).";

export function replyStylePath(environment: NodeJS.ProcessEnv = process.env): string {
  return join(notchedHome(environment), REPLY_STYLE_FILE);
}

/** The machine's reply style. A missing, unreadable or invalid file is "normal": the request is only made on purpose. */
export async function readReplyStyle(environment: NodeJS.ProcessEnv = process.env): Promise<ReplyStyle> {
  try {
    const value = JSON.parse(await readFile(replyStylePath(environment), "utf8")) as unknown;
    if (typeof value === "object" && value !== null && (value as Record<string, unknown>).schema === REPLY_STYLE_SCHEMA && (value as Record<string, unknown>).style === "concise") return "concise";
  } catch {
    // Not set, or not readable: normal.
  }
  return "normal";
}

export async function writeReplyStyle(style: ReplyStyle, environment: NodeJS.ProcessEnv = process.env): Promise<string> {
  const path = replyStylePath(environment);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify({ schema: REPLY_STYLE_SCHEMA, style }, null, 2)}\n`, "utf8");
  return path;
}

/** Whether a session start leaves the agent without the request: a new session, a /clear or a compaction. */
export function startsFreshContext(source: string | undefined): boolean {
  return source === undefined || source === "startup" || source === "clear" || source === "compact";
}
