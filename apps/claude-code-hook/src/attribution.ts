import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { changedPathsBetween, type HookEventRecord } from "@notched/adapter-claude-code";

/**
 * Who changed the files a failing check talks about? In a shared working tree (several agents, one checkout), a check
 * can fail because of another agent's unfinished work. This module gives the builder that context. It is a
 * **heuristic**: it reads file paths from the check output and compares them with what changed during the run. It
 * never changes a verdict; a failing check still fails.
 */
export interface RunFileChanges {
  /** Files changed between the prompt and the stop (git), or undefined when git could not tell. */
  changedDuringRun?: ReadonlySet<string>;
  /** Files this run's builder changed through Claude Code's file tools. */
  editedByBuilder: ReadonlySet<string>;
}

export interface FailureAttribution {
  /** Files in the output that the builder edited with its file tools in this run. */
  editedByBuilder: string[];
  /** Files in the output that changed during the run, but not through the builder's file tools (Bash or another agent). */
  changedByOthersOrBash: string[];
  /** Files in the output that did not change during the run. */
  unchangedDuringRun: string[];
}

const MODIFYING_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
const PATH_PATTERN = /(?:file:\/\/\/?)?(?:[A-Za-z]:)?[\w@.\/\\-]*[\w@-]\.(?:[cm]?[jt]sx?|json|md|ya?ml)\b/g;
const MAX_FILES = 12;
const MAX_LOG_BYTES = 2 * 1024 * 1024;

export async function runFileChanges(projectRoot: string, events: readonly HookEventRecord[], atStart?: string, atStop?: string): Promise<RunFileChanges> {
  const editedByBuilder = new Set(
    events.filter((event) => event.event === "PostToolUse" && event.tool !== undefined && MODIFYING_TOOLS.has(event.tool) && event.path).map((event) => normalize(event.path!)),
  );
  // Only a fingerprint of the whole project can say that a file did not change during the run.
  const changed = atStart?.startsWith("git-tree:") && atStop ? await changedPathsBetween(projectRoot, atStart, atStop) : undefined;
  return { editedByBuilder, ...(changed ? { changedDuringRun: new Set(changed.map(normalize)) } : {}) };
}

/** Project files named in a check's output, as project-relative paths, in order of first mention. */
export function filesInOutput(output: string, projectRoot: string): string[] {
  const found: string[] = [];
  // Package managers echo the command first ("$ node scripts/x.mjs", npm: "> node scripts/x.mjs"); a code frame ("> 12 |") stays.
  const said = output.replace(/^(?:\$|>(?! *\d+ *\|)) .*$/gm, "");
  for (const match of said.matchAll(PATH_PATTERN)) {
    let candidate = match[0].replace(/^file:\/\/\/?/, "").replaceAll("\\", "/");
    if (isAbsolute(candidate)) {
      const inside = relative(projectRoot, candidate);
      if (!inside || inside.startsWith("..") || isAbsolute(inside)) continue;
      candidate = inside;
    }
    candidate = normalize(candidate);
    if (candidate.startsWith("node_modules/") || candidate.includes("/node_modules/") || found.includes(candidate)) continue;
    if (!existsSync(resolve(projectRoot, candidate))) continue;
    found.push(candidate);
    if (found.length >= MAX_FILES) break;
  }
  return found;
}

export function attributeFiles(files: readonly string[], changes: RunFileChanges): FailureAttribution | undefined {
  if (!changes.changedDuringRun || files.length === 0) return undefined;
  const result: FailureAttribution = { editedByBuilder: [], changedByOthersOrBash: [], unchangedDuringRun: [] };
  for (const file of files) {
    if (changes.editedByBuilder.has(file)) result.editedByBuilder.push(file);
    else if (changes.changedDuringRun.has(file)) result.changedByOthersOrBash.push(file);
    else result.unchangedDuringRun.push(file);
  }
  return result;
}

/** Reads a check's evidence log and explains which of the files it names this run changed. */
export async function describeFailure(projectRoot: string, evidenceRef: string, changes: RunFileChanges): Promise<string | undefined> {
  return (await explainFailure(projectRoot, evidenceRef, changes))?.text;
}

