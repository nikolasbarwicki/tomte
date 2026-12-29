import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { migrate, openDb } from "../platform/db.ts";
import { rewind } from "../platform/old-database.ts";
import { memorySecrets, secretName, type SecretStore } from "../platform/secrets.ts";
import { defined } from "../testing/defined.ts";
import { fakeGoogle, type FakeGoogle } from "../testing/fake-google.ts";
import { createIntegrations, type Integrations, type ServerName } from "./index.ts";

// Google Calendar at the integrations-module seam: `createIntegrations` against the loopback fake Google, tools called over an
// in-memory MCP link the way the CLI calls the in-process server.

const ID = "catalog:google-calendar";
const HOUR = 3_600_000;
const SCOPE = "https://www.googleapis.com/auth/";

let scratch: string;
let google: FakeGoogle;
let secrets: SecretStore;
let integrations: Integrations;
let clock: number;
let logged: string[];
const clients: Client[] = [];

const integrationsOn = (db: Database) =>
  createIntegrations({
    db,
    secrets,
    hostDir: scratch,
    now: () => clock,
    onChange: () => {},
    oauthRedirectUrl: "http://127.0.0.1:9/oauth/callback",
    google: google.endpoints,
    log: (l) => logged.push(l),
  });

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "google-calendar-"));
  google = fakeGoogle();
  secrets = memorySecrets();
  clock = Date.UTC(2026, 10, 18);
  logged = [];
  integrations = integrationsOn(migrate(new Database(":memory:")));
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await google.stop();
  rmSync(scratch, { recursive: true, force: true });
});

const card = () => defined(integrations.list().find((i) => i.catalogId === "google-calendar"));

async function signIn(own?: { clientId: string; clientSecret: string }) {
  const { authorizeUrl } = await integrations.connectOAuth(ID, own);
  const x = await google.approve(authorizeUrl);
  return integrations.finishOAuth(x.state, { code: x.code });
}
const signInWithClient = () =>
  signIn({ clientId: google.client.id, clientSecret: google.client.secret });

/** Opens a session, as a chat does, and returns a way to call the Calendar tools in it. */
async function openSession() {
  const server = defined(
    (await integrations.session()).googleServers["google-calendar" as ServerName],
  );
  const [near, far] = InMemoryTransport.createLinkedPair();
  await server.instance.connect(far);
  const client = new Client({ name: "test", version: "1.0.0" });
  clients.push(client);
  await client.connect(near);
  return async (name: string, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({ name, arguments: args });
    return {
      isError: r.isError === true,
      text: (r.content as { text: string }[]).map((c) => c.text).join("\n"),
    };
  };
}
const tokenRequests = () => google.requests.filter((r) => r.kind === "token").length;
const stored = async (): Promise<unknown> =>
  JSON.parse((await secrets.get(secretName(ID))) ?? "null");
/** The stored secret of a client Google accepted, without a sign-in. */
const clientOnly = () => ({
  oauth: { client: { client_id: google.client.id, client_secret: google.client.secret } },
});

