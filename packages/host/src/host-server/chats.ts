import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import type { FSWatcher } from "node:fs";

import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  EffortLevel,
  type Attachment,
  type Bot,
  type BotsEvent,
  type HarnessId,
  type HostEvent,
  type Presence,
  type RoutinesEvent,
  type ServerEvent,
  type WorkEvent,
} from "@tomte/contract/events";
import { UPDATING } from "@tomte/contract/update";

import {
  botFilesPath,
  currentSession,
  getBot,
  listBots,
  newSession,
  recordMessage,
  setModelSettings,
  touchBot,
  watchFiles,
  type BotThread,
  type ThreadEnv,
  type TurnResult,
} from "../bots/index.ts";
import type { Events, ExternalRow } from "../events/index.ts";
import type { Handoffs, Mention } from "../handoffs/index.ts";
import {
  fixStep,
  HARNESSES,
  isAuthFailure,
  type HarnessDirectory,
  type HostServersSource,
  type TurnEvent,
} from "../harness/index.ts";
import { openFront, type FrontSession, type LoopStore } from "../loop/index.ts";
import { canonicalInput } from "../platform/canonical.ts";
import { parkingDelegate, type Executor, type ParkingWaits } from "../routines/index.ts";
import type { RunGate } from "../upkeep/index.ts";
import {
  approvalActions,
  googleConfirmation,
  isApproved,
  type Wait,
  type WaitKind,
  type Waits,
  type WaitSpec,
} from "../waits/index.ts";
import { createRoutineTurns } from "./routine-turns.ts";
import { hostDelegate, openBotThread, type ThreadHooks } from "./threads.ts";
import type { Transcript } from "./transcript.ts";
import { botsEvent, filesEvent, memoryEvents } from "./views.ts";

export interface ChatsDeps extends ThreadEnv {
  /** The host servers a background-tasks bot's front session may use; `hostServers` is what a standard bot's thread gets. */
  frontServers: HostServersSource;
  harnesses: HarnessDirectory;
  db: Database;
  /** How long an idle background-tasks front stays open; 10 minutes when omitted. */
  frontIdleMs?: number;
  /** Where a background-tasks bot's tasks and reports are kept. */
  loop: LoopStore;
  /** While an update closes it, the user's messages are refused (see `UPDATING`). */
  gate: Pick<RunGate, "closed">;
  handoffs: Pick<Handoffs, "receivedCards" | "startDelivered">;
  events: Pick<Events, "split" | "needsYou">;
  /** External needs-you items, so chats can tie an answer to the one it answers. `acted` closes an item the user answered, with the answer to relay to the sender. */
  items: {
    isOpen(botId: string, id: string): boolean;
    acted(botId: string, id: string, answer: string): void;
  };
  transcript: (bot: Bot) => Promise<Transcript>;
  /** The human waits: their cards are replayed into a rebuilt chat, and questions, approvals and Google confirmations of the bot's sessions are opened and answered through them. */
  waits: ParkingWaits &
    Pick<Waits, "cards" | "list" | "find" | "answer" | "park" | "resolve" | "restoreConfirmation">;
  /** The name of the routine a run belongs to, for the sidebar's Needs-you sources. */
  routineName(runId: string): string | undefined;
  routinesEvent(botId: string): RoutinesEvent;
  workEvent(botId: string): WorkEvent;
  broadcast: (e: HostEvent) => void;
  /** A bot said something in its chat: a standard turn's answer, a background-tasks front's reply or one of its reports; not a scheduled run's turn. The host sends it on to the channel the owner writes from. */
  botSaid(botId: string, text: string): void;
}

/** What happened to a message the user sent, as the web UI and every channel see it. */
export type SendOutcome =
  | { outcome: "answered"; ask: string }
  | { outcome: "queued"; queued: string }
  | { outcome: "sent" }
  | { outcome: "refused"; reason: string };

/** The chat the page shows, with what the user can do in it. */
export interface OpenChat {
  bot: Bot;
  /**
   * Saves the bot's model or effort and applies it: to the running standard session at once, and to the next background task of a
   * background-tasks chat. Each returns why it refused instead: a model its harness does not offer, an effort the model does not
   * take. A model that does not take the current effort switches the effort to its default.
   */
  setModel(model: string): Promise<string | undefined>;
  setEffort(effort: string): Promise<string | undefined>;
  /**
   * Moves the bot to another harness than its own, on that harness's default model, and starts a new session there; a harness
   * cannot resume another's.
   * Returns why it refused instead: a turn is running, the harness cannot run the bot's background tasks, or it is unavailable.
   */
  setHarness(harness: HarnessId): Promise<string | undefined>;
  /** Starts a new session; false while a turn is running or a background-tasks front is answering. */
  newSession(): boolean;
}

/** What a user message carries besides its text: the bots it mentions and the files and folders attached to it. */
export type MessageRefs = { mentions: Mention[]; attachments: Attachment[] };

/** What `ask_user` returns when the owner has not answered by the time the harness would give up on the call. */
const LATE_ANSWER =
  "Your question was sent to the owner, who has not answered yet. The answer will arrive later as a message in this conversation. End your turn now: do not guess, do not ask again and do not wait.";

const lateApproval = (tool: string) =>
  `The request to use ${tool} was sent to the owner, who has not answered yet. Nothing was run. The answer will arrive later as a message in this conversation. End your turn now: do not retry and do not work around it.`;

/** A message that carries nothing besides its text. */
export const NO_REFS: MessageRefs = { mentions: [], attachments: [] };

/** The refs as a transcript event carries them: an empty list is left out. */
const shownRefs = ({ mentions, attachments }: MessageRefs) => ({
  ...(mentions.length > 0 && { mentions }),
  ...(attachments.length > 0 && { attachments }),
});

