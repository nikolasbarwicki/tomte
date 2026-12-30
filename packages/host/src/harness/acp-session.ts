import { tmpdir } from "node:os";

import {
  AcpClient,
  AcpConfigResult,
  AcpPromptResult,
  AcpSession,
  discoverCatalog,
  effortOf,
  optionOf,
  type AcpProfile,
  type AcpToolCall,
} from "./acp.ts";
import { looksSignedOut, type HarnessProbe, type SessionSpec } from "./adapter.ts";
import { RpcError } from "./json-rpc-child.ts";
import type { CallDecision, HarnessSession, SessionHost, TurnEnd } from "./session.ts";

const starting = new Map<string, Promise<unknown>>();

/** Runs `start` once every earlier start on that home has finished, for an agent that needs it. */
function inTurn<T>(profile: AcpProfile, home: string, start: () => Promise<T>): Promise<T> {
  if (!profile.startsAlone) return start();
  const turn = (starting.get(home) ?? Promise.resolve()).then(start);
  starting.set(
    home,
    turn.catch(() => {}),
  );
  return turn;
}

/** Asks an ACP agent for its models, on a throwaway session in the temp folder. */
export async function probeAcp(
  profile: AcpProfile,
  o: { path: string; home: string; log: (line: string) => void },
): Promise<HarnessProbe> {
  try {
    const { models, defaultModel } = await inTurn(profile, o.home, () => {
      profile.tidy?.(o.home);
      return discoverCatalog({
        name: profile.name,
        path: o.path,
        args: profile.args(o.home),
        onlyVersion: profile.onlyVersion,
        effortOption: profile.effortOption,
        env: profile.env(o.home),
        ...(profile.ownsGroup && { ownsGroup: true }),
        cwd: tmpdir(),
        log: o.log,
      });
    });
    return { state: "ready", models, defaultModel };
  } catch (e) {
    const detail = (e as Error).message;
    return { state: looksSignedOut(detail) ? "signed-out" : "failed", detail };
  }
}

/** Opens a session on an ACP agent CLI, in the mode in which it asks before every command and tool call. */
export async function openAcpSession(
  profile: AcpProfile,
  spec: SessionSpec,
  host: SessionHost,
): Promise<HarnessSession> {
  const { cwd } = spec;
  let client: AcpClient | undefined;
  const { env, mcpServers, meta, dispose } = profile.setup(spec);
  const stop = () => void client?.close();
  spec.signal.addEventListener("abort", stop);
  try {
    const { agent, can } = await inTurn(profile, spec.home, async () => {
      spec.signal.throwIfAborted();
      profile.tidy?.(spec.home);
      const agent = new AcpClient({
        name: profile.name,
        path: spec.path,
        args: profile.args(spec.home),
        onlyVersion: profile.onlyVersion,
        env: { ...profile.env(spec.home), ...env, ...spec.env },
        cwd,
        log: host.log,
        ...(profile.ownsGroup && { ownsGroup: true }),
      });
      client = agent;
      return { agent, can: await agent.initialize() };
    });
    let opened: AcpSession | undefined;
    if (spec.resume !== undefined) {
      const method =
        can.sessionCapabilities?.resume !== undefined ? "session/resume" : "session/load";
      try {
        // What `session/load` replays arrives before its answer, so before `listen`: the host already has that history.
        opened = AcpSession.parse(
          await agent.request(method, { sessionId: spec.resume, cwd, mcpServers }),
        );
      } catch (e) {
        if (!(e instanceof RpcError)) throw e;
        host.log(
          `[host] ${profile.name} refused to resume session ${spec.resume} (${e.message}); starting a new one`,
        );
      }
    }
    const resumed = opened !== undefined;
    opened ??= AcpSession.parse(
      await agent.request("session/new", {
        cwd,
        mcpServers,
        ...(meta && { _meta: meta }),
      }),
    );
    const live = new LiveAcpSession(
      profile,
      agent,
      spec,
      resumed ? (spec.resume ?? "") : (opened.sessionId ?? ""),
      resumed,
      opened.configOptions,
      host,
      dispose,
    );
    await live.askAlways();
    await live.configure(spec);
    return live;
  } catch (e) {
    void client?.close();
    dispose?.();
    throw e;
  } finally {
    spec.signal.removeEventListener("abort", stop);
  }
}

class LiveAcpSession implements HarnessSession {
  private context: { tokens: number; max: number } | undefined;
  /** Whether a block of text is open, and the message it belongs to. */
  private block: { messageId: string | undefined } | undefined;
  /** What the session had cost before this turn, undefined when unknown, as after a resume; and what it costs now, once the agent said. */
  private cost: { before: number | undefined; now?: number | undefined };
  /** The tool calls of this turn announced without their input. */
  private readonly announced = new Map<string, AcpToolCall>();
  /**
   * The decision on each announced call, as an agent may ask twice about one: OpenCode does for a path outside its folder. It holds
   * only for a request of the same kind about the same call.
   */
  private readonly decided = new Map<
    string,
    { request: string; decision: Promise<CallDecision> }
  >();
  private denied = false;
  /** False between turns: OpenCode wakes the model by itself when a command it moved to the background ends. */
  private prompted = false;

