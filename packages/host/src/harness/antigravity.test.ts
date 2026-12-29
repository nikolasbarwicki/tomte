import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { discoverCatalog } from "./acp.ts";
import { antigravity, antigravityTool } from "./antigravity.ts";
import { cliVersion, findCli } from "./cli.ts";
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

describe.skipIf(process.platform === "win32")("finding the Antigravity CLI", () => {
  const saved = { AGY_PATH: process.env.AGY_PATH, SHELL: process.env.SHELL };
  const dir = mkdtempSync(join(tmpdir(), "agy-path-"));
  const script = (file: string, body: string) => {
    writeFileSync(file, `#!/bin/sh\n${body}\n`);
    chmodSync(file, 0o755);
    return file;
  };
  afterEach(() => {
    for (const [k, v] of Object.entries(saved))
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("AGY_PATH names it, and nothing else is tried when that file is missing", async () => {
    const agy = script(join(dir, "my-agy"), "echo 1.2.3");
    process.env.AGY_PATH = agy;
    expect(findCli(antigravity.cli)).toBe(agy);
    expect(await cliVersion(agy)).toBe("1.2.3");
    process.env.AGY_PATH = join(dir, "missing");
    expect(findCli(antigravity.cli)).toBeUndefined();
    expect(await cliVersion(join(dir, "missing"))).toBeNull();
  });

  // With a terminal on stdin the host's own PATH is used, not the login shell's.
  test.skipIf(process.stdin.isTTY)(
    "is found on the login shell's PATH, also when installed while the host runs",
    () => {
      delete process.env.AGY_PATH;
      const bin = join(dir, "bin");
      mkdirSync(bin);
      process.env.SHELL = script(join(dir, "shell"), `printf '%s' '${join(dir, "none")}:${bin}'`);
      expect(findCli(antigravity.cli)).toBeUndefined();
      const agy = script(join(bin, "agy"), "echo 1.2.3");
      expect(findCli(antigravity.cli)).toBe(agy);
    },
  );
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
