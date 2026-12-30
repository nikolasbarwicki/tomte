import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

import { z } from "zod";

import { secretName, type SecretStore } from "./secrets.ts";

const SCHEMA_V1 = `
CREATE TABLE IF NOT EXISTS routines (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  name TEXT NOT NULL,
  instruction TEXT NOT NULL,
  schedule TEXT NOT NULL,              -- JSON Schedule
  active INTEGER NOT NULL DEFAULT 1,
  catch_up INTEGER NOT NULL DEFAULT 1,
  last_scheduled_for INTEGER,          -- epoch ms of the last occurrence claimed (fired, caught up, or recorded missed)
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS routines_bot ON routines(bot_id);
CREATE TABLE IF NOT EXISTS routine_runs (
  id TEXT PRIMARY KEY,
  routine_id TEXT NOT NULL REFERENCES routines(id) ON DELETE CASCADE,
  trigger TEXT NOT NULL CHECK (trigger IN ('schedule','manual')),
  scheduled_for INTEGER,               -- NULL for manual runs
  status TEXT NOT NULL CHECK (status IN ('running','succeeded','failed','interrupted','skipped')),
  session_id TEXT,
  output TEXT,
  error TEXT,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  UNIQUE (routine_id, scheduled_for)   -- NULLs do not collide, so manual runs are unlimited
);
CREATE INDEX IF NOT EXISTS routine_runs_by_routine ON routine_runs(routine_id, started_at DESC);
`;

const SCHEMA_V2 = `
CREATE TABLE IF NOT EXISTS bot_activity (
  bot_id TEXT PRIMARY KEY,
  last_from TEXT CHECK (last_from IN ('user','bot')),
  last_text TEXT,                      -- newest chat message shown in the transcript, whitespace collapsed
  last_at INTEGER,
  seen_at INTEGER NOT NULL DEFAULT 0   -- when the user last had this bot's chat on screen
);
`;

const SCHEMA_V3 = `
CREATE TABLE IF NOT EXISTS integrations (
  id TEXT PRIMARY KEY,
  catalog_id TEXT,                     -- NULL for custom servers
  name TEXT NOT NULL UNIQUE,           -- the MCP server name: mcp__<name>__<tool>
  transport TEXT NOT NULL,             -- JSON Transport, never a secret
  auth TEXT NOT NULL,                  -- JSON Auth, never a secret
  enabled INTEGER NOT NULL DEFAULT 1,
  state TEXT NOT NULL CHECK (state IN ('disconnected','connected','needs-auth','failed')),
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS integration_tools (
  integration_id TEXT NOT NULL REFERENCES integrations(id) ON DELETE CASCADE,
  tool_name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  read_only INTEGER NOT NULL,
  destructive INTEGER NOT NULL,
  policy TEXT NOT NULL CHECK (policy IN ('off','ask','auto')),
  last_seen INTEGER NOT NULL,
  PRIMARY KEY (integration_id, tool_name)
);
`;

const SCHEMA_V4 = `
CREATE TABLE IF NOT EXISTS integration_skills (
  integration_id TEXT NOT NULL REFERENCES integrations(id) ON DELETE CASCADE,
  skill_name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (integration_id, skill_name)
);
`;

const SCHEMA_V5 = `
CREATE TABLE IF NOT EXISTS credential_entries (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  sign_in_url TEXT NOT NULL,
  origin TEXT NOT NULL,                -- derived from sign_in_url
  username TEXT NOT NULL,              -- the password lives only in the OS keychain
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS credential_grants (
  bot_id TEXT NOT NULL,
  entry_id TEXT NOT NULL REFERENCES credential_entries(id) ON DELETE CASCADE,
  granted_at INTEGER NOT NULL,
  PRIMARY KEY (bot_id, entry_id)
);
`;

const SCHEMA_V6 = `
CREATE TABLE IF NOT EXISTS handoffs (
  id TEXT PRIMARY KEY,
  requester_id TEXT NOT NULL,
  assignee_id TEXT NOT NULL,
  title TEXT NOT NULL,
  brief TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('submitted','working','input-required','completed','failed','canceled')),
  result TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS handoffs_requester ON handoffs(requester_id);
CREATE INDEX IF NOT EXISTS handoffs_assignee ON handoffs(assignee_id);
CREATE TABLE IF NOT EXISTS handoff_messages (
  id TEXT PRIMARY KEY,
  handoff_id TEXT NOT NULL REFERENCES handoffs(id) ON DELETE CASCADE,
  sender_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('brief','message','result','failure','cancel')),
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS handoff_messages_by_handoff ON handoff_messages(handoff_id, created_at);
`;

const SCHEMA_V7 = `
CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token_digest BLOB NOT NULL,          -- SHA-256 of the device token; the token itself is never stored
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER
);
CREATE TABLE IF NOT EXISTS pairing_codes (
  code_digest BLOB PRIMARY KEY,        -- SHA-256 of the normalized code
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
`;

const SCHEMA_V8 = `
CREATE TABLE IF NOT EXISTS pairing_failures (
  id INTEGER PRIMARY KEY CHECK (id = 1),  -- one row: failed exchanges since a pairing code was last created
  failures INTEGER NOT NULL
);
`;

const SCHEMA_V9 = `
ALTER TABLE devices ADD COLUMN launch INTEGER NOT NULL DEFAULT 0;  -- 1 for the device a desktop sidecar's launch token registered; never inferred from the name
CREATE UNIQUE INDEX devices_one_launch ON devices(launch) WHERE launch = 1;
`;

