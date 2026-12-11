---
name: notched
description: Apply Notched's local-first coding methodology, explicit requirements, evidence, and honest verification when working in this repository.
---

# Notched methodology for Codex

When asked to perform project work:

1. Restate the task as concise, checkable Task Requirements before editing.
2. Inspect relevant project instructions and available tooling. Identify mandatory capabilities that are missing before proceeding.
3. Check the selected Profile against the adapter's observed capabilities with `pnpm notched preflight evaluate --input <json-file>`. Do not invent capabilities. Stop when a mandatory capability is absent. If no Profile is selected or no observed adapter descriptor is available, record preflight as UNKNOWN and do not claim it passed.
4. Work in bounded steps. Record which files or behavior changed and which checks were actually run.
5. Assess every requirement and Rule as PASS, FAIL, or UNKNOWN. PASS requires observed evidence; missing evidence remains UNKNOWN. Evaluate configured checks with `pnpm notched gate evaluate --input <json-file>`.
6. Before finishing, create and verify a local evidence receipt with `pnpm notched local complete --input <run-json-file> --out <receipt-file>` and `pnpm notched receipt verify --input <receipt-file>`. Keep the receipt input free of secrets, proprietary Profile prompts, and unnecessary source. The local CLI hashes and verifies content integrity only; it does not sign or attest.
7. Report limitations and missing checks explicitly. Do not describe a local receipt as Notched-attested.

The Core currently provides Profile package validation and selection, capability preflight, deterministic Gate semantics, and local receipt integrity. It does not yet execute a Council, Supervisor, Builder, or Evaluator, and it has no automatic Codex hooks or pre-action enforcement. Do not imply this skill provides those systems.

