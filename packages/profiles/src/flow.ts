import type { ProfilePackage } from "./profile.js";
import {
  BLOCK_MOMENTS,
  MODEL_KINDS,
  parseCondition,
  parseGuardCheck,
  parseStep,
  type BlockSpec,
  type BlockType,
  type FlowCondition,
  type FlowMoment,
  type GuardCheck,
  type ModelKind,
  type ModelSpec,
  type ProfilePackageV2,
  type PromptSpec,
  type RuleAction,
  type SupervisorRuleId,
} from "./profileV2.js";

/**
 * The single form a runtime consumes: an edition compiled to a graph of nodes and edges, per moment the agent's hooks
 * allow. v2 editions (three ordered lists today) and v1 intensities (today's Notched Core behaviour) compile to the same
 * shape, so runners, receipts, and the bench work the same for both, and free graphs can later be one more input form.
 *
 * Edges today only chain the nodes of one moment in order; a node with a condition is skipped when it does not hold,
 * and the chain continues. A runtime must fail preflight for any node it cannot run, never skip it silently.
 */
export interface ModelChoice {
  kind: ModelKind;
  /** Use this model when the machine can; say so when it falls back. */
  prefer?: string;
  /** Official Profiles only: never swapped; unavailable means preflight fails. */
  pinned?: string;
}

export type ResolvedPrompt = { id: string; text: string } | { id: string; sealed: { ref: string; sha256: string } };

export type FlowNodeType = BlockType | "unsupported";

export interface FlowNode {
  /** Unique in the graph: `<moment>.<index>.<blockId>`. */
  id: string;
  moment: FlowMoment;
  blockId: string;
  type: FlowNodeType;
  /** A runtime that cannot run a mandatory node fails preflight. v2 nodes are always mandatory. */
  mandatory: boolean;
  when?: FlowCondition;
  summary?: string;
  /** Block settings as written (v2), or the equivalent of today's behaviour (v1). */
  settings: Record<string, unknown>;
  prompt?: ResolvedPrompt;
  model?: ModelChoice;
  members?: Array<{ persona: string; prompt: ResolvedPrompt; model: ModelChoice }>;
  judge?: { prompt: ResolvedPrompt; model: ModelChoice };
  /** supervisor-rules: each named rule's action and limit; rules not named keep their built-in default. */
  rules?: Partial<Record<SupervisorRuleId, { action?: RuleAction; limit?: number }>>;
  /**
   * v1 behaviour that lives outside the package today: `council-config` (members from notched.council.json),
   * `supervisor-default-rules` (all live rules at their defaults), `claims-review` (Supervisor's built-in final
   * review), `project-checks` (every project check).
   */
  builtin?: "council-config" | "supervisor-default-rules" | "claims-review" | "project-checks";
  /** guard: the checks Notched runs itself at the stop. */
  guards?: GuardCheck[];
  /** v1 roles this format cannot place (jev, evaluator): kept so a runtime can refuse a mandatory one. */
  role?: string;
}

export interface FlowEdge {
  from: string;
  to: string;
}

export interface FlowGraph {
  format: "notched.profile/1" | "notched.profile/2";
  profileId: string;
  version: string;
  /** The edition (v1: intensity) id within the Profile. */
  editionId: string;
  nodes: FlowNode[];
  edges: FlowEdge[];
  /** First node of each moment that has any. */
  entry: Partial<Record<FlowMoment, string>>;
  budgets?: ProfilePackageV2["budgets"];
}

const MOMENTS: Array<[keyof Pick<ProfilePackageV2["editions"][number], "onPrompt" | "onTool" | "onStop">, FlowMoment]> = [
  ["onPrompt", "prompt"],
  ["onTool", "tool"],
  ["onStop", "stop"],
];

