import { readFile, rename, writeFile } from "node:fs/promises";
import { findConfigFile } from "@notched/home";
import { SUPERVISOR_CONFIG_FILE, validateSupervisorConfig, type ModelKind } from "@notched/supervisor";

/**
 * `notched models`: which model each kind (fast, balanced, strong) means for a Profile's review or escalation, and a
 * way for the user to change it. An agent cannot edit Notched's settings (Supervisor stops it, since that is the
 * user's decision), so the user needs a command; Supervisor's message points here.
 *
 * Only the Supervisor's settings have `kinds`. Council's kinds come from its members (strong = the judge), which
 * `doctor` describes.
 */
export const MODEL_KINDS: readonly ModelKind[] = ["fast", "balanced", "strong"];

export interface SupervisorKindsView {
  path: string;
  source: "project" | "machine";
  model: string;
  kinds: Partial<Record<ModelKind, string>>;
}

export async function readSupervisorKinds(projectRoot: string, environment: NodeJS.ProcessEnv = process.env): Promise<SupervisorKindsView | undefined> {
  const found = findConfigFile(projectRoot, SUPERVISOR_CONFIG_FILE, environment);
  if (!found) return undefined;
  const value = JSON.parse(await readFile(found.path, "utf8")) as { model?: unknown; kinds?: unknown };
  const result = validateSupervisorConfig(value);
  if (!result.config) throw new Error(`${found.path} is not valid Supervisor settings: ${result.errors.join("; ")}`);
  return { path: found.path, source: found.source, model: result.config.model, kinds: { ...(result.config.kinds ?? {}) } };
}

export function describeSupervisorKinds(view: SupervisorKindsView): string[] {
  return [
    `Supervisor settings (${view.source === "project" ? "this project's own file" : "this machine's"}: ${view.path}):`,
    ...MODEL_KINDS.map((kind) => `  ${kind.padEnd(8)} ${view.kinds[kind] ?? `${view.model} (not set; the Supervisor's own model)`}`),
    "A Profile's review (evaluator) or escalation model asks for one of these kinds. Council's kinds come from its own settings (strong = its judge).",
  ];
}

export interface KindChange {
  path: string;
  kind: ModelKind;
  before?: string;
  after?: string;
  text: string;
}

/** The new file text for setting (or, with no model, clearing) one kind. Validated as Supervisor settings; writes nothing. */
export async function planKindChange(projectRoot: string, kind: string, model: string | undefined, environment: NodeJS.ProcessEnv = process.env): Promise<KindChange> {
  if (!MODEL_KINDS.includes(kind as ModelKind)) throw new Error(`'${kind}' is not a model kind. Kinds: ${MODEL_KINDS.join(", ")}.`);
  const found = findConfigFile(projectRoot, SUPERVISOR_CONFIG_FILE, environment);
  if (!found) throw new Error(`There is no ${SUPERVISOR_CONFIG_FILE} in the project or in Notched's per-machine folder. Run notched install first.`);
  const value = JSON.parse(await readFile(found.path, "utf8")) as Record<string, unknown> & { kinds?: Record<string, string> };
  const before = value.kinds?.[kind];
  const kinds = { ...(value.kinds ?? {}) };
  if (model) kinds[kind] = model;
  else delete kinds[kind];
  // Keep the file's key order; put `kinds` after `model` when it is new.
  const next: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (key === "kinds") continue;
    next[key] = item;
    if (key === "model" && Object.keys(kinds).length > 0) next.kinds = kinds;
  }
  if (!("model" in value) && Object.keys(kinds).length > 0) next.kinds = kinds;
  const result = validateSupervisorConfig(next);
  if (!result.config) throw new Error(`That would make ${found.path} invalid: ${result.errors.join("; ")}`);
  return { path: found.path, kind: kind as ModelKind, ...(before ? { before } : {}), ...(model ? { after: model } : {}), text: `${JSON.stringify(next, null, 2)}\n` };
}

export async function applyKindChange(change: KindChange): Promise<void> {
  const temporary = `${change.path}.${process.pid}.tmp`;
  await writeFile(temporary, change.text, { flag: "wx" });
  await rename(temporary, change.path);
}
