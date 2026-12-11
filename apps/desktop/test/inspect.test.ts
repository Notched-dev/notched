import assert from "node:assert/strict";
import { test } from "node:test";
import { inspect, scrubForAgent, toHash } from "../src/inspect.js";

const OPTIONS = { period: "7d", limit: 20, events: false, text: false };

test("scrubForAgent never passes on Profile instructions, prompt words, raw files or key-shaped text", () => {
  const secretInstruction = "SEALED-PROFILE-INSTRUCTION: always do the proprietary thing";
  const scrubbed = scrubForAgent({
    profile: { displayName: "Sealed", instructions: secretInstruction, template: secretInstruction, package: { files: [secretInstruction] } },
    run: { prompt: { sha256: "a".repeat(64), length: 42, shortHash: "aaaa", text: "please refactor the billing module" } },
    other: { prompt: "a prompt given as plain text", raw: "{ raw receipt }", content: "file content" },
    notes: ["key sk-abcdefghijklmnop1234 in a log", "Authorization: Bearer abcdefghijklmnopqrstu", "OPENROUTER_API_KEY=xyz123secret"],
    where: "found in this project's .env.local",
    setting: "OPENROUTER_API_KEY",
  });
  const text = JSON.stringify(scrubbed);
  assert.ok(!text.includes("SEALED-PROFILE-INSTRUCTION"));
  assert.ok(!text.includes("billing module"));
  assert.ok(!text.includes("a prompt given as plain text"));
  assert.ok(!text.includes("raw receipt"));
  assert.ok(!text.includes("file content"));
  assert.ok(!text.includes("sk-abcdefghijklmnop1234"));
  assert.ok(!text.includes("abcdefghijklmnopqrstu"));
  assert.ok(!text.includes("xyz123secret"));
  const run = (scrubbed as { run: { prompt: Record<string, unknown> } }).run;
  assert.deepEqual(run.prompt, { sha256: "a".repeat(64), length: 42, shortHash: "aaaa" });
  // Where a key is found and the setting's name are not secrets, and stay readable.
  assert.equal((scrubbed as { where: string }).where, "found in this project's .env.local");
  assert.equal((scrubbed as { setting: string }).setting, "OPENROUTER_API_KEY");
  assert.equal((scrubbed as { profile: { displayName: string } }).profile.displayName, "Sealed");
});

test("inspect refuses anything but the listed read endpoints", async () => {
  await assert.rejects(inspect(["/api/receipts/raw?project=x&path=y"], OPTIONS), /not one of the read endpoints/);
  await assert.rejects(inspect(["/api/profile-settings/apply"], OPTIONS), /not one of the read endpoints/);
  await assert.rejects(inspect(["/api/library/use"], OPTIONS), /not one of the read endpoints/);
});

test("inspect answers from Desktop's own server and stops it", async () => {
  const [library] = await inspect(["/api/library"], OPTIONS);
  assert.equal(library?.status, 200);
  assert.ok(Array.isArray((library?.body as { entries?: unknown[] }).entries));
  assert.ok(!/"instructions?"\s*:\s*"(?!\[not shown\])/.test(JSON.stringify(library?.body)));
});

test("toHash takes routes as typed, including Git Bash's rewritten slashes", () => {
  assert.equal(toHash("overview"), "#/overview");
  assert.equal(toHash("/runs"), "#/runs");
  assert.equal(toHash("#/profile/core/1.1/strict"), "#/profile/core/1.1/strict");
  assert.equal(toHash("C:/Program Files/Git/runs"), "#/runs");
  assert.equal(toHash(""), "#/overview");
});

test("the key mask leaves ordinary words and code alone", () => {
  const text = 'task-planner-background keys.OPENROUTER_API_KEY === "missing" desk-probe.mjs';
  assert.equal(scrubForAgent(text), text);
  assert.equal(scrubForAgent("use sk-or-v1-0123456789abcdef0123 here"), "use [hidden] here");
});
