import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { connectionRoutes } from "../src/connections.js";
import { modelSettingsRoutes } from "../src/modelSettings.js";
import { startNotchedServer } from "../src/server.js";
import { call, makeHelpers, scratchProject, scratchWorld, type Scratch } from "./harness.js";

let world: Scratch;
let project: string;

before(() => {
  world = scratchWorld();
  project = scratchProject(world, "app");
});
after(() => world.restore());

type ConnectionsBody = { agents: Array<{ id: string; status: string }> };
const claudeStatus = (body: unknown) => (body as ConnectionsBody).agents.find((agent) => agent.id === "claude-code")!.status;

test("Connections: not connected, then connected after preview and confirmed apply, then disconnected", async () => {
  const helpers = makeHelpers(project, world.repo);
  const first = await call(connectionRoutes, helpers, "GET", "/api/connections");
  assert.equal(first.status, 200, first.raw);
  assert.equal(claudeStatus(first.body), "not-connected");
  assert.equal((first.body as ConnectionsBody).agents.find((agent) => agent.id === "codex")!.status, "not-supported");

  const preview = await call(connectionRoutes, helpers, "POST", "/api/connections/preview", { action: "connect" });
  assert.equal(preview.status, 200, preview.raw);
  const { token, changes } = preview.body as { token: string; changes: string[] };
  assert.ok(changes.some((line) => line.includes(join(world.claude, "settings.json"))), "the change names the scratch settings file");
  assert.equal(existsSync(join(world.claude, "settings.json")), false, "a preview writes nothing");

  const unconfirmed = await call(connectionRoutes, helpers, "POST", "/api/connections/apply", { token });
  assert.equal(unconfirmed.status, 400);

  const applied = await call(connectionRoutes, helpers, "POST", "/api/connections/apply", { token, confirm: true });
  assert.equal(applied.status, 200, applied.raw);
  assert.equal(claudeStatus((applied.body as { connections: unknown }).connections), "connected");
  assert.match(readFileSync(join(world.claude, "settings.json"), "utf8"), /notched-hook\.mjs.*--machine/);
  assert.ok(existsSync(join(world.home, "hook", "notched-hook.mjs")), "the built hook was copied into the scratch home");

  const reused = await call(connectionRoutes, helpers, "POST", "/api/connections/apply", { token, confirm: true });
  assert.equal(reused.status, 400, "a preview token works once");

  const unknown = await call(connectionRoutes, helpers, "POST", "/api/connections/preview", { action: "explode" });
  assert.equal(unknown.status, 400);

  const off = await call(connectionRoutes, helpers, "POST", "/api/connections/preview", { action: "disconnect" });
  const done = await call(connectionRoutes, helpers, "POST", "/api/connections/apply", { token: (off.body as { token: string }).token, confirm: true });
  assert.equal(done.status, 200, done.raw);
  assert.equal(claudeStatus((done.body as { connections: unknown }).connections), "not-connected");
});

