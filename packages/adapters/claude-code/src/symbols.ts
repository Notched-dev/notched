// Which functions, classes and methods a change touched, and where the rest of the project uses them.
//
// A supervising model reading a raw diff sees lines; it does not see that the function whose body changed is called
// from four other files, or that a removed helper is still imported somewhere. This adds that, cheaply and without a
// language server: definitions are found with per-language patterns (brace matching for C-like languages, indentation
// for Python), and uses with `git grep -w` on the same snapshot. It is an approximation: a name can match an unrelated
// symbol, and a definition the patterns miss is simply not listed. Callers treat it as a hint next to the diff, never
// as proof. Idea after Serena's symbol tools (oraios/serena, which uses language servers); our own, simpler build.
import { execFile } from "node:child_process";
import { readTreeFiles } from "./gitObjects.js";
import { promisify } from "node:util";

const run = promisify(execFile);

export type SymbolChangeKind = "changed" | "added" | "removed";

export interface SymbolUse { path: string; line: number; text: string }

export interface SymbolChange {
  kind: SymbolChangeKind;
  name: string;
  /** What the pattern saw: function, class, method, type, ... */
  symbol: string;
  path: string;
  /** In the newer snapshot; for a removed symbol, in the older. */
  startLine: number;
  endLine: number;
  /** Lines elsewhere that name it (outside its own definition), at most `maxUses`. */
  uses: SymbolUse[];
  moreUses: boolean;
  /** The search for its uses did not run or finish (out of time, git failed, name too short): empty `uses` then says nothing. */
  notSearched?: true;
}

export interface SymbolDefinition { name: string; symbol: string; startLine: number; endLine: number }

interface Language { test: RegExp; patterns: Array<{ re: RegExp; symbol: string }>; blocks: "braces" | "indent" }

const C_LIKE_BRACES = "braces" as const;
const LANGUAGES: Language[] = [
  {
    test: /\.(?:[cm]?[jt]sx?)$/i, blocks: C_LIKE_BRACES, patterns: [
      { re: /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/, symbol: "function" },
      { re: /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/, symbol: "class" },
      { re: /^\s*(?:export\s+)?(?:declare\s+)?(?:interface|type|enum)\s+([A-Za-z_$][\w$]*)/, symbol: "type" },
      { re: /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|[A-Za-z_$][\w$]*\s*=>)/, symbol: "function" },
      { re: /^\s+(?:(?:public|private|protected|static|readonly|async|override|get|set)\s+)*(?!if\b|for\b|while\b|switch\b|catch\b|return\b|function\b)([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::\s*[^{]+)?\{\s*$/, symbol: "method" },
    ],
  },
  {
    test: /\.py$/i, blocks: "indent", patterns: [
      { re: /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/, symbol: "function" },
      { re: /^\s*class\s+([A-Za-z_]\w*)/, symbol: "class" },
    ],
  },
  {
    test: /\.go$/i, blocks: C_LIKE_BRACES, patterns: [
      { re: /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/, symbol: "function" },
      { re: /^type\s+([A-Za-z_]\w*)/, symbol: "type" },
    ],
  },
  {
    test: /\.rs$/i, blocks: C_LIKE_BRACES, patterns: [
      { re: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_]\w*)/, symbol: "function" },
      { re: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait)\s+([A-Za-z_]\w*)/, symbol: "type" },
    ],
  },
  {
    test: /\.(?:java|kt|cs)$/i, blocks: C_LIKE_BRACES, patterns: [
      { re: /^\s*(?:(?:public|private|protected|internal|static|final|abstract|sealed|data|open)\s+)*(?:class|interface|enum|record)\s+([A-Za-z_]\w*)/, symbol: "class" },
      { re: /^\s*(?:(?:public|private|protected|internal|static|final|abstract|override|async|virtual|suspend)\s+)+[\w<>\[\],.? ]*?\b([A-Za-z_]\w*)\s*\([^;]*$/, symbol: "method" },
      { re: /^\s*fun\s+(?:<[^>]*>\s*)?(?:[\w.]+\.)?([A-Za-z_]\w*)/, symbol: "function" },
    ],
  },
];

export function languageFor(path: string): Language | undefined {
  return LANGUAGES.find((item) => item.test.test(path));
}

/** Definitions in one file's text, each with the line range it covers (1-based, inclusive). */
export function findDefinitions(path: string, text: string): SymbolDefinition[] {
  const language = languageFor(path);
  if (!language) return [];
  const lines = text.split(/\r?\n/);
  const found: SymbolDefinition[] = [];
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    for (const pattern of language.patterns) {
      const match = pattern.re.exec(line);
      if (!match?.[1]) continue;
      const endLine = language.blocks === "indent" ? indentEnd(lines, index) : braceEnd(lines, index);
      found.push({ name: match[1], symbol: pattern.symbol, startLine: index + 1, endLine });
      break;
    }
  }
  return found;
}