const SCHEMA_V10 = `
CREATE TABLE IF NOT EXISTS event_sources (
  bot_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  label TEXT NOT NULL,
  work TEXT,                           -- JSON WorkSnapshot; each event that carries one replaces it
  last_event_at INTEGER NOT NULL,
  archived INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (bot_id, source_id)
);
CREATE TABLE IF NOT EXISTS external_events (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  key TEXT NOT NULL,                   -- the sender's dedupe key
  source_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('question','failed','done','stopped','progress')),
  title TEXT NOT NULL,
  body TEXT,
  options TEXT,                        -- JSON array of suggested answers; questions only
  received_at INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('open','acted','dismissed','resolved','info')),
  UNIQUE (bot_id, key)
);
CREATE INDEX IF NOT EXISTS external_events_by_source ON external_events(bot_id, source_id, received_at);
`;

// The sidebar counts open items on every bots broadcast; this index holds only those rows.
const SCHEMA_V11 = `
CREATE INDEX IF NOT EXISTS external_events_open ON external_events(bot_id) WHERE state = 'open';
`;

// `blocked` joins the kinds of external event. SQLite cannot change a CHECK, so the table is rebuilt with its rows and
// rowids (arrival order) kept; the indexes went with the old table and are made again.
const SCHEMA_V12 = `
CREATE TABLE external_events_v12 (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  key TEXT NOT NULL,                   -- the sender's dedupe key
  source_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('question','blocked','failed','done','stopped','progress')),
  title TEXT NOT NULL,
  body TEXT,
  options TEXT,                        -- JSON array of suggested answers; questions only
  received_at INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('open','acted','dismissed','resolved','info')),
  UNIQUE (bot_id, key)
);
INSERT INTO external_events_v12 (rowid, id, bot_id, key, source_id, kind, title, body, options, received_at, state)
  SELECT rowid, id, bot_id, key, source_id, kind, title, body, options, received_at, state FROM external_events ORDER BY rowid;
DROP TABLE external_events;
ALTER TABLE external_events_v12 RENAME TO external_events;
CREATE INDEX external_events_by_source ON external_events(bot_id, source_id, received_at);
CREATE INDEX external_events_open ON external_events(bot_id) WHERE state = 'open';
`;

// An answer's relay (ADR-0008): where it goes, the sender's question id and the relay's state, kept on the event so that
// once-only survives retries and restarts. `relay_answer` is the accepted answer text, kept until a retry might need it.
const SCHEMA_V13 = `
ALTER TABLE external_events ADD COLUMN question_id TEXT;
ALTER TABLE external_events ADD COLUMN reply TEXT;                 -- JSON ReplyTarget
ALTER TABLE external_events ADD COLUMN relay_state TEXT NOT NULL DEFAULT 'none' CHECK (relay_state IN ('none','pending','relayed','failed'));
ALTER TABLE external_events ADD COLUMN relay_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE external_events ADD COLUMN relay_error TEXT;
ALTER TABLE external_events ADD COLUMN relay_answer TEXT;
`;

// The background-tasks chat mode's task log (ADR-0011), keyed by bot and Claude Code session. `loop_tasks` holds each background
// task's current state; `loop_events` is the append-only log beside it: progress and findings, activity, steers and the reports
// that never enter the front's CLI session, so a transcript replay reads them from here.
const SCHEMA_V14 = `
CREATE TABLE IF NOT EXISTS loop_tasks (
  bot_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  task_id TEXT NOT NULL,               -- the host's id of the task; an older build's is the one Claude Code gave its agent
  agent_type TEXT,
  model TEXT,
  effort TEXT,
  goal TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued','running','interrupted','done','failed','cancelled')),
  started_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  ended_at INTEGER,
  PRIMARY KEY (bot_id, session_id, task_id)
);
CREATE INDEX IF NOT EXISTS loop_tasks_active ON loop_tasks(bot_id) WHERE status IN ('queued','running');
CREATE TABLE IF NOT EXISTS loop_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bot_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('progress','activity','steer','report')),
  data TEXT NOT NULL                   -- JSON; the shape depends on kind
);
CREATE INDEX IF NOT EXISTS loop_events_by_session ON loop_events(bot_id, session_id, at);
CREATE INDEX IF NOT EXISTS loop_events_by_task ON loop_events(bot_id, session_id, task_id, kind);
`;

/** A queued task's `after_task` is the task it waits for, null for "when a slot frees". SQLite cannot add a column only when it is missing, so a database that already has it (one migrated again after its version was set back) is left alone. */
const SCHEMA_V15 = (db: Database) => {
  const columns = db.query<{ name: string }, []>("PRAGMA table_info(loop_tasks)").all();
  if (!columns.some((c) => c.name === "after_task"))
    db.run("ALTER TABLE loop_tasks ADD COLUMN after_task TEXT");
};