test("Keys: saved to the scratch .env.local without ever echoing the value; removing keeps other lines", async () => {
  const helpers = makeHelpers(project, world.repo);
  const secret = "sk-test-not-a-real-key-123";
  writeFileSync(join(world.home, ".env.local"), "# my notes\nJEV_API_KEY=keep-me\n");
  const preview = await call(modelSettingsRoutes, helpers, "POST", "/api/settings/keys/preview", { name: "OPENAI_API_KEY", value: secret });
  assert.equal(preview.status, 200, preview.raw);
  assert.equal(preview.raw.includes(secret), false, "the preview never contains the value");
  const applied = await call(modelSettingsRoutes, helpers, "POST", "/api/settings/keys/apply", { token: (preview.body as { token: string }).token, confirm: true });
  assert.equal(applied.status, 200, applied.raw);
  assert.equal(applied.raw.includes(secret), false, "the saved response never contains the value");
  const file = readFileSync(join(world.home, ".env.local"), "utf8");
  assert.match(file, new RegExp(`^OPENAI_API_KEY=${secret}$`, "m"));
  assert.match(file, /^JEV_API_KEY=keep-me$/m);
  assert.match(file, /^# my notes$/m);

  const remove = await call(modelSettingsRoutes, helpers, "POST", "/api/settings/keys/preview", { name: "OPENAI_API_KEY", remove: true });
  await call(modelSettingsRoutes, helpers, "POST", "/api/settings/keys/apply", { token: (remove.body as { token: string }).token, confirm: true });
  const after = readFileSync(join(world.home, ".env.local"), "utf8");
  assert.equal(after.includes("OPENAI_API_KEY"), false);
  assert.match(after, /^JEV_API_KEY=keep-me$/m, "other lines are kept");

  const unknownName = await call(modelSettingsRoutes, helpers, "POST", "/api/settings/keys/preview", { name: "PATH", value: "x" });
  assert.equal(unknownName.status, 400, "only known provider settings can be written");
  const lineBreak = await call(modelSettingsRoutes, helpers, "POST", "/api/settings/keys/preview", { name: "OPENAI_API_KEY", value: "a\nEVIL=1" });
  assert.equal(lineBreak.status, 400);
});

test("Council and Supervisor settings: valid ones are saved to the scratch home; a bad provider is refused", async () => {
  const helpers = makeHelpers(project, world.repo);
  const council = JSON.parse(readFileSync("notched.council.json", "utf8"));
  const preview = await call(modelSettingsRoutes, helpers, "POST", "/api/settings/council/preview", { settings: council });
  assert.equal(preview.status, 200, preview.raw);
  const applied = await call(modelSettingsRoutes, helpers, "POST", "/api/settings/council/apply", { token: (preview.body as { token: string }).token, confirm: true });
  assert.equal(applied.status, 200, applied.raw);
  assert.ok(existsSync(join(world.home, "notched.council.json")));

  const bad = structuredClone(council);
  bad.members[0].provider = "nope";
  const refused = await call(modelSettingsRoutes, helpers, "POST", "/api/settings/council/preview", { settings: bad });
  assert.equal(refused.status, 400);
  const anyTriage = { ...council, schemaVersion: "notched.council/2", triage: { confidenceThreshold: 0.85, models: [{ provider: "openai", model: "gpt-5-mini" }, { provider: "openrouter", model: "vendor/model" }] } };
  const triagePreview = await call(modelSettingsRoutes, helpers, "POST", "/api/settings/council/preview", { settings: anyTriage });
  assert.equal(triagePreview.status, 200, `any provider can do the quick check: ${triagePreview.raw}`);

  const supervisor = JSON.parse(readFileSync("notched.supervisor.json", "utf8"));
  const svPreview = await call(modelSettingsRoutes, helpers, "POST", "/api/settings/supervisor/preview", { settings: supervisor });
  assert.equal(svPreview.status, 200, svPreview.raw);
  const svBad = await call(modelSettingsRoutes, helpers, "POST", "/api/settings/supervisor/preview", { settings: { ...supervisor, provider: "jev" } });
  assert.equal(svBad.status, 400, "Jev cannot review claims");
  const withKinds = await call(modelSettingsRoutes, helpers, "POST", "/api/settings/supervisor/preview", { settings: { ...supervisor, kinds: { strong: "vendor/large" } } });
  assert.equal(withKinds.status, 200, withKinds.raw);
  assert.match(withKinds.raw, /vendor\/large/, "the preview keeps the model set for a kind");
});

test("Council settings are not written from Desktop when the project has its own file", async () => {
  const own = scratchProject(world, "own-council");
  writeFileSync(join(own, "notched.council.json"), "{}\n");
  const council = JSON.parse(readFileSync("notched.council.json", "utf8"));
  const result = await call(modelSettingsRoutes, makeHelpers(own, world.repo), "POST", "/api/settings/council/preview", { settings: council });
  assert.equal(result.status, 409);
  assert.match((result.body as { error: string }).error, /its own notched\.council\.json/);
});

test("A Profile's own models: saved apart in the scratch home, shown as its own, and removed to go back to the defaults", async () => {
  const helpers = makeHelpers(project, world.repo);
  writeFileSync(join(world.home, "notched.council.json"), readFileSync("notched.council.json", "utf8"));
  writeFileSync(join(world.home, "notched.supervisor.json"), readFileSync("notched.supervisor.json", "utf8"));
  const machine = JSON.parse(readFileSync("notched.council.json", "utf8"));
  const members = machine.members.map((member: { id: string }) => (member.id === "judge" ? { ...member, provider: "openrouter", model: "vendor/judge-model" } : member));
  const file = join(world.home, "profile-settings", "core.json");

  const preview = await call(modelSettingsRoutes, helpers, "POST", "/api/profile-settings/preview", { profileId: "core", profileName: "Notched Core", council: { members }, supervisor: null });
  assert.equal(preview.status, 200, preview.raw);
  assert.ok((preview.body as { changes: string[] }).changes.some((line) => line.includes("vendor/judge-model")));
  assert.equal(existsSync(file), false, "a preview writes nothing");
  const applied = await call(modelSettingsRoutes, helpers, "POST", "/api/profile-settings/apply", { token: (preview.body as { token: string }).token, confirm: true });
  assert.equal(applied.status, 200, applied.raw);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { schemaVersion: "notched.profile-settings/1", council: { members } });

  type View = { council: { own: boolean; effective: { members: Array<{ id: string; model: string }> } }; supervisor: { own: boolean } };
  const view = (await call(modelSettingsRoutes, helpers, "GET", "/api/profile-settings?profileId=core")).body as View;
  assert.equal(view.council.own, true);
  assert.equal(view.council.effective.members.find((member) => member.id === "judge")!.model, "vendor/judge-model");
  assert.equal(view.supervisor.own, false);
  const other = (await call(modelSettingsRoutes, helpers, "GET", "/api/profile-settings?profileId=feature-acceptance-first")).body as View;
  assert.equal(other.council.own, false, "another Profile keeps the defaults");

  const bad = await call(modelSettingsRoutes, helpers, "POST", "/api/profile-settings/preview", { profileId: "core", council: { members: members.slice(0, 2) }, supervisor: null });
  assert.equal(bad.status, 400);
  const traversal = await call(modelSettingsRoutes, helpers, "POST", "/api/profile-settings/preview", { profileId: "../notched.council", council: null, supervisor: null });
  assert.equal(traversal.status, 400, "a Profile id never becomes another path");

  const reset = await call(modelSettingsRoutes, helpers, "POST", "/api/profile-settings/preview", { profileId: "core", council: null, supervisor: null });
  await call(modelSettingsRoutes, helpers, "POST", "/api/profile-settings/apply", { token: (reset.body as { token: string }).token, confirm: true });
  assert.equal(existsSync(file), false, "back to the defaults removes the file");
});

