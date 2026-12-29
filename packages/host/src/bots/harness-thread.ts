import { randomUUID } from "node:crypto";
import { resolve } from "node:path";

import type { McpSdkServerConfigWithInstance } from "@anthropic-ai/claude-agent-sdk";
import type { MemoryScope } from "@tomte/contract/events";

import {
  addUsage,
  type CallDecision,
  type HarnessSession,
  type HarnessTraits,
  type HostServerLease,
  type SessionHost,
  type ToolCall,
  type TurnEvent,
  type TurnUsage,
} from "../harness/index.ts";
import type { IntegrationsSource } from "../integrations/index.ts";
import { canonicalInput } from "../waits/index.ts";
import type { BotThread, TurnResult } from "./bot-thread.ts";
import type { MemoryPaths } from "./memory.ts";
import {
  createHostMcpServer,
  createToolRules,
  systemPromptAppend,
  type HostDelegate,
} from "./session-kit.ts";
import {
  agentSessionOf,
  appendSessionRecord,
  startSessionLog,
  type SessionRecord,
} from "./session-log.ts";
import { TurnError } from "./usage.ts";

type IntegrationSession = Awaited<ReturnType<IntegrationsSource["session"]>>;

/** What a harness gets to open one session. */
export interface SessionOpening {
  /** The harness's own id of the session to resume; undefined for a new one. */
  resume: string | undefined;
  /** Tomte's id of the session, for a harness that lets the host name a new one. */
  sessionId: string;
  model: string;
  effort: string;
  /** Appended to the harness's system prompt. */
  instructions: string;
  /** The in-process `host` MCP server. */
  hostServer: McpSdkServerConfigWithInstance;
  integrations: IntegrationSession | undefined;
  lease: HostServerLease | undefined;
  env: Record<string, string>;
}

/** How `HarnessThread` runs on one harness. */
export interface HarnessBinding {
  /** The harness's name, as the log and errors say it. */
  name: string;
  traits: HarnessTraits;
  /** Rejects when the harness cannot start now, such as signed out; runs before anything is leased. */
  ready(): Promise<void>;
  open(o: SessionOpening, host: SessionHost): Promise<HarnessSession>;
  /** Sees the failure of a turn or an open and returns what the user is told. */
  failed(e: Error): Error;
}

/** What a bot session needs, whatever its harness. */
export interface SessionOptions {
  cwd: string;
  /** Tomte's id of the session, a new one when omitted. */
  sessionId?: string | undefined;
  /** Folders besides `cwd` the bot may read and write without asking. */
  additionalDirectories?: string[] | undefined;
  /** Asked for its session configuration whenever a session opens, and for a decision on every integration tool call. */
  integrations?: IntegrationsSource | undefined;
  /** Leases the host servers (such as the browser endpoint) for each live session; released when it closes. */
  hostServers?: (() => HostServerLease) | undefined;
  /** Extra environment variables for the agent CLI; read whenever a session opens. */
  env?: (() => Promise<Record<string, string>>) | undefined;
  idleMs?: number | undefined;
  /** Run every tool without asking the delegate. */
  approveAll?: boolean | undefined;
  /** Whether the owner always allows the bot this tool. A rule skips the approval card, never a tool switched off in Integrations. */
  allows?: ((tool: string) => boolean) | undefined;
  delegate: HostDelegate;
  log?: ((line: string) => void) | undefined;
  /** Who this thread is; appended to the system prompt. Called whenever a session opens, so a rename or new instructions reach a reopened session. */
  persona?: (() => string) | undefined;
  memory: MemoryPaths;
  /** Called with a scope's full memory file after the agent changes it. */
  onMemory?: ((scope: MemoryScope, text: string) => void) | undefined;
}

export interface HarnessThreadOptions extends SessionOptions {
  harness: HarnessBinding;
  /** One of the harness catalog's model ids. */
  model: string;
  /** One of the model's efforts; ignored while the model has none. */
  effort: string;
  /** The log the host keeps of the session, for a harness that hands no history back. */
  logFile?: string | undefined;
  /** For a harness without a `logFile`: true when this session id already has a transcript on disk. */
  resume?: boolean | undefined;
  /** How long a question holds its tool call open before it is parked; a little under the harness's own limit when omitted. */
  parkQuestionsAfterMs?: number | undefined;
}

