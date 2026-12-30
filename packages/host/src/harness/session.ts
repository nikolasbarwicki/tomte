/** What a turn shows while it runs: a new block of text and its pieces, a tool call, a compaction of the context, a host line. */
export type TurnEvent =
  | { type: "text_start" }
  | { type: "delta"; text: string }
  /** `input` is the call's input as JSON. */
  | { type: "tool"; name: string; input: string }
  | { type: "compacted"; trigger: "manual" | "auto"; preTokens: number }
  /** A line from the host in the chat. */
  | { type: "info"; text: string };

/** What a session tells the host: what the turn shows, and the end of a block of text, from a harness that says so before the next event. */
export type SessionEvent = TurnEvent | { type: "text_end" };

/** What one turn used. */
export interface TurnUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  /** An estimate at API prices; null when the harness reports no price. */
  costUsd: number | null;
}

/** The usage of two parts of one turn; an unknown price adds nothing to a known one. */
export const addUsage = (a: TurnUsage | null, b: TurnUsage | null): TurnUsage | null =>
  a && b
    ? {
        inputTokens: a.inputTokens + b.inputTokens,
        outputTokens: a.outputTokens + b.outputTokens,
        cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
        cacheCreationTokens: a.cacheCreationTokens + b.cacheCreationTokens,
        costUsd:
          a.costUsd === null && b.costUsd === null ? null : (a.costUsd ?? 0) + (b.costUsd ?? 0),
      }
    : (a ?? b);

/** A tool call under the names Tomte's rules know: `Bash` with `command`, `Read` and `Write` with `file_path`, `mcp__<server>__<tool>`; any other name is asked about. */
export interface ToolCall {
  name: string;
  input: Record<string, unknown>;
  /** An `mcp__` name of a server that is not one of Tomte's: always asked about, whatever the name says. */
  foreign?: true;
  /** The files a change to several touches, as the CLI names them; the rules judge it as one `Write` of each. */
  files?: readonly string[];
}

/** An allowed call runs with `input`, which the owner's approval can have changed; `byOwner` when the owner approved this very call. */
export type CallDecision =
  | { allow: true; input: Record<string, unknown>; byOwner?: true }
  /** `parked`: the owner was asked and can still allow it later. */
  | { allow: false; message: string; parked?: true };

/** What a running session asks of the host. */
export interface SessionHost {
  emit: (e: SessionEvent) => void;
  /** Decides a tool call the harness asks about. The adapter answers with it; it never decides itself. */
  decide: (call: ToolCall) => Promise<CallDecision>;
  log: (line: string) => void;
}

/** How a turn ended. `text` is the harness's own word for the reply; without it the reply is the last block of text shown. */
export type TurnEnd =
  | { end: "done"; usage: TurnUsage | null; text?: string }
  | { end: "failed"; reason: string; usage: TurnUsage | null };

/** One open session on a harness. `HarnessThread` owns everything around it: idle close, one turn at a time, the log, the denial follow-up. */
export interface HarnessSession {
  /** The harness's own id of the session, which a later open resumes. */
  readonly nativeId: string;
  /** False for a new session, also when the one to resume was gone. */
  readonly resumed: boolean;
  /** Whether its CLI is gone, so that the next message needs a new session. */
  readonly ended: boolean;
  /** Runs one turn; rejects when the harness went away under it. */
  prompt(text: string): Promise<TurnEnd>;
  configure(o: { model: string; effort: string }): Promise<void>;
  /** Undefined until the harness has said. `percentage` only when the harness counts it itself. */
  contextUsage(): Promise<{ tokens: number; max: number; percentage?: number } | undefined>;
  close(): void;
}

/** How a harness behaves where harnesses differ. Shared code reads these; it never compares ids. */
export interface HarnessTraits {
  /** False: the host refuses to open a bot that must run isolated. */
  confinesShell: boolean;
  /** Whether it has a tool to search the web with that the host decides on. */
  searchesWeb: boolean;
  /** Whether it says how much of the owner's plan is used. */
  reportsPlanLimits: boolean;
  /** How long the CLI waits for an MCP call before it gives up; null when it has no limit. */
  mcpCallLimitMs: number | null;
  /** `ends-turn`: a denied call ends the turn with no reply, so the host sends the reason as the next prompt. */
  denial: "continues" | "ends-turn";
}
