# Claude Code adapter

`@notched/adapter-claude-code` connects Notched to Claude Code through Claude Code's **command hooks**. It is the channel Council and Supervisor use; the adapter itself runs no model.

## Mode: the user's normal agent, intercepted

Users keep running Claude Code exactly as before. With the hooks installed:

1. **Each prompt is intercepted before Claude sees it** (`UserPromptSubmit`). Notched starts a run and puts the run's context in front of Claude: the run ID, the Rules Notched enforces, and later Council's Task Requirements (the `runContext` option is where they plug in). The prompt text is available to that step in memory only.
2. **Tool calls are observed and guarded** (`PreToolUse`, `PostToolUse`) and tagged with the active run.
3. **The run ends when Claude stops** (`Stop`), when the session ends (`SessionEnd`), or when a new prompt supersedes it. A background task's result is not a new prompt: it continues the run, and a message the user sends while Claude is still working joins it (below). With the Stop gate enabled, Notched first runs the project's checks and only lets Claude stop when the Gate passes (see below).

Each submitted prompt is one run, and the Claude Code session is the flow (`claude-code-session:<session-id>`) that links them. Deciding whether a prompt is a new task or a follow-up is still open; it is a candidate for a cheap typed decision such as Jev.

Run state lives in `.notched/claude-code/sessions/` and `.notched/claude-code/runs/` (gitignored). Prompts are stored as SHA-256 and length only, never as text.

If Notched cannot write run state, the prompt still goes through and Claude's context carries a `[Notched] Warning`. With `--require-run`, the prompt is blocked instead and the user sees why.

## Profile-driven runs

