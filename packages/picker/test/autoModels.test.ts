import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { validateCouncilConfig } from "@notched/council";
import { validateSupervisorConfig } from "@notched/supervisor";
import { applyAutoModels, autoModelsState } from "../src/autoModels.js";

const REPO = resolve(import.meta.dirname, "..", "..", "..");

function scratch(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), "notched-auto-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const project = join(root, "project");
  mkdirSync(home);
  mkdirSync(project);
  return { home, project, env: (keys: Record<string, string> = {}): NodeJS.ProcessEnv => ({ NOTCHED_HOME: home, ...keys }) };
}
const read = (home: string, name: string) => JSON.parse(readFileSync(join(home, name), "utf8"));

test("models follow the key that is there: Anthropic alone gives Anthropic models, valid for Council and Supervisor", async (t) => {
  const s = scratch(t);
  assert.deepEqual(await applyAutoModels({ environment: s.env({ ANTHROPIC_API_KEY: "a" }), projectRoot: s.project, templateRoot: REPO }), { state: "written", provider: "anthropic" });
  const council = read(s.home, "notched.council.json");
  assert.ok(validateCouncilConfig(council).config, validateCouncilConfig(council).errors.join(" "));
  assert.deepEqual(council.members.map((m: { provider: string; model: string }) => `${m.provider}/${m.model}`), ["anthropic/claude-haiku-5-5", "anthropic/claude-haiku-5-5", "anthropic/claude-haiku-5-5"]);
  assert.deepEqual(council.triage.models, [{ provider: "anthropic", model: "claude-haiku-5-5" }]);
  const supervisor = read(s.home, "notched.supervisor.json");
  assert.ok(validateSupervisorConfig(supervisor).config);
  assert.equal(supervisor.provider, "anthropic");
  assert.deepEqual(supervisor.budgets, read(REPO, "notched.supervisor.json").budgets, "the shipped budgets");
  assert.deepEqual(await autoModelsState(s.env()), { state: "auto", provider: "anthropic", model: "claude-haiku-5-5", jev: false });
  assert.doesNotMatch(readFileSync(join(s.home, "notched.models-auto.json"), "utf8"), /"a"/, "no key in the record");
});

test("while the files are as Notched wrote them, they follow new keys; nothing changes when the keys do not", async (t) => {
  const s = scratch(t);
  assert.equal((await applyAutoModels({ environment: s.env(), templateRoot: REPO })).provider, "openrouter", "no key: the OpenRouter settings");
  assert.equal((await applyAutoModels({ environment: s.env({ OPENAI_API_KEY: "o" }) })).provider, "openai");
  assert.equal(read(s.home, "notched.supervisor.json").model, "gpt-6-luna");
  assert.deepEqual(await applyAutoModels({ environment: s.env({ OPENAI_API_KEY: "o" }) }), { state: "kept", provider: "openai" });
  await applyAutoModels({ environment: s.env({ OPENAI_API_KEY: "o", OPENROUTER_API_KEY: "r", JEV_API_KEY: "j" }) });
  const council = read(s.home, "notched.council.json");
  assert.deepEqual(council.triage.jev, { model: "jev-latest" }, "Jev first, in the original form");
  assert.equal(council.triage.openrouter.model, "google/gemini-3.1-flash-lite");
  assert.ok(validateCouncilConfig(council).config);
});

test("once the user edits either file, both are theirs and are never changed again", async (t) => {
  const s = scratch(t);
  await applyAutoModels({ environment: s.env({ ANTHROPIC_API_KEY: "a" }) });
  const own = read(s.home, "notched.council.json");
  own.members[0].model = "claude-sonnet-5-5";
  writeFileSync(join(s.home, "notched.council.json"), JSON.stringify(own));
  const before = readFileSync(join(s.home, "notched.supervisor.json"), "utf8");
  assert.deepEqual(await applyAutoModels({ environment: s.env({ OPENROUTER_API_KEY: "r" }) }), { state: "own" });
  assert.equal(read(s.home, "notched.council.json").members[0].model, "claude-sonnet-5-5");
  assert.equal(readFileSync(join(s.home, "notched.supervisor.json"), "utf8"), before);
  assert.deepEqual(await autoModelsState(s.env()), { state: "own" });
});

test("settings Notched did not write (by hand or `notched install`) are never touched, even one file alone", async (t) => {
  const s = scratch(t);
  writeFileSync(join(s.home, "notched.supervisor.json"), "{\"mine\":true}");
  assert.deepEqual(await applyAutoModels({ environment: s.env({ ANTHROPIC_API_KEY: "a" }) }), { state: "own" });
  assert.equal(existsSync(join(s.home, "notched.council.json")), false);
  assert.equal(readFileSync(join(s.home, "notched.supervisor.json"), "utf8"), "{\"mine\":true}");
  assert.equal(existsSync(join(s.home, "notched.models-auto.json")), false);
});

test("a Notched token alone gives Hosted kinds (judge strong, others balanced, triage fast); an own key still wins", async (t) => {
  const s = scratch(t);
  const hosted = { NOTCHED_HOSTED_TOKEN: "ntch_x", NOTCHED_HOSTED_URL: "https://api.example.test/v1" };
  assert.deepEqual(await applyAutoModels({ environment: s.env(hosted), projectRoot: s.project, templateRoot: REPO }), { state: "written", provider: "hosted" });
  const council = read(s.home, "notched.council.json");
  assert.ok(validateCouncilConfig(council).config, validateCouncilConfig(council).errors.join(" "));
  assert.deepEqual(council.members.map((m: { id: string; model: string }) => `${m.id}:${m.model}`), ["judge:strong", "pragmatist:balanced", "visionary:balanced"]);
  assert.deepEqual(council.triage.models, [{ provider: "hosted", model: "fast" }]);
  const supervisor = read(s.home, "notched.supervisor.json");
  assert.ok(validateSupervisorConfig(supervisor).config, validateSupervisorConfig(supervisor).errors.join(" "));
  assert.deepEqual([supervisor.provider, supervisor.model, supervisor.kinds], ["hosted", "balanced", { strong: "strong", balanced: "balanced", fast: "fast" }]);
  assert.doesNotMatch(readFileSync(join(s.home, "notched.models-auto.json"), "utf8"), /ntch_x/, "no token in the record");
  assert.equal((await applyAutoModels({ environment: s.env({ ...hosted, ANTHROPIC_API_KEY: "a" }) })).provider, "anthropic", "an own key wins");
});

test("Supervisor on Hosted must name kinds, not models", () => {
  const base = read(REPO, "notched.supervisor.json");
  assert.match(validateSupervisorConfig({ ...base, provider: "hosted", model: "vendor/model" }).errors.join(" "), /fast, balanced or strong/);
  assert.match(validateSupervisorConfig({ ...base, provider: "hosted", model: "balanced", kinds: { strong: "vendor/big" } }).errors.join(" "), /kinds must name fast, balanced or strong/);
  assert.ok(validateSupervisorConfig({ ...base, provider: "hosted", model: "balanced" }).config);
});
