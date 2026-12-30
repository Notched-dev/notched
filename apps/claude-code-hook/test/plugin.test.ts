// Notched as a Claude Code plugin: the key from the plugin's settings, first-use defaults, stepping aside where
// `notched install` is also present, and the plugin's hooks matching the installed ones.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { ensurePluginDefaults, notchedHooks, PLUGIN_DUPLICATE_MESSAGE, PLUGIN_OPTIONS, PLUGIN_SWITCHES, pluginSwitch, readPluginState, usePluginKeys } from "@notched/adapter-claude-code";
import { PROVIDERS } from "@notched/models";
import { pluginStepsAside } from "../src/machine.js";

const REPO = resolve(import.meta.dirname, "..", "..", "..");

function scratch(): { dir: string; environment: NodeJS.ProcessEnv; project: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "notched-plugin-"));
  const project = join(dir, "project");
  mkdirSync(project, { recursive: true });
  mkdirSync(join(dir, "claude"), { recursive: true });
  const environment: NodeJS.ProcessEnv = { PATH: process.env.PATH, NOTCHED_HOME: join(dir, "home"), CLAUDE_CONFIG_DIR: join(dir, "claude"), CLAUDE_PLUGIN_ROOT: REPO };
  return { dir, environment, project, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
const event = (name: string, cwd: string) => JSON.stringify({ session_id: "p", hook_event_name: name, cwd });

test("every key or address in the plugin's settings fills its variable, only when unset, and never overrides one", () => {
  const environment: NodeJS.ProcessEnv = { CLAUDE_PLUGIN_OPTION_OPENROUTER_API_KEY: " from-plugin ", CLAUDE_PLUGIN_OPTION_ANTHROPIC_API_KEY: "a", CLAUDE_PLUGIN_OPTION_CUSTOM_BASE_URL: "http://localhost:11434/v1" };
  assert.deepEqual(usePluginKeys(environment), ["OPENROUTER_API_KEY", "ANTHROPIC_API_KEY", "NOTCHED_CUSTOM_BASE_URL"]);
  assert.equal(environment.OPENROUTER_API_KEY, "from-plugin");
  assert.equal(environment.ANTHROPIC_API_KEY, "a");
  assert.equal(environment.NOTCHED_CUSTOM_BASE_URL, "http://localhost:11434/v1");
  const already: NodeJS.ProcessEnv = { CLAUDE_PLUGIN_OPTION_OPENROUTER_API_KEY: "from-plugin", OPENROUTER_API_KEY: "own" };
  usePluginKeys(already);
  assert.equal(already.OPENROUTER_API_KEY, "own");
  assert.deepEqual(usePluginKeys({ CLAUDE_PLUGIN_OPTION_OPENROUTER_API_KEY: "  " }), []);
});

test("the plugin's settings dialog has a field for every provider in the registry (Jev's address has its default), each filling that provider's variable", async () => {
  const { PLUGIN_OPTIONS: dialog, pluginUserConfig } = await import(pathToFileURL(join(REPO, "scripts", "release", "plugin", "options.mjs")).href) as { PLUGIN_OPTIONS: Record<string, { variable: string; sensitive: boolean }>; pluginUserConfig: () => Record<string, Record<string, unknown>> };
  assert.deepEqual(Object.fromEntries(Object.entries(dialog).map(([key, option]) => [key, option.variable])), PLUGIN_OPTIONS);
  const variables = new Set(Object.values(PLUGIN_OPTIONS) as string[]);
  for (const info of Object.values(PROVIDERS)) for (const name of [info.keyVariable, ...info.extraVariables]) if (name !== "JEV_BASE_URL") assert.ok(variables.has(name), `${name} has a field`);
  for (const [key, option] of Object.entries(pluginUserConfig())) {
    if (option.type === "boolean") {
      assert.deepEqual(Object.keys(option).sort(), ["default", "description", "title", "type"], `${key}: only keys Claude Code accepts`);
      assert.ok(key in PLUGIN_SWITCHES, `${key} is read by the hook`);
      continue;
    }
    assert.deepEqual(Object.keys(option).sort(), ["description", "sensitive", "title", "type"], `${key}: only keys Claude Code accepts`);
    assert.equal(option.sensitive, !key.endsWith("_url"), `${key}: keys are sensitive`);
  }
  assert.equal(pluginSwitch("auto_models", true, {}), true);
  assert.equal(pluginSwitch("auto_models", true, { CLAUDE_PLUGIN_OPTION_AUTO_MODELS: "false" }), false);
});

test("first use sets up Light without a key and Standard with one, and keeps what is already there", async () => {
  const { dir, environment, cleanup } = scratch();
  try {
    const created = await ensurePluginDefaults({ pluginRoot: REPO, hasKey: false, environment });
    assert.equal(created.length, 3);
    assert.match(readFileSync(join(dir, "home", "notched.profile.json"), "utf8"), /"intensityId": "light"/);
    assert.deepEqual(await ensurePluginDefaults({ pluginRoot: REPO, hasKey: true, environment }), [], "nothing replaced");
    rmSync(join(dir, "home", "notched.profile.json"));
    await ensurePluginDefaults({ pluginRoot: REPO, hasKey: true, environment });
    assert.match(readFileSync(join(dir, "home", "notched.profile.json"), "utf8"), /"intensityId": "standard"/);
  } finally {
    cleanup();
  }
});

test("as a plugin alone, the hook sets up defaults and records whether the plugin holds a key, never the key", async () => {
  const { dir, environment, project, cleanup } = scratch();
  try {
    environment.CLAUDE_PLUGIN_OPTION_OPENROUTER_API_KEY = "dummy-plugin-key";
    const said: string[] = [];
    assert.equal(await pluginStepsAside(event("SessionStart", project), (json) => said.push(json), environment), false);
    assert.equal(said.length, 1, "only the first session's hello");
    const state = await readPluginState(environment);
    assert.equal(state?.keyInPluginSettings, true);
    assert.deepEqual(state?.pluginSettings, ["OPENROUTER_API_KEY"]);
    assert.doesNotMatch(readFileSync(join(dir, "home", "notched.plugin.json"), "utf8"), /dummy-plugin-key/);
    assert.match(readFileSync(join(dir, "home", "notched.profile.json"), "utf8"), /"intensityId": "standard"/, "a key: Standard");
  } finally {
    cleanup();
  }
});

test("with `notched install` also present, the plugin steps aside and says so once, at the session's start", async () => {
  const { dir, environment, project, cleanup } = scratch();
  try {
    writeFileSync(join(dir, "claude", "settings.json"), JSON.stringify({ hooks: notchedHooks("/home/me/.notched/hook/notched-hook.mjs") }));
    const said: string[] = [];
    assert.equal(await pluginStepsAside(event("SessionStart", project), (json) => said.push(json), environment), true);
    assert.equal(await pluginStepsAside(event("UserPromptSubmit", project), (json) => said.push(json), environment), true);
    assert.equal(said.length, 1);
    assert.equal((JSON.parse(said[0]!) as { systemMessage: string }).systemMessage, PLUGIN_DUPLICATE_MESSAGE);
  } finally {
    cleanup();
  }
});

test("the plugin registers the same events, matchers and timeouts as `notched install`", async () => {
  const { pluginHooks } = (await import(pathToFileURL(join(REPO, "scripts", "release", "plugin", "hooks.mjs")).href)) as { pluginHooks: () => Record<string, Array<{ matcher?: string; hooks: Array<{ command: string; timeout: number }> }>> };
  const shape = (hooks: Record<string, unknown[]>) => Object.fromEntries(Object.entries(hooks).map(([name, entries]) => [name, (entries as Array<{ matcher?: string; hooks: Array<{ command: string; timeout: number }> }>).map((entry) => ({ matcher: entry.matcher, timeouts: entry.hooks.map((hook) => hook.timeout), protects: entry.hooks.map((hook) => hook.command.includes("--protect")) }))]));
  const plugin = pluginHooks();
  assert.deepEqual(shape(plugin), shape(notchedHooks()));
  for (const entries of Object.values(plugin)) for (const entry of entries) for (const hook of entry.hooks) assert.match(hook.command, /--plugin/);
});

test("first use with only an Anthropic key: Notched picks Anthropic models and Standard; with choosing off, the shipped OpenRouter settings and Light", async () => {
  {
    const { dir, environment, project, cleanup } = scratch();
    try {
      environment.CLAUDE_PLUGIN_OPTION_ANTHROPIC_API_KEY = "dummy-anthropic";
      await pluginStepsAside(event("SessionStart", project), () => {}, environment);
      assert.match(readFileSync(join(dir, "home", "notched.profile.json"), "utf8"), /"intensityId": "standard"/);
      assert.equal(JSON.parse(readFileSync(join(dir, "home", "notched.supervisor.json"), "utf8")).provider, "anthropic");
      assert.deepEqual((await readPluginState(environment))?.pluginSettings, ["ANTHROPIC_API_KEY"]);
      assert.equal((await readPluginState(environment))?.autoModels, true);
    } finally {
      cleanup();
    }
  }
  {
    const { dir, environment, project, cleanup } = scratch();
    try {
      environment.CLAUDE_PLUGIN_OPTION_ANTHROPIC_API_KEY = "dummy-anthropic";
      environment.CLAUDE_PLUGIN_OPTION_AUTO_MODELS = "false";
      await pluginStepsAside(event("SessionStart", project), () => {}, environment);
      assert.match(readFileSync(join(dir, "home", "notched.profile.json"), "utf8"), /"intensityId": "light"/, "shipped settings use OpenRouter");
      assert.equal(readFileSync(join(dir, "home", "notched.council.json"), "utf8"), readFileSync(join(REPO, "notched.council.json"), "utf8"));
      assert.equal((await readPluginState(environment))?.autoModels, false);
    } finally {
      cleanup();
    }
  }
});

test("every plugin build but a release has its own version, so Claude Code's /plugin update picks it up", async () => {
  type Facts = { base: string; commit?: string; clean: boolean; tagged: boolean; now?: Date };
  const { pluginVersion } = await import(pathToFileURL(join(REPO, "scripts", "release", "plugin", "version.mjs")).href) as { pluginVersion: (facts: Facts) => string };
  const now = new Date("2026-12-08T15:30:45Z");
  assert.equal(pluginVersion({ base: "0.1.0", commit: "f1e7e9b0123", clean: true, tagged: true, now }), "0.1.0", "a release keeps the package version");
  assert.equal(pluginVersion({ base: "0.1.0", commit: "f1e7e9b0123", clean: true, tagged: false, now }), "0.1.0-dev.202612081530.f1e7e9b");
  assert.equal(pluginVersion({ base: "0.1.0", commit: "f1e7e9b0123", clean: false, tagged: true, now }), "0.1.0-dev.202612081530.f1e7e9b", "uncommitted changes are not a release");
  assert.notEqual(pluginVersion({ base: "0.1.0", commit: "f1e7e9b0123", clean: false, tagged: false, now: new Date("2026-12-08T15:31:00Z") }), pluginVersion({ base: "0.1.0", commit: "f1e7e9b0123", clean: false, tagged: false, now }), "two builds a minute apart differ");
  assert.equal(pluginVersion({ base: "0.1.0", clean: false, tagged: false, now }), "0.1.0-dev.202612081530", "outside git");
});

test("the plugin's first session says once that Notched is on and what it runs here, and says so when there is nothing to run", async () => {
  const hello = async (files: Record<string, string>) => {
    const { environment, project, cleanup } = scratch();
    try {
      for (const [name, text] of Object.entries(files)) writeFileSync(join(project, name), text);
      const said: string[] = [];
      const say = (json: string) => said.push((JSON.parse(json) as { systemMessage: string }).systemMessage);
      await pluginStepsAside(event("UserPromptSubmit", project), say, environment);
      assert.deepEqual(said, [], "a prompt that comes first does not use it up");
      for (let session = 0; session < 3; session += 1) await pluginStepsAside(event("SessionStart", project), say, environment);
      // A changed plugin setting rewrites the plugin's record; the hello stays said.
      environment.CLAUDE_PLUGIN_OPTION_GEMINI_API_KEY = "dummy";
      await pluginStepsAside(event("SessionStart", project), say, environment);
      assert.equal(said.length, 1);
      return said[0]!;
    } finally {
      cleanup();
    }
  };
  assert.match(await hello({ "package.json": JSON.stringify({ scripts: { test: "node --test" } }) }), /^Notched is on\. When Claude says it is done here, Notched first runs npm run test\. If that fails, Claude goes back to work\./);
  assert.match(await hello({}), /It found none in this project, so there is nothing to check here yet/);
  assert.match(await hello({ "notched.config.json": "{ broken" }), /notched\.config\.json cannot be read/);
});
