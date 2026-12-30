import { learnFromPrompt } from "./projectLearning.js";
import { describeProjectNotes, readProjectNotes } from "@notched/home";
import { isBackgroundNotice, readRecentConversation, writeCouncilRecord, type HookOptions, type PlanOutcome } from "@notched/adapter-claude-code";
import type { StartBackgroundPlan } from "./backgroundPlanner.js";
import { checkGrounding } from "./grounding.js";
import { planningMissesText, recentPlanningMisses } from "./planningMisses.js";
import { loadProviderEnvironment, providerReady } from "@notched/models";
import { councilModelKinds, detectProjectFacts, loadCouncilConfig, runCouncil, withTriageThreshold, type CouncilDependencies, type CouncilPanel, type CouncilResult } from "@notched/council";
import type { InterceptedRun } from "@notched/adapter-claude-code";
import type { LibraryOptions } from "@notched/profiles";
import { loadRunFlow } from "./flowRun.js";
import { messageCouncilRecordId } from "./modelSteps.js";

export interface CouncilPlannerOptions {
  /** Replaces the real Council, for tests. */
  council?: typeof runCouncil;
  dependencies?: Omit<CouncilDependencies, "config">;
  /** Send the recent conversation from Claude Code's transcript as context. Default true. */
  conversation?: boolean;
  /** Send facts about the project (package manager, scripts, the gate's checks, OS) to Council. Default true. */
  projectFacts?: boolean;
  /** Send what earlier runs taught Notched about the project (machine-local notes) to Council. Default true, unless the Profile turns it off. */
  projectNotes?: boolean;
  /** Show Council its recent to-dos the agent reported as not asked for (see planningMisses.ts). Default true. */
  learnFromReports?: boolean;
  /** Check Council's requirements against the user's message and drop ungrounded ones. Default true. */
  grounding?: boolean;
  /** Replaces the real grounding check, for tests. */
  checkGrounding?: typeof checkGrounding;
  /** Library folders, for tests (where a v2 Profile's package is reloaded from). */
  library?: LibraryOptions;
  /**
   * Plan in a process of its own while the agent starts (see backgroundPlanner.ts), for a new run whose to-dos are
   * guidance (an advisory Profile intensity). Runs whose to-dos the gate requires, and messages that join a run, are
   * planned before the agent goes on. If the process cannot start, the prompt is planned before the agent starts.
   */
  background?: StartBackgroundPlan;
}

/** What the agent is told when Council plans in the background. */
export const BACKGROUND_PLANNING_LINE = "Council is planning this run's to-dos in the background; start now. If this prompt asks for a change, they arrive with a tool result in a few seconds.";

/**
 * A v2 run's Council panel: the edition's council block with its prompt texts, reloaded from the hash-checked package
 * (prompt texts are never stored on the run). Undefined for v1 runs and runs without a Profile Council.
 */
export async function profilePanel(run: InterceptedRun, library: LibraryOptions = {}): Promise<CouncilPanel | undefined> {
  if (!run.setup?.councilFromProfile) return undefined;
  const loaded = await loadRunFlow(run.setup, library);
  if (!loaded) return undefined;
  if ("problem" in loaded) throw new Error(loaded.problem);
  const node = loaded.graph.nodes.find((item) => item.moment === "prompt" && item.type === "council");
  if (!node?.members?.length) throw new Error("This Profile's strictness level has no Council members to plan with.");
  const text = (prompt: NonNullable<typeof node.judge>["prompt"]): string => {
    if (!("text" in prompt)) throw new Error(`The Profile's Council prompt '${prompt.id}' is sealed; it only runs through Notched's Official path.`);
    return prompt.text;
  };
  const model = (choice: { kind: CouncilPanel["members"][number]["model"]["kind"]; prefer?: string }) => ({ kind: choice.kind, ...(choice.prefer ? { prefer: choice.prefer } : {}) });
  const maxTodos = node.settings.maxTodos;
  return {
    members: node.members.map((member) => ({ persona: member.persona, prompt: text(member.prompt), model: model(member.model) })),
    ...(node.judge ? { judge: { prompt: text(node.judge.prompt), model: model(node.judge.model) } } : {}),
    ...(typeof maxTodos === "number" ? { maxTodos } : {}),
  };
}

/**
 * Conversation limits from an edition's context block: about 1,000 characters per message (4,000 to 12,000 in all),
 * each message cut to its end unless the block turns shortening off. Zero messages sends none.
 */
