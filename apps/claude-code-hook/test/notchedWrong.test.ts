import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { REPORT_SCHEMA, mistakesPath, readMistakes, recordMistakes, runHook, setMistakeState } from "@notched/adapter-claude-code";
import { createCoreStopGate } from "../src/gate.js";

// "Notched was wrong here": entries in the agent's report are kept in Notched's home folder and change nothing.
const KEY = "sk-or-v1-0123456789abcdef0123456789abcdef";
const entry = { part: "to-do", about: "no-web", did: "Invented a rule against web searches.", shouldHave: "Only held the agent to what the user asked." };

async function withProject(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "notched-wrong-"));
  const before = process.env["NOTCHED_HOME"];
  process.env["NOTCHED_HOME"] = join(dir, "home");
  try {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { test: "node -e \"process.exit(0)\"" } }));
    await fn(dir);
  } finally {
    if (before === undefined) delete process.env["NOTCHED_HOME"];
    else process.env["NOTCHED_HOME"] = before;
    rmSync(dir, { recursive: true, force: true });
  }
}

const hook = (dir: string, event: string, extra: Record<string, unknown> = {}, session = "s") =>
  JSON.stringify({ session_id: session, hook_event_name: event, cwd: dir, ...extra });

/** One prompt, then a stop with the given report extras. `write` also records the report write as the agent's tool call. */
async function run(dir: string, session: string, options: { wrong?: unknown; write?: boolean; todos?: boolean } = {}) {
  const gate = createCoreStopGate({});
  const settings = { projectRoot: dir, trackWorkingTree: false, stopGate: gate, ...(options.todos ? { planRun: async () => ({ requirements: [{ id: "a", description: "Do a." }] }) } : {}) };
  const runId = (await runHook(hook(dir, "UserPromptSubmit", { prompt: "do a" }, session), settings)).record!.runId!;
  if (options.wrong !== undefined || options.todos) {
    const reports = join(dir, ".notched", "claude-code", "reports");
    mkdirSync(reports, { recursive: true });
    const results = options.todos ? [{ requirementId: "a", status: "FAIL", summary: "Not done." }] : [];
    const file = join(reports, `${runId}.json`);
    writeFileSync(file, JSON.stringify({ schema: REPORT_SCHEMA, runId, results, ...(options.wrong === undefined ? {} : { notchedWrong: options.wrong }) }));
    if (options.write) await runHook(hook(dir, "PostToolUse", { tool_name: "Write", tool_input: { file_path: file } }, session), settings);
  }
  const stop = await runHook(hook(dir, "Stop", { stop_hook_active: false }, session), settings);
  return { runId, stop, settings };
}

const receiptsText = (dir: string) => {
  const receipts = join(dir, ".notched", "claude-code", "receipts");
  return existsSync(receipts) ? readdirSync(receipts).map((name) => readFileSync(join(receipts, name), "utf8")).join("\n") : "";
};

test("an entry is in the list after the stop, with the project and run, and in no receipt", () =>
  withProject(async (dir) => {
    const { runId } = await run(dir, "s", { wrong: [{ ...entry, did: `Printed ${KEY} in a message.` }], todos: true });
    const [recorded, ...rest] = await readMistakes();
    assert.equal(rest.length, 0);
    assert.equal(recorded!.runId, runId);
    assert.equal(recorded!.project.toLowerCase(), dir.toLowerCase());
    assert.equal(recorded!.state, "open");
    assert.equal(recorded!.by, "agent");
    assert.equal(recorded!.did.includes(KEY), false, "key-shaped text is redacted");
    assert.equal(receiptsText(dir).includes("shouldHave"), false);
    assert.equal(receiptsText(dir).includes(entry.shouldHave), false);
  }));

test("an entry changes no verdict, block or result", () =>
  withProject(async (dir) => {
    const shape = async (session: string, options: Parameters<typeof run>[2]) => {
      const { stop, settings } = await run(dir, session, options);
      const state = JSON.parse(readFileSync(join(dir, ".notched", "claude-code", "sessions", `${session}.json`), "utf8")) as { runIds: string[] };
      const record = JSON.parse(readFileSync(join(dir, ".notched", "claude-code", "runs", `${state.runIds.at(-1)}.json`), "utf8")) as { status: string; gate?: { blocks: number; lastVerdict: string } };
      assert.ok(settings);
      return { exit: stop.exitCode, verdict: stop.record?.gateVerdict, status: record.status, blocks: record.gate?.blocks };
    };
    assert.deepEqual(await shape("with-todo", { todos: true, wrong: [entry] }), await shape("without-todo", { todos: true }));
    // A run without to-dos that changed nothing: writing the report must not turn it into a checked run.
    assert.deepEqual(await shape("wrote", { wrong: [entry], write: true }), await shape("quiet", {}));
  }));

test("an invalid entry is named and dropped, and the rest of the report counts", () =>
  withProject(async (dir) => {
    const { stop } = await run(dir, "s", { wrong: [{ part: "nonsense", did: "x", shouldHave: "y" }, { ...entry, did: "d".repeat(501) }, entry], todos: true });
    assert.equal((await readMistakes()).length, 1);
    const said = `${stop.stderr ?? ""}${stop.stdout ?? ""}`;
    assert.match(said, /notchedWrong\[0\] part must be one of/);
    assert.match(said, /notchedWrong\[1\] did is longer than 500/);
    assert.match(said, /Requirement 'a' is FAIL/, "the report's results are still read");
  }));

test("a second stop adds an entry once, and a run keeps at most ten", () =>
  withProject(async (dir) => {
    const { runId, settings } = await run(dir, "s", { wrong: [entry], todos: true });
    await runHook(hook(dir, "Stop", { stop_hook_active: true }), settings);
    assert.equal((await readMistakes()).length, 1);
    const many = Array.from({ length: 14 }, (_, index) => ({ ...entry, did: `mistake ${index}` }));
    const stateDir = join(dir, ".notched", "claude-code");
    writeFileSync(join(stateDir, "reports", `${runId}.json`), JSON.stringify({ schema: REPORT_SCHEMA, runId, results: [], notchedWrong: many }));
    const result = await recordMistakes({ stateDir, projectRoot: dir, runId, notchedVersion: "0.1.0" });
    assert.equal((await readMistakes()).length, 10);
    assert.match(result.dropped.join(" "), /at most 10/);
  }));

test("sessions stopping at the same time both keep their entries, and an entry can be confirmed or rejected", () =>
  withProject(async (dir) => {
    await Promise.all(["one", "two", "three", "four"].map((session) => run(dir, session, { wrong: [{ ...entry, did: `by ${session}` }], todos: true })));
    const all = await readMistakes();
    assert.equal(all.length, 4);
    assert.equal(await setMistakeState(all[0]!.id, "confirmed"), true);
    assert.equal(await setMistakeState(all[1]!.id, "rejected"), true);
    assert.equal(await setMistakeState("nope", "confirmed"), false);
    assert.deepEqual((await readMistakes()).map((item) => item.state).sort(), ["confirmed", "open", "open", "rejected"]);
    assert.ok(mistakesPath().startsWith(join(dir, "home")));
  }));

test("the agent is told before any check fails not to special-case tests", async () => {
  const { requirementContextLines } = await import("@notched/adapter-claude-code");
  for (const mode of ["required", "advisory"] as const) {
    const said = requirementContextLines("run-1", [{ id: "a", description: "Do a.", checkMethod: "look" } as never], undefined, mode).join("\n");
    assert.match(said, /Do not special-case tests to make them pass\./);
  }
});
