<h1 align="center">Discord Coding Status</h1>

<p align="center">
  Shows the AI coding tool you are using, and its model, in your Discord status.
</p>

## Install

Open Discord Desktop and install [Node.js LTS](https://nodejs.org/). Run one command to install or update to the [latest release](https://www.npmjs.com/package/@u2n4/discord-coding-status).

**Windows · PowerShell or Command Prompt**

```powershell
npx.cmd -y --ignore-scripts --no-prefer-offline --prefer-online @u2n4/discord-coding-status@latest setup
```

**macOS and Linux · Terminal**

```sh
npx -y --ignore-scripts --no-prefer-offline --prefer-online @u2n4/discord-coding-status@latest setup
```

Every activity includes **Get it on GitHub**, a fixed link to [this project](https://github.com/u2n4/discord-coding-status). Only other people can see the button. Earlier custom button settings no longer change it. You control who sees your activity in Discord’s Activity Privacy settings.

<p align="center">
  <a href="https://github.com/u2n4/discord-coding-status/actions/workflows/ci.yml"><img src="https://github.com/u2n4/discord-coding-status/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-%E2%89%A520-339933?logo=nodedotjs&logoColor=white" alt="Node.js 20 or newer"></a>
  <img src="https://img.shields.io/badge/tested%20on-Windows%2011-0078D4" alt="Tested on Windows 11">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-0ea5e9" alt="MIT License"></a>
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/u2n4/discord-coding-status/main/docs/screenshots/gallery.png" width="760" alt="Discord activity cards: ClaudeCode Opus 5.5, Codex GPT-6.1 Sol, Codex GPT-6.2-Astra, Antigravity Gemini 4 Argon, Cursor AI Composer 2.5, Grok Code Grok 4.7, Muse Code Muse Spark 1.3, Open Code Hy4 preview">
</p>

A small background program that watches which AI coding tool you are working in and puts it on your
Discord profile, with the model you picked:

```text
Playing Codex
Model: GPT-6.1 Sol
```

The activity shows the tool and model name. High reasoning tiers (XHigh, Max, Ultra, Persistent)
and Ultracode appear next to the model. When a provider reports Fast or Ultra Fast, the same line
shows the speed, for example `GPT-6.3 Astra (Persistent · Fast)`. Lower efforts and standard speed stay hidden.
No prompts, files, project names, branches,
or quotas. Each Discord app keeps its elapsed time across model, effort and speed changes.
Return in under five minutes to keep the original start time, including time away.
Five minutes away or a daemon restart starts a new timer.

T3 Code adds one extra line — `3 agents · <models>` — while 3 or more agents are working
(falling back to `3 agents` if no model is proven). Fewer than 3, and the line stays off.

It is not a Discord bot. It talks to the Discord Desktop app on your own computer, so there is no
token, server or account to set up.

## Contents

- [Supported tools](#supported-tools)
- [Requirements](#requirements)
- [Install](#install)
- [Setup details](#setup-details)
- [How it chooses what to show](#how-it-chooses-what-to-show)
- [Check that it works](#check-that-it-works)
- [Configuration](#configuration)
- [Hide games with Vencord](#hide-games-with-vencord)
- [Troubleshooting](#troubleshooting)
- [Update](#update)
- [Uninstall](#uninstall)
- [Privacy](#privacy)
- [Development](#development)
- [Credits and license](#credits-and-license)

## Supported tools

Every model is read from the tool's own files or its own model list, so a model released tomorrow
shows up without updating this project. If the model cannot be proven, Discord shows the tool's name
only; it never guesses.

| Tool | In Discord | Where the model comes from |
| --- | --- | --- |
| Claude Code (CLI) | <img src="https://raw.githubusercontent.com/u2n4/discord-coding-status/main/docs/screenshots/claude.png" width="300" alt="ClaudeCode, Model: Opus 5.5"> | Hook data, else the session transcript |
| Claude Desktop app | same identity as Claude Code | The model button in the window; on the Code tab, the session you used last |
| Codex Desktop app | <img src="https://raw.githubusercontent.com/u2n4/discord-coding-status/main/docs/screenshots/codex.png" width="300" alt="Codex, Model: GPT-6.1 Sol"> | Hook data, else the model you last picked in the composer |
| Codex CLI | <img src="https://raw.githubusercontent.com/u2n4/discord-coding-status/main/docs/screenshots/codex-cli.png" width="300" alt="Codex, Model: GPT-6.2-Astra"> | Hook data, else the `--model` / `-m` flag, else `config.toml` (a `/model` switch counts) |
| Antigravity | <img src="https://raw.githubusercontent.com/u2n4/discord-coding-status/main/docs/screenshots/antigravity.png" width="300" alt="Antigravity, Model: Gemini 4 Argon"> | The picker's selection, named through Antigravity's own model list |
| Antigravity CLI (`agy`) | same identity as Antigravity | The last model line in its `cli.log` |
| Cursor | <img src="https://raw.githubusercontent.com/u2n4/discord-coding-status/main/docs/screenshots/cursor.png" width="300" alt="Cursor AI, Model: Composer 2.5"> | The Agent model pick in Cursor's settings database |
| Grok Code | <img src="https://raw.githubusercontent.com/u2n4/discord-coding-status/main/docs/screenshots/grok.png" width="300" alt="Grok Code, Model: Grok 4.7"> | Hook data, else the running session's `summary.json` |
| Muse Code | <img src="https://raw.githubusercontent.com/u2n4/discord-coding-status/main/docs/screenshots/muse.png" width="300" alt="Muse Code, Model: Muse Spark 1.3"> | Hook data, else the session the running TUI opened |
| OpenCode | <img src="https://raw.githubusercontent.com/u2n4/discord-coding-status/main/docs/screenshots/opencode.png" width="300" alt="Open Code, Model: Hy4 preview"> | Your latest pick in `~/.local/state/opencode/model.json` |
| Pi | tool name only | — |
| Skydive (Windows) | Skydive icon and name only | Visible Skydive window. Closing it restores the last focused tool if still active. No task content or model is read. |
| T3 Code | tool name, model, and `N agents` when 3 or more agents are working | The thread open in T3, named from T3's own model list |

The screenshots are real Discord captures (Windows 11, November 2026).

## Requirements

| Need | Notes |
| --- | --- |
| Discord **Desktop** app, signed in | The browser version of Discord cannot receive activity. |
| Node.js 20 or newer | Install the **LTS** version from <https://nodejs.org>; it includes `npx`. Node.js 22.13+ is recommended: Cursor's model, the Antigravity fallback, and T3 Code are read with Node's built-in SQLite. |
| Windows 10/11 | Supports start-at-login and window-focus switching. Setup builds two lightweight workers locally with the .NET Framework compiler. PowerShell is the fallback. |
| macOS | Run setup in a logged-in desktop session. A per-user LaunchAgent starts the daemon at login. |
| Linux desktop | Requires Node.js, npm, `ps` (procps), and a desktop session. Setup uses XDG Autostart for login. Run as the same user as Discord, without `sudo`. |

On macOS and Linux the app uses hooks and process snapshots. Window-focus switching and reading Claude Desktop’s model button are Windows-only. Linux checks for Discord’s local socket in native, Flatpak and Snap locations. Sandboxed clients must expose the socket to your user. A headless SSH session alone cannot provide Discord Desktop.

In Discord, open **User Settings → Activity Privacy** and turn on sharing your activity, or nobody
(including you) will see the card.

## Setup details

Run the [install command](#install) for your system. If you just installed Node.js, reopen your terminal first.

To check the version without installing it, replace `setup` with `--version`. The flags skip dependency install scripts and make npm check for a newer version even if you normally prefer cached packages. They apply only to this command.

<details>
<summary>Install directly from GitHub if npm is behind</summary>

Copy the whole block for your system. It installs the [latest stable release](https://github.com/u2n4/discord-coding-status/releases/latest) from GitHub. If you just installed Node.js, reopen your terminal first.

**Windows · PowerShell**

```powershell
$base = 'https://github.com/u2n4/discord-coding-status/releases'
$tag = (curl.exe -fsSI -o NUL -w '%{redirect_url}' "$base/latest") -replace '.*/'
if ($tag -cnotmatch '^v\d+\.\d+\.\d+$') { throw 'Could not find a stable release' }
npx.cmd -y --ignore-scripts "$base/download/$tag/discord-coding-status.tgz" setup
```

**macOS and Linux · Terminal**

```sh
base=https://github.com/u2n4/discord-coding-status/releases
url=$(curl -fsSI -o /dev/null -w '%{redirect_url}' "$base/latest") &&
npx -y --ignore-scripts "$base/download/${url##*/}/discord-coding-status.tgz" setup
```

To check the latest version without installing it, replace the final `setup` with `--version`. The commands look up the release tag first so `npx` uses a different download URL for each version.

</details>

During setup, the installer performs four steps.

1. Detects the AI tools on your computer.
2. Copies the runtime to your user app-data folder.
3. Registers a Windows Scheduled Task, macOS LaunchAgent or Linux XDG Autostart entry and starts the app. Append `--no-start` to defer launch until login.
4. Installs lifecycle hooks for supported tools so model changes reach Discord quickly.

### After setup

- In Codex, type `/hooks` and review the Discord Coding Status hooks. Codex runs them once you trust them.
- Restart any open Codex, Claude Code, Grok Code or Muse Code session to load the hooks.

T3 Code needs no agent hook. It reads thread selection locally and uses a
250 ms fallback check while selected. The status display makes no model requests
and adds no text to prompts. Provider hooks still take local CPU time. To skip
per-tool callbacks, set `"skipToolHooks": true` in `~/discord-coding-status/config.json`
and rerun setup. Session and prompt events remain enabled.

Hooks are optional. Process detection works independently. To skip or force hooks for one tool, append `--no-<tool>-hooks` or `--<tool>-hooks` to the [install command](#install). For example, `--no-grok-hooks` skips Grok.

## How it chooses what to show

Discord shows one activity at a time, so when several tools are open:

1. On Windows, the visible Skydive control bar takes priority while you work in other windows.
   Close it to return to the last active coding tool on the next process check.
2. Otherwise, the focused coding tool wins on Windows. Focusing its terminal selects the CLI.
3. Switching to a game, Discord, or a browser keeps the last focused tool and its desktop or CLI
   selection while that tool is still running.
4. Without a remembered selection, the desktop app takes priority over its CLI. Hook reports take
   priority over process snapshots within the same surface.

## Check that it works

Open a supported tool and send it a prompt, then click your avatar in Discord: your profile shows
the tool and its model, for example `Playing Codex` / `Model: GPT-6.1 Sol`.

From the terminal:

```sh
npx @u2n4/discord-coding-status status
npx @u2n4/discord-coding-status hooks status
```

`status` shows the background service and the tools it found. `hooks status` prints, as JSON, which
hooks are installed for each tool. Plain `status` can query provider quota services. Use `status --json` for a local startup check that skips quota requests.

## Configuration

Most people need none. The file is `~/discord-coding-status/config.json` and starts as `{}`.

Each tool appears in Discord through a Discord application (that is where the name and icon come
from). Built-in applications are included for every tool. To use your own, create one at
<https://discord.com/developers/applications> and put its Application ID here:

```json
{
  "museClientId": "123456789012345678"
}
```

| Key | Default | Effect |
| --- | --- | --- |
| `codexClientId`, `claudeClientId`, `antigravityClientId`, `cursorClientId`, `grokClientId`, `museClientId`, `opencodeClientId`, `piClientId`, `t3ClientId`, `skydiveClientId` | built in | The Discord application shown for that tool. |
| `skydiveImageKey` | Skydive app icon on Discord | Overrides the large image for Skydive. |
| `t3ImageKey` | T3's public 512px icon URL | Replaces the large image. Leave it unset to use the built-in URL. |
| `stateFile` | `~/discord-coding-status/states.json` | Where hook sessions are stored. |

Or run `npx @u2n4/discord-coding-status config`: it asks for each value, showing the built-in one. Enter keeps a
value, `-` clears your override.

After editing the file, run the [install command](#install) again to restart the background program with your new settings.

## Hide games with Vencord

If you already use Vencord on Discord Desktop, you can hide games while keeping your coding status visible. This optional setup uses Vencord's **IgnoreActivities** plugin.

1. Open **User Settings → Vencord → Plugins**, enable **IgnoreActivities**, then open its settings.
2. Set **List Mode** to **Whitelist**. Add the following default coding app IDs to **Filter List**, separated by commas. Keep any IDs you already want to show. If you use a custom Discord application, include its client ID too.

   ```text
   1521213655092428923, 1517375602662051900, 1538957549364322404, 1538957711503396986, 1539161996715495445, 1539572948904575087, 1564448755250372688, 1558457305995939962, 1573496986676502709, 1583658799657521195
   ```

3. Turn on **Ignore Playing**. To hide competitive game activities too, enable **Ignore Competing**. Leave listening, watching and streaming filters off to keep those activities visible.
4. Keep Discord's activity sharing enabled. Reload Discord if prompted, then open a coding tool with a game running and check your profile.

**Ignore Playing** also hides other apps that use Playing, including some editors. Add their application IDs to the whitelist to keep them visible. To hide just one game, leave **Ignore Playing** off and use the plugin's option under **Registered Games**. Some games use a separate Rich Presence ID.

## Troubleshooting

| Problem | Fix |
| --- | --- |
| PowerShell: *running scripts is disabled on this system* | Write `npx.cmd` instead of `npx` at the start of the command, or use Command Prompt. |
| `npx` is not recognized | Install Node.js LTS from <https://nodejs.org>, then close and reopen the terminal. |
| Nothing on Discord | Use the Discord Desktop app, not the browser, and turn on activity sharing in User Settings → Activity Privacy. |
| The card shows the tool but no model | The model could not be proven yet. Send one prompt in that tool, or pick a model in its picker. |
| Codex updates are late | Run `/hooks` in Codex and trust the Discord Coding Status hooks. |
| A tool never appears | Without hooks, a tool counts only while it is busy or its window is in front; send it a prompt. If you installed the tool after this program, run the [install command](#install) again to add its hooks. |
| Anything else | Read the logs (below), then open an issue with the last lines. |

Logs:

| System | Folder |
| --- | --- |
| Windows | `%LOCALAPPDATA%\discord-coding-status\logs\` |
| macOS | `~/Library/Logs/discord-coding-status/` |
| Linux | `$XDG_CONFIG_HOME/discord-coding-status/logs/` (defaults to `~/.config/discord-coding-status/logs/`) for manual setup and restarts. Desktop login output follows your session’s logging settings. |

<details>
<summary>Terminal-only extras</summary>

These print in your terminal and never reach Discord:

```sh
npx @u2n4/discord-coding-status quota                # Codex plan and limits
npx @u2n4/discord-coding-status quota --tool claude  # Claude subscription limits
npx @u2n4/discord-coding-status quota --tool grok
npx @u2n4/discord-coding-status quota --tool cursor
npx @u2n4/discord-coding-status quota --tool opencode
npx @u2n4/discord-coding-status state                # stored hook sessions
```

`quota` contacts the vendor's own usage endpoint with the login that tool already saved on your
computer. Nothing is sent anywhere else.

</details>

## Update

Run the [install command](#install) again to get the latest version. The background app never checks for updates.

Your config and sessions are kept. If Codex says its hooks changed, trust them again with `/hooks`.

## Uninstall

Run the [install command](#install) with `uninstall` in place of `setup` on any supported system.

```sh
npx -y --ignore-scripts --no-prefer-offline --prefer-online @u2n4/discord-coding-status@latest uninstall
```

Windows PowerShell users can use `npx.cmd`. This removes managed hooks, stops the background program and removes start-at-login and the copied program.
Append `--purge` only if you also want to delete `~/discord-coding-status/` (config and sessions).
Only the hooks this project added are removed and your own hooks and settings stay. Codex, Claude Code, Muse Code and Antigravity
keep their previous file as a `.bak` copy; Grok Code's hooks live in a file of their own.

## Privacy

- Discord receives the tool's name, the model line and the project link through Discord Desktop on your own computer.
  For T3 Code it can also receive `N agents` when 3 or more agents are working, and T3's public icon URL.
- Prompts, replies, files, folder names, branches, accounts and quotas are never sent to Discord.
- T3 Code's model and agent count are read locally from `~/.t3/userdata/statev2.sqlite` and the model
  names in `~/.t3/caches`. Message text is not read. The program does not download the icon; Discord
  may fetch that public URL itself when the card is shown.
- Hook data stays in a local file on your computer. Prompt and reply text is never stored.
- To name Antigravity's models, the program asks Antigravity's own language server on `127.0.0.1`.
  The background program makes no other network requests.
- No telemetry, no server, no Discord bot token.

Report security problems as described in [SECURITY.md](./SECURITY.md).

## Development

```sh
git clone https://github.com/u2n4/discord-coding-status.git
cd discord-coding-status
npm ci
npm run build
node dist/cli.js setup    # install your local build instead of the npm one
npm test                  # build + full suite, no Discord needed
npm run test:integration
npm run test:stress
```

`node scripts/diagnose-presence.js` prints, for each running tool, the line it would put on Discord
(it does not read Claude Desktop's model button, so that app can show without a model there while
Discord shows it).

For a stable release, bump the package version and push the matching `vMAJOR.MINOR.PATCH` tag.
GitHub Actions tests the tagged code, packages it as `discord-coding-status.tgz`, and attaches it
to the GitHub release. The npm publishing workflow runs independently.

CI tests a packed npm install, update and removal on Ubuntu (Node.js 20 and 22), macOS and Windows (Node.js 22).
It checks Windows launchers and macOS plists with isolated task and launchctl mocks. On Linux it starts a detached daemon
and separately exchanges Discord activity frames with local test sockets. These checks use no real Discord accounts.

| Folder | What lives there |
| --- | --- |
| `src/providers/<tool>/` | Each tool: detection, Discord identity, model reader |
| `src/core/` | Tool-neutral detection, hooks and presence logic |
| `src/adapters/` | Operating-system access (processes, startup) |
| `src/commands/` | The CLI commands |
| `src/presence.ts`, `src/daemon.ts` | Turning the active tool into one Discord activity |

To add a tool, see [docs/adding-a-tool-provider.md](./docs/adding-a-tool-provider.md). Pull requests
are welcome; see [CONTRIBUTING.md](./CONTRIBUTING.md).

## Credits and license

Maintained by [u2n4](https://github.com/u2n4). Originally based on
[howznguyen/discord-coding-status](https://github.com/howznguyen/discord-coding-status) by Howz
Nguyen, which this project has since rewritten around the model-only display and more tools.

[MIT](./LICENSE).
