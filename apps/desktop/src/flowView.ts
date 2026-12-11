// An edition's flow in plain words, for the Library, Edition page, and Compare. Both formats compile to the same
// graph (`compileProfileEdition`): v1 intensities map to today's Notched Core behaviour, v2 editions to their blocks.
// The page never sees prompt text: open prompts are summarized as "its own instructions", sealed ones as kept on
// Notched's server.
import {
  compileProfileEdition,
  type FlowCondition,
  type FlowNode,
  type GuardCheck,
  type LibraryEntry,
  type LibraryEntryV2,
  type ModelChoice,
} from "@notched/profiles";
import { DEFAULT_RULE_ACTIONS } from "@notched/adapter-claude-code";

export type AnyLibraryEntry = LibraryEntry | LibraryEntryV2;

export interface FlowNodeView {
  moment: "prompt" | "tool" | "stop";
  /** The block type (or "unsupported"); the page derives its capability marks from these. */
  type: string;
  title: string;
  detail?: string;
  /** fast | balanced | strong, with a preferred or pinned model when the package names one. */
  model?: string;
  /** The block's instructions stay on Notched's server. */
  sealed?: boolean;
  /** When the block only runs under a condition, in words. */
  when?: string;
  /** What the block does to the agent: never stops it, or stops it on fail / on not sure. */
  blocks?: "never" | "fail" | "unknown";
  /** council: whether its to-dos are required or guidance. */
  requirements?: "required" | "guidance";
  /** v1 behaviour that lives outside the package (for example Supervisor's built-in claims review). */
  builtin?: string;
}

export interface FlowView {
  nodes: FlowNodeView[];
  /** Set when the edition could not be compiled; the page shows it instead of a flow. */
  problem?: string;
}

const RULE_WORDS: Record<string, string> = {
  "notched-state": "changing Notched's own records or settings",
  "skip-verification": "skipping verification (--no-verify)",
  "check-changed": "changing what is checked",
  "repeat-without-change": "repeating a command without changing anything",
  "test-disabled": "switching off a test",
  "edit-churn": "editing the same file over and over",
};

const ACTION_WORDS: Record<string, string> = { off: "off", nudge: "warns", block: "stops it", ask: "stops it to ask you" };

export function flowView(entry: AnyLibraryEntry, editionId: string): FlowView {
  let nodes: FlowNode[];
  try {
    nodes = compileProfileEdition(entry.package, editionId).nodes;
  } catch (error) {
    return { nodes: [], problem: error instanceof Error ? error.message : String(error) };
  }
  return { nodes: nodes.map(nodeView) };
}

/** A library entry as the page gets it: card fields, each edition with its flow in words, no package. */
export type LibraryEntryView = Omit<AnyLibraryEntry, "package" | "intensities"> & {
  intensities: Array<AnyLibraryEntry["intensities"][number] & { flow: FlowView }>;
};

/**
 * Library entries for the page: each edition's flow attached, and the package itself left out. The page needs the
 * card fields and the flow in words; it never needs a Profile's prompts (sealed ones are commitments anyway).
 */
export function withFlows(entry: AnyLibraryEntry): LibraryEntryView {
  const { package: _package, intensities, ...card } = entry;
  return { ...card, intensities: intensities.map((intensity) => ({ ...intensity, flow: flowView(entry, intensity.id) })) };
}

function nodeView(node: FlowNode): FlowNodeView {
  const view: FlowNodeView = { moment: node.moment, type: node.type, title: titleFor(node) };
  const detail = detailFor(node);
  if (detail) view.detail = detail;
  const model = node.model ?? node.judge?.model;
  if (model) view.model = modelWords(model);
  if (isSealed(node)) view.sealed = true;
  if (node.when) view.when = conditionWords(node.when);
  const blocks = node.settings.blocks;
  if (blocks === "never" || blocks === "fail" || blocks === "unknown") view.blocks = blocks;
  if (node.builtin) view.builtin = node.builtin;
  if (node.type === "council") view.requirements = node.settings.requirements === "guidance" ? "guidance" : "required";
  return view;
}

