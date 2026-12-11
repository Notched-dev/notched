import { randomUUID } from "node:crypto";
import { resolveProjectChecks, runProjectChecks, type CheckReuse, type CheckRunResult } from "@notched/checks";
import { createObservedLocalReceipt } from "@notched/receipts/internal";
import type { AdapterDescriptor } from "@notched/contracts";
import { evaluateGate, type GateFinding } from "@notched/verification";
import { createLocalReceipt, type LocalReceiptEnvelope, type NotCheckedReason, type NotchedResult } from "@notched/receipts";
import {
  resolveProfileSelection,
  type ProfilePackage,
  type ProfileSelectionRequest,
  type ResolvedProfileSelection,
} from "@notched/profiles";
import { expectedGateFindings, type EvaluatorPlan, type ExternalRule, type TaskRequirement } from "@notched/rules";
import { evaluatePreflight, type PreflightResult } from "./preflight.js";

export interface PrepareLocalRunInput {
  profile: ProfilePackage;
  selection: ProfileSelectionRequest;
  adapter: AdapterDescriptor;
  flowId?: string;
  runId?: string;
  startedAt?: string;
}

export interface PreparedLocalRun {
  ready: boolean;
  runId: string;
  flowId?: string;
  startedAt: string;
  selection: ResolvedProfileSelection;
  adapter: AdapterDescriptor;
  preflight: PreflightResult;
}

export interface LocalRunReport {
  completedAt: string;
  agent: { id: string; version?: string };
  requirements: { declared: TaskRequirement[]; results: NotchedResult[] };
  rules: { declared: ExternalRule[]; results: NotchedResult[] };
  evaluators: { planned: Array<EvaluatorPlan & { scope?: string }>; results: Array<{ id: string; result: NotchedResult }> };
  evidence: Array<{ ref: string; sha256: string; mediaType?: string }>;
  steps: Array<{ id: string; parentId?: string; startedAt: string; completedAt: string; status: "PASS" | "FAIL" | "UNKNOWN" }>;
  limitations: string[];
  model?: string;
  provider?: string;
}

export function prepareLocalRun(input: PrepareLocalRunInput): PreparedLocalRun {
  if (input.adapter.executionMode !== "local") throw new Error("prepareLocalRun accepts only local adapters.");
  const selection = resolveProfileSelection(input.selection, input.profile);
  const preflight = evaluatePreflight(selection.intensity, input.adapter);
  return {
    ready: preflight.ready,
    runId: input.runId ?? randomUUID(),
    ...(input.flowId ? { flowId: input.flowId } : {}),
    startedAt: input.startedAt ?? new Date().toISOString(),
    selection,
    adapter: structuredClone(input.adapter),
    preflight,
  };
}

export interface FinalizeLocalRunOptions {
  /**
   * When set, the run was never checked. The receipt records `outcome: not-checked` with this reason, a Gate verdict
   * of UNKNOWN (never PASS), no verification results, and every declared requirement/rule as UNKNOWN.
   */
  notChecked?: NotCheckedReason;
}

const NOT_CHECKED_SUMMARY: Record<NotCheckedReason, string> = {
  "no-change": "Not checked: nothing changed during this run.",
  "no-checks": "Not checked: there were no checks to run.",
  "no-gate-step": "Not checked: this edition does not check the work before the agent finishes.",
  "session-ended": "Not checked: the session ended before the agent finished.",
  "superseded": "Not checked: a new prompt arrived before this run finished.",
};