describe("signing in", () => {
  test("asks for the Calendar scopes, proves the sign-in with one read and lists the tools with their policies", async () => {
    expect(card()).toMatchObject({
      state: "disconnected",
      transport: { type: "google", service: "google-calendar" },
    });
    const connected = await signInWithClient();
    expect(connected).toMatchObject({ state: "connected", error: null });
    expect(google.mcp.ran().map((c) => c.tool)).toEqual(["list_calendars"]);
    expect(google.requests[0]?.query.scope).toEqual([
      `${SCOPE}calendar.calendarlist.readonly ${SCOPE}calendar.events.freebusy ${SCOPE}calendar.events`,
    ]);
    expect(
      Object.fromEntries(connected.tools.map((t) => [t.name, [t.policy, t.destructive, t.locked]])),
    ).toEqual({
      list_events: ["auto", false, false],
      get_event: ["auto", false, false],
      list_calendars: ["auto", false, false],
      suggest_time: ["auto", false, false],
      search_events: ["auto", false, false],
      create_event: ["ask", false, false],
      update_event: ["ask", false, false],
      respond_to_event: ["ask", false, false],
      delete_event: ["ask", true, false],
    });
    expect(connected.tools.find((t) => t.name === "get_event")?.description).toBe(
      "Returns a single event on the given calendar.",
    );
  });

  test("with a client Google refuses shows the refusal and stores nothing", async () => {
    const refused = await signIn({ clientId: google.client.id, clientSecret: "wrong" });
    expect(refused).toMatchObject({
      state: "failed",
      error: "Google refused the sign-in (invalid_client)",
    });
    expect(await stored()).toBeNull();
    expect(google.toolCalls()).toEqual([]);
  });

  test("is refused when Google granted less than was asked; the card names what is missing and Connect reuses the client", async () => {
    google.grant((s) =>
      s
        .split(" ")
        .filter((x) => !x.endsWith("/calendar.events"))
        .join(" "),
    );
    const refused = await signInWithClient();
    expect(refused).toMatchObject({
      state: "failed",
      error: "Google did not grant calendar.events; press Connect again and allow every permission",
    });
    expect(await stored()).toEqual(clientOnly());
    expect(google.toolCalls()).toEqual([]);

    google.grant((s) => s);
    expect((await signIn()).state).toBe("connected");
  });

  test("again that fails keeps the tokens the row holds", async () => {
    await signInWithClient();
    const before = await stored();
    google.mcp.answer("list_calendars", { status: 503 });
    expect((await signInWithClient()).state).toBe("failed");
    expect(await stored()).toEqual(before);
    expect((await integrations.probe(ID)).state).toBe("connected");
  });

  test("counts an answer without a scope as granted in full", async () => {
    google.grant(() => undefined);
    expect((await signInWithClient()).state).toBe("connected");
  });

  test("is not Connected when Google's MCP server refuses the client or the test read fails, and stores the client without tokens", async () => {
    google.mcp.answer("list_calendars", {
      status: 403,
      body: { error: { code: 403, message: "The caller does not have permission" } },
    });
    const failed = await signInWithClient();
    expect(failed.state).toBe("failed");
    expect(failed.error).toBe(
      "Google refused the request (403): The caller does not have permission",
    );
    expect(await stored()).toEqual(clientOnly());
    google.mcp.answer("list_calendars", { status: 401 });
    expect(await signIn()).toMatchObject({
      state: "failed",
      error: "Google rejected the sign-in it just gave",
    });
    google.mcp.answer("list_calendars", {
      result: { content: [{ type: "text", text: "no" }], isError: true },
    });
    const unread = await signIn();
    expect(unread.state).toBe("failed");
    expect(unread.error).toContain("refused to run list_calendars");
    expect(await stored()).toEqual(clientOnly());
  });

  test("works when Google's tool list cannot be read; its tools come with the table's policies", async () => {
    google.mcp.answer("tools/list", { status: 503 }, 3);
    const connected = await signInWithClient();
    expect(connected.state).toBe("connected");
    expect(connected.tools).toHaveLength(9);
  });
});

