import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { copyFile, cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const execFileAsync = promisify(execFile);
export const PROFILE_BENCH_TASK_SET = "packages/bench/tasks";
export const PROFILE_BENCH_EDITIONS = ["light", "standard", "strict"] as const;
export type ProfileBenchEdition = typeof PROFILE_BENCH_EDITIONS[number];
export type ProfileBenchTaskKind = "bug-fixing" | "new-feature" | "refactoring" | "adding-tests" | "security-sensitive";
interface TaskManifest { schemaVersion: "notched.profile-bench-task/1"; id: string; kind: ProfileBenchTaskKind; timeLimitSeconds: number; promptFile: string; starterDir: string; referenceDir: string; hiddenTestFile: string }
export interface ProfileBenchTask { manifest: TaskManifest; prompt: string; taskDir: string }
export interface ProfileBenchEstimate { editionIds: string[]; taskIds: string[]; repetitions: number; perRunEstimateUsd: number; perRunLimitUsd: number; totalEstimateUsd: number; totalLimitUsd: number; invocations: number; needsApproval: boolean }

const safeId = /^[a-z][a-z0-9-]{0,79}$/;
const validKinds = new Set<ProfileBenchTaskKind>(["bug-fixing", "new-feature", "refactoring", "adding-tests", "security-sensitive"]);
function safeChild(value: unknown): value is string { return typeof value === "string" && value.length > 0 && !value.startsWith("/") && !/^[a-z]:/i.test(value) && !value.split(/[\\/]/).includes("..") && !value.includes("\0"); }

export async function loadProfileBenchTasks(projectRoot: string, selectedIds?: readonly string[]): Promise<ProfileBenchTask[]> {
  const taskRoot = resolve(projectRoot, PROFILE_BENCH_TASK_SET);
  const index = JSON.parse(await readFile(join(taskRoot, "index.json"), "utf8")) as { schemaVersion?: unknown; tasks?: unknown };
  if (index.schemaVersion !== "notched.profile-bench-task-set/1" || !Array.isArray(index.tasks) || index.tasks.length !== 10 || !index.tasks.every((id) => typeof id === "string" && safeId.test(id)) || new Set(index.tasks).size !== 10) throw new Error("Profile bench task index is invalid; expected the versioned 10-task set.");
  const taskIds = index.tasks as string[];
  const ids: readonly string[] = selectedIds ?? taskIds;
  if (!ids.length || ids.some((id) => !taskIds.includes(id)) || new Set(ids).size !== ids.length) throw new Error("Task selection must use unique IDs from the task index.");
  const result: ProfileBenchTask[] = [];
  for (const id of ids) {
    const taskDir = join(taskRoot, id);
    const manifest = JSON.parse(await readFile(join(taskDir, "manifest.json"), "utf8")) as TaskManifest;
    if (manifest.schemaVersion !== "notched.profile-bench-task/1" || manifest.id !== id || !validKinds.has(manifest.kind) || !Number.isInteger(manifest.timeLimitSeconds) || manifest.timeLimitSeconds < 30 || manifest.timeLimitSeconds > 900 || !safeChild(manifest.promptFile) || !safeChild(manifest.starterDir) || !safeChild(manifest.referenceDir) || !safeChild(manifest.hiddenTestFile)) throw new Error(`Invalid task manifest: ${id}.`);
    const prompt = await readFile(join(taskDir, manifest.promptFile), "utf8");
    if (!prompt.trim()) throw new Error(`Task prompt is empty: ${id}.`);
    await readFile(join(taskDir, manifest.hiddenTestFile));
    result.push({ manifest, prompt, taskDir });
  }
  return result;
}

export async function verifyProfileBenchTasks(projectRoot: string, selectedIds?: readonly string[]): Promise<{ total: number; referencePassed: number; starterFailed: number; checks: Array<{ taskId: string; reference: "PASS" | "FAIL"; starter: "PASS" | "FAIL"; detail?: string }> }> {
  const tasks = await loadProfileBenchTasks(projectRoot, selectedIds);
  const checks: Array<{ taskId: string; reference: "PASS" | "FAIL"; starter: "PASS" | "FAIL"; detail?: string }> = [];
  for (const task of tasks) {
    const run = async (dirName: string): Promise<{ passed: boolean; detail?: string }> => {
      const scratch = await mkdtemp(join(tmpdir(), "notched-profile-bench-"));
      try {
        const work = join(scratch, "project");
        await cp(join(task.taskDir, dirName), work, { recursive: true });
        // Keep the oracle outside the task checkout while an agent works. It is copied only after the run ends.
        const hidden = join(work, ".notched-hidden-acceptance.cjs");
        await copyFile(join(task.taskDir, task.manifest.hiddenTestFile), hidden);
        const env = { ...process.env };
        // Node's test runner sets this variable; leaving it in subprocesses can make `node --test` skip child tests.
        delete env.NODE_TEST_CONTEXT;
        await execFileAsync(process.execPath, [hidden, work], { cwd: work, env, timeout: 10_000, windowsHide: true, maxBuffer: 1_000_000 });
        return { passed: true };
      } catch (error) {
        const e = error as Error & { stderr?: string; stdout?: string };
        return { passed: false, detail: `${e.stderr ?? ""}${e.stdout ?? ""}`.slice(-800) || e.message };
      } finally { await rm(scratch, { recursive: true, force: true }); }
    };
    const reference = await run(task.manifest.referenceDir);
    const starter = await run(task.manifest.starterDir);
    checks.push({ taskId: task.manifest.id, reference: reference.passed ? "PASS" : "FAIL", starter: starter.passed ? "PASS" : "FAIL", ...(!reference.passed ? { detail: `Reference failed: ${reference.detail ?? "unknown"}` } : starter.passed ? { detail: "Starter unexpectedly passes hidden tests." } : {}) });
  }
  return { total: checks.length, referencePassed: checks.filter((c) => c.reference === "PASS").length, starterFailed: checks.filter((c) => c.starter === "FAIL").length, checks };
}

export function estimateProfileBench(input: { editionIds: readonly string[]; taskIds: readonly string[]; repetitions: number; perRunEstimateUsd: number; perRunLimitUsd: number; totalLimitUsd: number }): ProfileBenchEstimate {
  if (!input.editionIds.length || new Set(input.editionIds).size !== input.editionIds.length || input.editionIds.some((id) => !/^[a-z0-9][a-z0-9._/-]*(?:@[0-9]+\.[0-9]+)?$/i.test(id))) throw new Error("Editions must be unique edition IDs, optionally pinned to an exact MAJOR.MINOR version.");
  if (!input.taskIds.length || input.repetitions < 1 || input.repetitions > 10 || !Number.isInteger(input.repetitions)) throw new Error("Choose tasks and from 1 to 10 repetitions.");
  if (new Set(input.taskIds).size !== input.taskIds.length) throw new Error("Task IDs must be unique.");
  for (const [label, value] of [["per-run estimate", input.perRunEstimateUsd], ["per-run limit", input.perRunLimitUsd], ["total limit", input.totalLimitUsd]] as const) if (!Number.isFinite(value) || value <= 0) throw new Error(`${label} must be a positive USD amount.`);
  if (input.perRunEstimateUsd > input.perRunLimitUsd) throw new Error("The estimated cost for a single run exceeds its per-run limit.");
  const invocations = input.editionIds.length * input.taskIds.length * input.repetitions;
  const totalEstimateUsd = Number((invocations * input.perRunEstimateUsd).toFixed(4));
  if (totalEstimateUsd > input.totalLimitUsd) throw new Error(`Estimated total $${totalEstimateUsd.toFixed(4)} exceeds the total budget $${input.totalLimitUsd.toFixed(4)}; no runs may start.`);
  return { editionIds: [...input.editionIds], taskIds: [...input.taskIds], repetitions: input.repetitions, perRunEstimateUsd: input.perRunEstimateUsd, perRunLimitUsd: input.perRunLimitUsd, totalEstimateUsd, totalLimitUsd: input.totalLimitUsd, invocations, needsApproval: invocations > 6 };
}
