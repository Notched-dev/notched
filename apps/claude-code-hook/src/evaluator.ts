import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { reviewDiff, safeFileName, type ReportedResult } from "@notched/adapter-claude-code";
import type { CheckRunResult } from "@notched/checks";
import { createProvider, loadProviderEnvironment, providerReady, type ModelProvider, type ProviderEnvironment, type ProviderId } from "@notched/models";
import type { FlowNode } from "@notched/profiles";
import { loadSupervisorConfig, supervisorModelFor, type SupervisorConfig } from "@notched/supervisor";
import type { ModelCallUsage } from "./modelSteps.js";
import { observedFacts } from "./observed.js";

/**
 * A Profile's evaluator: one model judges the run against the Profile's prompt, with the evidence Notched has (the
 * diff, the checks Notched ran, the agent's own claims). Its verdict is model judgment, never proof: it is labelled
 * so in the receipt, and its record keeps the verdict, reason, model, and usage, never the prompt, diff, or claims.
 *
 * Models: the Profile asks for a kind (fast, balanced, strong). The Supervisor's settings map each kind to a model on
 * its provider (`kinds`); a kind not set there uses the Supervisor's own model, and a block's `prefer` model wins. The
 * model used is recorded.
 */
export const EVALUATOR_RECORD_SCHEMA = "notched.claude-code.evaluator/1";
const MAX_DIFF_CHARS = 60_000;
/** What the model reads when git saw no change in the run. */
export const EMPTY_DIFF = "(none: git saw no change to the project's files in this run. That is not a failure by itself: some work asks for no change to files, such as running, testing or inspecting something. Judge whether the requirements needed a change.)";
/** Says what the facts are for: without them a model failed a run for work an earlier commit held, and for not acting on "if it is 18:00" at 15:21. */
export const OBSERVED_HEADING = "LOOKED UP BY NOTCHED (not the agent's word). The diff shows only this run: a requirement can also be met by work that was in the project before it, when these facts show that work. A requirement with a condition (\"if it is after 18:00\") asks for nothing while the condition is false.";
export const SET_ASIDE_HEADING = "PLANNED, BUT SET ASIDE BY THE AGENT as not asked for or not possible (its own reason, not verified; the user is shown each one). Do not fail the run only because these were not done. Judge the requirements above.";
const OUTPUT_TAIL_CHARS = 3_000;

export interface EvaluatorJudgment {
  verdict: "PASS" | "FAIL" | "UNKNOWN";
  reason: string;
  model?: string;
  /** Own key: tokens and maybe cost. Notched Hosted: `allowanceShare` only. */
  usage?: { inputTokens?: number; outputTokens?: number; costUsd?: number; allowanceShare?: number };
}

/** The model call, replaceable in tests. Receives the Profile's prompt and the evidence as plain text. */
export type EvaluatorJudge = (input: { prompt: string; evidence: string; model: string; provider: ProviderId; config: SupervisorConfig; profileStep?: { profileId: string; version: string; step: string } }) => Promise<EvaluatorJudgment>;

export interface EvaluatorRunInput {
  node: FlowNode;
  /** The running Profile, whose own model settings (if any) go over the machine's. */
  profileId?: string;
  /** The running Profile's exact MAJOR.MINOR version; with `profileId` and the block's id it tells Notched Hosted which Profile step this call serves. */
  profileVersion?: string;
  projectRoot: string;
  stateDir: string;
  runId: string;
  attempt: number;
  checkRuns: readonly CheckRunResult[];
  claims: readonly ReportedResult[];
  /** The run's planned Task Requirements: what the work was to achieve, which the model judges the evidence against. */
  requirements?: ReadonlyArray<{ id: string; description: string }>;
  /** Requirements the Gate accepted as waived: shown to the model as set aside, not as work to judge. */
  waived?: ReadonlyArray<{ id: string; reason: string }>;
  workingTree: { atStart?: string; atStop?: string };
  judge?: EvaluatorJudge;
  getEnvironment?: () => Promise<ProviderEnvironment>;
}

/** The evidence a review model reads, as text. Shared with the judge bench, so both send the same thing. */
export interface EvidenceParts {
  requirements?: ReadonlyArray<{ id: string; description: string }>;
  /** Undefined when git could not compare; "" when it saw no change. */
  diff?: { text: string; truncated: boolean };
  checks: ReadonlyArray<{ checkId: string; status: string; exitCode?: number; outputTail: string }>;
  claims: ReadonlyArray<{ requirementId: string; status: string; summary: string }>;
  /** To-dos the agent set aside and the Gate accepted as waived, with its reasons. Not to be listed under `requirements`. */
  setAside?: ReadonlyArray<{ id: string; description: string; reason: string }>;
  /** Facts Notched looked up itself (`observedFacts`). */
  observed?: readonly string[];
}

