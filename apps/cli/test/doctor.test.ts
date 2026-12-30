import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { diagnose, modelKindsLine, outboundData } from "../src/doctor.js";
import { applyInstall, planInstall } from "@notched/adapter-claude-code";

const FIXTURE_HOOK = `process.stdin.resume(); process.stdin.on("end", () => console.log(JSON.stringify({ schema: "notched.hook-edition-check/1", projectRoot: "", editions: [["general", "1.0"], ["general", "1.1"], ["core", "1.0"], ["core", "1.1"]].flatMap(([profileId, version]) => ["light", "standard", "strict"].map((editionId) => ({ profileId, version, editionId, runs: true, notes: [] }))) })));\n`;

function scratch(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), "notched-doctor-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, "project");
  const repo = join(root, "repo");
  mkdirSync(project);
  mkdirSync(repo);
  mkdirSync(join(repo, "apps", "claude-code-hook", "dist"), { recursive: true });
  // A stand-in bundle that answers --check-editions as the real hook does: General's (and the retired Notched Core's) editions run.
  writeFileSync(join(repo, "apps", "claude-code-hook", "dist", "hook.mjs"), FIXTURE_HOOK);
  writeFileSync(join(repo, "notched.council.json"), "{}");
  writeFileSync(join(repo, "notched.supervisor.json"), "{}");
  const environment = { CLAUDE_CONFIG_DIR: join(root, "claude"), NOTCHED_HOME: join(root, "home") };
  return { root, project, repo, environment };
}

const text = (lines: Array<{ text: string }>) => lines.map((line) => line.text).join("\n");

test("before install, doctor says Notched does not run here and how to fix it", async (t) => {
  const s = scratch(t);
  const lines = await diagnose(s.project, s.environment);
  assert.equal(lines[0]!.level, "problem");
  assert.match(lines[0]!.text, /not installed/);
  assert.match(text(lines), /OpenRouter key \(Council, Supervisor\): missing, so Council and Supervisor cannot run/);
  assert.match(text(lines), /Checks at the stop: none found/);
});

