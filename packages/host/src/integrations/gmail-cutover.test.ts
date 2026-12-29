import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Databases of the releases before the host called Google's Gmail server: at schema 29 the row names the server the CLI called, at 30 to
// 32 the server built into the host. Opening one leaves a card that asks for one sign-in with the client the owner already entered.
import { migrate, openDb } from "../platform/db.ts";
import { memorySecrets, secretName } from "../platform/secrets.ts";
import { defined } from "../testing/defined.ts";
import { fakeGoogle, type FakeGoogle } from "../testing/fake-google.ts";
import { createIntegrations } from "./index.ts";

const ID = "catalog:gmail";
const REASON = "Gmail moved to Google's MCP server; ask the bot again";
const HOSTED = { type: "http", url: "https://hosted-gmail.example.test/mcp/v1" };
const BUILTIN = { type: "builtin", service: "gmail" };
const TOKENS = { access_token: "ya29.old", refresh_token: "1//old", token_type: "Bearer" };

let scratch: string;
let google: FakeGoogle;
let client: { client_id: string; client_secret: string };

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "gmail-cutover-"));
  google = fakeGoogle();
  client = { client_id: google.client.id, client_secret: google.client.secret };
});
afterEach(async () => {
  await google.stop();
  rmSync(scratch, { recursive: true, force: true });
});

const file = () => join(scratch, "tomte.db");
const secretOf = (oauth: object) => JSON.stringify({ oauth });

/** A connected Gmail row in a database at `version`, with the tool settings of the owner. */
function oldDatabase(
  version: number,
  transport: object,
  tools: Record<string, string> = {},
  enabled = 1,
) {
  const db = migrate(new Database(file(), { create: true }));
  db.query(
    `INSERT INTO integrations (id, catalog_id, name, transport, auth, enabled, state, error, created_at, updated_at)
     VALUES (?, 'gmail', 'gmail', ?, '{"kind":"none"}', ?, 'connected', NULL, 1, 1)`,
  ).run(ID, JSON.stringify(transport), enabled);
  for (const [name, policy] of Object.entries(tools))
    db.query("INSERT INTO integration_tools VALUES (?, ?, 'old', 0, 0, ?, 1)").run(
      ID,
      name,
      policy,
    );
  setVersion(db, version);
  return db;
}
const setVersion = (db: Database, version: number) => db.run(`PRAGMA user_version = ${version}`);

function open(db: Database, secrets = memorySecrets()) {
  const integrations = createIntegrations({
    db,
    secrets,
    hostDir: scratch,
    onChange: () => {},
    oauthRedirectUrl: "http://127.0.0.1:9/oauth/callback",
    google: google.endpoints,
    log: () => {},
  });
  const card = () => defined(integrations.list().find((i) => i.catalogId === "gmail"));
  return {
    integrations,
    card,
    policies: () => Object.fromEntries(card().tools.map((t) => [t.name, t.policy])),
  };
}

/** What `modify_labels` could do. */
const LABEL_TOOLS_OFF = {
  label_thread: "off",
  unlabel_thread: "off",
  label_message: "off",
  unlabel_message: "off",
  update_message_labels: "off",
  create_label: "off",
  update_label: "off",
  mark_thread_spam: "off",
  unmark_thread_spam: "off",
  mark_message_spam: "off",
  unmark_message_spam: "off",
  untrash_thread: "off",
  untrash_message: "off",
};

describe.each([
  [29, "the CLI's server", HOSTED],
  [30, "the built-in server", BUILTIN],
  [32, "the built-in server", BUILTIN],
] as const)("schema %i, Gmail on %s", (version, _name, transport) => {
  test("asks for one sign-in with the stored client, and the next opening leaves that sign-in alone", async () => {
    oldDatabase(version, transport).close();
    const secrets = memorySecrets();
    await secrets.set(secretName(ID), secretOf({ client, tokens: TOKENS, expiresAt: 1 }));
    await secrets.set(secretName("other"), "kept");

    const db = await openDb(scratch, secrets);
    expect(JSON.parse(defined(secrets.entries.get(secretName(ID))))).toEqual({ oauth: { client } });
    expect(secrets.entries.get(secretName("other"))).toBe("kept");
    const { integrations, card } = open(db, secrets);
    expect(card()).toMatchObject({
      id: ID,
      state: "needs-auth",
      error: null,
      enabled: true,
      transport: { type: "google", service: "gmail" },
    });
    expect((await integrations.session()).googleServers).toEqual({});

    const { authorizeUrl } = await integrations.connectOAuth(ID);
    expect(new URL(authorizeUrl).searchParams.get("client_id")).toBe(client.client_id);
    const x = await google.approve(authorizeUrl);
    expect((await integrations.finishOAuth(x.state, { code: x.code })).state).toBe("connected");
    const signedIn = secrets.entries.get(secretName(ID));
    integrations.setPolicy(ID, "search_threads", "off");
    setVersion(db, version);
    db.close();

    const again = await openDb(scratch, secrets);
    expect(secrets.entries.get(secretName(ID))).toBe(signedIn);
    const after = open(again, secrets);
    expect(after.card().state).toBe("connected");
    expect(after.policies()).toMatchObject({ search_threads: "off", get_thread: "auto" });
    again.close();
  });

  test("keeps a card the owner switched off switched off", async () => {
    oldDatabase(version, transport, {}, 0).close();
    const db = await openDb(scratch, memorySecrets());
    expect(open(db).card()).toMatchObject({ enabled: false, state: "needs-auth" });
    db.close();
  });
});

