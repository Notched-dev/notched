# Notched receipt formats 1.0, 1.1, and 1.2

> **Since 2026-12-03 Notched writes [receipt format 2.0](receipt-format-2.md).** This page describes the 1.x files
> already on disk, which keep verifying as they are, and the 1.2 content shape Core still composes internally before
> it is written as 2.0. A field-by-field comparison of every version is in
> [receipt-format-2.md](receipt-format-2.md#what-each-version-holds).

## Purpose and scope

Notched writes these 1.x receipts today. The next format, 2, is designed and readable (verify, schema, signing) but not yet written by Notched: see [receipt-format-2.md](receipt-format-2.md).

A receipt is a structured record of one execution. Schema `1.0` is the legacy reconstruction format; `1.1` adds evidence provenance and observed check results; `1.2` adds an `outcome` so a run Notched never checked cannot be mistaken for one it checked. No schema is frozen. All three separate the `receipt` content from the envelope's integrity and attestation fields.

The local Core currently creates only `execution.mode: "local"` receipts. Hosted requires a Notched server signer and server-side Profile execution and is not implemented. `official-byok` stays a valid `execution.mode` value for readers, but Official BYOK was dropped on 2026-12-05 and nothing writes it. Mixed-flow receipt composition is also future work.

## Receipt content

The `receipt` object records:

- `schemaVersion`, unique `runId`, and optional `flowId`.
- Execution mode, timestamps, agent/adapter/runtime versions, and model/provider when available.
- Exact Profile ID, MAJOR.MINOR version, stable intensity ID, and package hash.
- Task Requirement results, applicable Rule results, evaluator identities/results, and their evidence references.
- Evidence references and SHA-256 hashes, verification check results (1.1), Gate verdict, limitations, and step parent/timing relationships.

The schema deliberately has no field for credentials, Profile prompt content, or source snapshots. Result summaries must be written so they do not reveal that material. Schema 1.1 marks each evidence item as `caller-reported` or `notched-observed`. Observed items record check ID, argv, status, exit code or UNKNOWN reason, duration, and output truncation. This establishes that the Core runner launched and observed a configured process result; it does not prove the check is complete or sufficient. Legacy 1.0 evidence is interpreted as caller-reported.

The low-level `receipt create` path accepts a supplied Gate verdict and does not recompute it. `local complete` derives the Gate result from its declared requirements, Rules, evaluator plan, supplied results, and checks it actually ran from `notched.config.json`. Neither path independently proves evaluator correctness or evidence truth.

### Schema 1.1 delta

Schema 1.1 adds a provenance object to every evidence entry. Caller evidence is explicitly marked:

```json
{ "ref": "caller:review", "sha256": "sha256:<64 lowercase hex>", "provenance": { "kind": "caller-reported" } }
```

Core-run checks carry observed metadata and also appear in the top-level `verification` list as required Gate findings:

```json
{
  "ref": ".notched/evidence/<runId>/typecheck.log",
  "sha256": "sha256:<64 lowercase hex>",
  "mediaType": "text/plain",
  "provenance": {
    "kind": "notched-observed", "checkId": "typecheck", "argv": ["pnpm", "typecheck"],
    "status": "PASS", "exitCode": 0, "durationMs": 1200, "outputTruncated": false
  }
}
```

For `UNKNOWN`, provenance has `unknownReason` instead of `exitCode`. Schema 1.1 adds `verification: [{id,status,summary,evidenceRefs,required:true}]`; each observed check must match a required verification finding and an expected `verification` Gate item. Legacy schema 1.0 does not contain provenance or verification and all of its evidence is surfaced as caller-reported.

### Schema 1.2 delta: every run has an outcome

Schema 1.2 adds one required field, `outcome`. It answers a question the Gate verdict alone could not: was this run checked at all?

```json
"outcome": { "kind": "gated" }
"outcome": { "kind": "not-checked", "reason": "no-change" | "no-checks" | "no-gate-step" | "session-ended" | "superseded" }
```

Every run now gets a local receipt, whether or not the Gate ran. Gated receipts are written as 1.2 with `kind: "gated"`; nothing else about them changes. A run Notched never checked (nothing changed, no checks, the edition has no gate step, the session ended, or a new prompt superseded it) gets a **not-checked** receipt:

| How the run ended | Outcome |
|---|---|
| Gated: PASS, FAIL, or UNKNOWN | `{"kind":"gated"}` — one receipt per Stop-gate attempt |
| Stopped by the loop or stuck guard (`gate-failed`) | The attempt receipts already written stand; no extra record |
| Skipped: nothing changed | `{"kind":"not-checked","reason":"no-change"}` |
| Skipped: no checks and no requirements | `{"kind":"not-checked","reason":"no-checks"}` |
| The edition has no gate step, or the user left Notched out of the message (limitation `skipped-by-user`) | `{"kind":"not-checked","reason":"no-gate-step"}` |
| The session ended without a stop | `{"kind":"not-checked","reason":"session-ended"}` |
| A new prompt arrived before the run stopped | `{"kind":"not-checked","reason":"superseded"}` |

**Why not-checked is UNKNOWN.** `PASS`, `FAIL`, and `UNKNOWN` have fixed meanings, and a run nobody checked must not read as success. Treating it as UNKNOWN alone would also make it indistinguishable from "Notched checked and could not tell", so the `outcome` says plainly that no check happened. A not-checked receipt always has `gate.verdict: "UNKNOWN"` (never PASS), no verification results, and a `gate.summary` that names the reason in plain words ("Not checked: nothing changed during this run."). Requirements are listed as declared but as UNKNOWN, and the limitations say that nobody ran checks.

Not-checked receipts are built through the normal Core path (`prepareLocalRun` → `finalizeLocalRun` with no checks), so they use the same canonicalization, SHA-256 digest, and `attestation: none` as any other local receipt. They are written to the same folder as `<runId>.not-checked.receipt.json` with `wx`, and the run record keeps the path in `gate.receiptPath`. A run that already has a receipt keeps it; a write failure is recorded on the run as `receiptProblem` and never breaks the hook.

## Envelope

```json
{
  "receipt": {
    "schemaVersion": "1.1",
    "runId": "<generated UUID>",
    "execution": {
      "mode": "local",
      "startedAt": "2026-11-28T10:00:00.000Z",
      "completedAt": "2026-11-28T10:05:00.000Z",
      "agent": { "id": "codex", "version": "<observed or omitted>" },
      "adapter": { "id": "codex", "version": "0.1.0" },
      "runtimeVersion": "<observed Codex version>"
    },
    "profile": {
      "id": "local-codex-review",
      "version": "1.0",
      "intensityId": "balanced",
      "packageHash": "sha256:<64 lowercase hex>"
    },
    "requirements": [],
    "rules": [],
    "evaluators": [],
    "evidence": [],
    "gate": { "verdict": "UNKNOWN", "summary": "No checks supplied." },
    "limitations": ["Local receipt has no Notched server signature or attestation."],
    "steps": []
  },
  "integrity": {
    "algorithm": "sha256",
    "canonicalization": "RFC8785",
    "digest": "sha256:<64 lowercase hex>"
  },
  "attestation": {
    "status": "none",
    "reason": "local-receipt-not-server-attested"
  }
}
```

The example is abbreviated; the CLI requires full typed fields for any results, evidence records, steps, and execution metadata.

## Strict schema validation

`createLocalReceipt` and `verifyLocalReceipt` share one strict validator (`validateReceiptContent` in `@notched/receipts`):

- Unknown fields are rejected at every level of the receipt and envelope. There is no field for credentials, Profile instructions, or source snapshots, so such content cannot be attached under an extra key.
- Every field typed as a string must be a non-empty JSON string; objects, arrays, numbers, and empty strings are rejected. This includes optional fields such as `model`, `provider`, `claim`, `scope`, `mediaType`, `parentId`, and each `limitations` entry.
- Statuses, verdicts, Gate sources, and `execution.mode` are closed enumerations. Timestamps are ISO 8601 UTC. Hashes are `sha256:<64 lowercase hex>`. Profile and intensity IDs are stable technical IDs and versions are `MAJOR.MINOR`.
- Cross-field rules: evidence refs are unique and every result ref resolves to an evidence entry; Requirement and Rule results are required; an evaluator's `result.id` equals its `id`; Gate expectations are unique; step IDs are unique, parents exist, and parent links have no cycles; `completedAt` does not precede `startedAt`.
- A caller cannot set `schemaVersion` or `execution.mode`; local creation writes `1.1` for caller-created receipts and `1.2` for Core-finalized and observed receipts. Every 1.1 and 1.2 evidence entry requires provenance. The low-level creator rejects `notched-observed`; Core's observed path accepts only original in-process runner results.
- Schema 1.2 requires `outcome`. A not-checked outcome with any Gate verdict other than UNKNOWN is rejected, as are verification results, verification Gate expectations, and any requirement, Rule, or evaluator result that is not UNKNOWN. A gated outcome carries no reason. Schema 1.0 and 1.1 receipts must not contain `outcome`.
- Observed provenance fields must agree with the result: PASS/FAIL carries an exit code, UNKNOWN carries a reason, and a referenced check must exist in the receipt's verification results.
- The verifier accepts legacy 1.0 content and interprets its evidence as `caller-reported` without changing legacy content before digest verification. Existing 1.0 and 1.1 receipts verify unchanged.
- In-process callers may pass `undefined` for optional properties; they are omitted. Free-text fields remain caller-written and must still be kept free of secrets.

`createLocalReceipt` throws on invalid input. `verifyLocalReceipt` never throws: malformed input returns `valid: false` with a reason.

The validator checks shape and internal consistency. It does not check that the Gate verdict follows from the results. `finalizeLocalRun` computes the verdict with the Core Gate; the low-level `createLocalReceipt` / `receipt create` path records the caller's verdict as supplied.

## Exact integrity/signature scope

- The integrity digest covers exactly the `receipt` object. It excludes the sibling `integrity` and `attestation` fields.
- The canonical representation is RFC 8785 JSON Canonicalization Scheme. The implementation is a local implementation of that scheme. Since 2026-12-03 it is tested against the RFC authors' official vectors (vendored from mstamp): the official input/output files byte for byte, the Appendix B number samples, and the SHA-256 of the first 1000 lines of the ES6 number corpus (`packages/receipts/test/rfc8785Vectors.test.ts`). The full 100-million-line number corpus is not run.
- Hashes use `sha256:<lowercase hex>`.
- The future signing interface receives the canonical bytes of the complete `receipt` object plus its SHA-256 digest. This includes `schemaVersion`, execution, Profile reference/hash, all results, evidence hashes, Gate verdict, limitations, and steps.
- The future signature metadata must identify issuer kind and ID, algorithm, key ID, and signature bytes. The signature is outside the receipt payload to avoid circularity.
- Any changed signed field changes the canonical bytes and must make verification fail. A change to envelope `integrity` or `attestation` alone is not covered by the receipt signature; verifiers must recompute the digest and verify the signature metadata separately.

No signing implementation currently consumes this interface. Local `receipt verify` validates the strict local receipt schema and recomputes the content hash; it explicitly says there is no issuer signature.

The local digest is stored in the same envelope as the content it covers and is not keyed. It detects accidental changes (corruption, or an edit that was not rehashed), but it does not prevent deliberate tampering: anyone who can edit the file can change the content and recompute the digest. Tamper resistance needs a digest held where the editor cannot change it, or an issuer signature; local receipts have neither.

## Independent identity claims

- **Profile package hash:** says which package content was selected.
- **Profile publisher proof:** would identify the publisher; not implemented.
- **Receipt content digest:** detects modification when independently recomputed.
- **Receipt signature:** would identify an issuer and bind the receipt content; not implemented.
- **Evaluation correctness/completeness:** neither a digest nor signature proves the evaluator was correct or the evidence complete.

The Profile package and execution receipt are different objects and need separate verification procedures.
