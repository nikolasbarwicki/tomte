import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";

import type { ServerEvent } from "@tomte/contract/events";

import type { BotThread, HostDelegate, TurnResult } from "../bots/index.ts";
import type { TurnEvent } from "../harness/index.ts";
import { migrate } from "../platform/db.ts";
import { defined } from "../testing/defined.ts";
import { createLoopStore, type LoopTask, type SessionLog } from "./store.ts";
import { Tasks, findingsOf, foldTasks, taskEvent, type TaskSession } from "./tasks.ts";

/** A task's session whose turns end when the test says so. */
class Session implements BotThread {
  readonly sessionId = "host-id";
  nativeId: string | undefined;
  isLive = true;
  closed: string | undefined;
  readonly heard: string[] = [];
  private turn:
    | { end: ReturnType<typeof Promise.withResolvers<TurnResult>>; emit: (e: TurnEvent) => void }
    | undefined;
  constructor(
    readonly taskId: string,
    readonly o: TaskSession,
  ) {
    this.nativeId = o.nativeId;
  }
  send(text: string, onEvent: (e: TurnEvent) => void = () => {}): Promise<TurnResult> {
    this.heard.push(text);
    this.turn = { end: Promise.withResolvers<TurnResult>(), emit: onEvent };
    return this.turn.end.promise;
  }
  /** The agent does something, which is when its harness has given the session an id. */
  act(name = "WebSearch", input: object = { query: "x" }) {
    this.nativeId ??= `native-${this.taskId}`;
    this.turn?.emit({ type: "tool", name, input: JSON.stringify(input) });
  }
  /** The turn ends, but nothing has run on it yet. */
  resolve(text: string) {
    this.turn?.end.resolve({ text, toolsUsed: [], usage: null });
  }
  async say(text: string) {
    this.resolve(text);
    await settle();
  }
  async fail(message: string) {
    this.turn?.end.reject(new Error(message));
    await settle();
  }
  close(reason = "close") {
    this.closed = reason;
    this.turn?.end.reject(new Error("closed"));
  }
  setModel = async () => {};
  setEffort = async () => {};
  contextUsage = async () => undefined;
}
const settle = () => Bun.sleep(0);

let log: SessionLog;
let tasks: Tasks;
let sessions: Session[];
let told: string[];
let emitted: ServerEvent[];
/** Tasks with a card the owner has not answered. */
let asking: Set<string>;
let dropped: string[];
let settingsKnown: Promise<void>;
let model: { model: string; effort: string };
let clock: number;

const create = () =>
  new Tasks({
    log,
    open: (taskId, o) => {
      const s = new Session(taskId, o);
      sessions.push(s);
      return s;
    },
    settings: async (m, effort) => {
      await settingsKnown;
      return m === "unknown"
        ? "no such model"
        : { model: m ?? model.model, effort: effort ?? model.effort };
    },
    emit: (e) => emitted.push(e),
    changed: () => {},
    tell: (text) => told.push(text),
    asking: (id) => asking.has(id),
    dropCards: (id) => dropped.push(id),
    now: () => clock,
  });

beforeEach(() => {
  log = createLoopStore(migrate(new Database(":memory:"))).session("bot", "s");
  sessions = [];
  told = [];
  emitted = [];
  asking = new Set();
  dropped = [];
  settingsKnown = Promise.resolve();
  model = { model: "sonnet", effort: "medium" };
  clock = 1000;
  tasks = create();
});

const request = (name: string) => ({
  goal: `goal ${name}`,
  brief: `Everything about ${name}.`,
  agent: "researcher",
});
const idIn = (r: { ok: boolean } & ({ text: string } | { error: string })) =>
  defined("text" in r ? /t-[0-9a-f]{8}/.exec(r.text)?.[0] : undefined, "task id");
const start = async (name: string) => {
  const id = idIn(await tasks.start(request(name)));
  await settle();
  return id;
};
const queue = async (name: string, after: string | null = null) => {
  const id = idIn(await tasks.queue(request(name), after));
  await settle();
  return id;
};
const session = (id: string) => defined(sessions.filter((s) => s.taskId === id).at(-1), id);
const status = (id: string) => log.getTask(id)?.status;
const reports = (id: string) => log.events("report", id).map((e) => e.text);

