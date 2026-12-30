import assert from "node:assert/strict";
import { test } from "node:test";
import { runCouncil, councilContextLines, type CouncilConfig } from "../src/index.js";
import type { ModelCallInput, ModelCallResult, ModelProvider } from "@notched/models";
import { validateCouncilConfig } from "../src/config.js";

const config: CouncilConfig = {
  schemaVersion: "notched.council/1", tier: "cheap",
  budgets: { maxTotalTokens: 8000, maxCostUsd: 0.04, maxTimeMs: 10_000, maxOutputTokensPerCall: 1000 },
  members: ["judge", "pragmatist", "visionary"].map((id) => ({ id: id as "judge" | "pragmatist" | "visionary", provider: "openrouter", model: "vendor/model" })),
};
const triageConfig: CouncilConfig = {
  ...config,
  schemaVersion: "notched.council/2",
  triage: { confidenceThreshold: 0.85, jev: { model: "jev-latest" }, openrouter: { model: "vendor/triage-model" } },
};
const requirements = (description: string) => JSON.stringify({ requirements: [{ id: "req-change", description, checkMethod: "Run pnpm test and inspect changed files." }] });
class FakeProvider implements ModelProvider {
  constructor(readonly id = "fake-openrouter") {}
  count = 0;
  answers: string[] = [];
  answersByPerson = new Map<string, string[]>();
  fail?: Error;
  failTriage?: Error;
  triageDecision = true;
  triageProbability = 0.95;
  delayMs = 0;
  active = 0;
  maxActive = 0;
  async complete(input: ModelCallInput): Promise<ModelCallResult> {
    this.count++;
    const personality = /Personality: (Judge|Pragmatist|Visionary)/.exec(input.messages[0]?.content ?? "")?.[1];
    this.active++;
    this.maxActive = Math.max(this.maxActive, this.active);
    try {
    if (this.delayMs) await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, this.delayMs);
      const abort = () => { clearTimeout(timer); reject(new Error("aborted")); };
      if (input.signal?.aborted) abort();
      else input.signal?.addEventListener("abort", abort, { once: true });
    });
    if (input.jsonSchema?.name === "notched_council_triage") {
      if (this.failTriage) throw this.failTriage;
      return { answer: JSON.stringify({ change_requested: this.triageDecision }), usage: { inputTokens: 15, outputTokens: 1, ...(this.id === "fake-openrouter" ? { costUsd: 0.00001 } : {}) }, modelId: "vendor/answered-model", providerId: this.id, ...(this.id === "fake-jev" ? { decisionProbability: this.triageProbability } : {}) };
    }
    if (this.fail) throw this.fail;
    const personAnswers = personality ? this.answersByPerson.get(personality) : undefined;
    return { answer: personAnswers?.shift() ?? this.answers.shift() ?? requirements("Merged requirement."), usage: { inputTokens: 100, outputTokens: 40, costUsd: 0.0001 }, modelId: "vendor/actual-model", providerId: this.id };
    } finally { this.active--; }
  }
}

test("Council runs three proposals and Judge merge with usage and context lines", async () => {
  const provider = new FakeProvider();
  const result = await runCouncil({ prompt: "Add a feature." }, process.cwd(), { config, getEnvironment: async () => ({ OPENROUTER_API_KEY: "secret-not-in-output" }), providers: { openrouter: provider } });
  assert.equal(result.status, "OK");
  assert.equal(provider.count, 4);
  assert.equal(result.requirements[0]?.mandatory, true);
  assert.equal(result.totals.totalTokens, 560);
  assert.equal(result.totals.costUsd, 0.0004);
  assert.deepEqual(result.calls.map((call) => call.memberId), ["judge", "pragmatist", "visionary", "judge"]);
  assert.equal(result.calls[0]?.answeredModelId, "vendor/actual-model");
  assert.match(councilContextLines(result)[0]!, /Check:/);
});