test("the built-in server's tools keep their settings, and one that was Off switches off what does the same", async () => {
  oldDatabase(32, BUILTIN, {
    search_threads: "ask",
    get_thread: "off",
    create_draft: "auto",
    modify_labels: "off",
    trash_thread: "off",
    send_message: "off",
    get_attachment: "auto",
  }).close();
  const db = await openDb(scratch, memorySecrets());
  const policies = open(db).policies();
  expect(Object.keys(policies)).toHaveLength(26);
  expect(policies).not.toHaveProperty("modify_labels");
  expect(policies).not.toHaveProperty("get_attachment");
  expect(policies).toMatchObject({
    search_threads: "ask",
    get_thread: "off",
    get_message: "off",
    create_draft: "auto",
    ...LABEL_TOOLS_OFF,
    trash_thread: "off",
    trash_message: "off",
    send_message: "off",
    reply: "off",
    forward: "off",
    list_labels: "auto",
  });
  db.close();
});

type Reads = Record<"get_thread" | "get_message" | "list_drafts" | "get_draft", string>;
const reads = (
  get_thread: string,
  get_message: string,
  list_drafts: string,
  get_draft: string,
): Reads => ({ get_thread, get_message, list_drafts, get_draft });

test.each<[old: Partial<Reads>, now: Reads]>([
  [{ get_thread: "auto", list_drafts: "auto" }, reads("auto", "auto", "auto", "auto")],
  [{ get_thread: "ask", list_drafts: "auto" }, reads("ask", "ask", "ask", "ask")],
  [{ get_thread: "off", list_drafts: "auto" }, reads("off", "off", "off", "off")],
  [{ get_thread: "auto", list_drafts: "ask" }, reads("auto", "auto", "ask", "ask")],
  [{ get_thread: "auto", list_drafts: "off" }, reads("auto", "auto", "off", "off")],
  [{ get_thread: "ask", list_drafts: "off" }, reads("ask", "ask", "off", "off")],
  [{ get_thread: "off", list_drafts: "ask" }, reads("off", "off", "off", "off")],
  [
    { get_thread: "ask", get_message: "off", list_drafts: "ask", get_draft: "off" },
    reads("ask", "off", "ask", "off"),
  ],
])("reads on Ask or Off carry to the tools that give out the same: %j", async (old, now) => {
  oldDatabase(32, BUILTIN, old).close();
  const db = await openDb(scratch, memorySecrets());
  expect(open(db).policies()).toMatchObject({ search_threads: "auto", ...now });
  db.close();
});

test.each(["ask", "auto"])("a label tool on %s switches nothing off", async (policy) => {
  oldDatabase(32, BUILTIN, { modify_labels: policy }).close();
  const db = await openDb(scratch, memorySecrets());
  const policies = open(db).policies();
  for (const name of Object.keys(LABEL_TOOLS_OFF)) expect(policies[name]).toBe("ask");
  expect(Object.values(policies)).not.toContain("off");
  db.close();
});

test("the CLI's server's tools carry over only when they were Off, a label tool onto every label tool", async () => {
  oldDatabase(29, HOSTED, {
    search_threads: "off",
    get_thread: "ask",
    label_message: "off",
    unlabel_thread: "auto",
  }).close();
  const db = await openDb(scratch, memorySecrets());
  expect(open(db).policies()).toMatchObject({
    search_threads: "off",
    get_thread: "auto",
    get_message: "auto",
    ...LABEL_TOOLS_OFF,
    send_message: "ask",
    reply: "ask",
  });
  db.close();
});

