import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { notchedHome } from "@notched/home";

/**
 * How long Council's planning members think before they answer, on this machine. "normal" (the default) sends nothing,
 * so each model does what it does by itself; "low" asks for little thinking.
 *
 * Why: some models think at length unless told otherwise, and a person waits for the slower member. In a small probe
 * (10 cases, 2026-12-24) low thinking cut that wait from 3.6 to 2.3 seconds and the plans looked about as good.
 *
 * Only the members that propose, and only through OpenRouter: the judge that merges, the quick check and every other
 * provider are asked as before.
 */
export const PLANNER_THINKING_FILE = "notched.thinking.json";
export const PLANNER_THINKING_SCHEMA = "notched.thinking/1";
export type PlannerThinking = "normal" | "low";

export function plannerThinkingPath(environment: NodeJS.ProcessEnv = process.env): string {
  return join(notchedHome(environment), PLANNER_THINKING_FILE);
}

/** This machine's choice. A missing, unreadable or invalid file is "normal": low is only used on purpose. */
export async function readPlannerThinking(environment: NodeJS.ProcessEnv = process.env): Promise<PlannerThinking> {
  try {
    const value = JSON.parse(await readFile(plannerThinkingPath(environment), "utf8")) as unknown;
    if (typeof value === "object" && value !== null && (value as Record<string, unknown>).schema === PLANNER_THINKING_SCHEMA && (value as Record<string, unknown>).planners === "low") return "low";
  } catch {
    // Not set, or not readable: normal.
  }
  return "normal";
}

export async function writePlannerThinking(planners: PlannerThinking, environment: NodeJS.ProcessEnv = process.env): Promise<string> {
  const path = plannerThinkingPath(environment);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify({ schema: PLANNER_THINKING_SCHEMA, planners }, null, 2)}\n`, "utf8");
  return path;
}
