import { expect } from "bun:test";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";

import { journey, type JourneyHost } from "../testing/journey.ts";

const TOKEN = "s3cret-integration-token";

/** An integration whose server takes no other token. Its two tools are destructive, so they start out on Ask; `ran` is what ran. */
async function notes(host: JourneyHost) {
  const ran: string[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      if (req.headers.get("authorization") !== `Bearer ${TOKEN}`)
        return new Response("no", { status: 401 });
      const mcp = new McpServer({ name: "notes", version: "1.0.0" });
      for (const tool of ["wipe", "send"])
        mcp.registerTool(tool, { annotations: { destructiveHint: true } }, async () => {
          ran.push(tool);
          return { content: [{ type: "text", text: `${tool} done` }] };
        });
      const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
      await mcp.connect(transport);
      return transport.handleRequest(req);
    },
  });
  const { id } = await host.ok<{ id: string }>("/api/integrations/add-custom", {
    name: "notes",
    url: `http://127.0.0.1:${server.port}/mcp`,
    transport: "http",
    token: TOKEN,
  });
  return { id, ran };
}

journey(
  "an integration's tool runs only as its setting allows, on a CLI that never asks, and its token stays on the host",
  async (start) => {
    const host = await start();
    const { id, ran } = await notes(host);
    const botId = host.createBot("Ada");
    await host.ok("/api/open", { botId });
    await host.ok("/api/harness", { harness: "antigravity" });
    const page = await host.page();
    host.world.script = async (t) => t.say((await t.use("notes", "wipe", {})).text);

    await host.ok("/api/send", { text: "wipe" });
    const denied = await page.next("approve");
    expect(denied).toMatchObject({ tool: "mcp__notes__wipe" });
    expect(ran).toEqual([]);
    await host.ok("/api/answer", { id: denied.id, value: "deny", note: "ask Eve first" });
    expect(await page.next("delta")).toMatchObject({ text: "user declined: ask Eve first" });
    await page.next("done");
    expect(ran).toEqual([]);

    await host.ok("/api/send", { text: "wipe" });
    const allowed = await page.next("approve", 2);
    await host.ok("/api/answer", { id: allowed.id, value: "allow" });
    expect(await page.next("delta", 2)).toMatchObject({ text: "wipe done" });
    await page.next("done", 2);
    expect(ran).toEqual(["wipe"]);

    await host.ok("/api/integrations/set-policy", { id, tool: "wipe", policy: "off" });
    await host.ok("/api/send", { text: "wipe" });
    expect(await page.next("delta", 3)).toMatchObject({
      text: expect.stringContaining("switched off"),
    });
    await page.next("done", 3);
    expect(page.of("approve")).toHaveLength(2);
    expect(ran).toEqual(["wipe"]);

    const given = JSON.stringify([host.world.starts, host.world.servers]);
    expect(given).toContain('"notes"');
    expect(given).not.toContain(TOKEN);
  },
);

journey("Always allow covers that one tool, for that one bot", async (start) => {
  const host = await start();
  const { ran } = await notes(host);
  const ada = host.createBot("Ada");
  const bob = host.createBot("Bob");
  await host.ok("/api/open", { botId: ada });
  const page = await host.page();
  host.world.script = async (t) => void (await t.use("notes", t.text, {}));

  await host.ok("/api/send", { text: "wipe" });
  const card = await page.next("approve");
  await host.ok("/api/answer", { id: card.id, value: "allow_always" });
  await page.next("done");
  await host.ok("/api/send", { text: "wipe" });
  await page.next("done", 2);
  expect(page.of("approve")).toHaveLength(1);
  expect(ran).toEqual(["wipe", "wipe"]);

  await host.ok("/api/send", { text: "send" });
  const other = await page.next("approve", 2);
  expect(other).toMatchObject({ tool: "mcp__notes__send" });
  await host.ok("/api/answer", { id: other.id, value: "deny" });
  await page.next("done", 3);

  await host.ok("/api/open", { botId: bob });
  const bobs = await host.page();
  await host.ok("/api/send", { text: "wipe" });
  expect(await bobs.next("approve")).toMatchObject({ tool: "mcp__notes__wipe" });
  expect(ran).toEqual(["wipe", "wipe"]);
});

journey("Codex is sent nothing when it would not ask before it acts", async (start) => {
  const host = await start();
  host.world.codexPolicy = "never";
  await host.ok("/api/open", { botId: host.createBot("Ada") });
  await host.ok("/api/harness", { harness: "codex" });
  const page = await host.page();
  await host.ok("/api/send", { text: "clean up" });
  expect(await page.next("error")).toMatchObject({
    message: expect.stringContaining("Tomte does not start Codex here"),
  });
  expect(host.world.heard).toEqual([]);
});
