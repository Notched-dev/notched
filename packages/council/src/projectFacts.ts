import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Facts about the project Council plans for, read from files at the project root: which ecosystem and package manager
 * it uses, its package scripts, the checks Notched's Stop gate runs, and the machine's operating system.
 *
 * Council once turned "Yes, reinstall" in a pnpm repository into `pip install .`, because nothing told it what kind of
 * project it was planning for. These facts are sent to the Council provider with the prompt. They hold names and
 * commands only: never file contents, paths outside the project, or anything from `.env` files. A script's command is
 * shown only when it is plain words and project paths (see plainCommand): Council once took `release:installer`, which
 * builds the Windows installer, for the command that reinstalls the tool.
 */
export interface ProjectFactsOptions {
  /** The operating system to report. Default: this machine's. */
  platform?: NodeJS.Platform;
}

/** The longest facts text Council sends; a larger repository is described, not listed. */
export const MAX_PROJECT_FACTS_CHARACTERS = 1_400;
const MAX_SCRIPTS = 14;
// Script names and check commands come from the repository, so only plain names are passed on.
const SAFE_NAME = /^[\w:.@/+-]{1,40}$/;
const MAX_SCRIPT_COMMAND = 60;

export function detectProjectFacts(projectRoot: string, options: ProjectFactsOptions = {}): string | undefined {
  const lines: string[] = [];
  const has = (name: string) => existsSync(join(projectRoot, name));
  let rootFiles: string[] = [];
  try { rootFiles = readdirSync(projectRoot); } catch { return undefined; }

  const pkg = readJson(join(projectRoot, "package.json"));
  if (pkg) {
    const manager = nodePackageManager(pkg, has);
    const workspace = has("pnpm-workspace.yaml") || Array.isArray(pkg.workspaces) || (isRecord(pkg.workspaces) && Array.isArray(pkg.workspaces.packages));
    lines.push(`Node.js${has("tsconfig.json") ? " (TypeScript)" : ""} ${workspace ? "workspace (monorepo)" : "project"}; package manager: ${manager.name}${manager.from ? ` (${manager.from})` : ""}. Use ${manager.name} for installs and scripts, not another ecosystem's tools.`);
    // What the project is, so "reinstall it" can mean the tool this repository builds rather than its dependencies.
    const name = typeof pkg.name === "string" && SAFE_NAME.test(pkg.name) ? pkg.name : undefined;
    const description = typeof pkg.description === "string" ? oneLine(pkg.description, 120) : undefined;
    if (name) lines.push(`This repository is the package '${name}'${description ? `: "${description}"` : ""}.`);
    const scripts = isRecord(pkg.scripts) ? Object.keys(pkg.scripts).filter((name) => SAFE_NAME.test(name)) : [];
    if (scripts.length > 0) {
      const bodies = pkg.scripts as Record<string, unknown>;
      const shown = scripts.slice(0, MAX_SCRIPTS).map((name) => {
        const command = plainCommand(bodies[name]);
        return `${runScript(manager.name, name)}${command ? ` (runs: ${command})` : ""}`;
      });
      lines.push(`package.json scripts: ${shown.join(", ")}${scripts.length > MAX_SCRIPTS ? ` and ${scripts.length - MAX_SCRIPTS} more` : ""}.`);
    }
  }
  // How the project says it is installed and used: "reinstall it" means its own install command, not its dependencies.
  const documented = readmeCommands(projectRoot, rootFiles);
  if (documented.length > 0) lines.push(`The README documents these commands (install and setup first): ${documented.join("; ")}.`);
  const python = pythonTool(has);
  if (python) lines.push(`Python project; ${python}.`);
  for (const [file, text] of [
    ["Cargo.toml", "Rust project (Cargo)."],
    ["go.mod", "Go module (go tool)."],
    ["pom.xml", "Java project (Maven)."],
    ["build.gradle", "JVM project (Gradle)."],
    ["build.gradle.kts", "JVM project (Gradle)."],
    ["Gemfile", "Ruby project (Bundler)."],
    ["composer.json", "PHP project (Composer)."],
    ["deno.json", "Deno project."],
  ] as const) if (has(file)) lines.push(text);
  if (rootFiles.some((name) => /\.(sln|csproj|fsproj)$/i.test(name))) lines.push(".NET project (dotnet).");
  if (lines.length === 0) lines.push("No package manifest found at the project root; the ecosystem is unknown.");

  const checks = gateChecks(projectRoot);
  if (checks.length > 0) lines.push(`Notched's Stop gate runs these checks: ${checks.join("; ")}.`);
  lines.push(`Machine: ${osName(options.platform ?? process.platform)}.`);

  let text = lines.map((line) => `- ${line}`).join("\n");
  if (text.length > MAX_PROJECT_FACTS_CHARACTERS) text = `${text.slice(0, MAX_PROJECT_FACTS_CHARACTERS - 1)}…`;
  return text;
}

