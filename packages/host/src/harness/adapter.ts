import type { McpServerConfig } from "@anthropic-ai/claude-agent-sdk";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { HarnessModel } from "@tomte/contract/api";
import type { HarnessId } from "@tomte/contract/events";

import { BILLING_ENV } from "./claude-access.ts";
import { loginShellPath } from "./cli.ts";
import type { HostMcpServer } from "./mcp-bridge.ts";
import type { HarnessSession, HarnessTraits, SessionHost } from "./session.ts";

/** What the host knows of every harness, Claude Code included: enough for its catalog and its card in Settings. */
export interface HarnessInfo {
  readonly id: HarnessId;
  readonly name: string;
  readonly vendor: string;
  readonly traits: HarnessTraits;
  readonly cli: {
    /** The executable's name, without `.exe`. */
    binary: string;
    /** The environment variable that names the executable explicitly. */
    pathVar: string;
  };
  /** Who pays and what the vendor's terms say; the harness's card shows both. */
  readonly notes: { billing: string; terms: string };
  /** How the user gets the harness ready, also appended to an error that looks like a failed sign-in. */
  readonly connect: string;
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
  /** The host's MCP endpoints. */
  servers: HostMcpServer[];
  /** The host's in-process MCP servers, which reach the agent over a loopback bridge. */
  inProcess: Record<string, McpServer>;
  /** The integrations' own MCP servers. */
  integrations: Record<string, McpServerConfig>;
  /** Added to the adapter's environment. */
  env: Record<string, string>;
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

/** The environment an adapter's CLI runs with: the host's, with the login shell's `PATH`, without Claude's and the adapter's own billing variables. */
export function adapterEnv(
  billingEnv: readonly string[],
  extra: Record<string, string>,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env, PATH: loginShellPath() };
  for (const k of [...BILLING_ENV, ...billingEnv]) delete env[k];
  return { ...env, ...extra };
}

/** Whether a harness's error reads like a missing or expired sign-in; the protocols have no code for it that every CLI uses. */
export const looksSignedOut = (message: string) =>
  /\bauth|sign.?in|log.?in|unauthenticated|credential/i.test(message);
