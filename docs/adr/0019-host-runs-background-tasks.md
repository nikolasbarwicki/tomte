# 0019: The host runs background tasks, on any harness

Status: accepted. Replaces the subagent half of [ADR-0011](0011-background-tasks-chat-mode.md): its decisions 5 to 8 where they name `Agent`, `SendMessage`, `TaskStop` or a hook, its architecture table, and its M3 to M7 notes on `observe.ts`, `guard.ts`, dispatch and recovery. The mode itself, the task log, the work state, the page's events and headless routine runs stay as ADR-0011 has them. Builds on [ADR-0016](0016-harness-adapter-layer.md) and [ADR-0018](0018-host-mcp-gateway.md).

## Context

A background task was a subagent of the front's Claude Code session. The host followed it through `task_*` messages and hooks, so the mode worked on Claude Code only, a front whose CLI died took its tasks along, and a queued task had to be started by asking the front to do it.

## Options

- **Use each harness's own subagents.** Codex and OpenCode have some, `agy` and Pi do not. Each reports, stops and asks for approval in its own way, and some start a tool without Tomte's rules.
- **Host-run tasks for the other harnesses, subagents for Claude.** Two versions of steering, stopping, recovery and reporting.
- **One version: the host runs every task as a session of its own.**

## Decision

1. **A task is a `HarnessThread`** on the bot's harness, model and effort, opened by `loop/tasks.ts` for one run and closed with its report. Its report is what it replied in each of its turns since it started or was resumed, together: a task steered after it wrote its findings does not lose them. Its brief and its native session id are in `loop_tasks` (`SCHEMA_V35`). The front may name another model or effort only from the harness's catalog.
2. **The front has four tools** on the in-process `loop` server: `start_task`, `queue_task`, `steer_task` and `stop_task`. Claude Code gets the server in-process, the others through the gateway. A role (`SessionRole`) says what a session is: its prompt, tools and rules. The front's rule refuses it every tool that is not the host's, also with approvals off.
3. **The front runs on a small model that the adapter names** (`HarnessInfo.frontModel`), when the catalog has it, else on the bot's model and effort: Claude Haiku without thinking, `gemini-4-hydrogen` on Antigravity (first text after 1.3 to 1.5 s in two runs, the others 1.5 to 4.0 s), `gpt-6-luna` on Codex (its catalog calls it fast and affordable; not timed). OpenCode and Pi name none, because their models depend on what the owner connected.
4. **The front runs one turn at a time.** What the user says during a turn is answered together in the next one, before anything the app has to say. Not every harness takes a message in the middle of a turn, and none of them says which reply belongs to it.
5. **A message of the app's starts with a tag** (`<task-ended …>`, `<app-restarted>`), which replay leaves out on every harness.
6. **A steer waits for the end of the task's turn** and is its next message in the same session. The replies are held in memory until the report, so a task that an app restart cut off reports only what it says after it goes on. A stop closes the thread at once, which ends the child process, withdraws the task's cards and posts nothing.
7. **The host starts a queued task itself** when its blocker has ended and a slot is free. The task keeps its id. There is no timer and no request to the front.
8. **Going on with a task** (`steer_task` on one that was interrupted or has ended) resumes its native session. The message repeats the brief, the findings and the last report, so it also works in a new session: for a task from before this change, whose subagent cannot be continued, and when the harness no longer has the session.
9. **A card belongs to the task** (`taskId` on the wait). A task whose card is still open when its turn ends waits for the answer before it reports. An answer after a restart resumes the task with it; the front is not asked to resume that one. The answer never goes to the front or to a later session: a task that is over (done, failed, stopped, or cancelled with its conversation) takes its open cards with it, and an allow or Google approval it was given and did not use lapses, so no later task or session runs on it.
10. **The path rule is one of the shared rules** (`confined`): a task's file tools are refused outside the working directory and the bot's files folder, whatever the approval settings say. Web research runs without a card (`free`).
11. **A researcher has the web tools and nothing else** (`only`), on every harness. Codex and Pi have no web tool that the host decides on (`HarnessTraits.searchesWeb`), so their front offers only the worker.

## Consequences

- Background tasks work on Codex, Antigravity, OpenCode and Pi, with the same approvals, cards and reports.
- The front's CLI can die, or be reopened for a changed setting, and running tasks go on. They keep the settings and the isolation they started with.
- Each task is a CLI process of its own, at most three per bot, plus the front.
- A message sent while the front answers is no longer slipped into that answer. The front's turns are short because it cannot do work of its own.
- Status lines come from `record_progress` and the task's tool calls. Claude Code's own progress summaries are gone, and so is the limit of 60 or 80 turns per task: a task ends when it answers or is stopped.
- On a harness that starts tools without asking, the front's and the tasks' rules hold as far as that harness's adapter makes them hold for a chat (ADR-0016, ADR-0018).
