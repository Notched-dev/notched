import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { LibraryEntryV2 } from "@notched/profiles";
import { flowView } from "../src/flowView.js";

const repo = join(import.meta.dirname, "..", "..", "..");

test("a Supervisor rule named without an action is worded with the hook's default for that rule, not as a block", () => {
  // feature-acceptance-first 1.1 sets three rules to block and repeat-without-change to { limit: 3 } only.
  const pkg = JSON.parse(readFileSync(join(repo, "profiles", "stand-ins", "feature-acceptance-first-1.1.json"), "utf8"));
  const entry = { format: "notched.profile/2", profileId: pkg.id, version: pkg.version, package: pkg } as unknown as LibraryEntryV2;
  const view = flowView(entry, "standard");
  assert.equal(view.problem, undefined, view.problem);
  const rules = view.nodes.find((node) => node.type === "supervisor-rules")?.detail ?? "";
  assert.match(rules, /repeating a command without changing anything: warns \(after 3\)/);
  assert.match(rules, /changing what is checked: stops it/);
  assert.doesNotMatch(rules, /repeating a command without changing anything: stops it/);
});