describe("a task", () => {
  test("runs its brief on the bot's settings, keeps its session's id and ends with one report", async () => {
    const id = await start("alpha");
    const s = session(id);
    expect(s.heard).toEqual(["Everything about alpha."]);
    expect(s.o).toMatchObject({ model: "sonnet", effort: "medium", nativeId: undefined });

    s.act();
    expect(log.getTask(id)).toMatchObject({ nativeId: `native-${id}`, goal: "goal alpha" });
    expect(tasks.view().running).toMatchObject([{ line: "Searching for x" }]);
    await s.say("  The answer.  ");

    expect(status(id)).toBe("done");
    expect(reports(id)).toEqual(["The answer."]);
    expect(emitted.filter((e) => e.type === "report")).toHaveLength(1);
    expect(told).toEqual([expect.stringContaining(`<task-ended id="${id}" status="done">`)]);
    expect(told[0]).toContain("The answer.");
    expect(s.closed).toBeDefined();
    expect(tasks.running()).toBe(0);
    expect(tasks.statusEvents()).toEqual([]);
  });

  test("that says nothing still reports", async () => {
    const id = await start("alpha");
    await session(id).say("");
    expect(reports(id)).toEqual(["(The task finished without a report.)"]);
  });

  test("that crashes has failed, and reports why and what it had", async () => {
    const id = await start("alpha");
    session(id).o.onText("Half of it.");
    await session(id).fail("the CLI exited");

    expect(status(id)).toBe("failed");
    expect(reports(id)).toEqual([
      "This one failed (the CLI exited). Here is what it had before it broke:\n\nHalf of it.",
    ]);
    expect(told).toHaveLength(1);
  });

  test("runs on the model the front asked for, and does not start on one the harness lacks", async () => {
    const id = idIn(await tasks.start({ ...request("a"), model: "opus", effort: "high" }));
    await settle();
    expect(session(id).o).toMatchObject({ model: "opus", effort: "high" });
    expect(await tasks.start({ ...request("b"), model: "unknown" })).toEqual({
      ok: false,
      error: "no such model",
    });
    expect(log.tasks()).toHaveLength(1);
  });

  test("records findings and its phase, without repeating what the host's own tools do", async () => {
    const id = await start("alpha");
    session(id).act("mcp__loop__record_progress", { phase: "p" });
    session(id).act("mcp__host__ask_user", { question: "q" });
    session(id).o.onProgress({ phase: "Pricing", finding: "It costs $20.", next: "n" });

    expect(log.events("activity", id)).toEqual([]);
    expect(tasks.view().running).toMatchObject([{ line: "Pricing", findings: ["It costs $20."] }]);
  });
});