export interface Chats {
  /** Runs a routine turn in its bot's chat once the bot is free, or headless when the bot has no chat. */
  execute: Executor;
  /** Sends a host message into a bot's session: queued while the bot is busy, and the session reopens if it is closed. A background-tasks bot's front takes it at once, as a synthetic message. */
  deliver(botId: string, text: string): Promise<void>;
  /** Delivers what `deliver` held while the gate was closed (an update draining or applying); called when the gate reopens. */
  releaseHeld(): void;
  /**
   * Gives the user's message to a bot, shown or not, or resolves a question it asked, and returns what happened. The web route and every channel use this one function.
   * With `eventId` the message answers that needs-you item, and the host decides where the answer goes:
   * - `answered`: the bot has a pending question linked to this item; it receives `answer` (the message when omitted) as the question's answer, and the item is closed as acted. No chat message is created, and queued answers to the item are cancelled.
   * - `queued`: the bot is busy; the item is closed only when the entry is delivered, never on queueing.
   * - `sent`: the message is shown and the turn runs; the item is closed as it starts. A background-tasks bot always answers `sent` (its front takes the message even mid-turn) and never `queued`.
   * - `refused`: the bot does not exist, the item is not open for this bot any more, an answer to it is already queued, or the host is draining for an update (`UPDATING`; an answer to a question a turn is waiting on is still `answered`, since it ends work).
   * A bot that has no chat open gets one for the message, released again when nothing is left running in it.
   */
  send(
    botId: string,
    text: string,
    shown: string,
    refs: MessageRefs,
    eventId?: string,
    answer?: string,
  ): Promise<SendOutcome>;
  /** Shows an event in a bot's chat if it has one. */
  emitTo(botId: string, e: ServerEvent): void;
  /** Gives the external-event rows already in a bot's chat their new state, shown live when the chat is. */
  updateExternal(botId: string, rows: ExternalRow[]): void;
  isWorking(botId: string): boolean;
  /** Units of work running now: chats with a turn, queued messages, a front's work in flight or a pending task, plus routine turns running headless or waiting for their bot. What an update waits for. */
  active(): number;
  /** The routine run the bot's unattended turn belongs to, if one is running now: a chat-hosted or headless routine turn, including a background-tasks bot's run in a session of its own. */
  runOf(botId: string): { runId: string; sessionId: string | undefined } | undefined;
  /** Whether the bot is in a scheduled run now: a chat-hosted routine turn or a headless run, in the bot's session or one of its own. */
  unattended(botId: string): boolean;
  botsEvent(): BotsEvent;
  currentBotId: () => string | undefined;
  announceBots: () => void;
  open(): OpenChat | undefined;
  /** Shows the bot's chat; a chat still running in the background is shown as it is, live. */
  switchTo(bot: Bot): Promise<void>;
  /** Closes and forgets a deleted bot's chat; when it was the shown one, shows the most recently active bot, or nothing. */
  drop(botId: string): Promise<void>;
  /** Answers a question or approval (with a note for the bot, for either), and acknowledges the external event the question was linked to; false when there is no such question. */
  answer(id: string, value: string, note?: string): boolean;
  /** Hands a closed wait to the tool call of a session still waiting for it in this process, with the text the bot would have been sent; false when none waits, and the bot then gets the text as a message. */
  claim(wait: Wait, text: string): boolean;
  /** The id of the bot's oldest pending question that was asked about this external event, if any. */
  pendingAskFor(botId: string, eventId: string): string | undefined;
  /** Takes back a queued user message; false when it already reached the bot. */
  cancelQueued(id: string): boolean;
  /** Starts a new session for a bot, with or without a chat; false while it is running a turn. */
  newSession(botId: string): boolean;
  /** Reopens a bot's thread, or every bot's, to pick up changed settings; a busy chat reopens after its turn. */
  reconfigure(botId: string | undefined, reason: string): void;
  /** The open chat's routines, reset marker and transcript, replayed on connect. */
  replayOpen(): HostEvent[];
  close(): void;
}

/** A message waiting for its bot to be free. `text` is what the bot receives. A user entry also keeps what the page shows, so it can be listed and cancelled until it runs, and the needs-you item it answers, closed when it is delivered, with `said` as the answer to relay. */
type UserEntry = {
  source: "user";
  id: string;
  text: string;
  shown: string;
  refs: MessageRefs;
  eventId?: string;
  said?: string;
};
type InboxEntry = { source: "host"; text: string } | UserEntry;

/** A bot's conversation with a live thread; it exists while the bot is open or still running a turn in the background. */
type Chat = {
  bot: Bot;
  thread: BotThread;
  /** Transcript events, replayed when the page (re)connects or switches back to this bot. */
  history: ServerEvent[];
  busy: boolean;
  /** The routine run whose turn is running, so its questions and approvals park the run instead of waiting for the user. */
  routineRun: string | undefined;
  /** Tool calls of this session waiting in this process for a human wait, by wait id. A wait nobody awaits is answered with a message. */
  awaiting: Map<string, (wait: Wait, text: string) => void>;
  /** External events that reached the bot's current session; the only ones a question may claim to be about. */
  delivered: Set<string>;
  /** Integration or bot settings changed during a standard turn; the thread reopens once the turn ends. A front has its own deferred close. */
  configStale: boolean;
  /** Messages for the bot that start the next turn once it is free: the user's sends while it was busy, and host messages (a human wait's outcome). */
  inbox: InboxEntry[];
  /** The front session of a background-tasks bot; absent for a standard bot, whose turns run on `thread`. A background-tasks chat never uses `busy` or `inbox`. */
  front: FrontSession | undefined;
  /** What a background-tasks chat shows as its presence line; always `idle` for a standard bot. */
  presence: Presence;
  /** What the front has said in the turn running now, for when its result carries no text of its own. */
  frontText: string;
};

