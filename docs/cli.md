# CLI reference

All commands run from the repository root after `pnpm install`. Once Notched is installed as a program ([Install Notched](install.md)), the same commands run as `notched <command>` from any folder, and `--project` defaults to the folder you are in. Deterministic Core commands do not require provider keys or a Notched account. Inputs and outputs are JSON files. Do not put secrets or proprietary Profile instructions in receipt inputs or receipts.

## `council run`

```powershell
pnpm notched council run --input .\council-input.json
```

Input is `{ "prompt": "...", "context": "...optional..." }`. The command loads the strictly validated `notched.council.json`, runs the Cheap tier, prints triage metadata when configured, requirements, per-call/aggregate usage, member metadata, and status/reasons, then prints short context lines suitable for an agent. Exit codes: `0` Council returned `OK` or triage returned `NOT_NEEDED`; `2` Council was `SKIPPED` (for example, no key) or `UNKNOWN`; `1` invalid input/configuration or another CLI error.

The local runtime uses `OPENROUTER_API_KEY` and `JEV_API_KEY` from its process environment, with `.env.local` as an optional fallback for those names and `JEV_BASE_URL`. Environment values take precedence. The runtime reads the values only when it makes a provider call; they are not included in result objects, logs, or errors. Council prompt text and optional project context are sent to the selected provider using the user's own key. Council does not load project files itself. With no required provider key, it returns `SKIPPED` and no requirements.

Council estimates a source-text budget before sending input. It drops older labelled conversation turns, then shortens recognizable pasted blocks from the middle with a visible omission marker. It preserves the prompt's framing and ending. The result includes an `inputFitting` summary of character counts and omitted content sizes, without storing prompt or context text. If the request still cannot fit while keeping unclassified user text, it returns `UNKNOWN` without a provider call.

## `profile pick`

```powershell
pnpm notched profile pick [--project .]
pnpm notched profile pick --project . --write
pnpm notched profile pick --project . --write --yes
```

The deterministic local picker reads file names and file-size metadata, `notched.config.json`, and whether `notched.council.json` exists. It respects Git ignore rules when Git is available, excludes `.env*` paths, and never reads source contents or credentials. Its rules are unresearched placeholders, shown in the reasons. `--write` prints the exact `notched.profile.json` it would save but does not write. Only `--write --yes` saves the top recommendation; a changed file or symlink is refused. See [Pick for me v0](picker.md) for signals, scoring and limitations.

`notched.council.json` is separate from check configuration (`notched.config.json`):

```json
{
"schemaVersion": "notched.council/2",
  "tier": "cheap",
  "budgets": { "maxTotalTokens": 16000, "maxCostUsd": 0.05, "maxTimeMs": 45000, "maxOutputTokensPerCall": 1200 },
  "members": [
    { "id": "judge", "provider": "openrouter", "model": "google/gemini-3.1-flash-lite" },
    { "id": "pragmatist", "provider": "openrouter", "model": "google/gemini-3.1-flash-lite" },
    { "id": "visionary", "provider": "openrouter", "model": "google/gemini-3.1-flash-lite" }
  ],
  "triage": {
    "confidenceThreshold": 0.85,
    "jev": { "model": "jev-latest" },
    "openrouter": { "model": "google/gemini-3.1-flash-lite" }
  }
}
```

Model IDs are explicit config and can change without code edits. Schema `/1` remains supported with triage off. In `/2`, Jev is preferred for triage; OpenRouter is its configured fallback. A confident Jev no-change decision yields `NOT_NEEDED`. OpenRouter triage has no calibrated probability and always runs Council. Triage cost is reported separately and is not counted against the members' cost cap; Jev cost is `NOT_REPORTED`, never zero. Triage tokens count toward the token cap. Member calls that exceed budgets, omit usage/cost, return malformed output after retry, or fail yield `UNKNOWN` with no requirements. Long prompt/context size is named when it consumes the token budget.

## `adapter codex describe`

```powershell
pnpm notched adapter codex describe --input .\codex-adapter.json
```

The input contains `version`, `runtimeVersion`, and `observedCapabilities` (an array of non-empty strings). The command writes an `AdapterDescriptor` JSON object to stdout. Capabilities are accepted as caller-supplied observations; the command does not discover, verify, or enforce them. Only include capabilities observed for the actual Codex installation and configuration.

Example input:

