# Notched as a Claude Code plugin

The plugin is the same Notched as
`notched install`, installed from inside Claude Code instead: no installer, no change to `~/.claude/settings.json`,
and it works wherever Claude Code and Node 22+ run.

## Build and try it

```powershell
pnpm build:hook
pnpm build:cli
pnpm release:plugin                       # node scripts/release/build-plugin.mjs [--out <folder>]
claude plugin validate dist/plugin
claude --plugin-dir dist/plugin/notched   # this session only
```

To install it the way users will: `/plugin marketplace add <folder or GitHub repository>`, then
`/plugin install notched@notched`. Claude Code then shows the plugin's settings dialog (`/plugin configure` reopens it).

`dist/plugin/` is a one-plugin marketplace (`.claude-plugin/marketplace.json`). `dist/plugin/notched/` is a release
folder without the Electron app (`scripts/release/build.mjs --desktop skip`), so the bundled `notched` command, the
hook and Desktop's server find each other exactly as in a release, plus:

| File | What it is |
| --- | --- |
| `.claude-plugin/plugin.json` | Name, version, and one optional field per model provider (`scripts/release/plugin/options.mjs`): OpenRouter, Anthropic, OpenAI and Gemini keys, a Jev key, a custom OpenAI-compatible address and key, and a Notched token for Hosted (an address only to test another server); keys and the token are sensitive |
| `hooks/hooks.json` | The same events, matchers and timeouts as `notched install` (a test keeps them equal), with `--plugin` |
| `scripts/hook.sh` | Runs the hook on Node; without Node 22+, the session's start says so once and Notched stays out of the way |
| `scripts/notched-plugin.mjs` | The commands below |
| `commands/*.md` | `/notched:status`, `/notched:light`, `/notched:standard`, `/notched:strict`, `/notched:open`, `/notched:skip`, `/notched:off`, `/notched:on` (only you can use these, not the agent) |
| `apps/desktop/dist`, `apps/desktop/public` | Desktop's local server and screens, for `/notched:open` |

## What it does

- **Keys, for any provider.** Each key goes in its field in the plugin's settings dialog. Claude Code keeps sensitive
  values in its secure storage and gives them to hook processes as `CLAUDE_PLUGIN_OPTION_<FIELD>`; the hook puts each
  in the variable Notched already reads (`OPENROUTER_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`,
  `GEMINI_API_KEY`, `JEV_API_KEY`, `NOTCHED_CUSTOM_BASE_URL`, `NOTCHED_CUSTOM_API_KEY`) when that is not already set.
  `~/.notched/.env.local` keeps working. Commands run outside the hooks and cannot see the plugin's settings, so the
  hook records in `~/.notched/notched.plugin.json` which variables the plugin holds, by name, never a value.
- **Models follow the keys** (`applyAutoModels` in `@notched/picker`). On a session's start or a prompt, Notched writes
  `~/.notched/notched.council.json` and `notched.supervisor.json` for the first provider with a key, in this order:
  OpenRouter (`google/gemini-3.1-flash-lite`), Anthropic (`claude-haiku-5-5`), OpenAI (`gpt-6-luna`), Gemini
  (`gemini-3.1-flash-lite`); with a Jev key, Jev answers the quick check first, probes at milestones while the agent works, and screens the final review's claims (see [Jev](jev.md)). Without any key it writes the OpenRouter
  settings. It remembers hashes of what it wrote (`notched.models-auto.json`) and rewrites the files only while they are
  exactly that and the keys changed. The models are picks for now, about the price of the OpenRouter default, not
  measured; the direct OpenAI and Gemini model names are not checked live.
- **Choosing your own models.** Edit either file and both are yours: Notched never changes them again. Or turn off
  "Choose models for my keys" in the plugin's settings (`auto_models`); then the files stay as they are, or the
  shipped OpenRouter settings are copied on first use. Any provider works there (members and Supervisor need one that
  returns JSON, so not Jev; the quick check takes any). Settings Notched did not write (by hand or by `notched install`)
  are never touched. `/notched:status` says who chose the models, which provider's key each needs and whether it was
  found, and names keys the plugin holds for providers the settings do not use.
- **First use.** A plugin user never runs `notched install`, so the first session start or prompt creates what is
  missing in `~/.notched`: the Council and Supervisor settings shipped in the plugin, and the default edition: Light
  (the project's own checks, no model calls) unless every provider those settings name has its key, then General's
  default (Standard). With models following the keys, any one supported key gives Standard. Nothing that
  exists is replaced.
- **Hello.** The plugin's first session on a machine tells the user, once, that Notched is on and which checks it runs in
  this project. The lines at the end of a run are in [How Notched works with Claude Code](claude-code-adapter.md).
- **Installed twice.** Where `notched install` hooks are also in Claude Code's user settings, the plugin's hooks do
  nothing, and the session's start tells the user once how to keep only one. It also steps aside wherever `--machine`
  does: the home folder, a drive root, `~/.notched`, and projects with their own Notched hooks.
- **`/notched:status`.** The edition here, each provider the settings use with whether its key is found (and where,
  never its value), and how Claude Code is connected (`notched status --plugin`).
- **`/notched:light`, `:standard`, `:strict`.** `notched use --edition <level> --yes` for this project: the same Profile and version in that edition, or General's when the Profile has none (the output says so). A project whose own `notched.profile.json` decides is refused with the reason, since a choice kept on the machine would change nothing.
  `notched use` asks the plugin's hook which editions run when there is no installed hook.
- **`/notched:open`.** Starts Desktop's server on 127.0.0.1 in the background (or reuses one that is running, from
  `~/.notched/dashboard.json`), opens it in the browser, and stops it after 3 hours.

## Checked

- Claude Code 2.1.335 loads the plugin from `--plugin-dir`, runs its hooks through `sh` on Windows, lists the five
  commands, and fills in `${CLAUDE_PLUGIN_ROOT}` in a command's `!` line (`/notched:status` printed its status).
- On this machine (with `notched install`), the plugin stepped aside and the session's start showed the duplicate
  notice.
- With a separate, empty Claude Code settings folder (by running the hook as Claude Code would), the first session
  start created Light, a prompt ran under Light, the stop wrote a receipt (marked not checked, since that prompt changed no files), status said "connected through the
  Notched plugin", a key in the plugin's settings was found and written nowhere, `standard` switched the edition, and
  the dashboard server answered on 127.0.0.1.
- `claude plugin validate` passes. With `--profile directory` (what claude.ai's plugin directory checks) it flags only the missing license and icon; the plugin's scripts moved from `bin/` to `scripts/` on 2026-12-07 because the directory refuses files in `bin/`.

## Not checked yet

- Installing from a marketplace with the settings dialog, and whether a sensitive value is saved and reaches the hook
  on Windows and macOS (a May 2026 bug report said it was not saved; reported fixed). Needs a person at the dialog.
- A full session where only the plugin is installed (this machine also has `notched install`).
- macOS and Linux, and opening the browser from `/notched:open`.
- Two projects using the dashboard: it serves the project it was started from.
- Updating the plugin while a dashboard from the older version is running.