/** Builds a Gate verdict and local receipt from caller-reported execution results. */
export function finalizeLocalRun(prepared: PreparedLocalRun, report: LocalRunReport, options: FinalizeLocalRunOptions = {}): LocalReceiptEnvelope {
  if (prepared.adapter.executionMode !== "local") throw new Error("Local receipt finalization requires a local adapter.");
  if (!prepared.ready) throw new Error("Local run cannot be finalized because mandatory preflight capabilities are unavailable.");
  const expected = expectedGateFindings(report.requirements.declared, report.rules.declared, report.evaluators.planned);
  if (options.notChecked) {
    const summary = NOT_CHECKED_SUMMARY[options.notChecked];
    const unknown = (id: string, claim?: string): NotchedResult => ({ id, status: "UNKNOWN", summary, ...(claim ? { claim } : {}), evidenceRefs: [], required: true });
    const limitations = [
      ...report.limitations,
      ...prepared.preflight.warnings.map((warning) => warning.message),
      summary,
      "Nobody ran the project's checks for this run, and no result was verified.",
      "Local receipt has no Notched server signature or attestation.",
    ];
    return createLocalReceipt({
      runId: prepared.runId,
      ...(prepared.flowId ? { flowId: prepared.flowId } : {}),
      outcome: { kind: "not-checked", reason: options.notChecked },
      execution: {
        startedAt: prepared.startedAt,
        completedAt: report.completedAt,
        agent: report.agent,
        adapter: { id: prepared.adapter.id, version: prepared.adapter.version },
        runtimeVersion: prepared.adapter.runtimeVersion,
        ...(report.model ? { model: report.model } : {}),
        ...(report.provider ? { provider: report.provider } : {}),
      },
      profile: {
        id: prepared.selection.profileId,
        version: prepared.selection.version,
        intensityId: prepared.selection.intensityId,
        packageHash: prepared.selection.packageHash,
      },
      requirements: report.requirements.declared.map((item) => unknown(item.id, item.description)),
      rules: report.rules.declared.map((item) => unknown(item.id, item.description)),
      evaluators: report.evaluators.planned.map((plan) => ({
        id: plan.id,
        ...(plan.scope ? { scope: plan.scope } : {}),
        result: { ...unknown(plan.id), required: plan.mandatory },
      })),
      evidence: [],
      gate: { expected: expected.filter((item) => item.source !== "verification"), verdict: "UNKNOWN", summary },
      limitations,
      steps: [],
    });
  }
  const requirementResults = reconcileResults(report.requirements.declared, report.requirements.results, "requirement");
  const ruleResults = reconcileResults(report.rules.declared, report.rules.results, "rule");
  const evaluatorResults = reconcileEvaluators(report.evaluators.planned, report.evaluators.results);
  const findings: GateFinding[] = [
    ...requirementResults.map((result) => ({ ...result, source: "requirement" as const, required: true })),
    ...ruleResults.map((result) => ({ ...result, source: "rule" as const, required: true })),
    ...evaluatorResults.map(({ id, result }) => ({
      ...result,
      id,
      source: "evaluator" as const,
      required: report.evaluators.planned.find((plan) => plan.id === id)?.mandatory ?? false,
    })),
  ];
  const gate = evaluateGate({ expected, findings });
  const limitations = [
    ...report.limitations,
    ...prepared.preflight.warnings.map((warning) => warning.message),
    ...gate.unknown.map((reason) => `Gate UNKNOWN: ${reason}`),
    ...gate.failed.map((finding) => `Gate FAIL: ${finding}`),
    "Local receipt has no Notched server signature or attestation.",
    "Evidence references are recorded but their source contents are not fetched by the Core.",
  ];

  return createLocalReceipt({
    runId: prepared.runId,
    ...(prepared.flowId ? { flowId: prepared.flowId } : {}),
    outcome: { kind: "gated" },
    execution: {
      startedAt: prepared.startedAt,
      completedAt: report.completedAt,
      agent: report.agent,
      adapter: { id: prepared.adapter.id, version: prepared.adapter.version },
      runtimeVersion: prepared.adapter.runtimeVersion,
      ...(report.model ? { model: report.model } : {}),
      ...(report.provider ? { provider: report.provider } : {}),
    },
    profile: {
      id: prepared.selection.profileId,
      version: prepared.selection.version,
      intensityId: prepared.selection.intensityId,
      packageHash: prepared.selection.packageHash,
    },
    requirements: requirementResults.map((result) => ({ ...result, required: true })),
    rules: ruleResults.map((result) => ({ ...result, required: true })),
    evaluators: evaluatorResults.map(({ id, result }) => ({
      id,
      ...(report.evaluators.planned.find((plan) => plan.id === id)?.scope
        ? { scope: report.evaluators.planned.find((plan) => plan.id === id)!.scope }
        : {}),
      result: { ...result, id, required: report.evaluators.planned.find((plan) => plan.id === id)?.mandatory ?? false },
    })),
    evidence: report.evidence,
    gate: { expected, verdict: gate.verdict, summary: gate.summary },
    limitations,
    steps: report.steps,
  });
}

