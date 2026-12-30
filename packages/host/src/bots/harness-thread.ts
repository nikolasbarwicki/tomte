import { randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";

import type { McpSdkServerConfigWithInstance } from "@anthropic-ai/claude-agent-sdk";
import type { MemoryScope } from "@tomte/contract/events";

import {
  addUsage,
  type CallDecision,
  type HarnessSession,
  type HarnessTraits,
  type HostServerLease,
  type McpGatewayOptions,
  type SessionEvent,
  type SessionHost,
  type ToolCall,
  type TurnEvent,
  type TurnUsage,
  projectFile,
} from "../harness/index.ts";
import type { IntegrationsSource } from "../integrations/index.ts";
import type { BotThread, TurnResult } from "./bot-thread.ts";
import type { MemoryPaths } from "./memory.ts";
import {
  createHostMcpServer,
  createToolRules,
  isHostTool,
  systemPromptAppend,
  type HostDelegate,
  type PromptParts,
} from "./session-kit.ts";
import {
  agentSessionOf,
  appendSessionRecord,
  startSessionLog,
  type SessionRecord,
} from "./session-log.ts";
import { skillsPrompt } from "./skills-prompt.ts";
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
  /** The session's in-process MCP servers, by name: `host`, and the one its role brings. */
  ownServers: Record<string, McpSdkServerConfigWithInstance>;
  /** `SessionRole.builtins` and `SessionRole.thinks`. */
  builtins: readonly string[] | undefined;
  thinks: boolean;
  integrations: IntegrationSession | undefined;
  lease: HostServerLease | undefined;
  env: Record<string, string>;
  /** Aborts when the thread closes, or has waited too long, before the session is open. */
  signal: AbortSignal;
}

/** What a binding gets of the thread: the host's side of a session, and what its MCP gateway needs besides. */
export type ThreadHost = SessionHost &
  Pick<McpGatewayOptions, "offers" | "deadlineMs"> & {
    /** The agent itself was told that a call may not run, which its protocol gives no reason for. */
    denied: (call: ToolCall, message: string) => void;
    /** Records how an integration's server answered, for its card. */
    reconcile: IntegrationsSource["reconcile"];
  };

/** How `HarnessThread` runs on one harness. */
export interface HarnessBinding {
  /** The harness's name, as the log and errors say it. */
  name: string;
  traits: HarnessTraits;
  /** `HarnessInfo.projectFiles`. */
  projectFiles?: readonly string[] | undefined;
  /**
   * Whether the harness loads the integrations' skill plugins and connects to their servers itself, as Claude Code does. It then holds
   * their tokens, so its session is reopened before one expires. For any other the host does both.
   */
  takesIntegrations: boolean;
  /** Rejects when the harness cannot start now, such as signed out; runs before anything is leased. */
  ready(): Promise<void>;
  open(o: SessionOpening, host: ThreadHost): Promise<HarnessSession>;
  /** Sees the failure of a turn or an open and returns what the user is told. */
  failed(e: Error): Error;
  /** Told of every turn that went through. */
  succeeded?(): void;
}

/** What makes a session something else than a bot's chat: the front of a background-tasks chat, or one of its tasks. */
export interface SessionRole {
  /** Its system prompt, in place of a chat's. */
  prompt(parts: PromptParts): string;
  /** The `loop` MCP server with the tools of the role, made anew for each open session. */
  server(): McpSdkServerConfigWithInstance;
  /** Whether it may ask the user a question, and keep the bot's memory. */
  asks: boolean;
  remembers: boolean;
  /**
   * The harness's built-in tools it has, on Claude Code. No other harness can be told, so there the rules decide alone. Every one when
   * omitted.
   */
  builtins?: readonly string[] | undefined;
  /** False for a session that must answer at once, for a harness that can be told. */
  thinks: boolean;
  rules: Pick<Parameters<typeof createToolRules>[0], "only" | "free" | "confined">;
}

/** What a bot session needs, whatever its harness. */
export interface SessionOptions {
  /** Omitted for a chat. */
  role?: SessionRole | undefined;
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
  /** The harness's own id of the session to resume, for one without a `logFile` whose id the caller keeps. */
  nativeId?: string | undefined;
  /** Given each block of the agent's text once it is whole. */
  onText?: ((text: string) => void) | undefined;
  /** How long an MCP call may wait for the owner before what it asks is parked; a little under the harness's own limit when omitted. */
  parkAfterMs?: number | undefined;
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

/** How long a session may take to open; a harness that has not by then is stuck. */
const OPEN_MS = 120_000;

/** How long before the harness gives up on a call what it asks the owner is parked, so that the reply still reaches it. */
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
  nativeId: string | undefined;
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
  /** Set when `close()` lands while `send()` is still opening the session. */
  private closedMidSend = false;
  /** Ends the session that is opening. */
  private opening: AbortController | undefined;
  private model: string;
  private effort: string;
  private readonly rules: (call: ToolCall) => Promise<CallDecision>;
  private readonly log: (l: string) => void;
  private readonly host: ThreadHost;
  /** The folders of the integrations' skills, for a harness that reads them as files. */
  private skillDirs: string[] = [];

