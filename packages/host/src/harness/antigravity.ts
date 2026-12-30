import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

import { z } from "zod";

import { expandHome } from "../platform/real-path.ts";
import { openAcpSession, probeAcp } from "./acp-session.ts";
import { acpMcpServers, type AcpProfile, type AcpToolCall } from "./acp.ts";
import { adapterEnv } from "./adapter-env.ts";
import type { HarnessAdapter } from "./adapter.ts";
import { writeAtomic } from "./home.ts";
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
 * command becomes `Bash`, which says when it runs outside `cwd`, the session's folder; a change to a file `Write` and a read or
 * search of one `Read`, so a path inside the workspace passes as it does for Claude. A change to several files keeps Antigravity's
 * name and lists them for the rules. A call without a path, or of any other kind, keeps its name and is asked about.
 */
export function antigravityTool(call: AcpToolCall, cwd: string): ToolCall {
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
  if (call.name === "search_web") return { name: "WebSearch", input };
  // With several, the rules would see only the first.
  const path = call.locations?.length === 1 ? call.locations[0]?.path : undefined;
  switch (call.kind) {
    case "execute": {
      const script = typeof input.CommandLine === "string" ? input.CommandLine : (call.title ?? "");
      const { Cwd } = input;
      const dir = typeof Cwd === "string" ? resolve(cwd, expandHome(Cwd) ?? Cwd) : resolve(cwd);
      // `||` on its own line: a `cd X &&` in front would cover only the first of `a & b` or `a || b`.
      const there = dir === resolve(cwd) ? "" : `cd ${JSON.stringify(dir)} || exit\n`;
      return { name: "Bash", input: { command: there + script } };
    }
    case "edit":
    case "delete":
    case "move":
      if (path !== undefined) return { name: "Write", input: { ...input, file_path: path } };
      if (call.locations && call.locations.length > 1)
        return { name: call.name ?? call.kind, input, files: call.locations.map((l) => l.path) };
      break;
    case "read":
    case "search":
      if (path !== undefined) return { name: "Read", input: { file_path: path } };
      break;
  }
  return { name: call.name ?? call.kind ?? "tool", input };
}

const windows = process.platform === "win32";
/** A shell command that prints `answer`, as a hook does; `cmd.exe` prints what it is given, quotes included. */
const print = (answer: object) =>
  windows ? `echo ${JSON.stringify(answer)}` : `echo '${JSON.stringify(answer)}'`;
const TYPED = { decision: "deny", reason: "Typing into a running command is not allowed." };

/**
 * `agy` runs these two without asking, whatever its permission rules say (measured on 1.6.5): a web search, which it is made to ask
 * about, and typing into a running command, which could be a shell, so that what is typed would be one more command.
 */
const HOOKS = {
  tomte: {
    PreToolUse: [
      {
        matcher: "search_web",
        hooks: [{ type: "command", command: print({ decision: "force_ask" }) }],
      },
      {
        matcher: "manage_task",
        hooks: [
          {
            type: "command",
            // `agy` gives the call as JSON together with the user's message, in which a quote is escaped.
            command: windows
              ? `findstr send_input >nul && (${print(TYPED)}) || (${print({})})`
              : `if grep -qi '"Action":"send_input"'; then ${print(TYPED)}; else ${print({})}; fi`,
          },
        ],
      },
    ],
  },
};

const profile: AcpProfile = {
  name: "Antigravity",
  args: (home) => ["acp", "--gemini-dir", home, "--include-default-customizations=false"],
  env: () => adapterEnv(BILLING, { AGY_CLI_DISABLE_AUTO_UPDATE: "1" }),
  askMode: "default",
  tidy(home) {
    const config = join(home, "config");
    mkdirSync(config, { recursive: true, mode: 0o700 });
    writeAtomic(join(config, "hooks.json"), JSON.stringify(HOOKS));
  },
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
    searchesWeb: true,
    reportsPlanLimits: false,
    // agy fails an MCP call after 180 s, whatever progress the server reports.
    mcpCallLimitMs: 180_000,
    denial: "ends-turn",
  },
  // The first to answer of its models; see the plan's measurements in ADR 0019.
  frontModel: { id: "gemini-4-hydrogen", effort: "low" },
  // No `source`: Google's terms and packaging leave the install to the user.
  cli: { binary: "agy", pathVar: "AGY_PATH", version: "1.6.5" },
  // Over ACP agy trusts the workspace unasked and starts what these name, also when they appear in the middle of a turn.
  projectFiles: [".agents", ".agent", "_agents", "_agent"].flatMap((d) =>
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
