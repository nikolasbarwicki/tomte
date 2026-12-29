import { randomUUID } from "node:crypto";
import { resolve } from "node:path";

import type { CanUseTool } from "@anthropic-ai/claude-agent-sdk";
import type { MemoryScope } from "@tomte/contract/events";

import {
  AcpClient,
  AcpConfigResult,
  AcpError,
  AcpPromptResult,
  AcpSession,
  acpMcpServers,
  bridgeMcpServers,
  optionOf,
  type AcpConfigOption,
  type AcpProfile,
  type HostServerLease,
  type McpBridge,
} from "../harness/index.ts";
import type { IntegrationsSource } from "../integrations/index.ts";
import { canonicalInput } from "../waits/index.ts";
import type { BotThread, TurnEvent, TurnResult } from "./bot-thread.ts";
import type { MemoryPaths } from "./memory.ts";
import {
  createCanUseTool,
  createHostMcpServer,
  systemPromptAppend,
  type HostDelegate,
} from "./session-kit.ts";
import {
  agentSessionOf,
  appendSessionRecord,
  sessionLogFile,
  startSessionLog,
} from "./session-log.ts";
import { TurnError, type TurnUsage } from "./usage.ts";

export interface AcpThreadOptions {
  profile: AcpProfile;
  /** Where the agent CLI is; undefined while it is not installed. Read whenever a session opens. */
  path: () => string | undefined;
  /** The harness's private configuration folder. */
  home: string;
  /** The profile's own when omitted. */
  parkQuestionsAfterMs?: number | undefined;
  cwd: string;
  /** Tomte's id of the session, a new one when omitted; the agent's own id is kept in the session's log. */
  sessionId?: string | undefined;
  /** The bot's sessions folder, where each session's log is kept. */
  sessionsDir: string;
  /** Asked for its session configuration whenever the agent starts, and for a decision on every integration tool call. */
  integrations?: IntegrationsSource;
  /** Leases the host servers for each live session; released when it closes. */
  hostServers?: () => HostServerLease;
  /** Extra environment variables for the agent, added to the profile's; read whenever it starts. */
  env?: () => Promise<Record<string, string>>;
  /** One of the harness catalog's model ids. */
  model: string;
  /** One of the model's efforts; ignored while the model has none. */
  effort: string;
  idleMs?: number;
  approveAll?: boolean;
  allows?: (tool: string) => boolean;
  delegate: HostDelegate;
  log?: (line: string) => void;
  persona?: () => string;
  memory: MemoryPaths;
  onMemory?: (scope: MemoryScope, text: string) => void;
}

type Live = {
  client: AcpClient;
  agentSessionId: string;
  config: AcpConfigOption[];
  bridge: McpBridge;
  lease?: HostServerLease | undefined;
  expiresAt?: number | undefined;
  abort: AbortController;
  context?: { used: number; size: number };
  /** Set once the session is in the mode that asks before every call. */
  asks: boolean;
};

type Turn = {
  onEvent: ((e: TurnEvent) => void) | undefined;
  text: string;
  messageId: string | undefined;
  open: boolean;
  lastBlock: string;
  toolsUsed: string[];
  /** The calls denied since the agent last said something, with why; what it is told when it ends the turn on them. */
  denied: string[];
};

/** How many times one turn goes on after a denial ended it; each needs another call to be denied, but a tool that is off is denied at once. */
const DENIAL_FOLLOW_UPS = 3;

/** What the agent is told after a denial ended its turn: the protocol has no field for the reason. */
const deniedText = (denied: string[]) =>
  [
    "<tool-denied>",
    "These tool calls were not allowed and did not run:",
    ...denied.map((d) => `- ${d}`),
    "Do not retry them and do not reach the same result another way. Go on without them, or tell the user what is blocked.",
    "</tool-denied>",
  ].join("\n");

const AUTH_FAILURE = /\bauth|sign.?in|log.?in|unauthenticated|credential/i;

