import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { discoverCatalog } from "./acp.ts";
import { antigravityTool } from "./antigravity.ts";
import { bridgeMcpServers, type McpBridge } from "./mcp-bridge.ts";

describe("Antigravity's tool calls", () => {
  test("map to the names and inputs the host's approvals decide on", () => {
    const at = (path: string) => [{ path }];
    expect(
      antigravityTool({
        toolCallId: "1",
        name: "call_mcp_tool",
        kind: "other",
        rawInput: { ServerName: "gmail", ToolName: "send", Arguments: { to: "a@b.c" } },
      }),
    ).toEqual({ name: "mcp__gmail__send", input: { to: "a@b.c" } });
    expect(
      antigravityTool({
        toolCallId: "2",
        name: "run_command",
        kind: "execute",
        title: "ls",
        rawInput: { CommandLine: "ls -la" },
      }),
    ).toEqual({ name: "Bash", input: { command: "ls -la" } });
    expect(
      antigravityTool({
        toolCallId: "3",
        name: "write_to_file",
        kind: "edit",
        locations: at("/w/a.txt"),
      }),
    ).toEqual({ name: "Write", input: { file_path: "/w/a.txt" } });
    expect(
      antigravityTool({
        toolCallId: "4",
        name: "view_file",
        kind: "read",
        locations: at("/w/b.txt"),
      }),
    ).toEqual({ name: "Read", input: { file_path: "/w/b.txt" } });
    expect(
      antigravityTool({ toolCallId: "5", name: "write_to_file", kind: "edit", rawInput: "oops" }),
    ).toEqual({ name: "write_to_file", input: {} });
  });
});

describe("the Antigravity catalog", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "agy-catalog-"));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("lists every model the agent offers with that model's own efforts and default", async () => {
    const agy = join(dir, "agy");
    writeFileSync(
      agy,
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(import.meta.dir, "../testing/fake-acp.ts"))} ${JSON.stringify(dir)} "$@"\n`,
    );
    chmodSync(agy, 0o755);
    const catalog = await discoverCatalog({
      name: "Antigravity",
      path: agy,
      args: ["acp"],
      env: process.env,
      cwd: dir,
      log: () => {},
    });
    expect(catalog.defaultModel).toBe("fake-flash");
    expect(catalog.models.map((m) => [m.id, m.efforts.map((e) => e.id), m.defaultEffort])).toEqual([
      ["fake-flash", ["low", "high"], "high"],
      ["fake-pro", ["low", "medium", "high", "xhigh"], "medium"],
      ["fake-orchestrator", [], null],
    ]);
  });

  test("gives up on an agent that never answers", async () => {
    const launch = {
      name: "Antigravity",
      path: "/bin/sleep",
      args: ["30"],
      env: process.env,
      cwd: dir,
      log: () => {},
    };
    await expect(discoverCatalog(launch, 50)).rejects.toThrow(
      "Antigravity did not list its models within 0.05 s",
    );
  });
});

describe("the MCP bridge", () => {
  let bridge: McpBridge;
  beforeAll(async () => {
    const server = new McpServer({ name: "probe", version: "1.0.0" });
    server.registerTool("ping", { description: "Ping" }, async () => ({
      content: [{ type: "text", text: "pong" }],
    }));
    bridge = await bridgeMcpServers({ probe: server });
  });
  afterAll(() => bridge.close());

  function call(headers: Record<string, string>) {
    const { url, token } = bridge.servers[0]!;
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "ping", arguments: {} },
    });
    const { promise, resolve, reject } = Promise.withResolvers<{ status: number; body: string }>();
    const req = request(
      url,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          ...headers,
        },
      },
      (res) => {
        let text = "";
        res.on("data", (c: Buffer) => (text += c.toString("utf8")));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text }));
      },
    );
    req.on("error", reject);
    req.end(body);
    return promise;
  }

  test("answers the agent's tool calls with the server's own answer and id", async () => {
    const r = await call({});
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body)).toMatchObject({ id: 7, result: { content: [{ text: "pong" }] } });
  });

  test("refuses a wrong token, a page's request and a request for another host", async () => {
    expect((await call({ authorization: "Bearer nope" })).status).toBe(401);
    expect((await call({ origin: "http://evil.example" })).status).toBe(403);
    expect((await call({ host: "evil.example" })).status).toBe(403);
  });
});
