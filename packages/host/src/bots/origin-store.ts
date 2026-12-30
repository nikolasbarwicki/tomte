import type { Database } from "bun:sqlite";

/** Records that the owner's latest message to the bot came from `origin`, now. */
export function setOrigin(db: Database, botId: string, origin: string, at: number) {
  db.query(
    `INSERT INTO chat_origins (bot_id, origin, set_at) VALUES (?, ?, ?)
     ON CONFLICT (bot_id) DO UPDATE SET origin = excluded.origin, set_at = excluded.set_at`,
  ).run(botId, origin, at);
}

/** When the owner last wrote to each bot they ever wrote to, by bot id. */
export function ownerMessageTimes(db: Database): Map<string, number> {
  return new Map(
    db
      .query<{ bot_id: string; set_at: number }, []>("SELECT bot_id, set_at FROM chat_origins")
      .all()
      .map((r) => [r.bot_id, r.set_at]),
  );
}

export function deleteOrigin(db: Database, botId: string) {
  db.query("DELETE FROM chat_origins WHERE bot_id = ?").run(botId);
}
