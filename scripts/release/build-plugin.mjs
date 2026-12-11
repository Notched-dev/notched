// Builds Notched as a Claude Code plugin, inside a one-plugin marketplace (docs/plugin.md).
//
//   node scripts/release/build-plugin.mjs [--out <folder>] [--version <x>]     default: dist/plugin
//
// The version is the package version only for a release (a clean, tagged checkout); see plugin/version.mjs.
//
// The plugin folder is a release folder without the Electron app (scripts/release/build.mjs --desktop skip), so the
// bundled `notched` command, the hook and Desktop's server all find each other as they do in a release. On top come
// the plugin's own files: its manifest (with an optional key field per model provider), hooks/hooks.json (the same hooks as
// `notched install`, with --plugin), the /notched command, and Desktop's server bundle and screens for /notched open.
//
// Test it:  claude --plugin-dir dist/plugin/notched
// Install:  /plugin marketplace add <folder or repository>   then   /plugin install notched@notched
import { execFileSync } from "node:child_process";
import { cp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { pluginHooks } from "./plugin/hooks.mjs";
import { pluginUserConfig } from "./plugin/options.mjs";
import { pluginVersionFromGit } from "./plugin/version.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const args = process.argv.slice(2);
const outIndex = args.indexOf("--out");
const out = resolve(outIndex >= 0 && args[outIndex + 1] ? args[outIndex + 1] : join(root, "dist", "plugin"));
const plugin = join(out, "notched");
const versionIndex = args.indexOf("--version");
// Every build but a release gets its own version, or Claude Code would keep serving the copy it already has.
const wantedVersion = versionIndex >= 0 && args[versionIndex + 1] ? args[versionIndex + 1] : pluginVersionFromGit(root, JSON.parse(await readFile(join(root, "package.json"), "utf8")).version);
const templates = join(root, "scripts", "release", "plugin");
const MARKETPLACE = join(".claude-plugin", "marketplace.json");

if (out === root) throw new Error("Refusing to build the plugin over the repository itself.");
if (existsSync(out)) {
  const entries = await readdir(out);
  if (entries.length > 0 && !existsSync(join(out, MARKETPLACE))) throw new Error(`${out} has files but is not a plugin build; refusing to delete it. Pass a new --out.`);
  await rm(out, { recursive: true, force: true });
}

// 1. The release folder (command, hook, default settings), without the Electron app.
execFileSync(process.execPath, [join(root, "scripts", "release", "build.mjs"), "--out", plugin, "--desktop", "skip", "--launchers", "skip", "--version", wantedVersion], { stdio: "inherit", cwd: root });
const version = (await readFile(join(plugin, "VERSION"), "utf8")).trim();

// 2. Desktop's server and screens, for /notched open.
execFileSync(process.execPath, [join(root, "apps", "desktop", "scripts", "build-server.mjs")], { stdio: "inherit", cwd: join(root, "apps", "desktop") });
await cp(join(root, "apps", "desktop", "dist"), join(plugin, "apps", "desktop", "dist"), { recursive: true });
await cp(join(root, "apps", "desktop", "public"), join(plugin, "apps", "desktop", "public"), { recursive: true });

// 3. The plugin's own files.
// Not in bin/: Claude Code would put that folder on the agent's PATH, and claude.ai's plugin directory refuses a plugin with
// files there. The commands and hooks run these by path.
await cp(join(templates, "scripts"), join(plugin, "scripts"), { recursive: true });
await cp(join(templates, "commands"), join(plugin, "commands"), { recursive: true });
await cp(join(root, "LICENSE"), join(plugin, "LICENSE"));
// The listing icon for the Claude plugin directory (drawn by scripts/release/icons/make-icons.py).
await mkdir(join(plugin, ".claude-plugin"), { recursive: true });
await cp(join(root, "scripts", "release", "icons", "plugin-icon.png"), join(plugin, ".claude-plugin", "icon.png"));
await writeJson(join(plugin, ".claude-plugin", "plugin.json"), {
  name: "notched",
  version,
  description: "Plans, watches and checks your coding agent's work: the project's own checks before it may say it is done (Light, no key needed), and with a model key (OpenRouter, Anthropic, OpenAI, Gemini or your own) a Council that plans and a Supervisor that watches (Standard, Strict).",
  author: { name: "Notched" },
  license: "Apache-2.0",
  userConfig: pluginUserConfig(),
});
await writeJson(join(plugin, "hooks", "hooks.json"), { description: "Notched: a run per prompt, Supervisor on tool calls, the Stop gate, receipts. Steps aside where Notched is also installed with `notched install`.", hooks: pluginHooks() });
await writeJson(join(out, MARKETPLACE), {
  name: "notched",
  description: "Notched for Claude Code: plans, watches and checks your coding agent's work.",
  owner: { name: "Notched" },
  plugins: [{ name: "notched", source: "./notched", description: "Plans, watches and checks your coding agent's work." }],
});
process.stdout.write(`[plugin] version ${version} in ${plugin}\n[plugin] try it: claude --plugin-dir "${plugin}"\n`);

async function writeJson(path, value) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}
