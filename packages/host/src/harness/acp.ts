import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";

import type { McpServerConfig } from "@anthropic-ai/claude-agent-sdk";
import type { HarnessModel } from "@tomte/contract/api";
import { z } from "zod";

import type { HostMcpServer } from "./mcp-bridge.ts";

export interface AcpLaunch {
  /** The harness's name, for error messages. */
  name: string;
  path: string;
  args: string[];
  env: Record<string, string | undefined>;
  cwd: string;
  log: (line: string) => void;
}

/** A tool call as an ACP agent reports it, in a `tool_call` update or a permission request. */
export const AcpToolCall = z.object({
  toolCallId: z.string(),
  /** The agent's own name for the tool; not in the protocol, but Antigravity sends it. */
  name: z.string().optional(),
  title: z.string().optional(),
  kind: z.string().optional(),
  rawInput: z.unknown().optional(),
  locations: z.array(z.object({ path: z.string() })).optional(),
});
export type AcpToolCall = z.infer<typeof AcpToolCall>;

/** The `session/update` notifications the host acts on; an agent sends more kinds, which it ignores. */
export type AcpUpdate =
  | { sessionUpdate: "agent_message_chunk"; text: string; messageId: string | undefined }
  | { sessionUpdate: "tool_call"; call: AcpToolCall }
  | { sessionUpdate: "usage_update"; used: number; size: number };

/** The host's answer to an agent's permission request: allow once or reject once; it never grants a tool for the rest of the session. */
export type AcpPermission = "allow" | "deny";

/** What one ACP agent CLI needs beyond the protocol: how it is started, where the system prompt goes, and how its tools map to the names the host decides on. */
export interface AcpProfile {
  /** The harness's name, as error messages and the log say it. */
  name: string;
  /** The launch arguments, given the harness's private configuration folder. */
  args(home: string): string[];
  /**
   * How long a question to the owner may hold its MCP call open before it is parked: less than the time after which the agent gives
   * up on a call.
   */
  parkQuestionsAfterMs: number;
  /** The environment the agent runs with, read whenever it starts. */
  env(): Record<string, string | undefined>;
  /** The `_meta` of `session/new` that appends the host's instructions to the agent's system prompt. */
  sessionMeta(systemPromptAppend: string): Record<string, unknown>;
  /** A tool call under the name and input `createCanUseTool` decides on: `Bash` with `command`, `Read` and `Write` with `file_path`, `mcp__<server>__<tool>`. */
  canonicalTool(call: AcpToolCall): { name: string; input: Record<string, unknown> };
  /** How the user signs the agent in, appended to an error that looks like a failed sign-in. */
  connect: string;
}

const Choice = z.object({ value: z.string(), name: z.string() });

const ConfigOption = z.object({
  id: z.string(),
  category: z.string().nullish(),
  currentValue: z.string().nullish(),
  options: z
    .array(z.union([Choice, z.object({ options: z.array(Choice) })]))
    .transform((list) => list.flatMap((o) => ("value" in o ? [o] : o.options))),
});
export type AcpConfigOption = z.infer<typeof ConfigOption>;

/** The option of a category (`model`, `thought_level`), if the agent offers one. */
export const optionOf = (options: AcpConfigOption[], category: string) =>
  options.find((o) => o.category === category);

const Capabilities = z.object({
  agentCapabilities: z
    .object({
      loadSession: z.boolean().optional(),
      sessionCapabilities: z
        .object({ resume: z.unknown().optional(), close: z.unknown().optional() })
        .optional(),
    })
    .default({}),
});
export type AcpCapabilities = z.infer<typeof Capabilities>["agentCapabilities"];

/** What `session/new`, `session/resume` and `session/load` answer; the session id only with `session/new`. */
export const AcpSession = z.object({
  sessionId: z.string().optional(),
  configOptions: z.array(ConfigOption).default([]),
});
export type AcpSession = z.infer<typeof AcpSession>;

/** What `session/set_config_option` answers: the session's options as they are now. */
export const AcpConfigResult = z.object({ configOptions: z.array(ConfigOption) });

/** What `session/prompt` answers once the turn ends. */
export const AcpPromptResult = z.object({
  stopReason: z.string(),
  usage: z
    .object({
      inputTokens: z.number(),
      outputTokens: z.number(),
      cachedReadTokens: z.number().nullish(),
      cachedWriteTokens: z.number().nullish(),
    })
    .nullish(),
});

const RpcError = z.object({ code: z.number(), message: z.string() });
const Message = z.object({
  id: z.union([z.number(), z.string()]).optional(),
  method: z.string().optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: RpcError.optional(),
});
const Notification = z.object({
  sessionId: z.string(),
  update: z.object({ sessionUpdate: z.string() }).loose(),
});
const MessageChunk = z.object({
  content: z.object({ type: z.string(), text: z.string().optional() }),
  messageId: z.string().nullish(),
});
const UsageUpdate = z.object({ used: z.number(), size: z.number() });
const PermissionRequest = z.object({
  sessionId: z.string(),
  toolCall: AcpToolCall,
  options: z.array(z.object({ optionId: z.string(), kind: z.string() })),
});

