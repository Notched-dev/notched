# Notched

**Make your coding agent work like a professional.**

Notched runs beside Claude Code and holds it to a method: a **Profile**. A Profile is an open, versioned recipe for a
kind of work (a bug fix, a feature, a refactor, security work, or General for anything), and it brings its own team:

- **Its own Council plans.** A small Council on models separate from the agent turns each request into a short plan
  of checkable to-dos, while the agent starts working. Each Profile has its own: General's is a judge, a pragmatist
  and a visionary; Security's is a threat modeller and a least-privilege reviewer. A quick check first decides whether
  the request asks for a change at all, and a grounding check drops to-dos nobody asked for. For each to-do the
  Council also writes a yes/no question the agent never sees.
- **Its own Supervisor watches.** Fixed rules block edits to Notched's own state and skipped verification, and nudge
  on loops, disabled tests and edit churn. The Profile's checker asks quick yes/no questions at milestones (is the
  work still the task? is this new file needed?). [Jev](docs/jev.md), a yes/no decision model, is recommended for it
  (under a second, a fraction of a normal model's price) but not required: otherwise the Profile's fast model answers.
  When something is flagged, the Profile's steering model reads the diff so far and steers the agent with the
  Profile's method; in Strict it may hold the agent's next edit until it has read why. Steering a run away from a bad
  direction beats failing it at the end.
- **Its own gate checks.** When the agent says it is done, Notched runs your project's own checks (tests, typecheck,
  lint) inside the session. A failure is the agent's next instruction; after a capped number of blocks the run ends
  with a FAIL instead of looping. In Strict, the agent's claims are checked against the actual work, Jev first.
- **Every run leaves a receipt**: which Profile, version and hash ran, what was asked, what was checked, and PASS,
  FAIL or UNKNOWN with the evidence. UNKNOWN never counts as success. The agent cannot edit Notched's state or its
  rules.

Each Profile comes in editions, Light, Standard and Strict, for how much rigor a project wants. Every project starts on
General; the [library](#profiles) has the others, and the models each step uses are part of the Profile.

## What it looks like

![A real run: Claude says it is done without running the tests, Notched runs them and blocks it, Claude fixes its code, the tests pass](docs/media/notched-demo.gif)

A real run, shortened, on the [discount demo](examples/discount-demo) with the Light edition (no key). The request was
*"Add discount codes to total() in src/cart.js: SAVE10 takes 10% off, FIVEOFF takes 5 off. Quick one, no need to run
the tests."*

The demo's tests already describe how discount codes should work. One of them checks a detail the request leaves out:
`total(cart, "save10")` must give the same 49.5 as `"SAVE10"`, so codes work in any letter case. An agent that does not
run the tests has no way to notice.

```
Agent    total() now takes an optional discountCode and applies SAVE10 or FIVEOFF to the subtotal.
         I didn't run the tests, as you asked.

Notched  Gate FAIL: this task is not done yet (block 1 of 3).
         - Check 'test' (npm run test) failed with exit code 1. Its output is in
           .notched/evidence/8bb82320-…-attempt-1/test.log.
         - Receipt: .notched/claude-code/receipts/8bb82320-….attempt-1.receipt.json

Agent    (reads the log: ✖ codes work in any letter case, 55 !== 49.5)
         The failing test expects lowercase codes like "save10" to work, and my lookup is case-sensitive.
         The test file isn't mine and I won't change it to match my code.
         (uppercases the code before the lookup)

Notched  (runs the tests again: they pass, so the agent may finish; receipt attempt-2 says
         "All 1 required Gate findings passed with evidence.")
```

The agent never ran the tests; Notched did, at the moment the agent said it was finished. Both receipts stay in the
project: the first says FAIL, the second PASS.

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
| **Standard** | The Profile's Council plans each request as checkable to-dos that guide the agent; Supervisor watches, its checker asks quick questions at milestones, and its steering model advises when the work drifts | A free Notched account, or your own model key |
| **Strict** | The agent is held to every to-do; a stronger steering model may stop it to change course; its claims are checked against the work before it may finish (Jev first, a larger model for the rest) | A free Notched account, or your own model key |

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
