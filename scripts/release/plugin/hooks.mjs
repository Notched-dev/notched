/**
 * The plugin's hooks: the same events, matchers and timeouts as `notched install` (notchedHooks in the adapter's
 * machineInstall.ts; test/pluginBuild.test.ts keeps them equal), run through scripts/hook.sh with --plugin. The session's
 * start also says when Node is missing (--say-if-no-node, read by hook.sh).
 */
export function pluginHooks() {
  const protect = ' --protect ".env" --protect ".env.*"';
  const command = (extra, timeout, sayIfNoNode = false) => ({ type: "command", command: `sh "\${CLAUDE_PLUGIN_ROOT}/scripts/hook.sh"${sayIfNoNode ? " --say-if-no-node" : ""} --plugin${extra}`, timeout });
  return {
    SessionStart: [{ hooks: [command("", 15, true)] }],
    UserPromptSubmit: [{ hooks: [command("", 60)] }],
    PreToolUse: [{ matcher: "Read|Write|Edit|MultiEdit|NotebookEdit|Bash", hooks: [command(protect, 15)] }],
    PostToolUse: [{ matcher: "*", hooks: [command("", 15)] }],
    PostToolUseFailure: [{ matcher: "*", hooks: [command("", 15)] }],
    Stop: [{ hooks: [command(protect, 600)] }],
    SubagentStop: [{ hooks: [command("", 15)] }],
    SessionEnd: [{ hooks: [command("", 15)] }],
  };
}
