# Notched project instructions

Notched is a local-first methodology, supervision, and verification layer for existing coding agents. It is not itself a coding agent.

## Boundaries

- Notched owns Profiles, requirements, Rules, evaluators, evidence, execution orchestration, and Gate semantics.
- Adapters report what they can observe and perform. Never claim an adapter enforces a step unless it actually does.
- Profiles and execution receipts are separate objects. A receipt records a Profile ID, exact MAJOR.MINOR version, intensity ID, and package hash; it never embeds Profile instructions.
- Package integrity, publisher identity, receipt issuer identity, and receipt integrity are separate claims. A package hash does not authenticate its publisher.
- Receipt content has a versioned canonical representation. Any signature must cover the documented receipt payload exactly; signing and verification stay behind interfaces.
- PASS, FAIL, and UNKNOWN have stable meanings. UNKNOWN is never success.
- A signature can establish issuer and integrity; it cannot establish that an evaluation or verdict is correct.
- Keep local Core usable without an account, network, or subscription.
- Never put credentials, proprietary Profile prompts, or unnecessary source code in receipts.
- Keep cryptographic signing behind an interface. mstamp is a separate prototype and must not be assumed capable until inspected.

## Working rules

- Keep the workspace a monorepo with one-way package dependencies. Apps depend on packages; packages never import app code. Add a package when it has a stable boundary, not just to create a folder.
- Preserve the difference between local, hosted, and mixed-flow execution. (Official BYOK was dropped on 2026-12-05; receipt formats keep `official-byok` only as a reserved value.)
- Fail preflight when a mandatory capability is unavailable; do not silently skip it.
- Keep published Profile versions immutable and identify exact package contents by hash.
- Treat historical implementation notes as context, not proof that code exists.
- mstamp is a separate project. Inspect its source, tests, dependencies, and current API before considering reuse. Do not make Core depend on it until a separate adapter proves suitable.
- Make changes in small, reviewable increments and document unsupported behavior plainly.

## Looking at Notched as an agent

- `pnpm -s inspect help` lists what you can look at; `pnpm -s inspect <topic>` prints, as JSON, what Notched
  Desktop shows: `home`, `runs`, `run <runId>`, `library`, `profile <id> <version> [level]`, `models <profileId>`,
  `settings`, `connections`, `live`, `timings`, `notes`, `mistakes`. Add `--project <dir>` to look at another project.
- `pnpm -s inspect screen overview profile/core/1.1/strict` saves each Desktop screen as a PNG plus its visible text
  and console errors, from a hidden, separate window; read the PNG paths it prints to see the screens.
- It is read-only and never shows keys, Profile instructions, prompt text or raw files. Do not work around that (for
  example by reading `~/.notched` package files or `.env*` directly) to get proprietary text.



