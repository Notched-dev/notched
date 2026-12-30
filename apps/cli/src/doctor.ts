import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { readModelSource } from "@notched/picker";
import { findLooseTests, resolveProjectChecks } from "@notched/checks";
import { readFile, readdir } from "node:fs/promises";
import { councilModelKinds, councilTriageModels, validateCouncilConfig } from "@notched/council";
import { applySupervisorProfileSettings, supervisorModelFor, validateSupervisorConfig, type SupervisorConfig } from "@notched/supervisor";
import { findConfigFile, isNonProjectFolder, notchedHome, readProfileSettings } from "@notched/home";
import { describeProviderSettings, loadProviderEnvironment, PROVIDERS, type ProviderEnvironment, type ProviderId, type ProviderSettingSource } from "@notched/models";
import { compileProfileEdition, listLibrary, readEditionChoice, type FlowGraph } from "@notched/profiles";
import { askInstalledHookEditions, cannotRunLine, canSeeChanges, describeHookCrashes, notchedInstallStatus, readHookCrashes } from "@notched/adapter-claude-code";
import { inCommandWording } from "./installRoot.js";

/**
 * `notched doctor`: what Notched will do in a project, and why, in plain lines. It reads the same files the hook
 * reads. It never prints a key, only where a key was found.
 */
export interface DoctorLine {
  /** ok: works as set up. warn: works, but with a gap the user may want to close. problem: something will not run. */
  level: "ok" | "warn" | "problem";
  text: string;
}

/**
 * `notched install` does not update the Claude Code plugin, so its slash commands can fall behind. Names the commands
 * this Notched has that the installed plugin lacks; undefined when there is no plugin or nothing to compare with.
 */
async function outdatedPlugin(environment: NodeJS.ProcessEnv): Promise<DoctorLine | undefined> {
  const names = async (folder: string) => (await readdir(folder)).filter((name) => name.endsWith(".md")).map((name) => name.slice(0, -3));
  try {
    const config = environment.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
    const installed = JSON.parse(await readFile(join(config, "plugins", "installed_plugins.json"), "utf8")) as { plugins?: Record<string, Array<{ installPath?: string }>> };
    const path = installed.plugins?.["notched@notched"]?.[0]?.installPath;
    if (!path) return undefined;
    const have = new Set(await names(join(path, "commands")));
    const missing = (await names(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "scripts", "release", "plugin", "commands"))).filter((name) => !have.has(name));
    if (missing.length === 0) return undefined;
    return { level: "warn", text: `The installed Claude Code plugin is out of date: it has no ${missing.map((name) => `/notched:${name}`).join(", ")}. Run \`pnpm release:plugin\`, then \`claude plugin marketplace update notched\` and \`claude plugin update notched@notched\`, and restart Claude Code.` };
  } catch {
    return undefined;
  }
}

