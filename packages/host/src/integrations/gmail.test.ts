import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { migrate } from "../platform/db.ts";
import { InvalidInput } from "../platform/errors.ts";
import { memorySecrets, secretName, type SecretStore } from "../platform/secrets.ts";
import { defined } from "../testing/defined.ts";
import type { FakeMcpAnswer } from "../testing/fake-google-mcp.ts";
import { fakeGoogle, type FakeGoogle } from "../testing/fake-google.ts";
import recorded from "../testing/google-gmail-tools.json" with { type: "json" };
import { createIntegrations, type Integrations, type ServerName } from "./index.ts";

// Gmail at the integrations-module seam. What every Google service shares (token refresh, a refused sign-in, a card's checks) is in
// `google-calendar.test.ts`; here is what Gmail adds: its scope, its tools and the guards of the calls that send or rewrite a draft.

const ID = "catalog:gmail";
const HIDDEN = [
  "create_filter",
  "list_filters",
  "apply_sensitive_thread_label",
  "apply_sensitive_message_label",
];
const DRAFT = {
  id: "d1",
  sender: "me@example.test",
  toRecipients: ["anna@example.test"],
  subject: "Hello",
  plaintextBody: "Hi",
};

let scratch: string;
let google: FakeGoogle;
let secrets: SecretStore;
let integrations: Integrations;
let logged: string[];
const clients: Client[] = [];

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "gmail-"));
  google = fakeGoogle();
  secrets = memorySecrets();
  logged = [];
  integrations = createIntegrations({
    db: migrate(new Database(":memory:")),
    secrets,
    hostDir: scratch,
    onChange: () => {},
    oauthRedirectUrl: "http://127.0.0.1:9/oauth/callback",
    google: google.endpoints,
    log: (l) => logged.push(l),
  });
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await google.stop();
  rmSync(scratch, { recursive: true, force: true });
});

const card = () => defined(integrations.list().find((i) => i.catalogId === "gmail"));

async function signIn(id = ID, own?: { clientId: string; clientSecret: string }) {
  const { authorizeUrl } = await integrations.connectOAuth(id, own);
  const x = await google.approve(authorizeUrl);
  return integrations.finishOAuth(x.state, { code: x.code });
}
const signInWithClient = (id = ID) =>
  signIn(id, { clientId: google.client.id, clientSecret: google.client.secret });

/** Opens a session, as a chat does, with the Gmail server connected to a client in the CLI's place. */
async function openSession() {
  const server = defined((await integrations.session()).googleServers["gmail" as ServerName]);
  const [near, far] = InMemoryTransport.createLinkedPair();
  await server.instance.connect(far);
  const client = new Client({ name: "test", version: "1.0.0" });
  clients.push(client);
  await client.connect(near);
  return {
    tools: async () => (await client.listTools()).tools,
    async call(name: string, args: Record<string, unknown> = {}) {
      const r = await client.callTool({ name, arguments: args });
      return {
        isError: r.isError === true,
        text: (r.content as { text: string }[]).map((c) => c.text).join("\n"),
      };
    },
  };
}

