import { Database } from "bun:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { PublicHostInfo } from "@tomte/contract/api";

import { createBot } from "../bots/index.ts";
import { createHostServer, type HostServer } from "../host-server/index.ts";
import { parseHostConfig } from "../platform/config.ts";
import { migrate } from "../platform/db.ts";
import { memorySecrets } from "../platform/secrets.ts";
import { defined } from "../testing/defined.ts";
import { programs } from "../testing/hermetic.ts";
import { asDevice, clientPost, pairDevice } from "../testing/paired-device.ts";
import type { SandboxStatus } from "./sandbox.ts";

const FAKE_ENGINE = join(import.meta.dir, "..", "testing", "fake-agent-browser.ts");
const ENV_KEYS = ["AGENT_BROWSER_PATH", "AGENT_BROWSER_EXECUTABLE_PATH"] as const;

let root: string;
let cwd: string;
let fakeDir: string;
let server: HostServer;
let device: string;
let secrets: ReturnType<typeof memorySecrets>;
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
const clients: Client[] = [];
const NO_SANDBOX: SandboxStatus = {
  status: "unavailable",
  reason: "the shell sandbox is not supported on win32",
};
let sandbox: SandboxStatus;

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "browser-test-")));
  const chrome = join(root, "chrome");
  writeFileSync(chrome, "");
  process.env.AGENT_BROWSER_PATH = FAKE_ENGINE;
  process.env.AGENT_BROWSER_EXECUTABLE_PATH = chrome;
});

afterAll(() => {
  for (const k of ENV_KEYS)
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  rmSync(root, { recursive: true, force: true });
});

beforeEach(async () => {
  cwd = join(root, `ws-${Math.random().toString(36).slice(2)}`);
  fakeDir = join(cwd, "fake");
  mkdirSync(fakeDir, { recursive: true });
  secrets = memorySecrets();
  sandbox = { status: "available" };
  server = await createHostServer({
    config: parseHostConfig(["--data-root", cwd], {}).config,
    cli: { path: "/nonexistent/claude", source: "CLAUDE_PATH", needsShell: false },
    db: migrate(new Database(":memory:")),
    secrets,
    browser: { env: { FAKE_AGENT_BROWSER_DIR: fakeDir } },
    sandbox: () => sandbox,
  });
  device = pairDevice(server);
});

const closeAll = async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await server.close();
};
const calls = (): { argv: string[]; env: Record<string, string> }[] => {
  try {
    return readFileSync(join(fakeDir, "calls.jsonl"), "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  } catch {
    return [];
  }
};

const api = (path: string, body: object) => clientPost(server, device, path, body);
const enable = async (botId: string, enabled = true) =>
  expect((await api("/api/bots/browser", { botId, enabled })).status).toBe(200);
const newBot = (name = "bot") => createBot(cwd, name).id;

/** What a harness does: lease the endpoint for a bot session, then connect an MCP client with its token. */
async function connect(botId: string) {
  const lease = server.browser.lease(botId);
  const s = defined(lease.servers[0], "server");
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(s.url), {
      requestInit: { headers: { Authorization: `Bearer ${s.token}` } },
    }),
  );
  clients.push(client);
  return { client, lease, token: s.token, url: s.url };
}

const post = (url: string, headers: Record<string, string>) =>
  fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });

describe("switch", () => {
  test("a bot with the switch off gets no browser server", async () => {
    const id = newBot();
    expect(server.browser.lease(id).servers).toEqual([]);
    await closeAll();
  });

  test("turning the switch off refuses a token already issued and removes the server for new sessions", async () => {
    const id = newBot();
    await enable(id);
    const { token, url } = await connect(id);
    expect((await post(url, { authorization: `Bearer ${token}` })).status).toBe(200);

    await enable(id, false);
    expect((await post(url, { authorization: `Bearer ${token}` })).status).toBe(403);
    expect(server.browser.lease(id).servers).toEqual([]);
    await closeAll();
  });

  test("the switch is stored in the bot's settings and refuses an unknown bot", async () => {
    const id = newBot();
    await enable(id);
    expect(JSON.parse(readFileSync(join(cwd, "bots", id, "bot.json"), "utf8")).browser).toEqual({
      enabled: true,
      headed: false,
    });
    expect(
      (
        await api("/api/bots/browser", {
          botId: "00000000-0000-4000-8000-000000000000",
          enabled: true,
        })
      ).status,
    ).toBe(404);
    await closeAll();
  });
});

