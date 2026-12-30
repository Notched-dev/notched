import { existsSync, readFileSync, readdirSync, type Dirent } from "node:fs";
import { join } from "node:path";
import { CHECK_CONFIG_FILE, loadProjectChecks, validateProjectChecksConfig, CHECK_CONFIG_SCHEMA, type ProjectChecksConfig } from "./config.js";

const DETECTED_TIMEOUT_MS = 600_000;
/** npm's placeholder test script, which always fails. It is not a check. */
const NPM_PLACEHOLDER_TEST = /no test specified/i;

export interface ProjectChecksResolution {
  config: ProjectChecksConfig;
  /** `file`: the project's notched.config.json. `detected`: found by Notched from the project's own files. */
  source: "file" | "detected";
  /** Detected in folders below the top one: several test setups then stand for the test together. */
  nested?: boolean;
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

interface FoundSetup {
  id: string;
  command: string[];
  from: string;
  /** Relative to the project root, with forward slashes; "." is the top folder. */
  folder: string;
}

export function detectProjectChecks(projectRoot: string): ProjectChecksResolution | undefined {
  let found = setupsIn(projectRoot, ".");
  // A setup in the top folder usually covers the rest; only without one are the folders below looked in.
  const nested = found.length === 0;
  if (nested) {
    walkFolders(projectRoot, (folder) => {
      const here = setupsIn(projectRoot, folder);
      found.push(...here);
      // A folder with its own setup covers what is below it, as the top folder does.
      return here.length === 0;
    });
  }
  if (found.length === 0) return undefined;
  found = withUniqueIds(found);
  const validation = validateProjectChecksConfig(
    { schemaVersion: CHECK_CONFIG_SCHEMA, checks: found.map(({ id, command, folder }) => ({ id, command, workingDirectory: folder, timeoutMs: DETECTED_TIMEOUT_MS })) },
    projectRoot,
  );
  if (!validation.config) return undefined;
  for (const check of validation.config.checks) check.detected = true;
  return {
    config: validation.config,
    source: "detected",
    ...(nested ? { nested: true } : {}),
    descriptions: found.map((item) => `${item.id}: ${item.command.join(" ")}${item.folder === "." ? "" : ` in ${item.folder}`} (found in ${item.from})`),
  };
}

function setupsIn(projectRoot: string, folder: string): FoundSetup[] {
  const dir = join(projectRoot, folder);
  const within = (file: string) => (folder === "." ? file : `${folder}/${file}`);
  const found: FoundSetup[] = [];
  const scripts = packageScripts(dir);
  if (scripts) {
    const runner = packageRunner(dir) === "npm" ? packageRunner(projectRoot) : packageRunner(dir);
    for (const name of ["typecheck", "test"]) {
      const script = scripts[name];
      if (typeof script !== "string" || !script.trim()) continue;
      if (name === "test" && NPM_PLACEHOLDER_TEST.test(script)) continue;
      found.push({ id: name, command: [runner, "run", name], from: `the "${name}" script in ${within("package.json")}`, folder });
    }
  }
  if (existsSync(join(dir, "Cargo.toml"))) found.push({ id: "cargo-test", command: ["cargo", "test"], from: within("Cargo.toml"), folder });
  if (existsSync(join(dir, "go.mod"))) found.push({ id: "go-test", command: ["go", "test", "./..."], from: within("go.mod"), folder });
  if (usesPytest(dir)) found.push({ id: "pytest", command: ["python", "-m", "pytest"], from: folder === "." ? "the project's pytest settings" : `the pytest settings in ${folder}`, folder });
  return found;
}

/** Check ids must be unique: an id found in more than one folder is named after its folder. */
function withUniqueIds(found: FoundSetup[]): FoundSetup[] {
  const count = new Map<string, number>();
  for (const item of found) count.set(item.id, (count.get(item.id) ?? 0) + 1);
  const used = new Set<string>();
  return found.map((item) => {
    const base = count.get(item.id)! > 1 ? `${item.id}-${item.folder.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}` : item.id;
    let id = base;
    for (let extra = 2; used.has(id); extra += 1) id = `${base}-${extra}`;
    used.add(id);
    return { ...item, id };
  });
}

/**
 * Calls `visit` for each folder up to three down, skipping the ones folderHasCode skips, and goes into a folder only
 * when `visit` says to. Bounded, so a very large tree is not walked whole.
 */
function walkFolders(root: string, visit: (folder: string) => boolean, limit = 5_000): void {
  let seen = 0;
  const walk = (folder: string, depth: number): void => {
    let entries: Dirent[];
    try { entries = readdirSync(join(root, folder), { withFileTypes: true }); } catch { return; }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (++seen > limit) return;
      if (!entry.isDirectory() || SKIPPED_FOLDERS.has(entry.name.toLowerCase())) continue;
      const child = folder === "." ? entry.name : `${folder}/${entry.name}`;
      if (visit(child) && depth + 1 < 3) walk(child, depth + 1);
    }
  };
  walk(".", 0);
}

const LOOSE_TEST = /^(?:tests?\.(?:py|js|mjs|cjs|ts|sh|ps1)|test_[^/]*\.py|[^/]*_test\.py)$/i;
/** Godot has no standard test command, so a script named like a test is a loose one, and only in a Godot project. */
const LOOSE_GODOT_TEST = /^(?:tests?|test_[^/]*|[^/]*_tests?)\.gd$/i;

/**
 * Files that look like tests but belong to no setup Notched knows, such as a plain `test.py`. Notched never runs one by
 * itself: a file with that name can do anything.
 */
