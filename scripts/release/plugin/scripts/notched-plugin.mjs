#!/usr/bin/env node
// The Notched plugin's /notched command: status (default), switch the edition, or open the dashboard (Notched
// Desktop's screens, served on 127.0.0.1 and opened in the browser). Runs the plugin's own bundled `notched` command.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "apps", "cli", "dist", "notched.mjs");
const home = process.env.NOTCHED_HOME?.trim() ? resolve(process.env.NOTCHED_HOME) : join(homedir(), ".notched");
const dashboardFile = join(home, "dashboard.json");
const DASHBOARD_LIFETIME_MS = 3 * 60 * 60_000;
const action = (process.argv[2] ?? "status").trim().toLowerCase() || "status";

if (action === "status") runCli(["status", "--plugin"]);
else if (action === "light" || action === "standard" || action === "strict") runCli(["use", "--edition", action, "--yes"]);
else if (action === "open") await openDashboard();
else if (action === "--serve") await serve();
else {
  process.stdout.write("Use: /notched [status | light | standard | strict | open]\n");
  process.exitCode = 1;
}

function runCli(args) {
  const result = spawnSync(process.execPath, [cli, ...args], { stdio: "inherit" });
  process.exitCode = result.status ?? 1;
}

/** Reuses a dashboard that is still running; otherwise starts one in the background, then opens the browser. */
async function openDashboard() {
  let origin = await runningDashboard();
  if (!origin) {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "--serve"], { detached: true, stdio: "ignore", windowsHide: true, cwd: process.cwd() });
    child.unref();
    for (let attempt = 0; attempt < 50 && !origin; attempt += 1) {
      await new Promise((done) => setTimeout(done, 200));
      origin = await runningDashboard(child.pid);
    }
  }
  if (!origin) {
    process.stdout.write("The Notched dashboard did not start. Run `/notched status` to check the setup.\n");
    process.exitCode = 1;
    return;
  }
  openBrowser(origin);
  process.stdout.write(`Notched dashboard: ${origin} (opened in your browser; only this machine can reach it, and it stops by itself after 3 hours)\n`);
}

async function runningDashboard(expectedPid) {
  try {
    const state = JSON.parse(readFileSync(dashboardFile, "utf8"));
    if (expectedPid !== undefined && state.pid !== expectedPid) return undefined;
    process.kill(state.pid, 0);
    const response = await fetch(state.origin, { signal: AbortSignal.timeout(1500) });
    return response.ok ? state.origin : undefined;
  } catch {
    return undefined;
  }
}

async function serve() {
  const { startNotchedServer } = await import(pathToFileURL(join(root, "apps", "desktop", "dist", "server.mjs")).href);
  const handle = await startNotchedServer({ port: 0, quiet: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(dashboardFile, `${JSON.stringify({ pid: process.pid, origin: handle.origin, startedAt: new Date().toISOString() })}\n`);
  setTimeout(() => process.exit(0), DASHBOARD_LIFETIME_MS).unref?.();
  // Keep running until the timer ends it.
  setInterval(() => {}, 60_000);
}

function openBrowser(url) {
  const options = { detached: true, stdio: "ignore", windowsHide: true };
  const child = process.platform === "win32"
    ? spawn("cmd", ["/c", "start", "", url], options)
    : spawn(process.platform === "darwin" ? "open" : "xdg-open", [url], options);
  child.on("error", () => process.stdout.write(`Open ${url} in your browser.\n`));
  child.unref();
}
