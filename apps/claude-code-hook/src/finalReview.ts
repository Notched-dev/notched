import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { changedPathsBetween, describeSymbolChanges, reviewDiff, safeFileName, symbolChanges, type HookEventRecord, type PlannedRequirement, type ReportedResult } from "@notched/adapter-claude-code";
import type { CheckRunResult } from "@notched/checks";
import type { LocalRunReport } from "@notched/core";
import { loadSupervisorConfig, screenClaimsWithJev, superviseRun, supervisorModelFor, withoutConfirmed, type JevScreenResult, type ModelKind, type SupervisorDependencies, type SupervisorFinding, type SupervisorInput, type SupervisorResult } from "@notched/supervisor";
import { loadProviderEnvironment } from "@notched/models";
import type { ModelCallUsage } from "./modelSteps.js";

/**
 * Supervisor's final review at the stop: an independent model reads the builder's PASS claims next to the evidence
 * Notched has (the run's diff, the checks Notched just ran, the tool calls it saw) and rates each claim SUPPORTED,
 * CONTRADICTED, or UNVERIFIED. It becomes two Gate evaluators:
 *
 * - `supervisor-contradictions` (always mandatory): FAIL when a claim is contradicted.
 * - `supervisor-verification` (mandatory with `blockOn: "unverified"`): UNKNOWN when a claim is not supported.
 *
 * Jev looks first when its key is here: one yes/no question per PASS claim, in one call. Claims Jev confidently sees
 * done in the evidence are confirmed without the larger model; the rest (unsure, "no", or Jev not answering) go to the
 * larger model as before. Jev never contradicts a claim by itself.
 *
 * The review is a model judgment. It can catch a claim the evidence conflicts with; it cannot establish that the
 * work is correct, and its SUPPORTED is not proof. A review that cannot run (no key, budget, provider error) is
 * UNKNOWN, never a pass.
 */
export const FINAL_REVIEW_EVALUATORS = { contradictions: "supervisor-contradictions", verification: "supervisor-verification" } as const;
/** The same review over task-list boxes the run ticked (tickedTasks.ts): its own evaluators, so both can be in one receipt. */
export const TICK_REVIEW_EVALUATORS = { contradictions: "supervisor-ticks-contradictions", verification: "supervisor-ticks-verification" } as const;
export const FINAL_REVIEW_SCHEMA = "notched.claude-code.final-review/1";
const MAX_DIFF_CHARS = 200_000;
const OUTPUT_TAIL_CHARS = 4_000;

export interface FinalReviewInput {
  projectRoot: string;
  stateDir: string;
  runId: string;
  attempt: number;
  blockOn: "contradicted" | "unverified";
  /** The running Profile, whose own model settings (if any) go over the machine's. */
  profileId?: string;
  /** Whether the Profile's checker looks at the claims first (its quick-check `screenClaims`, with Jev). */
  screenClaims?: boolean;
  /** The running Profile's exact MAJOR.MINOR version and the review step's id: with `profileId`, what Notched Hosted needs to pick the Profile's model. */
  profileVersion?: string;
  stepId?: string;
  /** The Profile's model choice for the review. Resolved like any block's: preferred model, else its kind, else default. */
  model?: { kind: ModelKind; prefer?: string };
  /** The requirements the Gate holds the builder to (waived ones removed). */
  requirements: readonly PlannedRequirement[];
  /** The builder's reported results for those requirements. */
  claims: readonly ReportedResult[];
  checkRuns: readonly CheckRunResult[];
  events: readonly HookEventRecord[];
  workingTree: { atStart?: string; atStop?: string };
  /** Replaces the real Supervisor, for tests. */
  review?: typeof superviseRun;
  /**
   * Jev's first look. Default: the real one, except when `review` is replaced (tests), where it is off unless given.
   * `false` turns it off.
   */
  jev?: typeof screenClaimsWithJev | false;
  dependencies?: SupervisorDependencies;
  /**
   * Review boxes ticked in a task list instead of the agent's report. Its own evaluator ids; it says in plain words what
   * an unsupported tick risks; and when the review cannot run, that is recorded but does not hold the stop, since no
   * Profile asked for it.
   */
  ticks?: boolean;
}