export class AcpError extends Error {
  constructor(
    readonly method: string,
    readonly code: number,
    message: string,
  ) {
    super(`${method}: ${message}`);
  }
}

/** The `initialize` request every client sends first: protocol version 1, and no file system or terminal of the client's to offer. */
const INITIALIZE = { protocolVersion: 1, clientCapabilities: {} };

const STDERR_TAIL = 2000;

/**
 * One ACP agent CLI child, spoken to over its stdin and stdout: newline-delimited JSON-RPC 2.0. `request` sends a request and
 * resolves with its result; the agent's `session/update` notifications go to `onUpdate`, and its permission requests to
 * `onPermission`. Any other request of the agent's is refused as unknown. The child exiting rejects every pending request with
 * the end of its stderr.
 */
export class AcpClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private nextId = 0;
  private readonly pending = new Map<
    number,
    { method: string; resolve: (v: unknown) => void; reject: (e: Error) => void }
  >();
  private stderr = "";
  private ended?: Error;
  private update: (sessionId: string, u: AcpUpdate) => void = () => {};
  private permission: (sessionId: string, call: AcpToolCall) => Promise<AcpPermission> = async () =>
    "deny";

  constructor(private readonly launch: AcpLaunch) {
    this.child = spawn(launch.path, launch.args, { cwd: launch.cwd, env: launch.env });
    createInterface({ input: this.child.stdout }).on("line", (l) => this.receive(l));
    createInterface({ input: this.child.stderr }).on("line", (l) => {
      launch.log(`[${launch.name} stderr] ${l}`);
      this.stderr = (this.stderr + l + "\n").slice(-STDERR_TAIL);
    });
    // A write to an agent that already exited fails here; the exit itself is what rejects the requests.
    this.child.stdin.on("error", () => {});
    this.child.on("error", (e) =>
      this.end(new Error(`${launch.name} could not start: ${e.message}`)),
    );
    this.child.on("exit", (code, signal) => {
      const tail = this.stderr.trim();
      this.end(
        new Error(
          `${launch.name} exited (${code ?? signal})${tail ? `: ${tail.split("\n").slice(-5).join(" | ")}` : ""}`,
        ),
      );
    });
  }

  async initialize(): Promise<AcpCapabilities> {
    return Capabilities.parse(await this.request("initialize", INITIALIZE)).agentCapabilities;
  }

  request(method: string, params: unknown): Promise<unknown> {
    if (this.ended) return Promise.reject(this.ended);
    const id = this.nextId++;
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    this.pending.set(id, { method, resolve, reject });
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    return promise;
  }

  onUpdate(listener: (sessionId: string, u: AcpUpdate) => void) {
    this.update = listener;
  }

  /** Who decides the agent's permission requests; every request is rejected until one is set. */
  onPermission(decide: (sessionId: string, call: AcpToolCall) => Promise<AcpPermission>) {
    this.permission = decide;
  }

  /** Stops the agent; pending requests reject. */
  close() {
    this.end(new Error(`${this.launch.name} closed`));
    this.child.kill();
  }

  private end(e: Error) {
    if (this.ended) return;
    this.ended = e;
    for (const p of this.pending.values()) p.reject(e);
    this.pending.clear();
  }

  private reply(id: number | string, outcome: { result: unknown } | { error: unknown }) {
    if (this.ended) return;
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, ...outcome }) + "\n");
  }

  private receive(line: string) {
    if (!line.trim()) return;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      this.launch.log(`[${this.launch.name}] not JSON on stdout: ${line.slice(0, 200)}`);
      return;
    }
    const m = Message.safeParse(raw);
    if (!m.success)
      return this.launch.log(`[${this.launch.name}] unreadable message: ${line.slice(0, 200)}`);
    const { id, method, params, result, error } = m.data;
    if (method === undefined) {
      if (typeof id !== "number") return;
      const p = this.pending.get(id);
      if (!p) return;
      this.pending.delete(id);
      if (error) p.reject(new AcpError(p.method, error.code, error.message));
      else p.resolve(result);
    } else if (id === undefined) {
      if (method === "session/update") this.notified(params);
    } else if (method === "session/request_permission") {
      void this.decide(id, params);
    } else {
      this.reply(id, { error: { code: -32601, message: `method not found: ${method}` } });
    }
  }

  private notified(params: unknown) {
    const n = Notification.safeParse(params);
    if (!n.success) return;
    const { sessionId, update } = n.data;
    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        const c = MessageChunk.safeParse(update);
        if (c.success && c.data.content.type === "text" && c.data.content.text)
          this.update(sessionId, {
            sessionUpdate: "agent_message_chunk",
            text: c.data.content.text,
            messageId: c.data.messageId ?? undefined,
          });
        return;
      }
      case "tool_call": {
        const call = AcpToolCall.safeParse(update);
        if (call.success) this.update(sessionId, { sessionUpdate: "tool_call", call: call.data });
        return;
      }
      case "usage_update": {
        const u = UsageUpdate.safeParse(update);
        if (u.success) this.update(sessionId, { sessionUpdate: "usage_update", ...u.data });
        return;
      }
    }
  }

  private async decide(id: number | string, params: unknown) {
    const req = PermissionRequest.safeParse(params);
    if (!req.success) {
      this.reply(id, { error: { code: -32602, message: "invalid permission request" } });
      return;
    }
    const { sessionId, toolCall, options } = req.data;
    let decision: AcpPermission;
    try {
      decision = await this.permission(sessionId, toolCall);
    } catch (e) {
      this.launch.log(`[${this.launch.name}] permission failed: ${(e as Error).message}`);
      decision = "deny";
    }
    const option = options.find(
      (o) => o.kind === (decision === "allow" ? "allow_once" : "reject_once"),
    );
    this.reply(id, {
      result: {
        outcome: option
          ? { outcome: "selected", optionId: option.optionId }
          : { outcome: "cancelled" },
      },
    });
  }
}