describe("steering", () => {
  test("an instruction that comes mid-turn is given after that turn, and the task reports only at its end", async () => {
    const id = await start("alpha");
    expect(tasks.steer(id, "Skip Cursor.")).toMatchObject({ ok: true });
    expect(tasks.steer(id, "Add Aider.")).toMatchObject({ ok: true });
    expect(session(id).heard).toHaveLength(1);

    await session(id).say("First answer.");
    expect(session(id).heard.slice(1)).toEqual(["Skip Cursor.\n\nAdd Aider."]);
    expect(reports(id)).toEqual([]);
    expect(tasks.view().running).toMatchObject([{ steers: 2 }]);

    await session(id).say("Second answer.");
    expect(reports(id)).toEqual(["First answer.\n\nSecond answer."]);
    expect(sessions).toHaveLength(1);
  });

  test("a task that fails after it was steered reports what it had from every turn", async () => {
    const id = await start("alpha");
    tasks.steer(id, "Add Aider.");
    await session(id).say("First answer.");
    session(id).o.onText("Half of the second.");
    await session(id).fail("the CLI exited");
    expect(reports(id)).toEqual([
      "This one failed (the CLI exited). Here is what it had before it broke:\n\nFirst answer.\n\nHalf of the second.",
    ]);
  });

  test("an instruction to a task that ended resumes its session, and it reports again", async () => {
    const id = await start("alpha");
    session(id).act();
    await session(id).say("Done once.");
    expect(tasks.steer(id, "Check the date too.").ok).toBe(true);
    await settle();

    expect(sessions).toHaveLength(2);
    expect(session(id).o.nativeId).toBe(`native-${id}`);
    expect(session(id).heard[0]).toContain("Check the date too.");
    expect(status(id)).toBe("running");
    await session(id).say("Done twice.");
    expect(reports(id)).toEqual(["Done once.", "Done twice."]);
  });

  test("a task whose session is gone goes on in a new one, once", async () => {
    log.putTask(
      { taskId: "t", goal: "g", brief: "B", nativeId: "gone", status: "interrupted", startedAt: 1 },
      1,
    );
    tasks.steer("t", "Continue.");
    await settle();
    await session("t").fail("no such session");
    expect(sessions.map((s) => s.o.nativeId)).toEqual(["gone", undefined]);
    await session("t").fail("signed out");
    expect(status("t")).toBe("failed");
    expect(sessions).toHaveLength(2);
  });

  test("a task of an older build starts a new session with its goal, findings and last report", async () => {
    log.putTask({ taskId: "agent-1", goal: "research X", status: "done", startedAt: 1 }, 1);
    log.append({ kind: "report", taskId: "agent-1", at: 2, text: "X costs $20." });
    tasks.steer("agent-1", "And the team plan?");
    await settle();

    expect(session("agent-1").o.nativeId).toBeUndefined();
    for (const part of ["research X", "X costs $20.", "And the team plan?"])
      expect(session("agent-1").heard[0]).toContain(part);
  });

  test("a queued task, an unknown one and one without a free slot are refused", async () => {
    const [done] = [await start("done")];
    await session(done).say("ok");
    for (const n of ["a", "b", "c"]) await start(n);
    const queued = await queue("d");
    expect(tasks.steer(queued, "x")).toMatchObject({ ok: false });
    expect(tasks.steer("t-none", "x")).toMatchObject({ ok: false });
    expect(tasks.steer(done, "x")).toMatchObject({
      ok: false,
      error: expect.stringContaining("slots"),
    });
    expect(log.events("steer")).toEqual([]);
  });
});

describe("stopping", () => {
  test("ends the task's turn and session at once, drops its cards and posts nothing", async () => {
    const id = await start("alpha");
    expect(tasks.stop(id)).toMatchObject({ ok: true });
    await settle();
    expect(session(id).closed).toBeDefined();
    expect(status(id)).toBe("cancelled");
    expect(dropped).toEqual([id]);
    expect(reports(id)).toEqual([]);
    expect(told).toEqual([]);
    expect(tasks.stop(id)).toMatchObject({ ok: false });
  });

  test.each([
    ["with nothing left to tell it", []],
    ["with an instruction still to give it", ["Add Aider."]],
  ])("a stop that lands after the turn ended posts no report, %s", async (_, steers) => {
    const id = await start("alpha");
    for (const s of steers) tasks.steer(id, s);
    session(id).resolve("The answer.");
    tasks.stop(id);
    await settle();
    expect(status(id)).toBe("cancelled");
    expect(reports(id)).toEqual([]);
    expect(told).toEqual([]);
    expect(session(id).heard).toHaveLength(1);
  });

  test("a task stopped before its settings are known never opens a session", async () => {
    const known = Promise.withResolvers<void>();
    settingsKnown = known.promise;
    const id = await queue("alpha");
    expect(status(id)).toBe("running");
    tasks.stop(id);
    known.resolve();
    await settle();
    expect(sessions).toEqual([]);
    expect(status(id)).toBe("cancelled");
    expect(reports(id)).toEqual([]);
  });

  test("drops a queued task and an interrupted one", async () => {
    log.putTask({ taskId: "cut", goal: "g", status: "interrupted", startedAt: 1 }, 1);
    log.putTask({ taskId: "wait", goal: "g", status: "queued", startedAt: 2, after: "cut" }, 2);
    expect(tasks.stop("wait").ok).toBe(true);
    expect(tasks.stop("cut").ok).toBe(true);
    expect([status("cut"), status("wait")]).toEqual(["cancelled", "cancelled"]);
    expect(sessions).toEqual([]);
  });
});