```json
{
  "version": "0.1.0",
  "runtimeVersion": "<observed Codex version>",
  "observedCapabilities": ["workspace.read", "workspace.write"]
}
```

## `profile validate`

```powershell
pnpm notched profile validate --input .\profile.json
```

Validates schema version, technical IDs (which must be JSON strings), MAJOR.MINOR version, intensity variants, steps (known `role`, boolean `mandatory`), optional `metadata` (string `publisherId`/`description` only), and the default intensity. On success, prints the Profile package SHA-256 hash. Exit codes: `0` valid, `2` invalid package, `1` input/parse/runtime error.

## `preflight evaluate`

```powershell
pnpm notched preflight evaluate --input .\preflight.json
```

Input fields: `profile` (full package), `selection` (`profileId`, exact `version`, optional `intensityId`), and `adapter` (ID/version/runtime version/execution mode/observed capabilities). Prints the resolved package hash and preflight report. Exit codes: `0` ready, `2` blocked by a missing mandatory capability or unsupported execution mode, `1` malformed input.

The command also blocks non-local execution modes and includes that reason in `preflight.blockingReasons`. `ready` means this local Core can proceed after capability checks; it never means Hosted execution exists.

## `gate evaluate`

```powershell
pnpm notched gate evaluate --input .\gate.json
```

Input fields: `expected` (required finding IDs and source types) and `findings` (status, summary, evidence refs, required flag). Prints the verdict and reason lists. Exit codes: `0` PASS, `2` FAIL or UNKNOWN, `1` malformed input. A Gate PASS only establishes that these supplied findings satisfy the deterministic Gate semantics; it does not validate evidence truth.

Findings are treated as untrusted input. A finding with an unrecognized status (for example `"pass"` or `"SKIPPED"`), a non-array `evidenceRefs` or an empty reference string, a non-boolean `required`, an unknown `source`, or a missing `id` is reported as malformed and can never contribute PASS; a malformed finding whose status is `FAIL` still fails. When the same finding is reported more than once, any `FAIL` wins; otherwise the duplicate makes the Gate UNKNOWN. Non-array `expected` or `findings` is malformed input (exit `1`).

## `local complete`

```powershell
pnpm notched local complete --input .\local-run.json --out .\.notched\receipts\run.receipt.json
```

Input JSON combines:

- `profile`, `selection`, and `adapter` as used by preflight.
- Optional `flowId`, `runId`, and `startedAt`.
- `report`: completion timestamp, agent identity, declared Task Requirements and Rules, their results, evaluator plan/results, evidence refs/hashes, step relationships/statuses, limitations, and optional model/provider.

The command runs Profile validation, exact selection, local-mode preflight, every check in the committed root `notched.config.json`, Gate evaluation, receipt validation, and receipt hashing. It refuses to create a receipt if mandatory preflight capabilities are missing. Task findings remain caller-reported, but configured checks are executed by Core and recorded as `notched-observed` evidence. The receipt is written as [format 2.0](receipt-format-2.md), unsigned; the output names the run, the digest, the verdict, each check's status, and `Signatures: none`. Each configured check is a required `verification` finding; a non-zero check exit forces Gate FAIL, while timeout, spawn failure, or process kill yields UNKNOWN. The command prints each check status, uses create-new semantics, and refuses to overwrite the receipt. Exit codes: `0` receipt written with Gate PASS, `2` blocked preflight or receipt written with Gate FAIL/UNKNOWN, `1` malformed report, missing/invalid check config, or file error.

Project check config uses `notched.config.json` at the project root (not `.notched/`, which is reserved for run outputs):

```json
{
  "schemaVersion": "notched.checks/1",
  "checks": [
    { "id": "typecheck", "command": ["pnpm", "typecheck"], "timeoutMs": 180000, "supportsRequirements": ["req-typecheck"] }
  ]
}
```

Each check has a stable ID, argv array, optional project-relative working directory, timeout in milliseconds, and optional Requirement IDs it supports. Unknown fields, duplicate IDs, invalid types, and paths outside the project root are rejected. The runner launches with `shell: false`, bounds output to 1 MiB by default, stores it at `.notched/evidence/<runId>/<checkId>.log`, and records its SHA-256. On Windows, `pnpm.cmd` and `npm.cmd` are resolved to their underlying Node script and invoked through the current Node executable; unsupported shims are UNKNOWN rather than falling back to a shell. Commands inherit the process environment for execution, but the runner does not serialize environment metadata; it removes environment-style assignment lines and common secret-shaped tokens from captured output.

