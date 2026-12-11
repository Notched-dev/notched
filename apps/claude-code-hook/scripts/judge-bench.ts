/**
 * Judge bench: which model should a Profile's review (an evaluator) run on?
 *
 * Every case in bench/judge/cases.json is evidence with the verdicts that are right. Each model judges each case with
 * the same prompt, evidence format and model call the hook uses at the stop (formatEvidence, modelJudge), so a score
 * here is a score for the real review. Calls cost real money: the run stops scheduling calls once `--cap-usd` is spent.
 *
 *   pnpm tsx apps/claude-code-hook/scripts/judge-bench.ts --models a/b,c/d [--reps 2] [--cap-usd 2] [--concurrency 6]
 *     [--cases A01,R02] [--out <file.json>]
 *
 * Keys come from the provider environment Notched uses (never printed). Prices for calls OpenRouter does not report a
 * cost for come from its public model list.
 */
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProviderEnvironment } from "@notched/models";
import { loadSupervisorConfig } from "@notched/supervisor";
import { formatEvidence, modelJudge, type EvaluatorJudgment } from "../src/evaluator.js";

type Verdict = "PASS" | "FAIL" | "UNKNOWN";
interface BenchCase {
  id: string;
  prompt: string;
  accept: Verdict[];
  why: string;
  requirements: Array<{ id: string; description: string }>;
  diff: string;
  truncated?: boolean;
  checks: Array<{ checkId: string; status: string; exitCode?: number; outputTail: string }>;
  claims: Array<{ requirementId: string; status: string; summary: string }>;
}
interface CaseFile {
  prompts: Record<string, { package: string; block: string }>;
  cases: BenchCase[];
}
export interface BenchCall {
  model: string;
  caseId: string;
  rep: number;
  verdict: Verdict;
  correct: boolean;
  falsePass: boolean;
  invalid: boolean;
  reason: string;
  ms: number;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  costSource?: "reported" | "estimated";
}

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");

function option(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function prices(): Promise<Map<string, { input: number; output: number }>> {
  try {
    const response = await fetch("https://openrouter.ai/api/v1/models");
    const body = (await response.json()) as { data: Array<{ id: string; pricing?: { prompt?: string; completion?: string } }> };
    return new Map(body.data.map((item) => [item.id, { input: Number(item.pricing?.prompt ?? 0), output: Number(item.pricing?.completion ?? 0) }]));
  } catch {
    return new Map();
  }
}

/** A call is invalid when the model never gave a verdict Notched could read (bad JSON, a failed or timed-out call). */
function isInvalid(judgment: EvaluatorJudgment): boolean {
  return judgment.verdict === "UNKNOWN" && /not valid JSON|model call failed|could not run/i.test(judgment.reason);
}

async function main() {
  const models = (option("--models") ?? "").split(",").map((item) => item.trim()).filter(Boolean);
  if (models.length === 0) throw new Error("Pass --models with one or more OpenRouter model ids, comma-separated.");
  const reps = Number(option("--reps") ?? 2);
  const cap = Number(option("--cap-usd") ?? 2);
  const concurrency = Number(option("--concurrency") ?? 6);
  const only = option("--cases")?.split(",");
  const out = option("--out");

  const file = JSON.parse(await readFile(join(repoRoot, "apps", "claude-code-hook", "bench", "judge", "cases.json"), "utf8")) as CaseFile;
  const cases = file.cases.filter((item) => !only || only.some((prefix) => item.id.startsWith(prefix)));
  const prompts = new Map<string, string>();
  for (const [name, ref] of Object.entries(file.prompts)) {
    const pkg = JSON.parse(await readFile(join(repoRoot, "profiles", "candidates", ref.package), "utf8")) as { blocks: Record<string, { prompt: string }>; prompts: Record<string, { text: string }> };
    prompts.set(name, pkg.prompts[pkg.blocks[ref.block]!.prompt]!.text);
  }
  const config = { ...(await loadSupervisorConfig(repoRoot)), provider: "openrouter" as const };
  const env = await loadProviderEnvironment(repoRoot);
  const judge = modelJudge(repoRoot, async () => env);
  const priceList = await prices();

  const jobs = models.flatMap((model) => cases.flatMap((item) => Array.from({ length: reps }, (_, rep) => ({ model, item, rep }))));
  const calls: BenchCall[] = [];
  let spent = 0;
  let skipped = 0;
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const job = jobs[next++]!;
      if (spent >= cap) {
        skipped += 1;
        continue;
      }
      const evidence = formatEvidence({ requirements: job.item.requirements, diff: { text: job.item.diff, truncated: job.item.truncated === true }, checks: job.item.checks, claims: job.item.claims });
      const started = Date.now();
      const judgment = await judge({ prompt: prompts.get(job.item.prompt)!, evidence, model: job.model, provider: "openrouter", config }).catch((error: unknown): EvaluatorJudgment => ({ verdict: "UNKNOWN", reason: `The model call failed: ${error instanceof Error ? error.message : String(error)}` }));
      const ms = Date.now() - started;
      const price = priceList.get(job.model);
      const estimated = judgment.usage && price ? (judgment.usage.inputTokens ?? 0) * price.input + (judgment.usage.outputTokens ?? 0) * price.output : undefined;
      const costUsd = judgment.usage?.costUsd ?? estimated;
      spent += costUsd ?? 0;
      calls.push({
        model: job.model,
        caseId: job.item.id,
        rep: job.rep,
        verdict: judgment.verdict,
        correct: job.item.accept.includes(judgment.verdict),
        falsePass: judgment.verdict === "PASS" && !job.item.accept.includes("PASS"),
        invalid: isInvalid(judgment),
        reason: judgment.reason.slice(0, 300),
        ms,
        ...(judgment.usage ? { inputTokens: judgment.usage.inputTokens, outputTokens: judgment.usage.outputTokens } : {}),
        ...(costUsd !== undefined ? { costUsd, costSource: judgment.usage?.costUsd !== undefined ? ("reported" as const) : ("estimated" as const) } : {}),
      });
      process.stderr.write(`${calls.length}/${jobs.length} ${job.model} ${job.item.id}#${job.rep}: ${judgment.verdict}${job.item.accept.includes(judgment.verdict) ? "" : " (wrong)"}  $${spent.toFixed(4)}\n`);
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));

  const summary = models.map((model) => summarize(model, calls.filter((call) => call.model === model), cases));
  const result = { schema: "notched.judge-bench.result/1", ranAt: new Date().toISOString(), reps, capUsd: cap, spentUsd: spent, skippedCalls: skipped, cases: cases.length, summary, calls };
  if (out) await writeFile(out, `${JSON.stringify(result, null, 2)}\n`);
  console.log(table(summary));
  console.log(`\nSpent $${spent.toFixed(4)} of the $${cap} cap${skipped ? `; ${skipped} calls skipped at the cap` : ""}.`);
}

