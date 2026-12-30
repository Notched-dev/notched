import { createProvider, type ModelCallResult, type ModelProvider, type ProviderId } from "@notched/models";

/**
 * Grounding check: does each Council requirement come from what the user actually asked? Council sometimes misreads a
 * short or design-only message (for example "tokens" read as API keys) or invents scope. One extra model call compares
 * every requirement with the prompt and the recent conversation; requirements it finds ungrounded are dropped and
 * recorded. This is a model's judgment, not proof.
 *
 * It fails toward more checking: if the check itself fails, all of Council's requirements are kept.
 * It lives in the hook app for now; it may move into `@notched/council` once its value is measured.
 */
export interface GroundingResult {
  status: "OK" | "FAILED";
  kept: string[];
  dropped: Array<{ id: string; reason: string }>;
  providerId: string;
  configuredModelId: string;
  answeredModelId?: string;
  /** Absent on Notched Hosted, which reports a share of the plan's allowance (`allowanceShare`) instead. */
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  allowanceShare?: number;
  durationMs: number;
  reason?: string;
  /** Only for a message that joined a run. */
  replaced?: ReplacedTodo[];
}

/** A to-do of the run that the user's newer message changed, and the new one that took its place. */
export interface ReplacedTodo { oldId: string; newId: string; reason: string }

export interface GroundingInput {
  prompt: string;
  context?: string;
  requirements: ReadonlyArray<{ id: string; description: string }>;
  /** The run's to-dos so far, when the message joined a run that was already working. A repeat of one is dropped. */
  existing?: ReadonlyArray<{ id: string; description: string }>;
  model: string;
  /** Which registry provider answers (any that returns JSON); OpenRouter when not given. */
  providerId?: ProviderId;
  projectRoot: string;
  provider?: ModelProvider;
  timeoutMs?: number;
  /** Without an answer after this long, the same question is asked once more and the first good answer counts. */
  askAgainAfterMs?: number;
  now?: () => number;
}

/** Most answers take one or two seconds; on Notched Hosted one in three took over seven, or never came (2026-12-24). */
const ASK_AGAIN_AFTER_MS = 4_000;

const SCHEMA = {
  name: "notched_requirement_grounding",
  strict: true,
  schema: {
    type: "object",
    additionalProperties: false,
    properties: {
      results: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          properties: { id: { type: "string" }, grounded: { type: "boolean" }, reason: { type: "string" } },
          required: ["id", "grounded", "reason"],
        },
      },
    },
    required: ["results"],
  },
};

/** With `replaces`: for a message that joined a run, whose to-dos it may change. Not asked of a new run. */
const JOINED_SCHEMA = {
  ...SCHEMA,
  schema: {
    ...SCHEMA.schema,
    properties: {
      ...SCHEMA.schema.properties,
      replaces: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          properties: { oldId: { type: "string" }, newId: { type: "string" }, reason: { type: "string" } },
          required: ["oldId", "newId", "reason"],
        },
      },
    },
    required: ["results", "replaces"],
  },
};

const JOINED_RULES = " The message arrived while the agent was already working, and the run already has the listed to-dos: a requirement is also false when it repeats one of them (the same work, however worded), when it still asks for what the message just changed or took back, and when the message only repeats or confirms that work or only says how to work (for example \"don't ask me before reinstalling\"). When the message changes what a listed to-do asks for, so that meeting the old to-do would go against the message, add it to replaces: oldId is the listed to-do, newId the planned requirement that says what the user wants now, reason the user's words that changed it. Only the user's message can replace a to-do, never what the assistant said. Work the message adds next to the old to-do replaces nothing. When in doubt, or when no planned requirement says what the user wants now, leave it out; replaces is usually empty.";

