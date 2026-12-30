import type { HarnessModel } from "@tomte/contract/api";
import { z } from "zod";

import type { SessionSpec } from "./adapter.ts";
import { INVALID_PARAMS, JsonRpcChild, RpcError, type ChildLaunch } from "./json-rpc-child.ts";
import type { HostMcpServer } from "./mcp-gateway.ts";
import type { ToolCall } from "./session.ts";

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
  | { sessionUpdate: "tool_call" | "tool_call_update"; call: AcpToolCall }
  /** `cost` is the whole session's so far, in US dollars. */
  | { sessionUpdate: "usage_update"; used: number; size: number; cost: number | undefined };

/** The host's answer to an agent's permission request: allow once or reject once; it never grants a tool for the rest of the session. */
export type AcpPermission = "allow" | "deny";

/** What one ACP agent CLI needs beyond the protocol: how it is started, where the system prompt goes, and how its tools map to the names the host decides on. */
export interface AcpProfile {
  /** The harness's name, as error messages and the log say it. */
  name: string;
  /** The launch arguments, given the harness's private configuration folder. */
  args(home: string): string[];
  /** Puts the private folder in order: what someone but Tomte left there could change a session. Called before each prompt too. */
  tidy?(home: string): void;
  /** The only version whose way of asking the adapter was written for; any other is refused. */
  onlyVersion?: string;
  /** The id of the effort option, for an agent that may send no category with it. */
  effortOption?: string;
  /** The environment the agent runs with, read whenever it starts. */
  env(home: string): Record<string, string | undefined>;
  /** The mode in which the agent asks before every command and tool call. */
  askMode: string;
  /** Set when a `tool_call` comes before its input, which the first update of it then holds. */
  lateInput?: true;
  /** Set when two processes that start at once on the same private home can break each other. */
  startsAlone?: true;
  /** Set when closing must also end the processes the agent started. */
  ownsGroup?: true;
  /** What one session needs: the host's instructions and MCP servers, in the way the agent takes them. */
  setup(spec: SessionSpec): AcpSetup;
  /** A tool call under the name and input Tomte's rules decide on. */
  canonicalTool(call: AcpToolCall, cwd: string): ToolCall;
  /** The text as sent, for an agent that would take some messages for commands of its own. */
  promptText?(text: string): string;
}

interface AcpSetup {
  /** Added to the profile's environment. */
  env?: Record<string, string>;
  /** `session/new`'s `mcpServers`. */
  mcpServers: unknown[];
  /** `session/new`'s `_meta`. */
  meta?: Record<string, unknown>;
  /** Removes what the setup wrote, once the session is closed. */
  dispose?: () => void;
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
type AcpConfigOption = z.infer<typeof ConfigOption>;

/** The option of a category (`model`, `thought_level`), if the agent offers one. */
export const optionOf = (options: AcpConfigOption[], category: string) =>
  options.find((o) => o.category === category);

/** The effort option, by its category or, from an agent that gives it none, by the `effortOption` id of the profile. */
export const effortOf = (options: AcpConfigOption[], id: string | undefined) =>
  optionOf(options, "thought_level") ?? options.find((o) => o.category == null && o.id === id);

const Capabilities = z.object({
  agentCapabilities: z
    .object({
      loadSession: z.boolean().optional(),
      sessionCapabilities: z
        .object({ resume: z.unknown().optional(), close: z.unknown().optional() })
        .optional(),
    })
    .default({}),
  agentInfo: z.object({ version: z.string() }).nullish().catch(undefined),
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
      totalTokens: z.number().nullish(),
      cachedReadTokens: z.number().nullish(),
      cachedWriteTokens: z.number().nullish(),
    })
    .nullish(),
});

const Notification = z.object({
  sessionId: z.string(),
  update: z.object({ sessionUpdate: z.string() }).loose(),
});
const MessageChunk = z.object({
  content: z.object({ type: z.string(), text: z.string().optional() }),
  messageId: z.string().nullish(),
});
const UsageUpdate = z.object({
  used: z.number(),
  size: z.number(),
  cost: z
    .object({ amount: z.number(), currency: z.literal("USD") })
    .optional()
    .catch(undefined),
});
const PermissionRequest = z.object({
  sessionId: z.string(),
  toolCall: AcpToolCall,
  options: z.array(z.object({ optionId: z.string(), kind: z.string() })),
});

/** The `initialize` request every client sends first: protocol version 1, and no file system or terminal of the client's to offer. */
const INITIALIZE = { protocolVersion: 1, clientCapabilities: {} };

