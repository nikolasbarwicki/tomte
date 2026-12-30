# What leaves your machine, and where Tomte keeps your data

Tomte has no server of its own, no account and no telemetry. Everything it stores stays in folders on your machine. This page lists every network connection Tomte makes, when it makes it and what it sends, and where each piece of data lives. If code makes a connection that is not on this page, that is a bug: report it as described in [SECURITY.md](../SECURITY.md).

## Connections Tomte makes

### While bots work

| To                                                                                                                    | What is sent                                                                                                                                                                                                               | When                                                                              | Code                                                   |
| --------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------ |
| Anthropic, through the Claude CLI                                                                                     | Your messages, the bot's memory and instructions, files and tool results it reads                                                                                                                                          | Every turn of a bot on Claude                                                     | `packages/host/src/harness/`                           |
| A custom provider you set                                                                                             | The same as Anthropic, instead of Anthropic                                                                                                                                                                                | Only while one is set (Settings → Models)                                         | `harness/claude-access.ts`                             |
| OpenAI, through the Codex CLI                                                                                         | The same as Anthropic, instead of Anthropic                                                                                                                                                                                | Every turn of a bot on Codex                                                      | `harness/codex.ts`                                     |
| Google, through the Antigravity CLI (`agy`)                                                                           | The same as Anthropic, instead of Anthropic                                                                                                                                                                                | Every turn of a bot on Antigravity                                                | `harness/antigravity.ts`                               |
| The provider you connect to OpenCode; with its free models, OpenCode Zen                                              | The same as Anthropic, instead of Anthropic                                                                                                                                                                                | Every turn of a bot on OpenCode                                                   | `harness/opencode.ts`                                  |
| The provider you connect to Pi                                                                                        | The same as Anthropic, instead of Anthropic                                                                                                                                                                                | Every turn of a bot on Pi                                                         | `harness/pi.ts`                                        |
| `api.telegram.org`                                                                                                    | Needs-you cards (an approval card holds the call's input, such as a mail's text), run notices, routine results, the bots' replies to you                                                                                   | Only after you save a Telegram bot token; it long-polls                           | `packages/host/src/channels/telegram/`                 |
| Google (`oauth2.googleapis.com`, and `gmailmcp`, `calendarmcp`, `drivemcp`, `docsmcp` and `sheetsmcp.googleapis.com`) | Sign-in and token refresh; the calls a bot's Google tools make, and your Allow once when Google asks for it; reads the host makes to check a sign-in, a draft or a message you are asked about; requests for the tool list | Only for the Google services you connect                                          | `integrations/google-oauth.ts`, `integrations/google/` |
| Hosted MCP servers of the other integrations you connect                                                              | Whatever a bot's tool call sends, plus the provider's OAuth sign-in                                                                                                                                                        | Only for integrations you connect; each tool has an `off`, `ask` or `auto` policy | `integrations/catalog.ts` lists each server's URL      |
| Websites                                                                                                              | Page requests from the bot's browser                                                                                                                                                                                       | When a bot browses                                                                | `packages/host/src/browser/`                           |

Web search and web fetch tools run inside the agent CLI, so those requests are the CLI's and its provider's, not Tomte's.

### Installing agent CLIs and the browser

| To                                                                                                                                            | What is fetched                                                     | When                                                                                   | Code                 |
| --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- | -------------------------------------------------------------------------------------- | -------------------- |
| `registry.npmjs.org`                                                                                                                          | The newest Claude Code CLI package                                  | `install-cli`, and Install on Claude's row when no CLI is found                        | `harness/install.ts` |
| `registry.npmjs.org`, or `github.com` (which serves the files from `objects.githubusercontent.com` or `release-assets.githubusercontent.com`) | Another harness's CLI, in the version Tomte pins, with its checksum | Only when you press Install on its row or run `install-cli <harness>`                  | `harness/install.ts` |
| `github.com/vercel-labs/agent-browser`                                                                                                        | The pinned browser engine, checked against a pinned SHA-256         | `install-browser`, and the desktop app's host when the browser is missing from the app | `browser/engine.ts`  |
| Google's Chrome for Testing downloads                                                                                                         | Chrome for Testing, through the engine's own installer              | Right after the engine is installed                                                    | `browser/engine.ts`  |

The desktop app ships the browser engine and Chrome inside the app, so it normally downloads neither.

### Update checks

| To              | What is sent                                               | When                                                                                                                                                     | Code                               |
| --------------- | ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| GitHub Releases | A request for the latest release's update metadata         | Desktop app: 30 seconds after start, then every 6 hours. Off with `TOMTE_DESKTOP_UPDATES=off`                                                            | `packages/desktop/src/updates.ts`  |
| GitHub Releases | A request for the latest release's `release.json`          | A server installed from a release: at start, then every 6 hours. Never for the desktop app's own host or a host started without `/etc/tomte/update.conf` | `packages/host/src/upkeep/`        |
| GitHub Releases | The release files, checked against the signed `SHA256SUMS` | Only when you choose Update (or turn on automatic updates) on a server                                                                                   | `packages/host/src/update-helper/` |

