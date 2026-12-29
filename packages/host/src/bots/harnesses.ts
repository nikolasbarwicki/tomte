import { existsSync } from "node:fs";

import {
  getSessionInfo,
  getSessionMessages,
  type SessionMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { DEFAULT_EFFORT, DEFAULT_MODEL, type HarnessId } from "@tomte/contract/events";

import {
  HARNESSES,
  harnessHome,
  hostEndpoint,
  inProcess,
  fixStep,
  looksSignedOut,
  openMcpGateway,
  type HarnessAdapter,
  type HarnessSession,
  type McpGateway,
  type UpstreamStatus,
} from "../harness/index.ts";
import type { BotThread, ThreadEnv } from "./bot-thread.ts";
import { claudeBinding, type ClaudeSessionOptions } from "./claude-session.ts";
import {
  HarnessThread,
  type HarnessBinding,
  type HarnessThreadOptions,
  type SessionOpening,
  type SessionOptions,
  type ThreadHost,
} from "./harness-thread.ts";
import { readSessionLog, sessionLogFile, type SessionRecord } from "./session-log.ts";
import { reworded, type UsageMeter } from "./usage.ts";

export interface BotThreadOptions extends SessionOptions {
  /**
   * The bot's sessions folder, where a harness that keeps no history of its own logs each session; omitted for a session that is not
   * part of the bot's history, whose `nativeId` the caller keeps.
   */
  sessionsDir?: string;
  nativeId?: string | undefined;
  onText?: ((text: string) => void) | undefined;
  /** True when this session already has a transcript on disk; a harness the host logs for reads its log instead. */
  resume?: boolean;
  /** A new one when omitted. */
  sessionId?: string | undefined;
  model: string;
  effort: string;
  meter: UsageMeter;
  botId: string;
  onRateLimit?: ClaudeSessionOptions["onRateLimit"];
}

/** A bot session on Claude Code. */
export const openClaudeThread = (
  o: ClaudeSessionOptions &
    SessionOptions &
    Pick<HarnessThreadOptions, "nativeId" | "onText"> & { model?: string; effort?: string },
): BotThread =>
  new HarnessThread({
    model: DEFAULT_MODEL,
    effort: DEFAULT_EFFORT,
    ...o,
    harness: claudeBinding(o),
  });

/** What an integration's card records of how its server answered the gateway. */
const cardStatus = (name: string, s: UpstreamStatus) =>
  "error" in s
    ? // `reconcile` reads a lost grant from the status in the text, which a server's own message seldom has.
      {
        name,
        status: "failed",
        error: s.code === undefined ? s.error : `HTTP ${s.code}: ${s.error}`,
      }
    : {
        name,
        status: "connected",
        tools: s.tools.map((t) => ({
          name: t.name,
          description: t.description ?? "",
          annotations: {
            readOnly: t.annotations?.readOnlyHint === true,
            destructive: t.annotations?.destructiveHint !== false,
          },
        })),
      };

/** The gateway in front of every MCP server of a session: the leased endpoints, the in-process servers and the integrations. */
function sessionGateway(
  { lease, ownServers, integrations }: SessionOpening,
  host: ThreadHost,
): Promise<McpGateway> {
  const { googleServers = {}, mcpServers = {} } = integrations ?? {};
  return openMcpGateway({
    ...host,
    servers: {
      ...(integrations &&
        Object.fromEntries(
          Object.keys(mcpServers).map((name) => [name, () => integrations.connect(name)]),
        )),
      ...Object.fromEntries(
        Object.entries(googleServers).map(([name, s]) => [name, inProcess(s.instance)]),
      ),
      ...Object.fromEntries((lease?.servers ?? []).map((s) => [s.name, hostEndpoint(s)])),
      ...Object.fromEntries(
        Object.entries(ownServers).map(([name, s]) => [name, inProcess(s.instance)]),
      ),
    },
    status: (server, s) => {
      if (server in mcpServers) host.reconcile([cardStatus(server, s)]);
    },
  });
}

/** A session together with its gateway: a decision no call used ends with its turn. */
const behindGateway = (
  session: HarnessSession,
  gateway: McpGateway,
  turn: { runs: boolean },
): HarnessSession => ({
  nativeId: session.nativeId,
  resumed: session.resumed,
  get ended() {
    return session.ended;
  },
  prompt: async (text) => {
    turn.runs = true;
    try {
      return await session.prompt(text);
    } finally {
      turn.runs = false;
      gateway.forget();
    }
  },
  configure: (o) => session.configure(o),
  contextUsage: () => session.contextUsage(),
  close() {
    session.close();
    gateway.close();
  },
});

/** A harness behind an adapter; `path` is where its CLI is, undefined while it is not installed. */
export const adapterBinding = (
  adapter: HarnessAdapter,
  o: {
    cwd: string;
    home: string;
    path: () => string | undefined;
    /** Asks the harness again, after a turn that reads as a lost sign-in. */
    recheck?: () => void;
    /** Told of every turn that went through, which a harness known as signed out contradicts. */
    succeeded?: () => void;
  },
): HarnessBinding => {
  const installed = () => {
    const path = o.path();
    if (!path)
      throw new Error(`${adapter.name} is not installed. ${fixStep(adapter.name, "install it")}`);
    return path;
  };
  return {
    name: adapter.name,
    traits: adapter.traits,
    projectFiles: adapter.projectFiles,
    takesIntegrations: false,
    ready: async () => void installed(),
    async open(opening, host) {
      const turn = { runs: false };
      const gateway = await sessionGateway(opening, {
        ...host,
        // A CLI that goes on by itself between turns, as OpenCode does, would act where nobody sees it.
        decide: async (call) =>
          turn.runs ? host.decide(call) : { allow: false, message: "no turn is running" },
      });
      try {
        const { resume, model, effort, instructions, env, signal } = opening;
        const session = await adapter.open(
          {
            path: installed(),
            home: o.home,
            cwd: o.cwd,
            resume,
            model,
            effort,
            instructions,
            servers: gateway.servers,
            env,
            signal,
          },
          {
            emit: host.emit,
            log: host.log,
            async decide(call) {
              const d = await gateway.permit(call);
              if (!d.allow) host.denied(call, d.message);
              return d;
            },
          },
        );
        return behindGateway(session, gateway, turn);
      } catch (e) {
        gateway.close();
        throw e;
      }
    },
    failed(e) {
      if (!looksSignedOut(e.message)) return e;
      o.recheck?.();
      return reworded(e, `${e.message}. ${fixStep(adapter.name, "sign in")}`);
    },
    ...(o.succeeded && { succeeded: o.succeeded }),
  };
};

/** Claude Code runs on the Agent SDK, every other harness on its adapter. */
export const openHarnessThread = (
  harness: HarnessId,
  env: ThreadEnv,
  o: BotThreadOptions,
): BotThread =>
  harness === "claude"
    ? openClaudeThread({ ...o, claude: env.claude })
    : new HarnessThread({
        ...o,
        harness: adapterBinding(HARNESSES[harness], {
          cwd: o.cwd,
          home: harnessHome(env.dataRoot, harness),
          path: () => env.harnesses.path(harness),
          recheck: () => env.harnesses.recheck(harness),
          succeeded: () => {
            if (env.harnesses.state(harness) === "signed-out") env.harnesses.recheck(harness);
          },
        }),
        logFile: o.sessionsDir && o.sessionId && sessionLogFile(o.sessionsDir, o.sessionId),
        parkAfterMs: env.parkAfterMs,
      });

/** Whether the app wrote a user message, not the user: such a message carries another origin than `human` in the session file. The field is not in the SDK's type. */
function writtenByApp(m: SessionMessage): boolean {
  const { origin } = m as SessionMessage & { origin?: { kind?: string } };
  return origin !== undefined && origin.kind !== "human";
}

/** When Claude Code wrote a session message, in epoch milliseconds; the field is not in the SDK's type. */
function writtenAt(m: SessionMessage): number | undefined {
  const { timestamp } = m as SessionMessage & { timestamp?: unknown };
  const ms = typeof timestamp === "string" ? Date.parse(timestamp) : Number.NaN;
  return Number.isNaN(ms) ? undefined : ms;
}

async function claudeRecords(cwd: string, sessionId: string): Promise<SessionRecord[]> {
  const out: SessionRecord[] = [];
  for (const m of await getSessionMessages(sessionId, { dir: cwd })) {
    if (m.parent_tool_use_id) continue;
    const at = writtenAt(m);
    const sent = at === undefined ? {} : { at };
    const msg = m.message;
    const content = msg && typeof msg === "object" && "content" in msg ? msg.content : undefined;
    if (m.type === "user") {
      const texts =
        typeof content === "string"
          ? [content]
          : Array.isArray(content)
            ? content.flatMap((b) => (b.type === "text" ? [b.text] : []))
            : [];
      out.push({ kind: "user", texts, byApp: writtenByApp(m), ...sent });
    } else if (m.type === "assistant" && Array.isArray(content)) {
      for (const b of content) {
        if (b.type === "text") out.push({ kind: "text", text: b.text, ...sent });
        if (b.type === "tool_use")
          out.push({ kind: "tool", name: b.name, input: b.input, ...sent });
      }
    }
  }
  return out;
}

/** The records of a bot's session: its log when its harness keeps one, else Claude Code's session file. */
export async function sessionRecords(
  cwd: string,
  sessionsDir: string,
  sessionId: string,
): Promise<SessionRecord[]> {
  const log = sessionLogFile(sessionsDir, sessionId);
  return existsSync(log) ? readSessionLog(log) : claudeRecords(cwd, sessionId);
}

/**
 * Whether a bot's session has anything to resume and replay, whichever harness it ran on. `getSessionInfo` has no summary for a Claude session whose first
 * message is a host tag (<handoff>, <scheduled-routine>), so its messages decide then.
 */
export async function hasSession(cwd: string, sessionsDir: string, sessionId: string) {
  return (
    existsSync(sessionLogFile(sessionsDir, sessionId)) ||
    !!(await getSessionInfo(sessionId, { dir: cwd })) ||
    (await getSessionMessages(sessionId, { dir: cwd })).length > 0
  );
}
