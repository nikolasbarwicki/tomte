import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { z } from "zod";

/**
 * One entry of a session's history as the transcript replays it, whatever harness wrote it: what was sent to the bot (`byApp`
 * when the app wrote it, not the user), a block of the bot's text, a tool call it made. `at` is when it was written, in epoch ms.
 */
export const SessionRecord = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("user"),
    texts: z.array(z.string()),
    at: z.number().optional(),
    byApp: z.boolean(),
  }),
  z.object({ kind: z.literal("text"), text: z.string(), at: z.number().optional() }),
  z.object({
    kind: z.literal("tool"),
    name: z.string(),
    input: z.unknown(),
    at: z.number().optional(),
  }),
]);
export type SessionRecord = z.infer<typeof SessionRecord>;

const Header = z.object({ kind: z.literal("agent"), agentSessionId: z.string() });

/**
 * The host's own record of a session on a harness that keeps no history it hands back (Antigravity): `<sessionsDir>/<id>.jsonl`,
 * the agent's session id on the first line, then one `SessionRecord` a line. Claude sessions have none; their CLI's session file is the record.
 */
export const sessionLogFile = (sessionsDir: string, sessionId: string) =>
  join(sessionsDir, `${sessionId}.jsonl`);

const lines = (file: string) => readFileSync(file, "utf8").split("\n");

/**
 * The agent's id of the session a log is of: its latest header's, since a session the agent no longer has is continued in a new
 * one; undefined when there is no log.
 */
export function agentSessionOf(file: string): string | undefined {
  if (!existsSync(file)) return undefined;
  let id: string | undefined;
  for (const line of lines(file)) {
    if (!line.startsWith('{"kind":"agent"')) continue;
    const header = Header.safeParse(JSON.parse(line));
    if (header.success) id = header.data.agentSessionId;
  }
  return id;
}

/** Starts a log, or continues one in a new agent session: records before the header stay part of the transcript. */
export function startSessionLog(file: string, agentSessionId: string) {
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, JSON.stringify({ kind: "agent", agentSessionId }) + "\n");
}

export function appendSessionRecord(file: string, record: SessionRecord) {
  appendFileSync(file, JSON.stringify(record) + "\n");
}

/** The records of a log in order. A line a crash cut short is left out. */
export function readSessionLog(file: string): SessionRecord[] {
  const out: SessionRecord[] = [];
  for (const line of lines(file).slice(1)) {
    if (!line) continue;
    try {
      const r = SessionRecord.safeParse(JSON.parse(line));
      if (r.success) out.push(r.data);
    } catch {}
  }
  return out;
}
