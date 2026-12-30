# Profile package format

## Purpose

A Profile is a self-contained methodology package. It describes the roles and steps used by its Council, Builder, Supervisor, Jev support, Evaluators, and Gate-facing verification approach. The runtime supplies external inputs: agent capabilities, models/providers, credentials, token/context limits, Task Requirements, external Rules, tests, and project tooling.

The current schema is an early local Core contract (`notched.profile/1`), not a published/frozen format. A Profile package may contain proprietary instructions, so keep the original package private where required. Receipts store its ID, exact version, intensity ID, and package hash, never its instructions.

## Example

```json
{
  "schemaVersion": "notched.profile/1",
  "id": "local-codex-review",
  "version": "1.0",
  "displayName": "Local Codex Review",
  "defaultIntensityId": "balanced",
  "intensityVariants": [
    {
      "id": "balanced",
      "label": "Balanced",
      "steps": [
        {
          "id": "council-requirements",
          "role": "council",
          "instruction": "Translate the task into checkable requirements.",
          "mandatory": true,
          "requiredCapabilities": ["workspace.read"]
        },
        {
          "id": "builder-change",
          "role": "builder",
          "instruction": "Implement the approved requirements.",
          "mandatory": true,
          "requiredCapabilities": ["workspace.read", "workspace.write"]
        },
        {
          "id": "evaluator-check",
          "role": "evaluator",
          "instruction": "Assess each requirement against recorded evidence.",
          "mandatory": true,
          "requiredCapabilities": ["workspace.read"]
        }
      ]
    }
  ]
}
```

The instructions above illustrate the data shape; this repository does not execute those instructions.

## Validation and resolution rules

- `id`, intensity IDs, step IDs, and `defaultIntensityId` must be JSON strings (values such as `null` or `["id"]` are rejected even though they would stringify to a valid ID) and are stable lowercase technical IDs (`a-z`, digits, `.`, `_`, `-`; first character is a letter).
- `version` is `MAJOR.MINOR`, such as `1.0` or `2.3`. Patch versions are not part of this format.
- Each published version is intended to be immutable. The current code validates and hashes packages but does not publish or persist versions, so immutability is not yet enforced.
- Each intensity has its own non-empty step list and stable technical ID. Display labels may change without changing the technical ID.
- Every step role must be one of `council`, `builder`, `supervisor`, `jev`, `evaluator`, or `gate`; `mandatory` must be an explicit boolean. Invalid or omitted values are rejected rather than treated as optional.
- `defaultIntensityId` must name a declared intensity. A caller may explicitly select another intensity by exact ID.
- Duplicate intensity IDs and duplicate step IDs within one intensity are rejected.
- Optional `metadata` may contain only `publisherId` and `description` (strings), `sector` (a stable id such as `general`, `web`, `data`), and `executionModes` (a non-empty list of distinct values from `local`, `hosted`; absent means local only). `official-byok` was accepted until Official BYOK was dropped on 2026-12-05; a Profile that still lists it is rejected with that reason. A `publisherId` is an unauthenticated label, not publisher proof.
- A mandatory step declares all adapter capabilities it needs. Preflight blocks the run if any are missing; it never silently skips a mandatory step.
- Optional steps with missing capabilities appear as warnings and must be recorded as limitations if execution continues.

## Hash and publisher identity

The package hash is `sha256:<lowercase hex>` over the complete Profile package canonicalized with RFC 8785. This includes internal instructions and metadata. The package hash identifies exact contents and changes when any included field changes.

A hash does not prove who published the package. Publisher identity/authenticity is a separate claim. `ProfilePackageVerifier` is only an interface boundary; no publisher signatures, trust roots, or key revocation are implemented.

## Step summaries

A step may carry an optional `summary` (at most 300 characters): a plain-words description of what the step does, shown in the Profile library and Desktop. The `instruction` stays the methodology text. For Official Profiles, which keep their instructions server-side, the summary is what users see.

## Step settings

A step may carry optional `settings`: a flat object of lowercase keys with string, number, or boolean values (at most 20; strings up to 200 characters). These are the first "block settings" of the planned flow builder. Whatever runs the step's role reads them, and a runner fails preflight on a value it does not understand for a key it knows.

Known today:

