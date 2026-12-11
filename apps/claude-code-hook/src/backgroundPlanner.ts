/**
 * Council in the background: the prompt hook hands the planning to a process of its own and returns at once, so the
 * agent starts while Council works (about 5 s with three members, a judge and the grounding check). The plan reaches
 * the agent with a later tool result (the adapter's backgroundPlan.ts).
 *
 * The prompt goes to the new process over a pipe, never through a file or its command line, and the hook waits only
 * until that process says it has the job. The process runs the ordinary planner and writes its result with
 * writeBackgroundPlan; it never writes the run record.
 */
import { spawn } from "node:child_process";
import { readStdin, writeBackgroundPlan, type BackgroundPlanResult, type HookOptions, type InterceptedRun, type PlanContext } from "@notched/adapter-claude-code";

export const BACKGROUND_PLAN_FLAG = "--plan-in-background";

/** Everything the background planner needs. The prompt is in memory only. */
export interface BackgroundPlanJob {
  run: InterceptedRun;
  prompt: string;
  context: PlanContext;
}

export type StartBackgroundPlan = (job: BackgroundPlanJob) => Promise<void>;

/** How long the prompt hook waits for the new process to take the job before planning itself instead. */
const START_TIMEOUT_MS = 5_000;

/**
 * Starts this hook again as a detached process (`--plan-in-background`), hands it the job on stdin, and resolves once
 * it answers "ok". Rejects if it cannot start or take the job in time; the caller then plans before the agent starts.
 */
export function startBackgroundPlan(job: BackgroundPlanJob, entry: { execPath?: string; args?: string[] } = {}): Promise<void> {
  const script = process.argv[1];
  const args = entry.args ?? [...process.execArgv, ...(script ? [script] : []), BACKGROUND_PLAN_FLAG];
  return new Promise<void>((resolve, reject) => {
    const child = spawn(entry.execPath ?? process.execPath, args, { detached: true, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    let settled = false;
    let answer = "";
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout?.destroy();
      child.unref();
      if (error) {
        child.kill();
        reject(error);
      } else {
        resolve();
      }
    };
    const timer = setTimeout(() => finish(new Error(`it did not take the job within ${START_TIMEOUT_MS / 1000} s`)), START_TIMEOUT_MS);
    child.on("error", (error) => finish(error));
    child.on("exit", (code) => finish(new Error(`it exited (${code ?? "signal"}) before taking the job`)));
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      answer += chunk;
      if (!answer.includes("\n")) return;
      if (answer.startsWith("ok")) finish();
      else finish(new Error(answer.trim() || "it gave no answer"));
    });
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(JSON.stringify(job));
  });
}

/**
 * The background process: reads the job, answers "ok" so the prompt hook can return, plans with the ordinary planner,
 * and writes the result for the run's next hook event. A planner that throws is recorded as the plan's problem.
 */
export async function runBackgroundPlan(planner: NonNullable<HookOptions["planRun"]>): Promise<void> {
  let job: BackgroundPlanJob;
  try {
    job = JSON.parse(await readStdin()) as BackgroundPlanJob;
    if (typeof job?.prompt !== "string" || typeof job.run?.runId !== "string" || typeof job.context?.stateDir !== "string") throw new Error("malformed job");
  } catch (error) {
    process.stdout.write(`Notched's background planner could not read its job: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
    return;
  }
  // The prompt hook stops listening after this line; nothing else is written to stdout.
  process.stdout.on("error", () => undefined);
  await new Promise<void>((resolve) => process.stdout.write("ok\n", () => resolve()));
  const result = await planned(planner, job);
  await writeBackgroundPlan(job.context.stateDir, job.run.runId, result);
}

async function planned(planner: NonNullable<HookOptions["planRun"]>, job: BackgroundPlanJob): Promise<BackgroundPlanResult> {
  try {
    const plan = await planner(job.run, job.prompt, job.context);
    return { requirements: plan.requirements, contextLines: plan.contextLines ?? [] };
  } catch (error) {
    const reason = (error instanceof Error ? error.message : String(error)).replace(/[.\s]+$/, "");
    return { problem: /^Council did not run:/.test(reason) ? reason : `Requirement planning failed: ${reason}` };
  }
}
