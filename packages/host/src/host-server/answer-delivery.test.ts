// An answered, denied or expired card is given to its bot or task until a turn has taken it, however the host stops in between.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { setChatMode } from "../bots/index.ts";
import { migrate } from "../platform/db.ts";
import {
  backgroundTasksBot,
  calls,
  frontCalls,
  frontHeard,
  say,
  startsTask,
  taskDoes,
  tasksHeard,
  tasksOf,
} from "../testing/background-tasks.ts";
import { defined } from "../testing/defined.ts";
import { startHandoffHost, type HandoffHost } from "../testing/test-host.ts";

const DAY = 24 * 60 * 60_000;

let host: HandoffHost;
let scratch: string;
const savedConfig = process.env.CLAUDE_CONFIG_DIR;

beforeEach(async () => {
  scratch = mkdtempSync(join(tmpdir(), "answer-delivery-"));
  process.env.CLAUDE_CONFIG_DIR = join(scratch, "claude-config");
  host = await startHandoffHost(
    ["--data-root", join(scratch, "state")],
    undefined,
    undefined,
    undefined,
    { TOMTE_ASK_APPROVAL: "1" },
  );
});
afterEach(async () => {
  await host.stop();
  if (savedConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = savedConfig;
  rmSync(scratch, { recursive: true, force: true });
});

/** Closes the host and leaves it time to do what a closing host should not. */
async function stop() {
  await host.server.close();
  await Bun.sleep(1000);
}

const openCards = () =>
  host.db
    .query<{ id: string }, []>("SELECT id FROM human_waits WHERE state = 'open' ORDER BY rowid")
    .all()
    .map((r) => r.id);

async function open(bot: string) {
  expect((await host.ui("/api/open", { botId: bot })).status).toBe(200);
}

const answer = async (id: string, value: string) =>
  (await host.ui("/api/answer", { id, value })).status;

/** The messages that carry the outcome of this card, among all the bot's first session was given. */
const outcomes = (bot: string, id: string) =>
  host.messagesOf(bot).filter((t) => t.includes(`<human-wait-result id="${id}">`));

/** Waits for one more turn of the bot, after which whatever the host had for it at start has reached it too. */
async function anotherTurn(bot: string, text: string) {
  await open(bot);
  await say(host, text);
  await host.until(() => host.messagesOf(bot).some((t) => t.includes(text)));
}

/** A card of the bot that stays open while no call waits for it: the host restarted under the turn that asked. */
async function cardNobodyAwaits(bot: string, ask: () => void) {
  const before = openCards().length;
  ask();
  await open(bot);
  await say(host, `ask ${before}`);
  await host.until(() => openCards().length === before + 1);
  host.stopAsking();
  host.stopApproving();
  await host.restart();
  return defined(openCards().at(-1));
}

/** Keeps the bot in a turn, so that what comes now waits for the next one. */
async function busy(bot: string) {
  const before = host.messagesOf(bot).length;
  host.hold();
  await open(bot);
  await say(host, "busy work");
  await host.until(() => host.messagesOf(bot).length === before + 1);
}

describe("a card answered before the bot's turn takes the answer", () => {
  test("reaches the bot after a restart, exactly once", async () => {
    const bot = host.createBot("Dev");
    const id = await cardNobodyAwaits(bot, () => host.askOnMessage("Which branch?"));
    await busy(bot);
    expect(await answer(id, "release")).toBe(200);

    await stop();
    // The stopping host started no turn with it: that turn would have died with the host.
    expect(outcomes(bot, id)).toEqual([]);
    await host.restart();
    host.release();
    await host.until(() => outcomes(bot, id).length === 1);
    expect(outcomes(bot, id)[0]).toContain('"Which branch?": release');

    await host.restart();
    await anotherTurn(bot, "and now?");
    expect(outcomes(bot, id)).toHaveLength(1);
  });

  test("a denied card and an expired one reach it the same way", async () => {
    const bot = host.createBot("Dev");
    const denied = await cardNobodyAwaits(bot, () =>
      host.approveOnMessage("Bash", { command: "a" }),
    );
    const expired = await cardNobodyAwaits(bot, () =>
      host.approveOnMessage("Bash", { command: "b" }),
    );
    await busy(bot);
    expect(await answer(denied, "deny")).toBe(200);
    host.advanceClock(DAY + 1000);
    expect(await answer(expired, "allow")).toBe(404);

    await stop();
    expect([...outcomes(bot, denied), ...outcomes(bot, expired)]).toEqual([]);
    await host.restart();
    host.release();
    await host.until(
      () => outcomes(bot, denied).length === 1 && outcomes(bot, expired).length === 1,
    );
    expect(outcomes(bot, denied)[0]).toContain("The user denied Bash");
    expect(outcomes(bot, expired)[0]).toContain("expired after 24 hours");

    await host.restart();
    await anotherTurn(bot, "and now?");
    expect(outcomes(bot, denied)).toHaveLength(1);
    expect(outcomes(bot, expired)).toHaveLength(1);
  });

  test("reaches a background-tasks front that was answering something else", async () => {
    const bot = host.createBot("Dev");
    const id = await cardNobodyAwaits(bot, () => host.askOnMessage("Which branch?"));
    // The front hears cards the bot raised before it changed its chat mode.
    setChatMode(host.dataRoot, bot, "background_tasks");
    host.loopScript({ match: "busy work", steps: [{ waitFor: "never" }] });
    await host.restart();
    await open(bot);
    await say(host, "busy work");
    await host.until(() => frontHeard(host, bot).includes("busy work"));
    expect(await answer(id, "release")).toBe(200);

    await host.restart();
    await host.until(() => outcomes(bot, id).length === 1);
    await host.restart();
    await anotherTurn(bot, "and now?");
    expect(outcomes(bot, id)).toHaveLength(1);
  });

  test("is not sent as a message when the call waiting for it took it", async () => {
    const bot = host.createBot("Dev");
    host.askOnMessage("Which branch?");
    await open(bot);
    await say(host, "ship it");
    await host.until(() => openCards().length === 1);
    const id = defined(openCards()[0]);
    host.stopAsking();
    expect(await answer(id, "release")).toBe(200);
    await host.until(() => host.toolResults().includes("release"));

    await host.restart();
    await anotherTurn(bot, "and now?");
    expect(outcomes(bot, id)).toEqual([]);
  });

  test("of a background task goes to the task, not the front, with the instructions it had not got", async () => {
    const bot = await backgroundTasksBot(host);
    const GOAL = "tidy the invoices";
    const scripts = [
      startsTask(GOAL, { agent: "worker" }),
      taskDoes(GOAL, [calls("ask_user", { question: "Which folder?" }, "host")]),
      frontCalls("look again", "steer_task", { id: "{task}", instruction: "Recount them." }),
      { match: "Recount them.", steps: [{ waitFor: "never" }] },
      frontCalls("the team too", "steer_task", { id: "{task}", instruction: "Also check TEAM." }),
    ];
    host.loopScript(...scripts);
    await say(host, GOAL);
    await host.until(() => openCards().length === 1);
    const id = defined(openCards()[0]);
    await host.restart();
    await open(bot);
    // The task is in a turn of its own again while the card is still open.
    await say(host, "look again");
    await host.until(() => tasksHeard(host, bot).length === 2);
    await say(host, "the team too");
    await host.until(() => tasksOf(host, bot).log.events("steer").length === 3);
    expect(await answer(id, "ZANZIBAR")).toBe(200);

    host.loopScript(...scripts, { match: "ZANZIBAR", steps: [{ result: "All in ZANZIBAR." }] });
    await host.restart();
    await host.until(() => tasksOf(host, bot).status(GOAL) === "done");
    const given = tasksHeard(host, bot).filter((t) => t.text.includes("ZANZIBAR"));
    expect(given).toHaveLength(1);
    expect(given[0]?.text).toContain("Also check TEAM.");
    expect(given[0]?.text).not.toContain("Recount them.");
    await host.until(() => frontHeard(host, bot).some((t) => t.startsWith("<task-ended")));
    expect(frontHeard(host, bot).filter((t) => t.startsWith("<human-wait-result"))).toEqual([]);
    expect(frontHeard(host, bot).filter((t) => t.startsWith("<app-restarted>"))).toEqual([]);
  });
});

test("chat cards closed before the upgrade are never sent to their bot", async () => {
  const bot = host.createBot("Dev");
  const insert = host.db.query(
    `INSERT INTO human_waits (id, bot_id, kind, payload, actions, state, outcome, created_at, expires_at, resolved_at)
     VALUES (?, ?, ?, ?, '[]', ?, ?, 1, 2, 3)`,
  );
  const bash = JSON.stringify({ tool: "Bash", input: {}, canonical: "{}", reason: "shell" });
  insert.run("old-a", bot, "question", '{"question":"Old?"}', "answered", "yes");
  insert.run("old-d", bot, "tool_approval", bash, "answered", "deny");
  insert.run("old-e", bot, "tool_approval", bash, "expired", "expired");
  // As the next host finds it: written at version 35, migrated as it is opened.
  host.db.run("PRAGMA user_version = 35");
  migrate(host.db);

  await host.restart();
  await anotherTurn(bot, "hello");

  expect(host.messagesOf(bot).filter((t) => t.includes("<human-wait-result"))).toEqual([]);
  expect(host.db.query("SELECT delivered_at FROM human_waits ORDER BY id").all()).toEqual([
    { delivered_at: 3 },
    { delivered_at: 3 },
    { delivered_at: 3 },
  ]);
});

test("a message queued behind a routine run in the background survives the chat's reload", async () => {
  const bot = host.createBot("Dev");
  await open(host.createBot("Other"));
  const created = await host.ui("/api/routines/create", {
    botId: bot,
    name: "daily",
    instruction: "check the news",
    schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" },
  });
  const { id } = (await created.json()) as { id: string };
  host.hold();
  expect((await host.ui("/api/routines/run", { id })).status).toBe(200);
  await host.until(() => host.launches().length === 1);
  await open(bot);
  const sent = await host.ui("/api/send", { text: "and the weather?" });
  expect(await sent.json()).toMatchObject({ outcome: "queued" });

  host.release();
  await host.until(() => host.messagesOf(bot).includes("and the weather?"));
});

test("the news that a task ended goes to the front again after its turn failed, even in a chat not shown", async () => {
  const bot = await backgroundTasksBot(host);
  const GOAL = "research ALPHA";
  host.loopScript(startsTask(GOAL), taskDoes(GOAL, [{ waitFor: "finish" }], "ALPHA costs $20."), {
    match: "<task-ended",
    steps: [{ exit: 1 }],
  });
  await say(host, GOAL);
  await tasksOf(host, bot).running(GOAL);
  const ended = () => frontHeard(host, bot).filter((t) => t.startsWith("<task-ended"));
  await open(host.createBot("Other"));
  host.allow("finish");
  await host.until(() => ended().length === 1);
  await host.until(() => !host.server.isWorking(bot));

  await anotherTurn(bot, "status?");
  await host.until(() => ended().length === 2);
  expect(ended()[1]).toContain("ALPHA costs $20.");
});