/** Compiles one edition of a validated v2 package. Throws on an unknown edition or a reference the validator would reject. */
export function compileEdition(profile: ProfilePackageV2, editionId: string): FlowGraph {
  const edition = profile.editions.find((item) => item.id === editionId);
  if (!edition) throw new Error(`Profile '${profile.id}@${profile.version}' has no edition '${editionId}'.`);
  const nodes: FlowNode[] = [];
  for (const [key, moment] of MOMENTS) {
    edition[key].forEach((step, index) => {
      const parsed = parseStep(step);
      if (!parsed) throw new Error(`Edition '${editionId}' ${key}[${index}] is not a block reference.`);
      const block = profile.blocks[parsed.block];
      if (!block) throw new Error(`Edition '${editionId}' names undefined block '${parsed.block}'.`);
      if (BLOCK_MOMENTS[block.type] !== moment) throw new Error(`Block '${parsed.block}' cannot run at the ${moment} moment.`);
      const when = parsed.when === undefined ? undefined : parseCondition(parsed.when);
      if (parsed.when !== undefined && !when) throw new Error(`Unknown condition '${parsed.when}'.`);
      nodes.push(nodeFromBlock(profile, parsed.block, block, moment, index, when, parsed.settings));
    });
  }
  const budgets = mergeBudgets(profile.budgets, edition.budgets);
  return withEdges({ format: "notched.profile/2", profileId: profile.id, version: profile.version, editionId, nodes, edges: [], entry: {}, ...(budgets ? { budgets } : {}) });
}

/** An edition's budgets override the package's, per moment and per field. */
function mergeBudgets(base: ProfilePackageV2["budgets"], edition: ProfilePackageV2["budgets"]): ProfilePackageV2["budgets"] | undefined {
  if (!base && !edition) return undefined;
  const merged: NonNullable<ProfilePackageV2["budgets"]> = {};
  for (const key of ["perPrompt", "perStop"] as const) {
    const value = { ...(base?.[key] ?? {}), ...(edition?.[key] ?? {}) };
    if (Object.keys(value).length > 0) merged[key] = value;
  }
  return merged;
}

function nodeFromBlock(profile: ProfilePackageV2, blockId: string, block: BlockSpec, moment: FlowMoment, index: number, when: FlowCondition | undefined, override?: Record<string, unknown>): FlowNode {
  const own = "settings" in block && block.settings ? structuredClone(block.settings) as Record<string, unknown> : {};
  const node: FlowNode = {
    id: `${moment}.${index}.${blockId}`,
    moment,
    blockId,
    type: block.type,
    mandatory: true,
    // Per-edition settings override the block's own, key by key, for this edition only.
    settings: { ...own, ...(override ? structuredClone(override) : {}) },
    ...(when ? { when } : {}),
    ...(block.summary ? { summary: block.summary } : {}),
  };
  if ("prompt" in block && block.prompt) node.prompt = resolvePrompt(profile, block.prompt);
  if ("model" in block && block.model) node.model = modelChoice(block.model);
  if (block.type === "council") {
    node.members = block.members.map((member) => ({ persona: member.persona, prompt: resolvePrompt(profile, member.prompt), model: modelChoice(member.model) }));
    if (block.judge) node.judge = { prompt: resolvePrompt(profile, block.judge.prompt), model: modelChoice(block.judge.model) };
  }
  if (block.type === "guard") node.guards = block.checks.map((check) => parseGuardCheck(check)!).filter(Boolean);
  if (block.type === "supervisor-rules") {
    node.rules = {};
    for (const [rule, setting] of Object.entries(block.rules) as Array<[SupervisorRuleId, NonNullable<(typeof block.rules)[SupervisorRuleId]>]>) {
      node.rules[rule] = typeof setting === "string" ? { action: setting } : { ...setting };
    }
  }
  return node;
}

function resolvePrompt(profile: ProfilePackageV2, id: string): ResolvedPrompt {
  const prompt: PromptSpec | undefined = profile.prompts?.[id];
  if (!prompt) throw new Error(`Undefined prompt '${id}'.`);
  return "text" in prompt ? { id, text: prompt.text } : { id, sealed: { ...prompt.sealed } };
}

function modelChoice(spec: ModelSpec): ModelChoice {
  if (typeof spec === "string") return { kind: spec };
  if ("pinned" in spec) return { kind: spec.kind, pinned: spec.pinned };
  return { kind: spec.kind, ...(spec.prefer ? { prefer: spec.prefer } : {}) };
}

