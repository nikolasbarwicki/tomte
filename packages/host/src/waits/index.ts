import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";

import type { ServerEvent, WaitAction } from "@tomte/contract/events";

import { canonicalInput } from "../platform/canonical.ts";
import { showInvisible, stripInvisible } from "../platform/untrusted-text.ts";
import {
  createWaitStore,
  type GoogleConfirmation,
  type Wait,
  type WaitKind,
  type WaitPayloads,
} from "./store.ts";

export type { Wait, WaitKind } from "./store.ts";

/** What the bot's tool returns for a human wait: at once, never after the user answers. */
export interface WaitingForUser {
  status: "waiting_for_user";
  id: string;
}

/** How a wait can end without one of its buttons or an answer. A takeover's `timeout` is its own inactivity limit. */
type WaitOutcome = "timeout" | "expired" | "cancelled";

/** Every wait expires this long after it opened. */
const WAIT_EXPIRY_MS = 24 * 60 * 60_000;

const SWEEP_MS = 60_000;

/** How long an allowed Google confirmation stays usable after the owner's answer. */
const CONFIRMATION_USABLE_MS = 24 * 60 * 60_000;

/** How long a call let past Tomte's card keeps its Google confirmation from letting another past. */
const RESERVATION_MS = 60_000;

export interface WaitSpec<K extends WaitKind = WaitKind> {
  kind: K;
  payload: WaitPayloads[K];
  /** The buttons of a card, first is the main one; a question has none. */
  actions: WaitAction[];
  /** The routine run the wait belongs to; omitted to take the run the bot's unattended turn belongs to now, if any, and null for a wait that belongs to no run. */
  runId?: string | null;
  /** The session the wait belongs to; omitted to take the one the context names (a background-tasks routine run's own session while it runs, else the bot's current one). */
  sessionId?: string | undefined;
}

/** What one kind of wait does, working from the stored row alone so a wait can be resumed after a restart. */
interface WaitHandler<K extends WaitKind> {
  /** The card of an open wait. */
  card(w: Wait<K>): ServerEvent;
  /** What closes the card once the wait is no longer open (`w.state`, `w.outcome`). */
  closing(w: Wait<K>): ServerEvent;
  /** Names the request in the messages for a wait the host cancelled or let expire. */
  subject(w: Wait<K>): string;
  /** What the bot is told when the wait was answered, or ended as `timeout`. */
  answered(w: Wait<K>): string;
  /** True for a wait that ends without an answer and tells nobody, such as a question about an external event whose turn ended. */
  silent?(w: Wait<K>): boolean;
  /** Runs when the wait closes, whatever the way, before the bot is told. */
  onResolve?(w: Wait<K>): void;
}

/** A wait opening or closing, for a channel to follow. */
type WaitEvent = { type: "opened" | "closed"; wait: Wait };

export interface WaitsOptions {
  db: Database;
  /** Shows or updates a card in the bot's chat. */
  emit(botId: string, e: ServerEvent): void;
  /**
   * Sends a host message into the bot's session through the normal send path: queued while the bot is busy, reopening a closed session.
   * `taskId` is the background task whose card it answers, which is told instead. The receiver calls `taken` once a turn starts with the
   * message, or nothing will ever take it; until then the message is sent again at the next host start.
   */
  deliver(botId: string, text: string, taskId: string | undefined, taken: () => void): void;
  /**
   * Hands a closed wait to the tool call still waiting for it in this process, with the text the bot would have been sent.
   * True when one took it, so the bot gets no message. Without it every closed wait is delivered as a message.
   */
  claim?(wait: Wait, text: string): boolean;
  /**
   * What a wait opened for this bot now belongs to: the session it is in and, while an unattended routine turn runs, that run's id.
   * A wait with a run id is never delivered as a message by this module; the run decides when the bot hears it (`ofRun`).
   */
  context?(
    botId: string,
  ): { sessionId?: string | undefined; runId?: string | undefined } | undefined;
  /** Stores the owner's "always allow" rule for a tool when they answer an approval with `allow_always`, before the bot hears the answer. */
  alwaysAllow?(botId: string, tool: string): void;
  /** The clock expiry reads, in epoch milliseconds; the system clock when omitted. */
  now?: () => number;
}

/**
 * Every human wait a bot raises: a tool approval, a Google confirmation, an `ask_user` question and a takeover. Each is a row in
 * `human_waits`, so an open wait survives a restart; the card shows in the bot's chat and closes with its answer, and the bot hears
 * the outcome either through the tool call still waiting for it or as a `<human-wait-result>` message.
 */
