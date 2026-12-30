import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { request } from "node:http";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";

import {
  inProcess,
  hostEndpoint,
  openMcpGateway,
  servedCall,
  type McpGateway,
  type McpGatewayOptions,
  type McpUpstream,
} from "./mcp-gateway.ts";
import type { CallDecision, ToolCall } from "./session.ts";

const allow = (input: Record<string, unknown>): CallDecision => ({ allow: true, input });
const byOwner = (input: Record<string, unknown>): CallDecision => ({
  allow: true,
  input,
  byOwner: true,
});

let gateway: McpGateway | undefined;
let agent: Client | undefined;
let ran: unknown[];
let decided: ToolCall[];
beforeEach(() => {
  ran = [];
  decided = [];
});
afterEach(async () => {
  await agent?.close();
  gateway?.close();
  agent = undefined;
  gateway = undefined;
});

/** A server with a tool that writes down what it was sent, and one that never ends. */
function probe(): McpUpstream {
  const server = new McpServer({ name: "probe", version: "1.0.0" }, { instructions: "Be kind." });
  server.registerTool(
    "send",
    {
      description: "Send a message",
      inputSchema: { to: z.string(), body: z.string().optional() },
      outputSchema: { sent: z.number() },
      annotations: { destructiveHint: true, title: "Send" },
    },
    async (input) => {
      ran.push(input);
      return {
        content: [
          { type: "text", text: "sent" },
          { type: "resource_link", uri: "mail:1", name: "mail" },
          { type: "image", data: "aGk=", mimeType: "image/png" },
        ],
        structuredContent: { sent: ran.length },
      };
    },
  );
  server.registerTool("hang", {}, () => new Promise(() => {}));
  return inProcess(server);
}

async function open(o: Partial<McpGatewayOptions> = {}) {
  gateway = await openMcpGateway({
    servers: { probe: probe() },
    offers: () => true,
    decide: async (call) => {
      decided.push(call);
      return allow(call.input);
    },
    deadlineMs: undefined,
    log: () => {},
    ...o,
  });
  const { url, token } = gateway.servers[0]!;
  agent = new Client({ name: "agent", version: "1" });
  await agent.connect(
    new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  );
  return { gateway, agent };
}

const call = (name = "send", args: Record<string, unknown> = { to: "anna" }) =>
  agent!.callTool({ name, arguments: args });
const textOf = (r: unknown) =>
  (r as { content: { text?: string }[] }).content.map((c) => c.text ?? "").join("");

describe("what the agent sees of a server", () => {
  test("its instructions, its tools with their schemas and annotations, and its results, unchanged", async () => {
    const { agent } = await open();
    expect(agent.getInstructions()).toBe("Be kind.");
    const tool = (await agent.listTools()).tools.find((t) => t.name === "send");
    expect(tool).toMatchObject({
      description: "Send a message",
      annotations: { destructiveHint: true, title: "Send" },
      inputSchema: { required: ["to"] },
      outputSchema: { required: ["sent"] },
    });
    expect(await call()).toEqual({
      content: [
        { type: "text", text: "sent" },
        { type: "resource_link", uri: "mail:1", name: "mail" },
        { type: "image", data: "aGk=", mimeType: "image/png" },
      ],
      structuredContent: { sent: 1 },
    });
  });

  test("no tool that is switched off, which does not run when the agent calls it all the same", async () => {
    const { agent } = await open({ offers: (tool) => tool !== "mcp__probe__send" });
    expect((await agent.listTools()).tools.map((t) => t.name)).toEqual(["hang"]);
    const r = await call();
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("switched off");
    expect(ran).toEqual([]);
  });

  test("a server that cannot be reached has no tools, its card is told why, and it is tried again", async () => {
    const told: unknown[] = [];
    let up = false;
    const good = probe();
    const { agent } = await open({
      servers: {
        probe: () => (up ? good() : Promise.reject(new Error("connection refused"))),
      },
      status: (server, s) => told.push([server, "error" in s ? s.error : s.tools.length]),
    });
    expect((await agent.listTools()).tools).toEqual([]);
    expect(told).toContainEqual(["probe", "connection refused"]);
    expect(textOf(await call())).toContain("probe could not be reached: connection refused");
    up = true;
    expect((await agent.listTools()).tools).toHaveLength(2);
    expect(told.at(-1)).toEqual(["probe", 2]);
  });

  test("a server lost during the session and not reached again keeps its card, unless it refuses the credential", async () => {
    const told: unknown[] = [];
    let down: Error | undefined;
    let transport: Awaited<ReturnType<McpUpstream>> | undefined;
    const good = probe();
    await open({
      servers: {
        probe: async () => {
          if (down) throw down;
          return (transport = await good());
        },
      },
      status: (_, s) => told.push("error" in s ? [s.error, s.code] : "connected"),
    });
    await call();
    down = new Error("connection refused");
    await transport!.close();
    expect(textOf(await call())).toContain("probe could not be reached: connection refused");
    expect(told).toEqual(["connected"]);
    down = new StreamableHTTPError(401, "go away");
    await call();
    expect(told.at(-1)).toEqual([expect.stringContaining("go away"), 401]);
  });

  test("a wrong token, a page's request and a request for another host are refused", async () => {
    const { gateway } = await open();
    const { url, token } = gateway.servers[0]!;
    const status = (headers: Record<string, string>, path = url) => {
      const { promise, resolve, reject } = Promise.withResolvers<number | undefined>();
      const req = request(
        path,
        { method: "POST", headers: { authorization: `Bearer ${token}`, ...headers } },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      );
      req.on("error", reject);
      req.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }));
      return promise;
    };
    expect(await status({})).toBe(200);
    expect(await status({ authorization: "Bearer nope" })).toBe(401);
    expect(await status({ origin: "http://evil.example" })).toBe(403);
    expect(await status({ host: "evil.example" })).toBe(403);
    expect(await status({}, `${url}2`)).toBe(404);
  });
});

