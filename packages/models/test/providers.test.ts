import assert from "node:assert/strict";
import { test } from "node:test";
import { JevProvider, OpenRouterProvider } from "../src/index.js";

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

test("OpenRouter posts JSON schema and reports actual model usage and cost", async () => {
  let request: RequestInit | undefined;
  const provider = new OpenRouterProvider({ getEnvironment: async () => ({ OPENROUTER_API_KEY: "never-print-this" }), fetch: async (_url, init) => { request = init; return json({ model: "actual/model", choices: [{ message: { content: "{}" }, finish_reason: "stop" }], usage: { prompt_tokens: 12, completion_tokens: 3, cost: 0.0002 } }); } });
  const result = await provider.complete({ model: "configured/model", messages: [{ role: "user", content: "task" }], jsonSchema: { name: "test", schema: { type: "object" }, strict: true }, maxOutputTokens: 32, timeoutMs: 1000 });
  assert.equal(result.modelId, "actual/model");
  assert.deepEqual(result.usage, { inputTokens: 12, outputTokens: 3, costUsd: 0.0002 });
  assert.equal((request?.headers as Record<string, string>).Authorization, "Bearer never-print-this");
  assert.deepEqual(JSON.parse(String(request?.body)).provider, { sort: "latency" }, "every Notched call waits on someone: fastest provider first");
});

test("OpenRouter routing can be left to OpenRouter or sorted another way", async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const reply = async (_url: unknown, init?: RequestInit) => { bodies.push(JSON.parse(String(init?.body))); return json({ model: "m", choices: [{ message: { content: "{}" } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }); };
  for (const routing of ["default", "price"] as const) {
    await new OpenRouterProvider({ routing, getEnvironment: async () => ({ OPENROUTER_API_KEY: "k" }), fetch: reply }).complete({ model: "m", messages: [], maxOutputTokens: 5, timeoutMs: 1000 });
  }
  assert.equal(bodies[0]!.provider, undefined);
  assert.deepEqual(bodies[1]!.provider, { sort: "price" });
});

test("OpenRouter failures never include response body or API key", async () => {
  const provider = new OpenRouterProvider({ getEnvironment: async () => ({ OPENROUTER_API_KEY: "secret-provider-key" }), fetch: async () => new Response("secret-provider-key", { status: 401 }) });
  await assert.rejects(() => provider.complete({ model: "m", messages: [], maxOutputTokens: 5, timeoutMs: 1000 }), (error: Error) => !error.message.includes("secret-provider-key"));
});

test("Jev System One maps a boolean schema to Noul and records token usage", async () => {
  let posted: Record<string, any> | undefined;
  const provider = new JevProvider({ getEnvironment: async () => ({ JEV_API_KEY: "jev-secret" }), fetch: async (_url, init) => { posted = JSON.parse(String(init?.body)); return json({ model: "jev-1.13", answers: { answer: { type: "noul", noul: 0.87 } }, usage: { input_tokens: 20, output_tokens: 4 } }); } });
  const result = await provider.complete({ model: "jev-latest", messages: [{ role: "user", content: "Is it valid?" }], jsonSchema: { name: "boolean", schema: { type: "object", properties: { valid: { type: "boolean", description: "The answer is valid." } }, required: ["valid"], additionalProperties: false } }, maxOutputTokens: 20, timeoutMs: 1000 });
  assert.deepEqual(JSON.parse(result.answer), { valid: true });
  assert.deepEqual(result.usage, { inputTokens: 20, outputTokens: 4 });
  assert.equal(result.decisionProbability, 0.87);
  assert.equal(posted?.questions.answer.type, "noul");
  assert.equal(result.modelId, "jev-1.13");
});

test("Jev refuses a general JSON schema rather than guessing an API mapping", async () => {
  const provider = new JevProvider({ getEnvironment: async () => ({ JEV_API_KEY: "jev-secret" }), fetch: async () => { throw new Error("must not call network"); } });
  await assert.rejects(() => provider.complete({ model: "jev-latest", messages: [], jsonSchema: { name: "freeform", schema: { type: "object", properties: { title: { type: "string" } } } }, maxOutputTokens: 20, timeoutMs: 1000 }), /one boolean property/);
});

test("OpenRouter is asked for little thinking only when the call says so", async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const provider = new OpenRouterProvider({ getEnvironment: async () => ({ OPENROUTER_API_KEY: "k" }), fetch: async (_url, init) => { bodies.push(JSON.parse(String(init?.body))); return json({ model: "m", choices: [{ message: { content: "{}" } }], usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0 } }); } });
  const call = { model: "m", messages: [{ role: "user" as const, content: "x" }], maxOutputTokens: 10, timeoutMs: 1000 };
  await provider.complete(call);
  await provider.complete({ ...call, thinking: "low" });
  assert.equal("reasoning" in bodies[0]!, false);
  assert.deepEqual(bodies[1]!.reasoning, { effort: "low" });
});
