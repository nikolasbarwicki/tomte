import { expect, test } from "bun:test";

import type { ServerEvent } from "@tomte/contract/events";

import { reduce, type Item } from "./transcript.ts";

const play = (events: ServerEvent[]) => events.reduce<Item[]>(reduce, []);

test("a message queued mid-reply does not split the bot's reply", () => {
  const items = play([
    { type: "user", text: "write" },
    { type: "text_start" },
    { type: "delta", text: "The Writer sh" },
    { type: "queued", id: "q1", text: "and tell me a joke" },
    { type: "delta", text: "apes the words" },
  ]);
  expect(items).toEqual([
    { kind: "user", text: "write", mentions: undefined },
    { kind: "assistant", text: "The Writer shapes the words" },
    { kind: "queued", id: "q1", text: "and tell me a joke", mentions: undefined },
  ]);
});

test("a queued message stays after the live thread until it runs, then becomes a user message", () => {
  const items = play([
    { type: "queued", id: "q1", text: "next" },
    { type: "tool", name: "browser_open", input: "{}" },
    { type: "done" },
    { type: "dequeued", id: "q1" },
    { type: "user", text: "next" },
  ]);
  expect(items.map((i) => i.kind)).toEqual(["tool", "user"]);
});

test("cancelling removes only that queued message", () => {
  const items = play([
    { type: "queued", id: "q1", text: "a" },
    { type: "queued", id: "q2", text: "b" },
    { type: "dequeued", id: "q1" },
  ]);
  expect(items).toEqual([{ kind: "queued", id: "q2", text: "b", mentions: undefined }]);
});

test("Google's approval request is a card that keeps its text and closes with the answer, whoever gave it", () => {
  const card = {
    id: "g1",
    tool: "mcp__google-calendar__create_event",
    question: "Create this event?",
    message: "**Create** the event?",
    input: "{}",
    actions: [{ id: "allow", label: "Allow once" }],
  };
  const items = play([
    { type: "google_confirmation", ...card },
    { type: "answered", id: "other", value: "deny" },
  ]);
  expect(items).toEqual([{ kind: "google_confirmation", ...card }]);
  expect(reduce(items, { type: "answered", id: "g1", value: "allow" })).toEqual([
    { kind: "google_confirmation", ...card, answer: "allow" },
  ]);
});

const task = (state: "running" | "done" | "failed", goal = "research X") =>
  ({ type: "task", taskId: "t1", goal, state, startedAt: 1 }) as const;

test("a task is one row that follows its state, and keeps its place in the thread", () => {
  const items = play([
    { type: "user", text: "research X" },
    task("running"),
    { type: "text_start" },
    { type: "delta", text: "On it." },
    task("done"),
  ]);
  expect(items).toEqual([
    { kind: "user", text: "research X", mentions: undefined },
    { kind: "task", taskId: "t1", goal: "research X", state: "done", startedAt: 1 },
    { kind: "assistant", text: "On it." },
  ]);
});

test("a task's status line follows its status events, an empty one clears it, and it is dropped when the task ends", () => {
  const status = (text: string) => ({ type: "task_status", taskId: "t1", text }) as const;
  expect(play([task("running"), status("Searching")])[0]).toMatchObject({ status: "Searching" });
  expect(play([task("running"), status("Searching"), status("")])[0]).toMatchObject({
    status: undefined,
  });
  // A task event for a running task keeps its line, as when the task is resumed or its row is refreshed.
  expect(play([task("running"), status("Searching"), task("running")])[0]).toMatchObject({
    status: "Searching",
  });
  expect(play([task("running"), status("Searching"), task("failed")])[0]).toMatchObject({
    state: "failed",
    status: undefined,
  });
  // A status for a task the thread does not show changes nothing.
  expect(play([task("running"), { type: "task_status", taskId: "other", text: "x" }])).toEqual([
    { kind: "task", taskId: "t1", goal: "research X", state: "running", startedAt: 1 },
  ]);
});

test("a task row carries its findings, its wait and its end, as the latest event says", () => {
  const [row] = play([
    { type: "task", taskId: "q", goal: "g", state: "queued", startedAt: 1, after: "t1" },
    {
      type: "task",
      taskId: "q",
      goal: "g",
      state: "failed",
      startedAt: 1,
      endedAt: 9,
      findings: ["a", "b"],
      agentType: "researcher",
    },
  ]);
  expect(row).toEqual({
    kind: "task",
    taskId: "q",
    goal: "g",
    state: "failed",
    startedAt: 1,
    endedAt: 9,
    findings: ["a", "b"],
    agentType: "researcher",
  });
});

test("a task that starts from a queue entry takes the entry's row, and what waited for the entry waits for the task", () => {
  const queued = (taskId: string, after?: string) =>
    ({
      type: "task",
      taskId,
      goal: taskId,
      state: "queued",
      startedAt: 1,
      ...(after && { after }),
    }) as const;
  const items = play([
    { type: "user", text: "later" },
    queued("q-1"),
    queued("q-2", "q-1"),
    { type: "text_start" },
    { type: "delta", text: "Queued." },
    {
      type: "task",
      taskId: "agent-1",
      goal: "q-1",
      state: "running",
      startedAt: 5,
      queuedId: "q-1",
    },
  ]);
  expect(items.map((i) => (i.kind === "task" ? [i.taskId, i.state, i.after] : i.kind))).toEqual([
    "user",
    ["agent-1", "running", undefined],
    ["q-2", "queued", "agent-1"],
    "assistant",
  ]);
});