export interface Waits {
  /** Says what a kind shows and does; the browser registers `takeover`, the module itself the others. */
  register<K extends WaitKind>(kind: K, handler: WaitHandler<NoInfer<K>>): void;
  /** Stores the wait, shows its card and returns at once. */
  open<K extends WaitKind>(botId: string, spec: WaitSpec<K>): WaitingForUser;
  /** The user's answer: a button's id, or any text for a question, with an optional note for the bot. False when the wait is gone, overdue, or `value` is not one of its buttons. */
  answer(id: string, value: string, note?: string): boolean;
  /** Marks an open question as one the bot was told will be answered later by a message, so from now on it hears however the question ends. */
  park(id: string): void;
  /** Ends an open wait for a reason that is not an answer; `reason` tells the bot why. False when the wait is gone. */
  resolve(id: string, outcome: WaitOutcome, reason?: string): boolean;
  /** Cancels every open wait of a bot and tells it why. Returns how many were open. */
  cancelBot(botId: string, reason: string): number;
  /** The open wait with this id. */
  find(id: string): Wait | undefined;
  /** The wait with this id in any state, open or closed; undefined once its bot is deleted. A channel reads a closed wait to edit its card. */
  get(id: string): Wait | undefined;
  /** Open waits, oldest first; every bot's when `botId` is omitted. */
  list(botId?: string): Wait[];
  /** Told when a wait opens and when it closes. */
  subscribe(listener: (e: WaitEvent) => void): () => void;
  /** The cards of a bot's open waits, to replay into a rebuilt chat. */
  cards(botId: string): ServerEvent[];
  /** Allows a tool call once when the user approved exactly this input and no call has used that approval yet. */
  consumeApproval(botId: string, tool: string, input: Record<string, unknown>): boolean;
  /** A background task ended: what it was allowed and has not used allows no later call. */
  dropAllowances(botId: string, taskId: string): void;
  /**
   * A Google confirmation the owner allowed for exactly this bot, tool and input, in the last 24 hours, that no call has used; one of a
   * routine run counts only until the run ends. Reading it uses it up, so of two calls made at once one gets it. `restore` undoes that.
   * It needs no `admitConfirmed` first.
   */
  takeConfirmation(
    botId: string,
    tool: string,
    input: Record<string, unknown>,
  ): { requestState: string; restore(): void } | undefined;
  /**
   * Lets one call past Tomte's card for each confirmation `takeConfirmation` would give, and reserves that confirmation until it is taken
   * or a minute has passed.
   */
  admitConfirmed(botId: string, tool: string, input: Record<string, unknown>): boolean;
  /** Makes a Google confirmation unused again, for a call that never reached Google. */
  restoreConfirmation(id: string): void;
  /** Cancels every open wait of a routine run without telling the bot, as the run ended. Returns how many were open. */
  cancelRun(runId: string, reason: string): number;
  /** A run's waits that are open, or closed with an outcome the run has not yet given the bot, oldest first. */
  ofRun(runId: string): Wait[];
  /** What the bot is told for these closed waits: one `<human-wait-result>` block each, in the order given. */
  resultText(waits: Wait[]): string;
  /** Records that the run has given the bot the outcome of these waits. */
  delivered(waits: Wait[]): void;
  /** The bot's closed waits of no run whose outcome nothing has taken yet, oldest answer first. */
  unsent(botId: string): Wait[];
  /** Deletes a bot's waits, open or closed. */
  removeBot(botId: string): void;
  /** Sends the outcomes an earlier host never got taken, cancels what a restart left unanswerable, expires what is overdue and keeps sweeping. Call once every kind has its handler. */
  start(): void;
  close(): void;
}

/**
 * Tools whose every call needs the owner's approval: no "always allow" is offered for them, an answer that names one is refused
 * like any action the card does not carry, and a rule stored for one would never be read (`createToolRules` asks first).
 */
export const ALWAYS_ASK_TOOLS: ReadonlySet<string> = new Set(["mcp__bots__create_bot"]);

/**
 * The buttons of a tool approval: allow this call, allow the tool for the bot from now on, or deny. The second names the tool, so a
 * rule for Bash says how broad it is. It is left out for an `ALWAYS_ASK_TOOLS` tool and for a `locked` integration tool.
 */
