import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { notchedHome, projectKey } from "@notched/home";
import { PROJECT_PROFILE_FILE, projectProfileFileText, readProjectProfile, type ProjectProfileSelection } from "./library.js";

/**
 * Which edition a project follows. Nothing has to be added to the project:
 *
 * 1. `notched.profile.json` in the project, when a team wants to commit its choice;
 * 2. otherwise this machine's choice for that project, in `~/.notched/projects.json` (Desktop and the CLI write it);
 * 3. otherwise this machine's default edition, `~/.notched/notched.profile.json`;
 * 4. otherwise none.
 */
export const MACHINE_PROJECTS_FILE = "projects.json";
export const MACHINE_PROJECTS_SCHEMA = "notched.projects/1";

export type EditionChoiceSource = "project" | "machine-project" | "machine-default";

export type EditionChoice =
  | { state: "none" }
  | { state: "invalid"; source: EditionChoiceSource; where: string; errors: string[] }
  | { state: "ok"; source: EditionChoiceSource; where: string; selection: ProjectProfileSelection };

export async function readEditionChoice(projectRoot: string, environment: NodeJS.ProcessEnv = process.env): Promise<EditionChoice> {
  const own = await readProjectProfile(projectRoot);
  if (own.state === "ok") return { state: "ok", source: "project", where: `the project's ${PROJECT_PROFILE_FILE}`, selection: own.selection };
  if (own.state === "invalid") return { state: "invalid", source: "project", where: `the project's ${PROJECT_PROFILE_FILE}`, errors: own.errors };

  const home = notchedHome(environment);
  const projects = await readMachineProjects(home);
  const projectsWhere = `this machine's choice for the project (${join(home, MACHINE_PROJECTS_FILE)})`;
  if (projects.state === "invalid") return { state: "invalid", source: "machine-project", where: projectsWhere, errors: projects.errors };
  const mine = projects.state === "ok" ? projects.projects[projectKey(projectRoot)] : undefined;
  if (mine) return { state: "ok", source: "machine-project", where: projectsWhere, selection: mine };

  const fallback = await readProjectProfile(home);
  const defaultWhere = `this machine's default Profile (${join(home, PROJECT_PROFILE_FILE)})`;
  if (fallback.state === "ok") return { state: "ok", source: "machine-default", where: defaultWhere, selection: fallback.selection };
  if (fallback.state === "invalid") return { state: "invalid", source: "machine-default", where: defaultWhere, errors: fallback.errors };
  return { state: "none" };
}

type MachineProjectsRead = { state: "none" } | { state: "invalid"; errors: string[] } | { state: "ok"; projects: Record<string, ProjectProfileSelection> };

async function readMachineProjects(home: string): Promise<MachineProjectsRead> {
  let text: string;
  try {
    text = await readFile(join(home, MACHINE_PROJECTS_FILE), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: "none" };
    return { state: "invalid", errors: [`${MACHINE_PROJECTS_FILE} could not be read.`] };
  }
  let value: unknown;
  try {
    value = JSON.parse(text.replace(/^﻿/, ""));
  } catch {
    return { state: "invalid", errors: [`${MACHINE_PROJECTS_FILE} is not valid JSON.`] };
  }
  if (!isRecord(value) || value.schemaVersion !== MACHINE_PROJECTS_SCHEMA || !isRecord(value.projects)) {
    return { state: "invalid", errors: [`${MACHINE_PROJECTS_FILE} must be {"schemaVersion": "${MACHINE_PROJECTS_SCHEMA}", "projects": {...}}.`] };
  }
  const projects: Record<string, ProjectProfileSelection> = {};
  const errors: string[] = [];
  for (const [key, entry] of Object.entries(value.projects)) {
    if (!isRecord(entry) || !["profileId", "version", "intensityId"].every((field) => typeof entry[field] === "string" && (entry[field] as string).trim())) {
      errors.push(`The entry for '${key}' must have profileId, version, and intensityId.`);
      continue;
    }
    projects[key] = { profileId: entry.profileId as string, version: entry.version as string, intensityId: entry.intensityId as string };
  }
  return errors.length > 0 ? { state: "invalid", errors } : { state: "ok", projects };
}

/** Records this machine's edition for a project, without touching the project. Atomic; refuses an invalid file. */
export async function writeMachineProjectChoice(projectRoot: string, selection: ProjectProfileSelection, environment: NodeJS.ProcessEnv = process.env): Promise<string> {
  const home = notchedHome(environment);
  const current = await readMachineProjects(home);
  if (current.state === "invalid") throw new Error(`Not changing ${join(home, MACHINE_PROJECTS_FILE)}: ${current.errors.join(" ")}`);
  const projects = current.state === "ok" ? current.projects : {};
  projects[projectKey(projectRoot)] = { profileId: selection.profileId, version: selection.version, intensityId: selection.intensityId };
  await mkdir(home, { recursive: true });
  const target = join(home, MACHINE_PROJECTS_FILE);
  const temporary = join(home, `.${MACHINE_PROJECTS_FILE}.${process.pid}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, `${JSON.stringify({ schemaVersion: MACHINE_PROJECTS_SCHEMA, projects }, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
  return target;
}

/** Removes this machine's choice for a project, so the project follows the machine default again. Says whether one existed. */
export async function clearMachineProjectChoice(projectRoot: string, environment: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const home = notchedHome(environment);
  const current = await readMachineProjects(home);
  if (current.state === "invalid") throw new Error(`Not changing ${join(home, MACHINE_PROJECTS_FILE)}: ${current.errors.join(" ")}`);
  if (current.state === "none" || !current.projects[projectKey(projectRoot)]) return false;
  const projects = { ...current.projects };
  delete projects[projectKey(projectRoot)];
  await replaceAtomically(home, MACHINE_PROJECTS_FILE, `${JSON.stringify({ schemaVersion: MACHINE_PROJECTS_SCHEMA, projects }, null, 2)}\n`);
  return true;
}

/** Sets this machine's default edition (`~/.notched/notched.profile.json`), used by every project without a choice of its own. */
export async function writeMachineDefaultChoice(selection: ProjectProfileSelection, environment: NodeJS.ProcessEnv = process.env): Promise<string> {
  const home = notchedHome(environment);
  return replaceAtomically(home, PROJECT_PROFILE_FILE, projectProfileFileText(selection));
}

async function replaceAtomically(folder: string, name: string, text: string): Promise<string> {
  await mkdir(folder, { recursive: true });
  const target = join(folder, name);
  const temporary = join(folder, `.${name}.${process.pid}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, text, { encoding: "utf8", flag: "wx" });
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
  return target;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
