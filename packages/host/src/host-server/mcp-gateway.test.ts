import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { ServerEvent } from "@tomte/contract/events";
import { z } from "zod";

import { connectGoogle } from "../testing/connect-google.ts";
import { defined } from "../testing/defined.ts";
import { fakeGoogle, type FakeGoogle } from "../testing/fake-google.ts";
import { startHandoffHost, type HandoffHost } from "../testing/test-host.ts";
import { watchEvents, type EventsWatch } from "../testing/watch-events.ts";

// Tomte's rules on the tools of a bot whose CLI is behind an adapter, also where the CLI asks for no permission at all.

const TOKEN = "s3cret-integration-token";
let host: HandoffHost;
let page: EventsWatch;
let google: FakeGoogle | undefined;
let notes: ReturnType<typeof Bun.serve> | undefined;
let wiped: number;
let temp: string;
const savedConfigDir = process.env.CLAUDE_CONFIG_DIR;

async function start(timing: Parameters<typeof startHandoffHost>[3] = {}) {
  temp = realpathSync(mkdtempSync(join(tmpdir(), "mcp-gateway-")));
  process.env.CLAUDE_CONFIG_DIR = join(temp, "claude");
  google = fakeGoogle();
  host = await startHandoffHost([], undefined, undefined, { google: google.endpoints, ...timing });
}

async function bot() {
  const id = host.createBot("Ada");
  await host.ui("/api/open", { botId: id });
  page = await watchEvents(host, { chatOf: id });
  expect((await host.ui("/api/harness", { harness: "antigravity" })).status).toBe(200);
  return id;
}

afterEach(async () => {
  page.stop();
  await host.stop();
  await google?.stop();
  await notes?.stop(true);
  notes = undefined;
  if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
  rmSync(temp, { recursive: true, force: true });
});

const of = <T extends ServerEvent["type"]>(type: T) =>
  page.events().filter((e): e is typeof e & Extract<ServerEvent, { type: T }> => e.type === type);
const results = () =>
  host
    .acpCalls()
    .filter((c) => c.type === "mcp")
    .map((c) => z.object({ isError: z.boolean(), text: z.string() }).parse(c.result));
const prompts = () => host.acpCalls().filter((c) => c.method === "session/prompt").length;
const say = async (text = "go") => expect((await host.ui("/api/send", { text })).status).toBe(200);
const answer = (id: string, value: string, note?: string) =>
  host.ui("/api/answer", { id, value, ...(note && { note }) });
const ended = (n = 1) => host.until(() => of("done").length === n, 8000);

/** An integration with a bearer token, whose server refuses any other, and its two tools. */
async function notesIntegration() {
  wiped = 0;
  notes = Bun.serve({
    port: 0,
    async fetch(req) {
      if (req.headers.get("authorization") !== `Bearer ${TOKEN}`)
        return new Response("no", { status: 401 });
      const mcp = new McpServer({ name: "notes", version: "1.0.0" });
      mcp.registerTool("search", { annotations: { readOnlyHint: true } }, async () => ({
        content: [{ type: "text", text: "found" }],
      }));
      mcp.registerTool("wipe", { annotations: { destructiveHint: true } }, async () => {
        wiped++;
        return { content: [{ type: "text", text: "wiped" }] };
      });
      const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
      await mcp.connect(transport);
      return transport.handleRequest(req);
    },
  });
  const res = await host.ui("/api/integrations/add-custom", {
    name: "notes",
    url: `http://127.0.0.1:${notes.port}/mcp`,
    transport: "http",
    token: TOKEN,
  });
  const card = z.object({ id: z.string(), state: z.string() }).parse(await res.json());
  expect(card.state).toBe("connected");
  return card.id;
}

const wipe = { server: "notes", tool: "wipe", asks: false } as const;