test("Models run on: own keys or Notched Hosted, switched for every Profile and for one, with the fix to show", async () => {
  const helpers = makeHelpers(project, world.repo);
  writeFileSync(join(world.home, "notched.council.json"), readFileSync("notched.council.json", "utf8"));
  writeFileSync(join(world.home, "notched.supervisor.json"), readFileSync("notched.supervisor.json", "utf8"));
  type Source = { source: string; label: string; fixes: Array<{ action: string; variables: string[] }> };
  const models = async () => (await call(modelSettingsRoutes, helpers, "GET", "/api/settings/models")).body as { modelSource: Source; hosted: { connected: boolean } };
  assert.equal((await models()).modelSource.source, "own");

  const bad = await call(modelSettingsRoutes, helpers, "POST", "/api/settings/model-source/preview", { target: "cloud" });
  assert.equal(bad.status, 400);
  const preview = await call(modelSettingsRoutes, helpers, "POST", "/api/settings/model-source/preview", { target: "hosted" });
  assert.equal(preview.status, 200, preview.raw);
  assert.deepEqual((preview.body as { fixes: Array<{ action: string }> }).fixes.map((fix) => fix.action), ["Connect account"]);
  assert.equal(existsSync(join(world.home, "notched.models-own.json")), false, "a preview writes nothing");
  const applied = await call(modelSettingsRoutes, helpers, "POST", "/api/settings/model-source/apply", { token: (preview.body as { token: string }).token, confirm: true });
  assert.equal(applied.status, 200, applied.raw);
  const hosted = await models();
  assert.equal(hosted.modelSource.source, "hosted");
  assert.equal(hosted.hosted.connected, false);
  assert.deepEqual(hosted.modelSource.fixes.map((fix) => fix.action), ["Connect account"], "the screen offers Connect account");
  assert.ok(existsSync(join(world.home, "notched.models-own.json")), "the own-key models are kept");
  const allowance = await call(modelSettingsRoutes, helpers, "GET", "/api/hosted/allowance");
  assert.equal((allowance.body as { state: string }).state, "not-connected", "nothing is asked of a server without an account");

  // One Profile back on own keys while the machine is on Hosted.
  const one = await call(modelSettingsRoutes, helpers, "POST", "/api/profile-settings/source/preview", { profileId: "core", profileName: "Notched Core", target: "own" });
  assert.equal(one.status, 200, one.raw);
  await call(modelSettingsRoutes, helpers, "POST", "/api/profile-settings/apply", { token: (one.body as { token: string }).token, confirm: true });
  const file = join(world.home, "profile-settings", "core.json");
  assert.equal(JSON.parse(readFileSync(file, "utf8")).supervisor.provider, "openrouter");
  const reset = await call(modelSettingsRoutes, helpers, "POST", "/api/profile-settings/source/preview", { profileId: "core", target: "default" });
  await call(modelSettingsRoutes, helpers, "POST", "/api/profile-settings/apply", { token: (reset.body as { token: string }).token, confirm: true });
  assert.equal(existsSync(file), false, "the same as every Profile removes the file");

  const back = await call(modelSettingsRoutes, helpers, "POST", "/api/settings/model-source/preview", { target: "own" });
  await call(modelSettingsRoutes, helpers, "POST", "/api/settings/model-source/apply", { token: (back.body as { token: string }).token, confirm: true });
  assert.deepEqual(JSON.parse(readFileSync(join(world.home, "notched.council.json"), "utf8")), JSON.parse(readFileSync("notched.council.json", "utf8")), "back to exactly the models before");
  assert.equal((await models()).modelSource.source, "own");

  const own = scratchProject(world, "own-source");
  writeFileSync(join(own, "notched.council.json"), "{}\n");
  const refused = await call(modelSettingsRoutes, makeHelpers(own, world.repo), "POST", "/api/settings/model-source/preview", { target: "hosted" });
  assert.equal(refused.status, 409, "a project's own settings file decides there");
});