export function conversationLimits(context: { conversationMessages?: number; shorten?: boolean } | undefined): { maxMessages?: number; maxChars?: number; maxCharsPerMessage?: number } {
  if (!context) return {};
  const maxMessages = context.conversationMessages ?? 4;
  const maxChars = Math.min(12_000, Math.max(4_000, maxMessages * 1_000));
  return { maxMessages, maxChars, ...(context.shorten === false ? { maxCharsPerMessage: maxChars } : {}) };
}

/**
 * Plans each intercepted prompt's Task Requirements with Council (Cheap tier), using the project's
 * `notched.council.json` and the user's own provider key. The prompt is sent to the configured provider.
 *
 * - No `notched.council.json`: the run has no requirements, and Claude is told Council is not configured.
 * - Council OK: its requirements (with their check method) become the run's Task Requirements.
 * - Council SKIPPED (a setup gap, such as no key yet) or UNKNOWN (a failure): the run records Council's reason as why
 *   it has no requirements. SKIPPED reads "Council did not run", not "planning failed".
 *   Notched never invents fallback requirements.
 */
// A background task's result usually continues the run that started the work (RunStore.continueRun) and is never
// planned. It reaches the planner only when there was no run to continue.
export { isBackgroundNotice };

/**
 * A prompt that only runs one of Notched's own plugin commands (`/notched:open`, `/notched:status`, `/notched:light`,
 * ...). It asks Notched for something, not the agent for work. Seen live: `/notched:open` right after the agent
 * suggested an improvement was read as a short "yes, do that", so Council planned the suggestion and the gate held the
 * agent to work nobody asked for.
 */
export function isNotchedCommand(prompt: string): boolean {
  return /^\/notched(?::[\w-]+)?(?:\s|$)/i.test(prompt.trim());
}

