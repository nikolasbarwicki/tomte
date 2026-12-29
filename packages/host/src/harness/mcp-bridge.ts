import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  isJSONRPCErrorResponse,
  isJSONRPCRequest,
  isJSONRPCResultResponse,
  JSONRPCMessageSchema,
  type JSONRPCMessage,
  type JSONRPCRequest,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

/** An HTTP MCP server owned by the host; the token travels as a bearer header, never in argv. */
export interface HostMcpServer {
  name: string;
  url: string;
  token: string;
}

/** In-process MCP servers served over HTTP for one session; `close` stops serving them and closes the servers. */
export interface McpBridge {
  servers: HostMcpServer[];
  close(): Promise<void>;
}

class RequestTransport implements Transport {
  onmessage?: Transport["onmessage"];
  onclose?: () => void;
  onerror?: (e: Error) => void;
  private nextId = 0;
  private readonly waiting = new Map<number, (m: JSONRPCMessage) => void>();

  async start() {}

  async close() {
    this.onclose?.();
  }

  async send(m: JSONRPCMessage) {
    const answersCall = isJSONRPCResultResponse(m) || isJSONRPCErrorResponse(m);
    if (!answersCall || typeof m.id !== "number") return;
    this.waiting.get(m.id)?.(m);
    this.waiting.delete(m.id);
  }

  call(request: JSONRPCRequest): Promise<JSONRPCMessage> {
    const id = this.nextId++;
    const { promise, resolve } = Promise.withResolvers<JSONRPCMessage>();
    this.waiting.set(id, (m) => resolve({ ...m, id: request.id } as JSONRPCMessage));
    this.onmessage?.({ ...request, id });
    return promise;
  }

  post(m: JSONRPCMessage) {
    this.onmessage?.(m);
  }
}

const Body = z.union([JSONRPCMessageSchema, z.array(JSONRPCMessageSchema)]);

/**
 * Serves in-process MCP servers (the host's `remember` and `ask_user`, the built-in integrations) to an agent CLI that can only
 * reach a server by URL: one loopback HTTP listener for the session, a path per server, and a random bearer token. As on the
 * agent listener (ADR 0001), a request must name the bound address in `Host`, carry no `Origin` and present the token.
 */
export async function bridgeMcpServers(servers: Record<string, McpServer>): Promise<McpBridge> {
  const token = randomBytes(32).toString("hex");
  const expected = Buffer.from(`Bearer ${token}`);
  const routes = new Map<string, RequestTransport>();
  let host = "";

  const authorized = (header: string | undefined) => {
    const got = Buffer.from(header ?? "");
    return got.length === expected.length && timingSafeEqual(got, expected);
  };

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const deny = (status: number, message: string) => res.writeHead(status).end(message);
    if (req.headers.host !== host) return deny(403, "wrong host");
    if (req.headers.origin !== undefined) return deny(403, "cross-origin requests are refused");
    if (!authorized(req.headers.authorization)) return deny(401, "unauthorized");
    if (req.method !== "POST") return deny(405, "POST only");
    const route = routes.get(
      decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname.slice(1)),
    );
    if (!route) return deny(404, "no such server");
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    let body: z.infer<typeof Body>;
    try {
      body = Body.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    } catch {
      return deny(400, "not a JSON-RPC message");
    }
    const messages = Array.isArray(body) ? body : [body];
    for (const m of messages) if (!isJSONRPCRequest(m)) route.post(m);
    const answers = await Promise.all(messages.filter(isJSONRPCRequest).map((m) => route.call(m)));
    if (answers.length === 0) return res.writeHead(202).end();
    res
      .writeHead(200, { "content-type": "application/json" })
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
  for (const [name, server] of Object.entries(servers)) {
    const route = new RequestTransport();
    await server.connect(route);
    routes.set(name, route);
  }
  return {
    servers: Object.keys(servers).map((name) => ({
      name,
      url: `http://${host}/${encodeURIComponent(name)}`,
      token,
    })),
    async close() {
      listener.closeAllConnections();
      listener.close();
      await Promise.all(Object.values(servers).map((s) => s.close()));
    },
  };
}