type Turn = {
  onEvent: ((e: TurnEvent) => void) | undefined;
  /** The block of text being shown. */
  text: string;
  lastBlock: string;
  toolsUsed: string[];
  /** The calls denied since the agent last said something, with why; what it is told when it ends the turn on them. */
  denied: string[];
};

/** How many times one turn goes on after a denial ended it; each needs another call to be denied, but a tool that is off is denied at once. */
const DENIAL_FOLLOW_UPS = 3;

/** How long before the harness gives up on a call a question is parked, so that the reply still reaches it. */
const PARK_MARGIN_MS = 10_000;

/** What the agent is told after a denial ended its turn, for a harness whose protocol has no field for the reason. */
const deniedText = (denied: string[]) =>
  [
    "<tool-denied>",
    "These tool calls were not allowed and did not run:",
    ...denied.map((d) => `- ${d}`),
    "Do not retry them and do not reach the same result another way. Go on without them, or tell the user what is blocked.",
    "</tool-denied>",
  ].join("\n");

/** The bot's turns on one harness; see `BotThread`. The harness's own session is a `HarnessSession`, opened by the binding. */
export class HarnessThread implements BotThread {
  readonly sessionId: string;
  /** The harness's own id of the session once it exists. */
  private nativeId: string | undefined;
  private live?:
    | {
        session: HarnessSession;
        expiresAt: number | undefined;
        lease: HostServerLease | undefined;
      }
    | undefined;
  private turn?: Turn | undefined;
  private idleTimer?: NodeJS.Timeout;
  private busy = false;
  /** Set when `close()` lands while `send()` is still opening the session, which `close()` alone cannot reach. */
  private closedMidSend = false;
  private model: string;
  private effort: string;
  private readonly rules: (call: ToolCall) => Promise<CallDecision>;
  private readonly log: (l: string) => void;
  private readonly host: SessionHost;

  constructor(private readonly o: HarnessThreadOptions) {
    this.sessionId = o.sessionId ?? randomUUID();
    this.nativeId =
      o.logFile !== undefined ? agentSessionOf(o.logFile) : o.resume ? this.sessionId : undefined;
    this.model = o.model;
    this.effort = o.effort;
    this.rules = createToolRules({
      cwd: o.cwd,
      roots: [o.cwd, ...(o.additionalDirectories ?? [])].map((d) => resolve(d)),
      integrations: o.integrations,
      approveAll: o.approveAll,
      allows: o.allows,
      delegate: o.delegate,
    });
    this.log = o.log ?? ((l) => console.error(l));
    this.host = {
      emit: (e) => this.show(e),
      decide: (call) => this.decide(call),
      log: this.log,
    };
  }

  get isLive() {
    return !!this.live;
  }

  private async open() {
    const { harness, delegate } = this.o;
    const { traits } = harness;
    await harness.ready();
    const integrations = await this.o.integrations?.session({
      confirmations: delegate.confirmations,
    });
    const lease = this.o.hostServers?.();
    let session: HarnessSession | undefined;
    try {
      if (lease?.isolation && !traits.confinesShell)
        throw new Error(
          `${harness.name} cannot confine a bot's shell and file reads; this bot needs shell isolation`,
        );
      session = await harness.open(
        {
          resume: this.nativeId,
          sessionId: this.sessionId,
          model: this.model,
          effort: this.effort,
          instructions: systemPromptAppend({
            leaseInstructions: lease?.instructions,
            integrationInstructions: integrations?.instructions,
            persona: this.o.persona?.(),
            memory: this.o.memory,
          }),
          hostServer: createHostMcpServer({
            delegate,
            memory: this.o.memory,
            onMemory: this.o.onMemory,
            parkQuestionsAfterMs:
              traits.mcpCallLimitMs === null
                ? undefined
                : (this.o.parkQuestionsAfterMs ?? traits.mcpCallLimitMs - PARK_MARGIN_MS),
            log: this.log,
          }),
          integrations,
          lease,
          env: (await this.o.env?.()) ?? {},
        },
        this.host,
      );
      this.nativeId = session.nativeId;
      if (this.o.logFile !== undefined && !session.resumed)
        startSessionLog(this.o.logFile, session.nativeId);
      // A model or effort picked while the harness was starting.
      await session.configure({ model: this.model, effort: this.effort });
      this.live = { session, expiresAt: integrations?.expiresAt, lease };
      this.log(
        `[host] ${harness.name} query opened (${session.resumed ? "resume" : "new"}) session=${this.sessionId}${session.nativeId === this.sessionId ? "" : ` native=${session.nativeId}`}`,
      );
    } catch (e) {
      session?.close();
      lease?.release();
      throw e;
    }
  }

