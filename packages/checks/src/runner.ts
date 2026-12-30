import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { delimiter, dirname, extname, join, relative, resolve } from "node:path";
import { readFile, stat } from "node:fs/promises";
import { markObserved } from "./brand.js";
import { DEFAULT_OUTPUT_LIMIT, type ProjectCheck } from "./config.js";
import { setupProblem } from "./detect.js";

export type CheckStatus = "PASS" | "FAIL" | "UNKNOWN";
export interface CheckRunResult {
  checkId: string;
  argv: string[];
  status: CheckStatus;
  exitCode?: number;
  unknownReason?: string;
  durationMs: number;
  outputTruncated: boolean;
  evidenceRef: string;
  evidenceSha256: string;
  supportsRequirements: string[];
  /**
   * Set when this PASS was not run again but reused: the same check passed earlier on a byte-identical working tree.
   * `evidenceRef` then points at that earlier run's log, and `durationMs` is 0 (no time spent now).
   */
  reusedFrom?: { run: string; tree: string };
}
/**
 * Reusing passes. A check that passed on exactly this working tree (the same git tree of every project file, Notched's
 * own state excluded), with the same command, folder, Node version and platform, is not run again: its earlier
 * PASS and log are reused. Only PASS is reused; a failure always runs again. What git does not see (installed
 * dependencies, the environment, services) is not part of the tree, so a change there alone is not noticed.
 *
 * It also makes stops in one project take turns: two sessions running the same tests at once slow each other into their
 * time limits. A check waits while another stop runs one, and then reuses its pass when the working tree is the same.
 */
export interface CheckReuse {
  /** The working-tree fingerprint (workingTreeFingerprint in the Claude Code adapter), e.g. `git-tree:<hash>`. */
  tree: string;
  /** The JSON file in Notched's state folder that remembers passes. */
  store: string;
}
const REUSE_SCHEMA = "notched.check-passes/1";
const REUSE_KEEP = 100;
interface ReuseEntry { key: string; run: string; evidenceRef: string; evidenceSha256: string; exitCode: number; outputTruncated: boolean; at: string }
export interface RunChecksOptions {
  runId?: string;
  outputLimitBytes?: number;
  /**
   * Time for all checks together, in ms. A caller with a hard limit of its own (Claude Code kills the Stop hook after
   * its timeout, and the stop then goes through with no result) sets this below that limit. A check that would run
   * past it is stopped, and checks that cannot start are reported UNKNOWN; neither is ever a pass.
   */
  totalTimeoutMs?: number;
  /** Reuse earlier passes on an identical working tree (see CheckReuse). */
  reuse?: CheckReuse;
}
const MAX_OUTPUT_LIMIT = 16 * 1024 * 1024;

/** Runs configured checks without a shell and stores bounded, run-scoped output. */
export async function runProjectChecks(projectRoot: string, checks: ProjectCheck[], options: RunChecksOptions = {}): Promise<CheckRunResult[]> {
  const root = resolve(projectRoot);
  const runId = options.runId ?? randomUUID();
  const outputLimit = options.outputLimitBytes ?? DEFAULT_OUTPUT_LIMIT;
  if (!Number.isSafeInteger(outputLimit) || outputLimit < 1 || outputLimit > MAX_OUTPUT_LIMIT) {
    throw new RangeError(`outputLimitBytes must be an integer between 1 and ${MAX_OUTPUT_LIMIT}.`);
  }
  const outputDir = join(root, ".notched", "evidence", safeSegment(runId));
  await mkdir(outputDir, { recursive: true });
  const results: CheckRunResult[] = [];
  const deadline = options.totalTimeoutMs === undefined ? undefined : Date.now() + options.totalTimeoutMs;
  let waited = false;
  for (const [index, check] of checks.entries()) {
    const reuse = options.reuse;
    const key = reuse ? reuseKey(root, reuse.tree, check) : undefined;
    const findPass = async () => (reuse && key ? reusable(root, (await readPasses(reuse.store)).filter((entry) => entry.key === key).at(-1)) : undefined);
    // Waiting may only use time that this check and the ones after it cannot need themselves.
    const needed = checks.slice(index).reduce((sum, item) => sum + item.timeoutMs, 0);
    const turn = reuse ? await takeTurn(`${reuse.store}.lock`, deadline === undefined ? Date.now() + check.timeoutMs : deadline - needed, findPass) : undefined;
    waited ||= turn?.waited ?? false;
    if (reuse && turn?.pass) {
      results.push(reusedResult(check, turn.pass, reuse.tree));
      continue;
    }
    try {
      const remaining = deadline === undefined ? undefined : deadline - Date.now();
      if (remaining !== undefined && remaining <= 0) {
        results.push(await notRun(outputDir, check));
        continue;
      }
      const limited = remaining !== undefined && remaining < check.timeoutMs;
      const result = await runOne(root, outputDir, limited ? { ...check, timeoutMs: remaining } : check, outputLimit, limited);
      results.push(result);
      // After a wait the files may no longer be the tree the fingerprint names, so that pass is not remembered.
      if (reuse && key && !waited && result.status === "PASS" && result.exitCode === 0) {
        await rememberPass(reuse.store, { key, run: runId, evidenceRef: result.evidenceRef, evidenceSha256: result.evidenceSha256, exitCode: 0, outputTruncated: result.outputTruncated, at: new Date().toISOString() });
      }
    } finally {
      await turn?.release?.();
    }
  }
  return results;
}

