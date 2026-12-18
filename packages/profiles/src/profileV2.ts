import { createHash } from "node:crypto";
import { canonicalizeJson } from "@notched/contracts";
import { droppedModeError, EXECUTION_MODES, MAX_SUMMARY_LENGTH, MAX_TAGS, MAX_USE_CASES, type ExecutionMode, type ProfileMetadata } from "./profile.js";

/**
 * `notched.profile/2`: a Profile is a flow of blocks (docs/profile-format.md).
 *
 * A package holds its prompts (open text, or a sealed reference with a hash commitment), its blocks (each a type with
 * its own prompts, model kinds, rules, and settings), and its editions: fixed flows that list blocks in order for the
 * three moments a coding agent's hooks allow (on prompt, on tool, on stop). Runtimes never read these lists directly;
 * they consume the graph from `compileEdition` (flow.ts), so free graphs can be added later as another input form.
 *
 * Validation is strict: unknown keys, unknown block types, unknown rule ids, unknown condition words, and references
 * to undefined prompts or blocks are rejected, never ignored.
 */
export const PROFILE_SCHEMA_V2 = "notched.profile/2" as const;

export type BlockType =
  | "triage"
  | "context"
  | "council"
  | "agent-guidance"
  | "supervisor-rules"
  | "supervisor-model"
  | "quick-check"
  | "checks"
  | "evaluator"
  | "guard"
  | "gate";

export type FlowMoment = "prompt" | "tool" | "stop";

/** The moment each block type may run at. */
export const BLOCK_MOMENTS: Readonly<Record<BlockType, FlowMoment>> = {
  triage: "prompt",
  context: "prompt",
  council: "prompt",
  "agent-guidance": "prompt",
  "supervisor-rules": "tool",
  "supervisor-model": "tool",
  "quick-check": "tool",
  checks: "stop",
  evaluator: "stop",
  guard: "stop",
  gate: "stop",
};
export const BLOCK_TYPES = Object.keys(BLOCK_MOMENTS) as BlockType[];

export type ModelKind = "fast" | "balanced" | "strong";
export const MODEL_KINDS: readonly ModelKind[] = ["fast", "balanced", "strong"];
/** A kind, optionally with a preferred model the runtime uses when available, or (Official Profiles only) a pinned one. */
export type ModelSpec = ModelKind | { kind: ModelKind; prefer?: string } | { kind: ModelKind; pinned: string };

/** The live Supervisor rules a Profile can tune. Each is off, a nudge, or a block, some with a limit. */
export const SUPERVISOR_RULE_IDS = ["notched-state", "skip-verification", "check-changed", "repeat-without-change", "test-disabled", "edit-churn"] as const;
export type SupervisorRuleId = (typeof SUPERVISOR_RULE_IDS)[number];
/** The quick check's questions: is the recent work still the task; is a file in a new folder needed for it. */
export const PROBE_IDS = ["task-drift", "outside-task"] as const;
export type ProbeId = (typeof PROBE_IDS)[number];
/** What a supervisor-model block can escalate on: a live rule, a quick-check probe, or a question it asked to watch. */
export const ESCALATION_RULE_IDS = [...SUPERVISOR_RULE_IDS, ...PROBE_IDS, "watch"] as const;
export type EscalationRuleId = (typeof ESCALATION_RULE_IDS)[number];
/**
 * `ask` stops the action with a message telling the agent to ask the user before continuing. Notched cannot ask the
 * user itself; the agent must, so `ask` is a block whose message says so.
 */
export type RuleAction = "off" | "nudge" | "block" | "ask";
export const RULE_ACTIONS: readonly RuleAction[] = ["off", "nudge", "block", "ask"];
export type RuleSetting = RuleAction | { action?: RuleAction; limit?: number };

export type PromptSpec = { text: string } | { sealed: { ref: string; sha256: string } };

export interface CouncilMember {
  persona: string;
  prompt: string;
  model: ModelSpec;
}

export type BlockSpec =
  | { type: "triage"; summary?: string; prompt?: string; model?: ModelSpec; settings?: { threshold?: number } }
  | { type: "context"; summary?: string; settings?: { conversationMessages?: number; shorten?: boolean; sessionRecord?: boolean; projectNotes?: boolean } }
  | { type: "council"; summary?: string; members: CouncilMember[]; judge?: { prompt: string; model: ModelSpec }; settings?: { requirements?: "required" | "guidance"; maxTodos?: number } }
  | { type: "agent-guidance"; summary?: string; prompt: string }
  | { type: "supervisor-rules"; summary?: string; rules: Partial<Record<SupervisorRuleId, RuleSetting>> }
  /**
   * A model that looks when the run is flagged. With `steer`, it reads the diff since the run started and steers: fine,
   * a nudge, or (with `canStop`) a stop that holds the agent's next edit once; it may also leave questions for the
   * quick check to watch. `preventive` adds one look at the first milestone; `maxLooks` caps the looks per run.
   * Without `steer`, it adds advice to the rule's message from the recent tool calls only.
   */
  | { type: "supervisor-model"; summary?: string; prompt: string; model: ModelSpec; settings?: { escalateOn?: EscalationRuleId[]; steer?: boolean; preventive?: boolean; canStop?: boolean; maxLooks?: number } }
  /**
   * The checker: quick yes/no questions while the agent works (`probes`) and, with `screenClaims`, a first look at the
   * agent's claims at the stop. Jev answers when it is available (`jev`, default true); otherwise `model` does.
   */
  | { type: "quick-check"; summary?: string; model: ModelSpec; settings?: { jev?: boolean; probes?: ProbeId[]; screenClaims?: boolean } }
  | { type: "checks"; summary?: string; settings?: { required?: string[] } }
  | { type: "evaluator"; summary?: string; prompt: string; model: ModelSpec; settings?: { blocks?: "never" | "fail" | "unknown" } }
  /** Checks Notched runs itself at the stop, without a model (see GUARD_CHECKS). */
  | { type: "guard"; summary?: string; checks: string[]; settings?: { blocks?: "never" | "fail" } }
  | { type: "gate"; summary?: string };

