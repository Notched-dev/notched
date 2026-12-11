# Notched architecture

## Product boundary

Notched is a methodology, supervision, and verification layer around an existing coding agent. It is not an IDE or a coding model. The coding agent and its adapter perform the work; Notched describes the process, checks what the runtime can support, evaluates supplied results, and records evidence.

The major responsibilities are:

- **Council:** interpret the task and create checkable Task Requirements.
- **Builder:** perform the implementation through an existing coding agent.
- **Supervisor:** observe progress and intervene when the selected methodology calls for it.
- **Jev:** provide targeted reasoning support when configured and available.
- **Evaluators:** assess requirements, Rules, and verification evidence.
- **Gate:** apply Notched's consistent PASS/FAIL/UNKNOWN semantics.
- **Profiles:** package a complete methodology and its intensity variants.
- **Rules:** preserve project, team, and user constraints across Profiles and execution modes.
- **Receipts:** record what was reported, what was checked, and what remains unknown.

Those roles are product concepts; most do not have an executing runtime in this reconstruction yet.

## Runtime flow implemented today

```mermaid
flowchart LR
  P[Profile package + exact selection] --> R[Profile validation and package hash]
  A[Adapter identity and observed capabilities] --> F[Preflight]
  R --> F
  F -->|missing mandatory capability| B[Blocked: do not start]
  F -->|ready| X[Existing agent performs work outside Core]
  X --> I[Caller supplies results and evidence references]
  I --> C[@notched/checks runs committed project checks]
  C --> G[Notched Gate: PASS / FAIL / UNKNOWN]
  G --> E[Local receipt 1.1 with provenance and canonical SHA-256]
```

Core does not invoke the model or execute Profile instructions. `prepareLocalRun` resolves the Profile and performs preflight; the existing coding agent then operates outside the package. `completeLocalRun` runs root-configured checks through `@notched/checks`, combines those observed results with caller-reported findings, applies the Gate, and creates the local receipt. `finalizeLocalRun` remains a caller-reported-only composition API.

## Package map

See [monorepo structure](./monorepo.md) for package ownership and dependency direction. The short version:

- `@notched/contracts`: shared statuses, adapter descriptions, Gate identifiers, and canonical JSON.
- `@notched/profiles`: Profile schema, validation, version/intensity resolution, package hashing.
- `@notched/rules`: Task Requirement and external Rule input types.
- `@notched/verification`: Gate decision semantics.
- `@notched/receipts`: receipt schema, local receipt integrity, and signer/verifier interfaces.
- `@notched/checks`: strict project-check configuration, shell-free process runner, and bounded output evidence.
- `@notched/models`: vendor-neutral provider boundary plus own-key OpenRouter and constrained TypeSafe Jev adapters.
- `@notched/council`: Cheap-tier requirement proposals, Judge merge, strict output validation, budgets, and agent context lines.
- `@notched/supervisor`: independent model review of builder PASS claims against caller-collected evidence; outputs findings without retaining or returning the evidence payload.
- `@notched/core`: preflight and local-run composition.
- `@notched/adapter-codex`: records the Codex adapter identity and capabilities supplied by the caller.
- `@notched/adapter-claude-code`: Claude Code command hooks. It logs session events and blocks file tools on protected paths, and claims those capabilities only when the hooks are configured. See [Claude Code adapter](claude-code-adapter.md).
- `@notched/cli`: command-line surface in `apps/cli`.

The package manifests currently export TypeScript source for workspace use and are private. Build output, independent release versions, and published packages are future work.

## Independent dimensions

The product must keep these choices separate:

1. **Core availability:** local Core can work without a Notched account or server.
2. **Account and entitlement:** account state may control access to services, but it must not disable local Core.
3. **Profile:** open-source, user-customized, or Official proprietary Profile.
4. **Execution mode:** Local or Hosted (Official BYOK was dropped on 2026-12-05).
5. **Provider/model:** selected independently where the execution mode permits it.