const ANSWER_TIMEOUT_MS = 60_000;

/** `onlyVersion` and `effortOption` as in the profile. */
export type AcpLaunch = ChildLaunch & {
  onlyVersion?: string | undefined;
  effortOption?: string | undefined;
};

/**
 * One ACP agent CLI. The agent's `session/update` notifications go to `onUpdate`, and its permission requests to `onPermission`. Any
 * other request of the agent's is refused as unknown.
 */
export class AcpClient {
  private readonly rpc: JsonRpcChild;
  private update: (sessionId: string, u: AcpUpdate) => void = () => {};
  private permission: (sessionId: string, call: AcpToolCall) => Promise<AcpPermission> = async () =>
    "deny";

  constructor(private readonly launch: AcpLaunch) {
    this.rpc = new JsonRpcChild(launch, {
      notified: (method, params) => {
        if (method === "session/update") this.notified(params);
      },
      asked: (method, params) =>
        method === "session/request_permission" ? this.decide(params) : undefined,
    });
  }

  async initialize(): Promise<AcpCapabilities> {
    const { agentCapabilities, agentInfo } = Capabilities.parse(
      await this.request("initialize", INITIALIZE),
    );
    const { name, path, onlyVersion } = this.launch;
    if (onlyVersion !== undefined && agentInfo?.version !== onlyVersion)
      throw new Error(
        `${path} is ${name} ${agentInfo?.version ?? "of an unknown version"}, and Tomte only knows that ${onlyVersion} asks before every command. Install ${name} ${onlyVersion} from Settings.`,
      );
    return agentCapabilities;
  }

  /** Asks for what the agent answers at once; it is stopped when it does not. */
  async request(method: string, params: unknown): Promise<unknown> {
    const { promise: late, reject } = Promise.withResolvers<never>();
    const timer = setTimeout(() => {
      reject(
        new Error(
          `${this.launch.name} did not answer ${method} within ${ANSWER_TIMEOUT_MS / 1000} s`,
        ),
      );
      void this.close();
    }, ANSWER_TIMEOUT_MS);
    try {
      return await Promise.race([this.rpc.request(method, params), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Runs a turn, which may take as long as it likes. */
  prompt(params: { sessionId: string; prompt: { type: "text"; text: string }[] }) {
    return this.rpc.request("session/prompt", params);
  }

  onUpdate(listener: (sessionId: string, u: AcpUpdate) => void) {
    this.update = listener;
  }

  /** Who decides the agent's permission requests; every request is rejected until one is set. */
  onPermission(decide: (sessionId: string, call: AcpToolCall) => Promise<AcpPermission>) {
    this.permission = decide;
  }

  get ended() {
    return this.rpc.ended;
  }

  /** Stops the agent; pending requests reject. */
  close() {
    return this.rpc.close();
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
      case "tool_call":
      case "tool_call_update": {
        const call = AcpToolCall.safeParse(update);
        if (call.success)
          this.update(sessionId, { sessionUpdate: update.sessionUpdate, call: call.data });
        return;
      }
      case "usage_update": {
        const u = UsageUpdate.safeParse(update);
        if (u.success)
          this.update(sessionId, {
            sessionUpdate: "usage_update",
            ...u.data,
            cost: u.data.cost?.amount,
          });
        return;
      }
    }
  }

  private async decide(params: unknown) {
    const req = PermissionRequest.safeParse(params);
    if (!req.success)
      throw new RpcError("session/request_permission", INVALID_PARAMS, "invalid parameters");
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
    return {
      outcome: option
        ? { outcome: "selected", optionId: option.optionId }
        : { outcome: "cancelled" },
    };
  }
}

/** The session's MCP servers as `session/new` takes them, each with its bearer token as a header. */
export const acpMcpServers = (servers: HostMcpServer[]) =>
  servers.map((s) => ({
    type: "http",
    name: s.name,
    url: s.url,
    headers: [{ name: "Authorization", value: `Bearer ${s.token}` }],
  }));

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
    return await Promise.race([listModels(client, launch), timedOut]);
  } finally {
    clearTimeout(timer);
    void client.close();
  }
}

/** How long discovery may take before the harness counts as unavailable until the next ask; `agy` answers in about 1.5 s. */
const DISCOVERY_TIMEOUT_MS = 15_000;

async function listModels(
  client: AcpClient,
  { cwd, effortOption }: AcpLaunch,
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
    const effort = effortOf(configOptions, effortOption);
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