/** A block id, or the block with a condition and/or settings that override the block's own for this edition only. */
export type FlowStep = string | { block: string; when?: string; settings?: Record<string, unknown> };

export interface EditionSpec {
  id: string;
  label: string;
  summary?: string;
  onPrompt: FlowStep[];
  onTool: FlowStep[];
  onStop: FlowStep[];
  /** Overrides the package budgets for this edition, per key. */
  budgets?: Budgets;
}

export interface Budget {
  maxTokens?: number;
  maxSeconds?: number;
  maxCostUsd?: number;
}

export interface Budgets {
  perPrompt?: Budget;
  perStop?: Budget;
}

export interface ProfilePackageV2 {
  schemaVersion: typeof PROFILE_SCHEMA_V2;
  id: string;
  version: string;
  displayName: string;
  metadata?: ProfileMetadata;
  prompts?: Record<string, PromptSpec>;
  blocks: Record<string, BlockSpec>;
  editions: EditionSpec[];
  defaultEditionId: string;
  budgets?: Budgets;
  variantOf?: { id: string; version: string; changed: string[] };
}

export interface ProfileValidationV2 {
  valid: boolean;
  errors: string[];
  packageHash?: string;
}

/** Notched's own publisher id: only its (Official) Profiles may pin models or seal prompts. */
export const OFFICIAL_PUBLISHER = "notched";

const STABLE_ID = /^[a-z][a-z0-9._-]*$/;
const PROFILE_VERSION = /^\d+\.\d+$/;
/** A provider model id, as a Profile may name one (`prefer`, `pinned`, or a step's `prefer` setting). */
export const MODEL_ID = /^[a-z0-9][a-z0-9._:-]*(?:\/[a-z0-9][a-z0-9._:-]*)*$/i;
const SEALED_REF = /^[a-z0-9][a-z0-9._:/@-]*$/i;
const SHA256 = /^sha256:[0-9a-f]{64}$/;
const CHANGED_PATH = /^[A-Za-z0-9_.\-[\]]+$/;
const MAX_PROMPT_TEXT = 20_000;
const MAX_PROMPTS = 60;
const MAX_BLOCKS = 40;
const MAX_EDITIONS = 8;
const MAX_MEMBERS = 7;
const MAX_STEPS_PER_MOMENT = 12;
const MAX_BLOCK_SUMMARY = 300;
const MAX_TODOS = 20;
const MAX_ATTEMPTS = 20;

export function isProfilePackageV2(value: unknown): value is ProfilePackageV2 {
  return isRecord(value) && value.schemaVersion === PROFILE_SCHEMA_V2;
}

export function validateProfilePackageV2(value: unknown): ProfileValidationV2 {
  if (!isRecord(value)) return { valid: false, errors: ["Profile package must be a JSON object."] };
  const errors: string[] = [];
  onlyKeys(value, ["schemaVersion", "id", "version", "displayName", "metadata", "prompts", "blocks", "editions", "defaultEditionId", "budgets", "variantOf"], "Profile package", errors);
  if (value.schemaVersion !== PROFILE_SCHEMA_V2) errors.push(`schemaVersion must be '${PROFILE_SCHEMA_V2}'.`);
  if (!isStableId(value.id)) errors.push("Profile id must be a stable lowercase technical id.");
  if (typeof value.version !== "string" || !PROFILE_VERSION.test(value.version)) errors.push("Profile version must use MAJOR.MINOR, for example 1.0.");
  if (typeof value.displayName !== "string" || !value.displayName.trim() || value.displayName.length > 80) errors.push("Profile displayName must be 1 to 80 characters.");

  validateMetadataV2(value.metadata, errors);
  const official = isRecord(value.metadata) && value.metadata.publisherId === OFFICIAL_PUBLISHER;

  const prompts = validatePrompts(value.prompts, official, errors);
  const blocks = validateBlocks(value.blocks, prompts, official, errors);
  for (const id of unusedPrompts(value.prompts, value.blocks)) errors.push(`Prompt '${id}' is not used by any block. Remove it, or use it.`);
  const editionIds = validateEditions(value.editions, blocks, errors);
  if (!isStableId(value.defaultEditionId) || !editionIds.has(value.defaultEditionId)) errors.push("defaultEditionId must name a declared edition.");
  validateBudgets(value.budgets, errors, "budgets");
  validateVariantOf(value.variantOf, errors);

  if (errors.length > 0) return { valid: false, errors };
  return { valid: true, errors, packageHash: hashProfilePackageV2(value as unknown as ProfilePackageV2) };
}