export async function diagnose(projectRoot: string, environment: NodeJS.ProcessEnv = process.env): Promise<DoctorLine[]> {
  const lines: DoctorLine[] = [];
  if (isNonProjectFolder(projectRoot, environment)) {
    lines.push({ level: "warn", text: "Folder: this is your home folder, a drive root, or Notched's own folder, so Notched installed for the machine stays out here. Open your agent in a project folder." });
  }

  const install = await notchedInstallStatus(projectRoot, environment);
  if (install.machine !== "none" && install.projectHasOwnHooks) {
    lines.push({ level: "warn", text: "Hooks: installed for this machine, but this project has its own Notched hooks. Those decide here and the machine hooks step aside. Remove the project's Notched entries to use the machine setup." });
  } else if (install.machine === "current") {
    lines.push({ level: "ok", text: "Hooks: installed for this machine; they run in this project." });
  } else if (install.machine === "outdated") {
    lines.push({ level: "warn", text: inCommandWording("Hooks: installed for this machine by an older version. Run `pnpm notched install --yes` again to update them.") });
  } else if (install.projectHasOwnHooks) {
    lines.push({ level: "ok", text: "Hooks: this project has its own Notched hooks (the older per-project install)." });
  } else {
    lines.push({ level: "problem", text: inCommandWording("Hooks: not installed, so Notched does not run here. Run `pnpm notched install` to see the change, then `--yes` to apply it.") });
  }
  if (install.projectHooksMissFailures) {
    lines.push({ level: "warn", text: "Hooks: this project's own Notched hooks predate failed-call support (no PostToolUseFailure hook), so Notched does not see commands that fail here, such as a failing test run repeated. Remove the project's Notched entries to use the machine setup, or add the hook." });
  }
  // Hook crashes never stop Claude Code (no onFailure "block"), so they are shown here instead. A warning, not a
  // problem: the hooks still run.
  const crashes = describeHookCrashes(await readHookCrashes(join(projectRoot, ".notched", "claude-code")));
  if (crashes) lines.push({ level: "warn", text: `Hook crashes: ${crashes}` });

  const keys = await describeProviderSettings(projectRoot, environment);
  const where: Record<ProviderSettingSource, string> = {
    environment: "set in the environment",
    project: "found in this project's .env.local",
    machine: `found in ${join(notchedHome(environment), ".env.local")}`,
    missing: "missing",
  };
  // One line per provider the settings here use, saying who needs it. Without settings, Notched's defaults use OpenRouter.
  const machineKeys = join(notchedHome(environment), ".env.local");
  const used = await providersInUse(projectRoot, environment);
  if (used.size === 0) used.set("openrouter", new Set(["Council", "Supervisor"]));
  const triage = await triageProviders(projectRoot, environment);
  const source = await readModelSource(projectRoot, { environment });
  if (source.source !== "none") lines.push({ level: "ok", text: inCommandWording(`Models run on: ${source.label} (${source.decidedBy === "project" ? "this project's own settings files" : "this machine's settings; switch with `pnpm notched models use own|hosted`"}).`) });
  const hostedFix = source.fixes.find((fix) => fix.kind === "hosted");
  for (const [provider, users] of used) {
    if (provider === "hosted") {
      const who = [...users].join(", ");
      const tokenFound = (keys["NOTCHED_HOSTED_TOKEN" as keyof typeof keys] ?? "missing") !== "missing";
      if (!hostedFix && tokenFound) lines.push({ level: "ok", text: `Notched Hosted account (${who}): connected.` });
      else if (!hostedFix) lines.push({ level: "ok", text: `Notched Hosted account (${who}): not connected (optional: the quick check uses the next model).` });
      else lines.push({ level: "warn", text: `Notched Hosted account (${who}): not connected, so ${hostedFix.users.join(" and ")} cannot run. Sign in in Notched Desktop (Account, Sign in with notched.dev), or make a token on notched.dev (Account) and add ${hostedFix.variables.map((name) => `${name}=...`).join(" and ")} to ${machineKeys}.` });
      continue;
    }
    const variable = PROVIDERS[provider].keyRequired ? PROVIDERS[provider].keyVariable : PROVIDERS[provider].extraVariables[0] ?? PROVIDERS[provider].keyVariable;
    const source = keys[variable as keyof typeof keys] ?? "missing";
    const who = [...users].join(", ");
    const what = PROVIDERS[provider].keyRequired ? "key" : "address";
    if (source !== "missing") {
      lines.push({ level: "ok", text: `${PROVIDERS[provider].name} ${what} (${who}): ${where[source]}.` });
      continue;
    }
    const onlyTriage = users.size === 1 && users.has("Council's quick check");
    const otherTriageReady = onlyTriage && triage.some((item) => item !== provider && keys[(PROVIDERS[item].keyRequired ? PROVIDERS[item].keyVariable : PROVIDERS[item].extraVariables[0] ?? PROVIDERS[item].keyVariable) as keyof typeof keys] !== "missing");
    // A quick-check provider with another one after it is optional even before that one has its key: a new user is told
    // what it adds, not that something is wrong.
    const fallbacks = triage.filter((item) => item !== provider).map((item) => PROVIDERS[item].name);
    lines.push(onlyTriage
      ? { level: otherTriageReady || fallbacks.length > 0 ? "ok" : "warn", text: `${PROVIDERS[provider].name} ${what} (${who}): missing${otherTriageReady ? " (optional: the next quick-check model answers)" : fallbacks.length > 0 ? ` (optional: without it the quick check uses ${fallbacks.join(", then ")}; to add it, ${variable}=... in ${machineKeys})` : `; add ${variable}=... to ${machineKeys}`}.` }
      : { level: "warn", text: `${PROVIDERS[provider].name} ${what} (${who}): missing, so ${[...users].filter((user) => !(user === "Council's quick check" && users.has("Council"))).join(" and ")} cannot run. Add ${variable}=... to ${machineKeys}.` });
  }

  for (const [label, file] of [["Council settings", "notched.council.json"], ["Supervisor settings", "notched.supervisor.json"]] as const) {
    const found = findConfigFile(projectRoot, file, environment);
    lines.push(found
      ? { level: "ok", text: `${label}: ${found.source === "project" ? "this project's" : "this machine's"} ${file}.` }
      : { level: "warn", text: `${label}: none (no ${file} in the project or in ${notchedHome(environment)}).` });
  }

  // Where text leaves this machine, stated plainly: a project's prompts and diffs go to these providers.
  for (const line of await outboundData(projectRoot, environment)) lines.push({ level: "ok", text: line });
  const kinds = await modelKindsLine(projectRoot, environment);
  if (kinds) lines.push(kinds);

  const choice = await readEditionChoice(projectRoot, environment);
  if (choice.state === "none") {
    lines.push({ level: "warn", text: inCommandWording("Profile: none chosen, here or as this machine's default; the hook's own flags decide. Run `pnpm notched use <profile> --yes` or `pnpm notched install --yes`.") });
  } else if (choice.state === "invalid") {
    lines.push({ level: "problem", text: `Profile: the choice in ${choice.where} is invalid (${choice.errors.join(" ")}); runs fall back to checks only.` });
  } else {
    const library = await listLibrary();
    const { profileId, version, intensityId } = choice.selection;
    const entry = library.all.find((item) => item.profileId === profileId && item.version === version);
    const edition = entry?.intensities.find((item) => item.id === intensityId);
    if (!edition) {
      lines.push({ level: "problem", text: `Profile: ${profileId}@${version} '${intensityId}' from ${choice.where} is not in the library.` });
    } else {
      const name = `Profile: ${edition.editionName} (${edition.editionId}), from ${choice.where}`;
      // Whether it runs is the installed hook's own answer, since that is what runs in this project.
      const hook = await askInstalledHookEditions({ projectRoot }, environment);
      const check = hook.state === "ok" ? hook.editions.find((item) => item.profileId === profileId && item.version === version && item.editionId === intensityId) : undefined;
      if (hook.state !== "ok") lines.push({ level: hook.state === "not-installed" ? "warn" : "problem", text: `${name}. ${hook.message}` });
      else if (!check) lines.push({ level: "problem", text: `${name}. ${cannotRunLine(hook, profileId, version, intensityId)}` });
      else if (!check.runs) lines.push({ level: "problem", text: `${name}. ${cannotRunLine(hook, profileId, version, intensityId)} Runs here fall back to the project's checks.` });
      else {
        lines.push({ level: "ok", text: `${name}; Claude Code's hook runs it here.` });
        // The Profile's own models (set on its page in Desktop), layered over this machine's settings when it runs.
        let own: Awaited<ReturnType<typeof readProfileSettings>>;
        try {
          own = await readProfileSettings(profileId, environment);
          if (own) lines.push({ level: "ok", text: `Profile: has its own models (${own.path}), used over this machine's settings; a project's own settings file still wins.` });
        } catch (error) {
          lines.push({ level: "problem", text: `Profile: its own models can't be used, so its Council and Supervisor steps will not start: ${error instanceof Error ? error.message : String(error)}` });
        }
        // Which model each of its model steps will use here: the Profile's choice, mapped through these settings.
        const supervisor = await readSupervisor(projectRoot, environment, own?.supervisor);
        if (supervisor) for (const text of editionModelLines(compileProfileEdition(entry!.package, intensityId), supervisor, await loadProviderEnvironment(projectRoot, environment))) lines.push({ level: "ok", text });
        for (const note of check.notes ?? []) lines.push({ level: "warn", text: `Profile: ${note}` });
      }
    }
  }

  try {
    const checks = await resolveProjectChecks(projectRoot);
    lines.push(checks
      ? { level: "ok", text: `Checks at the stop: ${checks.descriptions.join("; ")}.` }
      : { level: "warn", text: "Checks at the stop: none found (no notched.config.json, and no test or typecheck setup in this folder or three folders down). Notched cannot check the work until there is one." });
    const loose = checks?.source === "file" || checks?.config.checks.some((check) => check.id.includes("test")) ? [] : findLooseTests(projectRoot);
    if (loose.length > 0) lines.push({ level: "warn", text: `Notched found these but does not know whether it may run them: ${loose.join(", ")}. If they are the tests, add them to notched.config.json.` });
  } catch (error) {
    lines.push({ level: "problem", text: `Checks at the stop: ${error instanceof Error ? error.message : String(error)}` });
  }
  if (!(await canSeeChanges(projectRoot))) {
    lines.push({ level: "warn", text: "Changes: Notched cannot see which files change here. Git does not cover this folder, and it holds too many files to watch one by one, so a model that reviews the work has nothing to look at. Start your agent in the folder that is a git repository, or make this one a repository." });
  }
  const plugin = await outdatedPlugin(environment);
  if (plugin) lines.push(plugin);
  return lines;
}

