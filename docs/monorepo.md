# Monorepo structure

Notched uses one Git repository with multiple workspace packages. The goal is independent boundaries and coordinated changes, not a folder for every future idea. This avoids premature multi-repository release and permissions overhead while keeping the Core replaceable from the eventual desktop and services.

## Current layout

```text
apps/
  cli/                         CLI surface
  claude-code-hook/            Claude Code hook entry with the Core-backed Stop gate
packages/
  contracts/                   shared types and canonical JSON
  core/                        preflight and local-run composition
  profiles/                    Profile package validation and selection
  rules/                       Task Requirements and external Rule inputs
  verification/                Gate semantics
  receipts/                    receipt schema, integrity, signing boundary
  home/                         Notched's per-machine folder (~/.notched): where shared settings and keys live
  checks/                       strict check config, checks found in a project's own files, shell-free runner
  models/                       model provider boundary and OpenRouter/Jev adapters
  council/                      Cheap-tier Task Requirement orchestration
  picker/                       local project signals and Profile edition recommendations
  supervisor/                   independent review of builder claims against supplied evidence
  adapters/
    codex/                      Codex adapter descriptor
    claude-code/                Claude Code hooks: event log, protected file tools
docs/
  architecture.md
  cli.md
  profile-format.md
  preflight-and-gate.md
  receipt-format.md
```

## Dependency direction

```mermaid
flowchart TD
  Contracts[contracts]
  Profiles[profiles] --> Contracts
  Rules[rules] --> Contracts
  Verification[verification] --> Contracts
  Receipts[receipts] --> Contracts
  Checks[checks]
  Receipts --> Checks
  Home[home]
  Models[models] --> Home
  Council[council] --> Models
  Council --> Home
  Council --> Rules
  Picker[picker] --> Profiles
  Picker --> Checks
  Supervisor[supervisor] --> Models
  Supervisor --> Home
  Profiles --> Home
  CLI[apps/cli] --> Contracts
  Hook[apps/claude-code-hook] --> Core
  Hook --> ClaudeCode
  Core[core] --> Profiles
  Core --> Rules
  Core --> Verification
  Core --> Receipts
  Core --> Checks
  Codex[codex adapter] --> Contracts
  ClaudeCode[claude-code adapter] --> Contracts
  CLI --> Core
  CLI --> Council
  CLI --> Picker
  CLI --> Codex
```

The implementation may add workspace dependencies as boundaries become real. Keep the graph one-way: packages must not import `apps/`; adapter packages implement contracts rather than owning Core behavior; `contracts` stays small and dependency-free. The current `@notched/core` composition depends on the domain packages; the domain packages do not import Core.

`@notched/models` uses native `fetch` and has no dependency on Core or provider SDKs. `@notched/council` depends on the provider interface and `@notched/rules`; it can be called without changing Core's deterministic, offline path. Claude hook wiring is intentionally separate.
`@notched/supervisor` depends only on `@notched/models`; it accepts evidence supplied by a caller and does not import hook or app code.

## Future locations, only when implemented

- `apps/desktop`: desktop GUI; communicate with Core through a defined API.
- `packages/adapters/dsh`: a separate adapter package after capability discovery.
- `packages/context`: local project context collection and controls for what leaves the machine.
- `packages/optimization`: context/token optimization if it has an independent contract.
- `services/api`: account and entitlement API.
- `services/hosted-runtime`: remote execution.
- `services/library`: Official Profile distribution; proprietary contents remain server-side.
- `services/notary`: future receipt attestation service, if the trust and key custody model is accepted.
- `experiments/`: isolated research not required by the shipped runtime.

Do not create empty folders just to reserve names. Do not split mstamp into this repository; it remains a separate project.

## Workspace package policy

- Workspace packages are private and source-exported while the boundaries are changing.
- Publishing, independent versioning, package build output, and public licensing are not configured yet.
- Root-level scripts and one lockfile should manage reproducible local development once dependencies are installed.
- A package boundary should have an owner, public API, dependency direction, and reason to exist.
- Desktop and hosted services must not import each other's implementation details.
