// What the tests of a background-tasks chat script and read: its front and each of its tasks is a session of its own on the fake CLI.
import { expect } from "bun:test";

import { setChatMode } from "../bots/index.ts";
import { createLoopStore } from "../loop/index.ts";
import { defined } from "./defined.ts";
import type { HandoffHost } from "./test-host.ts";
import { watchEvents } from "./watch-events.ts";

export type Streamed = { type: string; [k: string]: unknown };
type Step = Record<string, unknown>;

/** An open background-tasks chat of a new bot, whose front's session id is the bot's id. */
export async function backgroundTasksBot(h: HandoffHost, name = "Dev") {
  const id = h.createBot(name);
  setChatMode(h.dataRoot, id, "background_tasks");
  expect((await h.ui("/api/open", { id, botId: id })).status).toBe(200);
  return id;
}

export async function say(h: HandoffHost, text: string) {
  expect((await h.ui("/api/send", { text })).status).toBe(200);
}

/** A step that calls one of the host's own tools. */
export const calls = (tool: string, args: Step, server = "loop") => ({
  mcp: { server, tool, args },
});

/** The front answers a message with one call of a task tool. */
export const frontCalls = (match: string, tool: string, args: Step) => ({
  match,
  steps: [{ text: "On it." }, calls(tool, args), { result: "On it." }],
});

const briefOf = (goal: string) => `BRIEF(${goal})`;

/** The front starts a task for a message that holds `goal`; `more` is what else it asks for. */
export const startsTask = (goal: string, more: Step = {}) =>
  frontCalls(goal, "start_task", { goal, brief: briefOf(goal), agent: "researcher", ...more });

/** What the task started for `goal` does with its brief, which ends it with `report`. */
export const taskDoes = (goal: string, steps: Step[], report = "Done.") => ({
  match: briefOf(goal),
  steps: [...steps, { result: report }],
});

/** The bot's task with this goal, as the store has it. */
export const tasksOf = (h: HandoffHost, bot: string, session = bot) => {
  const log = createLoopStore(h.db).session(bot, session);
  return {
    log,
    find: (goal: string) => log.tasks().find((t) => t.goal === goal),
    status: (goal: string) => log.tasks().find((t) => t.goal === goal)?.status,
    async running(goal: string) {
      await h.until(() => log.tasks().some((t) => t.goal === goal && t.status === "running"));
      return defined(log.tasks().find((t) => t.goal === goal)).taskId;
    },
  };
};

/** The user messages the bot's front was given, without the work state. */
export const frontHeard = (h: HandoffHost, bot: string) =>
  h.messagesOf(bot).map((t) => t.split("\n\n<work_state>")[0] ?? "");

/** What the sessions of tasks were given, oldest first. */
export const tasksHeard = (h: HandoffHost, bot: string) => h.turns(bot).filter((t) => t.task);

/** What a page connecting now is sent. */
export async function pageEvents(h: HandoffHost): Promise<Streamed[]> {
  const watch = await watchEvents(h);
  // The snapshot of a background-tasks bot ends with its presence.
  await h.until(() => watch.events().some((e) => e.type === "presence"));
  watch.stop();
  return watch.events();
}
