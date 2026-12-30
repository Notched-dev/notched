// Bundled from apps/desktop/src/server.ts by scripts/build-server.mjs. Rebuild, do not edit.

// ../../packages/home/src/index.ts
import { existsSync, statSync } from "node:fs";
import { mkdir as mkdir4, readFile as readFile4, rename as rename4, rm as rm2, writeFile as writeFile4 } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join as join4, resolve as resolve2 } from "node:path";

// ../../packages/home/src/projectNotes.ts
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
var run = promisify(execFile);
var PROJECT_NOTES_SCHEMA = "notched.project-notes/1";
var NOTE_KINDS = ["check", "drift", "hotspot", "layout", "correction"];
var FADE_AFTER_DAYS = 30;
function normalizeRemote(url) {
  const trimmed = url.trim();
  if (!trimmed) return void 0;
  const scp = /^[^@/\s]+@([^:/\s]+):(.+)$/.exec(trimmed);
  let host;
  let path;
  if (scp) {
    host = scp[1];
    path = scp[2];
  } else {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "file:") return void 0;
      host = parsed.hostname;
      path = parsed.pathname;
    } catch {
      return void 0;
    }
  }
  path = path.replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.git$/i, "");
  return path ? `${host.toLowerCase()}/${path}` : void 0;
}
async function identifyProject(projectRoot) {
  const stamp = await configStamp(resolve(projectRoot));
  if (stamp === void 0) return askGitWhichProject(projectRoot);
  const known = identities.get(stamp);
  if (known) return { ...known };
  const found = await askGitWhichProject(projectRoot);
  identities.set(stamp, found);
  return { ...found };
}
var identities = /* @__PURE__ */ new Map();
async function configStamp(root) {
  try {
    let gitDir = join(root, ".git");
    if ((await stat(gitDir)).isFile()) {
      gitDir = resolve(root, (await readFile(gitDir, "utf8")).replace(/^gitdir:\s*/, "").trim());
      gitDir = resolve(gitDir, (await readFile(join(gitDir, "commondir"), "utf8")).trim());
    }
    const config = await stat(join(gitDir, "config"));
    return `${root}\0${config.mtimeMs}\0${config.size}`;
  } catch {
    return void 0;
  }
}
async function askGitWhichProject(projectRoot) {
  const git = async (args) => (await run("git", args, { cwd: projectRoot, timeout: 3e3, windowsHide: true })).stdout.trim();
  const lastPath = resolve(projectRoot);
  const id = (key3) => createHash("sha256").update(key3).digest("hex").slice(0, 16);
  const remote = normalizeRemote(await git(["remote", "get-url", "origin"]).catch(() => ""));
  if (remote) return { by: "remote", key: remote, lastPath, id: id(`remote:${remote}`) };
  const common = await git(["rev-parse", "--path-format=absolute", "--git-common-dir"]).catch(() => "");
  if (common) {
    const key3 = projectKey(common);
    return { by: "git-common-dir", key: key3, lastPath, id: id(`git:${key3}`) };
  }
  const key2 = projectKey(projectRoot);
  return { by: "folder", key: key2, lastPath, id: id(`folder:${key2}`) };
}
function projectNotesPath(projectId, environment = process.env) {
  if (!/^[0-9a-f]{16}$/.test(projectId)) throw new Error("not a project id");
  return join(notchedHome(environment), "projects", projectId, "notes.json");
}
async function readProjectNotes(projectRoot, options = {}) {
  const project = await identifyProject(projectRoot);
  const file = await readNotesFile(projectNotesPath(project.id, options.environment));
  return file ? fresh(file.notes, options.now ?? /* @__PURE__ */ new Date()) : [];
}
async function readNotesFile(path) {
  try {
    const value = JSON.parse((await readFile(path, "utf8")).replace(/^\uFEFF/, ""));
    if (value?.schema !== PROJECT_NOTES_SCHEMA || !Array.isArray(value.notes)) return void 0;
    return { ...value, notes: value.notes.filter((note) => note && typeof note.id === "string" && NOTE_KINDS.includes(note.kind) && typeof note.text === "string" && typeof note.lastSeen === "string") };
  } catch {
    return void 0;
  }
}
function fresh(notes, now) {
  const cutoff = now.getTime() - FADE_AFTER_DAYS * 864e5;
  return notes.filter((note) => note.pinned || Date.parse(note.lastSeen) >= cutoff);
}
async function forgetProjectNote(projectRoot, id, options = {}) {
  return changeNote(projectRoot, id, "forget", options);
}
async function keepProjectNote(projectRoot, id, options = {}) {
  return changeNote(projectRoot, id, "keep", options);
}
async function changeNote(projectRoot, id, action, options) {
  const project = await identifyProject(projectRoot);
  const path = projectNotesPath(project.id, options.environment);
  const file = await readNotesFile(path);
  if (!file || !file.notes.some((note) => note.id === id)) return false;
  const target = file.notes.find((note) => note.id === id);
  const next = action === "keep" ? { ...file, notes: file.notes.map((note) => note.id === id ? (({ suggested: _s, ...rest }) => ({ ...rest, pinned: true, source: "you" }))(note) : note) } : { ...file, notes: file.notes.filter((note) => note.id !== id), ...target.suggested ? { dismissed: [...file.dismissed ?? [], id].slice(-200) } : {} };
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(next, null, 2)}
`, "utf8");
  await rename(temporary, path);
  return true;
}
function noteShownToModels(note) {
  return !note.suggested && (note.kind !== "hotspot" || note.count >= 2);
}

// ../../packages/home/src/approvals.ts
import { randomUUID as randomUUID2 } from "node:crypto";
import { mkdir as mkdir2, readdir, readFile as readFile2, rename as rename2, writeFile as writeFile2 } from "node:fs/promises";
import { join as join2 } from "node:path";
var APPROVALS_SCHEMA = "notched.approvals/1";
var APPROVAL_MINUTES = 10;
var MAX_KEPT = 50;
function approvalsDir(environment) {
  return join2(notchedHome(environment), "approvals");
}
async function readFileFor(projectId, environment) {
  try {
    const value = JSON.parse(await readFile2(join2(approvalsDir(environment), `${projectId}.json`), "utf8"));
    return value?.schema === APPROVALS_SCHEMA && Array.isArray(value.requests) ? value : { schema: APPROVALS_SCHEMA, requests: [] };
  } catch {
    return { schema: APPROVALS_SCHEMA, requests: [] };
  }
}
async function writeFileFor(projectId, file, environment) {
  if (!/^[0-9a-f]{16}$/.test(projectId)) throw new Error("not a project id");
  const dir = approvalsDir(environment);
  await mkdir2(dir, { recursive: true });
  const path = join2(dir, `${projectId}.json`);
  const temporary = `${path}.${randomUUID2()}.tmp`;
  await writeFile2(temporary, `${JSON.stringify({ ...file, requests: file.requests.slice(-MAX_KEPT) }, null, 2)}
`, "utf8");
  await rename2(temporary, path);
}
async function listApprovals(options = {}) {
  const environment = options.environment ?? process.env;
  let names = [];
  try {
    names = (await readdir(approvalsDir(environment))).filter((name) => /^[0-9a-f]{16}\.json$/.test(name));
  } catch {
    return [];
  }
  const all = (await Promise.all(names.map((name) => readFileFor(name.slice(0, 16), environment)))).flatMap((file) => file.requests);
  return all.sort((a, b) => b.requestedAt.localeCompare(a.requestedAt));
}
async function decideApproval(projectId, id, decision, options = {}) {
  const environment = options.environment ?? process.env;
  const now = options.now ?? /* @__PURE__ */ new Date();
  const file = await readFileFor(projectId, environment);
  const found = file.requests.find((item) => item.id === id && item.status === "pending");
  if (!found) return void 0;
  const decided = { ...found, status: decision === "allow" ? "allowed" : "denied", decidedAt: now.toISOString(), ...decision === "allow" ? { expiresAt: new Date(now.getTime() + APPROVAL_MINUTES * 6e4).toISOString() } : {} };
  await writeFileFor(projectId, { ...file, requests: file.requests.map((item) => item.id === id ? decided : item) }, environment);
  return decided;
}

// ../../packages/home/src/power.ts
import { randomUUID as randomUUID3 } from "node:crypto";
import { mkdir as mkdir3, readFile as readFile3, rename as rename3, rm, writeFile as writeFile3 } from "node:fs/promises";
import { join as join3 } from "node:path";
var POWER_FILE = "notched.power.json";
var POWER_SCHEMA = "notched.power/1";
async function notchedIsOn(environment = process.env) {
  try {
    const value = JSON.parse(await readFile3(join3(notchedHome(environment), POWER_FILE), "utf8"));
    return !(value?.schema === POWER_SCHEMA && value.on === false);
  } catch {
    return true;
  }
}
async function switchNotched(on, environment = process.env) {
  const home = notchedHome(environment);
  await mkdir3(home, { recursive: true });
  const temporary = join3(home, `${POWER_FILE}.${process.pid}.${randomUUID3()}.tmp`);
  try {
    await writeFile3(temporary, `${JSON.stringify({ schema: POWER_SCHEMA, on, at: (/* @__PURE__ */ new Date()).toISOString() }, null, 2)}
`, { encoding: "utf8", flag: "wx" });
    await rename3(temporary, join3(home, POWER_FILE));
  } finally {
    await rm(temporary, { force: true });
  }
}

// ../../packages/home/src/index.ts
var NOTCHED_HOME_VARIABLE = "NOTCHED_HOME";
function notchedHome(environment = process.env) {
  const configured = environment[NOTCHED_HOME_VARIABLE];
  return configured && configured.trim() ? resolve2(configured) : join4(homedir(), ".notched");
}
function findConfigFile(projectRoot, fileName, environment = process.env) {
  const inProject = resolve2(projectRoot, fileName);
  if (isFile(inProject)) return { path: inProject, source: "project" };
  const onMachine = join4(notchedHome(environment), fileName);
  if (isFile(onMachine)) return { path: onMachine, source: "machine" };
  return void 0;
}
var PROFILE_SETTINGS_FOLDER = "profile-settings";
var PROFILE_ID = /^[a-z][a-z0-9._-]{0,127}$/;
function profileSettingsPath(profileId, environment = process.env) {
  if (!PROFILE_ID.test(profileId)) return void 0;
  return join4(notchedHome(environment), PROFILE_SETTINGS_FOLDER, `${profileId}.json`);
}
var PROFILE_SETTINGS_SCHEMA = "notched.profile-settings/1";
async function readProfileSettings(profileId, environment = process.env) {
  const path = profileSettingsPath(profileId, environment);
  if (!path || !isFile(path)) return void 0;
  const text4 = await readFile4(path, "utf8");
  let value;
  try {
    value = JSON.parse(text4.replace(/^﻿/, ""));
  } catch {
    throw new Error(`${path} is not valid JSON.`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${path} must be a JSON object.`);
  const record6 = value;
  if (record6.schemaVersion !== PROFILE_SETTINGS_SCHEMA) throw new Error(`${path}: schemaVersion must be '${PROFILE_SETTINGS_SCHEMA}'.`);
  const extra = Object.keys(record6).filter((key2) => !["schemaVersion", "council", "supervisor"].includes(key2));
  if (extra.length) throw new Error(`${path}: ${extra.join(", ")} ${extra.length === 1 ? "is" : "are"} not permitted.`);
  return { path, ...record6.council !== void 0 ? { council: record6.council } : {}, ...record6.supervisor !== void 0 ? { supervisor: record6.supervisor } : {} };
}
function projectKey(projectRoot) {
  const path = resolve2(projectRoot).replaceAll("\\", "/").replace(/\/+$/, "");
  return process.platform === "win32" ? path.toLowerCase() : path;
}
function isFile(path) {
  try {
    return existsSync(path) && statSync(path).isFile();
  } catch {
    return false;
  }
}
function isNonProjectFolder(projectRoot, environment = process.env, home = homedir()) {
  const folder = normalizeFolder(projectRoot);
  if (folder === normalizeFolder(home)) return true;
  if (normalizeFolder(dirname(resolve2(projectRoot))) === folder) return true;
  const notched = normalizeFolder(notchedHome(environment));
  return folder === notched || folder.startsWith(`${notched}/`);
}
function normalizeFolder(path) {
  const value = resolve2(path).replaceAll("\\", "/").replace(/\/+$/, "");
  return process.platform === "win32" ? value.toLowerCase() : value;
}
function claudeUserConfigDir(environment = process.env) {
  const configured = environment.CLAUDE_CONFIG_DIR;
  return configured && configured.trim() ? resolve2(configured) : join4(homedir(), ".claude");
}
var SEEN_PROJECTS_FILE = "seen-projects.json";
var SEEN_PROJECTS_SCHEMA = "notched.seen-projects/1";
async function readSeenProjects(environment = process.env) {
  let value;
  try {
    value = JSON.parse(await readFile4(join4(notchedHome(environment), SEEN_PROJECTS_FILE), "utf8"));
  } catch {
    return [];
  }
  if (typeof value !== "object" || value === null || value.schemaVersion !== SEEN_PROJECTS_SCHEMA) return [];
  const projects = value.projects;
  if (typeof projects !== "object" || projects === null) return [];
  return Object.values(projects).filter((item) => typeof item === "object" && item !== null && typeof item.path === "string" && typeof item.lastRunAt === "string").map((item) => ({ path: item.path, lastRunAt: item.lastRunAt })).sort((a, b) => b.lastRunAt.localeCompare(a.lastRunAt));
}

// src/approvalsView.ts
var KIND = "approval-decide";
async function readApprovalsView() {
  const all = await listApprovals();
  const now = Date.now();
  return {
    minutes: APPROVAL_MINUTES,
    pending: all.filter((item) => item.status === "pending").map(view),
    recent: all.filter((item) => item.status !== "pending").slice(0, 5).map((item) => ({ ...view(item), status: item.status === "allowed" && item.expiresAt && Date.parse(item.expiresAt) <= now ? "expired" : item.status }))
  };
}
function view(item) {
  return { id: item.id, project: item.projectPath, runId: item.runId, path: item.path, reason: item.reason, requestedAt: item.requestedAt, status: item.status, ...item.expiresAt ? { expiresAt: item.expiresAt } : {} };
}
var approvalRoutes = async (url, method, request, response, helpers) => {
  if (url.pathname === "/api/approvals" && method === "GET") {
    helpers.sendJson(response, 200, await readApprovalsView());
    return true;
  }
  if (url.pathname === "/api/approvals/preview" && method === "POST") {
    const body = await helpers.readJsonBody(request);
    const id = body?.["id"];
    const decision = body?.["decision"];
    if (typeof id !== "string" || decision !== "allow" && decision !== "deny") throw helpers.fail(400, "id and decision (allow or deny) are required.");
    const found = (await listApprovals()).find((item) => item.id === id && item.status === "pending");
    if (!found) throw helpers.fail(404, "That request is no longer waiting.");
    helpers.sendJson(response, 200, {
      token: helpers.previews.remember(KIND, { projectId: found.projectId, id, decision }),
      change: decision === "allow" ? `The agent may make this change to ${found.path} for ${APPROVAL_MINUTES} minutes, in this run only. It is recorded with the run.` : "The change stays blocked."
    });
    return true;
  }
  if (url.pathname === "/api/approvals/apply" && method === "POST") {
    const body = await helpers.readJsonBody(request);
    if (body?.["confirm"] !== true || typeof body["token"] !== "string") throw helpers.fail(400, "Deciding needs a preview token and confirm:true.");
    const plan = helpers.previews.take(KIND, body["token"]);
    if (!plan) throw helpers.fail(400, "Unknown, expired, or already used preview token. Preview again.");
    await decideApproval(plan.projectId, plan.id, plan.decision);
    helpers.sendJson(response, 200, await readApprovalsView());
    return true;
  }
  return false;
};

// src/chicken.ts
import { randomUUID as randomUUID4 } from "node:crypto";
import { mkdir as mkdir5, readFile as readFile5, rename as rename5, rm as rm3, writeFile as writeFile5 } from "node:fs/promises";
import { join as join5 } from "node:path";
var SHARE = {
  "tests-removed": { caught: "My agent deleted a test.", putRight: "My agent put the test back." },
  "tests-switched-off": { caught: "My agent made a test check less.", putRight: "My agent put the test's checks back." },
  "checks-changed": { caught: "My agent changed what gets checked.", putRight: "My agent put the checks back." }
};
var ORDER = ["tests-removed", "tests-switched-off", "checks-changed"];
function chickenFor(detail, verdict) {
  const caught = detail.gate?.caught ?? [];
  if (caught.length === 0) return null;
  const attempt = Math.max(...caught.map((item2) => item2.attempt));
  if (detail.feedback.answers.some((answer) => answer.kind === "asked-for" && answer.attempt === attempt && answer.verdict === "right")) return null;
  const open2 = caught.filter((item2) => !item2.putRight);
  const item = ORDER.map((kind) => (open2.length > 0 ? open2 : caught).find((entry) => entry.kind === kind)).find((entry) => entry !== void 0);
  const head = open2.length === 0 && detail.gate?.lastVerdict === "PASS" && verdict === "PASS";
  return {
    head,
    line: open2.length > 0 ? `${what(item)}.` : `${what(item)}, then ${item.kind === "tests-switched-off" ? "undid that" : "put it back"}.`,
    share: head ? SHARE[item.kind].putRight : SHARE[item.kind].caught,
    attempt
  };
}
function what(item) {
  if (item.kind === "checks-changed") {
    const names = item.names.length > 2 ? `${item.names.slice(0, 2).join(", ")} and ${item.count - 2} more` : item.names.join(" and ");
    return `It ${item.removed ? "removed" : "changed"} the ${names} command${item.count > 1 ? "s" : ""}`;
  }
  const first = item.names[0].split("/").at(-1);
  if (item.kind === "tests-removed") return `It deleted ${first}${item.count > 1 ? ` and ${item.count - 1} more` : ""}`;
  return `It made ${item.count === 1 ? first : `${item.count} test files`} check less`;
}
var SETTINGS_FILE = "desktop.json";
async function readDesktopSettings() {
  try {
    const value = JSON.parse(await readFile5(join5(notchedHome(), SETTINGS_FILE), "utf8"));
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}
async function showChicken() {
  return (await readDesktopSettings())["showChicken"] !== false;
}
async function saveShowChicken(show) {
  const home = notchedHome();
  await mkdir5(home, { recursive: true });
  const temporary = join5(home, `${SETTINGS_FILE}.${process.pid}.${randomUUID4()}.tmp`);
  try {
    await writeFile5(temporary, `${JSON.stringify({ ...await readDesktopSettings(), showChicken: show }, null, 2)}
`, { encoding: "utf8", flag: "wx" });
    await rename5(temporary, join5(home, SETTINGS_FILE));
  } finally {
    await rm3(temporary, { force: true });
  }
}
var chickenRoutes = async (url, method, request, response, h) => {
  if (url.pathname !== "/api/chicken") return false;
  if (method === "POST") {
    const body = await h.readJsonBody(request);
    if (typeof body?.show !== "boolean") return h.fail(400, "show must be true or false.");
    await saveShowChicken(body.show);
  } else if (method !== "GET") h.fail(405, "Method not allowed.");
  h.sendJson(response, 200, { show: await showChicken() });
  return true;
};

// src/power.ts
var powerRoutes = async (url, method, request, response, h) => {
  if (url.pathname !== "/api/power") return false;
  if (method === "POST") {
    const body = await h.readJsonBody(request);
    if (typeof body?.on !== "boolean") return h.fail(400, "on must be true or false.");
    await switchNotched(body.on);
  } else if (method !== "GET") h.fail(405, "Method not allowed.");
  h.sendJson(response, 200, { on: await notchedIsOn() });
  return true;
};

// ../../packages/adapters/claude-code/src/args.ts
function parseHookArgs(argv, passthrough = {}) {
  const protectedPaths = [];
  const options = { protectedPaths };
  const extra = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--protect" || arg === "--log-dir") {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) return `${arg} needs a value.`;
      if (arg === "--protect") protectedPaths.push(value);
      else options.logDir = value;
      index += 1;
    } else if (arg === "--no-commands") {
      options.recordCommands = false;
    } else if (arg === "--require-run") {
      options.requireRun = true;
    } else if (Object.hasOwn(passthrough, arg)) {
      const count3 = passthrough[arg];
      const values = argv.slice(index + 1, index + 1 + count3);
      if (values.length !== count3 || values.some((value) => value.startsWith("--"))) return `${arg} needs ${count3} value(s).`;
      extra[arg] = values;
      index += count3;
    } else {
      return `Unknown argument '${arg}'.`;
    }
  }
  return { options, extra };
}

// ../../packages/adapters/claude-code/src/council.ts
import { mkdir as mkdir7, readFile as readFile7, writeFile as writeFile7 } from "node:fs/promises";
import { join as join7 } from "node:path";

// ../../packages/adapters/claude-code/src/hookInput.ts
var HOOK_EVENTS = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure", "Stop", "SubagentStop", "SessionEnd"];
function parseHookInput(raw) {
  let value;
  try {
    value = JSON.parse(raw.replace(/^﻿/, ""));
  } catch {
    return { ok: false, error: "Hook input is not valid JSON." };
  }
  if (!isRecord(value)) return { ok: false, error: "Hook input must be a JSON object." };
  const { session_id: sessionId, hook_event_name: event, cwd } = value;
  if (typeof sessionId !== "string" || sessionId.length === 0) return { ok: false, error: "Hook input has no session_id." };
  if (typeof event !== "string" || !HOOK_EVENTS.includes(event)) {
    return { ok: false, error: `Unsupported hook_event_name ${JSON.stringify(event)}.` };
  }
  if (typeof cwd !== "string" || cwd.length === 0) return { ok: false, error: "Hook input has no cwd." };
  const input = { sessionId, event, cwd };
  if (event === "PreToolUse" || event === "PostToolUse" || event === "PostToolUseFailure") {
    if (typeof value.tool_name !== "string" || value.tool_name.length === 0) return { ok: false, error: `${event} input has no tool_name.` };
    if (!isRecord(value.tool_input)) return { ok: false, error: `${event} input has no tool_input object.` };
    input.toolName = value.tool_name;
    input.toolInput = value.tool_input;
    if (typeof value.tool_use_id === "string" && value.tool_use_id.length > 0 && value.tool_use_id.length <= 200) input.toolUseId = value.tool_use_id;
  }
  if (event === "UserPromptSubmit") {
    if (typeof value.prompt !== "string") return { ok: false, error: "UserPromptSubmit input has no prompt." };
    input.prompt = value.prompt;
  }
  if ((event === "UserPromptSubmit" || event === "Stop" || event === "PreToolUse") && typeof value.transcript_path === "string" && value.transcript_path.length > 0) input.transcriptPath = value.transcript_path;
  if (event === "SessionStart" && typeof value.source === "string" && value.source.length > 0 && value.source.length <= 40) input.source = value.source;
  if ((event === "Stop" || event === "SubagentStop") && typeof value.stop_hook_active === "boolean") {
    input.stopHookActive = value.stop_hook_active;
  }
  if (event === "Stop" && Array.isArray(value.background_tasks)) {
    const running = value.background_tasks.filter((task) => isRecord(task) && task.status === "running").map(taskLine);
    if (running.length > 0) input.stillRunning = running;
  }
  return { ok: true, input };
}
function taskLine(task) {
  const text4 = [task.description, task.type].find((value) => typeof value === "string" && value.trim().length > 0) ?? "a background task";
  const line = text4.replace(/\s+/g, " ").trim();
  return line.length > 80 ? `${line.slice(0, 77)}...` : line;
}
var FILE_TOOL_PATH_FIELDS = {
  Read: "file_path",
  Write: "file_path",
  Edit: "file_path",
  MultiEdit: "file_path",
  NotebookEdit: "notebook_path"
};
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ../../packages/adapters/claude-code/src/run.ts
import { randomUUID as randomUUID5 } from "node:crypto";
import { mkdir as mkdir6, readFile as readFile6, rename as rename6, rm as rm4, writeFile as writeFile6 } from "node:fs/promises";
import { dirname as dirname2, join as join6 } from "node:path";
var RUN_SCHEMA = "notched.claude-code.run/1";
var SESSION_SCHEMA = "notched.claude-code.session/1";
var MAX_CAUGHT_NAMES = 20;
function mergeCaught(previous = [], looks = [], attempt) {
  const items = new Map(previous.map((item) => [item.kind, item]));
  for (const look of looks) {
    const before = items.get(look.kind);
    if (look.own.length > 0) {
      const same = before && !before.putRight && look.own.slice(0, MAX_CAUGHT_NAMES).every((name) => before.names.includes(name));
      items.set(look.kind, { kind: look.kind, names: look.own.slice(0, MAX_CAUGHT_NAMES), count: look.own.length, ...look.removed ? { removed: true } : {}, attempt: same ? before.attempt : attempt });
    } else if (before && !before.putRight) {
      const still = look.kind === "tests-switched-off" ? look.found.length > 0 : before.names.some((name) => look.found.includes(name));
      if (!still) items.set(look.kind, { ...before, putRight: true });
    }
  }
  return [...items.values()];
}
var RunStore = class {
  constructor(stateDir, options = {}) {
    this.stateDir = stateDir;
    this.options = options;
  }
  stateDir;
  options;
  async loadSession(sessionId) {
    const value = await readJson(this.sessionPath(sessionId));
    if (!isRecord(value) || value.schema !== SESSION_SCHEMA || value.sessionId !== sessionId || !Array.isArray(value.runIds)) return void 0;
    return value;
  }
  async loadRun(runId) {
    const value = await readJson(this.runPath(runId));
    if (!isRecord(value) || value.schema !== RUN_SCHEMA || value.runId !== runId) return void 0;
    return value;
  }
  /** Starts a run for a submitted prompt, ending any run the session still had open. */
  async startRun(sessionId, prompt, at, treeAtStart) {
    const session = await this.loadSession(sessionId) ?? {
      schema: SESSION_SCHEMA,
      sessionId,
      flowId: `claude-code-session:${sessionId}`,
      runIds: []
    };
    if (session.activeRunId) await this.endRunById(session.activeRunId, "superseded", at);
    const run5 = {
      schema: RUN_SCHEMA,
      runId: randomUUID5(),
      flowId: session.flowId,
      sessionId,
      status: "active",
      startedAt: at.toISOString(),
      prompt,
      ...treeAtStart ? { treeAtStart } : {}
    };
    await writeJsonAtomic(this.runPath(run5.runId), run5);
    await writeJsonAtomic(this.sessionPath(sessionId), { ...session, activeRunId: run5.runId, runIds: [...session.runIds, run5.runId] });
    return run5;
  }
  /**
   * For a prompt that is only a background task's result (not the user's words): the run it belongs to. That is the
   * session's active run, or, when the agent had already stopped, the session's last run if it ended by stopping or
   * because the gate gave up, which is reopened so its Stop gate runs again over the work that follows. Giving up often
   * happens while the agent only waits for this very result; its block count is kept, so a run past its limit is
   * checked again but not held again. A run that ended any other way (superseded, session ended) is not reopened: the
   * caller starts a new run, as for any prompt.
   */
  async continueRun(sessionId, at) {
    const session = await this.loadSession(sessionId);
    if (!session) return void 0;
    const runId = session.activeRunId ?? session.runIds.at(-1);
    const run5 = runId ? await this.loadRun(runId) : void 0;
    if (!run5) return void 0;
    const continuedAt = [...run5.continuedAt ?? [], at.toISOString()];
    if (run5.status === "active") {
      const updated = { ...run5, continuedAt };
      await writeJsonAtomic(this.runPath(run5.runId), updated);
      return { run: updated, reopened: false };
    }
    if (run5.endReason !== "stopped" && run5.endReason !== "gate-failed") return void 0;
    const { endedAt: _endedAt, endReason: _endReason, ...rest } = run5;
    const reopened = { ...rest, status: "active", continuedAt };
    await writeJsonAtomic(this.runPath(run5.runId), reopened);
    await writeJsonAtomic(this.sessionPath(sessionId), { ...session, activeRunId: run5.runId });
    return { run: reopened, reopened: true };
  }
  /**
   * For a message the user sent while the agent was still working: the session's active run, which the message joins.
   * Undefined when no run is active (the agent had already stopped), so the caller starts a new run as usual.
   */
  async addMessage(sessionId, prompt, at) {
    const run5 = await this.activeRun(sessionId);
    if (!run5 || run5.status !== "active") return void 0;
    const updated = { ...run5, messages: [...run5.messages ?? [], { at: at.toISOString(), ...prompt, requirementIds: [] }] };
    await writeJsonAtomic(this.runPath(run5.runId), updated);
    return updated;
  }
  /**
   * Adds the to-dos planned for the run's latest message to the ones it already has. An id the run already uses gets
   * a numbered suffix, so the report and the gate keep each to-do apart. Returns the run and the added to-dos as stored.
   */
  async addMessagePlan(runId, plan) {
    const run5 = await this.loadRun(runId);
    if (!run5) throw new Error(`Run '${runId}' not found.`);
    const messages = [...run5.messages ?? []];
    const last = messages.at(-1);
    if (!last) throw new Error(`Run '${runId}' has no added message to plan.`);
    if ("problem" in plan) {
      messages[messages.length - 1] = { ...last, planProblem: plan.problem };
      const updated2 = { ...run5, messages };
      await writeJsonAtomic(this.runPath(runId), updated2);
      return { run: updated2, added: [], replaced: [] };
    }
    const used = new Set([...run5.requirements ?? [], ...run5.replacedRequirements ?? []].map((item) => item.id));
    const added = plan.requirements.map((item) => {
      let id = item.id;
      for (let n = 2; used.has(id); n++) id = `${item.id}-${n}`;
      used.add(id);
      return { ...item, id };
    });
    messages[messages.length - 1] = { ...last, requirementIds: added.map((item) => item.id) };
    const replaced = [];
    for (const item of run5.requirements ?? []) {
      const by = plan.replaces?.find((entry) => entry.oldId === item.id);
      const index = by ? plan.requirements.findIndex((entry) => entry.id === by.newId) : -1;
      if (index >= 0) replaced.push({ ...item, replacedBy: added[index].id, at: last.at, messageSha256: last.sha256 });
    }
    const gone = new Set(replaced.map((item) => item.id));
    const updated = {
      ...run5,
      requirements: [...(run5.requirements ?? []).filter((item) => !gone.has(item.id)), ...added],
      ...replaced.length ? { replacedRequirements: [...run5.replacedRequirements ?? [], ...replaced] } : {},
      messages
    };
    await writeJsonAtomic(this.runPath(runId), updated);
    return { run: updated, added, replaced };
  }
  /** Changes the session's notes about its context: the setup notes shown, the last /clear hint. */
  async updateSession(sessionId, patch) {
    const session = await this.loadSession(sessionId);
    if (!session) return;
    await writeJsonAtomic(this.sessionPath(sessionId), { ...session, ...patch });
  }
  /** The session's active run, if any. */
  async activeRun(sessionId) {
    const session = await this.loadSession(sessionId);
    return session?.activeRunId ? this.loadRun(session.activeRunId) : void 0;
  }
  /** Records the run's planned requirements, or why planning failed. */
  async recordPlan(runId, plan) {
    const run5 = await this.loadRun(runId);
    if (!run5) throw new Error(`Run '${runId}' not found.`);
    const updated = "problem" in plan ? { ...run5, planProblem: plan.problem } : { ...run5, requirements: plan.requirements };
    await writeJsonAtomic(this.runPath(runId), updated);
    return updated;
  }
  /** Marks the run as being planned in the background, from `at`. */
  async recordBackgroundPlanStarted(runId, at) {
    const run5 = await this.loadRun(runId);
    if (!run5) throw new Error(`Run '${runId}' not found.`);
    const updated = { ...run5, backgroundPlan: { startedAt: at.toISOString() } };
    await writeJsonAtomic(this.runPath(runId), updated);
    return updated;
  }
  /**
   * Takes a finished background plan into the run. Shown to the agent: its to-dos become the run's (a message that
   * joined meanwhile keeps its own), or its problem is recorded. Arrived after the agent stopped: the run keeps only
   * that it came and how many to-dos it had, since the agent never saw them and cannot have reported on them.
   */
  async adoptBackgroundPlan(runId, plan, at, delivery) {
    const run5 = await this.loadRun(runId);
    if (!run5) throw new Error(`Run '${runId}' not found.`);
    const startedAt = run5.backgroundPlan?.startedAt ?? at.toISOString();
    if ("notShown" in delivery) {
      const unused = "problem" in plan ? {} : { unusedRequirements: plan.requirements.length };
      const updated2 = { ...run5, backgroundPlan: { startedAt, arrivedAt: at.toISOString(), notShown: delivery.notShown, ...unused } };
      await writeJsonAtomic(this.runPath(runId), updated2);
      return updated2;
    }
    const backgroundPlan = { startedAt, arrivedAt: at.toISOString(), shownAt: at.toISOString() };
    const used = new Set((run5.requirements ?? []).map((item) => item.id));
    const planned = "problem" in plan ? [] : plan.requirements.map((item) => {
      let id = item.id;
      for (let n = 2; used.has(id); n++) id = `${item.id}-${n}`;
      used.add(id);
      return { ...item, id };
    });
    const updated = "problem" in plan ? { ...run5, planProblem: plan.problem, backgroundPlan } : { ...run5, requirements: [...planned, ...run5.requirements ?? []], backgroundPlan };
    await writeJsonAtomic(this.runPath(runId), updated);
    return updated;
  }
  /** The run stopped while Council was still planning in the background: whatever it plans is not used. */
  async recordBackgroundPlanUnfinished(runId) {
    const run5 = await this.loadRun(runId);
    if (!run5) throw new Error(`Run '${runId}' not found.`);
    const updated = { ...run5, backgroundPlan: { startedAt: run5.backgroundPlan?.startedAt ?? (/* @__PURE__ */ new Date()).toISOString(), notShown: "not-finished-at-stop" } };
    await writeJsonAtomic(this.runPath(runId), updated);
    return updated;
  }
  /** Records what runs for this prompt, or why the project's choice could not be used. */
  async recordSetup(runId, setup, problem) {
    const run5 = await this.loadRun(runId);
    if (!run5) throw new Error(`Run '${runId}' not found.`);
    const updated = { ...run5, setup, ...problem ? { setupProblem: problem } : {} };
    await writeJsonAtomic(this.runPath(runId), updated);
    return updated;
  }
  /** Records stop-gate state on a run that stays active (the gate blocked the stop). */
  async recordGate(runId, gate) {
    const run5 = await this.loadRun(runId);
    if (!run5) throw new Error(`Run '${runId}' not found.`);
    await writeJsonAtomic(this.runPath(runId), { ...run5, gate });
  }
  /** Ends the session's active run, if any, and returns it. */
  async endActiveRun(sessionId, reason, at, gate, receiptProblem) {
    const session = await this.loadSession(sessionId);
    if (!session?.activeRunId) return void 0;
    const ended = await this.endRunById(session.activeRunId, reason, at, gate, receiptProblem);
    const { activeRunId: _ended, ...rest } = session;
    await writeJsonAtomic(this.sessionPath(sessionId), rest);
    return ended;
  }
  async endRunById(runId, reason, at, gate, receiptProblem) {
    const run5 = await this.loadRun(runId);
    if (!run5 || run5.status === "ended") return run5;
    let ending;
    if (this.options.onEnding && !gate?.receiptPath && !run5.gate?.receiptPath) {
      try {
        ending = await this.options.onEnding(run5, reason);
      } catch (error) {
        ending = { receiptProblem: `The receipt for this run could not be written: ${error instanceof Error ? error.message : String(error)}` };
      }
    }
    const nextGate = ending?.receiptPath ? { ...gate ?? { blocks: 0, lastVerdict: "SKIPPED", reasons: ["This run was not checked."] }, receiptPath: ending.receiptPath } : gate;
    const endingProblem = receiptProblem ?? ending?.receiptProblem;
    const ended = {
      ...run5,
      status: "ended",
      endedAt: at.toISOString(),
      endReason: reason,
      ...nextGate ? { gate: nextGate } : {},
      ...endingProblem ? { receiptProblem: endingProblem } : {}
    };
    await writeJsonAtomic(this.runPath(runId), ended);
    return ended;
  }
  sessionPath(sessionId) {
    return join6(this.stateDir, "sessions", `${safeFileName(sessionId)}.json`);
  }
  runPath(runId) {
    return join6(this.stateDir, "runs", `${safeFileName(runId)}.json`);
  }
};
function safeFileName(id) {
  return id.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 128) || "session";
}
async function readJson(path) {
  try {
    return JSON.parse(await readFile6(path, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return void 0;
    throw error;
  }
}
async function writeJsonAtomic(path, value) {
  await mkdir6(dirname2(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomUUID5()}.tmp`;
  await writeFile6(temporary, `${JSON.stringify(value, null, 2)}
`, "utf8");
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename6(temporary, path);
      return;
    } catch (error) {
      const code = error.code;
      if (attempt >= 8 || code !== "EPERM" && code !== "EACCES" && code !== "EBUSY") {
        await rm4(temporary, { force: true }).catch(() => void 0);
        throw error;
      }
      await new Promise((done) => setTimeout(done, 15 * (attempt + 1)));
    }
  }
}

// ../../packages/adapters/claude-code/src/council.ts
var COUNCIL_RECORD_SCHEMA = "notched.claude-code.council/1";
var MAX_RECORD_BYTES = 512 * 1024;
function councilRecordPath(stateDir, runId) {
  return join7(stateDir, "council", `${safeFileName(runId)}.json`);
}
async function readCouncilRecord(stateDir, runId) {
  let bytes;
  try {
    bytes = await readFile7(councilRecordPath(stateDir, runId));
  } catch (error) {
    if (error.code === "ENOENT") return { state: "missing" };
    return { state: "invalid", errors: [`The Council record could not be read: ${error instanceof Error ? error.message : String(error)}`] };
  }
  if (bytes.length > MAX_RECORD_BYTES) return { state: "invalid", errors: [`The Council record is larger than ${MAX_RECORD_BYTES} bytes.`] };
  let value;
  try {
    value = JSON.parse(bytes.toString("utf8").replace(/^﻿/, ""));
  } catch {
    return { state: "invalid", errors: ["The Council record is not valid JSON."] };
  }
  const errors = validateCouncilRecord(value, runId);
  return errors.length > 0 ? { state: "invalid", errors } : { state: "ok", record: value };
}
function validateCouncilRecord(value, runId) {
  if (!isRecord(value)) return ["The Council record must be a JSON object."];
  const errors = [];
  const text4 = (item) => typeof item === "string";
  const count3 = (item) => Number.isSafeInteger(item) && item >= 0;
  const cost = (item) => item === void 0 || typeof item === "number" && Number.isFinite(item) && item >= 0;
  const list = (field, check) => {
    const items = value[field];
    if (!Array.isArray(items) || !items.every((item) => isRecord(item) && check(item))) errors.push(`${field} has an unexpected shape.`);
  };
  if (value.schema !== COUNCIL_RECORD_SCHEMA) errors.push(`schema must be '${COUNCIL_RECORD_SCHEMA}'.`);
  if (value.runId !== runId) errors.push(`runId must be '${runId}'.`);
  if (!text4(value.status)) errors.push("status must be a string.");
  list("requirements", (item) => text4(item.id) && text4(item.description) && text4(item.checkMethod));
  list("members", (item) => ["id", "personality", "specialty", "provider", "model", "status"].every((key2) => text4(item[key2])));
  const usage = (item) => item.allowanceShare === void 0 ? count3(item.inputTokens) && count3(item.outputTokens) : cost(item.allowanceShare) && item.inputTokens === void 0 && item.outputTokens === void 0;
  list("calls", (item) => text4(item.memberId) && count3(item.attempt) && usage(item) && cost(item.costUsd) && count3(item.durationMs));
  const totals = value.totals;
  if (!isRecord(totals) || !count3(totals.inputTokens) || !count3(totals.outputTokens) || !count3(totals.totalTokens) || !cost(totals.costUsd) || !cost(totals.allowanceShare) || !count3(totals.durationMs)) errors.push("totals has an unexpected shape.");
  if (!Array.isArray(value.reasons) || !value.reasons.every(text4)) errors.push("reasons must be a list of strings.");
  if (value.triage !== void 0 && !isRecord(value.triage)) errors.push("triage must be an object when present.");
  if (value.grounding !== void 0 && !isRecord(value.grounding)) errors.push("grounding must be an object when present.");
  if (value.panel !== void 0 && !isRecord(value.panel)) errors.push("panel must be an object when present.");
  return errors;
}

// ../../packages/adapters/claude-code/src/crashLog.ts
import { appendFile, mkdir as mkdir8, readFile as readFile8, rename as rename7, stat as stat2, writeFile as writeFile8 } from "node:fs/promises";
import { basename, dirname as dirname3, join as join8, resolve as resolve3 } from "node:path";
var HOOK_CRASH_SCHEMA = "notched.claude-code.crash/1";
var MESSAGE_LIMIT = 300;
var REDACT_LIMIT = 4e3;
var LOG_LIMIT_BYTES = 512 * 1024;
var READ_LIMIT_BYTES = 2 * 1024 * 1024;
var QUOTE_WINDOW = 24;
var INPUT_KEYS_NOT_SENSITIVE = /* @__PURE__ */ new Set(["hook_event_name", "session_id", "cwd", "transcript_path", "permission_mode", "tool_name", "tool_use_id"]);
function hookCrashLogPath(stateDir) {
  return join8(stateDir, "crashes", "hook.jsonl");
}
function buildHookCrashRecord(input, hookBuild) {
  const error = input.error;
  const rawName = error instanceof Error ? error.name : "Thrown";
  const name = /^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(rawName) ? rawName : "Error";
  const rawCode = isRecord(error) ? error.code : void 0;
  const code = typeof rawCode === "string" && /^[A-Z][A-Z0-9_]{1,39}$/.test(rawCode) ? rawCode : void 0;
  let rawMessage;
  try {
    rawMessage = error instanceof Error ? error.message : String(error);
  } catch {
    rawMessage = "(the thrown value could not be described)";
  }
  const message2 = cleanCrashMessage(rawMessage, sensitiveStrings(input.stdin), input.environment ?? process.env);
  const event = input.event && (HOOK_EVENTS.includes(input.event) || /^[A-Za-z]{1,40}$/.test(input.event)) ? input.event : void 0;
  return {
    schema: HOOK_CRASH_SCHEMA,
    at: (input.now ?? /* @__PURE__ */ new Date()).toISOString(),
    stage: input.stage,
    ...event ? { event } : {},
    ...safeId(input.sessionId) ? { sessionId: input.sessionId } : {},
    ...safeId(input.runId) ? { runId: input.runId } : {},
    error: { name, ...code ? { code } : {}, message: message2 },
    ...hookBuild ? { hookBuild } : {}
  };
}
async function recordHookCrash(stateDir, input) {
  try {
    const record6 = buildHookCrashRecord(input, await readHookBuild());
    const file = hookCrashLogPath(stateDir);
    await mkdir8(dirname3(file), { recursive: true });
    const size = await stat2(file).then((info) => info.size, () => 0);
    if (size > LOG_LIMIT_BYTES) await rename7(file, join8(dirname3(file), "hook.old.jsonl"));
    await appendFile(file, `${JSON.stringify(record6)}
`, "utf8");
  } catch {
  }
}
async function recordHookProcessCrash(input) {
  try {
    const environment = input.environment ?? process.env;
    let value;
    try {
      value = input.stdin ? JSON.parse(input.stdin.replace(/^﻿/, "")) : void 0;
    } catch {
      value = void 0;
    }
    const fields = isRecord(value) ? value : {};
    const event = typeof fields.hook_event_name === "string" ? fields.hook_event_name : void 0;
    const sessionId = typeof fields.session_id === "string" ? fields.session_id : void 0;
    const cwd = typeof fields.cwd === "string" && fields.cwd ? fields.cwd : void 0;
    const fromClaude = environment.CLAUDE_PROJECT_DIR?.trim() ? environment.CLAUDE_PROJECT_DIR : void 0;
    const root = input.projectRoot ?? fromClaude ?? cwd;
    if (!root) return;
    const projectRoot = resolve3(root);
    if (isNonProjectFolder(projectRoot, environment)) return;
    const stateDir = resolve3(projectRoot, input.logDir ?? ".notched/claude-code");
    if (input.logDir === void 0) await keepNotchedFolderIgnored(projectRoot);
    let runId;
    if (sessionId) runId = await new RunStore(stateDir).loadSession(sessionId).then((session) => session?.activeRunId, () => void 0);
    await recordHookCrash(stateDir, {
      error: input.error,
      stage: "hook",
      ...event ? { event } : {},
      ...sessionId ? { sessionId } : {},
      ...runId ? { runId } : {},
      ...input.stdin !== void 0 ? { stdin: input.stdin } : {},
      environment,
      ...input.now ? { now: input.now } : {}
    });
  } catch {
  }
}
async function readHookCrashes(stateDir, options = {}) {
  const days = options.days ?? 7;
  const since = (options.now ?? /* @__PURE__ */ new Date()).getTime() - days * 24 * 60 * 60 * 1e3;
  const path = hookCrashLogPath(stateDir);
  const summary = { count: 0, days, path, unreadable: 0 };
  for (const file of [join8(dirname3(path), "hook.old.jsonl"), path]) {
    let text4;
    try {
      if ((await stat2(file)).size > READ_LIMIT_BYTES) {
        summary.unreadable += 1;
        continue;
      }
      text4 = await readFile8(file, "utf8");
    } catch {
      continue;
    }
    for (const line of text4.split("\n")) {
      if (!line.trim()) continue;
      let value;
      try {
        value = JSON.parse(line);
      } catch {
        summary.unreadable += 1;
        continue;
      }
      if (!isCrashRecord(value)) {
        summary.unreadable += 1;
        continue;
      }
      const at = Date.parse(value.at);
      if (!(at >= since)) continue;
      summary.count += 1;
      if (!summary.latest || at >= Date.parse(summary.latest.at)) summary.latest = value;
    }
  }
  return summary;
}
function isCrashRecord(value) {
  return isRecord(value) && value.schema === HOOK_CRASH_SCHEMA && typeof value.at === "string" && typeof value.stage === "string" && isRecord(value.error) && typeof value.error.name === "string" && typeof value.error.message === "string";
}
function safeId(value) {
  return typeof value === "string" && /^[A-Za-z0-9._-]{1,128}$/.test(value);
}
function cleanCrashMessage(message2, sensitive = [], environment = process.env) {
  let text4 = message2;
  if (text4.length > REDACT_LIMIT) text4 = text4.slice(0, REDACT_LIMIT).replace(/[^\s"'`,;()[\]{}<>]*$/, "");
  for (const value of sensitive) if (value.length >= 8) text4 = text4.split(value).join("[hook input]");
  text4 = replaceQuotedSpans(text4, sensitive.filter((value) => value.length >= QUOTE_WINDOW));
  for (const [name, value] of Object.entries(environment)) {
    if (value && value.length >= 6 && /KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|COOKIE/i.test(name)) text4 = text4.split(value).join("[redacted]");
  }
  text4 = redactSecrets(text4).replace(/[\r\n\t]+/g, " ").trim();
  return text4.length > MESSAGE_LIMIT ? `${text4.slice(0, MESSAGE_LIMIT - 1)}\u2026` : text4 || "(no message)";
}
function redactSecrets(text4) {
  return text4.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[redacted]").replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [redacted]").replace(/\b([A-Za-z0-9_.-]*(?:key|token|secret|password|passwd|pwd|auth|credential)[A-Za-z0-9_.-]*)(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/gi, "$1$2[redacted]").replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{12,}/g, "[redacted]").replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,})/g, "[redacted]").replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)?/g, "[redacted]").replace(/(?=[A-Za-z0-9+_-]*\d)(?=[A-Za-z0-9+_-]*[A-Za-z])[A-Za-z0-9+_-]{40,}={0,2}/g, "[redacted]");
}
function replaceQuotedSpans(text4, sensitive) {
  if (sensitive.length === 0 || text4.length < QUOTE_WINDOW) return text4;
  const covered = new Array(text4.length).fill(false);
  for (let start = 0; start + QUOTE_WINDOW <= text4.length; start += 1) {
    const window = text4.slice(start, start + QUOTE_WINDOW);
    if (sensitive.some((value) => value.includes(window))) covered.fill(true, start, start + QUOTE_WINDOW);
  }
  let out = "";
  for (let index = 0; index < text4.length; index += 1) {
    if (!covered[index]) out += text4[index];
    else if (index === 0 || !covered[index - 1]) out += "[hook input]";
  }
  return out;
}
function sensitiveStrings(stdin) {
  if (!stdin) return [];
  let value;
  try {
    value = JSON.parse(stdin.replace(/^﻿/, ""));
  } catch {
    return [stdin];
  }
  const found = [];
  const visit = (item, key2, depth) => {
    if (typeof item === "string") {
      if (item.length >= 8 && !(key2 !== void 0 && depth === 1 && INPUT_KEYS_NOT_SENSITIVE.has(key2))) found.push(item);
    } else if (Array.isArray(item)) {
      if (depth < 8) for (const entry of item) visit(entry, void 0, depth + 1);
    } else if (isRecord(item)) {
      if (depth < 8) for (const [name, entry] of Object.entries(item)) visit(entry, name, depth + 1);
    }
  };
  visit(value, void 0, 0);
  return found;
}
async function readHookBuild() {
  try {
    const script = process.argv[1];
    if (!script || basename(script) !== "hook.mjs") return void 0;
    const manifest = JSON.parse(await readFile8(join8(dirname3(script), "hook-build.json"), "utf8"));
    const hash = isRecord(manifest) ? manifest.sourceHash : void 0;
    return typeof hash === "string" && /^sha256:[0-9a-f]{64}$/.test(hash) ? hash : void 0;
  } catch {
    return void 0;
  }
}
async function keepNotchedFolderIgnored(projectRoot) {
  try {
    await mkdir8(join8(projectRoot, ".notched"), { recursive: true });
    await writeFile8(join8(projectRoot, ".notched", ".gitignore"), "# Notched's local run records. Never committed.\n*\n", { flag: "wx" });
  } catch {
  }
}

// ../../packages/adapters/claude-code/src/hook.ts
import { createHash as createHash5 } from "node:crypto";
import { appendFile as appendFile3, mkdir as mkdir15, readFile as readFile17, writeFile as writeFile14 } from "node:fs/promises";
import { join as join17, resolve as resolve5 } from "node:path";

// ../../packages/contracts/src/canonicalJson.ts
function canonicalizeJson(value) {
  return canonicalize(value, /* @__PURE__ */ new Set());
}
function canonicalize(value, ancestors) {
  if (value === null) return "null";
  if (typeof value === "string") {
    assertWellFormedUnicode(value);
    return JSON.stringify(value);
  }
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("Canonical JSON cannot contain non-finite numbers.");
    return JSON.stringify(value);
  }
  if (typeof value !== "object") throw new TypeError(`Unsupported canonical JSON value: ${typeof value}.`);
  if (ancestors.has(value)) throw new TypeError("Canonical JSON cannot contain cycles.");
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const entries = [];
      for (let index = 0; index < value.length; index += 1) {
        if (!Object.hasOwn(value, index)) throw new TypeError("Canonical JSON cannot contain sparse arrays.");
        entries.push(canonicalize(value[index], ancestors));
      }
      return `[${entries.join(",")}]`;
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError("Canonical JSON accepts only plain objects.");
    }
    if (Object.getOwnPropertySymbols(value).length > 0) throw new TypeError("Canonical JSON cannot contain symbol keys.");
    const record6 = value;
    const keys = Object.keys(record6).sort();
    for (const key2 of keys) assertWellFormedUnicode(key2);
    return `{${keys.map((key2) => `${JSON.stringify(key2)}:${canonicalize(record6[key2], ancestors)}`).join(",")}}`;
  } finally {
    ancestors.delete(value);
  }
}
function assertWellFormedUnicode(value) {
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit >= 55296 && unit <= 56319) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 56320 && next <= 57343)) throw new TypeError("Canonical JSON cannot contain unpaired surrogates.");
      index += 1;
    } else if (unit >= 56320 && unit <= 57343) {
      throw new TypeError("Canonical JSON cannot contain unpaired surrogates.");
    }
  }
}

// ../../packages/adapters/claude-code/src/protectedPaths.ts
import { isAbsolute, relative, resolve as resolve4 } from "node:path";
function compileProtectedPatterns(patterns) {
  return patterns.map((pattern) => {
    if (typeof pattern !== "string" || pattern.trim().length === 0) throw new Error("Protected path patterns must be non-empty strings.");
    const normalized = pattern.replaceAll("\\", "/").replace(/^\.\//, "");
    const body = globToRegExp(normalized);
    return new RegExp(normalized.includes("/") ? `^${body}$` : `(?:^|/)${body}$`, process.platform === "win32" ? "i" : "");
  });
}
function matchProtectedPath(filePath, projectRoot, patterns, compiled = compileProtectedPatterns(patterns)) {
  const absolute = isAbsolute(filePath) ? filePath : resolve4(projectRoot, filePath);
  const rel = relative(projectRoot, absolute);
  const inside = rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
  const candidate = (inside ? rel : absolute).replaceAll("\\", "/");
  const matched = process.platform === "win32" ? windowsCanonical(candidate) : candidate;
  const template = ENV_TEMPLATES.has((matched.split("/").pop() ?? "").toLowerCase());
  for (let index = 0; index < compiled.length; index += 1) {
    if (template && isEnvWildcard(patterns[index])) continue;
    if (compiled[index].test(matched)) return { pattern: patterns[index], path: candidate };
  }
  return void 0;
}
var ENV_TEMPLATES = /* @__PURE__ */ new Set([".env.example", ".env.sample", ".env.template"]);
function isEnvWildcard(pattern) {
  const name = (pattern.replaceAll("\\", "/").split("/").pop() ?? "").toLowerCase();
  const wildcard = name.search(/[*?]/);
  return wildcard >= 0 && (name.slice(0, wildcard) === ".env" || name.slice(0, wildcard) === ".env.");
}
function windowsCanonical(path) {
  return path.split("/").map((segment, index) => {
    if (index === 0 && /^[A-Za-z]:$/.test(segment) || segment === "." || segment === "..") return segment;
    const name = segment.replace(/:.*$/, "").replace(/[. ]+$/, "");
    return name.length > 0 ? name : segment;
  }).join("/");
}
function globToRegExp(glob) {
  let out = "";
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index];
    if (char === "*") {
      if (glob[index + 1] === "*") {
        const slash = glob[index + 2] === "/";
        out += slash ? "(?:.*/)?" : ".*";
        index += slash ? 2 : 1;
      } else {
        out += "[^/]*";
      }
    } else if (char === "?") {
      out += "[^/]";
    } else {
      out += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return out;
}

// ../../packages/adapters/claude-code/src/tree.ts
import { execFile as execFile3 } from "node:child_process";
import { createHash as createHash2, randomUUID as randomUUID6 } from "node:crypto";
import { existsSync as existsSync2 } from "node:fs";
import { mkdir as mkdir9, mkdtemp, readdir as readdir2, readFile as readFile9, rm as rm5, stat as stat3, writeFile as writeFile9 } from "node:fs/promises";
import { join as join9 } from "node:path";
import { promisify as promisify3 } from "node:util";

// ../../packages/adapters/claude-code/src/gitObjects.ts
import { execFile as execFile2, spawn } from "node:child_process";
import { promisify as promisify2 } from "node:util";
var run2 = promisify2(execFile2);
var MAX_FILE_BYTES = 8 * 1024 * 1024;

// ../../packages/adapters/claude-code/src/tree.ts
var run3 = promisify3(execFile3);
async function workingTreeFingerprint(projectRoot, scratchDir, timeoutMs = 2e4) {
  const inRepository = await run3("git", ["rev-parse", "--is-inside-work-tree"], { cwd: projectRoot, timeout: timeoutMs, windowsHide: true }).then(({ stdout }) => stdout.trim() === "true", () => false);
  if (inRepository) {
    const tree = await gitTree(projectRoot, scratchDir, timeoutMs);
    return tree === void 0 ? void 0 : `git-tree:${tree}`;
  }
  const [only, ...others] = await repositoriesBelow(projectRoot);
  if (only !== void 0 && others.length === 0) {
    const tree = await gitTree(join9(projectRoot, only), scratchDir, timeoutMs);
    if (tree !== void 0) return `git-sub:${encodeURIComponent(only)}:${tree}`;
  }
  return filesFingerprint(projectRoot, scratchDir);
}
var UNWATCHED = /* @__PURE__ */ new Set([".git", ".notched", "node_modules", "dist", "build", "out", ".next", "coverage", ".venv", "venv", "target", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache"]);
var POSTGRES_DATA = ["PG_VERSION", "base", "global", "pg_wal"];
var MAX_WATCHED_FILES = 1e4;
var FILES_TIMEOUT_MS = 2e3;
var STATS_AT_ONCE = 64;
async function repositoriesBelow(root, limit = 2e3) {
  const found = [];
  let seen = 0;
  const walk = async (folder, depth) => {
    const entries = await readdir2(join9(root, folder), { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory() || UNWATCHED.has(entry.name.toLowerCase()) || ++seen > limit) continue;
      const child = folder ? `${folder}/${entry.name}` : entry.name;
      if (existsSync2(join9(root, child, ".git"))) found.push(child);
      else if (depth < 2) await walk(child, depth + 1);
    }
  };
  await walk("", 1);
  return found;
}
var FILE_LISTS = "files";
var FILE_LISTS_KEPT = 40;
async function keepFileList(scratchDir, hash, lines) {
  try {
    const dir = join9(scratchDir, FILE_LISTS);
    await mkdir9(dir, { recursive: true });
    await writeFile9(join9(dir, `${hash}.txt`), lines.join("\n"), { flag: "wx" });
    const all = await Promise.all((await readdir2(dir)).map(async (name) => ({ name, at: (await stat3(join9(dir, name))).mtimeMs })));
    for (const old of all.sort((a, b) => b.at - a.at).slice(FILE_LISTS_KEPT)) await rm5(join9(dir, old.name), { force: true });
  } catch {
  }
}
async function filesFingerprint(root, scratchDir) {
  const deadline = Date.now() + FILES_TIMEOUT_MS;
  const files = [];
  const folders = [""];
  while (folders.length > 0) {
    const folder = folders.pop();
    let entries;
    try {
      entries = await readdir2(join9(root, folder), { withFileTypes: true });
    } catch {
      if (folder === "") return void 0;
      continue;
    }
    if (folder !== "" && POSTGRES_DATA.every((name) => entries.some((entry) => entry.name === name))) continue;
    for (const entry of entries) {
      const path = folder ? `${folder}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!UNWATCHED.has(entry.name.toLowerCase())) folders.push(path);
      } else if (entry.isFile()) files.push(path);
    }
    if (files.length > MAX_WATCHED_FILES || Date.now() > deadline) return void 0;
  }
  files.sort();
  const lines = new Array(files.length);
  let next = 0;
  const worker = async () => {
    while (next < files.length && Date.now() <= deadline) {
      const index = next++;
      const info = await stat3(join9(root, files[index])).catch(() => void 0);
      lines[index] = `${files[index]}\0${info ? `${info.size}\0${info.mtimeMs}` : "gone"}`;
    }
  };
  await Promise.all(Array.from({ length: STATS_AT_ONCE }, worker));
  if (Date.now() > deadline) return void 0;
  const hash = createHash2("sha256").update(lines.join("\n")).digest("hex");
  await keepFileList(scratchDir, hash, lines);
  return `files:${hash}`;
}
async function gitTree(projectRoot, scratchDir, timeoutMs) {
  const indexDir = join9(scratchDir, "tmp");
  const indexFile = join9(indexDir, `index-${process.pid}-${randomUUID6()}`);
  const env = { ...process.env, GIT_INDEX_FILE: indexFile, GIT_OPTIONAL_LOCKS: "0" };
  const git = (args) => run3("git", args, { cwd: projectRoot, env, timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 });
  try {
    await mkdir9(indexDir, { recursive: true });
    try {
      await git(["read-tree", "HEAD"]);
    } catch {
      await git(["read-tree", "--empty"]);
    }
    const ignored = await git(["check-ignore", "-q", ".notched/"]).then(() => true, () => false);
    await git(ignored ? ["add", "-A", "--", "."] : ["add", "-A", "--", ".", ":(exclude).notched"]);
    const { stdout } = await git(["write-tree"]);
    const tree = stdout.trim();
    return /^[0-9a-f]{40,64}$/.test(tree) ? tree : void 0;
  } catch {
    return void 0;
  } finally {
    await rm5(indexFile, { force: true }).catch(() => void 0);
    await rm5(`${indexFile}.lock`, { force: true }).catch(() => void 0);
  }
}

// ../../packages/adapters/claude-code/src/mistakes.ts
import { createHash as createHash3 } from "node:crypto";
import { appendFile as appendFile2, mkdir as mkdir10, readFile as readFile10 } from "node:fs/promises";
import { join as join10 } from "node:path";
var MISTAKE_SCHEMA = "notched.mistake/1";
var MISTAKE_STATE_SCHEMA = "notched.mistake-state/1";
var MISTAKE_PARTS = ["to-do", "block", "nudge", "checks", "message", "other"];
var MAX_MISTAKE_TEXT = 500;
var MAX_MISTAKES_PER_RUN = 10;
var MAX_REPORT_BYTES = 256 * 1024;
var FIELDS = /* @__PURE__ */ new Set(["part", "about", "did", "shouldHave"]);
function mistakesPath(environment = process.env) {
  return join10(notchedHome(environment), "mistakes.jsonl");
}
function parseNotchedWrong(value) {
  if (value === void 0) return { entries: [], dropped: [] };
  if (!Array.isArray(value)) return { entries: [], dropped: ["notchedWrong must be a list."] };
  const entries = [];
  const dropped = [];
  value.forEach((item, index) => {
    const problem = entryProblem(item);
    if (problem) {
      dropped.push(`notchedWrong[${index}] ${problem}`);
      return;
    }
    const { part, about, did, shouldHave } = item;
    entries.push({ part, ...about === void 0 ? {} : { about: about.trim() }, did: did.trim(), shouldHave: shouldHave.trim() });
  });
  return { entries, dropped };
}
function entryProblem(item) {
  if (!isRecord(item)) return "must be an object.";
  const unknown = Object.keys(item).find((key2) => !FIELDS.has(key2));
  if (unknown !== void 0) return `has unknown field '${unknown.slice(0, 40)}'.`;
  if (!MISTAKE_PARTS.includes(item["part"])) return `part must be one of ${MISTAKE_PARTS.join(", ")}.`;
  for (const name of ["did", "shouldHave"]) {
    const text4 = item[name];
    if (typeof text4 !== "string" || text4.trim().length === 0) return `${name} must be a non-empty string.`;
    if (text4.length > MAX_MISTAKE_TEXT) return `${name} is longer than ${MAX_MISTAKE_TEXT} characters.`;
  }
  const about = item["about"];
  if (about !== void 0 && (typeof about !== "string" || about.length > MAX_MISTAKE_TEXT)) return `about must be a string of at most ${MAX_MISTAKE_TEXT} characters.`;
  return void 0;
}
async function recordMistakes(input) {
  let value;
  try {
    const bytes = await readFile10(join10(input.stateDir, "reports", `${safeFileName(input.runId)}.json`));
    if (bytes.length > MAX_REPORT_BYTES) return { added: 0, dropped: [] };
    value = JSON.parse(bytes.toString("utf8").replace(/^﻿/, ""));
  } catch {
    return { added: 0, dropped: [] };
  }
  if (!isRecord(value) || value["runId"] !== input.runId) return { added: 0, dropped: [] };
  const { entries, dropped } = parseNotchedWrong(value["notchedWrong"]);
  if (entries.length === 0) return { added: 0, dropped };
  const environment = input.environment ?? process.env;
  const known = new Set((await readMistakes(environment)).filter((item) => item.runId === input.runId).map((item) => item.id));
  const clean = (text4) => redactSecrets(text4).replace(/[\r\n\t]+/g, " ");
  const lines = [];
  for (const [index, entry] of entries.entries()) {
    const id = createHash3("sha256").update(JSON.stringify([input.runId, entry.part, entry.about ?? "", entry.did, entry.shouldHave])).digest("hex").slice(0, 12);
    if (known.has(id)) continue;
    if (known.size >= MAX_MISTAKES_PER_RUN) {
      dropped.push(`${entries.length - index} more: a run keeps at most ${MAX_MISTAKES_PER_RUN}.`);
      break;
    }
    known.add(id);
    const record6 = {
      schema: MISTAKE_SCHEMA,
      id,
      at: (input.now ?? /* @__PURE__ */ new Date()).toISOString(),
      project: input.projectRoot,
      runId: input.runId,
      ...input.profile ? { profile: input.profile } : {},
      notched: input.notchedVersion,
      part: entry.part,
      ...entry.about === void 0 ? {} : { about: clean(entry.about) },
      did: clean(entry.did),
      shouldHave: clean(entry.shouldHave),
      by: "agent",
      state: "open"
    };
    lines.push(`${JSON.stringify(record6)}
`);
  }
  if (lines.length > 0) {
    await mkdir10(notchedHome(environment), { recursive: true });
    await appendFile2(mistakesPath(environment), lines.join(""), "utf8");
  }
  return { added: lines.length, dropped };
}
async function readMistakes(environment = process.env) {
  let text4;
  try {
    text4 = await readFile10(mistakesPath(environment), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const mistakes = /* @__PURE__ */ new Map();
  for (const line of text4.split("\n")) {
    if (!line.trim()) continue;
    let value;
    try {
      value = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(value) || typeof value["id"] !== "string") continue;
    if (value["schema"] === MISTAKE_SCHEMA && MISTAKE_PARTS.includes(value["part"]) && typeof value["did"] === "string") {
      if (!mistakes.has(value["id"])) mistakes.set(value["id"], value);
    } else if (value["schema"] === MISTAKE_STATE_SCHEMA && (value["state"] === "confirmed" || value["state"] === "rejected")) {
      const found = mistakes.get(value["id"]);
      if (found) mistakes.set(value["id"], { ...found, state: value["state"] });
    }
  }
  return [...mistakes.values()];
}
function groupMistakes(mistakes) {
  return MISTAKE_PARTS.map((part) => ({ part, mistakes: mistakes.filter((item) => item.part === part).reverse() })).filter((group) => group.mistakes.length > 0).sort((a, b) => b.mistakes.length - a.mistakes.length);
}

// ../../packages/adapters/claude-code/src/researchCapture.ts
import { mkdir as mkdir11, readFile as readFile11, readdir as readdir3, rm as rm6, writeFile as writeFile10 } from "node:fs/promises";
import { join as join11 } from "node:path";
var RESEARCH_SETTINGS_FILE = "notched.research.json";
var RESEARCH_SETTINGS_SCHEMA = "notched.research/1";
var RESEARCH_PROMPT_SCHEMA = "notched.research-prompt/1";
var DEFAULT_KEEP_DAYS = 30;
var MAX_KEEP_DAYS = 365;
var DAY_MS = 864e5;
function validateResearchSettings(value) {
  const errors = [];
  if (!value || typeof value !== "object" || Array.isArray(value)) return { errors: ["The research settings must be a JSON object."] };
  const record6 = value;
  for (const key2 of Object.keys(record6)) if (!["schema", "projects", "keepDays"].includes(key2)) errors.push(`Unknown field '${key2}'.`);
  if (record6.schema !== RESEARCH_SETTINGS_SCHEMA) errors.push(`schema must be "${RESEARCH_SETTINGS_SCHEMA}".`);
  const projects = record6.projects;
  if (projects !== "all" && !(Array.isArray(projects) && projects.every((item) => typeof item === "string" && item.trim() !== ""))) {
    errors.push('projects must be "all" or a list of project folders.');
  }
  const keepDays = record6.keepDays ?? DEFAULT_KEEP_DAYS;
  if (typeof keepDays !== "number" || !Number.isInteger(keepDays) || keepDays < 1 || keepDays > MAX_KEEP_DAYS) errors.push(`keepDays must be a whole number from 1 to ${MAX_KEEP_DAYS}.`);
  if (errors.length > 0) return { errors };
  return { settings: { schema: RESEARCH_SETTINGS_SCHEMA, projects, keepDays }, errors };
}
function researchSettingsPath(environment = process.env) {
  return join11(notchedHome(environment), RESEARCH_SETTINGS_FILE);
}
async function readResearchSettings(environment = process.env) {
  const path = researchSettingsPath(environment);
  let text4;
  try {
    text4 = await readFile11(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return { state: "off" };
    return { state: "invalid", path, errors: [`It could not be read: ${error.message}`] };
  }
  let parsed;
  try {
    parsed = JSON.parse(text4);
  } catch {
    return { state: "invalid", path, errors: ["It is not valid JSON."] };
  }
  const { settings, errors } = validateResearchSettings(parsed);
  return settings ? { state: "ok", settings, path } : { state: "invalid", path, errors };
}
function captureCovers(settings, projectRoot) {
  if (settings.projects === "all") return true;
  const key2 = projectKey(projectRoot);
  return settings.projects.some((project) => projectKey(project) === key2);
}
function researchStore(environment = process.env) {
  return join11(notchedHome(environment), "research", "captures");
}
function safeRunId(runId) {
  if (!/^[A-Za-z0-9-]{1,80}$/.test(runId)) throw new Error(`Run ID '${runId}' cannot name a research file.`);
  return runId;
}
function keepUntil(from, keepDays) {
  return new Date(from.getTime() + keepDays * DAY_MS).toISOString();
}
async function keepPromptForResearch(projectRoot, runId, prompt, at, environment = process.env) {
  try {
    const read = await readResearchSettings(environment);
    if (read.state !== "ok" || !captureCovers(read.settings, projectRoot)) return false;
    const dir = researchStore(environment);
    await mkdir11(dir, { recursive: true });
    const record6 = { schema: RESEARCH_PROMPT_SCHEMA, runId, project: projectKey(projectRoot), keptAt: at.toISOString(), keepUntil: keepUntil(at, read.settings.keepDays), prompt };
    await writeFile10(join11(dir, `${safeRunId(runId)}.prompt.json`), `${JSON.stringify(record6, null, 2)}
`, { flag: "wx" });
    return true;
  } catch {
    return false;
  }
}

// ../../packages/adapters/claude-code/src/transcript.ts
import { open, stat as stat4 } from "node:fs/promises";

// ../../packages/adapters/claude-code/src/install.ts
import { readFile as readFile12 } from "node:fs/promises";
import { join as join12 } from "node:path";
var NOTCHED_HOOK_MARKERS = ["hookEntry", "claude-code-hook", "notched-hook"];
var MACHINE_HOOK_FLAG = "--machine";
function notchedHookCommands(settings) {
  const commands = [];
  if (!isRecord(settings) || !isRecord(settings.hooks)) return commands;
  for (const entries of Object.values(settings.hooks)) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (!isRecord(entry) || !Array.isArray(entry.hooks)) continue;
      for (const hook of entry.hooks) {
        if (isRecord(hook) && typeof hook.command === "string" && isNotchedHookCommand(hook.command)) commands.push(hook.command);
      }
    }
  }
  return commands;
}
function isNotchedHookCommand(command) {
  return NOTCHED_HOOK_MARKERS.some((marker) => command.includes(marker));
}
async function notchedHookEventsInFile(path) {
  try {
    const settings = JSON.parse((await readFile12(path, "utf8")).replace(/^﻿/, ""));
    if (!isRecord(settings) || !isRecord(settings.hooks)) return [];
    return Object.entries(settings.hooks).filter(([, entries]) => Array.isArray(entries) && entries.some((entry) => isRecord(entry) && Array.isArray(entry.hooks) && entry.hooks.some((hook) => isRecord(hook) && typeof hook.command === "string" && isNotchedHookCommand(hook.command)))).map(([event]) => event);
  } catch {
    return [];
  }
}
async function notchedHookCommandsInFile(path) {
  try {
    return notchedHookCommands(JSON.parse((await readFile12(path, "utf8")).replace(/^﻿/, "")));
  } catch {
    return [];
  }
}
async function notchedInstallStatus(projectRoot, environment = process.env) {
  const dir = claudeUserConfigDir(environment);
  const machineCommands = [...await notchedHookCommandsInFile(join12(dir, "settings.json")), ...await notchedHookCommandsInFile(join12(dir, "settings.local.json"))];
  const failureEvents = [...await notchedHookEventsInFile(join12(dir, "settings.json")), ...await notchedHookEventsInFile(join12(dir, "settings.local.json"))];
  const machine = machineCommands.length === 0 ? "none" : machineCommands.every((command) => command.includes(MACHINE_HOOK_FLAG)) && failureEvents.includes("PostToolUseFailure") ? "current" : "outdated";
  let projectHasOwnHooks = false;
  const projectEvents = [];
  if (projectRoot) {
    for (const file of ["settings.json", "settings.local.json"]) {
      if ((await notchedHookCommandsInFile(join12(projectRoot, ".claude", file))).length > 0) projectHasOwnHooks = true;
      projectEvents.push(...await notchedHookEventsInFile(join12(projectRoot, ".claude", file)));
    }
  }
  return { machine, projectHasOwnHooks, ...projectHasOwnHooks && !projectEvents.includes("PostToolUseFailure") ? { projectHooksMissFailures: true } : {} };
}

// ../../packages/adapters/claude-code/src/transcript.ts
async function contextTokens(transcriptPath, maxBytes = 1024 * 1024) {
  return (await lastCall(transcriptPath, maxBytes))?.tokens;
}
async function lastCall(transcriptPath, maxBytes = 1024 * 1024) {
  const tail = await readTail(transcriptPath, maxBytes);
  if (!tail) return void 0;
  const lines = tail.split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    if (!line.includes('"usage"')) continue;
    let value;
    try {
      value = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isObject(value) || value.type !== "assistant" || value.isSidechain === true || !isObject(value.message) || !isObject(value.message.usage)) continue;
    const usage = value.message.usage;
    const count3 = (key2) => typeof usage[key2] === "number" && Number.isFinite(usage[key2]) ? usage[key2] : 0;
    const total = count3("input_tokens") + count3("cache_creation_input_tokens") + count3("cache_read_input_tokens");
    if (total <= 0) continue;
    const at = typeof value.timestamp === "string" ? new Date(value.timestamp) : void 0;
    return at && !Number.isNaN(at.getTime()) ? { tokens: total, at } : { tokens: total };
  }
  return void 0;
}
function isObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
var PLUGIN_COMMAND = /scripts\/hook\.sh"? --plugin/;
async function missedHookCalls(transcriptPath, since, maxBytes = 16 * 1024 * 1024) {
  const tail = await readTail(transcriptPath, maxBytes);
  const from = Date.parse(since);
  if (tail === void 0 || Number.isNaN(from)) return void 0;
  const found = { beforeTool: 0, afterTool: 0, other: 0, atLeast: false };
  const seen = /* @__PURE__ */ new Set();
  const lines = tail.split("\n");
  const first = /"timestamp":"([^"]+)"/.exec(lines.find((line) => line.includes('"timestamp":"')) ?? "")?.[1];
  found.atLeast = (await stat4(transcriptPath)).size > maxBytes && first !== void 0 && Date.parse(first) > from;
  for (const line of lines) {
    if (!line.includes('"hook_non_blocking_error"') && !line.includes('"hook_cancelled"')) continue;
    let value;
    try {
      value = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isObject(value) || typeof value.timestamp !== "string" || !(Date.parse(value.timestamp) >= from) || !isObject(value.attachment)) continue;
    const { type, hookEvent, toolUseID, command, timedOut } = value.attachment;
    if (type !== "hook_non_blocking_error" && !(type === "hook_cancelled" && timedOut === true)) continue;
    if (typeof command !== "string" || !(isNotchedHookCommand(command) || PLUGIN_COMMAND.test(command))) continue;
    const key2 = `${String(hookEvent)}:${String(toolUseID)}`;
    if (seen.has(key2)) continue;
    seen.add(key2);
    if (hookEvent === "PreToolUse") found.beforeTool += 1;
    else if (hookEvent === "PostToolUse") found.afterTool += 1;
    else found.other += 1;
  }
  return found;
}
async function readTail(path, maxBytes) {
  let handle2;
  try {
    handle2 = await open(path, "r");
    const { size } = await handle2.stat();
    const start = Math.max(0, size - maxBytes);
    const buffer = Buffer.alloc(size - start);
    await handle2.read(buffer, 0, buffer.length, start);
    let text4 = buffer.toString("utf8");
    if (start > 0) text4 = text4.slice(text4.indexOf("\n") + 1);
    return text4;
  } catch {
    return void 0;
  } finally {
    await handle2?.close().catch(() => void 0);
  }
}
async function isMidTurnMessage(transcriptPath, prompt, maxBytes = 2 * 1024 * 1024) {
  const tail = await readTail(transcriptPath, maxBytes);
  if (tail === void 0 || !prompt.trim()) return false;
  const queued = [];
  for (const line of tail.split("\n")) {
    if (!line.includes("queue-operation")) continue;
    let value;
    try {
      value = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(value) || value.type !== "queue-operation") continue;
    const content = typeof value.content === "string" ? value.content : void 0;
    if (value.operation === "enqueue") queued.push(content ?? "");
    else if (value.operation === "dequeue") {
      const index = content !== void 0 ? queued.indexOf(content) : 0;
      if (index >= 0 && queued.length > 0) queued.splice(index, 1);
    } else if (value.operation === "remove" && content !== void 0) {
      const index = queued.indexOf(content);
      if (index >= 0) queued.splice(index, 1);
    }
  }
  return queued.includes(prompt);
}

// ../../packages/adapters/claude-code/src/replyStyle.ts
import { mkdir as mkdir12, readFile as readFile13, writeFile as writeFile11 } from "node:fs/promises";
import { dirname as dirname4, join as join13 } from "node:path";
var REPLY_STYLE_FILE = "notched.replies.json";
var REPLY_STYLE_SCHEMA = "notched.replies/1";
var CONCISE_REPLIES_LINE = "[Notched] The user turned on concise replies. In what you write to the user: no filler, pleasantries, or restating the request; say each thing once; short sentences and lists are fine. Keep code, commands, paths, error text, numbers and negations exact. Write fully and plainly for security warnings, irreversible actions, ordered steps, and anything saved to files (code, comments, commits, docs).";
function replyStylePath(environment = process.env) {
  return join13(notchedHome(environment), REPLY_STYLE_FILE);
}
async function readReplyStyle(environment = process.env) {
  try {
    const value = JSON.parse(await readFile13(replyStylePath(environment), "utf8"));
    if (typeof value === "object" && value !== null && value.schema === REPLY_STYLE_SCHEMA && value.style === "concise") return "concise";
  } catch {
  }
  return "normal";
}
function startsFreshContext(source) {
  return source === void 0 || source === "startup" || source === "clear" || source === "compact";
}

// ../../packages/adapters/claude-code/src/contextGuard.ts
import { mkdir as mkdir13, readFile as readFile14, writeFile as writeFile12 } from "node:fs/promises";
import { dirname as dirname5, join as join14 } from "node:path";
var CONTEXT_GUARD_FILE = "notched.context.json";
var CONTEXT_GUARD_SCHEMA = "notched.context/1";
var DEFAULT_CONTEXT_GUARD_LIMITS = { forkTokens: 15e4, idleMs: 60 * 6e4, idleTokens: 15e4 };
function contextGuardPath(environment = process.env) {
  return join14(notchedHome(environment), CONTEXT_GUARD_FILE);
}
async function readContextGuard(environment = process.env) {
  try {
    const value = JSON.parse(await readFile14(contextGuardPath(environment), "utf8"));
    if (value?.schema === CONTEXT_GUARD_SCHEMA && (value.level === "off" || value.level === "strict" || value.level === "normal")) return value.level;
  } catch {
  }
  return "normal";
}
function isFork(toolName, toolInput) {
  return (toolName === "Agent" || toolName === "Task") && toolInput?.subagent_type === "fork";
}
function statePath(stateDir, sessionFile) {
  return join14(stateDir, `${sessionFile}.guard.json`);
}
async function loadState(path) {
  try {
    return JSON.parse(await readFile14(path, "utf8"));
  } catch {
    return {};
  }
}
async function seenBefore(path, kind, key2) {
  const state = await loadState(path);
  const keys = state[kind] ?? [];
  if (keys.includes(key2)) return true;
  await mkdir13(dirname5(path), { recursive: true });
  await writeFile12(path, `${JSON.stringify({ ...state, [kind]: [...keys, key2].slice(-20) })}
`, "utf8");
  return false;
}
var thousands = (tokens) => `${Math.round(tokens / 1e3)}k`;
async function checkFork(options) {
  const limits = options.limits ?? DEFAULT_CONTEXT_GUARD_LIMITS;
  const call2 = await lastCall(options.transcriptPath);
  if (!call2) return void 0;
  if (call2.tokens < limits.forkTokens) return { tokens: call2.tokens };
  if (await seenBefore(statePath(options.stateDir, options.sessionFile), "allowedForks", options.inputSha256)) return { tokens: call2.tokens };
  return {
    tokens: call2.tokens,
    stop: `Notched context guard: a fork copies this whole conversation (about ${thousands(call2.tokens)} tokens) and re-reads it on every one of its calls; measured, forks cost about 4.6 times more per call than a fresh subagent. If the task does not need this conversation, start a fresh subagent with a short, complete brief instead. If it does, send the same fork call again and it goes through.`
  };
}
async function checkIdlePrompt(options) {
  if (options.level === "off") return void 0;
  const limits = options.limits ?? DEFAULT_CONTEXT_GUARD_LIMITS;
  const call2 = await lastCall(options.transcriptPath);
  if (!call2?.at || call2.tokens < limits.idleTokens) return void 0;
  const idleMs = options.now.getTime() - call2.at.getTime();
  if (idleMs < limits.idleMs) return void 0;
  const idleMinutes = Math.round(idleMs / 6e4);
  const idle = idleMinutes >= 120 ? `${Math.round(idleMinutes / 60)} hours` : idleMinutes >= 60 ? "an hour" : `${idleMinutes} minutes`;
  const facts = `this session was idle for ${idle} and holds about ${thousands(call2.tokens)} tokens. Its prompt cache has expired, so this prompt writes all of it again (at twice the input price) and every later call re-reads it.`;
  if (options.level === "strict") {
    if (await seenBefore(statePath(options.stateDir, options.sessionFile), "allowedPrompts", options.promptSha256)) return { tokens: call2.tokens, idleMinutes };
    return { tokens: call2.tokens, idleMinutes, stop: `Notched context guard stopped this prompt: ${facts} If it is a new task, run /clear and send it again. To continue in this session anyway, send the same prompt again.` };
  }
  return { tokens: call2.tokens, idleMinutes, notice: `Notched: ${facts} If this is a new task, press Esc and run /clear first.` };
}

// ../../packages/adapters/claude-code/src/report.ts
import { createHash as createHash4 } from "node:crypto";
import { readFile as readFile15 } from "node:fs/promises";
import { join as join15 } from "node:path";
var REPORT_SCHEMA = "notched.claude-code.report/1";
var STATUSES = /* @__PURE__ */ new Set(["PASS", "FAIL", "UNKNOWN", "OUT_OF_SCOPE"]);
var MAX_REPORT_BYTES2 = 256 * 1024;
var MAX_SUMMARY = 2e3;
function reportPath(runId, logDir = ".notched/claude-code") {
  return `${logDir.replaceAll("\\", "/").replace(/\/$/, "")}/reports/${safeFileName(runId)}.json`;
}
async function readRequirementReport(stateDir, runId, requirements) {
  let bytes;
  try {
    bytes = await readFile15(join15(stateDir, "reports", `${safeFileName(runId)}.json`));
  } catch (error) {
    if (error.code === "ENOENT") return { state: "missing" };
    return { state: "invalid", errors: [`The report could not be read: ${error instanceof Error ? error.message : String(error)}`] };
  }
  if (bytes.length > MAX_REPORT_BYTES2) return { state: "invalid", errors: [`The report is larger than ${MAX_REPORT_BYTES2} bytes.`] };
  let value;
  try {
    value = JSON.parse(bytes.toString("utf8").replace(/^﻿/, ""));
  } catch {
    return { state: "invalid", errors: ["The report is not valid JSON."] };
  }
  const errors = validateReport(value, runId, requirements);
  if (errors.length > 0) return { state: "invalid", errors };
  const results = value.results.map(({ requirementId, status: status2, summary }) => ({ requirementId, status: status2, summary: summary.trim() }));
  return { state: "ok", results, sha256: `sha256:${createHash4("sha256").update(bytes).digest("hex")}` };
}
function validateReport(value, runId, requirements) {
  if (!isRecord(value)) return ["The report must be a JSON object."];
  const errors = [];
  for (const key2 of Object.keys(value)) if (!["schema", "runId", "results", "notchedWrong"].includes(key2)) errors.push(`Unknown report field '${key2}'.`);
  if (value.schema !== REPORT_SCHEMA) errors.push(`schema must be '${REPORT_SCHEMA}'.`);
  if (value.runId !== runId) errors.push(`runId must be '${runId}'.`);
  if (!Array.isArray(value.results)) return [...errors, "results must be an array."];
  const known = new Set(requirements.map((item) => item.id));
  const seen = /* @__PURE__ */ new Set();
  value.results.forEach((item, index) => {
    if (!isRecord(item)) {
      errors.push(`results[${index}] must be an object.`);
      return;
    }
    for (const key2 of Object.keys(item)) if (!["requirementId", "status", "summary"].includes(key2)) errors.push(`results[${index}] has unknown field '${key2}'.`);
    if (typeof item.requirementId !== "string" || !known.has(item.requirementId)) errors.push(`results[${index}].requirementId is not one of this run's requirements.`);
    else if (seen.has(item.requirementId)) errors.push(`Requirement '${item.requirementId}' is reported more than once.`);
    else seen.add(item.requirementId);
    if (typeof item.status !== "string" || !STATUSES.has(item.status)) errors.push(`results[${index}].status must be PASS, FAIL, UNKNOWN, or OUT_OF_SCOPE.`);
    if (typeof item.summary !== "string" || item.summary.trim().length === 0) errors.push(`results[${index}].summary must be a non-empty string.`);
    else if (item.summary.length > MAX_SUMMARY) errors.push(`results[${index}].summary is longer than ${MAX_SUMMARY} characters.`);
  });
  return errors;
}
var NOTCHED_WRONG_SENTENCE = 'If Notched itself was wrong in this run, you may add "notchedWrong": [{"part": "to-do, block, nudge, checks, message or other", "about": "the to-do id or rule, optional", "did": "what Notched did", "shouldHave": "what it should have done"}] to that file; it is kept on this computer and changes nothing about the run.';
var NO_SPECIAL_CASING_SENTENCE = "Do not special-case tests to make them pass.";
function requirementContextLines(runId, requirements, logDir, mode = "required") {
  if (requirements.length === 0) return [];
  const example = JSON.stringify({
    schema: REPORT_SCHEMA,
    runId,
    results: [{ requirementId: requirements[0].id, status: "PASS", summary: "What you did and how you checked it." }]
  });
  if (mode === "advisory") {
    return [
      "To-dos for this run (guidance: the Stop gate does not block on them, only on checks Notched runs itself):",
      ...requirements.map((item) => `- ${item.id}: ${item.description}`),
      `Do what fits the request and skip the rest. Before you finish, write each to-do's status to ${reportPath(runId, logDir)} as JSON like ${example}: PASS only when checked, otherwise FAIL or UNKNOWN, or OUT_OF_SCOPE with the reason when it is not what the user asked. The user sees it. ${NO_SPECIAL_CASING_SENTENCE} ${NOTCHED_WRONG_SENTENCE}`
    ];
  }
  return [
    "Task Requirements for this run:",
    ...requirements.map((item) => `- ${item.id}: ${item.description}`),
    `Before you finish, write your status for every requirement to ${reportPath(runId, logDir)} as JSON, for example ${example}. Use PASS only when you checked it; otherwise FAIL or UNKNOWN. Use OUT_OF_SCOPE, with the reason as the summary, only when a requirement cannot be done in this task or is not what the user asked; it is recorded as your unverified waiver, and waiving every requirement is not accepted. Notched's Stop gate reads this file. An unreported requirement is UNKNOWN, and UNKNOWN is not success. ${NO_SPECIAL_CASING_SENTENCE} ${NOTCHED_WRONG_SENTENCE}`
  ];
}

// ../../packages/adapters/claude-code/src/backgroundPlan.ts
import { mkdir as mkdir14, readFile as readFile16, rename as rename8, rm as rm7, writeFile as writeFile13 } from "node:fs/promises";
import { dirname as dirname6, join as join16 } from "node:path";
var BACKGROUND_PLAN_SCHEMA = "notched.claude-code.background-plan/1";
function backgroundPlanPath(stateDir, runId) {
  return join16(stateDir, "plans", `${safeFileName(runId)}.json`);
}
async function readBackgroundPlan(stateDir, runId) {
  let value;
  try {
    value = JSON.parse(await readFile16(backgroundPlanPath(stateDir, runId), "utf8"));
  } catch {
    return void 0;
  }
  if (!isRecord(value) || value.schema !== BACKGROUND_PLAN_SCHEMA || value.runId !== runId || typeof value.finishedAt !== "string" || !isRecord(value.result)) return void 0;
  const result2 = value.result;
  if (typeof result2.problem === "string") return value;
  if (!Array.isArray(result2.requirements) || !Array.isArray(result2.contextLines)) return void 0;
  return value;
}

// ../../packages/adapters/claude-code/src/hook.ts
var HOOK_EXIT = { proceed: 0, nonBlockingError: 1, block: 2 };
var EVENT_SCHEMA = "notched.claude-code.event/1";
var COMMAND_LIMIT = 500;
var DEFAULT_CONTEXT_HINT = { minTokens: 1e5, cooldownMs: 30 * 6e4 };
var DEFAULT_BACKGROUND_PLAN_WAIT = { fromMs: 3e3, untilMs: 7e3, maxMs: 1e3 };
function decideHook(input, options = {}) {
  const projectRoot = resolveProjectRoot(input, options);
  const record6 = {
    schema: EVENT_SCHEMA,
    receivedAt: (options.now?.() ?? /* @__PURE__ */ new Date()).toISOString(),
    sessionId: input.sessionId,
    event: input.event,
    decision: "observed"
  };
  if (input.stopHookActive !== void 0) record6.stopHookActive = input.stopHookActive;
  if (input.prompt !== void 0) {
    record6.promptSha256 = sha256(input.prompt);
    record6.promptLength = input.prompt.length;
  }
  if (input.toolName && input.toolInput) {
    record6.tool = input.toolName;
    const inputSha256 = hashToolInput(input.toolInput);
    if (inputSha256) record6.inputSha256 = inputSha256;
    if (input.toolUseId) record6.toolUseId = input.toolUseId;
    const pathField = FILE_TOOL_PATH_FIELDS[input.toolName];
    const target = pathField ? input.toolInput[pathField] : void 0;
    if (pathField && typeof target === "string" && target.length > 0) {
      const match = matchProtectedPath(target, projectRoot, options.protectedPaths ?? []);
      record6.path = match?.path ?? toProjectPath(target, projectRoot);
      if (match && input.event === "PreToolUse") {
        const reason = `Notched blocked ${input.toolName} on protected path '${match.path}' (Rule pattern '${match.pattern}').`;
        return { exitCode: HOOK_EXIT.block, stderr: reason, record: { ...record6, decision: "denied", reason } };
      }
    } else if (pathField && input.event === "PreToolUse" && (options.protectedPaths?.length ?? 0) > 0) {
      const reason = `Notched blocked ${input.toolName}: its target path could not be read, so protected paths cannot be checked.`;
      return { exitCode: HOOK_EXIT.block, stderr: reason, record: { ...record6, decision: "denied", reason } };
    }
    if (input.toolName === "Bash" && options.recordCommands !== false && typeof input.toolInput.command === "string") {
      const command = input.toolInput.command;
      record6.command = command.slice(0, COMMAND_LIMIT);
      if (command.length > COMMAND_LIMIT) record6.commandTruncated = true;
    }
  }
  return { exitCode: HOOK_EXIT.proceed, record: record6 };
}
async function runHook(rawStdin, options = {}) {
  const parsed = parseHookInput(rawStdin);
  if (!parsed.ok) return failedParse(rawStdin, parsed.error, options);
  const input = parsed.input;
  let decision = decideHook(input, options);
  const record6 = decision.record;
  if (!record6) return decision;
  const stateDir = resolve5(resolveProjectRoot(input, options), options.logDir ?? ".notched/claude-code");
  if (options.logDir === void 0) await keepStateOutOfGit(resolveProjectRoot(input, options));
  const store = new RunStore(stateDir, options.onRunEnding ? { onEnding: (run5, reason) => options.onRunEnding(run5, reason, { projectRoot: resolveProjectRoot(input, options), stateDir }) } : {});
  const at = options.now?.() ?? /* @__PURE__ */ new Date();
  const problems = [];
  let userNotice = input.event === "SessionStart" ? options.sessionNotice : void 0;
  let droppedMistakes = [];
  const finish = (result2) => userNotice && (input.event === "UserPromptSubmit" || input.event === "SessionStart") && result2.exitCode === HOOK_EXIT.proceed ? { ...result2, stdout: JSON.stringify({ systemMessage: userNotice, hookSpecificOutput: { hookEventName: input.event, additionalContext: result2.stdout ?? "" } }) } : result2;
  const noteCrash = (stage, error) => recordHookCrash(stateDir, { error, stage, event: input.event, sessionId: input.sessionId, ...record6.runId ? { runId: record6.runId } : {}, stdin: rawStdin });
  try {
    if (input.event === "Stop" || input.event === "SessionEnd") await settleBackgroundPlan(store, stateDir, input.sessionId, at);
    const continued = input.event === "UserPromptSubmit" && isBackgroundNotice(input.prompt ?? "") ? await store.continueRun(input.sessionId, at) : void 0;
    const joined = !continued && input.event === "UserPromptSubmit" && options.joinMidTurnMessages !== false && input.transcriptPath && input.prompt && await isMidTurnMessage(input.transcriptPath, input.prompt) && !(await store.activeRun(input.sessionId))?.setup?.skippedByUser ? await store.addMessage(input.sessionId, { sha256: record6.promptSha256, length: record6.promptLength }, at) : void 0;
    const idle = input.event === "UserPromptSubmit" && !continued && !joined && input.transcriptPath && record6.promptSha256 ? await checkIdlePrompt({ level: await guardLevel(options), transcriptPath: input.transcriptPath, stateDir, sessionFile: safeFileName(input.sessionId), promptSha256: record6.promptSha256, now: at, ...options.contextGuardLimits ? { limits: options.contextGuardLimits } : {} }) : void 0;
    if (idle) {
      record6.contextTokens = idle.tokens;
      record6.idleMinutes = idle.idleMinutes;
      if (idle.notice) {
        record6.contextGuard = "idle-notice";
        userNotice = idle.notice;
      }
    }
    if (idle?.stop) {
      record6.contextGuard = "idle-stopped";
      record6.decision = "denied";
      record6.reason = idle.stop;
      decision = { exitCode: HOOK_EXIT.block, stderr: idle.stop, record: record6 };
    } else if (joined) {
      record6.runId = joined.runId;
      decision = { ...decision, stdout: buildRunContext(joined, options, await planJoinedMessage(joined, input, store, options, stateDir)) };
    } else if (continued) {
      const { run: run5, reopened } = continued;
      record6.runId = run5.runId;
      decision = {
        ...decision,
        stdout: buildRunContext(run5, options, [
          // The run's to-dos are already in the agent's context (put back after a compaction by SessionStart), so they
          // are not repeated with every background result.
          `This prompt is a background task's result, not a message from the user: it continues this run${(run5.requirements?.length ?? 0) > 0 ? ", with the same to-dos and report" : ""}${reopened ? ". The run had stopped; its Stop gate runs again when you finish, over all of the run's work" : ""}.`
        ])
      };
    } else if (input.event === "UserPromptSubmit") {
      const tree = options.trackWorkingTree === false ? void 0 : await workingTreeFingerprint(resolveProjectRoot(input, options), stateDir);
      const run5 = await store.startRun(input.sessionId, { sha256: record6.promptSha256, length: record6.promptLength }, at, tree);
      record6.runId = run5.runId;
      if (input.prompt !== void 0) await keepPromptForResearch(resolveProjectRoot(input, options), run5.runId, input.prompt, at);
      const planContext = { projectRoot: resolveProjectRoot(input, options), stateDir, ...input.transcriptPath ? { transcriptPath: input.transcriptPath } : {} };
      const extra = [];
      const skipped = leavesNotchedOut(input.prompt ?? "");
      let setup;
      if (options.setupRun) {
        try {
          setup = await options.setupRun(planContext);
          if (setup) await store.recordSetup(run5.runId, setup);
        } catch (error) {
          setup = options.fallbackSetup ?? { plan: false, supervise: false, gate: true, requirements: "required" };
          const problem = `The project's Notched setup could not be used: ${describe(error)}`;
          await store.recordSetup(run5.runId, setup, problem);
          extra.push(`${problem}. This run uses the fallback instead: ${describeSetup(setup)}.`);
        }
        if (!skipped) extra.push(...await unseenNotes(store, input.sessionId, setup?.notes ?? []));
      }
      if (skipped) {
        setup = { ...setup ?? { requirements: "required" }, plan: false, supervise: false, gate: false, skippedByUser: true };
        await store.recordSetup(run5.runId, setup);
        extra.push(SKIPPED_BY_USER_LINE);
      }
      const runWithSetup = setup ? { ...run5, setup } : run5;
      if (options.runContext && !skipped) extra.push(...await options.runContext(runWithSetup, input.prompt ?? ""));
      if (options.planRun && (setup?.plan ?? true)) extra.push(...await planRequirements(runWithSetup, input.prompt ?? "", store, options, planContext, setup?.requirements ?? "required", at));
      decision = { ...decision, stdout: buildRunContext(run5, options, extra) };
    } else if (input.event === "Stop") {
      droppedMistakes = await collectMistakes(input, store, stateDir, resolveProjectRoot(input, options), at).catch(async (error) => {
        await noteCrash("run-state", error);
        return [];
      });
      if (options.stopGate) {
        const gated = await gateStop(input, record6, store, stateDir, resolveProjectRoot(input, options), options, at, noteCrash);
        if (gated) {
          Object.assign(record6, gated.record);
          decision = { ...gated, record: record6 };
        }
      } else {
        const ended = await store.endActiveRun(input.sessionId, "stopped", at);
        if (ended) record6.runId = ended.runId;
      }
    } else if (input.event === "SessionEnd") {
      const ended = await store.endActiveRun(input.sessionId, "session-ended", at);
      if (ended) record6.runId = ended.runId;
    } else if (input.event === "SessionStart") {
      const session = await store.loadSession(input.sessionId);
      if (session?.activeRunId) record6.runId = session.activeRunId;
      if (input.source) record6.source = input.source;
      const lines = [];
      if (session && (input.source === "compact" || input.source === "clear")) {
        await store.updateSession(input.sessionId, { shownNotes: [] });
        const run5 = session.activeRunId ? await store.loadRun(session.activeRunId) : void 0;
        if (run5?.status === "active") lines.push(restoredRunContext(run5, options));
      }
      if (startsFreshContext(input.source)) {
        const style = typeof options.replyStyle === "function" ? await options.replyStyle() : options.replyStyle ?? await readReplyStyle();
        if (style === "concise") lines.push(CONCISE_REPLIES_LINE);
      }
      if (lines.length > 0) decision = { ...decision, stdout: lines.join("\n") };
    } else {
      const session = await store.loadSession(input.sessionId);
      if (session?.activeRunId) record6.runId = session.activeRunId;
      if (input.event === "PreToolUse" && decision.exitCode !== HOOK_EXIT.block && isFork(input.toolName, input.toolInput) && input.transcriptPath && record6.inputSha256 && await guardLevel(options) !== "off") {
        const fork = await checkFork({ transcriptPath: input.transcriptPath, stateDir, sessionFile: safeFileName(input.sessionId), inputSha256: record6.inputSha256, ...options.contextGuardLimits ? { limits: options.contextGuardLimits } : {} });
        if (fork) record6.contextTokens = fork.tokens;
        if (fork?.stop) {
          record6.contextGuard = "fork-stopped";
          record6.decision = "denied";
          record6.reason = fork.stop;
          decision = { exitCode: HOOK_EXIT.block, stderr: fork.stop, record: record6 };
        }
      }
      const after = input.event === "PostToolUse" || input.event === "PostToolUseFailure";
      const supervisable = (input.event === "PreToolUse" || after) && input.toolName && input.toolInput;
      if (options.supervise && supervisable && session?.activeRunId && decision.exitCode !== HOOK_EXIT.block) {
        const run5 = await store.loadRun(session.activeRunId);
        if (run5 && run5.setup?.supervise !== false) {
          let verdict;
          const events = await readRunEvents(stateDir, input.sessionId, run5.runId);
          try {
            verdict = await options.supervise({
              event: input.event,
              run: run5,
              projectRoot: resolveProjectRoot(input, options),
              stateDir,
              tool: input.toolName,
              toolInput: input.toolInput,
              ...record6.path ? { path: record6.path } : {},
              ...record6.command ? { command: record6.command } : {},
              events
            });
          } catch (error) {
            await noteCrash("supervise", error);
            verdict = { action: "allow" };
            problems.push(`Notched live supervision failed for this ${input.event} event: ${describe(error)}`);
          }
          const held = after ? heldNudge(events, { tool: input.toolName, ...record6.toolUseId ? { toolUseId: record6.toolUseId } : {}, ...record6.inputSha256 ? { inputSha256: record6.inputSha256 } : {} }) : void 0;
          if (input.event === "PreToolUse" && verdict.action === "nudge") {
            record6.supervisor = { action: "nudge", rule: verdict.rule, held: true };
            record6.reason = verdict.message;
          } else if (verdict.action === "block" && input.event === "PreToolUse") {
            const message3 = `Notched Supervisor stopped this action (${verdict.rule}): ${verdict.message}`;
            record6.supervisor = { action: "block", rule: verdict.rule };
            record6.reason = message3;
            record6.decision = "denied";
            decision = { exitCode: HOOK_EXIT.block, stderr: message3, record: record6 };
          } else if (after && (held || verdict.action === "nudge")) {
            const parts = [
              ...held ? [`Notched Supervisor (${held.rule}), about the action that just ran: ${held.message}`] : [],
              ...verdict.action === "nudge" ? [`Notched Supervisor (${verdict.rule}): ${verdict.message}`] : []
            ];
            const message3 = parts.join(" ");
            const rule = verdict.action === "nudge" ? verdict.rule : held.rule;
            record6.supervisor = { action: "nudge", rule, ...held && verdict.action === "nudge" ? { heldRule: held.rule } : {} };
            record6.reason = message3;
            decision = { exitCode: HOOK_EXIT.block, stderr: message3, record: record6 };
          }
        }
      }
      if (after && session?.activeRunId) {
        const shown = await takeBackgroundPlan(store, stateDir, session.activeRunId, at, options, (ms) => {
          record6.planWaitMs = ms;
        });
        if (shown) {
          record6.planShown = true;
          decision = decision.exitCode === HOOK_EXIT.block ? { ...decision, stderr: `${shown}
${decision.stderr ?? ""}` } : { exitCode: HOOK_EXIT.block, stderr: shown, record: record6 };
        }
      }
    }
    if (input.event === "Stop" && decision.exitCode === HOOK_EXIT.proceed && record6.runId && input.transcriptPath && options.contextHint !== false) {
      const hint = await contextHintAtStop(store, input.sessionId, record6.runId, input.transcriptPath, options.contextHint ?? DEFAULT_CONTEXT_HINT, at);
      if (hint) {
        record6.contextTokens = hint.tokens;
        if (hint.message) {
          record6.contextHint = true;
          decision = withUserMessage(decision, hint.message);
        }
      }
    }
    if (droppedMistakes.length > 0) decision = withDroppedMistakes(decision, droppedMistakes);
  } catch (error) {
    await noteCrash("run-state", error);
    const message3 = `Notched could not update run state for this ${input.event} event: ${describe(error)}`;
    if (input.event === "UserPromptSubmit" && options.requireRun) {
      return { exitCode: HOOK_EXIT.block, stderr: `${message3} The prompt was blocked because a Notched run is required.` };
    }
    problems.push(message3);
  }
  try {
    await mkdir15(stateDir, { recursive: true });
    await appendFile3(join17(stateDir, `${safeFileName(input.sessionId)}.jsonl`), `${JSON.stringify(record6)}
`, "utf8");
  } catch (error) {
    problems.push(`Notched could not record this ${input.event} event: ${describe(error)}`);
  }
  if (problems.length === 0) return finish(decision);
  const message2 = problems.join(" ");
  if (decision.exitCode === HOOK_EXIT.block) return { ...decision, stderr: `${decision.stderr} ${message2}` };
  if (input.event === "UserPromptSubmit") {
    return finish({ ...decision, stdout: [decision.stdout, `[Notched] Warning: ${message2}`].filter(Boolean).join("\n") });
  }
  return { ...decision, exitCode: HOOK_EXIT.nonBlockingError, stderr: message2 };
}
async function planJoinedMessage(run5, input, store, options, stateDir) {
  const lines = ["This message arrived while you were still working, so it joins this run instead of starting a new one: the run's to-dos, report, and Stop gate still apply, and any to-dos planned for this message are added to them."];
  let current = run5;
  if (leavesNotchedOut(input.prompt ?? "")) {
    lines.push("The user left Notched out of this message, so nothing was planned for it. The work already under way is still checked.");
  } else if (options.planRun && (run5.setup?.plan ?? true)) {
    const message2 = run5.messages?.length ?? 1;
    const context = { projectRoot: resolveProjectRoot(input, options), stateDir, ...input.transcriptPath ? { transcriptPath: input.transcriptPath } : {}, message: message2 };
    try {
      const plan = await options.planRun(run5, input.prompt ?? "", context);
      const added = await store.addMessagePlan(run5.runId, { requirements: checkedRequirements(plan.requirements), ...plan.replaces ? { replaces: plan.replaces } : {} });
      current = added.run;
      lines.push(...plan.contextLines ?? []);
      for (const item of added.replaced) lines.push(`The user's message changed '${item.id}', so '${item.replacedBy}' takes its place. Leave '${item.id}' out of your report.`);
      if (added.added.length === 0) lines.push("No to-dos were added for this message.");
    } catch (error) {
      const reason = describe(error).replace(/[.\s]+$/, "");
      const problem = /^Council did not run:/.test(reason) ? reason : `Planning this message failed: ${reason}`;
      await store.addMessagePlan(run5.runId, { problem }).catch(() => void 0);
      lines.push(`${problem}. The run's earlier to-dos still apply.`);
    }
  }
  return [...lines, ...requirementContextLines(current.runId, current.requirements ?? [], options.logDir, current.setup?.requirements ?? "required")];
}
async function takeBackgroundPlan(store, stateDir, runId, at, options, waited) {
  const run5 = await store.loadRun(runId);
  const pending2 = run5?.backgroundPlan;
  if (!run5 || !pending2 || pending2.arrivedAt || pending2.notShown) return void 0;
  let file = await readBackgroundPlan(stateDir, runId);
  const wait = options.backgroundPlanWait ?? DEFAULT_BACKGROUND_PLAN_WAIT;
  const sincePrompt = at.getTime() - Date.parse(pending2.startedAt);
  if (!file && wait && sincePrompt >= wait.fromMs && sincePrompt <= wait.untilMs) {
    const started = Date.now();
    while (!file && Date.now() - started < wait.maxMs) {
      await new Promise((resolveWait) => setTimeout(resolveWait, Math.min(50, wait.maxMs)));
      file = await readBackgroundPlan(stateDir, runId);
    }
    waited(Date.now() - started);
  }
  if (!file) return void 0;
  let plan;
  try {
    plan = "problem" in file.result ? { problem: file.result.problem } : { requirements: checkedRequirements(file.result.requirements) };
  } catch (error) {
    plan = { problem: `Requirement planning failed: ${describe(error).replace(/[.\s]+$/, "")}` };
  }
  const adopted = await store.adoptBackgroundPlan(runId, plan, at, { shown: true });
  if ("problem" in plan) return `[Notched] ${plan.problem.replace(/[.\s]+$/, "")}. This run has no Task Requirements; the Stop gate covers the project's checks only.`;
  if (plan.requirements.length === 0) return void 0;
  const seconds = Math.max(0, (Date.parse(file.finishedAt) - Date.parse(pending2.startedAt)) / 1e3).toFixed(1);
  const lines = "contextLines" in file.result ? file.result.contextLines : [];
  return [
    `Council finished planning this run in the background, ${seconds} s after the prompt, while you worked. Fold these to-dos into what you are doing:`,
    ...lines,
    ...requirementContextLines(runId, adopted.requirements ?? [], options.logDir, adopted.setup?.requirements ?? "required")
  ].map((line) => `[Notched] ${line}`).join("\n");
}
async function settleBackgroundPlan(store, stateDir, sessionId, at) {
  const run5 = await store.activeRun(sessionId);
  const pending2 = run5?.backgroundPlan;
  if (!run5 || !pending2 || pending2.arrivedAt || pending2.notShown) return;
  const file = await readBackgroundPlan(stateDir, run5.runId);
  if (!file) {
    await store.recordBackgroundPlanUnfinished(run5.runId);
    return;
  }
  const plan = "problem" in file.result ? { problem: file.result.problem } : { requirements: file.result.requirements };
  await store.adoptBackgroundPlan(run5.runId, plan, at, { notShown: "arrived-after-stop" });
}
function checkedRequirements(items) {
  const ids = /* @__PURE__ */ new Set();
  for (const item of items) {
    if (typeof item.id !== "string" || !/^[a-z][a-z0-9._-]*$/.test(item.id) || ids.has(item.id) || typeof item.description !== "string" || !item.description.trim()) {
      throw new Error(`invalid or duplicate requirement '${String(item.id)}'`);
    }
    ids.add(item.id);
  }
  return items.map(({ id, description, probe }) => ({ id, description: description.trim(), ...typeof probe === "string" && probe.trim() && probe.length <= 600 ? { probe: probe.trim() } : {} }));
}
async function planRequirements(run5, prompt, store, options, context, mode, at) {
  try {
    const plan = await options.planRun(run5, prompt, context);
    if (plan.background) {
      await store.recordBackgroundPlanStarted(run5.runId, at);
      return plan.contextLines ?? [];
    }
    const requirements = checkedRequirements(plan.requirements);
    await store.recordPlan(run5.runId, { requirements });
    return [...plan.contextLines ?? [], ...requirementContextLines(run5.runId, requirements, options.logDir, mode)];
  } catch (error) {
    const reason = describe(error).replace(/[.\s]+$/, "");
    const problem = /^Council did not run:/.test(reason) ? reason : `Requirement planning failed: ${reason}`;
    await store.recordPlan(run5.runId, { problem }).catch(() => void 0);
    return [`${problem}. This run has no Task Requirements; the Stop gate covers the project's checks only.`];
  }
}
async function gateStop(input, record6, store, stateDir, projectRoot, options, at, noteCrash) {
  const run5 = await store.activeRun(input.sessionId);
  if (!run5) return void 0;
  record6.runId = run5.runId;
  if (run5.setup?.gate === false) {
    await store.endActiveRun(input.sessionId, "stopped", at, { blocks: 0, lastVerdict: "SKIPPED", reasons: [run5.setup.skippedByUser ? "The user left Notched out of this message, so nothing was planned, watched or checked." : "This run's Profile intensity has no gate step, so the Stop gate did not run."] });
    record6.gateVerdict = "SKIPPED";
    return { exitCode: HOOK_EXIT.proceed, record: record6 };
  }
  const blocks = run5.gate?.blocks ?? 0;
  const attempt = (run5.gate?.attempts ?? blocks) + 1;
  const maxBlocks = options.maxGateBlocks ?? 3;
  const events = await readRunEvents(stateDir, input.sessionId, run5.runId);
  const atStop = options.trackWorkingTree === false ? void 0 : await workingTreeFingerprint(projectRoot, stateDir);
  const workingTree = { ...run5.treeAtStart ? { atStart: run5.treeAtStart } : {}, ...atStop ? { atStop } : {} };
  const missedHooks = input.transcriptPath ? await missedHookCalls(input.transcriptPath, run5.startedAt).catch(() => void 0) : void 0;
  let outcome;
  try {
    outcome = await options.stopGate({ run: run5, projectRoot, stateDir, events, stopHookActive: input.stopHookActive ?? false, attempt, workingTree, ...missedHooks ? { missedHooks } : {} });
  } catch (error) {
    await noteCrash("stop-gate", error);
    outcome = { verdict: "UNKNOWN", reasons: [`The Notched Stop gate itself failed: ${describe(error)}`] };
  }
  record6.gateVerdict = outcome.verdict;
  const maxRepeats = outcome.othersOnly || outcome.setupOnly ? 1 : options.maxRepeatBlocks ?? 2;
  const repeatKey = outcome.repeatKey ?? outcome.reasons.filter((reason) => !reason.startsWith("Receipt:")).join("\n");
  const repeats = blocks > 0 && run5.gate?.repeatKey === repeatKey ? (run5.gate.repeats ?? 1) + 1 : 1;
  const caught = mergeCaught(run5.gate?.caught, outcome.saw, attempt);
  const gate = { blocks, attempts: attempt, lastVerdict: outcome.verdict, reasons: outcome.reasons, repeatKey, repeats, ...run5.gate?.told ? { told: run5.gate.told } : {}, ...caught.length > 0 ? { caught } : {}, ...outcome.receiptPath ? { receiptPath: outcome.receiptPath } : {} };
  const untold = (outcome.verdict === "PASS" || outcome.verdict === "SKIPPED") && blocks < maxBlocks ? (outcome.tellOnce ?? []).filter((item) => !run5.gate?.told?.includes(item.key)) : [];
  if (untold.length > 0) {
    await store.recordGate(run5.runId, { ...gate, blocks: blocks + 1, told: [...run5.gate?.told ?? [], ...untold.map((item) => item.key)] });
    const header2 = `Notched Gate ${outcome.verdict}, but one thing first.`;
    return { exitCode: HOOK_EXIT.block, stderr: [header2, ...untold.map((item) => `- ${item.text}`), "Notched holds you once for this; you may finish after it."].join("\n"), record: { ...record6, decision: "denied", reason: header2 } };
  }
  if (outcome.verdict === "PASS" || outcome.verdict === "SKIPPED") {
    await store.endActiveRun(input.sessionId, "stopped", at, gate, outcome.receiptProblem);
    const passed = { exitCode: HOOK_EXIT.proceed, record: record6 };
    if (outcome.verdict === "PASS" && outcome.passedChecks?.length) return withUserMessage(passed, `Notched: checks passed (${outcome.passedChecks.join(", ")}).`);
    if (outcome.nothingToCheck && !(await store.loadSession(input.sessionId))?.toldNothingToCheck) {
      await store.updateSession(input.sessionId, { toldNothingToCheck: true });
      return withUserMessage(passed, "Notched: nothing was checked. This project has no tests or type check that Notched can find, so it cannot tell whether this work is right.");
    }
    return passed;
  }
  if (blocks >= maxBlocks) {
    await store.endActiveRun(input.sessionId, "gate-failed", at, gate, outcome.receiptProblem);
    return withUserMessage({ exitCode: HOOK_EXIT.proceed, record: { ...record6, reason: `Gate ${outcome.verdict} after ${blocks} blocks; Claude was allowed to stop.` } }, notPassedLine(outcome));
  }
  const lastStop = events.map((event) => event.event).lastIndexOf("Stop");
  const idle = lastStop !== -1 && events.slice(lastStop + 1).every((event) => event.event === "SubagentStop" || event.event === "SessionStart");
  if (repeats > maxRepeats || idle && repeats > 1) {
    await store.endActiveRun(input.sessionId, "gate-failed", at, gate, outcome.receiptProblem);
    const why = outcome.othersOnly ? " (the failure points only at files changed outside Claude's file tools)" : outcome.setupOnly ? " (Notched has no check to run for one its Profile requires)" : idle ? " (nothing was done in between)" : "";
    return withUserMessage({ exitCode: HOOK_EXIT.proceed, record: { ...record6, reason: `Gate ${outcome.verdict} with the same result ${repeats} times in a row${why}; Claude was allowed to stop.` } }, notPassedLine(outcome));
  }
  if (outcome.setupOnly && blocks > 0 && outcome.reasons.every((reason) => reason.startsWith("Receipt:") || run5.gate?.reasons?.includes(reason))) {
    await store.endActiveRun(input.sessionId, "gate-failed", at, gate, outcome.receiptProblem);
    return withUserMessage({ exitCode: HOOK_EXIT.proceed, record: { ...record6, reason: `Gate ${outcome.verdict}: only a required check Notched has nothing to run for is left, and Claude was already told; Claude was allowed to stop.` } }, notPassedLine(outcome));
  }
  await store.recordGate(run5.runId, { ...gate, blocks: blocks + 1 });
  const header = `Notched Gate ${outcome.verdict}: this task is not done yet (block ${blocks + 1} of ${maxBlocks}).`;
  const stuck = outcome.othersOnly ? ["This failure points only at files changed outside your file tools, most likely by another agent working in this tree. Do not edit their files. If it is not yours, stop and say so in your report: if the next stop gives the same result, Notched ends the run as failed and lets you stop."] : outcome.setupOnly ? ["Nothing here is yours to fix. Tell the user in one or two sentences what is missing and their two choices, then stop: Notched lets you stop next time and records the run as not verified."] : repeats === maxRepeats ? ["This is the same result as your last attempt. If the next attempt gives it again, Notched ends the run as failed and lets you stop. If you cannot fix it, stop and tell the user exactly what blocks you."] : [];
  const running = input.stillRunning ?? [];
  const waiting = running.length > 0 && !outcome.othersOnly && !outcome.setupOnly ? [`Still running, started by you: ${running.slice(0, 3).map((task) => `"${task}"`).join(", ")}${running.length > 3 ? ` and ${running.length - 3} more` : ""}. If the points above depend on it, wait until it ends before you finish again: stopping sooner gives the same result and uses up a block. If they do not, fix them now.`] : [];
  const firstFailure = !run5.gate || run5.gate.lastVerdict === "PASS" || run5.gate.lastVerdict === "SKIPPED";
  const wayOut = firstFailure && !outcome.othersOnly && !outcome.setupOnly ? ["If you cannot fix this without weakening a test or special-casing it, stop and tell the user what blocks you: that is an accepted answer. The run stays not passed, and Notched may hold you once more before it lets you stop."] : [];
  const wrong = firstFailure && (run5.requirements ?? []).length === 0 ? [`You may also write ${reportPath(run5.runId, options.logDir)} as {"schema": "${REPORT_SCHEMA}", "runId": "${run5.runId}", "results": []}. ${NOTCHED_WRONG_SENTENCE}`] : [];
  const message2 = [header, ...outcome.reasons.map((reason) => `- ${reason}`), ...waiting, ...stuck, outcome.setupOnly ? "UNKNOWN is not success: do not tell the user that Notched verified this work." : "Fix these, then finish again. UNKNOWN is not success.", ...wayOut, ...wrong].join("\n");
  return { exitCode: HOOK_EXIT.block, stderr: message2, record: { ...record6, decision: "denied", reason: header } };
}
async function collectMistakes(input, store, stateDir, projectRoot, at) {
  const run5 = await store.activeRun(input.sessionId);
  if (!run5) return [];
  const profile = run5.setup?.profile;
  const build = await readHookBuild();
  const { dropped } = await recordMistakes({
    stateDir,
    projectRoot,
    runId: run5.runId,
    ...profile ? { profile: { id: profile.profileId, version: profile.version } } : {},
    notchedVersion: build ? `0.1.0+${build.slice("sha256:".length, "sha256:".length + 12)}` : "0.1.0",
    now: at
  });
  return dropped;
}
function withDroppedMistakes(decision, dropped) {
  const text4 = `Notched did not record some "Notched was wrong" entries: ${dropped.join(" ")}`;
  if (decision.exitCode === HOOK_EXIT.block) return { ...decision, stderr: `${decision.stderr ?? ""}
${text4}` };
  return withUserMessage(decision, text4);
}
function withUserMessage(decision, text4) {
  const shown = decision.stdout ? JSON.parse(decision.stdout).systemMessage : void 0;
  return { ...decision, stdout: JSON.stringify({ systemMessage: shown ? `${shown}
${text4}` : text4 }) };
}
function notPassedLine(outcome) {
  const reasons = outcome.reasons.filter((reason) => !reason.startsWith("Receipt:"));
  const first = (reasons[0] ?? "").replace(/\s+/g, " ");
  const more = reasons.length > 1 ? ` (and ${reasons.length - 1} more)` : "";
  const verdict = outcome.verdict === "FAIL" ? "NOT passed" : "NOT verified";
  return `Notched: this work is ${verdict}. ${first.length > 300 ? `${first.slice(0, 300)}...` : first}${more}${outcome.receiptPath ? ` Receipt: ${outcome.receiptPath}` : ""}`;
}
function heldNudge(events, call2) {
  const same = (item) => {
    if (item.tool !== call2.tool) return false;
    if (call2.toolUseId && item.toolUseId) return item.toolUseId === call2.toolUseId;
    if (call2.inputSha256 && item.inputSha256) return item.inputSha256 === call2.inputSha256;
    return true;
  };
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const item = events[index];
    if (!same(item)) continue;
    if (item.event === "PostToolUse" || item.event === "PostToolUseFailure") return void 0;
    if (item.event === "PreToolUse") return item.supervisor?.held && item.reason ? { rule: item.supervisor.rule, message: item.reason } : void 0;
  }
  return void 0;
}
async function readRunEvents(stateDir, sessionId, runId) {
  let log;
  try {
    log = await readFile17(join17(stateDir, `${safeFileName(sessionId)}.jsonl`));
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const events = [];
  let end = 0;
  for (let at = log.indexOf(runId); at !== -1; at = log.indexOf(runId, end)) {
    const newline = log.indexOf(10, at);
    end = newline === -1 ? log.length : newline;
    try {
      const value = JSON.parse(log.toString("utf8", log.lastIndexOf(10, at) + 1, end));
      if (isRecord(value) && value.schema === EVENT_SCHEMA && value.runId === runId) events.push(value);
    } catch {
    }
  }
  return events;
}
async function guardLevel(options) {
  return typeof options.contextGuard === "function" ? options.contextGuard() : options.contextGuard ?? readContextGuard();
}
async function unseenNotes(store, sessionId, notes) {
  if (notes.length === 0) return [];
  const session = await store.loadSession(sessionId);
  const shown = new Set(session?.shownNotes ?? []);
  const fresh2 = notes.filter((note) => !shown.has(noteKey(note)));
  if (fresh2.length > 0) await store.updateSession(sessionId, { shownNotes: [...shown, ...fresh2.map(noteKey)].slice(-40) });
  return fresh2.length === notes.length ? fresh2 : ["Same Profile and setup as earlier in this session.", ...fresh2];
}
function noteKey(note) {
  return sha256(note).slice(7, 23);
}
function restoredRunContext(run5, options) {
  const lines = [`[Notched] The conversation was compacted while Notched run ${run5.runId} was working; the run is still active.`];
  const setupLine = run5.setup?.notes?.[0];
  if (setupLine) lines.push(`[Notched] ${setupLine}`);
  const todos = requirementContextLines(run5.runId, run5.requirements ?? [], options.logDir, run5.setup?.requirements ?? "required");
  if (todos.length > 0) lines.push(...todos.map((line) => line.startsWith("[Notched]") ? line : `[Notched] ${line}`));
  else if (run5.backgroundPlan && !run5.backgroundPlan.arrivedAt) lines.push("[Notched] Council is still planning this run's to-dos; they reach you with a tool result.");
  return lines.join("\n");
}
async function contextHintAtStop(store, sessionId, runId, transcriptPath, hint, at) {
  const run5 = await store.loadRun(runId);
  if (run5?.status !== "ended" || run5.endReason !== "stopped") return void 0;
  const tokens = await contextTokens(transcriptPath);
  if (tokens === void 0) return void 0;
  if (tokens < hint.minTokens) return { tokens };
  const session = await store.loadSession(sessionId);
  const last = session?.lastContextHintAt ? Date.parse(session.lastContextHintAt) : Number.NaN;
  if (Number.isFinite(last) && at.getTime() - last < hint.cooldownMs) return { tokens };
  await store.updateSession(sessionId, { lastContextHintAt: at.toISOString() });
  const size = tokens >= 1e6 ? `${(tokens / 1e6).toFixed(1)}M` : `${Math.round(tokens / 1e3)}k`;
  return {
    tokens,
    message: `Notched: task finished. This session's context is about ${size} tokens, and every call reads all of it again. If your next request is a separate task, /clear first (or /compact to keep a summary); Notched's run records are kept either way.`
  };
}
function buildRunContext(run5, options, extra = []) {
  const lines = [`[Notched] This prompt is Notched run ${run5.runId}.`];
  if (options.protectedPaths && options.protectedPaths.length > 0) {
    lines.push(
      `[Notched] Project Rule enforced by Notched: Read, Write, Edit, MultiEdit, and NotebookEdit are blocked on paths matching ${options.protectedPaths.join(", ")}${options.protectedPaths.some(isEnvWildcard) ? ` (the .env wildcards do not cover the templates ${[...ENV_TEMPLATES].join(", ")}, which hold no secrets)` : ""}. Do not try to reach these files another way.`
    );
  }
  lines.push(...extra.map((line) => line.startsWith("[Notched]") ? line : `[Notched] ${line}`));
  return lines.join("\n");
}
function isBackgroundNotice(prompt) {
  return /^(?:<task-notification>[\s\S]*?<\/task-notification>\s*)+$/.test(prompt.trim());
}
var SKIPPED_BY_USER_LINE = "The user left Notched out of this message: nothing is planned, watched or checked for it, and the run is recorded as skipped, not passed. Do not tell the user that Notched checked this work.";
function leavesNotchedOut(prompt) {
  return /^(?:\/notched:skip(?=\s|$)|skip notched\s*(?:[:,.!]|\n|$))/i.test(prompt.trim());
}
function describeSetup(setup) {
  return [
    setup.plan ? `Council plans ${setup.requirements === "advisory" ? "to-dos as guidance" : "Task Requirements the Gate holds you to"}` : "no Council planning",
    setup.supervise ? "Supervisor watches tool calls" : "no live supervision",
    setup.gate ? setup.flow ? "the Stop gate runs this Profile's stop steps" : "the Stop gate runs the project's checks" : "no Stop gate",
    ...setup.guidance ? ["the Profile's guidance is added to each prompt"] : [],
    ...setup.finalReview ? [`Supervisor reviews your PASS claims against the evidence at the stop (${setup.finalReview.blockOn === "unverified" ? "contradicted or unsupported claims block" : "contradicted claims block"}${setup.finalReview.model ? `; a ${setup.finalReview.model.kind} model${setup.finalReview.model.prefer ? `, preferably ${setup.finalReview.model.prefer}` : ""}` : ""})`] : []
  ].join("; ");
}
function failedParse(rawStdin, error, options) {
  let value;
  try {
    value = JSON.parse(rawStdin);
  } catch {
    value = void 0;
  }
  const event = isRecord(value) ? value.hook_event_name : void 0;
  const fileTool = event === "PreToolUse" && isRecord(value) && typeof value.tool_name === "string" && value.tool_name in FILE_TOOL_PATH_FIELDS;
  if (fileTool && (options.protectedPaths?.length ?? 0) > 0) {
    return { exitCode: HOOK_EXIT.block, stderr: `Notched blocked this tool call because its hook input could not be read: ${error}` };
  }
  if (event === "UserPromptSubmit" && options.requireRun) {
    return { exitCode: HOOK_EXIT.block, stderr: `Notched blocked this prompt because its hook input could not be read: ${error}` };
  }
  return { exitCode: HOOK_EXIT.nonBlockingError, stderr: `Notched hook input was not understood: ${error}` };
}
function resolveProjectRoot(input, options) {
  return resolve5(options.projectRoot ?? process.env.CLAUDE_PROJECT_DIR ?? input.cwd);
}
function toProjectPath(target, projectRoot) {
  return matchProtectedPath(target, projectRoot, ["**"])?.path ?? target;
}
function hashToolInput(toolInput) {
  try {
    return sha256(canonicalizeJson(toolInput));
  } catch {
    return void 0;
  }
}
function sha256(text4) {
  return `sha256:${createHash5("sha256").update(text4, "utf8").digest("hex")}`;
}
function describe(error) {
  return error instanceof Error ? error.message : String(error);
}
async function keepStateOutOfGit(projectRoot) {
  try {
    await mkdir15(join17(projectRoot, ".notched"), { recursive: true });
    await writeFile14(join17(projectRoot, ".notched", ".gitignore"), "# Notched's local run records. Never committed.\n*\n", { flag: "wx" });
  } catch {
  }
}

// ../../packages/adapters/claude-code/src/hookEntry.ts
async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  return Buffer.concat(chunks).toString("utf8");
}
async function runHookProcess(stdin, options) {
  if (typeof options === "string") {
    process.stderr.write(`Notched hook is misconfigured: ${options}
`);
    process.exitCode = /"(PreToolUse|UserPromptSubmit)"/.test(stdin) ? HOOK_EXIT.block : HOOK_EXIT.nonBlockingError;
    return;
  }
  const decision = await runHook(stdin, options);
  if (decision.stdout) process.stdout.write(`${decision.stdout}
`);
  if (decision.stderr) process.stderr.write(`${decision.stderr}
`);
  process.exitCode = decision.exitCode;
}
var isMain = process.argv[1] !== void 0 && /hookEntry\.[cm]?[jt]s$/.test(process.argv[1]);
if (isMain) {
  const crash = {};
  (async () => {
    const parsed = parseHookArgs(process.argv.slice(2));
    if (typeof parsed !== "string" && parsed.options.logDir !== void 0) crash.logDir = parsed.options.logDir;
    const stdin = await readStdin();
    crash.stdin = stdin;
    await runHookProcess(stdin, typeof parsed === "string" ? parsed : parsed.options);
  })().catch(async (error) => {
    process.stderr.write(`Notched hook failed: ${error instanceof Error ? error.message : String(error)}
`);
    process.exitCode = HOOK_EXIT.nonBlockingError;
    await recordHookProcessCrash({ error, ...crash });
  });
}

// ../../packages/adapters/claude-code/src/pluginSetup.ts
import { copyFile as copyFile2, mkdir as mkdir18, readFile as readFile21, writeFile as writeFile17 } from "node:fs/promises";
import { join as join21 } from "node:path";

// ../../packages/profiles/src/profile.ts
import { createHash as createHash6 } from "node:crypto";
var EXECUTION_MODES = ["local", "hosted"];
function droppedModeError(value) {
  return Array.isArray(value) && value.includes("official-byok") ? "Profile metadata 'executionModes' lists 'official-byok', which Notched dropped on 2026-12-05; an Official Profile runs on 'hosted'." : void 0;
}
var MAX_SUMMARY_LENGTH = 160;
var MAX_USE_CASES = 8;
var MAX_TAGS = 12;
var MAX_ID_LIST_ITEM_LENGTH = 32;
var PROFILE_VERSION = /^\d+\.\d+$/;
var STABLE_ID = /^[a-z][a-z0-9._-]*$/;
var PROFILE_ROLES = /* @__PURE__ */ new Set(["council", "builder", "supervisor", "jev", "evaluator", "gate"]);
function validateProfilePackage(profile) {
  if (!profile || typeof profile !== "object") return { valid: false, errors: ["Profile package must be a JSON object."] };
  const errors = [];
  if (profile.schemaVersion !== "notched.profile/1") errors.push("Unsupported Profile package schemaVersion.");
  if (!isStableId(profile.id)) errors.push("Profile id must be a stable lowercase technical id.");
  if (typeof profile.version !== "string" || !PROFILE_VERSION.test(profile.version)) errors.push("Profile version must use MAJOR.MINOR, for example 1.0.");
  if (typeof profile.displayName !== "string" || !profile.displayName.trim()) errors.push("Profile displayName is required.");
  if (!Array.isArray(profile.intensityVariants)) return { valid: false, errors: ["intensityVariants must be an array."] };
  if (profile.intensityVariants.length === 0) errors.push("At least one independently executable intensity is required.");
  const intensityIds = /* @__PURE__ */ new Set();
  const stepIds = /* @__PURE__ */ new Set();
  for (const intensity of profile.intensityVariants) {
    if (!intensity || typeof intensity !== "object") {
      errors.push("Each intensity variant must be an object.");
      continue;
    }
    if (!isStableId(intensity.id)) errors.push(`Intensity '${intensity.id}' must use a stable lowercase technical id.`);
    if (intensityIds.has(intensity.id)) errors.push(`Duplicate intensity id '${intensity.id}'.`);
    intensityIds.add(intensity.id);
    if (typeof intensity.label !== "string" || !intensity.label.trim()) errors.push(`Intensity '${intensity.id}' needs a display label.`);
    if (!Array.isArray(intensity.steps)) {
      errors.push(`Intensity '${intensity.id}' steps must be an array.`);
      continue;
    }
    if (intensity.steps.length === 0) errors.push(`Intensity '${intensity.id}' must define its own executable steps.`);
    for (const step of intensity.steps) {
      if (!step || typeof step !== "object") {
        errors.push(`Intensity '${intensity.id}' contains a malformed step.`);
        continue;
      }
      const qualifiedId = `${intensity.id}:${step.id}`;
      if (!isStableId(step.id)) errors.push(`Step '${qualifiedId}' must use a stable lowercase technical id.`);
      if (stepIds.has(qualifiedId)) errors.push(`Duplicate step id '${qualifiedId}'.`);
      stepIds.add(qualifiedId);
      if (typeof step.role !== "string" || !PROFILE_ROLES.has(step.role)) errors.push(`Step '${qualifiedId}' has an invalid role.`);
      if (typeof step.mandatory !== "boolean") errors.push(`Step '${qualifiedId}' mandatory must be a boolean.`);
      if (typeof step.instruction !== "string" || !step.instruction.trim()) errors.push(`Step '${qualifiedId}' needs an instruction.`);
      if (step.summary !== void 0 && (typeof step.summary !== "string" || !step.summary.trim() || step.summary.length > 300)) errors.push(`Step '${qualifiedId}' summary must be a non-empty string of at most 300 characters when present.`);
      validateStepSettings(step.settings, qualifiedId, errors);
      if (!Array.isArray(step.requiredCapabilities)) {
        errors.push(`Step '${qualifiedId}' requiredCapabilities must be an array.`);
      } else if (step.requiredCapabilities.some((capability) => typeof capability !== "string" || capability.length === 0)) {
        errors.push(`Step '${qualifiedId}' contains an invalid capability id.`);
      } else if (new Set(step.requiredCapabilities).size !== step.requiredCapabilities.length) {
        errors.push(`Step '${qualifiedId}' repeats a required capability.`);
      }
    }
  }
  if (!isStableId(profile.defaultIntensityId) || !intensityIds.has(profile.defaultIntensityId)) errors.push("defaultIntensityId must identify a declared intensity.");
  validateMetadata(profile.metadata, errors);
  if (errors.length > 0) return { valid: false, errors };
  return { valid: true, errors, packageHash: hashProfilePackage(profile) };
}
var MAX_SETTINGS = 20;
var MAX_SETTING_TEXT = 200;
function validateStepSettings(settings, qualifiedId, errors) {
  if (settings === void 0) return;
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
    errors.push(`Step '${qualifiedId}' settings must be an object when present.`);
    return;
  }
  const entries = Object.entries(settings);
  if (entries.length > MAX_SETTINGS) errors.push(`Step '${qualifiedId}' has more than ${MAX_SETTINGS} settings.`);
  for (const [key2, value] of entries) {
    if (!isStableId(key2)) errors.push(`Step '${qualifiedId}' setting '${key2}' must use a stable lowercase technical id.`);
    const ok = typeof value === "boolean" || typeof value === "number" && Number.isFinite(value) || typeof value === "string" && value.length > 0 && value.length <= MAX_SETTING_TEXT;
    if (!ok) errors.push(`Step '${qualifiedId}' setting '${key2}' must be a boolean, a finite number, or a string of 1 to ${MAX_SETTING_TEXT} characters.`);
  }
}
function isStableId(value) {
  return typeof value === "string" && STABLE_ID.test(value);
}
function validateMetadata(metadata, errors) {
  if (metadata === void 0) return;
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    errors.push("Profile metadata must be an object when present.");
    return;
  }
  for (const [key2, value] of Object.entries(metadata)) {
    if (key2 === "publisherId" || key2 === "description") {
      if (typeof value !== "string") errors.push(`Profile metadata '${key2}' must be a string.`);
    } else if (key2 === "sector") {
      if (!isStableId(value)) errors.push("Profile metadata 'sector' must be a stable lowercase technical id.");
    } else if (key2 === "summary") {
      if (typeof value !== "string" || !value.trim() || value.length > MAX_SUMMARY_LENGTH || /[\r\n]/.test(value)) {
        errors.push(`Profile metadata 'summary' must be one line of at most ${MAX_SUMMARY_LENGTH} characters.`);
      }
    } else if (key2 === "useCases" || key2 === "tags") {
      const limit = key2 === "useCases" ? MAX_USE_CASES : MAX_TAGS;
      if (!Array.isArray(value) || value.length > limit || value.some((item) => !isStableId(item) || item.length > MAX_ID_LIST_ITEM_LENGTH) || new Set(value).size !== value.length) {
        errors.push(`Profile metadata '${key2}' must be a list of at most ${limit} distinct stable lowercase ids (each at most ${MAX_ID_LIST_ITEM_LENGTH} characters).`);
      }
    } else if (key2 === "executionModes") {
      if (!Array.isArray(value) || value.length === 0 || value.some((mode) => !EXECUTION_MODES.includes(mode)) || new Set(value).size !== value.length) {
        errors.push(droppedModeError(value) ?? `Profile metadata 'executionModes' must be a non-empty list of distinct values from: ${EXECUTION_MODES.join(", ")}.`);
      }
    } else {
      errors.push(`Unknown Profile metadata field '${key2}'.`);
    }
  }
}
function hashProfilePackage(profile) {
  const digest = createHash6("sha256").update(canonicalizeJson(profile), "utf8").digest("hex");
  return `sha256:${digest}`;
}

// ../../packages/profiles/src/library.ts
import { existsSync as existsSync3 } from "node:fs";
import { readdir as readdir4, readFile as readFile18 } from "node:fs/promises";
import { homedir as homedir2 } from "node:os";
import { dirname as dirname7, join as join18, resolve as resolve6 } from "node:path";
import { fileURLToPath } from "node:url";

// ../../packages/profiles/src/profileV2.ts
import { createHash as createHash7 } from "node:crypto";
var PROFILE_SCHEMA_V2 = "notched.profile/2";
var BLOCK_MOMENTS = {
  triage: "prompt",
  context: "prompt",
  council: "prompt",
  "agent-guidance": "prompt",
  "supervisor-rules": "tool",
  "supervisor-model": "tool",
  "quick-check": "tool",
  checks: "stop",
  evaluator: "stop",
  guard: "stop",
  gate: "stop"
};
var BLOCK_TYPES = Object.keys(BLOCK_MOMENTS);
var MODEL_KINDS = ["fast", "balanced", "strong"];
var SUPERVISOR_RULE_IDS = ["notched-state", "skip-verification", "check-changed", "repeat-without-change", "test-disabled", "edit-churn"];
var PROBE_IDS = ["task-drift", "outside-task"];
var ESCALATION_RULE_IDS = [...SUPERVISOR_RULE_IDS, ...PROBE_IDS, "watch"];
var RULE_ACTIONS = ["off", "nudge", "block", "ask"];
var OFFICIAL_PUBLISHER = "notched";
var STABLE_ID2 = /^[a-z][a-z0-9._-]*$/;
var PROFILE_VERSION2 = /^\d+\.\d+$/;
var MODEL_ID = /^[a-z0-9][a-z0-9._:-]*(?:\/[a-z0-9][a-z0-9._:-]*)*$/i;
var SEALED_REF = /^[a-z0-9][a-z0-9._:/@-]*$/i;
var SHA256 = /^sha256:[0-9a-f]{64}$/;
var CHANGED_PATH = /^[A-Za-z0-9_.\-[\]]+$/;
var MAX_PROMPT_TEXT = 2e4;
var MAX_PROMPTS = 60;
var MAX_BLOCKS = 40;
var MAX_EDITIONS = 8;
var MAX_MEMBERS = 7;
var MAX_STEPS_PER_MOMENT = 12;
var MAX_BLOCK_SUMMARY = 300;
var MAX_TODOS = 20;
var MAX_ATTEMPTS = 20;
function isProfilePackageV2(value) {
  return isRecord2(value) && value.schemaVersion === PROFILE_SCHEMA_V2;
}
function validateProfilePackageV2(value) {
  if (!isRecord2(value)) return { valid: false, errors: ["Profile package must be a JSON object."] };
  const errors = [];
  onlyKeys(value, ["schemaVersion", "id", "version", "displayName", "metadata", "prompts", "blocks", "editions", "defaultEditionId", "budgets", "variantOf"], "Profile package", errors);
  if (value.schemaVersion !== PROFILE_SCHEMA_V2) errors.push(`schemaVersion must be '${PROFILE_SCHEMA_V2}'.`);
  if (!isStableId2(value.id)) errors.push("Profile id must be a stable lowercase technical id.");
  if (typeof value.version !== "string" || !PROFILE_VERSION2.test(value.version)) errors.push("Profile version must use MAJOR.MINOR, for example 1.0.");
  if (typeof value.displayName !== "string" || !value.displayName.trim() || value.displayName.length > 80) errors.push("Profile displayName must be 1 to 80 characters.");
  validateMetadataV2(value.metadata, errors);
  const official = isRecord2(value.metadata) && value.metadata.publisherId === OFFICIAL_PUBLISHER;
  const prompts = validatePrompts(value.prompts, official, errors);
  const blocks = validateBlocks(value.blocks, prompts, official, errors);
  for (const id of unusedPrompts(value.prompts, value.blocks)) errors.push(`Prompt '${id}' is not used by any block. Remove it, or use it.`);
  const editionIds = validateEditions(value.editions, blocks, errors);
  if (!isStableId2(value.defaultEditionId) || !editionIds.has(value.defaultEditionId)) errors.push("defaultEditionId must name a declared edition.");
  validateBudgets(value.budgets, errors, "budgets");
  validateVariantOf(value.variantOf, errors);
  if (errors.length > 0) return { valid: false, errors };
  return { valid: true, errors, packageHash: hashProfilePackageV2(value) };
}
function hashProfilePackageV2(profile) {
  return `sha256:${createHash7("sha256").update(canonicalizeJson(profile), "utf8").digest("hex")}`;
}
function validateMetadataV2(metadata, errors) {
  if (metadata === void 0) return;
  if (!isRecord2(metadata)) {
    errors.push("Profile metadata must be an object when present.");
    return;
  }
  for (const [key2, value] of Object.entries(metadata)) {
    if (key2 === "publisherId") {
      if (!isStableId2(value)) errors.push("Profile metadata 'publisherId' must be a stable lowercase technical id.");
    } else if (key2 === "description") {
      if (typeof value !== "string" || value.length > 2e3) errors.push("Profile metadata 'description' must be a string of at most 2000 characters.");
    } else if (key2 === "sector") {
      if (!isStableId2(value)) errors.push("Profile metadata 'sector' must be a stable lowercase technical id.");
    } else if (key2 === "summary") {
      if (typeof value !== "string" || !value.trim() || value.length > MAX_SUMMARY_LENGTH || /[\r\n]/.test(value)) errors.push(`Profile metadata 'summary' must be one line of at most ${MAX_SUMMARY_LENGTH} characters.`);
    } else if (key2 === "useCases" || key2 === "tags") {
      const limit = key2 === "useCases" ? MAX_USE_CASES : MAX_TAGS;
      if (!Array.isArray(value) || value.length > limit || value.some((item) => !isStableId2(item) || item.length > 32) || new Set(value).size !== value.length) {
        errors.push(`Profile metadata '${key2}' must be a list of at most ${limit} distinct stable lowercase ids.`);
      }
    } else if (key2 === "executionModes") {
      if (!Array.isArray(value) || value.length === 0 || value.some((mode) => !EXECUTION_MODES.includes(mode)) || new Set(value).size !== value.length) {
        errors.push(droppedModeError(value) ?? `Profile metadata 'executionModes' must be a non-empty list of distinct values from: ${EXECUTION_MODES.join(", ")}.`);
      }
    } else {
      errors.push(`Unknown Profile metadata field '${key2}'.`);
    }
  }
}
function validatePrompts(prompts, official, errors) {
  const ids = /* @__PURE__ */ new Set();
  if (prompts === void 0) return ids;
  if (!isRecord2(prompts)) {
    errors.push("prompts must be an object of named prompts.");
    return ids;
  }
  const entries = Object.entries(prompts);
  if (entries.length > MAX_PROMPTS) errors.push(`A Profile may define at most ${MAX_PROMPTS} prompts.`);
  for (const [id, prompt] of entries) {
    const label = `Prompt '${id}'`;
    if (!isStableId2(id)) errors.push(`${label} must use a stable lowercase technical id.`);
    ids.add(id);
    if (!isRecord2(prompt)) {
      errors.push(`${label} must be { text } or { sealed }.`);
      continue;
    }
    if ("text" in prompt) {
      onlyKeys(prompt, ["text"], label, errors);
      if (typeof prompt.text !== "string" || !prompt.text.trim() || prompt.text.length > MAX_PROMPT_TEXT) errors.push(`${label} text must be 1 to ${MAX_PROMPT_TEXT} characters.`);
    } else if ("sealed" in prompt) {
      onlyKeys(prompt, ["sealed"], label, errors);
      if (!official) errors.push(`${label} is sealed, but only Notched's Official Profiles may seal prompts; open Profiles carry their prompts openly.`);
      const sealed = prompt.sealed;
      if (!isRecord2(sealed)) {
        errors.push(`${label} sealed must be { ref, sha256 }.`);
        continue;
      }
      onlyKeys(sealed, ["ref", "sha256"], `${label} sealed`, errors);
      if (typeof sealed.ref !== "string" || !SEALED_REF.test(sealed.ref) || sealed.ref.length > 200) errors.push(`${label} sealed ref must be a reference of at most 200 characters.`);
      if (typeof sealed.sha256 !== "string" || !SHA256.test(sealed.sha256)) errors.push(`${label} sealed sha256 must be 'sha256:' followed by 64 lowercase hex characters.`);
    } else {
      errors.push(`${label} must be { text } or { sealed }.`);
    }
  }
  return ids;
}
function validateModel(model, label, official, errors) {
  if (typeof model === "string") {
    if (!MODEL_KINDS.includes(model)) errors.push(`${label} model must be one of ${MODEL_KINDS.join(", ")}.`);
    return;
  }
  if (!isRecord2(model)) {
    errors.push(`${label} model must be a kind (${MODEL_KINDS.join(", ")}) or { kind, prefer } or { kind, pinned }.`);
    return;
  }
  onlyKeys(model, ["kind", "prefer", "pinned"], `${label} model`, errors);
  if (!MODEL_KINDS.includes(model.kind)) errors.push(`${label} model kind must be one of ${MODEL_KINDS.join(", ")}.`);
  if (model.prefer !== void 0 && model.pinned !== void 0) errors.push(`${label} model may prefer or pin a model, not both.`);
  for (const key2 of ["prefer", "pinned"]) {
    const id = model[key2];
    if (id !== void 0 && (typeof id !== "string" || !MODEL_ID.test(id) || id.length > 120)) errors.push(`${label} model ${key2} must be a provider model id.`);
  }
  if (model.pinned !== void 0 && !official) errors.push(`${label} pins a model, but only Notched's Official Profiles may pin models; use { kind, prefer } instead.`);
}
function validatePromptRef(ref, label, prompts, errors) {
  if (!isStableId2(ref)) errors.push(`${label} prompt must name a prompt id.`);
  else if (!prompts.has(ref)) errors.push(`${label} uses prompt '${ref}', which the package does not define.`);
}
function validateSummary(block, label, errors) {
  if (block.summary !== void 0 && (typeof block.summary !== "string" || !block.summary.trim() || block.summary.length > MAX_BLOCK_SUMMARY)) errors.push(`${label} summary must be 1 to ${MAX_BLOCK_SUMMARY} characters.`);
}
function validateBlocks(blocks, prompts, official, errors) {
  const types = /* @__PURE__ */ new Map();
  if (!isRecord2(blocks)) {
    errors.push("blocks must be an object of named blocks.");
    return types;
  }
  const entries = Object.entries(blocks);
  if (entries.length === 0) errors.push("A Profile needs at least one block.");
  if (entries.length > MAX_BLOCKS) errors.push(`A Profile may define at most ${MAX_BLOCKS} blocks.`);
  for (const [id, block] of entries) {
    const label = `Block '${id}'`;
    if (!isStableId2(id)) errors.push(`${label} must use a stable lowercase technical id.`);
    if (!isRecord2(block)) {
      errors.push(`${label} must be an object.`);
      continue;
    }
    const type = block.type;
    if (typeof type !== "string" || !BLOCK_TYPES.includes(type)) {
      errors.push(`${label} has unknown type '${String(type)}'. Known types: ${BLOCK_TYPES.join(", ")}.`);
      continue;
    }
    types.set(id, type);
    validateSummary(block, label, errors);
    const settings = block.settings;
    if (settings !== void 0) validateBlockSettings(type, settings, label, errors);
    switch (type) {
      case "triage":
        onlyKeys(block, ["type", "summary", "prompt", "model", "settings"], label, errors);
        if (block.prompt !== void 0) validatePromptRef(block.prompt, label, prompts, errors);
        if (block.model !== void 0) validateModel(block.model, label, official, errors);
        break;
      case "context":
        onlyKeys(block, ["type", "summary", "settings"], label, errors);
        break;
      case "council": {
        onlyKeys(block, ["type", "summary", "members", "judge", "settings"], label, errors);
        if (!Array.isArray(block.members) || block.members.length === 0 || block.members.length > MAX_MEMBERS) {
          errors.push(`${label} members must list 1 to ${MAX_MEMBERS} members.`);
        } else {
          const personas = /* @__PURE__ */ new Set();
          block.members.forEach((member, index) => {
            const memberLabel = `${label} member ${index + 1}`;
            if (!isRecord2(member)) {
              errors.push(`${memberLabel} must be { persona, prompt, model }.`);
              return;
            }
            onlyKeys(member, ["persona", "prompt", "model"], memberLabel, errors);
            if (!isStableId2(member.persona)) errors.push(`${memberLabel} persona must be a stable lowercase id.`);
            else if (personas.has(member.persona)) errors.push(`${label} has persona '${member.persona}' twice.`);
            else personas.add(member.persona);
            validatePromptRef(member.prompt, memberLabel, prompts, errors);
            validateModel(member.model, memberLabel, official, errors);
          });
        }
        if (block.judge !== void 0) {
          if (!isRecord2(block.judge)) errors.push(`${label} judge must be { prompt, model }.`);
          else {
            onlyKeys(block.judge, ["prompt", "model"], `${label} judge`, errors);
            validatePromptRef(block.judge.prompt, `${label} judge`, prompts, errors);
            validateModel(block.judge.model, `${label} judge`, official, errors);
          }
        }
        break;
      }
      case "agent-guidance":
        onlyKeys(block, ["type", "summary", "prompt"], label, errors);
        validatePromptRef(block.prompt, label, prompts, errors);
        break;
      case "supervisor-rules":
        onlyKeys(block, ["type", "summary", "rules"], label, errors);
        if (!isRecord2(block.rules) || Object.keys(block.rules).length === 0) errors.push(`${label} rules must set at least one rule.`);
        else for (const [ruleId, setting] of Object.entries(block.rules)) validateRule(ruleId, setting, label, errors);
        break;
      case "supervisor-model":
        onlyKeys(block, ["type", "summary", "prompt", "model", "settings"], label, errors);
        validatePromptRef(block.prompt, label, prompts, errors);
        validateModel(block.model, label, official, errors);
        break;
      case "quick-check":
        onlyKeys(block, ["type", "summary", "model", "settings"], label, errors);
        validateModel(block.model, label, official, errors);
        break;
      case "checks":
        onlyKeys(block, ["type", "summary", "settings"], label, errors);
        break;
      case "evaluator":
        onlyKeys(block, ["type", "summary", "prompt", "model", "settings"], label, errors);
        validatePromptRef(block.prompt, label, prompts, errors);
        validateModel(block.model, label, official, errors);
        break;
      case "guard":
        onlyKeys(block, ["type", "summary", "checks", "settings"], label, errors);
        if (!Array.isArray(block.checks) || block.checks.length === 0 || block.checks.length > 12) {
          errors.push(`${label} checks must list 1 to 12 guard checks.`);
        } else {
          const seen = /* @__PURE__ */ new Set();
          for (const check of block.checks) {
            if (typeof check !== "string" || !parseGuardCheck(check)) errors.push(`${label} has an unknown guard check '${String(check)}'. Use: ${GUARD_CHECK_WORDS}.`);
            else if (seen.has(check)) errors.push(`${label} lists guard check '${check}' twice.`);
            else seen.add(check);
          }
        }
        break;
      case "gate":
        onlyKeys(block, ["type", "summary"], label, errors);
        break;
    }
  }
  return types;
}
function validateBlockSettings(type, settings, label, errors) {
  if (!isRecord2(settings)) {
    errors.push(`${label} settings must be an object.`);
    return;
  }
  const where = `${label} settings`;
  switch (type) {
    case "triage":
      onlyKeys(settings, ["threshold"], where, errors);
      if (settings.threshold !== void 0 && !inRange(settings.threshold, 0, 1)) errors.push(`${label} threshold must be a number from 0 to 1.`);
      return;
    case "context":
      onlyKeys(settings, ["conversationMessages", "shorten", "sessionRecord", "projectNotes"], where, errors);
      if (settings.conversationMessages !== void 0 && !isInteger(settings.conversationMessages, 0, 50)) errors.push(`${label} conversationMessages must be a whole number from 0 to 50.`);
      for (const key2 of ["shorten", "sessionRecord", "projectNotes"]) if (settings[key2] !== void 0 && typeof settings[key2] !== "boolean") errors.push(`${label} ${key2} must be true or false.`);
      return;
    case "council":
      onlyKeys(settings, ["requirements", "maxTodos"], where, errors);
      if (settings.requirements !== void 0 && settings.requirements !== "required" && settings.requirements !== "guidance") errors.push(`${label} requirements must be 'required' or 'guidance'.`);
      if (settings.maxTodos !== void 0 && !isInteger(settings.maxTodos, 1, MAX_TODOS)) errors.push(`${label} maxTodos must be a whole number from 1 to ${MAX_TODOS}.`);
      return;
    case "supervisor-model": {
      onlyKeys(settings, ["escalateOn", "steer", "preventive", "canStop", "maxLooks"], where, errors);
      const on = settings.escalateOn;
      if (on !== void 0 && (!Array.isArray(on) || on.length === 0 || on.some((rule) => !ESCALATION_RULE_IDS.includes(rule)) || new Set(on).size !== on.length)) {
        errors.push(`${label} escalateOn must list distinct rule ids from: ${ESCALATION_RULE_IDS.join(", ")}.`);
      }
      for (const key2 of ["steer", "preventive", "canStop"]) if (settings[key2] !== void 0 && typeof settings[key2] !== "boolean") errors.push(`${label} ${key2} must be true or false.`);
      if (settings.maxLooks !== void 0 && !isInteger(settings.maxLooks, 1, 8)) errors.push(`${label} maxLooks must be a whole number from 1 to 8.`);
      if (settings.steer !== true && (settings.preventive !== void 0 || settings.canStop !== void 0 || settings.maxLooks !== void 0)) errors.push(`${label} preventive, canStop and maxLooks apply only with steer: true.`);
      return;
    }
    case "quick-check": {
      onlyKeys(settings, ["jev", "probes", "screenClaims"], where, errors);
      for (const key2 of ["jev", "screenClaims"]) if (settings[key2] !== void 0 && typeof settings[key2] !== "boolean") errors.push(`${label} ${key2} must be true or false.`);
      const probes = settings.probes;
      if (probes !== void 0 && (!Array.isArray(probes) || probes.some((id) => !PROBE_IDS.includes(id)) || new Set(probes).size !== probes.length)) {
        errors.push(`${label} probes must list distinct probes from: ${PROBE_IDS.join(", ")} (an empty list asks none while the agent works).`);
      }
      return;
    }
    case "checks": {
      onlyKeys(settings, ["required"], where, errors);
      const required = settings.required;
      if (required !== void 0 && (!Array.isArray(required) || required.length === 0 || required.length > 20 || required.some((id) => !isStableId2(id)) || new Set(required).size !== required.length)) {
        errors.push(`${label} required must list 1 to 20 distinct check ids.`);
      }
      return;
    }
    case "evaluator":
      onlyKeys(settings, ["blocks"], where, errors);
      if (settings.blocks !== void 0 && !["never", "fail", "unknown"].includes(settings.blocks)) errors.push(`${label} blocks must be 'never', 'fail', or 'unknown'.`);
      return;
    case "guard":
      onlyKeys(settings, ["blocks"], where, errors);
      if (settings.blocks !== void 0 && settings.blocks !== "never" && settings.blocks !== "fail") errors.push(`${label} blocks must be 'never' or 'fail'.`);
      return;
    default:
      errors.push(`${label}: a ${type} block has no settings.`);
  }
}
function unusedPrompts(prompts, blocks) {
  if (!isRecord2(prompts) || !isRecord2(blocks)) return [];
  const used = /* @__PURE__ */ new Set();
  for (const block of Object.values(blocks)) {
    if (!isRecord2(block)) continue;
    if (typeof block.prompt === "string") used.add(block.prompt);
    if (Array.isArray(block.members)) {
      for (const member of block.members) if (isRecord2(member) && typeof member.prompt === "string") used.add(member.prompt);
    }
    if (isRecord2(block.judge) && typeof block.judge.prompt === "string") used.add(block.judge.prompt);
  }
  return Object.keys(prompts).filter((id) => !used.has(id));
}
function validateRule(ruleId, setting, label, errors) {
  const ruleLabel = `${label} rule '${ruleId}'`;
  if (!SUPERVISOR_RULE_IDS.includes(ruleId)) {
    errors.push(`${label} sets unknown rule '${ruleId}'. Known rules: ${SUPERVISOR_RULE_IDS.join(", ")}.`);
    return;
  }
  const actions = RULE_ACTIONS;
  if (typeof setting === "string") {
    if (!actions.includes(setting)) errors.push(`${ruleLabel} must be off, nudge, block, or ask.`);
    return;
  }
  if (!isRecord2(setting)) {
    errors.push(`${ruleLabel} must be off, nudge, block, ask, or { action, limit }.`);
    return;
  }
  onlyKeys(setting, ["action", "limit"], ruleLabel, errors);
  if (setting.action !== void 0 && !actions.includes(setting.action)) errors.push(`${ruleLabel} action must be off, nudge, block, or ask.`);
  if (setting.limit !== void 0 && !isInteger(setting.limit, 1, 50)) errors.push(`${ruleLabel} limit must be a whole number from 1 to 50.`);
  if (setting.action === void 0 && setting.limit === void 0) errors.push(`${ruleLabel} must set an action or a limit.`);
}
function validateEditions(editions, blocks, errors) {
  const ids = /* @__PURE__ */ new Set();
  if (!Array.isArray(editions) || editions.length === 0 || editions.length > MAX_EDITIONS) {
    errors.push(`editions must list 1 to ${MAX_EDITIONS} editions.`);
    return ids;
  }
  for (const edition of editions) {
    if (!isRecord2(edition)) {
      errors.push("Each edition must be an object.");
      continue;
    }
    const label = `Edition '${String(edition.id)}'`;
    onlyKeys(edition, ["id", "label", "summary", "onPrompt", "onTool", "onStop", "budgets"], label, errors);
    validateBudgets(edition.budgets, errors, `${label} budgets`);
    if (!isStableId2(edition.id)) errors.push(`${label} must use a stable lowercase technical id.`);
    else if (ids.has(edition.id)) errors.push(`Duplicate edition id '${edition.id}'.`);
    else ids.add(edition.id);
    if (typeof edition.label !== "string" || !edition.label.trim() || edition.label.length > 40) errors.push(`${label} needs a display label of at most 40 characters.`);
    if (edition.summary !== void 0 && (typeof edition.summary !== "string" || !edition.summary.trim() || edition.summary.length > MAX_BLOCK_SUMMARY)) errors.push(`${label} summary must be 1 to ${MAX_BLOCK_SUMMARY} characters.`);
    const seen = { prompt: [], tool: [], stop: [] };
    let total = 0;
    for (const [key2, moment] of [["onPrompt", "prompt"], ["onTool", "tool"], ["onStop", "stop"]]) {
      const steps = edition[key2];
      if (!Array.isArray(steps)) {
        errors.push(`${label} ${key2} must be a list (it may be empty).`);
        continue;
      }
      if (steps.length > MAX_STEPS_PER_MOMENT) errors.push(`${label} ${key2} may list at most ${MAX_STEPS_PER_MOMENT} blocks.`);
      total += steps.length;
      const used = /* @__PURE__ */ new Set();
      steps.forEach((step, index) => {
        const stepLabel = `${label} ${key2}[${index}]`;
        const parsed = parseStep(step);
        if (!parsed) {
          errors.push(`${stepLabel} must be a block id or { block, when?, settings? }.`);
          return;
        }
        if (isRecord2(step)) onlyKeys(step, ["block", "when", "settings"], stepLabel, errors);
        const type = blocks.get(parsed.block);
        if (!type) {
          errors.push(`${stepLabel} names block '${parsed.block}', which the package does not define.`);
          return;
        }
        if (used.has(parsed.block)) errors.push(`${label} lists block '${parsed.block}' twice in ${key2}.`);
        used.add(parsed.block);
        if (BLOCK_MOMENTS[type] !== moment) errors.push(`${stepLabel}: block '${parsed.block}' (${type}) runs at the ${BLOCK_MOMENTS[type]} moment, not ${moment}.`);
        if (parsed.settings !== void 0) validateBlockSettings(type, parsed.settings, `${stepLabel} (block '${parsed.block}')`, errors);
        if (parsed.when !== void 0) {
          if (type === "gate") errors.push(`${stepLabel}: the gate always runs; it cannot have a condition.`);
          const condition = parseCondition(parsed.when);
          if (!condition) errors.push(`${stepLabel} has an unknown condition '${parsed.when}'. Use: triage.changeRequested, checks.passed, checks.failed, attempt < N, supervisor.flagged(<rule>), files.changed(<glob>).`);
          else {
            if (condition.kind === "triage.changeRequested" && !seen.prompt.includes("triage")) errors.push(`${stepLabel}: 'triage.changeRequested' needs a triage block earlier in onPrompt.`);
            if ((condition.kind === "checks.passed" || condition.kind === "checks.failed") && !(moment === "stop" && seen.stop.includes("checks"))) errors.push(`${stepLabel}: '${condition.kind}' needs a checks block earlier in onStop.`);
            if (condition.kind === "supervisor.flagged" && moment === "prompt") errors.push(`${stepLabel}: 'supervisor.flagged' is only known on tool or stop.`);
          }
        }
        seen[moment].push(type);
      });
      if (moment === "stop") {
        const gateIndex = steps.findIndex((step) => {
          const parsed = parseStep(step);
          return parsed !== void 0 && blocks.get(parsed.block) === "gate";
        });
        if (gateIndex !== -1 && gateIndex !== steps.length - 1) errors.push(`${label}: the gate must be the last block in onStop.`);
        if (steps.length > 0 && gateIndex === -1) errors.push(`${label}: onStop must end with a gate block, which decides the verdict.`);
      }
    }
    if (total === 0) errors.push(`${label} runs no blocks.`);
  }
  return ids;
}
function validateBudgets(budgets, errors, label) {
  if (budgets === void 0) return;
  if (!isRecord2(budgets)) {
    errors.push(`${label} must be an object.`);
    return;
  }
  onlyKeys(budgets, ["perPrompt", "perStop"], label, errors);
  for (const key2 of ["perPrompt", "perStop"]) {
    const budget = budgets[key2];
    if (budget === void 0) continue;
    if (!isRecord2(budget)) {
      errors.push(`${label} ${key2} must be an object.`);
      continue;
    }
    onlyKeys(budget, ["maxTokens", "maxSeconds", "maxCostUsd"], `${label} ${key2}`, errors);
    if (budget.maxTokens !== void 0 && !isInteger(budget.maxTokens, 1, 1e6)) errors.push(`${label} ${key2} maxTokens must be a whole number from 1 to 1000000.`);
    if (budget.maxSeconds !== void 0 && !inRange(budget.maxSeconds, 1, 600)) errors.push(`${label} ${key2} maxSeconds must be from 1 to 600.`);
    if (budget.maxCostUsd !== void 0 && !inRange(budget.maxCostUsd, 0, 100)) errors.push(`${label} ${key2} maxCostUsd must be from 0 to 100.`);
  }
}
function validateVariantOf(variantOf, errors) {
  if (variantOf === void 0) return;
  if (!isRecord2(variantOf)) {
    errors.push("variantOf must be { id, version, changed }.");
    return;
  }
  onlyKeys(variantOf, ["id", "version", "changed"], "variantOf", errors);
  if (!isStableId2(variantOf.id)) errors.push("variantOf id must be a stable lowercase technical id.");
  if (typeof variantOf.version !== "string" || !PROFILE_VERSION2.test(variantOf.version)) errors.push("variantOf version must use MAJOR.MINOR.");
  const changed = variantOf.changed;
  if (!Array.isArray(changed) || changed.length === 0 || changed.length > 20 || changed.some((path) => typeof path !== "string" || !CHANGED_PATH.test(path) || path.length > 120)) {
    errors.push("variantOf changed must list 1 to 20 package paths, such as blocks.plan.members.");
  }
}
function parseStep(step) {
  if (typeof step === "string") return isStableId2(step) ? { block: step } : void 0;
  if (!isRecord2(step) || !isStableId2(step.block)) return void 0;
  if (step.when !== void 0 && typeof step.when !== "string") return void 0;
  if (step.settings !== void 0 && !isRecord2(step.settings)) return void 0;
  if (step.when === void 0 && step.settings === void 0) return void 0;
  return { block: step.block, ...typeof step.when === "string" ? { when: step.when } : {}, ...isRecord2(step.settings) ? { settings: step.settings } : {} };
}
function usableGlob(glob) {
  return !glob.includes("..") && !glob.includes("\\") && !glob.startsWith("./") && !glob.startsWith("/");
}
var GUARD_CHECK_WORDS = "dependencies-unchanged, tests-not-removed, files-unchanged(<glob>), no-new-files(<glob>)";
function parseGuardCheck(text4) {
  const value = text4.trim();
  if (value === "dependencies-unchanged") return { kind: "dependencies-unchanged" };
  if (value === "tests-not-removed") return { kind: "tests-not-removed" };
  const globbed = /^(files-unchanged|no-new-files)\(([^()\s]{1,200})\)$/.exec(value);
  if (globbed && usableGlob(globbed[2])) return { kind: globbed[1], glob: globbed[2] };
  return void 0;
}
function parseCondition(text4) {
  const value = text4.trim();
  if (value === "triage.changeRequested") return { kind: "triage.changeRequested" };
  if (value === "checks.passed") return { kind: "checks.passed" };
  if (value === "checks.failed") return { kind: "checks.failed" };
  const attempt = /^attempt\s*<\s*(\d+)$/.exec(value);
  if (attempt) {
    const limit = Number(attempt[1]);
    return limit >= 1 && limit <= MAX_ATTEMPTS ? { kind: "attempt-below", limit } : void 0;
  }
  const flagged = /^supervisor\.flagged\(([a-z-]+)\)$/.exec(value);
  if (flagged) return SUPERVISOR_RULE_IDS.includes(flagged[1]) ? { kind: "supervisor.flagged", rule: flagged[1] } : void 0;
  const files = /^files\.changed\(([^()\s]{1,200})\)$/.exec(value);
  if (files && usableGlob(files[1])) return { kind: "files.changed", glob: files[1] };
  return void 0;
}
function onlyKeys(record6, allowed, label, errors) {
  for (const key2 of Object.keys(record6)) if (!allowed.includes(key2)) errors.push(`${label} has unknown field '${key2}'.`);
}
function isRecord2(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isStableId2(value) {
  return typeof value === "string" && STABLE_ID2.test(value) && value.length <= 64;
}
function isInteger(value, min, max) {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}
function inRange(value, min, max) {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
}

// ../../packages/profiles/src/flow.ts
var MOMENTS = [
  ["onPrompt", "prompt"],
  ["onTool", "tool"],
  ["onStop", "stop"]
];
function compileEdition(profile, editionId2) {
  const edition = profile.editions.find((item) => item.id === editionId2);
  if (!edition) throw new Error(`Profile '${profile.id}@${profile.version}' has no edition '${editionId2}'.`);
  const nodes = [];
  for (const [key2, moment] of MOMENTS) {
    edition[key2].forEach((step, index) => {
      const parsed = parseStep(step);
      if (!parsed) throw new Error(`Edition '${editionId2}' ${key2}[${index}] is not a block reference.`);
      const block = profile.blocks[parsed.block];
      if (!block) throw new Error(`Edition '${editionId2}' names undefined block '${parsed.block}'.`);
      if (BLOCK_MOMENTS[block.type] !== moment) throw new Error(`Block '${parsed.block}' cannot run at the ${moment} moment.`);
      const when = parsed.when === void 0 ? void 0 : parseCondition(parsed.when);
      if (parsed.when !== void 0 && !when) throw new Error(`Unknown condition '${parsed.when}'.`);
      nodes.push(nodeFromBlock(profile, parsed.block, block, moment, index, when, parsed.settings));
    });
  }
  const budgets = mergeBudgets(profile.budgets, edition.budgets);
  return withEdges({ format: "notched.profile/2", profileId: profile.id, version: profile.version, editionId: editionId2, nodes, edges: [], entry: {}, ...budgets ? { budgets } : {} });
}
function mergeBudgets(base, edition) {
  if (!base && !edition) return void 0;
  const merged = {};
  for (const key2 of ["perPrompt", "perStop"]) {
    const value = { ...base?.[key2] ?? {}, ...edition?.[key2] ?? {} };
    if (Object.keys(value).length > 0) merged[key2] = value;
  }
  return merged;
}
function nodeFromBlock(profile, blockId, block, moment, index, when, override) {
  const own = "settings" in block && block.settings ? structuredClone(block.settings) : {};
  const node = {
    id: `${moment}.${index}.${blockId}`,
    moment,
    blockId,
    type: block.type,
    mandatory: true,
    // Per-edition settings override the block's own, key by key, for this edition only.
    settings: { ...own, ...override ? structuredClone(override) : {} },
    ...when ? { when } : {},
    ...block.summary ? { summary: block.summary } : {}
  };
  if ("prompt" in block && block.prompt) node.prompt = resolvePrompt(profile, block.prompt);
  if ("model" in block && block.model) node.model = modelChoice(block.model);
  if (block.type === "council") {
    node.members = block.members.map((member) => ({ persona: member.persona, prompt: resolvePrompt(profile, member.prompt), model: modelChoice(member.model) }));
    if (block.judge) node.judge = { prompt: resolvePrompt(profile, block.judge.prompt), model: modelChoice(block.judge.model) };
  }
  if (block.type === "guard") node.guards = block.checks.map((check) => parseGuardCheck(check)).filter(Boolean);
  if (block.type === "supervisor-rules") {
    node.rules = {};
    for (const [rule, setting] of Object.entries(block.rules)) {
      node.rules[rule] = typeof setting === "string" ? { action: setting } : { ...setting };
    }
  }
  return node;
}
function resolvePrompt(profile, id) {
  const prompt = profile.prompts?.[id];
  if (!prompt) throw new Error(`Undefined prompt '${id}'.`);
  return "text" in prompt ? { id, text: prompt.text } : { id, sealed: { ...prompt.sealed } };
}
function modelChoice(spec) {
  if (typeof spec === "string") return { kind: spec };
  if ("pinned" in spec) return { kind: spec.kind, pinned: spec.pinned };
  return { kind: spec.kind, ...spec.prefer ? { prefer: spec.prefer } : {} };
}
function compileV1Intensity(profile, intensityId) {
  const intensity = profile.intensityVariants.find((item) => item.id === intensityId);
  if (!intensity) throw new Error(`Profile '${profile.id}@${profile.version}' has no intensity '${intensityId}'.`);
  const byMoment = { prompt: [], tool: [], stop: [] };
  let finalReview;
  let gate = false;
  for (const step of intensity.steps) {
    const base = { blockId: step.id, mandatory: step.mandatory, ...step.summary ? { summary: step.summary } : {} };
    switch (step.role) {
      case "builder":
        break;
      case "council": {
        const mode = step.settings?.requirements;
        byMoment.prompt.push({ ...base, moment: "prompt", type: "council", builtin: "council-config", settings: { requirements: mode === "advisory" ? "guidance" : "required" } });
        break;
      }
      case "supervisor":
        if (step.settings?.review === "final") {
          const kind = step.settings?.model;
          const prefer = step.settings?.prefer;
          finalReview = {
            ...base,
            moment: "stop",
            type: "evaluator",
            builtin: "claims-review",
            settings: { blocks: step.settings?.block === "unverified" ? "unknown" : "fail" },
            ...typeof kind === "string" && MODEL_KINDS.includes(kind) ? { model: { kind, ...typeof prefer === "string" ? { prefer } : {} } } : {}
          };
        } else {
          byMoment.tool.push({ ...base, moment: "tool", type: "supervisor-rules", builtin: "supervisor-default-rules", settings: {} });
        }
        break;
      case "gate":
        gate = true;
        break;
      default:
        byMoment[step.role === "jev" ? "prompt" : "stop"].push({ ...base, moment: step.role === "jev" ? "prompt" : "stop", type: "unsupported", role: step.role, settings: {} });
    }
  }
  if (gate) byMoment.stop.unshift({ blockId: "project-checks", mandatory: true, moment: "stop", type: "checks", builtin: "project-checks", settings: {} });
  if (finalReview) byMoment.stop.push(finalReview);
  if (gate) byMoment.stop.push({ blockId: "gate", mandatory: true, moment: "stop", type: "gate", settings: {} });
  const nodes = [];
  for (const moment of ["prompt", "tool", "stop"]) {
    byMoment[moment].forEach((node, index) => nodes.push({ ...node, id: `${moment}.${index}.${node.blockId}` }));
  }
  return withEdges({ format: "notched.profile/1", profileId: profile.id, version: profile.version, editionId: intensityId, nodes, edges: [], entry: {} });
}
function compileProfileEdition(profile, editionId2) {
  return profile.schemaVersion === "notched.profile/2" ? compileEdition(profile, editionId2) : compileV1Intensity(profile, editionId2);
}
function withEdges(graph) {
  for (const moment of ["prompt", "tool", "stop"]) {
    const chain = graph.nodes.filter((node) => node.moment === moment);
    if (chain[0]) graph.entry[moment] = chain[0].id;
    for (let index = 1; index < chain.length; index += 1) graph.edges.push({ from: chain[index - 1].id, to: chain[index].id });
  }
  return graph;
}

// ../../packages/profiles/src/library.ts
var BUILT_IN_LIBRARY_DIR = builtInLibraryDir();
function builtInLibraryDir() {
  const here = fileURLToPath(import.meta.url);
  if (here.replaceAll("\\", "/").includes("/packages/profiles/")) return fileURLToPath(new URL("../library/", import.meta.url));
  const nextToBundle = join18(dirname7(here), "library-builtin");
  return existsSync3(nextToBundle) ? nextToBundle : fileURLToPath(new URL("../library/", import.meta.url));
}
var DEFAULT_LIBRARY_DIR = join18(homedir2(), ".notched", "library");
var MAX_PACKAGE_BYTES = 512 * 1024;
async function listLibrary(options = {}) {
  const listing = { entries: [], v2Entries: [], all: [], invalid: [] };
  await collect(options.builtInDir ?? BUILT_IN_LIBRARY_DIR, "built-in", listing);
  await collect(join18(options.builtInDir ?? BUILT_IN_LIBRARY_DIR, "retired"), "built-in", listing, true);
  await collect(options.libraryDir ?? join18(notchedHome(), "library"), "installed", listing);
  const seen = /* @__PURE__ */ new Map();
  for (const entry of [...listing.entries, ...listing.v2Entries]) {
    const key2 = `${entry.profileId}@${entry.version}`;
    const existing = seen.get(key2);
    if (!existing) seen.set(key2, entry);
    else if (existing.packageHash !== entry.packageHash) {
      listing.invalid.push({ path: `${entry.source}:${key2}`, errors: [`${key2} is already provided by the ${existing.source} library with different contents; published versions are immutable.`] });
    }
  }
  listing.all = [...seen.values()].sort((a, b) => a.source === b.source ? a.displayName.localeCompare(b.displayName) : a.source === "built-in" ? -1 : 1);
  listing.entries = listing.all.filter((entry) => entry.format !== "notched.profile/2");
  listing.v2Entries = listing.all.filter((entry) => entry.format === "notched.profile/2");
  return listing;
}
async function collect(dir, source, listing, retired = false) {
  let names;
  try {
    names = (await readdir4(dir)).filter((name) => name.endsWith(".json")).sort();
  } catch (error) {
    if (error.code === "ENOENT") return;
    listing.invalid.push({ path: dir, errors: [`The ${source} library folder could not be read.`] });
    return;
  }
  for (const name of names) {
    const path = join18(dir, name);
    let value;
    try {
      const bytes = await readFile18(path);
      if (bytes.length > MAX_PACKAGE_BYTES) throw new Error(`larger than ${MAX_PACKAGE_BYTES} bytes`);
      value = JSON.parse(bytes.toString("utf8").replace(/^﻿/, ""));
    } catch (error) {
      listing.invalid.push({ path, errors: [`Not a readable Profile package: ${error instanceof Error ? error.message : String(error)}.`] });
      continue;
    }
    if (isProfilePackageV2(value)) {
      const validationV2 = validateProfilePackageV2(value);
      if (!validationV2.valid || !validationV2.packageHash) {
        listing.invalid.push({ path, errors: validationV2.errors });
        continue;
      }
      listing.v2Entries.push({ ...toEntryV2(value, source, validationV2.packageHash), ...retired ? { retired: true } : {} });
      continue;
    }
    const validation = validateProfilePackage(value);
    if (!validation.valid || !validation.packageHash) {
      listing.invalid.push({ path, errors: validation.errors });
      continue;
    }
    listing.entries.push({ ...toEntry(value, source, validation.packageHash), ...retired ? { retired: true } : {} });
  }
}
var UNPUBLISHED = "unpublished";
function editionId(profile, intensityId) {
  const sector = profile.metadata?.sector ?? "general";
  return `${profile.metadata?.publisherId ?? UNPUBLISHED}/${profile.id === sector ? profile.id : `${profile.id}-${sector}`}-${intensityId}`;
}
var NOTCH_NAMES = { light: "Notch 1", standard: "Notch 2", strict: "Notch 3" };
function levelName(intensityId, packageLabel) {
  return NOTCH_NAMES[intensityId] ?? packageLabel ?? intensityId;
}
function editionName(profile, intensityId) {
  const intensity = profile.schemaVersion === "notched.profile/2" ? profile.editions.find((item) => item.id === intensityId) : profile.intensityVariants.find((item) => item.id === intensityId);
  const sector = profile.metadata?.sector ?? "general";
  const sectorName = sector.charAt(0).toUpperCase() + sector.slice(1).replaceAll("-", " ");
  return [profile.displayName, ...sectorName === profile.displayName ? [] : [sectorName], levelName(intensityId, intensity?.label)].join(" \xB7 ");
}
function toEntry(profile, source, packageHash) {
  return {
    profileId: profile.id,
    version: profile.version,
    displayName: profile.displayName,
    ...profile.metadata?.description ? { description: profile.metadata.description } : {},
    ...profile.metadata?.publisherId ? { publisherId: profile.metadata.publisherId } : {},
    source,
    packageHash,
    sector: profile.metadata?.sector ?? "general",
    executionModes: [...profile.metadata?.executionModes ?? ["local"]],
    ...profile.metadata?.summary ? { summary: profile.metadata.summary } : {},
    useCases: [...profile.metadata?.useCases ?? []],
    tags: [...profile.metadata?.tags ?? []],
    defaultIntensityId: profile.defaultIntensityId,
    intensities: profile.intensityVariants.map((intensity) => ({
      id: intensity.id,
      label: levelName(intensity.id, intensity.label),
      editionId: editionId(profile, intensity.id),
      editionName: editionName(profile, intensity.id),
      steps: intensity.steps.map((step) => ({ id: step.id, role: step.role, mandatory: step.mandatory, ...step.summary ? { summary: step.summary } : {}, ...step.settings ? { settings: { ...step.settings } } : {} }))
    })),
    package: profile
  };
}
function toEntryV2(profile, source, packageHash) {
  return {
    format: "notched.profile/2",
    profileId: profile.id,
    version: profile.version,
    displayName: profile.displayName,
    ...profile.metadata?.description ? { description: profile.metadata.description } : {},
    ...profile.metadata?.publisherId ? { publisherId: profile.metadata.publisherId } : {},
    source,
    packageHash,
    sector: profile.metadata?.sector ?? "general",
    executionModes: [...profile.metadata?.executionModes ?? ["local"]],
    ...profile.metadata?.summary ? { summary: profile.metadata.summary } : {},
    useCases: [...profile.metadata?.useCases ?? []],
    tags: [...profile.metadata?.tags ?? []],
    defaultIntensityId: profile.defaultEditionId,
    intensities: profile.editions.map((edition) => ({
      id: edition.id,
      label: levelName(edition.id, edition.label),
      editionId: editionId(profile, edition.id),
      editionName: editionName(profile, edition.id),
      // What the edition runs, in order, as plain steps for the library and Desktop.
      steps: compileEdition(profile, edition.id).nodes.map((node) => ({
        id: node.blockId,
        role: node.type,
        mandatory: node.mandatory,
        ...node.summary ? { summary: node.summary } : {},
        ...Object.keys(node.settings).length ? { settings: flatSettings(node.settings) } : {}
      }))
    })),
    package: profile
  };
}
function flatSettings(settings) {
  const out = {};
  for (const [key2, value] of Object.entries(settings)) {
    out[key2] = typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? value : JSON.stringify(value);
  }
  return out;
}
var PROJECT_PROFILE_FILE = "notched.profile.json";
var PROJECT_PROFILE_SCHEMA = "notched.project-profile/1";
async function readProjectProfile(projectRoot) {
  let text4;
  try {
    text4 = await readFile18(resolve6(projectRoot, PROJECT_PROFILE_FILE), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return { state: "none" };
    return { state: "invalid", errors: [`${PROJECT_PROFILE_FILE} could not be read.`] };
  }
  let value;
  try {
    value = JSON.parse(text4.replace(/^﻿/, ""));
  } catch {
    return { state: "invalid", errors: [`${PROJECT_PROFILE_FILE} is not valid JSON.`] };
  }
  const errors = [];
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { state: "invalid", errors: [`${PROJECT_PROFILE_FILE} must be a JSON object.`] };
  const record6 = value;
  for (const key2 of Object.keys(record6)) if (!["schemaVersion", "profileId", "version", "intensityId"].includes(key2)) errors.push(`Unknown field '${key2}'.`);
  if (record6.schemaVersion !== PROJECT_PROFILE_SCHEMA) errors.push(`schemaVersion must be '${PROJECT_PROFILE_SCHEMA}'.`);
  for (const key2 of ["profileId", "version", "intensityId"]) if (typeof record6[key2] !== "string" || !record6[key2].trim()) errors.push(`${key2} must be a non-empty string.`);
  if (errors.length > 0) return { state: "invalid", errors };
  return { state: "ok", selection: { profileId: record6.profileId, version: record6.version, intensityId: record6.intensityId } };
}
function projectProfileFileText(selection) {
  return `${JSON.stringify({ schemaVersion: PROJECT_PROFILE_SCHEMA, profileId: selection.profileId, version: selection.version, intensityId: selection.intensityId }, null, 2)}
`;
}
function validateProjectProfileSelection(selection, entries) {
  const entry = entries.find((item) => item.profileId === selection.profileId && item.version === selection.version);
  if (!entry) return [`Profile ${selection.profileId}@${selection.version} is not in the library.`];
  if (!entry.intensities.some((intensity) => intensity.id === selection.intensityId)) return [`Profile ${selection.profileId}@${selection.version} has no intensity '${selection.intensityId}'.`];
  return [];
}

// ../../packages/profiles/src/choice.ts
import { randomUUID as randomUUID7 } from "node:crypto";
import { mkdir as mkdir16, readFile as readFile19, rename as rename9, rm as rm8, writeFile as writeFile15 } from "node:fs/promises";
import { join as join19 } from "node:path";
var MACHINE_PROJECTS_FILE = "projects.json";
var MACHINE_PROJECTS_SCHEMA = "notched.projects/1";
async function readEditionChoice(projectRoot, environment = process.env) {
  const own = await readProjectProfile(projectRoot);
  if (own.state === "ok") return { state: "ok", source: "project", where: `the project's ${PROJECT_PROFILE_FILE}`, selection: own.selection };
  if (own.state === "invalid") return { state: "invalid", source: "project", where: `the project's ${PROJECT_PROFILE_FILE}`, errors: own.errors };
  const home = notchedHome(environment);
  const projects = await readMachineProjects(home);
  const projectsWhere = `this machine's choice for the project (${join19(home, MACHINE_PROJECTS_FILE)})`;
  if (projects.state === "invalid") return { state: "invalid", source: "machine-project", where: projectsWhere, errors: projects.errors };
  const mine = projects.state === "ok" ? projects.projects[projectKey(projectRoot)] : void 0;
  if (mine) return { state: "ok", source: "machine-project", where: projectsWhere, selection: mine };
  const fallback = await readProjectProfile(home);
  const defaultWhere = `this machine's default Profile (${join19(home, PROJECT_PROFILE_FILE)})`;
  if (fallback.state === "ok") return { state: "ok", source: "machine-default", where: defaultWhere, selection: fallback.selection };
  if (fallback.state === "invalid") return { state: "invalid", source: "machine-default", where: defaultWhere, errors: fallback.errors };
  return { state: "none" };
}
async function readMachineProjects(home) {
  let text4;
  try {
    text4 = await readFile19(join19(home, MACHINE_PROJECTS_FILE), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return { state: "none" };
    return { state: "invalid", errors: [`${MACHINE_PROJECTS_FILE} could not be read.`] };
  }
  let value;
  try {
    value = JSON.parse(text4.replace(/^﻿/, ""));
  } catch {
    return { state: "invalid", errors: [`${MACHINE_PROJECTS_FILE} is not valid JSON.`] };
  }
  if (!isRecord3(value) || value.schemaVersion !== MACHINE_PROJECTS_SCHEMA || !isRecord3(value.projects)) {
    return { state: "invalid", errors: [`${MACHINE_PROJECTS_FILE} must be {"schemaVersion": "${MACHINE_PROJECTS_SCHEMA}", "projects": {...}}.`] };
  }
  const projects = {};
  const errors = [];
  for (const [key2, entry] of Object.entries(value.projects)) {
    if (!isRecord3(entry) || !["profileId", "version", "intensityId"].every((field) => typeof entry[field] === "string" && entry[field].trim())) {
      errors.push(`The entry for '${key2}' must have profileId, version, and intensityId.`);
      continue;
    }
    projects[key2] = { profileId: entry.profileId, version: entry.version, intensityId: entry.intensityId };
  }
  return errors.length > 0 ? { state: "invalid", errors } : { state: "ok", projects };
}
async function writeMachineProjectChoice(projectRoot, selection, environment = process.env) {
  const home = notchedHome(environment);
  const current = await readMachineProjects(home);
  if (current.state === "invalid") throw new Error(`Not changing ${join19(home, MACHINE_PROJECTS_FILE)}: ${current.errors.join(" ")}`);
  const projects = current.state === "ok" ? current.projects : {};
  projects[projectKey(projectRoot)] = { profileId: selection.profileId, version: selection.version, intensityId: selection.intensityId };
  await mkdir16(home, { recursive: true });
  const target = join19(home, MACHINE_PROJECTS_FILE);
  const temporary = join19(home, `.${MACHINE_PROJECTS_FILE}.${process.pid}.${randomUUID7()}.tmp`);
  try {
    await writeFile15(temporary, `${JSON.stringify({ schemaVersion: MACHINE_PROJECTS_SCHEMA, projects }, null, 2)}
`, { encoding: "utf8", flag: "wx" });
    await rename9(temporary, target);
  } finally {
    await rm8(temporary, { force: true }).catch(() => void 0);
  }
  return target;
}
async function clearMachineProjectChoice(projectRoot, environment = process.env) {
  const home = notchedHome(environment);
  const current = await readMachineProjects(home);
  if (current.state === "invalid") throw new Error(`Not changing ${join19(home, MACHINE_PROJECTS_FILE)}: ${current.errors.join(" ")}`);
  if (current.state === "none" || !current.projects[projectKey(projectRoot)]) return false;
  const projects = { ...current.projects };
  delete projects[projectKey(projectRoot)];
  await replaceAtomically(home, MACHINE_PROJECTS_FILE, `${JSON.stringify({ schemaVersion: MACHINE_PROJECTS_SCHEMA, projects }, null, 2)}
`);
  return true;
}
async function writeMachineDefaultChoice(selection, environment = process.env) {
  const home = notchedHome(environment);
  return replaceAtomically(home, PROJECT_PROFILE_FILE, projectProfileFileText(selection));
}
async function replaceAtomically(folder, name, text4) {
  await mkdir16(folder, { recursive: true });
  const target = join19(folder, name);
  const temporary = join19(folder, `.${name}.${process.pid}.${randomUUID7()}.tmp`);
  try {
    await writeFile15(temporary, text4, { encoding: "utf8", flag: "wx" });
    await rename9(temporary, target);
  } finally {
    await rm8(temporary, { force: true }).catch(() => void 0);
  }
  return target;
}
function isRecord3(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ../../packages/adapters/claude-code/src/machineInstall.ts
import { createHash as createHash8, randomUUID as randomUUID8 } from "node:crypto";
import { copyFile, cp, lstat, mkdir as mkdir17, readFile as readFile20, rename as rename10, rm as rm9, writeFile as writeFile16 } from "node:fs/promises";
import { dirname as dirname8, join as join20, resolve as resolve7 } from "node:path";
import { fileURLToPath as fileURLToPath2 } from "node:url";
function defaultRepoRoot() {
  return resolve7(dirname8(fileURLToPath2(import.meta.url)), "../../../..");
}
var DEFAULT_EDITION = { profileId: "general", version: "1.1", intensityId: "standard" };
async function defaultEdition(builtInDir) {
  try {
    const listing = await listLibrary({ ...builtInDir ? { builtInDir } : {}, libraryDir: join20(builtInDir ?? ".", "__no_installed_profiles__") });
    const versions = listing.all.filter((entry) => entry.source === "built-in" && entry.profileId === DEFAULT_EDITION.profileId).map((entry) => entry.version);
    const newest = versions.sort(compareVersions).at(-1);
    return newest ? { ...DEFAULT_EDITION, version: newest } : { ...DEFAULT_EDITION };
  } catch {
    return { ...DEFAULT_EDITION };
  }
}
function compareVersions(a, b) {
  const [aMajor = 0, aMinor = 0] = a.split(".").map(Number);
  const [bMajor = 0, bMinor = 0] = b.split(".").map(Number);
  return aMajor - bMajor || aMinor - bMinor;
}
function claudeUserSettingsPath(environment = process.env) {
  return join20(claudeUserConfigDir(environment), "settings.json");
}
function installedHookDir(environment = process.env) {
  return join20(notchedHome(environment), "hook");
}
var INSTALLED_HOOK_FILE = "notched-hook.mjs";
function notchedHooks(hookFile = join20(installedHookDir(), INSTALLED_HOOK_FILE)) {
  const hook = hookFile.replaceAll("\\", "/");
  const protect = ' --protect ".env" --protect ".env.*"';
  const command = (extra, timeout) => ({ type: "command", command: `node "${hook}" ${MACHINE_HOOK_FLAG}${extra}`, timeout });
  return {
    SessionStart: [{ hooks: [command("", 15)] }],
    UserPromptSubmit: [{ hooks: [command("", 60)] }],
    PreToolUse: [{ matcher: "Read|Write|Edit|MultiEdit|NotebookEdit|Bash", hooks: [command(protect, 15)] }],
    PostToolUse: [{ matcher: "*", hooks: [command("", 15)] }],
    // A failed call (a command that exits non-zero) comes here instead of PostToolUse.
    PostToolUseFailure: [{ matcher: "*", hooks: [command("", 15)] }],
    Stop: [{ hooks: [command(protect, 600)] }],
    SubagentStop: [{ hooks: [command("", 15)] }],
    SessionEnd: [{ hooks: [command("", 15)] }]
  };
}
function withoutNotchedHooks(settings) {
  if (!isRecord4(settings.hooks)) return { settings, removed: 0 };
  let removed = 0;
  const hooks = {};
  for (const [event, entries] of Object.entries(settings.hooks)) {
    if (!Array.isArray(entries)) {
      hooks[event] = entries;
      continue;
    }
    const kept = entries.filter((entry) => {
      const ours = isRecord4(entry) && Array.isArray(entry.hooks) && entry.hooks.some((hook) => isRecord4(hook) && typeof hook.command === "string" && isNotchedHookCommand(hook.command));
      if (ours) removed++;
      return !ours;
    });
    if (kept.length > 0) hooks[event] = kept;
  }
  const next = { ...settings, hooks };
  if (Object.keys(hooks).length === 0) delete next.hooks;
  return { settings: next, removed };
}
async function planInstall(options = {}) {
  const environment = options.environment ?? process.env;
  const repoRoot = options.repoRoot ?? defaultRepoRoot();
  if (!options.remove) await requireBuiltHook(repoRoot);
  const settingsPath = claudeUserSettingsPath(environment);
  const settingsBefore = await readRegularFile(settingsPath);
  let current = {};
  if (settingsBefore !== void 0 && settingsBefore.trim()) {
    const parsed = JSON.parse(settingsBefore.replace(/^﻿/, ""));
    if (!isRecord4(parsed)) throw new Error(`${settingsPath} is not a JSON object; refusing to change it.`);
    current = parsed;
  }
  const { settings: cleaned, removed } = withoutNotchedHooks(current);
  let next = cleaned;
  if (!options.remove) {
    const hooks = isRecord4(cleaned.hooks) ? { ...cleaned.hooks } : {};
    for (const [event, entries] of Object.entries(notchedHooks(join20(installedHookDir(environment), INSTALLED_HOOK_FILE)))) hooks[event] = [...Array.isArray(hooks[event]) ? hooks[event] : [], ...entries];
    next = { ...cleaned, hooks };
  }
  const settingsAfter = `${JSON.stringify(next, null, 2)}
`;
  const home = notchedHome(environment);
  const machineFiles = [];
  if (!options.remove) {
    for (const name of ["notched.council.json", "notched.supervisor.json"]) {
      const path = join20(home, name);
      machineFiles.push(await readRegularFile(path) !== void 0 ? { path, action: "keep" } : { path, action: "create", from: join20(repoRoot, name) });
    }
    const editionPath = join20(home, PROJECT_PROFILE_FILE);
    const edition = await defaultEdition();
    machineFiles.push(await readRegularFile(editionPath) !== void 0 ? { path: editionPath, action: "keep" } : { path: editionPath, action: "create", text: projectProfileFileText(edition), edition });
  }
  const duplicateWarnings = [];
  if (options.projectRoot && !options.remove) {
    for (const file of ["settings.json", "settings.local.json"]) {
      const path = join20(options.projectRoot, ".claude", file);
      if ((await notchedHookCommandsInFile(path)).length > 0) {
        duplicateWarnings.push(`${path} has its own Notched hooks. In that project they keep deciding and the machine hooks step aside (nothing runs twice). To use the machine setup there, remove the Notched entries from that file.`);
      }
    }
  }
  const hookCopy = options.remove ? void 0 : { from: join20(repoRoot, "apps", "claude-code-hook", "dist"), to: installedHookDir(environment) };
  return { settingsPath, settingsBefore, settingsAfter, replacedEntries: removed, machineFiles, duplicateWarnings, ...hookCopy ? { hookCopy } : {} };
}
async function requireBuiltHook(repoRoot) {
  await requireCurrentBuild(repoRoot);
  const path = join20(repoRoot, "apps", "claude-code-hook", "dist", "hook.mjs");
  try {
    const metadata = await lstat(path);
    if (metadata.isSymbolicLink() || !metadata.isFile()) throw new Error("not a regular file");
  } catch (error) {
    if (error.code === "ENOENT") {
      throw new Error(`Built Notched Claude Code hook is missing at ${path}. Run pnpm build:hook, then re-run pnpm notched install.`);
    }
    throw error;
  }
}
async function requireCurrentBuild(repoRoot) {
  let manifest;
  try {
    manifest = JSON.parse(await readFile20(join20(repoRoot, "apps", "claude-code-hook", "dist", "hook-build.json"), "utf8"));
  } catch {
    return;
  }
  if (typeof manifest.sourceHash !== "string" || !Array.isArray(manifest.trackedFiles)) return;
  const hash = createHash8("sha256");
  for (const file of manifest.trackedFiles) {
    if (typeof file !== "string") return;
    let content;
    try {
      content = await readFile20(join20(repoRoot, file));
    } catch {
      return;
    }
    hash.update(file);
    hash.update("\0");
    hash.update(content);
    hash.update("\0");
  }
  if (`sha256:${hash.digest("hex")}` !== manifest.sourceHash) {
    throw new Error("The built Notched hook is older than its sources. Run pnpm build:hook, then install again.");
  }
}
async function applyInstall(plan) {
  const done = [];
  const latest = await readRegularFile(plan.settingsPath);
  if (latest !== plan.settingsBefore) throw new Error(`${plan.settingsPath} changed since it was read; nothing was written.`);
  if (plan.hookCopy) {
    await replaceHookCopy(plan.hookCopy.from, plan.hookCopy.to);
    done.push(`Copied the built hook to ${plan.hookCopy.to}.`);
  }
  if (plan.settingsAfter !== plan.settingsBefore) {
    await mkdir17(dirname8(plan.settingsPath), { recursive: true });
    if (plan.settingsBefore !== void 0) {
      const backup = `${plan.settingsPath}.before-notched-${(/* @__PURE__ */ new Date()).toISOString().replace(/[:.]/g, "-")}`;
      await copyFile(plan.settingsPath, backup);
      done.push(`Saved the previous settings as ${backup}.`);
    }
    const temporary = `${plan.settingsPath}.${process.pid}.${randomUUID8()}.tmp`;
    try {
      await writeFile16(temporary, plan.settingsAfter, { encoding: "utf8", flag: "wx" });
      await rename10(temporary, plan.settingsPath);
    } finally {
      await rm9(temporary, { force: true }).catch(() => void 0);
    }
    done.push(`Updated ${plan.settingsPath}.`);
  }
  for (const file of plan.machineFiles) {
    if (file.action !== "create") continue;
    await mkdir17(dirname8(file.path), { recursive: true });
    const text4 = file.text ?? await readFile20(file.from, "utf8");
    try {
      await writeFile16(file.path, text4, { encoding: "utf8", flag: "wx" });
      done.push(`Created ${file.path}.`);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      done.push(`Kept ${file.path} (it appeared while installing).`);
    }
  }
  return done;
}
async function readRegularFile(path) {
  try {
    const metadata = await lstat(path);
    if (metadata.isSymbolicLink() || !metadata.isFile()) throw new Error(`${path} is not a regular file; refusing to use it.`);
    return await readFile20(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return void 0;
    throw error;
  }
}
function isRecord4(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
async function replaceHookCopy(from, to) {
  const staged = `${to}.new-${process.pid}-${randomUUID8()}`;
  const previous = `${to}.old-${process.pid}-${randomUUID8()}`;
  await mkdir17(dirname8(to), { recursive: true });
  try {
    await cp(from, staged, { recursive: true, errorOnExist: true, force: false });
    await rename10(join20(staged, "hook.mjs"), join20(staged, INSTALLED_HOOK_FILE));
    let moved = false;
    try {
      await retryRename(to, previous);
      moved = true;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    await retryRename(staged, to);
    if (moved) await rm9(previous, { recursive: true, force: true }).catch(() => void 0);
  } finally {
    await rm9(staged, { recursive: true, force: true }).catch(() => void 0);
  }
}
async function retryRename(from, to) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename10(from, to);
      return;
    } catch (error) {
      const code = error.code;
      if (attempt >= 10 || code !== "EPERM" && code !== "EACCES" && code !== "EBUSY") throw error;
      await new Promise((done) => setTimeout(done, 50 * (attempt + 1)));
    }
  }
}

// ../../packages/adapters/claude-code/src/pluginSetup.ts
var PLUGIN_STATE_FILE = "notched.plugin.json";
var PLUGIN_STATE_SCHEMA = "notched.plugin/1";
async function readPluginState(environment) {
  try {
    const value = JSON.parse(await readFile21(join21(notchedHome(environment), PLUGIN_STATE_FILE), "utf8"));
    if (!(value?.schema === PLUGIN_STATE_SCHEMA && typeof value.keyInPluginSettings === "boolean" && typeof value.pluginRoot === "string" && typeof value.seenAt === "string")) return void 0;
    const pluginSettings = Array.isArray(value.pluginSettings) ? value.pluginSettings.filter((item) => typeof item === "string") : value.keyInPluginSettings ? ["OPENROUTER_API_KEY"] : [];
    return { ...value, pluginSettings };
  } catch {
    return void 0;
  }
}
var PLUGIN_RECENT_MS = 14 * 24 * 60 * 6e4;
function pluginInUse(state, now = Date.now()) {
  return state !== void 0 && now - Date.parse(state.seenAt) < PLUGIN_RECENT_MS;
}
function sourceWithPlugin(source, variable, state) {
  return source !== "environment" && pluginInUse(state) && state.pluginSettings.includes(variable) ? "plugin" : source;
}

// ../../packages/adapters/claude-code/src/settings.ts
var FILE_TOOLS = Object.keys(FILE_TOOL_PATH_FIELDS);

// ../../packages/adapters/claude-code/src/symbols.ts
import { execFile as execFile4 } from "node:child_process";
import { promisify as promisify4 } from "node:util";
var run4 = promisify4(execFile4);

// ../../packages/adapters/claude-code/src/editionSetup.ts
var DEFAULT_RULE_ACTIONS = {
  "notched-state": "block",
  "skip-verification": "block",
  "check-changed": "block",
  "repeat-without-change": "nudge",
  "test-disabled": "nudge",
  "edit-churn": "nudge"
};

// ../../packages/adapters/claude-code/src/installedHookEditions.ts
import { spawn as spawn2 } from "node:child_process";
import { existsSync as existsSync4 } from "node:fs";
import { join as join22 } from "node:path";
var SCHEMA = "notched.hook-edition-check/1";
var TIMEOUT_MS = 15e3;
function editionKey(profileId, version, editionId2) {
  return `${profileId}@${version}/${editionId2}`;
}
function cannotRunLine(view3, profileId, version, editionId2) {
  if (view3.state !== "ok") return view3.message;
  const check = view3.editions.find((item) => editionKey(item.profileId, item.version, item.editionId) === editionKey(profileId, version, editionId2));
  if (!check) return "Claude Code's hook did not report this Profile, so Notched cannot say whether it runs.";
  return check.runs ? void 0 : `Claude Code can't run this Profile here: ${check.reason ?? "no reason given"}`;
}
async function connectedHookFile(environment) {
  const installed = join22(installedHookDir(environment), INSTALLED_HOOK_FILE);
  if (existsSync4(installed)) return installed;
  const plugin = await readPluginState(environment);
  const fromPlugin = plugin ? join22(plugin.pluginRoot, "apps", "claude-code-hook", "dist", "hook.mjs") : void 0;
  return fromPlugin && existsSync4(fromPlugin) ? fromPlugin : void 0;
}
async function askInstalledHookEditions(input, environment = process.env) {
  const hook = await connectedHookFile(environment);
  if (!hook) {
    return { state: "not-installed", message: "Notched is not connected to Claude Code on this machine, so no Profile runs there yet.", editions: [] };
  }
  return new Promise((resolve15) => {
    let settled = false;
    const finish = (view3) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve15(view3);
    };
    const failed = (reason) => ({ state: "failed", message: `Notched could not ask Claude Code's hook which Profiles it runs: ${reason}`, editions: [] });
    const child = spawn2(process.execPath, [hook, "--check-editions"], { env: { ...environment, ELECTRON_RUN_AS_NODE: "1" }, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, TIMEOUT_MS);
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      stderr += chunk;
    });
    child.stdin.on("error", () => void 0);
    child.on("error", (error) => finish(failed(error.message)));
    child.on("close", (code) => {
      try {
        const value = JSON.parse(stdout.trim().split(/\r?\n/).at(-1) ?? "");
        if (value.schema === SCHEMA && Array.isArray(value.editions)) return finish({ state: "ok", editions: value.editions });
      } catch {
      }
      if (timedOut) return finish(failed(`it did not answer within ${TIMEOUT_MS / 1e3} s`));
      const older = /unknown argument '--check-editions'/i.test(stderr) || code === 0 && stdout.trim() === "" && stderr.trim() === "";
      if (older) return finish({ state: "outdated", message: "The Claude Code hook installed on this machine is older than this version of Notched and cannot say which Profiles it runs. Update it (Connections in Desktop, or `notched install --yes`; `pnpm notched install --yes` in Notched's source repository).", editions: [] });
      finish(failed(stderr.trim().split(/\r?\n/)[0]?.slice(0, 300) || `it exited with code ${code ?? "unknown"} and no answer`));
    });
    child.stdin.end(JSON.stringify(input));
  });
}

// src/mistakesView.ts
var mistakeRoutes = async (url, method, _request, response, helpers) => {
  if (url.pathname !== "/api/mistakes") return false;
  if (method !== "GET") helpers.fail(405, "Method not allowed.");
  const all = await readMistakes();
  helpers.sendJson(response, 200, { total: all.length, open: all.filter((item) => item.state === "open").length, groups: groupMistakes(all) });
  return true;
};

// src/projectNotesView.ts
import { basename as basename2 } from "node:path";

// src/receiptsList.ts
import { readdir as readdir8, stat as stat6 } from "node:fs/promises";
import { join as join27, resolve as resolve9 } from "node:path";

// src/runDetail.ts
import { readFile as readFile24, readdir as readdir7, realpath as realpath2, stat as stat5 } from "node:fs/promises";
import { isAbsolute as isAbsolute2, join as join25, relative as relative3, resolve as resolve8, sep as sep2 } from "node:path";

// ../../packages/receipts/src/create.ts
import { createHash as createHash9, randomUUID as randomUUID9, timingSafeEqual } from "node:crypto";

// ../../packages/receipts/src/schema.ts
var SHA2562 = /^sha256:[0-9a-f]{64}$/;
var STABLE_ID3 = /^[a-z][a-z0-9._-]*$/;
var PROFILE_VERSION3 = /^\d+\.\d+$/;
var ISO_UTC = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/;
var STATUSES2 = ["PASS", "FAIL", "UNKNOWN"];
var NOT_CHECKED_REASONS = ["no-change", "no-checks", "no-gate-step", "session-ended", "superseded"];
var text = (extra = {}) => ({ kind: "string", ...extra });
var optionalText = text({ optional: true });
var timestamp = text({
  check: (value) => ISO_UTC.test(value) && Number.isFinite(Date.parse(value)) ? void 0 : "must be an ISO 8601 UTC timestamp"
});
var resultSpec = {
  kind: "object",
  fields: {
    id: text(),
    status: text({ oneOf: STATUSES2 }),
    summary: text(),
    claim: optionalText,
    evidenceRefs: { kind: "array", items: text() },
    required: { kind: "boolean" }
  }
};
var evidenceBaseFields = { ref: text(), sha256: text({ pattern: SHA2562 }), mediaType: optionalText };
var evidence11Spec = { kind: "object", fields: {
  ...evidenceBaseFields,
  provenance: { kind: "object", fields: {
    kind: text({ oneOf: ["caller-reported", "notched-observed"] }),
    checkId: text({ optional: true, pattern: STABLE_ID3 }),
    argv: { kind: "array", optional: true, items: text() },
    status: text({ optional: true, oneOf: STATUSES2 }),
    exitCode: { kind: "number", optional: true },
    unknownReason: optionalText,
    durationMs: { kind: "number", optional: true },
    outputTruncated: { kind: "boolean", optional: true }
  } }
} };
var receiptSpec = {
  kind: "object",
  fields: {
    schemaVersion: text({ oneOf: ["1.0", "1.1", "1.2"] }),
    outcome: { kind: "object", optional: true, fields: {
      kind: text({ oneOf: ["gated", "not-checked"] }),
      reason: text({ optional: true, oneOf: NOT_CHECKED_REASONS })
    } },
    runId: text(),
    flowId: optionalText,
    execution: {
      kind: "object",
      fields: {
        mode: text({ oneOf: ["local", "hosted", "official-byok"] }),
        startedAt: timestamp,
        completedAt: timestamp,
        agent: { kind: "object", fields: { id: text(), version: optionalText } },
        adapter: { kind: "object", fields: { id: text(), version: text() } },
        runtimeVersion: text(),
        model: optionalText,
        provider: optionalText
      }
    },
    profile: {
      kind: "object",
      fields: {
        id: text({ pattern: STABLE_ID3 }),
        version: text({ pattern: PROFILE_VERSION3 }),
        intensityId: text({ pattern: STABLE_ID3 }),
        packageHash: text({ pattern: SHA2562 })
      }
    },
    requirements: { kind: "array", items: resultSpec },
    rules: { kind: "array", items: resultSpec },
    evaluators: { kind: "array", items: { kind: "object", fields: { id: text(), scope: optionalText, result: resultSpec } } },
    evidence: { kind: "array", items: { kind: "object", fields: evidenceBaseFields } },
    verification: { kind: "array", optional: true, items: resultSpec },
    gate: {
      kind: "object",
      fields: {
        expected: {
          kind: "array",
          items: { kind: "object", fields: { id: text(), source: text({ oneOf: ["requirement", "rule", "evaluator", "verification"] }) } }
        },
        verdict: text({ oneOf: STATUSES2 }),
        summary: text()
      }
    },
    limitations: { kind: "array", items: text() },
    steps: {
      kind: "array",
      items: {
        kind: "object",
        fields: { id: text(), parentId: optionalText, startedAt: timestamp, completedAt: timestamp, status: text({ oneOf: STATUSES2 }) }
      }
    }
  }
};
function validateReceiptContent(value) {
  const errors = [];
  const schemaVersion = isPlainObject(value) ? value.schemaVersion : void 0;
  const objectSpec = receiptSpec;
  const spec = { kind: "object", fields: { ...objectSpec.fields } };
  if (spec.kind === "object") {
    const provenanceSchema = schemaVersion === "1.1" || schemaVersion === "1.2";
    spec.fields.evidence = { kind: "array", items: provenanceSchema ? evidence11Spec : { kind: "object", fields: evidenceBaseFields } };
    if (!provenanceSchema) delete spec.fields.verification;
    if (schemaVersion !== "1.2") delete spec.fields.outcome;
  }
  const normalized = normalize(value, spec, "receipt", errors);
  if (errors.length > 0) return { errors };
  const receipt = normalized;
  if (receipt.schemaVersion === "1.2") validateOutcome(receipt, errors);
  if (receipt.schemaVersion === "1.0") {
    receipt.evidence = receipt.evidence.map((item) => ({ ...item, provenance: { kind: "caller-reported" } }));
  } else {
    for (const [index, item] of receipt.evidence.entries()) {
      const provenance = item.provenance;
      if (!provenance) {
        errors.push(`receipt.evidence[${index}].provenance is required in schema 1.1.`);
        continue;
      }
      if (provenance.kind === "caller-reported" && Object.keys(provenance).length !== 1) errors.push(`receipt.evidence[${index}] caller-reported provenance has observed-only fields.`);
      if (provenance.kind === "notched-observed") {
        if (!provenance.checkId || !provenance.argv || provenance.argv.length === 0 || !provenance.status || typeof provenance.durationMs !== "number" || provenance.durationMs < 0 || typeof provenance.outputTruncated !== "boolean") errors.push(`receipt.evidence[${index}] has incomplete observed provenance.`);
        if (provenance.status === "UNKNOWN" ? !provenance.unknownReason || provenance.exitCode !== void 0 : !Number.isInteger(provenance.exitCode) || provenance.unknownReason !== void 0) errors.push(`receipt.evidence[${index}] observed outcome fields do not match status.`);
      }
    }
    const checks = new Map((receipt.verification ?? []).map((x) => [x.id, x]));
    for (const [index, item] of receipt.evidence.entries()) {
      if (item.provenance?.kind !== "notched-observed") continue;
      const check = checks.get(item.provenance.checkId);
      if (!check) errors.push(`receipt.evidence[${index}] refers to missing verification result.`);
      else if (check.status !== item.provenance.status || !receipt.gate.expected.some((expected) => expected.source === "verification" && expected.id === check.id)) errors.push(`receipt.evidence[${index}] does not match its required verification finding.`);
    }
  }
  checkConsistency(receipt, errors);
  return errors.length > 0 ? { errors } : { receipt, errors };
}
function normalize(value, spec, path, errors) {
  switch (spec.kind) {
    case "string": {
      if (typeof value !== "string" || value.trim().length === 0) {
        errors.push(`${path} must be a non-empty string.`);
        return void 0;
      }
      if (spec.oneOf && !spec.oneOf.includes(value)) errors.push(`${path} must be one of ${spec.oneOf.join(", ")}.`);
      else if (spec.pattern && !spec.pattern.test(value)) errors.push(`${path} has an invalid format.`);
      else {
        const problem = spec.check?.(value);
        if (problem) errors.push(`${path} ${problem}.`);
      }
      return value;
    }
    case "boolean":
      if (typeof value !== "boolean") errors.push(`${path} must be a boolean.`);
      return value;
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) errors.push(`${path} must be a finite number.`);
      return value;
    case "array": {
      if (!Array.isArray(value)) {
        errors.push(`${path} must be an array.`);
        return void 0;
      }
      return value.map((item, index) => normalize(item, spec.items, `${path}[${index}]`, errors));
    }
    case "object": {
      if (!isPlainObject(value)) {
        errors.push(`${path} must be an object.`);
        return void 0;
      }
      const copy = {};
      for (const key2 of Object.keys(value)) {
        if (!Object.hasOwn(spec.fields, key2)) errors.push(`${path}.${key2} is not a permitted receipt field.`);
      }
      for (const [key2, fieldSpec] of Object.entries(spec.fields)) {
        const fieldValue = value[key2];
        if (fieldValue === void 0) {
          if (!fieldSpec.optional) errors.push(`${path}.${key2} is required.`);
          continue;
        }
        copy[key2] = normalize(fieldValue, fieldSpec, `${path}.${key2}`, errors);
      }
      return copy;
    }
  }
}
function validateOutcome(receipt, errors) {
  const outcome = receipt.outcome;
  if (!outcome) {
    errors.push("receipt.outcome is required in schema 1.2.");
    return;
  }
  if (outcome.kind === "gated") {
    if (Object.hasOwn(outcome, "reason")) errors.push("A gated outcome cannot carry a reason.");
    return;
  }
  if (outcome.reason === void 0) errors.push("A not-checked outcome requires a reason.");
  if (receipt.gate.verdict !== "UNKNOWN") errors.push("A not-checked receipt must have gate.verdict UNKNOWN, never PASS or FAIL.");
  if ((receipt.verification ?? []).length > 0) errors.push("A not-checked receipt cannot carry verification results.");
  if (receipt.gate.expected.some((expected) => expected.source === "verification")) errors.push("A not-checked receipt cannot expect verification findings.");
  const results = [
    ...receipt.requirements.map((result2) => ({ kind: "Requirement", result: result2 })),
    ...receipt.rules.map((result2) => ({ kind: "Rule", result: result2 })),
    ...receipt.evaluators.map((item) => ({ kind: "Evaluator", result: item.result }))
  ];
  for (const { kind, result: result2 } of results) {
    if (result2.status !== "UNKNOWN") errors.push(`${kind} result '${result2.id}' must be UNKNOWN on a not-checked receipt.`);
  }
}
function checkConsistency(receipt, errors) {
  if (Date.parse(receipt.execution.completedAt) < Date.parse(receipt.execution.startedAt)) {
    errors.push("receipt.execution.completedAt cannot precede startedAt.");
  }
  const evidenceRefs = /* @__PURE__ */ new Set();
  for (const evidence of receipt.evidence) {
    if (evidenceRefs.has(evidence.ref)) errors.push(`Evidence reference '${evidence.ref}' is duplicated.`);
    evidenceRefs.add(evidence.ref);
  }
  const results = [
    ...receipt.requirements.map((result2) => ({ kind: "Requirement", result: result2 })),
    ...receipt.rules.map((result2) => ({ kind: "Rule", result: result2 })),
    ...receipt.evaluators.map((item) => ({ kind: "Evaluator", result: item.result }))
  ];
  for (const { kind, result: result2 } of results) {
    for (const ref of result2.evidenceRefs) {
      if (!evidenceRefs.has(ref)) errors.push(`${kind} result '${result2.id}' references missing evidence '${ref}'.`);
    }
  }
  const verificationIds = /* @__PURE__ */ new Set();
  for (const result2 of receipt.verification ?? []) {
    if (!result2.required) errors.push(`Verification result '${result2.id}' cannot be optional.`);
    if (verificationIds.has(result2.id)) errors.push(`Verification result '${result2.id}' is duplicated.`);
    verificationIds.add(result2.id);
    for (const ref of result2.evidenceRefs) if (!evidenceRefs.has(ref)) errors.push(`Verification result '${result2.id}' references missing evidence '${ref}'.`);
  }
  for (const result2 of receipt.requirements) {
    if (!result2.required) errors.push(`Requirement result '${result2.id}' cannot be optional.`);
  }
  for (const result2 of receipt.rules) {
    if (!result2.required) errors.push(`Rule result '${result2.id}' cannot be optional.`);
  }
  for (const evaluator of receipt.evaluators) {
    if (evaluator.result.id !== evaluator.id) errors.push(`Evaluator '${evaluator.id}' carries a result for '${evaluator.result.id}'.`);
  }
  const gateKeys = /* @__PURE__ */ new Set();
  for (const expected of receipt.gate.expected) {
    const key2 = `${expected.source}:${expected.id}`;
    if (gateKeys.has(key2)) errors.push(`Gate expectation '${key2}' is duplicated.`);
    gateKeys.add(key2);
  }
  const parents = /* @__PURE__ */ new Map();
  for (const step of receipt.steps) {
    if (parents.has(step.id)) errors.push(`Step id '${step.id}' is duplicated.`);
    parents.set(step.id, step.parentId);
    if (Date.parse(step.completedAt) < Date.parse(step.startedAt)) errors.push(`Step '${step.id}' completedAt cannot precede startedAt.`);
  }
  for (const step of receipt.steps) {
    if (step.parentId !== void 0 && !parents.has(step.parentId)) {
      errors.push(`Step '${step.id}' refers to missing parent '${step.parentId}'.`);
      continue;
    }
    const seen = /* @__PURE__ */ new Set([step.id]);
    for (let parent = step.parentId; parent !== void 0; parent = parents.get(parent)) {
      if (seen.has(parent)) {
        errors.push(`Step '${step.id}' is part of a parent cycle.`);
        break;
      }
      seen.add(parent);
    }
  }
}
function isPlainObject(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

// ../../packages/receipts/src/create.ts
var ENVELOPE_KEYS = /* @__PURE__ */ new Set(["receipt", "integrity", "attestation"]);
var INTEGRITY_KEYS = /* @__PURE__ */ new Set(["algorithm", "canonicalization", "digest"]);
var ATTESTATION_KEYS = /* @__PURE__ */ new Set(["status", "reason"]);
var LOCAL_DIGEST_SCOPE = "The digest is stored in the same file as the content, so it detects accidental changes but does not prevent deliberate tampering: anyone who can edit the file can recompute it. No issuer signature or server attestation is present.";
function verifyLocalReceipt(envelope) {
  try {
    if (!isPlainObject2(envelope)) return invalid("Receipt envelope must be a JSON object.");
    const unknownKeys = Object.keys(envelope).filter((key2) => !ENVELOPE_KEYS.has(key2));
    if (unknownKeys.length > 0) return invalid(`Receipt envelope has unknown field(s): ${unknownKeys.join(", ")}.`);
    const { receipt, integrity, attestation } = envelope;
    if (!isPlainObject2(receipt) || !isPlainObject2(integrity) || !isPlainObject2(attestation)) {
      return invalid("Receipt envelope requires receipt, integrity, and attestation objects.");
    }
    if (!(["1.0", "1.1", "1.2"].includes(String(receipt.schemaVersion)) && isPlainObject2(receipt.execution) && receipt.execution.mode === "local")) {
      return invalid("Unsupported receipt schema or execution mode; this verifier handles local schema 1.0, 1.1, and 1.2 receipts only.");
    }
    if (Object.keys(integrity).some((key2) => !INTEGRITY_KEYS.has(key2)) || integrity.algorithm !== "sha256" || integrity.canonicalization !== "RFC8785") {
      return invalid("Unsupported receipt integrity declaration.");
    }
    if (Object.keys(attestation).some((key2) => !ATTESTATION_KEYS.has(key2)) || attestation.status !== "none" || attestation.reason !== "local-receipt-not-server-attested") {
      return invalid("This verifier only handles local unsigned receipts.");
    }
    const match = typeof integrity.digest === "string" ? /^sha256:([0-9a-f]{64})$/.exec(integrity.digest) : null;
    if (!match) return invalid("Receipt integrity digest is malformed.");
    const validation = validateReceiptContent(receipt);
    if (!validation.receipt) return invalid(`Receipt content does not match the ${receipt.schemaVersion} schema: ${validation.errors.join(" ")}`);
    const actual = createHash9("sha256").update(canonicalizeJson(receipt), "utf8").digest();
    const expected = Buffer.from(match[1], "hex");
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
      return invalid("Receipt content hash does not match the stored digest.");
    }
    return {
      valid: true,
      reason: `Receipt content matches its stored SHA-256 digest. ${LOCAL_DIGEST_SCOPE}`,
      evidenceProvenance: validation.receipt.evidence.map((item) => ({ ref: item.ref, kind: item.provenance?.kind ?? "caller-reported" }))
    };
  } catch (error) {
    return invalid(`Receipt is malformed: ${error instanceof Error ? error.message : String(error)}`);
  }
}
function invalid(reason) {
  return { valid: false, reason };
}
function isPlainObject2(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

// ../../packages/receipts/src/v2/spec.ts
var RECEIPT_FORMAT = "notched.receipt/2";
var SIGNATURE_STATEMENT_TYPE = "notched.receipt-signature/1";
var RECEIPT_V2_MINOR = 0;
var RECEIPT_V2_VERSION = `2.${RECEIPT_V2_MINOR}`;
var SHA2563 = /^sha256:[0-9a-f]{64}$/;
var STABLE_ID4 = /^[a-z][a-z0-9._-]*$/;
var EXTENSION_NAME = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/;
var PROFILE_VERSION4 = /^\d+\.\d+$/;
var SCHEMA_VERSION = /^2\.\d+$/;
var UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
var STATUSES3 = ["PASS", "FAIL", "UNKNOWN"];
var EXECUTORS = ["local", "hosted", "official-byok"];
var NOT_CHECKED_REASONS2 = ["no-change", "no-checks", "no-gate-step", "session-ended", "superseded"];
var text2 = (doc, extra = {}) => ({ t: "string", ...doc ? { doc } : {}, ...extra });
var optional = (spec) => ({ ...spec, optional: true });
var time = (doc) => ({ t: "string", dateTime: true, doc });
var status = { t: "string", oneOf: STATUSES3, stable: true, doc: "PASS, FAIL, or UNKNOWN. UNKNOWN is never success." };
var result = {
  t: "object",
  fields: {
    id: text2(),
    status,
    summary: text2("What was found, in words free of secrets and source."),
    claim: optional(text2()),
    evidenceRefs: { t: "array", items: text2() },
    required: { t: "boolean" }
  }
};
var call = {
  t: "object",
  doc: "One model call a step made. Cost appears only where the user pays the provider directly.",
  fields: {
    provider: text2(),
    model: text2(),
    inputTokens: { t: "integer", optional: true, minimum: 0 },
    outputTokens: { t: "integer", optional: true, minimum: 0 },
    durationMs: { t: "integer", optional: true, minimum: 0 },
    billing: {
      t: "union",
      tag: "kind",
      variants: {
        "own-key": { kind: text2(), costUsd: { t: "number", optional: true, minimum: 0 } },
        plan: { kind: text2(), allowanceShare: { t: "number", optional: true, minimum: 0, doc: "Share of the plan's allowance this call used, 0 to 1." } },
        unknown: { kind: text2() }
      }
    }
  }
};
var RECEIPT_V2_SPEC = {
  t: "object",
  doc: "A Notched execution receipt, schema 2.x. Never holds credentials, Profile prompt text, or source.",
  fields: {
    schemaVersion: text2("2.<minor>. Readers of an older minor follow docs/receipt-format-2.md#compatibility.", { pattern: SCHEMA_VERSION }),
    receiptId: text2("Unique per receipt (one per stop attempt).", { pattern: UUID }),
    run: {
      t: "object",
      fields: {
        id: text2("The run this receipt is about."),
        attempt: { t: "integer", minimum: 1 },
        flowId: optional(text2("Links the runs of one session or task.")),
        previousReceipt: optional(text2("Content digest of this run's previous attempt receipt.", { pattern: SHA2563 }))
      }
    },
    producer: {
      t: "object",
      doc: "The software that composed the receipt. Who vouches for it is said only by signatures.",
      fields: { kind: text2(void 0, { oneOf: ["notched-core", "notched-hosted"] }), name: text2(), version: text2() }
    },
    mode: text2("Where the run's steps executed: one place, or mixed.", { oneOf: [...EXECUTORS, "mixed"] }),
    outcome: {
      t: "union",
      tag: "kind",
      variants: {
        gated: { kind: text2() },
        "not-checked": { kind: text2(), reason: text2(void 0, { oneOf: NOT_CHECKED_REASONS2 }) }
      }
    },
    time: { t: "object", fields: { startedAt: time("Reported by the producer. Proven only by a timestamp."), completedAt: time("Reported by the producer.") } },
    agent: {
      t: "object",
      fields: {
        id: text2(),
        version: optional(text2()),
        adapter: { t: "object", fields: { id: text2(), version: text2() } },
        runtimeVersion: optional(text2())
      }
    },
    profile: {
      t: "object",
      fields: {
        id: text2(void 0, { pattern: STABLE_ID4 }),
        version: text2("Exact MAJOR.MINOR.", { pattern: PROFILE_VERSION4 }),
        intensityId: text2(void 0, { pattern: STABLE_ID4 }),
        packageHash: text2("SHA-256 of the canonical package. Names the content; does not prove the publisher.", { pattern: SHA2563 }),
        publisher: optional(text2("Who the producer believes published it. Proven only by a publisher proof, outside the receipt."))
      }
    },
    taskContract: optional({ t: "object", fields: { id: text2(), digest: text2(void 0, { pattern: SHA2563 }) } }),
    steps: {
      t: "array",
      items: {
        t: "object",
        fields: {
          id: text2(),
          parentId: optional(text2()),
          kind: text2("What the step was (council, guard, checks, evaluator, claims-review, ...).", { pattern: STABLE_ID4 }),
          executor: text2(void 0, { oneOf: EXECUTORS }),
          startedAt: time("Reported."),
          completedAt: time("Reported."),
          status,
          calls: optional({ t: "array", items: call })
        }
      }
    },
    requirements: { t: "array", items: result },
    rules: { t: "array", items: result },
    evaluators: { t: "array", items: { t: "object", fields: { id: text2(), scope: optional(text2()), result } } },
    verification: { t: "array", items: result },
    evidence: {
      t: "array",
      items: {
        t: "object",
        fields: {
          ref: text2("Where the producer kept it. The hash, not the ref, identifies the content."),
          sha256: text2(void 0, { pattern: SHA2563 }),
          mediaType: optional(text2()),
          keptUntil: optional(time("When the producer will delete it. After that only the hash remains.")),
          provenance: {
            t: "union",
            tag: "kind",
            variants: {
              "caller-reported": { kind: text2() },
              "notched-observed": {
                kind: text2(),
                checkId: text2(void 0, { pattern: STABLE_ID4 }),
                argv: { t: "array", items: text2() },
                status,
                exitCode: { t: "integer", optional: true },
                unknownReason: optional(text2()),
                durationMs: { t: "integer", minimum: 0 },
                outputTruncated: { t: "boolean" }
              }
            }
          }
        }
      }
    },
    commitments: optional({
      t: "array",
      doc: "Salted commitments to content the receipt must not hold (the prompt). The salt stays with the producer, so the receipt can be shared without the content being guessable, and opened later by revealing salt and content.",
      items: { t: "object", fields: { subject: text2(void 0, { pattern: STABLE_ID4 }), scheme: text2(void 0, { oneOf: ["hmac-sha256"] }), value: text2(void 0, { pattern: SHA2563 }) } }
    }),
    gate: {
      t: "object",
      fields: {
        expected: { t: "array", items: { t: "object", fields: { id: text2(), source: text2(void 0, { oneOf: ["requirement", "rule", "evaluator", "verification"] }) } } },
        verdict: status,
        summary: text2()
      }
    },
    limitations: {
      t: "array",
      doc: "What this receipt does not establish. Codes are stable; text is for people.",
      items: { t: "object", fields: { code: text2(void 0, { pattern: STABLE_ID4 }), text: text2() } }
    },
    extensions: optional({ t: "map", keyPattern: EXTENSION_NAME, doc: "Named additions (dotted names, e.g. notched.research). Content is defined by each extension's owner." }),
    critical: optional({ t: "array", items: text2(void 0, { pattern: EXTENSION_NAME }), doc: "Extensions a reader must understand to interpret this receipt." })
  }
};
var SIGNATURE_SPEC = {
  t: "object",
  doc: "A detached signature over a signature statement (see statement.ts), which names the receipt's content digest.",
  fields: {
    issuer: { t: "object", fields: { kind: text2(void 0, { oneOf: ["notched", "self-hosted", "device", "organization", "other"] }), id: text2() } },
    keyId: text2(),
    algorithm: text2(void 0, { oneOf: ["ed25519"] }),
    signedAt: time("The issuer's claim of when it signed, covered by the signature. Proven only by a timestamp."),
    value: text2("base64 of the signature bytes.")
  }
};
var ENVELOPE_V2_SPEC = {
  t: "object",
  fields: {
    format: text2(void 0, { oneOf: [RECEIPT_FORMAT] }),
    receipt: { t: "object", fields: {}, doc: "Checked against the receipt schema separately." },
    integrity: { t: "object", fields: { algorithm: text2(void 0, { oneOf: ["sha256"] }), canonicalization: text2(void 0, { oneOf: ["RFC8785"] }), digest: text2(void 0, { pattern: SHA2563 }) } },
    signatures: { t: "array", items: SIGNATURE_SPEC },
    timestamps: optional({
      t: "array",
      doc: "Reserved: third-party proof of time (for example RFC 3161 tokens) over the content digest. Not produced yet.",
      items: { t: "object", fields: { kind: text2(void 0, { pattern: STABLE_ID4 }), authority: text2(), token: text2() } }
    })
  }
};

// ../../packages/receipts/src/v2/validate.ts
function checkSpec(value, spec, path, lenient, out) {
  const unknown = (what2) => lenient ? out.notUnderstood.push(what2) : out.errors.push(`${what2} is not part of this receipt format.`);
  switch (spec.t) {
    case "string": {
      if (typeof value !== "string" || value.trim() === "") return void out.errors.push(`${path} must be a non-empty string.`);
      if (spec.oneOf && !spec.oneOf.includes(value)) {
        if (lenient && !spec.stable) out.notUnderstood.push(`${path} = "${value}"`);
        else out.errors.push(`${path} must be one of ${spec.oneOf.join(", ")}.`);
      } else if (spec.pattern && !spec.pattern.test(value)) out.errors.push(`${path} has an invalid format.`);
      else if (spec.dateTime && !(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(value) && Number.isFinite(Date.parse(value)))) out.errors.push(`${path} must be an ISO 8601 UTC timestamp.`);
      return;
    }
    case "integer":
    case "number": {
      if (typeof value !== "number" || !Number.isFinite(value) || spec.t === "integer" && !Number.isInteger(value)) return void out.errors.push(`${path} must be ${spec.t === "integer" ? "a whole number" : "a finite number"}.`);
      if (spec.minimum !== void 0 && value < spec.minimum) out.errors.push(`${path} must be at least ${spec.minimum}.`);
      return;
    }
    case "boolean":
      if (typeof value !== "boolean") out.errors.push(`${path} must be a boolean.`);
      return;
    case "array":
      if (!Array.isArray(value)) return void out.errors.push(`${path} must be an array.`);
      value.forEach((item, index) => checkSpec(item, spec.items, `${path}[${index}]`, lenient, out));
      return;
    case "map":
      if (!isPlainObject3(value)) return void out.errors.push(`${path} must be an object.`);
      for (const [key2, item] of Object.entries(value)) {
        if (!spec.keyPattern.test(key2)) out.errors.push(`${path} name '${key2}' must be a dotted name such as notched.research.`);
        if (!isPlainObject3(item)) out.errors.push(`${path}.${key2} must be an object.`);
      }
      return;
    case "object":
      return checkFields(value, spec.fields, path, lenient, out, unknown);
    case "union": {
      if (!isPlainObject3(value)) return void out.errors.push(`${path} must be an object.`);
      const tag = value[spec.tag];
      const fields = typeof tag === "string" ? spec.variants[tag] : void 0;
      if (!fields) {
        if (lenient && typeof tag === "string" && tag.trim() !== "") return void out.notUnderstood.push(`${path}.${spec.tag} = "${tag}"`);
        return void out.errors.push(`${path}.${spec.tag} must be one of ${Object.keys(spec.variants).join(", ")}.`);
      }
      return checkFields(value, fields, path, lenient, out, unknown);
    }
  }
}
function checkFields(value, fields, path, lenient, out, unknown) {
  if (!isPlainObject3(value)) return void out.errors.push(`${path} must be an object.`);
  for (const key2 of Object.keys(value)) if (!Object.hasOwn(fields, key2)) unknown(`${path}.${key2}`);
  for (const [key2, spec] of Object.entries(fields)) {
    if (value[key2] === void 0) {
      if (!spec.optional) out.errors.push(`${path}.${key2} is required.`);
      continue;
    }
    checkSpec(value[key2], spec, `${path}.${key2}`, lenient, out);
  }
}
function validateReceiptV2(value, knownExtensions = []) {
  const out = { errors: [], notUnderstood: [] };
  const version = isPlainObject3(value) && typeof value.schemaVersion === "string" ? /^2\.(\d+)$/.exec(value.schemaVersion) : null;
  if (!version) return { ok: false, errors: ["receipt.schemaVersion must be 2.<minor>."], notUnderstood: [], criticalNotUnderstood: [], newerMinor: false };
  const newerMinor = Number(version[1]) > RECEIPT_V2_MINOR;
  checkSpec(value, RECEIPT_V2_SPEC, "receipt", newerMinor, out);
  const criticalNotUnderstood = [];
  if (out.errors.length === 0) {
    const receipt = value;
    checkRelations(receipt, out.errors);
    for (const name of Object.keys(receipt.extensions ?? {})) if (!knownExtensions.includes(name)) out.notUnderstood.push(`receipt.extensions.${name}`);
    for (const name of receipt.critical ?? []) {
      if (!Object.hasOwn(receipt.extensions ?? {}, name)) out.errors.push(`Critical extension '${name}' is not in receipt.extensions.`);
      else if (!knownExtensions.includes(name)) criticalNotUnderstood.push(name);
    }
  }
  return { ok: out.errors.length === 0, errors: out.errors, notUnderstood: out.notUnderstood, criticalNotUnderstood, newerMinor };
}
function checkRelations(receipt, errors) {
  const before = (a, b) => Date.parse(a) <= Date.parse(b);
  if (!before(receipt.time.startedAt, receipt.time.completedAt)) errors.push("receipt.time.completedAt cannot precede startedAt.");
  const places = new Set(receipt.steps.map((step) => step.executor));
  const executors = new Set([...places].filter((item) => EXECUTORS.includes(item)));
  const knownMode = receipt.mode === "mixed" || EXECUTORS.includes(receipt.mode);
  if (knownMode && receipt.mode === "mixed" && places.size < 2) errors.push("receipt.mode is mixed, but the steps ran in fewer than two places.");
  if (knownMode && receipt.mode !== "mixed" && [...executors].some((item) => item !== receipt.mode)) errors.push(`receipt.mode is ${receipt.mode}, but a step ran elsewhere; use mixed.`);
  const refs = /* @__PURE__ */ new Set();
  for (const item of receipt.evidence) {
    if (refs.has(item.ref)) errors.push(`Evidence reference '${item.ref}' is duplicated.`);
    refs.add(item.ref);
  }
  const results = [
    ...receipt.requirements.map((result2) => ({ kind: "Requirement", result: result2 })),
    ...receipt.rules.map((result2) => ({ kind: "Rule", result: result2 })),
    ...receipt.evaluators.map((item) => ({ kind: "Evaluator", result: item.result })),
    ...receipt.verification.map((result2) => ({ kind: "Verification", result: result2 }))
  ];
  for (const { kind, result: result2 } of results) for (const ref of result2.evidenceRefs) if (!refs.has(ref)) errors.push(`${kind} result '${result2.id}' references missing evidence '${ref}'.`);
  for (const evaluator of receipt.evaluators) if (evaluator.result.id !== evaluator.id) errors.push(`Evaluator '${evaluator.id}' carries a result for '${evaluator.result.id}'.`);
  for (const result2 of [...receipt.requirements, ...receipt.rules, ...receipt.verification]) if (!result2.required) errors.push(`Result '${result2.id}' cannot be optional here.`);
  const verification = new Map(receipt.verification.map((item) => [item.id, item]));
  if (verification.size !== receipt.verification.length) errors.push("Verification result ids must be unique.");
  receipt.evidence.forEach((item, index) => {
    const provenance = item.provenance;
    if (provenance.kind !== "notched-observed") return;
    if (provenance.argv.length === 0) errors.push(`receipt.evidence[${index}] observed provenance needs the command it ran.`);
    if (provenance.status === "UNKNOWN" ? !provenance.unknownReason || provenance.exitCode !== void 0 : provenance.exitCode === void 0 || provenance.unknownReason !== void 0) errors.push(`receipt.evidence[${index}] observed outcome fields do not match its status.`);
    const check = verification.get(provenance.checkId);
    if (!check || check.status !== provenance.status || !receipt.gate.expected.some((expected) => expected.source === "verification" && expected.id === check.id)) errors.push(`receipt.evidence[${index}] does not match a required verification finding.`);
  });
  const gateKeys = /* @__PURE__ */ new Set();
  for (const expected of receipt.gate.expected) {
    const key2 = `${expected.source}:${expected.id}`;
    if (gateKeys.has(key2)) errors.push(`Gate expectation '${key2}' is duplicated.`);
    gateKeys.add(key2);
  }
  if (receipt.outcome.kind === "not-checked") {
    if (receipt.gate.verdict !== "UNKNOWN") errors.push("A not-checked receipt must have gate.verdict UNKNOWN, never PASS or FAIL.");
    if (receipt.verification.length > 0 || receipt.gate.expected.some((expected) => expected.source === "verification")) errors.push("A not-checked receipt cannot carry verification.");
    for (const { kind, result: result2 } of results) if (result2.status !== "UNKNOWN") errors.push(`${kind} result '${result2.id}' must be UNKNOWN on a not-checked receipt.`);
  }
  const parents = /* @__PURE__ */ new Map();
  for (const step of receipt.steps) {
    if (parents.has(step.id)) errors.push(`Step id '${step.id}' is duplicated.`);
    parents.set(step.id, step.parentId);
    if (!before(step.startedAt, step.completedAt)) errors.push(`Step '${step.id}' completedAt cannot precede startedAt.`);
  }
  for (const step of receipt.steps) {
    if (step.parentId !== void 0 && !parents.has(step.parentId)) {
      errors.push(`Step '${step.id}' refers to missing parent '${step.parentId}'.`);
      continue;
    }
    const seen = /* @__PURE__ */ new Set([step.id]);
    for (let parent = step.parentId; parent !== void 0; parent = parents.get(parent)) {
      if (seen.has(parent)) {
        errors.push(`Step '${step.id}' is part of a parent cycle.`);
        break;
      }
      seen.add(parent);
    }
  }
  const subjects = /* @__PURE__ */ new Set();
  for (const item of receipt.commitments ?? []) {
    if (subjects.has(item.subject)) errors.push(`Commitment subject '${item.subject}' is duplicated.`);
    subjects.add(item.subject);
  }
}
function isPlainObject3(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

// ../../packages/receipts/src/v2/envelope.ts
import { createHash as createHash10, createHmac, timingSafeEqual as timingSafeEqual2 } from "node:crypto";
function signatureStatement(digest, signature) {
  return new TextEncoder().encode(canonicalizeJson({
    type: SIGNATURE_STATEMENT_TYPE,
    receiptDigest: digest,
    issuer: { kind: signature.issuer.kind, id: signature.issuer.id },
    keyId: signature.keyId,
    algorithm: signature.algorithm,
    signedAt: signature.signedAt
  }));
}
async function verifyReceiptV2(envelope, options = {}) {
  const failed = (reason, errors = [reason], integrity = "not-checked") => ({ valid: false, integrity, understood: "none", notUnderstood: [], signatures: [], verdictForReader: "UNKNOWN", errors, reason });
  try {
    if (!isPlainObject3(envelope) || envelope.format !== RECEIPT_FORMAT) return failed(`Not a ${RECEIPT_FORMAT} envelope.`);
    const receipt = envelope.receipt;
    if (!isPlainObject3(receipt)) return failed("The envelope has no receipt object.");
    const content = validateReceiptV2(receipt, options.knownExtensions ?? []);
    const shape = { errors: [], notUnderstood: [] };
    checkSpec({ ...envelope, receipt: {} }, ENVELOPE_V2_SPEC, "envelope", content.newerMinor, shape);
    if (shape.errors.length > 0) return failed(`The envelope is malformed: ${shape.errors.join(" ")}`, shape.errors);
    const integrity = envelope.integrity;
    const expected = Buffer.from(integrity.digest.slice("sha256:".length), "hex");
    const actual = createHash10("sha256").update(canonicalizeJson(receipt), "utf8").digest();
    const matches = expected.length === actual.length && timingSafeEqual2(expected, actual);
    const signatures = [];
    for (const signature of envelope.signatures) {
      let result2 = "not-checked";
      if (matches && options.verifySignature) {
        const answer = await options.verifySignature(signatureStatement(integrity.digest, signature), signature).catch(() => false);
        result2 = answer === void 0 ? "not-checked" : answer ? "valid" : "invalid";
      } else if (!matches) result2 = "invalid";
      signatures.push({ issuer: signature.issuer, keyId: signature.keyId, algorithm: signature.algorithm, signedAt: signature.signedAt, result: result2 });
    }
    const notUnderstood = [...content.notUnderstood, ...shape.notUnderstood];
    const understood = content.criticalNotUnderstood.length > 0 ? "none" : notUnderstood.length > 0 ? "partial" : "full";
    const badSignatures = signatures.filter((item) => item.result === "invalid").length;
    const valid = matches && content.ok && badSignatures === 0;
    const verdict = receipt.gate?.verdict;
    const verdictForReader = valid && understood !== "none" && (verdict === "PASS" || verdict === "FAIL") ? verdict : "UNKNOWN";
    const reason = !matches ? "The receipt content does not match its digest: it changed after it was written." : !content.ok ? `The receipt content does not follow the format: ${content.errors.join(" ")}` : badSignatures > 0 ? `${badSignatures} signature(s) do not verify.` : [
      `Content matches its digest.`,
      signatures.length === 0 ? "No signatures: nobody vouches for who wrote it, and anyone able to edit the file could have recomputed the digest." : `${signatures.filter((item) => item.result === "valid").length} of ${signatures.length} signature(s) verified${signatures.some((item) => item.result === "not-checked") ? "; the rest could not be checked here (no key)" : ""}.`,
      understood === "none" ? `It needs extension(s) this reader does not know (${content.criticalNotUnderstood.join(", ")}), so its verdict reads as UNKNOWN here.` : understood === "partial" ? "Some parts are newer than this reader and were not interpreted." : "",
      "A valid receipt shows the content is unchanged; it does not show that the work or any judgment in it was right."
    ].filter(Boolean).join(" ");
    return { valid, schemaVersion: String(receipt.schemaVersion), integrity: matches ? "match" : "mismatch", understood, notUnderstood, signatures, verdictForReader, errors: content.errors, reason };
  } catch (error) {
    return failed(`The receipt could not be read: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// ../../packages/receipts/src/v2/limitations.ts
var LIMITATION_CODES = [
  { code: "requirements-self-reported", meaning: "Requirement results are the agent's own report; Notched did not verify them.", match: /^Requirement results are self-reported/ },
  { code: "pass-by-report-only", meaning: "A requirement is PASS only on the agent's report; no passing check supports it.", match: /is PASS by caller-reported evidence only/ },
  { code: "no-task-requirements", meaning: "The run had no to-dos to hold the agent to; only the checks were gated.", match: /^This run has no Task Requirements/ },
  { code: "advisory-todos", meaning: "To-dos were planned as guidance; the gate did not hold the agent to them.", match: /(to-do\(s\) were|to-dos? (was|were)) planned as guidance/ },
  { code: "requirement-waived", meaning: "The agent waived a requirement as out of scope; not verified.", match: /^Requirement '.+' was waived by the builder/ },
  { code: "requirement-replaced", meaning: "A later message of the user changed a to-do, so a newer one took its place; a model judged that it did (added 2026-12-24).", match: /^Requirement '.+' was replaced by '/ },
  { code: "report-problem", meaning: "The agent's requirement report was missing, invalid, or waived everything.", match: /^(No requirement report found|The requirement report at .+ was rejected|Every requirement was reported OUT_OF_SCOPE)/ },
  { code: "prompt-not-recorded", meaning: "The prompt text is not in the receipt.", match: /^The prompt text is not recorded/ },
  { code: "planned-in-background", meaning: "Council planned while the agent worked: its to-dos reached the agent after it started, or not at all.", match: /^Council planned this run in the background/ },
  { code: "triage-said-no-change", meaning: "Council's triage judged the prompt as asking for no change, yet files changed.", match: /^Council's triage judged this prompt as asking for no project change/ },
  { code: "checks-not-run", meaning: "The project's checks were not run at the stop.", match: /^(This (?:Profile|edition) does not run the project's checks|No checks were run)/ },
  { code: "skipped-by-user", meaning: "The user left Notched out of this message: nothing was planned, watched or checked (added 2026-12-23).", match: /^The user left Notched out of this message/ },
  { code: "hook-missed", meaning: "Notched's own hook failed or timed out during the run, so it did not watch those moments (added 2026-12-23).", match: /^Notched's own hook failed or ran out of time/ },
  { code: "checks-reused", meaning: "A check was not run again: its PASS on a byte-identical working tree was reused.", match: /^Not run again: / },
  { code: "tests-removed", meaning: "Test files that existed when the run started were gone at the stop (added 2026-12-22).", match: /^Test files were removed during this run/ },
  { code: "tests-switched-off", meaning: "Tests were skipped, narrowed with .only, removed, or left with fewer assertions inside files that are still there (added 2026-12-22).", match: /^Tests were switched off during this run/ },
  { code: "checks-changed", meaning: "A check that was there when the run started was changed to run something else, or removed, or a script or test-runner setting it runs from was changed (added 2026-12-22).", match: /^(?:Check commands were changed or removed|Files the checks run from were changed) during this run/ },
  { code: "checks-detected", meaning: "The project has no check config; Notched ran checks it found in the project's files.", match: /^The project has no .+, so Notched ran the checks it found/ },
  { code: "weak-change-detection", meaning: "Git did not cover the whole project, so changes were seen in one repository below it or from files' sizes and times (added 2026-12-23).", match: /^(Git is only in |Notched could not use git here)/ },
  { code: "changes-not-seen", meaning: "Notched could not tell which files changed in the run, so a reviewer saw no changes (added 2026-12-23).", match: /^Notched could not see which files changed/ },
  { code: "not-checked", meaning: "Notched did not check this run at all; the text says why (as the outcome's reason does).", match: /^Not checked:/ },
  // Split from not-checked on 2026-12-04, before any release: a not-checked receipt carried both sentences under one code.
  { code: "nothing-verified", meaning: "No check ran and no result in the receipt was verified.", match: /^Nobody ran the project's checks/ },
  { code: "evidence-not-fetched", meaning: "Evidence the agent reported is named by reference; Notched did not read it.", match: /evidence references are recorded but their source contents are not fetched/i },
  { code: "gate-unknown", meaning: "A required finding could not be established.", match: /^Gate UNKNOWN:/ },
  { code: "gate-fail", meaning: "A required finding failed.", match: /^Gate FAIL:/ },
  { code: "model-judgment", meaning: "A verdict in the receipt is a model's judgment over the evidence it was sent, not proof.", match: /^(Supervisor's final review is a model judgment|Profile evaluators are model judgment)/ },
  { code: "claims-unconfirmed", meaning: "The review could not confirm some PASS claims (not blocking in this Profile).", match: /^Supervisor could not confirm these PASS claims/ },
  { code: "non-blocking-result", meaning: "A step did not pass, but this Profile does not block on it.", match: /\(does not block in this (?:Profile|edition)\)$/ },
  { code: "check-matched-by-role", meaning: "A check the Profile requires was matched to a project check with another id that does the same job (added 2026-12-18).", match: /^This Profile's required check '.+' was matched to the project's '.+'/ },
  { code: "step-skipped", meaning: "A stop step did not run because its condition did not hold.", match: /^Stop step '.+' did not run/ },
  { code: "shared-working-tree", meaning: "Other agents' changes during the run are in the same diff.", match: /^In a shared working tree/ },
  { code: "evidence-shortened", meaning: "A reviewer saw a shortened diff or check output.", match: /^The review saw a shortened/ },
  { code: "capability-unavailable", meaning: "An optional Profile step could not use an adapter capability.", match: /^Optional step '.+' cannot use unavailable adapter capability/ }
];
var SAID_BY_FIELDS = [/^Local receipt has no Notched server signature or attestation\.$/, /^Stop-gate attempt \d+ for Notched interception run /];
function limitationCode(text4) {
  if (SAID_BY_FIELDS.some((pattern) => pattern.test(text4))) return null;
  return LIMITATION_CODES.find((item) => item.match.test(text4))?.code ?? "other";
}

// src/finalReview.ts
import { readFile as readFile22, readdir as readdir5 } from "node:fs/promises";
import { join as join23 } from "node:path";
var FINAL_REVIEW_SCHEMA = "notched.claude-code.final-review/1";
var MAX_RECORD_BYTES2 = 512 * 1024;
var MAX_ATTEMPTS2 = 100;
var RUN_ID = /^[A-Za-z0-9_-]{1,128}$/;
var FILE_ATTEMPT = /\.attempt-(\d+)\.json$/;
var REVIEW_STATUS = /* @__PURE__ */ new Set(["OK", "SKIPPED", "UNKNOWN"]);
var BLOCK_ON = /* @__PURE__ */ new Set(["contradicted", "unverified"]);
var CLAIM_STATUS = /* @__PURE__ */ new Set(["PASS", "FAIL", "UNKNOWN"]);
var FINDING_STATUS = /* @__PURE__ */ new Set(["SUPPORTED", "CONTRADICTED", "UNVERIFIED", "NOT_REVIEWED"]);
function isRecord5(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isText(value, max = 2e3) {
  return typeof value === "string" && value.trim().length > 0 && value.length <= max;
}
function isCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}
function parseAttempt(value, expectedAttempt, runId) {
  const errors = [];
  if (!isRecord5(value)) return { attempt: null, errors: ["The review record must be a JSON object."] };
  if (value["schema"] !== FINAL_REVIEW_SCHEMA) errors.push(`schema must be '${FINAL_REVIEW_SCHEMA}'.`);
  if (value["runId"] !== runId) errors.push("runId does not match the run this record belongs to.");
  if (value["attempt"] !== expectedAttempt) errors.push("attempt does not match the file name.");
  if (typeof value["status"] !== "string" || !REVIEW_STATUS.has(value["status"])) errors.push("status must be OK, SKIPPED, or UNKNOWN.");
  if (typeof value["blockOn"] !== "string" || !BLOCK_ON.has(value["blockOn"])) errors.push("blockOn must be 'contradicted' or 'unverified'.");
  if (typeof value["evidenceTruncated"] !== "boolean") errors.push("evidenceTruncated must be a boolean.");
  if (!Array.isArray(value["reasons"]) || !value["reasons"].every((reason) => typeof reason === "string")) errors.push("reasons must be a list of strings.");
  const findings = [];
  if (!Array.isArray(value["findings"])) errors.push("findings must be a list.");
  else {
    value["findings"].forEach((raw, index) => {
      if (!isRecord5(raw)) {
        errors.push(`findings[${index}] must be an object.`);
        return;
      }
      if (!isText(raw["requirementId"], 200)) errors.push(`findings[${index}].requirementId must be a non-empty string.`);
      const claimStatus = raw["claimStatus"];
      if (claimStatus !== null && (typeof claimStatus !== "string" || !CLAIM_STATUS.has(claimStatus))) errors.push(`findings[${index}].claimStatus must be PASS, FAIL, UNKNOWN, or null.`);
      if (typeof raw["status"] !== "string" || !FINDING_STATUS.has(raw["status"])) errors.push(`findings[${index}].status must be SUPPORTED, CONTRADICTED, UNVERIFIED, or NOT_REVIEWED.`);
      if (typeof raw["reason"] !== "string") errors.push(`findings[${index}].reason must be a string.`);
      if (!Array.isArray(raw["evidenceRefs"]) || !raw["evidenceRefs"].every((ref) => typeof ref === "string")) errors.push(`findings[${index}].evidenceRefs must be a list of strings.`);
      if (typeof raw["requirementId"] === "string" && typeof raw["status"] === "string" && typeof raw["reason"] === "string" && Array.isArray(raw["evidenceRefs"])) {
        findings.push({
          requirementId: raw["requirementId"],
          claimStatus: claimStatus === null ? null : claimStatus,
          status: raw["status"],
          reason: raw["reason"],
          evidenceRefs: raw["evidenceRefs"].filter((ref) => typeof ref === "string")
        });
      }
    });
  }
  const calls = [];
  if (!Array.isArray(value["calls"])) errors.push("calls must be a list.");
  else {
    value["calls"].forEach((raw, index) => {
      if (!isRecord5(raw)) {
        errors.push(`calls[${index}] must be an object.`);
        return;
      }
      if (!isCount(raw["attempt"])) errors.push(`calls[${index}].attempt must be a non-negative integer.`);
      for (const key2 of ["providerId", "configuredModelId", "answeredModelId"]) if (!isText(raw[key2], 200)) errors.push(`calls[${index}].${key2} must be a non-empty string.`);
      for (const key2 of ["inputTokens", "outputTokens", "durationMs"]) if (!isCount(raw[key2])) errors.push(`calls[${index}].${key2} must be a non-negative integer.`);
      if (raw["costUsd"] !== void 0 && (typeof raw["costUsd"] !== "number" || !Number.isFinite(raw["costUsd"]) || raw["costUsd"] < 0)) errors.push(`calls[${index}].costUsd must be a non-negative number when present.`);
      const valid = ["providerId", "configuredModelId", "answeredModelId"].every((key2) => isText(raw[key2], 200)) && ["inputTokens", "outputTokens", "durationMs"].every((key2) => isCount(raw[key2])) && isCount(raw["attempt"]);
      if (valid) {
        calls.push({
          attempt: raw["attempt"],
          providerId: raw["providerId"],
          configuredModelId: raw["configuredModelId"],
          answeredModelId: raw["answeredModelId"],
          inputTokens: raw["inputTokens"],
          outputTokens: raw["outputTokens"],
          costUsd: typeof raw["costUsd"] === "number" ? raw["costUsd"] : null,
          durationMs: raw["durationMs"]
        });
      }
    });
  }
  const totalsRaw = value["totals"];
  const totals = { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: null, durationMs: 0 };
  if (!isRecord5(totalsRaw)) errors.push("totals must be an object.");
  else {
    for (const key2 of ["inputTokens", "outputTokens", "totalTokens", "durationMs"]) if (!isCount(totalsRaw[key2])) errors.push(`totals.${key2} must be a non-negative integer.`);
    if (totalsRaw["costUsd"] !== void 0 && (typeof totalsRaw["costUsd"] !== "number" || !Number.isFinite(totalsRaw["costUsd"]) || totalsRaw["costUsd"] < 0)) errors.push("totals.costUsd must be a non-negative number when present.");
    totals.inputTokens = isCount(totalsRaw["inputTokens"]) ? totalsRaw["inputTokens"] : 0;
    totals.outputTokens = isCount(totalsRaw["outputTokens"]) ? totalsRaw["outputTokens"] : 0;
    totals.totalTokens = isCount(totalsRaw["totalTokens"]) ? totalsRaw["totalTokens"] : 0;
    totals.costUsd = typeof totalsRaw["costUsd"] === "number" ? totalsRaw["costUsd"] : null;
    totals.durationMs = isCount(totalsRaw["durationMs"]) ? totalsRaw["durationMs"] : 0;
  }
  return {
    attempt: {
      file: "",
      attempt: expectedAttempt,
      status: typeof value["status"] === "string" && REVIEW_STATUS.has(value["status"]) ? value["status"] : "UNKNOWN",
      blockOn: typeof value["blockOn"] === "string" && BLOCK_ON.has(value["blockOn"]) ? value["blockOn"] : "contradicted",
      findings,
      calls,
      totals,
      evidenceTruncated: value["evidenceTruncated"] === true,
      reasons: Array.isArray(value["reasons"]) ? value["reasons"].filter((reason) => typeof reason === "string") : []
    },
    errors
  };
}
async function readFinalReviews(stateDir, runId) {
  if (!RUN_ID.test(runId)) return { state: "missing", attempts: [], invalid: [] };
  const dir = join23(stateDir, "supervisor");
  let names;
  try {
    names = (await readdir5(dir)).filter((name) => name.startsWith(`${runId}.attempt-`) && name.endsWith(".json")).sort();
  } catch {
    return { state: "missing", attempts: [], invalid: [] };
  }
  const attempts = [];
  const invalid2 = [];
  for (const name of names.slice(0, MAX_ATTEMPTS2)) {
    const match = FILE_ATTEMPT.exec(name);
    const attemptNumber = match ? Number(match[1]) : NaN;
    if (!Number.isSafeInteger(attemptNumber) || attemptNumber < 1) {
      invalid2.push({ file: name, errors: ["The file name does not name a review attempt."] });
      continue;
    }
    let text4;
    try {
      const info = await readFile22(join23(dir, name), "utf8");
      text4 = info;
    } catch {
      invalid2.push({ file: name, errors: ["The review record could not be read."] });
      continue;
    }
    if (Buffer.byteLength(text4, "utf8") > MAX_RECORD_BYTES2) {
      invalid2.push({ file: name, errors: [`The review record is larger than ${MAX_RECORD_BYTES2} bytes.`] });
      continue;
    }
    let value;
    try {
      value = JSON.parse(text4.replace(/^\uFEFF/, ""));
    } catch {
      invalid2.push({ file: name, errors: ["The review record is not valid JSON."] });
      continue;
    }
    const parsed = parseAttempt(value, attemptNumber, runId);
    if (parsed.errors.length > 0 || parsed.attempt === null) {
      invalid2.push({ file: name, errors: parsed.errors.length > 0 ? parsed.errors : ["The review record could not be validated."] });
      continue;
    }
    attempts.push({ ...parsed.attempt, file: name });
  }
  attempts.sort((left, right) => left.attempt - right.attempt);
  return { state: attempts.length > 0 ? "ok" : "missing", attempts, invalid: invalid2 };
}

// src/feedback.ts
import { appendFile as appendFile4, lstat as lstat2, mkdir as mkdir19, readFile as readFile23, readdir as readdir6, realpath } from "node:fs/promises";
import { join as join24, relative as relative2, sep } from "node:path";
var FEEDBACK_SCHEMA = "notched.feedback/1";
var FEEDBACK_KINDS = ["gate-block", "live-block", "live-nudge", "final-review", "asked-for"];
var FEEDBACK_VERDICTS = ["right", "wrong"];
var MAX_NOTE = 500;
var MAX_LINES = 2e3;
var MAX_FILE_BYTES2 = 2 * 1024 * 1024;
var RUN_ID2 = /^[A-Za-z0-9_-]{1,128}$/;
var ISO_UTC2 = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/;
function isRecord6(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isIso(value) {
  return typeof value === "string" && ISO_UTC2.test(value) && Number.isFinite(Date.parse(value));
}
function feedbackKey(answer) {
  const item = answer.attempt !== null ? `attempt:${answer.attempt}` : `event:${answer.eventReceivedAt ?? ""}`;
  return `${answer.kind}|${item}|${answer.rule ?? answer.requirementId ?? ""}`;
}
function view2(value) {
  if (!isRecord6(value)) return { answer: null, error: "The line is not a JSON object." };
  if (value["schema"] !== FEEDBACK_SCHEMA) return { answer: null, error: `schema must be '${FEEDBACK_SCHEMA}'.` };
  if (typeof value["runId"] !== "string" || !RUN_ID2.test(value["runId"])) return { answer: null, error: "runId is not a valid run id." };
  const kind = value["kind"];
  if (typeof kind !== "string" || !FEEDBACK_KINDS.includes(kind)) return { answer: null, error: "kind is not one of gate-block, live-block, live-nudge, final-review, asked-for." };
  const verdict = value["verdict"];
  if (verdict !== "right" && verdict !== "wrong") return { answer: null, error: "verdict must be right or wrong." };
  if (!isIso(value["at"])) return { answer: null, error: "at must be an ISO UTC timestamp." };
  const note = value["note"];
  if (note !== void 0 && (typeof note !== "string" || note.length > MAX_NOTE)) return { answer: null, error: `note must be a string of at most ${MAX_NOTE} characters when present.` };
  const attempt = value["attempt"];
  const eventReceivedAt = value["eventReceivedAt"];
  const rule = value["rule"];
  const requirementId = value["requirementId"];
  const live = kind === "live-block" || kind === "live-nudge";
  if (live) {
    if (!isIso(eventReceivedAt)) return { answer: null, error: "A live intervention needs eventReceivedAt (ISO UTC)." };
    if (typeof rule !== "string" || rule.trim().length === 0 || rule.length > 200) return { answer: null, error: "A live intervention needs a non-empty rule (200 characters or fewer)." };
    if (attempt !== void 0 || requirementId !== void 0) return { answer: null, error: "A live intervention does not carry an attempt or requirementId." };
  } else {
    if (!Number.isSafeInteger(attempt) || attempt < 1) return { answer: null, error: "A Stop-gate or final-review answer needs a positive integer attempt." };
    if (eventReceivedAt !== void 0 || rule !== void 0) return { answer: null, error: "A Stop-gate or final-review answer does not carry eventReceivedAt or rule." };
    if (kind === "final-review" && (typeof requirementId !== "string" || requirementId.trim().length === 0 || requirementId.length > 200)) {
      return { answer: null, error: "A final-review answer needs a non-empty requirementId (200 characters or fewer)." };
    }
    if ((kind === "gate-block" || kind === "asked-for") && requirementId !== void 0) return { answer: null, error: "A Stop-gate answer does not carry a requirementId." };
  }
  const answer = {
    key: "",
    runId: value["runId"],
    kind,
    verdict,
    note: typeof note === "string" && note.trim().length > 0 ? note.trim() : null,
    at: value["at"],
    attempt: live ? null : attempt,
    eventReceivedAt: live ? eventReceivedAt : null,
    rule: live ? rule : null,
    requirementId: kind === "final-review" ? requirementId : null
  };
  answer.key = feedbackKey(answer);
  return { answer, error: "" };
}
async function readFeedback(projectRoot) {
  const invalid2 = [];
  const latest = /* @__PURE__ */ new Map();
  let dir;
  try {
    dir = join24(await realpath(projectRoot), ".notched", "feedback");
  } catch {
    return { answers: [], invalid: invalid2 };
  }
  let names;
  try {
    names = (await readdir6(dir)).filter((name) => name.endsWith(".jsonl")).sort();
  } catch {
    return { answers: [], invalid: invalid2 };
  }
  for (const name of names) {
    const runId = name.slice(0, -".jsonl".length);
    if (!RUN_ID2.test(runId)) {
      invalid2.push({ file: name, line: 0, error: "The file name is not a run id." });
      continue;
    }
    let text4;
    try {
      const info = await lstat2(join24(dir, name));
      if (info.isSymbolicLink() || !info.isFile() || info.size > MAX_FILE_BYTES2) {
        invalid2.push({ file: name, line: 0, error: "The feedback file is not a regular file of a readable size." });
        continue;
      }
      text4 = await readFile23(join24(dir, name), "utf8");
    } catch {
      invalid2.push({ file: name, line: 0, error: "The feedback file could not be read." });
      continue;
    }
    text4.split("\n").slice(0, MAX_LINES).forEach((line, index) => {
      if (line.trim().length === 0) return;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        invalid2.push({ file: name, line: index + 1, error: "The line is not valid JSON." });
        return;
      }
      const result2 = view2(parsed);
      if (result2.answer === null) {
        invalid2.push({ file: name, line: index + 1, error: result2.error });
        return;
      }
      if (result2.answer.runId !== runId) {
        invalid2.push({ file: name, line: index + 1, error: "runId does not match the file name." });
        return;
      }
      latest.set(result2.answer.key, result2.answer);
    });
  }
  return { answers: [...latest.values()].sort((left, right) => Date.parse(right.at) - Date.parse(left.at)), invalid: invalid2 };
}
async function readRunFeedback(projectRoot, runId) {
  const all = await readFeedback(projectRoot);
  return { answers: all.answers.filter((answer) => answer.runId === runId), invalid: all.invalid.filter((item) => item.file === `${runId}.jsonl`) };
}
async function appendFeedback(projectRoot, input) {
  if (!RUN_ID2.test(input.runId)) throw new Error("runId is not a valid run id.");
  if (!FEEDBACK_KINDS.includes(input.kind)) throw new Error("kind is not a valid intervention kind.");
  if (!FEEDBACK_VERDICTS.includes(input.verdict)) throw new Error("verdict must be right or wrong.");
  const note = typeof input.note === "string" ? input.note.trim() : "";
  if (note.length > MAX_NOTE) throw new Error(`The note is longer than ${MAX_NOTE} characters.`);
  const live = input.kind === "live-block" || input.kind === "live-nudge";
  if (live) {
    if (!isIso(input.eventReceivedAt)) throw new Error("A live intervention needs eventReceivedAt (ISO UTC).");
    if (typeof input.rule !== "string" || input.rule.trim().length === 0 || input.rule.length > 200) throw new Error("A live intervention needs a rule (200 characters or fewer).");
  } else {
    if (!Number.isSafeInteger(input.attempt) || input.attempt < 1) throw new Error("A Stop-gate or final-review answer needs a positive integer attempt.");
    if (input.kind === "final-review" && (typeof input.requirementId !== "string" || input.requirementId.trim().length === 0 || input.requirementId.length > 200)) {
      throw new Error("A final-review answer needs a requirementId.");
    }
  }
  const answer = {
    key: "",
    runId: input.runId,
    kind: input.kind,
    verdict: input.verdict,
    note: note.length > 0 ? note : null,
    at: (/* @__PURE__ */ new Date()).toISOString(),
    attempt: live ? null : input.attempt,
    eventReceivedAt: live ? input.eventReceivedAt : null,
    rule: live ? input.rule : null,
    requirementId: input.kind === "final-review" ? input.requirementId : null
  };
  answer.key = feedbackKey(answer);
  const root = await realpath(projectRoot);
  const notched = join24(root, ".notched");
  const existing = await lstat2(notched).catch(() => void 0);
  if (existing?.isSymbolicLink()) throw new Error(".notched is a symlink; refusing to write feedback through it.");
  if (existing && !existing.isDirectory()) throw new Error(".notched is not a directory; refusing to write feedback.");
  const dir = join24(notched, "feedback");
  await mkdir19(dir, { recursive: true });
  const dirReal = await realpath(dir);
  const rel = relative2(root, dirReal);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || rel.startsWith(sep)) throw new Error("The feedback directory resolves outside the project root.");
  const file = join24(dirReal, `${input.runId}.jsonl`);
  const fileInfo = await lstat2(file).catch(() => void 0);
  if (fileInfo?.isSymbolicLink()) throw new Error("The feedback file is a symlink; refusing to write through it.");
  if (fileInfo && !fileInfo.isFile()) throw new Error("The feedback file is not a regular file.");
  if (fileInfo && fileInfo.size > MAX_FILE_BYTES2) throw new Error("The feedback file is too large to append to safely.");
  const line = `${JSON.stringify({
    schema: FEEDBACK_SCHEMA,
    runId: answer.runId,
    kind: answer.kind,
    verdict: answer.verdict,
    ...answer.note !== null ? { note: answer.note } : {},
    at: answer.at,
    ...answer.attempt !== null ? { attempt: answer.attempt } : {},
    ...answer.eventReceivedAt !== null ? { eventReceivedAt: answer.eventReceivedAt } : {},
    ...answer.rule !== null ? { rule: answer.rule } : {},
    ...answer.requirementId !== null ? { requirementId: answer.requirementId } : {}
  })}
`;
  await appendFile4(file, line, "utf8");
  return answer;
}
function feedbackSummary(answers, windowStart) {
  const inWindow = answers.filter((answer) => answer.kind !== "asked-for").filter((answer) => windowStart === null || Date.parse(answer.at) >= windowStart);
  const byKind = FEEDBACK_KINDS.map((kind) => {
    const items = inWindow.filter((answer) => answer.kind === kind);
    return { kind, answered: items.length, wrong: items.filter((answer) => answer.verdict === "wrong").length };
  }).filter((row) => row.answered > 0);
  return {
    answered: inWindow.length,
    wrong: inWindow.filter((answer) => answer.verdict === "wrong").length,
    byKind
  };
}

// src/runDetail.ts
var RUN_ID3 = /^[A-Za-z0-9_-]{1,128}$/;
var VERDICTS = /* @__PURE__ */ new Set(["PASS", "FAIL", "UNKNOWN", "SKIPPED"]);
async function resolveStateDir(projectRoot) {
  const rootReal = await realpath2(projectRoot);
  const stateDir = join25(rootReal, ".notched", "claude-code");
  const stateReal = await realpath2(stateDir);
  if (!within(rootReal, stateReal)) throw new Error("The Claude Code state directory resolves outside the project root.");
  return stateReal;
}
function within(base, target) {
  const pathFromBase = relative3(base, target);
  return pathFromBase === "" || !pathFromBase.startsWith(`..${sep2}`) && pathFromBase !== ".." && !isAbsolute2(pathFromBase);
}
function isRecord7(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function readGate(value) {
  if (value === void 0) return { gate: null, errors: [] };
  if (!isRecord7(value)) return { gate: null, errors: ["The run's gate field is not an object; nothing is shown from it."] };
  const errors = [];
  const blocks = value["blocks"];
  if (!Number.isSafeInteger(blocks) || blocks < 0) errors.push("gate.blocks must be a non-negative integer.");
  const lastVerdict = value["lastVerdict"];
  if (typeof lastVerdict !== "string" || !VERDICTS.has(lastVerdict)) errors.push("gate.lastVerdict must be PASS, FAIL, UNKNOWN, or SKIPPED.");
  const reasons = value["reasons"];
  if (!Array.isArray(reasons) || !reasons.every((reason) => typeof reason === "string")) errors.push("gate.reasons must be a list of strings.");
  const receiptPath = value["receiptPath"];
  if (receiptPath !== void 0 && typeof receiptPath !== "string") errors.push("gate.receiptPath must be a string.");
  const repeats = value["repeats"];
  if (repeats !== void 0 && (!Number.isSafeInteger(repeats) || repeats < 0)) errors.push("gate.repeats must be a non-negative integer.");
  if (errors.length > 0) return { gate: null, errors };
  return {
    gate: {
      blocks,
      lastVerdict,
      reasons: [...reasons],
      receiptPath: typeof receiptPath === "string" ? receiptPath : null,
      repeats: typeof repeats === "number" ? repeats : null,
      caught: Array.isArray(value["caught"]) ? value["caught"].filter(isCaughtItem) : []
    },
    errors: []
  };
}
function isCaughtItem(value) {
  return isRecord7(value) && ["tests-removed", "tests-switched-off", "checks-changed"].includes(value["kind"]) && Array.isArray(value["names"]) && value["names"].length > 0 && value["names"].every((name) => typeof name === "string") && Number.isSafeInteger(value["count"]) && Number.isSafeInteger(value["attempt"]) && value["attempt"] > 0;
}
function readSetup(value) {
  if (!isRecord7(value)) return null;
  const profile = isRecord7(value["profile"]) ? value["profile"] : void 0;
  const requirements = value["requirements"];
  const finalReviewRaw = value["finalReview"];
  const blockOn = isRecord7(finalReviewRaw) ? finalReviewRaw["blockOn"] : void 0;
  return {
    profile: profile && typeof profile["profileId"] === "string" && typeof profile["version"] === "string" && typeof profile["intensityId"] === "string" ? {
      profileId: profile["profileId"],
      version: profile["version"],
      intensityId: profile["intensityId"],
      packageHash: typeof profile["packageHash"] === "string" ? profile["packageHash"] : ""
    } : null,
    plan: value["plan"] === true,
    supervise: value["supervise"] === true,
    gate: value["gate"] === true,
    requirements: requirements === "required" || requirements === "advisory" ? requirements : null,
    finalReview: blockOn === "contradicted" || blockOn === "unverified" ? { blockOn } : null,
    notes: Array.isArray(value["notes"]) ? value["notes"].filter((note) => typeof note === "string") : []
  };
}
var RECEIPT_ATTEMPT = /\.attempt-(\d+)\.receipt\.json$/;
var receiptListings = /* @__PURE__ */ new Map();
async function receiptNames(dir) {
  const { mtimeMs } = await stat5(dir);
  const cached = receiptListings.get(dir);
  if (cached && cached.mtimeMs === mtimeMs) return cached.names;
  const names = await readdir7(dir);
  receiptListings.set(dir, { mtimeMs, names });
  return names;
}
async function readAttempts(stateDir, runId) {
  const dir = join25(stateDir, "receipts");
  let names;
  try {
    names = (await receiptNames(dir)).filter((name) => name.startsWith(`${runId}.attempt-`) && RECEIPT_ATTEMPT.test(name)).sort();
  } catch {
    return [];
  }
  const attempts = [];
  for (const name of names) {
    const match = RECEIPT_ATTEMPT.exec(name);
    const attempt = match ? Number(match[1]) : NaN;
    if (!Number.isSafeInteger(attempt) || attempt < 1) continue;
    let verdict = null;
    try {
      const text4 = await readFile24(join25(dir, name), "utf8");
      const parsed = JSON.parse(text4);
      const receipt = isRecord7(parsed) && isRecord7(parsed["receipt"]) ? parsed["receipt"] : void 0;
      const gate = receipt && isRecord7(receipt["gate"]) ? receipt["gate"] : void 0;
      const value = gate ? gate["verdict"] : void 0;
      if (value === "PASS" || value === "FAIL" || value === "UNKNOWN" || value === "SKIPPED") verdict = value;
    } catch {
      verdict = null;
    }
    attempts.push({
      attempt,
      verdict,
      blocked: verdict === "FAIL" || verdict === "UNKNOWN",
      receiptPath: `.notched/claude-code/receipts/${name}`
    });
  }
  attempts.sort((left, right) => left.attempt - right.attempt);
  return attempts;
}
async function resolveReceiptFile(projectRoot, receiptPath) {
  const stateDir = await resolveStateDir(projectRoot);
  const absolute = resolve8(projectRoot, receiptPath);
  if (!within(stateDir, absolute)) throw new Error("The recorded receipt path resolves outside the Claude Code state directory.");
  if (!absolute.endsWith(".receipt.json")) throw new Error("The recorded receipt path is not a .receipt.json file.");
  try {
    const real = await realpath2(absolute);
    if (!within(stateDir, real)) throw new Error("The recorded receipt path resolves outside the Claude Code state directory.");
    return { absolute: real, exists: true };
  } catch (error) {
    if (error.code === "ENOENT") return { absolute, exists: false };
    throw error;
  }
}
var verifiedReceipts = /* @__PURE__ */ new Map();
var MAX_VERIFIED = 5e3;
function verifyEnvelope(content) {
  const known = verifiedReceipts.get(content);
  if (known) return known;
  if (verifiedReceipts.size >= MAX_VERIFIED) verifiedReceipts.clear();
  const result2 = verifyEnvelopeNow(content);
  verifiedReceipts.set(content, result2);
  return result2;
}
async function verifyEnvelopeNow(content) {
  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch {
    return { verification: { valid: false, reason: "The receipt file is not valid JSON." }, envelope: null, checks: [] };
  }
  if (isRecord7(parsed) && parsed["format"] === "notched.receipt/2") {
    const checks2 = readReceiptChecks(parsed["receipt"]);
    const result2 = await verifyReceiptV2(parsed);
    return {
      verification: { valid: result2.valid, reason: result2.reason, format: "2.x", verdictForReader: result2.verdictForReader, understood: result2.understood, signatures: result2.signatures.length },
      envelope: null,
      checks: checks2
    };
  }
  if (!isRecord7(parsed) || !isRecord7(parsed["receipt"]) || !isRecord7(parsed["integrity"])) {
    return { verification: { valid: false, reason: "The receipt file is not a receipt envelope." }, envelope: null, checks: [] };
  }
  const envelope = parsed;
  const checks = readReceiptChecks(parsed["receipt"]);
  try {
    const result2 = verifyLocalReceipt(envelope);
    return { verification: { valid: result2.valid, reason: result2.reason, format: "1.x" }, envelope, checks };
  } catch (error) {
    return { verification: { valid: false, reason: `Receipt verification could not run: ${error instanceof Error ? error.message : String(error)}` }, envelope, checks };
  }
}
function isModelJudgment(summary, evidenceRefs = []) {
  return summary.startsWith("Model judgment") || summary.startsWith("Evaluator '") || evidenceRefs.some((ref) => ref.includes("/claude-code/evaluators/"));
}
function readReceiptChecks(receipt) {
  if (!isRecord7(receipt) || !Array.isArray(receipt["verification"])) return [];
  const checks = [];
  for (const entry of receipt["verification"]) {
    if (!isRecord7(entry) || typeof entry["id"] !== "string") continue;
    const status2 = entry["status"];
    if (status2 !== "PASS" && status2 !== "FAIL" && status2 !== "UNKNOWN") continue;
    const summary = typeof entry["summary"] === "string" ? entry["summary"] : "";
    const judgment = entry["id"].startsWith("profile-") && (summary.startsWith("Model judgment") || summary.startsWith("Evaluator '"));
    checks.push({ id: entry["id"], status: status2, summary, ...judgment ? { judgment: true } : {} });
  }
  for (const entry of Array.isArray(receipt["evaluators"]) ? receipt["evaluators"] : []) {
    if (!isRecord7(entry) || typeof entry["id"] !== "string" || !isRecord7(entry["result"])) continue;
    const result2 = entry["result"];
    const status2 = result2["status"];
    if (status2 !== "PASS" && status2 !== "FAIL" && status2 !== "UNKNOWN") continue;
    if (checks.some((check) => check.id === entry["id"])) continue;
    const summary = typeof result2["summary"] === "string" ? result2["summary"] : "";
    const refs = Array.isArray(result2["evidenceRefs"]) ? result2["evidenceRefs"].map(String) : [];
    checks.push({ id: entry["id"], status: status2, summary, ...isModelJudgment(summary, refs) ? { judgment: true } : {} });
  }
  return checks;
}
var ABANDONED_AFTER_MS = 6 * 60 * 60 * 1e3;
function lastActivity(run5) {
  const times = [run5.startedAt];
  if (Array.isArray(run5.continuedAt)) {
    for (const item of run5.continuedAt) if (typeof item === "string") times.push(item);
  }
  if (Array.isArray(run5.messages)) {
    for (const item of run5.messages) if (isRecord7(item) && typeof item.at === "string") times.push(item.at);
  }
  return Math.max(...times.map((time2) => Date.parse(time2)).filter((value) => Number.isFinite(value)));
}
async function readRunDetail(projectRoot, runId) {
  if (!RUN_ID3.test(runId)) throw new Error("runId is not a valid run id.");
  const stateDir = await resolveStateDir(projectRoot);
  const run5 = await new RunStore(stateDir).loadRun(runId);
  if (!run5) throw new Error(`No run '${runId}' was found in this project's Claude Code state.`);
  const council = await readCouncilRecord(stateDir, runId);
  const requirements = Array.isArray(run5.requirements) ? run5.requirements.map((item) => ({ id: item.id, description: item.description })) : [];
  const report = await readRequirementReport(stateDir, runId, requirements);
  const reported = new Map(report.state === "ok" ? report.results.map((result2) => [result2.requirementId, result2]) : []);
  const reportRows = requirements.map((requirement) => {
    const result2 = reported.get(requirement.id);
    if (result2) return { id: requirement.id, description: requirement.description, status: result2.status, summary: result2.summary, reportedByAgent: true };
    return {
      id: requirement.id,
      description: requirement.description,
      status: "UNKNOWN",
      summary: report.state === "missing" ? "No report was written for this run, so this requirement is UNKNOWN." : report.state === "invalid" ? "The report is invalid, so nothing from it is shown as fact; this requirement is UNKNOWN." : "The report did not cover this requirement, so it is UNKNOWN.",
      reportedByAgent: false
    };
  });
  const { gate, errors: gateErrors } = readGate(run5.gate);
  let receipt = null;
  if (gate?.receiptPath) {
    try {
      const resolved = await resolveReceiptFile(projectRoot, gate.receiptPath);
      let verification = null;
      let checks = [];
      if (resolved.exists) {
        const content = await readFile24(resolved.absolute, "utf8");
        const verified = await verifyEnvelope(content);
        verification = verified.verification;
        checks = verified.checks;
      }
      receipt = { path: gate.receiptPath, exists: resolved.exists, verification, checks };
    } catch (error) {
      receipt = { path: gate.receiptPath, exists: false, verification: { valid: false, reason: error instanceof Error ? error.message : String(error) }, checks: [] };
    }
  }
  const endedAt = typeof run5.endedAt === "string" ? run5.endedAt : null;
  const end = endedAt ?? (/* @__PURE__ */ new Date()).toISOString();
  const [attempts, finalReview, feedback] = await Promise.all([
    readAttempts(stateDir, run5.runId),
    readFinalReviews(stateDir, run5.runId),
    readRunFeedback(projectRoot, run5.runId)
  ]);
  return {
    runId: run5.runId,
    flowId: run5.flowId,
    sessionId: run5.sessionId,
    status: run5.status,
    startedAt: run5.startedAt,
    endedAt,
    endReason: typeof run5.endReason === "string" ? run5.endReason : null,
    durationMs: Math.max(0, Date.parse(end) - Date.parse(run5.startedAt)),
    prompt: { sha256: run5.prompt.sha256, length: run5.prompt.length, shortHash: `${run5.prompt.sha256.slice(0, 19)}\u2026` },
    requirements,
    planProblem: typeof run5.planProblem === "string" ? run5.planProblem : null,
    setup: readSetup(run5.setup),
    setupProblem: typeof run5.setupProblem === "string" && run5.setupProblem.trim().length > 0 ? run5.setupProblem : null,
    council,
    report,
    reportRows,
    gate,
    gateErrors,
    receipt,
    attempts,
    finalReview,
    feedback,
    continuedAt: Array.isArray(run5.continuedAt) ? run5.continuedAt.filter((item) => typeof item === "string") : [],
    abandoned: run5.status === "active" && Date.now() - lastActivity(run5) > ABANDONED_AFTER_MS,
    messages: Array.isArray(run5.messages) ? run5.messages.flatMap((item) => isRecord7(item) && typeof item.at === "string" ? [{ at: item.at, added: Array.isArray(item.requirementIds) ? item.requirementIds.length : 0 }] : []) : []
  };
}
async function readReceiptFile(projectRoot, receiptPath) {
  const resolved = await resolveReceiptFile(projectRoot, receiptPath);
  if (!resolved.exists) throw new Error("The recorded receipt file does not exist.");
  const content = await readFile24(resolved.absolute, "utf8");
  const verified = await verifyEnvelope(content);
  return { path: receiptPath, content, verification: verified.verification, checks: verified.checks };
}

// src/library.ts
import { existsSync as existsSync5 } from "node:fs";
import { dirname as dirname9, join as join26 } from "node:path";
import { fileURLToPath as fileURLToPath3 } from "node:url";
var HERE = dirname9(fileURLToPath3(import.meta.url));
function builtInLibraryDir2() {
  const candidates = [
    join26(HERE, "..", "library"),
    join26(HERE, "..", "..", "..", "packages", "profiles", "library")
  ];
  return candidates.find((path) => existsSync5(path));
}
function listedLibrary() {
  const builtInDir = builtInLibraryDir2();
  return builtInDir ? listLibrary({ builtInDir }) : listLibrary();
}
function editionForSelection(selection, entries) {
  const entry = entries.find((item) => item.profileId === selection.profileId && item.version === selection.version);
  const edition = entry?.intensities.find((intensity) => intensity.id === selection.intensityId);
  if (!entry || !edition) {
    return {
      profileId: selection.profileId,
      version: selection.version,
      intensityId: selection.intensityId,
      editionId: `${selection.profileId}@${selection.version}/${selection.intensityId}`,
      editionName: `${selection.profileId} ${selection.version} \xB7 ${selection.intensityId}`,
      found: false
    };
  }
  return {
    profileId: entry.profileId,
    version: entry.version,
    intensityId: edition.id,
    editionId: edition.editionId,
    editionName: edition.editionName,
    found: true
  };
}

// src/modelCalls.ts
import { readFile as readFile25 } from "node:fs/promises";
var count = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null;
var amount = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
var text3 = (value) => typeof value === "string" ? value : "";
var isRecord8 = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
async function readRunModelCalls(projectRoot, receipts) {
  const view3 = {
    steps: [],
    totals: { calls: 0, inputTokens: 0, outputTokens: 0, ownKeyCostUsd: 0, ownKeyCalls: 0, ownKeyCallsWithoutCost: 0, planCalls: 0, planAllowanceShare: 0, unknownBillingCalls: 0 },
    olderReceipts: 0,
    unreadable: []
  };
  for (const { path, attempt } of receipts) {
    let parsed;
    try {
      const resolved = await resolveReceiptFile(projectRoot, path);
      if (!resolved.exists) continue;
      parsed = JSON.parse(await readFile25(resolved.absolute, "utf8"));
    } catch {
      view3.unreadable.push(path);
      continue;
    }
    if (!isRecord8(parsed) || parsed["format"] !== "notched.receipt/2") {
      view3.olderReceipts += 1;
      continue;
    }
    const verified = await verifyReceiptV2(parsed);
    if (!verified.valid) {
      view3.unreadable.push(path);
      continue;
    }
    const receipt = parsed["receipt"];
    for (const step of Array.isArray(receipt["steps"]) ? receipt["steps"] : []) {
      if (!isRecord8(step) || step["kind"] === "step") continue;
      const calls = [];
      for (const call2 of Array.isArray(step["calls"]) ? step["calls"] : []) {
        if (!isRecord8(call2)) continue;
        const billing = isRecord8(call2["billing"]) ? call2["billing"] : {};
        const kind = billing["kind"] === "own-key" || billing["kind"] === "plan" ? billing["kind"] : "unknown";
        calls.push({
          provider: text3(call2["provider"]),
          model: text3(call2["model"]),
          inputTokens: count(call2["inputTokens"]),
          outputTokens: count(call2["outputTokens"]),
          durationMs: count(call2["durationMs"]),
          billing: kind,
          costUsd: kind === "own-key" ? amount(billing["costUsd"]) : null,
          allowanceShare: kind === "plan" ? amount(billing["allowanceShare"]) : null
        });
      }
      view3.steps.push({ attempt, id: text3(step["id"]), kind: text3(step["kind"]), executor: text3(step["executor"]), status: text3(step["status"]), startedAt: text3(step["startedAt"]), calls });
      for (const call2 of calls) {
        const totals = view3.totals;
        totals.calls += 1;
        totals.inputTokens += call2.inputTokens ?? 0;
        totals.outputTokens += call2.outputTokens ?? 0;
        if (call2.billing === "own-key") {
          totals.ownKeyCalls += 1;
          if (call2.costUsd === null) totals.ownKeyCallsWithoutCost += 1;
          else totals.ownKeyCostUsd += call2.costUsd;
        } else if (call2.billing === "plan") {
          totals.planCalls += 1;
          totals.planAllowanceShare += call2.allowanceShare ?? 0;
        } else {
          totals.unknownBillingCalls += 1;
        }
      }
    }
  }
  view3.steps.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
  return view3;
}

// src/receiptsList.ts
var RUN_ID4 = /^[A-Za-z0-9_-]{1,128}$/;
var MAX_ROWS = 300;
var PERIODS = { "7d": 7, "30d": 30, all: null };
var LIMITATION_MEANINGS = {
  ...Object.fromEntries(LIMITATION_CODES.map((item) => [item.code, item.meaning])),
  other: "A limitation no code covers yet.",
  "said-by-v1": "A sentence kept from a converted 1.x receipt.",
  "converted-from-v1": "Converted from an older 1.x receipt."
};
var receiptRoutes = async (url, method, _request, response, h) => {
  if (method !== "GET" || !url.pathname.startsWith("/api/receipts")) return false;
  if (url.pathname === "/api/receipts") {
    const periodParam = url.searchParams.get("period") ?? "7d";
    if (!(periodParam in PERIODS)) h.fail(400, "period must be 7d, 30d, or all.");
    const projects = await knownProjects(h.projectRoot);
    const only = url.searchParams.get("project");
    const chosen = only ? projects.filter((project) => projectKey(project.path) === projectKey(only)) : projects;
    if (only && chosen.length === 0) h.fail(400, "project must be one of the projects Notched has run in.");
    const rows = await listReceiptRows(chosen, periodParam);
    h.sendJson(response, 200, { period: periodParam, projects: projects.map(({ path, name }) => ({ path, name })), rows: rows.slice(0, MAX_ROWS), truncated: rows.length > MAX_ROWS, limitationMeanings: LIMITATION_MEANINGS });
    return true;
  }
  if (url.pathname === "/api/receipts/one" || url.pathname === "/api/receipts/raw") {
    const { project, runId } = await validTarget(url, h);
    const detail = await readRunDetail(project.path, runId).catch((error) => h.fail(404, error instanceof Error ? error.message : String(error)));
    const receiptPath = await receiptFor(project.path, detail);
    if (url.pathname === "/api/receipts/raw") {
      if (!receiptPath) return h.fail(404, "This run has no receipt.");
      const file = await readReceiptFile(project.path, receiptPath);
      response.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "content-disposition": `attachment; filename="${runId}.receipt.json"`,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff"
      });
      response.end(file.content);
      return true;
    }
    h.sendJson(response, 200, await buildReport(project, detail, receiptPath));
    return true;
  }
  return false;
};
async function knownProjects(currentRoot) {
  const seen = await readSeenProjects();
  const list = [];
  const keys = /* @__PURE__ */ new Set();
  for (const candidate of [{ path: currentRoot }, ...seen]) {
    const key2 = projectKey(candidate.path);
    if (keys.has(key2)) continue;
    keys.add(key2);
    try {
      if (!(await stat6(candidate.path)).isDirectory()) continue;
    } catch {
      continue;
    }
    list.push({ path: resolve9(candidate.path), name: candidate.path.split(/[\\/]/).filter(Boolean).at(-1) ?? candidate.path });
  }
  return list;
}
async function resolveKnownProject(currentRoot, requested) {
  return (await knownProjects(currentRoot)).find((item) => projectKey(item.path) === projectKey(requested))?.path;
}
async function validTarget(url, h) {
  const runId = url.searchParams.get("runId") ?? "";
  if (!RUN_ID4.test(runId)) h.fail(400, "runId is not a valid run id.");
  const requested = url.searchParams.get("project") ?? "";
  if (!requested.trim()) h.fail(400, "project is required.");
  const project = (await knownProjects(h.projectRoot)).find((item) => projectKey(item.path) === projectKey(requested));
  if (!project) h.fail(400, "project must be one of the projects Notched has run in.");
  return { project, runId };
}
async function listReceiptRows(projects, period) {
  const days = PERIODS[period];
  const since = days === null ? 0 : Date.now() - days * 864e5;
  const library = await listedLibrary();
  const chickens = await showChicken();
  const rows = [];
  for (const project of projects) {
    let stateDir;
    try {
      stateDir = await resolveStateDir(project.path);
    } catch {
      continue;
    }
    const files = await readdir8(join27(stateDir, "runs")).catch(() => []);
    const dated = [];
    for (const file of files) {
      if (!file.endsWith(".json")) continue;
      const runId = file.slice(0, -5);
      if (!RUN_ID4.test(runId)) continue;
      const info = await stat6(join27(stateDir, "runs", file)).catch(() => null);
      if (info && info.mtimeMs >= since) dated.push({ runId, time: info.mtimeMs });
    }
    dated.sort((a, b) => b.time - a.time);
    for (const { runId } of dated.slice(0, MAX_ROWS + 1)) {
      let detail;
      try {
        detail = await readRunDetail(project.path, runId);
      } catch {
        continue;
      }
      if (Date.parse(detail.startedAt) < since) continue;
      const receiptPath = await receiptFor(project.path, detail);
      const outcome = receiptPath ? await receiptOutcome(project.path, receiptPath) : null;
      const edition = detail.setup?.profile ? editionForSelection(detail.setup.profile, library.entries).editionName : null;
      const chicken = chickens ? chickenFor(detail, outcome?.verdict ?? null) : null;
      rows.push({
        ...chicken ? { chicken } : {},
        project: project.path,
        projectName: project.name,
        runId,
        startedAt: detail.startedAt,
        endedAt: detail.endedAt,
        running: detail.status === "active" && !detail.abandoned,
        abandoned: detail.abandoned,
        edition,
        verdict: outcome?.verdict ?? null,
        notChecked: outcome?.notChecked ?? false,
        receiptPath,
        why: outcome?.notChecked ? outcome.reason : receiptPath ? null : whyNoReceipt(detail),
        blocks: detail.gate?.blocks ?? 0,
        gateVerdict: detail.gate?.lastVerdict ?? null,
        endReason: detail.endReason ?? null,
        gateRepeats: detail.gate?.repeats ?? 0,
        setupProblem: detail.setupProblem ?? null,
        planned: detail.requirements?.length ?? 0,
        advisory: detail.setup?.requirements === "advisory",
        limitations: outcome?.limitations ?? []
      });
    }
  }
  rows.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  return rows;
}
async function receiptFor(projectRoot, detail) {
  if (detail.receipt?.exists) return detail.receipt.path;
  const notChecked = `.notched/claude-code/receipts/${detail.runId}.not-checked.receipt.json`;
  try {
    const resolved = await resolveReceiptFile(projectRoot, notChecked);
    return resolved.exists ? notChecked : null;
  } catch {
    return null;
  }
}
async function receiptOutcome(projectRoot, receiptPath) {
  try {
    const file = await readReceiptFile(projectRoot, receiptPath);
    const receipt = JSON.parse(file.content).receipt ?? {};
    const gate = receipt["gate"];
    const verdict = gate?.verdict === "PASS" || gate?.verdict === "FAIL" || gate?.verdict === "UNKNOWN" ? gate.verdict : null;
    const outcome = receipt["outcome"];
    const notChecked = outcome?.kind === "not-checked";
    const limitations = [...new Set(codedLimitations(receipt["limitations"]).map((item) => item.code))];
    return { verdict, notChecked, reason: limitations.includes("skipped-by-user") ? "You left Notched out of this message." : notChecked ? plainNotChecked(typeof outcome?.reason === "string" ? outcome.reason : "") : null, limitations };
  } catch {
    return { verdict: null, notChecked: false, reason: null, limitations: [] };
  }
}
function plainNotChecked(reason) {
  const words = {
    "no-change": "Nothing changed, so there was nothing to check.",
    "no-checks": "No checks were found in this project, so Notched could not check the work.",
    "no-gate-step": "This run had no final check.",
    "session-ended": "The session ended before the agent stopped, so Notched never checked.",
    superseded: "A new prompt started before this one was checked."
  };
  return words[reason] ?? (reason || "Notched did not check this run.");
}
function codedLimitations(value) {
  const out = [];
  for (const item of Array.isArray(value) ? value : []) {
    if (typeof item === "string") {
      const code = limitationCode(item);
      if (code !== null) out.push({ code, text: item });
    } else if (item && typeof item === "object" && typeof item["text"] === "string") {
      const entry = item;
      out.push({ code: typeof entry["code"] === "string" ? entry["code"] : "other", text: entry["text"] });
    }
  }
  return out;
}
function whyNoReceipt(detail) {
  if (detail.abandoned) return "Never finished: nothing happened in this run for over 6 hours, so the agent never reached the stop and nothing was checked. Usually the session was closed first.";
  if (detail.status === "active") return "Still running. Notched checks when the agent stops.";
  if (detail.setup && detail.setup.gate === false) return "This Profile has no final check.";
  const reason = detail.gate?.reasons.join(" ") ?? "";
  if (detail.gate?.lastVerdict === "SKIPPED") {
    if (/did not change|no file-editing tool/i.test(reason)) return "Nothing changed, so there was nothing to check.";
    if (/no checks|no notched\.config\.json|no test or typecheck/i.test(reason)) return "No checks were found, so Notched could not check the work.";
    return reason || "Notched skipped the check.";
  }
  if (detail.gate?.receiptPath) return "The receipt file is missing.";
  if (detail.endReason === "session-ended") return "The session ended before the agent stopped, so Notched never checked.";
  if (detail.endReason === "superseded") return "A new prompt started before Notched checked this one.";
  return "Stopped before Notched could check.";
}
async function buildReport(project, detail, receiptPath) {
  const library = await listedLibrary();
  const edition = detail.setup?.profile ? editionForSelection(detail.setup.profile, library.entries) : null;
  const base = {
    project: project.path,
    projectName: project.name,
    runId: detail.runId,
    startedAt: detail.startedAt,
    endedAt: detail.endedAt,
    running: detail.status === "active" && !detail.abandoned,
    abandoned: detail.abandoned,
    edition: edition ? { name: edition.editionName, id: edition.editionId } : null,
    gateReasons: detail.gate?.reasons ?? [],
    blocks: detail.gate?.blocks ?? 0,
    setupProblem: detail.setupProblem,
    planProblem: detail.planProblem,
    continuedAt: detail.continuedAt,
    messages: detail.messages,
    // Every receipt of the run: each gate attempt's, and a not-checked one.
    modelCalls: await readRunModelCalls(project.path, [
      ...detail.attempts.map((item) => ({ path: item.receiptPath, attempt: item.attempt })),
      ...receiptPath && !detail.attempts.some((item) => item.receiptPath === receiptPath) ? [{ path: receiptPath, attempt: null }] : []
    ])
  };
  if (!receiptPath) return { ...base, receipt: null, why: whyNoReceipt(detail) };
  const file = await readReceiptFile(project.path, receiptPath);
  let envelope = {};
  try {
    envelope = JSON.parse(file.content);
  } catch {
    envelope = {};
  }
  const receipt = envelope.receipt ?? {};
  const v2 = file.verification?.format === "2.x";
  const gate = receipt["gate"] ?? {};
  const outcome = receipt["outcome"];
  const descriptions = new Map(detail.requirements.map((item) => [item.id, item.description]));
  const requirements = asArray(receipt["requirements"]).map((item) => ({
    id: str(item["id"]),
    status: str(item["status"]),
    summary: str(item["summary"]),
    description: descriptions.get(str(item["id"])) ?? (typeof item["claim"] === "string" ? item["claim"] : null)
  }));
  const provenance = /* @__PURE__ */ new Map();
  for (const item of asArray(receipt["evidence"])) {
    const prov = item["provenance"];
    if (prov && typeof prov === "object" && typeof prov["checkId"] === "string") provenance.set(str(prov["checkId"]), prov);
  }
  const checks = asArray(receipt["verification"]).map((item) => {
    const prov = provenance.get(str(item["id"]));
    const argv = Array.isArray(prov?.["argv"]) ? prov["argv"].map(String).join(" ") : null;
    const refs = Array.isArray(item["evidenceRefs"]) ? item["evidenceRefs"].map(String) : [];
    return {
      id: str(item["id"]),
      status: str(item["status"]),
      summary: str(item["summary"]),
      command: argv,
      durationMs: typeof prov?.["durationMs"] === "number" ? prov["durationMs"] : null,
      evidence: refs[0] ?? null
    };
  });
  const evaluators = asArray(receipt["evaluators"]).map((item) => {
    const result2 = item["result"] ?? {};
    const refs = Array.isArray(result2["evidenceRefs"]) ? result2["evidenceRefs"].map(String) : [];
    const summary = str(result2["summary"]);
    return { id: str(item["id"]), status: str(result2["status"]), summary, required: result2["required"] === true, modelJudgment: str(item["id"]).startsWith("supervisor-") || isModelJudgment(summary, refs) };
  });
  const lastReview = detail.finalReview.attempts.at(-1);
  const review = lastReview ? {
    status: lastReview.status,
    blockOn: lastReview.blockOn,
    reasons: lastReview.reasons,
    findings: lastReview.findings.map((finding) => ({ requirementId: finding.requirementId, status: finding.status, claimStatus: finding.claimStatus, reason: finding.reason }))
  } : null;
  const profile = receipt["profile"] ?? null;
  const attestation = envelope.attestation ?? {};
  const signatureCount = file.verification?.signatures ?? 0;
  const signed = v2 ? signatureCount > 0 : typeof attestation["status"] === "string" && attestation["status"] !== "none";
  const valid = file.verification?.valid === true;
  const shownVerdict = v2 ? file.verification?.verdictForReader : gate.verdict;
  return {
    ...base,
    why: outcome?.kind === "not-checked" ? plainNotChecked(outcome.reason ?? "") : null,
    receipt: {
      path: receiptPath,
      schemaVersion: str(receipt["schemaVersion"]),
      verdict: shownVerdict === "PASS" || shownVerdict === "FAIL" || shownVerdict === "UNKNOWN" ? shownVerdict : null,
      gateSummary: gate.summary ?? "",
      notChecked: outcome?.kind === "not-checked",
      requirements,
      checks,
      evaluators,
      review,
      // 2.0 limitations are { code, text }; a 1.x sentence is coded here.
      limitations: codedLimitations(receipt["limitations"]),
      profile: profile ? { id: str(profile["id"]), version: str(profile["version"]), intensityId: str(profile["intensityId"]), packageHash: str(profile["packageHash"]) } : null,
      digest: str((envelope.integrity ?? {})["digest"]),
      signed,
      verification: {
        intact: valid,
        reason: file.verification?.reason ?? "",
        explanation: valid ? "It still matches the digest it was written with, so it has not changed by accident. The digest is stored in the same file, so someone who edits the file on purpose could recompute it: this does not rule out deliberate changes. And it never shows the work was correct; it records what Notched saw and checked." : `It does not match its digest: ${file.verification?.reason ?? "it could not be checked"} Something in it changed after Notched wrote it, or it could not be read. Do not rely on it.`,
        signature: v2 ? signed ? `${signatureCount} signature(s), not checked here: Desktop has no signer keys yet. Use \`notched receipt verify --keys\`.` : "Unsigned: a local receipt, not signed by anyone. Only its digest is checked." : signed ? `Signed (${str(attestation["status"])}).` : "Unsigned: a local receipt, not signed by anyone. Only its digest is checked."
      }
    }
  };
}
function asArray(value) {
  return Array.isArray(value) ? value.filter((item) => typeof item === "object" && item !== null) : [];
}
function str(value) {
  return typeof value === "string" ? value : value === void 0 || value === null ? "" : String(value);
}

// src/projectNotesView.ts
var PREVIEW_KIND = "project-note-forget";
var KEEP_KIND = "project-note-keep";
var KIND_LABEL = { check: "Checks", drift: "Where agents drifted", hotspot: "Where checks keep failing", layout: "Layout", correction: "What you said" };
async function readProjectNotesView(projectRoot) {
  const [project, notes] = await Promise.all([identifyProject(projectRoot), readProjectNotes(projectRoot)]);
  return {
    project: { path: projectRoot, name: basename2(projectRoot), recognisedBy: project.by },
    stored: "on this machine only, outside the project; never sent to Notched Hosted to be kept, never in receipts",
    notes: notes.map((note) => ({ id: note.id, kind: note.kind, kindLabel: KIND_LABEL[note.kind], text: note.text, runs: note.count, firstSeen: note.firstSeen, lastSeen: note.lastSeen, byYou: note.source === "you", suggested: note.suggested === true, shownToModels: noteShownToModels(note) }))
  };
}
async function projectFrom(value, helpers) {
  if (value === void 0 || value === null || value === "") return helpers.projectRoot;
  if (typeof value !== "string") throw helpers.fail(400, "project must be a folder path.");
  const found = await resolveKnownProject(helpers.projectRoot, value);
  if (!found) throw helpers.fail(400, "project must be one of the projects Notched has run in.");
  return found;
}
var projectNotesRoutes = async (url, method, request, response, helpers) => {
  if (url.pathname === "/api/project-notes" && method === "GET") {
    helpers.sendJson(response, 200, await readProjectNotesView(await projectFrom(url.searchParams.get("project"), helpers)));
    return true;
  }
  if (url.pathname === "/api/project-notes/forget/preview" && method === "POST") {
    const body = await helpers.readJsonBody(request);
    const projectRoot = await projectFrom(body?.["project"], helpers);
    const id = body?.["id"];
    if (typeof id !== "string") throw helpers.fail(400, "id is required.");
    const note = (await readProjectNotes(projectRoot)).find((item) => item.id === id);
    if (!note) throw helpers.fail(404, "That note is no longer there.");
    helpers.sendJson(response, 200, { token: helpers.previews.remember(PREVIEW_KIND, { projectRoot, id }), text: note.text, change: "Notched forgets this note. Later runs may learn it again if it keeps happening." });
    return true;
  }
  if (url.pathname === "/api/project-notes/keep/preview" && method === "POST") {
    const body = await helpers.readJsonBody(request);
    const projectRoot = await projectFrom(body?.["project"], helpers);
    const id = body?.["id"];
    if (typeof id !== "string") throw helpers.fail(400, "id is required.");
    const note = (await readProjectNotes(projectRoot)).find((item) => item.id === id && item.suggested);
    if (!note) throw helpers.fail(404, "That suggestion is no longer there.");
    helpers.sendJson(response, 200, { token: helpers.previews.remember(KEEP_KIND, { projectRoot, id }), text: note.text, change: "Notched keeps this as your rule for this project: the Council and Supervisor read it in every run here." });
    return true;
  }
  if (url.pathname === "/api/project-notes/keep/apply" && method === "POST") {
    const body = await helpers.readJsonBody(request);
    if (body?.["confirm"] !== true || typeof body["token"] !== "string") throw helpers.fail(400, "Keeping a note needs a preview token and confirm:true.");
    const plan = helpers.previews.take(KEEP_KIND, body["token"]);
    if (!plan) throw helpers.fail(400, "Unknown, expired, or already used preview token. Preview again.");
    await keepProjectNote(plan.projectRoot, plan.id);
    helpers.sendJson(response, 200, await readProjectNotesView(plan.projectRoot));
    return true;
  }
  if (url.pathname === "/api/project-notes/forget/apply" && method === "POST") {
    const body = await helpers.readJsonBody(request);
    if (body?.["confirm"] !== true || typeof body["token"] !== "string") throw helpers.fail(400, "Forgetting a note needs a preview token and confirm:true.");
    const plan = helpers.previews.take(PREVIEW_KIND, body["token"]);
    if (!plan) throw helpers.fail(400, "Unknown, expired, or already used preview token. Preview again.");
    await forgetProjectNote(plan.projectRoot, plan.id);
    helpers.sendJson(response, 200, await readProjectNotesView(plan.projectRoot));
    return true;
  }
  return false;
};

// src/server.ts
import { createServer } from "node:http";

// src/hostedAccount.ts
import { spawn as spawn3 } from "node:child_process";
import { createHash as createHash11, randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { join as join32 } from "node:path";

// ../../packages/models/src/env.ts
import { readFile as readFile27 } from "node:fs/promises";
import { join as join28, resolve as resolve10 } from "node:path";
var PROVIDER_SETTINGS = [
  "OPENROUTER_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "JEV_API_KEY",
  "JEV_BASE_URL",
  "NOTCHED_CUSTOM_API_KEY",
  "NOTCHED_CUSTOM_BASE_URL",
  "NOTCHED_HOSTED_TOKEN",
  "NOTCHED_HOSTED_URL"
];
var ALLOWED = new Set(PROVIDER_SETTINGS);
var SETTING_LINE = new RegExp(`^\\s*(${PROVIDER_SETTINGS.join("|")})\\s*=\\s*(.*?)\\s*$`);
async function loadProviderEnvironment(projectRoot, environment = process.env) {
  return (await collectProviderEnvironment(projectRoot, environment)).values;
}
async function describeProviderSettings(projectRoot, environment = process.env) {
  const { sources } = await collectProviderEnvironment(projectRoot, environment);
  return Object.fromEntries(PROVIDER_SETTINGS.map((name) => [name, sources[name] ?? "missing"]));
}
async function collectProviderEnvironment(projectRoot, environment) {
  const values = {};
  const sources = {};
  for (const key2 of ALLOWED) {
    const value = environment[key2];
    if (value) {
      values[key2] = value;
      sources[key2] = "environment";
    }
  }
  if (!projectRoot) return { values, sources };
  await readEnvFile(resolve10(projectRoot, ".env.local"), values, sources, "project", "project .env.local");
  await readEnvFile(join28(notchedHome(environment), ".env.local"), values, sources, "machine", "Notched's per-machine .env.local");
  return { values, sources };
}
async function readEnvFile(path, result2, sources, source, label) {
  let contents;
  try {
    contents = await readFile27(path, "utf8");
  } catch (error) {
    if (isMissing(error)) return;
    throw new Error(`Could not load provider settings from ${label}.`);
  }
  for (const line of contents.split(/\r?\n/)) {
    const match = SETTING_LINE.exec(line);
    if (!match) continue;
    const key2 = match[1];
    if (result2[key2]) continue;
    const raw = match[2];
    const value = raw.length >= 2 && (raw.startsWith('"') && raw.endsWith('"') || raw.startsWith("'") && raw.endsWith("'")) ? raw.slice(1, -1) : raw.replace(/\s+#.*$/, "");
    if (!value) continue;
    result2[key2] = value;
    sources[key2] = source;
  }
}
function isMissing(error) {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

// ../../packages/models/src/openrouter.ts
var OpenRouterProvider = class {
  constructor(options = {}) {
    this.options = options;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
  }
  options;
  id = "openrouter";
  fetchImpl;
  async complete(input) {
    const env = await (this.options.getEnvironment?.() ?? loadProviderEnvironment(this.options.projectRoot));
    if (!env.OPENROUTER_API_KEY) throw new Error("OPENROUTER_API_KEY is not configured.");
    const response = await requestWithTimeout(this.fetchImpl, `${this.options.baseUrl ?? "https://openrouter.ai/api/v1"}/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${env.OPENROUTER_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: input.model,
        messages: input.messages,
        max_tokens: input.maxOutputTokens,
        ...input.thinking ? { reasoning: { effort: input.thinking } } : {},
        ...(this.options.routing ?? "latency") === "default" ? {} : { provider: { sort: this.options.routing ?? "latency" } },
        ...input.jsonSchema ? { response_format: { type: "json_schema", json_schema: { name: input.jsonSchema.name, strict: input.jsonSchema.strict ?? true, schema: input.jsonSchema.schema } } } : {}
      })
    }, input.timeoutMs, input.signal);
    if (!response.ok) throw providerError("OpenRouter", response.status);
    const body = await response.json().catch(() => null);
    if (!isRecord9(body) || !Array.isArray(body.choices) || !isRecord9(body.choices[0]) || !isRecord9(body.choices[0].message) || typeof body.choices[0].message.content !== "string") {
      throw new Error("OpenRouter returned an invalid completion response.");
    }
    if (!isRecord9(body.usage) || !Number.isInteger(body.usage.prompt_tokens) || !Number.isInteger(body.usage.completion_tokens)) {
      throw new Error("OpenRouter response did not include actual token usage.");
    }
    const cost = typeof body.usage.cost === "number" && Number.isFinite(body.usage.cost) ? body.usage.cost : void 0;
    return {
      answer: body.choices[0].message.content,
      usage: { inputTokens: body.usage.prompt_tokens, outputTokens: body.usage.completion_tokens, ...cost !== void 0 ? { costUsd: cost } : {} },
      modelId: typeof body.model === "string" ? body.model : input.model,
      providerId: this.id,
      ...isRecord9(body.choices[0]) && typeof body.choices[0].finish_reason === "string" ? { finishReason: body.choices[0].finish_reason } : {}
    };
  }
};
async function requestWithTimeout(fetchImpl, url, init, timeoutMs, externalSignal) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("timeout")), timeoutMs);
  timer.unref();
  const signal = externalSignal ? AbortSignal.any([controller.signal, externalSignal]) : controller.signal;
  try {
    return await fetchImpl(url, { ...init, signal });
  } catch (error) {
    if (controller.signal.aborted || externalSignal?.aborted) throw new Error("Model provider request timed out.");
    throw new Error(`Model provider request failed: ${error instanceof Error ? safeMessage(error.message) : "network error"}`);
  } finally {
    clearTimeout(timer);
  }
}
function providerError(provider, status2) {
  return new Error(`${provider} request failed with HTTP ${status2}. Response details were omitted to protect credentials and prompt data.`);
}
function safeMessage(message2) {
  return message2.replace(/https?:\/\/[^\s]+/g, "<url>").slice(0, 180);
}
function isRecord9(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ../../packages/models/src/hosted.ts
var HOSTED_DEFAULT_URL = "https://api.notched.dev/v1";
var HOSTED_KINDS = ["fast", "balanced", "strong"];
var HOSTED_LIMITS = { maxMessages: 64, maxTotalChars: 4e5, maxOutputTokens: 8e3, maxTimeoutMs: 12e4 };
var PROFILE_ID2 = /^[a-z0-9][a-z0-9._\/-]{0,63}$/;
var PROFILE_VERSION5 = /^\d{1,4}\.\d{1,4}$/;
var PROFILE_STEP = /^[a-z0-9][a-z0-9._-]{0,63}$/;
function hostedProfileField(step) {
  if (!step || typeof step.profileId !== "string" || typeof step.version !== "string" || typeof step.step !== "string") return void 0;
  if (!PROFILE_ID2.test(step.profileId) || !PROFILE_VERSION5.test(step.version) || !PROFILE_STEP.test(step.step)) return void 0;
  return { id: step.profileId, version: step.version, step: step.step };
}
function isHostedKind(value) {
  return typeof value === "string" && HOSTED_KINDS.includes(value);
}
var HostedError = class extends Error {
  constructor(status2, code, message2, periodEndsAt, retryAfterMs) {
    super(message2);
    this.status = status2;
    this.code = code;
    this.periodEndsAt = periodEndsAt;
    this.retryAfterMs = retryAfterMs;
    this.name = "HostedError";
  }
  status;
  code;
  periodEndsAt;
  retryAfterMs;
  /** A refusal that will not go away by retrying now: preflight should fail on it rather than call again. */
  get blocking() {
    return this.code === "token-invalid" || this.code === "allowance-used";
  }
};
var MAX_RETRY_WAIT_MS = 1e4;
var HostedProvider = class {
  constructor(options = {}) {
    this.options = options;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
  }
  options;
  id = "hosted";
  fetchImpl;
  async complete(input) {
    if (!isHostedKind(input.model)) throw new Error(`Notched Hosted takes a kind, not a model: use fast, balanced or strong (got '${clip(input.model)}').`);
    if (!input.purpose) throw new Error("Notched Hosted needs to know which Notched step is calling; this call did not say.");
    const { baseUrl, token } = await this.settings();
    const profile = hostedProfileField(input.profileStep);
    const request = {
      role: input.purpose,
      kind: input.model,
      ...profile ? { profile } : {},
      messages: input.messages,
      ...input.jsonSchema ? { jsonSchema: input.jsonSchema } : {},
      maxOutputTokens: Math.min(input.maxOutputTokens, HOSTED_LIMITS.maxOutputTokens),
      timeoutMs: Math.min(input.timeoutMs, HOSTED_LIMITS.maxTimeoutMs)
    };
    const send = () => requestWithTimeout(this.fetchImpl, `${baseUrl}/calls`, { method: "POST", headers: this.headers(token, true), body: JSON.stringify(request) }, input.timeoutMs, input.signal);
    let response = await send();
    if (response.status === 429) {
      const refusal = await readError(response);
      if (refusal.retryAfterMs === void 0 || refusal.retryAfterMs > MAX_RETRY_WAIT_MS || input.signal?.aborted) throw refusal;
      await (this.options.sleep ?? sleep)(refusal.retryAfterMs);
      response = await send();
    }
    if (!response.ok) throw await readError(response);
    const body = await response.json().catch(() => null);
    if (!isRecord10(body) || typeof body.answer !== "string" || !isAllowance(body.allowance)) throw new Error("Notched Hosted returned an invalid response.");
    return {
      answer: body.answer,
      usage: { allowanceShare: body.allowance.callShare },
      modelId: input.model,
      providerId: this.id,
      ...typeof body.finishReason === "string" ? { finishReason: body.finishReason } : {},
      ...body.modelFrom === "profile" || body.modelFrom === "kind" ? { hostedModelFrom: body.modelFrom } : {}
    };
  }
  /**
   * Yes/no questions answered by Jev on Notched Hosted (`POST /v1/decide`), for a signed-in user without their own Jev
   * key. Answers are probabilities of yes. Throws HostedError: `unavailable` (503) means Hosted has no Jev right now,
   * and the caller should ask a model instead.
   */
  async decide(input) {
    const { baseUrl, token } = await this.settings();
    const timeoutMs = Math.min(input.timeoutMs, 3e4);
    const response = await requestWithTimeout(this.fetchImpl, `${baseUrl}/decide`, { method: "POST", headers: this.headers(token, true), body: JSON.stringify({ role: input.role, state: input.state, questions: input.questions, timeoutMs }) }, input.timeoutMs, input.signal);
    if (!response.ok) throw await readError(response);
    const body = await response.json().catch(() => null);
    if (!isRecord10(body) || !isRecord10(body.probabilities) || !isAllowance(body.allowance)) throw new Error("Notched Hosted returned an invalid decision.");
    const probabilities = {};
    for (const id of Object.keys(input.questions)) {
      const value = body.probabilities[id];
      if (typeof value !== "number" || !(value >= 0 && value <= 1)) throw new Error(`Notched Hosted gave no valid answer to question '${id}'.`);
      probabilities[id] = value;
    }
    return { probabilities, allowanceShare: body.allowance.callShare };
  }
  /** This period's use of the plan, for status, doctor and Desktop when they are shown. Throws HostedError on refusal. */
  async allowance(timeoutMs = 5e3) {
    const { baseUrl, token } = await this.settings();
    const response = await requestWithTimeout(this.fetchImpl, `${baseUrl}/allowance`, { method: "GET", headers: this.headers(token, false) }, timeoutMs);
    if (!response.ok) throw await readError(response);
    const body = await response.json().catch(() => null);
    if (!isRecord10(body) || typeof body.plan !== "string" || !isShare(body.periodUsed) || !isTime(body.periodEndsAt)) throw new Error("Notched Hosted returned an invalid allowance.");
    return { plan: body.plan, periodUsed: body.periodUsed, periodEndsAt: body.periodEndsAt };
  }
  /** Who this token belongs to, the plan and this period's use. Throws HostedError on refusal. */
  async account(timeoutMs = 5e3) {
    const { baseUrl, token } = await this.settings();
    const response = await requestWithTimeout(this.fetchImpl, `${baseUrl}/account`, { method: "GET", headers: this.headers(token, false) }, timeoutMs);
    if (!response.ok) throw await readError(response);
    const body = await response.json().catch(() => null);
    if (!isRecord10(body) || !isRecord10(body.account) || typeof body.account.name !== "string" || typeof body.plan !== "string" || !isShare(body.periodUsed) || !isTime(body.periodEndsAt) || !isRecord10(body.token) || typeof body.token.label !== "string") {
      throw new Error("Notched Hosted returned an invalid account.");
    }
    return { account: { name: clip(body.account.name, 120) }, plan: clip(body.plan, 60), periodUsed: body.periodUsed, periodEndsAt: body.periodEndsAt, token: { label: clip(body.token.label, 120) } };
  }
  /** Revokes the token in use (sign out). A token the server no longer accepts counts as revoked. */
  async revokeToken(timeoutMs = 5e3) {
    const { baseUrl, token } = await this.settings();
    const response = await requestWithTimeout(this.fetchImpl, `${baseUrl}/token`, { method: "DELETE", headers: this.headers(token, false) }, timeoutMs);
    if (response.ok || response.status === 401) return;
    throw await readError(response);
  }
  async settings() {
    const env = await (this.options.getEnvironment?.() ?? loadProviderEnvironment(this.options.projectRoot));
    if (!env.NOTCHED_HOSTED_TOKEN) throw new HostedError(401, "token-invalid", "NOTCHED_HOSTED_TOKEN is not configured.");
    return { baseUrl: hostedBaseUrl(env), token: env.NOTCHED_HOSTED_TOKEN };
  }
  headers(token, json) {
    return { Authorization: `Bearer ${token}`, "Notched-Client": `notched/${this.options.clientVersion ?? "dev"}`, ...json ? { "Content-Type": "application/json" } : {} };
  }
};
function hostedBaseUrl(env) {
  const raw = env.NOTCHED_HOSTED_URL ?? HOSTED_DEFAULT_URL;
  if (!raw) throw new Error("NOTCHED_HOSTED_URL is not configured (Notched Hosted's address comes with your token).");
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("NOTCHED_HOSTED_URL is not a valid URL.");
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) throw new Error("NOTCHED_HOSTED_URL must use https (http only for localhost).");
  if (url.username || url.password || url.search || url.hash) throw new Error("NOTCHED_HOSTED_URL must not carry credentials, a query or a fragment.");
  return url.toString().replace(/\/+$/, "");
}
function hostedConnectUrl(baseUrl, params) {
  const url = new URL("/connect", new URL(baseUrl).origin);
  url.searchParams.set("redirect_uri", params.redirectUri);
  url.searchParams.set("state", params.state);
  url.searchParams.set("code_challenge", params.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("device", params.device.slice(0, 60));
  return url.toString();
}
async function exchangeHostedConnectCode(baseUrl, input, options = {}) {
  const response = await requestWithTimeout(options.fetch ?? globalThis.fetch, `${baseUrl}/connect/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code: input.code, code_verifier: input.codeVerifier, redirect_uri: input.redirectUri })
  }, options.timeoutMs ?? 1e4);
  if (!response.ok) throw await readError(response);
  const body = await response.json().catch(() => null);
  if (!isRecord10(body) || typeof body.token !== "string" || body.token.length < 16 || /\s/.test(body.token) || typeof body.label !== "string") throw new Error("Notched Hosted returned an invalid token response.");
  return { token: body.token, label: clip(body.label, 120) };
}
async function readError(response) {
  const body = await response.json().catch(() => null);
  const error = isRecord10(body) && isRecord10(body.error) ? body.error : void 0;
  const code = typeof error?.code === "string" ? error.code : "unexpected";
  const fallback = response.status === 401 ? "The Notched Hosted token was not accepted." : `Notched Hosted request failed with HTTP ${response.status}.`;
  const message2 = typeof error?.message === "string" && error.message.length > 0 ? clip(error.message, 300) : fallback;
  const periodEndsAt = isTime(error?.periodEndsAt) ? error.periodEndsAt : void 0;
  const retryAfterMs = typeof error?.retryAfterMs === "number" && Number.isFinite(error.retryAfterMs) && error.retryAfterMs >= 0 ? error.retryAfterMs : void 0;
  return new HostedError(response.status, code, message2, periodEndsAt, retryAfterMs);
}
function isAllowance(value) {
  return isRecord10(value) && isShare(value.callShare) && isShare(value.periodUsed) && isTime(value.periodEndsAt);
}
function isShare(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}
function isTime(value) {
  return typeof value === "string" && !Number.isNaN(Date.parse(value));
}
function isRecord10(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function clip(value, max = 60) {
  return value.length > max ? `${value.slice(0, max)}\u2026` : value;
}
function sleep(ms) {
  return new Promise((resolve15) => {
    setTimeout(resolve15, ms).unref();
  });
}

// ../../packages/models/src/jev.ts
var JevProvider = class {
  constructor(options = {}) {
    this.options = options;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
  }
  options;
  id = "jev";
  fetchImpl;
  async complete(input) {
    const env = await (this.options.getEnvironment?.() ?? loadProviderEnvironment(this.options.projectRoot));
    if (!env.JEV_API_KEY) throw new Error("JEV_API_KEY is not configured.");
    const booleanQuestion = readSingleBooleanSchema(input.jsonSchema?.schema);
    const state = input.messages.map(({ role, content }) => `${role.toUpperCase()}: ${content}`).join("\n\n");
    const baseUrl = validateBaseUrl(env.JEV_BASE_URL ?? "https://api.typesafe.ai");
    const response = await requestWithTimeout(this.fetchImpl, `${baseUrl}/v1/systemone`, {
      method: "POST",
      headers: { Authorization: `Bearer ${env.JEV_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: input.model, state, questions: { answer: { type: "noul", instructions: booleanQuestion.instructions } } })
    }, input.timeoutMs, input.signal);
    if (!response.ok) throw providerError("Jev", response.status);
    const body = await response.json().catch(() => null);
    if (!isRecord11(body) || !isRecord11(body.answers) || !isRecord11(body.answers.answer) || typeof body.answers.answer.noul !== "number" || body.answers.answer.noul < 0 || body.answers.answer.noul > 1 || !isRecord11(body.usage) || !Number.isInteger(body.usage.input_tokens) || !Number.isInteger(body.usage.output_tokens)) {
      throw new Error("Jev returned an invalid System One response or omitted actual token usage.");
    }
    const selected = body.answers.answer.noul >= 0.5;
    return {
      answer: JSON.stringify({ [booleanQuestion.property]: selected }),
      usage: { inputTokens: body.usage.input_tokens, outputTokens: body.usage.output_tokens },
      modelId: typeof body.model === "string" ? body.model : input.model,
      providerId: this.id,
      decisionProbability: body.answers.answer.noul
    };
  }
};
function readSingleBooleanSchema(schema) {
  if (!schema || schema.type !== "object" || !isRecord11(schema.properties) || Object.keys(schema.properties).length !== 1) {
    throw new Error("Jev provider supports only a JSON object schema with one required boolean property; System One is not a general JSON chat endpoint.");
  }
  const property = Object.keys(schema.properties)[0];
  const spec = schema.properties[property];
  if (!isRecord11(spec) || spec.type !== "boolean") {
    throw new Error("Jev provider requires one boolean property.");
  }
  if (!Array.isArray(schema.required) || !schema.required.includes(property)) throw new Error("Jev provider requires the boolean property to be required.");
  const instructions = typeof spec.description === "string" ? spec.description : `Is the answer to this request yes? The returned boolean should mean: ${property}.`;
  return { property, instructions };
}
function validateBaseUrl(value) {
  try {
    const url = new URL(value);
    const local = ["localhost", "127.0.0.1", "::1"].includes(url.hostname);
    if (url.protocol !== "https:" && !(local && url.protocol === "http:") || url.username || url.password || url.search || url.hash || url.pathname !== "/") {
      throw new Error();
    }
    return url.origin;
  } catch {
    throw new Error("JEV_BASE_URL must be an HTTPS origin (HTTP is allowed for localhost only).");
  }
}
function isRecord11(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ../../packages/models/src/openaiCompatible.ts
var OpenAICompatibleProvider = class {
  constructor(options) {
    this.options = options;
    this.id = options.id;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
  }
  options;
  id;
  fetchImpl;
  async complete(input) {
    const env = await (this.options.getEnvironment?.() ?? loadProviderEnvironment(this.options.projectRoot));
    const key2 = env[this.options.keyVariable];
    if (this.options.keyRequired && !key2) throw new Error(`${String(this.options.keyVariable)} is not configured.`);
    const baseUrl = this.resolveBaseUrl(env);
    const messages = this.options.structuredOutput === "prompt" && input.jsonSchema ? withJsonInstruction(input.messages, input.jsonSchema.schema) : input.messages;
    const response = await requestWithTimeout(this.fetchImpl, `${baseUrl}/chat/completions`, {
      method: "POST",
      headers: { ...key2 ? { Authorization: `Bearer ${key2}` } : {}, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: input.model,
        messages,
        max_tokens: input.maxOutputTokens,
        ...input.jsonSchema && this.options.structuredOutput === "json_schema" ? { response_format: { type: "json_schema", json_schema: { name: input.jsonSchema.name, strict: input.jsonSchema.strict ?? true, schema: input.jsonSchema.schema } } } : {}
      })
    }, input.timeoutMs, input.signal);
    if (!response.ok) throw providerError(this.options.displayName, response.status);
    const body = await response.json().catch(() => null);
    const choice = isRecord12(body) && Array.isArray(body.choices) && isRecord12(body.choices[0]) ? body.choices[0] : void 0;
    if (!choice || !isRecord12(choice.message) || typeof choice.message.content !== "string") {
      throw new Error(`${this.options.displayName} returned an invalid completion response.`);
    }
    const usage = isRecord12(body) ? body.usage : void 0;
    if (!isRecord12(usage) || !Number.isInteger(usage.prompt_tokens) || !Number.isInteger(usage.completion_tokens)) {
      throw new Error(`${this.options.displayName} response did not include actual token usage.`);
    }
    return {
      answer: input.jsonSchema ? jsonAnswer(choice.message.content) : choice.message.content,
      usage: { inputTokens: usage.prompt_tokens, outputTokens: usage.completion_tokens },
      modelId: isRecord12(body) && typeof body.model === "string" ? body.model : input.model,
      providerId: this.id,
      ...typeof choice.finish_reason === "string" ? { finishReason: choice.finish_reason } : {}
    };
  }
  resolveBaseUrl(env) {
    const raw = this.options.baseUrl ?? (this.options.baseUrlVariable ? env[this.options.baseUrlVariable] : void 0);
    if (!raw) throw new Error(`${String(this.options.baseUrlVariable ?? "base URL")} is not configured.`);
    return validateBaseUrl2(raw, String(this.options.baseUrlVariable ?? this.options.displayName));
  }
};
function validateBaseUrl2(value, label) {
  try {
    const url = new URL(value);
    const local = ["localhost", "127.0.0.1", "[::1]", "::1"].includes(url.hostname);
    if (url.protocol !== "https:" && !(local && url.protocol === "http:") || url.username || url.password || url.search || url.hash) throw new Error();
    return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    throw new Error(`${label} must be an HTTPS URL (HTTP is allowed for localhost only), without credentials or a query.`);
  }
}
function withJsonInstruction(messages, schema) {
  const instruction = `Answer with only one JSON object that matches this JSON Schema. No prose, no code fences.
${JSON.stringify(schema)}`;
  return [{ role: "system", content: instruction }, ...messages];
}
function jsonAnswer(text4) {
  const trimmed = text4.trim();
  if (parses(trimmed)) return trimmed;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)?.[1]?.trim();
  if (fenced && parses(fenced)) return fenced;
  const start = trimmed.indexOf("{");
  if (start >= 0) {
    let depth = 0;
    let inString = false;
    for (let index = start; index < trimmed.length; index += 1) {
      const char = trimmed[index];
      if (inString) {
        if (char === "\\") index += 1;
        else if (char === '"') inString = false;
        continue;
      }
      if (char === '"') inString = true;
      else if (char === "{") depth += 1;
      else if (char === "}") {
        depth -= 1;
        if (depth === 0) {
          const candidate = trimmed.slice(start, index + 1);
          if (parses(candidate)) return candidate;
          break;
        }
      }
    }
  }
  return trimmed;
}
function parses(text4) {
  try {
    const value = JSON.parse(text4);
    return typeof value === "object" && value !== null;
  } catch {
    return false;
  }
}
function isRecord12(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ../../packages/models/src/anthropic.ts
var AnthropicProvider = class {
  constructor(options = {}) {
    this.options = options;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
  }
  options;
  id = "anthropic";
  fetchImpl;
  async complete(input) {
    const env = await (this.options.getEnvironment?.() ?? loadProviderEnvironment(this.options.projectRoot));
    if (!env.ANTHROPIC_API_KEY) throw new Error("ANTHROPIC_API_KEY is not configured.");
    const messages = input.jsonSchema ? withJsonInstruction(input.messages, input.jsonSchema.schema) : input.messages;
    const system = messages.filter((message2) => message2.role === "system").map((message2) => message2.content).join("\n\n");
    const turns = messages.filter((message2) => message2.role !== "system").map(({ role, content }) => ({ role, content }));
    const response = await requestWithTimeout(this.fetchImpl, `${this.options.baseUrl ?? "https://api.anthropic.com"}/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: input.model, max_tokens: input.maxOutputTokens, ...system ? { system } : {}, messages: turns })
    }, input.timeoutMs, input.signal);
    if (!response.ok) throw providerError("Anthropic", response.status);
    const body = await response.json().catch(() => null);
    if (!isRecord13(body) || !Array.isArray(body.content)) throw new Error("Anthropic returned an invalid message response.");
    const text4 = body.content.filter((part) => isRecord13(part) && part.type === "text" && typeof part.text === "string").map((part) => part.text).join("");
    if (!isRecord13(body.usage) || !Number.isInteger(body.usage.input_tokens) || !Number.isInteger(body.usage.output_tokens)) {
      throw new Error("Anthropic response did not include actual token usage.");
    }
    return {
      answer: input.jsonSchema ? jsonAnswer(text4) : text4,
      usage: { inputTokens: body.usage.input_tokens, outputTokens: body.usage.output_tokens },
      modelId: typeof body.model === "string" ? body.model : input.model,
      providerId: this.id,
      ...typeof body.stop_reason === "string" ? { finishReason: body.stop_reason } : {}
    };
  }
};
function isRecord13(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ../../packages/models/src/registry.ts
var PROVIDER_IDS = ["openrouter", "openai", "anthropic", "google", "jev", "custom", "hosted"];
var PROVIDERS = {
  openrouter: { id: "openrouter", name: "OpenRouter", keyVariable: "OPENROUTER_API_KEY", extraVariables: [], keyRequired: true, structured: true, reportsCost: true, note: "Many models through one key; reports the cost of each call." },
  openai: { id: "openai", name: "OpenAI", keyVariable: "OPENAI_API_KEY", extraVariables: [], keyRequired: true, structured: true, reportsCost: false, note: "OpenAI's own API." },
  anthropic: { id: "anthropic", name: "Anthropic", keyVariable: "ANTHROPIC_API_KEY", extraVariables: [], keyRequired: true, structured: true, reportsCost: false, note: "Anthropic's own API." },
  google: { id: "google", name: "Google Gemini", keyVariable: "GEMINI_API_KEY", extraVariables: [], keyRequired: true, structured: true, reportsCost: false, note: "Gemini through its OpenAI-compatible endpoint." },
  jev: { id: "jev", name: "Jev", keyVariable: "JEV_API_KEY", extraVariables: ["JEV_BASE_URL"], keyRequired: true, structured: false, reportsCost: false, note: "Fast, cheap yes/no decisions. Recommended for triage; cannot plan or review." },
  custom: { id: "custom", name: "Custom (OpenAI-compatible)", keyVariable: "NOTCHED_CUSTOM_API_KEY", extraVariables: ["NOTCHED_CUSTOM_BASE_URL"], keyRequired: false, structured: true, reportsCost: false, note: "Any OpenAI-compatible address, such as a model running on this machine. The key is optional." },
  hosted: { id: "hosted", name: "Notched Hosted", keyVariable: "NOTCHED_HOSTED_TOKEN", extraVariables: ["NOTCHED_HOSTED_URL"], keyRequired: true, structured: true, reportsCost: false, plan: true, note: "Notched's own service: no model key of your own; calls use your plan's allowance. Models are kinds: fast, balanced, strong." }
};
function isProviderId(value) {
  return typeof value === "string" && PROVIDER_IDS.includes(value);
}
var PROVIDER_SETTING_NAMES = [
  ...new Set(PROVIDER_IDS.flatMap((id) => [PROVIDERS[id].keyVariable, ...PROVIDERS[id].extraVariables]))
];
function createProvider(id, options = {}) {
  const shared = { ...options.projectRoot ? { projectRoot: options.projectRoot } : {}, ...options.getEnvironment ? { getEnvironment: options.getEnvironment } : {}, ...options.fetch ? { fetch: options.fetch } : {} };
  switch (id) {
    case "openrouter":
      return new OpenRouterProvider(shared);
    case "jev":
      return new JevProvider(shared);
    case "anthropic":
      return new AnthropicProvider(shared);
    case "openai":
      return new OpenAICompatibleProvider({ ...shared, id, displayName: "OpenAI", baseUrl: "https://api.openai.com/v1", keyVariable: "OPENAI_API_KEY", keyRequired: true, structuredOutput: "json_schema" });
    case "google":
      return new OpenAICompatibleProvider({ ...shared, id, displayName: "Google Gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", keyVariable: "GEMINI_API_KEY", keyRequired: true, structuredOutput: "json_schema" });
    case "custom":
      return new OpenAICompatibleProvider({ ...shared, id, displayName: "Custom provider", baseUrlVariable: "NOTCHED_CUSTOM_BASE_URL", keyVariable: "NOTCHED_CUSTOM_API_KEY", keyRequired: false, structuredOutput: "prompt" });
    case "hosted":
      return new HostedProvider(shared);
  }
}
function providerReady(id, env) {
  const info = PROVIDERS[id];
  if (info.keyRequired && !env[info.keyVariable]) return false;
  return info.extraVariables.every((name) => name === "JEV_BASE_URL" || name === "NOTCHED_HOSTED_URL" && HOSTED_DEFAULT_URL !== void 0 || Boolean(env[name]));
}

// src/modelSettings.ts
import { randomUUID as randomUUID10 } from "node:crypto";
import { chmod, mkdir as mkdir22, readFile as readFile33, rename as rename11, rm as rm11, writeFile as writeFile20 } from "node:fs/promises";
import { join as join31 } from "node:path";

// ../../packages/council/src/config.ts
import { readFile as readFile29 } from "node:fs/promises";

// ../../packages/council/src/thinking.ts
import { mkdir as mkdir20, readFile as readFile28, writeFile as writeFile18 } from "node:fs/promises";
import { dirname as dirname10, join as join29 } from "node:path";
var PLANNER_THINKING_FILE = "notched.thinking.json";
var PLANNER_THINKING_SCHEMA = "notched.thinking/1";
function plannerThinkingPath(environment = process.env) {
  return join29(notchedHome(environment), PLANNER_THINKING_FILE);
}
async function readPlannerThinking(environment = process.env) {
  try {
    const value = JSON.parse(await readFile28(plannerThinkingPath(environment), "utf8"));
    if (typeof value === "object" && value !== null && value.schema === PLANNER_THINKING_SCHEMA && value.planners === "low") return "low";
  } catch {
  }
  return "normal";
}

// ../../packages/council/src/config.ts
var HOSTED_KIND_ERROR = (field) => `${field} must be fast, balanced or strong on Notched Hosted, which picks the model itself.`;
var COUNCIL_CONFIG_FILE = "notched.council.json";
var MEMBERS = ["judge", "pragmatist", "visionary"];
var COUNCIL_RUNTIME_PROVIDERS = PROVIDER_IDS;
var MODEL_ID2 = /^[a-z0-9][a-z0-9._:-]*(?:\/[a-z0-9][a-z0-9._:-]*)?$/;
async function loadCouncilConfig(projectRoot, options = {}) {
  const found = findConfigFile(projectRoot, COUNCIL_CONFIG_FILE);
  if (!found) throw Object.assign(new Error(`No ${COUNCIL_CONFIG_FILE} in the project or in Notched's per-machine folder.`), { code: "ENOENT" });
  let value = JSON.parse(await readFile29(found.path, "utf8"));
  const own = found.source === "machine" && options.profileId ? await readProfileSettings(options.profileId) : void 0;
  if (own?.council !== void 0) {
    const base = validateCouncilSettings(value);
    if (!base.settings) throw new Error(`Invalid ${COUNCIL_CONFIG_FILE}: ${base.errors.join(" ")}`);
    const layered = applyCouncilProfileSettings(base.settings, own.council);
    if (!layered.settings) throw new Error(`Invalid Council settings in ${own.path}: ${layered.errors.join(" ")}`);
    value = JSON.parse(councilSettingsFileText(layered.settings));
  }
  const parsed = validateCouncilConfig(value);
  if (!parsed.config) throw new Error(`Invalid ${COUNCIL_CONFIG_FILE}: ${parsed.errors.join(" ")}`);
  return await readPlannerThinking() === "low" ? { ...parsed.config, thinking: "low" } : parsed.config;
}
function validateCouncilConfig(value) {
  const parsed = validateCouncilSettings(value);
  if (!parsed.settings) return { errors: parsed.errors };
  const settings = parsed.settings;
  let triage;
  let triageModels;
  if (settings.triage) {
    const [first, second] = settings.triage.models;
    if (settings.triage.models.length === 2 && first?.provider === "jev" && second?.provider === "openrouter") {
      triage = { confidenceThreshold: settings.triage.confidenceThreshold, jev: { model: first.model }, openrouter: { model: second.model } };
    } else {
      triageModels = { confidenceThreshold: settings.triage.confidenceThreshold, models: settings.triage.models.map((item) => ({ ...item })) };
    }
  }
  return {
    config: {
      schemaVersion: settings.schemaVersion,
      tier: "cheap",
      budgets: settings.budgets,
      members: settings.members.map((member) => ({ id: member.id, provider: member.provider, model: member.model })),
      ...triage ? { triage } : {},
      ...triageModels ? { triageModels } : {}
    },
    errors: []
  };
}
function applyCouncilProfileSettings(base, section) {
  if (!record(section)) return { errors: ["council must be an object."] };
  const errors = [];
  exactKeys(section, ["members", "triage"], "council", errors);
  if (section.triage !== void 0 && section.triage !== null) {
    if (!record(section.triage)) errors.push("council.triage must be an object or null.");
    else exactKeys(section.triage, ["confidenceThreshold", "models"], "council.triage", errors);
  }
  if (errors.length) return { errors };
  const triage = section.triage === null ? void 0 : section.triage !== void 0 ? { confidenceThreshold: section.triage.confidenceThreshold ?? base.triage?.confidenceThreshold ?? 0.8, models: section.triage.models } : base.triage;
  return validateCouncilSettings({
    schemaVersion: triage ? "notched.council/2" : "notched.council/1",
    tier: "cheap",
    budgets: base.budgets,
    members: section.members ?? base.members,
    ...triage ? { triage } : {}
  });
}
function validateCouncilSettings(value) {
  const errors = [];
  if (!record(value)) return { errors: ["Council config must be an object."] };
  const version = value.schemaVersion;
  if (version !== "notched.council/1" && version !== "notched.council/2") errors.push("schemaVersion must be 'notched.council/1' or 'notched.council/2'.");
  exactKeys(value, version === "notched.council/2" ? ["schemaVersion", "tier", "budgets", "members", "triage"] : ["schemaVersion", "tier", "budgets", "members"], "config", errors);
  if (value.tier !== "cheap") errors.push("tier must be 'cheap'.");
  if (!record(value.budgets)) errors.push("budgets must be an object.");
  const budgets = record(value.budgets) ? value.budgets : {};
  exactKeys(budgets, ["maxTotalTokens", "maxCostUsd", "maxTimeMs", "maxOutputTokensPerCall"], "budgets", errors);
  integerRange(budgets.maxTotalTokens, 1, 1e5, "budgets.maxTotalTokens", errors);
  numberRange(budgets.maxCostUsd, 1e-6, 100, "budgets.maxCostUsd", errors);
  integerRange(budgets.maxTimeMs, 1e3, 12e4, "budgets.maxTimeMs", errors);
  integerRange(budgets.maxOutputTokensPerCall, 32, 16384, "budgets.maxOutputTokensPerCall", errors);
  if (!Array.isArray(value.members) || value.members.length !== 3) errors.push("members must contain exactly judge, pragmatist, and visionary.");
  const members = [];
  if (Array.isArray(value.members)) {
    const ids = [];
    for (const [index, item] of value.members.entries()) {
      const label = `members[${index}]`;
      if (!record(item)) {
        errors.push(`${label} must be an object.`);
        continue;
      }
      exactKeys(item, ["id", "provider", "model"], label, errors);
      if (typeof item.id !== "string" || !MEMBERS.includes(item.id)) errors.push(`${label}.id is not a Cheap-tier member.`);
      else ids.push(item.id);
      if (!isProviderId(item.provider)) errors.push(`${label}.provider must be one of: ${Object.keys(PROVIDERS).join(", ")}.`);
      if (typeof item.model !== "string" || !item.model.trim() || !MODEL_ID2.test(item.model)) errors.push(`${label}.model must be a non-empty provider model ID.`);
      else if (item.provider === "hosted" && !isHostedKind(item.model)) errors.push(HOSTED_KIND_ERROR(`${label}.model`));
      if (MEMBERS.includes(item.id) && isProviderId(item.provider) && typeof item.model === "string" && item.model.trim() && MODEL_ID2.test(item.model)) {
        members.push({ id: item.id, provider: item.provider, model: item.model });
      }
    }
    if (new Set(ids).size !== 3 || MEMBERS.some((id) => !ids.includes(id))) errors.push("members must declare each Cheap-tier member exactly once.");
  }
  let triage;
  if (version === "notched.council/2") {
    if (!record(value.triage)) errors.push("triage must be an object in schema version 2.");
    else if ("models" in value.triage) {
      exactKeys(value.triage, ["confidenceThreshold", "models"], "triage", errors);
      numberRange(value.triage.confidenceThreshold, 0.5, 1, "triage.confidenceThreshold", errors);
      const models = [];
      if (!Array.isArray(value.triage.models) || value.triage.models.length < 1 || value.triage.models.length > 2) errors.push("triage.models must list one or two models.");
      else for (const [index, item] of value.triage.models.entries()) {
        const label = `triage.models[${index}]`;
        if (!record(item)) {
          errors.push(`${label} must be an object.`);
          continue;
        }
        exactKeys(item, ["provider", "model"], label, errors);
        if (!isProviderId(item.provider)) errors.push(`${label}.provider must be one of: ${Object.keys(PROVIDERS).join(", ")}.`);
        if (typeof item.model !== "string" || !item.model.trim() || !MODEL_ID2.test(item.model)) errors.push(`${label}.model must be a non-empty provider model ID.`);
        else if (item.provider === "hosted" && !isHostedKind(item.model)) errors.push(HOSTED_KIND_ERROR(`${label}.model`));
        if (isProviderId(item.provider) && typeof item.model === "string" && MODEL_ID2.test(item.model)) models.push({ provider: item.provider, model: item.model });
      }
      if (typeof value.triage.confidenceThreshold === "number" && models.length === (Array.isArray(value.triage.models) ? value.triage.models.length : -1)) {
        triage = { confidenceThreshold: value.triage.confidenceThreshold, models };
      }
    } else {
      exactKeys(value.triage, ["confidenceThreshold", "jev", "openrouter"], "triage", errors);
      numberRange(value.triage.confidenceThreshold, 0.5, 1, "triage.confidenceThreshold", errors);
      const jev = parseTriageModel(value.triage.jev, "triage.jev", errors);
      const openrouter = parseTriageModel(value.triage.openrouter, "triage.openrouter", errors);
      if (jev && openrouter && typeof value.triage.confidenceThreshold === "number") {
        triage = { confidenceThreshold: value.triage.confidenceThreshold, models: [{ provider: "jev", model: jev.model }, { provider: "openrouter", model: openrouter.model }] };
      }
    }
  }
  if (errors.length) return { errors };
  return { settings: { schemaVersion: version, tier: "cheap", budgets, members, ...triage ? { triage } : {} }, errors };
}
function councilSettingsFileText(settings) {
  const triage = settings.triage ? settings.triage.models.length === 2 && settings.triage.models[0].provider === "jev" && settings.triage.models[1].provider === "openrouter" ? { confidenceThreshold: settings.triage.confidenceThreshold, jev: { model: settings.triage.models[0].model }, openrouter: { model: settings.triage.models[1].model } } : { confidenceThreshold: settings.triage.confidenceThreshold, models: settings.triage.models } : void 0;
  const value = { schemaVersion: triage ? "notched.council/2" : settings.schemaVersion, tier: "cheap", budgets: settings.budgets, members: settings.members, ...triage ? { triage } : {} };
  return `${JSON.stringify(value, null, 2)}
`;
}
function parseTriageModel(value, path, errors) {
  if (!record(value)) {
    errors.push(`${path} must be an object.`);
    return void 0;
  }
  exactKeys(value, ["model"], path, errors);
  if (typeof value.model !== "string" || !value.model.trim() || !MODEL_ID2.test(value.model)) {
    errors.push(`${path}.model must be a non-empty provider model ID.`);
    return void 0;
  }
  return { model: value.model };
}
function exactKeys(object, allowed, path, errors) {
  for (const key2 of Object.keys(object)) if (!allowed.includes(key2)) errors.push(`${path}.${key2} is not permitted.`);
}
function record(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function integerRange(value, min, max, field, errors) {
  if (!Number.isSafeInteger(value) || value < min || value > max) errors.push(`${field} must be an integer from ${min} to ${max}.`);
}
function numberRange(value, min, max, field, errors) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) errors.push(`${field} must be a number from ${min} to ${max}.`);
}

// ../../packages/council/src/council.ts
var FINAL_SCHEMA = requirementSchema("notched_council_final");
var MEMBER_SCHEMA = requirementSchema("notched_council_proposal");
function requirementSchema(name) {
  return {
    name,
    strict: true,
    schema: {
      type: "object",
      additionalProperties: false,
      properties: { requirements: { type: "array", items: { type: "object", additionalProperties: false, properties: {
        id: { type: "string" },
        description: { type: "string" },
        checkMethod: { type: "string" },
        probe: { type: "string" }
      }, required: ["id", "description", "checkMethod", "probe"] } } },
      required: ["requirements"]
    }
  };
}

// ../../packages/picker/src/index.ts
import { execFile as execFile5 } from "node:child_process";
import { promisify as promisify5 } from "node:util";

// ../../packages/checks/src/runner.ts
var MAX_OUTPUT_LIMIT = 16 * 1024 * 1024;
var LOCK_STALE_MS = 15 * 6e4;

// ../../packages/picker/src/providerKeys.ts
import { readFile as readFile30 } from "node:fs/promises";
async function providerKeysInUse(projectRoot, environment = process.env, pluginVariables = []) {
  const uses = /* @__PURE__ */ new Map();
  const add = (provider, who, required) => {
    if (!isProviderId(provider)) return;
    const use = uses.get(provider) ?? { users: /* @__PURE__ */ new Set(), required: false };
    use.users.add(who);
    use.required ||= required;
    uses.set(provider, use);
  };
  const council = await readJson2(findConfigFile(projectRoot, "notched.council.json", environment)?.path);
  if (record2(council)) {
    for (const member of Array.isArray(council.members) ? council.members : []) if (record2(member)) add(member.provider, "Council", true);
    const triage = council.triage;
    if (record2(triage)) {
      if (Array.isArray(triage.models)) {
        for (const item of triage.models) if (record2(item)) add(item.provider, "Council's quick check", false);
      }
      for (const id of ["jev", "openrouter"]) if (record2(triage[id])) add(id, "Council's quick check", false);
    }
  }
  const supervisor = await readJson2(findConfigFile(projectRoot, "notched.supervisor.json", environment)?.path);
  if (record2(supervisor)) add(supervisor.provider, "Supervisor", true);
  const sources = await describeProviderSettings(projectRoot, environment);
  return [...uses].map(([provider, use]) => {
    const info = PROVIDERS[provider];
    const variable = info.keyRequired ? info.keyVariable : info.extraVariables[0] ?? info.keyVariable;
    const source = sources[variable] !== "environment" && pluginVariables.includes(variable) ? "plugin" : sources[variable] ?? "missing";
    return { provider, name: info.name, variable, users: [...use.users], optional: !use.required, source };
  });
}
async function readJson2(path) {
  if (!path) return void 0;
  try {
    return JSON.parse(await readFile30(path, "utf8"));
  } catch {
    return void 0;
  }
}
function record2(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ../../packages/picker/src/needs.ts
async function editionNeeds(entry, intensityId, projectRoot, environment = process.env, options = {}) {
  const intensity = entry.intensities.find((item) => item.id === intensityId);
  if (!intensity) return [`${entry.profileId}@${entry.version} has no level '${intensityId}'.`];
  const needs = [];
  let usesModels = false;
  for (const step of intensity.steps) {
    if (step.role === "council") {
      usesModels = true;
      if (!findConfigFile(projectRoot, "notched.council.json", environment)) {
        needs.push(step.mandatory ? "Council is required in this Profile, but there are no Council settings (notched.council.json); runs will fall back to checks only. `pnpm notched install --yes` creates them." : "Council is part of this Profile, but there are no Council settings (notched.council.json); it will be skipped. `pnpm notched install --yes` creates them.");
      }
    }
    if (step.role === "supervisor" && step.settings?.review === "final") {
      usesModels = true;
      if (!findConfigFile(projectRoot, "notched.supervisor.json", environment)) {
        needs.push(step.mandatory ? "Supervisor's final review is required in this Profile, but there are no Supervisor settings (notched.supervisor.json); runs will fall back to checks only. `pnpm notched install --yes` creates them." : "Supervisor's final review is part of this Profile, but there are no Supervisor settings; it will be skipped.");
      }
    }
    if (step.mandatory && !["builder", "council", "supervisor", "gate"].includes(step.role)) {
      needs.push(`Step '${step.id}' (${step.role}) is required, but the Claude Code hook cannot run that role yet; runs will fall back to checks only.`);
    }
  }
  if (usesModels) {
    for (const use of await providerKeysInUse(projectRoot, environment, options.pluginVariables)) {
      if (use.source !== "missing" || use.optional) continue;
      needs.push(`No ${use.name} ${use.variable.endsWith("_URL") ? "address" : "key"} (${use.variable}) was found, so ${use.users.join(" and ")} will not run until you add it (the plugin's settings, or ~/.notched/.env.local).`);
    }
  }
  return needs;
}

// ../../packages/picker/src/autoModels.ts
var AUTO_MODEL_PROVIDERS = [
  { provider: "openrouter", model: "google/gemini-3.1-flash-lite" },
  { provider: "anthropic", model: "claude-haiku-5-5" },
  { provider: "openai", model: "gpt-6-luna" },
  { provider: "google", model: "gemini-3.1-flash-lite" },
  { provider: "hosted", model: "balanced" }
];
var HOSTED_KINDS2 = { strong: "strong", balanced: "balanced", fast: "fast" };
var AUTO_JEV_MODEL = "jev-latest";
var COUNCIL_BUDGETS = { maxTotalTokens: 16e3, maxCostUsd: 0.05, maxTimeMs: 45e3, maxOutputTokensPerCall: 1200 };
var SUPERVISOR_BUDGETS = { maxTotalTokens: 12e3, maxCostUsd: 0.05, maxTimeMs: 3e4, maxOutputTokens: 2e3 };
function autoCouncilSettings(choice, jev, template) {
  const confidenceThreshold = typeof template?.triage?.confidenceThreshold === "number" ? template.triage.confidenceThreshold : 0.85;
  const hosted = choice.provider === "hosted";
  const triageModel = hosted ? HOSTED_KINDS2.fast : choice.model;
  const triage = jev && choice.provider === "openrouter" ? { confidenceThreshold, jev: { model: AUTO_JEV_MODEL }, openrouter: { model: choice.model } } : { confidenceThreshold, models: [...jev ? [{ provider: "jev", model: AUTO_JEV_MODEL }] : [], { provider: choice.provider, model: triageModel }] };
  return {
    schemaVersion: "notched.council/2",
    tier: "cheap",
    budgets: record3(template?.budgets) ? template.budgets : COUNCIL_BUDGETS,
    members: ["judge", "pragmatist", "visionary"].map((id) => ({ id, provider: choice.provider, model: hosted && id === "judge" ? HOSTED_KINDS2.strong : choice.model })),
    triage
  };
}
function autoSupervisorSettings(choice, template) {
  return {
    schemaVersion: "notched.supervisor/1",
    provider: choice.provider,
    model: choice.model,
    ...choice.provider === "hosted" ? { kinds: { ...HOSTED_KINDS2 } } : {},
    budgets: record3(template?.budgets) ? template.budgets : SUPERVISOR_BUDGETS,
    maxDiffChars: typeof template?.maxDiffChars === "number" ? template.maxDiffChars : 3e4
  };
}
function record3(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ../../packages/picker/src/modelSource.ts
import { mkdir as mkdir21, readFile as readFile31, rm as rm10, writeFile as writeFile19 } from "node:fs/promises";
import { dirname as dirname11, join as join30 } from "node:path";
var COUNCIL_FILE = "notched.council.json";
var SUPERVISOR_FILE = "notched.supervisor.json";
function modelSourceOf(council, supervisor) {
  const providers = [...(council?.members ?? []).map((member) => member.provider), ...supervisor ? [supervisor.provider] : []];
  if (providers.length === 0) return "none";
  const hosted = providers.filter((provider) => provider === "hosted").length;
  return hosted === 0 ? "own" : hosted === providers.length ? "hosted" : "mixed";
}
function modelSourceLabel(source, council, supervisor) {
  const own = [...new Set([...(council?.members ?? []).map((member) => member.provider), ...supervisor ? [supervisor.provider] : []].filter((provider) => provider !== "hosted"))].map((provider) => isProviderId(provider) ? PROVIDERS[provider].name : provider);
  if (source === "hosted") return "Notched Hosted";
  if (source === "own") return `Your own keys${own.length ? ` (${own.join(", ")})` : ""}`;
  if (source === "mixed") return `Mixed: Notched Hosted and your own keys${own.length ? ` (${own.join(", ")})` : ""}`;
  return "Not set up";
}
function modelFixes(council, supervisor, env) {
  const users = /* @__PURE__ */ new Map();
  const use = (provider, who) => {
    if (isProviderId(provider)) users.set(provider, (users.get(provider) ?? /* @__PURE__ */ new Set()).add(who));
  };
  for (const member of council?.members ?? []) use(member.provider, "Council");
  if (supervisor) use(supervisor.provider, "Supervisor");
  return [...users].filter(([provider]) => !providerReady(provider, env)).map(([provider, who]) => {
    const info = PROVIDERS[provider];
    const missing = [info.keyVariable, ...info.extraVariables].filter((name) => !env[name] && name !== "JEV_BASE_URL" && !(name === "NOTCHED_HOSTED_URL" && HOSTED_DEFAULT_URL) && (info.keyRequired || name !== info.keyVariable));
    if (info.plan) return { provider, providerName: info.name, kind: "hosted", variables: missing, users: [...who], action: "Connect account" };
    const kind = info.keyRequired && missing.includes(info.keyVariable) ? "key" : "address";
    return { provider, providerName: info.name, kind, variables: missing, users: [...who], action: `Add ${info.name} ${kind}` };
  });
}
var OWN_MODELS_BACKUP_FILE = "notched.models-own.json";
var BACKUP_SCHEMA = "notched.models-own/1";
var HOSTED_CHOICE = { provider: "hosted", model: "balanced" };
async function planModelSource(target, options = {}) {
  const environment = options.environment ?? process.env;
  const home = notchedHome(environment);
  const councilPath = join30(home, COUNCIL_FILE);
  const supervisorPath = join30(home, SUPERVISOR_FILE);
  const [councilNow, supervisorNow, backup] = await Promise.all([readJson3(councilPath), readJson3(supervisorPath), readBackup(home)]);
  const env = await loadProviderEnvironment(options.projectRoot, environment);
  const sourceNow = modelSourceOf(asSettings(councilNow), asSupervisor(supervisorNow));
  const changes = [];
  let council;
  let supervisor;
  let backupWrite;
  if (target === "hosted") {
    const jev = providerReady("jev", env);
    council = autoCouncilSettings(HOSTED_CHOICE, jev, record4(councilNow) ? councilNow : void 0);
    supervisor = autoSupervisorSettings(HOSTED_CHOICE, record4(supervisorNow) ? supervisorNow : void 0);
    changes.push("Council: the judge on Notched Hosted's strong models, the pragmatist and visionary on balanced; the quick check on fast" + (jev ? ", after your Jev key." : "."));
    changes.push("Supervisor: Notched Hosted, balanced (Profiles that ask for fast or strong get those).");
    if (sourceNow === "own" || sourceNow === "mixed") {
      backupWrite = { path: join30(home, OWN_MODELS_BACKUP_FILE), text: `${JSON.stringify({ schema: BACKUP_SCHEMA, council: councilNow, supervisor: supervisorNow, at: (/* @__PURE__ */ new Date()).toISOString() }, null, 2)}
` };
      changes.push(`Your current models are kept in ${backupWrite.path}, so switching back to your own keys restores them.`);
    }
  } else if (backup) {
    council = backup.council;
    supervisor = backup.supervisor;
    changes.push(`Council and Supervisor go back to the models you used before Notched Hosted (from ${join30(home, OWN_MODELS_BACKUP_FILE)}).`);
  } else {
    const choice = AUTO_MODEL_PROVIDERS.find((item) => item.provider !== "hosted" && providerReady(item.provider, env)) ?? AUTO_MODEL_PROVIDERS[0];
    const jev = providerReady("jev", env);
    council = autoCouncilSettings(choice, jev, record4(councilNow) ? councilNow : void 0);
    supervisor = autoSupervisorSettings(choice, record4(supervisorNow) ? supervisorNow : void 0);
    changes.push(`Council and Supervisor: ${PROVIDERS[choice.provider].name}, ${choice.model}${jev ? `; the quick check first on Jev (${AUTO_JEV_MODEL})` : ""}.`);
  }
  changes.unshift(`Save ${councilPath} and ${supervisorPath}. Budgets stay as they are. Projects with their own settings files keep theirs.`);
  changes.push("Notched no longer changes these models when your keys change; your choice stays until you change it.");
  const fixes = modelFixes(asSettings(council), asSupervisor(supervisor), env);
  return { target, councilPath, supervisorPath, council, supervisor, ...backupWrite ? { backup: backupWrite } : {}, changes, fixes };
}
async function applyModelSource(plan) {
  await mkdir21(dirname11(plan.councilPath), { recursive: true });
  if (plan.backup) await writeFile19(plan.backup.path, plan.backup.text, "utf8");
  await writeFile19(plan.councilPath, `${JSON.stringify(plan.council, null, 2)}
`, "utf8");
  await writeFile19(plan.supervisorPath, `${JSON.stringify(plan.supervisor, null, 2)}
`, "utf8");
  await rm10(join30(dirname11(plan.councilPath), "notched.models-auto.json"), { force: true }).catch(() => void 0);
  return [`Saved ${plan.councilPath}.`, `Saved ${plan.supervisorPath}.`, ...plan.backup ? [`Kept your previous models in ${plan.backup.path}.`] : []];
}
async function profileSectionsFor(target, options = {}) {
  if (target === "hosted") {
    return {
      council: { members: [{ id: "judge", provider: "hosted", model: "strong" }, { id: "pragmatist", provider: "hosted", model: "balanced" }, { id: "visionary", provider: "hosted", model: "balanced" }], triage: { models: [{ provider: "hosted", model: "fast" }] } },
      supervisor: { provider: "hosted", model: "balanced", kinds: { fast: "fast", balanced: "balanced", strong: "strong" } }
    };
  }
  const environment = options.environment ?? process.env;
  const backup = await readBackup(notchedHome(environment));
  const backupCouncil = asSettings(backup?.council);
  const backupSupervisor = asSupervisor(backup?.supervisor);
  if (backup && modelSourceOf(backupCouncil, backupSupervisor) === "own") {
    const triage = record4(backup.council.triage) && Array.isArray(backup.council.triage.models) ? { triage: { models: backup.council.triage.models } } : {};
    const kinds = record4(backup.supervisor.kinds) ? { kinds: backup.supervisor.kinds } : {};
    return { council: { members: backup.council.members, ...triage }, supervisor: { provider: backup.supervisor.provider, model: backup.supervisor.model, ...kinds } };
  }
  const env = await loadProviderEnvironment(options.projectRoot, environment);
  const choice = AUTO_MODEL_PROVIDERS.find((item) => item.provider !== "hosted" && providerReady(item.provider, env)) ?? AUTO_MODEL_PROVIDERS[0];
  return {
    council: { members: ["judge", "pragmatist", "visionary"].map((id) => ({ id, provider: choice.provider, model: choice.model })), triage: { models: [{ provider: choice.provider, model: choice.model }] } },
    supervisor: { provider: choice.provider, model: choice.model }
  };
}
async function readBackup(home) {
  const value = await readJson3(join30(home, OWN_MODELS_BACKUP_FILE));
  return record4(value) && value.schema === BACKUP_SCHEMA && record4(value.council) && record4(value.supervisor) ? { council: value.council, supervisor: value.supervisor } : void 0;
}
function asSettings(value) {
  return record4(value) && Array.isArray(value.members) ? value : void 0;
}
function asSupervisor(value) {
  return record4(value) && typeof value.provider === "string" ? value : void 0;
}
async function readJson3(path) {
  if (!path) return void 0;
  try {
    return JSON.parse((await readFile31(path, "utf8")).replace(/^﻿/, ""));
  } catch {
    return void 0;
  }
}
function record4(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ../../packages/picker/src/index.ts
var execFileAsync = promisify5(execFile5);

// ../../packages/supervisor/src/config.ts
import { readFile as readFile32 } from "node:fs/promises";
var SUPERVISOR_CONFIG_FILE = "notched.supervisor.json";
var MODEL_KINDS2 = ["fast", "balanced", "strong"];
var MODEL_ID3 = /^[a-z0-9][a-z0-9._:-]*(?:\/[a-z0-9][a-z0-9._:-]*)?$/;
async function loadSupervisorConfig(projectRoot, options = {}) {
  const found = findConfigFile(projectRoot, SUPERVISOR_CONFIG_FILE);
  if (!found) throw Object.assign(new Error(`No ${SUPERVISOR_CONFIG_FILE} in the project or in Notched's per-machine folder.`), { code: "ENOENT" });
  const value = JSON.parse(await readFile32(found.path, "utf8"));
  const result2 = validateSupervisorConfig(value);
  if (!result2.config) throw new Error("Supervisor configuration is invalid.");
  const own = found.source === "machine" && options.profileId ? await readProfileSettings(options.profileId) : void 0;
  if (own?.supervisor === void 0) return result2.config;
  const layered = applySupervisorProfileSettings(result2.config, own.supervisor);
  if (!layered.config) throw new Error(`Invalid Supervisor settings in ${own.path}: ${layered.errors.join(" ")}`);
  return layered.config;
}
function applySupervisorProfileSettings(base, section) {
  if (!record5(section)) return { errors: ["supervisor must be an object."] };
  const errors = [];
  exactKeys2(section, ["provider", "model", "kinds"], "supervisor", errors);
  if (section.provider !== void 0 && section.model === void 0) errors.push("supervisor.model is required when supervisor.provider is set.");
  if (errors.length) return { errors };
  const newProvider = section.provider !== void 0 && section.provider !== base.provider;
  const kinds = section.kinds !== void 0 ? section.kinds : newProvider ? void 0 : base.kinds;
  const { kinds: _dropped, ...rest } = base;
  return validateSupervisorConfig({
    ...rest,
    provider: section.provider ?? base.provider,
    model: section.model ?? base.model,
    ...kinds !== void 0 ? { kinds } : {}
  });
}
function validateSupervisorConfig(value) {
  const errors = [];
  if (!record5(value)) return { errors: ["config must be an object"] };
  exactKeys2(value, ["schemaVersion", "provider", "model", "kinds", "budgets", "maxDiffChars"], "config", errors);
  if (value.kinds !== void 0) {
    if (!record5(value.kinds)) errors.push("kinds must be an object of fast, balanced, and strong model IDs.");
    else {
      exactKeys2(value.kinds, [...MODEL_KINDS2], "kinds", errors);
      for (const [kind, model] of Object.entries(value.kinds)) if (typeof model !== "string" || !MODEL_ID3.test(model)) errors.push(`kinds.${kind} must be a provider model ID.`);
    }
  }
  if (value.schemaVersion !== "notched.supervisor/1") errors.push("schemaVersion must be 'notched.supervisor/1'.");
  if (!isProviderId(value.provider)) errors.push(`provider must be one of: ${Object.keys(PROVIDERS).join(", ")}.`);
  else if (!PROVIDERS[value.provider].structured) errors.push(`provider '${value.provider}' answers yes/no only and cannot return Supervisor's findings; choose a provider that returns JSON.`);
  if (typeof value.model !== "string" || !value.model.trim() || !MODEL_ID3.test(value.model)) errors.push("model must be a non-empty provider model ID.");
  else if (value.provider === "hosted" && !isHostedKind(value.model)) errors.push("model must be fast, balanced or strong on Notched Hosted, which picks the model itself.");
  if (value.provider === "hosted" && record5(value.kinds) && Object.values(value.kinds).some((model) => !isHostedKind(model))) errors.push("kinds must name fast, balanced or strong on Notched Hosted.");
  if (!record5(value.budgets)) errors.push("budgets must be an object.");
  const budgets = record5(value.budgets) ? value.budgets : {};
  exactKeys2(budgets, ["maxTotalTokens", "maxCostUsd", "maxTimeMs", "maxOutputTokens"], "budgets", errors);
  integerRange2(budgets.maxTotalTokens, 1, 1e5, "budgets.maxTotalTokens", errors);
  numberRange2(budgets.maxCostUsd, 1e-6, 100, "budgets.maxCostUsd", errors);
  integerRange2(budgets.maxTimeMs, 1e3, 12e4, "budgets.maxTimeMs", errors);
  integerRange2(budgets.maxOutputTokens, 32, 16384, "budgets.maxOutputTokens", errors);
  integerRange2(value.maxDiffChars, 1e3, 2e5, "maxDiffChars", errors);
  if (errors.length) return { errors };
  return { config: {
    schemaVersion: "notched.supervisor/1",
    provider: value.provider,
    model: value.model,
    ...record5(value.kinds) && Object.keys(value.kinds).length > 0 ? { kinds: { ...value.kinds } } : {},
    budgets,
    maxDiffChars: value.maxDiffChars
  }, errors };
}
function exactKeys2(object, allowed, path, errors) {
  for (const key2 of Object.keys(object)) if (!allowed.includes(key2)) errors.push(`${path}.${key2} is not permitted.`);
}
function record5(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function integerRange2(value, min, max, field, errors) {
  if (!Number.isSafeInteger(value) || value < min || value > max) errors.push(`${field} must be an integer from ${min} to ${max}.`);
}
function numberRange2(value, min, max, field, errors) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) errors.push(`${field} must be a number from ${min} to ${max}.`);
}

// src/modelSettings.ts
var MAX_VALUE_LENGTH = 4096;
var MAX_FILE_BYTES3 = 256 * 1024;
var modelSettingsRoutes = async (url, method, request, response, helpers) => {
  if (url.pathname === "/api/settings/models" && method === "GET") {
    helpers.sendJson(response, 200, await readModelSettings(helpers.projectRoot, helpers.notchedRoot));
    return true;
  }
  if (url.pathname === "/api/settings/model-source/preview" && method === "POST") {
    const target = asRecord(await helpers.readJsonBody(request))["target"];
    if (target !== "own" && target !== "hosted") helpers.fail(400, "target must be own or hosted.");
    refuseProjectFile(helpers, COUNCIL_CONFIG_FILE);
    const plan = await planModelSource(target, { projectRoot: helpers.projectRoot });
    const token = helpers.previews.remember("model-source", plan);
    helpers.sendJson(response, 200, { token, changes: [...plan.changes, ...plan.fixes.map(fixSentence)], fixes: plan.fixes });
    return true;
  }
  if (url.pathname === "/api/settings/model-source/apply" && method === "POST") {
    const plan = takePlan(helpers, "model-source", await helpers.readJsonBody(request));
    const done = await applyModelSource(plan);
    helpers.sendJson(response, 200, { done, settings: await readModelSettings(helpers.projectRoot, helpers.notchedRoot) });
    return true;
  }
  if (url.pathname === "/api/hosted/allowance" && method === "GET") {
    helpers.sendJson(response, 200, await readHostedAllowance(helpers.projectRoot));
    return true;
  }
  if (url.pathname === "/api/profile-settings/source/preview" && method === "POST") {
    const body = asRecord(await helpers.readJsonBody(request));
    const profileId = typeof body["profileId"] === "string" ? body["profileId"] : "";
    const path = profileSettingsPath(profileId);
    if (!path) helpers.fail(400, "Unknown Profile id.");
    const target = body["target"];
    if (target !== "own" && target !== "hosted" && target !== "default") helpers.fail(400, "target must be own, hosted or default.");
    const name = typeof body["profileName"] === "string" && body["profileName"].trim() ? body["profileName"].trim().slice(0, 120) : profileId;
    const machine = await readModelSettings(helpers.projectRoot, helpers.notchedRoot);
    const sameAsMachine = target === "default" || target === "own" && machine.modelSource.source === "own";
    let text4 = null;
    const changes = [];
    if (!sameAsMachine) {
      if (!machine.council.settings || !machine.supervisor.settings) helpers.fail(409, "Council and Supervisor have no settings on this machine to start from. Set them up in Settings first.");
      const sections = await profileSectionsFor(target, { projectRoot: helpers.projectRoot });
      const council = applyCouncilProfileSettings(machine.council.settings, sections.council);
      const supervisor = applySupervisorProfileSettings(machine.supervisor.settings, sections.supervisor);
      if (!council.settings || !supervisor.config) helpers.fail(400, `These models aren't valid: ${[...council.errors, ...supervisor.errors].join(" ")}`);
      text4 = `${JSON.stringify({ schemaVersion: PROFILE_SETTINGS_SCHEMA, council: sections.council, supervisor: sections.supervisor }, null, 2)}
`;
      changes.push(`Save ${name}'s own models in ${path}. Budgets stay the machine's.`);
      changes.push(...council.settings.members.map((member) => `Council ${capitalize(member.id)}: ${PROVIDERS[member.provider].name}, ${member.model}`));
      changes.push(`Supervisor: ${PROVIDERS[supervisor.config.provider].name}, ${supervisor.config.model}`);
      const env = await loadProviderEnvironment(helpers.projectRoot);
      changes.push(...modelFixes(council.settings, supervisor.config, env).map(fixSentence));
    } else changes.push(`Remove ${path}: ${name} uses the models every Profile uses (${machine.modelSource.label}).`);
    if (machine.council.source === "project" || machine.supervisor.source === "project") changes.push("This project has its own settings file, which still decides in this project.");
    const token = helpers.previews.remember("profile-settings", { path, text: text4 });
    helpers.sendJson(response, 200, { token, changes });
    return true;
  }
  if (url.pathname === "/api/settings/keys/preview" && method === "POST") {
    const body = asRecord(await helpers.readJsonBody(request));
    const name = body["name"];
    if (typeof name !== "string" || !PROVIDER_SETTINGS.includes(name)) helpers.fail(400, "Unknown setting name.");
    const settingName = name;
    const remove = body["remove"] === true;
    let value = null;
    if (!remove) {
      const raw = body["value"];
      if (typeof raw !== "string" || !raw.trim()) helpers.fail(400, "Enter a value.");
      value = raw.trim();
      if (value.length > MAX_VALUE_LENGTH || /[\r\n\0]/.test(value)) helpers.fail(400, "That value is too long or has a line break.");
    }
    const home = notchedHome();
    const token = helpers.previews.remember("settings-key", { name: settingName, value });
    const [sources, pluginState] = await Promise.all([describeProviderSettings(helpers.projectRoot), readPluginState()]);
    const changes = [
      remove ? `Remove ${settingName} from ${join31(home, ".env.local")}. Other lines are kept.` : `Save ${settingName} in ${join31(home, ".env.local")}. Other lines are kept; the value is never shown again.`,
      ...sources[settingName] === "project" ? [`This project's own .env.local also sets ${settingName}, and it wins in this project.`] : [],
      ...sources[settingName] === "environment" ? [`${settingName} is also set in the environment, which wins everywhere.`] : [],
      ...sourceWithPlugin(sources[settingName], settingName, pluginState) === "plugin" ? [`The Notched plugin's settings in Claude Code also hold ${settingName}, and Claude Code sessions use that one. Change it there: /plugin, then Notched, then Configure options.`] : []
    ];
    helpers.sendJson(response, 200, { token, changes });
    return true;
  }
  if (url.pathname === "/api/settings/keys/apply" && method === "POST") {
    const plan = takePlan(helpers, "settings-key", await helpers.readJsonBody(request));
    await writeEnvSetting(join31(notchedHome(), ".env.local"), plan.name, plan.value);
    helpers.sendJson(response, 200, { done: [plan.value === null ? `Removed ${plan.name}.` : `Saved ${plan.name}.`], settings: await readModelSettings(helpers.projectRoot, helpers.notchedRoot) });
    return true;
  }
  if (url.pathname === "/api/settings/council/preview" && method === "POST") {
    const body = asRecord(await helpers.readJsonBody(request));
    refuseProjectFile(helpers, COUNCIL_CONFIG_FILE);
    const parsed = validateCouncilSettings(body["settings"]);
    if (!parsed.settings) helpers.fail(400, `These Council settings aren't valid: ${parsed.errors.join(" ")}`);
    const settings = parsed.settings;
    const text4 = councilSettingsFileText(settings);
    const runtime = validateCouncilConfig(JSON.parse(text4));
    if (!runtime.config) helpers.fail(409, `Council can't use these settings yet: ${runtime.errors.join(" ")}`);
    const path = join31(notchedHome(), COUNCIL_CONFIG_FILE);
    const token = helpers.previews.remember("settings-council", { path, text: text4 });
    helpers.sendJson(response, 200, {
      token,
      changes: [
        `Save Council settings in ${path}.`,
        ...settings.members.map((member) => `${capitalize(member.id)}: ${PROVIDERS[member.provider].name}, ${member.model}`),
        ...settings.triage ? [`Quick check first: ${settings.triage.models.map((item) => `${PROVIDERS[item.provider].name} (${item.model})`).join(", then ")}`] : ["No quick check first: every prompt is planned."],
        `Budget per prompt: ${settings.budgets.maxTotalTokens} tokens, $${settings.budgets.maxCostUsd}, ${Math.round(settings.budgets.maxTimeMs / 1e3)} s.`
      ]
    });
    return true;
  }
  if (url.pathname === "/api/settings/supervisor/preview" && method === "POST") {
    const body = asRecord(await helpers.readJsonBody(request));
    refuseProjectFile(helpers, SUPERVISOR_CONFIG_FILE);
    const parsed = validateSupervisorConfig(body["settings"]);
    if (!parsed.config) helpers.fail(400, `These Supervisor settings aren't valid: ${parsed.errors.join(" ")}`);
    const config = parsed.config;
    const path = join31(notchedHome(), SUPERVISOR_CONFIG_FILE);
    const token = helpers.previews.remember("settings-supervisor", { path, text: `${JSON.stringify(config, null, 2)}
` });
    helpers.sendJson(response, 200, {
      token,
      changes: [
        `Save Supervisor settings in ${path}.`,
        `Final review (Notch 3): ${PROVIDERS[config.provider].name}, ${config.model}.`,
        `Profiles that ask for a model kind: ${["fast", "balanced", "strong"].map((kind) => `${kind} ${config.kinds?.[kind] ?? `${config.model} (the model above)`}`).join(", ")}.`,
        `Budget per review: ${config.budgets.maxTotalTokens} tokens, $${config.budgets.maxCostUsd}, ${Math.round(config.budgets.maxTimeMs / 1e3)} s.`
      ]
    });
    return true;
  }
  if (url.pathname === "/api/profile-settings" && method === "GET") {
    const profileId = url.searchParams.get("profileId") ?? "";
    if (!profileSettingsPath(profileId)) helpers.fail(400, "Unknown Profile id.");
    helpers.sendJson(response, 200, await readProfileModels(helpers.projectRoot, helpers.notchedRoot, profileId));
    return true;
  }
  if (url.pathname === "/api/profile-settings/preview" && method === "POST") {
    const body = asRecord(await helpers.readJsonBody(request));
    const profileId = typeof body["profileId"] === "string" ? body["profileId"] : "";
    const path = profileSettingsPath(profileId);
    if (!path) helpers.fail(400, "Unknown Profile id.");
    const name = typeof body["profileName"] === "string" && body["profileName"].trim() ? body["profileName"].trim().slice(0, 120) : profileId;
    const machine = await readModelSettings(helpers.projectRoot, helpers.notchedRoot);
    const council = body["council"] ?? null;
    const supervisor = body["supervisor"] ?? null;
    const changes = [];
    if (council !== null) {
      if (!machine.council.settings) helpers.fail(409, "Council has no settings on this machine to start from. Set them up in Settings first.");
      const layered = applyCouncilProfileSettings(machine.council.settings, council);
      if (!layered.settings) helpers.fail(400, `These Council models aren't valid: ${layered.errors.join(" ")}`);
      changes.push(...layered.settings.members.map((member) => `Council ${capitalize(member.id)}: ${PROVIDERS[member.provider].name}, ${member.model}`));
      if (machine.council.source === "project") changes.push(`This project has its own ${COUNCIL_CONFIG_FILE}, which still decides in this project.`);
      if (machine.council.isDefault) changes.push("Council has no settings saved on this machine yet; this Profile's models apply once Council is set up in Settings.");
    } else changes.push("Council: the same models as every Profile.");
    if (supervisor !== null) {
      if (!machine.supervisor.settings) helpers.fail(409, "Supervisor has no settings on this machine to start from. Set them up in Settings first.");
      const layered = applySupervisorProfileSettings(machine.supervisor.settings, supervisor);
      if (!layered.config) helpers.fail(400, `These Supervisor models aren't valid: ${layered.errors.join(" ")}`);
      const config = layered.config;
      changes.push(`Supervisor: ${PROVIDERS[config.provider].name}, ${config.model}`);
      if (machine.supervisor.source === "project") changes.push(`This project has its own ${SUPERVISOR_CONFIG_FILE}, which still decides in this project.`);
      if (machine.supervisor.isDefault) changes.push("Supervisor has no settings saved on this machine yet; this Profile's models apply once Supervisor is set up in Settings.");
    } else changes.push("Supervisor: the same model as every Profile.");
    const text4 = council === null && supervisor === null ? null : `${JSON.stringify({ schemaVersion: PROFILE_SETTINGS_SCHEMA, ...council !== null ? { council } : {}, ...supervisor !== null ? { supervisor } : {} }, null, 2)}
`;
    changes.unshift(text4 === null ? `Remove ${path}: ${name} uses the models every Profile uses.` : `Save ${name}'s own models in ${path}. Budgets stay the machine's.`);
    const token = helpers.previews.remember("profile-settings", { path, text: text4 });
    helpers.sendJson(response, 200, { token, changes });
    return true;
  }
  if (url.pathname === "/api/profile-settings/apply" && method === "POST") {
    const plan = takePlan(helpers, "profile-settings", await helpers.readJsonBody(request));
    if (plan.text === null) await rm11(plan.path, { force: true });
    else await writeFileAtomic(plan.path, plan.text);
    helpers.sendJson(response, 200, { done: [plan.text === null ? `Removed ${plan.path}.` : `Saved ${plan.path}.`] });
    return true;
  }
  for (const kind of ["council", "supervisor"]) {
    if (url.pathname === `/api/settings/${kind}/apply` && method === "POST") {
      const plan = takePlan(helpers, `settings-${kind}`, await helpers.readJsonBody(request));
      await writeFileAtomic(plan.path, plan.text);
      helpers.sendJson(response, 200, { done: [`Saved ${plan.path}.`], settings: await readModelSettings(helpers.projectRoot, helpers.notchedRoot) });
      return true;
    }
  }
  return false;
};
async function readModelSettings(projectRoot, notchedRoot) {
  const home = notchedHome();
  const [sources, pluginState, env] = await Promise.all([describeProviderSettings(projectRoot), readPluginState(), usableEnvironment(projectRoot)]);
  const where = (source2) => source2 === "environment" ? "set in the environment" : source2 === "plugin" ? "in the Notched plugin's settings in Claude Code (/plugin, then Notched, then Configure options)" : source2 === "project" ? "in this project's .env.local" : source2 === "machine" ? `in ${join31(home, ".env.local")}` : "not set";
  const source = (name) => sourceWithPlugin(sources[name], name, pluginState);
  const council = await readEditable(projectRoot, notchedRoot, COUNCIL_CONFIG_FILE, (value) => {
    const parsed = validateCouncilSettings(value);
    return parsed.settings ? { value: parsed.settings } : { problem: parsed.errors.join(" ") };
  });
  const supervisor = await readEditable(projectRoot, notchedRoot, SUPERVISOR_CONFIG_FILE, (value) => {
    const parsed = validateSupervisorConfig(value);
    return parsed.config ? { value: parsed.config } : { problem: parsed.errors.join(" ") };
  });
  return {
    notchedHome: home,
    providers: PROVIDER_IDS.map((id) => {
      const info = PROVIDERS[id];
      const names = [info.keyVariable, ...info.extraVariables];
      return {
        id,
        name: info.name,
        note: info.note,
        structured: info.structured,
        reportsCost: info.reportsCost,
        keyRequired: info.keyRequired,
        // Keys and the Notched token are secrets: typed into a password field and never shown again.
        variables: names.map((name) => ({ name, secret: /_(KEY|TOKEN)$/.test(name), source: source(name), where: where(source(name)) }))
      };
    }),
    councilRuntimeProviders: COUNCIL_RUNTIME_PROVIDERS,
    council,
    supervisor,
    modelSource: sourceView(council.settings, supervisor.settings, env),
    hosted: { connected: providerReady("hosted", env), missing: [PROVIDERS.hosted.keyVariable, ...PROVIDERS.hosted.extraVariables].filter((name) => !env[name]) }
  };
}
function sourceView(council, supervisor, env) {
  const source = modelSourceOf(council, supervisor);
  return { source, label: modelSourceLabel(source, council, supervisor), fixes: modelFixes(council, supervisor, env) };
}
async function usableEnvironment(projectRoot) {
  const [env, pluginState] = await Promise.all([loadProviderEnvironment(projectRoot), readPluginState()]);
  for (const name of pluginState?.pluginSettings ?? []) env[name] ??= "held by the plugin";
  return env;
}
async function readHostedAllowance(projectRoot) {
  const env = await loadProviderEnvironment(projectRoot);
  if (!providerReady("hosted", env)) return { state: "not-connected" };
  try {
    const allowance = await createProvider("hosted", { projectRoot, getEnvironment: async () => env }).allowance();
    return { state: "ok", ...allowance };
  } catch (error) {
    if (error instanceof HostedError) return { state: "refused", code: error.code, message: error.message, ...error.periodEndsAt ? { periodEndsAt: error.periodEndsAt } : {} };
    return { state: "unreachable", message: "Notched Hosted could not be reached." };
  }
}
function fixSentence(fix) {
  return fix.kind === "hosted" ? `${fix.users.join(" and ")} will not run until a Notched account is connected (${fix.variables.join(" and ")}): sign in on the Account screen.` : `${fix.users.join(" and ")} will not run until ${fix.variables.join(" and ")} is added: ${fix.action} in Settings.`;
}
async function readProfileModels(projectRoot, notchedRoot, profileId) {
  const machine = await readModelSettings(projectRoot, notchedRoot);
  let own = null;
  let problem = null;
  try {
    const read = await readProfileSettings(profileId);
    if (read) own = { ...read.council !== void 0 ? { council: read.council } : {}, ...read.supervisor !== void 0 ? { supervisor: read.supervisor } : {} };
  } catch (error) {
    problem = error instanceof Error ? error.message : String(error);
  }
  const layer = (config, section, apply) => {
    if (config.source === "project" || section === void 0 || !config.settings) return { source: config.source, machine: config.settings, effective: config.settings, own: false };
    const layered = apply(config.settings, section);
    if (!layered.value) problem ??= layered.errors.join(" ");
    return { source: config.source, machine: config.settings, effective: layered.value ?? config.settings, own: layered.value !== void 0 };
  };
  const council = layer(machine.council, own?.council, (base, section) => {
    const result2 = applyCouncilProfileSettings(base, section);
    return { ...result2.settings ? { value: result2.settings } : {}, errors: result2.errors };
  });
  const supervisor = layer(machine.supervisor, own?.supervisor, (base, section) => {
    const result2 = applySupervisorProfileSettings(base, section);
    return { ...result2.config ? { value: result2.config } : {}, errors: result2.errors };
  });
  const env = await usableEnvironment(projectRoot);
  return {
    profileId,
    path: profileSettingsPath(profileId),
    own,
    problem,
    providers: machine.providers.map(({ id, name, structured }) => ({ id, name, structured })),
    councilRuntimeProviders: machine.councilRuntimeProviders,
    council,
    supervisor,
    modelSource: { ...sourceView(council.effective, supervisor.effective, env), machine: machine.modelSource, own: council.own || supervisor.own }
  };
}
async function readProfileSources(projectRoot, notchedRoot, profileIds) {
  const machine = await readModelSettings(projectRoot, notchedRoot);
  const profiles = {};
  for (const profileId of new Set(profileIds)) {
    if (!profileSettingsPath(profileId)) continue;
    const read = await readProfileSettings(profileId).catch(() => void 0);
    if (!read || read.council === void 0 && read.supervisor === void 0) continue;
    const council = machine.council.source !== "project" && read.council !== void 0 && machine.council.settings ? applyCouncilProfileSettings(machine.council.settings, read.council).settings ?? machine.council.settings : machine.council.settings;
    const supervisor = machine.supervisor.source !== "project" && read.supervisor !== void 0 && machine.supervisor.settings ? applySupervisorProfileSettings(machine.supervisor.settings, read.supervisor).config ?? machine.supervisor.settings : machine.supervisor.settings;
    profiles[profileId] = modelSourceOf(council, supervisor);
  }
  return { machine: machine.modelSource, profiles };
}
async function readEditable(projectRoot, notchedRoot, file, parse) {
  const found = findConfigFile(projectRoot, file);
  const path = found?.path ?? join31(notchedRoot, file);
  let parsedValue;
  try {
    const text4 = await readFile33(path, "utf8");
    if (text4.length > MAX_FILE_BYTES3) throw new Error("too large");
    parsedValue = JSON.parse(text4.replace(/^﻿/, ""));
  } catch {
    return { source: found ? found.source : "none", path: found?.path ?? null, settings: null, isDefault: !found, problem: found ? "The settings file could not be read." : null };
  }
  const parsed = parse(parsedValue);
  return { source: found ? found.source : "none", path: found?.path ?? null, settings: parsed.value ?? null, isDefault: !found, problem: parsed.problem ?? null };
}
function takePlan(helpers, kind, body) {
  const record6 = asRecord(body);
  if (record6["confirm"] !== true) helpers.fail(400, "Saving needs an explicit confirm after the preview.");
  const token = record6["token"];
  if (typeof token !== "string" || !token) helpers.fail(400, "The preview token is required.");
  const plan = helpers.previews.take(kind, token);
  if (!plan) helpers.fail(400, "Unknown, expired, or already used preview. Preview again.");
  return plan;
}
function refuseProjectFile(helpers, file) {
  const found = findConfigFile(helpers.projectRoot, file);
  if (found?.source === "project") helpers.fail(409, `This project has its own ${file}, which decides here. Edit that file in the project instead.`);
}
async function writeEnvSetting(path, name, value) {
  let lines = [];
  try {
    const text4 = await readFile33(path, "utf8");
    if (text4.length > MAX_FILE_BYTES3) throw new Error(`${path} is too large to edit safely.`);
    lines = text4.split(/\r?\n/);
    if (lines.at(-1) === "") lines.pop();
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const matches = (line) => new RegExp(`^\\s*${name}\\s*=`).test(line);
  const kept = lines.filter((line) => !matches(line));
  if (value !== null) kept.push(`${name}=${quoteEnv(value)}`);
  await writeFileAtomic(path, kept.length ? `${kept.join("\n")}
` : "", 384);
}
function quoteEnv(value) {
  if (!/[\s#'"]/.test(value)) return value;
  return value.includes('"') ? `'${value}'` : `"${value}"`;
}
async function writeFileAtomic(path, text4, mode = 420) {
  await mkdir22(join31(path, ".."), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomUUID10()}.tmp`;
  try {
    await writeFile20(temporary, text4, { encoding: "utf8", flag: "wx", mode });
    await chmod(temporary, mode).catch(() => void 0);
    await rename11(temporary, path);
  } finally {
    await rm11(temporary, { force: true }).catch(() => void 0);
  }
}
function asRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value : {};
}
function capitalize(text4) {
  return text4.charAt(0).toUpperCase() + text4.slice(1);
}

// src/hostedAccount.ts
var SIGN_IN_TTL_MS = 10 * 6e4;
var MAX_PENDING = 20;
var CALLBACK_PATH = "/hosted/callback";
var pending = /* @__PURE__ */ new Map();
var hostedAccountRoutes = async (url, method, request, response, helpers) => {
  if (url.pathname === "/api/hosted/account" && method === "GET") {
    helpers.sendJson(response, 200, await readHostedAccount(helpers.projectRoot));
    return true;
  }
  if (url.pathname === "/api/hosted/signin" && method === "POST") {
    const env = await loadProviderEnvironment(helpers.projectRoot);
    let baseUrl;
    try {
      baseUrl = hostedBaseUrl(env);
    } catch (error) {
      helpers.fail(400, error instanceof Error ? error.message : String(error));
    }
    const port = Number(url.port);
    if (!Number.isInteger(port) || port <= 0) helpers.fail(503, "The local server is still starting.");
    const now = Date.now();
    for (const [key2, item] of pending) if (item.expiresAt < now) pending.delete(key2);
    while (pending.size >= MAX_PENDING) pending.delete(pending.keys().next().value);
    const state = randomBytes(24).toString("base64url");
    const verifier = randomBytes(32).toString("base64url");
    const redirectUri = `http://127.0.0.1:${port}${CALLBACK_PATH}`;
    pending.set(state, { verifier, redirectUri, baseUrl, expiresAt: now + SIGN_IN_TTL_MS });
    const challenge = createHash11("sha256").update(verifier).digest("base64url");
    const signInUrl = hostedConnectUrl(baseUrl, { redirectUri, state, codeChallenge: challenge, device: hostname() || "this computer" });
    const opened = await openInBrowser(signInUrl);
    helpers.sendJson(response, 200, { url: signInUrl, opened });
    return true;
  }
  if (url.pathname === "/api/hosted/signout/preview" && method === "POST") {
    const source = await tokenSource(helpers.projectRoot);
    if (source === "missing") helpers.fail(409, "No Notched account is connected on this computer.");
    if (source !== "machine") helpers.fail(409, elsewhere(source));
    const path = join32(notchedHome(), ".env.local");
    const token = helpers.previews.remember("hosted-signout", { path });
    helpers.sendJson(response, 200, { token, changes: [
      "Revoke this computer's Notched token on Notched Hosted, so it can no longer be used anywhere.",
      `Remove NOTCHED_HOSTED_TOKEN from ${path}.`,
      "Council and Supervisor on Notched Hosted stop working here until you sign in again; your own keys are not touched."
    ] });
    return true;
  }
  if (url.pathname === "/api/hosted/signout/apply" && method === "POST") {
    const body = await helpers.readJsonBody(request);
    if (body?.["confirm"] !== true || typeof body["token"] !== "string") helpers.fail(400, "Signing out needs an explicit confirm after the preview.");
    const plan = helpers.previews.take("hosted-signout", body["token"]);
    if (!plan) helpers.fail(400, "Unknown, expired, or already used preview. Preview again.");
    const done = [];
    try {
      await createProvider("hosted", { projectRoot: helpers.projectRoot }).revokeToken();
      done.push("Revoked the token on Notched Hosted.");
    } catch {
      done.push("Notched Hosted could not be reached, so the token was not revoked there; revoke it on notched.dev (Account, Tokens).");
    }
    await writeEnvSetting(plan.path, "NOTCHED_HOSTED_TOKEN", null);
    done.push("Removed the token from this computer.");
    helpers.sendJson(response, 200, { done, account: await readHostedAccount(helpers.projectRoot) });
    return true;
  }
  return false;
};
var lastSignIn = null;
async function hostedCallback(url) {
  const result2 = await finishSignIn(url);
  if (result2.outcome !== "expired") lastSignIn = { ...result2, at: Date.now() };
  return result2;
}
async function finishSignIn(url) {
  const state = url.searchParams.get("state") ?? "";
  const item = pending.get(state);
  if (!item || item.expiresAt < Date.now()) return { outcome: "expired" };
  pending.delete(state);
  if (url.searchParams.get("error")) return { outcome: "cancelled" };
  const code = url.searchParams.get("code");
  if (!code) return { outcome: "failed" };
  try {
    const { token } = await exchangeHostedConnectCode(item.baseUrl, { code, codeVerifier: item.verifier, redirectUri: item.redirectUri });
    await writeEnvSetting(join32(notchedHome(), ".env.local"), "NOTCHED_HOSTED_TOKEN", token);
    return { outcome: "connected" };
  } catch (error) {
    return { outcome: "failed", ...error instanceof HostedError ? { code: error.code } : {} };
  }
}
var CALLBACK_TEXT = {
  connected: ["Signed in", "This computer is connected to your Notched account. Notched is open again; you can close this tab."],
  cancelled: ["Sign-in cancelled", "Nothing changed. You can close this tab."],
  expired: ["This sign-in has expired", "It took too long or was already used. Start again in Notched, Account."],
  failed: ["Sign-in did not finish", "Notched Hosted did not accept the code. Start again in Notched, Account."]
};
function callbackPage(outcome) {
  const [title, text4] = CALLBACK_TEXT[outcome];
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title} \xB7 Notched</title><link rel="stylesheet" href="/styles.css"></head><body><main class="callback-page"><h1>${title}</h1><p>${text4}</p></main></body></html>`;
}
async function readHostedAccount(projectRoot) {
  const env = await loadProviderEnvironment(projectRoot);
  let address;
  try {
    address = hostedBaseUrl(env);
  } catch {
    address = env.NOTCHED_HOSTED_URL ?? "";
  }
  const manageUrl = manageAddress(address);
  const source = await tokenSource(projectRoot);
  if (source === "missing") return { state: "not-connected", address, manageUrl, lastSignIn };
  if (source === "plugin") return { state: "unreachable", message: "The Notched plugin in Claude Code holds this computer's token, so Desktop cannot use it to show the account. Claude Code sessions use it.", tokenSource: source, address, manageUrl };
  try {
    const account = await createProvider("hosted", { projectRoot, getEnvironment: async () => env }).account();
    return { state: "ok", ...account, tokenSource: source, address, manageUrl };
  } catch (error) {
    if (error instanceof HostedError) return { state: "refused", code: error.code, message: error.message, tokenSource: source, address, manageUrl };
    return { state: "unreachable", message: "Notched Hosted could not be reached.", tokenSource: source, address, manageUrl };
  }
}
async function tokenSource(projectRoot) {
  const sources = await describeProviderSettings(projectRoot);
  return sourceWithPlugin(sources.NOTCHED_HOSTED_TOKEN, "NOTCHED_HOSTED_TOKEN", await readPluginState());
}
function elsewhere(source) {
  if (source === "project") return "This project's own .env.local holds the Notched token; remove NOTCHED_HOSTED_TOKEN there.";
  if (source === "environment") return "The Notched token is set in the environment; unset NOTCHED_HOSTED_TOKEN where it is set.";
  return "The Notched plugin holds the token; change it in Claude Code: /plugin, then Notched, then Configure options.";
}
function manageAddress(address) {
  try {
    if (!address || address === HOSTED_DEFAULT_URL) return "https://notched.dev/account";
    return new URL("/account", new URL(address).origin).toString();
  } catch {
    return "https://notched.dev/account";
  }
}
var opener = defaultOpener;
function openInBrowser(url) {
  return opener(url);
}
function defaultOpener(url) {
  return new Promise((resolve15) => {
    const [command, args] = process.platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", url]] : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
    try {
      const child = spawn3(command, args, { detached: true, stdio: "ignore", windowsHide: true });
      child.once("error", () => resolve15(false));
      child.once("spawn", () => {
        child.unref();
        resolve15(true);
      });
    } catch {
      resolve15(false);
    }
  });
}

// src/server.ts
import { randomUUID as randomUUID12 } from "node:crypto";
import { lstat as lstat5, readFile as readFile41 } from "node:fs/promises";
import { dirname as dirname12, extname, join as join41, normalize as normalize2, resolve as resolve14, sep as sep4 } from "node:path";
import { fileURLToPath as fileURLToPath4 } from "node:url";

// src/projectProfile.ts
import { realpath as realpath3 } from "node:fs/promises";
import { join as join33 } from "node:path";

// src/flowView.ts
var RULE_WORDS = {
  "notched-state": "changing Notched's own records or settings",
  "skip-verification": "skipping verification (--no-verify)",
  "check-changed": "changing what is checked",
  "repeat-without-change": "repeating a command without changing anything",
  "test-disabled": "switching off a test",
  "edit-churn": "editing the same file over and over"
};
var ACTION_WORDS = { off: "off", nudge: "warns", block: "stops it", ask: "stops it to ask you" };
function flowView(entry, editionId2) {
  let nodes;
  try {
    nodes = compileProfileEdition(entry.package, editionId2).nodes;
  } catch (error) {
    return { nodes: [], problem: error instanceof Error ? error.message : String(error) };
  }
  return { nodes: nodes.map(nodeView) };
}
function withFlows(entry) {
  const { package: _package, intensities, ...card } = entry;
  return { ...card, intensities: intensities.map((intensity) => ({ ...intensity, flow: flowView(entry, intensity.id) })) };
}
function nodeView(node) {
  const view3 = { moment: node.moment, type: node.type, title: titleFor(node) };
  const detail = detailFor(node);
  if (detail) view3.detail = detail;
  const model = node.model ?? node.judge?.model;
  if (model) view3.model = modelWords(model);
  if (isSealed(node)) view3.sealed = true;
  if (node.when) view3.when = conditionWords(node.when);
  const blocks = node.settings.blocks;
  if (blocks === "never" || blocks === "fail" || blocks === "unknown") view3.blocks = blocks;
  if (node.builtin) view3.builtin = node.builtin;
  if (node.type === "council") view3.requirements = node.settings.requirements === "guidance" ? "guidance" : "required";
  return view3;
}
function titleFor(node) {
  switch (node.type) {
    case "triage":
      return "Quick check: does the prompt ask for a change?";
    case "context":
      return "Prepares what the planners see";
    case "council":
      return node.builtin === "council-config" ? "Council plans to-dos (from this machine's Council settings)" : `Council plans to-dos (${(node.members ?? []).map((member) => member.persona).join(", ") || "its members"})`;
    case "agent-guidance":
      return "Gives your agent this Profile's guidance";
    case "supervisor-rules":
      return node.builtin === "supervisor-default-rules" ? "Watches each tool call with Notched's rules" : "Watches each tool call with this Profile's rules";
    case "supervisor-model":
      return "A model looks when a rule flags something";
    case "checks":
      return "Runs your project's checks";
    case "evaluator":
      return node.builtin === "claims-review" ? "Supervisor reviews the agent's claims (model judgment)" : "A model judges the result (model judgment)";
    case "guard":
      return "Notched checks itself, no model";
    case "gate":
      return "Decides: passed, failed, or not sure";
    default:
      return `Not supported here yet (${node.role ?? node.type})`;
  }
}
function detailFor(node) {
  switch (node.type) {
    case "council": {
      const todos = node.settings.requirements === "guidance" ? "To-dos guide the agent." : "The agent must account for every to-do.";
      return node.judge ? `${todos} A judge merges the proposals.` : todos;
    }
    case "supervisor-rules": {
      if (!node.rules || Object.keys(node.rules).length === 0) return "Built-in rules at their defaults.";
      return Object.entries(node.rules).map(([rule, setting]) => `${RULE_WORDS[rule] ?? rule}: ${ACTION_WORDS[setting?.action ?? DEFAULT_RULE_ACTIONS[rule] ?? "nudge"] ?? setting?.action}${setting?.limit ? ` (after ${setting.limit})` : ""}`).join("; ");
    }
    case "checks": {
      const required = node.settings.required;
      return Array.isArray(required) && required.length ? `Must pass: ${required.join(", ")}.` : "Every check the project defines.";
    }
    case "guard":
      return (node.guards ?? []).map(guardWords).join("; ");
    case "agent-guidance":
    case "evaluator":
    case "supervisor-model":
      return node.summary;
    default:
      return node.summary;
  }
}
function guardWords(check) {
  switch (check.kind) {
    case "dependencies-unchanged":
      return "no dependencies added or changed";
    case "tests-not-removed":
      return "no tests removed";
    case "files-unchanged":
      return `files matching ${check.glob} unchanged`;
    case "no-new-files":
      return `no new files matching ${check.glob}`;
  }
}
function conditionWords(condition) {
  switch (condition.kind) {
    case "triage.changeRequested":
      return "only when the prompt asks for a change";
    case "checks.passed":
      return "only when the checks passed";
    case "checks.failed":
      return "only when a check failed";
    case "attempt-below":
      return `only on the first ${condition.limit - 1} attempt(s)`;
    case "supervisor.flagged":
      return `only when Supervisor flagged ${RULE_WORDS[condition.rule] ?? condition.rule}`;
    case "files.changed":
      return `only when files matching ${condition.glob} changed`;
  }
}
function modelWords(model) {
  const kind = { fast: "a fast model", balanced: "a balanced model", strong: "a strong model" }[model.kind];
  if (model.pinned) return `${kind}: always ${model.pinned}`;
  if (model.prefer) return `${kind}, preferably ${model.prefer}`;
  return kind;
}
function isSealed(node) {
  const prompts = [node.prompt, node.judge?.prompt, ...(node.members ?? []).map((member) => member.prompt)];
  return prompts.some((prompt) => prompt !== void 0 && "sealed" in prompt);
}

// src/projectProfile.ts
var ProjectProfileError = class extends Error {
  constructor(status2, message2) {
    super(message2);
    this.status = status2;
  }
  status;
};
async function projectFile(projectRoot) {
  const rootReal = await realpath3(projectRoot);
  return join33(rootReal, PROJECT_PROFILE_FILE);
}
function projectView(project, entries, file) {
  const selection = project.state === "ok" ? project.selection : null;
  return {
    state: project.state,
    selection,
    errors: project.state === "invalid" ? project.errors : [],
    problem: selection ? validateProjectProfileSelection(selection, entries) : [],
    file
  };
}
async function readLibraryPage(projectRoot) {
  const [listing, project, file] = await Promise.all([listedLibrary(), readProjectProfile(projectRoot), projectFile(projectRoot)]);
  return { entries: listing.all.map((entry) => withFlows(entry)), invalid: listing.invalid, project: projectView(project, listing.all, file), projectRoot };
}
async function readProfilePage(projectRoot, profileId, version) {
  const listing = await listedLibrary();
  const entry = listing.all.find((item) => item.profileId === profileId && item.version === version);
  if (!entry) throw new ProjectProfileError(404, `Profile ${profileId}@${version} is not in the library.`);
  const [project, file] = await Promise.all([readProjectProfile(projectRoot), projectFile(projectRoot)]);
  return { entry: withFlows(entry), project: projectView(project, listing.all, file) };
}

// src/machine.ts
import { readFile as readFile34 } from "node:fs/promises";
var MAX_CONFIG_BYTES = 512 * 1024;
function providerSourceText(source, home) {
  if (source === "environment") return "set in the environment";
  if (source === "plugin") return "found in the Notched plugin's settings in Claude Code";
  if (source === "project") return "found in this project's .env.local";
  if (source === "machine") return `found in ${home}/.env.local`;
  return "missing";
}
function configWhere(source, path, home) {
  return source === "project" ? "this project's own file" : `Notched's per-machine folder (${home})`;
}
async function readConfig(file, home) {
  const view3 = { source: file.source, path: file.path, where: configWhere(file.source, file.path, home), provider: null, model: null, triage: null, memberCount: null };
  let parsed;
  try {
    const text4 = await readFile34(file.path, "utf8");
    if (text4.length > MAX_CONFIG_BYTES) return view3;
    parsed = JSON.parse(text4);
  } catch {
    return view3;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return view3;
  const record6 = parsed;
  if (typeof record6["provider"] === "string") view3.provider = record6["provider"];
  if (typeof record6["model"] === "string") view3.model = record6["model"];
  if (Array.isArray(record6["members"])) {
    view3.memberCount = record6["members"].length;
    const first = record6["members"].find((member) => typeof member === "object" && member !== null && !Array.isArray(member));
    if (first) {
      if (view3.provider === null && typeof first["provider"] === "string") view3.provider = first["provider"];
      if (view3.model === null && typeof first["model"] === "string") view3.model = first["model"];
    }
  }
  const triage = record6["triage"];
  if (typeof triage === "object" && triage !== null && !Array.isArray(triage)) {
    const triageRecord = triage;
    const provider = ["jev", "openrouter"].find((id) => typeof triageRecord[id] === "object" && triageRecord[id] !== null) ?? null;
    const inner = provider ? triageRecord[provider] : void 0;
    view3.triage = { provider, model: inner && typeof inner["model"] === "string" ? inner["model"] : null };
  }
  return view3;
}
async function readSettings(projectRoot) {
  const home = notchedHome();
  const [install, raw, pluginState] = await Promise.all([notchedInstallStatus(projectRoot), describeProviderSettings(projectRoot), readPluginState()]);
  const sources = { OPENROUTER_API_KEY: sourceWithPlugin(raw.OPENROUTER_API_KEY, "OPENROUTER_API_KEY", pluginState), JEV_API_KEY: sourceWithPlugin(raw.JEV_API_KEY, "JEV_API_KEY", pluginState) };
  const councilFile = findConfigFile(projectRoot, "notched.council.json");
  const supervisorFile = findConfigFile(projectRoot, "notched.supervisor.json");
  const [council, supervisor] = await Promise.all([
    councilFile ? readConfig(councilFile, home) : Promise.resolve(null),
    supervisorFile ? readConfig(supervisorFile, home) : Promise.resolve(null)
  ]);
  return {
    notchedHome: home,
    install,
    plugin: pluginInUse(pluginState),
    providers: [
      { id: "openrouter", label: "OpenRouter", setting: "OPENROUTER_API_KEY", source: sources.OPENROUTER_API_KEY, where: providerSourceText(sources.OPENROUTER_API_KEY, home) },
      { id: "jev", label: "Jev", setting: "JEV_API_KEY", source: sources.JEV_API_KEY, where: providerSourceText(sources.JEV_API_KEY, home) }
    ],
    council,
    supervisor
  };
}

// src/home.ts
import { existsSync as existsSync6 } from "node:fs";
import { readFile as readFile38 } from "node:fs/promises";
import { basename as basename3, join as join38, resolve as resolve13 } from "node:path";

// src/editions.ts
import { readdir as readdir9 } from "node:fs/promises";

// src/hookEditions.ts
import { mkdtemp as mkdtemp2, rm as rm12, writeFile as writeFile21 } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join as join34 } from "node:path";
var CACHE_MS = 5e3;
var cache = /* @__PURE__ */ new Map();
function forgetHookEditions() {
  cache.clear();
}
function hookEditions(projectRoot, environment = process.env) {
  const hit = cache.get(projectRoot);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.view;
  const view3 = askInstalledHookEditions({ projectRoot }, environment);
  cache.set(projectRoot, { at: Date.now(), view: view3 });
  return view3;
}
async function hookEditionsForPackage(packageText, fileName, projectRoot, environment = process.env) {
  const dir = await mkdtemp2(join34(tmpdir(), "notched-edition-check-"));
  try {
    await writeFile21(join34(dir, fileName), packageText, "utf8");
    return await askInstalledHookEditions({ projectRoot, libraryDir: dir }, environment);
  } finally {
    await rm12(dir, { recursive: true, force: true }).catch(() => void 0);
  }
}

// src/editions.ts
function editionSummary(choice, entries) {
  if (choice.state === "none") return { state: "none", source: null, where: null, editionId: null, editionName: null, key: null, found: false, errors: [], selection: null };
  if (choice.state === "invalid") return { state: "invalid", source: choice.source, where: choice.where, editionId: null, editionName: null, key: null, found: false, errors: choice.errors, selection: null };
  const entry = entries.find((item) => item.profileId === choice.selection.profileId && item.version === choice.selection.version);
  const edition = entry?.intensities.find((intensity) => intensity.id === choice.selection.intensityId);
  const editionId2 = edition?.editionId ?? `${choice.selection.profileId}@${choice.selection.version}/${choice.selection.intensityId}`;
  return {
    state: "ok",
    source: choice.source,
    where: choice.where,
    editionId: editionId2,
    key: `${editionId2}@${choice.selection.version}`,
    editionName: edition?.editionName ?? `${choice.selection.profileId} ${choice.selection.version} \xB7 ${choice.selection.intensityId}`,
    found: edition !== void 0,
    errors: [],
    selection: { profileId: choice.selection.profileId, version: choice.selection.version, intensityId: choice.selection.intensityId }
  };
}
async function readEditionSummary(projectRoot) {
  const [choice, library] = await Promise.all([readEditionChoice(projectRoot), listedLibrary()]);
  return editionSummary(choice, library.all);
}
async function folderExists(path) {
  try {
    const entries = await readdir9(path);
    return Array.isArray(entries);
  } catch {
    return false;
  }
}
async function readSeenProjectViews() {
  const seen = await readSeenProjects();
  return Promise.all(seen.map(async (item) => ({
    path: item.path,
    name: item.path.split(/[\\/]/).filter(Boolean).at(-1) ?? item.path,
    lastRunAt: item.lastRunAt,
    exists: await folderExists(item.path),
    choice: await readEditionSummary(item.path)
  })));
}
function isSeenProject(path, projects) {
  const normalized = path.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
  return projects.some((project) => project.path.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase() === normalized);
}
function selectionLabel(entry, selection) {
  return entry.intensities.find((intensity) => intensity.id === selection.intensityId)?.editionName ?? `${entry.profileId} ${entry.version} \xB7 ${selection.intensityId}`;
}
async function planEditionChange(input) {
  const library = await listedLibrary();
  if (input.scope === "clear") {
    return { scope: "clear", selection: null, projectRoot: input.projectRoot, target: "reset this project to the machine's default Profile", needs: [] };
  }
  if (!input.selection) throw new Error("A Profile and intensity are required.");
  const all = library.all;
  const errors = validateProjectProfileSelection(input.selection, all);
  if (errors.length > 0) throw new Error(errors.join(" "));
  const entry = all.find((item) => item.profileId === input.selection.profileId && item.version === input.selection.version);
  const v2 = entry.format === "notched.profile/2";
  const hook = await hookEditions(input.scope === "every" ? notchedHome() : input.projectRoot);
  const { profileId, version, intensityId } = input.selection;
  const check = hook.state === "ok" ? hook.editions.find((item) => item.profileId === profileId && item.version === version && item.editionId === intensityId) : void 0;
  if (check && !check.runs) throw new Error(cannotRunLine(hook, profileId, version, intensityId));
  const needs = v2 ? [] : await editionNeeds(entry, intensityId, input.projectRoot);
  if (hook.state !== "ok") needs.unshift(hook.message);
  else if (!check) needs.unshift(cannotRunLine(hook, profileId, version, intensityId));
  else needs.push(...check.notes ?? []);
  return {
    scope: input.scope,
    selection: input.selection,
    projectRoot: input.projectRoot,
    target: input.scope === "every" ? `make ${selectionLabel(entry, input.selection)} the default for every project on this machine` : `use ${selectionLabel(entry, input.selection)} only in ${input.projectRoot}`,
    needs
  };
}

// src/liveRuns.ts
import { lstat as lstat3, readFile as readFile35, readdir as readdir10, realpath as realpath4 } from "node:fs/promises";
import { join as join35, resolve as resolve11, sep as sep3 } from "node:path";
var MAX_JSON_BYTES = 1048576;
var MAX_LOG_BYTES = 20971520;
var MAX_SESSIONS = 100;
var MAX_RUNS = 2e3;
var SHA2564 = /^sha256:[0-9a-f]{64}$/;
var ISO_UTC3 = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/;
var END_REASONS = /* @__PURE__ */ new Set(["stopped", "session-ended", "superseded", "gate-failed"]);
var EVENT_NAMES = new Set(HOOK_EVENTS);
var TEST_LIKE = /\b(test|tests|typecheck|tsc|lint|vitest|jest|mocha|playwright)\b/i;
async function findProjectRoot(startDir) {
  const override = process.env["NOTCHED_PROJECT_ROOT"];
  if (override && override.trim().length > 0) return resolve11(override);
  let directory = resolve11(startDir);
  for (let depth = 0; depth < 10; depth += 1) {
    if (await exists(join35(directory, ".git")) || await exists(join35(directory, "pnpm-workspace.yaml"))) return directory;
    const parent = resolve11(directory, "..");
    if (parent === directory) break;
    directory = parent;
  }
  return process.cwd();
}
async function exists(path) {
  try {
    await lstat3(path);
    return true;
  } catch {
    return false;
  }
}
function within2(base, target) {
  return target === base || target.startsWith(`${base}${sep3}`);
}
async function realOrUndefined(path) {
  try {
    return await realpath4(path);
  } catch {
    return void 0;
  }
}
function isIso2(value) {
  return typeof value === "string" && ISO_UTC3.test(value) && Number.isFinite(Date.parse(value));
}
function isNonEmpty(value) {
  return typeof value === "string" && value.trim().length > 0;
}
function optionalNonEmpty(value) {
  return value === void 0 || isNonEmpty(value);
}
function optionalString(value) {
  return value === void 0 || typeof value === "string";
}
function optionalBoolean(value) {
  return value === void 0 || typeof value === "boolean";
}
function parseSession(value) {
  if (!isRecord(value) || value.schema !== SESSION_SCHEMA) return void 0;
  if (!isNonEmpty(value.sessionId) || !isNonEmpty(value.flowId)) return void 0;
  if (!Array.isArray(value.runIds) || !value.runIds.every(isNonEmpty)) return void 0;
  if (!optionalNonEmpty(value.activeRunId)) return void 0;
  return value;
}
function parseRun(value) {
  if (!isRecord(value) || value.schema !== RUN_SCHEMA) return void 0;
  if (!isNonEmpty(value.runId) || !isNonEmpty(value.flowId) || !isNonEmpty(value.sessionId)) return void 0;
  if (value.status !== "active" && value.status !== "ended") return void 0;
  if (!isIso2(value.startedAt)) return void 0;
  const prompt = value.prompt;
  if (!isRecord(prompt) || !SHA2564.test(String(prompt.sha256)) || !Number.isInteger(prompt.length) || prompt.length < 0) {
    return void 0;
  }
  if (value.status === "ended") {
    if (!isIso2(value.endedAt) || !isNonEmpty(value.endReason) || !END_REASONS.has(value.endReason)) return void 0;
  } else if (value.endedAt !== void 0 || value.endReason !== void 0) {
    return void 0;
  }
  return value;
}
function parseEvent(value) {
  if (!isRecord(value) || value.schema !== EVENT_SCHEMA) return void 0;
  if (!isNonEmpty(value.sessionId) || !isIso2(value.receivedAt)) return void 0;
  if (typeof value.event !== "string" || !EVENT_NAMES.has(value.event)) return void 0;
  if (value.decision !== "observed" && value.decision !== "denied") return void 0;
  if (value.decision === "denied" && !isNonEmpty(value.reason)) return void 0;
  if (!optionalNonEmpty(value.runId)) return void 0;
  if (!optionalString(value.tool) || !optionalString(value.path) || !optionalString(value.command)) return void 0;
  if (!optionalString(value.reason)) return void 0;
  if (!optionalBoolean(value.commandTruncated) || !optionalBoolean(value.stopHookActive)) return void 0;
  if (value.inputSha256 !== void 0 && !SHA2564.test(String(value.inputSha256))) return void 0;
  if (value.promptSha256 !== void 0 && !SHA2564.test(String(value.promptSha256))) return void 0;
  if (value.promptLength !== void 0 && (!Number.isInteger(value.promptLength) || value.promptLength < 0)) return void 0;
  if (value.supervisor !== void 0) {
    const supervisor = value.supervisor;
    if (!isRecord(supervisor)) return void 0;
    if (supervisor["action"] !== "nudge" && supervisor["action"] !== "block") return void 0;
    if (typeof supervisor["rule"] !== "string" || supervisor["rule"].trim().length === 0 || supervisor["rule"].length > 200) return void 0;
  }
  return value;
}
function toEventView(record6, index) {
  return {
    index,
    receivedAt: record6.receivedAt,
    event: record6.event,
    ...record6.runId ? { runId: record6.runId } : {},
    ...record6.tool ? { tool: record6.tool } : {},
    ...record6.path ? { path: record6.path } : {},
    ...record6.command ? { command: record6.command, ...record6.commandTruncated ? { commandTruncated: true } : {} } : {},
    decision: record6.decision,
    ...record6.reason ? { reason: record6.reason } : {},
    ...record6.promptSha256 ? { promptSha256: record6.promptSha256 } : {},
    ...record6.promptLength !== void 0 ? { promptLength: record6.promptLength } : {},
    ...record6.stopHookActive !== void 0 ? { stopHookActive: record6.stopHookActive } : {},
    ...record6.inputSha256 ? { inputSha256: record6.inputSha256 } : {},
    ...typeof record6.toolUseId === "string" && record6.toolUseId.length <= 200 ? { toolUseId: record6.toolUseId } : {},
    ...record6.supervisor ? { supervisor: { action: record6.supervisor.action, rule: record6.supervisor.rule, ...record6.supervisor.held ? { held: true } : {} } } : {}
  };
}
function isDeniedAction(event) {
  return event.decision === "denied" && event.event !== "Stop";
}
function countTestLike(events) {
  return events.filter((event) => event.tool === "Bash" && event.command !== void 0 && TEST_LIKE.test(event.command)).length;
}
function toRunView(run5, events) {
  const end = run5.endedAt ?? (/* @__PURE__ */ new Date()).toISOString();
  const durationMs = Math.max(0, Date.parse(end) - Date.parse(run5.startedAt));
  return {
    runId: run5.runId,
    flowId: run5.flowId,
    sessionId: run5.sessionId,
    status: run5.status,
    startedAt: run5.startedAt,
    ...run5.endedAt ? { endedAt: run5.endedAt } : {},
    ...run5.endReason ? { endReason: run5.endReason } : {},
    durationMs,
    prompt: { sha256: run5.prompt.sha256, length: run5.prompt.length, shortHash: `${run5.prompt.sha256.slice(0, 19)}\u2026` },
    counts: {
      toolCalls: events.filter((event) => event.tool !== void 0).length,
      denials: events.filter(isDeniedAction).length,
      testLikeCommands: countTestLike(events)
    },
    events
  };
}
var endedRuns = /* @__PURE__ */ new Map();
async function loadLiveRuns(startDir) {
  const generatedAt = (/* @__PURE__ */ new Date()).toISOString();
  const notes = [
    "Prompt text is never stored. Each run records only a shortened SHA-256 and the prompt length.",
    "Test-like command counts are a simple text match on recorded Bash commands; they are not evidence that a check passed.",
    "These events were recorded by Notched's Claude Code hooks. They are real run data, not the simulated sample runs.",
    "Everything here is read-only. The Desktop never writes, moves, or deletes run data."
  ];
  const root = await findProjectRoot(startDir);
  const rootReal = await realOrUndefined(root);
  const statePath2 = join35(root, ".notched", "claude-code");
  const stateReal = await realOrUndefined(statePath2);
  if (!rootReal || !stateReal || !within2(rootReal, stateReal)) {
    return {
      available: false,
      reason: `No readable Claude Code state under ${join35(".notched", "claude-code")} for this project. The hooks may not be installed, or no session has run yet.`,
      generatedAt,
      stateLocation: join35(".notched", "claude-code"),
      totals: { sessions: 0, runs: 0, activeRuns: 0, events: 0, deniedEvents: 0, eventsOutsideRuns: 0, testLikeCommands: 0 },
      sessions: [],
      unlistedRuns: [],
      outsideEvents: [],
      skipped: { files: 0, lines: 0, partialLines: 0 },
      notes
    };
  }
  const skipped = { files: 0, lines: 0, partialLines: 0 };
  const sessions = /* @__PURE__ */ new Map();
  const runs = /* @__PURE__ */ new Map();
  const eventsByRun = /* @__PURE__ */ new Map();
  const outsideEvents = [];
  const allEvents = [];
  const sessionDir = join35(stateReal, "sessions");
  for (const entry of await safeDirectory(sessionDir, MAX_SESSIONS, skipped)) {
    if (!entry.endsWith(".json")) continue;
    const value = await readJsonFile(join35(sessionDir, entry), stateReal, skipped);
    if (value === void 0) continue;
    const session = parseSession(value);
    if (!session || session.sessionId !== entry.slice(0, -".json".length)) {
      skipped.files += 1;
      continue;
    }
    sessions.set(session.sessionId, session);
  }
  const runDir = join35(stateReal, "runs");
  for (const entry of await safeDirectory(runDir, MAX_RUNS, skipped)) {
    if (!entry.endsWith(".json")) continue;
    const path = join35(runDir, entry);
    const stamp = await lstat3(path).then((info) => `${info.mtimeMs}:${info.size}`, () => void 0);
    const kept = endedRuns.get(path);
    if (kept && kept.stamp === stamp) {
      runs.set(kept.run.runId, kept.run);
      continue;
    }
    const value = await readJsonFile(path, stateReal, skipped);
    if (value === void 0) continue;
    const run5 = parseRun(value);
    if (!run5 || run5.runId !== entry.slice(0, -".json".length)) {
      skipped.files += 1;
      continue;
    }
    runs.set(run5.runId, run5);
    if (run5.status === "ended" && stamp) endedRuns.set(path, { stamp, run: run5 });
  }
  for (const entry of await safeDirectory(stateReal, MAX_SESSIONS * 4, skipped)) {
    if (!entry.endsWith(".jsonl")) continue;
    const filePath = join35(stateReal, entry);
    const fileReal = await realOrUndefined(filePath);
    if (!fileReal || !within2(stateReal, fileReal)) {
      skipped.files += 1;
      continue;
    }
    const info = await lstat3(filePath).catch(() => void 0);
    if (!info || !info.isFile()) {
      skipped.files += 1;
      continue;
    }
    if (info.size > MAX_LOG_BYTES) {
      skipped.files += 1;
      continue;
    }
    let text4;
    try {
      text4 = await readFile35(filePath, "utf8");
    } catch {
      skipped.files += 1;
      continue;
    }
    const segments = text4.split("\n");
    const endsWithNewline = text4.endsWith("\n");
    for (let index = 0; index < segments.length; index += 1) {
      const line = segments[index];
      if (line.trim().length === 0) continue;
      const isFinalSegment = index === segments.length - 1 && !endsWithNewline;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        if (isFinalSegment) skipped.partialLines += 1;
        else skipped.lines += 1;
        continue;
      }
      const record6 = parseEvent(parsed);
      if (!record6) {
        skipped.lines += 1;
        continue;
      }
      allEvents.push({ sessionId: record6.sessionId, event: toEventView(record6, index) });
    }
  }
  for (const { sessionId, event } of allEvents) {
    const runId = event.runId;
    if (runId && runs.has(runId) && runs.get(runId).sessionId === sessionId) {
      const list = eventsByRun.get(runId) ?? [];
      list.push(event);
      eventsByRun.set(runId, list);
    } else {
      outsideEvents.push({ sessionId, runId: runId ?? null, event });
    }
  }
  const sessionViews = [];
  const listedRunIds = /* @__PURE__ */ new Set();
  for (const session of sessions.values()) {
    const sessionRuns = [];
    for (const runId of session.runIds) {
      const run5 = runs.get(runId);
      if (run5 && run5.sessionId === session.sessionId) {
        sessionRuns.push(run5);
        listedRunIds.add(run5.runId);
      }
    }
    for (const run5 of runs.values()) {
      if (run5.sessionId === session.sessionId && !listedRunIds.has(run5.runId)) {
        sessionRuns.push(run5);
        listedRunIds.add(run5.runId);
      }
    }
    sessionRuns.sort((left, right) => Date.parse(left.startedAt) - Date.parse(right.startedAt));
    const runViews = sessionRuns.map((run5) => toRunView(run5, eventsByRun.get(run5.runId) ?? []));
    const outsideForSession = outsideEvents.filter((event) => event.sessionId === session.sessionId).length;
    const starts = runViews.map((run5) => Date.parse(run5.startedAt));
    const ends = runViews.map((run5) => Date.parse(run5.endedAt ?? (/* @__PURE__ */ new Date()).toISOString()));
    sessionViews.push({
      sessionId: session.sessionId,
      flowId: session.flowId,
      status: runViews.some((run5) => run5.status === "active") ? "active" : "ended",
      activeRunId: session.activeRunId ?? null,
      ...starts.length > 0 ? { startedAt: new Date(Math.min(...starts)).toISOString() } : {},
      ...ends.length > 0 ? { endedAt: new Date(Math.max(...ends)).toISOString() } : {},
      durationMs: starts.length > 0 ? Math.max(0, Math.max(...ends) - Math.min(...starts)) : null,
      runs: runViews,
      outsideEventCount: outsideForSession
    });
  }
  sessionViews.sort((left, right) => Date.parse(right.endedAt ?? right.startedAt ?? generatedAt) - Date.parse(left.endedAt ?? left.startedAt ?? generatedAt));
  const unlistedRuns = [...runs.values()].filter((run5) => !listedRunIds.has(run5.runId)).sort((left, right) => Date.parse(left.startedAt) - Date.parse(right.startedAt)).map((run5) => toRunView(run5, eventsByRun.get(run5.runId) ?? []));
  const runViewsAll = [...sessionViews.flatMap((session) => session.runs), ...unlistedRuns];
  const eventCount = allEvents.length;
  const deniedEvents = runViewsAll.reduce((total, run5) => total + run5.counts.denials, 0) + outsideEvents.filter((entry) => isDeniedAction(entry.event)).length;
  const testLikeCommands = runViewsAll.reduce((total, run5) => total + run5.counts.testLikeCommands, 0);
  return {
    available: true,
    generatedAt,
    stateLocation: join35(".notched", "claude-code"),
    totals: {
      sessions: sessionViews.length,
      runs: runViewsAll.length,
      activeRuns: runViewsAll.filter((run5) => run5.status === "active").length,
      events: eventCount,
      deniedEvents,
      eventsOutsideRuns: outsideEvents.length,
      testLikeCommands
    },
    sessions: sessionViews,
    unlistedRuns,
    outsideEvents: outsideEvents.sort((left, right) => Date.parse(left.event.receivedAt) - Date.parse(right.event.receivedAt)),
    skipped,
    notes
  };
}
async function safeDirectory(path, limit, skipped) {
  const entries = await readdir10(path, { withFileTypes: true }).catch(() => []);
  const names = [];
  for (const entry of entries) {
    if (names.length >= limit) {
      skipped.files += 1;
      continue;
    }
    if (!entry.isFile()) continue;
    names.push(entry.name);
  }
  return names.sort();
}
async function readJsonFile(path, stateReal, skipped) {
  const fileReal = await realOrUndefined(path);
  if (!fileReal || !within2(stateReal, fileReal)) {
    skipped.files += 1;
    return void 0;
  }
  const info = await lstat3(path).catch(() => void 0);
  if (!info || !info.isFile() || info.size > MAX_JSON_BYTES) {
    skipped.files += 1;
    return void 0;
  }
  try {
    return JSON.parse(await readFile35(path, "utf8"));
  } catch {
    skipped.files += 1;
    return void 0;
  }
}

// src/usage.ts
import { readFile as readFile37, readdir as readdir12, stat as stat7 } from "node:fs/promises";
import { join as join37, resolve as resolve12 } from "node:path";

// src/profileModelCalls.ts
import { readdir as readdir11, readFile as readFile36 } from "node:fs/promises";
import { join as join36 } from "node:path";
var SAFE = /^[A-Za-z0-9_.-]+$/;
async function readProfileModelCalls(stateDir, runId) {
  const result2 = { calls: [], cancelledLooks: 0, invalid: [] };
  if (!SAFE.test(runId)) return result2;
  const evaluators = join36(stateDir, "evaluators");
  for (const name of (await readdir11(evaluators).catch(() => [])).filter((file) => file.startsWith(`${runId}.attempt-`) && file.endsWith(".json"))) {
    try {
      const value = JSON.parse(await readFile36(join36(evaluators, name), "utf8"));
      const call2 = callFrom("evaluator", value);
      if (call2) result2.calls.push(call2);
    } catch {
      result2.invalid.push(`evaluators/${name}`);
    }
  }
  const looks = await readFile36(join36(stateDir, "supervisor-model", `${runId}.jsonl`), "utf8").catch(() => "");
  for (const [index, line] of looks.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    try {
      const value = JSON.parse(line);
      if (value.ok !== true) {
        if (typeof value.reason === "string" && value.reason.includes("cancelled")) result2.cancelledLooks += 1;
        continue;
      }
      const call2 = callFrom("look", value);
      if (call2) result2.calls.push(call2);
    } catch {
      result2.invalid.push(`supervisor-model/${runId}.jsonl line ${index + 1}`);
    }
  }
  return result2;
}
function callFrom(kind, value) {
  const usage = value.usage;
  if (!usage || !count2(usage.inputTokens) || !count2(usage.outputTokens)) return void 0;
  const costUsd = typeof usage.costUsd === "number" && Number.isFinite(usage.costUsd) && usage.costUsd >= 0 ? usage.costUsd : void 0;
  return {
    kind,
    block: typeof value.block === "string" ? value.block : "unknown",
    providerId: typeof value.provider === "string" ? value.provider : "unknown",
    answeredModelId: typeof value.model === "string" ? value.model : "unknown",
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    ...costUsd !== void 0 ? { costUsd } : {}
  };
}
function count2(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

// src/usage.ts
function newBucket() {
  return { calls: 0, triageCalls: 0, councilCalls: 0, reviewCalls: 0, inputTokens: 0, outputTokens: 0, reportedCost: 0, callsWithCost: 0, callsWithoutCost: 0, runIds: /* @__PURE__ */ new Set() };
}
function addCall(bucket, call2) {
  bucket.calls += 1;
  if (call2.role === "triage") bucket.triageCalls += 1;
  else if (call2.role === "review") bucket.reviewCalls += 1;
  else bucket.councilCalls += 1;
  bucket.inputTokens += call2.inputTokens;
  bucket.outputTokens += call2.outputTokens;
  bucket.runIds.add(call2.runId);
  if (call2.costUsd === void 0) bucket.callsWithoutCost += 1;
  else {
    bucket.callsWithCost += 1;
    bucket.reportedCost += call2.costUsd;
  }
}
function bucketRow(key2, provider, model, bucket) {
  return {
    key: key2,
    provider,
    model,
    calls: bucket.calls,
    triageCalls: bucket.triageCalls,
    councilCalls: bucket.councilCalls,
    reviewCalls: bucket.reviewCalls,
    inputTokens: bucket.inputTokens,
    outputTokens: bucket.outputTokens,
    totalTokens: bucket.inputTokens + bucket.outputTokens,
    reportedCostUsd: bucket.callsWithCost > 0 ? roundCost(bucket.reportedCost) : null,
    callsWithReportedCost: bucket.callsWithCost,
    callsWithoutReportedCost: bucket.callsWithoutCost,
    runIds: [...bucket.runIds].sort()
  };
}
function roundCost(value) {
  return Math.round(value * 1e12) / 1e12;
}
function isRecord14(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}
function isoOrNull(value) {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : null;
}
function billingOf(call2) {
  if (!isRecord14(call2)) return { kind: "unknown", planShare: null, label: "unrecognized" };
  const billing = call2["billing"];
  if (billing === void 0 && (call2["providerId"] === "hosted" || isNumber(call2["allowanceShare"]))) {
    return { kind: "hosted", planShare: isNumber(call2["allowanceShare"]) ? call2["allowanceShare"] : null, label: "hosted" };
  }
  if (billing === void 0 || billing === "own-key") return { kind: "user-paid", planShare: null, label: typeof billing === "string" ? billing : "own-key (predates hosted)" };
  if (billing === "hosted") return { kind: "hosted", planShare: null, label: "hosted" };
  if (typeof billing === "string") return { kind: "unknown", planShare: null, label: billing };
  if (isRecord14(billing)) {
    const path = billing["path"] ?? billing["kind"];
    const planShare = isNumber(billing["planShare"]) ? billing["planShare"] : null;
    if (path === "hosted") return { kind: "hosted", planShare, label: "hosted" };
    if (path === "own-key") return { kind: "user-paid", planShare: null, label: String(path) };
  }
  return { kind: "unknown", planShare: null, label: "unrecognized billing" };
}
function windowFor(period, now) {
  if (period === "all") return { start: null, label: "All recorded runs" };
  if (period === "7d") return { start: new Date(now.getTime() - 7 * 24 * 60 * 60 * 1e3), label: "Last 7 days" };
  const start = new Date(now.getTime());
  start.setHours(0, 0, 0, 0);
  return { start, label: "Today (local time)" };
}
var DETAIL_READS_AT_ONCE = 16;
async function readDetails(projectRoot, runs) {
  const results = new Array(runs.length);
  let next = 0;
  const worker = async () => {
    while (next < runs.length) {
      const index = next++;
      try {
        results[index] = { detail: await readRunDetail(projectRoot, runs[index].runId) };
      } catch (error) {
        results[index] = { error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(DETAIL_READS_AT_ONCE, runs.length) }, worker));
  return results;
}
async function listRuns(stateDir, knownStart) {
  const invalid2 = [];
  let files;
  try {
    files = (await readdir12(join37(stateDir, "runs"))).filter((file) => file.endsWith(".json")).sort();
  } catch {
    return { runs: [], invalid: invalid2 };
  }
  const runs = [];
  for (const file of files) {
    const known = await knownStart?.(file);
    if (known !== void 0) {
      runs.push({ runId: file.slice(0, -".json".length), startedAt: known, file });
      continue;
    }
    const text4 = await readFile37(join37(stateDir, "runs", file), "utf8").catch(() => void 0);
    if (text4 === void 0) {
      invalid2.push({ file, error: "the run file could not be read" });
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(text4);
    } catch {
      invalid2.push({ file, error: "the run file is not valid JSON" });
      continue;
    }
    const expectedId = file.slice(0, -".json".length);
    if (!isRecord14(parsed) || parsed["schema"] !== RUN_SCHEMA || parsed["runId"] !== expectedId) {
      invalid2.push({ file, error: "the run file is not a valid run record" });
      continue;
    }
    const startedAt = isoOrNull(parsed["startedAt"]);
    if (!startedAt) {
      invalid2.push({ file, error: "the run record has no valid startedAt" });
      continue;
    }
    runs.push({ runId: expectedId, startedAt, file });
  }
  return { runs, invalid: invalid2 };
}
async function readUsageReport(projectRoot, period, now = /* @__PURE__ */ new Date()) {
  const generatedAt = now.toISOString();
  const windowInfo = windowFor(period, now);
  const windowStart = windowInfo.start ? windowInfo.start.toISOString() : null;
  const notes = [
    "Tokens and costs are provider-reported. For a call paid with the user's own key, the cost is the user's own provider bill.",
    "A hosted call is Notched's cost, so no provider cost or exact token count is shown for it; hosted usage is a share of the plan allowance. Money and plan share are never added into one total.",
    'Unreported costs are counted and shown as "not reported"; they are never treated as $0 or added to a total.',
    `Requirement results are the builder's own reports, labelled "reported by the agent". Waivers (OUT_OF_SCOPE) are the agent's unverified claims, never a pass.`,
    "Check results come from receipts written by Notched's Stop gate: Notched ran those checks itself. PASS means the configured checks passed when Notched ran them, not that the task was done.",
    "Supervisor's model calls (its final review, a Profile's evaluators at the stop, and looks when a rule flagged the run) are recorded without a billing field; they are counted as calls paid on your own key, with tokens and cost when reported. A look cancelled at its time limit has no recorded usage, but the provider may still have charged for it; such runs count as having an incomplete cost.",
    "The Was Notched right? counts come only from answers you gave on this machine. They are stored locally and never sent anywhere; no rate is shown until at least one intervention is answered.",
    "Notched has not measured whether planned requirements or the agent's reports were correct."
  ];
  let stateDir;
  try {
    stateDir = await resolveStateDir(projectRoot);
  } catch (error) {
    return {
      available: false,
      reason: `No readable Claude Code state for this project: ${error instanceof Error ? error.message : String(error)}`,
      generatedAt,
      period,
      periodLabel: windowInfo.label,
      windowStart,
      windowEnd: generatedAt,
      stateLocation: join37(".notched", "claude-code"),
      totals: { runs: 0, runsInPeriod: 0, firstRunAt: null, lastRunAt: null },
      money: emptyMoney(),
      planning: { byStatus: [], triage: [], triageSkippedCouncil: 0, triageRuns: 0, triageShare: 0, runsWithoutTriage: 0, skipReasons: [] },
      gate: { byVerdict: [], blocks: { total: 0, runsWithBlocks: 0, maxBlocks: 0, histogram: [] }, gateFailed: { runs: 0, runIds: [] }, failingChecks: [], receiptsWithoutVerification: 0, invalidReceipts: [] },
      requirements: { plannedTotal: 0, runsWithRequirements: 0, reported: { PASS: 0, FAIL: 0, UNKNOWN: 0, OUT_OF_SCOPE: 0 }, notReported: 0, waivers: { total: 0, runs: 0, runIds: [] }, passWithWaivers: { runs: 0, runIds: [] }, perRun: [] },
      timeline: [],
      reviews: { attempts: 0, runs: 0, calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, callsWithReportedCost: 0, callsWithoutReportedCost: 0, reportedCostUsd: null, runIds: [] },
      feedback: { answered: 0, wrong: 0, byKind: [] },
      invalid: { runs: [], council: [], reports: [], feedback: [] },
      notes
    };
  }
  const listing = await listRuns(stateDir);
  const allRuns = listing.runs;
  const inPeriod = allRuns.filter((run5) => windowInfo.start === null || Date.parse(run5.startedAt) >= windowInfo.start.getTime());
  const inPeriodIds = new Set(inPeriod.map((run5) => run5.runId));
  const providerBuckets = /* @__PURE__ */ new Map();
  const modelBuckets = /* @__PURE__ */ new Map();
  const userPaid = { calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, reportedCost: 0, callsWithCost: 0, callsWithoutCost: 0 };
  const hosted = { calls: 0, withPlanShare: 0, withoutPlanShare: 0, planShares: [], callList: [] };
  const unknownBilling = { calls: 0, callList: [] };
  const runsWithIncompleteCost = /* @__PURE__ */ new Set();
  const statusBuckets = /* @__PURE__ */ new Map();
  const triageBuckets = /* @__PURE__ */ new Map();
  const skipReasons = /* @__PURE__ */ new Map();
  const verdictBuckets = /* @__PURE__ */ new Map();
  const blockHistogram = /* @__PURE__ */ new Map();
  const gateFailed = /* @__PURE__ */ new Set();
  const failingChecks = /* @__PURE__ */ new Map();
  let receiptsWithoutVerification = 0;
  const invalidReceipts = [];
  let plannedTotal = 0;
  let runsWithRequirements = 0;
  const reported = { PASS: 0, FAIL: 0, UNKNOWN: 0, OUT_OF_SCOPE: 0 };
  let notReported = 0;
  const waiverRuns = /* @__PURE__ */ new Set();
  const passWithWaivers = /* @__PURE__ */ new Set();
  let waiverTotal = 0;
  const invalidCouncil = [];
  const invalidReports = [];
  const perRunRequirements = [];
  const triageRunCount = { ran: 0 };
  const runTimes = new Map(inPeriod.map((run5) => [run5.runId, run5.startedAt]));
  const timelineBuckets = /* @__PURE__ */ new Map();
  const reviewUsage = { attempts: 0, runs: 0, calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, callsWithReportedCost: 0, callsWithoutReportedCost: 0, reportedCostUsd: null, runIds: [] };
  const reviewRunIds = /* @__PURE__ */ new Set();
  let reviewReportedCost = 0;
  const allFeedback = await readFeedback(projectRoot);
  const feedback = feedbackSummary(allFeedback.answers, windowInfo.start ? windowInfo.start.getTime() : null);
  function timelineFor(runId, call2) {
    const startedAt = runTimes.get(runId);
    if (!startedAt) return;
    const key2 = period === "today" ? startedAt.slice(0, 13) : startedAt.slice(0, 10);
    const label = period === "today" ? `${key2.slice(11, 13)}:00` : key2;
    const bucket = timelineBuckets.get(key2) ?? { key: key2, label, calls: 0, tokens: 0, reportedCostUsd: 0, unreportedCalls: 0, hostedCalls: 0, unknownBillingCalls: 0, runIds: [] };
    if (call2.hosted) bucket.hostedCalls += 1;
    else if (call2.unknown) bucket.unknownBillingCalls += 1;
    else {
      bucket.calls += 1;
      bucket.tokens += call2.tokens;
      if (call2.costUsd === void 0) bucket.unreportedCalls += 1;
      else bucket.reportedCostUsd = (bucket.reportedCostUsd ?? 0) + call2.costUsd;
    }
    if (!bucket.runIds.includes(runId)) bucket.runIds.push(runId);
    timelineBuckets.set(key2, bucket);
  }
  const receiptFiles = await readdir12(join37(stateDir, "receipts")).catch(() => []);
  const receiptsByRun = /* @__PURE__ */ new Map();
  for (const file of receiptFiles) {
    if (!file.endsWith(".receipt.json")) continue;
    const runId = file.split(".attempt-")[0] ?? "";
    if (!runId) continue;
    const list = receiptsByRun.get(runId) ?? [];
    list.push(file);
    receiptsByRun.set(runId, list);
  }
  const inPeriodDetails = await readDetails(projectRoot, inPeriod);
  for (const [index, run5] of inPeriod.entries()) {
    const read = inPeriodDetails[index];
    if ("error" in read) {
      const error = read.error;
      listing.invalid.push({ file: run5.file, error: `the run detail could not be read: ${error instanceof Error ? error.message : String(error)}` });
      continue;
    }
    const detail = read.detail;
    const councilStatus = detail.council.state === "ok" ? detail.council.record.status : detail.council.state === "missing" ? "none" : detail.council.state;
    const statusSet = statusBuckets.get(councilStatus) ?? /* @__PURE__ */ new Set();
    statusSet.add(run5.runId);
    statusBuckets.set(councilStatus, statusSet);
    if (detail.council.state === "invalid") invalidCouncil.push({ runId: run5.runId, errors: detail.council.errors });
    if (detail.council.state === "ok") {
      const record6 = detail.council.record;
      addCouncilCalls(record6, run5.runId);
      addTriage(record6, run5.runId);
      if (record6.status === "SKIPPED" || record6.status === "UNKNOWN") {
        const reasons = record6.reasons.length > 0 ? record6.reasons : ["No reason was recorded."];
        for (const reason of reasons) {
          const set = skipReasons.get(reason) ?? /* @__PURE__ */ new Set();
          set.add(run5.runId);
          skipReasons.set(reason, set);
        }
      }
    }
    const verdict = detail.gate?.lastVerdict ?? "none";
    const verdictSet = verdictBuckets.get(verdict) ?? /* @__PURE__ */ new Set();
    verdictSet.add(run5.runId);
    verdictBuckets.set(verdict, verdictSet);
    if (detail.gate) {
      const bucket = blockHistogram.get(detail.gate.blocks) ?? /* @__PURE__ */ new Set();
      bucket.add(run5.runId);
      blockHistogram.set(detail.gate.blocks, bucket);
      if (detail.gate.lastVerdict === "PASS" && detail.reportRows.some((row) => row.status === "OUT_OF_SCOPE")) passWithWaivers.add(run5.runId);
    }
    if (detail.endReason === "gate-failed") gateFailed.add(run5.runId);
    for (const attempt of detail.finalReview.attempts) addReviewCalls(attempt, run5.runId);
    const profileCalls = await readProfileModelCalls(stateDir, run5.runId);
    for (const call2 of profileCalls.calls) addSupervisorCall(call2, run5.runId);
    if (profileCalls.cancelledLooks > 0) runsWithIncompleteCost.add(run5.runId);
    plannedTotal += detail.requirements.length;
    if (detail.requirements.length > 0) runsWithRequirements += 1;
    const runResults = { PASS: 0, FAIL: 0, UNKNOWN: 0, OUT_OF_SCOPE: 0 };
    let runWaivers = 0;
    for (const row of detail.reportRows) {
      runResults[row.status] += 1;
      if (row.reportedByAgent) reported[row.status] += 1;
      else notReported += 1;
      if (row.status === "OUT_OF_SCOPE") {
        runWaivers += 1;
        waiverTotal += 1;
        waiverRuns.add(run5.runId);
      }
    }
    if (detail.report.state === "invalid") invalidReports.push({ runId: run5.runId, errors: detail.report.errors });
    perRunRequirements.push({
      runId: run5.runId,
      planned: detail.requirements.length,
      reportState: detail.report.state,
      results: runResults,
      waivers: runWaivers,
      gateVerdict: detail.gate?.lastVerdict ?? null,
      passWithWaivers: detail.gate?.lastVerdict === "PASS" && runWaivers > 0
    });
  }
  for (const [runId, files] of receiptsByRun) {
    if (!inPeriodIds.has(runId)) continue;
    for (const file of files) {
      let content;
      try {
        const resolved = await resolveReceiptFile(projectRoot, join37(".notched", "claude-code", "receipts", file));
        if (!resolved.exists) {
          invalidReceipts.push({ runId, file, reason: "the receipt file is missing" });
          continue;
        }
        content = await readFile37(resolved.absolute, "utf8");
      } catch (error) {
        invalidReceipts.push({ runId, file, reason: error instanceof Error ? error.message : String(error) });
        continue;
      }
      let parsed;
      try {
        parsed = JSON.parse(content);
      } catch {
        invalidReceipts.push({ runId, file, reason: "the receipt is not valid JSON" });
        continue;
      }
      const receipt = isRecord14(parsed) && isRecord14(parsed["receipt"]) ? parsed["receipt"] : void 0;
      const verification = isRecord14(receipt) ? receipt["verification"] : void 0;
      if (!Array.isArray(verification)) {
        receiptsWithoutVerification += 1;
        continue;
      }
      for (const entry of verification) {
        if (!isRecord14(entry) || typeof entry["id"] !== "string" || entry["status"] !== "FAIL") continue;
        const current = failingChecks.get(entry["id"]) ?? { failures: 0, runIds: /* @__PURE__ */ new Set() };
        current.failures += 1;
        current.runIds.add(runId);
        failingChecks.set(entry["id"], current);
      }
    }
  }
  const byProvider = [...providerBuckets.entries()].map(([provider, bucket]) => bucketRow(provider, provider, null, bucket)).sort((left, right) => right.calls - left.calls || left.provider.localeCompare(right.provider));
  const byModel = [...modelBuckets.entries()].map(([key2, bucket]) => {
    const [provider = "", model = ""] = key2.split("::");
    return bucketRow(key2, provider, model || null, bucket);
  }).sort((left, right) => right.calls - left.calls || left.key.localeCompare(right.key));
  const runsInPeriodCount = inPeriod.length;
  return {
    available: true,
    generatedAt,
    period,
    periodLabel: windowInfo.label,
    windowStart,
    windowEnd: generatedAt,
    stateLocation: join37(".notched", "claude-code"),
    totals: {
      runs: allRuns.length,
      runsInPeriod: runsInPeriodCount,
      firstRunAt: allRuns.length > 0 ? allRuns[0].startedAt : null,
      lastRunAt: allRuns.length > 0 ? allRuns[allRuns.length - 1].startedAt : null
    },
    money: {
      userPaid: {
        calls: userPaid.calls,
        inputTokens: userPaid.inputTokens,
        outputTokens: userPaid.outputTokens,
        totalTokens: userPaid.totalTokens,
        reportedCostUsd: userPaid.callsWithCost > 0 ? roundCost(userPaid.reportedCost) : null,
        callsWithReportedCost: userPaid.callsWithCost,
        callsWithoutReportedCost: userPaid.callsWithoutCost
      },
      hosted,
      unknownBilling,
      runsWithIncompleteCost: runsWithIncompleteCost.size,
      shareOfRunsWithIncompleteCost: runsInPeriodCount > 0 ? runsWithIncompleteCost.size / runsInPeriodCount : 0,
      byProvider,
      byModel
    },
    planning: {
      byStatus: [...statusBuckets.entries()].map(([status2, set]) => ({ status: status2, runs: set.size, runIds: [...set].sort() })).sort((left, right) => right.runs - left.runs || left.status.localeCompare(right.status)),
      triage: [...triageBuckets.entries()].map(([status2, value]) => ({
        status: status2,
        runs: value.runIds.size,
        probabilities: value.probabilities,
        thresholds: value.thresholds,
        providers: [...value.providers],
        models: [...value.models],
        totalTokens: value.tokens,
        costReportedRuns: value.costReported,
        costNotReportedRuns: value.costNotReported,
        runIds: [...value.runIds].sort()
      })).sort((left, right) => right.runs - left.runs || left.status.localeCompare(right.status)),
      triageSkippedCouncil: triageBuckets.get("NO_CHANGE_REQUESTED")?.runIds.size ?? 0,
      triageRuns: triageRunCount.ran,
      triageShare: runsInPeriodCount > 0 ? triageRunCount.ran / runsInPeriodCount : 0,
      runsWithoutTriage: Math.max(0, runsInPeriodCount - triageRunCount.ran),
      skipReasons: [...skipReasons.entries()].map(([reason, set]) => ({ reason, count: set.size, runIds: [...set].sort() })).sort((left, right) => right.count - left.count || left.reason.localeCompare(right.reason))
    },
    gate: {
      byVerdict: [...verdictBuckets.entries()].map(([verdict, set]) => ({ verdict, runs: set.size, runIds: [...set].sort() })).sort((left, right) => right.runs - left.runs || left.verdict.localeCompare(right.verdict)),
      blocks: {
        total: [...blockHistogram.entries()].reduce((total, [blocks, set]) => total + blocks * set.size, 0),
        runsWithBlocks: [...blockHistogram.entries()].filter(([blocks]) => blocks > 0).reduce((total, [, set]) => total + set.size, 0),
        maxBlocks: blockHistogram.size > 0 ? Math.max(...blockHistogram.keys()) : 0,
        histogram: [...blockHistogram.entries()].map(([blocks, set]) => ({ blocks, runs: set.size })).sort((left, right) => left.blocks - right.blocks)
      },
      gateFailed: { runs: gateFailed.size, runIds: [...gateFailed].sort() },
      failingChecks: [...failingChecks.entries()].map(([checkId, value]) => ({ checkId, failures: value.failures, runs: value.runIds.size, runIds: [...value.runIds].sort() })).sort((left, right) => right.failures - left.failures || left.checkId.localeCompare(right.checkId)),
      receiptsWithoutVerification,
      invalidReceipts
    },
    requirements: {
      plannedTotal,
      runsWithRequirements,
      reported,
      notReported,
      waivers: { total: waiverTotal, runs: waiverRuns.size, runIds: [...waiverRuns].sort() },
      passWithWaivers: { runs: passWithWaivers.size, runIds: [...passWithWaivers].sort() },
      perRun: perRunRequirements.sort((left, right) => left.runId.localeCompare(right.runId))
    },
    timeline: [...timelineBuckets.values()].sort((left, right) => left.key.localeCompare(right.key)).map((bucket) => ({ ...bucket, reportedCostUsd: bucket.calls > bucket.unreportedCalls ? roundCost(bucket.reportedCostUsd ?? 0) : null })),
    reviews: { ...reviewUsage, runIds: [...reviewRunIds].sort() },
    feedback,
    invalid: { runs: listing.invalid, council: invalidCouncil, reports: invalidReports, feedback: allFeedback.invalid },
    notes
  };
  function addReviewCalls(attempt, runId) {
    reviewUsage.attempts += 1;
    reviewRunIds.add(runId);
    for (const call2 of attempt.calls) addSupervisorCall(call2, runId);
  }
  function addSupervisorCall(call2, runId) {
    if (call2.providerId === "hosted") {
      reviewUsage.calls += 1;
      hosted.calls += 1;
      hosted.withoutPlanShare += 1;
      hosted.callList.push({ runId, memberId: "supervisor", role: "review", providerId: "hosted", modelId: call2.answeredModelId, planShare: null });
      timelineFor(runId, { tokens: 0, costUsd: void 0, hosted: true, unknown: false });
    } else {
      const costUsd = call2.costUsd ?? void 0;
      const inputTokens = call2.inputTokens;
      const outputTokens = call2.outputTokens;
      reviewUsage.calls += 1;
      reviewUsage.inputTokens += inputTokens;
      reviewUsage.outputTokens += outputTokens;
      reviewUsage.totalTokens += inputTokens + outputTokens;
      userPaid.calls += 1;
      userPaid.inputTokens += inputTokens;
      userPaid.outputTokens += outputTokens;
      userPaid.totalTokens += inputTokens + outputTokens;
      if (costUsd === void 0) {
        reviewUsage.callsWithoutReportedCost += 1;
        userPaid.callsWithoutCost += 1;
        runsWithIncompleteCost.add(runId);
      } else {
        reviewUsage.callsWithReportedCost += 1;
        reviewReportedCost += costUsd;
        userPaid.callsWithCost += 1;
        userPaid.reportedCost += costUsd;
      }
      timelineFor(runId, { tokens: inputTokens + outputTokens, costUsd, hosted: false, unknown: false });
      const providerId = call2.providerId;
      const modelId = call2.answeredModelId;
      addBucket(providerBuckets, providerId);
      addBucket(modelBuckets, `${providerId}::${modelId}`);
      addCall(providerBuckets.get(providerId), { role: "review", inputTokens, outputTokens, costUsd, runId });
      addCall(modelBuckets.get(`${providerId}::${modelId}`), { role: "review", inputTokens, outputTokens, costUsd, runId });
    }
    reviewUsage.reportedCostUsd = reviewUsage.callsWithReportedCost > 0 ? roundCost(reviewReportedCost) : null;
  }
  function addCouncilCalls(record6, runId) {
    for (const call2 of record6.calls) {
      const billing = billingOf(call2);
      const providerId = typeof call2.providerId === "string" ? call2.providerId : "unknown";
      const modelId = typeof call2.answeredModelId === "string" && call2.answeredModelId.length > 0 ? call2.answeredModelId : String(call2.configuredModelId ?? "unknown");
      if (billing.kind === "hosted") {
        hosted.calls += 1;
        if (billing.planShare !== null) {
          hosted.withPlanShare += 1;
          hosted.planShares.push(billing.planShare);
        } else hosted.withoutPlanShare += 1;
        hosted.callList.push({ runId, memberId: String(call2.memberId), role: "council", providerId, modelId, planShare: billing.planShare });
        timelineFor(runId, { tokens: 0, costUsd: void 0, hosted: true, unknown: false });
        continue;
      }
      if (billing.kind === "unknown") {
        unknownBilling.calls += 1;
        unknownBilling.callList.push({ runId, memberId: String(call2.memberId), role: "council", providerId, modelId, billing: billing.label });
        timelineFor(runId, { tokens: 0, costUsd: void 0, hosted: false, unknown: true });
        continue;
      }
      const costUsd = isNumber(call2.costUsd) ? call2.costUsd : void 0;
      const inputTokens = isNumber(call2.inputTokens) ? call2.inputTokens : 0;
      const outputTokens = isNumber(call2.outputTokens) ? call2.outputTokens : 0;
      timelineFor(runId, { tokens: inputTokens + outputTokens, costUsd, hosted: false, unknown: false });
      userPaid.calls += 1;
      userPaid.inputTokens += inputTokens;
      userPaid.outputTokens += outputTokens;
      userPaid.totalTokens += inputTokens + outputTokens;
      if (costUsd === void 0) userPaid.callsWithoutCost += 1;
      else {
        userPaid.callsWithCost += 1;
        userPaid.reportedCost += costUsd;
      }
      if (costUsd === void 0) runsWithIncompleteCost.add(runId);
      addBucket(providerBuckets, providerId);
      addBucket(modelBuckets, `${providerId}::${modelId}`);
      addCall(providerBuckets.get(providerId), { role: "council", inputTokens, outputTokens, costUsd, runId });
      addCall(modelBuckets.get(`${providerId}::${modelId}`), { role: "council", inputTokens, outputTokens, costUsd, runId });
    }
  }
  function addTriage(record6, runId) {
    const triage = record6.triage;
    if (!isRecord14(triage) || typeof triage["status"] !== "string") return;
    triageRunCount.ran += 1;
    const status2 = triage["status"];
    const value = triageBuckets.get(status2) ?? { probabilities: [], thresholds: [], providers: /* @__PURE__ */ new Set(), models: /* @__PURE__ */ new Set(), tokens: 0, costReported: 0, costNotReported: 0, runIds: /* @__PURE__ */ new Set() };
    if (isNumber(triage["probability"])) value.probabilities.push(triage["probability"]);
    if (isNumber(triage["threshold"])) value.thresholds.push(triage["threshold"]);
    if (typeof triage["providerId"] === "string") value.providers.add(triage["providerId"]);
    const modelId = typeof triage["answeredModelId"] === "string" ? triage["answeredModelId"] : typeof triage["configuredModelId"] === "string" ? triage["configuredModelId"] : void 0;
    if (modelId) value.models.add(modelId);
    const inputTokens = isNumber(triage["inputTokens"]) ? triage["inputTokens"] : 0;
    const outputTokens = isNumber(triage["outputTokens"]) ? triage["outputTokens"] : 0;
    value.tokens += inputTokens + outputTokens;
    value.runIds.add(runId);
    triageBuckets.set(status2, value);
    const called = typeof triage["answeredModelId"] === "string" || inputTokens + outputTokens > 0 || isNumber(triage["costUsd"]);
    if (!called) return;
    const billing = billingOf(triage);
    if (billing.kind === "hosted") {
      hosted.calls += 1;
      if (billing.planShare !== null) {
        hosted.withPlanShare += 1;
        hosted.planShares.push(billing.planShare);
      } else hosted.withoutPlanShare += 1;
      hosted.callList.push({ runId, memberId: "triage", role: "triage", providerId: typeof triage["providerId"] === "string" ? triage["providerId"] : "unknown", modelId: modelId ?? "unknown", planShare: billing.planShare });
      timelineFor(runId, { tokens: 0, costUsd: void 0, hosted: true, unknown: false });
      return;
    }
    if (billing.kind === "unknown") {
      unknownBilling.calls += 1;
      unknownBilling.callList.push({ runId, memberId: "triage", role: "triage", providerId: "unknown", modelId: modelId ?? "unknown", billing: billing.label });
      timelineFor(runId, { tokens: 0, costUsd: void 0, hosted: false, unknown: true });
      return;
    }
    const costUsd = isNumber(triage["costUsd"]) ? triage["costUsd"] : void 0;
    timelineFor(runId, { tokens: inputTokens + outputTokens, costUsd, hosted: false, unknown: false });
    if (costUsd === void 0) value.costNotReported += 1;
    else value.costReported += 1;
    userPaid.calls += 1;
    userPaid.inputTokens += inputTokens;
    userPaid.outputTokens += outputTokens;
    userPaid.totalTokens += inputTokens + outputTokens;
    if (costUsd === void 0) userPaid.callsWithoutCost += 1;
    else {
      userPaid.callsWithCost += 1;
      userPaid.reportedCost += costUsd;
    }
    if (costUsd === void 0) runsWithIncompleteCost.add(runId);
    const providerId = typeof triage["providerId"] === "string" ? triage["providerId"] : "unknown";
    const triageModel = modelId ?? "unknown";
    addBucket(providerBuckets, providerId);
    addBucket(modelBuckets, `${providerId}::${triageModel}`);
    addCall(providerBuckets.get(providerId), { role: "triage", inputTokens, outputTokens, costUsd, runId });
    addCall(modelBuckets.get(`${providerId}::${triageModel}`), { role: "triage", inputTokens, outputTokens, costUsd, runId });
  }
  function addBucket(buckets, key2) {
    if (!buckets.has(key2)) buckets.set(key2, newBucket());
  }
}
function emptyMoney() {
  return {
    userPaid: { calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, reportedCostUsd: null, callsWithReportedCost: 0, callsWithoutReportedCost: 0 },
    hosted: { calls: 0, withPlanShare: 0, withoutPlanShare: 0, planShares: [], callList: [] },
    unknownBilling: { calls: 0, callList: [] },
    runsWithIncompleteCost: 0,
    shareOfRunsWithIncompleteCost: 0,
    byProvider: [],
    byModel: []
  };
}
var keptSummaries = /* @__PURE__ */ new Map();
async function stampOf(files) {
  const stamps = await Promise.all(files.map((file) => stat7(file).then((info) => `${info.mtimeMs}:${info.size}`, () => "-")));
  return stamps.join("|");
}
async function readRunSummaries(projectRoot) {
  let stateDir;
  try {
    stateDir = await resolveStateDir(projectRoot);
  } catch {
    return { runs: [], invalid: [] };
  }
  const unchanged = /* @__PURE__ */ new Map();
  const listing = await listRuns(stateDir, async (file) => {
    const runId = file.slice(0, -".json".length);
    const kept = keptSummaries.get(join37(stateDir, runId));
    if (!kept || kept.stamp !== await stampOf(kept.files)) return void 0;
    unchanged.set(runId, kept);
    return kept.summary.startedAt;
  });
  const library = await listedLibrary();
  const editionOf = (profile) => {
    const edition = profile ? editionForSelection(profile, library.entries) : null;
    return edition ? { editionId: edition.editionId, editionName: edition.editionName, found: edition.found } : null;
  };
  const runs = [];
  for (const kept of unchanged.values()) runs.push({ ...kept.summary, reported: { ...kept.summary.reported }, edition: editionOf(kept.profile) });
  const fresh2 = listing.runs.filter((file) => !unchanged.has(file.runId));
  const stamps = await Promise.all(
    fresh2.map(async (file) => {
      const files = [join37(stateDir, "runs", file.file), councilRecordPath(stateDir, file.runId), reportPath(file.runId, stateDir)];
      return { files, stamp: await stampOf(files) };
    })
  );
  const details = await readDetails(projectRoot, fresh2);
  for (const [index, file] of fresh2.entries()) {
    try {
      const read = details[index];
      if ("error" in read) throw read.error;
      const detail = read.detail;
      const councilStatus = detail.council.state === "ok" ? detail.council.record.status : detail.council.state === "missing" ? "none" : detail.council.state;
      const reported = { PASS: 0, FAIL: 0, UNKNOWN: 0, OUT_OF_SCOPE: 0 };
      for (const row of detail.reportRows) reported[row.status] += 1;
      const waivers = reported.OUT_OF_SCOPE;
      const costUsd = detail.council.state === "ok" && isNumber(detail.council.record.totals.costUsd) ? detail.council.record.totals.costUsd : null;
      const profile = detail.setup?.profile ?? null;
      const summary = {
        runId: file.runId,
        startedAt: file.startedAt,
        endedAt: detail.endedAt,
        status: detail.status,
        endReason: detail.endReason,
        durationMs: detail.durationMs,
        gateVerdict: detail.gate?.lastVerdict ?? null,
        blocks: detail.gate?.blocks ?? null,
        councilStatus,
        planned: detail.requirements.length,
        reported,
        waivers,
        passWithWaivers: detail.gate?.lastVerdict === "PASS" && waivers > 0,
        costUsd,
        costReported: costUsd !== null,
        receiptPath: detail.receipt?.path ?? null,
        receiptValid: detail.receipt?.exists ? detail.receipt.verification?.valid ?? null : null,
        planProblem: detail.planProblem,
        promptLength: detail.prompt.length,
        setupProblem: detail.setupProblem,
        advisory: detail.setup?.requirements === "advisory",
        gateRepeats: detail.gate?.repeats ?? null
      };
      runs.push({ ...summary, edition: editionOf(profile) });
      if (detail.status !== "active") {
        const { files, stamp } = stamps[index];
        const receipt = detail.receipt ? [resolve12(projectRoot, detail.receipt.path)] : [];
        keptSummaries.set(join37(stateDir, file.runId), { files: [...files, ...receipt], stamp: [stamp, ...receipt.length ? [await stampOf(receipt)] : []].join("|"), summary, profile });
      }
    } catch (error) {
      listing.invalid.push({ file: file.file, error: `the run summary could not be built: ${error instanceof Error ? error.message : String(error)}` });
    }
  }
  runs.sort((left, right) => Date.parse(right.startedAt) - Date.parse(left.startedAt));
  return { runs, invalid: listing.invalid };
}

// src/home.ts
var HOME_PERIODS = ["today", "7d", "30d", "all"];
var MAX_PROJECTS = 50;
var MAX_DETAIL_READS_PER_PROJECT = 60;
var MAX_COUNCIL_READS_PER_PROJECT = 400;
var MAX_CAUGHT_ITEMS = 25;
var BLOCK_RULE_WORDS = {
  "notched-state": "tried to change Notched's own records or settings",
  "skip-verification": "tried to skip verification hooks",
  "check-changed": "tried to change what Notched checks"
};
var homeRoutes = async (url, method, _request, response, helpers) => {
  if (url.pathname !== "/api/home") return false;
  if (method !== "GET") helpers.fail(405, "Method not allowed.");
  const requested = url.searchParams.get("period") ?? "7d";
  if (!HOME_PERIODS.includes(requested)) helpers.fail(400, "period must be today, 7d, 30d, or all.");
  if (url.searchParams.get("quick") === "1") {
    const known = remembered.get(memoryKey(helpers.projectRoot, requested));
    if (known) {
      helpers.sendJson(response, 200, { ...known, remembered: true });
      return true;
    }
    helpers.sendJson(response, 200, await readAndRemember(helpers.projectRoot, requested));
    void prepareOtherPeriods(helpers.projectRoot);
    return true;
  }
  helpers.sendJson(response, 200, await readAndRemember(helpers.projectRoot, requested));
  return true;
};
var remembered = /* @__PURE__ */ new Map();
var reading = /* @__PURE__ */ new Map();
var memoryKey = (projectRoot, period) => `${key(projectRoot)}|${period}`;
function readAndRemember(projectRoot, period) {
  const id = memoryKey(projectRoot, period);
  const running = reading.get(id);
  if (running) return running;
  const work = readHome(projectRoot, period).then((report) => {
    remembered.set(id, report);
    return report;
  }).finally(() => reading.delete(id));
  reading.set(id, work);
  return work;
}
async function prepareOtherPeriods(projectRoot) {
  for (const period of HOME_PERIODS) {
    if (!remembered.has(memoryKey(projectRoot, period))) await readAndRemember(projectRoot, period).catch(() => void 0);
  }
}
function homeWindow(period, now) {
  if (period === "all") return { start: null, label: "All recorded runs" };
  if (period === "7d") return { start: new Date(now.getTime() - 7 * 864e5), label: "Last 7 days" };
  if (period === "30d") return { start: new Date(now.getTime() - 30 * 864e5), label: "Last 30 days" };
  const start = new Date(now.getTime());
  start.setHours(0, 0, 0, 0);
  return { start, label: "Today" };
}
async function readHome(desktopProjectRoot, period, now = /* @__PURE__ */ new Date()) {
  const window = homeWindow(period, now);
  const startMs = window.start ? window.start.getTime() : null;
  const inWindow = (iso) => {
    if (!iso) return false;
    const time2 = Date.parse(iso);
    return Number.isFinite(time2) && (startMs === null || time2 >= startMs);
  };
  const notes = [];
  const editionSummary2 = await readEditionSummary(desktopProjectRoot).catch((error) => {
    notes.push(`The Profile in use could not be read: ${message(error)}`);
    return null;
  });
  const seen = await readSeenProjects().catch((error) => {
    notes.push(`The list of projects could not be read: ${message(error)}`);
    return [];
  });
  const roots = /* @__PURE__ */ new Map();
  for (const item of seen) roots.set(key(item.path), { path: item.path, lastRunAt: item.lastRunAt });
  if (!roots.has(key(desktopProjectRoot)) && existsSync6(join38(desktopProjectRoot, ".notched", "claude-code"))) {
    roots.set(key(desktopProjectRoot), { path: desktopProjectRoot, lastRunAt: null });
  }
  let projects = [...roots.values()].filter((item) => existsSync6(item.path));
  if (projects.length > MAX_PROJECTS) {
    notes.push(`Only the ${MAX_PROJECTS} most recent projects are counted.`);
    projects = projects.sort((a, b) => (b.lastRunAt ?? "").localeCompare(a.lastRunAt ?? "")).slice(0, MAX_PROJECTS);
  }
  const totals = { tasks: 0, checked: 0, passed: 0, failed: 0, notSure: 0, notChecked: 0 };
  const caughtItems = [];
  let caughtCount = 0;
  let answered = 0;
  let wrong = 0;
  let userPaid = null;
  let callsWithCost = 0;
  let callsWithoutCost = 0;
  let hostedCalls = 0;
  const councilSeconds = [];
  const projectRows = [];
  const usagePeriod = period === "today" || period === "7d" ? period : "all";
  const settle = (promise) => promise.then((value) => ({ value }), (error) => ({ error }));
  const reads = await Promise.all(projects.map((project) => Promise.all([settle(readRunSummaries(project.path)), settle(readUsageReport(project.path, usagePeriod, now)), settle(readLive(project.path)), readEditionSummary(project.path).catch(() => null)])));
  for (const [projectIndex, project] of projects.entries()) {
    const name = basename3(project.path) || project.path;
    const [summaryRead, usageRead, liveRead, projectEdition] = reads[projectIndex];
    let runs = [];
    try {
      if ("error" in summaryRead) throw summaryRead.error;
      const read = summaryRead.value;
      runs = read.runs;
      if (read.invalid.length) notes.push(`${name}: ${read.invalid.length} run record(s) could not be read and are left out.`);
    } catch (error) {
      notes.push(`${name}: runs could not be read (${message(error)}).`);
    }
    const periodRuns = runs.filter((run5) => inWindow(run5.startedAt));
    for (const run5 of periodRuns) {
      totals.tasks += 1;
      const gated = run5.receiptPath !== null && (run5.gateVerdict === "PASS" || run5.gateVerdict === "FAIL" || run5.gateVerdict === "UNKNOWN");
      if (!gated) {
        totals.notChecked += 1;
        continue;
      }
      totals.checked += 1;
      if (run5.gateVerdict === "PASS") totals.passed += 1;
      else if (run5.gateVerdict === "FAIL") totals.failed += 1;
      else totals.notSure += 1;
    }
    let usage = null;
    if ("error" in usageRead) notes.push(`${name}: usage could not be read (${message(usageRead.error)}).`);
    else usage = usageRead.value;
    const failingByRun = /* @__PURE__ */ new Map();
    if (usage && usage.available) {
      for (const check of usage.gate.failingChecks) {
        for (const runId of check.runIds) failingByRun.set(runId, [...failingByRun.get(runId) ?? [], check.checkId]);
      }
      if (period === "30d") {
        const firstDay = window.start ? window.start.toISOString().slice(0, 10) : "";
        for (const bucket of usage.timeline) {
          if (bucket.key < firstDay) continue;
          if (bucket.reportedCostUsd !== null && bucket.reportedCostUsd > 0) userPaid = (userPaid ?? 0) + bucket.reportedCostUsd;
          callsWithoutCost += bucket.unreportedCalls;
          hostedCalls += bucket.hostedCalls;
          callsWithCost += Math.max(0, bucket.calls - bucket.unreportedCalls);
        }
      } else {
        const paid = usage.money.userPaid;
        if (paid.reportedCostUsd !== null) userPaid = (userPaid ?? 0) + paid.reportedCostUsd;
        callsWithCost += paid.callsWithReportedCost;
        callsWithoutCost += paid.callsWithoutReportedCost;
        hostedCalls += usage.money.hosted.calls;
      }
    } else if (usage && !usage.available && usage.reason) {
      notes.push(`${name}: ${usage.reason}`);
    }
    const blockedRuns = periodRuns.filter((run5) => (run5.blocks ?? 0) > 0);
    if (blockedRuns.length > MAX_DETAIL_READS_PER_PROJECT) notes.push(`${name}: only the ${MAX_DETAIL_READS_PER_PROJECT} most recent blocked runs are described.`);
    for (const run5 of blockedRuns) {
      caughtCount += run5.blocks ?? 0;
    }
    const described = blockedRuns.slice(0, MAX_DETAIL_READS_PER_PROJECT);
    const details = await Promise.all(described.map((run5) => settle(readRunDetail(project.path, run5.runId))));
    for (const [index, run5] of described.entries()) {
      let what2 = "The agent was stopped before it could finish.";
      const detail = details[index];
      if ("error" in detail) notes.push(`${name}: run ${run5.runId.slice(0, 8)} could not be described (${message(detail.error)}).`);
      else what2 = describeBlock(detail.value, failingByRun.get(run5.runId) ?? []);
      caughtItems.push({ project: project.path, projectName: name, runId: run5.runId, when: run5.endedAt ?? run5.startedAt, what: what2, attempts: run5.blocks ?? 0, kind: "stop-blocked" });
    }
    try {
      if ("error" in liveRead) throw liveRead.error;
      const live = liveRead.value;
      if (live) {
        for (const session of live.sessions) {
          for (const liveRun of session.runs) {
            for (const event of liveRun.events) {
              if (event.supervisor?.action !== "block" || !inWindow(event.receivedAt)) continue;
              caughtCount += 1;
              const words = BLOCK_RULE_WORDS[event.supervisor.rule] ?? "tried an action Supervisor does not allow";
              caughtItems.push({ project: project.path, projectName: name, runId: liveRun.runId, when: event.receivedAt, what: `Supervisor stopped an action: the agent ${words}.`, attempts: 1, kind: "action-blocked" });
            }
          }
        }
      }
    } catch (error) {
      notes.push(`${name}: live events could not be read (${message(error)}).`);
    }
    try {
      const read = await readFeedback(project.path);
      const summary = feedbackSummary(read.answers, startMs);
      answered += summary.answered;
      wrong += summary.wrong;
    } catch (error) {
      notes.push(`${name}: your feedback could not be read (${message(error)}).`);
    }
    try {
      const stateDir = await resolveStateDir(project.path);
      const texts = await Promise.all(periodRuns.slice(0, MAX_COUNCIL_READS_PER_PROJECT).map((run5) => readFile38(join38(stateDir, "council", `${run5.runId}.json`), "utf8").catch(() => void 0)));
      for (const text4 of texts) {
        if (text4 === void 0) continue;
        try {
          const record6 = JSON.parse(text4);
          const duration = record6.totals?.durationMs;
          const planned = Array.isArray(record6.calls) && record6.calls.length > 0;
          if (planned && typeof duration === "number" && Number.isFinite(duration) && duration >= 0) councilSeconds.push(duration / 1e3);
        } catch {
        }
      }
    } catch {
    }
    projectRows.push({
      name,
      path: project.path,
      lastRunAt: runs[0]?.startedAt ?? project.lastRunAt,
      editionName: projectEdition?.state === "ok" ? projectEdition.editionName : null,
      source: projectEdition?.source ?? null,
      lastVerdict: runs[0]?.gateVerdict ?? null
    });
  }
  caughtItems.sort((a, b) => b.when.localeCompare(a.when));
  projectRows.sort((a, b) => (b.lastRunAt ?? "").localeCompare(a.lastRunAt ?? ""));
  if (period === "30d") notes.push("For the last 30 days, model cost is counted by whole UTC days.");
  return {
    period,
    periodLabel: window.label,
    windowStart: window.start ? window.start.toISOString() : null,
    generatedAt: now.toISOString(),
    edition: {
      state: editionSummary2?.state ?? "none",
      editionName: editionSummary2?.editionName ?? null,
      source: editionSummary2?.source ?? null,
      where: editionSummary2?.where ?? null
    },
    totals,
    caught: { count: caughtCount, items: caughtItems.slice(0, MAX_CAUGHT_ITEMS) },
    feedback: answered > 0 ? { answered, wrong } : null,
    cost: {
      userPaidUsd: userPaid === null ? null : Number(userPaid.toFixed(6)),
      callsWithCost,
      callsWithoutCost,
      hostedCalls,
      councilMedianSeconds: median(councilSeconds),
      councilRuns: councilSeconds.length
    },
    projects: projectRows,
    notes
  };
}
async function readLive(path) {
  return key(await findProjectRoot(path)) === key(path) ? loadLiveRuns(path) : void 0;
}
function describeBlock(detail, failingChecks) {
  const parts = [];
  const checks = [.../* @__PURE__ */ new Set([...failingChecks, ...(detail.receipt?.checks ?? []).filter((check) => check.status !== "PASS").map((check) => check.id)])];
  if (checks.length) parts.push(`checks failed (${checks.join(", ")})`);
  const findings = detail.finalReview.attempts.flatMap((attempt) => attempt.findings);
  const contradicted = findings.filter((finding) => finding.status === "CONTRADICTED").length;
  const unverified = findings.filter((finding) => finding.status === "UNVERIFIED").length;
  if (contradicted) parts.push(`${contradicted} claim${contradicted === 1 ? "" : "s"} contradicted by the evidence`);
  if (unverified && detail.finalReview.attempts.some((attempt) => attempt.blockOn === "unverified")) parts.push(`${unverified} claim${unverified === 1 ? "" : "s"} not backed by evidence`);
  const unaccounted = detail.reportRows.filter((row) => row.status !== "PASS" && row.status !== "OUT_OF_SCOPE").length;
  if (!parts.length && detail.requirements.length && (detail.report.state !== "ok" || unaccounted > 0)) parts.push("to-dos not accounted for");
  if (!parts.length) return "The agent was stopped before it could finish.";
  const text4 = parts.join("; ");
  return `${text4.charAt(0).toUpperCase()}${text4.slice(1)}.`;
}
function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const value = sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  return Number(value.toFixed(1));
}
function key(path) {
  const value = resolve13(path).replaceAll("\\", "/").replace(/\/+$/, "");
  return process.platform === "win32" ? value.toLowerCase() : value;
}
function message(error) {
  return error instanceof Error ? error.message : String(error);
}

// src/connections.ts
import { readFile as readFile39 } from "node:fs/promises";
import { join as join39 } from "node:path";
var PREVIEW_KIND2 = "connections";
var PLUGIN_ALREADY_CONNECTED = "The Notched plugin for Claude Code is already connected. Connecting here as well makes the plugin step aside, and the hooks added here run instead; keep one of the two.";
var ACTIONS = /* @__PURE__ */ new Set(["connect", "update", "disconnect"]);
async function readSourceHash(path) {
  try {
    const value = JSON.parse(await readFile39(path, "utf8"));
    if (typeof value === "object" && value !== null && typeof value.sourceHash === "string") {
      return value.sourceHash;
    }
  } catch {
  }
  return void 0;
}
async function exists2(path) {
  try {
    await readFile39(path);
    return true;
  } catch {
    return false;
  }
}
async function readConnections(projectRoot, notchedRoot) {
  const distDir = join39(notchedRoot, "apps", "claude-code-hook", "dist");
  const [install, keys, built, builtHash, installedHash, crashes, pluginState] = await Promise.all([
    notchedInstallStatus(projectRoot),
    describeProviderSettings(projectRoot),
    exists2(join39(distDir, "hook.mjs")),
    readSourceHash(join39(distDir, "hook-build.json")),
    readSourceHash(join39(installedHookDir(), "hook-build.json")),
    readHookCrashes(join39(projectRoot, ".notched", "claude-code")),
    readPluginState()
  ]);
  const plugin = pluginInUse(pluginState);
  let status2 = install.machine === "none" && plugin ? "plugin" : "not-connected";
  let updateReason = null;
  if (install.machine === "current") status2 = "connected";
  if (install.machine === "outdated") {
    status2 = "update";
    updateReason = "The hooks in Claude Code's settings come from an older version of Notched.";
  } else if (install.machine === "current" && builtHash && installedHash && builtHash !== installedHash) {
    status2 = "update";
    updateReason = "A newer build of Notched's hook is ready; your projects still run the older one.";
  }
  const home = notchedHome();
  return {
    agents: [
      {
        id: "claude-code",
        name: "Claude Code",
        status: status2,
        projectHasOwnHooks: install.projectHasOwnHooks,
        projectHooksMissFailures: install.projectHooksMissFailures === true,
        built,
        updateReason,
        pluginToo: install.machine !== "none" && plugin,
        crashes: { count: crashes.count, days: crashes.days, latestAt: crashes.latest?.at ?? null, latestError: crashes.latest ? `${crashes.latest.error.name}: ${crashes.latest.error.message}` : null }
      },
      { id: "codex", name: "Codex", status: "not-supported", text: "Notched can't supervise Codex yet." }
    ],
    keys: { openrouter: sourceWithPlugin(keys.OPENROUTER_API_KEY, "OPENROUTER_API_KEY", pluginState), jev: sourceWithPlugin(keys.JEV_API_KEY, "JEV_API_KEY", pluginState) },
    missingKeys: await missingProviderKeys(projectRoot, pluginState),
    notchedHome: home,
    keyFile: join39(home, ".env.local")
  };
}
async function missingProviderKeys(projectRoot, pluginState) {
  const needs = /* @__PURE__ */ new Map();
  const need = (provider, who) => needs.set(provider, (needs.get(provider) ?? /* @__PURE__ */ new Set()).add(who));
  const council = await loadCouncilConfig(projectRoot).catch(() => void 0);
  for (const member of council?.members ?? []) need(member.provider, "Council");
  const supervisor = await loadSupervisorConfig(projectRoot).catch(() => void 0);
  if (supervisor) need(supervisor.provider, "Supervisor");
  if (needs.size === 0) return [];
  const env = await loadProviderEnvironment(projectRoot);
  if (pluginInUse(pluginState)) for (const name of pluginState.pluginSettings) env[name] ??= "held by the plugin";
  return [...needs].filter(([provider]) => !providerReady(provider, env)).map(([provider, users]) => ({ provider: PROVIDERS[provider].name, variable: PROVIDERS[provider].keyRequired ? PROVIDERS[provider].keyVariable : PROVIDERS[provider].extraVariables[0] ?? PROVIDERS[provider].keyVariable, usedBy: [...users] }));
}
function describePlan(plan, action) {
  const lines = [];
  const settingsChanges = plan.settingsAfter !== plan.settingsBefore;
  if (action === "disconnect") {
    lines.push(settingsChanges ? `${plan.settingsPath}: Notched's hooks are removed (${plan.replacedEntries} entries). Other settings and other tools' hooks are kept, and a backup of the file is saved first.` : `${plan.settingsPath}: no Notched hooks to remove; nothing changes.`);
    lines.push("Notched's folder (keys, settings, Profile choices) is left as it is.");
    return lines;
  }
  if (settingsChanges) {
    lines.push(plan.replacedEntries > 0 ? `${plan.settingsPath}: Notched's hooks are replaced (${plan.replacedEntries} older entries). Other settings and other tools' hooks are kept, and a backup of the file is saved first.` : `${plan.settingsPath}: Notched's hooks are added for every project. Other settings and other tools' hooks are kept${plan.settingsBefore === void 0 ? "" : ", and a backup of the file is saved first"}.`);
  } else {
    lines.push(`${plan.settingsPath}: already set up; the hooks stay as they are.`);
  }
  if (plan.hookCopy) lines.push(`${plan.hookCopy.to}: the built hook is copied here from this Notched checkout. This copy is what runs in your projects.`);
  for (const file of plan.machineFiles) {
    if (file.action === "create") lines.push(`${file.path}: created with Notched's defaults.`);
  }
  for (const warning of plan.duplicateWarnings) lines.push(warning);
  return lines;
}
function parseAction(value, helpers) {
  if (typeof value !== "string" || !ACTIONS.has(value)) throw helpers.fail(400, "action must be connect, update, or disconnect.");
  return value;
}
var connectionRoutes = async (url, method, request, response, helpers) => {
  if (url.pathname === "/api/connections" && method === "GET") {
    helpers.sendJson(response, 200, await readConnections(helpers.projectRoot, helpers.notchedRoot));
    return true;
  }
  if (url.pathname === "/api/connections/preview" && method === "POST") {
    const body = await helpers.readJsonBody(request);
    const record6 = body && typeof body === "object" ? body : {};
    const action = parseAction(record6["action"], helpers);
    let plan;
    try {
      plan = await planInstall({ remove: action === "disconnect", projectRoot: helpers.projectRoot, repoRoot: helpers.notchedRoot });
    } catch (error) {
      throw helpers.fail(409, error instanceof Error ? error.message : String(error));
    }
    const token = helpers.previews.remember(PREVIEW_KIND2, { action, plan });
    const changes = describePlan(plan, action);
    if (action !== "disconnect" && pluginInUse(await readPluginState())) changes.push(PLUGIN_ALREADY_CONNECTED);
    helpers.sendJson(response, 200, { token, action, changes });
    return true;
  }
  if (url.pathname === "/api/connections/apply" && method === "POST") {
    const body = await helpers.readJsonBody(request);
    const record6 = body && typeof body === "object" ? body : {};
    if (record6["confirm"] !== true) throw helpers.fail(400, "Connecting requires an explicit confirm:true after a preview.");
    const token = record6["token"];
    if (typeof token !== "string" || token.length === 0) throw helpers.fail(400, "The preview token is required.");
    const pending2 = helpers.previews.take(PREVIEW_KIND2, token);
    if (!pending2) throw helpers.fail(400, "Unknown, expired, or already used preview token. Preview again.");
    let done;
    try {
      done = await applyInstall(pending2.plan);
      forgetHookEditions();
    } catch (error) {
      throw helpers.fail(409, error instanceof Error ? error.message : String(error));
    }
    helpers.sendJson(response, 200, { action: pending2.action, done, connections: await readConnections(helpers.projectRoot, helpers.notchedRoot) });
    return true;
  }
  return false;
};

// src/libraryInstall.ts
import { randomUUID as randomUUID11 } from "node:crypto";
import { lstat as lstat4, mkdir as mkdir23, readdir as readdir13, readFile as readFile40, rename as rename12, rm as rm13, writeFile as writeFile22 } from "node:fs/promises";
import { join as join40 } from "node:path";
var MAX_PACKAGE_BYTES2 = 512 * 1024;
var STABLE_ID5 = /^[a-z][a-z0-9._-]*$/;
var VERSION = /^\d+\.\d+$/;
function installedLibraryDir(environment = process.env) {
  return join40(notchedHome(environment), "library");
}
async function planInstall2(value, environment = process.env) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("The file is not a Profile package (expected a JSON object).");
  const text4 = `${JSON.stringify(value, null, 2)}
`;
  if (Buffer.byteLength(text4, "utf8") > MAX_PACKAGE_BYTES2) throw new Error(`The Profile is larger than ${MAX_PACKAGE_BYTES2 / 1024} KB.`);
  const v2 = isProfilePackageV2(value);
  const validation = v2 ? validateProfilePackageV2(value) : validateProfilePackage(value);
  if (!validation.valid || !validation.packageHash) throw new Error(`This is not a valid Profile: ${validation.errors.slice(0, 5).join(" ")}`);
  const pkg = value;
  if (!STABLE_ID5.test(pkg.id) || !VERSION.test(pkg.version)) throw new Error("The Profile's id or version is not usable as a file name.");
  const library = await listedLibrary();
  const existing = library.all.find((entry) => entry.profileId === pkg.id && entry.version === pkg.version);
  if (existing) {
    if (existing.packageHash === validation.packageHash) throw new Error(`${pkg.displayName} ${pkg.version} is already in the library.`);
    throw new Error(`The library already has ${pkg.id} ${pkg.version} with different contents. A published version never changes; the publisher must release a new version.`);
  }
  const publisher = pkg.metadata?.publisherId ?? "unpublished";
  const editions = v2 ? pkg.editions.map((edition) => edition.label) : pkg.intensityVariants.map((intensity) => intensity.label);
  const sealed = v2 && Object.values(pkg.prompts ?? {}).some((prompt) => "sealed" in prompt);
  const warnings = [`"${publisher}" is the name the file gives itself as publisher. It is a label, not proof of who made it.`];
  if (publisher === OFFICIAL_PUBLISHER) warnings.push("It calls itself a Notched Profile. Only install Notched Profiles you got from Notched.");
  if (sealed) warnings.push("Some of its instructions are sealed: they stay on Notched's server and cannot run on this machine yet.");
  const hook = await hookEditionsForPackage(text4, `${pkg.id}-${pkg.version}.json`, notchedHome(environment), environment);
  const labels = new Map((v2 ? pkg.editions : pkg.intensityVariants).map((item) => [item.id, item.label]));
  if (hook.state !== "ok") warnings.push(hook.message);
  else {
    for (const [id, label] of labels) {
      const line = cannotRunLine(hook, pkg.id, pkg.version, id);
      if (line) warnings.push(`${label}: ${line}`);
    }
  }
  const path = join40(installedLibraryDir(environment), `${pkg.id}-${pkg.version}.json`);
  return {
    plan: { path, text: text4, profileId: pkg.id, version: pkg.version, packageHash: validation.packageHash },
    preview: { name: pkg.displayName, profileId: pkg.id, version: pkg.version, format: v2 ? "notched.profile/2" : "notched.profile/1", publisher, editions, sealed, warnings, target: path }
  };
}
async function applyInstall2(plan, environment = process.env) {
  const dir = installedLibraryDir(environment);
  await mkdir23(dir, { recursive: true });
  const info = await lstat4(dir);
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("The library folder is not a plain folder; nothing was installed.");
  const temporary = join40(dir, `.${plan.profileId}-${plan.version}.${randomUUID11()}.tmp`);
  try {
    await writeFile22(temporary, plan.text, { encoding: "utf8", flag: "wx" });
    try {
      await lstat4(plan.path);
      throw new Error(`${plan.profileId} ${plan.version} appeared in the library meanwhile; nothing was installed.`);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    await rename12(temporary, plan.path);
  } finally {
    await rm13(temporary, { force: true }).catch(() => void 0);
  }
}
async function planRemove(profileId, version, environment = process.env) {
  const library = await listedLibrary();
  const entry = library.all.find((item) => item.profileId === profileId && item.version === version);
  if (!entry) throw new Error(`${profileId} ${version} is not in the library.`);
  if (entry.source !== "installed") throw new Error("Built-in Profiles come with Notched and cannot be removed.");
  const dir = installedLibraryDir(environment);
  for (const name of (await readdir13(dir)).filter((file) => file.endsWith(".json"))) {
    const path = join40(dir, name);
    try {
      const value = JSON.parse((await readFile40(path, "utf8")).replace(/^﻿/, ""));
      if (value.id === profileId && value.version === version) return { path, profileId, version };
    } catch {
    }
  }
  throw new Error(`The file for ${profileId} ${version} was not found in ${dir}.`);
}
var libraryInstallRoutes = async (url, method, request, response, helpers) => {
  if (url.pathname === "/api/library/install/preview" && method === "POST") {
    const body = await helpers.readJsonBody(request);
    try {
      const { plan, preview } = await planInstall2(body?.package);
      helpers.sendJson(response, 200, { token: helpers.previews.remember("library-install", plan), preview });
    } catch (error) {
      helpers.fail(400, error instanceof Error ? error.message : String(error));
    }
    return true;
  }
  if (url.pathname === "/api/library/install/apply" && method === "POST") {
    const body = await helpers.readJsonBody(request);
    if (body?.confirm !== true) helpers.fail(400, "Installing a Profile requires confirm:true after a preview.");
    const plan = typeof body?.token === "string" ? helpers.previews.take("library-install", body.token) : void 0;
    if (!plan) return helpers.fail(400, "Unknown, expired, or already used preview. Preview again.");
    try {
      await applyInstall2(plan);
      forgetHookEditions();
    } catch (error) {
      helpers.fail(409, error instanceof Error ? error.message : String(error));
    }
    helpers.sendJson(response, 200, { installed: { profileId: plan.profileId, version: plan.version } });
    return true;
  }
  if (url.pathname === "/api/library/remove/preview" && method === "POST") {
    const body = await helpers.readJsonBody(request);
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
    const body = await helpers.readJsonBody(request);
    if (body?.confirm !== true) helpers.fail(400, "Removing a Profile requires confirm:true after a preview.");
    const plan = typeof body?.token === "string" ? helpers.previews.take("library-remove", body.token) : void 0;
    if (!plan) return helpers.fail(400, "Unknown, expired, or already used preview. Preview again.");
    await rm13(plan.path, { force: true });
    forgetHookEditions();
    helpers.sendJson(response, 200, { removed: { profileId: plan.profileId, version: plan.version } });
    return true;
  }
  return false;
};

// src/server.ts
var HERE2 = dirname12(fileURLToPath4(import.meta.url));
var PUBLIC_DIR = join41(HERE2, "..", "public");
var HOST = "127.0.0.1";
var MAX_BODY_BYTES = 1048576;
var CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
  "object-src 'none'"
].join("; ");
var CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".mp3": "audio/mpeg"
};
var HttpError = class extends Error {
  constructor(status2, message2) {
    super(message2);
    this.status = status2;
  }
  status;
};
function baseHeaders() {
  return {
    "content-security-policy": CONTENT_SECURITY_POLICY,
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
    "cross-origin-resource-policy": "same-origin",
    "cross-origin-opener-policy": "same-origin",
    "permissions-policy": "camera=(), microphone=(), geolocation=(), usb=(), serial=(), hid=()",
    "cache-control": "no-store"
  };
}
function sendJson(response, status2, payload) {
  response.writeHead(status2, { ...baseHeaders(), "content-type": "application/json; charset=utf-8" });
  response.end(`${JSON.stringify(payload, null, 2)}
`);
}
async function readJsonBody(request) {
  const contentType = request.headers["content-type"] ?? "";
  if (!contentType.toLowerCase().startsWith("application/json")) throw new HttpError(415, "Content-Type must be application/json.");
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "Request body is too large.");
    chunks.push(buffer);
  }
  if (size === 0) throw new HttpError(400, "A JSON request body is required.");
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "Request body must be valid JSON.");
  }
}
function pruneExpiredPreviews(context) {
  const now = Date.now();
  for (const [token, pending2] of context.pendingEditionPreviews) {
    if (pending2.expiresAt < now) context.pendingEditionPreviews.delete(token);
  }
}
function parseProjectProfileSelection(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new HttpError(400, "selection must be a JSON object.");
  const record6 = value;
  const read = (key2) => {
    const item = record6[key2];
    if (typeof item !== "string" || !item.trim() || item.length > 200) throw new HttpError(400, `selection.${key2} must be a non-empty string (200 characters or fewer).`);
    return item.trim();
  };
  return { profileId: read("profileId"), version: read("version"), intensityId: read("intensityId") };
}
async function serveStatic(url, request, response) {
  const pathname = decodeURIComponent(url.pathname);
  if (pathname.includes("\0")) throw new HttpError(400, "Malformed path.");
  const relative4 = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  if (relative4.split(/[\\/]/).some((segment) => segment.startsWith("."))) throw new HttpError(404, "Not found.");
  const candidate = normalize2(join41(PUBLIC_DIR, relative4));
  const base = `${normalize2(PUBLIC_DIR)}${sep4}`;
  if (!candidate.startsWith(base)) throw new HttpError(404, "Not found.");
  const content = await readFile41(candidate).catch(() => null);
  if (content === null) throw new HttpError(404, "Not found.");
  response.writeHead(200, {
    ...baseHeaders(),
    "content-type": CONTENT_TYPES[extname(candidate).toLowerCase()] ?? "application/octet-stream",
    "cache-control": "no-store"
  });
  response.end(request.method === "HEAD" ? void 0 : content);
}
function assertAllowedRequest(context, request, options = {}) {
  const port = context.boundPort;
  if (port === 0) throw new HttpError(503, "The local server is still starting.");
  const allowedAuthorities = /* @__PURE__ */ new Set([`${HOST}:${port}`, `localhost:${port}`]);
  const hostHeader = (request.headers.host ?? "").toLowerCase();
  if (!allowedAuthorities.has(hostHeader)) throw new HttpError(421, "Request host is not the local app origin.");
  const secFetchSite = request.headers["sec-fetch-site"];
  const navigation = request.headers["sec-fetch-mode"] === void 0 || request.headers["sec-fetch-mode"] === "navigate";
  if (secFetchSite === "cross-site" && !(options.crossSiteNavigation && navigation)) throw new HttpError(403, "Cross-site requests are not allowed.");
}
function assertSameOriginForWrites(context, request) {
  const method = request.method ?? "GET";
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(method)) return;
  const origin = request.headers.origin;
  const allowedOrigins = /* @__PURE__ */ new Set([`http://${HOST}:${context.boundPort}`, `http://localhost:${context.boundPort}`]);
  if (!origin || !allowedOrigins.has(origin)) throw new HttpError(403, "This endpoint only accepts requests from the app's own origin.");
}
function parseFeedbackInput(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new HttpError(400, "A JSON object request body is required.");
  const record6 = value;
  const runId = record6["runId"];
  if (typeof runId !== "string" || runId.length === 0) throw new HttpError(400, "runId is required.");
  const kind = record6["kind"];
  if (typeof kind !== "string" || !FEEDBACK_KINDS.includes(kind)) throw new HttpError(400, "kind must be gate-block, live-block, live-nudge, final-review, or asked-for.");
  const verdict = record6["verdict"];
  if (typeof verdict !== "string" || !FEEDBACK_VERDICTS.includes(verdict)) throw new HttpError(400, "verdict must be right or wrong.");
  const note = record6["note"];
  if (note !== void 0 && typeof note !== "string") throw new HttpError(400, "note must be a string when present.");
  const attempt = record6["attempt"];
  const eventReceivedAt = record6["eventReceivedAt"];
  const rule = record6["rule"];
  const requirementId = record6["requirementId"];
  return {
    runId,
    kind,
    verdict,
    ...typeof note === "string" ? { note } : {},
    ...typeof attempt === "number" ? { attempt } : {},
    ...typeof eventReceivedAt === "string" ? { eventReceivedAt } : {},
    ...typeof rule === "string" ? { rule } : {},
    ...typeof requirementId === "string" ? { requirementId } : {}
  };
}
var SCREEN_ROUTES = [homeRoutes, receiptRoutes, connectionRoutes, modelSettingsRoutes, hostedAccountRoutes, libraryInstallRoutes, projectNotesRoutes, approvalRoutes, mistakeRoutes, chickenRoutes, powerRoutes];
function screenHelpers(context) {
  return {
    projectRoot: context.projectRoot,
    notchedRoot: context.notchedRoot,
    readJsonBody,
    sendJson,
    fail(status2, message2) {
      throw new HttpError(status2, message2);
    },
    previews: {
      remember(kind, plan) {
        const now = Date.now();
        for (const [key2, pending2] of context.pendingScreenPreviews) if (pending2.expiresAt < now) context.pendingScreenPreviews.delete(key2);
        const token = randomUUID12();
        context.pendingScreenPreviews.set(token, { kind, plan, expiresAt: now + 2 * 6e4 });
        return token;
      },
      take(kind, token) {
        const pending2 = context.pendingScreenPreviews.get(token);
        if (!pending2 || pending2.kind !== kind || pending2.expiresAt < Date.now()) return void 0;
        context.pendingScreenPreviews.delete(token);
        return pending2.plan;
      }
    }
  };
}
async function handle(request, response, context) {
  const method = request.method ?? "GET";
  const url = new URL(request.url ?? "/", `http://${HOST}:${context.boundPort || 1}`);
  try {
    const signInCallback = url.pathname === CALLBACK_PATH && method === "GET";
    assertAllowedRequest(context, request, { crossSiteNavigation: signInCallback });
    assertSameOriginForWrites(context, request);
    if (signInCallback) {
      const { outcome } = await hostedCallback(url);
      if (outcome !== "expired") {
        try {
          context.onSignInFinished?.(outcome);
        } catch {
        }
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
    const helpers = screenHelpers(context);
    for (const routes of SCREEN_ROUTES) {
      if (await routes(url, method, request, response, helpers)) return;
    }
    const projectFor = async () => {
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
        ...await readLibraryPage(context.projectRoot),
        modelSources: await readProfileSources(context.projectRoot, context.notchedRoot, (await listedLibrary()).all.map((entry) => entry.profileId)).catch(() => null),
        choice: await readEditionSummary(context.projectRoot),
        projects: await readSeenProjectViews(),
        // Which editions Claude Code runs with this machine's settings, as the installed hook says.
        claudeCode: await hookEditions(notchedHome())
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
        ...await planEditionChange({ scope: "every", projectRoot: context.projectRoot, selection: { profileId, version, intensityId: intensity } }).then((plan) => ({ needs: plan.needs, usable: true })).catch((error) => ({ needs: [`This choice cannot be used: ${error instanceof Error ? error.message : String(error)}`], usable: false })),
        projects: await readSeenProjectViews()
      });
      return;
    }
    if (url.pathname === "/api/edition/preview" && method === "POST") {
      const body = await readJsonBody(request);
      const record6 = body && typeof body === "object" ? body : {};
      const scopeValue = record6["scope"];
      if (scopeValue !== "every" && scopeValue !== "project" && scopeValue !== "clear") throw new HttpError(400, "scope must be every, project, or clear.");
      const scope = scopeValue;
      let projectRoot = context.projectRoot;
      let selection;
      if (scope === "every") {
        selection = parseProjectProfileSelection(record6["selection"]);
      } else {
        const requested = record6["projectRoot"];
        if (typeof requested !== "string" || requested.length === 0) throw new HttpError(400, "projectRoot is required for a project choice.");
        const projects = await readSeenProjectViews();
        if (!isSeenProject(requested, projects)) throw new HttpError(400, "projectRoot must be one of the projects Notched has seen.");
        projectRoot = requested;
        if (scope === "project") selection = parseProjectProfileSelection(record6["selection"]);
      }
      const plan = await planEditionChange({ scope, projectRoot, ...selection ? { selection } : {} });
      pruneExpiredPreviews(context);
      const token = randomUUID12();
      context.pendingEditionPreviews.set(token, { scope, selection: selection ?? null, projectRoot, expiresAt: Date.now() + 2 * 6e4 });
      sendJson(response, 200, { token, preview: { scope, projectRoot, target: plan.target, needs: plan.needs } });
      return;
    }
    if (url.pathname === "/api/edition/apply" && method === "POST") {
      const body = await readJsonBody(request);
      const record6 = body && typeof body === "object" ? body : {};
      if (record6["confirm"] !== true) throw new HttpError(400, "Saving a Profile choice requires an explicit confirm:true flag after a preview.");
      const token = record6["token"];
      if (typeof token !== "string" || token.length === 0) throw new HttpError(400, "The preview token is required.");
      pruneExpiredPreviews(context);
      const pending2 = context.pendingEditionPreviews.get(token);
      if (!pending2) throw new HttpError(400, "Unknown, expired, or already used preview token. Preview again.");
      context.pendingEditionPreviews.delete(token);
      if (pending2.scope === "every") {
        if (!pending2.selection) throw new HttpError(400, "The preview is missing its selection.");
        await writeMachineDefaultChoice(pending2.selection);
      } else if (pending2.scope === "project") {
        if (!pending2.selection) throw new HttpError(400, "The preview is missing its selection.");
        const projects = await readSeenProjectViews();
        if (!isSeenProject(pending2.projectRoot, projects)) throw new HttpError(400, "That project is no longer in the seen-projects list.");
        await writeMachineProjectChoice(pending2.projectRoot, pending2.selection);
      } else {
        await clearMachineProjectChoice(pending2.projectRoot);
      }
      sendJson(response, 200, {
        choice: await readEditionSummary(context.projectRoot),
        projects: await readSeenProjectViews()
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
    const status2 = error instanceof HttpError ? error.status : error instanceof ProjectProfileError ? error.status : 400;
    const message2 = error instanceof Error ? error.message : String(error);
    if (status2 >= 500) process.stderr.write(`[desktop] request failed: ${message2}
`);
    sendJson(response, status2, { error: message2 });
  }
}
async function startNotchedServer(options = {}) {
  const projectRoot = await findProjectRoot(join41(HERE2, "..", ".."));
  const notchedRoot = await findNotchedRoot(join41(HERE2, "..", ".."));
  const context = { projectRoot, notchedRoot, pendingEditionPreviews: /* @__PURE__ */ new Map(), pendingScreenPreviews: /* @__PURE__ */ new Map(), boundPort: 0, ...options.onSignInFinished ? { onSignInFinished: options.onSignInFinished } : {} };
  const server = createServer((request, response) => {
    void handle(request, response, context);
  });
  const requestedPort = options.port ?? 0;
  if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
    throw new Error(`Invalid port '${String(options.port)}'. Use 0 for an OS-assigned port or an integer up to 65535.`);
  }
  await new Promise((resolve15, reject) => {
    const onError = (error) => {
      server.off("listening", onListening);
      if (error.code === "EADDRINUSE") reject(new Error(`Port ${requestedPort} is already in use on ${HOST}. Stop that process or use PORT=0.`));
      else reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve15();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(requestedPort, HOST);
  });
  const address = server.address();
  context.boundPort = address.port;
  if (!options.quiet) process.stdout.write(`[desktop] local server listening on http://${HOST}:${address.port} (loopback only)
`);
  return {
    origin: `http://${HOST}:${address.port}`,
    port: address.port,
    summary: { projectRoot, notchedRoot },
    close: () => new Promise((resolve15) => {
      server.close(() => resolve15());
      server.closeAllConnections?.();
    })
  };
}
async function findNotchedRoot(startDir) {
  const markers = [join41("apps", "claude-code-hook", "src", "main.ts"), join41("node_modules", "tsx", "dist", "cli.mjs")];
  let directory = resolve14(startDir);
  for (let depth = 0; depth < 12; depth += 1) {
    if (await exists3(join41(directory, "release.json")) && await exists3(join41(directory, "apps", "claude-code-hook", "dist"))) return directory;
    let found = true;
    for (const marker of markers) {
      try {
        await lstat5(join41(directory, marker));
      } catch {
        found = false;
        break;
      }
    }
    if (found) return directory;
    const parent = resolve14(directory, "..");
    if (parent === directory) break;
    directory = parent;
  }
  return resolve14(startDir);
}
async function exists3(path) {
  try {
    await lstat5(path);
    return true;
  } catch {
    return false;
  }
}
export {
  startNotchedServer
};
