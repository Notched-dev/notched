import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  HOOK_CRASH_SCHEMA,
  HOOK_EXIT,
  cleanCrashMessage,
  describeHookCrashes,
  hookCrashLogPath,
  readHookCrashes,
  recordHookCrash,
  recordHookProcessCrash,
  redactSecrets,
  runHook,
  type HookCrashRecord,
} from "@notched/adapter-claude-code";

const PROMPT = "please refactor the billing module and keep the invoice totals exactly as they are today";
const KEY = "sk-or-v1-0123456789abcdef0123456789abcdef";
const prompt = (dir: string) => JSON.stringify({ session_id: "crash-s", hook_event_name: "UserPromptSubmit", cwd: dir, prompt: PROMPT });
const stop = (dir: string) => JSON.stringify({ session_id: "crash-s", hook_event_name: "Stop", cwd: dir, stop_hook_active: false });

async function withProject(fn: (dir: string, stateDir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "notched-crash-"));
  try {
    await fn(dir, join(dir, ".notched", "claude-code"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function crashes(stateDir: string): HookCrashRecord[] {
  const file = hookCrashLogPath(stateDir);
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as HookCrashRecord);
}

test("a Stop gate that throws is recorded as a crash; the decision is unchanged (UNKNOWN blocks)", () =>
  withProject(async (dir, stateDir) => {
    const runId = (await runHook(prompt(dir), { projectRoot: dir, trackWorkingTree: false })).record!.runId!;
    const result = await runHook(stop(dir), {
      projectRoot: dir,
      trackWorkingTree: false,
      stopGate: async () => {
        throw new TypeError(`cannot read evidence; token=${KEY} (sent ${KEY})`);
      },
    });
    assert.equal(result.exitCode, HOOK_EXIT.block);
    assert.match(result.stderr!, /Notched Gate UNKNOWN/);
    const [record, ...rest] = crashes(stateDir);
    assert.equal(rest.length, 0);
    assert.equal(record!.schema, HOOK_CRASH_SCHEMA);
    assert.equal(record!.stage, "stop-gate");
    assert.equal(record!.event, "Stop");
    assert.equal(record!.sessionId, "crash-s");
    assert.equal(record!.runId, runId);
    assert.equal(record!.error.name, "TypeError");
    assert.match(record!.error.message, /^cannot read evidence; token=\[redacted\]/);
    const text = readFileSync(hookCrashLogPath(stateDir), "utf8");
    assert.equal(text.includes(KEY), false, "no key");
    assert.equal(text.includes("billing module"), false, "no prompt text");
  }));

test("a run-state throw is recorded, prompt text it quotes is replaced, and the prompt still goes through", () =>
  withProject(async (dir, stateDir) => {
    const result = await runHook(prompt(dir), {
      projectRoot: dir,
      trackWorkingTree: false,
      runContext: async (_run, text) => {
        throw new Error(`guidance failed for: ${text.slice(10, 70)}`);
      },
    });
    assert.equal(result.exitCode, HOOK_EXIT.proceed, "unchanged: a prompt is never blocked by a Notched failure without requireRun");
    assert.match(result.stdout!, /\[Notched\] Warning: Notched could not update run state/);
    const [record] = crashes(stateDir);
    assert.equal(record!.stage, "run-state");
    assert.equal(record!.event, "UserPromptSubmit");
    assert.equal(record!.runId, result.record!.runId);
    assert.equal(record!.error.message, "guidance failed for: [hook input]");
  }));

test("a crash of the hook process is recorded from its stdin: event, session, active run, no prompt, no env secret", () =>
  withProject(async (dir, stateDir) => {
    const runId = (await runHook(prompt(dir), { projectRoot: dir, trackWorkingTree: false })).record!.runId!;
    const stdin = JSON.stringify({ session_id: "crash-s", hook_event_name: "PreToolUse", cwd: dir, tool_name: "Write", tool_input: { file_path: "a.ts", content: "export const totals = computeInvoiceTotals(lines);" } });
    const environment = { NOTCHED_HOME: join(dir, "home"), MY_SERVICE_API_KEY: "hunter2-value", PATH: "" };
    await recordHookProcessCrash({ error: new RangeError("bad content export const totals = computeInvoiceTotals(lines); with hunter2-value"), stdin, environment, now: new Date("2026-12-02T10:00:00Z") });
    const [record] = crashes(stateDir);
    assert.deepEqual(record, {
      schema: HOOK_CRASH_SCHEMA,
      at: "2026-12-02T10:00:00.000Z",
      stage: "hook",
      event: "PreToolUse",
      sessionId: "crash-s",
      runId,
      error: { name: "RangeError", message: "bad content [hook input] with [redacted]" },
    });
    assert.ok(existsSync(join(dir, ".notched", ".gitignore")), "the state folder stays out of git");
  }));

test("a process crash with no known project, or in a folder Notched stays out of, writes nothing", () =>
  withProject(async (dir) => {
    const home = join(dir, "home");
    mkdirSync(home);
    await recordHookProcessCrash({ error: new Error("x"), stdin: "not json", environment: { NOTCHED_HOME: home } });
    await recordHookProcessCrash({ error: new Error("x"), stdin: JSON.stringify({ hook_event_name: "Stop", cwd: home }), environment: { NOTCHED_HOME: home } });
    assert.equal(existsSync(join(home, ".notched")), false);
    assert.equal(existsSync(join(dir, ".notched")), false);
  }));

test("a crash log that cannot be written is swallowed and leaves the hook's decision as it was", () =>
  withProject(async (dir, stateDir) => {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, "crashes"), "a file where the crash folder should be");
    await assert.doesNotReject(recordHookCrash(stateDir, { error: new Error("boom"), stage: "hook" }));
    await assert.doesNotReject(recordHookProcessCrash({ error: new Error("boom"), stdin: stop(dir), environment: { NOTCHED_HOME: join(dir, "home") } }));
    // Thrown values that are not errors, or that throw when described, are fine too.
    const hostile = { toString: () => { throw new Error("no"); } };
    await assert.doesNotReject(recordHookCrash(join(dir, "elsewhere"), { error: hostile, stage: "hook" }));
    assert.equal(crashes(join(dir, "elsewhere"))[0]!.error.message, "(the thrown value could not be described)");

    await runHook(prompt(dir), { projectRoot: dir, trackWorkingTree: false });
    const result = await runHook(stop(dir), { projectRoot: dir, trackWorkingTree: false, stopGate: async () => { throw new Error("gate down"); } });
    assert.equal(result.exitCode, HOOK_EXIT.block);
    assert.match(result.stderr!, /The Notched Stop gate itself failed: gate down/);
  }));

