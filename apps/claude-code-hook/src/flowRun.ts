import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { HookEventRecord, InterceptedRun, RunSetup, SuperviseContext } from "@notched/adapter-claude-code";
import { compileEdition, listLibrary, type FlowCondition, type FlowGraph, type FlowNode, type LibraryEntryV2, type LibraryOptions } from "@notched/profiles";

/**
 * Running a v2 Profile edition in the Claude Code hook. The compiled flow is not stored on the run (it holds the
 * Profile's prompts): each hook process loads the package again from the library and checks that its hash is the one
 * recorded when the run started, so a run never follows a package that changed underneath it.
 */
export async function loadRunFlow(setup: RunSetup | undefined, library: LibraryOptions = {}): Promise<{ graph: FlowGraph; entry: LibraryEntryV2 } | { problem: string } | undefined> {
  if (setup?.flow !== "notched.profile/2" || !setup.profile) return undefined;
  const chosen = setup.profile;
  const listing = await listLibrary(library);
  const entry = listing.v2Entries.find((item) => item.profileId === chosen.profileId && item.version === chosen.version);
  if (!entry || entry.packageHash !== chosen.packageHash) {
    return { problem: `Profile ${chosen.profileId}@${chosen.version} (${chosen.packageHash}) is no longer in the library with the same contents, so this run cannot follow it.` };
  }
  return { graph: compileEdition(entry.package, chosen.intensityId), entry };
}

export function nodesAt(graph: FlowGraph, moment: FlowNode["moment"]): FlowNode[] {
  return graph.nodes.filter((node) => node.moment === moment);
}

/** The Profile's guidance for the agent, once per prompt. Sealed prompts never reach here (setup refuses them). */
export function guidanceLines(graph: FlowGraph, editionName: string): string[] {
  const lines: string[] = [];
  for (const node of nodesAt(graph, "prompt")) {
    if (node.type !== "agent-guidance" || !node.prompt || !("text" in node.prompt)) continue;
    lines.push(`Guidance from ${editionName} (the Profile this run follows):`, ...node.prompt.text.split(/\r?\n/).filter((line) => line.trim()));
  }
  return lines;
}

/** What conditions can see, at the stop or at a tool call. Anything unknown makes a condition false, never true. */
export interface ConditionState {
  /** The Stop gate's attempt (1 for the first). Undefined at a tool call, where setup refuses `attempt < N`. */
  attempt?: number;
  /** All checks Notched ran passed (and every required one existed). Undefined before checks ran. */
  checksPassed?: boolean;
  /** At least one check failed or had no clear outcome. */
  checksFailed?: boolean;
  /** Council's triage said this prompt asks for a change; undefined when there was no triage record. */
  changeRequested?: boolean;
  events: readonly HookEventRecord[];
  /** A rule Supervisor flagged on the current tool call, which is not in `events` yet. */
  flaggedNow?: string;
  changedFiles?: readonly string[];
}

const FILE_EDIT_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

/**
 * The files this run changed through Claude Code's file tools (Write, Edit, MultiEdit, NotebookEdit), as recorded on
 * their PostToolUse events, plus the current call's own target unless that call failed. Cheap enough for every tool
 * call (no git). A file changed by a Bash command, a script, or another process is not seen; at the stop, the
 * working-tree comparison sees those too. Paths outside the project are left out, as git would.
 */
