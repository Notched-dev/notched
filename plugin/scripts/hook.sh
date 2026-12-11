#!/bin/sh
# Notched's Claude Code hook, as the plugin runs it (hooks/hooks.json). Claude Code runs plugin hooks through sh, on
# Windows too (Git Bash). The hook itself needs Node 22 or newer; without it, the session's start says so once, and
# every other event lets the agent work as if Notched were not there.
root="${CLAUDE_PLUGIN_ROOT:-$(dirname "$0")/..}"
say=""
if [ "$1" = "--say-if-no-node" ]; then
  say=1
  shift
fi
if ! command -v node >/dev/null 2>&1 || ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' >/dev/null 2>&1; then
  cat >/dev/null
  if [ -n "$say" ]; then
    printf '%s\n' '{"systemMessage":"Notched is installed but not running: it needs Node.js 22 or newer (https://nodejs.org). Install it, then start a new Claude Code session."}'
  fi
  exit 0
fi
exec node "$root/apps/claude-code-hook/dist/hook.mjs" "$@"
