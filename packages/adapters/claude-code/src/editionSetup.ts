// What the Claude Code hook can run of an edition: the setup for a run (planning, live supervision, the Stop gate),
// or a plain reason it cannot run here. The hook uses it for every prompt; Desktop uses it to say, before an edition
// is chosen, whether it runs in Claude Code. One check, so what is shown is what runs.
import { findConfigFile } from "@notched/home";
import { compileEdition, MODEL_ID, MODEL_KINDS, type FlowNode, type LibraryEntry, type LibraryEntryV2, type ModelKind } from "@notched/profiles";
import { describeSetup } from "./hook.js";
import type { RunSetup } from "./run.js";

const COUNCIL_CONFIG_FILE = "notched.council.json";
const SUPERVISOR_CONFIG_FILE = "notched.supervisor.json";
const REQUIREMENT_MODES = new Set(["required", "advisory"]);

/**
 * Whether a settings file (Council's or Supervisor's) is there for this run. `required` is false only for a v1 step
 * that is skipped without it. The default looks in the project, then in Notched's per-machine folder, as a prompt does.
 */
export type SettingsLookup = (fileName: string, required: boolean) => boolean;

export interface EditionSetupOptions {
  hasSettings?: SettingsLookup;
}

const settingsIn = (projectRoot: string): SettingsLookup => (fileName) => findConfigFile(projectRoot, fileName) !== undefined;

/**
 * Preflight and setup for a v2 edition. Every block of a v2 edition is mandatory, so a block this hook cannot run
 * fails the setup with a plain reason (and the hook's fallback applies). What the hook can run but does not apply in
 * full yet (the Profile's own Council members and the context block) is named in the run's notes and receipt.
 */
