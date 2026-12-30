/**
 * "Notched was wrong here": the agent may list mistakes Notched made (an invented to-do, a missed check, a message that
 * said something untrue) in the optional `notchedWrong` field of its report. The Stop hook copies them to one file for
 * the whole computer, `<Notched home>/mistakes.jsonl`, so they can be read and fixed.
 *
 * An entry is the agent's claim, not proof, and it changes nothing about the run: not the verdict, not a block, not a
 * to-do. It is never written into a receipt and never sent anywhere. Text that looks like a key is redacted.
 *
 * The file is append only, so two sessions can write to it at once: an entry is one line, and confirming or rejecting
 * one adds a line with its new state.
 */
import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { notchedHome } from "@notched/home";
import { redactSecrets } from "./crashLog.js";
import { isRecord } from "./hookInput.js";
import { safeFileName } from "./run.js";

export const MISTAKE_SCHEMA = "notched.mistake/1";
export const MISTAKE_STATE_SCHEMA = "notched.mistake-state/1";
export const MISTAKE_PARTS = ["to-do", "block", "nudge", "checks", "message", "other"] as const;
export type MistakePart = (typeof MISTAKE_PARTS)[number];
export type MistakeState = "open" | "confirmed" | "rejected";

export const MAX_MISTAKE_TEXT = 500;
export const MAX_MISTAKES_PER_RUN = 10;
const MAX_REPORT_BYTES = 256 * 1024;
const FIELDS = new Set(["part", "about", "did", "shouldHave"]);

export interface ReportedMistake {
  part: MistakePart;
  /** The to-do id or rule it is about. */
  about?: string;
  did: string;
  shouldHave: string;
}

export interface Mistake extends ReportedMistake {
  schema: typeof MISTAKE_SCHEMA;
  id: string;
  at: string;
  project: string;
  runId: string;
  profile?: { id: string; version: string };
  notched: string;
  by: "agent";
  state: MistakeState;
}

export function mistakesPath(environment: NodeJS.ProcessEnv = process.env): string {
  return join(notchedHome(environment), "mistakes.jsonl");
}

/** Checks a report's `notchedWrong` list. Each invalid entry is named and left out; the valid ones are kept. */
export function parseNotchedWrong(value: unknown): { entries: ReportedMistake[]; dropped: string[] } {
  if (value === undefined) return { entries: [], dropped: [] };
  if (!Array.isArray(value)) return { entries: [], dropped: ["notchedWrong must be a list."] };
  const entries: ReportedMistake[] = [];
  const dropped: string[] = [];
  value.forEach((item: unknown, index) => {
    const problem = entryProblem(item);
    if (problem) {
      dropped.push(`notchedWrong[${index}] ${problem}`);
      return;
    }
    const { part, about, did, shouldHave } = item as ReportedMistake;
    entries.push({ part, ...(about === undefined ? {} : { about: about.trim() }), did: did.trim(), shouldHave: shouldHave.trim() });
  });
  return { entries, dropped };
}

function entryProblem(item: unknown): string | undefined {
  if (!isRecord(item)) return "must be an object.";
  const unknown = Object.keys(item).find((key) => !FIELDS.has(key));
  if (unknown !== undefined) return `has unknown field '${unknown.slice(0, 40)}'.`;
  if (!MISTAKE_PARTS.includes(item["part"] as MistakePart)) return `part must be one of ${MISTAKE_PARTS.join(", ")}.`;
  for (const name of ["did", "shouldHave"] as const) {
    const text = item[name];
    if (typeof text !== "string" || text.trim().length === 0) return `${name} must be a non-empty string.`;
    if (text.length > MAX_MISTAKE_TEXT) return `${name} is longer than ${MAX_MISTAKE_TEXT} characters.`;
  }
  const about = item["about"];
  if (about !== undefined && (typeof about !== "string" || about.length > MAX_MISTAKE_TEXT)) return `about must be a string of at most ${MAX_MISTAKE_TEXT} characters.`;
  return undefined;
}

export interface RecordMistakesInput {
  stateDir: string;
  projectRoot: string;
  runId: string;
  profile?: { id: string; version: string };
  notchedVersion: string;
  now?: Date;
  environment?: NodeJS.ProcessEnv;
}

/**
 * Copies the run's report entries to the mistakes file. The same entry is kept once per run, and a run keeps at most
 * MAX_MISTAKES_PER_RUN. Returns what was left out and why, for the user to see.
 */
