# Host package (`packages/host`)

Module layering rules live in `.dependency-cruiser.cjs` and `docs/adr/0003-feature-modules-and-dependency-rules.md`.

## Testing and fakes

- Write a logic test or a journey (rule in the root `AGENTS.md`); do not mock internals. The browser smokes run on `startHandoffHost` (`src/testing/test-host.ts`) and the fakes below, which are real processes.
- **Journeys** (`src/journeys/`): one test per thing a user must be able to rely on, against the real host. `src/testing/hermetic.ts` puts HTTP, child processes and timers in memory and refuses everything else, `src/testing/scripted-clis.ts` has the five CLIs, `src/testing/journey.ts` starts the host. Wait with `until`, `page.next` or `host.idle`, never for time; a timer with a delay never fires.
- **Fake Claude CLI** (`src/testing/fake-claude.ts`): reads `loop.json` (`host.loopScript(...)`), `plan-usage.json`, `invalid-token`, and `oauth.json` (see file header for all steps). A `loop.json` `match` is a substring of the entire message including the appended `<work_state>` block—use distinctive match strings.
- **Fake ACP CLI** (`src/testing/fake-acp.ts`): the agent every `startHandoffHost` host runs Antigravity and OpenCode bots on (`HostServerOptions.harnessPaths`). Script a prompt with `host.acpScript(...)` (see file header).
- **Fake Codex and Pi** (`src/testing/fake-codex.ts`, `src/testing/fake-pi.ts`): a host has them when it is started with `{ installed: ["codex"] }`. Script them with `host.harnessScript(id, …)`.
- **Fake Telegram** (`src/testing/fake-telegram.ts`): loopback Bot API with real long-polling. Never pass a real-looking token; use `123:fake-token`.
- **Fake Google** (`src/testing/fake-google.ts`): point `HostServerOptions.google` at it; never aim tests at real Google endpoints. Its hosted MCP servers are in `src/testing/fake-google-mcp.ts`: script answers with `google.mcp.answer(...)`, seed Gmail's drafts and messages with `google.mcp.gmail`.
- **Update helper tests** (`src/testing/update-world.ts`): run in temp roots with faked `systemctl`/`runuser`; nothing runs as real root in unit tests.

## Claude access and credentials

- `BILLING_ENV` (`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`, `CLAUDE_CODE_OAUTH_TOKEN`) is stripped from every CLI child in both local and remote modes (`src/harness/claude-access.ts`). The custom provider is the only deliberate API-billing path.
- Credentials pass over pipe/socket file descriptors (`CREDENTIAL_FD` = 3 via `ClaudeAccess.spawnSpec()`), never in `env` and never in regular files (which `/proc/<pid>/fd/N` can reopen when sandboxed off; see `docs/probe-credential-fd.md`).
- `claude.startGate()` serializes CLI startups and sign-in probes host-wide. Always read `spawnSpec()` inside the gate, and never call `startGate()` from inside a start (deadlocks).
- `claude auth status` reports signed in for any string on `CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR`, so the host enforces the `sk-ant-oat01-` shape (`ClaudeLongLivedToken`) and persists rejected token SHA-256 digests (`claude-long-lived-token-rejected`).
- Bot sessions launch isolated: `settingSources: []` and `ENABLE_CLAUDEAI_MCP_SERVERS=false`.
- Before moving an adapter to a new CLI version, run `bun run probe:harness <id>` (real CLI and model turns; prints the count and needs `--yes`).
- Antigravity bots run `agy acp` signed in with the user's Google account; its child gets `BILLING_ENV` stripped too, plus Google's API-key variables (`src/harness/antigravity.ts`). `agy` searches the web and types into running commands without asking, so the adapter writes hooks into its private home. No harness but Claude Code can confine a bot's shell, so a bot that needs isolation (remote mode, or the browser on) fails its turn there rather than run unconfined.
- Re-run `bun run probe:credential-fd` (real CLI) and `bun run eval:loop-routing` (ask first—uses the user's real Claude sign-in) when a new Claude CLI release may change what they check (the managed copy follows npm's `latest`, `src/harness/claude.ts`).

## Adding a harness

Background: ADRs 0016, 0018 and 0019. Tests never run the real CLI.

1. Add its id to `HarnessId` in `@tomte/contract` and its adapter to `src/harness/registry.ts`. An ACP agent is an `AcpProfile`; any other CLI implements `probe` and `open` of `HarnessAdapter` (`src/harness/adapter.ts`).
2. Find out, on the real CLI, which tools it runs without asking the host: file reads, web search, typing into a running command, subagents, the project's own configuration. Each must ask, be off, or be refused in the adapter. If one can run without Tomte's rules, do not offer the harness.
3. Map its tool calls to the names in `ToolCall`; leave a call it cannot map under its own name, so that it is asked about.
4. Declare `traits`, `projectFiles`, `billingEnv`, `loginArgs`, `loginEnv`, `cli` and, if it has a fast model, `frontModel` for the front of a background-tasks chat.
5. Add it to `src/testing/scripted-clis.ts`, so that the approval journey covers it, write its fake for the smokes in `src/testing/`, and run `bun run probe:harness <id>`, which checks the real CLI.