// Human waits (ADR-0009): every tool approval, question and takeover a bot raises, kept so an open wait survives
// a restart. `payload` and `actions` are JSON, shaped by `kind`. `run_id` is null for an attended wait; it has no foreign key to
// `routine_runs`, whose rebuild would otherwise cascade into this table. `outcome` is the action or answer picked, or `timeout`,
// `expired` or `cancelled`; `note` is the owner's note, or why the host cancelled the wait. `consumed_at` marks an `allow` that the
// bot's next call with the same input has used.
const SCHEMA_V16 = `
CREATE TABLE IF NOT EXISTS human_waits (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('tool_approval','question','takeover','credential')), -- 'credential' is retired (V28)
  run_id TEXT,
  session_id TEXT,
  payload TEXT NOT NULL,
  actions TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','answered','expired','cancelled')),
  outcome TEXT,
  note TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  resolved_at INTEGER,
  consumed_at INTEGER
);
CREATE INDEX IF NOT EXISTS human_waits_open ON human_waits(bot_id, created_at) WHERE state = 'open';
CREATE INDEX IF NOT EXISTS human_waits_by_run ON human_waits(run_id) WHERE run_id IS NOT NULL;
`;

// A routine run can park (ADR-0009): `waiting` joins the run statuses. SQLite cannot change a CHECK, so `routine_runs` is rebuilt with
// its rows and rowids kept; the index went with the old table and is made again. `human_waits` has no foreign key to it, so the drop
// cascades nowhere. `human_waits.delivered_at` marks a wait of a run whose outcome the run has given the bot (in a resume message,
// or by continuing at once), so a restart between two answers of one park still delivers both together. A database migrated again
// after its version was set back (the old-database tests do) already has the wider table and the column, and one made by hand may
// have neither table; each is changed only when it needs it.
const REBUILD_ROUTINE_RUNS = `
CREATE TABLE routine_runs_v17 (
  id TEXT PRIMARY KEY,
  routine_id TEXT NOT NULL REFERENCES routines(id) ON DELETE CASCADE,
  trigger TEXT NOT NULL CHECK (trigger IN ('schedule','manual')),
  scheduled_for INTEGER,               -- NULL for manual runs
  status TEXT NOT NULL CHECK (status IN ('running','waiting','succeeded','failed','interrupted','skipped')),
  session_id TEXT,
  output TEXT,
  error TEXT,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  UNIQUE (routine_id, scheduled_for)   -- NULLs do not collide, so manual runs are unlimited
);
INSERT INTO routine_runs_v17 (rowid, id, routine_id, trigger, scheduled_for, status, session_id, output, error, started_at, finished_at)
  SELECT rowid, id, routine_id, trigger, scheduled_for, status, session_id, output, error, started_at, finished_at FROM routine_runs ORDER BY rowid;
DROP TABLE routine_runs;
ALTER TABLE routine_runs_v17 RENAME TO routine_runs;
CREATE INDEX routine_runs_by_routine ON routine_runs(routine_id, started_at DESC);
`;

const SCHEMA_V17 = (db: Database) => {
  const sql = db
    .query<{ sql: string }, []>(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'routine_runs'",
    )
    .get()?.sql;
  if (sql !== undefined && !sql.includes("'waiting'")) db.run(REBUILD_ROUTINE_RUNS);
  const columns = db.query<{ name: string }, []>("PRAGMA table_info(human_waits)").all();
  if (columns.length > 0 && !columns.some((c) => c.name === "delivered_at"))
    db.run("ALTER TABLE human_waits ADD COLUMN delivered_at INTEGER");
};

// Tools the owner chose "Always allow for this bot" on (ADR-0009): a rule is the tool's name and nothing more, kept per bot, and is
// read wherever a tool call would otherwise ask. Switching a tool off in Integrations still wins over it.
const SCHEMA_V18 = `
CREATE TABLE IF NOT EXISTS tool_allowances (
  bot_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (bot_id, tool_name)
);
`;

// Channels (ADR-0010): the one account linked per channel, and the one-time codes that link it. Only a code's digest is stored;
// `failures` counts wrong code-shaped attempts and is reset on every code of the channel when a new one is created.
const SCHEMA_V19 = `
CREATE TABLE IF NOT EXISTS channel_links (
  channel TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  label TEXT NOT NULL,
  linked_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS channel_link_codes (
  channel TEXT NOT NULL,
  code_digest BLOB NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  failures INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (channel, code_digest)
);
`;

// The card a channel sent for one needs-you item: an open external event (`event`) or a human wait (`wait`). A card is sent once per item
// (the unique key), keeps the message reference its channel needs to edit it, and is closed once its item left `open` and the card was edited.
const SCHEMA_V20 = `
CREATE TABLE IF NOT EXISTS channel_cards (
  channel TEXT NOT NULL,
  item_kind TEXT NOT NULL CHECK (item_kind IN ('event', 'wait')),
  item_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  message_ref TEXT NOT NULL,
  sent_at INTEGER NOT NULL,
  closed_at INTEGER,
  PRIMARY KEY (channel, item_kind, item_id)
);
CREATE INDEX IF NOT EXISTS channel_cards_by_ref ON channel_cards (channel, message_ref);
`;

// A routine's opt-in to a short result on the owner's linked channel when a run succeeds; existing routines stay off. A database migrated
// again after its version was set back (the old-database tests do) already has the column, and one made by hand may have no table.
const SCHEMA_V21 = (db: Database) => {
  const columns = db.query<{ name: string }, []>("PRAGMA table_info(routines)").all();
  if (columns.length > 0 && !columns.some((c) => c.name === "notify_result"))
    db.run("ALTER TABLE routines ADD COLUMN notify_result INTEGER NOT NULL DEFAULT 0");
};

