// Stops of two sessions in one project take turns with its checks, and share a pass on identical files.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { ProjectCheck } from "../src/config.js";
import { runProjectChecks } from "../src/runner.js";

interface Project { root: string; store: string; lock: string; check: (id: string, ms: number, exit?: number, timeoutMs?: number) => ProjectCheck; log: () => Promise<string> }
async function withProject(fn: (p: Project) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "notched-turns-"));
  try {
    const file = join(root, "log.txt");
    await writeFile(file, "");
    await mkdir(join(root, ".notched"), { recursive: true });
    const store = join(root, ".notched", "check-passes.json");
    // Writes "<" when it starts and ">" when it ends, so "<<" means two ran at once.
    const check = (id: string, ms: number, exit = 0, timeoutMs = 30_000): ProjectCheck => ({
      id, command: [process.execPath, "-e", `const f=require("fs"),p=${JSON.stringify(file)};f.appendFileSync(p,"<");setTimeout(()=>{f.appendFileSync(p,">");process.exit(${exit})},${ms})`],
      workingDirectory: root, timeoutMs, supportsRequirements: [],
    });
    await fn({ root, store, lock: `${store}.lock`, check, log: () => readFile(file, "utf8") });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("two real processes at once on identical files: the check runs once and the second reuses its pass", () =>
  withProject(async ({ root, store, check, log }) => {
    const runner = new URL("../src/runner.ts", import.meta.url).href;
    const script = join(root, "stop.mjs");
    await writeFile(script, `import { runProjectChecks } from ${JSON.stringify(runner)};
const [r] = await runProjectChecks(${JSON.stringify(root)}, ${JSON.stringify([check("unit", 1500)])}, { runId: process.argv[2], reuse: { tree: "git-tree:aaa", store: ${JSON.stringify(store)} } });
console.log(JSON.stringify({ status: r.status, reused: r.reusedFrom?.run ?? null }));`);
    const stop = (id: string) => new Promise<{ status: string; reused: string | null }>((done, fail) => {
      const child = spawn(process.execPath, ["--import", "tsx", script, id], { cwd: fileURLToPath(new URL("../../..", import.meta.url)), windowsHide: true });
      let out = "", err = "";
      child.stdout.on("data", (chunk) => { out += chunk; });
      child.stderr.on("data", (chunk) => { err += chunk; });
      child.on("close", () => { try { done(JSON.parse(out)); } catch { fail(new Error(err || out)); } });
    });
    const [one, two] = await Promise.all([stop("one"), stop("two")]);
    assert.deepEqual([one.status, two.status], ["PASS", "PASS"]);
    assert.equal(await log(), "<>", "it ran once");
    assert.deepEqual([one.reused, two.reused].sort(), one.reused ? [null, "two"].sort() : ["one", null].sort());
  }));

test("different files: one after the other, and a pass that ran after a wait is not remembered", () =>
  withProject(async ({ root, store, lock, check, log }) => {
    const stop = (id: string, tree: string) => runProjectChecks(root, [check("unit", 500), check("lint", 50)], { runId: id, reuse: { tree, store } });
    const first = stop("one", "git-tree:aaa");
    while ((await log()) === "") await new Promise((done) => setTimeout(done, 20));
    const results = [await stop("two", "git-tree:bbb"), await first].flat();
    assert.ok(results.every((item) => item.status === "PASS" && !item.reusedFrom));
    assert.equal(await log(), "<><><><>", "never two at once");
    const kept = JSON.parse(await readFile(store, "utf8")).passes.map((entry: { run: string }) => entry.run);
    assert.ok(kept.includes("one") && !kept.includes("two"), kept.join());
    assert.equal(existsSync(lock), false, "the lock is gone");
  }));

test("a failure is never shared", () =>
  withProject(async ({ root, store, check, log }) => {
    const stop = (id: string) => runProjectChecks(root, [check("unit", 300, 1)], { runId: id, reuse: { tree: "git-tree:aaa", store } });
    const results = (await Promise.all([stop("one"), stop("two")])).flat();
    assert.deepEqual(results.map((item) => item.status), ["FAIL", "FAIL"]);
    assert.equal(await log(), "<><>");
  }));

test("a lock left by a crashed or endless stop does not block; a live one is waited for only while there is time", () =>
  withProject(async ({ root, store, lock, check }) => {
    const stop = async (id: string, timeoutMs = 30_000, total = 60_000) => {
      const started = Date.now();
      const [result] = await runProjectChecks(root, [check("unit", 0, 0, timeoutMs)], { runId: id, totalTimeoutMs: total, reuse: { tree: `git-tree:${id}`, store } });
      assert.equal(result!.status, "PASS");
      return { ms: Date.now() - started, durationMs: result!.durationMs };
    };
    const gone = spawn(process.execPath, ["-e", ""], { windowsHide: true });
    await new Promise((done) => gone.on("close", done));
    await writeFile(lock, JSON.stringify({ pid: gone.pid, token: "x" }));
    assert.ok((await stop("crashed")).ms < 15_000);
    await writeFile(lock, JSON.stringify({ pid: process.pid, token: "x" }));
    const old = new Date(Date.now() - 60 * 60_000);
    await utimes(lock, old, old);
    assert.ok((await stop("endless")).ms < 15_000);
    // Held by a living process: 21.5 s in all, of which the check may need 20, so it waits about 1.5 s and then runs.
    await writeFile(lock, JSON.stringify({ pid: process.pid, token: "x" }));
    const held = await stop("held", 20_000, 21_500);
    assert.ok(held.ms - held.durationMs >= 1_200, "it waited, and the wait is not in the check's own time");
    assert.equal(existsSync(lock), true, "another stop's lock is not removed");
  }));