None of these requests carries anything about you or your bots beyond what any HTTP request carries (your IP address and a user agent).

### Things you set up yourself

- **The answer relay** runs a program you configure, with the arguments you configure ([relay.md](relay.md)). What it contacts is up to that program.
- **External events** are requests other programs send to your host ([external-events.md](external-events.md)). Tomte receives them; it does not call out.
- **Connecting from another device** (a phone browser, the desktop app's connection to a server) is traffic between your own devices.

## What Tomte does not do

- It sends no telemetry, analytics or crash reports of its own.
- The web UI loads nothing from other sites: its Content Security Policy allows only its own origin (`packages/host/src/ui/serve.ts`).
- Bots get no claude.ai connectors (`ENABLE_CLAUDEAI_MCP_SERVERS=false`) and none of your own Claude Code settings, hooks or plugins.

### Traffic the agent CLIs and Chrome make on their own

On Claude, each bot turn is a Claude Code CLI process, and the CLI talks to Anthropic as Anthropic designed it, including any usage reporting Anthropic's defaults enable. Tomte turns off the CLI's self-update for the copy it manages and does not change its other defaults. Anthropic's [data usage documentation](https://docs.anthropic.com/en/docs/claude-code/data-usage) describes what the CLI sends. Other harnesses talk to their own provider in the same way, under their CLI's defaults.

Chrome for Testing, the browser bots use, may make background requests of its own to Google. Tomte has not checked or turned these off.

## Where your data lives

| Data                                                                                     | macOS                                          | Windows                              | Linux desktop                                   | Linux server                                                                            |
| ---------------------------------------------------------------------------------------- | ---------------------------------------------- | ------------------------------------ | ----------------------------------------------- | --------------------------------------------------------------------------------------- |
| Data root: the database (`tomte.db`), each bot's folder, files, memory and browser state | `~/Library/Application Support/tomte`          | `%APPDATA%\tomte`                    | `$XDG_DATA_HOME/tomte` (`~/.local/share/tomte`) | `/var/lib/tomte`                                                                        |
| Secrets: integration tokens, the Telegram token, event tokens                            | The login keychain                             | The OS credential store              | The OS secret service                           | `secrets.enc` in the data root, its key in `/etc/credstore.encrypted/tomte.secrets-key` |
| Claude sign-in                                                                           | Managed by the Claude CLI (the login keychain) | Managed by the Claude CLI            | Managed by the Claude CLI                       | `claude/` in the data root                                                              |
| Other harnesses' sign-ins (Antigravity's is in the OS keyring)                           | `harness/<id>/home` in the data root           | `harness/<id>/home` in the data root | `harness/<id>/home` in the data root            | Not used                                                                                |
| Desktop app settings, connection profiles and logs                                       | `~/Library/Application Support/Tomte Desktop`  | `%APPDATA%\Tomte Desktop`            | `~/.config/Tomte Desktop`                       | Not used                                                                                |

`--data-root` (or `TOMTE_DATA_ROOT`) moves the data root. The server paths come from the [deploy kit](../deploy/README.md).

### Data from Google

The host calls Google's servers itself. The Google sign-in stays in the secrets store and never reaches the agent CLI. What a tool returns goes to the bot, and so to the provider behind the bot's harness.

Tomte keeps this data on your machine:

- **Tool results**, such as the text of a mail, are part of the bot's session history, which the Claude CLI writes. On a server that is `claude/` in the data root. Elsewhere it is the CLI's own folder, `~/.claude` unless `CLAUDE_CONFIG_DIR` names another. For a bot on another harness it is `bots/<id>/sessions/` and the CLI's private folder `harness/<id>/home`, both in the data root.
- **Approvals** are rows in the database. A row holds the input you were shown. For a draft that is its whole content. For a reply it includes the original message's sender, recipients, subject, date and attachment names, and for a forward also its text and HTML. For Google's own approval it also holds Google's message and the `requestState` that Google wants back. The rows stay after you answer and are deleted with the bot.
- **Memory and files** hold whatever a bot writes there.

The host's log holds the service, the tool and the outcome of each Google call, never its content.

**Disconnect** deletes the tokens of that service and keeps your Google client ID and secret. **It does not delete the data above.** Google's [terms for AI tools](https://workspace.google.com/terms/ai-tools) forbid keeping user data after a disconnect, so you have to delete it yourself.

## Removing it

Deleting the folders above removes everything Tomte stored. The session history of Claude bots on a computer that is not a server is in the Claude CLI's folder (see [Data from Google](#data-from-google)), together with your own Claude Code sessions. Antigravity's sign-in stays in the operating system's keyring. The [README](../README.md#uninstall) lists the steps for each platform.
