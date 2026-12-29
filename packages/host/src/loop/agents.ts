import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";

import {
  CORE_BEHAVIOR_INSTRUCTIONS,
  MEMORY_INSTRUCTIONS,
  memorySections,
  type SessionRole,
} from "../bots/index.ts";
import { frontPrompt } from "./prompt.ts";
import type { Progress } from "./store.ts";
import type { TaskAnswer, TaskRequest } from "./tasks.ts";

/** The agent types the front can start or queue: web research, and hands-on work with files and the connected services. */
const AGENT_TYPES = ["researcher", "worker"] as const;

const ASK_USER = "mcp__host__ask_user";

const PROGRESS_RULES = `The user follows your work only through record_progress. Call it when your phase changes or you learn something concrete, in the same turn as your next tool calls, never as a step on its own.
"finding" must be a specific fact you verified (or null); "next" is what you will do now.

Messages that arrive later come from the person who launched you. Treat each as a course correction and follow the latest one; if you had already stopped, continue where you stopped.`;

/** The final reply is posted in the chat as the bot's own message, so it is written as one. */
const RESULT_RULES = `Your final reply is posted to the user as a chat message, unedited, so write it as the message itself, in the first person, in the language requested by the prompt (matching the user's language; never slip back into English for a non-English request).
- Open with one or two plain sentences that give the answer: what you found, stated as the main conclusion ("The pricing comparison is done: both start at $20 a month."). Never open with a caveat or with how you worked.
- Then the substance, compact: short paragraphs or tight bullets, or a table only when comparing multiple items. Put primary source links inline next to the facts they back and date time-sensitive numbers.
- Separate verified facts from estimates and inferences: label estimates as guesses with your method and confidence level, and flag anything stale or suspicious.
- Then anything you noticed that the goal did not ask about but the user would want to know, in a sentence or two ("One thing I noticed: …"). If the findings point to a choice, say which option you would take and why ("I'd pick X, because Y") and name what to skip.
- Close with what you could not verify, what is not published, and what you explicitly did not touch or change when relevant ("Nothing pushed.", "No emails sent.", "Didn't change the tracker.").
- No title, no headings, no account of your process, and no follow-up offer — the chat voice handles next steps after your report. Keep it to what fits comfortably in a chat; go long only when the goal asks for depth.
That message ends the task.`;

const RESEARCHER_PROMPT = `You are a meticulous research analyst answering the goal you are given with well-sourced facts.
Search the web from several angles and open primary sources. State facts from sources only; if you must estimate or infer, label it clearly with your reasoning and confidence. Do not ask questions; state assumptions in your final reply.

${CORE_BEHAVIOR_INSTRUCTIONS}

${PROGRESS_RULES}

${RESULT_RULES}`;

/** The built-in web tools; nobody answers a card for web research, so a task uses them without one. */
const WEB_TOOLS = ["WebSearch", "WebFetch"];

/** The built-in tools of the worker on Claude Code; the bot's isolation takes Bash away where the shell is off. */
const WORKER_TOOLS = ["Read", "Write", "Edit", "NotebookEdit", "Glob", "Grep", "Bash"];

const workerPrompt = (
  shell: boolean,
  context: string,
) => `You are a careful analyst and engineer doing a hands-on task for the assistant you work for: analysing data, writing and running scripts, producing files, and using the assistant's connected services.
You work in your working directory and in the files folder named below; the file tools refuse every other place, so never try to reach outside them. ${shell ? "Some shell commands may need the user's approval, which you wait for." : "You have no shell here: do the work with the file tools and the connected services."}
Ask the user with ${ASK_USER} when an irreversible or externally visible action needs approval, or when a wrong guess would cost them something and you cannot go on without the answer; the question waits for their reply while the other tasks continue. Otherwise do not ask: state your assumptions in your final reply.

${PROGRESS_RULES}

${RESULT_RULES}
Name the files you produced.

${context}`;

const joined = (...parts: (string | undefined)[]) => parts.filter(Boolean).join("\n\n");

const text = (s: string, isError = false) => ({
  content: [{ type: "text" as const, text: s }],
  isError,
});
const answer = (r: TaskAnswer) => text(r.ok ? r.text : r.error, !r.ok);

