import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { GoogleService } from "@tomte/contract/events";

// A database of the release in which the Claude CLI called all five of Google's servers (schema 29), opened by this one: only Gmail needs
// a new sign-in. What Gmail's own steps do in detail is in `gmail-cutover.test.ts`.
import { migrate, openDb } from "../platform/db.ts";
import { rewind } from "../platform/old-database.ts";
import { memorySecrets, secretName } from "../platform/secrets.ts";
import { defined } from "../testing/defined.ts";
import { fakeGoogle, type FakeGoogle } from "../testing/fake-google.ts";
import { createIntegrations } from "./index.ts";

const FROM = 29;
const HOUR = 3_600_000;
const ALL = GoogleService.options;
const KEPT = ALL.filter((s) => s !== "gmail");
/** What the owner set in the old release; every other tool has its default. */
const POLICIES: Record<GoogleService, Record<string, "auto" | "ask" | "off">> = {
  gmail: { create_draft: "off" },
  "google-calendar": { list_events: "ask", create_event: "auto", delete_event: "off" },
  "google-drive": {
    search_files: "ask",
    create_file: "auto",
    trash_file: "off",
    update_file: "auto",
    upload_file_revision: "off",
  },
  "google-docs": { read_doc: "off", update_doc: "auto" },
  "google-sheets": {
    get_values: "ask",
    append_values: "auto",
    batch_clear_values: "off",
    update_spreadsheet: "auto",
  },
};
/** Tools that overwrite; the old database has them without the destructive mark. */
const OVERWRITES: [GoogleService, string][] = [
  ["google-drive", "update_file"],
  ["google-drive", "upload_file_revision"],
  ["google-docs", "update_doc"],
  ["google-sheets", "update_spreadsheet"],
];
const RULES = [
  "mcp__gmail__label_message",
  "mcp__google-calendar__update_event",
  "mcp__google-docs__update_doc",
  "mcp__google-drive__share_file",
  "mcp__google-sheets__update_values",
];

let scratch: string;
let google: FakeGoogle;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "google-upgrade-"));
  google = fakeGoogle();
});
afterEach(async () => {
  await google.stop();
  rmSync(scratch, { recursive: true, force: true });
});

const idOf = (service: GoogleService) => `catalog:${service}`;

/** The old database on disk, with a row for each service. */
function oldDatabase(row: { enabled: number; state: string; error: string | null }) {
  const db = migrate(new Database(join(scratch, "tomte.db"), { create: true }));
  for (const service of ALL) {
    db.query(
      `INSERT INTO integrations (id, catalog_id, name, transport, auth, enabled, state, error, created_at, updated_at)
       VALUES (?, ?, ?, ?, '{"kind":"none"}', ?, ?, ?, 1, 7)`,
    ).run(
      idOf(service),
      service,
      service,
      JSON.stringify({ type: "http", url: `https://${service}.example.test/mcp/v1` }),
      row.enabled,
      row.state,
      row.error,
    );
    for (const [tool, policy] of Object.entries(POLICIES[service]))
      db.query("INSERT INTO integration_tools VALUES (?, ?, 'old', 0, 0, ?, 1)").run(
        idOf(service),
        tool,
        policy,
      );
  }
  for (const rule of RULES) db.query("INSERT INTO tool_allowances VALUES ('bot', ?, 1)").run(rule);
  rewind(db, FROM);
  db.close();
}

async function open(secrets: ReturnType<typeof memorySecrets>) {
  const db = await openDb(scratch, secrets);
  const integrations = createIntegrations({
    db,
    secrets,
    hostDir: scratch,
    onChange: () => {},
    oauthRedirectUrl: "http://127.0.0.1:9/oauth/callback",
    google: google.endpoints,
    log: () => {},
  });
  const card = (service: GoogleService) =>
    defined(integrations.list().find((i) => i.catalogId === service));
  return {
    db,
    integrations,
    card,
    states: () => Object.fromEntries(ALL.map((s) => [s, card(s).state])),
    policies: () =>
      Object.fromEntries(
        ALL.map((s) => [s, Object.fromEntries(card(s).tools.map((t) => [t.name, t.policy]))]),
      ),
    rules: () =>
      db
        .query<{ tool_name: string }, []>(
          "SELECT tool_name FROM tool_allowances ORDER BY tool_name",
        )
        .all()
        .map((r) => r.tool_name),
  };
}

test("five connected services keep four sign-ins, every policy and rule, and need one Gmail sign-in; a second run changes nothing", async () => {
  oldDatabase({ enabled: 1, state: "connected", error: null });
  const secrets = memorySecrets();
  const client = { client_id: google.client.id, client_secret: google.client.secret };
  for (const service of ALL)
    await secrets.set(
      secretName(idOf(service)),
      JSON.stringify({
        oauth: {
          client,
          tokens: {
            access_token: google.issueAccessToken(),
            refresh_token: `1//${service}`,
            token_type: "Bearer",
          },
          expiresAt: Date.now() + HOUR,
        },
      }),
    );
  const signIns = () => KEPT.map((s) => secrets.entries.get(secretName(idOf(s))));
  const before = signIns();
  const connected = Object.fromEntries(ALL.map((s) => [s, "connected" as const]));

  const first = await open(secrets);
  expect(first.states()).toEqual({ ...connected, gmail: "needs-auth" });
  expect(signIns()).toEqual(before);
  expect(first.policies()).toMatchObject(POLICIES);
  for (const [service, name] of OVERWRITES)
    expect(first.card(service).tools.find((t) => t.name === name)).toMatchObject({
      destructive: true,
      policy: defined(POLICIES[service][name]),
    });
  expect(first.rules()).toEqual(RULES);
  for (const service of ALL)
    expect(first.card(service).transport).toEqual({ type: "google", service });
  const session = await first.integrations.session();
  expect(Object.keys(session.googleServers).sort()).toEqual([...KEPT].sort());
  expect(session.mcpServers).toEqual({});
  // The stored tokens work: each service answers its check with them.
  for (const service of KEPT)
    expect((await first.integrations.probe(idOf(service))).state).toBe("connected");

  const { authorizeUrl } = await first.integrations.connectOAuth(idOf("gmail"));
  const x = await google.approve(authorizeUrl);
  expect((await first.integrations.finishOAuth(x.state, { code: x.code })).state).toBe("connected");
  const gmailSignIn = secrets.entries.get(secretName(idOf("gmail")));
  const policies = first.policies();
  rewind(first.db, FROM);
  first.db.close();

  const second = await open(secrets);
  expect(second.states()).toEqual(connected);
  expect(signIns()).toEqual(before);
  expect(secrets.entries.get(secretName(idOf("gmail")))).toBe(gmailSignIn);
  expect(second.policies()).toEqual(policies);
  expect(second.rules()).toEqual(RULES);
  expect(Object.keys((await second.integrations.session()).googleServers).sort()).toEqual(
    [...ALL].sort(),
  );
  second.db.close();
});

test("a card that was switched off and failed stays so", async () => {
  oldDatabase({ enabled: 0, state: "failed", error: "connection failed" });
  const { db, card } = await open(memorySecrets());
  for (const service of KEPT)
    expect(card(service)).toMatchObject({
      enabled: false,
      state: "failed",
      error: "connection failed",
      updatedAt: 7,
      transport: { type: "google", service },
    });
  db.close();
});
