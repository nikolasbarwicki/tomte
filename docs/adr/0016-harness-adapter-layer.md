# 0016: Each bot picks its harness, and every harness behind Claude Code is driven over ACP

Status: accepted. Relates to [ADR-0003](0003-feature-modules-and-dependency-rules.md) (`harness/` never imports `bots/`) and [ADR-0011](0011-background-tasks-chat-mode.md) (its `Bot.model` and `Bot.effort` values are now ids from the bot's harness catalog, and background tasks stay on Claude Code).

## Context

Every bot ran on Claude Code. `Thread` held one Agent SDK `query()`, and the chat, routines and transcript replay read the SDK's message shapes and Claude Code's session files directly. `Bot.model` and `Bot.effort` were enums of Claude aliases and effort levels, and the web hardcoded their labels.

Google's Antigravity CLI (`agy`) runs the same kind of agent on a Google sign-in. It has a print mode with `stream-json` output and an Agent Client Protocol (ACP) server, `agy acp`. Codex, OpenCode and pi also have ACP servers or adapters, so a second harness should not be a second one-off.

## Options

- **What the chat consumes.** Forge Claude SDK messages from every harness, or have each harness emit a neutral turn event stream. Forging ties every future harness to Anthropic's message shapes.
- **How agy is driven.** Print mode with `stream-json`, or ACP. Print mode has no permission requests, no per-session MCP servers and no model configuration. ACP has all three, plus resume.
- **ACP client.** `@agentclientprotocol/sdk`, or a small client in the host. The SDK brings `@modelcontextprotocol/server` v2 beside the host's `@modelcontextprotocol/sdk` 1.x, and the host uses about six methods.
- **Transcript of an ACP session.** `session/load` on every read, which starts `agy` each time, or a session log the host writes.

## Decision

1. **A neutral `BotThread`.** `bots/bot-thread.ts` defines `BotThread` (`send`, `setModel`, `setEffort`, `contextUsage`, `close`), the `TurnEvent` stream (text, deltas, tool calls, compaction) and a harness-free `TurnResult`. The Claude `Thread` turns SDK messages into `TurnEvent`s. `AcpThread` implements the same interface. Rejected: forging SDK messages.
2. **Harnesses other than Claude Code are driven over ACP.** `harness/acp.ts` is a generic ACP client over stdio. A harness is an `AcpProfile` with its name, launch arguments, child environment, system prompt `_meta` and tool mapping. `harness/antigravity.ts` is the Antigravity profile. Rejected: print mode and the ACP SDK.
3. **One opener per harness.** `bots/harnesses.ts` maps each `HarnessId` to the thread it opens. Adding a harness adds an id to `HarnessId`, a profile, a catalog entry and an opener row.
4. **Catalogs come from the harness.** `harness/catalogs.ts` gives each harness's models and per-model efforts. Claude Code's catalog is fixed. An ACP harness's catalog is discovered once: a throwaway session in the temp folder, `session/set_config_option` through each model by its `model` category, reading the `thought_level` options. Discovery gets 15 seconds, and only a successful one is cached. `Bot` stores `harness`, and `model` and `effort` are strings checked against the catalog. `/api/harnesses` serves the catalogs, and the web builds its pickers from them.
5. **Permissions keep Tomte's rules.** An ACP permission request is mapped to the Claude tool name the rules know (an MCP call to `mcp__<server>__<tool>`, a command to `Bash`, a file change to `Write`, a read or search to `Read`) and decided by the unchanged `createCanUseTool`. The host answers allow once or reject once only. An approval that changes the tool input is denied, because ACP cannot run a substituted input.
6. **In-process MCP servers reach the agent over a loopback bridge.** `harness/mcp-bridge.ts` serves the host tools (`ask_user`, `remember`, `rewrite_memory`) and built-in integrations over HTTP on 127.0.0.1, behind a bearer token per session, with Host and Origin checks.
7. **The host logs ACP sessions.** `<dataRoot>/bots/<id>/sessions/<sessionId>.jsonl` holds the agent's session id on its first line, then the user messages, text and tool calls. Replay and resume read it. When the agent refuses to resume its session, the host opens a new one and appends its id as a new header line. The transcript keeps the earlier records, and resume uses the latest header. A Claude session keeps using Claude Code's session file. The reader is chosen by session, since a bot's history spans harnesses after a switch. Rejected: `session/load` on every read.
8. **Switching harness starts a new session.** `/api/harness` saves the harness's default model and effort and starts a new session. It answers 409 while a turn runs, when the harness is unavailable, or when the bot is in background-tasks mode and the harness cannot run background tasks.

## Consequences

- An Antigravity bot cannot run where shell isolation is required. `agy` reads files without asking, so `AcpThread` refuses to open when the host server lease asks for isolation, which every bot in remote mode does.
- Background-tasks mode, plan usage, UI sign-in, the long-lived token and the custom gateway stay Claude Code only. `/api/bots/chat-mode` answers 409 for a harness without background tasks.
- Antigravity turns report tokens but cost 0 USD, because they run on the user's Google subscription.
- The `agy` child gets `BILLING_ENV` stripped like every CLI child, and also `GEMINI_API_KEY`, `GOOGLE_API_KEY` and `GOOGLE_GENAI_USE_VERTEXAI`, so a bot never bills an API key by accident.
- Tests run Antigravity bots on `testing/fake-acp.ts`, a scripted ACP agent, through `HostServerOptions.antigravityCli`.
