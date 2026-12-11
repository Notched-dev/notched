import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ModelCallInput, ModelCallResult, ModelProvider } from "@notched/models";
import { superviseRun } from "../src/index.js";
import type { SupervisorConfig, SupervisorInput } from "../src/index.js";

const config: SupervisorConfig = {
  schemaVersion: "notched.supervisor/1", provider: "openrouter", model: "vendor/supervisor",
  budgets: { maxTotalTokens: 4_000, maxCostUsd: 0.02, maxTimeMs: 10_000, maxOutputTokens: 1_000 }, maxDiffChars: 5_000,
};

const input: SupervisorInput = {
  requirements: [{ id: "req-test", description: "Add an automated test for the new behavior." }],
  claims: [{ requirementId: "req-test", status: "PASS", summary: "Added the requested test." }],
  evidence: {
    changedFiles: ["src/core.ts"], diff: "diff-content-must-not-appear-in-results", diffTruncated: false,
    checks: [{ id: "tests", status: "PASS", exitCode: 0, outputTail: "All tests passed." }],
    toolEvents: [{ tool: "apply_patch", path: "src/core.ts" }],
  },
};

function finding(status: "SUPPORTED" | "CONTRADICTED" | "UNVERIFIED", refs: string[] = ["diff"]): string {
  return JSON.stringify({ findings: [{ requirementId: "req-test", status, evidenceRefs: refs }] });
}

class FakeProvider implements ModelProvider {
  readonly id = "fake-openrouter";
  count = 0;
  answers: string[] = [];
  fail?: Error;
  usage = { inputTokens: 80, outputTokens: 20, costUsd: 0.001 };
  lastPrompt = "";
  async complete(input: ModelCallInput): Promise<ModelCallResult> {
    this.count++;
    this.lastPrompt = input.messages.at(-1)?.content ?? "";
    if (this.fail) throw this.fail;
    return { answer: this.answers.shift() ?? finding("SUPPORTED"), usage: { ...this.usage }, modelId: "vendor/actual-supervisor", providerId: this.id };
  }
}

test("Supervisor supports a PASS claim and returns only finding references, not diff content", async () => {
  const provider = new FakeProvider(); provider.answers = [finding("SUPPORTED", ["check:0:tests", "diff"])];
  const result = await superviseRun(input, process.cwd(), { config, getEnvironment: async () => ({ OPENROUTER_API_KEY: "test-key" }), provider });
  assert.equal(result.status, "OK");
  assert.equal(result.findings[0]?.status, "SUPPORTED");
  assert.deepEqual(result.findings[0]?.evidenceRefs, ["check:0:tests", "diff"]);
  assert.match(result.findings[0]?.reason ?? "", /Evidence refs/);
  assert.ok(!JSON.stringify(result).includes(input.evidence.diff));
  assert.equal(result.calls[0]?.answeredModelId, "vendor/actual-supervisor");
});

test("Supervisor can contradict an unsupported test claim when the diff only changes implementation", async () => {
  const provider = new FakeProvider(); provider.answers = [finding("CONTRADICTED", ["changed-file:0", "diff"])];
  const result = await superviseRun(input, process.cwd(), { config, getEnvironment: async () => ({ OPENROUTER_API_KEY: "test-key" }), provider });
  assert.equal(result.findings[0]?.status, "CONTRADICTED");
  assert.ok(result.findings[0]?.evidenceRefs.includes("changed-file:0"));
});

test("Supervisor records an unverifiable claim with an evidence reference", async () => {
  const provider = new FakeProvider(); provider.answers = [finding("UNVERIFIED", ["check:0:tests"])];
  const result = await superviseRun(input, process.cwd(), { config, getEnvironment: async () => ({ OPENROUTER_API_KEY: "test-key" }), provider });
  assert.equal(result.findings[0]?.status, "UNVERIFIED");
});

test("Supervisor retries malformed structured output once", async () => {
  const provider = new FakeProvider(); provider.answers = ["not-json", finding("SUPPORTED")];
  const result = await superviseRun(input, process.cwd(), { config, getEnvironment: async () => ({ OPENROUTER_API_KEY: "test-key" }), provider });
  assert.equal(result.status, "OK");
  assert.equal(provider.count, 2);
  assert.deepEqual(result.calls.map((call) => call.attempt), [1, 2]);
});

test("Supervisor returns UNKNOWN without findings when actual usage exceeds budget", async () => {
  const provider = new FakeProvider(); provider.usage = { inputTokens: 4_000, outputTokens: 1, costUsd: 0.001 };
  const tightConfig = { ...config, budgets: { ...config.budgets, maxTotalTokens: 100 } };
  const result = await superviseRun(input, process.cwd(), { config: tightConfig, getEnvironment: async () => ({ OPENROUTER_API_KEY: "test-key" }), provider });
  assert.equal(result.status, "UNKNOWN");
  assert.deepEqual(result.findings, []);
  assert.match(result.reasons[0] ?? "", /evidence and claims exceeded the token budget/);
});

