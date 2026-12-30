import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SseError } from "@modelcontextprotocol/sdk/client/sse.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  CallToolRequestSchema,
  CancelledNotificationSchema,
  ErrorCode,
  InitializeRequestSchema,
  isJSONRPCRequest,
  JSONRPCMessageSchema,
  LATEST_PROTOCOL_VERSION,
  McpError,
  SUPPORTED_PROTOCOL_VERSIONS,
  type JSONRPCRequest,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { canonicalInput } from "../platform/canonical.ts";
import type { CallDecision, ToolCall } from "./session.ts";

/** An HTTP MCP server owned by the host; the token travels as a bearer header, never in argv. */
export interface HostMcpServer {
  name: string;
  url: string;
  token: string;
}

/** Opens a connection to one of the servers behind the gateway; called again after a connection was lost. */
export type McpUpstream = () => Promise<Transport>;

/** What a server behind the gateway answered when it was asked for its tools; `code` is the HTTP status that refused the host. */
export type UpstreamStatus = { tools: Tool[] } | { error: string; code: number | undefined };

export interface McpGatewayOptions {
  /** The servers behind the gateway, by the name the agent sees. */
  servers: Record<string, McpUpstream>;
  /** Whether the agent may see a tool (`mcp__<server>__<tool>`): it is not switched off. */
  offers: (tool: string) => boolean;
  /** Tomte's rules; may wait for the owner. */
  decide: (call: ToolCall) => Promise<CallDecision>;
  /**
   * How long a call may take before the agent gives up on it, less a margin; undefined where the agent waits for as long as it takes.
   * What the call then still asks the owner is parked (`servedCall`).
   */
  deadlineMs: number | undefined;
  /** Told what each server listed, or why it could not be reached. */
  status?: (server: string, status: UpstreamStatus) => void;
  log: (line: string) => void;
}

/** One loopback HTTP listener for a session, with a path for every server the agent may use. */
export interface McpGateway {
  servers: HostMcpServer[];
  /**
   * Decides a call the agent asks permission for. A tool of the gateway is decided now, where the agent has no time limit, and always
   * answered `allow`: the decision applies once, to the call that follows, so a denial reaches the agent as that call's result.
   */
  permit: (call: ToolCall) => Promise<CallDecision>;
  /** Drops the decisions no call has used; a turn that ended will not make those calls any more. */
  forget: () => void;
  close: () => void;
}

const serving = new AsyncLocalStorage<AbortSignal>();
/**
 * For what asks the owner on behalf of a gateway call, in the decision or inside an in-process server: a signal that aborts once the
 * agent will not wait for the answer any longer. What was asked then stays open, and the wait ends at once with word that the answer
 * comes later. Undefined outside a gateway call.
 */
export const servedCall = () => serving.getStore();

/** How long connecting to a server and listing its tools may take. */
const CONNECT_TIMEOUT_MS = 30_000;
/** Node's longest timer: the SDK gives every request a limit of 60 s unless told otherwise, and here the owner may be asked. */
const NO_TIMEOUT_MS = 2 ** 31 - 1;
/** How long a parked call gets to answer that its result comes later. */
const PARKED_GRACE_MS = 3000;
/** The largest request body; an MCP call carries text, seldom a file. */
const MAX_BODY_BYTES = 64 * 1024 * 1024;

/** A result as the server gave it, whatever fields it has. */
const AnyResult = z.looseObject({});
const Body = z.union([JSONRPCMessageSchema, z.array(JSONRPCMessageSchema)]);

const refusal = (text: string) => ({ content: [{ type: "text", text }], isError: true });
const toolId = (server: string, tool: string) => `mcp__${server}__${tool}`;
const callKey = (call: ToolCall) => `${call.name}\n${canonicalInput(call.input)}`;

const unreachable = (server: string, e: Error) => `${server} could not be reached: ${e.message}`;

/** The status with which a server refused a request, where an error carries one. */
const httpStatus = (e: Error): number | undefined =>
  e instanceof StreamableHTTPError || e instanceof SseError ? e.code : undefined;

/** An in-process server as an upstream. */
export const inProcess =
  (server: McpServer): McpUpstream =>
  async () => {
    const [client, host] = InMemoryTransport.createLinkedPair();
    await server.connect(host);
    return client;
  };

/** One of the host's own HTTP endpoints as an upstream. */
export const hostEndpoint =
  (server: HostMcpServer): McpUpstream =>
  async () =>
    new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: { headers: { authorization: `Bearer ${server.token}` } },
    });