function post(port: number, path: string, body: unknown): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = request({ host: "127.0.0.1", port, path, method: "POST", headers: { "content-type": "application/json", origin: `http://127.0.0.1:${port}`, "content-length": Buffer.byteLength(data) } }, (res) => {
      let text = "";
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : null }));
    });
    req.on("error", reject);
    req.end(data);
  });
}

test("Edition choice over HTTP: preview, confirm, written only to the scratch home", async () => {
  const server = await startNotchedServer({ port: 0 });
  try {
    const selection = { profileId: "core", version: "1.0", intensityId: "light" };
    const preview = await post(server.port, "/api/edition/preview", { scope: "every", selection });
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    const refused = await post(server.port, "/api/edition/apply", { token: preview.body.token });
    assert.equal(refused.status, 400, "no write without confirm");
    const applied = await post(server.port, "/api/edition/apply", { token: preview.body.token, confirm: true });
    assert.equal(applied.status, 200, JSON.stringify(applied.body));
    assert.match(readFileSync(join(world.home, "notched.profile.json"), "utf8"), /"intensityId": "light"/);
    const crossOrigin = await new Promise<number>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port: server.port, path: "/api/edition/preview", method: "POST", headers: { "content-type": "application/json", origin: "http://evil.example" } }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
      req.on("error", reject);
      req.end(JSON.stringify({ scope: "every", selection }));
    });
    assert.equal(crossOrigin, 403, "writes from another origin are refused");
  } finally {
    await server.close();
  }
});

