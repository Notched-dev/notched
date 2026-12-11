import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { HOOK_EXIT, RunStore, runHook } from "@notched/adapter-claude-code";

const SECRET_PROMPT = "Refactor the parser. My token is tok_live_do_not_log";

function project(): string {
  return mkdtempSync(join(tmpdir(), "notched-run-"));
}
const prompt = (dir: string, text = SECRET_PROMPT, session = "sess-1") =>
  JSON.stringify({ session_id: session, hook_event_name: "UserPromptSubmit", cwd: dir, prompt: text });
const event = (dir: string, name: string, extra: object = {}, session = "sess-1") =>
  JSON.stringify({ session_id: session, hook_event_name: name, cwd: dir, ...extra });
const readLog = (dir: string, session = "sess-1") =>
  readFileSync(join(dir, ".notched", "claude-code", `${session}.jsonl`), "utf8").trim().split("\n").map((line) => JSON.parse(line));

test("a prompt starts a run and injects its context; tool events and Stop attach to it", async () => {
  const dir = project();
  try {
    const started = await runHook(prompt(dir), { projectRoot: dir, protectedPaths: [".env.*"] });
    assert.equal(started.exitCode, HOOK_EXIT.proceed);
    const runId = started.record!.runId!;
    assert.match(started.stdout!, new RegExp(`Notched run ${runId}`));
    assert.match(started.stdout!, /blocked on paths matching \.env\.\*/);

    await runHook(event(dir, "PostToolUse", { tool_name: "Bash", tool_input: { command: "pnpm test" } }), { projectRoot: dir });
    await runHook(event(dir, "Stop", { stop_hook_active: false }), { projectRoot: dir });
    await runHook(event(dir, "PostToolUse", { tool_name: "Bash", tool_input: { command: "ls" } }), { projectRoot: dir });

    const log = readLog(dir);
    assert.deepEqual(log.map((line) => [line.event, line.runId]), [
      ["UserPromptSubmit", runId],
      ["PostToolUse", runId],
      ["Stop", runId],
      ["PostToolUse", undefined],
    ]);
    const run = await new RunStore(join(dir, ".notched", "claude-code")).loadRun(runId);
    assert.equal(run?.status, "ended");
    assert.equal(run?.endReason, "stopped");
    assert.equal(run?.flowId, "claude-code-session:sess-1");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("prompt text is never written to disk; only its hash and length", async () => {
  const dir = project();
  try {
    await runHook(prompt(dir), { projectRoot: dir });
    const stateDir = join(dir, ".notched", "claude-code");
    const files = [join(stateDir, "sess-1.jsonl"), ...["sessions", "runs"].flatMap((sub) => readdirSync(join(stateDir, sub)).map((name) => join(stateDir, sub, name)))];
    for (const file of files) assert.equal(readFileSync(file, "utf8").includes("tok_live_do_not_log"), false, file);
    const [record] = readLog(dir);
    assert.equal(record.promptLength, SECRET_PROMPT.length);
    assert.match(record.promptSha256, /^sha256:[0-9a-f]{64}$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a new prompt supersedes an unfinished run, and sessions stay separate", async () => {
  const dir = project();
  try {
    const first = (await runHook(prompt(dir, "one"), { projectRoot: dir })).record!.runId!;
    const second = (await runHook(prompt(dir, "two"), { projectRoot: dir })).record!.runId!;
    const other = (await runHook(prompt(dir, "three", "sess-2"), { projectRoot: dir })).record!.runId!;
    assert.notEqual(first, second);
    const store = new RunStore(join(dir, ".notched", "claude-code"));
    assert.equal((await store.loadRun(first))?.endReason, "superseded");
    assert.equal((await store.loadRun(second))?.status, "active");
    assert.equal((await store.loadSession("sess-1"))?.runIds.length, 2);
    assert.equal((await store.loadSession("sess-2"))?.activeRunId, other);

    await runHook(event(dir, "SessionEnd"), { projectRoot: dir });
    assert.equal((await store.loadRun(second))?.endReason, "session-ended");
    assert.equal((await store.loadRun(other))?.status, "active");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runContext lines (where Council requirements will plug in) receive the prompt in memory", async () => {
  const dir = project();
  try {
    let seen = "";
    const result = await runHook(prompt(dir, "add a login page"), {
      projectRoot: dir,
      runContext: (_run, text) => {
        seen = text;
        return ["Task Requirement req-1: login form validates email."];
      },
    });
    assert.equal(seen, "add a login page");
    assert.match(result.stdout!, /\[Notched\] Task Requirement req-1/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("when run state cannot be written, the prompt passes with a visible warning, or is blocked with --require-run", async () => {
  const dir = project();
  try {
    // Make the state directory a file so every write under it fails.
    mkdirSync(join(dir, ".notched"), { recursive: true });
    writeFileSync(join(dir, ".notched", "claude-code"), "not a directory");
    const lenient = await runHook(prompt(dir), { projectRoot: dir });
    assert.equal(lenient.exitCode, HOOK_EXIT.proceed);
    assert.match(lenient.stdout!, /\[Notched\] Warning: Notched could not update run state/);

    const strict = await runHook(prompt(dir), { projectRoot: dir, requireRun: true });
    assert.equal(strict.exitCode, HOOK_EXIT.block);
    assert.match(strict.stderr!, /a Notched run is required/);

    const unreadable = await runHook(JSON.stringify({ session_id: "s", hook_event_name: "UserPromptSubmit", cwd: dir }), { projectRoot: dir, requireRun: true });
    assert.equal(unreadable.exitCode, HOOK_EXIT.block);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an ending receipt is requested once and recorded on the run (superseded)", async () => {
  const dir = project();
  try {
    let calls = 0;
    const options = {
      projectRoot: dir,
      onRunEnding: async (_run: unknown, _reason: string) => {
        calls += 1;
        return { receiptPath: ".notched/claude-code/receipts/ending.json" };
      },
    };
    const first = await runHook(prompt(dir, "first task"), options);
    const firstId = first.record!.runId!;
    await runHook(prompt(dir, "second task"), options);
    assert.equal(calls, 1);
    const firstRun = await new RunStore(join(dir, ".notched", "claude-code")).loadRun(firstId);
    assert.equal(firstRun?.endReason, "superseded");
    assert.equal(firstRun?.gate?.receiptPath, ".notched/claude-code/receipts/ending.json");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a gated attempt's receipt stands: a later session end asks for no second receipt", async () => {
  const dir = project();
  try {
    let endingCalls = 0;
    const options = {
      projectRoot: dir,
      stopGate: async () => ({ verdict: "FAIL" as const, reasons: ["blocked"], receiptPath: ".notched/claude-code/receipts/attempt-1.receipt.json" }),
      onRunEnding: async () => {
        endingCalls += 1;
        return { receiptPath: ".notched/claude-code/receipts/second.json" };
      },
    };
    const runId = (await runHook(prompt(dir), options)).record!.runId!;
    await runHook(event(dir, "Stop", { stop_hook_active: false }), options);
    await runHook(event(dir, "SessionEnd", {}, "sess-1"), options);
    assert.equal(endingCalls, 0);
    const run = await new RunStore(join(dir, ".notched", "claude-code")).loadRun(runId);
    assert.equal(run?.gate?.receiptPath, ".notched/claude-code/receipts/attempt-1.receipt.json");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the hook entry prints run context on stdout for a prompt", () => {
  const dir = project();
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const entry = join(here, "..", "src", "hookEntry.ts");
    const tsx = join(here, "..", "..", "..", "..", "node_modules", "tsx", "dist", "cli.mjs");
    const result = spawnSync(process.execPath, [tsx, entry, "--protect", ".env.*"], {
      input: prompt(dir),
      encoding: "utf8",
      env: { ...process.env, CLAUDE_PROJECT_DIR: dir },
    });
    assert.equal(result.status, HOOK_EXIT.proceed, result.stderr);
    assert.match(result.stdout, /^\[Notched\] This prompt is Notched run [0-9a-f-]{36}/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
