import { expect } from "bun:test";

import type { Routine, RoutineRun } from "@tomte/contract/events";

import { journey, until, type JourneyHost } from "../testing/journey.ts";

const EXPIRY = 24 * 60 * 60_000 + 1;
/** Never fires by itself while a journey runs: every run here is started by hand. */
const YEARLY = { kind: "cron", expr: "0 3 1 1 *", tz: "UTC" };

/** A bot with its chat open and one routine. */
async function withRoutine(host: JourneyHost) {
  const botId = host.createBot("Ada");
  await host.ok("/api/open", { botId });
  const { id } = await host.ok<Routine>("/api/routines/create", {
    botId,
    name: "nightly",
    instruction: "report",
    schedule: YEARLY,
  });
  const runs = () => host.ok<RoutineRun[]>("/api/routines/runs", { id });
  /** Starts a run by hand and waits until the bot is done with it, whatever became of it. */
  const run = async () => {
    await host.ok("/api/routines/run", { id });
    await until(async () => (await runs()).every((r) => r.status !== "running"));
    await host.idle(botId);
  };
  return { botId, id, run, runs };
}

const openNotices = (host: JourneyHost) =>
  host.db
    .query<{ title: string; body: string | null }, []>(
      "SELECT title, body FROM external_events WHERE kind = 'notice' AND state = 'open' ORDER BY rowid",
    )
    .all();

journey(
  "a host starts at the first try when the fifth failure in a row is a wait that expired while it was down",
  async (start) => {
    let now = Date.now();
    const host = await start({ options: { now: () => now } });
    const { id, botId, run, runs } = await withRoutine(host);
    host.world.script = (t) => t.fail("boom");
    for (let n = 0; n < 4; n++) await run();
    expect(openNotices(host)).toEqual([]);

    host.world.script = async (t) => t.say((await t.run("rm x")) ? "ran it" : "was refused");
    await run();
    expect((await runs())[0]?.status).toBe("waiting");

    now += EXPIRY;
    host.world.script = (t) => t.say("ok");
    await host.restart();
    await host.idle(botId);

    expect((await runs())[0]).toMatchObject({ status: "failed", error: "approval expired" });
    const routines = await host.ok<Routine[]>("/api/routines/list", { botId });
    expect(routines.find((r) => r.id === id)).toMatchObject({
      active: false,
      pausedReason: "failures",
    });
    expect(openNotices(host)).toEqual([
      { title: "nightly paused after 5 failed runs", body: "approval expired" },
    ]);
  },
);
