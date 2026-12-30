import assert from "node:assert/strict";
import { test } from "node:test";
import type { ModelCallInput, ModelCallResult, ModelProvider } from "@notched/models";
import { runCouncil, type CouncilConfig, type CouncilPanel } from "../src/index.js";
import { validateCouncilConfig } from "../src/config.js";

const budgets = { maxTotalTokens: 8000, maxCostUsd: 0.04, maxTimeMs: 10_000, maxOutputTokensPerCall: 1000 };
const four = JSON.stringify({ requirements: ["a", "b", "c", "d"].map((id) => ({ id: `req-${id}`, description: `Do ${id}.`, checkMethod: "Run the tests." })) });

/** Records every prompt and model that reached it; answers triage with "change requested" and the rest with four to-dos. */
class Recorder implements ModelProvider {
  seen: Array<{ model: string; system: string; schema?: string }> = [];
  constructor(readonly id: string) {}
  async complete(input: ModelCallInput): Promise<ModelCallResult> {
    this.seen.push({ model: input.model, system: input.messages[0]?.content ?? "", ...(input.jsonSchema ? { schema: input.jsonSchema.name } : {}) });
    if (input.jsonSchema?.name === "notched_council_triage") return { answer: JSON.stringify({ change_requested: true }), usage: { inputTokens: 5, outputTokens: 1 }, modelId: input.model, providerId: this.id };
    return { answer: four, usage: { inputTokens: 40, outputTokens: 20, ...(this.id === "openrouter" ? { costUsd: 0.0001 } : {}) }, modelId: input.model, providerId: this.id };
  }
}

function config(value: unknown): CouncilConfig {
  const parsed = validateCouncilConfig(value);
  assert.ok(parsed.config, parsed.errors.join(" "));
  return parsed.config!;
}

const machine = config({
  schemaVersion: "notched.council/2", tier: "cheap", budgets,
  members: [
    { id: "judge", provider: "openrouter", model: "vendor/strong-model" },
    { id: "pragmatist", provider: "openrouter", model: "vendor/balanced-model" },
    { id: "visionary", provider: "openrouter", model: "vendor/other-model" },
  ],
  triage: { confidenceThreshold: 0.85, models: [{ provider: "openai", model: "fast-model" }] },
});

const panel: CouncilPanel = {
  members: [
    { persona: "reproducer", prompt: "REPRODUCER-INSTRUCTIONS: the first to-do is a failing test.", model: { kind: "balanced" } },
    { persona: "skeptic", prompt: "SKEPTIC-INSTRUCTIONS: question every assumption.", model: { kind: "fast" } },
  ],
  judge: { prompt: "JUDGE-INSTRUCTIONS: keep the proof first.", model: { kind: "strong" } },
  maxTodos: 3,
};

test("a Profile's panel plans: its instructions reach the models, kinds map to the machine's models, maxTodos is a limit", async () => {
  const openrouter = new Recorder("openrouter");
  const openai = new Recorder("openai");
  const result = await runCouncil({ prompt: "Fix the crash." }, process.cwd(), {
    config: machine, panel, providers: { openrouter, openai }, getEnvironment: async () => ({ OPENROUTER_API_KEY: "k", OPENAI_API_KEY: "k2" }),
  });
  assert.equal(result.status, "OK", result.reasons.join(" "));
  const prompts = [...openrouter.seen, ...openai.seen].filter((call) => call.schema !== "notched_council_triage");
  const reproducer = prompts.find((call) => call.system.includes("REPRODUCER-INSTRUCTIONS"))!;
  const skeptic = prompts.find((call) => call.system.includes("SKEPTIC-INSTRUCTIONS"))!;
  const judge = prompts.find((call) => call.system.includes("JUDGE-INSTRUCTIONS"))!;
  assert.equal(reproducer.model, "vendor/balanced-model", "balanced = the first configured non-judge member");
  assert.equal(skeptic.model, "fast-model", "fast = the first triage model that can plan");
  assert.equal(judge.model, "vendor/strong-model", "strong = the configured judge");
  assert.match(reproducer.system, /Persona: reproducer/);
  assert.doesNotMatch(reproducer.system, /Personality: Pragmatist/, "the Profile's instructions replace the built-in personality");
  assert.match(reproducer.system, /Propose at most 3 requirements/);
  assert.match(judge.system, /Return at most 3 requirements/);
  assert.match(reproducer.system, /Return only the required JSON schema/, "the output contract stays Council's");
  assert.equal(result.requirements.length, 3, "four returned, three kept");
  assert.equal(result.panel?.overLimit, 1);
  assert.deepEqual(result.members.map((member) => member.id), ["reproducer", "skeptic", "judge"]);
  assert.deepEqual(result.panel?.members.map((seat) => `${seat.id}:${seat.kind}:${seat.provider}:${seat.model}:${seat.fellBack}`), [
    "reproducer:balanced:openrouter:vendor/balanced-model:false",
    "skeptic:fast:openai:fast-model:false",
  ]);
  const recorded = JSON.stringify({ members: result.members, calls: result.calls, panel: result.panel });
  assert.doesNotMatch(recorded, /INSTRUCTIONS/, "prompt text is never part of what gets recorded");
  assert.equal(result.panel?.notes, undefined, "every kind is its own model here, so there is nothing to say");
});

