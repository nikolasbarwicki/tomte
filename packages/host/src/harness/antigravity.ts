import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";

import { z } from "zod";

import type { AcpProfile, AcpToolCall } from "./acp.ts";
import { BILLING_ENV } from "./claude-access.ts";
import { loginShellPath } from "./cli.ts";
import type { ToolCall } from "./session.ts";

/** Host environment variables that would bill Antigravity's model calls to an API key instead of the user's sign-in; the agent never inherits them, nor the Claude ones. */
const GOOGLE_BILLING_ENV = ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GENAI_USE_VERTEXAI"];

const BINARY = process.platform === "win32" ? "agy.exe" : "agy";

/**
 * Where the Antigravity CLI (`agy`) is: `AGY_PATH` when set, else the first `agy` on the login shell's `PATH`; undefined while
 * it is not installed. Looked up on every call, so an install made while the host runs is found.
 */
export function resolveAntigravity(): string | undefined {
  if (process.env.AGY_PATH)
    return existsSync(process.env.AGY_PATH) ? process.env.AGY_PATH : undefined;
  for (const dir of (loginShellPath() ?? "").split(delimiter)) {
    const file = dir && join(dir, BINARY);
    if (file && existsSync(file)) return file;
  }
  return undefined;
}

const versions = new Map<string, string | null>();

/** What `agy --version` prints, once per binary; null when it does not answer. */
export async function antigravityVersion(path: string): Promise<string | null> {
  if (versions.has(path)) return versions.get(path) ?? null;
  const out = await promisify(execFile)(path, ["--version"], { timeout: 5000 }).then(
    (r) => r.stdout.trim().split("\n")[0] || null,
    () => null,
  );
  versions.set(path, out);
  return out;
}

const ToolInput = z.record(z.string(), z.unknown()).catch({});

/**
 * Antigravity's tool calls under the names the host decides on. An MCP call (`call_mcp_tool`) becomes the server's tool; a
 * command becomes `Bash`; a change to a file `Write` and a read or search of one `Read`, so a path inside the workspace passes
 * as it does for Claude. A call without a path, or of any other kind, keeps Antigravity's name and is asked about.
 */
export function antigravityTool(call: AcpToolCall): ToolCall {
  const input = ToolInput.parse(call.rawInput);
  if (
    call.name === "call_mcp_tool" &&
    typeof input.ServerName === "string" &&
    typeof input.ToolName === "string"
  )
    return {
      name: `mcp__${input.ServerName}__${input.ToolName}`,
      input: ToolInput.parse(input.Arguments),
    };
  const path = call.locations?.[0]?.path;
  switch (call.kind) {
    case "execute":
      return {
        name: "Bash",
        input: {
          command: typeof input.CommandLine === "string" ? input.CommandLine : (call.title ?? ""),
        },
      };
    case "edit":
    case "delete":
    case "move":
      if (path !== undefined) return { name: "Write", input: { file_path: path } };
      break;
    case "read":
    case "search":
      if (path !== undefined) return { name: "Read", input: { file_path: path } };
      break;
  }
  return { name: call.name ?? call.title ?? call.kind ?? "tool", input };
}

/** Google's Antigravity CLI over ACP (`agy acp`), signed in with the user's own Google account. */
export const antigravityProfile: AcpProfile = {
  name: "Antigravity",
  args: (home) => ["acp", "--gemini-dir", home, "--include-default-customizations=false"],
  traits: {
    confinesShell: false,
    changesInput: false,
    // agy fails an MCP call after 180 s, whatever progress the server reports.
    mcpCallLimitMs: 180_000,
    denial: "ends-turn",
  },
  env() {
    const env: Record<string, string | undefined> = {
      ...process.env,
      PATH: loginShellPath(),
      AGY_CLI_DISABLE_AUTO_UPDATE: "1",
    };
    for (const k of [...BILLING_ENV, ...GOOGLE_BILLING_ENV]) delete env[k];
    return env;
  },
  sessionMeta: (append) => ({ antigravity: { systemPrompt: { append } } }),
  canonicalTool: antigravityTool,
  connect: "Install Antigravity and run `agy login` in a terminal on this computer.",
};