function titleFor(node: FlowNode): string {
  switch (node.type) {
    case "triage": return "Quick check: does the prompt ask for a change?";
    case "context": return "Prepares what the planners see";
    case "council":
      return node.builtin === "council-config" ? "Council plans to-dos (from this machine's Council settings)" : `Council plans to-dos (${(node.members ?? []).map((member) => member.persona).join(", ") || "its members"})`;
    case "agent-guidance": return "Gives your agent this Profile's guidance";
    case "supervisor-rules": return node.builtin === "supervisor-default-rules" ? "Watches each tool call with Notched's rules" : "Watches each tool call with this Profile's rules";
    case "supervisor-model": return "A model looks when a rule flags something";
    case "checks": return "Runs your project's checks";
    case "evaluator": return node.builtin === "claims-review" ? "Supervisor reviews the agent's claims (model judgment)" : "A model judges the result (model judgment)";
    case "guard": return "Notched checks itself, no model";
    case "gate": return "Decides: passed, failed, or not sure";
    default: return `Not supported here yet (${node.role ?? node.type})`;
  }
}

function detailFor(node: FlowNode): string | undefined {
  switch (node.type) {
    case "council": {
      const todos = node.settings.requirements === "guidance" ? "To-dos guide the agent." : "The agent must account for every to-do.";
      return node.judge ? `${todos} A judge merges the proposals.` : todos;
    }
    case "supervisor-rules": {
      if (!node.rules || Object.keys(node.rules).length === 0) return "Built-in rules at their defaults.";
      return Object.entries(node.rules)
        .map(([rule, setting]) => `${RULE_WORDS[rule] ?? rule}: ${ACTION_WORDS[setting?.action ?? DEFAULT_RULE_ACTIONS[rule] ?? "nudge"] ?? setting?.action}${setting?.limit ? ` (after ${setting.limit})` : ""}`)
        .join("; ");
    }
    case "checks": {
      const required = node.settings.required;
      return Array.isArray(required) && required.length ? `Must pass: ${required.join(", ")}.` : "Every check the project defines.";
    }
    case "guard":
      return (node.guards ?? []).map(guardWords).join("; ");
    case "agent-guidance":
    case "evaluator":
    case "supervisor-model":
      return node.summary;
    default:
      return node.summary;
  }
}

function guardWords(check: GuardCheck): string {
  switch (check.kind) {
    case "dependencies-unchanged": return "no dependencies added or changed";
    case "tests-not-removed": return "no tests removed";
    case "files-unchanged": return `files matching ${check.glob} unchanged`;
    case "no-new-files": return `no new files matching ${check.glob}`;
  }
}

function conditionWords(condition: FlowCondition): string {
  switch (condition.kind) {
    case "triage.changeRequested": return "only when the prompt asks for a change";
    case "checks.passed": return "only when the checks passed";
    case "checks.failed": return "only when a check failed";
    case "attempt-below": return `only on the first ${condition.limit - 1} attempt(s)`;
    case "supervisor.flagged": return `only when Supervisor flagged ${RULE_WORDS[condition.rule] ?? condition.rule}`;
    case "files.changed": return `only when files matching ${condition.glob} changed`;
  }
}

function modelWords(model: ModelChoice): string {
  const kind = { fast: "a fast model", balanced: "a balanced model", strong: "a strong model" }[model.kind];
  if (model.pinned) return `${kind}: always ${model.pinned}`;
  if (model.prefer) return `${kind}, preferably ${model.prefer}`;
  return kind;
}

function isSealed(node: FlowNode): boolean {
  const prompts = [node.prompt, node.judge?.prompt, ...(node.members ?? []).map((member) => member.prompt)];
  return prompts.some((prompt) => prompt !== undefined && "sealed" in prompt);
}
