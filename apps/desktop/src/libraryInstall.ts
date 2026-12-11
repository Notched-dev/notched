// Library: add a Profile from a file, or remove an installed one. Both are a preview first (what will be installed or
// removed, with plain warnings), then an apply with { token, confirm: true }. Installed Profiles live in the folder
// the library reads (`library` in Notched's per-machine folder). Published versions are immutable: a different package
// with the same id and version is refused, never overwritten. Built-in Profiles cannot be removed.
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { notchedHome } from "@notched/home";
import {
  isProfilePackageV2,
  OFFICIAL_PUBLISHER,
  validateProfilePackage,
  validateProfilePackageV2,
  type ProfilePackage,
  type ProfilePackageV2,
} from "@notched/profiles";
import { listedLibrary } from "./library.js";
import { cannotRunLine, forgetHookEditions, hookEditionsForPackage } from "./hookEditions.js";
import type { ScreenRoutes } from "./routes.js";

/** The same limit the library applies when reading packages. */
export const MAX_PACKAGE_BYTES = 512 * 1024;
const STABLE_ID = /^[a-z][a-z0-9._-]*$/;
const VERSION = /^\d+\.\d+$/;

export function installedLibraryDir(environment: NodeJS.ProcessEnv = process.env): string {
  return join(notchedHome(environment), "library");
}

interface InstallPlan {
  path: string;
  text: string;
  profileId: string;
  version: string;
  packageHash: string;
}

interface RemovePlan {
  path: string;
  profileId: string;
  version: string;
}

export interface InstallPreview {
  name: string;
  profileId: string;
  version: string;
  format: "notched.profile/1" | "notched.profile/2";
  publisher: string;
  editions: string[];
  sealed: boolean;
  warnings: string[];
  target: string;
}

/** Validates a package and plans its install. Throws an Error with a plain message when it cannot be installed. */
export async function planInstall(value: unknown, environment: NodeJS.ProcessEnv = process.env): Promise<{ plan: InstallPlan; preview: InstallPreview }> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("The file is not a Profile package (expected a JSON object).");
  const text = `${JSON.stringify(value, null, 2)}\n`;
  if (Buffer.byteLength(text, "utf8") > MAX_PACKAGE_BYTES) throw new Error(`The Profile is larger than ${MAX_PACKAGE_BYTES / 1024} KB.`);
  const v2 = isProfilePackageV2(value);
  const validation = v2 ? validateProfilePackageV2(value) : validateProfilePackage(value as ProfilePackage);
  if (!validation.valid || !validation.packageHash) throw new Error(`This is not a valid Profile: ${validation.errors.slice(0, 5).join(" ")}`);
  const pkg = value as ProfilePackage | ProfilePackageV2;
  if (!STABLE_ID.test(pkg.id) || !VERSION.test(pkg.version)) throw new Error("The Profile's id or version is not usable as a file name.");

  // Published versions are immutable: the same id and version must be the same package.
  const library = await listedLibrary();
  const existing = library.all.find((entry) => entry.profileId === pkg.id && entry.version === pkg.version);
  if (existing) {
    if (existing.packageHash === validation.packageHash) throw new Error(`${pkg.displayName} ${pkg.version} is already in the library.`);
    throw new Error(`The library already has ${pkg.id} ${pkg.version} with different contents. A published version never changes; the publisher must release a new version.`);
  }

  const publisher = pkg.metadata?.publisherId ?? "unpublished";
  const editions = v2 ? (pkg as ProfilePackageV2).editions.map((edition) => edition.label) : (pkg as ProfilePackage).intensityVariants.map((intensity) => intensity.label);
  const sealed = v2 && Object.values((pkg as ProfilePackageV2).prompts ?? {}).some((prompt) => "sealed" in prompt);
  const warnings = [`"${publisher}" is the name the file gives itself as publisher. It is a label, not proof of who made it.`];
  if (publisher === OFFICIAL_PUBLISHER) warnings.push("It calls itself a Notched Profile. Only install Notched Profiles you got from Notched.");
  if (sealed) warnings.push("Some of its instructions are sealed: they stay on Notched's server and cannot run on this machine yet.");
  // Whether each edition runs is the installed hook's own answer, so what is shown here is what will run.
  const hook = await hookEditionsForPackage(text, `${pkg.id}-${pkg.version}.json`, notchedHome(environment), environment);
  const labels = new Map((v2 ? (pkg as ProfilePackageV2).editions : (pkg as ProfilePackage).intensityVariants).map((item) => [item.id, item.label]));
  if (hook.state !== "ok") warnings.push(hook.message);
  else {
    for (const [id, label] of labels) {
      const line = cannotRunLine(hook, pkg.id, pkg.version, id);
      if (line) warnings.push(`${label}: ${line}`);
    }
  }
  const path = join(installedLibraryDir(environment), `${pkg.id}-${pkg.version}.json`);
  return {
    plan: { path, text, profileId: pkg.id, version: pkg.version, packageHash: validation.packageHash },
    preview: { name: pkg.displayName, profileId: pkg.id, version: pkg.version, format: v2 ? "notched.profile/2" : "notched.profile/1", publisher, editions, sealed, warnings, target: path },
  };
}

