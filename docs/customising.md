# Customising Notched

Everything you can change today, where it lives, and what wins when two places say different things. Notched works
without any of this: it finds your project's checks, picks models for the key you add, and starts every project on
General.

| What | Where | Details |
| --- | --- | --- |
| Which Profile and edition a project follows | The dashboard's library, `notched use`, or `notched.profile.json` | [Choosing a Profile](#choosing-a-profile) |
| The checks that must pass before the agent may finish | `notched.config.json` in the project | [Checks](#checks) |
| Model keys | Plugin settings, `~/.notched/.env.local`, or the environment | [Keys](#keys) |
| Which models plan and review | Dashboard's Settings, or `notched.council.json` and `notched.supervisor.json` | [Models](#models) |
| Models for one Profile only | The Profile's page in the dashboard | [Models](#models) |
| Your own Profile: its plan, rules, reviews and guards | A JSON file you install | [Writing a Profile](#writing-a-profile) |

`~/.notched` is Notched's folder on your machine (set `NOTCHED_HOME` to move it). Commands written as `notched …`
run from a checkout of this repository as `pnpm notched …`; the plugin covers the common ones with `/notched:status`,
`/notched:light`, `/notched:standard`, `/notched:strict` and `/notched:open`.

To switch Notched off everywhere on this computer, use the switch in Desktop, or send just `notched off` in a chat (`notched on` switches it on; in a terminal: `pnpm notched off`). While it is off nothing is planned, watched or checked, protected files are not protected, and runs are not recorded.

To leave Notched out of one message, such as a quick question, start it with `skip notched:` (or use `/notched:skip`).
It is then not planned, watched or checked, and is recorded as skipped. Protected files stay blocked.

## Choosing a Profile

A Profile is the method Notched holds the agent to. Each comes in fixed editions (Light, Standard, Strict, or the
Profile's own), chosen as a whole; an edition is not a set of switches.

The choice for a project comes from the first of these that exists:

1. **The project's `notched.profile.json`**, meant to be committed so a team shares it:

   ```json
   { "schemaVersion": "notched.project-profile/1", "profileId": "general", "version": "1.0", "intensityId": "strict" }
   ```

2. **This machine's choice for the project**, kept in `~/.notched/projects.json`: a Profile's page in the dashboard
   (Use in one project), or `notched use notched/bugfix-proof-first-general-standard --yes` in the project. The
   project is not changed.
3. **This machine's default**, `~/.notched/notched.profile.json`: Use in the dashboard's library, or
   `notched use <edition> --default --yes`. A new machine starts on General at Standard; with the plugin, on Light
   until a key is found.

`/notched:light`, `/notched:standard` and `/notched:strict` switch the project to that edition of the Profile it follows (`notched use --edition <id> --yes`); when that Profile has no such edition, for example Bugfix: Proof First has no Light, they switch to General's and say so. A project with its own `notched.profile.json` is switched by editing that file.
`notched profile pick` suggests an edition from the project's files ([how it ranks](picker.md)); `notched use --clear
--yes` returns a project to the machine default.

A version is exact: a project that chose Feature: Acceptance First 1.2 stays on 1.2 when 1.3 arrives, until you
choose again. Published versions never change.

## Checks

At the stop, Notched runs the project's checks and blocks the agent while one fails. Without any setup it uses what
the project already defines: the `typecheck` and `test` scripts in `package.json` (with the project's package
manager), `cargo test` for a `Cargo.toml`, `go test ./...` for a `go.mod`, and pytest. `notched doctor` lists what it
found, and each run in the dashboard names the checks that ran.

To choose the checks yourself, add `notched.config.json` to the project. It replaces detection entirely:

```json
{
  "schemaVersion": "notched.checks/1",
  "checks": [
    { "id": "typecheck", "command": ["pnpm", "typecheck"], "workingDirectory": ".", "timeoutMs": 180000 },
    { "id": "unit-tests", "command": ["pnpm", "test", "--", "--run"], "workingDirectory": ".", "timeoutMs": 300000 }
  ]
}
```

- `command` is a program and its arguments, run without a shell (no `&&` or pipes; write a script for that).
- `workingDirectory` is relative to the project; `timeoutMs` stops a check that hangs. A check that times out or
  cannot start is UNKNOWN, which blocks like a failure: UNKNOWN is never a pass.
- An invalid file is an error that names the problem; Notched never falls back to detection behind your back.
- Keep checks fast: they run every time the agent says it is done after changing something. A check that already
  passed on exactly the same files is not run again.

How the gate decides, and what PASS, FAIL and UNKNOWN mean: [Preflight and Gate](preflight-and-gate.md) and
[the Claude Code adapter](claude-code-adapter.md#stop-gate).

## Keys

Standard and Strict call a model; Light never does. Notched reads keys from, in order:

1. The environment Claude Code runs in.
2. The plugin's settings (`/plugin`, then Notched, then Configure options). Claude Code keeps these in its own
   credentials store.
3. `~/.notched/.env.local`, one `NAME=value` per line, which the dashboard's Settings writes for you.

| Provider | Variable |
| --- | --- |
| OpenRouter | `OPENROUTER_API_KEY` |
| Anthropic | `ANTHROPIC_API_KEY` |
| OpenAI | `OPENAI_API_KEY` |
| Google Gemini | `GEMINI_API_KEY` |
| Any OpenAI-compatible address, such as a model on your machine | `NOTCHED_CUSTOM_BASE_URL`, and `NOTCHED_CUSTOM_API_KEY` if it needs one |
| Notched Hosted (early access): no model key of your own; calls use your plan | `NOTCHED_HOSTED_TOKEN`: sign in on Desktop's Account screen, or make one on notched.dev (`NOTCHED_HOSTED_URL` only to test a server other than `https://api.notched.dev/v1`) |

Notched never prints a key, puts one in a receipt, or sends one anywhere but its own provider. `/notched:status` says
which keys it found and where, never their values.

## Models

Two parts of Notched call models: **Council** plans a request into to-dos (three seats: a pragmatist, a visionary and
a judge, plus a quick check that skips planning for prompts that ask for no change), and **Supervisor** reviews the
agent's claims and, in some Profiles, looks at flagged tool calls.

**Chosen for you.** While "Choose models for my keys" is on (a plugin setting; on by default), Notched picks a cheap
model from the first provider you have a key for (OpenRouter, then Anthropic, OpenAI, Gemini, then Notched Hosted) and
follows your keys when they change. These picks are a starting point, not measured choices. An own key wins over a
Notched token: it is your own money and your choice.

**On Notched Hosted** a setting names a kind (`fast`, `balanced` or `strong`), never a model: the service picks the
model. Chosen for you, the judge is `strong`, the other seats and Supervisor `balanced`, and the quick check `fast`. A
Profile's own preferred model is never sent to Hosted; the record says it could not be used, as for any preference no
key here can reach. Calls on Hosted show no tokens or money: each records its share of your plan's allowance, and a
receipt marks those steps `hosted` and those calls `plan`. A rejected token or a used-up allowance stops the step with
the reason (and when the allowance resets); it is never skipped.

**Own keys or Notched Hosted.** Settings, under "Models run on", switches every Profile between your own keys and
Notched Hosted; a Profile's page can put just that Profile on the other one, or back on what every Profile uses. From
the command line: `notched models use hosted` or `notched models use own` (it shows the change; add `--yes` to
apply). Switching to Hosted keeps your own-key models in `~/.notched/notched.models-own.json`, and switching back
restores exactly those. After a switch Notched stops choosing models for your keys: the choice is yours until you
change it. A project with its own settings files keeps them. The Library, a Profile's page, `notched status` and
`notched doctor` say which one a Profile uses ("Hosted", "Your keys", or both when set by hand). When something is
missing, the screen says what and offers the fix: **Connect account** for Notched Hosted (it opens the Account
screen, where you sign in with notched.dev) or **Add <provider> key**, each opening the right form in Settings.

**Your own choice.** Change them in the dashboard's Settings, or edit the files in `~/.notched`:

- `notched.council.json`: `members` (each seat's `provider` and `model`), `triage` (the quick check's models and
  `confidenceThreshold`), and `budgets` (tokens, cost and time per prompt).
- `notched.supervisor.json`: `provider`, `model`, optional `kinds`, `budgets`, and `maxDiffChars` (how much of the
  diff a review may read).

Once you edit either file yourself, Notched never changes it again.

**What a Profile's "strong", "balanced" and "fast" mean.** Profiles ask for a kind of model, not a model. For Council,
`strong` is the judge's model, `balanced` the first other seat's, and `fast` the quick check's (if it can plan).
For Supervisor, `kinds` maps each kind to a model, and a kind not listed uses `model`. `notched doctor` prints what
each kind means on this machine, and warns when the strong judge is the same model as the planners.

**Models for one Profile.** A Profile's page in the dashboard can give it its own models, saved in
`~/.notched/profile-settings/<profile id>.json`. Only what differs is saved; removing it puts the Profile back on the
machine's models.

**Which wins:** a project's own `notched.council.json` or `notched.supervisor.json`, then the Profile's own models,
then the machine's settings. A file that can't be read stops that step with the file named; it is never skipped.

## Writing a Profile

A Profile is one JSON file. The five built-in Profiles for particular work in
[`packages/profiles/library`](../packages/profiles/library) are complete, open examples: copy one, change its `id`,
`displayName` and `version`, and edit it. Set `publisherId` to your own name or leave it out; `notched` marks
Notched's own Profiles. A publisher is a label the file gives itself, not proof of who made it, and the dashboard says
so before installing.

What a Profile can set, per moment of a run:

| Moment | Blocks | What you can change |
| --- | --- | --- |
| A prompt arrives | `triage`, `context`, `council`, `agent-guidance` | Council's seats, their instructions and model kinds, the judge, how many to-dos, whether to-dos are guidance or required; standing instructions for the agent |
| A tool call | `supervisor-rules`, `supervisor-model` | Each rule `off`, `nudge`, `block` or `ask`, with limits; a model look at a flagged call |
| The agent stops | `checks`, `evaluator`, `guard`, `gate` | Model reviews of the result (report or block), and guards Notched checks itself: dependencies unchanged, tests not removed, files unchanged, no new files |

Editions list which blocks run, in order, with conditions such as "only when triage says the prompt asks for a change"
or "only after the checks passed", and can override a block's settings, so one review can report in Standard and
block in Strict. The full reference: [Profile format](profile-format.md#format-v2-a-profile-as-a-flow-of-blocks-notchedprofile2).

**Check it**, then install it:

```
notched profile check my-profile-1.0.json
```

It says for each edition whether it runs here, needs settings first, or asks for something Notched cannot do, and
names what runs only in part. Then add it in the dashboard (Library, then Add a Profile from a file), which shows what
the package asks for before copying it into `~/.notched/library`, or copy the file there yourself.

Limits today:

- A Profile cannot run arbitrary commands at the stop; the project's checks are the place for those.
- Changing a published version is refused: give the changed Profile a new version.
- Your Profile's prompts are in the file in plain text. Sealed prompts and pinned models are reserved for Notched's
  own Official Profiles.
- Notched runs in Claude Code. Other agents come later ([what one needs](adding-an-agent.md)).
