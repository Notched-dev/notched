# The release build

The release folder is what a user's machine gets: the `notched` command, the Claude Code hook, the built-in Profiles, and Desktop, with no repository, no `node_modules`, and no TypeScript loader. [Install Notched](install.md) is the user-facing page; this one is for building and checking a release.

## Build

```powershell
pnpm install
pnpm release:build
```

`node scripts/release/build.mjs` writes `release/` at the repository root. Options:

| Option | Effect |
| --- | --- |
| `--out <folder>` | Write somewhere else. The folder must be new, empty, or a previous release (`release.json` present); the build refuses to delete a folder it did not make. |
| `--desktop build\|copy\|skip` | Default `build`: run `apps/desktop/scripts/build-server.mjs` and `package-app.mjs`, then copy the packaged app. `copy` uses the app already in `apps/desktop/release`. `skip` leaves Desktop out and requires `--out`: the result is not a release to hand to anyone. |
| `--version <x>` | Stamp a version other than the root `package.json` version. |
| `--rebuild-hook` | Rebuild the hook bundle even if the stale-build guard says it is fresh. |

The build:

1. checks the hook bundle against its sources (`scripts/check-hook-build.mjs`), rebuilding it first if the tree changed since the last build;
2. builds the `notched` command bundle (`pnpm build:cli`, `scripts/release/cli-bundle.mjs`) and checks it against its sources;
3. packages Desktop as today, unless told to skip or copy;
4. copies the files below and writes `release.json` with a SHA-256 for each of them.

## What is in it

```
release/
  VERSION                         the version string
  release.json                    this folder is a release: version, layout, hashed artifacts
  bin/notched.cmd                 Windows launcher (adds the folder to PATH via the installer)
  bin/notched                     macOS/Linux launcher
  notched.council.json            default Council settings `notched install` copies
  notched.supervisor.json         default Supervisor settings `notched install` copies
  apps/cli/dist/notched.mjs       the `notched` command: one Node file, Core packages bundled
  apps/cli/dist/cli-build.json    which sources that bundle came from
  apps/cli/dist/library-builtin/  the built-in Profile library, next to the command
  apps/claude-code-hook/dist/     the hook bundle, its manifest, and its own library-builtin/
  apps/desktop/Notched Desktop-win32-x64/   the packaged Electron app
```

The folder doubles as the **install root** that `notched install` reads: the built hook is where the adapter looks for it (`apps/claude-code-hook/dist`), and the two default settings files sit at the top. That is why those paths look repository-shaped: change them and the installed command stops finding the hook. `release.json` says what the folder is, and the command finds it by walking up from its own file, so a release works wherever it is unpacked. In a checkout the command falls back to the repository root, so `pnpm notched` behaves exactly as before.

## The `notched` command

`apps/cli/src/index.ts` is bundled to `apps/cli/dist/notched.mjs` by `scripts/release/cli-bundle.mjs`, the same way `scripts/build-hook.mjs` builds the hook. `apps/cli/dist/cli-build.json` records the sources and their hash.

```powershell
pnpm build:cli                                  # rebuild the bundle
node scripts/check-hook-build.mjs --with-cli    # refuse a stale bundle
```

Every existing command works unchanged from the bundle, `--project` defaults to the current folder, and `notched install` finds the hook in the release. The hook's copy inside `~/.notched` is still replaced only by `notched install`, never by rebuilding or replacing Notched.

## Windows installer

`scripts/release/installer/notched.iss` is an **Inno Setup 6.7.3** script (pinned; `build-installer.mjs` refuses a different compiler version). It installs per user, with no administrator rights, into `%LOCALAPPDATA%\Programs\Notched`, adds `...\Notched\bin` to the user `PATH`, and creates a Start menu entry for Desktop. It does not run `notched install`, write keys, or use the network.

```powershell
pnpm release:build
pnpm release:installer     # node scripts/release/installer/build-installer.mjs
```

`build-installer.mjs` finds `ISCC.exe` from `INNO_SETUP_ISCC`, the `PATH`, or the default Inno Setup 6 folder, and writes `dist/installer/Notched-Setup-<version>.exe`. If the compiler is not installed it exits `2` and says so; it does not download it.

To compile by hand:

```powershell
iscc /DAppVersion=<version> /DAppSource=<release folder> scripts\release\installer\notched.iss
```

**Not run here (when this was written; since 2026-12-02 it has been, see below):** the machine this was written on had no `ISCC.exe`, so the installer has not been compiled, installed, or uninstalled. Its per-user `PATH` and Start menu edits are Inno Setup's documented mechanisms, not something observed on this machine.

## How it was checked

- The release builds with `--desktop=skip`, and `apps/cli/test/release.test.ts` drives it from scratch folders only: `notched doctor` (no `--project`, so the current folder), the `install` preview writing nothing, `install --yes` copying the release's hook into a scratch `NOTCHED_HOME` and pointing scratch `CLAUDE_CONFIG_DIR` settings at it, doctor reporting the install, the launcher running from `PATH`, and `install --remove --yes` taking only Notched's hooks out.
- The build refuses a folder it did not make, and refuses `--desktop=skip` without `--out`.
- No test or build touches the real `~/.claude` or `~/.notched`.

