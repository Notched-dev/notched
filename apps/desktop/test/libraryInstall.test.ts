import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { libraryInstallRoutes } from "../src/libraryInstall.js";
import { readLibraryPage } from "../src/projectProfile.js";
import { call, makeHelpers, scratchProject, scratchWorld, type Scratch } from "./harness.js";

const CANDIDATES = resolve("profiles", "stand-ins");
const candidate = (name: string) => JSON.parse(readFileSync(join(CANDIDATES, name), "utf8")) as Record<string, unknown>;

let world: Scratch;
let project: string;
before(() => {
  world = scratchWorld();
  project = scratchProject(world, "project");
});
after(() => world.restore());

async function install(value: unknown) {
  const helpers = makeHelpers(project, world.repo);
  const preview = await call(libraryInstallRoutes, helpers, "POST", "/api/library/install/preview", { package: value });
  if (preview.status !== 200) return { preview };
  const { token } = preview.body as { token: string };
  const apply = await call(libraryInstallRoutes, helpers, "POST", "/api/library/install/apply", { token, confirm: true });
  return { preview, apply };
}

test("a candidate v2 Profile installs into the scratch library after a preview with plain warnings, and lists with its flow", async () => {
  const pkg = candidate("bugfix-proof-first-1.0.json");
  const helpers = makeHelpers(project, world.repo);
  const noConfirm = await call(libraryInstallRoutes, helpers, "POST", "/api/library/install/preview", { package: pkg });
  assert.equal(noConfirm.status, 200);
  const preview = (noConfirm.body as { preview: { warnings: string[]; target: string; format: string } }).preview;
  assert.equal(preview.format, "notched.profile/2");
  assert.ok(preview.warnings.some((line) => /label, not proof/.test(line)));
  assert.ok(preview.target.startsWith(join(world.home, "library")), "installs only into Notched's folder");
  assert.equal(existsSync(preview.target), false, "a preview writes nothing");
  const refused = await call(libraryInstallRoutes, helpers, "POST", "/api/library/install/apply", { token: (noConfirm.body as { token: string }).token });
  assert.equal(refused.status, 400, "apply without confirm is refused");

  const { apply } = await install(pkg);
  assert.equal(apply?.status, 200);
  assert.ok(existsSync(join(world.home, "library", "bugfix-proof-first-1.0.json")));

  const page = await readLibraryPage(project);
  const installed = page.entries.find((entry) => entry.profileId === "bugfix-proof-first" && entry.version === "1.0");
  assert.ok(installed, "the installed v2 Profile is listed");
  assert.equal(installed!.source, "installed");
  assert.ok(installed!.intensities.every((intensity) => intensity.flow.nodes.length > 0), "each edition carries its flow");
  assert.ok(installed!.intensities[0]!.flow.nodes.some((node) => node.moment === "stop" && node.type === "gate"));
  assert.ok(page.entries.some((entry) => entry.profileId === "core" && entry.intensities[0]!.flow.nodes.length > 0), "v1 Profiles list with flows too");
  assert.equal(JSON.stringify(page).includes((pkg.prompts as Record<string, { text?: string }>)[Object.keys(pkg.prompts as object)[0]!]!.text ?? "@@", ), false, "no prompt text reaches the page");
});

test("an invalid package, a same-version different package, and a duplicate are refused", async () => {
  const invalid = await install({ schemaVersion: "notched.profile/2", id: "Broken" });
  assert.equal(invalid.preview.status, 400);
  assert.match((invalid.preview.body as { error: string }).error, /not a valid Profile/);

  const again = await install(candidate("bugfix-proof-first-1.0.json"));
  assert.equal(again.preview.status, 400);
  assert.match((again.preview.body as { error: string }).error, /already in the library/);

  const changed = candidate("bugfix-proof-first-1.0.json");
  changed.displayName = "Bug fixing, changed";
  const conflict = await install(changed);
  assert.equal(conflict.preview.status, 400);
  assert.match((conflict.preview.body as { error: string }).error, /different contents/);

  const notJson = await install("text");
  assert.equal(notJson.preview.status, 400);
});

test("an installed Profile can be removed after a preview; built-in Profiles cannot", async () => {
  const helpers = makeHelpers(project, world.repo);
  const builtIn = await call(libraryInstallRoutes, helpers, "POST", "/api/library/remove/preview", { profileId: "core", version: "1.0" });
  assert.equal(builtIn.status, 400);
  assert.match((builtIn.body as { error: string }).error, /Built-in/);

  const preview = await call(libraryInstallRoutes, helpers, "POST", "/api/library/remove/preview", { profileId: "bugfix-proof-first", version: "1.0" });
  assert.equal(preview.status, 200);
  assert.ok(existsSync(join(world.home, "library", "bugfix-proof-first-1.0.json")), "a preview removes nothing");
  const apply = await call(libraryInstallRoutes, helpers, "POST", "/api/library/remove/apply", { token: (preview.body as { token: string }).token, confirm: true });
  assert.equal(apply.status, 200);
  assert.deepEqual(readdirSync(join(world.home, "library")).filter((name) => name.endsWith(".json")), []);
  const reuse = await call(libraryInstallRoutes, helpers, "POST", "/api/library/remove/apply", { token: (preview.body as { token: string }).token, confirm: true });
  assert.equal(reuse.status, 400, "a used preview cannot be applied again");
});
