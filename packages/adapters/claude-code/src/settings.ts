import type { AdapterDescriptor } from "@notched/contracts";
import { FILE_TOOL_PATH_FIELDS, isRecord } from "./hookInput.js";
import { NOTCHED_HOOK_MARKERS } from "./install.js";

/** Capability IDs this adapter can claim, and only when the matching hooks are configured. */
export const CLAUDE_CODE_CAPABILITIES = {
  /** Notched receives prompt, tool-result, and stop events for the session. */
  observeEvents: "agent.events.observe",
  /** Notched can deny Read/Write/Edit/MultiEdit/NotebookEdit on protected paths before the tool runs. */
  blockProtectedFileTools: "agent.file-tools.block-protected",
} as const;

const FILE_TOOLS = Object.keys(FILE_TOOL_PATH_FIELDS);
const DEFAULT_MARKERS: readonly string[] = NOTCHED_HOOK_MARKERS;

export interface HookSettingsOptions {
  /** Full command Claude Code runs, e.g. `"<tsx>" "<repo>/packages/adapters/claude-code/src/hookEntry.ts"`. */
  command: string;
  protectedPaths?: readonly string[];
  /** Per-hook timeout in seconds. */
  timeoutSeconds?: number;
  /** Command for the Stop hook only, for example the Core-backed gate in apps/claude-code-hook. Defaults to `command`. */
  stopCommand?: string;
  /** Stop hook timeout in seconds. Checks run inside it, so it must cover them. If it expires, Claude Code lets the stop through. */
  stopTimeoutSeconds?: number;
  /**
   * Command for the UserPromptSubmit hook only, for example apps/claude-code-hook with `--council` so each prompt is
   * planned by Council. Defaults to `command`.
   */
  promptCommand?: string;
  /** UserPromptSubmit timeout in seconds. Council planning runs inside it (about 5 s measured; allow 60). */
  promptTimeoutSeconds?: number;
}

/**
 * Builds the `hooks` section for a Claude Code settings file (for example `.claude/settings.local.json`).
 * Notched does not write settings files itself: installing hooks changes how the user's agent behaves.
 */
export function buildHookSettings(options: HookSettingsOptions): { hooks: Record<string, unknown[]> } {
  const quote = (value: string) => `"${value.replaceAll('"', '\\"')}"`;
  const protect = (options.protectedPaths ?? []).map((pattern) => ` --protect ${quote(pattern)}`).join("");
  const hook = (extra = "", command = options.command, timeout = options.timeoutSeconds ?? 10) => ({ type: "command", command: `${command}${extra}`, timeout });
  const all = (extra = "") => [{ hooks: [hook(extra)] }];
  return {
    hooks: {
      SessionStart: all(),
      UserPromptSubmit: [{ hooks: [hook("", options.promptCommand ?? options.command, options.promptTimeoutSeconds ?? options.timeoutSeconds ?? 10)] }],
      PreToolUse: [{ matcher: FILE_TOOLS.join("|"), hooks: [hook(protect)] }],
      PostToolUse: [{ matcher: "*", hooks: [hook()] }],
      // A failed call (a command that exits non-zero) comes here instead of PostToolUse.
      PostToolUseFailure: [{ matcher: "*", hooks: [hook()] }],
      Stop: [{ hooks: [hook(protect, options.stopCommand ?? options.command, options.stopTimeoutSeconds ?? options.timeoutSeconds ?? 10)] }],
      SubagentStop: all(),
      SessionEnd: all(),
    },
  };
}

export interface HookDetection {
  capabilities: string[];
  notes: string[];
}

/**
 * Reads Claude Code settings objects (user, project, local; Claude Code combines hooks from all of them) and reports
 * which Notched capabilities are configured. Configured is not the same as working: this does not prove Claude Code
 * ran the hooks in a given session. The session event log is that evidence.
 */
