# 0016: Each bot picks its harness, and every harness behind Claude Code is driven over ACP

Status: accepted. Relates to [ADR-0003](0003-feature-modules-and-dependency-rules.md) (`harness/` never imports `bots/`) and [ADR-0011](0011-background-tasks-chat-mode.md) (its `Bot.model` and `Bot.effort` values are now ids from the bot's harness catalog, and background tasks stay on Claude Code).

## Context

Every bot ran on Claude Code. `Thread` held one Agent SDK `query()`, and the chat, routines and transcript replay read the SDK's message shapes and Claude Code's session files directly. `Bot.model` and `Bot.effort` were enums of Claude aliases and effort levels, and the web hardcoded their labels.

Google's Antigravity CLI (`agy`) runs the same kind of agent on a Google sign-in. It has a print mode with `stream-json` output and an Agent Client Protocol (ACP) server, `agy acp`. Codex, OpenCode and pi also have ACP servers or adapters, so a second harness should not be a second one-off.

## Options

- **What the chat consumes.** Forge Claude SDK messages from every harness, or have each harness emit a neutral turn event stream. Forging ties every future harness to Anthropic's message shapes.
- **How agy is driven.** Print mode with `stream-json`, or ACP. Print mode has no permission requests, no per-session MCP servers and no model configuration. ACP has all three, plus resume.
- **ACP client.** `@agentclientprotocol/sdk`, or a small client in the host. The SDK (2.16.1) adds only itself and `zod`, but it covers ACP alone, and a harness that speaks another protocol needs the same child-process and request code.
- **Transcript of an ACP session.** `session/load` on every read, which starts `agy` each time, or a session log the host writes.

## Decision

1. **One `HarnessThread`, one `HarnessSession` per protocol.** `bots/harness-thread.ts` owns a bot's turns on every harness: one turn at a time, opening on the first message, closing when idle, when an integration token runs out or when a turn fails, the leases, the session log and the denial follow-up. `harness/session.ts` defines what a harness gives back when it opens: a `HarnessSession` that prompts, configures and closes, reports `TurnEvent`s (text, deltas, tool calls, compaction) and asks the host to `decide` each tool call. `bots/claude-session.ts` implements it on the Agent SDK, `harness/acp-session.ts` on ACP. Where harnesses differ, shared code reads `HarnessTraits` and never compares ids. Rejected: forging SDK messages, and a thread class per harness.
2. **Harnesses other than Claude Code are driven over ACP.** `harness/acp.ts` is a generic ACP client over stdio. An `AcpProfile` holds an agent's launch arguments, child environment, system prompt `_meta` and tool mapping. `harness/antigravity.ts` has the one for Antigravity. Rejected: print mode and the ACP SDK.
3. **One registry.** `harness/registry.ts` holds every harness once, and the compiler rejects a `HarnessId` without an entry. A `HarnessInfo` has the name, vendor, traits, executable, and billing and terms text that the catalog and the settings card show. Every harness but Claude Code is a `HarnessAdapter`, which also probes its CLI and opens a `HarnessSession`. Claude Code has no adapter, because the Agent SDK takes in-process servers, a sandbox and a permission callback that can change the input. Adding a harness adds an id to `HarnessId` and an adapter to the registry, and its fake to the conformance suite.
4. **Catalogs come from the harness.** `harness/directory.ts` finds each harness's CLI and gives each harness's models and per-model efforts. Claude Code's catalog is fixed. An ACP harness's catalog is discovered once: a throwaway session in the temp folder, `session/set_config_option` through each model by its `model` category, reading the `thought_level` options. Discovery gets 15 seconds, and only a successful one is cached. `Bot` stores `harness`, and `model` and `effort` are strings checked against the catalog. `/api/harnesses` serves the catalogs, and the web builds its pickers from them.
5. **Permissions keep Tomte's rules.** An ACP permission request is mapped to the Claude tool name the rules know (an MCP call to `mcp__<server>__<tool>`, a command to `Bash`, a file change to `Write`, a read or search to `Read`) and decided by `createToolRules`, the same rules a Claude bot's calls follow. They answer with a `CallDecision`, which only the Claude session and the background-tasks front turn into the SDK's `PermissionResult`. The host answers allow once or reject once only. An approval that changes the tool input is denied, because ACP cannot run a substituted input.
6. **In-process MCP servers reach the agent over a loopback bridge.** `harness/mcp-bridge.ts` serves the host tools (`ask_user`, `remember`, `rewrite_memory`) and built-in integrations over HTTP on 127.0.0.1, behind a bearer token per session, with Host and Origin checks.
7. **The host logs ACP sessions.** `<dataRoot>/bots/<id>/sessions/<sessionId>.jsonl` holds the agent's session id on its first line, then the user messages, text and tool calls. Replay and resume read it. When the agent refuses to resume its session, the host opens a new one and appends its id as a new header line. The transcript keeps the earlier records, and resume uses the latest header. A Claude session keeps using Claude Code's session file. The reader is chosen by session, since a bot's history spans harnesses after a switch. Rejected: `session/load` on every read.
8. **Switching harness starts a new session.** `/api/harness` saves the harness's default model and effort and starts a new session. It answers 409 while a turn runs, when the harness is unavailable, or when the bot is in background-tasks mode and the harness cannot run background tasks.

9. **The agent gets a private configuration folder.** `agy` starts with `--gemini-dir <dataRoot>/harness/antigravity/home` and `--include-default-customizations=false`, so a bot sees none of the owner's MCP servers, rules, hooks or skills. The sign-in is in the OS keyring and still works. `AGY_CLI_DISABLE_AUTO_UPDATE=1` keeps a bot from updating the CLI. The host sets the `mode` option to `default` whenever a session opens or resumes, because an account's own default can be `auto`, in which `agy` runs tools without asking.
10. **A denial gets a follow-up prompt.** ACP has no field for the reason of a denial, and `agy` answers one by ending the turn with `end_turn` and no text. `HarnessThread` then sends one more `session/prompt` in the same turn with what was denied, why, and the owner's note, at most three times a turn. An unattended run sends none: it parks, and the owner's answer is its next message.
11. **A question is parked before the call times out.** `agy` fails an MCP call after 180 seconds, and progress messages do not extend that. After 170 seconds `ask_user` returns that the answer arrives later. The question stays open, and the answer reaches the bot as a message.

## Measured on `agy`

One run each on macOS, on 1.6.3 and again on 1.6.5, with the same results: it asks before a shell command and an MCP call in `default` mode, a denial ends the turn with no text, HTTP MCP servers passed in `session/new` are contacted, and a private `--gemini-dir` hides the owner's MCP servers. The CLI gave up on an MCP call after 184 seconds on 1.6.5. A permission request that stayed open for 200 seconds was measured on 1.6.3 only.

## Known gaps

- A Gmail draft cannot be sent from an Antigravity bot. The approval adds the draft's content to the input, and ACP cannot run a changed input, so the call is denied.
- Skills that an integration brings are not given to an Antigravity bot.

## Consequences

- An Antigravity bot cannot run where shell isolation is required. `agy` reads files without asking, so `HarnessThread` refuses to open when the host server lease asks for isolation, which every bot in remote mode does.
- Background-tasks mode, plan usage, UI sign-in, the long-lived token and the custom gateway stay Claude Code only. `/api/bots/chat-mode` answers 409 for a harness without background tasks.
- Antigravity turns report tokens and no price (`TurnUsage.costUsd` is null), because they run on the user's Google subscription. A null price adds nothing to a routine run's cost, and a run with no priced turn has an unknown cost.
- The `agy` child gets `BILLING_ENV` stripped like every CLI child, and also the variables that bill Google's API (`billingEnv` in `harness/antigravity.ts`), so a bot never bills an API key by accident.
- Tests run Antigravity bots on `testing/fake-acp.ts`, a scripted ACP agent, through `HostServerOptions.harnessPaths`. Every adapter passes `testing/harness-conformance.ts` on its fake, and `bun run probe:harness <id>` runs the same checks on the real CLI.
