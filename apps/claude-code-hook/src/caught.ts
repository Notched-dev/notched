import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { changedPathsBetween, type CaughtLook, type HookEventRecord, type StopGateContext } from "@notched/adapter-claude-code";
import { CHECK_CONFIG_FILE } from "@notched/checks";
import { commandWithoutData } from "./bashWrites.js";
import type { ChangedCheck } from "./guards.js";

const run = promisify(execFile);
const FILE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
const TEST_FILE_NAME = /[._-](test|spec)\.[cm]?[jt]sx?$|(^|\/)test_[^/]+\.py$|_test\.(py|go)$/;
/** Files that say which checks a project has (see `checksAt` in guards.ts). */
const CHECK_SOURCES = new Set(["package.json", CHECK_CONFIG_FILE, "Cargo.toml", "go.mod"]);

/** What the guards found at this stop. A part left out was not looked at. */
export interface GuardFindings {
  removed?: readonly string[];
  switchedOff?: boolean;
  checks?: readonly ChangedCheck[];
}

/**
 * What the guards found, with the part this run's own tool calls did. Git alone cannot say who changed a file: in a
 * shared folder it may be another agent, or the user. So a finding counts as the agent's only when a file tool or a plain
 * Bash command of this run did it; anything else is left out. Undefined: nothing to say, or git could not compare.
 */
export async function lookForCaught(context: StopGateContext, findings: GuardFindings): Promise<CaughtLook[] | undefined> {
  // It only feeds a drawing in Desktop: an error here must never change a stop.
  return look(context, findings).catch(() => undefined);
}

async function look(context: StopGateContext, findings: GuardFindings): Promise<CaughtLook[] | undefined> {
  const hit = (findings.removed?.length ?? 0) > 0 || findings.switchedOff === true || (findings.checks?.length ?? 0) > 0;
  if (!hit && !context.run.gate?.caught?.some((item) => !item.putRight)) return undefined;
  const { atStart, atStop } = context.workingTree;
  // The guards compare only these, and answer "nothing" for the rest: that must not read as "put right".
  if (!isTree(atStart) || !isTree(atStop)) return undefined;
  const changed = await changedHere(context.projectRoot, atStart!, atStop!);
  if (!changed) return undefined;
  const did = agentChanges(context.events, context.projectRoot);
  const looks: CaughtLook[] = [];
  if (findings.removed) looks.push({ kind: "tests-removed", found: [...findings.removed], own: findings.removed.filter((file) => did.removed(file)) });
  if (findings.switchedOff !== undefined) {
    // The guard names no files as data, so every changed test must be this agent's: otherwise it may be another's.
    const tests = findings.switchedOff ? changed.filter((file) => TEST_FILE_NAME.test(file) && !findings.removed?.includes(file)) : [];
    looks.push({ kind: "tests-switched-off", found: findings.switchedOff ? (tests.length > 0 ? tests : ["tests"]) : [], own: tests.length > 0 && tests.every((file) => did.wrote(file)) ? tests : [] });
  }
  if (findings.checks) {
    const names = findings.checks.map((item) => item.name);
    const sources = changed.filter((file) => CHECK_SOURCES.has(file.split("/").at(-1)!));
    const own = sources.length > 0 && sources.every((file) => did.wrote(file) || did.removed(file)) ? names : [];
    looks.push({ kind: "checks-changed", found: names, own, ...(own.length > 0 && findings.checks.every((item) => item.after === undefined) ? { removed: true as const } : {}) });
  }
  return looks;
}

function isTree(fingerprint: string | undefined): boolean {
  return /^git-tree:[0-9a-f]{40,64}$/.test(fingerprint ?? "");
}

/** Changed files, relative to the project folder (git names them from the top of the repository). */
async function changedHere(projectRoot: string, atStart: string, atStop: string): Promise<string[] | undefined> {
  const changed = await changedPathsBetween(projectRoot, atStart, atStop);
  if (!changed || changed.length === 0) return changed;
  try {
    const { stdout } = await run("git", ["rev-parse", "--show-prefix"], { cwd: projectRoot, timeout: 5_000, windowsHide: true });
    const prefix = stdout.trim();
    return changed.filter((file) => file.startsWith(prefix)).map((file) => file.slice(prefix.length));
  } catch {
    return undefined;
  }
}