describe("signing in", () => {
  test("asks for gmail.modify alone, offline and with PKCE, and proves the sign-in by listing labels", async () => {
    expect(card()).toMatchObject({
      state: "disconnected",
      transport: { type: "google", service: "gmail" },
    });
    expect(await signInWithClient()).toMatchObject({ state: "connected", error: null });
    expect(google.requests[0]).toMatchObject({
      kind: "authorize",
      query: {
        scope: ["https://www.googleapis.com/auth/gmail.modify"],
        access_type: ["offline"],
        prompt: ["consent"],
        code_challenge_method: ["S256"],
      },
    });
    expect(google.mcp.ran().map((c) => c.tool)).toEqual(["list_labels"]);
    expect(google.requests.filter((r) => r.kind === "unknown")).toEqual([]);
    expect(JSON.stringify(integrations.list())).not.toContain("ya29");
  });

  test("needs a client once: Gmail reuses the one entered for Calendar", async () => {
    await expect(integrations.connectOAuth(ID)).rejects.toThrow(InvalidInput);
    await signInWithClient("catalog:google-calendar");
    expect((await signIn()).state).toBe("connected");
    expect(Object.keys((await integrations.session()).googleServers).sort()).toEqual([
      "gmail",
      "google-calendar",
    ]);
  });

  test("refused on Google's page or answered without a token leaves the card failed", async () => {
    const { authorizeUrl } = await integrations.connectOAuth(ID, {
      clientId: google.client.id,
      clientSecret: google.client.secret,
    });
    const x = await google.approve(authorizeUrl);
    const refused = await integrations.finishOAuth(x.state, { error: "access_denied" });
    expect(refused.state).toBe("failed");
    google.respond("POST /token", { status: 200, body: { expires_in: 3600 } });
    expect(await signInWithClient()).toMatchObject({
      state: "failed",
      error: "Google's answer carried no access token",
    });
  });

  test("ends with Disconnect, which keeps the client; a card switched off gives no server either", async () => {
    await signInWithClient();
    integrations.setEnabled(ID, false);
    expect((await integrations.session()).googleServers).toEqual({});
    integrations.setEnabled(ID, true);
    await integrations.disconnect(ID);
    expect((await integrations.session()).googleServers).toEqual({});
    const stored = await secrets.get(secretName(ID));
    expect(stored).toContain(google.client.id);
    expect(stored).not.toContain("ya29");
  });

  test("on another Google card still works with the stored client after Gmail disconnects", async () => {
    await signInWithClient();
    await integrations.disconnect(ID);
    expect(await signIn("catalog:google-calendar")).toMatchObject({
      state: "connected",
      error: null,
    });
    expect(google.requests.filter((r) => r.kind === "authorize").at(-1)?.query.client_id).toEqual([
      google.client.id,
    ]);
  });

  test("that Google ends names Gmail and asks for a new one", async () => {
    await signInWithClient();
    const s = await openSession();
    google.revokeAccessTokens();
    google.respond("POST /token", { status: 400, body: { error: "invalid_grant" } });
    const r = await s.call("search_threads", { query: "x" });
    expect(r).toEqual({
      isError: true,
      text: "Gmail error (401): Gmail is not signed in; the owner must sign in again in Integrations",
    });
    expect(card().state).toBe("needs-auth");
  });
});

