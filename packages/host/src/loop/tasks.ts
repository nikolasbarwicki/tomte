import { randomBytes } from "node:crypto";

import type { ServerEvent, TaskState } from "@tomte/contract/events";

import type { BotThread, HostDelegate } from "../bots/index.ts";
import type { TurnEvent } from "../harness/index.ts";
import {
  isFinal,
  type ActivityType,
  type LoopTask,
  type Progress,
  type SessionLog,
} from "./store.ts";
import {
  MAX_FINDINGS,
  MAX_PARALLEL,
  endNotice,
  type TaskView,
  type WorkTask,
} from "./work-state.ts";

/** What a task's agent verified so far, newest last: the findings of its progress records, as the page and the work state list them. */
export function findingsOf(log: SessionLog, taskId: string): string[] {
  return log
    .events("progress", taskId)
    .flatMap((e) => (e.progress.finding ? [e.progress.finding.replace(/\s+/g, " ").trim()] : []))
    .slice(-MAX_FINDINGS);
}

/** A task as the page shows it; `findings` are what its agent verified so far, newest last. */
export function taskEvent(
  t: LoopTask,
  findings: readonly string[] = [],
): Extract<ServerEvent, { type: "task" }> {
  return {
    type: "task",
    taskId: t.taskId,
    ...(t.agentType !== undefined && { agentType: t.agentType }),
    ...(t.model !== undefined && { model: t.model }),
    ...(t.effort !== undefined && { effort: t.effort }),
    goal: t.goal,
    state: t.status,
    startedAt: t.startedAt,
    ...(t.endedAt !== undefined && { endedAt: t.endedAt }),
    ...(t.after !== undefined && { after: t.after }),
    ...(findings.length > 0 && { findings: [...findings] }),
  };
}

/** What the work state knows about a running task beyond the task row. */
export interface TaskDetail {
  line?: string | undefined;
  findings?: readonly string[] | undefined;
  steers?: number | undefined;
}

/**
 * The tasks of a session grouped as the work state lists them, in the order the log holds them. A task that holds a slot is
 * running or interrupted (a restart cut it off; an instruction can still continue it), a queued one waits, and an ended one is final;
 * `ended` is oldest end first. `detail` adds the status line and findings of the tasks that hold a slot.
 */
export function foldTasks(
  tasks: readonly LoopTask[],
  detail: (t: LoopTask) => TaskDetail = () => ({}),
): TaskView {
  const work = (t: LoopTask, extra: TaskDetail = {}): WorkTask => ({
    taskId: t.taskId,
    agentType: t.agentType,
    model: t.model,
    effort: t.effort,
    goal: t.goal,
    since: t.startedAt,
    status: t.status,
    after: t.after ?? null,
    ...extra,
  });
  return {
    running: tasks
      .filter((t) => t.status === "running" || t.status === "interrupted")
      .map((t) => work(t, detail(t))),
    queued: tasks.filter((t) => t.status === "queued").map((t) => work(t)),
    ended: tasks
      .filter((t) => isFinal(t.status))
      .sort((a, b) => (a.endedAt ?? 0) - (b.endedAt ?? 0))
      .map((t) => work(t)),
  };
}

/** What the front asks for when it starts or queues a task. `brief` is all the task is told, `goal` that in one line. */
export interface TaskRequest {
  goal: string;
  brief: string;
  agent: string;
  model?: string | undefined;
  effort?: string | undefined;
}

/** What the front is told of a request. */
export type TaskAnswer = { ok: true; text: string } | { ok: false; error: string };

/** What a task's session is opened with. */
export interface TaskSession {
  model: string;
  effort: string;
  agentType: string | undefined;
  /** The harness's own id of the session to resume. */
  nativeId: string | undefined;
  /** Names the task on every card of its. */
  named: (delegate: HostDelegate) => HostDelegate;
  onProgress: (progress: Progress) => void;
  onText: (text: string) => void;
}

export interface TasksDeps {
  log: SessionLog;
  /** Opens nothing yet: the thread's first `send` does. */
  open(taskId: string, o: TaskSession): BotThread;
  /** The model and effort a task runs on: the bot's as set now, but for what the front asked. A string says why it cannot. */
  settings(
    model: string | undefined,
    effort: string | undefined,
  ): Promise<{ model: string; effort: string } | string>;
  /** Shows the page a task, its status line or its report. */
  emit: (e: ServerEvent) => void;
  /** A task started or ended. */
  changed: () => void;
  /** Tells the front something the app says. */
  tell: (text: string) => void;
  /** The task's turn is over; true when a card it opened still waits for the owner, whose answer then comes through `answered`. */
  asking: (taskId: string) => boolean;
  /** The task is over, so the cards it left open are pointless, and what it was allowed and did not use lapses. */
  dropCards: (taskId: string) => void;
  now?: () => number;
}