/**
 * Today's behaviour of a v1 intensity, as a graph: council (members from notched.council.json, `requirements` from
 * the step) on prompt; live supervision on tool; project checks, Supervisor's final review, and the gate on stop.
 * The builder step is the agent itself and has no node. jev and evaluator roles become `unsupported` nodes so a runtime
 * refuses a mandatory one, as the hook does today.
 */
export function compileV1Intensity(profile: ProfilePackage, intensityId: string): FlowGraph {
  const intensity = profile.intensityVariants.find((item) => item.id === intensityId);
  if (!intensity) throw new Error(`Profile '${profile.id}@${profile.version}' has no intensity '${intensityId}'.`);
  const byMoment: Record<FlowMoment, Array<Omit<FlowNode, "id">>> = { prompt: [], tool: [], stop: [] };
  let finalReview: Omit<FlowNode, "id"> | undefined;
  let gate = false;
  for (const step of intensity.steps) {
    const base = { blockId: step.id, mandatory: step.mandatory, ...(step.summary ? { summary: step.summary } : {}) };
    switch (step.role) {
      case "builder":
        break;
      case "council": {
        const mode = step.settings?.requirements;
        byMoment.prompt.push({ ...base, moment: "prompt", type: "council", builtin: "council-config", settings: { requirements: mode === "advisory" ? "guidance" : "required" } });
        break;
      }
      case "supervisor":
        if (step.settings?.review === "final") {
          const kind = step.settings?.model;
          const prefer = step.settings?.prefer;
          finalReview = { ...base, moment: "stop", type: "evaluator", builtin: "claims-review", settings: { blocks: step.settings?.block === "unverified" ? "unknown" : "fail" },
            ...(typeof kind === "string" && MODEL_KINDS.includes(kind as ModelKind) ? { model: { kind: kind as ModelKind, ...(typeof prefer === "string" ? { prefer } : {}) } } : {}) };
        } else {
          byMoment.tool.push({ ...base, moment: "tool", type: "supervisor-rules", builtin: "supervisor-default-rules", settings: {} });
        }
        break;
      case "gate":
        gate = true;
        break;
      default:
        byMoment[step.role === "jev" ? "prompt" : "stop"].push({ ...base, moment: step.role === "jev" ? "prompt" : "stop", type: "unsupported", role: step.role, settings: {} });
    }
  }
  // Order on stop matches today's gate: the project's checks, then the final review (it reads their results), then the verdict.
  if (gate) byMoment.stop.unshift({ blockId: "project-checks", mandatory: true, moment: "stop", type: "checks", builtin: "project-checks", settings: {} });
  if (finalReview) byMoment.stop.push(finalReview);
  if (gate) byMoment.stop.push({ blockId: "gate", mandatory: true, moment: "stop", type: "gate", settings: {} });
  const nodes: FlowNode[] = [];
  for (const moment of ["prompt", "tool", "stop"] as FlowMoment[]) {
    byMoment[moment].forEach((node, index) => nodes.push({ ...node, id: `${moment}.${index}.${node.blockId}` }));
  }
  return withEdges({ format: "notched.profile/1", profileId: profile.id, version: profile.version, editionId: intensityId, nodes, edges: [], entry: {} });
}

/** Compiles either format: a v2 edition or a v1 intensity. */
export function compileProfileEdition(profile: ProfilePackage | ProfilePackageV2, editionId: string): FlowGraph {
  return profile.schemaVersion === "notched.profile/2" ? compileEdition(profile, editionId) : compileV1Intensity(profile, editionId);
}

function withEdges(graph: FlowGraph): FlowGraph {
  for (const moment of ["prompt", "tool", "stop"] as FlowMoment[]) {
    const chain = graph.nodes.filter((node) => node.moment === moment);
    if (chain[0]) graph.entry[moment] = chain[0].id;
    for (let index = 1; index < chain.length; index += 1) graph.edges.push({ from: chain[index - 1]!.id, to: chain[index]!.id });
  }
  return graph;
}