/** A lock older than this is left over: no stop runs checks for so long. */
const LOCK_STALE_MS = 15 * 60_000;
const LOCK_POLL_MS = 250;

/**
 * Waits for this project's turn to run a check, until `until`. Ends early with a pass another stop left meanwhile. When
 * the time to wait is over, or the lock cannot be used, it returns without a lock and the check runs anyway: taking
 * turns is a courtesy, never a reason not to check.
 */
async function takeTurn(lock: string, until: number, findPass: () => Promise<ReuseEntry | undefined>): Promise<{ waited: boolean; pass?: ReuseEntry; release?: () => Promise<void> }> {
  const mine = JSON.stringify({ pid: process.pid, token: randomUUID(), at: Date.now() });
  await mkdir(dirname(lock), { recursive: true }).catch(() => undefined);
  let waited = false;
  let refused = 0;
  for (;;) {
    let pass = await findPass();
    if (pass) return { waited, pass };
    let code: string | undefined;
    try {
      await writeFile(lock, mine, { encoding: "utf8", flag: "wx" });
      const release = async () => {
        if ((await readFile(lock, "utf8").catch(() => "")) === mine) await rm(lock, { force: true }).catch(() => undefined);
      };
      // The holder may have finished between the look and the lock.
      pass = await findPass();
      if (!pass) return { waited, release };
      await release();
      return { waited, pass };
    } catch (error) {
      code = (error as NodeJS.ErrnoException).code;
    }
    // Windows answers EPERM or EBUSY while the holder is removing the file. Time after time, it is a folder we cannot use.
    if (code !== "EEXIST" && ((code !== "EPERM" && code !== "EBUSY") || ++refused > 8)) return { waited };
    if (await leftOver(lock)) await rm(lock, { force: true }).catch(() => undefined);
    if (Date.now() >= until) return { waited };
    waited = true;
    await new Promise((done) => setTimeout(done, LOCK_POLL_MS));
  }
}

/** Its process is gone, or it is too old to be true. A lock that cannot be read yet is judged by its file's age. */
async function leftOver(lock: string): Promise<boolean> {
  try {
    const { mtimeMs } = await stat(lock);
    if (Date.now() - mtimeMs > LOCK_STALE_MS) return true;
    const { pid } = JSON.parse(await readFile(lock, "utf8")) as { pid?: unknown };
    if (typeof pid !== "number") return false;
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ESRCH";
    }
  } catch {
    return false;
  }
}

function reuseKey(root: string, tree: string, check: ProjectCheck): string {
  const folder = relative(root, resolve(check.workingDirectory)).replaceAll("\\", "/");
  return `sha256:${createHash("sha256").update(JSON.stringify({ tree, id: check.id, command: check.command, folder, node: process.version, platform: process.platform })).digest("hex")}`;
}

/** An earlier pass whose log is still there with the same contents; anything else is run again. */
async function reusable(root: string, entry: ReuseEntry | undefined): Promise<ReuseEntry | undefined> {
  if (!entry || !/^\.notched\/evidence\/[^/]+\/[^/]+\.log$/.test(entry.evidenceRef)) return undefined;
  try {
    const body = await readFile(join(root, entry.evidenceRef));
    return `sha256:${createHash("sha256").update(body).digest("hex")}` === entry.evidenceSha256 ? entry : undefined;
  } catch {
    return undefined;
  }
}

function reusedResult(check: ProjectCheck, entry: ReuseEntry, tree: string): CheckRunResult {
  const result: CheckRunResult = {
    checkId: check.id,
    argv: [...check.command],
    status: "PASS",
    exitCode: entry.exitCode,
    durationMs: 0,
    outputTruncated: entry.outputTruncated,
    evidenceRef: entry.evidenceRef,
    evidenceSha256: entry.evidenceSha256,
    supportsRequirements: [...check.supportsRequirements],
    reusedFrom: { run: entry.run, tree },
  };
  Object.freeze(result.argv);
  Object.freeze(result.supportsRequirements);
  Object.freeze(result.reusedFrom);
  Object.freeze(result);
  return markObserved(result);
}