export function createCouncilPlanner(options: CouncilPlannerOptions = {}): NonNullable<HookOptions["planRun"]> {
  const council = options.council ?? runCouncil;
  return async (run, prompt, { projectRoot, stateDir, transcriptPath, message }) => {
    // Claude Code delivers a background task's result (a subagent or a background command finishing) as a prompt made
    // only of <task-notification> blocks. Nobody asked for anything in it, so there is nothing to plan; Council once
    // turned a stopped subagent's last words ("Now edit run.ts") into a to-do. Supervisor and the gate still run.
    if (isBackgroundNotice(prompt)) {
      return { requirements: [], contextLines: ["This prompt is Claude Code reporting a background task's result, not a message from the user, so Council did not plan Task Requirements for it. If you change files, the Stop gate still runs the project's checks."] };
    }
    if (isNotchedCommand(prompt)) {
      return { requirements: [], contextLines: ["This prompt runs one of Notched's own commands, not a request for work, so Council did not plan Task Requirements for it. Do what the command says and nothing more."] };
    }
    let backgroundProblem: string | undefined;
    if (options.background && message === undefined && run.setup?.requirements === "advisory") {
      try {
        await options.background({ run, prompt, context: { projectRoot, stateDir, ...(transcriptPath ? { transcriptPath } : {}) } });
        return { requirements: [], contextLines: [BACKGROUND_PLANNING_LINE], background: true };
      } catch (error) {
        backgroundProblem = `Council could not plan in the background (${error instanceof Error ? error.message : String(error)}), so it planned before you started.`;
      }
    }
    const planned = await planNow(run, prompt, projectRoot, stateDir, transcriptPath, message);
    return backgroundProblem ? { ...planned, contextLines: [...(planned.contextLines ?? []), backgroundProblem] } : planned;
  };

  async function planNow(run: InterceptedRun, prompt: string, projectRoot: string, stateDir: string, transcriptPath: string | undefined, message: number | undefined): Promise<PlanOutcome> {
    let config;
    try {
      // The running Profile's own models, when it has any, over the machine's (a project file still wins).
      config = await loadCouncilConfig(projectRoot, profileOf(run));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { requirements: [], contextLines: ["Council is not set up (no notched.council.json in the project or in Notched's per-machine folder), so this run has no Task Requirements."] };
      }
      throw new Error(`Council could not start: ${error instanceof Error ? error.message : String(error)}`);
    }
    // A v2 edition's own triage threshold replaces the one in Council's settings.
    if (typeof run.setup?.triageThreshold === "number") config = withTriageThreshold(config, run.setup.triageThreshold);
    // A short reply ("yes, go") only makes sense with the message it answers, so Council also gets the last few
    // conversation messages. They are sent to the provider with the prompt and are not stored by Notched.
    // A v2 edition's context block decides how much of it, and whether long messages are shortened.
    const limits = conversationLimits(run.setup?.contextFromProfile);
    const conversation = options.conversation === false || !transcriptPath || limits.maxMessages === 0 ? undefined : await readRecentConversation(transcriptPath, { prompt, ...limits });
    const recent = conversation
      ? `Recent conversation before this prompt (oldest first${conversation.truncated ? "; shortened to fit, older messages left out" : ""}). Use it only to understand what the prompt refers to:

${conversation.text}`
      : undefined;
    // A message that joins a run is planned knowing the run's to-dos, so a follow-up, a correction or an instruction
    // about how to work ("don't ask me before reinstalling") is not planned as the same work again. The note goes last:
    // fitting the input drops the oldest conversation first.
    const joined = message !== undefined ? joinedRunNote(run) : undefined;
    const context = [recent, joined].filter(Boolean).join("\n\n") || undefined;
    const existing = message !== undefined ? (run.requirements ?? []).map(({ id, description }) => ({ id, description })) : [];
    // A v2 edition plans with the Profile's own Council (members, instructions, judge, maxTodos).
    const panel = await profilePanel(run, options.library);
    // What kind of project this is (package manager, scripts, the gate's checks, OS), so a to-do never names another
    // ecosystem's tools. Names and commands only; see detectProjectFacts.
    const project = options.projectFacts === false ? undefined : detectProjectFacts(projectRoot);
    const misses = options.learnFromReports === false ? undefined : planningMissesText(await recentPlanningMisses(stateDir, { excludeRunId: run.runId }).catch(() => []));
    // What earlier runs taught Notched about this project (machine-local notes); a Profile can turn it off.
    // Standing rules in the prompt become suggestions the user keeps or dismisses in Desktop; none reaches a model before that.
    if (options.projectNotes !== false) await learnFromPrompt(projectRoot, run.runId, prompt);
    const notes = options.projectNotes === false || run.setup?.contextFromProfile?.projectNotes === false ? undefined : describeProjectNotes(await readProjectNotes(projectRoot).catch(() => []), { kinds: ["correction", "check", "drift", "hotspot", "layout"] });
    const result = await council({ prompt, ...(context ? { context } : {}), ...(project ? { project } : {}), ...(misses ? { misses } : {}), ...(notes ? { notes } : {}) }, projectRoot, { ...options.dependencies, config, ...(panel ? { panel } : {}) });
    // Check Council's requirements against what the user actually asked, and drop the ones it is not grounded in.
    // The quick model that can answer JSON (the first triage model that is not Jev, else a member), on any provider whose
    // key is here; with none, there is no grounding check and every requirement is kept.
    const grounder = councilModelKinds(config).fast;
    const grounding =
      result.status === "OK" && options.grounding !== false && providerReady(grounder.provider, await (options.dependencies?.getEnvironment ?? (() => loadProviderEnvironment(projectRoot)))())
        ? await (options.checkGrounding ?? checkGrounding)({ prompt, ...(context ? { context } : {}), requirements: result.requirements, ...(existing.length ? { existing } : {}), model: grounder.model, providerId: grounder.provider, projectRoot })
        : undefined;
    const { triage, panel: panelRecord, ...rest } = result;
    // A message that joined the run keeps its own record, so the run's first plan (and its receipt steps) stay intact.
    await writeCouncilRecord(stateDir, {
      runId: message ? messageCouncilRecordId(run.runId, message) : run.runId,
      ...rest,
      ...(triage ? { triage: { ...triage } as Record<string, unknown> } : {}),
      ...(grounding ? { grounding: { ...grounding } as Record<string, unknown> } : {}),
      ...(panelRecord ? { panel: { ...panelRecord } as Record<string, unknown> } : {}),
    });
    if (result.status === "NOT_NEEDED") {
      // No checkable change asked: decided by triage with confidence, or by Council itself (every member, or the judge
      // with triage leaning the same way). That is an outcome, not a failure.
      const byTriage = result.triage?.status === "NO_CHANGE_REQUESTED";
      return { requirements: [], contextLines: [byTriage
        ? `Council triage: no project change requested${triageDetail(result)}, so Council did not plan Task Requirements for this run. If you do change files, the Stop gate still runs the project's checks.`
        : `Council found no requested project change (${result.reasons.join(" ").replace(/\.$/, "")}), so this run has no Task Requirements. If you do change files, the Stop gate still runs the project's checks.`] };
    }
    // SKIPPED is a setup gap (usually no key yet), not a malfunction: say what to do. UNKNOWN is a failure.
    if (result.status === "SKIPPED") throw new Error(`Council did not run: ${forPluginUsers(result.reasons.join("; ")) || "no reason given"}`);
    if (result.status !== "OK") throw new Error(`Council ${result.status}: ${result.reasons.join("; ") || "no reason given"}`);
    const kept = grounding ? result.requirements.filter((item) => grounding.kept.includes(item.id)) : result.requirements;
    const lines = [councilSummary(result), ...(result.panel?.notes ?? [])];
    if (grounding?.status === "FAILED") {
      lines.push(`Grounding check: ${grounding.reason}`);
      if (existing.length > 0) lines.push("So Notched does not know whether this message changed an earlier to-do. The user's newest message wins: where a to-do goes against it, do what the user wrote, report that to-do OUT_OF_SCOPE with the user's words, and tell the user.");
    }
    if (grounding?.status === "OK" && grounding.dropped.length > 0) {
      lines.push(
        `Grounding check dropped ${grounding.dropped.length} of ${result.requirements.length} requirement(s) as not based on what the user asked: ${grounding.dropped.map((item) => `${item.id} (${item.reason})`).join("; ")}.`,
      );
    }
    if (result.requirements.length > 0 && kept.length === 0) {
      lines.push(message !== undefined ? "No Council requirement was new work from this message, so it adds no to-dos; the run's to-dos still apply." : "No Council requirement matched the user's message, so this run has no Task Requirements.");
    }
    return {
      requirements: kept.map((item) => ({ id: item.id, description: `${item.description.trim()} Check: ${item.checkMethod.trim()}`, ...(item.probe ? { probe: item.probe } : {}) })),
      ...(grounding?.replaced?.length ? { replaces: grounding.replaced } : {}),
      contextLines: lines,
    };
  }
}

