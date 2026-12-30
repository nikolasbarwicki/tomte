import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { botFilesPath } from "../bots/index.ts";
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
import { watchEvents, type EventsWatch } from "../testing/watch-events.ts";

let host: HandoffHost | undefined;
let scratch: string;
const savedConfig = process.env.CLAUDE_CONFIG_DIR;

async function start(flags: string[] = [], env: Record<string, string> = {}) {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "background-tasks-worker-")));
  process.env.CLAUDE_CONFIG_DIR = join(scratch, "claude-config");
  host = await startHandoffHost(
    ["--data-root", join(scratch, "state"), ...flags],
    undefined,
    undefined,
    undefined,
    env,
  );
  return host;
}
afterEach(async () => {
  await host?.stop();
  host = undefined;
  if (savedConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = savedConfig;
  rmSync(scratch, { recursive: true, force: true });
});

const GOAL = "tidy the invoices";
const startsWorker = (steps: Record<string, unknown>[], report = "Sorted the invoices.") => [
  startsTask(GOAL, { agent: "worker" }),
  taskDoes(GOAL, steps, report),
];
const uses = (tool_name: string, input: Record<string, unknown>) => ({
  canUseTool: { tool_name, input },
});
const behaviors = (h: HandoffHost) => h.permissionResults().map((r) => r.response?.behavior);

describe("a worker's tools", () => {
  test("its file tools work in the workspace and the bot's files folder, and nowhere else, approvals off or not", async () => {
    const h = await start();
    const bot = await backgroundTasksBot(h);
    const inside = [join(h.cwd, "notes.md"), join(botFilesPath(h.dataRoot, bot), "invoices.csv")];
    const outside = [
      "/etc/passwd",
      "../secrets.enc",
      join(h.dataRoot, "bots", "other", "memory.md"),
    ];
    h.loopScript(
      ...startsWorker([
        ...[...inside, ...outside].map((file_path) => uses("Write", { file_path, content: "x" })),
        uses("Glob", { pattern: "/etc/*.conf" }),
      ]),
    );
    await say(h, GOAL);
    await h.until(() => behaviors(h).length === 6);

    expect(behaviors(h)).toEqual(["allow", "allow", "deny", "deny", "deny", "deny"]);
    expect(h.permissionResults()[2]?.response?.message).toContain(
      "outside the places you may work in",
    );
  });

  test("a launch gives it files, the shell and the bot's persona, and its question tool, but no memory tools", async () => {
    const h = await start();
    const bot = await backgroundTasksBot(h);
    h.loopScript(...startsWorker([calls("remember", { scope: "user", text: "x" }, "host")]));
    await say(h, GOAL);
    await h.until(() => tasksOf(h, bot).status(GOAL) === "done");

    const launch = defined(h.launches()[1], "the task's launch");
    expect(launch.argv).toContain("--tools=Read,Write,Edit,NotebookEdit,Glob,Grep,Bash");
    expect(launch.argv).toContain(`--add-dir=${botFilesPath(h.dataRoot, bot)}`);
    expect(launch.appendSystemPrompt).toContain("# This bot");
    expect(launch.appendSystemPrompt).toContain("mcp__host__ask_user");
    expect(h.loopCalls().find((c) => c.tool === "remember")?.result).not.toMatchObject({
      isError: false,
    });
  });

  test("where the bot's shell cannot be confined it has none, and is told so", async () => {
    const h = await start([
      "--mode",
      "remote",
      "--secrets-key-file",
      "/etc/tomte-test/secrets.key",
    ]);
    h.setSandboxAvailable(false);
    const bot = await backgroundTasksBot(h);
    h.loopScript(...startsWorker([]));
    await say(h, GOAL);
    await h.until(() => tasksOf(h, bot).status(GOAL) === "done");
    for (const launch of h.launches())
      expect(launch.argv.find((a) => a.startsWith("--disallowedTools="))).toContain("Bash");
    expect(h.launches()[1]?.appendSystemPrompt).toContain("You have no shell here");
  });
});

test("stop_task and steer_task refuse an id that is no task of the chat", async () => {
  const h = await start();
  const bot = await backgroundTasksBot(h);
  h.loopScript(...startsWorker([{ waitFor: "never" }]), {
    match: "stop things",
    steps: [
      calls("stop_task", { id: "bash-77" }),
      calls("steer_task", { id: "bash-77", instruction: "x" }),
    ],
  });
  await say(h, GOAL);
  await tasksOf(h, bot).running(GOAL);
  await say(h, "stop things");
  await h.until(() => h.loopCalls().length === 3);
  expect(h.loopCalls().map((c) => c.result?.isError)).toEqual([false, true, true]);
  expect(tasksOf(h, bot).status(GOAL)).toBe("running");
});

const cardsOf = (watch: EventsWatch, type: string) => watch.events().filter((e) => e.type === type);
/** The last status line of the task. */
const statusOf = (watch: EventsWatch) => cardsOf(watch, "task_status").at(-1)?.text;

describe("a worker's question", () => {
  const ASKS = calls("ask_user", { question: "Which folder?" }, "host");

  test("is a card that names the task, and the answer goes back to the worker", async () => {
    const h = await start();
    const bot = await backgroundTasksBot(h);
    const watch = await watchEvents(h);
    h.loopScript(...startsWorker([ASKS]));
    await say(h, GOAL);
    await h.until(() => cardsOf(watch, "ask").length === 1);
    const card = defined(cardsOf(watch, "ask")[0]);
    expect(card.question).toBe('Task "tidy the invoices" asks: Which folder?');
    await h.until(() => statusOf(watch) === "Waiting for your answer");

    expect((await h.ui("/api/answer", { id: String(card.id), value: "Invoices" })).status).toBe(
      200,
    );
    await h.until(() => tasksOf(h, bot).status(GOAL) === "done");
    expect(h.loopCalls().find((c) => c.tool === "ask_user")?.result?.content[0]?.text).toContain(
      "Invoices",
    );
    watch.stop();
  });

  test("answered after a restart, it has the task go on where it was, and the front is not told to resume it", async () => {
    const h = await start();
    const bot = await backgroundTasksBot(h);
    const watch = await watchEvents(h);
    const scripts = startsWorker([{ text: "Looking." }, ASKS]);
    h.loopScript(...scripts);
    await say(h, GOAL);
    await h.until(() => cardsOf(watch, "ask").length === 1);
    watch.stop();
    const id = String(defined(cardsOf(watch, "ask")[0]).id);
    const native = defined(tasksOf(h, bot).find(GOAL)?.nativeId);

    h.loopScript(...scripts, { match: "Invoices", steps: [{ result: "All in Invoices." }] });
    await h.restart();
    expect((await h.ui("/api/answer", { id, value: "Invoices" })).status).toBe(200);
    await h.until(() => tasksOf(h, bot).status(GOAL) === "done");
    expect(tasksHeard(h, bot).at(-1)).toMatchObject({
      sessionId: native,
      text: expect.stringContaining("Invoices"),
    });
    expect(tasksOf(h, bot).log.events("report").at(-1)?.text).toBe("All in Invoices.");
    // The notice would have come before this one.
    await h.until(() => frontHeard(h, bot).some((t) => t.startsWith("<task-ended")));
    expect(frontHeard(h, bot).filter((t) => t.startsWith("<app-restarted>"))).toEqual([]);
  });

  test("a stopped task takes its card with it, and an answer to it then is refused", async () => {
    const h = await start();
    const bot = await backgroundTasksBot(h);
    const watch = await watchEvents(h);
    h.loopScript(...startsWorker([ASKS]), frontCalls("drop it", "stop_task", { id: "{task}" }));
    await say(h, GOAL);
    await h.until(() => cardsOf(watch, "ask").length === 1);
    watch.stop();
    await say(h, "drop it");
    await h.until(() => tasksOf(h, bot).status(GOAL) === "cancelled");
    const id = String(defined(cardsOf(watch, "ask")[0]).id);
    expect((await h.ui("/api/answer", { id, value: "Invoices" })).status).toBe(404);
    expect(tasksHeard(h, bot)).toHaveLength(1);
  });
});

describe("a card whose task is over", () => {
  const ASKS = calls("ask_user", { question: "Which folder?" }, "host");
  const answerTo = async (h: HandoffHost, watch: EventsWatch) =>
    (
      await h.ui("/api/answer", {
        id: String(defined(cardsOf(watch, "ask")[0]).id),
        value: "Invoices",
      })
    ).status;

  test("goes when the task's CLI dies, whose failure is what the user reads", async () => {
    const h = await start([], { TOMTE_ASK_APPROVAL: "1" });
    const bot = await backgroundTasksBot(h);
    const watch = await watchEvents(h);
    h.loopScript(...startsWorker([ASKS]));
    await say(h, GOAL);
    await h.until(() => cardsOf(watch, "ask").length === 1);
    process.kill(defined(h.launches()[1]).pid);
    await h.until(() => tasksOf(h, bot).status(GOAL) === "failed");
    watch.stop();
    expect(await answerTo(h, watch)).toBe(404);
  });

  /** A task a restart cut off while its question was open. */
  async function cutOff() {
    const h = await start();
    const bot = await backgroundTasksBot(h);
    const watch = await watchEvents(h);
    h.loopScript(...startsWorker([ASKS]));
    await say(h, GOAL);
    await h.until(() => cardsOf(watch, "ask").length === 1);
    watch.stop();
    await h.restart();
    return { h, bot, watch, before: h.messagesOf(bot).length };
  }

  test("stopping it after a restart withdraws the card, and the front hears nothing of it", async () => {
    const { h, bot, watch, before } = await cutOff();
    h.loopScript(
      ...startsWorker([ASKS]),
      frontCalls("drop it", "stop_task", { id: defined(tasksOf(h, bot).find(GOAL)).taskId }),
    );
    await say(h, "drop it");
    await h.until(() => tasksOf(h, bot).status(GOAL) === "cancelled");
    expect(await answerTo(h, watch)).toBe(404);
    await say(h, "thanks");
    await h.until(() => frontHeard(h, bot).includes("thanks"));
    expect(frontHeard(h, bot).slice(before)).toEqual(["drop it", "thanks"]);
  });

  test("a new session ends the task and withdraws the card, so no other conversation gets the answer", async () => {
    const { h, bot, watch } = await cutOff();
    expect((await h.ui("/api/session/new", {})).status).toBe(200);
    expect(tasksOf(h, bot).status(GOAL)).toBe("cancelled");
    expect(await answerTo(h, watch)).toBe(404);
    await say(h, "hello");
    await h.until(() => h.launches().length === 3);
    expect(h.turns(bot).some((t) => t.text.includes("<human-wait-result"))).toBe(false);
  });
});

describe("approvals asked of a worker", () => {
  const BASH = uses("Bash", { command: "ls invoices" });

  test("become a card that names the task while the front keeps answering, and the worker goes on once the user allows it", async () => {
    const h = await start([], { TOMTE_ASK_APPROVAL: "1" });
    const bot = await backgroundTasksBot(h);
    const watch = await watchEvents(h);
    h.loopScript(...startsWorker([BASH]), {
      match: "status",
      steps: [{ text: "Still on the invoices." }, { result: "Still." }],
    });
    await say(h, GOAL);
    await h.until(() => cardsOf(watch, "approve").length === 1);
    const card = defined(cardsOf(watch, "approve")[0]);
    expect(card).toMatchObject({
      tool: "Bash",
      reason: 'shell command, for the task "tidy the invoices"',
    });

    // The card waits for the user; the front still takes the next message.
    await say(h, "status?");
    await h.until(() => cardsOf(watch, "delta").some((e) => String(e.text).includes("Still")));
    expect(h.permissionResults()).toEqual([]);

    expect((await h.ui("/api/answer", { id: String(card.id), value: "allow" })).status).toBe(200);
    await h.until(() => cardsOf(watch, "report").length === 1);
    expect(behaviors(h)).toEqual(["allow"]);
    expect(cardsOf(watch, "report")[0]?.text).toBe("Sorted the invoices.");
    expect(tasksOf(h, bot).status(GOAL)).toBe("done");
    watch.stop();
  });

  test("a declined approval is denied to the worker, which then carries on", async () => {
    const h = await start([], { TOMTE_ASK_APPROVAL: "1" });
    const bot = await backgroundTasksBot(h);
    const watch = await watchEvents(h);
    h.loopScript(...startsWorker([BASH, uses("Read", { file_path: join(h.cwd, "a.csv") })]));
    await say(h, GOAL);
    await h.until(() => cardsOf(watch, "approve").length === 1);
    const id = String(defined(cardsOf(watch, "approve")[0]).id);
    expect((await h.ui("/api/answer", { id, value: "deny" })).status).toBe(200);
    await h.until(() => tasksOf(h, bot).status(GOAL) === "done");
    expect(h.permissionResults()).toMatchObject([
      { response: { behavior: "deny", message: "user declined" } },
      { response: { behavior: "allow" } },
    ]);
    watch.stop();
  });

  test("an allow the task never used ends with it: a later task's same command asks again", async () => {
    const h = await start([], { TOMTE_ASK_APPROVAL: "1" });
    const bot = await backgroundTasksBot(h);
    const watch = await watchEvents(h);
    const first = startsWorker([BASH]);
    h.loopScript(...first);
    await say(h, GOAL);
    await h.until(() => cardsOf(watch, "approve").length === 1);
    watch.stop();
    const id = String(defined(cardsOf(watch, "approve")[0]).id);

    // After the restart no call waits for the answer, and the resumed task ends without making the call again.
    const LATER = "count the invoices";
    h.loopScript(
      ...first,
      { match: "ls invoices", steps: [{ result: "Not needed after all." }] },
      startsTask(LATER, { agent: "worker" }),
      taskDoes(LATER, [BASH]),
    );
    await h.restart();
    expect((await h.ui("/api/answer", { id, value: "allow" })).status).toBe(200);
    await h.until(() => tasksOf(h, bot).status(GOAL) === "done");

    const later = await watchEvents(h);
    // A page connecting is replayed the first card too.
    const asked = () => cardsOf(later, "approve").filter((c) => String(c.id) !== id);
    await say(h, LATER);
    await h.until(() => asked().length > 0 || tasksOf(h, bot).status(LATER) === "done");
    expect(asked()).toMatchObject([
      { tool: "Bash", reason: `shell command, for the task "${LATER}"` },
    ]);
    expect(h.permissionResults()).toEqual([]);
    later.stop();
  });
});