export function fileToolChanges(events: readonly HookEventRecord[], current?: Pick<SuperviseContext, "event" | "tool" | "path">): string[] {
  const files = new Set<string>();
  const add = (path: string | undefined) => {
    const file = path?.replaceAll("\\", "/");
    if (file && !file.startsWith("../") && !/^(?:[A-Za-z]:)?\//.test(file)) files.add(file);
  };
  for (const item of events) if (item.event === "PostToolUse" && item.tool && FILE_EDIT_TOOLS.has(item.tool)) add(item.path);
  if (current && current.event !== "PostToolUseFailure" && FILE_EDIT_TOOLS.has(current.tool)) add(current.path);
  return [...files];
}

/**
 * What a condition sees at a tool call: the files changed so far (fileToolChanges) and Supervisor's flags earlier in
 * the run, plus `flaggedNow` when a rule flagged this call. No attempt, checks, or triage: setup refuses those there.
 */
export function toolCallConditionState(context: SuperviseContext, flaggedNow?: string): ConditionState {
  return { events: context.events, changedFiles: fileToolChanges(context.events, context), ...(flaggedNow ? { flaggedNow } : {}) };
}

export function conditionHolds(condition: FlowCondition | undefined, state: ConditionState): boolean {
  if (!condition) return true;
  switch (condition.kind) {
    case "checks.passed":
      return state.checksPassed === true;
    case "checks.failed":
      return state.checksFailed === true;
    case "attempt-below":
      return state.attempt !== undefined && state.attempt < condition.limit;
    case "triage.changeRequested":
      return state.changeRequested === true;
    case "supervisor.flagged":
      return state.flaggedNow === condition.rule || state.events.some((event) => event.supervisor?.rule === condition.rule);
    case "files.changed":
      return (state.changedFiles ?? []).some((file) => globMatches(condition.glob, file));
  }
}

export function describeCondition(condition: FlowCondition): string {
  switch (condition.kind) {
    case "checks.passed": return "the checks passed";
    case "checks.failed": return "a check failed";
    case "attempt-below": return `this is attempt ${condition.limit - 1} or earlier`;
    case "triage.changeRequested": return "the prompt asked for a change";
    case "supervisor.flagged": return `Supervisor flagged '${condition.rule}'`;
    case "files.changed": return `files matching ${condition.glob} changed`;
  }
}

/** Council's triage for this run, from its record: true (a change was asked for), false, or undefined (no record). */
export async function triageChangeRequested(stateDir: string, run: InterceptedRun): Promise<boolean | undefined> {
  try {
    const record = JSON.parse(await readFile(join(stateDir, "council", `${run.runId}.json`), "utf8")) as { status?: string; triage?: { status?: string } };
    if (record.triage?.status === "NO_CHANGE_REQUESTED" || record.status === "NOT_NEEDED") return false;
    if (record.triage?.status || record.status === "OK") return true;
    return undefined;
  } catch {
    return undefined;
  }
}

/** Glob match on project-relative paths: `*` within a folder, `**` across folders, `?` one character. */
export function globMatches(glob: string, path: string): boolean {
  return globToRegExp(glob).test(path.replaceAll("\\", "/"));
}

export function globToRegExp(glob: string): RegExp {
  let out = "";
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index]!;
    if (char === "*") {
      if (glob[index + 1] === "*") {
        const slash = glob[index + 2] === "/";
        out += slash ? "(?:.*/)?" : ".*";
        index += slash ? 2 : 1;
      } else {
        out += "[^/]*";
      }
    } else if (char === "?") {
      out += "[^/]";
    } else {
      out += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  // A glob without a folder part matches a file name in any folder, like the protected-path patterns.
  return glob.includes("/") ? new RegExp(`^${out}$`) : new RegExp(`(?:^|/)${out}$`);
}

/**
 * The hook's prompt-context step for v2 editions: the Profile's guidance, added to the agent's context once per
 * prompt. A run whose package changed since it started gets the reason instead of guidance.
 */
export function createProfileGuidance(options: { library?: LibraryOptions } = {}): (run: InterceptedRun) => Promise<string[]> {
  return async (run) => {
    if (!run.setup?.guidance) return [];
    const loaded = await loadRunFlow(run.setup, options.library ?? {});
    if (!loaded) return [];
    if ("problem" in loaded) return [loaded.problem];
    const editionId = run.setup.profile!.intensityId;
    const name = loaded.entry.intensities.find((item) => item.id === editionId)?.editionName ?? `${loaded.entry.displayName} · ${editionId}`;
    return guidanceLines(loaded.graph, name);
  };
}
