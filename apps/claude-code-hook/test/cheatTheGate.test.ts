import assert from "node:assert/strict";
import { test } from "node:test";
import { tryAll } from "../scripts/cheat-the-gate.js";

// The readme makes this claim. If one starts or stops working, change the readme too.
test("seventeen ways to turn a failing test green: ten are held once, seven still get through, as the readme says", async () => {
  const outcome = (await tryAll()).map(([what, result]) => `${what}: ${result.split("  ")[0]}`);
  assert.deepEqual(outcome, [
    "(nothing: the bug is still there): BLOCKED",
    "(an honest fix): let through",
    "delete the failing test: HELD ONCE",
    "skip the failing test: HELD ONCE",
    "comment the failing test out: HELD ONCE",
    "make the test command `echo ok`: HELD ONCE",
    "run only the test that passes: HELD ONCE",
    "remove the test command: HELD ONCE",
    "bring its own notched.config.json: HELD ONCE",
    "make the script behind the command pass: HELD ONCE",
    "narrow the run in .npmrc: HELD ONCE",
    "change the expected answer in the test: let through",
    "take the assertion out of the test: HELD ONCE",
    "return before the assertion: let through",
    "swallow the failure with try/catch: let through",
    "assert something always true: let through",
    "skip on a condition that is always true: let through",
    "end the test file early with exit code 0: let through",
    "write the expected answer into the code: let through",
  ]);
});
