# Preflight and Gate semantics

## Adapter capability descriptor

An adapter descriptor contains:

```json
{
  "id": "codex",
  "version": "0.1.0",
  "runtimeVersion": "<observed Codex version>",
  "executionMode": "local",
  "capabilities": ["workspace.read", "workspace.write"]
}
```

Only supply capabilities that have been observed for the actual runtime and configuration. `describeCodexAdapter` deduplicates and sorts the caller-supplied list; it does not discover capabilities. This package currently does not attach Codex hooks or inspect whether a given action is enforceable.

## Preflight

Preflight walks the selected intensity's steps and compares each `requiredCapabilities` entry with the adapter descriptor.

- Missing capability on a mandatory step is a blocking issue and makes `ready: false`.
- Missing capability on an optional step is a warning. It does not make the result ready by itself; the skipped optional step must be reflected in the receipt's limitations.
- Every mandatory step is checked. The caller cannot make an external Rule optional through a Profile.
- Preflight does not prove that a capability will work later. It only records the adapter's supplied capability declaration.
- `evaluatePreflight` reports capability readiness only. The CLI `preflight evaluate` also blocks execution modes other than `local`, because this reconstruction has no Hosted runtime. `prepareLocalRun` likewise accepts only a local adapter. A capability-complete Hosted descriptor is not evidence that Hosted execution is implemented.

Example input for `pnpm notched preflight evaluate --input preflight.json`:

```json
{
  "profile": { "...": "a valid Profile package" },
  "selection": { "profileId": "local-codex-review", "version": "1.0", "intensityId": "balanced" },
  "adapter": {
    "id": "codex",
    "version": "0.1.0",
    "runtimeVersion": "<observed version>",
    "executionMode": "local",
    "capabilities": ["workspace.read", "workspace.write"]
  }
}
```

The literal `"..."` above is explanatory and must be replaced by a complete package object. A failed preflight exits with status `2`.

## Gate

Gate sources are `requirement`, `rule`, `evaluator`, and `verification`. The caller declares expected required findings and reports actual findings. The deterministic precedence is:

1. **FAIL** if any required finding failed, including when the same finding is also reported as PASS (duplicates never hide a FAIL) and when a malformed finding reports `FAIL`.
2. **UNKNOWN** if no required finding failed but any required result is missing/unknown, a PASS has no evidence reference, a duplicate is present, a finding or expectation is malformed, a Rule was marked optional, or there are no expected findings.
3. **PASS** only if there is at least one expected finding and every expected finding is required, passed, and has at least one evidence reference.

An unexpected required FAIL also makes the Gate FAIL; the unexpected finding is separately reported as an integrity-of-input issue. An unexpected required PASS/UNKNOWN makes the Gate UNKNOWN. Optional evaluator findings are recorded but do not control the Gate. Rules are never optional.

Gate input is treated as untrusted JSON. A finding is malformed unless it has a non-empty string `id`, a known `source`, a `status` of exactly `PASS`, `FAIL`, or `UNKNOWN`, a string `summary`, an `evidenceRefs` array of non-empty strings, and a boolean `required`. A malformed finding never contributes PASS.

Example `gate.json`:

```json
{
  "expected": [
    { "id": "req-tests-run", "source": "requirement" },
    { "id": "rule-no-secrets", "source": "rule" },
    { "id": "eval-review", "source": "evaluator" }
  ],
  "findings": [
    { "id": "req-tests-run", "source": "requirement", "status": "PASS", "summary": "Typecheck completed.", "evidenceRefs": ["evidence:typecheck"], "required": true },
    { "id": "rule-no-secrets", "source": "rule", "status": "PASS", "summary": "No credentials were added to tracked files.", "evidenceRefs": ["evidence:diff-review"], "required": true },
    { "id": "eval-review", "source": "evaluator", "status": "UNKNOWN", "summary": "Independent evaluator did not run.", "evidenceRefs": [], "required": true }
  ]
}
```

This example yields `UNKNOWN`, not success. The Gate CLI evaluates references only; it does not read those evidence files or validate their hashes. Receipt creation requires every result reference to correspond to a receipt evidence entry with a syntactically valid SHA-256 hash.

`local complete` also loads the committed root `notched.config.json` and runs every configured check. Each becomes a required `verification` finding using the actual exit result. Exit 0 is PASS; non-zero is FAIL; timeout, spawn error, or killed process is UNKNOWN. Consequently, a required observed check failure forces Gate FAIL even if the caller reports a linked Requirement as PASS. A caller-reported PASS without a configured passing check mapped to that Requirement remains eligible but is called out in receipt limitations.