/** One task's run: a thread that lives from its first prompt to its report. */
interface Run {
  /** Absent until its settings are known. */
  thread?: BotThread;
  /** What it is to be told when its turn ends; `taken` records that a turn has started with the text. */
  steers: { text: string; taken?: (() => void) | undefined }[];
  /** The `taken` of what its next turn says. */
  taking: (() => void)[];
  /** Set while it has nothing to do until a card is answered. */
  wake?: (() => void) | undefined;
  /** It was stopped or the chat closed, so what its thread still does is of no interest. */
  over: boolean;
  /** Its session has answered, so its native id is worth keeping. */
  started: boolean;
  /** The last thing the agent said in the turn that runs. */
  said: string;
  /** What it replied in each turn that is over; its report holds them all. */
  replies: string[];
  /** How many of its calls wait for the owner, and the status line from before the first. */
  cards: number;
  before?: string | undefined;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

const refused = (error: string): TaskAnswer => ({ ok: false, error });
const unknown = (id: string) =>
  refused(`No task with id ${JSON.stringify(id)}. Use an id from the latest <work_state>.`);

/** What a tool call of a task is in its log and on its status line; undefined for the host's own tools. */
function activityOf(name: string, input: string): { type: ActivityType; text: string } | undefined {
  if (name.startsWith("mcp__loop__") || name.startsWith("mcp__host__")) return undefined;
  const args = JSON.parse(input) as Record<string, unknown>;
  const first = (...keys: string[]) =>
    keys.map((k) => args[k]).find((v): v is string => typeof v === "string");
  if (name === "WebSearch") return { type: "search", text: first("query") ?? "" };
  if (name === "WebFetch") return { type: "open", text: first("url") ?? "" };
  const what = first("command", "file_path", "pattern") ?? JSON.stringify(args);
  return { type: "tool", text: `${name}: ${clip(what, 300)}` };
}

const STATUS_WORDS = { search: "Searching for ", open: "Reading ", tool: "" } as const;

/**
 * The background tasks of one session. Each is a thread of its own on the bot's harness, which the host starts, steers, stops and
 * resumes; at most `MAX_PARALLEL` run, a queued one waits for a free slot and for the task it follows. A task ends with one report.
 */
export class Tasks {
  private readonly runs = new Map<string, Run>();
  /** One live line per running task. */
  private readonly statuses = new Map<string, string>();
  private readonly now: () => number;
  private closed = false;

  constructor(private readonly d: TasksDeps) {
    this.now = d.now ?? Date.now;
  }

  /** How many tasks run now; an interrupted one does not. */
  running(): number {
    return this.runs.size;
  }

  isRunning(id: string): boolean {
    return this.runs.has(id);
  }

  /** The session's tasks grouped as the work state lists them. */
  view(): TaskView {
    return foldTasks(this.d.log.tasks(), (t) => ({
      line: this.statuses.get(t.taskId),
      findings: findingsOf(this.d.log, t.taskId),
      steers: this.d.log.events("steer", t.taskId).filter((e) => e.state === "sent").length,
    }));
  }

  /** The live status lines, for a page that connects while tasks run. */
  statusEvents(): ServerEvent[] {
    return [...this.statuses].map(([taskId, text]) => ({ type: "task_status", taskId, text }));
  }

  /** The tasks an app restart cut off that nothing will continue by itself; one whose card is open goes on with its answer. */
  interrupted(): LoopTask[] {
    return this.d.log.tasks().filter((t) => t.status === "interrupted" && !this.d.asking(t.taskId));
  }

  async start(o: TaskRequest): Promise<TaskAnswer> {
    const on = await this.d.settings(o.model, o.effort);
    if (typeof on === "string") return refused(on);
    if (this.closed) return refused("This chat was closed.");
    if (this.free() <= 0)
      return refused(
        `All ${MAX_PARALLEL} slots are taken. Queue it with queue_task and after null instead.`,
      );
    const t = this.add(o, { ...on, status: "running" });
    this.run(t, o.brief, "Starting");
    return { ok: true, text: `Started as ${t.taskId}. Its result will be posted in this chat.` };
  }