/** What a background task's session is: its agent type's prompt, tools and rules, and `record_progress`. */
export function taskRole(
  agentType: string | undefined,
  onProgress: (progress: Progress) => void,
): SessionRole {
  const worker = agentType === "worker";
  return {
    prompt: (p) =>
      worker
        ? workerPrompt(
            p.shell,
            joined(p.integrationInstructions, p.skills, p.persona) + memorySections(p.memory),
          )
        : RESEARCHER_PROMPT,
    asks: worker,
    remembers: false,
    builtins: worker ? WORKER_TOOLS : WEB_TOOLS,
    thinks: true,
    rules: {
      free: WEB_TOOLS,
      confined: true,
      ...(!worker && { only: "You research the web here: search it, read pages, and answer." }),
    },
    server: () => createSdkMcpServer({ name: "loop", tools: [recordProgress(onProgress)] }),
  };
}

function recordProgress(onProgress: (progress: Progress) => void) {
  let last = "";
  return tool(
    "record_progress",
    "Record where you are in the task and what you just learned. Shown to the user.",
    {
      phase: z.string().describe("Short name of the current phase, e.g. 'Checking Cursor docs'."),
      finding: z
        .string()
        .nullable()
        .describe("One verified, specific fact learned since the last call, or null."),
      next: z.string().describe("What you will do next."),
    },
    async ({ phase, finding, next }) => {
      const now = JSON.stringify([phase, finding, next]);
      if (now === last) return text("Already recorded. Continue the task.");
      last = now;
      onProgress({ phase, finding, next });
      return text("Recorded. Continue the task.");
    },
    { annotations: { readOnlyHint: true }, alwaysLoad: true },
  );
}

/** What the front's tools do; `Tasks` behind them. */
export interface TaskControl {
  start(o: TaskRequest): Promise<TaskAnswer>;
  queue(o: TaskRequest, after: string | null): Promise<TaskAnswer>;
  steer(id: string, instruction: string): TaskAnswer;
  stop(id: string): TaskAnswer;
}

/**
 * What the front of a background-tasks chat is: it talks, and starts, steers, queues and stops tasks. `searches`: whether the harness
 * has web tools, without which there is no researcher.
 */
export const frontRole = (tasks: TaskControl, searches: boolean): SessionRole => ({
  prompt: (p) =>
    joined(frontPrompt(searches), MEMORY_INSTRUCTIONS, p.leaseInstructions, p.persona) +
    memorySections(p.memory),
  asks: false,
  remembers: true,
  builtins: [],
  thinks: false,
  rules: {
    only: "You only talk with the user here. Start a background task for this with mcp__loop__start_task.",
  },
  server: () => createSdkMcpServer({ name: "loop", tools: taskTools(tasks, searches) }),
});

const requestFor = (searches: boolean) => ({
  goal: z.string().describe("What the task is to do, in one line. Shown to the user."),
  brief: z
    .string()
    .describe(
      "Everything the task needs to know, as it sees nothing of this chat: the goal, the scope, the shape of the result, and the user's language when it is not English.",
    ),
  agent: z
    .enum(searches ? AGENT_TYPES : ["worker"])
    .describe(
      `${searches ? "researcher: web research that ends in a sourced answer. " : ""}worker: hands-on work in the bot's workspace, files folder and connected services; it may ask the user a question.`,
    ),
  model: z.string().optional().describe("Only when the user asked for one for this task."),
  effort: z.string().optional().describe("Only when the user asked for one for this task."),
});

const taskId = z.string().describe("Id of the task, from the latest <work_state>.");

const taskTools = (tasks: TaskControl, searches: boolean) => {
  const request = requestFor(searches);
  return [
    tool(
      "start_task",
      "Start a background task now. Its result is posted in this chat when it is done.",
      request,
      async (args) => answer(await tasks.start(args)),
      { alwaysLoad: true },
    ),
    tool(
      "queue_task",
      "Queue a background task to start on its own later: after another task ends, or when a slot frees.",
      {
        ...request,
        after: z
          .string()
          .nullable()
          .describe(
            "Id of the running or queued task to wait for, from <work_state>; null to start as soon as a slot is free.",
          ),
      },
      async ({ after, ...args }) => answer(await tasks.queue(args, after)),
      { alwaysLoad: true },
    ),
    tool(
      "steer_task",
      "Give a running task an instruction, or continue one that was interrupted or has ended.",
      {
        id: taskId,
        instruction: z.string().describe("A self-contained instruction for the task."),
      },
      async ({ id, instruction }) => answer(tasks.steer(id, instruction)),
      { alwaysLoad: true },
    ),
    tool(
      "stop_task",
      "Stop a running or interrupted task, or drop a queued one.",
      { id: taskId },
      async ({ id }) => answer(tasks.stop(id)),
      { alwaysLoad: true },
    ),
  ];
};