function nodePackageManager(pkg: Record<string, unknown>, has: (name: string) => boolean): { name: string; from?: string } {
  const declared = typeof pkg.packageManager === "string" ? /^(pnpm|yarn|npm|bun)@/.exec(pkg.packageManager)?.[1] : undefined;
  if (declared) return { name: declared, from: "packageManager in package.json" };
  for (const [file, name] of [["pnpm-lock.yaml", "pnpm"], ["yarn.lock", "yarn"], ["bun.lock", "bun"], ["bun.lockb", "bun"], ["package-lock.json", "npm"]] as const) {
    if (has(file)) return { name, from: file };
  }
  return { name: "npm", from: "no lockfile; npm assumed" };
}

/**
 * A script's command, when it is short and made only of plain words, flags and relative paths: no environment
 * assignments, quotes, variables, URLs, pipes or chained commands, so nothing like a token or a host can ride along.
 * Anything else is left out, and the script is listed by name only.
 */
export function plainCommand(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const command = value.trim().replace(/\s+/g, " ");
  if (!command || command.length > MAX_SCRIPT_COMMAND) return undefined;
  const words = command.split(" ");
  const plain = (word: string) => /^-{0,2}[A-Za-z0-9][\w.@/+-]*$/.test(word) && !word.includes("..") && !/^[A-Za-z]:/.test(word) && !word.startsWith("/");
  return words.every(plain) ? command : undefined;
}

const MAX_README_COMMANDS = 6;
const README_TOOLS = /^(?:pnpm|npm|npx|yarn|bun|bunx|node|deno|uv|pip|pipx|python|python3|poetry|cargo|go|make|dotnet|mvn|gradle|bundle|composer)$/;

/**
 * Commands the README shows, in code blocks or inline code: only plain ones (see plainCommand) that start with a known
 * tool or the project's own command, the ones under install and setup headings first. Never other README text.
 */
export function readmeCommands(projectRoot: string, rootFiles: readonly string[] = []): string[] {
  const file = rootFiles.find((name) => /^readme(?:\.md)?$/i.test(name)) ?? "README.md";
  let text: string;
  try { text = readFileSync(join(projectRoot, file), "utf8"); } catch { return []; }
  const own = new Set<string>();
  const pkg = readJson(join(projectRoot, "package.json"));
  if (pkg && typeof pkg.name === "string") own.add(pkg.name.replace(/^@[^/]+\//, ""));
  if (pkg && isRecord(pkg.bin)) for (const name of Object.keys(pkg.bin)) own.add(name);
  const found: Array<{ command: string; setup: boolean; order: number }> = [];
  let setup = false;
  let fence = false;
  for (const raw of text.slice(0, 200_000).split(/\r?\n/)) {
    const line = raw.trim();
    if (/^(?:```|~~~)/.test(line)) { fence = !fence; continue; }
    if (!fence && /^#{1,6}\s/.test(line)) { setup = /install|setup|set up|getting started|quick ?start/i.test(line); continue; }
    const candidates = fence ? [line.replace(/^[$>]\s+/, "").replace(/\s+#.*$/, "")] : [...line.matchAll(/`([^`\n]{2,80})`/g)].map((match) => match[1]!);
    for (const candidate of candidates) {
      const command = plainCommand(candidate);
      const tool = command?.split(" ")[0];
      if (!command || !tool || !(README_TOOLS.test(tool) || own.has(tool)) || command.split(" ").length < 2) continue;
      if (!found.some((item) => item.command === command)) found.push({ command, setup, order: found.length });
    }
  }
  return found.sort((a, b) => Number(b.setup) - Number(a.setup) || a.order - b.order).slice(0, MAX_README_COMMANDS).map((item) => item.command);
}

function runScript(manager: string, name: string): string {
  if (manager === "npm") return name === "test" || name === "start" ? `npm ${name}` : `npm run ${name}`;
  return `${manager} ${name}`;
}

function pythonTool(has: (name: string) => boolean): string | undefined {
  if (!["pyproject.toml", "requirements.txt", "setup.py", "setup.cfg", "Pipfile"].some(has)) return undefined;
  if (has("uv.lock")) return "package manager: uv (uv.lock)";
  if (has("poetry.lock")) return "package manager: Poetry (poetry.lock)";
  if (has("Pipfile")) return "package manager: Pipenv (Pipfile)";
  return "package manager: pip";
}

/** The commands of the checks in notched.config.json, as the gate runs them. Unreadable config gives none. */
function gateChecks(projectRoot: string): string[] {
  const config = readJson(join(projectRoot, "notched.config.json"));
  if (!config || !Array.isArray(config.checks)) return [];
  return config.checks
    .map((check) => (isRecord(check) && Array.isArray(check.command) && check.command.every((part) => typeof part === "string" && SAFE_NAME.test(part)) ? (check.command as string[]).join(" ") : undefined))
    .filter((command): command is string => command !== undefined)
    .slice(0, 6);
}

function oneLine(value: string, max: number): string | undefined {
  const text = value.replace(/[\r\n\t"]+/g, " ").replace(/\s+/g, " ").trim();
  if (!text) return undefined;
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function osName(platform: NodeJS.Platform): string {
  if (platform === "win32") return "Windows";
  if (platform === "darwin") return "macOS";
  if (platform === "linux") return "Linux";
  return platform;
}

function readJson(file: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(file, "utf8"));
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
