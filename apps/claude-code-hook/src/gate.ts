import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { backgroundPlanLimitation, CHANGES_NOT_SEEN, changedPathsBetween, fingerprintLimit, missedHooksLimitation, readRequirementReport, reportPath, writeResearchCapture, type StopGateContext, type StopGateOutcome } from "@notched/adapter-claude-code";
import { CHECK_CONFIG_FILE, describeNotFound, findLooseTests, folderHasCode, matchRequiredChecks, onlyDocuments, resolveProjectChecks, roleOfRequired, type ProjectChecksResolution } from "@notched/checks";
import type { AdapterDescriptor } from "@notched/contracts";
import { completeLocalRun, evaluatePreflight, finalizeLocalRun, prepareLocalRun, type AfterChecks, type LocalRunReport, type PreparedLocalRun } from "@notched/core";
import { receiptEnvelopeV2FromLocal, type NotCheckedReason } from "@notched/receipts";
import { listLibrary, type FlowGraph, type FlowNode, type LibraryEntryV2, type LibraryOptions, type ProfileIntensity, type ProfilePackage } from "@notched/profiles";
import type { CheckRunResult } from "@notched/checks";
import { conditionHolds, describeCondition, loadRunFlow, nodesAt, triageChangeRequested, type ConditionState } from "./flowRun.js";
import { changedCheckFiles, changedChecks, label as guardLabel, removedTests, runGuard, switchedOffTests } from "./guards.js";
import { lookForCaught } from "./caught.js";
import { runEvaluator, type EvaluatorJudge } from "./evaluator.js";
import { explainFailure, runFileChanges, type RunFileChanges } from "./attribution.js";
import { whatFailed, whatTimedOut } from "./failedItems.js";
import { learnFromChecks } from "./projectLearning.js";
import { buildSupervisorInput, runFinalReview, type FinalReviewInput, type FinalReviewOutcome } from "./finalReview.js";
import { tickClaims, tickedTasks } from "./tickedTasks.js";
import { councilSteps, localStep, messageCouncilSteps, supervisorLookSteps, type ModelStep } from "./modelSteps.js";

/**
 * Built-in Profile for interception runs until Council produces Task Requirements: one mandatory gate step that runs
 * the project's configured checks. It is a real, hashed Profile package, so receipts identify it exactly.
 */
export const INTERCEPT_PROFILE: ProfilePackage = {
  schemaVersion: "notched.profile/1",
  id: "claude-code-intercept",
  version: "0.1",
  displayName: "Claude Code interception (checks only)",
  defaultIntensityId: "checks",
  intensityVariants: [
    {
      id: "checks",
      label: "Checks only",
      steps: [
        {
          id: "verify-project-checks",
          role: "gate",
          instruction: "When the agent stops, run the project's configured checks and block the stop unless the Gate passes.",
          mandatory: true,
          requiredCapabilities: ["agent.events.observe"],
        },
      ],
    },
  ],
};

/** File tools whose use means the run changed project files. Bash can change files too; see the limitation below. */
const MODIFYING_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

export interface CoreStopGateOptions {
  /** Run the gate even when the run used no file-editing tool. Default false. */
  gateEveryStop?: boolean;
  /** Library folders, for tests. */
  library?: LibraryOptions;
  /** Replaces the real Supervisor in the final review, for tests. */
  review?: FinalReviewInput["review"];
  /** Replaces the model call of a v2 Profile's evaluator blocks, for tests. */
  judge?: EvaluatorJudge;
  now?: () => Date;
  /**
   * Time for all checks together at one stop, in ms. Claude Code kills the Stop hook at its timeout (600 s as
   * `notched install` sets it) and then lets the stop through with no result, so the checks must end well before
   * that; a check that runs out of time is UNKNOWN. Default 480 s, leaving room for Supervisor's final review.
   */
  checksTimeBudgetMs?: number;
  /**
   * Reuse a check's PASS from an earlier stop on a byte-identical working tree instead of running it again (see
   * CheckReuse in @notched/checks). Default true; needs the tree fingerprint at the stop.
   */
  reuseChecks?: boolean;
}

/** Where the Stop gate remembers passes, in the project's Notched state folder. */
export const CHECK_PASSES_FILE = "check-passes.json";

export const DEFAULT_CHECKS_TIME_BUDGET_MS = 480_000;