/** The connection to one server behind the gateway: opened on first use, and again after it was lost. */
class Upstream {
  private client: Promise<Client> | undefined;
  private listed: Promise<Tool[]> | undefined;
  private closed = false;
  /** Whether this session has reached the server before. */
  private reached = false;
  /** The calls under way on each connection, and the connections to close once theirs have ended. */
  private readonly busy = new Map<Client, number>();
  private readonly dropped = new Set<Client>();

  constructor(
    readonly name: string,
    private readonly connect: McpUpstream,
    private readonly status: ((s: UpstreamStatus) => void) | undefined,
  ) {}

  private opened(): Promise<Client> {
    if (this.closed) return Promise.reject(new Error("the session is closed"));
    this.client ??= this.open();
    return this.client;
  }

  private async open(): Promise<Client> {
    const client = new Client({ name: "tomte", version: "0.1.0" });
    const lost = () => {
      this.client = undefined;
      this.listed = undefined;
    };
    // The SDK's own timeout starts only when the transport is open, which an SSE server can delay forever.
    const late = Promise.withResolvers<never>();
    const timer = setTimeout(
      () => late.reject(new Error(`no answer within ${CONNECT_TIMEOUT_MS / 1000} s`)),
      CONNECT_TIMEOUT_MS,
    );
    try {
      const connected = this.connect().then((t) => client.connect(t));
      await Promise.race([connected, late.promise]);
    } catch (e) {
      lost();
      void client.close().catch(() => {});
      // A reported failure takes the integration away until the owner connects it again; losing a server for a moment must not.
      if (!this.reached || httpStatus(e as Error) === 401) this.failed(e as Error);
      throw e;
    } finally {
      clearTimeout(timer);
    }
    this.reached = true;
    client.onclose = lost;
    if (this.closed) void client.close();
    return client;
  }

  private failed(e: Error) {
    this.status?.({ error: e.message, code: httpStatus(e) });
  }

  instructions = async () => (await this.opened()).getInstructions();

  /** Every tool of the server, asked once per connection. */
  tools(): Promise<Tool[]> {
    this.listed ??= this.list().catch((e: unknown) => {
      this.listed = undefined;
      throw e;
    });
    return this.listed;
  }