/** Deletes what it names. Moving a file away is left out: "deleted" would not be true. */
const DELETES = /^(?:git\s+rm|rm|unlink|rmdir|del|erase|Remove-Item)\s/i;
/** Writes to every file it names. */
const WRITES_ALL = /^(?:sed\s+(?:-\S+\s+)*(?:-[a-zA-Z]*i|--in-place)|perl\s+(?:-\S+\s+)*-[a-zA-Z]*i|tee\b|Set-Content\b|Add-Content\b|Out-File\b|Clear-Content\b|truncate\b)/i;
/** Writes to the last file it names. */
const WRITES_LAST = /^(?:cp|copy|Copy-Item|mv|move|Move-Item|git\s+mv)\s/i;
const SETS_SCRIPTS = /^(?:npm|pnpm)\s+pkg\s+(?:set|delete)\s.*\bscripts\b/;

/** Which files this run's tool calls changed or deleted. A path the shell still had to work out does not count. */
export function agentChanges(events: readonly HookEventRecord[], projectRoot: string, windows = process.platform === "win32"): { wrote(file: string): boolean; removed(file: string): boolean } {
  const fold = (path: string) => (windows ? path.toLowerCase() : path);
  const root = fold(slashes(resolve(projectRoot)));
  const written = new Set<string>();
  const gone: Array<(file: string) => boolean> = [];
  for (const event of events) {
    if (event.event === "PostToolUse" && event.tool !== undefined && FILE_TOOLS.has(event.tool) && event.path) written.add(fold(slashes(event.path).replace(/^\.\//, "")));
    // A command that failed may still have done its first part (`rm a.test.js && npm test`).
    if ((event.event !== "PostToolUse" && event.event !== "PostToolUseFailure") || !event.command) continue;
    let folder: string | undefined = "";
    const place = (word: string): string | undefined => {
      let path = slashes(word.replace(/^(["'])(.*)\1$/, "$2")).replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
      if (!path || path === "." || path.startsWith("-") || /[$~`(){}<>]|(?:^|\/)\.\.(?:\/|$)/.test(path)) return undefined;
      if (windows) path = path.replace(/^\/([a-zA-Z])(?=\/)/, "$1:");
      path = fold(path);
      if (/^(?:[a-z]:|\/)/i.test(path)) return path === root ? "" : path.startsWith(`${root}/`) ? path.slice(root.length + 1) : undefined;
      return folder === undefined ? undefined : folder ? `${folder}/${path}` : path;
    };
    for (const raw of commandWithoutData(event.command).split(/&&|\|\||[;|\n]/)) {
      const segment = raw.trim();
      const words = segment.match(/"[^"]*"|'[^']*'|[^\s"']+/g) ?? [];
      if (/^(?:cd|pushd|Set-Location)$/i.test(words[0] ?? "")) {
        folder = words[1] === undefined ? undefined : place(words[1]);
        continue;
      }
      for (const target of segment.matchAll(/(?<![<>&\d])>>?\s*([^\s<>&]+)/g)) add(written, place(target[1]!));
      const plain = words.slice(1).filter((word) => !/[<>]/.test(word));
      if (WRITES_ALL.test(segment)) for (const word of plain) add(written, place(word));
      if (WRITES_LAST.test(segment) && plain.length > 1) add(written, place(plain.at(-1)!));
      if (SETS_SCRIPTS.test(segment)) add(written, place("package.json"));
      if (DELETES.test(segment)) for (const word of plain) {
        const path = place(word);
        if (path) gone.push(matcher(path));
      }
    }
  }
  return { wrote: (file) => written.has(fold(file)), removed: (file) => gone.some((matches) => matches(fold(file))) };
}

function add(set: Set<string>, path: string | undefined): void {
  if (path) set.add(path);
}

/** The path itself, a file in that folder, or what a `*` stands for within one folder. */
function matcher(path: string): (file: string) => boolean {
  if (!/[*?]/.test(path)) return (file) => file === path || file.startsWith(`${path}/`);
  const pattern = new RegExp(`^${path.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*+/g, "[^/]*").replace(/\?/g, "[^/]")}(?:/|$)`);
  return (file) => pattern.test(file);
}

function slashes(path: string): string {
  return path.replaceAll("\\", "/");
}