async function readPasses(store: string): Promise<ReuseEntry[]> {
  try {
    const value = JSON.parse(await readFile(store, "utf8")) as { schema?: unknown; passes?: unknown };
    if (value?.schema !== REUSE_SCHEMA || !Array.isArray(value.passes)) return [];
    return value.passes.filter((item): item is ReuseEntry => typeof item === "object" && item !== null && typeof item.key === "string" && typeof item.run === "string" && typeof item.evidenceRef === "string" && typeof item.evidenceSha256 === "string" && item.exitCode === 0 && typeof item.outputTruncated === "boolean");
  } catch {
    return [];
  }
}

/** Best effort: a pass that cannot be remembered only means the check runs again next time. Read again first, so another stop's passes stay. */
async function rememberPass(store: string, entry: ReuseEntry): Promise<void> {
  try {
    const passes = [...(await readPasses(store)), entry];
    await mkdir(dirname(store), { recursive: true });
    const temp = `${store}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temp, `${JSON.stringify({ schema: REUSE_SCHEMA, passes: passes.slice(-REUSE_KEEP) }, null, 2)}\n`, "utf8");
    await rename(temp, store);
  } catch {
    // Ignored on purpose.
  }
}

async function runOne(root: string, outputDir: string, check: ProjectCheck, outputLimit: number, budgetLimited = false): Promise<CheckRunResult> {
  const started = Date.now();
  let stdout = Buffer.alloc(0);
  let truncated = false;
  let reason: string | undefined;
  let code: number | null = null;
  let signal: NodeJS.Signals | null = null;
  const command = check.command[0]!;
  const args = check.command.slice(1);
  try {
    const resolved = await resolveCommand(command, check.workingDirectory);
    await new Promise<void>((done) => {
      let settled = false;
      const finish = () => { if (!settled) { settled = true; clearTimeout(timer); done(); } };
      const child = spawn(resolved.command, resolved.args.concat(args), {
        cwd: check.workingDirectory,
        env: process.env,
        shell: false,
        windowsHide: true,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });
      const collect = (chunk: Buffer) => {
        const remaining = outputLimit - stdout.length;
        if (remaining > 0) stdout = Buffer.concat([stdout, chunk.subarray(0, remaining)]);
        if (chunk.length > remaining) truncated = true;
      };
      child.stdout.on("data", collect);
      child.stderr.on("data", collect);
      child.once("error", (error) => { reason = `spawn-failure: ${error.message}`; finish(); });
      child.once("close", (exitCode, exitSignal) => { code = exitCode; signal = exitSignal; finish(); });
      const timer = setTimeout(() => {
        reason = budgetLimited ? "timeout: the time Notched has for checks at this stop ran out" : "timeout";
        if (child.pid !== undefined) {
          void killTree(child.pid, child).finally(() => {
            if (!settled) {
              child.kill();
              child.stdout.destroy();
              child.stderr.destroy();
              finish();
            }
          });
        } else {
          child.kill();
          finish();
        }
      }, check.timeoutMs);
      timer.unref();
    });
  } catch (error) {
    reason = `spawn-failure: ${error instanceof Error ? error.message : String(error)}`;
  }
  if (!reason && signal) reason = `process-killed: ${signal}`;
  if (!reason && check.detected && code !== 0 && code !== null) {
    const problem = setupProblem(check.command, check.workingDirectory, root, code, stdout.toString("utf8"));
    if (problem) reason = `setup, not a failing test: ${problem}`;
  }
  const status: CheckStatus = reason ? "UNKNOWN" : code === 0 ? "PASS" : "FAIL";
  const durationMs = Math.max(0, Date.now() - started);
  const safeRunId = safeSegment(outputDir.split(/[\\/]/).at(-1) ?? "run");
  const ref = `.notched/evidence/${safeRunId}/${safeSegment(check.id)}.log`;
  const filePath = join(outputDir, `${safeSegment(check.id)}.log`);
  let body = redactEnvironmentOutput(stdout);
  if (body.length > outputLimit) { body = body.subarray(0, outputLimit); truncated = true; }
  await writeFile(filePath, body, { flag: "wx" });
  const result: CheckRunResult = {
    checkId: check.id,
    argv: [...check.command],
    status,
    ...(status === "UNKNOWN" ? { unknownReason: reason ?? "unknown" } : { exitCode: code ?? -1 }),
    durationMs,
    outputTruncated: truncated,
    evidenceRef: ref,
    evidenceSha256: `sha256:${createHash("sha256").update(body).digest("hex")}`,
    supportsRequirements: [...check.supportsRequirements],
  };
  Object.freeze(result.argv);
  Object.freeze(result.supportsRequirements);
  Object.freeze(result);
  return markObserved(result);
}

async function resolveCommand(command: string, cwd: string): Promise<{ command: string; args: string[] }> {
  if (process.platform !== "win32") return { command, args: [] };
  const extension = extname(command).toLowerCase();
  if (extension && extension !== ".cmd") return { command, args: [] };
  const shimName = extension === ".cmd" ? command : `${command}.cmd`;
  let shim: string;
  try { shim = await findOnPath(shimName, cwd); } catch { return { command, args: [] }; }
  const content = await readFile(shim, "utf8");
  const npm = content.match(/NPM_CLI_JS\s*=\s*%~dp0\\?([^\r\n"]+)/i);
  const pnpm = content.match(/%dp0%\\([^\r\n"]+\.(?:js|mjs))/i);
  const scriptRel = npm?.[1]?.replaceAll("\\", "/") ?? pnpm?.[1]?.replaceAll("\\", "/");
  if (!scriptRel) throw new Error(`Unsupported Windows command shim: ${command}`);
  const script = resolve(dirname(shim), scriptRel);
  return { command: process.execPath, args: [script] };
}

async function findOnPath(command: string, cwd: string): Promise<string> {
  const pathValue = process.env.PATH ?? "";
  for (const entry of pathValue.split(delimiter)) {
    const candidate = resolve(entry || cwd, command);
    try { const fileStat = await stat(candidate); if (fileStat.isFile()) return candidate; } catch { /* continue */ }
  }
  throw new Error(`Command shim not found on PATH: ${command}`);
}

async function killTree(pid: number, child: ReturnType<typeof spawn>): Promise<void> {
  if (process.platform === "win32") {
    const killer = spawn("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { shell: false, windowsHide: true, stdio: "ignore" });
    await new Promise<void>((resolveDone) => {
      let settled = false;
      const finish = () => { if (!settled) { settled = true; clearTimeout(timer); resolveDone(); } };
      const timer = setTimeout(() => { killer.kill(); child.kill(); finish(); }, 3_000);
      timer.unref();
      killer.once("close", finish);
      killer.once("error", () => { child.kill(); finish(); });
    });
    child.kill();
  } else {
    try { process.kill(-pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
  }
}

function safeSegment(value: string): string { return value.replace(/[^a-zA-Z0-9._-]/g, "_"); }

function redactEnvironmentOutput(output: Buffer): Buffer {
  let text = output.toString("utf8");
  text = text.replace(/^\s*[A-Za-z_][A-Za-z0-9_]*\s*=.*$/gm, "[REDACTED_ENV_ASSIGNMENT]");
  text = text.replace(/(["']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|authorization)["']?\s*[:=]\s*["']?)[^\s"',}]+/gi, "$1[REDACTED]");
  text = text.replace(/\b(?:sk-(?:or-v1-)?|gh[pousr]_|xox[baprs]-)[A-Za-z0-9_-]{16,}\b/g, "[REDACTED_TOKEN]");
  return Buffer.from(text, "utf8");
}

/** A check that never started because the time for checks ran out. UNKNOWN, with an empty log as its evidence. */
async function notRun(outputDir: string, check: ProjectCheck): Promise<CheckRunResult> {
  const safeRunId = safeSegment(outputDir.split(/[\\/]/).at(-1) ?? "run");
  const body = Buffer.from("Not run: the time Notched has for checks at this stop ran out before this check could start.\n", "utf8");
  await writeFile(join(outputDir, `${safeSegment(check.id)}.log`), body, { flag: "wx" });
  const result: CheckRunResult = {
    checkId: check.id,
    argv: [...check.command],
    status: "UNKNOWN",
    unknownReason: "not-run: the time Notched has for checks at this stop ran out",
    durationMs: 0,
    outputTruncated: false,
    evidenceRef: `.notched/evidence/${safeRunId}/${safeSegment(check.id)}.log`,
    evidenceSha256: `sha256:${createHash("sha256").update(body).digest("hex")}`,
    supportsRequirements: [...check.supportsRequirements],
  };
  Object.freeze(result.argv);
  Object.freeze(result.supportsRequirements);
  Object.freeze(result);
  return markObserved(result);
}
