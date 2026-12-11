import { hostname, platform, release, tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";

const root = process.cwd();
const sampleCount = 20;
const tsx = resolve(root, "node_modules/tsx/dist/cli.mjs");
const sourceEntry = resolve(root, "apps/claude-code-hook/src/main.ts");
const builtEntry = resolve(root, "apps/claude-code-hook/dist/hook.mjs");
const phase = process.argv[2];
if (phase !== "before" && phase !== "after") throw new Error("Usage: pnpm bench:hooks before|after");
if (phase === "after") {
  const check = spawnSync(process.execPath, [resolve(root, "scripts/check-hook-build.mjs")], { cwd: root, encoding: "utf8", windowsHide: true });
  if (check.status !== 0) throw new Error(check.stderr || "Hook bundle freshness check failed.");
}

const results = await measure(phase);
if (process.env.NOTCHED_HOOK_BENCH_JSON) {
  const existing = JSON.parse(await readFile(process.env.NOTCHED_HOOK_BENCH_JSON, "utf8"));
  existing[phase] = results;
  await writeFile(process.env.NOTCHED_HOOK_BENCH_JSON, `${JSON.stringify(existing, null, 2)}\n`);
} else {
  process.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
}

async function measure(which) {
  const scratch = mkdtempSync(join(tmpdir(), `notched-hook-bench-${which}-`));
  const project = join(scratch, "project");
  const notchedHome = join(scratch, "notched-home");
  mkdirSync(project);
  mkdirSync(notchedHome);
  const entry = which === "before" ? sourceEntry : builtEntry;
  const prefix = which === "before" ? [tsx, entry] : [entry];
  const env = { ...process.env, NOTCHED_HOME: notchedHome, OPENROUTER_API_KEY: "", JEV_API_KEY: "" };
  const cases = [
    ["SessionStart", { hook_event_name: "SessionStart" }],
    ["UserPromptSubmit-no-council", { hook_event_name: "UserPromptSubmit", prompt: "benchmark prompt" }],
    ["PreToolUse-Edit", { hook_event_name: "PreToolUse", tool_name: "Edit", tool_input: { file_path: join(project, "src/example.ts"), old_string: "before", new_string: "after" } }],
    ["PreToolUse-Bash", { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "git status --short" } }],
    ["PostToolUse", { hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "git status --short" } }],
  ];
  const measurements = {};
  try {
    for (const [name, event] of cases) measurements[name] = await sample(event, name);
    const stopSamples = [];
    for (let index = 0; index < sampleCount; index++) {
      const sessionId = `bench-stop-${index}`;
      invoke({ session_id: sessionId, hook_event_name: "UserPromptSubmit", cwd: project, prompt: "benchmark stop" }, prefix, env, project);
      stopSamples.push(invoke({ session_id: sessionId, hook_event_name: "Stop", cwd: project }, prefix, env, project));
    }
    measurements["Stop-no-changes"] = summarize(stopSamples);
    return {
      node: process.version,
      machine: { hostname: hostname(), platform: platform(), release: release(), arch: process.arch },
      entry: which === "before" ? "tsx apps/claude-code-hook/src/main.ts --machine" : "node apps/claude-code-hook/dist/hook.mjs --machine",
      council: "off; empty isolated Notched home; provider keys masked",
      samplesPerEvent: sampleCount,
      events: measurements,
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }

  async function sample(event, name) {
    const values = [];
    for (let index = 0; index < sampleCount; index++) {
      const sessionId = `bench-${name}-${index}`;
      values.push(invoke({ session_id: sessionId, cwd: project, ...event }, prefix, env, project));
    }
    return summarize(values);
  }
}

function invoke(event, prefix, env, cwd) {
  const args = [...prefix, "--machine"];
  const input = JSON.stringify(event);
  const start = performance.now();
  const result = spawnSync(process.execPath, args, { cwd, input, encoding: "utf8", env, windowsHide: true, timeout: 10_000 });
  const durationMs = performance.now() - start;
  if (result.error || result.status !== 0) throw new Error(`Hook benchmark invocation failed: ${result.error?.message ?? result.stderr ?? `exit ${result.status}`}`);
  return durationMs;
}

function summarize(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const percentile = (fraction) => sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)];
  return { p50Ms: round(percentile(0.5)), p95Ms: round(percentile(0.95)), minMs: round(sorted[0]), maxMs: round(sorted.at(-1)), samples: sorted.length };
}

function round(value) { return Number(value.toFixed(2)); }