| Role | Key | Values | Meaning |
| --- | --- | --- | --- |
| council | `requirements` | `required` (default), `advisory` | `required`: the Gate holds the agent to every planned requirement. `advisory`: the to-dos guide the agent and are reported, but the Gate does not block on them. |
| supervisor | `review` | `live` (default), `final` | `live`: watch tool calls and block or nudge. `final`: at the stop, review the builder's PASS claims against the evidence. |
| supervisor | `block` | `contradicted` (default), `unverified` | With `review: final`: which claims block the stop. `contradicted` blocks claims the evidence conflicts with; `unverified` also blocks claims it does not support. |
| supervisor | `model` | `fast`, `balanced`, `strong` | With `review: final`: the kind of model the claim check runs on, as v2 blocks name one. Without it, the claim check uses the Supervisor's own model. |
| supervisor | `prefer` | a provider model id | With `model`: the model to use for the claim check (v2's `{ kind, prefer }`). Which model each kind means on a machine comes from its Supervisor settings (`kinds`), so a Profile carries the choice and every machine maps it through its own keys. |

## Library and project choice

`@notched/profiles` lists the Profile library with `listLibrary()`: **built-in** packages shipped in `packages/profiles/library/` and **installed** packages in the user's library folder (default `~/.notched/library`, one package per `.json` file). Every entry is validated and hashed; invalid files are listed separately and never offered. An installed package with the same ID and version as an existing one but different contents is rejected, because published versions are immutable.

A project's choice is `notched.profile.json` (schema `notched.project-profile/1`: `profileId`, `version`, `intensityId`), meant to be committed. `readProjectProfile` reads it strictly and `validateProjectProfileSelection` checks it against the library.

## Editions

Each intensity is a **fixed, named edition** of its Profile, not a setting to tune: it has its own steps and step settings, published together and hashed with the package. Users choose an edition as a whole.

- **Edition ID:** `publisher/profile-sector-intensity`, for example `notched/bugfix-proof-first-general-standard` (no publisher: `unpublished`; no sector: `general`). A Profile whose id is its sector says it once: `notched/general-standard`.
- **Edition name:** `Profile · Sector · Level`, where Notched's levels light, standard and strict show as Notch 1, 2 and 3 (`levelName`; the package label and id stay as published), for example "Bugfix: Proof First · General · Notch 2"; "General · Notch 2" when the Profile's name is its sector's.
- **Where it runs is not part of the name.** `executionModes` says where a Profile may run (an Official Profile whose instructions must stay protected lists only `hosted`); each receipt records how a run actually ran. One method keeps one name and one hash, so its research and run history stay together however it runs. Desktop and a store show the mode as a badge next to the name.
- The editions of one Profile share its version: they are researched, versioned, and published together.

`listLibrary` returns `sector`, `executionModes`, and each intensity's `editionId` and `editionName`.

Built in today (publisher `notched`, sector `general`, local; starting points, not researched Official Profiles):

- **General 1.0**, the default for a new machine, in three editions:

  | Edition | Steps |
  | --- | --- |
  | `notched/general-light` | Your agent; the Gate runs your checks. |
  | `notched/general-standard` (default) | Council plans to-dos that guide (advisory); Supervisor watches; the Gate runs your checks. |
  | `notched/general-strict` | As Standard, but the agent must account for every to-do (required), and Supervisor's final review checks its PASS claims against the evidence before it may finish (contradicted or unsupported claims block; needs `notched.supervisor.json`). |

- Five `notched.profile/2` Profiles for particular work, unmeasured so far: Bugfix: Proof First 1.1, Feature: Acceptance First 1.2, Refactor: Behaviour Locked 1.1, Tests: Behaviour Pins 1.1, Security: Threat First 1.1.

**Retired built-ins** live in `packages/profiles/library/retired/`: still listed (with `retired: true`) so projects that chose them and receipts that name them resolve, but Desktop's library shows one only while something uses it. Notched Core 1.0 and 1.1 (`notched/core-general-<edition>`) are retired: General 1.0 is Core 1.1 under a new name and id, so Core's name stays free for Notched's local engine.

From the release on, a published version never changes and every change is a new version.

The Claude Code hook follows the project's choice; see [the adapter](claude-code-adapter.md#profile-driven-runs). Desktop installs a Profile from a file (Library, then Add a Profile from a file): it shows what the package asks for before copying it into `~/.notched/library`. Official Profiles and a store are later sources.

## Format v2: a Profile as a flow of blocks (`notched.profile/2`)

Built: validation, hashing, the compiled graph, library listing (`packages/profiles/src/profileV2.ts`, `flow.ts`), and the Claude Code hook running every block type ([what it applies, and what only in part](claude-code-adapter.md)).

- **Top level:** `schemaVersion`, `id`, `version`, `displayName`, `metadata` (as v1), `prompts`, `blocks`, `editions`, `defaultEditionId`, optional `budgets` and `variantOf`. Unknown keys are rejected.
- **Prompts:** `{ "text": "…" }` (open, at most 20,000 characters) or `{ "sealed": { "ref": "…", "sha256": "sha256:<64 hex>" } }`. Only Official Profiles (`metadata.publisherId` = `notched`) may seal.
- **Models:** a kind (`fast`, `balanced`, `strong`), `{ "kind", "prefer" }`, or `{ "kind", "pinned" }`. Only Official Profiles may pin.
  A preference is optional and never forced (`reachPreferredModel` in `@notched/models`): `provider/model` with a
  registry provider runs on that provider when its key is here (OpenRouter's Anthropic names such as
  `claude-haiku-5.5` become Anthropic's `claude-haiku-5-5`), else on OpenRouter with the full id; any other
  `vendor/model` runs on OpenRouter; a bare name runs on the step's own provider. When none of these has its key, the
  step uses the user's model for its kind, and the run's record (and `notched doctor`) says the preference was not
  reachable. This holds for Council seats, Supervisor's final review, model reviews and the tool-time look.
- **Block types and their moment:**

  | Moment | Types |
  |---|---|
  | prompt | `triage`, `context`, `council`, `agent-guidance` |
  | tool | `supervisor-rules`, `supervisor-model`, `quick-check` |
  | stop | `checks`, `evaluator`, `guard`, `gate` |

  Each type accepts only its own fields and settings; see `BlockSpec` in `profileV2.ts`. Supervisor rule ids: `notched-state`, `skip-verification`, `check-changed`, `repeat-without-change`, `test-disabled`, `edit-churn`, each `off`, `nudge`, `block`, `ask`, or `{ action, limit }`. `ask` stops the action with a message telling the agent to ask the user before continuing; Notched cannot ask the user itself, the agent must.
- **The checker** (`quick-check`, tool, a model, no prompt; added 2026-12-18): quick yes/no questions while the agent
  works and, optionally, a first look at its claims at the stop. `model` answers when Jev does not. Settings: `jev`
  (default true: Jev first when its key or a Hosted sign-in is here), `probes` (`task-drift`: at milestones, is the
  recent work still the task; `outside-task`: on the first edit in a new folder, is that file needed; default both, `[]`
  for none), `screenClaims` (default false: Jev screens the PASS claims before the final review's model). A confident
  no is a nudge (rule `task-drift` or `outside-task`); each nudges at most twice per run. One per edition.
- **Steering** (`supervisor-model` with `settings.steer: true`; added 2026-12-18): when `escalateOn` flags the run
  (default `task-drift`, `outside-task`, `watch`; live rule ids are allowed too), the block's model reads the to-dos,
  recent tool calls and the diff since the run started, with the block's prompt as this Profile's method, and answers
  fine (the flag is dropped), steer (a nudge) or stop. `canStop` (default false) lets stop hold the agent's next edit or
  command once with the reason; `preventive` adds one look at the first milestone; `maxLooks` (1 to 8, default 4) caps
  looks per run. It may leave up to three yes/no questions that the checker asks at later milestones (rule `watch`).
  Without `steer`, a `supervisor-model` block keeps its older behaviour: advice added to the rule's message from the
  recent tool calls only.
- **v1 equivalents** (flat settings on a live `supervisor` step): `checker` (`jev`, a kind, or `off`), `checkermodel`,
  `probes` (comma-separated or `none`), `steer` (a kind), `steerprefer`, `steerpreventive`, `steercanstop`,
  `steermaxlooks`; on the final-review step, `screenclaims`. On Hosted the checker and steering run as steps
  `<step>.check` and `<step>.steer`, so each can have its own model.
- **Guards** (`guard`, stop, no model, no prompt): `checks` lists 1 to 12 distinct checks Notched runs itself, compared with the start of the run: `dependencies-unchanged`, `tests-not-removed`, `files-unchanged(<glob>)`, `no-new-files(<glob>)`. `settings.blocks`: `never` or `fail` (default `fail`). Arbitrary commands are deliberately not allowed. Globs match project-relative paths with forward slashes, as git reports them; a glob with `..`, a backslash, or a leading `./` or `/` is rejected, since it could never match. `tests-not-removed` counts a test file moved or renamed with the same contents as kept. A guard that cannot read the project answers UNKNOWN, never PASS.
- **Prompts must be used:** a prompt that no block uses is rejected.
- **Editions:** `onPrompt`, `onTool`, `onStop` are ordered lists of block ids or `{ "block", "when"?, "settings"? }` (at least one of the two).
  - `settings` overrides the block's own settings for that edition only, key by key, and is checked against the block type, so one block can report in Standard and block in Strict.
  - An edition may carry `budgets`, overriding the package's per moment and per field.
  - A block runs only at its own moment and appears at most once per list.
  - A non-empty `onStop` ends with the gate, which takes no condition.
- **Conditions** (`when`): `triage.changeRequested` (needs an earlier triage), `checks.passed` / `checks.failed` (need an earlier checks block on stop), `attempt < N` (1 to 20), `supervisor.flagged(<rule id>)` (tool or stop), `files.changed(<glob>)`. Anything else is rejected.
- **Hash:** RFC 8785 canonical JSON of the whole package, sealed commitments included, as for v1. It identifies contents; it does not prove the publisher.
- **Compiled graph:** `compileEdition` (v2), `compileV1Intensity` (v1, today's behaviour), and `compileProfileEdition` (either) return one `FlowGraph`:
  - nodes per moment, with each node's resolved prompts, model choices, rules, settings, and condition;
  - edges chaining the nodes of each moment, and an entry node per moment.

  Runtimes consume only this graph, so free graphs can later be another input form. Nodes carry merged per-edition settings, and guard nodes their parsed `guards`; the graph's `budgets` are the edition's merged over the package's.
- **Variants:** `diffProfilePackages(base, variant)` returns the changed field paths (object keys, editions by id, lists whole), and `checkVariantOf(variant, base)` reports undeclared and unchanged paths, ignoring `id`, `displayName`, `metadata.summary`, `metadata.tags`, and `variantOf`. One package cannot check its own `variantOf`; the bench calls these.
- **Library:** `listLibrary()` keeps `entries` v1-only for today's runtime. It adds `v2Entries` and `all` (both formats, in library order); v2 editions appear as intensities whose `steps` summarize the blocks they run.

### Checking a Profile before anyone installs it

`pnpm notched profile check <package.json | folder>` validates each package (v1 or v2) and asks the same "can this run?" question the Claude Code hook asks for every prompt, per edition. Each edition gets one of three states:

- `runs`: the hook runs it here as things are.
- `needs setup`: the edition is fine, but this machine (or the `--project`) lacks settings it needs: Council settings (`notched.council.json`) for triage or council blocks, Supervisor settings (`notched.supervisor.json`) for `supervisor-model` or evaluator blocks (v1: a mandatory Council step or final review). It names the missing files. With them it runs; without them the hook refuses it at setup, as it would for a prompt. An optional v1 step whose settings are missing is skipped, and the edition `runs` (a note says so).
- `CAN'T RUN`: a Profile problem, with the reason. It asks for something the hook cannot do anywhere: for example a triage `threshold` below 0.5, a condition on a prompt other than Council after triage, `attempt < N` on a tool call, a second `supervisor-model` block, a sealed prompt or pinned model, or an unknown block. Such problems are checked as if the settings were present, so a setup gap never hides them.

Notes name what runs only in part. Exit code: 2 when anything is invalid, an edition `CAN'T RUN`, or nothing was found to check; otherwise 0, **also when editions only need setup**. A Profile author on a bare machine checks the package, not the machine, so a valid package passes there. To check that editions run here now, read `ready` in `--json` (or look for `needs setup` lines); a missing key is not checked, because the hook's setup check does not look at keys.

`--json` gives the same as data. Per edition: `state` (`runs`, `needs-setup` or `cannot-run`); `runs` (true unless `cannot-run`: the hook can run it, perhaps after setup); `reason` (cannot-run only); `needsSettings` and `setupNote` (the hook's own message for this machine; needs-setup only); `notes`. At the top: `ok` (something was checked, every package is valid, and no edition `cannot-run`; it decides the exit code), `ready` (`ok`, and every edition runs here now), and `needsSettings` (every settings file some edition lacks). `--project <dir>` checks against that project's Council and Supervisor settings (then this machine's) instead of only this machine's. A Profile generator (a person, or a model writing candidates) should loop on it until it passes.

Valid is not the same as runs: a package can be well-formed and still ask for something the hook cannot do (`CAN'T RUN`), or need settings this machine does not have (`needs setup`).