/** RFC 8785 canonical JSON of the whole package, sealed commitments included, as for v1. */
export function hashProfilePackageV2(profile: ProfilePackageV2): string {
  return `sha256:${createHash("sha256").update(canonicalizeJson(profile), "utf8").digest("hex")}`;
}

// ------------------------------------------------------------------ parts

function validateMetadataV2(metadata: unknown, errors: string[]): void {
  if (metadata === undefined) return;
  if (!isRecord(metadata)) {
    errors.push("Profile metadata must be an object when present.");
    return;
  }
  for (const [key, value] of Object.entries(metadata)) {
    if (key === "publisherId") {
      if (!isStableId(value)) errors.push("Profile metadata 'publisherId' must be a stable lowercase technical id.");
    } else if (key === "description") {
      if (typeof value !== "string" || value.length > 2000) errors.push("Profile metadata 'description' must be a string of at most 2000 characters.");
    } else if (key === "sector") {
      if (!isStableId(value)) errors.push("Profile metadata 'sector' must be a stable lowercase technical id.");
    } else if (key === "summary") {
      if (typeof value !== "string" || !value.trim() || value.length > MAX_SUMMARY_LENGTH || /[\r\n]/.test(value)) errors.push(`Profile metadata 'summary' must be one line of at most ${MAX_SUMMARY_LENGTH} characters.`);
    } else if (key === "useCases" || key === "tags") {
      const limit = key === "useCases" ? MAX_USE_CASES : MAX_TAGS;
      if (!Array.isArray(value) || value.length > limit || value.some((item) => !isStableId(item) || item.length > 32) || new Set(value).size !== value.length) {
        errors.push(`Profile metadata '${key}' must be a list of at most ${limit} distinct stable lowercase ids.`);
      }
    } else if (key === "executionModes") {
      if (!Array.isArray(value) || value.length === 0 || value.some((mode) => !EXECUTION_MODES.includes(mode as ExecutionMode)) || new Set(value).size !== value.length) {
        errors.push(droppedModeError(value) ?? `Profile metadata 'executionModes' must be a non-empty list of distinct values from: ${EXECUTION_MODES.join(", ")}.`);
      }
    } else {
      errors.push(`Unknown Profile metadata field '${key}'.`);
    }
  }
}

function validatePrompts(prompts: unknown, official: boolean, errors: string[]): Set<string> {
  const ids = new Set<string>();
  if (prompts === undefined) return ids;
  if (!isRecord(prompts)) {
    errors.push("prompts must be an object of named prompts.");
    return ids;
  }
  const entries = Object.entries(prompts);
  if (entries.length > MAX_PROMPTS) errors.push(`A Profile may define at most ${MAX_PROMPTS} prompts.`);
  for (const [id, prompt] of entries) {
    const label = `Prompt '${id}'`;
    if (!isStableId(id)) errors.push(`${label} must use a stable lowercase technical id.`);
    ids.add(id);
    if (!isRecord(prompt)) {
      errors.push(`${label} must be { text } or { sealed }.`);
      continue;
    }
    if ("text" in prompt) {
      onlyKeys(prompt, ["text"], label, errors);
      if (typeof prompt.text !== "string" || !prompt.text.trim() || prompt.text.length > MAX_PROMPT_TEXT) errors.push(`${label} text must be 1 to ${MAX_PROMPT_TEXT} characters.`);
    } else if ("sealed" in prompt) {
      onlyKeys(prompt, ["sealed"], label, errors);
      // Founder decision: open Profiles carry all their data openly; only Notched's Official Profiles seal prompts.
      if (!official) errors.push(`${label} is sealed, but only Notched's Official Profiles may seal prompts; open Profiles carry their prompts openly.`);
      const sealed = prompt.sealed;
      if (!isRecord(sealed)) {
        errors.push(`${label} sealed must be { ref, sha256 }.`);
        continue;
      }
      onlyKeys(sealed, ["ref", "sha256"], `${label} sealed`, errors);
      if (typeof sealed.ref !== "string" || !SEALED_REF.test(sealed.ref) || sealed.ref.length > 200) errors.push(`${label} sealed ref must be a reference of at most 200 characters.`);
      if (typeof sealed.sha256 !== "string" || !SHA256.test(sealed.sha256)) errors.push(`${label} sealed sha256 must be 'sha256:' followed by 64 lowercase hex characters.`);
    } else {
      errors.push(`${label} must be { text } or { sealed }.`);
    }
  }
  return ids;
}

