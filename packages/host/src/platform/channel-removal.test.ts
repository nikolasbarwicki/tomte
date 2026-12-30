import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { migrate, openDb } from "./db.ts";
import { rewind } from "./old-database.ts";
import { memorySecrets } from "./secrets.ts";

let root: string | undefined;
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

/** A database at V36 with Telegram linked: the channel tables, a routine that sends its result to the phone and two bots written to. */
function channelDatabase(dataRoot: string) {
  const db = migrate(new Database(join(dataRoot, "tomte.db"), { create: true }));
  db.run(`CREATE TABLE channel_links (
    channel TEXT PRIMARY KEY, account_id TEXT NOT NULL, label TEXT NOT NULL, linked_at INTEGER NOT NULL)`);
  db.run(`CREATE TABLE channel_link_codes (
    channel TEXT NOT NULL, code_digest BLOB NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER,
    failures INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (channel, code_digest))`);
  db.run(`CREATE TABLE channel_cards (
    channel TEXT NOT NULL, item_kind TEXT NOT NULL CHECK (item_kind IN ('event', 'wait')), item_id TEXT NOT NULL,
    bot_id TEXT NOT NULL, message_ref TEXT NOT NULL, sent_at INTEGER NOT NULL, closed_at INTEGER,
    PRIMARY KEY (channel, item_kind, item_id))`);
  db.run("CREATE INDEX channel_cards_by_ref ON channel_cards (channel, message_ref)");
  db.run("INSERT INTO channel_links VALUES ('telegram', '1', 'Ada', 1)");
  db.run("ALTER TABLE routines ADD COLUMN notify_result INTEGER NOT NULL DEFAULT 0");
  db.run("DROP TABLE chat_origins");
  db.run(
    "CREATE TABLE chat_origins (bot_id TEXT PRIMARY KEY, origin TEXT NOT NULL, set_at INTEGER NOT NULL)",
  );
  db.run("INSERT INTO chat_origins VALUES ('a', 'web', 10), ('b', 'telegram', 20)");
  db.run(`INSERT INTO routines (id, bot_id, name, instruction, schedule, active, catch_up, notify_result, created_at, updated_at)
    VALUES ('r', 'a', 'nightly', 'clean up', '{"kind":"hourly","minute":0}', 1, 0, 1, 3, 4)`);
  db.run(`INSERT INTO routine_runs (id, routine_id, trigger, status, output, started_at, finished_at)
    VALUES ('run', 'r', 'manual', 'succeeded', 'done', 5, 6)`);
  rewind(db, 36);
  db.close();
}

/** The tables and indexes left of the channels layer. */
const channelObjects = (db: Database) =>
  db.query("SELECT name FROM sqlite_master WHERE tbl_name LIKE 'channel%'").all();

const contents = (db: Database) => ({
  schema: db.query("SELECT type, name, sql FROM sqlite_master ORDER BY name").all(),
  routines: db.query("SELECT * FROM routines").all(),
  runs: db.query("SELECT * FROM routine_runs").all(),
  origins: db.query("SELECT * FROM chat_origins ORDER BY bot_id").all(),
});

test("opening a database with Telegram linked deletes the token, the channel tables and columns, and keeps the rest", async () => {
  root = mkdtempSync(join(tmpdir(), "tomte-db-"));
  channelDatabase(root);
  const old = new Database(join(root, "tomte.db"));
  const runs = old.query("SELECT * FROM routine_runs").all();
  const { notify_result: _, ...routine } = old
    .query<{ notify_result: number }, []>("SELECT * FROM routines")
    .get()!;
  old.close();
  const secrets = memorySecrets();
  await secrets.set("channel-token:telegram", "123:token");
  await secrets.set("integration:x", "kept");

  const db = await openDb(root, secrets);

  expect([...secrets.entries.keys()]).toEqual(["integration:x"]);
  expect(channelObjects(db)).toEqual([]);
  const migrated = contents(db);
  expect(migrated.routines).toEqual([routine]);
  expect(migrated.runs).toEqual(runs);
  expect(migrated.origins).toEqual([
    { bot_id: "a", set_at: 10 },
    { bot_id: "b", set_at: 20 },
  ]);
  db.close();

  const again = await openDb(root, secrets);
  expect(contents(again)).toEqual(migrated);
  expect([...secrets.entries.keys()]).toEqual(["integration:x"]);
  again.close();
});

test("a token that cannot be deleted does not stop the database from opening, and is not tried again", async () => {
  root = mkdtempSync(join(tmpdir(), "tomte-db-"));
  channelDatabase(root);
  const tried: string[] = [];
  const locked = {
    ...memorySecrets(),
    delete: async (name: string) => {
      tried.push(name);
      throw new Error("keychain locked");
    },
  };

  const db = await openDb(root, locked);
  expect(channelObjects(db)).toEqual([]);
  db.close();
  (await openDb(root, locked)).close();

  expect(tried).toEqual(["channel-token:telegram"]);
});
