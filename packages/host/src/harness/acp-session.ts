import type { McpServerConfig } from "@anthropic-ai/claude-agent-sdk";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import {
  AcpClient,
  AcpConfigResult,
  AcpError,
  AcpPromptResult,
  AcpSession,
  acpMcpServers,
  optionOf,
  type AcpProfile,
} from "./acp.ts";
import { bridgeMcpServers, type HostMcpServer, type McpBridge } from "./mcp-bridge.ts";
import type { HarnessSession, SessionHost, TurnEnd } from "./session.ts";

/** What the host gives an ACP agent to open one session. */
export interface AcpSessionSpec {
  path: string;
  /** The harness's private configuration folder. */
  home: string;
  cwd: string;
  /** The agent's own id of the session to resume; undefined for a new one. */
  resume: string | undefined;
  model: string;
  /** Ignored while the model has no such effort. */
  effort: string;
  instructions: string;
  /** The host's MCP endpoints. */
  servers: HostMcpServer[];
  /** The host's in-process MCP servers, which reach the agent over a loopback bridge. */
  inProcess: Record<string, McpServer>;
  /** The integrations' own MCP servers. */
  integrations: Record<string, McpServerConfig>;
  /** Added to the profile's environment. */
  env: Record<string, string>;
}

/** Opens a session on an ACP agent CLI, in the mode in which it asks before every command and tool call. */
export async function openAcpSession(
  profile: AcpProfile,
  spec: AcpSessionSpec,
  host: SessionHost,
): Promise<HarnessSession> {
  const { cwd } = spec;
  let client: AcpClient | undefined;
  let bridge: McpBridge | undefined;
  try {
    bridge = await bridgeMcpServers(spec.inProcess);
    client = new AcpClient({
      name: profile.name,
      path: spec.path,
      args: profile.args(spec.home),
      env: { ...profile.env(), ...spec.env },
      cwd,
      log: host.log,
    });
    const can = await client.initialize();
    const mcpServers = acpMcpServers([...spec.servers, ...bridge.servers], spec.integrations);
    let opened: AcpSession | undefined;
    if (spec.resume !== undefined) {
      const method =
        can.sessionCapabilities?.resume !== undefined ? "session/resume" : "session/load";
      try {
        // What `session/load` replays arrives before its answer, so before `listen`: the host already has that history.
        opened = AcpSession.parse(
          await client.request(method, { sessionId: spec.resume, cwd, mcpServers }),
        );
      } catch (e) {
        if (!(e instanceof AcpError)) throw e;
        host.log(
          `[host] ${profile.name} refused to resume session ${spec.resume} (${e.message}); starting a new one`,
        );
      }
    }
    const resumed = opened !== undefined;
    opened ??= AcpSession.parse(
      await client.request("session/new", {
        cwd,
        mcpServers,
        _meta: profile.sessionMeta(spec.instructions),
      }),
    );
    const live = new LiveAcpSession(
      profile,
      client,
      bridge,
      resumed ? (spec.resume ?? "") : (opened.sessionId ?? ""),
      resumed,
      opened.configOptions,
      host,
    );
    await live.askAlways();
    await live.configure(spec);
    return live;
  } catch (e) {
    client?.close();
    void bridge?.close();
    throw e;
  }
}

class LiveAcpSession implements HarnessSession {
  private context: { tokens: number; max: number } | undefined;
  /** Whether a block of text is open, and the message it belongs to. */
  private block: { messageId: string | undefined } | undefined;

  constructor(
    profile: AcpProfile,
    private readonly client: AcpClient,
    private readonly bridge: McpBridge,
    readonly nativeId: string,
    readonly resumed: boolean,
    private config: AcpSession["configOptions"],
    host: SessionHost,
  ) {
    client.onUpdate((sessionId, u) => {
      if (sessionId !== nativeId) return;
      switch (u.sessionUpdate) {
        case "usage_update":
          this.context = { tokens: u.used, max: u.size };
          return;
        case "agent_message_chunk":
          if (!this.block || u.messageId !== this.block.messageId) {
            this.block = { messageId: u.messageId };
            host.emit({ type: "text_start" });
          }
          host.emit({ type: "delta", text: u.text });
          return;
        case "tool_call": {
          this.block = undefined;
          const { name, input } = profile.canonicalTool(u.call);
          host.emit({ type: "tool", name, input: JSON.stringify(input) });
        }
      }
    });
    client.onPermission(async (sessionId, call) => {
      if (sessionId !== nativeId) return "deny";
      return (await host.decide(profile.canonicalTool(call))).allow ? "allow" : "deny";
    });
  }

  private async set(configId: string, value: string) {
    this.config = AcpConfigResult.parse(
      await this.client.request("session/set_config_option", {
        sessionId: this.nativeId,
        configId,
        value,
      }),
    ).configOptions;
  }

  /** Puts the session in the mode that asks before a command or a tool call; an account's own default can be one that does not. */
  async askAlways() {
    const mode = optionOf(this.config, "mode");
    if (mode) await this.set(mode.id, "default");
  }

  async configure(o: { model: string; effort: string }) {
    const model = optionOf(this.config, "model");
    if (model && model.currentValue !== o.model) await this.set(model.id, o.model);
    const effort = optionOf(this.config, "thought_level");
    if (
      effort &&
      effort.currentValue !== o.effort &&
      effort.options.some((x) => x.value === o.effort)
    )
      await this.set(effort.id, o.effort);
  }

  async prompt(text: string): Promise<TurnEnd> {
    this.block = undefined;
    const r = AcpPromptResult.parse(
      await this.client.request("session/prompt", {
        sessionId: this.nativeId,
        prompt: [{ type: "text", text }],
      }),
    );
    const usage = r.usage
      ? {
          inputTokens: r.usage.inputTokens,
          outputTokens: r.usage.outputTokens,
          cacheReadTokens: r.usage.cachedReadTokens ?? 0,
          cacheCreationTokens: r.usage.cachedWriteTokens ?? 0,
          costUsd: null,
        }
      : null;
    return r.stopReason === "end_turn"
      ? { end: "done", usage }
      : { end: "failed", reason: `turn ended: ${r.stopReason}`, usage };
  }

  async contextUsage() {
    return this.context && this.context.max > 0 ? this.context : undefined;
  }

  close() {
    this.client.close();
    void this.bridge.close();
  }
}