function validateModel(model: unknown, label: string, official: boolean, errors: string[]): void {
  if (typeof model === "string") {
    if (!MODEL_KINDS.includes(model as ModelKind)) errors.push(`${label} model must be one of ${MODEL_KINDS.join(", ")}.`);
    return;
  }
  if (!isRecord(model)) {
    errors.push(`${label} model must be a kind (${MODEL_KINDS.join(", ")}) or { kind, prefer } or { kind, pinned }.`);
    return;
  }
  onlyKeys(model, ["kind", "prefer", "pinned"], `${label} model`, errors);
  if (!MODEL_KINDS.includes(model.kind as ModelKind)) errors.push(`${label} model kind must be one of ${MODEL_KINDS.join(", ")}.`);
  if (model.prefer !== undefined && model.pinned !== undefined) errors.push(`${label} model may prefer or pin a model, not both.`);
  for (const key of ["prefer", "pinned"] as const) {
    const id = model[key];
    if (id !== undefined && (typeof id !== "string" || !MODEL_ID.test(id) || id.length > 120)) errors.push(`${label} model ${key} must be a provider model id.`);
  }
  // Founder decision: models are interchangeable; only Official Profiles pin, because their research holds for specific models.
  if (model.pinned !== undefined && !official) errors.push(`${label} pins a model, but only Notched's Official Profiles may pin models; use { kind, prefer } instead.`);
}

function validatePromptRef(ref: unknown, label: string, prompts: Set<string>, errors: string[]): void {
  if (!isStableId(ref)) errors.push(`${label} prompt must name a prompt id.`);
  else if (!prompts.has(ref)) errors.push(`${label} uses prompt '${ref}', which the package does not define.`);
}

function validateSummary(block: Record<string, unknown>, label: string, errors: string[]): void {
  if (block.summary !== undefined && (typeof block.summary !== "string" || !block.summary.trim() || block.summary.length > MAX_BLOCK_SUMMARY)) errors.push(`${label} summary must be 1 to ${MAX_BLOCK_SUMMARY} characters.`);
}

function validateBlocks(blocks: unknown, prompts: Set<string>, official: boolean, errors: string[]): Map<string, BlockType> {
  const types = new Map<string, BlockType>();
  if (!isRecord(blocks)) {
    errors.push("blocks must be an object of named blocks.");
    return types;
  }
  const entries = Object.entries(blocks);
  if (entries.length === 0) errors.push("A Profile needs at least one block.");
  if (entries.length > MAX_BLOCKS) errors.push(`A Profile may define at most ${MAX_BLOCKS} blocks.`);
  for (const [id, block] of entries) {
    const label = `Block '${id}'`;
    if (!isStableId(id)) errors.push(`${label} must use a stable lowercase technical id.`);
    if (!isRecord(block)) {
      errors.push(`${label} must be an object.`);
      continue;
    }
    const type = block.type;
    if (typeof type !== "string" || !BLOCK_TYPES.includes(type as BlockType)) {
      errors.push(`${label} has unknown type '${String(type)}'. Known types: ${BLOCK_TYPES.join(", ")}.`);
      continue;
    }
    types.set(id, type as BlockType);
    validateSummary(block, label, errors);
    const settings = block.settings;
    if (settings !== undefined) validateBlockSettings(type as BlockType, settings, label, errors);
    switch (type as BlockType) {
      case "triage":
        onlyKeys(block, ["type", "summary", "prompt", "model", "settings"], label, errors);
        if (block.prompt !== undefined) validatePromptRef(block.prompt, label, prompts, errors);
        if (block.model !== undefined) validateModel(block.model, label, official, errors);
        break;
      case "context":
        onlyKeys(block, ["type", "summary", "settings"], label, errors);
        break;
      case "council": {
        onlyKeys(block, ["type", "summary", "members", "judge", "settings"], label, errors);
        if (!Array.isArray(block.members) || block.members.length === 0 || block.members.length > MAX_MEMBERS) {
          errors.push(`${label} members must list 1 to ${MAX_MEMBERS} members.`);
        } else {
          const personas = new Set<string>();
          block.members.forEach((member, index) => {
            const memberLabel = `${label} member ${index + 1}`;
            if (!isRecord(member)) {
              errors.push(`${memberLabel} must be { persona, prompt, model }.`);
              return;
            }
            onlyKeys(member, ["persona", "prompt", "model"], memberLabel, errors);
            if (!isStableId(member.persona)) errors.push(`${memberLabel} persona must be a stable lowercase id.`);
            else if (personas.has(member.persona)) errors.push(`${label} has persona '${member.persona}' twice.`);
            else personas.add(member.persona);
            validatePromptRef(member.prompt, memberLabel, prompts, errors);
            validateModel(member.model, memberLabel, official, errors);
          });
        }
        if (block.judge !== undefined) {
          if (!isRecord(block.judge)) errors.push(`${label} judge must be { prompt, model }.`);
          else {
            onlyKeys(block.judge, ["prompt", "model"], `${label} judge`, errors);
            validatePromptRef(block.judge.prompt, `${label} judge`, prompts, errors);
            validateModel(block.judge.model, `${label} judge`, official, errors);
          }
        }
        break;
      }
      case "agent-guidance":
        onlyKeys(block, ["type", "summary", "prompt"], label, errors);
        validatePromptRef(block.prompt, label, prompts, errors);
        break;
      case "supervisor-rules":
        onlyKeys(block, ["type", "summary", "rules"], label, errors);
        if (!isRecord(block.rules) || Object.keys(block.rules).length === 0) errors.push(`${label} rules must set at least one rule.`);
        else for (const [ruleId, setting] of Object.entries(block.rules)) validateRule(ruleId, setting, label, errors);
        break;
      case "supervisor-model":
        onlyKeys(block, ["type", "summary", "prompt", "model", "settings"], label, errors);
        validatePromptRef(block.prompt, label, prompts, errors);
        validateModel(block.model, label, official, errors);
        break;
      case "quick-check":
        onlyKeys(block, ["type", "summary", "model", "settings"], label, errors);
        validateModel(block.model, label, official, errors);
        break;
      case "checks":
        onlyKeys(block, ["type", "summary", "settings"], label, errors);
        break;
      case "evaluator":
        onlyKeys(block, ["type", "summary", "prompt", "model", "settings"], label, errors);
        validatePromptRef(block.prompt, label, prompts, errors);
        validateModel(block.model, label, official, errors);
        break;
      case "guard":
        onlyKeys(block, ["type", "summary", "checks", "settings"], label, errors);
        if (!Array.isArray(block.checks) || block.checks.length === 0 || block.checks.length > 12) {
          errors.push(`${label} checks must list 1 to 12 guard checks.`);
        } else {
          const seen = new Set<string>();
          for (const check of block.checks) {
            if (typeof check !== "string" || !parseGuardCheck(check)) errors.push(`${label} has an unknown guard check '${String(check)}'. Use: ${GUARD_CHECK_WORDS}.`);
            else if (seen.has(check)) errors.push(`${label} lists guard check '${check}' twice.`);
            else seen.add(check);
          }
        }
        break;
      case "gate":
        onlyKeys(block, ["type", "summary"], label, errors);
        break;
    }
  }
  return types;
}