describe("the access token", () => {
  test("is refreshed before it expires, once for calls made at the same time", async () => {
    await signInWithClient();
    const call = await openSession();
    clock += HOUR - 4 * 60_000;
    const before = tokenRequests();
    const results = await Promise.all([call("list_events"), call("list_calendars")]);
    expect(results.map((r) => r.isError)).toEqual([false, false]);
    expect(tokenRequests()).toBe(before + 1);
  });

  test("is refreshed once when Google rejects it, for two calls at once, and each call is repeated once", async () => {
    await signInWithClient();
    const call = await openSession();
    google.revokeAccessTokens();
    const calls = google.toolCalls().length;
    const before = tokenRequests();
    const results = await Promise.all([
      call("create_event", { summary: "a" }),
      call("create_event", { summary: "b" }),
    ]);
    expect(results.map((r) => r.isError)).toEqual([false, false]);
    expect(tokenRequests()).toBe(before + 1);
    expect(google.toolCalls().slice(calls)).toHaveLength(4);
    expect(google.mcp.ran().filter((c) => c.tool === "create_event")).toHaveLength(2);
  });

  test("rejected again after the refresh turns the card to needs-auth; Connect reuses the stored client", async () => {
    await signInWithClient();
    const call = await openSession();
    google.mcp.answer("list_events", { status: 401 }, 2);
    expect((await call("list_events")).text).toContain("must sign in again");
    expect(card().state).toBe("needs-auth");
    expect(integrations.decide("mcp__google-calendar__list_events")).toBe("deny");
    expect(await stored()).toEqual(clientOnly());
    expect((await signIn()).state).toBe("connected");
  });

  test("of a revoked grant names Calendar, not Gmail", async () => {
    await signInWithClient();
    const call = await openSession();
    google.revokeAccessTokens();
    google.respond("POST /token", { status: 400, body: { error: "invalid_grant" } });
    const r = await call("list_events");
    expect(r.text).toBe(
      "Google Calendar error (401): Google Calendar is not signed in; the owner must sign in again in Integrations",
    );
    expect(card().state).toBe("needs-auth");
  });

  test("that cannot be refreshed right now keeps the sign-in and runs nothing", async () => {
    await signInWithClient();
    const call = await openSession();
    google.revokeAccessTokens();
    google.respond("POST /token", { status: 503, body: { error: "unavailable" } });
    const r = await call("create_event", { summary: "a" });
    expect(r.text).toBe(
      "Google Calendar error (no answer): Google refused to refresh the Google Calendar sign-in (unavailable); nothing was run",
    );
    expect(card().state).toBe("connected");
    expect(google.mcp.ran().some((c) => c.tool === "create_event")).toBe(false);
  });
});

describe("a connected card", () => {
  test("stays connected when checked, and asks for a sign-in when Google rejects it", async () => {
    await signInWithClient();
    expect((await integrations.probe(ID)).state).toBe("connected");
    google.mcp.answer("list_calendars", { status: 503 });
    expect(await integrations.probe(ID)).toMatchObject({
      state: "failed",
      error: expect.stringContaining("503"),
    });
    google.mcp.answer("list_calendars", { status: 401 }, 2);
    expect(await integrations.probe(ID)).toMatchObject({ state: "needs-auth", error: null });
  });

  test("whose tokens are gone needs a sign-in and gets no server", async () => {
    await signInWithClient();
    await secrets.delete(secretName(ID));
    expect((await integrations.session()).googleServers).toEqual({});
    expect(card().state).toBe("needs-auth");
  });

  test("gives the session an in-process server and never an MCP config entry; a tool switched off is disallowed", async () => {
    await signInWithClient();
    integrations.setPolicy(ID, "delete_event", "off");
    const s = await integrations.session();
    expect(Object.keys(s.googleServers)).toEqual(["google-calendar"]);
    expect(s.mcpServers).toEqual({});
    expect(s.disallowedTools).toEqual(["mcp__google-calendar__delete_event"]);
    expect(integrations.decide("mcp__google-calendar__list_events")).toBe("allow");
    expect(integrations.decide("mcp__google-calendar__create_event")).toBe("ask");
    expect(integrations.decide("mcp__google-calendar__delete_event")).toBe("deny");
  });

  test("refuses an argument that sends files before the owner is asked", async () => {
    await signInWithClient();
    const tool = "mcp__google-calendar__create_event";
    const input = { summary: "a" };
    expect(await integrations.prepareApproval(tool, input)).toEqual({ input });
    expect(await integrations.prepareApproval(tool, { ...input, attachments: [] })).toEqual({
      refused: "This tool has no argument attachments. Nothing was run.",
    });
    expect(await integrations.prepareApproval("mcp__google-calendar__new_tool", {})).toEqual({
      refused: "This tool is not available.",
    });
  });
});

