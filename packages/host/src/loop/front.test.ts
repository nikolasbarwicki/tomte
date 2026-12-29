import { beforeEach, describe, expect, test } from "bun:test";

import type { BotThread, TurnResult } from "../bots/index.ts";
import { Front } from "./front.ts";
import type { Tasks } from "./tasks.ts";
import { withoutWorkState } from "./work-state.ts";

let log: string[];
let ends: ReturnType<typeof Promise.withResolvers<TurnResult>>[];
let interrupted: { taskId: string; goal: string }[];
let live: boolean;
let front: Front;
const settle = () => Bun.sleep(0);

beforeEach(() => {
  log = [];
  ends = [];
  interrupted = [];
  live = false;
  const thread: BotThread = {
    sessionId: "s",
    nativeId: undefined,
    get isLive() {
      return live;
    },
    send(text) {
      live = true;
      expect(text).toEndWith("</work_state>");
      log.push(`turn: ${withoutWorkState(text)}`);
      const end = Promise.withResolvers<TurnResult>();
      ends.push(end);
      return end.promise;
    },
    setModel: async (m) => void log.push(`model ${m}`),
    setEffort: async () => {},
    contextUsage: async () => undefined,
    close: (reason) => {
      live = false;
      log.push(`closed: ${reason}`);
      ends.at(-1)?.reject(new Error("closed"));
    },
  };
  const tasks = {
    view: () => ({ running: [], queued: [], ended: [] }),
    interrupted: () => interrupted,
    close: () => log.push("tasks closed"),
  } as unknown as Tasks;
  front = new Front({
    thread,
    tasks,
    model: async () => ({ model: "small", effort: "low" }),
    onBusy: () => {},
    onEvent: () => {},
    onTurn: (out) => log.push(out instanceof Error ? `error: ${out.message}` : `said: ${out.text}`),
    onRest: () => log.push("rest"),
  });
});
const end = async (text: string) => {
  ends.at(-1)?.resolve({ text, toolsUsed: [], usage: null });
  await settle();
};
const turns = () => log.filter((l) => l.startsWith("turn: "));

describe("the front", () => {
  test("answers what the user said meanwhile in one turn, before what the app has to say, one thing at a time", async () => {
    front.send("one");
    await settle();
    front.tell("<a>");
    front.tell("<b>");
    front.send("two");
    front.send("three");
    for (const said of ["1", "2", "3", "4"]) await end(said);

    expect(log).toEqual([
      "model small",
      "turn: one",
      "said: 1",
      "turn: two\n\nthree",
      "said: 2",
      "turn: <a>",
      "said: 3",
      "turn: <b>",
      "said: 4",
      "rest",
    ]);
  });

  test("a turn that fails is reported and the next message is answered", async () => {
    front.send("one");
    await settle();
    front.send("two");
    ends[0]?.reject(new Error("overloaded"));
    await settle();
    await end("ok");
    expect(log).toEqual([
      "model small",
      "turn: one",
      "error: overloaded",
      "turn: two",
      "said: ok",
      "rest",
    ]);
  });

  test("changed settings open its session anew after the turn it is in, and at once when it rests", async () => {
    front.send("one");
    await settle();
    front.reopen("settings changed");
    expect(log).not.toContain("closed: settings changed");
    await end("ok");
    expect(log.slice(-3)).toEqual(["said: ok", "closed: settings changed", "rest"]);
    front.reopen("again");
    expect(log.at(-1)).toBe("closed: again");
    front.send("two");
    await settle();
    expect(log.filter((l) => l === "model small")).toHaveLength(2);
  });

  test("closing ends its turn and its tasks, and says nothing of either", async () => {
    front.send("one");
    await settle();
    front.send("two");
    front.close("shutdown");
    await settle();
    expect(log.slice(-2)).toEqual(["tasks closed", "closed: shutdown"]);
    expect(turns()).toHaveLength(1);
  });
});

describe("after an app restart", () => {
  test("it hears once about the interrupted tasks, after what the user said", async () => {
    interrupted = [{ taskId: "t-1", goal: "research ALPHA" }];
    front.send("hello");
    await settle();
    await end("hi");
    expect(turns()).toEqual([
      "turn: hello",
      expect.stringMatching(/^turn: <app-restarted>[^]*id t-1: research ALPHA[^]*steer_task/),
    ]);
    await end("ok");
    expect(front.recover()).toBe(false);
    front.send("again");
    await settle();
    expect(turns()).toHaveLength(3);
  });

  test("it hears nothing when no task was interrupted", () => {
    expect(front.recover()).toBe(false);
    expect(log).toEqual([]);
  });

  test("it hears about them again with the next message when that turn failed", async () => {
    interrupted = [{ taskId: "t-1", goal: "research ALPHA" }];
    front.recover();
    await settle();
    ends[0]?.reject(new Error("signed out"));
    await settle();
    front.send("hello");
    await settle();
    await end("hi");
    expect(turns()).toEqual([
      expect.stringContaining("<app-restarted>"),
      "turn: hello",
      expect.stringContaining("<app-restarted>"),
    ]);
  });
});
