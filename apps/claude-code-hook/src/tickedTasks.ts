// Spec-driven tools (GitHub's Spec Kit, OpenSpec; MIT, read from source) keep a task list as
// markdown checkboxes in `tasks.md`, and the agent ticks its own tasks done. Nothing outside the agent checks a tick.
// Notched treats each box ticked during the run as a claim of done, for Supervisor to check against the evidence.
import { diffBetween, type PlannedRequirement, type ReportedResult } from "@notched/adapter-claude-code";

export const TICK_PREFIX = "tick-";
const MAX_TICKS = 20;
const MAX_TEXT = 200;

export interface TickedTask {
  /** Requirement id for the review: `tick-t001` for a Spec Kit task id, else `tick-<n>`. */
  id: string;
  /** The task list's path, from the diff. */
  file: string;
  /** The task's text after the checkbox, shortened. */
  text: string;
}

const CHECKBOX = /^\s*[-*]\s+\[([ xX])\]\s+(.+?)\s*$/;

/**
 * Boxes ticked in a unified diff: a line in a `tasks.md` added as `- [x] ...` that was not already checked before (a
 * checked line merely moved is not a new tick). Pure, for tests.
 */
export function ticksFromDiff(diff: string): TickedTask[] {
  const removedChecked = new Map<string, Set<string>>();
  const added: Array<{ file: string; text: string }> = [];
  let file: string | undefined;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) {
      const path = line.slice(4).replace(/^b\//, "").trim();
      file = /(^|\/)tasks\.md$/i.test(path) ? path : undefined;
      continue;
    }
    if (line.startsWith("--- ") || !file) continue;
    const sign = line[0];
    if (sign !== "+" && sign !== "-") continue;
    const box = CHECKBOX.exec(line.slice(1));
    if (!box || box[1] === " ") continue;
    const text = box[2]!;
    if (sign === "-") removedChecked.set(file, (removedChecked.get(file) ?? new Set()).add(text));
    else added.push({ file, text });
  }
  const ticks: TickedTask[] = [];
  const used = new Set<string>();
  for (const item of added) {
    if (removedChecked.get(item.file)?.has(item.text)) continue;
    const taskId = /^(T\d{2,4})\b/i.exec(item.text)?.[1]?.toLowerCase();
    let id = taskId ? `${TICK_PREFIX}${taskId}` : `${TICK_PREFIX}${ticks.length + 1}`;
    for (let n = 2; used.has(id); n += 1) id = `${TICK_PREFIX}${taskId ?? ticks.length + 1}-${n}`;
    used.add(id);
    ticks.push({ id, file: item.file, text: item.text.length > MAX_TEXT ? `${item.text.slice(0, MAX_TEXT - 1)}…` : item.text });
    if (ticks.length >= MAX_TICKS) break;
  }
  return ticks;
}

/** The boxes this run ticked, from git's diff between the run's start and stop; none when git cannot compare. */
export async function tickedTasks(projectRoot: string, workingTree: { atStart?: string; atStop?: string }): Promise<TickedTask[]> {
  if (!workingTree.atStart || !workingTree.atStop) return [];
  const diff = await diffBetween(projectRoot, workingTree.atStart, workingTree.atStop, 200_000).catch(() => undefined);
  return diff ? ticksFromDiff(diff.diff) : [];
}

/** Each tick as a requirement and a PASS claim, the shape Supervisor's final review reads. */
export function tickClaims(ticks: readonly TickedTask[]): { requirements: PlannedRequirement[]; claims: ReportedResult[] } {
  return {
    requirements: ticks.map((tick) => ({ id: tick.id, description: `Task ticked done in ${tick.file}: ${tick.text}` })),
    claims: ticks.map((tick) => ({ requirementId: tick.id, status: "PASS", summary: `The agent ticked this task done in ${tick.file}.` })),
  };
}