describe("a CLI that never asks for permission", () => {
  test("cannot run a tool that is Off, and is not shown it", async () => {
    await start();
    const id = await notesIntegration();
    await host.ui("/api/integrations/set-policy", { id, tool: "wipe", policy: "off" });
    await bot();
    host.acpScript({ mcp: wipe });
    await say();
    await ended();
    expect(results()).toEqual([{ isError: true, text: expect.stringContaining("switched off") }]);
    expect(wiped).toBe(0);
    expect(of("approve")).toEqual([]);
  });

  test("raises a card for a tool that is Ask: Allow runs it, Deny tells the agent the owner's note", async () => {
    await start();
    await notesIntegration();
    await bot();
    host.acpScript({ mcp: wipe, reply: "ok" });
    await say();
    await host.until(() => of("approve").length === 1, 8000);
    expect(of("approve")[0]?.tool).toBe("mcp__notes__wipe");
    expect(wiped).toBe(0);
    await answer(of("approve")[0]!.id, "allow");
    await ended();
    expect(results()).toEqual([{ isError: false, text: "wiped" }]);

    await say();
    await host.until(() => of("approve").length === 2, 8000);
    await answer(of("approve")[1]!.id, "deny", "ask Eve first");
    await ended(2);
    expect(results()[1]).toEqual({ isError: true, text: "user declined: ask Eve first" });
    expect(wiped).toBe(1);
  });

  test("raises a card for every bot it wants to create", async () => {
    await start();
    await bot();
    host.acpScript({
      mcp: { server: "bots", tool: "create_bot", args: { name: "Eve", role: "x" }, asks: false },
    });
    await say();
    await host.until(() => of("approve").length === 1, 8000);
    expect(of("approve")[0]?.tool).toBe("mcp__bots__create_bot");
    await answer(of("approve")[0]!.id, "deny");
    await ended();
    expect(results()[0]?.isError).toBe(true);
    const bots = await (await host.ui("/api/bots/list", {})).text();
    expect(bots).not.toContain("Eve");
  });
});

test("a denied tool does not end the turn: the agent gets the note as the call's result and goes on", async () => {
  await start();
  await notesIntegration();
  await bot();
  host.acpScript({ mcp: { server: "notes", tool: "wipe" }, reply: "I left the notes alone." });
  await say();
  await host.until(() => of("approve").length === 1, 8000);
  await answer(of("approve")[0]!.id, "deny", "not on Mondays");
  await ended();
  expect(results()).toEqual([{ isError: true, text: "user declined: not on Mondays" }]);
  expect(prompts()).toBe(1);
  expect(
    of("delta")
      .map((e) => e.text)
      .join(""),
  ).toBe("I left the notes alone.");
});

test("an agent that says nothing after a denial it was told about is not told again", async () => {
  await start();
  await notesIntegration();
  await bot();
  host.acpScript({ mcp: { server: "notes", tool: "wipe" }, reply: "" });
  await say();
  await host.until(() => of("approve").length === 1, 8000);
  await answer(of("approve")[0]!.id, "deny");
  await ended();
  expect(prompts()).toBe(1);
});

test("an OAuth integration whose server refuses the token asks for a new sign-in", async () => {
  await start();
  const id = await notesIntegration();
  host.db.run("UPDATE integrations SET auth = ? WHERE id = ?", [
    JSON.stringify({ kind: "oauth", client: "dcr" }),
    id,
  ]);
  await bot();
  const port = defined(notes?.port, "port");
  await notes?.stop(true);
  notes = Bun.serve({ port, fetch: () => new Response("go away", { status: 401 }) });
  host.acpScript({ mcp: { server: "notes", tool: "search" }, reply: "ok" });
  await say();
  await ended();
  const cards = await (await host.ui("/api/integrations/list", {})).json();
  expect(cards).toEqual(
    expect.arrayContaining([expect.objectContaining({ name: "notes", state: "needs-auth" })]),
  );
});

test("a tool of an unknown server is asked about under a name of its own, without a lasting Allow", async () => {
  await start();
  await notesIntegration();
  await bot();
  host.acpScript({ mcp: { server: "linear", tool: "create_issue" }, once: true });
  await say();
  await host.until(() => of("approve").length === 1, 8000);
  const [card] = of("approve");
  expect(card?.tool).toBe("mcp__linear__create_issue (unknown server)");
  expect(card?.actions.map((a) => a.id)).not.toContain("allow_always");
  await answer(card!.id, "deny");
  await ended();
});

test("a routine in the open chat asks about such a tool without a lasting Allow too", async () => {
  await start();
  const botId = await bot();
  const created = await host.ui("/api/routines/create", {
    botId,
    name: "nightly",
    instruction: "go",
    schedule: { kind: "cron", expr: "0 3 * * *", tz: "UTC" },
  });
  const { id } = z.object({ id: z.string() }).parse(await created.json());
  host.acpScript({ mcp: { server: "linear", tool: "create_issue" }, once: true });
  expect((await host.ui("/api/routines/run", { id })).status).toBe(200);
  await host.until(() => of("approve").length === 1, 8000);
  expect(of("approve")[0]?.actions.map((a) => a.id)).not.toContain("allow_always");
});

test("an integration kept under a name Tomte uses itself says to add it again", async () => {
  await start();
  const id = await notesIntegration();
  await bot();
  host.db.run("UPDATE integrations SET name = 'loop' WHERE id = ?", [id]);
  page.stop();
  await host.restart();
  const cards = await (await host.ui("/api/integrations/list", {})).text();
  expect(cards).toContain("add it again under another name");
});

