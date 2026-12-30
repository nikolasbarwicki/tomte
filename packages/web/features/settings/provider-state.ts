import type { ModelProvider } from "@tomte/contract/api";
import type { BotSummary, HarnessId } from "@tomte/contract/events";
import type { HarnessState, HarnessStatus } from "@tomte/contract/host-status";

/** A provider as its row in Settings, Models shows it: the host's answer, with what the page knows from the event stream. */
export type Provider = ModelProvider & {
  /** The bots that run on it. */
  bots: Pick<BotSummary, "id" | "name" | "avatar">[];
  /** Claude refused the stored long-lived token. */
  tokenRejected: boolean;
  /** Billing variables of the host's environment that Claude's bots never get. */
  ignoredEnv: string[];
};

const STATUS_OF_STATE: Record<HarnessState, ModelProvider["status"]> = {
  ready: "connected",
  "signed-out": "disconnected",
  missing: "disconnected",
  failed: "failed",
  unknown: "unknown",
};

/** Joins the host's answer with its bots and, for Claude, with the status the host streams, which is newer than the answer. */
export function providerOf(
  listed: ModelProvider,
  bots: BotSummary[],
  claude: HarnessStatus | undefined,
): Provider {
  const own = { bots: bots.filter((b) => b.harness === listed.id) };
  if (listed.id !== "claude" || !claude)
    return { ...listed, ...own, tokenRejected: false, ignoredEnv: [] };
  const status = STATUS_OF_STATE[claude.state];
  return {
    ...listed,
    ...own,
    status,
    // Once its state is known, a check running behind it is not worth showing.
    checking: listed.checking && status === "unknown",
    tokenRejected: claude.reason === "token-rejected",
    ignoredEnv: claude.ignoredEnv ?? [],
  };
}

/** An adapter being checked again keeps what it showed, so its row does not collapse and grow back. */
export const keepShown = (next: ModelProvider[], shown: ModelProvider[] | undefined) =>
  next.map((p) => {
    const before = p.checking && p.id !== "claude" && shown?.find((s) => s.id === p.id);
    return before ? { ...before, checking: true, install: p.install } : p;
  });

/** A provider's state in a word or two. A CLI that already works stays ready even when installing another copy failed. */
export function statusLabel(p: Provider): string {
  if (p.checking) return "Checking";
  if (p.install.state === "installing") return "Installing";
  if (p.status === "connected") return "Ready";
  if (p.install.state === "failed") return "Install failed";
  // Only a remote host says `failed` and `missing`, installed or not: it runs bots on Claude alone.
  if (p.status === "failed") return p.install.state === "missing" ? "Not available" : "Not working";
  if (p.install.state === "missing") return "Not installed";
  if (p.tokenRejected) return "Token rejected";
  return p.status === "unknown" ? "Unknown" : "Not signed in";
}

export type ProviderGroup = "attention" | "ready" | "setup" | "checking";

/**
 * Where a provider's row goes. `attention` has bots that cannot run, or something the owner started that failed; `setup` is only not set
 * up; `checking` has not answered yet. A check or an install under way does not move a row, which would jump away while it is watched.
 */
export function groupOf(p: Provider): ProviderGroup {
  if (p.status === "connected") return "ready";
  if (p.status === "unknown") return p.checking ? "checking" : "attention";
  return p.bots.length > 0 || p.install.state === "failed" || p.tokenRejected
    ? "attention"
    : "setup";
}

/** Names the bots that cannot run on a provider as it is; undefined when there are none or the host cannot tell. */
export function heldUp(p: Provider): string | undefined {
  if (p.bots.length === 0 || p.status === "connected" || p.status === "unknown") return undefined;
  const names = p.bots.map((b) => b.name).join(", ");
  return `${p.bots.length === 1 ? "1 bot" : `${p.bots.length} bots`} can't run: ${names}`;
}

/** What Claude runs on, or the account a CLI reports; undefined when it reports none. */
export const accountName = (p: Provider) =>
  p.gateway
    ? "Custom provider"
    : p.longLivedToken
      ? "Long-lived token"
      : (p.account?.email ?? p.account?.method);

/** The line under the name of a closed row: the one thing worth knowing in this state. */
export function summaryOf(p: Provider): string {
  if (p.status === "connected")
    return [
      accountName(p),
      p.account?.plan,
      `${p.models.length} ${p.models.length === 1 ? "model" : "models"}`,
      p.untested && `${p.cliVersion} is untested`,
    ]
      .filter(Boolean)
      .join(" · ");
  if (p.status === "unknown") return `by ${p.vendor}`;
  // The first clause of the billing line says who pays; the open row has all of it.
  return heldUp(p) ?? (p.status === "failed" ? p.detail : p.notes.billing.replace(/[:.].*$/s, ""));
}

/** Whether Claude's plan limits apply and can be asked for: while it is signed in with an account and no other sign-in waits. */
export const hasPlanUsage = (p: Provider) =>
  p.id === "claude" && p.status === "connected" && !p.gateway && !p.longLivedToken && !p.login;

/** The mark of each provider, a file in `public/providers`. */
export const PROVIDER_MARK: Record<HarnessId, string> = {
  claude: "claude-color",
  codex: "openai",
  antigravity: "antigravity-color",
  opencode: "opencode",
  pi: "pi",
};

const MAKER_MARKS: [RegExp, string][] = [
  [/claude|opus|sonnet|haiku/i, "claude-color"],
  [/gemini/i, "gemini-color"],
  [/gpt|codex/i, "openai"],
  [/grok/i, "grok"],
  [/deepseek/i, "deepseek-color"],
  [/qwen/i, "qwen-color"],
  [/kimi/i, "kimi"],
  [/glm/i, "zai"],
  [/minimax/i, "minimax-color"],
  [/mistral|devstral/i, "mistral-color"],
  [/llama/i, "meta-color"],
];

/**
 * The mark of who made a model, which is not who the bot reaches it through: Antigravity also serves Claude models. The last part of the
 * id says it (`openrouter/deepseek/deepseek-chat`), else the name; a maker the app does not know gets the provider's mark.
 */
export function modelMark(model: { id: string; name: string }, provider: HarnessId): string {
  const id = model.id.slice(model.id.lastIndexOf("/") + 1);
  return (
    MAKER_MARKS.find(([maker]) => maker.test(id) || maker.test(model.name))?.[1] ??
    PROVIDER_MARK[provider]
  );
}