  async queue(o: TaskRequest, after: string | null): Promise<TaskAnswer> {
    // Without a model of its own it runs on what the bot is set to when it starts.
    const on = o.model || o.effort ? await this.d.settings(o.model, o.effort) : {};
    if (typeof on === "string") return refused(on);
    if (this.closed) return refused("This chat was closed.");
    const blocker = after === null ? undefined : this.d.log.getTask(after);
    if (after !== null && !blocker) return unknown(after);
    const t = this.add(o, {
      ...on,
      status: "queued",
      after: blocker && !isFinal(blocker.status) ? blocker.taskId : undefined,
    });
    this.pump();
    return { ok: true, text: `Queued as ${t.taskId}. It starts by itself.` };
  }

  private add(o: TaskRequest, more: Pick<LoopTask, "status"> & Partial<LoopTask>): LoopTask {
    const now = this.now();
    const t: LoopTask = {
      taskId: `t-${randomBytes(4).toString("hex")}`,
      agentType: o.agent,
      goal: o.goal.replace(/\s+/g, " ").trim(),
      brief: o.brief,
      startedAt: now,
      updatedAt: now,
      ...more,
    };
    this.d.log.putTask(t, now);
    this.emitTask(t.taskId);
    return t;
  }

  /** The front gives a task an instruction: a running one hears it once its turn is over, one that is not running goes on with it. */
  steer(id: string, instruction: string): TaskAnswer {
    const t = this.d.log.getTask(id);
    if (!t) return unknown(id);
    if (t.status === "queued")
      return refused(`${id} has not started. Stop it and queue it again with the change.`);
    const was = this.runs.has(id);
    const r = this.instruct(t, instruction, this.steerTaken(id, instruction));
    if (!r.ok) return r;
    this.d.log.append({
      kind: "steer",
      taskId: id,
      at: this.now(),
      state: "sent",
      text: instruction,
    });
    return {
      ok: true,
      text: was ? "It gets the instruction after its current turn." : "It is running again.",
    };
  }

  /**
   * What became of a card of the task that no call waits for any more, such as the owner's answer; a task that is over has no use for it.
   * `taken` is called once a turn starts with the text, or at once when none ever will.
   */
  answered(id: string, text: string, taken?: () => void): void {
    const t = this.d.log.getTask(id);
    if (t?.status === "running" || t?.status === "interrupted") this.instruct(t, text, taken);
    else taken?.();
  }

  private steerTaken(taskId: string, text: string): () => void {
    return () => this.d.log.append({ kind: "steer", taskId, at: this.now(), state: "taken", text });
  }

  /** The front's instructions that no turn of the task started with, oldest first: a restart or a stop cut them off. */
  private unconsumed(taskId: string): string[] {
    const steers = this.d.log.events("steer", taskId);
    const taken = steers.filter((e) => e.state === "taken").length;
    return steers
      .filter((e) => e.state === "sent")
      .slice(taken)
      .map((e) => e.text);
  }

  private instruct(t: LoopTask, text: string, taken?: () => void): TaskAnswer {
    if (this.closed) return refused("This chat was closed.");
    const run = this.runs.get(t.taskId);
    if (run) {
      run.steers.push({ text, taken });
      run.wake?.();
    } else {
      // An interrupted task still holds its slot.
      if (t.status !== "interrupted" && this.free() <= 0)
        return refused(
          `All ${MAX_PARALLEL} slots are taken, so ${t.taskId} cannot go on now. Queue a new task instead.`,
        );
      const left = this.unconsumed(t.taskId);
      const prompt = this.resumePrompt(t, text, left);
      const again: LoopTask = { ...t, status: "running", endedAt: undefined };
      this.d.log.putTask(again, this.now());
      this.emitTask(t.taskId);
      this.run(again, prompt, "Resuming", [
        ...left.map((l) => this.steerTaken(t.taskId, l)),
        ...(taken ? [taken] : []),
      ]);
    }
    return { ok: true, text: "" };
  }

  /** Says everything a session that lost its history needs: the harness may have dropped it, and an older build's task has none. */
  private resumePrompt(t: LoopTask, instruction: string, left: readonly string[]): string {
    const report = this.d.log.events("report", t.taskId).at(-1)?.text;
    const findings = findingsOf(this.d.log, t.taskId);
    return [
      "You were given this task earlier:",
      t.brief ?? t.goal,
      ...(findings.length
        ? [`What you had found:\n${findings.map((f) => `- ${f}`).join("\n")}`]
        : []),
      ...(report === undefined ? [] : [`Your last report on it:\n${report}`]),
      ...(left.length ? [`Instructions you were sent and had not got:\n${left.join("\n\n")}`] : []),
      `Go on with it. The instruction now:\n${instruction}`,
    ].join("\n\n");
  }

