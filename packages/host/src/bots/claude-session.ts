import {
  query,
  type PermissionResult,
  type Query,
  type SDKMessage,
  type SDKRateLimitInfo,
} from "@anthropic-ai/claude-agent-sdk";
import { EffortLevel, type ServerEvent } from "@tomte/contract/events";

import {
  HARNESSES,
  claudeHarness,
  fixStep,
  isAuthFailure,
  spawnOptions,
  type CallDecision,
  type ClaudeAccess,
  type HarnessSession,
  type SessionEvent,
  type SessionHost,
  type TurnEnd,
} from "../harness/index.ts";
import type { IntegrationsSource } from "../integrations/index.ts";
import type { HarnessBinding, SessionOpening } from "./harness-thread.ts";
import { Inbox } from "./session-kit.ts";
import { type UsageMeter, reworded } from "./usage.ts";

export interface ClaudeSessionOptions {
  claude: ClaudeAccess;
  cwd: string;
  additionalDirectories?: string[] | undefined;
  integrations?: IntegrationsSource | undefined;
  /** Sees every result the session's turns end in; without it a turn's usage is unknown (null). */
  meter?: UsageMeter | undefined;
  /** The bot the session belongs to, saved with its usage mark. */
  botId?: string | undefined;
  /** True when the session was on disk before this process opened it, so its earlier cost is unknown. */
  resume?: boolean | undefined;
  /** Told what Claude Code reports of the plan's rate limits. */
  onRateLimit?: ((e: RateLimit) => void) | undefined;
}

type RateLimit = Extract<ServerEvent, { type: "rate_limit" }>;

/** The page's `rate_limit` event for what the CLI reported; the CLI gives the reset in epoch seconds, the page takes milliseconds. */
const rateLimit = (info: SDKRateLimitInfo): RateLimit => ({
  type: "rate_limit",
  status: info.status,
  ...(info.rateLimitType !== undefined && { window: info.rateLimitType }),
  ...(info.utilization !== undefined && { utilization: info.utilization }),
  ...(info.resetsAt !== undefined && {
    resetsAt: info.resetsAt < 1e11 ? info.resetsAt * 1000 : info.resetsAt,
  }),
});

/** A decision in the form the Agent SDK's `canUseTool` answers with. */
const permissionResult = (d: CallDecision): PermissionResult =>
  d.allow ? { behavior: "allow", updatedInput: d.input } : { behavior: "deny", message: d.message };

/** Claude Code through the Agent SDK. */
export const claudeBinding = (o: ClaudeSessionOptions): HarnessBinding => ({
  name: "Claude Code",
  traits: HARNESSES.claude.traits,
  takesIntegrations: true,
  ready: () => o.claude.requireSignIn(),
  open: (opening, host) => openClaudeSession(o, opening, host),
  failed(e) {
    if (!isAuthFailure(e)) return e;
    void o.claude.recheck("turn-auth-failure");
    return reworded(e, `${e.message}. ${fixStep(HARNESSES.claude.name, "sign in")}`);
  },
});

async function openClaudeSession(
  o: ClaudeSessionOptions,
  opening: SessionOpening,
  host: SessionHost,
): Promise<HarnessSession> {
  const { lease, resume, ownServers, builtins, signal } = opening;
  const integrations = opening.integrations && {
    ...opening.integrations,
    // A server of the owner's that is named like one of the session's own would shadow it.
    mcpServers: Object.fromEntries(
      Object.entries(opening.integrations.mcpServers).filter(([name]) => !(name in ownServers)),
    ),
    ...(builtins && { plugins: [] }),
  };
  const inbox = new Inbox();
  const effort = EffortLevel.parse(opening.effort);
  const launch = claudeHarness.launch({
    hostServers: lease?.servers ?? [],
    integrations,
    systemPromptAppend: opening.instructions,
    isolation: lease?.isolation,
  });
  try {
    const q = await o.claude.startGate(async () => {
      signal.throwIfAborted();
      // Taken inside the gate, so the credential handed over is the one set when this start begins.
      const spec = o.claude.spawnSpec();
      const cli = o.claude.requireCli();
      const started = query({
        prompt: inbox,
        options: {
          pathToClaudeCodeExecutable: cli.path,
          ...spawnOptions(cli, spec, (d) => host.log(`[cli stderr] ${d.trimEnd()}`)),
          cwd: o.cwd,
          ...(o.additionalDirectories !== undefined && {
            additionalDirectories: o.additionalDirectories,
          }),
          ...(resume !== undefined ? { resume } : { sessionId: opening.sessionId }),
          persistSession: true,
          includePartialMessages: true,
          canUseTool: async (name, input) => permissionResult(await host.decide({ name, input })),
          mcpServers: { ...integrations?.googleServers, ...ownServers },
          ...launch.options,
          model: opening.model,
          ...(builtins && { tools: [...builtins] }),
          ...(!opening.thinks && { thinking: { type: "disabled" as const } }),
          env: { ...spec.env, ...opening.env },
          stderr: (d) => host.log(`[cli stderr] ${d.trimEnd()}`),
        },
      });
      const stop = () => started.close();
      signal.addEventListener("abort", stop);
      try {
        await started.initializationResult();
        signal.throwIfAborted();
      } catch (e) {
        started.close();
        throw e;
      } finally {
        signal.removeEventListener("abort", stop);
      }
      return started;
    });
    await q.applyFlagSettings({ effortLevel: effort });
    const session = new ClaudeSession(o, q, inbox, opening, host);
    await session.reconcileIntegrations();
    return session;
  } finally {
    launch.dispose();
  }
}

