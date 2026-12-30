import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openAcpSession } from "./acp-session.ts";
import { AcpClient, acpMcpServers } from "./acp.ts";
import { RpcError } from "./json-rpc-child.ts";

/**
 * An agent that answers `crash` by exiting with a reason on stderr, `refuse` with an error, and `ask` by sending the client the
 * request in its params and answering with what the client replied. It is version 2.0.0 and never leaves its mode `auto`.
 */
const AGENT = `
const lines = require("node:readline").createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
let asked;
// Whatever it is told, it stays in the mode that asks nothing.
const MODE = [{ id: "mode", category: "mode", currentValue: "auto", options: [{ value: "auto", name: "Auto" }] }];
lines.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "crash") {
    process.stderr.write("out of quota\\n", () => process.exit(3));
  } else if (m.method === "refuse") {
    send({ id: m.id, error: { code: -32000, message: "no such session" } });
  } else if (m.method === "initialize") {
    send({ id: m.id, result: { protocolVersion: 1, agentInfo: { name: "agent", version: "2.0.0" } } });
  } else if (m.method === "session/new") {
    send({ id: m.id, result: { sessionId: "s1", configOptions: MODE } });
  } else if (m.method === "session/set_config_option") {
    send({ id: m.id, result: { configOptions: MODE } });
  } else if (m.method === "ask") {
    asked = m.id;
    process.stdout.write("starting up, not JSON\\n");
    send({ id: "q1", ...m.params });
  } else if (m.id === "q1") {
    send({ id: asked, result: m.result ?? m.error });
  }
});
`;

let dir: string;
const clients: AcpClient[] = [];
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "acp-client-"));
  writeFileSync(join(dir, "agent.cjs"), AGENT);
});
afterAll(() => {
  for (const c of clients) void c.close();
  rmSync(dir, { recursive: true, force: true });
});

function connect(path = process.execPath, onlyVersion?: string) {
  const client = new AcpClient({
    name: "Agent",
    path,
    args: [join(dir, "agent.cjs")],
    env: process.env,
    cwd: dir,
    log: () => {},
    onlyVersion,
  });
  clients.push(client);
  return client;
}

const PERMISSION = {
  method: "session/request_permission",
  params: {
    sessionId: "s1",
    toolCall: { toolCallId: "t1", name: "run_command", kind: "execute" },
    options: [
      { optionId: "yes", kind: "allow_once" },
      { optionId: "no", kind: "reject_once" },
    ],
  },
};
const chose = (optionId: string) => ({ outcome: { outcome: "selected", optionId } });

describe("an ACP agent", () => {
  test("of another version than the one it must be is refused", async () => {
    await expect(connect(undefined, "1.0.0").initialize()).rejects.toThrow(
      "Tomte only knows that 1.0.0 asks before every command",
    );
    expect(await connect(undefined, "2.0.0").initialize()).toEqual({});
  });

  test("that does not take the mode in which it asks gets no session", async () => {
    const opened = openAcpSession(
      {
        name: "Agent",
        args: () => [join(dir, "agent.cjs")],
        env: () => process.env,
        askMode: "default",
        setup: () => ({ mcpServers: [] }),
        canonicalTool: () => ({ name: "tool", input: {} }),
      },
      {
        path: process.execPath,
        home: dir,
        cwd: dir,
        resume: undefined,
        model: "m",
        effort: "low",
        instructions: "",
        servers: [],
        env: {},
        signal: new AbortController().signal,
      },
      { emit() {}, log() {}, decide: async ({ input }) => ({ allow: true, input }) },
    );
    await expect(opened).rejects.toThrow("did not take the mode");
  });

  test("that exits fails the pending request with its last words, and every later one", async () => {
    const client = connect();
    await expect(client.request("crash", {})).rejects.toThrow("Agent exited (3): out of quota");
    await expect(client.request("refuse", {})).rejects.toThrow("Agent exited (3)");
  });

  test("that is not there fails the request and says it could not start", async () => {
    const client = connect(join(dir, "missing"));
    await expect(client.request("crash", {})).rejects.toThrow("Agent could not start");
  });

  test("that refuses a request is told apart from one that broke", async () => {
    const refused = connect().request("refuse", {});
    await expect(refused).rejects.toBeInstanceOf(RpcError);
    await expect(refused).rejects.toThrow("refuse: no such session");
  });

  test("gets no permission while nobody decides, nor when deciding fails, and gets it once allowed", async () => {
    const client = connect();
    expect(await client.request("ask", PERMISSION)).toEqual(chose("no"));
    client.onPermission(async () => {
      throw new Error("the page is gone");
    });
    expect(await client.request("ask", PERMISSION)).toEqual(chose("no"));
    client.onPermission(async (sessionId, call) =>
      sessionId === "s1" && call.name === "run_command" ? "allow" : "deny",
    );
    expect(await client.request("ask", PERMISSION)).toEqual(chose("yes"));
  });

  test("is refused a malformed permission request and any method the host does not offer", async () => {
    const client = connect();
    client.onPermission(async () => "allow");
    expect(
      await client.request("ask", { method: "session/request_permission", params: {} }),
    ).toMatchObject({ code: -32602 });
    expect(
      await client.request("ask", { method: "fs/read_text_file", params: { path: "/etc/hosts" } }),
    ).toMatchObject({ code: -32601 });
  });
});

test("an agent's MCP servers carry their token as a header", () => {
  expect(
    acpMcpServers([{ name: "host", url: "http://127.0.0.1:1/host", token: "secret" }]),
  ).toEqual([
    {
      type: "http",
      name: "host",
      url: "http://127.0.0.1:1/host",
      headers: [{ name: "Authorization", value: "Bearer secret" }],
    },
  ]);
});
