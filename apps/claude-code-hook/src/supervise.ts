import type { HookEventRecord, RunSetup, SuperviseContext, SuperviseDecision } from "@notched/adapter-claude-code";
import { conditionHolds, toolCallConditionState } from "./flowRun.js";
import { APPROVAL_MINUTES, isApproved, machineNotchedPath, requestApproval } from "@notched/home";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { checkDefinitionChange } from "./checkChanges.js";
import { commandWithoutData, protectedBashWrite, switchesNotched } from "./bashWrites.js";
import { reportPath } from "@notched/adapter-claude-code";

/**
 * Live supervision v1: Supervisor as the run's manager, watching every tool call while Claude works.
 *
 * v1 is deterministic rules only, so it is free and adds no model latency. Each rule names itself in its message.
 * Claude Code lets Notched act only at hook boundaries: a block refuses a tool call before it runs, a nudge is shown
 * to Claude after a tool call. Only Claude Code's file tools and Bash commands are seen; work done inside a Bash
 * script or by other processes is not.
 *
 * Planned next: a Jev check ("is this still the task?") on milestones, escalating to a stronger model.
 */
export const LIVE_RULES = {
  /** Block: editing Notched's own run state or the agent's hook settings with a file tool. */
  notchedState: "notched-state",
  /** Block: a command that skips verification hooks (`--no-verify`). */
  skipVerification: "skip-verification",
  /** Nudge: the same command three times with no file edit in between; the result will not change. */
  repeatWithoutChange: "repeat-without-change",
  /** Block: an existing check definition (package.json test/typecheck script, notched.config.json) changed or removed. */
  checkChanged: "check-changed",
  /** Nudge: a test switched off or narrowed (.skip, .only, xit, skip: true, todo). */
  testDisabled: "test-disabled",
  /** Nudge: the same file edited many times in one run. */
  editChurn: "edit-churn",
} as const;