/** The providers Council's members, Council's quick check, and Supervisor use here, with who uses each. */
async function providersInUse(projectRoot: string, environment: NodeJS.ProcessEnv): Promise<Map<ProviderId, Set<string>>> {
  const used = new Map<ProviderId, Set<string>>();
  const add = (provider: ProviderId, who: string) => used.set(provider, (used.get(provider) ?? new Set()).add(who));
  const council = await readCouncil(projectRoot, environment);
  for (const member of council?.members ?? []) add(member.provider, "Council");
  for (const provider of await triageProviders(projectRoot, environment)) add(provider, "Council's quick check");
  const supervisor = findConfigFile(projectRoot, "notched.supervisor.json", environment);
  if (supervisor) {
    try {
      const parsed = validateSupervisorConfig(JSON.parse(await readFile(supervisor.path, "utf8")));
      if (parsed.config) add(parsed.config.provider, "Supervisor");
    } catch {
      // Reported by the settings lines.
    }
  }
  return used;
}

async function readCouncil(projectRoot: string, environment: NodeJS.ProcessEnv) {
  const council = findConfigFile(projectRoot, "notched.council.json", environment);
  if (!council) return undefined;
  try {
    return validateCouncilConfig(JSON.parse(await readFile(council.path, "utf8"))).config;
  } catch {
    return undefined;
  }
}

