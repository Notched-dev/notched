# Install Notched

Notched runs on your machine, next to your coding agent. This page covers installing the app and the `notched` command, connecting Claude Code, adding a key, and uninstalling.

**Status:** the release folder and the `notched` command were built and run from a scratch folder (see [the release build](release.md)). The Windows installer was compiled, installed and uninstalled on a development machine on 2026-12-02. On 2026-12-05 it passed [the clean-machine test](release.md#clean-machine-test) in Windows Sandbox: a fresh Windows with no Node, no repository and no network. Not tried there: a real Claude Code session, a real key, and macOS or Linux.

## What you need

- **Node.js 22 or newer** on your `PATH`. The installer does not install Node; it warns if Node is missing.
- **Windows 10 or 11 on x64** for the Windows installer. The release folder itself is not Windows-specific: `bin/notched` is a shell launcher for macOS and Linux.
- **Claude Code**, if you want Notched's hooks to run in your projects. Notched works as a command without it (`notched doctor`, Profiles, receipts).

## Install

1. Get `Notched-Setup-<version>.exe` (built from the release folder with Inno Setup; see [the release build](release.md#windows-installer)).
2. Run it. It installs **for you only**: no administrator prompt, no machine-wide changes.
3. Open a **new** terminal (or sign out and in) so your `PATH` picks up the `bin` folder the installer added.
4. Check the command:

   ```powershell
   notched doctor
   ```

   With no `--project` it looks at the folder you are in. Running `notched` with no arguments lists the commands to start with.

Without the installer you can use a release folder directly: the launcher is `release\bin\notched.cmd` (`notched` on macOS and Linux), and every command works from it.

## Connect Claude Code

Notched changes nothing in Claude Code's settings on its own. You preview the change first, then apply it.

```powershell
notched install           # shows the change, writes nothing
notched install --yes     # applies it
```

- It adds Notched's hooks to Claude Code's user-level settings, so they run in every project. Other tools' hooks and other settings are kept.
- It copies the hook Notched ships with into `%USERPROFILE%\.notched\hook`, and points the settings at that copy. Rebuilding or replacing Notched does not change what runs until you run `install` again.
- It creates `~/.notched/notched.council.json`, `notched.supervisor.json`, and the default Profile (the newest built-in General, at Standard), unless you already have them. A machine that already has a default keeps it.

To take the hooks out again:

```powershell
notched install --remove          # shows the change
notched install --remove --yes    # applies it
```

Desktop has the same step on its Connections screen, with the same preview and confirm.

## Add a key

Notched never writes or prints keys. Put your OpenRouter key in Notched's own settings file:

```powershell
notepad "$env:USERPROFILE\.notched\.env.local"
```

```
OPENROUTER_API_KEY=...
```

`JEV_API_KEY` is optional. Then `notched doctor` in a project tells you where a key was found, never its value, and what would be sent to which provider.

## Uninstall

1. Take Notched's hooks out of Claude Code first: `notched install --remove --yes`.
2. Uninstall the app: **Settings → Apps → Installed apps → Notched → Uninstall** (it is a per-user install, so it is listed for you only; there is no UAC step).
3. Optionally delete `%USERPROFILE%\.notched`. It holds your Council and Supervisor settings, the default edition, the installed hook copy, run receipts, and your key file. Uninstalling the app leaves it alone, on purpose: it is your data.

## What the installer changes, and what it does not

| Changes                                               | Does not change                                                       |
| ----------------------------------------------------- | --------------------------------------------------------------------- |
| Files under `%LOCALAPPDATA%\Programs\Notched`          | Claude Code's settings (that is `notched install`, with a preview)     |
| Your user `PATH` gains `...\Notched\bin`               | Any machine-wide setting, service, or scheduled task                   |
| A Start menu entry for Notched Desktop                 | Your key file, or any other file in `~/.notched`                       |
| Nothing on uninstall beyond those, plus its own entry  | Nothing on the network: no telemetry, no update check, no downloads    |

The installer does **not** run `notched install` for you, so connecting your agent stays a separate step you preview and confirm.

## Where things live

| Path | What |
| --- | --- |
| `%LOCALAPPDATA%\Programs\Notched` | The program: the `notched` command, the hook bundle, the built-in Profiles, Desktop |
| `%LOCALAPPDATA%\Programs\Notched\bin` | `notched.cmd`, the launcher on your `PATH` |
| `%USERPROFILE%\.notched` | Your settings, the installed hook copy, receipts, and your key file |
| `%USERPROFILE%\.notched\hook\notched-hook.mjs` | The hook Claude Code runs (a copy, replaced by each `notched install`) |
| `%USERPROFILE%\.claude\settings.json` | Claude Code's user settings, where `notched install` adds Notched's hooks |

`NOTCHED_HOME` moves `~/.notched` somewhere else. `CLAUDE_CONFIG_DIR` moves where Claude Code's settings are read from and written to.
