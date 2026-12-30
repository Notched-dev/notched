# Receipt format 2 (design and reader, 2026-12-03)

The goal: a receipt format that is fit for the future. Receipt 1.x ([receipt-format.md](receipt-format.md))
was built for one case: a local run, one agent, unsigned, read by the same version of Notched that wrote it. Format 2
is built for what is planned next, without breaking what a receipt already promises.

**State:** built and tested in `@notched/receipts` (`src/v2/`). **Since 2026-12-03 Notched writes 2.0**: the Claude
Code hook's gated and not-checked receipts, `notched receipt create`, and `notched local complete`. Desktop and
`notched receipt verify` read both 2.x and 1.x. Receipts already on disk stay 1.x and keep verifying as 1.x. The copy
of Notched installed on a machine writes 2.0 only after it is rebuilt and reinstalled.

How the writers do it: Core still composes and validates a run's results in the 1.2 content shape (its rules for
observed evidence, outcomes, and the Gate live there). `receiptEnvelopeV2FromLocal` (`src/v2/fromV1.ts`) turns that
validated content into 2.0 content when the file is written. The hook gives it the real run id and attempt number,
and attempt 2 onwards names the previous attempt's receipt by digest (`run.previousReceipt`).

## The run's model calls (since 2026-12-04)

The hook's receipts list every model call Notched made for the run, one step each, with the provider, the model
that answered, tokens, duration when measured, and who paid (`apps/claude-code-hook/src/modelSteps.ts`):

| Step id | `kind` | Where the calls come from | In which receipt |
|---|---|---|---|
| `council-triage` | `triage` | Council's triage decision (for example Jev) | attempt 1 (or the not-checked receipt) |
| `council` | `council` | each Council member call, retries included | attempt 1 |
| `council-grounding` | `grounding` | the grounding check on Council's to-dos | attempt 1 |
| `supervisor-look-N` | `supervisor-look` | a model looking at a tool call a rule flagged | the first receipt after the look |
| `final-review` | `claims-review` | Supervisor's final review of the agent's claims | the attempt it ran in |
| `profile-<block>` | `evaluator` | a Profile's evaluator | the attempt it ran in |

So adding up a run's receipts counts every call once. What the steps say and do not say:

