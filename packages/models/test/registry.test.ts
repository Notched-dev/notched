import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createProvider, describeProviderSettings, jsonAnswer, loadProviderEnvironment, PROVIDER_IDS, PROVIDER_SETTINGS, PROVIDER_SETTING_NAMES, PROVIDERS, providerReady } from "../src/index.js";

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const schema = { name: "plan", schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] }, strict: true };
const call = { model: "m", messages: [{ role: "system" as const, content: "be brief" }, { role: "user" as const, content: "task" }], jsonSchema: schema, maxOutputTokens: 32, timeoutMs: 1000 };

test("the registry names every provider's variables, and the env loader reads exactly those", () => {
  assert.deepEqual([...PROVIDER_IDS].sort(), ["anthropic", "custom", "google", "hosted", "jev", "openai", "openrouter"]);
  assert.deepEqual([...PROVIDER_SETTING_NAMES].sort(), [...PROVIDER_SETTINGS].sort());
  assert.equal(PROVIDERS.jev.structured, false, "Jev answers yes/no only");
  assert.equal(PROVIDERS.openrouter.reportsCost, true);
  assert.equal(PROVIDERS.openai.reportsCost, false);
  assert.equal(PROVIDERS.hosted.plan, true, "Hosted is a plan: no tokens or money per call");
  assert.equal(PROVIDERS.hosted.reportsCost, false);
});

test("OpenAI sends the schema natively, uses its own key, and reports tokens without inventing a cost", async () => {
  let url = ""; let init: RequestInit | undefined;
  const provider = createProvider("openai", { getEnvironment: async () => ({ OPENAI_API_KEY: "sk-openai-secret" }), fetch: async (u, i) => { url = String(u); init = i; return json({ model: "gpt-x", choices: [{ message: { content: '{"ok":true}' }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 2 } }); } });
  const result = await provider.complete(call);
  assert.equal(url, "https://api.openai.com/v1/chat/completions");
  assert.equal((init?.headers as Record<string, string>).Authorization, "Bearer sk-openai-secret");
  assert.equal(JSON.parse(String(init?.body)).response_format.type, "json_schema");
  assert.deepEqual(result.usage, { inputTokens: 10, outputTokens: 2 });
  assert.equal(result.providerId, "openai");
});

test("Google uses Gemini's OpenAI-compatible endpoint with GEMINI_API_KEY", async () => {
  let url = "";
  const provider = createProvider("google", { getEnvironment: async () => ({ GEMINI_API_KEY: "g" }), fetch: async (u) => { url = String(u); return json({ choices: [{ message: { content: '{"ok":false}' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }); } });
  await provider.complete(call);
  assert.equal(url, "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions");
});

test("Anthropic puts system text in `system`, uses x-api-key, and extracts the JSON from prose", async () => {
  let posted: Record<string, any> | undefined; let headers: Record<string, string> | undefined;
  const provider = createProvider("anthropic", { getEnvironment: async () => ({ ANTHROPIC_API_KEY: "sk-ant-secret" }), fetch: async (_u, i) => { posted = JSON.parse(String(i?.body)); headers = i?.headers as Record<string, string>; return json({ model: "claude-x", content: [{ type: "text", text: 'Here it is:\n```json\n{"ok": true}\n```' }], usage: { input_tokens: 20, output_tokens: 6 }, stop_reason: "end_turn" }); } });
  const result = await provider.complete(call);
  assert.equal(headers?.["x-api-key"], "sk-ant-secret");
  assert.match(posted?.system, /be brief/);
  assert.match(posted?.system, /JSON Schema/);
  assert.ok(posted?.messages.every((m: { role: string }) => m.role !== "system"));
  assert.deepEqual(JSON.parse(result.answer), { ok: true });
  assert.deepEqual(result.usage, { inputTokens: 20, outputTokens: 6 });
});

test("a custom OpenAI-compatible server: base URL from settings, key optional, JSON asked for in the prompt", async () => {
  let url = ""; let init: RequestInit | undefined;
  const provider = createProvider("custom", { getEnvironment: async () => ({ NOTCHED_CUSTOM_BASE_URL: "http://localhost:11434/v1/" }), fetch: async (u, i) => { url = String(u); init = i; return json({ choices: [{ message: { content: 'Sure! {"ok": true} hope that helps' } }], usage: { prompt_tokens: 3, completion_tokens: 4 } }); } });
  const result = await provider.complete(call);
  assert.equal(url, "http://localhost:11434/v1/chat/completions");
  assert.equal((init?.headers as Record<string, string>).Authorization, undefined);
  assert.equal(JSON.parse(String(init?.body)).response_format, undefined);
  assert.equal(result.answer, '{"ok": true}');
  await assert.rejects(createProvider("custom", { getEnvironment: async () => ({ NOTCHED_CUSTOM_BASE_URL: "http://example.com/v1" }), fetch: async () => json({}) }).complete(call), /HTTPS/);
});

test("failures never include the key or the response body", async () => {
  for (const id of ["openai", "anthropic", "google"] as const) {
    const provider = createProvider(id, { getEnvironment: async () => ({ OPENAI_API_KEY: "leak-me", ANTHROPIC_API_KEY: "leak-me", GEMINI_API_KEY: "leak-me" }), fetch: async () => new Response("leak-me", { status: 401 }) });
    await assert.rejects(provider.complete(call), (error: Error) => !error.message.includes("leak-me"));
  }
  await assert.rejects(createProvider("openai", { getEnvironment: async () => ({}), fetch: async () => json({}) }).complete(call), /OPENAI_API_KEY is not configured/);
});

test("jsonAnswer keeps valid JSON, unwraps fences and prose, and leaves non-JSON alone for the caller to reject", () => {
  assert.equal(jsonAnswer('{"a":1}'), '{"a":1}');
  assert.equal(jsonAnswer('```json\n{"a": "}"}\n```'), '{"a": "}"}');
  assert.equal(jsonAnswer('ok: {"a": {"b": 2}} done'), '{"a": {"b": 2}}');
  assert.equal(jsonAnswer("no json here"), "no json here");
});

test("every registry variable is read from the machine's .env.local and described by source, never by value", async () => {
  const root = await mkdtemp(join(tmpdir(), "notched-registry-env-"));
  try {
    const home = join(root, "home");
    const project = join(root, "project");
    await mkdir(home); await mkdir(project);
    await writeFile(join(home, ".env.local"), "OPENAI_API_KEY=sk-o\nANTHROPIC_API_KEY=sk-a\nNOTCHED_CUSTOM_BASE_URL=http://localhost:1234/v1\nUNRELATED=nope\n");
    const env = await loadProviderEnvironment(project, { NOTCHED_HOME: home });
    assert.deepEqual(env, { OPENAI_API_KEY: "sk-o", ANTHROPIC_API_KEY: "sk-a", NOTCHED_CUSTOM_BASE_URL: "http://localhost:1234/v1" });
    const sources = await describeProviderSettings(project, { NOTCHED_HOME: home });
    assert.equal(sources.OPENAI_API_KEY, "machine");
    assert.equal(sources.GEMINI_API_KEY, "missing");
    assert.ok(!JSON.stringify(sources).includes("sk-"));
    assert.equal(providerReady("custom", env), true);
    assert.equal(providerReady("google", env), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});
