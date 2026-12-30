// Local-only feedback: the user marks an intervention right or wrong. One JSON line per answer in
// `.notched/feedback/<runId>.jsonl`; a newer answer for the same intervention replaces the older one when read.
//
// The page never writes files: the server validates the answer and appends it under the project's `.notched/`, with
// the same path, symlink, size, and atomicity care as the project-profile write. Nothing is sent anywhere.
import { appendFile, lstat, mkdir, readFile, readdir, realpath } from "node:fs/promises";
import { join, relative, sep } from "node:path";

export const FEEDBACK_SCHEMA = "notched.feedback/1";
/**
 * `asked-for` is not about Notched being right: the user asked for what the chicken in the run list shows ("right"), or
 * takes that back ("wrong"). It is left out of every right-or-wrong count.
 */
export const FEEDBACK_KINDS = ["gate-block", "live-block", "live-nudge", "final-review", "asked-for"] as const;
export type FeedbackKind = (typeof FEEDBACK_KINDS)[number];
export const FEEDBACK_VERDICTS = ["right", "wrong"] as const;
export type FeedbackVerdict = (typeof FEEDBACK_VERDICTS)[number];

const MAX_NOTE = 500;
const MAX_LINES = 2_000;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const RUN_ID = /^[A-Za-z0-9_-]{1,128}$/;
const ISO_UTC = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/;

export interface FeedbackAnswerView {
  /** Stable identity of the intervention: the newest answer for one key wins. */
  key: string;
  runId: string;
  kind: FeedbackKind;
  verdict: FeedbackVerdict;
  note: string | null;
  at: string;
  attempt: number | null;
  eventReceivedAt: string | null;
  rule: string | null;
  requirementId: string | null;
}

export interface FeedbackInput {
  runId: string;
  kind: FeedbackKind;
  verdict: FeedbackVerdict;
  note?: string;
  attempt?: number;
  eventReceivedAt?: string;
  rule?: string;
  requirementId?: string;
}

