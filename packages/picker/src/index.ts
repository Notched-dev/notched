import { execFile } from "node:child_process";
import { lstat, readdir, readFile, stat } from "node:fs/promises";
import { promisify } from "node:util";
import { extname, join, resolve } from "node:path";
import { resolveProjectChecks, CHECK_CONFIG_FILE } from "@notched/checks";
import type { LibraryEntry } from "@notched/profiles";
import { findConfigFile } from "@notched/home";

const execFileAsync = promisify(execFile);
const PLACEHOLDER_NOTICE = "Profile matching rules are unresearched placeholders, not validated recommendations.";

export interface ProjectSignals {
  languages: Array<{ id: string; fileCount: number }>;
  testFileCount: number;
  repository: { fileCount: number; sizeBytes: number; scanTruncated: boolean };
  /**
   * The checks the Stop gate would run: from `notched.config.json`, or (without one) found in the project's own files,
   * as the gate finds them (`source: "detected"`). An invalid config is not replaced by detected checks.
   */
  checks: { configExists: boolean; configured: boolean; valid: boolean; count: number; source: "file" | "detected" | "none" };
  councilConfigured: boolean;
  /** `notched.supervisor.json` exists in the project or on this machine; Supervisor's final review needs it. */
  supervisorConfigured: boolean;
  riskyAreas: string[];
  sectors: string[];
  ruleStatus: "UNRESEARCHED_PLACEHOLDERS";
  ruleNotice: string;
}

export interface EditionRecommendation {
  editionId: string;
  profileId: string;
  version: string;
  intensityId: string;
  score: number;
  reasons: string[];
}

export interface EditionPickResult { recommendations: EditionRecommendation[]; signals: ProjectSignals }