test("after install, a bare project gets the machine setup, and a key is reported by where it is, never by value", async (t) => {
  const s = scratch(t);
  await applyInstall(await planInstall({ environment: s.environment, repoRoot: s.repo }));
  writeFileSync(join(s.environment.NOTCHED_HOME, ".env.local"), "OPENROUTER_API_KEY=sk-secret-value\nJEV_API_KEY=\n");
  // Real Council settings: OpenRouter members, and Jev first for the quick check.
  writeFileSync(join(s.environment.NOTCHED_HOME, "notched.council.json"), readFileSync(join(process.cwd(), "notched.council.json"), "utf8"));
  writeFileSync(join(s.project, "package.json"), JSON.stringify({ scripts: { test: "node t.js" } }));
  const lines = await diagnose(s.project, s.environment);
  const all = text(lines);
  assert.doesNotMatch(all, /sk-secret-value/, "a key's value is never shown");
  assert.equal(lines.some((line) => line.level === "problem"), false, all);
  assert.match(all, /Hooks: installed for this machine; they run in this project/);
  assert.match(all, /OpenRouter key \([^)]*\): found in .*\.env\.local/);
  assert.match(all, /Jev key \(Council's quick check\): missing \(optional: the next quick-check model answers\)/, "an empty assignment is not a key");
  assert.match(all, /Council settings: this machine's notched\.council\.json/);
  assert.match(all, /Profile: General · Notch 2 .*; Claude Code's hook runs it here/);
  assert.match(all, /test: npm run test \(found in the "test" script in package\.json\)/);
  assert.equal(all.includes("sk-secret-value"), false);
});

test("doctor warns when it cannot see what changes in a folder, and only then", async (t) => {
  const s = scratch(t);
  assert.doesNotMatch(text(await diagnose(s.project, s.environment)), /cannot see which files change/);
  mkdirSync(join(s.project, "many"));
  for (let n = 0; n < 10_001; n += 1) writeFileSync(join(s.project, "many", String(n)), "");
  const line = (await diagnose(s.project, s.environment)).find((item) => /cannot see which files change/.test(item.text));
  assert.equal(line?.level, "warn");
});

test("a project with its own Notched hooks is named as deciding there", async (t) => {
  const s = scratch(t);
  await applyInstall(await planInstall({ environment: s.environment, repoRoot: s.repo }));
  mkdirSync(join(s.project, ".claude"));
  writeFileSync(join(s.project, ".claude", "settings.local.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "node x/apps/claude-code-hook/src/main.ts" }] }] } }));
  assert.match((await diagnose(s.project, s.environment))[0]!.text, /this project has its own Notched hooks\. Those decide here/);
});

test("doctor says what leaves the machine, naming the providers and models from the settings that apply", async (t) => {
  const s = scratch(t);
  mkdirSync(s.environment.NOTCHED_HOME, { recursive: true });
  writeFileSync(join(s.environment.NOTCHED_HOME, "notched.council.json"), readFileSync(join(process.cwd(), "notched.council.json"), "utf8"));
  writeFileSync(join(s.environment.NOTCHED_HOME, "notched.supervisor.json"), readFileSync(join(process.cwd(), "notched.supervisor.json"), "utf8"));
  const lines = await outboundData(s.project, s.environment);
  assert.equal(lines.length, 3);
  assert.match(lines[0]!, /each prompt here .* goes to openrouter \(/);
  assert.match(lines[0]!, /Nothing is sent without a key/);
  assert.match(lines[1]!, /diff, check output, and the agent's claims \(for an evaluator also the local time and the file names in commits they mention\) go to openrouter \(.*\) once at the stop/);
  assert.match(lines[2]!, /the rule's finding and the run's last tool calls .* go to openrouter \(.*\), only when that rule flags/);
  assert.deepEqual(await outboundData(join(s.root, "elsewhere"), { NOTCHED_HOME: join(s.root, "none") }), [], "no settings, nothing to send");
});

test("doctor says when the Profile in use has its own models, and a broken file is a problem", async (t) => {
  const s = scratch(t);
  await applyInstall(await planInstall({ environment: s.environment, repoRoot: s.repo }));
  writeFileSync(join(s.environment.NOTCHED_HOME, "notched.council.json"), readFileSync(join(process.cwd(), "notched.council.json"), "utf8"));
  mkdirSync(join(s.environment.NOTCHED_HOME, "profile-settings"));
  const file = join(s.environment.NOTCHED_HOME, "profile-settings", "general.json");
  writeFileSync(file, JSON.stringify({ schemaVersion: "notched.profile-settings/1", supervisor: { model: "vendor/own-review" } }));
  const own = await diagnose(s.project, s.environment);
  assert.ok(own.some((line) => line.level === "ok" && /^Profile: has its own models \(.*general\.json\), used over this machine's settings/.test(line.text)), text(own));
  writeFileSync(file, "{ not json");
  const broken = await diagnose(s.project, s.environment);
  assert.ok(broken.some((line) => line.level === "problem" && /^Profile: its own models can't be used/.test(line.text)), text(broken));
});

test("an installed hook too old to say which editions it runs is a problem, not a pass", async (t) => {
  const s = scratch(t);
  writeFileSync(join(s.repo, "apps", "claude-code-hook", "dist", "hook.mjs"), "process.stdin.resume();\n");
  await applyInstall(await planInstall({ environment: s.environment, repoRoot: s.repo }));
  const lines = await diagnose(s.project, s.environment);
  const edition = lines.find((line) => line.text.startsWith("Profile:"));
  assert.equal(edition?.level, "problem");
  assert.match(edition!.text, /older than this version of Notched .* Update it/);
});

test("recent hook crashes in the project are a warning with the count and the latest message, not a problem", async (t) => {
  const s = scratch(t);
  await applyInstall(await planInstall({ environment: s.environment, repoRoot: s.repo }));
  assert.equal(text(await diagnose(s.project, s.environment)).includes("Hook crashes"), false, "no crashes, no line");
  const crashDir = join(s.project, ".notched", "claude-code", "crashes");
  mkdirSync(crashDir, { recursive: true });
  const at = (hoursAgo: number) => new Date(Date.now() - hoursAgo * 3600_000).toISOString();
  const record = (hoursAgo: number, message: string) => JSON.stringify({ schema: "notched.claude-code.crash/1", at: at(hoursAgo), stage: "hook", event: "PreToolUse", error: { name: "TypeError", message } });
  writeFileSync(join(crashDir, "hook.jsonl"), [record(24 * 30, "long ago"), record(48, "older"), record(2, "x is not a function")].join("\n") + "\n");
  const lines = await diagnose(s.project, s.environment);
  const crash = lines.find((line) => line.text.startsWith("Hook crashes:"));
  assert.equal(crash?.level, "warn");
  assert.match(crash!.text, /crashed 2 times here in the last 7 days; Claude Code carried on each time/);
  assert.match(crash!.text, /\(PreToolUse event\): TypeError: x is not a function\./);
  assert.equal(lines.some((line) => line.level === "problem"), false, text(lines));
});

test("doctor says what each model kind means here, and warns when a strong judge is the same model as the planners", async (t) => {
  const s = scratch(t);
  mkdirSync(s.environment.NOTCHED_HOME, { recursive: true });
  const council = (judge: string) => JSON.stringify({
    schemaVersion: "notched.council/2", tier: "cheap", budgets: { maxTotalTokens: 8000, maxCostUsd: 0.04, maxTimeMs: 10_000, maxOutputTokensPerCall: 1000 },
    members: [{ id: "judge", provider: "openrouter", model: judge }, { id: "pragmatist", provider: "openrouter", model: "vendor/lite" }, { id: "visionary", provider: "openrouter", model: "vendor/lite" }],
    triage: { confidenceThreshold: 0.85, models: [{ provider: "jev", model: "jev-latest" }, { provider: "openrouter", model: "vendor/fast" }] },
  });
  writeFileSync(join(s.environment.NOTCHED_HOME, "notched.council.json"), council("vendor/lite"));
  const same = await modelKindsLine(s.project, s.environment);
  assert.equal(same?.level, "warn");
  assert.match(same!.text, /strong = openrouter \(vendor\/lite\), the Council judge; balanced = openrouter \(vendor\/lite\); fast = openrouter \(vendor\/fast\)/);
  assert.match(same!.text, /same model here, so a Profile that asks for a strong judge gets no stronger one/);
  writeFileSync(join(s.environment.NOTCHED_HOME, "notched.council.json"), council("vendor/strong"));
  const apart = await modelKindsLine(s.project, s.environment);
  assert.equal(apart?.level, "ok");
  assert.doesNotMatch(apart!.text, /same model/);
  assert.equal(await modelKindsLine(join(s.root, "elsewhere"), { NOTCHED_HOME: join(s.root, "none") }), undefined, "no Council settings, no line");
});

test("doctor names the model each of an edition's model steps uses here, resolved as the hook resolves it", async () => {
  const { compileProfileEdition, listLibrary } = await import("@notched/profiles");
  const { editionModelLines } = await import("../src/doctor.js");
  const config = { schemaVersion: "notched.supervisor/1", provider: "openrouter", model: "vendor/own", kinds: { strong: "vendor/strong" }, budgets: { maxTotalTokens: 12000, maxCostUsd: 0.05, maxTimeMs: 30000, maxOutputTokens: 2000 }, maxDiffChars: 30000 } as never;
  const cores = (await listLibrary()).entries.filter((entry) => entry.profileId === "core");
  const strict = (version: string) => compileProfileEdition(cores.find((entry) => entry.version === version)!.package, "strict");
  const keys = { OPENROUTER_API_KEY: "k" };
  assert.deepEqual(editionModelLines(strict("1.1"), config, keys), ["Profile: its final review of the agent's claims ('final-review') goes to openrouter (deepseek/deepseek-v4.1-flash-1017), the model this Profile prefers."]);
  const anthropic = { ...(config as object), provider: "anthropic", model: "claude-own", kinds: undefined } as never;
  assert.deepEqual(editionModelLines(strict("1.1"), anthropic, { ANTHROPIC_API_KEY: "a" }), ["Profile: its final review of the agent's claims ('final-review') goes to anthropic (claude-own), the Supervisor's own model, because this machine's Supervisor settings name no \"fast\" model; the model this Profile prefers (deepseek/deepseek-v4.1-flash-1017) cannot be reached with the keys here, so it is not used."], "not forced");
  assert.deepEqual(editionModelLines(strict("1.0"), config, keys), ["Profile: its final review of the agent's claims ('final-review') goes to openrouter (vendor/own), the Supervisor's own model (the Profile names none for it)."]);
  assert.deepEqual(editionModelLines(compileProfileEdition(cores[0]!.package, "standard"), config, keys), [], "Standard has no model step at the stop");

  const graph = strict("1.0");
  const review = graph.nodes.find((node) => node.builtin === "claims-review")!;
  review.model = { kind: "strong" };
  assert.match(editionModelLines(graph, config, keys)[0]!, /goes to openrouter \(vendor\/strong\), what this machine's Supervisor settings mean by "strong"\.$/);
  review.model = { kind: "fast" };
  assert.match(editionModelLines(graph, config, keys)[0]!, /goes to openrouter \(vendor\/own\), the Supervisor's own model, because this machine's Supervisor settings name no "fast" model\.$/);
});

test("doctor names loose test scripts, and a pytest setup found below the top folder", async (t) => {
  const s = scratch(t);
  mkdirSync(join(s.project, "business"));
  writeFileSync(join(s.project, "business", "test_app.py"), "print(1)\n");
  assert.match(text(await diagnose(s.project, s.environment)), /does not know whether it may run them: business\/test_app\.py/);
  mkdirSync(join(s.project, "repo", "backend"), { recursive: true });
  writeFileSync(join(s.project, "repo", "backend", "pytest.ini"), "[pytest]\n");
  assert.match(text(await diagnose(s.project, s.environment)), /pytest: python -m pytest in repo\/backend/);
});

test("doctor warns when the installed plugin lacks a command this Notched has, and only then", async (t) => {
  const s = scratch(t);
  const plugin = join(s.root, "installed");
  mkdirSync(join(plugin, "commands"), { recursive: true });
  mkdirSync(join(s.environment.CLAUDE_CONFIG_DIR, "plugins"), { recursive: true });
  writeFileSync(join(s.environment.CLAUDE_CONFIG_DIR, "plugins", "installed_plugins.json"), JSON.stringify({ plugins: { "notched@notched": [{ installPath: plugin }] } }));
  for (const name of ["light", "off", "on", "open", "standard", "status", "strict"]) writeFileSync(join(plugin, "commands", `${name}.md`), "x");
  assert.match(text(await diagnose(s.project, s.environment)), /out of date: it has no \/notched:skip\./);
  writeFileSync(join(plugin, "commands", "skip.md"), "x");
  assert.doesNotMatch(text(await diagnose(s.project, s.environment)), /out of date/);
});