export function formatEvidence(parts: EvidenceParts): string {
  const out: string[] = [];
  // Before 2026-12-02 the planned requirements were not sent, though Profile prompts speak of "the acceptance
  // statements": the model judged the agent's claims without knowing what was asked of it.
  if (parts.requirements?.length) out.push(`WHAT THIS RUN WAS TO ACHIEVE (the planned requirements):\n${parts.requirements.map((item) => `- ${item.id}: ${item.description}`).join("\n")}`);
  // A waived to-do used to stay in the list above with its reason left out, so the model failed the run for not doing it
  // while the Gate accepted the waiver.
  if (parts.setAside?.length) out.push(`${SET_ASIDE_HEADING}\n${parts.setAside.map((item) => `- ${item.id}: ${item.description} The agent's reason: ${item.reason}`).join("\n")}`);
  // An empty diff is not failure by itself: on a browser-automation project a model failed a run that only had to run the app on a website
  // ("The diff is empty, meaning the code does not contain any changes"). Say what it means and leave the call to it.
  out.push(parts.diff ? `DIFF OF THIS RUN${parts.diff.truncated ? " (shortened)" : ""}:\n${parts.diff.text || EMPTY_DIFF}` : "DIFF OF THIS RUN: not available (git could not compare).");
  for (const check of parts.checks) out.push(`CHECK ${check.checkId}: ${check.status}${check.exitCode !== undefined ? ` (exit ${check.exitCode})` : ""}\n${check.outputTail}`);
  if (parts.observed?.length) out.push(`${OBSERVED_HEADING}\n${parts.observed.map((fact) => `- ${fact}`).join("\n")}`);
  if (parts.claims.length) out.push(`THE AGENT SAYS (its own report, not verified):\n${parts.claims.map((claim) => `- ${claim.requirementId}: ${claim.status}. ${claim.summary}`).join("\n")}`);
  return out.join("\n\n");
}

export interface EvaluatorRunResult {
  id: string;
  status: "PASS" | "FAIL" | "UNKNOWN";
  summary: string;
  evidence?: { ref: string; sha256: string; mediaType: string };
  /** The model call, when one was made: for the receipt's steps. */
  call?: ModelCallUsage;
}

export async function runEvaluator(input: EvaluatorRunInput): Promise<EvaluatorRunResult> {
  const id = `profile-${input.node.blockId}`;
  const prompt = input.node.prompt && "text" in input.node.prompt ? input.node.prompt.text : undefined;
  if (!prompt) return { id, status: "UNKNOWN", summary: `Evaluator '${input.node.blockId}' has no readable prompt (sealed prompts need Notched's Official path).` };
  let config: SupervisorConfig;
  try {
    config = await loadSupervisorConfig(input.projectRoot, { ...(input.profileId ? { profileId: input.profileId } : {}) });
  } catch (error) {
    return { id, status: "UNKNOWN", summary: `Evaluator '${input.node.blockId}' could not run: ${error instanceof Error ? error.message : String(error)}` };
  }
  // The block's model kind maps to the Supervisor's settings (kinds), else its main model.
  const chosen = supervisorModelFor(config, input.node.model, await (input.getEnvironment ?? (() => loadProviderEnvironment(input.projectRoot)))());
  const model = chosen.model;
  const evidence = await buildEvidence(input);
  let judgment: EvaluatorJudgment;
  try {
    judgment = await (input.judge ?? defaultJudge(input.projectRoot, input.getEnvironment))({ prompt, evidence, model, provider: chosen.provider, config, ...(input.profileId && input.profileVersion ? { profileStep: { profileId: input.profileId, version: input.profileVersion, step: input.node.blockId } } : {}) });
  } catch (error) {
    judgment = { verdict: "UNKNOWN", reason: `The model call failed: ${error instanceof Error ? error.message : String(error)}` };
  }

  // The record keeps the outcome and usage only.
  const dir = join(input.stateDir, "evaluators");
  await mkdir(dir, { recursive: true });
  const file = join(dir, `${safeFileName(input.runId)}.attempt-${input.attempt}.${safeFileName(input.node.blockId)}.json`);
  const bytes = Buffer.from(`${JSON.stringify({ schema: EVALUATOR_RECORD_SCHEMA, runId: input.runId, attempt: input.attempt, block: input.node.blockId, verdict: judgment.verdict, reason: judgment.reason, model: judgment.model ?? model, provider: config.provider, ...(judgment.usage ? { usage: judgment.usage } : {}) }, null, 2)}\n`, "utf8");
  let ref: string | undefined;
  try {
    await writeFile(file, bytes, { flag: "wx" });
    ref = relative(input.projectRoot, file).replaceAll("\\", "/");
  } catch {
    ref = undefined;
  }
  const call: ModelCallUsage | undefined = judgment.usage
    ? {
      provider: config.provider,
      model: judgment.model ?? model,
      ...(judgment.usage.inputTokens !== undefined ? { inputTokens: judgment.usage.inputTokens } : {}),
      ...(judgment.usage.outputTokens !== undefined ? { outputTokens: judgment.usage.outputTokens } : {}),
      ...(judgment.usage.costUsd !== undefined ? { costUsd: judgment.usage.costUsd } : {}),
      ...(judgment.usage.allowanceShare !== undefined ? { allowanceShare: judgment.usage.allowanceShare } : {}),
    }
    : undefined;
  const summary = `Model judgment (${judgment.model ?? model}) for '${input.node.blockId}': ${judgment.verdict === "PASS" ? "passed" : judgment.verdict === "FAIL" ? "failed" : "not sure"}. ${judgment.reason}`.trim();
  return {
    id,
    status: judgment.verdict,
    summary,
    ...(call ? { call } : {}),
    ...(ref ? { evidence: { ref, sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`, mediaType: "application/json" } } : {}),
  };
}

async function buildEvidence(input: EvaluatorRunInput): Promise<string> {
  const { atStart, atStop } = input.workingTree;
  const diff = atStart && atStop ? await reviewDiff(input.projectRoot, atStart, atStop, MAX_DIFF_CHARS) : undefined;
  const checks: EvidenceParts["checks"][number][] = [];
  for (const run of input.checkRuns) {
    let tail = "";
    try {
      const text = await readFile(resolve(input.projectRoot, run.evidenceRef), "utf8");
      tail = text.length > OUTPUT_TAIL_CHARS ? text.slice(-OUTPUT_TAIL_CHARS) : text;
    } catch {
      tail = "(output not readable)";
    }
    checks.push({ checkId: run.checkId, status: run.status, ...(run.exitCode !== undefined ? { exitCode: run.exitCode } : {}), outputTail: tail });
  }
  const waived = new Map((input.waived ?? []).map((item) => [item.id, item.reason]));
  return formatEvidence({
    ...(input.requirements ? { requirements: input.requirements.filter((item) => !waived.has(item.id)), setAside: input.requirements.filter((item) => waived.has(item.id)).map((item) => ({ ...item, reason: waived.get(item.id)! })) } : {}),
    ...(diff ? { diff: { text: diff.diff, truncated: diff.truncated } } : {}),
    checks,
    claims: input.claims,
    observed: await observedFacts({
      projectRoot: input.projectRoot,
      texts: [...(input.requirements ?? []).map((item) => item.description), ...input.claims.map((claim) => claim.summary)],
      ...(atStart ? { atStart } : {}),
    }),
  });
}

/**
 * What every review model is told after the Profile's own prompt. Without the second part a reviewer failed a to-do
 * about another repository because this project's diff held no deletions; it cannot see there, which is not a failure.
 */
export function reviewSystemPrompt(prompt: string): string {
  return `${prompt}\n\nJudge only from the evidence below. Answer "unknown" when the evidence does not settle it. The evidence covers only this project folder: it cannot show work done in another repository or folder, on a website, in an installed program or in an outside service, so for such work a missing change here is not a failure: answer "unknown", not "fail". Give one short reason.`;
}

/** The real model call a review makes; the judge bench uses it as is. */
export function modelJudge(projectRoot: string, getEnvironment?: () => Promise<ProviderEnvironment>): EvaluatorJudge {
  return defaultJudge(projectRoot, getEnvironment);
}

function defaultJudge(projectRoot: string, getEnvironment?: () => Promise<ProviderEnvironment>): EvaluatorJudge {
  return async ({ prompt, evidence, model, provider: providerId, config, profileStep }) => {
    const env = await (getEnvironment ?? (() => loadProviderEnvironment(projectRoot)))();
    if (!providerReady(providerId, env)) return { verdict: "UNKNOWN", reason: `No key for ${providerId}, so the evaluator could not run.` };
    const provider: ModelProvider = createProvider(providerId, { projectRoot, getEnvironment: async () => env });
    const result = await provider.complete({
      model,
      maxOutputTokens: Math.min(config.budgets.maxOutputTokens, 800),
      timeoutMs: config.budgets.maxTimeMs,
      purpose: "evaluator",
      ...(profileStep ? { profileStep } : {}),
      jsonSchema: {
        name: "evaluator_verdict",
        strict: true,
        schema: { type: "object", additionalProperties: false, required: ["verdict", "reason"], properties: { verdict: { type: "string", enum: ["pass", "fail", "unknown"] }, reason: { type: "string" } } },
      },
      messages: [
        { role: "system", content: reviewSystemPrompt(prompt) },
        { role: "user", content: evidence },
      ],
    });
    let parsed: { verdict?: string; reason?: string } = {};
    try {
      parsed = JSON.parse(result.answer.replace(/^```(?:json)?|```$/g, "").trim());
    } catch {
      return { verdict: "UNKNOWN", reason: "The model's answer was not valid JSON.", model: result.modelId, usage: result.usage };
    }
    const verdict = parsed.verdict === "pass" ? "PASS" : parsed.verdict === "fail" ? "FAIL" : "UNKNOWN";
    return { verdict, reason: typeof parsed.reason === "string" ? parsed.reason.slice(0, 500) : "", model: result.modelId, usage: result.usage };
  };
}