export interface FeedbackRead {
  answers: FeedbackAnswerView[];
  invalid: Array<{ file: string; line: number; error: string }>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isIso(value: unknown): value is string {
  return typeof value === "string" && ISO_UTC.test(value) && Number.isFinite(Date.parse(value));
}

/** The identity of one intervention: kind plus the attempt or the event's timestamp, and the rule/requirement. */
export function feedbackKey(answer: Pick<FeedbackAnswerView, "kind" | "attempt" | "eventReceivedAt" | "rule" | "requirementId">): string {
  const item = answer.attempt !== null ? `attempt:${answer.attempt}` : `event:${answer.eventReceivedAt ?? ""}`;
  return `${answer.kind}|${item}|${answer.rule ?? answer.requirementId ?? ""}`;
}

function view(value: unknown): { answer: FeedbackAnswerView; error: string } | { answer: null; error: string } {
  if (!isRecord(value)) return { answer: null, error: "The line is not a JSON object." };
  if (value["schema"] !== FEEDBACK_SCHEMA) return { answer: null, error: `schema must be '${FEEDBACK_SCHEMA}'.` };
  if (typeof value["runId"] !== "string" || !RUN_ID.test(value["runId"])) return { answer: null, error: "runId is not a valid run id." };
  const kind = value["kind"];
  if (typeof kind !== "string" || !(FEEDBACK_KINDS as readonly string[]).includes(kind)) return { answer: null, error: "kind is not one of gate-block, live-block, live-nudge, final-review, asked-for." };
  const verdict = value["verdict"];
  if (verdict !== "right" && verdict !== "wrong") return { answer: null, error: "verdict must be right or wrong." };
  if (!isIso(value["at"])) return { answer: null, error: "at must be an ISO UTC timestamp." };
  const note = value["note"];
  if (note !== undefined && (typeof note !== "string" || note.length > MAX_NOTE)) return { answer: null, error: `note must be a string of at most ${MAX_NOTE} characters when present.` };
  const attempt = value["attempt"];
  const eventReceivedAt = value["eventReceivedAt"];
  const rule = value["rule"];
  const requirementId = value["requirementId"];
  const live = kind === "live-block" || kind === "live-nudge";
  if (live) {
    if (!isIso(eventReceivedAt)) return { answer: null, error: "A live intervention needs eventReceivedAt (ISO UTC)." };
    if (typeof rule !== "string" || rule.trim().length === 0 || rule.length > 200) return { answer: null, error: "A live intervention needs a non-empty rule (200 characters or fewer)." };
    if (attempt !== undefined || requirementId !== undefined) return { answer: null, error: "A live intervention does not carry an attempt or requirementId." };
  } else {
    if (!Number.isSafeInteger(attempt) || (attempt as number) < 1) return { answer: null, error: "A Stop-gate or final-review answer needs a positive integer attempt." };
    if (eventReceivedAt !== undefined || rule !== undefined) return { answer: null, error: "A Stop-gate or final-review answer does not carry eventReceivedAt or rule." };
    if (kind === "final-review" && (typeof requirementId !== "string" || requirementId.trim().length === 0 || requirementId.length > 200)) {
      return { answer: null, error: "A final-review answer needs a non-empty requirementId (200 characters or fewer)." };
    }
    if ((kind === "gate-block" || kind === "asked-for") && requirementId !== undefined) return { answer: null, error: "A Stop-gate answer does not carry a requirementId." };
  }
  const answer: FeedbackAnswerView = {
    key: "",
    runId: value["runId"],
    kind: kind as FeedbackKind,
    verdict: verdict as FeedbackVerdict,
    note: typeof note === "string" && note.trim().length > 0 ? note.trim() : null,
    at: value["at"],
    attempt: live ? null : (attempt as number),
    eventReceivedAt: live ? (eventReceivedAt as string) : null,
    rule: live ? (rule as string) : null,
    requirementId: kind === "final-review" ? (requirementId as string) : null,
  };
  answer.key = feedbackKey(answer);
  return { answer, error: "" };
}

/** All answers across this project, newest answer per intervention only, sorted newest first. */
export async function readFeedback(projectRoot: string): Promise<FeedbackRead> {
  const invalid: FeedbackRead["invalid"] = [];
  const latest = new Map<string, FeedbackAnswerView>();
  let dir: string;
  try {
    dir = join(await realpath(projectRoot), ".notched", "feedback");
  } catch {
    return { answers: [], invalid };
  }
  let names: string[];
  try {
    names = (await readdir(dir)).filter((name) => name.endsWith(".jsonl")).sort();
  } catch {
    return { answers: [], invalid };
  }
  for (const name of names) {
    const runId = name.slice(0, -".jsonl".length);
    if (!RUN_ID.test(runId)) {
      invalid.push({ file: name, line: 0, error: "The file name is not a run id." });
      continue;
    }
    let text: string;
    try {
      const info = await lstat(join(dir, name));
      if (info.isSymbolicLink() || !info.isFile() || info.size > MAX_FILE_BYTES) {
        invalid.push({ file: name, line: 0, error: "The feedback file is not a regular file of a readable size." });
        continue;
      }
      text = await readFile(join(dir, name), "utf8");
    } catch {
      invalid.push({ file: name, line: 0, error: "The feedback file could not be read." });
      continue;
    }
    text.split("\n").slice(0, MAX_LINES).forEach((line, index) => {
      if (line.trim().length === 0) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line) as unknown;
      } catch {
        invalid.push({ file: name, line: index + 1, error: "The line is not valid JSON." });
        return;
      }
      const result = view(parsed);
      if (result.answer === null) {
        invalid.push({ file: name, line: index + 1, error: result.error });
        return;
      }
      if (result.answer.runId !== runId) {
        invalid.push({ file: name, line: index + 1, error: "runId does not match the file name." });
        return;
      }
      latest.set(result.answer.key, result.answer);
    });
  }
  return { answers: [...latest.values()].sort((left, right) => Date.parse(right.at) - Date.parse(left.at)), invalid };
}

/** The answers that concern one run. */
export async function readRunFeedback(projectRoot: string, runId: string): Promise<{ answers: FeedbackAnswerView[]; invalid: Array<{ file: string; line: number; error: string }> }> {
  const all = await readFeedback(projectRoot);
  return { answers: all.answers.filter((answer) => answer.runId === runId), invalid: all.invalid.filter((item) => item.file === `${runId}.jsonl`) };
}

