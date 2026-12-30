import { existsSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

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

export function protectedBashWrite(command: string, ownReport: string, projectRoot?: string): string | undefined {
  const text = withoutQuotedProse(withoutHeredocBodies(command)).split(ownReport).join(" ").split(ownReport.replaceAll("/", "\\")).join(" ");
  if (!WRITE_OPERATION.test(text)) return undefined;
  // Each simple command on its own, so `cp ~/.notched/x out && echo done` is a read of ~/.notched, not a write.
  for (const segment of text.split(/&&|\|\||[;|\n]/)) {
    if (!WRITE_OPERATION.test(segment)) continue;
    const target = COPY_ONLY.test(segment) && !OTHER_WRITE.test(segment) ? lastArgument(segment) : segment;
    const hit = PROTECTED.find((item) => item.pattern.test(target) && !(item.what.startsWith("notched.config.json") && projectRoot !== undefined && !REDIRECTS_PATHS.test(text) && clearlyElsewhere(target, projectRoot)));
    if (hit) return hit.what;
  }
  return undefined;
}

/** Commands that move a file on, or make one path mean another: with these a path does not say where the text ends up. */
const REDIRECTS_PATHS = /\b(?:mv|ln|mklink|subst|mount|rename|ren|Move-Item|Rename-Item)\b|-ItemType|\b(?:Junction|SymbolicLink|HardLink)\b/i;

/**
 * Every notched.config.json named here is a new file in a folder that is not this project's and does not use Notched:
 * a throwaway folder. Only a full, plain path counts. Anything the shell would still work out (a variable, `~`, `..`, a
 * wildcard, a relative path after `cd`) is not clear, and stays protected.
 */
function clearlyElsewhere(segment: string, projectRoot: string): boolean {
  const named = segment.split(/[\s<>]+/).filter((word) => /notched\.config\.json/i.test(word));
  return named.length > 0 && named.every((word) => {
    const quoted = /^(["'])(.*)\1$/.exec(word);
    let path = quoted?.[2] ?? word;
    if (!quoted && path.includes("\\")) return false;
    path = path.replaceAll("\\", "/");
    // Git Bash writes C:/x as /c/x; its other rooted paths (/tmp) are mapped by the shell, not by us.
    if (process.platform === "win32") path = path.replace(/^\/([a-zA-Z])\//, "$1:/");
    if (!(process.platform === "win32" ? /^[a-zA-Z]:\/[\w.\-/]+$/ : /^\/[\w.\-/]+$/).test(path) || path.split("/").some((part) => part.endsWith("."))) return false;
    if (!/\/notched\.config\.json$/i.test(path)) return false;
    try {
      const folder = dirname(path);
      if (existsSync(path) || existsSync(join(folder, ".notched"))) return false;
      // Links are followed for the part that exists; the rest is new.
      let known = folder;
      while (!existsSync(known) && dirname(known) !== known) known = dirname(known);
      const real = `${resolve(realpathSync.native(known), relative(known, folder))}${sep}`.toLowerCase();
      const root = `${realpathSync.native(projectRoot)}${sep}`.toLowerCase();
      return !real.startsWith(root) && !root.startsWith(real);
    } catch {
      return false;
    }
  });
}

/** The command without heredoc bodies and quoted prose: what the shell runs, not the text it passes along. */
export function commandWithoutData(command: string): string {
  return withoutQuotedProse(withoutHeredocBodies(command));
}

/** Commands that only read or pass on the words "notched off". */
const READERS = /^(?:grep|rg|echo|printf|cat|git|gh|sed|awk|Select-String|Write-Output|Write-Host)$/i;
const NOTCHED_PROGRAM = /(?:^|[\\/])(?:notched(?:\.\w+)?|notched-plugin\.mjs|cli[\\/](?:src|dist)[\\/]index\.[cm]?[jt]s)$/i;

/** Whether a command runs `notched off` or `notched on`, also through pnpm, node or `bash -c "..."`. A pattern check, like the rest here. */
export function switchesNotched(command: string): boolean {
  const inner = [...withoutHeredocBodies(command).matchAll(/\s-(?:c|Command)\s+(?:"((?:[^"\\]|\\.)*)"|'([^']*)')/gi)].map((match) => match[1] ?? match[2] ?? "");
  return [commandWithoutData(command), ...inner].some((text) => text.split(/&&|\|\||[;|&\n(){}]/).some((segment) => {
    const words = segment.trim().split(/\s+/).map((word) => word.replace(/^["']|["']$/g, ""));
    if (READERS.test(words[0] ?? "")) return false;
    const at = words.findIndex((word) => NOTCHED_PROGRAM.test(word));
    return at >= 0 && /^(?:on|off)$/i.test(words.slice(at + 1).find((word) => !word.startsWith("-")) ?? "");
  }));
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
