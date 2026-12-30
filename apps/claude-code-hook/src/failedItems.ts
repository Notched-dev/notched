import { readFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * What failed, in the check's own words: the lines of its output that name a failing test or an error with its place.
 * Only shapes a tool is known to print. Output that matches none but is a few lines long is the reason itself ("run the
 * build first"); a longer one gives nothing, and the caller says nothing more than where the log is.
 */
const FAILED_LINE: readonly RegExp[] = [
  /^\s*✖ (?!failing tests:?\s*$).+/, // node:test
  /^\s*not ok \d+ .+/, // TAP
  /^FAILED \S+.*/, // pytest
  /^\s*● .+ › .+/, // Jest
  /^\s*(?:×|FAIL) .+/, // Vitest, Jest's file line
  /^\s*--- FAIL: .+/, // go test
  /^test .+ \.\.\. FAILED$/, // cargo test
  /^\S.*\(\d+,\d+\): error \w+: .+/, // tsc
  /^\S+:\d+:\d+ - error .+/, // tsc --pretty
  /^error(?:\[E\d+\])?: .+/, // rustc
];
/** What package managers and Node add around a check's own output. */
const WRAPPER = /^(?:[$>] |\s*$|\[?.?ELIFECYCLE|\s*npm (?:ERR!|error)|Node\.js v)/;
const MAX_LINE = 200;
// eslint-disable-next-line no-control-regex
const COLOURS = /\u001b\[[0-9;]*m/g;

/** The sentence for a block, or undefined when the log is unreadable or says nothing recognisable. */
export async function whatFailed(projectRoot: string, evidenceRef: string): Promise<string | undefined> {
  const output = await readFile(join(projectRoot, evidenceRef), "utf8").catch(() => undefined);
  if (output === undefined) return undefined;
  const { items, more } = failedItems(output);
  if (items.length === 0) return undefined;
  return `It says: ${items.map((item) => `"${item}"`).join("; ")}${more > 0 ? `; and ${more} more` : ""}.`;
}

/** For a check stopped at its time limit: how long it ran, and what it had said by then. */
export async function whatTimedOut(projectRoot: string, evidenceRef: string, durationMs: unknown): Promise<string> {
  const after = typeof durationMs === "number" ? ` after ${Math.round(durationMs / 1000)} s` : "";
  const stopped = `Notched stopped it${after}, before it finished: neither a failure nor a pass.`;
  const output = await readFile(join(projectRoot, evidenceRef), "utf8").catch(() => undefined);
  if (output === undefined) return stopped;
  const { items, more } = failedItems(output, 5, false);
  if (items.length === 0) return `${stopped} Notched saw no failure in its output up to then.`;
  return `${stopped} It had already printed: ${items.map((item) => `"${item}"`).join("; ")}${more > 0 ? `; and ${more} more` : ""}.`;
}

export function failedItems(output: string, max = 5, shortOutputIsTheReason = true): { items: string[]; more: number } {
  const seen = new Set<string>();
  for (const raw of output.replace(COLOURS, "").split(/\r?\n/)) {
    if (!FAILED_LINE.some((shape) => shape.test(raw))) continue;
    // Runners print a failing test again in their summary, sometimes with another duration.
    seen.add(shorten(raw.replace(/ \(\d+(?:\.\d+)?m?s\)\s*$/, "")));
  }
  if (seen.size === 0 && shortOutputIsTheReason) {
    const own = output.replace(COLOURS, "").split(/\r?\n/).filter((line) => !WRAPPER.test(line)).map(shorten);
    return { items: own.length <= max ? own : [], more: 0 };
  }
  const all = [...seen];
  return { items: all.slice(0, max), more: Math.max(0, all.length - max) };
}

function shorten(line: string): string {
  const text = line.trim();
  return text.length > MAX_LINE ? `${text.slice(0, MAX_LINE - 3)}...` : text;
}
