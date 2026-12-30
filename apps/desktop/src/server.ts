import { approvalRoutes } from "./approvalsView.js";
import { chickenRoutes } from "./chicken.js";
import { powerRoutes } from "./power.js";
import { mistakeRoutes } from "./mistakesView.js";
import { projectNotesRoutes } from "./projectNotesView.js";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { CALLBACK_PATH, callbackPage, hostedAccountRoutes, hostedCallback } from "./hostedAccount.js";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { dirname, extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { ProjectProfileSelection } from "@notched/profiles";
import { ProjectProfileError, readLibraryPage, readProfilePage } from "./projectProfile.js";
import { appendFeedback, FEEDBACK_KINDS, FEEDBACK_VERDICTS, readRunFeedback, type FeedbackInput, type FeedbackKind, type FeedbackVerdict } from "./feedback.js";
import { readSettings } from "./machine.js";
import type { RouteHelpers, ScreenRoutes } from "./routes.js";
import { homeRoutes } from "./home.js";
import { receiptRoutes, resolveKnownProject } from "./receiptsList.js";
import { connectionRoutes } from "./connections.js";
import { modelSettingsRoutes, readProfileSources } from "./modelSettings.js";
import { listedLibrary } from "./library.js";
import { libraryInstallRoutes } from "./libraryInstall.js";
import {
  isSeenProject,
  planEditionChange,
  readEditionSummary,
  readSeenProjectViews,
  type EditionScope,
} from "./editions.js";
import { hookEditions } from "./hookEditions.js";
import { clearMachineProjectChoice, writeMachineDefaultChoice, writeMachineProjectChoice } from "@notched/profiles";
import { notchedHome } from "@notched/home";
import { findProjectRoot, loadLiveRuns } from "./liveRuns.js";
import { readRunDetail } from "./runDetail.js";
const HERE = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(HERE, "..", "public");
const HOST = "127.0.0.1";
const MAX_BODY_BYTES = 1_048_576;

const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
  "object-src 'none'",
].join("; ");

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".mp3": "audio/mpeg",
};

export interface NotchedServerSummary {
  /** The project Desktop was opened in (its runs and settings are shown first). */
  projectRoot: string;
  /** The Notched checkout Desktop runs from (built hook, default settings). */
  notchedRoot: string;
}

export interface NotchedServerHandle {
  origin: string;
  port: number;
  summary: NotchedServerSummary;
  close(): Promise<void>;
}

interface PendingEditionPreview {
  scope: EditionScope;
  selection: ProjectProfileSelection | null;
  projectRoot: string;
  expiresAt: number;
}

interface ServerContext {
  projectRoot: string;
  notchedRoot: string;
  pendingEditionPreviews: Map<string, PendingEditionPreview>;
  /** Previews for the screen route modules (routes.ts), keyed by token. */
  pendingScreenPreviews: Map<string, { kind: string; plan: unknown; expiresAt: number }>;
  boundPort: number;
  /** Desktop's window comes to the front once the browser sign-in has finished (Electron passes this in). */
  onSignInFinished?: (outcome: string) => void;
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function baseHeaders(): Record<string, string> {
  return {
    "content-security-policy": CONTENT_SECURITY_POLICY,
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
    "cross-origin-resource-policy": "same-origin",
    "cross-origin-opener-policy": "same-origin",
    "permissions-policy": "camera=(), microphone=(), geolocation=(), usb=(), serial=(), hid=()",
    "cache-control": "no-store",
  };
}

function sendJson(response: ServerResponse, status: number, payload: unknown): void {
  response.writeHead(status, { ...baseHeaders(), "content-type": "application/json; charset=utf-8" });
  response.end(`${JSON.stringify(payload, null, 2)}\n`);
}

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  const contentType = request.headers["content-type"] ?? "";
  if (!contentType.toLowerCase().startsWith("application/json")) throw new HttpError(415, "Content-Type must be application/json.");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "Request body is too large.");
    chunks.push(buffer);
  }
  if (size === 0) throw new HttpError(400, "A JSON request body is required.");
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new HttpError(400, "Request body must be valid JSON.");
  }
}