describe("a database of the release that connected Calendar through the CLI", () => {
  const TOKENS = {
    access_token: "ya29.hosted",
    refresh_token: "1//hosted",
    token_type: "Bearer",
  };
  const TOOLS: [string, "auto" | "ask" | "off"][] = [
    ["list_events", "ask"],
    ["create_event", "auto"],
    ["delete_event", "off"],
    ["a_tool_google_dropped", "auto"],
  ];

  function hostedDatabase(enabled = 1) {
    const db = migrate(new Database(join(scratch, "tomte.db"), { create: true }));
    db.query(
      `INSERT INTO integrations (id, catalog_id, name, transport, auth, enabled, state, error, created_at, updated_at)
       VALUES (?, 'google-calendar', 'google-calendar', ?, '{"kind":"none"}', ?, 'connected', NULL, 1, 7)`,
    ).run(ID, JSON.stringify({ type: "http", url: "https://hosted.example.test/mcp/v1" }), enabled);
    for (const [name, policy] of TOOLS)
      db.query("INSERT INTO integration_tools VALUES (?, ?, 'What Google said', 0, 0, ?, 1)").run(
        ID,
        name,
        policy,
      );
    rewind(db, 30);
    db.close();
  }

  test("keeps the sign-in, the state and the owner's tool settings, on the next start too", async () => {
    hostedDatabase();
    const secret = JSON.stringify({
      oauth: {
        client: { client_id: google.client.id, client_secret: google.client.secret },
        tokens: TOKENS,
        expiresAt: clock + HOUR,
      },
    });
    await secrets.set(secretName(ID), secret);
    const rule = "SELECT tool_name FROM tool_allowances WHERE bot_id = 'b1'";
    const before = new Database(join(scratch, "tomte.db"));
    before.run(
      "INSERT INTO tool_allowances (bot_id, tool_name, created_at) VALUES ('b1', 'mcp__google-calendar__create_event', 1)",
    );
    before.close();

    for (let start = 0; start < 2; start++) {
      // The step finds nothing to do on a row it has converted.
      const again = new Database(join(scratch, "tomte.db"));
      rewind(again, 30);
      again.close();
      const db = await openDb(scratch, secrets);
      expect(await secrets.get(secretName(ID))).toBe(secret);
      integrations = integrationsOn(db);
      expect(card()).toMatchObject({
        id: ID,
        state: "connected",
        enabled: true,
        updatedAt: 7,
        transport: { type: "google", service: "google-calendar" },
      });
      const tools = Object.fromEntries(card().tools.map((t) => [t.name, t]));
      expect(Object.keys(tools)).toHaveLength(9);
      expect(tools.a_tool_google_dropped).toBeUndefined();
      expect(tools.list_events).toMatchObject({
        policy: "ask",
        readOnly: true,
        description: "What Google said",
      });
      expect(tools.create_event?.policy).toBe("auto");
      expect(tools.delete_event).toMatchObject({ policy: "off", destructive: true });
      expect(tools.search_events?.policy).toBe("auto");
      expect(db.query(rule).all()).toEqual([{ tool_name: "mcp__google-calendar__create_event" }]);
      if (start === 1)
        expect(Object.keys((await integrations.session()).googleServers)).toEqual([
          "google-calendar",
        ]);
      db.close();
    }
  });

  test("keeps a card the owner switched off switched off", async () => {
    hostedDatabase(0);
    const db = await openDb(scratch, secrets);
    integrations = integrationsOn(db);
    expect(card()).toMatchObject({ enabled: false, transport: { type: "google" } });
    db.close();
  });
});