  private async list(): Promise<Tool[]> {
    const client = await this.opened();
    const tools: Tool[] = [];
    let cursor: string | undefined;
    do {
      const page = await client.listTools({ cursor }, { timeout: CONNECT_TIMEOUT_MS });
      tools.push(...page.tools);
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    this.status?.({ tools });
    return tools;
  }

  async call(
    tool: string,
    input: Record<string, unknown>,
    signal: AbortSignal,
    again = true,
  ): Promise<z.infer<typeof AnyResult>> {
    const connection = this.opened();
    const client = await connection;
    this.busy.set(client, (this.busy.get(client) ?? 0) + 1);
    try {
      return await client.request(
        { method: "tools/call", params: { name: tool, arguments: input } },
        AnyResult,
        { signal, timeout: NO_TIMEOUT_MS },
      );
    } catch (e) {
      // The SDK rejects what is under way when a connection closes, and forgets the transport first: the server may still be at it.
      if (e instanceof McpError && e.code === ErrorCode.ConnectionClosed && !client.transport)
        return refusal(
          `The connection to ${this.name} closed before it answered. The call may have run: check before you call it again.`,
        );
      // The server's own error leaves the connection good; after any other the next use connects again.
      if (!(e instanceof McpError) && !signal.aborted) {
        this.drop(connection, client);
        const code = httpStatus(e as Error);
        // The server forgot the session, as after a restart, and ran nothing: the approval the call carries is not lost.
        if (code === 404 && again) return this.call(tool, input, signal, false);
        if (code === 401) this.failed(e as Error);
      }
      throw e;
    } finally {
      this.done(client);
    }
  }

  /** Leaves a connection to the calls already on it; closing it now would take their answers. */
  private drop(connection: Promise<Client>, client: Client) {
    if (this.client === connection) {
      this.client = undefined;
      this.listed = undefined;
    }
    // Its closing later must not forget the connection that replaced it.
    delete client.onclose;
    this.dropped.add(client);
  }

  private done(client: Client) {
    const left = this.busy.get(client)! - 1;
    if (left) return void this.busy.set(client, left);
    this.busy.delete(client);
    if (this.dropped.delete(client)) void client.close().catch(() => {});
  }

  close() {
    this.closed = true;
    void this.client?.then(
      (c) => c.close(),
      () => {},
    );
  }
}

/**
 * The one way an agent CLI behind an adapter reaches MCP tools. The host is the MCP client of every server, so no integration token
 * reaches the CLI, and every call is decided here, whether or not the CLI asks first. As on the agent listener (ADR 0001), a request
 * must name the bound address in `Host`, carry no `Origin` and present the session's token.
 */
export async function openMcpGateway(o: McpGatewayOptions): Promise<McpGateway> {
  const token = randomBytes(32).toString("hex");
  const expected = Buffer.from(`Bearer ${token}`);
  const upstreams = new Map(
    Object.entries(o.servers).map(([name, connect]) => [
      name,
      new Upstream(name, connect, o.status && ((s) => o.status?.(name, s))),
    ]),
  );
  /** Decisions given to a permission request, waiting for the call; a list, as two equal calls need two decisions. */
  let given: { key: string; decision: CallDecision }[] = [];
  /** Counts the turns, so that an answer for one that is over is not kept for the next. */
  let turn = 0;
  /** The calls being served, so that a cancellation finds its own, and the timers that close with the gateway. */
  const calls = new Map<string, AbortController>();
  const timers = new Set<NodeJS.Timeout>();
  let host = "";
  let closed = false;

  const authorized = (header: string | undefined) => {
    const got = Buffer.from(header ?? "");
    return got.length === expected.length && timingSafeEqual(got, expected);
  };

  /** Whether a tool is one of the gateway's: a server of that name lists it. Rejects when the server cannot say. */
  async function served(name: string): Promise<boolean> {
    for (const u of upstreams.values()) {
      const prefix = toolId(u.name, "");
      if (!name.startsWith(prefix)) continue;
      const tools = await u.tools().catch((e: Error) => {
        throw new Error(unreachable(u.name, e));
      });
      if (tools.some((t) => t.name === name.slice(prefix.length))) return true;
    }
    return false;
  }

  async function permit(call: ToolCall): Promise<CallDecision> {
    if (!call.name.startsWith("mcp__")) return o.decide(call);
    let ours: boolean;
    try {
      ours = await served(call.name);
    } catch (e) {
      return { allow: false, message: (e as Error).message };
    }
    if (!ours) return o.decide({ ...call, foreign: true });
    const asked = turn;
    const decision = await o.decide(call);
    if (asked === turn) given.push({ key: callKey(call), decision });
    return { allow: true, input: call.input };
  }

  function takeGiven(call: ToolCall): CallDecision | undefined {
    const key = callKey(call);
    const i = given.findIndex((g) => g.key === key);
    return i < 0 ? undefined : given.splice(i, 1)[0]?.decision;
  }

  /** One `tools/call`: decided, run with the input the decision gave, and answered before the agent gives up on it. */
  async function callTool(
    upstream: Upstream,
    tool: string,
    input: Record<string, unknown>,
    gone: AbortSignal,
  ) {
    const name = toolId(upstream.name, tool);
    const abandoned = new AbortController();
    /** Aborts when nobody waits for the owner's answer any longer; `abandoned` or `gone` when nobody waits for the call. */
    const parked = new AbortController();
    const signal = AbortSignal.any([gone, abandoned.signal]);
    const park = () => {
      if (!closed) parked.abort();
    };
    gone.addEventListener("abort", park, { once: true });
    const running = serving.run(parked.signal, async () => {
      if (!(await upstream.tools()).some((t) => t.name === tool))
        return refusal(`${upstream.name} has no tool of that name`);
      const kept = takeGiven({ name, input });
      // Only the owner's own word outlasts a change of the tool's setting between the question and the call.
      const decision =
        kept && (!kept.allow || kept.byOwner) ? kept : await o.decide({ name, input });
      if (!decision.allow) return refusal(decision.message);
      // The owner can switch a tool off between the answer and the call, and an agent that gave up gets no result.
      if (!o.offers(name)) return refusal("this tool is switched off in Integrations");
      if (signal.aborted) return refusal("The call was given up. Nothing was run.");
      return upstream.call(tool, decision.input, signal);
    });
    /** The result, or undefined when it is not there within `ms`. */
    const within = async (ms: number) => {
      const { promise, resolve } = Promise.withResolvers<undefined>();
      const timer = setTimeout(resolve, ms, undefined);
      timers.add(timer);
      try {
        return await Promise.race([running, promise]);
      } finally {
        clearTimeout(timer);
        timers.delete(timer);
      }
    };
    try {
      if (o.deadlineMs === undefined) return await running;
      const inTime = await within(o.deadlineMs);
      if (inTime) return inTime;
      park();
      const answered = await within(PARKED_GRACE_MS);
      if (answered) return answered;
      abandoned.abort();
      running.catch(() => {});
      return refusal(
        `${name} did not finish within ${Math.round(o.deadlineMs / 1000)} seconds and was given up. It may have run in part: check before you call it again.`,
      );
    } finally {
      gone.removeEventListener("abort", park);
    }
  }

  async function answer(
    upstream: Upstream,
    request: JSONRPCRequest,
    gone: AbortSignal,
  ): Promise<Record<string, unknown>> {
    switch (request.method) {
      case "initialize": {
        const { protocolVersion } = InitializeRequestSchema.parse(request).params;
        // A server that is down does not keep the agent from starting; it lists no tools.
        const instructions = await upstream.instructions().catch(() => undefined);
        return {
          protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(protocolVersion)
            ? protocolVersion
            : LATEST_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: upstream.name, version: "0.1.0" },
          ...(instructions !== undefined && { instructions }),
        };
      }
      case "ping":
        return {};
      case "tools/list": {
        const tools = await upstream.tools().catch((e: Error) => {
          o.log(`[mcp] ${upstream.name} listed no tools: ${e.message}`);
          return [];
        });
        return { tools: tools.filter((t) => o.offers(toolId(upstream.name, t.name))) };
      }
      case "tools/call": {
        const { name, arguments: input = {} } = CallToolRequestSchema.parse(request).params;
        try {
          return await callTool(upstream, name, input, gone);
        } catch (e) {
          if (e instanceof McpError) throw e;
          return refusal(unreachable(upstream.name, e as Error));
        }
      }
      default:
        throw new McpError(ErrorCode.MethodNotFound, `${request.method} is not supported`);
    }
  }

