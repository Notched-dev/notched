// `pnpm inspect`: what Notched Desktop sees, for an agent, as JSON. Read-only by construction.
//
// It starts Desktop's own server in this process on a private loopback port, asks it only the read endpoints listed
// below (GET, never a preview or an apply), prints the answers, and stops. So an agent sees exactly the data the
// screens show, without a browser, a window, or a port to find. `screen` goes one step further and opens Desktop's
// real window in capture mode (see main.mjs) to save what each screen looks like.
//
// Nothing proprietary leaves: the endpoints already carry prompts only as a fingerprint and length and tool inputs
// only as fingerprints; on top of that every answer is scrubbed (scrubForAgent) of any prompt, instruction, template,
// package or raw-file text, and of anything shaped like a key or token. Keys are never read: settings say where a key
// is found, never its value.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startNotchedServer } from "./server.js";

type Topic = { what: string; usage: string; paths: (args: string[], options: Options) => string[] };
interface Options { period: string; limit: number; events: boolean; text: boolean; project?: string }

const TOPICS: Record<string, Topic> = {
  home: { what: "The Overview: tasks, results, problems caught, cost, projects.", usage: "home [--period today|7d|30d|all]", paths: (_a, o) => [`/api/home?period=${o.period}`] },
  runs: { what: "Runs, newest first, as the Runs screen lists them (--limit rows).", usage: "runs [--period ...] [--limit 20]", paths: (_a, o) => [`/api/receipts?period=${o.period}`] },
  run: {
    what: "One run: what happened, its to-dos, gate, receipt check, and its live events.",
    usage: "run <runId> [--project <dir>] [--events]",
    paths: (a, o) => {
      if (!a[0]) throw new Error("run needs a run id (see `inspect runs`).");
      const project = o.project ?? process.env["NOTCHED_PROJECT_ROOT"] ?? process.cwd();
      return [`/api/receipts/one?${new URLSearchParams({ project, runId: a[0] })}`, `/api/live-runs/run?${new URLSearchParams({ runId: a[0] })}`];
    },
  },
  notes: {
    what: "What Notched has learned about a project (machine-local notes) and which reach models.",
    usage: "notes [--project <dir>]",
    paths: (_a, o) => [`/api/project-notes${o.project ? `?${new URLSearchParams({ project: o.project })}` : ""}`],
  },
  mistakes: { what: "What agents said Notched got wrong on this computer, grouped by part.", usage: "mistakes", paths: () => ["/api/mistakes"] },
  library: { what: "The Profiles in the library, their notches, and which is in use.", usage: "library", paths: () => ["/api/library"] },
  profile: {
    what: "One Profile's page: levels side by side, how a level works, what it needs here.",
    usage: "profile <profileId> <version> [level]",
    paths: (a) => {
      if (!a[0] || !a[1]) throw new Error("profile needs a Profile id and version, e.g. `inspect profile core 1.1 strict`.");
      return [`/api/profile?${new URLSearchParams({ profileId: a[0], version: a[1], ...(a[2] ? { intensityId: a[2] } : {}) })}`];
    },
  },
  models: {
    what: "The models a Profile runs with here: the machine's defaults, its own, and what wins.",
    usage: "models <profileId>",
    paths: (a) => {
      if (!a[0]) throw new Error("models needs a Profile id.");
      return [`/api/profile-settings?${new URLSearchParams({ profileId: a[0] })}`];
    },
  },
  settings: { what: "Install state, providers (where each key is found, never its value), Council and Supervisor defaults.", usage: "settings", paths: () => ["/api/settings", "/api/settings/models"] },
  connections: { what: "Which agents are connected, hook updates, and recent hook crashes.", usage: "connections", paths: () => ["/api/connections"] },
  live: { what: "Live sessions and runs (event lists only with --events; they are large).", usage: "live [--events]", paths: () => ["/api/live-runs"] },
  timings: { what: "How long each screen's data takes to build here, in ms.", usage: "timings", paths: () => [] },
  screen: { what: "Opens Desktop's real window in capture mode and saves each screen: a PNG, its visible text, console errors.", usage: "screen [route ...] [--text], e.g. screen overview runs profile/core/1.1/strict", paths: () => [] },
};

const ALLOWED = new Set(["/api/home", "/api/receipts", "/api/receipts/one", "/api/live-runs", "/api/live-runs/run", "/api/library", "/api/profile", "/api/profile-settings", "/api/settings", "/api/settings/models", "/api/connections", "/api/health", "/api/project-notes", "/api/mistakes"]);

// ------------------------------------------------------------------ scrubbing