  stop(id: string): TaskAnswer {
    const t = this.d.log.getTask(id);
    if (!t) return unknown(id);
    if (isFinal(t.status)) return refused(`${id} has already ended (${t.status}).`);
    this.end(id, "cancelled");
    this.d.dropCards(id);
    this.settled();
    return { ok: true, text: t.status === "queued" ? `Dropped ${id}.` : `Stopped ${id}.` };
  }

  /** Cancels every task that is not over, with its cards, because the conversation they belong to ends. */
  cancelAll(): void {
    for (const { taskId, status } of this.d.log.tasks())
      if (!isFinal(status)) {
        this.end(taskId, "cancelled");
        this.d.dropCards(taskId);
      }
  }

  /** The chat closes: what runs is interrupted and can be continued, what is queued stays. */
  close(): void {
    this.closed = true;
    for (const [id, run] of this.runs) {
      this.keepSession(id, run);
      this.end(id, "interrupted");
    }
  }

  /** Slots no task holds; an interrupted one may still go on, so it keeps its own. */
  private free(): number {
    const { running } = foldTasks(this.d.log.tasks());
    return MAX_PARALLEL - running.length;
  }

  /** Starts the queued tasks whose wait is over, in the order they were queued, while slots are free. */
  pump(): void {
    if (this.closed) return;
    let free = this.free();
    for (const t of this.d.log.tasks()) {
      if (free <= 0) return;
      if (t.status !== "queued") continue;
      const blocker = t.after === undefined ? undefined : this.d.log.getTask(t.after);
      if (blocker && !isFinal(blocker.status)) continue;
      free--;
      const started: LoopTask = {
        ...t,
        status: "running",
        startedAt: this.now(),
        after: undefined,
      };
      this.d.log.putTask(started, this.now());
      this.emitTask(t.taskId);
      this.run(started, t.brief ?? t.goal, "Starting");
    }
  }

  /** Runs a task that the log already has as running. */
  private run(t: LoopTask, prompt: string, status: string, taking: (() => void)[] = []): void {
    this.setStatus(t.taskId, status);
    const run: Run = {
      steers: [],
      taking,
      over: false,
      started: false,
      said: "",
      replies: [],
      cards: 0,
    };
    this.runs.set(t.taskId, run);
    this.d.changed();
    this.work(t, run, prompt).catch((e: Error) => {
      if (run.over) return;
      const had = [...run.replies, run.said].filter(Boolean).join("\n\n");
      this.finish(
        t.taskId,
        run,
        "failed",
        `This one failed (${e.message}).${had ? ` Here is what it had before it broke:\n\n${had}` : " It left no output."}`,
      );
    });
  }

  /**
   * The task's turns, one after another, until nothing is left to tell it. Its report is every turn's reply: a turn it was steered
   * after is often the one that holds the findings.
   */
  private async work(t: LoopTask, run: Run, prompt: string): Promise<void> {
    const on =
      t.model !== undefined && t.effort !== undefined
        ? { model: t.model, effort: t.effort }
        : await this.d.settings(t.model, t.effort);
    if (typeof on === "string") throw new Error(on);
    if (run.over) return;
    if (on.model !== t.model || on.effort !== t.effort) {
      this.d.log.putTask({ ...t, ...on }, this.now());
      this.emitTask(t.taskId);
    }
    const open = (nativeId: string | undefined) =>
      this.d.open(t.taskId, {
        ...on,
        agentType: t.agentType,
        nativeId,
        named: (delegate) => this.named(t, run, delegate),
        onProgress: (p) => !run.over && this.recordProgress(t.taskId, p),
        onText: (text) => {
          run.said = text;
        },
      });
    const send = (text: string) => {
      run.thread ??= open(t.nativeId);
      for (const taken of run.taking.splice(0)) taken();
      return run.thread.send(text, (e) => this.observe(t.taskId, run, e));
    };
    for (let text = prompt; ; text = this.nextSteers(run)) {
      const { text: said } = await send(text).catch((e: Error) => {
        // The harness may have dropped the session it is to resume; the prompt says all that a new one needs.
        if (run.over || run.started || t.nativeId === undefined) throw e;
        run.thread = open(undefined);
        return send(text);
      });
      this.keepSession(t.taskId, run);
      if (said.trim()) run.replies.push(said.trim());
      run.said = "";
      while (!run.over && !run.steers.length && this.d.asking(t.taskId)) {
        this.setStatus(t.taskId, "Waiting for your answer");
        await new Promise<void>((resolve) => {
          run.wake = resolve;
        });
      }
      if (run.over) return;
      if (!run.steers.length)
        return this.finish(
          t.taskId,
          run,
          "done",
          run.replies.join("\n\n") || "(The task finished without a report.)",
        );
    }
  }

