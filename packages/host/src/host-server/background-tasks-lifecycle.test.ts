import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createLoopStore } from "../loop/index.ts";
import {
  backgroundTasksBot,
  calls,
  frontCalls,
  frontHeard,
  pageEvents,
  say,
  startsTask,
  taskDoes,
  tasksHeard,
  tasksOf,
} from "../testing/background-tasks.ts";
import { defined } from "../testing/defined.ts";
import { writeSession } from "../testing/session-file.ts";
import { startHandoffHost, type HandoffHost } from "../testing/test-host.ts";
import { watchEvents } from "../testing/watch-events.ts";

let host: HandoffHost;
let scratch: string;
const savedConfig = process.env.CLAUDE_CONFIG_DIR;

beforeEach(async () => {
  scratch = mkdtempSync(join(tmpdir(), "background-tasks-lifecycle-"));
  process.env.CLAUDE_CONFIG_DIR = join(scratch, "claude-config");
  host = await startHandoffHost(["--data-root", join(scratch, "state")]);
});
afterEach(async () => {
  await host.stop();
  if (savedConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = savedConfig;
  rmSync(scratch, { recursive: true, force: true });
});

const notices = (bot: string) =>
  frontHeard(host, bot).filter((t) => t.startsWith("<app-restarted>"));

/** The scripts a test has given the fake CLI so far; it records which it used by position, so a later script goes after them. */
const base = [
  startsTask("research ALPHA"),
  taskDoes("research ALPHA", [{ waitFor: "never" }]),
  startsTask("research BETA"),
  taskDoes("research BETA", [{ waitFor: "never" }]),
];

/** Two tasks running for the bot, so each test starts from the same moment before the host goes down. */
async function twoTasksRunning(bot: string) {
  host.loopScript(...base);
  const tasks = tasksOf(host, bot);
  await say(host, "research ALPHA");
  const alpha = await tasks.running("research ALPHA");
  await say(host, "research BETA");
  const beta = await tasks.running("research BETA");
  await host.until(() => tasksHeard(host, bot).length === 2);
  return { alpha, beta };
}

describe("a host restart with two tasks running", () => {
  test("the front is told once which tasks were cut off, resumes both under their ids and both report once", async () => {
    const bot = await backgroundTasksBot(host);
    const { alpha, beta } = await twoTasksRunning(bot);
    const pids = host.launches().map((l) => l.pid);
    const before = defined(tasksOf(host, bot).find("research ALPHA"));
    const go = "Continue where you stopped.";
    host.loopScript(
      ...base,
      {
        match: "<app-restarted>",
        steps: [
          { text: "Picking both back up." },
          calls("steer_task", { id: "{task}", instruction: `${go} (1)` }),
          calls("steer_task", { id: "{task1}", instruction: `${go} (2)` }),
          { result: "" },
        ],
      },
      { match: "(1)", steps: [{ waitFor: "finish" }, { result: "ALPHA costs $20." }] },
      { match: "(2)", steps: [{ waitFor: "finish" }, { result: "BETA costs $30." }] },
    );

    await host.restart();
    for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow();

    // The chat opening at host start hands the front the news.
    await host.until(() => notices(bot).length === 1);
    expect(notices(bot)[0]).toContain(
      `- id ${alpha}: research ALPHA\n- id ${beta}: research BETA\nResume each with steer_task`,
    );
    const { log } = tasksOf(host, bot);
    await host.until(() => log.tasks().every((t) => t.status === "running"));
    expect(log.getTask(alpha)).toMatchObject({
      goal: "research ALPHA",
      startedAt: before.startedAt,
    });
    // The brief goes along, in case the harness has lost the session.
    await host.until(() => tasksHeard(host, bot).length === 4);
    expect(tasksHeard(host, bot)[2]?.text).toContain("BRIEF(research ALPHA)");
    expect(log.events("report")).toEqual([]);

    host.allow("finish");
    await host.until(() => log.tasks().every((t) => t.status === "done"));
    expect(log.events("report")).toHaveLength(2);
    expect(log.events("report", alpha)[0]?.text).toBe("ALPHA costs $20.");
    expect(log.events("report", beta)[0]?.text).toBe("BETA costs $30.");
    expect(createLoopStore(host.db).hasActive(bot)).toBe(false);
    expect(notices(bot)).toHaveLength(1);
  });

  test("a task whose CLI session was started goes on in it", async () => {
    const bot = await backgroundTasksBot(host);
    const scripts = [
      startsTask("research ALPHA"),
      taskDoes("research ALPHA", [{ text: "Looking." }, { waitFor: "never" }]),
    ];
    host.loopScript(...scripts);
    await say(host, "research ALPHA");
    await host.until(() => tasksOf(host, bot).find("research ALPHA")?.nativeId !== undefined);
    const native = defined(tasksOf(host, bot).find("research ALPHA")?.nativeId);
    host.loopScript(
      ...scripts,
      frontCalls("<app-restarted>", "steer_task", { id: "{task}", instruction: "Go on." }),
    );
    await host.restart();
    await host.until(() => tasksOf(host, bot).status("research ALPHA") === "done");
    expect(host.launches().at(-1)?.argv).toContain(`--resume=${native}`);
    expect(tasksHeard(host, bot).at(-1)?.sessionId).toBe(native);
  });

  test("the notice is sent once per run of the app, and again after the next restart if the tasks are still cut off", async () => {
    const bot = await backgroundTasksBot(host);
    await twoTasksRunning(bot);
    // The front gets the notice and does nothing about it: the tasks stay interrupted.
    await host.restart();
    await host.until(() => notices(bot).length === 1);
    expect(tasksOf(host, bot).status("research ALPHA")).toBe("interrupted");

    await say(host, "how is it going?");
    await host.until(() => frontHeard(host, bot).includes("how is it going?"));
    expect(notices(bot)).toHaveLength(1);

    await host.restart();
    await host.until(() => notices(bot).length === 2);
    expect(tasksHeard(host, bot)).toHaveLength(2);
  });

  test("stopping an interrupted task cancels it, and nothing is reported for it", async () => {
    const bot = await backgroundTasksBot(host);
    const { alpha } = await twoTasksRunning(bot);
    await host.restart();
    await host.until(() => notices(bot).length === 1);
    host.loopScript(...base, frontCalls("drop it", "stop_task", { id: alpha }));
    const watch = await watchEvents(host);

    await say(host, "drop it");
    await host.until(() =>
      watch.events().some((e) => e.taskId === alpha && e.state === "cancelled"),
    );
    watch.stop();
    expect(tasksOf(host, bot).status("research ALPHA")).toBe("cancelled");
    expect(tasksOf(host, bot).status("research BETA")).toBe("interrupted");
    expect(watch.events().filter((e) => e.type === "report")).toEqual([]);
  });

  test("a queued task starts after the restart by itself", async () => {
    const bot = await backgroundTasksBot(host);
    const { log } = tasksOf(host, bot);
    log.putTask({ taskId: "old", goal: "g", status: "done", startedAt: 1 }, 1);
    log.putTask(
      { taskId: "wait", goal: "compare", status: "queued", startedAt: 2, after: "old" },
      2,
    );
    await host.restart();
    await host.until(() => tasksHeard(host, bot).some((t) => t.text === "compare"));
    await host.until(() => tasksOf(host, bot).status("compare") === "done");
  });
});

test("a task of an older build stays in the list, and going on with it starts a new session with its goal and last report", async () => {
  const bot = await backgroundTasksBot(host);
  const { log } = tasksOf(host, bot);
  log.putTask(
    { taskId: "a1b2c3", agentType: "researcher", goal: "research X", status: "done", startedAt: 1 },
    1,
  );
  log.append({ kind: "report", taskId: "a1b2c3", at: 2, text: "X costs $20." });
  writeSession(host, bot, [{ role: "user", text: "research X" }]);
  await host.restart();
  expect((await pageEvents(host)).find((e) => e.type === "task")).toMatchObject({
    taskId: "a1b2c3",
    state: "done",
  });

  host.loopScript(
    frontCalls("team plan", "steer_task", { id: "a1b2c3", instruction: "Price the team plan." }),
    { match: "Price the team plan.", steps: [{ result: "$30 for a team." }] },
  );
  await say(host, "and the team plan?");
  const after = tasksOf(host, bot);
  await host.until(() => after.log.events("report").length === 2);
  const [heard] = tasksHeard(host, bot);
  expect(heard?.text).toContain("research X");
  expect(heard?.text).toContain("X costs $20.");
  expect(
    host
      .launches()
      .at(-1)
      ?.argv.some((a) => a.startsWith("--resume")),
  ).toBe(false);
  expect(after.log.tasks().map((t) => [t.taskId, t.status])).toEqual([["a1b2c3", "done"]]);
  expect(after.log.events("report").at(-1)?.text).toBe("$30 for a team.");
});

test("the front's CLI dying leaves its tasks running, and the next message reaches a new front that knows of them", async () => {
  const bot = await backgroundTasksBot(host);
  const watch = await watchEvents(host);
  const { alpha, beta } = await twoTasksRunning(bot);
  host.loopScript(...base, { match: "crash", steps: [{ exit: 1 }] });
  await say(host, "crash");
  await host.until(() => watch.events().some((e) => e.type === "error"));
  await host.until(
    () =>
      watch
        .events()
        .filter((e) => e.type === "presence")
        .at(-1)?.state === "working",
  );
  watch.stop();
  expect(
    tasksOf(host, bot)
      .log.tasks()
      .map((t) => [t.taskId, t.status]),
  ).toEqual([
    [alpha, "running"],
    [beta, "running"],
  ]);

  await say(host, "are you still there?");
  await host.until(() => frontHeard(host, bot).includes("are you still there?"));
  expect(host.messagesOf(bot).at(-1)).toContain("running (2 of 3 slots)");
  expect(notices(bot)).toEqual([]);
});

test("a changed setting reaches the front's next answer, and the running tasks go on", async () => {
  const bot = await backgroundTasksBot(host);
  await twoTasksRunning(bot);
  expect((await host.ui("/api/bots/browser", { botId: bot, enabled: true })).status).toBe(200);
  await say(host, "hello");
  await host.until(() => frontHeard(host, bot).includes("hello"));
  expect(host.launches()).toHaveLength(4);
  expect(host.launches()[3]?.argv).toContain(`--resume=${bot}`);
  for (const task of host.launches().slice(1, 3)) process.kill(task.pid, 0);
  expect(createLoopStore(host.db).hasActive(bot)).toBe(true);
});

test("a new session is refused while a task runs", async () => {
  const bot = await backgroundTasksBot(host);
  const { alpha } = await twoTasksRunning(bot);
  expect((await host.ui("/api/session/new", {})).status).toBe(409);
  expect(tasksOf(host, bot).log.getTask(alpha)?.status).toBe("running");
});