/**
 * What Council is told about the run a message joined: the agent is already working, these are the run's to-dos (or
 * the first message is still being planned in the background), and only work this message adds becomes a to-do.
 */
export function joinedRunNote(run: Pick<InterceptedRun, "requirements" | "backgroundPlan">): string {
  const todos = run.requirements ?? [];
  const stillPlanning = run.backgroundPlan && !run.backgroundPlan.arrivedAt;
  const listed = todos.length
    ? `The run already has these to-dos:\n${todos.map((item) => `- ${item.id}: ${item.description}`).join("\n")}`
    : stillPlanning
      ? "Council is still planning the run's first message in the background; that work will get its own to-dos."
      : "The run has no to-dos yet.";
  return `This message arrived while the agent was already working on this run, so it joins the run. ${listed}
Plan only work this message adds that the run does not already cover. When this message changes what a listed to-do asks for, plan one new to-do, with a new id, that says what the user wants now: the newest message wins over the list and over anything said earlier, so never plan the old wish again. A message that repeats or confirms the work, or only says how to work (for example "don't ask me before reinstalling"), adds no to-do.`;
}

/** The run's Profile id for loading its own model settings, or nothing when the run has no Profile. */
function profileOf(run: InterceptedRun): { profileId?: string } {
  return run.setup?.profile ? { profileId: run.setup.profile.profileId } : {};
}

function triageDetail(result: CouncilResult): string {
  const triage = result.triage;
  if (!triage) return "";
  // Which model answered is in the Council record and Desktop; the agent only needs the call.
  return typeof triage.probability === "number" ? ` (change probability ${triage.probability.toFixed(2)}, threshold ${triage.threshold})` : "";
}

/**
 * One short line for the agent. Members, tokens and cost are in the Council record, which Desktop shows the user;
 * everything added here is re-read by every later call of the session.
 */
function councilSummary(result: CouncilResult): string {
  return `Council planned ${result.requirements.length} to-do(s) in ${(result.totals.durationMs / 1000).toFixed(1)} s.`;
}

/** Council's missing-key hint names ~/.notched/.env.local; a plugin user adds keys in the plugin's settings instead. */
export function forPluginUsers(reason: string, environment: NodeJS.ProcessEnv = process.env): string {
  if (!environment.CLAUDE_PLUGIN_ROOT?.trim()) return reason;
  return reason.replace(/Add it once to Notched's per-machine ~\/\.notched\/\.env\.local \(or to the project's \.env\.local\)/,
    "Add it in Claude Code: /plugin, then notched, then Configure options (or switch back with /notched:light)");
}