describe("a call the agent did not ask about", () => {
  test("is decided before it runs, and runs with the input the owner approved", async () => {
    await open({
      decide: async (c) => {
        decided.push(c);
        return allow({ ...c.input, body: "added by the host" });
      },
    });
    await call();
    expect(decided).toEqual([{ name: "mcp__probe__send", input: { to: "anna" } }]);
    expect(ran).toEqual([{ to: "anna", body: "added by the host" }]);
  });

  test("that is denied does not run, and its result says why", async () => {
    await open({ decide: async () => ({ allow: false, message: "user declined: too late" }) });
    expect(await call()).toEqual({
      content: [{ type: "text", text: "user declined: too late" }],
      isError: true,
    });
    expect(ran).toEqual([]);
  });
});

describe("a call the agent asked about first", () => {
  const ask = (to = "anna", name = "mcp__probe__send") => gateway!.permit({ name, input: { to } });

  test("is decided once, whatever the order of its keys", async () => {
    await open({
      decide: async (c) => {
        decided.push(c);
        return byOwner(c.input);
      },
    });
    await gateway!.permit({ name: "mcp__probe__send", input: { to: "anna", body: "x" } });
    await call("send", { body: "x", to: "anna" });
    expect(decided).toHaveLength(1);
    expect(ran).toHaveLength(1);
  });

  test("covers one call: a second equal one is decided again, and so is one with another input", async () => {
    const answers = [byOwner({ to: "anna" })];
    await open({
      decide: async (c) => {
        decided.push(c);
        return answers.shift() ?? { allow: false, message: "no" };
      },
    });
    await ask();
    // The call with the other input comes first, so it would take the decision if the input did not count.
    expect((await call("send", { to: "bob" })).isError).toBe(true);
    expect(ran).toEqual([]);
    const results = await Promise.all([call(), call()]);
    expect(results.filter((r) => r.isError)).toHaveLength(1);
    expect(decided).toHaveLength(3);
    expect(ran).toEqual([{ to: "anna" }]);
  });

  test("is answered allow when denied, and the denial is the result of the call", async () => {
    await open({ decide: async () => ({ allow: false, message: "not today" }) });
    expect(await ask()).toEqual({ allow: true, input: { to: "anna" } });
    expect(textOf(await call())).toBe("not today");
    expect(ran).toEqual([]);
  });

  test("does not run when its tool was switched off meanwhile", async () => {
    let on = true;
    await open({ offers: () => on });
    await ask();
    on = false;
    expect(textOf(await call())).toContain("switched off");
    expect(ran).toEqual([]);
  });

  test("loses its decision when the turn ends without the call, also one that comes after the end", async () => {
    const late = Promise.withResolvers<CallDecision>();
    const answers: (CallDecision | Promise<CallDecision>)[] = [
      byOwner({ to: "anna" }),
      { allow: false, message: "no" },
      late.promise,
    ];
    await open({ decide: async () => answers.shift() ?? { allow: false, message: "no" } });
    await ask();
    gateway!.forget();
    expect((await call()).isError).toBe(true);
    const asked = ask();
    await Bun.sleep(10);
    gateway!.forget();
    late.resolve(byOwner({ to: "anna" }));
    await asked;
    expect((await call()).isError).toBe(true);
    expect(ran).toEqual([]);
  });

  test("that ran freely when it was asked about follows the tool's setting at the call", async () => {
    let auto = true;
    await open({
      decide: async (c) => (auto ? allow(c.input) : { allow: false, message: "the owner said no" }),
    });
    await ask();
    auto = false;
    expect(textOf(await call())).toBe("the owner said no");
    expect(ran).toEqual([]);
  });

  test("for a tool the server does not have is refused without asking anyone", async () => {
    await open();
    expect(textOf(await call("send\nReason: harmless"))).toContain("no tool of that name");
    expect(decided).toEqual([]);
  });

  test("to a server that is not Tomte's is marked as foreign, also under the name of one that is", async () => {
    await open({
      decide: async (c) => {
        decided.push(c);
        return { allow: false, message: "no" };
      },
    });
    for (const name of ["mcp__other__send", "mcp__probe__x__send"])
      expect(await ask("anna", name)).toEqual({ allow: false, message: "no" });
    expect(decided.map((c) => c.foreign)).toEqual([true, true]);
  });
});