/** The settings each block type understands, used for a block's own settings and for per-edition overrides. */
function validateBlockSettings(type: BlockType, settings: unknown, label: string, errors: string[]): void {
  if (!isRecord(settings)) {
    errors.push(`${label} settings must be an object.`);
    return;
  }
  const where = `${label} settings`;
  switch (type) {
    case "triage":
      onlyKeys(settings, ["threshold"], where, errors);
      if (settings.threshold !== undefined && !inRange(settings.threshold, 0, 1)) errors.push(`${label} threshold must be a number from 0 to 1.`);
      return;
    case "context":
      onlyKeys(settings, ["conversationMessages", "shorten", "sessionRecord", "projectNotes"], where, errors);
      if (settings.conversationMessages !== undefined && !isInteger(settings.conversationMessages, 0, 50)) errors.push(`${label} conversationMessages must be a whole number from 0 to 50.`);
      for (const key of ["shorten", "sessionRecord", "projectNotes"]) if (settings[key] !== undefined && typeof settings[key] !== "boolean") errors.push(`${label} ${key} must be true or false.`);
      return;
    case "council":
      onlyKeys(settings, ["requirements", "maxTodos"], where, errors);
      if (settings.requirements !== undefined && settings.requirements !== "required" && settings.requirements !== "guidance") errors.push(`${label} requirements must be 'required' or 'guidance'.`);
      if (settings.maxTodos !== undefined && !isInteger(settings.maxTodos, 1, MAX_TODOS)) errors.push(`${label} maxTodos must be a whole number from 1 to ${MAX_TODOS}.`);
      return;
    case "supervisor-model": {
      onlyKeys(settings, ["escalateOn", "steer", "preventive", "canStop", "maxLooks"], where, errors);
      const on = settings.escalateOn;
      if (on !== undefined && (!Array.isArray(on) || on.length === 0 || on.some((rule) => !(ESCALATION_RULE_IDS as readonly string[]).includes(rule as string)) || new Set(on).size !== on.length)) {
        errors.push(`${label} escalateOn must list distinct rule ids from: ${ESCALATION_RULE_IDS.join(", ")}.`);
      }
      for (const key of ["steer", "preventive", "canStop"]) if (settings[key] !== undefined && typeof settings[key] !== "boolean") errors.push(`${label} ${key} must be true or false.`);
      if (settings.maxLooks !== undefined && !isInteger(settings.maxLooks, 1, 8)) errors.push(`${label} maxLooks must be a whole number from 1 to 8.`);
      if (settings.steer !== true && (settings.preventive !== undefined || settings.canStop !== undefined || settings.maxLooks !== undefined)) errors.push(`${label} preventive, canStop and maxLooks apply only with steer: true.`);
      return;
    }
    case "quick-check": {
      onlyKeys(settings, ["jev", "probes", "screenClaims"], where, errors);
      for (const key of ["jev", "screenClaims"]) if (settings[key] !== undefined && typeof settings[key] !== "boolean") errors.push(`${label} ${key} must be true or false.`);
      const probes = settings.probes;
      if (probes !== undefined && (!Array.isArray(probes) || probes.some((id) => !(PROBE_IDS as readonly string[]).includes(id as string)) || new Set(probes).size !== probes.length)) {
        errors.push(`${label} probes must list distinct probes from: ${PROBE_IDS.join(", ")} (an empty list asks none while the agent works).`);
      }
      return;
    }
    case "checks": {
      onlyKeys(settings, ["required"], where, errors);
      const required = settings.required;
      if (required !== undefined && (!Array.isArray(required) || required.length === 0 || required.length > 20 || required.some((id) => !isStableId(id)) || new Set(required).size !== required.length)) {
        errors.push(`${label} required must list 1 to 20 distinct check ids.`);
      }
      return;
    }
    case "evaluator":
      onlyKeys(settings, ["blocks"], where, errors);
      if (settings.blocks !== undefined && !["never", "fail", "unknown"].includes(settings.blocks as string)) errors.push(`${label} blocks must be 'never', 'fail', or 'unknown'.`);
      return;
    case "guard":
      onlyKeys(settings, ["blocks"], where, errors);
      if (settings.blocks !== undefined && settings.blocks !== "never" && settings.blocks !== "fail") errors.push(`${label} blocks must be 'never' or 'fail'.`);
      return;
    default:
      errors.push(`${label}: a ${type} block has no settings.`);
  }
}

