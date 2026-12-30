# 0018: The host is the MCP client of every harness behind an adapter

Status: accepted. Replaces decision 6 and the parts of decisions 5, 10 and 11 of [ADR-0016](0016-harness-adapter-layer.md) that concern MCP tools. Relates to [ADR-0001](0001-browser-engine-behind-host-mcp-endpoint.md) (the listener's checks) and [ADR-0017](0017-google-services-run-through-googles-mcp-servers.md) (approvals that add content to a call).

## Context

A bot on Antigravity got its MCP servers in three ways: the host's own HTTP endpoints, a loopback bridge for the in-process servers, and the integrations' servers with their tokens in the session's configuration. Tomte's rules applied only to calls the CLI asked permission for. That left these gaps:

- A CLI that does not ask before an MCP call would run a tool that is Off or Ask. Codex, OpenCode, Pi and Grok Build ask in different ways, and some not at all.
- An approval that adds to the input (the content of a Gmail draft) could not run, because the CLI runs its own input.
- A denial ended the turn on `agy`.
- An access token was given to the CLI, and expired under it.

## Options

- **Trust each CLI's permission request.** It needs a check per CLI and version that the CLI really asks, and solves none of the other gaps.
- **A proxy per integration, with the host's own endpoints left direct.** `create_bot` would still depend on the CLI asking.
- **One gateway in front of every MCP server.** One place decides, for every harness.

## Decision

1. **`harness/mcp-gateway.ts` serves every MCP server of a session** on one loopback listener with one token, a path per server. The host is the MCP client of the real servers: in-process ones over an in-memory link, its own endpoints and the integrations over their transports. Tool names, descriptions, schemas and results pass through unchanged. Only tools pass: prompts and resources have no place in Tomte's rules.
2. **Every `tools/call` is decided in the gateway,** whether or not the CLI asked. A tool that is Off is not listed, and is refused when called all the same.
3. **A permission request is decided when it arrives and used once.** The host waits there for the owner, because CLIs put no limit on a permission request, and stores the answer under the tool and its canonical input. The adapter always answers "allow", and the call that follows takes the stored answer. A denial is therefore the call's result, with the owner's note, and does not end the turn. Unused answers are dropped when the turn ends. Only an answer the owner gave is kept until the call: a tool that needed none is judged again by its setting then.
4. **The gateway runs the input the owner approved,** so an approval may add to it.
5. **A call is answered before the CLI gives up on it.** 10 seconds before `HarnessTraits.mcpCallLimitMs`, whatever the call asks the owner is parked: a question, an approval or a confirmation by Google. The agent is told that the answer comes later as a message. An answer after that runs nothing by itself. It covers the next equal call. The same happens when the agent cancels the call or goes away.
6. **Tokens stay in the host.** The gateway's connection reads the token for each request, and a refresh runs once for all of them, so a session need not reopen when a token expires.
7. **A call to a server that is not the gateway's is always asked about,** also when its name looks like one of Tomte's, and whatever the approval settings say. The card names it apart, so an approval for it never covers a real tool of that name. An integration's name cannot hold two underscores in a row or end with one, so a tool's name says which server it belongs to.
8. **Skills are named in the prompt.** A CLI that does not load skill plugins gets each skill's name, description and folder, and may read those folders without asking.
9. **No turn starts where a project file would make the CLI run something.** `agy` starts the MCP servers, hooks and plugins named in `.agents/`, `.agent/`, `_agents/` or `_agent/` of the working folder and of its parents up to the repository's root, also when they appear during a turn, with no question and no way to switch it off (measured on 1.6.5). A bot could write such a file and have it run a command, or serve tools under the name of one of ours. An adapter lists such files in `HarnessInfo.projectFiles`. The turn fails and names the file, and a write into those folders asks the owner even though the workspace is the bot's own.

Claude Code keeps its own path. The Agent SDK takes in-process servers, asks for every tool and runs a changed input.

10. **What a CLI runs without asking is made to ask, or refused.** `agy` searches the web and types into running commands with no question, and its permission rules do not change that (measured on 1.6.5). The adapter keeps two hooks in the CLI's private folder: a search asks the host, and typing into a running command is refused, because that command can be a shell. The commands were run on macOS; the ones for Windows are written for `cmd.exe` and not yet tried there.

## Consequences

- A new harness needs no work for integrations beyond passing `SessionSpec.servers` on.
- A project with its own Antigravity MCP servers, hooks or plugins cannot be used by an Antigravity bot until they are moved away.
- With approvals switched off (the default), a bot's shell runs freely, so it can still write such a file and have it take effect in the same turn; the next turn is refused.
- Tools a CLI has of its own (shell, files) still depend on the CLI asking. The conformance suite checks that.
- An MCP tool that takes longer than the CLI's limit is given up by the gateway, and the agent is told that it may have run in part.
- A connection one call failed on takes no new calls and is closed after the calls already on it end. A call whose connection closes before the answer tells the agent that it may have run.
- An integration that cannot be reached when a bot's session opens shows as failed on its card, as it does for Claude Code. One lost later in the session does not, unless it refuses the credential: the next use connects again.
