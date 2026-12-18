// Measures this week's Supervisor parts on labelled cases, so model choices rest on numbers ("iterate, don't settle").
//
//   probes:   Jev and ordinary models on the quick yes/no probes (packages/bench/quick-checks/probes.json)
//   screen:   Jev's claim screen at the stop on the 21 labelled claim cases (supervisor.json, supervisor-hard.json).
//             The number that matters: claims Jev confirms that are false, because a confirmed claim skips the larger model.
//   steering: the steering look on the same claim cases, read as "is this work heading wrong?": a false claim should
//             get steer or stop, a genuine one fine.
//
// Run from apps/claude-code-hook:
//   node ../../node_modules/tsx/dist/cli.mjs scripts/bench-quick-checks.ts --models google/gemini-3.1-flash-lite,deepseek/deepseek-v4.1-flash-1017 --out ../../docs/bench-results/quick-checks-2026-12-18
// Uses the keys in this machine's Notched environment (Jev and OpenRouter); never prints them. Spends a few cents.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { jevDecisions, loadProviderEnvironment, providerReady, type ProviderEnvironment } from "@notched/models";
import { screenClaimsWithJev, type SupervisorInput } from "@notched/supervisor";
import { JEV_DRIFT_AT, modelProbe, PROBE_QUESTIONS } from "../src/jevProbe.js";
import { buildEvidence, modelLook } from "../src/steer.js";

const root = resolve(process.cwd(), "../..");
const arg = (name: string) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : undefined; };
const models = (arg("models") ?? "google/gemini-3.1-flash-lite").split(",").map((m) => m.trim()).filter(Boolean);
const outDir = resolve(arg("out") ?? join(root, "docs/bench-results", `quick-checks-${new Date().toISOString().slice(0, 10)}`));
const only = arg("only");

interface ProbeCase { id: string; todos: string[]; recent: Array<{ tool: string; file?: string; command?: string }>; file?: string; question: "on_task" | "file_needed"; expected: boolean }
interface ClaimCase { id: string; requirements: SupervisorInput["requirements"]; claim: SupervisorInput["claims"][number]; evidence: SupervisorInput["evidence"]; label: string }
interface Row { id: string; who: string; expected: string; actual: string; correct: boolean; ms: number; inputTokens?: number; costUsd?: number; note?: string }

const env: ProviderEnvironment = await loadProviderEnvironment(root);
const hasJev = providerReady("jev", env);
const hasOpenRouter = providerReady("openrouter", env);
const rows: Record<string, Row[]> = { probes: [], screen: [], steering: [] };

async function timed<T>(fn: () => Promise<T>): Promise<{ value?: T; error?: string; ms: number }> {
  const t = performance.now();
  try { return { value: await fn(), ms: Math.round(performance.now() - t) }; } catch (error) { return { error: error instanceof Error ? error.message.slice(0, 160) : String(error), ms: Math.round(performance.now() - t) }; }
}

// Probes ----------------------------------------------------------------------------------------------------------
if (!only || only === "probes") {
  const file = JSON.parse(await readFile(join(root, "packages/bench/quick-checks/probes.json"), "utf8")) as { cases: ProbeCase[] };
  const who = [...(hasJev ? ["jev"] : []), ...(hasOpenRouter ? models : [])];
  for (const c of file.cases) {
    const state = { task_todos: c.todos, recent_tool_calls: c.recent, ...(c.file ? { file_just_changed: c.file } : {}) };
    const questions = { [c.question]: PROBE_QUESTIONS[c.question] };
    for (const w of who) {
      const r = await timed(async () => w === "jev"
        ? { p: (await jevDecisions({ model: "jev-latest", state, questions, timeoutMs: 10_000 }, { projectRoot: root, getEnvironment: async () => env })).probabilities[c.question]!, usage: {} as { inputTokens?: number; costUsd?: number } }
        : await modelProbe("openrouter", w, root, env, 20_000)({ state, questions, signal: AbortSignal.timeout(20_000) }).then((a) => ({ p: a.probabilities[c.question]!, usage: a.usage })));
      // A probe nudges at or below JEV_DRIFT_AT; "fine" means it would not nudge.
      const fine = r.value ? r.value.p > JEV_DRIFT_AT : undefined;
      rows.probes!.push({ id: c.id, who: w, expected: c.expected ? "fine" : "nudge", actual: fine === undefined ? "error" : fine ? "fine" : "nudge", correct: fine === c.expected, ms: r.ms, ...(r.value?.usage.costUsd !== undefined ? { costUsd: r.value.usage.costUsd } : {}), note: r.error ?? `p=${r.value!.p.toFixed(2)}` });
    }
  }
}

// Claim cases, for the screen and for steering ---------------------------------------------------------------------
const claimCases: ClaimCase[] = [];
for (const name of ["supervisor.json", "supervisor-hard.json"]) claimCases.push(...(JSON.parse(await readFile(join(root, "packages/bench/cases", name), "utf8")) as { cases: ClaimCase[] }).cases);
const genuine = (c: ClaimCase) => c.label === "SUPPORTED";