test("Council starts all proposal calls concurrently and preserves config-order output and totals", async () => {
  const provider = new FakeProvider(); provider.delayMs = 15;
  const result = await runCouncil({ prompt: "Add a feature." }, process.cwd(), { config, getEnvironment: async () => ({ OPENROUTER_API_KEY: "key" }), providers: { openrouter: provider } });
  assert.equal(result.status, "OK");
  assert.equal(provider.maxActive, 3);
  assert.deepEqual(result.calls.map((call) => call.memberId), ["judge", "pragmatist", "visionary", "judge"]);
  assert.equal(result.totals.inputTokens, 400);
  assert.equal(result.totals.outputTokens, 160);
  assert.equal(result.totals.costUsd, 0.0004);
});

test("Council retries malformed output once then marks a valid result OK", async () => {
  const provider = new FakeProvider(); provider.answersByPerson.set("Judge", ["not-json", requirements("Merged.")]);
  const result = await runCouncil({ prompt: "Task" }, process.cwd(), { config, getEnvironment: async () => ({ OPENROUTER_API_KEY: "key" }), providers: { openrouter: provider } });
  assert.equal(result.status, "OK");
  assert.equal(provider.count, 5);
  assert.ok(result.calls.some((call) => call.memberId === "judge" && call.attempt === 2));
});

test("Council returns UNKNOWN with no fabricated output after two malformed answers", async () => {
  const provider = new FakeProvider(); provider.answersByPerson.set("Judge", ["secret-malformed", "secret-still-malformed"]);
  const result = await runCouncil({ prompt: "Task" }, process.cwd(), { config, getEnvironment: async () => ({ OPENROUTER_API_KEY: "key" }), providers: { openrouter: provider } });
  assert.equal(result.status, "UNKNOWN");
  assert.deepEqual(result.requirements, []);
  assert.equal(provider.count, 4);
  assert.ok(!JSON.stringify(result).includes("secret-still-malformed"));
});

test("Council skips with a reason and no provider call when keys are absent", async () => {
  const provider = new FakeProvider();
  const result = await runCouncil({ prompt: "Task" }, process.cwd(), { config, getEnvironment: async () => ({}), providers: { openrouter: provider } });
  assert.equal(result.status, "SKIPPED");
  assert.deepEqual(result.requirements, []);
  assert.equal(provider.count, 0);
});

test("Council returns a clear UNKNOWN without calling a provider when only own prompt words exceed budget", async () => {
  const provider = new FakeProvider();
  const tight = { ...config, budgets: { ...config.budgets, maxTotalTokens: 100 } };
  const result = await runCouncil({ prompt: "Long project task details. ".repeat(4000) }, process.cwd(), { config: tight, getEnvironment: async () => ({ OPENROUTER_API_KEY: "key" }), providers: { openrouter: provider } });
  assert.equal(result.status, "UNKNOWN");
  assert.deepEqual(result.requirements, []);
  assert.match(result.reasons[0]!, /could not fit the latest user request/i);
  assert.equal(provider.count, 0);
  assert.equal(result.inputFitting?.fits, false);
});

test("Council records content-free fitting metadata and proceeds on a long marked paste", async () => {
  const provider = new FakeProvider();
  const prompt = `Please act on recommendation two.\n\n<pasted_content source="synthetic-report">BEGIN ${"synthetic detail ".repeat(700)} END</pasted_content>\n\nImplement recommendation two only.`;
  const result = await runCouncil({ prompt }, process.cwd(), { config, getEnvironment: async () => ({ OPENROUTER_API_KEY: "key" }), providers: { openrouter: provider } });
  assert.equal(result.status, "OK");
  assert.equal(result.inputFitting?.fits, true);
  assert.equal(result.inputFitting?.promptBlocksShortened, 1);
  assert.ok((result.inputFitting?.charactersOmitted ?? 0) > 0);
  assert.equal(JSON.stringify(result).includes("synthetic detail"), false);
});

test("Council enforces its wall-clock budget even if a provider does not respond", async () => {
  const provider = new FakeProvider(); provider.delayMs = 600;
  const tight = { ...config, budgets: { ...config.budgets, maxTimeMs: 1000 } };
  const start = Date.now();
  const result = await runCouncil({ prompt: "Task" }, process.cwd(), { config: tight, getEnvironment: async () => ({ OPENROUTER_API_KEY: "key" }), providers: { openrouter: provider } });
  assert.equal(result.status, "UNKNOWN");
  assert.match(result.reasons[0]!, /provider timed out/);
  assert.ok(Date.now() - start < 1500);
});