describe("the tools", () => {
  test("are every recorded one but filters and sensitive labels; deletes and sends are marked, only sends are locked", async () => {
    const { tools } = await signInWithClient();
    expect(tools.map((t) => t.name).sort()).toEqual(
      recorded.tools
        .map((t) => t.name)
        .filter((n) => !HIDDEN.includes(n))
        .sort(),
    );
    const named = (p: (t: (typeof tools)[number]) => boolean) =>
      tools
        .filter(p)
        .map((t) => t.name)
        .sort();
    expect(named((t) => t.policy === "auto")).toEqual([
      "get_draft",
      "get_message",
      "get_thread",
      "list_drafts",
      "list_labels",
      "search_threads",
    ]);
    expect(named((t) => t.readOnly)).toEqual(named((t) => t.policy === "auto"));
    expect(named((t) => t.locked)).toEqual(["forward", "reply", "send_message"]);
    expect(named((t) => t.destructive)).toEqual([
      "forward",
      "reply",
      "send_message",
      "trash_message",
      "trash_thread",
    ]);
  });

  test("show the arguments Tomte fills in, and none that sends a file", async () => {
    await signInWithClient();
    const tools = await (await openSession()).tools();
    const properties = Object.fromEntries(
      tools.map((t) => [t.name, t.inputSchema.properties ?? {}]),
    );
    expect(Object.keys(properties)).toHaveLength(26);
    expect(properties.send_message?.expected).toMatchObject({ type: "object" });
    expect(properties.reply?.original).toMatchObject({ type: "object" });
    expect(properties.forward?.original).toMatchObject({ type: "object" });
    expect(properties.create_draft).not.toHaveProperty("expected");
    for (const p of Object.values(properties)) expect(p).not.toHaveProperty("attachments");
  });

  test.each([
    ["send_message", ["includeSignature"], "write any signature into the body yourself"],
    ["reply", ["replyAll", "includeSignature"], "name everyone who gets the reply in to and cc"],
    ["forward", ["includeSignature"], "write any signature into forwardText or htmlBody yourself"],
  ])(
    "%s hides and refuses %j, whose effect no card shows, and says what to do instead",
    async (name, hidden, instead) => {
      google.mcp.gmail.message({ id: "m1" });
      await signInWithClient();
      const s = await openSession();
      const tool = defined((await s.tools()).find((t) => t.name === name));
      const theirs = defined(recorded.tools.find((t) => t.name === name));
      expect(tool.description).toStartWith(theirs.description);
      expect(tool.description).toContain(instead);
      const input = { messageId: "m1", to: ["anna@example.test"], subject: "s", body: "b" };
      for (const argument of hidden) {
        expect(theirs.inputSchema.properties).toHaveProperty(argument);
        expect(tool.inputSchema.properties).not.toHaveProperty(argument);
        const args = {
          ...Object.fromEntries(
            Object.entries(input).filter(([k]) => k in theirs.inputSchema.properties),
          ),
          [argument]: true,
        };
        const said = `This tool has no argument ${argument}. Nothing was run.`;
        expect(await integrations.prepareApproval(`mcp__gmail__${name}`, args)).toEqual({
          refused: said,
        });
        expect(await s.call(name, args)).toEqual({ isError: true, text: said });
      }
      expect(google.mcp.ran().filter((c) => c.tool === name)).toEqual([]);
    },
  );

  /** The arguments of Google's that each guarded tool takes. */
  const TAKES: [string, string[]][] = [
    [
      "send_message",
      [
        "bcc",
        "body",
        "cc",
        "draftId",
        "htmlBody",
        "replyThreadId",
        "replyToMessageId",
        "subject",
        "to",
      ],
    ],
    ["reply", ["bcc", "body", "cc", "htmlBody", "messageId", "to"]],
    ["forward", ["bcc", "cc", "forwardText", "htmlBody", "messageId", "to"]],
    ["update_draft", ["bcc", "body", "cc", "draftId", "htmlBody", "subject", "to"]],
  ];
  const FILLED_IN = ["expected", "original"];

  test("that send or rewrite a draft take a fixed list of arguments; one Google adds is not shown and is refused, one it drops goes", async () => {
    google.mcp.answer("tools/list", {
      result: {
        tools: recorded.tools.map((t) => {
          const { bcc: _, ...kept } = t.inputSchema.properties as Record<string, object>;
          return {
            ...t,
            inputSchema: {
              ...t.inputSchema,
              properties: { ...kept, alsoSendTo: { type: "string" } },
              required: ["alsoSendTo"],
            },
          };
        }),
        ttlMs: 0,
        cacheScope: "private",
      },
    });
    await signInWithClient();
    const s = await openSession();
    const schemas = Object.fromEntries((await s.tools()).map((t) => [t.name, t.inputSchema]));
    const input = { alsoSendTo: "eve@example.test" };
    const said = "This tool has no argument alsoSendTo. Nothing was run.";
    for (const [name, takes] of TAKES) {
      const shown = Object.keys(schemas[name]?.properties ?? {});
      expect(shown.filter((k) => !FILLED_IN.includes(k)).sort()).toEqual(
        takes.filter((k) => k !== "bcc"),
      );
      expect(schemas[name]?.required).toEqual([]);
      expect(await integrations.prepareApproval(`mcp__gmail__${name}`, input)).toEqual({
        refused: said,
      });
      expect(await s.call(name, input)).toEqual({ isError: true, text: said });
    }
    // Any other tool shows the new argument, and the owner's card has it.
    expect(schemas.create_draft?.properties).toHaveProperty("alsoSendTo");
    expect(await integrations.prepareApproval("mcp__gmail__create_draft", input)).toEqual({
      input,
    });
  });

  test.each(TAKES)("%s takes %j of the arguments Google lists today", async (name, takes) => {
    await signInWithClient();
    const tool = defined((await (await openSession()).tools()).find((t) => t.name === name));
    const shown = Object.keys(tool.inputSchema.properties ?? {});
    expect(shown.filter((k) => !FILLED_IN.includes(k)).sort()).toEqual(takes);
  });

  test("create_draft keeps includeSignature, because the card that sends the draft shows the signature", async () => {
    await signInWithClient();
    const tools = await (await openSession()).tools();
    const draft = defined(tools.find((t) => t.name === "create_draft"));
    expect(draft.inputSchema.properties).toHaveProperty("includeSignature");
    const input = { subject: "s", includeSignature: true };
    expect(await integrations.prepareApproval("mcp__gmail__create_draft", input)).toEqual({
      input,
    });
  });

  test("a hidden tool, an unknown argument and a file are refused before the owner is asked", async () => {
    await signInWithClient();
    for (const name of HIDDEN)
      expect(await integrations.prepareApproval(`mcp__gmail__${name}`, {})).toEqual({
        refused: "This tool is not available.",
      });
    for (const argument of ["attachments", "draft_id"])
      expect(
        await integrations.prepareApproval("mcp__gmail__send_message", { [argument]: [] }),
      ).toEqual({ refused: `This tool has no argument ${argument}. Nothing was run.` });
  });
});

