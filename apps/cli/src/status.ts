import { notchedInstallStatus, pluginInUse, readPluginState } from "@notched/adapter-claude-code";
import { isNonProjectFolder, notchedIsOn } from "@notched/home";
import { PROVIDERS } from "@notched/models";
import { autoModelsLine, autoModelsState, providerKeysInUse, readModelSource } from "@notched/picker";
import { listLibrary, readEditionChoice } from "@notched/profiles";

/**
 * `notched status`: the few lines a user needs, for the plugin's `/notched` and the command alike. Which edition runs
 * here, whether the model providers its settings name have their keys (and where, never a value), and how Notched is
 * connected to Claude Code.
 * `plugin` words the next steps as plugin commands.
 */
export async function statusLines(projectRoot: string, options: { plugin?: boolean } = {}): Promise<string[]> {
  const lines = [`Notched in ${projectRoot}`];
  if (!(await notchedIsOn())) lines.push("OFF: you switched Notched off on this computer, so nothing below runs. Switch it on by sending `notched on` as a message, or in Notched Desktop.");
  // Notched steps aside in the home folder, a drive root and ~/.notched; a session started there shows nothing of it.
  const notAProject = isNonProjectFolder(projectRoot);
  if (notAProject) lines.push("Not a project folder (the home folder, a drive root or ~/.notched), so Notched does not run here. Start Claude Code in a project's folder.");

  const choice = await readEditionChoice(projectRoot);
  let intensity: string | undefined;
  let profileId: string | undefined;
  if (choice.state === "ok") {
    profileId = choice.selection.profileId;
    const library = await listLibrary();
    const entry = library.all.find((item) => item.profileId === choice.selection.profileId && item.version === choice.selection.version);
    const item = entry?.intensities.find((candidate) => candidate.id === choice.selection.intensityId);
    intensity = choice.selection.intensityId;
    const from = choice.source === "project" ? "the project's own file" : choice.source === "machine-project" ? "chosen for this project" : "this machine's default";
    lines.push(`Edition: ${item?.editionName ?? `${choice.selection.profileId} ${choice.selection.version} ${choice.selection.intensityId}`} (${from})`);
  } else if (choice.state === "invalid") {
    lines.push(`Edition: the choice in ${choice.where} cannot be read`);
  } else {
    lines.push("Edition: none chosen yet (it is set up at the next prompt)");
  }

  // Every provider the Council and Supervisor settings name (OpenRouter by default; any provider in the registry works).
  const plugin = await readPluginState();
  const uses = await providerKeysInUse(projectRoot, process.env, plugin?.pluginSettings ?? []);
  const where = { plugin: "in the plugin's settings", machine: "in ~/.notched/.env.local", project: "in this project's .env.local", environment: "in the environment", missing: "missing" } as const;
  const addKey = (variable: string) => options.plugin ? "add it with /plugin, notched, Configure options" : `add ${variable}=... to ~/.notched/.env.local`;
  const auto = await autoModelsState();
  // A new user on Notch 1: no key, none needed. Provider names and missing keys would only look like something is wrong.
  const noKeyYet = intensity === "light" && uses.length > 0 && uses.every((use) => use.source === "missing") && auto.state !== "own";
  if (noKeyYet) lines.push(`Models: none, and Notch 1 needs none. For Notch 2 or 3, use a free Notched account (${options.plugin ? "/notched:open, Account" : "Notched Desktop, Account"}) or your own model key (${options.plugin ? "/plugin, notched, Configure options" : "~/.notched/.env.local"})`);
  if (uses.length === 0) lines.push("Models: no Council or Supervisor settings yet (Notch 1 needs none)");
  // Own keys or Notched Hosted, for this edition's Profile here; and how to switch.
  const source = await readModelSource(projectRoot, { ...(profileId ? { profileId } : {}), pluginVariables: plugin?.pluginSettings ?? [] });
  if (source.source !== "none" && !noKeyYet) {
    const decided = { project: "this project's own settings files", profile: "this Profile's own settings", machine: "this machine's settings", none: "" }[source.decidedBy];
    const change = source.decidedBy === "project" ? "" : options.plugin ? "; switch in Notched Desktop (/notched:open, Settings)" : "; switch with `notched models use own|hosted`";
    lines.push(`Models run on: ${source.label} (${decided}${change})`);
  }
  const hostedFix = source.fixes.find((fix) => fix.kind === "hosted");
  const connect = options.plugin
    ? "connect it: make a token on notched.dev (Account) and add it with /plugin, notched, Configure options"
    : `connect it: sign in in Notched Desktop (Account); or make a token on notched.dev (Account) and add ${(hostedFix?.variables ?? ["NOTCHED_HOSTED_TOKEN"]).map((name) => `${name}=...`).join(" and ")} to ~/.notched/.env.local`;
  const models = noKeyYet ? undefined : autoModelsLine(auto, { switchOff: options.plugin ? "turn off \"Choose models for my keys\" in /plugin, notched, Configure options" : "delete ~/.notched/notched.models-auto.json" });
  if (models) lines.push(plugin?.autoModels === false && models.startsWith("Models: chosen") ? "Models: as Notched last chose them; choosing is off in the plugin's settings, so they stay as they are" : models);
  for (const use of noKeyYet ? [] : uses) {
    if (use.provider === "hosted") {
      const who = use.users.join(", ");
      if (!hostedFix && use.source !== "missing") lines.push(`Notched Hosted account (${who}): connected (token ${where[use.source]})`);
      else if (use.optional) lines.push(`Notched Hosted account (${who}, optional): not connected; the quick check uses the next model`);
      else lines.push(`Notched Hosted account (${who}): not connected, so ${use.users.filter((user) => !user.includes("quick check")).join(" and ")} cannot run${intensity === "light" ? " (Notch 1 needs none)" : ""}; ${connect}`);
      continue;
    }
    const what = `${use.name} ${use.variable.endsWith("_URL") ? "address" : "key"} (${use.users.join(", ")}${use.optional ? ", optional" : ""})`;
    if (use.source !== "missing") lines.push(`${what}: found ${where[use.source]}`);
    else if (use.optional) lines.push(`${what}: missing; the quick check uses the next model, or Council plans without it`);
    else if (intensity && intensity !== "light") lines.push(`${what}: missing, so ${use.users.join(" and ")} cannot run in this edition; ${addKey(use.variable)}, or switch to Notch 1`);
    else lines.push(`${what}: missing (Notch 1 needs none; Notch 2 and 3 need it: ${addKey(use.variable)})`);
  }
  // Keys the plugin holds for providers the settings do not name yet: say how to use them, so a key is never ignored silently.
  const named = new Set<string>(uses.flatMap((use) => [PROVIDERS[use.provider].keyVariable, ...PROVIDERS[use.provider].extraVariables]));
  const unused = (plugin?.pluginSettings ?? []).filter((variable) => !named.has(variable));
  const unusedNames = Object.values(PROVIDERS).filter((info) => unused.includes(info.keyVariable) || info.extraVariables.some((name) => unused.includes(name))).map((info) => `${info.name} (provider "${info.id}")`);
  if (unusedNames.length) lines.push(`The plugin's settings also hold a key or address for ${unusedNames.join(", ")}; Council and Supervisor use it once ~/.notched/notched.council.json or notched.supervisor.json names that provider and one of its models`);

  const install = await notchedInstallStatus(projectRoot);
  const recentPlugin = pluginInUse(plugin);
  // Run from the plugin's own command, the plugin is certainly installed, even before its hooks have run anywhere.
  if (install.machine !== "none" && (recentPlugin || options.plugin)) lines.push("Claude Code: installed twice (plugin and `notched install`); the installed hooks run and the plugin stays inactive. Run `notched install --remove` to use only the plugin.");
  else if (install.machine !== "none") lines.push(`Claude Code: connected for every project (notched install${install.machine === "outdated" ? ", outdated: run it again" : ""})`);
  else if (recentPlugin) lines.push("Claude Code: connected through the Notched plugin");
  else if (options.plugin) lines.push(`Claude Code: the Notched plugin is installed; its hooks have not run in a project yet${notAProject ? "" : " (they start with the next session)"}`);
  else lines.push("Claude Code: not connected yet (install the plugin, or run `notched install`)");
  if (install.projectHasOwnHooks) lines.push("This project has its own Notched hooks; they decide here.");

  lines.push(options.plugin
    ? "Change it: /notched:light (Notch 1), /notched:standard (Notch 2) or /notched:strict (Notch 3). Runs and receipts: /notched:open"
    : "Change it: notched use notched/general-<light|standard|strict> --yes. Runs and receipts: Notched Desktop");
  return lines;
}
