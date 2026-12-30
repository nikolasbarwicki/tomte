import { expect } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import type { EventAccess, ExternalEventPosted } from "@tomte/contract/api";
import type { BotSummary, Routine, RoutineRun } from "@tomte/contract/events";

import { programs } from "../testing/hermetic.ts";
import { journey, until, type JourneyHost } from "../testing/journey.ts";
import type { Turn } from "../testing/scripted-clis.ts";

const DAY = 24 * 60 * 60_000;
/** Never comes due by itself while a journey runs. */
const YEARLY = { kind: "cron", expr: "0 3 1 1 *", tz: "UTC" };

const fails = (error: string) => (t: Turn) => t.fail(error);
const asksFirst = async (t: Turn) => t.say((await t.run("rm x")) ? "ran it" : "was refused");
const succeeds = (t: Turn) => t.say("ok");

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
  /** Waits until the bot is done with every run, whatever became of it. */
  const settled = async () => {
    await until(async () => (await runs()).every((r) => r.status !== "running"));
    await host.idle(botId);
  };
  /** Starts a run by hand and sees it through. */
  const run = async () => {
    await host.ok("/api/routines/run", { id });
    await settled();
  };
  return { botId, id, run, runs, settled };
}

const openNotices = (host: JourneyHost) =>
  host.db
    .query<{ id: string; title: string; body: string | null }, []>(
      "SELECT id, title, body FROM external_events WHERE kind = 'notice' AND state = 'open' ORDER BY rowid",
    )
    .all();

journey(
  "a routine run that fails stays in needs-you until the owner dismisses it, one item per routine",
  async (start) => {
    const host = await start();
    const { botId, run } = await withRoutine(host);

    host.world.script = fails("disk full");
    await run();
    expect(openNotices(host)).toMatchObject([
      { title: "nightly failed", body: expect.stringContaining("disk full") },
    ]);
    host.world.script = fails("no network");
    await run();
    expect(openNotices(host)).toMatchObject([
      { title: "nightly failed", body: expect.stringContaining("no network") },
    ]);
    host.world.script = succeeds;
    await run();
    const [item] = openNotices(host);
    expect(item).toMatchObject({ body: expect.stringContaining("no network") });

    expect(await host.ok("/api/bots/events/dismiss", { botId, id: item?.id })).toEqual({
      closed: true,
    });
    expect(openNotices(host)).toEqual([]);
    host.world.script = fails("no network");
    await run();
    expect(openNotices(host)).toMatchObject([
      { title: "nightly failed", body: expect.stringContaining("no network") },
    ]);
    // The bot was sent the runs and nothing else.
    expect(host.world.heard).toHaveLength(4);
  },
);

journey(
  "a routine paused for failing shows only that, and a deleted routine shows nothing",
  async (start) => {
    const host = await start();
    const { id, run } = await withRoutine(host);
    const page = await host.page();
    host.world.script = fails("boom");
    for (let n = 0; n < 5; n++) await run();
    expect(openNotices(host)).toMatchObject([
      { title: "nightly paused after 5 failed runs", body: expect.stringContaining("boom") },
    ]);
    // A rise of the count shows a banner, so it never says two on the way.
    const counts = page.of("bots").map((e) => (e.bots as BotSummary[])[0]?.needsYou);
    expect(Math.max(...counts.map(Number))).toBe(1);

    // Switched on again, its next failure is told as any other.
    await host.ok("/api/routines/update", { id, active: true });
    await run();
    expect(openNotices(host)).toMatchObject([
      { title: "nightly failed", body: expect.stringContaining("boom") },
    ]);
    await host.ok("/api/routines/delete", { id });
    expect(openNotices(host)).toEqual([]);
  },
);

journey(
  "a scheduled run that fails and one the host's restart interrupts are told too",
  async (start) => {
    const host = await start();
    const { botId, id, runs, settled } = await withRoutine(host);
    host.world.script = fails("boom");
    // An occurrence that came due while the host was down is run when it starts, and the next is almost a day away.
    const due = new Date(Date.now() - 60 * 60_000);
    host.db.run("UPDATE routines SET created_at = ?, last_scheduled_for = NULL WHERE id = ?", [
      Date.now() - 400 * DAY,
      id,
    ]);
    host.db.run("UPDATE routines SET schedule = ? WHERE id = ?", [
      JSON.stringify({
        kind: "cron",
        expr: `${due.getUTCMinutes()} ${due.getUTCHours()} * * *`,
        tz: "UTC",
      }),
      id,
    ]);
    await host.restart();
    await until(async () => (await runs()).length === 1);
    await settled();
    expect((await runs())[0]).toMatchObject({ trigger: "schedule", status: "failed" });
    expect(openNotices(host)).toMatchObject([
      { title: "nightly failed", body: expect.stringContaining("boom") },
    ]);

    const heard = host.world.heard.length;
    host.world.script = () => new Promise<void>(() => {});
    await host.ok("/api/routines/run", { id });
    await until(() => host.world.heard.length > heard);
    await host.restart();
    await host.idle(botId);
    expect(openNotices(host)).toMatchObject([
      { title: "nightly was interrupted", body: (await runs())[0]?.error },
    ]);
  },
);