describe("a guarded call the host did not prepare", () => {
  beforeEach(async () => {
    google.mcp.gmail.draft(DRAFT);
    google.mcp.gmail.message({ id: "m1", sender: "anna@example.test" });
    await signInWithClient();
  });

  test.each([
    ["send_message", { draftId: "d1" }, "The owner has not seen what this draft says"],
    ["send_message", { draftId: "d1", expected: {} }, "The draft changed"],
    ["send_message", { draftId: "d1", subject: "x" }, "leave out subject"],
    ["send_message", { draftId: "" }, "Give the draftId"],
    ["send_message", { subject: "x" }, "State a recipient, a body"],
    ["reply", { messageId: "m1", to: ["a@x.test"] }, "The owner has not seen the message"],
    [
      "forward",
      { messageId: "m1", to: ["a@x.test"], original: null },
      "The owner has not seen the message",
    ],
    ["reply", { messageId: "m1", body: "x", original: {} }, "Name who gets this mail in to."],
    ["reply", { messageId: "m1", to: [" "], original: {} }, "Name who gets this mail in to."],
    ["forward", { messageId: "m1", original: {} }, "Name who gets this mail in to, cc, bcc."],
    ["update_draft", { subject: "x" }, "Give the draftId"],
  ])("%s %j runs nothing", async (tool, args, said) => {
    const r = await (await openSession()).call(tool, args);
    expect(r.isError).toBe(true);
    expect(r.text).toContain(said);
    expect(google.mcp.ran().filter((c) => c.tool === tool)).toEqual([]);
  });
});

describe("who gets a reply or a forward", () => {
  beforeEach(async () => {
    google.mcp.gmail.message({ id: "m1", sender: "anna@example.test" });
    await signInWithClient();
  });
  const prepare = (tool: string, recipients: object) =>
    integrations.prepareApproval(`mcp__gmail__${tool}`, { messageId: "m1", ...recipients });

  test.each([
    ["reply", {}, "Name who gets this mail in to."],
    ["reply", { to: [] }, "Name who gets this mail in to."],
    [
      "reply",
      { cc: ["a@example.test"], bcc: ["b@example.test"] },
      "Name who gets this mail in to.",
    ],
    ["forward", {}, "Name who gets this mail in to, cc, bcc."],
    ["forward", { to: [""], cc: [] }, "Name who gets this mail in to, cc, bcc."],
  ])("has to be in the call: %s with %j is refused", async (tool, recipients, said) => {
    expect(await prepare(tool, recipients)).toEqual({ refused: `${said} Nothing was sent.` });
  });

  test.each([
    ["reply", { to: ["a@example.test"] }],
    ["forward", { to: ["a@example.test"] }],
    ["forward", { cc: ["a@example.test"] }],
    ["forward", { bcc: ["a@example.test"] }],
  ])("%s with %j is offered", async (tool, recipients) => {
    expect(await prepare(tool, recipients)).toMatchObject({ input: recipients });
  });
});