/**
 * A bot session on an ACP agent CLI (Antigravity). Like `Thread`, it opens on the first `send` and closes when idle or when a
 * turn fails; reopening resumes the agent's own session. The host's in-process MCP servers reach the agent over a loopback
 * bridge, and every permission request goes through the same decisions a Claude bot's tool calls do.
 *
 * The agent cannot confine its shell or file reads, so a bot that must run isolated is refused.
 */
export class AcpThread implements BotThread {
  readonly sessionId: string;
  private live?: Live | undefined;
  private turn?: Turn | undefined;
  private idleTimer?: NodeJS.Timeout;
  private busy = false;
  private closedMidSend = false;
  private model: string;
  private effort: string;
  private readonly canUseTool: CanUseTool;
  private readonly log: (l: string) => void;
  private readonly logFile: string;

  constructor(private readonly o: AcpThreadOptions) {
    this.sessionId = o.sessionId ?? randomUUID();
    this.model = o.model;
    this.effort = o.effort;
    this.logFile = sessionLogFile(o.sessionsDir, this.sessionId);
    this.canUseTool = createCanUseTool({
      cwd: o.cwd,
      roots: [resolve(o.cwd)],
      integrations: o.integrations,
      approveAll: o.approveAll,
      allows: o.allows,
      delegate: o.delegate,
    });
    this.log = o.log ?? ((l) => console.error(l));
  }

  get isLive() {
    return !!this.live;
  }

  private async open(): Promise<Live> {
    const { profile } = this.o;
    const lease = this.o.hostServers?.();
    let client: AcpClient | undefined;
    let bridge: McpBridge | undefined;
    try {
      if (lease?.isolation)
        throw new Error(
          `${profile.name} cannot confine a bot's shell and file reads; this bot needs shell isolation`,
        );
      const path = this.o.path();
      if (!path) throw new Error(`${profile.name} is not installed. ${profile.connect}`);
      const session = await this.o.integrations?.session({
        confirmations: this.o.delegate.confirmations,
      });
      bridge = await bridgeMcpServers({
        ...Object.fromEntries(
          Object.entries(session?.googleServers ?? {}).map(([name, s]) => [name, s.instance]),
        ),
        host: createHostMcpServer({
          delegate: this.o.delegate,
          memory: this.o.memory,
          onMemory: this.o.onMemory,
          parkQuestionsAfterMs: this.o.parkQuestionsAfterMs ?? profile.parkQuestionsAfterMs,
          log: this.log,
        }).instance,
      });
      client = new AcpClient({
        name: profile.name,
        path,
        args: profile.args(this.o.home),
        env: { ...profile.env(), ...(await this.o.env?.()) },
        cwd: this.o.cwd,
        log: this.log,
      });
      const can = await client.initialize();
      const mcpServers = acpMcpServers(
        [...(lease?.servers ?? []), ...bridge.servers],
        session?.mcpServers,
      );
      const resumed = agentSessionOf(this.logFile);
      let agentSessionId = "";
      let opened: AcpSession | undefined;
      if (resumed !== undefined) {
        const method =
          can.sessionCapabilities?.resume !== undefined ? "session/resume" : "session/load";
        try {
          // What `session/load` replays arrives before its answer, so before `listen`: the host already has that history.
          opened = AcpSession.parse(
            await client.request(method, { sessionId: resumed, cwd: this.o.cwd, mcpServers }),
          );
          agentSessionId = resumed;
        } catch (e) {
          if (!(e instanceof AcpError)) throw e;
          this.log(
            `[host] ${profile.name} refused to resume session ${resumed} (${e.message}); starting a new one`,
          );
        }
      }
      if (!opened) {
        opened = AcpSession.parse(
          await client.request("session/new", {
            cwd: this.o.cwd,
            mcpServers,
            _meta: profile.sessionMeta(
              systemPromptAppend({
                leaseInstructions: lease?.instructions,
                integrationInstructions: session?.instructions,
                persona: this.o.persona?.(),
                memory: this.o.memory,
              }),
            ),
          }),
        );
        agentSessionId = opened.sessionId ?? "";
        startSessionLog(this.logFile, agentSessionId);
      }
      const live: Live = {
        client,
        agentSessionId,
        config: opened.configOptions,
        bridge,
        lease,
        expiresAt: session?.expiresAt,
        abort: new AbortController(),
        asks: false,
      };
      this.listen(live);
      await this.configure(live);
      this.live = live;
      this.log(
        `[host] ${profile.name} session opened (${agentSessionId === resumed ? "resume" : "new"}) session=${this.sessionId} agent=${agentSessionId}`,
      );
      return live;
    } catch (e) {
      client?.close();
      void bridge?.close();
      lease?.release();
      throw e;
    }
  }