function showMessage(m: SDKMessage, emit: (e: SessionEvent) => void) {
  if (m.type === "system" && m.subtype === "compact_boundary")
    emit({
      type: "compacted",
      trigger: m.compact_metadata.trigger,
      preTokens: m.compact_metadata.pre_tokens,
    });
  if (m.type === "assistant")
    for (const blk of m.message.content) {
      if (blk.type === "tool_use")
        emit({ type: "tool", name: blk.name, input: JSON.stringify(blk.input) });
      // The message comes as soon as its text is written, the tool call that follows it seconds later.
      if (blk.type === "text" && !m.parent_tool_use_id) emit({ type: "text_end" });
    }
  if (m.type !== "stream_event" || m.parent_tool_use_id) return;
  const ev = m.event;
  if (ev.type === "content_block_start" && ev.content_block.type === "text")
    emit({ type: "text_start" });
  if (ev.type === "content_block_delta" && ev.delta.type === "text_delta")
    emit({ type: "delta", text: ev.delta.text });
}

class ClaudeSession implements HarnessSession {
  readonly nativeId: string;
  readonly resumed: boolean;
  /** Set when a turn finds the CLI gone, after which the thread closes the session by itself. */
  readonly ended = false;
  private readonly messages: AsyncIterator<SDKMessage>;
  private model: string;
  private effort: string;

  constructor(
    private readonly o: ClaudeSessionOptions,
    private readonly q: Query,
    private readonly inbox: Inbox,
    opening: SessionOpening,
    private readonly host: SessionHost,
  ) {
    this.nativeId = opening.resume ?? opening.sessionId;
    this.resumed = opening.resume !== undefined;
    this.messages = q[Symbol.asyncIterator]();
    this.model = opening.model;
    this.effort = opening.effort;
  }

  async reconcileIntegrations() {
    if (!this.o.integrations) return;
    try {
      this.o.integrations.reconcile(await this.q.mcpServerStatus());
    } catch (e) {
      this.host.log(`[host] mcpServerStatus failed: ${(e as Error).message}`);
    }
  }

  async prompt(text: string): Promise<TurnEnd> {
    this.inbox.push({
      type: "user",
      message: { role: "user", content: text },
      parent_tool_use_id: null,
    });
    let said = "";
    while (true) {
      const { value: m, done } = await this.messages.next();
      if (done) throw new Error("Claude Code exited before the turn produced a result");
      showMessage(m, this.host.emit);
      if (m.type === "rate_limit_event") this.o.onRateLimit?.(rateLimit(m.rate_limit_info));
      if (m.type === "assistant")
        for (const b of m.message.content) if (b.type === "text") said += b.text;
      if (m.type !== "result") continue;
      const usage = this.o.meter?.record(this.nativeId, m, !!this.o.resume, this.o.botId) ?? null;
      if (m.subtype !== "success" || m.is_error) {
        const detail = "errors" in m ? m.errors.join("; ") : m.result;
        return {
          end: "failed",
          reason: `turn failed (${m.subtype}): ${detail}`,
          usage,
        };
      }
      await this.reconcileIntegrations();
      return { end: "done", usage, text: m.result || said };
    }
  }

  async configure({ model, effort }: { model: string; effort: string }) {
    if (model !== this.model) await this.q.setModel(model);
    this.model = model;
    if (effort !== this.effort)
      await this.q.applyFlagSettings({ effortLevel: EffortLevel.parse(effort) });
    this.effort = effort;
  }

  async contextUsage() {
    const u = await this.q.getContextUsage({ detail: "summary" });
    return { tokens: u.totalTokens, max: u.rawMaxTokens, percentage: u.percentage };
  }

  close() {
    this.inbox.end();
    this.q.close();
  }
}