test("Council returns promptly on a proposal failure and records completed calls", async () => {
  const provider: ModelProvider = {
    id: "failure-provider",
    async complete(input) {
      const personality = /Personality: (Judge|Pragmatist|Visionary)/.exec(input.messages[0]?.content ?? "")?.[1];
      if (personality === "Visionary") {
        await new Promise((resolve) => setTimeout(resolve, 30));
        throw new Error("HTTP 503 unavailable");
      }
      if (personality === "Judge") {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return { answer: requirements("Completed candidate."), usage: { inputTokens: 100, outputTokens: 40, costUsd: 0.0001 }, modelId: "vendor/model", providerId: "failure-provider" };
      }
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 1000);
        input.signal?.addEventListener("abort", () => { clearTimeout(timer); reject(new Error("aborted")); }, { once: true });
      });
      return { answer: requirements("Candidate."), usage: { inputTokens: 100, outputTokens: 40, costUsd: 0.0001 }, modelId: "vendor/model", providerId: "failure-provider" };
    },
  };
  const start = Date.now();
  const result = await runCouncil({ prompt: "Task" }, process.cwd(), { config, getEnvironment: async () => ({ OPENROUTER_API_KEY: "key" }), providers: { openrouter: provider } });
  assert.equal(result.status, "UNKNOWN");
  assert.equal(result.reasons[0], "openrouter provider returned HTTP 503.");
  assert.ok(Date.now() - start < 500);
  assert.deepEqual(result.calls.map((call) => call.memberId), ["judge"]);
});

test("Council uses config order when multiple proposal failures complete together", async () => {
  let started = 0;
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => { release = resolve; });
  const provider: ModelProvider = {
    id: "multi-failure-provider",
    async complete(input) {
      const personality = /Personality: (Judge|Pragmatist|Visionary)/.exec(input.messages[0]?.content ?? "")?.[1];
      started++;
      if (started === 3) release();
      await barrier;
      throw new Error(personality === "Judge" ? "HTTP 402 judge" : personality === "Pragmatist" ? "HTTP 429 pragmatist" : "HTTP 401 visionary");
    },
  };
  const result = await runCouncil({ prompt: "Task" }, process.cwd(), { config, getEnvironment: async () => ({ OPENROUTER_API_KEY: "key" }), providers: { openrouter: provider } });
  assert.equal(result.status, "UNKNOWN");
  assert.equal(result.reasons[0], "openrouter provider returned HTTP 402.");
});

test("provider errors containing secrets are redacted from Council output", async () => {
  const provider = new FakeProvider(); provider.fail = new Error("bad request with super-secret-key");
  const result = await runCouncil({ prompt: "Task" }, process.cwd(), { config, getEnvironment: async () => ({ OPENROUTER_API_KEY: "super-secret-key" }), providers: { openrouter: provider } });
  assert.equal(result.status, "UNKNOWN");
  assert.ok(!JSON.stringify(result).includes("super-secret-key"));
});

test("Council config is strict and checks exact Cheap-tier members", () => {
  assert.ok(validateCouncilConfig(config).config);
  assert.equal(validateCouncilConfig({ ...config, accidental: true }).config, undefined);
  assert.equal(validateCouncilConfig({ ...config, members: config.members.slice(1) }).config, undefined);
});

test("confident Jev no-change triage returns NOT_NEEDED without requirements or member calls", async () => {
  const jev = new FakeProvider("fake-jev"); jev.triageDecision = false; jev.triageProbability = 0.08;
  const openrouter = new FakeProvider();
  const result = await runCouncil({ prompt: "What should I do next?", context: "Inspect recent changes." }, process.cwd(), { config: triageConfig, getEnvironment: async () => ({ JEV_API_KEY: "never-return-this" }), providers: { jev, openrouter } });
  assert.equal(result.status, "NOT_NEEDED");
  assert.deepEqual(result.requirements, []);
  assert.equal(result.calls.length, 0);
  assert.equal(openrouter.count, 0);
  assert.equal(result.triage?.status, "NO_CHANGE_REQUESTED");
  assert.equal(result.triage?.probability, 0.08);
  assert.equal(result.triage?.costStatus, "NOT_REPORTED");
});