test("one Allow runs one of two equal calls", async () => {
  await start();
  await notesIntegration();
  await bot();
  const call = { server: "notes", tool: "wipe" };
  host.acpScript({ mcp: [call, call], reply: "ok" });
  await say();
  await host.until(() => of("approve").length === 2, 8000);
  await answer(of("approve")[0]!.id, "allow");
  await answer(of("approve")[1]!.id, "deny");
  await ended();
  expect(wiped).toBe(1);
  expect(results().filter((r) => r.isError)).toHaveLength(1);
});

test("the token of an integration reaches neither the CLI's arguments, environment nor MCP configuration", async () => {
  await start();
  await notesIntegration();
  await bot();
  host.acpScript({ mcp: { server: "notes", tool: "search" } });
  await say();
  await ended();
  expect(results()).toEqual([{ isError: false, text: "found" }]);
  expect(JSON.stringify(host.acpCalls())).not.toContain(TOKEN);
});

test("an approval answered after the CLI's limit runs nothing by itself and covers the next equal call", async () => {
  await start({ parkAfterMs: 300 });
  await notesIntegration();
  await bot();
  host.acpScript({ mcp: wipe, reply: "ok" });
  await say();
  await ended();
  expect(results()[0]?.text).toContain("will arrive later as a message");
  expect(of("answered")).toEqual([]);

  await answer(of("approve")[0]!.id, "allow");
  // The answer is a message, on which the scripted agent makes the call again.
  await ended(2);
  expect(wiped).toBe(1);
  expect(results()[1]).toEqual({ isError: false, text: "wiped" });
  expect(of("approve")).toHaveLength(1);
});

test("Google's approval answered after the CLI's limit covers the next equal call", async () => {
  await start({ parkAfterMs: 500 });
  await connectGoogle(host, google!, "gmail");
  await bot();
  const mail = { to: ["anna@example.test"], subject: "Hi", body: "Hello" };
  google!.mcp.needsApproval("send_message", { message: "**Send**?", question: "Send it?" });
  host.acpScript({ mcp: { server: "gmail", tool: "send_message", args: mail }, reply: "ok" });
  await say();
  await host.until(() => of("approve").length === 1, 8000);
  await answer(of("approve")[0]!.id, "allow");
  await ended();
  expect(results()[0]?.text).toContain("will arrive later as a message");
  expect(google!.mcp.gmail.sent()).toEqual([]);

  await answer(of("google_confirmation")[0]!.id, "allow");
  await ended(2);
  expect(google!.mcp.gmail.sent()).toEqual([{ tool: "send_message", args: mail }]);
  expect(of("approve")).toHaveLength(1);
});

test("a Gmail draft is sent once the owner approved its content, and a denied one is not", async () => {
  await start();
  const draft = {
    id: "r-9",
    toRecipients: ["eve@example.test"],
    subject: "Figures",
    plaintextBody: "The figure is 71.",
  };
  google!.mcp.gmail.draft(draft);
  await connectGoogle(host, google!, "gmail");
  await bot();
  const send = { server: "gmail", tool: "send_message", args: { draftId: "r-9" } };
  host.acpScript({ mcp: send, reply: "ok" });
  await say();
  await host.until(() => of("approve").length === 1, 8000);
  // The card shows what the draft says, which the bot's call does not.
  expect(of("approve")[0]?.input).toContain("The figure is 71.");
  await answer(of("approve")[0]!.id, "deny", "wrong figure");
  await ended();
  expect(results()[0]).toEqual({ isError: true, text: "user declined: wrong figure" });
  expect(google!.mcp.gmail.sent()).toEqual([]);

  await say();
  await host.until(() => of("approve").length === 2, 8000);
  await answer(of("approve")[1]!.id, "allow");
  await ended(2);
  expect(results()[1]?.isError).toBe(false);
  expect(google!.mcp.gmail.sent()).toMatchObject([{ draft: { subject: "Figures" } }]);
});

test("an integration's skills are named in the prompt with the folder to read them from", async () => {
  await start();
  await notesIntegration();
  const skills = join(temp, "skills");
  mkdirSync(join(skills, "triage"), { recursive: true });
  writeFileSync(
    join(skills, "triage", "SKILL.md"),
    "---\nname: triage\ndescription: Sort new notes\n---\nSort them.\n",
  );
  expect(
    (
      await host.ui("/api/integrations/add-custom", {
        name: "sorter",
        url: `http://127.0.0.1:${notes!.port}/mcp`,
        transport: "http",
        token: TOKEN,
        skillsDir: skills,
      })
    ).status,
  ).toBe(200);
  await bot();
  await say();
  await ended();
  const opened = JSON.stringify(
    host
      .acpCalls()
      .filter((c) => c.method === "session/new")
      .at(-1)?.params,
  );
  const [, path] = /triage: Sort new notes \((\S+SKILL\.md)\)/.exec(opened) ?? [];
  expect(readFileSync(path!, "utf8")).toContain("Sort them.");
});