  constructor(private readonly o: HarnessThreadOptions) {
    this.sessionId = o.sessionId ?? randomUUID();
    this.nativeId =
      o.nativeId ??
      (o.logFile !== undefined ? agentSessionOf(o.logFile) : o.resume ? this.sessionId : undefined);
    this.model = o.model;
    this.effort = o.effort;
    const own = o.role && "mcp__loop__";
    this.rules = createToolRules({
      ...o.role?.rules,
      own,
      cwd: o.cwd,
      roots: [o.cwd, ...(o.additionalDirectories ?? [])].map((d) => resolve(d)),
      readable: () => this.skillDirs,
      guarded: o.harness.projectFiles?.map((f) => dirname(f)),
      integrations: o.integrations,
      approveAll: o.approveAll,
      allows: o.allows,
      delegate: o.delegate,
    });
    this.log = o.log ?? ((l) => console.error(l));
    const { mcpCallLimitMs } = o.harness.traits;
    this.host = {
      emit: (e) => this.show(e),
      decide: this.rules,
      denied: (call, message) => this.turn?.denied.push(`${call.name}: ${message}`),
      offers: (tool) =>
        isHostTool(tool) ||
        (own !== undefined && tool.startsWith(own)) ||
        o.integrations?.decide(tool) !== "deny",
      deadlineMs:
        mcpCallLimitMs === null ? undefined : (o.parkAfterMs ?? mcpCallLimitMs - PARK_MARGIN_MS),
      reconcile: (statuses) => o.integrations?.reconcile(statuses),
      log: this.log,
    };
  }

  get isLive() {
    return !!this.live;
  }

  private async open(onEvent: ((e: TurnEvent) => void) | undefined) {
    const { harness, delegate, role, memory } = this.o;
    const { traits } = harness;
    await harness.ready();
    const integrations = await this.o.integrations?.session({
      confirmations: delegate.confirmations,
    });
    const skills = harness.takesIntegrations ? [] : (integrations?.skills ?? []);
    this.skillDirs = skills.map((s) => s.path);
    const lease = this.o.hostServers?.();
    let session: HarnessSession | undefined;
    const resume = this.nativeId;
    const opening = new AbortController();
    opening.signal.addEventListener("abort", () => session?.close());
    const late = setTimeout(
      () => opening.abort(new Error(`${harness.name} did not start within ${OPEN_MS / 1000} s`)),
      OPEN_MS,
    );
    try {
      if (lease?.isolation && !traits.confinesShell)
        throw new Error(
          `${harness.name} cannot confine a bot's shell and file reads; this bot needs shell isolation. Run it on Claude, or switch its web browser off if that is on`,
        );
      if (this.closedMidSend) opening.abort(new Error("thread closed while opening"));
      this.opening = opening;
      const promptOf = role ? role.prompt.bind(role) : systemPromptAppend;
      session = await harness.open(
        {
          resume,
          sessionId: this.sessionId,
          model: this.model,
          effort: this.effort,
          instructions: promptOf({
            leaseInstructions: lease?.instructions,
            integrationInstructions: integrations?.instructions,
            skills: skillsPrompt(skills),
            persona: this.o.persona?.(),
            memory,
            shell: lease?.isolation?.shell !== "disabled",
          }),
          ownServers: {
            // The MCP SDK answers no tool list for a server without tools.
            ...((!role || role.asks || role.remembers) && {
              host: createHostMcpServer({
                delegate: role && !role.asks ? undefined : delegate,
                memory: role && !role.remembers ? undefined : memory,
                onMemory: this.o.onMemory,
                log: this.log,
              }),
            }),
            ...(role && { loop: role.server() }),
          },
          builtins: role?.builtins,
          thinks: role?.thinks !== false,
          integrations,
          lease,
          env: (await this.o.env?.()) ?? {},
          signal: opening.signal,
        },
        this.host,
      );
      this.nativeId = session.nativeId;
      if (this.o.logFile !== undefined && !session.resumed)
        startSessionLog(this.o.logFile, session.nativeId);
      // Said here: from now on the new session is the one resumed, also when this turn fails.
      if (resume !== undefined && !session.resumed)
        onEvent?.({
          type: "info",
          text: `${harness.name} could not resume its earlier session, so the bot starts without the conversation so far.`,
        });
      // A model or effort picked while the harness was starting.
      await session.configure({ model: this.model, effort: this.effort });
      this.live = {
        session,
        expiresAt: harness.takesIntegrations ? integrations?.expiresAt : undefined,
        lease,
      };
      this.log(
        `[host] ${harness.name} query opened (${session.resumed ? "resume" : "new"}) session=${this.sessionId}${session.nativeId === this.sessionId ? "" : ` native=${session.nativeId}`}`,
      );
    } catch (e) {
      session?.close();
      lease?.release();
      // The harness only says that it was ended.
      throw opening.signal.aborted ? opening.signal.reason : e;
    } finally {
      clearTimeout(late);
      this.opening = undefined;
    }
  }

  private record(r: SessionRecord) {
    if (this.o.logFile !== undefined) appendSessionRecord(this.o.logFile, r);
  }

  private endText(t: Turn) {
    if (!t.text) return;
    t.lastBlock = t.text;
    this.record({ kind: "text", text: t.text, at: Date.now() });
    this.o.onText?.(t.text);
    t.text = "";
  }

  private show(e: SessionEvent) {
    const t = this.turn;
    if (!t) return;
    switch (e.type) {
      case "text_end":
        this.endText(t);
        return;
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
      if (this.live?.session.ended) {
        this.close("its CLI ended");
        this.closedMidSend = false;
      }
      const { name, projectFiles = [] } = this.o.harness;
      const file = projectFile(this.o.cwd, projectFiles);
      if (file !== undefined)
        throw new Error(
          `${name} would run what ${file} names without asking you, so Tomte does not start a turn there. Move or delete it, or use another harness for this bot.`,
        );
      if (!this.live) await this.open(onEvent);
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
      this.o.harness.succeeded?.();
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
    this.opening?.abort(new Error("thread closed while opening"));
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