test("Connections warns about the keys the settings in use need, and only those", async () => {
  const { missingProviderKeys } = await import("../src/connections.js");
  const dir = scratchProject(world, "keys-project");
  const council = JSON.parse(readFileSync("notched.council.json", "utf8"));
  council.members = council.members.map((member: { provider: string; model: string }) => ({ ...member, provider: "openai", model: "gpt-5-mini" }));
  writeFileSync(join(dir, "notched.council.json"), JSON.stringify(council));
  const supervisor = JSON.parse(readFileSync("notched.supervisor.json", "utf8"));
  writeFileSync(join(dir, "notched.supervisor.json"), JSON.stringify({ ...supervisor, provider: "openrouter" }));
  const saved = { OPENAI_API_KEY: process.env.OPENAI_API_KEY, OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY };
  delete process.env.OPENAI_API_KEY;
  delete process.env.OPENROUTER_API_KEY;
  try {
    const none = await missingProviderKeys(dir);
    assert.deepEqual(none.map((item) => [item.provider, item.variable, item.usedBy]), [["OpenAI", "OPENAI_API_KEY", ["Council"]], ["OpenRouter", "OPENROUTER_API_KEY", ["Supervisor"]]]);
    writeFileSync(join(dir, ".env.local"), "OPENAI_API_KEY=test-value-not-a-real-key\n");
    assert.deepEqual((await missingProviderKeys(dir)).map((item) => item.provider), ["OpenRouter"]);
  } finally {
    for (const [name, value] of Object.entries(saved)) if (value !== undefined) process.env[name] = value;
  }
});

test("Connections: Claude Code carries this project's recent hook crashes (count and latest), zero when there are none", async () => {
  const crashProject = scratchProject(world, "crashy");
  const helpers = makeHelpers(crashProject, world.repo);
  type Crashes = { count: number; days: number; latestAt: string | null; latestError: string | null };
  const crashesOf = (body: unknown) => ((body as { agents: Array<{ id: string; crashes?: Crashes }> }).agents.find((agent) => agent.id === "claude-code")!.crashes);
  assert.deepEqual(crashesOf((await call(connectionRoutes, helpers, "GET", "/api/connections")).body), { count: 0, days: 7, latestAt: null, latestError: null });

  const { recordHookCrash } = await import("@notched/adapter-claude-code");
  const stateDir = join(crashProject, ".notched", "claude-code");
  await recordHookCrash(stateDir, { error: new Error("first"), stage: "hook", now: new Date(Date.now() - 3600_000) });
  await recordHookCrash(stateDir, { error: new TypeError("gate is not a function"), stage: "stop-gate", event: "Stop" });
  const crashes = crashesOf((await call(connectionRoutes, helpers, "GET", "/api/connections")).body)!;
  assert.equal(crashes.count, 2);
  assert.equal(crashes.latestError, "TypeError: gate is not a function");
  assert.ok(crashes.latestAt);
});