## Clean-machine test

`scripts/release/sandbox/` runs the installer in **Windows Sandbox**: a fresh Windows with no Node, no Claude Code, no repository and, in this configuration, no network. Windows Sandbox is a Windows 10/11 Pro feature that an administrator turns on once (`Enable-WindowsOptionalFeature -Online -FeatureName Containers-DisposableClientVM`, then a restart).

```powershell
pnpm release:build
pnpm release:installer
node scripts/release/sandbox/make-wsb.mjs     # writes dist/sandbox/notched-clean-machine.wsb
start dist\sandbox\notched-clean-machine.wsb
```

The sandbox gets the installer, the test script and the host's Node folder read-only, and one writable folder, `dist/sandbox/results`. `clean-machine-test.ps1` writes `log.txt` (every command and its output), the installer's log, a sample receipt and `summary.txt` (one PASS or FAIL line per check). It runs three phases:

1. **No Node.** A silent install, the user `PATH` and Start menu entry, what `notched doctor` says, and whether Desktop starts and serves its page (it runs on Electron's own Node).
2. **With Node** (the mapped folder added to `PATH`). The command list, `doctor`, the `install` preview writing nothing, `install --yes`, `doctor` again, the installed hook on a prompt and a stop in a sample project with no key, the receipt it writes and `receipt verify`, then Desktop again.
3. **Uninstall.** `install --remove --yes`, the uninstaller, the user `PATH` back as it was, and `~/.notched` kept.

Closing the sandbox window throws away everything installed in it. The test does not open Claude Code itself (it is not installed there); it calls the hook the way Claude Code does, including the `PostToolUse` of a `Write`, because without git that is how the hook learns a file changed.

**Results, 2026-12-05** (installer from `240f7e2`, sandbox Windows 10.0.26100, Node 24.15.0 mapped in phase 2): 24 of 24 checks passed. Without Node, the command says Notched needs Node.js and Desktop still starts and serves its page. With Node, `install --yes` wrote Claude Code's settings and the hook, the hook with no key said Council did not run and why, and the Stop gate ran the sample project's `npm run test` and wrote a PASS receipt that `receipt verify` accepts. Uninstalling removed the program folder and restored the user `PATH` exactly, keeping `~/.notched`.

Two problems found and fixed on the way: without Node, `notched` printed only cmd's "'node' is not recognized" (the launchers now say what is missing); and the installer's "needs Node.js" note was a plain Inno `MsgBox`, which shows even in a silent install, so `/VERYSILENT /SUPPRESSMSGBOXES` on a machine without Node waited for a click (now `SuppressibleMsgBox`).

## Gaps

- ~~Desktop in a release cannot find Notched.~~ Fixed 2026-12-02: the Desktop server's root lookup (`findNotchedRoot` in `apps/desktop/src/server.ts`) also accepts a folder with `release.json` and a built hook. This was checked by starting a packaged release's server with Node: before the fix it looked in `resources/` and reported the hook as not built; after it, it found the release and the built hook. The Electron window itself was not opened.
- ~~The Windows installer has not been compiled.~~ Done 2026-12-02 with Inno Setup 6.7.3: compiled, then installed and uninstalled on a development machine (per user, PATH restored byte for byte). Passed on a clean machine (Windows Sandbox) on 2026-12-05; see [the clean-machine test](#clean-machine-test).
- **No installer for macOS or Linux**, and no packaging for any platform other than Windows x64. The release folder with `bin/notched` works there; nothing installs it on `PATH`.
- **Node is not bundled.** The launcher and the hook run on the Node the user has; the installer only warns when it is missing. Since 2026-12-05 the launchers say so too: before, `notched` without Node printed only cmd's "'node' is not recognized". They check that Node is there, not its version.
- **The release is built from the working tree**, so it contains whatever is uncommitted when it is built. Since 2026-12-02 `release.json` records the commit and whether there were uncommitted changes (`source`), the build says so, and `release:installer` refuses such a release unless given `--allow-uncommitted`. It also refuses a release whose checkout changed during the build (the source is read before and after), and one with a Desktop app taken by `--desktop copy`: that app was packaged earlier from a folder git does not track, so its source is unknown. Before compiling, it checks every file `release.json` hashes is there and unchanged. Building from a tagged commit is still a manual step.
- **The command's own guidance says `notched …` in a release** (fixed 2026-12-02: `inCommandWording` in `apps/cli/src/installRoot.ts`; the release test checks it). The two hook and adapter messages that cannot tell (the "installed hook is older" note and Supervisor's "Notched's own folder" block) name both spellings.
- The default Council and Supervisor settings shipped in a release are the repository's (a developer configuration), copied because that is what `notched install` has always done.