/** Fields whose text is never shown to an agent: Profile instructions and anything that is a file's raw content. */
const DROP_FIELDS = /^(instructions?|systemPrompt|promptText|prompts|template|templates|package|packageText|raw|content|body|text_raw)$/i;
/** Values shaped like credentials: provider keys, bearer tokens, NAME_KEY=value lines, private keys. */
const SECRET = /((?<![A-Za-z0-9])sk[-_](?:[A-Za-z0-9]{1,8}-)*[A-Za-z0-9_]{16,}|Bearer\s+[A-Za-z0-9._~+/=-]{16,}|\b[A-Z][A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD)\s*=(?!=)\s*[^\s"'`$]{6,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/g;

/**
 * A copy of an answer that is safe to hand an agent: no Profile prompt or instruction text (a `prompt` keeps only its
 * fingerprint and length), no raw file content, and anything shaped like a credential masked.
 */
export function scrubForAgent(value: unknown, key = ""): unknown {
  if (typeof value === "string") return value.replace(SECRET, "[hidden]");
  if (Array.isArray(value)) return value.map((item) => scrubForAgent(item, key));
  if (value === null || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [field, item] of Object.entries(value as Record<string, unknown>)) {
    if (DROP_FIELDS.test(field)) { out[field] = "[not shown]"; continue; }
    if (/^prompt$/i.test(field)) {
      // Only a prompt's fingerprint and length: never its words.
      if (item && typeof item === "object" && !Array.isArray(item)) {
        const prompt = item as Record<string, unknown>;
        out[field] = Object.fromEntries(Object.entries(prompt).filter(([name]) => /^(sha256|length|shortHash|ref|sealed)$/.test(name)));
      } else out[field] = "[not shown]";
      continue;
    }
    out[field] = scrubForAgent(item, field);
  }
  return out;
}

// ------------------------------------------------------------------ the command

function parse(argv: string[]): { topic: string; args: string[]; options: Options } {
  const options: Options = { period: "7d", limit: 20, events: false, text: false };
  const args: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index]!;
    if (item === "--period") options.period = argv[++index] ?? "7d";
    else if (item === "--limit") options.limit = Math.max(1, Number(argv[++index]) || 20);
    else if (item === "--events") options.events = true;
    else if (item === "--text") options.text = true;
    else if (item === "--project") options.project = resolve(argv[++index] ?? ".");
    else args.push(item);
  }
  return { topic: args.shift() ?? "help", args, options };
}

/** Trims what is too big to be useful to read: long run lists, and live event lists unless asked for. */
function trim(path: string, body: unknown, options: Options): unknown {
  if (!body || typeof body !== "object") return body;
  const record = body as Record<string, unknown>;
  if (path.startsWith("/api/receipts?") && Array.isArray(record["rows"])) {
    const rows = record["rows"] as unknown[];
    return { ...record, rows: rows.slice(0, options.limit), rowsShown: Math.min(rows.length, options.limit), rowsTotal: rows.length };
  }
  if (path.startsWith("/api/live-runs") && !options.events) return dropEvents(record);
  return body;
}

function dropEvents(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(dropEvents);
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [field, item] of Object.entries(value as Record<string, unknown>)) {
    if ((field === "events" || field === "outsideEvents") && Array.isArray(item)) out[`${field}Count`] = item.length;
    else out[field] = dropEvents(item);
  }
  return out;
}

/** Asks Desktop's server the given read endpoints and returns each answer, scrubbed, with how long it took. */
export async function inspect(paths: string[], options: Options): Promise<Array<{ path: string; status: number; ms: number; body: unknown }>> {
  for (const path of paths) {
    const pathname = new URL(path, "http://local").pathname;
    if (!ALLOWED.has(pathname)) throw new Error(`${pathname} is not one of the read endpoints inspect may use.`);
  }
  // Quiet: an agent reading the JSON should get only the JSON.
  const server = await startNotchedServer({ port: 0, quiet: true });
  try {
    const answers = [];
    for (const path of paths) {
      const started = performance.now();
      const response = await fetch(`${server.origin}${path}`, { headers: { accept: "application/json" } });
      const text = await response.text();
      const ms = Math.round(performance.now() - started);
      let body: unknown = text;
      try { body = JSON.parse(text); } catch { /* not JSON: kept as text, still scrubbed */ }
      answers.push({ path, status: response.status, ms, body: scrubForAgent(trim(path, body, options)) });
    }
    return answers;
  } finally {
    await server.close();
  }
}

