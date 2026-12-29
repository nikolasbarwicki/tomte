import type { Bot, MemoryScope, ServerEvent } from "@tomte/contract/events";

import {
  frontContext,
  openHarnessThread,
  type HostDelegate,
  type ThreadEnv,
} from "../bots/index.ts";
import { HARNESSES, type HarnessDirectory, type HostServersSource } from "../harness/index.ts";
import { frontRole, taskRole } from "./agents.ts";
import { Front, type FrontDeps } from "./front.ts";
import type { LoopStore } from "./store.ts";
import { Tasks, type TasksDeps } from "./tasks.ts";

export type { Front } from "./front.ts";
export { createLoopStore, type LoopStore, type SessionLog } from "./store.ts";
export { findingsOf, taskEvent } from "./tasks.ts";
export { withoutWorkState } from "./work-state.ts";

/** Opens a background-tasks bot's chat in the host's shared thread environment: its front, and the tasks behind it. */
export function openFront(
  env: ThreadEnv & {
    harnesses: Pick<HarnessDirectory, "get">;
    /** The host servers its front may use, and each of its tasks. */
    frontServers: HostServersSource;
    taskServers: HostServersSource;
  },
  bot: Bot,
  opts: Pick<FrontDeps, "onBusy" | "onEvent" | "onTurn" | "onRest"> &
    Pick<TasksDeps, "changed" | "asking" | "dropCards"> & {
      /** True when the bot's session already has a transcript on disk. */
      resume: boolean;
      /** The owner's delegate, for the front or for one of its tasks. */
      delegate: (taskId?: string) => HostDelegate;
      idleMs: number;
      log: (line: string) => void;
      onMemory: (scope: MemoryScope, text: string) => void;
      /** Where the session's tasks and reports are stored. */
      store: LoopStore;
      /** Shows the page a task, a status line, a report or a rate limit. */
      emit: (e: ServerEvent) => void;
      /** Shows a block of the front's text. */
      onText: (text: string) => void;
    },
): Front {
  const { dataRoot, cwd } = env;
  const { sessionId, sessionsDir, persona, workerPersona, files, memory } = frontContext(
    dataRoot,
    bot,
  );
  if (sessionId === undefined) throw new Error(`bot ${bot.id} has no session`);
  const shared = {
    cwd,
    memory,
    botId: bot.id,
    meter: env.meter,
    approveAll: env.approveAll,
    allows: (tool: string) => env.allows(bot.id, tool),
    env: () => env.botEnv(bot.id),
    log: opts.log,
    onRateLimit: opts.emit,
  };
  const tasks = new Tasks({
    ...opts,
    log: opts.store.session(bot.id, sessionId),
    settings: (model, effort) => taskSettings(env.harnesses, bot, model, effort),
    tell: (text) => front.tell(text),
    open: (taskId, { agentType, named, onProgress, ...o }) =>
      openHarnessThread(bot.harness, env, {
        ...shared,
        ...o,
        sessionId: undefined,
        role: taskRole(agentType, onProgress),
        // Only the worker reads and writes files and uses the bot's services.
        ...(agentType === "worker" && {
          additionalDirectories: [files],
          integrations: env.integrations,
          persona: workerPersona,
        }),
        delegate: named(opts.delegate(taskId)),
        hostServers: () => env.taskServers(bot.id),
      }),
  });
  const front = new Front({
    ...opts,
    tasks,
    thread: openHarnessThread(bot.harness, env, {
      ...shared,
      role: frontRole(tasks, HARNESSES[bot.harness].traits.searchesWeb),
      sessionId,
      sessionsDir,
      resume: opts.resume,
      model: bot.model,
      effort: bot.effort,
      idleMs: opts.idleMs,
      persona,
      delegate: opts.delegate(),
      hostServers: () => env.frontServers(bot.id),
      onMemory: opts.onMemory,
      onText: opts.onText,
    }),
    model: async () => {
      const { frontModel } = await env.harnesses.get(bot.harness);
      return frontModel
        ? { model: frontModel.id, effort: frontModel.effort }
        : { model: bot.model, effort: bot.effort };
    },
  });
  return front;
}

/** The bot's model and effort, or those the front asked for if the harness has them; a string says why not. */
async function taskSettings(
  harnesses: Pick<HarnessDirectory, "get">,
  bot: Bot,
  model = bot.model,
  effort?: string,
): Promise<{ model: string; effort: string } | string> {
  if (model === bot.model && effort === undefined) return { model, effort: bot.effort };
  const { models, name } = await harnesses.get(bot.harness);
  const picked = models.find((m) => m.id === model);
  if (!picked)
    return `${name} has no model ${JSON.stringify(model)}. It has: ${models.map((m) => m.id).join(", ")}.`;
  const has = (e: string) => picked.efforts.some((x) => x.id === e);
  if (effort !== undefined && !has(effort))
    return picked.efforts.length
      ? `${picked.name} has no effort ${JSON.stringify(effort)}. It has: ${picked.efforts.map((e) => e.id).join(", ")}.`
      : `${picked.name} has no effort setting.`;
  return {
    model,
    effort: effort ?? (has(bot.effort) ? bot.effort : (picked.defaultEffort ?? bot.effort)),
  };
}