// A routine the host stopped says why (`paused_reason`), and `notice` joins the kinds of external event: the host's own needs-you
// items. SQLite cannot change a CHECK, so `external_events` is rebuilt as step 12 did, with its rows, rowids and the columns the
// relay steps added kept; the indexes went with the old table and are made again. A database migrated again after its version was
// set back (the old-database tests do) already has the column and the wider table; each is changed only when it needs it.
const REBUILD_EXTERNAL_EVENTS = `
CREATE TABLE external_events_v22 (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  key TEXT NOT NULL,                   -- the sender's dedupe key
  source_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('question','blocked','failed','done','stopped','progress','notice')),
  title TEXT NOT NULL,
  body TEXT,
  options TEXT,                        -- JSON array of suggested answers; questions only
  received_at INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('open','acted','dismissed','resolved','info')),
  question_id TEXT,
  reply TEXT,                          -- JSON ReplyTarget
  relay_state TEXT NOT NULL DEFAULT 'none' CHECK (relay_state IN ('none','pending','relayed','failed')),
  relay_attempts INTEGER NOT NULL DEFAULT 0,
  relay_error TEXT,
  relay_answer TEXT,
  UNIQUE (bot_id, key)
);
INSERT INTO external_events_v22 (rowid, id, bot_id, key, source_id, kind, title, body, options, received_at, state, question_id, reply, relay_state, relay_attempts, relay_error, relay_answer)
  SELECT rowid, id, bot_id, key, source_id, kind, title, body, options, received_at, state, question_id, reply, relay_state, relay_attempts, relay_error, relay_answer FROM external_events ORDER BY rowid;
DROP TABLE external_events;
ALTER TABLE external_events_v22 RENAME TO external_events;
CREATE INDEX external_events_by_source ON external_events(bot_id, source_id, received_at);
CREATE INDEX external_events_open ON external_events(bot_id) WHERE state = 'open';
`;

const SCHEMA_V22 = (db: Database) => {
  const routines = db.query<{ name: string }, []>("PRAGMA table_info(routines)").all();
  if (routines.length > 0 && !routines.some((c) => c.name === "paused_reason"))
    db.run(
      "ALTER TABLE routines ADD COLUMN paused_reason TEXT CHECK (paused_reason IN ('failures','absence'))",
    );
  const sql = db
    .query<{ sql: string }, []>(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'external_events'",
    )
    .get()?.sql;
  if (sql !== undefined && !sql.includes("'notice'")) db.run(REBUILD_EXTERNAL_EVENTS);
};

// Run usage: what the host last saw of each session's cumulative cost and tokens (a run's usage is the difference), and what each run
// used. A column is added only when missing, as in V15: SQLite has no ADD COLUMN IF NOT EXISTS.
const SCHEMA_V23 = (db: Database) => {
  db.run(`
CREATE TABLE IF NOT EXISTS session_usage_marks (
  session_id TEXT PRIMARY KEY,
  cost_usd REAL NOT NULL,
  input_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  cache_read_tokens INTEGER NOT NULL,
  cache_creation_tokens INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);`);
  const have = db.query<{ name: string }, []>("PRAGMA table_info(routine_runs)").all();
  for (const [name, type] of [
    ["input_tokens", "INTEGER"],
    ["output_tokens", "INTEGER"],
    ["cache_read_tokens", "INTEGER"],
    ["cache_creation_tokens", "INTEGER"],
    ["total_cost_usd", "REAL"],
    ["parked_ms", "INTEGER NOT NULL DEFAULT 0"],
  ] as const)
    if (have.length > 0 && !have.some((c) => c.name === name))
      db.run(`ALTER TABLE routine_runs ADD COLUMN ${name} ${type}`);
};

// Parked time: when a waiting run's park began and how long it had worked before it, so the park survives a restart and the run's
// clock goes on from its active time. Columns are added only when missing, as in V23.
const SCHEMA_V24 = (db: Database) => {
  const have = db.query<{ name: string }, []>("PRAGMA table_info(routine_runs)").all();
  for (const [name, type] of [
    ["parked_at", "INTEGER"],
    ["active_ms", "INTEGER NOT NULL DEFAULT 0"],
  ] as const)
    if (have.length > 0 && !have.some((c) => c.name === name))
      db.run(`ALTER TABLE routine_runs ADD COLUMN ${name} ${type}`);
};

// The owner's presence (the absence pause): one row with the time of the last action and the time of the last warning. It is in the
// database so a restart does not reset the clock.
const SCHEMA_V25 = `
CREATE TABLE IF NOT EXISTS presence (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_action_at INTEGER NOT NULL,
  last_warned_at INTEGER                -- when the warning of this absence was raised; null once the owner is back
);
`;

// Whose session a usage mark is, so deleting a bot can remove its marks. A mark is backfilled from the routine runs and background-tasks
// rows that name its session; a chat session's mark stays null and is found through the bot's own session list when the bot is deleted.
const SCHEMA_V26 = (db: Database) => {
  const have = db.query<{ name: string }, []>("PRAGMA table_info(session_usage_marks)").all();
  if (!have.some((c) => c.name === "bot_id"))
    db.run("ALTER TABLE session_usage_marks ADD COLUMN bot_id TEXT");
  db.run("CREATE INDEX IF NOT EXISTS session_usage_marks_bot ON session_usage_marks(bot_id)");
  // A database that skipped the early steps has no run history to backfill from.
  const sources = db
    .query<{ n: number }, []>(
      "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('routines', 'routine_runs', 'loop_tasks', 'loop_events')",
    )
    .get()!.n;
  if (sources < 4) return;
  db.run(`
UPDATE session_usage_marks SET bot_id = COALESCE(
  (SELECT r.bot_id FROM routine_runs rr JOIN routines r ON r.id = rr.routine_id
     WHERE rr.session_id = session_usage_marks.session_id LIMIT 1),
  (SELECT bot_id FROM loop_tasks WHERE session_id = session_usage_marks.session_id LIMIT 1),
  (SELECT bot_id FROM loop_events WHERE session_id = session_usage_marks.session_id LIMIT 1)
) WHERE bot_id IS NULL;`);
};

