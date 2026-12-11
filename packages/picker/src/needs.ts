import { findConfigFile } from "@notched/home";
import type { LibraryEntry } from "@notched/profiles";
import { providerKeysInUse } from "./providerKeys.js";

/**
 * What an edition needs that this project (or this machine) does not have yet, in plain lines. The hook applies the
 * same rules when a run starts: a mandatory step it cannot set up fails the setup; an optional one is skipped.
 * Shown before `notched use` saves a choice, so a choice that cannot run is never a surprise.
 */
export async function editionNeeds(entry: LibraryEntry, intensityId: string, projectRoot: string, environment: NodeJS.ProcessEnv = process.env, options: { pluginVariables?: readonly string[] } = {}): Promise<string[]> {
  const intensity = entry.intensities.find((item) => item.id === intensityId);
  if (!intensity) return [`${entry.profileId}@${entry.version} has no strictness level '${intensityId}'.`];
  const needs: string[] = [];
  let usesModels = false;
  for (const step of intensity.steps) {
    if (step.role === "council") {
      usesModels = true;
      if (!findConfigFile(projectRoot, "notched.council.json", environment)) {
        needs.push(step.mandatory
          ? "Council is required in this Profile, but there are no Council settings (notched.council.json); runs will fall back to checks only. `pnpm notched install --yes` creates them."
          : "Council is part of this Profile, but there are no Council settings (notched.council.json); it will be skipped. `pnpm notched install --yes` creates them.");
      }
    }
    if (step.role === "supervisor" && step.settings?.review === "final") {
      usesModels = true;
      if (!findConfigFile(projectRoot, "notched.supervisor.json", environment)) {
        needs.push(step.mandatory
          ? "Supervisor's final review is required in this Profile, but there are no Supervisor settings (notched.supervisor.json); runs will fall back to checks only. `pnpm notched install --yes` creates them."
          : "Supervisor's final review is part of this Profile, but there are no Supervisor settings; it will be skipped.");
      }
    }
    if (step.mandatory && !["builder", "council", "supervisor", "gate"].includes(step.role)) {
      needs.push(`Step '${step.id}' (${step.role}) is required, but the Claude Code hook cannot run that role yet; runs will fall back to checks only.`);
    }
  }
  // Every provider the Council and Supervisor settings name, whichever it is. The Claude Code plugin's settings hold keys
  // that only its hook processes can see; they report which ones (`pluginVariables`, names only).
  if (usesModels) {
    for (const use of await providerKeysInUse(projectRoot, environment, options.pluginVariables)) {
      if (use.source !== "missing" || use.optional) continue;
      needs.push(`No ${use.name} ${use.variable.endsWith("_URL") ? "address" : "key"} (${use.variable}) was found, so ${use.users.join(" and ")} will not run until you add it (the plugin's settings, or ~/.notched/.env.local).`);
    }
  }
  return needs;
}