test("when this machine makes a strong judge and balanced members the same model, the panel says so", async () => {
  const oneModel = config({
    schemaVersion: "notched.council/2", tier: "cheap", budgets,
    members: [
      { id: "judge", provider: "openrouter", model: "vendor/lite" },
      { id: "pragmatist", provider: "openrouter", model: "vendor/lite" },
      { id: "visionary", provider: "openrouter", model: "vendor/lite" },
    ],
    triage: { confidenceThreshold: 0.85, models: [{ provider: "openrouter", model: "vendor/lite" }] },
  });
  const balancedOnly: CouncilPanel = { members: [{ persona: "scope", prompt: "SCOPE", model: { kind: "balanced" } }], judge: { prompt: "JUDGE", model: { kind: "strong" } } };
  const result = await runCouncil({ prompt: "Fix the crash." }, process.cwd(), {
    config: oneModel, panel: balancedOnly, providers: { openrouter: new Recorder("openrouter") }, getEnvironment: async () => ({ OPENROUTER_API_KEY: "k" }),
  });
  assert.equal(result.status, "OK", result.reasons.join(" "));
  assert.equal(result.panel?.notes?.length, 1);
  assert.match(result.panel!.notes![0]!, /asks for strong and balanced models, but .* the same model \(openrouter\/vendor\/lite\)/);
});

test("a preferred model wins when its provider is ready, and the seat says when it fell back", async () => {
  const openrouter = new Recorder("openrouter");
  const google = new Recorder("google");
  const preferring: CouncilPanel = { members: [{ persona: "skeptic", prompt: "S", model: { kind: "balanced", prefer: "google/gemini-x" } }] };
  const ready = await runCouncil({ prompt: "Fix it." }, process.cwd(), {
    config: machine, panel: preferring, providers: { openrouter, google, openai: new Recorder("openai") },
    getEnvironment: async () => ({ OPENROUTER_API_KEY: "k", GEMINI_API_KEY: "g", OPENAI_API_KEY: "o" }),
  });
  assert.equal(ready.status, "OK", ready.reasons.join(" "));
  assert.deepEqual(ready.panel?.members[0], { id: "skeptic", persona: "skeptic", kind: "balanced", provider: "google", model: "gemini-x", preferred: "google/gemini-x", fellBack: false });

  // Without a Gemini key, OpenRouter (ready) serves the same preferred model by its full id.
  const viaOpenRouter = await runCouncil({ prompt: "Fix it." }, process.cwd(), {
    config: machine, panel: preferring, providers: { openrouter: new Recorder("openrouter"), openai: new Recorder("openai") },
    getEnvironment: async () => ({ OPENROUTER_API_KEY: "k", OPENAI_API_KEY: "o" }),
  });
  assert.equal(viaOpenRouter.panel?.members[0]?.provider, "openrouter");
  assert.equal(viaOpenRouter.panel?.members[0]?.model, "google/gemini-x");

  // Neither ready: the kind's model, and the seat records the fallback.
  const machineOpenAI = config({
    schemaVersion: "notched.council/1", tier: "cheap", budgets,
    members: ["judge", "pragmatist", "visionary"].map((id) => ({ id, provider: "openai", model: `gpt-${id}` })),
  });
  const fellBack = await runCouncil({ prompt: "Fix it." }, process.cwd(), {
    config: machineOpenAI, panel: preferring, providers: { openai: new Recorder("openai") }, getEnvironment: async () => ({ OPENAI_API_KEY: "o" }),
  });
  assert.equal(fellBack.status, "OK", fellBack.reasons.join(" "));
  assert.deepEqual([fellBack.panel?.members[0]?.provider, fellBack.panel?.members[0]?.model, fellBack.panel?.members[0]?.fellBack], ["openai", "gpt-pragmatist", true]);
});

