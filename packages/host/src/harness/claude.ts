import type { HarnessInfo } from "./adapter.ts";

/** Claude Code. It has no adapter: `bots/claude-session.ts` opens it through the Agent SDK, and `ClaudeAccess` knows its sign-in. */
export const claude: HarnessInfo = {
  id: "claude",
  name: "Claude",
  vendor: "Anthropic",
  traits: {
    backgroundTasks: true,
    confinesShell: true,
    changesInput: true,
    mcpCallLimitMs: null,
    denial: "continues",
  },
  cli: { binary: "claude", pathVar: "CLAUDE_PATH" },
  notes: {
    billing: "Billed to your Claude plan: bots use its session and weekly limits.",
    terms:
      "Terms risk: Anthropic's consumer terms restrict automated access (a bot or a script) unless Anthropic permits it. Whether running bots on your plan is covered is your decision.",
  },
  connect: "Sign in on this page, or run `claude` in a terminal and sign in with `/login`.",
};
