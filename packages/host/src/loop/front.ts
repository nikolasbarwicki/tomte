import type { BotThread, TurnResult } from "../bots/index.ts";
import type { TurnEvent } from "../harness/index.ts";
import type { Tasks } from "./tasks.ts";
import { restartNotice, workState } from "./work-state.ts";

export interface FrontDeps {
  thread: BotThread;
  tasks: Tasks;
  /** The model and effort it answers with; asked whenever its session opens. */
  model(): Promise<{ model: string; effort: string }>;
  /** It has something to answer. */
  onBusy(): void;
  /** Shows what happens in a turn, but for its text. */
  onEvent(e: TurnEvent): void;
  /** A turn ended, or failed. */
  onTurn(out: TurnResult | Error): void;
  /** It has nothing left to say. */
  onRest(): void;
}

/** A message of the app's; `taken` records that a turn has started with it. */
interface Notice {
  text: string;
  taken?: (() => void) | undefined;
  /** True for the app's, false for what the user said. */
  app: boolean;
}

/**
 * The voice of a background-tasks chat: a session that answers at once while tasks work. It takes a message at any moment and runs one
 * turn after another: what the user said meanwhile goes first, in one turn, then what the app has to say.
 */
export class Front {
  readonly tasks: Tasks;
  private readonly said: string[] = [];
  private readonly notices: Notice[] = [];
  /** Notices whose turn failed, to go again with whatever comes next. */
  private readonly failed: Notice[] = [];
  private busy = false;
  private closed = false;
  /** What it was told about the tasks a restart cut off, or "" when there were none. Forgotten when that turn fails. */
  private recovered: string | undefined;
  /** Why its session must be opened anew before the next turn. */
  private stale: string | undefined;

  constructor(private readonly d: FrontDeps) {
    this.tasks = d.tasks;
  }

  /** The user's message. */
  send(text: string): void {
    this.said.push(text);
    this.retry();
    this.recover();
    void this.run();
  }

  /** A message of the app's. */
  tell(text: string, taken?: () => void): void {
    this.retry();
    this.notices.push({ text, taken, app: true });
    void this.run();
  }

  /** True while a notice still has to reach it, so its chat stays. */
  owes(): boolean {
    return this.failed.length > 0;
  }

  private retry(): void {
    this.notices.unshift(...this.failed.splice(0));
  }

  /** Tells it about the tasks an app restart cut off, once, so that it resumes them; false when there are none. */
  recover(): boolean {
    if (this.recovered !== undefined) return false;
    const tasks = this.tasks.interrupted();
    this.recovered = tasks.length ? restartNotice(tasks) : "";
    if (tasks.length) this.tell(this.recovered);
    return tasks.length > 0;
  }

  contextUsage() {
    return this.d.thread.contextUsage();
  }

  /** Has the next turn open the session anew, with the settings of that moment; the tasks keep theirs. */
  reopen(reason: string): void {
    if (this.busy) this.stale = reason;
    else this.d.thread.close(reason);
  }

  close(reason: string): void {
    this.closed = true;
    this.tasks.close();
    this.d.thread.close(reason);
  }

  private next(): Notice | undefined {
    return this.said.length
      ? { text: this.said.splice(0).join("\n\n"), app: false }
      : this.notices.shift();
  }

  private async run() {
    if (this.busy) return;
    this.busy = true;
    this.d.onBusy();
    for (let next = this.next(); next !== undefined && !this.closed; next = this.next()) {
      const out = await this.turn(next).catch((e: Error) => e);
      if (this.closed) return;
      if (out instanceof Error) {
        // The restart notice is made again by `recover`; the user's own words are theirs to repeat.
        if (next.text === this.recovered) this.recovered = undefined;
        else if (next.app) this.failed.push(next);
      }
      this.d.onTurn(out);
      if (this.stale !== undefined) this.d.thread.close(this.stale);
      this.stale = undefined;
    }
    this.busy = false;
    if (!this.closed) this.d.onRest();
  }

  private async turn({ text, taken }: Notice): Promise<TurnResult> {
    const { thread, tasks } = this.d;
    if (!thread.isLive) {
      const { model, effort } = await this.d.model();
      await thread.setModel(model);
      await thread.setEffort(effort);
      if (this.closed) throw new Error("the chat was closed");
    }
    taken?.();
    return thread.send(`${text}\n\n${workState(tasks.view())}`, (e) => this.d.onEvent(e));
  }
}