export function setupForEditionV2(entry: LibraryEntryV2, editionId: string, projectRoot: string, chosenIn = "the project's notched.profile.json", options: EditionSetupOptions = {}): RunSetup {
  const hasSettings = options.hasSettings ?? settingsIn(projectRoot);
  if (!entry.package.editions.some((item) => item.id === editionId)) throw new Error(`Profile ${entry.profileId}@${entry.version} has no edition '${editionId}'.`);
  const graph = compileEdition(entry.package, editionId);
  const notes: string[] = [];
  const setup: RunSetup = {
    profile: { profileId: entry.profileId, version: entry.version, intensityId: editionId, packageHash: entry.packageHash },
    flow: "notched.profile/2",
    plan: false,
    supervise: false,
    gate: false,
    requirements: "required",
  };
  const name = (node: FlowNode) => `Block '${node.blockId}' (${node.type})`;
  const ruleBlocks: NonNullable<RunSetup["supervisorRuleBlocks"]> = [];
  for (const node of graph.nodes) {
    // Conditions at the stop are evaluated there (flowRun.ts). When a prompt arrives the hook knows one: Council after
    // triage, which it already runs that way. At a tool call it checks files.changed and supervisor.flagged
    // (toolCallConditionState in the hook app). Any other condition before the stop would be ignored, so it fails the
    // setup instead.
    if (node.when && node.moment === "prompt") {
      if (node.type === "council" && node.when.kind === "triage.changeRequested") {
        notes.push(`${name(node)} runs when the prompt asks for a change: Council plans unless triage is confident the prompt asks for none (an unsure or failed triage plans anyway).`);
      } else {
        throw new Error(`${name(node)} has a condition (${conditionText(node.when)}) that the Claude Code hook cannot check when a prompt arrives: there it knows only 'triage.changeRequested', on a council block.`);
      }
    }
    if (node.when && node.moment === "tool") {
      const problem = toolCallConditionProblem(node.when);
      if (problem) throw new Error(`${name(node)} has a condition (${conditionText(node.when)}) that the Claude Code hook cannot check at a tool call: ${problem}`);
    }
    // Sealed prompts and pinned models need Notched's Official path (server-side prompts, guaranteed models), which
    // does not exist yet. Running without them would not be the edition that was researched.
    const prompts = [node.prompt, node.judge?.prompt, ...(node.members ?? []).map((member) => member.prompt)].filter(Boolean);
    if (prompts.some((prompt) => prompt && "sealed" in prompt)) throw new Error(`${name(node)} uses a sealed prompt, which only runs through Notched's Official path; that is not available on this machine yet.`);
    const models = [node.model, node.judge?.model, ...(node.members ?? []).map((member) => member.model)].filter(Boolean);
    const pinned = models.find((model) => model?.pinned);
    if (pinned) throw new Error(`${name(node)} pins the model '${pinned.pinned}', which only an Official path can guarantee; that is not available on this machine yet.`);
    switch (node.type) {
      case "triage":
      case "council":
        if (!hasSettings(COUNCIL_CONFIG_FILE, true)) throw new Error(`${name(node)} needs Council settings, but there is no ${COUNCIL_CONFIG_FILE} in the project or in Notched's per-machine folder.`);
        setup.plan = true;
        if (node.type === "triage") {
          const threshold = node.settings.threshold;
          if (typeof threshold === "number") {
            // Triage skips planning only when the model is at least this sure either way, so below 0.5 has no meaning.
            if (threshold < 0.5) throw new Error(`${name(node)} sets threshold ${threshold}, but Council's triage needs 0.5 to 1: it skips planning only when the model is at least that sure.`);
            setup.triageThreshold = threshold;
          }
          if (node.prompt || node.model) {
            notes.push(`${name(node)}: triage uses Notched's own triage instructions and the triage models in Council's settings (${COUNCIL_CONFIG_FILE}); this Profile's triage prompt and model are not used yet.${typeof threshold === "number" ? ` Its threshold (${threshold}) replaces the one in Council's settings when triage is set up there.` : ""}`);
          }
        }
        if (node.type === "council") {
          setup.requirements = node.settings.requirements === "guidance" ? "advisory" : "required";
          setup.councilFromProfile = {
            members: (node.members ?? []).map((member) => ({ persona: member.persona, prompt: member.prompt.id, model: member.model.kind })),
            ...(node.judge ? { judge: { prompt: node.judge.prompt.id, model: node.judge.model.kind } } : {}),
            ...(typeof node.settings.maxTodos === "number" ? { maxTodos: node.settings.maxTodos } : {}),
          };
          notes.push(`${name(node)}: Council plans with this Profile's own members and instructions; which model each kind means comes from Notched's Council settings (${COUNCIL_CONFIG_FILE}).`);
        }
        break;
      case "context": {
        const messages = typeof node.settings.conversationMessages === "number" ? node.settings.conversationMessages : undefined;
        const shorten = typeof node.settings.shorten === "boolean" ? node.settings.shorten : undefined;
        const projectNotes = typeof node.settings.projectNotes === "boolean" ? node.settings.projectNotes : undefined;
        setup.contextFromProfile = { ...(messages !== undefined ? { conversationMessages: messages } : {}), ...(shorten !== undefined ? { shorten } : {}), ...(projectNotes !== undefined ? { projectNotes } : {}) };
        const reads = messages === 0 ? "Council reads no earlier conversation, only the prompt" : `Council reads the prompt and the last ${messages ?? 4} conversation messages${shorten === false ? ", each whole while they fit in the total (the newest is cut to its end if it alone is longer)" : ", long ones shortened to their end"}`;
        notes.push(`${name(node)}: ${reads}${projectNotes === false ? ", without what earlier runs taught Notched about the project" : ""}.${node.settings.sessionRecord === true ? " The session record it asks for is not built yet, so it is not used." : ""}`);
        break;
      }
      case "agent-guidance":
        setup.guidance = true;
        break;
      case "supervisor-rules": {
        setup.supervise = true;
        const rules: NonNullable<RunSetup["supervisorRules"]> = {};
        for (const [rule, setting] of Object.entries(node.rules ?? {})) {
          if (!setting?.action && setting?.limit === undefined) continue;
          if (rule === "notched-state" && setting.action && setting.action !== "block") {
            notes.push(`${name(node)}: '${rule}' is Notched's own protection and always blocks; a Profile cannot change it.`);
            continue;
          }
          rules[rule] = { action: setting.action ?? DEFAULT_RULE_ACTIONS[rule] ?? "nudge", ...(setting.limit !== undefined ? { limit: setting.limit } : {}) };
        }
        ruleBlocks.push({ block: node.blockId, ...(node.when ? { when: node.when } : {}), rules });
        if (node.when) notes.push(`${name(node)}: its rule settings apply only on tool calls where ${conditionText(node.when)} holds${conditionScope(node.when, false)}.`);
        break;
      }
      case "quick-check": {
        if (setup.quickCheck) throw new Error(`${name(node)} is this edition's second quick-check block; the Claude Code hook runs one checker per edition ('${setup.quickCheck.step}').`);
        const probes = Array.isArray(node.settings.probes) ? node.settings.probes.filter((id): id is string => typeof id === "string") : ["task-drift", "outside-task"];
        const jev = node.settings.jev !== false;
        setup.supervise = true;
        setup.quickCheck = { step: node.blockId, jev, model: { kind: node.model!.kind, ...(node.model!.prefer ? { prefer: node.model!.prefer } : {}) }, probes, screenClaims: node.settings.screenClaims === true };
        notes.push(`${name(node)}: ${probes.length ? `quick yes/no checks while the agent works (${probes.join(", ")})` : "no quick checks while the agent works"}${node.settings.screenClaims === true ? ", and a first look at the agent's claims at the stop" : ""}, answered by ${jev ? `Jev when it is available, otherwise a ${node.model!.kind} model` : `a ${node.model!.kind} model`}.`);
        break;
      }
      case "supervisor-model": {
        if (!hasSettings(SUPERVISOR_CONFIG_FILE, true)) throw new Error(`${name(node)} asks a model when a rule flags the run, which uses the Supervisor settings, but there is no ${SUPERVISOR_CONFIG_FILE} in the project or in Notched's per-machine folder.`);
        if (!graph.nodes.some((item) => item.type === "supervisor-rules" || item.type === "quick-check")) throw new Error(`${name(node)} looks when the run is flagged, but this Profile has no supervisor-rules or quick-check block, so nothing can flag it.`);
        if (node.settings.steer === true) {
          if (setup.steering) throw new Error(`${name(node)} is this edition's second steering block; the Claude Code hook runs one ('${setup.steering.step}').`);
          const escalateOn = Array.isArray(node.settings.escalateOn) ? node.settings.escalateOn.filter((rule): rule is string => typeof rule === "string") : ["task-drift", "outside-task", "watch"];
          const maxLooks = typeof node.settings.maxLooks === "number" ? node.settings.maxLooks : 4;
          setup.supervise = true;
          setup.steering = { step: node.blockId, model: { kind: node.model!.kind, ...(node.model!.prefer ? { prefer: node.model!.prefer } : {}) }, escalateOn, preventive: node.settings.preventive === true, canStop: node.settings.canStop === true, maxLooks, ...(node.prompt && "text" in node.prompt ? { prompt: node.prompt.id } : {}), ...(node.when ? { when: node.when } : {}) };
          notes.push(`${name(node)}: when ${escalateOn.join(", ")} flags the run${node.settings.preventive === true ? ", and once at the first milestone" : ""}, a ${node.model!.kind} model reads the diff since the run started and steers${node.settings.canStop === true ? " (it may hold the agent's next edit once)" : ""}; at most ${maxLooks} looks per run. Model judgment, not proof.`);
          break;
        }
        // The hook runs one escalation per edition; a second one would be dropped without a word.
        if (setup.supervisorModel) throw new Error(`${name(node)} is this Profile's second supervisor-model block; the Claude Code hook runs one per strictness level ('${setup.supervisorModel.block}').`);
        const escalateOn = Array.isArray(node.settings.escalateOn) ? node.settings.escalateOn.filter((rule): rule is string => typeof rule === "string") : [];
        setup.supervise = true;
        setup.supervisorModel = { block: node.blockId, escalateOn, ...(node.when ? { when: node.when } : {}) };
        const only = node.when ? ` and ${conditionText(node.when)} holds at that call${conditionScope(node.when, true)}` : "";
        notes.push(`${name(node)}: when ${escalateOn.length ? `${escalateOn.join(", ")} flags` : "a rule flags"} the run${only}, Supervisor's model (${SUPERVISOR_CONFIG_FILE}) looks once at the rule's finding and the recent tool calls (not file contents, the conversation, or the diff) and its advice is added to the message, labelled as model judgment.`);
        break;
      }
      case "checks":
      case "guard":
      case "gate":
        setup.gate = true;
        break;
      case "evaluator":
        if (!hasSettings(SUPERVISOR_CONFIG_FILE, true)) throw new Error(`${name(node)} judges with a model, which uses the Supervisor settings, but there is no ${SUPERVISOR_CONFIG_FILE} in the project or in Notched's per-machine folder.`);
        setup.gate = true;
        break;
      default:
        throw new Error(`${name(node)} is a block the Claude Code hook cannot run yet.`);
    }
  }
  // Rule settings from blocks without a condition hold for every call, merged in order (a later block wins per rule).
  const always: NonNullable<RunSetup["supervisorRules"]> = {};
  for (const item of ruleBlocks) if (!item.when) Object.assign(always, item.rules);
  if (Object.keys(always).length > 0) setup.supervisorRules = always;
  if (ruleBlocks.some((item) => item.when)) {
    setup.supervisorRuleBlocks = ruleBlocks;
    if (ruleBlocks.every((item) => item.when)) notes.push(`Every supervisor-rules block of this Profile has a condition: on a tool call where none holds, every Supervisor rule is off except Notched's own protection (notched-state), and protected paths still apply.`);
  }
  const edition = entry.intensities.find((item) => item.id === editionId);
  notes.unshift(`This run follows ${edition?.editionName ?? `${entry.displayName} · ${editionId}`} (${edition?.editionId ?? editionId}, version ${entry.version}, chosen in ${chosenIn}): ${describeSetup(setup)}.`);
  return { ...setup, notes };
}

/** What a Supervisor rule does when an edition names it without an action: the hook's defaults, also shown by Desktop. */
export const DEFAULT_RULE_ACTIONS: Readonly<Record<string, "nudge" | "block">> = {
  "notched-state": "block",
  "skip-verification": "block",
  "check-changed": "block",
  "repeat-without-change": "nudge",
  "test-disabled": "nudge",
  "edit-churn": "nudge",
};

export function setupForIntensity(entry: LibraryEntry, intensityId: string, projectRoot: string, chosenIn = "the project's notched.profile.json", options: EditionSetupOptions = {}): RunSetup {
  const hasSettings = options.hasSettings ?? settingsIn(projectRoot);
  const intensity = entry.package.intensityVariants.find((item) => item.id === intensityId);
  if (!intensity) throw new Error(`Profile ${entry.profileId}@${entry.version} has no intensity '${intensityId}'.`);
  const notes: string[] = [];
  const setup: RunSetup = {
    profile: { profileId: entry.profileId, version: entry.version, intensityId, packageHash: entry.packageHash },
    plan: false,
    supervise: false,
    gate: false,
    requirements: "required",
  };
  for (const step of intensity.steps) {
    const name = `Profile step '${step.id}' (${step.role})`;
    switch (step.role) {
      case "builder":
        break;
      case "council": {
        const mode = step.settings?.requirements ?? "required";
        if (typeof mode !== "string" || !REQUIREMENT_MODES.has(mode)) throw new Error(`${name} has requirements setting '${String(mode)}'; this hook understands 'required' and 'advisory'.`);
        if (!hasSettings(COUNCIL_CONFIG_FILE, step.mandatory === true)) {
          if (step.mandatory) throw new Error(`${name} is mandatory, but there is no ${COUNCIL_CONFIG_FILE} in the project or in Notched's per-machine folder.`);
          notes.push(`${name} was skipped: there is no ${COUNCIL_CONFIG_FILE} in the project or in Notched's per-machine folder.`);
          break;
        }
        setup.plan = true;
        setup.requirements = mode as RunSetup["requirements"];
        break;
      }
      case "supervisor": {
        const review = step.settings?.review ?? "live";
        if (review === "live") {
          setup.supervise = true;
          const extra = liveSupervisorSettings(step.id, step.settings ?? {}, name);
          if (extra.quickCheck) setup.quickCheck = extra.quickCheck;
          if (extra.steering) {
            if (!hasSettings(SUPERVISOR_CONFIG_FILE, true)) throw new Error(`${name} steers with a model, which uses the Supervisor settings, but there is no ${SUPERVISOR_CONFIG_FILE} in the project or in Notched's per-machine folder.`);
            setup.steering = extra.steering;
          }
          notes.push(...extra.notes);
          break;
        }
        if (review !== "final") throw new Error(`${name} has review setting '${String(review)}'; this hook understands 'live' and 'final'.`);
        const blockOn = step.settings?.block ?? "contradicted";
        if (blockOn !== "contradicted" && blockOn !== "unverified") throw new Error(`${name} has block setting '${String(blockOn)}'; this hook understands 'contradicted' and 'unverified'.`);
        if (!hasSettings(SUPERVISOR_CONFIG_FILE, step.mandatory === true)) {
          if (step.mandatory) throw new Error(`${name} is mandatory, but there is no ${SUPERVISOR_CONFIG_FILE} in the project or in Notched's per-machine folder.`);
          notes.push(`${name} was skipped: there is no ${SUPERVISOR_CONFIG_FILE} in the project or in Notched's per-machine folder.`);
          break;
        }
        // The Profile's model choice for the claim check: a kind, and maybe a preferred model, as v2 blocks name them.
        const kind = step.settings?.model;
        const prefer = step.settings?.prefer;
        if (kind !== undefined && !MODEL_KINDS.includes(kind as ModelKind)) throw new Error(`${name} has model setting '${String(kind)}'; a model kind is ${MODEL_KINDS.join(", ")}.`);
        if (prefer !== undefined && (typeof prefer !== "string" || !MODEL_ID.test(prefer) || prefer.length > 120)) throw new Error(`${name} has prefer setting '${String(prefer)}', which is not a provider model id.`);
        if (prefer !== undefined && kind === undefined) throw new Error(`${name} prefers a model but names no model kind; add a model setting (${MODEL_KINDS.join(", ")}).`);
        if (step.settings?.screenclaims === true) {
          // The claims screen uses the edition's checker; a final step can ask for it without live probes.
          setup.quickCheck = setup.quickCheck ? { ...setup.quickCheck, screenClaims: true } : { step: step.id, jev: true, model: { kind: "fast" }, probes: [], screenClaims: true };
          notes.push(`${name}: Jev looks at the agent's claims first when it is available; the larger model checks only what Jev does not confirm.`);
        }
        setup.finalReview = { blockOn, step: step.id, ...(kind !== undefined ? { model: { kind: kind as ModelKind, ...(prefer !== undefined ? { prefer: prefer as string } : {}) } } : {}) };
        if (kind !== undefined) notes.push(`${name}: the claim check asks for a ${String(kind)} model${prefer !== undefined ? `, preferably ${String(prefer)}` : ""}; which model each kind means comes from Notched's Supervisor settings (${SUPERVISOR_CONFIG_FILE}).`);
        break;
      }
      case "gate":
        setup.gate = true;
        break;
      default:
        if (step.mandatory) throw new Error(`${name} is mandatory, but the Claude Code hook cannot run this role yet.`);
        notes.push(`${name} was skipped: the Claude Code hook cannot run this role yet.`);
    }
  }
  const edition = entry.intensities.find((item) => item.id === intensityId)!;
  notes.unshift(`This run follows ${edition.editionName} (${edition.editionId}, version ${entry.version}, chosen in ${chosenIn}): ${describeSetup(setup)}.`);
  return { ...setup, notes };
}


const KINDS = new Set(["fast", "balanced", "strong"]);
const PROBES = new Set(["task-drift", "outside-task"]);

/**
 * A v1 live supervisor step's checker and steering, from flat settings:
 * - `checker`: "jev" (Jev first, then `checkermodel`), a model kind, or "off" (default: off).
 * - `checkermodel`: the kind that answers without Jev (default fast). `probes`: comma-separated, or "none".
 * - `steer`: a model kind (default: no steering); `steerprefer`, `steerpreventive`, `steercanstop`, `steermaxlooks`.
 */
function liveSupervisorSettings(stepId: string, settings: Record<string, string | number | boolean>, name: string): { quickCheck?: NonNullable<RunSetup["quickCheck"]>; steering?: NonNullable<RunSetup["steering"]>; notes: string[] } {
  const notes: string[] = [];
  const out: { quickCheck?: NonNullable<RunSetup["quickCheck"]>; steering?: NonNullable<RunSetup["steering"]>; notes: string[] } = { notes };
  const checker = settings.checker ?? "off";
  if (checker !== "off") {
    if (typeof checker !== "string" || (checker !== "jev" && !KINDS.has(checker))) throw new Error(`${name} has checker setting '${String(checker)}'; use jev, fast, balanced, strong or off.`);
    const kind = checker === "jev" ? (settings.checkermodel ?? "fast") : checker;
    if (typeof kind !== "string" || !KINDS.has(kind)) throw new Error(`${name} has checkermodel setting '${String(kind)}'; a model kind is fast, balanced or strong.`);
    const raw = settings.probes ?? "task-drift,outside-task";
    const probes = raw === "none" ? [] : String(raw).split(",").map((item) => item.trim()).filter(Boolean);
    const unknown = probes.find((item) => !PROBES.has(item));
    if (unknown) throw new Error(`${name} has an unknown probe '${unknown}'; use task-drift, outside-task, or none.`);
    // Own step ids, so Notched Hosted can give the checker and the steering different models for this one v1 step.
    out.quickCheck = { step: `${stepId}.check`, jev: checker === "jev", model: { kind: kind as "fast" }, probes, screenClaims: false };
    notes.push(`${name}: quick yes/no checks while the agent works (${probes.join(", ") || "none"}), answered by ${checker === "jev" ? `Jev when it is available, otherwise a ${kind} model` : `a ${kind} model`}.`);
  }
  const steer = settings.steer;
  if (steer !== undefined) {
    if (typeof steer !== "string" || !KINDS.has(steer)) throw new Error(`${name} has steer setting '${String(steer)}'; a model kind is fast, balanced or strong.`);
    const prefer = settings.steerprefer;
    if (prefer !== undefined && (typeof prefer !== "string" || !MODEL_ID.test(prefer) || prefer.length > 120)) throw new Error(`${name} has steerprefer setting '${String(prefer)}', which is not a provider model id.`);
    const maxLooks = settings.steermaxlooks ?? 4;
    if (typeof maxLooks !== "number" || !Number.isInteger(maxLooks) || maxLooks < 1 || maxLooks > 8) throw new Error(`${name} has steermaxlooks '${String(maxLooks)}'; use a whole number from 1 to 8.`);
    for (const key of ["steerpreventive", "steercanstop"]) if (settings[key] !== undefined && typeof settings[key] !== "boolean") throw new Error(`${name} setting '${key}' must be true or false.`);
    out.steering = { step: `${stepId}.steer`, model: { kind: steer as "fast", ...(typeof prefer === "string" ? { prefer } : {}) }, escalateOn: ["task-drift", "outside-task", "watch"], preventive: settings.steerpreventive === true, canStop: settings.steercanstop === true, maxLooks };
    notes.push(`${name}: when a quick check flags the run${settings.steerpreventive === true ? ", and once at the first milestone" : ""}, a ${steer} model${typeof prefer === "string" ? ` (preferably ${prefer})` : ""} reads the diff since the run started and steers${settings.steercanstop === true ? "; it may hold the agent's next edit once" : ""}. At most ${maxLooks} looks per run.`);
  }
  return out;
}

/**
 * Why the hook cannot check a condition at a tool call, or undefined when it can. Supported there: files.changed (from
 * the run's file-tool events) and supervisor.flagged (from Supervisor's flags in the run so far).
 */
export function toolCallConditionProblem(condition: NonNullable<FlowNode["when"]>): string | undefined {
  switch (condition.kind) {
    case "files.changed":
    case "supervisor.flagged":
      return undefined;
    case "attempt-below":
      return "the attempt number counts the Stop gate's attempts, and a tool call is not one, so 'attempt < N' is checked only at the stop.";
    case "checks.passed":
    case "checks.failed":
      return "the project's checks run only at the stop, so their outcome is not known at a tool call.";
    case "triage.changeRequested":
      return "Council's triage is checked only for a council block when a prompt arrives, and at the stop.";
    default:
      return "this condition is not known at a tool call.";
  }
}

/** What a tool-call condition sees, for the run's notes. */
function conditionScope(condition: NonNullable<FlowNode["when"]>, escalation: boolean): string {
  if (condition.kind === "files.changed") return " (a file the run changed with Write, Edit, MultiEdit or NotebookEdit so far, this call's own target included; a file changed by a Bash command is not seen before the stop)";
  if (condition.kind === "supervisor.flagged") return escalation ? " (flagged earlier in this run or on this call)" : " (flagged earlier in this run; this call's own flags come from these rules)";
  return "";
}

/** A condition as a Profile author writes it. */
function conditionText(condition: NonNullable<FlowNode["when"]>): string {
  switch (condition.kind) {
    case "attempt-below": return `attempt < ${condition.limit}`;
    case "supervisor.flagged": return `supervisor.flagged(${condition.rule})`;
    case "files.changed": return `files.changed(${condition.glob})`;
    default: return condition.kind;
  }
}

export type ClaudeCodeEditionSupport = { runs: true; notes: string[] } | { runs: false; reason: string };

/**
 * Whether the Claude Code hook runs this edition on this machine, with the same check the hook makes for each prompt.
 * `projectRoot` decides where Council and Supervisor settings are looked for (the project, then Notched's per-machine
 * folder). Notes name what runs but is not applied in full yet.
 */
export function claudeCodeEditionSupport(entry: LibraryEntry | LibraryEntryV2, editionId: string, projectRoot: string): ClaudeCodeEditionSupport {
  try {
    const setup = entry.format === "notched.profile/2" ? setupForEditionV2(entry, editionId, projectRoot) : setupForIntensity(entry as LibraryEntry, editionId, projectRoot);
    return { runs: true, notes: (setup.notes ?? []).slice(1) };
  } catch (error) {
    return { runs: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * runs: the hook runs this edition here as things are. needs-setup: the edition itself is fine, but this machine (or
 * project) lacks settings it needs (`missingSettings`); with them it runs, and until then the hook refuses it at setup
 * (`reason`). cannot-run: the edition asks for something the hook cannot do, wherever it runs (`reason`).
 */
export type ClaudeCodeEditionReadiness =
  | { state: "runs"; notes: string[] }
  | { state: "needs-setup"; missingSettings: string[]; reason: string; notes: string[] }
  | { state: "cannot-run"; reason: string };

/**
 * `claudeCodeEditionSupport`, but keeping a Profile problem apart from a setup gap on this machine. When the edition
 * cannot run here, it is checked again as if every settings file it requires were present: if it then runs, only those
 * files are missing; if not, the reason is the Profile's own (a setup gap never hides it). API keys are not part of the
 * hook's setup check, so a missing key is not reported here.
 */
export function claudeCodeEditionReadiness(entry: LibraryEntry | LibraryEntryV2, editionId: string, projectRoot: string): ClaudeCodeEditionReadiness {
  const here = claudeCodeEditionSupport(entry, editionId, projectRoot);
  if (here.runs) return { state: "runs", notes: here.notes };
  const missing = new Set<string>();
  const real = settingsIn(projectRoot);
  const hasSettings: SettingsLookup = (fileName, required) => {
    if (real(fileName, required)) return true;
    if (!required) return false;
    missing.add(fileName);
    return true;
  };
  try {
    const setup = entry.format === "notched.profile/2" ? setupForEditionV2(entry, editionId, projectRoot, undefined, { hasSettings }) : setupForIntensity(entry as LibraryEntry, editionId, projectRoot, undefined, { hasSettings });
    if (missing.size === 0) return { state: "cannot-run", reason: here.reason };
    return { state: "needs-setup", missingSettings: [...missing].sort(), reason: here.reason, notes: (setup.notes ?? []).slice(1) };
  } catch (error) {
    return { state: "cannot-run", reason: error instanceof Error ? error.message : String(error) };
  }
}