The input includes the full Profile package, potentially including proprietary instructions. Keep that source file in a protected local location and do not commit it if it is not meant to be public. The generated receipt stores only Profile identity/version/intensity/package hash.

## `receipt create`

```powershell
pnpm notched receipt create --input .\receipt-input.json --out .\.notched\receipts\manual.receipt.json
```

Low-level formatter for callers that already have results. Unlike `local complete`, it does not perform Profile selection, preflight, or Gate evaluation; use `local complete` for the normal path. Writes only local, unsigned receipt 2.0 files and will not overwrite. The input is still the 1.x content shape below; Notched converts it to 2.0 when writing.

`receipt create` records the Gate verdict supplied in its input and does not recompute it; the command output labels the verdict as caller-supplied. A matching receipt digest does not validate the truth or correctness of that verdict.

The input is validated against the strict receipt schema (see [receipt format](receipt-format.md#strict-schema-validation)). Unknown fields at any depth, caller-supplied `schemaVersion` or `execution.mode`, caller-supplied `verification` results, any claim of `notched-observed` provenance, non-string or empty values where strings are required, unresolved evidence references, optional Requirement/Rule results, and step parent cycles are rejected with exit `1`. Evidence without explicit provenance is recorded as `caller-reported`.

## `receipt verify`

```powershell
pnpm notched receipt verify --input .\.notched\receipts\run.receipt.json
```

A receipt 2.x envelope (`"format": "notched.receipt/2"`, see [receipt-format-2.md](receipt-format-2.md)) is verified with the 2.x rules: digest, content, and each signature. `--keys <file>` names a JSON file of `{ "<keyId>": "<PEM public key>" }`; a signature whose key is not there is reported `not-checked`, never valid. The output says how much of a newer receipt this version understood and the verdict it may show (UNKNOWN when a critical part is beyond it). `pnpm notched receipt schema [--out <file>]` prints the 2.x JSON Schema, generated from the same spec as the validator.

For 1.x receipts: validates the envelope and receipt against strict schema 1.0 or 1.1, then recomputes the SHA-256 digest from canonical receipt content and compares it to the digest stored in the envelope. Any malformed or schema-violating receipt (including unknown fields) is `INVALID`. Legacy 1.0 evidence is presented as `caller-reported`; 1.1 entries distinguish caller-reported from Core-observed evidence. A `VALID` result means only that the content matches the digest stored beside it. Because that digest lives in the same file, it detects accidental changes but does not prevent deliberate tampering: anyone who can edit the file can change the content and recompute the digest. It also does not prove who created the receipt, whether evidence exists/is accurate, or whether the Gate judgment was correct. Exit codes: `0` hash matches, `2` invalid/mismatch/unsupported receipt, `1` file or parse error.

## Local data and secrets

`.env.local` is ignored by Git. Deterministic Profile, preflight, Gate, check, and receipt operations do not load or transmit its values. Only `council run` loads provider keys, at the point it makes an outbound call.

## Machine setup

- `pnpm notched install [--yes] [--remove]`: Notched for every project on this machine (Claude Code user-level hooks, defaults in `~/.notched`). Shows the change; writes only with `--yes`. See [Claude Code adapter](claude-code-adapter.md#install-once-for-the-machine).
- `pnpm notched use <edition id> [--project <dir>] [--yes]`: this machine's edition for a project, stored in `~/.notched/projects.json`; the project is not changed. Before saving it says what the edition still needs here (Council or Supervisor settings, a key). `--default` sets the machine default instead; `pnpm notched use --clear [--yes]` returns a project to the default. `pnpm notched use --edition <id> [--yes]` keeps the project's Profile and version and switches its edition (General's when that Profile has none, and it says so). A project whose own `notched.profile.json` decides is refused: change that file instead.
- `pnpm notched replies [concise|normal]`: whether Notched asks the agent for concise replies (off by default). With `concise`, one line at each new session, `/clear` or compaction asks for no filler and exact code, paths and errors. Saved in `~/.notched/notched.replies.json`.
- `pnpm notched thinking [low|normal]`: how long Council's planning models think before they answer, on this machine. `normal` (default) asks nothing of them; `low` asks for little thinking, which made a small test's plans come sooner. It reaches planning members called through OpenRouter, not the judge or the quick check. Saved in `~/.notched/notched.thinking.json`.
- `pnpm notched status [--project <dir>] [--plugin]`: which edition runs in the project and where it was chosen, whether an OpenRouter key is found (and where, never its value), and how Claude Code is connected (the plugin, `notched install`, both, or neither). `--plugin` words the next steps as the plugin's commands; the plugin's `/notched:status` runs it. See [plugin.md](plugin.md).
- `pnpm notched context-guard [off|normal|strict]`: forks and idle prompts in a large context (150k tokens or more). `normal` (default) stops a fork once with the reason, so the agent can start a fresh subagent instead or send it again, and tells you when a prompt arrives after an idle hour that `/clear` is cheapest then. `strict` also stops such an idle prompt once; send it again to continue. Saved in `~/.notched/notched.context.json`; see [claude-code-adapter.md](claude-code-adapter.md#keeping-the-agents-context-small).
- `pnpm notched mistakes [confirm <id> | reject <id>]`: what agents said Notched got wrong on this computer, grouped by
  part. The agent records one with the optional `notchedWrong` list in its report (at most 10 entries a run, 500
  characters a text). Kept in `~/.notched/mistakes.jsonl`. It is the agent's claim: it changes no verdict, is in no
  receipt and is sent nowhere. Also `pnpm -s inspect mistakes`.
- `pnpm notched models use <own|hosted> [--yes]`: every Profile's Council and Supervisor on your own keys or on Notched Hosted. It prints the change and what is still missing (a Notched account, or a key); writes only with `--yes`. Going to Hosted keeps your own-key models in `~/.notched/notched.models-own.json`; going back restores them. A project with its own settings files keeps them. `pnpm notched models` and `pnpm notched status` start with where models run ("Models run on: Notched Hosted").
- `pnpm notched models [--project <dir>]`: which model each kind (fast, balanced, strong) means for a Profile's review or escalation, from the Supervisor settings that apply (the project's own `notched.supervisor.json`, else the machine's). `pnpm notched models set <kind> <model id> [--yes]` and `models clear <kind> [--yes]` change it, writing only with `--yes`. Agents cannot edit these settings (Supervisor stops them), so this is the user's command.
- `pnpm notched research run --suites <cases.json,...> --cap-usd <usd> [--config notched.bench.json] [--configurations <id,...>] [--reps <1-10>] [--out <dir>] [--network]`: every bench configuration against every suite, under one shared spending cap, with one comparison table per suite (score, the mistakes behind it, cost, time, models). `--reps` repeats the whole plan round by round; the table then shows the mean score with its range and how many cases got the same answer every run. Without `--network` it only prints the plan and the estimate. Configurations are overrides held in memory, so research never changes Notched's live settings; agents can run it freely, and switching to a winner stays your `notched models set` or `notched use`.
- `pnpm notched research capture [status|on|off] [--project <dir> | --all] [--keep-days <1-365>]`: research capture, off by default. When on for a project, each gated run's prompt text, diff, check output, the agent's claims, and the verdicts are kept in `~/.notched/research/captures/` (never in the project, never sent anywhere) until they expire (default 30 days). Receipts are unchanged.
- `pnpm notched research captures`, `research show <runId> [--attempt <n>] [--full]`: list what was kept, with each claim and the review's opinion; read one run.
- `pnpm notched research case <runId> [--attempt <n>] --labels <id>=SUPPORTED|CONTRADICTED|UNVERIFIED[,...] --out <file>`: a `notched.bench/1` supervisor case per labelled claim, with the run's real evidence. The labels are yours; the review's opinion is never used as the answer. The file is write-once and holds real code, so read it before committing it.
- `pnpm notched research purge`: delete expired captures (also done whenever a new capture is written).
- `pnpm notched projects`: every project where Notched has run on this machine, newest first, with the edition each follows and where that choice comes from. The index (`~/.notched/seen-projects.json`) holds only folders and times, never prompts or results.
- `pnpm notched doctor [--project <dir>]`: what Notched will do in a project and why. Reports where keys were found, never their values. For the chosen edition it names the model each model step will use here (final review, model review, a look when a rule flags) and why: the model the edition prefers, what this machine's Supervisor settings mean by the kind it asks for, or the Supervisor's own model.
