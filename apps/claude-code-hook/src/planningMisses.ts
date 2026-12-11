import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

/**
 * Council's recent misses in this project: to-dos it planned that the coding agent then reported as OUT_OF_SCOPE (not
 * what the user asked). The reports were written for the receipt and never read again; shown to Council, they help it
 * stop planning the same kind of unasked work. The agent's OUT_OF_SCOPE is a judgment too, so Council gets them as
 * data to weigh, not as rules. Only this project's own records are read; nothing leaves the project except to the
 * Council providers, which planned these to-dos in the first place.
 */
export const MAX_PLANNING_MISSES = 5;
const MAX_AGE_MS = 7 * 24 * 60 * 60_000;
const MAX_TEXT = 200;
const MAX_REPORTS_READ = 60;

export interface PlanningMiss { description: string; reason: string }

export async function recentPlanningMisses(stateDir: string, options: { now?: number; excludeRunId?: string } = {}): Promise<PlanningMiss[]> {
  const now = options.now ?? Date.now();
  const dir = join(stateDir, "reports");
  let names: string[];
  try {
    names = (await readdir(dir)).filter((name) => name.endsWith(".json"));
  } catch {
    return [];
  }
  const dated = (await Promise.all(names.map(async (name) => {
    try {
      return { name, at: (await stat(join(dir, name))).mtimeMs };
    } catch {
      return undefined;
    }
  }))).filter((item): item is { name: string; at: number } => item !== undefined && now - item.at <= MAX_AGE_MS)
    .sort((a, b) => b.at - a.at)
    .slice(0, MAX_REPORTS_READ);

  const misses: PlanningMiss[] = [];
  const seen = new Set<string>();
  for (const { name } of dated) {
    const report = await readJson(join(dir, name));
    if (!record(report) || typeof report.runId !== "string" || report.runId === options.excludeRunId || !Array.isArray(report.results)) continue;
    const outOfScope = report.results.filter((item): item is { requirementId: string; summary?: unknown } => record(item) && item.status === "OUT_OF_SCOPE" && typeof item.requirementId === "string");
    if (outOfScope.length === 0) continue;
    // The run's record keeps every to-do it was given (the first plan and any joined message's), with descriptions.
    const run = await readJson(join(stateDir, "runs", `${report.runId}.json`));
    const planned = record(run) && Array.isArray(run.requirements) ? run.requirements.filter((item: unknown): item is { id: string; description: string } => record(item) && typeof item.id === "string" && typeof item.description === "string") : [];
    for (const item of outOfScope) {
      const description = planned.find((requirement) => requirement.id === item.requirementId)?.description;
      if (!description) continue;
      const key = description.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      misses.push({ description: clip(description), reason: clip(typeof item.summary === "string" ? item.summary : "") });
      if (misses.length >= MAX_PLANNING_MISSES) return misses;
    }
  }
  return misses;
}

/** The block Council reads, or undefined when there are no misses. */
export function planningMissesText(misses: readonly PlanningMiss[]): string | undefined {
  if (misses.length === 0) return undefined;
  return misses.map((miss) => `- ${miss.description}${miss.reason ? ` (agent: ${miss.reason})` : ""}`).join("\n");
}

function clip(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > MAX_TEXT ? `${flat.slice(0, MAX_TEXT - 1)}…` : flat;
}

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return undefined;
  }
}

function record(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