export async function recordMistakes(input: RecordMistakesInput): Promise<{ added: number; dropped: string[] }> {
  let value: unknown;
  try {
    const bytes = await readFile(join(input.stateDir, "reports", `${safeFileName(input.runId)}.json`));
    if (bytes.length > MAX_REPORT_BYTES) return { added: 0, dropped: [] };
    value = JSON.parse(bytes.toString("utf8").replace(/^﻿/, ""));
  } catch {
    // No report, or one the gate will itself name as unreadable.
    return { added: 0, dropped: [] };
  }
  if (!isRecord(value) || value["runId"] !== input.runId) return { added: 0, dropped: [] };
  const { entries, dropped } = parseNotchedWrong(value["notchedWrong"]);
  if (entries.length === 0) return { added: 0, dropped };

  const environment = input.environment ?? process.env;
  const known = new Set((await readMistakes(environment)).filter((item) => item.runId === input.runId).map((item) => item.id));
  const clean = (text: string): string => redactSecrets(text).replace(/[\r\n\t]+/g, " ");
  const lines: string[] = [];
  for (const [index, entry] of entries.entries()) {
    const id = createHash("sha256").update(JSON.stringify([input.runId, entry.part, entry.about ?? "", entry.did, entry.shouldHave])).digest("hex").slice(0, 12);
    if (known.has(id)) continue;
    if (known.size >= MAX_MISTAKES_PER_RUN) {
      dropped.push(`${entries.length - index} more: a run keeps at most ${MAX_MISTAKES_PER_RUN}.`);
      break;
    }
    known.add(id);
    const record: Mistake = {
      schema: MISTAKE_SCHEMA,
      id,
      at: (input.now ?? new Date()).toISOString(),
      project: input.projectRoot,
      runId: input.runId,
      ...(input.profile ? { profile: input.profile } : {}),
      notched: input.notchedVersion,
      part: entry.part,
      ...(entry.about === undefined ? {} : { about: clean(entry.about) }),
      did: clean(entry.did),
      shouldHave: clean(entry.shouldHave),
      by: "agent",
      state: "open",
    };
    lines.push(`${JSON.stringify(record)}\n`);
  }
  if (lines.length > 0) {
    await mkdir(notchedHome(environment), { recursive: true });
    await appendFile(mistakesPath(environment), lines.join(""), "utf8");
  }
  return { added: lines.length, dropped };
}

/** Every recorded mistake with its current state, oldest first. Lines that cannot be read are skipped. */
export async function readMistakes(environment: NodeJS.ProcessEnv = process.env): Promise<Mistake[]> {
  let text: string;
  try {
    text = await readFile(mistakesPath(environment), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const mistakes = new Map<string, Mistake>();
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(value) || typeof value["id"] !== "string") continue;
    if (value["schema"] === MISTAKE_SCHEMA && MISTAKE_PARTS.includes(value["part"] as MistakePart) && typeof value["did"] === "string") {
      if (!mistakes.has(value["id"])) mistakes.set(value["id"], value as unknown as Mistake);
    } else if (value["schema"] === MISTAKE_STATE_SCHEMA && (value["state"] === "confirmed" || value["state"] === "rejected")) {
      const found = mistakes.get(value["id"]);
      if (found) mistakes.set(value["id"], { ...found, state: value["state"] });
    }
  }
  return [...mistakes.values()];
}

/** Marks one mistake confirmed or rejected. False when there is no entry with that id. */
export async function setMistakeState(id: string, state: Exclude<MistakeState, "open">, environment: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  if (!(await readMistakes(environment)).some((item) => item.id === id)) return false;
  await appendFile(mistakesPath(environment), `${JSON.stringify({ schema: MISTAKE_STATE_SCHEMA, id, state, at: new Date().toISOString() })}\n`, "utf8");
  return true;
}

export interface MistakeGroup {
  part: MistakePart;
  mistakes: Mistake[];
}

/** Grouped by part, the most frequent part first, the newest entry first within a part. */
export function groupMistakes(mistakes: readonly Mistake[]): MistakeGroup[] {
  return MISTAKE_PARTS.map((part) => ({ part, mistakes: mistakes.filter((item) => item.part === part).reverse() }))
    .filter((group) => group.mistakes.length > 0)
    .sort((a, b) => b.mistakes.length - a.mistakes.length);
}

export function describeMistakes(mistakes: readonly Mistake[]): string[] {
  if (mistakes.length === 0) return ["No mistakes recorded. The agent records one in its report's notchedWrong list."];
  const lines = [`${mistakes.length} recorded mistake${mistakes.length === 1 ? "" : "s"} (the agent's claims until you confirm or reject them):`];
  for (const group of groupMistakes(mistakes)) {
    lines.push("", `${group.part} (${group.mistakes.length})`);
    for (const item of group.mistakes) {
      lines.push(`  ${item.id}  ${item.state}  ${item.at.slice(0, 10)}  ${item.project}${item.about ? `  about ${item.about}` : ""}`);
      lines.push(`    did: ${item.did}`, `    should have: ${item.shouldHave}`);
    }
  }
  lines.push("", "Mark one with: notched mistakes confirm <id>  or  notched mistakes reject <id>");
  return lines;
}