Hosted means Notched pays for inference and keeps an Official Profile server-side; a user who needs more buys extra allowance on top of their plan. Official BYOK (the user's key used through Notched's servers) was dropped on 2026-12-05. A future flow can compose steps across modes; each step must retain its own executor and trust level.

## Trust and evidence claims

These claims must not be collapsed into one `verified` flag:

| Claim | Current mechanism | What it establishes |
| --- | --- | --- |
| Profile package integrity | SHA-256 of canonical Profile JSON | Which package contents were selected |
| Profile publisher identity | `ProfilePackageVerifier` boundary only | Not implemented; a package hash alone does not authenticate a publisher |
| Local receipt integrity | SHA-256 of canonical `receipt` object, stored in the same file | Detects accidental changes; does not prevent deliberate tampering, because anyone who can edit the file can recompute the digest |
| Receipt issuer identity | `ReceiptSigner` / `ReceiptVerifier` boundary only | Not implemented; local receipts have no Notched signature |
| Evaluation correctness | None | A signature cannot prove an evaluator or Gate verdict was correct |
| Evidence provenance | Receipt 1.1 marks each item `notched-observed` or `caller-reported`; check records include command outcome | Establishes whether this Core runner observed a configured process result; it does not establish that a check is complete or sufficient |
| Evidence completeness | Caller-reported refs and hashes plus configured check outputs | Core does not fetch arbitrary evidence or establish that all relevant evidence was collected |

The signing interface is deliberately independent of mstamp. The Core can later accept a suitable signer without adopting mstamp's API or service assumptions.

## Execution modes and receipt trust

| Mode | Intended receipt | State in this repo |
| --- | --- | --- |
| Local Open-source/Custom Profile | Locally stored content-hashed receipt; no Notched server attestation | Local receipt generation and integrity verification exist |
| Official Hosted | Notched-signed receipt; Official Profile remains server-side | Not implemented |
| Mixed flow | Composed receipt refers to per-step receipts and preserves each step's executor and trust | Only `flowId` and step relationship fields are modeled; composition is not implemented |

No Local result may be represented as server-executed or Notched-attested because it shares a `flowId` with a hosted step.

## mstamp assessment and boundary

mstamp is an independent TypeScript project, not a Notched package. The inspected public repository contains a published `@mstamp/protocol` package (version `0.1.1`) with RFC 8785 canonicalization, SHA-256 hashing, redaction, validation, API-call interception, a local receipt store, and cloud transport. The repository also contains backend source for Ed25519 receipt signing, public-key and verification endpoints, tenant-scoped storage, and migrations, plus corresponding tests.

The mstamp README says the protocol is pre-release and not frozen; the backend package is not published and no hosted service is running. The README also calls out the lack of an external cryptographic review of its canonicalization and signing path. The source and tests are a reason to evaluate it, not a reason to skip interface isolation or security review.

## Deliberate non-goals for this slice

- No login, entitlement API, official Profile library, or hosted executor.
- No Desktop app, context collector, optimizer, persistent Profile store, or account system.
- No model calls, Council/Supervisor/Builder/Evaluator agent implementation, or independent evaluation execution.
- Council v1 plans Claude Code prompts through the hook (`--council`). Supervisor v1 is the final claim review only and is not yet wired into the Stop gate; live supervision v1 (`apps/claude-code-hook --supervise`) blocks or nudges tool calls with deterministic rules; model-based supervision does not exist yet. No Builder or evaluator model runtime exists.
- No Codex hook, transcript capture, or automatic pre-action enforcement.
- No signing keys, trust root, key rotation/revocation, Notched signature, or mstamp dependency.
- No proof that referenced files existed, were inspected, or were sufficient; evidence content is not fetched by Core.
- No immutable published Profile registry yet. Package hashes distinguish contents, but version immutability needs storage and publication rules.

These are not hidden features. Add them only with an explicit package boundary, capability contract, and receipt semantics.