export function createChats(deps: ChatsDeps): Chats {
  const { dataRoot, db, broadcast } = deps;
  const chats = new Map<string, Chat>();
  /** The chat shown in the UI. */
  let current: Chat | undefined;
  /** Counts switches so an earlier switch still loading its transcript does not override a later one. */
  let switches = 0;
  /** Pushes the open bot's file list to the page whenever its folder changes. */
  let filesWatcher: FSWatcher | undefined;
  const routineTurns = createRoutineTurns({
    ...deps,
    announceBots: () => announceBots(),
    // Reload the bot's chat so the routine's turn shows up in its transcript.
    headlessDone(botId) {
      const chat = chats.get(botId);
      if (chat && !chat.busy) void reload(chat);
      else void drain();
    },
    wake: () => void drain(),
  });
  const headless = (botId: string) => routineTurns.headless(botId) !== undefined;

  const emit = (chat: Chat, e: ServerEvent) => {
    chat.history.push(e);
    if (chat === current) broadcast(e);
  };
  const isWorking = (botId: string) => {
    const chat = chats.get(botId);
    return (
      !!chat?.busy ||
      (chat !== undefined && chat.presence !== "idle") ||
      routineTurns.headlessRun(botId) !== undefined
    );
  };
  const active = () => {
    let n = routineTurns.pending();
    for (const chat of chats.values())
      if (
        chat.busy ||
        chat.presence !== "idle" ||
        chat.inbox.length > 0 ||
        deps.loop.hasActive(chat.bot.id)
      )
        n++;
    return n;
  };
  const runOf = (botId: string) => {
    const runId = chats.get(botId)?.routineRun;
    return runId === undefined ? routineTurns.headlessRun(botId) : { runId, sessionId: undefined };
  };
  const chatsBotsEvent = () =>
    botsEvent(dataRoot, db, isWorking, deps.events.needsYou, {
      list: () => deps.waits.list(),
      routineName: (runId) => deps.routineName(runId),
      eventOpen: (botId, id) => deps.items.isOpen(botId, id),
    });
  const announceBots = () => broadcast(chatsBotsEvent());

  const queuedEvent = (e: UserEntry): ServerEvent => ({
    type: "queued",
    id: e.id,
    text: e.shown,
    ...shownRefs(e.refs),
  });

  /** Shows a user message in the transcript and records it as the bot's latest; called when it reaches the bot. */
  function userSaid(chat: Chat, text: string, refs: MessageRefs) {
    const at = Date.now();
    emit(chat, { type: "user", text, ...shownRefs(refs), at });
    const named = refs.attachments.map((a) => a.path.slice(a.path.lastIndexOf("/") + 1));
    recordMessage(db, chat.bot.id, {
      from: "user",
      text: text || named.join(", "),
      at,
    });
  }

  /** Closes a chat that is neither shown nor running; its session resumes from disk when the bot is opened again. */
  function release(chat: Chat) {
    if (chat === current || chat.busy || chat.inbox.length || chat.presence !== "idle") return;
    if (chat.front && !chat.front.idle()) return;
    chat.front?.tasks.dispose();
    closeSessions(chat, "released");
    chats.delete(chat.bot.id);
  }

  /** Closes whatever CLI sessions a chat holds: its thread, and the front of a background-tasks bot. */
  function closeSessions(chat: Chat, reason: string) {
    chat.thread.close(reason);
    dropAwaiting(chat);
    chat.front?.close(reason);
    chat.presence = "idle";
    chat.frontText = "";
  }

  /** The latest rate limit report of each window. The limits belong to the account, not to a chat, so they outlive a new session and a reload; only a background-tasks bot's page is sent them. */
  const rateLimits = new Map<string, ServerEvent>();

  /** Changes what a background-tasks chat's presence line shows, and the bot's sidebar status with it. */
  function setPresence(chat: Chat, state: Presence) {
    if (chat.presence === state) return;
    chat.presence = state;
    if (chat === current) broadcast({ type: "presence", state });
    announceBots();
  }

  /** Whether a message of the front's session is the front's own, not an agent's. */
  const fromFront = (m: SDKMessage) =>
    (m.type !== "assistant" && m.type !== "stream_event") ||
    (!m.parent_tool_use_id && !("agent_id" in m && m.agent_id));

  /** What a background-tasks chat's presence says while its front is not streaming: working while agents run. */
  const restingPresence = (chat: Chat): Presence =>
    (chat.front?.observer.running() ?? 0) > 0 ? "working" : "idle";

  /** An agent started or ended: the presence line follows, unless the front is streaming, whose result settles it. The front's turn on the task's notification follows, and its end releases an unshown chat. */
  function tasksChanged(chat: Chat) {
    if (chat.presence !== "typing") setPresence(chat, restingPresence(chat));
  }

  /** Shows what the loop observed: a task's snapshot and a report join the transcript, a status line is only shown live. */
  function emitLoop(chat: Chat, e: ServerEvent) {
    if (e.type === "rate_limit") {
      rateLimits.set(e.window ?? "", e);
      if (chat === current) broadcast(e);
      return;
    }
    if (e.type === "task_status") {
      if (chat === current) broadcast(e);
      return;
    }
    emit(chat, e);
    if (e.type !== "report") return;
    recordMessage(db, chat.bot.id, { from: "bot", text: e.text, at: Date.now() });
    deps.botSaid(chat.bot.id, e.text);
    announceBots();
  }

  /** Starts every routine turn whose bot is free, then delivers queued inbox entries. */
  async function drain() {
    routineTurns.startReady(
      (botId) => chats.get(botId),
      (chat, job) => {
        // A resumed run continues the turn the chat already shows the start of; its prompt is the owner's answers.
        if (!job.resumed)
          emit(chat, { type: "routine", name: job.routine.name, trigger: job.trigger });
        chat.routineRun = job.runId;
        return { done: turn(chat, job.prompt), stop: (reason) => chat.thread.close(reason) };
      },
    );
    for (const chat of chats.values()) {
      if (!chat.inbox.length || chat.busy || headless(chat.bot.id)) continue;
      const entries = chat.inbox.splice(0);
      for (const e of entries) {
        if (e.source === "user") {
          emit(chat, { type: "dequeued", id: e.id });
          userSaid(chat, e.shown, e.refs);
          if (e.eventId) deps.items.acted(chat.bot.id, e.eventId, e.said ?? e.shown);
        } else showDelivered(chat, e.text);
      }
      void turn(chat, entries.map((e) => e.text).join("\n\n"));
    }
  }

  /** Shows a host message's external events and received handoffs as the rows and cards they are, and notes which events the session was given. */
  function showDelivered(chat: Chat, text: string) {
    for (const piece of deps.events.split(chat.bot.id, text))
      if (typeof piece !== "string") {
        chat.delivered.add(piece.id);
        emit(chat, piece);
      }
    for (const card of deps.handoffs.receivedCards(text, chat.bot.id)) emit(chat, card);
  }

  /**
   * Host messages that arrived while the gate was closed. They start no turn: a turn begun after the drain ended would be cut off
   * by the helper's restart. They wait here, in memory, until the gate reopens (`releaseHeld`); a process that is replaced first
   * loses them, which is why what matters survives elsewhere (events stay open items, handoffs are redelivered at start).
   */
  const held: { botId: string; text: string }[] = [];

  async function deliver(botId: string, text: string) {
    if (deps.gate.closed()) {
      held.push({ botId, text });
      return;
    }
    const bot = getBot(dataRoot, botId);
    if (!bot) return;
    let chat = chats.get(botId);
    if (!chat) {
      const t = await deps.transcript(bot);
      chat = chats.get(botId) ?? createChat(bot, t);
    }
    if (chat.front) {
      showDelivered(chat, text);
      pushToFront(chat, text, true);
      return;
    }
    chat.inbox.push({ source: "host", text });
    await drain();
  }

  /** Gives a background-tasks bot's front a message, which it takes mid-turn if it is busy; the reply streams through `onFrontMessage`. */
  function pushToFront(chat: Chat, text: string, synthetic: boolean) {
    const front = chat.front;
    if (!front) return;
    deps.handoffs.startDelivered(text);
    touchBot(dataRoot, chat.bot);
    setPresence(chat, "typing");
    front.send(text, synthetic).catch((e: Error) => frontFailed(chat, e));
  }

  /** A background-tasks front's failure as its chat says it, with the step that fixes a lost sign-in. */
  const frontError = (message: string) =>
    isAuthFailure(message) ? `${message}. ${fixStep(HARNESSES.claude.name, "sign in")}` : message;

  function frontFailed(chat: Chat, e: Error) {
    emit(chat, { type: "error", message: frontError(e.message) });
    chat.frontText = "";
    setPresence(chat, restingPresence(chat));
    release(chat);
    void drain();
  }

  /** The front ends a turn on its own schedule, not once per message, so a result closes whatever turn is running. */
  function onFrontMessage(chat: Chat, m: SDKMessage) {
    // What an agent says and does is shown through its task, never as the front's own words or tool calls.
    const own = fromFront(m);
    if (own) showFrontMessage(chat, m);
    if (m.type === "assistant" && own)
      for (const blk of m.message.content) if (blk.type === "text") chat.frontText += blk.text;
    if ((m.type === "stream_event" || m.type === "assistant") && own) setPresence(chat, "typing");
    if (m.type !== "result") return;
    const said = m.subtype === "success" ? m.result || chat.frontText : "";
    chat.frontText = "";
    if (m.subtype === "success" && !m.is_error) {
      emit(chat, { type: "done" });
      if (said.trim()) {
        recordMessage(db, chat.bot.id, { from: "bot", text: said, at: Date.now() });
        deps.botSaid(chat.bot.id, said);
      }
    } else {
      const detail = "errors" in m ? m.errors.join("; ") : m.result;
      emit(chat, {
        type: "error",
        message: frontError(`turn failed (${m.subtype}): ${detail}`),
      });
    }
    setPresence(chat, restingPresence(chat));
    void afterFrontTurn(chat);
  }

  async function afterFrontTurn(chat: Chat) {
    const usage = await chat.front
      ?.contextUsage()
      .catch((e) => console.error(`[host] context usage failed: ${(e as Error).message}`));
    if (usage) emit(chat, { type: "context", ...usage });
    // A close that waited for the agents (changed settings, an expiring token) applies once the front is idle.
    chat.front?.settle();
    release(chat);
    void drain();
  }

  function showCompaction(chat: Chat, m: SDKMessage) {
    if (m.type === "system" && m.subtype === "compact_boundary")
      emit(chat, {
        type: "compacted",
        trigger: m.compact_metadata.trigger,
        preTokens: m.compact_metadata.pre_tokens,
      });
  }

  /**
   * What a background-tasks chat shows of its front: each reply whole, once written, while the presence line says the bot is typing.
   * Its tool calls start, steer and stop tasks, which the Tasks section of the bot panel follows, so the conversation holds only what was said.
   */
  function showFrontMessage(chat: Chat, m: SDKMessage) {
    showCompaction(chat, m);
    if (m.type !== "assistant") return;
    for (const blk of m.message.content)
      if (blk.type === "text" && blk.text.trim()) {
        emit(chat, { type: "text_start", at: Date.now() });
        emit(chat, { type: "delta", text: blk.text });
      }
  }

  const showTurnEvent = (chat: Chat, e: TurnEvent) =>
    emit(chat, e.type === "text_start" ? { type: "text_start", at: Date.now() } : e);

  /** Runs one turn in a chat, shown or not; failures are shown there and returned. */
  async function turn(chat: Chat, text: string): Promise<TurnResult | Error> {
    chat.busy = true;
    deps.handoffs.startDelivered(text);
    touchBot(dataRoot, chat.bot);
    announceBots();
    let out: TurnResult | Error;
    try {
      out = await chat.thread.send(text, (e) => showTurnEvent(chat, e));
      emit(chat, { type: "done" });
      if (out.text.trim()) {
        recordMessage(db, chat.bot.id, { from: "bot", text: out.text, at: Date.now() });
        // A scheduled run's output is its routine's to report (the result notice), not a message of the conversation.
        if (chat.routineRun === undefined) deps.botSaid(chat.bot.id, out.text);
      }
      const usage = await chat.thread
        .contextUsage()
        .catch((e) => console.error(`[host] context usage failed: ${(e as Error).message}`));
      if (usage) emit(chat, { type: "context", ...usage });
    } catch (e) {
      out = e as Error;
      emit(chat, { type: "error", message: out.message });
    } finally {
      chat.busy = false;
      chat.routineRun = undefined;
      dropAwaiting(chat);
      if (chat.configStale) {
        chat.configStale = false;
        chat.thread.close("integrations changed");
      }
      announceBots();
    }
    release(chat);
    void drain();
    return out;
  }

  /**
   * No tool call of the chat waits in this process any more: its turn ended or its session closed. Their waits stay open and an answer reaches the session as a message, except a question linked to an event that a call still waited for: the bot was never told to expect a message, so it ends and answering it later must not acknowledge the event. A question that was parked first stays open.
   */
  function dropAwaiting(chat: Chat) {
    if (!chat.awaiting.size) return;
    const dropped = new Set(chat.awaiting.keys());
    chat.awaiting.clear();
    for (const w of deps.waits.list(chat.bot.id))
      if (dropped.has(w.id) && w.kind === "question" && w.payload.eventId !== undefined) {
        console.error(
          `[chat] question ${w.id} about event ${w.payload.eventId} outlived its turn; dropped`,
        );
        deps.waits.resolve(w.id, "cancelled", "its turn ended");
      }
  }

  /** Answers an open question, approval or Google confirmation, then closes the external event a question was linked to, relaying `said` (the answer when omitted) to its sender, and cancels queued answers to that event, which the question's answer replaces. */
  function answerAsk(id: string, value: string, said = value, note?: string): boolean {
    const wait = deps.waits.find(id);
    if (!wait || wait.kind === "takeover") return false;
    if (!deps.waits.answer(id, value, note)) return false;
    if (wait.kind === "question" && wait.payload.eventId !== undefined) {
      const chat = chats.get(wait.botId);
      const answers =
        chat?.inbox.filter(
          (e): e is UserEntry => e.source === "user" && e.eventId === wait.payload.eventId,
        ) ?? [];
      for (const e of answers) if (chat) cancelEntry(chat, e);
      deps.items.acted(wait.botId, wait.payload.eventId, said);
    }
    return true;
  }

  function cancelEntry(chat: Chat, entry: UserEntry) {
    chat.inbox.splice(chat.inbox.indexOf(entry), 1);
    emit(chat, { type: "dequeued", id: entry.id });
  }

  /** The id of the bot's oldest open question that was asked about this external event, if any. */
  function pendingAskFor(botId: string, eventId: string): string | undefined {
    return deps.waits
      .list(botId)
      .find((w) => w.kind === "question" && w.payload.eventId === eventId)?.id;
  }

  /** The external events in the bot's current session: the rows after the last session marker of a transcript. */
  function deliveredIn(history: ServerEvent[]): Set<string> {
    const ids = new Set<string>();
    for (let i = history.length - 1; i >= 0; i--) {
      const e = history[i];
      if (e?.type === "session") break;
      if (e?.type === "external") ids.add(e.id);
    }
    return ids;
  }

  /**
   * Opens a wait for a tool call of this chat's session and resolves, with the text the bot would have been sent, once the wait
   * closes in this process. It belongs to no run: a background-tasks front can ask while a routine run of the bot is parked or working
   * in a session of its own. Once `signal` aborts the call is gone, so the answer reaches the session as a message; `onGone` is told when that happens to a wait still open.
   */
  function waitFor<K extends WaitKind>(
    chat: Chat,
    spec: WaitSpec<K>,
    signal?: AbortSignal,
    onGone?: (id: string) => void,
  ): Promise<{ wait: Wait; text: string }> {
    const { promise, resolve } = Promise.withResolvers<{ wait: Wait; text: string }>();
    const { id } = deps.waits.open(chat.bot.id, {
      ...spec,
      runId: null,
      sessionId: currentSession(chat.bot),
    });
    chat.awaiting.set(id, (wait, text) => resolve({ wait, text }));
    const gone = () => {
      if (chat.awaiting.delete(id)) onGone?.(id);
    };
    if (signal?.aborted) gone();
    else signal?.addEventListener("abort", gone, { once: true });
    return promise;
  }

  /** `chat` is read lazily: the sessions are created while their chat is being built. */
  const sessionHooks = (bot: Bot, chat: () => Chat): ThreadHooks => ({
    onMemory: (scope, text) => {
      if (scope === "user" || current?.bot.id === bot.id)
        broadcast({ type: "memory", scope, text });
    },
    unattended: () => chat().routineRun !== undefined,
    park: parkingDelegate(deps.waits, bot.id, (tool) => deps.integrations.locked(tool)),
    ownedEvent(claimed) {
      if (claimed === undefined) return undefined;
      const { bot: owner, delivered } = chat();
      if (delivered.has(claimed) && deps.items.isOpen(owner.id, claimed)) return claimed;
      console.error(
        `[chat] ask_user named event ${JSON.stringify(claimed.slice(0, 80))}, which bot ${owner.id} was not given or is closed; unlinked`,
      );
      return undefined;
    },
    askQuestion: async (q, parked) => {
      const late = Promise.withResolvers<undefined>();
      const answer = waitFor(
        chat(),
        { kind: "question", payload: q, actions: [] },
        parked,
        (id) => {
          deps.waits.park(id);
          late.resolve(undefined);
        },
      );
      const closed = await Promise.race([answer, late.promise]);
      if (!closed) return LATE_ANSWER;
      return closed.wait.state === "answered" ? (closed.wait.outcome ?? "") : closed.text;
    },
    askApproval: async ({ tool, input, reason, once, parked }) => {
      const c = chat();
      // An earlier `allow` the bot has not used yet covers exactly this call. So does Google's own approval of it, which the owner gave
      // after this card and the call uses up.
      if (
        deps.waits.consumeApproval(c.bot.id, tool, input) ||
        deps.waits.admitConfirmed(c.bot.id, tool, input)
      )
        return { allow: true, input };
      const late = Promise.withResolvers<undefined>();
      const answer = waitFor(
        c,
        {
          kind: "tool_approval",
          payload: { tool, input, canonical: canonicalInput(input), reason },
          actions: approvalActions(tool, once || deps.integrations.locked(tool)),
        },
        parked,
        () => late.resolve(undefined),
      );
      const closed = await Promise.race([answer, late.promise]);
      if (!closed) return { allow: false, message: lateApproval(tool) };
      const { wait, text } = closed;
      if (isApproved(wait.outcome)) return { allow: true, input };
      // A denial the user made keeps its short wording; a cancelled or expired wait says why.
      const declined = wait.state === "answered";
      return {
        allow: false,
        message: declined ? `user declined${wait.note ? `: ${wait.note}` : ""}` : text,
      };
    },
    askConfirmation: async ({ signal, ...c }, parked) => {
      const late = Promise.withResolvers<undefined>();
      const answer = waitFor(
        chat(),
        googleConfirmation(c),
        parked ? AbortSignal.any([signal, parked]) : signal,
        () => parked && late.resolve(undefined),
      );
      const closed = await Promise.race([answer, late.promise]);
      if (!closed) return { allowed: false, message: lateApproval(c.tool) };
      const { wait, text } = closed;
      return isApproved(wait.outcome)
        ? { allowed: true, restore: () => deps.waits.restoreConfirmation(wait.id) }
        : { allowed: false, message: text };
    },
  });

  const openThread = (bot: Bot, resume: boolean, chat: () => Chat): BotThread =>
    openBotThread(deps, bot, resume, sessionHooks(bot, chat));

  /** The front session of a background-tasks bot; a standard bot has none. */
  const openFrontSession = (
    bot: Bot,
    resume: boolean,
    chat: () => Chat,
  ): FrontSession | undefined => {
    if (bot.chatMode !== "background_tasks") return undefined;
    const hooks = sessionHooks(bot, chat);
    return openFront({ ...deps, hostServers: deps.frontServers }, bot, {
      resume,
      idleMs: deps.frontIdleMs ?? 10 * 60_000,
      log: (l) => console.error(l),
      onMemory: hooks.onMemory,
      delegate: hostDelegate(hooks),
      store: deps.loop,
      emit: (e) => emitLoop(chat(), e),
      changed: () => tasksChanged(chat()),
      dispatch: (text) => pushToFront(chat(), text, true),
      onMessage: (m) => onFrontMessage(chat(), m),
      onEnd: (e) => {
        dropAwaiting(chat());
        frontFailed(chat(), e);
      },
    });
  };

  function createChat(
    bot: Bot,
    { history, hasSession }: Transcript,
    inbox: InboxEntry[] = [],
  ): Chat {
    history.push(...deps.waits.cards(bot.id));
    const routine = routineTurns.headless(bot.id);
    if (routine)
      history.push({
        type: "info",
        text: `routine "${routine}" is running in the background; its reply appears here when it finishes`,
      });
    for (const e of inbox) if (e.source === "user") history.push(queuedEvent(e));
    const chat: Chat = {
      bot,
      history,
      busy: false,
      routineRun: undefined,
      awaiting: new Map(),
      delivered: deliveredIn(history),
      configStale: false,
      inbox,
      front: openFrontSession(bot, hasSession, () => chat),
      presence: "idle",
      frontText: "",
      thread: openThread(bot, hasSession, () => chat),
    };
    chats.set(bot.id, chat);
    return chat;
  }

  /** The whole chat as one message, so the page replaces its chat in one update instead of one per row. */
  const chatEvent = (chat: Chat): HostEvent => ({
    type: "chat",
    botId: chat.bot.id,
    events: [
      ...chat.history,
      ...(chat.front
        ? [
            ...chat.front.observer.statusEvents(),
            { type: "presence" as const, state: chat.presence },
            ...rateLimits.values(),
          ]
        : []),
    ],
  });

  /** Sends the page everything about the chat it now shows. */
  function show(chat: Chat) {
    broadcast(chatEvent(chat));
    announceBots();
    for (const e of memoryEvents(dataRoot, chat.bot.id)) broadcast(e);
    filesWatcher?.close();
    filesWatcher = watchFiles(botFilesPath(dataRoot, chat.bot.id), () =>
      broadcast(filesEvent(dataRoot, current?.bot.id)),
    );
    broadcast(filesEvent(dataRoot, chat.bot.id));
    broadcast(deps.routinesEvent(chat.bot.id));
    broadcast(deps.workEvent(chat.bot.id));
    recoverFront(chat);
  }

  /** A chat opening after an app restart (or a front that died) tells its front about the agents that were cut off, so it resumes them. */
  function recoverFront(chat: Chat) {
    const front = chat.front;
    if (!front?.needsRecovery()) return;
    setPresence(chat, "typing");
    front.recover().then(
      (told) => {
        if (!told) setPresence(chat, restingPresence(chat));
      },
      (e: Error) => frontFailed(chat, e),
    );
  }

  async function switchTo(bot: Bot) {
    const n = ++switches;
    let chat = chats.get(bot.id);
    if (!chat) {
      const t = await deps.transcript(bot);
      if (n !== switches) return;
      chat = chats.get(bot.id) ?? createChat(bot, t);
    }
    const previous = current;
    current = chat;
    if (previous) release(previous);
    show(chat);
    void drain();
  }

  async function drop(botId: string) {
    const chat = chats.get(botId);
    if (chat) {
      chat.front?.tasks.dispose();
      closeSessions(chat, "bot deleted");
      chats.delete(botId);
    }
    if (current?.bot.id !== botId) return announceBots();
    current = undefined;
    const next = listBots(dataRoot)[0];
    if (next) return switchTo(next);
    filesWatcher?.close();
    filesWatcher = undefined;
    announceBots();
    for (const e of memoryEvents(dataRoot, undefined)) broadcast(e);
    broadcast(filesEvent(dataRoot, undefined));
  }

  /** Rebuilds an idle chat from disk once a headless routine has written its session. */
  async function reload(old: Chat) {
    const t = await deps.transcript(old.bot);
    if (chats.get(old.bot.id) === old && !old.busy) {
      closeSessions(old, "reload");
      const chat = createChat(old.bot, t, old.inbox);
      if (current === old) {
        current = chat;
        show(chat);
      }
    }
    void drain();
  }

  const canStartSession = (chat: Chat) =>
    !chat.busy && chat.presence === "idle" && !headless(chat.bot.id);

  function startSession(chat: Chat): boolean {
    if (!canStartSession(chat)) return false;
    // The queue belongs to the conversation that ends here.
    chat.front?.tasks.cancelAllQueued();
    chat.front?.tasks.dispose();
    closeSessions(chat, "new session");
    newSession(dataRoot, chat.bot);
    chat.delivered.clear();
    chat.thread = openThread(chat.bot, false, () => chat);
    // Saving the bot refreshed its mode, so the new session is the mode the bot is in now.
    chat.front = openFrontSession(chat.bot, false, () => chat);
    emit(chat, { type: "session" });
    return true;
  }

  /** Gives a message to a bot's chat, whether or not the page shows it; see `Chats.send`. */
  function sendIn(
    chat: Chat,
    text: string,
    shown: string,
    refs: MessageRefs,
    eventId?: string,
    answer?: string,
  ): SendOutcome {
    if (eventId !== undefined) {
      if (!deps.items.isOpen(chat.bot.id, eventId))
        return { outcome: "refused", reason: "that item is already handled" };
      const ask = pendingAskFor(chat.bot.id, eventId);
      if (ask !== undefined && answerAsk(ask, answer ?? text, answer ?? shown))
        return { outcome: "answered", ask };
      if (chat.inbox.some((e) => e.source === "user" && e.eventId === eventId))
        return { outcome: "refused", reason: "an answer to that item is already queued" };
    }
    if (deps.gate.closed()) return { outcome: "refused", reason: UPDATING };
    if (chat.front) {
      userSaid(chat, shown, refs);
      pushToFront(chat, text, false);
      if (eventId !== undefined) deps.items.acted(chat.bot.id, eventId, answer ?? shown);
      return { outcome: "sent" };
    }
    if (chat.busy || headless(chat.bot.id)) {
      const entry: UserEntry = {
        source: "user",
        id: randomUUID(),
        text,
        shown,
        refs,
        ...(eventId !== undefined && { eventId, said: answer ?? shown }),
      };
      chat.inbox.push(entry);
      emit(chat, queuedEvent(entry));
      return { outcome: "queued", queued: entry.id };
    }
    userSaid(chat, shown, refs);
    void turn(chat, text);
    if (eventId !== undefined) deps.items.acted(chat.bot.id, eventId, answer ?? shown);
    return { outcome: "sent" };
  }

  async function send(
    botId: string,
    text: string,
    shown: string,
    refs: MessageRefs,
    eventId?: string,
    answer?: string,
  ): Promise<SendOutcome> {
    const bot = getBot(dataRoot, botId);
    if (!bot) return { outcome: "refused", reason: "no such bot" };
    let chat = chats.get(botId);
    if (!chat) {
      const t = await deps.transcript(bot);
      chat = chats.get(botId) ?? createChat(bot, t);
    }
    const outcome = sendIn(chat, text, shown, refs, eventId, answer);
    // A chat opened only for this message is closed again unless the message started something in it.
    release(chat);
    return outcome;
  }

  async function applyEffort(chat: Chat, effort: string) {
    setModelSettings(dataRoot, chat.bot.id, { effort });
    chat.bot.effort = effort;
    await chat.thread.setEffort(effort);
    chat.front?.setAgentSettings({ effort: EffortLevel.parse(effort) });
    if (!chat.front) emit(chat, { type: "info", text: `effort → ${effort}` });
  }

  function openChat(chat: Chat): OpenChat {
    return {
      bot: chat.bot,
      async setModel(model) {
        const catalog = await deps.harnesses.get(chat.bot.harness);
        const picked = catalog.models.find((m) => m.id === model);
        if (!picked) return `${catalog.name} has no model ${model}`;
        setModelSettings(dataRoot, chat.bot.id, { model });
        chat.bot.model = model;
        await chat.thread.setModel(model);
        chat.front?.setAgentSettings({ model });
        // A background-tasks chat shows only the conversation; the setting is about its tasks, and the settings say where it stands.
        if (!chat.front) emit(chat, { type: "info", text: `model → ${model}` });
        if (picked.defaultEffort !== null && !picked.efforts.some((e) => e.id === chat.bot.effort))
          await applyEffort(chat, picked.defaultEffort);
        announceBots();
        return undefined;
      },
      async setEffort(effort) {
        const catalog = await deps.harnesses.get(chat.bot.harness);
        const model = catalog.models.find((m) => m.id === chat.bot.model);
        if (!model?.efforts.some((e) => e.id === effort))
          return `${model?.name ?? chat.bot.model} has no effort ${effort}`;
        await applyEffort(chat, effort);
        announceBots();
        return undefined;
      },
      async setHarness(harness) {
        const catalog = await deps.harnesses.get(harness);
        if (chat.bot.chatMode === "background_tasks" && !catalog.backgroundTasks)
          return `${catalog.name} cannot run background tasks; switch the bot to standard chat first`;
        if (!catalog.available) return `${catalog.name} is not available: ${catalog.detail}`;
        const model = catalog.models.find((m) => m.id === catalog.defaultModel);
        if (!model) return `${catalog.name} offers no default model`;
        if (!canStartSession(chat)) return "a turn is running; wait for it to finish";
        const settings = {
          harness,
          model: model.id,
          effort: model.defaultEffort ?? chat.bot.effort,
        };
        setModelSettings(dataRoot, chat.bot.id, settings);
        Object.assign(chat.bot, settings);
        startSession(chat);
        emit(chat, { type: "info", text: `harness → ${catalog.name} (${model.name})` });
        announceBots();
        return undefined;
      },
      newSession: () => startSession(chat),
    };
  }

  return {
    execute: routineTurns.execute,
    deliver,
    releaseHeld() {
      for (const h of held.splice(0))
        deliver(h.botId, h.text).catch((e: Error) =>
          console.error(`[chats] held delivery to ${h.botId} failed: ${e.message}`),
        );
    },
    send,
    emitTo(botId, e) {
      const chat = chats.get(botId);
      if (chat) emit(chat, e);
    },
    updateExternal(botId, rows) {
      // The bot was promised an answer that cannot come any more. A question a call still waits for ends with its turn.
      for (const row of rows)
        if (row.state !== "open")
          for (const w of deps.waits.list(botId))
            if (w.kind === "question" && w.payload.parked && w.payload.eventId === row.id)
              deps.waits.resolve(w.id, "cancelled", "the event it was about was closed");
      const chat = chats.get(botId);
      if (!chat) return;
      for (const row of rows) {
        const at = chat.history.findIndex((e) => e.type === "external" && e.id === row.id);
        if (at < 0) continue;
        chat.history[at] = row;
        if (chat === current)
          broadcast({
            type: "external_state",
            id: row.id,
            state: row.state,
            ...(row.relay && { relay: row.relay }),
          });
      }
    },
    isWorking,
    active,
    runOf,
    unattended: (botId) => runOf(botId) !== undefined,
    botsEvent: chatsBotsEvent,
    announceBots,
    currentBotId: () => current?.bot.id,
    open: () => current && openChat(current),
    switchTo,
    drop,
    answer: (id, value, note) => answerAsk(id, value, undefined, note),
    claim(wait, text) {
      const chat = chats.get(wait.botId);
      const waiting = chat?.awaiting.get(wait.id);
      if (!chat || !waiting) return false;
      chat.awaiting.delete(wait.id);
      waiting(wait, text);
      return true;
    },
    pendingAskFor,
    cancelQueued(id) {
      for (const c of chats.values()) {
        const entry = c.inbox.find((e): e is UserEntry => e.source === "user" && e.id === id);
        if (!entry) continue;
        cancelEntry(c, entry);
        return true;
      }
      return false;
    },
    newSession(botId) {
      const chat = chats.get(botId);
      if (chat) return startSession(chat);
      const bot = getBot(dataRoot, botId);
      if (!bot || headless(botId)) return false;
      newSession(dataRoot, bot);
      return true;
    },
    reconfigure(botId, reason) {
      for (const chat of botId === undefined ? chats.values() : [chats.get(botId)]) {
        if (!chat) continue;
        // Closing a front kills its agents, so it closes once it is idle.
        if (chat.front) chat.front.closeWhenIdle(reason);
        else if (chat.busy) chat.configStale = true;
        else closeSessions(chat, reason);
      }
    },
    replayOpen: () =>
      current
        ? [deps.routinesEvent(current.bot.id), deps.workEvent(current.bot.id), chatEvent(current)]
        : [],
    close() {
      for (const chat of chats.values()) {
        chat.front?.tasks.dispose();
        closeSessions(chat, "shutdown");
      }
      filesWatcher?.close();
    },
  };
}
