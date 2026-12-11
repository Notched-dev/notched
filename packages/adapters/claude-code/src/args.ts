import type { HookOptions } from "./hook.js";

/**
 * Parses hook command arguments: `--protect <pattern>` (repeatable), `--log-dir <dir>`, `--no-commands`,
 * `--require-run`. Flags listed in `passthrough` (with their value counts) are returned separately for the caller.
 * Returns an error string for anything else.
 */
export function parseHookArgs(
  argv: readonly string[],
  passthrough: Readonly<Record<string, number>> = {},
): { options: HookOptions; extra: Record<string, string[]> } | string {
  const protectedPaths: string[] = [];
  const options: HookOptions = { protectedPaths };
  const extra: Record<string, string[]> = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--protect" || arg === "--log-dir") {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) return `${arg} needs a value.`;
      if (arg === "--protect") protectedPaths.push(value);
      else options.logDir = value;
      index += 1;
    } else if (arg === "--no-commands") {
      options.recordCommands = false;
    } else if (arg === "--require-run") {
      options.requireRun = true;
    } else if (Object.hasOwn(passthrough, arg)) {
      const count = passthrough[arg]!;
      const values = argv.slice(index + 1, index + 1 + count);
      if (values.length !== count || values.some((value) => value.startsWith("--"))) return `${arg} needs ${count} value(s).`;
      extra[arg] = values;
      index += count;
    } else {
      return `Unknown argument '${arg}'.`;
    }
  }
  return { options, extra };
}