describe("the queue", () => {
  test("only so many tasks run at once; a queued one starts by itself when a slot frees", async () => {
    const [a] = [await start("a"), await start("b"), await start("c")];
    expect(await tasks.start(request("d"))).toMatchObject({
      ok: false,
      error: expect.stringContaining("queue_task"),
    });
    const d = await queue("d");
    expect(status(d)).toBe("queued");

    await session(a).say("done");
    expect(status(d)).toBe("running");
    expect(session(d).heard).toEqual(["Everything about d."]);
    expect(log.tasks()).toHaveLength(4);
  });

  test("a freed slot starts one queued task, not the whole queue", async () => {
    const [a] = [await start("a"), await start("b"), await start("c")];
    const d = await queue("d");
    const e = await queue("e");
    await session(a).say("done");
    expect([status(d), status(e)]).toEqual(["running", "queued"]);
    expect(tasks.running()).toBe(3);
  });

  test.each(["done", "failed", "cancelled"] as const)(
    "a task waits for the one it follows until that is %s",
    async (how) => {
      const a = await start("a");
      const b = await queue("b", a);
      expect(log.getTask(b)).toMatchObject({ status: "queued", after: a });
      if (how === "done") await session(a).say("ok");
      else if (how === "failed") await session(a).fail("broke");
      else tasks.stop(a);
      await settle();
      expect(status(a)).toBe(how);
      expect(status(b)).toBe("running");
      expect(log.getTask(b)).not.toHaveProperty("after");
    },
  );

  test("a queued task counts as started when it starts, not when it was queued", async () => {
    const a = await start("a");
    const b = await queue("b", a);
    clock = 5000;
    await session(a).say("ok");
    expect(log.getTask(b)).toMatchObject({ status: "running", startedAt: 5000 });
    expect(tasks.view().running).toMatchObject([{ taskId: b, since: 5000 }]);
  });

  test("the front hears that a task ended after the next one has started", async () => {
    const a = await start("a");
    const b = await queue("b", a);
    let atNotice: string | undefined;
    told.push = (text) => {
      atNotice = status(b);
      return Array.prototype.push.call(told, text);
    };
    await session(a).say("ok");
    expect(atNotice).toBe("running");
  });

  test("an interrupted task holds its slot and what waits for it", async () => {
    log.putTask({ taskId: "cut", goal: "g", status: "interrupted", startedAt: 1 }, 1);
    const [a] = [await start("a"), await start("b")];
    const next = await queue("next", "cut");
    const free = await queue("free");
    expect([status(next), status(free)]).toEqual(["queued", "queued"]);
    await session(a).say("ok");
    expect([status(next), status(free)]).toEqual(["queued", "running"]);
  });

  test("waits for no task that is over, and refuses one that does not exist", async () => {
    const a = await start("a");
    await session(a).say("ok");
    expect(status(await queue("b", a))).toBe("running");
    expect(await tasks.queue(request("c"), "t-none")).toMatchObject({ ok: false });
  });

  test("a queued task runs on what the bot is set to when it starts", async () => {
    const a = await start("a");
    const b = await queue("b", a);
    model = { model: "opus", effort: "high" };
    await session(a).say("ok");
    expect(session(b).o).toMatchObject({ model: "opus", effort: "high" });
    expect(log.getTask(b)).toMatchObject({ model: "opus", effort: "high" });
  });

  test("a queue of an earlier run of the app goes on, also one whose brief was not kept", async () => {
    log.putTask({ taskId: "q-1", goal: "compare plans", status: "queued", startedAt: 1 }, 1);
    tasks.pump();
    await settle();
    expect(session("q-1").heard).toEqual(["compare plans"]);
  });

  test("the end of the conversation cancels every task that is not over, with its cards", async () => {
    log.putTask({ taskId: "cut", goal: "g", status: "interrupted", startedAt: 1 }, 1);
    log.putTask({ taskId: "over", goal: "g", status: "done", startedAt: 1 }, 1);
    const a = await start("a");
    const b = await queue("b", a);
    tasks.cancelAll();
    expect(["cut", "over", a, b].map(status)).toEqual([
      "cancelled",
      "done",
      "cancelled",
      "cancelled",
    ]);
    expect(dropped.sort()).toEqual([a, b, "cut"].sort());
  });
});