function pruneExpiredPreviews(context: ServerContext): void {
  const now = Date.now();
  for (const [token, pending] of context.pendingEditionPreviews) {
    if (pending.expiresAt < now) context.pendingEditionPreviews.delete(token);
  }
}

function parseProjectProfileSelection(value: unknown): ProjectProfileSelection {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new HttpError(400, "selection must be a JSON object.");
  const record = value as Record<string, unknown>;
  const read = (key: string): string => {
    const item = record[key];
    if (typeof item !== "string" || !item.trim() || item.length > 200) throw new HttpError(400, `selection.${key} must be a non-empty string (200 characters or fewer).`);
    return item.trim();
  };
  return { profileId: read("profileId"), version: read("version"), intensityId: read("intensityId") };
}

async function serveStatic(url: URL, request: IncomingMessage, response: ServerResponse): Promise<void> {
  const pathname = decodeURIComponent(url.pathname);
  if (pathname.includes("\0")) throw new HttpError(400, "Malformed path.");
  const relative = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  if (relative.split(/[\\/]/).some((segment) => segment.startsWith("."))) throw new HttpError(404, "Not found.");
  const candidate = normalize(join(PUBLIC_DIR, relative));
  const base = `${normalize(PUBLIC_DIR)}${sep}`;
  if (!candidate.startsWith(base)) throw new HttpError(404, "Not found.");
  const content = await readFile(candidate).catch(() => null);
  if (content === null) throw new HttpError(404, "Not found.");
  response.writeHead(200, {
    ...baseHeaders(),
    "content-type": CONTENT_TYPES[extname(candidate).toLowerCase()] ?? "application/octet-stream",
    "cache-control": "no-store",
  });
  response.end(request.method === "HEAD" ? undefined : content);
}

/**
 * Rejects requests that did not arrive for this exact loopback authority. Combined with never sending CORS
 * headers, this keeps another local origin from driving the API through a browser.
 */
function assertAllowedRequest(context: ServerContext, request: IncomingMessage, options: { crossSiteNavigation?: boolean } = {}): void {
  const port = context.boundPort;
  if (port === 0) throw new HttpError(503, "The local server is still starting.");
  const allowedAuthorities = new Set([`${HOST}:${port}`, `localhost:${port}`]);
  const hostHeader = (request.headers.host ?? "").toLowerCase();
  if (!allowedAuthorities.has(hostHeader)) throw new HttpError(421, "Request host is not the local app origin.");
  const secFetchSite = request.headers["sec-fetch-site"];
  // Only a top-level navigation may come from another site, and only where allowed (the sign-in callback).
  const navigation = request.headers["sec-fetch-mode"] === undefined || request.headers["sec-fetch-mode"] === "navigate";
  if (secFetchSite === "cross-site" && !(options.crossSiteNavigation && navigation)) throw new HttpError(403, "Cross-site requests are not allowed.");
}

function assertSameOriginForWrites(context: ServerContext, request: IncomingMessage): void {
  const method = request.method ?? "GET";
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(method)) return;
  const origin = request.headers.origin;
  const allowedOrigins = new Set([`http://${HOST}:${context.boundPort}`, `http://localhost:${context.boundPort}`]);
  if (!origin || !allowedOrigins.has(origin)) throw new HttpError(403, "This endpoint only accepts requests from the app's own origin.");
}

function parseFeedbackInput(value: unknown): FeedbackInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new HttpError(400, "A JSON object request body is required.");
  const record = value as Record<string, unknown>;
  const runId = record["runId"];
  if (typeof runId !== "string" || runId.length === 0) throw new HttpError(400, "runId is required.");
  const kind = record["kind"];
  if (typeof kind !== "string" || !(FEEDBACK_KINDS as readonly string[]).includes(kind)) throw new HttpError(400, "kind must be gate-block, live-block, live-nudge, final-review, or asked-for.");
  const verdict = record["verdict"];
  if (typeof verdict !== "string" || !(FEEDBACK_VERDICTS as readonly string[]).includes(verdict)) throw new HttpError(400, "verdict must be right or wrong.");
  const note = record["note"];
  if (note !== undefined && typeof note !== "string") throw new HttpError(400, "note must be a string when present.");
  const attempt = record["attempt"];
  const eventReceivedAt = record["eventReceivedAt"];
  const rule = record["rule"];
  const requirementId = record["requirementId"];
  return {
    runId,
    kind: kind as FeedbackKind,
    verdict: verdict as FeedbackVerdict,
    ...(typeof note === "string" ? { note } : {}),
    ...(typeof attempt === "number" ? { attempt } : {}),
    ...(typeof eventReceivedAt === "string" ? { eventReceivedAt } : {}),
    ...(typeof rule === "string" ? { rule } : {}),
    ...(typeof requirementId === "string" ? { requirementId } : {}),
  };
}

