// What a run teaches Notched about the project, written to the machine-local project notes (see projectNotes in
// @notched/home). Learning never blocks or fails a run: an error is swallowed and the run carries on.
import type { CheckRunResult } from "@notched/checks";
import { readProjectNotes, recordProjectNotes, type NoteUpdate } from "@notched/home";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";

// A source path in check output: test runners, compilers and linters name the file where something broke.
const OUTPUT_PATH = /(?:[A-Za-z]:)?[\w./\\-]*[\w-]\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|cs|rb|php|swift|vue|svelte)\b/g;
const MAX_HOTSPOTS_PER_RUN = 5;

/**
 * The project files a failing check's output points at. Only files that exist in the project, outside dependency and
 * build folders, at most MAX_HOTSPOTS_PER_RUN, so a long stack trace through node_modules adds nothing.
 */
export function filesNamedInOutput(projectRoot: string, output: string): string[] {
  const root = resolve(projectRoot);
  const found: string[] = [];
  for (const match of output.matchAll(OUTPUT_PATH)) {
    const raw = match[0].replace(/^\.\//, "");
    const absolute = isAbsolute(raw) ? resolve(raw) : resolve(root, raw);
    const path = relative(root, absolute).replaceAll("\\", "/");
    if (!path || path.startsWith("..") || isAbsolute(path) || /(^|\/)(node_modules|dist|build|\.git|\.notched|vendor|target)\//.test(path)) continue;
    if (found.includes(path) || !existsSync(absolute)) continue;
    found.push(path);
    if (found.length >= MAX_HOTSPOTS_PER_RUN) break;
  }
  return found;
}

/** After the gate's checks: how long each takes and how often it fails, so planning and steering know the project's checks. */
export async function learnFromChecks(projectRoot: string, runId: string, checkRuns: readonly CheckRunResult[], environment: NodeJS.ProcessEnv = process.env): Promise<void> {
  // A reused PASS (same tree as an earlier pass) was not run now: it says nothing new about time or failure rate.
  const ran = checkRuns.filter((item) => (item.status === "PASS" || item.status === "FAIL") && item.reusedFrom === undefined);
  if (ran.length === 0) return;
  try {
    const before = new Map((await readProjectNotes(projectRoot, { environment })).map((note) => [note.id, note]));
    const updates: NoteUpdate[] = ran.map((item) => {
      const old = before.get(`check:${item.checkId}`)?.data ?? {};
      const passes = (old.passes ?? 0) + (item.status === "PASS" ? 1 : 0);
      const fails = (old.fails ?? 0) + (item.status === "FAIL" ? 1 : 0);
      const seconds = Math.max(1, Math.round(item.durationMs / 1000));
      const command = item.argv.join(" ").slice(0, 80);
      return {
        kind: "check", key: item.checkId, source: runId, data: { passes, fails, lastSeconds: seconds },
        text: `'${item.checkId}' (${command}) takes about ${seconds} s; ${item.status === "PASS" ? "passed" : "failed"} last time, failed in ${fails} of ${passes + fails} runs seen`,
      };
    });
    // Where failing checks point: a file counts once per run, and is shown to models only after two runs (see
    // describeProjectNotes), so one bad run does not mark a file.
    const failing = ran.filter((item) => item.status === "FAIL");
    const named = new Map<string, Set<string>>();
    for (const item of failing) {
      const output = await readFile(resolve(projectRoot, item.evidenceRef), "utf8").catch(() => "");
      for (const path of filesNamedInOutput(projectRoot, output.slice(-20_000))) (named.get(path) ?? named.set(path, new Set()).get(path)!).add(item.checkId);
    }
    for (const [path, checks] of named) {
      if (!/^[\w.:/@-]{1,80}$/.test(path)) continue;
      const runs = (before.get(`hotspot:${path}`)?.data?.runs ?? 0) + 1;
      updates.push({ kind: "hotspot", key: path, source: runId, data: { runs }, text: `${path}: failing ${[...checks].join(", ")} output pointed here in ${runs} run${runs === 1 ? "" : "s"}` });
    }
    await recordProjectNotes(projectRoot, updates, { environment });
  } catch {
    // Notes are a help, never a reason for a run to fail.
  }
}

/** When steering corrected the agent: what it said, so later runs see where agents drift in this project. */
export async function learnFromSteering(projectRoot: string, runId: string, verdict: "steer" | "stop", message: string, environment: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (!message.trim()) return;
  try {
    const key = createHash("sha256").update(message.trim().toLowerCase()).digest("hex").slice(0, 12);
    await recordProjectNotes(projectRoot, [{ kind: "drift", key, source: runId, text: `${verdict === "stop" ? "stopped" : "steered"}: ${message}` }], { environment });
  } catch {
    // As above.
  }
}

// Phrases a standing instruction usually has: "never ...", "always ...", "from now on", "don't touch ...".
const STANDING = /\b(?:never|always|from now on|going forward|from here on|do not ever|don't ever|dont ever|stop (?:using|doing|touching|adding|running)|(?:do not|don't|dont) (?:touch|change|edit|modify|delete|remove|commit|push|use|run|add|mention))\b/i;

/**
 * Sentences in the user's prompt that read like a standing rule for this project ("never push to main", "don't touch
 * the migrations"). Only the sentence itself is kept, at most 200 characters, and only as a suggestion: the user keeps
 * or dismisses it in Desktop, and no model sees it before they keep it. Pasted blocks and quoted lines are skipped,
 * since they are someone else's words.
 */
export function standingRulesIn(prompt: string): string[] {
  const own = prompt
    .replace(/<([a-z_-]+)[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/```[\s\S]*?```/g, " ")
    .split("\n").filter((line) => !/^\s*>/.test(line)).join("\n");
  const found: string[] = [];
  for (const raw of own.split(/(?<=[.!?])\s+|\n+/)) {
    const sentence = raw.replace(/\s+/g, " ").trim();
    if (sentence.length < 12 || sentence.length > 200 || sentence.endsWith("?") || !STANDING.test(sentence)) continue;
    if (!found.includes(sentence)) found.push(sentence);
    if (found.length >= 3) break;
  }
  return found;
}

/** At a prompt: suggest its standing rules as notes for the user to keep. */
export async function learnFromPrompt(projectRoot: string, runId: string, prompt: string, environment: NodeJS.ProcessEnv = process.env): Promise<void> {
  const rules = standingRulesIn(prompt);
  if (rules.length === 0) return;
  try {
    await recordProjectNotes(projectRoot, rules.map((text) => ({
      kind: "correction" as const, key: createHash("sha256").update(text.toLowerCase()).digest("hex").slice(0, 12), source: runId, text, suggested: true,
    })), { environment });
  } catch {
    // As above.
  }
}
