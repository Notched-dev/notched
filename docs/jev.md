# Jev (TypeSafe AI) in Notched

**Status:** `@notched/models` has an early adapter for TypeSafe's System One HTTP API. It supports a single required boolean JSON property, mapped to a Noul question, and exposes the returned probability. It is not a general chat/JSON-schema provider, does not currently report cost, and has not been validated against a live Jev key. See TypeSafe's [System One API reference](https://docs.typesafe.ai/api/system-one) and [quick start](https://docs.typesafe.ai/introduction/quickstart); vendor claims remain unmeasured by Notched.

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