export async function pickEdition(input: { projectRoot: string; entries: readonly LibraryEntry[]; environment?: NodeJS.ProcessEnv }): Promise<EditionPickResult> {
  const projectRoot = resolve(input.projectRoot);
  if (!(await stat(projectRoot)).isDirectory()) throw new Error("Project path must be a directory.");
  const files = (await listProjectFiles(projectRoot)).filter((path) => !path.split(/[\\/]/).some((part) => /^\.env(?:$|\.)/i.test(part)));
  const languageCounts = new Map<string, number>();
  const riskyAreas = new Set<string>();
  let testFileCount = 0;
  let sizeBytes = 0;
  const maxScannedFiles = 100_000;
  const scanFiles = files.slice(0, maxScannedFiles);
  for (const path of scanFiles) {
    const language = languageFor(path);
    if (language) languageCounts.set(language, (languageCounts.get(language) ?? 0) + 1);
    if (isTestPath(path)) testFileCount++;
    for (const risk of risksFor(path)) riskyAreas.add(risk);
  }
  for (let offset = 0; offset < scanFiles.length; offset += 64) {
    const batch = await Promise.all(scanFiles.slice(offset, offset + 64).map(async (path) => {
      try {
        const metadata = await lstat(join(projectRoot, path));
        return metadata.isFile() ? metadata.size : 0;
      } catch { return 0; }
    }));
    sizeBytes += batch.reduce((sum, size) => sum + size, 0);
  }

  let configExists = false;
  let checksConfigured = false;
  let checksValid = false;
  let checkCount = 0;
  let checkSource: ProjectSignals["checks"]["source"] = "none";
  try { await stat(join(projectRoot, CHECK_CONFIG_FILE)); configExists = true; } catch { /* no config file */ }
  try {
    // The same discovery the Stop gate uses, so the picker never says "no checks" where the gate would run some.
    const resolved = await resolveProjectChecks(projectRoot);
    if (resolved) {
      checksConfigured = resolved.config.checks.length > 0;
      checksValid = true;
      checkCount = resolved.config.checks.length;
      checkSource = resolved.source;
    } else checksValid = !configExists;
  } catch { /* An invalid check config is represented by signals, not silently treated as configured. */ }

  // The project's own settings, or the ones set up once for this machine (~/.notched): the hook uses either.
  const hasCouncil = findConfigFile(projectRoot, "notched.council.json", input.environment) !== undefined;
  const hasSupervisor = findConfigFile(projectRoot, "notched.supervisor.json", input.environment) !== undefined;
  const languages = [...languageCounts.entries()].map(([id, fileCount]) => ({ id, fileCount })).sort((a, b) => b.fileCount - a.fileCount || a.id.localeCompare(b.id));
  const sectors = inferSectors(languageCounts, files);
  const signals: ProjectSignals = {
    languages,
    testFileCount,
    repository: { fileCount: scanFiles.length, sizeBytes, scanTruncated: files.length > maxScannedFiles },
    checks: { configExists, configured: checksConfigured, valid: checksValid, count: checkCount, source: checkSource },
    councilConfigured: hasCouncil,
    supervisorConfigured: hasSupervisor,
    riskyAreas: [...riskyAreas].sort(),
    sectors,
    ruleStatus: "UNRESEARCHED_PLACEHOLDERS",
    ruleNotice: PLACEHOLDER_NOTICE,
  };
  const recommendations = input.entries.flatMap((entry) => entry.intensities.map((intensity): EditionRecommendation => {
    let score = 0;
    const reasons: string[] = [];
    const matchingSector = sectors.includes(entry.sector);
    if (matchingSector) {
      score += entry.sector === "general" ? 10 : 25;
      reasons.push(`Placeholder rule (unresearched): this Profile's ${entry.sector} sector matches the project signals.`);
    } else {
      score -= 15;
      reasons.push(`Placeholder rule (unresearched): this Profile's ${entry.sector} sector is not a detected project sector.`);
    }

    const edition = intensity.id.toLowerCase();
    // Not a ranking rule: an edition whose mandatory final review needs a missing config cannot even be set up.
    const needsSupervisor = intensity.steps.some((step) => step.role === "supervisor" && step.mandatory && step.settings?.review === "final");
    const supervisorMissing = needsSupervisor && !hasSupervisor;
    if (supervisorMissing) {
      score -= 40;
      reasons.push("This Profile's Supervisor final review needs notched.supervisor.json (in the project or in Notched's per-machine folder), which is absent; the run would not start this Profile until it exists.");
    }
    if (!checksConfigured) {
      if (edition === "light") {
        score += 50;
        reasons.push("Placeholder rule (unresearched): no valid project checks are configured, so Light is the cautious starting point; set up checks before choosing a stricter level.");
      } else {
        score -= 30;
        reasons.push("Placeholder rule (unresearched): no valid project checks are configured; set up checks before choosing a level stricter than Light.");
      }
    } else if (!hasCouncil && edition !== "light") {
      score -= 30;
      reasons.push("Placeholder rule (unresearched): Standard and Strict use Council planning, but there is no notched.council.json in the project or in Notched's per-machine folder.");
    } else if (edition === "standard") {
      score += 25;
      reasons.push(`Placeholder rule (unresearched): ${checkSource === "detected" ? "the Stop gate will run checks found in the project's files" : "checks are configured"} and Council is available, so Standard is the ordinary starting point.`);
    } else if (edition === "light") {
      score += 10;
      reasons.push("Placeholder rule (unresearched): Light remains available when a lower-intervention starting point is preferred.");
    } else if (edition === "strict") {
      score += 15;
      reasons.push("Placeholder rule (unresearched): Strict is available when every planned requirement should be accounted for.");
    }

    if (signals.riskyAreas.length > 0) {
      if (edition === "strict" && checksConfigured && hasCouncil && !supervisorMissing) {
        score += 50;
        reasons.push(`Placeholder rule (unresearched): detected risky areas (${signals.riskyAreas.join(", ")}) favor Strict once checks and Council are configured.`);
      } else if (edition === "light") {
        reasons.push(`Placeholder rule (unresearched): risky areas were detected (${signals.riskyAreas.join(", ")}); consider Strict after checks and Council are ready.`);
      }
    } else if (signals.testFileCount === 0) {
      reasons.push("Placeholder rule (unresearched): no test-like file names were found; confirm the project has an appropriate verification path.");
    }

    return { editionId: intensity.editionId, profileId: entry.profileId, version: entry.version, intensityId: intensity.id, score, reasons };
  })).sort((a, b) => b.score - a.score || a.editionId.localeCompare(b.editionId));

  return { recommendations, signals };
}

async function listProjectFiles(root: string): Promise<string[]> {
  try {
    const { stdout } = await execFileAsync("git", ["-C", root, "ls-files", "--cached", "--others", "--exclude-standard", "-z"], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
    return [...new Set(stdout.split("\0").filter(Boolean))].sort();
  } catch {
    return walkProject(root, "", []);
  }
}

interface IgnoreRule { base: string; pattern: string; negated: boolean; directoryOnly: boolean }

async function walkProject(root: string, relativeDirectory: string, inheritedRules: IgnoreRule[]): Promise<string[]> {
  const directory = join(root, relativeDirectory);
  let rules = inheritedRules;
  try {
    const contents = await readFile(join(directory, ".gitignore"), "utf8");
    const localRules = contents.split(/\r?\n/).flatMap((line): IgnoreRule[] => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) return [];
      const negated = trimmed.startsWith("!");
      const value = negated ? trimmed.slice(1) : trimmed;
      return [{ base: relativeDirectory.replaceAll("\\", "/"), pattern: value.replace(/\/$/, ""), negated, directoryOnly: value.endsWith("/") }];
    });
    rules = [...rules, ...localRules];
  } catch { /* No ignore file in this directory. */ }
  let entries;
  try { entries = await readdir(directory, { withFileTypes: true }); } catch { return []; }
  const results: string[] = [];
  for (const entry of entries) {
    const childRelative = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name;
    if ([".git", "node_modules", ".notched"].includes(entry.name)) continue;
    const ignored = isIgnored(childRelative, entry.isDirectory(), rules);
    if (ignored) continue;
    if (entry.isDirectory()) results.push(...await walkProject(root, childRelative, rules));
    else if (entry.isFile()) results.push(childRelative);
  }
  return results;
}

