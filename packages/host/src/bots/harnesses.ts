import { existsSync } from "node:fs";

import {
  getSessionInfo,
  getSessionMessages,
  type SessionMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { DEFAULT_EFFORT, DEFAULT_MODEL, type HarnessId } from "@tomte/contract/events";

import {
  antigravityProfile,
  harnessHome,
  openAcpSession,
  type AcpProfile,
} from "../harness/index.ts";
import type { BotThread, ThreadEnv } from "./bot-thread.ts";
import { claudeBinding, type ClaudeSessionOptions } from "./claude-session.ts";
import { HarnessThread, type HarnessBinding, type SessionOptions } from "./harness-thread.ts";
import { readSessionLog, sessionLogFile, type SessionRecord } from "./session-log.ts";
import type { UsageMeter } from "./usage.ts";

export interface BotThreadOptions extends SessionOptions {
  /** The bot's sessions folder, where a harness that keeps no history of its own logs each session. */
  sessionsDir: string;
  /** True when this session already has a transcript on disk; a harness the host logs for reads its log instead. */
  resume?: boolean;
  sessionId: string;
  model: string;
  effort: string;
  meter: UsageMeter;
  botId: string;
}

/** A bot session on Claude Code. */
export const openClaudeThread = (
  o: ClaudeSessionOptions & SessionOptions & { model?: string; effort?: string },
): BotThread =>
  new HarnessThread({
    model: DEFAULT_MODEL,
    effort: DEFAULT_EFFORT,
    ...o,
    harness: claudeBinding(o),
  });

const AUTH_FAILURE = /\bauth|sign.?in|log.?in|unauthenticated|credential/i;

/** An ACP agent CLI; `path` is where it is, undefined while it is not installed. */
const acpBinding = (
  profile: AcpProfile,
  o: { cwd: string; home: string; path: () => string | undefined },
): HarnessBinding => {
  const installed = () => {
    const path = o.path();
    if (!path) throw new Error(`${profile.name} is not installed. ${profile.connect}`);
    return path;
  };
  return {
    name: profile.name,
    traits: profile.traits,
    ready: async () => void installed(),
    open: ({ hostServer, integrations, lease, ...opening }, host) =>
      openAcpSession(
        profile,
        {
          ...opening,
          path: installed(),
          home: o.home,
          cwd: o.cwd,
          servers: lease?.servers ?? [],
          inProcess: {
            ...Object.fromEntries(
              Object.entries(integrations?.googleServers ?? {}).map(([name, s]) => [
                name,
                s.instance,
              ]),
            ),
            host: hostServer.instance,
          },
          integrations: integrations?.mcpServers ?? {},
        },
        host,
      ),
    failed: (e) =>
      AUTH_FAILURE.test(e.message) && !e.message.includes(profile.connect)
        ? new Error(`${e.message}. ${profile.connect}`)
        : e,
  };
};

const OPENERS: Record<HarnessId, (env: ThreadEnv, o: BotThreadOptions) => BotThread> = {
  claude: (env, o) => openClaudeThread({ ...o, cli: env.cli, claude: env.claude }),
  antigravity: (env, o) =>
    new HarnessThread({
      ...o,
      harness: acpBinding(antigravityProfile, {
        cwd: o.cwd,
        home: harnessHome(env.dataRoot, "antigravity"),
        path: env.antigravity,
      }),
      logFile: sessionLogFile(o.sessionsDir, o.sessionId),
      parkQuestionsAfterMs: env.parkQuestionsAfterMs,
    }),
};

export const openHarnessThread = (harness: HarnessId, env: ThreadEnv, o: BotThreadOptions) =>
  OPENERS[harness](env, o);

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
