import { setupForEditionV2, setupForIntensity, type PlanContext, type RunSetup } from "@notched/adapter-claude-code";
import { listLibrary, readEditionChoice, validateProjectProfileSelection, type LibraryOptions } from "@notched/profiles";

export interface ProfileSetupOptions {
  /** Library folders, for tests. */
  library?: LibraryOptions;
}

/**
 * Decides what runs for each prompt from the project's chosen Profile and intensity (`notched.profile.json`).
 *
 * Each step's role maps to what this hook can do: council plans (its `requirements` setting is `required` or
 * `advisory`); supervisor watches tool calls (`review: "live"`, the default) or reviews the builder's claims at the
 * stop (`review: "final"`, with `blockOn`); gate runs the Stop gate; builder is the agent itself. A mandatory step
 * this hook cannot run fails the setup (preflight), so the run says so and uses the fallback; an optional one is
 * skipped and the run says that too. Nothing is skipped silently.
 *
 * Live supervision also needs Notched's PreToolUse and PostToolUse hooks installed; this function cannot see the
 * agent's settings, so a supervisor step only takes effect where those hooks run.
 */
export function createProfileSetup(options: ProfileSetupOptions = {}): (context: PlanContext) => Promise<RunSetup | undefined> {
  return async ({ projectRoot }) => {
    const choice = await readEditionChoice(projectRoot);
    // No choice anywhere (project, this machine's choice for it, or this machine's default): each hook process's own
    // flags decide, as before Profiles drove runs.
    if (choice.state === "none") return undefined;
    if (choice.state === "invalid") throw new Error(`The Profile choice in ${choice.where} is invalid: ${choice.errors.join(" ")}`);
    const { selection } = choice;
    const library = await listLibrary(options.library ?? {});
    // v2 packages are a flow of blocks; v1 keeps today's path exactly.
    const v2 = library.v2Entries.find((item) => item.profileId === selection.profileId && item.version === selection.version);
    if (v2) return setupForEditionV2(v2, selection.intensityId, projectRoot, choice.where);
    const problems = validateProjectProfileSelection(selection, library.entries);
    if (problems.length > 0) throw new Error(problems.join(" "));
    const entry = library.entries.find((item) => item.profileId === selection.profileId && item.version === selection.version)!;
    return setupForIntensity(entry, selection.intensityId, projectRoot, choice.where);
  };
}

/** The setup functions live in the adapter, so Desktop can ask the same question before an edition is chosen. */
export { setupForEditionV2, setupForIntensity };
