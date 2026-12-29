import type { ClaudeAccess, HostServersSource, ResolvedCli } from "../harness/index.ts";
import type { IntegrationsSource } from "../integrations/index.ts";
import type { TurnUsage, UsageMeter } from "./usage.ts";

/** What every bot thread the host opens shares, whether in a chat or in a headless routine run. */
export interface ThreadEnv {
  /** The workspace directory the agent CLI runs in. */
  cwd: string;
  /** Where bots, their memory and the user memory live. */
  dataRoot: string;
  cli: ResolvedCli;
  /** The environment and sign-in every Claude CLI child runs with. */
  claude: ClaudeAccess;
  /** Where the Antigravity CLI (`agy`) is; undefined while it is not installed. Read whenever an Antigravity session opens. */
  antigravity: () => string | undefined;
  /** How long a question holds its tool call open before it is parked, on a harness that limits calls; the harness's own time when omitted. */
  parkQuestionsAfterMs?: number | undefined;
  integrations: IntegrationsSource;
  hostServers: HostServersSource;
  /** Extra environment variables for the agent CLI of one bot, such as where it posts external events. Read whenever a session opens. */
  botEnv: (botId: string) => Promise<Record<string, string>>;
  /** Approve every tool call instead of asking the user; off when `HostConfig.askApproval` is set. */
  approveAll: boolean;
  /** Whether the owner always allows this bot a tool (`allow_always`); asked before the delegate. */
  allows: (botId: string, tool: string) => boolean;
  /** Sees every result of every thread, to tell each turn's usage from the session's running totals. */
  meter: UsageMeter;
}

/** What a turn shows while it runs: a new block of text and its pieces, a tool call, a compaction of the context. */
export type TurnEvent =
  | { type: "text_start" }
  | { type: "delta"; text: string }
  /** `input` is the call's input as JSON. */
  | { type: "tool"; name: string; input: string }
  | { type: "compacted"; trigger: "manual" | "auto"; preTokens: number };

export interface TurnResult {
  text: string;
  toolsUsed: string[];
  /** What this turn used; null when the host cannot tell (a resumed session it had no mark for). */
  usage: TurnUsage | null;
}

/**
 * One bot session on its harness, opened lazily: the first `send` starts the agent CLI, which stays up between turns and closes
 * when idle; the next `send` resumes the same session. A turn that fails closes it.
 */
export interface BotThread {
  readonly sessionId: string;
  /** True while the agent CLI is running. */
  readonly isLive: boolean;
  /** Runs one turn; rejects with the turn's failure, a `TurnError` when it ended in one. */
  send(text: string, onEvent?: (e: TurnEvent) => void): Promise<TurnResult>;
  /** Switches the model: at once in a live session, else from the next open. `model` is one of the harness catalog's ids. */
  setModel(model: string): Promise<void>;
  /** Switches the reasoning effort, likewise; one of the model's efforts. */
  setEffort(effort: string): Promise<void>;
  /** Context window usage of the live session; undefined while the agent CLI is not running or has not said. */
  contextUsage(): Promise<{ tokens: number; max: number; percentage: number } | undefined>;
  close(reason?: string): void;
}