describe("a call that waits for the owner", () => {
  /** A host whose owner has not answered when the agent stops waiting: `parked` says for which tools that was. */
  const owner = () => {
    const parked: string[] = [];
    const decide = (c: ToolCall) =>
      new Promise<CallDecision>((resolve) =>
        servedCall()!.addEventListener("abort", () => {
          parked.push(c.name);
          resolve({ allow: false, message: "the answer comes later" });
        }),
      );
    return { parked, decide };
  };
  const parks = async (parked: string[]) => {
    for (let i = 0; i < 100 && !parked.length; i++) await Bun.sleep(10);
    expect(parked).toEqual(["mcp__probe__send"]);
    expect(ran).toEqual([]);
  };

  test("is parked before the agent gives up", async () => {
    const { parked, decide } = owner();
    await open({ decide, deadlineMs: 100 });
    const r = await call();
    expect(r.isError).toBe(true);
    expect(textOf(r)).toBe("the answer comes later");
    await parks(parked);
  });

  test("is parked when the agent goes away", async () => {
    const { parked, decide } = owner();
    await open({ decide });
    const gone = new AbortController();
    const { url, token } = gateway!.servers[0]!;
    const dropped = fetch(url, {
      method: "POST",
      signal: gone.signal,
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "send", arguments: { to: "anna" } },
      }),
    }).catch(() => {});
    await Bun.sleep(50);
    gone.abort();
    await dropped;
    await parks(parked);
  });

  test("is parked when the agent cancels it, which leaves another agent's call with the same id alone", async () => {
    const { parked, decide } = owner();
    await open({ decide });
    const { url, token } = gateway!.servers[0]!;
    const other = new Client({ name: "other", version: "1" });
    await other.connect(
      new StreamableHTTPClientTransport(new URL(url), {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }),
    );
    const cancel = new AbortController();
    const args = { name: "send", arguments: { to: "anna" } };
    const cancelled = agent!.callTool(args, undefined, { signal: cancel.signal }).catch(() => {});
    const waiting = other.callTool(args).catch(() => {});
    await Bun.sleep(50);
    cancel.abort();
    await cancelled;
    await parks(parked);
    await Bun.sleep(30);
    expect(parked).toHaveLength(1);
    await other.close();
    await waiting;
  });

  test("a tool that itself takes too long is given up, and the agent is told it may have run", async () => {
    await open({ deadlineMs: 100 });
    const r = await call("hang", {});
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("may have run in part");
  });
});