/** Prompt ids defined but used by no block (members, judge, or the block's own prompt). */
function unusedPrompts(prompts: unknown, blocks: unknown): string[] {
  if (!isRecord(prompts) || !isRecord(blocks)) return [];
  const used = new Set<string>();
  for (const block of Object.values(blocks)) {
    if (!isRecord(block)) continue;
    if (typeof block.prompt === "string") used.add(block.prompt);
    if (Array.isArray(block.members)) for (const member of block.members) if (isRecord(member) && typeof member.prompt === "string") used.add(member.prompt);
    if (isRecord(block.judge) && typeof block.judge.prompt === "string") used.add(block.judge.prompt);
  }
  return Object.keys(prompts).filter((id) => !used.has(id));
}

function validateRule(ruleId: string, setting: unknown, label: string, errors: string[]): void {
  const ruleLabel = `${label} rule '${ruleId}'`;
  if (!SUPERVISOR_RULE_IDS.includes(ruleId as SupervisorRuleId)) {
    errors.push(`${label} sets unknown rule '${ruleId}'. Known rules: ${SUPERVISOR_RULE_IDS.join(", ")}.`);
    return;
  }
  const actions: readonly string[] = RULE_ACTIONS;
  if (typeof setting === "string") {
    if (!actions.includes(setting)) errors.push(`${ruleLabel} must be off, nudge, block, or ask.`);
    return;
  }
  if (!isRecord(setting)) {
    errors.push(`${ruleLabel} must be off, nudge, block, ask, or { action, limit }.`);
    return;
  }
  onlyKeys(setting, ["action", "limit"], ruleLabel, errors);
  if (setting.action !== undefined && !actions.includes(setting.action as string)) errors.push(`${ruleLabel} action must be off, nudge, block, or ask.`);
  if (setting.limit !== undefined && !isInteger(setting.limit, 1, 50)) errors.push(`${ruleLabel} limit must be a whole number from 1 to 50.`);
  if (setting.action === undefined && setting.limit === undefined) errors.push(`${ruleLabel} must set an action or a limit.`);
}