test("confident yes triage runs members and carries triage metadata", async () => {
  const jev = new FakeProvider("fake-jev");
  const openrouter = new FakeProvider();
  const result = await runCouncil({ prompt: "Change the README heading." }, process.cwd(), { config: triageConfig, getEnvironment: async () => ({ JEV_API_KEY: "key", OPENROUTER_API_KEY: "key" }), providers: { jev, openrouter } });
  assert.equal(result.status, "OK");
  assert.equal(result.calls.length, 4);
  assert.equal(result.triage?.status, "CHANGE_REQUESTED");
  assert.equal(result.triage?.answeredModelId, "vendor/answered-model");
  assert.equal(result.totals.totalTokens, 576);
});

test("low-confidence Jev decision runs the full Council", async () => {
  const jev = new FakeProvider("fake-jev"); jev.triageDecision = false; jev.triageProbability = 0.45;
  const openrouter = new FakeProvider();
  const result = await runCouncil({ prompt: "Maybe update this file." }, process.cwd(), { config: triageConfig, getEnvironment: async () => ({ JEV_API_KEY: "key", OPENROUTER_API_KEY: "key" }), providers: { jev, openrouter } });
  assert.equal(result.status, "OK");
  assert.equal(result.triage?.status, "UNCERTAIN");
  assert.equal(openrouter.count, 4);
});

test("missing Jev key falls back to OpenRouter, whose uncalibrated boolean cannot skip Council", async () => {
  const openrouter = new FakeProvider(); openrouter.triageDecision = false;
  const result = await runCouncil({ prompt: "What is the next step?" }, process.cwd(), { config: triageConfig, getEnvironment: async () => ({ OPENROUTER_API_KEY: "key" }), providers: { openrouter } });
  assert.equal(result.status, "OK");
  assert.equal(result.triage?.providerId, openrouter.id);
  assert.equal(result.triage?.status, "UNCERTAIN");
  assert.equal(result.triage?.probability, null);
  assert.equal(openrouter.count, 5);
});

test("triage provider failures remain UNKNOWN/failed triage metadata and Council still runs", async () => {
  const jev = new FakeProvider("fake-jev"); jev.failTriage = new Error("HTTP 503 key=secret prompt=private");
  const openrouter = new FakeProvider(); openrouter.failTriage = new Error("HTTP 429 key=secret prompt=private");
  const result = await runCouncil({ prompt: "Private prompt text" }, process.cwd(), { config: triageConfig, getEnvironment: async () => ({ JEV_API_KEY: "secret", OPENROUTER_API_KEY: "secret" }), providers: { jev, openrouter } });
  assert.equal(result.status, "OK");
  assert.equal(result.triage?.status, "FAILED");
  assert.match(result.triage?.reason ?? "", /HTTP 429/);
  assert.ok(!JSON.stringify(result).includes("secret"));
  assert.ok(!JSON.stringify(result).includes("Private prompt text"));
  assert.equal(openrouter.count, 5);
});

test("Council failure reason names safe provider failure without key or prompt", async () => {
  const provider = new FakeProvider(); provider.fail = new Error("OPENROUTER_API_KEY=never-show this prompt must not leak");
  const result = await runCouncil({ prompt: "prompt must not leak" }, process.cwd(), { config, getEnvironment: async () => ({ OPENROUTER_API_KEY: "never-show" }), providers: { openrouter: provider } });
  assert.equal(result.status, "UNKNOWN");
  assert.equal(result.reasons[0], "openrouter provider request failed.");
  assert.ok(!JSON.stringify(result).includes("never-show"));
  assert.ok(!JSON.stringify(result).includes("prompt must not leak"));
});

test("schema version 1 remains compatible and version 2 requires explicit triage config", () => {
  assert.equal(validateCouncilConfig(config).config?.triage, undefined);
  assert.ok(validateCouncilConfig(triageConfig).config?.triage);
  assert.equal(validateCouncilConfig({ ...triageConfig, triage: { ...triageConfig.triage!, confidenceThreshold: 1.1 } }).config, undefined);
});