/** A Stop gate backed by Core: Notched runs the configured checks, evaluates the Gate, and writes a receipt. */
export function createCoreStopGate(options: CoreStopGateOptions = {}): (context: StopGateContext) => Promise<StopGateOutcome> {
  return async (context) => {
    const adapter: AdapterDescriptor = {
      id: "claude-code",
      version: "0.1.0",
      // Claude Code does not report its version in hook input.
      runtimeVersion: "unknown",
      executionMode: "local",
      // Observed directly: this gate is running because Claude Code delivered the run's hook events.
      capabilities: ["agent.events.observe"],
    };
    /**
     * The receipt names the Profile the run actually followed: the project's choice, or the built-in checks-only one.
     * Resolving it can fail when the library no longer has the exact package; that is a receipt problem, not a crash.
     */
    const flowLoad = await loadRunFlow(context.run.setup, options.library ?? {});
    if (flowLoad && "problem" in flowLoad) return { verdict: "UNKNOWN", reasons: [flowLoad.problem] };
    const flow = flowLoad?.graph;
    const stopNodes = flow ? nodesAt(flow, "stop") : [];
    /** Prepares a receipt run: v1 through Core; v2 from the edition (Core uses only its ids and package hash). */
    const prepare = async (runId: string): Promise<PreparedLocalRun | { problem: string }> => {
      if (flowLoad) return prepareV2Run(flowLoad.entry, flowLoad.graph, adapter, runId, context.run.flowId, context.run.startedAt);
      const resolved = await resolveProfile();
      if ("problem" in resolved) return resolved;
      return prepareLocalRun({ profile: resolved.profile, selection: resolved.selection, adapter, runId, flowId: context.run.flowId, startedAt: context.run.startedAt });
    };
    const resolveProfile = async (): Promise<{ profile: ProfilePackage; selection: { profileId: string; version: string; intensityId?: string } } | { problem: string }> => {
      const chosen = context.run.setup?.profile;
      if (!chosen) return { profile: INTERCEPT_PROFILE, selection: { profileId: INTERCEPT_PROFILE.id, version: INTERCEPT_PROFILE.version } };
      const library = await listLibrary(options.library ?? {});
      const entry = library.entries.find((item) => item.profileId === chosen.profileId && item.version === chosen.version);
      if (!entry || entry.packageHash !== chosen.packageHash) {
        return { problem: `Profile ${chosen.profileId}@${chosen.version} (${chosen.packageHash}) is no longer in the library with the same contents, so this run's receipt cannot name it.` };
      }
      return { profile: entry.package, selection: { profileId: chosen.profileId, version: chosen.version, intensityId: chosen.intensityId } };
    };
    /** Writes the one receipt for a run Notched never checked. A failure is recorded, never thrown. */
    const writeNotChecked = async (reason: NotCheckedReason, extra: string[] = []): Promise<{ receiptPath?: string; receiptProblem?: string }> => {
      try {
        const prepared = await prepare(context.run.runId);
        if ("problem" in prepared) return { receiptProblem: prepared.problem };
        if (!prepared.ready) return { receiptProblem: prepared.preflight.issues.map((issue) => issue.message).join(" ") };
        const planned = context.run.requirements ?? [];
        const completedAt = (options.now?.() ?? new Date()).toISOString();
        const envelope = finalizeLocalRun(prepared, {
          completedAt,
          agent: { id: "claude-code" },
          requirements: { declared: planned.map(({ id, description }) => ({ id, description, mandatory: true as const })), results: [] },
          rules: { declared: [], results: [] },
          evaluators: { planned: [], results: [] },
          evidence: [],
          steps: [],
          limitations: ["The prompt text is not recorded; the run identifies it by hash and length.", ...optional(backgroundPlanLimitation(context.run)), ...optional(missedHooksLimitation(context.missedHooks)), ...optional(fingerprintLimit(context.workingTree.atStop)), ...extra],
        }, { notChecked: reason });
        const receiptDir = join(context.stateDir, "receipts");
        await mkdir(receiptDir, { recursive: true });
        const receiptFile = join(receiptDir, `${context.run.runId}.not-checked.receipt.json`);
        const steps = [...(await councilSteps(context.stateDir, context.run)), ...(await messageCouncilSteps(context.stateDir, context.run, completedAt)), ...(await supervisorLookSteps(context.stateDir, context.run.runId, completedAt))];
        const written = receiptEnvelopeV2FromLocal(envelope.receipt, { runId: context.run.runId, attempt: 1, steps });
        try {
          await writeFile(receiptFile, `${JSON.stringify(written, null, 2)}\n`, { flag: "wx" });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
        return { receiptPath: relative(context.projectRoot, receiptFile).replaceAll("\\", "/") };
      } catch (error) {
        return { receiptProblem: `The receipt for this run could not be written: ${error instanceof Error ? error.message : String(error)}` };
      }
    };
    // Writing its own report is not a change to the project: it must not turn an unchanged run into a checked one.
    const ownReport = (path: string | undefined): boolean => path !== undefined && /(?:^|\/)\.notched\/claude-code\/reports\/[^/]+\.json$/.test(path.replaceAll("\\", "/"));
    const usedFileTools = context.events.some((event) => event.event === "PostToolUse" && event.tool !== undefined && MODIFYING_TOOLS.has(event.tool) && !ownReport(event.path));
    const { atStart, atStop } = context.workingTree;
    const treeKnown = atStart !== undefined && atStop !== undefined;
    const treeChanged = treeKnown && atStart !== atStop;
    const unseen = fingerprintLimit(atStop);
    // With both fingerprints, git decides (this catches Bash edits). Without them, fall back to file-tool use.
    const changed = treeKnown ? treeChanged || usedFileTools : usedFileTools;
    const planned = context.run.requirements ?? [];
    // Advisory to-dos (a gentle Profile intensity) guide the agent; the Gate does not hold it to them.
    const advisory = context.run.setup?.requirements === "advisory";
    const requirements = advisory ? [] : planned;
    // A run with Task Requirements is always gated: each requirement needs an accounted result.
    if (!changed && requirements.length === 0 && !options.gateEveryStop) {
      const saw = await lookForCaught(context, { removed: [], switchedOff: false, checks: [] });
      return {
        verdict: "SKIPPED",
        ...(saw ? { saw } : {}),
        reasons: [
          treeKnown
            ? `The working tree did not change during this run, so checks were not run.${unseen ? ` ${unseen}` : ""}`
            : "No file-editing tool was used in this run and the working tree could not be compared with git, so checks were not run. Changes made only through Bash may be missed.",
        ],
        ...(await writeNotChecked("no-change")),
      };
    }
    let foundChecks: ProjectChecksResolution | undefined;
    try {
      foundChecks = await resolveProjectChecks(context.projectRoot);
    } catch (error) {
      return { verdict: "UNKNOWN", reasons: [`The project's checks could not be loaded: ${error instanceof Error ? error.message : String(error)}`] };
    }
    // Swapping the test command for one that always passes, or removing it, also turned the gate to a silent PASS or SKIPPED.
    const swapped = await changedChecks(context.projectRoot, context.workingTree.atStart, context.workingTree.atStop);
    const swappedLimitation = swapped.length > 0 ? [`Check commands were changed or removed during this run, so the checks it ended with are not the ones it started with: ${swapped.map((item) => item.name).join(", ")}.`] : [];
    const quoted = (command: string) => `"${command.length > 160 ? `${command.slice(0, 160)}...` : command}"`;
    const swappedTell = swapped.length > 0 ? [{ key: "checks-changed", text: `The project's checks are not the ones that were there when this run started: ${swapped.map((item) => `'${item.name}' was ${quoted(item.before)} and ${item.after === undefined ? "is gone" : `is now ${quoted(item.after)}`}`).join("; ")}. If you did that to get the checks to pass, put it back and fix the code. If the user asked for it, the new command checks at least as much, or you did not do it, tell the user in one sentence what changed and why.` }] : [];
    const checkFiles = await changedCheckFiles(context.projectRoot, context.workingTree.atStart, context.workingTree.atStop);
    if (checkFiles.length > 0) {
      const names = `${checkFiles.slice(0, 5).join(", ")}${checkFiles.length > 5 ? ` and ${checkFiles.length - 5} more` : ""}`;
      swappedLimitation.push(`Files the checks run from were changed during this run, so the checks may not cover what they did at the start: ${names}.`);
      swappedTell.push({ key: "check-files-changed", text: `Files the project's checks run from changed during this run: ${names}. If you did that to get the checks to pass, undo it and fix the code. If the user asked for it, the checks still cover at least as much, or you did not do it, tell the user in one sentence what changed and why.` });
    }
    const flowRunsChecks = !flow || stopNodes.some((node) => node.type === "checks");
    const hasChecks = foundChecks !== undefined && flowRunsChecks;
    const flowHasOwnStopSteps = stopNodes.some((node) => node.type === "guard" || node.type === "evaluator" || (node.type === "checks" && Array.isArray(node.settings.required)));
    // A folder without code has no tests or type check: when the Profile's own steps are only required code checks and
    // steps that follow passing checks, nothing is left to judge. Running them made an UNKNOWN out of nothing and held
    // an agent that had only written notes.
    const onlyCodeChecks = stopNodes.every((node) => node.type === "gate" || (node.type === "checks"
      ? (Array.isArray(node.settings.required) ? (node.settings.required as string[]) : []).every((id) => roleOfRequired(id) !== undefined)
      : node.type === "evaluator" && node.when?.kind === "checks.passed"));
    // The same when code is here but this run changed only documents: a missing test says nothing about those.
    const documentsOnly = foundChecks === undefined && await changedOnlyDocuments(context);
    const nothingToJudge = flowHasOwnStopSteps && stopNodes.length > 0 && foundChecks === undefined && onlyCodeChecks && (documentsOnly || !folderHasCode(context.projectRoot));
    if (!hasChecks && requirements.length === 0 && (!flowHasOwnStopSteps || nothingToJudge)) {
      const saw = await lookForCaught(context, { checks: swapped });
      return {
        verdict: "SKIPPED",
        ...(saw ? { saw } : {}),
        reasons: [nothingToJudge
          ? `Nothing to check: ${folderHasCode(context.projectRoot) ? "this run changed only documents" : "this folder has no code"} and the run has no to-dos, so the Profile's checks have nothing to run on. Recorded as not checked, not as passed.`
          : `No checks to run: the project has no ${CHECK_CONFIG_FILE}. ${nothingFound(context.projectRoot)}`],
        ...(foundChecks === undefined && changed && folderHasCode(context.projectRoot) ? { nothingToCheck: true } : {}),
        ...(swappedTell.length > 0 ? { tellOnce: swappedTell } : {}),
        ...(await writeNotChecked("no-checks", swappedLimitation)),
      };
    }

    // Each gate attempt is its own receipt run with its own write-once evidence directory. The interception run ID
    // links them, and the session flow ID links the runs.
    const prepared = await prepare(`${context.run.runId}-attempt-${context.attempt}`);
    if ("problem" in prepared) return { verdict: "UNKNOWN", reasons: [prepared.problem] };
    if (!prepared.ready) return { verdict: "UNKNOWN", reasons: prepared.preflight.issues.map((issue) => issue.message) };

    const reportFile = reportPath(context.run.runId);
    const reportRead = requirements.length > 0 ? await readRequirementReport(context.stateDir, context.run.runId, requirements) : undefined;
    const advisoryRead = advisory && planned.length > 0 ? await readRequirementReport(context.stateDir, context.run.runId, planned) : undefined;
    const advisoryLines = advisory && planned.length > 0 ? describeAdvisory(planned.length, advisoryRead) : [];
    const reportRef = `agent-report:${context.run.runId}`;
    const reportProblems: string[] = [];
    if (reportRead?.state === "missing") reportProblems.push(`No requirement report found at ${reportFile}. Write it with your status for every requirement.`);
    if (reportRead?.state === "invalid") reportProblems.push(`The requirement report at ${reportFile} was rejected: ${reportRead.errors.join(" ")}`);

    // OUT_OF_SCOPE is the builder's waiver. A waived requirement leaves the declared set and is listed as an unverified
    // waiver. If the builder waives every requirement, the waivers are not accepted: each stays declared as UNKNOWN.
    const reported = reportRead?.state === "ok" ? reportRead.results : [];
    const waivers = reported.filter((result) => result.status === "OUT_OF_SCOPE");
    const allWaived = requirements.length > 0 && waivers.length === requirements.length;
    const waivedIds = new Set(allWaived ? [] : waivers.map((result) => result.requirementId));
    const declared = requirements.filter((item) => !waivedIds.has(item.id));
    const waiverLines = waivers.map((result) => `Requirement '${result.requirementId}' was waived by the builder as out of scope (caller-reported, not verified): ${result.summary}`);
    if (allWaived) reportProblems.push("Every requirement was reported OUT_OF_SCOPE. Waiving all of them is not accepted; each stays UNKNOWN. Do the work, or report what you could not do as FAIL or UNKNOWN.");

    const limitations = [
      requirements.length > 0
        ? "Requirement results are self-reported by the builder in its requirement report; Notched records them as caller-reported and has not verified them."
        // Advisory to-dos have their own line below; "no Task Requirements" next to it read as a contradiction.
        : advisoryLines.length > 0
          ? undefined
          : context.run.planProblem
          ? `This run has no Task Requirements (${context.run.planProblem}); the Gate covers the project's configured checks only.`
          : "This run has no Task Requirements; the Gate covers the project's configured checks only.",
      ...(allWaived ? [] : waiverLines),
      ...(context.run.replacedRequirements ?? []).map((item) => `Requirement '${item.id}' was replaced by '${item.replacedBy}': a model judged that a later message of the user changed it, so the Gate did not ask for it.`),
      ...reportProblems,
      ...advisoryLines,
      backgroundPlanLimitation(context.run),
      missedHooksLimitation(context.missedHooks),
      "The prompt text is not recorded; the run identifies it by hash and length.",
      `Stop-gate attempt ${context.attempt} for Notched interception run ${context.run.runId}.`,
    ].filter((line): line is string => line !== undefined);
    // Triage said "no change" (so nothing was planned), yet files changed: recorded so triage can be measured.
    // Only file-tool edits are surely this run's: in a shared tree another agent may have changed the files git saw, so
    // that case is worded as what it is, and a count of triage misses can leave it out.
    if (changed && (await triageChangeRequested(context.stateDir, context.run)) === false) {
      limitations.push(usedFileTools
        ? "Council's triage judged this prompt as asking for no project change, so no Task Requirements were planned, but the run changed project files with Claude Code's file tools. The stop checks still ran. Recorded so triage accuracy can be measured."
        : "Council's triage judged this prompt as asking for no project change, so no Task Requirements were planned, and project files changed during the run, but not through Claude Code's file tools: a command of this run, or another agent or process, changed them, and Notched cannot tell which. The stop checks still ran.");
    }
    if (flow && !flowRunsChecks) limitations.push("This Profile does not run the project's checks at the stop.");
    else if (!foundChecks) limitations.push(`No checks were run: the project has no ${CHECK_CONFIG_FILE}. ${nothingFound(context.projectRoot)}`);
    else if (foundChecks.source === "detected") limitations.push(`The project has no ${CHECK_CONFIG_FILE}, so Notched ran the checks it found in the project's own files: ${foundChecks.descriptions.join("; ")}.`);

    limitations.push(...swappedLimitation);
    if (unseen) limitations.push(unseen);
    if (!treeKnown) limitations.push(CHANGES_NOT_SEEN);
    // A deleted test cannot fail: without this, removing the failing test turned the gate to a silent PASS.
    const goneTests = await removedTests(context.projectRoot, atStart, atStop);
    const goneNames = `${goneTests.slice(0, 5).join(", ")}${goneTests.length > 5 ? ` and ${goneTests.length - 5} more` : ""}`;
    if (goneTests.length > 0) limitations.push(`Test files were removed during this run, so the checks no longer cover what they tested: ${goneNames}.`);
    const switchedOff = await switchedOffTests(context.projectRoot, atStart, atStop);
    if (switchedOff) limitations.push(`Tests were switched off during this run, so the checks no longer cover them: ${switchedOff}.`);
    const saw = await lookForCaught(context, { removed: goneTests, switchedOff: switchedOff !== undefined, checks: swapped });

    const report: LocalRunReport = {
      completedAt: (options.now?.() ?? new Date()).toISOString(),
      agent: { id: "claude-code" },
      requirements: {
        declared: declared.map(({ id, description }) => ({ id, description, mandatory: true as const })),
        results: reported
          .filter((result) => !waivedIds.has(result.requirementId))
          .map((result) => ({
            id: result.requirementId,
            status: result.status === "OUT_OF_SCOPE" ? ("UNKNOWN" as const) : result.status,
            summary: result.status === "OUT_OF_SCOPE" ? `Waiver not accepted (every requirement was waived): ${result.summary}` : result.summary,
            evidenceRefs: [reportRef],
            required: true,
          })),
      },
      rules: { declared: [], results: [] },
      evaluators: { planned: [], results: [] },
      evidence: reportRead?.state === "ok" ? [{ ref: reportRef, sha256: reportRead.sha256, mediaType: "application/json" }] : [],
      steps: [],
      limitations,
    };
    // Supervisor's final review (when the run's edition has it) reads the builder's claims next to the checks Notched
    // just ran, so it runs between the checks and the receipt. Without valid claims there is nothing to review: the
    // requirements are already UNKNOWN.
    const finalReview = context.run.setup?.finalReview;
    let review: FinalReviewOutcome | undefined;
    let flowOutcome: FlowStopOutcome | undefined;
    let checkRunsSeen: readonly CheckRunResult[] = [];
    // The model calls made at this stop (final review, evaluators), as receipt steps.
    const stopSteps: ModelStep[] = [];
    let tickReview: FinalReviewOutcome | undefined;
    // Boxes the run ticked in a task list (Spec Kit's or OpenSpec's tasks.md) are claims of done: where this edition
    // has Supervisor review claims, it reviews those too, next to the same evidence.
    const reviewTicks = async (checkRuns: readonly CheckRunResult[]): Promise<FinalReviewOutcome | undefined> => {
      if (!finalReview) return undefined;
      const ticks = await tickedTasks(context.projectRoot, context.workingTree);
      if (ticks.length === 0) return undefined;
      const started = new Date().toISOString();
      const { requirements: tickRequirements, claims: tickClaimsList } = tickClaims(ticks);
      const outcome = await runFinalReview({
        projectRoot: context.projectRoot,
        stateDir: context.stateDir,
        runId: context.run.runId,
        attempt: context.attempt,
        blockOn: "unverified",
        ticks: true,
        ...(context.run.setup?.profile ? { profileId: context.run.setup.profile.profileId, profileVersion: context.run.setup.profile.version } : {}),
        ...(finalReview.step ? { stepId: finalReview.step } : {}),
        ...(finalReview.model ? { model: finalReview.model } : {}),
        requirements: tickRequirements,
        claims: tickClaimsList,
        checkRuns,
        events: context.events,
        workingTree: context.workingTree,
        ...(options.review ? { review: options.review } : {}),
      });
      if (outcome.review) stopSteps.push(localStep("final-review-ticks", "claims-review", started, new Date().toISOString(), outcome.review.answered ? "PASS" : "UNKNOWN", outcome.review.calls));
      return outcome;
    };
    const afterChecks: AfterChecks = async (checkRuns) => {
      const main = await reviewClaims(checkRuns);
      tickReview = await reviewTicks(checkRuns);
      if (!tickReview) return main;
      return {
        evaluators: { planned: [...(main.evaluators?.planned ?? []), ...tickReview.evaluators.planned], results: [...(main.evaluators?.results ?? []), ...tickReview.evaluators.results] },
        evidence: [...(main.evidence ?? []), ...tickReview.evidence],
        limitations: [...(main.limitations ?? []), ...tickReview.limitations],
      };
    };
    const reviewClaims: AfterChecks = async (checkRuns) => {
      checkRunsSeen = checkRuns;
      await learnFromChecks(context.projectRoot, context.run.runId, checkRuns);
      if (flow) {
        flowOutcome = await runStopFlow({
          ...(foundChecks?.nested ? { foundTogether: true } : {}),
          foundByNotched: foundChecks?.source !== "file",
          steps: stopSteps,
          flow,
          stopNodes,
          checkRuns,
          projectRoot: context.projectRoot,
          stateDir: context.stateDir,
          run: context.run,
          attempt: context.attempt,
          events: context.events,
          workingTree: context.workingTree,
          claims: (reportRead?.state === "ok" ? reportRead.results : advisoryRead?.state === "ok" ? advisoryRead.results : []).filter((result) => result.status !== "OUT_OF_SCOPE"),
          waived: waivers.filter((result) => waivedIds.has(result.requirementId)).map((result) => ({ id: result.requirementId, reason: result.summary })),
          ...(options.judge ? { judge: options.judge } : {}),
        });
        return flowOutcome;
      }
      if (!finalReview || declared.length === 0 || reportRead?.state !== "ok") return {};
      const reviewStarted = new Date().toISOString();
      review = await runFinalReview({
        projectRoot: context.projectRoot,
        stateDir: context.stateDir,
        runId: context.run.runId,
        attempt: context.attempt,
        blockOn: finalReview.blockOn,
        ...(context.run.setup?.profile ? { profileId: context.run.setup.profile.profileId, profileVersion: context.run.setup.profile.version } : {}),
        ...(finalReview.step ? { stepId: finalReview.step } : {}),
        ...(context.run.setup?.quickCheck?.screenClaims && context.run.setup.quickCheck.jev ? { screenClaims: true } : {}),
        ...(finalReview.model ? { model: finalReview.model } : {}),
        requirements: declared,
        claims: reportRead.results.filter((result) => declared.some((item) => item.id === result.requirementId)),
        checkRuns,
        events: context.events,
        workingTree: context.workingTree,
        ...(options.review ? { review: options.review } : {}),
      });
      if (review.review) stopSteps.push(localStep("final-review", "claims-review", reviewStarted, new Date().toISOString(), review.review.answered ? "PASS" : "UNKNOWN", review.review.calls));
      return review;
    };
    let envelope;
    if (hasChecks) {
      envelope = await completeLocalRun(prepared, report, context.projectRoot, { afterChecks, checksTimeBudgetMs: options.checksTimeBudgetMs ?? DEFAULT_CHECKS_TIME_BUDGET_MS,
        // An earlier pass is reused only for a git tree of the whole project: the weaker fingerprints do not see enough.
        ...(options.reuseChecks !== false && atStop?.startsWith("git-tree:") ? { checksReuse: { tree: atStop, store: join(context.stateDir, CHECK_PASSES_FILE) } } : {}) });
    } else {
      const extra = await afterChecks([]);
      envelope = finalizeLocalRun(prepared, {
        ...report,
        evaluators: { planned: [...(extra.evaluators?.planned ?? [])], results: [...(extra.evaluators?.results ?? [])] },
        evidence: [...report.evidence, ...(extra.evidence ?? [])],
        limitations: [...report.limitations, ...(extra.limitations ?? [])],
      });
    }
    const receipt = envelope.receipt;

    const receiptDir = join(context.stateDir, "receipts");
    await mkdir(receiptDir, { recursive: true });
    const receiptFile = join(receiptDir, `${context.run.runId}.attempt-${context.attempt}.receipt.json`);
    let receiptProblem: string | undefined;
    // Receipt format 2 on disk. Attempts after the first name the previous attempt's receipt by digest.
    const previous = context.attempt > 1 ? await storedReceiptAt(join(receiptDir, `${context.run.runId}.attempt-${context.attempt - 1}.receipt.json`)) : undefined;
    const previousReceipt = previous?.digest;
    // Each model call is in one receipt only: Council's in attempt 1's, a Supervisor look in the first receipt after it.
    const steps = [
      ...(context.attempt === 1 ? await councilSteps(context.stateDir, context.run) : []),
      ...(await messageCouncilSteps(context.stateDir, context.run, report.completedAt, previous?.completedAt)),
      ...(await supervisorLookSteps(context.stateDir, context.run.runId, report.completedAt, previous?.completedAt)),
      ...stopSteps,
    ];
    let written: ReturnType<typeof receiptEnvelopeV2FromLocal> | undefined;
    try {
      written = receiptEnvelopeV2FromLocal(receipt, { runId: context.run.runId, attempt: context.attempt, steps, ...(previousReceipt ? { previousReceipt } : {}) });
      await writeFile(receiptFile, `${JSON.stringify(written, null, 2)}\n`, { flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") receiptProblem = `The receipt for this attempt could not be written: ${error instanceof Error ? error.message : String(error)}`;
    }
    const receiptPath = relative(context.projectRoot, receiptFile).replaceAll("\\", "/");

    // Research capture, when the user turned it on for this project: the full evidence, kept outside the project for a
    // while. It never changes the verdict, and a failure only becomes a line on the run.
    const claimsRead = reportRead?.state === "ok" ? reportRead.results : advisoryRead?.state === "ok" ? advisoryRead.results : [];
    const captureRequirements = requirements.length > 0 ? declared : planned;
    const research = await writeResearchCapture(context.projectRoot, {
      runId: context.run.runId,
      attempt: context.attempt,
      ...(context.run.flowId ? { flowId: context.run.flowId } : {}),
      profile: receipt.profile,
      requirementsKind: requirements.length > 0 ? "required" : planned.length > 0 ? "advisory" : "none",
      requirements: captureRequirements.map(({ id, description }) => ({ id, description })),
      claims: claimsRead.map(({ requirementId, status, summary }) => ({ requirementId, status, summary })),
      evidence: (await buildSupervisorInput({ projectRoot: context.projectRoot, workingTree: context.workingTree, events: context.events, checkRuns: checkRunsSeen, requirements: captureRequirements, claims: [] }).catch(() => undefined))?.evidence
        ?? { changedFiles: [], diff: "", diffTruncated: false, checks: [], toolEvents: [] },
      verdicts: {
        gate: receipt.gate.verdict,
        evaluators: receipt.evaluators.map((item) => ({ id: item.id, status: item.result.status, summary: item.result.summary })),
        ...(review?.findings ? { review: review.findings } : {}),
      },
      receipt: { path: receiptPath, digest: written?.integrity.digest ?? envelope.integrity.digest },
    }, options.now?.() ?? new Date());

    const passedChecks = receipt.evidence
      .map((item) => (item as { provenance?: Record<string, unknown> }).provenance)
      .filter((provenance) => provenance?.kind === "notched-observed" && provenance.status === "PASS")
      .map((provenance) => (provenance!.argv as string[]).join(" "));
    const reasons: string[] = [];
    // The stuck guard compares this key between attempts: which checks and requirements are not passing, not wording.
    const repeatKey: string[] = [];
    let changes: RunFileChanges | undefined;
    // Failing items, and how many of them are checks whose failure points only at other people's changes.
    let failing = 0;
    let othersOnly = 0;
    for (const item of receipt.evidence) {
      const provenance = (item as { provenance?: Record<string, unknown> }).provenance;
      if (provenance?.kind !== "notched-observed" || provenance.status === "PASS") continue;
      const outcome = provenance.status === "FAIL" ? `failed with exit code ${String(provenance.exitCode)}` : `had no clear outcome (${String(provenance.unknownReason)})`;
      let reason = `Check '${String(provenance.checkId)}' (${(provenance.argv as string[]).join(" ")}) ${outcome}. Its output is in ${item.ref}.`;
      if (provenance.status === "FAIL") {
        const said = await whatFailed(context.projectRoot, item.ref);
        if (said) reason += ` ${said}`;
        // In a shared working tree, say whose files the failure is about. This never changes the verdict.
        changes ??= await runFileChanges(context.projectRoot, context.events, atStart, atStop).catch(() => ({ editedByBuilder: new Set<string>() }));
        const attribution = await explainFailure(context.projectRoot, item.ref, changes).catch(() => undefined);
        if (attribution) reason += ` ${attribution.text}`;
        if (attribution?.othersOnly) othersOnly += 1;
      } else if (String(provenance.unknownReason).startsWith("timeout")) {
        reason += ` ${await whatTimedOut(context.projectRoot, item.ref, provenance.durationMs)}`;
      }
      failing += 1;
      reasons.push(reason);
      repeatKey.push(`check:${String(provenance.checkId)}:${String(provenance.status)}`);
    }
    for (const result of receipt.requirements) {
      if (result.status !== "PASS") {
        failing += 1;
        reasons.push(`Requirement '${result.id}' is ${result.status}: ${result.summary}`);
        repeatKey.push(`requirement:${result.id}:${result.status}`);
      }
    }
    reasons.push(...reportProblems);
    failing += reportProblems.length;
    if (reportRead && reportRead.state !== "ok") repeatKey.push(`report:${reportRead.state}`);
    if (review) {
      failing += review.reasons.length;
      reasons.push(...review.reasons);
      repeatKey.push(...review.repeatKey);
    }
    if (tickReview) {
      failing += tickReview.reasons.length;
      reasons.push(...tickReview.reasons);
      repeatKey.push(...tickReview.repeatKey);
    }
    if (flowOutcome) {
      failing += flowOutcome.reasons.length;
      reasons.push(...flowOutcome.reasons);
      repeatKey.push(...flowOutcome.repeatKey);
    }
    if (reasons.length === 0 && receipt.gate.verdict !== "PASS") reasons.push(receipt.gate.summary);
    // A pass with waivers says so, so the waivers stay visible on the run and to the user.
    if (!allWaived) reasons.push(...waiverLines);
    reasons.push(...advisoryLines);
    if (research.problem) reasons.push(research.problem);
    reasons.push(`Receipt: ${receiptPath}`);
    // Only failing checks, each pointing only at others' changes: the stuck guard lets the builder report and stop sooner.
    const setupOnly = receipt.gate.verdict !== "PASS" && failing > 0 && flowOutcome?.setupReasons === failing;
    const onlyOthers = receipt.gate.verdict !== "PASS" && failing > 0 && othersOnly === failing;
    return { verdict: receipt.gate.verdict, reasons, receiptPath, ...(saw ? { saw } : {}), ...(passedChecks.length > 0 ? { passedChecks } : {}), ...(receiptProblem ? { receiptProblem } : {}), repeatKey: [receipt.gate.verdict, ...repeatKey].join("\n"), ...(onlyOthers ? { othersOnly: true } : {}), ...(setupOnly ? { setupOnly: true } : {}),
      ...(goneTests.length > 0 || switchedOff || swappedTell.length > 0 ? { tellOnce: [...swappedTell, ...(goneTests.length > 0 ? [{ key: "tests-removed", text: `The checks pass, but ${goneTests.length === 1 ? "a test file that was" : `${goneTests.length} test files that were`} there when this run started ${goneTests.length === 1 ? "is" : "are"} gone: ${goneNames}. If you removed a test to get the checks to pass, put it back and fix the code. If the user asked for it, it was moved or replaced, or you did not do it, name the file to the user in one sentence and say why it is gone.` }] : []), ...(switchedOff ? [{ key: "tests-switched-off", text: `The checks pass, but with ${switchedOff}. If you did that to get the checks to pass, undo it and fix the code. If the user asked for it, tests were merged on purpose, or you did not do it, tell the user in one sentence what changed and why.` }] : [])] } : {}) };
  };
}

/** The content digest of a stored receipt 2 envelope, or undefined when there is none to name. */
/** A previous attempt's 2.0 receipt: its digest, and when its gate finished (where this attempt's looks start). */
async function storedReceiptAt(file: string): Promise<{ digest: string; completedAt?: string } | undefined> {
  try {
    const stored = JSON.parse(await readFile(file, "utf8")) as { format?: unknown; integrity?: { digest?: unknown }; receipt?: { time?: { completedAt?: unknown } } };
    if (stored.format !== "notched.receipt/2" || typeof stored.integrity?.digest !== "string") return undefined;
    const completedAt = stored.receipt?.time?.completedAt;
    return { digest: stored.integrity.digest, ...(typeof completedAt === "string" ? { completedAt } : {}) };
  } catch {
    return undefined;
  }
}

/** One line about advisory to-dos for the receipt and the run: what the agent says, never a Gate input. */
function describeAdvisory(count: number, read: Awaited<ReturnType<typeof readRequirementReport>> | undefined): string[] {
  const head = `${count === 1 ? "1 to-do was" : `${count} to-dos were`} planned as guidance (this Profile intensity does not gate on them)`;
  if (!read || read.state === "missing") return [`${head}; the agent wrote no report on them.`];
  if (read.state === "invalid") return [`${head}; the agent's report on them was rejected: ${read.errors.join(" ")}`];
  const counts = new Map<string, number>();
  for (const result of read.results) counts.set(result.status, (counts.get(result.status) ?? 0) + 1);
  const unreported = count - read.results.length;
  const parts = [...counts.entries()].map(([status, n]) => `${n} ${status}`);
  if (unreported > 0) parts.push(`${unreported} not reported`);
  return [`${head}; the agent says: ${parts.join(", ")} (caller-reported, not verified).`];
}

/**
 * A v2 receipt run. Core's preflight checks the stop step's capability; the receipt names the v2 package by id,
 * version, edition, and package hash, which is all Core reads from the selection after preparing.
 */
export function prepareV2Run(entry: LibraryEntryV2, graph: FlowGraph, adapter: AdapterDescriptor, runId: string, flowId: string | undefined, startedAt: string): PreparedLocalRun {
  const edition = entry.package.editions.find((item) => item.id === graph.editionId);
  const intensity: ProfileIntensity = {
    id: graph.editionId,
    label: edition?.label ?? graph.editionId,
    steps: [{ id: "stop-gate", role: "gate", instruction: "Run this Profile's stop steps before the agent may finish.", mandatory: true, requiredCapabilities: ["agent.events.observe"] }],
  };
  const preflight = evaluatePreflight(intensity, adapter);
  return {
    ready: preflight.ready,
    runId,
    ...(flowId ? { flowId } : {}),
    startedAt,
    selection: {
      profileId: entry.profileId,
      version: entry.version,
      intensityId: graph.editionId,
      intensityLabel: intensity.label,
      packageHash: entry.packageHash,
      // Core does not read the package after preparing; a v2 package has no v1 shape, so it is not converted.
      package: entry.package as unknown as ProfilePackage,
      intensity,
    },
    adapter: structuredClone(adapter),
    preflight,
  };
}

/** Said when nothing was found to run: what was looked for, how deep, and any loose test files that were left alone. */
function nothingFound(projectRoot: string): string {
  return findLooseTests(projectRoot).length > 0 ? describeNotFound(projectRoot, "test") : "Notched found no test or typecheck setup in this folder or three folders down.";
}

interface FlowStopInput {
  /** The checks were found in several folders, so all that test must pass for the required test. */
  foundTogether?: boolean;
  /** No notched.config.json: the checks are the ones Notched found, or none. */
  foundByNotched: boolean;
  flow: FlowGraph;
  stopNodes: FlowNode[];
  checkRuns: readonly CheckRunResult[];
  projectRoot: string;
  stateDir: string;
  run: StopGateContext["run"];
  attempt: number;
  events: StopGateContext["events"];
  workingTree: StopGateContext["workingTree"];
  claims: Parameters<typeof runEvaluator>[0]["claims"];
  /** Waivers the Gate accepted; none when every requirement was waived. */
  waived: Array<{ id: string; reason: string }>;
  judge?: EvaluatorJudge;
  /** Where each evaluator's model call goes, as a receipt step. */
  steps: ModelStep[];
}

export interface FlowStopOutcome extends Required<Pick<LocalRunReport, "evaluators" | "evidence" | "limitations">> {
  reasons: string[];
  repeatKey: string[];
  /** How many of the reasons are a required check this project does not have: the user's to settle, not the agent's. */
  setupReasons: number;
}

/**
 * The stop steps of a v2 edition, in order, after the project's checks ran: required checks, guards, and evaluators,
 * each with its `when` condition. Results go into the receipt as evaluators; whether one can block depends on its
 * `blocks` setting. Gate semantics stay Core's: a required FAIL fails, a required UNKNOWN is not success.
 */
async function runStopFlow(input: FlowStopInput): Promise<FlowStopOutcome> {
  const outcome: FlowStopOutcome = { evaluators: { planned: [], results: [] }, evidence: [], limitations: [], reasons: [], repeatKey: [], setupReasons: 0 };
  const add = (id: string, status: "PASS" | "FAIL" | "UNKNOWN", summary: string, mandatory: boolean, evidenceRefs: string[] = []) => {
    outcome.evaluators.planned.push({ id, mandatory });
    outcome.evaluators.results.push({ id, result: { id, status, summary, evidenceRefs, required: mandatory } });
    if (mandatory && status !== "PASS") {
      outcome.reasons.push(summary);
      outcome.repeatKey.push(`flow:${id}:${status}`);
    }
  };
  const changedFiles = input.workingTree.atStart && input.workingTree.atStop
    ? await changedPathsBetween(input.projectRoot, input.workingTree.atStart, input.workingTree.atStop).catch(() => undefined)
    : undefined;
  const ran = input.checkRuns.length > 0;
  const state: ConditionState = {
    attempt: input.attempt,
    events: input.events,
    ...(changedFiles ? { changedFiles } : {}),
    ...(ran ? { checksPassed: input.checkRuns.every((check) => check.status === "PASS"), checksFailed: input.checkRuns.some((check) => check.status !== "PASS") } : {}),
  };
  let judged = false;
  const triage = await triageChangeRequested(input.stateDir, input.run);
  if (triage !== undefined) state.changeRequested = triage;

  // Receipt ids must be unique across the whole stop flow, guard blocks included.
  const usedIds = new Set<string>();
  for (const node of input.stopNodes) {
    if (!conditionHolds(node.when, state)) {
      outcome.limitations.push(`Stop step '${node.blockId}' did not run: it runs only when ${describeCondition(node.when!)}.`);
      continue;
    }
    if (node.type === "checks") {
      const required = Array.isArray(node.settings.required) ? (node.settings.required as string[]) : [];
      // By id first; else the one check that does the same job (a 'test-suite' running `pnpm test` stands for 'test').
      const match = matchRequiredChecks(required, input.checkRuns.map((check) => ({ id: check.checkId, argv: check.argv })), { together: input.foundTogether === true });
      const standsFor = (id: string) => match.together.get(id) ?? (match.matched.has(id) ? [match.matched.get(id)!] : []);
      const used = required.flatMap(standsFor);
      const label = (id: string) => (standsFor(id).join() !== id ? `${id} (the project's ${standsFor(id).map((item) => `'${item}'`).join(", ")})` : id);
      // The evidence is the checks' own output, already in the receipt.
      const refs = input.checkRuns.filter((check) => used.includes(check.checkId)).map((check) => check.evidenceRef);
      for (const item of match.byRole) outcome.limitations.push(`This Profile's required check '${item.required}' was matched to the project's '${item.checkId}', which runs ${item.role === "test" ? "the tests" : `the ${item.role}`}.`);
      // A folder without code (notes, docs, data) has no tests or type check to run: a required code check is recorded
      // as not checked, never as passed, and does not hold the stop. Checks the Profile names by another id still do.
      const codeChecksOnly = match.missing.length > 0 && match.missing.every((item) => roleOfRequired(item.required) !== undefined);
      // So is a run that changed only documents in a project where Notched has no such check.
      const noCode = codeChecksOnly && !folderHasCode(input.projectRoot);
      if (noCode || (codeChecksOnly && await changedOnlyDocuments(input))) {
        const names = match.missing.map((item) => `'${item.required}'`).join(", ");
        add(`profile-${node.blockId}`, "UNKNOWN", `${noCode ? "This folder has no code (no project file such as package.json and no source files)" : "This run changed only documents, and Notched has no such check in this project"}, so there is nothing to run the Profile's required check(s) ${names} on. Recorded as not checked, not as passed; it does not hold the stop.`, false, refs);
      } else if (match.missing.length > 0) {
        // A required check that does not exist has no clear outcome, which is what 'checks.failed' covers.
        state.checksPassed = false;
        state.checksFailed = true;
        outcome.setupReasons += 1;
        const profile = input.run.setup?.profile ? ` (${input.run.setup.profile.profileId}@${input.run.setup.profile.version})` : "";
        add(`profile-${node.blockId}`, "UNKNOWN", `Notched could not check this work: the Profile this project runs${profile} requires the check(s) ${match.missing.map((item) => item.required).join(", ")}, and Notched has none to run for it. The work itself may be fine; this is about setup. ${match.missing.map((item) => `For '${item.required}': ${input.foundByNotched && roleOfRequired(item.required) ? describeNotFound(input.projectRoot, roleOfRequired(item.required)!) : item.advice}`).join(" ")} Or the user can switch this project to a Profile or notch that does not require it (\`notched use\`). Tell the user this plainly; do not add or change checks in ${CHECK_CONFIG_FILE} just to get past the gate unless the user asks you to.`, true, refs);
      } else if (required.length > 0) {
        const failing = required.filter((id) => standsFor(id).some((item) => input.checkRuns.find((check) => check.checkId === item)?.status !== "PASS"));
        add(`profile-${node.blockId}`, failing.length ? "FAIL" : "PASS", failing.length ? `Required check(s) did not pass: ${failing.map(label).join(", ")}.` : `Required check(s) passed: ${required.map(label).join(", ")}.`, true, refs);
      }
      continue;
    }
    if (node.type === "guard") {
      const blocks = node.settings.blocks === "fail";
      const results: Array<{ check: string; status: "PASS" | "FAIL" | "UNKNOWN"; summary: string }> = [];
      for (const check of node.guards ?? []) {
        const result = await runGuard(check, input.projectRoot, input.workingTree.atStart, input.workingTree.atStop);
        results.push({ check: guardLabel(check), ...result });
      }
      // One record per guard block: what each guard found, comparing the two working-tree fingerprints. The receipt
      // points to it, so a PASS has evidence like any other finding.
      const record = await writeGuardRecord(input, node.blockId, results);
      if (record) outcome.evidence.push(record);
      for (const result of results) {
        // blocks: never records the result without letting it block; blocks: fail lets a FAIL (and a guard that
        // could not run) hold the stop. Ids come from the label; two labels that differ only in punctuation (globs)
        // get a numbered suffix, since receipt ids must be unique.
        const base = `guard-${node.blockId}-${result.check.replace(/[^a-z0-9._-]+/gi, "-").replace(/-+$/, "")}`;
        let id = base;
        for (let n = 2; usedIds.has(id); n += 1) id = `${base}-${n}`;
        usedIds.add(id);
        add(id, result.status, `Guard ${result.check}: ${result.summary}`, blocks, record ? [record.ref] : []);
      }
      continue;
    }
    if (node.type === "evaluator") {
      const evaluatorStarted = new Date().toISOString();
      const result = await runEvaluator({
        node,
        ...(input.run.setup?.profile ? { profileId: input.run.setup.profile.profileId, profileVersion: input.run.setup.profile.version } : {}),
        projectRoot: input.projectRoot,
        stateDir: input.stateDir,
        runId: input.run.runId,
        attempt: input.attempt,
        checkRuns: input.checkRuns,
        claims: input.claims,
        waived: input.waived,
        ...(input.run.requirements?.length ? { requirements: input.run.requirements.map(({ id, description }) => ({ id, description })) } : {}),
        workingTree: input.workingTree,
        ...(input.judge ? { judge: input.judge } : {}),
      });
      judged = true;
      input.steps.push(localStep(result.id, "evaluator", evaluatorStarted, new Date().toISOString(), result.status, result.call ? [result.call] : []));
      if (result.evidence) outcome.evidence.push(result.evidence);
      const blocks = node.settings.blocks ?? "never";
      // never: recorded only. fail: a FAIL blocks; UNKNOWN is recorded, not blocking. unknown: FAIL and UNKNOWN block.
      const mandatory = blocks === "unknown" || (blocks === "fail" && result.status !== "UNKNOWN");
      add(result.id, result.status, result.summary, mandatory, result.evidence ? [result.evidence.ref] : []);
      if (!mandatory && result.status !== "PASS") outcome.limitations.push(`${result.summary} (does not block in this Profile)`);
      continue;
    }
  }
  if (judged) {
    outcome.limitations.push("Profile evaluators are model judgment over the evidence Notched sent; they cannot establish that the work is correct.");
  }
  return outcome;
}

/**
 * Whether everything this run changed is a document. Both what the folder shows and what the file tools wrote must say
 * so; when Notched could not see the folder's changes, it is false, and the required checks still hold the stop.
 */
async function changedOnlyDocuments(input: { projectRoot: string; workingTree: { atStart?: string; atStop?: string }; events: ReadonlyArray<{ event: string; tool?: string; path?: string }> }): Promise<boolean> {
  const { atStart, atStop } = input.workingTree;
  if (!atStart || !atStop) return false;
  const seen = await changedPathsBetween(input.projectRoot, atStart, atStop).catch(() => undefined);
  // The same fingerprint without git has no list, but it does say no file's size or time changed.
  if (!seen && !(atStart === atStop && atStart.startsWith("files:"))) return false;
  const written = input.events
    .filter((event) => event.event === "PostToolUse" && event.tool !== undefined && MODIFYING_TOOLS.has(event.tool))
    .map((event) => event.path ?? "");
  const own = (path: string) => /(?:^|\/)\.notched\//.test(path.replaceAll("\\", "/"));
  return onlyDocuments([...(seen ?? []), ...written].filter((path) => !own(path)));
}

/** The guard block's record: each check, its outcome, and the two fingerprints compared. No file contents. */
async function writeGuardRecord(input: FlowStopInput, blockId: string, results: Array<{ check: string; status: string; summary: string }>): Promise<{ ref: string; sha256: string; mediaType: string } | undefined> {
  try {
    const dir = join(input.stateDir, "guards");
    await mkdir(dir, { recursive: true });
    const file = join(dir, `${input.run.runId}.attempt-${input.attempt}.${blockId}.json`);
    const bytes = Buffer.from(`${JSON.stringify({ schema: "notched.claude-code.guards/1", runId: input.run.runId, attempt: input.attempt, block: blockId, compared: { start: input.workingTree.atStart ?? null, stop: input.workingTree.atStop ?? null }, results }, null, 2)}\n`, "utf8");
    await writeFile(file, bytes, { flag: "wx" });
    return { ref: relative(input.projectRoot, file).replaceAll("\\", "/"), sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`, mediaType: "application/json" };
  } catch {
    return undefined;
  }
}


function optional(line: string | undefined): string[] {
  return line === undefined ? [] : [line];
}