export const approvalActions = (tool: string, locked: boolean): WaitAction[] => [
  { id: "allow", label: "Allow" },
  ...(ALWAYS_ASK_TOOLS.has(tool) || locked
    ? []
    : [{ id: "allow_always", label: `Always allow ${tool} for this bot` }]),
  { id: "deny", label: "Deny" },
];

/** The buttons of a Google confirmation. Google offers no standing consent, so there is no "always". */
const CONFIRMATION_ACTIONS: WaitAction[] = [
  { id: "allow", label: "Allow once" },
  { id: "deny", label: "Don't allow" },
];

/**
 * The wait for Google's own approval request. Google's message can quote mail and event text of other people, so the characters that
 * hide or reorder text are taken out of what the owner reads.
 */
export const googleConfirmation = (c: {
  tool: string;
  input: Record<string, unknown>;
  prompt: Pick<GoogleConfirmation, "message" | "question" | "requestState">;
  task?: string | undefined;
  taskId?: string | undefined;
}): WaitSpec<"google_confirmation"> => ({
  kind: "google_confirmation",
  payload: {
    tool: c.tool,
    input: c.input,
    canonical: canonicalInput(c.input),
    message: stripInvisible(c.prompt.message),
    question: stripInvisible(c.prompt.question),
    requestState: c.prompt.requestState,
    task: c.task,
    taskId: c.taskId,
  },
  actions: CONFIRMATION_ACTIONS,
});

/** True for an approval's outcome that lets the call run: `allow`, and `allow_always`, which also stores the rule. */
export const isApproved = (outcome: string | null): boolean =>
  outcome === "allow" || outcome === "allow_always";

/** The event that closes a `wait` card. */
export function waitResolvedCard(w: Wait): ServerEvent {
  const label =
    w.actions.find((a) => a.id === w.outcome)?.label ??
    (w.outcome === "cancelled" ? "Cancelled" : w.outcome === "expired" ? "Expired" : "Timed out");
  return { type: "wait_resolved", id: w.id, label };
}

/** What a wait asks, in a few words: the heading of a message about it (a notice that its park expired). */
export function waitTitle(w: Wait): string {
  switch (w.kind) {
    case "tool_approval":
      return `approval for ${w.payload.tool}`;
    case "google_confirmation":
      return `Google's approval for ${w.payload.tool}`;
    case "question":
      return `question ${quote(w.payload.question)}`;
    case "takeover":
      return "browser takeover";
  }
}

const quote = (s: string) => `"${s.length > 120 ? `${s.slice(0, 119)}…` : s}"`;

const approval: WaitHandler<"tool_approval"> = {
  card: (w) => ({
    type: "approve",
    id: w.id,
    tool: w.payload.tool,
    reason: w.payload.reason,
    input: showInvisible(JSON.stringify(w.payload.input, null, 2)),
    actions: w.actions,
  }),
  closing: (w) => ({
    type: "answered",
    id: w.id,
    value: w.state === "answered" ? (w.outcome ?? "") : (w.outcome ?? w.state),
  }),
  subject: (w) => `approval to use ${w.payload.tool}`,
  answered: (w) =>
    isApproved(w.outcome)
      ? `The user allowed ${w.payload.tool} for exactly this input: ${w.payload.canonical}. Call ${w.payload.tool} again with exactly that input; a call with any other input asks again.${w.outcome === "allow_always" ? ` They also always allow ${w.payload.tool} for you from now on: later calls to it, with any input, run without asking.` : ""}`
      : `The user denied ${w.payload.tool}. Do not retry it; continue without it or report what is blocked.`,
};

const confirmation: WaitHandler<"google_confirmation"> = {
  card: (w) => ({
    type: "google_confirmation",
    id: w.id,
    tool: w.payload.tool,
    question: w.payload.question,
    ...(w.payload.task !== undefined && { task: w.payload.task }),
    message: w.payload.message,
    input: showInvisible(JSON.stringify(w.payload.input, null, 2)),
    actions: w.actions,
  }),
  closing: (w) => ({ type: "answered", id: w.id, value: w.outcome ?? w.state }),
  subject: (w) => `Google approval for ${w.payload.tool}`,
  answered: (w) =>
    isApproved(w.outcome)
      ? `The owner gave Google's approval for ${w.payload.tool} for exactly this input: ${w.payload.canonical}. Nothing has run yet. Call ${w.payload.tool} again with exactly that input; a call with any other input asks again.`
      : `The owner refused Google's approval for ${w.payload.tool}. Nothing was run. Do not call it again and do not reach the same result another way; continue without it or report what is blocked.`,
};

