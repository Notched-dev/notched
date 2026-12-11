// A Profile's supervisor-model block: when a live rule flags something, a model looks once and its short advice is
// added to what Claude is told. Escalation only: it never runs on an ordinary tool call, never turns a nudge into a
// block, and when it fails the rule's own message still goes through, with the reason. A `when` on the block
// (files.changed, supervisor.flagged) narrows it further: no model call on a flagged call where it does not hold.
import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { safeFileName, type HookEventRecord, type SuperviseContext, type SuperviseDecision } from "@notched/adapter-claude-code";
import { createProvider, loadProviderEnvironment, providerReady, type ProviderEnvironment, type ProviderId } from "@notched/models";
import type { LibraryOptions } from "@notched/profiles";
import { loadSupervisorConfig, supervisorModelFor, type SupervisorConfig } from "@notched/supervisor";
import { conditionHolds, loadRunFlow, toolCallConditionState } from "./flowRun.js";

export const SUPERVISOR_MODEL_RECORD_SCHEMA = "notched.claude-code.supervisor-model/1";
/** The model sees this many of the run's latest tool calls. */
const RECENT_CALLS = 12;
/**
 * A flagged tool call waits for the model at most this long, all of it (loading, the call, reading the answer).
 * Claude Code lets a tool call through when a hook outlasts its time limit (10 s for project hooks, 15 s for the
 * machine install), so a block must never wait on the model past it.
 */
export const MAX_WAIT_MS = 6_000;
const MAX_ANSWER_CHARS = 600;

export interface SupervisorLookResult {
  answer: string;
  model?: string;
  /** Own key: tokens and maybe cost. Notched Hosted: `allowanceShare` only. */
  usage?: { inputTokens?: number; outputTokens?: number; costUsd?: number; allowanceShare?: number };
}

/** The model call, replaceable in tests. */
export type SupervisorLook = (input: { prompt: string; evidence: string; model: string; provider: ProviderId; config: SupervisorConfig; timeoutMs: number; signal?: AbortSignal }) => Promise<SupervisorLookResult>;

export interface SupervisorModelOptions {
  look?: SupervisorLook;
  /** The longest a flagged tool call waits, for tests. Default MAX_WAIT_MS. */
  maxWaitMs?: number;
  library?: LibraryOptions;
  getEnvironment?: () => Promise<ProviderEnvironment>;
}

/**
 * Wraps a rule's decision: when the run's edition has a supervisor-model block that escalates on this rule, the model
 * looks at the rule's finding and the run's recent tool calls (tool, file, shortened command; never file contents,
 * the conversation, or the diff) and its answer is added to the message, labelled as model judgment.
 */
export function createSupervisorModel(options: SupervisorModelOptions = {}): (context: SuperviseContext, decision: SuperviseDecision) => Promise<SuperviseDecision> {
  return async (context, decision) => {
    if (decision.action === "allow") return decision;
    const settings = context.run.setup?.supervisorModel;
    if (!settings || (settings.escalateOn.length > 0 && !settings.escalateOn.includes(decision.rule))) return decision;
    // The block's `when` (setup admits only conditions a tool call can check): no model call when it does not hold.
    if (settings.when && !conditionHolds(settings.when, toolCallConditionState(context, decision.rule))) return decision;
    const started = Date.now();
    let outcome: { ok: true; result: SupervisorLookResult; model: string; provider: ProviderId } | { ok: false; reason: string };
    try {
      const loaded = await loadRunFlow(context.run.setup, options.library);
      if (!loaded || "problem" in loaded) throw new Error(loaded && "problem" in loaded ? loaded.problem : "the run's Profile could not be loaded");
      const node = loaded.graph.nodes.find((item) => item.moment === "tool" && item.type === "supervisor-model" && item.blockId === settings.block);
      if (!node?.prompt || !("text" in node.prompt)) throw new Error(`block '${settings.block}' has no readable prompt`);
      const config = await loadSupervisorConfig(context.projectRoot, { ...(context.run.setup?.profile ? { profileId: context.run.setup.profile.profileId } : {}) });
      const chosen = supervisorModelFor(config, node.model, await (options.getEnvironment ?? (() => loadProviderEnvironment(context.projectRoot)))());
      const model = chosen.model;
      const timeoutMs = Math.max(1_000, Math.min(config.budgets.maxTimeMs, (options.maxWaitMs ?? MAX_WAIT_MS) - (Date.now() - started)));
      const abort = new AbortController();
      const look = (options.look ?? defaultLook(context.projectRoot, options.getEnvironment))({ prompt: node.prompt.text, evidence: evidence(context, decision), model, provider: chosen.provider, config, timeoutMs, signal: abort.signal });
      const result = await withDeadline(look, timeoutMs, abort);
      outcome = { ok: true, result, model: result.model ?? model, provider: chosen.provider };
    } catch (error) {
      outcome = { ok: false, reason: error instanceof Error ? error.message : String(error) };
    }
    await record(context, decision.rule, settings.block, outcome, Date.now() - started).catch(() => undefined);
    if (!outcome.ok) return { ...decision, message: `${decision.message} (Supervisor's model could not look: ${outcome.reason.replace(/[.\s]+$/, "")}.)` };
    const answer = outcome.result.answer.trim().slice(0, MAX_ANSWER_CHARS);
    if (!answer) return decision;
    return { ...decision, message: `${decision.message} Supervisor's model (${outcome.model}; model judgment, not proof): ${answer}` };
  };
}