- **Who paid.** A call with the user's own key is `billing: own-key`, with `costUsd` when the provider reported a
  cost. Jev reports none, so its calls have tokens and no cost: nothing is estimated. A call on Notched Hosted is
  `billing: plan` with its `allowanceShare` (a share of the plan's allowance, never money) and no tokens. A step
  whose calls all went to Hosted is `executor: hosted`; any other step is `local` (in a step that used both, each call
  still says who paid), and a run with both kinds of step is `mixed`: the writer works `mode` out from the steps.
- **Status.** For an evaluator, the step's status is its verdict. For the others it says whether the step answered:
  PASS when it did, UNKNOWN when it failed or was cut short. It never says the work is right.
- **Times.** Measured for the final review, evaluators, and looks. Council's record keeps durations, not clock times,
  so its steps start at the run's start and follow one another by duration.
- **Not here:** the coding agent's own model calls. Claude Code does not tell its hooks about them.

## What it has to survive

| Coming | What a receipt then needs |
|---|---|
| Hosted | A signature from Notched's server, and room for the user's own (device, organization) signatures too. |
| Mixed flows | Where each step ran (local, hosted), not one mode per receipt. |
| Cost visibility | Per model call: provider, model, tokens, and billing: money only for the user's own key, a share of the allowance on a plan. |
| Receipts read years later, by older or newer software | Rules for what a reader does with fields it does not know. |
| Teams and third parties | Machine-readable limitations, shareable receipts that leak nothing guessable, proof of when. |
| Research and evidence retention | Evidence that can expire while the receipt stays. |
| Task Contracts | A link to the agreed task by ID and digest. |

## Principles

1. **One content object, one digest.** The digest is SHA-256 over the RFC 8785 canonical `receipt`. Everything else
   (signatures, timestamps) names that digest and sits outside it, so it can be added later without changing it.
2. **Claims stay separate.** Content integrity (the digest), issuer identity (each signature), time (only a timestamp
   proves it), package integrity (`packageHash`), and publisher identity (a publisher proof, outside the receipt) are
   different claims. A signature never makes a verdict right.
3. **PASS, FAIL, UNKNOWN never change.** No version adds a status. A reader that cannot interpret a receipt shows
   UNKNOWN, never PASS.
4. **Old readers degrade, they do not guess.** A newer receipt is still verified; what a reader does not understand is
   listed, and a part marked critical that it does not understand makes the verdict UNKNOWN for that reader.
5. **Writers are strict.** A writer only writes the minor it fully knows, and unknown fields are refused, so content
   such as prompts or credentials cannot ride along under an extra key.
6. **No content.** No credentials, Profile prompt text, prompts, or source. Things a receipt must refer to without
   holding (the prompt) are salted commitments.

## Envelope

```json
{
  "format": "notched.receipt/2",
  "receipt": { "schemaVersion": "2.0", "...": "..." },
  "integrity": { "algorithm": "sha256", "canonicalization": "RFC8785", "digest": "sha256:<hex>" },
  "signatures": [
    { "issuer": { "kind": "device", "id": "laptop-1" }, "keyId": "device-2026", "algorithm": "ed25519",
      "signedAt": "2026-12-03T10:06:00.000Z", "value": "<base64>" }
  ],
  "timestamps": []
}
```

`format` lets any tool recognise the file. 1.x envelopes have no `format` field; each verifier refuses the other's
envelopes rather than misreading them.

## Content (schema 2.0)

The normative field list is [`packages/receipts/src/v2/spec.ts`](../packages/receipts/src/v2/spec.ts); the JSON
Schema generated from it is [`packages/receipts/schema/receipt-2.0.schema.json`](../packages/receipts/schema/receipt-2.0.schema.json)
(`pnpm notched receipt schema --out <file>` regenerates it; a test fails if the two differ).

| Field | What | New in 2 |
|---|---|---|
| `schemaVersion` | `2.<minor>` | |
| `receiptId` | UUID, one per receipt (per stop attempt) | yes |
| `run` | `id`, `attempt`, `flowId`, `previousReceipt` (digest of the previous attempt's receipt) | attempt chain |
| `producer` | The software that composed it: `notched-core` or `notched-hosted`, name, version. Not a trust claim. | yes |
| `mode` | `local`, `hosted`, `official-byok`, or `mixed`; must agree with the steps' executors. `official-byok` is reserved: Official BYOK was dropped on 2026-12-05 and nothing writes it, but readers accept it | `mixed` |
| `outcome` | `gated`, or `not-checked` with a reason (as 1.2) | |
| `time` | `startedAt`, `completedAt`: reported, not proven | |
| `agent` | Agent id and version, adapter, runtime version | |
| `profile` | id, exact version, intensity, package hash, optional `publisher` (a belief, not a proof) | publisher |
| `taskContract` | `id` and `digest` of the agreed task, when one exists | yes |
| `steps` | Each step's `kind`, `executor`, times, status, and its model `calls` | executor, calls |
| `steps[].calls[]` | provider, model, tokens, duration, `billing`: `own-key` (with `costUsd`), `plan` (with `allowanceShare`), or `unknown` | yes |
| `requirements`, `rules`, `evaluators`, `verification` | Results as in 1.2 (`verification` always present) | |
| `evidence` | ref, SHA-256, media type, provenance (as 1.1), `keptUntil` | `keptUntil` |
| `commitments` | Salted commitments (`hmac-sha256`) to content the receipt must not hold, by subject (`prompt`) | yes |
| `gate` | Expected findings, verdict, summary | |
| `limitations` | `{ code, text }`: stable codes for machines, text for people | codes |
| `extensions`, `critical` | Named additions and the ones a reader must understand | yes |

## Compatibility

Version numbers mean:

- **Minor (2.0 → 2.1):** only additions: optional fields, new values of open enumerations, new union variants. Every
  2.0 meaning holds.
- **Major (2 → 3):** a meaning changes. A 2.x reader refuses 3.x content (it can still say whether a known `integrity`
  block matches).

A reader that knows 2.N, given a 2.M receipt:

| Case | What it does |
|---|---|
| M ≤ N | Strict: an unknown field or value is an error. |
| M > N | Verifies the digest and signatures exactly the same. Checks every field it knows. Lists unknown fields, values of open enumerations, and union variants as *not understood* (`understood: partial`). |
| Any | A value outside PASS/FAIL/UNKNOWN (or another `stable` enumeration) is an error, in every version. |
| Any | An extension it does not know is *not understood*. If that extension is listed in `critical`, `understood` is `none` and the verdict it may show is UNKNOWN. |

`verifyReceiptV2` returns `verdictForReader`: the receipt's verdict only when the content matches its digest, no
signature is bad, and nothing critical is beyond the reader. Desktop and any other reader should show that, not
`receipt.gate.verdict` directly.

## Extensions

`extensions` holds named objects (dotted names: `notched.research`, `acme.billing`). The content belongs to the
extension's owner; the digest and signatures cover it like everything else. A writer marks an extension `critical`
only when ignoring it would mislead (for example an extension that changes what the verdict covers), and only for
extensions it knows itself. Extensions let teams, hosted features, and later Notched versions add data without a
format change; anything general should become a field in the next minor instead.

## Signatures and time

A signature covers a small **statement**, not the receipt itself:

```json
{ "type": "notched.receipt-signature/1", "receiptDigest": "sha256:…", "issuer": { "kind": "notched", "id": "…" },
  "keyId": "…", "algorithm": "ed25519", "signedAt": "…" }
```

canonicalized with RFC 8785. So several issuers can sign the same receipt independently and at different times; the
signature covers who signed, with which key, and the time they claim. Issuer kinds: `notched` (Hosted), `self-hosted`, `device` (the user's own key), `organization` (a team's control plane), `other`.

What each proves: a `device` signature proves only that whoever holds that key signed it, which for a local receipt is
the user, so it adds no independence (mstamp's README makes the same point). A `notched` signature is the independent
one, for runs Notched's server executed or observed. `signedAt` is still a claim; `timestamps` is reserved for
third-party proof of time over the digest (for example RFC 3161, which mstamp's decision log also names) and is not
produced yet.

Ed25519 with Node's built-in crypto is provided behind `StatementSigner` / `StatementVerifier`
(`src/v2/ed25519.ts`); another implementation can replace it. A verifier without a key for a signature reports it
`not-checked`, never valid. Keys must stay published after rotation, or old receipts stop verifying.

## Evidence that expires

An evidence entry keeps its SHA-256 for good. `keptUntil` says when the producer will delete the content behind it
(the check log, a research capture). After that the receipt still shows what the content was,
by hash, and anyone who kept a copy can prove it matches.

## Commitments instead of hashes for private content

1.x names the prompt only in its run record, as a plain SHA-256. A plain hash of a short prompt can be guessed by
hashing candidates. A 2.0 commitment is `HMAC-SHA256(salt, content)` with a random salt of at least 16 bytes that
stays with the producer. The receipt can be shared; later the user can open it by revealing salt and prompt.

## Limitation codes

Every receipt lists what it does **not** establish: "the requirement results are the agent's own report", "the prompt
is not recorded", "a model judged this, it is not proof". In 1.x these were sentences only. A sentence is fine for a
person, but software can't count or filter on wording that changes. So in 2.0 each entry is `{ code, text }`: the
`text` is for people and may be reworded, the `code` is for software (Desktop filters, team reports, research counts)
and keeps its meaning once published.

The first list (22 codes), in [`packages/receipts/src/v2/limitations.ts`](../packages/receipts/src/v2/limitations.ts):

| Code | Means |
|---|---|
| `requirements-self-reported` | Requirement results are the agent's own report; Notched did not verify them. |
| `pass-by-report-only` | A requirement is PASS only on the agent's report; no passing check supports it. |
| `no-task-requirements` | The run had no to-dos to hold the agent to; only the checks were gated. |
| `advisory-todos` | To-dos were planned as guidance; the gate did not hold the agent to them. |
| `requirement-waived` | The agent waived a requirement as out of scope; not verified. |
| `requirement-replaced` | A later message of the user changed a to-do, so a newer one took its place; a model judged that it did (added 2026-12-24). |
| `report-problem` | The agent's requirement report was missing, invalid, or waived everything. |
| `prompt-not-recorded` | The prompt text is not in the receipt. |
| `triage-said-no-change` | Council's triage judged the prompt as asking for no change, yet files changed. |
| `checks-not-run` | The project's checks were not run at the stop. |
| `checks-detected` | No check config; Notched ran checks it found in the project's files. |
| `weak-change-detection` | Git did not cover the whole project: changes were seen in one repository below it, or from files' sizes and times (added 2026-12-23). |
| `changes-not-seen` | Notched could not tell which files changed in the run, so a reviewer saw no changes (added 2026-12-23). |
| `checks-reused` | A check was not run again: its PASS on a byte-identical working tree (by git tree) was reused, with that run's log as evidence (added 2026-12-07). |
| `tests-removed` | Test files that existed when the run started were gone at the stop, so the checks no longer cover them (added 2026-12-22). |
| `tests-switched-off` | Tests were skipped, narrowed with `.only`, removed, or left with fewer assertions inside files that are still there (added 2026-12-22). |
| `checks-changed` | A check that was there when the run started was changed to run something else, or removed, or a script or test-runner setting it runs from was changed. Names the check or file, not the command (added 2026-12-22). |
| `not-checked` | Notched did not check this run at all; the text says why. |
| `nothing-verified` | No check ran and no result in the receipt was verified (split from `not-checked` on 2026-12-04, before any release). |
| `evidence-not-fetched` | Evidence the agent reported is named by reference; Notched did not read it. |
| `gate-unknown` | A required finding could not be established. |
| `gate-fail` | A required finding failed. |
| `model-judgment` | A verdict in the receipt is a model's judgment over the evidence it was sent, not proof. |
| `claims-unconfirmed` | The review could not confirm some PASS claims (not blocking in this Profile). |
| `non-blocking-result` | A step did not pass, but this Profile does not block on it. |
| `check-matched-by-role` | A check the Profile requires (such as `test`) was matched to the project's only check that does that job under another id (such as `test-suite` running `pnpm test`); added 2026-12-18. |
| `step-skipped` | A stop step did not run because its condition did not hold. |
| `shared-working-tree` | Other agents' changes during the run are in the same diff. |
| `evidence-shortened` | A reviewer saw a shortened diff or check output. |
| `capability-unavailable` | An optional Profile step could not use an adapter capability. |
| `other` | A sentence no code covers yet. Notched's own writers never produce it; a test fails if they do. |
| `said-by-v1`, `converted-from-v1` | Only in receipts converted from 1.x (below). |

Two 1.x sentences are gone because 2.0 says them with a field: "Local receipt has no Notched server signature or
attestation" (the `signatures` list is empty) and "Stop-gate attempt N for Notched interception run ..." (`run.id`
and `run.attempt`). A code is never reused for another meaning; a new kind of sentence gets a new code.

## What each version holds

| | 1.0 | 1.1 | 1.2 | 2.0 |
|---|---|---|---|---|
| Written by Notched | until 1.1 | caller-created receipts | until 2026-12-03 | **now** |
| Run identity | `runId` (attempt folded in: `<run>-attempt-N`) | same | same | `receiptId`, `run.id`, `run.attempt`, `run.previousReceipt` |
| `flowId` | yes | yes | yes | in `run` |
| Who composed it | - | - | - | `producer` |
| Where it ran | `execution.mode` (`local`) | same | same | `mode`, incl. `mixed`, checked against steps |
| Times, agent, adapter, runtime | in `execution` | same | same | `time`, `agent` |
| Model | one `model` + `provider` | same | same | per step `calls`, with tokens and `billing`: Council, review, evaluators, looks |
| Profile | id, version, intensity, package hash | same | same | + optional `publisher` |
| Task contract link | - | - | - | `taskContract` |
| Was it checked at all | - | - | `outcome` | `outcome` |
| Requirements, Rules, evaluators | yes | yes | yes | yes |
| Observed check results | - | `verification` | `verification` | `verification` (always present) |
| Evidence | ref + hash | + `provenance` | + `provenance` | + `keptUntil` |
| Private content (e.g. prompt) | - | - | - | salted `commitments` |
| Gate | expected, verdict, summary | same | same | same |
| Steps | id, parent, times, status | same | same | + `kind`, `executor`, `calls` |
| Limitations | sentences | sentences | sentences | `{ code, text }` |
| Extensions | - | - | - | `extensions`, `critical` |
| Envelope | `integrity` + `attestation: none` | same | same | `format`, `integrity`, `signatures[]`, `timestamps` |
| A newer version | rejected | rejected | rejected | read; unknown parts listed |

None of them holds credentials, Profile prompts, prompt text, or source code.

## From 1.x

`receiptV2FromV1` maps a stored 1.x receipt into 2.0 content, as a new receipt about the same run (the 1.x file stays
the original and is named by digest in a `converted-from-v1` limitation). What 1.x cannot say is stated, not invented:
steps get kind `step` and the run's executor, the single model becomes one call with billing `unknown`. Unlike the
writer, a conversion keeps every old sentence: each gets its code, or `said-by-v1` when none fits. Test coverage
includes a 1.2 not-checked receipt mapped and verified.

## Signers: the Notary, and no device key for now (2026-12-03)

**Hosted signs through a separate Notched Notary service,** which other things can use too. Not Hosted's own process: one service with its own keys, key
publication, and rotation, that Hosted calls to sign its receipts and that other things can use too (Notched receipts
from a team, and, if it is ever built, mstamp-style API-call receipts).
Format 2 needs nothing new for this: a Notary signature is one more entry in `signatures`, with `issuer` naming the
Notary. Not built.

**Local receipts get no device key, for now.** What a device key would and wouldn't do:

- It proves "someone holding this machine's key signed this content". That catches an edit made later by someone
  without the key, such as a changed receipt in git, a PR, or CI artifacts.
- It adds no independence. The key is the user's, so it says nothing a reader couldn't already assume about a receipt
  the user handed them. It does not make a verdict correct.
- The coding agent runs as the same user as Notched. A key in a file is a key the agent can read and use, so a signed
  receipt could be forged by the very agent it supervises. Only a key in the OS keystore or a TPM that asks for the
  user's presence avoids that, and that means a prompt at every stop.
- It links every receipt to one machine, which is a privacy cost when receipts are shared.
- Keys need backup, rotation, and a way to say "this key was lost"; otherwise old receipts become unverifiable or a
  stolen key keeps signing.

So the cost is real and the gain is small today. Revisit when teams need receipts from members' machines (a team key
in the control plane) or when the Notary can countersign. Format 2 already allows a `device` issuer, so nothing has
to change in the format to add it later.

## Open questions

- **Timestamps.** Which timestamp authority, if any.