/**
 * Optional work between the checks and the receipt: an evaluator (for example Supervisor's final review) that needs
 * the check results. What it returns is added to the report before the Gate is evaluated.
 */
export type AfterChecks = (checkRuns: readonly CheckRunResult[]) => Promise<{
  evaluators?: LocalRunReport["evaluators"];
  evidence?: LocalRunReport["evidence"];
  limitations?: string[];
}>;

/** Runs the project's checks (its notched.config.json, or the checks Notched found in its own files) before composing the local receipt. */
export async function completeLocalRun(prepared: PreparedLocalRun, initialReport: LocalRunReport, projectRoot: string, options: { afterChecks?: AfterChecks; checksTimeBudgetMs?: number; checksReuse?: CheckReuse } = {}): Promise<LocalReceiptEnvelope> {
  if (prepared.adapter.executionMode !== "local") throw new Error("Local receipt finalization requires a local adapter.");
  if (!prepared.ready) throw new Error("Local run cannot be finalized because mandatory preflight capabilities are unavailable.");
  const resolved = await resolveProjectChecks(projectRoot);
  if (!resolved) throw new Error("The project has no checks: no notched.config.json, and Notched found none in its files.");
  const { config } = resolved;
  const checkRuns = await runProjectChecks(projectRoot, config.checks, { runId: prepared.runId, ...(options.checksTimeBudgetMs !== undefined ? { totalTimeoutMs: options.checksTimeBudgetMs } : {}), ...(options.checksReuse ? { reuse: options.checksReuse } : {}) });
  let report = initialReport;
  if (options.afterChecks) {
    const extra = await options.afterChecks(checkRuns);
    report = {
      ...report,
      evaluators: {
        planned: [...report.evaluators.planned, ...(extra.evaluators?.planned ?? [])],
        results: [...report.evaluators.results, ...(extra.evaluators?.results ?? [])],
      },
      evidence: [...report.evidence, ...(extra.evidence ?? [])],
      limitations: [...report.limitations, ...(extra.limitations ?? [])],
    };
  }
  // The checks' own logs are evidence before the report is finalized, so an evaluator that cites them (a Profile's
  // "required checks" step) validates. Seen live: they were added only afterwards, and every such receipt was refused.
  const checkEvidence = checkRuns.map((run) => ({ ref: run.evidenceRef, sha256: run.evidenceSha256, mediaType: "text/plain" }));
  const evidence = [...report.evidence, ...checkEvidence.filter((item) => !report.evidence.some((existing) => existing.ref === item.ref))];
  report = { ...report, evidence };
  const base = finalizeLocalRun(prepared, report);
  const checks = new Map(config.checks.map((check) => [check.id, check]));
  const verificationFindings: GateFinding[] = checkRuns.map((result) => ({
    id: result.checkId,
    source: "verification",
    status: result.status,
    summary: checkSummary(result),
    evidenceRefs: [result.evidenceRef],
    required: true,
  }));
  const expected = [...base.receipt.gate.expected, ...checkRuns.map((result) => ({ id: result.checkId, source: "verification" as const }))];
  const findings: GateFinding[] = [
    ...base.receipt.requirements.map((result) => ({ ...result, source: "requirement" as const, required: true })),
    ...base.receipt.rules.map((result) => ({ ...result, source: "rule" as const, required: true })),
    ...base.receipt.evaluators.map(({ id, result }) => ({ ...result, id, source: "evaluator" as const, required: result.required })),
    ...verificationFindings,
  ];
  const gate = evaluateGate({ expected, findings });
  const limitations = [
    ...base.receipt.limitations.filter((item) => !item.startsWith("Gate UNKNOWN:") && !item.startsWith("Gate FAIL:") && item !== "Evidence references are recorded but their source contents are not fetched by the Core."),
    "Caller-reported evidence references are recorded but their source contents are not fetched by the Core.",
    ...gate.unknown.map((reason) => `Gate UNKNOWN: ${reason}`),
    ...gate.failed.map((failure) => `Gate FAIL: ${failure}`),
  ];
  const reused = checkRuns.filter((run) => run.reusedFrom);
  if (reused.length > 0) {
    limitations.push(`Not run again: ${reused.map((run) => `'${run.checkId}'`).join(", ")}. ${reused.length === 1 ? "It" : "Each"} passed earlier on a byte-identical working tree (every project file the same, by git tree); the earlier PASS and log are reused. A change git does not see, such as installed dependencies or the environment, would not be noticed.`);
  }
  for (const result of base.receipt.requirements) {
    if (result.status === "PASS" && !checkRuns.some((run) => run.status === "PASS" && checks.get(run.checkId)?.supportsRequirements.includes(result.id))) {
      limitations.push(`Requirement '${result.id}' is PASS by caller-reported evidence only; no configured passing check supports it.`);
    }
  }
  const receipt = base.receipt;
  return createObservedLocalReceipt({
    runId: prepared.runId,
    ...(receipt.flowId ? { flowId: receipt.flowId } : {}),
    execution: {
      startedAt: receipt.execution.startedAt,
      completedAt: receipt.execution.completedAt,
      agent: receipt.execution.agent,
      adapter: receipt.execution.adapter,
      runtimeVersion: receipt.execution.runtimeVersion,
      ...(receipt.execution.model ? { model: receipt.execution.model } : {}),
      ...(receipt.execution.provider ? { provider: receipt.execution.provider } : {}),
    },
    profile: receipt.profile,
    requirements: receipt.requirements,
    rules: receipt.rules,
    evaluators: receipt.evaluators,
    evidence: report.evidence,
    gate: { expected, verdict: gate.verdict, summary: gate.summary },
    limitations,
    steps: receipt.steps,
  }, checkRuns);
}