export function detectNotchedHooks(settingsSources: readonly unknown[], markers: readonly string[] = DEFAULT_MARKERS): HookDetection {
  const notes: string[] = [];
  if (settingsSources.some((source) => isRecord(source) && source.disableAllHooks === true)) {
    return { capabilities: [], notes: ["A settings source sets disableAllHooks; no hook capability is claimed."] };
  }
  const matchers = (event: string): string[] => {
    const found: string[] = [];
    for (const source of settingsSources) {
      if (!isRecord(source) || !isRecord(source.hooks)) continue;
      const entries = source.hooks[event];
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) {
        if (!isRecord(entry) || !Array.isArray(entry.hooks)) continue;
        const ours = entry.hooks.some((hook) => isRecord(hook) && hook.type === "command" && typeof hook.command === "string" && markers.some((marker) => (hook.command as string).includes(marker)));
        if (ours) found.push(typeof entry.matcher === "string" ? entry.matcher : "");
      }
    }
    return found;
  };
  const covers = (patterns: string[], tool: string) => patterns.some((pattern) => matcherCovers(pattern, tool));

  const capabilities: string[] = [];
  const observed = ["UserPromptSubmit", "Stop"].every((event) => matchers(event).length > 0) && covers(matchers("PostToolUse"), "AnyTool");
  if (observed) capabilities.push(CLAUDE_CODE_CAPABILITIES.observeEvents);
  else notes.push("Event observation needs Notched hooks on UserPromptSubmit, Stop, and PostToolUse for all tools.");

  const pre = matchers("PreToolUse");
  const uncovered = FILE_TOOLS.filter((tool) => !covers(pre, tool));
  if (pre.length > 0 && uncovered.length === 0) {
    capabilities.push(CLAUDE_CODE_CAPABILITIES.blockProtectedFileTools);
    notes.push("Protected-path blocking covers Claude Code's file tools only. Bash, MCP tools, and subprocesses can still read or write protected paths.");
  } else {
    notes.push(`Protected-path blocking needs a Notched PreToolUse hook covering ${uncovered.join(", ") || FILE_TOOLS.join(", ")}.`);
  }
  if (promptCommands(settingsSources, markers).some((command) => /(?:^|\s)--council(?:\s|$)/.test(command))) {
    notes.push("Council planning is configured for prompts: each prompt is sent to the provider in notched.council.json with the user's own key.");
  }
  return { capabilities, notes };
}

/** Notched UserPromptSubmit commands in the given settings sources. */
function promptCommands(settingsSources: readonly unknown[], markers: readonly string[]): string[] {
  const found: string[] = [];
  for (const source of settingsSources) {
    if (!isRecord(source) || !isRecord(source.hooks) || !Array.isArray(source.hooks.UserPromptSubmit)) continue;
    for (const entry of source.hooks.UserPromptSubmit) {
      if (!isRecord(entry) || !Array.isArray(entry.hooks)) continue;
      for (const hook of entry.hooks) {
        if (isRecord(hook) && hook.type === "command" && typeof hook.command === "string" && markers.some((marker) => (hook.command as string).includes(marker))) found.push(hook.command);
      }
    }
  }
  return found;
}

export interface ClaudeCodeAdapterConfiguration {
  version: string;
  /** Observed Claude Code version, for example from `claude --version`. */
  runtimeVersion: string;
  settingsSources: readonly unknown[];
  /** Other capabilities the caller has actually observed for this runtime (for example workspace.read). */
  observedCapabilities?: readonly string[];
}

export function describeClaudeCodeAdapter(configuration: ClaudeCodeAdapterConfiguration): { descriptor: AdapterDescriptor; notes: string[] } {
  const detection = detectNotchedHooks(configuration.settingsSources);
  return {
    descriptor: {
      id: "claude-code",
      version: configuration.version,
      runtimeVersion: configuration.runtimeVersion,
      executionMode: "local",
      capabilities: [...new Set([...(configuration.observedCapabilities ?? []), ...detection.capabilities])].sort(),
    },
    notes: detection.notes,
  };
}

/** Claude Code matchers: empty or `*` match every tool; otherwise the matcher is a regular expression on the tool name. */
function matcherCovers(matcher: string, tool: string): boolean {
  if (matcher === "" || matcher === "*") return true;
  if (tool === "AnyTool") return false;
  try {
    return new RegExp(`^(?:${matcher})$`).test(tool);
  } catch {
    return false;
  }
}