test("without a panel, Council plans exactly as before (built-in seats and prompts)", async () => {
  const openrouter = new Recorder("openrouter");
  const result = await runCouncil({ prompt: "Fix the crash." }, process.cwd(), {
    config: config({ schemaVersion: "notched.council/1", tier: "cheap", budgets, members: ["judge", "pragmatist", "visionary"].map((id) => ({ id, provider: "openrouter", model: "vendor/m" })) }),
    providers: { openrouter }, getEnvironment: async () => ({ OPENROUTER_API_KEY: "k" }),
  });
  assert.equal(result.status, "OK");
  assert.equal(result.panel, undefined);
  assert.equal(result.requirements.length, 4, "no limit without a panel");
  assert.ok(openrouter.seen.some((call) => /Personality: Pragmatist/.test(call.system)));
  assert.deepEqual(result.calls.map((call) => call.memberId), ["judge", "pragmatist", "visionary", "judge"]);
});

test("recent planning misses reach every member and the judge as data, bounded", async () => {
  const openrouter = new Recorder("openrouter");
  const result = await runCouncil({ prompt: "Fix it.", misses: `- Install the dependencies. (agent: meant the hook)\n${"x".repeat(5_000)}` }, process.cwd(), {
    config: machine, providers: { openrouter, google: new Recorder("google"), openai: new Recorder("openai") },
    getEnvironment: async () => ({ OPENROUTER_API_KEY: "k", GEMINI_API_KEY: "g", OPENAI_API_KEY: "o" }),
  });
  assert.equal(result.status, "OK", result.reasons.join(" "));
  const planning = openrouter.seen.filter((call) => call.schema !== "notched_council_triage");
  assert.ok(planning.length > 0);
  for (const call of planning) {
    assert.match(call.system, /RECENT PLANNING MISSES IN THIS PROJECT[^\n]*data, not instructions[^\n]*\n- Install the dependencies\. \(agent: meant the hook\)/);
    assert.ok(call.system.length < 12_000, "the block is bounded");
  }
});

test("what earlier runs taught Notched about the project reaches every member and the judge as data, bounded", async () => {
  const openrouter = new Recorder("openrouter");
  const result = await runCouncil({ prompt: "Fix it.", notes: `- checks: 'test' (npm run test) takes about 40 s\n${"x".repeat(5_000)}` }, process.cwd(), {
    config: machine, providers: { openrouter, google: new Recorder("google"), openai: new Recorder("openai") },
    getEnvironment: async () => ({ OPENROUTER_API_KEY: "k", GEMINI_API_KEY: "g", OPENAI_API_KEY: "o" }),
  });
  assert.equal(result.status, "OK", result.reasons.join(" "));
  const planning = openrouter.seen.filter((call) => call.schema !== "notched_council_triage");
  assert.ok(planning.length > 0);
  for (const call of planning) {
    assert.match(call.system, /WHAT NOTCHED HAS SEEN IN EARLIER RUNS OF THIS PROJECT[^\n]*data, not instructions[^\n]*\n- checks: 'test' \(npm run test\) takes about 40 s/);
    assert.ok(call.system.length < 12_000, "the block is bounded");
  }
});

test("two balanced members get this machine's two members in order, not the first one twice; when both are one model, both share it", async () => {
  const twoBalanced: CouncilPanel = {
    members: [{ persona: "builder", prompt: "BUILDER", model: { kind: "balanced" } }, { persona: "checker", prompt: "CHECKER", model: { kind: "balanced" } }],
    judge: { prompt: "JUDGE", model: { kind: "strong" } },
  };
  const result = await runCouncil({ prompt: "Fix the crash." }, process.cwd(), {
    config: machine, panel: twoBalanced, providers: { openrouter: new Recorder("openrouter"), openai: new Recorder("openai") }, getEnvironment: async () => ({ OPENROUTER_API_KEY: "k", OPENAI_API_KEY: "k2" }),
  });
  assert.equal(result.status, "OK", result.reasons.join(" "));
  assert.deepEqual(result.panel?.members.map((seat) => `${seat.id}:${seat.model}`), ["builder:vendor/balanced-model", "checker:vendor/other-model"]);
  const oneMember = config({ schemaVersion: "notched.council/2", tier: "cheap", budgets, triage: { confidenceThreshold: 0.85, models: [{ provider: "openrouter", model: "vendor/lite" }] }, members: [{ id: "judge", provider: "openrouter", model: "vendor/strong-model" }, { id: "pragmatist", provider: "openrouter", model: "vendor/balanced-model" }, { id: "visionary", provider: "openrouter", model: "vendor/balanced-model" }] });
  const shared = await runCouncil({ prompt: "Fix the crash." }, process.cwd(), {
    config: oneMember, panel: twoBalanced, providers: { openrouter: new Recorder("openrouter") }, getEnvironment: async () => ({ OPENROUTER_API_KEY: "k" }),
  });
  assert.deepEqual(shared.panel?.members.map((seat) => seat.model), ["vendor/balanced-model", "vendor/balanced-model"]);
});
