/**
 * Basic command-hook entry point for Claude Code: event log, interception runs, and protected file tools. It has no
 * Stop gate; apps/claude-code-hook adds one using Core. Claude Code runs this once per configured hook event, writing
 * the event JSON to stdin. Usage (see buildHookSettings):
 *
 *   tsx hookEntry.ts [--protect <pattern>]... [--log-dir <dir>] [--no-commands] [--require-run]
 */
import { parseHookArgs } from "./args.js";
import { HOOK_EXIT, runHook, type HookOptions } from "./hook.js";
import { recordHookProcessCrash } from "./crashLog.js";

export async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  return Buffer.concat(chunks).toString("utf8");
}

/** Runs one hook invocation end to end and sets the process exit code. */
export async function runHookProcess(stdin: string, options: HookOptions | string): Promise<void> {
  if (typeof options === "string") {
    // A misconfigured hook must not silently drop protection: block if it may be guarding a tool call or prompt.
    process.stderr.write(`Notched hook is misconfigured: ${options}\n`);
    process.exitCode = /"(PreToolUse|UserPromptSubmit)"/.test(stdin) ? HOOK_EXIT.block : HOOK_EXIT.nonBlockingError;
    return;
  }
  const decision = await runHook(stdin, options);
  if (decision.stdout) process.stdout.write(`${decision.stdout}\n`);
  if (decision.stderr) process.stderr.write(`${decision.stderr}\n`);
  process.exitCode = decision.exitCode;
}

const isMain = process.argv[1] !== undefined && /hookEntry\.[cm]?[jt]s$/.test(process.argv[1]);
if (isMain) {
  // What the crash log needs if anything below throws (see crashLog.ts).
  const crash: { stdin?: string; logDir?: string } = {};
  (async () => {
    const parsed = parseHookArgs(process.argv.slice(2));
    if (typeof parsed !== "string" && parsed.options.logDir !== undefined) crash.logDir = parsed.options.logDir;
    const stdin = await readStdin();
    crash.stdin = stdin;
    await runHookProcess(stdin, typeof parsed === "string" ? parsed : parsed.options);
  })().catch(async (error: unknown) => {
    process.stderr.write(`Notched hook failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = HOOK_EXIT.nonBlockingError;
    // Claude Code carries on; the crash is recorded so doctor and Desktop can show it. This never throws.
    await recordHookProcessCrash({ error, ...crash });
  });
}
