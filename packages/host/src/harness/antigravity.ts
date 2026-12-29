import { z } from "zod";

import { openAcpSession, probeAcp } from "./acp-session.ts";
import { acpMcpServers, type AcpProfile, type AcpToolCall } from "./acp.ts";
import { adapterEnv } from "./adapter-env.ts";
import type { HarnessAdapter } from "./adapter.ts";
import type { ToolCall } from "./session.ts";

const BILLING = [
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GOOGLE_GEMINI_BASE_URL",
  "AGY_ADC_AUTH",
];

const ToolInput = z.record(z.string(), z.unknown()).catch({});

/**
 * Antigravity's tool calls under the names the host decides on. An MCP call (`call_mcp_tool`) becomes the server's tool; a
 * command becomes `Bash`; a change to a file `Write` and a read or search of one `Read`, so a path inside the workspace passes
 * as it does for Claude. A call without a path, or a change to several files, or of any other kind, keeps Antigravity's name and is asked about.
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
  // With several, the rules would see only the first.
  const path = call.locations?.length === 1 ? call.locations[0]?.path : undefined;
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
      if (path !== undefined) return { name: "Write", input: { ...input, file_path: path } };
      break;
    case "read":
    case "search":
      if (path !== undefined) return { name: "Read", input: { file_path: path } };
      break;
  }
  return { name: call.name ?? call.kind ?? "tool", input };
}

const profile: AcpProfile = {
  name: "Antigravity",
  args: (home) => ["acp", "--gemini-dir", home, "--include-default-customizations=false"],
  env: () => adapterEnv(BILLING, { AGY_CLI_DISABLE_AUTO_UPDATE: "1" }),
  askMode: "default",
  setup: ({ servers, instructions }) => ({
    mcpServers: acpMcpServers(servers),
    meta: { antigravity: { systemPrompt: { append: instructions } } },
  }),
  canonicalTool: antigravityTool,
};

/** Google's Antigravity CLI over ACP (`agy acp`), signed in with the user's own Google account. */
export const antigravity: HarnessAdapter & { id: "antigravity" } = {
  id: "antigravity",
  name: profile.name,
  vendor: "Google",
  traits: {
    confinesShell: false,
    // agy fails an MCP call after 180 s, whatever progress the server reports.
    mcpCallLimitMs: 180_000,
    denial: "ends-turn",
  },
  // The first to answer of its models; see the plan's measurements in ADR 0019.
  frontModel: { id: "gemini-4-hydrogen", effort: "low" },
  // No `source`: Google's terms and packaging leave the install to the user.
  cli: { binary: "agy", pathVar: "AGY_PATH", version: "1.6.5" },
  // Over ACP agy trusts the workspace unasked and starts what these name, also when they appear in the middle of a turn.
  projectFiles: [".agents", ".agent", "_agents"].flatMap((d) =>
    ["mcp_config.json", "hooks.json", "plugins", "plugins.json"].map((f) => `${d}/${f}`),
  ),
  // The login takes no folder option; the sign-in it stores is in the system's keyring, which the private home's sessions read too.
  loginArgs: ["login"],
  loginEnv: () => ({ AGY_CLI_DISABLE_AUTO_UPDATE: "1" }),
  billingEnv: BILLING,
  notes: {
    billing: "Billed to your Google plan: bots use its Antigravity limits.",
    terms:
      "Terms risk: Google's Antigravity terms let another app run the unmodified CLI, but not share one person's plan between people. Whether your use is covered is your decision.",
  },
  connect: "Install Antigravity and run `agy login` in a terminal on this computer.",
  probe: (o) => probeAcp(profile, o),
  open: (spec, host) => openAcpSession(profile, spec, host),
};
