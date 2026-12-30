import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { getBot } from "../bots/index.ts";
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
  type Streamed,
} from "../testing/background-tasks.ts";
import { defined } from "../testing/defined.ts";
import { writeSession } from "../testing/session-file.ts";
import { startHandoffHost, type HandoffHost } from "../testing/test-host.ts";
import { watchEvents } from "../testing/watch-events.ts";

let host: HandoffHost;
let scratch: string;
const savedConfig = process.env.CLAUDE_CONFIG_DIR;

beforeEach(async () => {
  scratch = mkdtempSync(join(tmpdir(), "background-tasks-agents-"));
  process.env.CLAUDE_CONFIG_DIR = join(scratch, "claude-config");
  host = await startHandoffHost(["--data-root", join(scratch, "state")]);
});
afterEach(async () => {
  await host.stop();
  if (savedConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = savedConfig;
  rmSync(scratch, { recursive: true, force: true });
});

const FINDING = { phase: "Pricing", finding: "X costs $20 a month.", next: "Check the team plan." };
const REPORT = "X costs $20 a month on every plan.";
const searches = (query: string) => ({
  emit: {
    type: "assistant",
    message: {
      id: `msg_${query}`,
      type: "message",
      role: "assistant",
      model: "fake",
      content: [{ type: "tool_use", id: `tu_${query}`, name: "WebSearch", input: { query } }],
      stop_reason: "tool_use",
      usage: { input_tokens: 1, output_tokens: 1 },
    },
    parent_tool_use_id: null,
  },
});

/** The front starts a researcher, which reports progress and finishes once the test lets it. */
const research = [
  startsTask("research X"),
  taskDoes(
    "research X",
    [
      { text: "Looking at the pricing pages." },
      searches("X pricing"),
      calls("record_progress", FINDING),
      { waitFor: "finish" },
    ],
    REPORT,
  ),
  { match: "<task-ended", steps: [{ text: "That's the research done." }, { result: "" }] },
];

const reportsIn = (events: Streamed[]) => events.filter((e) => e.type === "report");
const presence = (events: Streamed[]) => events.filter((e) => e.type === "presence").at(-1)?.state;
const tasksIn = (events: Streamed[]) => events.filter((e) => e.type === "task");

describe("a background-tasks bot's researcher", () => {
  test("research starts a task, moves its status line, keeps findings and posts one report", async () => {
    const bot = await backgroundTasksBot(host);
    const watch = await watchEvents(host);
    const tasks = tasksOf(host, bot);
    host.loopScript(...research);
    await say(host, "research X");
    const id = await tasks.running("research X");

    // The chat holds only what was said, each reply whole, and nothing of what the task says to itself.
    await host.until(() => tasks.log.events("progress").length === 1);
    const deltas = () =>
      watch
        .events()
        .filter((e) => e.type === "delta")
        .map((e) => e.text);
    expect(deltas()).toEqual(["On it."]);
    expect(watch.events().some((e) => e.type === "tool")).toBe(false);
    expect(tasksIn(watch.events())[0]).toMatchObject({
      taskId: id,
      state: "running",
      agentType: "researcher",
      goal: "research X",
      model: "sonnet",
      effort: "medium",
    });
    expect(tasks.log.events("activity")).toMatchObject([{ type: "search", text: "X pricing" }]);

    // The status line follows what the task does, and is not part of the history.
    const statuses = () =>
      watch
        .events()
        .filter((e) => e.type === "task_status")
        .map((e) => e.text);
    await host.until(() => statuses().includes("Pricing"));
    expect(statuses()).toEqual(["Starting", "Searching for X pricing", "Pricing"]);
    expect(tasks.log.events("progress")).toMatchObject([{ taskId: id, progress: FINDING }]);

    // While the task runs the bot is working, though the front has answered.
    await host.until(() => presence(watch.events()) === "working");
    const busy = await pageEvents(host);
    expect(presence(busy)).toBe("working");
    expect(busy.filter((e) => e.type === "task_status").map((e) => e.text)).toEqual(["Pricing"]);
    const bots = busy.find((e) => e.type === "bots") as unknown as {
      bots: { id: string; status: string }[];
    };
    expect(bots.bots.find((b) => b.id === bot)?.status).toBe("working");

    host.allow("finish");
    await host.until(() => deltas().includes("That's the research done."));
    await host.until(() => presence(watch.events()) === "idle");
    watch.stop();

    const events = watch.events();
    expect(reportsIn(events)).toEqual([
      { type: "report", taskId: id, text: REPORT, at: expect.any(Number) },
    ]);
    expect(tasks.log.events("report")).toMatchObject([{ taskId: id, text: REPORT }]);
    expect(tasksIn(events).at(-1)).toMatchObject({ state: "done", findings: [FINDING.finding] });
    expect(events.filter((e) => e.type === "task_status").at(-1)).toMatchObject({ text: "" });
    // The front hears once that it ended, with the report the user is reading.
    expect(frontHeard(host, bot)).toEqual([
      "research X",
      expect.stringContaining(`<task-ended id="${id}" status="done">`),
    ]);
    expect(frontHeard(host, bot)[1]).toContain(REPORT);
  });

  test("a model and effort picked while the chat is open are saved and reach the next task, without a line in the chat", async () => {
    const bot = await backgroundTasksBot(host);
    const watch = await watchEvents(host);
    expect((await host.ui("/api/model", { model: "opus" })).status).toBe(200);
    expect((await host.ui("/api/effort", { effort: "high" })).status).toBe(200);
    expect(getBot(host.dataRoot, bot)).toMatchObject({ model: "opus", effort: "high" });

    host.loopScript(...research);
    await say(host, "research X");
    await tasksOf(host, bot).running("research X");
    await host.until(() => host.launches().length === 2);
    const [front, task] = host.launches();
    expect(front?.argv).toContain("--model=claude-haiku-5-5");
    expect(task?.argv).toContain("--model=opus");
    // A launch is recorded when the CLI starts, and its effort is set after that.
    const high = { subtype: "apply_flag_settings", settings: { effortLevel: "high" } };
    await host.until(() => host.controls().some((c) => Bun.deepEquals(c, high)));
    expect(tasksIn(watch.events())[0]).toMatchObject({ model: "opus", effort: "high" });
    expect(watch.events().some((e) => e.type === "info")).toBe(false);
    watch.stop();
  });

  test("a model the user asked for one task reaches that task, and one the harness lacks is refused", async () => {
    const bot = await backgroundTasksBot(host);
    host.loopScript(
      startsTask("research X", { model: "opus", effort: "high" }),
      startsTask("research Y", { model: "gpt-1" }),
    );
    await say(host, "research X");
    await host.until(() => host.loopCalls().length === 1);
    await say(host, "research Y");
    await host.until(() => host.loopCalls().length === 2);

    expect(tasksOf(host, bot).log.tasks()).toMatchObject([
      { goal: "research X", model: "opus", effort: "high" },
    ]);
    expect(host.loopCalls()[1]?.result).toMatchObject({
      isError: true,
      content: [{ text: expect.stringContaining('no model "gpt-1"') }],
    });
  });

  test("a researcher has the web and its recorder, and none of the bot's files, services or memory", async () => {
    const bot = await backgroundTasksBot(host);
    host.loopScript(
      startsTask("research X"),
      taskDoes("research X", [
        { canUseTool: { tool_name: "WebSearch", input: { query: "x" } } },
        { canUseTool: { tool_name: "Read", input: { file_path: "/etc/hosts" } } },
      ]),
    );
    await say(host, "research X");
    await host.until(() => tasksOf(host, bot).status("research X") === "done");

    const launch = defined(host.launches()[1], "the task's launch");
    expect(launch.argv).toContain("--tools=WebSearch,WebFetch");
    expect(launch.mcpServers).toEqual({});
    expect(launch.appendSystemPrompt).toContain("You are a meticulous research analyst");
    expect(launch.appendSystemPrompt).not.toContain("# This bot");
    expect(host.permissionResults().map((r) => r.response?.behavior)).toEqual(["allow", "deny"]);
  });

  test("a reloaded transcript shows the report once, between the messages written before and after it", async () => {
    const bot = await backgroundTasksBot(host);
    const tasks = tasksOf(host, bot);
    host.loopScript(...research);
    await say(host, "research X");
    await host.until(() => tasks.log.events("progress").length === 1);
    host.allow("finish");
    await host.until(() => frontHeard(host, bot).length === 2);
    const at = defined(tasks.log.events("report")[0], "report").at;
    const id = defined(tasks.find("research X")).taskId;

    // The fake CLI writes no session file, so the file the real one would have written, around the report's time.
    const typed = { origin: { kind: "human" } };
    writeSession(host, bot, [
      {
        role: "user",
        text: "research X\n\n<work_state>\n</work_state>",
        at: at - 2000,
        extra: typed,
      },
      { role: "assistant", text: "On it, looking into X.", at: at - 1500 },
      { role: "user", text: `${host.messagesOf(bot)[1]}`, at: at + 500, extra: typed },
      { role: "assistant", text: "That's the research done.", at: at + 1000 },
    ]);
    await host.restart();

    const events = await pageEvents(host);
    const shown = events
      .filter((e) => ["user", "delta", "task", "report"].includes(e.type))
      .map((e) =>
        e.type === "task" ? `task: ${String(e.state)}` : `${e.type}: ${String(e.text)}`,
      );
    expect(shown).toEqual([
      "user: research X",
      "delta: On it, looking into X.",
      "task: done",
      `report: ${REPORT}`,
      "delta: That's the research done.",
    ]);
    expect(events.find((e) => e.type === "task")).toMatchObject({
      taskId: id,
      state: "done",
      goal: "research X",
      findings: [FINDING.finding],
    });
    expect(events.some((e) => e.type === "task_status")).toBe(false);
  });

  test("a host that goes down with a task running marks it interrupted and does not block a mode switch", async () => {
    const bot = await backgroundTasksBot(host);
    const tasks = tasksOf(host, bot);
    host.loopScript(...research);
    await say(host, "research X");
    await host.until(() => tasks.log.events("progress").length === 1);
    expect(createLoopStore(host.db).hasActive(bot)).toBe(true);

    await host.restart();

    // The reopened chat tells its front about the cut-off task; this front does nothing about it, and its turn ends.
    await host.until(() => frontHeard(host, bot).some((t) => t.startsWith("<app-restarted>")));
    const after = tasksOf(host, bot);
    expect(after.status("research X")).toBe("interrupted");
    expect(createLoopStore(host.db).hasActive(bot)).toBe(false);
    const watch = await watchEvents(host);
    await host.until(() => presence(watch.events()) === "idle");
    watch.stop();
    expect(reportsIn(watch.events())).toEqual([]);
  });
});

describe("a background-tasks bot's parallel tasks", () => {
  test("two tasks run in parallel, one is steered and one stopped, and a queued task starts by itself when its blocker ends", async () => {
    const bot = await backgroundTasksBot(host);
    const watch = await watchEvents(host);
    const tasks = tasksOf(host, bot);
    host.loopScript(
      startsTask("research ALPHA"),
      taskDoes("research ALPHA", [calls("record_progress", FINDING), { waitFor: "end-alpha" }]),
      startsTask("research BETA"),
      taskDoes("research BETA", [{ waitFor: "never" }]),
      frontCalls("focus the first", "steer_task", {
        id: "{task}",
        instruction: "Focus on pricing.",
      }),
      frontCalls("drop the second", "stop_task", { id: "{task1}" }),
      frontCalls("then compare", "queue_task", {
        goal: "compare plans",
        brief: "BRIEF(compare plans)",
        agent: "researcher",
        after: "{task}",
      }),
      { match: "Focus on pricing.", steps: [{ result: REPORT }] },
      taskDoes("compare plans", [{ waitFor: "never" }]),
    );

    await say(host, "research ALPHA");
    const alpha = await tasks.running("research ALPHA");
    await host.until(() => tasks.log.events("progress").length === 1);
    await say(host, "research BETA");
    const beta = await tasks.running("research BETA");
    await host.until(() => tasksHeard(host, bot).length === 2);
    expect(tasks.log.tasks().map((t) => [t.taskId, t.status])).toEqual([
      [alpha, "running"],
      [beta, "running"],
    ]);

    // The instruction waits for the end of the task's turn.
    await say(host, "focus the first on pricing");
    await host.until(() => tasks.log.events("steer").length === 1);
    expect(tasks.log.events("steer")).toMatchObject([
      { taskId: alpha, state: "sent", text: "Focus on pricing." },
    ]);
    expect(tasksHeard(host, bot)).toHaveLength(2);

    // The message after it tells the front what the task found and how many instructions it has been sent.
    const pid = defined(host.launches()[2], "BETA's launch").pid;
    await say(host, "drop the second");
    await host.until(() => tasks.status("research BETA") === "cancelled");
    const state = defined(host.messagesOf(bot).at(-1), "last message");
    expect(state).toContain(`  - id ${alpha} researcher sonnet/medium`);
    expect(state).toContain("    findings (newest last, max 8):\n      - X costs $20 a month.");
    expect(state).toContain("    instructions sent so far: 1");
    // The stop ends the task's own process, and nothing is posted for it.
    await host.until(() => !isAlive(pid));
    expect(reportsIn(watch.events())).toEqual([]);

    await say(host, "then compare the plans");
    await host.until(() => tasks.status("compare plans") === "queued");
    const queued = defined(tasks.find("compare plans"), "queued task");
    expect(queued).toMatchObject({ agentType: "researcher", after: alpha });
    await host.until(() => host.loopCalls().at(-1)?.tool === "queue_task");
    expect(host.loopCalls().at(-1)?.result?.content[0]?.text).toContain(
      `Queued as ${queued.taskId}`,
    );
    expect(createLoopStore(host.db).hasActive(bot)).toBe(true);
    await host.until(() => tasksIn(watch.events()).some((e) => e.taskId === queued.taskId));
    expect(tasksIn(watch.events()).find((e) => e.taskId === queued.taskId)).toMatchObject({
      state: "queued",
      after: alpha,
      goal: "compare plans",
    });

    // The blocker's turn ends, it hears the instruction, and reports once; then the queued task runs under its own id.
    host.allow("end-alpha");
    await host.until(() => reportsIn(watch.events()).length > 0);
    expect(reportsIn(watch.events())).toEqual([
      { type: "report", taskId: alpha, text: `Done.\n\n${REPORT}`, at: expect.any(Number) },
    ]);
    const heard = tasksHeard(host, bot).filter((t) => t.text === "Focus on pricing.");
    expect(heard).toHaveLength(1);
    expect(heard[0]?.sessionId).toBe(defined(tasks.log.getTask(alpha)?.nativeId));
    await host.until(() => tasksHeard(host, bot).some((t) => t.text === "BRIEF(compare plans)"));
    expect(tasks.log.getTask(queued.taskId)?.status).toBe("running");
    watch.stop();

    // A page connecting now is replayed the events of the live thread; each task event replaces the one before.
    const events = await pageEvents(host);
    const rows = new Map(tasksIn(events).map((e) => [e.taskId, e]));
    expect([...rows.values()].map((e) => [e.taskId, e.state, e.findings ?? null])).toEqual([
      [alpha, "done", [FINDING.finding]],
      [beta, "cancelled", null],
      [queued.taskId, "running", null],
    ]);
  });

  test("a task steered after it wrote its report posts that report too, not only its reply to the instruction", async () => {
    const bot = await backgroundTasksBot(host);
    const watch = await watchEvents(host);
    const tasks = tasksOf(host, bot);
    const full = "FULL REPORT: X costs $20 a month.";
    host.loopScript(
      startsTask("research ALPHA"),
      taskDoes("research ALPHA", [{ waitFor: "end-alpha" }], full),
      frontCalls("also check Team", "steer_task", { id: "{task}", instruction: "Price Team." }),
      { match: "Price Team.", steps: [{ result: "Team is $30." }] },
    );

    await say(host, "research ALPHA");
    await tasks.running("research ALPHA");
    await say(host, "also check Team");
    await host.until(() => host.loopCalls().some((c) => c.tool === "steer_task" && c.result));
    expect(host.loopCalls().at(-1)?.result?.content[0]?.text).toContain("after its current turn");
    host.allow("end-alpha");

    await host.until(() => frontHeard(host, bot).some((t) => t.startsWith("<task-ended")));
    // The page's stream can get the report after the front has heard of it.
    await host.until(() => reportsIn(watch.events()).length > 0);
    watch.stop();
    const posted = `${full}\n\nTeam is $30.`;
    expect(reportsIn(watch.events()).map((e) => e.text)).toEqual([posted]);
    expect(frontHeard(host, bot).find((t) => t.startsWith("<task-ended"))).toContain(posted);
  });

  test("a fourth task is refused, and the front is told to queue it", async () => {
    const bot = await backgroundTasksBot(host);
    const goals = ["research A", "research B", "research C", "research D"];
    host.loopScript(...goals.flatMap((g) => [startsTask(g), taskDoes(g, [{ waitFor: "never" }])]));
    for (const [i, g] of goals.entries()) {
      await say(host, g);
      await host.until(() => host.loopCalls().length === i + 1);
    }
    expect(host.loopCalls()[3]?.result).toMatchObject({
      isError: true,
      content: [{ text: expect.stringContaining("queue_task") }],
    });
    expect(tasksOf(host, bot).log.tasks()).toHaveLength(3);
  });

  test("a task whose CLI dies has failed: that is posted once, and the front and the other task go on", async () => {
    const bot = await backgroundTasksBot(host);
    const tasks = tasksOf(host, bot);
    const watch = await watchEvents(host);
    host.loopScript(
      startsTask("research A"),
      {
        match: "BRIEF(research A)",
        steps: [{ text: "Half of it." }, { waitFor: "die" }, { exit: 1 }],
      },
      startsTask("research B"),
      taskDoes("research B", [{ waitFor: "never" }]),
    );
    await say(host, "research A");
    await say(host, "research B");
    await tasks.running("research B");
    host.allow("die");
    await host.until(() => tasks.status("research A") === "failed");
    await host.until(() => reportsIn(watch.events()).length === 1);
    watch.stop();
    expect(String(reportsIn(watch.events())[0]?.text)).toMatch(
      /^This one failed \([^]+Half of it\.$/,
    );
    expect(tasks.status("research B")).toBe("running");
    expect(watch.events().some((e) => e.type === "error")).toBe(false);
    await say(host, "still there?");
    await host.until(() => frontHeard(host, bot).includes("still there?"));
  });
});

function isAlive(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}
