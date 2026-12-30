/**
 * Limitation codes: a stable short name for each kind of sentence Notched writes into a receipt's `limitations` (what
 * the receipt does not establish). The sentence is for people and may change wording; the code is for software
 * (Desktop filters, team reports, research counts) and never changes meaning once published.
 *
 * Notched's writers still compose sentences; this table gives each one its code when the 2.0 receipt is written. A
 * sentence that matches nothing gets `other`, so a new sentence without a code is visible in tests and research.
 * `null` marks sentences 2.0 says with a field instead, which the 2.0 writer leaves out.
 */
export interface LimitationCode {
  code: string;
  meaning: string;
  match: RegExp;
}

export const LIMITATION_CODES: readonly LimitationCode[] = [
  { code: "requirements-self-reported", meaning: "Requirement results are the agent's own report; Notched did not verify them.", match: /^Requirement results are self-reported/ },
  { code: "pass-by-report-only", meaning: "A requirement is PASS only on the agent's report; no passing check supports it.", match: /is PASS by caller-reported evidence only/ },
  { code: "no-task-requirements", meaning: "The run had no to-dos to hold the agent to; only the checks were gated.", match: /^This run has no Task Requirements/ },
  { code: "advisory-todos", meaning: "To-dos were planned as guidance; the gate did not hold the agent to them.", match: /(to-do\(s\) were|to-dos? (was|were)) planned as guidance/ },
  { code: "requirement-waived", meaning: "The agent waived a requirement as out of scope; not verified.", match: /^Requirement '.+' was waived by the builder/ },
  { code: "requirement-replaced", meaning: "A later message of the user changed a to-do, so a newer one took its place; a model judged that it did (added 2026-12-24).", match: /^Requirement '.+' was replaced by '/ },
  { code: "report-problem", meaning: "The agent's requirement report was missing, invalid, or waived everything.", match: /^(No requirement report found|The requirement report at .+ was rejected|Every requirement was reported OUT_OF_SCOPE)/ },
  { code: "prompt-not-recorded", meaning: "The prompt text is not in the receipt.", match: /^The prompt text is not recorded/ },
  { code: "planned-in-background", meaning: "Council planned while the agent worked: its to-dos reached the agent after it started, or not at all.", match: /^Council planned this run in the background/ },
  { code: "triage-said-no-change", meaning: "Council's triage judged the prompt as asking for no change, yet files changed.", match: /^Council's triage judged this prompt as asking for no project change/ },
  { code: "checks-not-run", meaning: "The project's checks were not run at the stop.", match: /^(This (?:Profile|edition) does not run the project's checks|No checks were run)/ },
  { code: "skipped-by-user", meaning: "The user left Notched out of this message: nothing was planned, watched or checked (added 2026-12-23).", match: /^The user left Notched out of this message/ },
  { code: "hook-missed", meaning: "Notched's own hook failed or timed out during the run, so it did not watch those moments (added 2026-12-23).", match: /^Notched's own hook failed or ran out of time/ },
  { code: "checks-reused", meaning: "A check was not run again: its PASS on a byte-identical working tree was reused.", match: /^Not run again: / },
  { code: "tests-removed", meaning: "Test files that existed when the run started were gone at the stop (added 2026-12-22).", match: /^Test files were removed during this run/ },
  { code: "tests-switched-off", meaning: "Tests were skipped, narrowed with .only, removed, or left with fewer assertions inside files that are still there (added 2026-12-22).", match: /^Tests were switched off during this run/ },
  { code: "checks-changed", meaning: "A check that was there when the run started was changed to run something else, or removed, or a script or test-runner setting it runs from was changed (added 2026-12-22).", match: /^(?:Check commands were changed or removed|Files the checks run from were changed) during this run/ },
  { code: "checks-detected", meaning: "The project has no check config; Notched ran checks it found in the project's files.", match: /^The project has no .+, so Notched ran the checks it found/ },
  { code: "weak-change-detection", meaning: "Git did not cover the whole project, so changes were seen in one repository below it or from files' sizes and times (added 2026-12-23).", match: /^(Git is only in |Notched could not use git here)/ },
  { code: "changes-not-seen", meaning: "Notched could not tell which files changed in the run, so a reviewer saw no changes (added 2026-12-23).", match: /^Notched could not see which files changed/ },
  { code: "not-checked", meaning: "Notched did not check this run at all; the text says why (as the outcome's reason does).", match: /^Not checked:/ },
  // Split from not-checked on 2026-12-04, before any release: a not-checked receipt carried both sentences under one code.
  { code: "nothing-verified", meaning: "No check ran and no result in the receipt was verified.", match: /^Nobody ran the project's checks/ },
  { code: "evidence-not-fetched", meaning: "Evidence the agent reported is named by reference; Notched did not read it.", match: /evidence references are recorded but their source contents are not fetched/i },
  { code: "gate-unknown", meaning: "A required finding could not be established.", match: /^Gate UNKNOWN:/ },
  { code: "gate-fail", meaning: "A required finding failed.", match: /^Gate FAIL:/ },
  { code: "model-judgment", meaning: "A verdict in the receipt is a model's judgment over the evidence it was sent, not proof.", match: /^(Supervisor's final review is a model judgment|Profile evaluators are model judgment)/ },
  { code: "claims-unconfirmed", meaning: "The review could not confirm some PASS claims (not blocking in this Profile).", match: /^Supervisor could not confirm these PASS claims/ },
  { code: "non-blocking-result", meaning: "A step did not pass, but this Profile does not block on it.", match: /\(does not block in this (?:Profile|edition)\)$/ },
  { code: "check-matched-by-role", meaning: "A check the Profile requires was matched to a project check with another id that does the same job (added 2026-12-18).", match: /^This Profile's required check '.+' was matched to the project's '.+'/ },
  { code: "step-skipped", meaning: "A stop step did not run because its condition did not hold.", match: /^Stop step '.+' did not run/ },
  { code: "shared-working-tree", meaning: "Other agents' changes during the run are in the same diff.", match: /^In a shared working tree/ },
  { code: "evidence-shortened", meaning: "A reviewer saw a shortened diff or check output.", match: /^The review saw a shortened/ },
  { code: "capability-unavailable", meaning: "An optional Profile step could not use an adapter capability.", match: /^Optional step '.+' cannot use unavailable adapter capability/ },
];

/** Sentences 1.x needed that 2.0 says with a field: the signatures list, and `run.id` / `run.attempt`. */
const SAID_BY_FIELDS: readonly RegExp[] = [/^Local receipt has no Notched server signature or attestation\.$/, /^Stop-gate attempt \d+ for Notched interception run /];

export function limitationCode(text: string): string | null {
  if (SAID_BY_FIELDS.some((pattern) => pattern.test(text))) return null;
  return LIMITATION_CODES.find((item) => item.match.test(text))?.code ?? "other";
}