/** Writes the planned package; refuses when the file appeared meanwhile or the folder is not a plain folder. */
export async function applyInstall(plan: InstallPlan, environment: NodeJS.ProcessEnv = process.env): Promise<void> {
  const dir = installedLibraryDir(environment);
  await mkdir(dir, { recursive: true });
  const info = await lstat(dir);
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("The library folder is not a plain folder; nothing was installed.");
  const temporary = join(dir, `.${plan.profileId}-${plan.version}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, plan.text, { encoding: "utf8", flag: "wx" });
    try {
      await lstat(plan.path);
      throw new Error(`${plan.profileId} ${plan.version} appeared in the library meanwhile; nothing was installed.`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await rename(temporary, plan.path);
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

/** Finds the installed file of a Profile version. Built-in Profiles are refused. */
export async function planRemove(profileId: string, version: string, environment: NodeJS.ProcessEnv = process.env): Promise<RemovePlan> {
  const library = await listedLibrary();
  const entry = library.all.find((item) => item.profileId === profileId && item.version === version);
  if (!entry) throw new Error(`${profileId} ${version} is not in the library.`);
  if (entry.source !== "installed") throw new Error("Built-in Profiles come with Notched and cannot be removed.");
  const dir = installedLibraryDir(environment);
  for (const name of (await readdir(dir)).filter((file) => file.endsWith(".json"))) {
    const path = join(dir, name);
    try {
      const value = JSON.parse((await readFile(path, "utf8")).replace(/^﻿/, "")) as { id?: unknown; version?: unknown };
      if (value.id === profileId && value.version === version) return { path, profileId, version };
    } catch {
      // An unreadable file is not this Profile.
    }
  }
  throw new Error(`The file for ${profileId} ${version} was not found in ${dir}.`);
}

export const libraryInstallRoutes: ScreenRoutes = async (url, method, request, response, helpers) => {
  if (url.pathname === "/api/library/install/preview" && method === "POST") {
    const body = (await helpers.readJsonBody(request)) as { package?: unknown } | null;
    try {
      const { plan, preview } = await planInstall(body?.package);
      helpers.sendJson(response, 200, { token: helpers.previews.remember("library-install", plan), preview });
    } catch (error) {
      helpers.fail(400, error instanceof Error ? error.message : String(error));
    }
    return true;
  }
  if (url.pathname === "/api/library/install/apply" && method === "POST") {
    const body = (await helpers.readJsonBody(request)) as { token?: unknown; confirm?: unknown } | null;
    if (body?.confirm !== true) helpers.fail(400, "Installing a Profile requires confirm:true after a preview.");
    const plan = typeof body?.token === "string" ? (helpers.previews.take("library-install", body.token) as InstallPlan | undefined) : undefined;
    if (!plan) return helpers.fail(400, "Unknown, expired, or already used preview. Preview again.");
    try {
      await applyInstall(plan);
      forgetHookEditions();
    } catch (error) {
      helpers.fail(409, error instanceof Error ? error.message : String(error));
    }
    helpers.sendJson(response, 200, { installed: { profileId: plan.profileId, version: plan.version } });
    return true;
  }
  if (url.pathname === "/api/library/remove/preview" && method === "POST") {
    const body = (await helpers.readJsonBody(request)) as { profileId?: unknown; version?: unknown } | null;
    if (!body || typeof body.profileId !== "string" || typeof body.version !== "string") return helpers.fail(400, "profileId and version are required.");
    try {
      const plan = await planRemove(body.profileId, body.version);
      helpers.sendJson(response, 200, { token: helpers.previews.remember("library-remove", plan), preview: { profileId: plan.profileId, version: plan.version, target: plan.path } });
    } catch (error) {
      helpers.fail(400, error instanceof Error ? error.message : String(error));
    }
    return true;
  }
  if (url.pathname === "/api/library/remove/apply" && method === "POST") {
    const body = (await helpers.readJsonBody(request)) as { token?: unknown; confirm?: unknown } | null;
    if (body?.confirm !== true) helpers.fail(400, "Removing a Profile requires confirm:true after a preview.");
    const plan = typeof body?.token === "string" ? (helpers.previews.take("library-remove", body.token) as RemovePlan | undefined) : undefined;
    if (!plan) return helpers.fail(400, "Unknown, expired, or already used preview. Preview again.");
    await rm(plan.path, { force: true });
    forgetHookEditions();
    helpers.sendJson(response, 200, { removed: { profileId: plan.profileId, version: plan.version } });
    return true;
  }
  return false;
};