describe("endpoint hardening", () => {
  test("rejects a missing, wrong, revoked or other-origin request", async () => {
    const id = newBot();
    await enable(id);
    const { token, url, lease } = await connect(id);

    expect((await post(url, {})).status).toBe(401);
    expect((await post(url, { authorization: "Bearer nope" })).status).toBe(401);
    expect(
      (await post(url, { authorization: `Bearer ${token}`, origin: "https://evil.example" }))
        .status,
    ).toBe(403);
    expect((await post(url, { authorization: `Bearer ${token}` })).status).toBe(200);

    lease.release();
    expect((await post(url, { authorization: `Bearer ${token}` })).status).toBe(401);
    await closeAll();
  });

  test("a token acts only as its own bot", async () => {
    const sessions: (string | undefined)[] = [];
    programs.set(FAKE_ENGINE, (p) => {
      sessions.push(p.args[p.args.indexOf("--session") + 1]);
      p.print({ success: true, data: { origin: "https://example.com", snapshot: "- text" } });
      p.exit(0);
    });
    try {
      const [a, b] = [newBot("a"), newBot("b")];
      await enable(a);
      await enable(b);
      const [first, second] = [await connect(a), await connect(b)];
      const open = { name: "browser_open", arguments: { url: "https://example.com" } };
      await first.client.callTool(open);
      expect(new Set(sessions)).toEqual(new Set([`tomte-${a}`]));
      sessions.length = 0;
      await second.client.callTool(open);
      expect(new Set(sessions)).toEqual(new Set([`tomte-${b}`]));
      await closeAll();
    } finally {
      programs.delete(FAKE_ENGINE);
    }
  });

  test("revoking a bot revokes every token it holds", async () => {
    const id = newBot();
    await enable(id);
    const { token, url } = await connect(id);
    server.browser.revokeBot(id);
    expect((await post(url, { authorization: `Bearer ${token}` })).status).toBe(401);
    await closeAll();
  });
});

describe("sandbox unavailable", () => {
  test("the endpoint refuses a browser-enabled bot", async () => {
    const id = newBot();
    await enable(id);
    const { token, url } = await connect(id);

    sandbox = NO_SANDBOX;
    expect(server.browser.lease(id).servers).toEqual([]);
    expect((await post(url, { authorization: `Bearer ${token}` })).status).toBe(403);
    expect(JSON.parse(readFileSync(join(cwd, "bots", id, "bot.json"), "utf8")).browser).toEqual({
      enabled: true,
      headed: false,
    });
    await closeAll();
  });

  test("the UI is told the browser is unavailable, with the reason, and the switch refuses to turn on", async () => {
    sandbox = NO_SANDBOX;
    const id = newBot();
    expect(
      await (await fetch(`${server.clientUrl}/api/info`, { headers: asDevice(device) })).json(),
    ).toHaveProperty("browser", NO_SANDBOX);
    const res = await api("/api/bots/browser", { botId: id, enabled: true });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: NO_SANDBOX.reason });
    await closeAll();
  });

  test("host-info reports the sandbox capability as it changes, without a device token", async () => {
    const capability = async () =>
      PublicHostInfo.parse(await (await fetch(`${server.clientUrl}/api/host-info`)).json())
        .capabilities.browserSandbox;
    expect(await capability()).toBe(true);
    sandbox = NO_SANDBOX;
    expect(await capability()).toBe(false);
  });
});

describe("tools", () => {
  test("an enabled bot sees the browser tools", async () => {
    const id = newBot();
    await enable(id);
    const { client } = await connect(id);
    expect((await client.listTools()).tools.map((t) => t.name).sort()).toContain(
      "browser_snapshot",
    );
    await closeAll();
  });

  test("a bot cannot smuggle flags or non-web URLs into the engine", async () => {
    const id = newBot();
    await enable(id);
    const { client } = await connect(id);
    for (const url of ["file:///etc/passwd", "javascript:alert(1)", "--help", "about:blank"]) {
      expect((await client.callTool({ name: "browser_open", arguments: { url } })).isError).toBe(
        true,
      );
    }
    expect(
      (await client.callTool({ name: "browser_snapshot", arguments: { selector: "--eval" } }))
        .isError,
    ).toBe(true);
    expect(calls()).toEqual([]);
    await closeAll();
  });
});

describe("runtime lifecycle", () => {
  test("the engine is not started until the first tool call", async () => {
    const id = newBot();
    await enable(id);
    const { client } = await connect(id);
    await client.listTools();
    expect(calls()).toEqual([]);
    await closeAll();
    expect(calls()).toEqual([]);
  });
});