/** Council's quick-check models in the order tried. */
async function triageProviders(projectRoot: string, environment: NodeJS.ProcessEnv): Promise<ProviderId[]> {
  const config = await readCouncil(projectRoot, environment);
  return config ? (councilTriageModels(config)?.models ?? []).map((item) => item.provider) : [];
}

/**
 * Which model each kind a Profile asks for (strong, balanced, fast) means here. When strong is the same model as
 * balanced, a Profile's "strong judge" is no stronger than its planners; seen on a browser-automation project, 2026-12-02.
 */
export async function modelKindsLine(projectRoot: string, environment: NodeJS.ProcessEnv = process.env): Promise<DoctorLine | undefined> {
  const council = findConfigFile(projectRoot, "notched.council.json", environment);
  if (!council) return undefined;
  try {
    const parsed = validateCouncilConfig(JSON.parse(await readFile(council.path, "utf8")));
    if (!parsed.config) return undefined;
    const kinds = councilModelKinds(parsed.config);
    const name = (kind: keyof typeof kinds) => `${kinds[kind].provider} (${kinds[kind].model})`;
    const text = `Model kinds Profiles ask for: strong = ${name("strong")}, the Council judge; balanced = ${name("balanced")}; fast = ${name("fast")}.`;
    const same = kinds.strong.provider === kinds.balanced.provider && kinds.strong.model === kinds.balanced.model;
    return same
      ? { level: "warn", text: `${text} Strong and balanced are the same model here, so a Profile that asks for a strong judge gets no stronger one. Name a stronger judge model in ${council.path} to change that.` }
      : { level: "ok", text };
  } catch {
    return undefined;
  }
}

/**
 * What Notched sends to model providers from this project, from the settings that apply here. Nothing is sent without a
 * key; this says what would be sent once one is set.
 */
