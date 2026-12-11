import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  DEFAULT_KEEP_DAYS,
  RESEARCH_SETTINGS_SCHEMA,
  listResearchCaptures,
  purgeExpiredResearch,
  readResearchSettings,
  researchSettingsPath,
  researchStore,
  validateResearchSettings,
  type ResearchCapture,
  type ResearchSettings,
} from "@notched/adapter-claude-code";
import { parseCaptureLabels, supervisorCasesFromCapture, validateCases } from "@notched/bench";
import { projectKey } from "@notched/home";

/**
 * `notched research capture|captures|show|case|purge`: the user's side of research capture. Capture keeps the full
 * evidence of each gated run in the chosen projects, outside those projects, until it expires; these commands switch
 * it, list and read what was kept, turn a run into bench cases with labels the user gives, and delete what expired.
 */
export interface ResearchCommandInput {
  command: string;
  /** Positional words after the command (`on`, a run ID). */
  words: string[];
  option: (name: string) => string | undefined;
  flag: (name: string) => boolean;
  cwd: string;
  environment?: NodeJS.ProcessEnv;
  now?: Date;
}

export const RESEARCH_CAPTURE_USAGE = [
  "notched research capture [status|on|off] [--project <dir> | --all] [--keep-days <1-365>]",
  "notched research captures",
  "notched research show <runId> [--attempt <n>] [--full]",
  "notched research case <runId> [--attempt <n>] --labels <id>=SUPPORTED|CONTRADICTED|UNVERIFIED[,...] --out <file>",
  "notched research purge",
].join("\n");

export async function runResearchCaptureCommand(input: ResearchCommandInput): Promise<string> {
  const environment = input.environment ?? process.env;
  switch (input.command) {
    case "capture": return captureSwitch(input, environment);
    case "captures": return listCaptures(environment, input.now ?? new Date());
    case "show": return showCapture(input, environment);
    case "case": return caseFromCapture(input, environment);
    case "purge": {
      const { deleted } = await purgeExpiredResearch(environment, input.now ?? new Date());
      return deleted.length === 0 ? "Nothing has expired." : `Deleted ${deleted.length} expired file(s) from ${researchStore(environment)}.`;
    }
    default: throw new Error(`Unknown research command '${input.command}'.\n${RESEARCH_CAPTURE_USAGE}`);
  }
}

async function captureSwitch(input: ResearchCommandInput, environment: NodeJS.ProcessEnv): Promise<string> {
  const action = input.words[0] ?? "status";
  const read = await readResearchSettings(environment);
  if (read.state === "invalid") throw new Error(`${read.path} is invalid: ${read.errors.join(" ")} Fix or delete it first.`);
  const current = read.state === "ok" ? read.settings : undefined;
  if (action === "status") return describeSettings(current, environment);
  if (action !== "on" && action !== "off") throw new Error(`research capture takes status, on, or off, not '${action}'.`);
  const all = input.flag("--all");
  const project = resolve(input.option("--project") ?? input.cwd);
  const keepText = input.option("--keep-days");
  const keepDays = keepText === undefined ? current?.keepDays ?? DEFAULT_KEEP_DAYS : Number(keepText);

  let next: ResearchSettings | undefined;
  if (action === "on") {
    const projects = all ? "all" as const : current?.projects === "all" ? "all" as const : [...(current?.projects ?? []).filter((item) => projectKey(item) !== projectKey(project)), project];
    next = { schema: RESEARCH_SETTINGS_SCHEMA, projects, keepDays };
  } else {
    if (!current) return "Research capture is already off.";
    if (all) next = undefined;
    else if (current.projects === "all") throw new Error("Capture is on for every project. Turn it off with --all, then on for the projects you want.");
    else {
      const projects = current.projects.filter((item) => projectKey(item) !== projectKey(project));
      next = projects.length > 0 ? { ...current, projects } : undefined;
    }
  }
  const path = researchSettingsPath(environment);
  if (next) {
    const { errors } = validateResearchSettings(next);
    if (errors.length > 0) throw new Error(errors.join(" "));
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, `${JSON.stringify(next, null, 2)}\n`);
  } else {
    await rm(path, { force: true });
  }
  return `${describeSettings(next, environment)}\nCaptures already kept stay until they expire (\`notched research purge\` deletes expired ones).`;
}

function describeSettings(settings: ResearchSettings | undefined, environment: NodeJS.ProcessEnv): string {
  if (!settings) return "Research capture is off: Notched keeps no prompt text, diffs, or check output beyond its usual records.";
  const which = settings.projects === "all" ? "every project on this machine" : settings.projects.join(", ");
  return [
    `Research capture is on for ${which}.`,
    `Each gated run's prompt text, diff, check output, the agent's claims, and the verdicts are kept for ${settings.keepDays} day(s) in ${researchStore(environment)}.`,
    "They stay on this machine: nothing sends them anywhere. The receipts are unchanged and kept as before.",
  ].join("\n");
}

