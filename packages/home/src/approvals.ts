// Changes the Supervisor stops because they are the user's to make (which checks run), and the user's answer to them.
//
// The agent cannot approve its own request: approvals live in Notched's own folder (`<home>/approvals/`), which the
// Supervisor stops the agent from writing, and only Notched Desktop's buttons decide them. This is a local guard, like
// the others: an agent running arbitrary code as the user could still get around it, which is why the Supervisor also
// blocks commands that reach Desktop's approval route, and why an allowed change is recorded in the run.
//
// An approval is narrow: one rule, one file, one run, for APPROVAL_MINUTES after the click.
import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { notchedHome } from "./index.js";
import { identifyProject } from "./projectNotes.js";

export const APPROVALS_SCHEMA = "notched.approvals/1";
export const APPROVAL_MINUTES = 10;
const MAX_KEPT = 50;

export interface ApprovalRequest {
  id: string;
  projectId: string;
  projectPath: string;
  runId: string;
  rule: string;
  /** Project-relative, forward slashes. */
  path: string;
  /** What the Supervisor said, shortened. */
  reason: string;
  requestedAt: string;
  status: "pending" | "allowed" | "denied";
  decidedAt?: string;
  expiresAt?: string;
}

interface ApprovalsFile { schema: typeof APPROVALS_SCHEMA; requests: ApprovalRequest[] }

function approvalsDir(environment: NodeJS.ProcessEnv): string {
  return join(notchedHome(environment), "approvals");
}

async function readFileFor(projectId: string, environment: NodeJS.ProcessEnv): Promise<ApprovalsFile> {
  try {
    const value = JSON.parse(await readFile(join(approvalsDir(environment), `${projectId}.json`), "utf8")) as ApprovalsFile;
    return value?.schema === APPROVALS_SCHEMA && Array.isArray(value.requests) ? value : { schema: APPROVALS_SCHEMA, requests: [] };
  } catch {
    return { schema: APPROVALS_SCHEMA, requests: [] };
  }
}

async function writeFileFor(projectId: string, file: ApprovalsFile, environment: NodeJS.ProcessEnv): Promise<void> {
  if (!/^[0-9a-f]{16}$/.test(projectId)) throw new Error("not a project id");
  const dir = approvalsDir(environment);
  await mkdir(dir, { recursive: true });
  const path = join(dir, `${projectId}.json`);
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify({ ...file, requests: file.requests.slice(-MAX_KEPT) }, null, 2)}\n`, "utf8");
  await rename(temporary, path);
}

/** The Supervisor stopped a change: ask the user. One pending request per run, rule and file. */
export async function requestApproval(projectRoot: string, input: { runId: string; rule: string; path: string; reason: string }, options: { environment?: NodeJS.ProcessEnv; now?: Date } = {}): Promise<ApprovalRequest> {
  const environment = options.environment ?? process.env;
  const project = await identifyProject(projectRoot);
  const file = await readFileFor(project.id, environment);
  const same = file.requests.find((item) => item.status === "pending" && item.runId === input.runId && item.rule === input.rule && item.path === input.path);
  if (same) return same;
  const request: ApprovalRequest = {
    id: randomUUID(), projectId: project.id, projectPath: project.lastPath, runId: input.runId, rule: input.rule, path: input.path,
    reason: input.reason.replace(/\s+/g, " ").slice(0, 300), requestedAt: (options.now ?? new Date()).toISOString(), status: "pending",
  };
  await writeFileFor(project.id, { ...file, requests: [...file.requests, request] }, environment);
  return request;
}

/** Whether the user allowed this change for this run, and the allowance has not run out. */
export async function isApproved(projectRoot: string, input: { runId: string; rule: string; path: string }, options: { environment?: NodeJS.ProcessEnv; now?: Date } = {}): Promise<boolean> {
  const project = await identifyProject(projectRoot);
  const file = await readFileFor(project.id, options.environment ?? process.env);
  const now = (options.now ?? new Date()).getTime();
  return file.requests.some((item) => item.status === "allowed" && item.runId === input.runId && item.rule === input.rule && item.path === input.path && item.expiresAt !== undefined && Date.parse(item.expiresAt) > now);
}

/** Every request on this machine, newest first (Desktop's list). */
export async function listApprovals(options: { environment?: NodeJS.ProcessEnv } = {}): Promise<ApprovalRequest[]> {
  const environment = options.environment ?? process.env;
  let names: string[] = [];
  try { names = (await readdir(approvalsDir(environment))).filter((name) => /^[0-9a-f]{16}\.json$/.test(name)); } catch { return []; }
  const all = (await Promise.all(names.map((name) => readFileFor(name.slice(0, 16), environment)))).flatMap((file) => file.requests);
  return all.sort((a, b) => b.requestedAt.localeCompare(a.requestedAt));
}

/** The user's answer, from Desktop. Only a pending request can be decided. */
export async function decideApproval(projectId: string, id: string, decision: "allow" | "deny", options: { environment?: NodeJS.ProcessEnv; now?: Date } = {}): Promise<ApprovalRequest | undefined> {
  const environment = options.environment ?? process.env;
  const now = options.now ?? new Date();
  const file = await readFileFor(projectId, environment);
  const found = file.requests.find((item) => item.id === id && item.status === "pending");
  if (!found) return undefined;
  const decided: ApprovalRequest = { ...found, status: decision === "allow" ? "allowed" : "denied", decidedAt: now.toISOString(), ...(decision === "allow" ? { expiresAt: new Date(now.getTime() + APPROVAL_MINUTES * 60_000).toISOString() } : {}) };
  await writeFileFor(projectId, { ...file, requests: file.requests.map((item) => (item.id === id ? decided : item)) }, environment);
  return decided;
}