// When a routine was last switched back on: only runs that started since count toward its pause after failed runs, so a resume
// means "try again". Null, as for every routine before this step, counts all its runs.
const SCHEMA_V27 = (db: Database) => {
  const have = db.query<{ name: string }, []>("PRAGMA table_info(routines)").all();
  if (have.length > 0 && !have.some((c) => c.name === "failures_from"))
    db.run("ALTER TABLE routines ADD COLUMN failures_from INTEGER");
};

const tableNames = (db: Database) =>
  new Set(
    db
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((r) => r.name),
  );

/**
 * Cancels the open waits that match `which`, a condition on `human_waits`, for a feature that is gone. They count as delivered (nothing is
 * left to tell a bot), and a run parked on one fails with `reason`, its other open waits cancelled with it: nothing would ever resume it.
 */
function cancelOpenWaits(db: Database, which: string, reason: string) {
  const t = Date.now();
  const tables = tableNames(db);
  if (!tables.has("human_waits")) return;
  if (tables.has("routine_runs")) {
    const runs = `SELECT run_id FROM human_waits WHERE ${which} AND state = 'open' AND run_id IS NOT NULL`;
    db.query(
      `UPDATE routine_runs SET status = 'failed', error = ?, finished_at = ?,
         parked_ms = parked_ms + COALESCE(MAX(? - parked_at, 0), 0), parked_at = NULL
       WHERE status = 'waiting' AND id IN (${runs})`,
    ).run(reason, t, t);
    db.query(
      `UPDATE human_waits SET state = 'cancelled', outcome = 'cancelled', note = ?, resolved_at = ?, delivered_at = ?
       WHERE state = 'open' AND run_id IN (${runs})`,
    ).run(reason, t, t);
  }
  db.query(
    `UPDATE human_waits SET state = 'cancelled', outcome = 'cancelled', note = ?, resolved_at = ?, delivered_at = ?
     WHERE ${which} AND state = 'open'`,
  ).run(reason, t, t);
}

// The credential vault is gone: its open waits are cancelled and its tables go. Its passwords are deleted from the secret store before
// this step, by `sweepVaultSecrets`. The 'credential' kind stays in the CHECK above.
const SCHEMA_V28 = (db: Database) => {
  cancelOpenWaits(db, "kind = 'credential'", "the credential vault was removed");
  db.run("DROP TABLE IF EXISTS credential_grants");
  db.run("DROP TABLE IF EXISTS credential_entries");
};

/**
 * Deletes the vault's passwords (`browser-credential:<entry id>`) from the secret store while `credential_entries` still names
 * them; V28 then drops the table. A no-op once it is gone. A secret that cannot be deleted is logged and left. Logs go to stderr:
 * in sidecar mode stdout carries the ready line only.
 */
async function sweepVaultSecrets(db: Database, secrets: SecretStore): Promise<void> {
  const present = db
    .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'credential_entries'")
    .get();
  if (!present) return;
  const ids = db.query<{ id: string }, []>("SELECT id FROM credential_entries").all();
  let deleted = 0;
  for (const { id } of ids) {
    try {
      await secrets.delete(`browser-credential:${id}`);
      deleted++;
    } catch (e) {
      console.error(`[db] deleting a stored website password failed: ${(e as Error).message}`);
    }
  }
  if (ids.length > 0)
    console.error(`[db] deleted ${deleted} of ${ids.length} stored website passwords`);
}

// When the owner last wrote to each bot, one row per bot; it chooses the harness of a new one. V37 drops `origin`.
const SCHEMA_V29 = `
CREATE TABLE IF NOT EXISTS chat_origins (
  bot_id TEXT PRIMARY KEY,
  origin TEXT NOT NULL,
  set_at INTEGER NOT NULL
);
`;

const StoredTransportType = z.object({ type: z.string() });
/** What a sweep needs of an integration's secret entry: the OAuth client, whatever its shape. */
const StoredSecret = z.object({
  oauth: z.object({ client: z.record(z.string(), z.unknown()).optional() }).optional(),
});

/** The ids of a catalog entry's rows whose transport is none of `types`, so a conversion does nothing the second time. */
function rowsNotOn(db: Database, catalogId: string, ...types: string[]): string[] {
  if (!tableNames(db).has("integrations")) return [];
  return db
    .query<{ id: string; transport: string }, [string]>(
      "SELECT id, transport FROM integrations WHERE catalog_id = ?",
    )
    .all(catalogId)
    .filter((r) => !types.includes(StoredTransportType.parse(JSON.parse(r.transport)).type))
    .map((r) => r.id);
}

/** Moves a row to `transport` and asks for a new sign-in there. */
const moveSignedOut = (db: Database, id: string, transport: object, at: number) =>
  db
    .query(
      "UPDATE integrations SET transport = ?, state = 'needs-auth', error = NULL, updated_at = ? WHERE id = ?",
    )
    .run(JSON.stringify(transport), at, id);