/** The last line of a brace block that opens on `start` (or within the next few lines). Strings and comments are skipped roughly. */
function braceEnd(lines: readonly string[], start: number): number {
  let depth = 0;
  let opened = false;
  for (let index = start; index < lines.length; index++) {
    const code = lines[index]!.replace(/\/\/.*$/, "").replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g, "\"\"");
    for (const char of code) {
      if (char === "{") { depth++; opened = true; } else if (char === "}") depth--;
    }
    if (opened && depth <= 0) return index + 1;
    if (!opened && index - start >= 4) return start + 1; // a declaration without a body (a type alias, an overload)
    if (!opened && /;\s*$/.test(code)) return index + 1;
  }
  return lines.length;
}

function indentEnd(lines: readonly string[], start: number): number {
  const indent = (line: string) => line.length - line.trimStart().length;
  const own = indent(lines[start]!);
  let last = start;
  for (let index = start + 1; index < lines.length; index++) {
    const line = lines[index]!;
    if (!line.trim()) continue;
    if (indent(line) <= own) break;
    last = index;
  }
  return last + 1;
}

interface FileHunks { oldPath: string; newPath: string; oldLines: number[]; newLines: number[] }

/** Changed line numbers per file from a zero-context diff: removed lines in the old file, added lines in the new. */
export function parseHunks(diff: string): FileHunks[] {
  const files: FileHunks[] = [];
  let current: FileHunks | undefined;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) { current = { oldPath: "", newPath: "", oldLines: [], newLines: [] }; files.push(current); continue; }
    if (!current) continue;
    if (line.startsWith("--- ")) { current.oldPath = line === "--- /dev/null" ? "" : line.slice(4).replace(/^a\//, ""); continue; }
    if (line.startsWith("+++ ")) { current.newPath = line === "+++ /dev/null" ? "" : line.slice(4).replace(/^b\//, ""); continue; }
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!hunk) continue;
    const range = (from: number, count: number) => Array.from({ length: count }, (_, offset) => from + offset);
    const oldCount = hunk[2] === undefined ? 1 : Number(hunk[2]);
    const newCount = hunk[4] === undefined ? 1 : Number(hunk[4]);
    current.oldLines.push(...range(Number(hunk[1]), oldCount));
    // A pure deletion has no new lines; mark the line it happened at, so the symbol around it counts as changed.
    current.newLines.push(...(newCount > 0 ? range(Number(hunk[3]), newCount) : [Math.max(1, Number(hunk[3]))]));
  }
  return files;
}

/** The innermost definition containing a line. */
function innermost(definitions: readonly SymbolDefinition[], line: number): SymbolDefinition | undefined {
  let best: SymbolDefinition | undefined;
  for (const item of definitions) {
    if (item.startLine <= line && line <= item.endLine && (!best || item.endLine - item.startLine < best.endLine - best.startLine)) best = item;
  }
  return best;
}

/** Pure part: given both versions of each changed file, which symbols were changed, added or removed. */
export function classifyChanges(files: Array<{ hunks: FileHunks; oldText?: string; newText?: string }>): Array<Omit<SymbolChange, "uses" | "moreUses">> {
  const out: Array<Omit<SymbolChange, "uses" | "moreUses">> = [];
  for (const { hunks, oldText, newText } of files) {
    const path = hunks.newPath || hunks.oldPath;
    if (!languageFor(path)) continue;
    const before = oldText !== undefined && hunks.oldPath ? findDefinitions(hunks.oldPath, oldText) : [];
    const after = newText !== undefined && hunks.newPath ? findDefinitions(hunks.newPath, newText) : [];
    const key = (item: SymbolDefinition) => `${item.symbol}:${item.name}`;
    const beforeKeys = new Set(before.map(key));
    const afterKeys = new Set(after.map(key));
    const seen = new Set<string>();
    for (const line of hunks.newLines) {
      const item = innermost(after, line);
      if (!item || seen.has(key(item))) continue;
      seen.add(key(item));
      out.push({ kind: beforeKeys.has(key(item)) ? "changed" : "added", name: item.name, symbol: item.symbol, path, startLine: item.startLine, endLine: item.endLine });
    }
    for (const item of before) {
      if (afterKeys.has(key(item)) || seen.has(key(item))) continue;
      seen.add(key(item));
      out.push({ kind: "removed", name: item.name, symbol: item.symbol, path: hunks.oldPath, startLine: item.startLine, endLine: item.endLine });
    }
  }
  return out;
}

const tree = (value: string) => /^git-tree:([0-9a-f]{40,64})$/.exec(value)?.[1];

/**
 * The symbols changed between two working-tree fingerprints (see workingTreeFingerprint) and where each changed or
 * removed one is still named. Undefined when it cannot tell (not git trees, git failed, out of time); an empty list
 * when nothing recognisable changed.
 */
export async function symbolChanges(projectRoot: string, from: string, to: string, options: { maxSymbols?: number; maxUses?: number; timeoutMs?: number } = {}): Promise<SymbolChange[] | undefined> {
  const a = tree(from);
  const b = tree(to);
  if (!a || !b) return undefined;
  if (a === b) return [];
  const maxSymbols = options.maxSymbols ?? 12;
  const maxUses = options.maxUses ?? 5;
  const deadline = Date.now() + (options.timeoutMs ?? 3_000);
  const left = () => Math.max(200, deadline - Date.now());
  const git = async (args: string[]) => {
    const limit = left();
    const started = Date.now();
    const { stdout } = await run("git", args, { cwd: projectRoot, timeout: limit, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
    // When this process was busy as the limit passed, Node drops the output of a git that had finished and still reports
    // success. Empty output would then read as "nothing changed" or "named nowhere else". (Timers can fire just early.)
    if (Date.now() - started >= limit - 5) throw new Error("git's time limit passed, so its output may be missing");
    return stdout;
  };
  try {
    const hunks = parseHunks(await git(["diff-tree", "-r", "-p", "-U0", "--no-renames", "--no-color", a, b])).filter((item) => languageFor(item.newPath || item.oldPath)).slice(0, 30);
    // A file that cannot be read must not look like one whose functions were all added or removed: then we cannot tell.
    const specs = hunks.flatMap((item) => [...(item.oldPath ? [`${a}:${item.oldPath}`] : []), ...(item.newPath ? [`${b}:${item.newPath}`] : [])]);
    const texts = await readTreeFiles(projectRoot, specs, left());
    if (texts.includes(undefined)) return undefined;
    const show = (treeId: string, path: string) => (path ? texts[specs.indexOf(`${treeId}:${path}`)] : undefined);
    const files = hunks.map((item) => {
      const [oldText, newText] = [show(a, item.oldPath), show(b, item.newPath)];
      return { hunks: item, ...(oldText === undefined ? {} : { oldText }), ...(newText === undefined ? {} : { newText }) };
    });
    // Changed and removed symbols first: those are the ones whose callers can break.
    const order: Record<SymbolChangeKind, number> = { removed: 0, changed: 1, added: 2 };
    const changes = classifyChanges(files).sort((x, y) => order[x.kind] - order[y.kind]).slice(0, maxSymbols);
    return await Promise.all(changes.map(async (change) => {
      if (change.name.length < 3 || Date.now() > deadline) return { ...change, uses: [], moreUses: false, notSearched: true as const };
      // git grep exits 1 when it finds nothing; anything else (a timeout above all) is a search that did not finish.
      const found = await git(["grep", "-n", "-w", "-I", "--no-color", "-e", change.name, b, "--"]).catch((error: { code?: unknown }) => (error.code === 1 ? "" : undefined));
      if (found === undefined) return { ...change, uses: [], moreUses: false, notSearched: true as const };
      const uses: SymbolUse[] = [];
      let moreUses = false;
      for (const line of found.split("\n")) {
        const match = /^[0-9a-f]+:([^:]+):(\d+):(.*)$/.exec(line);
        if (!match) continue;
        const use = { path: match[1]!, line: Number(match[2]), text: match[3]!.trim().slice(0, 120) };
        if (change.kind !== "removed" && use.path === change.path && use.line >= change.startLine && use.line <= change.endLine) continue;
        if (uses.length >= maxUses) { moreUses = true; break; }
        uses.push(use);
      }
      return { ...change, uses, moreUses };
    }));
  } catch {
    return undefined;
  }
}

/** The changes as text for a model: one line per symbol, its uses indented below. */
export function describeSymbolChanges(changes: readonly SymbolChange[]): string {
  if (changes.length === 0) return "(no functions, classes or methods recognised in the changed lines)";
  return changes.map((item) => {
    const where = item.kind === "removed" ? `${item.path}, was lines ${item.startLine}-${item.endLine}` : `${item.path}:${item.startLine}-${item.endLine}`;
    const head = `- ${item.kind} ${item.symbol} ${item.name} (${where})`;
    if (item.notSearched) return `${head}; not searched for where else it is named`;
    if (item.uses.length === 0) return item.kind === "added" ? head : `${head}; named nowhere else`;
    const label = item.kind === "removed" ? "still named at" : "named at";
    return [`${head}; ${label}:`, ...item.uses.map((use) => `    ${use.path}:${use.line}: ${use.text}`), ...(item.moreUses ? ["    (more)"] : [])].join("\n");
  }).join("\n");
}
