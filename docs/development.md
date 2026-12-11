# Developing Notched

Moved here from the README on 2026-12-07, when the README became the launch page.

## Monorepo and local Core

This is one Git repository with separate workspace packages. The code lives in `packages/` and the apps (the
`notched` command, the Claude Code hook, Desktop) in `apps/`; see [the package map](./monorepo.md). Apps depend on
packages, never the other way round. [AGENTS.md](../AGENTS.md) has the architecture boundaries.

```powershell
pnpm install
pnpm build:hook
pnpm build:cli
pnpm test
pnpm typecheck
```

## Run it from this checkout

Build the hook and install it for this machine (Claude Code's user settings and a copy of the hook in
`~/.notched/hook`). Run it again after a change to reinstall; the first `install` only previews.

```powershell
pnpm build:hook
pnpm notched install
pnpm notched install --yes
```

The plugin: `pnpm release:plugin`, then `claude --plugin-dir dist/plugin/notched` ([plugin.md](./plugin.md)).

For a machine without this repository: `pnpm release:build` writes a self-contained `release/` folder (the `notched`
command bundle, the hook bundle, the built-in Profiles, and Desktop), with `bin/notched.cmd` on Windows and
`bin/notched` elsewhere. The Windows installer is an Inno Setup script in `scripts/release/installer/`. See
[Install Notched](./install.md) and [the release build](./release.md).

## The deterministic Core

```powershell
pnpm notched profile validate --input .\profile.json
pnpm notched preflight evaluate --input .\preflight.json
pnpm notched gate evaluate --input .\gate.json
pnpm notched local complete --input .\local-run.json --out .\run.receipt.json
pnpm notched receipt verify --input .\run.receipt.json
```

The Core validates and resolves exact Profile versions and intensity IDs, hashes package contents, blocks missing
mandatory adapter capabilities, and evaluates PASS/FAIL/UNKNOWN with UNKNOWN never treated as success. Receipts use
RFC 8785 canonical JSON and a SHA-256 content hash. Local receipt verification checks integrity only; it does not
sign, attest, establish who published a Profile, or prove evidence truth.

Codex's integration is a project skill (`.agents/skills/notched/SKILL.md`) and an adapter capability descriptor; there
is no automatic Codex session hook.

Start with [the architecture guide](./architecture.md), then the [Profile format](./profile-format.md),
[preflight and Gate rules](./preflight-and-gate.md), [receipt format](./receipt-format-2.md), and
[CLI reference](./cli.md). Local provider keys go in `.env.local` (copied from `.env.example`); `.env*` files other
than the example are ignored by Git.