async function listCaptures(environment: NodeJS.ProcessEnv, now: Date): Promise<string> {
  const listed = await listResearchCaptures(environment);
  if (listed.length === 0) return `No captures in ${researchStore(environment)}.`;
  const lines: string[] = [];
  for (const item of listed) {
    if ("problem" in item) { lines.push(`${item.file}: ${item.problem}`); continue; }
    const capture = item.capture;
    const days = Math.max(0, Math.ceil((Date.parse(capture.keepUntil) - now.getTime()) / 86_400_000));
    const review = new Map((capture.verdicts.review ?? []).map((finding) => [finding.requirementId, finding.status]));
    const claims = capture.claims.map((claim) => `${claim.requirementId} ${claim.status}${review.has(claim.requirementId) ? ` (review: ${review.get(claim.requirementId)})` : ""}`);
    lines.push(
      `${capture.runId} attempt ${capture.attempt}  ${capture.capturedAt}  gate ${capture.verdicts.gate}  ${capture.project}`,
      `  ${capture.profile.id}@${capture.profile.version} ${capture.profile.intensityId}; ${capture.evidence.changedFiles.length} changed file(s); ${capture.prompt === undefined ? "no prompt text" : "prompt kept"}; expires in ${days} day(s)`,
      `  claims: ${claims.join("; ") || "none"}`,
    );
  }
  return lines.join("\n");
}

async function findCapture(runId: string | undefined, attemptText: string | undefined, environment: NodeJS.ProcessEnv): Promise<ResearchCapture> {
  if (!runId) throw new Error("Name the run: its run ID (or the start of it), as `notched research captures` lists it.");
  const matches = (await listResearchCaptures(environment))
    .flatMap((item) => ("capture" in item ? [item.capture] : []))
    .filter((capture) => capture.runId.startsWith(runId) && (attemptText === undefined || capture.attempt === Number(attemptText)));
  const runs = new Set(matches.map((capture) => capture.runId));
  if (runs.size === 0) throw new Error(`No capture for run '${runId}'${attemptText ? ` attempt ${attemptText}` : ""}.`);
  if (runs.size > 1) throw new Error(`'${runId}' matches more than one run: ${[...runs].join(", ")}.`);
  // Without --attempt, the last attempt: the one that ended the run.
  return matches.sort((a, b) => b.attempt - a.attempt)[0]!;
}

async function showCapture(input: ResearchCommandInput, environment: NodeJS.ProcessEnv): Promise<string> {
  const capture = await findCapture(input.words[0], input.option("--attempt"), environment);
  if (input.flag("--full")) return JSON.stringify(capture, null, 2);
  const review = capture.verdicts.review ?? [];
  return [
    `Run ${capture.runId} attempt ${capture.attempt} (${capture.project}), captured ${capture.capturedAt}, kept until ${capture.keepUntil}.`,
    `Profile: ${capture.profile.id}@${capture.profile.version} ${capture.profile.intensityId}. Receipt: ${capture.receipt.path} (${capture.receipt.digest}).`,
    "",
    "Prompt:",
    capture.prompt === undefined ? "  (not kept: capture was off when the prompt arrived)" : capture.prompt.split(/\r?\n/).map((line) => `  ${line}`).join("\n"),
    "",
    `To-dos (${capture.requirementsKind}):`,
    ...(capture.requirements.length ? capture.requirements.map((item) => `  - ${item.id}: ${item.description}`) : ["  none"]),
    "",
    "Claims:",
    ...(capture.claims.length ? capture.claims.map((claim) => `  - ${claim.requirementId} ${claim.status}: ${claim.summary}`) : ["  none"]),
    "",
    "Evidence:",
    `  changed files: ${capture.evidence.changedFiles.join(", ") || "none"}`,
    `  diff: ${capture.evidence.diff.length} characters${capture.evidence.diffTruncated ? " (shortened)" : ""}`,
    `  checks: ${capture.evidence.checks.map((check) => `${check.id} ${check.status}`).join(", ") || "none"}`,
    `  tool calls: ${capture.evidence.toolEvents.length}`,
    "",
    `Verdicts: gate ${capture.verdicts.gate}${capture.verdicts.evaluators.length ? `; ${capture.verdicts.evaluators.map((item) => `${item.id} ${item.status}`).join("; ")}` : ""}`,
    ...review.map((finding) => `  review: ${finding.requirementId} ${finding.status}: ${finding.reason}`),
    "",
    "The verdicts are what Notched and its models said, not a right answer. `notched research show <runId> --full` prints everything.",
  ].join("\n");
}

async function caseFromCapture(input: ResearchCommandInput, environment: NodeJS.ProcessEnv): Promise<string> {
  const capture = await findCapture(input.words[0], input.option("--attempt"), environment);
  const labelsText = input.option("--labels");
  const out = input.option("--out");
  if (!labelsText || !out) throw new Error("research case requires --labels and --out. The labels are your verdicts: which claims the evidence supports.");
  const file = supervisorCasesFromCapture(capture, parseCaptureLabels(labelsText));
  const validation = validateCases(file);
  if (!validation.value) throw new Error(`The cases did not validate: ${validation.errors.join(" ")}`);
  const target = resolve(input.cwd, out);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, `${JSON.stringify(file, null, 2)}\n`, { flag: "wx" });
  return [
    `Wrote ${file.cases.length} supervisor case(s) to ${target}.`,
    "They hold this run's real diff, check output, and claims: read the file before you commit it or share it.",
  ].join("\n");
}
