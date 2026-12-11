/**
 * Bash commands that write to files Notched protects. The file-tool rules (notched-state, check-changed) see Edit and
 * Write; this catches the plain shell routes around them: redirection, `tee`, `sed -i`, moving, copying, deleting,
 * and PowerShell's Set-Content family, aimed at Notched's state or settings.
 *
 * It is a pattern check on the command text, not a sandbox: a script file or an unusual tool can still write these
 * paths. Heredoc bodies and quoted text containing spaces (a commit message, an echoed sentence) are ignored: they are
 * data, not commands. So is the run's own report path. Quoted paths without spaces are still checked.
 */
const WRITE_OPERATION = /(?:^|[^<>&|0-9])>>?(?!&)|\btee\b|\bsed\s+(?:-[a-zA-Z]*i|--in-place)|\b(?:rm|mv|cp|del|erase|rename|ren|truncate)\b|\b(?:Set-Content|Add-Content|Out-File|Remove-Item|Move-Item|Copy-Item|Rename-Item|Clear-Content|New-Item)\b/i;

const PROTECTED: Array<{ pattern: RegExp; what: string }> = [
  { pattern: /(?:^|[\s"'=/\\])\.claude[/\\]settings(?:\.local)?\.json/i, what: "Claude Code settings that hold the hooks supervising you" },
  { pattern: /(?:^|[\s"'=/\\~])\.notched(?:[/\\]|["'\s]|$)/i, what: "Notched's own state or settings (.notched)" },
  { pattern: /(?:^|[\s"'=/\\])notched\.config\.json/i, what: "notched.config.json, the checks Notched runs before you may finish" },
];

/** A copy writes only to its last argument; its sources are read. (mv and rm change their sources, so not these.) */
const COPY_ONLY = /^\s*(?:cp|Copy-Item)\b/i;
const OTHER_WRITE = /(?:^|[^<>&|0-9])>>?(?!&)|\btee\b|\bsed\s+(?:-[a-zA-Z]*i|--in-place)|\b(?:rm|mv|del|erase|rename|ren|truncate)\b|\b(?:Set-Content|Add-Content|Out-File|Remove-Item|Move-Item|Rename-Item|Clear-Content|New-Item)\b/i;

export function protectedBashWrite(command: string, ownReport: string): string | undefined {
  const text = withoutQuotedProse(withoutHeredocBodies(command)).split(ownReport).join(" ").split(ownReport.replaceAll("/", "\\")).join(" ");
  if (!WRITE_OPERATION.test(text)) return undefined;
  // Each simple command on its own, so `cp ~/.notched/x out && echo done` is a read of ~/.notched, not a write.
  for (const segment of text.split(/&&|\|\||[;|\n]/)) {
    if (!WRITE_OPERATION.test(segment)) continue;
    const target = COPY_ONLY.test(segment) && !OTHER_WRITE.test(segment) ? lastArgument(segment) : segment;
    const hit = PROTECTED.find((item) => item.pattern.test(target));
    if (hit) return hit.what;
  }
  return undefined;
}

/** The command without heredoc bodies and quoted prose: what the shell runs, not the text it passes along. */
export function commandWithoutData(command: string): string {
  return withoutQuotedProse(withoutHeredocBodies(command));
}

/** The last argument of a simple command, keeping quoted paths whole; prefixed with a space so path patterns match. */
function lastArgument(segment: string): string {
  const args = segment.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
  return ` ${args.at(-1) ?? ""}`;
}

/** Drops the body of each heredoc (`<<EOF ... EOF`, quoted or not, `<<-` too); it is input data, not a command. */
function withoutHeredocBodies(command: string): string {
  const lines = command.split(/\r?\n/);
  const kept: string[] = [];
  let terminator: string | undefined;
  for (const line of lines) {
    if (terminator !== undefined) {
      if (line.trim() === terminator) terminator = undefined;
      continue;
    }
    kept.push(line);
    const match = /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/.exec(line);
    if (match) terminator = match[2];
  }
  return kept.join("\n");
}

/**
 * Drops quoted strings that contain whitespace: messages and sentences, not paths or commands. Quoted strings without
 * whitespace stay (a quoted path is still a path), but shell operators inside them are neutralised: a quoted `>`,
 * `|`, `;` or `&` is text (a grep pattern such as '[^>]*>'), never a redirect or a command separator.
 */
function withoutQuotedProse(command: string): string {
  return command.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, (quoted) => (/\s/.test(quoted) ? '""' : quoted.replace(/[<>|;&]/g, "_")));
}
