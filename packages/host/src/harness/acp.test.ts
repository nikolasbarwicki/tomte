import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AcpClient, AcpError, acpMcpServers } from "./acp.ts";

/**
 * An agent that answers `crash` by exiting with a reason on stderr, `refuse` with an error, and `ask` by sending the client the
 * request in its params and answering with what the client replied.
 */
const AGENT = `
const lines = require("node:readline").createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
let asked;
lines.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "crash") {
    process.stderr.write("out of quota\\n", () => process.exit(3));
  } else if (m.method === "refuse") {
    send({ id: m.id, error: { code: -32000, message: "no such session" } });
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
  for (const c of clients) c.close();
  rmSync(dir, { recursive: true, force: true });
});

function connect(path = process.execPath) {
  const client = new AcpClient({
    name: "Agent",
    path,
    args: [join(dir, "agent.cjs")],
    env: process.env,
    cwd: dir,
    log: () => {},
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
    await expect(refused).rejects.toBeInstanceOf(AcpError);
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

test("an agent's MCP servers carry their credentials as headers and environment", () => {
  expect(
    acpMcpServers([{ name: "host", url: "http://127.0.0.1:1/host", token: "secret" }], {
      notes: { type: "http", url: "https://notes.example/mcp", headers: { "x-key": "k" } },
      files: { type: "stdio", command: "files-mcp", args: ["--ro"], env: { ROOT: "/w" } },
    }),
  ).toEqual([
    {
      type: "http",
      name: "host",
      url: "http://127.0.0.1:1/host",
      headers: [{ name: "Authorization", value: "Bearer secret" }],
    },
    {
      type: "http",
      name: "notes",
      url: "https://notes.example/mcp",
      headers: [{ name: "x-key", value: "k" }],
    },
    { name: "files", command: "files-mcp", args: ["--ro"], env: [{ name: "ROOT", value: "/w" }] },
  ]);
});