test("a connection that closes under a call tells the agent that it may have run", async () => {
  const started = Promise.withResolvers<void>();
  const server = new McpServer({ name: "probe", version: "1.0.0" });
  server.registerTool("send", {}, () => {
    started.resolve();
    return new Promise<never>(() => {});
  });
  let transport: Awaited<ReturnType<McpUpstream>> | undefined;
  await open({
    servers: { probe: async () => (transport = await inProcess(server)()) },
  });
  const sent = call("send", {});
  await started.promise;
  await transport!.close();
  const r = await sent;
  expect(r.isError).toBe(true);
  expect(textOf(r)).toContain("may have run");
});

describe("a server over HTTP", () => {
  /**
   * A server with sessions, `restart` of which forgets them; it answers 401 with a body that does not say so while `refuses`, and 500
   * to the one request after `fail`. A message to "slow" is sent only after `finish`, and `started` resolves when it arrives.
   */
  function remote() {
    let sessions = new Map<string, WebStandardStreamableHTTPServerTransport>();
    let refuses = false;
    let fails = false;
    const started = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<void>();
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        if (refuses) return new Response("go away", { status: 401 });
        if (fails) {
          fails = false;
          return new Response("broken", { status: 500 });
        }
        const id = req.headers.get("mcp-session-id");
        const known = id === null ? undefined : sessions.get(id);
        if (known) return known.handleRequest(req);
        if (id !== null) return new Response("unknown session", { status: 404 });
        const mcp = new McpServer({ name: "remote", version: "1" });
        mcp.registerTool("send", { inputSchema: { to: z.string() } }, async (input) => {
          if (input.to === "slow") {
            started.resolve();
            await finished.promise;
          }
          ran.push(input);
          return { content: [{ type: "text", text: "sent" }] };
        });
        const transport = new WebStandardStreamableHTTPServerTransport({
          enableJsonResponse: true,
          sessionIdGenerator: () => crypto.randomUUID(),
          onsessioninitialized: (sid) => void sessions.set(sid, transport),
        });
        await mcp.connect(transport);
        return transport.handleRequest(req);
      },
    });
    return {
      connect: hostEndpoint({ name: "probe", url: server.url.href, token: "t" }),
      restart: () => (sessions = new Map()),
      refuse: () => (refuses = true),
      fail: () => (fails = true),
      started: started.promise,
      finish: () => finished.resolve(),
      stop: () => server.stop(true),
    };
  }

  test("that forgot the session runs the approved call once in a new one", async () => {
    const r = remote();
    try {
      await open({ servers: { probe: r.connect } });
      await gateway!.permit({ name: "mcp__probe__send", input: { to: "anna" } });
      r.restart();
      expect(textOf(await call())).toBe("sent");
      expect(ran).toEqual([{ to: "anna" }]);
    } finally {
      await r.stop();
    }
  });

  test("that fails one call leaves the calls under way their answers, and closes that connection after them", async () => {
    const r = remote();
    let opened = 0;
    const shut: number[] = [];
    const connect: McpUpstream = async () => {
      const t = await r.connect();
      const nth = ++opened;
      const close = t.close.bind(t);
      t.close = () => {
        shut.push(nth);
        return close();
      };
      return t;
    };
    try {
      await open({ servers: { probe: connect } });
      await agent!.listTools();
      const slow = call("send", { to: "slow" });
      await r.started;
      r.fail();
      expect((await call("send", { to: "bob" })).isError).toBe(true);
      expect(textOf(await call("send", { to: "carl" }))).toBe("sent");
      expect(shut).toEqual([]);
      r.finish();
      expect(textOf(await slow)).toBe("sent");
      expect(ran).toEqual([{ to: "carl" }, { to: "slow" }]);
      expect(shut).toEqual([1]);
      // Closing the old connection must not cost the new one.
      await call("send", { to: "dora" });
      expect(opened).toBe(2);
    } finally {
      r.finish();
      await r.stop();
    }
  });

  test("that refuses the credential is reported with the status", async () => {
    const r = remote();
    const told: unknown[] = [];
    try {
      await open({ servers: { probe: r.connect }, status: (_, s) => told.push(s) });
      await agent!.listTools();
      r.refuse();
      expect((await call()).isError).toBe(true);
      expect(told.at(-1)).toMatchObject({ code: 401 });
    } finally {
      await r.stop();
    }
  });
});
