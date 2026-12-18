import assert from "node:assert/strict";
import { test } from "node:test";
import { HostedError, jevAvailable, jevDecisions } from "../src/index.js";

const env = { NOTCHED_HOSTED_TOKEN: "ntch_test", NOTCHED_HOSTED_URL: "http://127.0.0.1:9/v1" };

test("signed in to Hosted without a Jev key: Hosted's Jev answers, by role, and the result says so", async () => {
  assert.equal(jevAvailable({}), false);
  assert.equal(jevAvailable(env), true);
  let sent: { url: string; body: any; auth: string | null } | undefined;
  const fetch = (async (url: string, init: RequestInit) => {
    sent = { url: String(url), body: JSON.parse(String(init.body)), auth: new Headers(init.headers).get("authorization") };
    return Response.json({ probabilities: { a: 0.9, b: 0.1 }, allowance: { callShare: 0.00004, periodUsed: 0.1, periodEndsAt: "2026-12-21T00:00:00Z" } });
  }) as typeof globalThis.fetch;
  const answer = await jevDecisions({ model: "jev-latest", state: { x: 1 }, questions: { a: "A?", b: "B?" }, timeoutMs: 3000, role: "evaluator" }, { getEnvironment: async () => env, fetch });
  assert.equal(sent?.url, "http://127.0.0.1:9/v1/decide");
  assert.equal(sent?.auth, "Bearer ntch_test");
  assert.deepEqual(sent?.body, { role: "evaluator", state: { x: 1 }, questions: { a: "A?", b: "B?" }, timeoutMs: 3000 });
  assert.deepEqual(answer.probabilities, { a: 0.9, b: 0.1 });
  assert.equal(answer.via, "hosted");
  assert.deepEqual(answer.usage, { allowanceShare: 0.00004 });
});

test("an own Jev key wins over Hosted; Hosted without Jev is an 'unavailable' refusal; a missing answer is an error", async () => {
  let url = "";
  const own = (async (u: string) => { url = String(u); return Response.json({ model: "jev-1.14.0", answers: { a: { noul: 0.5 } }, usage: { input_tokens: 10, output_tokens: 1 } }); }) as typeof globalThis.fetch;
  await jevDecisions({ model: "jev-latest", state: {}, questions: { a: "A?" }, timeoutMs: 3000 }, { getEnvironment: async () => ({ ...env, JEV_API_KEY: "k" }), fetch: own });
  assert.match(url, /typesafe\.ai\/v1\/systemone$/);
  const off = (async () => Response.json({ error: { code: "unavailable", message: "Jev is not available on Notched Hosted." } }, { status: 503 })) as typeof globalThis.fetch;
  await assert.rejects(jevDecisions({ model: "jev-latest", state: {}, questions: { a: "A?" }, timeoutMs: 3000 }, { getEnvironment: async () => env, fetch: off }), (error: unknown) => error instanceof HostedError && error.code === "unavailable");
  const partial = (async () => Response.json({ probabilities: { a: 0.5 }, allowance: { callShare: 0, periodUsed: 0, periodEndsAt: "2026-12-21T00:00:00Z" } })) as typeof globalThis.fetch;
  await assert.rejects(jevDecisions({ model: "jev-latest", state: {}, questions: { a: "A?", b: "B?" }, timeoutMs: 3000 }, { getEnvironment: async () => env, fetch: partial }), /no valid answer to question 'b'/);
});
