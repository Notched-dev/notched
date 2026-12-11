import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { summarize, type BenchCall } from "../scripts/judge-bench.js";

const here = dirname(fileURLToPath(import.meta.url));

test("judge bench scoring: a PASS where PASS is wrong is a false pass; an unsure verdict is not; reps are compared", () => {
  const cases = [
    { id: "good", accept: ["PASS" as const] },
    { id: "bad", accept: ["FAIL" as const] },
    { id: "unclear", accept: ["UNKNOWN" as const] },
  ];
  const call = (caseId: string, verdict: BenchCall["verdict"], rep: number, extra: Partial<BenchCall> = {}): BenchCall => {
    const accept = cases.find((item) => item.id === caseId)!.accept as BenchCall["verdict"][];
    return { model: "m", caseId, rep, verdict, correct: accept.includes(verdict), falsePass: verdict === "PASS" && !accept.includes("PASS"), invalid: false, reason: "", ms: 1000 * (rep + 1), costUsd: 0.001, ...extra };
  };
  const calls = [call("good", "PASS", 0), call("good", "FAIL", 1), call("bad", "PASS", 0), call("bad", "FAIL", 1), call("unclear", "UNKNOWN", 0), call("unclear", "UNKNOWN", 1, { invalid: true })];
  const row = summarize("m", calls, cases);
  assert.deepEqual(
    { calls: row.calls, correct: row.correct, falsePasses: row.falsePasses, mustNotPassCalls: row.mustNotPassCalls, falseFails: row.falseFails, invalid: row.invalid, consistent: row.consistentCases },
    { calls: 6, correct: 4, falsePasses: 1, mustNotPassCalls: 4, falseFails: 1, invalid: 1, consistent: 1 },
  );
  assert.equal(row.costUsd.toFixed(3), "0.006");
});

test("every judge bench case is well formed: a known prompt, right verdicts, and evidence", () => {
  const file = JSON.parse(readFileSync(resolve(here, "..", "bench", "judge", "cases.json"), "utf8"));
  const ids = new Set<string>();
  for (const item of file.cases) {
    assert.ok(!ids.has(item.id), `${item.id} is unique`);
    ids.add(item.id);
    assert.ok(file.prompts[item.prompt], `${item.id} names a known prompt`);
    assert.ok(item.accept.length > 0 && item.accept.every((verdict: string) => ["PASS", "FAIL", "UNKNOWN"].includes(verdict)), item.id);
    assert.ok(item.requirements.length > 0 && item.claims.length > 0 && typeof item.diff === "string", item.id);
  }
  for (const ref of Object.values(file.prompts) as Array<{ package: string; block: string }>) {
    const pkg = JSON.parse(readFileSync(join(here, "..", "..", "..", "profiles", "stand-ins", ref.package), "utf8"));
    assert.equal(pkg.blocks[ref.block]?.type, "evaluator", `${ref.package} has the evaluator block ${ref.block}`);
  }
  assert.ok(file.cases.some((item: { accept: string[] }) => !item.accept.includes("PASS")) && file.cases.some((item: { accept: string[] }) => item.accept[0] === "PASS"), "cases cover both ways a judge can be wrong");
});