  private record(r: SessionRecord) {
    if (this.o.logFile !== undefined) appendSessionRecord(this.o.logFile, r);
  }

  private endText(t: Turn) {
    if (!t.text) return;
    t.lastBlock = t.text;
    this.record({ kind: "text", text: t.text, at: Date.now() });
    t.text = "";
  }

  private show(e: TurnEvent) {
    const t = this.turn;
    if (!t) return;
    switch (e.type) {
      case "text_start":
        this.endText(t);
        break;
      case "delta":
        t.text += e.text;
        t.denied = [];
        break;
      case "tool":
        this.endText(t);
        t.toolsUsed.push(e.name);
        if (this.o.logFile !== undefined)
          this.record({ kind: "tool", name: e.name, input: JSON.parse(e.input), at: Date.now() });
        break;
    }
    t.onEvent?.(e);
  }

  private async decide(call: ToolCall): Promise<CallDecision> {
    let d = await this.rules(call);
    // What the owner approves is what runs: where the agent runs its own input, an approval of another one is refused.
    if (
      d.allow &&
      !this.o.harness.traits.changesInput &&
      canonicalInput(d.input) !== canonicalInput(call.input)
    ) {
      this.log(
        `[host] ${call.name} approved with a changed input, which ${this.o.harness.name} cannot run; denied`,
      );
      d = {
        allow: false,
        message: "approved with a changed input, which this agent cannot run",
      };
    }
    if (!d.allow) this.turn?.denied.push(`${call.name}: ${d.message}`);
    return d;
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
      if (!this.live) await this.open();
      const live = this.live;
      if (this.closedMidSend || !live) throw new Error("thread closed while opening");
      this.record({ kind: "user", texts: [text], at: Date.now(), byApp: false });
      const turn: Turn = { onEvent, text: "", lastBlock: "", toolsUsed: [], denied: [] };
      this.turn = turn;
      let end = await this.prompt(live.session, turn, text, null);
      // An unattended run parks on a denial instead: the owner's answer is its next message.
      if (this.o.harness.traits.denial === "ends-turn" && this.o.delegate.attended?.() !== false)
        for (let i = 0; i < DENIAL_FOLLOW_UPS && turn.denied.length > 0; i++)
          end = await this.prompt(live.session, turn, deniedText(turn.denied.splice(0)), end.usage);
      return { text: end.text ?? turn.lastBlock, toolsUsed: turn.toolsUsed, usage: end.usage };
    } catch (e) {
      this.close();
      throw this.o.harness.failed(e as Error);
    } finally {
      this.turn = undefined;
      this.busy = false;
      if (this.live && this.o.idleMs)
        this.idleTimer = setTimeout(() => this.close("idle"), this.o.idleMs).unref();
    }
  }

  /** One prompt; resolves with its end and the usage of `before` and itself, and rejects when the turn failed. */
  private async prompt(
    session: HarnessSession,
    turn: Turn,
    text: string,
    before: TurnUsage | null,
  ) {
    const end = await session.prompt(text);
    this.endText(turn);
    const usage = addUsage(before, end.usage);
    if (end.end === "failed") throw new TurnError(end.reason, usage);
    return { text: end.text, usage };
  }

  async setModel(model: string) {
    this.model = model;
    await this.configure();
  }

  async setEffort(effort: string) {
    this.effort = effort;
    await this.configure();
  }

  private async configure() {
    await this.live?.session.configure({ model: this.model, effort: this.effort });
  }

  async contextUsage() {
    const u = await this.live?.session.contextUsage();
    return u && { percentage: Math.round((u.tokens / u.max) * 100), ...u };
  }

  close(reason = "close") {
    clearTimeout(this.idleTimer);
    if (this.busy) this.closedMidSend = true;
    const live = this.live;
    if (!live) return;
    this.live = undefined;
    live.session.close();
    live.lease?.release();
    this.log(
      `[host] ${this.o.harness.name} query closed (${reason}); next send resumes session=${this.sessionId}`,
    );
  }
}
