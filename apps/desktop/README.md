# Notched Desktop

The local control center for Notched. It shows how Notched is working for you across every project on this machine,
lets you choose how your coding agent works, and connects Notched to your agent. It runs on loopback only, needs no
account, and never runs your agent itself.

## Screens

- **Overview** (opens first): tasks checked, problems caught before the agent could finish, whether Notched was
  right (your Right/Wrong answers), and money spent on your own key. Every number comes from records; anything not
  measured says so.
- **Library**: every Profile, searchable and filterable (use case, kind of project, strictness, what it needs,
  publisher, source, where it runs). Drag Profiles or editions into the Compare tray, or press + Compare.
- **Edition detail**: what one edition does, step by step, what it still needs on this machine, and "Use this
  edition" for every project or just one.
- **Compare**: two to four editions side by side, from any Profiles; the rows where they differ are marked.
- **Runs**: every run across your projects, finished or not, with a plain reason when it has no receipt. A run's page
  is its story and its receipt, with Right/Wrong on every block, nudge, and blocking finding.
  - **Model calls** (since 2026-12-04): every model call Notched made for the task (Council, triage, grounding,
    Supervisor's looks and review, evaluators), added up over all of the task's receipts, with tokens and money only
    where your own key paid and the provider reported the cost. Calls in a receipt that does not verify are left out
    and the receipt is named; 1.x receipts hold no calls. Your agent's own model use is not visible to Notched.
  - **"The receipt does not cover" filter**: runs by limitation code. 1.x receipts' sentences are coded the same way
    the 2.0 writer codes them, so older runs filter too. Each limitation on a run's page shows its code.
- **Connections**: connect, update, or disconnect Claude Code for every project (the same install code as
  `pnpm notched install`). Codex is listed as not supported yet.
- **Settings**: where Notched is installed, your provider keys (added here, never shown again), and the Council and
  Supervisor models and budgets. A project's own settings file always wins.

## Run it

From the repository root:

```powershell
pnpm --filter @notched/desktop start
```

This serves the app on <http://127.0.0.1:4173> (set `PORT` to change it). It reads the Notched records of the project
it was started in plus every project in `~/.notched/seen-projects.json`.

The desktop window (Electron) and a packaged Windows build:

```powershell
pnpm --filter @notched/desktop electron:dev
```

```powershell
pnpm --filter @notched/desktop package
```

To see the Library with many Profiles, write the labelled example Profiles into a scratch folder and point
`NOTCHED_HOME` at it (never at your real `~/.notched`):

```powershell
node apps/desktop/scripts/library-fixtures.mjs $env:TEMP\libfix-home
```

```powershell
$env:NOTCHED_HOME="$env:TEMP\libfix-home"; pnpm --filter @notched/desktop start
```

## How it is built

- **Server** (`src/server.ts`): plain `node:http` on 127.0.0.1. It checks the Host header and refuses cross-site
  requests; writes need the app's own Origin and JSON. It serves `public/` under a strict CSP: no inline scripts or
  style attributes, no remote requests.
- **Screen routes** (`src/routes.ts`): each screen's server module (`home.ts`, `receiptsList.ts`, `connections.ts`,
  `modelSettings.ts`) exports one `ScreenRoutes` function and gets shared helpers. Data comes from the `@notched/*`
  packages, not hand-made copies.
- **Every write is two steps**: a preview that returns a single-use token valid for two minutes, then an apply with
  `{ token, confirm: true }`. The page never writes files.
  Two small marks save at once, without a preview: Right or Wrong (and "I asked for this") on a run, and the chicken switch.
- **Renderer** (`public/`): `app.js` is a hash router (`#/library`, `#/run/<id>?project=…`). `lib/ui.js` holds the
  `html` tag (it escapes everything it did not build), shared pieces, and the verdict words. `lib/api.js` talks to the
  server, and `lib/editions.js` derives what an edition does from its package. There is one module and one stylesheet
  per screen in `views/`. The design tokens in `styles.css` cover light and dark.

## Trust rules

- UNKNOWN reads "Not sure" and is never shown as a pass. A run Notched did not check reads "Not checked".
- What the agent says, what Notched checked, and model judgment (Council's plan, Supervisor's review) are labelled
  apart.
- A receipt's integrity check shows the file was not changed by accident; it does not show the work was correct, and
  an unsigned receipt says so.
- Keys are never displayed, logged, or sent anywhere except to the provider they belong to. Cost is shown only when a
  provider reports it.

## Limitations

- **Export** downloads the receipt JSON. The packaged Electron app refuses downloads (except the chicken picture), so Export may
  do nothing there.
- **Council** still calls only OpenRouter and Jev at run time, until `packages/council/src/council.ts` switches to
  `createProvider`. Settings lists the other providers, and Council can use them after that update. Supervisor
  already uses any provider.
- **The step-by-step story** of a run is shown for runs in the project Desktop was started in. For other projects,
  Runs shows the receipt.
- **Time added per prompt** by Notched is not measured yet, so it is not shown.
