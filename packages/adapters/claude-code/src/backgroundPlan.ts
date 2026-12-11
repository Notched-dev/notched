// A run's plan made in the background: Council works in its own process while the agent starts, and the plan reaches
// the agent with a later tool result. That process writes only this file (never the run record, which hook events
// update one at a time), and the next hook event of the run takes the plan in. See docs/claude-code-adapter.md.
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { isRecord } from "./hookInput.js";
import type { PlannedRequirement } from "./report.js";
import { safeFileName, type InterceptedRun } from "./run.js";

export const BACKGROUND_PLAN_SCHEMA = "notched.claude-code.background-plan/1";

/** What the background planner found: to-dos (possibly none) with the lines to show, or why there is no plan. */
export type BackgroundPlanResult =
  | { requirements: PlannedRequirement[]; contextLines: string[] }
  | { problem: string };

export interface BackgroundPlanFile {
  schema: typeof BACKGROUND_PLAN_SCHEMA;
  runId: string;
  finishedAt: string;
  result: BackgroundPlanResult;
}

export function backgroundPlanPath(stateDir: string, runId: string): string {
  return join(stateDir, "plans", `${safeFileName(runId)}.json`);
}

export async function writeBackgroundPlan(stateDir: string, runId: string, result: BackgroundPlanResult, at: Date = new Date()): Promise<void> {
  const path = backgroundPlanPath(stateDir, runId);
  await mkdir(dirname(path), { recursive: true });
  const file: BackgroundPlanFile = { schema: BACKGROUND_PLAN_SCHEMA, runId, finishedAt: at.toISOString(), result };
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(file, null, 2)}\n`, "utf8");
  try {
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * The receipt sentence for a run Council planned in the background: when its to-dos reached the agent, or that they
 * never did. Undefined for a run planned before the agent started, or a background plan with no to-dos.
 */
export function backgroundPlanLimitation(run: InterceptedRun): string | undefined {
  const plan = run.backgroundPlan;
  if (!plan) return undefined;
  if (plan.notShown === "not-finished-at-stop") return "Council planned this run in the background and had not finished when the agent stopped, so the agent worked without its to-dos.";
  if (plan.notShown === "arrived-after-stop") {
    return plan.unusedRequirements
      ? `Council planned this run in the background; its ${plan.unusedRequirements} to-do(s) arrived after the agent stopped, so the agent never saw them and they are not this run's.`
      : undefined;
  }
  if (plan.shownAt && (run.requirements?.length ?? 0) > 0) {
    const seconds = Math.max(0, (Date.parse(plan.shownAt) - Date.parse(plan.startedAt)) / 1000).toFixed(1);
    return `Council planned this run in the background; its to-dos reached the agent ${seconds} s after the prompt, so the agent's first actions were not planned.`;
  }
  return undefined;
}

/** The finished plan for a run, or undefined while it is still being made (or when the file is unreadable). */
export async function readBackgroundPlan(stateDir: string, runId: string): Promise<BackgroundPlanFile | undefined> {
  let value: unknown;
  try {
    value = JSON.parse(await readFile(backgroundPlanPath(stateDir, runId), "utf8"));
  } catch {
    return undefined;
  }
  if (!isRecord(value) || value.schema !== BACKGROUND_PLAN_SCHEMA || value.runId !== runId || typeof value.finishedAt !== "string" || !isRecord(value.result)) return undefined;
  const result = value.result;
  if (typeof result.problem === "string") return value as unknown as BackgroundPlanFile;
  if (!Array.isArray(result.requirements) || !Array.isArray(result.contextLines)) return undefined;
  return value as unknown as BackgroundPlanFile;
}