const SCREEN_ROUTES: ScreenRoutes[] = [homeRoutes, receiptRoutes, connectionRoutes, modelSettingsRoutes, hostedAccountRoutes, libraryInstallRoutes, projectNotesRoutes, approvalRoutes, mistakeRoutes, chickenRoutes, powerRoutes];

function screenHelpers(context: ServerContext): RouteHelpers {
  return {
    projectRoot: context.projectRoot,
    notchedRoot: context.notchedRoot,
    readJsonBody,
    sendJson,
    fail(status, message) {
      throw new HttpError(status, message);
    },
    previews: {
      remember(kind, plan) {
        const now = Date.now();
        for (const [key, pending] of context.pendingScreenPreviews) if (pending.expiresAt < now) context.pendingScreenPreviews.delete(key);
        const token = randomUUID();
        context.pendingScreenPreviews.set(token, { kind, plan, expiresAt: now + 2 * 60_000 });
        return token;
      },
      take(kind, token) {
        const pending = context.pendingScreenPreviews.get(token);
        if (!pending || pending.kind !== kind || pending.expiresAt < Date.now()) return undefined;
        context.pendingScreenPreviews.delete(token);
        return pending.plan;
      },
    },
  };
}

async function handle(request: IncomingMessage, response: ServerResponse, context: ServerContext): Promise<void> {
  const method = request.method ?? "GET";
  const url = new URL(request.url ?? "/", `http://${HOST}:${context.boundPort || 1}`);
  try {
    // notched.dev sends the browser back here after sign-in: a GET with a one-time code, checked against its state.
    const signInCallback = url.pathname === CALLBACK_PATH && method === "GET";
    assertAllowedRequest(context, request, { crossSiteNavigation: signInCallback });
    assertSameOriginForWrites(context, request);
    if (signInCallback) {
      const { outcome } = await hostedCallback(url);
      if (outcome !== "expired") {
        try { context.onSignInFinished?.(outcome); } catch { /* bringing the window forward is a nicety */ }
      }
      response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", "content-security-policy": CONTENT_SECURITY_POLICY, "x-frame-options": "DENY", "x-content-type-options": "nosniff" });
      response.end(callbackPage(outcome));
      return;
    }

    if (!url.pathname.startsWith("/api/")) {
      if (method !== "GET" && method !== "HEAD") throw new HttpError(405, "Method not allowed.");
      await serveStatic(url, request, response);
      return;
    }
    // Screen modules own their routes (see routes.ts); the first that handles the request wins.
    const helpers = screenHelpers(context);
    for (const routes of SCREEN_ROUTES) {
      if (await routes(url, method, request, response, helpers)) return;
    }
    // A run's story and its feedback may be for any project Notched has run in (?project=), never an arbitrary folder.
    const projectFor = async (): Promise<string> => {
      const requested = url.searchParams.get("project");
      if (!requested) return context.projectRoot;
      const found = await resolveKnownProject(context.projectRoot, requested);
      if (!found) throw new HttpError(400, "project must be one of the projects Notched has run in.");
      return found;
    };
    if (url.pathname === "/api/live-runs" && method === "GET") {
      sendJson(response, 200, await loadLiveRuns(await projectFor()));
      return;
    }
    if (url.pathname === "/api/live-runs/run" && method === "GET") {
      const runId = url.searchParams.get("runId");
      if (!runId) throw new HttpError(400, "The runId query parameter is required.");
      sendJson(response, 200, await readRunDetail(await projectFor(), runId));
      return;
    }
    if (url.pathname === "/api/feedback" && method === "POST") {
      const project = await projectFor();
      const answer = await appendFeedback(project, parseFeedbackInput(await readJsonBody(request)));
      sendJson(response, 200, { answer, answers: (await readRunFeedback(project, answer.runId)).answers });
      return;
    }
    if (url.pathname === "/api/library" && method === "GET") {
      sendJson(response, 200, {
        ...(await readLibraryPage(context.projectRoot)),
        modelSources: await readProfileSources(context.projectRoot, context.notchedRoot, ((await listedLibrary()).all as Array<{ profileId: string }>).map((entry) => entry.profileId)).catch(() => null),
        choice: await readEditionSummary(context.projectRoot),
        projects: await readSeenProjectViews(),
        // Which editions Claude Code runs with this machine's settings, as the installed hook says.
        claudeCode: await hookEditions(notchedHome()),
      });
      return;
    }
    if (url.pathname === "/api/profile" && method === "GET") {
      const profileId = url.searchParams.get("profileId");
      const version = url.searchParams.get("version");
      const intensityId = url.searchParams.get("intensityId");
      if (!profileId || !version) throw new HttpError(400, "The profileId and version query parameters are required.");
      const page = await readProfilePage(context.projectRoot, profileId, version);
      const intensity = intensityId ?? page.entry.defaultIntensityId;
      sendJson(response, 200, {
        ...page,
        projectRoot: context.projectRoot,
        notchedHome: notchedHome(),
        choice: await readEditionSummary(context.projectRoot),
        ...(await planEditionChange({ scope: "every", projectRoot: context.projectRoot, selection: { profileId, version, intensityId: intensity } })
          .then((plan) => ({ needs: plan.needs, usable: true }))
          .catch((error) => ({ needs: [`This choice cannot be used: ${error instanceof Error ? error.message : String(error)}`], usable: false }))),
        projects: await readSeenProjectViews(),
      });
      return;
    }
    if (url.pathname === "/api/edition/preview" && method === "POST") {
      const body = await readJsonBody(request);
      const record = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
      const scopeValue = record["scope"];
      if (scopeValue !== "every" && scopeValue !== "project" && scopeValue !== "clear") throw new HttpError(400, "scope must be every, project, or clear.");
      const scope = scopeValue as EditionScope;
      let projectRoot = context.projectRoot;
      let selection: ProjectProfileSelection | undefined;
      if (scope === "every") {
        selection = parseProjectProfileSelection(record["selection"]);
      } else {
        const requested = record["projectRoot"];
        if (typeof requested !== "string" || requested.length === 0) throw new HttpError(400, "projectRoot is required for a project choice.");
        const projects = await readSeenProjectViews();
        if (!isSeenProject(requested, projects)) throw new HttpError(400, "projectRoot must be one of the projects Notched has seen.");
        projectRoot = requested;
        if (scope === "project") selection = parseProjectProfileSelection(record["selection"]);
      }
      const plan = await planEditionChange({ scope, projectRoot, ...(selection ? { selection } : {}) });
      pruneExpiredPreviews(context);
      const token = randomUUID();
      context.pendingEditionPreviews.set(token, { scope, selection: selection ?? null, projectRoot, expiresAt: Date.now() + 2 * 60_000 });
      sendJson(response, 200, { token, preview: { scope, projectRoot, target: plan.target, needs: plan.needs } });
      return;
    }
    if (url.pathname === "/api/edition/apply" && method === "POST") {
      const body = await readJsonBody(request);
      const record = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
      if (record["confirm"] !== true) throw new HttpError(400, "Saving a Profile choice requires an explicit confirm:true flag after a preview.");
      const token = record["token"];
      if (typeof token !== "string" || token.length === 0) throw new HttpError(400, "The preview token is required.");
      pruneExpiredPreviews(context);
      const pending = context.pendingEditionPreviews.get(token);
      if (!pending) throw new HttpError(400, "Unknown, expired, or already used preview token. Preview again.");
      context.pendingEditionPreviews.delete(token);
      if (pending.scope === "every") {
        if (!pending.selection) throw new HttpError(400, "The preview is missing its selection.");
        await writeMachineDefaultChoice(pending.selection);
      } else if (pending.scope === "project") {
        if (!pending.selection) throw new HttpError(400, "The preview is missing its selection.");
        const projects = await readSeenProjectViews();
        if (!isSeenProject(pending.projectRoot, projects)) throw new HttpError(400, "That project is no longer in the seen-projects list.");
        await writeMachineProjectChoice(pending.projectRoot, pending.selection);
      } else {
        await clearMachineProjectChoice(pending.projectRoot);
      }
      sendJson(response, 200, {
        choice: await readEditionSummary(context.projectRoot),
        projects: await readSeenProjectViews(),
      });
      return;
    }
    if (url.pathname === "/api/settings" && method === "GET") {
      sendJson(response, 200, await readSettings(context.projectRoot));
      return;
    }
    if (url.pathname === "/api/health" && method === "GET") {
      sendJson(response, 200, { ok: true, mode: "local" });
      return;
    }
    throw new HttpError(404, "Unknown API route.");
  } catch (error) {
    const status = error instanceof HttpError ? error.status : error instanceof ProjectProfileError ? error.status : 400;
    const message = error instanceof Error ? error.message : String(error);
    if (status >= 500) process.stderr.write(`[desktop] request failed: ${message}\n`);
    sendJson(response, status, { error: message });
  }
}