/** An MCP server entry of `session/new`: a stdio command, or an HTTP endpoint with its headers. */
export type AcpMcpServer =
  | { name: string; command: string; args: string[]; env: { name: string; value: string }[] }
  | { type: "http" | "sse"; name: string; url: string; headers: { name: string; value: string }[] };

const pairs = (r: Record<string, string> | undefined) =>
  Object.entries(r ?? {}).map(([name, value]) => ({ name, value }));

/**
 * The MCP servers of a session in ACP's form: the host's own endpoints (`servers`), each with its bearer token as a header, and
 * the integrations' stdio and HTTP servers. An in-process server cannot be named by a config; it reaches the agent as one of `servers`.
 */
export function acpMcpServers(
  servers: HostMcpServer[],
  integrations: Record<string, McpServerConfig> = {},
): AcpMcpServer[] {
  const out: AcpMcpServer[] = servers.map((s) => ({
    type: "http",
    name: s.name,
    url: s.url,
    headers: [{ name: "Authorization", value: `Bearer ${s.token}` }],
  }));
  for (const [name, c] of Object.entries(integrations)) {
    if (c.type === "http" || c.type === "sse")
      out.push({ type: c.type, name, url: c.url, headers: pairs(c.headers) });
    else if (c.type === undefined || c.type === "stdio")
      out.push({ name, command: c.command, args: c.args ?? [], env: pairs(c.env) });
  }
  return out;
}

/**
 * The models an ACP agent offers and the efforts of each: a throwaway session in `launch.cwd`, switched to every model in turn,
 * reading its `thought_level` option each time. A model without one has no efforts.
 */
export async function discoverCatalog(
  launch: AcpLaunch,
  timeoutMs = DISCOVERY_TIMEOUT_MS,
): Promise<{ models: HarnessModel[]; defaultModel: string | null }> {
  const client = new AcpClient(launch);
  const { promise: timedOut, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(
    reject,
    timeoutMs,
    new Error(`${launch.name} did not list its models within ${timeoutMs / 1000} s`),
  );
  try {
    return await Promise.race([listModels(client, launch.cwd), timedOut]);
  } finally {
    clearTimeout(timer);
    client.close();
  }
}

/** How long discovery may take before the harness counts as unavailable until the next ask; `agy` answers in about 1.5 s. */
const DISCOVERY_TIMEOUT_MS = 15_000;

async function listModels(
  client: AcpClient,
  cwd: string,
): Promise<{ models: HarnessModel[]; defaultModel: string | null }> {
  const can = await client.initialize();
  const session = AcpSession.parse(await client.request("session/new", { cwd, mcpServers: [] }));
  const sessionId = session.sessionId ?? "";
  const model = optionOf(session.configOptions, "model");
  if (!model) return { models: [], defaultModel: null };
  const models: HarnessModel[] = [];
  for (const choice of model.options) {
    const { configOptions } = AcpConfigResult.parse(
      await client.request("session/set_config_option", {
        sessionId,
        configId: model.id,
        value: choice.value,
      }),
    );
    const effort = optionOf(configOptions, "thought_level");
    models.push({
      id: choice.value,
      name: choice.name,
      efforts: effort?.options.map((o) => ({ id: o.value, name: o.name })) ?? [],
      defaultEffort: effort?.currentValue ?? null,
    });
  }
  if (can.sessionCapabilities?.close !== undefined)
    await client.request("session/close", { sessionId });
  return { models, defaultModel: model.currentValue ?? null };
}