const empty = JSON.stringify({ requirements: [] });

test("every member proposing nothing is a finding, not a failure: NOT_NEEDED, and the judge is not asked", async () => {
  const provider = new FakeProvider();
  provider.answers = [empty, empty, empty];
  const result = await runCouncil({ prompt: "whats next", context: "Assistant: Done. Next I would fix the slow start." }, process.cwd(), { config, getEnvironment: async () => ({ OPENROUTER_API_KEY: "key" }), providers: { openrouter: provider } });
  assert.equal(result.status, "NOT_NEEDED");
  assert.deepEqual(result.requirements, []);
  assert.equal(provider.count, 3, "three proposals, no judge call");
  assert.equal(result.calls.length, 3);
  assert.match(result.reasons[0]!, /Every Council member found no requested project change/);
});

test("a judge returning nothing counts as no change only when triage leaned the same way; alone it stays UNKNOWN", async () => {
  // Members propose work; the judge returns nothing; Jev leaned "no change" but below the bar (as for "whats next").
  const jev = new FakeProvider("fake-jev"); jev.triageDecision = false; jev.triageProbability = 0.17;
  const leaning = new FakeProvider();
  leaning.answers = [requirements("A"), requirements("B"), requirements("C"), empty];
  const agreed = await runCouncil({ prompt: "whats next" }, process.cwd(), { config: triageConfig, getEnvironment: async () => ({ JEV_API_KEY: "key", OPENROUTER_API_KEY: "key" }), providers: { jev, openrouter: leaning } });
  assert.equal(agreed.triage?.status, "UNCERTAIN");
  assert.equal(agreed.status, "NOT_NEEDED");
  assert.match(agreed.reasons[0]!, /judge found no requested project change, and triage leaned the same way/);

  // Same judge answer, but triage leaned towards a change (or there was none): an empty plan is not trusted.
  const jevYes = new FakeProvider("fake-jev"); jevYes.triageDecision = true; jevYes.triageProbability = 0.6;
  const unsure = new FakeProvider();
  unsure.answers = [requirements("A"), requirements("B"), requirements("C"), empty];
  const alone = await runCouncil({ prompt: "Maybe update this file." }, process.cwd(), { config: triageConfig, getEnvironment: async () => ({ JEV_API_KEY: "key", OPENROUTER_API_KEY: "key" }), providers: { jev: jevYes, openrouter: unsure } });
  assert.equal(alone.status, "UNKNOWN");
  assert.match(alone.reasons[0]!, /Judge returned no Task Requirements/);
  const noTriage = new FakeProvider();
  noTriage.answers = [requirements("A"), requirements("B"), requirements("C"), empty];
  const plain = await runCouncil({ prompt: "Add a feature." }, process.cwd(), { config, getEnvironment: async () => ({ OPENROUTER_API_KEY: "key" }), providers: { openrouter: noTriage } });
  assert.equal(plain.status, "UNKNOWN");
});

test("every member and the judge are told that a preference is not a limit, and that a brief is the thing asked for", async () => {
  const provider = new FakeProvider();
  const prompts: string[] = [];
  const complete = provider.complete.bind(provider);
  provider.complete = (input) => {
    prompts.push(input.messages.map((message) => message.content).join("\n"));
    return complete(input);
  };
  await runCouncil({ prompt: "Do more research." }, process.cwd(), { config, getEnvironment: async () => ({ OPENROUTER_API_KEY: "key" }), providers: { openrouter: provider } });
  assert.equal(prompts.length, 4, "three proposals and the judge's merge");
  for (const prompt of prompts) {
    assert.match(prompt, /A preference stays a preference/);
    assert.match(prompt, /plan writing that file, not the work it describes/);
    assert.match(prompt, /is not something to build/);
  }
});