  constructor(
    private readonly profile: AcpProfile,
    private readonly client: AcpClient,
    private readonly spec: SessionSpec,
    readonly nativeId: string,
    readonly resumed: boolean,
    private config: AcpSession["configOptions"],
    host: SessionHost,
    private readonly dispose: (() => void) | undefined,
  ) {
    const { cwd } = spec;
    this.cost = { before: resumed ? undefined : 0 };
    const show = (call: AcpToolCall) => {
      const { name, input } = profile.canonicalTool(call, cwd);
      host.emit({ type: "tool", name, input: JSON.stringify(input) });
    };
    client.onUpdate((sessionId, u) => {
      if (sessionId !== nativeId) return;
      switch (u.sessionUpdate) {
        case "usage_update":
          this.context = { tokens: u.used, max: u.size };
          this.cost.now = u.cost;
          return;
        case "agent_message_chunk":
          if (!this.block || u.messageId !== this.block.messageId) {
            this.block = { messageId: u.messageId };
            host.emit({ type: "text_start" });
          }
          host.emit({ type: "delta", text: u.text });
          return;
        case "tool_call":
          this.block = undefined;
          this.decided.delete(u.call.toolCallId);
          if (profile.lateInput) this.announced.set(u.call.toolCallId, u.call);
          else show(u.call);
          return;
        case "tool_call_update": {
          const call = this.announced.get(u.call.toolCallId);
          if (!call) return;
          this.announced.delete(u.call.toolCallId);
          show({ ...call, ...u.call, name: call.name });
        }
      }
    });
    client.onPermission(async (sessionId, call) => {
      // Between turns nobody would see what the agent goes on to do; refused, it stops.
      if (sessionId !== nativeId || !this.prompted) return "deny";
      const tool = profile.canonicalTool(call, cwd);
      // The locations are part of the kind: a follow-up about a path the input does not name differs only there.
      const request = JSON.stringify([tool, call.name, call.kind, call.locations]);
      const known = this.decided.get(call.toolCallId);
      const decision = known?.request === request ? known.decision : host.decide(tool);
      this.decided.set(call.toolCallId, { request, decision });
      if ((await decision).allow) return "allow";
      this.denied = true;
      return "deny";
    });
  }

  get ended() {
    return this.client.ended;
  }

  private async set(configId: string, value: string) {
    this.config = AcpConfigResult.parse(
      await this.client.request("session/set_config_option", {
        sessionId: this.nativeId,
        configId,
        value,
      }),
    ).configOptions;
  }

  /** Puts the session in the mode that asks before a command or a tool call; an account's own default can be one that does not. */
  async askAlways() {
    const mode = optionOf(this.config, "mode");
    const { name, askMode } = this.profile;
    if (mode) await this.set(mode.id, askMode);
    if (optionOf(this.config, "mode")?.currentValue !== askMode)
      throw new Error(`${name} did not take the mode in which it asks before every command`);
  }

  async configure(o: { model: string; effort: string }) {
    const model = optionOf(this.config, "model");
    if (model && model.currentValue !== o.model) await this.set(model.id, o.model);
    const effort = effortOf(this.config, this.profile.effortOption);
    if (
      effort &&
      effort.currentValue !== o.effort &&
      effort.options.some((x) => x.value === o.effort)
    )
      await this.set(effort.id, o.effort);
  }

  async prompt(text: string): Promise<TurnEnd> {
    this.profile.tidy?.(this.spec.home);
    this.block = undefined;
    this.announced.clear();
    this.decided.clear();
    this.denied = false;
    this.cost = { before: this.cost.now ?? this.cost.before };
    this.prompted = true;
    const r = AcpPromptResult.parse(
      await this.client
        .prompt({
          sessionId: this.nativeId,
          prompt: [{ type: "text", text: this.profile.promptText?.(text) ?? text }],
        })
        .finally(() => (this.prompted = false)),
    );
    const { before, now } = this.cost;
    const u = r.usage;
    const read = u?.cachedReadTokens ?? 0;
    const written = u?.cachedWriteTokens ?? 0;
    const usage = u
      ? {
          inputTokens: u.inputTokens,
          // OpenCode leaves its reasoning out of `outputTokens`, `agy` does not; the total has it in both.
          outputTokens: u.totalTokens
            ? u.totalTokens - u.inputTokens - read - written
            : u.outputTokens,
          cacheReadTokens: read,
          cacheCreationTokens: written,
          costUsd: before === undefined || now === undefined ? null : now - before,
        }
      : null;
    // OpenCode calls a turn that a denial ended cancelled.
    return r.stopReason === "end_turn" || (r.stopReason === "cancelled" && this.denied)
      ? { end: "done", usage }
      : { end: "failed", reason: `turn ended: ${r.stopReason}`, usage };
  }

  async contextUsage() {
    return this.context && this.context.max > 0 ? this.context : undefined;
  }

  close() {
    void this.client.close();
    this.dispose?.();
  }
}