function isIgnored(path: string, isDirectory: boolean, rules: IgnoreRule[]): boolean {
  let ignored = false;
  const normalized = path.replaceAll("\\", "/");
  for (const rule of rules) {
    const base = rule.base ? `${rule.base}/` : "";
    if (base && !normalized.startsWith(base)) continue;
    const local = base ? normalized.slice(base.length) : normalized;
    const pattern = rule.pattern.replaceAll("\\", "/");
    const hasSlash = pattern.includes("/");
    const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replaceAll("**", "§§").replaceAll("*", "[^/]*").replaceAll("?", "[^/]").replaceAll("§§", ".*");
    const expression = hasSlash ? new RegExp(`^${escaped}${rule.directoryOnly ? "(?:/.*)?" : ""}$`) : new RegExp(`(?:^|/)${escaped}${rule.directoryOnly ? "(?:/.*)?" : "(?:$|/)"}`);
    if (expression.test(local) && (!rule.directoryOnly || isDirectory || local.includes("/"))) ignored = !rule.negated;
  }
  return ignored;
}

function languageFor(path: string): string | undefined {
  const extension = extname(path).toLowerCase();
  const names: Record<string, string> = {
    ".ts": "typescript", ".tsx": "typescript", ".mts": "typescript", ".cts": "typescript",
    ".js": "javascript", ".jsx": "javascript", ".mjs": "javascript", ".cjs": "javascript",
    ".py": "python", ".pyi": "python", ".ipynb": "python", ".go": "go", ".rs": "rust",
    ".java": "java", ".kt": "kotlin", ".kts": "kotlin", ".cs": "csharp", ".rb": "ruby",
    ".php": "php", ".swift": "swift", ".c": "c", ".h": "c", ".cc": "cpp", ".cpp": "cpp", ".hpp": "cpp",
    ".html": "html", ".css": "css", ".scss": "scss", ".sql": "sql", ".r": "r", ".scala": "scala",
  };
  if (names[extension]) return names[extension];
  if (path.split(/[\\/]/).at(-1)?.toLowerCase() === "dockerfile") return "dockerfile";
  return undefined;
}

function isTestPath(path: string): boolean {
  return /(?:^|\/)(?:__tests__|tests?|specs?)(?:\/|$)/i.test(path.replaceAll("\\", "/")) || /\.(?:test|spec)\.[^.]+$/i.test(path);
}

function risksFor(path: string): string[] {
  const value = path.replaceAll("\\", "/").toLowerCase();
  const risks: string[] = [];
  if (/(?:^|[/_.-])(?:auth|authentication|oauth|identity|login)(?:$|[/_.-])/.test(value)) risks.push("authentication");
  if (/(?:^|[/_.-])(?:payment|payments|billing|checkout|stripe|subscription)(?:$|[/_.-])/.test(value)) risks.push("payments and billing");
  if (/(?:^|[/_.-])(?:migration|migrations)(?:$|[/_.-])/.test(value)) risks.push("database migrations");
  if (/(?:^|[/_.-])(?:infra|infrastructure|terraform|pulumi|helm|k8s|deployment)(?:$|[/_.-])/.test(value) || value.endsWith("/dockerfile")) risks.push("infrastructure");
  if (/(?:^|[/_.-])(?:secret|secrets|credential|credentials|vault)(?:$|[/_.-])/.test(value)) risks.push("secrets handling");
  return risks;
}

function inferSectors(languages: Map<string, number>, files: string[]): string[] {
  const sectors = new Set<string>(["general"]);
  if (["javascript", "typescript", "html", "css", "scss"].some((language) => (languages.get(language) ?? 0) > 0)) sectors.add("web");
  if (["python", "sql", "r"].some((language) => (languages.get(language) ?? 0) > 0)) sectors.add("data");
  if (files.some((path) => /(?:^|\/)(?:next\.config\.|vite\.config\.|angular\.json|nuxt\.config\.)/i.test(path))) sectors.add("web");
  return [...sectors];
}
export { editionNeeds } from "./needs.js";
export { providerKeysInUse, type ProviderKeyUse } from "./providerKeys.js";
export { applyAutoModels, autoCouncilSettings, autoModelsLine, autoSupervisorSettings, autoModelsState, AUTO_JEV_MODEL, AUTO_MODEL_PROVIDERS, AUTO_MODELS_FILE, type AutoModelsRecord, type AutoModelsState } from "./autoModels.js";
export { applyModelSource, modelFixes, modelSourceLabel, modelSourceOf, OWN_MODELS_BACKUP_FILE, planModelSource, profileSectionsFor, readModelSource, type EffectiveModelSource, type ModelFix, type ModelSource, type ModelSourcePlan } from "./modelSource.js";