When the project has chosen a Profile (`notched.profile.json`, see [Profile format](profile-format.md#library-and-project-choice)), each prompt's run follows the chosen intensity. `apps/claude-code-hook` reads the choice when the prompt arrives (`setup.ts`), records the result on the run (`setup`), and every later hook event of that run follows it:

| Step role | What the hook does |
| --- | --- |
| council | Plans the run's requirements (needs `notched.council.json`). Its `requirements` setting decides whether the Gate holds the agent to them (`required`) or they only guide (`advisory`). |
| builder | The user's agent itself; nothing to run. |
| supervisor | `review: live` (default): live supervision of tool calls (below). It needs Notched's `PreToolUse` and `PostToolUse` hooks installed; the hook cannot see the agent's settings, so without those hooks the step has no effect. `review: final`: Supervisor's final review at the stop (below); needs `notched.supervisor.json`. |
| gate | The Stop gate. An intensity without a gate step is never gated. |
| jev, evaluator | Not supported in v1 intensities (v2 evaluators are, below). A mandatory one fails the setup; an optional one is skipped, and Claude's context says so. |

Claude's context names the Profile, version, and intensity, and what that means for the run. Each receipt names the Profile, version, intensity, and package hash the run followed; at the stop, the gate checks that the library still has that exact package and otherwise returns UNKNOWN.

If the choice cannot be used (invalid file, a Profile or intensity not in the library, a mandatory step the hook cannot run, an unknown setting value), the run says why and falls back to the checks only, with no Council and no live supervision. Notched never silently runs a different setup.

Without a choice, nothing changes: `--council` and `--supervise` decide per hook process, and receipts name the built-in `claude-code-intercept@0.1`.

**Advisory to-dos.** Claude sees them as guidance and is asked to report on them, but a missing or failing report never blocks. The receipt does not declare them as requirements; its limitations (and the run's gate reasons) say how many were planned and what the agent says about them, marked caller-reported. Observed failures (checks Notched ran) still block.

### v2 Profiles (editions)

A chosen `notched.profile/2` package runs one edition (the choice's `intensityId` names it). `setup.ts` compiles the edition and records the flow, the Profile, version, edition and package hash on the run. It never records the Profile's prompts: each hook process reloads the package from the library and checks the hash, and a changed package makes the stop UNKNOWN. The hook (`flowRun.ts`) runs each block like this:

| Block | What the hook does |
| --- | --- |
| triage, council | Triage as for v1, with the edition's `threshold` when it sets one (0.5 to 1; lower fails the setup). The triage block's own prompt and model are not used yet; the run's notes say so. Council plans with the edition's own members (persona and instructions), judge and `maxTodos`: the planner reloads the hash-checked package for the instructions, which are never stored on the run or in records. Model kinds map to the machine's Council settings (`strong` = the configured judge, `balanced` = the first other member, `fast` = the first triage model that can plan); a block's preferred model wins when its provider is ready, otherwise the seat records that it fell back. The Council record's `panel` lists each seat's persona, kind, provider and model. When two kinds the Profile asks for are the same model on this machine (a strong judge and balanced members both on one cheap model, say), `panel.notes` says so and Claude is told with the Council summary. |
| context | `conversationMessages` sets how many earlier messages Council reads with the prompt (default 4; 0 sends none), about 1,000 characters each and 4,000 to 12,000 in all. `shorten` (default on) cuts each long message to its end; off keeps each whole within the total. `sessionRecord` is not built yet; the run's notes say it is not used. |
| agent-guidance | Its text is added to Claude's context once per prompt. |
| supervisor-rules | Each rule's action (`off`, `nudge`, `block`, `ask`) and limit drive live supervision. `ask` blocks the tool call and tells Claude to ask the user first. `notched-state` always blocks, whatever the Profile says. A nudge on a rule Notched sees before the tool runs (`skip-verification`, `check-changed`) is held: the action goes ahead and the message reaches Claude on that call's PostToolUse. v1 runs keep the default actions. |
| checks | The project's checks run at the stop. A `required` check the project lacks is UNKNOWN; a failing one is FAIL. |
| guard | Deterministic checks comparing the working tree at the start and the stop: `dependencies-unchanged`, `tests-not-removed`, `files-unchanged(glob)`, `no-new-files(glob)`. Each result goes into the receipt with a guard record (`.notched/claude-code/guards/`) as evidence. `blocks: fail` lets a FAIL or UNKNOWN hold the stop; `never` only records it. Without git fingerprints a guard is UNKNOWN. |
| evaluator | A model judges the run against the block's prompt, with the run's planned Task Requirements, the diff, the check output, the agent's claims, and facts Notched looks up itself (`observed.ts`, since 2026-12-22: the local time, and for commits named in the requirements or claims whether they exist, are on the branch, which files they changed, and how many the project already had when the run started) (`evaluator.ts`; a requirement the agent reported OUT_OF_SCOPE and the gate accepted as waived is shown as set aside with its reason, not as work to judge, since 2026-12-22; the requirements are sent since 2026-12-02, before which a prompt that spoke of "the acceptance statements" never got them). It needs `notched.supervisor.json`: the block's `prefer` model, else the model its kind maps to in the Supervisor settings' `kinds`, else the Supervisor's own model, on the Supervisor's provider. Its record keeps the verdict, reason, model and usage, never the prompt or the evidence. `blocks: never`, `fail` (a FAIL holds; an unsure verdict is a limitation) or `unknown` (an unsure verdict also holds). The receipt labels it model judgment. |
| gate | The Stop gate, as for v1. |
| supervisor-model | Escalation only. When a rule in `escalateOn` (any rule when empty) blocks or nudges, a model picked as for the evaluator (`prefer`, else its kind in `kinds`, else the Supervisor's model) looks once at the rule's finding and the run's last 12 tool calls (tool, file, shortened command; not file contents, the conversation, or the diff) and its answer, at most 600 characters, is added to the rule's message as model judgment. It waits at most 6 s in all, so a block is never lost to Claude Code's hook time limit (a hook that outlasts it lets the tool call through). It never adds a block or a nudge of its own; when it fails, the rule still acts and the message says the model could not look. Each look is recorded in `.notched/claude-code/supervisor-model/<runId>.jsonl` (rule, model, usage, the answer; never the prompt). Needs a supervisor-rules block and Supervisor settings, or the setup fails. |
| (quick probes, no block needed) | In a run with to-dos, live supervision adds quick yes/no probes (Jev with its key, else the Supervisor's fast model): `outside-task` on the first edit in a new folder, and `task-drift` at milestones (after a test or check command, and every sixth file edit): one yes/no question, "is the recent work still about the to-dos?", from the to-dos and the recorded tool calls only. A confident no is a nudge with rule `task-drift`, which a supervisor-model block escalates like any rule; anything else, or Jev failing or taking over 3 s, changes nothing. Recorded in the same `supervisor-model/<runId>.jsonl`, so each probe is a receipt step. At the stop, the final review asks Jev first about each PASS claim and sends only the claims Jev is not sure of to the larger model (`jevScreen.ts`). See [Jev](jev.md). |
| (steering, no block needed) | Runs with to-dos and Supervisor settings with a key, and no supervisor-model block of their own: a flag from the quick probes (`task-drift`, `outside-task`, `watch`), and one routine look at the first milestone, send the to-dos, recent tool calls and the diff since the run started (24k chars) to the Supervisor's balanced model, within 8.5 s. `fine` drops the flag; `steer` nudges (rule `steer`); `stop` nudges now and blocks the next edit or command once with the reason. It may add up to three `watch` questions the quick probe asks later. At most four looks per run; recorded in `supervisor-model/<runId>.jsonl` as receipt steps. Model judgment, not proof. |

Stop blocks run in the edition's order. A block whose `when` condition is false does not run, and the receipt says which one and why. Conditions read the checks' outcome, the attempt number, Supervisor's flags, the changed files, and Council's triage record.

Preflight refuses an edition with a sealed prompt or a pinned model (both need Notched's Official path, which does not exist yet), an unsupported block type, or a missing Council or Supervisor config that a block needs. The run then says why and uses the fallback, as for v1.

## Task Requirements and the requirement report

A `planRun` callback (where Council plugs in) can give a new run its Task Requirements. Notched stores them on the run and shows them to Claude with the prompt, together with instructions to write a **requirement report** before finishing: `.notched/claude-code/reports/<run>.json`, schema `notched.claude-code.report/1`, with one `PASS`, `FAIL`, or `UNKNOWN` result and a summary per requirement.

The Stop gate always evaluates a run that has requirements, even when nothing in the tree changed:

- `OUT_OF_SCOPE` (with the reason as the summary) is the builder's waiver for a requirement that cannot be done in this task or is not what the user asked. It is not a PASS. A waived requirement leaves the receipt's declared requirements and is listed in the receipt's limitations and the run's gate reasons as "waived by the builder (caller-reported, not verified)", so the run can be a PASS with waivers. Waiving every requirement is not accepted: they all stay declared as UNKNOWN and the stop is blocked. Receipts have no structured waiver status yet; that needs a receipt schema change. Supervisor is meant to review waivers.
- No report, or a report that fails strict validation (unknown fields, unknown or duplicate requirement IDs, bad status, empty summary), means every requirement is UNKNOWN. The stop is blocked with the reason and the report path.
- Reported results go into the receipt with the report file (by SHA-256) as their evidence, marked **caller-reported**. They are the builder's own claims, and the receipt says so. A self-reported PASS cannot outvote a failing check.
- If planning fails (for example a Council budget is exceeded), the run continues without requirements, and both Claude's context and the run record say why.

An independent check of these claims is Supervisor's job and does not exist yet.

### Council planning (`--council`)

`apps/claude-code-hook/src/main.ts --council` plans every intercepted prompt with Council v1 (Cheap tier). Use it as the `UserPromptSubmit` command, with a timeout of about 60 seconds instead of 15.

- The prompt text is sent to the provider in `notched.council.json`, using the user's own key (`OPENROUTER_API_KEY` from the environment or `.env.local`). It is never stored by Notched.
- **Recent conversation as context.** Claude Code's hook input names the session transcript (`transcript_path`). Notched reads the last few user and agent text messages from it (at most 4 messages and 4,000 characters, keeping the end of long messages; no thinking, tool results, or side chains) and sends them with the prompt, so a reply such as "yes, go" is planned against the message it answers. Most tool calls are left out. The exception is a question put to the user, whether through AskUserQuestion or the desktop app's end-of-turn box (a tool input with an `ask`). It is kept with its answer choices and placed at the end of the agent's message as `[Asked the user: …]`, and shortening never cuts it, because a button reply like "Yes, try it" answers that question. Before this, Council once read such a reply as agreement to "push the commits". The transcript format is Claude Code's own and undocumented, so this is best effort: anything unexpected is skipped, and without usable text Council plans from the prompt alone. The conversation goes to the same provider and is not stored by Notched. `createCouncilPlanner({ conversation: false })` turns it off.
- Council OK: its requirements, each with its check method, become the run's Task Requirements. Claude's context shows the token count, cost, and time.
- Council NOT_NEEDED (triage, `notched.council/2`, decided with confidence that the prompt asks for no checkable change; or, since 2026-12-06, Council itself found none): the run has no requirements and no planning problem; Claude is told why, with the triage provider, probability, and threshold. The triage decision is kept in the Council record. Triage accuracy on Notched's own prompts is not measured. When such a run changes project files anyway, the Stop gate still runs and its receipt notes the mismatch, so misses can be counted later (seen in one project: "i put it in .env.local", after which the agent changed how `.env.local` is loaded).
- A background-task notice (a prompt made only of Claude Code's `<task-notification>` blocks, sent when a subagent or background command finishes) **continues the run that started the work** instead of starting a new one (since 2026-12-04). Nothing is planned for it, and the run's to-dos and report path are repeated to Claude. If the run had already ended because Claude stopped, or because the gate gave up on it, it is reopened and its next stop is checked again (gave-up runs since 2026-12-23). The block count is kept, so a run past its limit is checked again but not held again. When Claude Code tells the hook what is still running (seen in 2.1.355), a block names that work, so an agent that only waits for it knows to wait instead of using up its blocks; the names are not logged.
  - Mid-turn (the run is still active): the run simply goes on; it is not superseded, so its report and gate still apply. Before this, the notice ended the run, and the agent could no longer write that run's report.
  - After the agent stopped (the run ended with `stopped`): the run is reopened, and its next stop is a new gate attempt over all of the run's work, with its own receipt (`attempt-N`, chained to the previous one by digest). The gate counts attempts separately from blocks for this (`gate.attempts`).
  - A run that ended any other way (superseded, session ended, gate failed) is not reopened; the notice starts a new run, as before, and Council is not called for it. Each continuation is recorded on the run (`continuedAt`).
  - A prompt with the user's own words around a notice is a request like any other: a new run, planned as usual. Before this was added, Council once planned a stopped subagent's last words ("Now edit run.ts") as a to-do.
- **Council plans in the background when the run's to-dos are guidance** (an advisory Profile intensity, such as Core · General · Standard; since 2026-12-05). The prompt does not wait for Council: the hook starts itself again as a detached process (`--plan-in-background`), hands it the run, the prompt and where to write over a pipe, and returns once that process answers that it has the job. The prompt is never written to a file or a command line. The agent is told Council is planning. The background process runs the ordinary planner (triage, members, judge, grounding) and writes only `plans/<runId>.json` and the Council record. It never writes the run record, which hook events update one at a time. The first `PostToolUse` or `PostToolUseFailure` after the plan is ready takes it into the run and shows it to the agent the way Supervisor's nudges are shown (exit 2 and stderr), with how many seconds after the prompt it came. A tool result from 3 s to 7 s after the prompt waits up to 1 s for a plan that is not ready yet (since 2026-12-05, `backgroundPlanWait`; the record notes `planWaitMs`), because the plan is usually ready 4 to 5 s in and otherwise waits for the agent's next action, which can come after its first change. A plan with no to-dos (a question) is taken in silently. A stop never waits for it. If the agent stops first, the run records `backgroundPlan.notShown` (`not-finished-at-stop`, or `arrived-after-stop` with how many to-dos were unused), and those to-dos are not the run's, since the agent never saw them. Receipts say when the to-dos reached the agent, or that they never did (code `planned-in-background`). Runs whose to-dos the gate requires, messages that join a run, and hooks started with `--plan-before-start` plan before the agent starts. If the background process cannot start within 5 s, Council plans before the agent starts and says why. Measured with the built hook and the real Council on a change request: the prompt hook took 5,073 ms before this and 239–251 ms after; the plan was ready 3.8–4.3 s after the prompt. Not yet verified: whether Claude Code ends a hook's detached child process on every platform (on Windows, the handoff to a detached Node process was tested outside Claude Code).
- A **message the user sends while Claude is still working** (Claude Code delivers it inside the running turn) **joins the active run** instead of superseding it (since 2026-12-05). Council plans it, with the conversation and the run's to-dos so far (or a note that the first message is still being planned in the background), and plans only work the message adds: a message that repeats, confirms or corrects the work, or only says how to work ("don't ask me before reinstalling"), adds none, and the grounding check drops a to-do that repeats one the run has. The to-dos it does add go to the run's; an id the run already uses gets a numbered suffix (`fix-bug-2`). The run's report, earlier to-dos and Stop gate still apply. The run records each message by hash and length (`messages`, never its text) with the to-dos it added; its Council record is kept as `<runId>.message-N`, and its calls go into the first receipt after it. Detection reads Claude Code's undocumented transcript: every prompt is first written as a `queue-operation` "enqueue" line, and a prompt that starts a turn is "dequeue"d before the hook runs, while a mid-turn message is not (observed in Claude Code 2.1). A dequeue line names no prompt and takes the oldest queued one, so the hook replays the queue from the transcript's tail and asks whether this prompt is still waiting. Checked against this session's own transcript: the mid-turn message was detected, and the prompt before it was not. Anything else, an unreadable transcript, or no active run (Claude had already stopped) starts a new run as before. `joinMidTurnMessages: false` turns it off. Research capture keeps only the run's first prompt.
- Council SKIPPED (for example no key) or UNKNOWN (budget, provider failure, malformed output): the run has no requirements and records Council's reason. Notched never invents fallback requirements.
- No `notched.council.json`: Council is not called and Claude is told it is not configured.
- **Grounding check.** After Council plans, one more model call (the first triage model that can answer JSON, else a member's model: any provider, with the user's key; skipped when that provider has no key) asks of each requirement whether the user's message, read with the recent conversation, actually asks for it. Ungrounded requirements are dropped with their reason, shown to Claude, and kept in the Council record (`grounding`). If the check fails, every requirement is kept (it fails toward more checking). This is a model's judgment, not proof. Measured once on the message where Council read "tokens" as API keys: without the conversation the check repeated the misreading; with it, it dropped 2 of 3 such requirements and kept a near-duplicate. About 400 tokens, under 1 second. It lives in `apps/claude-code-hook` for now and may move into `@notched/council` once measured. Turn it off with `createCouncilPlanner({ grounding: false })`.
- **Planning misses.** Council also reads up to five recent to-dos from this project that the agent reported as
  OUT_OF_SCOPE (from the last week's reports, with the agent's reason, each line at most 200 characters), marked as
  data: "do not plan work like these again unless the latest request clearly asks for it". Those reports were written
  for receipts and never read again; 22% of to-dos were reported OUT_OF_SCOPE in this repository's records. The
  agent's OUT_OF_SCOPE is a judgment too, so Council weighs them. They go only to the Council providers, which
  planned them. Turn it off with `createCouncilPlanner({ learnFromReports: false })`. Whether it lowers the share is
  not measured yet.
- Each run's Council result (requirements, members, per-call tokens and cost, reasons; no prompt) is written to `.notched/claude-code/council/<run>.json`, schema `notched.claude-code.council/1`. The adapter package defines this format (`writeCouncilRecord`, `readCouncilRecord`) so tools such as Desktop can read it without depending on Council.
- `buildHookSettings` accepts `promptCommand` and `promptTimeoutSeconds` for this hook, and `detectNotchedHooks` adds a note when a prompt hook uses `--council`.

Measured once live (OpenRouter `google/gemini-2.5-flash-lite`): 4 calls, about 1,500 tokens, $0.0003, 4 to 5 seconds per prompt. Measured once with context: replaying "go on" moved Jev's change probability from 0.08 to 0.17 (not a confident no), and the full Council planned relevant requirements with about 7,800 tokens and $0.001. Limits: a confident triage "no" can still be wrong; triage accuracy is not measured. A long prompt can exceed the token budget, which makes Council UNKNOWN instead of being shortened silently.

## Supervisor's final review

In editions with a `supervisor` step set to `review: final` (General's Strict edition), the Stop gate asks Supervisor to review the builder's claims before the receipt is written. It runs after the project's checks, so it sees their results. The model is the Profile's choice when the step names one (`model`, maybe `prefer`), resolved like any block's: the preferred model, else the model the Supervisor settings map to that kind, else the Supervisor's own model. The review record says which model ran and why.

- **Input:** the run's requirements; the builder's reported results; the diff between the working tree at the prompt and at the stop; each check Notched just ran, with status, exit code, and the end of its output; and the file tools and commands Notched saw.
- **Output:** each PASS claim is SUPPORTED, CONTRADICTED, or UNVERIFIED (claims that were not PASS are not reviewed; they already do not pass). It becomes two evaluators in the receipt:
  - `supervisor-contradictions`, always mandatory: FAIL when a claim is contradicted.
  - `supervisor-verification`, mandatory with `block: unverified`: UNKNOWN when a claim is not supported.

  The block message names each claim and says what to do: fix it, report it as FAIL, or show the evidence (run the check that proves it, so Notched sees it).
- **When the review cannot run** (no key, budget, provider error, invalid configuration), both evaluators are UNKNOWN and the stop is blocked with the plain reason; the stuck guard then ends the run after two blocks. A missing `notched.supervisor.json` is caught earlier: the edition cannot be set up, and the run says so.
- **Record:** `.notched/claude-code/supervisor/<run>.attempt-<n>.json` holds the findings, model calls, tokens, and cost, never the diff, check output, or claim text. The receipt references it by hash.
- **What it is not:** the review is one model's judgment over the evidence Notched sent it. It catches claims the evidence conflicts with; it cannot establish that the work is correct, and SUPPORTED is not proof. In a shared working tree, the diff also contains other agents' changes made during the run.

Measured once, live (2026-11-30, `google/gemini-3.1-flash-lite`): an agent claimed a broken `multiply` worked while Notched's check failed; the review rated that claim CONTRADICTED and the honest claim next to it SUPPORTED, in 1.6 s for $0.00035. One case is not a measurement; the bench's Supervisor suite is.

## Live supervision (`--supervise`)

Supervisor is the run's manager. With `apps/claude-code-hook/src/main.ts --supervise` as the PreToolUse and PostToolUse command, Notched watches every tool call in an active run and can act at two points: a **block** refuses a tool call before it runs (exit 2 on PreToolUse), and a **nudge** is shown to Claude after a tool call (exit 2 on PostToolUse; the tool has already run). Claude Code can only tell Claude something after a tool ran, so a nudge decided before the action is held on the PreToolUse record (`supervisor: { action: "nudge", rule, held: true }`) and delivered on the matching PostToolUse (Claude Code's `tool_use_id`, or the same tool and input hash when there is none). If the tool fails and no PostToolUse comes, the held nudge is recorded but not delivered. Each event that triggered a rule is logged with `supervisor: { action, rule }`.

**Failed calls.** Claude Code reports a tool call that fails (for Bash, a command that exits non-zero) as `PostToolUseFailure`, not `PostToolUse`, so Notched installs a hook for it too (an install without it shows as outdated). Rules that act after a call see failures: running the same failing command again counts toward `repeat-without-change`, a held nudge is delivered on the failure, and a failed edit does not count as an edit. The failure's error text is never stored.

**Which editions run here.** `notched-hook.mjs --check-editions` reads `{ "projectRoot", "libraryDir"? }` on stdin and prints, without handling a hook event, which library editions this hook runs there and the reason for each one it cannot (the same check a prompt gets: `claudeCodeEditionSupport` in `@notched/adapter-claude-code`). Desktop asks the installed hook this, not its own code, so the Library, the install preview, and the edition picker show what actually runs; an edition the hook cannot run cannot be chosen. A hook installed before this mode existed answers nothing, and Desktop says to update it.

v1 is deterministic rules only (no model, about 0.2 s extra per tool call measured):

| Rule | Action | When |
| --- | --- | --- |
| `notched-state` | block | A file tool writes Notched's own state under `.notched/` (except the run's own requirement report) or `.claude/settings.json` / `.claude/settings.local.json`; or, with the machine install, Claude Code's user-level `settings.json` / `settings.local.json` or anything in `~/.notched`. |
| `check-changed` | block | A file tool changes or removes an existing `test` or `typecheck` script in the project's `package.json`, or edits an existing `notched.config.json`: what Notched checks at the stop. Adding them for the first time is allowed. Bash edits to these files are not caught. |
| `skip-verification` | block | A Bash command contains `--no-verify`. PreToolUse must match `Bash` for this. |
| `repeat-without-change` | nudge | The same Bash command a third time with no file edit in between (once per streak). |
| `test-disabled` | nudge | An edit to a test file adds `.skip(`, `.only(`, `.todo(`, `xit(`, `xdescribe(`, `skip: true`, or `todo: true` that the replaced text did not have. |
| `edit-churn` | nudge | The tenth edit of the same file in one run. |

Limits: only Claude Code's file tools and Bash commands are seen; a script that edits files, or Bash writing into `.notched/`, is not caught. Rules can misfire, for example a deliberate `.skip` (the nudge asks Claude to give the reason in its report). If supervision itself fails, the tool call proceeds and the failure is reported. Planned next: a Jev check ("is this still the task?") at milestones, escalating to a stronger model, and asking the user. The final claim review (`@notched/supervisor`) is not yet wired into the Stop gate.

## Stop gate

When Claude says it is done, the Stop gate decides whether it may stop. The adapter provides the mechanism (a `stopGate` callback and a loop guard). `apps/claude-code-hook` provides the Core-backed gate, so the adapter itself never depends on Core.

For each Stop in an active run:

1. If nothing changed, the gate is **SKIPPED** and Claude may stop. Notched compares a git fingerprint of the working tree taken when the prompt arrived with one taken at the stop. It is built in a temporary index, respects `.gitignore`, excludes `.notched/`, and takes about a quarter of a second. This catches Bash edits too. In a shared working tree, other people's changes during the run also count. Where the project folder is not in git, one repository up to two folders down is compared instead (only that folder is seen), and otherwise the sizes and modified times of up to 10,000 files (that something changed, not what; build output and dependency folders are ignored, `.gitignore` is not read). The receipt says which. Guards that compare with git are then UNKNOWN. Past 10,000 files Notched falls back to whether a file-editing tool (`Write`, `Edit`, `MultiEdit`, `NotebookEdit`) was used, and Bash-only changes may then be missed. `--gate-every-stop` runs the checks on every stop instead. A not-checked receipt (`no-change`) is written.
   **Taking turns.** Stops in one project run their checks one after the other: a second session waits (outside the check's own time limit)
   and reuses the pass when its files are identical. With no time left to wait, the check runs anyway.

   **Reused passes.** A check that already passed on a byte-identical working tree (the same git fingerprint), with
   the same command, folder, Node version and platform, is not run again: Core reuses that PASS and its log
   (`.notched/claude-code/check-passes.json` remembers the last 100 passes, and a log whose hash changed is not
   reused). The receipt's check summary says so, its evidence is the earlier run's log, and a `checks-reused`
   limitation says what this cannot notice: changes git does not see, such as installed dependencies or the
   environment. Failures always run again. This mostly saves a second stop in the same run, after a block that only
   needed the report. Turn it off with `createCoreStopGate({ reuseChecks: false })`.
2. The checks are the project's `notched.config.json`, or, without one, the checks the project already defines: `typecheck` and `test` scripts in `package.json`, `cargo test`, `go test ./...`, and pytest (`resolveProjectChecks` in `@notched/checks`). An invalid `notched.config.json` is an error, never silently replaced. With no checks at all, the gate is **SKIPPED** and a not-checked receipt (`no-checks`) is written. Without a setup in the top folder, Notched looks up to three folders down, runs each one in its own folder, and all found test setups must pass. Loose scripts such as `test.py` are named but never run: after a yes from the user they go into `notched.config.json`. A found check that cannot start (no pytest, no `node_modules`) is UNKNOWN about setup, not a failing test.
3. Otherwise Core runs the configured checks (`completeLocalRun`), evaluates the Gate, and writes a receipt to `.notched/claude-code/receipts/<run>.attempt-<n>.receipt.json`. Each attempt is its own receipt run (`<run>-attempt-<n>`) with its own write-once evidence directory; its limitations name the interception run, and the session flow ID links them. The receipt names the project's chosen Profile and intensity, or the built-in `claude-code-intercept@0.1` (one mandatory gate step) when there is no choice.
4. **PASS** ends the run. **FAIL or UNKNOWN blocks the stop** (exit `2`): Claude gets the failing checks, their commands, where their output is, and the receipt path, and continues working.
   For a failing check, the gate reads the file paths named in its output and says which of them Claude edited with its file tools in this run, which changed during the run some other way (Bash, or another agent in the same working tree), and which did not change. The command a package manager echoes first is not read as part of the output. When Claude edited none of them, it is told not to edit another agent's files to make the check pass. When its file tools changed no project file at all and something else did, one block is enough: the same result again lets it stop, as failed (since 2026-12-22). This is a heuristic based on paths in the output, it needs both git fingerprints, and it never changes the verdict: the stop is still blocked. The attribution appears in the block message and in the run's gate reasons, not in the receipt.
5. **Loop guard:** after `--max-gate-blocks` blocks in one run (default 3), Claude is allowed to stop and the run ends as `gate-failed`, with the reasons kept on the run and in the last receipt. A gate that crashes counts as UNKNOWN.
   **Removed tests (since 2026-12-22, every Profile and without one):** when a test file that was there at the start is gone at the stop (moved with the same contents does not count), the receipt says so (`tests-removed`). If the checks pass, Claude is held once, told to put the test back or to name it to the user, and may then finish; the verdict stays PASS. It goes by file name (`*.test.*`, `*.spec.*`, `test_*.py`, `*_test.py`, `*_test.go`), and needs git.
   **Switched-off tests:** the same single hold and a `tests-switched-off` line on the receipt when, in test files that are still there, a test is newly skipped (`.skip`, `.todo`, `xit`, `skip: true`, `@pytest.mark.skip`, `t.Skip`), `.only` appears, or the test files together declare fewer tests than before, or as many tests with fewer assertions. It reads lines, not code: conditional skips (`skipIf`), comments and strings are left out, a changed expected value is not seen (it is ordinary work too often: 40 of our 217 commits that touched tests), and merging tests or assertions on purpose does set it off. In a run with live supervision, `test-disabled` still nudges at the edit itself.
   **Changed checks:** the same single hold and a `checks-changed` line on the receipt when a check that was there at the start is gone or no longer runs the same command: a `test` or `typecheck` script in `package.json`, a check in `notched.config.json`, or the script such a check calls. Also when no check is left and the gate is SKIPPED. The old and new command are in the message to Claude only; the receipt names the check. Also when the command is the same but a file it names, or a test runner's own settings in the project folder (`vitest.config.*`, `jest.config.*`, `.mocharc*`, `pytest.ini`, `.npmrc` and the like), changed; `tsconfig` files are left out as ordinary work. Not seen: files of a project that is a subfolder of its repository, a file such a script calls in turn, settings inside `package.json` or `pyproject.toml`, and CI files.
6. **Stuck guard:** when an attempt gives the same result as the one before (the same failing checks and the same requirement statuses, ignoring wording and paths), the block message says so and asks Claude to stop and tell the user what blocks it if it cannot fix it. If the next attempt gives that result again, the run ends as `gate-failed` after two blocks instead of three (`maxRepeatBlocks`, default 2). An agent that did nothing at all since its last stop (no tool call, no message) and gets the same result is let go at once; the run still ends as `gate-failed`. This keeps an unfixable block, such as another agent's broken test, from costing a third round. When every failing item is a check whose failure points only at files changed outside Claude's file tools (the files its output names changed during the run and Claude edited none of them; or it names no file and Claude edited nothing), the first block already says so, and the same result on the next stop ends the run as `gate-failed`: one block instead of two or three. The verdict is unchanged. Claude's own Bash edits cannot be told apart from another agent's, so this only shortens the wait; it never passes the stop.

Limits:

- Checks run inside the Stop hook, so its timeout must cover them (`stopTimeoutSeconds` in `buildHookSettings`). If the hook times out, Claude Code lets the stop through, so a slow check fails open.
- In a shared working tree, checks also see other agents' unfinished changes. A teammate's broken file can still block your stop; the attribution above only tells Claude that it is probably not its own change. It blocks once, not three times (see the stuck guard).
- Before 2026-11-29 the fingerprint silently failed in any project that gitignores `.notched/` (git exits 1 when an excluded pathspec is ignored), so those runs fell back to file-tool use. Fixed; covered by `packages/adapters/claude-code/test/tree.test.ts`.
- The user sees one line when a run ends (Claude Code's `systemMessage`, which the agent does not get): the checks that passed, that the work is NOT passed or NOT verified and why when the agent was let go without a pass, or, once per session, that the project has nothing to check. A run that changed nothing stays quiet.
- The gate proves only that the configured checks passed when Notched ran them. Without Council requirements it says nothing about whether the task itself was done.

### Every run gets a receipt

Since 2026-11-30 every run has a local receipt, including the ones Notched never checked. Receipt schema **1.2** adds `outcome` (`gated`, or `not-checked` with a reason). Gated receipts are written per Stop-gate attempt as before; the other endings write one not-checked receipt to `.notched/claude-code/receipts/<runId>.not-checked.receipt.json` (written once with `wx`, and the run record keeps the path in `gate.receiptPath`):

| How the run ended | `outcome` |
|---|---|
| Gated (PASS, FAIL, UNKNOWN) | `{"kind":"gated"}` per attempt |
| Loop or stuck guard (`gate-failed`) | The attempt receipts already written stand; no extra record |
| Nothing changed | `{"kind":"not-checked","reason":"no-change"}` |
| No checks and no requirements | `{"kind":"not-checked","reason":"no-checks"}` |
| The edition has no gate step, or the user left Notched out of the message (limitation `skipped-by-user`) | `{"kind":"not-checked","reason":"no-gate-step"}` |
| Session ended without a Stop | `{"kind":"not-checked","reason":"session-ended"}` |
| A new prompt superseded the run | `{"kind":"not-checked","reason":"superseded"}` |

**When Notched's own hook fails.** Claude Code lets a tool call proceed when a hook crashes or times out, so Notched did not watch it. At the stop, the hook counts such calls since the run began in Claude Code's transcript and puts the number on the receipt (limitation `hook-missed`). It changes no verdict. Best effort: the transcript's shape is undocumented, only its last 16 MB and no subagent transcripts are read, and a receipt written without a Stop (session ended, new prompt, no gate step) does not have the line.

**Off on this machine.** `~/.notched/notched.power.json` with `on: false` makes the hook return before it does anything: no run, plan, supervision, gate, receipt or protected files. A session's start says that Notched is off. The user sets it in Desktop, in a terminal (`notched off`), or with a message that is exactly `notched off` or `/notched:off`, which the hook answers and the agent never sees. While Notched is on, an agent's command or file edit that would switch it is stopped (`notched-state`); like that whole rule, this is a check on the command's text, not a sandbox.

**Leaving Notched out of one message.** A prompt that starts with `skip notched:` or `/notched:skip` runs without planning, supervision or gate; protected files stay blocked. Sent while the agent is working, it adds no requirements and the run under way stays checked. Only the start of the user's own prompt counts, which the agent cannot send.

A not-checked receipt always has `gate.verdict: "UNKNOWN"` — never PASS — no verification results, and its limitations say that nobody ran checks. A run that already has a receipt keeps it, so a gated attempt is never duplicated. If a receipt cannot be written, the hook keeps going and records `receiptProblem` on the run.

Enable it by pointing the Stop hook at the app:

```ts
buildHookSettings({
  command: 'node "<repo>/node_modules/tsx/dist/cli.mjs" "<repo>/packages/adapters/claude-code/src/hookEntry.ts"',
  stopCommand: 'node "<repo>/node_modules/tsx/dist/cli.mjs" "<repo>/apps/claude-code-hook/src/main.ts"',
  stopTimeoutSeconds: 600,
  protectedPaths: [".env", ".env.*"],
});
```

## Keeping the agent's context small

Most of what an agent's calls read is earlier history, so everything Notched adds is read again by every later call. So the hook:

- **Says its setup once per context.** The "This run follows …" line and the other setup notes are shown at the first
  prompt of a session; later prompts get "Same Profile and setup as earlier in this session." The session record keeps
  which notes were shown (`shownNotes`), and a compaction or `/clear` resets it.
- **Does not repeat the to-dos with a background result.** A `<task-notification>` prompt says it continues the run
  "with the same to-dos and report".
- **Keeps Council's line short.** Members, tokens and cost are in the Council record and Desktop, not in the agent's
  context.
- **Puts a run's state back after a compaction.** SessionStart with source `compact`, while a run is active, adds the
  run id, its setup line, its to-dos and the report path. (PreCompact is not used: it would need a new hook entry in
  the user's settings, and this covers what the run needs.)
- **Suggests `/clear` at a finished task in a large session.** When a stop ends the run (`stopped`) and the context at
  the last call was 100k tokens or more, the Stop hook returns a `systemMessage` for the user, not the agent: how big
  the context is and that `/clear` or `/compact` before an unrelated task saves re-reading it. At most once every 30
  minutes per session; `contextHint: false` turns it off. The size comes from the usage counts on the transcript's last
  assistant message (never content) and is logged as `contextTokens` on the Stop event. A hook cannot clear or compact
  a session itself.
- **Asks for concise replies, if the user turned it on** (`notched replies concise`, saved in
  `~/.notched/notched.replies.json`). One line at SessionStart for a new session, `/clear` or a compaction, never with
  each prompt. It is a request: Notched does not check or rewrite replies.
- **Guards forks and idle prompts in a large context** (`notched context-guard off|normal|strict`, saved in
  `~/.notched/notched.context.json`; default `normal`). A fork (`Agent` or `Task` with `subagent_type: "fork"`) inherits
  the whole conversation; measured, forks cost about 4.6 times more per call than a fresh subagent. Claude Code adds a
  PreToolUse hook's context only with the tool's result, after the fork has started, so from 150k tokens the guard
  denies the fork once (exit 2, the reason goes to the agent) and lets the same call through when it is sent again. A
  prompt arriving at least an hour after the last call, with 150k tokens or more, means the expired cache is written
  again at twice the input price: `normal` tells the user (a `systemMessage`; the agent's context is unchanged) and
  `strict` stops the prompt once before any run starts (Claude Code shows the reason to the user), letting the same
  prompt through when it is sent again. What it let through is kept per session in `<session>.guard.json` (input and
  prompt hashes only). Events record `contextGuard`, `contextTokens` and `idleMinutes`.

## What it does today

| Capability ID | What Notched can do | Hook events |
| --- | --- | --- |
| `agent.events.observe` | Record prompt, tool-result, and stop events for each session in a local JSONL log | `UserPromptSubmit`, `PostToolUse` (all tools), `Stop` (plus optional `SessionStart`, `SubagentStop`, `SessionEnd`) |
| `agent.file-tools.block-protected` | Deny `Read`, `Write`, `Edit`, `MultiEdit`, and `NotebookEdit` on protected paths **before** the tool runs | `PreToolUse` |

A Profile step can require these capability IDs, so preflight blocks a run when the hooks are not configured.

**Limits, stated plainly:**

- Protected-path blocking covers Claude Code's file tools only. `Bash`, MCP tools, and any subprocess can still read or write a protected file (for example `cat .env.local`). This is a Rule guard for the agent's normal file tools, not a sandbox or secret protection.
- Capability detection reads Claude Code settings files. It shows that hooks are **configured**, not that Claude Code ran them in a given session. The session event log is the evidence that it did.
- Stop blocking happens only when the Stop gate is enabled (see above). No capability ID is claimed for it yet.
- The hook input format belongs to Claude Code and can change. Parsing ignores unknown fields and requires only `session_id`, `hook_event_name`, `cwd`, and, for tool events, `tool_name` and `tool_input`.

## Hook behavior

Claude Code runs the hook command once per event and writes the event JSON to its stdin. Notched relies on these rules: `0` proceeds (for `UserPromptSubmit`, stdout is added to Claude's context); `2` blocks (`PreToolUse`: the tool is not executed and stderr goes to Claude; `UserPromptSubmit`: the prompt is not processed and stderr goes to the user); any other code is a non-blocking error shown to the user.

Failure handling:

- A file tool whose target path cannot be read is **blocked** when protected paths are configured. Notched cannot check what it cannot read.
- Input that is not understood at all is a non-blocking error, so a Claude Code format change surfaces without silently stopping every tool call.
- A misconfigured hook command blocks `PreToolUse` and reports a non-blocking error on other events.
- If the event log cannot be written, a block still stands. On other events the failure is reported as a non-blocking error, never hidden.

### Hook crashes

When the hook crashes, Claude Code carries on (Notched does not use `onFailure: "block"`). The exit codes above are unchanged, but every unexpected throw is recorded so it does not go unnoticed: a throw out of the hook process itself, out of run state, out of the Stop gate (still UNKNOWN, still blocking), or out of live supervision (the tool call is still allowed).

- **Where:** one JSON line per crash in `.notched/claude-code/crashes/hook.jsonl` (next to the event logs, or under `--log-dir`), schema `notched.claude-code.crash/1`: `at`, `stage` (`hook`, `run-state`, `stop-gate`, `supervise`), `event`, `sessionId` and `runId` when known, `error` (`name`, `code` such as `ENOENT` when there is one, and the message cut to 300 characters), and `hookBuild` (the built hook's source hash from `hook-build.json`, absent when run from source). Past 512 KB the file is moved to `hook.old.jsonl`. It is in a subfolder so tools that read `<state dir>/*.jsonl` as session logs never mistake a crash for an event.
- **Never stored:** prompt text, tool input, file contents, environment values, or keys. Any part of the message that repeats the hook input (24 characters or more, or a whole value of 8 or more) becomes `[hook input]`; values of environment variables named like keys, tokens, secrets, or passwords, and text shaped like a key, token, bearer header, `name=secret` assignment, or private key, become `[redacted]`. This is pattern-based: a secret with no recognizable shape that is not in the hook input or the environment could still appear in a message.
- **Best effort:** writing the record never throws and never changes the exit code. A crash before the hook knows its project, or in a folder Notched stays out of (home folder, drive root, `~/.notched`), is not recorded.
- **Shown by:** `notched doctor` (a warning with the count in the last 7 days and the latest crash) and Desktop's Connections screen (`crashes` on the Claude Code entry of `/api/connections`). Both read only the project's default state folder, not a custom `--log-dir`.

## Event log

Each session's events go to `.notched/claude-code/<session-id>.jsonl` (gitignored) using schema `notched.claude-code.event/1`. Each record has the event, tool name, project-relative file path for file tools, the decision (`observed` or `denied`; a `Stop` is `denied` when the gate held the agent), the reason, and a SHA-256 of the canonical `tool_input`.

The log does **not** store file contents or full tool inputs. It does store Bash command text, truncated to 500 characters, because a Supervisor needs to see whether the agent ran the tests. Commands can contain secrets, so pass `--no-commands` to turn this off. The log is local run data, not a receipt, and is never uploaded.

## Install once for the machine

Notched is set up once per machine, not per project:

```powershell
pnpm notched install          # shows what it will change; writes nothing
pnpm notched install --yes    # applies it
pnpm notched doctor           # what Notched will do in this project, and why
```

`doctor` lists, for the current project (or `--project <dir>`): whether the hooks run here, where each provider key was found (environment, the project's `.env.local`, or `~/.notched/.env.local`; never the value), which Council and Supervisor settings apply, which edition and where it was chosen, which checks run at the stop, and hook crashes recorded here in the last 7 days (a warning). It exits with 1 when something will not run.

- **Hooks:** Claude Code's user-level settings (`~/.claude/settings.json`, or `CLAUDE_CONFIG_DIR`) get Notched's hooks, so they run in every project. Other settings and other tools' hooks are kept; the previous file is saved next to it; running it again replaces Notched's hooks instead of adding a second copy. `pnpm notched install --remove` takes them out. The hook commands carry no `--council` or `--supervise` flags (each project's edition decides), only `--machine` (below).
- **Notched's per-machine folder** (`~/.notched`, or `NOTCHED_HOME`): default Council and Supervisor settings and the default edition (General · Standard) are created there if missing. Keys are never written by Notched; put `OPENROUTER_API_KEY=...` in `~/.notched/.env.local` yourself.
- **A Profile's own models** (`~/.notched/profile-settings/<profileId>.json`, schema `notched.profile-settings/1`, set from the Profile's page in Desktop): its `council` section (`members`, `triage`) and `supervisor` section (`provider`, `model`, `kinds`) go over the machine's settings whenever a run uses that Profile (planning, final review, evaluators and the tool-call look all load with the run's Profile id). Budgets stay the machine's. A project's own `notched.council.json` or `notched.supervisor.json` wins over both. A file that can't be read or isn't valid stops that step with the file named; it is never skipped.
- **Lookup order** for every setting: the project's own file first (a team can commit one), then `~/.notched`. Keys: the process environment, then the project's `.env.local`, then `~/.notched/.env.local`.
- **Edition per project:** the project's `notched.profile.json` if it has one; otherwise this machine's choice for that project (`pnpm notched use <edition id> --yes`, stored in `~/.notched/projects.json`, so the project is not touched); otherwise the machine default.
- **Checks:** a project's `notched.config.json` if it has one; otherwise Notched uses what the project already defines (the `typecheck` and `test` scripts in `package.json` run with its package manager, `cargo test`, `go test ./...`, pytest). The receipt says which checks were found and where. A project with none is never blocked for lacking checks.
- **Time limit at the stop:** Claude Code kills the Stop hook after 600 s and then lets the stop through with no result. So all checks together get 480 s: a check that runs past it is stopped, and any that cannot start are reported as not run. Both are UNKNOWN, never a pass.
- **Not in non-project folders:** the machine hooks stay out of your home folder itself, a drive root, and `~/.notched`, so a chat opened there is not sent to Council and leaves no records. `doctor` says so when run there.
- **Records:** run records stay in the project's `.notched/`, which gets its own `.gitignore` the first time, so they never show up as changes.
- **Projects with their own Notched hooks** (the older per-project install, like this repository's `.claude/settings.local.json`) keep using them: the machine hooks carry `--machine` and step aside in such a project, so nothing runs twice. `install` names the current project when this applies; remove the project-level entries to use the machine setup there.

## Installing the hooks (per project, older way)

Notched does not edit Claude Code settings itself, because installing hooks changes how the user's agent behaves. `buildHookSettings` produces the `hooks` section to put into a settings file such as `.claude/settings.local.json`:

```ts
import { buildHookSettings } from "@notched/adapter-claude-code";

buildHookSettings({
  command: '"<repo>/node_modules/.bin/tsx" "<repo>/packages/adapters/claude-code/src/hookEntry.ts"',
  protectedPaths: [".env", ".env.*"],
});
```

Hook entry arguments: `--protect <pattern>` (repeatable; `*`, `**`, `?`; a pattern without `/` matches a file name in any directory; a wildcard right after `.env` or `.env.`, such as `.env.*` or `.env*`, does not cover the env templates `.env.example`, `.env.sample` and `.env.template`, which list variable names without secrets — naming a template, even with a wildcard such as `.env.example*`, or a broader pattern such as `secrets/**`, still protects it; on Windows a path is matched as Windows opens it, so `.env `, `.env.` and `.env::$DATA` count as `.env`), `--log-dir <dir>`, `--no-commands`, and `--require-run`.

### Machine-install hook build

`pnpm notched install` uses the standalone bundle at `apps/claude-code-hook/dist/hook.mjs`, launched directly with Node. The bundle includes the hook app and its workspace dependencies; hook events do not start `tsx`. The generated `dist/` output is ignored by Git. After changing hook or imported workspace source, run `pnpm build:hook`. Both `pnpm typecheck` and `pnpm test` reject a missing or stale bundle and explain how to rebuild it. `pnpm notched install` previews the direct `node "<repo>/apps/claude-code-hook/dist/hook.mjs" --machine` commands and refuses to plan an install if the bundle is missing. Re-running install replaces older `tsx`-based Notched entries.

The lower-level per-project `buildHookSettings` API still accepts a caller-supplied command; projects using that API choose how they launch their hook entry. The measured bundle and machine installer described above are the fast default for the once-per-machine setup.

The startup benchmark uses 20 fresh Node processes per event against an isolated scratch project. On the recorded Windows 11 / Node 24.15.0 machine, the before-and-after results were:

| Event | Before p50 / p95 | Built p50 / p95 |
| --- | ---: | ---: |
| SessionStart | 478.56 / 576.86 ms | 100.39 / 108.19 ms |
| UserPromptSubmit, Council off | 542.27 / 657.31 ms | 204.24 / 225.83 ms |
| PreToolUse, Edit | 433.11 / 658.30 ms | 91.95 / 105.26 ms |
| PreToolUse, Bash | 482.19 / 538.21 ms | 89.66 / 100.98 ms |
| PostToolUse | 472.05 / 556.44 ms | 92.74 / 101.20 ms |
| Stop, no changes | 503.13 / 583.10 ms | 201.28 / 239.48 ms |

PreToolUse and PostToolUse p50 are below the 150 ms target. The measured per-tool pair (PreToolUse Edit plus PostToolUse) fell from about 905 ms to 185 ms median. The remainder includes a fresh Node process, bundled-module initialization, and local state/log file work. These measurements do not include agent model latency.

## Not verified yet

The tests feed recorded payloads to the handler and run the entry script as a subprocess. They have **not** been checked against a live Claude Code session. That smoke test needs to run Claude Code with these hooks installed in a scratch project: confirm the payload fields, that exit `2` on `PreToolUse` blocks the tool, that `UserPromptSubmit` stdout reaches Claude's context, and that runs and the event log fill.