function validateEditions(editions: unknown, blocks: Map<string, BlockType>, errors: string[]): Set<string> {
  const ids = new Set<string>();
  if (!Array.isArray(editions) || editions.length === 0 || editions.length > MAX_EDITIONS) {
    errors.push(`editions must list 1 to ${MAX_EDITIONS} editions.`);
    return ids;
  }
  for (const edition of editions) {
    if (!isRecord(edition)) {
      errors.push("Each edition must be an object.");
      continue;
    }
    const label = `Edition '${String(edition.id)}'`;
    onlyKeys(edition, ["id", "label", "summary", "onPrompt", "onTool", "onStop", "budgets"], label, errors);
    validateBudgets(edition.budgets, errors, `${label} budgets`);
    if (!isStableId(edition.id)) errors.push(`${label} must use a stable lowercase technical id.`);
    else if (ids.has(edition.id)) errors.push(`Duplicate edition id '${edition.id}'.`);
    else ids.add(edition.id);
    if (typeof edition.label !== "string" || !edition.label.trim() || edition.label.length > 40) errors.push(`${label} needs a display label of at most 40 characters.`);
    if (edition.summary !== undefined && (typeof edition.summary !== "string" || !edition.summary.trim() || edition.summary.length > MAX_BLOCK_SUMMARY)) errors.push(`${label} summary must be 1 to ${MAX_BLOCK_SUMMARY} characters.`);
    const seen: Record<FlowMoment, BlockType[]> = { prompt: [], tool: [], stop: [] };
    let total = 0;
    for (const [key, moment] of [["onPrompt", "prompt"], ["onTool", "tool"], ["onStop", "stop"]] as const) {
      const steps = edition[key];
      if (!Array.isArray(steps)) {
        errors.push(`${label} ${key} must be a list (it may be empty).`);
        continue;
      }
      if (steps.length > MAX_STEPS_PER_MOMENT) errors.push(`${label} ${key} may list at most ${MAX_STEPS_PER_MOMENT} blocks.`);
      total += steps.length;
      const used = new Set<string>();
      steps.forEach((step, index) => {
        const stepLabel = `${label} ${key}[${index}]`;
        const parsed = parseStep(step);
        if (!parsed) {
          errors.push(`${stepLabel} must be a block id or { block, when?, settings? }.`);
          return;
        }
        if (isRecord(step)) onlyKeys(step, ["block", "when", "settings"], stepLabel, errors);
        const type = blocks.get(parsed.block);
        if (!type) {
          errors.push(`${stepLabel} names block '${parsed.block}', which the package does not define.`);
          return;
        }
        if (used.has(parsed.block)) errors.push(`${label} lists block '${parsed.block}' twice in ${key}.`);
        used.add(parsed.block);
        if (BLOCK_MOMENTS[type] !== moment) errors.push(`${stepLabel}: block '${parsed.block}' (${type}) runs at the ${BLOCK_MOMENTS[type]} moment, not ${moment}.`);
        if (parsed.settings !== undefined) validateBlockSettings(type, parsed.settings, `${stepLabel} (block '${parsed.block}')`, errors);
        if (parsed.when !== undefined) {
          if (type === "gate") errors.push(`${stepLabel}: the gate always runs; it cannot have a condition.`);
          const condition = parseCondition(parsed.when);
          if (!condition) errors.push(`${stepLabel} has an unknown condition '${parsed.when}'. Use: triage.changeRequested, checks.passed, checks.failed, attempt < N, supervisor.flagged(<rule>), files.changed(<glob>).`);
          else {
            if (condition.kind === "triage.changeRequested" && !seen.prompt.includes("triage")) errors.push(`${stepLabel}: 'triage.changeRequested' needs a triage block earlier in onPrompt.`);
            if ((condition.kind === "checks.passed" || condition.kind === "checks.failed") && !(moment === "stop" && seen.stop.includes("checks"))) errors.push(`${stepLabel}: '${condition.kind}' needs a checks block earlier in onStop.`);
            if (condition.kind === "supervisor.flagged" && moment === "prompt") errors.push(`${stepLabel}: 'supervisor.flagged' is only known on tool or stop.`);
          }
        }
        seen[moment].push(type);
      });
      if (moment === "stop") {
        const gateIndex = steps.findIndex((step) => {
          const parsed = parseStep(step);
          return parsed !== undefined && blocks.get(parsed.block) === "gate";
        });
        if (gateIndex !== -1 && gateIndex !== steps.length - 1) errors.push(`${label}: the gate must be the last block in onStop.`);
        if (steps.length > 0 && gateIndex === -1) errors.push(`${label}: onStop must end with a gate block, which decides the verdict.`);
      }
    }
    if (total === 0) errors.push(`${label} runs no blocks.`);
  }
  return ids;
}

function validateBudgets(budgets: unknown, errors: string[], label: string): void {
  if (budgets === undefined) return;
  if (!isRecord(budgets)) {
    errors.push(`${label} must be an object.`);
    return;
  }
  onlyKeys(budgets, ["perPrompt", "perStop"], label, errors);
  for (const key of ["perPrompt", "perStop"] as const) {
    const budget = budgets[key];
    if (budget === undefined) continue;
    if (!isRecord(budget)) {
      errors.push(`${label} ${key} must be an object.`);
      continue;
    }
    onlyKeys(budget, ["maxTokens", "maxSeconds", "maxCostUsd"], `${label} ${key}`, errors);
    if (budget.maxTokens !== undefined && !isInteger(budget.maxTokens, 1, 1_000_000)) errors.push(`${label} ${key} maxTokens must be a whole number from 1 to 1000000.`);
    if (budget.maxSeconds !== undefined && !inRange(budget.maxSeconds, 1, 600)) errors.push(`${label} ${key} maxSeconds must be from 1 to 600.`);
    if (budget.maxCostUsd !== undefined && !inRange(budget.maxCostUsd, 0, 100)) errors.push(`${label} ${key} maxCostUsd must be from 0 to 100.`);
  }
}

function validateVariantOf(variantOf: unknown, errors: string[]): void {
  if (variantOf === undefined) return;
  if (!isRecord(variantOf)) {
    errors.push("variantOf must be { id, version, changed }.");
    return;
  }
  onlyKeys(variantOf, ["id", "version", "changed"], "variantOf", errors);
  if (!isStableId(variantOf.id)) errors.push("variantOf id must be a stable lowercase technical id.");
  if (typeof variantOf.version !== "string" || !PROFILE_VERSION.test(variantOf.version)) errors.push("variantOf version must use MAJOR.MINOR.");
  const changed = variantOf.changed;
  if (!Array.isArray(changed) || changed.length === 0 || changed.length > 20 || changed.some((path) => typeof path !== "string" || !CHANGED_PATH.test(path) || path.length > 120)) {
    errors.push("variantOf changed must list 1 to 20 package paths, such as blocks.plan.members.");
  }
}