/**
 * Starts the local HTTP server. Always binds loopback. Pass `port: 0` to let the OS choose a free port, which is
 * how the Electron shell avoids colliding with a browser development session or another local service.
 */
export async function startNotchedServer(options: { port?: number; quiet?: boolean; onSignInFinished?: (outcome: string) => void } = {}): Promise<NotchedServerHandle> {
  const projectRoot = await findProjectRoot(join(HERE, "..", ".."));
  const notchedRoot = await findNotchedRoot(join(HERE, "..", ".."));
  const context: ServerContext = { projectRoot, notchedRoot, pendingEditionPreviews: new Map(), pendingScreenPreviews: new Map(), boundPort: 0, ...(options.onSignInFinished ? { onSignInFinished: options.onSignInFinished } : {}) };
  const server: Server = createServer((request, response) => {
    void handle(request, response, context);
  });
  const requestedPort = options.port ?? 0;
  if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
    throw new Error(`Invalid port '${String(options.port)}'. Use 0 for an OS-assigned port or an integer up to 65535.`);
  }
  await new Promise<void>((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException) => {
      server.off("listening", onListening);
      if (error.code === "EADDRINUSE") reject(new Error(`Port ${requestedPort} is already in use on ${HOST}. Stop that process or use PORT=0.`));
      else reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(requestedPort, HOST);
  });
  const address = server.address() as AddressInfo;
  context.boundPort = address.port;
  if (!options.quiet) process.stdout.write(`[desktop] local server listening on http://${HOST}:${address.port} (loopback only)\n`);
  return {
    origin: `http://${HOST}:${address.port}`,
    port: address.port,
    summary: { projectRoot, notchedRoot },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

/**
 * The Notched checkout Desktop runs from: the nearest folder upward that holds the hook source and tsx, which is where
 * the built hook and the default settings come from. Falls back to the start folder.
 */
/**
 * Notched's own folder: where the built hook and the default settings files live. In a checkout it is the repository
 * (hook sources and tsx present); in an installed release it is the folder with release.json, which packaged Desktop
 * sits inside (apps/desktop/<packaged app>/resources/...).
 */
async function findNotchedRoot(startDir: string): Promise<string> {
  const markers = [join("apps", "claude-code-hook", "src", "main.ts"), join("node_modules", "tsx", "dist", "cli.mjs")];
  let directory = resolve(startDir);
  for (let depth = 0; depth < 12; depth += 1) {
    if (await exists(join(directory, "release.json")) && await exists(join(directory, "apps", "claude-code-hook", "dist"))) return directory;
    let found = true;
    for (const marker of markers) {
      try {
        await lstat(join(directory, marker));
      } catch {
        found = false;
        break;
      }
    }
    if (found) return directory;
    const parent = resolve(directory, "..");
    if (parent === directory) break;
    directory = parent;
  }
  return resolve(startDir);
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}
