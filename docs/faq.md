# FAQ and troubleshooting

## Questions

**Is Tomte free?** Yes. The code is AGPL-3.0 ([ADR-0013](adr/0013-agpl-license-cla-and-reserved-name.md)) and there is no paid tier. Bots run on your own agent sign-in, such as a Claude or ChatGPT subscription.

**Do I need an API key?** No. Each agent CLI uses its own sign-in: Claude Pro or Max, a ChatGPT plan for Codex, a Google plan for Antigravity, and whatever provider you connect to OpenCode or Pi. OpenCode's free models need no sign-in. For Claude an API key or an Anthropic-compatible gateway also works. Every card in Settings → Models says who is billed and how to sign in.

**Where does my data go?** Everything Tomte stores stays in its data root on your machine. It leaves only to the provider behind the bot's harness, such as Anthropic or OpenAI (every bot turn), and to Telegram, integration providers, websites and GitHub's update check when you use them. The full table is in the [README](../README.md#your-data); who can reach what is in the [threat model](threat-model.md).

**Does it work on Windows and Linux?** The host does. Server (remote) mode is Linux only ([ADR-0006](adr/0006-remote-mode-is-linux-only.md)). The Windows and Linux desktop installers are built by CI and have not been run yet ([features](features.md#unverified)).

**Is it a Grok Bot alternative?** Yes: bots that run routines, ask before risky actions and reach you on your phone, on your machine and under an open source license. See [compare.md](compare.md). Not affiliated with xAI or Anthropic.

**Can I use other models?** Yes. Each bot runs on one of five harnesses: Claude Code, Codex, Antigravity, OpenCode or Pi, with a model and effort from it, picked in the model chip. None is required; background tasks need Claude, and a server needs Claude Code, the only harness it runs.

**Does it run when my laptop sleeps?** No: a sleeping computer runs nothing. When Tomte starts again after being closed, a routine with "catch up" on runs its latest missed occurrence if one was due within the last 12 hours; anything older is recorded as skipped ("missed while offline"). Waking from sleep with Tomte still open has no handling of its own and is [unverified](features.md#unverified). For always-on bots use a Linux server ([deploy kit](../deploy/README.md)).

**How is it different from Claude Code?** Claude Code is one of the engines a bot can run on. Tomte adds what a bot needs to work without you watching: schedules, a needs-you inbox, approvals that wait for you, a browser, phone delivery and a desktop app.

**What can a bot do without asking?** Whatever its tool policies allow. Each integration tool is `off`, `ask` or `auto`; creating a new bot and sending mail through Gmail always ask; an unattended run that meets an `ask` tool waits for you for up to 24 hours ([ADR-0009](adr/0009-unattended-runs-park-on-durable-human-waits.md)).

**Why do I approve a mail twice?** Tomte's card shows the exact message and always comes first. Google then asks for its own approval of mail to other people. Neither replaces the other ([ADR-0017](adr/0017-google-services-run-through-googles-mcp-servers.md)).

**Can a bot open or attach files in mail?** No. It sees the names of a message's attachments and can give you the message's address in Gmail. You have to send a draft with attachments from Gmail yourself. A forward carries the original message's attachments, and the card lists their names.

## Troubleshooting

**macOS says the app can't be verified / Windows SmartScreen blocks the installer.** Builds are not signed yet. macOS: right-click Tomte.app → Open, once. Windows: More info → Run anyway. Auto-update of an unsigned macOS app is not expected to work; download the new version instead.

**The Claude sign-in is stuck.** Settings → Models shows the sign-in state. Start the sign-in again from there and paste the code the browser shows; Cancel ends a waiting sign-in, which also ends by itself after 10 minutes. On a server, run `tomte-host auth-login` as the service user.

**The browser says it is installing.** The desktop app installs the browser engine in the background on first launch; until it finishes, a browser bot reports that. On a server or from source, run `tomte-host install-browser` (`bun run host install-browser`).

**Telegram: "the bot token was rejected".** Telegram answered 401, so the token is wrong or was revoked. Create a new one with @BotFather and paste it in Settings → Channels. A 409 means another program is polling the same bot; stop it.

**Telegram: nothing happens when I send the link code.** The code is single use and lasts 10 minutes, and ten wrong attempts invalidate all codes. Make a new one in Settings → Channels.

**`data root … is in use by the host running as pid …`.** One host owns a data root at a time through a lock. Quit the other one (the desktop app's tray, or `systemctl stop tomte`).

**Ubuntu server: bot shells fail with `bwrap: loopback: Failed RTM_NEWADDR`.** Ubuntu 24.04 restricts the user namespaces bubblewrap needs. The installer warns about it; the fix is an AppArmor profile for `/usr/bin/bwrap`, described in [deploy/README.md](../deploy/README.md).

**Gmail says it needs a sign-in after an update.** Gmail moved to Google's MCP server, and the old sign-in does not carry over. Open Gmail under Integrations and press **Sign in**. If your Google client was made without **Use this client for an AI-powered agent**, open **Use a different Google OAuth client** there and follow the steps to make a new one.

**A routine is `waiting`.** It met an `ask` tool or a question and is waiting for you. Answer from the Work section, the needs-you card or Telegram; it resumes where it stopped. Unanswered after 24 hours, it fails with "approval expired".

**Something else.** Look at `logs/host.log` in the data root (the desktop app's own log is `logs/desktop.log` in its user-data folder) and open an issue with the relevant lines, tokens redacted. A `tomte-host doctor` command is on the [roadmap](roadmap.md).