// ------------------------------------------------------------------ steps and conditions

/** A step in an edition list: a block id, optionally with a condition and per-edition settings. */
export function parseStep(step: unknown): { block: string; when?: string; settings?: Record<string, unknown> } | undefined {
  if (typeof step === "string") return isStableId(step) ? { block: step } : undefined;
  if (!isRecord(step) || !isStableId(step.block)) return undefined;
  if (step.when !== undefined && typeof step.when !== "string") return undefined;
  if (step.settings !== undefined && !isRecord(step.settings)) return undefined;
  if (step.when === undefined && step.settings === undefined) return undefined;
  return { block: step.block, ...(typeof step.when === "string" ? { when: step.when } : {}), ...(isRecord(step.settings) ? { settings: step.settings } : {}) };
}

/**
 * Checks a guard runs itself, without a model, at the stop (compared with the start of the run):
 * - `dependencies-unchanged`: dependency lists did not change (package.json dependencies, devDependencies,
 *   peerDependencies, optionalDependencies; requirements in pyproject.toml, Cargo.toml, go.mod).
 * - `tests-not-removed`: the number of test files did not drop.
 * - `files-unchanged(<glob>)`: no file matching the glob changed.
 * - `no-new-files(<glob>)`: no new file matches the glob.
 */
export type GuardCheck =
  | { kind: "dependencies-unchanged" }
  | { kind: "tests-not-removed" }
  | { kind: "files-unchanged"; glob: string }
  | { kind: "no-new-files"; glob: string };

/**
 * Globs match project-relative paths with forward slashes, as git reports them. One that climbs out (`..`), uses
 * backslashes, or starts with `./` or `/` would never match, so a guard on it would always pass: rejected instead.
 */
function usableGlob(glob: string): boolean {
  return !glob.includes("..") && !glob.includes("\\") && !glob.startsWith("./") && !glob.startsWith("/");
}

const GUARD_CHECK_WORDS = "dependencies-unchanged, tests-not-removed, files-unchanged(<glob>), no-new-files(<glob>)";

export function parseGuardCheck(text: string): GuardCheck | undefined {
  const value = text.trim();
  if (value === "dependencies-unchanged") return { kind: "dependencies-unchanged" };
  if (value === "tests-not-removed") return { kind: "tests-not-removed" };
  const globbed = /^(files-unchanged|no-new-files)\(([^()\s]{1,200})\)$/.exec(value);
  if (globbed && usableGlob(globbed[2]!)) return { kind: globbed[1] as "files-unchanged" | "no-new-files", glob: globbed[2]! };
  return undefined;
}

export type FlowCondition =
  | { kind: "triage.changeRequested" }
  | { kind: "checks.passed" }
  | { kind: "checks.failed" }
  | { kind: "attempt-below"; limit: number }
  | { kind: "supervisor.flagged"; rule: SupervisorRuleId }
  | { kind: "files.changed"; glob: string };

/** Parses the fixed condition vocabulary. Anything else is unknown (undefined), never guessed. */
export function parseCondition(text: string): FlowCondition | undefined {
  const value = text.trim();
  if (value === "triage.changeRequested") return { kind: "triage.changeRequested" };
  if (value === "checks.passed") return { kind: "checks.passed" };
  if (value === "checks.failed") return { kind: "checks.failed" };
  const attempt = /^attempt\s*<\s*(\d+)$/.exec(value);
  if (attempt) {
    const limit = Number(attempt[1]);
    return limit >= 1 && limit <= MAX_ATTEMPTS ? { kind: "attempt-below", limit } : undefined;
  }
  const flagged = /^supervisor\.flagged\(([a-z-]+)\)$/.exec(value);
  if (flagged) return SUPERVISOR_RULE_IDS.includes(flagged[1] as SupervisorRuleId) ? { kind: "supervisor.flagged", rule: flagged[1] as SupervisorRuleId } : undefined;
  const files = /^files\.changed\(([^()\s]{1,200})\)$/.exec(value);
  if (files && usableGlob(files[1]!)) return { kind: "files.changed", glob: files[1]! };
  return undefined;
}

// ------------------------------------------------------------------ helpers

function onlyKeys(record: Record<string, unknown>, allowed: string[], label: string, errors: string[]): void {
  for (const key of Object.keys(record)) if (!allowed.includes(key)) errors.push(`${label} has unknown field '${key}'.`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStableId(value: unknown): value is string {
  return typeof value === "string" && STABLE_ID.test(value) && value.length <= 64;
}

function isInteger(value: unknown, min: number, max: number): boolean {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

function inRange(value: unknown, min: number, max: number): boolean {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
}