test("recent crashes are counted over the last 7 days with the latest one, and described in one sentence", () =>
  withProject(async (_dir, stateDir) => {
    const now = new Date("2026-12-02T12:00:00Z");
    assert.deepEqual(await readHookCrashes(stateDir, { now }), { count: 0, days: 7, path: hookCrashLogPath(stateDir), unreadable: 0 });
    await recordHookCrash(stateDir, { error: new Error("old one"), stage: "hook", now: new Date("2026-11-20T12:00:00Z") });
    await recordHookCrash(stateDir, { error: new Error("first"), stage: "run-state", event: "PreToolUse", now: new Date("2026-11-30T12:00:00Z") });
    await recordHookCrash(stateDir, { error: Object.assign(new Error("second"), { code: "ENOENT" }), stage: "stop-gate", event: "Stop", now: new Date("2026-12-02T11:00:00Z") });
    writeFileSync(hookCrashLogPath(stateDir), `${readFileSync(hookCrashLogPath(stateDir), "utf8")}{"partial`);
    const summary = await readHookCrashes(stateDir, { now });
    assert.equal(summary.count, 2);
    assert.equal(summary.unreadable, 1);
    assert.equal(summary.latest?.error.message, "second");
    assert.equal(summary.latest?.error.code, "ENOENT");
    assert.match(describeHookCrashes(summary)!, /crashed 2 times here in the last 7 days; Claude Code carried on each time.*Latest: 2026-12-02T11:00:00\.000Z \(Stop event, the Stop gate\): Error ENOENT: second\./);
  }));

test("secret-shaped text is redacted and messages are kept short", () => {
  assert.equal(redactSecrets(`Authorization: Bearer abcdefghijklmnop`), "Authorization: [redacted] [redacted]");
  assert.equal(redactSecrets(`failed with ${KEY}`), "failed with [redacted]");
  assert.equal(redactSecrets("OPENROUTER_API_KEY=abc123 rest"), "OPENROUTER_API_KEY=[redacted] rest");
  assert.equal(redactSecrets("ghp_0123456789abcdefghijABCDEFGHIJ0123 and AKIAABCDEFGHIJKLMNOP"), "[redacted] and [redacted]");
  assert.equal(redactSecrets("ENOENT: no such file or directory, open 'C:\\proj\\notched.config.json'"), "ENOENT: no such file or directory, open 'C:\\proj\\notched.config.json'");
  const long = cleanCrashMessage("x ".repeat(1000), [], {});
  assert.ok(long.length <= 300);
  assert.equal(cleanCrashMessage("line one\nline two", [], {}), "line one line two");
});

test("a secret is redacted before the message is shortened, so no piece of it survives the cut", () => {
  // Found in review: a long quoted prompt shrank to "[hook input]" after the cut, pulling a half key into the result.
  const prompt = `please ${"refactor the login form and its tests ".repeat(14)}now`;
  const secret = "Zq9xWv3RtYp8LmN2KjH7GfD4SaQ1WeR6TyU0Io5PaS8DfG3HjK7";
  const environment = { MY_API_KEY: secret };
  const message = `failed for "${prompt}" ${"-".repeat(Math.max(0, 563 - prompt.length - 14))} ${secret} after that`;
  const cleaned = cleanCrashMessage(message, [prompt], environment);
  for (let length = 8; length <= secret.length; length += 1) assert.equal(cleaned.includes(secret.slice(0, length)), false, `${length} characters of the key leaked: ${cleaned}`);
  // A key cut by the redaction limit itself: its piece is dropped with the cut word.
  const huge = `${"word ".repeat(799)}abc${secret}`;
  assert.equal(cleanCrashMessage(huge, [], {}).includes(secret.slice(0, 10)), false);
});
