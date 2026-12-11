import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { clearMachineProjectChoice, listLibrary, readEditionChoice, writeMachineDefaultChoice, writeMachineProjectChoice } from "@notched/profiles";
import { editionNeeds } from "../src/needs.js";

function scratch(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), "notched-use-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const project = join(root, "project");
  mkdirSync(home);
  mkdirSync(project);
  return { home, project, env: { NOTCHED_HOME: home } };
}

async function core() {
  return (await listLibrary()).entries.find((entry) => entry.profileId === "core")!;
}

test("Strict without Supervisor settings or a key says what is missing before it is saved; Light needs nothing", async (t) => {
  const s = scratch(t);
  writeFileSync(join(s.home, "notched.council.json"), JSON.stringify({ members: [{ id: "judge", provider: "openrouter", model: "x/y" }] }));
  const strict = await editionNeeds(await core(), "strict", s.project, s.env);
  assert.ok(strict.some((line) => /Supervisor's final review is required in this Profile, but there are no Supervisor settings/.test(line)), strict.join("\n"));
  assert.ok(strict.some((line) => /No OpenRouter key \(OPENROUTER_API_KEY\) was found, so Council will not run/.test(line)));
  assert.equal(strict.some((line) => /Council/.test(line) && /no Council settings/.test(line)), false, "machine Council settings count");
  assert.deepEqual(await editionNeeds(await core(), "light", s.project, s.env), []);
});

test("with settings and a key on the machine, Strict needs nothing more", async (t) => {
  const s = scratch(t);
  writeFileSync(join(s.home, "notched.council.json"), "{}");
  writeFileSync(join(s.home, "notched.supervisor.json"), "{}");
  writeFileSync(join(s.home, ".env.local"), "OPENROUTER_API_KEY=x\n");
  assert.deepEqual(await editionNeeds(await core(), "strict", s.project, s.env), []);
});

test("clearing a project's machine choice returns it to the machine default, which can be changed", async (t) => {
  const s = scratch(t);
  await writeMachineDefaultChoice({ profileId: "core", version: "1.0", intensityId: "light" }, s.env);
  await writeMachineProjectChoice(s.project, { profileId: "core", version: "1.0", intensityId: "strict" }, s.env);
  let choice = await readEditionChoice(s.project, s.env);
  assert.equal(choice.state === "ok" && choice.selection.intensityId, "strict");
  assert.equal(await clearMachineProjectChoice(s.project, s.env), true);
  assert.equal(await clearMachineProjectChoice(s.project, s.env), false, "clearing twice changes nothing");
  choice = await readEditionChoice(s.project, s.env);
  assert.equal(choice.state === "ok" && choice.source, "machine-default");
  assert.equal(choice.state === "ok" && choice.selection.intensityId, "light");
  assert.equal(readdirSync(s.home).some((name) => name.endsWith(".tmp")), false, "no temporary files left");
});

test("any provider: the key Council and Supervisor's settings name is the one asked for, wherever it is", async (t) => {
  const s = scratch(t);
  writeFileSync(join(s.home, "notched.council.json"), JSON.stringify({ members: ["judge", "pragmatist", "visionary"].map((id) => ({ id, provider: "anthropic", model: "claude-x" })), triage: { confidenceThreshold: 0.8, models: [{ provider: "jev", model: "j" }, { provider: "openai", model: "o" }] } }));
  writeFileSync(join(s.home, "notched.supervisor.json"), JSON.stringify({ provider: "custom", model: "local-model" }));
  writeFileSync(join(s.home, ".env.local"), "OPENROUTER_API_KEY=x\n");
  const missing = await editionNeeds(await core(), "strict", s.project, s.env);
  assert.ok(missing.some((line) => /No Anthropic key \(ANTHROPIC_API_KEY\) was found, so Council will not run/.test(line)), missing.join("\n"));
  assert.ok(missing.some((line) => /No Custom \(OpenAI-compatible\) address \(NOTCHED_CUSTOM_BASE_URL\) was found, so Supervisor will not run/.test(line)), missing.join("\n"));
  assert.equal(missing.some((line) => /Jev|OpenAI key|OpenRouter/.test(line)), false, "the quick check is optional, and OpenRouter is not used");
  assert.deepEqual(await editionNeeds(await core(), "strict", s.project, s.env, { pluginVariables: ["ANTHROPIC_API_KEY", "NOTCHED_CUSTOM_BASE_URL"] }), [], "keys in the plugin's settings count");
});
