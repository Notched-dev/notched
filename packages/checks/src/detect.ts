import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CHECK_CONFIG_FILE, loadProjectChecks, validateProjectChecksConfig, CHECK_CONFIG_SCHEMA, type ProjectChecksConfig } from "./config.js";

const DETECTED_TIMEOUT_MS = 600_000;
/** npm's placeholder test script, which always fails. It is not a check. */
const NPM_PLACEHOLDER_TEST = /no test specified/i;

export interface ProjectChecksResolution {
  config: ProjectChecksConfig;
  /** `file`: the project's notched.config.json. `detected`: found by Notched from the project's own files. */
  source: "file" | "detected";
  /** One plain line per check: what it runs and where Notched found it. */
  descriptions: string[];
}

/**
 * The checks Notched runs at the stop. A project's `notched.config.json` always wins (and an invalid one is an error,
 * never silently replaced). Without one, Notched looks for checks the project already defines, so a project needs no
 * setup: `typecheck` and `test` scripts in package.json, `cargo test`, `go test ./...`, and pytest. Returns undefined
 * when it finds none.
 */
export async function resolveProjectChecks(projectRoot: string): Promise<ProjectChecksResolution | undefined> {
  if (existsSync(join(projectRoot, CHECK_CONFIG_FILE))) {
    const config = await loadProjectChecks(projectRoot);
    return { config, source: "file", descriptions: config.checks.map((check) => `${check.id}: ${check.command.join(" ")} (from ${CHECK_CONFIG_FILE})`) };
  }
  return detectProjectChecks(projectRoot);
}

export function detectProjectChecks(projectRoot: string): ProjectChecksResolution | undefined {
  const found: Array<{ id: string; command: string[]; from: string }> = [];
  const scripts = packageScripts(projectRoot);
  if (scripts) {
    const runner = packageRunner(projectRoot);
    for (const name of ["typecheck", "test"]) {
      const script = scripts[name];
      if (typeof script !== "string" || !script.trim()) continue;
      if (name === "test" && NPM_PLACEHOLDER_TEST.test(script)) continue;
      found.push({ id: name, command: [runner, "run", name], from: `the "${name}" script in package.json` });
    }
  }
  if (existsSync(join(projectRoot, "Cargo.toml"))) found.push({ id: "cargo-test", command: ["cargo", "test"], from: "Cargo.toml" });
  if (existsSync(join(projectRoot, "go.mod"))) found.push({ id: "go-test", command: ["go", "test", "./..."], from: "go.mod" });
  if (usesPytest(projectRoot)) found.push({ id: "pytest", command: ["python", "-m", "pytest"], from: "the project's pytest settings" });
  if (found.length === 0) return undefined;
  const validation = validateProjectChecksConfig(
    { schemaVersion: CHECK_CONFIG_SCHEMA, checks: found.map(({ id, command }) => ({ id, command, workingDirectory: ".", timeoutMs: DETECTED_TIMEOUT_MS })) },
    projectRoot,
  );
  if (!validation.config) return undefined;
  return { config: validation.config, source: "detected", descriptions: found.map((item) => `${item.id}: ${item.command.join(" ")} (found in ${item.from})`) };
}

function packageScripts(projectRoot: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(join(projectRoot, "package.json"), "utf8").replace(/^﻿/, ""));
    if (typeof value !== "object" || value === null) return undefined;
    const scripts = (value as { scripts?: unknown }).scripts;
    return typeof scripts === "object" && scripts !== null && !Array.isArray(scripts) ? (scripts as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function packageRunner(projectRoot: string): string {
  if (existsSync(join(projectRoot, "pnpm-lock.yaml"))) return "pnpm";
  if (existsSync(join(projectRoot, "yarn.lock"))) return "yarn";
  if (existsSync(join(projectRoot, "bun.lockb")) || existsSync(join(projectRoot, "bun.lock"))) return "bun";
  return "npm";
}

function usesPytest(projectRoot: string): boolean {
  if (existsSync(join(projectRoot, "pytest.ini"))) return true;
  for (const file of ["pyproject.toml", "setup.cfg", "tox.ini"]) {
    try {
      if (/^\s*\[(?:tool:pytest|tool\.pytest[^\]]*|pytest)\]/m.test(readFileSync(join(projectRoot, file), "utf8"))) return true;
    } catch { /* absent */ }
  }
  return false;
}