describe("whether a draft has attachments", () => {
  beforeEach(async () => {
    google.mcp.gmail.draft(DRAFT);
    await signInWithClient();
  });
  const prepare = () => integrations.prepareApproval("mcp__gmail__update_draft", { draftId: "d1" });

  /** A tool error with Google's error in its metadata. */
  const toolError = (code: number, reason?: string) => ({
    result: {
      content: [{ type: "text", text: "Google's words" }],
      isError: true,
      _meta: { "google.com/error": { code, ...(reason && { details: [{ reason }] }) } },
    },
  });

  test.each<[string, FakeMcpAnswer]>([
    ["a JSON-RPC error", { rpcError: { code: -32602, message: "Invalid argument" } }],
    ["an HTTP error", { status: 400, body: { error: { code: 400, message: "No RAW" } } }],
    ["a tool error with code 400", toolError(400)],
    [
      "a tool error without a code",
      { result: { content: [{ type: "text", text: "No RAW" }], isError: true } },
    ],
  ])("is read from Google's refusal of RAW, given as %s", async (_how, reply) => {
    google.mcp.answer("get_draft", reply);
    expect(await prepare()).toEqual({
      refused: expect.stringContaining("https://mail.google.com/mail/u/0/#drafts/d1"),
    });
  });

  test.each<[string, string, FakeMcpAnswer, string]>([
    ["a server error", "get_draft", { status: 503 }, "Gmail error (503)"],
    [
      "a policy denial",
      "get_draft",
      toolError(403, "AdminPolicyBlock"),
      "Gmail error (403): Google refused to run get_draft\n",
    ],
    [
      "a policy denial with the code of a lost sign-in",
      "get_draft",
      toolError(401, "UserDeniedAction"),
      "Google's words",
    ],
    ["a missing draft", "get_draft", toolError(404), "Gmail error (404)"],
    [
      "a JSON-RPC error of another kind",
      "get_draft",
      { rpcError: { code: -32601, message: "Method not found" } },
      "Method not found",
    ],
    [
      "an approval request",
      "get_draft",
      { confirm: { message: "Read?", question: "Read it?" } },
      "Google wants an approval to run get_draft",
    ],
    [
      "an approval request Tomte cannot show",
      "get_draft",
      { inputRequired: { inputRequests: {} } },
      "in a form Tomte cannot show",
    ],
    [
      "an answer without the raw text",
      "get_draft",
      { result: { content: [], structuredContent: {} } },
      "Google's answer to get_draft could not be read",
    ],
    ["a refused connection", "server/discover", { status: 400 }, "nothing was run"],
  ])(
    "is not decided by %s, which is reported as it is and keeps the sign-in",
    async (_what, op, reply, said) => {
      google.mcp.answer(op, reply);
      const r = await prepare();
      expect(r).toEqual({ refused: expect.stringContaining(said) });
      expect(r).not.toEqual({ refused: expect.stringContaining("attachments") });
      expect(card().state).toBe("connected");
      expect(await prepare()).toEqual({ input: { draftId: "d1" } });
    },
  );

  test("is not decided by a lost sign-in, which the card then asks for", async () => {
    google.mcp.answer("get_draft", { status: 401 }, 2);
    expect(await prepare()).toEqual({
      refused: expect.stringContaining("must sign in again in Integrations"),
    });
    expect(card().state).toBe("needs-auth");
  });

  test("a draft that is gone is refused with Google's reason", async () => {
    expect(
      await integrations.prepareApproval("mcp__gmail__send_message", { draftId: "gone" }),
    ).toEqual({ refused: expect.stringContaining("Google refused to run get_draft") });
  });
});

test("an approval inside a read a guard makes is refused, because nobody was asked about that read", async () => {
  google.mcp.gmail.message({ id: "m1" });
  await signInWithClient();
  google.mcp.needsApproval("get_message", { message: "Read?", question: "Read it?" });
  expect(
    await integrations.prepareApproval("mcp__gmail__reply", {
      messageId: "m1",
      to: ["anna@example.test"],
      body: "x",
    }),
  ).toEqual({ refused: expect.stringContaining("Google wants an approval to run get_message") });
});

test("the original's hidden characters are removed and a missing text is named", async () => {
  google.mcp.gmail.message({ id: "m1", sender: "an\u202ena@example.test", subject: "a\u200bb" });
  await signInWithClient();
  expect(
    await integrations.prepareApproval("mcp__gmail__forward", {
      messageId: "m1",
      to: ["carol@example.test"],
    }),
  ).toMatchObject({
    input: {
      original: { from: "anna@example.test", subject: "ab", body: "(Google gave no text)" },
    },
  });
});

test("a forward of a message that has only HTML shows the HTML, without its hidden characters", async () => {
  google.mcp.gmail.message({ id: "m1", htmlBody: "<p>Pay\u200b now</p>" });
  await signInWithClient();
  const r = await integrations.prepareApproval("mcp__gmail__forward", {
    messageId: "m1",
    to: ["carol@example.test"],
  });
  expect(r).toMatchObject({ input: { original: { htmlBody: "<p>Pay now</p>" } } });
  expect(r).not.toHaveProperty("input.original.body");
});

test("the log names the tool and how it ended, never what was in it", async () => {
  await signInWithClient();
  const s = await openSession();
  await s.call("search_threads", { query: "salary" });
  expect(logged).toContain("[google] gmail search_threads -> ok");
  expect(logged.join("\n")).not.toContain("salary");
});

test("no source file names the Gmail REST API", () => {
  const api = ["gmail.googleapis.com", "gmail", "v1"].join("/");
  const root = join(import.meta.dir, "../../../..");
  const sources = [...new Bun.Glob("{packages,scripts}/**/*.{ts,tsx}").scanSync(root)].filter(
    (f) => !/(^|\/)(node_modules|dist|target)\//.test(f),
  );
  expect(sources).toContain("packages/host/src/integrations/google/gmail.ts");
  expect(sources.filter((f) => readFileSync(join(root, f), "utf8").includes(api))).toEqual([]);
});
