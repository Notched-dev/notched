# Jev

Since 2026-12-18 the Profile decides: its checker block (`quick-check`, or a v1 step's `checker` setting) says
whether Jev answers, which probes run and whether claims are screened; its steering block says which model steers
and whether it may stop. A Profile without them runs none of this. General 1.1 and the 1.2/1.3 starters have them.

Jev is recommended, not required. Every question Notched asks Jev can be answered by an ordinary model: without a
Jev key, the Supervisor's fast model (Hosted, or your own OpenRouter, Anthropic, OpenAI, Gemini or local key) takes the
quick probes and the larger model takes the end-of-run claim check. Jev is the cheap, fast path for yes/no decisions.
Jev itself is reached with a TypeSafe key (`JEV_API_KEY`), or, signed in to Notched Hosted without one, through
Hosted's `POST /v1/decide` (Notched's own Jev key, from the plan's allowance; role `supervisor-look` for probes,
`evaluator` for the claim screen). Hosted keeps Jev off until TypeSafe confirms zero data retention for Notched's
account; meanwhile it answers 503 and the probe asks the fast model instead. OpenRouter lists only
`typesafe/jev-router`, a chat router, not the yes/no decision endpoint, so an OpenRouter key does not reach Jev.
 (TypeSafe AI) in Notched

**Status:** Jev runs in three places, each only with a Jev key (`JEV_API_KEY`), and each falls back to the old path when Jev is missing, slow or unsure:

1. **Council triage** (at the prompt): one yes/no decision, "does this request ask for a change?". A confident no skips Council.
2. **Supervisor's quick probes** (while the agent works, `apps/claude-code-hook/src/jevProbe.ts`): after a test or check command, and every sixth file edit, "is the recent work still about this run's to-dos?" (rule `task-drift`); on the first edit in a folder the run has not touched, "is changing this file needed for the to-dos?" (rule `outside-task`). They see the to-dos and the recorded tool calls, never file contents. A confident no (0.35 or less, set from the quick-checks bench) nudges the agent, and a Profile's supervisor-model block can escalate that to a larger model. Each rule nudges at most twice per run; nothing blocks. Without a Jev key the Supervisor's fast model answers instead (own key or Hosted; a plain yes/no, up to 5 s). Flags escalate to Supervisor's steering (`src/steer.ts`): a larger model reads the diff since the run started and answers fine (the flag is dropped), steer (a nudge) or stop (the next edit or command is held once with its reason). It can leave up to three yes/no questions that the quick probe asks at later milestones (rule `watch`), so Jev keeps watching what the larger model worried about. Live check: an edit to `infra/terraform/dns.tf` during a discount-code task was nudged by both; a test file was not (Jev 0.89).
3. **Supervisor's final review** (at the stop, `packages/supervisor/src/jevScreen.ts`): one System One call with a yes/no question per PASS claim, "does the evidence clearly show this requirement done?". Council writes the question: each to-do comes with a `probe`, a yes/no question answerable from the diff whose yes means the to-do is done (for example "Does `total()` in src/cart.js look up SAVE10 and FIVEOFF?"); Jev asks that, or a generic question when the to-do has none. The agent never sees the probe. A confident yes (0.85 or more) confirms the claim without the larger model; everything else goes to the larger model as before. A Jev "no" is never a verdict on its own. The receipt lists the Jev call and says which claims Jev alone confirmed.

Calls go straight to TypeSafe's System One API (`@notched/models` `jevDecisions`, several questions per call). Notched has not yet measured Jev's accuracy on its own questions (a first live check: two true claims 0.95 and 0.96, a false one 0.02); see TypeSafe's [System One API reference](https://docs.typesafe.ai/api/system-one) and [quick start](https://docs.typesafe.ai/introduction/quickstart). Vendor claims remain unmeasured by Notched.

## What Jev is (per TypeSafe)

Jev is TypeSafe AI's first public "System One Model". It is built for decisions inside software, not for chat:

- **Typed decisions.** You send a structured question and get back a typed answer. TypeSafe guarantees the output matches the defined schema. Its "0%" structured-output and tool-call error figures describe that schema guarantee; they are not an observed correctness rate.
- **Calibrated confidence.** Every decision includes a confidence estimate, so software can act automatically above a threshold and escalate below it.
- **Fast and cheap.** TypeSafe lists $0.042 per million input tokens with free output, and much shorter workflow latency than general LLMs.
- **Not always right.** TypeSafe's own workflow chart puts Jev at about 68% accuracy, lower than larger, more expensive models. A schema guarantee is not a correctness guarantee.

## Where Jev fits

Jev suits **many small, typed, frequent decisions** where confidence matters more than prose. That makes it a good candidate for the parts of Notched that run constantly:

- **Supervisor triage.** For each observed agent event: "Is this a deviation from the plan? Should we intervene?" Act on high confidence; escalate uncertain cases to a stronger model or the user.
- **Check-output classification.** Turning raw check output into typed findings, for example which test failed and whether a failure is related to the task.
- **Routing and optimization.** Deciding which model, Council tier, or amount of context a step needs.
- **Council triage.** In Council config schema `/2`, Jev makes one typed `change_requested` decision before Council members run. High-confidence `false` can return `NOT_NEEDED`; high-confidence `true` and uncertain decisions run full Council. If Jev is unavailable, Council uses the configured OpenRouter fallback. Jev does not write Task Requirements or merge member proposals.

Jev is a poor fit for writing code, long-form reasoning, or acting as the only judge of whether a task is correct.

## Integration rules

- Jev sits behind the `@notched/models` provider interface. Core does not depend on the vendor, and local Core continues working when Jev is not configured.
- A Jev triage decision is a **routing decision with a reported probability**, not a Gate verdict or proof that work is unnecessary. The current threshold defaults to `0.85`: `false` is eligible for `NOT_NEEDED` at probability `<= 0.15`; `true` continues at probability `>= 0.85`. A probability between those bounds, malformed output, or provider failure runs full Council. OpenRouter's boolean fallback has no calibrated probability, so it always continues to Council.
- Record the provider, model, decision schema, confidence, and thresholds in receipts. Never record API keys or Profile instructions.
- The key (`JEV_API_KEY`, optional `JEV_BASE_URL`) is read from the runtime environment, with the project's `.env.local` as a call-time fallback. The Notched runtime reads only those named settings; agents must not open, print, or copy `.env.local`.
- The documented endpoint is `POST https://api.typesafe.ai/v1/systemone` with bearer authentication and `{model,state,questions}`. Noul answers contain a probability and usage includes `input_tokens` and `output_tokens`; the response model can differ from the requested alias. The API response has no cost field. Triage records `costStatus: NOT_REPORTED` and omits `costUsd`; it does not count toward the member-call cost budget. Triage token usage still counts toward the Council token budget.
- Notched has not measured Jev's accuracy or probability calibration on Notched's own prompts. The threshold is a configured routing policy, not a validated error bound. Measure accuracy, calibration, latency, and actual cost before relying on the skip decision.