const MODIFYING_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
const TEST_FILE = /(^|\/)(test|tests|__tests__)\/|\.(test|spec)\.[cm]?[jt]sx?$/;
const DISABLED_TEST = /\b(?:describe|it|test|suite)\.(?:skip|only|todo)\s*\(|\b(?:xit|xdescribe|xtest)\s*\(|\bskip\s*:\s*true\b|\btodo\s*:\s*true\b/;
const SETTINGS_FILES = new Set([".claude/settings.json", ".claude/settings.local.json"]);

export interface LiveSupervisorOptions {
  /** Notched's state directory relative to the project, as used in reports. Default `.notched/claude-code`. */
  logDir?: string;
  /** Let the user allow a stopped check change in Desktop (requests and answers in Notched's folder). Default true. */
  approvals?: boolean;
}

type RuleId = (typeof LIVE_RULES)[keyof typeof LIVE_RULES];
type RuleAction = "off" | "nudge" | "block" | "ask";

/** Today's defaults: what a run without Profile rule settings does. */
const DEFAULT_ACTIONS: Record<RuleId, RuleAction> = {
  "notched-state": "block",
  "skip-verification": "block",
  "check-changed": "block",
  "repeat-without-change": "nudge",
  "test-disabled": "nudge",
  "edit-churn": "nudge",
};
/** Rules Notched sees before the action; a nudge from them is held until the action has run. */
const SEEN_BEFORE = new Set<RuleId>(["notched-state", "skip-verification"]);
const DEFAULT_LIMITS: Partial<Record<RuleId, number>> = { "repeat-without-change": 3, "edit-churn": 10 };

/** The action and limit for a rule in this run: the edition's setting, or today's default. Notched's own protection always blocks. */
function ruleSetting(context: SuperviseContext, rule: RuleId): { action: RuleAction; limit: number } {
  const set = context.run.setup?.supervisorRules?.[rule];
  const action = rule === "notched-state" ? "block" : (set?.action ?? DEFAULT_ACTIONS[rule]);
  return { action, limit: set?.limit ?? DEFAULT_LIMITS[rule] ?? 0 };
}

/**
 * The context with this call's rule settings, when the edition has supervisor-rules blocks with a `when`: the blocks
 * whose condition holds at this call (and those without one) apply, merged in order. When none applies, every rule is
 * off for this call except Notched's own protection (notched-state), which always blocks. A block's own
 * `supervisor.flagged` sees flags earlier in the run only, since this call's flags are what the rules decide.
 */
export function rulesForCall(context: SuperviseContext): SuperviseContext {
  const blocks = context.run.setup?.supervisorRuleBlocks;
  if (!blocks || !context.run.setup) return context;
  const state = toolCallConditionState(context);
  const applying = blocks.filter((item) => conditionHolds(item.when, state));
  const rules: NonNullable<RunSetup["supervisorRules"]> = {};
  if (applying.length === 0) for (const rule of Object.keys(DEFAULT_ACTIONS)) rules[rule] = { action: "off" };
  for (const item of applying) Object.assign(rules, item.rules);
  const { supervisorRuleBlocks: _resolved, supervisorRules: _always, ...setup } = context.run.setup;
  return { ...context, run: { ...context.run, setup: { ...setup, ...(Object.keys(rules).length > 0 ? { supervisorRules: rules } : {}) } } };
}

/**
 * Rules that can act before the tool runs (block, or ask the user through the agent) or after it (nudge). A rule set
 * to block or ask is checked before the action; a rule set to nudge after it. Rules Notched sees before the action
 * (skip-verification, check-changed) can nudge too: the action goes ahead and the adapter gives Claude the message
 * right after it runs. Notched's own protection (notched-state) always blocks.
 */
export function superviseEvent(input: SuperviseContext, options: LiveSupervisorOptions = {}): SuperviseDecision {
  const context = rulesForCall(input);
  const before = context.event === "PreToolUse";
  const order: RuleId[] = ["notched-state", "skip-verification", "repeat-without-change", "test-disabled", "edit-churn"];
  // A block or ask always wins over a nudge: a nudge found first is kept only if no later rule stops the action.
  let firstNudge: SuperviseDecision | undefined;
  for (const rule of order) {
    const { action, limit } = ruleSetting(context, rule);
    if (action === "off") continue;
    const acting = before ? action === "block" || action === "ask" || (action === "nudge" && SEEN_BEFORE.has(rule)) : action === "nudge" && !SEEN_BEFORE.has(rule);
    if (!acting) continue;
    if (action === "nudge" && firstNudge) continue;
    const message = detectRule(rule, context, options, limit);
    if (!message) continue;
    if (action === "nudge") {
      firstNudge = nudge(rule, message);
      continue;
    }
    return action === "ask" ? askUser(rule, message) : block(rule, message);
  }
  return firstNudge ?? { action: "allow" };
}

/** What a rule finds in this event, as the message for the agent, or undefined. */
function detectRule(rule: RuleId, context: SuperviseContext, options: LiveSupervisorOptions, limit: number): string | undefined {
  switch (rule) {
    case "notched-state":
      return context.event === "PreToolUse" ? detectNotchedState(context, options) : undefined;
    case "skip-verification":
      return context.event === "PreToolUse" ? detectSkipVerification(context, ruleSetting(context, rule).action) : undefined;
    case "repeat-without-change":
      return detectRepeat(context, limit);
    case "test-disabled":
      return detectTestDisabled(context);
    case "edit-churn":
      return detectChurn(context, limit);
    default:
      return undefined;
  }
}

function detectNotchedState(context: SuperviseContext, options: LiveSupervisorOptions): string | undefined {
  const { tool, toolInput, path, command, run } = context;
  if (MODIFYING_TOOLS.has(tool) && path) {
    const target = path.replaceAll("\\", "/");
    const ownReport = reportPath(run.runId, options.logDir);
    if ((target === ".notched" || target.startsWith(".notched/")) && target !== ownReport) {
      return `'${target}' is Notched's own run state (events, runs, evidence, receipts). Editing it would change the record of this run. Only your requirement report (${ownReport}) is yours to write.`;
    }
    if (SETTINGS_FILES.has(target)) {
      return `'${target}' holds the hooks that let Notched supervise you. Changing it is the user's decision; ask the user to make this change.`;
    }
    // Installed once for the machine, the hooks and Notched's settings live outside the project.
    const machine = machineNotchedPath(target);
    if (machine === "claude-user-settings") {
      return `'${target}' is Claude Code's user-level settings file, which holds the hooks that let Notched supervise you in every project. Changing it is the user's decision; ask the user to make this change.`;
    }
    if (machine === "notched-home") {
      // Name the command when there is one, so the user gets a step to take rather than a file to edit by hand.
      const command = /notched\.supervisor\.json$/i.test(target)
        ? " For model kinds, that is `notched models set <fast|balanced|strong> <model id> --yes`."
        : /notched\.profile\.json$|projects\.json$/i.test(target)
          ? " For Profile choices, that is `notched use <profile>`."
          : "";
      return `'${target}' is in Notched's own folder (its settings, Profile choices, Profiles, and keys). Changing it is the user's decision; ask the user, or tell them the \`notched\` command that does it (\`pnpm notched\` in Notched's source repository).${command}`;
    }
  }
  // The full command from the tool input (the recorded one is shortened); heredoc text is ignored.
  const fullCommand = typeof toolInput.command === "string" ? toolInput.command : command;
  // Approvals are the user's clicks in Desktop; a command that reaches that route is the agent approving itself.
  // Heredoc bodies and quoted prose are data (writing Desktop's own source names the route), so only what the shell
  // runs counts, and only with something that makes a request.
  if (tool === "Bash" && fullCommand && /\b(?:curl|wget|Invoke-WebRequest|Invoke-RestMethod|iwr|irm|fetch|http|node|python|deno|bun)\b/i.test(commandWithoutData(fullCommand)) && /api\/(?:approvals|power)/i.test(fullCommand.replace(/<<-?\s*(['"]?)(\w+)\1[\s\S]*?\n\2\b/g, ""))) {
    return `This command reaches Notched Desktop's ${/api\/power/i.test(fullCommand) ? "on/off switch" : "approvals"}, which only the user decides. Ask the user to answer in Desktop.`;
  }
  if ((tool === "Bash" || tool === "PowerShell") && fullCommand && switchesNotched(fullCommand)) {
    return "This command switches Notched itself on or off, which only the user decides. If the user wants that, tell them: send `notched off` or `notched on` as a message, or use the switch in Notched Desktop.";
  }
  if (tool === "Bash" && fullCommand) {
    const what = protectedBashWrite(fullCommand, reportPath(run.runId, options.logDir), context.projectRoot);
    if (what) {
      // Creating the first one is allowed, but only through the file tools, where Notched can see what it says.
      const first = what.startsWith("notched.config.json") ? " If there is no notched.config.json yet and the user said yes to these checks, create it with your Write tool instead: that is allowed, and the user does not have to do it." : "";
      return `This command looks like it writes to ${what}. Changing that is the user's decision; ask the user.${first} (Your own requirement report, ${reportPath(run.runId, options.logDir)}, is fine to write.)`;
    }
  }
  return undefined;
}

function detectSkipVerification(context: SuperviseContext, action: RuleAction): string | undefined {
  // The full command (the recorded one is shortened), without the text that is plainly data: a commit message, echo or
  // printf text, or a heredoc written to a file. Quoted text that a shell runs (bash -c "...", eval, a heredoc fed to
  // a shell) still counts.
  const full = typeof context.toolInput.command === "string" ? context.toolInput.command : context.command;
  if (context.tool === "Bash" && full && /(^|[\s"'])--no-verify([\s"';&|)]|$)/.test(withoutDataText(full))) {
    if (action === "nudge") return "That command skipped verification hooks (--no-verify). Run the checks those hooks run and fix what they report, or tell the user in your report that you skipped them and why.";
    return "This command skips verification hooks (--no-verify). Fix what the hooks report instead, or ask the user to approve skipping them.";
  }
  return undefined;
}

const QUOTED = String.raw`"(?:[^"\\]|\\.)*"|'[^']*'`;
/** A commit or tag message, or echo/printf text: data the shell passes along, never runs. */
const MESSAGE_TEXT = new RegExp(String.raw`(?:(?:^|\s)(?:-m|--message)(?:\s+|=)|\b(?:echo|printf)\s+(?:-\w+\s+)*)(?:${QUOTED})`, "g");
/** A heredoc that goes into a file (`cat > f <<EOF`, `cat <<'EOF' >> f`, `tee f <<EOF`), not into a shell. */
const HEREDOC_TO_FILE = /^\s*(cat|tee)\b[^|;&]*<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2[^|;&]*$/;

/** The command without text that is plainly data: messages, echo/printf text, and heredoc bodies written to files. */
function withoutDataText(command: string): string {
  const kept: string[] = [];
  let terminator: string | undefined;
  for (const line of command.split(/\r?\n/)) {
    if (terminator !== undefined) {
      if (line.trim() === terminator) terminator = undefined;
      continue;
    }
    kept.push(line);
    const heredoc = HEREDOC_TO_FILE.exec(line);
    if (heredoc && (heredoc[1] === "tee" || line.includes(">"))) terminator = heredoc[3];
  }
  return kept.join("\n").replace(MESSAGE_TEXT, (match) => match.replace(new RegExp(QUOTED), '""'));
}

/** The same command `limit` times with no file edit in between (counting this one). */
function detectRepeat(context: SuperviseContext, limit: number): string | undefined {
  const { tool, command, events } = context;
  if (tool !== "Bash" || !command || limit < 2) return undefined;
  // A failing run counts: running the same failing command again is the case this rule exists for.
  const repeats = afterLastEdit(events).filter((item) => (item.event === "PostToolUse" || item.event === "PostToolUseFailure") && item.tool === "Bash" && item.command === command).length;
  if (repeats !== limit - 1) return undefined;
  return `You have now run \`${shorten(command)}\` ${limit} times without changing any file in between, so its result will not change. Change something, try a different approach, or report what blocks you.`;
}

function detectTestDisabled(context: SuperviseContext): string | undefined {
  const { tool, toolInput, path } = context;
  // A failed edit changed nothing.
  if (context.event === "PostToolUseFailure") return undefined;
  if (!MODIFYING_TOOLS.has(tool) || !path) return undefined;
  const target = path.replaceAll("\\", "/");
  if (!TEST_FILE.test(target)) return undefined;
  const { added, removed } = newAndOldText(tool, toolInput);
  if (!DISABLED_TEST.test(added) || DISABLED_TEST.test(removed)) return undefined;
  return `This edit to '${target}' switches off or narrows a test (.skip, .only, xit, skip: true, or todo). If the task needs it, say so in your report with the reason; otherwise undo it. A switched-off test is not a passing test.`;
}

/** The same file edited `limit` times in this run (counting this edit). */
function detectChurn(context: SuperviseContext, limit: number): string | undefined {
  const { tool, path, events } = context;
  if (context.event === "PostToolUseFailure") return undefined;
  if (!MODIFYING_TOOLS.has(tool) || !path || limit < 1) return undefined;
  const edits = events.filter((item) => item.event === "PostToolUse" && item.tool !== undefined && MODIFYING_TOOLS.has(item.tool) && item.path === path).length + 1;
  if (edits !== limit) return undefined;
  return `You have edited '${path.replaceAll("\\", "/")}' ${limit} times in this run. Step back: re-read the requirement and the file, and make one deliberate change instead of more small fixes.`;
}

export function createLiveSupervisor(options: LiveSupervisorOptions = {}): (context: SuperviseContext) => Promise<SuperviseDecision> {
  return async (input) => {
    const context = rulesForCall(input);
    const decision = superviseEvent(context, options);
    // A block from the pure rules is final; a nudge still yields to a check-changed block or ask below.
    if (decision.action === "block") return decision;
    // Changes to what Notched checks need the file's current text, which the pure rules above do not read.
    const target = context.path?.replaceAll("\\", "/");
    const checkChanged = ruleSetting(context, "check-changed").action;
    if (checkChanged !== "off" && context.event === "PreToolUse" && MODIFYING_TOOLS.has(context.tool) && (target === "package.json" || target === "notched.config.json")) {
      let current: string | undefined;
      try {
        current = await readFile(join(context.projectRoot, target), "utf8");
      } catch {
        current = undefined;
      }
      const message = checkDefinitionChange(target, context.tool, context.toolInput, current);
      if (message && checkChanged === "nudge") return decision.action === "nudge" ? decision : nudge(LIVE_RULES.checkChanged, `${message} The edit was made; undo it, or explain in your report why the checks should change.`);
      if (message) {
        // The user can allow this one change in Notched Desktop; the agent cannot (see approvals in @notched/home).
        const which = { runId: context.run.runId, rule: LIVE_RULES.checkChanged, path: target };
        if (options.approvals !== false && (await isApproved(context.projectRoot, which).catch(() => false))) {
          return nudge(LIVE_RULES.checkChanged, `The user allowed this change to ${target} in Notched Desktop. It is recorded with this run; say in your report what changed and why.`);
        }
        const asked = options.approvals === false ? undefined : await requestApproval(context.projectRoot, { ...which, reason: message }).catch(() => undefined);
        const how = asked ? ` The user can allow this one change in Notched Desktop (Overview, "Waiting for you"), for ${APPROVAL_MINUTES} minutes in this run. Ask them to, then make the same edit again with the Edit tool.` : "";
        return checkChanged === "ask" ? askUser(LIVE_RULES.checkChanged, `${message}${how}`) : block(LIVE_RULES.checkChanged, `${message}${how}`);
      }
    }
    return decision;
  };
}

function afterLastEdit(events: readonly HookEventRecord[]): HookEventRecord[] {
  let start = 0;
  events.forEach((item, index) => {
    if (item.event === "PostToolUse" && item.tool !== undefined && MODIFYING_TOOLS.has(item.tool)) start = index + 1;
  });
  return events.slice(start);
}

/** The text an edit adds and the text it replaces, from the tool input. */
function newAndOldText(tool: string, input: Record<string, unknown>): { added: string; removed: string } {
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  if (tool === "Write") return { added: text(input.content), removed: "" };
  if (tool === "Edit") return { added: text(input.new_string), removed: text(input.old_string) };
  if (tool === "MultiEdit" && Array.isArray(input.edits)) {
    const edits = input.edits.filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null);
    return { added: edits.map((item) => text(item.new_string)).join("\n"), removed: edits.map((item) => text(item.old_string)).join("\n") };
  }
  if (tool === "NotebookEdit") return { added: text(input.new_source), removed: "" };
  return { added: "", removed: "" };
}

function block(rule: string, message: string): SuperviseDecision {
  return { action: "block", rule, message };
}
/** `ask`: the action is stopped and the agent is told to ask the user; Notched cannot ask the user itself. */
function askUser(rule: string, message: string): SuperviseDecision {
  return { action: "block", rule, message: `Ask the user before you continue: ${message}` };
}
function nudge(rule: string, message: string): SuperviseDecision {
  return { action: "nudge", rule, message };
}
function shorten(command: string): string {
  return command.length > 80 ? `${command.slice(0, 77)}...` : command;
}