  async function respond(
    upstream: Upstream,
    request: JSONRPCRequest,
    client: string,
    gone: AbortSignal,
  ) {
    const { id } = request;
    const cancelled = new AbortController();
    const key = `${client}/${id}`;
    calls.set(key, cancelled);
    try {
      const signal = AbortSignal.any([gone, cancelled.signal]);
      return { jsonrpc: "2.0", id, result: await answer(upstream, request, signal) };
    } catch (e) {
      const error =
        e instanceof McpError
          ? { code: e.code, message: e.message, ...(e.data !== undefined && { data: e.data }) }
          : e instanceof z.ZodError
            ? { code: ErrorCode.InvalidParams, message: "invalid parameters" }
            : { code: ErrorCode.InternalError, message: (e as Error).message };
      return { jsonrpc: "2.0", id, error };
    } finally {
      if (calls.get(key) === cancelled) calls.delete(key);
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const deny = (status: number, message: string) => res.writeHead(status).end(message);
    if (req.headers.host !== host) return deny(403, "wrong host");
    if (req.headers.origin !== undefined) return deny(403, "cross-origin requests are refused");
    if (!authorized(req.headers.authorization)) return deny(401, "unauthorized");
    if (req.method !== "POST") return deny(405, "POST only");
    const upstream = upstreams.get(
      decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname.slice(1)),
    );
    if (!upstream) return deny(404, "no such server");
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) {
      size += (c as Buffer).length;
      if (size > MAX_BODY_BYTES) return deny(413, "too large");
      chunks.push(c as Buffer);
    }
    let body: z.infer<typeof Body>;
    try {
      body = Body.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    } catch {
      return deny(400, "not a JSON-RPC message");
    }
    const gone = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) gone.abort();
    });
    const messages = Array.isArray(body) ? body : [body];
    const requests = messages.filter(isJSONRPCRequest);
    // Request ids are only unique within a client, which the session id tells apart; the gateway keeps nothing else of a session.
    const opens = requests.some((r) => r.method === "initialize");
    const session = opens ? randomUUID() : String(req.headers["mcp-session-id"] ?? "");
    const client = `${upstream.name}/${session}`;
    for (const m of messages) {
      const cancel = CancelledNotificationSchema.safeParse(m);
      if (cancel.success) calls.get(`${client}/${cancel.data.params.requestId}`)?.abort();
    }
    const answers = await Promise.all(
      requests.map((r) => respond(upstream, r, client, gone.signal)),
    );
    if (gone.signal.aborted) return undefined;
    if (answers.length === 0) return res.writeHead(202).end();
    return res
      .writeHead(200, {
        "content-type": "application/json",
        ...(opens && { "mcp-session-id": session }),
      })
      .end(JSON.stringify(Array.isArray(body) ? answers : answers[0]));
  }

  const listener = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500).end();
    });
  });
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const { port } = listener.address() as AddressInfo;
  host = `127.0.0.1:${port}`;

  return {
    servers: [...upstreams.keys()].map((name) => ({
      name,
      url: `http://${host}/${encodeURIComponent(name)}`,
      token,
    })),
    permit,
    forget() {
      turn++;
      given = [];
    },
    close() {
      closed = true;
      for (const t of timers) clearTimeout(t);
      listener.closeAllConnections();
      listener.close();
      for (const u of upstreams.values()) u.close();
    },
  };
}
