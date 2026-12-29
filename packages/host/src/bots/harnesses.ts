import { existsSync } from "node:fs";

import {
  getSessionInfo,
  getSessionMessages,
  type SessionMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { EffortLevel, type HarnessId, type MemoryScope } from "@tomte/contract/events";

import { antigravityProfile, harnessHome, type HostServerLease } from "../harness/index.ts";
import type { IntegrationsSource } from "../integrations/index.ts";
import { AcpThread } from "./acp-thread.ts";
import type { BotThread, ThreadEnv } from "./bot-thread.ts";
import type { MemoryPaths } from "./memory.ts";
import type { HostDelegate } from "./session-kit.ts";
import { readSessionLog, sessionLogFile, type SessionRecord } from "./session-log.ts";
import { Thread } from "./thread.ts";
import type { UsageMeter } from "./usage.ts";

export interface BotThreadOptions {
  cwd: string;
  sessionId?: string | undefined;
  /** The bot's sessions folder, where a harness that keeps no history of its own logs each session. */
  sessionsDir: string;
  /** True when this session already has a Claude transcript on disk; an ACP thread reads its own log instead. */
  resume?: boolean;
  model: string;
  effort: string;
  approveAll: boolean;
  allows: (tool: string) => boolean;
  integrations: IntegrationsSource;
  hostServers: () => HostServerLease;
  env: () => Promise<Record<string, string>>;
  meter: UsageMeter;
  botId: string;
  delegate: HostDelegate;
  log: (line: string) => void;
  idleMs?: number;
  onMemory?: (scope: MemoryScope, text: string) => void;
  persona: () => string;
  memory: MemoryPaths;
}

const OPENERS: Record<HarnessId, (env: ThreadEnv, o: BotThreadOptions) => BotThread> = {
  claude: (env, o) =>
    new Thread({ ...o, cli: env.cli, claude: env.claude, effort: EffortLevel.parse(o.effort) }),
  antigravity: (env, o) =>
    new AcpThread({
      ...o,
      profile: antigravityProfile,
      path: env.antigravity,
      home: harnessHome(env.dataRoot, "antigravity"),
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
 * Whether a bot's session has anything to resume and replay. `getSessionInfo` has no summary for a Claude session whose first
 * message is a host tag (<handoff>, <scheduled-routine>), so its messages decide then.
 */
export async function hasSession(cwd: string, sessionsDir: string, sessionId: string) {
  return (
    existsSync(sessionLogFile(sessionsDir, sessionId)) ||
    !!(await getSessionInfo(sessionId, { dir: cwd })) ||
    (await getSessionMessages(sessionId, { dir: cwd })).length > 0
  );
}
