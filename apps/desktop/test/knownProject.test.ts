import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { recordProjectSeen } from "@notched/home";
import { resolveKnownProject } from "../src/receiptsList.js";
import { scratchProject, scratchWorld } from "./harness.js";

test("a run's story may come from the current project or one Notched has run in, never an arbitrary folder", async () => {
  const world = scratchWorld();
  try {
    const current = scratchProject(world, "current");
    const other = scratchProject(world, "other");
    const stranger = scratchProject(world, "stranger");
    await recordProjectSeen(other);
    assert.equal(await resolveKnownProject(current, current), current);
    assert.equal(await resolveKnownProject(current, other), other);
    assert.equal(await resolveKnownProject(current, join(other, ".")), other, "the same folder spelled differently");
    assert.equal(await resolveKnownProject(current, stranger), undefined, "a folder Notched never ran in");
    assert.equal(await resolveKnownProject(current, join(world.root, "missing")), undefined);
  } finally {
    world.restore();
  }
});
