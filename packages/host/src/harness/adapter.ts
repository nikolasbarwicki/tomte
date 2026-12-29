import type { HarnessModel } from "@tomte/contract/api";
import type { HarnessId } from "@tomte/contract/events";

import type { CliSource } from "./install.ts";
import type { HostMcpServer } from "./mcp-gateway.ts";
import type { HarnessSession, HarnessTraits, SessionHost } from "./session.ts";

/** What the host knows of every harness, Claude Code included: enough for its catalog and its card in Settings. */
export interface HarnessInfo {
  readonly id: HarnessId;
  readonly name: string;
  readonly vendor: string;
  readonly traits: HarnessTraits;
  /** The small, fast model that answers in a background-tasks chat; the bot's own model does when omitted or not offered. */
  readonly frontModel?: { id: string; effort: string };
  readonly cli: {
    /** The executable's name, without `.exe`. */
    binary: string;
    /** The environment variable that names the executable explicitly. */
    pathVar: string;
    /** The version Tomte installs and tests against. */
    version: string;
    /** Absent when the vendor's terms or packaging leave the install to the user. */
    source?: CliSource;
  };
  /**
   * Project files that make the CLI run something by itself (an MCP server, a hook, a plugin) and that no option of it switches off.
   * No turn runs while one applies, and the agent may not write into their folders without the owner.
   */
  readonly projectFiles?: readonly string[];
  /** The arguments that sign in from a terminal, run with the harness's private home where the CLI's login can be pointed at one. */
  readonly loginArgs: string[];
  /** Added to the environment of that sign-in, such as the variable that points the CLI at `home`. */
  readonly loginEnv?: (home: string) => Record<string, string>;
  /** Who pays and what the vendor's terms say; the harness's card shows both. */
  readonly notes: { billing: string; terms: string };
  /** How the user gets the harness ready, also appended to an error that looks like a failed sign-in. */
  readonly connect: string;
  /** For a harness that signs in to providers of the owner's choice, one at a time. */
  readonly providers?: {
    /** A provider the sign-in needs named after `loginArgs`; without it the sign-in asks. */
    example?: string;
    /** Shown under the sign-in's command. */
    hint: string;
  };
}

/** What an adapter gets to open one session. */
export interface SessionSpec {
  path: string;
  /** The harness's private configuration folder. */
  home: string;
  cwd: string;
  /** The harness's own id of the session to resume; undefined for a new one. */
  resume: string | undefined;
  model: string;
  /** Ignored while the model has no such effort. */
  effort: string;
  instructions: string;
  /** Every MCP server the agent may use, all served by the session's MCP gateway. */
  servers: HostMcpServer[];
  /** Added to the adapter's environment. */
  env: Record<string, string>;
  /** Aborts when the session is no longer wanted before it is open; the adapter then ends what it started. */
  signal: AbortSignal;
}

/** What a harness's CLI answers when asked what it can run now. */
export type HarnessProbe =
  | { state: "ready"; models: HarnessModel[]; defaultModel: string | null }
  | { state: "signed-out" | "failed"; detail: string };

/** A harness whose CLI the host drives itself, rather than through the Agent SDK. */
export interface HarnessAdapter extends HarnessInfo {
  /** Host environment variables that would bill model calls to an API key instead of the sign-in; the CLI never inherits them. */
  readonly billingEnv: readonly string[];
  /** Asks the CLI what it offers, without a model turn. */
  probe(o: { path: string; home: string; log: (line: string) => void }): Promise<HarnessProbe>;
  /** Opens a session in which the harness asks the host before every command and tool call. */
  open(spec: SessionSpec, host: SessionHost): Promise<HarnessSession>;
}

/** Whether a harness's error reads like a missing or expired sign-in; the protocols have no code for it that every CLI uses. */
export const looksSignedOut = (message: string) =>
  /(?<![\w./-])(?:un)?auth(?!ors?\b|ored\b|oring\b|\.json)|\b(?:sign|log)(?:ed|ged|ing|ging)?[ -]?(?:in|out)\b|credential/i.test(
    message,
  );