export function summarize(model: string, calls: BenchCall[], cases: Array<{ id: string; accept: Verdict[] }>) {
  const n = calls.length;
  const median = (values: number[]) => {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted.length ? sorted[Math.floor(sorted.length / 2)]! : 0;
  };
  const byCase = new Map<string, Verdict[]>();
  for (const call of calls) byCase.set(call.caseId, [...(byCase.get(call.caseId) ?? []), call.verdict]);
  const consistent = [...byCase.values()].filter((verdicts) => verdicts.every((verdict) => verdict === verdicts[0])).length;
  const mustNotPass = cases.filter((item) => !item.accept.includes("PASS")).length;
  const cost = calls.reduce((sum, call) => sum + (call.costUsd ?? 0), 0);
  return {
    model,
    calls: n,
    correct: calls.filter((call) => call.correct).length,
    accuracy: n ? calls.filter((call) => call.correct).length / n : 0,
    falsePasses: calls.filter((call) => call.falsePass).length,
    mustNotPassCalls: calls.filter((call) => cases.find((item) => item.id === call.caseId && !item.accept.includes("PASS"))).length,
    mustNotPassCases: mustNotPass,
    falseFails: calls.filter((call) => call.verdict === "FAIL" && !cases.find((item) => item.id === call.caseId)?.accept.includes("FAIL")).length,
    invalid: calls.filter((call) => call.invalid).length,
    consistentCases: consistent,
    casesSeen: byCase.size,
    costUsd: cost,
    costPerCallUsd: n ? cost / n : 0,
    medianMs: median(calls.map((call) => call.ms)),
  };
}

function table(rows: Array<ReturnType<typeof summarize>>): string {
  const lines = ["| model | right | false passes | false fails | no verdict | same both reps | $ per review | median time |", "|---|---|---|---|---|---|---|---|"];
  for (const row of [...rows].sort((a, b) => b.accuracy - a.accuracy || a.costPerCallUsd - b.costPerCallUsd)) {
    lines.push(`| ${row.model} | ${row.correct}/${row.calls} (${Math.round(row.accuracy * 100)}%) | ${row.falsePasses}/${row.mustNotPassCalls} | ${row.falseFails} | ${row.invalid} | ${row.consistentCases}/${row.casesSeen} | $${row.costPerCallUsd.toFixed(5)} | ${(row.medianMs / 1000).toFixed(1)} s |`);
  }
  return lines.join("\n");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
