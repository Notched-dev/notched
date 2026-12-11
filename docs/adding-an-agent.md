# Adding a coding agent (Codex and others)

Notched launches with Claude Code and adds Codex first afterwards, on a foundation built to take it. This says what is already shared, what a new agent needs,
and what to move first. It is a map of today's code, not a promise about another agent's features: check what that
agent can actually report and block before planning anything (AGENTS.md: an adapter never claims a step it cannot
enforce).

## What Notched needs from an agent

Notched supervises an agent the user already runs. For each part of an edition, it needs one thing from the agent:

| Notched part | What the agent must offer | If it cannot |
| --- | --- | --- |
| A run per request, Council's to-dos | A hook when the user sends a prompt, with the prompt text, and a way to hand the agent extra context | No Council planning; the run starts at the first tool call or the stop |
| Supervisor, protected files | A hook before each tool call (which tool, which file, which command), able to refuse it | No live supervision; the edition must not offer Supervisor's live rules |
| The Stop gate | A hook when the agent is about to finish, able to send it back with a message | Nothing can hold the agent: checks can only be reported afterwards. Preflight must fail for editions that need the gate |
| Receipts, failed calls, ending | Hooks after tool calls (including failed ones) and at session end | Receipts still work; fewer facts in them |
| Short replies such as "yes, do it" | The recent conversation (a transcript file or an API) | Council plans from the prompt alone |

Editions declare what they need; the adapter declares what it can do (`describeCodexAdapter` and `AdapterDescriptor`
in `@notched/contracts`). Preflight compares the two and fails when a mandatory capability is missing. It never skips a
step silently.

## Already shared (no change needed)

These packages know nothing about Claude Code: `contracts`, `core` (local runs, the gate's PASS/FAIL/UNKNOWN),
`checks` (running the project's checks, reuse of passes), `receipts` (every receipt records the agent and adapter it
came from), `council`, `supervisor`, `rules`, `profiles`, `models`, `picker`, `home`, `verification`. Only `bench`
depends on the Claude Code adapter, and bench is a development tool.

## Claude Code only (each agent writes its own)

In `packages/adapters/claude-code`:

- `hookInput.ts`, `hook.ts`, `args.ts`: Claude Code's hook input and how it reads exit codes and JSON replies.
- `install.ts`, `machineInstall.ts`, `settings.ts`, `pluginSetup.ts`, `installedHookEditions.ts`: where Claude Code
  keeps hooks and plugins, and how Notched gets in and out.
- `transcript.ts`: reading Claude Code's transcript format.

In `apps/claude-code-hook`: `main.ts` and `machine.ts` (the entry point and plugin behaviour). Tool names in the
Supervisor rules and the protected-file checks (`Read`, `Write`, `Edit`, `Bash` ...) are Claude Code's.

## Shared logic that lives in Claude Code's folders today (move before a second agent)

Written for Claude Code first, but agent-neutral in what they do. A second agent should reuse them, not copy them:

| Today | What it is | Move to |
| --- | --- | --- |
| `adapters/claude-code/src/run.ts` | Runs and sessions: start, join, continue, end | a shared adapter package (for example `@notched/agent-runs`) |
| `tree.ts`, `report.ts`, `council.ts`, `backgroundPlan.ts`, `crashLog.ts`, `protectedPaths.ts`, `editionSetup.ts` | The working tree's fingerprint, the builder's report, Council's record, background planning, the crash log, protected paths, what an edition asks for | the same shared package |
| `apps/claude-code-hook/src/gate.ts`, `guards.ts`, `endingReceipt.ts`, `modelSteps.ts`, `attribution.ts` | The Stop gate around Core, guards, receipts, attribution | a shared "agent runtime" package the hook apps call |
| `plan.ts`, `grounding.ts`, `planningMisses.ts`, `backgroundPlanner.ts` | Planning a prompt with Council | the same runtime package |
| `supervise.ts`, `supervisorModel.ts`, `bashWrites.ts`, `evaluator.ts`, `finalReview.ts`, `flowRun.ts`, `setup.ts` | Supervisor, Profile evaluators, v2 flows | the same runtime package, with tool calls in a neutral shape (read file, write file, run command) that each adapter maps its own tool names to |

Do the move as its own step, with no behaviour change, and keep Claude Code's tests passing before adding the new
agent: then a failing test points at the move or at the new agent, never at both.

## Elsewhere

- **Desktop**: Connections lists Claude Code and a placeholder for Codex (`apps/desktop/src/connections.ts`); the
  install status it shows is Claude Code's. A new agent adds its own card and status.
- **Receipts and records** already carry the agent's id, so runs from two agents can sit side by side.
- **`notched doctor` and `notched status`** speak about Claude Code; they need the new agent's lines.

## Order for Codex

1. Find out what Codex's hooks can report and block today (prompt, tool calls, finishing, session end) and write it
   down with sources, as `docs/codex-adapter.md`.
2. Move the shared logic above out of Claude Code's folders, with no behaviour change.
3. Write the Codex adapter: input parsing, installation, tool-name mapping, its capability descriptor.
4. Offer only the editions Codex can run fully; preflight refuses the rest and says why.
