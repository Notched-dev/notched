import { readFile } from "node:fs/promises";
import { findConfigFile } from "@notched/home";
import { describeProviderSettings, isProviderId, PROVIDERS, type ProviderId, type ProviderSettingName, type ProviderSettingSource } from "@notched/models";

/** One provider Notched's model settings name here, who uses it, and where its key (or address) was found. */
export interface ProviderKeyUse {
  provider: ProviderId;
  name: string;
  /** The setting that makes it usable: the key, or the address for a provider whose key is optional. */
  variable: ProviderSettingName;
  users: string[];
  /** Only the quick check (triage) uses it; Council plans without it. */
  optional: boolean;
  source: ProviderSettingSource | "plugin";
}

/**
 * Which providers the Council and Supervisor settings here name (any provider in the registry, not only OpenRouter),
 * and whether each one's key was found: in the environment, a `.env.local`, or the Claude Code plugin's settings
 * (`pluginVariables`, names only). Without settings files, nothing is listed. Values are never read into the result.
 */
export async function providerKeysInUse(projectRoot: string, environment: NodeJS.ProcessEnv = process.env, pluginVariables: readonly string[] = []): Promise<ProviderKeyUse[]> {
  const uses = new Map<ProviderId, { users: Set<string>; required: boolean }>();
  const add = (provider: unknown, who: string, required: boolean) => {
    if (!isProviderId(provider)) return;
    const use = uses.get(provider) ?? { users: new Set<string>(), required: false };
    use.users.add(who);
    use.required ||= required;
    uses.set(provider, use);
  };
  const council = await readJson(findConfigFile(projectRoot, "notched.council.json", environment)?.path);
  if (record(council)) {
    for (const member of Array.isArray(council.members) ? council.members : []) if (record(member)) add(member.provider, "Council", true);
    const triage = council.triage;
    if (record(triage)) {
      if (Array.isArray(triage.models)) for (const item of triage.models) if (record(item)) add(item.provider, "Council's quick check", false);
      for (const id of ["jev", "openrouter"]) if (record(triage[id])) add(id, "Council's quick check", false);
    }
  }
  const supervisor = await readJson(findConfigFile(projectRoot, "notched.supervisor.json", environment)?.path);
  if (record(supervisor)) add(supervisor.provider, "Supervisor", true);

  const sources = await describeProviderSettings(projectRoot, environment);
  return [...uses].map(([provider, use]) => {
    const info = PROVIDERS[provider];
    const variable = (info.keyRequired ? info.keyVariable : info.extraVariables[0] ?? info.keyVariable) as ProviderSettingName;
    // The hook fills a variable from the plugin only when the environment does not set it already.
    const source = sources[variable] !== "environment" && pluginVariables.includes(variable) ? "plugin" : sources[variable] ?? "missing";
    return { provider, name: info.name, variable, users: [...use.users], optional: !use.required, source };
  });
}

async function readJson(path: string | undefined): Promise<unknown> {
  if (!path) return undefined;
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return undefined;
  }
}

function record(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