export interface FinalReviewOutcome extends Required<Pick<LocalRunReport, "evaluators" | "evidence" | "limitations">> {
  /** Lines for Claude when the review blocks. */
  reasons: string[];
  /** Stable parts of the result for the stuck guard. */
  repeatKey: string[];
  /** The review's findings, when it ran. Kept only by research capture, which the user turns on. */
  findings?: Array<{ requirementId: string; status: string; reason: string }>;
  /** The review's model calls and whether it answered, for the receipt's steps. */
  review?: { answered: boolean; calls: ModelCallUsage[] };
}

export async function runFinalReview(input: FinalReviewInput): Promise<FinalReviewOutcome> {
  const review = input.review ?? superviseRun;
  const supervisorInput = await buildSupervisorInput(input);
  const jevScreen = input.jev ?? (input.review || input.screenClaims !== true ? false : screenClaimsWithJev);
  const jev: JevScreenResult | undefined = jevScreen
    ? await jevScreen(supervisorInput, { projectRoot: input.projectRoot, probes: Object.fromEntries(input.requirements.flatMap((item) => (item.probe ? [[item.id, item.probe]] : []))), ...(input.dependencies?.getEnvironment ? { getEnvironment: input.dependencies.getEnvironment } : {}) }).catch((error) => ({ ran: false, reason: error instanceof Error ? error.message : String(error), decisions: [], confirmAt: 0 }))
    : undefined;
  const confirmedByJev = (jev?.decisions ?? []).filter((item) => item.confirmed);
  let result: SupervisorResult;
  let chosen: ReturnType<typeof supervisorModelFor> | undefined;
  try {
    let dependencies = input.dependencies ?? {};
    if (input.profileId && input.profileVersion && input.stepId && !dependencies.profileStep) {
      dependencies = { ...dependencies, profileStep: { profileId: input.profileId, version: input.profileVersion, step: input.stepId } };
    }
    if (input.model || input.profileId) {
      // The Profile names a kind (and maybe a model); the settings, with the Profile's own on top, say what each kind
      // means on this machine. Without a kind the review uses those settings' model.
      const config = dependencies.config ?? await loadSupervisorConfig(input.projectRoot, { ...(input.profileId ? { profileId: input.profileId } : {}) }).catch(() => undefined);
      if (config && input.model) {
        chosen = supervisorModelFor(config, input.model, await (dependencies.getEnvironment ?? (() => loadProviderEnvironment(input.projectRoot)))());
        dependencies = { ...dependencies, config: { ...config, provider: chosen.provider, model: chosen.model } };
      } else if (config) {
        dependencies = { ...dependencies, config };
      }
    }
    result = await review(jev ? withoutConfirmed(supervisorInput, jev) : supervisorInput, input.projectRoot, dependencies);
    if (result.status === "OK" && confirmedByJev.length > 0) {
      result = { ...result, findings: [...result.findings, ...confirmedByJev.map((item): SupervisorFinding => ({
        requirementId: item.requirementId, claimStatus: "PASS", status: "SUPPORTED", evidenceRefs: [],
        reason: `Jev saw it done in the evidence (probability ${item.probability.toFixed(2)}); the larger model did not need to look.`,
      }))] };
    }
  } catch (error) {
    result = { status: "UNKNOWN", findings: [], calls: [], totals: { inputTokens: 0, outputTokens: 0, totalTokens: 0, durationMs: 0 }, evidenceTruncated: false, reasons: [`Supervisor failed: ${error instanceof Error ? error.message : String(error)}`] };
  }

  // The record keeps findings and usage, never the diff, check output, or claim text.
  const dir = join(input.stateDir, "supervisor");
  await mkdir(dir, { recursive: true });
  const file = join(dir, `${safeFileName(input.runId)}${input.ticks ? "-ticks" : ""}.attempt-${input.attempt}.json`);
  // A preferred model cannot be sent to Notched Hosted, so the choice looks like a fallback; but when Hosted says it used
  // the model the Profile step names, the preference was honoured by Hosted. Only that answer counts.
  const hostedModelFrom = result.calls.find((call) => call.hostedModelFrom)?.hostedModelFrom;
  const fellBack = Boolean(chosen?.fellBack) && !(chosen?.provider === "hosted" && result.calls.length > 0 && result.calls.every((call) => call.hostedModelFrom === "profile"));
  const record = {
    schema: FINAL_REVIEW_SCHEMA,
    runId: input.runId,
    attempt: input.attempt,
    blockOn: input.blockOn,
    ...(chosen ? { model: { ...input.model, used: chosen.model, provider: chosen.provider, why: chosen.why, ...(fellBack ? { fellBack: true } : {}), ...(hostedModelFrom ? { hostedModelFrom } : {}) } } : {}),
    status: result.status,
    findings: result.findings.map(({ requirementId, claimStatus, status, reason, evidenceRefs }) => ({ requirementId, claimStatus, status, reason, evidenceRefs })),
    calls: result.calls,
    ...(jev ? { jev: { ran: jev.ran, ...(jev.reason ? { reason: jev.reason } : {}), confirmAt: jev.confirmAt, ...(jev.call ? { call: jev.call } : {}), decisions: jev.decisions } } : {}),
    totals: result.totals,
    evidenceTruncated: result.evidenceTruncated,
    reasons: result.reasons,
  };
  const bytes = Buffer.from(`${JSON.stringify(record, null, 2)}\n`, "utf8");
  await writeFile(file, bytes, { flag: "wx" });
  const ref = relative(input.projectRoot, file).replaceAll("\\", "/");
  const evidence = [{ ref, sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`, mediaType: "application/json" }];

  const ids = input.ticks ? TICK_REVIEW_EVALUATORS : FINAL_REVIEW_EVALUATORS;
  const planned = [
    { id: ids.contradictions, mandatory: true },
    { id: ids.verification, mandatory: input.blockOn === "unverified" },
  ];
  const evaluatorResult = (id: string, status: "PASS" | "FAIL" | "UNKNOWN", summary: string) => ({
    id,
    result: { id, status, summary, evidenceRefs: [ref], required: planned.find((plan) => plan.id === id)!.mandatory },
  });
  const limitations = [
    "Supervisor's final review is a model judgment over the evidence Notched sent it. It can find a claim the evidence conflicts with; it cannot establish that the work is correct, and SUPPORTED is not proof.",
    ...(input.workingTree.atStart && input.workingTree.atStop ? ["In a shared working tree, the reviewed diff also contains other agents' changes made during this run."] : []),
    ...(result.evidenceTruncated || supervisorInput.evidence.diffTruncated ? ["The review saw a shortened diff or check output."] : []),
    ...(confirmedByJev.length > 0 ? [`Jev alone confirmed ${confirmedByJev.length} PASS claim(s) (${confirmedByJev.map((item) => item.requirementId).join(", ")}): a quick yes/no model with a confidence, whose accuracy on Notched's questions is not measured yet.`] : []),
  ];

  if (result.status !== "OK" && input.ticks) {
    const summary = `Supervisor could not check the tasks ticked done in this run (${result.status}): ${result.reasons.join(" ") || "no reason given"}. The ticks stay unchecked.`;
    const notBlocking = planned.map((plan) => ({ ...plan, mandatory: false }));
    return {
      evaluators: { planned: notBlocking, results: notBlocking.map((plan) => ({ id: plan.id, result: { id: plan.id, status: "UNKNOWN" as const, summary, evidenceRefs: [ref], required: false } })) },
      evidence, limitations: [...limitations, summary], review: reviewCalls(result, jev), reasons: [], repeatKey: [],
    };
  }
  if (result.status !== "OK") {
    const why = result.reasons.join(" ") || "no reason given";
    const summary = `Supervisor's final review did not run (${result.status}): ${why}`;
    return {
      evaluators: { planned, results: [evaluatorResult(planned[0]!.id, "UNKNOWN", summary), evaluatorResult(planned[1]!.id, "UNKNOWN", summary)] },
      evidence,
      limitations,
      review: reviewCalls(result, jev),
      reasons: [`${summary} This Profile requires the review, so the stop is not accepted without it. If the reason is a missing key or budget, tell the user.`],
      repeatKey: [`review:${result.status}`],
    };
  }

  const reviewed = result.findings.filter((finding) => finding.claimStatus === "PASS");
  const contradicted = reviewed.filter((finding) => finding.status === "CONTRADICTED");
  const unverified = reviewed.filter((finding) => finding.status === "UNVERIFIED");
  const list = (items: SupervisorFinding[]) => items.map((item) => `'${item.requirementId}' (${item.reason})`).join("; ");
  const task = (id: string) => input.requirements.find((item) => item.id === id)?.description.replace(/^Task ticked done in /, "") ?? id;
  const reasons: string[] = input.ticks ? [
    ...contradicted.map((item) => `A task is ticked done, but the evidence says otherwise: ${task(item.requirementId)}. ${item.reason} Left ticked, the task list says this is built when it is not, and whoever works from it next (the user, a teammate, the next agent) builds on something missing. Finish the task, or untick it.`),
    ...(input.blockOn === "unverified"
      ? unverified.map((item) => `A task is ticked done, but nothing in this run's changes or checks shows it: ${task(item.requirementId)}. ${item.reason} An unchecked tick is how "done" turns out to be missing later, when it costs more to find. Show it (make the change, or run the check that proves it), or untick it.`)
      : []),
  ] : [
    ...contradicted.map((item) => `Supervisor: your PASS claim for '${item.requirementId}' is contradicted by the evidence: ${item.reason} Fix the work, or report it as FAIL.`),
    ...(input.blockOn === "unverified"
      ? unverified.map((item) => `Supervisor: your PASS claim for '${item.requirementId}' is not supported by the evidence it could see: ${item.reason} Show it (run the check that proves it, so Notched sees it), or report UNKNOWN.`)
      : []),
  ];
  if (input.blockOn === "contradicted" && unverified.length > 0) limitations.push(`Supervisor could not confirm these PASS claims from the evidence (not blocking in this Profile): ${list(unverified)}.`);
  return {
    evaluators: {
      planned,
      results: [
        evaluatorResult(
          planned[0]!.id,
          contradicted.length > 0 ? "FAIL" : "PASS",
          contradicted.length > 0 ? `Supervisor found PASS claims contradicted by the evidence: ${list(contradicted)}.` : `Supervisor found no PASS claim contradicted by the evidence (${reviewed.length} reviewed).`,
        ),
        evaluatorResult(
          planned[1]!.id,
          unverified.length > 0 ? "UNKNOWN" : "PASS",
          unverified.length > 0
            ? `Supervisor could not confirm these PASS claims from the evidence: ${list(unverified)}.`
            : `Supervisor left no PASS claim unconfirmed (${reviewed.length - contradicted.length} supported, ${contradicted.length} contradicted).`,
        ),
      ],
    },
    evidence,
    limitations,
    reasons,
    findings: result.findings.map(({ requirementId, status, reason }) => ({ requirementId, status, reason })),
    review: reviewCalls(result, jev),
    repeatKey: [...contradicted.map((item) => `contradicted:${item.requirementId}`), ...(input.blockOn === "unverified" ? unverified.map((item) => `unverified:${item.requirementId}`) : [])],
  };
}

function reviewCalls(result: SupervisorResult, jev?: JevScreenResult): { answered: boolean; calls: ModelCallUsage[] } {
  return {
    answered: result.status === "OK",
    calls: [...(jev?.call ? [{ provider: jev.call.via === "hosted" ? "hosted" : "jev", model: jev.call.model, ...(jev.call.inputTokens !== undefined ? { inputTokens: jev.call.inputTokens } : {}), ...(jev.call.outputTokens !== undefined ? { outputTokens: jev.call.outputTokens } : {}), ...(jev.call.allowanceShare !== undefined ? { allowanceShare: jev.call.allowanceShare } : {}), durationMs: jev.call.durationMs }] : []), ...result.calls.map((call) => ({
      provider: call.providerId,
      model: call.answeredModelId || call.configuredModelId,
      ...(call.inputTokens !== undefined ? { inputTokens: call.inputTokens } : {}),
      ...(call.outputTokens !== undefined ? { outputTokens: call.outputTokens } : {}),
      durationMs: call.durationMs,
      ...(call.costUsd !== undefined ? { costUsd: call.costUsd } : {}),
      ...(call.allowanceShare !== undefined ? { allowanceShare: call.allowanceShare } : {}),
    }))],
  };
}

/** The evidence the final review reads. Research capture keeps the same evidence, whether or not the review runs. */
export async function buildSupervisorInput(input: Pick<FinalReviewInput, "projectRoot" | "workingTree" | "events" | "checkRuns" | "requirements" | "claims">): Promise<SupervisorInput> {
  const { atStart, atStop } = input.workingTree;
  const changed = atStart && atStop ? await changedPathsBetween(input.projectRoot, atStart, atStop) : undefined;
  const diff = atStart && atStop ? await reviewDiff(input.projectRoot, atStart, atStop, MAX_DIFF_CHARS) : undefined;
  const symbols = atStart && atStop ? await symbolChanges(input.projectRoot, atStart, atStop).catch(() => undefined) : undefined;
  const editedPaths = [...new Set(input.events.filter((event) => event.event === "PostToolUse" && event.path).map((event) => event.path!))];
  const checks = await Promise.all(
    input.checkRuns.map(async (run) => ({
      id: run.checkId,
      status: run.status,
      ...(run.exitCode !== undefined ? { exitCode: run.exitCode } : {}),
      outputTail: await tail(resolve(input.projectRoot, run.evidenceRef)),
    })),
  );
  return {
    requirements: input.requirements.map(({ id, description }) => ({ id, description })),
    claims: input.claims
      .filter((claim) => claim.status !== "OUT_OF_SCOPE")
      .map((claim) => ({ requirementId: claim.requirementId, status: claim.status as "PASS" | "FAIL" | "UNKNOWN", summary: claim.summary })),
    evidence: {
      changedFiles: changed ?? editedPaths,
      diff: diff?.diff ?? "",
      diffTruncated: diff?.truncated ?? false,
      checks,
      toolEvents: input.events
        // Failed calls too (a failing test run is evidence), marked as failed in the command text the reviewer sees.
        .filter((event) => (event.event === "PostToolUse" || event.event === "PostToolUseFailure") && event.tool)
        .map((event) => ({ tool: event.tool!, ...(event.path ? { path: event.path } : {}), ...(event.command ? { command: event.event === "PostToolUseFailure" ? `${event.command} (failed)` : event.command } : {}) })),
      ...(symbols?.length ? { symbols: symbols.map((item) => describeSymbolChanges([item]).slice(0, 600)) } : {}),
    },
  };
}

async function tail(path: string): Promise<string> {
  try {
    const text = await readFile(path, "utf8");
    return text.length > OUTPUT_TAIL_CHARS ? text.slice(-OUTPUT_TAIL_CHARS) : text;
  } catch {
    return "";
  }
}
