import { expect } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";

import { journey, until, type JourneyHost } from "../testing/journey.ts";

/** The tables that hold a row of the bot, and the names of its secrets. */
function leftOf(host: JourneyHost, botId: string) {
  const tables = host.db
    .query<{ name: string }, []>(
      `SELECT m.name FROM sqlite_master m JOIN pragma_table_info(m.name) c
       WHERE m.type = 'table' AND c.name = 'bot_id' ORDER BY m.name`,
    )
    .all()
    .map((t) => t.name);
  return {
    tables: tables.filter(
      (t) => host.db.query(`SELECT 1 FROM ${t} WHERE bot_id = ? LIMIT 1`).get(botId) !== null,
    ),
    secrets: [...host.secrets.entries.keys()].filter((name) => name.includes(botId)),
  };
}

journey(
  "deleting a bot removes its routines, waits and tokens, and nothing of another bot",
  async (start) => {
    const host = await start();
    const keep = host.createBot("Keep");
    const gone = host.createBot("Gone");
    host.world.script = async (t) => {
      if (t.text.includes("<scheduled-routine")) await t.run("rm notes.txt");
    };
    const page = await host.page();
    for (const [i, botId] of [keep, gone].entries()) {
      await host.ok("/api/open", { botId });
      await host.ok("/api/send", { text: "hello" });
      await host.idle(botId);
      await host.ok("/api/bots/events-token", { botId });
      const { id } = await host.ok<{ id: string }>("/api/routines/create", {
        botId,
        name: "nightly",
        instruction: "clean up",
        schedule: { kind: "cron", expr: "0 3 * * *", tz: "UTC" },
      });
      await host.ok("/api/routines/run", { id });
      await page.next("approve", i + 1);
      await host.idle(botId);
    }
    const held = leftOf(host, gone);
    expect(held.tables).toEqual(expect.arrayContaining(["human_waits", "routines"]));
    expect(held.secrets).toHaveLength(1);
    const kept = leftOf(host, keep);

    await host.ok("/api/bots/delete", { botId: gone });
    await until(() => host.server.currentBotId() === keep);
    expect(leftOf(host, gone)).toEqual({ tables: [], secrets: [] });
    expect(existsSync(join(host.dataRoot, "bots", gone))).toBe(false);
    expect(leftOf(host, keep)).toEqual(kept);
  },
);
