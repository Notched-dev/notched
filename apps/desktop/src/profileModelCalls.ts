// The model calls a Profile's own blocks made in a run, from the hook's records: evaluators at the stop
// (`evaluators/<run>.attempt-<n>.<block>.json`) and looks when a rule flagged the run (`supervisor-model/<run>.jsonl`).
// Usage counts them like Supervisor's final review: paid on the user's own key, with tokens and cost when the provider
// reported them. Read-only; an unreadable record is skipped and named.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

export interface ProfileModelCall {
  kind: "evaluator" | "look";
  block: string;
  providerId: string;
  answeredModelId: string;
  inputTokens: number;
  outputTokens: number;
  costUsd?: number;
}

export interface ProfileModelCallsRead {
  calls: ProfileModelCall[];
  /** Looks that ran out of time: the request was cancelled, but the provider may still have charged for it. */
  cancelledLooks: number;
  invalid: string[];
}

const SAFE = /^[A-Za-z0-9_.-]+$/;

export async function readProfileModelCalls(stateDir: string, runId: string): Promise<ProfileModelCallsRead> {
  const result: ProfileModelCallsRead = { calls: [], cancelledLooks: 0, invalid: [] };
  if (!SAFE.test(runId)) return result;
  const evaluators = join(stateDir, "evaluators");
  for (const name of (await readdir(evaluators).catch(() => [] as string[])).filter((file) => file.startsWith(`${runId}.attempt-`) && file.endsWith(".json"))) {
    try {
      const value = JSON.parse(await readFile(join(evaluators, name), "utf8")) as Record<string, unknown>;
      const call = callFrom("evaluator", value);
      if (call) result.calls.push(call);
    } catch {
      result.invalid.push(`evaluators/${name}`);
    }
  }
  const looks = await readFile(join(stateDir, "supervisor-model", `${runId}.jsonl`), "utf8").catch(() => "");
  for (const [index, line] of looks.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    try {
      const value = JSON.parse(line) as Record<string, unknown>;
      if (value.ok !== true) {
        if (typeof value.reason === "string" && value.reason.includes("cancelled")) result.cancelledLooks += 1;
        continue;
      }
      const call = callFrom("look", value);
      if (call) result.calls.push(call);
    } catch {
      result.invalid.push(`supervisor-model/${runId}.jsonl line ${index + 1}`);
    }
  }
  return result;
}

function callFrom(kind: ProfileModelCall["kind"], value: Record<string, unknown>): ProfileModelCall | undefined {
  const usage = value.usage as Record<string, unknown> | undefined;
  if (!usage || !count(usage.inputTokens) || !count(usage.outputTokens)) return undefined;
  const costUsd = typeof usage.costUsd === "number" && Number.isFinite(usage.costUsd) && usage.costUsd >= 0 ? usage.costUsd : undefined;
  return {
    kind,
    block: typeof value.block === "string" ? value.block : "unknown",
    providerId: typeof value.provider === "string" ? value.provider : "unknown",
    answeredModelId: typeof value.model === "string" ? value.model : "unknown",
    inputTokens: usage.inputTokens as number,
    outputTokens: usage.outputTokens as number,
    ...(costUsd !== undefined ? { costUsd } : {}),
  };
}

function count(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