  /** All it was told meanwhile, as the message of its next turn. */
  private nextSteers(run: Run): string {
    const steers = run.steers.splice(0);
    run.taking.push(...steers.flatMap((s) => s.taken ?? []));
    return steers.map((s) => s.text).join("\n\n");
  }

  private finish(id: string, run: Run, status: "done" | "failed", report: string) {
    this.end(id, status);
    // Nobody is left to use an answer to its cards, or an allow it did not use.
    this.d.dropCards(id);
    const at = this.now();
    this.d.log.append({ kind: "report", taskId: id, at, text: report });
    this.d.emit({ type: "report", taskId: id, text: report, at });
    // Whatever waited for this one runs before the front hears of it, so its work state is current.
    this.settled();
    const t = this.d.log.getTask(id);
    if (t) this.d.tell(endNotice(t, report));
  }

  /** A task ended without the chat closing: the next may start. */
  private settled() {
    this.pump();
    this.d.changed();
  }

  private end(id: string, status: TaskState) {
    const run = this.runs.get(id);
    this.runs.delete(id);
    this.d.log.setStatus(id, status, this.now());
    if (this.statuses.delete(id)) this.d.emit({ type: "task_status", taskId: id, text: "" });
    this.emitTask(id);
    if (!run) return;
    run.over = true;
    run.thread?.close(`task ${status}`);
    run.wake?.();
  }

  /** Its harness has answered or the chat closes; a session that was never saved fails to resume, and the task starts anew. */
  private keepSession(id: string, run: Run) {
    if (run.started) return;
    run.started = true;
    const nativeId = run.thread?.nativeId;
    if (nativeId !== undefined) this.d.log.setNativeId(id, nativeId);
  }

  private observe(id: string, run: Run, e: TurnEvent) {
    if (run.over) return;
    this.keepSession(id, run);
    const activity = e.type === "tool" ? activityOf(e.name, e.input) : undefined;
    if (!activity) return;
    this.d.log.append({ kind: "activity", taskId: id, at: this.now(), ...activity });
    this.setStatus(id, clip(STATUS_WORDS[activity.type] + activity.text, 120));
  }

  private recordProgress(taskId: string, progress: Progress) {
    this.d.log.append({ kind: "progress", taskId, at: this.now(), progress });
    this.setStatus(taskId, progress.phase);
    if (progress.finding) this.emitTask(taskId);
  }

  /** The owner's delegate, worded for the task, so a card says whose it is. */
  private named(t: LoopTask, run: Run, delegate: HostDelegate): HostDelegate {
    const task = `"${clip(t.goal, 120)}"`;
    const { confirmations } = delegate;
    const waiting = async <T>(answer: Promise<T>): Promise<T> => {
      if (run.cards++ === 0) run.before = this.statuses.get(t.taskId);
      this.setStatus(t.taskId, "Waiting for your answer");
      const got = await answer;
      if (--run.cards === 0 && !run.over) this.setStatus(t.taskId, run.before ?? "Working");
      return got;
    };
    return {
      ...delegate,
      askUser: (question, options, eventId) =>
        waiting(delegate.askUser(`Task ${task} asks: ${question}`, options, eventId)),
      approve: (tool, input, reason, once) =>
        waiting(delegate.approve(tool, input, `${reason}, for the task ${task}`, once)),
      ...(confirmations && {
        confirmations: {
          take: confirmations.take,
          ask: (c) => waiting(confirmations.ask({ ...c, task: clip(t.goal, 120) })),
        },
      }),
    };
  }

  private setStatus(taskId: string, text: string) {
    if (this.statuses.get(taskId) === text) return;
    this.statuses.set(taskId, text);
    this.d.emit({ type: "task_status", taskId, text });
  }

  private emitTask(taskId: string) {
    const t = this.d.log.getTask(taskId);
    if (t) this.d.emit(taskEvent(t, findingsOf(this.d.log, taskId)));
  }
}
