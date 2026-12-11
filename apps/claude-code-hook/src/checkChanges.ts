/**
 * Changes to what Notched checks at the stop. Notched runs the project's own `test` and `typecheck` scripts (or its
 * notched.config.json), so an agent that rewrites them (for example `"test": "exit 0"`) would make the Gate pass
 * without the work passing. Adding them for the first time is fine (a new project sets them up); changing or removing
 * an existing one is the user's decision.
 *
 * Only Claude Code's file tools are seen here. A Bash command that rewrites these files is not caught.
 */
const CHECKED_SCRIPTS = ["test", "typecheck"] as const;

export function checkDefinitionChange(path: string, tool: string, toolInput: Record<string, unknown>, current: string | undefined): string | undefined {
  if (current === undefined) return undefined;
  const next = resultingText(tool, toolInput, current);
  if (next === undefined || next === current) return undefined;
  if (path === "notched.config.json") {
    return "This edit changes notched.config.json, which defines the checks Notched runs before you may finish. Changing what is checked is the user's decision; ask the user, or explain in your report why the checks should change.";
  }
  if (path === "package.json") {
    const before = scripts(current);
    const after = scripts(next);
    if (!before || !after) return undefined;
    const changed = CHECKED_SCRIPTS.filter((name) => typeof before[name] === "string" && before[name] !== after[name]);
    if (changed.length === 0) return undefined;
    const names = changed.map((name) => `"${name}"`).join(" and ");
    return `This edit changes or removes the ${names} script in package.json, which Notched runs as a check before you may finish. Changing what is checked is the user's decision; ask the user. If the script itself is broken, say so in your report instead of replacing it.`;
  }
  return undefined;
}

/** The file's text after the edit, or undefined when it cannot be worked out from the tool input. */
function resultingText(tool: string, input: Record<string, unknown>, current: string): string | undefined {
  const text = (value: unknown) => (typeof value === "string" ? value : undefined);
  const apply = (from: string, edit: Record<string, unknown>): string | undefined => {
    const oldString = text(edit.old_string);
    const newString = text(edit.new_string);
    if (oldString === undefined || newString === undefined || !from.includes(oldString)) return undefined;
    return edit.replace_all === true ? from.split(oldString).join(newString) : from.replace(oldString, () => newString);
  };
  if (tool === "Write") return text(input.content);
  if (tool === "Edit") return apply(current, input);
  if (tool === "MultiEdit" && Array.isArray(input.edits)) {
    let result: string | undefined = current;
    for (const edit of input.edits) {
      if (result === undefined || typeof edit !== "object" || edit === null) return undefined;
      result = apply(result, edit as Record<string, unknown>);
    }
    return result;
  }
  return undefined;
}

function scripts(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text.replace(/^﻿/, ""));
    if (typeof value !== "object" || value === null) return undefined;
    const found = (value as { scripts?: unknown }).scripts;
    if (found === undefined) return {};
    return typeof found === "object" && found !== null && !Array.isArray(found) ? (found as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}