describe("a card of a task", () => {
  test("names the task, and its status line says that it waits", async () => {
    const id = await start("alpha");
    const asked: string[] = [];
    const answer = Promise.withResolvers<string>();
    const owner: HostDelegate = {
      askUser: (question) => {
        asked.push(question);
        return answer.promise;
      },
      approve: async (_tool, input, reason) => {
        asked.push(reason);
        return { allow: true, input };
      },
      confirmations: {
        take: () => undefined,
        ask: async ({ task }) => {
          asked.push(String(task));
          return { allowed: true, restore: () => {} };
        },
      },
    };
    const d = session(id).o.named(owner);
    const call = d.askUser("Which plan?");
    expect(tasks.view().running).toMatchObject([{ line: "Waiting for your answer" }]);
    answer.resolve("Team");
    expect(await call).toBe("Team");
    expect(tasks.view().running).toMatchObject([{ line: "Starting" }]);
    await d.approve("Bash", {}, "wants to run a command");
    await d.confirmations?.ask({
      tool: "mcp__google__send",
      input: {},
      prompt: { message: "m", question: "q", requestState: "r" },
      signal: new AbortController().signal,
    });
    expect(asked).toEqual([
      'Task "goal alpha" asks: Which plan?',
      'wants to run a command, for the task "goal alpha"',
      "goal alpha",
    ]);
  });

  test("two cards at once: it waits until both are answered, and then shows what it did before", async () => {
    const id = await start("alpha");
    session(id).act();
    const line = tasks.view().running[0]?.line;
    const answers = [Promise.withResolvers<string>(), Promise.withResolvers<string>()];
    let next = 0;
    const d = session(id).o.named({
      askUser: () => defined(answers[next++]).promise,
      approve: async (_tool, input) => ({ allow: true, input }),
    });
    const calls = [d.askUser("A?"), d.askUser("B?")];
    answers[0]?.resolve("a");
    await calls[0];
    expect(tasks.view().running).toMatchObject([{ line: "Waiting for your answer" }]);
    answers[1]?.resolve("b");
    await calls[1];
    expect(tasks.view().running).toMatchObject([{ line }]);
  });

  test("a task that fails takes its cards with it", async () => {
    const id = await start("alpha");
    asking.add(id);
    await session(id).fail("the CLI died");
    expect(status(id)).toBe("failed");
    expect(dropped).toEqual([id]);
  });

  test("a task whose turn ends with its card open waits for the answer before it reports", async () => {
    const id = await start("alpha");
    asking.add(id);
    await session(id).say("I asked; I will go on when you answer.");
    expect(status(id)).toBe("running");
    expect(reports(id)).toEqual([]);

    asking.delete(id);
    tasks.answered(id, "The user answered: Team");
    await settle();
    expect(session(id).heard.at(-1)).toBe("The user answered: Team");
    // The owner's answer is not an instruction of the front's.
    expect(log.events("steer", id)).toEqual([]);
    await session(id).say("Team it is.");
    expect(reports(id)).toEqual(["I asked; I will go on when you answer.\n\nTeam it is."]);
  });

  test("an answer after a restart resumes the task, which the front is not asked to do", async () => {
    log.putTask(
      { taskId: "cut", goal: "g", nativeId: "n", status: "interrupted", startedAt: 1 },
      1,
    );
    asking.add("cut");
    expect(tasks.interrupted()).toEqual([]);
    asking.delete("cut");
    tasks.answered("cut", "yes");
    await settle();
    expect(session("cut").o.nativeId).toBe("n");
  });

  test("an answer to a task that is over is not taken", async () => {
    const id = await start("alpha");
    await session(id).say("ok");
    tasks.answered(id, "yes");
    tasks.answered("t-none", "yes");
    await settle();
    expect(status(id)).toBe("done");
    expect(sessions).toHaveLength(1);
  });
});