test("Connections and Settings: a plugin-only machine is connected through the plugin, with its keys found there", async () => {
  const { missingProviderKeys, PLUGIN_ALREADY_CONNECTED } = await import("../src/connections.js");
  const pluginProject = scratchProject(world, "plugin-only");
  const helpers = makeHelpers(pluginProject, world.repo);
  const stateFile = join(world.home, "notched.plugin.json");
  const writeState = (seenAt: string) => writeFileSync(stateFile, JSON.stringify({ schema: "notched.plugin/1", seenAt, keyInPluginSettings: true, pluginSettings: ["OPENROUTER_API_KEY", "OPENAI_API_KEY"], autoModels: true, pluginRoot: world.repo }));
  const council = JSON.parse(readFileSync("notched.council.json", "utf8"));
  council.members = council.members.map((member: { provider: string; model: string }) => ({ ...member, provider: "openai", model: "gpt-6-luna" }));
  writeFileSync(join(pluginProject, "notched.council.json"), JSON.stringify(council));
  const supervisor = JSON.parse(readFileSync("notched.supervisor.json", "utf8"));
  writeFileSync(join(pluginProject, "notched.supervisor.json"), JSON.stringify({ ...supervisor, provider: "openrouter" }));
  const saved = { OPENAI_API_KEY: process.env.OPENAI_API_KEY, OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY };
  delete process.env.OPENAI_API_KEY;
  delete process.env.OPENROUTER_API_KEY;
  try {
    writeState(new Date().toISOString());
    const connections = await call(connectionRoutes, helpers, "GET", "/api/connections");
    assert.equal(connections.status, 200, connections.raw);
    assert.equal(claudeStatus(connections.body), "plugin", "connected through the plugin, so no Connect button");
    assert.equal((connections.body as { keys: { openrouter: string } }).keys.openrouter, "plugin");
    assert.deepEqual((connections.body as { missingKeys: unknown[] }).missingKeys, [], "keys the plugin holds are not reported missing");
    assert.deepEqual(await missingProviderKeys(pluginProject), [{ provider: "OpenAI", variable: "OPENAI_API_KEY", usedBy: ["Council"] }, { provider: "OpenRouter", variable: "OPENROUTER_API_KEY", usedBy: ["Supervisor"] }], "without the plugin's record they are missing");

    const preview = await call(connectionRoutes, helpers, "POST", "/api/connections/preview", { action: "connect" });
    assert.ok((preview.body as { changes: string[] }).changes.includes(PLUGIN_ALREADY_CONNECTED), "connecting as well warns that the plugin would step aside");

    const models = await call(modelSettingsRoutes, helpers, "GET", "/api/settings/models");
    type Models = { providers: Array<{ id: string; variables: Array<{ name: string; source: string; where: string }> }> };
    const variable = (id: string, name: string) => (models.body as Models).providers.find((provider) => provider.id === id)!.variables.find((item) => item.name === name)!;
    assert.equal(variable("openai", "OPENAI_API_KEY").source, "plugin");
    assert.match(variable("openai", "OPENAI_API_KEY").where, /plugin's settings in Claude Code/);
    assert.equal(variable("anthropic", "ANTHROPIC_API_KEY").source, "missing");
    const keyPreview = await call(modelSettingsRoutes, helpers, "POST", "/api/settings/keys/preview", { name: "OPENAI_API_KEY", value: "sk-test-not-real" });
    assert.ok((keyPreview.body as { changes: string[] }).changes.some((line) => line.includes("Claude Code sessions use that one")), "saving a key the plugin also holds says which one Claude Code uses");

    writeState(new Date(Date.now() - 30 * 24 * 60 * 60_000).toISOString());
    assert.equal(claudeStatus((await call(connectionRoutes, helpers, "GET", "/api/connections")).body), "not-connected", "a plugin not seen for weeks no longer counts");
  } finally {
    rmSync(stateFile, { force: true });
    for (const [name, value] of Object.entries(saved)) if (value !== undefined) process.env[name] = value;
  }
});
