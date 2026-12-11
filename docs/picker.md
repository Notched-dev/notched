# Pick for me v0

`@notched/picker` provides a deterministic, local recommendation over the Profile editions passed to it. The CLI exposes it as:

```powershell
pnpm notched profile pick [--project <directory>]
pnpm notched profile pick --project <directory> --write
pnpm notched profile pick --project <directory> --write --yes
```

The first command prints the top recommendation, alternatives, plain-language reasons, and detected project signals. Its rules are explicitly labelled **unresearched placeholders**. This is a transparent starting heuristic, not a claim that a particular edition has been proven safer or more effective. The picker ranks every edition in the library (General's Light, Standard and Strict, and the editions of the other built-in and installed Profiles) and can also match future Profiles whose declared sector is `web` or `data`.

## Signals and privacy

The picker reads project file names and metadata to estimate language counts, test-like file counts, total visible file count, and total visible file size. For Git projects, it asks Git for tracked and untracked, non-ignored file names, which applies the project's Git ignore rules. A lightweight ignore-pattern walker is used for projects without Git. The scan is capped at 100,000 files and reports when that cap was reached.

It reads `notched.config.json` to validate whether the project has configured checks and counts them. It checks whether `notched.council.json` and `notched.supervisor.json` exist in the project or in Notched's per-machine folder (`~/.notched`, where `notched install` puts them), but does not read their contents. Risk areas are inferred from file and directory names for authentication, payments and billing, database migrations, infrastructure, and secrets handling. Language and sector guesses come from file extensions and a small set of conventional config file names.

It does **not** read source file contents, `.env` files or other `.env*` files, credentials, Profile instructions, or agent transcripts. `.env*` paths are excluded from the reported file and risk signals. It makes no model or network calls and executes no project commands. Project file contents it reads are limited to `.gitignore` files if it must use its non-Git scanner, the check configuration, and—when `--write` is requested—the existing `notched.profile.json` snapshot needed to protect a later write.

## Placeholder rules

The current scoring rules are deliberately simple and labelled as unresearched in every explanation:

- With no valid project checks configured, Light ranks first and the picker recommends setting up checks before choosing a stricter edition.
- Standard and Strict require `notched.council.json` to be present before they rank ahead of Light.
- When checks and Council are configured, a detected risky area raises Strict; otherwise Standard is the ordinary starting point.
- An edition whose mandatory Supervisor final review needs `notched.supervisor.json` (General's Strict) is ranked down when that file is absent, because the run could not set it up. This is a setup requirement, not a ranking hypothesis.
- A matching Profile sector (`general`, `web`, or `data`) gets a ranking boost. Other sectors remain eligible but rank lower.
- The presence of tests is reported as a signal. A test-like file name is not proof that tests exist, pass, or cover a particular change.

If a project has risky areas but lacks checks or Council, Light stays the recommendation until those capabilities are configured; the explanations say why Strict may be worth reconsidering later. These choices are product hypotheses to research, not empirically calibrated weights. A score is only useful for ordering this one result set; it is not a probability or safety rating.

## Writing the choice

`--write` prints the exact canonical `notched.profile.json` contents produced by `projectProfileFileText` and does not write. Add `--yes` to save the top recommendation. The command snapshots the current file before scanning, refuses symlinks and non-regular files, and compares the file again immediately before replacement. A new file is created with create-new semantics. If the file changed after the snapshot, the picker stops and leaves that changed file in place.

The stored file contains only `schemaVersion`, `profileId`, exact Profile `version`, and `intensityId`; the picker does not copy Profile instructions into the project choice.

## Limitations

- Scores and thresholds have not been validated against project outcomes or developer preferences.
- File extensions and path names can be misleading; this is a recommendation, not a security classifier.
- A check config's existence and validity do not establish that its checks pass.
- The project may have ignored or untracked data that the scan intentionally does not see.
- This command recommends a project's starting edition; it does not select per-task Council intensity or run a Profile.

## Saving the pick

- `--this-machine --yes`: records the recommendation as this machine's edition for the project, in `~/.notched/projects.json`. The project is not changed. This is the usual choice after `notched install`.
- `--write --yes`: writes the project's own `notched.profile.json`, for a team that wants to commit its choice. A project file wins over the machine's choice.
