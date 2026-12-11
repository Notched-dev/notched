import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseHookInput } from "../src/hookInput.js";
import { readRecentConversation } from "../src/transcript.js";

const line = (type: string, content: unknown, extra: object = {}) => JSON.stringify({ type, message: { role: type, content }, ...extra });

function transcript(lines: string[]): { path: string; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "notched-transcript-"));
  const path = join(dir, "session.jsonl");
  writeFileSync(path, `${lines.join("\n")}\n`);
  return { path, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("recent conversation keeps user and agent text only, oldest first, without the current prompt", async () => {
  const t = transcript([
    line("user", "Build the login page."),
    line("assistant", [{ type: "thinking", thinking: "secret reasoning" }]),
    line("assistant", [{ type: "tool_use", name: "Edit", input: { file_path: "a.ts" } }]),
    line("user", [{ type: "tool_result", content: "file contents" }]),
    line("assistant", [{ type: "text", text: "Done. Should I add email validation next?" }]),
    line("assistant", [{ type: "text", text: "Sidechain text" }], { isSidechain: true }),
    JSON.stringify({ type: "attachment", attachment: {} }),
    "not json",
    line("user", "yes, go"),
  ]);
  try {
    const result = await readRecentConversation(t.path, { prompt: "yes, go" });
    assert.equal(result?.text, "User: Build the login page.\n\nAgent: Done. Should I add email validation next?");
    assert.equal(result?.messages, 2);
    assert.equal(result?.truncated, false);
    assert.doesNotMatch(result!.text, /secret reasoning|file contents|Sidechain/);
  } finally {
    t.done();
  }
});

test("limits keep the newest messages and the end of long messages, and say so", async () => {
  const t = transcript([
    line("user", "first"),
    line("assistant", [{ type: "text", text: "old" }]),
    line("user", "second"),
    line("assistant", [{ type: "text", text: `${"x".repeat(3000)} Want me to start?` }]),
  ]);
  try {
    const result = await readRecentConversation(t.path, { maxMessages: 2, maxCharsPerMessage: 100 });
    assert.equal(result?.messages, 2);
    assert.equal(result?.truncated, true);
    assert.match(result!.text, /^User: second\n\nAgent: \.\.\.x+ Want me to start\?$/);
  } finally {
    t.done();
  }
});

test("a missing or empty transcript gives no conversation, and hook input carries transcript_path", async () => {
  assert.equal(await readRecentConversation(join(tmpdir(), "no-such-notched-transcript.jsonl")), undefined);
  const t = transcript(["{}", "garbage"]);
  try {
    assert.equal(await readRecentConversation(t.path), undefined);
  } finally {
    t.done();
  }
  const parsed = parseHookInput(JSON.stringify({ session_id: "s", hook_event_name: "UserPromptSubmit", cwd: "/p", prompt: "x", transcript_path: "/t.jsonl" }));
  assert.equal(parsed.ok && parsed.input.transcriptPath, "/t.jsonl");
});

// A short reply ("Yes, try it") answers the question the desktop app shows at the end of a turn, which is a tool call
// in the transcript. Without it Council guessed what the user agreed to, and once planned "push the commits".
test("a question put to the user comes after the agent's text, with its choices, and is never cut", async () => {
  const closing = `Release works. ${"Long closing message. ".repeat(200)}Nothing is pushed.`;
  const t = transcript([
    line("user", "build it"),
    line("assistant", [{ type: "tool_use", name: "mcp__ccd_turn__wrap_up", input: { recap: "Built.", ask: "Build a real release and test-install it?", actions: [{ label: "Yes, try it" }, { label: "Not now" }] } }]),
    line("user", [{ type: "tool_result", content: "Shown in the next-step box." }]),
    line("assistant", [{ type: "text", text: closing }]),
    line("user", "Yes, try it"),
  ]);
  try {
    const result = await readRecentConversation(t.path, { prompt: "Yes, try it", maxCharsPerMessage: 300 });
    assert.ok(result);
    assert.match(result.text, /Nothing is pushed\.\n\[Asked the user: Build a real release and test-install it\? \(choices: Yes, try it \/ Not now\)\]$/);
    assert.equal(result.truncated, true);
    assert.doesNotMatch(result.text, /Built\./, "the recap is not a question");
  } finally {
    t.done();
  }
});

test("AskUserQuestion questions are kept, and a question alone still makes a message", async () => {
  const t = transcript([
    line("user", "set it up"),
    line("assistant", [{ type: "tool_use", name: "AskUserQuestion", input: { questions: [{ question: "Which database?", options: [{ label: "Postgres" }, { label: "SQLite" }] }, { question: "  " }] } }]),
    line("user", "Postgres"),
  ]);
  try {
    const result = await readRecentConversation(t.path, { prompt: "Postgres" });
    assert.equal(result?.text, "User: set it up\n\nAgent: [Asked the user: Which database? (choices: Postgres / SQLite)]");
  } finally {
    t.done();
  }
});

test("when even the newest message overruns the limit, the question is what is kept", async () => {
  const t = transcript([
    line("assistant", [{ type: "text", text: "x".repeat(5_000) }, { type: "tool_use", name: "wrap_up", input: { ask: "Ship it?" } }]),
    line("user", "yes"),
  ]);
  try {
    const result = await readRecentConversation(t.path, { prompt: "yes", maxChars: 100, maxCharsPerMessage: 1_000 });
    assert.ok(result);
    assert.ok(result.text.length <= 100, `${result.text.length}`);
    assert.match(result.text, /^Agent: \.\.\.x+\n\[Asked the user: Ship it\?\]$/);
  } finally {
    t.done();
  }
});
