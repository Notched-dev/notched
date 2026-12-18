# Context engineering in Notched (design, 2026-12-18)

Status: partly built (2026-12-18): the final review's symbol list, the notes store, notes from checks and steering, and Council and steering reading them. Since built: hotspots, the Desktop notes screen, and corrections (kept only when the user clicks Keep). Not built yet: layout notes, the bench comparison. The founder asked for it on 2026-12-18
("thats just context engineering for notched. we should get into that. also good to think of where its stored").

## The idea

Every model Notched calls (Council, the checker, steering, the final review) is only as good as what it is shown.
Today each run starts from zero: the prompt, a few conversation messages, the diff. Context engineering means Notched
decides, per Profile step, what each model sees, and learns a project over time so later runs see more of what
matters and less of what does not. The Profile owns this, as it owns the models: its `context` block says what its
steps are shown.

## What each model sees

| Step | Today | Added by this design |
|---|---|---|
| Council (plan) | The prompt, the last few conversation messages (`context` block: `conversationMessages`, `shorten`, `sessionRecord`) | Project notes: how checks run, layout, past drift, the user's standing corrections |
| Checker (quick yes/no) | To-dos, recent tool calls, the file being edited | Notes on areas the user said to leave alone (a cheap "is this file needed" prior) |
| Steering | To-dos, tool calls, diff, changed symbols and their callers (built 2026-12-18) | Project notes; past steering verdicts in this project |
| Final review | Claims, diff, check results | Changed symbols and callers (small job: the list exists) |

## Project notes

Short facts about one project, each with where it came from. Kinds:

- **Commands:** which checks exist, how long they take, which are flaky (from the gate's check runs).
- **Layout:** where tests live, generated folders, the main languages (from the tree, cheaply).
- **Hotspots:** files agents often break or churn (from receipts: send-backs, edit churn, steering).
- **Drift:** what past runs drifted into (from probe and steering verdicts).
- **Corrections:** what the user told the agent to stop doing ("don't touch the migrations"), taken from prompts only
  when a model judges it a standing rule, and only with the user's OK before it is kept.

Every note has: text (at most 200 characters), kind, source (run id, or "you"), first and last seen, and a count.
Notes no run has confirmed in 30 days fade out. A note the user writes or approves never fades. Steps get a capped
slice (about 1,500 characters for Council, less for the checker), most relevant first.

Rules carried over from AGENTS.md: notes never go into receipts (a receipt may record that notes were used, and their
hash); no source code in notes, only paths and symbol names; no prompt text kept except a correction the user
approved; the agent never writes notes itself.

## Where it is stored

**Decided 2026-12-18 (the founder): always local, even with Hosted.** Notes live in C below. Hosted never stores them;
a model sees them only inside one call, like the project facts. B (a committed, team-shared file) is not planned for now.

### The options considered

Three places, with different owners:

| Place | Shared with | Agent can edit? | Good for |
|---|---|---|---|
| A. `.notched/context/notes.json` in the project (gitignored, like the rest of `.notched/`) | Nobody; this machine, this checkout | No: Supervisor already blocks edits to `.notched/` | Learned notes. Survives runs, gone with the checkout |
| B. `notched.context.md` at the project root, committed | The team, through git | Only if Notched guards it (it can, like `.notched/`) | Notes a person wrote or approved: the team's standing rules for agents. Reviewable in PRs |
| C. `~/.notched/projects/<project id>/notes.json` | Nobody; this machine, every checkout of the project | No | Learned notes that survive a fresh clone or a worktree |

Later, D: Hosted sync for teams, opt-in, never for prompt text.

Recommendation: **learned notes in C, approved notes in B.** Learned notes are noisy and personal, so they stay on the
machine and outside the repository, which also means worktrees and fresh clones of the same project share them (keyed
by the git remote, else the folder). A note becomes shared only when a person approves it into `notched.context.md`,
where the team sees it in review. Notched guards both from the agent, so the agent cannot rewrite its own supervision.
A is simpler but loses everything with each worktree, and this project already works in worktrees.

## Order of work

1. Final review gets the symbol list (small).
2. Notes store (C) with the gate's check facts and layout, read by Council and steering, behind a `context` block
   setting (`projectNotes: true`) in the Profile. Desktop shows the notes and lets the user delete or approve them.
3. Hotspots and drift from receipts.
4. `notched.context.md` (B): approve, guard, read.
5. Corrections from prompts, with the user's OK.
6. Measure: bench cases run with and without notes, so it is shown to help before it is on by default.
