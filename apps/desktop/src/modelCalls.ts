// A run's model calls, read from its receipts. Since 2026-12-04 the hook writes each model call Notched made into the
// 2.0 receipt of the attempt it belongs to (Council in attempt 1, a review in the attempt it ran in), so a run's calls
// are the sum over all of its receipts. Only receipts that verify are read: nothing from a changed or unreadable
// receipt is shown as fact. Money is shown only where the user's own key paid and the provider reported the cost; a
// plan's share is never turned into money; nothing is estimated.
import { readFile } from "node:fs/promises";
import { verifyReceiptV2 } from "@notched/receipts";
import { resolveReceiptFile } from "./runDetail.js";

export interface ModelCallView {
  provider: string;
  model: string;
  inputTokens: number | null;
  outputTokens: number | null;
  durationMs: number | null;
  billing: "own-key" | "plan" | "unknown";
  /** Own key, as the provider reported it. Null when it reported none. */
  costUsd: number | null;
  /** Plan, the share of its allowance (0 to 1). */
  allowanceShare: number | null;
}

export interface ModelStepView {
  /** Which receipt the step is in: the gate attempt, or null for a not-checked receipt. */
  attempt: number | null;
  id: string;
  kind: string;
  executor: string;
  status: string;
  startedAt: string;
  calls: ModelCallView[];
}

export interface RunModelCallsView {
  steps: ModelStepView[];
  totals: {
    calls: number;
    inputTokens: number;
    outputTokens: number;
    /** Sum of the costs providers reported for calls paid with the user's own key. */
    ownKeyCostUsd: number;
    ownKeyCalls: number;
    /** Own-key calls whose provider reported no cost (Jev, for one): counted, not priced. */
    ownKeyCallsWithoutCost: number;
    planCalls: number;
    planAllowanceShare: number;
    unknownBillingCalls: number;
  };
  /** Receipts that hold no model calls because they were written before Notched recorded them (format 1.x). */
  olderReceipts: number;
  /** Receipts that did not verify; nothing from them is counted. */
  unreadable: string[];
}

const count = (value: unknown): number | null => (Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : null);
const amount = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null);
const text = (value: unknown): string => (typeof value === "string" ? value : "");
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export async function readRunModelCalls(projectRoot: string, receipts: ReadonlyArray<{ path: string; attempt: number | null }>): Promise<RunModelCallsView> {
  const view: RunModelCallsView = {
    steps: [],
    totals: { calls: 0, inputTokens: 0, outputTokens: 0, ownKeyCostUsd: 0, ownKeyCalls: 0, ownKeyCallsWithoutCost: 0, planCalls: 0, planAllowanceShare: 0, unknownBillingCalls: 0 },
    olderReceipts: 0,
    unreadable: [],
  };
  for (const { path, attempt } of receipts) {
    let parsed: unknown;
    try {
      const resolved = await resolveReceiptFile(projectRoot, path);
      if (!resolved.exists) continue;
      parsed = JSON.parse(await readFile(resolved.absolute, "utf8"));
    } catch {
      view.unreadable.push(path);
      continue;
    }
    if (!isRecord(parsed) || parsed["format"] !== "notched.receipt/2") {
      view.olderReceipts += 1;
      continue;
    }
    const verified = await verifyReceiptV2(parsed);
    if (!verified.valid) {
      view.unreadable.push(path);
      continue;
    }
    const receipt = parsed["receipt"] as Record<string, unknown>;
    for (const step of Array.isArray(receipt["steps"]) ? receipt["steps"] : []) {
      // Kind "step" is a 1.x-shaped step converted into 2.0: it holds no model calls of Notched's.
      if (!isRecord(step) || step["kind"] === "step") continue;
      const calls: ModelCallView[] = [];
      for (const call of Array.isArray(step["calls"]) ? step["calls"] : []) {
        if (!isRecord(call)) continue;
        const billing = isRecord(call["billing"]) ? call["billing"] : {};
        const kind = billing["kind"] === "own-key" || billing["kind"] === "plan" ? billing["kind"] : "unknown";
        calls.push({
          provider: text(call["provider"]),
          model: text(call["model"]),
          inputTokens: count(call["inputTokens"]),
          outputTokens: count(call["outputTokens"]),
          durationMs: count(call["durationMs"]),
          billing: kind,
          costUsd: kind === "own-key" ? amount(billing["costUsd"]) : null,
          allowanceShare: kind === "plan" ? amount(billing["allowanceShare"]) : null,
        });
      }
      view.steps.push({ attempt, id: text(step["id"]), kind: text(step["kind"]), executor: text(step["executor"]), status: text(step["status"]), startedAt: text(step["startedAt"]), calls });
      for (const call of calls) {
        const totals = view.totals;
        totals.calls += 1;
        totals.inputTokens += call.inputTokens ?? 0;
        totals.outputTokens += call.outputTokens ?? 0;
        if (call.billing === "own-key") {
          totals.ownKeyCalls += 1;
          if (call.costUsd === null) totals.ownKeyCallsWithoutCost += 1;
          else totals.ownKeyCostUsd += call.costUsd;
        } else if (call.billing === "plan") {
          totals.planCalls += 1;
          totals.planAllowanceShare += call.allowanceShare ?? 0;
        } else {
          totals.unknownBillingCalls += 1;
        }
      }
    }
  }
  view.steps.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
  return view;
}