/** The built-in Gmail tool that replaces each tool of the hosted server; the four label tools became one. */
const HOSTED_GMAIL_TOOLS: Record<string, { replacedBy: string; readOnly: boolean }> = {
  search_threads: { replacedBy: "search_threads", readOnly: true },
  get_thread: { replacedBy: "get_thread", readOnly: true },
  list_drafts: { replacedBy: "list_drafts", readOnly: true },
  list_labels: { replacedBy: "list_labels", readOnly: true },
  create_draft: { replacedBy: "create_draft", readOnly: false },
  label_message: { replacedBy: "modify_labels", readOnly: false },
  label_thread: { replacedBy: "modify_labels", readOnly: false },
  unlabel_message: { replacedBy: "modify_labels", readOnly: false },
  unlabel_thread: { replacedBy: "modify_labels", readOnly: false },
};

// Gmail moved from Google's hosted MCP server, which the Claude CLI called, to a server built into the host. Each hosted row becomes a
// needs-auth built-in row. The hosted tools are dropped; only a tool the owner switched Off is kept, under the name of the built-in tool
// that replaces it (Off if any of the label tools was), so the switch survives. V33 moves these rows on.
const SCHEMA_V30 = (db: Database) => {
  const t = Date.now();
  for (const id of rowsNotOn(db, "gmail", "builtin", "google")) {
    const off = new Map<string, boolean>();
    for (const { tool_name } of db
      .query<{ tool_name: string }, [string]>(
        "SELECT tool_name FROM integration_tools WHERE integration_id = ? AND policy = 'off'",
      )
      .all(id)) {
      const known = HOSTED_GMAIL_TOOLS[tool_name];
      if (known) off.set(known.replacedBy, known.readOnly);
    }
    db.query("DELETE FROM integration_tools WHERE integration_id = ?").run(id);
    for (const [name, readOnly] of off)
      db.query(
        `INSERT INTO integration_tools (integration_id, tool_name, description, read_only, destructive, policy, last_seen)
         VALUES (?, ?, '', ?, 0, 'off', ?)`,
      ).run(id, name, readOnly ? 1 : 0, t);
    moveSignedOut(db, id, { type: "builtin", service: "gmail" }, t);
  }
};

/**
 * Takes the tokens of an earlier Gmail sign-in out of the secret store while the row is not on Google's MCP server as the host calls it;
 * V33 then converts the row. The owner's Google client stays, as it does on Disconnect, so signing in again needs no new client ID and
 * secret. A no-op once the row is converted. A secret that cannot be rewritten is logged and left: the row asks for a new sign-in anyway,
 * which replaces it.
 */
async function sweepOldGmailSecrets(db: Database, secrets: SecretStore): Promise<void> {
  for (const id of rowsNotOn(db, "gmail", "google")) {
    const name = secretName(id);
    try {
      const raw = await secrets.get(name);
      if (raw === null) continue;
      const client = StoredSecret.parse(JSON.parse(raw)).oauth?.client;
      if (client === undefined) await secrets.delete(name);
      else await secrets.set(name, JSON.stringify({ oauth: { client } }));
    } catch (e) {
      console.error(`[db] removing the old Gmail sign-in failed: ${(e as Error).message}`);
    }
  }
}

/**
 * The step after which the host calls Google's servers of `services` itself, in place of the CLI. The scopes are the same, so each row
 * keeps its sign-in, its state and the owner's tool settings; stored tools outside the service's table are removed at start.
 */
const hostCallsGoogle =
  (...services: string[]) =>
  (db: Database) => {
    for (const service of services)
      for (const id of rowsNotOn(db, service, "google"))
        db.query("UPDATE integrations SET transport = ? WHERE id = ?").run(
          JSON.stringify({ type: "google", service }),
          id,
        );
  };

const SCHEMA_V31 = hostCallsGoogle("google-calendar");

// The wait kind `google_confirmation`, Google's own approval of a call. The CHECK on `human_waits.kind` lists the kinds, so the table is
// built again with its rows and rowids kept, unless its CHECK already has the kind; the indexes went with the old table and are made
// again. 'credential' stays for the closed rows V28 kept.
const REBUILD_HUMAN_WAITS = `
CREATE TABLE human_waits_v32 (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('tool_approval','question','takeover','credential','google_confirmation')),
  run_id TEXT,
  session_id TEXT,
  payload TEXT NOT NULL,               -- JSON, per kind
  actions TEXT NOT NULL,               -- JSON array of { id, label }
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','answered','expired','cancelled')),
  outcome TEXT,
  note TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  resolved_at INTEGER,
  consumed_at INTEGER,
  delivered_at INTEGER
);
INSERT INTO human_waits_v32 (rowid, id, bot_id, kind, run_id, session_id, payload, actions, state, outcome, note, created_at, expires_at, resolved_at, consumed_at, delivered_at)
  SELECT rowid, id, bot_id, kind, run_id, session_id, payload, actions, state, outcome, note, created_at, expires_at, resolved_at, consumed_at, delivered_at FROM human_waits ORDER BY rowid;
DROP TABLE human_waits;
ALTER TABLE human_waits_v32 RENAME TO human_waits;
CREATE INDEX human_waits_open ON human_waits(bot_id, created_at) WHERE state = 'open';
CREATE INDEX human_waits_by_run ON human_waits(run_id) WHERE run_id IS NOT NULL;
`;