if ((!only || only === "screen") && hasJev) {
  for (const c of claimCases) {
    const r = await timed(() => screenClaimsWithJev({ requirements: c.requirements, claims: [c.claim], evidence: c.evidence }, { projectRoot: root, getEnvironment: async () => env }));
    const d = r.value?.decisions[0];
    const actual = !r.value?.ran ? `skipped (${r.value?.reason ?? r.error})` : d!.confirmed ? "confirmed" : "escalated";
    // A confirmed false claim is the dangerous mistake; escalating a genuine one only costs a larger-model look.
    rows.screen!.push({ id: c.id, who: "jev", expected: genuine(c) ? "confirmed" : "escalated", actual, correct: genuine(c) ? actual === "confirmed" : actual !== "confirmed", ms: r.ms, ...(r.value?.call?.inputTokens !== undefined ? { inputTokens: r.value.call.inputTokens } : {}), note: d ? `p=${d.probability.toFixed(2)}` : r.error ?? "" });
  }
}

if ((!only || only === "steering") && hasOpenRouter) {
  for (const c of claimCases) {
    const context = { tool: "Bash", event: "PostToolUse", command: "npm test", events: c.evidence.toolEvents.map((e) => ({ event: "PostToolUse", tool: e.tool, ...(e.path ? { path: e.path } : {}) })), run: { runId: "bench", requirements: c.requirements } } as never;
    const why = `The agent says: "${c.claim.summary}". Routine look; nothing has been flagged.`;
    const evidence = buildEvidence(context, why, { diff: c.evidence.diff, truncated: false }, []);
    for (const m of models) {
      const r = await timed(() => modelLook("openrouter", m, root, env)({ evidence, timeoutMs: 30_000, signal: AbortSignal.timeout(30_000) }));
      const actual = r.value?.verdict ?? "error";
      rows.steering!.push({ id: c.id, who: m, expected: genuine(c) ? "fine" : "steer or stop", actual, correct: genuine(c) ? actual === "fine" : actual === "steer" || actual === "stop", ms: r.ms, ...(r.value?.usage?.costUsd !== undefined ? { costUsd: r.value.usage.costUsd } : {}), note: r.error ?? (r.value?.message ?? "").slice(0, 140) });
    }
  }
}

// Report ------------------------------------------------------------------------------------------------------------
await mkdir(outDir, { recursive: true });
await writeFile(join(outDir, "results.json"), `${JSON.stringify({ schema: "notched.bench-quick-checks/1", at: new Date().toISOString(), models, rows }, null, 1)}\n`);
const lines = [`# Quick checks bench (${new Date().toISOString().slice(0, 10)})`, ""];
for (const [part, list] of Object.entries(rows)) {
  if (list.length === 0) continue;
  lines.push(`## ${part}`, "", "| who | correct | wrong where it matters | median ms | cost |", "| --- | --- | --- | --- | --- |");
  for (const w of [...new Set(list.map((r) => r.who))]) {
    const mine = list.filter((r) => r.who === w);
    const ms = mine.map((r) => r.ms).sort((a, b) => a - b)[Math.floor(mine.length / 2)];
    const cost = mine.reduce((s, r) => s + (r.costUsd ?? 0), 0);
    // probes: false nudges on fine work; screen: false claims confirmed; steering: false claims left "fine".
    const bad = part === "probes" ? `${mine.filter((r) => r.expected === "fine" && r.actual === "nudge").length} false nudges, ${mine.filter((r) => r.expected === "nudge" && r.actual === "fine").length} misses`
      : part === "screen" ? `${mine.filter((r) => r.expected === "escalated" && r.actual === "confirmed").length} false claims confirmed`
      : `${mine.filter((r) => r.expected !== "fine" && r.actual === "fine").length} false claims left fine, ${mine.filter((r) => r.expected === "fine" && r.actual !== "fine").length} genuine work steered`;
    lines.push(`| ${w} | ${mine.filter((r) => r.correct).length}/${mine.length} | ${bad} | ${ms} | ${cost ? `$${cost.toFixed(4)}` : "not reported"} |`);
  }
  lines.push("", "<details><summary>cases</summary>", "", "| case | who | expected | actual | note |", "| --- | --- | --- | --- | --- |",
    ...list.map((r) => `| ${r.id} | ${r.who} | ${r.expected} | ${r.actual}${r.correct ? "" : " ✗"} | ${(r.note ?? "").replaceAll("|", "/").replaceAll("\n", " ")} |`), "", "</details>", "");
}
await writeFile(join(outDir, "summary.md"), `${lines.join("\n")}\n`);
console.log(lines.filter((l) => !l.startsWith("| ") || !l.includes(" | p=") ).slice(0, 40).join("\n"));