  private listen(live: Live) {
    const { client } = live;
    client.onUpdate((sessionId, u) => {
      if (sessionId !== live.agentSessionId) return;
      if (u.sessionUpdate === "usage_update") {
        live.context = { used: u.used, size: u.size };
        return;
      }
      const t = this.turn;
      if (!t) return;
      if (u.sessionUpdate === "agent_message_chunk") {
        if (!t.open || u.messageId !== t.messageId) {
          this.endText(t);
          t.open = true;
          t.messageId = u.messageId;
          t.onEvent?.({ type: "text_start" });
        }
        t.text += u.text;
        t.denied = [];
        t.onEvent?.({ type: "delta", text: u.text });
        return;
      }
      this.endText(t);
      const { name, input } = this.o.profile.canonicalTool(u.call);
      t.toolsUsed.push(name);
      t.onEvent?.({ type: "tool", name, input: JSON.stringify(input) });
      appendSessionRecord(this.logFile, { kind: "tool", name, input, at: Date.now() });
    });
    client.onPermission(async (sessionId, call) => {
      if (sessionId !== live.agentSessionId) return "deny";
      const { name, input } = this.o.profile.canonicalTool(call);
      const denied = (reason: string) => {
        this.turn?.denied.push(`${name}: ${reason}`);
        return "deny" as const;
      };
      const r = await this.canUseTool(name, input, {
        signal: live.abort.signal,
        toolUseID: call.toolCallId,
        requestId: call.toolCallId,
      });
      if (!r) return "deny";
      if (r.behavior === "deny") return denied(r.message);
      // What the owner approves is what runs: the agent runs its own input, so an approval of another one is refused.
      if (r.updatedInput && canonicalInput(r.updatedInput) !== canonicalInput(input)) {
        this.log(
          `[host] ${name} approved with a changed input, which ${this.o.profile.name} cannot run; denied`,
        );
        return denied("approved with a changed input, which this agent cannot run");
      }
      return "allow";
    });
  }

  private endText(t: Turn) {
    t.open = false;
    if (!t.text) return;
    t.lastBlock = t.text;
    appendSessionRecord(this.logFile, { kind: "text", text: t.text, at: Date.now() });
    t.text = "";
  }

  private async configure(live: Live) {
    const set = async (configId: string, value: string) => {
      live.config = AcpConfigResult.parse(
        await live.client.request("session/set_config_option", {
          sessionId: live.agentSessionId,
          configId,
          value,
        }),
      ).configOptions;
    };
    // The agent asks before a command or a tool call only in this mode, and an account's own default can be one that does not.
    const mode = optionOf(live.config, "mode");
    if (mode && !live.asks) await set(mode.id, "default");
    live.asks = true;
    const model = optionOf(live.config, "model");
    if (model && model.currentValue !== this.model) await set(model.id, this.model);
    const effort = optionOf(live.config, "thought_level");
    if (
      effort &&
      effort.currentValue !== this.effort &&
      effort.options.some((o) => o.value === this.effort)
    )
      await set(effort.id, this.effort);
  }