## Installing and signing in to harnesses

- `harness/install.ts` is the one installer (npm `dist.integrity`, or a GitHub release's `SHA256SUMS`) and `resolveCli` the one lookup: path variable, managed copy (`claude-cli/` for Claude, else `harness/<id>/cli/`), then the login shell's `PATH`. A new harness only declares `cli.source`, `cli.version`, `loginArgs` and `loginEnv` on its adapter, and in `projectFiles` what its CLI would run from a project without asking (ADR 0018).
- `HarnessDirectory.card` never waits for a CLI (`/api/providers` answers `checking`, and asks only the CLIs in its `check` again); `get`/`list` do (`/api/harnesses`). Tests pass their own adapters as `createHarnessDirectory({ harnesses })` and their own `fetch`; they never download.

## Security and persistence invariants

- **Database**: `PRAGMA user_version` (`SCHEMA_VERSION` in `src/platform/db.ts`). Opening a DB newer than the binary exits 2 (`DatabaseTooNew`) before writing anything.
- **File uploads**: `POST /api/files/upload` is the single raw `application/octet-stream` exception in `boundary.ts`, streamed via `wx` with per-segment symlink checks (`src/bots/upload.ts`). Keep it streaming-only; do not add JSON or base64 upload routes.
- **Gmail** (`src/integrations/google/gmail.ts`, ADR-0017): never log mail content (tool names and status codes only). `send_message`, `reply` and `forward` are permanently locked (`Ask` or `Off`, never `Auto`). Its guards run before the owner is asked and again right before every request to Google: a card shows the whole content of a draft that is sent, every recipient, the message a reply is about and the text and HTML of one that is forwarded; `send_message`, `reply`, `forward` and `update_draft` show and accept only the arguments their guard lists (`takes`) that Google also lists, so `replyAll`, `includeSignature`, files and any argument Google adds later are not shown and are refused; a draft that changed after approval is not sent, and a draft with attachments is neither sent nor updated.
- **Google's MCP servers** (`src/integrations/google/`, ADR-0017): the host calls them itself, so a `google` integration is an in-process server in `googleServers`, which must never be written into JSON `--mcp-config`, and its token never reaches the CLI. A tool outside the service's table (`services.ts`) is not shown and is refused. The four guarded Gmail tools take a fixed list of arguments; for all other tools an argument Google adds is visible to the bot, and on the approval card only when the tool is on Ask, except `attachments` and `addedAttachments`, which are removed. Only a 401 is sent again, once; never repeat a write whose answer was lost. When Google asks for the owner's approval inside a call, the session's `HostDelegate.confirmations` shows it as a `google_confirmation` wait. An answer runs the call only while the call still waits; otherwise the bot is told to call again and that call uses the stored Allow up, once and for exactly that input, within 24 hours of the answer and, for a routine run's, before the run ends. An Allow is given back only when its call was never sent (`GoogleError.unsent`). The bridge asks `offered` before every call, so a tool switched off while a card waits does not run. Call `dropAwaiting` wherever a session's calls end, so an answer never runs a call whose result nobody gets. Log the tool name and status only, never arguments, results, Google's messages or `requestState`.
- **Bot creation**: `mcp__bots__create_bot` is in `ALWAYS_ASK_TOOLS` (`src/waits/index.ts`): never offers `allow_always` and is denied immediately when unattended.
- **Root update helper** (ADR-0014): `src/update-helper/` (runs as root) and `src/upkeep/` may import only `platform/` and `@tomte/contract`.

## Host binary and sidecar

- `bun run build:host [target…]` embeds the built web UI and compiles `src/main.ts` to `dist/host/tomte-host-<os>-<arch>[.exe]`.
- `bun run smoke:host [binary]` runs a real compiled binary for the current OS (needs network unless `CLAUDE_PATH` is set).
- `bun run smoke:google-mcp` compiles the integrations module with the host's options and makes one Calendar call against a fake Google; `bun run probe:google-mcp` times what the in-process server adds to a call; `bun run probe:google-mcp-memory` prints the host's memory for a 5 MB result, bridged and direct. None needs a network or a sign-in.
- `--sidecar` (local mode only): reads one launch-token line from stdin, writes one `SidecarReady` JSON line to stdout (all human-readable logs go to stderr), and shuts down on stdin EOF.
- Format user-facing CLI commands through `src/platform/launch.ts` (`hostCommand`, `serverCommand`) so messages match source vs compiled binary execution.
- Remote mode is Linux-only (ADR-0006).