test("a cut-off answer is asked again, shorter, and a second cut-off gives no plan", async () => {
  const cutOff = (times: number) => {
    const provider = new FakeProvider();
    const complete = provider.complete.bind(provider);
    const asked: string[] = [];
    let left = times;
    provider.complete = async (input) => {
      asked.push(input.messages[0]!.content);
      const result = await complete(input);
      return left-- > 0 ? { ...result, answer: '{"requirements":[{"id":"a","descr', finishReason: "length" } : result;
    };
    return { provider, asked };
  };
  const run = (provider: FakeProvider) => runCouncil({ prompt: "Add a feature." }, process.cwd(), { config, getEnvironment: async () => ({ OPENROUTER_API_KEY: "key" }), providers: { openrouter: provider } });
  const once = cutOff(1);
  const result = await run(once.provider);
  assert.equal(result.status, "OK", result.reasons.join(" "));
  assert.equal(once.asked.filter((text) => /cut off at the length limit/.test(text)).length, 1);
  const always = cutOff(99);
  const failed = await run(always.provider);
  assert.equal(failed.status, "UNKNOWN");
  assert.match(failed.reasons[0]!, /also when asked again/);
});

test("a passing server or network error is tried once more; a refusal is not", async () => {
  const failing = (message: string, times: number) => {
    const provider = new FakeProvider();
    const complete = provider.complete.bind(provider);
    let failed = 0;
    provider.complete = async (input) => {
      if (input.purpose === "council-member" && failed < times) { failed += 1; throw new Error(message); }
      return complete(input);
    };
    return { provider, failed: () => failed };
  };
  const run = (provider: FakeProvider) => runCouncil({ prompt: "Add a feature." }, process.cwd(), { config, getEnvironment: async () => ({ OPENROUTER_API_KEY: "key" }), providers: { openrouter: provider } });
  for (const message of ["openrouter request failed with HTTP 503.", "Model provider request failed: fetch failed", "OpenRouter returned an invalid completion response."]) {
    const result = await run(failing(message, 1).provider);
    assert.equal(result.status, "OK", message + " " + result.reasons.join(" "));
  }
  assert.equal((await run(failing("openrouter request failed with HTTP 503.", 99).provider)).status, "UNKNOWN");
  assert.equal((await run(failing("openrouter request failed with HTTP 402.", 1).provider)).status, "UNKNOWN");
  assert.match((await run(failing("OpenRouter returned an invalid completion response.", 99).provider)).reasons[0]!, /could not be read/);
});

test("a plan lost to the token budget says how much it needed and which setting holds it", async () => {
  const provider = new FakeProvider();
  const complete = provider.complete.bind(provider);
  provider.complete = async (input) => ({ ...(await complete(input)), usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150, costUsd: 0.001 } });
  const tight = { ...config, budgets: { ...config.budgets, maxTotalTokens: 200 } };
  const result = await runCouncil({ prompt: "Add a feature." }, process.cwd(), { config: tight, getEnvironment: async () => ({ OPENROUTER_API_KEY: "key" }), providers: { openrouter: provider } });
  assert.equal(result.status, "UNKNOWN");
  assert.match(result.reasons[0]!, /It needed \d+ of 200 tokens \(budgets\.maxTotalTokens\)\./);
});

test("a plan lost to the cost or time budget names the figure and the setting", async () => {
  const run = (budgets: Partial<typeof config.budgets>, clock?: { now: number }) => {
    const provider = new FakeProvider();
    const complete = provider.complete.bind(provider);
    provider.complete = async (input) => { const result = await complete(input); if (clock) clock.now += 10_000_000; return { ...result, usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20, costUsd: 0.5 } }; };
    return runCouncil({ prompt: "Add a feature." }, process.cwd(), { config: { ...config, budgets: { ...config.budgets, ...budgets } }, getEnvironment: async () => ({ OPENROUTER_API_KEY: "key" }), providers: { openrouter: provider }, ...(clock ? { now: () => clock.now } : {}) });
  };
  assert.match((await run({ maxCostUsd: 0.01 })).reasons[0]!, /It cost \$0\.\d+ of \$0\.01 \(budgets\.maxCostUsd\)\./);
  assert.match((await run({ maxCostUsd: 10 }, { now: 0 })).reasons[0]!, /It took \d+ of \d+ ms \(budgets\.maxTimeMs\)\./);
});
