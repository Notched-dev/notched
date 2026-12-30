// The receipt for a run Notched never checked: the session ended, a new prompt superseded it, or the edition has no
// gate step. Same folder and naming as gated receipts, written once with `wx`; a failure is recorded on the run.
import { mkdir, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import type { AdapterDescriptor } from "@notched/contracts";
import { finalizeLocalRun, prepareLocalRun } from "@notched/core";
import { receiptEnvelopeV2FromLocal, type NotCheckedReason } from "@notched/receipts";
import { listLibrary, type LibraryOptions, type ProfilePackage } from "@notched/profiles";
import { backgroundPlanLimitation, type InterceptedRun } from "@notched/adapter-claude-code";
import { INTERCEPT_PROFILE, prepareV2Run } from "./gate.js";
import { loadRunFlow } from "./flowRun.js";
import { councilSteps, messageCouncilSteps, supervisorLookSteps } from "./modelSteps.js";

export interface EndingReceiptInput {
  projectRoot: string;
  stateDir: string;
  run: InterceptedRun;
  reason: Extract<NotCheckedReason, "no-gate-step" | "session-ended" | "superseded">;
  library?: LibraryOptions;
  now?: () => Date;
}

export interface EndingReceiptResult {
  receiptPath?: string;
  receiptProblem?: string;
}

const ADAPTER: AdapterDescriptor = {
  id: "claude-code",
  version: "0.1.0",
  runtimeVersion: "unknown",
  executionMode: "local",
  capabilities: ["agent.events.observe"],
};

/** Writes `<runId>.not-checked.receipt.json`. Never throws: every failure becomes `receiptProblem`. */
export async function writeEndingReceipt(input: EndingReceiptInput): Promise<EndingReceiptResult> {
  try {
    if (input.run.gate?.receiptPath) return { receiptPath: input.run.gate.receiptPath };
    // A v2 run's receipt names its package as the gate's does (prepareV2Run); only a v1 run is looked up below.
    const flowLoad = await loadRunFlow(input.run.setup, input.library ?? {});
    if (flowLoad && "problem" in flowLoad) return { receiptProblem: flowLoad.problem };
    const chosen = flowLoad ? undefined : input.run.setup?.profile;
    let profile: ProfilePackage = INTERCEPT_PROFILE;
    let selection: { profileId: string; version: string; intensityId?: string } = { profileId: INTERCEPT_PROFILE.id, version: INTERCEPT_PROFILE.version };
    if (chosen) {
      const library = await listLibrary(input.library ?? {});
      const entry = library.entries.find((item) => item.profileId === chosen.profileId && item.version === chosen.version);
      if (!entry || entry.packageHash !== chosen.packageHash) {
        return { receiptProblem: `Profile ${chosen.profileId}@${chosen.version} is no longer in the library with the same contents, so this run's receipt cannot name it.` };
      }
      profile = entry.package;
      selection = { profileId: chosen.profileId, version: chosen.version, intensityId: chosen.intensityId };
    }
    const prepared = flowLoad
      ? prepareV2Run(flowLoad.entry, flowLoad.graph, ADAPTER, input.run.runId, input.run.flowId, input.run.startedAt)
      : prepareLocalRun({
          profile,
          selection,
          adapter: ADAPTER,
          runId: input.run.runId,
          flowId: input.run.flowId,
          startedAt: input.run.startedAt,
        });
    if (!prepared.ready) return { receiptProblem: prepared.preflight.issues.map((issue) => issue.message).join(" ") };
    const planned = input.run.requirements ?? [];
    const completedAt = input.run.endedAt ?? (input.now?.() ?? new Date()).toISOString();
    const envelope = finalizeLocalRun(prepared, {
      completedAt,
      agent: { id: "claude-code" },
      requirements: { declared: planned.map(({ id, description }) => ({ id, description, mandatory: true as const })), results: [] },
      rules: { declared: [], results: [] },
      evaluators: { planned: [], results: [] },
      evidence: [],
      steps: [],
      limitations: ["The prompt text is not recorded; the run identifies it by hash and length.", ...(input.run.setup?.skippedByUser ? ["The user left Notched out of this message, so nothing was planned, watched or checked."] : []), ...[backgroundPlanLimitation(input.run)].filter((line): line is string => line !== undefined)],
    }, { notChecked: input.reason });
    const receiptDir = join(input.stateDir, "receipts");
    await mkdir(receiptDir, { recursive: true });
    const receiptFile = join(receiptDir, `${input.run.runId}.not-checked.receipt.json`);
    try {
      // The run's model calls before it ended: Council at the prompt, Supervisor's looks at flagged tool calls.
      const steps = [...(await councilSteps(input.stateDir, input.run)), ...(await messageCouncilSteps(input.stateDir, input.run, completedAt)), ...(await supervisorLookSteps(input.stateDir, input.run.runId, completedAt))];
      const written = receiptEnvelopeV2FromLocal(envelope.receipt, { runId: input.run.runId, attempt: 1, steps });
      await writeFile(receiptFile, `${JSON.stringify(written, null, 2)}\n`, { flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        return { receiptProblem: `The receipt for this run could not be written: ${error instanceof Error ? error.message : String(error)}` };
      }
    }
    return { receiptPath: relative(input.projectRoot, receiptFile).replaceAll("\\", "/") };
  } catch (error) {
    return { receiptProblem: `The receipt for this run could not be written: ${error instanceof Error ? error.message : String(error)}` };
  }
}