function checkSummary(result: CheckRunResult): string {
  if (result.status === "PASS" && result.reusedFrom) return `Notched did not run check '${result.checkId}' again: it passed in run ${result.reusedFrom.run} on this identical working tree (${result.reusedFrom.tree}), and that PASS and its log are reused.`;
  return result.status === "PASS" ? `Notched ran check '${result.checkId}' successfully.` : result.status === "FAIL" ? `Notched ran check '${result.checkId}' and it exited ${result.exitCode}.` : `Notched could not establish the outcome of check '${result.checkId}': ${result.unknownReason}.`;
}

function reconcileResults(
  declarations: Array<{ id: string; description: string }>,
  results: NotchedResult[],
  kind: "requirement" | "rule",
): NotchedResult[] {
  const reconciled: NotchedResult[] = [];
  for (const declaration of declarations) {
    const matching = results.filter((result) => result.id === declaration.id);
    if (matching.length === 0) {
      reconciled.push({
        id: declaration.id,
        status: "UNKNOWN",
        summary: `No ${kind} result was supplied.`,
        claim: declaration.description,
        evidenceRefs: [],
        required: true,
      });
    } else {
      reconciled.push(...matching.map((result) => ({ ...result, claim: declaration.description, required: true })));
    }
  }
  const declaredIds = new Set(declarations.map((item) => item.id));
  reconciled.push(...results.filter((result) => !declaredIds.has(result.id)).map((result) => ({ ...result, required: true })));
  return reconciled;
}

function reconcileEvaluators(
  plans: Array<EvaluatorPlan & { scope?: string }>,
  results: Array<{ id: string; result: NotchedResult }>,
): Array<{ id: string; result: NotchedResult }> {
  const reconciled: Array<{ id: string; result: NotchedResult }> = [];
  for (const plan of plans) {
    const matching = results.filter((item) => item.id === plan.id);
    if (matching.length === 0) {
      reconciled.push({
        id: plan.id,
        result: { id: plan.id, status: "UNKNOWN", summary: "No evaluator result was supplied.", evidenceRefs: [], required: plan.mandatory },
      });
    } else {
      reconciled.push(...matching.map((item) => ({ id: plan.id, result: { ...item.result, id: plan.id, required: plan.mandatory } })));
    }
  }
  const plannedIds = new Set(plans.map((item) => item.id));
  reconciled.push(...results.filter((item) => !plannedIds.has(item.id)).map((item) => ({ id: item.id, result: { ...item.result, required: false } })));
  return reconciled;
}