export interface FailureExplanation {
  text: string;
  /**
   * The failure points only at files changed outside the builder's file tools: the files the output names changed
   * during the run and the builder edited none of them, or the builder edited no project file at all.
   * Another agent is the likely cause, though the builder's own Bash commands cannot be ruled out.
   */
  othersOnly: boolean;
}

/** As {@link describeFailure}, and says whether the failure points only at other people's changes. */
export async function explainFailure(projectRoot: string, evidenceRef: string, changes: RunFileChanges): Promise<FailureExplanation | undefined> {
  let output: string;
  try {
    const bytes = await readFile(join(projectRoot, evidenceRef));
    output = bytes.subarray(0, MAX_LOG_BYTES).toString("utf8");
  } catch {
    return undefined;
  }
  const attribution = attributeFiles(filesInOutput(output, projectRoot), changes);
  const outside = changedOutsideFileTools(changes);
  if (!attribution) {
    // The output names no project file; what changed in the tree is still the most useful pointer (seen live: a
    // check failed because another agent changed package.json, which the output never named).
    if (!outside || outside.length === 0) return undefined;
    return { othersOnly: !editedProject(changes), text: `Its output names no project file. During this run these files changed outside your file tools (Bash, or another agent in this working tree): ${listed(outside)}. If none of them is yours, the failure may come from another agent's work; do not edit their files to make it pass. (Attribution is a heuristic.)` };
  }
  const parts: string[] = [];
  if (attribution.editedByBuilder.length) parts.push(`files you edited in this run: ${attribution.editedByBuilder.join(", ")}`);
  if (attribution.changedByOthersOrBash.length) parts.push(`files changed during this run but not through your file tools (Bash, or another agent in this working tree): ${attribution.changedByOthersOrBash.join(", ")}`);
  if (attribution.unchangedDuringRun.length) parts.push(`files that did not change during this run: ${attribution.unchangedDuringRun.join(", ")}`);
  let text = `Its output names ${parts.join("; ")}.`;
  if (attribution.editedByBuilder.length === 0) {
    // When the files it names did not change, the cause is more likely among the files that did.
    const unnamed = (outside ?? []).filter((file) => !attribution.changedByOthersOrBash.includes(file));
    if (attribution.changedByOthersOrBash.length === 0 && unnamed.length > 0) {
      text += ` During this run these other files changed outside your file tools: ${listed(unnamed)}.`;
    }
    text += " None of them were edited by you in this run, so this failure may come from earlier work or from another agent. Do not edit files another agent is still working on; if fixing it means doing so, say so in your report and finish.";
  }
  return {
    text: `${text} (Attribution is a heuristic based on file paths in the output.)`,
    othersOnly: attribution.editedByBuilder.length === 0 && (attribution.changedByOthersOrBash.length > 0 || (!editedProject(changes) && (outside ?? []).length > 0)),
  };
}

/** Whether the builder's file tools changed the project: its run report and files elsewhere (notes, scratch) do not count. */
function editedProject(changes: RunFileChanges): boolean {
  return [...changes.editedByBuilder].some((file) => !file.startsWith(".notched/") && !file.startsWith("../") && !/^(?:[A-Za-z]:|\/)/.test(file));
}

/** Files changed during the run that the builder did not touch with its file tools, Notched's own records excluded. */
function changedOutsideFileTools(changes: RunFileChanges): string[] | undefined {
  if (!changes.changedDuringRun) return undefined;
  return [...changes.changedDuringRun].filter((file) => !changes.editedByBuilder.has(file) && !file.startsWith(".notched/")).sort();
}

function listed(files: readonly string[]): string {
  return files.length > MAX_FILES ? `${files.slice(0, MAX_FILES).join(", ")} and ${files.length - MAX_FILES} more` : files.join(", ");
}

function normalize(path: string): string {
  return path.replaceAll("\\", "/").replace(/^\.\//, "");
}