test("closing the chat interrupts what runs, keeps the queue and starts nothing more", async () => {
  const a = await start("a");
  const b = await queue("b", a);
  tasks.close();
  await settle();

  expect([status(a), status(b)]).toEqual(["interrupted", "queued"]);
  expect(session(a).closed).toBeDefined();
  expect(reports(a)).toEqual([]);
  expect(told).toEqual([]);
  expect(await tasks.start(request("c"))).toMatchObject({ ok: false });
  expect(tasks.steer(a, "go on")).toMatchObject({ ok: false });

  // The next run of the app finds both.
  tasks = create();
  expect(tasks.interrupted().map((t) => t.taskId)).toEqual([a]);
});

describe("foldTasks", () => {
  const t = (taskId: string, status: LoopTask["status"], extra: Partial<LoopTask> = {}) => ({
    taskId,
    goal: taskId,
    status,
    startedAt: 1,
    updatedAt: 1,
    ...extra,
  });

  test("groups what holds a slot, what waits and what ended, oldest end first", () => {
    const view = foldTasks([
      t("run", "running"),
      t("int", "interrupted"),
      t("q", "queued", { after: "run", agentType: "worker" }),
      t("late", "done", { endedAt: 30 }),
      t("early", "failed", { endedAt: 20 }),
      t("cut", "cancelled", { endedAt: 25 }),
    ]);

    expect(view.running.map((x) => x.taskId)).toEqual(["run", "int"]);
    expect(view.queued).toMatchObject([{ taskId: "q", after: "run", agentType: "worker" }]);
    expect(view.ended.map((x) => x.taskId)).toEqual(["early", "cut", "late"]);
  });

  test("adds what the caller knows about the tasks that hold a slot, and nothing to the others", () => {
    const view = foldTasks([t("run", "running"), t("q", "queued")], () => ({
      line: "Reading",
      findings: ["F"],
      steers: 2,
    }));
    expect(view.running[0]).toMatchObject({ line: "Reading", findings: ["F"], steers: 2 });
    expect(view.queued[0]).not.toHaveProperty("findings");
  });

  test("a queued task that waits for nothing says so", () => {
    expect(foldTasks([t("q", "queued")]).queued[0]?.after).toBeNull();
  });
});

describe("what the page is shown", () => {
  test("a task event carries the wait and the findings only when there are some", () => {
    const base: LoopTask = { taskId: "a", goal: "g", status: "queued", startedAt: 1, updatedAt: 1 };
    expect(taskEvent(base)).toEqual({
      type: "task",
      taskId: "a",
      goal: "g",
      state: "queued",
      startedAt: 1,
    });
    expect(taskEvent({ ...base, after: "b", endedAt: 5 }, ["f"])).toMatchObject({
      after: "b",
      endedAt: 5,
      findings: ["f"],
    });
  });

  test("findings are the findings of the progress records, tidied, newest last, at most eight", () => {
    log.append({
      kind: "progress",
      taskId: "a",
      at: 1,
      progress: { phase: "p", finding: null, next: "n" },
    });
    for (let i = 1; i <= 10; i++)
      log.append({
        kind: "progress",
        taskId: "a",
        at: i,
        progress: { phase: "p", finding: `f${i}  \n x`, next: "n" },
      });
    log.append({
      kind: "progress",
      taskId: "b",
      at: 1,
      progress: { phase: "p", finding: "other", next: "n" },
    });

    expect(findingsOf(log, "a")).toEqual(Array.from({ length: 8 }, (_, i) => `f${i + 3} x`));
  });
});