test("a task event with a queue id the thread does not know adds the task, and one that is already shown updates it", () => {
  const started = {
    type: "task",
    taskId: "agent-1",
    goal: "g",
    state: "running",
    startedAt: 5,
    queuedId: "q-gone",
  } as const;
  expect(play([started])).toHaveLength(1);
  expect(play([started, { ...started, state: "done" }])).toMatchObject([{ state: "done" }]);
});

test("a report is a row of its own, after the task, naming the task's goal when the thread knows it", () => {
  const items = play([
    task("done", "pricing of X"),
    { type: "report", taskId: "t1", text: "$20 a month." },
    { type: "report", taskId: "unknown", text: "No task row." },
  ]);
  expect(items.slice(1)).toEqual([
    { kind: "report", taskId: "t1", text: "$20 a month.", task: "pricing of X" },
    { kind: "report", taskId: "unknown", text: "No task row.", task: undefined },
  ]);
});

test("a report that arrives while a message is queued stays before the queued message", () => {
  const items = play([
    { type: "queued", id: "q1", text: "next" },
    { type: "report", taskId: "t1", text: "Done." },
  ]);
  expect(items.map((i) => i.kind)).toEqual(["report", "queued"]);
});

test("a question closes with its answer, or stays unanswered when its turn ends first", () => {
  const items = play([
    { type: "ask", id: "a1", question: "Which database?", options: ["Postgres"], eventId: "e1" },
    { type: "ask", id: "a2", question: "Which port?" },
    { type: "answered", id: "a1", value: "Postgres" },
    { type: "ask_expired", id: "a2" },
  ]);
  expect(items).toEqual([
    {
      kind: "ask",
      id: "a1",
      question: "Which database?",
      options: ["Postgres"],
      eventId: "e1",
      answer: "Postgres",
    },
    { kind: "ask", id: "a2", question: "Which port?", expired: true },
  ]);
});

test("an approval card closes only on its own answer", () => {
  const card = {
    tool: "Bash",
    reason: "runs a command",
    input: "{}",
    actions: [{ id: "allow", label: "Allow" }],
  };
  const items = play([
    { type: "approve", id: "p1", ...card },
    { type: "approve", id: "p2", ...card },
    { type: "answered", id: "p2", value: "deny" },
  ]);
  expect(items).toEqual([
    { kind: "approve", id: "p1", ...card },
    { kind: "approve", id: "p2", ...card, answer: "deny" },
  ]);
});

test("a wait is resolved with the label of what the owner did", () => {
  const items = play([
    { type: "wait", id: "w1", kind: "takeover", title: "Sign in", actions: [] },
    { type: "wait_resolved", id: "other", label: "Skipped" },
    { type: "wait_resolved", id: "w1", label: "Done" },
  ]);
  expect(items).toEqual([
    {
      kind: "wait",
      id: "w1",
      waitKind: "takeover",
      title: "Sign in",
      detail: undefined,
      actions: [],
      resolved: "Done",
    },
  ]);
});

test("an external item follows its own state changes", () => {
  const items = play([
    { type: "external", id: "x1", kind: "question", source: "ci", title: "Deploy?", state: "open" },
    { type: "external", id: "x2", kind: "question", source: "ci", title: "Retry?", state: "open" },
    { type: "external_state", id: "x1", state: "acted" },
  ]);
  expect(items).toMatchObject([
    { kind: "external", id: "x1", eventKind: "question", state: "acted" },
    { kind: "external", id: "x2", state: "open" },
  ]);
});

test("notices keep their place in the thread, and a compaction says how much it summarized", () => {
  const items = play([
    { type: "routine", name: "Morning mail", trigger: "schedule" },
    { type: "delta", text: "Hello" },
    { type: "session" },
    { type: "compacted", trigger: "auto", preTokens: 154_000 },
    { type: "info", text: "Paused" },
    { type: "error", message: "Lost the connection" },
  ]);
  expect(items).toEqual([
    { kind: "routine", name: "Morning mail", trigger: "schedule" },
    { kind: "assistant", text: "Hello" },
    { kind: "session" },
    { kind: "info", text: "Context compacted (auto) · 154k tokens summarized" },
    { kind: "info", text: "Paused" },
    { kind: "error", text: "Lost the connection" },
  ]);
});

test("a handoff shows which way it went and with whom", () => {
  expect(
    play([
      {
        type: "handoff",
        direction: "received",
        bot: "Writer",
        botId: "b2",
        title: "Draft the post",
        status: "submitted",
        text: "Please draft it.",
      },
    ]),
  ).toMatchObject([{ kind: "handoff", direction: "received", bot: "Writer", botId: "b2" }]);
});