describe("rules and approvals given for the old tools", () => {
  function withWaits() {
    const db = oldDatabase(32, BUILTIN);
    for (const tool of [
      "mcp__gmail__create_draft",
      "mcp__gmail__modify_labels",
      "mcp__gmail__get_attachment",
      "WebFetch",
    ])
      db.query("INSERT INTO tool_allowances VALUES ('bot', ?, 1)").run(tool);
    db.run(`INSERT INTO routines (id, bot_id, name, instruction, schedule, active, catch_up, notify_result, created_at, updated_at)
      VALUES ('r', 'bot', 'n', 'i', '{"kind":"hourly","minute":0}', 1, 0, 0, 1, 1)`);
    for (const run of ["gmail-run", "other-run"])
      db.query(
        "INSERT INTO routine_runs (id, routine_id, trigger, status, started_at, parked_at) VALUES (?, 'r', 'manual', 'waiting', 1, 2)",
      ).run(run);
    addWait(db, "gmail", "tool_approval", "gmail-run", "mcp__gmail__send_message");
    addWait(db, "same-run", "question", "gmail-run");
    addWait(db, "other", "tool_approval", "other-run", "mcp__github__merge");
    addWait(db, "allowed", "tool_approval", null, "mcp__gmail__send_message");
    addWait(db, "other-allowed", "tool_approval", null, "mcp__github__merge");
    db.run(
      "UPDATE human_waits SET state = 'answered', outcome = 'allow', resolved_at = 3 WHERE id IN ('allowed', 'other-allowed')",
    );
    return db;
  }
  function addWait(db: Database, id: string, kind: string, run: string | null, tool?: string) {
    db.query(
      `INSERT INTO human_waits (id, bot_id, kind, run_id, payload, actions, created_at, expires_at)
       VALUES (?, 'bot', ?, ?, ?, '[]', 2, ?)`,
    ).run(id, kind, run, JSON.stringify(tool ? { tool, input: {} } : { question: "?" }), 1e15);
  }
  const waitsIn = (db: Database) =>
    Object.fromEntries(
      db
        .query<{ id: string; state: string; note: string | null; used: number }, []>(
          "SELECT id, state, note, consumed_at IS NOT NULL AS used FROM human_waits",
        )
        .all()
        .map((w) => [w.id, [w.state, w.note, w.used]]),
    );

  test("an open approval is cancelled with its parked run, an unused Allow is used up, and other tools keep theirs", async () => {
    withWaits().close();
    const db = await openDb(scratch, memorySecrets());
    expect(waitsIn(db)).toEqual({
      gmail: ["cancelled", REASON, 0],
      "same-run": ["cancelled", REASON, 0],
      other: ["open", null, 0],
      allowed: ["answered", null, 1],
      "other-allowed": ["answered", null, 0],
    });
    expect(
      db.query("SELECT id, status, error, parked_at FROM routine_runs ORDER BY id").all(),
    ).toEqual([
      { id: "gmail-run", status: "failed", error: REASON, parked_at: null },
      { id: "other-run", status: "waiting", error: null, parked_at: 2 },
    ]);
    expect(db.query("SELECT tool_name FROM tool_allowances ORDER BY tool_name").all()).toEqual([
      { tool_name: "WebFetch" },
      { tool_name: "mcp__gmail__create_draft" },
    ]);
    db.close();
  });

  test("a second run leaves an approval of the new tools open", async () => {
    withWaits().close();
    const db = await openDb(scratch, memorySecrets());
    addWait(db, "new", "tool_approval", "other-run", "mcp__gmail__reply");
    setVersion(db, 32);
    db.close();
    const again = await openDb(scratch, memorySecrets());
    expect(waitsIn(again).new).toEqual(["open", null, 0]);
    expect(again.query("SELECT status FROM routine_runs WHERE id = 'other-run'").get()).toEqual({
      status: "waiting",
    });
    again.close();
  });
});

describe("the stored sign-in", () => {
  test("without a client is deleted", async () => {
    oldDatabase(32, BUILTIN).close();
    const secrets = memorySecrets();
    await secrets.set(secretName(ID), secretOf({ tokens: TOKENS }));
    (await openDb(scratch, secrets)).close();
    expect(secrets.entries.has(secretName(ID))).toBe(false);
  });

  test("that cannot be rewritten is logged without its contents, and the card still asks for a sign-in", async () => {
    oldDatabase(32, BUILTIN).close();
    const secrets = memorySecrets();
    await secrets.set(secretName(ID), secretOf({ client, tokens: TOKENS }));
    const failing = {
      ...secrets,
      set: async () => {
        throw new Error("keychain locked");
      },
    };
    const logged: string[] = [];
    const err = spyOn(console, "error").mockImplementation((...a: unknown[]) => {
      logged.push(a.join(" "));
    });
    try {
      const db = await openDb(scratch, failing);
      expect(open(db, failing).card().state).toBe("needs-auth");
      db.close();
    } finally {
      err.mockRestore();
    }
    expect(logged.join("\n")).toContain("keychain locked");
    expect(logged.join("\n")).not.toContain("ya29");
  });
});
