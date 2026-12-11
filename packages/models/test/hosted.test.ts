import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { createProvider, exchangeHostedConnectCode, HOSTED_DEFAULT_URL, HostedError, HostedProvider, hostedBaseUrl, hostedConnectUrl, hostedProfileField, providerReady, reachPreferredModel, validCallUsage, type ModelCallInput } from "../src/index.js";

const TOKEN = "ntch_test_token_value";
const call: ModelCallInput = { model: "balanced", purpose: "council-member", messages: [{ role: "user", content: "MARKER-PROMPT" }], maxOutputTokens: 50_000, timeoutMs: 500_000 };

/** A local fake of the API (v1), answering each request with the next scripted reply. */
async function fakeServer(replies: Array<(request: { method: string; url: string; headers: IncomingMessage["headers"]; body: any }, response: ServerResponse) => void>) {
  const seen: Array<{ method: string; url: string; headers: IncomingMessage["headers"]; body: any }> = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      const request = { method: req.method ?? "", url: req.url ?? "", headers: req.headers, body: raw ? JSON.parse(raw) : undefined };
      seen.push(request);
      const reply = replies[Math.min(seen.length - 1, replies.length - 1)]!;
      reply(request, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  return { url, seen, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}
const send = (status: number, body: unknown, headers: Record<string, string> = {}) => (_: unknown, res: ServerResponse) => {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify(body));
};
const answer = send(200, { answer: '{"ok":true}', finishReason: "stop", allowance: { callShare: 0.0031, periodUsed: 0.38, periodEndsAt: "2026-12-14T00:00:00Z" } });

test("a call sends the role and kind, never a model, caps the limits, and returns the allowance share without tokens or cost", async () => {
  const server = await fakeServer([answer]);
  try {
    const provider = new HostedProvider({ getEnvironment: async () => ({ NOTCHED_HOSTED_TOKEN: TOKEN, NOTCHED_HOSTED_URL: server.url }), clientVersion: "1.2.3" });
    const result = await provider.complete(call);
    const [request] = server.seen;
    assert.equal(request!.method, "POST");
    assert.equal(request!.url, "/v1/calls");
    assert.equal(request!.headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(request!.headers["notched-client"], "notched/1.2.3");
    assert.deepEqual(Object.keys(request!.body).sort(), ["kind", "maxOutputTokens", "messages", "role", "timeoutMs"]);
    assert.equal(request!.body.role, "council-member");
    assert.equal(request!.body.kind, "balanced");
    assert.equal(request!.body.maxOutputTokens, 8_000, "capped at the API's limit");
    assert.equal(request!.body.timeoutMs, 120_000, "capped at the API's limit");
    assert.deepEqual(result.usage, { allowanceShare: 0.0031 });
    assert.equal(result.providerId, "hosted");
    assert.equal(result.modelId, "balanced", "the kind; Hosted names no model");
    assert.equal(result.finishReason, "stop");
    assert.equal(validCallUsage(result.usage, "hosted"), true);
  } finally { await server.close(); }
});

test("the Profile step is sent as `profile` when given and valid, and modelFrom is read back", async () => {
  const server = await fakeServer([send(200, { answer: "{}", modelFrom: "profile", allowance: { callShare: 0.001, periodUsed: 0.1, periodEndsAt: "2026-12-14T00:00:00Z" } })]);
  try {
    const provider = new HostedProvider({ getEnvironment: async () => ({ NOTCHED_HOSTED_TOKEN: TOKEN, NOTCHED_HOSTED_URL: server.url }) });
    const result = await provider.complete({ ...call, profileStep: { profileId: "general", version: "1.0", step: "final-review" } });
    assert.deepEqual(server.seen[0]!.body.profile, { id: "general", version: "1.0", step: "final-review" });
    assert.equal(server.seen[0]!.body.model, undefined, "never a model");
    assert.equal(result.hostedModelFrom, "profile");
  } finally { await server.close(); }
});

test("an unknown or malformed Profile step is left out; an unknown modelFrom is ignored", async () => {
  const server = await fakeServer([send(200, { answer: "{}", modelFrom: "other", allowance: { callShare: 0.001, periodUsed: 0.1, periodEndsAt: "2026-12-14T00:00:00Z" } })]);
  try {
    const provider = new HostedProvider({ getEnvironment: async () => ({ NOTCHED_HOSTED_TOKEN: TOKEN, NOTCHED_HOSTED_URL: server.url }) });
    const bad = [
      { profileId: "General", version: "1.0", step: "final-review" },
      { profileId: "general", version: "1.0.1", step: "final-review" },
      { profileId: "general", version: "1.0", step: "Final Review" },
      { profileId: "", version: "1.0", step: "x" },
      { profileId: "general", version: "1.0", step: "a/b" },
    ];
    for (const profileStep of bad) {
      const result = await provider.complete({ ...call, profileStep });
      assert.equal("profile" in server.seen.at(-1)!.body, false, JSON.stringify(profileStep));
      assert.equal(result.hostedModelFrom, undefined);
    }
    await provider.complete(call);
    assert.equal("profile" in server.seen.at(-1)!.body, false);
    assert.equal(hostedProfileField({ profileId: "a/b.c_d-1", version: "12.34", step: "a.b_c-1" })?.id, "a/b.c_d-1");
  } finally { await server.close(); }
});

test("a model name or a call without a purpose is refused before anything is sent", async () => {
  const server = await fakeServer([answer]);
  try {
    const provider = new HostedProvider({ getEnvironment: async () => ({ NOTCHED_HOSTED_TOKEN: TOKEN, NOTCHED_HOSTED_URL: server.url }) });
    await assert.rejects(provider.complete({ ...call, model: "google/gemini-3.1-flash-lite" }), /takes a kind, not a model/);
    const { purpose: _purpose, ...withoutPurpose } = call;
    await assert.rejects(provider.complete(withoutPurpose), /which Notched step is calling/);
    assert.equal(server.seen.length, 0);
  } finally { await server.close(); }
});

test("refusals carry the server's readable message; a used-up allowance says when it resets and blocks", async () => {
  const server = await fakeServer([
    send(401, { error: { code: "token-invalid", message: "The Notched token was not accepted." } }),
    send(402, { error: { code: "allowance-used", message: "This week's Notched Hosted allowance is used up.", periodEndsAt: "2026-12-14T00:00:00Z" } }),
    send(502, { error: { code: "upstream-failed", message: "The model provider failed." } }),
    (_, res) => { res.writeHead(500); res.end("not json"); },
  ]);
  try {
    const provider = new HostedProvider({ getEnvironment: async () => ({ NOTCHED_HOSTED_TOKEN: TOKEN, NOTCHED_HOSTED_URL: server.url }) });
    const invalid = await provider.complete(call).catch((error: unknown) => error) as HostedError;
    assert.ok(invalid instanceof HostedError);
    assert.equal(invalid.code, "token-invalid");
    assert.equal(invalid.blocking, true);
    const used = await provider.complete(call).catch((error: unknown) => error) as HostedError;
    assert.equal(used.code, "allowance-used");
    assert.equal(used.periodEndsAt, "2026-12-14T00:00:00Z");
    assert.equal(used.blocking, true);
    const upstream = await provider.complete(call).catch((error: unknown) => error) as HostedError;
    assert.equal(upstream.status, 502);
    assert.equal(upstream.blocking, false);
    const odd = await provider.complete(call).catch((error: unknown) => error) as HostedError;
    assert.equal(odd.code, "unexpected");
    assert.match(odd.message, /HTTP 500/);
    for (const error of [invalid, used, upstream, odd]) assert.doesNotMatch(`${error.message} ${error.stack}`, new RegExp(`${TOKEN}|MARKER-PROMPT`));
  } finally { await server.close(); }
});

test("rate limited: one retry after the server's wait, and a long wait fails the step instead", async () => {
  const waits: number[] = [];
  const server = await fakeServer([send(429, { error: { code: "rate-limited", message: "Too many calls.", retryAfterMs: 1200 } }, { "Retry-After": "2" }), answer]);
  try {
    const provider = new HostedProvider({ getEnvironment: async () => ({ NOTCHED_HOSTED_TOKEN: TOKEN, NOTCHED_HOSTED_URL: server.url }), sleep: async (ms) => { waits.push(ms); } });
    const result = await provider.complete(call);
    assert.deepEqual(waits, [1200]);
    assert.equal(server.seen.length, 2);
    assert.deepEqual(result.usage, { allowanceShare: 0.0031 });
  } finally { await server.close(); }
  const slow = await fakeServer([send(429, { error: { code: "rate-limited", message: "Too many calls.", retryAfterMs: 60_000 } })]);
  try {
    const provider = new HostedProvider({ getEnvironment: async () => ({ NOTCHED_HOSTED_TOKEN: TOKEN, NOTCHED_HOSTED_URL: slow.url }), sleep: async () => { throw new Error("must not wait"); } });
    await assert.rejects(provider.complete(call), (error: unknown) => error instanceof HostedError && error.code === "rate-limited");
    assert.equal(slow.seen.length, 1);
  } finally { await slow.close(); }
});

test("an answer without a valid allowance is rejected, never counted as free", async () => {
  const server = await fakeServer([send(200, { answer: "x", allowance: { callShare: -1, periodUsed: 0.1, periodEndsAt: "2026-12-14T00:00:00Z" } })]);
  try {
    const provider = new HostedProvider({ getEnvironment: async () => ({ NOTCHED_HOSTED_TOKEN: TOKEN, NOTCHED_HOSTED_URL: server.url }) });
    await assert.rejects(provider.complete(call), /invalid response/);
  } finally { await server.close(); }
});

test("the allowance is read with a GET and the token, and only when asked", async () => {
  const server = await fakeServer([send(200, { plan: "design-partner", periodUsed: 0.38, periodEndsAt: "2026-12-14T00:00:00Z" })]);
  try {
    const provider = createProvider("hosted", { getEnvironment: async () => ({ NOTCHED_HOSTED_TOKEN: TOKEN, NOTCHED_HOSTED_URL: server.url }) }) as HostedProvider;
    assert.equal(server.seen.length, 0);
    assert.deepEqual(await provider.allowance(), { plan: "design-partner", periodUsed: 0.38, periodEndsAt: "2026-12-14T00:00:00Z" });
    assert.equal(server.seen[0]!.method, "GET");
    assert.equal(server.seen[0]!.url, "/v1/allowance");
    assert.equal(server.seen[0]!.headers.authorization, `Bearer ${TOKEN}`);
  } finally { await server.close(); }
});

test("the address must be https (http only on this machine) and carry no credentials; without one the public address is used", async () => {
  assert.equal(hostedBaseUrl({ NOTCHED_HOSTED_URL: "https://api.example.test/v1/" }), "https://api.example.test/v1");
  assert.equal(hostedBaseUrl({ NOTCHED_HOSTED_URL: "http://localhost:8080/v1" }), "http://localhost:8080/v1");
  assert.throws(() => hostedBaseUrl({ NOTCHED_HOSTED_URL: "http://api.example.test/v1" }), /https/);
  assert.throws(() => hostedBaseUrl({ NOTCHED_HOSTED_URL: "https://user:pw@api.example.test/v1" }), /credentials/);
  assert.equal(hostedBaseUrl({}), "https://api.notched.dev/v1");
  assert.equal(HOSTED_DEFAULT_URL, "https://api.notched.dev/v1");
  assert.equal(providerReady("hosted", {}), false, "no token");
  assert.equal(providerReady("hosted", { NOTCHED_HOSTED_TOKEN: TOKEN }), true, "a token is enough: the address defaults to notched.dev");
  assert.equal(providerReady("hosted", { NOTCHED_HOSTED_TOKEN: TOKEN, NOTCHED_HOSTED_URL: "https://api.example.test/v1" }), true);
});

test("a Profile's preferred model never goes to Hosted, which picks its own", () => {
  const env = { NOTCHED_HOSTED_TOKEN: TOKEN, NOTCHED_HOSTED_URL: "https://api.example.test/v1" };
  assert.equal(reachPreferredModel("claude-haiku-5.5", env, "hosted"), undefined);
  assert.equal(reachPreferredModel("hosted/strong", env, "hosted"), undefined);
  assert.equal(reachPreferredModel("anthropic/claude-haiku-5.5", env, "hosted"), undefined);
  assert.deepEqual(reachPreferredModel("anthropic/claude-haiku-5.5", { ...env, OPENROUTER_API_KEY: "k" }, "hosted"), { provider: "openrouter", model: "anthropic/claude-haiku-5.5" });
});

test("usage is valid as tokens for an own key or as an allowance share for Hosted, never mixed", () => {
  assert.equal(validCallUsage({ inputTokens: 10, outputTokens: 2 }, "openrouter"), true);
  assert.equal(validCallUsage({ allowanceShare: 0.01 }, "openrouter"), false);
  assert.equal(validCallUsage({ allowanceShare: 0.01, inputTokens: 1, outputTokens: 1 }, "hosted"), false);
  assert.equal(validCallUsage({ inputTokens: 10, outputTokens: 2 }, "hosted"), false);
  assert.equal(validCallUsage({}, "hosted"), false);
});

test("the account, sign-out and the sign-in code exchange speak the contract and never echo the token", async () => {
  const server = await fakeServer([
    send(200, { account: { name: "Acme" }, plan: "design-partner", periodUsed: 0.42, periodEndsAt: "2026-12-14T00:00:00Z", token: { label: "Notched Desktop on laptop" } }),
    (_, res) => { res.writeHead(204); res.end(); },
    send(200, { token: "ntch_new_token_from_code_123", label: "Notched Desktop on laptop" }),
    send(400, { error: { code: "invalid-grant", message: "The code is unknown, used or expired." } }),
  ]);
  try {
    const provider = new HostedProvider({ getEnvironment: async () => ({ NOTCHED_HOSTED_TOKEN: TOKEN, NOTCHED_HOSTED_URL: server.url }) });
    assert.deepEqual(await provider.account(), { account: { name: "Acme" }, plan: "design-partner", periodUsed: 0.42, periodEndsAt: "2026-12-14T00:00:00Z", token: { label: "Notched Desktop on laptop" } });
    assert.equal(server.seen[0]!.url, "/v1/account");
    await provider.revokeToken();
    assert.equal(server.seen[1]!.method, "DELETE");
    assert.equal(server.seen[1]!.url, "/v1/token");
    const exchanged = await exchangeHostedConnectCode(server.url, { code: "c0de", codeVerifier: "v".repeat(43), redirectUri: "http://127.0.0.1:5000/hosted/callback" });
    assert.equal(exchanged.label, "Notched Desktop on laptop");
    assert.deepEqual(server.seen[2]!.body, { code: "c0de", code_verifier: "v".repeat(43), redirect_uri: "http://127.0.0.1:5000/hosted/callback" });
    assert.equal(server.seen[2]!.headers.authorization, undefined, "the exchange carries no token");
    await assert.rejects(exchangeHostedConnectCode(server.url, { code: "used", codeVerifier: "v".repeat(43), redirectUri: "http://127.0.0.1:5000/hosted/callback" }), (error: unknown) => error instanceof HostedError && error.code === "invalid-grant");
  } finally { await server.close(); }
});

test("the connect address is /connect on the API's origin, with PKCE S256 and the loopback callback", () => {
  const url = new URL(hostedConnectUrl("https://api.notched.dev/v1", { redirectUri: "http://127.0.0.1:5000/hosted/callback", state: "s", codeChallenge: "c", device: "x".repeat(80) }));
  assert.equal(url.origin + url.pathname, "https://api.notched.dev/connect");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.searchParams.get("redirect_uri"), "http://127.0.0.1:5000/hosted/callback");
  assert.equal(url.searchParams.get("device")!.length, 60);
});