test("Supervisor skips when the provider key is unavailable", async () => {
  const provider = new FakeProvider();
  const result = await superviseRun(input, process.cwd(), { config, getEnvironment: async () => ({}), provider });
  assert.equal(result.status, "SKIPPED");
  assert.deepEqual(result.findings, []);
  assert.equal(provider.count, 0);
});

test("PASS claim failures never put diff text, key, or prompt content in result reasons", async () => {
  const provider = new FakeProvider();
  provider.fail = new Error("HTTP 401 body contains never-print-key and private task prompt and diff-content-must-not-appear-in-results");
  const privateInput = { ...input, claims: [{ ...input.claims[0]!, summary: "private task prompt" }] };
  const result = await superviseRun(privateInput, process.cwd(), { config, getEnvironment: async () => ({ OPENROUTER_API_KEY: "never-print-key" }), provider });
  assert.equal(result.status, "UNKNOWN");
  assert.equal(result.reasons[0], "openrouter provider returned HTTP 401.");
  assert.ok(!JSON.stringify(result).includes("never-print-key"));
  assert.ok(!JSON.stringify(result).includes("private task prompt"));
  assert.ok(!JSON.stringify(result).includes(input.evidence.diff));
});

test("Supervisor failure reasons identify timeouts and network errors without exposing details", async () => {
  for (const [failure, expected] of [
    [new Error("request timeout key=private prompt text"), "openrouter provider timed out."],
    [new Error("fetch failed key=private prompt text"), "openrouter provider network request failed."],
  ] as const) {
    const provider = new FakeProvider(); provider.fail = failure;
    const result = await superviseRun(input, process.cwd(), { config, getEnvironment: async () => ({ OPENROUTER_API_KEY: "private" }), provider });
    assert.equal(result.reasons[0], expected);
    assert.ok(!JSON.stringify(result).includes("private"));
    assert.ok(!JSON.stringify(result).includes("prompt text"));
  }
});

test("Supervisor enforces its own diff bound and reports evidence truncation", async () => {
  const provider = new FakeProvider();
  const longInput = { ...input, evidence: { ...input.evidence, diff: "x".repeat(6_000) } };
  const result = await superviseRun(longInput, process.cwd(), { config, getEnvironment: async () => ({ OPENROUTER_API_KEY: "test-key" }), provider });
  assert.equal(result.status, "OK");
  assert.equal(result.evidenceTruncated, true);
  assert.match(result.reasons[0] ?? "", /Evidence was truncated/);
  assert.equal(JSON.parse(provider.lastPrompt).evidence.diff.length, config.maxDiffChars);
});

test("builder FAIL and UNKNOWN claims are NOT_REVIEWED without a model call", async () => {
  const provider = new FakeProvider();
  const inputWithNonPass: SupervisorInput = { ...input, requirements: [
    { id: "req-test", description: "Add an automated test." }, { id: "req-other", description: "Fix the reported failure." },
  ], claims: [
    { requirementId: "req-test", status: "FAIL", summary: "The tests did not pass." }, { requirementId: "req-other", status: "UNKNOWN", summary: "I could not verify this." },
  ] };
  const result = await superviseRun(inputWithNonPass, process.cwd(), { config, getEnvironment: async () => ({}), provider });
  assert.equal(result.status, "OK");
  assert.deepEqual(result.findings.map((item) => item.status), ["NOT_REVIEWED", "NOT_REVIEWED"]);
  assert.equal(provider.count, 0);
});

test("missing configuration returns SKIPPED", async () => {
  const project = await mkdtemp(join(tmpdir(), "notched-supervisor-no-config-"));
  try {
    const result = await superviseRun(input, project);
    assert.equal(result.status, "SKIPPED");
    assert.match(result.reasons[0] ?? "", /No Supervisor configuration/);
  } finally { await rm(project, { recursive: true, force: true }); }
});

test("Supervisor reviews with a provider that never reports cost, held to its token and time budgets", async () => {
  const provider = new FakeProvider(); provider.usage = { inputTokens: 80, outputTokens: 20 } as typeof provider.usage;
  const anthropic: SupervisorConfig = { ...config, provider: "anthropic", model: "claude-haiku" };
  const result = await superviseRun(input, process.cwd(), { config: anthropic, getEnvironment: async () => ({ ANTHROPIC_API_KEY: "test-key" }), provider });
  assert.equal(result.status, "OK");
  assert.equal(result.findings[0]?.status, "SUPPORTED");
  assert.equal(result.totals.costUsd, undefined);
  assert.match(result.reasons.join(" "), /Anthropic does not report cost, so the cost budget was not checked/);
});

test("Supervisor still fails when OpenRouter, which reports cost, leaves it out", async () => {
  const provider = new FakeProvider(); provider.usage = { inputTokens: 80, outputTokens: 20 } as typeof provider.usage;
  const result = await superviseRun(input, process.cwd(), { config, getEnvironment: async () => ({ OPENROUTER_API_KEY: "test-key" }), provider });
  assert.equal(result.status, "UNKNOWN");
  assert.match(result.reasons[0] ?? "", /OpenRouter did not report cost/);
});