export function findLooseTests(projectRoot: string, limit = 10): string[] {
  const found: string[] = [];
  const godot = existsSync(join(projectRoot, "project.godot"));
  const look = (folder: string): boolean => {
    let entries: Dirent[];
    try { entries = readdirSync(join(projectRoot, folder), { withFileTypes: true }); } catch { return false; }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isFile() && (LOOSE_TEST.test(entry.name) || (godot && LOOSE_GODOT_TEST.test(entry.name))) && found.length < limit) found.push(folder === "." ? entry.name : `${folder}/${entry.name}`);
    }
    return true;
  };
  look(".");
  walkFolders(projectRoot, look);
  return found;
}

/** What to say when no check of a kind was found: the loose files it may not run, or that there were none. */
export function describeNotFound(projectRoot: string, role: "test" | "typecheck" | "lint" | "build"): string {
  if (role === "test") {
    const loose = findLooseTests(projectRoot);
    if (loose.length > 0) {
      const godotTest = loose.find((file) => file.endsWith(".gd"));
      const example = godotTest
        ? `{"id": "test", "command": ["godot", "--headless", "--path", ".", "--script", "${godotTest}"], "workingDirectory": ".", "timeoutMs": 600000}`
        : `{"id": "test", "command": ["python", "test.py"], "workingDirectory": "${loose[0]!.includes("/") ? loose[0]!.slice(0, loose[0]!.lastIndexOf("/")) : "."}", "timeoutMs": 600000}`;
      return `Notched found these but does not know whether it may run them: ${loose.join(", ")}. Ask the user once whether these are the tests; after a yes, create ${CHECK_CONFIG_FILE} with your Write tool (that is allowed while there is none; a shell command that writes it is blocked) with one check for each, for example {"schemaVersion": "${CHECK_CONFIG_SCHEMA}", "checks": [${example}]}.${godotTest ? " Use the Godot program this project runs with, and the options its README gives for the tests." : ""}`;
    }
    return "Notched found no tests in this folder or three folders down.";
  }
  return `Notched found no ${role === "typecheck" ? "type check" : role} command in this folder or three folders down.`;
}

/**
 * Why a check Notched found could not start (no pytest, dependencies not installed), from its output. Such a check says
 * nothing about the work, so it is UNKNOWN, not a failing test. Undefined when the output does not show that.
 */
export function setupProblem(command: readonly string[], folder: string, projectRoot: string, exitCode: number, output: string): string | undefined {
  if (exitCode === 0) return undefined;
  if (/No module named ['"]?pytest\b/.test(output)) return "pytest is not installed for this python";
  if (/^(?:npm|pnpm|yarn|bun)$/.test(command[0] ?? "") && !existsSync(join(folder, "node_modules")) && !existsSync(join(projectRoot, "node_modules"))
    && /is not recognized as an internal or external command|command not found|: not found|Cannot find (?:module|package)/i.test(output)) {
    return "its dependencies are not installed (there is no node_modules)";
  }
  if (command.includes("pytest") && (exitCode === 2 || exitCode === 4)) {
    const missing = /ModuleNotFoundError: No module named ['"]([A-Za-z_]\w*)/.exec(output)?.[1];
    // A module of the project's own that cannot be imported is a real failure.
    if (missing && !hasModule(projectRoot, missing)) return `the Python module '${missing}' is not installed`;
  }
  return undefined;
}

function hasModule(projectRoot: string, name: string): boolean {
  const here = (folder: string) => existsSync(join(projectRoot, folder, name)) || existsSync(join(projectRoot, folder, `${name}.py`));
  let found = here(".");
  walkFolders(projectRoot, (folder) => {
    found ||= here(folder);
    return !found;
  });
  return found;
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

const CODE_MANIFESTS = new Set(["package.json", "pyproject.toml", "setup.py", "requirements.txt", "cargo.toml", "go.mod", "pom.xml", "build.gradle", "build.gradle.kts", "gemfile", "composer.json", "mix.exs", "deno.json", "makefile", "cmakelists.txt", "project.godot"]);
const CODE_EXTENSIONS = /\.(ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|kt|kts|cs|fs|vb|c|h|cc|cpp|hpp|swift|m|rb|php|scala|ex|exs|dart|lua|r|jl|zig|sh|ps1|sql|vue|svelte|csproj|sln|gd)$/i;
const DOCUMENT = /\.(?:md|markdown|rst|adoc)$/i;

/** Whether every one of these files is written text (Markdown and the like), which no test or type check runs on. None is not "all". */
export function onlyDocuments(files: readonly string[]): boolean {
  return files.length > 0 && files.every((file) => DOCUMENT.test(file));
}

const SKIPPED_FOLDERS = new Set(["node_modules", ".git", ".notched", "dist", "build", "out", ".venv", "venv", "target", "__pycache__"]);

/**
 * Whether a folder holds code: a project file (package.json, pyproject.toml, Cargo.toml, go.mod, ...) or a source
 * file within three folders of the root. Notes, docs, data and config alone are not code. A folder too large to look
 * through quickly counts as code, so a Profile's required checks still apply there.
 */
export function folderHasCode(root: string, limit = 5_000): boolean {
  let seen = 0;
  const walk = (dir: string, depth: number): boolean => {
    let entries: Dirent[];
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return false; }
    for (const entry of entries) {
      if (++seen > limit) return true;
      const name = entry.name.toLowerCase();
      if (entry.isDirectory()) {
        if (depth < 3 && !SKIPPED_FOLDERS.has(name) && walk(join(dir, entry.name), depth + 1)) return true;
      } else if (CODE_MANIFESTS.has(name) || CODE_EXTENSIONS.test(name)) return true;
    }
    return false;
  };
  return walk(root, 0);
}