journey(
  "a run that the host's stopping cuts off is interrupted, also when something else takes long to stop",
  async (start) => {
    const host = await start();
    const { botId, id, runs } = await withRoutine(host);
    // A relay that is still running and takes a while to die: the host waits for its end.
    const command = join(host.root, "relay");
    let relaying = false;
    programs.set(command, ({ exit, onKill }) => {
      relaying = true;
      const die = (turns: number): unknown =>
        turns === 0 ? exit(143) : setImmediate(() => die(turns - 1));
      onKill(() => die(10));
    });
    writeFileSync(
      join(host.dataRoot, "relay.json"),
      JSON.stringify({ adapters: { fake: { command, args: ["{message}"] } } }),
      { mode: 0o600 },
    );
    const { token } = await host.ok<EventAccess>("/api/bots/events-token", { botId });
    const posted = await fetch(`${host.clientUrl}/api/bots/${botId}/events`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        kind: "question",
        key: "k1",
        source: { id: "auth", label: "auth" },
        title: "Which database?",
        reply: { kind: "fake", agent: "coord" },
      }),
    });
    const { id: eventId } = (await posted.json()) as ExternalEventPosted;
    await host.idle(botId);
    await host.ok("/api/send", { text: "Postgres", eventId });
    await until(() => relaying);
    await host.idle(botId);

    const heard = host.world.heard.length;
    host.world.script = () => new Promise<void>(() => {});
    await host.ok("/api/routines/run", { id });
    await until(() => host.world.heard.length > heard);
    await host.restart();
    expect((await runs())[0]).toMatchObject({ status: "interrupted" });
    expect(openNotices(host)).toMatchObject([{ title: "nightly was interrupted" }]);
  },
);

journey("a wait that expired while the host was down is named in needs-you", async (start) => {
  let now = Date.now();
  const host = await start({ options: { now: () => now } });
  const { botId, run } = await withRoutine(host);
  host.world.script = asksFirst;
  await run();
  expect(openNotices(host)).toEqual([]);

  now += DAY + 1;
  host.world.script = succeeds;
  await host.restart();
  await host.idle(botId);
  expect(openNotices(host)).toMatchObject([
    { title: "nightly failed", body: "approval for Bash expired" },
  ]);
});

journey(
  "a host starts at the first try when the fifth failure in a row is a wait that expired while it was down",
  async (start) => {
    let now = Date.now();
    const host = await start({ options: { now: () => now } });
    const { id, botId, run, runs } = await withRoutine(host);
    host.world.script = fails("boom");
    for (let n = 0; n < 4; n++) await run();
    host.world.script = asksFirst;
    await run();
    expect((await runs())[0]?.status).toBe("waiting");

    now += DAY + 1;
    host.world.script = succeeds;
    await host.restart();
    await host.idle(botId);

    expect((await runs())[0]).toMatchObject({ status: "failed", error: "approval expired" });
    const routines = await host.ok<Routine[]>("/api/routines/list", { botId });
    expect(routines.find((r) => r.id === id)).toMatchObject({
      active: false,
      pausedReason: "failures",
    });
    expect(openNotices(host)).toMatchObject([
      { title: "nightly paused after 5 failed runs", body: "approval expired" },
    ]);
  },
);

journey(
  "deleting a bot closes what its runs raised and its parked run raises nothing",
  async (start) => {
    const host = await start();
    const { botId, run } = await withRoutine(host);
    host.world.script = fails("boom");
    await run();
    expect(openNotices(host)).toHaveLength(1);
    host.world.script = asksFirst;
    await run();
    await host.ok("/api/bots/delete", { botId });
    await host.restart();
    expect(host.db.query("SELECT 1 FROM external_events").all()).toEqual([]);
    expect(host.db.query("SELECT 1 FROM routines").all()).toEqual([]);
  },
);