  async send(text: string, onEvent?: (e: TurnEvent) => void): Promise<TurnResult> {
    if (this.busy) throw new Error("a turn is already running on this thread");
    this.busy = true;
    this.closedMidSend = false;
    clearTimeout(this.idleTimer);
    try {
      if (this.live?.expiresAt !== undefined && Date.now() >= this.live.expiresAt) {
        this.close("integration token expiring");
        this.closedMidSend = false;
      }
      const live = this.live ?? (await this.open());
      if (this.closedMidSend) throw new Error("thread closed while opening");
      appendSessionRecord(this.logFile, {
        kind: "user",
        texts: [text],
        at: Date.now(),
        byApp: false,
      });
      const turn: Turn = {
        onEvent,
        text: "",
        messageId: undefined,
        open: false,
        lastBlock: "",
        toolsUsed: [],
        denied: [],
      };
      this.turn = turn;
      let usage = await this.prompt(live, turn, text, null);
      // An unattended run parks on a denial instead: the owner's answer is its next message.
      for (
        let i = 0;
        i < DENIAL_FOLLOW_UPS && turn.denied.length > 0 && this.o.delegate.attended?.() !== false;
        i++
      ) {
        const denied = turn.denied.splice(0);
        usage = await this.prompt(live, turn, deniedText(denied), usage);
      }
      return { text: turn.lastBlock, toolsUsed: turn.toolsUsed, usage };
    } catch (e) {
      this.close();
      const message = (e as Error).message;
      if (AUTH_FAILURE.test(message) && !message.includes(this.o.profile.connect))
        throw new Error(`${message}. ${this.o.profile.connect}`);
      throw e;
    } finally {
      this.turn = undefined;
      this.busy = false;
      if (this.live && this.o.idleMs)
        this.idleTimer = setTimeout(() => this.close("idle"), this.o.idleMs).unref();
    }
  }

  /** One `session/prompt`; resolves with `before` and what it used itself, and rejects unless the agent ended the turn normally. */
  private async prompt(live: Live, turn: Turn, text: string, before: TurnUsage | null) {
    const r = AcpPromptResult.parse(
      await live.client.request("session/prompt", {
        sessionId: live.agentSessionId,
        prompt: [{ type: "text", text }],
      }),
    );
    this.endText(turn);
    const usage: TurnUsage | null = r.usage
      ? {
          inputTokens: (before?.inputTokens ?? 0) + r.usage.inputTokens,
          outputTokens: (before?.outputTokens ?? 0) + r.usage.outputTokens,
          cacheReadTokens: (before?.cacheReadTokens ?? 0) + (r.usage.cachedReadTokens ?? 0),
          cacheCreationTokens:
            (before?.cacheCreationTokens ?? 0) + (r.usage.cachedWriteTokens ?? 0),
          costUsd: 0,
        }
      : before;
    if (r.stopReason !== "end_turn") throw new TurnError(`turn ended: ${r.stopReason}`, usage);
    return usage;
  }

  async setModel(model: string) {
    this.model = model;
    if (this.live) await this.configure(this.live);
  }

  async setEffort(effort: string) {
    this.effort = effort;
    if (this.live) await this.configure(this.live);
  }

  async contextUsage() {
    const c = this.live?.context;
    if (!c || c.size === 0) return undefined;
    return { tokens: c.used, max: c.size, percentage: Math.round((c.used / c.size) * 100) };
  }

  close(reason = "close") {
    clearTimeout(this.idleTimer);
    if (this.busy) this.closedMidSend = true;
    const live = this.live;
    if (!live) return;
    this.live = undefined;
    live.abort.abort();
    live.client.close();
    void live.bridge.close();
    live.lease?.release();
    this.log(
      `[host] ${this.o.profile.name} session closed (${reason}); next send resumes session=${this.sessionId}`,
    );
  }
}