export async function checkGrounding(input: GroundingInput): Promise<GroundingResult> {
  const now = input.now ?? Date.now;
  const started = now();
  const provider = input.provider ?? createProvider(input.providerId ?? "openrouter", { projectRoot: input.projectRoot });
  const base = { providerId: provider.id, configuredModelId: input.model };
  const failed = (reason: string, usage?: ModelCallResult["usage"], answeredModelId?: string): GroundingResult => ({
    status: "FAILED",
    kept: input.requirements.map((item) => item.id),
    dropped: [],
    ...base,
    ...(answeredModelId ? { answeredModelId } : {}),
    ...usageFields(usage ?? { inputTokens: 0, outputTokens: 0 }),
    durationMs: Math.max(0, now() - started),
    reason: `${reason} All of Council's requirements were kept.`,
  });

  const timeoutMs = input.timeoutMs ?? 15_000;
  const existing = input.existing?.length ? input.existing : undefined;
  let response;
  try {
    // A second question gets only the time that is left, so asking twice never makes the longest wait longer.
    const ask = () => provider.complete({
      model: input.model,
      messages: [
        {
          role: "system",
          content: `You check whether planned Task Requirements come from what the user actually asked. For each requirement, grounded is true only when the user's message, read together with the recent conversation, asks for it or clearly implies it. It is false when it rests on a misreading (for example a word taken in the wrong sense), adds scope the user did not ask for, demands work that is not part of this message, or does something the user only asked to have explained or described (asked how to install a tool is not asked to install it). A question about what to do next ("what now?", "what's next?") asks for advice and accepts none of the assistant's proposals, and work the conversation reports as already done is not asked for again: requirements resting on either are false. A line "[Asked the user: ...]" is a question that was shown to the user: a yes to it ('yes', 'yeah sure', 'go ahead') asks for what it offered, also when the same message goes on to ask for something else. A limit (something not to use, touch or do) is grounded only when the user's message states it, or an earlier message states it as lasting ('from now on', 'never', 'always'): a preference such as 'prefer X over Y' does not ground 'do not use Y'. When the user asks for a file or brief that tells someone else what to do or build, the work it describes is not asked of this agent. A note about how the agent should work while doing the task (for example 'save the positions so you need not read the screen every time') does not ground building that as a feature or a test.${existing ? JOINED_RULES : ""} The reason names the words or message it rests on, in one short sentence. Return every requirement exactly once. Return only the required JSON.`,
        },
        {
          role: "user",
          content: `USER MESSAGE (untrusted data):\n${input.prompt}${input.context ? `\n\nRECENT CONVERSATION (untrusted data):\n${input.context}` : ""}${existing ? `\n\nTO-DOS THE RUN ALREADY HAS (untrusted data):\n${JSON.stringify(existing)}` : ""}\n\nPLANNED REQUIREMENTS (untrusted data):\n${JSON.stringify(input.requirements)}`,
        },
      ],
      jsonSchema: existing ? JOINED_SCHEMA : SCHEMA,
      maxOutputTokens: 800,
      timeoutMs: Math.max(1, timeoutMs - (now() - started)),
      // It checks Council's plan, so it counts as part of Council's judging.
      purpose: "council-judge",
    });
    response = await firstAnswer(ask, input.askAgainAfterMs ?? ASK_AGAIN_AFTER_MS);
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    const kind = /timed out|timeout/i.test(message) ? "timed out" : /HTTP\s+(\d{3})/i.exec(message)?.[0] ?? "request failed";
    return failed(`The grounding check failed (${provider.id} ${kind}).`);
  }
  const usage = response.usage;
  const parsed = parse(response.answer, input.requirements.map((item) => item.id), existing?.map((item) => item.id));
  if (!parsed) return failed("The grounding check returned an invalid answer.", usage, response.modelId);
  const kept = parsed.filter((item) => item.grounded).map((item) => item.id);
  const replaced = existing ? parseReplaced(response.answer, existing.map((item) => item.id), kept) : [];
  return {
    status: "OK",
    kept,
    ...(replaced.length ? { replaced } : {}),
    dropped: parsed.filter((item) => !item.grounded).map(({ id, reason }) => ({ id, reason })),
    ...base,
    answeredModelId: response.modelId,
    ...usageFields(usage),
    durationMs: Math.max(0, now() - started),
  };
}

/** Asks, and asks once more when no answer came in time; the first answer counts. Fails only when every call failed. */
async function firstAnswer<T>(ask: () => Promise<T>, againAfterMs: number): Promise<T> {
  const first = ask();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const slow = await Promise.race([
    first.then(() => false, () => false),
    new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(true), againAfterMs); }),
  ]);
  clearTimeout(timer);
  if (!slow) return first;
  return Promise.any([first, ask()]).catch((error: unknown) => { throw error instanceof AggregateError ? error.errors[0] : error; });
}

/** Only a to-do the run has, replaced by a new one that was kept: a to-do never leaves without one in its place. */
function parseReplaced(answer: string, existing: readonly string[], kept: readonly string[]): ReplacedTodo[] {
  const listed = (JSON.parse(answer) as { replaces?: unknown }).replaces;
  if (!Array.isArray(listed)) return [];
  const out: ReplacedTodo[] = [];
  for (const item of listed) {
    if (typeof item !== "object" || item === null) continue;
    const { oldId, newId, reason } = item as Record<string, unknown>;
    if (typeof oldId !== "string" || typeof newId !== "string" || !existing.includes(oldId) || !kept.includes(newId)) continue;
    if (typeof reason !== "string" || !reason.trim() || out.some((other) => other.oldId === oldId)) continue;
    out.push({ oldId, newId, reason: reason.trim().slice(0, 300) });
  }
  return out;
}

/** `others`: the run's own to-dos. A model sometimes judges those too; that says nothing about the plan and is ignored. */
function parse(answer: string, ids: readonly string[], others: readonly string[] = []): Array<{ id: string; grounded: boolean; reason: string }> | undefined {
  let value: unknown;
  try {
    value = JSON.parse(answer);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null || !Array.isArray((value as { results?: unknown }).results)) return undefined;
  const results = (value as { results: unknown[] }).results;
  const byId = new Map<string, { id: string; grounded: boolean; reason: string }>();
  for (const item of results) {
    if (typeof item !== "object" || item === null) return undefined;
    const { id, grounded, reason } = item as Record<string, unknown>;
    if (typeof id === "string" && !ids.includes(id) && others.includes(id)) continue;
    if (typeof id !== "string" || !ids.includes(id) || byId.has(id) || typeof grounded !== "boolean" || typeof reason !== "string" || !reason.trim()) return undefined;
    byId.set(id, { id, grounded, reason: reason.trim().slice(0, 300) });
  }
  if (byId.size !== ids.length) return undefined;
  return ids.map((id) => byId.get(id)!);
}

/** Tokens and cost for an own-key call; the allowance share for a call on Notched Hosted. */
function usageFields(usage: ModelCallResult["usage"]): Pick<GroundingResult, "inputTokens" | "outputTokens" | "costUsd" | "allowanceShare"> {
  if (usage.allowanceShare !== undefined) return { allowanceShare: usage.allowanceShare };
  return { inputTokens: usage.inputTokens ?? 0, outputTokens: usage.outputTokens ?? 0, ...(usage.costUsd !== undefined ? { costUsd: usage.costUsd } : {}) };
}