/** Validates and appends one answer. The file is fixed to `.notched/feedback/<runId>.jsonl`. */
export async function appendFeedback(projectRoot: string, input: FeedbackInput): Promise<FeedbackAnswerView> {
  if (!RUN_ID.test(input.runId)) throw new Error("runId is not a valid run id.");
  if (!(FEEDBACK_KINDS as readonly string[]).includes(input.kind)) throw new Error("kind is not a valid intervention kind.");
  if (!(FEEDBACK_VERDICTS as readonly string[]).includes(input.verdict)) throw new Error("verdict must be right or wrong.");
  const note = typeof input.note === "string" ? input.note.trim() : "";
  if (note.length > MAX_NOTE) throw new Error(`The note is longer than ${MAX_NOTE} characters.`);
  const live = input.kind === "live-block" || input.kind === "live-nudge";
  if (live) {
    if (!isIso(input.eventReceivedAt)) throw new Error("A live intervention needs eventReceivedAt (ISO UTC).");
    if (typeof input.rule !== "string" || input.rule.trim().length === 0 || input.rule.length > 200) throw new Error("A live intervention needs a rule (200 characters or fewer).");
  } else {
    if (!Number.isSafeInteger(input.attempt) || (input.attempt as number) < 1) throw new Error("A Stop-gate or final-review answer needs a positive integer attempt.");
    if (input.kind === "final-review" && (typeof input.requirementId !== "string" || input.requirementId.trim().length === 0 || input.requirementId.length > 200)) {
      throw new Error("A final-review answer needs a requirementId.");
    }
  }
  const answer: FeedbackAnswerView = {
    key: "",
    runId: input.runId,
    kind: input.kind,
    verdict: input.verdict,
    note: note.length > 0 ? note : null,
    at: new Date().toISOString(),
    attempt: live ? null : input.attempt!,
    eventReceivedAt: live ? input.eventReceivedAt! : null,
    rule: live ? input.rule! : null,
    requirementId: input.kind === "final-review" ? input.requirementId! : null,
  };
  answer.key = feedbackKey(answer);

  const root = await realpath(projectRoot);
  const notched = join(root, ".notched");
  const existing = await lstat(notched).catch(() => undefined);
  if (existing?.isSymbolicLink()) throw new Error(".notched is a symlink; refusing to write feedback through it.");
  if (existing && !existing.isDirectory()) throw new Error(".notched is not a directory; refusing to write feedback.");
  const dir = join(notched, "feedback");
  await mkdir(dir, { recursive: true });
  const dirReal = await realpath(dir);
  const rel = relative(root, dirReal);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || rel.startsWith(sep)) throw new Error("The feedback directory resolves outside the project root.");
  const file = join(dirReal, `${input.runId}.jsonl`);
  const fileInfo = await lstat(file).catch(() => undefined);
  if (fileInfo?.isSymbolicLink()) throw new Error("The feedback file is a symlink; refusing to write through it.");
  if (fileInfo && !fileInfo.isFile()) throw new Error("The feedback file is not a regular file.");
  if (fileInfo && fileInfo.size > MAX_FILE_BYTES) throw new Error("The feedback file is too large to append to safely.");

  const line = `${JSON.stringify({
    schema: FEEDBACK_SCHEMA,
    runId: answer.runId,
    kind: answer.kind,
    verdict: answer.verdict,
    ...(answer.note !== null ? { note: answer.note } : {}),
    at: answer.at,
    ...(answer.attempt !== null ? { attempt: answer.attempt } : {}),
    ...(answer.eventReceivedAt !== null ? { eventReceivedAt: answer.eventReceivedAt } : {}),
    ...(answer.rule !== null ? { rule: answer.rule } : {}),
    ...(answer.requirementId !== null ? { requirementId: answer.requirementId } : {}),
  })}\n`;
  await appendFile(file, line, "utf8");
  return answer;
}

/** Counts for the Usage screen. A rate is only meaningful when at least one intervention was answered. */
export function feedbackSummary(answers: readonly FeedbackAnswerView[], windowStart: number | null): {
  answered: number;
  wrong: number;
  byKind: Array<{ kind: FeedbackKind; answered: number; wrong: number }>;
} {
  const inWindow = answers.filter((answer) => answer.kind !== "asked-for").filter((answer) => windowStart === null || Date.parse(answer.at) >= windowStart);
  const byKind = FEEDBACK_KINDS.map((kind) => {
    const items = inWindow.filter((answer) => answer.kind === kind);
    return { kind, answered: items.length, wrong: items.filter((answer) => answer.verdict === "wrong").length };
  }).filter((row) => row.answered > 0);
  return {
    answered: inWindow.length,
    wrong: inWindow.filter((answer) => answer.verdict === "wrong").length,
    byKind,
  };
}
