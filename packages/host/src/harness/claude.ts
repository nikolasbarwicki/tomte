import type { HarnessInfo } from "./adapter.ts";
import type { CliSource } from "./install.ts";

/** Claude Code. It has no adapter: `bots/claude-session.ts` opens it through the Agent SDK, and `ClaudeAccess` knows its sign-in. */
export const claude: HarnessInfo & { cli: { source: CliSource } } = {
  id: "claude",
  name: "Claude",
  vendor: "Anthropic",
  traits: {
    confinesShell: true,
    searchesWeb: true,
    reportsPlanLimits: true,
    mcpCallLimitMs: null,
    denial: "continues",
  },
  frontModel: { id: "claude-haiku-5-5", effort: "low" },
  cli: {
    binary: "claude",
    pathVar: "CLAUDE_PATH",
    // The managed copy follows Anthropic's newest release, so no version of it counts as untested.
    version: "latest",
    source: {
      kind: "npm",
      package: ({ os, arch, musl }) => ({
        name: `@anthropic-ai/claude-code-${os}-${arch}${musl ? "-musl" : ""}`,
        version: "latest",
      }),
    },
  },
  notes: {
    billing: "Billed to your Claude plan: bots use its session and weekly limits.",
    terms:
      "Terms risk: Anthropic's consumer terms restrict automated access (a bot or a script) unless Anthropic permits it. Whether running bots on your plan is covered is your decision.",
  },
  loginArgs: ["auth", "login"],
  connect: "Sign in on this page, or run `claude` in a terminal and sign in with `/login`.",
};
