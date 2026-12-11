import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { notchedHome } from "@notched/home";
import type { ProviderEnvironment } from "./types.js";

/** The only variables Notched reads for model providers (see registry.ts). Anything else in a .env.local is ignored. */
export const PROVIDER_SETTINGS = [
  "OPENROUTER_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "JEV_API_KEY",
  "JEV_BASE_URL",
  "NOTCHED_CUSTOM_API_KEY",
  "NOTCHED_CUSTOM_BASE_URL",
  "NOTCHED_HOSTED_TOKEN",
  "NOTCHED_HOSTED_URL",
] as const;
const ALLOWED = new Set<string>(PROVIDER_SETTINGS);
const SETTING_LINE = new RegExp(`^\\s*(${PROVIDER_SETTINGS.join("|")})\\s*=\\s*(.*?)\\s*$`);

/** Where a provider setting came from. Never its value. */
export type ProviderSettingSource = "environment" | "project" | "machine" | "missing";
export type ProviderSettingName = (typeof PROVIDER_SETTINGS)[number];

/**
 * Reads only the provider settings needed by this package, at call time. Values are never logged or serialized.
 * Order: the process environment, then the project's `.env.local`, then the one in Notched's per-machine folder
 * (`~/.notched/.env.local`), so a key set up once works in every project.
 */
export async function loadProviderEnvironment(projectRoot?: string, environment: NodeJS.ProcessEnv = process.env): Promise<ProviderEnvironment> {
  return (await collectProviderEnvironment(projectRoot, environment)).values;
}

/** Where each provider setting would be taken from, for `notched doctor` and Desktop. Never returns values. */
export async function describeProviderSettings(projectRoot?: string, environment: NodeJS.ProcessEnv = process.env): Promise<Record<ProviderSettingName, ProviderSettingSource>> {
  const { sources } = await collectProviderEnvironment(projectRoot, environment);
  return Object.fromEntries(PROVIDER_SETTINGS.map((name) => [name, sources[name] ?? "missing"])) as Record<ProviderSettingName, ProviderSettingSource>;
}

async function collectProviderEnvironment(projectRoot: string | undefined, environment: NodeJS.ProcessEnv): Promise<{ values: ProviderEnvironment; sources: Partial<Record<ProviderSettingName, ProviderSettingSource>> }> {
  const values: ProviderEnvironment = {};
  const sources: Partial<Record<ProviderSettingName, ProviderSettingSource>> = {};
  for (const key of ALLOWED) {
    const value = environment[key];
    if (value) {
      values[key as keyof ProviderEnvironment] = value;
      sources[key as ProviderSettingName] = "environment";
    }
  }
  if (!projectRoot) return { values, sources };
  await readEnvFile(resolve(projectRoot, ".env.local"), values, sources, "project", "project .env.local");
  await readEnvFile(join(notchedHome(environment), ".env.local"), values, sources, "machine", "Notched's per-machine .env.local");
  return { values, sources };
}

async function readEnvFile(path: string, result: ProviderEnvironment, sources: Partial<Record<ProviderSettingName, ProviderSettingSource>>, source: ProviderSettingSource, label: string): Promise<void> {
  let contents: string;
  try { contents = await readFile(path, "utf8"); }
  catch (error) {
    if (isMissing(error)) return;
    throw new Error(`Could not load provider settings from ${label}.`);
  }
  for (const line of contents.split(/\r?\n/)) {
    const match = SETTING_LINE.exec(line);
    if (!match) continue;
    const key = match[1] as keyof ProviderEnvironment;
    if (result[key]) continue;
    const raw = match[2]!;
    const value = raw.length >= 2 && ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'")))
      ? raw.slice(1, -1)
      : raw.replace(/\s+#.*$/, "");
    // An empty assignment (OPENROUTER_API_KEY=) is not a key.
    if (!value) continue;
    result[key] = value;
    sources[key as ProviderSettingName] = source;
  }
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
