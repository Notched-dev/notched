# Notched

**Your agent says it's done. Notched checks.**

Notched runs beside Claude Code. When the agent stops and says the work is finished, Notched runs your project's own
checks first (its tests, its typecheck). If they fail, the agent is told what failed and keeps working. Every run
ends with a receipt: what was asked, what was checked, and what passed.


<!-- LAUNCH TODO: the 30-second demo (the agent says "done", the gate says the tests fail, the agent fixes it). -->

## Install

In Claude Code:

```
/plugin marketplace add notched-dev/notched
/plugin install notched@notched
```

Then start a new session. Notched needs [Node.js](https://nodejs.org) 22 or newer; without it, the session's start says
so and Notched stays out of the way. No account, no installer.

## Editions

| Edition | What it adds | Needs |
| --- | --- | --- |
| **Light** | At the stop, the project's own checks run; the agent cannot call the work done while they fail. A receipt per run. | Nothing: no key, no cost, no model calls |
| **Standard** | Council turns each request into a short list of checkable to-dos that guide the agent; Supervisor watches its tool calls | A free Notched account, or your own model key |
| **Strict** | The agent is held to every to-do, and Supervisor checks its claims against the work before it may finish | A free Notched account, or your own model key |

Without a key, Notched starts on Light. For Standard or Strict, either:

- **Use a free Notched account, no key needed:** run `/notched:open`, sign in with GitHub on the Account page, choose
  Notched Hosted under "Which models your Profiles use", then run `/notched:standard`. The free plan has a small
  weekly allowance.
- **Or add your own key** in the plugin's settings (the dialog at install, or later `/plugin`, then Notched, then
  Configure options): OpenRouter, Anthropic, OpenAI, Gemini, or any OpenAI-compatible address, such as a model running
  on your machine. Notched chooses models for the key you add, unless you turn that off and choose your own. A key
  added before the first session starts you on Standard; added later, switch in the project:

```
/notched:standard
```

| Command | What it does |
| --- | --- |
| `/notched:status` | The edition in this project, which keys were found (never their values), and how Notched is connected |
| `/notched:light`, `/notched:standard`, `/notched:strict` | Switch this project's edition, keeping its Profile (General when that Profile has no such edition, and it says so) |
| `/notched:open` | The dashboard in your browser: runs, receipts, the library, settings (served on 127.0.0.1 only) |

## Profiles

A Profile is the method Notched holds the agent to; the editions above are General's, the one every project starts
on. Five more come built in for particular kinds of work. Choose in the dashboard (`/notched:open`, then Library):
Use sets an edition for every project, and a Profile's page has Use in one project.

| Profile | For | What it makes the agent do |
| --- | --- | --- |
| **General** | Any work | Plan, watch, and check, in Light, Standard or Strict |
| **Bugfix: Proof First** | Bug fixes | Prove the bug with a failing test before fixing it; at the stop, check the fix reaches the cause |
| **Feature: Acceptance First** | New features | Write down what done means as checkable statements and build the smallest slice that meets them |
| **Refactor: Behaviour Locked** | Refactoring | Pin behaviour first; undo a step that breaks a test instead of editing the test |
| **Tests: Behaviour Pins** | Adding tests | Break the code on purpose once to see each new test fail, then revert |
| **Security: Threat First** | Security-sensitive changes | Name what could go wrong and write the abuse-case test before changing anything |

Each is an open JSON file in [`packages/profiles/library`](./packages/profiles/library): its prompts and rules are
there to read and copy. The five for particular work have not been measured on a benchmark yet; treat them as
methods to try. Their Standard and Strict editions need a model key, like General's. To change models, checks or
rules, or to write your own Profile, see [Customising Notched](docs/customising.md).

## What is sent where

- **Light sends nothing.** Notched has no account, no telemetry and no update check. (Claude Code itself talks to
  Anthropic as it always does.)
- **Standard and Strict** send only to the provider whose key you added, and only:
  - for planning: your prompt, the last few conversation messages, short facts read from the project's files (such as
    its package scripts), and to-dos Council planned earlier that the agent said were not asked for;
  - when one of Supervisor's rules flags a run: that finding and the run's last tool calls (tool, file, shortened
    command);
  - in Strict, once at the stop: the planned to-dos, the diff, the check output, and the agent's claims.
- **Keys** stay in Claude Code's settings for sensitive values. Notched never writes them to a file, a log or a
  receipt.
- **Receipts and run records** stay on your machine: in `.notched/` in each project and in `~/.notched`.
- **Notched Hosted** (a free Notched account instead of a model key): the same model calls as above go to
  Notched's server, which passes each one to a model provider that keeps nothing (zero data retention) and returns
  the answer. The server stores no prompt or answer text and logs none: only that a call was made (which step, which
  kind of model, how long, how much of your plan it used). Your receipts still stay on your machine.

`/notched:status` and `notched doctor` say which provider and model each step uses.

## Turning it off

- **Lighter in one project:** `/notched:light`.
- **Everywhere:** in `/plugin`, disable Notched, or remove it with `/plugin uninstall notched@notched`.
- **Every trace:** after uninstalling, delete `~/.notched` and the `.notched` folder in your projects.

## What a PASS means

A PASS means the project's checks passed, so it is only as good as those checks. UNKNOWN (a check that could not run,
or no check at all) is never a pass. Council's to-dos and Supervisor's review are a model's judgment, not proof; the
receipt says which parts were run and which were judged.

## More

- [Install without the plugin](./docs/install.md): `notched install`, the Windows installer, and Desktop
- [How Notched works with Claude Code](./docs/claude-code-adapter.md)
- [Developing Notched](./docs/development.md)

Notched is early (version 0.1.0) and tested on Windows so far. Bug reports are welcome:
[open an issue](../../issues/new/choose).

Licensed under [Apache-2.0](./LICENSE).
