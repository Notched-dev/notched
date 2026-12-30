import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { notchedIsOn, switchNotched } from "@notched/home";
import { powerRoutes } from "../src/power.js";
import { call, makeHelpers, scratchProject, scratchWorld } from "./harness.js";

test("Desktop's switch shows and sets the one saved choice, also when a chat changed it", async () => {
  const world = scratchWorld();
  try {
    const helpers = makeHelpers(scratchProject(world, "shop"), world.repo);
    assert.deepEqual((await call(powerRoutes, helpers, "GET", "/api/power")).body, { on: true });
    assert.deepEqual((await call(powerRoutes, helpers, "POST", "/api/power", { on: false })).body, { on: false });
    assert.equal(await notchedIsOn(), false);
    await switchNotched(true);
    assert.deepEqual((await call(powerRoutes, helpers, "GET", "/api/power")).body, { on: true });
    assert.equal((await call(powerRoutes, helpers, "POST", "/api/power", { on: "no" })).status, 400);
  } finally {
    world.restore();
  }
});

test("the switch is on every screen, and its colour follows the state", () => {
  const read = (file: string) => readFileSync(join(import.meta.dirname, "../public", file), "utf8");
  const page = read("index.html"), css = read("styles.css");
  assert.match(page.slice(0, page.indexOf('id="view"')), /id="power"[^>]*role="switch"/);
  assert.match(css, /\.power\[aria-checked="true"\] \.power-track \{ background: var\(--accent\)/);
  assert.match(css, /\.power\[aria-checked="false"\] \.power-text \{ color: var\(--unknown\)/);
});