const question: WaitHandler<"question"> = {
  card: (w) => ({
    type: "ask",
    id: w.id,
    question: w.payload.question,
    ...(w.payload.options && { options: w.payload.options }),
    ...(w.payload.eventId && { eventId: w.payload.eventId }),
  }),
  closing: (w) =>
    w.state === "answered"
      ? { type: "answered", id: w.id, value: w.outcome ?? "" }
      : { type: "ask_expired", id: w.id },
  subject: (w) => `question ${quote(w.payload.question)}`,
  answered: (w) => `The user answered your question ${quote(w.payload.question)}: ${w.outcome}`,
  silent: (w) => w.state !== "answered" && w.payload.eventId !== undefined && !w.payload.parked,
};

export function createWaits(o: WaitsOptions): Waits {
  const store = createWaitStore(o.db);
  const now = o.now ?? Date.now;
  const handlers = new Map<WaitKind, WaitHandler<never>>([
    ["tool_approval", approval],
    ["google_confirmation", confirmation],
    ["question", question],
  ]);
  const listeners = new Set<(e: WaitEvent) => void>();
  /** The confirmations a call was let past Tomte's card for, by wait id, with when the reservation lapses. */
  const reserved = new Map<string, number>();
  let sweeper: ReturnType<typeof setInterval> | undefined;

  /** The confirmations a call may use now, newest first. */
  const usable = (botId: string, tool: string, input: Record<string, unknown>) =>
    store.usableConfirmations(botId, tool, canonicalInput(input), now() - CONFIRMATION_USABLE_MS);

  const handlerOf = (kind: WaitKind) => {
    const h = handlers.get(kind);
    if (!h) throw new Error(`no handler for the "${kind}" wait kind`);
    return h as unknown as WaitHandler<WaitKind>;
  };
  const tell = (e: WaitEvent) => {
    for (const l of listeners) l(e);
  };

  /** What the bot is told, whichever way the wait closed. */
  function textFor(w: Wait, h: WaitHandler<WaitKind>): string {
    if (w.outcome === "cancelled")
      return `Your pending ${h.subject(w)} was cancelled: ${w.note ?? "no reason given"}. Do not wait for it.`;
    if (w.outcome === "expired")
      return `Your pending ${h.subject(w)} expired after 24 hours without an answer; nothing was approved. Do not retry it.`;
    const text = h.answered(w);
    return w.note ? `${text}\nThe user's note: ${w.note}` : text;
  }

  const taskOf = (w: Wait) => ("taskId" in w.payload ? w.payload.taskId : undefined);

  /** The `<human-wait-result>` block the bot is sent for a closed wait. */
  const block = (w: Wait) =>
    `<human-wait-result id="${w.id}">\n${textFor(w, handlerOf(w.kind))}\n</human-wait-result>`;

  /** Gives a closed wait's outcome to its task or bot as a message; a silent one has none, so there is nothing to take. */
  function send(w: Wait) {
    const taken = () => store.markDelivered([w.id], now());
    if (handlerOf(w.kind).silent?.(w)) taken();
    else o.deliver(w.botId, block(w), taskOf(w), taken);
  }

  function finish(
    id: string,
    state: "answered" | "expired" | "cancelled",
    outcome: string,
    note?: string,
  ): boolean {
    if (!store.close(id, state, outcome, note, now())) return false;
    const w = store.get(id)!;
    const h = handlerOf(w.kind);
    o.emit(w.botId, h.closing(w));
    h.onResolve?.(w);
    if (w.kind === "tool_approval" && w.state === "answered" && w.outcome === "allow_always")
      o.alwaysAllow?.(w.botId, w.payload.tool);
    // A run's wait is told to the run, which subscribes to the close below and gives the bot every outcome of the park in one message.
    if (w.runId === null) {
      const text = textFor(w, h);
      const claimed = o.claim?.(w, text) ?? false;
      if (claimed) {
        const once = w.kind === "tool_approval" || w.kind === "google_confirmation";
        if (once && isApproved(w.outcome)) store.markConsumed(w.id, now());
        store.markDelivered([w.id], now());
      } else send(w);
    }
    tell({ type: "closed", wait: store.get(id)! });
    return true;
  }

  function sweep() {
    for (const w of store.overdue(now())) finish(w.id, "expired", "expired");
  }

  return {
    register(kind, handler) {
      handlers.set(kind, handler as unknown as WaitHandler<never>);
    },
    open(botId, spec) {
      const id = randomUUID();
      const createdAt = now();
      const context = o.context?.(botId);
      handlerOf(spec.kind);
      store.insert({
        id,
        botId,
        kind: spec.kind,
        runId: spec.runId !== undefined ? spec.runId : (context?.runId ?? null),
        sessionId: spec.sessionId ?? context?.sessionId ?? null,
        payload: spec.payload,
        actions: spec.actions,
        createdAt,
        expiresAt: createdAt + WAIT_EXPIRY_MS,
      });
      const w = store.get(id)!;
      o.emit(botId, handlerOf(w.kind).card(w));
      tell({ type: "opened", wait: w });
      return { status: "waiting_for_user", id };
    },
    answer(id, value, note) {
      const w = store.get(id);
      if (w?.state !== "open") return false;
      if (w.expiresAt <= now()) {
        finish(id, "expired", "expired");
        return false;
      }
      if (w.kind !== "question" && !w.actions.some((a) => a.id === value)) return false;
      return finish(id, "answered", value, note);
    },
    park: (id) => store.park(id),
    resolve(id, outcome, reason) {
      // A takeover's `timeout` counts as the user's Skip: the run goes on, so it is an answer, not the 24-hour expiry that fails a run.
      const state =
        outcome === "cancelled" ? "cancelled" : outcome === "timeout" ? "answered" : "expired";
      return finish(id, state, outcome, reason);
    },
    cancelBot(botId, reason) {
      const open = store.open(botId);
      for (const w of open) finish(w.id, "cancelled", "cancelled", reason);
      return open.length;
    },
    cancelRun(runId, reason) {
      const open = store.ofRun(runId).filter((w) => w.state === "open");
      for (const w of open) finish(w.id, "cancelled", "cancelled", reason);
      return open.length;
    },
    ofRun: (runId) => store.ofRun(runId),
    unsent: (botId) => store.unsent(botId),
    resultText: (waits) => waits.map(block).join("\n\n"),
    delivered: (waits) =>
      store.markDelivered(
        waits.map((w) => w.id),
        now(),
      ),
    get: (id) => store.get(id),
    find(id) {
      const w = store.get(id);
      return w?.state === "open" ? w : undefined;
    },
    list: (botId) => store.open(botId),
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    cards: (botId) =>
      store
        .open(botId)
        .filter((w) => handlers.has(w.kind))
        .map((w) => handlerOf(w.kind).card(w)),
    dropAllowances: (botId, taskId) => store.dropAllowances(botId, taskId, now()),
    consumeApproval: (botId, tool, input) =>
      store.consumeAllowance(botId, tool, canonicalInput(input), now()),
    takeConfirmation(botId, tool, input) {
      const all = usable(botId, tool, input);
      const c = all.find(({ id }) => reserved.has(id)) ?? all[0];
      if (!c) return undefined;
      store.markConsumed(c.id, now());
      reserved.delete(c.id);
      return { requestState: c.requestState, restore: () => store.restoreConfirmation(c.id) };
    },
    admitConfirmed(botId, tool, input) {
      const at = now();
      for (const [id, until] of reserved) if (until <= at) reserved.delete(id);
      const free = usable(botId, tool, input).find(({ id }) => !reserved.has(id));
      if (!free) return false;
      reserved.set(free.id, at + RESERVATION_MS);
      return true;
    },
    restoreConfirmation: (id) => store.restoreConfirmation(id),
    removeBot: (botId) => store.removeBot(botId),
    start() {
      // Before anything below closes a wait, which sends its own message.
      for (const w of store.unsent()) send(w);
      for (const w of store.open()) {
        if (w.kind === "takeover")
          finish(
            w.id,
            "cancelled",
            "cancelled",
            "the host restarted and the browser session is gone; request the takeover again if you still need it",
          );
        else if (w.kind === "question" && w.payload.eventId !== undefined && !w.payload.parked)
          finish(w.id, "cancelled", "cancelled", "its turn ended when the host restarted");
      }
      sweep();
      sweeper ??= setInterval(sweep, SWEEP_MS);
      sweeper.unref();
    },
    close() {
      clearInterval(sweeper);
      sweeper = undefined;
    },
  };
}