/**
 * Settles with the promise, or rejects once `ms` have passed, whatever the promise is still doing; the request is then
 * cancelled. A provider may still charge for a cancelled request, which the record says.
 */
function withDeadline<T>(promise: Promise<T>, ms: number, abort: AbortController): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      abort.abort();
      reject(new Error(`it took longer than ${Math.round(ms / 100) / 10} s (the request was cancelled; the provider may still charge for it)`));
    }, ms);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

/** What the model sees: the rule's finding and the recent tool calls, as Notched recorded them. */
function evidence(context: SuperviseContext, decision: Exclude<SuperviseDecision, { action: "allow" }>): string {
  const line = (item: Pick<HookEventRecord, "tool" | "path" | "command" | "event">) => `- ${item.tool ?? "?"}${item.path ? ` ${item.path}` : ""}${item.command ? `: ${item.command}` : ""}${item.event === "PostToolUseFailure" ? " (failed)" : ""}`;
  const calls = context.events.filter((item) => (item.event === "PostToolUse" || item.event === "PostToolUseFailure") && item.tool).slice(-RECENT_CALLS).map(line);
  const current = line({ tool: context.tool, event: context.event, ...(context.path ? { path: context.path } : {}), ...(context.command ? { command: context.command } : {}) });
  return [
    `A rule flagged this run: ${decision.rule} (${decision.action}). What the rule says: ${decision.message}`,
    `The call it flagged (${context.event === "PreToolUse" ? "not run yet" : context.event === "PostToolUseFailure" ? "ran and failed" : "already ran"}):\n${current}`,
    `The run's recent tool calls, oldest first:\n${calls.length ? calls.join("\n") : "(none yet)"}`,
    "You see only these tool calls, not file contents, the conversation, or the diff.",
  ].join("\n\n");
}

async function record(context: SuperviseContext, rule: string, block: string, outcome: { ok: true; result: SupervisorLookResult; model: string; provider: ProviderId } | { ok: false; reason: string }, durationMs: number): Promise<void> {
  const dir = join(context.stateDir, "supervisor-model");
  await mkdir(dir, { recursive: true });
  const entry = outcome.ok
    ? { ok: true, model: outcome.model, provider: outcome.provider, answer: outcome.result.answer.slice(0, MAX_ANSWER_CHARS), ...(outcome.result.usage ? { usage: outcome.result.usage } : {}) }
    : { ok: false, reason: outcome.reason };
  await appendFile(join(dir, `${safeFileName(context.run.runId)}.jsonl`), `${JSON.stringify({ schema: SUPERVISOR_MODEL_RECORD_SCHEMA, runId: context.run.runId, at: new Date().toISOString(), event: context.event, rule, block, durationMs, ...entry })}\n`, "utf8");
}

function defaultLook(projectRoot: string, getEnvironment?: () => Promise<ProviderEnvironment>): SupervisorLook {
  return async ({ prompt, evidence: text, model, provider: providerId, config, timeoutMs, signal }) => {
    const env = await (getEnvironment ?? (() => loadProviderEnvironment(projectRoot)))();
    if (!providerReady(providerId, env)) throw new Error(`no key for ${providerId}`);
    const provider = createProvider(providerId, { projectRoot, getEnvironment: async () => env });
    const result = await provider.complete({
      model,
      maxOutputTokens: Math.min(config.budgets.maxOutputTokens, 300),
      timeoutMs,
      ...(signal ? { signal } : {}),
      purpose: "supervisor-look",
      messages: [
        { role: "system", content: `${prompt}\n\nAnswer in at most three short sentences, addressed to the coding agent. Use only what is below.` },
        { role: "user", content: text },
      ],
    });
    return { answer: result.answer, model: result.modelId, usage: result.usage };
  };
}