export async function outboundData(projectRoot: string, environment: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const lines: string[] = [];
  const council = findConfigFile(projectRoot, "notched.council.json", environment);
  if (council) {
    try {
      const parsed = validateCouncilConfig(JSON.parse(await readFile(council.path, "utf8")));
      if (parsed.config) {
        const members = [...new Set(parsed.config.members.map((member) => sentTo(member.provider, member.model)))].join(", ");
        // Either config form: Jev then OpenRouter, or any list of quick-check models tried in order.
        const order = councilTriageModels(parsed.config)?.models ?? [];
        const triage = order.length ? `; the quick check first asks ${order.map((item) => sentTo(item.provider, item.model)).join(", then ")}, each only when the one before has no key or fails` : "";
        lines.push(`Sent out: in Profiles with Council, each prompt here (and the last few conversation messages) goes to ${members} for planning${triage}. Nothing is sent without a key.`);
      }
    } catch {
      // The Council settings line above already reports a missing file; an unreadable one shows when Council runs.
    }
  }
  const supervisor = findConfigFile(projectRoot, "notched.supervisor.json", environment);
  if (supervisor) {
    try {
      const parsed = validateSupervisorConfig(JSON.parse(await readFile(supervisor.path, "utf8")));
      if (parsed.config) {
        const to = sentTo(parsed.config.provider, parsed.config.model);
        lines.push(`Sent out: in Profiles with Supervisor's final review (Notch 3) or a Profile's evaluator, the run's planned to-dos, diff, check output, and the agent's claims (for an evaluator also the local time and the file names in commits they mention) go to ${to} once at the stop, or to the model the Profile names for that step (the Profile lines below say which).`);
        lines.push(`Sent out: in Profiles where a model looks when a rule flags the run, the rule's finding and the run's last tool calls (tool, file, shortened command) go to ${to}, only when that rule flags, or to the model the Profile names for that step.`);
      }
    } catch {
      // As above.
    }
  }
  return lines;
}

/** Supervisor's settings here; `ownSection` is the running Profile's own, layered as the hook does (not over a project file). */
async function readSupervisor(projectRoot: string, environment: NodeJS.ProcessEnv, ownSection?: unknown): Promise<SupervisorConfig | undefined> {
  const found = findConfigFile(projectRoot, "notched.supervisor.json", environment);
  if (!found) return undefined;
  try {
    const config = validateSupervisorConfig(JSON.parse(await readFile(found.path, "utf8"))).config;
    if (!config || found.source !== "machine" || ownSection === undefined) return config;
    return applySupervisorProfileSettings(config, ownSection).config;
  } catch {
    return undefined;
  }
}

/**
 * For each step of an edition that calls the Supervisor's provider (the final review of the agent's claims, a model
 * review, a look when a rule flags), the model it will use here and why. It resolves the edition's choice exactly as
 * the hook does: the preferred model, else what these settings mean by its kind, else the Supervisor's own model.
 */
export function editionModelLines(graph: FlowGraph, config: SupervisorConfig, env: ProviderEnvironment): string[] {
  const lines: string[] = [];
  for (const node of graph.nodes) {
    const what = node.builtin === "claims-review" ? "final review of the agent's claims" : node.type === "evaluator" ? "model review" : node.type === "supervisor-model" ? "look when a rule flags the run" : undefined;
    if (!what) continue;
    const chosen = supervisorModelFor(config, node.model, env);
    const fell = chosen.fellBack ? `; the model this Profile prefers (${node.model!.prefer}) cannot be reached with the keys here, so it is not used` : "";
    const why = chosen.why === "preferred"
      ? "the model this Profile prefers"
      : chosen.why === "kind"
        ? `what this machine's Supervisor settings mean by "${node.model!.kind}"`
        : node.model
          ? `the Supervisor's own model, because this machine's Supervisor settings name no "${node.model.kind}" model`
          : "the Supervisor's own model (the Profile names none for it)";
    lines.push(`Profile: its ${what} ('${node.blockId}') goes to ${chosen.provider} (${chosen.model}), ${why}${fell}.`);
  }
  return lines;
}

/** "openrouter (model id)", or "Notched Hosted (strong)" for a Hosted kind. */
function sentTo(provider: string, model: string): string {
  return provider === "hosted" ? `Notched Hosted (${model})` : `${provider} (${model})`;
}