async function timings(options: Options): Promise<unknown> {
  const library = await inspect(["/api/library"], options);
  const entries = ((library[0]?.body as { entries?: Array<{ profileId: string; version: string }> })?.entries ?? []);
  const first = entries[0];
  const paths = ["/api/home?period=7d", "/api/receipts?period=7d", "/api/library", "/api/live-runs", "/api/connections", "/api/settings", "/api/settings/models", ...(first ? [`/api/profile?${new URLSearchParams({ profileId: first.profileId, version: first.version })}`, `/api/profile-settings?${new URLSearchParams({ profileId: first.profileId })}`] : [])];
  const answers = await inspect(paths, options);
  return { note: "Milliseconds for the server to build each screen's data here (a warm second ask is often faster).", ms: Object.fromEntries(answers.map((answer) => [answer.path, answer.ms])) };
}

const HERE = dirname(fileURLToPath(import.meta.url));
const DESKTOP = resolve(HERE, "..");

/** Opens Desktop's real window in capture mode (a separate, hidden instance) and returns what each screen showed. */
async function screen(routes: string[], options: Options): Promise<unknown> {
  const dir = await mkdtemp(join(tmpdir(), "notched-screen-"));
  const electron = (await import("electron")).default as unknown as string;
  // Capture mode loads the bundled server, so build it from the current source first (a few tens of ms).
  await run(process.execPath, [join(DESKTOP, "scripts", "build-server.mjs")], {});
  const hashes = (routes.length ? routes : ["overview"]).map(toHash);
  await run(electron, [DESKTOP], { NOTCHED_DESKTOP_CAPTURE: dir, NOTCHED_DESKTOP_CAPTURE_ROUTES: hashes.join(",") }, 90_000);
  const summaryPath = join(dir, "capture.json");
  if (!existsSync(summaryPath)) throw new Error(`Desktop did not write a capture (folder: ${dir}).`);
  const summary = JSON.parse(await readFile(summaryPath, "utf8")) as { screens: Array<{ textFile: string }> };
  const screens = [];
  for (const item of summary.screens) {
    const text = String(scrubForAgent(await readFile(join(dir, item.textFile), "utf8")));
    screens.push({ ...item, image: join(dir, (item as { image?: string }).image ?? ""), textFile: join(dir, item.textFile), ...(options.text ? { text } : { textStart: text.slice(0, 400) }) });
  }
  return { folder: dir, note: "Open each image to see the screen; the text file is everything it showed (pass --text to include it here).", ...summary, screens };
}

/**
 * A route as the app's hash: `profile/core/1.1/strict`, `/runs` and `#/runs` all work. Git Bash on Windows turns an
 * argument like `/runs` into `C:/Program Files/Git/runs`; that prefix is undone.
 */
export function toHash(route: string): string {
  const path = route.trim().replace(/^#/, "").replace(/^[A-Za-z]:[\\/].*?[\\/]Git[\\/]/i, "").replace(/^\/+/, "");
  return `#/${path || "overview"}`;
}

function run(command: string, args: string[], env: Record<string, string>, timeoutMs = 60_000): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { env: { ...process.env, ...env }, stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    const timer = setTimeout(() => { child.kill(); reject(new Error(`${command} took longer than ${timeoutMs / 1000} s.`)); }, timeoutMs);
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("exit", (code) => { clearTimeout(timer); code === 0 ? resolvePromise() : reject(new Error(`${command} exited with ${code}: ${stderr.slice(-600)}`)); });
  });
}

function help(): unknown {
  return {
    about: "Read-only: what Notched Desktop sees, as JSON. Never writes, never shows keys, Profile instructions, prompts or raw files.",
    usage: "pnpm -s inspect <topic> [args] [--project <dir>] [--period today|7d|30d|all] [--limit N] [--events]",
    topics: Object.fromEntries(Object.entries(TOPICS).map(([name, topic]) => [name, `${topic.usage}: ${topic.what}`])),
  };
}

async function main(): Promise<void> {
  const { topic, args, options } = parse(process.argv.slice(2));
  if (options.project) process.env["NOTCHED_PROJECT_ROOT"] = options.project;
  let result: unknown;
  if (topic === "help" || !TOPICS[topic]) result = topic === "help" ? help() : { error: `Unknown topic '${topic}'.`, ...(help() as object) };
  else if (topic === "timings") result = await timings(options);
  else if (topic === "screen") result = await screen(args, options);
  else {
    const answers = await inspect(TOPICS[topic]!.paths(args, options), options);
    result = answers.length === 1 ? { ms: answers[0]!.ms, status: answers[0]!.status, ...(answers[0]!.body as object) } : { answers };
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    process.stdout.write(`${JSON.stringify({ error: error instanceof Error ? error.message : String(error) })}\n`);
    process.exitCode = 1;
  });
}
