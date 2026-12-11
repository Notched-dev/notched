// Which editions Claude Code runs on this machine, as the installed hook itself says. The asking lives in
// @notched/adapter-claude-code (shared with `notched doctor`); Desktop adds a short cache and checks a Profile file
// before it is installed.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { askInstalledHookEditions, type HookEditionsView } from "@notched/adapter-claude-code";

export { cannotRunLine, editionKey, type HookEditionCheck, type HookEditionsView } from "@notched/adapter-claude-code";

const CACHE_MS = 5_000;
const cache = new Map<string, { at: number; view: Promise<HookEditionsView> }>();

/** Forgets cached answers, after the library or the installed hook changed. */
export function forgetHookEditions(): void {
  cache.clear();
}

/** Asks the installed hook which library editions it runs for `projectRoot`. Cached briefly per folder. */
export function hookEditions(projectRoot: string, environment: NodeJS.ProcessEnv = process.env): Promise<HookEditionsView> {
  const hit = cache.get(projectRoot);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.view;
  const view = askInstalledHookEditions({ projectRoot }, environment);
  cache.set(projectRoot, { at: Date.now(), view });
  return view;
}

/** Asks the installed hook about a Profile that is not installed yet (only that package and the built-ins are read). */
export async function hookEditionsForPackage(packageText: string, fileName: string, projectRoot: string, environment: NodeJS.ProcessEnv = process.env): Promise<HookEditionsView> {
  const dir = await mkdtemp(join(tmpdir(), "notched-edition-check-"));
  try {
    await writeFile(join(dir, fileName), packageText, "utf8");
    return await askInstalledHookEditions({ projectRoot, libraryDir: dir }, environment);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