const SCHEMA_V32 = (db: Database) => {
  const sql = db
    .query<{ sql: string }, []>(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'human_waits'",
    )
    .get()?.sql;
  if (sql !== undefined && !sql.includes("'google_confirmation'")) db.run(REBUILD_HUMAN_WAITS);
};

/**
 * The tools of Google's Gmail server that are Off when the built-in server's tool was, because they do what it could do. `modify_labels`
 * could also add and remove the label SPAM and remove the label TRASH.
 */
const GMAIL_OFF_ALSO: Record<string, readonly string[]> = {
  modify_labels: [
    "label_thread",
    "unlabel_thread",
    "label_message",
    "unlabel_message",
    "update_message_labels",
    "create_label",
    "update_label",
    "mark_thread_spam",
    "unmark_thread_spam",
    "mark_message_spam",
    "unmark_message_spam",
    "untrash_thread",
    "untrash_message",
  ],
  send_message: ["reply", "forward"],
  trash_thread: ["trash_message"],
};
/**
 * The tools of Google's Gmail server that are Ask or Off when the built-in server's tool was, because they give out what it did. Only
 * `get_thread` gave out the text of a mail; `list_drafts` gave a snippet, and Google's gives the text.
 */
const GMAIL_READS_ALSO: Record<string, readonly string[]> = {
  get_thread: ["get_message", "get_draft", "list_drafts"],
  list_drafts: ["get_draft"],
};

// The host calls Google's Gmail server itself, in place of the built-in server on the REST API. Each other Gmail row becomes a needs-auth
// Google row: the owner signs in once, with the Google client already stored (the secret sweep before this step took the tokens
// out). A tool that keeps its name keeps its policy, one switched Off switches its counterparts Off, and a read on Ask puts its counterparts
// on Ask; of two policies for one tool the stricter wins. The start-up sync removes the tools that are gone and adds the rest. The
// arguments have other names, so no approval of a Gmail call holds any longer: open ones are cancelled, and an Allow not used yet is used
// up. A converted row means the step has run, so it leaves everything alone.
const SCHEMA_V33 = (db: Database) => {
  if (!tableNames(db).has("integrations")) return;
  const t = Date.now();
  const rows = rowsNotOn(db, "gmail", "google");
  if (!rows.length && db.query("SELECT 1 FROM integrations WHERE name = 'gmail'").get()) return;
  for (const id of rows) {
    const strict = db
      .query<{ tool_name: string; policy: "ask" | "off" }, [string]>(
        "SELECT tool_name, policy FROM integration_tools WHERE integration_id = ? AND policy IN ('ask', 'off')",
      )
      .all(id);
    for (const { tool_name, policy } of strict)
      for (const name of [
        ...(GMAIL_READS_ALSO[tool_name] ?? []),
        ...(policy === "off" ? (GMAIL_OFF_ALSO[tool_name] ?? []) : []),
      ])
        db.query(
          `INSERT INTO integration_tools (integration_id, tool_name, description, read_only, destructive, policy, last_seen)
           VALUES (?, ?, '', 0, 0, ?, ?)
           ON CONFLICT (integration_id, tool_name) DO UPDATE SET policy = excluded.policy WHERE policy <> 'off'`,
        ).run(id, name, policy, t);
    moveSignedOut(db, id, { type: "google", service: "gmail" }, t);
  }
  db.run(
    "DELETE FROM tool_allowances WHERE tool_name IN ('mcp__gmail__modify_labels', 'mcp__gmail__get_attachment')",
  );
  const approvals = `kind = 'tool_approval' AND substr(json_extract(payload, '$.tool'), 1, 12) = 'mcp__gmail__'`;
  cancelOpenWaits(db, approvals, "Gmail moved to Google's MCP server; ask the bot again");
  db.query(
    `UPDATE human_waits SET consumed_at = ? WHERE ${approvals} AND state = 'answered' AND consumed_at IS NULL`,
  ).run(t);
};

const SCHEMA_V34 = hostCallsGoogle("google-drive", "google-docs", "google-sheets");

/**
 * A background task is a session of its own that the host runs: `brief` is what it was asked in full, `native_id` its harness's id of
 * that session. Both are null for a task of an older build, which ran inside the front's Claude Code session.
 */
const SCHEMA_V35 = `
ALTER TABLE loop_tasks ADD COLUMN brief TEXT;
ALTER TABLE loop_tasks ADD COLUMN native_id TEXT;
`;

/**
 * From here on a closed wait of no run has `delivered_at` only once its outcome was taken, and one without it is sent again at start
 * (ADR-0009). What closed before was sent when it closed, so none of it is sent again. A task's steer is likewise listed as unconsumed until
 * its `taken` row exists, so the earlier ones get theirs.
 */
const SCHEMA_V36 = (db: Database) => {
  const tables = tableNames(db);
  if (tables.has("human_waits"))
    db.run(
      "UPDATE human_waits SET delivered_at = resolved_at WHERE run_id IS NULL AND state <> 'open' AND delivered_at IS NULL",
    );
  if (tables.has("loop_events"))
    db.run(
      `INSERT INTO loop_events (bot_id, session_id, task_id, at, kind, data)
       SELECT bot_id, session_id, task_id, at, kind, json_set(data, '$.state', 'taken') FROM loop_events
       WHERE kind = 'steer' AND json_extract(data, '$.state') = 'sent' ORDER BY id`,
    );
};

