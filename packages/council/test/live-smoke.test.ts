import assert from "node:assert/strict";
import { test } from "node:test";
import { loadCouncilConfig } from "../src/config.js";
import { runCouncil } from "../src/council.js";

test("optional live Council triage smoke", { skip: process.env.NOTCHED_COUNCIL_LIVE_SMOKE !== "1" }, async () => {
  const config = await loadCouncilConfig(process.cwd());
  assert.ok(config.members.every((member) => member.provider === "openrouter"), "live smoke requires OpenRouter for all Council members");
  assert.ok(config.triage, "live smoke requires schema version 2 triage config");
  const question = await runCouncil({ prompt: "What should I do next?" }, process.cwd(), { config });
  const change = await runCouncil({ prompt: "Change one README sentence and verify it with git diff." }, process.cwd(), { config });
  assert.ok(question.triage && question.triage.decision === false, "question prompt should classify as no change requested");
  assert.ok(change.triage && change.triage.decision === true, "change prompt should classify as a requested change");
  assert.equal(change.status === "UNKNOWN" || change.status === "SKIPPED", false, change.reasons.join("; "));
  const cost = (value: number | undefined) => value === undefined ? "not-reported" : String(value);
  process.stdout.write(`LIVE_USAGE question inputTokens=${question.totals.inputTokens} outputTokens=${question.totals.outputTokens} costUsd=${cost(question.triage?.costUsd)}; change inputTokens=${change.totals.inputTokens} outputTokens=${change.totals.outputTokens} costUsd=${cost(change.totals.costUsd)} triageCostUsd=${cost(change.triage?.costUsd)}\n`);
});