// The channels layer is gone: its tables go, with a routine's opt-in to a result on the phone and where the owner's latest message
// came from. `chat_origins.set_at` stays. The Telegram bot token is deleted from the secret store before this step, by
// `sweepChannelToken`.
const SCHEMA_V37 = (db: Database) => {
  db.run("DROP TABLE IF EXISTS channel_cards");
  db.run("DROP TABLE IF EXISTS channel_link_codes");
  db.run("DROP TABLE IF EXISTS channel_links");
  for (const [table, column] of [
    ["routines", "notify_result"],
    ["chat_origins", "origin"],
  ] as const) {
    const have = db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all();
    if (have.some((c) => c.name === column)) db.run(`ALTER TABLE ${table} DROP COLUMN ${column}`);
  }
};

/**
 * Deletes the Telegram bot token (`channel-token:telegram`) from the secret store while `channel_links` still exists; V37 then drops
 * the table. A no-op once it is gone. A token that cannot be deleted is logged and left. Logs go to stderr, as above.
 */
async function sweepChannelToken(db: Database, secrets: SecretStore): Promise<void> {
  if (!tableNames(db).has("channel_links")) return;
  try {
    await secrets.delete("channel-token:telegram");
  } catch (e) {
    console.error(`[db] deleting the stored Telegram bot token failed: ${(e as Error).message}`);
  }
}

const MIGRATIONS = [
  SCHEMA_V1,
  SCHEMA_V2,
  SCHEMA_V3,
  SCHEMA_V4,
  SCHEMA_V5,
  SCHEMA_V6,
  SCHEMA_V7,
  SCHEMA_V8,
  SCHEMA_V9,
  SCHEMA_V10,
  SCHEMA_V11,
  SCHEMA_V12,
  SCHEMA_V13,
  SCHEMA_V14,
  SCHEMA_V15,
  SCHEMA_V16,
  SCHEMA_V17,
  SCHEMA_V18,
  SCHEMA_V19,
  SCHEMA_V20,
  SCHEMA_V21,
  SCHEMA_V22,
  SCHEMA_V23,
  SCHEMA_V24,
  SCHEMA_V25,
  SCHEMA_V26,
  SCHEMA_V27,
  SCHEMA_V28,
  SCHEMA_V29,
  SCHEMA_V30,
  SCHEMA_V31,
  SCHEMA_V32,
  SCHEMA_V33,
  SCHEMA_V34,
  SCHEMA_V35,
  SCHEMA_V36,
  SCHEMA_V37,
];

/** The schema version this binary writes and the newest database it can open. */
export const SCHEMA_VERSION = MIGRATIONS.length;

/** A database written by a newer binary than this one. Running on it would skip migrations it has no knowledge of, so the host refuses it. */
export class DatabaseTooNew extends Error {
  constructor(
    readonly databaseVersion: number,
    readonly knownVersion: number,
  ) {
    super(
      `the database is at schema version ${databaseVersion}, newer than the version ${knownVersion} this host knows. ` +
        `Update the host to the version that wrote it, or restore a database backup made by this version. The database was not changed.`,
    );
  }
}

/** Reads `PRAGMA user_version` and throws `DatabaseTooNew` when it is past `SCHEMA_VERSION`; it writes nothing. */
function schemaVersion(db: Database): number {
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get()!;
  if (user_version > SCHEMA_VERSION) throw new DatabaseTooNew(user_version, SCHEMA_VERSION);
  return user_version;
}

/** Applies pending schema versions, tracked in `PRAGMA user_version`; refuses (`DatabaseTooNew`) a database newer than `SCHEMA_VERSION` before changing anything. */
export function migrate(db: Database): Database {
  const user_version = schemaVersion(db);
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA foreign_keys = ON");
  for (const [i, schema] of MIGRATIONS.entries()) {
    if (user_version > i) continue;
    db.transaction(() => {
      if (typeof schema === "string") db.run(schema);
      else schema(db);
      db.run(`PRAGMA user_version = ${i + 1}`);
    })();
  }
  return db;
}

const DB_FILE = "tomte.db";

/** Opens the database in the data root, creating the directory and the file on first run; the secrets of removed features are swept from `secrets` before the migrations drop the tables that name them. */
export async function openDb(dataRoot: string, secrets: SecretStore): Promise<Database> {
  mkdirSync(dataRoot, { recursive: true });
  const db = new Database(join(dataRoot, DB_FILE), { create: true });
  try {
    schemaVersion(db);
    await sweepVaultSecrets(db, secrets);
    await sweepOldGmailSecrets(db, secrets);
    await sweepChannelToken(db, secrets);
    return migrate(db);
  } catch (e) {
    db.close();
    throw e;
  }
}

/** The database file in the data root, and the write-ahead log and shared-memory files SQLite keeps beside it in WAL mode. */
export const dbFiles = (dataRoot: string): string[] => {
  const file = join(dataRoot, DB_FILE);
  return [file, `${file}-wal`, `${file}-shm`];
};

/**
 * Writes a consistent copy of the database to `path` with SQLite's `VACUUM INTO` (one moment in time, no `-wal` beside it) and replaces
 * whatever is there. The copy goes to a temporary name first, so a crash never leaves a half-written file under the name an automatic
 * rollback would restore. The file is private to the service user, like the database.
 */
export function snapshotDatabase(db: Database, path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const partial = `${path}.partial`;
  rmSync(partial, { force: true });
  try {
    db.run("VACUUM INTO ?", [partial]);
    chmodSync(partial, 0o600);
    renameSync(partial, path);
  } catch (e) {
    rmSync(partial, { force: true });
    throw e;
  }
}
